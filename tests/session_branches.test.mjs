/* tests/session_branches.test.mjs — 子对话面板与创建业务模块契约测试
 *
 * 覆盖：
 *   - 构造零请求、已知/未知关系与子对话主题查询（最多 1/2 GET）；
 *   - 加载态、空态、错误态与手动刷新恢复、旧 GET 失效不回填、零轮询；
 *   - 两个 POST 精确载荷，绝不自动发消息；
 *   - 保留宿主 parentSessionId 与 contextCompaction=failed 视为创建成功；
 *   - 超时/断网/502/504 视为结果未确认且不自动重试，双击只发 1 POST；
 *   - 切身份不跨号展示且清空残留，仅切导航不抢跳但保留同身份重新打开入口。
 */

import assert from 'node:assert/strict';
import { createSessionBranches } from '../web/session-branches.js';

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

function createFakeViewHost() {
  const states = [];
  let callbacks = {};
  let open = false;
  let submitting = false;
  let lastError = '';
  let lastCreate = null;
  let disposed = false;

  const view = {
    showList(state) {
      open = true;
      lastError = state.error || '';
      states.push({ kind: 'list', ...state });
    },
    showCreate(payload) {
      open = true;
      submitting = false;
      lastError = '';
      lastCreate = payload;
      states.push({ kind: 'create', ...payload });
    },
    setSubmitting(pending) {
      submitting = Boolean(pending);
      states.push({ kind: 'submitting', pending: submitting });
    },
    showError(message) {
      lastError = String(message || '');
      states.push({ kind: 'error', message: lastError });
    },
    close() {
      const wasOpen = open;
      open = false;
      submitting = false;
      lastError = '';
      lastCreate = null;
      states.push({ kind: 'close' });
      if (wasOpen) callbacks.onClose?.();
    },
    back() {
      if (!open) return false;
      this.close();
      return true;
    },
    dispose() {
      disposed = true;
      this.close();
    },
  };

  return {
    view,
    states,
    bind(cbs) { callbacks = cbs; },
    triggerRefresh: () => callbacks.onRefresh?.(),
    triggerOpenSession: (row) => callbacks.onOpenSession?.(row),
    triggerOpenParent: () => callbacks.onOpenParent?.(),
    triggerSubmit: (payload) => callbacks.onSubmit?.(payload),
    triggerClose: () => view.close(),
    isOpen: () => open,
    isSubmitting: () => submitting,
    lastError: () => lastError,
    lastCreate: () => lastCreate,
    isDisposed: () => disposed,
    lastListState: () => [...states].reverse().find((s) => s.kind === 'list') || null,
  };
}

function makeHarness({ apiImpl, openSessionImpl, refreshSessionsImpl, initialContext = {} } = {}) {
  const calls = [];
  const opened = [];
  const refreshed = [];
  const flashes = [];
  const viewHost = createFakeViewHost();

  const ctx = {
    principal: { userId: 'user-A' },
    session: {
      sessionId: 'topic-1',
      path: '/tmp/topic-1.jsonl',
      title: '主对话',
      namespace: 'home',
      relation: 'root',
      agentId: 'agent-1',
    },
    sessions: [],
    navigationEpoch: 1,
    ...initialContext,
  };

  const api = async (pathname, init) => {
    calls.push({ pathname, init: init || {} });
    if (typeof apiImpl === 'function') return apiImpl(pathname, init || {});
    return { subConversations: [] };
  };

  const branches = createSessionBranches({
    api,
    document: {},
    mount: {},
    createView: (cbs) => {
      viewHost.bind(cbs);
      return viewHost.view;
    },
    getContext: () => ({ ...ctx }),
    openSession: async (s) => {
      opened.push(s);
      if (typeof openSessionImpl === 'function') return openSessionImpl(s);
    },
    refreshSessions: async (ns) => {
      refreshed.push(ns);
      if (typeof refreshSessionsImpl === 'function') return refreshSessionsImpl(ns);
    },
    flash: (msg, opts) => flashes.push({ msg, opts }),
  });

  return { branches, ctx, calls, opened, refreshed, flashes, viewHost };
}

