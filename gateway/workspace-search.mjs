/* 网关有界工作区搜索：拦截本地认证模式下的 /api/workspace/search（与兼容 /api/mobile/workspace/search），
 * 用异步有界 BFS + 忽略重型目录替代官方 1.6.2-beta 同步/全树搜索，防止大工作区或海量测试产物卡死宿主。
 */

import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { HANA_HOME, UPSTREAM } from './config.mjs';
import { resolveLocalUpstreamBearer } from './upstream-access.mjs';

export const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  '.hana',
  'node_modules',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'target',
  '.gradle',
  'artifacts',
  '.cache',
  'coverage',
  '.turbo',
]);

const DEFAULT_MAX_RESULTS = 80;
const DEFAULT_MAX_VISITED = 12_000;
const DEFAULT_MAX_DURATION_MS = 2_000;
const DEFAULT_MAX_DEPTH = 12;
const MOUNT_CACHE_TTL_MS = 15_000;
const MOUNT_CACHE_MAX_ENTRIES = 64;
const UPSTREAM_META_TIMEOUT_MS = 5_000;
const UPSTREAM_META_MAX_BYTES = 512 * 1024;
/** 目录条目超过这个数就不排序（超大的驱动根/下载目录见过几万条）。 */
const MAX_SORTABLE_ENTRIES = 2000;
const SEARCH_PATHS = new Set(['/api/workspace/search', '/api/mobile/workspace/search']);

function sendJson(res, status, data, headOnly = false) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(headOnly ? undefined : body);
}

function normalizeSearchPath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null;
  try {
    const pathname = new URL(rawUrl, 'http://localhost').pathname;
    return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  } catch {
    return null;
  }
}

