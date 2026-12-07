/**
 * 后台活动与定时规则只读代理（Desk Activity & Cron Read-Only Proxy）。
 *
 * 为什么需要它：
 *   hana-server 上 `GET /api/desk/activities`、`GET /api/desk/activities/:id/session`、
 *   `GET /api/desk/cron` 要求 `automation.read` scope，而手机端登录拿到的 `user_session`
 *   Cookie 只有 `studio.owner` 等网页会话 scope（没有 `automation.read`），直接透传 Cookie
 *   会被上游一律回 `403 insufficient_scope`。
 *
 * 安全边界：
 *   - 只放行精确的只读 GET 路由，其它方法（POST/PUT/DELETE 等）与未知路径立即返回 false，绝不提权；
 *   - 先确认已登录（principal），再核对 isEligibleOwnerPrincipal + 本机 server-info.json 的
 *     serverNodeId / studioId / serverId，非 owner 一律回 403 { error: 'forbidden' }；
 *   - 仅走本机回环地址向 hana-server 发起请求，注入 `Authorization: Bearer <owner.token>`，
 *     剥掉客户端 Cookie / Authorization / X-Hana-* 与转发头；
 *   - 强制 30s 超时、2MB JSON 响应体上限、客户端断开即销毁上游请求、不透传 Set-Cookie，
 *     错误响应绝不泄露 token、文件系统路径或上游错误细节。
 */

import http from 'node:http';
import https from 'node:https';
import { UPSTREAM } from './config.mjs';
import {
  isEligibleOwnerPrincipal,
  isLoopbackAddress,
  isOwnerPrincipalCandidate,
  loadLocalOwner,
  resolveHanaHome,
} from './local-owner.mjs';
import { sanitizeUpstreamHeaders } from './security-policy.mjs';
import { checkReadAuth, denyRead } from './upstream-access.mjs';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const ACTIVITY_ID_RE = /^[a-zA-Z0-9._-]+$/;
const ACTIVITY_ID_MAX_LENGTH = 256;
const SAFE_ERROR_CODE_RE = /^[a-z0-9_.-]{1,64}$/i;

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'cookie',
  // 这个代理要 JSON.parse 上游正文：手机 WebView 的 fetch 必然带
  // accept-encoding（它是 forbidden header，页面没法关），原样转发就会拿到
  // gzip/br 的字节然后按 utf8 解——必然 502。不转发，下面统一改写成 identity。
  'accept-encoding',
]);

function normalizeHost(host) {
  const raw = String(host || '').trim();
  return raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
}

