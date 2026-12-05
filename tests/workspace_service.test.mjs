/* tests/workspace_service.test.mjs
 *
 * 工作区服务层契约测试
 * 覆盖：
 * 1. normalizeSubdir: 拒绝绝对路径、盘符、UNC 与 .. 逃逸
 * 2. validateFileName: 拒绝斜杠、控制字符、. 和 ..
 * 3. list: 默认 root 要求 agentId、HTTP 200 ok:false 报错、超时中断
 * 4. readTextPreview: 基于 HTTP Range 的有界文本拉取（<=64KiB），返回 truncated 标志，不读全量 8MiB
 * 5. readFullBytes: 严格校验 Content-Range、decoded 长度、totalBytes 安全整型与版本头一致性
 * 6. upload: POST /api/workspace/upload 限制校验、零字节拦截、逐文件结果检查
 * 7. downloadUrl: /api/mobile/workspace/content 规范 URL 生成（兼容 Android 壳白名单）
 * 8. listRoots / search / actions: /api/studio/workspaces、/api/workspace/{search,actions}
 * 9. 协议错误边界：Range / Content-Range 异常、200 超限拒收、413 透传、416 零字节文件
 */

import assert from 'node:assert/strict';
import {
  createWorkspaceService,
  normalizeSubdir,
  validateFileName,
  detectRasterImageMime,
  isTextPreviewable,
  MOBILE_MAX_SINGLE_FILE_BYTES,
  MOBILE_MAX_TOTAL_UPLOAD_BYTES,
  MOBILE_MAX_UPLOAD_FILES_COUNT,
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_CHUNKS,
  TEXT_PREVIEW_MAX_BYTES,
} from '../web/workspace-service.js';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

/** 断言 promise 在 ms 内以拒绝结束；超时本身算测试失败，而不是被当成拒绝。 */
async function rejectsWithin(promise, ms, pattern) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`did_not_settle_within_${ms}ms`);
      err.code = 'test_deadline';
      reject(err);
    }, ms);
  });
  try {
    try {
      await Promise.race([promise, deadline]);
    } catch (err) {
      if (err?.code === 'test_deadline') throw err;
      if (pattern) assert.match(String(err.message || err), pattern);
      return err;
    }
    assert.fail('期望请求被拒绝，但它成功完成了');
  } finally {
    clearTimeout(timer);
  }
}

