/* web/websocket-client.js — 与宿主的 /ws 长连接
 *
 * 从 app.js 抽出来的一整块：连接代次、重连定时器、断线时排队的 abort、
 * 以及三条「和连接状态强相关」的协议帧（client_attention / context_usage / resume_stream）。
 *
 * 为什么值得单独一个模块：这里的每个 bug 都是时序 bug（旧连接的迟到事件、没取消的
 * 定时器、断线时点停止），把它们集中在一处才能一眼看全。所有副作用通过注入的
 * onReadyChange / onOpen / onMessage / onAbortFlushed 回调交回给 app，模块自己不碰 DOM。
 *
 * 状态仍然放在调用方给的 state 对象上（ws / wsReady / reconnectDelay / session），
 * 因为 app 里别处也要读它们（发送按钮可用性、等连接的循环）；模块只负责维护一致性。
 * 断线时排队的 abort 不在 state 上了：归 abort-queue.js，由调用方注入（见 abortQueue 参数）。
 *
 * 契约：
 *   - connect()：取消排队中的重连，代次 +1，先摘旧引用再关旧连接，再建新的；
 *     旧连接晚到的 open/message/close/error 一律因代次不符被丢弃。
 *     显式 connect 会把重连退避重置回默认（用户主动要连，不该背着断网期涨到 8s 的等待）；
 *     自动重试（退避定时器）不走这条重置。重连退避只在「上一条连接 open 后活够
 *     MIN_HEALTHY_CONNECTION_MS」时才放回默认值，避开宿主刚握手就断开导致的恒定频率重连。
 *     没有 WebSocket 能力或构造失败时**不抛**，改报 onUnavailable：调用方是
 *     openSession / 重连定时器 / 前台恢复，没有一处 catch，抛出去就是未捕获错误。
 *   - drop()：彻底放弃连接与排队中的重连（退出登录 / 回首页 / 身份切换）。
 *   - send(frame)：连接不是 OPEN 时返回 false 并且不丢帧；返回 true 表示已写进连接。
 *   - waitForReady(ms, shouldCancel)：等连接就绪，超时或被取消都返回 false（不 reject）。
 *     取消只结束等待，不代表别处不该发帧——发不发由调用方按自己的归属条件决定。
 *   - isConnecting()：是否有一个刚发起、仍在握手的连接（前台恢复据此避免把在途握手打断）。
 *   - scheduleReconnect(delay)：只保留一个定时器引用，重复调用以最后一次为准。
 *   - flushPendingAbort()：断线时点的「停止」排进 abortQueue，
 *     连接恢复后先补发；发出去之后才回调 onAbortFlushed 收本地生成态。
 *     入队由 composer 负责（它是「停止」的生产者），这里只负责补发。
 *
 * 连接状态（onStatusChange，给 E9 顶部断线细条用）：
 *   - 'connecting'：刚发起一次连接（首屏、手动重连、退避到点后的自动重连）；
 *   - 'connected'：当前代次的连接真的 open 了；
 *   - 'reconnecting'：掉线且 shouldReconnect() 为真，重连定时器已排上；
 *   - 'closed'：掉线且不再重连，或调用方主动 drop()（退出登录 / 回首页）。
 *   只在既有回调之后追加，不改变 onReadyChange / onOpen / onMessage 的原有顺序；
 *   这个回调只做提示，抛异常也不会影响连接逻辑（内部吞掉并写 debug）。
 *   error 事件不算状态变化：报错不等于断线，等 close 再说。
 */

import { parseSocketPayload } from './protocol.js';
import { createAbortQueue } from './abort-queue.js';

const DEFAULT_RECONNECT_DELAY = 800;
const MAX_RECONNECT_DELAY = 8000;
/**
 * 「这次连接算不算成功过」的存活下限。
 *
 * 只看 open 就重置退避是不行的：宿主接受握手后立刻关闭（鉴权 1008、宿主重启、隧道抖动）
 * 时 open→close 循环里的退避永远是 800ms，于是变成固定频率的无限重连。所以只有
 * 「open 之后活够了这么久」才把退避放回默认值，否则继续按 1.6 倍往上走。
 */
