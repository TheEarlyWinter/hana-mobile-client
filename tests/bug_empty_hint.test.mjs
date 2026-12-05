/* tests/bug_empty_hint.test.mjs — Bug #3：空会话提示的生命周期（独立标记、即时清退、仅在回空时恢复）
 *
 * 背景：
 *   旧实现在 conversation-controller.renderHistoryPage 里用通用 appendSystem('这个会话还没有消息。')
 *   挂载空会话提示；用户在空会话（含 Home 直发新对话、+ 新建 Chat 对话、切入空历史会话）发第一条
 *   消息后，提示一直死死钉在用户气泡与「正在思考…」上方，直到整轮结束重载才会消失。
 *
 * 本测试锁住三层契约：
 *   1. 空会话提示有独立类名与标记（.msg-empty-hint + dataset.emptyHint='1'），
 *      不与真实系统消息（.msg-system / .msg-system.error，含「附件还在处理，稍等一下再发」）互相误伤；
 *   2. 任意真实内容、本地乐观消息、历史页块或流式占位（appendUser / appendInterjection / showPending /
 *      startAssistantTurn / appendCard / appendFileCards / appendHistoryFileCards / appendSystem /
 *      renderEntry）开始渲染时，空提示立刻自动清退，且不留残影；
 *   3. 仅当页面重新回到“确认空会话且转录区确无实质内容”时才恢复（例如：showPending 30s 超时或
 *      clearPending 退回空态、独立 renderEntry 空消息/未处理 subagent 回滚、重新加载成 count=0 && !hasMore）；
 *      切换会话/重置轮次、非空会话 pending 超时、历史请求失败、localSendVisibleMs 保护窗口内重载均不得误恢复。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

const h = createHarness();
h.doc.hasFocus = () => true;
const { createChatRenderer } = await import('../web/chat-renderer.js');
const { createEventRouter } = await import('../web/event-router.js');
const { createHistoryPaginationView } = await import('../web/history-pagination-view.js');
const { createStreamState } = await import('../web/stream-state.js');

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

function createFakeTimers() {
  const list = [];
  return {
    list,
    setTimer(fn, ms) {
      const entry = { fn, ms, cleared: false };
      list.push(entry);
      return entry;
    },
    clearTimer(entry) {
      if (entry) entry.cleared = true;
    },
    live() {
      return list.filter((entry) => !entry.cleared);
    },
    fire(entry) {
      entry.fn();
    },
  };
}

function bootUnit({ renderSubagent = null } = {}) {
  const transcript = h.makeNode('div', 'unit-transcript');
  transcript.scrollHeight = 600;
  transcript.clientHeight = 600;
  const timers = createFakeTimers();

  const state = {
    session: { sessionId: 's-empty-unit', path: 'C:/sessions/empty-unit', agentName: 'Hana' },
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

  const renderer = createChatRenderer({
    state,
    getElement: (id) => (id === 'transcript' ? transcript : h.getEl(id)),
    getHistoryView: () => historyView,
    cardController: {
      render: (ev) => {
        const card = h.makeNode('div');
        card.className = 'turn card-controller-wrapper';
        card.textContent = ev?.title || 'CARD';
        return card;
      },
    },
    fileUrls: { forFile: async () => ({ readUrl: null, downloadUrl: null }) },
    paintAvatar: () => {},
    agentAvatarUrlById: () => '',
    userAvatarUrl: () => '',
    flash: () => {},
    onBusyChange: () => {},
    renderSubagent,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const router = createEventRouter({
    state,
    getElement: (id) => (id === 'transcript' ? transcript : h.getEl(id)),
    renderer,
    sockets: { requestContextUsage() {} },
    cardBridge: null,
    streamState: createStreamState(),
    flash: () => {},
    setBusy: () => {},
    loadSessions: async () => {},
    loadHistory: async () => {},
    chatSubtitle: () => '',
    debug: false,
  });

  return { state, renderer, router, transcript, historyView, timers };
}

const emptyHints = (box) => box.querySelectorAll('.msg-empty-hint');
const systemLines = (box) => box.querySelectorAll('.msg-system');
const genuineSystems = (box) => systemLines(box).filter((n) => !n.classList.contains('msg-empty-hint'));

/* ================================================================== */
/* 1. 单元 + EventRouter 契约                                          */
/* ================================================================== */

