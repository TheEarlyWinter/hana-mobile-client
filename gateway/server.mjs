/**
 * Hana Mobile Gateway
 * -------------------
 * 极薄的同源网关：托管我们自己的移动端前端，并把 /api 与 WebSocket 原样转发给
 * 本机正在运行的 hana-server。
 *
 * 为什么要它：hana-server 的登录 cookie 是 HttpOnly + SameSite=Strict，
 * 任何跨源客户端（Capacitor 默认的 https://localhost、局域网另一台机器）
 * 都拿不到它。让页面由本网关同源提供，cookie 就自然成立。
 *
 * 零依赖，只用 node 内置模块。
 * 环境变量、TLS 与绑定策略见 config.mjs；卡片托管、WS 与 HTTP 反代各自成模块。
 */

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { ensureWebBundle } from './web-build.mjs';
import {
  isAllowedMobileApiRoute,
  isAllowedOrigin,
  isCreateSessionPath,
  isEncodedAliasOfProtectedPath,
  isLoopbackHost,
  isOwnerSessionCreatePath,
  isWebAuthPath,
  isWriteMethod,
  OWNER_SESSION_CREATE_PATH,
} from './security-policy.mjs';
import { createLocalAuth } from './local-auth.mjs';
import { isEligibleOwnerPrincipal, isOwnerPrincipalCandidate, loadLocalOwner } from './local-owner.mjs';
import {
  checkReadAuth,
  configureLocalAuth,
  denyRead,
  isLocalAuthEnabled,
  resolveLocalUpstreamBearer,
  upstreamHeaders,
} from './upstream-access.mjs';
import { createAvatarPack, isAvatarPackPath, upstreamPathForAvatarId } from './avatar-pack.mjs';
import { createAvatarCache } from './avatar-cache.mjs';
import { createSessionDigest, SESSION_DIGEST_PATH } from './session-digest.mjs';
import { createTurnState, TURN_STATE_PATH } from './turn-state.mjs';
import { createFileUpload, FILE_UPLOAD_PATH } from './file-upload.mjs';
import { CARD_RUNTIME_PATH, denyCardRuntime, revokeCardTokens, serveCard, serveSharedCardRuntime } from './card-host.mjs';
import { revokeCardPackageTokens, serveCardPackage } from './card-package-host.mjs';
import { serveFeedCard } from './feed-card-host.mjs';
import { serveSessionFile } from './session-files.mjs';
import { serveStatic } from './static-files.mjs';
import { createWebsocketProxy } from './websocket-proxy.mjs';
import { createHttpProxy } from './http-proxy.mjs';
import { createTailCache } from './tail-cache.mjs';
import { createTailServe } from './tail-serve.mjs';
import { createDeskActivityProxy } from './desk-activity-proxy.mjs';
import { createWorkspaceSearch } from './workspace-search.mjs';
import { createSessionStat } from './file-utils.mjs';
import { createLogger } from './logger.mjs';
import {
  ALLOWED_ORIGINS,
  AUTH_FILE,
  AUTH_MODE,
  EXTERNAL_HTTPS,
  EXTERNAL_SCHEME,
  GATEWAY_SCHEME,
  HANA_HOME,
  LISTEN,
  LOG_DIR,
  LOG_ENABLED,
  LOG_KEEP_FILES,
  LOG_MAX_BYTES,
  LOG_WS,
  LOG_WS_BODY,
  SESSION_FILE,
  SESSION_TTL_MS,
  TLS_OPTIONS,
  UPSTREAM,
  WEB_ROOT,
  startupError,
} from './config.mjs';

/** 会话过期扫描器的停止函数；shutdown 时先停它。 */
let stopExpirySweeper = null;

const localAuth = (() => {
  if (AUTH_MODE !== 'local') {
    configureLocalAuth(null);
    return null;
  }
  try {
    const auth = createLocalAuth({
      authFile: AUTH_FILE,
      sessionFile: SESSION_FILE,
      sessionTtlMs: SESSION_TTL_MS,
      secureCookie: EXTERNAL_SCHEME === 'https',
      getOwnerInfo: () =>
        loadLocalOwner({
          hanaHome: HANA_HOME,
          upstreamHost: UPSTREAM.host,
          upstreamPort: UPSTREAM.port,
        }),
      onLogout: () => {
    revokeCardTokens();
    // 卡片包令牌与 /gw/card 的令牌同一生命周期：登出即全部失效
    revokeCardPackageTokens();
  },
    });
    configureLocalAuth(auth);
    // 会话自然过期时也要主动回收：prune 只在 authenticateRequest 里跑到，用户关掉页面
    // 之后就没有新请求；而已建立的 WebSocket 不会重新鉴权，会一直活到对端自己断开。
    // 扫描器把「过期→撤销→回收连接」这条链补上。
    try {
      stopExpirySweeper = auth.startExpirySweeper?.() || null;
    } catch {
      // 起不了扫描器不影响鉴权本身（只是退回改动前的惰性回收）
    }
    return auth;
  } catch (err) {
    startupError(`failed to initialize local auth: ${err?.message || err}`);
    return null;
  }
})();

/** 关闭窗口：SIGINT/SIGTERM 之后最多等这么久，到点强制断开所有连接退出。 */
const SHUTDOWN_TIMEOUT_MS = 2_500;

/** 结构化日志：gateway/logs/*.jsonl，单文件 5MB 滚一段、只留 5 份；HANA_GATEWAY_LOG=off 时整体关闭。 */
const logger = LOG_ENABLED
  ? createLogger({ dir: LOG_DIR, maxBytes: LOG_MAX_BYTES, keepFiles: LOG_KEEP_FILES })
  : null;

