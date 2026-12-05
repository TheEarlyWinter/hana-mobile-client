/* tests/perf_optimizations.test.mjs
 *
 * 性能优化回归套件：
 *   1. Markdown 稳定块切分与全文渲染逐字节等价（不含代码块的长文章也能走前缀缓存）；
 *   2. chat-renderer 流式增量 DOM 复用（已闭合块 DOM 节点原地留存，仅重绘尾段，高频 delta 合批节流，收尾收敛为扁平 DOM）；
 *   3. CSS 长对话离屏隔离与流式段间距；
 *   4. Android 原生壳 turn-state 阶梯退避（JVM 真实方法执行）与线程池 / HTTP 连接池复用契约。
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHarness } from './support/app_harness.mjs';
import { renderMarkdown, splitStableMarkdown } from '../web/md.js';
import { createChatRenderer } from '../web/chat-renderer.js';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

/* ------------------------------------------------------------------ */
/* 1. Markdown 全块边界切分与全文等效                                   */
/* ------------------------------------------------------------------ */

await t('md：splitStableMarkdown 切点对长段落 / 表格 / 引用 / 列表 / 围栏与全文逐字节一致', () => {
  const samples = [
    '# 标题\n\n第一段包含 **加粗** 与 `code`。\n\n第二段还在写',
    '| 列A | 列B |\n|---|---|\n| 1 | 2 |\n\n| 列C | 列D |\n|---|---|\n| 3 |',
    '> 第一段引用\n> 续行\n\n- 列表一\n  - 缩进解释\n\n正在生成的尾部段落',
    '说明：\n```js\nconst a = 1;\n```\n紧接下一段\n\n```py\nprint("未闭合',
    '\n\n   \n首行前空行不应成空前缀\n\n第二段',
  ];

  for (const src of samples) {
    const { stable, tail } = splitStableMarkdown(src);
    assert.equal(stable + tail, src.replace(/\r\n?/g, '\n'), '切分前后文本拼接必须还原原文');
    const combined = `${stable ? renderMarkdown(stable) : ''}${tail ? renderMarkdown(tail) : ''}`;
    assert.equal(combined, renderMarkdown(src), `分块渲染必须与整篇渲染逐字节相等：\n${src}`);
  }

  // 确认没有任何代码块的纯文本多段落，也会产生非空 stable 前缀
  const noFence = splitStableMarkdown('第一段结论已经结束。\n\n正在输出第二段');
  assert.equal(noFence.stable, '第一段结论已经结束。\n\n');
  assert.equal(noFence.tail, '正在输出第二段');

  // 未闭合代码块绝不会切进去
  const unclosedFence = splitStableMarkdown('前缀完成。\n\n```ts\nconst x = 1;\n\nconst y = 2;');
  assert.equal(unclosedFence.stable, '前缀完成。\n\n');
  assert.equal(unclosedFence.tail.startsWith('```ts'), true);
});

/* ------------------------------------------------------------------ */
/* 2. chat-renderer 增量 DOM 复用、节流合批、finishTurn 收尾             */
/* ------------------------------------------------------------------ */

await t('chat-renderer：流式增量不销毁已闭合段落节点、高频 delta 被 75ms 节流、finishTurn 收敛为扁平 DOM', async () => {
  const h = createHarness({ debug: false });
  const state = { session: null, agentName: 'Hana', replaying: false };
  let clock = 1000;
  let decoratedNodes = [];
  let timers = [];
  const nextTimerId = (() => {
    let seq = 1;
    return () => seq++;
  })();

  const renderer = createChatRenderer({
    state,
    getElement: (id) => h.getEl(id),
    getHistoryView: () => null,
    cardController: null,
    fileUrls: () => ({}),
    paintAvatar: () => {},
    agentAvatarUrlById: () => null,
    userAvatarUrl: () => null,
    flash: () => {},
    onBusyChange: () => {},
    now: () => clock,
    streamThrottleMs: 75,
    setTimer: (fn, ms) => {
      const id = nextTimerId();
      timers.push({ id, fn, ms, runAt: clock + ms });
      return id;
    },
    clearTimer: (id) => {
      timers = timers.filter((entry) => entry.id !== id);
    },
    onBlocksRendered: (node) => decoratedNodes.push(node),
  });

  renderer.startAssistantTurn();
  renderer.addAssistantText('第一段');
  // 第一颗后续 delta：lastStreamRenderAt=0，立即进入 rAF
  renderer.addAssistantText('已闭合。\n\n第二段：');
  await h.settle(3);

  const stableBox = state.textEl.querySelector('.md-stream-stable');
  const tailBox = state.textEl.querySelector('.md-stream-tail');
  assert.ok(stableBox, '存在闭合前缀时应建立 .md-stream-stable');
  assert.ok(tailBox, '应建立 .md-stream-tail');
  const firstParaRef = stableBox.children[0];
  assert.ok(firstParaRef && firstParaRef.textContent.includes('第一段已闭合'), '第一段已落进稳定区');
  assert.ok(tailBox.textContent.includes('第二段：'), '尾巴只含第二段');

  // 在 20ms（< 75ms 节流窗口）内连发两次 delta：应被延迟合批，不重复触发 rAF 重绘
  clock += 20;
  const decoratedBeforeThrottle = decoratedNodes.length;
  renderer.addAssistantText('继续');
  renderer.addAssistantText('追加\n\n第三段开头');
  assert.equal(timers.length, 1, '75ms 节流窗内高频增量应合并成一个延迟定时器');
  assert.equal(timers[0].ms, 55, '剩余等待应精确对齐 streamThrottleMs - elapsed');
  assert.equal(decoratedNodes.length, decoratedBeforeThrottle, '节流窗到期前不应触发整块重绘');

  // 推进假时钟并触发节流器 + rAF
  clock = timers[0].runAt;
  const due = timers.shift();
  due.fn();
  await h.settle(3);

  // 验证原有稳定段落 DOM 节点引用保持完全不变（未被 innerHTML 重建销毁）
  assert.equal(stableBox.children[0], firstParaRef, '已闭合的第一段 DOM 节点必须保持同一对象引用');
  assert.equal(stableBox.children.length, 2, '稳定区仅增量追加了第二段节点');
  assert.ok(stableBox.children[1].textContent.includes('第二段：继续追加'));
  assert.ok(tailBox.textContent.includes('第三段开头'));

  // finishTurn 收尾：同步刷出所有待画文本并撤掉流式包装，还原为扁平 DOM
  renderer.addAssistantText('结尾。');
  renderer.finishTurn();
  assert.equal(timers.length, 0, 'finishTurn 必须清掉所有排队的流式定时器');
  const finalTextEl = h.getEl('transcript').querySelector('.turn-assistant-text');
  assert.equal(finalTextEl.querySelector('.md-stream-stable'), null, 'finishTurn 后不应保留增量包装容器');
  assert.equal(finalTextEl.querySelector('.md-stream-tail'), null);
  assert.ok(finalTextEl.textContent.includes('第三段开头结尾。'));
});

