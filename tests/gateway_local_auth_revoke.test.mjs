/* 本地认证：会话撤销必须广播出去（P0-02 的另一半）
 *
 * 前端登出会自己关连接，这条不重复测。这里钉的是服务端那一半：会话因任何原因被撤销
 * （登出、过期、密码/角色变更、条目淘汰）时，订阅者都要收到一个**不可逆**的会话标识，
 * 而且只收到被撤销那一个——否则撤销 A 会顺手收掉 B 的连接。
 *
 * 全程用临时 auth 配置与假 req/res，不碰真实账号，也不构造跨站凭据传送。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { createLocalAuth, hashPassword } from '../gateway/local-auth.mjs';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hana-auth-revoke-'));
const authFile = path.join(tmpDir, 'auth.local.json');
const PASSWORD = 'correct horse battery staple';

const salt = crypto.randomBytes(16).toString('hex');
const { hash } = hashPassword(PASSWORD, salt);
fs.writeFileSync(
  authFile,
  JSON.stringify({
    version: 1,
    users: [{ username: 'owner', role: 'owner', salt, hash }],
  }),
  'utf8',
);

/** 最小可用的 req：login 要读 body，logout 只看 cookie。 */
function fakeReq({ url, method, headers = {}, body = '' }) {
  const req = Readable.from(body ? [Buffer.from(body, 'utf8')] : []);
  req.url = url;
  req.method = method;
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

/** 最小可用的 res：sendJson 只用 writeHead/end，并先看三个状态位。 */
function fakeRes() {
  const out = { status: 0, headers: {}, body: '', destroyed: false, writableEnded: false, headersSent: false };
  return {
    out,
    writeHead(status, headers) {
      out.status = status;
      out.headersSent = true;
      for (const [k, v] of Object.entries(headers || {})) out.headers[k.toLowerCase()] = v;
    },
    setHeader(k, v) {
      out.headers[k.toLowerCase()] = v;
    },
    end(chunk) {
      if (chunk) out.body += chunk.toString();
      out.writableEnded = true;
    },
  };
}

async function login(auth) {
  const req = fakeReq({
    url: '/api/web-auth/login',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: PASSWORD }),
  });
  const res = fakeRes();
  await auth.handleRequest(req, res);
  assert.equal(res.out.status, 200, `登录应成功，实际 ${res.out.status} ${res.out.body}`);
  const setCookie = String(res.out.headers['set-cookie'] || '');
  const match = /hana_gw_session=([^;]+)/.exec(setCookie);
  assert.ok(match, '登录响应里应带会话 Cookie');
  return { cookie: `hana_gw_session=${match[1]}`, raw: match[1] };
}

async function logout(auth, cookie) {
  const req = fakeReq({ url: '/api/web-auth/logout', method: 'POST', headers: { cookie } });
  const res = fakeRes();
  await auth.handleRequest(req, res);
  assert.equal(res.out.status, 200, `登出应成功，实际 ${res.out.status}`);
}

const auth = createLocalAuth({ authFile, sessionFile: null, sessionTtlMs: 60_000 });

await t('authenticateRequest 返回不可逆的 sessionKey，而不是 Cookie 原文', async () => {
  const { cookie, raw } = await login(auth);
  const result = auth.authenticateRequest({ headers: { cookie } });
  assert.equal(result.ok, true);
  assert.ok(result.sessionKey, '缺少 sessionKey：WS 回收就没有可用主键');
  assert.equal(result.sessionKey.length, 64, 'sessionKey 应是 sha256 十六进制摘要');
  assert.match(result.sessionKey, /^[0-9a-f]{64}$/);
  assert.notEqual(result.sessionKey, raw, 'sessionKey 不能等于令牌原文');
  assert.equal(result.sessionKey, crypto.createHash('sha256').update(raw).digest('hex'));
  await logout(auth, cookie);
});

await t('登出只广播被登出那一个会话', async () => {
  const first = await login(auth);
  const second = await login(auth);
  const firstKey = auth.authenticateRequest({ headers: { cookie: first.cookie } }).sessionKey;
  const secondKey = auth.authenticateRequest({ headers: { cookie: second.cookie } }).sessionKey;
  assert.ok(firstKey && secondKey);
  assert.notEqual(firstKey, secondKey, '两次登录应是两个独立会话');

  const revoked = [];
  const off = auth.onSessionRevoked((key) => revoked.push(key));
  try {
    await logout(auth, first.cookie);
    assert.deepEqual(revoked, [firstKey], '只应有第一个会话被广播');
    assert.equal(
      auth.authenticateRequest({ headers: { cookie: second.cookie } }).ok,
      true,
      '另一个会话必须仍然有效',
    );
  } finally {
    off();
    await logout(auth, second.cookie);
  }
});