await t('空提示具备独立标记且幂等，不与真实 system/error 消息混淆', async () => {
  const u = bootUnit();

  const first = u.renderer.showEmptyHint();
  const second = u.renderer.showEmptyHint();
  assert.ok(first === second, '重复调用 showEmptyHint 应复用同一个提示节点');
  assert.equal(emptyHints(u.transcript).length, 1);
  assert.equal(first.dataset.emptyHint, '1');
  assert.ok(first.classList.contains('msg-system'), '保留 .msg-system 视觉样式');
  assert.ok(first.classList.contains('msg-empty-hint'), '具备独立 .msg-empty-hint 类');
  assert.equal(h.textOf(first), '这个会话还没有消息。');

  // 真实非错误系统提示与 error 系统提示不能被 clearEmptyHint 误删
  u.renderer.clearEmptyHint();
  assert.equal(emptyHints(u.transcript).length, 0);

  u.renderer.appendSystem('附件还在处理，稍等一下再发');
  u.renderer.appendSystem('发送超时', true);
  assert.equal(genuineSystems(u.transcript).length, 2, '真实 system 消息应保留');

  // 已有实质 system 消息时，showEmptyHint 不得覆写或追加到非空转录区
  assert.equal(u.renderer.showEmptyHint(), null);
  assert.equal(emptyHints(u.transcript).length, 0);

  // 调用 clearEmptyHint 仍不伤及真实 system 消息
  u.renderer.clearEmptyHint();
  assert.equal(genuineSystems(u.transcript).length, 2);
  assert.ok(h.textOf(u.transcript).includes('附件还在处理，稍等一下再发'));
  assert.ok(h.textOf(u.transcript).includes('发送超时'));
});

await t('已有空提示时收到真实系统消息：空提示清退，真实系统消息保留', async () => {
  const u = bootUnit();
  u.renderer.showEmptyHint();
  assert.equal(emptyHints(u.transcript).length, 1);

  u.renderer.appendSystem('附件还在处理，稍等一下再发');
  assert.equal(emptyHints(u.transcript).length, 0, '真实系统提示落地应清退空会话提示');
  assert.equal(genuineSystems(u.transcript).length, 1);
  assert.ok(!h.textOf(u.transcript).includes('这个会话还没有消息'));
});

await t('各类渲染入口开始渲染时均立刻清退空提示', async () => {
  // 1) appendUser
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.appendUser('第一句用户消息');
    assert.equal(emptyHints(u.transcript).length, 0, 'appendUser 必须清掉空提示');
    assert.ok(h.textOf(u.transcript).includes('第一句用户消息'));
  }

  // 2) appendInterjection
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.appendInterjection('插话一句');
    assert.equal(emptyHints(u.transcript).length, 0, 'appendInterjection 必须清掉空提示');
    assert.ok(h.textOf(u.transcript).includes('插话一句'));
  }

  // 3) showPending
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.showPending();
    assert.equal(emptyHints(u.transcript).length, 0, 'showPending 必须清掉空提示');
    assert.equal(u.transcript.querySelectorAll('.pending-tip').length, 1);
    u.renderer.resetTurnState();
  }

  // 4) startAssistantTurn + addAssistantText
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.startAssistantTurn();
    assert.equal(emptyHints(u.transcript).length, 0, 'startAssistantTurn 必须清掉空提示');
    u.renderer.addAssistantText('流式回复正文');
    assert.equal(emptyHints(u.transcript).length, 0);
  }

  // 5) appendCard
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.appendCard({ title: '交互卡片' });
    assert.equal(emptyHints(u.transcript).length, 0, 'appendCard 必须清掉空提示');
    assert.ok(h.textOf(u.transcript).includes('交互卡片'));
  }

  // 6) appendFileCards（直接挂载）& 历史 file entry（内部走 appendHistoryFileCards）
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    const ok = u.renderer.appendFileCards([{ name: 'report.txt', size: 12 }], u.transcript);
    assert.equal(ok, true);
    assert.equal(emptyHints(u.transcript).length, 0, 'appendFileCards 必须清掉空提示');
  }
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.beginHistoryPage();
    const ok = u.renderer.renderEntry({ type: 'file', fileName: 'note.md', name: 'note.md', size: 24 });
    u.renderer.endHistoryPage();
    assert.equal(ok, true);
    assert.equal(emptyHints(u.transcript).length, 0, '历史 file entry（appendHistoryFileCards）必须清掉空提示');
  }

  // 7) renderEntry：user / assistant / subagent
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.beginHistoryPage();
    const ok = u.renderer.renderEntry({ role: 'user', content: '历史首条用户消息', timestamp: '2026-11-15T10:00:00.000Z' });
    u.renderer.endHistoryPage();
    assert.equal(ok, true);
    assert.equal(emptyHints(u.transcript).length, 0, 'renderEntry(user) 必须清掉空提示');
  }
  {
    let seenHintCountInsideSubagent = -1;
    const u = bootUnit({
      renderSubagent: (entry, opts) => {
        seenHintCountInsideSubagent = emptyHints(u.transcript).length;
        const card = h.makeNode('div');
        card.className = 'subagent-card';
        card.textContent = entry.title || 'subagent';
        (opts?.host || u.transcript).appendChild(card);
        return true;
      },
    });
    u.renderer.showEmptyHint();
    const ok = u.renderer.renderEntry({ type: 'subagent', title: '研究分身' });
    assert.equal(ok, true);
    assert.equal(seenHintCountInsideSubagent, 0, 'renderSubagent 调用前就必须清退空提示，避免误判成 host');
    assert.equal(emptyHints(u.transcript).length, 0);
  }
});

