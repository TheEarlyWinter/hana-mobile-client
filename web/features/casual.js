/**
 * 闲聊（Casual Chat）特性。
 *
 * 这一个文件负责闲聊的全部：入口按钮、未读角标、面板、表情包、状态机、WS 事件分流。
 * `app.js` 只做四件事——把依赖传进来、挂一次按钮、把它看到的消息/连接状态转给它，
 * 以及在切助手时通知它。业务逻辑一条都不留在 `app.js`。
 *
 * 依赖全部注入（state / getElement / api / flash / avatarUrl），本模块不 import 应用层任何东西。
 */

import { createCasualClient } from '../casual-client.js';
import { createCasualStore } from '../casual-store.js';
import { createCasualView } from '../casual-view.js';
import { createStickerPanel } from '../casual-stickers.js';
import { createCasualApprovalStore } from '../casual-approvals.js';
import { renderCard, renderCardByPath } from '../card.js';
import { createCasualCardRenderer } from '../casual-card-renderer.js';

/** WS 连着时的轮询间隔：只做兜底校正，不靠它拿新消息。 */
const POLL_MS_LIVE = 30000;
/** WS 断开时的轮询间隔。 */
const POLL_MS_OFFLINE = 4000;

/**
 * 通话相关模块按需加载：音频引擎（worklet、PCM 调度）不便宜，首屏不该为它买单。
 * 只有真的点了电话才下载并解析，失败也只是这一通打不出去，不影响闲聊。
 */
let callModulesPromise = null;
function loadCallModules() {
  if (!callModulesPromise) {
    callModulesPromise = Promise.all([
      import('../casual-call-audio.js'),
      import('../casual-call-client.js'),
      import('../casual-call-store.js'),
      import('../casual-call-view.js'),
      import('../ui-icons.js'),
    ]).then(([audio, socket, store, view, icons]) => ({ audio, socket, store, view, icons }));
  }
  return callModulesPromise;
}

/**
 * @param {object|null|undefined} agent
 * @returns {string|null}
 */
function agentIdOf(agent) {
  return agent && 'id' in agent && typeof agent.id === 'string' && agent.id ? agent.id : null;
}

/**
 * @param {object|null|undefined} agent
 * @returns {string}
 */
function agentNameOf(agent) {
  return agent && 'name' in agent && typeof agent.name === 'string' ? agent.name : '';
}

/**
 * @param {object} deps
 * @param {{currentAgent: object|null, agentName?: string}} deps.state
 * @param {(id: string) => any} deps.getElement
 * @param {(path: string, init?: object) => Promise<any>} deps.api
 * @param {(text: string, opts?: { level?: 'info'|'error' }) => void} deps.flash
 * @param {(agent: object|null) => string|null} deps.avatarUrl
 * @param {object|null} [deps.cardBridge] 卡片宿主桥（通话中卡片渲染要用）
 * @param {{
 *   available?: boolean,
 *   requestMicPermission?: () => Promise<string>,
 *   startVoiceCall?: (input?: object) => Promise<boolean>,
 *   stopVoiceCall?: () => Promise<boolean>,
 *   setVoiceCallRoute?: (route: string) => Promise<boolean>,
 *   onVoiceCallHangup?: (handler: () => void) => (() => void) | void,
 *   onVoiceCallAudioFocusLost?: (handler: (info: { permanent?: boolean }) => void) => (() => void) | void,
 *   whenReady?: () => Promise<boolean>,
 * } | null} [deps.nativeBridge] 原生桥（保活、权限、路由；网页版为 null）
 * @param {(() => void) | null} [deps.ensureSocket] 确保主 /ws 已建连（首页直接进闲聊/通话时需主动触发）
 * @param {Document} deps.document
 * @param {() => Promise<{audio: any, socket: any, store: any, view: any, icons: any}>} [deps.loadCall] 通话模块加载器（测试注入用，缺省走动态 import）
 * @param {Function} [deps.renderCardImpl] 卡片渲染器（测试注入真实现用，缺省 card.js 的 renderCard）
 * @param {Function} [deps.renderCardByPathImpl] 按同源 URL 渲染的卡片渲染器（缺省 card.js 的 renderCardByPath）
 */
