/* 板块三：长对话与后台运行态活动通道兜底
 *
 * 覆盖三端衔接点：
 *   1. protocol.js 纯解析：
 *      - subagentEventFromAgentActivity 只认 kind==='subagent'（过滤 workflow / cron），
 *        entry.summary（派活截断提示词）只写进 taskTitle/task、绝不覆写完成摘要，
 *        终态标记 createIfMissing:false、进行中标记 createIfMissing:true；
 *      - subagentEventFromBackgroundTask 只认 source==='subagent'（过滤 terminal / workflow / app），
 *        runtimePhase==='stopping' 与 paused/blocked/recovering/pending 保持进行中，
 *        action==='remove' 返回移除指令；
 *   2. WS 实时链路（event-router + subagent-view + subagent-bar）：
 *      - agent_activity 携带 entry.sessionId（哪怕顶层 sessionPath 为 null）能过归属检查；
 *      - 长对话尾窗外老卡片的 done 活动广播只写入 pending（供翻更早页合流），不在底端误造幽灵卡；
 *      - 进行中活动/后台任务能补出卡片与胶囊，并采用宿主 startedAt 真实计时；
 *      - session_background_task(remove) 收掉顶栏胶囊，已有完成 summary 不被活动提示词覆盖；
 *   3. createSubagentSync HTTP 兜底 + web/app.js 端到端接线：
 *      - 打开超过 50 轮、WS 晚于历史落地（漏掉 rebroadcastSession）的长对话，
 *        /api/sessions/agent-activities + /api/sessions/background-tasks 兜底补齐进行中子代理，
 *        同时不对更早已完成的历史活动在底端造卡；
 *      - background-tasks 503 不阻断 agent-activities 降级；
 *      - 切会话后丢弃迟到响应，缺 sessionId 跳过请求；
 *      - focus 回前台恢复时可触发刷新。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

const h = createHarness({ debug: false });

const {
  subagentEventFromAgentActivity,
  subagentEventFromBackgroundTask,
} = await import('../web/protocol.js');
const { createSubagentSync } = await import('../web/subagent-sync.js');
const { createSubagentView } = await import('../web/subagent-view.js');
const { createSubagentBar } = await import('../web/subagent-bar.js');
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

function makeBarDoc() {
  const mk = (tag) => {
    const attrs = new Map();
    return {
      tagName: String(tag).toUpperCase(),
      children: [],
      dataset: {},
      hidden: false,
      className: '',
      textContent: '',
      src: '',
      tabIndex: 0,
      listeners: {},
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); },
        remove(c) { this._s.delete(c); },
        contains(c) { return this._s.has(c); },
      },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      insertBefore(child) { this.children.unshift(child); child.parentNode = this; return child; },
      remove() {
        const p = this.parentNode;
        if (!p) return;
        p.children = p.children.filter((c) => c !== this);
        this.parentNode = null;
      },
      addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); },
      removeEventListener() {},
      get firstChild() { return this.children[0] || null; },
    };
  };
  return {
    createElement: (tag) => mk(tag),
    hidden: false,
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  };
}

function makeClock(start = 100000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setInterval(fn) { seq += 1; timers.set(seq, fn); return seq; },
    clearInterval(id) { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (const fn of [...timers.values()]) fn();
    },
  };
}

const cards = (root) => root.querySelectorAll('.subagent-card');
const cardText = (card) => h.textOf(card).replace(/\s+/g, ' ').trim();

/* ------------------------------------------------------------------ */
/* 1. protocol.js 纯解析                                              */
/* ------------------------------------------------------------------ */