await t('仅有分页 chrome 节点时仍算空会话，但前插出真历史条目后立刻清除空提示', async () => {
  const u = bootUnit();
  u.historyView.setState({ hasMore: true, loading: false });
  assert.ok(u.transcript.querySelectorAll('.history-pagination-bar').length >= 1);

  assert.ok(u.renderer.showEmptyHint(), '只有 pagination chrome 时仍允许挂空提示');
  assert.equal(emptyHints(u.transcript).length, 1);

  u.renderer.beginHistoryPage({ preserveLiveTurn: false });
  u.renderer.renderEntry({
    role: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: '补到一条历史' }] },
  });
  u.renderer.endHistoryPage();

  assert.equal(emptyHints(u.transcript).length, 0);
  assert.ok(h.textOf(u.transcript).includes('补到一条历史'));
});

await t('恢复语义：仅在确实退回空白时恢复；非空或切会话/重置均不误恢复', async () => {
  // 1) 空会话 -> showPending -> 30s 超时且无实质内容 -> 恢复空提示
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.showPending();
    assert.equal(emptyHints(u.transcript).length, 0);
    assert.equal(u.timers.live().length, 1);
    u.timers.fire(u.timers.live()[0]);
    assert.equal(u.transcript.querySelectorAll('.pending-tip').length, 0);
    assert.equal(emptyHints(u.transcript).length, 1, 'pending 超时后若仍空，应恢复空提示');
  }

  // 2) 空会话 -> showPending -> clearPending（例如 idle without turn）-> 恢复空提示
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.showPending();
    u.renderer.clearPending();
    assert.equal(emptyHints(u.transcript).length, 1, 'clearPending 退回空白时应恢复空提示');
  }

  // 3) 非空提示起步（未调 showEmptyHint）-> showPending -> 超时/clearPending -> 不得凭空制造空提示
  {
    const u = bootUnit();
    u.renderer.showPending();
    u.timers.fire(u.timers.live()[0]);
    assert.equal(emptyHints(u.transcript).length, 0, '普通 pending 超时绝不可伪造空提示');
    u.renderer.showPending();
    u.renderer.clearPending();
    assert.equal(emptyHints(u.transcript).length, 0);
  }

  // 4) 空会话 -> showPending -> resetTurnState（切会话/登出）-> 不得恢复
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.showPending();
    u.renderer.resetTurnState();
    assert.equal(emptyHints(u.transcript).length, 0, 'resetTurnState 切走时不得把空提示留回屏上');
  }

  // 5) 空会话 -> appendUser -> showPending -> clearPending -> 有用户气泡且已非空会话，不得恢复
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.appendUser('已经发出去的消息');
    u.renderer.showPending();
    u.renderer.clearPending();
    assert.equal(emptyHints(u.transcript).length, 0);
  }

  // 6) 空会话 -> showPending -> router 收到 error -> pending 消失且只留错误，不显示空提示
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.showPending();
    u.router.handleEvent({ type: 'error', message: '模型返回失败' });
    assert.equal(u.transcript.querySelectorAll('.pending-tip').length, 0);
    assert.equal(emptyHints(u.transcript).length, 0);
    assert.equal(genuineSystems(u.transcript).length, 1);
    assert.ok(h.textOf(u.transcript).includes('模型返回失败'));
  }

  // 7) 独立 renderEntry 未画出实质内容时回滚恢复
  {
    const u = bootUnit({ renderSubagent: () => false });
    u.renderer.showEmptyHint();
    const drewEmptyAssistant = u.renderer.renderEntry({
      role: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: '   ' }] },
    });
    assert.equal(drewEmptyAssistant, false);
    assert.equal(emptyHints(u.transcript).length, 1, '空 assistant 回滚后应恢复空提示');

    const drewSubagent = u.renderer.renderEntry({ type: 'subagent', title: '未处理' });
    assert.equal(drewSubagent, false);
    assert.equal(emptyHints(u.transcript).length, 1, '未处理 subagent 回滚后应恢复空提示');
  }

  // 8) preserveLiveTurn 历史对账期间遇到 0 条旧页时，如果实时轮已经上屏，绝不可误插回空提示
  {
    const u = bootUnit();
    u.renderer.showEmptyHint();
    u.renderer.startAssistantTurn();
    u.renderer.beginHistoryPage({ preserveLiveTurn: true });
    u.renderer.endHistoryPage();
    assert.equal(u.renderer.showEmptyHint(), null);
    assert.equal(emptyHints(u.transcript).length, 0);
  }
});