function mockResponse(data, { ok = true, status = 200, statusText = 'OK', headers = {} } = {}) {
  return {
    ok,
    status,
    statusText,
    headers: new Headers(headers),
    json: async () => data,
    text: async () => (typeof data === 'string' ? data : JSON.stringify(data)),
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function mockRangeResponse(
  rawBytes,
  {
    status = 206,
    ok = status >= 200 && status < 300,
    statusText = status === 206 ? 'Partial Content' : 'OK',
    start = 0,
    end = null,
    totalBytes = null,
    contentRange = null,
    etag = '',
    mtimeMs = '',
    fileSize = '',
    headers = {},
  } = {},
) {
  const buf = typeof rawBytes === 'string'
    ? Buffer.from(rawBytes, 'utf8')
    : Buffer.from(rawBytes || []);
  const computedEnd = end !== null ? end : start + buf.length - 1;
  const computedTotal = totalBytes !== null ? totalBytes : start + buf.length;
  const headerMap = { ...headers };
  if (contentRange !== null) {
    headerMap['content-range'] = contentRange;
  } else if (status === 206) {
    headerMap['content-range'] = `bytes ${start}-${computedEnd}/${computedTotal}`;
  } else if (status === 416) {
    headerMap['content-range'] = `bytes */${computedTotal}`;
  }
  if (status === 200 && headerMap['content-length'] === undefined) {
    headerMap['content-length'] = String(buf.length);
  }
  if (etag) headerMap.etag = etag;
  if (mtimeMs !== '') headerMap['x-hana-file-mtimems'] = String(mtimeMs);
  if (fileSize !== '') headerMap['x-hana-file-size'] = String(fileSize);

  return {
    ok,
    status,
    statusText,
    headers: new Headers(headerMap),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    json: async () => ({}),
    text: async () => buf.toString('utf8'),
  };
}

function parseRangeHeader(init) {
  const raw = init?.headers?.Range ?? init?.headers?.range ?? '';
  const m = /^bytes=(\d+)-(\d+)$/.exec(String(raw));
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  return { start, end, maxLength: end - start + 1 };
}

/* ------------------------------------------------------------------ */
/* 1. 路径与文件名安全校验测试                                         */
/* ------------------------------------------------------------------ */

await t('normalizeSubdir: 拒绝绝对路径、盘符、UNC 与 .. 逃逸', () => {
  assert.equal(normalizeSubdir(''), '');
  assert.equal(normalizeSubdir('foo/bar'), 'foo/bar');
  assert.equal(normalizeSubdir('nested\\dir'), 'nested/dir');

  // 严禁以斜杠开头的绝对路径（不能静默转成相对路径）
  assert.throws(() => normalizeSubdir('/foo/bar'), /absolute_path_rejected/);
  assert.throws(() => normalizeSubdir('\\windows'), /absolute_path_rejected/);

  // 严禁盘符与驱动器
  assert.throws(() => normalizeSubdir('C:/secret'), /drive_path_rejected/);
  assert.throws(() => normalizeSubdir('d:\\data'), /drive_path_rejected/);

  // 严禁 UNC 路径
  assert.throws(() => normalizeSubdir('\\\\server\\share'), /unc_path_rejected/);

  // 严禁 .. 路径逃逸
  assert.throws(() => normalizeSubdir('../secret'), /path_traversal/);
  assert.throws(() => normalizeSubdir('foo/../../bar'), /path_traversal/);
  assert.throws(() => normalizeSubdir('..'), /path_traversal/);
});

await t('validateFileName: 拒绝斜杠、控制字符、. 和 .. 并保留合法文件名', () => {
  assert.equal(validateFileName('hello.txt'), 'hello.txt');
  assert.equal(validateFileName('my photo (1).png'), 'my photo (1).png');

  // 拒绝空、点、双点
  assert.throws(() => validateFileName(''), /invalid_file_name/);
  assert.throws(() => validateFileName('.'), /invalid_file_name/);
  assert.throws(() => validateFileName('..'), /invalid_file_name/);

  // 拒绝包含路径分隔符
  assert.throws(() => validateFileName('a/b.txt'), /invalid_file_name/);
  assert.throws(() => validateFileName('a\\b.txt'), /invalid_file_name/);

  // 拒绝包含控制字符 (ASCII < 32)
  assert.throws(() => validateFileName('test\n.txt'), /invalid_file_name/);
  assert.throws(() => validateFileName('test\0.txt'), /invalid_file_name/);
});

await t('validateFileName: 首尾空白整体拒绝，绝不 trim 改名', () => {
  for (const name of [' foo.txt', 'foo.txt ', '\tfoo.txt', 'foo.txt\t', '\u00a0foo.txt']) {
    assert.throws(() => validateFileName(name), /invalid_file_name/, `应拒绝 ${JSON.stringify(name)}`);
  }

  // 合法原串原样保留：内部空格、%20 字面量都不得二次 decode/trim
  assert.equal(validateFileName('my photo (1).png'), 'my photo (1).png');
  assert.equal(validateFileName('a  b.txt'), 'a  b.txt');
  assert.equal(validateFileName('%20foo.txt'), '%20foo.txt');
});

/* ------------------------------------------------------------------ */
/* 2. 类型嗅探与文本可读性测试                                         */
/* ------------------------------------------------------------------ */

await t('detectRasterImageMime: 基于 Magic Bytes 准确判断图片格式', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  assert.equal(detectRasterImageMime(pngBytes), 'image/png');

  const jpegBytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]);
  assert.equal(detectRasterImageMime(jpegBytes), 'image/jpeg');

  const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
  assert.equal(detectRasterImageMime(gifBytes), 'image/gif');

  const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.equal(detectRasterImageMime(webpBytes), 'image/webp');

  const bmpBytes = new Uint8Array([0x42, 0x4D, 0, 0]);
  assert.equal(detectRasterImageMime(bmpBytes), 'image/bmp');

  const txtBytes = new Uint8Array([0x68, 0x65, 0x6C, 0x6C, 0x6F]);
  assert.equal(detectRasterImageMime(txtBytes), null);
});

await t('isTextPreviewable: 判定文本预览扩展名', () => {
  assert.equal(isTextPreviewable('README.md'), true);
  assert.equal(isTextPreviewable('index.html'), true);
  assert.equal(isTextPreviewable('icon.svg'), true);
  assert.equal(isTextPreviewable('app.js'), true);
  assert.equal(isTextPreviewable('config.json'), true);
  assert.equal(isTextPreviewable('style.css'), true);
  assert.equal(isTextPreviewable('archive.zip'), false);
  assert.equal(isTextPreviewable('binary.exe'), false);
});

/* ------------------------------------------------------------------ */
/* 3. list: 参数校验、HTTP 200 错误处理与超时保护                       */
/* ------------------------------------------------------------------ */

await t('list: 默认 root 必须显式要求 agentId', async () => {
  const service = createWorkspaceService({ fetchImpl: async () => mockResponse({}) });
  await assert.rejects(
    async () => service.list({ mountId: 'default' }),
    /agent_id_required/
  );
});

await t('list: HTTP 200 返回 ok: false 或包含 error 时抛出异常', async () => {
  const fakeFetch = async () => mockResponse({
    ok: false,
    error: 'invalid_path',
  });

  const service = createWorkspaceService({ fetchImpl: fakeFetch });
  await assert.rejects(
    async () => service.list({ mountId: 'default', agentId: 'hakimi' }, 'invalid_dir'),
    /invalid_path/
  );
});

await t('list: 超时中断保护', async () => {
  const hangingFetch = async (url, { signal } = {}) => {
    return new Promise((_, reject) => {
      if (signal) {
        signal.addEventListener('abort', () => {
          const err = new Error('request_timeout');
          err.name = 'AbortError';
          reject(err);
        });
      }
    });
  };

  const service = createWorkspaceService({ fetchImpl: hangingFetch, timeoutMs: 30 });
  await assert.rejects(
    async () => service.list({ mountId: 'default', agentId: 'hakimi' }),
    /timeout/
  );
});