const MIN_HEALTHY_CONNECTION_MS = 5000;
/**
 * 「握手还在进行中」的可用窗口。
 *
 * 前台恢复会把已有连接换掉（wsReady 会擒人），但如果上一条只是刚发起、还在 CONNECTING，
 * 再拆一次只会把正在跑的握手打断，慢网络下可能永远建不起来。所以在这个窗口内的在途握手
 * 算「可用」，前台恢复就不重建；超过窗口还卡在 CONNECTING 则按僵死处理，允许拆掉重来。
 */
const CONNECTING_REUSE_WINDOW_MS = 3000;

/**
 * @typedef {object} WebsocketSession
 * @property {string | null} [sessionId]
 * @property {string | null} [path]
 */
/**
 * @typedef {object} WebsocketClientState
 * @property {WebSocket | null} [ws]
 * @property {boolean} [wsReady]
 * @property {number} [reconnectDelay]
 * @property {WebsocketSession | null} [session]
 */
/**
 * @typedef {object} PendingAbort
 * @property {string} sessionPath
 * @property {string | null} [sessionId]
 * @property {string | null} [streamId]
 */
/** @typedef {{ streamId?: string | null, sinceSeq?: number }} ResumeFields */
/** @typedef {Record<string, unknown>} WebsocketFrame */
/**
 * @typedef {object} WebsocketClientOptions
 * @property {WebsocketClientState} [state] 持有连接状态的调用方对象
 * @property {ReturnType<typeof createAbortQueue>} [abortQueue] 与 composer 共用的待补发队列
 * @property {() => WebsocketSession | null} [getSession]
 * @property {() => (typeof WebSocket | undefined)} [getWebSocket] 取 WebSocket 构造器
 * @property {() => Pick<Location, 'protocol' | 'host'>} [getLocation]
 * @property {() => ResumeFields} [getResumeFields]
 * @property {(pending: PendingAbort) => WebsocketFrame | null} [makeAbortFrame]
 * @property {(ready: boolean) => void} [onReadyChange]
 * @property {(status: 'connecting' | 'connected' | 'reconnecting' | 'closed') => void} [onStatusChange]
 * @property {(reason: 'unsupported' | 'constructor', error?: unknown) => void} [onUnavailable]
 * @property {() => void} [onError]
 * @property {(info: { aborted: boolean }) => void} [onOpen]
 * @property {(data: object) => void} [onMessage]
 * @property {() => void} [onAbortFlushed]
 * @property {(dir: string, obj: object) => void} [debug]
 * @property {() => boolean} [shouldReconnect]
 */

/**
 * @param {WebsocketClientOptions} [options]
 */