await t('loads_topic_children_lazily', async () => {
  const { branches, ctx, calls, viewHost } = makeHarness({
    apiImpl: async (url) => {
      if (url.includes('sessionId=')) {
        return {
          meta: {
            sessionId: 'unknown-1',
            relation: 'subchat',
            parentSessionId: 'topic-from-meta',
          },
        };
      }
      return {
        subConversations: [
          { sessionId: 'sub-old', title: '旧子对话', modified: '2026-12-01T10:00:00Z', relation: 'subchat', parentSessionId: 'topic-1' },
          { sessionId: 'sub-new', title: '新子对话', modified: '2026-12-02T10:00:00Z', relation: 'subchat', parentSessionId: 'topic-1' },
        ],
      };
    },
  });

  // 1. 构造后 0 请求
  assert.equal(calls.length, 0, '构造启动阶段必须 0 请求');

  // 2. 已知 root：仅 1 次子列表 GET，且按 modified 降序
  await branches.openList();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/sessions/sub-conversations?parentSessionId=topic-1');
  const list1 = viewHost.lastListState();
  assert.equal(list1.loading, false);
  assert.equal(list1.error, '');
  assert.deepEqual(list1.children.map((c) => c.sessionId), ['sub-new', 'sub-old']);

  // 3. 未知关系：最多 1 次 meta + 1 次子列表 GET
  calls.length = 0;
  ctx.session = { sessionId: 'unknown-1', path: '/tmp/u1.jsonl', namespace: 'home' };
  await branches.openList();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].pathname, '/api/sessions/sub-conversations?sessionId=unknown-1');
  assert.equal(calls[1].pathname, '/api/sessions/sub-conversations?parentSessionId=topic-from-meta');

  // 4. 已知 subchat：直接用父主题 ID 查兄弟列表，不查自身 ID
  calls.length = 0;
  ctx.session = {
    sessionId: 'sub-child-A',
    path: '/tmp/sub-a.jsonl',
    namespace: 'home',
    relation: 'subchat',
    parentSessionId: 'topic-root-9',
  };
  await branches.openList();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/sessions/sub-conversations?parentSessionId=topic-root-9');
});

