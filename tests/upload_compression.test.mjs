/* upload-blob 请求体 gzip 压缩 + 网关透明解压 + 上传超时策略测试。 */

import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import {
  isEncodedAliasOfProtectedPath,
  isUploadBlobPath,
  upstreamIdleTimeoutFor,
} from '../gateway/security-policy.mjs';
import { uploadSessionFile } from '../web/attach.js';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function sendRaw(port, path, { method = 'POST', headers = {}, body = Buffer.alloc(0) } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: { 'content-length': body.length, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

let received = null;
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    received = {
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks),
    };
    const out = JSON.stringify({
      uploads: [{ fileId: 'sf_ok', name: 'note.txt', mime: 'text/plain', size: received.body.length }],
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(out);
  });
});

let gateway = null;
let bad = 0;

async function testCase(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

try {
  const upstreamPort = await listen(upstream);
  process.env.HANA_UPSTREAM_HOST = '127.0.0.1';
  process.env.HANA_UPSTREAM_PORT = String(upstreamPort);

  const { createHttpProxy } = await import('../gateway/http-proxy.mjs');
  const proxy = createHttpProxy({
    isApiPath: (rawUrl) => rawUrl.startsWith('/api/'),
  });
  gateway = http.createServer((req, res) => proxy.proxyHttp(req, res));
  const gatewayPort = await listen(gateway);

  await testCase('strategy: /api/upload-blob gets 300s idle timeout and encoded alias check', async () => {
    assert.equal(isUploadBlobPath('/api/upload-blob'), true);
    assert.equal(isUploadBlobPath('/api/upload-blob?foo=1'), true);
    assert.equal(isUploadBlobPath('/api/upload-blob/extra'), false);
    assert.equal(upstreamIdleTimeoutFor('/api/upload-blob'), 300_000);
    assert.equal(upstreamIdleTimeoutFor('/api/upload-blob', { uploadMs: 123_000 }), 123_000);
    assert.equal(upstreamIdleTimeoutFor('/api/sessions'), 60_000);
    assert.equal(upstreamIdleTimeoutFor('/api/card-host/tools/invoke'), 160_000);
    assert.equal(isEncodedAliasOfProtectedPath('/api/%75pload-blob'), true);
  });

  await testCase('proxy gunzips POST /api/upload-blob and strips content-encoding/length', async () => {
    received = null;
    const rawJson = JSON.stringify({
      sessionPath: 'C:/s/chat.jsonl',
      name: 'notes.md',
      base64Data: Buffer.from('hello world '.repeat(500)).toString('base64'),
      mimeType: 'text/markdown',
      presentation: 'attachment',
    });
    const gz = zlib.gzipSync(Buffer.from(rawJson, 'utf8'));
    assert.ok(gz.length < rawJson.length, 'expected test payload to shrink under gzip');

    const res = await sendRaw(gatewayPort, '/api/upload-blob', {
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      body: gz,
    });
    assert.equal(res.status, 200);
    assert.ok(received);
    assert.equal(received.headers['content-encoding'], undefined);
    assert.equal(received.body.toString('utf8'), rawJson);
  });

  await testCase('proxy rejects corrupt gzip on /api/upload-blob with 400 and stays healthy', async () => {
    received = null;
    const badRes = await sendRaw(gatewayPort, '/api/upload-blob', {
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      body: Buffer.from('not-a-valid-gzip-stream', 'utf8'),
    });
    assert.equal(badRes.status, 400);
    assert.equal(JSON.parse(badRes.body).error, 'invalid_compressed_body');

    const plainJson = JSON.stringify({ sessionPath: 'C:/s/chat.jsonl', name: 'a.txt', base64Data: 'QQ==', mimeType: 'text/plain' });
    const okRes = await sendRaw(gatewayPort, '/api/upload-blob', {
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(plainJson, 'utf8'),
    });
    assert.equal(okRes.status, 200);
    assert.equal(received.body.toString('utf8'), plainJson);
  });

  await testCase('proxy does not gunzip other /api routes', async () => {
    received = null;
    const gz = zlib.gzipSync(Buffer.from('{"k":1}', 'utf8'));
    const res = await sendRaw(gatewayPort, '/api/other', {
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      body: gz,
    });
    assert.equal(res.status, 200);
    assert.equal(received.headers['content-encoding'], 'gzip');
    assert.deepEqual(received.body, gz);
  });

  await testCase('uploadSessionFile XHR sends gzip-compressed payload when CompressionStream exists', async () => {
    const prevFR = globalThis.FileReader;
    const prevXHR = globalThis.XMLHttpRequest;
    const captured = [];

    class FakeFileReader {
      readAsDataURL(file) {
        this.onload?.call(this);
      }
      get result() {
        return 'data:text/plain;base64,' + Buffer.from('repeated line for compression\n'.repeat(80)).toString('base64');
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
      send(body) {
        captured.push({ headers: this.headers, body });
        this.status = 200;
        this.responseText = JSON.stringify({
          uploads: [{ fileId: 'sf_xhr_gz', name: 'log.txt', mime: 'text/plain', size: 2400 }],
        });
        this.onload?.();
      }
    }

    globalThis.FileReader = FakeFileReader;
    globalThis.XMLHttpRequest = FakeXHR;
    try {
      const saved = await uploadSessionFile({ name: 'log.txt', type: 'text/plain', size: 2400 }, {
        api: async () => ({}),
        sessionPath: 'C:/s/chat.jsonl',
        allowXhrProgress: true,
      });
      assert.equal(saved.fileId, 'sf_xhr_gz');
      assert.equal(captured.length, 1);
      assert.equal(captured[0].headers['content-encoding'], 'gzip');
      assert.ok(captured[0].body instanceof Uint8Array);
      const parsed = JSON.parse(zlib.gunzipSync(captured[0].body).toString('utf8'));
      assert.equal(parsed.name, 'log.txt');
      assert.equal(parsed.sessionPath, 'C:/s/chat.jsonl');
    } finally {
      globalThis.FileReader = prevFR;
      globalThis.XMLHttpRequest = prevXHR;
    }
  });
} finally {
  if (gateway) await new Promise((resolve) => gateway.close(resolve));
  upstream.closeAllConnections?.();
  await new Promise((resolve) => upstream.close(resolve));
}

if (bad) {
  console.log(`\n${bad} 个用例失败`);
  process.exitCode = 1;
} else {
  console.log('\nALL PASS');
}