export function createCasualFeature({ state, getElement, api, flash, avatarUrl, cardBridge = null, nativeBridge = null, ensureSocket = null, document: doc, loadCall = loadCallModules, renderCardImpl = renderCard, renderCardByPathImpl = renderCardByPath }) {
  /** 通话与闲聊共用的卡片挂载器（懒建：没人看卡片就不装）。 */
  /** @type {ReturnType<typeof createCasualCardRenderer> | null} */
  let cardRenderer = null;
  const initialAgentId = agentIdOf(state.currentAgent);
  const client = createCasualClient({
    request: (path, init) => api(path, init),
    agentId: initialAgentId,
  });

  let badgeEl = null;
  let mounted = false;
  let badgeSeq = 0;

  /**
   * 闲聊条目里所有还在 pending 的审批 id。
   *
   * 宿主给某些工具审批不填顶层 agentId，只靠 agentId 匹配会漏单；
   * 聊天里能看到的 pending 条目就是最可靠的归属证据。
   * @param {{ entries?: readonly any[] } | null | undefined} state
   * @returns {string[]}
   */
  function pendingApprovalIdsOf(state) {
    const entries = state && Array.isArray(state.entries) ? state.entries : [];
    const ids = [];
    for (const entry of entries) {
      const item = entry && entry.item ? entry.item : null;
      if (!item || item.kind !== 'approval') continue;
      if (item.status && item.status !== 'pending') continue;
      const id = (typeof item.pendingDecisionId === 'string' && item.pendingDecisionId)
        || (typeof item.approvalId === 'string' && item.approvalId);
      if (id) ids.push(id);
    }
    return ids;
  }

  /** 已为之主动补拉过快照的 pending approval id：防每 4 秒轮询重复打 /api/pending-decisions。 */
  const syncedPendingIds = new Set();

  /** 通话是否处于非 idle 状态。 */
  function isCallActive() {
    return Boolean(call && typeof call.store.getState === 'function' && call.store.getState().phase !== 'idle');
  }

  /** 提交成功后要展示的那一刻反馈（`✓ 允许`）；由 onSettled 写入、onState 取走。 */
  /** @type {{ id: string, label: string } | null} */
  let pendingFeedback = null;

  /** 把当前审批队列推给通话层（无通话时什么也不做）。 */
  function pushApprovalsToCall() {
    if (!call || !call.view) return;
    const snapshot = approvals.snapshot();
    try {
      call.view.setApprovals({ items: snapshot.items, count: snapshot.count, busy: snapshot.busy === true });
    } catch {
      // 视图已销毁：忽略
    }
  }

  /**
   * 审批队列：闲聊与通话共用一份。
   *
   * 通话中的悬浮条和闲聊里的审批卡片都从这里拿数据；只认 host 下发的选项，
   * 提交走 `POST /api/pending-decisions/:kind/:id/answer`，surface 固定 mobile。
   */
  const approvals = createCasualApprovalStore({
    request: async (path, init = {}) => {
      // 宿主 api() 只接受字符串 body（内部直接塞进 fetch）
      const initAny = /** @type {Record<string, any>} */ (init);
      const rawBody = initAny.body;
      const payload = rawBody && typeof rawBody === 'object' ? JSON.stringify(rawBody) : rawBody;
      return api(path, payload === undefined ? init : { ...initAny, body: payload });
    },
    onState: (snapshot) => {
      // 通话层：悬浮条
      pushApprovalsToCall();
      // 闲聊层：队列一变就要重绘，否则水合完按钮永远刷不出来
      // （条目指纹只认文本/卡片，审批的活体状态不在其中）
      try {
        view.refreshApprovals();
      } catch {
        // 视图未就绪：忽略
      }
      // 提交成功后给通话层一段短暂的「✓ 已允许」反馈，再滑出或切下一条
      if (snapshot.count === 0 && pendingFeedback) {
        const feedback = pendingFeedback;
        pendingFeedback = null;
        if (call && call.view) {
          try {
            call.view.setApprovals({ items: [], count: 0, feedback });
          } catch {
            // 同上
          }
        }
      }
    },
    onNotice: (text, tone) => flash(text, { level: tone === 'warn' ? 'error' : 'info' }),
    onSettled: (decisionId, optionId, label) => {
      // 记下这一下的结果：队列清空时由 onState 取出，给通话层一个「✓ 已允许」
      if (optionId && label) pendingFeedback = { id: decisionId, label: `已${label.replace(/^已/, '')}` };
      // 别处批完了：把闲聊列表对一次账，让条目状态跟上
      void store.refresh();
    },
  });

  const view = createCasualView({
    document: doc,
    onSend: (text) => { void store.send(text); },
    onLoadEarlier: () => { void store.loadEarlier(); },
    // 视图传的是条目 id（服务端条目是 sourceEntryId），store 两种都认。
    // 必须把 Promise 递回去：View 要等结果才记账，失败才能重试。
    onMarkRead: (entryId) => store.markReadThrough(entryId),
    onOpenStickers: () => { stickers.open(); },
    onRetry: (entryId) => { void store.retry(entryId); },
    // 通话回执抽屉里的「保存到聊天」：成功由 store 就地更新列表，失败才 flash。
    onSaveCallCard: async ({ callId, cardId, callEntryId }) => store.saveCallCard({ callId, cardId, callEntryId }),
    // 顶栏拨号：懒加载整条通话链路后再拨；通话中则恢复到全屏。
    onStartCall: () => handleCallButton(),
    // 返回只关面板不够：还要停轮询，否则后台每 4 秒还在拉。
    onClose: () => close(),
    // 卡片条目交给共用挂载器：内联/包引用/降级都在它里面分好。
    // 返回值要透出去，视图层负责收集 dispose（否则桥注册与在途 HEAD 会泄漏）。
    renderCard: (card, mount) => getCardRenderer().mountCard(card, mount),
    // 闲聊里的审批卡片：拿活体决策（带选项）并把点击交给同一个审批队列。
    getPendingDecision: (approvalId) => approvals.get(approvalId),
    onAnswerApproval: (decisionId, optionId) => { void approvals.answer(decisionId, optionId); },
  });

  const stickers = createStickerPanel({
    document: doc,
    // 接口返回 { packs }，面板要数组，在这里解包。
    loadPacks: async () => {
      const res = await client.loadStickerPacks();
      return Array.isArray(res?.packs) ? res.packs : [];
    },
    onPick: (pick) => {
      const sticker = pick && 'sticker' in pick && pick.sticker ? pick.sticker : pick;
      if (!sticker || !('id' in sticker) || typeof sticker.id !== 'string' || !sticker.id) return;
      const stickerUrl = 'url' in sticker && typeof sticker.url === 'string' ? sticker.url : undefined;
      void store.send({ stickerId: sticker.id, stickerUrl });
    },
  });

  const store = createCasualStore({
    client,
    onState: (snapshot) => {
      if (!store.isOpen()) {
        updateBadge(snapshot.unread);
      } else {
        hideBadge();
      }
      // 先用条目自带的 pendingOptions/pendingDecisionKind 水合审批队列，再画视图：
      // 这样新审批条目一落地就有真按钮，绝不会先闪一句「已失效」。
      const activeAgentId = agentIdOf(state.currentAgent) || snapshot.agentId || '';
      const pendingIds = pendingApprovalIdsOf(snapshot);
      if (activeAgentId || pendingIds.length > 0) {
        approvals.setScope({ agentId: activeAgentId, knownApprovalIds: pendingIds });
      }
      approvals.ingestCasualEntries(snapshot.entries);
      // 清理已不在列表里的旧 id；若仍有条目自带信息不足而不在队列里的 pending id，补拉一次快照
      const livePendingSet = new Set(pendingIds);
      for (const oldId of [...syncedPendingIds]) {
        if (!livePendingSet.has(oldId)) syncedPendingIds.delete(oldId);
      }
      const needsSync = pendingIds.some((id) => !approvals.isPending(id) && !syncedPendingIds.has(id));
      if (needsSync && (store.isOpen() || isCallActive())) {
        for (const id of pendingIds) {
          if (!approvals.isPending(id)) syncedPendingIds.add(id);
        }
        void approvals.sync({ agentId: activeAgentId, knownApprovalIds: pendingIds });
      }
      view.setState({
        agentName: agentNameOf(state.currentAgent) || state.agentName || 'Hana',
        avatarUrl: avatarUrl(state.currentAgent),
        entries: snapshot.entries,
        hasMore: snapshot.hasMore,
        typing: snapshot.typing,
        unread: snapshot.unread,
        loading: snapshot.loading,
        loadingEarlier: snapshot.loadingEarlier,
        error: snapshot.error ? String(snapshot.error.message || snapshot.error) : null,
      });
    },
  });

  if (initialAgentId) {
    store.setAgentId(initialAgentId);
  }

  /* ---------------------------- 实时语音通话 ---------------------------- */

  /** 通话上下文（懒建）：null 表示还没点过电话，音频与协议模块也未下载。 */
  /** @type {{view: any, store: any, dispose: () => void} | null} */
  let call = null;
  let callStarting = false;

  /** cardId → 卡片渲染器的释放函数（hostBridge 解绑、卡片内部定时器都在里面）。 */
  const callCardDisposers = new Map();

  /**
   * 释放不再属于当前通话的卡片。
   * 卡片 wrapper 被摘掉不等于资源已释放：renderCard 持有的 hostBridge 注册与轮询定时器
   * 必须走它自己返回的 dispose，否则每通电话都会在桥里留下一条死通道。
   * @param {Set<string>|null} keep 保留的 cardId；缺省为全释放
   */
  function disposeCallCards(keep = null) {
    for (const [cardId, dispose] of callCardDisposers) {
      if (keep && keep.has(cardId)) continue;
      callCardDisposers.delete(cardId);
      try {
        dispose();
      } catch {
        // 单个卡片释放失败不能拦住整体清理
      }
    }
  }

  /**
   * 通话中卡片的渲染入口。
   *
   * 这里的 block 不是 interactive_card 事件：没有 session 上下文，走 cardController 会因
   * sessionId 为空直接退化成占位卡。所以直接交给 HTML 卡片渲染器。
   *
   * 注意 renderCard 返回的是 { node, iframe, dispose }，不是 DOM 节点：
   * 要挂 node，并把 dispose 收好（见 disposeCallCards）。
   */
  /**
   * 卡片渲染器（通话层 + 闲聊共用）。
   *
   * 输入只有「cardId / title / block」三种东西，内部自己分流：内联 code、卡片包引用、
   * 还是降级标题卡。此处在通话层只负责把 dispose 收好。
   */
  function getCardRenderer() {
    if (cardRenderer) return cardRenderer;
    cardRenderer = createCasualCardRenderer({
      document: doc,
      cardBridge,
      renderCard: /** @type {any} */ (renderCardImpl),
      renderCardByPath: /** @type {any} */ (renderCardByPathImpl),
    });
    return cardRenderer;
  }

  /**
   * 通话中卡片的渲染入口。
   *
   * 这里的 block 不是 interactive_card 事件：没有 session 上下文，走 cardController 会因
   * sessionId 为空直接退化成占位卡。所以直接交给卡片挂载器（内含包引用解析）。
   *
   * 注意渲染器返回的 dispose 要收好（见 disposeCallCards）：里面解桥注册、取消首帧定时器。
   */
  function renderCallCard(card, mount) {
    const handle = getCardRenderer().mountCard(card, mount);
    if (card && card.cardId) callCardDisposers.set(card.cardId, handle.dispose);
  }

  /** 原生桥下行事件：通知栏挂断与音频焦点丢失。返回取消订阅函数。 */
  function wireNativeVoiceCall(callStore) {
    if (!nativeBridge) return () => {};
    /** @type {Array<() => void>} */
    const offs = [];
    const on = (name, handler) => {
      if (typeof nativeBridge[name] !== 'function') return;
      try {
        const off = nativeBridge[name](handler);
        if (typeof off === 'function') offs.push(off);
      } catch {
        // 旧壳没有这个事件：不能因此拒绝通话
      }
    };

    on('onVoiceCallHangup', () => { void callStore.hangup('user'); });
    on('onVoiceCallAudioFocusLost', (info) => {
      if (info && info.permanent) {
        void callStore.hangup('user');
        flash('系统通话已接管音频，闲聊通话已挂断');
      } else {
        callStore.setMuted(true);
        flash('音频被其他应用占用，已自动静音');
      }
    });

    return () => {
      for (const off of offs) {
        try {
          off();
        } catch {
          // 关不掉也不影响其余清理
        }
      }
    };
  }

  /** 懒建通话上下文：视图、状态机、原生监听只建一份。 */
  async function ensureCall() {
    if (call) return call;
    const modules = await loadCall();

    const callView = modules.view.createCasualCallView({
      document: doc,
      icons: modules.icons,
      onHangup: () => { void call?.store.hangup('user'); },
      onMute: (muted) => call?.store.setMuted(muted),
      onCaptions: (open) => call?.store.setCaptionsOpen(open),
      onBargeInMode: (mode) => call?.store.setBargeInMode(mode),
      onRoute: (route) => call?.store.setAudioRoute(route),
      onCollapse: () => call?.store.setCollapsed(true),
      onExpand: () => call?.store.setCollapsed(false),
      onBargeIn: () => call?.store.triggerManualBargeIn(),
      onSelectCard: (index) => call?.store.setCardNavigation({ activeIndex: index }),
      onCardExpand: (expanded) => call?.store.setCardNavigation({ expanded }),
      onSaveCard: (cardId) => { void saveCallCard(cardId); },
      renderCard: renderCallCard,
      // 悬浮审批条上的点击：提交后由审批队列自己推进下一条
      onAnswerApproval: (decisionId, optionId) => { void approvals.answer(decisionId, optionId); },
      // 通话层自己发的都是中性提醒（防误打断已开、对方挂断等），不能当红色报错
      onNotice: (text) => flash(text, { level: 'info' }),
    });
    doc.body.appendChild(callView.root);

    const callStore = modules.store.createCallStore({
      client,
      openSocket: modules.socket.openCasualCallSocket,
      createAudio: modules.audio.createCallAudioEngine,
      // 不能按「此刻 available」把桥锁死成 null：冷启动时原生端口还在握手，
      // 这 3 秒内拨号会永久失去保活与听筒。桥内部自己会等 ready / 超时降级。
      nativeBridge,
      storage: globalThis.localStorage ?? null,
      onState: (snapshot) => {
        callView.setState(snapshot);
        view.setState({ callActive: snapshot.phase !== 'idle' });
        if (snapshot.phase === 'idle') {
          disposeCallCards();
        } else {
          disposeCallCards(new Set(snapshot.cards.map((entry) => entry.cardId)));
        }
      },
      onCallEnded: () => {
        // 通话结束服务端会落一条回执：立刻对一次账，不用等下一轮轮询
        void store.refresh();
      },
      // 错误提示统一走这里（一次性），不要再在 onState 里报，否则每个快照都会闪一次
      // 只有 warn 才是真问题；info 类提示（对方挂断、时长上限）不该红着脸常驻
      onNotice: (text, tone) => flash(text, { level: tone === 'warn' ? 'error' : 'info' }),
    });

    // 听筒按钮只在原生桥真正就绪后出现；握手没完成就先等，超时则一直隐藏
    if (nativeBridge && typeof nativeBridge.whenReady === 'function') {
      Promise.resolve(nativeBridge.whenReady())
        .then((ok) => callView.setNativeBridgeAvailable(ok === true))
        .catch(() => callView.setNativeBridgeAvailable(false));
    } else {
      callView.setNativeBridgeAvailable(nativeBridge?.available === true);
    }

    const offNative = wireNativeVoiceCall(callStore);

    call = {
      view: callView,
      store: callStore,
      dispose: () => {
        offNative();
        callStore.dispose();
        disposeCallCards();
        callView.destroy();
      },
    };
    return call;
  }

  /** 保存通话中的卡片到聊天：成功就地标记，失败提示。 */
  async function saveCallCard(cardId) {
    const ctx = call;
    if (!ctx) return;
    const snapshot = ctx.store.getState();
    ctx.view.setCardSaving(cardId, true);
    try {
      const result = await store.saveCallCard({
        callId: snapshot.callId || '',
        cardId,
        callEntryId: undefined,
      });
      if (result && result.ok) {
        ctx.store.markCardSaved(cardId);
      } else if (!(result && result.stale)) {
        flash('保存失败，稍后再试');
      }
    } catch {
      flash('保存失败，稍后再试');
    } finally {
      ctx.view.setCardSaving(cardId, false);
    }
  }

  /**
   * 顶栏电话按钮的唯一入口：没通话就拨号，通话中（含收在胶囊里）就回到全屏。
   * 直接调 startCall 会撞上 busy 什么也不发生，用户会以为按钮坏了。
   */
  function handleCallButton() {
    const active = call && typeof call.store.getState === 'function'
      ? call.store.getState().phase !== 'idle'
      : false;
    if (active) {
      call.store.setCollapsed(false);
      return;
    }
    void startCall();
  }

  /** 顶栏拨号：懒加载 → 状态机拨号 → 缺口弹窗。 */
  async function startCall() {
    if (callStarting) return;
    const agentId = agentIdOf(state.currentAgent);
    if (!agentId) {
      flash('还没选好助手，稍等再试');
      return;
    }
    callStarting = true;
    try {
      const ctx = await ensureCall();
      const result = await ctx.store.startCall({
        agentId,
        agentName: agentNameOf(state.currentAgent) || state.agentName || '助手',
        avatarUrl: avatarUrl(state.currentAgent) || '',
      });
      if (result.ok) {
        // 确保主 /ws 已建连：实时 pending_decision_upserted 走 /ws，不走 /ws/call
        if (typeof ensureSocket === 'function') ensureSocket();
        // 通话一开始就把待决队列限定到这个助手并对一次账：
        // 通话里助手一旦调工具要授权，悬浮条要能立刻弹出来。
        approvals.setScope({ agentId, knownApprovalIds: pendingApprovalIdsOf(store.getState()) });
        void approvals.sync({ agentId });
        // sync 无变更时不会 emit；这里主动推一次，避免拨号前已水合的待决不弹
        pushApprovalsToCall();
        return;
      }
      const snapshot = ctx.store.getState();
      if (result.reason === 'missing_capability') {
        ctx.view.showCapabilityDialog(snapshot.missingCapabilities || []);
      }
      // 其余失败已由状态机的 onNotice 报过一次，这里再 flash 就成了连报两道
    } catch {
      flash('通话模块加载失败，请检查网络后重试');
    } finally {
      callStarting = false;
    }
  }

  /**
   * 通话层的返回键，比闲聊面板更外一层（app.js 优先调用）。
   * 逐层收起卡片全屏 → 通话全屏层 → 能力弹窗；任何一层都不挂断。
   */
  function backCallLayer() {
    if (!call) return false;
    const snapshot = call.store.getState();
    if (snapshot.cardExpanded === true) {
      call.store.setCardNavigation({ expanded: false });
      return true;
    }
    if (call.view.isOverlayOpen()) {
      call.store.setCollapsed(true);
      return true;
    }
    if (call.view.isCapabilityOpen()) {
      call.view.hideCapabilityDialog();
      return true;
    }
    return false;
  }

  /** 拉一次样式包的 showCallButton：失败按「允许」处理，不因样式接口抖动把入口藏掉。 */
  async function refreshCallButtonFlag() {
    const agentId = agentIdOf(state.currentAgent);
    if (!agentId) return;
    try {
      const style = await client.loadStyle();
      if (agentIdOf(state.currentAgent) !== agentId) return;
      view.setState({ showCallButton: style?.showCallButton !== false });
    } catch {
      view.setState({ showCallButton: true });
    }
  }

  /** 挂断并拆掉通话上下文：换 Agent / 登出时调，麦克风与原生服务必须释放。 */
  function disposeCall() {
    const ctx = call;
    call = null;
    if (!ctx) return;
    try {
      ctx.dispose();
    } catch {
      // 拆不干净也不能拦住登出
    }
    view.setState({ callActive: false });
  }

  function hideBadge() {
    if (!badgeEl) return;
    badgeEl.hidden = true;
    badgeEl.textContent = '';
  }

  function updateBadge(unread) {
    if (!badgeEl) return;
    const n = Number(unread) || 0;
    if (n <= 0) {
      hideBadge();
      return;
    }
    badgeEl.textContent = n > 9 ? '9+' : String(n);
    badgeEl.hidden = false;
  }

  /** 入口按钮上的未读角标：只靠 summary 一个请求，失败就安静隐藏。 */
  async function refreshBadge() {
    const dot = badgeEl;
    const agentId = agentIdOf(state.currentAgent);
    if (!dot) return;
    if (!agentId) {
      hideBadge();
      return;
    }
    const mySeq = ++badgeSeq;
    try {
      client.setAgentId(agentId);
      const summary = await client.loadSummary();
      if (mySeq !== badgeSeq || agentIdOf(state.currentAgent) !== agentId) return;
      if (store.isOpen()) {
        hideBadge();
        return;
      }
      updateBadge(summary?.unread);
    } catch {
      if (mySeq === badgeSeq && agentIdOf(state.currentAgent) === agentId) {
        hideBadge();
      }
    }
  }

  /** 打开闲聊：先把当前助手同步给数据层，再开视图。 */
  function open() {
    const agentId = agentIdOf(state.currentAgent);
    if (!agentId) {
      flash('还没选好助手，稍等再试');
      return;
    }
    if (store.getState().agentId !== agentId) {
      // 换人时旧连接要先收掉，否则旧 agent 的轮询会盖到新界面上
      store.close();
      store.setAgentId(agentId);
    }
    view.open();
    void store.open();
    hideBadge();
    // 从首页直接进闲聊时主会话尚未建立，主动把 /ws 拉起来以接收实时消息与待决审批推送。
    if (typeof ensureSocket === 'function') ensureSocket();
    // 打开闲聊时把待决队列限定到这个助手并水合一次：
    // 之前待决的卡片授权就在条目里，没拉到快照的话按钮会缺选项。
    approvals.setScope({ agentId, knownApprovalIds: pendingApprovalIdsOf(store.getState()) });
    void approvals.sync({ agentId });
    // 样式包可能禁用通话入口：进来时对一次，失败按允许处理。
    void refreshCallButtonFlag();
  }

  function close() {
    store.close();
    view.close();
  }

  /**
   * 宿主在同一个 WS 上推 casual_* 事件，这里接住并返回 true，调用方就不再往下传。
   * 不是闲聊事件返回 false，让调用方继续走会话路由。
   */
  function handleSocketMessage(ev) {
    if (!ev || typeof ev.type !== 'string' || !ev.type.startsWith('casual_')) return false;
    store.applyEvent(ev);
    return true;
  }

  /**
   * WS 连上时把轮询放宽，断开时收回。
   *
   * 重连后不能只改间隔就完事：断线期间漏掉的推送没人补，面板开着也要等一个 30 秒兜底轮询，
   * 面板关着则根本没有轮询。所以连上时如果面板是开的，立刻对一次账（refresh 自带单飞，
   * 正在加载时直接复用它）。对账没结束前不放宽间隔，避免「刚连上就放宽、账还没对」的窗口。
   */
  function setSocketLive(ready) {
    if (!ready) {
      store.setPollMs(POLL_MS_OFFLINE);
      return;
    }
    if (!store.isOpen()) {
      store.setPollMs(POLL_MS_LIVE);
      if (isCallActive()) {
        const activeAgentId = agentIdOf(state.currentAgent);
        if (activeAgentId) void approvals.sync({ agentId: activeAgentId });
      }
      return;
    }
    // 重连回来把待决审批也顺手对一次账，补上断线期间漏掉的推送
    const liveAgentId = agentIdOf(state.currentAgent);
    if (liveAgentId) void approvals.sync({ agentId: liveAgentId, knownApprovalIds: pendingApprovalIdsOf(store.getState()) });
    // 对账没成功就不算「已对完账」：保持收紧的间隔，下一轮早点重试。
    store.refresh().then(
      (ok) => store.setPollMs(ok === false ? POLL_MS_OFFLINE : POLL_MS_LIVE),
      () => store.setPollMs(POLL_MS_OFFLINE),
    );
  }

  /** 换助手：视图和轮询先收掉，角标按新助手重拉。 */
  function setAgent() {
    // 通话先挂断并拆掉：旧助手的麦克风与前台服务不能带到新会话。
    disposeCall();
    // 旧助手的待决审批也不能带到新会话里
    syncedPendingIds.clear();
    approvals.reset();
    view.close();
    // 旧草稿是写给旧助手的，不能带到新会话里。
    view.reset();
    store.close();
    const agentId = agentIdOf(state.currentAgent);
    if (agentId) {
      client.setAgentId(agentId);
      store.setAgentId(agentId);
    }
    void refreshBadge();
  }

  /**
   * 在头部按钮组里插一个闲聊入口。
   * 不写死在 index.html 里，是为了不让布局与这个功能耦合；
   * 容器优先用 #homeHeadActions，没有才退回锚点的父节点（假 DOM / 老页面）。
   */
  function mount() {
    if (mounted) return;
    const headActions = getElement('homeHeadActions');
    const anchor = getElement('btnSearch') || getElement('btnRefresh');
    const holder = headActions || (anchor ? anchor.parentNode : null);
    if (!holder || typeof doc.createElement !== 'function') return;

    const btn = doc.createElement('button');
    btn.className = headActions ? 'icon-btn liquid-btn liquid-pill-btn casual-entry-btn' : 'icon-btn liquid-btn';
    btn.id = 'btnCasual';
    btn.title = '闲聊';
    btn.setAttribute('aria-label', '闲聊');
    btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" /></svg>';
    if (headActions) {
      const label = doc.createElement('span');
      label.className = 'casual-entry-label';
      label.textContent = '闲聊';
      btn.appendChild(label);
    }
    const dot = doc.createElement('span');
    dot.className = 'casual-dot';
    dot.hidden = true;
    // 直接留引用：不靠 querySelector 回查（假 DOM 对隐藏节点的选择行为不一定一致）。
    badgeEl = dot;
    btn.appendChild(dot);
    btn.addEventListener('click', () => open());
    if (anchor && anchor.parentNode === holder) holder.insertBefore(btn, anchor);
    else holder.appendChild(btn);
    mounted = true;
  }

  function back() {
    // 通话层（卡片全屏 / 全屏通话层 / 能力弹窗）比闲聊面板更外一层。
    if (backCallLayer()) return true;
    if (stickers && typeof stickers.isOpen === 'function' && stickers.isOpen()) {
      stickers.close();
      return true;
    }
    // 通话记录抽屉比闲聊面板更内层：先关抽屉，不能一下子退出闲聊。
    if (view && typeof view.isCallDrawerOpen === 'function' && view.isCallDrawerOpen()) {
      view.closeCallDrawer();
      return true;
    }
    if (store.isOpen()) {
      close();
      return true;
    }
    return false;
  }

  function reset() {
    badgeSeq++;
    // 登出 / 切换账号：通话必须真正挂断，麦克风与原生前台服务都要停。
    disposeCall();
    // 待决审批与登录态绑定，登出必须清空（含已答缓存）
    syncedPendingIds.clear();
    approvals.reset();
    if (stickers && typeof stickers.reset === 'function') {
      stickers.reset();
    } else if (stickers && typeof stickers.isOpen === 'function' && stickers.isOpen()) {
      stickers.close();
    }
    close();
    hideBadge();
    store.reset?.();
    // 登出后输入框、已读去重、节流都不属于下一段会话。
    view.reset();
  }

  return {
    mount,
    open,
    close,
    reset,
    back,
    /** 只处理通话层（比闲聊面板更外一层）：app.js 的返回键优先调它。 */
    backCallLayer,
    isOpen: () => store.isOpen(),
    isCallActive,
    handleSocketMessage,
    setSocketLive,
    setAgent,
    refreshBadge,
    /** 待决审批事件（app.js 的 event-router 旁听转发）：实时入队。 */
    onPendingDecisionEvent: (ev) => { approvals.handleEvent(ev); },
    /** 待决审批队列（测试与调试用）。 */
    getApprovalsForTest: () => approvals,
    /** 测试与调试用：拿到底层状态机，不给业务用。 */
    getStore: () => store,
    /** 测试与调试用：通话上下文（未拨号时为 null），不给业务用。 */
    getCallForTest: () => call,
  };
}
