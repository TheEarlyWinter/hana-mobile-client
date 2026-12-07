/**
 * 回合状态：某个会话「现在还在生成吗」。
 *
 * 为什么要有这个模块：手机上的 App 切到后台后，WebView 会被系统冻结——页面的定时器、
 * WS 回调、通知逻辑全部停摆，于是「这一轮答完了」那条通知永远发不出来。
 * 壳不会被冻结，但壳不知道生成进度。网关知道：它一直在中继这条会话的 WS 帧。
 * 所以网关把帧里的「起 / 止」记成一份很小的状态，让壳自己去问（`GET /gw/turn-state`）。
 *
 * 三条设计约束：
 *  1. **不反向依赖 websocket-proxy**：帧由代理侧解析成「类型 + 会话坐标 + isStreaming」
 *     再喂进来（`note()`），这个模块只管状态机与 HTTP，不认识 WS 帧。
 *  2. **宁可说「在跑」也不要谎报完成**：`/turn-state` 的 busy 是给通知用的，
 *     一次早报就是半夜一次误响。所以没有 isStreaming 的 `status` 不做推断，
 *     `stream_turn_end`（分段结束，不是整轮结束）只算「疑似结束」，要等一个静默窗口，
 *     且被任何「在跑」信号一票否决。
 *  3. **状态自然过期**：10 分钟没更新就当作空闲并顺手删掉，未知会话一律回 `{busy:false}`；
 *     表还有条数上限，忘了 disarm 的客户端不会把网关内存拖垮。
 */

import { UPSTREAM } from './config.mjs';
import { isEligibleOwnerPrincipal, loadLocalOwner, resolveHanaHome } from './local-owner.mjs';
import { checkReadAuth, denyRead } from './upstream-access.mjs';

/** 网关自己的端点，和 /gw/session-digest 同一层：反代不会吃掉它。 */
export const TURN_STATE_PATH = '/gw/turn-state';

/** 多久没更新就当空闲（同时把这条记录删掉）。一轮回复极少超过这个量级。 */
export const TURN_STATE_TTL_MS = 10 * 60 * 1000;
/**
 * 分段结束（stream_turn_end）之后要静默这么久才敢报空闲。
 *
 * 宿主在**每个工具回合**后都会发一次 stream_turn_end（见 web/event-router.js 的注释，
 * 2026-11-05 真机 logcat 实测），整轮真正的终态另发 status{session:false} / turn_end。
 * 按分段结束就报「跑完了」，一次带三次工具调用的回复会响三次，而且第一次还在思考中途。
 * 真正整轮的终态帧永远会来，所以这个窗口只是给「只发分段结束」的老宿主兜底：
 * 宁可晚一分钟，也不要在人家工具调用中途弹通知。
 */
export const TURN_SEGMENT_SETTLE_MS = 60 * 1000;
/** 最多记这么多会话：手机端同时盯的通常只有一个，这里只是防「忘了 disarm 的客户端」堆内存。 */
export const MAX_TRACKED_SESSIONS = 200;
/** 会话标识（id 或路径）的字符上限：Windows 会话路径也就一百多个字符。 */
const MAX_SESSION_CHARS = 512;

/** 这些帧说明「这个会话有新的一轮在跑」。 */
const BUSY_EVENTS = new Set(['session_user_message', 'turn_start', 'stream_start']);
/** 这些帧是整轮的终态（不是分段结束）。 */
const IDLE_EVENTS = new Set(['turn_end', 'done', 'complete', 'session_idle']);
/** 分段结束：疑似整轮结束，但不作数（见 TURN_SEGMENT_SETTLE_MS）。 */
const SEGMENT_END_EVENTS = new Set(['stream_turn_end']);
/** 这两个类型自己带 isStreaming，起止都写在字段里，不看类型名。 */
const STREAMING_FLAG_EVENTS = new Set(['status', 'session_status']);

/**
 * 一条帧事件该被算成什么。
 *
 * @param {string} type
 * @param {boolean|null} streaming `isStreaming` 字段（缺失 / 非布尔为 null）
 * @returns {'busy'|'idle'|'segment-end'|null}
 */
export function classifyTurnSignal(type, streaming) {
  if (typeof type !== 'string' || !type) return null;
  if (STREAMING_FLAG_EVENTS.has(type)) {
    // 字段缺失就不猜：宁可多盯一会儿，也不要把一条不知道状态的 status 当成「跑完了」。
    if (streaming === true) return 'busy';
    if (streaming === false) return 'idle';
    return null;
  }
  if (BUSY_EVENTS.has(type)) return 'busy';
  if (IDLE_EVENTS.has(type)) return 'idle';
  if (SEGMENT_END_EVENTS.has(type)) return 'segment-end';
  return null;
}