/**
 * WS 帧日志（HANA_GW_LOG_WS=1）单独一条流（`ws-frames-*.jsonl`）：帧量比请求量大几个数量级，
 * 混进主日志会把请求记录挤出保留窗口。轮转参数与主日志共用一套。
 */
const wsFrameLogger =
  LOG_ENABLED && LOG_WS
    ? createLogger({
        dir: LOG_DIR,
        prefix: 'ws-frames',
        maxBytes: LOG_MAX_BYTES,
        keepFiles: LOG_KEEP_FILES,
      })
    : null;

/** req.url 带着 query，路由判断只看 pathname —— `/api?x=1`、`/api?` 也得走反代。 */
function pathnameOf(rawUrl) {
  // 非 origin-form（绝对形式等）原样返回，维持旧行为，不额外放行
  if (!rawUrl.startsWith('/')) return rawUrl;
  try {
    return new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    return rawUrl.split('?')[0];
  }
}

function isApiPath(rawUrl) {
  const pathname = pathnameOf(rawUrl);
  return pathname === '/api' || pathname.startsWith('/api/') || pathname.startsWith('/mobile/api/');
}

/** 写请求/WS 的源校验：只认同源或显式 allowlist，不读 X-Forwarded-Proto。 */
function isAllowedGatewayOrigin(req) {
  return isAllowedOrigin({
    origin: req.headers.origin,
    host: req.headers.host,
    scheme: GATEWAY_SCHEME,
    allowedOrigins: ALLOWED_ORIGINS,
  });
}

