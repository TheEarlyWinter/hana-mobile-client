/* 网关边界回归：不读真实 host 凭据，不碰真实 hana-server。
 *
 * 用临时 HANA_HOME、自由端口和 mock upstream，覆盖：
 * - 非 loopback 明文需 HANA_GW_ALLOW_INSECURE_LAN=1，默认绑定 127.0.0.1
 * - 写请求同源 Origin / 显式 allowlist；缺省、null、跨源拒绝
 * - 新建会话不注入 owner token，上游 403 原样透传（本测试 mock 身份是非 owner）
 * - 转发前剥离 Authorization、X-Forwarded-*、Forwarded、X-Real-IP、X-Hana-*
 * - WS 只允许精确 /ws 与 /ws/call，错路径 / 无认证 / 坏 Origin 不连上游
 * - /ws/call 的语音帧正文即使排障开关全开也不落盘（/ws 对照组照记）
 * - logout 成功撤销 card token；/gw/file no-store
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fsp from 'node:fs/promises';
import {
  evaluateBindPolicy,
  isAllowedOrigin,
  isCallWsPath,
  isCreateSessionPath,
  isLogoutPath,
  isWorkspaceContentPath,
  isWsPath,
  isWriteMethod,
  isEncodedAliasOfProtectedPath,
  parseAllowedOrigins,
  sanitizeUpstreamHeaders,
  secureSetCookieHeaders,
  upstreamIdleTimeoutFor,
} from '../gateway/security-policy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY = path.resolve(__dirname, '..', 'gateway', 'server.mjs');
const ARTIFACTS_ROOT = path.resolve(__dirname, 'artifacts');
const WORKSPACE_CONTENT_PATHS = [
  '/api/mobile/workspace/content',
  '/api/workspace/content',
  '/api/mobile/workbench/content',
  '/api/workbench/content',
];
const VALID_COOKIE = 'hana_session=ok';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

function waitTcp(port, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() > deadline) reject(new Error(`gateway 未就绪（port ${port}）`));
        else setTimeout(attempt, 80);
      });
    };
    attempt();
  });
}

function request(port, rawPath, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const h = { connection: 'close', ...headers };
    if (body != null) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`request timeout: ${rawPath}`)));
    req.on('error', reject);
    req.end(body == null ? undefined : body);
  });
}

function rawUpgrade(port, { rawPath = '/ws', headers = {} } = {}) {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        [
          `GET ${rawPath} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          '',
          '',
        ].join('\r\n'),
      );
    });
    const finish = () => {
      if (done) return;
      done = true;
      resolve(data);
    };
    sock.on('data', (c) => {
      data += c.toString('utf8');
    });
    sock.once('close', finish);
    sock.once('error', finish);
    sock.setTimeout(2500, () => {
      finish();
      sock.destroy();
    });
  });
}

function statusOf(raw) {
  const match = String(raw).match(/^HTTP\/1\.1 (\d{3})/);
  return match ? Number(match[1]) : 0;
}

/** 客户端帧必须带掩码；掩码固定，断言里就不用担心随机值。 */
const CLIENT_MASK = [0x37, 0xfa, 0x21, 0x3d];

function clientFrame(text) {
  const body = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(body.length < 126 ? 2 : 4);
  head[0] = 0x81;
  if (body.length < 126) {
    head[1] = 0x80 | body.length;
  } else {
    head[1] = 0x80 | 126;
    head.writeUInt16BE(body.length, 2);
  }
  const masked = Buffer.from(body);
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= CLIENT_MASK[i % 4];
  return Buffer.concat([head, Buffer.from(CLIENT_MASK), masked]);
}

/** 上游帧不带掩码。 */
function serverFrame(text) {
  const body = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(body.length < 126 ? 2 : 4);
  head[0] = 0x81;
  if (body.length < 126) {
    head[1] = body.length;
  } else {
    head[1] = 126;
    head.writeUInt16BE(body.length, 2);
  }
  return Buffer.concat([head, body]);
}

