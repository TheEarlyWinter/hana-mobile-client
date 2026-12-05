/* /gw/upload-file 网关大文件二进制中转 & attach.js 客户端二进制通道测试 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  createFileUpload,
  FILE_UPLOAD_PATH,
  sanitizeUploadFilename,
} from '../gateway/file-upload.mjs';
import {
  LEGACY_BLOB_MAX_FILE_BYTES,
  MAX_FILE_BYTES,
  UPLOAD_BLOB_PATH,
  UPLOAD_FILE_PATH,
  uploadSessionFile,
} from '../web/attach.js';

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

function sendHttp(port, rawPath, { method = 'POST', headers = {}, body = null, chunked = false } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { connection: 'close', ...headers };
    if (!chunked && body != null && reqHeaders['content-length'] === undefined) {
      reqHeaders['content-length'] = Buffer.byteLength(body);
    }
    const req = http.request(
      { host: '127.0.0.1', port, method, path: rawPath, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode || 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body == null) {
      req.end();
    } else if (chunked) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const mid = Math.floor(buf.length / 2);
      req.write(buf.subarray(0, mid));
      setImmediate(() => {
        req.write(buf.subarray(mid));
        req.end();
      });
    } else {
      req.end(body);
    }
  });
}

/* ---- 1. 文件名清洗 ---- */

await testCase('sanitizeUploadFilename preserves Chinese names and cleans traversal/reserved/illegal chars', () => {
  assert.equal(sanitizeUploadFilename('合同 (终版).pdf'), '合同 (终版).pdf');
  assert.equal(sanitizeUploadFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeUploadFilename('C:\\fakepath\\..\\secret\\a.pdf'), 'a.pdf');
  assert.equal(sanitizeUploadFilename('con.txt'), '_con.txt');
  assert.equal(sanitizeUploadFilename('LPT1'), '_LPT1');
  assert.equal(sanitizeUploadFilename('a:b?c*<d>.pdf'), 'a_b_c__d_.pdf');
  assert.equal(sanitizeUploadFilename(''), 'upload.bin');
  assert.equal(sanitizeUploadFilename('.'), 'upload.bin');
  assert.equal(sanitizeUploadFilename('..'), 'upload.bin');
  const longName = `${'中'.repeat(100)}.pdf`;
  const cleanedLong = sanitizeUploadFilename(longName);
  assert.ok(Buffer.byteLength(cleanedLong, 'utf8') <= 180, `got ${Buffer.byteLength(cleanedLong, 'utf8')}`);
  assert.ok(cleanedLong.endsWith('.pdf'), cleanedLong);
});

/* ---- 2. 网关端点：11 MiB 大文件、gzip、炸弹、超限、鉴权与清理 ---- */

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-gw-upload-test-'));
const stagingDir = path.join(tmpRoot, 'staging');
const fakeHanaHome = path.join(tmpRoot, 'hana-home');
await fsp.mkdir(fakeHanaHome, { recursive: true });

let upstreamHandler = null;
const upstreamRequests = [];
let uploadSrv = null;
let mockUpstream = null;

