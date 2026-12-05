/* 上游只读协议契约探针（scripts/probe-upstream.mjs）单测。
 *
 * 全程使用临时目录 + 本进程 mock HTTP/WS 服务器，不访问真实 ~/.hanako 或外部网络。
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formatReport, probeUpstream } from '../scripts/probe-upstream.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PROBE_SCRIPT = path.join(ROOT, 'scripts', 'probe-upstream.mjs');
const TEST_TOKEN = 'test-probe-secret-token-xyz';
const SENSITIVE_FILENAME = 'secret-note-file.txt';

const tests = [];
function t(name, fn) {
  tests.push([name, fn]);
}

async function createMockUpstream({
  emptySessions = false,
  emptyFile = false,
  rangeUnsupported = false,
  breakPendingDecisions = false,
  breakModels = false,
  rejectWs = false,
  legacyWebAuthStatus = 404,
} = {}) {
  const seenAuthHeaders = [];
  const wsSockets = new Set();

  const server = http.createServer((req, res) => {
    seenAuthHeaders.push(req.headers.authorization || '');
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const p = u.pathname;

    if (req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'method_not_allowed' }));
      return;
    }

    if (p === '/api/mobile/bootstrap') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ locale: 'zh-CN', homeFolder: 'C:/tmp/home', agents: [{ id: 'hana', name: 'Hana' }] }));
      return;
    }
    if (p === '/api/sessions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(emptySessions ? [] : [{ path: 's1.jsonl', sessionId: 's1', title: 'Test' }]));
      return;
    }
    if (p === '/api/sessions/messages') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ messages: [], blocks: [], hasMore: false }));
      return;
    }
    if (p === '/api/session-permission-mode') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mode: 'workspace_write', accessMode: 'workspace_write', defaultMode: 'workspace_write' }));
      return;
    }
    if (p === '/api/pending-decisions') {
      if (breakPendingDecisions) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ decisions: [] }));
      return;
    }
    if (p === '/api/studio/workspaces') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ studioId: 'studio-test', workspaces: [] }));
      return;
    }
    if (p === '/api/workspace/files') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          mountId: 'm1',
          agentId: 'hana',
          files: [{ name: SENSITIVE_FILENAME, isDir: false, size: emptyFile ? 0 : 128 }],
        }),
      );
      return;
    }
    if (p === '/api/workspace/content') {
      if (rangeUnsupported) {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('hello world');
        return;
      }
      if (emptyFile) {
        res.writeHead(416, { 'content-range': 'bytes */0' });
        res.end();
        return;
      }
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': 'bytes 0-0/128',
        'accept-ranges': 'bytes',
        etag: '"etag-1"',
        'x-hana-file-mtimems': '1700000000000',
      });
      res.end('h');
      return;
    }
    if (p === '/api/workspace/search') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mountId: 'm1', query: u.searchParams.get('q') || '', results: [] }));
      return;
    }
    if (p === '/api/skills') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ skills: [{ name: 'skill-a' }] }));
      return;
    }
    if (p === '/api/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(breakModels ? { unexpected: true } : { models: [{ id: 'm-1' }] }));
      return;
    }
    if (p === '/api/desk/activities') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ activities: [] }));
      return;
    }
    if (p === '/api/desk/cron') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jobs: [] }));
      return;
    }
    if (p === '/api/feed/slate') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ slateId: 'slate-1', items: [] }));
      return;
    }
    if (p === '/api/web-auth/session') {
      res.writeHead(legacyWebAuthStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ authenticated: false }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  server.on('upgrade', (req, socket) => {
    seenAuthHeaders.push(req.headers.authorization || '');
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    socket.on('error', () => {});

    if (rejectWs) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const hanaHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-probe-test-'));
  await fsp.writeFile(
    path.join(hanaHome, 'server-info.json'),
    JSON.stringify({
      pid: process.pid,
      port,
      token: TEST_TOKEN,
      serverId: 'srv-test',
      serverNodeId: 'node-test',
      studioId: 'studio-test',
    }),
    'utf8',
  );

  return {
    port,
    hanaHome,
    seenAuthHeaders,
    async close() {
      for (const s of wsSockets) s.destroy();
      wsSockets.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      await fsp.rm(hanaHome, { recursive: true, force: true });
    },
  };
}

function runCli(args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PROBE_SCRIPT, ...args], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr.on('data', (c) => { err += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

t('1.6.2-beta 完整 mock 场景：全核心探针 pass，零凭据与文件名泄露', async () => {
  const mock = await createMockUpstream();
  try {
    const report = await probeUpstream({ host: '127.0.0.1', port: mock.port, hanaHome: mock.hanaHome });
    assert.equal(report.ok, true);
    assert.equal(report.protocolEra, '1.6.2+');
    assert.equal(report.summary.fail, 0);
    assert.equal(report.summary.warn, 0);
    assert.equal(report.summary.skip, 0);
    assert.equal(report.summary.pass, 15);

    const rangeCheck = report.checks.find((c) => c.id === 'workspace_content_range');
    assert.equal(rangeCheck?.status, 'pass');
    assert.match(rangeCheck?.detail || '', /206 Range/);
    assert.match(rangeCheck?.detail || '', /ETag/);

    const wsCheck = report.checks.find((c) => c.id === 'ws_handshake');
    assert.equal(wsCheck?.status, 'pass');
    assert.equal(wsCheck?.httpStatus, 101);

    assert.ok(mock.seenAuthHeaders.every((h) => h === `Bearer ${TEST_TOKEN}`), '所有请求必须携带本地 bearer token');

    const serialized = JSON.stringify(report);
    const formatted = formatReport(report);
    assert.equal(serialized.includes(TEST_TOKEN), false, 'JSON 报告绝不能含 token');
    assert.equal(formatted.includes(TEST_TOKEN), false, '文本报告绝不能含 token');
    assert.equal(serialized.includes(SENSITIVE_FILENAME), false, 'JSON 报告绝不能含真实文件名');
    assert.equal(formatted.includes(SENSITIVE_FILENAME), false, '文本报告绝不能含真实文件名');
  } finally {
    await mock.close();
  }
});

t('空会话列表与 0 字节文件 416 Range 场景：合法 skip 与 pass，整体仍 ok', async () => {
  const mock = await createMockUpstream({ emptySessions: true, emptyFile: true });
  try {
    const report = await probeUpstream({ host: '127.0.0.1', port: mock.port, hanaHome: mock.hanaHome });
    assert.equal(report.ok, true);
    assert.equal(report.summary.fail, 0);
    assert.equal(report.summary.skip, 1);

    const msgCheck = report.checks.find((c) => c.id === 'sessions_messages');
    assert.equal(msgCheck?.status, 'skip');
    assert.equal(msgCheck?.detail, 'no_sessions_available');

    const rangeCheck = report.checks.find((c) => c.id === 'workspace_content_range');
    assert.equal(rangeCheck?.status, 'pass');
    assert.equal(rangeCheck?.httpStatus, 416);
  } finally {
    await mock.close();
  }
});

t('协议断裂与 Range 降级：准确区分 fail 与 warn', async () => {
  const mock = await createMockUpstream({
    breakPendingDecisions: true,
    breakModels: true,
    rangeUnsupported: true,
    rejectWs: true,
  });
  try {
    const report = await probeUpstream({ host: '127.0.0.1', port: mock.port, hanaHome: mock.hanaHome });
    assert.equal(report.ok, false);
    assert.equal(report.summary.fail, 3);
    assert.equal(report.summary.warn, 1);

    const pd = report.checks.find((c) => c.id === 'pending_decisions');
    assert.equal(pd?.status, 'fail');
    assert.equal(pd?.httpStatus, 404);

    const models = report.checks.find((c) => c.id === 'models');
    assert.equal(models?.status, 'fail');
    assert.equal(models?.detail, 'missing_models_array');

    const range = report.checks.find((c) => c.id === 'workspace_content_range');
    assert.equal(range?.status, 'warn');
    assert.equal(range?.httpStatus, 200);

    const ws = report.checks.find((c) => c.id === 'ws_handshake');
    assert.equal(ws?.status, 'fail');
    assert.equal(ws?.httpStatus, 403);
  } finally {
    await mock.close();
  }
});

t('旧版世代识别：/api/web-auth/session 返回 401 时标为 legacy-pre-1.6.2', async () => {
  const mock = await createMockUpstream({ legacyWebAuthStatus: 401 });
  try {
    const report = await probeUpstream({ host: '127.0.0.1', port: mock.port, hanaHome: mock.hanaHome });
    assert.equal(report.protocolEra, 'legacy-pre-1.6.2');
  } finally {
    await mock.close();
  }
});

t('安全红线与缺配置：拒绝非回环主机并拦截 missing_server_info', async () => {
  const emptyHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-probe-empty-'));
  try {
    const remoteRes = await probeUpstream({ host: '192.168.1.99', port: 23917, hanaHome: emptyHome });
    assert.equal(remoteRes.ok, false);
    assert.equal(remoteRes.configError, 'unsafe_upstream');

    const invalidPort = await probeUpstream({ host: '127.0.0.1', port: 70000, hanaHome: emptyHome });
    assert.equal(invalidPort.ok, false);
    assert.equal(invalidPort.configError, 'invalid_port');

    const missingOwner = await probeUpstream({ host: '127.0.0.1', port: 23917, hanaHome: emptyHome });
    assert.equal(missingOwner.ok, false);
    assert.equal(missingOwner.authError, 'missing_server_info');
  } finally {
    await fsp.rm(emptyHome, { recursive: true, force: true });
  }
});

t('CLI 端到端：--help 退出 0、--json 成功退出 0 且无脱敏泄露、断口返回退出码 1', async () => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /用法：/);

  const okMock = await createMockUpstream();
  try {
    const okRes = await runCli([
      '--host', '127.0.0.1',
      '--port', String(okMock.port),
      '--hana-home', okMock.hanaHome,
      '--json',
    ]);
    assert.equal(okRes.code, 0, `${okRes.out}\n${okRes.err}`);
    assert.equal(okRes.out.includes(TEST_TOKEN), false);
    const parsed = JSON.parse(okRes.out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.protocolEra, '1.6.2+');
  } finally {
    await okMock.close();
  }

  const badMock = await createMockUpstream({ breakPendingDecisions: true });
  try {
    const badRes = await runCli([
      '--host', '127.0.0.1',
      '--port', String(badMock.port),
      '--hana-home', badMock.hanaHome,
    ]);
    assert.equal(badRes.code, 1);
    assert.match(badRes.out, /FAIL.*\/api\/pending-decisions/);
  } finally {
    await badMock.close();
  }
});

let bad = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err?.stack || err}`);
  }
}

if (bad) {
  console.log(`\n${bad} 个用例失败`);
  process.exitCode = 1;
}