/** 升级后先等 101、再发帧：head 里的字节不会再触发 data 事件，扫不到就不能当证据。 */
function probeUpgrade(port, { rawPath = '/ws', headers = {}, frames = [], settleMs = 400 } = {}) {
  return new Promise((resolve) => {
    const state = { data: Buffer.alloc(0) };
    let sent = false;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(state);
    };
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        [
          `GET ${rawPath} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          '',
          '',
        ].join('\r\n'),
      );
    });
    sock.on('data', (chunk) => {
      state.data = Buffer.concat([state.data, chunk]);
      if (sent || !state.data.includes(Buffer.from('101 Switching Protocols'))) return;
      sent = true;
      for (const frame of frames) sock.write(frame);
      setTimeout(finish, settleMs);
    });
    sock.on('close', finish);
    sock.on('error', finish);
    sock.setTimeout(4000, finish);
  });
}

function b64url(s) {
  return Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const fileUrl = (absPath) => `/gw/file/${b64url(absPath)}`;
const cardUrl = (dir) => `/gw/card/${b64url(dir)}/`;

/* ---- 夹具 ---- */

let tmpRoot;
let hanaHome;
let sessionFiles;
let cardDir;
let okPng;
let upstream;
let upstreamPort;
let mainGw;
const children = [];
const upstreamHits = [];
const authCalls = [];
const upgradeHits = [];
/** 升级后的裸 socket 不在 http.Server 的连接表里，收尾得自己记着。 */
const upgradedSockets = new Set();
let echoHeaders = null;
let logoutCalls = 0;
let redirectLocation = '';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function makeFixtures() {
  await fsp.mkdir(ARTIFACTS_ROOT, { recursive: true });
  tmpRoot = await fsp.mkdtemp(path.join(ARTIFACTS_ROOT, 'gateway-boundary-'));
  hanaHome = path.join(tmpRoot, 'hana-home');
  sessionFiles = path.join(hanaHome, 'session-files');
  await fsp.mkdir(sessionFiles, { recursive: true });
  await fsp.mkdir(path.join(hanaHome, 'uploads'), { recursive: true });
  await fsp.mkdir(path.join(hanaHome, 'attachments'), { recursive: true });

  cardDir = path.join(sessionFiles, 'card');
  await fsp.mkdir(cardDir, { recursive: true });
  await fsp.writeFile(path.join(cardDir, 'index.html'), '<!doctype html><h1>BOUNDARY_CARD</h1>');
  okPng = path.join(sessionFiles, 'ok.png');
  await fsp.writeFile(okPng, TINY_PNG);
}

async function startUpstream() {
  upstream = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    upstreamHits.push({ method: req.method, pathname: url.pathname, headers: req.headers });

    if (url.pathname === '/api/web-auth/session') {
      authCalls.push(req.headers.cookie || '');
      const authenticated = String(req.headers.cookie || '').includes(VALID_COOKIE);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ authenticated, principal: authenticated ? { kind: 'local_user' } : null }));
      return;
    }
    if (url.pathname === '/api/web-auth/logout' && req.method === 'POST') {
      logoutCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname === '/api/sessions/new' || url.pathname === '/api/sessions/new-detached') {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"error":"insufficient_scope","reason":"insufficient_capability"}');
      return;
    }
    if (WORKSPACE_CONTENT_PATHS.includes(url.pathname)) {
      if (url.searchParams.get('redirect') === '304') {
        res.writeHead(304, { location: redirectLocation, 'cache-control': 'public, max-age=60' });
        res.end();
        return;
      }
      if (url.searchParams.get('redirect') === '1') {
        res.writeHead(302, {
          location: redirectLocation,
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'leak=should-not-follow; Path=/',
        });
        res.end('<html><body>UPSTREAM_REDIRECT</body></html>');
        return;
      }
      const kind = url.searchParams.get('kind') || 'html';
      const isSvg = kind === 'svg';
      res.writeHead(200, {
        'content-type': isSvg ? 'image/svg+xml' : 'text/html; charset=utf-8',
        'content-disposition': isSvg ? 'inline; filename="../../evil.svg"' : 'inline; filename="preview.html"',
        'cache-control': 'public, max-age=3600',
        'x-content-type-options': 'sniff',
        'content-security-policy': "default-src *",
        'x-mock-upstream': 'yes',
      });
      res.end(isSvg ? '<svg xmlns="http://www.w3.org/2000/svg"><text>SVG</text></svg>' : '<html><body>HTML</body></html>');
      return;
    }
    if (url.pathname === '/api/doc') {
      const kind = url.searchParams.get('kind') || 'html';
      const meta = {
        html: ['text/html; charset=utf-8', '<html><body>DOC</body></html>'],
        xhtml: ['application/xhtml+xml; charset=utf-8', '<html xmlns="http://www.w3.org/1999/xhtml"><body>DOC</body></html>'],
        svg: ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><text>DOC</text></svg>'],
        json: ['application/json; charset=utf-8', '{"ok":true}'],
        png: ['image/png', 'PNG'],
      }[kind] || ['application/octet-stream', 'X'];
      const active = kind === 'html' || kind === 'svg';
      res.writeHead(200, {
        'content-type': meta[0],
        'content-disposition': 'inline; filename="doc.' + kind + '"',
        'cache-control': 'public, max-age=60',
        'x-content-type-options': 'sniff',
        'content-security-policy': "default-src *",
      });
      res.end(active ? meta[1] : meta[1]);
      return;
    }
    if (url.pathname === '/mobile/api/resource/raw') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-disposition': 'inline; filename="mobile-raw.html"',
        'cache-control': 'public, max-age=60',
      });
      res.end('<html><body>MOBILE_RAW</body></html>');
      return;
    }
    if (url.pathname === '/api/cookie') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'set-cookie': [
          'cookie_a=1; HttpOnly; SameSite=Lax; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT',
          'cookie_b=2; sEcUrE; Path=/',
        ],
      });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname === '/api/card-host/tools/invoke') {
      const delay = Math.max(0, Number(url.searchParams.get('delay')) || 0);
      const timer = setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"ok":true}');
      }, delay);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    if (url.pathname === '/api/echo' && req.method === 'POST') {
      echoHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname === '/api/other-redirect') {
      res.writeHead(302, {
        location: redirectLocation,
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=60',
      });
      res.end('<html><body>OTHER_REDIRECT</body></html>');
      return;
    }
    if (url.pathname === '/api/web-auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  upstream.on('upgrade', (req, socket) => {
    upgradeHits.push({ url: req.url, headers: req.headers });
    upgradedSockets.add(socket);
    socket.on('close', () => upgradedSockets.delete(socket));
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: test\r\n' +
        '\r\n',
    );
    // 只有显式 echo=1 的连接才保持并回帧；其余照旧写完 101 就收尾（老用例不变）。
    if (!String(req.url || '').includes('echo=1')) {
      socket.end();
      return;
    }
    socket.on('error', () => {});
    const isCall = String(req.url || '').startsWith('/ws/call');
    const marker = isCall ? 'UPSTREAM_CALL_MARKER' : 'UPSTREAM_CHAT_MARKER';
    socket.write(serverFrame(JSON.stringify({ type: 'call_ready', text: marker })));
    let received = 0;
    socket.on('data', (chunk) => {
      if (socket.destroyed) return;
      received += chunk.length;
      socket.write(serverFrame(JSON.stringify({ type: 'call_ack', bytes: received })));
    });
  });

  upstreamPort = await listen(upstream);
  // 即使本测试的 mock 身份不是 owner，也隔离一个伪 server-info，
  // 防止未来误把该身份判成 owner 时读到真实 ~/.hanako。
  await fsp.writeFile(
    path.join(hanaHome, 'server-info.json'),
    JSON.stringify({
      pid: process.pid,
      port: upstreamPort,
      token: 'FAKE_BOUNDARY_OWNER_TOKEN',
      serverId: 'boundary-server',
      serverNodeId: 'boundary-node',
      studioId: 'boundary-studio',
      userId: 'boundary-owner',
    }),
    { mode: 0o600 },
  );
}

function gatewayEnv({ port, overrides = {}, omitHost = false }) {
  const env = {
    ...process.env, HANA_GATEWAY_LOG: 'off',
    HANA_HOME: hanaHome,
    HANA_UPSTREAM_HOST: '127.0.0.1',
    HANA_UPSTREAM_PORT: String(upstreamPort),
    HANA_GW_PORT: String(port),
    HANA_GW_HOST: '127.0.0.1',
    HANA_GW_AUTH_MODE: 'upstream',
    HANA_GW_LOG_WS: '',
  };
  for (const key of [
    'HANA_GW_ALLOW_INSECURE_LAN',
    'HANA_GW_ALLOWED_ORIGINS',
    'HANA_GW_TLS_CERT_FILE',
    'HANA_GW_TLS_KEY_FILE',
    'HANA_GW_CARD_TOKEN_TTL_MS',
    'HANA_GW_CARD_TOKEN_MAX',
    'HANA_GW_CARD_HOST_TOOL_IDLE_MS',
  ]) {
    delete env[key];
  }
  if (omitHost) delete env.HANA_GW_HOST;
  Object.assign(env, overrides);
  return env;
}

async function startGateway({ overrides = {}, omitHost = false, timeoutMs = 10_000 } = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [GATEWAY], {
    env: gatewayEnv({ port, overrides, omitHost }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => {
    log += c.toString('utf8');
  });
  child.stderr.on('data', (c) => {
    log += c.toString('utf8');
  });
  children.push(child);
  try {
    await waitTcp(port, timeoutMs);
  } catch (err) {
    throw new Error(`${err.message}\n${log}`);
  }
  return { port, child, log: () => log };
}

function waitExit(child, timeoutMs = 8000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode, log: '' });
      return;
    }
    let timer = null;
    const finish = (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code, signal, log: '' });
    };
    child.once('exit', finish);
    timer = setTimeout(() => {
      child.kill();
      finish(null, 'TIMEOUT');
    }, timeoutMs);
  });
}

async function startFailingGateway({ overrides = {}, omitHost = false } = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [GATEWAY], {
    env: gatewayEnv({ port, overrides, omitHost }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => {
    log += c.toString('utf8');
  });
  child.stderr.on('data', (c) => {
    log += c.toString('utf8');
  });
  const result = await waitExit(child);
  return { ...result, log };
}

async function teardown() {
  for (const child of children) {
    if (child.exitCode === null) child.kill();
  }
  if (upstream) {
    // echo=1 的升级连接是长连接：不主动断就永远不关，upstream.close 的回调也永远不会来
    // （表现为退出时的 unsettled top-level await）。升级后的裸 socket 不在 http.Server 的
    // 连接表里，closeAllConnections() 盖不到，必须自己记一份。
    for (const sock of upgradedSockets) sock.destroy();
    upgradedSockets.clear();
    upstream.closeAllConnections?.();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000);
      upstream.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  // 保留 tests/artifacts 下的夹具，不递归删除。
  console.log(`artifacts kept at ${tmpRoot}`);
}

function originFor(port) {
  return `http://127.0.0.1:${port}`;
}

function post(port, rawPath, { origin, cookie, headers = {}, body = '{}' } = {}) {
  const h = { ...headers };
  if (origin !== undefined) h.origin = origin;
  if (cookie) h.cookie = cookie;
  return request(port, rawPath, { method: 'POST', headers: h, body });
}

function hitsTo(pathname, method) {
  return upstreamHits.filter((hit) => hit.pathname === pathname && (!method || hit.method === method));
}

/* ---- 用例 ---- */

const tests = [];
function t(name, fn) {
  tests.push([name, fn]);
}

t('纯策略：非 loopback 明文必须显式 opt-in', () => {
  assert.equal(isWriteMethod('POST'), true);
  assert.equal(isWriteMethod('OPTIONS'), false);
  assert.equal(isWsPath('/ws?x=1'), true);
  assert.equal(isWsPath('/ws/'), false);
  assert.equal(isCreateSessionPath('/api/sessions/new?x=1'), true);
  assert.equal(isLogoutPath('/api/web-auth/logout'), true);
  assert.equal(isWorkspaceContentPath('/api/mobile/workspace/content?path=a.html'), true);
  assert.equal(isWorkspaceContentPath('/api/workspace/content?path=a.html'), true);
  assert.equal(isWorkspaceContentPath('/api/mobile/workbench/content?path=a.html'), true);
  assert.equal(isWorkspaceContentPath('/api/workbench/content?path=a.html'), true);
  assert.equal(isWorkspaceContentPath('/api/mobile/workspace/content/extra'), false);
  assert.equal(isWorkspaceContentPath('/api/workspace/content-extra'), false);

  assert.deepEqual(evaluateBindPolicy({ host: '0.0.0.0' }), { ok: false, insecureLan: false });
  assert.deepEqual(evaluateBindPolicy({ host: '0.0.0.0', allowInsecureLan: true }), {
    ok: true,
    insecureLan: true,
  });
  assert.equal(evaluateBindPolicy({ host: '0.0.0.0', tls: true }).ok, true);
  assert.equal(isAllowedOrigin({ origin: originFor(24000), host: '127.0.0.1:24000', scheme: 'http' }), true);
  assert.equal(isAllowedOrigin({ origin: 'https://127.0.0.1:24000', host: '127.0.0.1:24000', scheme: 'http' }), false);
  assert.equal(isAllowedOrigin({ origin: 'null', host: '127.0.0.1:24000', scheme: 'http' }), false);
  assert.equal(parseAllowedOrigins('http://allowed.example').has('http://allowed.example'), true);

  const stripped = sanitizeUpstreamHeaders({
    authorization: 'Bearer attacker',
    'x-forwarded-for': '1.2.3.4',
    forwarded: 'for=1.2.3.4',
    'x-hana-input-draft-owner': 'bad',
    cookie: VALID_COOKIE,
    host: 'old',
  });
  assert.deepEqual(stripped, { cookie: VALID_COOKIE });
});

t('默认绑定 127.0.0.1，URL 显示实际 scheme', async () => {
  const gw = await startGateway({ omitHost: true });
  const log = gw.log();
  assert.match(log, /gateway listening on http:\/\/127\.0\.0\.1:/);
  const res = await request(gw.port, '/index.html');
  assert.equal(res.status, 200);
});

t('非 loopback + 明文未 opt-in：启动失败且提示开关', async () => {
  const result = await startFailingGateway({ overrides: { HANA_GW_HOST: '0.0.0.0' } });
  assert.notEqual(result.code, 0, `应启动失败：${result.log}`);
  assert.match(result.log, /HANA_GW_ALLOW_INSECURE_LAN=1/);
});

t('TLS 只配置一半：启动失败不降级', async () => {
  const result = await startFailingGateway({
    overrides: { HANA_GW_TLS_CERT_FILE: path.join(tmpRoot, 'missing.crt') },
  });
  assert.notEqual(result.code, 0, `应启动失败：${result.log}`);
  assert.match(result.log, /must both be set/);
});

t('TLS 证书坏：启动失败不降级', async () => {
  const cert = path.join(tmpRoot, 'bad.crt');
  const key = path.join(tmpRoot, 'bad.key');
  await fsp.writeFile(cert, 'not a certificate');
  await fsp.writeFile(key, 'not a key');
  const result = await startFailingGateway({
    overrides: {
      HANA_GW_TLS_CERT_FILE: cert,
      HANA_GW_TLS_KEY_FILE: key,
    },
  });
  assert.notEqual(result.code, 0, `应启动失败：${result.log}`);
  assert.match(result.log, /failed to create server|failed to read TLS/i);
});

t('写请求缺省 / null / 跨源 / 错 scheme 的 Origin 都拒绝', async () => {
  const cases = [
    ['缺省', undefined],
    ['null', 'null'],
    ['跨源', 'http://evil.example'],
    ['错 scheme', originFor(mainGw.port).replace('http://', 'https://')],
  ];
  for (const [label, origin] of cases) {
    const before = upstreamHits.length;
    const res = await post(mainGw.port, '/api/web-auth/login', { origin });
    assert.equal(res.status, 403, `${label} 应拒绝，实际 ${res.status}`);
    assert.equal(upstreamHits.length, before, `${label} 不应访问上游`);
  }
});

t('同源写请求放行，且不带 owner', async () => {
  const res = await post(mainGw.port, '/api/web-auth/login', { origin: originFor(mainGw.port) });
  assert.equal(res.status, 200);
  const hit = hitsTo('/api/web-auth/login', 'POST').at(-1);
  assert.ok(hit, '应命中上游');
  assert.equal(hit.headers.authorization, undefined, '不得注入 owner/bearer');
  assert.equal(hit.headers.cookie, undefined, '登录请求本来没有 Cookie');
});

t('显式 HANA_GW_ALLOWED_ORIGINS 放行跨源写', async () => {
  const gw = await startGateway({ overrides: { HANA_GW_ALLOWED_ORIGINS: 'http://allowed.example' } });
  const res = await post(gw.port, '/api/web-auth/login', { origin: 'http://allowed.example' });
  assert.equal(res.status, 200);
  assert.equal(hitsTo('/api/web-auth/login', 'POST').length > 0, true);
});

t('未登录新建会话：先 401，不访问上游', async () => {
  const before = hitsTo('/api/sessions/new', 'POST').length;
  const res = await post(mainGw.port, '/api/sessions/new', { origin: originFor(mainGw.port) });
  assert.equal(res.status, 401);
  assert.equal(res.body, 'unauthorized');
  assert.equal(hitsTo('/api/sessions/new', 'POST').length, before, '不应把未登录请求发给上游');
});

t('合法登录后上游 403 原样透传，仍不注入 owner', async () => {
  const before = hitsTo('/api/sessions/new', 'POST').length;
  const res = await post(mainGw.port, '/api/sessions/new', {
    origin: originFor(mainGw.port),
    cookie: VALID_COOKIE,
  });
  assert.equal(res.status, 403);
  assert.equal(res.body, '{"error":"insufficient_scope","reason":"insufficient_capability"}');
  assert.equal(hitsTo('/api/sessions/new', 'POST').length, before + 1);
  const hit = hitsTo('/api/sessions/new', 'POST').at(-1);
  assert.equal(hit.headers.authorization, undefined, '不得注入 owner bearer');
  assert.equal(hit.headers.cookie, VALID_COOKIE, '必须保留客户端 Cookie');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!mainGw.log().includes('insufficient_capability'), '错误响应正文不得写进日志');
});

t('伪造转发头 / Authorization / X-Hana 头在转发前被剔除', async () => {
  const res = await post(mainGw.port, '/api/echo', {
    origin: originFor(mainGw.port),
    cookie: VALID_COOKIE,
    headers: {
      authorization: 'Bearer attacker',
      'x-forwarded-for': '1.2.3.4',
      'x-forwarded-proto': 'https',
      forwarded: 'for=1.2.3.4',
      'x-real-ip': '1.2.3.4',
      'x-hana-input-draft-owner': 'attacker',
      'x-http-method-override': 'DELETE',
    },
  });
  assert.equal(res.status, 200);
  assert.ok(echoHeaders, '应命中 echo');
  for (const name of [
    'authorization',
    'x-forwarded-for',
    'x-forwarded-proto',
    'forwarded',
    'x-real-ip',
    'x-hana-input-draft-owner',
    'x-http-method-override',
  ]) {
    assert.equal(echoHeaders[name], undefined, `${name} 不应到达上游`);
  }
  assert.equal(echoHeaders.cookie, VALID_COOKIE, 'Cookie 必须保留');
  assert.match(echoHeaders.host, /^127\.0\.0\.1:/, 'Host 应改写为上游地址');
});

t('GET/HEAD/OPTIONS 不要求写 Origin，按只读路径处理', async () => {
  const get = await request(mainGw.port, '/index.html');
  assert.equal(get.status, 200);

  const head = await request(mainGw.port, '/index.html', { method: 'HEAD' });
  assert.equal(head.status, 200);

  const options = await request(mainGw.port, '/api/echo', { method: 'OPTIONS' });
  assert.equal(options.status, 404, 'OPTIONS 应正常到上游，而不是被 Origin 保护拦成 403');
});

t('工作区 content 四个宿主别名：HTML/SVG 强制附件下载与安全响应头，HEAD 同样生效', async () => {
  const csp = "sandbox; default-src 'none'; frame-ancestors 'none'";
  for (const pathname of WORKSPACE_CONTENT_PATHS) {
    for (const kind of ['html', 'svg']) {
      for (const method of ['GET', 'HEAD']) {
        const res = await request(mainGw.port, `${pathname}?kind=${kind}&path=evil.${kind}`, { method });
        assert.equal(res.status, 200, `${method} ${pathname} ${kind} 应成功`);
        assert.match(res.headers['content-type'], kind === 'svg' ? /^image\/svg\+xml/ : /^text\/html/);
        assert.match(res.headers['content-disposition'] || '', /^attachment(?:;|$)/);
        assert.ok(!String(res.headers['content-disposition']).toLowerCase().includes('inline'), '不得保留 inline');
        assert.ok(!String(res.headers['content-disposition']).includes('..'), 'filename 不得含 ..');
        assert.ok(!String(res.headers['content-disposition']).includes('/'), 'filename 不得含路径分隔符');
        if (kind === 'html') assert.ok(String(res.headers['content-disposition']).includes('preview.html'));
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.equal(res.headers['content-security-policy'], csp);
        if (method === 'HEAD') assert.equal(res.body, '', 'HEAD 不应返回正文');
      }
    }
  }
});

t('任意 /api 文档响应：HTML/XHTML/SVG 强制下载，JSON/普通图片不改', async () => {
  const genericCsp = "sandbox; default-src 'none'";
  for (const kind of ['html', 'xhtml', 'svg']) {
    for (const method of ['GET', 'HEAD']) {
      const res = await request(mainGw.port, `/api/doc?kind=${kind}`, { method });
      assert.equal(res.status, 200, `${method} ${kind} 应成功`);
      assert.match(res.headers['content-disposition'] || '', /^attachment(?:;|$)/);
      assert.ok(!String(res.headers['content-disposition']).toLowerCase().includes('inline'));
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['content-security-policy'], genericCsp);
      if (method === 'HEAD') assert.equal(res.body, '');
    }
  }

  for (const kind of ['json', 'png']) {
    const res = await request(mainGw.port, `/api/doc?kind=${kind}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-disposition'], `inline; filename="doc.${kind}"`, `${kind} 的 disposition 不应被改`);
    assert.equal(res.headers['cache-control'], 'public, max-age=60', `${kind} 的缓存不应被改`);
    assert.equal(res.headers['x-content-type-options'], 'sniff', `${kind} 的 nosniff 不应被加`);
    assert.equal(res.headers['content-security-policy'], 'default-src *', `${kind} 的 CSP 不应被改`);
  }
});

t('/mobile/api active document 也走同一 isApiPath 下载边界', async () => {
  const genericCsp = "sandbox; default-src 'none'";
  for (const method of ['GET', 'HEAD']) {
    const res = await request(mainGw.port, '/mobile/api/resource/raw', { method });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(res.headers['content-disposition'] || '', /^attachment(?:;|$)/);
    assert.ok(!String(res.headers['content-disposition']).toLowerCase().includes('inline'));
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['content-security-policy'], genericCsp);
    if (method === 'HEAD') assert.equal(res.body, '');
  }
});

t('HTTPS Set-Cookie helper：逐条补 Secure，保留属性，数组不拆分', () => {
  const cookieA = 'cookie_a=1; HttpOnly; SameSite=Lax; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT';
  const cookieB = 'cookie_b=2; sEcUrE; Path=/';
  const original = [cookieA, cookieB];
  const secured = secureSetCookieHeaders(original, { secure: true });
  assert.deepEqual(secured, [`${cookieA}; Secure`, cookieB]);
  assert.equal(secured.length, 2, '多 cookie 数组不能合并或按逗号拆分');
  assert.equal(secured[1], cookieB, '已有 Secure（大小写不敏感）不得重复');

  assert.deepEqual(secureSetCookieHeaders(original, { secure: false }), original);
  assert.equal(
    secureSetCookieHeaders('cookie_a=1; Path=/, cookie_b=2', { secure: true }),
    'cookie_a=1; Path=/, cookie_b=2; Secure',
    '字符串输入也不能按逗号拆分',
  );
  assert.equal(secureSetCookieHeaders('cookie_a=1; Path=/;', { secure: true }), 'cookie_a=1; Path=/; Secure');
});

t('HTTP 网关不因 X-Forwarded-Proto 给上游 Set-Cookie 加 Secure', async () => {
  const res = await request(mainGw.port, '/api/cookie', {
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.headers['set-cookie'], [
    'cookie_a=1; HttpOnly; SameSite=Lax; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT',
    'cookie_b=2; sEcUrE; Path=/',
  ]);
});

t('session-files upload 走上传超时，非上传路径不借光', () => {
  // 1.6.25 闲聊主动发图/发文件走的就是这条：keep-alive 长传不能被 60s idle 掐掉。
  assert.equal(
    upstreamIdleTimeoutFor('/api/session-files/upload?sessionId=s1&name=a.pdf&type=application/pdf&size=12'),
    300_000,
  );
  assert.equal(upstreamIdleTimeoutFor('/api/session-files/upload'), 300_000);
  // 相邻路径不得借走长超时
  assert.equal(upstreamIdleTimeoutFor('/api/session-files/upload/extra'), 60_000);
  assert.equal(upstreamIdleTimeoutFor('/api/session-files/content'), 60_000);
  assert.equal(upstreamIdleTimeoutFor('/api/session-files'), 60_000);
  // 策略参数可注入
  assert.equal(upstreamIdleTimeoutFor('/api/session-files/upload', { uploadMs: 500 }), 500);
  assert.equal(upstreamIdleTimeoutFor('/api/session-files/upload', { defaultMs: 500 }), 300_000);

  // 编码别名：上游会自己解，网关认不出来就等于绕过
  assert.equal(isEncodedAliasOfProtectedPath('/api/session-files/%75pload'), true);
  assert.equal(isEncodedAliasOfProtectedPath('/api/session-files/uplo%61d'), true);
  assert.equal(isEncodedAliasOfProtectedPath('/api/session-files/upload'), false);
});

t('card-host tools invoke 使用独立 timeout 策略，其它路径仍 60s', () => {
  assert.equal(upstreamIdleTimeoutFor('/api/card-host/tools/invoke'), 160_000);
  assert.equal(upstreamIdleTimeoutFor('/api/card-host/tools/invoke?x=1'), 160_000);
  assert.equal(upstreamIdleTimeoutFor('/api/card-host/tools/invoke/extra'), 60_000);
  assert.equal(upstreamIdleTimeoutFor('/api/chat'), 60_000);
  assert.equal(upstreamIdleTimeoutFor('/mobile/api/card-host/tools/invoke'), 60_000);
  assert.equal(upstreamIdleTimeoutFor('/api/card-host/tools/invoke', { toolInvokeMs: 300 }), 300);
  assert.equal(upstreamIdleTimeoutFor('/api/chat', { toolInvokeMs: 300 }), 60_000);
});

t('card-host tools invoke 慢调用：短配置验证独立 idle timeout，不真等 160 秒', async () => {
  const gw = await startGateway({ overrides: { HANA_GW_CARD_HOST_TOOL_IDLE_MS: '250' } });
  const started = Date.now();
  const res = await request(gw.port, '/api/card-host/tools/invoke?delay=800', { timeout: 5000 });
  const elapsed = Date.now() - started;
  assert.equal(res.status, 502, '慢调用应在独立 idle timeout 后失败');
  assert.ok(elapsed < 2000, `不应等待默认 160 秒（实际 ${elapsed}ms）`);
});

t('workspace content 上游 3xx：502 download_redirect_blocked，不复制或跟随 Location，也不外联', async () => {
  const externalHits = [];
  const external = http.createServer((req, res) => {
    externalHits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('external-hit');
  });
  const externalPort = await listen(external);
  const externalLocation = `http://127.0.0.1:${externalPort}/external-cookie-leak`;
  redirectLocation = externalLocation;
  try {
    for (const pathname of WORKSPACE_CONTENT_PATHS) {
      const res = await request(mainGw.port, `${pathname}?redirect=1`);
      assert.equal(res.status, 502, `${pathname} 3xx 应转换为 502`);
      assert.equal(res.headers.location, undefined, '失败响应不能带 Location');
      assert.equal(res.headers['set-cookie'], undefined, '不能复制上游 Set-Cookie');
      assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.deepEqual(JSON.parse(res.body), { error: 'download_redirect_blocked' });
    }

    const followHitsBefore = upstreamHits.filter((h) => h.pathname === '/api/other-redirect').length;
    redirectLocation = `http://127.0.0.1:${mainGw.port}/api/other-redirect`;
    const sameOrigin = await request(mainGw.port, '/api/workspace/content?redirect=1');
    assert.equal(sameOrigin.status, 502, '同源 Location 也必须拒绝');
    assert.equal(sameOrigin.headers.location, undefined);
    assert.equal(
      upstreamHits.filter((h) => h.pathname === '/api/other-redirect').length,
      followHitsBefore,
      '不能跟随同源 Location',
    );
    redirectLocation = externalLocation;

    const notModified = await request(mainGw.port, '/api/workspace/content?redirect=304');
    assert.equal(notModified.status, 502, '304 同样按失败处理');
    assert.equal(notModified.headers.location, undefined);

    const other = await request(mainGw.port, '/api/other-redirect');
    assert.equal(other.status, 302, '其它 API 3xx 行为不能被改');
    assert.equal(other.headers.location, redirectLocation);
    assert.equal(other.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(other.headers['cache-control'], 'public, max-age=60');
    assert.equal(other.headers['content-disposition'], undefined, '其它 API 重定向不应被改成下载');
    assert.equal(other.headers['content-security-policy'], undefined, '其它 API 重定向头不应被改');

    await sleep(100);
    assert.deepEqual(externalHits, [], '网关不能请求 Location 目标');
  } finally {
    await new Promise((resolve) => external.close(resolve));
  }
});

t('WS 错路径：拒绝且不碰上游', async () => {
  const beforeAuth = authCalls.length;
  const beforeUpgrade = upgradeHits.length;
  const res = await rawUpgrade(mainGw.port, {
    rawPath: '/not-ws?x=1',
    headers: { Origin: originFor(mainGw.port), Cookie: VALID_COOKIE },
  });
  assert.equal(statusOf(res), 404);
  assert.equal(authCalls.length, beforeAuth);
  assert.equal(upgradeHits.length, beforeUpgrade);
});

t('WS 无 Cookie：401 且不连上游 WS', async () => {
  const beforeAuth = authCalls.length;
  const beforeUpgrade = upgradeHits.length;
  const res = await rawUpgrade(mainGw.port, {
    rawPath: '/ws',
    headers: { Origin: originFor(mainGw.port) },
  });
  assert.equal(statusOf(res), 401);
  assert.equal(authCalls.length, beforeAuth, '无 Cookie 不应发起 session 查询');
  assert.equal(upgradeHits.length, beforeUpgrade);
});

t('WS 坏 Origin：403 且不连上游 WS', async () => {
  const beforeAuth = authCalls.length;
  const beforeUpgrade = upgradeHits.length;
  const res = await rawUpgrade(mainGw.port, {
    rawPath: '/ws',
    headers: { Origin: 'http://evil.example', Cookie: VALID_COOKIE },
  });
  assert.equal(statusOf(res), 403);
  assert.equal(authCalls.length, beforeAuth, '坏 Origin 不应触发 session 查询');
  assert.equal(upgradeHits.length, beforeUpgrade);
});

t('WS /ws?query + Cookie + 同源 Origin：升级，且头被清理', async () => {
  const beforeUpgrade = upgradeHits.length;
  const res = await rawUpgrade(mainGw.port, {
    rawPath: '/ws?client=mobile',
    headers: {
      Origin: originFor(mainGw.port),
      Cookie: VALID_COOKIE,
      Authorization: 'Bearer attacker',
      'X-Forwarded-For': '1.2.3.4',
      'X-Hana-Input-Draft-Owner': 'attacker',
    },
  });
  assert.equal(statusOf(res), 101);
  assert.equal(upgradeHits.length, beforeUpgrade + 1);
  const hit = upgradeHits.at(-1);
  assert.equal(hit.headers.authorization, undefined);
  assert.equal(hit.headers['x-forwarded-for'], undefined);
  assert.equal(hit.headers['x-hana-input-draft-owner'], undefined);
  assert.equal(hit.headers.cookie, VALID_COOKIE);
});

t('纯策略：WS 只放行精确 /ws 与 /ws/call，尾部斜杠与编码别名不放行', () => {
  for (const rawPath of ['/ws', '/ws?x=1', '/ws/call', '/ws/call?a=1']) {
    assert.equal(isWsPath(rawPath), true, `${rawPath} 应放行`);
  }
  for (const rawPath of ['/ws/', '/ws/call/', '/ws/speech', '/ws/call/extra', '/ws%2fcall', '/ws%2Fcall']) {
    assert.equal(isWsPath(rawPath), false, `${rawPath} 必须拒绝`);
  }

  assert.equal(isCallWsPath('/ws/call'), true);
  assert.equal(isCallWsPath('/ws/call?a=1'), true);
  assert.equal(isCallWsPath('/ws'), false);
  assert.equal(isCallWsPath('/ws/call/'), false);
  assert.equal(isCallWsPath('/ws/call/extra'), false);
  assert.equal(isCallWsPath('/ws%2fcall'), false);
});

t('WS /ws/call：无认证 401、坏 Origin 403，都不连上游 WS', async () => {
  const beforeAuth = authCalls.length;
  const beforeUpgrade = upgradeHits.length;

  const noAuth = await rawUpgrade(mainGw.port, {
    rawPath: '/ws/call',
    headers: { Origin: originFor(mainGw.port) },
  });
  assert.equal(statusOf(noAuth), 401, '无 Cookie 的 /ws/call 必须 401');

  const badOrigin = await rawUpgrade(mainGw.port, {
    rawPath: '/ws/call',
    headers: { Origin: 'http://evil.example', Cookie: VALID_COOKIE },
  });
  assert.equal(statusOf(badOrigin), 403, '坏 Origin 的 /ws/call 必须 403');

  assert.equal(authCalls.length, beforeAuth, '两条拒绝都不得发起 session 查询');
  assert.equal(upgradeHits.length, beforeUpgrade, '两条拒绝都不得连上游 WS');
});

t('WS /ws/call：同源 + Cookie 升级 101，原始 query 与头清理照旧', async () => {
  const beforeUpgrade = upgradeHits.length;
  const res = await rawUpgrade(mainGw.port, {
    rawPath: '/ws/call?call=1',
    headers: {
      Origin: originFor(mainGw.port),
      Cookie: VALID_COOKIE,
      Authorization: 'Bearer attacker',
      'X-Forwarded-For': '1.2.3.4',
    },
  });
  assert.equal(statusOf(res), 101);
  assert.equal(upgradeHits.length, beforeUpgrade + 1);
  const hit = upgradeHits.at(-1);
  assert.equal(hit.url, '/ws/call?call=1', 'query 必须原样带给上游');
  assert.equal(hit.headers.authorization, undefined, 'Authorization 必须在转发前剥掉');
  assert.equal(hit.headers['x-forwarded-for'], undefined);
  assert.equal(hit.headers.cookie, VALID_COOKIE, 'Cookie 必须保留');
});

t('WS 拒绝 /ws/、/ws/call/、/ws/speech、/ws/call/extra、/ws%2fcall：不碰上游', async () => {
  const beforeAuth = authCalls.length;
  const beforeUpgrade = upgradeHits.length;
  for (const rawPath of ['/ws/', '/ws/call/', '/ws/speech', '/ws/call/extra', '/ws%2fcall']) {
    const res = await rawUpgrade(mainGw.port, {
      rawPath,
      headers: { Origin: originFor(mainGw.port), Cookie: VALID_COOKIE },
    });
    assert.equal(statusOf(res), 404, `${rawPath} 必须 404`);
  }
  assert.equal(authCalls.length, beforeAuth, '拒绝的升级路径不得发起 session 查询');
  assert.equal(upgradeHits.length, beforeUpgrade, '拒绝的升级路径不得连上游 WS');
});

t('WS 帧日志全开时 /ws/call 的语音正文仍不落盘（/ws 对照组照记）', async () => {
  const logDir = path.join(tmpRoot, 'ws-body-logs');
  await fsp.mkdir(logDir, { recursive: true });
  const gw = await startGateway({
    overrides: {
      // gatewayEnv 默认 HANA_GATEWAY_LOG=off：帧日志挂在整开关下面，这里要显式打开。
      HANA_GATEWAY_LOG: '',
      HANA_GW_LOG_WS: '1',
      HANA_GW_LOG_WS_BODY: '1',
      HANA_GATEWAY_LOG_DIR: logDir,
    },
  });

  const callSecret = 'CALL_AUDIO_SECRET_9f31';
  const chatSecret = 'CHAT_BODY_SECRET_7a20';

  const call = await probeUpgrade(gw.port, {
    rawPath: '/ws/call?echo=1',
    headers: { Origin: originFor(gw.port), Cookie: VALID_COOKIE },
    frames: [clientFrame(JSON.stringify({ type: 'audio', data: callSecret }))],
    settleMs: 500,
  });
  const callText = call.data.toString('utf8');
  assert.match(callText, /101 Switching Protocols/, '/ws/call 应完成升级');
  assert.ok(callText.includes('UPSTREAM_CALL_MARKER'), '上游帧必须透传给客户端（s2c 方向）');
  assert.ok(callText.includes('"type":"call_ack"'), '客户端语音帧必须到达上游（c2s 方向）');

  const chat = await probeUpgrade(gw.port, {
    rawPath: '/ws?echo=1',
    headers: { Origin: originFor(gw.port), Cookie: VALID_COOKIE },
    frames: [clientFrame(JSON.stringify({ type: 'prompt', text: chatSecret }))],
    settleMs: 500,
  });
  const chatText = chat.data.toString('utf8');
  assert.ok(chatText.includes('UPSTREAM_CHAT_MARKER'), '/ws 对照组也应完成双向透传');
  assert.ok(chatText.includes('"type":"call_ack"'));

  // 帧日志是异步落盘的：等它出现再断言，别用固定 sleep 赌 IO。
  const readFramesLog = async () => {
    const files = (await fsp.readdir(logDir).catch(() => [])).filter((name) => name.startsWith('ws-frames-'));
    let text = '';
    for (const name of files) text += await fsp.readFile(path.join(logDir, name), 'utf8');
    return { files, text };
  };
  const deadline = Date.now() + 4000;
  let frames = { files: [], text: '' };
  while (Date.now() < deadline) {
    frames = await readFramesLog();
    if (frames.text.includes(chatSecret)) break;
    await sleep(80);
  }

  assert.ok(frames.files.length > 0, `正文开关全开时应产生 ws-frames 日志，实际：${frames.files.join(',')}`);
  assert.ok(frames.text.includes(chatSecret), '/ws 在正文开关打开时必须记正文（这条对照用来证明开关真的生效）');
  assert.ok(frames.text.includes('UPSTREAM_CHAT_MARKER'), '/ws 的上游正文同样照记');
  assert.equal(frames.text.includes(callSecret), false, `/ws/call 的语音正文不得落盘：${frames.text.slice(0, 400)}`);
  assert.equal(frames.text.includes('UPSTREAM_CALL_MARKER'), false, '/ws/call 的上游语音正文同样不得落盘');
});

t('logout 成功后立即撤销 card token', async () => {
  const nav = await request(mainGw.port, cardUrl(cardDir), { headers: { cookie: VALID_COOKIE } });
  assert.equal(nav.status, 302);
  const location = nav.headers.location;
  assert.ok(location, '应拿到 card token 重定向');

  const logout = await post(mainGw.port, '/api/web-auth/logout', {
    origin: originFor(mainGw.port),
    cookie: VALID_COOKIE,
  });
  assert.equal(logout.status, 200);
  assert.equal(logoutCalls, 1);

  const after = await request(mainGw.port, location);
  assert.equal(after.status, 401, 'logout 后旧 card token 必须立即失效');
});

t('/gw/file 成功响应 no-store', async () => {
  const res = await request(mainGw.port, fileUrl(okPng), { headers: { cookie: VALID_COOKIE } });
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
});

t('/gw/debug/whoami 调试出口已移除', async () => {
  const res = await request(mainGw.port, '/gw/debug/whoami');
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-type'] || ''), /^text\/html/);
  assert.ok(!res.body.includes('no_client_cookie_seen_yet'));
});

/* ---- 运行 ---- */

let bad = 0;
try {
  await makeFixtures();
  await startUpstream();
  mainGw = await startGateway();
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (err) {
      bad += 1;
      console.log(`FAIL  ${name}\n      ${err.message}`);
    }
  }
} catch (err) {
  bad += 1;
  console.log(`FAIL  setup\n      ${err.stack || err.message}`);
} finally {
  await teardown();
}

if (bad) {
  console.log(`\n${bad} 个用例失败`);
  process.exitCode = 1;
}
