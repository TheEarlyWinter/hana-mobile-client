/**
 * 网关自管本地账号密码与会话 Cookie 认证。
 *
 * 背景：HanaAgent 1.6.x 移除了 /api/web-auth/* 网页登录与会话接口，仅保留本机回环
 * loopback_token。移动端经同源网关访问时，由本模块负责：
 *   - 读取加盐 scrypt 密码哈希配置（auth.local.json，不存明文）；
 *   - 接管 GET /api/web-auth/session、POST /api/web-auth/login、POST /api/web-auth/logout；
 *   - 登录防爆破限速（按 IP 与用户名双维度）；
 *   - 随机高熵会话令牌，内存仅存 Map、落盘仅存 SHA-256 哈希；
 *   - 签名/派生与宿主一致的 principal 快照，供 /gw/*、desk-activity、owner 会话复用。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const AUTH_COOKIE_NAME = 'hana_gw_session';

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });
const DUMMY_SALT = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const DUMMY_HASH = Buffer.alloc(SCRYPT_KEYLEN, 0);

const AUTH_CONFIG_MAX_BYTES = 256 * 1024;
const LOGIN_BODY_MAX_BYTES = 4 * 1024;
const SESSION_MAX_ENTRIES = 64;
const RATE_LIMIT_MAX_KEYS = 1000;
const USERNAME_MAX_LENGTH = 64;
const PASSWORD_MAX_LENGTH = 1024;
const TOKEN_BYTES = 32;

const HEX_EVEN_RE = /^[0-9a-f]+$/i;
const VALID_ROLES = new Set(['owner', 'member']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function pathnameWithoutTrailingSlash(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return '';
  try {
    const pathname = new URL(rawUrl, 'http://localhost').pathname;
    if (pathname.length <= 1) return pathname;
    return pathname.replace(/\/+$/, '') || '/';
  } catch {
    return '';
  }
}

function normalizeIp(remoteAddress) {
  const raw = String(remoteAddress || '').trim().toLowerCase();
  if (!raw) return 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * 使用 Node 原生 scrypt 生成密码哈希。
 *
 * @param {string} password
 * @param {string} [saltHex] 可选 16+ 字节 hex salt；省略时随机生成 16 字节。
 * @returns {{ salt: string, hash: string }}
 */
export function hashPassword(password, saltHex) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new TypeError('password must be a non-empty string');
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw new RangeError('password is too long');
  }
  const salt =
    typeof saltHex === 'string' && saltHex.length > 0
      ? (() => {
          if (saltHex.length < 32 || saltHex.length % 2 !== 0 || !HEX_EVEN_RE.test(saltHex)) {
            throw new TypeError('saltHex must be an even hex string of at least 32 chars');
          }
          return saltHex.toLowerCase();
        })()
      : crypto.randomBytes(16).toString('hex');

  const derived = crypto.scryptSync(
    password,
    Buffer.from(salt, 'hex'),
    SCRYPT_KEYLEN,
    SCRYPT_PARAMS,
  );
  return { salt, hash: derived.toString('hex') };
}

/**
 * 常量时间核对 scrypt 密码哈希。格式异常或空参数时执行一次 dummy scrypt 后返回 false。
 *
 * @param {unknown} password
 * @param {unknown} saltHex
 * @param {unknown} hashHex
 * @returns {boolean}
 */
