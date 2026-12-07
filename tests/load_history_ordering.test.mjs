/* 重载代次：旧请求的失败不能回滚新请求的「整页替换」意图（P1-07②）
 *
 * loadHistory 可以叠着跑：回执重拉、首屏重试、回前台对账都可能在同一个 navEpoch
 * 里再进一次。改造前旧的那次在 silentBusy 失败时无条件把 historyPendingReplace
 * 清回 false——而新的一次刚刚把它置成 true，等着拿数据后整页替换。标记一被抹掉，
 * 新页就走成「追加」：屏上的旧历史原样留着，新页接在后面。
 *
 * 修法是给 loadHistory 编号，只有「自己仍是最后一次」的那次才能回滚。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(
  fileURLToPath(new URL('../web/conversation-controller.js', import.meta.url)),
  'utf8',
);

let bad = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

function extractFunction(body, signature) {
  const at = body.indexOf(signature);
  if (at < 0) return null;
  const braceAt = body.indexOf('{', at);
  if (braceAt < 0) return null;
  let depth = 0;
  for (let i = braceAt; i < body.length; i += 1) {
    const c = body[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return body.slice(at, i + 1);
    }
  }
  return null;
}

// loadHistory 的签名带解构参数（`{ clearNow = false, ... } = {}`），大括号配对会
// 提前命中参数里的 {，所以用切片：函数本身约一百多行，取 8000 字符足够覆盖到结尾。
const loadHistoryAt = src.indexOf('async function loadHistory({');
const loadHistory = loadHistoryAt >= 0 ? src.slice(loadHistoryAt, loadHistoryAt + 8000) : null;

t('loadHistory 有代次计数器并在入口自增', () => {
  assert.match(src, /let loadHistorySeq = 0;/, '缺 loadHistorySeq 声明');
  assert.ok(loadHistory, '没找到 loadHistory');
  assert.match(loadHistory, /loadHistorySeq \+= 1;/, '入口应推进代次');
  assert.match(loadHistory, /const myLoadSeq = loadHistorySeq;/, '应记住本次的代次');
  // 无会话时直接返回，不占号（那不算一次重载）；但一旦进入主流程就必须已经拿到号。
  const bumpAt = loadHistory.indexOf('loadHistorySeq += 1;');
  const mainAt = loadHistory.indexOf('suppressBusyBanner = Boolean(silentBusy);');
  assert.ok(bumpAt > 0, '应自增代次');
  assert.ok(mainAt > 0, '应能找到进入主流程的位置');
  assert.ok(bumpAt < mainAt, '自增必须早于主流程');
});

t('silentBusy 失败的回滚带代次守卫', () => {
  assert.ok(loadHistory, '没找到 loadHistory');
  const rollback = loadHistory.slice(loadHistory.indexOf('if (silentBusy && !opened && state.busy)'));
  assert.ok(rollback.length > 0, '没找到 silentBusy 失败分支');
  assert.match(
    rollback,
    /if \(loadHistorySeq === myLoadSeq\) \{/,
    '回滚前必须先确认自己仍是最后一次重载',
  );
  // 守卫要包住两个回滚动作，不能只包一个。
  const guarded = rollback.slice(0, rollback.indexOf('\n    }'));
  assert.match(guarded, /historyPageRendered = prevPageRendered;/, '应回滚 historyPageRendered');
  assert.match(guarded, /historyPendingReplace = false;/, '应回滚 historyPendingReplace');
});

t('成功路径消费标记时不受代次影响（它是最后一次，本来就该替换）', () => {
  // onPage 里真正换屏的那一处必须保持无条件，否则正常重载永远不替换。
  const at = src.indexOf('if (historyPendingReplace && page && !page.prepend)');
  assert.ok(at > 0, '没找到 onPage 的替换判定');
  const snippet = src.slice(at, at + 160);
  assert.ok(!/loadHistorySeq/.test(snippet), '换屏判定不该被代次门挡住');
  assert.match(snippet, /replaceTranscriptHistory\(\);/, '应仍然调用整页替换');
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
