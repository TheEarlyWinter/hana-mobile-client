#!/usr/bin/env node
/* 上游 Hana 服务只读协议契约探针（纯只读、回环限制、零凭据输出）。
 *
 * 用途：官方 desktop HanaAgent 升级后，快速探测本机上游 API 与 WebSocket 握手是否仍与
 * hana-mobile 网关及前端契约一致，无需改动官方源码或启动手机测试即可定位断口。
 *
 * 用法：
 *   node scripts/probe-upstream.mjs [--host 127.0.0.1] [--port 23917] [--hana-home DIR] [--timeout 5000] [--json]
 *   npm run probe:upstream
 */

import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isLoopbackAddress, loadLocalOwner, resolveHanaHome } from '../gateway/local-owner.mjs';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 23917;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const VALID_STATUSES = new Set(['pass', 'warn', 'fail', 'skip']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function makeSummary(checks) {
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const item of checks) {
    if (item && VALID_STATUSES.has(item.status)) {
      summary[item.status] += 1;
    }
  }
  return summary;
}

function parseJsonSafe(buffer) {
  try {
    return { ok: true, value: JSON.parse(buffer.toString('utf8')) };
  } catch {
    return { ok: false, value: null };
  }
}

function requestGet({ host, port, reqPath, token, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve({ ms: Date.now() - startedAt, ...result });
    };

    const req = http.request(
      {
        host,
        port,
        method: 'GET',
        path: reqPath,
        headers: {
          host: `${host}:${port}`,
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          connection: 'close',
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        let overflowed = false;

        res.on('data', (chunk) => {
          if (overflowed) return;
          totalBytes += chunk.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            overflowed = true;
            chunks.length = 0;
            req.destroy(new Error('response_too_large'));
            done({ ok: false, statusCode: res.statusCode || 0, headers: res.headers, error: 'response_too_large' });
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          if (overflowed) return;
          done({
            ok: true,
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });

        res.on('error', (err) => {
          done({ ok: false, statusCode: res.statusCode || 0, headers: res.headers, error: err?.code || 'response_error' });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('timeout'));
      done({ ok: false, statusCode: 0, headers: {}, error: 'timeout' });
    });

    req.on('error', (err) => {
      done({ ok: false, statusCode: 0, headers: {}, error: err?.code || err?.message || 'request_error' });
    });

    req.end();
  });
}

function requestWsHandshake({ host, port, token, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve({ ms: Date.now() - startedAt, ...result });
    };

    const wsKey = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host,
      port,
      method: 'GET',
      path: '/ws',
      headers: {
        host: `${host}:${port}`,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': wsKey,
        authorization: `Bearer ${token}`,
      },
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('timeout'));
      done({ upgraded: false, statusCode: 0, error: 'timeout' });
    });

    req.on('upgrade', (res, socket) => {
      socket.on('error', () => {});
      socket.destroy();
      done({ upgraded: true, statusCode: res.statusCode || 101 });
    });

    req.on('response', (res) => {
      res.resume();
      done({ upgraded: false, statusCode: res.statusCode || 0 });
    });

    req.on('error', (err) => {
      done({ upgraded: false, statusCode: 0, error: err?.code || err?.message || 'ws_error' });
    });

    req.end();
  });
}

function checkJsonEndpoint({ id, displayPath, res, validate }) {
  if (!res.ok) {
    return {
      id,
      method: 'GET',
      path: displayPath,
      status: 'fail',
      httpStatus: res.statusCode || 0,
      ms: res.ms,
      detail: res.error || 'request_failed',
    };
  }
  if (res.statusCode !== 200) {
    return {
      id,
      method: 'GET',
      path: displayPath,
      status: 'fail',
      httpStatus: res.statusCode,
      ms: res.ms,
      detail: `unexpected_http_${res.statusCode}`,
    };
  }
  const parsed = parseJsonSafe(res.body);
  if (!parsed.ok) {
    return {
      id,
      method: 'GET',
      path: displayPath,
      status: 'fail',
      httpStatus: res.statusCode,
      ms: res.ms,
      detail: 'invalid_json',
    };
  }
  const verdict = validate(parsed.value, res.headers);
  if (verdict && verdict.ok === false) {
    return {
      id,
      method: 'GET',
      path: displayPath,
      status: verdict.status || 'fail',
      httpStatus: res.statusCode,
      ms: res.ms,
      detail: verdict.detail || 'invalid_shape',
    };
  }
  return {
    id,
    method: 'GET',
    path: displayPath,
    status: verdict?.status || 'pass',
    httpStatus: res.statusCode,
    ms: res.ms,
    detail: verdict?.detail || 'ok',
  };
}

