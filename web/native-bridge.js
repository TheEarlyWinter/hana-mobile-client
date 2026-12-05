/* web/native-bridge.js — 页面 ↔ 原生壳的 WebMessage 通道（通知 / 权限 / 屏幕常亮 / 收分享）
 *
 * 为什么是 WebMessageChannel 而不是别的：
 *  - 壳里严禁 addJavascriptInterface（MainActivity 类注释写了原因：它对所有 frame 生效，
 *    连 show_card 渲染出的卡片 iframe 都能拿到，等于把原生能力交给一张卡片）；
 *  - 自定义 scheme 那条路只能靠 URL 导航，shouldOverrideUrlLoading 只告诉我们「这次导航
 *    目标是不是主 frame」，分不清是谁发起的：卡片 iframe 一句 top.location = 'hana-notify://…'
 *    就能冒充页面去发通知，还得额外加手势/来源判断才勉强收得住；
 *  - WebView.postWebMessage 的投递对象是**主 frame**，且只在文档 origin 与 targetOrigin
 *    相符时才投。端口一旦递到主 frame 那份 window 上，卡片 iframe 拿不到、也伪造不了来源。
 *    两边各校验一次（原生校验 targetOrigin，页面校验 event.origin），比单边 URL 判断厚。
 *
 * 契约：
 *   createNativeBridge({ window, expectedOrigin }) -> {
 *     available: boolean,                 // 握手成功后才是 true（桌面浏览器里恒为 false）
 *     status(): 'waiting'|'ready'|'unavailable',  // 诊断用：available 分不出「还没等到」和「根本没壳」
 *     whenReady(): Promise<boolean>,
 *     notify(title, body): Promise<boolean>,
 *     requestPermission(): Promise<'granted'|'denied'|'unsupported'|'unknown'>,
 *     requestMicPermission(): Promise<'granted'|'denied'|'unsupported'|'unknown'>,  // 麦克风权限（与通知权限分开问）
 *     startVoiceCall({agentName, route}): Promise<boolean>,  // 起原生通话保活（前台服务 + 通话语境）
 *     stopVoiceCall(): Promise<boolean>,        // 停保活；麦克风轨道 / AudioContext 由页面自己收
 *     setVoiceCallRoute(route): Promise<boolean>,  // 'speaker' | 'earpiece'
 *     onVoiceCallHangup(handler): () => void,     // 通知栏点「挂断」→ handler()；返回值是取消订阅
 *     onVoiceCallAudioFocusLost(handler): () => void,  // 系统来电抢焦点 → handler({permanent})
 *     setKeepScreenOn(on): Promise<boolean>,   // 生成中别锁屏；桥不可用返回 false
 *     setTheme(dark): Promise<boolean>,         // 把页面深浅同步给壳；桥不可用返回 false
 *     armTurn({session, path, title}): Promise<boolean>,  // 让壳盯着这一轮（WebView 被冻结时也能报完成）
 *     disarmTurn(): Promise<boolean>,             // 别盯了（页面活着自己会报，或人已经回来了）
 *     onTurnAnnounced(handler): () => void,       // 壳自己弹了通知：handler({session})，返回值是取消订阅
 *     getVersion(timeoutMs?): Promise<{name: string, code: number|null}|null>,  // 问壳要版本（C2）；旧壳超时给 null
 *     onShare(handler): () => void,            // handler({text, title})；返回值是取消订阅
 *     onShareFiles(handler): () => void,       // handler({files, text, title})；返回值是取消订阅
 *     onOpenSession(handler): () => void,      // 点「回复已完成」通知进来：handler({session, path})；返回值是取消订阅
 *     onInsets(handler): () => void,           // 壳发来的真实系统栏/挖孔安全区（dp）：handler({top, bottom})
 *     saveImage(dataUrl, filename): Promise<{ok:boolean, uri?:string, error?:string}>,  // 存进系统相册
 *     dispose(): void,
 *   }
 *
 * 消息形状（上下行都是 JSON 字符串，非 JSON / 版本不符 / 超长一律丢弃）：
 *   上行 {v:1, hello:true}                            握手回执，原生据此停掉重投
 *   上行 {v:1, action:'notify', title, body}           发一条「回复完成」
 *   上行 {v:1, action:'requestPermission', id}         要通知权限
 *   上行 {v:1, action:'requestMicPermission', id}      要麦克风权限（回执 reply 是 micPermission）
 *   上行 {v:1, action:'voiceCallStart', agentName?, route?}  起原生通话保活
 *   上行 {v:1, action:'voiceCallStop'}                 停保活
 *   上行 {v:1, action:'voiceCallRoute', route}         切外放 / 听筒
 *   上行 {v:1, action:'screen', on:true|false}         要 / 不要屏幕常亮（无回执）
 *   上行 {v:1, action:'theme', dark:true|false}        当前是深色还是浅色（无回执）
 *   上行 {v:1, action:'saveImage', id, dataUrl, filename}  把一张图存进相册（要回执）
 *   上行 {v:1, action:'arm', session, path?, title}    这一轮交给壳盯（path 只在有时带）
 *   上行 {v:1, action:'disarm'}                        别盯了
 *   下行 {v:1, reply:'permission', id, status}         权限结论
 *   下行 {v:1, reply:'micPermission', id, status}      麦克风权限结论
 *   下行 {v:1, action:'voiceCallHangup'}               通知栏点了「挂断」
 *   下行 {v:1, action:'voiceCallAudioFocusLost', permanent} 系统来电 / 别的应用抢了音频焦点
 *   下行 {v:1, reply:'saveImage', id, ok, uri|error}   存图结论
 *   下行 {v:1, action:'turnDone', session}             壳自己弹了通知（页面不必再弹一条）
 *   下行 {v:1, action:'share', kind:'text', text, title}  系统分享进来的文本
 *   下行 {v:1, action:'shareFiles', files:[{token,name,mime,size}], text, title}  系统分享进来的文件/多图元数据
 *   下行 {v:1, action:'openSession', session, path}    点通知进来要落到的会话（session 优先，path 兜底）
 *   下行 {v:1, action:'insets', top, bottom}           系统栏 / 挖孔真实安全区（dp），WebView env() 恒 0 时兜底
 * 只有这几种动作（外加 hello）。这不是通用 RPC，别往里加东西。
 */

