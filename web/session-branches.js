/* web/session-branches.js — 手机版子对话与会话分叉业务控制器
 *
 * 管什么：
 *  - 三路宿主正式接口：
 *      GET  /api/sessions/sub-conversations?parentSessionId=... | ?sessionId=...
 *      POST /api/sessions/sub-conversation
 *      POST /api/sessions/fork
 *  - 面板加载顺序（已知关系 1 GET；未知关系最多 1 meta + 1 children GET）；
 *  - 写请求互斥（本功能一把在途标记，防双击与并发重发）；
 *  - principal / navigationEpoch 归属守卫（切身份清残留不跨号展示，仅切导航不抢跳但保留重新打开入口）；
 *  - 写入结果与打开/刷新结果严格分离（不把打开或刷新错误误报成创建失败）。
 *
 * 不管什么：
 *  - 不 import 全局状态 S；不建本地会话树数据库；不自动发消息；不自动重试写请求；不定时轮询。
 */

import { createSessionBranchesView } from './session-branches-view.js';
import { sessionTime } from './session-list-view.js';

const SUB_CONVERSATIONS_PATH = '/api/sessions/sub-conversations';
const CREATE_SUB_CONVERSATION_PATH = '/api/sessions/sub-conversation';
const FORK_SESSION_PATH = '/api/sessions/fork';

const DEFAULT_TITLE = '关于这条消息的讨论';
const MAX_TITLE_LEN = 80;
const MAX_QUOTE_LEN = 2000;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function validNamespace(ns) {
  return ns === 'home' || ns === 'code' ? ns : null;
}