function isValidQueryParam(value, maxLen = 128) {
  return typeof value === 'string' && value.length <= maxLen && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * 在指定真实工作区根目录下执行有界广度优先（BFS）文件名/路径搜索。
 * 忽略符号链接与重型构建/依赖/产物目录，受 maxResults / maxVisited / maxDurationMs / maxDepth 四重硬上限保护。
 *
 * @param {string} rootDir
 * @param {string} query
 * @param {object} [options]
 * @returns {Promise<{ results: Array<{ name: string, relativePath: string, parentSubdir: string, isDir: boolean, size: number | null, mtime: string }>, truncated: boolean, visited: number }>}
 */
export async function searchLocalWorkspace(rootDir, query, options = {}) {
  const cleanQuery = typeof query === 'string' ? query.trim() : String(query ?? '').trim();
  if (!cleanQuery) {
    return { results: [], truncated: false, visited: 0 };
  }

  const maxResults =
    Number.isInteger(options.maxResults) && options.maxResults > 0 ? options.maxResults : DEFAULT_MAX_RESULTS;
  const maxVisited =
    Number.isInteger(options.maxVisited) && options.maxVisited > 0 ? options.maxVisited : DEFAULT_MAX_VISITED;
  const maxDurationMs =
    Number.isFinite(Number(options.maxDurationMs)) && Number(options.maxDurationMs) > 0
      ? Number(options.maxDurationMs)
      : DEFAULT_MAX_DURATION_MS;
  const maxDepth =
    Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : DEFAULT_MAX_DEPTH;
  const ignoredDirs = options.ignoredDirs instanceof Set ? options.ignoredDirs : DEFAULT_IGNORED_DIRS;

  let rootReal;
  try {
    rootReal = await fsp.realpath(rootDir);
  } catch {
    const err = new Error('workspace_root_unavailable');
    err.code = 'workspace_root_unavailable';
    throw err;
  }

  let rootStat;
  try {
    rootStat = await fsp.stat(rootReal);
  } catch {
    const err = new Error('workspace_root_unavailable');
    err.code = 'workspace_root_unavailable';
    throw err;
  }
  if (!rootStat.isDirectory()) {
    const err = new Error('workspace_root_not_directory');
    err.code = 'workspace_root_not_directory';
    throw err;
  }

  const needle = cleanQuery.toLowerCase();
  const startedAt = Date.now();
  const queue = [{ absDir: rootReal, relDir: '', depth: 0 }];
  let head = 0;
  let visited = 0;
  let truncated = false;
  const matched = [];

  while (head < queue.length) {
    if (matched.length >= maxResults || visited >= maxVisited || Date.now() - startedAt >= maxDurationMs) {
      truncated = true;
      break;
    }

    const current = queue[head++];
    let entries;
    try {
      entries = await fsp.readdir(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    // 预算门要在排序之前：readdir 刚回来就已经知道访问数/耗时了，
    // 这时候再对一个几千项的目录做 localeCompare 排序，是把配额花在了马上要被丢掉的结果上。
    if (visited >= maxVisited || Date.now() - startedAt >= maxDurationMs) {
      truncated = true;
      break;
    }

    // 排序保证遍历顺序确定（截断到 maxResults 时结果可重现）。但排序本身是同步 CPU 活，
    // 超大目录（几万条）会占着主循环；超过阈值就不排了，先从预算里活下来要紧。
    if (entries.length <= MAX_SORTABLE_ENTRIES) {
      entries.sort((a, b) => a.name.localeCompare(b.name));
    }

    for (const dirent of entries) {
      visited += 1;
      if (visited > maxVisited || Date.now() - startedAt >= maxDurationMs) {
        truncated = true;
        break;
      }

      if (dirent.isSymbolicLink()) continue;

      const isDir = dirent.isDirectory();
      const relPath = current.relDir ? `${current.relDir}/${dirent.name}` : dirent.name;
      const lowerName = dirent.name.toLowerCase();
      const lowerRel = relPath.toLowerCase();

      if (lowerName.includes(needle) || lowerRel.includes(needle)) {
        matched.push({
          absPath: path.join(current.absDir, dirent.name),
          name: dirent.name,
          relativePath: relPath,
          parentSubdir: current.relDir,
          isDir,
        });
        if (matched.length >= maxResults) {
          truncated = true;
          break;
        }
      }

      if (isDir && current.depth + 1 <= maxDepth && !ignoredDirs.has(lowerName)) {
        queue.push({
          absDir: path.join(current.absDir, dirent.name),
          relDir: relPath,
          depth: current.depth + 1,
        });
      }
    }
  }

  const results = [];
  for (const item of matched) {
    try {
      const st = await fsp.lstat(item.absPath);
      if (st.isSymbolicLink()) continue;
      results.push({
        name: item.name,
        relativePath: item.relativePath,
        parentSubdir: item.parentSubdir,
        isDir: item.isDir,
        size: item.isDir ? null : st.size,
        mtime: st.mtime.toISOString(),
      });
    } catch {
      // 并发删除的文件安全跳过
    }
  }

  return { results, truncated, visited };
}

function fetchUpstreamMountMeta({ host, port, mountId, agentId, token }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const q = new URLSearchParams();
    q.set('mountId', mountId);
    if (agentId) q.set('agentId', agentId);
    const reqPath = `/api/workspace/files?${q.toString()}`;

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
        },
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        let overflow = false;
        res.on('data', (chunk) => {
          if (overflow) return;
          bytes += chunk.length;
          if (bytes > UPSTREAM_META_MAX_BYTES) {
            overflow = true;
            chunks.length = 0;
            req.destroy();
            finish({ ok: false, status: 502, error: 'upstream_meta_too_large' });
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (overflow) return;
          const status = res.statusCode || 502;
          let parsed = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            parsed = null;
          }
          if (status !== 200) {
            const errCode = typeof parsed?.error === 'string' && parsed.error ? parsed.error : `upstream_http_${status}`;
            finish({ ok: false, status, error: errCode });
            return;
          }
          if (!parsed || typeof parsed !== 'object') {
            finish({ ok: false, status: 502, error: 'invalid_upstream_meta' });
            return;
          }
          finish({ ok: true, status: 200, data: parsed });
        });
        res.on('error', () => {
          finish({ ok: false, status: 502, error: 'upstream_response_error' });
        });
      },
    );

    req.setTimeout(UPSTREAM_META_TIMEOUT_MS, () => {
      req.destroy();
      finish({ ok: false, status: 504, error: 'upstream_meta_timeout' });
    });

    req.on('error', () => {
      finish({ ok: false, status: 502, error: 'upstream_unreachable' });
    });

    req.end();
  });
}

/**
 * 创建网关工作区搜索处理器。
 *
 * @param {object} [options]
 */