/** 会话标识就一个字符串：去了空白与超长就剩下来能用；空串当没有。 */
function cleanKey(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text || text.length > MAX_SESSION_CHARS) return '';
  return text;
}

/**
 * 一条记录（同一次跑动）在几个键下都能查到。
 *
 * 帧里可能只给 sessionId，也可能只给 sessionPath（真机上 status 帧常常只有后者，
 * 见 tests/gateway_ws_frame_log.test.mjs 的用例），而页面手上是 sessionId 或会话路径。
 * 两个都有时就两条都写：查询方随便给哪个都能命中，不用在网关里维护一张别名表。
 */
function keysOf(event) {
  const out = [];
  const id = cleanKey(event?.sessionId);
  const path = cleanKey(event?.path);
  if (id) out.push(id);
  if (path) out.push('path:' + path);
  return out;
}

/**
 * @param {object} [options]
 * @param {() => number} [options.now] 测试用的时钟
 * @param {number} [options.ttlMs]
 * @param {number} [options.segmentSettleMs]
 * @param {number} [options.maxSessions]
 * @param {(req: object, options?: object) => Promise<{ok: boolean, status?: number, principal?: any}>} [options.checkAuth]
 * @param {(res: object, auth: object) => void} [options.deny]
 * @param {() => {ok: boolean, info?: object}} [options.loadOwner] 本机 owner 记录（测试注入）
 */
