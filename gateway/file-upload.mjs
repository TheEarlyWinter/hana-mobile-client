/**
 * 大文件二进制中转上传（POST /gw/upload-file）。
 *
 * 为什么要这条中转：
 *   - 宿主 `/api/upload-blob` 收的是 JSON 里的 base64，文档上限写死 12 MiB 字符（= 9 MiB 原字节）；
 *   - 宿主 `/api/upload` 收本机路径数组 `{ paths, sessionPath }`，不走 base64、没有 9 MiB 限制，
 *     权限要求 `studio_owner`。本机密码账户（owner）的手机端本来就持有同一份 Cookie。
 *   - 手机网关跟宿主跑在同一台电脑上，所以手机把原始二进制流直接传给 `/gw/upload-file`，
 *     网关落到系统临时目录（不在 HANA_HOME 内），带着调用方自己的 Cookie 调本地
 *     `POST /api/upload` 登记成会话文件拿到 fileId，随后立刻删掉临时文件。
 *
 * 安全边界：
 *   - 不读取、不注入 server-info.json 的 owner bearer（零提权：宿主照旧校验请求自带的 Cookie）；
 *   - 写入前先 `checkAuth`，未登录绝不碰盘、也不读请求体；
 *   - 只允许连本机回环上游（非回环回 501）；
 *   - 支持 gzip 请求体解压并带解压后硬上限防炸弹；
 *   - 响应只返回脱敏后的 `{ uploads: [...] }`，绝不把宿主机临时目录或 dest 路径漏给手机。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import zlib from 'node:zlib';
import { HANA_HOME, UPSTREAM } from './config.mjs';
import { isInsideRoot } from './file-utils.mjs';
import { loadLocalOwner } from './local-owner.mjs';
import { isLoopbackHost, stripHopByHopHeaders } from './security-policy.mjs';
import { checkReadAuth, denyRead, isLocalAuthEnabled, upstreamHeaders } from './upstream-access.mjs';

export const FILE_UPLOAD_PATH = '/gw/upload-file';
export const MAX_FILE_UPLOAD_BYTES = 50 * 1024 * 1024;

const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;
const UPSTREAM_RESPONSE_MAX_BYTES = 256 * 1024;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const STALE_ENTRY_AGE_MS = 3_600_000;

function truncateUtf8(str, maxBytes) {
  if (maxBytes <= 0 || !str) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let out = '';
  let bytes = 0;
  for (const ch of str) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/**
 * 清洗手机传来的原始文件名：去掉目录穿越、控制字符、Windows 非法字符与保留设备名，
 * 并将 UTF-8 字节长度控制在安全上限内，尽量保住扩展名供宿主识别。
 *
 * @param {unknown} rawName
 * @returns {string}
 */
export function sanitizeUploadFilename(rawName) {
  const parts = String(rawName ?? '')
    .split(/[/\\]/)
    .filter(Boolean);
  let cleaned = parts.length ? parts[parts.length - 1] : '';
  cleaned = cleaned
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim()
    .replace(/[ .]+$/, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') return 'upload.bin';

  const ext = path.extname(cleaned);
  let stem = path.basename(cleaned, ext);

  if (WINDOWS_RESERVED_RE.test(stem.trim())) {
    stem = `_${stem}`;
  }

  const extBytes = Buffer.byteLength(ext, 'utf8');
  if (extBytes <= 32) {
    const maxStemBytes = 180 - extBytes;
    stem = truncateUtf8(stem, maxStemBytes).replace(/[ .]+$/, '');
    if (!stem) stem = 'upload';
    if (WINDOWS_RESERVED_RE.test(stem.trim())) {
      stem = truncateUtf8(`_${stem}`, maxStemBytes) || 'upload';
    }
    return `${stem}${ext}`;
  }

  const combined = truncateUtf8(`${stem}${ext}`, 180).replace(/[ .]+$/, '');
  if (!combined || combined === '.' || combined === '..') return 'upload.bin';
  return combined;
}

function normalizeUpstreamHost(host) {
  const raw = String(host || '').trim();
  return raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
}

function formatHostHeader(host, port) {
  const raw = normalizeUpstreamHost(host);
  const formatted = raw.includes(':') ? `[${raw}]` : raw;
  return `${formatted}:${port}`;
}

function sendJson(res, status, body, extraHeaders = null) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders || {}),
  });
  res.end(payload);
}

/**
 * 在写 `413 Connection: close` 前短暂排空已进入内核缓冲区的请求体（零内存缓冲），
 * 防止 Windows TCP 回环上客户端尚未写完就被服务端 RST 截断读不到 413 响应。
 */