/** 原生递端口时那句话里的指纹：消息里没有它就不当握手（卡片之间也会 postMessage）。 */
const HELLO_MARKER = '"bridge":"hana-native"';
const PROTOCOL_VERSION = 1;
/**
 * 下行单条报文上限。权限回执只有几十个字符，但 share 要装 8000 字正文
 * （正文里引号 / 换行多的时候 JSON 转义还会把它拉长），所以给到 16384。
 * 超了整条丢：一条被截半的分享比没有分享更糟。
 */
const MAX_INBOUND_CHARS = 16384;
/**
 * 权限回执行仍然沿用旧的 2048：它最多就是 {v,reply,id,status} 四个短字段，
 * 给了 share 的额度不该顺带把它也放宽。
 */
const MAX_PERMISSION_REPLY_CHARS = 2048;
/** 上行单条报文上限：原生侧还有一份独立校验，两边都不许超。 */
const MAX_OUTBOUND_CHARS = 1024;
/**
 * saveImage 的**单独**预算：图片只能以 base64 进来，几 MB 的图就是十几 MB 的字符。
 * 这个额度不放开给别的动作——通知标题/正文就几十个字，给它们留一条 13MB 的口子毫无必要。
 * 与壳里 BRIDGE_SAVE_IMAGE_MAX_CHARS 对齐：9MB 图的 base64 正好 12MB 字符，再留 JSON 包装的余量。
 */
export const SAVE_IMAGE_MAX_CHARS = 13 * 1024 * 1024;
/** shareText 上行上限（含 JSON 转义余量），与原生侧 BRIDGE_SHARE_TEXT_MAX_CHARS 对齐。 */
export const SHARE_TEXT_OUTBOUND_MAX_CHARS = 16384;
/** saveTextFile 上行上限：2MB 文本 + JSON 包装，与原生侧 BRIDGE_SAVE_TEXT_MAX_CHARS 对齐。 */
export const SAVE_TEXT_MAX_CHARS = 2 * 1024 * 1024 + 4096;
/** 通知标题 / 正文的字符上限；锁屏只看得见一两行，再长也显示不出来。 */
export const NOTIFY_TITLE_MAX = 64;
export const NOTIFY_BODY_MAX = 160;
/** 分享 text / title 的字符上限：和原生侧 SHARE_TEXT_MAX 对齐；超了截断，不整条丢。 */
export const SHARE_TEXT_MAX = 8000;
/**
 * 会话标识（id 或会话路径）的字符上限：和原生侧 TURN_WATCH_SESSION_MAX 对齐。
 * 超长说明上游给了个不像会话坐标的东西，宁可截断也不要让报文超限整条丢。
 */
export const TURN_SESSION_MAX = 512;
/** 握手超时：壳没递端口就当没有原生，绝不挂住页面。原生重投总长约 3 秒。 */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 3000;
/** 权限回执超时：用户可能盯着系统权限框想一会儿，给足 20 秒。 */
export const DEFAULT_PERMISSION_REPLY_TIMEOUT_MS = 20000;
/**
 * 存图回执超时。壳要做两件慢事：解码 base64、写进 MediaStore。
 * 几 MB 的图在慢机型上确实要几秒，30 秒是「用户早就切走了」与「还在写盘」之间的分界。
 */
export const DEFAULT_SAVE_IMAGE_REPLY_TIMEOUT_MS = 30000;

/**
 * 规整成 RFC 6454 的 origin 序列化（scheme://host[:port]，默认端口省略）。
 * 原生侧的 targetOrigin 就是按这个形状发的，两边必须用同一种写法比较。
 */
