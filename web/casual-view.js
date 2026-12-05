/* web/casual-view.js — Hana 宿主闲聊（Casual Chat）视图层
 *
 * 独立于沉浸式/Serene 聊天渲染器，专为轻量高频的私聊场景设计。
 * 气泡紧凑轻量，针对平板与横屏高分屏优化首屏密度与阅读体验。
 *
 * 契约：
 *   createCasualView({ document, onSend, onLoadEarlier, onMarkRead, onOpenStickers, onRetry, onClose })
 *   -> { setState, open, close, reset, isOpen, destroy, scrollToLatest }
 *
 * onMarkRead 可以返回 Promise<boolean>：View 等结果再记账，失败（false / reject）不记账，
 * 下一次状态更新会重试。返回 undefined 的同步实现按老语义「调用即记账」。
 */

import { createScrollPin } from './scroll-pin.js';
import { createSvgIcon } from './ui-icons.js';

/** 5分钟的时间戳毫秒差，用于连续消息的时间分隔 */
const FIVE_MINUTES_MS = 5 * 60 * 1000;

/** 加载更早历史的节流间隔（毫秒） */
const LOAD_EARLIER_THROTTLE_MS = 300;

/**
 * 格式化相对时间：刚刚 / n 分钟前 / HH:mm / 昨天 HH:mm / MM-DD HH:mm
 * @param {number|string|Date} timestamp
 * @param {number} [now]
 * @returns {string}
 */
function formatCasualTime(timestamp, now = Date.now()) {
  if (!timestamp) return '';
  const date = typeof timestamp === 'number' ? new Date(timestamp) : new Date(String(timestamp));
  const time = date.getTime();
  if (Number.isNaN(time)) return '';

  const nowDate = new Date(now);
  const diffMs = now - time;
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);

  // 1分钟内
  if (diffMin < 1 && diffSec >= 0) {
    return '刚刚';
  }
  // 60分钟内
  if (diffMin < 60 && diffMin >= 1) {
    return `${diffMin}分钟前`;
  }

  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;

  // 同一天
  const isSameDay =
    date.getFullYear() === nowDate.getFullYear() &&
    date.getMonth() === nowDate.getMonth() &&
    date.getDate() === nowDate.getDate();

  if (isSameDay) {
    return hhmm;
  }

  // 昨天
  const yesterday = new Date(nowDate);
  yesterday.setDate(nowDate.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();

  if (isYesterday) {
    return `昨天 ${hhmm}`;
  }

  // 同一年
  const isSameYear = date.getFullYear() === nowDate.getFullYear();
  const mmdd = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

  if (isSameYear) {
    return `${mmdd} ${hhmm}`;
  }

  // 跨年
  return `${date.getFullYear()}-${mmdd} ${hhmm}`;
}

/**
 * 格式化文件大小为易读形式
 * @param {number} bytes
 * @returns {string}
 */
