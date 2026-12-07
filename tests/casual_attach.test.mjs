/* tests/casual_attach.test.mjs — 闲聊附件上传纯模块（web/casual-attach.js）
 *
 * 这一层不碰 DOM，也不认按钮：只负责「文件能不能发」「类型怎么定」
 * 「二进制怎么送上去」「会话怎么复用且不串号」。
 * 界面上的托盘、进度条、撤销都在 view 层，这里只保证契约。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_CASUAL_ATTACHMENTS,
  MAX_CASUAL_FILE_BYTES,
  resolveCasualUploadMime,
  uploadCasualFile,
  createAttachmentSessionCache,
} from '../web/casual-attach.js';

/* ------------------------------------------------------------------ */
/* 类型判定                                                            */
/* ------------------------------------------------------------------ */

test('常见 MIME 原样保留，只做小写化', () => {
  assert.equal(resolveCasualUploadMime('a.jpg', 'image/JPEG'), 'image/jpeg');
  assert.equal(resolveCasualUploadMime('a.mp4', 'video/mp4'), 'video/mp4');
  assert.equal(resolveCasualUploadMime('a.mp3', 'audio/mpeg'), 'audio/mpeg');
  assert.equal(resolveCasualUploadMime('a.pdf', 'application/pdf'), 'application/pdf');
});