export function normalizeOrigin(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || text === 'null') return '';
  try {
    const origin = new URL(text).origin;
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

/** 通知文案压成一行并截断：换行 / 控制字符在通知栏里只会显示成怪东西。 */
function clampText(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function normalizeStatus(raw) {
  return raw === 'granted' || raw === 'denied' || raw === 'unsupported' ? raw : 'unknown';
}

/**
 * 路由只认两个字面量；别的一律当「没给」（空串）——发一个拼错的值过去，
 * 壳也只能丢弃它，不如在这里就收住，别让调用方以为发了就算生效。
 */
/**
 * @param {unknown} raw
 * @returns {'speaker'|'earpiece'|''}
 */
function normalizeRoute(raw) {
  return raw === 'speaker' || raw === 'earpiece' ? raw : '';
}

/** 截断时不留半个 emoji：正好切在高位代理上就少取一个，否则拿到的是坏字符。 */
function truncateText(text, max) {
  if (text.length <= max) return text;
  const cut = max > 0 && /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return text.slice(0, cut);
}

/**
 * 分享文本的清洗：统一换行、制表符当空格、去掉其余控制字符，再按字符数截断。
 *
 * 与通知文案（clampText）的区别是**保留换行**：分享过来的多半是正文，压成一行就读不懂了。
 */
function sanitizeShareText(value, max) {
  if (typeof value !== 'string' || max <= 0) return '';
  const text = value
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '');
  return truncateText(text, max).trim();
}

/**
 * 定时器。不是为了让 Node 测试提前退场就 unref：
 * unref 过的定时器不会阻止进程退出，于是 `await bridge.notify(...)` 在没有任何其它活的
 * 进程里会永远等下去（Node 报 unsettled top-level await）。每一处等待都必须真的会落地。
 */
function startTimer(fn, ms) {
  return setTimeout(fn, Math.max(0, Number(ms) || 0));
}

/**
 * @param {object} [options]
 * @param {Window|null} [options.window] 页面窗口（测试里可以是假 window）
 * @param {string} [options.expectedOrigin] 期望 origin，通常是 window.location.origin
 * @param {number} [options.handshakeTimeoutMs]
 * @param {number} [options.permissionReplyTimeoutMs]
 * @param {number} [options.saveImageReplyTimeoutMs] 存图回执的等待时间
 */
export function createNativeBridge({
  window = null,
  expectedOrigin = '',
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  permissionReplyTimeoutMs = DEFAULT_PERMISSION_REPLY_TIMEOUT_MS,
  saveImageReplyTimeoutMs = DEFAULT_SAVE_IMAGE_REPLY_TIMEOUT_MS,
} = {}) {
  const win = window;
  /** 用页面自己报的 origin 兜底：装配时传一次就行，传空也不至于全靠调用方。 */
  const wanted = normalizeOrigin(expectedOrigin) || normalizeOrigin(win?.location?.origin);

  /** waiting：等原生递端口；ready：端口在手；unavailable：没壳 / 超时 / 端口已死。 */
  let state = 'waiting';

/** 在等壳回版本号的那次请求（同时只会有一个）。 */
let versionPending = null;
  let port = null;
  let seq = 0;
  /** 在途的权限请求：id → resolve(status)。 */
  const pending = new Map();
  /** 在途的存图请求：id → settle({ok, uri|error})。回执比权限慢得多，两张表分开管。 */
  const pendingSaves = new Map();
  let settleReady = null;
  const ready = new Promise((resolve) => {
    settleReady = resolve;
  });
  /** 分享订阅者：只留最新注册的那一个；null 表示还没人接。 */
  let shareHandler = null;
  /** 「点通知进会话」的订阅者：只留最新注册的那一个。 */
  let openSessionHandler = null;
  /** 注册之前收到的打开请求：最多留 1 条（后来的覆盖先来的），注册时投一次。 */
  let pendingOpenSession = null;
  /** 「壳已经弹过这条通知」的订阅者：只留最新注册的那一个。 */
  let turnAnnounceHandler = null;
  /** 注册之前收到的分享按到达顺序排队，注册时逐条投递，不覆盖早到批次。 */
  let pendingShare = [];
  /** 文件/图片分享订阅者及订阅前批次队列。 */
  let shareFilesHandler = null;
  let pendingShareFiles = [];
  /** 原生发来的真实安全区（dp）；订阅前收到则先留最后一条，注册时立即投一次。 */
  let insetsHandler = null;
  let pendingInsets = null;
  /** 通知栏「挂断」的订阅者：只留最新注册的那一个。 */
  let voiceCallHangupHandler = null;
  /** 音频焦点被抢的订阅者：只留最新注册的那一个。 */
  let voiceCallAudioFocusLostHandler = null;

  const handshakeTimer = startTimer(() => {
    // 桌面浏览器里不会有端口过来：3 秒后安静地认定「没有原生」，页面照常用。
    // 真机调试时这条日志是判断「桥没通」的第一现场（转发到 logcat 的 HanaWebConsole）。
    if (state === 'waiting') {
      console.info('[bridge] 3 秒内没收到原生端口，按没有原生壳处理');
    }
    markUnavailable();
  }, handshakeTimeoutMs);

  function markUnavailable() {
    if (state !== 'waiting') return;
    clearTimeout(handshakeTimer);
    state = 'unavailable';
    settleReady(false);
  }

  function closePort() {
    const dead = port;
    port = null;
    if (!dead) return;
    try {
      dead.onmessage = null;
      dead.close?.();
    } catch {
      // 端口已经失效：没什么可收拾的
    }
  }

  /**
   * 握手消息判定：必须是「带端口 + 带指纹 + origin 对得上」。
   *
   * 真机实测：Android WebView 的 `postWebMessage` 送到页面时 `event.origin` 是**空串**、
   * `event.source` 是 **null**，所以不能要求 source 恒定等于 window（那样在真机上永远握手失败）。
   * 这里的安全依据是**端口本身**：`WebMessagePort` 只能由壳创建，网页侧（含同行 iframe）
   * 造不出来，所以「带端口 + 带确切指纹」已经是足够强的身份凭据。
   * origin 能拿到时必须严格相等，拿不到才退到这条。
   */
  function isOurHandshake(event) {
    if (!event || typeof event !== 'object') return false;
    const ports = event.ports;
    if (!ports || !ports.length) return false;
    if (typeof event.data !== 'string' || !event.data.includes(HELLO_MARKER)) return false;
    if (!wanted) return false;
    const origin = typeof event.origin === 'string' ? event.origin : '';
    if (origin && origin !== 'null') return origin === wanted;
    // origin 缺失：本页自身也得站在预期 origin 上，否则说明整页已经被导到别处了。
    if (normalizeOrigin(win?.location?.origin) !== wanted) return false;
    return event.source == null || event.source === win;
  }

  function adopt(rawPort) {
    if (!rawPort || typeof rawPort.postMessage !== 'function') return;
    if (rawPort === port) return;          // 同一个端口重复投：什么都不用做
    closePort();
    port = rawPort;
    // 挂上 onmessage 就等于 start()，显式再来一次也无害（Chromium 里是幂等的）。
    rawPort.onmessage = onPortMessage;
    try {
      rawPort.start?.();
    } catch {
      // 有的实现没有 start()，不碍事
    }
    try {
      rawPort.postMessage(JSON.stringify({ v: PROTOCOL_VERSION, hello: true }));
    } catch {
      // 回执发不出去也不影响：原生那边最多多重投几次端口，页面这边照样能用
    }
    state = 'ready';
    clearTimeout(handshakeTimer);
    settleReady(true);
    console.info('[bridge] 原生端口已接管，通知与屏幕常亮可用');
  }

  /**
   * 下行只有两个来源：权限回执（reply:'permission'）和原生投来的分享（action:'share'）。
   * 其余（含超长、非 JSON、版本不符）一律丢。
   */
  function onPortMessage(event) {
    const data = event?.data;
    if (typeof data !== 'string' || data.length > MAX_INBOUND_CHARS) return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || msg.v !== PROTOCOL_VERSION) return;
    if (msg.action === 'share') {
      acceptShare(msg);
      return;
    }
    if (msg.action === 'shareFiles') {
      acceptShareFiles(msg);
      return;
    }
    if (msg.action === 'openSession') {
      acceptOpenSession(msg);
      return;
    }
    if (msg.action === 'insets') {
      acceptInsets(msg);
      return;
    }
    // 通知栏「挂断」：页面要自己把 WS / 麦克风轨道 / AudioContext 收干净，
    // 壳已经停了前台服务，这里只负责把状态机推到「已结束」。
    if (msg.action === 'voiceCallHangup') {
      const handler = voiceCallHangupHandler;
      if (typeof handler !== 'function') return;
      try {
        handler();
      } catch {
        console.warn('[bridge] voiceCallHangup handler 抛错，这一条已忽略');
      }
      return;
    }
    // 音频焦点被抢（系统来电 / 别的通话类应用）：permanent=true 是永久丢失。
    if (msg.action === 'voiceCallAudioFocusLost') {
      const handler = voiceCallAudioFocusLostHandler;
      if (typeof handler !== 'function') return;
      const permanent = msg.permanent === true;
      try {
        handler({ permanent });
      } catch {
        console.warn('[bridge] voiceCallAudioFocusLost handler 抛错，这一条已忽略');
      }
      return;
    }
    // 壳自己弹了通知（它看到「在跑 → 不跑了」）。页面据此不重复发。
    if (msg.action === 'turnDone') {
      const handler = turnAnnounceHandler;
      if (typeof handler !== 'function') return;
      const session = typeof msg.session === 'string' ? clampText(msg.session, TURN_SESSION_MAX) : '';
      try {
        handler({ session });
      } catch {
        // 订阅者自己的事：处理失败不能把桥弄坏
        console.warn('[bridge] turnDone handler 抛错，这一条已忽略');
      }
      return;
    }
    // 版本回执（C2 诊断用）：旧壳不认识 getVersion，永远不会回这一条，
    // 那边靠超时收尾。字段只取 name/code 两个，其余一律忽略。
    if (msg.action === 'version') {
      const waiter = versionPending;
      if (!waiter) return;
      versionPending = null;
      const name = typeof msg.name === 'string' && msg.name ? msg.name.slice(0, 40) : null;
      const code = typeof msg.code === 'number' && Number.isFinite(msg.code) ? msg.code : null;
      waiter.settle(name ? { name, code } : null);
      return;
    }
    if (msg.reply === 'saveImage' || msg.reply === 'saveTextFile') {
      acceptSaveReply(msg);
      return;
    }
    if (msg.reply !== 'permission' && msg.reply !== 'micPermission') return;
    // 权限回执保持在 2048 以内（share 放宽到 16384 不意味着它也可以变长）
    if (data.length > MAX_PERMISSION_REPLY_CHARS) return;
    const id = typeof msg.id === 'string' ? msg.id : '';
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    waiter(normalizeStatus(msg.status));
  }

  /**
   * 下行存图回执的单独校验：只认 {v:1, reply:'saveImage', id, ok, uri|error}。
   *
   * 跟权限回执分两个分支的理由：存图是一次性请求，没有「再来一次」的语义，
   * 回执里也不带任何能让页面多出能力的字段（uri 只用来写日志/调试，不拿来导航）。
   * 超长 / 无 id / 没在等的 id 一律当没收到——等的一方自己超时收尾。
   */
  function acceptSaveReply(msg) {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const waiter = pendingSaves.get(id);
    if (!waiter) return;
    pendingSaves.delete(id);
    if (msg.ok === true) {
      waiter({ ok: true, uri: typeof msg.uri === 'string' ? msg.uri.slice(0, 512) : '' });
      return;
    }
    const error = typeof msg.error === 'string' && msg.error ? msg.error.slice(0, 120) : 'failed';
    waiter({ ok: false, error });
  }

  /**
   * 下行 share 的单独校验：kind 必须是 text、text 必须是字符串，字段只取 text / title。
   *
   * 早期版本的壳没有这个 action；将来的 image 分享会带 kind:'image'，这里直接丢。
   * 就算报文里还夹带别的字段，也不会被用上——页面不因为一条下行报文多出任何能力。
   */
  function acceptShare(msg) {
    if (msg.kind !== 'text') return;
    if (typeof msg.text !== 'string') return;
    const share = {
      text: sanitizeShareText(msg.text, SHARE_TEXT_MAX),
      title: sanitizeShareText(msg.title, SHARE_TEXT_MAX),
    };
    if (!share.text) return;          // 正文为空：给页面也就一个空草稿，干脆不发
    if (shareHandler) {
      deliverShare(share);
      return;
    }
    // 还没有订阅者（页面刚接上桥、编辑器还没就位）：按顺序缓存，注册时逐条投递
    pendingShare.push(share);
  }

  function deliverShare(share) {
    const handler = shareHandler;
    if (!handler) return;
    try {
      handler({ text: share.text, title: share.title });
    } catch (err) {
      // 订阅者自己的事：处理失败不能把桥弄坏，也不把正文写进日志
      console.warn('[bridge] share handler 抛错，这一条已丢弃');
    }
  }

  const SHARE_FILES_MAX = 10;
  const SHARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  function normalizeShareMime(raw) {
    const base = typeof raw === 'string' ? raw.split(';')[0].trim().toLowerCase() : '';
    return /^[a-z0-9!#$&^_.+-]+\/(?:[a-z0-9!#$&^_.+-]+|\*)$/.test(base) ? base : 'application/octet-stream';
  }

  /**
   * 下行 shareFiles 的单独校验：只收合法 UUID 令牌 + 文件名/MIME/体积，数量上限 10。
   * 真正的文件字节走 WebView 同源一次性 GET /__hana_share/<token>，不占消息通道。
   */
  function acceptShareFiles(msg) {
    if (!Array.isArray(msg.files) || !msg.files.length) return;
    const files = [];
    for (const raw of msg.files) {
      if (!raw || typeof raw !== 'object') continue;
      const token = typeof raw.token === 'string' ? raw.token.trim().toLowerCase() : '';
      if (!SHARE_UUID_RE.test(token)) continue;
      const name = clampText(raw.name || 'shared-file', 120) || 'shared-file';
      const mime = normalizeShareMime(raw.mime);
      const size = typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size > 0
        ? Math.floor(raw.size)
        : 0;
      files.push({ token, name, mime, size });
      if (files.length >= SHARE_FILES_MAX) break;
    }
    if (!files.length) return;
    const payload = {
      files,
      text: typeof msg.text === 'string' ? sanitizeShareText(msg.text, SHARE_TEXT_MAX) : '',
      title: typeof msg.title === 'string' ? sanitizeShareText(msg.title, SHARE_TEXT_MAX) : '',
    };
    if (shareFilesHandler) {
      deliverShareFiles(payload);
      return;
    }
    pendingShareFiles.push(payload);
  }

  function deliverShareFiles(payload) {
    const handler = shareFilesHandler;
    if (!handler) return;
    try {
      handler({
        files: payload.files.map((item) => ({ ...item })),
        text: payload.text,
        title: payload.title,
      });
    } catch {
      console.warn('[bridge] shareFiles handler 抛错，这一条已丢弃');
    }
  }

  /** 订阅原生分享进来的文件/图片元数据。返回取消订阅。 */
  function onShareFiles(handler) {
    if (typeof handler !== 'function') return () => {};
    shareFilesHandler = handler;
    const queued = pendingShareFiles;
    pendingShareFiles = [];
    for (const payload of queued) deliverShareFiles(payload);
    return () => {
      if (shareFilesHandler === handler) shareFilesHandler = null;
    };
  }

  /**
   * 下行 openSession 的单独校验：session / path 至少一个非空，字段只取这两个。
   *
   * 坐标被壳清洗过（TURN_WATCH_SESSION_MAX 同款上限），这里再按同一上限截一次：
   * 超长说明上游给了个不像会话坐标的东西，截断比整条丢好——页面侧匹配不到会自己提示。
   * 两个都空说明壳没拿到可用坐标（理论上传不过来），直接丢。
   */
  function acceptOpenSession(msg) {
    const session = typeof msg.session === 'string' ? clampText(msg.session, TURN_SESSION_MAX) : '';
    const path = typeof msg.path === 'string' ? clampText(msg.path, TURN_SESSION_MAX) : '';
    if (!session && !path) return;
    const payload = { session, path };
    if (openSessionHandler) {
      deliverOpenSession(payload);
      return;
    }
    // 还没有订阅者（冷启动时壳握完手就投，app.js 的接线要等模块跑完）：
    // 只留最后一条，等 onOpenSession 注册时投一次
    pendingOpenSession = payload;
  }

  function deliverOpenSession(payload) {
    const handler = openSessionHandler;
    if (!handler) return;
    try {
      handler({ session: payload.session, path: payload.path });
    } catch {
      // 订阅者自己的事：处理失败不能把桥弄坏，也不把会话坐标写进日志
      console.warn('[bridge] openSession handler 抛错，这一条已丢弃');
    }
  }

  /**
   * 订阅「点通知进会话」。返回取消订阅。
   *
   * 时机与 onShare 相同：原生可能在页面接线之前就投下来（冷启动的桥握完手就投），
   * 所以这里必须接住那份缓存——注册后立即投递一次，不然那次点击就永远丢了。
   * 只留最新注册的那一个；取消旧订阅时不会把顶替它的新订阅一起摘掉。
   */
  function onOpenSession(handler) {
    if (typeof handler !== 'function') return () => {};
    openSessionHandler = handler;
    const queued = pendingOpenSession;
    pendingOpenSession = null;          // 先清再投：投递过程里再来一条不会被重复回放
    if (queued) deliverOpenSession(queued);
    return () => {
      if (openSessionHandler === handler) openSessionHandler = null;
    };
  }

  function normalizeInset(raw) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
    return Math.round(Math.min(raw, 120) * 100) / 100;
  }

  /**
   * 下行 insets 校验：只取 top / bottom 两个 [0, 120] 区间内的有限数字（单位 dp）。
   */
  function acceptInsets(msg) {
    const payload = {
      top: normalizeInset(msg.top),
      bottom: normalizeInset(msg.bottom),
    };
    if (insetsHandler) {
      deliverInsets(payload);
      return;
    }
    pendingInsets = payload;
  }

  function deliverInsets(payload) {
    const handler = insetsHandler;
    if (!handler) return;
    try {
      handler({ top: payload.top, bottom: payload.bottom });
    } catch {
      console.warn('[bridge] insets handler 抛错，这一条已忽略');
    }
  }

  /**
   * 订阅原生系统栏 / 挖孔真实安全区（dp）。返回取消订阅。
   */
  function onInsets(handler) {
    if (typeof handler !== 'function') return () => {};
    insetsHandler = handler;
    const queued = pendingInsets;
    pendingInsets = null;
    if (queued) deliverInsets(queued);
    return () => {
      if (insetsHandler === handler) insetsHandler = null;
    };
  }

  /**
   * 订阅原生投来的分享。返回取消订阅。
   *
   * 时机很关键：原生可能在页面接线之前就把分享投下来了（冷启动的桥握完手就投），
   * 所以这里必须接下所有缓存——注册后按到达顺序逐条投递，不然冷启动连发会丢批。
   * 只留最新注册的那一个；取消旧订阅时不会把顶替它的新订阅一起摘掉。
   */
  function onShare(handler) {
    if (typeof handler !== 'function') return () => {};
    shareHandler = handler;
    const queued = pendingShare;
    pendingShare = [];                // 先清再投：投递过程里再来一条不会被重复回放
    for (const share of queued) deliverShare(share);
    return () => {
      if (shareHandler === handler) shareHandler = null;
    };
  }

  function post(text) {
    if (!port) return false;
    try {
      port.postMessage(text);
      return true;
    } catch {
      // 端口死了（页面导航、壳销毁）：认定不可用，别让后面继续往死端口里丢东西。
      closePort();
      state = 'unavailable';
      return false;
    }
  }

  /**
   * 把「这一轮交给壳盯」告诉原生。
   *
   * 为什么要壳插手：App 切到后台后 WebView 会被系统冻结，页面的定时器、WS 回调、
   * 通知全都停摆，这一轮就算跑完也没人报。壳要的是会话坐标（id 与会话路径都给：
   * 真机上两个字段不一定都在帧里）与标题，完成正文由壳自己定——正文从来不该由页面塞进通知里。
   * 没有原生壳时返回 false，不抛错。
   */
  async function armTurn(info = {}) {
    const session = clampText(info.session, TURN_SESSION_MAX);
    if (!session) return false;
    const ok = await ready;
    if (!ok || !port) return false;
    const path = clampText(info.path, TURN_SESSION_MAX);
    const text = JSON.stringify({
      v: PROTOCOL_VERSION,
      action: 'arm',
      session,
      // 没给路径就不带这个键：报文形状保持最小。
      ...(path ? { path } : {}),
      title: clampText(info.title, NOTIFY_TITLE_MAX),
    });
    if (text.length > MAX_OUTBOUND_CHARS) return false;
    return post(text);
  }

  /** 让壳别再盯了（页面还活着时它自己会报；人已经回到前台也不需要通知）。 */
  async function disarmTurn() {
    const ok = await ready;
    if (!ok || !port) return false;
    return post(JSON.stringify({ v: PROTOCOL_VERSION, action: 'disarm' }));
  }

  /** 订阅「壳自己弹了通知」。返回取消订阅；只留最新注册的那一个。 */
  function onTurnAnnounced(handler) {
    if (typeof handler !== 'function') return () => {};
    turnAnnounceHandler = handler;
    return () => {
      if (turnAnnounceHandler === handler) turnAnnounceHandler = null;
    };
  }

  async function notify(title, body) {
    const ok = await ready;
    if (!ok || !port) return false;
    const text = JSON.stringify({
      v: PROTOCOL_VERSION,
      action: 'notify',
      title: clampText(title, NOTIFY_TITLE_MAX),
      body: clampText(body, NOTIFY_BODY_MAX),
    });
    if (text.length > MAX_OUTBOUND_CHARS) return false;
    return post(text);
  }

  /**
   * 让壳把屏幕常亮打开 / 关掉。没有原生壳时返回 false，不抛错。
   *
   * 参数只收真正的布尔值：'true' / 1 这类非法的当没这回事（不发报文、返回 false）——
   * 否则一个手滑传进来的 0 会变成「关掉常亮」，把用户正在等的那轮生成锁屏掉。
   * 这条不需要回执：返回 true 只代表报文发出去了。
   */
  async function setKeepScreenOn(on) {
    if (on !== true && on !== false) return false;
    const ok = await ready;
    if (!ok || !port) return false;
    const text = JSON.stringify({ v: PROTOCOL_VERSION, action: 'screen', on });
    if (text.length > MAX_OUTBOUND_CHARS) return false;
    return post(text);
  }

  /**
   * 把页面当前的深浅告诉壳。壳据此换 WebView 底色与系统栏图标的明暗。
   *
   * 参数只收真正的布尔值：'true' / 1 这类非法值当没这回事（不发报文、返回 false）。
   * 这条不需要回执：壳那边没有可以拒绝的业务理由，拿不到 insets 控制器也顶多是不生效。
   */
  async function setTheme(dark) {
    if (dark !== true && dark !== false) return false;
    const ok = await ready;
    if (!ok || !port) return false;
    const text = JSON.stringify({ v: PROTOCOL_VERSION, action: 'theme', dark });
    if (text.length > MAX_OUTBOUND_CHARS) return false;
    return post(text);
  }

  /**
   * 让壳把一张图存进系统相册。
   *
   * 参数只收 base64 dataURL，因为壳就是按这个形状解码的（见 MainActivity#handleSaveImage）：
   * 递一个 http 地址过去只会得到一条同样的拒绝，不如在页面侧就拦下，顺便测试里也不用造网络。
   *
   * 失败一律返回 {ok:false, error}，不抛错：调用方（看图页的保存按钮）要的是「能不能给用户
   * 一声交代」，不是异常栈。error 是给程序看的短码，人话由 web/image-save.js 翻。
   *
   * @param {string} dataUrl data:image/...;base64,...
   * @param {string} filename 建议文件名（壳会再清洗一遍）
   * @returns {Promise<{ok: true, uri: string}|{ok: false, error: string}>}
   */
  async function saveImage(dataUrl, filename) {
    const ok = await ready;
    if (!ok || !port) return { ok: false, error: 'unsupported' };
    const image = typeof dataUrl === 'string' ? dataUrl : '';
    // 只认壳的四种格式：递一个 svg 或者 bmp 过去，壳也只能拒，而拒绝要等它跑完一轮
    // （最坏得等回执超时）。在这里拦下就是「立刻一句人话」。
    if (!/^data:image\/(png|jpeg|gif|webp);base64,/i.test(image)) return { ok: false, error: 'mime' };
    // 名字只做长度保护：真正的清洗（路径分隔符 / 非法字符 / 扩展名）在壳里，
    // 因为那才是它写进 MediaStore 的地方，两边各洗一遍反而容易洗出不一致
    const name = typeof filename === 'string' ? filename.trim().slice(0, 120) : '';
    seq += 1;
    const id = 'i' + seq;
    const text = JSON.stringify({
      v: PROTOCOL_VERSION,
      action: 'saveImage',
      id,
      dataUrl: image,
      filename: name,
    });
    // 单条报文上限比别的动作大得多（图片只能整块递），但仍有上限：
    // 超了就不发了，发出去也会被壳整条丢掉，然后白等 30 秒超时
    if (text.length > SAVE_IMAGE_MAX_CHARS) return { ok: false, error: 'too-large' };
    if (!post(text)) return { ok: false, error: 'unsupported' };
    return new Promise((resolve) => {
      const timer = startTimer(() => {
        // 壳可能正在写盘，也可能已经切走了：给 'timeout'，让界面提示「稍后再试」而不是「失败」
        if (pendingSaves.delete(id)) resolve({ ok: false, error: 'timeout' });
      }, saveImageReplyTimeoutMs);
      pendingSaves.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  /**
   * 触发系统轻触觉反馈（即时发包，不排队等握手——未就绪时直接静默返回 false）。
   * @param {'tap'|'longPress'|'success'} [kind]
   * @returns {boolean}
   */
  function haptic(kind = 'tap') {
    if (state !== 'ready' || !port) return false;
    const valid = kind === 'longPress' || kind === 'success' ? kind : 'tap';
    const text = JSON.stringify({ v: PROTOCOL_VERSION, action: 'haptic', kind: valid });
    if (text.length > MAX_OUTBOUND_CHARS) return false;
    return post(text);
  }

  /**
   * 调起 Android 原生系统分享面板（纯文本）。
   * @param {{ text?: string, title?: string }} [options]
   * @returns {Promise<boolean>}
   */
  async function shareText({ text = '', title = '' } = {}) {
    const ok = await ready;
    if (!ok || !port) return false;
    const cleanText = sanitizeShareText(text, SHARE_TEXT_MAX);
    if (!cleanText) return false;
    const cleanTitle = clampText(title, 120);
    const payload = JSON.stringify({
      v: PROTOCOL_VERSION,
      action: 'shareText',
      ...(cleanTitle ? { title: cleanTitle } : {}),
      text: cleanText,
    });
    if (payload.length > SHARE_TEXT_OUTBOUND_MAX_CHARS) return false;
    return post(payload);
  }

  /**
   * 把 Markdown / 文本存到系统「下载/Hana」目录（Android 10+ MediaStore.Downloads）。
   * @param {string} content
   * @param {string} [filename]
   * @returns {Promise<{ok: true, uri: string}|{ok: false, error: string}>}
   */
  async function saveTextFile(content, filename = '') {
    const ok = await ready;
    if (!ok || !port) return { ok: false, error: 'unsupported' };
    const raw = typeof content === 'string' ? content : '';
    if (!raw.trim()) return { ok: false, error: 'empty' };
    const name = typeof filename === 'string' ? filename.trim().slice(0, 120) : '';
    seq += 1;
    const id = 't' + seq;
    const payload = JSON.stringify({
      v: PROTOCOL_VERSION,
      action: 'saveTextFile',
      id,
      filename: name,
      content: raw,
    });
    if (payload.length > SAVE_TEXT_MAX_CHARS) return { ok: false, error: 'too-large' };
    if (!post(payload)) return { ok: false, error: 'unsupported' };
    return new Promise((resolve) => {
      const timer = startTimer(() => {
        if (pendingSaves.delete(id)) resolve({ ok: false, error: 'timeout' });
      }, saveImageReplyTimeoutMs);
      pendingSaves.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  /**
   * 问壳要版本号（C2 诊断用）。
   *
   * 旧壳不认识这个 action，永远不会回；超时就当不知道（返回 null），
   * 界面写「未知」。不猜、不拿 WebView 的 UA 冒充 App 版本。
   */
  function getVersion(timeoutMs = 1200) {
    return new Promise((resolve) => {
      if (state !== 'ready' || !port) {
        resolve(null);
        return;
      }
      let timer = null;
      const settle = (value) => {
        if (timer) clearTimeout(timer);
        if (versionPending && versionPending.settle === settle) versionPending = null;
        resolve(value);
      };
      versionPending = { settle };
      timer = setTimeout(() => settle(null), timeoutMs);
      try {
        port.postMessage(JSON.stringify({ v: PROTOCOL_VERSION, action: 'getVersion' }));
      } catch {
        settle(null);
      }
    });
  }

  /**
   * 问壳要一个权限，等一条 {reply, id, status} 回执。
   *
   * 通知权限与麦克风权限共用这套收发（只是 action / reply 名与 id 前缀不同）：
   * 两套等待表就是两处要去对齐的超时与归一化，而回执形状本来就是同一个。
   * 旧壳不认识某个 action 时永远不会回；超时给 'unknown'，让上层保持「没结论」，
   * 而不是错误地记成 denied。
   *
   * @param {'requestPermission'|'requestMicPermission'} action
   * @param {string} prefix 请求 id 前缀（'p' 通知 / 'n' 麦克风）
   * @returns {Promise<'granted'|'denied'|'unsupported'|'unknown'>}
   */
  async function askPermission(action, prefix) {
    const ok = await ready;
    if (!ok || !port) return 'unsupported';
    seq += 1;
    const id = prefix + seq;
    const text = JSON.stringify({ v: PROTOCOL_VERSION, action, id });
    if (!post(text)) return 'unsupported';
    return new Promise((resolve) => {
      const timer = startTimer(() => {
        // 超时还没回执：可能用户还开着系统权限框，也可能壳那边出岔子了。
        if (pending.delete(id)) resolve('unknown');
      }, permissionReplyTimeoutMs);
      pending.set(id, (status) => {
        clearTimeout(timer);
        resolve(status);
      });
    });
  }

  function requestPermission() {
    return askPermission('requestPermission', 'p');
  }

  /**
   * 要麦克风权限（闲聊通话开麦前先问一声）。
   *
   * 无壳返回 'unsupported'；0.9.18 的旧壳不认识这个 action，超时后返回 'unknown'，
   * 页面按「没结论」处理（真机上 getUserMedia 自己会弹框），不挂死。
   */
  function requestMicPermission() {
    return askPermission('requestMicPermission', 'n');
  }

  /**
   * 让壳起一通通话的前台服务：切后台 / 熄屏后进程不被冻结，音频切进通话语境。
   *
   * 失败一律返回 false，不抛错：保活起不来只是「切后台可能被打断」，
   * 通话本身（getUserMedia + WS）在页面里照常，不该因此拒绝拨号。
   *
   * @param {{ agentName?: string, route?: 'speaker'|'earpiece' }} [input]
   * @returns {Promise<boolean>}
   */
  async function startVoiceCall({ agentName = '', route } = {}) {
    const ok = await ready;
    if (!ok || !port) return false;
    const name = clampText(agentName, NOTIFY_TITLE_MAX);
    const wanted = normalizeRoute(route);
    const text = JSON.stringify({
      v: PROTOCOL_VERSION,
      action: 'voiceCallStart',
      // 没给的键就不带：空串会覆盖壳手上的助手名 / 路由，缺省才是「保持原样」
      ...(name ? { agentName: name } : {}),
      ...(wanted ? { route: wanted } : {}),
    });
    if (text.length > MAX_OUTBOUND_CHARS) return false;
    return post(text);
  }

  /** 停通话保活。麦克风轨道与 AudioContext 由页面自己收（这里只关原生那一半）。 */
  async function stopVoiceCall() {
    const ok = await ready;
    if (!ok || !port) return false;
    return post(JSON.stringify({ v: PROTOCOL_VERSION, action: 'voiceCallStop' }));
  }

  /**
   * 切外放 / 听筒。只认这两个值：拼错的路由发过去壳也只能丢，不如就地返回 false
   * （调用方据此知道「这次没生效」而不是以为切过去了）。
   */
  async function setVoiceCallRoute(route) {
    const wanted = normalizeRoute(route);
    if (!wanted) return false;
    const ok = await ready;
    if (!ok || !port) return false;
    const text = JSON.stringify({ v: PROTOCOL_VERSION, action: 'voiceCallRoute', route: wanted });
    if (text.length > MAX_OUTBOUND_CHARS) return false;
    return post(text);
  }

  /** 订阅「通知栏点了挂断」。返回取消订阅；只留最新注册的那一个。 */
  function onVoiceCallHangup(handler) {
    if (typeof handler !== 'function') return () => {};
    voiceCallHangupHandler = handler;
    return () => {
      if (voiceCallHangupHandler === handler) voiceCallHangupHandler = null;
    };
  }

  /**
   * 订阅「音频焦点被抢」（系统来电 / 别的通话类应用）。
   *
   * handler 收到 { permanent }：true 是 AUDIOFOCUS_LOSS（永久，该挂断），
   * false 是 LOSS_TRANSIENT（临时，静音等它回来）。返回取消订阅。
   */
  function onVoiceCallAudioFocusLost(handler) {
    if (typeof handler !== 'function') return () => {};
    voiceCallAudioFocusLostHandler = handler;
    return () => {
      if (voiceCallAudioFocusLostHandler === handler) voiceCallAudioFocusLostHandler = null;
    };
  }

  /**
   * 握手入口。状态已经 ready 之后仍然接受新端口：原生没等到 hello 会重投，
   * 重投时它会把上一轮的端口关掉；页面这边必须跟着接管新的那条，否则两边各拿半条死端口。
   * 已经判定「没有原生」之后不再改主意（那个 promise 已经 resolve 过了）。
   */
  function onWindowMessage(event) {
    if (state === 'unavailable') return;
    if (!isOurHandshake(event)) {
      // 沙盒交互卡片的 MessageChannel（card:connect）同样经 window 带端口且 origin=null，
      // 交由 card-bridge 处理即可，不刷无关的桥接拒绝告警。
      const isCardConnect = event?.data && typeof event.data === 'object' && event.data.type === 'card:connect';
      // 只记带端口的消息：普通 postMessage 很多（卡片等），全记会淹没日志。
      if (!isCardConnect && event && event.ports && event.ports.length) {
        const origin = typeof event.origin === 'string' ? event.origin : '(缺)';
        console.warn(`[bridge] 收到带端口的消息但未采纳：origin=${origin} 期望=${wanted} data=${typeof event.data === 'string' ? event.data.slice(0, 40) : typeof event.data}`);
      }
      return;
    }
    adopt(event.ports[0]);
  }

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('message', onWindowMessage);
  } else {
    // 连事件都挂不上（不是 window、或者被裁剪过）：没有原生，立刻收摊。
    markUnavailable();
  }

  function dispose() {
    clearTimeout(handshakeTimer);
    try {
      win?.removeEventListener?.('message', onWindowMessage);
    } catch {
      // 无所谓
    }
    closePort();
    for (const [, settle] of pending) settle('unsupported');
    pending.clear();
    // 还在等回执的存图请求：同样就地结案（等 30 秒才报超时，用户早已切走）
    for (const [, settle] of pendingSaves) settle({ ok: false, error: 'unsupported' });
    pendingSaves.clear();
    // 分享订阅与缓存一起清：dispose 之后不该再有任何回调进来
    shareHandler = null;
    pendingShare = [];
    shareFilesHandler = null;
    pendingShareFiles = [];
    openSessionHandler = null;
    pendingOpenSession = null;
    insetsHandler = null;
    pendingInsets = null;
    turnAnnounceHandler = null;
    voiceCallHangupHandler = null;
    voiceCallAudioFocusLostHandler = null;
    state = 'unavailable';
    settleReady(false);   // 已经 resolve 过就无效；还没 resolve 的别再等 3 秒
  }

  return {
    get available() {
      return state === 'ready';
    },
    /** 诊断用：waiting / ready / unavailable。布尔 available 分不出「还没等到」和「根本没有壳」。 */
    status: () => state,
    whenReady: () => ready.then((ok) => Boolean(ok) && state === 'ready'),
    getVersion,
    notify,
    armTurn,
    disarmTurn,
    onTurnAnnounced,
    requestPermission,
    requestMicPermission,
    startVoiceCall,
    stopVoiceCall,
    setVoiceCallRoute,
    onVoiceCallHangup,
    onVoiceCallAudioFocusLost,
    setKeepScreenOn,
    setTheme,
    haptic,
    shareText,
    saveImage,
    saveTextFile,
    onShare,
    onShareFiles,
    onOpenSession,
    onInsets,
    dispose,
  };
}
