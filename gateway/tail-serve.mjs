/**
 * 会话尾部快照的「发出去」这一半：判定、命中回包、后台刷新。
 *
 * 为什么单独一层：`tail-cache.mjs` 只管存取（纯数据、好测），负责 HTTP 的部分放这里，
 * 免得缓存模块里混进 res/req。`server.mjs` 只调两个方法：
 *
 *   serve.serve(req, res)      → 命中前先鉴权，再回包；true 表示已经自己回过包（server.mjs 走这个）
 *   serve.tryServe(req, res)   → 同步内核：只看缓存、不问鉴权，命中就回包（单测直接测它）
 *   serve.capture(req, res, status, headers, body)  ← http-proxy 在响应收完时回调
 *
 * 命中为什么不走反代：慢的那 3.4 秒全在上游组装，网关拿着上一份快照直接写出去就是几毫秒。
 * 旧快照（stale）先回，再在后台悄悄换一份新的；下一次打开就是新的，用户不用等第二次。
 *
 * 安全边界：
 *   - 键里有 sha256(cookie)：换一个登录身份不会读到上一个人的历史；
 *   - **命中前再问一次上游登录态**（`serve` → `checkAuth`，带极短 TTL 缓存）：键里的 Cookie
 *     哈希只防「另一个身份读到这一份」，防不了「这个身份的会话已经被注销/Cookie 已经过期」——
 *     命中时根本不打上游，没人替我们验身份；这一问自带 1.5s 上限（比全局 5s 短），
 *     卡住就当没过、交回反代，不让「几毫秒的命中」先白等五秒；
 *   - 只接受 200 + JSON**且上游没自己压过**的响应：错误响应不进缓存（不能把一次 502
 *     冻结成十分钟的常态），已编码的响应体也不进（命中时它是当明文发的，存下来就是乱码）；
 *   - 回包固定 `cache-control: no-store`：内容随时会被后台刷新替换，中间层不该留下来。
 */

import { createHash } from 'node:crypto';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { UPSTREAM } from './config.mjs';
import { normalizeSessionPath } from './tail-cache.mjs';
import { checkReadAuth, isLocalAuthEnabled, resolveLocalUpstreamBearer } from './upstream-access.mjs';

/** 后台刷新单次最多读这么多：和 tail-cache 的单条上限一致，超了就不存。 */
const REFRESH_MAX_BYTES = 2 * 1024 * 1024;
const REFRESH_TIMEOUT_MS = 15_000;
/**
 * 鉴权结果的 TTL 缓存窗口。
 *
 * 命中快照时如果每次都问上游 `/api/web-auth/session`，「几毫秒的命中」就得多背一次回环
 * （回环不花隧道流量，但一屏并发几条就白问几遍）。反过来这个 TTL 就是「登出后还能读到
 * 旧快照」的窗口，不能长。取 30s ＝ tail-cache 的默认 `freshMs`：超过一个新鲜窗口身份就
 * 必须重新确认一次，而窗内最多只问一次上游。
 */
const TAIL_AUTH_TTL_MS = 30_000;
/**
 * 这一次鉴权自己肯等多久（不是全局那个 5 秒）。
 *
 * `checkReadAuth` 自带的超时是 5s，那是反代主链路的预算。命中快照前问的这几句只是额外的
 * 一道门：它一卡住，本来该「几毫秒回快照」的请求就会先白等，再被交回反代重走一遍（反代
 * 自己还会再问一次 5s）。上限收到 1.5s 后，最坏情况从「5s + 反代那一遭」变成「1.5s +
 * 反代那一遭」，而鉴权服务正常时这个数根本碰不到（回环就几毫秒）。超时就当没过（交回反代），
 * 行为与现在完全一致。
 */
const TAIL_AUTH_TIMEOUT_MS = 1_500;
/** 鉴权结果表的条数上限：身份由账号数决定，给足余量后按插入顺序淘汰。 */
const TAIL_AUTH_CACHE_MAX = 256;
/** 命中时的响应头：内容类型固定 JSON，长度按实际发出的字节算。 */
const JSON_TYPE = 'application/json; charset=utf-8';