await t('list: 响应头已返回但 json() 永不解析时仍有限超时（abort 无效也不能挂死）', async () => {
  const service = createWorkspaceService({
    timeoutMs: 30,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: () => new Promise(() => {}),
      text: () => new Promise(() => {}),
    }),
  });

  const err = await rejectsWithin(
    service.list({ mountId: 'default', agentId: 'hakimi' }),
    500,
    /timeout/
  );
  assert.equal(err.code, 'request_timeout');
});

/* ------------------------------------------------------------------ */
/* 3b. listRoots: GET /api/studio/workspaces 真实根发现                 */
/* ------------------------------------------------------------------ */

await t('listRoots: 读取 /api/studio/workspaces 并保留真实根字段', async () => {
  const urls = [];
  const service = createWorkspaceService({
    fetchImpl: async (url) => {
      urls.push(url);
      return mockResponse({
        studioId: 'studio-1',
        localDeviceName: 'DESKTOP-01',
        workspaces: [
          {
            workspaceId: 'ws-1',
            mountId: 'mount-alpha',
            label: '项目 Alpha',
            sourceKind: 'folder',
            provider: 'local',
            presentation: { icon: 'folder' },
            capabilities: ['files.read'],
            access: { mode: 'read' },
            rootAvailable: true,
            nodeOnline: true,
            homeOfAgents: ['agent-1'],
          },
        ],
      });
    },
  });

  const res = await service.listRoots();
  assert.deepEqual(urls, ['/api/studio/workspaces']);
  assert.equal(res.ok, true);
  assert.equal(res.studioId, 'studio-1');
  assert.equal(res.localDeviceName, 'DESKTOP-01');
  assert.equal(res.workspaces.length, 1);
  assert.deepEqual(res.workspaces[0], {
    workspaceId: 'ws-1',
    mountId: 'mount-alpha',
    label: '项目 Alpha',
    sourceKind: 'folder',
    provider: 'local',
    presentation: { icon: 'folder' },
    capabilities: ['files.read'],
    access: { mode: 'read' },
    rootAvailable: true,
    nodeOnline: true,
    homeOfAgents: ['agent-1'],
  });
});

await t('listRoots: HTTP 200 业务 error 必须抛出，不返回空 roots 冒充成功', async () => {
  for (const body of [
    { ok: false, error: 'insufficient_scope' },
    { error: 'files_read_denied' },
  ]) {
    const service = createWorkspaceService({ fetchImpl: async () => mockResponse(body) });
    await assert.rejects(async () => service.listRoots(), new RegExp(body.error));
  }

  const invalid = createWorkspaceService({
    fetchImpl: async () => mockResponse({ studioId: 's' }),
  });
  await assert.rejects(async () => invalid.listRoots(), /invalid_roots_response/);
});

await t('listRoots: 无 mountId 的条目被跳过，不伪造根身份', async () => {
  const service = createWorkspaceService({
    fetchImpl: async () => mockResponse({
      studioId: 's',
      workspaces: [
        { workspaceId: 'bad', label: '没有 mountId' },
        { workspaceId: 'ok', mountId: 'mount-ok', label: '可用根' },
      ],
    }),
  });
  const res = await service.listRoots();
  assert.equal(res.workspaces.length, 1);
  assert.equal(res.workspaces[0].mountId, 'mount-ok');
});

await t('readTextPreview: 宿主 20MiB 上限的 413 必须原样暴露，不伪造截断成功', async () => {
  const service = createWorkspaceService({
    fetchImpl: async () => mockResponse(
      { error: 'file_too_large', maxBytes: 20 * 1024 * 1024 },
      { ok: false, status: 413, statusText: 'Payload Too Large' }
    ),
  });

  const err = await rejectsWithin(
    service.readTextPreview(
      { mountId: 'default', agentId: 'hakimi' },
      { name: 'huge.txt', maxBytes: 64 * 1024 }
    ),
    1000,
    /file_too_large/
  );
  assert.equal(err.status, 413);
  assert.equal(err.data.error, 'file_too_large');
});

/* ------------------------------------------------------------------ */
/* 4. readTextPreview: 基于 Range 的有界文本读取 (<=64KiB)              */
/* ------------------------------------------------------------------ */

await t('readTextPreview: 仅读取前 64KiB 并返回 truncated 标志', async () => {
  const chunkText = 'x'.repeat(64 * 1024);
  const requestedLengths = [];
  const requestedUrls = [];
  let requests = 0;

  const fakeFetch = async (url, init) => {
    const u = new URL(url, 'http://localhost');
    const r = parseRangeHeader(init);
    requestedUrls.push(u.pathname);
    requestedLengths.push(r.maxLength);
    requests += 1;

    assert.equal(r.start, 0);
    return mockRangeResponse(chunkText, {
      status: 206,
      start: 0,
      end: chunkText.length - 1,
      totalBytes: 5 * 1024 * 1024,
      etag: '"v1"',
    });
  };

  const service = createWorkspaceService({ fetchImpl: fakeFetch });
  const res = await service.readTextPreview(
    { mountId: 'default', agentId: 'hakimi' },
    { name: 'huge_log.txt', maxBytes: 64 * 1024 }
  );

  assert.equal(res.ok, true);
  assert.equal(res.text, chunkText);
  assert.equal(res.truncated, true);
  assert.equal(res.totalBytes, 5 * 1024 * 1024);
  assert.equal(requestedUrls[0], '/api/workspace/content');
  assert.ok(requestedLengths[0] <= 64 * 1024, '单次请求上限不得超过 64KiB');
  assert.equal(requests, 1, '读满硬上限后必须停止，不能继续拉取');
});