function drainBriefly(req, maxMs = 150) {
  if (!req || req.complete || req.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      req.off('end', done);
      req.off('close', done);
      req.off('error', done);
      resolve();
    };
    req.on('end', done);
    req.on('close', done);
    req.on('error', done);
    timer = setTimeout(done, maxMs);
    if (typeof timer.unref === 'function') timer.unref();
    req.resume();
  });
}

/**
 * 流式把请求体写进临时文件（可选 gzip 解压），带解压/原始字节硬上限与流空闲超时。
 * 无论是成功还是失败，都会等 `writeStream` 彻底关闭文件句柄再 settle，防止 Windows 下清理临时目录时报 EBUSY。
 */
function streamRequestToFile(req, res, stagedPath, { isGzip, maxBytes, idleTimeoutMs }) {
  return new Promise((resolve, reject) => {
    let bytesWritten = 0;
    let gunzip = null;
    let finished = false;
    let idleTimer = null;

    const writeStream = fs.createWriteStream(stagedPath, { flags: 'wx' });
    const waitWriteClosed = () =>
      new Promise((done) => {
        if (writeStream.closed) done();
        else writeStream.once('close', done);
      });

    const guard = new Transform({
      transform(chunk, _encoding, callback) {
        bytesWritten += chunk.length;
        if (bytesWritten > maxBytes) {
          const err = new Error(`blob too large (max ${maxBytes} bytes)`);
          err.code = 'TOO_LARGE';
          callback(err);
          return;
        }
        callback(null, chunk);
      },
    });

    const cleanupListeners = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      req.off('data', resetIdle);
      req.off('aborted', onAbort);
      req.off('close', onReqClose);
      req.off('error', onReqError);
      res.off('close', onResClose);
    };

    const fail = (err) => {
      if (finished) return;
      finished = true;
      cleanupListeners();
      if (gunzip) {
        try {
          req.unpipe(gunzip);
        } catch {}
        gunzip.destroy();
      } else {
        try {
          req.unpipe(guard);
        } catch {}
      }
      guard.destroy();
      writeStream.destroy();
      if (err?.code === 'TOO_LARGE' || err?.code === 'UPLOAD_TIMEOUT' || err?.code === 'INVALID_GZIP') {
        req.resume();
      }
      waitWriteClosed().then(() => reject(err));
    };

    const resetIdle = () => {
      if (finished || !(idleTimeoutMs > 0)) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        const err = new Error('upload_timeout');
        err.code = 'UPLOAD_TIMEOUT';
        fail(err);
      }, idleTimeoutMs);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    };

    const onAbort = () => {
      const err = new Error('client aborted upload');
      err.code = 'CLIENT_ABORTED';
      fail(err);
    };

    const onReqClose = () => {
      if (!finished && !req.complete) onAbort();
    };

    const onReqError = (err) => {
      if (finished) return;
      const code = req.aborted || !req.complete ? 'CLIENT_ABORTED' : 'REQUEST_ERROR';
      fail(Object.assign(new Error(err?.message || 'request stream error'), { code }));
    };

    const onResClose = () => {
      if (!finished && !res.writableFinished) onAbort();
    };

    req.on('data', resetIdle);
    req.once('aborted', onAbort);
    req.once('close', onReqClose);
    req.on('error', onReqError);
    res.once('close', onResClose);
    resetIdle();

    guard.on('error', fail);
    writeStream.on('error', fail);
    writeStream.once('finish', () => {
      if (finished) return;
      finished = true;
      cleanupListeners();
      waitWriteClosed().then(() => resolve(bytesWritten));
    });

    if (isGzip) {
      gunzip = zlib.createGunzip();
      gunzip.on('error', (err) => {
        fail(Object.assign(new Error(err?.message || 'invalid gzip body'), { code: 'INVALID_GZIP' }));
      });
      req.pipe(gunzip).pipe(guard).pipe(writeStream);
    } else {
      req.pipe(guard).pipe(writeStream);
    }
  });
}

