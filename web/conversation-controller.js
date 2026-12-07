/* web/conversation-controller.js — 会话的进出
 *
 * 管「进入一个会话 / 新建会话 / 重载历史 / 退回列表 / 退出登录后收尾」这一圈。
 * 导航代次（navEpoch）是这里唯一的所有者：所有异步流程（新建、首页发送）在 await
 * 之后都得来问一句「代次还是我出发时那个吗」。
 *
 * 几个容易重犯的坑，注释留在对应位置：
 *  - 新建会话的两个入口共用一把锁，两个按钮一起禁用；
 *  - 会话切换必须立刻清屏，原会话重载必须等数据到了再替换；
 *  - 历史请求慢、用户已经切走时，收尾不能再 connectWS，否则会掐断新会话的连接。
 */

import { createHistoryPager } from './history-pager.js';
import { createHistoryPaginationView } from './history-pagination-view.js';
import { createScrollMemory } from './scroll-memory.js';
import { sessionTitle } from './session-list-view.js';
// mood 块是渲染标记，不属于「回复正文」：对账比较正文前要先剥掉（纯函数，不碰 DOM）。
import { splitMoodBlock } from './protocol.js';
import { splitUserContent } from './attach.js';

/** 解析已知的整数消息数；缺失或非法时返回 null（与明确的 0 区分开）。 */
function knownMessageCountOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

/** 读取会话对象自身携带的明确消息数（缺省返回 null）。 */
function directMessageCount(session) {
  if (!session || typeof session !== 'object') return null;
  for (const raw of [session.messageCount, session.listStatus?.messageCount, session.status?.messageCount]) {
    const count = knownMessageCountOf(raw);
    if (count !== null) return count;
  }
  return null;
}

function sessionPathKey(session) {
  if (!session || typeof session !== 'object') return '';
  if (typeof session.path === 'string' && session.path) return session.path;
  if (typeof session.sessionPath === 'string' && session.sessionPath) return session.sessionPath;
  return '';
}

/** 两个会话引用是否指代同一会话（path / sessionId 任一匹配，且互不冲突）。 */
function sessionsMatch(a, b) {
  if (!a || !b) return false;
  const aId = typeof a.sessionId === 'string' ? a.sessionId : '';
  const bId = typeof b.sessionId === 'string' ? b.sessionId : '';
  if (aId && bId) return aId === bId;
  const aPath = sessionPathKey(a);
  const bPath = sessionPathKey(b);
  return Boolean(aPath && bPath && aPath === bPath);
}

function sessionHasActiveStream(session) {
  return Boolean(
    session?.listStatus?.isStreaming
    || session?.listStatus?.hasActiveBackgroundWork
    || session?.status?.isStreaming
    || session?.isStreaming,
  );
}

/**
 * 是否是「已知为 0 条消息」的新/空会话：只在有确定依据时才跳过 #chatSkeleton，
 * 对消息数未知的普通会话保持原有骨架遮罩（不误伤慢网络加载与失败重试）。
 */
function isKnownEmptySession(session, sessions) {
  if (!session || sessionHasActiveStream(session)) return false;
  if (session.isNew === true) return true;
  const direct = directMessageCount(session);
  if (direct !== null) return direct === 0;
  const list = Array.isArray(sessions) ? sessions : [];
  const cached = list.find((row) => sessionsMatch(row, session)) || null;
  if (!cached || sessionHasActiveStream(cached)) return false;
  return directMessageCount(cached) === 0;
}

/* 下面的 typedef 是注入的「袋子」的契约，按本文件实际读写的字段收：
 * 以前一律写成 @param {object}，读 state.session / renderer.beginHistoryPage 时 tsc 只能说
 * 「object 上没有这个属性」。
 */

/**
 * 会话控制读写的应用级状态（app.js 的 S）。
 *
 * session 的形状就是 openSession 里写进去的那一份；额外字段（memoryOn / currentAgent /
 * agentName / principal）都在 S 的字面量或登录后补上。
 *
 * @typedef {object} ConvState
 * @property {{path?: string, sessionId?: string|null, title?: string, folder?: string|null,
 *   agentName?: string|null, agentId?: string|null, namespace?: 'home'|'code', cwd?: string,
 *   workspaceMountId?: string, workspaceLabel?: string, memoryEnabled?: boolean,
 *   relation?: string|null, parentSessionId?: string|null, subConversationCount?: number}|null} session 当前会话；回列表时置 null
 * @property {object} [principal] 登录身份（只做引用比较，不读字段，所以收成 object 而不是 any）
 * @property {{id?: string, name?: string}|null} [currentAgent] 当前 agent（新建会话时带上）
 * @property {string} [agentName] 全局 agent 名
 * @property {Array<any>} [sessions] 会话列表快照（用来识别已知 0 消息会话）
 * @property {boolean|null} [memoryOn] 记忆开关；null = 未知（不写副标题）
 * @property {boolean} busy 是否在生成（决定能不能整页替换历史）
 */

/**
 * chat-renderer 实例里会话控制用到的那几个方法。
 * @typedef {object} ConvRenderer
 * @property {(options?: {preserveLiveTurn?: boolean}) => void} beginHistoryPage 一页历史的开始边界
 * @property {(options?: {preserveLiveTurn?: boolean}) => boolean} endHistoryPage 一页历史的结束边界
 * @property {(entry: any, options?: {sessionFiles?: Array}) => boolean} renderEntry 画一条历史
 * @property {() => void} resetTurnState
 * @property {() => void} clearStats
 * @property {() => string} currentStreamingRaw 屏上这一轮已上屏的正文
 * @property {() => number} [liveMutationSeq] 实时交互变更序号（用于静默同步判重）
 * @property {() => ({ text: string, prevUserText: string, prevUserSkills?: string[], hasCard: boolean, fileCount: number, imageCount: number, subagentCount: number, at: number } | null)} [lastFinishedTurnSnapshot]
 * @property {() => void} [clearFinishedTurnSnapshot]
 * @property {(text: string, isError?: boolean) => void} appendSystem
 * @property {(text?: string) => any} [showEmptyHint] 显示空会话提示
 * @property {(options?: {preserveEmptyExpected?: boolean}) => void} [clearEmptyHint] 清除空会话提示
 * @property {(text: string, images?: Array<any>, files?: Array<any>, ts?: number, references?: Array<any>, skills?: Array<string>) => any} appendUser 画一条用户消息
 * @property {(force?: boolean) => void} scrollToBottom
 * @property {() => boolean} [isPinned]
 * @property {() => any} [armInitialBottomSettle] 开启首屏异步卡片撑高补滚窗口
 * @property {() => any} [disarmInitialBottomSettle] 取消首屏异步卡片撑高补滚窗口
 */

/**
 * composer-controller 实例里会话控制用到的那几个方法。
 * @typedef {object} ConvComposer
 * @property {() => void} clearAttach
 * @property {(busy: boolean) => void} setBusy
 */

/**
 * websocket-client 实例里会话控制用到的那几个方法。
 * @typedef {object} ConvSockets
 * @property {() => void} connect
 * @property {() => void} drop
 */

/**
 * 流式游标（web/stream-state.js 的实例）。切会话 / 回列表时要重置。
 * @typedef {object} ConvStreamState
 * @property {() => void} reset
 */

/**
 * 阅读位置记忆（web/scroll-memory.js 的实例）。
 * @typedef {object} ConvScrollMemory
 * @property {(key: string, position: {scrollTop: number, scrollHeight: number, clientHeight: number}) => any} remember
 * @property {(key: string) => {scrollTop: number, atBottom: boolean, ts: number}|null} recall
 * @property {() => void} flush
 * @property {() => void} clearAll
 */

/**
 * @param {object} [options]
 * @param {ConvState} [options.state] 共享状态对象（app.js 的 S）
 * @param {Document} [options.document]
 * @param {(id: string) => HTMLElement|null} [options.getElement]
 * @param {(pathname: string, init?: object) => Promise<any>} [options.api] 带鉴权的请求函数
 * @param {ConvRenderer} [options.renderer] chat-renderer 实例
 * @param {ConvComposer} [options.composer] composer-controller 实例
 * @param {ConvSockets} [options.sockets] websocket-client 实例
 * @param {ConvStreamState} [options.streamState] 流式游标
 * @param {{clear: () => void}|null} [options.cardController] 卡片控制器（只用到整页清空）
 * @param {ReturnType<typeof import('./action-confirmation.js').createActionConfirmation> | null} [options.actionConfirmation] 工具权限确认弹层（web/action-confirmation.js 的实例）。
 *   它自己的工厂把返回类型声明成 object，从调用方这一侧无法把 cancelAll / isOpen 收紧；
 *   要收紧得改 action-confirmation.js，不在本次范围。下面每处调用都先用 typeof 问一句。
 * @param {{close: () => void, back: () => boolean}|null} [options.workspaceView] 工作区面板（层级由它自己管）
 * @param {() => boolean} [options.closeFilePreview]
 * @param {(view: string) => void} [options.show] 视图切换
 * @param {(ns?: string) => Promise<void>} [options.loadSessions]
 * @param {(msg: string) => void} [options.flash]
 * @param {(s: object) => string} [options.sessionFolder]
 * @param {() => void} [options.closeDrawer] 打开/新建会话前把抽屉收起来
 * @param {(session: object) => void} [options.onSessionOpened] 会话已同步就位（历史还没到）时通知，
 *   给模型 chip 这类「一看会话就要刷新」的东西用
 * @param {() => void} [options.onTranscriptCleared] 消息区被整页清空时通知（切会话/重载），
 *   给子代理卡这类自己持有节点引用的视图做重置用
 * @param {((session: object|null) => void)|null} [options.onTailPageRendered] 尾页历史落地渲染完之后通知，
 *   用来在历史替换完成后按当前会话补拉进行中的子代理活动快照
 * @param {(() => ({text?: string, at: number, images?: Array<any>, files?: Array<any>, skills?: Array<string>}|null))|null} [options.pendingLocalSend]
 *   本端最近一次发出的消息；整页替换后拿它兜底（见 keepLocalSendVisible）
 * @param {number} [options.localSendVisibleMs=120000] 兜底窗口：发送后这么久内，页里没有那条就补回屏上
 * @param {ConvScrollMemory|null} [options.scrollMemory] 阅读位置记忆实例（测试注入；缺省自建）
 * @param {{getItem: Function, setItem: Function, removeItem: Function}|null} [options.scrollStorage]
 *   自建记忆用的 storage（缺省 localStorage）
 * @param {number} [options.scrollMemoryMaxEntries=50] 记忆最多保留多少个会话
 */
