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
import { casualCardKindOf, isSaveableCallCard } from './casual-card-renderer.js';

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
 * @property {string} [previewUrl]
 * @property {boolean} [isDirectory]
 * @property {string} [note]
 * @property {string} [title]
 * @property {unknown} [block]
 * @property {string} [name]
 * @property {string} [filePath]
 * @property {string} [mime]
 * @property {string} [fileId]
 * @property {{ links?: { content?: string }, lifecycle?: { status?: string } }} [resource]
 * @property {Array<number>} [waveform]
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

/** 语音 URL 白名单：站内绝对路径、https/http、blob；其余（javascript:、data:、//host）一律拒绝。 */
function normalizeVoiceUrl(value) {
  if (typeof value !== 'string') return '';
  const url = value.trim();
  if (!url) return '';
  // 只放行站内绝对路径与安全协议；`//host` 是协议相对外链，不能当站内路径。
  if (url.startsWith('/') && !url.startsWith('//')) return url;
  if (/^(https?:|blob:)/i.test(url)) return url;
  return '';
}

/**
 * 语音条目的音频地址：优先条目直给的 url（资源代理 `/api/resources/:id/content`），
 * 退到 resources 引用里的 content 链接（历史条目偶尔只带引用）。
 * @param {CasualItem|null|undefined} item
 * @returns {string}
 */
function resolveVoiceUrl(item) {
  if (!item || typeof item !== 'object') return '';
  const direct = normalizeVoiceUrl(item.url);
  if (direct) return direct;
  return normalizeVoiceUrl(item.resource?.links?.content);
}

/**
 * 事件来源校验：浏览器把相对 src 解析成当前站点的绝对 URL（如 https://host:port/api/resources/...），
 * 绝不能写死 http://localhost 当 base，否则公网/非 localhost 真机上永远返回 false。
 * @param {string} actual audio.currentSrc || audio.src
 * @param {string} expected 条目里归一化后的播放地址
 * @param {string} [baseHref]
 */
function voiceSourceMatches(actual, expected, baseHref = '') {
  if (!actual || !expected) return false;
  if (actual === expected) return true;
  try {
    const rawBase = (typeof baseHref === 'string' && /^https?:/i.test(baseHref))
      ? baseHref
      : (typeof globalThis.location?.href === 'string' && /^https?:/i.test(globalThis.location.href)
        ? globalThis.location.href
        : '');
    const fallbackBase = 'http://localhost';
    const actualUrl = new URL(actual, rawBase || fallbackBase);
    const expectedUrl = new URL(expected, rawBase || fallbackBase);
    if (rawBase || !expected.startsWith('/')) {
      return actualUrl.href === expectedUrl.href;
    }
    // 无有效站点 base（如 Node 单测模拟绝对 currentSrc 匹配站内相对路径）：按同源路径+查询比对。
    return actualUrl.pathname === expectedUrl.pathname && actualUrl.search === expectedUrl.search;
  } catch {
    return false;
  }
}

/** 语音生命周期状态：顶层 status 与 resource.lifecycle.status 都是合法来源。 */
function voiceLifecycleStatus(item) {
  const direct = typeof item?.status === 'string' ? item.status.trim() : '';
  if (direct) return direct;
  const nested = item?.resource?.lifecycle?.status;
  return typeof nested === 'string' ? nested.trim() : '';
}

/** 不可播的生命周期状态：过期 / 文件缺失 / 在别的设备上。 */
function isVoiceUnavailable(item) {
  const status = voiceLifecycleStatus(item);
  return status === 'expired' || status === 'missing' || status === 'elsewhere';
}

/**
 * 语音时长文案：`3"` / `1'05"`。
 *
 * 只接受「有限且大于 0 的秒数」：服务端没给 durationMs、缓存里也还没有时返回空串，
 * UI 显示「语音」占位，绝不出现 0" 或 NaN"。
 * @param {number} seconds
 * @returns {string}
 */
function formatVoiceDuration(seconds) {
  const sec = Number(seconds);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return `${Math.max(1, Math.round(sec))}"`;
  return `${Math.floor(sec / 60)}'${String(Math.round(sec % 60)).padStart(2, '0')}"`;
}