await t('renders_empty_loading_error_and_retry', async () => {
  const origSetInterval = globalThis.setInterval;
  let intervalCalls = 0;
  globalThis.setInterval = (...args) => {
    intervalCalls += 1;
    return origSetInterval(...args);
  };

  try {
    let attempt = 0;
    const d1 = deferred();
    const dStale = deferred();
    const { branches, ctx, viewHost } = makeHarness({
      apiImpl: async (url) => {
        attempt += 1;
        if (attempt === 1) return d1.promise;
        if (attempt === 2) return { subConversations: [] };
        if (attempt === 3) return dStale.promise;
        return { subConversations: [{ sessionId: 'sub-fresh', title: '新会话', modified: '2026-12-02T12:00:00Z' }] };
      },
    });

    // 1. 加载态 -> 失败态（失败不是空态）
    const p1 = branches.openList();
    assert.equal(viewHost.lastListState().loading, true);
    const err500 = Object.assign(new Error('boom'), { status: 500 });
    d1.reject(err500);
    await p1;
    const failedState = viewHost.lastListState();
    assert.equal(failedState.loading, false);
    assert.ok(failedState.error.length > 0, '失败必须展示 error 态，不能静默成空态');

    // 2. 手动刷新恢复为空态
    viewHost.triggerRefresh();
    await new Promise((r) => setTimeout(r, 0));
    const emptyState = viewHost.lastListState();
    assert.equal(emptyState.loading, false);
    assert.equal(emptyState.error, '');
    assert.deepEqual(emptyState.children, []);

    // 3. 关闭 / 换会话 / reset 后旧 GET 不能回填
    const pStale = branches.openList();
    const stateCountBeforeClose = viewHost.states.length;
    branches.reset();
    const stateCountAfterReset = viewHost.states.length;
    assert.ok(stateCountAfterReset > stateCountBeforeClose);
    dStale.resolve({
      subConversations: [{ sessionId: 'stale-leak', title: '过期回填', modified: '2026-12-02T11:00:00Z' }],
    });
    await pStale;
    assert.equal(viewHost.states.length, stateCountAfterReset, 'reset 后旧 GET 绝不能回填视图');
    assert.equal(viewHost.isOpen(), false);

    // 4. 换会话时旧 GET 也不回填
    const dOldSession = deferred();
    const dNewSession = deferred();
    let seq = 0;
    const h2 = makeHarness({
      apiImpl: () => {
        seq += 1;
        return seq === 1 ? dOldSession.promise : dNewSession.promise;
      },
    });
    const pa = h2.branches.openList({ sessionId: 'topic-A', relation: 'root', namespace: 'home' });
    const pb = h2.branches.openList({ sessionId: 'topic-B', relation: 'root', namespace: 'home' });
    dNewSession.resolve({ subConversations: [{ sessionId: 'b-child', title: 'B子对话', modified: '2026-12-02T12:00:00Z' }] });
    await pb;
    dOldSession.resolve({ subConversations: [{ sessionId: 'a-child', title: 'A过期子对话', modified: '2026-12-02T12:00:00Z' }] });
    await pa;
    assert.deepEqual(h2.viewHost.lastListState().children.map((c) => c.sessionId), ['b-child']);
    assert.equal(intervalCalls, 0, '不允许任何定时轮询');
    void ctx;
  } finally {
    globalThis.setInterval = origSetInterval;
  }
});

await t('posts_exact_target_and_never_auto_sends', async () => {
  const { branches, calls, opened, viewHost } = makeHarness({
    apiImpl: async (pathname, init) => {
      if (pathname === '/api/sessions/sub-conversation') {
        const body = JSON.parse(init.body);
        return {
          ok: true,
          sessionId: 'created-sub-1',
          path: '/tmp/created-sub-1.jsonl',
          title: body.title,
          namespace: 'home',
          relation: 'subchat',
          parentSessionId: 'topic-1',
          agentId: 'agent-1',
          contextCompaction: 'compacted',
        };
      }
      if (pathname === '/api/sessions/fork') {
        return {
          ok: true,
          sessionId: 'created-fork-1',
          path: '/tmp/created-fork-1.jsonl',
          title: '分叉会话',
          namespace: 'home',
          agentId: 'agent-1',
        };
      }
      return {};
    },
  });

  const longQuote = '引'.repeat(2500);
  const longTitle = '标'.repeat(120);

  // 1. openCreate 只开表单，不 POST
  branches.openCreate({
    session: { sessionId: 'topic-1', path: '/tmp/topic-1.jsonl', namespace: 'home' },
    target: { role: 'user', entryId: 'raw-u-6' },
    sourceRole: 'user',
    quotedText: longQuote,
  });
  assert.equal(calls.length, 0, '打开表单时不能发 POST');
  assert.equal(viewHost.lastCreate().title, '关于这条消息的讨论');
  assert.equal(viewHost.lastCreate().quotedText.length, 2000, '引用最多 2000 字符');

  // 提交表单 -> 精确 POST /api/sessions/sub-conversation
  viewHost.triggerSubmit({ title: `  ${longTitle}  `, quotedText: longQuote });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/sessions/sub-conversation');
  assert.equal(calls[0].init.method, 'POST');
  const subBody = JSON.parse(calls[0].init.body);
  assert.deepEqual(subBody, {
    sessionId: 'topic-1',
    target: { role: 'user', entryId: 'raw-u-6' },
    title: '标'.repeat(80),
    quotedText: '引'.repeat(2000),
    sourceRole: 'user',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(subBody, 'sessionPath'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(subBody, 'sourceMessageId'), false);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].sessionId, 'created-sub-1');
  assert.equal(opened[0].relation, 'subchat');
  assert.equal(opened[0].parentSessionId, 'topic-1');

  // 2. 普通 fork -> 精确 POST /api/sessions/fork
  await branches.fork({
    session: { sessionId: 'topic-1', path: '/tmp/topic-1.jsonl', namespace: 'home' },
    target: { role: 'assistant_turn', turnInputEntryId: 'raw-u-6' },
    sourceRole: 'assistant',
    quotedText: '助手完整回复',
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].pathname, '/api/sessions/fork');
  const forkBody = JSON.parse(calls[1].init.body);
  assert.deepEqual(forkBody, {
    sessionId: 'topic-1',
    target: { role: 'assistant_turn', turnInputEntryId: 'raw-u-6' },
  });
  assert.equal(opened.length, 2);
  assert.equal(opened[1].sessionId, 'created-fork-1');
  assert.equal(opened[1].relation, 'root');
  assert.equal(opened[1].parentSessionId, null);
  assert.equal(calls.some((c) => /send|prompt|messages/.test(c.pathname)), false, '绝不自动发消息');
});