try {
  mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      upstreamRequests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw,
      });
      if (upstreamHandler) {
        upstreamHandler(req, res, raw);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ uploads: [] }));
    });
  });
  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = mockUpstream.address().port;

  const uploader = createFileUpload({
    upstreamHost: '127.0.0.1',
    upstreamPort,
    hanaHome: fakeHanaHome,
    maxBytes: 12 * 1024 * 1024,
    stagingDir,
    checkAuth: async (req) => {
      if (req.headers.cookie === 'hana_session=owner') {
        return { ok: true, principal: { kind: 'account_user', scopes: ['studio.owner'] } };
      }
      if (req.headers.cookie === 'hana_session=non-owner') {
        return { ok: true, principal: { kind: 'account_user', scopes: ['chat'] } };
      }
      return { ok: false, status: 401, reason: 'unauthenticated' };
    },
  });

  uploadSrv = http.createServer((req, res) => {
    uploader.handle(req, res).catch((err) => {
      if (!res.headersSent) res.writeHead(500).end(err?.message || 'err');
    });
  });
  await new Promise((resolve) => uploadSrv.listen(0, '127.0.0.1', resolve));
  const uploadPort = uploadSrv.address().port;

  await testCase('POST /gw/upload-file relays an 11 MiB binary file via local /api/upload and deletes temp file immediately', async () => {
    upstreamRequests.length = 0;
    const payload = crypto.randomBytes(11 * 1024 * 1024);
    let stagedBytesMatched = false;

    upstreamHandler = (_req, res, raw) => {
      const body = JSON.parse(raw);
      const stagedPath = body.paths?.[0];
      assert.ok(stagedPath && fs.existsSync(stagedPath), 'staged file must exist during upstream call');
      assert.equal(body.sessionPath, 'C:/sessions/s1.jsonl');
      const diskBuf = fs.readFileSync(stagedPath);
      stagedBytesMatched = diskBuf.equals(payload);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        uploads: [{
          src: stagedPath,
          dest: 'C:/hana-home/uploads/11mb.bin',
          fileId: 'sf_11mb',
          id: 'sf_11mb',
          name: '11mb.bin',
          size: payload.length,
        }],
        uploadsDir: 'C:/hana-home/uploads',
      }));
    };

    const q = `${FILE_UPLOAD_PATH}?sessionPath=${encodeURIComponent('C:/sessions/s1.jsonl')}&name=${encodeURIComponent('11mb.bin')}&mimeType=${encodeURIComponent('application/pdf')}`;
    const res = await sendHttp(uploadPort, q, {
      headers: {
        cookie: 'hana_session=owner',
        authorization: 'Bearer spoofed',
        'content-type': 'application/octet-stream',
      },
      body: payload,
    });

    assert.equal(res.status, 200);
    assert.equal(stagedBytesMatched, true, 'disk bytes must match raw 11 MiB upload');
    assert.equal(upstreamRequests.length, 1);
    assert.equal(upstreamRequests[0].url, '/api/upload');
    assert.equal(upstreamRequests[0].headers.cookie, 'hana_session=owner');
    assert.equal(upstreamRequests[0].headers.authorization, undefined, 'must not inject or forward Authorization header');
    assert.equal(res.json.uploadsDir, undefined, 'must not leak host uploadsDir');
    assert.equal(res.json.uploads[0].src, undefined, 'must not leak temp src path');
    assert.equal(res.json.uploads[0].dest, undefined, 'must not leak host dest path');
    assert.equal(res.json.uploads[0].fileId, 'sf_11mb');
    assert.equal(res.json.uploads[0].mime, 'application/pdf');
    assert.deepEqual(fs.readdirSync(stagingDir), [], 'staging directory must be empty after completion');
  });

  await testCase('POST /gw/upload-file gunzips Content-Encoding: gzip uploads and cleans staging dir', async () => {
    upstreamRequests.length = 0;
    const rawText = Buffer.from('hana gzip upload line\n'.repeat(2000), 'utf8');
    const gz = zlib.gzipSync(rawText);
    let matched = false;

    upstreamHandler = (_req, res, raw) => {
      const body = JSON.parse(raw);
      matched = fs.readFileSync(body.paths[0]).equals(rawText);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ uploads: [{ fileId: 'sf_gz', name: 'notes.txt', size: rawText.length }] }));
    };

    const q = `${FILE_UPLOAD_PATH}?sessionPath=C:/s/gz.jsonl&name=notes.txt&mimeType=text/plain`;
    const res = await sendHttp(uploadPort, q, {
      headers: {
        cookie: 'hana_session=owner',
        'content-type': 'application/octet-stream',
        'content-encoding': 'gzip',
      },
      body: gz,
    });
    assert.equal(res.status, 200);
    assert.equal(matched, true);
    assert.equal(res.json.uploads[0].fileId, 'sf_gz');
    assert.deepEqual(fs.readdirSync(stagingDir), []);
  });

  await testCase('POST /gw/upload-file rejects gzip bomb exceeding maxBytes with 413 and removes temp dir', async () => {
    upstreamRequests.length = 0;
    const bomb = zlib.gzipSync(Buffer.alloc(13 * 1024 * 1024, 0x41));
    assert.ok(bomb.length < 1024 * 1024, 'compressed bomb payload stays small');

    const res = await sendHttp(uploadPort, `${FILE_UPLOAD_PATH}?sessionPath=p&name=bomb.txt`, {
      headers: {
        cookie: 'hana_session=owner',
        'content-type': 'application/octet-stream',
        'content-encoding': 'gzip',
      },
      body: bomb,
    });
    assert.equal(res.status, 413);
    assert.equal(upstreamRequests.length, 0);
    assert.deepEqual(fs.readdirSync(stagingDir), []);
  });

  await testCase('POST /gw/upload-file rejects oversized raw upload (Content-Length & chunked) with 413', async () => {
    upstreamRequests.length = 0;
    const big = Buffer.alloc(12 * 1024 * 1024 + 64, 0x42);

    const r1 = await sendHttp(uploadPort, `${FILE_UPLOAD_PATH}?sessionPath=p&name=big1.bin`, {
      headers: { cookie: 'hana_session=owner', 'content-type': 'application/octet-stream' },
      body: big,
    });
    assert.equal(r1.status, 413);

    const r2 = await sendHttp(uploadPort, `${FILE_UPLOAD_PATH}?sessionPath=p&name=big2.bin`, {
      headers: { cookie: 'hana_session=owner', 'content-type': 'application/octet-stream' },
      body: big,
      chunked: true,
    });
    assert.equal(r2.status, 413);
    assert.equal(upstreamRequests.length, 0);
    assert.deepEqual(fs.readdirSync(stagingDir), []);
  });

  await testCase('POST /gw/upload-file rejects empty body (400), missing sessionPath (400), bad encoding (415), non-POST (405)', async () => {
    upstreamRequests.length = 0;
    const empty = await sendHttp(uploadPort, `${FILE_UPLOAD_PATH}?sessionPath=p&name=e.txt`, {
      headers: { cookie: 'hana_session=owner' },
      body: Buffer.alloc(0),
    });
    assert.equal(empty.status, 400);

    const noSession = await sendHttp(uploadPort, `${FILE_UPLOAD_PATH}?name=a.txt`, {
      headers: { cookie: 'hana_session=owner' },
      body: Buffer.from('abc'),
    });
    assert.equal(noSession.status, 400);

    const badEnc = await sendHttp(uploadPort, `${FILE_UPLOAD_PATH}?sessionPath=p&name=a.txt`, {
      headers: { cookie: 'hana_session=owner', 'content-encoding': 'br' },
      body: Buffer.from('abc'),
    });
    assert.equal(badEnc.status, 415);

    const getMethod = await sendHttp(uploadPort, `${FILE_UPLOAD_PATH}?sessionPath=p&name=a.txt`, {
      method: 'GET',
      headers: { cookie: 'hana_session=owner' },
    });
    assert.equal(getMethod.status, 405);
    assert.equal(getMethod.headers.allow, 'POST');
    assert.equal(upstreamRequests.length, 0);
    assert.deepEqual(fs.readdirSync(stagingDir), []);
  });

  await testCase('POST /gw/upload-file enforces auth before touching disk and passes through upstream 403 for non-owner', async () => {
    upstreamRequests.length = 0;
    const unauth = await sendHttp(uploadPort, `${FILE_UPLOAD_PATH}?sessionPath=p&name=a.pdf`, {
      body: Buffer.from('pdf'),
    });
    assert.equal(unauth.status, 401);
    assert.equal(upstreamRequests.length, 0);

    upstreamHandler = (_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'studio_owner_required' }));
    };
    const nonOwner = await sendHttp(uploadPort, `${FILE_UPLOAD_PATH}?sessionPath=p&name=a.pdf`, {
      headers: { cookie: 'hana_session=non-owner' },
      body: Buffer.from('pdf'),
    });
    assert.equal(nonOwner.status, 403);
    assert.equal(nonOwner.json.error, 'studio_owner_required');
    assert.deepEqual(fs.readdirSync(stagingDir), []);
  });

  await testCase('createFileUpload returns 501 when upstreamHost is non-loopback', async () => {
    const remoteUploader = createFileUpload({
      upstreamHost: '192.168.1.99',
      upstreamPort: 23917,
      hanaHome: fakeHanaHome,
      checkAuth: async () => ({ ok: true, principal: { kind: 'account_user' } }),
    });
    const remoteSrv = http.createServer((req, res) => remoteUploader.handle(req, res));
    await new Promise((resolve) => remoteSrv.listen(0, '127.0.0.1', resolve));
    try {
      const r = await sendHttp(remoteSrv.address().port, `${FILE_UPLOAD_PATH}?sessionPath=p&name=a.pdf`, {
        body: Buffer.from('pdf'),
      });
      assert.equal(r.status, 501);
      assert.equal(r.json.error, 'local_upload_unavailable');
    } finally {
      await new Promise((resolve) => remoteSrv.close(resolve));
    }
  });
} finally {
  if (uploadSrv) {
    uploadSrv.closeAllConnections?.();
    await new Promise((resolve) => uploadSrv.close(resolve));
  }
  if (mockUpstream) {
    mockUpstream.closeAllConnections?.();
    await new Promise((resolve) => mockUpstream.close(resolve));
  }
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

/* ---- 3. 客户端 uploadSessionFile 二进制直传与 9 MiB 回退 ---- */

await testCase('uploadSessionFile streams real >9 MiB PDF Blob raw to /gw/upload-file without base64 or gzip', async () => {
  const prevXHR = globalThis.XMLHttpRequest;
  const captured = [];

  class FakeXHR {
    constructor() {
      this.headers = {};
      this.upload = {};
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    }
    send(body) {
      captured.push({ method: this.method, url: this.url, headers: this.headers, body, timeout: this.timeout });
      this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
      this.status = 200;
      this.responseText = JSON.stringify({
        uploads: [{ fileId: 'sf_blob_12m', name: '报告.pdf', mime: 'application/pdf', size: 12 * 1024 * 1024 }],
      });
      this.onload?.();
    }
  }

  globalThis.XMLHttpRequest = FakeXHR;
  try {
    assert.equal(MAX_FILE_BYTES, 50 * 1024 * 1024);
    const pdfBlob = new Blob([new Uint8Array(12 * 1024 * 1024)], { type: 'application/pdf' });
    const progress = [];
    const out = await uploadSessionFile(pdfBlob, {
      api: async () => ({}),
      sessionPath: 'C:/s/chat.jsonl',
      name: '报告.pdf',
      mimeType: 'application/pdf',
      allowXhrProgress: true,
      onProgress: (p) => progress.push(p),
    });
    assert.equal(out.fileId, 'sf_blob_12m');
    assert.equal(captured.length, 1);
    assert.ok(captured[0].url.startsWith(`${UPLOAD_FILE_PATH}?`), captured[0].url);
    assert.equal(captured[0].headers['content-type'], 'application/octet-stream');
    assert.equal(captured[0].headers['content-encoding'], undefined, 'PDF must not be gzipped client-side');
    assert.ok(captured[0].body instanceof Blob, 'payload should remain a streaming Blob');
    assert.ok(progress[0] >= 1 && progress.at(-1) === 100);
  } finally {
    globalThis.XMLHttpRequest = prevXHR;
  }
});

await testCase('uploadSessionFile gzips compressible .txt Blob sent to /gw/upload-file', async () => {
  const prevXHR = globalThis.XMLHttpRequest;
  const captured = [];

  class FakeXHR {
    constructor() {
      this.headers = {};
      this.upload = {};
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    }
    send(body) {
      captured.push({ url: this.url, headers: this.headers, body });
      this.status = 200;
      this.responseText = JSON.stringify({
        uploads: [{ fileId: 'sf_txt_gz', name: 'log.txt', mime: 'text/plain', size: 8000 }],
      });
      this.onload?.();
    }
  }

  globalThis.XMLHttpRequest = FakeXHR;
  try {
    const txtBlob = new Blob(['compressible log line\n'.repeat(400)], { type: 'text/plain' });
    const out = await uploadSessionFile(txtBlob, {
      api: async () => ({}),
      sessionPath: 'C:/s/chat.jsonl',
      name: 'log.txt',
      mimeType: 'text/plain',
      allowXhrProgress: true,
    });
    assert.equal(out.fileId, 'sf_txt_gz');
    assert.equal(captured.length, 1);
    assert.ok(captured[0].url.startsWith(`${UPLOAD_FILE_PATH}?`));
    assert.equal(captured[0].headers['content-encoding'], 'gzip');
    assert.ok(captured[0].body instanceof Uint8Array);
  } finally {
    globalThis.XMLHttpRequest = prevXHR;
  }
});

await testCase('uploadSessionFile falls back to /api/upload-blob for <=9 MiB Blob on 403/404 and fails cleanly for >9 MiB on 403', async () => {
  const prevXHR = globalThis.XMLHttpRequest;
  const prevFR = globalThis.FileReader;
  const requests = [];

  class FakeFileReader {
    readAsDataURL() {
      this.onload?.call(this);
    }
    get result() {
      return `data:application/pdf;base64,${Buffer.from('PDFDATA').toString('base64')}`;
    }
  }
  class FakeXHR {
    constructor() {
      this.headers = {};
      this.upload = {};
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    }
    send() {
      requests.push(this.url);
      if (this.url.startsWith(UPLOAD_FILE_PATH)) {
        this.status = 403;
        this.responseText = JSON.stringify({ error: 'studio_owner_required' });
      } else {
        this.status = 200;
        this.responseText = JSON.stringify({
          uploads: [{ fileId: 'sf_fallback', name: 'small.pdf', mime: 'application/pdf', size: 1024 }],
        });
      }
      this.onload?.();
    }
  }

  globalThis.XMLHttpRequest = FakeXHR;
  globalThis.FileReader = FakeFileReader;
  try {
    const small = new Blob([new Uint8Array(1024)], { type: 'application/pdf' });
    const out = await uploadSessionFile(small, {
      api: async () => ({}),
      sessionPath: 'C:/s/chat.jsonl',
      name: 'small.pdf',
      mimeType: 'application/pdf',
      allowXhrProgress: true,
    });
    assert.equal(out.fileId, 'sf_fallback');
    assert.ok(requests[0].startsWith(`${UPLOAD_FILE_PATH}?`));
    assert.equal(requests[1], UPLOAD_BLOB_PATH);

    const big = new Blob([new Uint8Array(LEGACY_BLOB_MAX_FILE_BYTES + 1)], { type: 'application/pdf' });
    let errCaught = null;
    try {
      await uploadSessionFile(big, {
        api: async () => ({}),
        sessionPath: 'C:/s/chat.jsonl',
        name: 'big.pdf',
        mimeType: 'application/pdf',
        allowXhrProgress: true,
      });
    } catch (err) {
      errCaught = err;
    }
    assert.ok(errCaught, 'expected >9 MiB upload with 403 to reject');
    assert.equal(errCaught.permanent, true);
    assert.match(errCaught.message, /9\.0 MB/);

    // 1.6.2-beta 移除 /api/upload-blob 后，回退通道返回 404 时应明确提示并标记为永久拒绝
    class FakeXHR404 extends FakeXHR {
      send() {
        requests.push(this.url);
        if (this.url.startsWith(UPLOAD_FILE_PATH)) {
          this.status = 501;
          this.responseText = JSON.stringify({ error: 'local_upload_unavailable' });
        } else {
          this.status = 404;
          this.responseText = JSON.stringify({ error: 'not_found' });
        }
        this.onload?.();
      }
    }
    globalThis.XMLHttpRequest = FakeXHR404;
    let err404 = null;
    try {
      await uploadSessionFile(small, {
        api: async () => ({}),
        sessionPath: 'C:/s/chat.jsonl',
        name: 'small.pdf',
        mimeType: 'application/pdf',
        allowXhrProgress: true,
      });
    } catch (err) {
      err404 = err;
    }
    assert.ok(err404, 'expected 404 on /api/upload-blob fallback to reject');
    assert.equal(err404.status, 404);
    assert.equal(err404.permanent, true);
    assert.match(err404.message, /\/gw\/upload-file/);
  } finally {
    globalThis.XMLHttpRequest = prevXHR;
    globalThis.FileReader = prevFR;
  }
});

if (bad) {
  console.log(`\n${bad} FAILED`);
  process.exitCode = 1;
} else {
  console.log('\nALL PASS');
}