function denyOrigin(res) {
  res.writeHead(403, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(JSON.stringify({ error: 'origin_not_allowed' }));
}

/**
 * 编码别名的安全拒绝：上游会把 `/api/workspace/con%74ent` 当成同一条路由，
 * 而网关按字面路径判「是否强制下载」。所以宁可直接拒绝，也不转发过去。
 */
function denyEncodedPath(res) {
  res.writeHead(400, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(JSON.stringify({ error: 'encoded_path_not_allowed' }));
}

function denyApiRoute(res) {
  res.writeHead(403, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify({ error: 'api_route_not_allowed' }));
}

/* HTTP 反向代理（含强制下载、hop-by-hop 清理）已拆到 http-proxy.mjs。 */

/**
 * 会话尾部快照：手机打开长会话时上游要 3 秒多才拼出 50 条，网关先把上一份直接发出去。
 * 关掉的方式只有一个环境变量，方便排障时确认「是不是缓存在捣鬼」。
 */
const tailCacheEnabled = process.env.HANA_GW_TAIL_CACHE !== 'off';
/** 两个窗口可调：排障时把 fresh 调成 0 就能验证「每次都走上游」是不是就正常了。 */
function envMs(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}
const tailCache = tailCacheEnabled
  ? createTailCache({
    freshMs: envMs('HANA_GW_TAIL_FRESH_MS', undefined),
    maxStaleMs: envMs('HANA_GW_TAIL_STALE_MS', undefined),
  })
  : null;
const tailServe = tailCache
  ? createTailServe({
    cache: tailCache,
    // 命中快照时不会打上游，反代那道鉴权也就不会发生：命中前自己问一次登录态。
    checkAuth: checkReadAuth,
    // 桌面端直接追加 .jsonl 时不经过移动网关，用 stat 兜底识别磁盘前进。
    statSession: createSessionStat({ rootDir: HANA_HOME }),
    log: (line) => {
      if (typeof logger?.log === 'function') logger.log({ level: 'warn', msg: line });
      else console.warn(line);
    },
  })
  : null;

const { proxyHttp } = createHttpProxy({
  isApiPath,
  // 只给「会话尾部」这一条留响应体；别的路径连回调都不进。
  shouldCollectBody: tailServe
    ? (req, status, headers) => {
      if (status !== 200) return false;
      const type = String(headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
      return type === 'application/json' && tailServe.keyFor(req) !== null;
    }
    : null,
  onResponseBody: tailServe
    ? (req, res, status, headers, body) => {
      if (!body) return;
      tailServe.capture(req, res, status, headers, body);
    }
    : null,
});

/* ------------------------------------------------------------------ */
/* 头像缩放缓存：原图 1.4~2.3MB 的 PNG → 几十 KB 的 WebP               */
/* ------------------------------------------------------------------ */

const AVATAR_UPSTREAM_TIMEOUT_MS = 15_000;
/** 原图单张上限：实测最大 2.4MB，给 8MB 余量。超了就不处理，交回普通反代流式转发。 */
const AVATAR_UPSTREAM_MAX_BYTES = 8 * 1024 * 1024;

/**
 * 回环取一张头像原图，供 avatar-cache 缩放。
 *
 * 与普通反代保持同一套约定，避免出现「第二套上游客户端」：
 *   - 同一个上游基址（UPSTREAM）与同一个 Host 覆盖（upstreamHeaders）；
 *   - 同一套凭据：转发调用方的 Cookie（sanitizeUpstreamHeaders 会剥掉 Authorization 等，Cookie 保留）；
 *   - 同一个上游路由：`upstreamPathForAvatarId` 与 avatar-pack 共用一份拼法。
 * 条件请求头一律不带：上游若回 304，这里就拿不到图了。
 *
 * 永远 resolve，不 reject：任何失败都只是「不处理」，由调用方退回原代理。
 */
function fetchUpstreamAvatar({ id, cookie, userAgent }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const localAuthMode = isLocalAuthEnabled();
    let bearerToken = null;
    if (localAuthMode) {
      const owner = resolveLocalUpstreamBearer();
      if (!owner?.ok || !owner.token) {
        finish({ ok: false, reason: 'owner_unavailable' });
        return;
      }
      bearerToken = owner.token;
    }

    const headers = upstreamHeaders(
      {
        cookie,
        accept: 'image/*',
        connection: 'close',
        ...(userAgent ? { 'user-agent': userAgent } : {}),
      },
      localAuthMode ? { bearerToken, stripCookie: true, stripOrigin: true } : undefined,
    );

    let avatarReq;
    try {
      avatarReq = http.request(
        {
          host: UPSTREAM.host,
          port: UPSTREAM.port,
          method: 'GET',
          path: upstreamPathForAvatarId(id),
          headers,
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode || 0;
          if (status !== 200) {
            upstreamRes.resume();
            finish({ ok: false, status });
            return;
          }

          const chunks = [];
          let size = 0;
          let tooLarge = false;
          upstreamRes.on('data', (chunk) => {
            if (tooLarge) return;
            size += chunk.length;
            if (size > AVATAR_UPSTREAM_MAX_BYTES) {
              tooLarge = true;
              chunks.length = 0;
              upstreamRes.destroy();
              finish({ ok: false, reason: 'too_large' });
              return;
            }
            chunks.push(chunk);
          });
          upstreamRes.on('end', () => {
            if (!tooLarge) finish({ ok: true, bytes: Buffer.concat(chunks) });
          });
          upstreamRes.on('error', () => finish({ ok: false, reason: 'read_failed' }));
          // 上游没读完就断开不会有 'end'：不接住 'close' 这个 promise 会永远挂着。
          upstreamRes.on('close', () => {
            if (!upstreamRes.complete) finish({ ok: false, reason: 'read_failed' });
          });
        },
      );
    } catch {
      finish({ ok: false, reason: 'request_failed' });
      return;
    }

    avatarReq.setTimeout(AVATAR_UPSTREAM_TIMEOUT_MS, () => {
      avatarReq.destroy(new Error(`avatar upstream idle > ${AVATAR_UPSTREAM_TIMEOUT_MS}ms`));
    });
    avatarReq.on('error', () => finish({ ok: false, reason: 'request_failed' }));
    avatarReq.end();
  });
}

/* 头像缩放缓存：命中磁盘就直接回 WebP，未命中才回源本机原图（回环，不占隧道带宽）。
 * 任何异常都返回 false 交回普通反代 —— 缩放是优化，不能让头像功能挂掉。 */
const avatarCache = createAvatarCache({
  fetchUpstream: (id, ctx) => fetchUpstreamAvatar({ id, ...ctx }),
  log: (line) => {
    if (typeof logger?.log === 'function') logger.log({ level: 'warn', msg: line });
    else console.warn(line);
  },
});

/* 头像聚合：网关自己的端点（自己验身份），不是反代。
 * 取图优先走上面那份缩放缓存的产物：聚合端点是直连上游的，只有 1.4~2.3MB 的原图，
 * 对它 128KB 的单张上限恒超限，等于这个功能一直空转。scaledAvatar 是进程内调用
 * （不重复鉴权、不重复回源，缓存命中时零上游请求），拿不到才退回 pack 自己的直连。 */
const avatarPack = createAvatarPack({
  scaledAvatar: (id, ctx) => avatarCache.scaledAvatar(id, ctx),
});

/* 会话摘要：同样是网关自己的端点，手机回前台时问一句「谁跑完了」。 */
const sessionDigest = createSessionDigest();

/* 回合状态：手机壳在 WebView 被冻结时靠它判断「这一轮到底完了没有」。
 * 状态由 WS 帧喂进来（见下面 createWebsocketProxy 的 onSessionFrame），这里只管造一份。 */
const turnState = createTurnState();

/* 大文件二进制中转上传：绕开 /api/upload-blob 的 9 MiB base64 限制，上限 50 MiB。 */
const fileUpload = createFileUpload({
  upstreamHost: UPSTREAM.host,
  upstreamPort: UPSTREAM.port,
  hanaHome: HANA_HOME,
});

/**
 * 网关自有端点（/gw/*）的路径匹配：URL 解不开就当不匹配，
 * 不把异常抛进请求主流程。HTTP 与 WS 是两条链，这个只看 pathname。
 */
function matchesPath(rawUrl, path) {
  try {
    return new URL(rawUrl, 'http://localhost').pathname === path;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 本机 owner 代办：仅精确 POST /api/sessions/new                        */
/* ------------------------------------------------------------------ */

const OWNER_BODY_MAX_BYTES = 8 * 1024;
const OWNER_RESPONSE_MAX_BYTES = 64 * 1024;
const OWNER_REQUEST_TIMEOUT_MS = 30_000;
const OWNER_AGENT_ID_MAX_LENGTH = 256;
const OWNER_AGENT_NAME_MAX_LENGTH = 256;

function ownerHostHeader(host, port) {
  const raw = String(host || '').trim();
  const formatted = raw.includes(':') && !raw.startsWith('[') ? `[${raw}]` : raw;
  return `${formatted}:${port}`;
}

function normalizeOwnerHost(host) {
  const raw = String(host || '').trim();
  return raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
}

function isJsonContentType(value) {
  return String(value || '').split(';')[0].trim().toLowerCase() === 'application/json';
}

/**
 * owner 新建会话的请求体白名单。
 *
 * 手机端只需要两个动作：建 Chat、建 Code。宿主 bundle 里：
 *   - `Bnt(body)` 只认 `body.namespace` 的 home / code，其它值 400；
 *   - Code 会话必须自带目录（`Fnt` 在 `workspaceSelection.cwd` 为空时抛
 *     code_repository_required，宿主不会替客户端猜一个目录）。
 * 所以白名单只允许 agentId / namespace / cwd 三个键，其余一律拒绝——
 * 仍然不让手机端把任意字段（例如服务端管理的 codeWorktree）塞进创建请求。
 */
const OWNER_ALLOWED_KEYS = new Set(['agentId', 'namespace', 'cwd', 'thinkingLevel', 'memoryEnabled']);
const OWNER_NAMESPACES = new Set(['home', 'code']);
const OWNER_CWD_MAX_LENGTH = 4096;
/** 思考档位只校验形状：真实可选值随模型/Agent 变（实测 /api/session-thinking-level 给的是 off/medium/high/max），
 *  写死在网关就会在宿主扩档时误拦，语义交给宿主判定。 */
const OWNER_THINKING_LEVEL_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** 只接受 JSON object；成功时只提取白名单内的字段，值全部重新校验。 */
function parseOwnerBody(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // JSON 错误信息可能带正文片段，不读取、不记录。
    return { ok: false, status: 400, error: 'invalid_request' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'invalid_request' };
  }

  const keys = Object.keys(parsed);
  if (keys.length === 0) return { ok: true, body: {} };
  for (const key of keys) {
    if (!OWNER_ALLOWED_KEYS.has(key)) return { ok: false, status: 400, error: 'invalid_request' };
  }

  const body = {};

  if ('agentId' in parsed) {
    const { agentId } = parsed;
    if (typeof agentId !== 'string') return { ok: false, status: 400, error: 'invalid_request' };
    const trimmed = agentId.trim();
    if (!trimmed || trimmed.length > OWNER_AGENT_ID_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      return { ok: false, status: 400, error: 'invalid_request' };
    }
    body.agentId = trimmed;
  }

  if ('namespace' in parsed) {
    const { namespace } = parsed;
    if (typeof namespace !== 'string' || !OWNER_NAMESPACES.has(namespace)) {
      return { ok: false, status: 400, error: 'invalid_request' };
    }
    body.namespace = namespace;
  }

  if ('thinkingLevel' in parsed) {
    const { thinkingLevel } = parsed;
    if (typeof thinkingLevel !== 'string' || !OWNER_THINKING_LEVEL_RE.test(thinkingLevel)) {
      return { ok: false, status: 400, error: 'invalid_request' };
    }
    body.thinkingLevel = thinkingLevel;
  }

  if ('memoryEnabled' in parsed) {
    const { memoryEnabled } = parsed;
    if (typeof memoryEnabled !== 'boolean') {
      return { ok: false, status: 400, error: 'invalid_request' };
    }
    body.memoryEnabled = memoryEnabled;
  }

  if ('cwd' in parsed) {
    const { cwd } = parsed;
    // 目录只对 Code 有意义；跟其它字段混用一律拒。
    if (body.namespace !== 'code') return { ok: false, status: 400, error: 'invalid_request' };
    if (typeof cwd !== 'string') return { ok: false, status: 400, error: 'code_repository_required' };
    const trimmed = cwd.trim();
    if (
      !trimmed ||
      trimmed.length > OWNER_CWD_MAX_LENGTH ||
      /[\u0000-\u001f\u007f]/.test(trimmed) ||
      !path.isAbsolute(trimmed)
    ) {
      return { ok: false, status: 400, error: 'code_repository_required' };
    }
    // 网关和宿主在同一台机器上，先替宿主看一眼：目录不存在就不把注定 400 的请求转过去。
    try {
      if (!fs.statSync(trimmed).isDirectory()) {
        return { ok: false, status: 400, error: 'code_repository_required' };
      }
    } catch {
      return { ok: false, status: 400, error: 'code_repository_required' };
    }
    body.cwd = trimmed;
  }

  // Code 会话必须带目录：宿主会拒绝，这里提前把同一个错误码回给前端。
  if (body.namespace === 'code' && !body.cwd) {
    return { ok: false, status: 400, error: 'code_repository_required' };
  }

  return { ok: true, body };
}

function readOwnerBody(req) {
  return new Promise((resolve) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];

    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > OWNER_BODY_MAX_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        resolve({ ok: false, status: 413, error: 'request_too_large' });
        return;
      }
      resolve(parseOwnerBody(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', () => {
      resolve({ ok: false, status: 400, error: 'invalid_request' });
    });
  });
}

function sendOwnerJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function sendOwnerError(res, status, error) {
  sendOwnerJson(res, status, { error });
}

/**
 * 用本机 server-info 的 loopback token 请求上游；不带客户端 Cookie、不跟随 3xx、
 * 不读取/记录上游错误正文，也不把上游 Set-Cookie 透传给手机。
 */
function requestOwnerSession({ token, port, body }) {
  const payload = Buffer.from(JSON.stringify(body));
  const ownerHost = normalizeOwnerHost(UPSTREAM.host);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const ownerReq = http.request(
      {
        host: ownerHost,
        port,
        method: 'POST',
        path: OWNER_SESSION_CREATE_PATH,
        headers: {
          host: ownerHostHeader(ownerHost, port),
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': payload.length,
          accept: 'application/json',
          connection: 'close',
        },
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 502;
        if (status < 200 || status >= 300) {
          // 不读取错误正文；保留 4xx 的业务语义，3xx/5xx 统一安全失败。
          // 401 是 owner token 失效，不是手机 Cookie 失效，不能回给客户端当登录过期。
          upstreamRes.resume();
          const safeStatus = status >= 400 && status < 500 && status !== 401 ? status : 502;
          finish({ ok: false, status: safeStatus });
          return;
        }

        let size = 0;
        let tooLarge = false;
        const chunks = [];
        upstreamRes.on('data', (chunk) => {
          if (tooLarge) return;
          size += chunk.length;
          if (size > OWNER_RESPONSE_MAX_BYTES) {
            tooLarge = true;
            chunks.length = 0;
            finish({ ok: false, status: 502 });
            upstreamRes.destroy();
            return;
          }
          chunks.push(chunk);
        });
        upstreamRes.on('end', () => {
          if (tooLarge) return;
          let parsed;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            finish({ ok: false, status: 502 });
            return;
          }
          const sessionPath = parsed?.path;
          const sessionId = parsed?.sessionId;
          const agentId = parsed?.agentId;
          const agentName = parsed?.agentName;
          if (
            typeof sessionPath !== 'string' || !sessionPath || sessionPath.length > 4096 ||
            typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 ||
            typeof agentId !== 'string' || !agentId || agentId.length > OWNER_AGENT_ID_MAX_LENGTH
          ) {
            finish({ ok: false, status: 502 });
            return;
          }
          const session = { path: sessionPath, sessionId, agentId };
          // agentName 是可选展示提示：缺失/空/坏类型/超长时省略，
          // 不能因为缺少它就否定已经创建成功的会话。
          if (
            typeof agentName === 'string' &&
            agentName.trim() &&
            agentName.length <= OWNER_AGENT_NAME_MAX_LENGTH
          ) {
            session.agentName = agentName.trim();
          }
          finish({ ok: true, session });
        });
        upstreamRes.on('error', () => finish({ ok: false, status: 502 }));
      },
    );

    ownerReq.setTimeout(OWNER_REQUEST_TIMEOUT_MS, () => {
      ownerReq.destroy(new Error('owner request timeout'));
    });
    ownerReq.on('error', () => finish({ ok: false, status: 502 }));
    ownerReq.end(payload);
  });
}