await t('过期清理也会广播（不只登出这一条路）', async () => {
  // 用可推进的时钟单独建一个实例：登录后把时间拨过 TTL，走的是 pruneExpiredSessions
  // 那条删除路径，不是登出。
  const clock = { t: Date.now() };
  const expiring = createLocalAuth({
    authFile,
    sessionFile: null,
    sessionTtlMs: 60_000,
    now: () => clock.t,
  });
  const { cookie } = await login(expiring);
  const key = expiring.authenticateRequest({ headers: { cookie } }).sessionKey;
  assert.ok(key);

  const revoked = [];
  const off = expiring.onSessionRevoked((k) => revoked.push(k));
  try {
    clock.t += 61_000;
    const after = expiring.authenticateRequest({ headers: { cookie } });
    assert.equal(after.ok, false, 'TTL 以后旧会话必须失效');
    assert.deepEqual(revoked, [key], '过期清理也要广播，否则那条 WS 会一直挂到客户端自己关');
  } finally {
    off();
  }
});

await t('退订之后不再收到广播，且退订可重复调用', async () => {
  const { cookie } = await login(auth);
  const revoked = [];
  const off = auth.onSessionRevoked((k) => revoked.push(k));
  off();
  off();
  await logout(auth, cookie);
  assert.deepEqual(revoked, []);
});

await t('订阅者抛异常不影响登出本身', async () => {
  const { cookie } = await login(auth);
  const seen = [];
  const offBad = auth.onSessionRevoked(() => {
    throw new Error('subscriber boom');
  });
  const offGood = auth.onSessionRevoked((k) => seen.push(k));
  try {
    await logout(auth, cookie);
    assert.equal(seen.length, 1, '一个订阅者炸了，其它订阅者仍应收到');
  } finally {
    offBad();
    offGood();
  }
});

await t('密码变更导致的淘汰也会广播', async () => {
  const { cookie } = await login(auth);
  const key = auth.authenticateRequest({ headers: { cookie } }).sessionKey;
  const revoked = [];
  const off = auth.onSessionRevoked((k) => revoked.push(k));
  try {
    // 改写 auth 文件里的 hash，让 maybeReloadAuthConfig 判定「密码变了」并淘汰会话。
    const nextSalt = crypto.randomBytes(16).toString('hex');
    const next = hashPassword('another password', nextSalt);
    fs.writeFileSync(
      authFile,
      JSON.stringify({ version: 1, users: [{ username: 'owner', role: 'owner', salt: nextSalt, hash: next.hash }] }),
      'utf8',
    );
    // 触发一次 mtime 变化后的重载：authenticateRequest 内部会调 maybeReloadAuthConfig。
    // 同毫秒内写入时 mtimeMs 可能不变，显式推一下时间，否则这条用例会假通过。
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(authFile, future, future);
    const after = auth.authenticateRequest({ headers: { cookie } });
    assert.equal(after.ok, false, '密码变更后旧会话必须失效');
    assert.deepEqual(revoked, [key], '淘汰也要广播，否则那条 WS 隧道不会断');
  } finally {
    off();
  }
});

await t('会话自然过期：扫描器主动回收，不需要任何新请求', async () => {
  // 这是上一轮没收口的那一半：pruneExpiredSessions 只在 authenticateRequest 里跑到，
  // 用户关掉页面之后就没有新请求；已建立的 WS 不重新鉴权，会一直活到对端自己断开。
  // 扫描器把「过期→撤销→回收连接」补上，不需要任何人来问。
  let clock = Date.now();
  // 用单独的 auth 文件：本文件后面那条「密码变更」用例会重写 authFile，
  // 复用同一个文件会让这里的登录拿到 401。
  const sweepAuthFile = path.join(tmpDir, 'auth.sweep.json');
  fs.writeFileSync(
    sweepAuthFile,
    JSON.stringify({ version: 1, users: [{ username: 'owner', role: 'owner', salt, hash }] }),
    'utf8',
  );
  const auth = createLocalAuth({
    authFile: sweepAuthFile,
    sessionFile: null,
    sessionTtlMs: 80,
    now: () => clock,
  });
  const revoked = [];
  const off = auth.onSessionRevoked((key) => revoked.push(key));

  try {
    const { raw } = await login(auth);
    const expected = crypto.createHash('sha256').update(raw).digest('hex');

    // 不发任何请求，只把时钟推过 TTL
    clock += 200;
    assert.equal(revoked.length, 0, '时钟推过去还不够，得有人真的去扫');

    const stop = auth.startExpirySweeper({ intervalMs: 20 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 90));
    } finally {
      stop();
    }

    assert.deepEqual(revoked, [expected], '过期会话应被主动回收并广播同一个不可逆标识');
  } finally {
    off();
  }
});

await t('扫描器可重复启停，重复调用不叠定时器', async () => {
  const sweepAuthFile = path.join(tmpDir, 'auth.sweep2.json');
  fs.writeFileSync(
    sweepAuthFile,
    JSON.stringify({ version: 1, users: [{ username: 'owner', role: 'owner', salt, hash }] }),
    'utf8',
  );
  const auth = createLocalAuth({ authFile: sweepAuthFile, sessionFile: null, sessionTtlMs: 60_000 });
  const first = auth.startExpirySweeper({ intervalMs: 10 });
  const second = auth.startExpirySweeper({ intervalMs: 10 });
  assert.equal(second, first, '已在跑时应拿到同一个 stop，不叠第二个定时器');
  second();
  const third = auth.startExpirySweeper({ intervalMs: 10 });
  assert.notEqual(third, first, '停掉之后应该能重新起');
  third();
});

fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