export function verifyPassword(password, saltHex, hashHex) {
  const pwd = typeof password === 'string' ? password : '';
  const validSalt =
    typeof saltHex === 'string' &&
    saltHex.length >= 32 &&
    saltHex.length % 2 === 0 &&
    HEX_EVEN_RE.test(saltHex);
  const validHash =
    typeof hashHex === 'string' &&
    hashHex.length === SCRYPT_KEYLEN * 2 &&
    HEX_EVEN_RE.test(hashHex);

  if (!pwd || pwd.length > PASSWORD_MAX_LENGTH || !validSalt || !validHash) {
    crypto.scryptSync('invalid-dummy-input', DUMMY_SALT, SCRYPT_KEYLEN, SCRYPT_PARAMS);
    return crypto.timingSafeEqual(DUMMY_HASH, DUMMY_HASH) && false;
  }

  const candidate = crypto.scryptSync(
    pwd,
    Buffer.from(saltHex, 'hex'),
    SCRYPT_KEYLEN,
    SCRYPT_PARAMS,
  );
  const expected = Buffer.from(hashHex, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

/**
 * 从 HTTP Cookie 请求头中按名称提取值；支持数组与分号分隔多键值对。
 *
 * @param {string | string[] | undefined} cookieHeader
 * @param {string} name
 * @returns {string | null}
 */
export function parseCookieValue(cookieHeader, name) {
  if (!cookieHeader || typeof name !== 'string' || !name) return null;
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : String(cookieHeader);
  if (!raw) return null;

  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key !== name) continue;
    const val = part.slice(idx + 1).trim();
    if (!val) return null;
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  }
  return null;
}

/**
 * 读取并严格校验本地认证配置文件（auth.local.json）。
 * 失败时抛出的错误信息绝不包含 salt、hash 或文件全文。
 *
 * @param {string} filePath
 * @returns {{ version: 1, users: Array<{ username: string, role: 'owner'|'member', salt: string, hash: string }> }}
 */
