/**
 * `/gw/card-pkg/` 的契约测试。
 *
 * 覆盖：路径形状、方法限制、鉴权、注册 → 302 发令牌、HTML 剥宿主脚本并注入 runtime、
 * 子资源透传、上游状态码直通、登出撤销。
 *
 * 这里用**假的宿主上游**（真 HTTP 服务器）而不是打真 hana-server：这条链路的关键是
 * 「网关怎么问上游、怎么清洗、发什么头」，上游自己怎么拼包不在本仓库职责内。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// 必须在 import 网关模块之前定下 HANA_HOME：config.mjs 在模块求值时就固化它，
// 而本地认证模式要从这里读 server-info.json 的 loopback token。
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hana-cardpkg-'));
process.env.HANA_HOME = TMP_HOME;
const SERVER_INFO = path.join(TMP_HOME, 'server-info.json');

/* ------------------------------------------------------------------ */
/* 假上游                                                              */
/* ------------------------------------------------------------------ */

const TICKET = 'tk_test_ticket';
const CARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>包卡</title>
<script data-hana-host-script="card-action-bridge">window.parent.postMessage({type:'host'}, '*');</script>
<script data-hana-host-script="net-violation-reporter">window.__reporter = 1;</script>
<style>.t{color:#333}</style></head>
<body><h1>包卡</h1><img src="logo.png"><script>window.__biz = 1;</script></body></html>`;

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** 记录上游收到过什么，方便断言鉴权头。 */
const upstreamCalls = [];

const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    upstreamCalls.push({ method: req.method, url: req.url, headers: req.headers, body });

    if (req.url === '/api/web-auth/session') {
      // checkReadAuth 认的是 authenticated === true，不是 ok
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end('{"authenticated":true,"principal":{"principalId":"p1"}}');
      return;
    }
    if (req.method === 'PUT' && /^\/api\/cards\/[^/]+$/.test(req.url || '')) {
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = null;
      }
      if (!parsed?.fileId || !parsed?.sessionId) {
        res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"missing fileId"}');
        return;
      }
      const cardId = decodeURIComponent((req.url || '').slice('/api/cards/'.length));
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ ok: true, kind: 'package', documentPath: `/api/cards/${cardId}/t/${TICKET}/` }));
      return;
    }
    if (req.url === `/api/cards/c_ok/t/${TICKET}/`) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(CARD_HTML);
      return;
    }
    if (req.url === `/api/cards/c_ok/t/${TICKET}/logo.png`) {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': TINY_PNG.length }).end(TINY_PNG);
      return;
    }
    if (req.url === `/api/cards/c_missing/t/${TICKET}/`) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }).end('404');
  });
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

const upstreamPort = await listen(upstream);

// 必须在 import 网关模块之前设定：config.mjs 在模块求值时就固化上游地址
process.env.HANA_UPSTREAM_HOST = '127.0.0.1';
process.env.HANA_UPSTREAM_PORT = String(upstreamPort);

const { serveCardPackage, revokeCardPackageTokens } = await import('../gateway/card-package-host.mjs');
const { configureLocalAuth } = await import('../gateway/upstream-access.mjs');

/* ------------------------------------------------------------------ */
/* 被测网关                                                            */
/* ------------------------------------------------------------------ */

const gateway = http.createServer((req, res) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  serveCardPackage(req, res, pathname).catch(() => {
    if (!res.headersSent) res.writeHead(500).end('boom');
  });
});

const gatewayPort = await listen(gateway);

test.after(() => {
  gateway.close();
  upstream.close();
});

function request(rawPath, { cookie, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { connection: 'close' };
    if (cookie) headers.cookie = cookie;
    const req = http.request({ host: '127.0.0.1', port: gatewayPort, method, path: rawPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.setTimeout(8000, () => req.destroy(new Error(`timeout: ${rawPath}`)));
    req.on('error', reject);
    req.end();
  });
}

const base = (cardId = 'c_ok', sessionId = 'sess_1', fileId = 'sf_1') => `/gw/card-pkg/${cardId}/${sessionId}/${fileId}/`;
const COOKIE = 'hana_session=valid';

/* ------------------------------------------------------------------ */
/* 路径与方法                                                          */
/* ------------------------------------------------------------------ */

test('路径形状：缺段、非法字符、点段一律拒绝', async () => {
  for (const path of [
    '/gw/card-pkg/',
    '/gw/card-pkg/c_ok/',
    '/gw/card-pkg/c_ok/sess_1/',
    '/gw/card-pkg/..%2fetc/sess_1/sf_1/',
    '/gw/card-pkg/c%2Fx/sess_1/sf_1/',
    '/gw/card-pkg/c_ok/sess%2F1/sf_1/',
    '/gw/card-pkg/c_ok/sess_1/sf%5C1/',
    '/gw/card-pkg/c_ok/sess_1/sf_1/t_bad/',
  ]) {
    const res = await request(path, { cookie: COOKIE });
    assert.ok(res.status >= 400, `${path} 应被拒绝，实际 ${res.status}`);
    assert.notEqual(res.status, 200, `${path} 不能成功`);
  }
});

test('只允许 GET/HEAD', async () => {
  const res = await request(base(), { cookie: COOKIE, method: 'POST' });
  assert.equal(res.status, 405);
});

/* ------------------------------------------------------------------ */
/* 鉴权与签发                                                          */
/* ------------------------------------------------------------------ */

test('没有登录态：401，且不去注册卡片', async () => {
  upstreamCalls.length = 0;
  const res = await request(base());
  assert.equal(res.status, 401);
  assert.equal(
    upstreamCalls.some((call) => call.method === 'PUT'),
    false,
    '未登录不得触发上游注册',
  );
});

test('已登录：注册后 302 到带令牌的路径', async () => {
  upstreamCalls.length = 0;
  const res = await request(base(), { cookie: COOKIE });
  assert.equal(res.status, 302);
  const location = String(res.headers.location || '');
  assert.match(location, /^\/gw\/card-pkg\/c_ok\/sess_1\/sf_1\/t_[A-Za-z0-9_-]{43}\/$/);

  const put = upstreamCalls.find((call) => call.method === 'PUT');
  assert.ok(put, '必须向宿主注册一次');
  assert.equal(put.url, '/api/cards/c_ok');
  const payload = JSON.parse(put.body);
  assert.equal(payload.fileId, 'sf_1');
  assert.equal(payload.sessionId, 'sess_1');
  assert.equal(payload.cardEntityId, 'chat-card:c_ok');
});

test('带令牌的文档：剥掉宿主桥脚本、注入 runtime、给出源版本与严格 CSP', async () => {
  const entry = await request(base(), { cookie: COOKIE });
  const docUrl = new URL(String(entry.headers.location), 'http://localhost').pathname;
  const res = await request(docUrl);

  assert.equal(res.status, 200);
  const html = res.body.toString('utf8');

  assert.equal(html.includes('data-hana-host-script'), false, '桌面宿主脚本必须被剥掉');
  assert.equal(html.includes('__reporter'), false);
  assert.ok(html.includes('.t{color:#333}'), '上游注入的样式要保留');
  assert.ok(html.includes('window.__biz = 1'), '卡片自己的脚本要保留');
  assert.ok(html.includes('MessageChannel') || html.includes('window.card'), '必须注入 card runtime');

  assert.match(String(res.headers['x-hana-card-source-version'] || ''), /^sha256:[a-f0-9]{64}$/);
  const csp = String(res.headers['content-security-policy'] || '');
  assert.match(csp, /sandbox allow-scripts/);
  assert.ok(csp.includes(docUrl.replace(/\/$/, '')), 'CSP 必须只放行本卡令牌前缀');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['content-disposition'], undefined, '卡片不能被塞成附件下载');
});

test('子资源：原样转发并带同卡 CSP', async () => {
  const entry = await request(base(), { cookie: COOKIE });
  const docBase = new URL(String(entry.headers.location), 'http://localhost').pathname;
  const res = await request(`${docBase}logo.png`);

  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'image/png');
  assert.equal(res.body.length, TINY_PNG.length);
  assert.match(String(res.headers['content-security-policy'] || ''), /sandbox allow-scripts/);
});

test('令牌错配与伪造：401 / 403', async () => {
  const entry = await request(base(), { cookie: COOKIE });
  const docUrl = new URL(String(entry.headers.location), 'http://localhost').pathname;
  // /gw/card-pkg/<cardId>/<sessionId>/<fileId>/<token>/
  const token = docUrl.split('/')[6];
  assert.match(token, /^t_[A-Za-z0-9_-]{43}$/);

  // 换个 cardId 用同一个令牌
  const foreign = await request(`/gw/card-pkg/c_other/sess_1/sf_1/${token}/`);
  assert.equal(foreign.status, 403);

  // 形状合法但没签发过的令牌
  const forged = await request(`/gw/card-pkg/c_ok/sess_1/sf_1/t_${'A'.repeat(43)}/`);
  assert.equal(forged.status, 401);
});

test('子资源穿越：编码后的 .. 与绝对路径都取不到东西', async () => {
  const entry = await request(base(), { cookie: COOKIE });
  const docBase = new URL(String(entry.headers.location), 'http://localhost').pathname;

  // `..%2f` 会在网关里被解成 `../` → 400；`%2e%2e` 被 WHATWG URL 在进网关前就当段归一化掉，
  // 落到一个不存在的子资源 → 404。两种情况都不允许读到包外内容，断言只看「没有成功」。
  for (const rel of ['..%2fsecret', '%2e%2e%2fsecret', '%2Fetc%2Fpasswd', 'a/%2e%2e/b']) {
    const res = await request(`${docBase}${rel}`);
    assert.notEqual(res.status, 200, `${rel} 不能成功取到内容`);
  }
});

test('上游 404 直通，不泄漏正文', async () => {
  const entry = await request(base('c_missing'), { cookie: COOKIE });
  assert.equal(entry.status, 302);
  const docUrl = new URL(String(entry.headers.location), 'http://localhost').pathname;
  const res = await request(docUrl);
  assert.equal(res.status, 404);
  assert.equal(res.body.toString('utf8').includes('not found'), false);
});

test('登出撤销：已签发的令牌立刻失效', async () => {
  const entry = await request(base(), { cookie: COOKIE });
  const docUrl = new URL(String(entry.headers.location), 'http://localhost').pathname;
  assert.equal((await request(docUrl)).status, 200);

  revokeCardPackageTokens();
  assert.equal((await request(docUrl)).status, 401);
});

/* ------------------------------------------------------------------ */
/* 本地认证模式（24000 网关的真实形态）                                  */
/* ------------------------------------------------------------------ */

test('本地认证模式：Bearer 必须是 loopback token 字符串，不能是对象', async () => {
  fs.writeFileSync(
    SERVER_INFO,
    JSON.stringify({ token: 'tk_local_ok', pid: process.pid, port: upstreamPort, serverId: 'srv_t', studioId: 'st_t' }),
  );
  configureLocalAuth({ authenticateRequest: async () => ({ ok: true }) });
  try {
    upstreamCalls.length = 0;
    const res = await request(base(), {});
    assert.equal(res.status, 302, '本地认证下也应正常签发令牌');

    const put = upstreamCalls.find((call) => call.method === 'PUT');
    assert.ok(put, '必须向上游注册一次');
    assert.equal(put.headers.authorization, 'Bearer tk_local_ok');
    assert.equal(put.headers.cookie, undefined, '本地认证模式必须剥 Cookie');
  } finally {
    configureLocalAuth(null);
  }
});

test('本地认证模式拿不到 loopback token：503，不把空 Bearer 发出去', async () => {
  fs.rmSync(SERVER_INFO, { force: true });
  configureLocalAuth({ authenticateRequest: async () => ({ ok: true }) });
  try {
    upstreamCalls.length = 0;
    const res = await request(base(), {});
    assert.equal(res.status, 503);
    assert.equal(
      upstreamCalls.some((call) => call.method === 'PUT'),
      false,
      '缺 token 就不能往下游注册',
    );
  } finally {
    configureLocalAuth(null);
  }
});