export function createWebsocketClient({
  state,
  abortQueue = null,
  getSession = () => state.session,
  shouldReconnect = () => Boolean(getSession()),
  getWebSocket = () => globalThis.WebSocket,
  getLocation = () => globalThis.location,
  getResumeFields = () => ({ streamId: null, sinceSeq: 0 }),
  makeAbortFrame = () => null,
  onReadyChange = () => {},
  onStatusChange = () => {},
  onUnavailable = () => {},
  onError = () => {},
  onOpen = () => {},
  onMessage = () => {},
  onAbortFlushed = () => {},
  debug = () => {},
} = {}) {
  if (!state) throw new TypeError('createWebsocketClient requires { state }');

  /** 断线时点的「停止」排在这里，连接恢复后补发。生产装配会传与 composer 相同的那一个。 */
  const aborts = abortQueue || createAbortQueue();

  // 连接代次：每次 connect 换一个号。所有回调只认自己那一代，旧连接晚到的
  // message/close/error 一律丢弃。否则一条迟到的 close 会把刚建好的连接标成断线，
  // 还会再排一个把新连接关掉的重连定时器。
  let generation = 0;
  // 重连定时器只留一个引用：手动连接、切会话、退出登录都要能取消它。
  let reconnectTimer = null;
  // 本代连接的发起时刻与真正 open 的时刻（0 = 没 open 过）。
  // 两个一起用：openedAt 判断「上一条活够了没有」，发起时刻只进 debug 日志。
  let connectStartedAt = 0;
  let openedAt = 0;

  /**
   * 报一次连接层状态。
   *
   * 只给提示用（顶部细条），所以这里把回调的异常吞掉：一个画细条的 bug 不该让
   * 连接建立、续流、补发 abort 这些真业务半路中断。排查时看 debug 日志。
   */
  /** @param {'connecting' | 'connected' | 'reconnecting' | 'closed'} status */
  function emitStatus(status) {
    try {
      onStatusChange(status);
    } catch (err) {
      debug('status:error', { status, error: String(err && err.message ? err.message : err) });
    }
  }

  function isOpen() {
    const impl = getWebSocket();
    return Boolean(state.ws) && state.ws.readyState === impl.OPEN;
  }

  function isReady() {
    return Boolean(state.wsReady) && isOpen();
  }

  /**
   * 当前是否有「刚刚发起、还在握手」的连接。
   *
   * 只给前台恢复这种「不一定真的需要重建」的调用方用：返回 true 时不必 connect()，
   * 让适在途的连接自己 open 就行（open 回调会重报 attention 并续流）。
   * @returns {boolean}
   */
  function isConnecting() {
    if (!state.ws) return false;
    const impl = getWebSocket();
    if (!impl || state.ws.readyState !== impl.CONNECTING) return false;
    return Date.now() - connectStartedAt < CONNECTING_REUSE_WINDOW_MS;
  }

  function cancelReconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  /** @param {number} [delay] */
  function scheduleReconnect(delay = state.reconnectDelay) {
    cancelReconnect();
    const wait = Math.max(0, Number(delay) || 0);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      // 业务已无需重连、或者连接已经好了：这个定时器就是废的，不能去动新连接。
      if (!shouldReconnect()) return;
      if (isReady()) return;
      // 退避定时器不是「用户主动要连」：不重置退避，否则失败一次就自动归零，退避形同虚设。
      openConnection(false);
    }, wait);
  }

  /** 彻底放弃当前连接与排队中的重连（退出登录 / 回首页 / 身份切换）。 */
  function drop() {
    cancelReconnect();
    generation += 1;   // 让在途回调全部作废
    aborts.clear();
    const wasReady = Boolean(state.wsReady);
    const ws = state.ws;
    state.ws = null;
    if (ws) { try { ws.close(); } catch {} }
    state.wsReady = false;
    // 主动收摊也要通知界面：指示灯和发送按钮不能停在「已连接」。
    if (wasReady) onReadyChange(false);
    // 主动收摊不是故障：让调用方把「正在重连」的提示一起收掉。
    emitStatus('closed');
  }

  /**
   * 报一次「连接能力不可用」。状态已由 connect 收干净（旧连接、就绪位都掉了），
   * 这里只通报。不排重连：重试只会重复同一个失败，而用户要的是一句说得清的话
   * （更新内核、稍后重开页面），不是一条永远在闪的细条。
   */
  /** @param {'unsupported' | 'constructor'} reason @param {unknown} [error] */
  function reportUnavailable(reason, error) {
    emitStatus('closed');
    onUnavailable(reason, error);
  }

  /**
   * 真正建一条新连接。
   *
   * @param {boolean} explicit true = 调用方主动要连（首屏 / 切会话 / 回前台 / 手动重连），
   *   进来先把退避重置回默认；false = 退避定时器到点的自动重试，让退避继续涨。
   */
  function openConnection(explicit) {
    cancelReconnect();
    // 显式连接是一次性的新意图：断网期涨到 8s 的退避不该带到这次来，否则回前台之后
    // 第一次失败还要再等 8s 才重试。自动重试则必须保留已经涨上去的退避。
    if (explicit) state.reconnectDelay = DEFAULT_RECONNECT_DELAY;
    const myGeneration = ++generation;
    // 新的一代，旧连接的 open 时间不再适用。
    openedAt = 0;
    connectStartedAt = Date.now();
    // 新连接还没 open：从「已就绪」换成连接中时必须先把状态和界面收回来，
    // 否则旧连接已经关掉，页面还亮着灯、发送按钮还能点。
    const wasReady = Boolean(state.wsReady);
    state.wsReady = false;
    if (wasReady) onReadyChange(false);
    // 先摘旧引用再关：旧连接的 close 回调会因代次不符直接返回，
    // 不会把 wsReady 打回 false，也不会再排一次重连。
    const previous = state.ws;
    state.ws = null;
    if (previous) { try { previous.close(); } catch {} }

    const loc = getLocation();
    const proto = loc.protocol === 'https:' ? 'wss' : 'ws';
    const Impl = getWebSocket();
    // 老 WebView 没有 WebSocket：调用方是 openSession / 重连定时器 / 前台恢复，
    // 没有一个 catch，`new undefined` 会变成白屏级的未捕获错误。
    if (typeof Impl !== 'function') {
      reportUnavailable('unsupported');
      return;
    }
    let ws;
    try {
      ws = new Impl(`${proto}://${loc.host}/ws`);
    } catch (err) {
      // 构造器当场炸（内核损坏、地址被安全策略拒）：同样不能抛给上面那些没 catch 的调用方。
      reportUnavailable('constructor', err);
      return;
    }
    state.ws = ws;
    const isCurrent = () => myGeneration === generation && state.ws === ws;

    ws.addEventListener('open', () => {
      if (!isCurrent()) return;
      state.wsReady = true;
      // 退避不在这里无条件重置：open 只说明握手成了，活不到 MIN_HEALTHY_CONNECTION_MS
      // 就断的连接属于「一直在失败」。判定放到 close（按存活时长决定要不要归零）。
      openedAt = Date.now();
      debug('ws:open', { handshakeMs: openedAt - connectStartedAt });
      onReadyChange(true);
      emitStatus('connected');
      // 断线期间点的「停止」在这里补发：先 abort 再谈续流，
      // 否则 resume_stream 会把用户要停的那一轮重新拉回来。
      const aborted = flushPendingAbort();
      claimAttention();
      requestContextUsage();
      if (!aborted) resumeStream();
      onOpen({ aborted });
    });

    ws.addEventListener('message', (ev) => {
      if (!isCurrent()) return;
      const data = parseSocketPayload(ev.data);
      if (!data) return;
      debug('R←', data);
      onMessage(data);
    });

    ws.addEventListener('close', () => {
      if (!isCurrent()) return;
      state.ws = null;
      state.wsReady = false;
      onReadyChange(false);
      // 上一条连接活够了才算「成功过」：这时才把退避放回默认，下一次断线从 800ms 起算。
      // 活不够（宿主握手后就关、隧道抖动、整机断网）就当这次尝试失败，退避继续按 1.6 倍往上走，
      // 否则 open→close 循环里 delay 永远是 800ms，就是一条固定频率的重连风暴。
      const lived = openedAt ? Date.now() - openedAt : 0;
      openedAt = 0;
      if (lived >= MIN_HEALTHY_CONNECTION_MS) state.reconnectDelay = DEFAULT_RECONNECT_DELAY;
      const delay = state.reconnectDelay;
      state.reconnectDelay = Math.min(state.reconnectDelay * 1.6, MAX_RECONNECT_DELAY);
      const willReconnect = Boolean(shouldReconnect());
      if (willReconnect) scheduleReconnect(delay);
      // 会重连才是「断开重连中」；不会重连说明业务已收摊，别让界面报假故障。
      emitStatus(willReconnect ? 'reconnecting' : 'closed');
    });

    ws.addEventListener('error', () => {
      if (!isCurrent()) return;
      onError();
    });

    emitStatus('connecting');
  }

  /** 调用方主动要连（首屏 / 切会话 / 回前台 / 手动重连）。 */
  function connect() {
    openConnection(true);
  }

  /** @param {WebsocketFrame} frame @returns {boolean} */
  function send(frame) {
    if (!isOpen()) return false;
    state.ws.send(JSON.stringify(frame));
    debug('S→', frame);
    return true;
  }

  /**
   * 等连接就绪。
   *
   * 新建会话会重连 WS，这期间 wsReady 是 false。直接 return 的话消息就这样静静消失
   * （输入框已经清空、用户消息已经画上去了）。这里等一会儿，超时交回给调用方决定。
   *
   * shouldCancel 给「等到一半就不该再等」用（切会话 / 退回列表）：单飞锁在调用方的
   * finally 里，晚一轮返回就多锁 60ms，最坏锁满整个 timeoutMs，用户看到的是发送键
   * 灰着点不动。
   */
  /** @param {number} [timeoutMs] @param {(() => boolean) | null} [shouldCancel] @returns {Promise<boolean>} */
  function waitForReady(timeoutMs = 4000, shouldCancel = null) {
    if (isReady()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const started = performance.now();
      const tick = () => {
        // 取消条件自己抛错时绝不能让 promise 挂着不落地：调用方是在 finally 里放单飞锁的
        // （send-controller），永挂等于发送键永久灰着点不动。抛错就当「不该再等」。
        let cancelled = false;
        try {
          cancelled = Boolean(shouldCancel && shouldCancel());
        } catch (err) {
          debug('wait:cancel-error', { error: String(err && err.message ? err.message : err) });
          resolve(false);
          return;
        }
        if (cancelled) { resolve(false); return; }
        if (isReady()) { resolve(true); return; }
        if (performance.now() - started > timeoutMs) { resolve(false); return; }
        setTimeout(tick, 60);
      };
      tick();
    });
  }

  /** 告诉服务端「这个会话在前台」，用于推送路由。 */
  function claimAttention() {
    const session = getSession();
    if (!session) return false;
    return send({
      type: 'client_attention',
      surface: 'hana.client.mobile',
      state: 'foreground',
      ...(session.sessionId ? { sessionId: session.sessionId } : {}),
      ...(session.path ? { sessionPath: session.path } : {}),
    });
  }

  function requestContextUsage() {
    const session = getSession();
    if (!session?.path) return false;
    return send({ type: 'context_usage', sessionPath: session.path });
  }

  function resumeStream() {
    const session = getSession();
    if (!session?.path) return false;
    /** @type {ResumeFields} */
    const cursor = getResumeFields() || {};
    return send({
      type: 'resume_stream',
      sessionPath: session.path,
      ...(session.sessionId ? { sessionId: session.sessionId } : {}),
      streamId: cursor.streamId || null,
      sinceSeq: cursor.sinceSeq,
    });
  }

  /**
   * 把断线期间排队的 abort 补发出去。
   * @returns {boolean} 这次是否真的发出去了（发出去才收本地的生成态）
   */
  function flushPendingAbort() {
    // abort-queue 只把条目声明为 object；这里按其文档中的 abort 形状读取，类型断言不改运行时值。
    /** @type {PendingAbort | null} */
    const pending = /** @type {PendingAbort | null} */ (aborts.peek());
    if (!pending) return false;
    const session = getSession();
    // 会话已经换了或退了：那一轮不属于现在的界面，排队作废。
    if (!session || session.path !== pending.sessionPath) {
      aborts.take();
      return false;
    }
    const frame = makeAbortFrame(pending);
    if (!frame || !send(frame)) return false;   // 还是发不出去，继续排队
    aborts.take();
    onAbortFlushed();
    return true;
  }

  return {
    connect,
    drop,
    cancelReconnect,
    scheduleReconnect,
    send,
    waitForReady,
    isReady,
    isConnecting,
    claimAttention,
    requestContextUsage,
    resumeStream,
    // 队列实例对外露一手：composer 装配时没单独注入时拿这个，保证
    // 「写的那个」和「补发的这个」是同一个，不会各存各的。
    abortQueue: aborts,
    flushPendingAbort,
  };
}
