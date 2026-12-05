/* web/image-save.js — 「把这张图存进手机相册」的页面侧那一半
 *
 * 为什么单独一个模块（而不是塞进 lightbox 或 chat-renderer）：
 *  - lightbox 只管 DOM 与手势，chat-renderer 只管画消息，谁都不该知道 base64、
 *    文件名清洗和原生回执长什么样；把「图片地址 → dataURL → 原生桥」这条链收在这里，
 *    以后卡片长按存图、文件预览存图可以复用同一份实现，不用穿过渲染器；
 *  - 壳只接受 base64 dataURL 一种输入（见 MainActivity#handleSaveImage 的注释），
 *    所以「把图变成字节」这件事只能发生在页面侧，而且只应该有一个实现点。
 *
 * 三种图片地址各自怎么走（都是实测形状，别凭直觉改）：
 *  1. 用户自己发的图、历史回放的图在 DOM 里就是 `data:image/...;base64,...`：
 *     原样递过去，不 fetch——重新下一遍纯属浪费流量，而且在离线时必然失败；
 *  2. 助手正文 / 工作区的图是 `/gw/file/<b64url>`，与页面同源，fetch 一次按字节转 base64；
 *  3. 跨源外链图（markdown 里的外链）fetch 会被 CORS 拦下：这是预期失败，给用户一句
 *     人话，而不是静默什么都不发生。
 *
 * 依赖注入 fetch / flash / 时钟：node 里可以喂一个假 fetch 造同源响应，不需要真网络。
 */

// base64 与 mime 的规整在 attach.js 里已经有一份（上传图片时在用的就是它），
// 这里只借用那几个纯函数，不构成「功能模块互相依赖」——装配仍然只在 app.js。
import { base64Bytes, dataUrlMime, dataUrlToBase64, normalizeMime } from './attach.js';

/**
 * 一次最多送出多少字节（解码后的图片体积）。
 * 与壳里的 SAVE_IMAGE_MAX_BYTES 对齐：页面上先拦一道，省得几百 KB 的报文传到一半才被拒。
 */
export const MAX_SAVED_IMAGE_BYTES = 9 * 1024 * 1024;

/** 能存进相册的格式。与壳里的 mime 白名单、attach 的图片白名单都一致。 */
export const SAVED_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** 文件名主体的字符上限：相册里的超长名字会被系统截成一串省略号。 */
export const FILENAME_BASE_MAX = 60;

/** mime → 扩展名。相册按扩展名决定「用什么打开」，写错就打不开。 */
const EXTENSIONS = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
});

/** 「图片」这类没信息量的 alt 不能当文件名：相册里会出现一排同名文件。 */
const GENERIC_NAMES = /^(图片|图像|截图|照片|image|img|photo|screenshot|picture)$/i;

/** 失败回执统一形状：调用方只判 ok，不去猜 error 里有什么。 */
/**
 * @param {string} error
 * @returns {{ok: false, error: string}}
 */
function fail(error) {
  return { ok: false, error };
}

/** 这张图是不是相册能收的格式。 */
export function isSavedImageMime(mime) {
  return SAVED_IMAGE_MIMES.includes(normalizeMime(mime));
}

function extensionOf(mime) {
  return EXTENSIONS[normalizeMime(mime)] || 'jpg';
}

/**
 * 按文件头嗅格式。
 *
 * 为什么要嗅：/gw/file/ 那类接口在类型不确定时会回 application/octet-stream，
 * 光看响应头会把一张好图拒掉；反过来，把一份 HTML 错误页当图片存进相册更糟。
 * 只认这四种，认不出来就是空串（调用方据此拒绝）。
 *
 * @param {Uint8Array|ArrayLike<number>} bytes
 * @returns {string} 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | ''
 */
export function sniffImageMime(bytes) {
  if (!bytes || typeof bytes.length !== 'number' || bytes.length < 4) return '';
  const b = bytes;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length >= 12
    && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return '';
}

