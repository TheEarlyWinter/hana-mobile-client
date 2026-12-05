/**
 * 卡片包托管：把「只带 fileId + sessionId 的 packageRef 卡片」变成同源可渲染的 iframe 文档。
 *
 * 为什么需要这一层
 * ----------------
 * 非本机客户端收到 `card_push` 时，宿主会把 `packageRef.sessionPath` 剥掉（安全设计），
 * 手机上只剩 `fileId / sessionId / entryName`。会话文件接口只能按**路径**读，
 * 没有 fileId → path 索引，所以前端没法自己把卡片包取回来。
 *
 * 宿主（1.6.22-beta）提供了按 cardId 注册/取文档的接口：
 *   PUT  /api/cards/:cardId   body { fileId, sessionId, cardEntityId, locale }
 *                             → { ok, kind:'package', documentPath:'/api/cards/<id>/t/<ticket>/', … }
 *   GET  /api/cards/:cardId/t/:ticket/       HTML
 *   GET  /api/cards/:cardId/t/:ticket/*      相对子资源
 *
 * 但上游的两条路都不能直接给 `iframe.src`：
 *   1. 网关对 `/api/*` 的 HTML 强制 `Content-Disposition: attachment` + 文档 CSP（加固不许放宽）；
 *   2. 上游 HTML 里带桌面端注入的 `data-hana-host-script="card-action-bridge"`
 *      （走 `parent.postMessage`），会和我们 `shared/card-runtime.mjs` 的 MessageChannel 打架。
 *
 * 所以这里做一件事：**同一份 CSP / token / runtime 注入，换成从上游取内容**。
 * 壳里的行为与 `/gw/card/` 完全一致，前端只需要把 iframe 指向本路由。
 *
 * URL 契约（绝不携带 OS 路径）
 * ---------------------------
 *   /gw/card-pkg/<cardId>/<sessionId>/<fileId>/                 入口（鉴权 + 注册 + 302 发令牌）
 *   /gw/card-pkg/<cardId>/<sessionId>/<fileId>/<t_token>/        文档
 *   /gw/card-pkg/<cardId>/<sessionId>/<fileId>/<t_token>/<rel>   子资源
 */

import { randomBytes } from 'node:crypto';
import { createHash } from 'node:crypto';
import { CARD_RESIZE, cardCsp, injectCardRuntime, loadCardRuntimeScript, denyCardRuntime } from './card-host.mjs';
import { UPSTREAM } from './config.mjs';
import { checkReadAuth, denyRead, isLocalAuthEnabled, resolveLocalUpstreamBearer, upstreamHeaders } from './upstream-access.mjs';

/** 卡片 URL 与 ID 的形状。cardId 与 security-policy 的 CALL_CARD_ID_RE 同源，这里放宽不了。 */
const CARD_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const FILE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** 与 card-host 同格式：`t_` + 32 字节 base64url（43 字符），日志脱敏靠这个形状。 */
const TOKEN_RE = /^t_[A-Za-z0-9_-]{43}$/;
const ROUTE_PREFIX = '/gw/card-pkg/';

/** 上游 documentPath 只接受这一种形状，防 SSRF / 路径越界。 */
const DOC_PATH_RE = /^\/api\/cards\/[^/]+\/t\/[^/]+\/$/;

const MAX_HTML_BYTES = 8 * 1024 * 1024;
const MAX_ASSET_BYTES = 16 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 15_000;