export function createWorkspaceSearch(options = {}) {
  const upstreamHost = options.upstreamHost || UPSTREAM.host;
  const upstreamPort = options.upstreamPort || UPSTREAM.port;
  const hanaHome = options.hanaHome || HANA_HOME;
  const resolveBearer =
    typeof options.resolveBearer === 'function'
      ? options.resolveBearer
      : () => resolveLocalUpstreamBearer({ hanaHome, upstreamHost, upstreamPort });
  const cacheTtlMs = Number.isFinite(options.cacheTtlMs) ? Number(options.cacheTtlMs) : MOUNT_CACHE_TTL_MS;
  const searchLimits = {
    maxResults: options.maxResults,
    maxVisited: options.maxVisited,
    maxDurationMs: options.maxDurationMs,
    maxDepth: options.maxDepth,
    ignoredDirs: options.ignoredDirs,
  };

  /** key = `${mountId}\0${agentId}`, value = { expiresAt, info } */
  const mountCache = new Map();

  function getCachedMount(key) {
    const entry = mountCache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      mountCache.delete(key);
      return null;
    }
    return entry.info;
  }

  function setCachedMount(key, info) {
    if (cacheTtlMs <= 0) return;
    if (mountCache.size >= MOUNT_CACHE_MAX_ENTRIES) {
      const oldestKey = mountCache.keys().next().value;
      if (oldestKey !== undefined) mountCache.delete(oldestKey);
    }
    mountCache.set(key, { expiresAt: Date.now() + cacheTtlMs, info });
  }

  async function resolveMountInfo({ mountId, agentId }) {
    const cacheKey = `${mountId}\0${agentId}`;
    const cached = getCachedMount(cacheKey);
    if (cached) return { ok: true, info: cached };

    const owner = resolveBearer();
    if (!owner?.ok || !owner.token) {
      return { ok: false, status: 503, error: 'upstream_auth_unavailable' };
    }

    const upstreamRes = await fetchUpstreamMountMeta({
      host: upstreamHost,
      port: upstreamPort,
      mountId,
      agentId,
      token: owner.token,
    });
    if (!upstreamRes.ok) {
      return { ok: false, status: upstreamRes.status, error: upstreamRes.error };
    }

    const data = upstreamRes.data;
    const mount = data.mount && typeof data.mount === 'object' ? data.mount : null;
    const nativeRoot = mount?.nativeRootPath;
    if (mount?.provider !== 'local_fs' || typeof nativeRoot !== 'string' || !path.isAbsolute(nativeRoot)) {
      return { ok: false, status: 501, error: 'workspace_search_unavailable' };
    }

    const info = {
      rootId: typeof data.rootId === 'string' && data.rootId ? data.rootId : mountId,
      mountId: typeof data.mountId === 'string' && data.mountId ? data.mountId : mountId,
      mount,
      agentId: data.agentId ?? (agentId || null),
      nativeRootPath: nativeRoot,
    };
    setCachedMount(cacheKey, info);
    return { ok: true, info };
  }

  async function handle(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return false;

    const pathname = normalizeSearchPath(req.url || '');
    if (!pathname || !SEARCH_PATHS.has(pathname)) return false;

    const headOnly = method === 'HEAD';
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_url' }, headOnly);
      return true;
    }

    const rawMountId = url.searchParams.get('mountId');
    const mountId = rawMountId === null || rawMountId.trim() === '' ? 'default' : rawMountId.trim();
    const agentId = String(url.searchParams.get('agentId') || '').trim();
    const q = String(url.searchParams.get('q') || '').trim();

    if (!isValidQueryParam(mountId, 128) || !isValidQueryParam(agentId, 128) || !isValidQueryParam(q, 200)) {
      sendJson(res, 400, { ok: false, error: 'invalid_search_params' }, headOnly);
      return true;
    }

    if (mountId === 'default' && !agentId) {
      sendJson(res, 400, { ok: false, error: 'agentId is required for default mount' }, headOnly);
      return true;
    }

    if (!q) {
      sendJson(
        res,
        200,
        {
          rootId: mountId,
          mountId,
          agentId: agentId || null,
          query: '',
          results: [],
          truncated: false,
        },
        headOnly,
      );
      return true;
    }

    const resolved = await resolveMountInfo({ mountId, agentId });
    if (!resolved.ok) {
      sendJson(res, resolved.status, { ok: false, error: resolved.error }, headOnly);
      return true;
    }

    const info = resolved.info;
    try {
      const searchRes = await searchLocalWorkspace(info.nativeRootPath, q, searchLimits);
      sendJson(
        res,
        200,
        {
          rootId: info.rootId,
          mountId: info.mountId,
          mount: info.mount,
          agentId: info.agentId,
          query: q,
          results: searchRes.results,
          truncated: searchRes.truncated,
        },
        headOnly,
      );
    } catch {
      mountCache.delete(`${mountId}\0${agentId}`);
      sendJson(res, 500, { ok: false, error: 'workspace_search_failed' }, headOnly);
    }
    return true;
  }

  return {
    handle,
    clearCache: () => mountCache.clear(),
  };
}