/**
 * 客户端能不能收 gzip。和 http-proxy 里那份判定同一套规则：
 * 显式写了 gzip 就以它的 q 为准；没写才退回 `*`。
 */
function acceptsGzip(headers = {}) {
  const raw = headers['accept-encoding'];
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof value !== 'string' || !value.trim()) return false;
  let wildcardQ = null;
  for (const part of value.split(',')) {
    const [tokenRaw, ...params] = part.split(';');
    const token = tokenRaw.trim().toLowerCase();
    if (!token) continue;
    let q = 1;
    for (const param of params) {
      const match = param.trim().match(/^q\s*=\s*([0-9.]+)$/i);
      if (match) {
        const parsed = Number(match[1]);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (token === 'gzip') return q > 0;
    if (token === '*') wildcardQ = q;
  }
  return wildcardQ !== null && wildcardQ > 0;
}

/** 键里的身份部分：只留哈希，网关日志和内存里都不出现原始 Cookie。 */
function cookieHashOf(req) {
  const raw = req?.headers?.cookie;
  const cookie = Array.isArray(raw) ? raw.join('; ') : raw;
  return createHash('sha256').update(String(cookie || '')).digest('hex').slice(0, 32);
}

/** 把 URL 拆成 path + query；形状不对按「不适用」处理，绝不让解析异常冒到请求里。 */
function splitUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl || '/'), 'http://gateway.local');
    return { path: url.pathname, query: url.searchParams };
  } catch {
    return null;
  }
}

const ACTIVE_WORK_TYPES = new Set(['subagent', 'workflow', 'wait']);
const ACTIVE_WORK_STATUSES = new Set(['running', 'pending', 'paused', 'blocked', 'waiting']);
const ACTIVE_STATUS_TOKENS = ['"running"', '"pending"', '"paused"', '"blocked"', '"waiting"'];

function hasActiveWorkInList(list) {
  if (!Array.isArray(list)) return false;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const status = item.streamStatus || item.status;
    if (ACTIVE_WORK_TYPES.has(item.type) && ACTIVE_WORK_STATUSES.has(status)) {
      return true;
    }
    if (Array.isArray(item.content) && hasActiveWorkInList(item.content)) {
      return true;
    }
  }
  return false;
}

/**
 * 响应体里是否包含仍在推进中的子代理 / workflow / wait 块。
 * 宿主常只在内存里把 running 推进到 done/failed，未必写盘；这类快照绝不能进缓存。
 */
export function containsActiveWorkBlock(body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
  if (!buf.length) return false;
  if (!ACTIVE_STATUS_TOKENS.some((token) => buf.includes(token))) return false;
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  return (
    hasActiveWorkInList(parsed.blocks)
    || hasActiveWorkInList(parsed.messages)
    || hasActiveWorkInList(parsed.entries)
    || hasActiveWorkInList(parsed.items)
  );
}

/**
 * @param {object} options
 * @param {object} options.cache            tail-cache.mjs 的 createTailCache() 实例
 * @param {Function} [options.refresh]      后台刷新实现，默认走本机上游；测试注入假的
 * @param {Function} [options.log]          一行式日志（可选）
 * @param {Function} [options.now]
 * @param {Function} [options.checkAuth]    鉴权实现（如 checkReadAuth）；不注入就不拦
 *                                          （纯逻辑用法/单测），生产接线在 server.mjs 里传
 * @param {number} [options.authTtlMs]      鉴权结果缓存窗口，默认 30s（见 TAIL_AUTH_TTL_MS）
 * @param {number} [options.authTimeoutMs]  单次鉴权自己肯等多久，默认 1.5s（见 TAIL_AUTH_TIMEOUT_MS）
 * @param {((path: string) => (string|null))|null} [options.statSession]
 *                                          可选的会话文件指纹读取器（`size:mtimeMs`）
 */