function callUpstreamUpload({
  upstreamHost,
  upstreamPort,
  reqHeaders,
  bearerToken = null,
  stagedPath,
  sessionPath,
  timeoutMs,
  signal,
}) {
  const payload = JSON.stringify({ paths: [stagedPath], sessionPath });
  const payloadBytes = Buffer.byteLength(payload, 'utf8');
  const headers = stripHopByHopHeaders(
    upstreamHeaders(
      reqHeaders,
      bearerToken
        ? { bearerToken, stripCookie: true, stripOrigin: true }
        : undefined,
    ),
  );
  delete headers['content-encoding'];
  delete headers['content-length'];
  delete headers['transfer-encoding'];
  headers.host = formatHostHeader(upstreamHost, upstreamPort);
  headers['content-type'] = 'application/json';
  headers['content-length'] = String(payloadBytes);
  headers.accept = 'application/json';
  headers.connection = 'close';

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('client aborted'), { code: 'CLIENT_ABORTED' }));
      return;
    }

    let settled = false;
    let upstreamReq = null;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finishOk = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      if (upstreamReq) upstreamReq.destroy(new Error('client aborted'));
      finishErr(Object.assign(new Error('client aborted'), { code: 'CLIENT_ABORTED' }));
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      upstreamReq = http.request(
        {
          host: normalizeUpstreamHost(upstreamHost),
          port: upstreamPort,
          method: 'POST',
          path: '/api/upload',
          headers,
        },
        (upstreamRes) => {
          const chunks = [];
          let total = 0;
          let overflow = false;

          upstreamRes.on('data', (chunk) => {
            if (overflow) return;
            total += chunk.length;
            if (total > UPSTREAM_RESPONSE_MAX_BYTES) {
              overflow = true;
              chunks.length = 0;
              upstreamReq.destroy(new Error('upstream upload response too large'));
              finishErr(Object.assign(new Error('upstream upload response too large'), { code: 'UPSTREAM_BAD_RESPONSE' }));
              return;
            }
            chunks.push(chunk);
          });

          upstreamRes.on('end', () => {
            if (overflow) return;
            finishOk({
              status: upstreamRes.statusCode || 502,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });

          upstreamRes.on('error', (err) => {
            finishErr(Object.assign(new Error(err?.message || 'upstream response error'), { code: 'UPSTREAM_ERROR' }));
          });

          upstreamRes.on('close', () => {
            if (!upstreamRes.complete) {
              finishErr(Object.assign(new Error('upstream response aborted'), { code: 'UPSTREAM_ERROR' }));
            }
          });
        },
      );
    } catch (err) {
      finishErr(Object.assign(new Error(err?.message || 'upstream request failed'), { code: 'UPSTREAM_ERROR' }));
      return;
    }

    upstreamReq.setTimeout(timeoutMs, () => {
      upstreamReq.destroy(new Error('upstream upload timeout'));
      finishErr(Object.assign(new Error('upstream upload timeout'), { code: 'UPSTREAM_TIMEOUT' }));
    });
    upstreamReq.on('error', (err) => {
      finishErr(Object.assign(new Error(err?.message || 'upstream request error'), { code: 'UPSTREAM_ERROR' }));
    });
    upstreamReq.end(payload);
  });
}

function sanitizeUploadsList(rawUploads, { safeName, fallbackMime, bytesWritten }) {
  if (!Array.isArray(rawUploads)) return [];
  return rawUploads.map((item) => {
    if (!item || typeof item !== 'object') {
      return { error: 'upstream_upload_failed' };
    }
    const out = {};
    if (typeof item.fileId === 'string' && item.fileId) out.fileId = item.fileId;
    if (typeof item.id === 'string' && item.id) out.id = item.id;
    else if (out.fileId) out.id = out.fileId;
    out.name = typeof item.name === 'string' && item.name ? item.name : safeName;
    if (typeof item.label === 'string' && item.label) out.label = item.label;
    if (typeof item.mime === 'string' && item.mime) out.mime = item.mime;
    else if (fallbackMime) out.mime = fallbackMime;
    const rawSize = Number(item.size);
    out.size = Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : bytesWritten;
    if (typeof item.isDirectory === 'boolean') out.isDirectory = item.isDirectory;
    if (typeof item.error === 'string' && item.error) out.error = item.error;
    return out;
  });
}

/**
 * @param {object} [options]
 * @param {string} [options.upstreamHost]
 * @param {number} [options.upstreamPort]
 * @param {string|null} [options.hanaHome]
 * @param {number} [options.maxBytes]
 * @param {number} [options.idleTimeoutMs]
 * @param {number} [options.upstreamTimeoutMs]
 * @param {string|null} [options.stagingDir]
 * @param {(req: object, opts?: object) => Promise<{ok: boolean, status?: number, principal?: any}>} [options.checkAuth]
 */