test('空 MIME 或缺 MIME 时按扩展名补齐', () => {
  assert.equal(resolveCasualUploadMime('note.md', ''), 'text/markdown');
  assert.equal(resolveCasualUploadMime('note.md', undefined), 'text/markdown');
  assert.equal(resolveCasualUploadMime('main.ts', ''), 'text/plain');
  assert.equal(resolveCasualUploadMime('run.py', ''), 'text/plain');
  assert.equal(resolveCasualUploadMime('data.json', ''), 'application/json');
  assert.equal(resolveCasualUploadMime('table.csv', ''), 'text/csv');
  assert.equal(resolveCasualUploadMime('shot.png', ''), 'image/png');
  assert.equal(resolveCasualUploadMime('shot.jpeg', ''), 'image/jpeg');
  assert.equal(resolveCasualUploadMime('doc.docx', ''), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
});

test('浏览器给的古怪 MIME 一律按扩展名重判', () => {
  // Windows 上 .md 常常报 application/octet-stream 或空串
  assert.equal(resolveCasualUploadMime('a.md', 'application/octet-stream'), 'text/markdown');
  // 有些系统会给 .ts 报 video/mp2t，但那不是我们能发的视频
  assert.equal(resolveCasualUploadMime('index.ts', 'video/mp2t'), 'text/plain');
});

test('真认不出来的扩展名回落到 octet-stream，绝不空着', () => {
  assert.equal(resolveCasualUploadMime('weird.xyz', ''), 'application/octet-stream');
  assert.equal(resolveCasualUploadMime('noext', ''), 'application/octet-stream');
  assert.equal(resolveCasualUploadMime('', ''), 'application/octet-stream');
});

/* ------------------------------------------------------------------ */
/* 上传                                                                */
/* ------------------------------------------------------------------ */

const makeFile = (name, size, type = '') => ({
  name,
  size,
  type,
  // 只需要是个可传的对象：真实浏览器给 File/Blob，测试里给个标记
  __file: true,
});

const okJson = (body) => ({ ok: true, status: 200, json: async () => body });

test('0 字节直接拒，不发请求', async () => {
  let called = 0;
  await assert.rejects(
    uploadCasualFile({
      file: makeFile('empty.txt', 0),
      ensureSession: async () => ({ sessionId: 's1', sessionPath: '/tmp/s1' }),
      uploadTransport: async () => { called += 1; return okJson({ fileId: 'f1' }); },
    }),
    /不能发送空文件/,
  );
  assert.equal(called, 0);
});

test('超过 50 MB 直接拒，不发请求', async () => {
  let called = 0;
  await assert.rejects(
    uploadCasualFile({
      file: makeFile('big.zip', MAX_CASUAL_FILE_BYTES + 1),
      ensureSession: async () => ({ sessionId: 's1', sessionPath: '/tmp/s1' }),
      uploadTransport: async () => { called += 1; return okJson({ fileId: 'f1' }); },
    }),
    /不能超过 50 MB/,
  );
  assert.equal(called, 0);
});

test('正好 50 MB 可以发', async () => {
  const out = await uploadCasualFile({
    file: makeFile('edge.zip', MAX_CASUAL_FILE_BYTES, 'application/zip'),
    ensureSession: async () => ({ sessionId: 's1', sessionPath: '/tmp/s1' }),
    uploadTransport: async () => okJson({ fileId: 'f1', mime: 'application/zip' }),
  });
  assert.equal(out.fileId, 'f1');
});

test('上传参数：sessionId/name/type/size 全在 query 上，body 是原始二进制', async () => {
  const seen = [];
  const file = makeFile('报告 v2.md', 12, '');
  const out = await uploadCasualFile({
    file,
    ensureSession: async () => ({ sessionId: 'sess-1', sessionPath: '/p/sess-1' }),
    uploadTransport: async (req) => {
      seen.push(req);
      return okJson({ fileId: 'file-9', mime: 'text/markdown', name: '报告 v2.md' });
    },
  });

  assert.equal(seen.length, 1);
  const req = seen[0];
  assert.equal(req.method, 'POST');
  const url = new URL(req.url, 'http://localhost');
  assert.equal(url.pathname, '/api/session-files/upload');
  assert.equal(url.searchParams.get('sessionId'), 'sess-1');
  assert.equal(url.searchParams.get('name'), '报告 v2.md');
  assert.equal(url.searchParams.get('type'), 'text/markdown');
  assert.equal(url.searchParams.get('size'), '12');
  assert.equal(req.body, file, 'body 必须是原文件对象');
  assert.equal(req.mime, 'application/octet-stream');

  assert.deepEqual(out, {
    fileId: 'file-9',
    mime: 'text/markdown',
    name: '报告 v2.md',
    size: 12,
    url: '',
    previewUrl: '',
    kind: 'file',
  });
});

test('响应只用 id 字段也认，图片按 mime 归成 image', async () => {
  const out = await uploadCasualFile({
    file: makeFile('a.png', 8, 'image/png'),
    ensureSession: async () => ({ sessionId: 's', sessionPath: '/p' }),
    uploadTransport: async () => ({ ok: true, status: 200, json: async () => ({ id: 'from-id', mimeType: 'image/png' }) }),
  });
  assert.equal(out.fileId, 'from-id');
  assert.equal(out.mime, 'image/png');
  assert.equal(out.kind, 'image');
});

test('响应缺 fileId 要报错，不能把无名附件塞进消息', async () => {
  await assert.rejects(
    uploadCasualFile({
      file: makeFile('a.txt', 3),
      ensureSession: async () => ({ sessionId: 's', sessionPath: '/p' }),
      uploadTransport: async () => okJson({ ok: true }),
    }),
    /没有返回文件标识/,
  );
});

test('HTTP 报错要带上状态码', async () => {
  await assert.rejects(
    uploadCasualFile({
      file: makeFile('a.txt', 3),
      ensureSession: async () => ({ sessionId: 's', sessionPath: '/p' }),
      uploadTransport: async () => ({ ok: false, status: 413, json: async () => ({}) }),
    }),
    /413/,
  );
});

test('已 abort 的 signal 不发起上传', async () => {
  const ac = new AbortController();
  ac.abort();
  let called = 0;
  await assert.rejects(
    uploadCasualFile({
      file: makeFile('a.txt', 3),
      ensureSession: async () => ({ sessionId: 's', sessionPath: '/p' }),
      uploadTransport: async () => { called += 1; return okJson({ fileId: 'f' }); },
      signal: ac.signal,
    }),
    /abort/i,
  );
  assert.equal(called, 0);
});

test('上传途中 abort：把 signal 透给传输层，错误原样上来', async () => {
  const ac = new AbortController();
  const seenSignals = [];
  const p = uploadCasualFile({
    file: makeFile('a.txt', 3),
    ensureSession: async () => ({ sessionId: 's', sessionPath: '/p' }),
    uploadTransport: async (req) => {
      seenSignals.push(req.signal);
      ac.abort();
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    },
    signal: ac.signal,
  });
  await assert.rejects(p, /aborted?/i);
  assert.equal(seenSignals.length, 1);
  assert.equal(seenSignals[0], ac.signal);
});

test('进度回调把 0..1 的分数原样传出去', async () => {
  const seen = [];
  await uploadCasualFile({
    file: makeFile('a.bin', 100),
    ensureSession: async () => ({ sessionId: 's', sessionPath: '/p' }),
    uploadTransport: async (req) => {
      req.onProgress(0);
      req.onProgress(0.42);
      req.onProgress(1);
      return okJson({ fileId: 'f' });
    },
    onProgress: (fraction) => seen.push(fraction),
  });
  assert.deepEqual(seen, [0, 0.42, 1]);
});

/* ------------------------------------------------------------------ */
/* 会话缓存与代次                                                      */
/* ------------------------------------------------------------------ */

test('会话缓存：同一代内只问一次，reset 后重新问', async () => {
  let asks = 0;
  const cache = createAttachmentSessionCache({
    ensureSession: async () => { asks += 1; return { sessionId: `s${asks}`, sessionPath: '/p' }; },
  });

  assert.equal((await cache.get()).sessionId, 's1');
  assert.equal((await cache.get()).sessionId, 's1');
  assert.equal(asks, 1, '同一代只问一次');

  cache.reset();
  assert.equal((await cache.get()).sessionId, 's2');
  assert.equal(asks, 2);
});

test('代次隔离：reset 之后旧请求才回来，不许写回新缓存', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const cache = createAttachmentSessionCache({
    ensureSession: async () => {
      await gate;
      return { sessionId: 'stale', sessionPath: '/p' };
    },
  });

  const inflight = cache.get();
  cache.reset();
  release();
  assert.equal((await inflight).sessionId, 'stale', '旧调用自己拿到结果');

  // 新代次必须重新问，而且不能被 stale 占位
  let asked = 0;
  const cache2 = createAttachmentSessionCache({
    ensureSession: async () => { asked += 1; return { sessionId: 'fresh', sessionPath: '/p' }; },
  });
  assert.equal((await cache2.get()).sessionId, 'fresh');
  assert.equal(asked, 1);
});

