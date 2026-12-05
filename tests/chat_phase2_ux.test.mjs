/* tests/chat_phase2_ux.test.mjs — Phase 2 对话与渲染体验契约
 *
 * 锁定两块纯前端交付：
 *   1. 已知 0 消息新/空会话跳过首屏 #chatSkeleton 与「加载中…」条闪屏
 *      （web/conversation-controller.js）：
 *      - newSession()（isNew:true, messageCount:0）：立即显示空提示，骨架与加载条不闪；
 *      - 已知 messageCount:0（直传或命中 state.sessions，含 sendFromHome 列表回写）：跳过骨架与加载条；
 *      - streaming 活跃会话 / 非 0 / 未知 messageCount：保持 #chatSkeleton 兜底；
 *      - 空新会话首屏加载失败 → 清掉空提示并露错误；用户点重试 → !transcriptRendered 恢复骨架。
 *   2. 思考与内心嘀咕轻量头部布局钩子（web/chat-renderer.js）：
 *      - .turn-meta 与 .mood-strip 收进 .turn-body 顶部的 .turn-meta-row，无内容时整条 hidden；
 *      - 仅思考（无工具）标 .is-compact，与 .mood-strip.is-compact 带上 .has-pair / sibling 钩子；
 *      - 出现工具操作后 .turn-meta 切成 .has-ops（摘掉 .is-compact），.mood-strip 仍保持紧凑；
 *      - 历史回放（含 <mood> 块）与实时流式保持一致顺序（.turn-meta-row 在回复正文之前）；
 *      - 主聊天气泡保留 .turn.user .bubble-user。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

const h = createHarness();
h.doc.hasFocus = () => true;
const { createConversationController } = await import('../web/conversation-controller.js');
const { createChatRenderer } = await import('../web/chat-renderer.js');
const { createEventRouter } = await import('../web/event-router.js');
const { createStreamState } = await import('../web/stream-state.js');
const { sereneSummary } = await import('../web/turn-summary.js');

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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function bootControllerHarness() {
  const transcript = h.getEl('transcript');
  const skeleton = h.getEl('chatSkeleton');
  transcript.innerHTML = '';
  skeleton.hidden = true;

  const elements = {
    transcript,
    chatSkeleton: skeleton,
    chatTitle: h.getEl('chatTitle'),
    chatSub: h.getEl('chatSub'),
  };
  const state = {
    session: null,
    principal: { id: 'u1' },
    currentAgent: { id: 'agent-1', name: 'Hana' },
    agentName: 'Hana',
    userName: '你',
    sessions: [],
    memoryOn: null,
    busy: false,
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
    turnStart: 0,
    firstTokenMs: 0,
    charCount: 0,
    speed: 0,
  };

  let historyView = null;
  let pendingSend = null;
  let createdSeq = 0;
  let nextMessagesDeferred = null;
  const apiCalls = [];

  const renderer = createChatRenderer({
    state,
    getElement: (id) => elements[id] || h.getEl(id),
    getHistoryView: () => historyView,
    cardController: { render: () => h.makeNode('div') },
    fileUrls: { forFile: async () => ({ readUrl: null, downloadUrl: null }) },
    paintAvatar: () => {},
    agentAvatarUrlById: () => '',
    userAvatarUrl: () => '',
    flash: () => {},
    onBusyChange: (busy) => { state.busy = Boolean(busy); },
    formatSereneSummary: sereneSummary,
  });

  const controller = createConversationController({
    state,
    document: h.doc,
    getElement: (id) => elements[id] || h.getEl(id),
    api: async (pathname) => {
      apiCalls.push(pathname);
      if (pathname === '/api/sessions/new') {
        createdSeq += 1;
        return {
          sessionId: `new-sess-${createdSeq}`,
          path: `C:/sessions/new-${createdSeq}.jsonl`,
          agentId: 'agent-1',
          agentName: 'Hana',
        };
      }
      if (pathname.startsWith('/api/sessions/messages')) {
        if (nextMessagesDeferred) {
          const gate = nextMessagesDeferred;
          nextMessagesDeferred = null;
          return gate.promise;
        }
        return { messages: [], blocks: [], hasMore: false };
      }
      throw new Error(`unexpected api call: ${pathname}`);
    },
    renderer,
    composer: { clearAttach: () => {}, setBusy: (v) => { state.busy = Boolean(v); } },
    sockets: { connect: () => {}, drop: () => {} },
    streamState: createStreamState(),
    show: () => {},
    loadSessions: async () => {},
    flash: () => {},
    sessionFolder: () => '',
    closeDrawer: () => {},
    pendingLocalSend: () => pendingSend,
  });
  historyView = controller.historyView;

  const emptyHints = () => transcript.querySelectorAll('.msg-empty-hint');
  const paginationBar = () => transcript.querySelector('.history-pagination-bar');

  return {
    state,
    transcript,
    skeleton,
    renderer,
    controller,
    apiCalls,
    emptyHints,
    paginationBar,
    holdNextMessages() {
      const gate = deferred();
      nextMessagesDeferred = gate;
      return gate;
    },
    setPendingLocalSend(value) {
      pendingSend = value;
    },
  };
}

await t('newSession：已知 0 消息新会话跳过 #chatSkeleton 与加载条，立即显示空提示', async () => {
  const c = bootControllerHarness();
  const gate = c.holdNextMessages();

  const creating = c.controller.newSession('home');
  await h.waitFor(
    () => c.apiCalls.some((p) => p.startsWith('/api/sessions/messages')),
    '等待拉取新会话历史',
  );

  assert.equal(c.skeleton.hidden, true, '新建 0 消息会话首屏加载期间禁止显示 #chatSkeleton');
  assert.equal(c.paginationBar().hidden, true, '新建 0 消息会话禁止闪烁「加载中…」分页条');
  assert.equal(c.emptyHints().length, 1, '新建 0 消息会话应立即呈现空会话提示');

  gate.resolve({ messages: [], blocks: [], hasMore: false });
  await creating;

  assert.equal(c.skeleton.hidden, true);
  assert.equal(c.paginationBar().hidden, true);
  assert.equal(c.emptyHints().length, 1, '空页返回后仅保留一条空提示');
});

await t('openSession：直接带 messageCount:0 或命中 state.sessions 的 0 消息会话也跳过骨架', async () => {
  const c = bootControllerHarness();

  // 1) 列表项自带 messageCount: 0
  {
    const gate = c.holdNextMessages();
    const opening = c.controller.openSession({
      sessionId: 'empty-direct',
      path: 'C:/sessions/empty-direct.jsonl',
      title: '空会话',
      messageCount: 0,
    });
    assert.equal(c.skeleton.hidden, true, 'messageCount:0 会话禁止闪出 #chatSkeleton');
    assert.equal(c.paginationBar().hidden, true, 'messageCount:0 会话禁止闪出「加载中…」条');
    assert.equal(c.emptyHints().length, 0, '非新建缓存命中在接口回来前不提前写空提示');
    gate.resolve({ messages: [], blocks: [], hasMore: false });
    await opening;
    assert.equal(c.emptyHints().length, 1);
  }

  // 2) openSession 入参不带 messageCount（例如 sendFromHome / 通知跳转），但 state.sessions 缓存为 0
  c.state.sessions = [
    { sessionId: 'empty-cached', path: 'C:/sessions/empty-cached.jsonl', messageCount: 0 },
  ];
  {
    const gate = c.holdNextMessages();
    const opening = c.controller.openSession({
      sessionId: 'empty-cached',
      path: 'C:/sessions/empty-cached.jsonl',
      title: '新对话',
    });
    assert.equal(c.skeleton.hidden, true, '命中 state.sessions 的 0 消息会话同样跳过 #chatSkeleton');
    assert.equal(c.paginationBar().hidden, true);
    gate.resolve({ messages: [], blocks: [], hasMore: false });
    await opening;
  }

  // 3) 若正在流式或存在后台工作，即使列表残留 messageCount:0 也保留骨架
  {
    const gate = c.holdNextMessages();
    const opening = c.controller.openSession({
      sessionId: 'streaming-zero',
      path: 'C:/sessions/streaming-zero.jsonl',
      messageCount: 0,
      listStatus: { isStreaming: true },
    });
    assert.equal(c.skeleton.hidden, false, '活跃流式会话仍应展示骨架');
    gate.resolve({ messages: [], blocks: [], hasMore: false });
    await opening;
  }

  // 4) 非 0 与未知 messageCount：保持现有骨架兜底
  for (const sample of [
    { sessionId: 'non-empty', path: 'C:/sessions/non-empty.jsonl', messageCount: 4 },
    { sessionId: 'unknown-count', path: 'C:/sessions/unknown.jsonl' },
  ]) {
    const gate = c.holdNextMessages();
    const opening = c.controller.openSession(sample);
    assert.equal(c.skeleton.hidden, false, `${sample.sessionId} 必须显示 #chatSkeleton`);
    gate.resolve({ messages: [], blocks: [], hasMore: false });
    await opening;
    assert.equal(c.skeleton.hidden, true);
  }
});

await t('空新会话首屏失败时清掉空提示并展示错误，点击重试恢复骨架', async () => {
  const c = bootControllerHarness();
  const firstFail = c.holdNextMessages();

  const creating = c.controller.newSession('home');
  await h.waitFor(
    () => c.apiCalls.filter((p) => p.startsWith('/api/sessions/messages')).length === 1,
    '等待首屏请求发出',
  );
  assert.equal(c.skeleton.hidden, true);
  assert.equal(c.emptyHints().length, 1);

  firstFail.reject(Object.assign(new Error('network down'), { status: 500 }));
  await creating;

  assert.equal(c.emptyHints().length, 0, '历史报错后不得把空会话提示留在错误下方');
  assert.equal(c.skeleton.hidden, true);
  assert.equal(c.paginationBar().hidden, false, '失败后分页控制带必须显示错误与重试');

  const retryGate = c.holdNextMessages();
  const retrying = c.controller.loadHistory();
  assert.equal(c.skeleton.hidden, false, '空屏失败后点重试必须重新给出骨架反馈');
  retryGate.resolve({ messages: [], blocks: [], hasMore: false });
  await retrying;
  assert.equal(c.skeleton.hidden, true);
  assert.equal(c.emptyHints().length, 1);
});

function bootRendererHarness({ viewMode = 'serene' } = {}) {
  const transcript = h.getEl('transcript');
  transcript.innerHTML = '';

  const state = {
    session: { sessionId: 's-meta', path: 'C:/sessions/meta.jsonl', agentName: 'Hana' },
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
  };
  const historyView = { append(node) { transcript.appendChild(node); }, isPrepending: () => false };

  const renderer = createChatRenderer({
    state,
    getElement: (id) => (id === 'transcript' ? transcript : h.getEl(id)),
    getHistoryView: () => historyView,
    cardController: { render: () => h.makeNode('div') },
    fileUrls: { forFile: async () => ({ readUrl: null, downloadUrl: null }) },
    paintAvatar: () => {},
    agentAvatarUrlById: () => '',
    userAvatarUrl: () => '',
    flash: () => {},
    onBusyChange: () => {},
    formatSereneSummary: sereneSummary,
  });
  renderer.setViewMode(viewMode);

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
    onTurnEnd: () => {},
    debug: false,
  });

  return { transcript, state, renderer, send: (ev) => router.handleEvent(ev) };
}

await t('思考与嘀咕轻量头部：纯文本不挂载横条，空思考结束后整条重新隐藏', async () => {
  const r = bootRendererHarness({ viewMode: 'serene' });
  r.renderer.appendUser('在吗？');
  const userTurn = r.transcript.querySelector('.turn.user');
  assert.ok(userTurn && userTurn.querySelector('.bubble-user'), '主聊天气泡必须保留 .turn.user .bubble-user');

  // 1) 普通纯文本回复不生成 .turn-meta-row
  r.send({ type: 'session_status', isStreaming: true });
  r.send({ type: 'text_delta', delta: '在的，今天有什么安排？' });
  assert.equal(r.state.turnBody.querySelector('.turn-meta-row'), null, '普通纯文本回合不该多余生成 .turn-meta-row');
  r.send({ type: 'session_status', isStreaming: false });

  // 2) thinking_start 占位展开，未收到增量即 thinking_end -> 整条隐藏，不留顶距
  r.send({ type: 'session_status', isStreaming: true });
  r.send({ type: 'thinking_start' });
  const body = r.state.turnBody;
  const row = body.querySelector('.turn-meta-row');
  const meta = body.querySelector('.turn-meta');
  assert.ok(row && meta && meta.parentNode === row, '.turn-meta 应挂在 .turn-meta-row 内');
  assert.equal(row.hidden, false);
  assert.ok(meta.classList.contains('is-compact'));
  assert.ok(body.classList.contains('has-turn-meta'));

  r.send({ type: 'thinking_end' });
  assert.equal(meta.hidden, true);
  assert.equal(row.hidden, true, '占位思考收回且无嘀咕时整条 .turn-meta-row 必须隐藏');
  assert.equal(body.classList.contains('has-turn-meta'), false);
  r.renderer.endThinking();
  r.send({ type: 'session_status', isStreaming: false });
});

await t('实时流式：仅思考 + 嘀咕标成 is-compact + has-pair；追加工具后切为 has-ops', async () => {
  const r = bootRendererHarness({ viewMode: 'serene' });
  r.send({ type: 'session_status', isStreaming: true });
  r.send({ type: 'thinking_start' });
  r.send({ type: 'thinking_delta', delta: '先确认下上下文' });
  r.send({ type: 'thinking_end' });
  r.send({ type: 'mood_start' });
  r.send({ type: 'mood_text', delta: '有点期待' });
  r.send({ type: 'mood_end' });
  r.send({ type: 'text_delta', delta: '好呀！' });

  const body = r.state.turnBody;
  const row = body.querySelector('.turn-meta-row');
  const meta = row.querySelector('.turn-meta');
  const mood = row.querySelector('.mood-strip');
  const textEl = body.querySelector('.turn-assistant-text');

  assert.equal(body.children[0], row, '.turn-meta-row 必须位于 .turn-body 最前面');
  assert.ok(body.children.indexOf(row) < body.children.indexOf(textEl), '.turn-meta-row 必须在回复正文前面');
  assert.equal(row.children[0], meta);
  assert.equal(row.children[1], mood);
  assert.equal(row.hidden, false);
  for (const cls of ['has-meta', 'has-mood', 'has-pair']) {
    assert.ok(row.classList.contains(cls), `row 缺少 .${cls}`);
  }
  assert.equal(row.classList.contains('has-ops'), false);
  assert.ok(meta.classList.contains('is-compact'));
  assert.ok(meta.classList.contains('has-mood-sibling'));
  assert.equal(meta.classList.contains('has-ops'), false);
  assert.ok(mood.classList.contains('is-compact'));
  assert.ok(mood.classList.contains('has-meta-sibling'));
  assert.ok(body.classList.contains('has-turn-meta'));
  assert.ok(body.classList.contains('has-mood'));

  // 同轮里出现工具调用 -> .turn-meta 切换成 .has-ops，避免展开操作条与嘀咕条挤一行
  r.send({ type: 'tool_start', toolName: 'read', toolCallId: 't1', args: { file_path: 'README.md' } });
  assert.ok(row.classList.contains('has-ops'));
  assert.ok(meta.classList.contains('has-ops'));
  assert.equal(meta.classList.contains('is-compact'), false);
  assert.ok(mood.classList.contains('is-compact'), '嘀咕条仍维持轻量胶囊样式');

  r.send({ type: 'tool_end', toolName: 'read', toolCallId: 't1', ok: true });
  r.send({ type: 'session_status', isStreaming: false });
  assert.ok(row.classList.contains('has-ops'));
});

await t('历史回放（含 <mood> 块与思考）及模式切换保持相同头部结构与修饰类', async () => {
  const r = bootRendererHarness({ viewMode: 'serene' });
  r.renderer.beginHistoryPage();
  r.renderer.renderEntry({
    id: 'm-hist-1',
    role: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '想一想回放结构' },
        { type: 'text', text: '<mood>安静观察中</mood>\n这是一条简短回复。' },
      ],
    },
  });
  r.renderer.endHistoryPage();

  const body = r.transcript.querySelector('.turn.assistant .turn-body');
  const row = body.querySelector('.turn-meta-row');
  const meta = row.querySelector('.turn-meta');
  const mood = row.querySelector('.mood-strip');
  const textEl = body.querySelector('.turn-assistant-text');

  assert.equal(body.children[0], row, '历史回放同样应把 .turn-meta-row 置于 .turn-body 顶部');
  assert.ok(body.children.indexOf(row) < body.children.indexOf(textEl), '历史 <mood> 块也不得掉到正文下方跳位置');
  assert.equal(row.hidden, false);
  assert.ok(row.classList.contains('has-pair'));
  assert.ok(meta.classList.contains('is-compact'));
  assert.ok(mood.classList.contains('is-compact'));

  // 切到 classic 再切回 serene，修饰类保持一致
  r.renderer.setViewMode('classic');
  assert.equal(meta.classList.contains('serene'), false);
  assert.equal(meta.classList.contains('collapsed'), false);
  assert.ok(meta.classList.contains('is-compact'));
  assert.ok(row.classList.contains('has-pair'));

  r.renderer.setViewMode('serene');
  assert.ok(meta.classList.contains('serene'));
  assert.ok(meta.classList.contains('collapsed'));
  assert.ok(meta.classList.contains('is-compact'));
});

await t('事件顺序无关：先落嘀咕再开始思考，仍排在 .turn-meta 之后并共享 .turn-meta-row', async () => {
  const r = bootRendererHarness({ viewMode: 'serene' });
  r.send({ type: 'session_status', isStreaming: true });
  r.renderer.startAssistantTurn();
  r.send({ type: 'mood_start' });
  r.send({ type: 'mood_text', delta: '先冒泡的一句嘀咕' });
  r.send({ type: 'mood_end' });
  r.send({ type: 'thinking_start' });
  r.send({ type: 'thinking_delta', delta: '随后开始的思考' });
  r.send({ type: 'thinking_end' });
  r.send({ type: 'text_delta', delta: '收下这句回复。' });
  r.send({ type: 'session_status', isStreaming: false });

  const body = r.transcript.querySelector('.turn.assistant .turn-body');
  const row = body.querySelector('.turn-meta-row');
  const meta = row.querySelector('.turn-meta');
  const mood = row.querySelector('.mood-strip');
  assert.equal(body.children[0], row);
  assert.equal(row.children[0], meta, '后到的 .turn-meta 仍插到 .turn-meta-row 首位');
  assert.equal(row.children[1], mood);
  assert.ok(row.classList.contains('has-pair'));
  assert.ok(meta.classList.contains('is-compact'));
  assert.ok(meta.classList.contains('has-mood-sibling'));
  assert.ok(mood.classList.contains('is-compact'));
  assert.ok(mood.classList.contains('has-meta-sibling'));

  // pendingMood 早于 startAssistantTurn 到达、turn 开启后再 mood_end 也能正常落地
  r.send({ type: 'session_status', isStreaming: true });
  r.send({ type: 'mood_start' });
  r.send({ type: 'mood_text', delta: '早到的嘀咕' });
  r.send({ type: 'thinking_start' });
  r.send({ type: 'thinking_delta', delta: '接着思考' });
  r.send({ type: 'thinking_end' });
  r.send({ type: 'mood_end' });
  r.send({ type: 'text_delta', delta: '第二轮回复' });
  r.send({ type: 'session_status', isStreaming: false });

  const turns = r.transcript.querySelectorAll('.turn.assistant');
  const secondBody = turns[1].querySelector('.turn-body');
  const secondRow = secondBody.querySelector('.turn-meta-row');
  assert.equal(secondRow.children[0], secondRow.querySelector('.turn-meta'));
  assert.equal(secondRow.children[1], secondRow.querySelector('.mood-strip'));
  assert.ok(secondRow.classList.contains('has-pair'));
});

await t('App 端到端：newSession 与 sendFromHome（messageCount:0）全程不显示 #chatSkeleton', async () => {
  const skeleton = h.getEl('chatSkeleton');
  skeleton.hidden = true;
  let skeletonEverVisible = false;
  let hiddenValue = true;
  Object.defineProperty(skeleton, 'hidden', {
    configurable: true,
    get() { return hiddenValue; },
    set(val) {
      hiddenValue = Boolean(val);
      if (!hiddenValue) skeletonEverVisible = true;
    },
  });

  let seq = 0;
  let sessions = [];
  let holdHistory = null;
  h.setFetch(async (url) => {
    const pathname = String(url).split('?')[0];
    if (pathname === '/api/web-auth/session') {
      return h.jsonRes({ authenticated: true, principal: { id: 'u1' } });
    }
    if (pathname === '/api/mobile/bootstrap') {
      return h.jsonRes({
        agents: [{ id: 'agent-1', name: 'Hana', isPrimary: true }],
        userName: 'qa',
        homeFolder: 'C:/work/demo',
      });
    }
    if (pathname === '/api/sessions/new') {
      seq += 1;
      const item = {
        sessionId: `e2e-empty-${seq}`,
        path: `C:/sessions/e2e-empty-${seq}.jsonl`,
        title: '新对话',
        messageCount: 0,
        agentId: 'agent-1',
      };
      sessions = [item, ...sessions];
      return h.jsonRes(item);
    }
    if (pathname === '/api/sessions') return h.jsonRes(sessions);
    if (pathname === '/api/sessions/messages') {
      if (holdHistory) {
        const gate = holdHistory;
        holdHistory = null;
        return gate.promise;
      }
      return h.jsonRes({ messages: [], blocks: [], hasMore: false });
    }
    return h.jsonRes({});
  });

  const hana = await h.loadApp();
  await h.waitFor(() => hana.S.currentAgent, 'app boot 完成');

  // 1) + 新建 Chat 对话
  const gateNew = deferred();
  holdHistory = gateNew;
  const creating = hana.newSession('home');
  await h.settle(4);
  assert.equal(skeletonEverVisible, false, 'newSession 加载期间不得闪烁 #chatSkeleton');
  gateNew.resolve({ messages: [], blocks: [], hasMore: false });
  await creating;
  assert.equal(skeletonEverVisible, false);

  // 2) Home sendFromHome
  hana.S.ws = null;
  hana.S.wsReady = false;
  const origWs = h.MockWebSocket.instances.length;
  h.getEl('homeInput').value = '首页直接发第一条';
  h.getEl('homeInput').dispatchEvent({ type: 'input' });

  const gateHome = deferred();
  holdHistory = gateHome;
  const sending = hana.sendFromHome();
  await h.settle(4);
  assert.equal(skeletonEverVisible, false, 'sendFromHome 打开 0 消息会话也不得闪烁 #chatSkeleton');
  gateHome.resolve({ messages: [], blocks: [], hasMore: false });

  await h.waitFor(() => {
    if (h.MockWebSocket.instances.length > origWs) {
      h.MockWebSocket.instances[h.MockWebSocket.instances.length - 1].open();
    }
    return hana.S.wsReady && hana.S.session?.sessionId === 'e2e-empty-2';
  }, 'sendFromHome WS 就绪');
  await sending;
  await h.settle(3);
  assert.equal(skeletonEverVisible, false, 'sendFromHome 全程都不应展示 #chatSkeleton');
});

if (bad) {
  console.log(`\n${bad} 个用例失败`);
  process.exitCode = 1;
}