await t('readTextPreview: 多块累计仍硬封顶 64KiB，且每块 Content-Range/长度严格校验', async () => {
  const total = 128 * 1024;
  const piece = 'a'.repeat(32 * 1024);
  const requested = [];

  const fakeFetch = async (_url, init) => {
    const r = parseRangeHeader(init);
    requested.push({ offset: r.start, maxLength: r.maxLength });
    return mockRangeResponse(piece, {
      status: 206,
      start: r.start,
      end: r.start + piece.length - 1,
      totalBytes: total,
      mtimeMs: '1700000000000',
    });
  };

  const service = createWorkspaceService({ fetchImpl: fakeFetch });
  const res = await service.readTextPreview(
    { mountId: 'default', agentId: 'hakimi' },
    { name: 'long.txt', maxBytes: 1024 * 1024 }
  );

  assert.equal(res.text.length, 64 * 1024);
  assert.equal(res.truncated, true);
  assert.equal(requested.length, 2);
  assert.equal(requested[0].maxLength, 64 * 1024);
  assert.equal(requested[1].maxLength, 32 * 1024);
  assert.ok(requested.every((r) => r.maxLength <= 64 * 1024));
});

await t('readTextPreview: 缺 Content-Range、200 忽略 Range 超限或长度不符同样拒绝', async () => {
  const badRange = createWorkspaceService({
    fetchImpl: async () => mockRangeResponse('abcd', {
      status: 206,
      contentRange: '',
    }),
  });
  await assert.rejects(
    async () => badRange.readTextPreview({ mountId: 'default', agentId: 'hakimi' }, { name: 'bad.txt' }),
    /invalid_content_range/
  );

  const ignoredOversized = createWorkspaceService({
    fetchImpl: async () => mockRangeResponse('', {
      status: 200,
      headers: { 'content-length': String(PREVIEW_MAX_BYTES + 1) },
    }),
  });
  await assert.rejects(
    async () => ignoredOversized.readTextPreview({ mountId: 'default', agentId: 'hakimi' }, { name: 'big.txt' }),
    /range_not_supported/
  );

  const shortBody = createWorkspaceService({
    fetchImpl: async () => mockRangeResponse('abc', {
      status: 206,
      start: 0,
      end: 3,
      totalBytes: 4,
      contentRange: 'bytes 0-3/4',
    }),
  });
  await assert.rejects(
    async () => shortBody.readTextPreview({ mountId: 'default', agentId: 'hakimi' }, { name: 'bad.txt' }),
    /length_mismatch/
  );
});

/* ------------------------------------------------------------------ */
/* 5. readFullBytes: 严格校验 Content-Range, totalBytes 与版本一致性     */
/* ------------------------------------------------------------------ */

await t('readFullBytes: offset 错位时报错', async () => {
  const service = createWorkspaceService({
    fetchImpl: async () => mockRangeResponse('1234567890', {
      status: 206,
      start: 100,
      end: 109,
      totalBytes: 200,
    }),
  });
  await assert.rejects(
    async () => service.readFullBytes({ mountId: 'default', agentId: 'hakimi' }, { name: 'corrupt.bin' }),
    /offset_mismatch/
  );
});

await t('readFullBytes: Content-Range 缺失或非法时报错', async () => {
  for (const cr of ['', 'bytes 0-4/*', 'items 0-4/5', 'bytes 5-2/5', 'bytes 0-5/5']) {
    const service = createWorkspaceService({
      fetchImpl: async () => mockRangeResponse('hello', {
        status: 206,
        contentRange: cr,
      }),
    });
    await assert.rejects(
      async () => service.readFullBytes({ mountId: 'default', agentId: 'hakimi' }, { name: 'bad.bin' }),
      /invalid_content_range/,
      `应拒绝 Content-Range ${JSON.stringify(cr)}`
    );
  }
});

await t('readFullBytes: decoded 长度必须等于 Content-Range 声明且 <= 本轮 maxLength', async () => {
  const lengthMismatch = createWorkspaceService({
    fetchImpl: async () => mockRangeResponse('abcd', {
      status: 206,
      contentRange: 'bytes 0-4/5',
    }),
  });
  await assert.rejects(
    async () => lengthMismatch.readFullBytes(
      { mountId: 'default', agentId: 'hakimi' },
      { name: 'x.bin' }
    ),
    /length_mismatch/
  );

  const exceedsMax = createWorkspaceService({
    fetchImpl: async () => mockRangeResponse('abcde', {
      status: 206,
      contentRange: 'bytes 0-4/5',
    }),
  });
  await assert.rejects(
    async () => exceedsMax.readFullBytes(
      { mountId: 'default', agentId: 'hakimi' },
      { name: 'x.bin', maxBytes: 4 }
    ),
    /length_exceeds_max/
  );
});