export function createTailServe({
  cache,
  refresh = null,
  log = null,
  now = () => Date.now(),
  checkAuth = null,
  authTtlMs = TAIL_AUTH_TTL_MS,
  authTimeoutMs = TAIL_AUTH_TIMEOUT_MS,
  statSession = null,
} = {}) {
  if (!cache || typeof cache.get !== 'function') {
    throw new TypeError('createTailServe requires a tail cache');
  }
  const hasStat = typeof statSession === 'function';
  /** @type {WeakMap<object, string|null>} */
  const baselineStats = new WeakMap();

  function readStat(sessionPath) {
    if (!hasStat || typeof sessionPath !== 'string' || !sessionPath) return null;
    try {
      const value = statSession(sessionPath);
      return typeof value === 'string' && value ? value : null;
    } catch {
      return null;
    }
  }

  const refreshImpl = typeof refresh === 'function' ? refresh : defaultRefresh;
  const authTtl = Number.isFinite(authTtlMs) && authTtlMs >= 0 ? authTtlMs : TAIL_AUTH_TTL_MS;
  const authTimeout = Number.isFinite(authTimeoutMs) && authTimeoutMs > 0
    ? authTimeoutMs
    : TAIL_AUTH_TIMEOUT_MS;

  /** `<Cookie 身份哈希>` → 鉴权通过的截止时刻。只记「通过」；失败不缓存，下次重新问。 */
  const authOkUntil = new Map();
  /** 同一身份在途的鉴权只发一次：一屏同时发几条消息请求时不要打一串回环。 */
  const authInflight = new Map();

  /**
   * 在途的后台刷新：`key -> { sessionId, path, token }`。
   *
   * 两个用途：
   *   1. ws 层作废时只有会话坐标，靠它认出「哪次刷新属于这个会话」；
   *   2. 每次刷新领一个**单调递增** token。作废时把这个 key 的作业直接摘掉，于是那次刷新
   *      的结果回来时 `isCurrentRefresh` 一定为 false，结果被丢掉——它取的是作废之前的
   *      内容，写回去等于让「缺一条回复」的旧快照重新顶满 30 秒新鲜窗口。
   */
  const refreshJobs = new Map();
  let refreshSeq = 0;

  /** 记一次刷新作业（坐标按与缓存同一套口径归一），返回它的 token。 */
  function beginRefreshJob(key, { sessionId = '', path: sessionPath = '' }) {
    refreshSeq += 1;
    refreshJobs.set(key, {
      sessionId: String(sessionId).trim(),
      path: normalizeSessionPath(sessionPath),
      token: refreshSeq,
    });
    return refreshSeq;
  }

  /** 这次刷新还算不算数：作废（或同一 key 起了新刷新）之后就不算了。 */
  function isCurrentRefresh(key, token) {
    return refreshJobs.get(key)?.token === token;
  }

  /** 收走这次作业；不是它（token 已被顶掉/摘掉）就不动，绝不能把别人的作业清掉。 */
  function endRefreshJob(key, token) {
    if (refreshJobs.get(key)?.token === token) refreshJobs.delete(key);
  }

  function rememberAuth(hash) {
    authOkUntil.delete(hash);
    authOkUntil.set(hash, now() + authTtl);
    while (authOkUntil.size > TAIL_AUTH_CACHE_MAX) {
      const oldest = authOkUntil.keys().next();
      if (oldest.done) break;
      authOkUntil.delete(oldest.value);
    }
  }

  /**
   * 问一次登录态，但只等 `authTimeout`（不是全局 checkReadAuth 那个 5s）。
   *
   * 两个动作同时做：
   *   - 超时就 abort（`checkReadAuth` 支持 signal，会把在途的上游请求拆掉，不留一条等到
   *     5s 的僵尸连接）；
   *   - 同时按「没通过」返回，不等对方真的把 abort 处理完——鉴权实现是注入的，不保证
   *     一定听 signal，而这里决不能再多等一秒。
   * 结果只有两种：拿到判定，或者 null（超时 / 异常 / 被取消，一律当没通过）。
   */
  function checkAuthWithTimeout(req) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        if (controller) controller.abort();
        resolve(null);
      }, authTimeout);
    });
    const attempt = Promise.resolve()
      .then(() => checkAuth(req, controller ? { signal: controller.signal } : undefined))
      .catch(() => null);
    return Promise.race([attempt, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * 这个身份现在还能不能读。
   *
   * 没注入 `checkAuth` 时一律放行：那是纯逻辑用法（单测直接测 tryServe/capture）。
   * 鉴权服务不可用（503）、超时、抛异常都按「不通过」处理：这条请求交回反代，
   * 让它用自己的错误契约回。
   */
  async function authOkFor(req) {
    if (typeof checkAuth !== 'function') return true;
    const hash = cookieHashOf(req);
    if ((authOkUntil.get(hash) || 0) > now()) return true;

    const pending = authInflight.get(hash);
    if (pending) return pending;

    let task;
    task = (async () => {
      let verdict = null;
      try {
        verdict = await checkAuthWithTimeout(req);
      } catch {
        verdict = null;
      }
      if (!verdict?.ok) {
        authOkUntil.delete(hash);
        return false;
      }
      rememberAuth(hash);
      return true;
    })().finally(() => {
      if (authInflight.get(hash) === task) authInflight.delete(hash);
    });
    authInflight.set(hash, task);
    return task;
  }

  /**
   * 一条请求 → 它的快照位置：`key`（sha256）＋ 会话坐标。
   *
   * 不适用尾快照的请求返回 null。`key` 的拼料只在 `cache.key` 那一处定义一次，这里只是把
   * 坐标按同一口径传过去（limit 缺省值与 050→50 的归一也都在 parseTailRequest 里）：
   * 两边各写一遍迟早在「050 到底命中不命中」上漂。
   *
   * 会话坐标（`sessionId` / `path`）另外要抄进缓存条目：ws 层只知道坐标，不知道 key。
   */
  function locate(req) {
    const parts = splitUrl(req?.url);
    if (!parts) return null;
    const parsed = typeof cache.parseTailRequest === 'function'
      ? cache.parseTailRequest(req?.method, parts.path, parts.query)
      : null;
    if (!parsed || !parsed.ok) return null;
    // path 也参与 key：同一个 sessionId 在不同 path 下的 transcript 不是同一份，
    // 混用会把另一个文件的内容当成本会话的历史发出去。
    const pathParam = parts.query.get('path') || '';
    return {
      key: cache.key(cookieHashOf(req), `${parsed.sessionId}\u0000${pathParam}`, parsed.limit),
      session: { sessionId: parsed.sessionId, path: pathParam },
    };
  }

  function keyFor(req) {
    const located = locate(req);
    return located ? located.key : null;
  }

  /**
   * ws 层看到这个会话有新轮次 / 被删 / 切分支时调这里：作废它所有 limit 的快照。
   *
   * 顺序有讲究：**先**打断这个会话在途的后台刷新，**再**删缓存条目。反过来的话，
   * 那次刷新会在作废之后把「作废前取到的内容」写回缓存，用户看到的还是少一条回复，
   * 只是原因换了一个。
   *
   * 只有支持按会话作废的缓存（真 tail-cache）才删条目：单测里的假缓存没有这个方法，
   * 什么都不做即可——它本来就不模拟失效。
   * @returns {number} 作废了几条
   */
  /**
   * 会话内容代次。每次 invalidateSession 递增；capture 用它判断「这次响应出发之后，
   * 会话有没有被别人标记过变化」。
   *
   * 为什么需要：请求 A 在路上时 WS 说「这个会话有新内容」，而 A 的响应回来的是变化
   * 之前的旧内容——直接写进缓存等于把过期快照重新变成新鲜的，接下来一段时间手机
   * 拿到的都是旧历史，直到条目自然过期。
   */
  const sessionEpochs = new Map();

  /** 请求上的「出发时代次」标记。用 Symbol 避免和 req 上其它字段撞名。 */
  const EPOCH_MARK = Symbol('hana.tail.epoch');

  function epochKeyOf(session) {
    const id = typeof session?.sessionId === 'string' ? session.sessionId.trim() : '';
    const p = normalizeSessionPath(session?.path);
    return `${id}\u0000${p}`;
  }

  function currentEpoch(session) {
    return sessionEpochs.get(epochKeyOf(session)) || 0;
  }

  function invalidateSession(session) {
    if (!session) return 0;
    const wantId = typeof session.sessionId === 'string' ? session.sessionId.trim() : '';
    const wantPath = normalizeSessionPath(session.path);
    if (wantId || wantPath) {
      // 先推代次再删条目：正在路上的响应回来时会用这个数对账。
      const epochKey = epochKeyOf(session);
      sessionEpochs.set(epochKey, (sessionEpochs.get(epochKey) || 0) + 1);
      for (const [key, job] of refreshJobs) {
        const hit = (wantId !== '' && job.sessionId === wantId)
          || (wantPath !== '' && job.path === wantPath);
        // 摘掉作业就够了：token 再也不会被对上，结果回来时自己会扔掉。
        if (hit) refreshJobs.delete(key);
      }
    }
    if (typeof cache.invalidateSession !== 'function') return 0;
    return cache.invalidateSession(session);
  }

  /** `_nc` 是页面自己要求的「这一次不要快照」：发完消息、前台对账都要看见真数据。 */
  function bypassed(req) {
    const parts = splitUrl(req?.url);
    return Boolean(parts && parts.query.has('_nc'));
  }

  /** 先回旧内容，再在后台换一份新的；同一个键同时只跑一个刷新。 */
  function scheduleRefresh(key, req) {
    const parts = splitUrl(req?.url);
    const sessionId = parts ? parts.query.get('sessionId') || '' : '';
    const pathParam = parts ? parts.query.get('path') || '' : '';
    const preStat = hasStat ? readStat(pathParam) : '';
    if (hasStat && !preStat) return;
    if (!cache.beginRefresh(key)) return;
    const cookie = (() => {
      const raw = req?.headers?.cookie;
      return Array.isArray(raw) ? raw.join('; ') : String(raw || '');
    })();
    const limitRaw = parts ? parts.query.get('limit') : null;
    const limit = limitRaw === null ? 50 : Number(limitRaw);
    const token = beginRefreshJob(key, { sessionId, path: pathParam });

    Promise.resolve()
      .then(() => refreshImpl({ sessionId, path: pathParam, limit, cookie }))
      .then((result) => {
        if (!result || result.status !== 200 || !result.body) return;
        // 跑到一半这个会话被作废了（ws 帧说它又有新内容）：这份结果是作废前取的，扔掉。
        if (!isCurrentRefresh(key, token)) return;
        // 与 capture 同一套入库标准。刷新路径以前不看这两个头：上游（或它前面的代理）
        // 自己压过的体、或返回的不是 JSON，都会直接把字节存下来，命中时当明文发出去，
        // 而手机拿到的是「无法解码的 JSON」——一直错到条目过期。
        const encoding = String(result.contentEncoding || '').trim().toLowerCase();
        if (encoding && encoding !== 'identity') {
          if (typeof log === 'function') log(`tail refresh skipped: upstream encoding ${encoding}`);
          return;
        }
        const type = String(result.contentType || '').split(';')[0].trim().toLowerCase();
        if (type && type !== 'application/json') {
          if (typeof log === 'function') log(`tail refresh skipped: upstream content-type ${type}`);
          return;
        }
        if (containsActiveWorkBlock(result.body)) {
          invalidateSession({ sessionId, path: pathParam });
          return;
        }
        let stat = '';
        if (hasStat) {
          const postStat = readStat(pathParam);
          if (!postStat || postStat !== preStat) {
            invalidateSession({ sessionId, path: pathParam });
            return;
          }
          stat = postStat;
        }
        // 坐标跟着一起存：刷新回来的是这个会话的新内容，ws 层再作废时才算得出命中。
        cache.set(key, result.body, { etag: result.etag || '', stat, sessionId, path: pathParam });
      })
      .catch((err) => {
        // 刷新失败不写缓存：宁可下一次继续用旧快照，也不要存一个半截结果。
        if (typeof log === 'function') log(`tail refresh failed: ${err?.message || err}`);
      })
      .finally(() => {
        endRefreshJob(key, token);
        // 刷新标记无论如何都要清：不清这个 key 就再也起不了新的刷新。
        cache.endRefresh(key);
      });
  }

  /**
   * 命中前的完整流程：判定 → 鉴权 → 回包。server.mjs 走这一个入口。
   *
   * 为什么要多这一步：反代的上游鉴权只在「真的打了上游」时生效，而命中快照根本不打上游，
   * 于是「会话已注销 / Cookie 已过期」的身份照样能拿到十分钟内的历史。`tryServe` 保持同步、
   * 不鉴权（单测直接测它），鉴权放这里，代价由 `authOkFor` 的 TTL 缓存摊掉；
   * 它自己的超时上限是 `authTimeoutMs`（1.5s），不是 checkReadAuth 的 5s。
   *
   * @returns {Promise<boolean>} true = 已经把响应写完；false = 没处理，调用方继续走反代。
   */
  async function serve(req, res) {
    const located = locate(req);
    if (!located) return false;
    if (hasStat && req && typeof req === 'object') {
      baselineStats.set(req, readStat(located.session.path));
    }
    // `_nc` 本来就要走上游，那边的鉴权会替我们管。
    if (bypassed(req)) return false;
    if (!(await authOkFor(req))) return false;
    return tryServe(req, res);
  }

  /**
   * 命中就直接回包。返回 true 表示这个请求已经处理完，调用方不要再转给上游。
   */
  /**
   * 缓存条目的 gzip 结果。
   *
   * 同一份缓存体会被反复命中（手机每几秒拉一次），而 gzipSync 是同步 CPU 活，
   * 打在网关的主事件循环上。按 entry 对象记忆：条目被刷新/作废后旧 entry 自然
   * 不可达，WeakMap 随之释放，不需要手动失效。
   */
  const gzipByEntry = new WeakMap();

  function gzipForEntry(entry, body) {
    const cached = gzipByEntry.get(entry);
    if (cached) return cached;
    const gz = gzipSync(body);
    gzipByEntry.set(entry, gz);
    return gz;
  }

  function tryServe(req, res) {
    const located = locate(req);
    if (!located) return false;
    // 页面点名不要快照：这条请求交给上游，响应照旧会被 capture 存成新快照。
    if (bypassed(req)) return false;

    const currentStat = hasStat ? readStat(located.session.path) : '';
    if (hasStat) {
      if (!currentStat) {
        invalidateSession(located.session);
        return false;
      }
      const peeked = typeof cache.peek === 'function' ? cache.peek(located.key) : null;
      if (peeked && peeked.stat !== currentStat) {
        invalidateSession(located.session);
        return false;
      }
    }

    const hit = cache.get(located.key);
    if (!hit || hit.state === 'miss') {
      // 记下出发时的代次：这条请求进上游之后、回来之前，WS 可能已经把会话标成变了。
      if (req && typeof req === 'object') {
        try {
          req[EPOCH_MARK] = currentEpoch(located.session);
        } catch {
          // 冻结的 req 打不上标就退回到「不拦」的旧行为
        }
      }
      return false;
    }

    const entry = hit.entry || {};
    if (hasStat && entry.stat !== currentStat) {
      invalidateSession(located.session);
      return false;
    }
    const body = Buffer.isBuffer(entry.body) ? entry.body : Buffer.from(String(entry.body ?? ''));
    const compressed = acceptsGzip(req?.headers);
    const payload = compressed ? gzipForEntry(entry, body) : body;
    const headers = {
      'content-type': JSON_TYPE,
      'content-length': String(payload.length),
      // 内容随时可能被后台刷新替换，中间层缓存下来只会发旧数据。
      'cache-control': 'no-store',
      // 排障用：fresh 表示直接命中；stale 表示先给旧的，新的已经在路上。
      'x-gw-tail-cache': hit.state === 'stale' ? 'stale' : 'fresh',
      vary: 'accept-encoding',
    };
    if (compressed) headers['content-encoding'] = 'gzip';

    if (hit.state === 'stale') scheduleRefresh(located.key, req);

    res.writeHead(200, headers);
    res.end(payload);
    return true;
  }

  /**
   * 反代把整段响应收完时调这里。只有「200 + JSON」才配进缓存：
   * 一次 4xx/5xx 或二进制响应被存下来，会把偶发错误变成十分钟的常态。
   */
  function capture(req, res, status, headers, body) {
    const located = locate(req);
    if (!located) return false;
    if (status !== 200) return false;
    // 请求出发后这个会话被作废过：响应描述的是变化之前的内容，写进去会把旧快照
    // 重新变成新鲜的。宁可空着等下一次，也不要用旧内容冒充新数据。
    const marked = req && typeof req === 'object' ? req[EPOCH_MARK] : undefined;
    if (typeof marked === 'number' && marked !== currentEpoch(located.session)) return false;
    // 上游自己压过的体（gzip/br/zstd…）不能存：命中时是当明文、按需自己再压发的，
    // 存压缩字节就会把「无法解码的 JSON」发给手机，而且一直发到条目过期。
    // 网关自己的 gzip 不在这里：http-proxy 传进来的是压缩前的上游头。
    const encoding = String(headers?.['content-encoding'] || '').trim().toLowerCase();
    if (encoding && encoding !== 'identity') return false;
    const type = String(headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') return false;
    if (!body || !body.length) return false;
    if (containsActiveWorkBlock(body)) {
      // 运行态块由上游内存驱动且随时推进，缓存会冻结旧状态，顺手作废先前静止态快照。
      invalidateSession(located.session);
      return false;
    }
    let stat = '';
    if (hasStat) {
      const postStat = readStat(located.session.path);
      const hasPreStat = Boolean(req && typeof req === 'object' && baselineStats.has(req));
      const preStat = hasPreStat ? baselineStats.get(req) : postStat;
      if (hasPreStat) baselineStats.delete(req);
      if (!postStat || preStat !== postStat) {
        invalidateSession(located.session);
        return false;
      }
      stat = postStat;
    }
    const etag = String(headers?.etag || '');
    // 会话坐标一起存进去：这是 ws 层以后唯一能对上号的抓手（详见 tail-cache 的规则 8）。
    return cache.set(located.key, body, { etag, stat, ...located.session });
  }

  /** 本机上游拉一份；失败返回 null，交给调用方忽略。 */
  function defaultRefresh({ sessionId, path: sessionPath, limit, cookie }) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const params = [`sessionId=${encodeURIComponent(sessionId)}`, `limit=${encodeURIComponent(limit)}`];
      // path 跟着带：上游靠它定位 transcript，丢了就可能拿到另一个文件的内容。
      if (sessionPath) params.push(`path=${encodeURIComponent(sessionPath)}`);
      const query = `?${params.join('&')}`;
      const headers = {
        host: `${UPSTREAM.host}:${UPSTREAM.port}`,
        accept: 'application/json',
        // 存的是明文 JSON：压缩体存下来还得再解一遍，不如直接要原始字节。
        'accept-encoding': 'identity',
        connection: 'close',
      };
      if (isLocalAuthEnabled()) {
        const owner = resolveLocalUpstreamBearer();
        if (!owner?.ok || !owner.token) {
          done(null);
          return;
        }
        headers.authorization = `Bearer ${owner.token}`;
      } else if (cookie) {
        headers.cookie = cookie;
      }
      const req = http.request(
        {
          host: UPSTREAM.host,
          port: UPSTREAM.port,
          method: 'GET',
          path: `/api/sessions/messages${query}`,
          headers,
          timeout: REFRESH_TIMEOUT_MS,
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode || 0;
          const chunks = [];
          let total = 0;
          upstreamRes.on('data', (chunk) => {
            total += chunk.length;
            if (total > REFRESH_MAX_BYTES) {
              upstreamRes.destroy();
              done(null);
              return;
            }
            chunks.push(chunk);
          });
          upstreamRes.on('end', () => {
            if (!upstreamRes.complete) {
              done(null);
              return;
            }
            done({
              status,
              body: Buffer.concat(chunks),
              etag: upstreamRes.headers?.etag || '',
              contentType: upstreamRes.headers?.['content-type'] || '',
              contentEncoding: upstreamRes.headers?.['content-encoding'] || '',
            });
          });
          upstreamRes.on('error', () => done(null));
        },
      );
      req.on('timeout', () => {
        req.destroy();
        done(null);
      });
      req.on('error', () => done(null));
      req.end();
    });
  }

  return { keyFor, serve, tryServe, capture, invalidateSession };
}
