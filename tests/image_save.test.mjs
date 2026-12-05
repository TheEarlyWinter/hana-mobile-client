/* tests/image_save.test.mjs — 「存进相册」的页面侧一半（web/image-save.js）
 *
 * 跑法：node tests/image_save.test.mjs
 *
 * 这里锁的是三件事：
 *  1. dataURL 生成路径：同源响应（/gw/file/ 那种）经注入的 fetch 变成 base64 dataURL，
 *     mime 按响应头/文件头判定；用户自己发的图（本来就是 data:）原样返回，不 fetch；
 *  2. 失败回退：fetch 被拦、响应不是图片、字节超限、格式不收——都返回 {ok:false} 并给 flash
 *     一句话，绝不抛错（按钮那边只判 ok）；
 *  3. 文件名清洗：路径分隔符、控制字符、前导点、超长、扩展名按真实 mime 补齐。
 *
 * 全部离线：没有真 fetch，也没有 DOM。fetch 用注入的桩，字节用 Buffer 造。
 */

import assert from 'node:assert/strict';
import {
  MAX_SAVED_IMAGE_BYTES,
  bytesToBase64,
  createImageSaver,
  imageFilename,
  imageSourceToDataUrl,
  sanitizeImageFilename,
  sniffImageMime,
} from '../web/image-save.js';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${String(err && err.stack ? err.stack : err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

/* ---------------------------- 夹具 ---------------------------- */

/** 一张合法的 PNG（只有文件头，足够嗅探；内容本身不会被解析）。 */
function pngBytes(extra = 0) {
  const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const out = new Uint8Array(head.length + extra);
  out.set(head, 0);
  for (let i = 0; i < extra; i += 1) out[head.length + i] = i % 251;
  return out;
}

/** 一张 JPEG：FF D8 FF + 填充。 */
function jpegBytes(extra = 4) {
  const out = new Uint8Array(3 + extra);
  out.set([0xff, 0xd8, 0xff], 0);
  return out;
}

/**
 * 假响应。真实 Response 也是这两个成员（headers.get / arrayBuffer），
 * 这里手写是为了让「本模块到底依赖响应上的什么」写在测试里。
 */
function stubResponse({ bytes = pngBytes(), mime = 'image/png', ok = true } = {}) {
  return {
    ok,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? mime : null) },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

/** 记录调用的 fetch 桩：默认回一张 PNG。 */
function stubFetch(handler = () => stubResponse()) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  fn.calls = calls;
  return fn;
}

/** flash 记录器：只要 (text, opts) 两样，和 app.js 里那条 toast 的签名一致。 */
function flashLog() {
  const entries = [];
  const fn = (text, opts) => entries.push({ text, opts });
  fn.entries = entries;
  return fn;
}

/** 桥桩：只实现 saveImage，返回什么由用例决定。 */
function bridgeStub(result = { ok: true, uri: 'content://media/external/images/media/42' }) {
  const calls = [];
  return {
    calls,
    async saveImage(dataUrl, filename) {
      calls.push({ dataUrl, filename });
      return typeof result === 'function' ? result(dataUrl, filename) : result;
    },
  };
}

const PNG_MAGIC_B64 = 'iVBORw0KGgo=';

/* ---------------------------- 1. 字节 / 嗅探 ---------------------------- */

await t('bytesToBase64 与 Buffer 的编码逐字节一致（含非 3 倍数长度）', () => {
  for (const len of [0, 1, 2, 3, 4, 7, 1024, 3 * 1024 + 1, 40000]) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) bytes[i] = (i * 37) % 256;
    assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString('base64'), `长度 ${len} 的编码不一致`);
  }
});

await t('sniffImageMime 只认 png/jpeg/gif/webp，其余给空串', () => {
  assert.equal(sniffImageMime(pngBytes()), 'image/png');
  assert.equal(sniffImageMime(jpegBytes()), 'image/jpeg');
  assert.equal(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), 'image/gif');
  const webp = new Uint8Array(12);
  webp.set([0x52, 0x49, 0x46, 0x46], 0);
  webp.set([0x57, 0x45, 0x42, 0x50], 8);
  assert.equal(sniffImageMime(webp), 'image/webp');
  assert.equal(sniffImageMime(new Uint8Array([0x3c, 0x21, 0x64, 0x6f])), '', 'HTML 不该被当成图片');
  assert.equal(sniffImageMime(new Uint8Array(0)), '');
  assert.equal(sniffImageMime(null), '');
});

/* ---------------------------- 2. dataURL 生成 ---------------------------- */

await t('同源响应 → dataURL：mime 取响应头，base64 与原始字节一致', async () => {
  const bytes = jpegBytes(16);
  const fetchImpl = stubFetch(() => stubResponse({ bytes, mime: 'image/jpeg' }));
  const out = await imageSourceToDataUrl('/gw/file/abc123', { fetchImpl });

  assert.equal(out.ok, true, `应成功，实际 ${JSON.stringify(out)}`);
  assert.equal(out.mime, 'image/jpeg');
  assert.equal(out.dataUrl, `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}`);
  assert.equal(fetchImpl.calls.length, 1, '同源图应当 fetch 一次');
  assert.equal(fetchImpl.calls[0].url, '/gw/file/abc123');
  assert.equal(fetchImpl.calls[0].init.credentials, 'same-origin', '/gw/file/ 要带登录态');
});