await t('readFullBytes: totalBytes 每块必须相同，200 小文件回退可用，超限首块短路', async () => {
  let calls = 0;
  const totalChanged = createWorkspaceService({
    fetchImpl: async (_url, init) => {
      const r = parseRangeHeader(init);
      calls += 1;
      return mockRangeResponse(r.start === 0 ? 'ab' : 'cd', {
        status: 206,
        start: r.start,
        end: r.start + 1,
        totalBytes: r.start === 0 ? 4 : 5,
      });
    },
  });
  await assert.rejects(
    async () => totalChanged.readFullBytes(
      { mountId: 'default', agentId: 'hakimi' },
      { name: 'x.bin' }
    ),
    /total_bytes_changed/
  );
  assert.equal(calls, 2);

  // 200 整包回退（小文件）
  const fallback200 = createWorkspaceService({
    fetchImpl: async () => mockRangeResponse('hello-200', { status: 200 }),
  });
  const ok200 = await fallback200.readFullBytes(
    { mountId: 'default', agentId: 'hakimi' },
    { name: 'small.bin' }
  );
  assert.equal(ok200.ok, true);
  assert.equal(Buffer.from(ok200.bytes).toString('utf8'), 'hello-200');

  // 首块 totalBytes 超过 maxBytes 时直接 oversized 短路
  let hugeCalls = 0;
  const oversized = createWorkspaceService({
    fetchImpl: async () => {
      hugeCalls += 1;
      return mockRangeResponse('ab', {
        status: 206,
        start: 0,
        end: 1,
        totalBytes: PREVIEW_MAX_BYTES + 100,
      });
    },
  });
  const overRes = await oversized.readFullBytes(
    { mountId: 'default', agentId: 'hakimi' },
    { name: 'huge.bin' }
  );
  assert.equal(overRes.ok, false);
  assert.equal(overRes.oversized, true);
  assert.equal(hugeCalls, 1);
});

await t('readFullBytes: 0 字节合法读取（416 bytes */0 与 200 空体）返回空，不误报', async () => {
  const service416 = createWorkspaceService({
    fetchImpl: async () => mockRangeResponse('', {
      status: 416,
      ok: false,
      statusText: 'Range Not Satisfiable',
      totalBytes: 0,
    }),
  });
  const res416 = await service416.readFullBytes(
    { mountId: 'default', agentId: 'hakimi' },
    { name: 'empty.bin' }
  );
  assert.equal(res416.ok, true);
  assert.equal(res416.bytes.length, 0);
  assert.equal(res416.totalBytes, 0);

  const service200 = createWorkspaceService({
    fetchImpl: async () => mockRangeResponse('', { status: 200 }),
  });
  const res200 = await service200.readFullBytes(
    { mountId: 'default', agentId: 'hakimi' },
    { name: 'empty2.bin' }
  );
  assert.equal(res200.ok, true);
  assert.equal(res200.bytes.length, 0);
  assert.equal(res200.totalBytes, 0);
});

await t('readFullBytes: ETag / mtimeMs 版本头跨块一致性与变化检测', async () => {
  const sameVersion = createWorkspaceService({
    fetchImpl: async (_url, init) => {
      const r = parseRangeHeader(init);
      return mockRangeResponse(r.start === 0 ? 'ab' : 'cd', {
        status: 206,
        start: r.start,
        end: r.start + 1,
        totalBytes: 4,
        etag: '"etag-1"',
        mtimeMs: '1700000001000',
        fileSize: '4',
      });
    },
  });
  const res = await sameVersion.readFullBytes(
    { mountId: 'default', agentId: 'hakimi' },
    { name: 'v.bin' }
  );
  assert.equal(Buffer.from(res.bytes).toString('utf8'), 'abcd');

  let calls = 0;
  const versionChanged = createWorkspaceService({
    fetchImpl: async (_url, init) => {
      const r = parseRangeHeader(init);
      calls += 1;
      return mockRangeResponse(r.start === 0 ? 'ab' : 'cd', {
        status: 206,
        start: r.start,
        end: r.start + 1,
        totalBytes: 4,
        etag: r.start === 0 ? '"etag-1"' : '"etag-2"',
        mtimeMs: '1700000001000',
      });
    },
  });
  await assert.rejects(
    async () => versionChanged.readFullBytes(
      { mountId: 'default', agentId: 'hakimi' },
      { name: 'v.bin' }
    ),
    /version_conflict/
  );
  assert.equal(calls, 2);
});

await t('readFullBytes: 真实拉满 8MiB（128 × 64KiB），不是容量公式', async () => {
  const total = PREVIEW_MAX_BYTES;
  const chunkSize = 64 * 1024;
  const chunkBuf = Buffer.alloc(chunkSize, 0x41);
  let requests = 0;

  const service = createWorkspaceService({
    fetchImpl: async (_url, init) => {
      const r = parseRangeHeader(init);
      requests += 1;
      assert.equal(r.maxLength, chunkSize, '每轮都只能请求 64KiB');
      const length = Math.min(chunkSize, total - r.start);
      return mockRangeResponse(chunkBuf.subarray(0, length), {
        status: 206,
        start: r.start,
        end: r.start + length - 1,
        totalBytes: total,
      });
    },
  });

  const res = await service.readFullBytes(
    { mountId: 'default', agentId: 'hakimi' },
    { name: 'big.bin' }
  );
  assert.equal(res.ok, true);
  assert.equal(res.bytes.length, total);
  assert.equal(res.totalBytes, total);
  assert.equal(res.bytes[0], 0x41);
  assert.equal(res.bytes[total - 1], 0x41);
  assert.equal(requests, 128);
});

