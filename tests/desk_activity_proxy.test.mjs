/* tests/desk_activity_proxy.test.mjs — 后台活动与定时规则只读代理回归 */

import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeskActivityProxy, matchDeskActivityRoute } from '../gateway/desk-activity-proxy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACTS_ROOT = path.resolve(__dirname, 'artifacts');
const FAKE_TOKEN = 'FAKE_DESK_ACTIVITY_TOKEN_12345';

const VALID_PRINCIPAL = Object.freeze({
  kind: 'account_user',
  credentialKind: 'user_session',
  authMethod: 'password',
  serverId: 'srv-1',
  serverNodeId: 'node-1',
  studioId: 'studio-1',
  userId: 'user-1',
  scopes: ['chat', 'studio.owner'],
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function sendHttp(port, method, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers: { connection: 'close', ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

let upstreamMode = 'ok';
let upstreamHits = [];
let upstreamCloseEvents = 0;

await fsp.mkdir(ARTIFACTS_ROOT, { recursive: true });
const runDir = await fsp.mkdtemp(path.join(ARTIFACTS_ROOT, 'desk-activity-'));
const hanaHome = path.join(runDir, 'hana-home');
await fsp.mkdir(hanaHome, { recursive: true });

const upstream = http.createServer((req, res) => {
  upstreamHits.push({ method: req.method, url: req.url, headers: { ...req.headers } });

  if (upstreamMode === 'hang') {
    req.on('close', () => {
      upstreamCloseEvents += 1;
    });
    return;
  }
  if (upstreamMode === 'auth_fail') {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'insufficient_scope', tokenLeak: FAKE_TOKEN }));
    return;
  }
  if (upstreamMode === 'redirect') {
    res.writeHead(302, {
      location: `http://127.0.0.1/secret?token=${FAKE_TOKEN}`,
      'set-cookie': 'upstream_secret=1; Path=/',
    });
    res.end('redirect');
    return;
  }
  if (upstreamMode === 'error_leak') {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `ENOENT: C:\\Users\\secret\\${FAKE_TOKEN}` }));
    return;
  }
  if (upstreamMode === 'not_found_safe') {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'activity_not_found' }));
    return;
  }
  if (upstreamMode === 'not_found_path') {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'C:\\secret\\path\\missing' }));
    return;
  }
  if (upstreamMode === 'gzip_body') {
    // 模拟上游（或中间代理/CDN）不理会 identity，仍然回压缩体。
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
    res.end(zlib.gzipSync(JSON.stringify({ activities: [{ id: 'gz', status: 'done' }] })));
    return;
  }
  if (upstreamMode === 'too_large') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ activities: [{ id: 'a', summary: 'x'.repeat(4096) }] }));
    return;
  }

  if (req.url === '/api/desk/activities') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': 'must_not_leak=1; Path=/',
    });
    res.end(JSON.stringify({ activities: [{ id: 'cron_1', status: 'done' }] }));
    return;
  }
  if (req.url === '/api/desk/cron') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jobs: [{ id: 'studio_job_1', type: 'cron', schedule: '0 9 * * *' }] }));
    return;
  }
  if (req.url === '/api/desk/activities/cron_1.v2-ok/session') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      activity: { id: 'cron_1.v2-ok' },
      sessionPath: '/tmp/a.jsonl',
      sessionId: 's-1',
      messages: [{ role: 'assistant', content: 'ok' }],
    }));
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
});

const upstreamPort = await listen(upstream);

await fsp.writeFile(
  path.join(hanaHome, 'server-info.json'),
  JSON.stringify({
    pid: process.pid,
    port: upstreamPort,
    token: FAKE_TOKEN,
    serverId: 'srv-1',
    serverNodeId: 'node-1',
    studioId: 'studio-1',
  }),
  { mode: 0o600 },
);

let currentPrincipal = VALID_PRINCIPAL;
let authResult = { ok: true, principal: VALID_PRINCIPAL };
let timeoutOverride = 5000;
let maxBytesOverride = 2 * 1024 * 1024;
let testUpstreamHost = '127.0.0.1';

const gwServer = http.createServer(async (req, res) => {
  const proxy = createDeskActivityProxy({
    hanaHome,
    upstreamHost: testUpstreamHost,
    upstreamPort,
    timeoutMs: timeoutOverride,
    maxResponseBytes: maxBytesOverride,
    checkAuth: async () => authResult,
  });
  const handled = await proxy(req, res, currentPrincipal);
  if (!handled) {
    res.writeHead(418, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ passthrough: true }));
  }
});

const gwPort = await listen(gwServer);

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