/* ------------------------------------------------------------------ */
/* 3. CSS 离屏隔离与流式间距                                           */
/* ------------------------------------------------------------------ */

await t('CSS：长对话 .turn 启用 content-visibility 离屏隔离且排除流式与卡片 iframe 轮', () => {
  const css = fs.readFileSync(path.join(repoRoot, 'web', 'style.css'), 'utf8');
  assert.match(css, /#transcript\s+\.turn:not\(\.streaming\):not\(:has\(iframe\)\)\s*\{[\s\S]*content-visibility:\s*auto/);
  assert.match(css, /contain:\s*layout style/);
  assert.match(css, /\.md-stream-stable:has\(\+\s*\.md-stream-tail:not\(:empty\)\)\s*>\s*\.md-p:last-child/);
});

/* ------------------------------------------------------------------ */
/* 4. Android 原生壳：线程池、连接池复用与 JVM 退避曲线校验               */
/* ------------------------------------------------------------------ */

await t('Android：turnWatch 使用固定线程池、正常路径不调 disconnect()，并验证 JVM shouldPollOnTick 退避曲线', () => {
  const javaPath = path.join(repoRoot, 'android', 'src', 'com', 'hanamobile', 'app', 'MainActivity.java');
  const java = fs.readFileSync(javaPath, 'utf8');
  assert.ok(java.includes('private final ExecutorService turnWatchExecutor'), '应复用固定线程池而非每次 new Thread');
  assert.ok(java.includes('turnWatchExecutor.shutdownNow();'), 'onDestroy 应停掉轮询线程池');
  assert.ok(java.includes('drainResponseStream('), '非 200 响应也应排干关闭响应流以便归还连接池');
  assert.ok(java.includes('if (connection != null && transportError) connection.disconnect();'), '仅传输异常时 disconnect');

  const extractMethod = (src, sig) => {
    const at = src.indexOf(sig);
    assert.ok(at >= 0, `缺少方法 ${sig}`);
    const open = src.indexOf('{', at);
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(at, i + 1);
      }
    }
    throw new Error(`方法括号不配平：${sig}`);
  };

  const methodSrc = extractMethod(java, 'static boolean shouldPollOnTick(int tickIndex, long elapsedMs)');
  const tmpDir = path.join(repoRoot, 'tests', 'artifacts', `perf-poll-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const probePath = path.join(tmpDir, 'PollBackoffProbe.java');
  fs.writeFileSync(
    probePath,
    `public final class PollBackoffProbe {
    private static final long TURN_WATCH_FAST_WINDOW_MS = 30_000L;
    private static final long TURN_WATCH_MEDIUM_WINDOW_MS = 120_000L;
    ${methodSrc}
    public static void main(String[] args) {
        // 0~30s: every tick
        for (int i = 0; i < 6; i++) {
            if (!shouldPollOnTick(i, 10_000L)) throw new AssertionError("fast tick " + i);
        }
        // 30~120s: even ticks only
        if (!shouldPollOnTick(6, 45_000L)) throw new AssertionError("medium tick 6");
        if (shouldPollOnTick(7, 45_000L)) throw new AssertionError("medium tick 7 should skip");
        // >=120s: every 3rd tick
        if (!shouldPollOnTick(12, 130_000L)) throw new AssertionError("slow tick 12");
        if (shouldPollOnTick(13, 130_000L)) throw new AssertionError("slow tick 13 should skip");
        if (shouldPollOnTick(14, 130_000L)) throw new AssertionError("slow tick 14 should skip");
        if (!shouldPollOnTick(15, 130_000L)) throw new AssertionError("slow tick 15");
        System.out.println("POLL_BACKOFF_OK");
    }
}
`,
    'utf8',
  );
  try {
    execFileSync('javac', ['--release', '17', '-encoding', 'UTF-8', '-d', tmpDir, probePath], { stdio: 'pipe' });
    const out = execFileSync('java', ['-cp', tmpDir, 'PollBackoffProbe'], { encoding: 'utf8' });
    assert.ok(out.includes('POLL_BACKOFF_OK'), `JVM 退避探测失败：${out}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

if (bad > 0) {
  console.error(`\nFAILED: ${bad} test(s) failed.`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