const TOKEN_TTL_MS = (() => {
  const raw = Number(process.env.HANA_GW_CARD_PKG_TOKEN_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 60 * 60 * 1000;
})();
const TOKEN_MAX = (() => {
  const raw = Number(process.env.HANA_GW_CARD_PKG_TOKEN_MAX);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 500;
})();

/** token -> { routeBase, documentPath, expiresAt }。只存内存，进程重启即失效。 */
const pkgTokens = new Map();
/** 登出后递增：跨登出的在途请求不得再签发新令牌。 */
let pkgAuthEpoch = 0;

/** 登出清空：与 card-host 的 revokeCardTokens() 一起调用。 */
export function revokeCardPackageTokens() {
  pkgTokens.clear();
  pkgAuthEpoch += 1;
}

function pruneExpiredTokens(now) {
  for (const [key, entry] of pkgTokens) {
    if (entry.expiresAt <= now) pkgTokens.delete(key);
  }
  if (pkgTokens.size <= TOKEN_MAX) return;
  // 超上限按过期时间从早到晚踢，别让令牌池无限长
  const ordered = [...pkgTokens.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
  for (const [key] of ordered.slice(0, pkgTokens.size - TOKEN_MAX)) pkgTokens.delete(key);
}

function mintToken(routeBase, documentPath) {
  const now = Date.now();
  pruneExpiredTokens(now);
  const token = `t_${randomBytes(32).toString('base64url')}`;
  pkgTokens.set(token, { routeBase, documentPath, expiresAt: now + TOKEN_TTL_MS });
  return token;
}

/**
 * @param {string} token
 * @param {string} routeBase
 * @returns {{ ok: true, documentPath: string } | { ok: false, mismatch?: boolean }}
 */
function lookupToken(token, routeBase) {
  pruneExpiredTokens(Date.now());
  const entry = pkgTokens.get(token);
  if (!entry) return { ok: false };
  if (entry.routeBase !== routeBase) return { ok: false, mismatch: true };
  return { ok: true, documentPath: entry.documentPath };
}

function plain(res, status, message, extraHeaders = {}) {
  res
    .writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      ...extraHeaders,
    })
    .end(message);
}

/**
 * 上游请求头：本地认证模式注入 loopback bearer 并剥 Cookie；
 * 否则透传客户端 Cookie（与其它代理路径同一套口径）。
 * @param {import('node:http').IncomingMessage} req
 * @param {boolean} [json]
 */
function buildUpstreamHeaders(req, json = false) {
  let headers;
  if (isLocalAuthEnabled()) {
    // resolveLocalUpstreamBearer() 返回 { ok, token, reason? }，**不是**字符串。
    // 直接把对象塞给 bearerToken 会发出 `Bearer [object Object]`，本地认证模式下必然全量 401。
    const owner = resolveLocalUpstreamBearer();
    if (!owner || owner.ok !== true || typeof owner.token !== 'string' || !owner.token) {
      return null;
    }
    headers = upstreamHeaders(req.headers, {
      bearerToken: owner.token,
      stripCookie: true,
      stripOrigin: true,
    });
  } else {
    headers = upstreamHeaders(req.headers);
  }
  // 让上游回明文：fetch 会自动解压，但 Content-Length 对不上会把大小预算算错
  delete headers.accept;
  delete headers['accept-encoding'];
  delete headers['content-length'];
  delete headers['transfer-encoding'];
  if (json) headers['content-type'] = 'application/json';
  else delete headers['content-type'];
  return headers;
}

/** @param {string} pathname 以 / 开头的上游路径 */
function upstreamUrl(pathname) {
  return `http://${UPSTREAM.host}:${UPSTREAM.port}${pathname}`;
}

/**
 * 子资源相对路径校验：只允许普通相对路径。
 * 这里在**解码之后**判定，`%2e%2e` / `%2f` / `%5c` 绕不过去。
 * @param {string} raw
 * @returns {string|null} 规范化后的相对路径；非法返回 null
 */
function normalizeRelPath(raw) {
  if (typeof raw !== 'string') return null;
  if (!raw) return '';
  if (raw.length > 512) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!decoded) return '';
  // 控制字符、反斜杠、绝对路径、协议外链一律不认
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
  if (decoded.includes('\\')) return null;
  if (decoded.startsWith('/')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(decoded)) return null;
  const segments = decoded.split('/');
  for (const segment of segments) {
    if (segment === '..' || segment === '.') return null;
  }
  return segments.map((segment) => encodeURIComponent(segment)).join('/');
}