/* ================================================================== */
/* 2. 端到端 App 链路：Home 直发 / + 新建 Chat 对话 / 重载与失败分支    */
/* ================================================================== */

const BASE_PATH = 'C:/sessions/empty-hint';
let createdSeq = 0;
let historyResponse = { messages: [], blocks: [], hasMore: false };
let failNextHistory = false;
let sessionsList = [];

h.setFetch(async (url) => {
  const path = String(url).split('?')[0];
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
  if (path === '/api/sessions/new') {
    createdSeq += 1;
    const sid = `sess-empty-${createdSeq}`;
    const item = { sessionId: sid, path: `${BASE_PATH}/${sid}.jsonl`, title: '新对话', agentId: 'agent-1' };
    sessionsList = [item, ...sessionsList];
    return h.jsonRes(item);
  }
  if (path === '/api/sessions/messages') {
    if (failNextHistory) {
      failNextHistory = false;
      return h.jsonRes({ error: 'history error' }, { ok: false, status: 500 });
    }
    return h.jsonRes(historyResponse);
  }
  if (path === '/api/sessions') return h.jsonRes(sessionsList);
  throw new Error(`unexpected fetch: ${url}`);
});

const hana = await h.loadApp();
const S = hana.S;
await h.waitFor(() => S.currentAgent, 'boot 完成');

const appTranscript = () => h.getEl('transcript');
const appText = () => h.textOf(appTranscript());
const appEmptyHints = () => appTranscript().querySelectorAll('.msg-empty-hint');

function attachReadyWs(sentFrames) {
  S.ws = {
    readyState: 1,
    send(raw) {
      sentFrames.push(JSON.parse(String(raw)));
    },
  };
  S.wsReady = true;
}

await t('App 端到端：+ 新建 Chat 对话显示空提示 → 发送第一条并流式思考/输出期间空提示全程消失', async () => {
  historyResponse = { messages: [], blocks: [], hasMore: false };
  await hana.newSession('home');
  await h.settle(6);

  assert.equal(appEmptyHints().length, 1, '新空会话初始应显示独立空提示');
  assert.ok(appText().includes('这个会话还没有消息'));

  const sentFrames = [];
  attachReadyWs(sentFrames);

  h.getEl('input').value = '你好 Hana，第一条测试消息';
  h.getEl('input').dispatchEvent({ type: 'input' });
  await hana.sendMessage();
  await h.settle(3);

  assert.equal(appEmptyHints().length, 0, '乐观上屏用户气泡后，「这个会话还没有消息」必须立即移除');
  assert.ok(!appText().includes('这个会话还没有消息'), `发送后不应再出现空提示：${appText()}`);
  assert.ok(appText().includes('你好 Hana，第一条测试消息'));
  assert.equal(sentFrames.length, 1);

  // 服务端回显本端刚发的用户消息 -> 挂「正在思考」占位块
  hana.handleEvent({ type: 'session_user_message', text: '你好 Hana，第一条测试消息' });
  assert.equal(appEmptyHints().length, 0, '挂起「正在思考」期间也不许出现空提示');
  assert.ok(appTranscript().querySelectorAll('.pending-tip').length >= 1, '此时应可见正在思考占位块');

  // 流式思考与正文输出
  hana.handleEvent({ type: 'thinking_start' });
  hana.handleEvent({ type: 'thinking_delta', delta: '先理一下思路' });
  hana.handleEvent({ type: 'thinking_end' });
  hana.handleEvent({ type: 'text_delta', delta: '收到！正在流式回答中。' });

  assert.equal(appEmptyHints().length, 0, '流式思考与 text_delta 期间不许出现空提示');
  assert.ok(!appText().includes('这个会话还没有消息'));
  assert.ok(appText().includes('收到！正在流式回答中。'));

  // 轮次收尾
  hana.handleEvent({ type: 'status', isStreaming: false });
  assert.equal(appEmptyHints().length, 0);
});