await t('keeps_host_parent_and_compaction_failure', async () => {
  const { branches, calls, opened, flashes, viewHost } = makeHarness({
    initialContext: {
      session: {
        sessionId: 'sub-A',
        path: '/tmp/sub-A.jsonl',
        namespace: 'home',
        relation: 'subchat',
        parentSessionId: 'topic-root-1',
      },
    },
    apiImpl: async () => ({
      ok: true,
      sessionId: 'sub-B',
      path: '/tmp/sub-B.jsonl',
      title: '从子对话继续聊',
      namespace: 'home',
      relation: 'subchat',
      parentSessionId: 'topic-root-1',
      agentId: 'agent-1',
      contextCompaction: 'failed',
    }),
  });

  branches.openCreate({
    session: { sessionId: 'sub-A', path: '/tmp/sub-A.jsonl', namespace: 'home', relation: 'subchat', parentSessionId: 'topic-root-1' },
    target: { role: 'assistant_turn', turnInputEntryId: 'raw-u-22' },
    sourceRole: 'assistant',
    quotedText: '子对话正文',
  });
  viewHost.triggerSubmit({ title: '从子对话继续聊', quotedText: '子对话正文' });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(calls.length, 1, 'compaction failed 不能重发创建请求');
  assert.equal(opened.length, 1, 'compaction failed 仍应打开已创建的子会话');
  assert.equal(opened[0].parentSessionId, 'topic-root-1', '必须保留宿主返回的主题 parentSessionId，不能覆写成 sub-A');
  assert.ok(
    flashes.some((f) => /子对话已创建，上下文整理失败/.test(f.msg)),
    '应明确提示「子对话已创建，上下文整理失败」',
  );
});

await t('timeout_is_uncertain_and_double_click_posts_once', async () => {
  const dPost = deferred();
  const { branches, calls, flashes, viewHost } = makeHarness({
    apiImpl: () => dPost.promise,
  });

  branches.openCreate({
    session: { sessionId: 'topic-1', path: '/tmp/topic-1.jsonl', namespace: 'home' },
    target: { role: 'user', entryId: 'raw-u-7' },
    sourceRole: 'user',
    quotedText: '引用',
  });

  // 在途连续双击提交 + 并发 fork 尝试 -> 必须只发 1 次 POST
  viewHost.triggerSubmit({ title: '标题一', quotedText: '引用' });
  viewHost.triggerSubmit({ title: '标题一', quotedText: '引用' });
  await branches.fork({
    session: { sessionId: 'topic-1', path: '/tmp/topic-1.jsonl', namespace: 'home' },
    target: { role: 'user', entryId: 'raw-u-7' },
    sourceRole: 'user',
    quotedText: '引用',
  });
  assert.equal(calls.length, 1, '在途写请求期间必须只发 1 次 POST');

  // 超时 / 504 -> 提示结果未确认，不宣称创建失败，不自动重试
  const timeoutErr = Object.assign(new Error('Request timed out'), { name: 'AbortError', code: 'timeout' });
  dPost.reject(timeoutErr);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(calls.length, 1, '超时绝不自动重试');
  assert.match(viewHost.lastError(), /创建结果未确认，请先刷新列表核对/);

  // 网关 504 在普通 fork 上同样提示结果未确认
  const h2 = makeHarness({
    apiImpl: async () => {
      throw Object.assign(new Error('Gateway Timeout'), { status: 504 });
    },
  });
  await h2.branches.fork({
    session: { sessionId: 'topic-1', path: '/tmp/topic-1.jsonl', namespace: 'home' },
    target: { role: 'user', entryId: 'raw-u-7' },
    sourceRole: 'user',
    quotedText: '引用',
  });
  assert.equal(h2.calls.length, 1);
  assert.ok(h2.flashes.some((f) => /创建结果未确认，请先刷新列表核对/.test(f.msg)));
  void flashes;
});