export function loadAuthConfig(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('auth config path is empty');
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new Error(`auth config unavailable (${err?.code || 'ENOENT'})`);
  }
  if (!stat.isFile()) {
    throw new Error('auth config path is not a regular file');
  }
  if (stat.size > AUTH_CONFIG_MAX_BYTES) {
    throw new Error('auth config exceeds maximum size');
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    throw new Error('auth config is not valid JSON');
  }

  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.users) || parsed.users.length === 0) {
    throw new Error('auth config must contain version=1 and non-empty users array');
  }

  const seenLower = new Set();
  const users = [];
  for (let i = 0; i < parsed.users.length; i += 1) {
    const entry = parsed.users[i];
    if (!isPlainObject(entry)) {
      throw new Error(`auth user entry #${i} must be an object`);
    }
    const rawUser = typeof entry.username === 'string' ? entry.username.trim() : '';
    if (
      !rawUser ||
      rawUser.length > USERNAME_MAX_LENGTH ||
      /[\u0000-\u001f\u007f]/.test(rawUser)
    ) {
      throw new Error(`auth user entry #${i} has invalid username`);
    }
    const lower = rawUser.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`auth config contains duplicate username at entry #${i}`);
    }
    seenLower.add(lower);

    const role = entry.role === undefined ? 'owner' : entry.role;
    if (typeof role !== 'string' || !VALID_ROLES.has(role)) {
      throw new Error(`auth user entry #${i} has invalid role`);
    }

    const salt = typeof entry.salt === 'string' ? entry.salt.trim().toLowerCase() : '';
    const hash = typeof entry.hash === 'string' ? entry.hash.trim().toLowerCase() : '';
    if (salt.length < 32 || salt.length % 2 !== 0 || !HEX_EVEN_RE.test(salt)) {
      throw new Error(`auth user entry #${i} has invalid salt`);
    }
    if (hash.length !== SCRYPT_KEYLEN * 2 || !HEX_EVEN_RE.test(hash)) {
      throw new Error(`auth user entry #${i} has invalid hash`);
    }

    users.push({ username: rawUser, role, salt, hash });
  }

  return { version: 1, users };
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];

    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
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
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        resolve({ ok: false, status: 400, error: 'invalid_json' });
        return;
      }
      if (!isPlainObject(parsed)) {
        resolve({ ok: false, status: 400, error: 'invalid_request' });
        return;
      }
      resolve({ ok: true, body: parsed });
    });
    req.on('error', () => {
      resolve({ ok: false, status: 400, error: 'invalid_request' });
    });
  });
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`,
  );
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * 创建网关本地认证器实例。
 *
 * @param {object} options
 * @param {string} options.authFile
 * @param {string|null} [options.sessionFile]
 * @param {number} [options.sessionTtlMs]
 * @param {boolean} [options.secureCookie]
 * @param {() => ({ ok?: boolean, info?: { serverId?: string|null, serverNodeId?: string|null, studioId?: string|null } } | null)} [options.getOwnerInfo]
 * @param {() => void} [options.onLogout]
 * @param {() => number} [options.now]
 * @param {number} [options.maxFailuresPerIp]
 * @param {number} [options.maxFailuresPerUser]
 * @param {number} [options.rateWindowMs]
 */
export function createLocalAuth({
  authFile,
  sessionFile = null,
  sessionTtlMs = 30 * 24 * 60 * 60 * 1000,
  secureCookie = false,
  getOwnerInfo = () => null,
  onLogout = () => {},
  now = () => Date.now(),
  maxFailuresPerIp = 10,
  maxFailuresPerUser = 8,
  rateWindowMs = 15 * 60 * 1000,
} = {}) {
  const initialConfig = loadAuthConfig(authFile);
  let activeConfig = initialConfig;
  let lastAuthMtimeMs = (() => {
    try {
      return fs.statSync(authFile).mtimeMs;
    } catch {
      return -1;
    }
  })();

  /** @type {Map<string, { username: string, role: 'owner'|'member', createdAt: number, expiresAt: number }>} */
  const sessions = new Map();
  /**
   * 会话被撤销时的订阅者（已建立的 WS 靠它收尾）。
   *
   * 只传 tokenHash：它是会话令牌的 sha256 十六进制摘要，不可逆；原始 Cookie 值不进
   * 这个通道，也不会进日志。登记和撤销都以它为主键。
   * @type {Set<(tokenHash: string) => void>}
   */
  const sessionRevokers = new Set();

  function notifySessionRevoked(tokenHash) {
    if (!tokenHash) return;
    // 先拷一份：订阅者在回调里退订是合法的，遍历中的 Set 变动会跳过元素。
    for (const fn of [...sessionRevokers]) {
      try {
        fn(tokenHash);
      } catch {
        // 某个订阅者炸了不能拦住登出 / 过期清理本身
      }
    }
  }
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const failureBuckets = new Map();

  function findUser(username) {
    const target = String(username || '').trim().toLowerCase();
    if (!target) return null;
    return activeConfig.users.find((u) => u.username.toLowerCase() === target) || null;
  }

  function persistSessions() {
    if (!sessionFile) return;
    const payload = {
      version: 1,
      sessions: [...sessions.entries()].map(([tokenHash, entry]) => ({
        tokenHash,
        username: entry.username,
        role: entry.role,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      })),
    };
    try {
      writeFileAtomic(sessionFile, JSON.stringify(payload, null, 2));
    } catch {
      // 落盘失败不应打断正常请求，内存会话仍可用。
    }
  }

  /** 会话过期扫描器：startExpirySweeper 起的定时器句柄。 */
  let sweeperStop = null;

  function pruneExpiredSessions(at = now()) {
    let changed = false;
    for (const [tokenHash, entry] of sessions) {
      if (!(entry.expiresAt > at) || !findUser(entry.username)) {
        sessions.delete(tokenHash);
        notifySessionRevoked(tokenHash);
        changed = true;
      }
    }
    while (sessions.size > SESSION_MAX_ENTRIES) {
      const oldest = sessions.keys().next();
      if (oldest.done) break;
      sessions.delete(oldest.value);
      notifySessionRevoked(oldest.value);
      changed = true;
    }
    if (changed) persistSessions();
  }

  function loadPersistedSessions() {
    if (!sessionFile) return;
    let raw;
    try {
      raw = fs.readFileSync(sessionFile, 'utf8');
    } catch {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.sessions)) return;
    const at = now();
    for (const item of parsed.sessions) {
      if (!isPlainObject(item)) continue;
      const tokenHash = typeof item.tokenHash === 'string' ? item.tokenHash.toLowerCase() : '';
      const username = typeof item.username === 'string' ? item.username : '';
      const createdAt = Number(item.createdAt);
      const expiresAt = Number(item.expiresAt);
      if (tokenHash.length !== 64 || !HEX_EVEN_RE.test(tokenHash)) continue;
      if (!Number.isFinite(expiresAt) || expiresAt <= at) continue;
      const user = findUser(username);
      if (!user) continue;
      sessions.set(tokenHash, {
        username: user.username,
        role: user.role,
        createdAt: Number.isFinite(createdAt) ? createdAt : at,
        expiresAt,
      });
    }
    pruneExpiredSessions(at);
  }

  loadPersistedSessions();

  function maybeReloadAuthConfig() {
    let stat;
    try {
      stat = fs.statSync(authFile);
    } catch {
      return;
    }
    if (stat.mtimeMs === lastAuthMtimeMs) return;

    let nextConfig;
    try {
      nextConfig = loadAuthConfig(authFile);
    } catch {
      // 宿主机可能正在原子替换或手动编辑尚未保存完整：保留上一份有效配置，不崩溃。
      return;
    }

    const prevUsers = new Map(activeConfig.users.map((u) => [u.username.toLowerCase(), u]));
    const nextUsers = new Map(nextConfig.users.map((u) => [u.username.toLowerCase(), u]));

    let evicted = false;
    for (const [tokenHash, entry] of sessions) {
      const lower = entry.username.toLowerCase();
      const prev = prevUsers.get(lower);
      const next = nextUsers.get(lower);
      if (!next || !prev || next.hash !== prev.hash || next.role !== prev.role) {
        sessions.delete(tokenHash);
        notifySessionRevoked(tokenHash);
        evicted = true;
      }
    }

    activeConfig = nextConfig;
    lastAuthMtimeMs = stat.mtimeMs;
    if (evicted) persistSessions();
  }

  function pruneFailureBuckets(at) {
    for (const [key, bucket] of failureBuckets) {
      if (bucket.resetAt <= at) failureBuckets.delete(key);
    }
    while (failureBuckets.size > RATE_LIMIT_MAX_KEYS) {
      const oldest = failureBuckets.keys().next();
      if (oldest.done) break;
      failureBuckets.delete(oldest.value);
    }
  }

  function checkRateLimit(ip, lowerUsername, at) {
    pruneFailureBuckets(at);
    let maxRetryMs = 0;

    const ipBucket = failureBuckets.get(`ip:${ip}`);
    if (ipBucket && ipBucket.resetAt > at && ipBucket.count >= maxFailuresPerIp) {
      maxRetryMs = Math.max(maxRetryMs, ipBucket.resetAt - at);
    }
    if (lowerUsername) {
      const userBucket = failureBuckets.get(`user:${lowerUsername}`);
      if (userBucket && userBucket.resetAt > at && userBucket.count >= maxFailuresPerUser) {
        maxRetryMs = Math.max(maxRetryMs, userBucket.resetAt - at);
      }
    }
    return maxRetryMs > 0 ? Math.max(1, Math.ceil(maxRetryMs / 1000)) : 0;
  }

  function recordFailure(ip, lowerUsername, at) {
    pruneFailureBuckets(at);
    const bump = (key) => {
      const current = failureBuckets.get(key);
      if (!current || current.resetAt <= at) {
        failureBuckets.set(key, { count: 1, resetAt: at + rateWindowMs });
        return;
      }
      current.count += 1;
    };
    bump(`ip:${ip}`);
    if (lowerUsername) bump(`user:${lowerUsername}`);
  }

  function clearFailures(ip, lowerUsername) {
    failureBuckets.delete(`ip:${ip}`);
    if (lowerUsername) failureBuckets.delete(`user:${lowerUsername}`);
  }

  function buildPrincipal(session) {
    let ownerInfo = null;
    try {
      const ownerRes = typeof getOwnerInfo === 'function' ? getOwnerInfo() : null;
      ownerInfo = ownerRes?.ok ? ownerRes.info : null;
    } catch {
      ownerInfo = null;
    }
    const isOwner = session.role === 'owner';
    return {
      kind: 'account_user',
      credentialKind: 'user_session',
      authMethod: 'password',
      connectionKind: 'local',
      trustState: 'local',
      username: session.username,
      userId: `gw_user:${session.username}`,
      serverId: ownerInfo?.serverId ?? null,
      serverNodeId: ownerInfo?.serverNodeId ?? null,
      studioId: ownerInfo?.studioId ?? null,
      scopes: isOwner
        ? ['chat', 'resources.read', 'files.read', 'files.write', 'studio.owner']
        : ['chat', 'resources.read'],
      gatewayAuth: true,
    };
  }

  function buildCookieHeader(value, maxAgeSeconds) {
    const parts = [
      `${AUTH_COOKIE_NAME}=${value}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${maxAgeSeconds}`,
    ];
    if (secureCookie) parts.push('Secure');
    return parts.join('; ');
  }

  /**
   * 校验当前 HTTP/WS 请求是否持有合法的网关会话 Cookie。
   *
   * @param {{ headers?: Record<string, any> }} req
   * @returns {{ ok: boolean, status?: number, reason?: string, principal?: object, session?: object, sessionKey?: string }}
   */
  function authenticateRequest(req) {
    maybeReloadAuthConfig();
    const at = now();
    pruneExpiredSessions(at);

    const token = parseCookieValue(req?.headers?.cookie, AUTH_COOKIE_NAME);
    if (!token) {
      return { ok: false, status: 401, reason: 'unauthenticated' };
    }
    const tokenHash = sha256Hex(token);
    const entry = sessions.get(tokenHash);
    if (!entry || !(entry.expiresAt > at)) {
      if (entry) {
        sessions.delete(tokenHash);
        notifySessionRevoked(tokenHash);
        persistSessions();
      }
      return { ok: false, status: 401, reason: 'unauthenticated' };
    }

    const user = findUser(entry.username);
    if (!user) {
      sessions.delete(tokenHash);
      notifySessionRevoked(tokenHash);
      persistSessions();
      return { ok: false, status: 401, reason: 'unauthenticated' };
    }

    return {
      ok: true,
      principal: buildPrincipal(entry),
      // 稳定内部会话标识（不是 Cookie 原文）：WS 登记与销撤销靠它对应
      sessionKey: tokenHash,
      session: {
        username: entry.username,
        role: entry.role,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      },
    };
  }

  /**
   * 处理 /api/web-auth/{session,login,logout}。
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleRequest(req, res) {
    const pathname = pathnameWithoutTrailingSlash(req.url || '');
    const method = String(req.method || '').toUpperCase();

    if (pathname === '/api/web-auth/session') {
      if (method !== 'GET' && method !== 'HEAD') {
        req.resume();
        sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD' });
        return;
      }
      req.resume();
      const auth = authenticateRequest(req);
      if (method === 'HEAD') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        });
        res.end();
        return;
      }
      if (!auth.ok) {
        sendJson(res, 200, { authenticated: false, principal: null });
        return;
      }
      sendJson(res, 200, { authenticated: true, principal: auth.principal });
      return;
    }

    if (pathname === '/api/web-auth/login') {
      if (method !== 'POST') {
        req.resume();
        sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
        return;
      }
      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'application/json') {
        req.resume();
        sendJson(res, 415, { error: 'unsupported_media_type' });
        return;
      }

      const bodyResult = await readJsonBody(req, LOGIN_BODY_MAX_BYTES);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, { error: bodyResult.error });
        return;
      }

      const usernameRaw = bodyResult.body.username;
      const passwordRaw = bodyResult.body.password;
      const username = typeof usernameRaw === 'string' ? usernameRaw.trim() : '';
      const password = typeof passwordRaw === 'string' ? passwordRaw : '';
      if (!username || !password || username.length > USERNAME_MAX_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
        sendJson(res, 400, { error: 'invalid_credentials_payload' });
        return;
      }

      maybeReloadAuthConfig();
      const ip = normalizeIp(req.socket?.remoteAddress);
      const lowerUser = username.toLowerCase();
      const at = now();

      const retryAfterSec = checkRateLimit(ip, lowerUser, at);
      if (retryAfterSec > 0) {
        sendJson(res, 429, { error: 'too_many_attempts' }, { 'retry-after': String(retryAfterSec) });
        return;
      }

      const user = findUser(username);
      const verified = verifyPassword(password, user?.salt, user?.hash);
      if (!user || !verified) {
        recordFailure(ip, lowerUser, at);
        sendJson(res, 401, { error: 'invalid_credentials' });
        return;
      }

      clearFailures(ip, lowerUser);

      // 每次登录签发全新高熵 token，并在存储层只保存 SHA-256 哈希。
      const rawToken = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
      const tokenHash = sha256Hex(rawToken);
      const expiresAt = at + sessionTtlMs;
      const sessionEntry = {
        username: user.username,
        role: user.role,
        createdAt: at,
        expiresAt,
      };
      sessions.set(tokenHash, sessionEntry);
      pruneExpiredSessions(at);
      persistSessions();

      const maxAgeSeconds = Math.max(1, Math.floor(sessionTtlMs / 1000));
      sendJson(
        res,
        200,
        {
          ok: true,
          expiresAt: new Date(expiresAt).toISOString(),
          principal: buildPrincipal(sessionEntry),
        },
        { 'set-cookie': buildCookieHeader(rawToken, maxAgeSeconds) },
      );
      return;
    }

    if (pathname === '/api/web-auth/logout') {
      if (method !== 'POST') {
        req.resume();
        sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
        return;
      }
      req.resume();

      const token = parseCookieValue(req.headers?.cookie, AUTH_COOKIE_NAME);
      if (token) {
        const tokenHash = sha256Hex(token);
        if (sessions.delete(tokenHash)) {
          notifySessionRevoked(tokenHash);
          persistSessions();
        }
      }

      try {
        onLogout();
      } catch {
        // 清理卡片令牌异常不影响登出响应
      }

      sendJson(
        res,
        200,
        { ok: true },
        { 'set-cookie': buildCookieHeader('', 0) },
      );
      return;
    }

    req.resume();
    sendJson(res, 404, { error: 'not_found' });
  }

  /**
   * 定期扫描过期会话并主动回收。
   *
   * 为什么必须要它：pruneExpiredSessions 原先只在 authenticateRequest 里调用。用户关掉
   * 页面、手机锁屏之后就没有新请求了，于是过期的会话一直留在表里；更要紧的是已建立的
   * WebSocket 不会重新鉴权，它会一直活到客户端自己断开——过期只对「新请求」生效，
   * 对「已经握过手的连接」完全没作用。
   *
   * 间隔取 min(max(30s, TTL/10), 10min)：默认 30 天 TTL 下是 10 分钟；上限是为了不让
   * 一个超长 TTL 把扫描拖到几乎不跑。
   *
   * @param {{ intervalMs?: number }} [options]
   * @returns {() => void} 停止函数；重复调用无害
   */
  function startExpirySweeper({ intervalMs = 0 } = {}) {
    if (typeof sweeperStop === 'function') return sweeperStop;
    const every = Number.isFinite(intervalMs) && intervalMs > 0
      ? intervalMs
      : Math.min(Math.max(30_000, Math.floor(sessionTtlMs / 10)), 10 * 60_000);
    const timer = setInterval(() => {
      try {
        pruneExpiredSessions(now());
      } catch {
        // 扫描本身不该把进程带下去；下一拍再试
      }
    }, every);
    if (timer && typeof timer.unref === 'function') timer.unref();
    const stop = () => {
      clearInterval(timer);
      sweeperStop = null;
    };
    sweeperStop = stop;
    return stop;
  }

  return {
    authenticateRequest,
    handleRequest,
    /**
     * 订阅「会话被撤销」：登出、过期、密码/角色变更、条目淘汰都会触发。
     *
     * 回调参数是不可逆的 tokenHash，与 authenticateRequest 返回的 sessionKey 同源。
     * 返回退订函数；重复退订无害。
     *
     * @param {(sessionKey: string) => void} fn
     * @returns {() => void}
     */
    onSessionRevoked(fn) {
      if (typeof fn !== 'function') return () => {};
      sessionRevokers.add(fn);
      return () => {
        sessionRevokers.delete(fn);
      };
    },
    /**
     * 启动/停止过期会话的主动回收。不调也不会错（行为同改动前），
     * 但那样自然过期就只能靠下一个请求或下一次登录来发现。
     */
    startExpirySweeper,
  };
}