await t('1. subagentEventFromAgentActivity 过滤非 subagent，保护结论 summary 且区分 createIfMissing', () => {
  for (const badKind of ['workflow', 'workflow_agent', 'workflow_step', 'cron', '']) {
    assert.equal(subagentEventFromAgentActivity({
      type: 'agent_activity',
      entry: { id: 'x1', kind: badKind, status: 'running', summary: 'nope' },
    }), null, `kind=${badKind} 必须被忽略`);
  }
  assert.equal(subagentEventFromAgentActivity({ entry: { kind: 'subagent', status: 'running' } }), null);

  const runningEv = subagentEventFromAgentActivity({
    type: 'agent_activity',
    sessionPath: null,
    entry: {
      id: 'act-1',
      kind: 'subagent',
      status: 'running',
      sessionId: 'parent-1',
      sessionPath: 'C:/sessions/parent-1.jsonl',
      agentId: 'hana-explorer',
      agentName: '寻迹',
      label: '扫架构',
      summary: '请帮我排查 web/ 下面的事件总线竞态',
      childSessionId: 'child-1',
      childSessionPath: 'C:/sessions/child-1.jsonl',
      startedAt: 1700000000000,
    },
  });
  assert.ok(runningEv);
  assert.equal(runningEv.type, 'block_update');
  assert.equal(runningEv.taskId, 'act-1');
  assert.equal(runningEv.source, 'subagent');
  assert.equal(runningEv.createIfMissing, true);
  assert.equal(runningEv.sessionId, 'parent-1');
  assert.equal(runningEv.sessionPath, 'C:/sessions/parent-1.jsonl');
  assert.equal(runningEv.patch.streamStatus, 'running');
  assert.equal(runningEv.patch.agentName, '寻迹');
  assert.equal(runningEv.patch.streamKey, 'C:/sessions/child-1.jsonl');
  assert.equal(runningEv.patch.sessionId, 'child-1');
  assert.equal(runningEv.patch.taskTitle, '请帮我排查 web/ 下面的事件总线竞态');
  assert.equal(runningEv.patch.task, '请帮我排查 web/ 下面的事件总线竞态');
  assert.equal(runningEv.patch.summary, undefined, 'entry.summary 是初始提示词，不得写进结论 patch.summary');
  assert.equal(runningEv.patch.startedAt, 1700000000000);

  const doneEv = subagentEventFromAgentActivity({
    id: 'act-1',
    kind: 'subagent',
    status: 'completed',
    finishedAt: '2026-11-15T12:00:00.000Z',
    tokens: 1234,
  });
  assert.ok(doneEv);
  assert.equal(doneEv.createIfMissing, false);
  assert.equal(doneEv.patch.streamStatus, 'done');
  assert.equal(doneEv.patch.finishedAt, Date.parse('2026-11-15T12:00:00.000Z'));
  assert.equal(doneEv.patch.tokens, 1234);
});

await t('2. subagentEventFromBackgroundTask 过滤 source，识别 stopping 与 remove', () => {
  for (const src of ['app', 'terminal', 'media', 'workflow', 'host', 'download']) {
    assert.equal(subagentEventFromBackgroundTask({
      type: 'session_background_task',
      action: 'upsert',
      taskId: 'bg-other',
      task: { taskId: 'bg-other', source: src, status: 'running', label: '终端' },
    }), null, `source=${src} 不得进入子代理链`);
  }

  const stopping = subagentEventFromBackgroundTask({
    type: 'session_background_task',
    action: 'upsert',
    taskId: 'bg-1',
    sessionId: 'parent-1',
    task: {
      taskId: 'bg-1',
      source: 'subagent',
      status: 'aborted',
      runtimePhase: 'stopping',
      label: '收尾分身',
      createdAt: 1700000005000,
    },
  });
  assert.ok(stopping && stopping.kind === 'upsert');
  assert.equal(stopping.event.createIfMissing, true, 'runtimePhase=stopping 仍算活动态');
  assert.equal(stopping.event.patch.streamStatus, 'running');
  assert.equal(stopping.event.patch.label, '收尾分身');
  assert.equal(stopping.event.patch.taskTitle, undefined, 'background-tasks 不得把 label 塞进 taskTitle 覆盖完整任务描述');
  assert.equal(stopping.event.patch.startedAt, 1700000005000);

  const failed = subagentEventFromBackgroundTask({
    taskId: 'bg-2',
    source: 'subagent',
    status: 'failed',
    label: '执行器',
    error: 'tool timeout after 30s',
    createdAt: 1000,
    completedAt: 31000,
  });
  assert.ok(failed && failed.kind === 'upsert');
  assert.equal(failed.event.createIfMissing, false);
  assert.equal(failed.event.patch.streamStatus, 'failed');
  assert.equal(failed.event.patch.error, 'tool timeout after 30s');
  assert.equal(failed.event.fallbackSummary, 'tool timeout after 30s');

  const removed = subagentEventFromBackgroundTask({
    type: 'session_background_task',
    action: 'remove',
    taskId: 'bg-1',
    sessionId: 'parent-1',
  });
  assert.deepEqual(removed, { kind: 'remove', taskId: 'bg-1', sessionId: 'parent-1' });
});

