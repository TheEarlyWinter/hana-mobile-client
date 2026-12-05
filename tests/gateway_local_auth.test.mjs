/* 网关自管本地认证 + loopback_token 转发 + API 路由白名单回归测试
 *
 * 覆盖：
 *   - gateway/local-auth.mjs：scrypt 哈希校验、防爆破 429、会话持久化与重启恢复、
 *     修改密码立即作废旧会话、过期淘汰、logout 撤销、Secure Cookie 属性
 *   - isAllowedMobileApiRoute：移动端白名单放行、方法限制、桌面/管理路由与编码穿越拒绝
 *   - gateway/set-password.mjs：增/改/查/删用户 CLI，绝不输出盐或哈希
 *   - 真实子进程 gateway/server.mjs（HANA_GW_AUTH_MODE=local）+ 1.6.2-beta 风格假上游
 *     （/api/web-auth/* 404，/api/* 与 /ws 仅认 Authorization: Bearer <loopback_token>）
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  AUTH_COOKIE_NAME,
  createLocalAuth,
  hashPassword,
  loadAuthConfig,
  parseCookieValue,
  verifyPassword,
} from '../gateway/local-auth.mjs';
import { isAllowedMobileApiRoute, isWebAuthPath, rewriteUpstreamApiPath } from '../gateway/security-policy.mjs';
import { isEligibleOwnerPrincipal } from '../gateway/local-owner.mjs';
import { runCli as runSetPasswordCli } from '../gateway/set-password.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const GATEWAY = path.join(ROOT, 'gateway', 'server.mjs');
const SET_PASSWORD = path.join(ROOT, 'gateway', 'set-password.mjs');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const FAKE_LOOPBACK_TOKEN = '162_beta_fake_loopback_token_value';

let bad = 0;
async function testCase(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err?.stack || err?.message || err}`);
  }
}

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

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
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
        if (Date.now() > deadline) reject(new Error(`gateway 未就绪 (port ${port})`));
        else setTimeout(attempt, 60);
      });
    };
    attempt();
  });
}

function httpReq(port, rawPath, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const h = { connection: 'close', ...headers };
    if (body != null && h['content-length'] === undefined) {
      h['content-length'] = Buffer.byteLength(body);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
          text: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`request timeout: ${rawPath}`)));
    req.on('error', reject);
    req.end(body == null ? undefined : body);
  });
}

function wsUpgradeAndEcho(port, rawPath, { headers = {}, message = '{"type":"ping"}' } = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect(port, '127.0.0.1');
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(val);
    };
    sock.setTimeout(6000, () => finish({ status: 0, error: 'timeout' }));
    sock.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    const hdrLines = [
      `GET ${rawPath} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ];
    sock.on('connect', () => {
      sock.write(hdrLines.join('\r\n'));
    });

    let buf = Buffer.alloc(0);
    let handshakeParsed = false;
    let status = 0;

    const sendMaskedText = (text) => {
      const payload = Buffer.from(text, 'utf8');
      assert.ok(payload.length < 126);
      const mask = crypto.randomBytes(4);
      const frame = Buffer.alloc(2 + 4 + payload.length);
      frame[0] = 0x81;
      frame[1] = 0x80 | payload.length;
      mask.copy(frame, 2);
      for (let i = 0; i < payload.length; i += 1) {
        frame[6 + i] = payload[i] ^ mask[i % 4];
      }
      sock.write(frame);
    };

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshakeParsed) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        handshakeParsed = true;
        const head = buf.subarray(0, idx).toString('latin1');
        const m = /^HTTP\/1\.[01] (\d{3})/.exec(head);
        status = m ? Number(m[1]) : 0;
        buf = buf.subarray(idx + 4);
        if (status !== 101) {
          finish({ status, body: buf.toString('utf8') });
          return;
        }
        sendMaskedText(message);
      }

      if (handshakeParsed && status === 101 && buf.length >= 2) {
        const len = buf[1] & 0x7f;
        if (buf.length >= 2 + len) {
          const reply = buf.subarray(2, 2 + len).toString('utf8');
          finish({ status, reply });
        }
      }
    });
  });
}

function makeMockRes() {
  return {
    statusCode: 0,
    headers: {},
    bodyChunks: [],
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) this.bodyChunks.push(Buffer.from(chunk));
      this.writableEnded = true;
    },
    json() {
      return JSON.parse(Buffer.concat(this.bodyChunks).toString('utf8'));
    },
  };
}

function makeJsonReq({ method = 'GET', url = '/api/web-auth/session', headers = {}, body = null, ip = '127.0.0.1' } = {}) {
  const { Readable } = http.IncomingMessage ? { Readable: null } : {};
  void Readable;
  const listeners = new Map();
  const req = {
    method,
    url,
    headers: { ...headers },
    socket: { remoteAddress: ip },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
      return req;
    },
    resume() {},
    emit(ev, arg) {
      for (const fn of listeners.get(ev) || []) fn(arg);
    },
  };
  queueMicrotask(() => {
    if (body != null) req.emit('data', Buffer.from(body));
    req.emit('end');
  });
  return req;
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-local-auth-'));

try {
  await testCase('scrypt hash/verify 与 parseCookieValue 基础语义', async () => {
    const a = hashPassword('hunter2-pass');
    const b = hashPassword('hunter2-pass');
    assert.notEqual(a.salt, b.salt, '每次哈希应使用随机 salt');
    assert.notEqual(a.hash, b.hash);
    assert.equal(verifyPassword('hunter2-pass', a.salt, a.hash), true);
    assert.equal(verifyPassword('wrong-pass', a.salt, a.hash), false);
    assert.equal(verifyPassword('', a.salt, a.hash), false);
    assert.equal(verifyPassword('hunter2-pass', 'bad-salt', a.hash), false);

    assert.equal(
      parseCookieValue(`foo=1; ${AUTH_COOKIE_NAME}=tok_abc%2B1; bar=2`, AUTH_COOKIE_NAME),
      'tok_abc+1',
    );
    assert.equal(parseCookieValue('foo=1; bar=2', AUTH_COOKIE_NAME), null);
  });

  await testCase('loadAuthConfig 拒绝缺文件、非法哈希与重复用户', async () => {
    assert.throws(() => loadAuthConfig(path.join(tmpRoot, 'missing.json')));

    const badJson = path.join(tmpRoot, 'bad.json');
    await fsp.writeFile(badJson, '{not json');
    assert.throws(() => loadAuthConfig(badJson), /valid JSON/);

    const emptyUsers = path.join(tmpRoot, 'empty.json');
    await fsp.writeFile(emptyUsers, JSON.stringify({ version: 1, users: [] }));
    assert.throws(() => loadAuthConfig(emptyUsers), /non-empty users/);

    const dupeUsers = path.join(tmpRoot, 'dupe.json');
    const hp = hashPassword('secret123');
    await fsp.writeFile(
      dupeUsers,
      JSON.stringify({
        version: 1,
        users: [
          { username: 'Alice', role: 'owner', ...hp },
          { username: 'alice', role: 'member', ...hp },
        ],
      }),
    );
    assert.throws(() => loadAuthConfig(dupeUsers), /duplicate username/);
  });

  await testCase('createLocalAuth：登录、防爆破 429、持久化恢复、改密作废与登出', async () => {
    const authFile = path.join(tmpRoot, 'auth.json');
    const sessionFile = path.join(tmpRoot, 'sessions.json');
    const hp = hashPassword('correct-pw-1');
    await fsp.writeFile(authFile, JSON.stringify({ version: 1, users: [{ username: 'qingyu', role: 'owner', ...hp }] }));

    let nowMs = 1_700_000_000_000;
    let logoutCalled = 0;
    const ownerInfo = { serverId: 'srv-1', serverNodeId: 'node-1', studioId: 'studio-1' };

    const auth = createLocalAuth({
      authFile,
      sessionFile,
      sessionTtlMs: 60_000,
      secureCookie: true,
      getOwnerInfo: () => ({ ok: true, info: ownerInfo }),
      onLogout: () => {
        logoutCalled += 1;
      },
      now: () => nowMs,
      maxFailuresPerIp: 3,
      maxFailuresPerUser: 5,
      rateWindowMs: 10_000,
    });

    // 1. 失败 3 次触发 429
    for (let i = 0; i < 3; i += 1) {
      const res = makeMockRes();
      await auth.handleRequest(
        makeJsonReq({
          method: 'POST',
          url: '/api/web-auth/login',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'qingyu', password: 'bad' }),
          ip: '10.0.0.5',
        }),
        res,
      );
      assert.equal(res.statusCode, 401);
    }
    const blockedRes = makeMockRes();
    await auth.handleRequest(
      makeJsonReq({
        method: 'POST',
        url: '/api/web-auth/login',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'qingyu', password: 'correct-pw-1' }),
        ip: '10.0.0.5',
      }),
      blockedRes,
    );
    assert.equal(blockedRes.statusCode, 429);
    assert.ok(Number(blockedRes.headers['retry-after']) >= 1);

    // 2. 另一个 IP 正常登录，验证 Secure Cookie + principal + 磁盘只存哈希
    const loginRes = makeMockRes();
    await auth.handleRequest(
      makeJsonReq({
        method: 'POST',
        url: '/api/web-auth/login',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'qingyu', password: 'correct-pw-1' }),
        ip: '10.0.0.9',
      }),
      loginRes,
    );
    assert.equal(loginRes.statusCode, 200);
    const setCookie = String(loginRes.headers['set-cookie'] || '');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Secure/);
    const rawCookie = setCookie.split(';')[0];
    const rawToken = rawCookie.slice(`${AUTH_COOKIE_NAME}=`.length);
    const body = loginRes.json();
    assert.equal(body.ok, true);
    assert.equal(isEligibleOwnerPrincipal(body.principal, ownerInfo), true);

    const diskSessionsRaw = await fsp.readFile(sessionFile, 'utf8');
    assert.equal(diskSessionsRaw.includes(rawToken), false, '磁盘绝不能存明文 token');

    // 3. 新建实例模拟重启，从 sessions.local.json 恢复会话
    const authReloaded = createLocalAuth({
      authFile,
      sessionFile,
      sessionTtlMs: 60_000,
      getOwnerInfo: () => ({ ok: true, info: ownerInfo }),
      now: () => nowMs,
    });
    const checkAfterRestart = authReloaded.authenticateRequest({ headers: { cookie: rawCookie } });
    assert.equal(checkAfterRestart.ok, true);

    // 4. 修改密码（推进 mtime）后，旧会话立即作废
    nowMs += 2000;
    const hp2 = hashPassword('new-pw-2');
    await fsp.writeFile(authFile, JSON.stringify({ version: 1, users: [{ username: 'qingyu', role: 'owner', ...hp2 }] }));
    const futureTime = new Date(Date.now() + 5000);
    await fsp.utimes(authFile, futureTime, futureTime);
    assert.equal(authReloaded.authenticateRequest({ headers: { cookie: rawCookie } }).ok, false);

    // 5. logout 清 Cookie 并触发回调
    const login2 = makeMockRes();
    await authReloaded.handleRequest(
      makeJsonReq({
        method: 'POST',
        url: '/api/web-auth/login',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'qingyu', password: 'new-pw-2' }),
        ip: '10.0.0.9',
      }),
      login2,
    );
    const cookie2 = String(login2.headers['set-cookie']).split(';')[0];
    const outRes = makeMockRes();
    await auth.handleRequest(
      makeJsonReq({ method: 'POST', url: '/api/web-auth/logout', headers: { cookie: cookie2 } }),
      outRes,
    );
    assert.equal(outRes.statusCode, 200);
    assert.equal(logoutCalled, 1);
    assert.match(String(outRes.headers['set-cookie']), /Max-Age=0/);
  });

  await testCase('isWebAuthPath 与 isAllowedMobileApiRoute 严格白名单', async () => {
    assert.equal(isWebAuthPath('/api/web-auth/login'), true);
    assert.equal(isWebAuthPath('/api/web-auth/session/'), true);
    assert.equal(isWebAuthPath('/api/web-auth/other'), false);

    // 1.6.2-beta 路径改写：仅将 /api/mobile/workspace/* 改写为 /api/workspace/*（保留 query）
    assert.equal(
      rewriteUpstreamApiPath('/api/mobile/workspace/content?mountId=default&name=a%20b.txt'),
      '/api/workspace/content?mountId=default&name=a%20b.txt',
    );
    assert.equal(rewriteUpstreamApiPath('/api/mobile/workspace/files?subdir=src'), '/api/workspace/files?subdir=src');
    assert.equal(rewriteUpstreamApiPath('/api/mobile/workspace/search?q=hi'), '/api/workspace/search?q=hi');
    assert.equal(rewriteUpstreamApiPath('/api/mobile/workspace/upload'), '/api/workspace/upload');
    assert.equal(rewriteUpstreamApiPath('/api/mobile/workspace/actions/'), '/api/workspace/actions');
    assert.equal(rewriteUpstreamApiPath('/api/mobile/bootstrap?v=1'), '/api/mobile/bootstrap?v=1');

    // 放行路由
    assert.equal(isAllowedMobileApiRoute('GET', '/api/mobile/bootstrap?v=1'), true);
    assert.equal(isAllowedMobileApiRoute('HEAD', '/api/avatar/user'), true);
    assert.equal(isAllowedMobileApiRoute('POST', '/api/sessions/new'), true);
    assert.equal(isAllowedMobileApiRoute('GET', '/api/pending-decisions'), true);
    assert.equal(isAllowedMobileApiRoute('POST', '/api/pending-decisions/tool/dec_1/answer'), true);
    assert.equal(isAllowedMobileApiRoute('POST', '/api/node-operation-approvals/conf_1'), true);
    assert.equal(isAllowedMobileApiRoute('GET', '/api/workspace/content?name=a.txt'), true);
    assert.equal(isAllowedMobileApiRoute('DELETE', '/api/approval-rules/rule_1'), true);
    assert.equal(isAllowedMobileApiRoute('GET', '/api/cards/c_1/assets/app%20v2.js'), true);

    // 错误方法拒绝
    assert.equal(isAllowedMobileApiRoute('GET', '/api/sessions/new'), false);
    assert.equal(isAllowedMobileApiRoute('POST', '/api/mobile/bootstrap'), false);
    assert.equal(isAllowedMobileApiRoute('DELETE', '/api/sessions'), false);

    // 桌面端高危接口与未登记路由必须拒绝
    for (const [method, url] of [
      ['POST', '/api/upload'],
      ['GET', '/api/relay/status'],
      ['POST', '/api/studios'],
      ['GET', '/api/studio/package/export'],
      ['GET', '/api/extensions/list'],
      ['GET', '/api/preferences/computer-use/permissions'],
      ['POST', '/api/ws-ticket'],
      ['GET', '/api/workspace/../studios'],
      ['GET', '/api/cards/c1/%2e%2e/studios'],
      ['GET', '/api/avatars%2f../admin'],
      ['GET', '/api/sessions\0'],
    ]) {
      assert.equal(isAllowedMobileApiRoute(method, url), false, `应拒绝 ${method} ${url}`);
    }
  });

  await testCase('set-password.mjs CLI：写入/列出/改密/删除，绝不打印哈希', async () => {
    const cliFile = path.join(tmpRoot, 'cli-auth.json');

    const runSpawn = (args, stdinText = '') =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [SET_PASSWORD, ...args], {
          cwd: ROOT,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (c) => {
          out += c.toString('utf8');
        });
        child.stderr.on('data', (c) => {
          err += c.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, out, err }));
        child.stdin.end(stdinText);
      });

    const add = await runSpawn(['--file', cliFile, '--username', 'hanako', '--password-stdin'], 'pass-1234\n');
    assert.equal(add.code, 0, add.err);
    assert.match(add.out, /added user: hanako/);

    const addSecond = await runSpawn(
      ['--file', cliFile, '--username', 'partner', '--role', 'member', '--password-stdin'],
      'pass-5678\n',
    );
    assert.equal(addSecond.code, 0, addSecond.err);

    const list = await runSpawn(['--file', cliFile, '--list']);
    assert.equal(list.code, 0, list.err);
    assert.match(list.out, /hanako\towner/);
    assert.match(list.out, /partner\tmember/);

    const cfg = loadAuthConfig(cliFile);
    assert.equal(list.out.includes(cfg.users[0].hash), false, '--list 不能泄露 hash');
    assert.equal(list.out.includes(cfg.users[0].salt), false, '--list 不能泄露 salt');

    const del = await runSpawn(['--file', cliFile, '--delete', 'partner']);
    assert.equal(del.code, 0, del.err);
    assert.equal(loadAuthConfig(cliFile).users.length, 1);

    // PowerShell 管道喂 stdin 时可能携带 UTF-8 BOM + CRLF，必须剥掉开头 BOM 防止密码首字符错位导致 401
    const bomUpdate = await runSpawn(
      ['--file', cliFile, '--username', 'hanako', '--password-stdin'],
      '\uFEFFbom-pass-99\r\n',
    );
    assert.equal(bomUpdate.code, 0, bomUpdate.err);
    const bomUser = loadAuthConfig(cliFile).users.find((u) => u.username === 'hanako');
    assert.ok(bomUser);
    assert.equal(verifyPassword('bom-pass-99', bomUser.salt, bomUser.hash), true, '带 UTF-8 BOM 的 stdin 密码应剥离 BOM 后可正常校验');
    assert.equal(verifyPassword('\uFEFFbom-pass-99', bomUser.salt, bomUser.hash), false, 'BOM 不应保留为密码首字符');

    // keep exported runCli imported cleanly
    assert.equal(typeof runSetPasswordCli, 'function');
  });

  await testCase('真实网关（local 模式）+ 1.6.2-beta 风格假上游端到端验证', async () => {
    const hanaHome = path.join(tmpRoot, 'e2e-hana-home');
    const sessionFilesDir = path.join(hanaHome, 'session-files');
    await fsp.mkdir(sessionFilesDir, { recursive: true });
    const sampleFile = path.join(sessionFilesDir, 'hello.png');
    await fsp.writeFile(sampleFile, TINY_PNG);

    const authFile = path.join(tmpRoot, 'e2e-auth.json');
    const sessionFile = path.join(tmpRoot, 'e2e-sessions.json');
    const hp = hashPassword('mobile-pass-99');
    await fsp.writeFile(
      authFile,
      JSON.stringify({ version: 1, users: [{ username: 'qingyu', role: 'owner', ...hp }] }),
    );

    const upstreamHits = [];
    const upstream = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/web-auth')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"not_found"}');
        return;
      }

      const authHeader = String(req.headers.authorization || '');
      upstreamHits.push({
        method: req.method,
        path: url.pathname,
        auth: authHeader,
        hasCookie: Boolean(req.headers.cookie),
        hasOrigin: Boolean(req.headers.origin),
        host: req.headers.host,
      });

      if (authHeader !== `Bearer ${FAKE_LOOPBACK_TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"unauthorized"}');
        return;
      }

      if (url.pathname === '/api/mobile/bootstrap') {
        res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'should_not_leak=1' });
        res.end(JSON.stringify({ locale: 'zh-CN', agentName: 'Hana' }));
        return;
      }
      if (url.pathname === '/api/avatar/user') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': TINY_PNG.length });
        res.end(TINY_PNG);
        return;
      }
      if (url.pathname === '/api/sessions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ sessionId: 's1', title: 'Test', messageCount: 2, status: { isStreaming: false } }]));
        return;
      }
      if (url.pathname === '/api/workspace/content') {
        const fileBuf = Buffer.from('0123456789abcdef', 'utf8');
        const range = String(req.headers.range || '');
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (match) {
          const start = Number(match[1]);
          const end = Math.min(fileBuf.length - 1, Number(match[2]));
          const slice = fileBuf.subarray(start, end + 1);
          res.writeHead(206, {
            'content-type': 'text/plain; charset=utf-8',
            'content-range': `bytes ${start}-${end}/${fileBuf.length}`,
            'content-length': slice.length,
            etag: '"w-note-v1"',
            'x-hana-file-mtimems': '1700000000000',
            'x-hana-file-size': String(fileBuf.length),
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': fileBuf.length,
          etag: '"w-note-v1"',
        });
        res.end(fileBuf);
        return;
      }
      if (url.pathname === '/api/upload') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.equal(fs.existsSync(body.paths[0]), true, '中转临时文件必须存在');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ uploads: [{ fileId: 'f_1', name: path.basename(body.paths[0]), size: 4 }] }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"unknown"}');
    });

    const upstreamSockets = new Set();
    upstream.on('upgrade', (req, socket) => {
      upstreamSockets.add(socket);
      socket.once('close', () => upstreamSockets.delete(socket));
      const authHeader = String(req.headers.authorization || '');
      upstreamHits.push({
        method: 'UPGRADE',
        path: req.url,
        auth: authHeader,
        hasCookie: Boolean(req.headers.cookie),
      });
      if (authHeader !== `Bearer ${FAKE_LOOPBACK_TOKEN}`) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      const key = String(req.headers['sec-websocket-key'] || '');
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          '',
        ].join('\r\n'),
      );
      socket.on('data', (chunk) => {
        if (chunk.length >= 6 && (chunk[0] & 0x0f) === 0x1) {
          const masked = (chunk[1] & 0x80) !== 0;
          const len = chunk[1] & 0x7f;
          const offset = 2 + (masked ? 4 : 0);
          const payload = Buffer.from(chunk.subarray(offset, offset + len));
          if (masked) {
            const mask = chunk.subarray(2, 6);
            for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
          }
          const out = Buffer.alloc(2 + payload.length);
          out[0] = 0x81;
          out[1] = payload.length;
          payload.copy(out, 2);
          socket.write(out);
        }
      });
    });

    const upstreamPort = await listen(upstream);
    await fsp.writeFile(
      path.join(hanaHome, 'server-info.json'),
      JSON.stringify({
        pid: process.pid,
        port: upstreamPort,
        token: FAKE_LOOPBACK_TOKEN,
        serverId: 'srv-e2e',
        serverNodeId: 'node-e2e',
        studioId: 'studio-e2e',
        userId: 'local-owner',
      }),
      { mode: 0o600 },
    );

    const gwPort = await freePort();
    const gwOrigin = `http://127.0.0.1:${gwPort}`;
    const child = spawn(process.execPath, [GATEWAY], {
      cwd: ROOT,
      env: {
        ...process.env,
        HANA_GATEWAY_LOG: 'off',
        HANA_HOME: hanaHome,
        HANA_UPSTREAM_HOST: '127.0.0.1',
        HANA_UPSTREAM_PORT: String(upstreamPort),
        HANA_GW_HOST: '127.0.0.1',
        HANA_GW_PORT: String(gwPort),
        HANA_GW_LOG_WS: '',
        HANA_GW_AUTH_MODE: 'local',
        HANA_GW_AUTH_FILE: authFile,
        HANA_GW_SESSION_FILE: sessionFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let gwLog = '';
    child.stdout.on('data', (c) => {
      gwLog += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      gwLog += c.toString('utf8');
    });

    try {
      await waitTcp(gwPort);

      // 1. 未登录状态：session=false，受保护路由全部 401 且不打上游
      const sess0 = await httpReq(gwPort, '/api/web-auth/session');
      assert.equal(sess0.status, 200);
      assert.deepEqual(JSON.parse(sess0.text), { authenticated: false, principal: null });

      const unauthBoot = await httpReq(gwPort, '/api/mobile/bootstrap');
      assert.equal(unauthBoot.status, 401);

      const unauthDigest = await httpReq(gwPort, '/gw/session-digest');
      assert.equal(unauthDigest.status, 401);

      const unauthFile = await httpReq(gwPort, `/gw/file/${Buffer.from(sampleFile).toString('base64url')}`);
      assert.equal(unauthFile.status, 401);

      const unauthWs = await wsUpgradeAndEcho(gwPort, '/ws', { headers: { Origin: gwOrigin } });
      assert.equal(unauthWs.status, 401);
      assert.equal(upstreamHits.length, 0, '未登录请求绝不能到达上游或带上 bearer');

      // 2. 登录（错误密码 -> 401，正确密码 -> 200 + Cookie）
      const badLogin = await httpReq(gwPort, '/api/web-auth/login', {
        method: 'POST',
        headers: { Origin: gwOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'qingyu', password: 'wrong' }),
      });
      assert.equal(badLogin.status, 401);

      const okLogin = await httpReq(gwPort, '/api/web-auth/login', {
        method: 'POST',
        headers: { Origin: gwOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'qingyu', password: 'mobile-pass-99' }),
      });
      assert.equal(okLogin.status, 200);
      const gwCookie = String(okLogin.headers['set-cookie']).split(';')[0];
      assert.ok(gwCookie.startsWith(`${AUTH_COOKIE_NAME}=`));

      // 3. 已登录会话查询
      const sess1 = await httpReq(gwPort, '/api/web-auth/session', { headers: { Cookie: gwCookie } });
      assert.equal(sess1.status, 200);
      const sess1Body = JSON.parse(sess1.text);
      assert.equal(sess1Body.authenticated, true);
      assert.equal(sess1Body.principal.studioId, 'studio-e2e');

      // 4. API 反代：注入 Bearer，剥 Cookie 与 Origin，屏蔽上游 set-cookie
      const boot = await httpReq(gwPort, '/api/mobile/bootstrap', {
        headers: { Cookie: gwCookie, Origin: gwOrigin },
      });
      assert.equal(boot.status, 200);
      assert.equal(boot.headers['set-cookie'], undefined);
      assert.equal(JSON.parse(boot.text).agentName, 'Hana');
      const bootHit = upstreamHits.at(-1);
      assert.equal(bootHit.auth, `Bearer ${FAKE_LOOPBACK_TOKEN}`);
      assert.equal(bootHit.hasCookie, false);
      assert.equal(bootHit.hasOrigin, false);
      assert.equal(bootHit.host, `127.0.0.1:${upstreamPort}`);

      // 5. 白名单拦阻：桌面管理接口返回 403 且不打上游
      const hitsBeforeBlock = upstreamHits.length;
      for (const [method, rawPath] of [
        ['GET', '/api/studios'],
        ['POST', '/api/upload'],
        ['GET', '/api/relay/status'],
      ]) {
        const blocked = await httpReq(gwPort, rawPath, {
          method,
          headers: { Cookie: gwCookie, ...(method === 'POST' ? { Origin: gwOrigin, 'Content-Type': 'application/json' } : {}) },
          body: method === 'POST' ? '{}' : null,
        });
        assert.equal(blocked.status, 403, `${method} ${rawPath} 应 403`);
        assert.equal(JSON.parse(blocked.text).error, 'api_route_not_allowed');
      }
      assert.equal(upstreamHits.length, hitsBeforeBlock);

      // 6. 大文件上传中转 /gw/upload-file -> 上游 /api/upload 带 Bearer
      const up = await httpReq(
        gwPort,
        `/gw/upload-file?sessionPath=${encodeURIComponent('/tmp/s1')}&name=pic.png&mimeType=image%2Fpng`,
        {
          method: 'POST',
          headers: { Cookie: gwCookie, Origin: gwOrigin },
          body: TINY_PNG,
        },
      );
      assert.equal(up.status, 200, up.text);
      assert.equal(JSON.parse(up.text).uploads[0].fileId, 'f_1');

      // 7. 头像聚合、会话摘要、会话文件读取（server.mjs 启用了 sharp 缩放，PNG 会转成 WebP）
      const av = await httpReq(gwPort, '/api/mobile/avatars?ids=user', { headers: { Cookie: gwCookie } });
      assert.equal(av.status, 200);
      assert.match(JSON.parse(av.text).avatars.user, /^data:image\/(?:webp|png);base64,/);

      const dg = await httpReq(gwPort, '/gw/session-digest', { headers: { Cookie: gwCookie } });
      assert.equal(dg.status, 200);
      assert.equal(JSON.parse(dg.text).sessions[0].sessionId, 's1');

      const sf = await httpReq(gwPort, `/gw/file/${Buffer.from(sampleFile).toString('base64url')}`, {
        headers: { Cookie: gwCookie },
      });
      assert.equal(sf.status, 200);

      // 7b. /api/mobile/workspace/content 透明改写到 /api/workspace/content，强制附件头+CSP，并透传 Range 206
      const dlCompat = await httpReq(gwPort, '/api/mobile/workspace/content?mountId=default&name=note.txt', {
        headers: { Cookie: gwCookie },
      });
      assert.equal(dlCompat.status, 200);
      assert.equal(dlCompat.text, '0123456789abcdef');
      assert.match(String(dlCompat.headers['content-disposition'] || ''), /^attachment;/);
      assert.match(String(dlCompat.headers['content-security-policy'] || ''), /sandbox/);
      assert.equal(dlCompat.headers['x-content-type-options'], 'nosniff');
      assert.equal(upstreamHits.at(-1).path, '/api/workspace/content');

      const ranged = await httpReq(gwPort, '/api/workspace/content?mountId=default&name=note.txt', {
        headers: { Cookie: gwCookie, Range: 'bytes=0-3', 'Accept-Encoding': 'gzip' },
      });
      assert.equal(ranged.status, 206);
      assert.equal(ranged.text, '0123');
      assert.equal(ranged.headers['content-range'], 'bytes 0-3/16');
      assert.equal(ranged.headers['content-encoding'], undefined, '206 区间响应不得二次 gzip');
      assert.equal(ranged.headers.etag, '"w-note-v1"');

      // 8. WebSocket 握手与消息收发：上游收到 Bearer 且无 Cookie
      const ws = await wsUpgradeAndEcho(gwPort, '/ws?client=mobile', {
        headers: { Cookie: gwCookie, Origin: gwOrigin },
        message: '{"type":"hello"}',
      });
      assert.equal(ws.status, 101);
      assert.equal(ws.reply, '{"type":"hello"}');
      const wsHit = upstreamHits.find((h) => h.method === 'UPGRADE');
      assert.equal(wsHit.auth, `Bearer ${FAKE_LOOPBACK_TOKEN}`);
      assert.equal(wsHit.hasCookie, false);

      // 9. 登出后原 Cookie 失效
      const out = await httpReq(gwPort, '/api/web-auth/logout', {
        method: 'POST',
        headers: { Cookie: gwCookie, Origin: gwOrigin },
      });
      assert.equal(out.status, 200);
      const afterOut = await httpReq(gwPort, '/api/mobile/bootstrap', { headers: { Cookie: gwCookie } });
      assert.equal(afterOut.status, 401);
    } finally {
      if (child.exitCode === null) child.kill();
      for (const s of upstreamSockets) s.destroy();
      upstream.closeAllConnections?.();
      await new Promise((resolve) => upstream.close(resolve));
      if (bad > 0 && gwLog) console.error('gateway log:\n' + gwLog);
    }
  });
} finally {
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

if (bad > 0) {
  process.exitCode = 1;
}