/**
 * 字节 → base64。
 *
 * 不用 FileReader：它是回调式 API，在假 DOM 里没有，测试会退化成「只能测失败路径」。
 * 分块是为了不把几 MB 的数组一次性摊进 apply 的参数里（那会直接爆栈）。
 * 块长取 3 的整数倍，分块编码后可以直接拼接——只有最后一块会带 '=' 填充。
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  const encode = globalThis.btoa;
  if (typeof encode !== 'function') throw new TypeError('当前环境没有 btoa');
  const data = bytes || new Uint8Array(0);
  const CHUNK = 3 * 1024;
  let out = '';
  for (let i = 0; i < data.length; i += CHUNK) {
    out += encode(String.fromCharCode.apply(null, data.subarray(i, i + CHUNK)));
  }
  return out;
}

/**
 * 清洗文件名主体：只留一段安全的名字，扩展名由真实 mime 决定。
 *
 * 为什么这么严：这个名字会被壳直接写进 MediaStore 的 DISPLAY_NAME。
 * 带 `../` 的名字在某些 ROM 上会拼出主目录以外的路径；制表符与控制字符在相册里
 * 显示成方块；前导点会变成「隐藏文件」，用户以为没存上。
 *
 * @param {string} raw 页面上给的名字（多半是原图的 alt）
 * @returns {string} 清洗后的主体，可能为空串
 */
function sanitizeBase(raw) {
  const text = typeof raw === 'string' ? raw : '';
  if (!text) return '';
  // 先按路径分隔符取最后一段：`a/b/c.jpg` 与 `..\\..\\x` 都只留最后那一截
  const slash = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
  let base = slash >= 0 ? text.slice(slash + 1) : text;
  base = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .trim();
  // 用户/alt 里可能自带扩展名：一律去掉，最后按真实 mime 补，
  // 否则一张 PNG 会被存成 xxx.jpg，相册点开会失败
  base = base.replace(/\.(png|jpe?g|gif|webp)$/i, '').trim();
  return base.slice(0, FILENAME_BASE_MAX).trim();
}