/* ------------------------------------------------------------------ */
/* 2. WS 路由 + view + bar（长对话老历史防护、真实计时起点、结论保真）     */
/* ------------------------------------------------------------------ */

await t('3. WS agent_activity：完成不覆写结论 summary、尾窗外终态不造底端幽灵卡且翻页后合流、真实 startedAt 计时', () => {
  const transcript = h.getEl('transcript');
  transcript.innerHTML = '';

  const clock = makeClock(100000);
  const barDoc = makeBarDoc();
  const barMount = barDoc.createElement('div');
  const bar = createSubagentBar({ document: barDoc, mount: barMount, clock });

  const state = {
    session: { sessionId: 's-main', path: 'C:/sessions/main.jsonl' },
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

  const historyView = createHistoryPaginationView({
    document: h.doc,
    container: transcript,
    onLoadOlder: () => {},
  });
  const view = createSubagentView({ document: h.doc, onOpenSession: () => {} });
  const renderer = createChatRenderer({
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
    renderSubagent: view.render,
  });

  const router = createEventRouter({
    state,
    getElement: (id) => h.getEl(id),
    renderer,
    sockets: { requestContextUsage() {} },
    cardBridge: null,
    streamState: createStreamState(),
    flash: () => {},
    setBusy: () => {},
    loadSessions: async () => {},
    loadHistory: async () => {},
    chatSubtitle: () => '',
    handleSubagentEvent: (ev) => {
      const handled = view.handleEvent(ev);
      bar.consume(ev);
      return handled;
    },
    onSubagentTaskRemoved: (taskId) => { bar.remove(taskId); },
    debug: false,
  });

  // 场景 A：已在尾页渲染出的卡片带真实结果 summary；后到的 done agent_activity 带初期 prompt，不得覆写
  renderer.renderEntry({ role: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '主回复' }] } });
  renderer.renderEntry({
    type: 'subagent',
    taskId: 'sub-recent',
    agentName: '寻迹',
    streamStatus: 'done',
    summary: '真实完成结论：已定位 2 处泄漏',
  });
  router.handleEvent({
    type: 'agent_activity',
    sessionPath: null,
    entry: {
      id: 'sub-recent',
      kind: 'subagent',
      status: 'done',
      sessionId: 's-main',
      agentName: '寻迹',
      summary: '最初的派活提示词',
      startedAt: 90000,
      finishedAt: 95000,
    },
  });
  assert.equal(cards(transcript).length, 1);
  assert.ok(cardText(cards(transcript)[0]).includes('真实完成结论：已定位 2 处泄漏'));

  // 场景 B：60 条以前的已完结活动（尾窗未挂载）只在 pending 记账，不在底端造幽灵卡；忽略 workflow
  router.handleEvent({
    type: 'agent_activity',
    sessionPath: 'C:/sessions/main.jsonl',
    entry: {
      id: 'sub-older-done',
      kind: 'subagent',
      status: 'done',
      sessionId: 's-main',
      agentName: '墨',
      summary: '更早页的任务提示',
      finishedAt: 88000,
    },
  });
  router.handleEvent({
    type: 'agent_activity',
    sessionPath: 'C:/sessions/main.jsonl',
    entry: { id: 'wf-9', kind: 'workflow', status: 'running', sessionId: 's-main', agentName: 'WF' },
  });
  assert.equal(cards(transcript).length, 1, '老历史 done 与 workflow 都不能在底端建卡');
  assert.equal(bar.list().length, 0, '终态和 workflow 都不能留胶囊');

  // 场景 C：当前仍在后台跑的子代理（即使 60 条前派发）通过 agent_activity + background_task 补出卡与计时胶囊
  router.handleEvent({
    type: 'agent_activity',
    sessionPath: null,
    entry: {
      id: 'sub-bg-live',
      kind: 'subagent',
      status: 'running',
      sessionId: 's-main',
      agentName: 'Luna',
      label: '长查：核对依赖',
      summary: '核对所有长会话边界',
      startedAt: 40000, // 相对 clock.now()=100000 已跑 60 秒（1:00）
      childSessionId: 'child-bg-live',
    },
  });
  assert.equal(cards(transcript).length, 2);
  assert.equal(bar.list().length, 1);
  assert.equal(bar.element.children[0].children[2].textContent, '1:00', '胶囊必须用宿主 startedAt 算真实耗时');

  clock.advance(5000);
  assert.equal(bar.element.children[0].children[2].textContent, '1:05');

  // 另一条同 session 的 background_task(terminal) 不应干扰；subagent remove 收掉对应胶囊
  router.handleEvent({
    type: 'session_background_task',
    action: 'upsert',
    taskId: 'term-1',
    sessionId: 's-main',
    task: { taskId: 'term-1', source: 'terminal', status: 'running', label: 'npm test' },
  });
  assert.equal(bar.list().length, 1, 'terminal 任务不得进子代理胶囊');

  router.handleEvent({
    type: 'session_background_task',
    action: 'remove',
    taskId: 'sub-bg-live',
    sessionId: 's-main',
  });
  assert.equal(bar.list().length, 0, 'remove 事件要能收掉对应的活跃胶囊');

  // 场景 D：用户点「加载更早」时，场景 B 的 sub-older-done 合流且保留历史真实 summary
  renderer.beginHistoryPage({ preserveLiveTurn: true });
  historyView.beginPrepend();
  renderer.renderEntry({ role: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '第 1 轮' }] } });
  renderer.renderEntry({
    type: 'subagent',
    taskId: 'sub-older-done',
    agentName: '墨',
    streamStatus: 'running',
    summary: '历史正文里的真实结论',
  });
  renderer.endHistoryPage({ preserveLiveTurn: true });
  historyView.endPrepend();

  const olderCard = cards(transcript).find((c) => c.dataset.taskId === 'sub-older-done');
  assert.ok(olderCard, '向后翻页后更早子代理卡应上屏');
  assert.equal(olderCard.dataset.status, 'done', '此前 pending 记住的 done 应把史料 running 升成 done');
  assert.ok(cardText(olderCard).includes('历史正文里的真实结论'));

  bar.destroy();
});