await t('readFullBytes: 保证 8MiB 可达（容量计算满足 8MiB 规格）', async () => {
  assert.equal(PREVIEW_MAX_BYTES, 8 * 1024 * 1024);
  // 128 块 * 64KiB = 8MiB
  assert.ok(PREVIEW_MAX_CHUNKS * 64 * 1024 >= PREVIEW_MAX_BYTES);
});

/* ------------------------------------------------------------------ */
/* 6. upload: 限制校验、零字节拦截、逐文件结果检查                      */
/* ------------------------------------------------------------------ */

await t('upload: 零字节文件明确拒绝不发起 POST', async () => {
  let postCalled = false;
  const fakeFetch = async () => { postCalled = true; return mockResponse({}); };
  const service = createWorkspaceService({ fetchImpl: fakeFetch });

  await assert.rejects(
    async () => service.upload(
      { mountId: 'default', agentId: 'hakimi' },
      { files: [{ name: 'empty.txt', contentBase64: '' }] }
    ),
    /empty_file_not_supported/
  );
  assert.equal(postCalled, false);
});

await t('upload: 非法 base64 拒绝且不发起 POST', async () => {
  let postCalled = false;
  const fakeFetch = async () => { postCalled = true; return mockResponse({}); };
  const service = createWorkspaceService({ fetchImpl: fakeFetch });

  await assert.rejects(
    async () => service.upload(
      { mountId: 'default', agentId: 'hakimi' },
      { files: [{ name: 'bad.txt', contentBase64: '!!!!' }] }
    ),
    /invalid_base64/
  );
  assert.equal(postCalled, false);
});