/**
 * 新建会话是唯一在路由里先 await 鉴权的请求：客户端可能在这段窗口里离开。
 * 在 await 之前盯住响应关闭（与 http-proxy 的断连判定同源），用它取消鉴权；
 * 真正发创建请求之前再复查一次——宿主已经接受的创建撤不回来，所以不能替
 * 已经离开的客户端下单。监听在结束时显式解除，不轮询。
 */
function watchCreateClient(res) {
  const controller = new AbortController();
  let closedEarly = false;
  const onClose = () => {
    if (res.writableFinished) return;
    closedEarly = true;
    controller.abort();
  };
  res.on('close', onClose);
  return {
    signal: controller.signal,
    clientGone: () => closedEarly || res.destroyed,
    dispose: () => res.off('close', onClose),
  };
}

/**
 * 返回 true 表示本函数已经写响应；false 表示不满足代办条件，交回普通 Cookie 反代。
 * 认证已由调用方完成；这里只读取本机 owner 配置，绝不把 Cookie 发进 owner 请求。
 */
async function maybeProxyOwnerSession(req, res, principal, createClient = null) {
  // 客户端已经走了：连 owner 配置都不必读，更不能发创建。
  if (createClient?.clientGone()) {
    req.resume();
    return true;
  }
  if (!isOwnerPrincipalCandidate(principal)) return false;

  const owner = loadLocalOwner({
    hanaHome: HANA_HOME,
    upstreamHost: UPSTREAM.host,
    upstreamPort: UPSTREAM.port,
  });
  if (!owner.ok) {
    req.resume();
    sendOwnerError(res, 503, 'owner_unavailable');
    return true;
  }
  if (!isEligibleOwnerPrincipal(principal, owner.info)) return false;

  if (!isJsonContentType(req.headers['content-type'])) {
    req.resume();
    sendOwnerError(res, 415, 'invalid_request');
    return true;
  }

  const parsed = await readOwnerBody(req);
  if (!parsed.ok) {
    sendOwnerError(res, parsed.status, parsed.error);
    return true;
  }

  // 正文读完再确认一次：客户端可能在这段时间断开。创建一旦发出就不可撤销，
  // 所以只取消“尚未发出的副作用”，不声称能撤销宿主已接受的创建。
  if (createClient?.clientGone()) return true;

  const result = await requestOwnerSession({
    token: owner.token,
    port: owner.info.port,
    body: parsed.body,
  });
  if (!result.ok) {
    sendOwnerError(res, result.status, 'owner_session_create_failed');
    return true;
  }

  sendOwnerJson(res, 200, result.session);
  return true;
}

/* WebSocket、卡片托管、会话文件与静态托管已拆到各自模块，这里只管路由与启动。 */

const maybeProxyDeskActivity = createDeskActivityProxy({
  hanaHome: HANA_HOME,
  upstreamHost: UPSTREAM.host,
  upstreamPort: UPSTREAM.port,
});

const workspaceSearch =
  localAuth && isLoopbackHost(UPSTREAM.host)
    ? createWorkspaceSearch({
        hanaHome: HANA_HOME,
        upstreamHost: UPSTREAM.host,
        upstreamPort: UPSTREAM.port,
      })
    : null;