/** `hana-20261112-181205`：没有可用名字时的兜底，按时间排开、不会互相覆盖。 */
function stampName(at) {
  const d = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `hana-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
    + `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * 生成落进相册的文件名（带扩展名）。
 *
 * @param {{name?: string, mime?: string, at?: Date}} [options]
 * @returns {string}
 */
export function imageFilename({ name = '', mime = 'image/jpeg', at = new Date() } = {}) {
  const cleaned = sanitizeBase(name);
  const base = cleaned && !GENERIC_NAMES.test(cleaned) ? cleaned : stampName(at);
  return `${base}.${extensionOf(mime)}`;
}

/** 只做清洗、不换名字：给测试直接核对「脏名字进来、安全名字出去」。 */
export function sanitizeImageFilename(raw, mime = 'image/jpeg') {
  const cleaned = sanitizeBase(raw);
  return `${cleaned || 'hana-image'}.${extensionOf(mime)}`;
}

/** 把 Response 读成字节。真实 Response 两种方法都有，假的一边就够。 */
async function readBytes(res) {
  if (typeof res.arrayBuffer === 'function') {
    return new Uint8Array(await res.arrayBuffer());
  }
  if (typeof res.blob === 'function') {
    const blob = await res.blob();
    return new Uint8Array(await blob.arrayBuffer());
  }
  throw new TypeError('响应既没有 arrayBuffer 也没有 blob');
}

/**
 * 图片地址 → 壳能收的 dataURL。
 *
 * @param {string} src 图片地址（data: 或 http(s)/同源路径）
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] fetch 实现（测试注入假实现）
 * @param {number} [options.maxBytes] 字节上限
 * @returns {Promise<{ok: true, dataUrl: string, mime: string}|{ok: false, error: string}>}
 */
export async function imageSourceToDataUrl(src, {
  fetchImpl = globalThis.fetch,
  maxBytes = MAX_SAVED_IMAGE_BYTES,
} = {}) {
  const url = typeof src === 'string' ? src : '';
  if (!url) return fail('这张图没有地址，存不了');

  if (url.slice(0, 5).toLowerCase() === 'data:') {
    const mime = normalizeMime(dataUrlMime(url));
    if (!url.includes(';base64,') || !isSavedImageMime(mime)) return fail('这种格式的图存不进相册');
    // 只看体积，不解码：几 MB 的 base64 在手机上解码一次要几十毫秒，而壳那边还要再解一次
    if (base64Bytes(dataUrlToBase64(url)) > maxBytes) return fail('图片太大，存不进相册');
    return { ok: true, dataUrl: url, mime };
  }

  if (typeof fetchImpl !== 'function') return fail('这个环境读不到图片');
  let res;
  try {
    // credentials: same-origin —— /gw/file/ 要带着登录 cookie 才给读
    res = await fetchImpl(url, { credentials: 'same-origin' });
  } catch {
    return fail('图片读不下来');
  }
  if (!res || res.ok === false) return fail('图片读不下来');

  const declared = normalizeMime(String(res.headers?.get?.('content-type') || '').split(';')[0]);
  let bytes;
  try {
    bytes = await readBytes(res);
  } catch {
    return fail('图片读不下来');
  }
  if (!bytes.length) return fail('这张图是空的');
  if (bytes.length > maxBytes) return fail('图片太大，存不进相册');

  // 声明可信就用声明的，不可信（octet-stream / 缺头）按文件头嗅一遍
  const mime = isSavedImageMime(declared) ? declared : sniffImageMime(bytes);
  if (!mime) return fail('这个地址返回的不是图片');

  return { ok: true, dataUrl: `data:${mime};base64,${bytesToBase64(bytes)}`, mime };
}

/** 原生侧失败码 → 用户看得懂的一句话。没登记过的码用通用文案。 */
const ERROR_HINTS = Object.freeze({
  unsupported: '这个 App 版本还不支持存图',
  timeout: '手机没有响应，稍后再试',
  'too-large': '图片太大，存不进相册',
  mime: '这种格式的图存不进相册',
  decode: '这张图解不开，存不了',
  permission: '系统不允许写入相册',
});

/** 壳可能直接回一句现成的人话（如「需要 Android 10 及以上」）：带汉字的就当提示原文用。 */
function hintFor(code) {
  if (ERROR_HINTS[code]) return ERROR_HINTS[code];
  if (/[\u4e00-\u9fff]/.test(code)) return code;
  return '存进相册失败';
}

/**
 * 造一个「存进相册」的执行器。
 *
 * 分工：lightbox 只负责按钮的样子与「保存中…」状态，本模块负责把地址变成 dataURL、
 * 调桥、并按结果给一条提示。提示走注入的 flash（app.js 里那条统一的 toast），
 * 这里不直接碰 DOM。
 *
 * @param {object} [options]
 * @param {{saveImage?: (dataUrl: string, filename: string) => Promise<{ok: boolean, uri?: string, error?: string}>}|null} [options.bridge]
 *   native-bridge 实例（桌面浏览器里也是实例，只是没有壳）
 * @param {((text: string, opts?: object) => void)|null} [options.flash] 轻提示
 * @param {Function} [options.fetchImpl] fetch 实现
 * @param {() => Date} [options.now] 时间源（文件名兜底用）
 * @param {number} [options.maxBytes] 字节上限
 * @returns {{save: (item: {src?: string, alt?: string}|string) => Promise<{ok: boolean, uri?: string, filename?: string, error?: string}>}}
 */
export function createImageSaver({
  bridge = null,
  flash = null,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  maxBytes = MAX_SAVED_IMAGE_BYTES,
} = {}) {
  function hint(text, level) {
    if (typeof flash === 'function' && text) flash(text, { level });
  }

  async function save(item) {
    const src = typeof item === 'string' ? item : item?.src;
    const name = typeof item === 'string' ? '' : item?.alt;

    const source = await imageSourceToDataUrl(src, { fetchImpl, maxBytes });
    // 用 'error' in source 而不是 source.ok：jsconfig 里 strictNullChecks 是关的，
    // 布尔字面量判别式在那组开关下不参与收窄（tsc 会报「error 不在成功那支上」）
    if ('error' in source) {
      hint(source.error, 'error');
      return source;
    }

    // 桥在页面里恒存在，但只有握手成功（真机）时才能用；桌面浏览器点这个按钮要有一句人话
    const send = bridge && typeof bridge.saveImage === 'function' ? bridge.saveImage : null;
    if (!send) {
      hint('只有在 Hana App 里才能存进相册', 'error');
      return fail('unsupported');
    }

    const filename = imageFilename({ name, mime: source.mime, at: now() });
    const result = await send.call(bridge, source.dataUrl, filename);
    if (result && result.ok) {
      hint('已存进相册', 'info');
      return { ok: true, uri: typeof result.uri === 'string' ? result.uri : '', filename };
    }

    const code = result && typeof result.error === 'string' && result.error ? result.error : 'failed';
    hint(hintFor(code), 'error');
    return { ok: false, error: code };
  }

  return { save };
}