await t('upload: 超出移动端保守限制拒绝上传', async () => {
  const service = createWorkspaceService({ fetchImpl: async () => mockResponse({}) });

  // 超过 10 个文件
  const elevenFiles = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.txt`, contentBase64: 'MQ==' }));
  await assert.rejects(
    async () => service.upload({ mountId: 'default', agentId: 'hakimi' }, { files: elevenFiles }),
    /too_many_files/
  );
});

await t('upload: HTTP 200 部分失败不可吞', async () => {
  const fakeFetch = async () => mockResponse({
    ok: false,
    rootId: 'default',
    mountId: 'default',
    results: [
      { name: 'success.txt', ok: true, size: 5 },
      { name: 'fail.txt', ok: false, error: 'disk_full' },
    ],
  });

  const service = createWorkspaceService({ fetchImpl: fakeFetch });
  const res = await service.upload(
    { mountId: 'default', agentId: 'hakimi' },
    { files: [{ name: 'success.txt', contentBase64: 'MQ==' }, { name: 'fail.txt', contentBase64: 'Mg==' }] }
  );

  assert.equal(res.ok, false);
  assert.equal(res.results.length, 2);
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[1].ok, false);
  assert.equal(res.results[1].error, 'disk_full');
});

await t('previewChunk: 改走 GET /api/workspace/content + Range，maxLength=0 走 HEAD', async () => {
  const calls = [];
  const service = createWorkspaceService({
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init?.method || 'GET', range: init?.headers?.Range || '' });
      if ((init?.method || 'GET') === 'HEAD') {
        return mockRangeResponse('', { status: 200, headers: { 'content-length': '16' }, etag: '"h1"' });
      }
      return mockRangeResponse('hello', { status: 206, start: 0, end: 4, totalBytes: 16, etag: '"h1"' });
    },
  });
  const chunk = await service.previewChunk(
    { mountId: 'default', agentId: 'hakimi' },
    { name: 'a.txt', offset: 0, maxLength: 16 }
  );
  const url = new URL(calls[0].url, 'http://localhost');
  assert.equal(url.pathname, '/api/workspace/content');
  assert.equal(calls[0].range, 'bytes=0-15');
  assert.equal(chunk.offset, 0);
  assert.equal(chunk.length, 5);
  assert.equal(chunk.totalBytes, 16);
  assert.equal(chunk.eof, false);
  assert.equal(Buffer.from(chunk.data, 'base64').toString('utf8'), 'hello');

  const headRes = await service.previewChunk(
    { mountId: 'default', agentId: 'hakimi' },
    { name: 'a.txt', offset: 0, maxLength: 0 }
  );
  assert.equal(calls[1].method, 'HEAD');
  assert.equal(headRes.totalBytes, 16);
  assert.equal(headRes.data, '');
});

/* ------------------------------------------------------------------ */
/* 7. downloadUrl 规范 URL 生成                                        */
/* ------------------------------------------------------------------ */

await t('downloadUrl: 规范同源 URL 生成并正确转义', () => {
  const service = createWorkspaceService();
  const url = service.downloadUrl(
    { mountId: 'default', agentId: 'hakimi' },
    { subdir: 'my docs', name: 'photo 1.png' }
  );
  assert.equal(
    url,
    '/api/mobile/workspace/content?mountId=default&agentId=hakimi&subdir=my%20docs&name=photo%201.png'
  );
});

/* ------------------------------------------------------------------ */
/* 8. search: 工作区关键字搜索                                         */
/* ------------------------------------------------------------------ */

await t('search: 默认 root 必须显式要求 agentId', async () => {
  let called = false;
  const service = createWorkspaceService({
    fetchImpl: async () => { called = true; return mockResponse({}); },
  });
  await assert.rejects(
    async () => service.search({ mountId: 'default' }, 'notes'),
    (err) => err.code === 'agent_id_required'
  );
  await assert.rejects(
    async () => service.search({ mountId: 'default' }, ''),
    (err) => err.code === 'agent_id_required'
  );
  assert.equal(called, false);
});

await t('search: 空查询或纯空白直接返回空结果且不发起网络请求', async () => {
  let called = false;
  const service = createWorkspaceService({
    fetchImpl: async () => { called = true; return mockResponse({}); },
  });

  for (const q of ['', '   ', '\t\n', undefined]) {
    const res = await service.search({ mountId: 'mount-alpha' }, q);
    assert.deepEqual(res, {
      ok: true,
      rootId: 'mount-alpha',
      mountId: 'mount-alpha',
      agentId: '',
      query: '',
      results: [],
    });
  }

  const defaultRes = await service.search({ mountId: 'default', agentId: 'hakimi' }, '  ');
  assert.deepEqual(defaultRes, {
    ok: true,
    rootId: 'default',
    mountId: 'default',
    agentId: 'hakimi',
    query: '',
    results: [],
  });
  assert.equal(called, false);
});

await t('search: 发送规范 GET 请求（含空格 %20 转义与可选 agentId）并返回规范结果', async () => {
  const urls = [];
  const sampleResults = [
    {
      name: 'hello world.md',
      relativePath: 'docs/hello world.md',
      parentSubdir: 'docs',
      isDir: false,
      size: 128,
      mtime: 1700000000000,
    },
  ];
  const service = createWorkspaceService({
    fetchImpl: async (url) => {
      urls.push(url);
      return mockResponse({
        rootId: 'default',
        mountId: 'default',
        mount: 'default',
        query: 'hello world',
        results: sampleResults,
      });
    },
  });

  const res1 = await service.search({ mountId: 'default', agentId: 'hakimi' }, '  hello world  ');
  assert.equal(
    urls[0],
    '/api/workspace/search?mountId=default&agentId=hakimi&q=hello%20world'
  );
  assert.deepEqual(res1, {
    ok: true,
    rootId: 'default',
    mountId: 'default',
    agentId: 'hakimi',
    query: 'hello world',
    results: sampleResults,
  });

  await service.search({ mountId: 'mount-alpha' }, 'report');
  assert.equal(
    urls[1],
    '/api/workspace/search?mountId=mount-alpha&q=report'
  );
});

await t('search: HTTP 200 返回 ok: false 时抛出带 code 的异常', async () => {
  const service = createWorkspaceService({
    fetchImpl: async () => mockResponse({ ok: false, error: 'search_disabled' }),
  });

  await assert.rejects(
    async () => service.search({ mountId: 'default', agentId: 'hakimi' }, 'todo'),
    (err) => err.code === 'search_disabled'
  );
});

/* ------------------------------------------------------------------ */
/* 9. actions: mkdir / writeText / rename / move / safeDelete          */
/* ------------------------------------------------------------------ */

await t('mkdir: 参数校验与 POST /api/workspace/actions 契约', async () => {
  const calls = [];
  const service = createWorkspaceService({
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init?.method, body: JSON.parse(String(init?.body || '{}')) });
      return mockResponse({ ok: true, subdir: 'docs', name: 'notes' });
    },
  });

  await assert.rejects(
    async () => service.mkdir({ mountId: 'default' }, { name: 'notes' }),
    (err) => err.code === 'agent_id_required'
  );
  await assert.rejects(
    async () => service.mkdir({ mountId: 'default', agentId: 'hakimi' }, { subdir: '../bad', name: 'notes' }),
    (err) => err.code === 'path_traversal'
  );
  await assert.rejects(
    async () => service.mkdir({ mountId: 'default', agentId: 'hakimi' }, { subdir: 'docs', name: 'bad/name' }),
    (err) => err.code === 'invalid_file_name'
  );
  assert.equal(calls.length, 0);

  const res1 = await service.mkdir(
    { mountId: 'default', agentId: 'hakimi' },
    { subdir: 'docs/', name: 'notes' }
  );
  assert.equal(res1.ok, true);
  assert.equal(calls[0].url, '/api/workspace/actions');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, {
    action: 'mkdir',
    mountId: 'default',
    agentId: 'hakimi',
    subdir: 'docs',
    name: 'notes',
  });

  await service.mkdir({ mountId: 'mount-alpha' }, { name: 'root-dir' });
  assert.deepEqual(calls[1].body, {
    action: 'mkdir',
    mountId: 'mount-alpha',
    subdir: '',
    name: 'root-dir',
  });
});

await t('writeText: 允许空字符串，拒绝非字符串，按需携带 expectedVersion', async () => {
  const calls = [];
  const service = createWorkspaceService({
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init?.method, body: JSON.parse(String(init?.body || '{}')) });
      return mockResponse({ ok: true, version: 'v2' });
    },
  });

  for (const badContent of [null, 123, {}, []]) {
    await assert.rejects(
      async () => service.writeText(
        { mountId: 'default', agentId: 'hakimi' },
        { name: 'a.txt', content: badContent }
      ),
      (err) => err.code === 'invalid_content'
    );
  }
  assert.equal(calls.length, 0);

  await service.writeText(
    { mountId: 'default', agentId: 'hakimi' },
    { subdir: 'notes', name: 'empty.txt', content: '' }
  );
  assert.deepEqual(calls[0].body, {
    action: 'writeText',
    mountId: 'default',
    agentId: 'hakimi',
    subdir: 'notes',
    name: 'empty.txt',
    content: '',
  });
  assert.equal('expectedVersion' in calls[0].body, false);

  await service.writeText(
    { mountId: 'mount-alpha' },
    { name: 'config.json', content: '{}', expectedVersion: 'v1' }
  );
  assert.deepEqual(calls[1].body, {
    action: 'writeText',
    mountId: 'mount-alpha',
    subdir: '',
    name: 'config.json',
    content: '{}',
    expectedVersion: 'v1',
  });
});

await t('rename: 同名拒绝且不发请求，正常发送 rename 请求', async () => {
  const calls = [];
  const service = createWorkspaceService({
    fetchImpl: async (url, init) => {
      calls.push(JSON.parse(String(init?.body || '{}')));
      return mockResponse({ ok: true });
    },
  });

  await assert.rejects(
    async () => service.rename(
      { mountId: 'default', agentId: 'hakimi' },
      { subdir: 'docs', oldName: 'a.txt', newName: 'a.txt' }
    ),
    (err) => err.code === 'same_name'
  );
  assert.equal(calls.length, 0);

  await service.rename(
    { mountId: 'default', agentId: 'hakimi' },
    { subdir: 'docs', oldName: 'a.txt', newName: 'b.txt' }
  );
  assert.deepEqual(calls[0], {
    action: 'rename',
    mountId: 'default',
    agentId: 'hakimi',
    subdir: 'docs',
    oldName: 'a.txt',
    newName: 'b.txt',
  });
});

await t('move: 拒绝同目录与自身/后代目录移动，合法目标正常发送 move 请求', async () => {
  const calls = [];
  const service = createWorkspaceService({
    fetchImpl: async (url, init) => {
      calls.push(JSON.parse(String(init?.body || '{}')));
      return mockResponse({ ok: true });
    },
  });

  // 同目录拒绝
  await assert.rejects(
    async () => service.move(
      { mountId: 'default', agentId: 'hakimi' },
      { subdir: 'docs/', name: 'a.txt', destSubdir: 'docs' }
    ),
    (err) => err.code === 'same_destination'
  );

  // 移动到自身或后代目录拒绝
  for (const [subdir, name, destSubdir] of [
    ['', 'folder', 'folder'],
    ['', 'folder', 'folder/sub'],
    ['a', 'b', 'a/b'],
    ['a', 'b', 'a/b/c'],
  ]) {
    await assert.rejects(
      async () => service.move(
        { mountId: 'default', agentId: 'hakimi' },
        { subdir, name, destSubdir }
      ),
      (err) => err.code === 'invalid_destination',
      `应拒绝 ${subdir}/${name} -> ${destSubdir}`
    );
  }
  assert.equal(calls.length, 0);

  // 名称前缀相近但非自身/后代应允许
  await service.move(
    { mountId: 'default', agentId: 'hakimi' },
    { subdir: '', name: 'b', destSubdir: 'b2' }
  );
  assert.deepEqual(calls[0], {
    action: 'move',
    mountId: 'default',
    agentId: 'hakimi',
    subdir: '',
    name: 'b',
    destSubdir: 'b2',
  });
});

await t('safeDelete: 参数校验、POST 请求及 HTTP 200 ok: false 错误抛出', async () => {
  const calls = [];
  const service = createWorkspaceService({
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      calls.push({ url, body });
      if (body.name === 'missing.txt') {
        return mockResponse({ ok: false, error: 'not_found' });
      }
      return mockResponse({ ok: true, deleted: true });
    },
  });

  const okRes = await service.safeDelete(
    { mountId: 'default', agentId: 'hakimi' },
    { subdir: 'tmp', name: 'old.log' }
  );
  assert.equal(okRes.ok, true);
  assert.equal(calls[0].url, '/api/workspace/actions');
  assert.deepEqual(calls[0].body, {
    action: 'safeDelete',
    mountId: 'default',
    agentId: 'hakimi',
    subdir: 'tmp',
    name: 'old.log',
  });

  await assert.rejects(
    async () => service.safeDelete({ mountId: 'mount-alpha' }, { name: 'missing.txt' }),
    (err) => err.code === 'not_found'
  );
});

if (bad > 0) {
  console.error(`\nFAILED (${bad} tests failed)`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