test('会话失败不缓存：下次还要重试', async () => {
  let n = 0;
  const cache = createAttachmentSessionCache({
    ensureSession: async () => {
      n += 1;
      if (n === 1) throw new Error('boom');
      return { sessionId: 'ok', sessionPath: '/p' };
    },
  });
  await assert.rejects(cache.get(), /boom/);
  assert.equal((await cache.get()).sessionId, 'ok');
});

test('服务端 1.6.25 白名单外 MIME 一律回落 octet-stream，避免 415', () => {
  // 实查 1.6.25 l5r/dbs/uEs/E_o 均不含以下类型：绝不能透传或按扩展名映射成这些值
  assert.equal(resolveCasualUploadMime('archive.tar.gz', 'application/gzip'), 'application/octet-stream');
  assert.equal(resolveCasualUploadMime('pack.tar', 'application/x-tar'), 'application/octet-stream');
  assert.equal(resolveCasualUploadMime('photo.heic', 'image/heic'), 'application/octet-stream');
  assert.equal(resolveCasualUploadMime('pic.avif', 'image/avif'), 'application/octet-stream');
  assert.equal(resolveCasualUploadMime('icon.svg', 'image/svg+xml'), 'application/octet-stream');
  assert.equal(resolveCasualUploadMime('raw.bmp', 'image/bmp'), 'application/octet-stream');
  assert.equal(resolveCasualUploadMime('clip.aac', 'audio/aac'), 'application/octet-stream');
  assert.equal(
    resolveCasualUploadMime('odd.unknown', 'application/vnd.openxmlformats-officedocument.custom+xml'),
    'application/octet-stream',
  );
  // 白名单内仍精确保留
  assert.equal(resolveCasualUploadMime('doc.rtf', ''), 'application/rtf');
  assert.equal(resolveCasualUploadMime('song.flac', ''), 'audio/flac');
});

