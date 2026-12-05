/* gateway/server.mjs 的 /api 路由测试（只测路由，不碰鉴权）
 *
 * 背景：isApiPath 之前直接拿 req.url 做前缀比较，req.url 带着 query，
 * 于是 `/api?x=1`、`/api?` 既不等于 `/api` 也不以 `/api/` 开头，被判成静态资源，
 * 前端拿到的是 index.html 而不是接口响应。
 *
 * 做法：起一个临时 mock upstream 记录收到的 req.url，再 spawn 网关子进程指向它，
 * 从测试进程发请求。用 http.request 的 path 选项而不是 fetch，是因为 URL 解析会把
 * 结尾的 `?` 吃掉——那样 `/api?` 这条用例根本发不出去，测不到缺陷。
 */

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../gateway/local-auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY = path.resolve(__dirname, '..', 'gateway', 'server.mjs');

/* ---- 基础设施 ---- */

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

function request(port, rawPath, { timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: rawPath,
        headers: { connection: 'close' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.setTimeout(timeout, () => req.destroy(new Error(`request timeout: ${rawPath}`)));
    req.on('error', reject);
    req.end();
  });
}

let upstream;
let child;
let gatewayPort;
const hits = [];
let childLog = '';

async function setup() {
  upstream = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, host: req.headers.host });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'x-mock-upstream': 'yes' });
    res.end(JSON.stringify({ url: req.url }));
  });
  await new Promise((resolve, reject) => {
    upstream.once('error', reject);
    upstream.listen(0, '127.0.0.1', resolve);
  });
  const upstreamPort = upstream.address().port;

  gatewayPort = await freePort();
  child = spawn(process.execPath, [GATEWAY], {
    env: {
      ...process.env, HANA_GATEWAY_LOG: 'off',
      // 路由测试不触 owner/卡片路径，但仍显式隔离 HANA_HOME，避免以后误读真实 ~/.hanako。
      HANA_HOME: path.resolve(__dirname, 'artifacts', 'routing-hana-home'),
      HANA_UPSTREAM_HOST: '127.0.0.1',
      HANA_UPSTREAM_PORT: String(upstreamPort),
      HANA_GW_HOST: '127.0.0.1',
      HANA_GW_PORT: String(gatewayPort),
      HANA_GW_AUTH_MODE: 'upstream',
      HANA_GW_LOG_WS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (c) => {
    childLog += c.toString('utf8');
  });
  child.stderr.on('data', (c) => {
    childLog += c.toString('utf8');
  });
  child.once('error', (err) => {
    childLog += `[spawn error] ${err.message}\n`;
  });

  // 等网关可连（不依赖日志文案，轮询 /index.html 即可）
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (Date.now() > deadline) throw new Error(`gateway 未就绪\n${childLog}`);
    try {
      await request(gatewayPort, '/index.html');
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

async function teardown() {
  if (child && child.exitCode === null) {
    child.kill();
  }
  if (upstream) {
    await new Promise((resolve) => upstream.close(resolve));
  }
}

/* ---- 用例 ---- */

const tests = [];
function t(name, fn) {
  tests.push([name, fn]);
}

/** 断言这次请求被转发到 mock upstream，且 query 原样保留。 */
async function assertProxied(rawPath) {
  const before = hits.length;
  const res = await request(gatewayPort, rawPath);
  assert.equal(res.headers['x-mock-upstream'], 'yes', `未被反代（status=${res.status}）`);
  assert.equal(hits.length, before + 1, 'upstream 应恰好收到一次请求');
  assert.equal(JSON.parse(res.body).url, rawPath, 'upstream 收到的 req.url 与客户端一致');
}

/** 断言这次请求没有进反代（走网关静态托管）。 */
async function assertNotProxied(rawPath) {
  const before = hits.length;
  const res = await request(gatewayPort, rawPath);
  assert.equal(res.headers['x-mock-upstream'], undefined, '不应进反代');
  assert.equal(hits.length, before, 'upstream 不应收到请求');
  assert.ok(String(res.headers['content-type'] || '').startsWith('text/html'), '应走静态托管');
}

t('/api（无 query）转发', async () => {
  await assertProxied('/api');
});

t('/api?x=1 转发', async () => {
  await assertProxied('/api?x=1');
});

t('/api?（空 query）转发', async () => {
  await assertProxied('/api?');
});

t('/api/chat?x=1&y=2 转发且 query 保留', async () => {
  await assertProxied('/api/chat?x=1&y=2');
});

t('/mobile/api/chat?x=1 转发', async () => {
  await assertProxied('/mobile/api/chat?x=1');
});

t('/index.html?x=1 不进反代', async () => {
  await assertNotProxied('/index.html?x=1');
});

t('/apiary?x=1 不被前缀误伤', async () => {
  await assertNotProxied('/apiary?x=1');
});

// 文档层不再发 Clear-Site-Data：那个头每次导航都会清掉该源的 HTTP 缓存，
// 而产物名已经跟着内容走、页面本身 no-store，版本切换不靠清缓存，
// 留着它等于每次开页都把 immutable 产物白缓存一遍。
t('HTML 响应不再发 Clear-Site-Data（否则 immutable 会被自己清掉）', async () => {
  const res = await request(gatewayPort, '/');
  assert.equal(res.status, 200, '首页应 200');
  assert.equal(res.headers['clear-site-data'], undefined, '文档层不应再发清缓存指令');
  assert.match(String(res.headers['cache-control'] || ''), /no-store/, '首页仍然必须每次回源');
});

t('JS 响应也不发 Clear-Site-Data（文档层都不发了，脚本更不该有）', async () => {
  const res = await request(gatewayPort, '/app.js');
  assert.equal(res.status, 200, 'app.js 应 200');
  assert.equal(res.headers['clear-site-data'], undefined, '静态脚本不应发清理指令');
});

t('preserves_branch_queries_without_owner_fallback', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-branch-route-'));
  const upstreamHome = path.join(tmpDir, 'upstream-hana-home');
  const localHome = path.join(tmpDir, 'local-hana-home');
  await fsp.mkdir(upstreamHome, { recursive: true });
  await fsp.mkdir(localHome, { recursive: true });

  const FAKE_OWNER_TOKEN = 'FAKE_OWNER_TOKEN_BRANCH_ROUTE';
  const FAKE_LOOPBACK_TOKEN = 'FAKE_LOOPBACK_TOKEN_BRANCH_ROUTE';
  const VALID_COOKIE = 'hana_session=branch-owner-test';
  const ACCOUNT_PRINCIPAL = {
    kind: 'account_user',
    credentialKind: 'user_session',
    authMethod: 'password',
    connectionKind: 'local',
    trustState: 'local',
    serverId: 'server-branch',
    serverNodeId: 'node-branch',
    studioId: 'studio-branch',
    userId: 'account-branch-user',
    scopes: ['chat', 'resources.read', 'studio.owner'],
  };

  const upstreamRecords = [];
  const localRecords = [];
  const extraChildren = [];

  const sendReq = (port, rawPath, { method = 'GET', headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const h = { connection: 'close', ...headers };
    if (body != null) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.setTimeout(8000, () => req.destroy(new Error(`timeout: ${method} ${rawPath}`)));
    req.on('error', reject);
    req.end(body == null ? undefined : body);
  });

  const waitReady = async (port) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      if (Date.now() > deadline) throw new Error(`sub-gateway 未就绪 (port ${port})`);
      try {
        await sendReq(port, '/index.html');
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  };

  const readBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

  const ownerMockUpstream = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/api/web-auth/session') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ authenticated: true, principal: ACCOUNT_PRINCIPAL }));
      return;
    }
    const body = await readBody(req);
    upstreamRecords.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization || null,
      cookie: req.headers.cookie || null,
      body,
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    if (url.pathname === '/api/sessions/new') {
      res.end(JSON.stringify({
        ok: true,
        path: '/tmp/synthetic-new.jsonl',
        sessionId: 'synthetic-new-1',
        agentId: 'agent-1',
        agentName: 'Hana',
      }));
      return;
    }
    res.end(JSON.stringify({ ok: true, path: url.pathname, url: req.url }));
  });

  const localMockUpstream = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/web-auth')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not_found"}');
      return;
    }
    const body = await readBody(req);
    localRecords.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization || null,
      body,
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });

  try {
    await new Promise((resolve, reject) => {
      ownerMockUpstream.once('error', reject);
      ownerMockUpstream.listen(0, '127.0.0.1', resolve);
    });
    const ownerUpPort = ownerMockUpstream.address().port;
    await fsp.writeFile(
      path.join(upstreamHome, 'server-info.json'),
      JSON.stringify({
        pid: process.pid,
        port: ownerUpPort,
        token: FAKE_OWNER_TOKEN,
        serverId: 'server-branch',
        serverNodeId: 'node-branch',
        studioId: 'studio-branch',
        userId: 'owner-branch-user',
      }),
      { mode: 0o600 },
    );

    const ownerGwPort = await freePort();
    const ownerGw = spawn(process.execPath, [GATEWAY], {
      env: {
        ...process.env,
        HANA_GATEWAY_LOG: 'off',
        HANA_HOME: upstreamHome,
        HANA_UPSTREAM_HOST: '127.0.0.1',
        HANA_UPSTREAM_PORT: String(ownerUpPort),
        HANA_GW_HOST: '127.0.0.1',
        HANA_GW_PORT: String(ownerGwPort),
        HANA_GW_AUTH_MODE: 'upstream',
        HANA_GW_LOG_WS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    extraChildren.push(ownerGw);
    await waitReady(ownerGwPort);

    const origin = `http://127.0.0.1:${ownerGwPort}`;
    // 1. 原 /api/sessions/new 仍然走 owner bearer 代办
    const newRes = await sendReq(ownerGwPort, '/api/sessions/new', {
      method: 'POST',
      headers: {
        origin,
        cookie: VALID_COOKIE,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ namespace: 'home' }),
    });
    assert.equal(newRes.status, 200, '原 /api/sessions/new 应继续通过');
    assert.equal(upstreamRecords.length, 1);
    assert.equal(upstreamRecords[0].authorization, `Bearer ${FAKE_OWNER_TOKEN}`, '原 /api/sessions/new 仍走 owner 代办');
    assert.equal(upstreamRecords[0].cookie, null, 'owner 代办不透传客户端 Cookie');

    // 2. GET /api/sessions/sub-conversations 保留 parentSessionId 与 sessionId query，不走 owner 代办
    const q1 = '/api/sessions/sub-conversations?parentSessionId=topic%2Fparent-1';
    const q2 = '/api/sessions/sub-conversations?sessionId=child%20session-2';
    const r1 = await sendReq(ownerGwPort, q1, { headers: { cookie: VALID_COOKIE } });
    const r2 = await sendReq(ownerGwPort, q2, { headers: { cookie: VALID_COOKIE } });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);

    // 3. POST /api/sessions/sub-conversation 与 /api/sessions/fork 保留 POST body 与客户端 Cookie，不走 owner 代办
    const subBody = JSON.stringify({
      sessionId: 'src-1',
      target: { role: 'user', entryId: 'raw-u-1' },
      title: '关于这条消息的讨论',
      quotedText: '合成正文',
      sourceRole: 'user',
    });
    const forkBody = JSON.stringify({
      sessionId: 'src-1',
      target: { role: 'assistant_turn', turnInputEntryId: 'raw-u-1' },
    });
    const r3 = await sendReq(ownerGwPort, '/api/sessions/sub-conversation', {
      method: 'POST',
      headers: { origin, cookie: VALID_COOKIE, 'content-type': 'application/json' },
      body: subBody,
    });
    const r4 = await sendReq(ownerGwPort, '/api/sessions/fork', {
      method: 'POST',
      headers: { origin, cookie: VALID_COOKIE, 'content-type': 'application/json' },
      body: forkBody,
    });
    assert.equal(r3.status, 200);
    assert.equal(r4.status, 200);

    assert.equal(upstreamRecords.length, 5);
    assert.equal(upstreamRecords[1].url, q1);
    assert.equal(upstreamRecords[1].authorization, null);
    assert.equal(upstreamRecords[1].cookie, VALID_COOKIE);

    assert.equal(upstreamRecords[2].url, q2);
    assert.equal(upstreamRecords[2].authorization, null);
    assert.equal(upstreamRecords[2].cookie, VALID_COOKIE);

    assert.equal(upstreamRecords[3].url, '/api/sessions/sub-conversation');
    assert.equal(upstreamRecords[3].authorization, null, 'sub-conversation 不能走 owner 代办');
    assert.equal(upstreamRecords[3].cookie, VALID_COOKIE);
    assert.deepEqual(JSON.parse(upstreamRecords[3].body), JSON.parse(subBody));

    assert.equal(upstreamRecords[4].url, '/api/sessions/fork');
    assert.equal(upstreamRecords[4].authorization, null, 'fork 不能走 owner 代办');
    assert.equal(upstreamRecords[4].cookie, VALID_COOKIE);
    assert.deepEqual(JSON.parse(upstreamRecords[4].body), JSON.parse(forkBody));

    // 4. local 认证模式下：三条精确路由被白名单放行并保留 query/body，反向方法/越界路由返回 403
    await new Promise((resolve, reject) => {
      localMockUpstream.once('error', reject);
      localMockUpstream.listen(0, '127.0.0.1', resolve);
    });
    const localUpPort = localMockUpstream.address().port;
    await fsp.writeFile(
      path.join(localHome, 'server-info.json'),
      JSON.stringify({
        pid: process.pid,
        port: localUpPort,
        token: FAKE_LOOPBACK_TOKEN,
        serverId: 'srv-local-branch',
        serverNodeId: 'node-local-branch',
        studioId: 'studio-local-branch',
        userId: 'local-branch-owner',
      }),
      { mode: 0o600 },
    );
    const authFile = path.join(tmpDir, 'local-auth.json');
    const sessionFile = path.join(tmpDir, 'local-sessions.json');
    await fsp.writeFile(
      authFile,
      JSON.stringify({ version: 1, users: [{ username: 'tester', role: 'owner', ...hashPassword('pass-branch-1') }] }),
    );
    const localGwPort = await freePort();
    const localGw = spawn(process.execPath, [GATEWAY], {
      env: {
        ...process.env,
        HANA_GATEWAY_LOG: 'off',
        HANA_HOME: localHome,
        HANA_UPSTREAM_HOST: '127.0.0.1',
        HANA_UPSTREAM_PORT: String(localUpPort),
        HANA_GW_HOST: '127.0.0.1',
        HANA_GW_PORT: String(localGwPort),
        HANA_GW_AUTH_MODE: 'local',
        HANA_GW_AUTH_FILE: authFile,
        HANA_GW_SESSION_FILE: sessionFile,
        HANA_GW_LOG_WS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    extraChildren.push(localGw);
    await waitReady(localGwPort);

    const localOrigin = `http://127.0.0.1:${localGwPort}`;
    const loginRes = await sendReq(localGwPort, '/api/web-auth/login', {
      method: 'POST',
      headers: { origin: localOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'tester', password: 'pass-branch-1' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = Array.isArray(loginRes.headers['set-cookie'])
      ? loginRes.headers['set-cookie'][0]
      : String(loginRes.headers['set-cookie'] || '');
    const localCookie = setCookie.split(';')[0];
    assert.ok(localCookie, 'local 登录必须下发 Cookie');

    const l1 = await sendReq(localGwPort, q1, { headers: { cookie: localCookie } });
    const l2 = await sendReq(localGwPort, q2, { headers: { cookie: localCookie } });
    const l3 = await sendReq(localGwPort, '/api/sessions/sub-conversation', {
      method: 'POST',
      headers: { origin: localOrigin, cookie: localCookie, 'content-type': 'application/json' },
      body: subBody,
    });
    const l4 = await sendReq(localGwPort, '/api/sessions/fork', {
      method: 'POST',
      headers: { origin: localOrigin, cookie: localCookie, 'content-type': 'application/json' },
      body: forkBody,
    });
    const lDenied = await sendReq(localGwPort, '/api/sessions/fork', {
      method: 'GET',
      headers: { cookie: localCookie },
    });
    assert.equal(l1.status, 200, 'local 模式应放行 GET /api/sessions/sub-conversations?parentSessionId=...');
    assert.equal(l2.status, 200, 'local 模式应放行 GET /api/sessions/sub-conversations?sessionId=...');
    assert.equal(l3.status, 200, 'local 模式应放行 POST /api/sessions/sub-conversation');
    assert.equal(l4.status, 200, 'local 模式应放行 POST /api/sessions/fork');
    assert.equal(lDenied.status, 403, 'local 模式反向方法 GET /api/sessions/fork 必须 403');
    assert.equal(localRecords.length, 4);
    assert.equal(localRecords[0].url, q1);
    assert.equal(localRecords[1].url, q2);
    assert.deepEqual(JSON.parse(localRecords[2].body), JSON.parse(subBody));
    assert.deepEqual(JSON.parse(localRecords[3].body), JSON.parse(forkBody));

    // 5. 实时通话的两条精确路由：local 模式放行并注入本机 bearer，反向方法与相邻能力一律 403
    const callCap = await sendReq(localGwPort, '/api/casual/call-capability?agentId=a1', {
      headers: { cookie: localCookie },
    });
    const callSaveBody = JSON.stringify({ title: '通话卡片', html: '<p>hi</p>' });
    const callSave = await sendReq(localGwPort, '/api/casual/hanako/call-cards/card_1/save', {
      method: 'POST',
      headers: { origin: localOrigin, cookie: localCookie, 'content-type': 'application/json' },
      body: callSaveBody,
    });
    const callCapDenied = await sendReq(localGwPort, '/api/casual/call-capability', {
      method: 'POST',
      headers: { origin: localOrigin, cookie: localCookie, 'content-type': 'application/json' },
      body: '{}',
    });
    const callSaveDenied = await sendReq(localGwPort, '/api/casual/hanako/call-cards/card_1/save', {
      headers: { cookie: localCookie },
    });
    const voiceDenied = await sendReq(localGwPort, '/api/casual/voice-capability', {
      headers: { cookie: localCookie },
    });
    assert.equal(callCap.status, 200, 'local 模式应放行 GET /api/casual/call-capability');
    assert.equal(callSave.status, 200, 'local 模式应放行 POST /api/casual/:agentId/call-cards/:cardId/save');
    assert.equal(callCapDenied.status, 403, 'POST /api/casual/call-capability 必须 403');
    assert.equal(callSaveDenied.status, 403, 'GET .../call-cards/:cardId/save 必须 403');
    assert.equal(voiceDenied.status, 403, '/api/casual/voice-capability 明确不放行');
    assert.equal(localRecords.length, 6, '只有两条新路由该到达上游');
    assert.equal(localRecords[4].url, '/api/casual/call-capability?agentId=a1');
    assert.equal(localRecords[4].authorization, `Bearer ${FAKE_LOOPBACK_TOKEN}`, 'local 模式应注入本机 bearer');
    assert.equal(localRecords[5].url, '/api/casual/hanako/call-cards/card_1/save');
    assert.deepEqual(JSON.parse(localRecords[5].body), JSON.parse(callSaveBody));
  } finally {
    for (const proc of extraChildren) {
      if (proc && proc.exitCode === null) proc.kill();
    }
    await new Promise((r) => ownerMockUpstream.close(r)).catch(() => {});
    await new Promise((r) => localMockUpstream.close(r)).catch(() => {});
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

/* ---- 运行 ---- */

let bad = 0;
try {
  await setup();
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
  if (childLog) console.log(`\n--- gateway log ---\n${childLog.slice(-2000)}`);
}
process.exitCode = bad ? 1 : 0;