function hostHeader(host, port) {
  const formatted = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formatted}:${port}`;
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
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

function sendJsonError(res, status, error) {
  sendJson(res, status, { error });
}

/**
 * 精确匹配只读路由，拒绝 `..`、反斜杠与编码混淆技巧。
 * 返回 `{ kind, upstreamPath }` 或 `null`。
 */
export function matchDeskActivityRoute(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null;

  const rawPath = rawUrl.split('?')[0].split('#')[0];
  if (
    !rawPath ||
    rawPath.includes('\\') ||
    rawPath.includes('..') ||
    /(?:^|\/)\.\.?(?:\/|$)/.test(rawPath) ||
    /%2[ef]|%5c/i.test(rawPath)
  ) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl, 'http://localhost');
  } catch {
    return null;
  }

  const pathname = parsed.pathname;
  const search = parsed.search || '';

  if (pathname === '/api/desk/activities') {
    return { kind: 'activities', upstreamPath: `/api/desk/activities${search}` };
  }
  if (pathname === '/api/desk/cron') {
    return { kind: 'cron', upstreamPath: `/api/desk/cron${search}` };
  }

  const prefix = '/api/desk/activities/';
  const suffix = '/session';
  if (pathname.startsWith(prefix) && pathname.endsWith(suffix)) {
    const rawId = pathname.slice(prefix.length, -suffix.length);
    if (!rawId || rawId.includes('/')) return null;

    let decodedId;
    try {
      decodedId = decodeURIComponent(rawId);
    } catch {
      return null;
    }

    if (
      !decodedId ||
      decodedId.length > ACTIVITY_ID_MAX_LENGTH ||
      decodedId === '.' ||
      decodedId === '..' ||
      decodedId.includes('..') ||
      decodedId.includes('%') ||
      !ACTIVITY_ID_RE.test(decodedId)
    ) {
      return null;
    }

    return {
      kind: 'activity-session',
      id: decodedId,
      upstreamPath: `${prefix}${encodeURIComponent(decodedId)}${suffix}${search}`,
    };
  }

  return null;
}

function safeUpstreamErrorCode(rawText, fallback) {
  try {
    const parsed = JSON.parse(rawText);
    const code = typeof parsed?.error === 'string' ? parsed.error.trim() : '';
    if (code && SAFE_ERROR_CODE_RE.test(code)) return code;
  } catch {
    // 忽略非 JSON 或异常错误正文
  }
  return fallback;
}

function sanitizeSuccessPayload(parsed) {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.error === 'string') {
    const errText = parsed.error.trim();
    if (!SAFE_ERROR_CODE_RE.test(errText)) {
      return { ...parsed, error: 'activity_session_read_failed' };
    }
  }
  return parsed;
}

function watchClientClose(res) {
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
 * 构造只读后台活动 / Cron 代理。
 *
 * @param {object} [options]
 * @param {string} [options.hanaHome]
 * @param {string} [options.upstreamHost]
 * @param {number} [options.upstreamPort]
 * @param {boolean|object} [options.upstreamTls]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxResponseBytes]
 * @param {(req: any, opts?: { signal?: AbortSignal }) => Promise<any>} [options.checkAuth]
 * @param {(res: any, auth: any) => void} [options.deny]
 * @param {(opts: { hanaHome: string, upstreamHost: string, upstreamPort: number }) => any} [options.loadOwner]
 */
export function createDeskActivityProxy({
  hanaHome,
  upstreamHost = UPSTREAM.host,
  upstreamPort = UPSTREAM.port,
  upstreamTls = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  checkAuth = checkReadAuth,
  deny = denyRead,
  loadOwner = loadLocalOwner,
} = {}) {
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const effectiveMaxBytes =
    Number.isFinite(maxResponseBytes) && maxResponseBytes > 0 ? maxResponseBytes : DEFAULT_MAX_RESPONSE_BYTES;

  function buildUpstreamHeaders(reqHeaders, ownerHost, port, token) {
    const cleaned = sanitizeUpstreamHeaders(reqHeaders);
    const out = {};
    for (const [name, value] of Object.entries(cleaned)) {
      if (HOP_BY_HOP_REQUEST_HEADERS.has(name)) continue;
      out[name] = value;
    }
    out.host = hostHeader(ownerHost, port);
    out.authorization = `Bearer ${token}`;
    out.accept = 'application/json';
    // 要明文：下游逻辑是 Buffer.toString('utf8') + JSON.parse，拿压缩体只会解析失败。
    // 同仓 tail-serve.mjs 与 card-package-host.mjs 都做了这件事，这里以前漏了。
    out['accept-encoding'] = 'identity';
    out.connection = 'close';
    return out;
  }

  function proxyUpstreamGet(req, res, upstreamPath, owner) {
    const targetHost = normalizeHost(upstreamHost);
    const targetPort = owner.info.port;
    const transport = upstreamTls ? https : http;
    const tlsOptions = typeof upstreamTls === 'object' && upstreamTls !== null ? upstreamTls : {};

    return new Promise((resolve) => {
      let settled = false;
      let upstreamReq = null;
      let upstreamResRef = null;

      const onClientClose = () => {
        if (res.writableFinished) return;
        if (upstreamReq && !upstreamReq.destroyed) upstreamReq.destroy();
        if (upstreamResRef && !upstreamResRef.destroyed) upstreamResRef.destroy();
        finish();
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        res.off('close', onClientClose);
        resolve(true);
      };

      if (res.destroyed || res.writableEnded) {
        finish();
        return;
      }

      res.on('close', onClientClose);

      try {
        upstreamReq = transport.request(
          {
            ...tlsOptions,
            host: targetHost,
            port: targetPort,
            method: 'GET',
            path: upstreamPath,
            headers: buildUpstreamHeaders(req.headers, targetHost, targetPort, owner.token),
          },
          (upstreamRes) => {
            upstreamResRef = upstreamRes;
            const status = upstreamRes.statusCode || 502;

            if (status >= 300 && status < 400) {
              upstreamRes.resume();
              sendJsonError(res, 502, 'upstream_redirect');
              finish();
              return;
            }
            if (status === 401 || status === 403) {
              upstreamRes.resume();
              sendJsonError(res, 502, 'upstream_auth_failed');
              finish();
              return;
            }
            if (status >= 500) {
              upstreamRes.resume();
              sendJsonError(res, 502, 'upstream_error');
              finish();
              return;
            }

            const chunks = [];
            let size = 0;
            let tooLarge = false;

            upstreamRes.on('data', (chunk) => {
              if (tooLarge || settled) return;
              size += chunk.length;
              if (size > effectiveMaxBytes) {
                tooLarge = true;
                chunks.length = 0;
                upstreamRes.destroy();
                sendJsonError(res, 502, 'upstream_response_too_large');
                finish();
                return;
              }
              chunks.push(chunk);
            });

            upstreamRes.on('end', () => {
              if (tooLarge || settled) return;
              // 防御：即使要了 identity，上游也可能自作主张压缩（代理链、CDN、
              // 某些框架默认开 gzip）。这时按 utf8 解只会得到乱码再报
              // invalid_upstream_response，现场看不出真因。单独给个能认的错码。
              const encoding = String(upstreamRes.headers['content-encoding'] || '').trim().toLowerCase();
              if (encoding && encoding !== 'identity') {
                sendJsonError(res, 502, 'upstream_encoding_unsupported');
                finish();
                return;
              }
              const rawBody = Buffer.concat(chunks).toString('utf8');

              if (status >= 400 && status < 500) {
                const fallback = status === 404 ? 'not_found' : 'upstream_bad_request';
                sendJsonError(res, status, safeUpstreamErrorCode(rawBody, fallback));
                finish();
                return;
              }

              let parsed;
              try {
                parsed = JSON.parse(rawBody);
              } catch {
                sendJsonError(res, 502, 'invalid_upstream_response');
                finish();
                return;
              }

              sendJson(res, status, sanitizeSuccessPayload(parsed));
              finish();
            });

            upstreamRes.on('error', () => {
              sendJsonError(res, 502, 'upstream_error');
              finish();
            });

            upstreamRes.on('close', () => {
              if (!upstreamRes.complete && !settled) {
                sendJsonError(res, 502, 'upstream_aborted');
                finish();
              }
            });
          },
        );
      } catch {
        sendJsonError(res, 502, 'upstream_unreachable');
        finish();
        return;
      }

      upstreamReq.setTimeout(effectiveTimeoutMs, () => {
        upstreamReq.destroy(new Error('desk activity upstream timeout'));
      });
      upstreamReq.on('error', (err) => {
        const isTimeout = Boolean(err && /timeout/i.test(String(err.message || '')));
        sendJsonError(res, isTimeout ? 504 : 502, isTimeout ? 'upstream_timeout' : 'upstream_unreachable');
        finish();
      });
      upstreamReq.end();
    });
  }

  /**
   * 尝试代理只读后台活动 / Cron GET 请求。
   * 返回 `false` 表示非目标方法或非目标路由（交回常规反代）；返回 `true` 表示已处理响应。
   *
   * @param {any} req
   * @param {any} res
   * @param {any} [principal] 可选：调用方已完成 checkReadAuth 时传入的 principal
   * @returns {Promise<boolean>}
   */
  async function maybeProxyDeskActivity(req, res, principal) {
    if (String(req?.method || '').toUpperCase() !== 'GET') return false;

    const matched = matchDeskActivityRoute(req?.url);
    if (!matched) return false;

    let activePrincipal = principal;
    if (principal === undefined) {
      const client = watchClientClose(res);
      let auth;
      try {
        auth = await checkAuth(req, { signal: client.signal });
      } finally {
        client.dispose();
      }
      if (client.clientGone()) return true;
      if (!auth?.ok) {
        req.resume();
        deny(res, auth || { status: 401, reason: 'unauthenticated' });
        return true;
      }
      activePrincipal = auth.principal;
    } else if (!principal) {
      req.resume();
      sendJsonError(res, 401, 'unauthorized');
      return true;
    }

    if (!isOwnerPrincipalCandidate(activePrincipal)) {
      req.resume();
      sendJsonError(res, 403, 'forbidden');
      return true;
    }

    if (!isLoopbackAddress(upstreamHost)) {
      req.resume();
      sendJsonError(res, 503, 'owner_unavailable');
      return true;
    }

    const effectiveHome = typeof hanaHome === 'string' && hanaHome ? hanaHome : resolveHanaHome();
    const owner = loadOwner({
      hanaHome: effectiveHome,
      upstreamHost,
      upstreamPort,
    });
    if (!owner?.ok || !owner.token || !owner.info) {
      req.resume();
      sendJsonError(res, 503, 'owner_unavailable');
      return true;
    }

    if (!isEligibleOwnerPrincipal(activePrincipal, owner.info)) {
      req.resume();
      sendJsonError(res, 403, 'forbidden');
      return true;
    }

    req.resume();
    return proxyUpstreamGet(req, res, matched.upstreamPath, owner);
  }

  return maybeProxyDeskActivity;
}