try {
  await t('matchDeskActivityRoute 严格匹配只读路由并拒绝 .. 与编码绕过', async () => {
    assert.deepEqual(matchDeskActivityRoute('/api/desk/activities'), {
      kind: 'activities',
      upstreamPath: '/api/desk/activities',
    });
    assert.deepEqual(matchDeskActivityRoute('/api/desk/cron'), {
      kind: 'cron',
      upstreamPath: '/api/desk/cron',
    });
    assert.deepEqual(matchDeskActivityRoute('/api/desk/activities/cron_123.a-b/session'), {
      kind: 'activity-session',
      id: 'cron_123.a-b',
      upstreamPath: '/api/desk/activities/cron_123.a-b/session',
    });

    for (const badPath of [
      '/api/desk/activities/',
      '/api/desk/cron/',
      '/api/desk/activities/../cron',
      '/api/desk/activities/%2e%2e/session',
      '/api/desk/activities/a%2Fb/session',
      '/api/desk/activities/a..b/session',
      '/api/desk/activities/%2e/session',
      '/api/desk/act%69vities',
      '/api/desk/activities/cron_1/promote',
      '/api/desk/activities/cron_1/digest',
      '/api/desk/activities/bad id/session',
      'http://evil.com/api/desk/activities',
    ]) {
      assert.equal(matchDeskActivityRoute(badPath), null, `应拒绝 ${badPath}`);
    }
  });

  await t('写方法 POST/PUT/DELETE 与未匹配路径立即返回 false，不接触上游', async () => {
    upstreamHits = [];
    for (const [method, reqPath] of [
      ['POST', '/api/desk/activities'],
      ['POST', '/api/desk/activities/cron_1/promote'],
      ['POST', '/api/desk/cron'],
      ['PUT', '/api/desk/cron'],
      ['DELETE', '/api/desk/activities'],
      ['GET', '/api/desk/activities/../cron'],
      ['GET', '/api/sessions'],
    ]) {
      const res = await sendHttp(gwPort, method, reqPath);
      assert.equal(res.status, 418, `${method} ${reqPath} 应落入 passthrough`);
    }
    assert.equal(upstreamHits.length, 0);
  });

  await t('三个只读路由正常代办，剥离敏感请求头与上游 Set-Cookie', async () => {
    upstreamHits = [];
    upstreamMode = 'ok';
    currentPrincipal = VALID_PRINCIPAL;

    const r1 = await sendHttp(gwPort, 'GET', '/api/desk/activities', {
      authorization: 'Bearer user-spoof',
      cookie: 'hana_session=secret-cookie',
      'x-hana-internal': '1',
      'x-forwarded-for': '1.2.3.4',
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers['set-cookie'], undefined);
    assert.deepEqual(JSON.parse(r1.body), { activities: [{ id: 'cron_1', status: 'done' }] });

    const hit1 = upstreamHits[0];
    assert.equal(hit1.headers.authorization, `Bearer ${FAKE_TOKEN}`);
    assert.equal(hit1.headers.cookie, undefined);
    assert.equal(hit1.headers['x-hana-internal'], undefined);
    assert.equal(hit1.headers['x-forwarded-for'], undefined);

    const r2 = await sendHttp(gwPort, 'GET', '/api/desk/cron');
    assert.equal(r2.status, 200);
    assert.equal(JSON.parse(r2.body).jobs[0].id, 'studio_job_1');

    const r3 = await sendHttp(gwPort, 'GET', '/api/desk/activities/cron_1.v2-ok/session');
    assert.equal(r3.status, 200);
    assert.equal(JSON.parse(r3.body).sessionId, 's-1');
  });

  await t('非 owner / studioId 不匹配回 403；未传 principal 时自动走 checkAuth', async () => {
    upstreamHits = [];

    currentPrincipal = { ...VALID_PRINCIPAL, kind: 'device', credentialKind: 'device_credential' };
    const nonOwner = await sendHttp(gwPort, 'GET', '/api/desk/activities');
    assert.equal(nonOwner.status, 403);
    assert.deepEqual(JSON.parse(nonOwner.body), { error: 'forbidden' });

    currentPrincipal = { ...VALID_PRINCIPAL, studioId: 'studio-other' };
    const wrongStudio = await sendHttp(gwPort, 'GET', '/api/desk/cron');
    assert.equal(wrongStudio.status, 403);
    assert.deepEqual(JSON.parse(wrongStudio.body), { error: 'forbidden' });

    // 显式传 undefined 走内置 checkAuth
    currentPrincipal = undefined;
    authResult = { ok: false, status: 401, reason: 'unauthenticated' };
    const unauth = await sendHttp(gwPort, 'GET', '/api/desk/activities');
    assert.equal(unauth.status, 401);

    authResult = { ok: true, principal: VALID_PRINCIPAL };
    const authed = await sendHttp(gwPort, 'GET', '/api/desk/activities');
    assert.equal(authed.status, 200);
    assert.equal(upstreamHits.length, 1);
  });

  await t('非回环 upstreamHost 拒绝出站并回 503', async () => {
    upstreamHits = [];
    currentPrincipal = VALID_PRINCIPAL;
    testUpstreamHost = '192.168.1.99';
    const res = await sendHttp(gwPort, 'GET', '/api/desk/activities');
    assert.equal(res.status, 503);
    assert.deepEqual(JSON.parse(res.body), { error: 'owner_unavailable' });
    assert.equal(upstreamHits.length, 0);
    testUpstreamHost = '127.0.0.1';
  });

  await t('上游错误码安全收口，绝不泄露 token 或本机路径', async () => {
    currentPrincipal = VALID_PRINCIPAL;

    upstreamMode = 'auth_fail';
    const authFail = await sendHttp(gwPort, 'GET', '/api/desk/activities');
    assert.equal(authFail.status, 502);
    assert.equal(authFail.body.includes(FAKE_TOKEN), false);

    upstreamMode = 'redirect';
    const redir = await sendHttp(gwPort, 'GET', '/api/desk/activities');
    assert.equal(redir.status, 502);
    assert.equal(redir.headers['set-cookie'], undefined);
    assert.equal(redir.body.includes(FAKE_TOKEN), false);

    upstreamMode = 'error_leak';
    const errLeak = await sendHttp(gwPort, 'GET', '/api/desk/activities');
    assert.equal(errLeak.status, 502);
    assert.equal(errLeak.body.includes(FAKE_TOKEN), false);
    assert.equal(errLeak.body.includes('Users'), false);

    upstreamMode = 'not_found_safe';
    const nfSafe = await sendHttp(gwPort, 'GET', '/api/desk/activities/cron_1.v2-ok/session');
    assert.equal(nfSafe.status, 404);
    assert.deepEqual(JSON.parse(nfSafe.body), { error: 'activity_not_found' });

    upstreamMode = 'not_found_path';
    const nfPath = await sendHttp(gwPort, 'GET', '/api/desk/activities/cron_1.v2-ok/session');
    assert.equal(nfPath.status, 404);
    assert.deepEqual(JSON.parse(nfPath.body), { error: 'not_found' });
  });

  await t('响应体积超限回 502，超时回 504，客户端断开会销毁上游请求', async () => {
    currentPrincipal = VALID_PRINCIPAL;

    upstreamMode = 'too_large';
    maxBytesOverride = 512;
    const tooLarge = await sendHttp(gwPort, 'GET', '/api/desk/activities');
    assert.equal(tooLarge.status, 502);
    assert.deepEqual(JSON.parse(tooLarge.body), { error: 'upstream_response_too_large' });
    maxBytesOverride = 2 * 1024 * 1024;

    upstreamMode = 'hang';
    timeoutOverride = 80;
    const timedOut = await sendHttp(gwPort, 'GET', '/api/desk/activities');
    assert.equal(timedOut.status, 504);
    assert.deepEqual(JSON.parse(timedOut.body), { error: 'upstream_timeout' });

    timeoutOverride = 5000;
    const beforeClose = upstreamCloseEvents;
    await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: gwPort, method: 'GET', path: '/api/desk/activities' });
      req.on('error', () => resolve());
      req.end();
      setTimeout(() => req.destroy(), 30);
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(upstreamCloseEvents > beforeClose, '客户端断开后应销毁在途上游请求');
  });

  await t('转发的请求强制明文：页面带来的 accept-encoding 不传到上游', async () => {
    currentPrincipal = VALID_PRINCIPAL;
    upstreamMode = 'ok';
    upstreamHits.length = 0;

    // 手机 WebView 的 fetch 必带 accept-encoding，而且它是 forbidden header，页面关不掉。
    // 原样转发就会拿到 gzip/br 的字节，再按 utf8 解——必然 502。
    const res = await sendHttp(gwPort, 'GET', '/api/desk/activities', {
      'accept-encoding': 'gzip, deflate, br',
    });
    assert.equal(res.status, 200);
    assert.equal(upstreamHits.length, 1);
    assert.equal(
      upstreamHits[0].headers['accept-encoding'],
      'identity',
      '上游收到的必须是 identity（要的是明文 JSON，不是压缩体）',
    );
  });

  await t('上游仍然压缩时给可诊断的错码，不是静默的 invalid_upstream_response', async () => {
    currentPrincipal = VALID_PRINCIPAL;
    upstreamMode = 'gzip_body';

    const res = await sendHttp(gwPort, 'GET', '/api/desk/activities');
    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(res.body), { error: 'upstream_encoding_unsupported' });
  });
} finally {
  gwServer.close();
  upstream.close();
  await fsp.rm(runDir, { recursive: true, force: true }).catch(() => {});
}

console.log(bad === 0 ? '\nALL PASS' : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
