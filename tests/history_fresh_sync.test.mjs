/* 板块一回归：活跃会话开屏穿透 + scheduleHistorySync 强制新鲜 + 翻页不变量保留
 *
 * 锁住三件事：
 *   1. openSession 收到 listStatus.isStreaming / hasActiveBackgroundWork / status.isStreaming
 *      时带 _nc= 直达上游，静止态普通打开不带 _nc=（保住网关秒开快照）；
 *   2. 宿主 idle 收尾（scheduleHistorySync）发出的补拉带 _nc=，绝不重读旧快照；
 *   3. 翻过更早页（olderPagesLoaded > 0）之后，即使传 { fresh: true } 也遵守不变量 6，
 *      不冲掉已加载的更早历史。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

const h = createHarness();
const messageUrls = [];

let pageMode = 'latest';
h.setFetch(async (url) => {
  const raw = String(url);
  const path = raw.split('?')[0];
  if (path === '/api/web-auth/session') {
    return h.jsonRes({ authenticated: true, principal: { id: 'user-1' } });
  }
  if (path === '/api/mobile/bootstrap') {
    return h.jsonRes({
      agents: [{ id: 'agent-1', name: 'Hana', isPrimary: true }],
      userName: 'qa',
      homeFolder: 'C:/work/workspace',
    });
  }
  if (path === '/api/sessions') return h.jsonRes([]);
  if (path === '/api/sessions/messages') {
    messageUrls.push(raw);
    const u = new URL(raw, 'http://localhost');
    if (u.searchParams.has('before')) {
      return h.jsonRes({
        messages: [
          {
            id: '10',
            role: 'user',
            content: 'OLDER-PAGE-10',
            timestamp: '2026-11-15T10:00:00.000Z',
          },
        ],
        blocks: [],
        hasMore: false,
      });
    }
    if (pageMode === 'with-more') {
      return h.jsonRes({
        messages: [
          {
            id: '50',
            role: 'user',
            content: 'TAIL-PAGE-50',
            timestamp: '2026-11-15T10:05:00.000Z',
          },
        ],
        blocks: [],
        hasMore: true,
      });
    }
    return h.jsonRes({
      messages: [
        {
          id: '1',
          role: 'user',
          content: 'HELLO-1',
          timestamp: '2026-11-15T10:00:00.000Z',
        },
      ],
      blocks: [],
      hasMore: false,
    });
  }
  throw new Error('unexpected fetch: ' + raw);
});

const hana = await h.loadApp();
const S = hana.S;
await h.waitFor(() => S.currentAgent, 'boot 完成');

const lastSocket = () => h.MockWebSocket.instances.at(-1);
const transcriptText = () => h.textOf(h.getEl('transcript'));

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

await t('openSession：有后台子代理或流式状态时带 _nc，静止态不带 _nc', async () => {
  messageUrls.length = 0;
  await hana.openSession({
    sessionId: 'sess-bg',
    path: 'C:/sessions/bg.jsonl',
    title: '后台在跑',
    agentId: 'agent-1',
    listStatus: { hasActiveBackgroundWork: true, isStreaming: false },
  });
  assert.equal(messageUrls.length, 1);
  assert.match(messageUrls[0], /_nc=/, '后台有活跃工作时首屏必须绕过缓存');

  await hana.openSession({
    sessionId: 'sess-idle',
    path: 'C:/sessions/idle.jsonl',
    title: '静止会话',
    agentId: 'agent-1',
    listStatus: { hasActiveBackgroundWork: false, isStreaming: false },
  });
  assert.equal(messageUrls.length, 2);
  assert.doesNotMatch(messageUrls[1], /_nc=/, '静止会话打开仍走常规尾快照通道');
});

await t('scheduleHistorySync（onSessionIdle 触发）发的补拉带 _nc', async () => {
  messageUrls.length = 0;
  const session = {
    sessionId: 'sess-sync',
    path: 'C:/sessions/sync.jsonl',
    title: 'idle 同步',
    agentId: 'agent-1',
  };
  await hana.openSession(session);
  const ws = lastSocket();
  ws.open();
  await h.waitFor(() => S.wsReady, 'WS 连接就绪');

  // 走真实 turn 开始 → turn 结束（onSessionIdle → scheduleHistorySync）
  ws.push({
    type: 'status',
    isStreaming: true,
    sessionId: session.sessionId,
    sessionPath: session.path,
  });
  await h.settle(4);
  const beforeSyncCount = messageUrls.length;
  ws.push({
    type: 'status',
    isStreaming: false,
    sessionId: session.sessionId,
    sessionPath: session.path,
  });

  await h.waitFor(() => messageUrls.length === beforeSyncCount + 1, '400ms 后 scheduleHistorySync 应发起补拉', 2000);
  const syncUrl = messageUrls.at(-1);
  assert.match(syncUrl, /_nc=/, `scheduleHistorySync 补拉必须带 _nc，实际：${syncUrl}`);
});

await t('不变量 6：翻过更早页后，loadHistory({ fresh: true }) 仍不冲掉已翻历史', async () => {
  pageMode = 'with-more';
  messageUrls.length = 0;
  await hana.openSession({
    sessionId: 'sess-inv6',
    path: 'C:/sessions/inv6.jsonl',
    title: '翻页不变量',
    agentId: 'agent-1',
  });
  await h.waitFor(() => transcriptText().includes('TAIL-PAGE-50'), '最新页上屏');

  await hana.loadOlderPage();
  await h.waitFor(() => transcriptText().includes('OLDER-PAGE-10'), '更早页上屏');

  const countBefore = messageUrls.length;
  const ok = await hana.loadHistory({ fresh: true });
  await h.settle(6);
  assert.equal(ok, undefined);
  assert.equal(messageUrls.length, countBefore, '翻过历史后 fresh 补拉也不该发整页替换请求');
  assert.ok(transcriptText().includes('OLDER-PAGE-10'), '更早页必须保留');
  assert.ok(transcriptText().includes('TAIL-PAGE-50'), '最新页必须保留');
});

await t('回归：新会话生成中（stream_resume idle/focus 返回），不弹出「[重试] 正在生成回复，稍后重新加载会话」', async () => {
  pageMode = 'latest';
  messageUrls.length = 0;
  const session = {
    sessionId: 'sess-new-busy',
    path: 'C:/sessions/new-busy.jsonl',
    title: '新对话',
    agentId: 'agent-1',
    isNew: true,
    messageCount: 0,
  };
  await hana.openSession(session);
  const ws = lastSocket();
  ws.open();
  await h.waitFor(() => S.wsReady, 'WS 连接就绪');

  // 模拟新会话刚连上时发来 stream_resume(runtimeIsStreaming=false)，排进 400ms 后台同步；
  // 紧接着用户就发出消息进入生成态（S.busy = true）。
  ws.push({
    type: 'stream_resume',
    sessionId: session.sessionId,
    sessionPath: session.path,
    events: [],
    runtimeIsStreaming: false,
  });
  S.busy = true;
  await h.settle(30);
  await new Promise((resolve) => setTimeout(resolve, 460));

  const bar = h.getEl('transcript').querySelector('.history-pagination-bar');
  const status = bar?.querySelector('.history-pagination-status')?.textContent || '';
  assert.equal(bar?.hidden, true, `生成期后台同步不该亮出控制带，实际 hidden=${bar?.hidden} text=${status}`);
  assert.equal(status, '', `生成期不该误报 busy 提示，实际：${status}`);

  // 即使在途 silentBusy 请求回来前进入 busy，也不应把控制带顶出来。
  const p = hana.loadHistory({ fresh: true, silentBusy: true });
  await p;
  const barAfterSilent = h.getEl('transcript').querySelector('.history-pagination-bar');
  assert.equal(barAfterSilent?.hidden, true, 'silentBusy 撞上 busy 时必须保持隐藏');
  S.busy = false;
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