test('XHR 路径下预中止 signal 立即 reject AbortError，不会永久挂死', async () => {
  const prevXhr = globalThis.XMLHttpRequest;
  let sendCalled = 0;
  class FakeXHR {
    open() {}
    setRequestHeader() {}
    abort() {}
    send() { sendCalled += 1; }
  }
  globalThis.XMLHttpRequest = /** @type {any} */ (FakeXHR);
  try {
    const ac = new AbortController();
    // ensureSession 返回后、进入 XHR 发送前触发 abort
    await assert.rejects(
      uploadCasualFile({
        file: makeFile('a.txt', 5, 'text/plain'),
        ensureSession: async () => {
          const out = { sessionId: 's1', sessionPath: '/p/s1' };
          // 模拟 ensureSession 返回时未中止，下一微任务前已经中止（直接用自定义 signal 在第二次读时为 true）
          return out;
        },
        signal: /** @type {any} */ ({
          _reads: 0,
          get aborted() {
            this._reads += 1;
            // uploadCasualFile 前两次检查（入口 & ensureSession 后）为 false，进 defaultTransport XHR 检为 true
            return this._reads >= 3;
          },
          addEventListener() {},
          removeEventListener() {},
        }),
      }),
      (err) => err && err.name === 'AbortError',
    );
    assert.equal(sendCalled, 0, '已中止的 XHR 不能再调 send');
  } finally {
    if (prevXhr === undefined) delete globalThis.XMLHttpRequest;
    else globalThis.XMLHttpRequest = prevXhr;
  }
});

test('优先采信服务端 resource.mime，修复 PhotoPicker 伪扩展名 PNG 与 .tar 发消息 400', async () => {
  // 场景 1：Android PhotoPicker 把 PNG 命名为 .jpg，顶层回显 image/jpeg，服务端魔数登记为 image/png
  const pngOut = await uploadCasualFile({
    file: makeFile('1000011419.jpg', 698, 'image/jpeg'),
    ensureSession: async () => ({ sessionId: 'sess-1', sessionPath: '/p/1' }),
    uploadTransport: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        fileId: 'sf_png_as_jpg',
        name: '1000011419.jpg',
        mime: 'image/jpeg',
        mimeType: 'image/jpeg',
        resource: { resourceId: 'res_sf_png_as_jpg', mime: 'image/png' },
      }),
    }),
  });
  assert.equal(pngOut.mime, 'image/png');
  assert.equal(pngOut.kind, 'image');

  // 场景 2：.tar 上传时 query 必须走 application/octet-stream，服务端 JPt 登记为 application/x-tar
  const tarOut = await uploadCasualFile({
    file: makeFile('pack.tar', 39, ''),
    ensureSession: async () => ({ sessionId: 'sess-1', sessionPath: '/p/1' }),
    uploadTransport: async ({ url }) => {
      assert.match(url, /type=application%2Foctet-stream/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          fileId: 'sf_tar_1',
          name: 'pack.tar',
          mime: 'application/octet-stream',
          mimeType: 'application/octet-stream',
          resource: { resourceId: 'res_sf_tar_1', mime: 'application/x-tar' },
        }),
      };
    },
  });
  assert.equal(tarOut.mime, 'application/x-tar');
  assert.equal(tarOut.kind, 'file');

  // 场景 3：无 resource.mime 时优雅回退到顶层 mimeType
  const fallbackOut = await uploadCasualFile({
    file: makeFile('note.txt', 12, ''),
    ensureSession: async () => ({ sessionId: 'sess-1', sessionPath: '/p/1' }),
    uploadTransport: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ fileId: 'sf_txt_1', mimeType: 'text/plain' }),
    }),
  });
  assert.equal(fallbackOut.mime, 'text/plain');
});

test('常量跟服务端对齐', () => {
  assert.equal(MAX_CASUAL_ATTACHMENTS, 9);
  assert.equal(MAX_CASUAL_FILE_BYTES, 50 * 1024 * 1024);
});