await t('stale_creation_does_not_navigate', async () => {
  // 1. 仅 navigationEpoch 变化（同身份）：不抢导航，但同一身份保留已创建结果入口
  const dNav = deferred();
  const h1 = makeHarness({
    apiImpl: (url) => {
      if (url === '/api/sessions/sub-conversation') return dNav.promise;
      return { subConversations: [] };
    },
  });
  h1.branches.openCreate({
    session: { sessionId: 'topic-1', path: '/tmp/topic-1.jsonl', namespace: 'home' },
    target: { role: 'user', entryId: 'raw-u-9' },
    sourceRole: 'user',
    quotedText: '旧会话消息',
  });
  h1.viewHost.triggerSubmit({ title: '慢子对话', quotedText: '旧会话消息' });
  // 用户切走了会话（navigationEpoch 变更，但 principal 不变）
  h1.ctx.navigationEpoch = 2;
  dNav.resolve({
    ok: true,
    sessionId: 'slow-sub-1',
    path: '/tmp/slow-sub-1.jsonl',
    title: '慢子对话',
    namespace: 'home',
    relation: 'subchat',
    parentSessionId: 'topic-1',
  });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(h1.opened.length, 0, 'navigationEpoch 变化后不能抢导航');
  assert.ok(h1.flashes.some((f) => /已创建/.test(f.msg)));

  // 同一身份重新打开子对话面板：能看到保留的 createdSession 并重新打开
  await h1.branches.openList();
  const stateWithCreated = h1.viewHost.lastListState();
  assert.ok(stateWithCreated.createdSession, '同身份下应保留上次已创建会话入口');
  assert.equal(stateWithCreated.createdSession.session.sessionId, 'slow-sub-1');
  h1.viewHost.triggerOpenSession(stateWithCreated.createdSession.session);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h1.opened.length, 1);
  assert.equal(h1.opened[0].sessionId, 'slow-sub-1');

  // 2. 切身份（principal 变化）期间成功：不抢导航、不向新身份展示结果、不残留旧表单正文
  const dAuth = deferred();
  const h2 = makeHarness({
    apiImpl: (url) => {
      if (url === '/api/sessions/sub-conversation') return dAuth.promise;
      return { subConversations: [] };
    },
  });
  h2.branches.openCreate({
    session: { sessionId: 'topic-A', path: '/tmp/topic-A.jsonl', namespace: 'home' },
    target: { role: 'user', entryId: 'raw-u-secret' },
    sourceRole: 'user',
    quotedText: '账号A的私密引用',
  });
  h2.viewHost.triggerSubmit({ title: '账号A的子对话', quotedText: '账号A的私密引用' });
  // 切换身份 + reset
  h2.ctx.principal = { userId: 'user-B' };
  h2.branches.reset();
  dAuth.resolve({
    ok: true,
    sessionId: 'user-A-sub',
    path: '/tmp/user-A-sub.jsonl',
    title: '账号A的子对话',
    namespace: 'home',
    relation: 'subchat',
    parentSessionId: 'topic-A',
  });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(h2.opened.length, 0, '切身份后不能导航到旧身份会话');
  assert.equal(h2.flashes.length, 0, '切身份后不能向新身份弹旧结果提示');
  assert.equal(h2.viewHost.lastCreate(), null, '旧表单引用正文必须清空');
  await h2.branches.openList({ sessionId: 'topic-B', relation: 'root', namespace: 'home' });
  assert.equal(h2.viewHost.lastListState().createdSession, null, '新身份打开面板绝不能看到旧身份的已创建会话');
});