export function createFileUpload({
  upstreamHost = UPSTREAM.host,
  upstreamPort = UPSTREAM.port,
  hanaHome = HANA_HOME,
  maxBytes = MAX_FILE_UPLOAD_BYTES,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  upstreamTimeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  stagingDir = null,
  checkAuth = checkReadAuth,
} = {}) {
  const stagingBase = stagingDir || path.join(os.tmpdir(), 'hana-mobile-uploads');

  async function resolveStagingRoot() {
    await fsp.mkdir(stagingBase, { recursive: true });
    const realRoot = await fsp.realpath(stagingBase);
    if (hanaHome) {
      let realHome;
      try {
        realHome = await fsp.realpath(hanaHome);
      } catch {
        realHome = path.resolve(hanaHome);
      }
      if (isInsideRoot(realRoot, realHome)) {
        const err = new Error('invalid staging directory inside HANA_HOME');
        err.code = 'INVALID_STAGING_DIR';
        throw err;
      }
    }
    return realRoot;
  }

  async function pruneStale(maxAgeMs = STALE_ENTRY_AGE_MS) {
    try {
      const entries = await fsp.readdir(stagingBase, { withFileTypes: true });
      const cutoff = Date.now() - Math.max(0, Number(maxAgeMs) || 0);
      await Promise.all(
        entries.map(async (entry) => {
          if (!entry.name.startsWith('u-')) return;
          const full = path.join(stagingBase, entry.name);
          try {
            const st = await fsp.stat(full);
            if (st.mtimeMs < cutoff) {
              await fsp.rm(full, { recursive: true, force: true });
            }
          } catch {}
        }),
      );
    } catch {}
  }

  async function handle(req, res) {
    if (req.method !== 'POST') {
      req.resume();
      sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      return;
    }

    const authAbort = new AbortController();
    let clientClosed = false;
    const onClientClose = () => {
      if (res.writableFinished) return;
      clientClosed = true;
      authAbort.abort();
    };
    // 从鉴权前一直挂到请求结束（不在 auth 之后摘）。中间那段要建暂存目录、查根目录、
    // 料 413 的超大请求，都是磁盘 await；真正处理断开的流式监听要到 streamRequestToFile
    // 里才挂上。只要中间断开没人看，就只能等到 idle 超时（默认 60s）才甘心。
    res.on('close', onClientClose);
    /** 客户端已经走了：后续每一步磁盘操作之前先问一句，别为不存在的人干活。 */
    const clientGone = () => clientClosed || res.destroyed || res.writableEnded;

    let auth;
    try {
      auth = await checkAuth(req, { signal: authAbort.signal });
    } catch (err) {
      // 鉴权自己抛错：后面不会再碰 res，把监听摘掉再让错误往外走。
      res.off('close', onClientClose);
      throw err;
    }

    if (clientGone()) {
      req.resume();
      return;
    }
    if (!auth?.ok) {
      req.resume();
      denyRead(res, { status: auth?.status || 401 });
      return;
    }

    if (!isLoopbackHost(upstreamHost)) {
      req.resume();
      sendJson(res, 501, {
        error: 'local_upload_unavailable',
        message: 'local file upload relay requires a loopback upstream',
      });
      return;
    }

    let params;
    try {
      params = new URL(req.url || FILE_UPLOAD_PATH, 'http://localhost').searchParams;
    } catch {
      req.resume();
      sendJson(res, 400, { error: 'invalid_request' });
      return;
    }

    const sessionPath = (params.get('sessionPath') || '').trim();
    if (!sessionPath || sessionPath.length > 4096 || sessionPath.includes('\0')) {
      req.resume();
      sendJson(res, 400, { error: 'sessionPath required' });
      return;
    }
    const safeName = sanitizeUploadFilename(params.get('name') || '');
    const fallbackMime = (params.get('mimeType') || '').trim().slice(0, 128);

    const rawEncoding = Array.isArray(req.headers['content-encoding'])
      ? req.headers['content-encoding'].join(',')
      : req.headers['content-encoding'];
    const encoding = typeof rawEncoding === 'string' ? rawEncoding.trim().toLowerCase() : '';
    if (encoding && encoding !== 'identity' && encoding !== 'gzip') {
      req.resume();
      sendJson(res, 415, { error: 'unsupported_content_encoding' });
      return;
    }
    const isGzip = encoding === 'gzip';

    if (!isGzip && req.headers['content-length'] !== undefined) {
      const rawLen = Array.isArray(req.headers['content-length'])
        ? req.headers['content-length'][0]
        : req.headers['content-length'];
      const contentLength = Number(rawLen);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await drainBriefly(req, 150);
        if (clientGone()) return;
        sendJson(res, 413, { error: `blob too large (max ${maxBytes} bytes)`, maxBytes }, { connection: 'close' });
        return;
      }
    }

    let realRoot;
    try {
      realRoot = await resolveStagingRoot();
    } catch (err) {
      req.resume();
      res.gatewayError = err;
      sendJson(res, 500, { error: 'invalid_staging_dir' });
      return;
    }
    if (clientGone()) return;

    let reqDir;
    try {
      reqDir = await fsp.mkdtemp(path.join(realRoot, 'u-'));
    } catch (err) {
      req.resume();
      res.gatewayError = err;
      sendJson(res, 500, { error: 'staging_unavailable' });
      return;
    }
    if (clientGone()) {
      // 目录已经建出来了，人却走了：自己收掉，别留给定期清理。
      await fsp.rm(reqDir, { recursive: true, force: true }).catch(() => {});
      return;
    }

    const stagedPath = path.join(reqDir, safeName);
    let cleaned = false;
    const cleanupStaging = async () => {
      if (cleaned) return;
      cleaned = true;
      await fsp.rm(reqDir, { recursive: true, force: true }).catch(() => {});
    };
    const respondAndClean = async (status, body, extraHeaders = null) => {
      await cleanupStaging();
      sendJson(res, status, body, extraHeaders);
    };

    try {
      let bytesWritten;
      try {
        bytesWritten = await streamRequestToFile(req, res, stagedPath, {
          isGzip,
          maxBytes,
          idleTimeoutMs,
        });
      } catch (err) {
        if (err?.code === 'CLIENT_ABORTED') return;
        if (err?.code === 'TOO_LARGE') {
          await respondAndClean(413, { error: `blob too large (max ${maxBytes} bytes)`, maxBytes }, { connection: 'close' });
          return;
        }
        if (err?.code === 'UPLOAD_TIMEOUT') {
          await respondAndClean(408, { error: 'upload_timeout' }, { connection: 'close' });
          return;
        }
        if (err?.code === 'INVALID_GZIP') {
          await respondAndClean(400, { error: 'invalid_gzip_body' }, { connection: 'close' });
          return;
        }
        res.gatewayError = err;
        await respondAndClean(400, { error: 'upload_stream_failed' }, { connection: 'close' });
        return;
      }

      if (bytesWritten <= 0) {
        await respondAndClean(400, { error: 'empty blob' });
        return;
      }

      if (res.destroyed || res.writableEnded) return;

      const upstreamAbort = new AbortController();
      const onUpstreamClientClose = () => {
        if (!res.writableFinished) upstreamAbort.abort();
      };
      res.on('close', onUpstreamClientClose);

      let bearerToken = null;
      if (isLocalAuthEnabled()) {
        const owner = loadLocalOwner({
          hanaHome,
          upstreamHost,
          upstreamPort,
        });
        if (!owner?.ok || !owner.token) {
          res.off('close', onUpstreamClientClose);
          await respondAndClean(503, { error: 'owner_unavailable' });
          return;
        }
        bearerToken = owner.token;
      }

      let upstreamRes;
      try {
        upstreamRes = await callUpstreamUpload({
          upstreamHost,
          upstreamPort,
          reqHeaders: req.headers,
          bearerToken,
          stagedPath,
          sessionPath,
          timeoutMs: upstreamTimeoutMs,
          signal: upstreamAbort.signal,
        });
      } catch (err) {
        if (err?.code === 'CLIENT_ABORTED') return;
        res.gatewayError = err;
        if (err?.code === 'UPSTREAM_TIMEOUT') {
          await respondAndClean(504, { error: 'upstream_upload_timeout' });
          return;
        }
        await respondAndClean(502, { error: 'upstream_upload_failed' });
        return;
      } finally {
        res.off('close', onUpstreamClientClose);
      }

      if (res.destroyed || res.writableEnded) return;

      let parsed = null;
      if (upstreamRes.body) {
        try {
          parsed = JSON.parse(upstreamRes.body);
        } catch {
          parsed = null;
        }
      }

      if (upstreamRes.status !== 200) {
        const errorBody =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : { error: 'upstream_upload_failed' };
        await respondAndClean(upstreamRes.status, errorBody);
        return;
      }

      if (!parsed || !Array.isArray(parsed.uploads)) {
        await respondAndClean(502, { error: 'upstream_upload_failed' });
        return;
      }

      const uploads = sanitizeUploadsList(parsed.uploads, {
        safeName,
        fallbackMime,
        bytesWritten,
      });
      await respondAndClean(200, { uploads });
    } finally {
      await cleanupStaging();
    }
  }

  return {
    handle,
    pruneStale,
  };
}