function makeSkip(id, method, displayPath, detail) {
  return { id, method, path: displayPath, status: 'skip', httpStatus: 0, ms: 0, detail };
}

function detectProtocolEra(legacyResults) {
  if (legacyResults.every((item) => item.httpStatus === 404)) {
    return '1.6.2+';
  }
  const webAuth = legacyResults.find((item) => item.path === '/api/web-auth/session');
  if (webAuth && (webAuth.httpStatus === 200 || webAuth.httpStatus === 401)) {
    return 'legacy-pre-1.6.2';
  }
  return 'mixed';
}

/**
 * 执行一次只读上游契约探测。
 * 绝不在返回值中暴露 token、Authorization 头、会话内容或文件路径明文。
 */
export async function probeUpstream(options = {}) {
  const host = String(options.host ?? process.env.HANA_UPSTREAM_HOST ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
  const rawPort = options.port ?? process.env.HANA_UPSTREAM_PORT ?? DEFAULT_PORT;
  const port = Number(rawPort);
  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Math.floor(Number(options.timeoutMs))
      : DEFAULT_TIMEOUT_MS;
  const hanaHome = options.hanaHome ?? resolveHanaHome();

  if (!isLoopbackAddress(host)) {
    return {
      ok: false,
      target: { host, port: Number.isInteger(port) ? port : 0 },
      configError: 'unsafe_upstream',
      protocolEra: 'unknown',
      checks: [],
      legacy: [],
      summary: { pass: 0, warn: 0, fail: 1, skip: 0 },
    };
  }

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return {
      ok: false,
      target: { host, port: Number.isFinite(port) ? port : 0 },
      configError: 'invalid_port',
      protocolEra: 'unknown',
      checks: [],
      legacy: [],
      summary: { pass: 0, warn: 0, fail: 1, skip: 0 },
    };
  }

  let bearerToken = typeof options.token === 'string' && options.token ? options.token : null;
  if (!bearerToken) {
    const owner = loadLocalOwner({ hanaHome, upstreamHost: host, upstreamPort: port });
    if (!owner.ok) {
      return {
        ok: false,
        target: { host, port },
        authError: owner.reason,
        protocolEra: 'unknown',
        checks: [],
        legacy: [],
        summary: { pass: 0, warn: 0, fail: 1, skip: 0 },
      };
    }
    bearerToken = owner.token;
  }

  const checks = [];
  let firstAgentId = null;
  let firstSession = null;
  let mountId = '';
  let workspaceAgentId = '';
  let sampleFile = null;

  // 1. /api/mobile/bootstrap
  {
    const res = await requestGet({ host, port, reqPath: '/api/mobile/bootstrap', token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'bootstrap',
        displayPath: '/api/mobile/bootstrap',
        res,
        validate: (json) => {
          if (!isPlainObject(json) || !Array.isArray(json.agents)) {
            return { ok: false, detail: 'missing_agents_array' };
          }
          if (!nonEmptyString(json.locale) || !nonEmptyString(json.homeFolder)) {
            return { ok: false, detail: 'missing_locale_or_homeFolder' };
          }
          const agent = json.agents.find((a) => isPlainObject(a) && nonEmptyString(a.id));
          if (agent) firstAgentId = agent.id;
          return { ok: true, detail: `agents=${json.agents.length}` };
        },
      }),
    );
  }

  // 2. /api/sessions
  {
    const res = await requestGet({ host, port, reqPath: '/api/sessions', token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'sessions',
        displayPath: '/api/sessions',
        res,
        validate: (json) => {
          const list = Array.isArray(json) ? json : (isPlainObject(json) && Array.isArray(json.sessions) ? json.sessions : null);
          if (!list) return { ok: false, detail: 'missing_sessions_array' };
          const valid = list.find((s) => isPlainObject(s) && (nonEmptyString(s.path) || nonEmptyString(s.sessionId) || nonEmptyString(s.id)));
          if (valid) firstSession = valid;
          return { ok: true, detail: `count=${list.length}` };
        },
      }),
    );
  }

  // 3. /api/sessions/messages?limit=1
  if (firstSession) {
    const q = new URLSearchParams({ limit: '1' });
    if (nonEmptyString(firstSession.path)) q.set('path', firstSession.path);
    else q.set('sessionId', nonEmptyString(firstSession.sessionId) ? firstSession.sessionId : firstSession.id);
    const res = await requestGet({ host, port, reqPath: `/api/sessions/messages?${q.toString()}`, token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'sessions_messages',
        displayPath: '/api/sessions/messages?limit=1',
        res,
        validate: (json) => {
          if (
            !isPlainObject(json) ||
            !Array.isArray(json.messages) ||
            !Array.isArray(json.blocks) ||
            typeof json.hasMore !== 'boolean'
          ) {
            return { ok: false, detail: 'missing_messages_blocks_or_hasMore' };
          }
          return { ok: true, detail: `messages=${json.messages.length}` };
        },
      }),
    );
  } else {
    checks.push(makeSkip('sessions_messages', 'GET', '/api/sessions/messages?limit=1', 'no_sessions_available'));
  }

  // 4. /api/session-permission-mode
  {
    const q = new URLSearchParams();
    if (firstSession) {
      if (nonEmptyString(firstSession.path)) q.set('path', firstSession.path);
      if (nonEmptyString(firstSession.sessionId)) q.set('sessionId', firstSession.sessionId);
      else if (nonEmptyString(firstSession.id)) q.set('sessionId', firstSession.id);
    }
    const qs = q.toString();
    const reqPath = qs ? `/api/session-permission-mode?${qs}` : '/api/session-permission-mode';
    const res = await requestGet({ host, port, reqPath, token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'session_permission_mode',
        displayPath: '/api/session-permission-mode',
        res,
        validate: (json) => {
          if (!isPlainObject(json) || (!nonEmptyString(json.mode) && !nonEmptyString(json.accessMode))) {
            return { ok: false, detail: 'missing_mode_or_accessMode' };
          }
          return { ok: true, detail: `mode=${json.mode || json.accessMode}` };
        },
      }),
    );
  }

  // 5. /api/pending-decisions
  {
    const res = await requestGet({ host, port, reqPath: '/api/pending-decisions', token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'pending_decisions',
        displayPath: '/api/pending-decisions',
        res,
        validate: (json) => {
          if (!isPlainObject(json) || !Array.isArray(json.decisions)) {
            return { ok: false, detail: 'missing_decisions_array' };
          }
          return { ok: true, detail: `pending=${json.decisions.length}` };
        },
      }),
    );
  }

  // 6. /api/studio/workspaces
  {
    const res = await requestGet({ host, port, reqPath: '/api/studio/workspaces', token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'studio_workspaces',
        displayPath: '/api/studio/workspaces',
        res,
        validate: (json) => {
          if (!isPlainObject(json) || !Array.isArray(json.workspaces)) {
            return { ok: false, detail: 'missing_workspaces_array' };
          }
          return { ok: true, detail: `workspaces=${json.workspaces.length}` };
        },
      }),
    );
  }

  // 7. /api/workspace/files
  {
    const res = await requestGet({ host, port, reqPath: '/api/workspace/files', token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'workspace_files',
        displayPath: '/api/workspace/files',
        res,
        validate: (json) => {
          if (!isPlainObject(json) || !nonEmptyString(json.mountId) || !Array.isArray(json.files)) {
            return { ok: false, detail: 'missing_mountId_or_files' };
          }
          mountId = json.mountId;
          workspaceAgentId = nonEmptyString(json.agentId) ? json.agentId : firstAgentId || '';
          const candidates = json.files.filter(
            (f) => isPlainObject(f) && !f.isDir && !f.isDirectory && f.type !== 'directory' && nonEmptyString(f.name),
          );
          sampleFile = candidates.find((f) => typeof f.size === 'number' && f.size > 0) || candidates[0] || null;
          return { ok: true, detail: `files=${json.files.length}` };
        },
      }),
    );
  }

  // 8. /api/workspace/content Range check (绝不记录真实文件名)
  if (mountId && sampleFile) {
    const q = new URLSearchParams({ mountId, name: sampleFile.name });
    if (workspaceAgentId) q.set('agentId', workspaceAgentId);
    const reqPath = `/api/workspace/content?${q.toString().replace(/\+/g, '%20')}`;
    const res = await requestGet({
      host,
      port,
      reqPath,
      token: bearerToken,
      headers: { range: 'bytes=0-0' },
      timeoutMs,
    });
    if (!res.ok) {
      checks.push({
        id: 'workspace_content_range',
        method: 'GET',
        path: '/api/workspace/content',
        status: 'fail',
        httpStatus: res.statusCode || 0,
        ms: res.ms,
        detail: res.error || 'request_failed',
      });
    } else if (res.statusCode === 206) {
      const cr = String(res.headers['content-range'] || '');
      if (!/^bytes\s+0-\d+\/\d+$/i.test(cr)) {
        checks.push({
          id: 'workspace_content_range',
          method: 'GET',
          path: '/api/workspace/content',
          status: 'fail',
          httpStatus: 206,
          ms: res.ms,
          detail: 'invalid_content_range',
        });
      } else {
        const flags = ['206 Range'];
        if (res.headers.etag) flags.push('ETag');
        if (res.headers['x-hana-file-mtimems']) flags.push('X-Hana-File-MtimeMs');
        checks.push({
          id: 'workspace_content_range',
          method: 'GET',
          path: '/api/workspace/content',
          status: 'pass',
          httpStatus: 206,
          ms: res.ms,
          detail: flags.join(' + '),
        });
      }
    } else if (res.statusCode === 416) {
      const cr = String(res.headers['content-range'] || '');
      const isEmpty416 = /^bytes\s+\*\/0$/i.test(cr);
      checks.push({
        id: 'workspace_content_range',
        method: 'GET',
        path: '/api/workspace/content',
        status: isEmpty416 ? 'pass' : 'fail',
        httpStatus: 416,
        ms: res.ms,
        detail: isEmpty416 ? '416 empty_file_range' : 'invalid_416_content_range',
      });
    } else if (res.statusCode === 200) {
      checks.push({
        id: 'workspace_content_range',
        method: 'GET',
        path: '/api/workspace/content',
        status: 'warn',
        httpStatus: 200,
        ms: res.ms,
        detail: '200_without_range',
      });
    } else {
      checks.push({
        id: 'workspace_content_range',
        method: 'GET',
        path: '/api/workspace/content',
        status: 'fail',
        httpStatus: res.statusCode,
        ms: res.ms,
        detail: `unexpected_http_${res.statusCode}`,
      });
    }
  } else {
    checks.push(
      makeSkip(
        'workspace_content_range',
        'GET',
        '/api/workspace/content',
        mountId ? 'no_non_dir_file' : 'no_workspace_mount',
      ),
    );
  }

  // 9. /api/workspace/search
  if (mountId) {
    const q = new URLSearchParams({ mountId, q: 'a' });
    if (workspaceAgentId) q.set('agentId', workspaceAgentId);
    const res = await requestGet({ host, port, reqPath: `/api/workspace/search?${q.toString()}`, token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'workspace_search',
        displayPath: '/api/workspace/search',
        res,
        validate: (json) => {
          if (!isPlainObject(json) || !Array.isArray(json.results)) {
            return { ok: false, detail: 'missing_results_array' };
          }
          return { ok: true, detail: `results=${json.results.length}` };
        },
      }),
    );
  } else {
    checks.push(makeSkip('workspace_search', 'GET', '/api/workspace/search', 'no_workspace_mount'));
  }

  // 10. /api/skills
  if (firstAgentId) {
    const q = new URLSearchParams({ agentId: firstAgentId, runtime: '1' });
    const res = await requestGet({ host, port, reqPath: `/api/skills?${q.toString()}`, token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'skills',
        displayPath: '/api/skills?runtime=1',
        res,
        validate: (json) => {
          const list = Array.isArray(json) ? json : (isPlainObject(json) && Array.isArray(json.skills) ? json.skills : null);
          if (!list) return { ok: false, detail: 'missing_skills_array' };
          return { ok: true, detail: `skills=${list.length}` };
        },
      }),
    );
  } else {
    checks.push(makeSkip('skills', 'GET', '/api/skills?runtime=1', 'no_agent_id'));
  }

  // 11. /api/models
  {
    const res = await requestGet({ host, port, reqPath: '/api/models', token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'models',
        displayPath: '/api/models',
        res,
        validate: (json) => {
          if (!isPlainObject(json) || !Array.isArray(json.models)) {
            return { ok: false, detail: 'missing_models_array' };
          }
          return { ok: true, detail: `models=${json.models.length}` };
        },
      }),
    );
  }

  // 12. /api/desk/activities
  {
    const res = await requestGet({ host, port, reqPath: '/api/desk/activities', token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'desk_activities',
        displayPath: '/api/desk/activities',
        res,
        validate: (json) => {
          if (!isPlainObject(json) || !Array.isArray(json.activities)) {
            return { ok: false, detail: 'missing_activities_array' };
          }
          return { ok: true, detail: `activities=${json.activities.length}` };
        },
      }),
    );
  }

  // 13. /api/desk/cron
  {
    const res = await requestGet({ host, port, reqPath: '/api/desk/cron', token: bearerToken, timeoutMs });
    checks.push(
      checkJsonEndpoint({
        id: 'desk_cron',
        displayPath: '/api/desk/cron',
        res,
        validate: (json) => {
          if (!isPlainObject(json) || !Array.isArray(json.jobs)) {
            return { ok: false, detail: 'missing_jobs_array' };
          }
          return { ok: true, detail: `jobs=${json.jobs.length}` };
        },
      }),
    );
  }

  // 14. /api/feed/slate
  {
    const res = await requestGet({
      host,
      port,
      reqPath: '/api/feed/slate?clientKind=mobile&size=1',
      token: bearerToken,
      timeoutMs,
    });
    checks.push(
      checkJsonEndpoint({
        id: 'feed_slate',
        displayPath: '/api/feed/slate?clientKind=mobile&size=1',
        res,
        validate: (json) => {
          if (!isPlainObject(json) || !Array.isArray(json.items) || !nonEmptyString(json.slateId)) {
            return { ok: false, detail: 'missing_slateId_or_items' };
          }
          return { ok: true, detail: `items=${json.items.length}` };
        },
      }),
    );
  }

  // 15. WS /ws handshake
  {
    const wsRes = await requestWsHandshake({ host, port, token: bearerToken, timeoutMs });
    const passed = wsRes.upgraded && wsRes.statusCode === 101;
    checks.push({
      id: 'ws_handshake',
      method: 'WS',
      path: '/ws',
      status: passed ? 'pass' : 'fail',
      httpStatus: wsRes.statusCode || 0,
      ms: wsRes.ms,
      detail: passed ? '101 Switching Protocols' : wsRes.error || `unexpected_http_${wsRes.statusCode || 0}`,
    });
  }

  // 16. 旧版废弃端点世代探测（只归类，不计 fail）
  const legacyPaths = [
    '/api/web-auth/session',
    '/api/plan-mode',
    '/api/mobile/workspace/files',
    '/api/upload-blob',
  ];
  const legacy = [];
  for (const legacyPath of legacyPaths) {
    const res = await requestGet({ host, port, reqPath: legacyPath, token: bearerToken, timeoutMs });
    legacy.push({
      path: legacyPath,
      httpStatus: res.ok ? res.statusCode : 0,
      ms: res.ms,
      ...(res.error ? { error: res.error } : {}),
    });
  }

  const protocolEra = detectProtocolEra(legacy);
  const summary = makeSummary(checks);

  return {
    ok: summary.fail === 0,
    target: { host, port },
    protocolEra,
    checks,
    legacy,
    summary,
  };
}