await t('App 端到端：Home sendFromHome 直发新对话 → 不残余「这个会话还没有消息。」', async () => {
  historyResponse = { messages: [], blocks: [], hasMore: false };

  // 先让前面残留的假 S.ws 退掉，走真实的 connectWS -> MockWebSocket.open()
  S.ws = null;
  S.wsReady = false;
  const origWsCount = h.MockWebSocket.instances.length;
  h.getEl('homeInput').value = '从首页发出的第一句话';
  h.getEl('homeInput').dispatchEvent({ type: 'input' });

  const sending = hana.sendFromHome();
  await h.waitFor(() => {
    if (h.MockWebSocket.instances.length > origWsCount) {
      const ws = h.MockWebSocket.instances[h.MockWebSocket.instances.length - 1];
      ws.open();
    }
    return S.wsReady && S.session?.path?.includes('sess-empty-');
  }, 'sendFromHome 新建并打开 WS');
  await sending;
  await h.settle(4);

  assert.equal(appEmptyHints().length, 0, `Home 直发落地后绝不可滞留空会话提示；toast=${h.getEl('toast').textContent}`);
  assert.ok(!appText().includes('这个会话还没有消息'));
  assert.ok(appText().includes('从首页发出的第一句话'), `transcript 应出现用户消息；实际=${appText()}`);

  // 进入流式回答直到完成，空提示始终不存在
  hana.handleEvent({ type: 'session_user_message', text: '从首页发出的第一句话' });
  assert.equal(appEmptyHints().length, 0);
  hana.handleEvent({ type: 'text_delta', delta: 'Home 直发首轮回复' });
  assert.equal(appEmptyHints().length, 0);
  assert.ok(appText().includes('Home 直发首轮回复'));
  hana.handleEvent({ type: 'status', isStreaming: false });
  assert.equal(appEmptyHints().length, 0);
});

await t('App 端到端：保护窗口内重载空历史、历史加载失败、真实切回空会话的边界行为', async () => {
  // 1) localSendVisibleMs 窗口内重载（后端返回空页）：应保住本端气泡且不显示空提示
  const sidLocal = S.session.sessionId;
  const pathLocal = S.session.path;
  historyResponse = { messages: [], blocks: [], hasMore: false };
  await hana.openSession({ sessionId: sidLocal, path: pathLocal, title: '本地兜底' });
  await h.settle(5);
  assert.ok(appText().includes('从首页发出的第一句话'), 'localSendVisible 应保留刚发的消息');
  assert.equal(appEmptyHints().length, 0, '保留本地消息时不可显示空会话提示');

  // 2) 打开一个真正空会话（非刚发送会话）：显示空提示；历史失败时不篡改当前已有非空内容
  const cleanEmpty = { sessionId: 'sess-clean-empty', path: `${BASE_PATH}/sess-clean-empty.jsonl`, title: '干净空会话' };
  historyResponse = { messages: [], blocks: [], hasMore: false };
  await hana.openSession(cleanEmpty);
  await h.settle(5);
  assert.equal(appEmptyHints().length, 1, '打开干净空会话应显示空提示');

  // 先打开一个有消息的会话，再重载失败 -> 不得凭空冒出空提示
  const nonEmpty = { sessionId: 'sess-non-empty', path: `${BASE_PATH}/sess-non-empty.jsonl`, title: '非空会话' };
  historyResponse = {
    messages: [{ id: 'm1', role: 'user', content: '已有历史内容', timestamp: '2026-11-15T10:00:00.000Z' }],
    blocks: [],
    hasMore: false,
  };
  await hana.openSession(nonEmpty);
  await h.settle(5);
  assert.equal(appEmptyHints().length, 0);
  assert.ok(appText().includes('已有历史内容'));

  failNextHistory = true;
  await hana.loadHistory({ preserveScroll: true });
  await h.settle(5);
  assert.equal(appEmptyHints().length, 0, '历史请求失败时不得伪造空会话提示');
});

if (bad) {
  console.log(`\n${bad} 个用例失败`);
  process.exitCode = 1;
}