export function createConversationController({
  state,
  document,
  getElement,
  api,
  renderer,
  composer,
  sockets,
  streamState,
  cardController = null,
  actionConfirmation = null,
  workspaceView = null,
  closeFilePreview,
  show,
  loadSessions,
  flash,
  sessionFolder,
  closeDrawer,
  onSessionOpened = () => {},
  onTranscriptCleared = null,
  onTailPageRendered = null,
  /** 本端最近一次发出的消息 `{ text, at, images?, files? }`；整页替换后拿它兜底（见 keepLocalSendVisible）。 */
  pendingLocalSend = null,
  /** 兜底窗口：发送后这么久内，页面里没有那条就补回屏上。 */
  localSendVisibleMs = 120000,
  scrollMemory: injectedScrollMemory = null,
  scrollStorage,
  scrollMemoryMaxEntries = 50,
} = {}) {
  if (!state) throw new TypeError('createConversationController requires { state }');

  /* ------------------------------------------------------------------ */
  /* 副标题里的上下文占用                                                */
  /* ------------------------------------------------------------------ */

  /*
   * 上下文占用（%）是副标题的一部分，副标题是这里的函数，所以数字也归这里。
   * event-router 只负责把 context_usage 转达过来（注入 setContextPercent），不再往 S 上写。
   */
  let ctxPct = null;

  /**
   * 记下服务端报的上下文占比。非有限数（null / NaN / 字符串）就是「未知」，存 null；
   * 四舍五入只在这里做一次，副标题直接拿来拼。
   * @param {number|null} pct
   */
  function setContextPercent(pct) {
    ctxPct = Number.isFinite(pct) ? Math.round(pct) : null;
  }

  /** 当前上下文占用（%）；未知为 null。给兼容访问器与用例看。 */
  function contextPercent() {
    return ctxPct;
  }

  /* ------------------------------------------------------------------ */
  /* 阅读位置记忆（E2）                                                */
  /* ------------------------------------------------------------------ */

  function defaultScrollStorage() {
    try {
      const storage = globalThis.localStorage;
      if (storage && typeof storage.getItem === 'function') return storage;
    } catch (err) {
      // 隐私模式 / 无来源的 iframe 读 localStorage 会直接抛：退化成仅内存。
    }
    return null;
  }

  const scrollMemory = injectedScrollMemory || createScrollMemory({
    storage: scrollStorage === undefined ? defaultScrollStorage() : scrollStorage,
    maxEntries: scrollMemoryMaxEntries,
  });

  /** 阅读位置用会话文件路径做键（列表里的 path 稳定；sessionId 可能为空）。 */
  function scrollKeyOf(session) {
    if (!session) return null;
    if (typeof session.path === 'string' && session.path.trim()) return session.path;
    if (typeof session.sessionId === 'string' && session.sessionId.trim()) return `id:${session.sessionId}`;
    return null;
  }

  function readTranscriptScroll() {
    const box = getElement('transcript');
    if (!box) return null;
    return {
      scrollTop: Number(box.scrollTop) || 0,
      scrollHeight: Number(box.scrollHeight) || 0,
      clientHeight: Number(box.clientHeight) || 0,
    };
  }

  /**
   * 把当前会话读到哪儿记下来。flush=true 用于离开/切走：不等节流窗口。
   * 屏上还没有任何历史（骨架屏 / 首屏失败）时不写：那时的 scrollTop=0 是清屏的结果，
   * 写进去会把用户上次真正的位置覆盖掉。
   */
  function rememberCurrentScroll({ flush = false } = {}) {
    if (!transcriptRendered) return;
    const key = scrollKeyOf(state.session);
    if (!key) return;
    const position = readTranscriptScroll();
    if (!position) return;
    scrollMemory.remember(key, position);
    if (flush) scrollMemory.flush();
  }

  // 滚动过程中持续更新（内存立即更新，写 storage 由 scroll-memory 自己节流）。
  {
    const box = getElement('transcript');
    if (box && typeof box.addEventListener === 'function') {
      box.addEventListener('scroll', () => rememberCurrentScroll(), { passive: true });
    }
  }

  // 打开会话时待恢复的阅读位置：只在「本次打开的首屏落地」那一次消费。
  let pendingScrollKey = null;

  // 用户导航代次：每次「打开会话 / 回到列表 / 退出登录」都递增。
  // 异步流程（新建会话、首页发送）在 await 之后核对它：代次变了说明用户已经自己导航过，
  // 流程必须放弃后面的「打开并发送」，不能把用户刚选中的会话顶掉。
  let navEpoch = 0;

  let newSessionToken = null;

  /** 新建会话的两个入口共用一把锁：锁着时两边一起禁用。 */
  function setNewSessionPending(pending) {
    for (const id of ['btnNew', 'btnNewChat']) {
      const btn = /** @type {HTMLButtonElement|null} */ (getElement(id));
      if (btn) btn.disabled = Boolean(pending);
    }
  }

  /**
   * 新建会话。
   *
   * @param {string} [namespace] 宿主只认 home/code；其它值在函数里收成 home，所以这里收 string
   * @param {{cwd?: string|null, thinkingLevel?: string|null, memoryEnabled?: boolean|null}} [options] Code 会话的项目目录、思考档位与记忆开关
   *   （由装配层从宿主当前选择读好再传，本模块不知道宿主怎么挑）
   */
  async function newSession(namespace = 'home', { cwd, thinkingLevel, memoryEnabled } = {}) {
    // 宿主只认 home / code（Bnt(body) 读到其它值直接 400），未知值在入口就收敷成 home。
    const ns = namespace === 'code' ? 'code' : 'home';
    // 宿主不会替 Code 会话挑目录（code_repository_required），没目录就不发这个注定失败的请求。
    const folder = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : null;
    if (ns === 'code' && !folder) {
      flash('Code 会话需要一个项目目录：请重新选择目录后再建');
      return;
    }
    // 思考档位是会话级的：新建时不带就落回默认档，所以由装配层读好宿主当前档位再传进来。
    const level = typeof thinkingLevel === 'string' && thinkingLevel.trim() ? thinkingLevel.trim() : null;
    // 单飞：请求在途时再点（侧栏顶部按钮 / 抽屉里的按钮）直接忽略。
    if (newSessionToken) return;
    const owner = state.principal;
    const token = {};
    newSessionToken = token;
    setNewSessionPending(true);
    closeDrawer();
    // 导航代次快照：create 期间用户自己打开了别的会话，就不能再抢回来。
    const epoch = navEpoch;
    try {
      /** @type {{agentId?: string, namespace: 'home'|'code', cwd?: string|null, thinkingLevel?: string|null, memoryEnabled?: boolean}} */
      const body = {
        ...(state.currentAgent?.id ? { agentId: state.currentAgent.id } : {}),
        // 命名空间必须显式传：不传宿主一律建 Chat。
        namespace: ns,
      };
      if (ns === 'code') body.cwd = folder;
      if (level) body.thinkingLevel = level;
      // 宿主规则：Code 对话不承担长期记忆，新建 Code 会话不传 memoryEnabled。
      if (ns !== 'code' && typeof memoryEnabled === 'boolean') body.memoryEnabled = memoryEnabled;
      const created = await api('/api/sessions/new', { method: 'POST', body: JSON.stringify(body) });
      // 身份已换：create 已经发生，但后续开旧会话/刷列表必须丢掉。
      if (state.principal !== owner || newSessionToken !== token) return;
      await loadSessions(ns);
      if (state.principal !== owner || newSessionToken !== token) return;
      // 用户已经在 create 期间自己导航（选了一个会话/退回列表）：不要拿新建的顶掉他。
      if (navEpoch !== epoch) return;
      // 记忆是会话级、建完就定：Code 固定不启用；Chat 以响应布尔优先，
      // 响应没这个字段就回退到本次请求的布尔值；false 不能被 || 之类吞成默认值。
      const createdMemory = ns === 'code'
        ? false
        : (typeof created?.memoryEnabled === 'boolean'
          ? created.memoryEnabled
          : (typeof memoryEnabled === 'boolean' ? memoryEnabled : null));
      await openSession({
        path: created?.path,
        sessionId: created?.sessionId,
        title: '新对话',
        isNew: true,
        messageCount: 0,
        namespace: ns,
        // 刚建的 Code 会话也要立刻知道自己属于哪个仓库，否则要回列表再进来才有目录。
        cwd: created?.cwd || folder || undefined,
        agentId: created?.agentId || state.currentAgent?.id,
        agentName: created?.agentName || state.currentAgent?.name || state.agentName,
        ...(createdMemory === null ? {} : { memoryEnabled: createdMemory }),
      });
      if (state.principal !== owner) return;
    } catch (err) {
      if (state.principal === owner) flash('新建失败：' + err.message);
    } finally {
      // 旧 owner 只清自己的锁，不能解锁新身份的下一次新建。
      if (newSessionToken === token) {
        newSessionToken = null;
        setNewSessionPending(false);
      }
    }
  }


  /* ------------------------------------------------------------------ */

  async function openSession(s) {
    renderer.disarmInitialBottomSettle?.();
    // 切走之前先把上一个会话读到哪儿记住：下面换成新会话后旧 DOM 会被清屏，读数就没了。
    rememberCurrentScroll({ flush: true });
    // 每次打开都是一次导航：异步流程靠这个号判断「用户是不是已经自己走了」。
    navEpoch += 1;
    // 换了会话，上一个会话的去重/刚同步标记不能再影响这个会话。
    pendingSilentProbe = null;
    lastSyncedPageSig = '';
    syncedMutationSeq = -1;
    lastReconcileToken = null;
    lastReconcileSessionKey = null;
    lastHistoryPageAt = 0;
    suppressBusyBanner = false;
    const openEpoch = navEpoch;
    closeDrawer();
    state.session = {
      path: s.path || s.sessionPath,
      sessionId: s.sessionId || null,
      title: sessionTitle(s),
      folder: sessionFolder(s),
      agentName: s.agentName || s.agentId || null,
      agentId: s.agentId || null,
      // 会话自己的 namespace 跟着行数据走（缺省 Chat）；目录筛选只属于列表。
      namespace: s.namespace === 'code' ? 'code' : 'home',
      cwd: s.cwd,
      workspaceMountId: s.workspaceMountId,
      workspaceLabel: s.workspaceLabel,
      // 宿主策略：Code 对话固定不承担长期记忆；Chat 仅在给出布尔时保存，老会话保持未知。
      memoryEnabled: s.namespace === 'code'
        ? false
        : (typeof s.memoryEnabled === 'boolean' ? s.memoryEnabled : undefined),
      // 显式保留宿主关系字段，元数据缺失按 null/undefined 保持未知，不臆断为 root。
      relation: typeof s.relation === 'string' && s.relation.trim() ? s.relation.trim() : null,
      parentSessionId: typeof s.parentSessionId === 'string' && s.parentSessionId.trim() ? s.parentSessionId.trim() : null,
      subConversationCount: typeof s.subConversationCount === 'number' && Number.isFinite(s.subConversationCount)
        ? s.subConversationCount
        : undefined,
    };
    // 换了会话，副标题上的上下文占用属于上一个会话的用量：先清空等新的 context_usage。
    ctxPct = null;
    // 记下本次打开归属的会话对象：慢历史收尾时如果用户已经切走，不能再碰别人的连接。
    const openedSession = state.session;
    // 首屏落地时如果记忆里有位置就恢复它，否则照旧贴底（见 renderHistoryPage）。
    pendingScrollKey = scrollKeyOf(openedSession);
    // 同步通知：会话对象已经就位，模型 chip 等可以立刻刷新，不用等历史加载。
    // 走到这里就是一次真实导航；失败的新建/首页发送根本不会调到这里，
    // 调用方在 await 之后也已核过导航代次，所以这里不另存第二份导航状态。
    onSessionOpened(openedSession);
    streamState.reset();
    if (actionConfirmation && typeof actionConfirmation.cancelAll === 'function') actionConfirmation.cancelAll();
    if (cardController && typeof cardController.clear === 'function') cardController.clear();
    if (workspaceView && typeof workspaceView.close === 'function') workspaceView.close();
    // 文件预览是最上面一层浮层：换会话时先关掉，不能把上一个会话的文件盖在下一个会话上。
    if (typeof closeFilePreview === 'function') closeFilePreview();
    getElement('chatTitle').textContent = state.session.title;
    getElement('chatSub').textContent = chatSubtitle(state.session.folder);
    composer.clearAttach();
    renderer.resetTurnState();
    composer.setBusy(false);   // 切会话时回到可发送状态，别继承上一个会话的「停止」
    renderer.clearStats();
    show('view-chat');

    // 切会话必须立刻清屏（旧会话的消息不能挂在新标题下面）：clearNow 走的是
    // 「会话切换」这条路，和下面 loadHistory() 默认的「原会话重载」分开处理。
    // 列表态显示仍在流式生成或有后台工作时直接穿透网关快照，避免开屏拿到滞后状态。
    const freshOnOpen = Boolean(
      s?.listStatus?.isStreaming || s?.listStatus?.hasActiveBackgroundWork || s?.status?.isStreaming,
    );
    const recentLocalSend = typeof pendingLocalSend === 'function' ? pendingLocalSend() : null;
    const hasRecentLocalSend = Boolean(
      recentLocalSend
      && (Date.now() - Number(recentLocalSend.at) < localSendVisibleMs)
      && localSendOrigin
      && sessionsMatch(localSendOrigin, openedSession),
    );
    const skipSkeleton = !freshOnOpen && !hasRecentLocalSend && isKnownEmptySession(s, state.sessions);
    await loadHistory({
      clearNow: true,
      fresh: freshOnOpen,
      skipSkeleton,
      showEmptyImmediately: skipSkeleton && s?.isNew === true,
    });
    // 历史请求慢时，用户可能已经打开了另一个会话。pager 会丢掉旧响应，但这里也不能
    // 无条件 connectWS——它先 close() 旧连接，会把新会话刚建好的 WS 打断。
    if (openEpoch !== navEpoch || state.session !== openedSession) return;
    sockets.connect();
  }

  /** 头部的副标题：工作目录 · 记忆开关 · 上下文占用。 */
  function chatSubtitle(folder) {
    const bits = [];
    if (folder) bits.push(folder);
    // 记忆是会话级（且仅 Chat 会话承担记忆）：Code 不在副标题重复缀记忆状态；
    // Chat 只认当前会话自己的布尔值，没有权威值就不写。
    if (state.session?.namespace !== 'code') {
      const sessionMemory = /** @type {any} */ (state.session)?.memoryEnabled;
      if (sessionMemory === true) bits.push('记忆开');
      else if (sessionMemory === false) bits.push('记忆关');
    }
    if (Number.isFinite(ctxPct)) bits.push(`上下文 ${ctxPct}%`);
    return bits.join(' · ');
  }

  /**
   * 历史分页接线。
   *
   * 状态机（游标 / 去重 / epoch / busy 复核）全在 history-pager；控制带与插入锚点
   * 全在 history-pagination-view。这里只负责把两者接起来，并让历史回放走 transcript
   * 的 append 入口，保证更早页的节点一开始就落在旧消息之前。
   */
  const historyView = createHistoryPaginationView({
    document,
    container: getElement('transcript'),
    onLoadOlder: () => {
      // 首屏都没落地（open 失败）时，重试的是 open；否则才是更早一页。
      if (historyPageRendered) historyPager.loadOlder();
      else loadHistory();
    },
  });

  // 只是「首屏是否已经渲染过」的一比特，用来区分重试 open 还是 loadOlder；
  // 游标 / 去重 / epoch 仍然只在 history-pager 里，app 不保存第二份分页状态机。
  let historyPageRendered = false;
  // 「屏上已经有用户看得见的历史了」：只要有一页落到 transcript 就置位，切会话清屏时复位。
  // 骨架屏该不该出现，只在这条路径上参考它（见 loadHistory）。
  // 不能用 DOM 子节点数判断——分页控制带本身就挂在 transcript 的第一个子节点上，
  // 数节点会把那条「加载中…/重试」误当成已有内容。
  let transcriptRendered = false;
  // 已经往前翻出多少页更早的历史（每页 prepend 加一）。整页换屏时归零。
  let olderPagesLoaded = 0;
  // 首屏/重载是否要等「这一页真的到了」再替换 DOM（见 loadHistory 注释）。
  let historyPendingReplace = false;
  //
  // loadHistory 的代次：每次进函数就 +1。目的是区分「这次请求还是不是最后一次」——
  // 两次重载可能在同一个 navEpoch 里叠在一起（回执重拉、首屏重试），只靠会话身份
  // 分不开。旧的失败如果无条件回滚 historyPendingReplace，就会把新一次刚置上的
  // 「整页替换」降级成「追加」，屏幕上的旧历史叠在新页前面。
  let loadHistorySeq = 0;
  // 后台静默同步（focus / visibility / idle）撞上 busy 时压住状态带，不把「[重试] 正在生成回复」顶到屏上。
  let suppressBusyBanner = false;

  /* ------------------------------------------------------------------ */
  /* 前台恢复对账（foreground idle reconcile）                            */
  /* ------------------------------------------------------------------ */

  /**
   * 正在进行的对账。pager 的 onPage 看到它就走对账分支，而不是常规渲染。
   *
   * 为什么不能直接复用 loadHistory：重载默认就是「整页替换」，而这时屏上还有
   * 一轮可能正在生成的实时正文。要先把这一页和实时轮比一下才能决定换不换屏。
   */
  let pendingReconcile = null;

  /**
   * 上一次对账检查过的事件计数（同一会话、同一批事件不重复打上游）。
   *
   * 真机实测：一次息屏恢复会出现两次完全相同的 `/api/sessions/messages`（各 60KB、
   * 各 3.4s，间隔 5 秒）。对账抢在窗口到期时取一次，收尾后又有一个触发点拿同样的事件计数
   * 再取一次——一个事件都没新来，第二次不可能拿到新内容，纯属白打上游。
   * 计数变了（流真的在动）就放行，所以不会把真正的恢复堵住。
   */
  let lastReconcileToken = null;
  let lastReconcileSessionKey = null;
  let lastReconcileAt = 0;

  /**
   * 同一批事件下的重复对账保护窗口。
   *
   * 不能永久去重：如果第一次对账时回复还没跑完（历史不比实时正文完整），用户又进了一次后台，
   * 那之后宿主可能一次性把回复跑完且一条事件都不发——那正是这个修复要抢回来的场景，
   * 永久去重会让它永远补不回来。所以只挡住「短时间内的重试」，过了窗口就允许重新对账。
   */
  const RECONCILE_REPEAT_GUARD_MS = 6000;

  /** 最近一次历史页真的上屏的时间：常规历史同步用它避开「刚同步过又同步一次」。 */
  let lastHistoryPageAt = 0;
  /**
   * 本地刚发过东西：下一次 open 要求网关绕过尾部快照。
   * 不这么做的话，发完消息退出去再进来（30 秒内）会读到发之前的旧快照，
   * 刚发的那条凭空消失——比慢一点难受得多。
   */
  let tailDirty = false;

  /**
   * 本地刚发出那条消息时，所在会话的身份 `{ path, sessionId }`。
   *
   * 兜底补回（keepLocalSendVisible）只在同一个会话里成立：新建会话 / 切到别的会话时
   * 也会走整页替换，若只看「发过消息 + 这页没有」，上一条会话的气泡就会被搬进新会话
   * （真机 2026-11-11：新建对话后屏上出现刚才那条）。两个字段任一非空且相等即同会话。
   */
  let localSendOrigin = null;

  /**
   * 已知 0 消息新会话首屏拉取期间，压住分页条的「加载中…」闪屏，
   * 避免刚跳掉骨架屏又在顶部晃一下「加载中…」。出错或真实页面到达立即放行。
   */
  let suppressInitialLoadingBar = false;

  /**
   * 最近一次「对账真的把历史取回来了」的时间。
   *
   * 只在对账分支里记。普通 loadHistory 不算——它之后紧接的 idle 同步是正常的补全路径，
   * 真机上白打的那一次则发生在对账刚取完、收尾引起的 idle 又排一次同步；两者必须区分开，
   * 否则会把该补的回复也一起噤掉。
   */
  let lastReconcileFetchAt = 0;

  /** @type {{ session: any, epoch: number } | null} */
  let pendingSilentProbe = null;
  let lastSyncedPageSig = '';
  let syncedMutationSeq = -1;

  function fnv1a(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function messageUserText(msg) {
    if (!msg || typeof msg !== 'object') return '';
    return userTextOf(msg.content ?? msg.text ?? '');
  }

  function computePageSignature(page) {
    const entries = Array.isArray(page?.entries) ? page.entries : [];
    const parts = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') {
        parts.push('x');
        continue;
      }
      const msg = entry.message && typeof entry.message === 'object' ? entry.message : entry;
      const role = typeof msg.role === 'string' ? msg.role : '';
      if (role) {
        const norm = role === 'assistant'
          ? comparableText(assistantTextOf(entry))
          : comparableText(messageUserText(msg));
        const attLen = Array.isArray(msg.attachments) ? msg.attachments.length : 0;
        parts.push(`m:${msg.id ?? ''}:${role}:${norm.length}:${fnv1a(norm)}:${attLen}`);
      } else {
        const type = typeof entry.type === 'string' ? entry.type : '';
        const id = entry.cardId || entry.toolCallId || entry.fileId || entry.taskId || entry.id || '';
        parts.push(`b:${type}:${id}`);
      }
    }
    const sfLen = Array.isArray(page?.sessionFiles) ? page.sessionFiles.length : 0;
    return `${Boolean(page?.hasMore)}|${sfLen}|${entries.length}|${parts.join(';')}`;
  }

  function extractTailTurnSummary(page) {
    const entries = Array.isArray(page?.entries) ? page.entries : [];
    /** @type {Array<{ kind: 'user' | 'assistant', textParts: string[], skills?: string[], hasCard: boolean, fileCount: number, imageCount: number, subagentCount: number }>} */
    const turns = [];
    /** @type {{ kind: 'user' | 'assistant', textParts: string[], hasCard: boolean, fileCount: number, imageCount: number, subagentCount: number } | null} */
    let activeAssistant = null;

    const ensureAssistant = () => {
      if (!activeAssistant) {
        activeAssistant = {
          kind: 'assistant',
          textParts: [],
          hasCard: false,
          fileCount: 0,
          imageCount: 0,
          subagentCount: 0,
        };
        turns.push(activeAssistant);
      }
      return activeAssistant;
    };

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.type === 'interactive_card') {
        if (activeAssistant) activeAssistant.hasCard = true;
        continue;
      }
      if (entry.type === 'file') {
        const target = turns[turns.length - 1];
        if (target) target.fileCount += 1;
        continue;
      }
      if (entry.type === 'subagent') {
        const target = ensureAssistant();
        target.subagentCount += 1;
        continue;
      }
      const msg = entry.message && typeof entry.message === 'object' ? entry.message : entry;
      const role = msg.role || entry.role;
      if (!role) continue;
      if (role === 'toolResult' || role === 'tool_result') {
        const name = msg.toolName || entry.toolName;
        if (name === 'show_card' && activeAssistant) activeAssistant.hasCard = true;
        const files = Array.isArray(msg.details?.files) ? msg.details.files : [];
        if (files.length) {
          const target = turns[turns.length - 1];
          if (target) target.fileCount += files.length;
        }
        continue;
      }
      if (role === 'user') {
        activeAssistant = null;
        const parsed = splitUserContent(msg.content ?? msg.text ?? '', DEDUPE_SPLIT_OPTS);
        const rawText = parsed.text;
        const skills = normalizeSkillList([...parsed.skills, ...(Array.isArray(msg.skills) ? msg.skills : [])]);
        const attLen = Array.isArray(msg.attachments) ? msg.attachments.length : 0;
        if (
          !rawText.trim()
          && !skills.length
          && !parsed.files.length
          && !parsed.images.length
          && attLen === 0
          && !(Array.isArray(msg.content) && msg.content.length > 0)
        ) {
          continue;
        }
        turns.push({
          kind: 'user',
          textParts: rawText ? [rawText] : [],
          skills,
          hasCard: false,
          fileCount: 0,
          imageCount: attLen,
          subagentCount: 0,
        });
        continue;
      }
      if (role === 'assistant') {
        const txt = assistantTextOf(entry);
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        const hasVisibleBlock = Boolean(txt.trim()) || blocks.some((b) => {
          if (!b || typeof b !== 'object') return false;
          if ((b.type === 'thinking' || b.type === 'reasoning') && String(b.thinking || b.text || '').trim()) return true;
          if (b.type === 'toolCall' || b.type === 'tool_use' || b.type === 'tool_call') return true;
          if ((b.type === 'toolResult' || b.type === 'tool_result') && (b.name || b.toolName) === 'show_card') return true;
          return b.type === 'image';
        });
        if (!hasVisibleBlock) continue;
        const group = ensureAssistant();
        if (txt) group.textParts.push(txt);
        for (const b of blocks) {
          if (!b || typeof b !== 'object') continue;
          if ((b.type === 'toolResult' || b.type === 'tool_result') && (b.name || b.toolName) === 'show_card') {
            group.hasCard = true;
          } else if (b.type === 'image') {
            group.imageCount += 1;
          }
        }
      }
    }

    if (!turns.length) return null;
    const last = turns[turns.length - 1];
    if (!last || last.kind !== 'assistant') return null;
    let prevUserText = '';
    /** @type {string[]} */
    let prevUserSkills = [];
    for (let i = turns.length - 2; i >= 0; i -= 1) {
      if (turns[i].kind === 'user') {
        prevUserText = turns[i].textParts.join('');
        prevUserSkills = Array.isArray(turns[i].skills) ? turns[i].skills : [];
        break;
      }
    }
    return {
      text: last.textParts.map((s) => splitMoodBlock(s).body).filter(Boolean).join(''),
      prevUserText,
      prevUserSkills,
      hasCard: last.hasCard,
      fileCount: last.fileCount,
      imageCount: last.imageCount,
      subagentCount: last.subagentCount,
      visibleTurnCount: turns.length,
    };
  }

  function lastDomUserText(box) {
    const users = Array.from(box?.querySelectorAll?.('.turn.user') || []);
    const lastUser = users[users.length - 1];
    if (!lastUser) return '';
    const bubble = lastUser.querySelector?.('.bubble-user');
    return String(bubble ? bubble.textContent : '');
  }

  function canSkipSilentSyncReplace(page) {
    if (page?.prepend) return false;
    if (!transcriptRendered || isEmptyHintVisible() || state.busy) return false;
    if (!Array.isArray(page?.entries) || !page.entries.length) return false;
    const box = getElement('transcript');
    if (!box) return false;
    if (box.querySelector?.('.pending-tip') || box.querySelector?.('.streaming')) return false;

    const nextSig = computePageSignature(page);
    const curSeq = typeof renderer.liveMutationSeq === 'function' ? renderer.liveMutationSeq() : -1;
    if (lastSyncedPageSig && nextSig === lastSyncedPageSig && curSeq === syncedMutationSeq) {
      return true;
    }

    const snap = typeof renderer.lastFinishedTurnSnapshot === 'function' ? renderer.lastFinishedTurnSnapshot() : null;
    if (!snap || !snap.text) return false;
    const tail = extractTailTurnSummary(page);
    if (!tail || !tail.text) return false;
    if (comparableText(tail.text) !== comparableText(snap.text)) return false;
    if (tail.hasCard && !snap.hasCard) return false;
    if (tail.fileCount > snap.fileCount || tail.imageCount > snap.imageCount || tail.subagentCount > snap.subagentCount) {
      return false;
    }
    if (tail.prevUserText) {
      const targetUser = comparableText(tail.prevUserText);
      const snapUser = comparableText(snap.prevUserText);
      const domUser = comparableText(lastDomUserText(box));
      if (snapUser) {
        if (snapUser !== targetUser) return false;
      } else if (!domUser || domUser !== targetUser) {
        return false;
      }
    }
    if (Array.isArray(snap.prevUserSkills) && !sameSkillList(tail.prevUserSkills || [], snap.prevUserSkills)) {
      return false;
    }
    const domTurns = Array.from(box.querySelectorAll?.('.turn') || [])
      .filter((node) => !node?.classList?.contains?.('pending-tip'));
    if (domTurns.length < tail.visibleTurnCount) return false;
    return true;
  }

  /** 会话身份（用于避免跨会话误用去重标记）。 */
  function sessionKeyOf(session) {
    if (!session) return '';
    return String(session.sessionId || session.sessionPath || '');
  }

  /**
   * 刚刚做过前台对账（且历史已经取回来了）吗。
   *
   * 给装配层用：对账收尾后宿主还会发一次 idle，那条 idle 会排一次常规历史同步；
   * 但对账刚刚才把同一页取回来，再取一次不可能更新。
   * 只认对账，不认普通 loadHistory。
   * @param {number} [ms] 观察窗口，默认 2000ms
   * @returns {boolean}
   */
  function justReconciled(ms = 2000) {
    if (!lastReconcileFetchAt) return false;
    return Date.now() - lastReconcileFetchAt < ms;
  }

  /**
   * 刚刚同步过历史吗（毫秒内）。
   * @param {number} [ms] 观察窗口，默认 2000ms
   * @returns {boolean}
   */
  function recentlySynced(ms = 2000) {
    if (!lastHistoryPageAt) return false;
    return Date.now() - lastHistoryPageAt < ms;
  }

  /** 去掉 mood 块与多余空白：实时正文与历史正文的渲染标记不一样，比较前先归一。 */
  function comparableText(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    const { body } = splitMoodBlock(raw);
    return String(body || '').replace(/\s+/g, ' ').trim();
  }

  /** 一条历史条目里的 assistant 正文（只认 text 块；工具/卡片/思考不参与比较）。 */
  function assistantTextOf(entry) {
    const msg = entry?.message || entry;
    if (!msg || typeof msg !== 'object' || msg.role !== 'assistant') return '';
    const content = msg.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return typeof msg.text === 'string' ? msg.text : '';
    let out = '';
    for (const block of content) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string') out += block.text;
    }
    return out;
  }

  /** 这一页历史里最后一条 assistant 正文；没有就是空串。 */
  function lastAssistantText(page) {
    let last = '';
    for (const entry of page?.entries || []) {
      const text = assistantTextOf(entry);
      if (text) last = text;
    }
    return last;
  }

  /**
   * 历史里的回复是不是「比屏上这一轮更新/更完整」。
   *
   * 判据刻意保守（宁可继续等，也不误伤真正在跑的流）：
   *  - 屏上还没有正文（等首字、只有思考）→ 没有可对照的内容，一律不算；这时真正的
   *    权威信号（status:false / runtimeIsStreaming:false）会走既有路径收尾；
   *  - 历史正文与实时正文相等 / 历史更短 / 对不上 → 没有新内容，只合并不收尾；
   *  - 历史正文包含屏上这段实时正文、并且真的更长 → 离线期间已经生成完毕，可以收尾。
   * 「包含」而不「相等」：实时正文可能只是多段正文里最后一段（中间穿插过工具），
   * 也可能带着 mood 块，逐字相等永远对不上。
   */
  function hasNewerCompleteReply(page) {
    const live = comparableText(renderer.currentStreamingRaw());
    if (!live) return false;
    const history = comparableText(lastAssistantText(page));
    if (!history || history.length <= live.length) return false;
    return history.includes(live);
  }

  /**
   * 对账拿到最新一页后的判断：要不要按「整轮跑完」收尾换屏。
   * 任何一条自证条件不满足都返回 false（只合并不收尾）。
   */
  function applyReconcileDecision(reconcile, page) {
    // 取历史期间用户切了会话 / 登出：这页属于旧归属，不能落到新会话头上。
    if (!state.session || reconcile.session !== state.session) return false;
    if (reconcile.epoch !== navEpoch) return false;
    // 已经不忙了（权威 idle / 用户中止已经收过尾）：没有要对账的东西。
    if (!state.busy) return false;
    // 只吃最新一页：更早页的内容与「这一轮跑完没有」无关。
    if (page?.prepend) return false;
    // 取历史期间又来了一条事件：流还活着，立刻放弃（装配层传进来的复核）。
    if (typeof reconcile.isStillQuiet === 'function' && !reconcile.isStillQuiet()) return false;
    return hasNewerCompleteReply(page);
  }

  /**
   * 前台恢复对账的入口（app 在 event-router 的对账窗口到期时调）。
   *
   * 只做一件事：绕过一次 history-pager 的 busy 门禁，把最新一页取回来。
   * 要不要收尾、要不要换屏全在拿到这一页之后判断（见 onPage 里的 pendingReconcile 分支），
   * 绝不先清 busy 再取、也不先换屏再判断。
   *
   * @param {object} [options]
   * @param {(() => boolean)|null} [options.isStillQuiet] 取历史期间「一条事件都没来」的复核
   * @param {(() => void)|null} [options.onRecovered] 历史证明这一轮已跑完时的收尾回调
   * @param {number|null} [options.activityToken] 开窗时的事件计数；isStillQuiet 拿它对比
   * @returns {Promise<boolean>} 是否按「跑完了」收尾并换屏
   */
  async function reconcileAfterForeground({ isStillQuiet = null, onRecovered = null, activityToken = null } = {}) {
    const session = state.session;
    if (!session) return false;
    // 已经不忙（正常前台使用）：这条对账根本不需要动手，也不该发请求。
    if (!state.busy) return false;
    // 上一次对账还没落地（网络慢）：不叠加第二次请求。
    if (pendingReconcile) return false;
    // 同一会话、同一批事件、且刚刚才查过：没有新信息可拿，不重复打上游。
    if (activityToken !== null && lastReconcileToken === activityToken
      && lastReconcileSessionKey === sessionKeyOf(session)
      && Date.now() - lastReconcileAt < RECONCILE_REPEAT_GUARD_MS) {
      return false;
    }
    lastReconcileToken = activityToken;
    lastReconcileSessionKey = sessionKeyOf(session);
    lastReconcileAt = Date.now();
    pendingSilentProbe = null;
    const reconcile = { session, epoch: navEpoch, isStillQuiet, onRecovered, recovered: false };
    pendingReconcile = reconcile;
    try {
      // probe：这一次只把最新一页取回来对照，不得重置 pager 的游标与去重集——
      // 屏上还挂着用户翻出来的更早页，而且「不收尾」那条路根本不换屏。
      await historyPager.open(session, { bypassBusy: true, probe: true });
    } catch (err) {
      // open 不 reject（错误走 onState），这里只兜真出意外的装配错误。
      flash('前台恢复对账失败：' + (err?.message || String(err)));
    } finally {
      // open 失败/被拦时 onPage 不会来：标记必须自己收掉，否则会留给下一次普通重载。
      if (pendingReconcile === reconcile) pendingReconcile = null;
    }
    return reconcile.recovered === true;
  }

  function showSkeleton() {
    const el = getElement('chatSkeleton');
    if (el) el.hidden = false;
  }

  function hideSkeleton() {
    const el = getElement('chatSkeleton');
    if (el) el.hidden = true;
  }

  /** 检查消息容器当前是否仅显示空会话提示（「这个会话还没有消息。」）且没有任何真实消息节点。 */
  function isEmptyHintVisible() {
    const box = getElement('transcript');
    if (!box || !box.children) return false;
    let sawEmptyHint = false;
    for (const child of Array.from(box.children)) {
      if (!child) continue;
      const cl = child.classList;
      if (cl?.contains?.('history-pagination-bar') || cl?.contains?.('history-prepend-anchor')) continue;
      if ((/** @type {any} */ (child)).dataset?.emptyHint === '1' || cl?.contains?.('msg-empty-hint')) {
        sawEmptyHint = true;
        continue;
      }
      return false;
    }
    return sawEmptyHint;
  }

  const historyPager = createHistoryPager({
    api,
    pageSize: 50,
    // 发完消息 / 编辑重发之后，下一次 open 不能让网关拿旧快照把我们自己刚发的东西盖掉。
    // 标记是一次性的：open 结束（无论成败）就收回，不会粘在后面的普通打开上。
    extraQuery: () => {
      if (!tailDirty) return null;
      tailDirty = false;
      return { _nc: String(Date.now()) };
    },
    // kind 区分两条路径：'older'（加载更早，prepend）在生成中也放行——它只往旧消息前面
    // 插节点，不动实时轮；'open'（首屏 / 重载）仍是整页替换，生成中照旧拦住。
    canLoad: (kind) => (kind === 'older' ? true : !state.busy),
    onPage: (page) => {
      suppressInitialLoadingBar = false;
      // 历史真的回来了：常规同步靠这个时间避开「刚同步过又同步一次」。
      lastHistoryPageAt = Date.now();
      // 前台对账取回来的这一页：先判断要不要收尾换屏，再决定走不走常规渲染。
      const reconcile = pendingReconcile;
      if (reconcile) {
        pendingReconcile = null;
        lastReconcileFetchAt = Date.now();
        const recovered = applyReconcileDecision(reconcile, page);
        // 这一次 open 的机会已经用掉了：早先被 busy 拦下的「原会话重载」不能借这一页
        // 把屏上内容顺手替换掉（否则「只合并」就成了整页丢失）。
        historyPendingReplace = false;
        if (!recovered) {
          // 只合并、不收尾：这一页不比屏上更新（离线期间没跑出新回复）。
          // 整页替换会把正在生成的实时轮丢掉，所以刻意不碰 DOM，busy 也保持原样；
          // 真正的收尾等宿主的权威 idle（或下一次前台恢复）再走既有路径。
          // 这次探测（probe）一点没动 pager 的游标/去重集，它们仍然描述屏上这几页，
          // 所以直接返回不会把分页卡死，也不会让下一次「加载更早」重复已上屏的内容。
          hideSkeleton();
          historyPageRendered = true;
          return;
        }
        // 历史里有比屏上更完整的回复：走既有「原会话重载」路径换屏——
        // renderHistoryPage 的页边界会把实时轮指针让给历史轮（preserveLiveTurn 那套），
        // 不丢已经上屏的卡片/文件，也不给下一个 delta 留脏指针。
        // 收尾换屏是「把屏上换成权威的最新一页」，不沿用一个被 busy 拦下的重载留下的
        // 阅读位置：那一页里刚跑完的回复就是用户要看的东西，贴底语义与改动前一致。
        pendingScrollKey = null;
        historyPendingReplace = true;
      }
      const silentProbe = pendingSilentProbe;
      if (silentProbe) {
        pendingSilentProbe = null;
        const sameContext = state.session === silentProbe.session && navEpoch === silentProbe.epoch;
        if (sameContext && canSkipSilentSyncReplace(page)) {
          suppressBusyBanner = false;
          historyPendingReplace = false;
          pendingScrollKey = null;
          hideSkeleton();
          historyPageRendered = true;
          lastSyncedPageSig = computePageSignature(page);
          if (typeof renderer.liveMutationSeq === 'function') syncedMutationSeq = renderer.liveMutationSeq();
          if (typeof onTailPageRendered === 'function') {
            try { onTailPageRendered(state.session); } catch { /* 旁路同步异常不影响 */ }
          }
          return false;
        }
        historyPendingReplace = sameContext;
      }
      // 只有真的拿到一页（并且 pager 已经过了 busy 复核）才动 DOM。
      suppressBusyBanner = false;
      if (historyPendingReplace && page && !page.prepend) {
        historyPendingReplace = false;
        replaceTranscriptHistory();
      }
      hideSkeleton();
      historyPageRendered = true;
      renderHistoryPage(page);
      if (reconcile) {
        reconcile.recovered = true;
        // 换屏之后才收尾：这时屏上是权威历史，清 busy/游标不会把半截内容当成完成。
        try {
          reconcile.onRecovered?.();
        } catch (err) {
          flash('前台恢复对账收尾失败：' + (err?.message || String(err)));
        }
        // 这一页现在是屏上唯一内容：把答复交给 pager（probe 下 onPage 返回 true 表示
        // 「这一页已经换到屏上」，它据此把探测页落地成普通 open 的终态）。不落地的话
        // 游标还停在探测之前，下一次「加载更早」会按旧游标跳页。
        return true;
      }
      if (silentProbe) return true;
    },
    onState: (pagerState) => {
      if ((/** @type {any} */ (pagerState?.error))?.code === 'busy' && suppressBusyBanner) {
        suppressBusyBanner = false;
        historyPendingReplace = false;
        suppressInitialLoadingBar = false;
        hideSkeleton();
        historyView.setState({
          ...(pagerState && typeof pagerState === 'object' ? pagerState : {}),
          loading: false,
          error: null,
        });
        return;
      }
      if (!pagerState?.loading) suppressBusyBanner = false;
      if (pagerState?.error) {
        suppressInitialLoadingBar = false;
        hideSkeleton();
        clearEmptyHint();
      }
      const suppressBar = (suppressInitialLoadingBar || isEmptyHintVisible())
        && pagerState?.phase === 'initial'
        && pagerState?.loading
        && !pagerState?.error
        && !pagerState?.hasMore;
      const viewState = suppressBar
        ? { ...pagerState, loading: false }
        : pagerState;
      historyView.setState(viewState);
    },
  });

  function showEmptyHint() {
    if (typeof renderer.showEmptyHint === 'function') {
      renderer.showEmptyHint();
      return;
    }
    renderer.appendSystem('这个会话还没有消息。');
  }

  function clearEmptyHint(options) {
    if (typeof renderer.clearEmptyHint === 'function') {
      renderer.clearEmptyHint(options);
    }
  }

  /** 把 transcript 换成本会话的空白起点：清消息、清分页带、清还在跑的卡片。 */
  function replaceTranscriptHistory() {
    renderer.disarmInitialBottomSettle?.();
    clearEmptyHint();
    transcriptRendered = false;
    getElement('transcript').innerHTML = '';
    lastSyncedPageSig = '';
    syncedMutationSeq = -1;
    // 旧页已经随 DOM 一起没了，计数必须跟着归零，否则下一次后台同步会被误判成「用户翻过历史」。
    olderPagesLoaded = 0;
    historyView.reset();
    // DOM 整页换掉：回放合并状态里握着的旧轮已经脱离文档，不清就会把下一页的正文写进孤儿节点。
    // begin/end 必须成对：渲染器的 historyPageActive 一旦卡在 true，之后每次 resetTurnState()
    // 都会提前返回（不收占位块、也不回报 busy），把「生成中不许整页重载」的保护带进下一次导航。
    // 清屏这一段的清理动作抛错也不能把边界留在打开状态，所以用 try/finally 收尾。
    const bounded = typeof renderer.beginHistoryPage === 'function'
      && typeof renderer.endHistoryPage === 'function';
    if (bounded) renderer.beginHistoryPage();
    try {
      if (cardController && typeof cardController.clear === 'function') cardController.clear();
      // 清屏后旧会话的卡片/子代理节点全成孤儿，通知装配层一并重置，避免留着失效引用。
      if (typeof onTranscriptCleared === 'function') onTranscriptCleared();
    } finally {
      if (bounded) renderer.endHistoryPage();
    }
  }

  /**
   * 首屏落地后把上次的阅读位置恢复回来；返回 false 表示没有可恢复的记录（调用方照旧贴底）。
   * 每次整页替换（打开会话后的第一页、原会话重载）消费一次：往更早翻页不参与。
   */
  function restorePendingScroll() {
    if (!pendingScrollKey) return false;
    const key = pendingScrollKey;
    pendingScrollKey = null;
    const saved = scrollMemory.recall(key);
    // 当时就贴着底（或没记过）的，維持原来的强制贴底。
    if (!saved || saved.atBottom) return false;
    const box = getElement('transcript');
    if (!box) return false;
    const maxScroll = Math.max(0, (Number(box.scrollHeight) || 0) - (Number(box.clientHeight) || 0));
    // 图片 / 卡片还没撑开时 maxScroll 比记忆里小：收敛到当前能到的位置，不硬塞。
    box.scrollTop = Math.max(0, Math.min(saved.scrollTop, maxScroll));
    // 告诉视图「这一拍是我写的」：写入可能被 clamp 改值，由它自己读回生效值记账，
    // 否则补偿窗口里这条 scroll 会被当用户滚动而提前收手。
    historyView.noteProgrammaticScroll?.();
    return true;
  }

  /**
   * 刚发出的那条如果不在这一页历史里，就补回屏上。返回是否真的补了一条。
   *
   * 真机场景（2026-11-10）：发完长消息 → 回列表 → 再点进来。`openSession` 先清屏，
   * 再整页渲染网关给的那一页；如果那一页停在发送之前（尾部快照 / 宿主还没落盘），
   * 乐观画好的用户气泡就随清屏一起没了，屏上只剩助手正在跑的那一轮——看起来就是
   * 「我发的消息不见了」。
   *
   * 只在发送后的短窗口内兜底（localSendVisibleMs）：再晚历史一定已经包含它，补就是重复；
   * 页里已经有这条时也不补，同一个原因。
   *
   * 还必须是**发出去的那个会话**：新建对话、切到别的会话同样是整页替换，屏上同样没有
   * 那条消息——只按「发过 + 这页没有」判断，就会把上一个会话的气泡搬进新会话
   * （真机 2026-11-11）。会话换了就不补，宁可少补一次。
   * @param {Array<any>} entries 本页历史
   * @returns {boolean}
   */
  function keepLocalSendVisible(entries) {
    if (typeof pendingLocalSend !== 'function') return false;
    const last = pendingLocalSend();
    if (!last) return false;
    const text = typeof last.text === 'string' ? last.text : '';
    const images = Array.isArray(last.images) ? last.images : [];
    const files = Array.isArray(last.files) ? last.files : [];
    const skills = normalizeSkillList(last.skills);
    if (!text && !images.length && !files.length && !skills.length) return false;
    if (!(Date.now() - Number(last.at) < localSendVisibleMs)) return false;
    if (!sameConversationAsLastSend()) return false;
    if (text || skills.length ? pageHasUserText(entries, text, skills) : trailingUserHasMedia(entries)) return false;
    if (skills.length) renderer.appendUser(text, images, files, Number(last.at) || Date.now(), [], skills);
    else renderer.appendUser(text, images, files, Number(last.at) || Date.now());
    if (typeof renderer.scrollToBottom === 'function') renderer.scrollToBottom(true);
    return true;
  }

  /** 去重比对时把 `[attached_image: <path>]` 视同已映射图片，与历史渲染保持同一口径。 */
  const DEDUPE_SPLIT_OPTS = { fileUrl: (p) => (p ? 'attached' : null) };

  /** 归一化技能名数组（去重保序）。 */
  function normalizeSkillList(list) {
    /** @type {string[]} */
    const out = [];
    if (!Array.isArray(list)) return out;
    for (const item of list) {
      const name = typeof item === 'string' ? item.trim() : '';
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  }

  /** 两组技能名是否一致（不区分先后重复，按归一化顺序精确比对）。 */
  function sameSkillList(a, b) {
    const left = normalizeSkillList(a);
    const right = normalizeSkillList(b);
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] !== right[i]) return false;
    }
    return true;
  }

  /**
   * 仅发图/发文件（无正文）时的去重判断：检查历史中最近一条用户消息。
   * 助手回复可能已经排在它后面；只看数组最后一项会把已落盘的纯媒体消息误判成缺失。
   */
  function trailingUserHasMedia(entries) {
    const list = Array.isArray(entries) ? entries : [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i];
      const msg = entry?.message || entry;
      const role = msg?.role || entry?.role;
      if (role !== 'user') continue;
      if (Array.isArray(msg?.attachments) && msg.attachments.length > 0) return true;
      const content = msg?.content;
      if (
        Array.isArray(content) &&
        content.some((b) => b && (b.type === 'image' || b.type === 'input_image' || b.type === 'image_url'))
      ) {
        return true;
      }
      const parsed = splitUserContent(content ?? msg?.text ?? '', DEDUPE_SPLIT_OPTS);
      if (parsed.images.length > 0 || parsed.files.length > 0) return true;
      const rawText = userTextOf(content ?? msg?.text ?? '');
      return rawText.includes('[SessionFile]');
    }
    return false;
  }

  /**
   * 屏上这个会话是不是「最近一次发消息」所在的那个会话。
   * 两个身份字段（path / sessionId）任一非空且相等即可；都取不到就不认，
   * 宁可少补一次也不要跨会话补。
   */
  function sameConversationAsLastSend() {
    return sessionsMatch(localSendOrigin, state.session);
  }

  /** 这一页里有没有内容（及技能前缀）相同的用户消息。 */
  function pageHasUserText(entries, text, skills = []) {
    const wantedParsed = splitUserContent(text, DEDUPE_SPLIT_OPTS);
    const wanted = wantedParsed.text.replace(/\s+/g, '');
    const wantedSkills = normalizeSkillList([...skills, ...wantedParsed.skills]);
    if (!wanted && !wantedSkills.length) return true;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const msg = entry?.message || entry;
      const role = msg?.role || entry?.role;
      if (role !== 'user') continue;
      const entryParsed = splitUserContent(msg?.content ?? msg?.text ?? '', DEDUPE_SPLIT_OPTS);
      const entryText = entryParsed.text.replace(/\s+/g, '');
      const entrySkills = normalizeSkillList([
        ...entryParsed.skills,
        ...(Array.isArray(msg?.skills) ? msg.skills : []),
      ]);
      if (wanted) {
        if (entryText === wanted && sameSkillList(entrySkills, wantedSkills)) return true;
      } else if (sameSkillList(entrySkills, wantedSkills)) {
        return true;
      }
    }
    return false;
  }

  /** 用户消息正文：宿主可能给字符串，也可能给 block 数组。 */
  function userTextOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .map((block) => (typeof block === 'string' ? block : block && typeof block.text === 'string' ? block.text : ''))
      .join('');
  }

  /**
   * 一页历史落到 DOM：更早页先立锚点，节点从第一次挂载就在最终位置。
   * @param {{entries?: Array<any>, prepend?: boolean, hasMore?: boolean, sessionFiles?: Array<any>}} [page]
   *   分页器给的那一页；缺字段就按空页处理（与改动前的默认值一致）
   */
  function renderHistoryPage({ entries, prepend = false, hasMore = false, sessionFiles = [] } = {}) {
    const into = Boolean(prepend);
    if (into) renderer.disarmInitialBottomSettle?.();
    // 已经翻出多少页更早的历史：后台同步靠它决定「能不能整页替换」（见 loadHistory）。
    if (into) olderPagesLoaded += 1;
    // 每页都是一个回放边界：只在同一页内合并连续的 assistant，不凭无身份的邻接跨页合并。
    // prepend 是往更早翻一页，可能落在生成中：preserveLiveTurn 让渲染器把实时轮指针
    // 暂存起来、结束边界再原样还原，否则历史回放会把正在追加的那一轮顶掉。
    // 非 prepend（首屏 / 重载）传 false，语义与改动前的无参调用一致。
    if (typeof renderer.beginHistoryPage === 'function') {
      renderer.beginHistoryPage({ preserveLiveTurn: into });
    }
    if (into) historyView.beginPrepend();

    let count = 0;
    try {
      for (const entry of entries || []) {
        if (renderer.renderEntry(entry, { sessionFiles })) count += 1;
      }
      // 刚发出去的那条要能活过整页替换（回列表再点进来就是这条路）。放在历史边界**内**
      // 补：appendUser 会 resetTurnState，落在边界外会把正在跑的那一轮拆成两段。
      if (!into && keepLocalSendVisible(entries)) count += 1;
    } finally {
      // 结束边界：本页的历史轮已经上屏，但一个都不能留在 state.turn 里——
      // 否则实时 delta 会续进历史轮，status:true/turn_end 会把它当本轮收尾（改尾注、发通知）。
      // preserveLiveTurn 时渲染器只把「暂存的实时轮」还原回去，不把历史轮留在实时的位置。
      if (typeof renderer.endHistoryPage === 'function') {
        renderer.endHistoryPage({ preserveLiveTurn: into });
      }
      if (into) historyView.endPrepend();
    }

    if (!into) {
      // 首屏为空且明确没有更早，才说「还没有消息」；hasMore=true 时可能只是这页空。
      if (count === 0 && !hasMore) showEmptyHint();
      else clearEmptyHint();
      // 有阅读记忆且当时不在底部：回到原处；否则维持强制贴底并开启卡片异步撑高补滚窗口。
      if (!restorePendingScroll()) {
        renderer.scrollToBottom(true);
        renderer.armInitialBottomSettle?.();
      } else {
        renderer.disarmInitialBottomSettle?.();
      }
      // 一页落地并完成滚动位置恢复后才允许 rememberCurrentScroll 写盘，避免清屏重画瞬间 scrollTop=0 盖掉阅读位置。
      transcriptRendered = true;
      lastSyncedPageSig = computePageSignature({ entries, hasMore, sessionFiles });
      if (typeof renderer.liveMutationSeq === 'function') syncedMutationSeq = renderer.liveMutationSeq();
      if (typeof onTailPageRendered === 'function') {
        try { onTailPageRendered(state.session); } catch { /* 旁路同步异常不影响历史落地 */ }
      }
    } else {
      transcriptRendered = true;
    }
  }

  /**
   * 打开 / 重开当前会话的历史：请求、竞态、去重都交给 pager。
   *
   * 两条路径必须分开：
   *   - clearNow=true（会话切换）：立刻清屏，旧会话的内容不能挂在新标题下面；
   *   - clearNow=false（原会话重载：回执重拉 / 首屏重试）：拿到数据且通过 busy 复核后
   *     才整页替换。旧行为是先清后取，一旦 busy 或请求失败，旧历史已被删、新历史又被
   *     pager 丢掉，屏幕上什么都不剩。
   *
   * 骨架屏跟着「屏上有没有东西」走，不跟着参数走：
   *   - 会话切换（清屏后）和首屏重试（之前就失败过，屏上还空着）都盖骨架；
   *   - 已经有历史的重载不盖，旧内容一直看得见。
   */
  async function loadHistory({
    clearNow = false,
    fresh = false,
    skipSkeleton = false,
    showEmptyImmediately = false,
    silentBusy = false,
    skipIfUnchanged = false,
  } = {}) {
    if (!state.session) return;
    loadHistorySeq += 1;
    const myLoadSeq = loadHistorySeq;
    // 后台静默同步在生成中直接让路：生成期间既不能整页替换，也不该把「[重试] 正在生成回复」
    // 的提示条顶到首屏上；真正空闲后会由 onSessionIdle 再排一次同步。
    if (silentBusy && state.busy) return;
    // 已经往前翻过历史时，后台补拉（宿主 idle / 回到前台）不能整页替换：那会把用户（或搜索
    // 定位）翻出来的更早页全冲掉，真机上就是「定位翻到 44 轮又退回 29 轮」。尾部对齐交给用户
    // 回到最新页、发消息时的正常重载——丢历史的代价比尾巴晚一拍对齐大得多。
    // 生成中不能跳：那种情况本来就发不出请求，但状态带要说「正在生成回复」，别让用户以为没反应。
    // 刚发过消息（tailDirty）也不能跳：那一次重载是为了拿到自己刚发的那条，跳过就是「凭空消失」。
    if (!clearNow && olderPagesLoaded > 0 && !state.busy && !tailDirty) return;
    const prevPageRendered = historyPageRendered;
    suppressBusyBanner = Boolean(silentBusy);
    pendingSilentProbe = null;
    const useProbe = Boolean(!clearNow && skipIfUnchanged && transcriptRendered && !isEmptyHintVisible());
    if (!useProbe) historyPageRendered = false;
    /** @type {{ session: any, epoch: number } | null} */
    let probeToken = null;
    if (clearNow) {
      replaceTranscriptHistory();
      historyPendingReplace = false;
      suppressInitialLoadingBar = Boolean(skipSkeleton);
      if (skipSkeleton) {
        hideSkeleton();
        if (showEmptyImmediately) showEmptyHint();
      } else {
        showSkeleton();
      }
    } else if (useProbe) {
      // 只做无感探测比对：先记当前滚动位置，确定真有漏帧/新消息才在 onPage 换屏。
      const currentlyPinned = typeof renderer.isPinned === 'function' && renderer.isPinned();
      suppressInitialLoadingBar = true;
      historyPendingReplace = false;
      rememberCurrentScroll();
      pendingScrollKey = currentlyPinned ? null : (pendingScrollKey || scrollKeyOf(state.session));
      probeToken = { session: state.session, epoch: navEpoch };
      pendingSilentProbe = probeToken;
    } else {
      // 空态提示已经在屏上且无骨架遮罩时（例如切图/对账触发的后台重载），不要再闪出「加载中…」。
      const currentlyPinned = typeof renderer.isPinned === 'function' && renderer.isPinned();
      suppressInitialLoadingBar = Boolean(skipSkeleton || isEmptyHintVisible());
      historyPendingReplace = true;
      // 整页替换会把屏上内容全换掉：先把读数记下来，替换后按「重载前贴不贴底」决定
      // 贴底还是回到原处（restorePendingScroll 消费这个 key）。贴底时它返回 false，
      // 仍然走原来的强制贴底，openSession 的首屏语义不变。
      rememberCurrentScroll();
      pendingScrollKey = currentlyPinned ? null : (pendingScrollKey || scrollKeyOf(state.session));
      // 原会话重载（回执重拉 / 首屏重试）不清屏，旧历史要留到新数据到。
      // 骨架屏是 position:absolute + 不透明底的全屏遮罩：盖到已有历史上，等于把用户
      // 正在看的消息藏起来，比让控制带说「加载中…」更差。所以只在该路径「屏上还什么
      // 都没有」时才补骨架——首屏失败后的重试就是这个情形，之前那里只有一行小字。
      if (!transcriptRendered) showSkeleton();
    }
    let opened = false;
    try {
      opened = await historyPager.open(state.session, { fresh: Boolean(fresh), probe: useProbe });
    } finally {
      if (probeToken && pendingSilentProbe === probeToken) pendingSilentProbe = null;
    }
    if (silentBusy && !opened && state.busy) {
      // 只在自己仍是最后一次重载时才回滚：更新的一次可能已经把 historyPendingReplace
      // 重新置成 true（它等着整页替换），被这次的失败抹掉就变成了追加。
      if (loadHistorySeq === myLoadSeq) {
        historyPageRendered = prevPageRendered;
        historyPendingReplace = false;
      }
    }
  }

  /**
   * 「往回退一步」。按钮和 Android 系统返回键共用这一份逻辑。
   *
   * 返回 true 表示这次返回被网页吃掉了（聊天 → 列表），false 表示已经在根视图，
   * 交由外壳决定（Android 壳里就是原来的 canGoBack()/finish() 退出策略）。
   *
   * 必须是同步返回：Android 侧用 evaluateJavascript 取值，Promise 拿不到结果。
   */
  function backToList() {
    // 文件预览是最上面一层：先关掉它，不要连带退到列表
    if (typeof closeFilePreview === 'function' && closeFilePreview()) return true;
    if (actionConfirmation && typeof actionConfirmation.isOpen === 'function' && actionConfirmation.isOpen()) {
      actionConfirmation.cancelAll();
      return true;
    }
    // 工作区的层级（预览 → 面板）由 view 自己同步消费；app 不窥探 preview DOM，
    // 也不复制层级状态。back() 返回 false 才继续往下退。
    if (workspaceView && typeof workspaceView.back === 'function' && workspaceView.back()) return true;
    // 调试抽屉盖在页面上时，先收起它，别直接退到列表或退出 App
    const debugPanel = getElement('debug');
    if (debugPanel && debugPanel.hidden === false) {
      debugPanel.hidden = true;
      return true;
    }
    const chatView = getElement('view-chat');
    // hidden 只有明确为 false 才算「正在聊天」：启动中三个视图都没显示，不能误吃返回键
    if (!chatView || chatView.hidden !== false) return false;

    if (actionConfirmation && typeof actionConfirmation.cancelAll === 'function') actionConfirmation.cancelAll();
    if (cardController && typeof cardController.clear === 'function') cardController.clear();
    if (workspaceView && typeof workspaceView.close === 'function') workspaceView.close();
    // 退出聊天前把阅读位置留下（不写就会丢掉用户这一次读到的位置）。
    rememberCurrentScroll({ flush: true });
    pendingScrollKey = null;
    // 退出聊天就把分页状态一起收掉，避免下一次打开时旧游标/旧视图残存。
    renderer.disarmInitialBottomSettle?.();
    hideSkeleton();
    suppressInitialLoadingBar = false;
    historyPager.reset();
    historyView.reset();
    historyPendingReplace = false;
    pendingSilentProbe = null;
    lastSyncedPageSig = '';
    syncedMutationSeq = -1;
    suppressBusyBanner = false;
    transcriptRendered = false;

    // 一次真的导航：递增代次，在途的新建/首页发送不能再把用户拉回聊天。
    navEpoch += 1;
    sockets.drop();
    state.session = null;
    composer.clearAttach();
    renderer.resetTurnState();
    show('view-list');
    loadSessions();
    return true;
  }

  /** 当前导航代次：给 app 里的异步流程（首页发送）做快照用。 */
  function navigationEpoch() {
    return navEpoch;
  }

  /** 退出登录 / 换身份：代次 +1、连接丢掉、分页与在途新建全部作废，阅读记忆也清空。 */
  function reset() {
    renderer.disarmInitialBottomSettle?.();
    hideSkeleton();
    suppressInitialLoadingBar = false;
    // 上一个账号的阅读位置不能留给下一个登录。
    pendingScrollKey = null;
    scrollMemory.clearAll();
    navEpoch += 1;
    sockets.drop();
    historyPager.reset();
    historyView.reset();
    historyPageRendered = false;
    historyPendingReplace = false;
    pendingSilentProbe = null;
    lastSyncedPageSig = '';
    syncedMutationSeq = -1;
    suppressBusyBanner = false;
    transcriptRendered = false;
    newSessionToken = null;
    // 上一个账号发过什么、在哪个会话发的，都不能留给下一个登录。
    localSendOrigin = null;
    tailDirty = false;
    setNewSessionPending(false);
  }

  return {
    historyView,
    // 阅读位置记忆：装配层需要在退出登录之外单独清时（例如确定换账号）直接调 clearAll()。
    scrollMemory,
    navigationEpoch,
    reset,
    newSession,
    openSession,
    loadHistory,
    // 前台恢复对账（app 在 event-router 的对账窗口到期时调）
    reconcileAfterForeground,
    // 「刚刚同步过历史吗」：装配层排常规同步前先问一句，避免刚取完又取一次。
    recentlySynced,
    // 「刚刚做过前台对账吗」：只认对账，避免把正常 idle 同步也噤掉。
    justReconciled,
    // 搜索定位要用：往前翻一页历史（会走同一套游标/去重/epoch）。
    loadOlderPage: () => historyPager.loadOlder(),
    // 本地刚发过消息（发送 / 编辑重发）：下一次取历史必须绕过网关尾部快照，
    // 同时记下是哪个会话发的——兜底补回不允许跨会话。
    markTailDirty: () => {
      tailDirty = true;
      localSendOrigin = {
        path: typeof state.session?.path === 'string' ? state.session.path : '',
        sessionId: typeof state.session?.sessionId === 'string' ? state.session.sessionId : '',
      };
    },
    backToList,
    chatSubtitle,
    // 上下文占用的主人：event-router 收到 context_usage 就调 setContextPercent（app 注入）。
    setContextPercent,
    contextPercent,
    renderHistoryPage,
  };
}