/** 剥掉桌面宿主注入的桥脚本：它们走 parent.postMessage，与手机端 MessageChannel 冲突。 */
function stripHostScripts(html) {
  return html
    .replace(/<script\b[^>]*\bdata-hana-host-script\s*=\s*["']card-action-bridge["'][^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*\bdata-hana-host-script\s*=\s*["']net-violation-reporter["'][^>]*>[\s\S]*?<\/script\s*>/gi, '');
}

/** 读响应体并卡上限，超限返回 null。 */
async function readBounded(response, limit) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) return null;
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > limit) return null;
  return buffer;
}

/**
 * 向宿主注册卡片并拿文档路径。
 * @param {import('node:http').IncomingMessage} req
 * @param {{ cardId: string, sessionId: string, fileId: string }} target
 * @returns {Promise<{ ok: true, documentPath: string } | { ok: false, status: number, message: string }>}
 */
async function registerCard(req, { cardId, sessionId, fileId }) {
  const headers = buildUpstreamHeaders(req, true);
  if (!headers) return { ok: false, status: 503, message: 'upstream auth unavailable' };
  let response;
  try {
    response = await fetch(upstreamUrl(`/api/cards/${encodeURIComponent(cardId)}`), {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        fileId,
        sessionId,
        cardEntityId: `chat-card:${cardId}`,
        locale: 'zh-CN',
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch {
    return { ok: false, status: 502, message: 'card host unreachable' };
  }

  if (!response.ok) {
    const status = Number.isInteger(response.status) && response.status >= 400 ? response.status : 502;
    // 不把上游正文原样透出：里面可能带本机路径
    return { ok: false, status, message: 'card not available' };
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  const documentPath = typeof payload?.documentPath === 'string' ? payload.documentPath.trim() : '';
  if (!DOC_PATH_RE.test(documentPath)) {
    return { ok: false, status: 502, message: 'card host returned an unusable document path' };
  }
  return { ok: true, documentPath };
}

/** HTML：取回 → 剥宿主脚本 → 算源版本 → 注入 runtime + resize。 */
async function serveHtml(req, res, { documentPath, routeBase, token, headers }) {
  const upstreamRequestHeaders = buildUpstreamHeaders(req);
  if (!upstreamRequestHeaders) return plain(res, 503, 'upstream auth unavailable');
  let response;
  try {
    response = await fetch(upstreamUrl(documentPath), {
      method: 'GET',
      headers: upstreamRequestHeaders,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch {
    return plain(res, 502, 'card host unreachable');
  }
  if (!response.ok) return plain(res, response.status === 404 ? 404 : 502, 'card not available');

  const bytes = await readBounded(response, MAX_HTML_BYTES);
  if (!bytes) return plain(res, 413, 'card HTML too large');

  const source = stripHostScripts(bytes.toString('utf8'));
  const sourceVersion = `sha256:${createHash('sha256').update(source, 'utf8').digest('hex')}`;

  let runtimeScript;
  try {
    runtimeScript = await loadCardRuntimeScript();
  } catch {
    denyCardRuntime(res);
    return;
  }

  let html = injectCardRuntime(source, runtimeScript);
  html = html.includes('</body>') ? html.replace('</body>', `${CARD_RESIZE}</body>`) : html + CARD_RESIZE;

  const csp = cardCsp(req, routeBase, token);
  if (!csp) return plain(res, 400, 'bad card host');

  res.writeHead(200, {
    ...headers,
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': csp,
    'x-hana-card-source-version': sourceVersion,
    'content-length': Buffer.byteLength(html, 'utf8'),
  });
  if (req.method === 'HEAD') res.end();
  else res.end(html, 'utf8');
}

/** 子资源：原样透传，只补同卡 CSP 与安全头。 */
async function serveAsset(req, res, { documentPath, routeBase, token, relPath, headers }) {
  const upstreamRequestHeaders = buildUpstreamHeaders(req);
  if (!upstreamRequestHeaders) return plain(res, 503, 'upstream auth unavailable');
  let response;
  try {
    response = await fetch(upstreamUrl(`${documentPath}${relPath}`), {
      method: 'GET',
      headers: upstreamRequestHeaders,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch {
    return plain(res, 502, 'card host unreachable');
  }
  if (!response.ok) return plain(res, response.status === 404 ? 404 : 502, 'asset not available');

  const bytes = await readBounded(response, MAX_ASSET_BYTES);
  if (!bytes) return plain(res, 413, 'asset too large');

  const csp = cardCsp(req, routeBase, token);
  if (!csp) return plain(res, 400, 'bad card host');

  // 上游的 Content-Type 可信，但绝不放它的 CSP / 处置头 / Cookie 过去
  const type = response.headers.get('content-type') || 'application/octet-stream';
  res.writeHead(200, {
    ...headers,
    'content-type': type,
    'content-security-policy': csp,
    'content-length': bytes.length,
  });
  if (req.method === 'HEAD') res.end();
  else res.end(bytes);
}

/**
 * `/gw/card-pkg/...` 入口。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} pathname 已解析的路径（不带 query）
 */
export async function serveCardPackage(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return plain(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
  }
  if (typeof pathname !== 'string' || !pathname.startsWith(ROUTE_PREFIX)) {
    return plain(res, 404, '404');
  }

  const rest = pathname.slice(ROUTE_PREFIX.length);
  const segments = rest.split('/');
  const [cardId, sessionId, fileId] = segments;
  if (!cardId || !sessionId || !fileId) return plain(res, 400, 'bad card route');
  if (!CARD_ID_RE.test(cardId) || cardId === '.' || cardId === '..') return plain(res, 400, 'bad card id');
  if (!SESSION_ID_RE.test(sessionId) || sessionId === '.' || sessionId === '..') return plain(res, 400, 'bad session');
  if (!FILE_ID_RE.test(fileId) || fileId === '.' || fileId === '..') return plain(res, 400, 'bad file');

  const routeBase = `${ROUTE_PREFIX}${cardId}/${sessionId}/${fileId}/`;
  const tailSegments = segments.slice(3);
  const maybeToken = tailSegments[0] || '';

  const baseHeaders = {
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  };

  if (TOKEN_RE.test(maybeToken)) {
    const relPath = normalizeRelPath(tailSegments.slice(1).join('/'));
    if (relPath === null) return plain(res, 400, 'bad card path');

    const tokenState = lookupToken(maybeToken, routeBase);
    if (!tokenState.ok) {
      const status = tokenState.mismatch ? 403 : 401;
      return plain(res, status, status === 403 ? 'forbidden' : 'unauthorized', baseHeaders);
    }

    // 令牌响应要能被 sandbox iframe（opaque origin）跨源读取
    const headers = { ...baseHeaders, 'access-control-allow-origin': '*' };
    if (!relPath || relPath === 'index.html') {
      return serveHtml(req, res, { documentPath: tokenState.documentPath, routeBase, token: maybeToken, headers });
    }
    return serveAsset(req, res, { documentPath: tokenState.documentPath, routeBase, token: maybeToken, relPath, headers });
  }

  if (maybeToken) return plain(res, 400, 'bad card token');

  // 入口：先鉴权，再注册，最后 302 到令牌路径（相对资源就都落在令牌范围内）
  const authEpoch = pkgAuthEpoch;
  const auth = await checkReadAuth(req);
  if (!auth.ok) return denyRead(res, auth);

  const registered = await registerCard(req, { cardId, sessionId, fileId });
  if (registered.ok !== true) {
    return plain(res, registered.status, registered.message, baseHeaders);
  }

  if (authEpoch !== pkgAuthEpoch) {
    return plain(res, 401, 'unauthorized', baseHeaders);
  }

  const token = mintToken(routeBase, registered.documentPath);
  res.writeHead(302, {
    ...baseHeaders,
    location: `${routeBase}${token}/`,
    'content-length': 0,
  });
  res.end();
}