await t('响应头是 octet-stream 时按文件头嗅：PNG 仍然能存', async () => {
  const bytes = pngBytes(8);
  const fetchImpl = stubFetch(() => stubResponse({ bytes, mime: 'application/octet-stream' }));
  const out = await imageSourceToDataUrl('/gw/file/octet', { fetchImpl });

  assert.equal(out.ok, true);
  assert.equal(out.mime, 'image/png');
  assert.equal(out.dataUrl, `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`);
});

await t('data: 图片原样返回，不发请求（用户自己发的图不重新下一遍）', async () => {
  const fetchImpl = stubFetch();
  const dataUrl = `data:image/png;base64,${PNG_MAGIC_B64}`;
  const out = await imageSourceToDataUrl(dataUrl, { fetchImpl });

  assert.deepEqual(out, { ok: true, dataUrl, mime: 'image/png' });
  assert.equal(fetchImpl.calls.length, 0, 'dataURL 不该触发 fetch');
});

/* ---------------------------- 3. 失败回退 ---------------------------- */

await t('fetch 抛错（CORS / 断网）→ ok:false，不抛异常', async () => {
  const fetchImpl = stubFetch(() => {
    throw new TypeError('Failed to fetch');
  });
  const out = await imageSourceToDataUrl('https://cdn.example/x.png', { fetchImpl });
  assert.deepEqual(out, { ok: false, error: '图片读不下来' });
});

await t('响应不是 2xx → ok:false', async () => {
  const fetchImpl = stubFetch(() => stubResponse({ ok: false }));
  const out = await imageSourceToDataUrl('/api/missing', { fetchImpl });
  assert.equal(out.ok, false);
});

await t('响应是 HTML 错误页（不是图片）→ 明确拒绝，不把错误页存进相册', async () => {
  const html = new TextEncoder().encode('<!doctype html><h1>502</h1>');
  const fetchImpl = stubFetch(() => stubResponse({ bytes: html, mime: 'text/html' }));
  const out = await imageSourceToDataUrl('/gw/file/broken', { fetchImpl });
  assert.deepEqual(out, { ok: false, error: '这个地址返回的不是图片' });
});

await t('字节超限 → 拒绝（上限可注入，不必真造 9MB）', async () => {
  const bytes = pngBytes(64);
  const fetchImpl = stubFetch(() => stubResponse({ bytes }));
  const out = await imageSourceToDataUrl('/gw/file/big', { fetchImpl, maxBytes: 8 });
  assert.deepEqual(out, { ok: false, error: '图片太大，存不进相册' });
});

await t('不支持的 data: 格式（svg / 非 base64）→ 拒绝', async () => {
  const svg = await imageSourceToDataUrl('data:image/svg+xml;base64,PHN2Zy8+');
  assert.equal(svg.ok, false);
  const plain = await imageSourceToDataUrl('data:image/png,notbase64');
  assert.equal(plain.ok, false);
  const empty = await imageSourceToDataUrl('');
  assert.equal(empty.ok, false);
});

await t('默认上限是 9MB，且与壳里的字节上限同一个数', () => {
  assert.equal(MAX_SAVED_IMAGE_BYTES, 9 * 1024 * 1024);
});

/* ---------------------------- 4. 文件名 ---------------------------- */

await t('文件名清洗：路径分隔符、控制字符、非法字符、前导点全部去掉', () => {
  assert.equal(sanitizeImageFilename('../../etc/passwd.png', 'image/png'), 'passwd.png');
  assert.equal(sanitizeImageFilename('C:\\Users\\a\\照片.JPG'), '照片.jpg');
  assert.equal(sanitizeImageFilename('a\u0000b\u001fc.png', 'image/png'), 'abc.png');
  assert.equal(sanitizeImageFilename('   .hidden.gif  ', 'image/gif'), 'hidden.gif');
  assert.equal(sanitizeImageFilename('x<y>z|?*.webp', 'image/webp'), 'xyz.webp');
  assert.equal(sanitizeImageFilename('', 'image/png'), 'hana-image.png', '空名要有兜底');
});

await t('文件名按真实 mime 补扩展名（页面来的名字可能带错的）', () => {
  // 名字说 .jpg，但字节是 PNG：扩展名跟 mime 走，否则相册点开就是坏的
  assert.equal(sanitizeImageFilename('shot.jpg', 'image/png'), 'shot.png');
  assert.equal(sanitizeImageFilename('shot.jpeg', 'image/jpeg'), 'shot.jpg');
  const long = sanitizeImageFilename('长'.repeat(200), 'image/png');
  assert.equal(long, `${'长'.repeat(60)}.png`, '主体最多 60 个字符');
});