/* ------------------------------------------------------------------ */
/* 3. createSubagentSync 单元测试（竞态 / 503 降级 / 缺 id / 终态优先）  */
/* ------------------------------------------------------------------ */

await t('4. createSubagentSync 竞态取消、缺 sessionId 跳过、503 容错与同轮终态优先', async () => {
  let session = { sessionId: '', path: 'C:/sessions/missing-id.jsonl' };
  const calls = [];
  const emitted = [];
  let clockNow = 1000;

  let pendingActResolve = null;
  let mode = 'normal';

  const syncer = createSubagentSync({
    api: async (pathname, init) => {
      calls.push({ pathname, signal: init?.signal });
      if (mode === 'slow') {
        if (pathname.startsWith('/api/sessions/agent-activities')) {
          return await new Promise((resolve) => { pendingActResolve = resolve; });
        }
        return { tasks: [] };
      }
      if (pathname.startsWith('/api/sessions/background-tasks')) {
        const err = new Error('503 background_tasks_unavailable');
        err.status = 503;
        throw err;
      }
      return {
        activities: [
          { id: 't-run', kind: 'subagent', status: 'running', agentName: 'A', startedAt: 500 },
          { id: 't-wf', kind: 'workflow', status: 'running', agentName: 'WF' },
        ],
      };
    },
    getSession: () => session,
    handleSubagentEvent: (ev) => { emitted.push(ev); return true; },
    coalesceMs: 200,
    now: () => clockNow,
  });

  // 缺 sessionId 跳过
  const noId = await syncer.sync();
  assert.equal(noId.ok, false);
  assert.equal(noId.skipped, 'no-session-id');
  assert.equal(calls.length, 0);

  // /background-tasks 503 不阻断 /agent-activities；200ms 短窗去重；force 绕过
  session = { sessionId: 's-1', path: 'C:/sessions/1.jsonl' };
  const r1 = await syncer.sync();
  assert.equal(r1.ok, true);
  assert.equal(r1.activitiesCount, 1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].taskId, 't-run');

  const r2 = await syncer.sync();
  assert.equal(r2.skipped, 'coalesced');
  assert.equal(calls.length, 2, '200ms 内重复调用应去重不发新请求');

  clockNow += 250;
  mode = 'slow';
  const slowPromise = syncer.sync();
  await Promise.resolve();
  assert.ok(pendingActResolve, '慢请求应当已发出');
  // 切到新会话后迟到响应回来：必须被丢弃且中止 signal
  session = { sessionId: 's-2', path: 'C:/sessions/2.jsonl' };
  syncer.cancel();
  assert.equal(calls[calls.length - 1].signal.aborted, true, 'cancel 必须中止在途 fetch');
  pendingActResolve({
    activities: [{ id: 't-stale', kind: 'subagent', status: 'running', agentName: 'Stale' }],
  });
  const slowResult = await slowPromise;
  assert.equal(slowResult.skipped, 'stale');
  assert.equal(emitted.length, 1, '切会话后的迟到响应绝不得派发到下游');
});