const { proxyUpgrade } = createWebsocketProxy({
  isAllowedGatewayOrigin,
  log: logger ? (entry) => logger.log(entry) : null,
  frameLog: wsFrameLogger ? (entry) => wsFrameLogger.log(entry) : null,
  // 尾部快照失效：ws 帧里一出现「这个会话有新轮次」（含助手回复已落库的那个终态帧），
  // 就把它的快照作废。不作废的话，用户从列表再点开同一会话（open 不带 `_nc`）会拿到
  // 最多十分钟前的首屏——“少一条回复”，要再开一次才对齐。
  // 帧里只有会话坐标（sessionId / sessionPath），作废就靠 tail-cache 存在 entry 里的那份。
  onSessionActivity: tailServe ? (session) => { tailServe.invalidateSession(session); } : null,
  // 回合状态：帧里的「起 / 止」各记一笔，壳查 /gw/turn-state 时读它。
  // 类型语义（哪种帧算起、算止）全在 turn-state 里，代理只负责把帧边界算对。
  onSessionFrame: (frame) => { turnState.note(frame); },
  // 会话撤销（登出 / 过期 / 密码或角色变更 / 条目淘汰）：把该会话名下已经建立的 /ws 与
  // /ws/call 一并收掉。只靠客户端自己关不够：那要求用户还在这个页面上。
  onSessionRevoked: localAuth ? (fn) => localAuth.onSessionRevoked(fn) : null,
});