function truncateText(text, maxLen) {
  const s = text == null ? '' : String(text);
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function pathOf(s) {
  if (!s || typeof s !== 'object') return '';
  if (isNonEmptyString(s.path)) return s.path;
  if (isNonEmptyString(s.sessionPath)) return s.sessionPath;
  return '';
}

function cloneTarget(target) {
  if (!target || typeof target !== 'object') return null;
  if (target.role === 'user' && isNonEmptyString(target.entryId)) {
    return { role: 'user', entryId: target.entryId };
  }
  if (target.role === 'assistant_turn' && isNonEmptyString(target.turnInputEntryId)) {
    return { role: 'assistant_turn', turnInputEntryId: target.turnInputEntryId };
  }
  return null;
}

/** 快照最小会话引用：不带无用脏引用，但保留宿主实际字段与已知关系。 */
function snapshotSessionRef(s) {
  if (!s || typeof s !== 'object') return null;
  const sessionId = isNonEmptyString(s.sessionId) ? s.sessionId.trim() : '';
  const path = pathOf(s);
  const out = {
    ...(sessionId ? { sessionId } : {}),
    ...(path ? { path } : {}),
    ...(isNonEmptyString(s.title) ? { title: s.title.trim() } : {}),
    ...(validNamespace(s.namespace) ? { namespace: validNamespace(s.namespace) } : {}),
    ...(isNonEmptyString(s.agentId) ? { agentId: s.agentId } : {}),
    ...(isNonEmptyString(s.agentName) ? { agentName: s.agentName } : {}),
    ...(isNonEmptyString(s.cwd) ? { cwd: s.cwd } : {}),
    ...(isNonEmptyString(s.workspaceMountId) ? { workspaceMountId: s.workspaceMountId } : {}),
    ...(isNonEmptyString(s.workspaceLabel) ? { workspaceLabel: s.workspaceLabel } : {}),
    ...(isNonEmptyString(s.relation) ? { relation: s.relation } : {}),
    ...(isNonEmptyString(s.parentSessionId) ? { parentSessionId: s.parentSessionId } : {}),
    ...(typeof s.subConversationCount === 'number' && Number.isFinite(s.subConversationCount)
      ? { subConversationCount: s.subConversationCount }
      : {}),
  };
  return out;
}

/**
 * 规范化为可交给 conv.openSession(session) 的对象：
 * - 不虚构 messageCount:0 / isNew:true；
 * - 不从路径猜 cwd；不拿 currentAgent 覆盖目标 agent；
 * - 显式指定关系语义（subchat 保留宿主 parentSessionId；普通 fork 强制 root + parentSessionId:null）。
 *
 * @param {any} raw
 * @param {{ fallbackNamespace?: 'home'|'code'|null, relation?: string|null, parentSessionId?: string|null }} [opts]
 * @returns {Record<string, any>|null}
 */
function buildOpenableSession(raw, opts = {}) {
  const { fallbackNamespace, relation, parentSessionId } = opts || {};
  if (!raw || typeof raw !== 'object') return null;
  const sessionId = isNonEmptyString(raw.sessionId) ? raw.sessionId.trim() : '';
  const path = pathOf(raw);
  if (!sessionId && !path) return null;
  const ns = validNamespace(raw.namespace) || validNamespace(fallbackNamespace) || 'home';
  /** @type {Record<string, any>} */
  const out = {
    ...(sessionId ? { sessionId } : {}),
    ...(path ? { path } : {}),
    ...(isNonEmptyString(raw.title) ? { title: raw.title.trim() } : {}),
    namespace: ns,
    ...(isNonEmptyString(raw.agentId) ? { agentId: raw.agentId } : {}),
    ...(isNonEmptyString(raw.agentName) ? { agentName: raw.agentName } : {}),
    ...(isNonEmptyString(raw.cwd) ? { cwd: raw.cwd } : {}),
    ...(isNonEmptyString(raw.workspaceMountId) ? { workspaceMountId: raw.workspaceMountId } : {}),
    ...(isNonEmptyString(raw.workspaceLabel) ? { workspaceLabel: raw.workspaceLabel } : {}),
    ...(isNonEmptyString(raw.mode) ? { mode: raw.mode } : {}),
    ...(isNonEmptyString(raw.colorTag) ? { colorTag: raw.colorTag } : {}),
    ...(isNonEmptyString(raw.forkedFromEntryId) ? { forkedFromEntryId: raw.forkedFromEntryId } : {}),
    ...(isNonEmptyString(raw.sourceSessionId) ? { sourceSessionId: raw.sourceSessionId } : {}),
    ...(isNonEmptyString(raw.quotedText) ? { quotedText: raw.quotedText } : {}),
    ...(raw.modified != null ? { modified: raw.modified } : {}),
    ...(typeof raw.subConversationCount === 'number' && Number.isFinite(raw.subConversationCount)
      ? { subConversationCount: raw.subConversationCount }
      : {}),
  };

  if (relation !== undefined) {
    out.relation = relation;
  } else if (isNonEmptyString(raw.relation)) {
    out.relation = raw.relation;
  }
  if (parentSessionId !== undefined) {
    out.parentSessionId = parentSessionId;
  } else if (isNonEmptyString(raw.parentSessionId)) {
    out.parentSessionId = raw.parentSessionId;
  }

  return out;
}

/**
 * 仅对精确 POST /api/sessions/sub-conversation 路由到已有长超时客户端（invokeApi），
 * 其余请求（列表、meta、普通 fork）全部走普通 api，不另建新客户端。
 *
 * @param {{ api: (pathname: string, init?: object) => Promise<any>, invokeApi: (pathname: string, init?: object) => Promise<any> }} clients
 */
export function routeSessionBranchesApi({ api, invokeApi }) {
  if (typeof api !== 'function' || typeof invokeApi !== 'function') {
    throw new TypeError('routeSessionBranchesApi requires { api, invokeApi }');
  }
  return (pathname, init) => {
    const method = String(init?.method || 'GET').toUpperCase();
    if (method === 'POST' && pathname === CREATE_SUB_CONVERSATION_PATH) {
      return invokeApi(pathname, init);
    }
    return api(pathname, init);
  };
}

function isUncertainWriteError(err) {
  if (!err || typeof err !== 'object') return false;
  const status = Number(err.status);
  if (status === 502 || status === 504) return true;
  if (err.name === 'AbortError' || err.name === 'TypeError') return true;
  const code = String(err.code || '').toLowerCase();
  if (code === 'timeout' || code === 'network' || code === 'aborted' || code === 'offline') return true;
  const msg = String(err.message || '').toLowerCase();
  return /timed?\s*out|timeout|aborted|network|failed to fetch|load failed/.test(msg);
}

/**
 * 按契约 2.6 分类错误文案（区分写操作与读操作）。
 * @param {any} err
 * @param {{ isWrite?: boolean, actionLabel?: string }} [opts]
 */
function classifyError(err, { isWrite = false, actionLabel = '操作' } = {}) {
  const status = Number(err?.status);
  const bodyCode = String(err?.body?.code || err?.body?.error || err?.code || '').toLowerCase();
  const bodyMsg = String(err?.body?.message || err?.body?.error || '').trim();
  const rawMsg = String(err?.message || '').trim();

  if (isWrite && isUncertainWriteError(err)) {
    return '创建结果未确认，请先刷新列表核对';
  }
  if (status === 401 || status === 403) {
    return '当前登录或权限已失效，请重新登录后再试';
  }
  if (status === 400) {
    if (isWrite) return '历史节点已变化或不可用，请重新打开会话后再试';
    return bodyMsg || '请求参数无效，无法加载子对话';
  }
  if (status === 404) {
    const combined = `${bodyCode} ${bodyMsg} ${rawMsg}`.toLowerCase();
    if (/manifest/.test(combined)) return '找不到会话关系记录，请刷新后再试';
    if (/session/.test(combined)) return '找不到对应会话，可能已被移除或归档';
    return '未找到对应接口或资源，请确认网关与宿主状态';
  }
  if (status === 409) {
    return '会话当前繁忙或状态已变化，请稍后再试';
  }
  if (status === 503 && /unavailable|unsupported|disabled|not_supported/.test(`${bodyCode} ${bodyMsg}`.toLowerCase())) {
    return '当前宿主暂不支持该操作，不影响普通聊天';
  }
  if (!isWrite && isUncertainWriteError(err)) {
    return '网络超时或连接中断，请点击刷新重试';
  }
  if (bodyMsg) return `${actionLabel}失败：${bodyMsg}`;
  if (rawMsg) return `${actionLabel}失败：${rawMsg}`;
  return `${actionLabel}失败，请稍后重试`;
}

/**
 * 创建子对话与会话分叉控制器。
 *
 * @param {object} [options]
 * @param {(pathname: string, init?: object) => Promise<any>} [options.api]
 * @param {Document|any} [options.document]
 * @param {HTMLElement|Element|any} [options.mount]
 * @param {() => { principal?: any, session?: any, sessions?: Array<any>, navigationEpoch?: number }} [options.getContext]
 * @param {(session: any) => Promise<unknown>} [options.openSession]
 * @param {(namespace: 'home'|'code') => Promise<unknown>} [options.refreshSessions]
 * @param {(msg: string, opts?: { level?: 'info'|'error' }) => any} [options.flash]
 * @param {(cbs: any) => any} [options.createView] 测试可注入视图替身
 */
export function createSessionBranches(options = {}) {
  const {
    api,
    document: doc,
    mount,
    getContext,
    openSession,
    refreshSessions = async () => {},
    flash = () => {},
    createView = null,
  } = options || {};
  if (typeof api !== 'function') throw new TypeError('createSessionBranches requires { api }');
  if (typeof getContext !== 'function') throw new TypeError('createSessionBranches requires { getContext }');
  if (typeof openSession !== 'function') throw new TypeError('createSessionBranches requires { openSession }');

  let disposed = false;
  let panelOpen = false;
  /** @type {'list'|'create'|null} */
  let panelMode = null;
  let listReqSeq = 0;
  let parentNavSeq = 0;

  /** @type {any} */
  let activeSessionRef = null;
  /** @type {any} */
  let activeTopic = null;
  /** @type {any} */
  let pendingCreateDraft = null;
  /** 本功能内唯一在途写标记（按身份隔离，避免前身份挂起锁死新身份） @type {{ principal: any } | null} */
  let activeWrite = null;
  /** 原身份内保留的最后一个已确认创建结果 @type {{ principal: any, kind: 'subchat'|'fork', session: any } | null} */
  let lastCreated = null;
  /** 当前身份内见过的完整主题主会话行，仅用于「返回主会话」免多余刷新 @type {{ principal: any, map: Map<string, any> }} */
  let topicRowCache = { principal: null, map: new Map() };

  function readContext() {
    const c = getContext();
    return c && typeof c === 'object' ? c : {};
  }

  function currentPrincipal() {
    return readContext().principal ?? null;
  }

  function ensurePrincipalCache(principal) {
    if (topicRowCache.principal !== principal) {
      topicRowCache = { principal, map: new Map() };
    }
    if (lastCreated && lastCreated.principal !== principal) {
      lastCreated = null;
    }
  }

  function rememberTopicRow(principal, row) {
    if (!row || !isNonEmptyString(row.sessionId) || !pathOf(row)) return;
    ensurePrincipalCache(principal);
    topicRowCache.map.set(row.sessionId, snapshotSessionRef(row));
  }

  function validCreatedFor(principal) {
    ensurePrincipalCache(principal);
    if (!lastCreated || lastCreated.principal !== principal) return null;
    return {
      session: lastCreated.session,
      label: lastCreated.kind === 'fork' ? '上次已创建分支会话' : '上次已创建子对话',
    };
  }

  function findRowInSessions(list, sessionId) {
    if (!Array.isArray(list) || !isNonEmptyString(sessionId)) return null;
    return list.find((s) => s && s.sessionId === sessionId && Boolean(pathOf(s))) || null;
  }

  function resolveKnownTopicRow(principal, topicId, fallbackRow) {
    ensurePrincipalCache(principal);
    if (fallbackRow && fallbackRow.sessionId === topicId && pathOf(fallbackRow)) {
      return fallbackRow;
    }
    const remembered = topicRowCache.map.get(topicId);
    if (remembered && pathOf(remembered)) return remembered;
    const fromList = findRowInSessions(readContext().sessions, topicId);
    if (fromList) return fromList;
    return null;
  }

  const viewFactory = typeof createView === 'function'
    ? createView
    : (cbs) => createSessionBranchesView({ document: doc, mount, ...cbs });

  const view = viewFactory({
    onRefresh: () => {
      if (activeSessionRef) void loadList(activeSessionRef);
    },
    onOpenSession: (row) => {
      void handleOpenRow(row);
    },
    onOpenParent: () => {
      void handleOpenParent();
    },
    onSubmit: (payload) => {
      void handleSubmitCreate(payload);
    },
    onClose: () => {
      panelOpen = false;
      panelMode = null;
      listReqSeq += 1;
      parentNavSeq += 1;
      pendingCreateDraft = null;
    },
  });

  function closePanel() {
    panelOpen = false;
    panelMode = null;
    listReqSeq += 1;
    parentNavSeq += 1;
    pendingCreateDraft = null;
    view.close();
  }

  async function loadList(targetSession) {
    if (disposed) return;
    const ctx = readContext();
    const principalAtStart = ctx.principal ?? null;
    ensurePrincipalCache(principalAtStart);

    const ref = snapshotSessionRef(targetSession || ctx.session);
    const seq = ++listReqSeq;
    parentNavSeq += 1;
    panelOpen = true;
    panelMode = 'list';
    activeSessionRef = ref;

    const isStale = () => disposed
      || !panelOpen
      || panelMode !== 'list'
      || seq !== listReqSeq
      || currentPrincipal() !== principalAtStart;

    if (!ref || !isNonEmptyString(ref.sessionId)) {
      activeTopic = null;
      view.showList({
        topic: null,
        children: [],
        currentSessionId: null,
        loading: false,
        error: '当前会话缺少稳定标识，无法加载子对话',
        createdSession: validCreatedFor(principalAtStart),
      });
      return;
    }

    // 已知 root 且有完整路径时记录主题行，方便进入子对话后一键返回主会话。
    if (ref.relation === 'root' && pathOf(ref)) {
      rememberTopicRow(principalAtStart, ref);
    }

    const initialTopicId = ref.relation === 'subchat' && isNonEmptyString(ref.parentSessionId)
      ? ref.parentSessionId
      : ref.sessionId;
    const initialTopic = resolveKnownTopicRow(principalAtStart, initialTopicId, ref) || {
      sessionId: initialTopicId,
      title: initialTopicId === ref.sessionId ? (ref.title || '当前主题') : '主题主会话',
      namespace: ref.namespace || 'home',
    };
    activeTopic = initialTopic;

    view.showList({
      topic: initialTopic,
      children: [],
      currentSessionId: ref.sessionId,
      loading: true,
      error: '',
      createdSession: validCreatedFor(principalAtStart),
    });

    try {
      let topicId = '';
      if (ref.relation === 'subchat' && isNonEmptyString(ref.parentSessionId)) {
        topicId = ref.parentSessionId;
      } else if (ref.relation === 'root') {
        topicId = ref.sessionId;
      } else {
        // 元数据缺失视为未知，不默认判为 root；只查一次 meta。
        const metaRes = await api(`${SUB_CONVERSATIONS_PATH}?sessionId=${encodeURIComponent(ref.sessionId)}`);
        if (isStale()) return;
        const meta = metaRes && typeof metaRes === 'object' && metaRes.meta && typeof metaRes.meta === 'object'
          ? metaRes.meta
          : metaRes;
        if (meta?.relation === 'subchat' && isNonEmptyString(meta?.parentSessionId)) {
          topicId = meta.parentSessionId.trim();
        } else {
          topicId = ref.sessionId;
          if (pathOf(ref)) rememberTopicRow(principalAtStart, { ...ref, relation: 'root' });
        }
      }

      const listRes = await api(`${SUB_CONVERSATIONS_PATH}?parentSessionId=${encodeURIComponent(topicId)}`);
      if (isStale()) return;

      const rawChildren = Array.isArray(listRes?.subConversations)
        ? listRes.subConversations
        : (Array.isArray(listRes) ? listRes : []);
      // 按响应中的 modified 降序排列，不逐条补拉历史或统计。
      const children = [...rawChildren].sort((a, b) => sessionTime(b) - sessionTime(a));

      const resolvedTopic = resolveKnownTopicRow(principalAtStart, topicId, ref) || {
        sessionId: topicId,
        title: topicId === ref.sessionId ? (ref.title || '当前主题') : '主题主会话',
        namespace: ref.namespace || 'home',
      };
      activeTopic = resolvedTopic;

      view.showList({
        topic: resolvedTopic,
        children,
        currentSessionId: ref.sessionId,
        loading: false,
        error: '',
        createdSession: validCreatedFor(principalAtStart),
      });
    } catch (err) {
      if (isStale()) return;
      view.showList({
        topic: activeTopic,
        children: [],
        currentSessionId: ref.sessionId,
        loading: false,
        error: classifyError(err, { isWrite: false, actionLabel: '加载子对话' }),
        createdSession: validCreatedFor(principalAtStart),
      });
    }
  }

  async function openList(session) {
    await loadList(session);
  }

  async function handleOpenRow(row) {
    if (disposed || !row) return;
    const principalAtStart = currentPrincipal();
    const fallbackNs = validNamespace(activeTopic?.namespace)
      || validNamespace(activeSessionRef?.namespace)
      || 'home';
    const openable = buildOpenableSession(row, { fallbackNamespace: fallbackNs });
    if (!openable) {
      flash('该会话缺少可打开的位置信息');
      return;
    }
    closePanel();
    try {
      await openSession(openable);
    } catch (err) {
      if (!disposed && currentPrincipal() === principalAtStart) {
        flash(`打开会话失败：${err?.message || String(err)}`);
      }
    }
  }

  async function handleOpenParent() {
    if (disposed || !panelOpen || panelMode !== 'list' || !activeTopic || !isNonEmptyString(activeTopic.sessionId)) return;
    const ctxAtStart = readContext();
    const principalAtStart = ctxAtStart.principal ?? null;
    const epochAtStart = ctxAtStart.navigationEpoch;
    const myListSeq = listReqSeq;
    const myParentSeq = ++parentNavSeq;
    const topicAtStart = activeTopic;
    const sessionRefAtStart = activeSessionRef;
    const topicId = topicAtStart.sessionId;

    const isStaleParentNav = () => disposed
      || !panelOpen
      || panelMode !== 'list'
      || myListSeq !== listReqSeq
      || myParentSeq !== parentNavSeq
      || currentPrincipal() !== principalAtStart
      || readContext().navigationEpoch !== epochAtStart;

    // 1. 优先使用本次入口保留的完整主题行，或已有会话列表中的同 ID 行
    let realRow = resolveKnownTopicRow(principalAtStart, topicId, null);

    // 2. 缺失时只在用户点击「返回主会话」后刷新一次对应 namespace 列表
    if (!realRow) {
      const ns = validNamespace(topicAtStart.namespace)
        || validNamespace(sessionRefAtStart?.namespace)
        || 'home';
      try {
        const refreshed = /** @type {any} */ (await refreshSessions(ns));
        if (isStaleParentNav()) return;
        const fromResult = Array.isArray(refreshed)
          ? findRowInSessions(refreshed, topicId)
          : (Array.isArray(refreshed?.sessions) ? findRowInSessions(refreshed.sessions, topicId) : null);
        realRow = fromResult || resolveKnownTopicRow(principalAtStart, topicId, null);
      } catch {
        if (isStaleParentNav()) return;
      }
    }

    if (isStaleParentNav()) return;

    // 3. 仍找不到时不拼路径、不伪造行，仅提示
    if (!realRow || !pathOf(realRow)) {
      const msg = '暂时找不到可打开的主会话，请刷新后再试';
      if (panelOpen && panelMode === 'list') view.showError(msg);
      flash(msg);
      return;
    }

    const openable = buildOpenableSession(realRow, {
      fallbackNamespace: validNamespace(realRow.namespace) || validNamespace(sessionRefAtStart?.namespace) || 'home',
      relation: realRow.relation || 'root',
      parentSessionId: null,
    });
    closePanel();
    try {
      await openSession(openable);
    } catch (err) {
      if (!disposed && currentPrincipal() === principalAtStart) {
        flash(`打开主会话失败：${err?.message || String(err)}`);
      }
    }
  }

  function hasPendingWrite(principal) {
    return Boolean(activeWrite && activeWrite.principal === principal);
  }

  function openCreate(messageContext) {
    if (disposed) return;
    const ctx = readContext();
    const principal = ctx.principal ?? null;
    ensurePrincipalCache(principal);

    if (hasPendingWrite(principal)) {
      flash('已有创建请求正在进行，请稍候', { level: 'info' });
      return;
    }

    const session = snapshotSessionRef(messageContext?.session);
    const target = cloneTarget(messageContext?.target);
    const sourceRole = messageContext?.sourceRole === 'assistant' ? 'assistant' : (messageContext?.sourceRole === 'user' ? 'user' : null);
    const ns = validNamespace(session?.namespace);

    if (!session || !isNonEmptyString(session.sessionId) || !ns || !target || !sourceRole) {
      flash('当前消息缺少可靠身份，无法创建子对话');
      return;
    }

    const quotedText = truncateText(String(messageContext?.quotedText || '').trim(), MAX_QUOTE_LEN);
    pendingCreateDraft = Object.freeze({
      session,
      target,
      sourceRole,
      quotedText,
      namespace: ns,
      principal,
      navigationEpoch: ctx.navigationEpoch,
    });

    listReqSeq += 1;
    parentNavSeq += 1;
    panelOpen = true;
    panelMode = 'create';
    view.showCreate({
      title: DEFAULT_TITLE,
      quotedText,
      sourceRole,
    });
  }

  /** @param {{ title?: string, quotedText?: string }} [payload] */
  async function handleSubmitCreate(payload = {}) {
    const { title, quotedText } = payload || {};
    if (disposed) return;
    const draft = pendingCreateDraft;
    const ctxAtSubmit = readContext();
    const startPrincipal = ctxAtSubmit.principal ?? null;
    if (!draft || draft.principal !== startPrincipal) {
      closePanel();
      return;
    }
    if (hasPendingWrite(startPrincipal)) return;

    const trimmedTitle = truncateText(String(title || '').trim(), MAX_TITLE_LEN);
    if (!trimmedTitle) {
      view.showError('请输入子对话标题');
      return;
    }
    const finalQuote = truncateText(String(quotedText ?? draft.quotedText ?? '').trim(), MAX_QUOTE_LEN);
    const startEpoch = ctxAtSubmit.navigationEpoch;

    const writeToken = { principal: startPrincipal };
    activeWrite = writeToken;
    view.setSubmitting(true);

    const body = {
      sessionId: draft.session.sessionId,
      target: draft.target,
      title: trimmedTitle,
      quotedText: finalQuote,
      sourceRole: draft.sourceRole,
    };

    let res;
    try {
      res = await api(CREATE_SUB_CONVERSATION_PATH, {
        method: 'POST',
        body: JSON.stringify(body),
      });
    } catch (err) {
      if (activeWrite === writeToken) activeWrite = null;
      if (disposed || currentPrincipal() !== startPrincipal) return;
      const msg = classifyError(err, { isWrite: true, actionLabel: '创建子对话' });
      if (panelOpen && panelMode === 'create') {
        view.setSubmitting(false);
        view.showError(msg);
      } else {
        flash(msg);
      }
      return;
    }

    if (activeWrite === writeToken) activeWrite = null;
    // 写入成功但身份已切换：静默丢弃并清残留，绝不向新身份展示旧结果或抢导航。
    if (disposed || currentPrincipal() !== startPrincipal) {
      lastCreated = null;
      topicRowCache = { principal: null, map: new Map() };
      return;
    }

    const hostParentId = isNonEmptyString(res?.parentSessionId)
      ? res.parentSessionId.trim()
      : (draft.session.relation === 'subchat' && isNonEmptyString(draft.session.parentSessionId)
        ? draft.session.parentSessionId
        : draft.session.sessionId);

    if (pathOf(draft.session) && draft.session.sessionId === hostParentId) {
      rememberTopicRow(startPrincipal, { ...draft.session, relation: 'root' });
    }

    const createdSession = buildOpenableSession(
      {
        ...res,
        title: isNonEmptyString(res?.title) ? res.title : trimmedTitle,
      },
      {
        fallbackNamespace: draft.namespace,
        relation: isNonEmptyString(res?.relation) ? res.relation : 'subchat',
        parentSessionId: hostParentId,
      },
    );

    if (!createdSession) {
      const msg = '子对话已创建，但返回缺少可打开的会话定位，请刷新子对话列表查看';
      if (panelOpen && panelMode === 'create') {
        view.setSubmitting(false);
        view.showError(msg);
      } else {
        flash(msg, { level: 'info' });
      }
      return;
    }

    lastCreated = {
      principal: startPrincipal,
      kind: 'subchat',
      session: createdSession,
    };

    const compactionFailed = res?.contextCompaction === 'failed';
    if (compactionFailed) {
      flash('子对话已创建，上下文整理失败', { level: 'info' });
    }

    if (panelOpen && panelMode === 'create') {
      closePanel();
    }

    // 仅导航代次变化（用户已切去别的会话或列表）：不抢导航，但同身份保留重新打开入口。
    if (readContext().navigationEpoch !== startEpoch) {
      if (!compactionFailed) {
        flash('子对话已创建，可稍后在子对话面板打开', { level: 'info' });
      }
      return;
    }

    // 写入结果与打开结果严格隔离：conv.openSession() 内部消化历史错误时 Promise 仍会兑现，
    // 因此不凭 Promise 兑现清掉 lastCreated，保留到下次确认创建覆盖、reset/dispose 或切换身份。
    try {
      await openSession(createdSession);
    } catch {
      if (!disposed && currentPrincipal() === startPrincipal) {
        flash('子对话已创建，打开失败，可在子对话面板重新打开');
      }
    }
  }

  async function fork(messageContext) {
    if (disposed) return;
    const ctx = readContext();
    const startPrincipal = ctx.principal ?? null;
    ensurePrincipalCache(startPrincipal);

    if (hasPendingWrite(startPrincipal)) {
      flash('已有创建请求正在进行，请稍候', { level: 'info' });
      return;
    }

    const sourceSession = snapshotSessionRef(messageContext?.session);
    const target = cloneTarget(messageContext?.target);
    const sourceNamespace = validNamespace(sourceSession?.namespace);
    if (!sourceSession || !isNonEmptyString(sourceSession.sessionId) || !sourceNamespace || !target) {
      flash('当前消息缺少可靠身份，无法分支为新会话');
      return;
    }

    const startEpoch = ctx.navigationEpoch;
    const writeToken = { principal: startPrincipal };
    activeWrite = writeToken;

    const body = {
      sessionId: sourceSession.sessionId,
      target,
    };

    let res;
    try {
      res = await api(FORK_SESSION_PATH, {
        method: 'POST',
        body: JSON.stringify(body),
      });
    } catch (err) {
      if (activeWrite === writeToken) activeWrite = null;
      if (disposed || currentPrincipal() !== startPrincipal) return;
      flash(classifyError(err, { isWrite: true, actionLabel: '分支会话' }));
      return;
    }

    if (activeWrite === writeToken) activeWrite = null;
    if (disposed || currentPrincipal() !== startPrincipal) {
      lastCreated = null;
      topicRowCache = { principal: null, map: new Map() };
      return;
    }

    // 普通 fork 路由不保证返回 namespace：缺省继承请求开始时源会话的 home/code 快照；
    // 且普通 fork 产物始终为独立 root，不继承源 subchat 关系。
    const forkedSession = buildOpenableSession(res, {
      fallbackNamespace: sourceNamespace,
      relation: 'root',
      parentSessionId: null,
    });

    if (!forkedSession) {
      flash('分支会话已创建，但返回缺少可打开的会话定位，请刷新会话列表查看', { level: 'info' });
      return;
    }

    lastCreated = {
      principal: startPrincipal,
      kind: 'fork',
      session: forkedSession,
    };

    const triggerBestEffortRefresh = () => {
      if (disposed || currentPrincipal() !== startPrincipal) return;
      // 列表刷新失败绝不能覆写或误报已确认的创建成功。
      try {
        Promise.resolve(refreshSessions(forkedSession.namespace)).catch(() => {});
      } catch {
        // 同步异常同样隔离
      }
    };

    if (readContext().navigationEpoch !== startEpoch) {
      flash('分支会话已创建，可稍后打开', { level: 'info' });
      triggerBestEffortRefresh();
      return;
    }

    try {
      await openSession(forkedSession);
    } catch {
      if (!disposed && currentPrincipal() === startPrincipal) {
        flash('分支会话已创建，打开失败，可在子对话面板重新打开');
      }
      triggerBestEffortRefresh();
      return;
    }

    triggerBestEffortRefresh();
  }

  function back() {
    return view.back();
  }

  function reset() {
    listReqSeq += 1;
    parentNavSeq += 1;
    activeSessionRef = null;
    activeTopic = null;
    pendingCreateDraft = null;
    activeWrite = null;
    lastCreated = null;
    topicRowCache = { principal: null, map: new Map() };
    panelOpen = false;
    panelMode = null;
    view.close();
  }

  function dispose() {
    disposed = true;
    reset();
    view.dispose();
  }

  return {
    openList,
    openCreate,
    fork,
    back,
    reset,
    dispose,
  };
}
