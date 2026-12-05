/* 网关有界工作区搜索（gateway/workspace-search.mjs）回归测试。
 *
 * 覆盖：
 *   1. searchLocalWorkspace：BFS 浅层命中、字段形状（size/mtime/parentSubdir/isDir）、目录 size=null
 *   2. 重型目录忽略：.git / .hana / node_modules / artifacts 内部文件不扫描、不返回
 *   3. 符号链接防环：跳过 symlink，绝不陷入目录环或越界
 *   4. 硬上限截断：maxResults 与 maxVisited 准确截断并置 truncated: true
 *   5. 真实 gateway/server.mjs（HANA_GW_AUTH_MODE=local）端到端：
 *      - 未登录 401
 *      - 登录后 /api/workspace/search 与 /api/mobile/workspace/search 返回 200，且 mock 上游零收到 /api/workspace/search
 *      - 空查询直接返回空结果；mountId=default 缺 agentId 回 400；非 local_fs 回 501 不回落上游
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
import { searchLocalWorkspace } from '../gateway/workspace-search.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const GATEWAY = path.join(ROOT, 'gateway', 'server.mjs');
const FAKE_LOOPBACK_TOKEN = 'fake_ws_search_loopback_token';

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
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try {
          json = JSON.parse(buf.toString('utf8'));
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8'), json });
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`timeout ${method} ${rawPath}`)));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function seedFixtureWorkspace(rootDir) {
  await fsp.mkdir(path.join(rootDir, 'docs'), { recursive: true });
  await fsp.mkdir(path.join(rootDir, 'node_modules', 'pkg'), { recursive: true });
  await fsp.mkdir(path.join(rootDir, '.git', 'objects'), { recursive: true });
  await fsp.mkdir(path.join(rootDir, '.hana', 'cache'), { recursive: true });
  await fsp.mkdir(path.join(rootDir, 'artifacts', 'old-run'), { recursive: true });

  await fsp.writeFile(path.join(rootDir, 'HANDOFF.md'), '# Handoff\n', 'utf8');
  await fsp.writeFile(path.join(rootDir, 'docs', 'handoff-notes.md'), '# Notes\n', 'utf8');
  await fsp.writeFile(path.join(rootDir, 'node_modules', 'pkg', 'HANDOFF-ignored.md'), 'skip\n', 'utf8');
  await fsp.writeFile(path.join(rootDir, '.git', 'objects', 'HANDOFF-git.md'), 'skip\n', 'utf8');
  await fsp.writeFile(path.join(rootDir, '.hana', 'cache', 'HANDOFF-hana.md'), 'skip\n', 'utf8');
  await fsp.writeFile(path.join(rootDir, 'artifacts', 'old-run', 'HANDOFF-art.md'), 'skip\n', 'utf8');

  // 创建可控符号链接（Windows 无管理员权限下若 EPERM 则静默跳过）
  try {
    await fsp.symlink(rootDir, path.join(rootDir, 'loop-link'), 'junction');
  } catch {
    // 非提权环境下忽略
  }
  try {
    await fsp.symlink(path.join(rootDir, 'HANDOFF.md'), path.join(rootDir, 'HANDOFF-symlink.md'), 'file');
  } catch {
    // 非提权环境下忽略
  }
}

await testCase('searchLocalWorkspace：浅层 BFS 命中、字段对齐与目录忽略/symlink 防护', async () => {
  const wsDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-ws-search-unit-'));
  try {
    await seedFixtureWorkspace(wsDir);

    const res = await searchLocalWorkspace(wsDir, 'handoff');
    assert.equal(res.truncated, false);
    const paths = res.results.map((r) => r.relativePath);
    assert.deepEqual(paths, ['HANDOFF.md', 'docs/handoff-notes.md']);

    assert.equal(res.results[0].name, 'HANDOFF.md');
    assert.equal(res.results[0].parentSubdir, '');
    assert.equal(res.results[0].isDir, false);
    assert.equal(typeof res.results[0].size, 'number');
    assert.ok(res.results[0].size > 0);
    assert.match(res.results[0].mtime, /^\d{4}-\d{2}-\d{2}T/);

    assert.equal(res.results[1].parentSubdir, 'docs');

    // 目录本身名字符合时可命中且 size === null
    const dirRes = await searchLocalWorkspace(wsDir, 'docs');
    const docsDir = dirRes.results.find((r) => r.relativePath === 'docs');
    assert.ok(docsDir);
    assert.equal(docsDir.isDir, true);
    assert.equal(docsDir.size, null);

    // 确认重目录名称本身可命中，但其内部文件绝不返回
    const nmRes = await searchLocalWorkspace(wsDir, 'node_modules');
    assert.deepEqual(
      nmRes.results.map((r) => r.relativePath),
      ['node_modules'],
    );
  } finally {
    await fsp.rm(wsDir, { recursive: true, force: true });
  }
});

await testCase('searchLocalWorkspace：maxResults 与 maxVisited 硬上限准确截断并标 truncated=true', async () => {
  const wsDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-ws-search-limit-'));
  try {
    for (let i = 0; i < 15; i += 1) {
      await fsp.writeFile(path.join(wsDir, `item-${String(i).padStart(2, '0')}.txt`), 'x', 'utf8');
    }

    const r1 = await searchLocalWorkspace(wsDir, 'item-', { maxResults: 5 });
    assert.equal(r1.results.length, 5);
    assert.equal(r1.truncated, true);

    const r2 = await searchLocalWorkspace(wsDir, 'nonexistent', { maxVisited: 4 });
    assert.equal(r2.results.length, 0);
    assert.equal(r2.truncated, true);
    assert.ok(r2.visited >= 4 && r2.visited <= 5);
  } finally {
    await fsp.rm(wsDir, { recursive: true, force: true });
  }
});

await testCase('真实网关集成：local 模式下网关本地接管工作区搜索，绝不转发到卡死上游路由', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-ws-search-gw-'));
  const hanaHome = path.join(tmpRoot, 'hanako');
  const wsLocalDir = path.join(tmpRoot, 'ws-local');
  const authFile = path.join(tmpRoot, 'auth.local.json');
  const sessionFile = path.join(tmpRoot, 'sessions.local.json');
  await fsp.mkdir(hanaHome, { recursive: true });
  await fsp.mkdir(wsLocalDir, { recursive: true });
  await seedFixtureWorkspace(wsLocalDir);

  let upstreamSearchCalls = 0;
  let upstreamFilesCalls = 0;

  const upstream = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api/workspace/search') {
      upstreamSearchCalls += 1;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'should_not_hit_upstream_search' }));
      return;
    }
    if (u.pathname === '/api/workspace/files') {
      upstreamFilesCalls += 1;
      assert.equal(req.headers.authorization, `Bearer ${FAKE_LOOPBACK_TOKEN}`);
      const mountId = u.searchParams.get('mountId') || 'default';
      if (mountId === 'mount_remote') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            rootId: 'mount_remote',
            mountId: 'mount_remote',
            mount: { id: 'mount_remote', provider: 'cloud_s3' },
            files: [],
            agentId: null,
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          rootId: mountId,
          mountId,
          mount: {
            id: mountId,
            mountId,
            provider: 'local_fs',
            nativeRootPath: wsLocalDir,
          },
          files: [],
          agentId: u.searchParams.get('agentId') || null,
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  let gwChild = null;
  try {
    const upstreamPort = await listen(upstream);
    await fsp.writeFile(
      path.join(hanaHome, 'server-info.json'),
      JSON.stringify({
        pid: process.pid,
        port: upstreamPort,
        token: FAKE_LOOPBACK_TOKEN,
        serverId: 'srv-ws',
        serverNodeId: 'node-ws',
        studioId: 'studio-ws',
      }),
      'utf8',
    );
    await fsp.writeFile(
      authFile,
      JSON.stringify({
        version: 1,
        users: [{ username: 'tester', role: 'owner', ...hashPassword('pw-ws-test-123') }],
      }),
      'utf8',
    );

    const gwPort = await freePort();
    gwChild = spawn(process.execPath, [GATEWAY], {
      cwd: ROOT,
      env: {
        ...process.env,
        HANA_GATEWAY_LOG: 'off',
        HANA_GW_HOST: '127.0.0.1',
        HANA_GW_PORT: String(gwPort),
        HANA_UPSTREAM_HOST: '127.0.0.1',
        HANA_UPSTREAM_PORT: String(upstreamPort),
        HANA_HOME: hanaHome,
        HANA_GW_AUTH_MODE: 'local',
        HANA_GW_AUTH_FILE: authFile,
        HANA_GW_SESSION_FILE: sessionFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let gwLog = '';
    gwChild.stdout.on('data', (c) => { gwLog += c.toString('utf8'); });
    gwChild.stderr.on('data', (c) => { gwLog += c.toString('utf8'); });
    try {
      await waitTcp(gwPort);
    } catch (err) {
      throw new Error(`${err.message}\n${gwLog}`);
    }

    // 1. 未登录 401
    const unauth = await httpReq(gwPort, '/api/workspace/search?mountId=mount_1&q=HANDOFF');
    assert.equal(unauth.status, 401);

    // 2. 登录拿到 Cookie
    const login = await httpReq(gwPort, '/api/web-auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${gwPort}`,
      },
      body: JSON.stringify({ username: 'tester', password: 'pw-ws-test-123' }),
    });
    assert.equal(login.status, 200);
    const cookie = String(login.headers['set-cookie']?.[0] || '').split(';')[0];
    assert.ok(cookie.startsWith('hana_gw_session='));

    // 3. 缺 agentId 的 default mount 回 400
    const badDefault = await httpReq(gwPort, '/api/workspace/search?mountId=default&q=HANDOFF', {
      headers: { cookie },
    });
    assert.equal(badDefault.status, 400);

    // 4. 空查询直接返回空数组，不请求上游
    const emptyQ = await httpReq(gwPort, '/api/workspace/search?mountId=mount_1&q=%20%20', {
      headers: { cookie },
    });
    assert.equal(emptyQ.status, 200);
    assert.deepEqual(emptyQ.json.results, []);
    assert.equal(upstreamFilesCalls, 0);

    // 5. 正常搜索走网关本地 BFS（首次拿一次 mount meta，第二次命中网关缓存），上游 0 次 search
    const hit1 = await httpReq(gwPort, '/api/workspace/search?mountId=mount_1&q=HANDOFF', {
      headers: { cookie },
    });
    assert.equal(hit1.status, 200);
    assert.deepEqual(
      hit1.json.results.map((r) => r.relativePath),
      ['HANDOFF.md', 'docs/handoff-notes.md'],
    );
    assert.equal(upstreamFilesCalls, 1);

    const hit2 = await httpReq(gwPort, '/api/mobile/workspace/search?mountId=mount_1&q=notes', {
      headers: { cookie },
    });
    assert.equal(hit2.status, 200);
    assert.deepEqual(
      hit2.json.results.map((r) => r.relativePath),
      ['docs/handoff-notes.md'],
    );
    assert.equal(upstreamFilesCalls, 1, '短期挂载元数据缓存应命中');

    // 6. 非 local_fs 挂载回 501，绝不转发到上游 /api/workspace/search
    const nonLocal = await httpReq(gwPort, '/api/workspace/search?mountId=mount_remote&q=HANDOFF', {
      headers: { cookie },
    });
    assert.equal(nonLocal.status, 501);
    assert.equal(upstreamSearchCalls, 0, 'mock 上游绝不能收到任何 /api/workspace/search 请求');
  } finally {
    if (gwChild && gwChild.exitCode === null) gwChild.kill();
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(() => resolve()));
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

if (bad) {
  console.log(`\n${bad} 个用例失败`);
  process.exitCode = 1;
}