async function handleRequest(req, res) {
  const url = req.url || '';

  // 访问日志已经并入结构化日志（kind=http，带 method/path/status/ms/ip）：
  // 不再每个请求往 stdout 打一行 —— 那行会被 supervise.cmd 重定向到 %TEMP%\hana-gateway.log，
  // 那个文件没有轮转，一个跑得久的网关能把它堆到几万行。

  // 受保护精确路径的百分号编码别名一律拒绝（否则上游会按同一条路由处理，绕开网关附加的约束）
  if (isEncodedAliasOfProtectedPath(url)) {
    req.resume();
    denyEncodedPath(res);
    return;
  }

  // 所有写请求（登录、上传、卡片工具、新建会话……）先过同源 Origin 校验。
  if (isWriteMethod(req.method) && !isAllowedGatewayOrigin(req)) {
    req.resume();
    denyOrigin(res);
    return;
  }

  // 本地认证模式下由网关直接接管 /api/web-auth/{session,login,logout}。
  if (localAuth && isWebAuthPath(url)) {
    await localAuth.handleRequest(req, res);
    return;
  }

  // 新建会话先确认 Cookie 会话；只有本机密码账户 + studio.owner 的精确
  // POST /api/sessions/new 才会走单独的 owner 代办分支，其余仍用客户端 Cookie。
  // 鉴权期间盯住连接：客户端一走就取消鉴权，避免后台白等上游。
  let createSessionAuth = null;
  let createClient = null;
  if (isWriteMethod(req.method) && isCreateSessionPath(url)) {
    createClient = watchCreateClient(res);
    const auth = await checkReadAuth(req, { signal: createClient.signal });
    if (createClient.clientGone()) {
      createClient.dispose();
      return;
    }
    if (!auth.ok) {
      createClient.dispose();
      req.resume();
      denyRead(res, auth);
      return;
    }
    createSessionAuth = auth;
  }

  if (url.startsWith('/shared/')) {
    let pathname;
    try {
      pathname = new URL(url, 'http://localhost').pathname;
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('bad url');
      return;
    }
    if (pathname === CARD_RUNTIME_PATH) {
      serveSharedCardRuntime(req, res).catch((err) => {
        res.gatewayError = err;
        if (!res.headersSent) denyCardRuntime(res);
        else res.destroy(err);
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404');
    return;
  }

  if (url.startsWith('/gw/card-pkg/')) {
    const pathname = new URL(url, 'http://localhost').pathname;
    serveCardPackage(req, res, pathname).catch((err) => {
      res.gatewayError = err;
      if (res.headersSent) {
        res.destroy(err);
        return;
      }
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('card package error');
    });
    return;
  }
  if (url.startsWith('/gw/card/')) {
    const pathname = new URL(url, 'http://localhost').pathname;
    serveCard(req, res, pathname).catch((err) => {
      res.gatewayError = err;
      // 头已经发出去（卡片正文/帧正在流式写）：再 end 一段错误文本等于把正文拼坏，只能断开。
      // 两种情况都不把 err.message 放进响应体——它是宿主绝对路径，跟 /shared/ 保持同一套约定。
      if (res.headersSent) {
        res.destroy(err);
        return;
      }
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('card error');
    });
    return;
  }
  if (url.startsWith('/gw/feed/')) {
    const pathname = new URL(url, 'http://localhost').pathname;
    serveFeedCard(req, res, pathname).catch((err) => {
      res.gatewayError = err;
      if (res.headersSent) {
        res.destroy(err);
        return;
      }
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('feed card error');
    });
    return;
  }
  if (url.startsWith('/gw/file/')) {
    const pathname = new URL(url, 'http://localhost').pathname;
    serveSessionFile(req, res, pathname).catch((err) => {
      res.gatewayError = err;
      if (res.headersSent) {
        res.destroy(err);
        return;
      }
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('file error');
    });
    return;
  }
  // 头像聚合：一次请求取回 N 个头像，省掉 N-1 次隧道往返。
  // 必须放在 isApiPath 之前：否则会被整体反代给上游（上游没有这个路由）。
  if (isAvatarPackPath(url)) {
    await avatarPack.handle(req, res);
    return;
  }
  // 会话摘要：手机回前台时问一句「离开期间哪些会话跑完了」。
  // 与头像聚合一样必须放在 isApiPath 之前，否则会被整体反代给上游（宿主没有这个路由）。
  if (req.method === 'GET' && matchesPath(url, SESSION_DIGEST_PATH)) {
    await sessionDigest.handle(req, res);
    return;
  }
  // 回合状态：手机壳每几秒问一句「这个会话还在跑吗」，WebView 被冻结时通知靠它发出来。
  // 与上面两条一样必须排在 isApiPath 之前，否则会被整体反代给上游（宿主没有这个路由）。
  if (req.method === 'GET' && matchesPath(url, TURN_STATE_PATH)) {
    await turnState.handle(req, res);
    return;
  }
  // 大文件二进制中转：排在 isApiPath 之前，直接流式写盘再由本机 /api/upload 登记成会话文件。
  if (matchesPath(url, FILE_UPLOAD_PATH)) {
    await fileUpload.handle(req, res);
    return;
  }
  // 头像缩放：把 1024×1024 的原图（1.4~2.3MB）缩成 WebP（几十 KB）再发。
  // 必须排在 isApiPath 之前：否则会被整体反代给上游（原图直接流出去，白缩一遍）。
  // handle 返回 false 表示没处理（未命中路由 / 上游非 200 / 缩放失败），照旧走下面的反代。
  if (avatarCache.match(url)) {
    if (await avatarCache.handle(req, res)) return;
  }
  if (isApiPath(url)) {
    let apiAuth = createSessionAuth;
    if (localAuth) {
      if (!isAllowedMobileApiRoute(req.method, url)) {
        createClient?.dispose();
        req.resume();
        denyApiRoute(res);
        return;
      }
      if (!apiAuth) {
        const auth = await checkReadAuth(req);
        if (!auth.ok) {
          req.resume();
          denyRead(res, auth);
          return;
        }
        apiAuth = auth;
      }
    }
    // 尾部快照先试一把：命中就不打扰上游（这一步不消耗 owner bearer，也不建连接）。
    // 命中前会先确认这个身份仍然登录着（见 tail-serve 的鉴权 TTL 缓存）。
    if (tailServe && (await tailServe.serve(req, res))) return;
    // 后台活动与定时规则只读代理：仅放行 GET /api/desk/activities、:id/session 与 /api/desk/cron。
    if (await maybeProxyDeskActivity(req, res, apiAuth?.principal)) return;
    // 本地有界工作区搜索：避免官方 1.6.2-beta 对海量重目录全树扫描卡死宿主。
    if (workspaceSearch && (await workspaceSearch.handle(req, res))) return;
    // owner bearer 只用于精确的 POST /api/sessions/new；new-detached 和相似路径
    // 仍按原样带客户端 Cookie 反代，绝不共用 isCreateSessionPath 的宽匹配。
    if (req.method === 'POST' && isOwnerSessionCreatePath(url) && apiAuth?.ok) {
      const handled = await maybeProxyOwnerSession(req, res, apiAuth.principal, createClient);
      if (handled) {
        createClient?.dispose();
        return;
      }
    }
    // 普通代理创建前再确认客户端仍存活：鉴权过后它可能已经断开。
    if (createClient?.clientGone()) {
      createClient.dispose();
      return;
    }
    createClient?.dispose();
    proxyHttp(req, res);
    return;
  }
  serveStatic(req, res).catch((err) => {
    res.gatewayError = err;
    if (res.headersSent) {
      res.destroy(err);
      return;
    }
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('gateway error');
  });
}

function requestHandler(req, res) {
  const startedAt = process.hrtime.bigint();
  // 诊断用：反代层在收到上游响应末尾时把时间戳挂到 res 上，这里换算成 upstreamMs。
  // 有了它才能分清一次慢请求是「上游组装慢」还是「把大响应发给手机慢」。
  res.requestStartedAt = startedAt;
  let recorded = false;

  // 每个请求只记一条：正常结束和客户端中途断开都走这里，status 0 表示没写响应就走了。
  const recordRequest = () => {
    if (recorded || !logger) return;
    recorded = true;
    const status = res.headersSent ? res.statusCode : 0;
    const err = res.gatewayError;
    // 客户端地址（原来是 console 里的 [req] 行带的）：排「手机上打不开」时要分清这条是不是手机打的。
    const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    logger.log({
      level: status >= 500 ? 'error' : status >= 400 || status === 0 ? 'warn' : 'info',
      kind: 'http',
      ip,
      method: req.method,
      path: pathnameOf(req.url || ''),
      status,
      ms: Number(process.hrtime.bigint() - startedAt) / 1e6,
      // 压缩后实际写给客户端的字节数（没经过反代时没有这个字段）。
      bytes: typeof res.clientBytes === 'number' ? res.clientBytes : undefined,
      // 上游那一跳自己的耗时：ms 里剩下的部分就是「发给客户端」的时间。
      upstreamMs: res.upstreamDoneAt ? Number(res.upstreamDoneAt - startedAt) / 1e6 : undefined,
      requestId: req.headers['x-request-id'],
      errorCode: err?.code,
      error: err?.message || (err ? String(err) : undefined),
    });
  };
  res.on('finish', recordRequest);
  res.on('close', recordRequest);

  handleRequest(req, res).catch((err) => {
    // 让请求日志能带上 5xx 的 errorCode / error（能拿到多少记多少）。
    res.gatewayError = err;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('gateway error');
  });
}

let server;
// 页面引用的是构建产物 `/dist/app.js`：启动前先确认它存在且不比源文件旧，
// 否则手机上会静默跑旧代码。只重建一次，失败不拦启动。
await ensureWebBundle({
  webRoot: WEB_ROOT,
  repoRoot: path.resolve(WEB_ROOT, '..'),
  log: (line) => (typeof logger?.log === 'function' ? logger.log({ level: 'info', msg: line }) : console.log(line)),
});

try {
  server = TLS_OPTIONS
    ? https.createServer(TLS_OPTIONS, requestHandler)
    : http.createServer(requestHandler);
} catch (err) {
  startupError(`failed to create server: ${err?.message || err}`);
}

// Node 25 默认 requestTimeout 为 300 秒；公网 100 KB/s 下传 40~50 MiB 需要 7~9 分钟，放宽到 20 分钟。
server.requestTimeout = 20 * 60 * 1000;
server.headersTimeout = 60_000;

server.on('upgrade', proxyUpgrade);
// 监听失败（EADDRINUSE：上一次网关残留、或同时起了两个）时，没有监听者的 'error'
// 事件会直接抛成未捕获异常，带一大段调用栈退出。这里改成和 createServer 同一条启动错误通道。
server.on('error', (err) => {
  startupError(`server error: ${err?.message || err}`);
});

server.listen(LISTEN.port, LISTEN.host, () => {
  fileUpload.pruneStale().catch(() => {});
  const host = LISTEN.host.includes(':') && !LISTEN.host.startsWith('[') ? `[${LISTEN.host}]` : LISTEN.host;
  const shown = LISTEN.host === '0.0.0.0' ? '0.0.0.0 (all interfaces)' : host;
  if (logger) {
    logger.log({
      level: 'info',
      kind: 'lifecycle',
      event: 'start',
      port: LISTEN.port,
      pid: process.pid,
      detail: `listening on ${GATEWAY_SCHEME}://${shown}:${LISTEN.port} mode=${process.env.HANA_GW_MODE || 'direct'} upstream=http://${UPSTREAM.host}:${UPSTREAM.port}`,
    });
    // 启动时清一次过期日志；失败不影响服务（prune 内部已兜底，永不 reject）。
    logger.prune().catch(() => {});
    if (wsFrameLogger) wsFrameLogger.prune().catch(() => {});
    // 正文日志开了就得在日志里留一条：以后看到明文正文，能知道是谁、为什么开的。
    if (LOG_WS_BODY) {
      logger.log({
        level: 'warn',
        kind: 'lifecycle',
        event: 'config',
        detail:
          'HANA_GW_LOG_WS_BODY=1：WS 帧正文会写进 ws-frames 日志，含用户输入与图片等隐私内容；排障完请关掉',
      });
    }
  }
  console.log(`[hana-mobile] gateway listening on ${GATEWAY_SCHEME}://${shown}:${LISTEN.port}`);
  console.log(`[hana-mobile] static root : ${WEB_ROOT}`);
  console.log(`[hana-mobile] upstream    : http://${UPSTREAM.host}:${UPSTREAM.port}`);
  console.log(`[hana-mobile] auth mode   : ${AUTH_MODE}`);
  const wsFrameLabel = LOG_WS
    ? `${path.join(LOG_DIR, 'ws-frames-*.jsonl')}${LOG_WS_BODY ? '（含正文）' : ''}`
    : 'off';
  console.log(`[hana-mobile] ws frames   : ${wsFrameLabel}`);
  if (EXTERNAL_HTTPS) {
    console.log(
      '[hana-mobile] external TLS: HANA_GW_EXTERNAL_HTTPS=1（Set-Cookie 补 Secure，卡片 CSP 用 https 前缀）',
    );
  }
});

/**
 * 关停：先停收新连接，再等 server.close 的回调。
 *
 * 为什么要强制退出的兜底：手机端常态会挂着一条 WS，而 server.close 只等连接自己结束，
 * 升级过的 socket 更没人替它收尾——不兜底的话 Ctrl+C 之后就再也退不出去（第二次 SIGINT
 * 也被同一个监听器吃掉），最后几条日志也冲不掉。超时到点直接断开所有连接再退。
 */
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  // 先停会话过期扫描：它每拍都会遍历会话表并可能触发撤销广播，关停期间没必要再跑。
  try {
    if (typeof stopExpirySweeper === 'function') stopExpirySweeper();
  } catch {
    // 停不下来也不能挡住关停
  }

  // 到点强制收尾。这个计时器覆盖整个关停过程（包括日志落盘），所以正常路径里也不提前清：
  // 2.5 秒内没退出去就是有别的东西卡住了，那时候保命比保日志重要。
  const forceTimer = setTimeout(async () => {
    if (logger) {
      logger.log({
        level: 'warn',
        kind: 'lifecycle',
        event: 'stop',
        detail: `${signal} forced after ${SHUTDOWN_TIMEOUT_MS}ms`,
      });
    }
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    // 日志是异步落盘的：最多再等 500ms，写不出去也照退。
    await Promise.race([
      Promise.all([logger?.flush(), wsFrameLogger?.flush()].filter(Boolean)).catch(() => {}),
      new Promise((resolve) => { setTimeout(resolve, 500); }),
    ]);
    process.exit(0);
  }, SHUTDOWN_TIMEOUT_MS);

  server.close(async () => {
    if (logger) {
      logger.log({ level: 'info', kind: 'lifecycle', event: 'stop', detail: signal });
      await logger.flush();
    }
    if (wsFrameLogger) await wsFrameLogger.flush();
    clearTimeout(forceTimer);
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
// Windows 上 taskkill / 服务停止不走 SIGINT：同一个关停路径都挂上，否则一样退不出去。
process.on('SIGTERM', () => shutdown('SIGTERM'));
