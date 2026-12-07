/* 思考占位不能把已经脱钩的用户拽回底部（P1-06 收口）
 *
 * showPending 以前先量几何 nearBottom()，再用 force 贴底。两个问题叠在一起：
 *   1. 位置还在 160px 阈值内不代表用户想跟（上滑 10px 就会被判成「在看底部」）；
 *   2. force 会直接把 scrollPin 的意图重置回「跟随」，用户的手势被无声覆盖。
 *
 * 这里锁两件事：判定用 isPinned()（意图），贴底用不带 force 的那条路。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHarness } from './support/app_harness.mjs';

/* 夹具必须在真模块 import 之前落地：web/*.js 在模块作用域里就会摸 document / window。 */
const h = createHarness();
const { createChatRenderer } = await import('../web/chat-renderer.js');
const { createHistoryPaginationView } = await import('../web/history-pagination-view.js');

const rendererSrc = fs.readFileSync(fileURLToPath(new URL('../web/chat-renderer.js', import.meta.url)), 'utf8');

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

/** showPending 的函数体，供结构断言用。 */
function showPendingBody() {
  const at = rendererSrc.indexOf('function showPending()');
  assert.ok(at > 0, '没找到 showPending');
  const end = rendererSrc.indexOf('\n  /* ---- 助手消息 ---- */', at);
  assert.ok(end > at, '没找到 showPending 的结尾标记');
  return rendererSrc.slice(at, end);
}

t('showPending 同时要求滚动意图与位置，不单看几何', () => {
  const body = showPendingBody();
  assert.match(
    body,
    /scrollPin\.isPinned\(\) && scrollPin\.nearBottom\(\)/,
    '两个条件都要：只看几何会把上滑 10px 的人当成在看底部；只看意图则会在从没收到 scroll 事件时（初值 true）把翻了十屏的人当成在底部',
  );
  assert.ok(!/const follow = scrollPin\.nearBottom\(\);/.test(body), '不能只量几何');
  assert.ok(!/const follow = scrollPin\.isPinned\(\);/.test(body), '不能只看意图');
});

t('showPending 不用 force 贴底（否则会覆盖用户手势）', () => {
  const body = showPendingBody();
  assert.ok(!/scrollToBottom\(true\)/.test(body), 'showPending 里不该出现 scrollToBottom(true)：force 会把 pinned 重置回跟随');
});

/* ------------------------------ 行为侧 ------------------------------ */

const SESSION = { path: 'C:/tmp/chat-renderer-test.jsonl', sessionId: 's-pending-follow' };

function boot() {
  const transcript = h.getEl('transcript');
  transcript.replaceChildren();
  transcript.scrollTop = 0;
  transcript.scrollHeight = 600;
  transcript.clientHeight = 600;

  const state = {
    session: { ...SESSION, agentName: 'Hana' },
    agentName: 'Hana',
    userName: '你',
    turn: null,
    turnBody: null,
    turnFootEl: null,
    turnMeta: null,
    textEl: null,
    streamingRaw: '',
    thinkAt: 0,
    replaying: false,
    moodEl: null,
    moodRaw: '',
    busy: false,
    turnStart: 0,
    firstTokenMs: 0,
    charCount: 0,
    speed: 0,
    sentInputs: new Set(),
    lastLocalUser: null,
  };

  const historyView = createHistoryPaginationView({
    document: h.doc,
    container: transcript,
    onLoadOlder: () => {},
  });

  return createChatRenderer({
    state,
    getElement: (id) => h.getEl(id),
    getHistoryView: () => historyView,
    cardController: { render: () => h.makeNode('div') },
    fileUrls: { forFile: async () => ({ readUrl: null, downloadUrl: null }) },
    paintAvatar: () => {},
    agentAvatarUrlById: () => '',
    userAvatarUrl: () => '',
    flash: () => {},
    onBusyChange: () => {},
  });
}

t('位置还在阈值内但用户已上滑：思考占位不把他拽回底部', () => {
  const renderer = boot();
  const transcript = h.getEl('transcript');

  // 关键场景：「位置在底部阈值内」与「用户想跟随」不是一件事。
  // 这里只上滑 80px（160px 阈值内，纯几何判定会当成还在看底部），但动作本身
  // 就是用户离开了底部。旧代码会 force 贴底，把 scrollTop 推回 3400。
  transcript.scrollHeight = 4000;
  transcript.clientHeight = 600; // 底部 = 3400
  transcript.scrollTop = 3400;

  // 第一次到达：内部 scrollPin 在这里 attach，同时建立 lastTop 基线。
  renderer.showPending();
  transcript.dispatchEvent({ type: 'scroll' });

  transcript.scrollTop = 3320; // 上滑 80px，仍在 160px 阈值内
  transcript.dispatchEvent({ type: 'scroll' });

  renderer.showPending();

  assert.equal(transcript.scrollTop, 3320, '脱钩状态下思考占位不该改变滚动位置');
});

t('贴着底部时，思考占位照旧跟随（不把正常路径一起关掉）', () => {
  const renderer = boot();
  const transcript = h.getEl('transcript');

  transcript.scrollHeight = 4000;
  transcript.clientHeight = 600;
  transcript.scrollTop = 3400; // 正好在底部
  renderer.showPending();
  transcript.dispatchEvent({ type: 'scroll' });

  renderer.showPending();

  assert.ok(transcript.scrollTop >= 3400, '在底部时应继续跟随');
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