function formatFileSize(bytes) {
  if (typeof bytes !== 'number' || Number.isNaN(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 通话时长：不足 1 小时显示 `MM:SS`，1 小时以上显示 `H:MM:SS`。
 *
 * 负数与非数字按 0 处理（宿主还没回 durationMs 时就是这个）。
 *
 * @param {number} ms
 * @returns {string}
 */
export function formatCallDuration(ms) {
  const totalSeconds = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/**
 * 闲聊条目里的 item（各 kind 的并集）。
 *
 * 定义在模块级而不是工厂内部：模块级的渲染辅助函数（如 callReceiptSubtitle）也要用它。
 *
 * @typedef {object} CasualItem
 * @property {string} [kind]
 * @property {string} [text]
 * @property {string} [url]
 * @property {string} [note]
 * @property {string} [title]
 * @property {unknown} [block]
 * @property {string} [name]
 * @property {string} [mime]
 * @property {number} [size]
 * @property {string} [status]
 * @property {string} [detail]
 * @property {string} [cardId]
 * @property {string} [approvalId]
 * @property {string} [pendingDecisionId]
 * @property {string} [callId]
 * @property {number} [durationMs]
 * @property {string} [summaryStatus]
 * @property {string} [shortSummary]
 * @property {string} [detailSummary]
 * @property {Array<{ role: string, text: string, interrupted?: boolean, at?: string }>} [turns]
 * @property {Array<{ cardId: string, title: string, block?: unknown, savedToChat?: boolean }>} [cards]
 */

/** 审批状态的中文显示：英文码进来译成中文，已是中文的原样透传。 */
const APPROVAL_STATUS_TEXT = {
  pending: '待确认',
  approved: '已允许',
  denied: '已拒绝',
  expired: '已过期',
};

/**
 * 通话回执的副行文案：后台摘要还在生成时先给「整理中…」，不假装有内容。
 * @param {CasualItem|null|undefined} item
 * @returns {string}
 */
function callReceiptSubtitle(item) {
  if (item && item.summaryStatus === 'pending') return '整理中…';
  if (item && typeof item.shortSummary === 'string' && item.shortSummary) return item.shortSummary;
  return '通话记录';
}

/**
 * 创建并初始化闲聊视图
 * @param {object} options
 * @param {Document} [options.document]
 * @param {(text: string) => void} [options.onSend]
 * @param {() => void} [options.onLoadEarlier]
 * @param {(entryId: string|number) => (void|boolean|Promise<boolean>)} [options.onMarkRead]
 * @param {() => void} [options.onOpenStickers]
 * @param {(clientMessageId: string|number) => void} [options.onRetry]
 * @param {(input: {callId: string, cardId: string, callEntryId?: string}) => Promise<any>|void} [options.onSaveCallCard]
 * @param {(card: { cardId?: string, title?: string, block?: unknown }, mount: HTMLElement) => ({ dispose?: () => void } | void)} [options.renderCard]
 *   卡片条目渲染器；缺省时降级成干净标题卡（绝不把 block 序列化成 JSON）
 * @param {(approvalId: string) => ({ id: string, title: string, options: Array<{ id: string, label: string, primary?: boolean }> } | null)} [options.getPendingDecision]
 *   审批条目的活体决策（带选项）；拿不到就只显示状态，不留死按钮
 * @param {(decisionId: string, optionId: string) => void} [options.onAnswerApproval] 提交审批选项
 * @param {() => void} [options.onStartCall] 顶栏拨号按钮（样式包禁用时不显示，见 setState 的 showCallButton）
 * @param {() => void} [options.onClose]
 */
export function createCasualView({
  document = globalThis.document,
  onSend,
  onLoadEarlier,
  onMarkRead,
  onOpenStickers,
  onSaveCallCard,
  onRetry,
  onStartCall,
  onClose,
  renderCard,
  getPendingDecision,
  onAnswerApproval,
} = {}) {
  if (!document) {
    throw new Error('createCasualView: document is required');
  }

  // 内部状态
  let _isOpen = false;
  let _state = {
    agentName: '',
    avatarUrl: '',
    entries: [],
    hasMore: false,
    typing: false,
    unread: 0,
    loading: false,
    loadingEarlier: false,
    error: null,
    stylePackId: null,
    /** 样式包显式禁用才隐藏；缺省（undefined）视为允许。 */
    showCallButton: undefined,
    /** 通话进行中：按钮点亮，避免用户以为没拨出去。 */
    callActive: false,
  };

  // 已确认上报成功的条目 id。失败不记，否则一次网络抖动就把这条永久挡住（store 还能重试）。
  const _markedReadIds = new Set();
  // 正在上报中的条目 id：状态更新可能连着来几次，同一条不要并发发请求。
  const _markReadInFlight = new Set();
  // 上报代次：reset / 换 Agent 时推进，旧请求回来不许把上一段会话的 id 记回来。
  let _readGen = 0;
  let _lastLoadEarlierTime = 0;
  /** 上一次渲染时列表最旧一条（顶部那条）的 id，用来认出「前面插进了更早的一页」。 */
  let _renderedFirstId = null;
  /** 重建后程序归位到的 scrollTop。位置恰好是这个值的那次 scroll 不是用户滚的。 */
  let _restoredTop = null;
  /** 上一次真正重建列表时的条目指纹；相同就跳过重建（轮询不能把卡片重载）。 */
  let _renderedSignature = '';
  /** cardId/entryId → 卡片渲染器的 dispose：重建前/重置/销毁必须全部放掉。 */
  const mountedCardDisposers = new Map();

  /** 把所有已挂载的卡片释放干净（桥注册、在途请求、内部定时器）。 */
  function disposeMountedCards() {
    for (const [key, dispose] of mountedCardDisposers) {
      try {
        dispose();
      } catch {
        // 释放失败不能拦住列表清理
      }
      mountedCardDisposers.delete(key);
    }
  }

  /** 当前打开的通话记录抽屉（只记 id，内容每次按 callId 现取，摘要热更新不用特殊处理）。 */
  let _openCallId = null;
  let _openCallEntryId = null;
  /** 在途保存中的卡片键 `${callId}:${cardId}`：防连点，不重复发请求。 */
  const _savingCards = new Set();

  /* ---------------------------- 构建 DOM 树 ---------------------------- */

  const root = document.createElement('div');
  root.className = 'casual-view';
  root.hidden = true;

  // 1. 顶部导航栏
  const header = document.createElement('div');
  header.className = 'casual-header';

  const backBtn = document.createElement('button');
  backBtn.className = 'casual-header-back icon-btn liquid-btn';
  backBtn.type = 'button';
  backBtn.title = '返回';
  backBtn.setAttribute('aria-label', '返回');
  backBtn.appendChild(createSvgIcon(document, 'arrow-left', { width: 19, height: 19 }));

  const titleEl = document.createElement('div');
  titleEl.className = 'casual-header-title';
  titleEl.textContent = '闲聊';

  const stickerBtn = document.createElement('button');
  stickerBtn.className = 'casual-composer-sticker casual-header-sticker';
  stickerBtn.type = 'button';
  stickerBtn.title = '打开表情包';
  stickerBtn.setAttribute('aria-label', '打开表情包');
  stickerBtn.appendChild(createSvgIcon(document, 'smile', { width: 18, height: 18 }));

  const headerSpacer = document.createElement('span');
  headerSpacer.className = 'casual-header-spacer';
  headerSpacer.setAttribute('aria-hidden', 'true');

  // 顶栏右侧的语音通话入口。默认隐藏，setState 收到 showCallButton !== false 才放出来，
  // 这样样式包想关掉通话功能时不需要改这里。
  const callBtn = document.createElement('button');
  callBtn.className = 'casual-header-call icon-btn liquid-btn';
  callBtn.type = 'button';
  callBtn.title = '打语音电话';
  callBtn.setAttribute('aria-label', '打语音电话');
  callBtn.appendChild(createSvgIcon(document, 'phone', { width: 18, height: 18 }));
  callBtn.hidden = true;
  callBtn.addEventListener('click', () => {
    if (typeof onStartCall === 'function') onStartCall();
  });

  header.appendChild(backBtn);
  header.appendChild(titleEl);
  header.appendChild(headerSpacer);
  header.appendChild(callBtn);

  // 2. 错误信息条（挂在顶部栏下方）
  const errorBar = document.createElement('div');
  errorBar.className = 'casual-error-bar';
  errorBar.hidden = true;

  // 3. 消息滚动容器与列表
  const messagesWrap = document.createElement('div');
  messagesWrap.className = 'casual-messages';

  // 顶部「加载更早历史」指示器
  const loadingEarlierEl = document.createElement('div');
  loadingEarlierEl.className = 'casual-loading-earlier';
  loadingEarlierEl.hidden = true;
  loadingEarlierEl.textContent = '正在加载更早消息…';

  // 首屏骨架屏
  const skeletonEl = document.createElement('div');
  skeletonEl.className = 'casual-skeleton';
  skeletonEl.hidden = true;
  for (let i = 0; i < 4; i += 1) {
    const sRow = document.createElement('div');
    sRow.className = `casual-skeleton-row casual-skeleton-row--${i % 2 === 0 ? 'agent' : 'user'}`;
    const sBubble = document.createElement('div');
    sBubble.className = 'casual-skeleton-bubble';
    sRow.appendChild(sBubble);
    skeletonEl.appendChild(sRow);
  }

  // 空态：加载完了但一条消息都没有时给一句话，别让用户对着一片白。
  const emptyEl = document.createElement('div');
  emptyEl.className = 'casual-empty';
  emptyEl.hidden = true;
  emptyEl.textContent = '还没有消息';

  // 消息列表实体
  const listEl = document.createElement('div');
  listEl.className = 'casual-list';

  /** 贴底规则与聊天主界面共用一份（web/scroll-pin.js），阈值沿用闲聊原来的 48。 */
  const scrollPin = createScrollPin({ element: messagesWrap, threshold: 48 });

  /**
   * 消息视口尺寸变了就按现有贴底意图重跟一次。
   *
   * 键盘弹起时闲聊面板会变矮：--kb 抬高面板，或者 Android 直接把布局视口缩小。
   * 两种路径对这里都是同一件事——messagesWrap 的 clientHeight 少一截，
   * 而滚动位置还停在旧的底部，最新一条被推到可见区下方。
   * 所以只观察「尺寸变了」这个事实，不重算键盘高度、不自己判贴底：
   * 贴不贴底仍然由 scrollPin 记住的用户意图决定，翻历史的人不会被拽到底。
   */
  const ResizeObserverCtor = typeof globalThis.ResizeObserver === 'function' ? globalThis.ResizeObserver : null;
  const resizeObserver = ResizeObserverCtor
    ? new ResizeObserverCtor(() => {
      if (!_isOpen) return;
      scrollPin.follow();
    })
    : null;
  resizeObserver?.observe(messagesWrap);

  // 末尾「对方正在输入…」指示器
  const typingEl = document.createElement('div');
  typingEl.className = 'casual-typing';
  typingEl.hidden = true;
  const dotsEl = document.createElement('span');
  dotsEl.className = 'casual-typing-dots';
  for (let i = 0; i < 3; i += 1) {
    const dot = document.createElement('span');
    dot.className = 'casual-typing-dot';
    dotsEl.appendChild(dot);
  }
  const typingText = document.createElement('span');
  typingText.className = 'casual-typing-text';
  typingText.textContent = '对方正在输入…';
  typingEl.appendChild(dotsEl);
  typingEl.appendChild(typingText);

  messagesWrap.appendChild(loadingEarlierEl);
  messagesWrap.appendChild(skeletonEl);
  messagesWrap.appendChild(emptyEl);
  messagesWrap.appendChild(listEl);
  messagesWrap.appendChild(typingEl);

  // 4. 底部输入区
  const composer = document.createElement('div');
  composer.className = 'casual-composer';

  const inputEl = document.createElement('input');
  inputEl.className = 'casual-input';
  inputEl.type = 'text';
  inputEl.placeholder = '输入消息…';
  inputEl.setAttribute('aria-label', '输入闲聊内容');

  const sendBtn = document.createElement('button');
  sendBtn.className = 'casual-send-btn';
  sendBtn.type = 'button';
  sendBtn.textContent = '发送';

  composer.appendChild(stickerBtn);
  composer.appendChild(inputEl);
  composer.appendChild(sendBtn);

  // 组装根节点并追加到 body
  root.appendChild(header);
  root.appendChild(errorBar);
  root.appendChild(messagesWrap);
  root.appendChild(composer);

  // 5. 通话记录抽屉（遮罩 + 底部上滑 sheet）
  const drawerMask = document.createElement('div');
  drawerMask.className = 'casual-call-drawer-mask';
  drawerMask.hidden = true;

  const drawerEl = document.createElement('div');
  drawerEl.className = 'casual-call-drawer';
  drawerEl.hidden = true;
  drawerEl.setAttribute('role', 'dialog');
  drawerEl.setAttribute('aria-modal', 'true');
  drawerEl.setAttribute('aria-label', '通话记录');

  drawerMask.addEventListener('click', () => {
    closeCallDrawer();
  });

  root.appendChild(drawerMask);
  root.appendChild(drawerEl);

  if (document.body) {
    document.body.appendChild(root);
  }

  /* ---------------------------- 事件监听与交互 ---------------------------- */

  function handleSend() {
    const val = (inputEl.value || '').trim();
    if (!val) return;
    inputEl.value = '';
    // 自己发的那条一定要看到，哪怕刚才正在翻上面的历史。
    scrollPin.reset();
    onSend?.(val);
  }

  backBtn.addEventListener('click', () => {
    onClose?.();
  });

  stickerBtn.addEventListener('click', () => {
    onOpenStickers?.();
  });

  sendBtn.addEventListener('click', () => {
    handleSend();
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      handleSend();
    }
  });

  // 滚动监听：到顶附近触发 onLoadEarlier，并检查未读已读标记
  function handleScroll() {
    if (!_isOpen) return;

    // 「贴着底」交给 scroll-pin：它认得出哪次 scroll 是程序滚底、哪次是用户自己翻。
    scrollPin.onScroll();

    // 重建后的位置恢复也会抛一次 scroll：位置正是我们刚写下去的那个值，就不是用户到顶，
    // 不能据此再触发一次「加载更早」（否则每轮轮询都会多补一页）。
    const fromRestore = _restoredTop !== null && messagesWrap.scrollTop === _restoredTop;
    _restoredTop = null;

    // 检查滚动到顶部附近
    if (!fromRestore && messagesWrap.scrollTop <= 40 && _state.hasMore && !_state.loadingEarlier) {
      const now = Date.now();
      if (now - _lastLoadEarlierTime >= LOAD_EARLIER_THROTTLE_MS) {
        _lastLoadEarlierTime = now;
        onLoadEarlier?.();
      }
    }

    // 检查未读状态标记
    checkMarkRead();
  }

  messagesWrap.addEventListener('scroll', handleScroll);
  // 图片/贴纸异步撑高会把视口顶上去，用捕获阶段统一接住。
  listEl.addEventListener('load', handleMediaLoad, true);
  // 通话回执的点击统一委托在这里：列表每次重建会换掉子节点，挂在 listEl 上才不会丢。
  listEl.addEventListener('click', handleListClick);

  /* ---------------------------- 未读已读逻辑 ---------------------------- */

  function checkMarkRead() {
    if (!_isOpen || !_state.unread || _state.unread <= 0) return;
    const entries = _state.entries || [];
    if (!entries.length) return;

    // 最早未读条目的位置：从末尾往前数 unread 条
    const firstUnreadIndex = Math.max(0, entries.length - _state.unread);
    const firstUnreadEntry = entries[firstUnreadIndex];
    if (!firstUnreadEntry || firstUnreadEntry.id === undefined) return;

    const entryId = firstUnreadEntry.id;
    if (_markedReadIds.has(entryId) || _markReadInFlight.has(entryId)) return;

    // 记账必须等结果：以前是先记账再调用，失败一次这个 id 就永久作废，
    // 而 store 的失败分支本来是会重试的。现在只有确认成功才记；回调没返回
    // Promise 时（同步实现）保持老语义，避免把同步调用方变成每次都重发。
    const result = onMarkRead?.(entryId);
    if (!result || typeof result !== 'object' || typeof result.then !== 'function') {
      _markedReadIds.add(entryId);
      return;
    }

    const generation = _readGen;
    _markReadInFlight.add(entryId);
    Promise.resolve(result).then(
      (ok) => {
        _markReadInFlight.delete(entryId);
        if (generation !== _readGen) return; // 期间 reset 过，别把旧上下文的 id 记回来
        if (ok === false) return; // 没上报成功：下一次 setState / 滚动会再试
        _markedReadIds.add(entryId);
      },
      () => {
        _markReadInFlight.delete(entryId);
      },
    );
  }

  /* ---------------------------- 渲染逻辑 ---------------------------- */

  /**
   * 渲染单个消息气泡内部的内容（严格防注入，采用 textContent）
   * @param {CasualItem} item
   * @param {{ id?: string|number }} [entry] 整条闲聊条目（系统回执需要行号/actor 等外层信息）
   * @returns {{ element: HTMLElement, transparentBubble?: boolean, isSystem?: boolean }}
   */
  function renderItemContent(item, entry) {
    const kind = item?.kind;
    const wrap = document.createElement('div');
    wrap.className = `casual-item casual-item--${kind || 'unknown'}`;

    switch (kind) {
      case 'text': {
        const textNode = document.createElement('div');
        textNode.className = 'casual-text';
        textNode.textContent = item?.text || '';
        wrap.appendChild(textNode);
        return { element: wrap, transparentBubble: false };
      }

      case 'sticker': {
        const stickerWrap = document.createElement('div');
        stickerWrap.className = 'casual-sticker';
        const img = document.createElement('img');
        img.className = 'casual-sticker-img';
        img.src = item?.url || '';
        img.alt = item?.note || '表情';
        stickerWrap.appendChild(img);
        wrap.appendChild(stickerWrap);
        return { element: wrap, transparentBubble: true };
      }

      case 'image': {
        const imgWrap = document.createElement('div');
        imgWrap.className = 'casual-image-wrap';
        const img = document.createElement('img');
        img.className = 'casual-image';
        img.src = item?.url || '';
        img.alt = '图片';
        imgWrap.appendChild(img);
        wrap.appendChild(imgWrap);
        return { element: wrap, transparentBubble: false };
      }

      case 'card': {
        const cardBox = document.createElement('div');
        cardBox.className = 'casual-card';
        const cTitle = document.createElement('div');
        cTitle.className = 'casual-card-title';
        cTitle.textContent = item?.title || '卡片';
        cardBox.appendChild(cTitle);

        // 卡片内容交给注入的渲染器（通话与闲聊共用同一个）。
        // 字符串 block 是纯文本占位（历史条目里存在），按文本显示；
        // 对象 block 交给渲染器分内联/包引用/降级三条路。
        // 无论哪种，都绝不能把 block 序列化成人看的 JSON——那既不是内容也不可读。
        const cardMount = document.createElement('div');
        cardMount.className = 'casual-card-mount';
        if (typeof item?.block === 'string' && item.block.trim()) {
          const plain = document.createElement('div');
          plain.className = 'casual-card-block';
          plain.textContent = item.block;
          cardMount.appendChild(plain);
        } else if (typeof renderCard === 'function' && item?.block) {
          try {
            // 渲染器返回 { dispose }：不收集就会泄漏桥注册与在途 HEAD，
            // 列表重建/换助手/关面板时必须把它放掉。
            const handle = renderCard({ cardId: item?.cardId, title: item?.title, block: item?.block }, cardMount);
            const dispose = handle && typeof handle.dispose === 'function' ? handle.dispose : null;
            if (dispose) {
              const key = String(item?.cardId || (entry && entry.id) || '');
              if (key) mountedCardDisposers.set(key, dispose);
            }
          } catch {
            const hint = document.createElement('div');
            hint.className = 'casual-card-reason';
            hint.textContent = '卡片内容暂时无法显示';
            cardMount.appendChild(hint);
          }
        } else if (item?.block) {
          const hint = document.createElement('div');
          hint.className = 'casual-card-reason';
          hint.textContent = '卡片内容暂时无法显示';
          cardMount.appendChild(hint);
        }
        cardBox.appendChild(cardMount);

        wrap.appendChild(cardBox);
        return { element: wrap, transparentBubble: false };
      }

      case 'file': {
        const fileBox = document.createElement('div');
        fileBox.className = 'casual-file';
        const fIcon = document.createElement('div');
        fIcon.className = 'casual-file-icon';
        fIcon.textContent = '[文件]';
        const fInfo = document.createElement('div');
        fInfo.className = 'casual-file-info';
        const fName = document.createElement('div');
        fName.className = 'casual-file-name';
        fName.textContent = item?.name || '未知文件';
        const fMeta = document.createElement('div');
        fMeta.className = 'casual-file-meta';
        const metaParts = [item?.mime, item?.size ? formatFileSize(item.size) : null].filter(Boolean);
        fMeta.textContent = metaParts.join(' · ') || '文件';
        fInfo.appendChild(fName);
        fInfo.appendChild(fMeta);
        fileBox.appendChild(fIcon);
        fileBox.appendChild(fInfo);
        wrap.appendChild(fileBox);
        return { element: wrap, transparentBubble: false };
      }

      case 'approval': {
        const appBox = document.createElement('div');
        appBox.className = 'casual-approval';
        const head = document.createElement('div');
        head.className = 'casual-approval-head';
        const aTitle = document.createElement('div');
        aTitle.className = 'casual-approval-title';
        aTitle.textContent = item?.title || '审批事项';
        const aStatus = document.createElement('span');
        aStatus.className = `casual-approval-status is-${item?.status || 'pending'}`;
        // 英文状态码译成中文；已经是中文的原样透传
        aStatus.textContent = APPROVAL_STATUS_TEXT[item?.status] || item?.status || '待确认';
        head.appendChild(aTitle);
        head.appendChild(aStatus);
        appBox.appendChild(head);
        if (item?.detail) {
          const aDetail = document.createElement('div');
          aDetail.className = 'casual-approval-detail';
          aDetail.textContent = item.detail;
          appBox.appendChild(aDetail);
        }

        // 待决 + 能拿到活体决策 → 给按钮；否则老实说明它已经无效，
        // 绝不留一个点了没反应的死按钮。
        const approvalId = item?.pendingDecisionId
          ? String(item.pendingDecisionId)
          : (item?.approvalId ? String(item.approvalId) : '');
        if (item?.status === 'pending' && approvalId) {
          let live = null;
          if (typeof getPendingDecision === 'function') {
            try {
              live = getPendingDecision(approvalId);
            } catch {
              live = null;
            }
          }
          if (live && Array.isArray(live.options) && live.options.length > 0) {
            const actions = document.createElement('div');
            actions.className = 'casual-approval-actions';
            for (const option of live.options) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'casual-approval-btn';
              btn.textContent = option.label;
              if (option.primary) btn.classList.add('is-primary');
              if (live.busy === true) {
                btn.disabled = true;
                btn.textContent = '处理中…';
              }
              btn.addEventListener('click', () => {
                if (typeof onAnswerApproval !== 'function') return;
                // 点完立刻自己禁用：不等下一帧重绘，防连点
                btn.disabled = true;
                onAnswerApproval(live.id, option.id);
              });
              actions.appendChild(btn);
            }
            appBox.appendChild(actions);
          } else {
            const stale = document.createElement('div');
            stale.className = 'casual-approval-stale';
            stale.textContent = '该请求已失效或已在其他端处理';
            appBox.appendChild(stale);
          }
        }

        wrap.appendChild(appBox);
        return { element: wrap, transparentBubble: false };
      }

      case 'reset': {
        const resetTip = document.createElement('div');
        resetTip.className = 'casual-system-tip casual-reset';
        const tag = document.createElement('span');
        tag.className = 'casual-system-tip-text';
        tag.textContent = '会话已重置';
        resetTip.appendChild(tag);
        wrap.appendChild(resetTip);
        return { element: wrap, transparentBubble: true, isSystem: true };
      }

      case 'voice': {
        const voiceBox = document.createElement('div');
        voiceBox.className = 'casual-text casual-voice';
        voiceBox.textContent = `语音：${item?.text || ''}`;
        wrap.appendChild(voiceBox);
        return { element: wrap, transparentBubble: false };
      }

      case 'notice': {
        // 系统通知（如后台任务摘要）：居中一句提示，不参与左右气泡布局。
        const tip = document.createElement('div');
        tip.className = 'casual-system-tip casual-notice';
        const text = document.createElement('span');
        text.className = 'casual-system-tip-text';
        text.textContent = item?.text || '';
        tip.appendChild(text);
        wrap.appendChild(tip);
        return { element: wrap, transparentBubble: true, isSystem: true };
      }

      case 'call': {
        // 通话回执：居中的一条可点按钮，点开看逐轮对话与卡片。
        const receipt = document.createElement('button');
        receipt.type = 'button';
        receipt.className = 'casual-call-receipt';
        if (item?.callId) receipt.dataset.callId = String(item.callId);
        if (entry && entry.id !== undefined) receipt.dataset.entryId = String(entry.id);

        receipt.appendChild(
          createSvgIcon(document, 'phone', { width: 15, height: 15, className: 'casual-call-receipt-icon' }),
        );

        const title = document.createElement('span');
        title.className = 'casual-call-receipt-title';
        title.textContent = `通话 ${formatCallDuration(item?.durationMs)}`;
        receipt.appendChild(title);

        const subtitle = document.createElement('span');
        subtitle.className = 'casual-call-receipt-sub';
        subtitle.textContent = callReceiptSubtitle(item);
        receipt.appendChild(subtitle);

        if (Array.isArray(item?.cards) && item.cards.length > 0) {
          const badge = document.createElement('span');
          badge.className = 'casual-call-receipt-badge';
          badge.textContent = `${item.cards.length} 张卡片`;
          receipt.appendChild(badge);
        }

        wrap.appendChild(receipt);
        return { element: wrap, transparentBubble: true, isSystem: true };
      }

      default: {
        // 未知 kind 降级兜底，严禁抛错崩溃
        const unknownBox = document.createElement('div');
        unknownBox.className = 'casual-unsupported';
        unknownBox.textContent = `[暂不支持的消息: ${kind || 'unknown'}]`;
        wrap.appendChild(unknownBox);
        return { element: wrap, transparentBubble: false };
      }
    }
  }

  /**
   * 判断一条卡片条目里真正影响渲染的东西变了没有。
   *
   * 闲聊每 4–30 秒会轮询一次，store 每次都重新组装 entries。如果不管内容有没有变就
   * 把整个列表 rebuild，卡片 iframe 会跟着重建：用户刚勾选的待办会被冲掉，视觉上也在闪。
   * 这里只对卡片取「就关键字段算一个指纹」，其余场景仍走全量重建。
   * @param {unknown} block
   * @returns {string}
   */
  function blockFingerprint(block) {
    if (!block) return '';
    if (typeof block === 'string') return `s:${block.length}:${block.slice(0, 32)}`;
    if (typeof block !== 'object') return String(block);
    const anyBlock = /** @type {Record<string, any>} */ (block);
    const code = typeof anyBlock.code === 'string' ? anyBlock.code : '';
    const ref = anyBlock.packageRef && typeof anyBlock.packageRef === 'object' ? anyBlock.packageRef : null;
    const refKey = ref ? `${ref.fileId || ''}/${ref.sessionId || ''}/${ref.entryName || ''}` : '';
    return `o:${anyBlock.cardId || ''}:${anyBlock.title || ''}:${code.length}:${refKey}`;
  }

  /** 条目序列指纹：用来判定「这一次 setState 真的需要重建列表吗」。 */
  function entriesSignature(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return '';
    const parts = [];
    for (const entry of entries) {
      const item = entry && entry.item ? entry.item : {};
      const text = typeof item.text === 'string' ? item.text : '';
      const cardPart = item.kind === 'card' ? `|${blockFingerprint(item.block)}` : '';
      // 审批：标题/状态/活体决策都会影响有没有按钮，必须全算进去
      const approvalPart = item.kind === 'approval'
        ? `|${item.approvalId || ''}:${item.status || ''}:${item.title || ''}:${(item.detail || '').length}`
        : '';
      // 通话回执：摘要热更新与卡片保存状态会影响副行与角标
      const callPart = item.kind === 'call'
        ? `|${item.summaryStatus || ''}:${(item.shortSummary || '').length}:${Array.isArray(item.cards) ? item.cards.map((c) => (c && c.savedToChat ? 1 : 0)).join('') : ''}`
        : '';
      // 本地发送态：发送中 → 已发/失败必须重绘
      const localPart = entry && (entry.pending || entry.failed) ? `|p${entry.pending ? 1 : 0}f${entry.failed ? 1 : 0}` : '';
      parts.push(
        `${entry.id || ''}~${entry.actor || ''}~${entry.occurredAt || 0}~${item.kind || ''}~${text.length}~${text.slice(0, 16)}${cardPart}${approvalPart}${callPart}${localPart}`,
      );
    }
    return parts.join('\n');
  }

  /**
   * 审批队列变了：强制下一次 render 重建列表，并保证审批卡片拿到活体选项。
   * 条目文本本身可能没动（状态在决策里），只靠指纹会漏刷。
   */
  function refreshApprovals() {
    const hasApproval = Array.isArray(_state.entries)
      && _state.entries.some((entry) => entry && entry.item && entry.item.kind === 'approval');
    if (!hasApproval) return;
    // 占位指纹保证下一次必定重建：条目文本本身没变，变的是决策的活体状态
    _renderedSignature = '\u0000approvals';
    renderMessages();
  }

  /**
   * 刷新整棵消息列表 DOM
   */
  function renderMessages() {
    // 1. 骨架屏与更早加载提示
    const hasEntries = Array.isArray(_state.entries) && _state.entries.length > 0;
    if (_state.loading && !hasEntries) {
      skeletonEl.hidden = false;
      listEl.hidden = true;
    } else {
      skeletonEl.hidden = true;
      listEl.hidden = false;
    }

    // 空态只在「不在加载、且确实没有条目」时露脸：骨架屏一收就是一片白，
    // 用户分不清「没有消息」和「没加载出来」。
    emptyEl.hidden = hasEntries || _state.loading === true;

    loadingEarlierEl.hidden = !_state.loadingEarlier;

    // 内容一模一样就不重建：轮询每 4–30 秒一次，库里重建会让卡片 iframe 跟着重载，
    // 用户勾选到一半的待办会被冲掉。这部分只在卡片、文本或未读分隔线真的变了才往下走。
    const nextSignature = `${_state.unread || 0}|${entriesSignature(_state.entries)}`;
    if (nextSignature === _renderedSignature) return;
    _renderedSignature = nextSignature;

    // 重建前记下位置与顶部条目：replaceChildren 会先把容器高度打掉，之后再读就晚了。
    const prevTop = Number(messagesWrap.scrollTop) || 0;
    const prevHeight = Number(messagesWrap.scrollHeight) || 0;
    const prevFirstId = _renderedFirstId;
    const wasPinned = scrollPin.isPinned();

    // 重建前先把上一批卡片放掉：否则桥里会留一堆指向已卸载 iframe 的登记
    disposeMountedCards();
    // 清空现有列表
    listEl.replaceChildren();

    if (!hasEntries) {
      _renderedFirstId = null;
      return;
    }

    const entries = _state.entries;
    const unreadCount = typeof _state.unread === 'number' && _state.unread > 0 ? _state.unread : 0;
    const unreadStartIndex = unreadCount > 0 ? Math.max(0, entries.length - unreadCount) : -1;

    let lastTime = 0;
    const timeBreaks = entries.map((entry) => {
      const entryTime = entry.occurredAt ? new Date(entry.occurredAt).getTime() : 0;
      if (entryTime && (!lastTime || Math.abs(entryTime - lastTime) >= FIVE_MINUTES_MS)) {
        lastTime = entryTime;
        return entryTime;
      }
      return 0;
    });

    /** 判断某条之前是否存在时间/未读分隔线，避免不同时间段的消息合并掉上方助手头像 */
    const hasDividerBefore = (idx) => idx <= 0
      || idx >= entries.length
      || Boolean(timeBreaks[idx])
      || (unreadStartIndex !== -1 && idx === unreadStartIndex);

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];

      // 超过 5 分钟间隔或者首条有效时间插入时间分隔
      if (timeBreaks[i]) {
        const timeDivider = document.createElement('div');
        timeDivider.className = 'casual-time-divider';
        const timeSpan = document.createElement('span');
        timeSpan.className = 'casual-time-divider-text';
        timeSpan.textContent = formatCasualTime(timeBreaks[i]);
        timeDivider.appendChild(timeSpan);
        listEl.appendChild(timeDivider);
      }

      // 未读分隔线：插入在第一条未读消息之前
      if (unreadStartIndex !== -1 && i === unreadStartIndex) {
        const unreadDivider = document.createElement('div');
        unreadDivider.className = 'casual-unread-divider';
        const lineLeft = document.createElement('span');
        lineLeft.className = 'casual-unread-divider-line';
        const unreadLabel = document.createElement('span');
        unreadLabel.className = 'casual-unread-divider-text';
        unreadLabel.textContent = '以下为新消息';
        const lineRight = document.createElement('span');
        lineRight.className = 'casual-unread-divider-line';

        unreadDivider.appendChild(lineLeft);
        unreadDivider.appendChild(unreadLabel);
        unreadDivider.appendChild(lineRight);
        listEl.appendChild(unreadDivider);
      }

      // 渲染消息项
      const { element: itemContent, transparentBubble, isSystem } = renderItemContent(entry.item, entry);

      // 系统提示（如 reset）作为独立居中节点
      if (isSystem) {
        const sysRow = document.createElement('div');
        sysRow.className = 'casual-row-system';
        sysRow.appendChild(itemContent);
        listEl.appendChild(sysRow);
        continue;
      }

      const row = document.createElement('div');
      const actor = entry.actor === 'user' ? 'user' : 'agent';
      row.className = `casual-row casual-row--${actor} casual-row-id-${entry.id}`;
      row.dataset.actor = actor;
      if (entry.id !== undefined) row.dataset.entryId = String(entry.id);

      // 按时间分组与分隔线界定连续关系，让每组助手消息都带头像，不因跨时间合并导致上方全空。
      // 系统回执（actor === 'system'）永远自成一组：它们居中显示，不参与左右气泡的头像合并。
      const prev = entries[i - 1];
      const next = entries[i + 1];
      const chainable = entry.actor !== 'system';
      const isConsecutivePrev = chainable
        && !hasDividerBefore(i)
        && Boolean(prev)
        && prev.actor === entry.actor
        && prev.actor !== 'system'
        && prev.item?.kind !== 'reset';
      const isConsecutiveNext = chainable
        && !hasDividerBefore(i + 1)
        && Boolean(next)
        && next.actor === entry.actor
        && next.actor !== 'system'
        && next.item?.kind !== 'reset';
      if (isConsecutivePrev) row.classList.add('casual-row--consecutive');
      if (!isConsecutivePrev && isConsecutiveNext) row.classList.add('casual-row--group-start');
      if (isConsecutivePrev && !isConsecutiveNext) row.classList.add('casual-row--group-end');

      // 对方头像（连续消息可弱化占位或隐去）
      if (actor === 'agent') {
        const avatarBox = document.createElement('div');
        avatarBox.className = 'casual-avatar';
        if (!isConsecutiveNext) {
          if (_state.avatarUrl) {
            const avatarImg = document.createElement('img');
            avatarImg.className = 'casual-avatar-img';
            avatarImg.src = _state.avatarUrl;
            avatarImg.alt = _state.agentName || '对方';
            avatarBox.appendChild(avatarImg);
          } else {
            const avatarChar = document.createElement('span');
            avatarChar.className = 'casual-avatar-char';
            avatarChar.textContent = (_state.agentName || 'H').slice(0, 1);
            avatarBox.appendChild(avatarChar);
          }
        } else {
          avatarBox.classList.add('casual-avatar--empty');
        }
        row.appendChild(avatarBox);
      }

      // 气泡包裹区
      const bubbleWrap = document.createElement('div');
      bubbleWrap.className = 'casual-bubble-wrap';

      const bubble = document.createElement('div');
      bubble.className = 'casual-bubble';
      if (transparentBubble) {
        bubble.classList.add('casual-bubble--transparent');
      }
      bubble.appendChild(itemContent);
      bubbleWrap.appendChild(bubble);

      // 状态标记（发送中 / 失败重试）
      if (entry.pending) {
        const pendingEl = document.createElement('span');
        pendingEl.className = 'casual-status casual-status--pending';
        pendingEl.textContent = '发送中';
        bubbleWrap.appendChild(pendingEl);
      } else if (entry.failed) {
        const failedBtn = document.createElement('button');
        failedBtn.className = 'casual-status casual-status--failed';
        failedBtn.type = 'button';
        failedBtn.textContent = '!';
        failedBtn.title = '发送失败，点击重试';
        failedBtn.setAttribute('aria-label', '发送失败，点击重试');
        failedBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          onRetry?.(entry.id);
        });
        bubbleWrap.appendChild(failedBtn);
      }

      row.appendChild(bubbleWrap);
      listEl.appendChild(row);
    }

    // 列表是整棵重建的，滚动位置会跟着归零。
    // 用户本来就贴着底（刚打开、自己刚发消息、或者一直在看最新）就跟着走；
    // 回头看历史的人由 scroll-pin 里的意图标记拦住每 4 秒一次的轮询。
    const firstEntry = entries[0];
    const nextFirstId = firstEntry && firstEntry.id !== undefined && firstEntry.id !== null
      ? String(firstEntry.id)
      : null;
    _renderedFirstId = nextFirstId;
    if (!_isOpen) {
      _restoredTop = null;
      return;
    }
    if (wasPinned) {
      // 贴底是 pin 自己滚的，scroll-pin 的 pinTarget 认得出来，不用归位标记。
      _restoredTop = null;
      scrollPin.follow();
      return;
    }
    // 非贴底：位置必须还原。否则这一轮轮询就把正在看历史的人丢回顶部，
    // 紧接着的 scrollTop <= 40 判据又会把它当成「用户到顶」反复补页。
    // 顶部条目变了说明前面插进了更早的一页，按新增高度下移，正在看的那几行不动。
    const grown = (Number(messagesWrap.scrollHeight) || 0) - prevHeight;
    const prepended = prevFirstId !== null && nextFirstId !== null && prevFirstId !== nextFirstId;
    messagesWrap.scrollTop = prevTop + (prepended && grown > 0 ? grown : 0);
    _restoredTop = Number(messagesWrap.scrollTop) || 0;
  }

  /* ---------------------------- 公开 API 实现 ---------------------------- */

  /**
   * 滚动到消息流底部。
   * 贴底/脱钩/补帧的规则全在 web/scroll-pin.js，这里只表达「现在要贴底」。
   */
  /* ---------------------------- 通话记录抽屉 ---------------------------- */

  /** 当前打开的通话回执条目：每次重绘都按 callId 现取，摘要热更新自然生效。 */
  function findOpenCallEntry() {
    if (!_openCallId) return null;
    for (const entry of _state.entries) {
      if (!entry || !entry.item) continue;
      if (entry.item.kind === 'call' && entry.item.callId === _openCallId) return entry;
    }
    return null;
  }

  function isCallDrawerOpen() {
    return Boolean(_openCallId);
  }

  /**
   * 打开通话记录抽屉。
   * @param {string} callId
   * @param {string|number} [entryId]
   * @returns {boolean}
   */
  function openCallDrawer(callId, entryId) {
    if (typeof callId !== 'string' || !callId) return false;
    _openCallId = callId;
    _openCallEntryId = entryId !== undefined && entryId !== null ? String(entryId) : null;
    renderCallDrawer();
    return true;
  }

  /** @returns {boolean} 之前是否开着 */
  function closeCallDrawer() {
    if (!_openCallId) return false;
    _openCallId = null;
    _openCallEntryId = null;
    _savingCards.clear();
    renderCallDrawer();
    return true;
  }

  /**
   * 重绘抽屉。内容每次重建（条目很小），但打开状态只由 _openCallId 决定，
   * 所以「整理中… → 正式摘要」「未保存 → 已保存」都能在抽屉开着时原地刷新。
   */
  function renderCallDrawer() {
    if (!isCallDrawerOpen()) {
      drawerMask.hidden = true;
      drawerEl.hidden = true;
      drawerEl.replaceChildren();
      return;
    }

    const entry = findOpenCallEntry();
    if (!entry) {
      // 翻页 / 重置 / 换 Agent 把这条回执带走了：抽屉自己收起来，别留一张空白 sheet。
      _openCallId = null;
      _openCallEntryId = null;
      _savingCards.clear();
      drawerMask.hidden = true;
      drawerEl.hidden = true;
      drawerEl.replaceChildren();
      return;
    }

    const item = entry.item;
    drawerMask.hidden = false;
    drawerEl.hidden = false;
    drawerEl.replaceChildren();

    // —— 顶栏：标题 + 时长徽标 + 关闭 ——
    const head = document.createElement('div');
    head.className = 'casual-call-drawer-head';

    const headTitle = document.createElement('div');
    headTitle.className = 'casual-call-drawer-title';
    headTitle.textContent = '通话记录';

    const duration = document.createElement('span');
    duration.className = 'casual-call-drawer-duration';
    duration.textContent = formatCallDuration(item.durationMs);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'casual-call-drawer-close icon-btn liquid-btn';
    closeBtn.setAttribute('aria-label', '关闭通话记录');
    closeBtn.appendChild(createSvgIcon(document, 'x', { width: 16, height: 16 }));
    closeBtn.addEventListener('click', () => { closeCallDrawer(); });

    head.appendChild(headTitle);
    head.appendChild(duration);
    head.appendChild(closeBtn);
    drawerEl.appendChild(head);

    // —— 摘要 ——
    const summary = document.createElement('div');
    summary.className = 'casual-call-drawer-summary';
    if (item.summaryStatus === 'pending') {
      summary.classList.add('is-pending');
      summary.textContent = '整理中…';
    } else {
      const text = item.detailSummary || item.shortSummary || '';
      summary.textContent = text || '这段通话没有生成摘要';
    }
    drawerEl.appendChild(summary);

    // —— 逐轮对话 ——
    const turnsTitle = document.createElement('div');
    turnsTitle.className = 'casual-call-drawer-section-title';
    turnsTitle.textContent = '对话';
    drawerEl.appendChild(turnsTitle);

    const turnsList = document.createElement('div');
    turnsList.className = 'casual-call-drawer-turns';
    if (!Array.isArray(item.turns) || item.turns.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'casual-call-drawer-empty';
      empty.textContent = '暂无通话文字记录';
      turnsList.appendChild(empty);
    } else {
      for (const turn of item.turns) {
        const row = document.createElement('div');
        row.className = `casual-call-turn casual-call-turn--${turn.role === 'user' ? 'user' : 'assistant'}`;

        const who = document.createElement('span');
        who.className = 'casual-call-turn-who';
        who.textContent = turn.role === 'user' ? '你' : (_state.agentName || 'Hana');
        row.appendChild(who);

        if (turn.interrupted === true) {
          const flag = document.createElement('span');
          flag.className = 'casual-call-turn-flag';
          flag.textContent = '被打断';
          row.appendChild(flag);
        }

        const text = document.createElement('div');
        text.className = 'casual-call-turn-text';
        text.textContent = turn.text || '';
        row.appendChild(text);
        turnsList.appendChild(row);
      }
    }
    drawerEl.appendChild(turnsList);

    // —— 通话中提到的卡片 ——
    if (Array.isArray(item.cards) && item.cards.length > 0) {
      const cardsTitle = document.createElement('div');
      cardsTitle.className = 'casual-call-drawer-section-title';
      cardsTitle.textContent = '通话中提到的卡片';
      drawerEl.appendChild(cardsTitle);

      const cardsList = document.createElement('div');
      cardsList.className = 'casual-call-drawer-cards';
      for (const card of item.cards) {
        const row = document.createElement('div');
        row.className = 'casual-call-drawer-card';

        const title = document.createElement('span');
        title.className = 'casual-call-drawer-card-title';
        title.textContent = card.title || '卡片';
        row.appendChild(title);

        const key = `${item.callId}:${card.cardId}`;
        const saved = card.savedToChat === true;
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'casual-call-drawer-save';
        saveBtn.textContent = saved ? '已保存' : '保存到聊天';
        saveBtn.disabled = saved || _savingCards.has(key);
        if (!saved) {
          saveBtn.addEventListener('click', () => {
            void saveCardFromDrawer(item.callId, entry.id, card.cardId);
          });
        }
        row.appendChild(saveBtn);
        cardsList.appendChild(row);
      }
      drawerEl.appendChild(cardsList);
    }
  }

  /** 抽屉里的「保存到聊天」：在途去重由 _savingCards 负责，失败不吞（调用方会 flash）。 */
  async function saveCardFromDrawer(callId, callEntryId, cardId) {
    const key = `${callId}:${cardId}`;
    if (_savingCards.has(key)) return;
    _savingCards.add(key);
    renderCallDrawer();
    try {
      await onSaveCallCard?.({ callId, cardId, callEntryId });
    } finally {
      _savingCards.delete(key);
      renderCallDrawer();
    }
  }

  /** 列表里的通话回执点击：事件可能落在内部图标上，向上找 data-call-id。 */
  function handleListClick(e) {
    let node = e && e.target;
    for (let depth = 0; node && depth < 8; depth += 1) {
      const dataset = node.dataset;
      if (dataset && typeof dataset.callId === 'string' && dataset.callId) {
        openCallDrawer(dataset.callId, dataset.entryId);
        return;
      }
      node = node.parentNode;
    }
  }

  function scrollToLatest() {
    scrollPin.pin();
  }

  /**
   * 图片、贴纸是异步撑高的：撑开时用户本来就贴着底，就继续贴着底。
   */
  function handleMediaLoad(e) {
    if (!_isOpen) return;
    const target = e && e.target;
    const tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
    if (tag === 'IMG') scrollToLatest();
  }

  /**
   * 设置新状态并触发界面刷新
   * @param {object} partial
   */
  function setState(partial) {
    if (!partial || typeof partial !== 'object') return;
    _state = { ..._state, ...partial };

    // 1. 样式包挂载
    if (_state.stylePackId) {
      root.dataset.stylePack = _state.stylePackId;
    } else {
      delete root.dataset.stylePack;
    }

    // 2. 标题
    titleEl.textContent = _state.agentName || '闲聊';

    // 3. 错误栏
    if (_state.error) {
      errorBar.hidden = false;
      errorBar.textContent = String(_state.error);
    } else {
      errorBar.hidden = true;
      errorBar.textContent = '';
    }

    // 4. 输入状态
    typingEl.hidden = !_state.typing;

    // 4.5 通话入口：样式包拒绝（showCallButton === false）就整颗收起来
    const callVisible = _state.showCallButton !== false;
    callBtn.hidden = !callVisible;
    // 顶栏左右要对称：按钮出现时收起右侧的 44px 占位，否则标题会整体往右偏
    headerSpacer.hidden = callVisible;
    callBtn.classList.toggle('casual-header-call--active', _state.callActive === true);
    root.classList.toggle('is-call-active', _state.callActive === true);

    // 5. 渲染消息
    renderMessages();

    // 6. 通话记录抽屉：跟随同一份 entries 重绘（摘要热更新 / 保存状态）
    renderCallDrawer();

    // 若当前已处于打开状态且有未读消息，尝试触发已读
    if (_isOpen) {
      checkMarkRead();
    }
  }

  function open() {
    _isOpen = true;
    root.hidden = false;
    // 打开时数据可能还没到，先挂钩；条目回来重建列表时再跟一次底。
    scrollPin.reset();
    scrollToLatest();
    checkMarkRead();
  }

  function close() {
    _isOpen = false;
    root.hidden = true;
    closeCallDrawer();
  }

  /** 清空输入框草稿：换 Agent / 登出时不能把旧草稿带给新对象。 */
  function clearDraft() {
    inputEl.value = '';
  }

  /**
   * 清掉只属于「这一段会话」的本地记账：草稿、已读去重、加载更早的节流。
   * 旧条目的 id 一律作废，新对象/新登录从头开始。
   */
  function reset() {
    _readGen += 1;
    _markedReadIds.clear();
    _markReadInFlight.clear();
    _lastLoadEarlierTime = 0;
    // 换 Agent 后列表全变了：指纹必须清掉，否则下一次 setState 可能被误判成「没变化」
    _renderedSignature = '';
    disposeMountedCards();
    clearDraft();
    closeCallDrawer();
  }

  function isOpen() {
    return _isOpen;
  }

  function destroy() {
    _isOpen = false;
    // 先断开尺寸观察，再拆树：断树会把消息视口缩成 0，不能让它回调到已经销毁的视图上。
    if (resizeObserver) resizeObserver.disconnect();
    disposeMountedCards();
    messagesWrap.removeEventListener('scroll', handleScroll);
    listEl.removeEventListener('load', handleMediaLoad, true);
    listEl.removeEventListener('click', handleListClick);
    if (root.parentNode) {
      root.parentNode.removeChild(root);
    }
  }

  return {
    setState,
    /** 审批队列变化：强制重绘一次，让审批卡片拿到活体选项（可能重建列表，仅在确有审批条目时）。 */
    refreshApprovals,
    open,
    close,
    reset,
    clearDraft,
    isOpen,
    destroy,
    scrollToLatest,
    openCallDrawer,
    closeCallDrawer,
    isCallDrawerOpen,
  };
}
