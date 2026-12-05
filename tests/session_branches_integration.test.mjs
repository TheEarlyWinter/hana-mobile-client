/* tests/session_branches_integration.test.mjs — 子对话与会话分叉全链路接线集成测试
 *
 * 覆盖任务 4 关键契约：
 *   - long_press_keeps_source_snapshot
 *   - child_post_uses_existing_long_client_only
 *   - code_fork_without_namespace_inherits_source_snapshot
 *   - created_history_is_not_treated_as_empty_new_session
 *   - parent_navigation_resolves_real_row
 *   - created_but_open_failed_does_not_recreate
 *   - logout_navigation_and_android_back_close_branch_surface
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './support/app_harness.mjs';
import { createChatRenderer } from '../web/chat-renderer.js';
import { createHistoryPaginationView } from '../web/history-pagination-view.js';
import { createMessageMenuWiring } from '../web/message-menu-wiring.js';
import { createConversationController } from '../web/conversation-controller.js';
import { createStreamState } from '../web/stream-state.js';
import { createSessionBranches, routeSessionBranchesApi } from '../web/session-branches.js';
import { sereneSummary } from '../web/turn-summary.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_SRC = fs.readFileSync(path.resolve(__dirname, '..', 'web', 'app.js'), 'utf8');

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

function findByAttr(root, attr, value) {
  if (!root) return null;
  for (const child of root.children || []) {
    if (child.getAttribute?.(attr) === value) return child;
    const hit = findByAttr(child, attr, value);
    if (hit) return hit;
  }
  return null;
}

function attachCloneNode(node) {
  if (!node || typeof node !== 'object') return node;
  if (typeof node.cloneNode !== 'function') {
    node.cloneNode = function cloneNode(deep) {
      const cloned = {
        tagName: this.tagName,
        className: this.className,
        classList: this.classList,
        children: [],
        parentNode: null,
        _text: this.textContent,
        get textContent() {
          return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text;
        },
        querySelectorAll(sel) {
          const out = [];
          const sels = String(sel || '').split(',').map((s) => s.trim()).filter(Boolean);
          const walk = (n) => {
            for (const c of n.children || []) {
              const hit = sels.some((s) => (s.startsWith('.')
                ? String(c.className || '').split(/\s+/).includes(s.slice(1))
                : String(c.tagName || '').toLowerCase() === s.toLowerCase()));
              if (hit) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
        remove() {
          if (this.parentNode) {
            const idx = this.parentNode.children.indexOf(this);
            if (idx !== -1) this.parentNode.children.splice(idx, 1);
            this.parentNode = null;
          }
        },
      };
      if (deep) {
        for (const c of this.children || []) {
          attachCloneNode(c);
          const cc = c.cloneNode(true);
          cc.parentNode = cloned;
          cloned.children.push(cc);
        }
      }
      return cloned;
    };
  }
  for (const c of node.children || []) attachCloneNode(c);
  return node;
}

function makeRendererAndConv({ api, sessions = [], initialSession = null } = {}) {
  const h = createHarness({ debug: false });
  const transcript = h.getEl('transcript');
  transcript.innerHTML = '';

  const state = {
    principal: { userId: 'u-int-1' },
    session: initialSession,
    sessions: [...sessions],
    currentAgent: { id: 'agent-main', name: 'Hana' },
    agentName: 'Hana',
    userName: '你',
    agents: [{ id: 'agent-main', name: 'Hana' }, { id: 'agent-code', name: 'CodeBot' }],
    memoryOn: true,
    busy: false,
    turn: null,
    turnBody: null,
    turnFootEl: null,
    turnMeta: null,
    thinkAt: 0,
    textEl: null,
    streamingRaw: '',
    moodEl: null,
    moodRaw: '',
    replaying: false,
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
    formatSereneSummary: sereneSummary,
  });

  const wsConnects = [];
  const openedHooks = [];
  const loadSessionsCalls = [];
  const flashes = [];

  const conv = createConversationController({
    state,
    document: h.doc,
    getElement: (id) => h.getEl(id),
    api,
    renderer,
    composer: { clearAttach: () => {}, setBusy: () => {} },
    sockets: { connect: () => wsConnects.push(state.session), drop: () => {} },
    streamState: createStreamState(),
    closeFilePreview: () => false,
    show: (view) => {
      h.getEl('view-chat').hidden = view !== 'view-chat';
      h.getEl('view-list').hidden = view !== 'view-list';
    },
    loadSessions: async (ns) => { loadSessionsCalls.push(ns); },
    flash: (msg) => flashes.push(msg),
    sessionFolder: (s) => s?.cwd || '',
    closeDrawer: () => {},
    onSessionOpened: (s) => openedHooks.push(s),
    scrollStorage: null,
  });

  return { h, state, renderer, conv, transcript, wsConnects, openedHooks, loadSessionsCalls, flashes };
}

await t('long_press_keeps_source_snapshot', async () => {
  const posts = [];
  const api = async (pathname, init = {}) => {
    if (init.method === 'POST') {
      posts.push({ pathname, body: JSON.parse(init.body) });
      return {
        ok: true,
        sessionId: 'forked-from-A',
        path: '/tmp/forked-from-A.jsonl',
        namespace: 'home',
      };
    }
    return { messages: [], hasMore: false };
  };

  const { h, state, renderer, conv, transcript } = makeRendererAndConv({
    api,
    initialSession: {
      sessionId: 'session-A',
      path: '/tmp/session-A.jsonl',
      title: '原会话 A',
      namespace: 'home',
    },
  });

  renderer.beginHistoryPage();
  renderer.renderEntry({ id: '42', entryId: 'raw-u-A6', role: 'user', content: 'A 会话问题' });
  renderer.renderEntry({ id: '43', entryId: 'raw-a-A7', turnInputEntryId: 'raw-u-A6', role: 'assistant', content: 'A 会话回复' });
  renderer.endHistoryPage();

  const assistantTurn = transcript.querySelectorAll('.turn').find((n) => n.classList.contains('assistant'));
  assert.deepEqual(renderer.getForkTarget(assistantTurn), {
    role: 'assistant_turn',
    turnInputEntryId: 'raw-u-A6',
  });

  const capturedContexts = [];
  const branches = createSessionBranches({
    api,
    document: h.doc,
    mount: h.doc.body,
    getContext: () => ({
      principal: state.principal,
      session: state.session,
      sessions: state.sessions,
      navigationEpoch: conv.navigationEpoch(),
    }),
    openSession: (s) => conv.openSession(s),
    refreshSessions: async () => {},
    flash: () => {},
  });

  const menuWiring = createMessageMenuWiring({
    state,
    document: h.doc,
    getElement: (id) => h.getEl(id),
    api,
    flash: () => {},
    quoteBar: { set: () => {} },
    syncSendButton: () => {},
    getForkTarget: (turn) => renderer.getForkTarget(turn),
    onForkSession: async (ctx) => {
      capturedContexts.push({ kind: 'fork', ...ctx });
      await branches.fork(ctx);
    },
    onCreateSubConversation: (ctx) => {
      capturedContexts.push({ kind: 'subchat', ...ctx });
      branches.openCreate(ctx);
    },
  });
  menuWiring.mount();

  // 打开会话 A 的消息菜单，然后把 S.session 切成会话 B，再点「分支为新会话」
  attachCloneNode(assistantTurn);
  menuWiring.openForTurn(assistantTurn);
  state.session = {
    sessionId: 'session-B',
    path: '/tmp/session-B.jsonl',
    title: '新会话 B',
    namespace: 'code',
  };

  const forkBtn = findByAttr(h.doc.body, 'data-action', 'fork-session');
  assert.ok(forkBtn, '菜单应显示分支为新会话');
  assert.equal(forkBtn.disabled, false);
  forkBtn.dispatchEvent({ type: 'click', target: forkBtn });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(capturedContexts.length, 1);
  assert.equal(capturedContexts[0].session.sessionId, 'session-A', '必须保留打开菜单时的源会话快照 A，不能串到 B');
  assert.deepEqual(capturedContexts[0].target, { role: 'assistant_turn', turnInputEntryId: 'raw-u-A6' });
  assert.equal(capturedContexts[0].sourceRole, 'assistant');
  assert.equal(capturedContexts[0].quotedText, 'A 会话回复');

  assert.equal(posts.length, 1);
  assert.equal(posts[0].pathname, '/api/sessions/fork');
  assert.deepEqual(posts[0].body, {
    sessionId: 'session-A',
    target: { role: 'assistant_turn', turnInputEntryId: 'raw-u-A6' },
  });

  branches.dispose();
  menuWiring.menu?.destroy?.();
});

await t('child_post_uses_existing_long_client_only', async () => {
  const normalCalls = [];
  const longCalls = [];

  const spyApi = async (pathname, init = {}) => {
    normalCalls.push({ pathname, method: String(init.method || 'GET').toUpperCase() });
    if (pathname.includes('sessionId=')) return { meta: { sessionId: 's1', relation: 'root' } };
    if (pathname.includes('parentSessionId=')) return { subConversations: [] };
    return { ok: true, sessionId: 'fork-1', path: '/tmp/fork-1.jsonl' };
  };
  const spyInvokeApi = async (pathname, init = {}) => {
    longCalls.push({ pathname, method: String(init.method || 'GET').toUpperCase() });
    return {
      ok: true,
      sessionId: 'sub-1',
      path: '/tmp/sub-1.jsonl',
      namespace: 'home',
      relation: 'subchat',
      parentSessionId: 's1',
    };
  };

  const routed = routeSessionBranchesApi({ api: spyApi, invokeApi: spyInvokeApi });
  const h = createHarness({ debug: false });
  const principal = { userId: 'u1' };
  const branches = createSessionBranches({
    api: routed,
    document: h.doc,
    mount: h.doc.body,
    getContext: () => ({
      principal,
      session: { sessionId: 's1', path: '/tmp/s1.jsonl', namespace: 'home' },
      sessions: [],
      navigationEpoch: 1,
    }),
    openSession: async () => {},
    refreshSessions: async () => {},
    flash: () => {},
  });

  // 1. 列表 + meta GET -> 普通 api
  await branches.openList();
  assert.equal(longCalls.length, 0, '列表与 meta 查询不能走 invokeApi');
  assert.equal(normalCalls.length, 2);

  // 2. 普通 fork POST -> 普通 api
  await branches.fork({
    session: { sessionId: 's1', path: '/tmp/s1.jsonl', namespace: 'home' },
    target: { role: 'user', entryId: 'raw-u-1' },
    sourceRole: 'user',
    quotedText: 'hi',
  });
  assert.equal(longCalls.length, 0, 'fork POST 不能走 invokeApi');
  assert.equal(normalCalls.length, 3);
  assert.equal(normalCalls[2].pathname, '/api/sessions/fork');

  // 3. 精确 POST /api/sessions/sub-conversation -> 已有 invokeApi
  branches.openCreate({
    session: { sessionId: 's1', path: '/tmp/s1.jsonl', namespace: 'home' },
    target: { role: 'user', entryId: 'raw-u-1' },
    sourceRole: 'user',
    quotedText: 'hi',
  });
  const submitBtn = findByAttr(h.doc.body, 'data-sb-action', 'submit');
  assert.ok(submitBtn);
  submitBtn.dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(longCalls.length, 1, '精确子对话 POST 必须走已有 invokeApi');
  assert.deepEqual(longCalls[0], { pathname: '/api/sessions/sub-conversation', method: 'POST' });

  // 4. 核对 app.js 装配使用 routeSessionBranchesApi({ api, invokeApi })，未另建客户端
  assert.match(APP_SRC, /routeSessionBranchesApi\(\s*\{\s*api\s*,\s*invokeApi\s*\}\s*\)/);
  branches.dispose();
});

await t('code_fork_without_namespace_inherits_source_snapshot', async () => {
  const dFork = deferred();
  let currentFilterNamespace = 'code';

  const api = async (pathname, init = {}) => {
    if (pathname === '/api/sessions/fork' && init.method === 'POST') return dFork.promise;
    return { messages: [{ id: '1', entryId: 'raw-1', role: 'user', content: '已有历史消息' }], hasMore: false };
  };

  const { h, state, conv } = makeRendererAndConv({
    api,
    initialSession: {
      sessionId: 'sub-code-src',
      path: '/tmp/sub-code-src.jsonl',
      namespace: 'code',
      relation: 'subchat',
      parentSessionId: 'topic-code-root',
      cwd: 'C:/repo/demo',
    },
  });

  const refreshedNamespaces = [];
  const branches = createSessionBranches({
    api,
    document: h.doc,
    mount: h.doc.body,
    getContext: () => ({
      principal: state.principal,
      session: state.session,
      sessions: state.sessions,
      navigationEpoch: conv.navigationEpoch(),
    }),
    openSession: (s) => conv.openSession(s),
    refreshSessions: async (ns) => { refreshedNamespaces.push(ns); },
    flash: () => {},
  });

  const forkPromise = branches.fork({
    session: { ...state.session },
    target: { role: 'user', entryId: 'raw-u-10' },
    sourceRole: 'user',
    quotedText: '代码问题',
  });

  // 请求在途期间：目录筛选被切去 home（绝不能污染结果 namespace）
  currentFilterNamespace = 'home';

  // 宿主响应故意不含 namespace 字段
  dFork.resolve({
    ok: true,
    sessionId: 'fork-code-result',
    path: '/tmp/fork-code-result.jsonl',
    title: '代码分支',
    cwd: 'C:/repo/demo',
    agentId: 'agent-code',
    agentName: 'CodeBot',
    sourceSessionId: 'sub-code-src',
    forkedFromEntryId: 'raw-u-10',
  });
  await forkPromise;

  assert.equal(currentFilterNamespace, 'home');
  assert.equal(state.session?.sessionId, 'fork-code-result');
  assert.equal(state.session?.namespace, 'code', '响应缺 namespace 时必须继承源会话 code 快照，不能退回 home');
  assert.equal(state.session?.relation, 'root', '普通 fork 产物必须是独立 root');
  assert.equal(state.session?.parentSessionId, null, '从 subchat 普通 fork 不能继承源 parentSessionId');
  assert.deepEqual(refreshedNamespaces, ['code']);
  branches.dispose();
});

await t('created_history_is_not_treated_as_empty_new_session', async () => {
  const historyCalls = [];
  const openedPayloads = [];

  const api = async (pathname, init = {}) => {
    if (pathname === '/api/sessions/fork' && init.method === 'POST') {
      return {
        ok: true,
        sessionId: 'fork-hist-1',
        path: '/tmp/fork-hist-1.jsonl',
        title: '带历史的分支',
        namespace: 'home',
      };
    }
    if (pathname.startsWith('/api/sessions/messages')) {
      historyCalls.push(pathname);
      return {
        messages: [
          { id: '1', entryId: 'raw-u-1', role: 'user', content: '继承下来的历史问题' },
          { id: '2', entryId: 'raw-a-1', turnInputEntryId: 'raw-u-1', role: 'assistant', content: '继承下来的历史回答' },
        ],
        hasMore: false,
      };
    }
    return {};
  };

  const { h, state, conv, transcript } = makeRendererAndConv({
    api,
    initialSession: { sessionId: 'src-1', path: '/tmp/src-1.jsonl', namespace: 'home' },
  });

  const branches = createSessionBranches({
    api,
    document: h.doc,
    mount: h.doc.body,
    getContext: () => ({
      principal: state.principal,
      session: state.session,
      sessions: state.sessions,
      navigationEpoch: conv.navigationEpoch(),
    }),
    openSession: async (s) => {
      openedPayloads.push(s);
      return conv.openSession(s);
    },
    refreshSessions: async () => {},
    flash: () => {},
  });

  await branches.fork({
    session: { ...state.session },
    target: { role: 'user', entryId: 'raw-u-1' },
    sourceRole: 'user',
    quotedText: '继承下来的历史问题',
  });

  assert.equal(openedPayloads.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(openedPayloads[0], 'messageCount'), false, '不能标 messageCount:0');
  assert.equal(Object.prototype.hasOwnProperty.call(openedPayloads[0], 'isNew'), false, '不能标 isNew:true');
  assert.equal(historyCalls.length, 1, '打开分支应正常拉取已有历史');
  assert.equal(transcript.querySelectorAll('.turn').length, 2, '已有历史必须正常渲染');
  branches.dispose();
});

await t('parent_navigation_resolves_real_row', async () => {
  const opened = [];
  const refreshedNs = [];
  const flashes = [];

  const h = createHarness({ debug: false });
  const ctx = {
    principal: { userId: 'u-parent' },
    session: {
      sessionId: 'child-1',
      path: '/tmp/child-1.jsonl',
      namespace: 'code',
      relation: 'subchat',
      parentSessionId: 'topic-parent-1',
    },
    sessions: [],
    navigationEpoch: 1,
  };

  const api = async (url) => {
    if (url.includes('parentSessionId=')) {
      return { subConversations: [{ sessionId: 'child-1', path: '/tmp/child-1.jsonl', title: '子对话1', namespace: 'code' }] };
    }
    return {};
  };

  // 场景 A：已有列表中存在完整主题行 -> 0 次刷新，直接打开
  ctx.sessions = [{
    sessionId: 'topic-parent-1',
    path: '/tmp/topic-parent-1.jsonl',
    title: '主主题',
    namespace: 'code',
    cwd: 'C:/repo/demo',
    agentId: 'agent-code',
  }];
  const b1 = createSessionBranches({
    api,
    document: h.doc,
    mount: h.doc.body,
    getContext: () => ({ ...ctx }),
    openSession: async (s) => opened.push(s),
    refreshSessions: async (ns) => refreshedNs.push(ns),
    flash: (msg) => flashes.push(msg),
  });
  await b1.openList();
  findByAttr(h.doc.body, 'data-sb-action', 'open-parent').dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(refreshedNs.length, 0, '命中缓存主题行时不应多发刷新');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].path, '/tmp/topic-parent-1.jsonl');
  b1.dispose();

  // 场景 B：缓存缺失 -> 点击「返回主会话」刷新对应 namespace 1 次，找到后打开
  opened.length = 0;
  refreshedNs.length = 0;
  ctx.sessions = [];
  const b2 = createSessionBranches({
    api,
    document: h.doc,
    mount: h.doc.body,
    getContext: () => ({ ...ctx }),
    openSession: async (s) => opened.push(s),
    refreshSessions: async (ns) => {
      refreshedNs.push(ns);
      ctx.sessions = [{
        sessionId: 'topic-parent-1',
        path: '/tmp/topic-parent-1-refreshed.jsonl',
        title: '刷新拿回的主主题',
        namespace: 'code',
      }];
    },
    flash: (msg) => flashes.push(msg),
  });
  await b2.openList();
  findByAttr(h.doc.body, 'data-sb-action', 'open-parent').dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(refreshedNs, ['code'], '缺失时应仅刷新一次对应 namespace');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].path, '/tmp/topic-parent-1-refreshed.jsonl');
  b2.dispose();

  // 场景 C：刷新后仍缺失 -> 只提示，绝不拼路径或伪造行
  opened.length = 0;
  refreshedNs.length = 0;
  flashes.length = 0;
  ctx.sessions = [];
  const b3 = createSessionBranches({
    api,
    document: h.doc,
    mount: h.doc.body,
    getContext: () => ({ ...ctx }),
    openSession: async (s) => opened.push(s),
    refreshSessions: async (ns) => { refreshedNs.push(ns); },
    flash: (msg) => flashes.push(msg),
  });
  await b3.openList();
  findByAttr(h.doc.body, 'data-sb-action', 'open-parent').dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(refreshedNs, ['code']);
  assert.equal(opened.length, 0, '找不到主会话时绝不能拼路径打开');
  assert.ok(flashes.some((m) => /暂时找不到可打开的主会话，请刷新后再试/.test(m)));
  b3.dispose();
});

await t('created_but_open_failed_does_not_recreate', async () => {
  let postCount = 0;
  let openAttempts = 0;
  const openedOk = [];
  const flashes = [];

  const h = createHarness({ debug: false });
  const api = async (pathname, init = {}) => {
    if (pathname === '/api/sessions/fork' && init.method === 'POST') {
      postCount += 1;
      return {
        ok: true,
        sessionId: 'fork-keep-1',
        path: '/tmp/fork-keep-1.jsonl',
        title: '创建成功但打开失败的分支',
        namespace: 'home',
      };
    }
    return { subConversations: [] };
  };

  const principal = { userId: 'u-open-fail' };
  const branches = createSessionBranches({
    api,
    document: h.doc,
    mount: h.doc.body,
    getContext: () => ({
      principal,
      session: { sessionId: 'src-root', path: '/tmp/src-root.jsonl', namespace: 'home', relation: 'root' },
      sessions: [],
      navigationEpoch: 1,
    }),
    openSession: async (s) => {
      openAttempts += 1;
      if (openAttempts === 1) throw new Error('history_load_boom');
      openedOk.push(s);
    },
    refreshSessions: async () => {
      throw new Error('list_refresh_boom');
    },
    flash: (msg) => flashes.push(msg),
  });

  await branches.fork({
    session: { sessionId: 'src-root', path: '/tmp/src-root.jsonl', namespace: 'home' },
    target: { role: 'user', entryId: 'raw-u-1' },
    sourceRole: 'user',
    quotedText: '正文',
  });

  assert.equal(postCount, 1, 'POST 总数必须为 1');
  assert.ok(flashes.some((m) => /已创建.*打开失败/.test(m)), '必须明确提示已创建、打开失败');
  assert.equal(flashes.some((m) => /创建失败|分支会话失败/.test(m)), false, '绝不能把打开或刷新错误误报成创建失败');

  // 通过面板重新打开保留结果：不重发 POST，二次打开成功
  await branches.openList();
  const reopenBtn = findByAttr(h.doc.body, 'data-sb-action', 'open-created');
  assert.ok(reopenBtn, '自动打开失败后必须在面板保留重新打开入口');
  reopenBtn.dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(postCount, 1, '重新打开绝不能再次 POST 创建');
  assert.equal(openedOk.length, 1);
  assert.equal(openedOk[0].sessionId, 'fork-keep-1');
  branches.dispose();
});

await t('logout_navigation_and_android_back_close_branch_surface', async () => {
  // 1. 静态检查 app.js 装配顺序：Android back、导航切会话、离开聊天、退出登录均已接线
  assert.match(APP_SRC, /sessionBranches\?\.back\?\.\(\)/, 'app.js 必须在 back / 导航时关闭子对话面板');
  assert.match(APP_SRC, /sessionBranches\?\.reset\?\.\(\)/, 'app.js 必须在 resetAfterLogout 时复位子对话模块');
  assert.match(APP_SRC, /messageActionsMenu\?\.close\?\.\(\)/, 'app.js 必须在导航/退出时关闭消息菜单');

  // 确认在 window.HanaMobile.back 中 sessionBranches?.back?.() 位于 conv.backToList() 之前
  const backIdx = APP_SRC.indexOf('window.HanaMobile = Object.freeze');
  assert.ok(backIdx > 0);
  const backBlock = APP_SRC.slice(backIdx, backIdx + 4200);
  const sbBackPos = backBlock.indexOf('sessionBranches?.back?.()');
  const backToListPos = backBlock.indexOf('conv.backToList()');
  assert.ok(sbBackPos > 0 && backToListPos > 0 && sbBackPos < backToListPos, 'Android 返回必须先关闭子对话面板，不提前退出聊天');

  // 2. 行为验证：打开面板 -> back() 返回 true 且聊天仍在 -> 再按 back() 才轮到退出聊天；退出后复位清理面板和保留结果
  const h = createHarness({ debug: false });
  const ctx = {
    principal: { userId: 'u-back' },
    session: { sessionId: 'topic-1', path: '/tmp/topic-1.jsonl', namespace: 'home', relation: 'root' },
    sessions: [],
    navigationEpoch: 1,
  };
  let exitedChat = false;
  const branches = createSessionBranches({
    api: async () => ({ subConversations: [] }),
    document: h.doc,
    mount: h.doc.body,
    getContext: () => ({ ...ctx }),
    openSession: async () => {},
    refreshSessions: async () => {},
    flash: () => {},
  });

  await branches.openList();
  const root = h.doc.body.querySelector('.session-branches');
  assert.ok(root && root.hidden === false);

  const handleBack = () => {
    if (branches.back()) return true;
    exitedChat = true;
    return true;
  };

  assert.equal(handleBack(), true);
  assert.equal(root.hidden, true, '第一次返回应只关闭子对话面板');
  assert.equal(exitedChat, false, '第一次返回不能提前退出聊天');

  assert.equal(handleBack(), true);
  assert.equal(exitedChat, true, '面板关闭后第二次返回才退出聊天');

  // 登出 reset 关闭已打开的面板并清理状态
  await branches.openList();
  assert.equal(root.hidden, false);
  branches.reset();
  assert.equal(root.hidden, true);
  branches.dispose();
});

await t('real_controller_history_error_keeps_created_reopen_entry', async () => {
  let forkPosts = 0;
  let subPosts = 0;
  let historyCalls = 0;
  let failHistory = true;

  const api = async (pathname, init = {}) => {
    if (pathname === '/api/sessions/fork' && init.method === 'POST') {
      forkPosts += 1;
      return {
        ok: true,
        sessionId: 'created-fork-real',
        path: '/synthetic/created-fork-real.jsonl',
        title: '真实控制器分支',
        namespace: 'home',
      };
    }
    if (pathname === '/api/sessions/sub-conversation' && init.method === 'POST') {
      subPosts += 1;
      return {
        ok: true,
        sessionId: 'created-sub-real',
        path: '/synthetic/created-sub-real.jsonl',
        title: '真实控制器子对话',
        namespace: 'home',
        relation: 'subchat',
        parentSessionId: 'src-real',
      };
    }
    if (pathname.startsWith('/api/sessions/messages')) {
      historyCalls += 1;
      if (failHistory) {
        const err = new Error('synthetic_history_unavailable');
        err.status = 400;
        throw err;
      }
      return {
        messages: [
          { id: '1', entryId: 'raw-u-1', role: 'user', content: '恢复后的历史消息' },
        ],
        hasMore: false,
      };
    }
    if (pathname.startsWith('/api/sessions/sub-conversations')) {
      return { subConversations: [] };
    }
    return {};
  };

  const { h, state, conv, transcript } = makeRendererAndConv({
    api,
    initialSession: {
      sessionId: 'src-real',
      path: '/synthetic/src-real.jsonl',
      namespace: 'home',
      relation: 'root',
    },
  });

  const branches = createSessionBranches({
    api,
    document: h.doc,
    mount: h.doc.body,
    getContext: () => ({
      principal: state.principal,
      session: state.session,
      sessions: state.sessions,
      navigationEpoch: conv.navigationEpoch(),
    }),
    openSession: (session) => conv.openSession(session),
    refreshSessions: async () => {},
    flash: () => {},
  });

  // 1. 普通 fork + 真实 conv.openSession() 遇到历史 GET 失败（Promise 兑现不 reject）
  await branches.fork({
    session: { ...state.session },
    target: { role: 'user', entryId: 'raw-u-1' },
    sourceRole: 'user',
    quotedText: '合成正文',
  });
  assert.equal(forkPosts, 1);
  assert.equal(historyCalls, 1);
  assert.equal(state.session?.sessionId, 'created-fork-real');
  assert.ok(String(transcript.textContent || '').includes('重试'), '真实 controller 应在页面显示历史重试控件');

  // 关系面板必须仍然保留「上次已创建会话 / 打开」入口（不能被 Promise 兑现误清）
  await branches.openList();
  const reopenBtn = findByAttr(h.doc.body, 'data-sb-action', 'open-created');
  assert.ok(reopenBtn, '真实 openSession 历史失败后，关系面板仍应保留重开入口');

  // 点击重开后历史恢复成功，且绝不再次 POST
  failHistory = false;
  reopenBtn.dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(forkPosts, 1, '重开已创建分支绝不能再次 POST');
  assert.equal(historyCalls, 2);
  assert.equal(transcript.querySelectorAll('.turn').length, 1);

  // 2. 创建正式子对话：IME 回车不能触发 POST，且再次历史失败时同样保留并覆盖上次结果
  failHistory = true;
  branches.openCreate({
    session: { sessionId: 'src-real', path: '/synthetic/src-real.jsonl', namespace: 'home', relation: 'root' },
    target: { role: 'user', entryId: 'raw-u-1' },
    sourceRole: 'user',
    quotedText: '合成正文',
  });
  const titleInput = h.doc.body.querySelector('.sb-input');
  assert.ok(titleInput);
  titleInput.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 13 });
  titleInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 229 });
  assert.equal(subPosts, 0, 'IME 确认回车不能触发子对话 POST');

  titleInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(subPosts, 1);
  await branches.openList();
  const subReopenBtn = findByAttr(h.doc.body, 'data-sb-action', 'open-created');
  assert.ok(subReopenBtn, '子对话历史失败后同样保留重开入口');
  assert.match(h.doc.body.textContent, /真实控制器子对话/);

  // 3. reset 后清理保留结果
  branches.reset();
  await branches.openList({ sessionId: 'src-real', path: '/synthetic/src-real.jsonl', namespace: 'home', relation: 'root' });
  assert.equal(findByAttr(h.doc.body, 'data-sb-action', 'open-created'), null, 'reset 后应清掉上次已创建入口');

  branches.dispose();
});

await t('turn_foot_actions_wire_copy_branch_retry_more_and_muted_live_state', async () => {
  const retryPosts = [];
  const openedCreates = [];
  const flashes = [];

  const api = async (pathname, init = {}) => {
    if (pathname === '/api/sessions/turns/retry') {
      retryPosts.push(JSON.parse(init.body || '{}'));
      return { ok: true };
    }
    return {};
  };

  const { h, state, renderer, transcript } = makeRendererAndConv({
    api,
    initialSession: {
      sessionId: 'sess-foot-1',
      path: '/synthetic/sess-foot-1.jsonl',
      namespace: 'home',
      relation: 'root',
    },
  });

  // 1. 历史已落盘一轮（用户 + 助手）
  renderer.beginHistoryPage();
  renderer.renderEntry({
    id: 'raw-u-1',
    type: 'message',
    message: { role: 'user', content: '历史用户问题' },
    timestamp: '2026-12-02T12:40:00Z',
  });
  renderer.renderEntry({
    id: 'raw-a-1',
    type: 'message',
    turnInputEntryId: 'raw-u-1',
    message: { role: 'assistant', content: [{ type: 'text', text: '历史助手回答' }] },
    timestamp: '2026-12-02T12:40:05Z',
  });
  renderer.endHistoryPage();

  // 2. 实时刚生成完一轮（未重开会话，缺少落盘 forkTarget）
  renderer.startAssistantTurn();
  renderer.addAssistantText('实时刚落下的回复');
  renderer.finishTurn(Date.parse('2026-12-02T12:48:00Z'));

  const turns = transcript.querySelectorAll('.turn');
  assert.equal(turns.length, 3);
  const [userTurn, historyAssistantTurn, liveAssistantTurn] = turns;
  for (const turn of turns) attachCloneNode(turn);

  // 检查尾注图标组合与弱态标记
  const userFootBtns = userTurn.querySelectorAll('.turn-foot-btn').map((b) => b.getAttribute('data-foot-action'));
  assert.deepEqual(userFootBtns, ['more'], '用户消息尾注应仅放「⋯」');

  const histFootBtns = historyAssistantTurn.querySelectorAll('.turn-foot-btn').map((b) => b.getAttribute('data-foot-action'));
  assert.deepEqual(histFootBtns, ['copy', 'branch', 'retry', 'more'], '助手消息尾注应按序挂复制/分支/重试/更多');

  const histBranchBtn = findByAttr(historyAssistantTurn, 'data-foot-action', 'branch');
  const liveBranchBtn = findByAttr(liveAssistantTurn, 'data-foot-action', 'branch');
  assert.equal(histBranchBtn.classList.contains('is-muted'), false, '历史已落盘助手轮的分支按钮不应为弱态');
  assert.equal(liveBranchBtn.classList.contains('is-muted'), true, '实时未落盘助手轮的分支按钮应保留弱态');

  const menuWiring = createMessageMenuWiring({
    state,
    document: h.doc,
    getElement: (id) => h.getEl(id),
    api,
    flash: (msg) => flashes.push(msg),
    quoteBar: { set: () => {} },
    syncSendButton: () => {},
    getForkTarget: (turn) => renderer.getForkTarget(turn),
    onForkSession: async () => {},
    onCreateSubConversation: (ctx) => { openedCreates.push(ctx); },
  });
  menuWiring.mount();

  // 3. 点击历史助手轮尾注「分支」：弹出二选一轻浮卡，点「创建子对话」正确透传 target
  transcript.dispatchEvent({ type: 'click', target: histBranchBtn });
  assert.equal(menuWiring.isOpen(), true, '分支轻浮卡打开时 isOpen() 必须为 true');
  const popSubBtn = h.doc.body.querySelector('.msg-branch-pop').querySelector('.msg-actions-item');
  assert.equal(popSubBtn.getAttribute('data-action'), 'create-sub-conversation');
  assert.equal(popSubBtn.disabled, false);
  popSubBtn.dispatchEvent({ type: 'click', target: popSubBtn });
  assert.equal(openedCreates.length, 1);
  assert.deepEqual(openedCreates[0].target, { role: 'assistant_turn', turnInputEntryId: 'raw-u-1' });
  assert.equal(menuWiring.isOpen(), false);

  // 4. 点击实时未落盘轮尾注「分支」：浮卡照常弹出但两项置灰并提示「重新打开会话后可用」，滚屏自动收起
  transcript.dispatchEvent({ type: 'click', target: liveBranchBtn });
  assert.equal(menuWiring.isOpen(), true);
  const livePopItems = h.doc.body.querySelector('.msg-branch-pop').querySelectorAll('.msg-actions-item');
  assert.equal(livePopItems[0].disabled, true);
  assert.equal(livePopItems[1].disabled, true);
  assert.match(livePopItems[0].querySelector('.msg-actions-reason').textContent, /重新打开会话后可用/);
  transcript.dispatchEvent({ type: 'scroll', target: transcript });
  assert.equal(menuWiring.isOpen(), false, '消息区滚动应自动收起锚定分支轻浮卡');

  // 5. 末条助手轮尾注「重试」：流式期间不发请求并提示原因；空闲时发 turns/retry
  const liveRetryBtn = findByAttr(liveAssistantTurn, 'data-foot-action', 'retry');
  state.busy = true;
  transcript.dispatchEvent({ type: 'click', target: liveRetryBtn });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(retryPosts.length, 0, '流式期间点击尾注重试绝不能发请求');
  assert.ok(flashes.some((m) => /正在生成/.test(m)));

  state.busy = false;
  transcript.dispatchEvent({ type: 'click', target: liveRetryBtn });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(retryPosts.length, 1, '空闲末条助手轮点击尾注重试应发起 turns/retry');
  assert.equal(retryPosts[0].sessionId, 'sess-foot-1');

  // 6. 点击用户消息尾注「⋯」打开分区底部面板
  const userMoreBtn = findByAttr(userTurn, 'data-foot-action', 'more');
  transcript.dispatchEvent({ type: 'click', target: userMoreBtn });
  assert.equal(menuWiring.isOpen(), true);
  assert.ok(h.doc.body.querySelector('.msg-actions-grid'), '点击「⋯」应打开重构后的宫格+分组面板');
  menuWiring.close();
  assert.equal(menuWiring.isOpen(), false);

  menuWiring.menu?.destroy?.();
});

if (bad) {
  console.error(`\nFAILED: ${bad} tests failed.`);
  process.exit(1);
} else {
  console.log('\nAll session branches integration tests passed.');
}