export function createTurnState({
  now = () => Date.now(),
  ttlMs = TURN_STATE_TTL_MS,
  segmentSettleMs = TURN_SEGMENT_SETTLE_MS,
  maxSessions = MAX_TRACKED_SESSIONS,
  checkAuth = checkReadAuth,
  deny = denyRead,
  loadOwner = defaultLoadOwner,
} = {}) {
  /** key → { busy, updatedAt, signal, segmentEndedAt, revision }；一条记录最多挂两种坐标。 */
  const states = new Map();
  let revision = 0;

  function latest(keys) {
    let entry;
    for (const key of keys) {
      const candidate = states.get(key);
      if (candidate && (!entry || candidate.revision > entry.revision)) entry = candidate;
    }
    return entry;
  }

  /** 过期的删掉；顺手把超过上限时最老的那条挤掉。 */
  function sweep(at) {
    for (const [key, entry] of states) {
      if (at - entry.updatedAt > ttlMs) states.delete(key);
    }
    if (states.size <= maxSessions) return;
    const oldest = [...states.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [key] of oldest.slice(0, states.size - maxSessions)) states.delete(key);
  }

  /**
   * 喂一条帧事件进来。认不出来就什么都不做（返回 false）。
   *
   * @param {{type?: string, sessionId?: string, path?: string, streaming?: boolean|null}} event
   * @returns {boolean} 这条事件有没有被用上（只给测试与排错看）
   */
  function note(event) {
    if (!event || typeof event !== 'object') return false;
    // 只认真正的布尔：'true' / 1 这类字段当成「没说」，不推断。
    const streaming = event.streaming === true ? true : event.streaming === false ? false : null;
    const keys = keysOf(event);
    if (!keys.length) return false;

    const phase = classifyTurnSignal(event.type, streaming);

    const at = now();
    sweep(at);

    // 先记「这个会话还活着」：**任何**帧都算证据，包括下面认不出阶段的那种。
    // 分段结束后的静默兜底要看它：一次跑三分钟的工具调用期间没有可识别帧，
    // 只按 segmentEndedAt 算静默的话 60 秒后就会被当成整轮完成，壳提前发完成通知。
    const existing = latest(keys);
    if (existing) existing.lastFrameAt = at;
    if (!phase) return false;

    const signal = STREAMING_FLAG_EVENTS.has(event.type)
      ? `${event.type}:${streaming}`
      : String(event.type);

    // 分段结束不新建记录：没见过「在跑」的话它什么也没说明。
    // 它也不把 busy 打成 false，只留一个「疑似结束」的时间戳，让 read() 在静默窗口后自己判。
    if (phase === 'segment-end' && !existing) return false;

    const entry = existing || { busy: false, updatedAt: at, signal, segmentEndedAt: 0, lastFrameAt: at, revision: 0 };
    if (phase !== 'segment-end') entry.busy = phase === 'busy';
    entry.updatedAt = at;
    entry.signal = signal;
    entry.revision = ++revision;
    // 新的「在跑 / 整轮结束」盖掉上一段的疑似结束。
    entry.segmentEndedAt = phase === 'segment-end' ? at : 0;
    for (const key of keys) states.set(key, entry);
    if (states.size > maxSessions) sweep(at);
    return true;
  }

  /**
   * 现在这个会话忙不忙。未知会话 / 已过期一律 `{busy:false}`：
   * 调用方（壳）只认「先看见过在跑，再看见不跑了」，所以未知不会被当成「刚跑完」。
   *
   * @param {string} key 会话 id 或会话路径
   * @param {string} [path] 同一个会话的另一个坐标：真机 status 帧常常只带 sessionPath，
   *   而页面手上是 sessionId（或反过来）。两个都给，命中哪个算哪个。
   * @returns {{busy: boolean, explicit: boolean, updatedAt?: number, signal?: string}}
   *   `explicit` 表示这个「不忙」是**收到了整轮终态帧**得出的。分段之后一直没新帧
   *   的静默只是「推断空闲」，不能当成整轮完成——长工具调用跑三分钟就是那个形状。
   */
  function read(key, path) {
    const clean = cleanKey(key);
    const alt = cleanKey(path);
    if (!clean && !alt) return { busy: false, explicit: false };
    sweep(now());
    // 两条坐标尚未在同一帧出现时也能并存，不能让旧 ID 遮住较新的路径状态。
    const entry = latest(alt ? [clean, 'path:' + clean, 'path:' + alt] : [clean, 'path:' + clean]);
    if (!entry) return { busy: false, explicit: false };
    const at = now();
    // 静默要从「最后一次任何帧」算，不是从「最后一段结束」算：
    // 分段之间的几十秒静默里可能有 block_update / agent_activity 这类帧，
    // 也可能完全没有（工具调用在跑）。只拿 segmentEndedAt 算窗口，会把
    // 「还在跑但暂时没话说」和「真的跑完了」混成一件事。
    const quietSince = Math.max(entry.segmentEndedAt, entry.lastFrameAt || 0);
    const inferredIdle = entry.segmentEndedAt > 0 && at - quietSince >= segmentSettleMs;
    // 明确终态 = 最后一条把它置成不忙的信号是「整轮结束」类帧（此时 segmentEndedAt 已被清 0）。
    // 推断空闲不是明确终态：它只说「这段时间没动静」，没说这一轮完了。
    const explicit = !entry.busy && entry.segmentEndedAt === 0;
    return {
      busy: entry.busy && !inferredIdle,
      explicit,
      updatedAt: entry.updatedAt,
      signal: entry.signal,
    };
  }

  /** 查询串里的 `session` 与 `path`。解不出来当没给（不把异常抛进请求主流程）。 */
  function sessionsFromUrl(rawUrl) {
    try {
      const params = new URL(String(rawUrl || ''), 'http://localhost').searchParams;
      return { session: cleanKey(params.get('session')), path: cleanKey(params.get('path')) };
    } catch {
      return { session: '', path: '' };
    }
  }

  /**
   * 网关端点。鉴权与 /gw/session-digest 完全一条路：
   * 先确认调用方登录着（这道反代管不到），再确认他就是本机 owner——
   * 下面回的虽然只是「忙不忙」，但不该让别的账号去探 owner 的会话动静。
   */
  async function handle(req, res) {
    const auth = await checkAuth(req);
    if (!auth?.ok) {
      deny(res, auth);
      return;
    }
    const owner = loadOwner();
    if (!owner?.ok) {
      // 读不到本机记录是「没法判」而不是「不许看」，按服务不可用回。
      sendJson(res, 502, { error: 'turn_state_unavailable' });
      return;
    }
    if (!isEligibleOwnerPrincipal(auth.principal, owner.info)) {
      sendJson(res, 403, { error: 'not_owner' });
      return;
    }
    const { session, path: altPath } = sessionsFromUrl(req.url);
    if (!session && !altPath) {
      sendJson(res, 400, { error: 'session_required' });
      return;
    }
    sendJson(res, 200, read(session, altPath));
  }

  return {
    note,
    read,
    handle,
    /** 诊断 / 测试用：当前记了几条（两个键挂同一个记录，所以会比会话数多）。 */
    size: () => states.size,
    clear: () => states.clear(),
  };
}

/**
 * 本机 owner 记录：与 session-digest 用的是同一份 server-info.json、同一套资格判断。
 * 每次现读（KB 级）：状态是热的，权限判断不该被缓存推迟。
 */
function defaultLoadOwner() {
  return loadLocalOwner({
    hanaHome: resolveHanaHome(),
    upstreamHost: UPSTREAM.host,
    upstreamPort: UPSTREAM.port,
  });
}

/** 统一的小 JSON 响应：内容随时在变且是本人数据，不让任何中间层留。 */
function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(JSON.stringify(body));
}