/**
 * 创建并初始化闲聊视图
 * @param {object} options
 * @param {Document} [options.document]
 * @param {(text: string, attachments?: object[]) => void} [options.onSend]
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
 * @param {(items: Array<{src: string, caption?: string}>, index: number) => void} [options.onOpenImage]
 *   点开图片：整组图与当前序号交给多图灯箱
 * @param {(item: CasualItem, entry?: object) => void} [options.onOpenFile] 点开文件：交给预览层
 * @param {(files: File[], kind: 'image'|'file') => void} [options.onAttachmentsPicked]
 *   选完文件（kind 区分相册与文档选择器）
 * @param {(id: string) => void} [options.onRemoveAttachment] 从托盘移除一项
 * @param {(text: string) => void} [options.onNotice] 轻提示（上传中禁发等）
 * @param {() => any} [options.createAudio] 可选的 <audio> 工厂；Node 单测注入假音频用，
 *   缺省在浏览器里 `new Audio()`，无 Audio 环境优雅降级为不可播。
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
  onOpenImage,
  onOpenFile,
  onAttachmentsPicked,
  onRemoveAttachment,
  onNotice,
  createAudio = null,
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
  /**
   * 刚打开闲聊时的「入场未读窗口」：open() 置 true，首份非 loading 列表渲染后关闭。
   * 窗口内允许把进场时本来就存在的未读钉到 _pinnedUnreadAnchorId；窗口关闭后若用户
   * 贴底实时看回复，不再临时插拔「以下为新消息」（仍静默上报已读），避免每条回复 36px 闪动。
   */
  let _entryUnreadWindow = false;
  /**
   * 当前停留在闲聊期间钉住的「以下为新消息」锚点条目 id（字符串）。
   * 微信 / Telegram 风格（方案 A）：进场或翻历史新来未读时钉在第一条未读条目上，
   * 后端已读回包归零时不闪走，直到用户发出新消息或退出闲聊（close/reset/destroy）才清。
   * @type {string|null}
   */
  let _pinnedUnreadAnchorId = null;
  let _lastLoadEarlierTime = 0;
  /** 上一次渲染时列表最旧一条（顶部那条）的 id，用来认出「前面插进了更早的一页」。 */
  let _renderedFirstId = null;
  /** 重建后程序归位到的 scrollTop。位置恰好是这个值的那次 scroll 不是用户滚的。 */
  let _restoredTop = null;
  /** 上一次真正重建列表时的条目指纹；相同就跳过重建（轮询不能把卡片重载）。
   *  用不可与真实指纹相等的哨兵表示「还没渲染过」：空列表的指纹是空串，
   *  如果初值也用空串，reset() 之后的空快照会被当成「没变化」，旧行就会留在屏上。 */
  const UNRENDERED_SIGNATURE = '\u0000unrendered';
  let _renderedSignature = UNRENDERED_SIGNATURE;
  /**
   * 上一次渲染出来的条目摘要：[{ id, signature, node, timeDividerNode, hasCard, system, timeBreak }]。
   *
   * 给「尾部纯追加 / 尾部原地修补」用：新 entries 与已渲染列表共享前 prefixLen 条
   * （例如乐观发送 pending → 服务端确认、或模型尾部连续回复）且被替换尾部不含已挂载卡片时，
   * 不再 listEl.replaceChildren()，只摘掉尾部变更节点并补建新尾部，
   * 保住所有历史卡片 iframe、正在播放的语音与用户正在看的旧气泡。
   */
  let _renderedEntries = [];
  /**
   * 全量重建期间的 scroll 处理抑制锁。
   *
   * replaceChildren() 把容器高度打掉时，浏览器可能同步（或下一微任务）抛一次
   * scrollTop===0 的 scroll。那不是用户上滑：期间既不能调 onLoadEarlier，
   * 也不能让 scroll-pin 把「贴底」意图误翻成 false。
   */
  let _suppressScrollHandling = false;
  /**
   * 闲聊语音播放的闭包级状态。必须挂在 createCasualView 里、不能塞进气泡 DOM：
   * 列表可能因切页 / 拉更早历史整棵重建，但播放中的条目、已回填的时长与
   * 已经展开的转文字都必须无缝续接，不能被打断或冲掉。
   */
  let _voiceAudio = null;
  let _playingVoiceKey = null;
  let _playingVoiceUrl = '';
  /** 'idle' | 'loading' | 'playing' | 'error' */
  let _playingVoiceState = 'idle';
  /** 播放代次：每次起播/停止/销毁都 +1，迟到的异步事件据此作废。 */
  let _voicePlayGen = 0;
  /** 当前这一次播放绑定的事件解绑器。 */
  let _voiceDetach = null;
  /** key → 实测秒数（loadedmetadata 回填）。 */
  const _voiceDurations = new Map();
  /** 已点开「转文字」的 key 集合（跨轮询 / 增量追加保持）。 */
  const _expandedVoiceTexts = new Set();

  /** cardId/entryId → 卡片渲染器的 dispose：重建前/重置/销毁必须全部放掉。 */
  const mountedCardDisposers = new Map();

  /**
   * 待发附件（托盘里的那排）。
   * 每一项：{ id, name, size, kind, previewUrl, status: 'uploading'|'done'|'failed', progress, error }
   * 这里只管展示与增删，真正的上传与 objectURL 释放都在 features/casual.js。
   */
  let _attachments = [];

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
  // 把 scroll / touchstart / touchmove / touchend / wheel 全量手势护盾交给 scroll-pin。
  // 必须先于下面的 handleScroll 注册：同一元素的事件按注册顺序派发，
  // scroll-pin 永远先记下滚动意图，handleScroll 再决定补页/已读。
  scrollPin.attach();

  /**
   * 消息视口或消息列表尺寸变了，就按现有贴底意图重跟一次。
   *
   * 两条路径都会让已贴底的人被挤离底部：
   * 1. 键盘弹起时 messagesWrap 的 clientHeight 变矮；
   * 2. 更早一条卡片 iframe / 异步图片在首屏之后回填高度，撑大 listEl 的 scrollHeight
   *    （.casual-messages 关掉了 overflow-anchor，浏览器不会代偿 scrollTop）。
   * 两者都只观察「尺寸变了」这一事实，不自己判贴底：贴不贴底仍由 scrollPin 记住的
   * 用户意图决定，翻历史的人（isPinned() === false）绝不会被拽到底。
   */
  const ResizeObserverCtor = typeof globalThis.ResizeObserver === 'function' ? globalThis.ResizeObserver : null;
  const resizeObserver = ResizeObserverCtor
    ? new ResizeObserverCtor(() => {
      if (!_isOpen) return;
      scrollPin.follow();
    })
    : null;
  resizeObserver?.observe(messagesWrap);
  resizeObserver?.observe(listEl);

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
  //
  // 待发附件托盘：在输入框上方，空的时候完全不占高度。
  const trayEl = document.createElement('div');
  trayEl.className = 'casual-attach-tray';
  trayEl.hidden = true;

  const composer = document.createElement('div');
  composer.className = 'casual-composer';

  // 附件入口：一个 + 按钮掀开二选一菜单。
  // 两个 <input type="file"> 分开拿是有意的——MainActivity 的 buildPickerIntent 只看
  // accept 是不是 image/*，分开写就能直接调起系统相册多选与文件选择器，壳代码一行不用改。
  const attachBtn = document.createElement('button');
  attachBtn.className = 'casual-composer-attach';
  attachBtn.type = 'button';
  attachBtn.textContent = '+';
  attachBtn.setAttribute('aria-label', '添加附件');
  attachBtn.setAttribute('aria-expanded', 'false');

  const attachMenu = document.createElement('div');
  attachMenu.className = 'casual-attach-menu';
  attachMenu.hidden = true;

  const pickImageBtn = document.createElement('button');
  pickImageBtn.className = 'casual-attach-menu-item';
  pickImageBtn.type = 'button';
  // dataset 在极简假 DOM 里可能不存在（老测试的桩），写不进去就算了：
  // 这两个按钮的行为靠闭包绑定，不靠 data-* 查。
  if (pickImageBtn.dataset) pickImageBtn.dataset.kind = 'image';
  pickImageBtn.textContent = '图片';

  const pickFileBtn = document.createElement('button');
  pickFileBtn.className = 'casual-attach-menu-item';
  pickFileBtn.type = 'button';
  if (pickFileBtn.dataset) pickFileBtn.dataset.kind = 'file';
  pickFileBtn.textContent = '文件';

  const imageInput = document.createElement('input');
  imageInput.type = 'file';
  imageInput.accept = 'image/*';
  imageInput.multiple = true;
  imageInput.hidden = true;
  imageInput.className = 'casual-attach-input';
  imageInput.setAttribute('aria-hidden', 'true');

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.hidden = true;
  fileInput.className = 'casual-attach-input';
  fileInput.setAttribute('aria-hidden', 'true');

  attachMenu.appendChild(pickImageBtn);
  attachMenu.appendChild(pickFileBtn);
  composer.appendChild(attachMenu);

  const inputEl = document.createElement('input');
  inputEl.className = 'casual-input';
  inputEl.type = 'text';
  inputEl.placeholder = '输入消息…';
  inputEl.setAttribute('aria-label', '输入闲聊内容');

  const sendBtn = document.createElement('button');
  sendBtn.className = 'casual-send-btn';
  sendBtn.type = 'button';
  sendBtn.textContent = '发送';

  composer.appendChild(attachBtn);
  composer.appendChild(stickerBtn);
  composer.appendChild(inputEl);
  composer.appendChild(sendBtn);

  // 组装根节点并追加到 body
  root.appendChild(header);
  root.appendChild(errorBar);
  root.appendChild(messagesWrap);
  root.appendChild(trayEl);
  root.appendChild(composer);
  root.appendChild(imageInput);
  root.appendChild(fileInput);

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

  function isAttachMenuOpen() {
    return attachMenu.hidden === false;
  }

  function closeAttachMenu() {
    if (attachMenu.hidden) return false;
    attachMenu.hidden = true;
    attachBtn.setAttribute('aria-expanded', 'false');
    return true;
  }

  /** 判断 target 是否在某容器节点内（兼容不实现 Node.contains 的假 DOM）。 */
  function isInsideNode(container, target) {
    if (!container || !target) return false;
    if (typeof container.contains === 'function') return container.contains(target);
    let cur = target;
    for (let depth = 0; cur && depth < 16; depth += 1) {
      if (cur === container) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  function handleRootClick(e) {
    if (!isAttachMenuOpen()) return;
    const target = e && e.target;
    if (isInsideNode(attachMenu, target) || isInsideNode(attachBtn, target)) return;
    closeAttachMenu();
  }

  function handleSend() {
    const val = (inputEl.value || '').trim();
    const ready = _attachments.filter((att) => att && att.status === 'done');
    const uploading = _attachments.some((att) => att && att.status === 'uploading');
    // 还有文件在上传就不让发：否则发出去的消息里永远少那几个附件，而用户以为发全了。
    if (uploading) {
      onNotice?.('附件还在上传，请稍候');
      return;
    }
    if (!val && ready.length === 0) return;
    closeAttachMenu();
    inputEl.value = '';
    // 只移除本次已发出的 done 附件；failed 项保留在托盘里与上层 tray 对齐，避免 UI 空了底层仍占名额。
    if (ready.length > 0) {
      const sentSet = new Set(ready);
      setAttachments(_attachments.filter((att) => !sentSet.has(att)));
    } else {
      updateComposerState();
    }
    // 自己发了新消息：进场时钉住的「以下为新消息」已完成提示使命，立刻收起。
    _entryUnreadWindow = false;
    clearPinnedUnreadDivider();
    // 自己发的那条一定要看到，哪怕刚才正在翻上面的历史。
    scrollPin.reset();
    onSend?.(val, ready);
  }

  /**
   * 托盘重画。空列表就整块藏起来，不占高度。
   * 条目自己带状态：uploading 显示百分比、failed 显示错误、done 显示大小。
   */
  function renderTray() {
    while (trayEl.firstChild) trayEl.removeChild(trayEl.firstChild);
    const list = Array.isArray(_attachments) ? _attachments : [];
    if (list.length === 0) {
      trayEl.hidden = true;
      updateComposerState();
      return;
    }
    trayEl.hidden = false;

    for (const att of list) {
      const row = document.createElement('div');
      row.className = 'casual-attach-item';
      row.dataset.status = att.status || 'done';
      row.dataset.attachId = String(att.id || '');

      if (att.kind === 'image' && att.previewUrl) {
        const thumb = document.createElement('img');
        thumb.className = 'casual-attach-thumb';
        thumb.src = att.previewUrl;
        thumb.alt = att.name || '图片';
        row.appendChild(thumb);
      } else {
        const icon = document.createElement('div');
        icon.className = 'casual-attach-icon';
        icon.textContent = att.kind === 'image' ? '[图]' : '[文件]';
        row.appendChild(icon);
      }

      const body = document.createElement('div');
      body.className = 'casual-attach-body';
      const nameEl = document.createElement('div');
      nameEl.className = 'casual-attach-name';
      nameEl.textContent = att.name || '附件';
      const metaEl = document.createElement('div');
      metaEl.className = 'casual-attach-meta';
      if (att.status === 'uploading') {
        const pct = Number.isFinite(att.progress) ? Math.round(att.progress * 100) : null;
        metaEl.textContent = pct == null ? '上传中…' : `上传中 ${pct}%`;
      } else if (att.status === 'failed') {
        metaEl.textContent = att.error ? `失败：${att.error}` : '上传失败，点 × 移除后重试';
      } else {
        metaEl.textContent = att.size ? formatFileSize(att.size) : '已就绪';
      }
      body.appendChild(nameEl);
      body.appendChild(metaEl);
      row.appendChild(body);

      const removeBtn = document.createElement('button');
      removeBtn.className = 'casual-attach-remove';
      removeBtn.type = 'button';
      removeBtn.textContent = '×';
      removeBtn.setAttribute('aria-label', `移除 ${att.name || '附件'}`);
      removeBtn.addEventListener('click', (e) => {
        e?.stopPropagation?.();
        onRemoveAttachment?.(att.id);
        if (!onRemoveAttachment) {
          setAttachments(_attachments.filter((one) => one !== att));
        }
      });
      row.appendChild(removeBtn);

      trayEl.appendChild(row);
    }
    updateComposerState();
  }

  /** 发送键的可用性：有东西可发才亮，上传中一律禁用（不静默吞掉附件）。 */
  function updateComposerState() {
    const uploading = _attachments.some((att) => att && att.status === 'uploading');
    const hasReady = _attachments.some((att) => att && att.status === 'done');
    const hasText = (inputEl.value || '').trim() !== '';
    sendBtn.disabled = uploading || (!hasText && !hasReady);
  }

  function setAttachments(list) {
    _attachments = Array.isArray(list) ? list.slice() : [];
    renderTray();
  }

  function getAttachments() {
    return _attachments.slice();
  }

  backBtn.addEventListener('click', () => {
    onClose?.();
  });

  stickerBtn.addEventListener('click', () => {
    closeAttachMenu();
    onOpenStickers?.();
  });

  attachBtn.addEventListener('click', () => {
    attachMenu.hidden = !attachMenu.hidden;
    attachBtn.setAttribute('aria-expanded', attachMenu.hidden ? 'false' : 'true');
  });

  pickImageBtn.addEventListener('click', () => {
    closeAttachMenu();
    imageInput.click?.();
  });

  pickFileBtn.addEventListener('click', () => {
    closeAttachMenu();
    fileInput.click?.();
  });

  root.addEventListener('click', handleRootClick);

  /** 选完文件：把 FileList 原封不动交给上层，选完立刻清空 input 里的值。 */
  function handlePicked(input, kind) {
    const files = input.files ? Array.from(input.files) : [];
    if (files.length > 0) onAttachmentsPicked?.(files, kind);
    try {
      input.value = '';
    } catch {
      // 假 DOM / 冻结的 input 不支持写 value，忽略
    }
  }

  imageInput.addEventListener('change', () => handlePicked(imageInput, 'image'));
  fileInput.addEventListener('change', () => handlePicked(fileInput, 'file'));

  sendBtn.addEventListener('click', () => {
    handleSend();
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      handleSend();
    }
  });

  // 打字/删字会改变「发送键能不能点」：有附件没文字也能发。
  inputEl.addEventListener('input', () => {
    updateComposerState();
  });

  // 滚动监听：到顶附近触发 onLoadEarlier，并检查未读已读标记
  function handleScroll() {
    if (!_isOpen) return;
    // 程序性重建期间（replaceChildren 把高度打掉、浏览器可能同步抛 scrollTop===0）
    // 一律不算用户到顶，也不在这里做任何贴底判定。
    if (_suppressScrollHandling) return;

    // 「贴着底」由 scroll-pin 自己监听 scroll 维护（attach 先于本监听注册），
    // 这里不再重复调用 scrollPin.onScroll()：只处理位置恢复、顶部补页与已读。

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

  /* ---------------------------- 语音播放 ---------------------------- */

  /** 条目唯一键：entry.id 优先，退到 fileId / url。 */
  function voiceKeyOf(entry, item) {
    return String(entry?.id || item?.fileId || resolveVoiceUrl(item) || '');
  }

  /** 已知秒数：缓存优先（实测更准），退到服务端 durationMs。 */
  function voiceSecondsOf(item, key) {
    const cached = _voiceDurations.get(key);
    if (Number.isFinite(cached) && cached > 0) return cached;
    const ms = Number(item?.durationMs);
    if (Number.isFinite(ms) && ms > 0) return ms / 1000;
    return 0;
  }

  /** 不可播时时长位显示的状态文案。 */
  function voiceUnavailableText(item) {
    return voiceLifecycleStatus(item) === 'expired' ? '已过期' : '语音不可用';
  }

  function detachVoicePlaybackEvents() {
    if (!_voiceDetach) return;
    const detach = _voiceDetach;
    _voiceDetach = null;
    detach();
  }

  /**
   * 为「这一次播放」绑定一组回调：闭包里带播代次 gen 与这条语音自己的 url。
   * A 还在 loading 就切到 B 时，A 迟到的 loadedmetadata / error 会因
   * gen 不匹配且 audio.currentSrc 已指向 B 而被丢弃，绝不污染 B 的时长或错误态。
   */
  function bindVoicePlaybackEvents(audio, gen, key, url) {
    const isCurrent = () => gen === _voicePlayGen && _playingVoiceKey === key;
    const baseHref = typeof document?.baseURI === 'string' ? document.baseURI : '';
    const sourceMatches = () => voiceSourceMatches(audio.currentSrc || audio.src, url, baseHref);

    const onMetadata = () => {
      if (!isCurrent() || !sourceMatches()) return;
      const duration = Number(audio.duration);
      if (Number.isFinite(duration) && duration > 0) {
        _voiceDurations.set(key, duration);
        syncVoiceUi();
      }
    };
    const onPlaying = () => {
      if (!isCurrent() || !sourceMatches()) return;
      _playingVoiceState = 'playing';
      syncVoiceUi();
    };
    const onPause = () => {
      if (!isCurrent()) return;
      if (_playingVoiceState !== 'playing') return;
      _playingVoiceKey = null;
      _playingVoiceUrl = '';
      _playingVoiceState = 'idle';
      detachVoicePlaybackEvents();
      syncVoiceUi();
    };
    const onError = () => {
      if (!isCurrent()) return;
      _playingVoiceState = 'error';
      syncVoiceUi();
    };

    audio.addEventListener?.('loadedmetadata', onMetadata);
    audio.addEventListener?.('playing', onPlaying);
    audio.addEventListener?.('pause', onPause);
    audio.addEventListener?.('ended', onPause);
    audio.addEventListener?.('error', onError);
    _voiceDetach = () => {
      audio.removeEventListener?.('loadedmetadata', onMetadata);
      audio.removeEventListener?.('playing', onPlaying);
      audio.removeEventListener?.('pause', onPause);
      audio.removeEventListener?.('ended', onPause);
      audio.removeEventListener?.('error', onError);
    };
  }

  /** 延迟创建唯一 <audio>；Node 单测没有 Audio 时返回 null（优雅降级为不可播）。 */
  function ensureVoiceAudio() {
    if (_voiceAudio) return _voiceAudio;
    let audio = null;
    try {
      audio = typeof createAudio === 'function'
        ? createAudio()
        : (typeof globalThis.Audio === 'function' ? new globalThis.Audio() : null);
    } catch {
      audio = null;
    }
    if (!audio || typeof audio.play !== 'function') return null;
    // 监听按「每次播放」绑定（见 bindVoicePlaybackEvents），这里不挂全局回调：
    // 否则切歌时旧曲目的迟到事件分不清代次。
    _voiceAudio = audio;
    return audio;
  }

  /** 立刻停止并回到空闲；先作废旧代次并解绑，再 pause，迟到的 pause 也不会误伤新曲目。 */
  function stopVoicePlayback() {
    const audio = _voiceAudio;
    const hadPlaying = _playingVoiceKey !== null;
    _voicePlayGen += 1;
    _playingVoiceKey = null;
    _playingVoiceUrl = '';
    _playingVoiceState = 'idle';
    detachVoicePlaybackEvents();
    if (audio) {
      try {
        audio.pause();
      } catch {
        // 某些 WebView 在 src 未就绪时 pause 会抛，忽略
      }
      try {
        audio.currentTime = 0;
      } catch {
        // currentTime 只读 / 未就绪，忽略
      }
    }
    if (hadPlaying) syncVoiceUi();
  }

  /** 销毁时解绑全部 audio 监听并丢掉实例（不能把解码器与回调留在闭包里）。 */
  function disposeVoiceAudio() {
    _voicePlayGen += 1;
    detachVoicePlaybackEvents();
    _voiceAudio = null;
  }

  /**
   * 点播放：单全局 <audio> 严格互斥。
   * 点自己正在播/加载的那条 = 停止；点别的先把上一条停掉再起新的。
   */
  function toggleVoicePlayback(key, url) {
    if (!key || !url) return;
    if (_playingVoiceKey === key && (_playingVoiceState === 'playing' || _playingVoiceState === 'loading')) {
      stopVoicePlayback();
      return;
    }
    stopVoicePlayback();
    const audio = ensureVoiceAudio();
    if (!audio) {
      _playingVoiceKey = key;
      _playingVoiceUrl = url;
      _playingVoiceState = 'error';
      syncVoiceUi();
      return;
    }
    // 每次起播都是新代次：上一首迟到的 loadedmetadata / error / play reject 全部作废。
    const gen = ++_voicePlayGen;
    _playingVoiceKey = key;
    _playingVoiceUrl = url;
    _playingVoiceState = 'loading';
    bindVoicePlaybackEvents(audio, gen, key, url);
    try {
      audio.src = url;
    } catch {
      _playingVoiceState = 'error';
      syncVoiceUi();
      return;
    }
    syncVoiceUi();
    let playing = null;
    try {
      playing = audio.play();
    } catch {
      _playingVoiceState = 'error';
      syncVoiceUi();
      return;
    }
    // 自动播放策略 / 网络拒绝都会 reject：安全切错误态，绝不产生未处理拒绝。
    Promise.resolve(playing).catch(() => {
      if (gen !== _voicePlayGen || _playingVoiceKey !== key) return;
      _playingVoiceState = 'error';
      syncVoiceUi();
    });
  }

  /** 原地同步所有语音条目的播放态 / 时长 / 错误提示，零 DOM 重建。 */
  function syncVoiceUi() {
    const nodes = listEl.querySelectorAll('.casual-voice');
    for (const rawNode of nodes) {
      const node = /** @type {HTMLElement} */ (rawNode);
      const key = node.dataset && node.dataset.voiceKey ? String(node.dataset.voiceKey) : '';
      if (!key) continue;
      const state = key === _playingVoiceKey ? _playingVoiceState : 'idle';
      node.classList.toggle('is-playing', state === 'playing');
      node.classList.toggle('is-loading', state === 'loading');
      node.classList.toggle('is-error', state === 'error');

      const playBtn = node.querySelector('.casual-voice-play');
      if (playBtn) {
        playBtn.setAttribute('aria-pressed', state === 'playing' ? 'true' : 'false');
      }
      const errorEl = /** @type {HTMLElement|null} */ (node.querySelector('.casual-voice-error'));
      if (errorEl) errorEl.hidden = state !== 'error';

      if (node.dataset.playable === 'false') continue;
      const durationEl = node.querySelector('.casual-voice-duration');
      if (durationEl) {
        const cached = _voiceDurations.get(key);
        if (Number.isFinite(cached) && cached > 0) durationEl.textContent = formatVoiceDuration(cached);
      }
    }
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
        // 跨设备镜像的图只有 previewUrl：优先用 url，退到 previewUrl 至少能看缩略图。
        const src = item?.url || item?.previewUrl || '';
        img.src = src;
        img.alt = '图片';
        if (typeof onOpenImage === 'function' && src) {
          imgWrap.classList.add('is-clickable');
          imgWrap.addEventListener('click', () => openImageAt(entry, src, item));
        }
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
        // 文件夹在手机上打不开（那是宿主机本地目录），只能展示；
        // 普通文件走预览层，且**不给 downloadUrl**：Android 壳的下载入口只放行
        // workspace content 路径，给了就是点了必报错的假按钮。
        const isDir = item?.isDirectory === true || item?.mime === 'inode/directory';
        const missing = item?.status === 'missing';
        const elsewhere = item?.status === 'elsewhere';
        const canOpen = !isDir
          && !missing
          && !elsewhere
          && typeof item?.url === 'string'
          && item.url.length > 0
          && typeof onOpenFile === 'function';

        const fileBox = document.createElement(isDir ? 'div' : 'button');
        if (isDir) {
          fileBox.className = 'casual-file is-directory';
        } else {
          // 这里必须是 button：createElement 的联合类型不认 type/disabled，先强转再写。
          const asButton = /** @type {HTMLButtonElement} */ (fileBox);
          asButton.type = 'button';
          asButton.className = canOpen ? 'casual-file is-clickable' : 'casual-file is-disabled';
        }
        const fIcon = document.createElement('div');
        fIcon.className = 'casual-file-icon';
        fIcon.textContent = isDir ? '[文件夹]' : '[文件]';
        const fInfo = document.createElement('div');
        fInfo.className = 'casual-file-info';
        const fName = document.createElement('div');
        fName.className = 'casual-file-name';
        fName.textContent = item?.name || (isDir ? '未命名文件夹' : '未知文件');
        const fMeta = document.createElement('div');
        fMeta.className = 'casual-file-meta';
        let meta;
        if (isDir) {
          meta = missing ? '原目录已移走' : '文件夹 · 桌面端本地目录';
        } else if (missing) {
          meta = '文件已过期或移走';
        } else if (elsewhere) {
          meta = '位于其他设备';
        } else {
          meta = [item?.mime, item?.size ? formatFileSize(item.size) : null].filter(Boolean).join(' · ') || '文件';
        }
        fMeta.textContent = meta;
        fInfo.appendChild(fName);
        fInfo.appendChild(fMeta);
        fileBox.appendChild(fIcon);
        fileBox.appendChild(fInfo);
        if (canOpen) {
          fileBox.addEventListener('click', () => {
            onOpenFile(item, entry);
          });
        } else if (!isDir) {
          /** @type {HTMLButtonElement} */ (fileBox).disabled = true;
        }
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
        const key = voiceKeyOf(entry, item);
        const url = resolveVoiceUrl(item);
        const playable = Boolean(url) && !isVoiceUnavailable(item);
        const text = typeof item?.text === 'string' ? item.text : '';

        const voiceBox = document.createElement('div');
        voiceBox.className = 'casual-voice';
        voiceBox.dataset.voiceKey = key;
        voiceBox.dataset.playable = playable ? 'true' : 'false';
        // 重建出来的气泡也要立刻反映当前播放态：正在播的条目在重绘后无缝续接。
        const currentState = key !== '' && key === _playingVoiceKey ? _playingVoiceState : 'idle';
        if (currentState === 'playing') voiceBox.classList.add('is-playing');
        if (currentState === 'loading') voiceBox.classList.add('is-loading');
        if (currentState === 'error') voiceBox.classList.add('is-error');

        const bar = document.createElement('div');
        bar.className = 'casual-voice-bar';

        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'casual-voice-play';
        playBtn.setAttribute('aria-label', '播放语音');
        playBtn.setAttribute('aria-pressed', currentState === 'playing' ? 'true' : 'false');
        playBtn.disabled = !playable;

        const icon = document.createElement('span');
        icon.className = 'casual-voice-icon';
        icon.setAttribute('aria-hidden', 'true');
        playBtn.appendChild(icon);

        const waves = document.createElement('span');
        waves.className = 'casual-voice-waves';
        waves.setAttribute('aria-hidden', 'true');
        for (let i = 0; i < 3; i += 1) waves.appendChild(document.createElement('i'));
        playBtn.appendChild(waves);

        const durationEl = document.createElement('span');
        durationEl.className = 'casual-voice-duration';
        durationEl.textContent = playable
          ? (formatVoiceDuration(voiceSecondsOf(item, key)) || '语音')
          : voiceUnavailableText(item);
        playBtn.appendChild(durationEl);

        if (playable) {
          playBtn.addEventListener('click', () => toggleVoicePlayback(key, url));
        }
        bar.appendChild(playBtn);

        if (text) {
          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'casual-voice-transcript-toggle';
          const expandedAtRender = _expandedVoiceTexts.has(key);
          toggle.textContent = expandedAtRender ? '收起文字' : '转文字';
          toggle.setAttribute('aria-expanded', expandedAtRender ? 'true' : 'false');
          toggle.addEventListener('click', () => {
            if (_expandedVoiceTexts.has(key)) _expandedVoiceTexts.delete(key);
            else _expandedVoiceTexts.add(key);
            const expanded = _expandedVoiceTexts.has(key);
            transcriptEl.hidden = !expanded;
            toggle.textContent = expanded ? '收起文字' : '转文字';
            toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            // 展开把底部撑高：贴底的人顺手跟住，翻历史的人不动。
            if (expanded && _isOpen && scrollPin.isPinned()) scrollPin.follow();
          });
          bar.appendChild(toggle);
        }
        voiceBox.appendChild(bar);

        const transcriptEl = document.createElement('div');
        transcriptEl.className = 'casual-voice-transcript';
        transcriptEl.textContent = text;
        transcriptEl.hidden = !(key !== '' && _expandedVoiceTexts.has(key));
        voiceBox.appendChild(transcriptEl);

        const errorEl = document.createElement('button');
        errorEl.type = 'button';
        errorEl.className = 'casual-voice-error';
        errorEl.textContent = '语音加载失败，点此重试';
        errorEl.hidden = currentState !== 'error';
        if (playable) {
          // 错误提示本身就是重试入口：不用回去再找小三角。
          errorEl.addEventListener('click', () => toggleVoicePlayback(key, url));
        }
        voiceBox.appendChild(errorEl);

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

  /**
   * 单条闲聊条目的渲染指纹。
   *
   * 尾部增量追加要求「已渲染的每一条都没变、只是末尾多了几条」，所以指纹必须
   * 逐条可比，而不是只算一个整表哈希。未读分隔线不在指纹里：它已经与列表解耦，
   * 归零/移动只增删分隔线节点，绝不清空重建整棵列表。
   */
  function entrySignature(entry) {
    if (!entry || typeof entry !== 'object') return '';
    const item = entry.item ? entry.item : {};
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
    const localPart = entry.pending || entry.failed ? `|p${entry.pending ? 1 : 0}f${entry.failed ? 1 : 0}` : '';
    // 附件：从本地乐观态换成服务端正式 URL、或状态变失效时必须重绘
    const attachPart = item.kind === 'file' || item.kind === 'image'
      ? `|${item.url || ''}:${item.previewUrl || ''}:${item.status || ''}:${item.isDirectory ? 1 : 0}:${item.name || ''}`
      : '';
    // 语音：地址 / 生命周期 / 时长会改变播放能力与显示，必须纳入；
    // 展开态不进指纹——点「转文字」只切节点显隐，绝不触发列表重绘。
    const voicePart = item.kind === 'voice'
      ? `|${resolveVoiceUrl(item)}:${voiceLifecycleStatus(item)}:${item.durationMs || 0}`
      : '';
    return `${entry.id || ''}~${entry.actor || ''}~${entry.occurredAt || 0}~${item.kind || ''}~${text.length}~${text.slice(0, 16)}${cardPart}${approvalPart}${callPart}${localPart}${attachPart}${voicePart}`;
  }

  /** 条目序列指纹：用来判定「这一次 setState 真的需要重建列表吗」。 */
  function entriesSignature(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return '';
    return entries.map(entrySignature).join('\n');
  }

  /**
   * 点开一张闲聊图片：把当前列表里所有能显示的图汇总成一组，带上被点的那张的序号。
   * 灯箱要能左右翻，所以给的是整组而不是单张。
   */
  function openImageAt(entry, src, item) {
    if (typeof onOpenImage !== 'function') return;
    const items = [];
    let index = -1;
    const list = Array.isArray(_state.entries) ? _state.entries : [];
    for (const one of list) {
      const it = one && one.item;
      if (!it || it.kind !== 'image') continue;
      const url = it.url || it.previewUrl || '';
      if (!url) continue;
      if (one === entry || (entry && one.id === entry.id)) index = items.length;
      items.push({ src: url, caption: it.note || it.name || '' });
    }
    if (items.length === 0) return;
    onOpenImage(items, index >= 0 ? index : 0);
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

  /** 条目时间分隔线位置：超过 5 分钟或首条有效时间。 */
  function buildTimeBreaks(entries) {
    let lastTime = 0;
    return entries.map((entry) => {
      const entryTime = entry?.occurredAt ? new Date(entry.occurredAt).getTime() : 0;
      if (entryTime && (!lastTime || Math.abs(entryTime - lastTime) >= FIVE_MINUTES_MS)) {
        lastTime = entryTime;
        return entryTime;
      }
      return 0;
    });
  }

  function createTimeDivider(time) {
    const timeDivider = document.createElement('div');
    timeDivider.className = 'casual-time-divider';
    const timeSpan = document.createElement('span');
    timeSpan.className = 'casual-time-divider-text';
    timeSpan.textContent = formatCasualTime(time);
    timeDivider.appendChild(timeSpan);
    return timeDivider;
  }

  function createUnreadDividerEl() {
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
    return unreadDivider;
  }

  /** 兼容极简假 DOM：优先 Element.remove()，没有就走上层 removeChild。 */
  function removeNode(node) {
    if (!node) return;
    if (typeof node.remove === 'function') {
      node.remove();
      return;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
  }

  /** 按当前助手信息重画头像框内容（占位解除时用）。 */
  function fillAvatar(avatarBox) {
    while (avatarBox.firstChild) avatarBox.removeChild(avatarBox.firstChild);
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
  }

  /**
   * 按当前 DOM 的实际相邻关系重算分组 class 与头像占位。
   *
   * 增量追加、未读分隔线移动/删除、时间分隔线增删之后都靠它把新旧行同步成
   * 与全量渲染 100% 一致：只做 class 与头像子节点的原地同步，绝不重建气泡，
   * 所以正在播放的语音、已挂载卡片 iframe 与用户正在看的行都不会被换掉。
   */
  function refreshRowGrouping() {
    const kids = Array.from(listEl.children || []).map((node) => /** @type {HTMLElement} */ (node));
    const metaByNode = new Map();
    for (const node of kids) {
      if (!node || !node.classList) continue;
      if (!node.classList.contains('casual-row') || node.classList.contains('casual-row-system')) continue;
      metaByNode.set(node, {
        actor: node.dataset && node.dataset.actor
          ? node.dataset.actor
          : (node.classList.contains('casual-row--user') ? 'user' : 'agent'),
      });
    }
    for (let i = 0; i < kids.length; i += 1) {
      const node = kids[i];
      const meta = metaByNode.get(node);
      if (!meta) continue;
      // 只有「紧邻的兄弟行」才算连续：时间/未读分隔线、系统提示行都会自然断开分组。
      const prevMeta = metaByNode.get(kids[i - 1]) || null;
      const nextMeta = metaByNode.get(kids[i + 1]) || null;
      const consecutivePrev = Boolean(prevMeta) && prevMeta.actor === meta.actor;
      const consecutiveNext = Boolean(nextMeta) && nextMeta.actor === meta.actor;
      node.classList.toggle('casual-row--consecutive', consecutivePrev);
      node.classList.toggle('casual-row--group-start', !consecutivePrev && consecutiveNext);
      node.classList.toggle('casual-row--group-end', consecutivePrev && !consecutiveNext);
      if (meta.actor === 'agent') {
        const avatarBox = node.querySelector('.casual-avatar');
        if (!avatarBox) continue;
        if (consecutiveNext) {
          if (!avatarBox.classList.contains('casual-avatar--empty')) {
            while (avatarBox.firstChild) avatarBox.removeChild(avatarBox.firstChild);
          }
          avatarBox.classList.add('casual-avatar--empty');
        } else {
          avatarBox.classList.remove('casual-avatar--empty');
          if (!avatarBox.firstChild) fillAvatar(avatarBox);
        }
      }
    }
  }

  /**
   * 构建一行消息。系统提示行返回独立居中节点；分组 class 与头像占位
   * 统一交给 refreshRowGrouping 收口，保证增量追加与全量渲染结果一致。
   */
  function createEntryRow(entry) {
    const { element: itemContent, transparentBubble, isSystem } = renderItemContent(entry.item, entry);

    if (isSystem) {
      const sysRow = document.createElement('div');
      sysRow.className = 'casual-row-system';
      sysRow.appendChild(itemContent);
      return { node: sysRow, system: true };
    }

    const row = document.createElement('div');
    const actor = entry.actor === 'user' ? 'user' : 'agent';
    row.className = `casual-row casual-row--${actor} casual-row-id-${entry.id}`;
    row.dataset.actor = actor;
    if (entry.id !== undefined) row.dataset.entryId = String(entry.id);

    if (actor === 'agent') {
      const avatarBox = document.createElement('div');
      avatarBox.className = 'casual-avatar';
      fillAvatar(avatarBox);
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
    return { node: row, system: false };
  }

  function pushRenderedEntry(entry, built, timeBreak, timeDividerNode = null) {
    _renderedEntries.push({
      id: entry && entry.id !== undefined ? entry.id : null,
      signature: entrySignature(entry),
      node: built.node,
      timeDividerNode,
      hasCard: Boolean(entry && entry.item && entry.item.kind === 'card'),
      system: built.system,
      timeBreak: Boolean(timeBreak),
    });
  }

  /** 全量重建：只为当前 entries 建行；未读分隔线由 syncUnreadDivider 单独维护。 */
  function buildAllRows(entries) {
    const timeBreaks = buildTimeBreaks(entries);
    _renderedEntries = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const timeDividerNode = timeBreaks[i] ? createTimeDivider(timeBreaks[i]) : null;
      if (timeDividerNode) listEl.appendChild(timeDividerNode);
      const built = createEntryRow(entry);
      listEl.appendChild(built.node);
      pushRenderedEntry(entry, built, timeBreaks[i], timeDividerNode);
    }
    const first = entries[0];
    _renderedFirstId = first && first.id !== undefined && first.id !== null ? String(first.id) : null;
  }

  /**
   * 计算能否走「共享前缀 + 尾部原地修补」替代整表重建。
   * 返回可复用的前缀长度（>= 1），无法安全修补则返回 -1（退回整表重建）：
   * - 纯尾部追加（模型回复 1→2→3 条）：prefixLen === _renderedEntries.length
   * - 乐观发送转服务端确认 / 重试状态变更：prefixLen === _renderedEntries.length - 1
   * - 被摘掉的尾部含卡片条目时强制退回重建，确保 disposeMountedCards() 不漏注销桥。
   */
  function computeTailPatchPrefix(entries, timeBreaks) {
    if (!Array.isArray(entries) || entries.length === 0) return -1;
    if (_renderedEntries.length === 0) return -1;
    const minLen = Math.min(_renderedEntries.length, entries.length);
    let prefixLen = 0;
    while (prefixLen < minLen) {
      const meta = _renderedEntries[prefixLen];
      if (!meta || !meta.node || meta.node.parentNode !== listEl) break;
      if (meta.timeDividerNode && meta.timeDividerNode.parentNode !== listEl) break;
      if (entrySignature(entries[prefixLen]) !== meta.signature) break;
      if (Boolean(timeBreaks[prefixLen]) !== meta.timeBreak) break;
      prefixLen += 1;
    }
    if (prefixLen === 0) return -1;
    for (let i = prefixLen; i < _renderedEntries.length; i += 1) {
      if (_renderedEntries[i] && _renderedEntries[i].hasCard) return -1;
    }
    return prefixLen;
  }

  /** 尾部原地修补：前 prefixLen 条旧节点零销毁，只摘掉变更尾部并追加新尾部。 */
  function patchTailEntries(entries, prefixLen, timeBreaks) {
    for (let i = _renderedEntries.length - 1; i >= prefixLen; i -= 1) {
      const meta = _renderedEntries[i];
      if (!meta) continue;
      removeNode(meta.node);
      if (meta.timeDividerNode) removeNode(meta.timeDividerNode);
    }
    _renderedEntries.length = prefixLen;
    for (let i = prefixLen; i < entries.length; i += 1) {
      const entry = entries[i];
      const timeDividerNode = timeBreaks[i] ? createTimeDivider(timeBreaks[i]) : null;
      if (timeDividerNode) listEl.appendChild(timeDividerNode);
      const built = createEntryRow(entry);
      listEl.appendChild(built.node);
      pushRenderedEntry(entry, built, timeBreaks[i], timeDividerNode);
    }
  }

  /** 提取用于锚定未读分隔线的条目键（字符串）。 */
  function unreadAnchorKey(entry) {
    if (!entry || entry.id === undefined || entry.id === null) return '';
    return String(entry.id);
  }

  /**
   * 计算本次渲染应把「以下为新消息」分隔线插在 entries 的哪一条之前（-1 = 不显示）。
   *
   * 方案 A（微信 / Telegram 风格）：
   * - 面板未开（!_isOpen）：直接按 rawUnread 定位（供关闭态预热与单测）；
   * - 面板开着（_isOpen）：
   *   1. 已有钉住的 _pinnedUnreadAnchorId：只要锚点仍在列表里、且其后没有新的用户消息，
   *      即使已读回包把 _state.unread 归零或助手继续连发，仍稳稳钉在原位置不闪走；
   *      锚点消失或用户在其后发出新消息（文字/附件/贴纸）时自动清掉；
   *   2. 尚无钉住的锚点且 rawUnread > 0：只在入场未读窗口（_entryUnreadWindow）或
   *      用户翻历史（!wasPinned）时钉住首条未读并展示；贴底实时看回复返回 -1（静默已读）。
   */
  function resolveUnreadDividerIndex(entries, rawUnread, wasPinned) {
    const total = Array.isArray(entries) ? entries.length : 0;
    const count = Number.isFinite(rawUnread) ? Math.max(0, Math.floor(rawUnread)) : 0;
    if (total === 0) {
      _pinnedUnreadAnchorId = null;
      return -1;
    }

    if (!_isOpen) {
      return count > 0 ? Math.max(0, total - count) : -1;
    }

    if (_pinnedUnreadAnchorId) {
      const idx = entries.findIndex((entry) => unreadAnchorKey(entry) === _pinnedUnreadAnchorId);
      if (idx < 0) {
        _pinnedUnreadAnchorId = null;
      } else {
        for (let i = idx + 1; i < total; i += 1) {
          if (entries[i] && entries[i].actor === 'user') {
            _pinnedUnreadAnchorId = null;
            return -1;
          }
        }
        return idx;
      }
    }

    if (count > 0 && (_entryUnreadWindow || !wasPinned)) {
      const targetIdx = Math.max(0, total - count);
      const key = unreadAnchorKey(entries[targetIdx]);
      if (key) _pinnedUnreadAnchorId = key;
      return targetIdx;
    }

    return -1;
  }

  /**
   * 未读分隔线与列表解耦：只在目标位置原地插入/移动/移除，零 replaceChildren、零卡片重载。
   * @param {number} targetIndex
   * @returns {boolean} 是否改动了 DOM（决定贴底用户要不要补跟一次）
   */
  function syncUnreadDivider(targetIndex) {
    const existing = listEl.querySelector('.casual-unread-divider');
    if (typeof targetIndex !== 'number' || targetIndex < 0) {
      if (!existing) return false;
      removeNode(existing);
      return true;
    }

    const meta = _renderedEntries[targetIndex];
    const targetRow = meta && meta.node;
    if (!targetRow || targetRow.parentNode !== listEl) return false;
    if (existing) {
      if (existing.nextSibling === targetRow) return false;
      listEl.insertBefore(existing, targetRow);
      return true;
    }
    listEl.insertBefore(createUnreadDividerEl(), targetRow);
    return true;
  }

  /** 清除停留在闲聊期间钉住的未读分隔线（用户发新消息 / 退出闲聊时调用）。 */
  function clearPinnedUnreadDivider() {
    const hadPinned = _pinnedUnreadAnchorId !== null;
    _pinnedUnreadAnchorId = null;
    if (!hadPinned) return;
    const rawUnread = typeof _state.unread === 'number' && _state.unread > 0 ? _state.unread : 0;
    if (_isOpen || rawUnread === 0) {
      if (syncUnreadDivider(-1)) refreshRowGrouping();
    }
  }

  /**
   * 刷新整棵消息列表 DOM
   * @param {boolean} [hasEntriesUpdate]
   */
  function renderMessages(hasEntriesUpdate = false) {
    // 1. 骨架屏与更早加载提示
    const entries = Array.isArray(_state.entries) ? _state.entries : [];
    const hasEntries = entries.length > 0;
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

    // 重建前记下位置与顶部条目：replaceChildren 会先把容器高度打掉，之后再读就晚了。
    const prevTop = Number(messagesWrap.scrollTop) || 0;
    const prevHeight = Number(messagesWrap.scrollHeight) || 0;
    const prevFirstId = _renderedFirstId;
    const wasPinned = scrollPin.isPinned();

    const rawUnread = typeof _state.unread === 'number' && _state.unread > 0 ? _state.unread : 0;
    const unreadDividerIndex = resolveUnreadDividerIndex(entries, rawUnread, wasPinned);
    if (_isOpen && _entryUnreadWindow && _state.loading !== true && (hasEntries || hasEntriesUpdate)) {
      _entryUnreadWindow = false;
    }

    const nextSignature = entriesSignature(entries);

    const forceRebuild = _renderedSignature === UNRENDERED_SIGNATURE || _renderedSignature === '\u0000approvals';
    let mode = 'none';
    let patchPrefix = -1;
    let nextTimeBreaks = null;
    if (nextSignature !== _renderedSignature) {
      _renderedSignature = nextSignature;
      if (!forceRebuild) {
        nextTimeBreaks = buildTimeBreaks(entries);
        patchPrefix = computeTailPatchPrefix(entries, nextTimeBreaks);
      }
      mode = patchPrefix > 0 ? 'patch' : 'rebuild';
    }

    if (mode === 'rebuild') {
      try {
        _suppressScrollHandling = true;
        // 重建前先把上一批卡片放掉：否则桥里会留一堆指向已卸载 iframe 的登记
        disposeMountedCards();
        listEl.replaceChildren();
        _renderedEntries = [];
        _renderedFirstId = null;

        if (hasEntries) buildAllRows(entries);

        // 未读分隔线单独维护：不在全量循环里混着建，unread 变化才能只动这一个节点。
        syncUnreadDivider(unreadDividerIndex);
        refreshRowGrouping();

        if (!_isOpen) {
          _restoredTop = null;
          return;
        }
        if (!hasEntries) return;

        if (wasPinned) {
          // 贴底是 pin 自己滚的，scroll-pin 的 pinTarget 认得出来，不用归位标记。
          _restoredTop = null;
        } else {
          // 非贴底：位置必须还原。否则这一轮轮询就把正在看历史的人丢回顶部，
          // 紧接着的 scrollTop <= 40 判据又会把它当成「用户到顶」反复补页。
          // 顶部条目变了说明前面插进了更早的一页，按新增高度下移，正在看的那几行不动。
          const nextFirstId = _renderedFirstId;
          const grown = (Number(messagesWrap.scrollHeight) || 0) - prevHeight;
          const prepended = prevFirstId !== null && nextFirstId !== null && prevFirstId !== nextFirstId;
          messagesWrap.scrollTop = prevTop + (prepended && grown > 0 ? grown : 0);
          _restoredTop = Number(messagesWrap.scrollTop) || 0;
        }
      } finally {
        _suppressScrollHandling = false;
        // 浏览器可能在 replaceChildren 期间同步派发 scrollTop===0 的 scroll：
        // scroll-pin 自己会把贴底意图翻成 false，这里按重建前的用户意图恢复。
        if (scrollPin.isPinned() !== wasPinned) scrollPin.setPinned(wasPinned);
      }
      if (wasPinned) scrollPin.follow();
      return;
    }

    if (mode === 'patch') {
      let dividerChanged = false;
      try {
        _suppressScrollHandling = true;
        patchTailEntries(entries, patchPrefix, nextTimeBreaks || buildTimeBreaks(entries));
        dividerChanged = syncUnreadDivider(unreadDividerIndex);
        refreshRowGrouping();
      } finally {
        _suppressScrollHandling = false;
        if (scrollPin.isPinned() !== wasPinned) scrollPin.setPinned(wasPinned);
      }
      if (_isOpen && wasPinned) scrollPin.follow();
      else if (_isOpen && dividerChanged && scrollPin.isPinned()) scrollPin.follow();
      return;
    }

    // 条目一条都没变：未读分隔线仍可能移动/归零。只原地增删分隔线节点，
    // 绝不清空重建整棵消息列表（模型回复期间 unread 0→1→0 不会再闪两次）。
    const dividerChanged = syncUnreadDivider(unreadDividerIndex);
    if (dividerChanged) {
      refreshRowGrouping();
      if (_isOpen && wasPinned && scrollPin.isPinned()) scrollPin.follow();
    }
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
        if (!isSaveableCallCard(card)) {
          // task_card / chat_note 存下去会被服务端改写成空卡，所以抽屉里也不给按钮，
          // 只留一行只读预览，让用户看得出这条通话里到底提了什么。
          const preview = document.createElement('span');
          preview.className = 'casual-call-drawer-card-preview';
          preview.textContent = callCardPreviewText(card);
          row.appendChild(preview);
          cardsList.appendChild(row);
          continue;
        }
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

  /** 抽屉里非可存卡片的一行只读预览：状态 + 摘要/正文前段。 */
  function callCardPreviewText(card) {
    const block = card && card.block && typeof card.block === 'object' ? card.block : null;
    const kind = casualCardKindOf(card);
    if (kind === 'task_card' && block) {
      const label = { running: '进行中', completed: '已完成', failed: '失败', aborted: '已中止' }[block.status] || '进行中';
      const body = String(block.resultText || block.summary || '');
      return body ? `${label} · ${body.slice(0, 60)}` : label;
    }
    if (kind === 'chat_note' && block) {
      const text = String(block.text || '');
      return text ? `已发到聊天 · ${text.slice(0, 60)}` : '已发到聊天';
    }
    return '';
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
   * 图片、贴纸是异步撑高的：撑开时用户本来就贴着底，就继续贴着底；
   * 翻历史时（scrollPin.isPinned() === false）绝不能强拽回底部——尤其新消息的头像 <img>
   * 每次到达都会触发 load，调 scrollToLatest()（强 pin）会把正在翻历史的人直接拉回最底。
   */
  function handleMediaLoad(e) {
    if (!_isOpen) return;
    const target = e && e.target;
    const tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
    if (tag === 'IMG') scrollPin.follow();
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
    // 「对方正在输入…」出现/消失会改变列表底部高度：贴底的人要跟着走，
    // 看历史的人必须纹丝不动。记下变化前的显隐，渲染后再决定要不要补跟。
    const prevTyping = !typingEl.hidden;
    typingEl.hidden = !_state.typing;
    const typingChanged = prevTyping !== Boolean(_state.typing);

    // 4.5 通话入口：样式包拒绝（showCallButton === false）就整颗收起来
    const callVisible = _state.showCallButton !== false;
    callBtn.hidden = !callVisible;
    // 顶栏左右要对称：按钮出现时收起右侧的 44px 占位，否则标题会整体往右偏
    headerSpacer.hidden = callVisible;
    callBtn.classList.toggle('casual-header-call--active', _state.callActive === true);
    root.classList.toggle('is-call-active', _state.callActive === true);

    // 5. 渲染消息
    renderMessages(Array.isArray(/** @type {Record<string, any>} */ (partial).entries));

    // 5.5 typing 显隐变化跟底：即使 renderMessages 因签名未变早退也要补一次。
    // 只用 scroll-pin 记住的用户意图：翻历史的人 isPinned() 已是 false，不会被拽回底部。
    if (typingChanged && _isOpen && scrollPin.isPinned()) {
      scrollPin.follow();
    }

    // 6. 通话记录抽屉：跟随同一份 entries 重绘（摘要热更新 / 保存状态）
    renderCallDrawer();

    // 若当前已处于打开状态且有未读消息，尝试触发已读
    if (_isOpen) {
      checkMarkRead();
    }
  }

  function open() {
    _isOpen = true;
    _entryUnreadWindow = true;
    // 打开瞬间若本地已有退出期间积攒的未读，立刻把锚点钉在首条未读条目上，
    // 防止紧随其后的 refresh / markRead 回包把它 100ms 闪没。
    const entries = Array.isArray(_state.entries) ? _state.entries : [];
    const rawUnread = typeof _state.unread === 'number' && _state.unread > 0 ? Math.floor(_state.unread) : 0;
    if (!_pinnedUnreadAnchorId && rawUnread > 0 && entries.length > 0) {
      const key = unreadAnchorKey(entries[Math.max(0, entries.length - rawUnread)]);
      if (key) _pinnedUnreadAnchorId = key;
    }
    root.hidden = false;
    // 打开时数据可能还没到，先挂钩；条目回来重建列表时再跟一次底。
    scrollPin.reset();
    scrollToLatest();
    checkMarkRead();
  }

  function close() {
    _isOpen = false;
    _entryUnreadWindow = false;
    clearPinnedUnreadDivider();
    root.hidden = true;
    closeAttachMenu();
    closeCallDrawer();
    // 离开闲聊立刻静音：不能把声音留在后台继续放。
    stopVoicePlayback();
  }

  /** 清空输入框草稿：换 Agent / 登出时不能把旧草稿带给新对象。 */
  function clearDraft() {
    inputEl.value = '';
    // 托盘里的东西属于上一段对话：连图带进度一起清，objectURL 由上层释放。
    setAttachments([]);
    try {
      imageInput.value = '';
      fileInput.value = '';
    } catch {
      // 假 DOM 不支持写 value，忽略
    }
    updateComposerState();
  }

  /**
   * 清掉只属于「这一段会话」的本地记账：草稿、已读去重、加载更早的节流。
   * 旧条目的 id 一律作废，新对象/新登录从头开始。
   */
  function reset() {
    _readGen += 1;
    _entryUnreadWindow = false;
    _pinnedUnreadAnchorId = null;
    _markedReadIds.clear();
    _markReadInFlight.clear();
    _lastLoadEarlierTime = 0;
    // 换 Agent 后列表全变了：指纹必须回到「尚未渲染」，否则下一次空快照会被误判成「没变化」。
    // 已渲染条目元数据同样必须清空：卡片桥已被 disposeMountedCards() 拆掉，
    // 留着旧 _renderedEntries 会让下一份「前缀恰好相同」的列表误走 append，
    // 把已注销的死卡片留在屏上（增量追加只允许发生在同一段未重置的渲染里）。
    _renderedSignature = UNRENDERED_SIGNATURE;
    _renderedEntries = [];
    _renderedFirstId = null;
    disposeMountedCards();
    closeAttachMenu();
    clearDraft();
    closeCallDrawer();
    // 换 Agent / 登出：声音必须停，展开态与实测时长都属于上一段会话，一并作废。
    stopVoicePlayback();
    _expandedVoiceTexts.clear();
    _voiceDurations.clear();
  }

  function isOpen() {
    return _isOpen;
  }

  function destroy() {
    _isOpen = false;
    _entryUnreadWindow = false;
    _pinnedUnreadAnchorId = null;
    // 先断开尺寸观察，再拆树：断树会把消息视口缩成 0，不能让它回调到已经销毁的视图上。
    if (resizeObserver) resizeObserver.disconnect();
    disposeMountedCards();
    // 销毁是把整棵视图拆掉：先静音，再解绑 audio 回调并把实例交还给 GC。
    stopVoicePlayback();
    disposeVoiceAudio();
    // 解绑 scroll-pin 的 scroll / 手势监听：销毁后不能让它的补帧与手势状态留在节点上。
    if (typeof scrollPin.detach === 'function') scrollPin.detach();
    messagesWrap.removeEventListener('scroll', handleScroll);
    listEl.removeEventListener('load', handleMediaLoad, true);
    listEl.removeEventListener('click', handleListClick);
    root.removeEventListener('click', handleRootClick);
    if (root.parentNode) {
      root.parentNode.removeChild(root);
    }
  }

  return {
    setState,
    setAttachments,
    getAttachments,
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
    closeAttachMenu,
    isAttachMenuOpen,
  };
}