await t('stale_parent_refresh_does_not_steal_navigation', async () => {
  const childA = {
    sessionId: 'child-A',
    path: '/synthetic/child-A.jsonl',
    namespace: 'code',
    relation: 'subchat',
    parentSessionId: 'parent-A',
  };
  const parentARow = {
    sessionId: 'parent-A',
    path: '/synthetic/parent-A.jsonl',
    title: '主会话 A',
    namespace: 'code',
  };

  // 场景 1：延迟刷新返回前关闭面板 -> 不得触发打开
  {
    const dRefresh = deferred();
    const { branches, opened, viewHost } = makeHarness({
      initialContext: { session: childA, sessions: [], navigationEpoch: 10 },
      refreshSessionsImpl: () => dRefresh.promise,
    });
    await branches.openList();
    viewHost.triggerOpenParent();
    await Promise.resolve();
    viewHost.triggerClose();
    dRefresh.resolve([parentARow]);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(opened, [], '关闭面板后旧返回主会话刷新不能触发打开');
  }

  // 场景 2：延迟刷新返回前切到会话 B（navigationEpoch 变化）-> 不得抢导航
  {
    const dRefresh = deferred();
    const { branches, ctx, opened, viewHost } = makeHarness({
      initialContext: { session: childA, sessions: [], navigationEpoch: 20 },
      refreshSessionsImpl: () => dRefresh.promise,
    });
    await branches.openList();
    viewHost.triggerOpenParent();
    await Promise.resolve();
    ctx.session = { sessionId: 'session-B', path: '/synthetic/session-B.jsonl', namespace: 'home' };
    ctx.navigationEpoch = 21;
    dRefresh.resolve([parentARow]);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(opened, [], '导航到新会话 B 后旧返回主会话刷新不能覆盖导航');
  }

  // 场景 3：延迟刷新返回前打开另一关系面板 -> 旧结果不得触发打开
  {
    const dRefresh = deferred();
    const { branches, opened, viewHost } = makeHarness({
      initialContext: { session: childA, sessions: [], navigationEpoch: 30 },
      refreshSessionsImpl: () => dRefresh.promise,
    });
    await branches.openList();
    viewHost.triggerOpenParent();
    await Promise.resolve();
    await branches.openList({
      sessionId: 'child-C',
      path: '/synthetic/child-C.jsonl',
      namespace: 'home',
      relation: 'subchat',
      parentSessionId: 'parent-C',
    });
    dRefresh.resolve([parentARow]);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(opened, [], '打开另一关系面板后旧返回主会话刷新不能触发打开');
  }

  // 场景 4：停留当前面板且无新导航 -> 正常返回主会话不受影响
  {
    const dRefresh = deferred();
    const { branches, opened, viewHost } = makeHarness({
      initialContext: { session: childA, sessions: [], navigationEpoch: 40 },
      refreshSessionsImpl: () => dRefresh.promise,
    });
    await branches.openList();
    viewHost.triggerOpenParent();
    await Promise.resolve();
    dRefresh.resolve([parentARow]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(opened.length, 1, '正常等待返回主会话应照常打开');
    assert.equal(opened[0].sessionId, 'parent-A');
  }
});

if (bad) {
  console.error(`\nFAILED: ${bad} tests failed.`);
  process.exit(1);
} else {
  console.log('\nAll session branches tests passed.');
}