export function formatReport(report) {
  const lines = [];
  const target = `${report?.target?.host || DEFAULT_HOST}:${report?.target?.port || DEFAULT_PORT}`;
  lines.push(`上游契约探测：http://${target}`);

  if (report?.configError) {
    lines.push(`配置错误：${report.configError}`);
    return lines.join('\n');
  }
  if (report?.authError) {
    lines.push(`鉴权准备失败：${report.authError}`);
    return lines.join('\n');
  }

  const eraHint =
    report.protocolEra === '1.6.2+'
      ? '（适配 local 认证 + /api/workspace/* 重写）'
      : report.protocolEra === 'legacy-pre-1.6.2'
        ? '（支持 upstream Cookie 模式）'
        : '';
  lines.push(`协议世代：${report.protocolEra}${eraHint}`);
  lines.push('');

  for (const item of report.checks || []) {
    const tag = `[${String(item.status || 'fail').toUpperCase().padEnd(4)}]`;
    const codeText = item.httpStatus > 0 ? String(item.httpStatus) : '---';
    const pathText = `${item.method} ${item.path}`.padEnd(42);
    lines.push(`${tag} ${pathText} ${codeText.padStart(3)}  ${String(item.ms).padStart(4)}ms  ${item.detail}`);
  }

  if (Array.isArray(report.legacy) && report.legacy.length > 0) {
    lines.push('');
    const legacyText = report.legacy
      .map((entry) => `${entry.path}=${entry.httpStatus || entry.error || 0}`)
      .join(', ');
    lines.push(`旧端点状态：${legacyText}`);
  }

  const s = report.summary || { pass: 0, warn: 0, fail: 0, skip: 0 };
  lines.push('');
  lines.push(
    `汇总：PASS ${s.pass} / WARN ${s.warn} / FAIL ${s.fail} / SKIP ${s.skip}  结果：${report.ok ? 'OK' : 'FAIL'}`,
  );
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const opts = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--host' && i + 1 < argv.length) opts.host = argv[++i];
    else if (arg === '--port' && i + 1 < argv.length) opts.port = Number(argv[++i]);
    else if (arg === '--hana-home' && i + 1 < argv.length) opts.hanaHome = argv[++i];
    else if (arg === '--timeout' && i + 1 < argv.length) opts.timeoutMs = Number(argv[++i]);
    else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  process.stdout.write(
    [
      '用法：node scripts/probe-upstream.mjs [选项]',
      '',
      '选项：',
      '  --host <addr>       上游回环地址（默认 127.0.0.1，禁止非回环地址）',
      '  --port <num>        上游端口（默认 23917）',
      '  --hana-home <dir>   指定 HANA_HOME（默认 ~/.hanako）',
      '  --timeout <ms>      单请求超时毫秒数（默认 5000）',
      '  --json              以 JSON 格式输出（不含任何凭据或文件路径明文）',
      '  -h, --help          显示帮助',
      '',
    ].join('\n'),
  );
}

async function runCli(argv) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`[probe-upstream] ${err?.message || err}\n`);
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    printHelp();
    process.exitCode = 0;
    return;
  }

  const report = await probeUpstream(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatReport(report)}\n`);
  }

  if (report.configError) {
    process.exitCode = 2;
  } else if (report.authError || !report.ok) {
    process.exitCode = 1;
  } else {
    process.exitCode = 0;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await runCli(process.argv.slice(2));
}