/* ------------------------------------------------------------------ */
/* 4. web/app.js 端到端集成（>50 消息长对话漏掉 rebroadcast + 回前台恢复） */
/* ------------------------------------------------------------------ */

await t('5. web/app.js 端到端：>50 条长对话从活动与后台任务接口兜底恢复进行中子代理与计时胶囊', async () => {
  const hApp = createHarness();
  const composerWrap = hApp.makeNode('div', 'composerWrap');
  const composerCard = hApp.makeNode('div', 'composerCard');
  composerCard.className = 'composer-card';
  composerWrap.appendChild(composerCard);
  hApp.doc.body.appendChild(composerWrap);

  const LONG_SESSION = {
    path: 'C:/sessions/long-60.jsonl',
    sessionId: 'sess-long-60',
    title: '长对话',
    agentId: 'agent-1',
  };
  const OTHER_SESSION = {
    path: 'C:/sessions/other-2.jsonl',
    sessionId: 'sess-other-2',
    title: '新会话',
    agentId: 'agent-1',
  };

  let activitiesFixture = [
    // 早期（60 条前）已完成的记录：只能待在 pending，绝不能在底部冒出一张幽灵卡
    {
      id: 'sub-old-finished',
      kind: 'subagent',
      status: 'done',
      sessionId: LONG_SESSION.sessionId,
      sessionPath: LONG_SESSION.path,
      agentName: '旧墨',
      summary: '40 条以前的老任务',
      startedAt: Date.now() - 3600_000,
      finishedAt: Date.now() - 3500_000,
    },
    // 当前仍在进行中（但原派发消息在第 1 轮，已经滑出最后 50 条窗口）
    {
      id: 'sub-live-60',
      kind: 'subagent',
      status: 'running',
      sessionId: LONG_SESSION.sessionId,
      sessionPath: LONG_SESSION.path,
      agentName: '寻迹',
      label: '深查：全仓路由',
      summary: '扫描全部路由并生成报告',
      childSessionId: 'child-live-60',
      childSessionPath: 'C:/sessions/child-live-60.jsonl',
      startedAt: Date.now() - 75_000,
    },
  ];

  let tasksFixture = [
    {
      taskId: 'sub-live-60',
      sessionId: LONG_SESSION.sessionId,
      sessionPath: LONG_SESSION.path,
      source: 'subagent',
      label: '深查：全仓路由',
      status: 'running',
      createdAt: Date.now() - 75_000,
    },
    {
      taskId: 'bg-term-ignore',
      sessionId: LONG_SESSION.sessionId,
      source: 'terminal',
      label: 'dev server',
      status: 'running',
      createdAt: Date.now() - 10_000,
    },
  ];

  const reqLog = [];
  hApp.setFetch(async (url) => {
    const parsed = new URL(String(url), hApp.window.location.origin);
    reqLog.push(`${parsed.pathname}${parsed.search}`);
    if (parsed.pathname === '/api/web-auth/session') {
      return hApp.jsonRes({ authenticated: true, principal: { id: 'u1' } });
    }
    if (parsed.pathname === '/api/mobile/bootstrap') {
      return hApp.jsonRes({
        agents: [{ id: 'agent-1', name: 'Hana', isPrimary: true }],
        userName: '测试用户',
        homeFolder: 'C:/work',
      });
    }
    if (parsed.pathname === '/api/sessions') return hApp.jsonRes([LONG_SESSION, OTHER_SESSION]);
    if (parsed.pathname === '/api/sessions/messages') {
      // 模拟最后 50 条里没有任何 subagent block（原 dispatch 已滚出尾窗）
      const msgs = [];
      for (let i = 1; i <= 50; i += 1) {
        msgs.push({
          id: String(i + 10),
          role: i % 2 === 1 ? 'user' : 'assistant',
          content: i % 2 === 1 ? `第${i}问` : [{ type: 'text', text: `第${i}答` }],
          timestamp: '2026-11-15T10:00:00.000Z',
        });
      }
      return hApp.jsonRes({ messages: msgs, blocks: [], hasMore: true });
    }
    if (parsed.pathname === '/api/sessions/agent-activities') {
      assert.equal(parsed.searchParams.get('sessionId'), LONG_SESSION.sessionId);
      return hApp.jsonRes({
        sessionId: LONG_SESSION.sessionId,
        sessionPath: LONG_SESSION.path,
        activities: activitiesFixture,
      });
    }
    if (parsed.pathname === '/api/sessions/background-tasks') {
      return hApp.jsonRes({
        sessionId: LONG_SESSION.sessionId,
        sessionPath: LONG_SESSION.path,
        tasks: tasksFixture,
      });
    }
    throw new Error(`unexpected fetch: ${parsed.pathname}`);
  });

  const hana = await hApp.loadApp();
  await hApp.waitFor(() => hana.S.currentAgent, 'boot 完成');

  await hana.openSession(LONG_SESSION);

  const subCards = () => hApp.getEl('transcript').querySelectorAll('.subagent-card');
  const chips = () => hApp.doc.body.querySelectorAll('.subagent-chip');

  // 即使还没开 WS（完美模拟 loadHistory 在先、missed rebroadcastSession），尾页落地后也已从 HTTP 兜底拉出活跃子代理
  await hApp.waitFor(() => subCards().length === 1 && chips().length === 1, 'HTTP 兜底应补出唯一进行中的子代理卡与胶囊');

  const card = subCards()[0];
  assert.equal(card.dataset.taskId, 'sub-live-60');
  assert.equal(card.dataset.status, 'running');
  assert.ok(hApp.textOf(card).includes('寻迹'));
  assert.ok(hApp.textOf(card).includes('深查：全仓路由'));
  assert.ok(hApp.textOf(card).includes('扫描全部路由并生成报告'), 'background-tasks 的 label 不得覆盖 agent-activities 的真实任务说明');
  assert.ok(!subCards().some((c) => c.dataset.taskId === 'sub-old-finished'), '60 条以前已完结的活动绝不得在底部造幽灵卡');

  const chip = chips()[0];
  assert.equal(chip.children[1].textContent, '深查');
  assert.match(chip.children[2].textContent, /^1:1[456]$/, '胶囊必须显示从 startedAt 计算出的 ~1:15 耗时，而不是 0:00');

  // 连上 WS 后收到 remove 或 focus 回前台恢复：子代理收敛收尾
  const ws = hApp.ws.instances.at(-1);
  ws.open();
  await hApp.waitFor(() => hana.S.wsReady, 'WS 就绪');

  activitiesFixture = activitiesFixture.map((a) => (
    a.id === 'sub-live-60' ? { ...a, status: 'done', finishedAt: Date.now() } : a
  ));
  tasksFixture = tasksFixture.filter((item) => item.taskId !== 'sub-live-60');

  hApp.fireWindow('focus');
  await hApp.waitFor(() => chips().length === 0 && card.dataset.status === 'done', '回前台兜底同步后卡片转 done、胶囊收掉');

  assert.ok(
    reqLog.some((u) => u.startsWith('/api/sessions/agent-activities?sessionId=sess-long-60')),
    '应真实请求 /api/sessions/agent-activities',
  );
  assert.ok(
    reqLog.some((u) => u.startsWith('/api/sessions/background-tasks?sessionId=sess-long-60')),
    '应真实请求 /api/sessions/background-tasks',
  );
});

if (bad > 0) {
  console.log(`\n${bad} 个用例失败`);
  process.exit(1);
}
console.log('\nALL PASS');