await t('imageFilename：没信息量的 alt 换成时间戳，免得相册里一排同名', () => {
  const at = new Date(2026, 10, 12, 18, 5, 6);
  assert.equal(imageFilename({ name: '图片', mime: 'image/png', at }), 'hana-20261112-180506.png');
  assert.equal(imageFilename({ name: '截图', mime: 'image/jpeg', at }), 'hana-20261112-180506.jpg');
  assert.equal(imageFilename({ name: '', mime: 'image/webp', at }), 'hana-20261112-180506.webp');
  assert.equal(imageFilename({ name: '日落', mime: 'image/jpeg', at }), '日落.jpg');
});

/* ---------------------------- 5. 存图执行器 ---------------------------- */

await t('成功：dataURL 与文件名交给桥，flash 给一条 info', async () => {
  const bridge = bridgeStub();
  const flash = flashLog();
  const saver = createImageSaver({
    bridge,
    flash,
    now: () => new Date(2026, 10, 12, 9, 8, 7),
  });

  const result = await saver.save({ src: `data:image/png;base64,${PNG_MAGIC_B64}`, alt: '结果图' });

  assert.equal(result.ok, true);
  assert.equal(result.filename, '结果图.png');
  assert.equal(bridge.calls.length, 1);
  assert.equal(bridge.calls[0].filename, '结果图.png');
  assert.match(bridge.calls[0].dataUrl, /^data:image\/png;base64,/);
  assert.equal(flash.entries.length, 1);
  assert.equal(flash.entries[0].text, '已存进相册');
  assert.equal(flash.entries[0].opts.level, 'info', '成功提示要自消，不能常驻');
});

await t('同源图经 fetch 转 dataURL 后交给桥', async () => {
  const bytes = pngBytes(12);
  const fetchImpl = stubFetch(() => stubResponse({ bytes, mime: 'image/png' }));
  const bridge = bridgeStub();
  const saver = createImageSaver({ bridge, flash: flashLog(), fetchImpl, now: () => new Date(2026, 10, 12, 9, 8, 7) });

  const result = await saver.save({ src: '/gw/file/xyz', alt: '工作区图' });
  assert.equal(result.ok, true);
  assert.equal(bridge.calls[0].dataUrl, `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`);
  assert.equal(bridge.calls[0].filename, '工作区图.png');
});

await t('壳回 error：已登记的码翻成人话，没登记的给通用文案（flash 是 error 档）', async () => {
  const cases = [
    [{ ok: false, error: 'permission' }, '系统不允许写入相册'],
    [{ ok: false, error: 'too-large' }, '图片太大，存不进相册'],
    [{ ok: false, error: 'timeout' }, '手机没有响应，稍后再试'],
    [{ ok: false, error: 'weird' }, '存进相册失败'],
  ];
  for (const [reply, expected] of cases) {
    const flash = flashLog();
    const saver = createImageSaver({ bridge: bridgeStub(reply), flash });
    const result = await saver.save({ src: `data:image/png;base64,${PNG_MAGIC_B64}` });
    assert.equal(result.ok, false, `${reply.error} 应当是失败`);
    assert.equal(flash.entries[0].text, expected, `${reply.error} 的提示文案`);
    assert.equal(flash.entries[0].opts.level, 'error');
  }
});

await t('壳直接回一句人话时原样展示（如低版本回的「需要 Android 10 及以上」）', async () => {
  const flash = flashLog();
  const saver = createImageSaver({ bridge: bridgeStub({ ok: false, error: '需要 Android 10 及以上' }), flash });
  const result = await saver.save({ src: `data:image/png;base64,${PNG_MAGIC_B64}` });
  assert.equal(result.ok, false);
  assert.equal(result.error, '需要 Android 10 及以上', '错误码本身就是给人看的那句话');
  assert.equal(flash.entries[0].text, '需要 Android 10 及以上', '不该降级成「存进相册失败」');
  assert.equal(flash.entries[0].opts.level, 'error');
});

await t('没有桥（桌面浏览器）：一句人话，不抛错、不发报文', async () => {
  const flash = flashLog();
  const saver = createImageSaver({ bridge: null, flash });
  const result = await saver.save({ src: `data:image/png;base64,${PNG_MAGIC_B64}` });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'unsupported');
  assert.equal(flash.entries[0].text, '只有在 Hana App 里才能存进相册');
});

await t('图读不下来时不碰桥：桥不该收到一条空图片', async () => {
  const bridge = bridgeStub();
  const flash = flashLog();
  const fetchImpl = stubFetch(() => stubResponse({ ok: false }));
  const saver = createImageSaver({ bridge, flash, fetchImpl });
  const result = await saver.save({ src: '/gw/file/gone' });
  assert.equal(result.ok, false);
  assert.equal(bridge.calls.length, 0);
  assert.equal(flash.entries.length, 1);
});

if (bad === 0) console.log('\nALL PASS');
else console.log(`\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
