/* web/casual-attach.js — 闲聊附件：类型判定 + 上传（纯模块，零 DOM）
 *
 * 为什么单独一层：附件的坑全在契约上（服务端 415、体积上限、附件数上限、
 * 会话复用、换助手串号），跟界面没关系。这里只做纯逻辑，Node 下可直测。
 *
 * 三步链路：POST /api/casual/{agentId}/attachment-session 拿会话
 *        → POST /api/session-files/upload?sessionId&name&type&size 传二进制
 *        → 调用方把 { fileId, mime, name } 塞进 messages 的 attachments
 */

/** 服务端单条消息最多 9 个附件（对齐 a6t = 9）。 */
export const MAX_CASUAL_ATTACHMENTS = 9;

/** 服务端单文件 50 MiB（对齐 _6）。 */
export const MAX_CASUAL_FILE_BYTES = 50 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* 类型判定                                                            */
/* ------------------------------------------------------------------ */

/** 扩展名 → MIME。只收服务端白名单里的，剩下的统一 octet-stream。 */
const EXT_MIME = new Map(Object.entries({
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  js: 'text/plain',
  mjs: 'text/plain',
  cjs: 'text/plain',
  ts: 'text/plain',
  tsx: 'text/plain',
  jsx: 'text/plain',
  py: 'text/plain',
  java: 'text/plain',
  c: 'text/plain',
  h: 'text/plain',
  cpp: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  css: 'text/plain',
  html: 'text/plain',
  htm: 'text/plain',
  yaml: 'text/plain',
  yml: 'text/plain',
  toml: 'text/plain',
  ini: 'text/plain',
  sh: 'text/plain',
  bash: 'text/plain',
  ps1: 'text/plain',
  sql: 'text/plain',
  json: 'application/json',
  csv: 'text/csv',
  xml: 'application/xml',
  rtf: 'application/rtf',
  pdf: 'application/pdf',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  webm: 'video/webm',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
}));

/**
 * 服务端 1.6.25-beta /api/session-files/upload 精确白名单（l5r / dbs / uEs / E_o）。
 * 凡服务端不认的类型（如 gzip / tar / bmp / svg / heic / avif / aac）绝不透传，
 * 统一退回 application/octet-stream 避开 415。
 */
const PASS_THROUGH = [
  /^image\/(png|jpeg|gif|webp)$/,
  /^audio\/(mpeg|mp3|wav|x-wav|mp4|ogg|flac|webm)$/,
  /^video\/(mp4|webm|quicktime)$/,
  /^text\/(plain|markdown|csv|xml)$/,
  /^application\/(json|pdf|zip|x-zip-compressed|xml|rtf|msword)$/,
  /^application\/vnd\.ms-(excel|powerpoint)$/,
  /^application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)$/,
];

/** 浏览器常给「其实是文本」的假 MIME：这类必须重判，不能直接透传。 */
const NEVER_TRUST = new Set([
  'application/octet-stream',
  'application/x-msdownload',
  'video/mp2t',
  'application/zip',
]);

/** 取小写扩展名（不含点）；没有扩展名返回空串。 */
function extOf(fileName) {
  const name = typeof fileName === 'string' ? fileName.trim() : '';
  if (!name) return '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

/**
 * 定一个服务端一定收的 MIME。
 *
 * 顺序很讲究：先看扩展名表，因为浏览器对 .md/.ts 这类给的类型往往是错的；
 * 扩展名不认得时才考虑浏览器报的值，最后兜底 octet-stream（服务端收这个，不会 415）。
 *
 * @param {string} fileName
 * @param {string} [rawMime]
 * @returns {string}
 */
export function resolveCasualUploadMime(fileName, rawMime) {
  const ext = extOf(fileName);
  const byExt = ext ? EXT_MIME.get(ext) : '';
  const raw = typeof rawMime === 'string' ? rawMime.trim().toLowerCase() : '';

  if (byExt) {
    // 例外：图片/音视频的原始类型若更精确（如 image/heic），保留原值。
    if (raw && PASS_THROUGH.some((re) => re.test(raw))) {
      const extFamily = byExt.split('/')[0];
      const rawFamily = raw.split('/')[0];
      if (rawFamily === extFamily) return raw;
    }
    return byExt;
  }

  if (raw && !NEVER_TRUST.has(raw) && PASS_THROUGH.some((re) => re.test(raw))) return raw;
  return 'application/octet-stream';
}

/* ------------------------------------------------------------------ */
/* 上传                                                                */
/* ------------------------------------------------------------------ */

/** 统一的失败对象：调用方只关心 message 能不能直接给人看。 */
function fail(message) {
  const err = new Error(message);
  err.name = 'CasualAttachError';
  return err;
}

function abortedError() {
  const err = new Error('上传已取消');
  err.name = 'AbortError';
  return err;
}

/**
 * 默认传输：浏览器用 XHR（才有真实上传进度），其余环境退回 fetch。
 * @param {{url: string, body: any, mime: string, onProgress?: (f: number) => void, signal?: AbortSignal}} req
 */
async function defaultTransport({ url, body, mime, onProgress, signal }) {
  const XHR = globalThis.XMLHttpRequest;
  if (typeof XHR === 'function') {
    return new Promise((resolve, reject) => {
      const xhr = new XHR();
      xhr.open('POST', url, true);
      xhr.setRequestHeader('Content-Type', mime);
      if (typeof xhr.upload?.addEventListener === 'function' && onProgress) {
        xhr.upload.addEventListener('progress', (evt) => {
          if (evt && evt.lengthComputable && evt.total > 0) onProgress(evt.loaded / evt.total);
        });
      }
      xhr.onload = () => {
        const ok = xhr.status >= 200 && xhr.status < 300;
        let parsed = {};
        try {
          parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
        } catch {
          parsed = {};
        }
        resolve({ ok, status: xhr.status, json: async () => parsed });
      };
      xhr.onerror = () => reject(fail('上传失败：网络不可用'));
      xhr.onabort = () => reject(abortedError());
      if (signal) {
        if (signal.aborted) { reject(abortedError()); return; }
        const onAbort = () => xhr.abort();
        signal.addEventListener('abort', onAbort, { once: true });
        xhr.onloadend = () => signal.removeEventListener('abort', onAbort);
      }
      xhr.send(body);
    });
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': mime },
    body,
    signal,
  });
  return res;
}

/**
 * 传一个文件上去，返回可直接放进 messages.attachments 的归一化结果。
 *
 * @param {object} [options]
 * @param {{name?: string, size?: number, type?: string}} [options.file]
 * @param {() => Promise<{sessionId: string, sessionPath: string}>} [options.ensureSession]
 * @param {(req: object) => Promise<{ok: boolean, status: number, json: () => Promise<any>}>} [options.uploadTransport]
 * @param {(fraction: number) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{fileId: string, mime: string, name: string, size: number, url: string, previewUrl: string, kind: 'image'|'file'}>}
 */
export async function uploadCasualFile({
  file,
  ensureSession,
  uploadTransport = defaultTransport,
  onProgress,
  signal,
} = {}) {
  if (!file) throw fail('没有拿到文件');
  if (signal?.aborted) throw abortedError();

  const size = Number(file.size);
  if (!Number.isFinite(size) || size <= 0) throw fail('不能发送空文件');
  if (size > MAX_CASUAL_FILE_BYTES) throw fail('单个文件不能超过 50 MB');

  const name = typeof file.name === 'string' && file.name ? file.name : '未命名文件';
  const mime = resolveCasualUploadMime(name, file.type);

  if (typeof ensureSession !== 'function') throw fail('附件会话不可用，请重试');
  const session = await ensureSession();
  const sessionId = session && typeof session.sessionId === 'string' ? session.sessionId : '';
  if (!sessionId) throw fail('附件会话创建失败，请重试');

  if (signal?.aborted) throw abortedError();

  const qs = new URLSearchParams({
    sessionId,
    name,
    type: mime,
    size: String(size),
  });
  const url = `/api/session-files/upload?${qs.toString()}`;

  const res = await uploadTransport({
    url,
    method: 'POST',
    body: file,
    mime: 'application/octet-stream',
    onProgress,
    signal,
  });

  if (!res || res.ok === false) {
    const status = res && res.status ? `（${res.status}）` : '';
    throw fail(`上传失败${status}`);
  }

  /** @type {any} */
  let payload = {};
  try {
    payload = (await res.json()) || {};
  } catch {
    payload = {};
  }

  const fileId = payload.fileId || payload.id || '';
  if (typeof fileId !== 'string' || !fileId.trim()) throw fail('上传失败：服务端没有返回文件标识');

  // 1.6.25 /api/session-files/upload 顶层 mime/mimeType 原样回显上传 query 的 type，
  // 但随后 POST /api/casual/:agentId/messages → registeredAttachment 强校验的是
  // 服务端经魔数嗅探 + JPt 实际登记的 resource.mime（如 Android PhotoPicker 将 PNG
  // 改名 .jpg、或 .tar 上传时走 octet-stream 但落盘登记为 application/x-tar）。
  const registeredMime = typeof payload.resource?.mime === 'string' && payload.resource.mime.trim()
    ? payload.resource.mime.trim()
    : '';
  const topRaw = payload.mime || payload.mimeType;
  const topMime = typeof topRaw === 'string' && topRaw.trim() ? topRaw.trim() : '';
  const finalMime = registeredMime || topMime || mime;

  return {
    fileId,
    mime: finalMime,
    name: typeof payload.name === 'string' && payload.name ? payload.name : name,
    size,
    url: typeof payload.url === 'string' ? payload.url : '',
    previewUrl: typeof payload.previewUrl === 'string' ? payload.previewUrl : '',
    kind: finalMime.startsWith('image/') ? 'image' : 'file',
  };
}

/* ------------------------------------------------------------------ */
/* 会话缓存                                                            */
/* ------------------------------------------------------------------ */

/**
 * 附件会话缓存：同一代里只问一次服务端，失败不缓存，reset 后重新问。
 *
 * 代次计数是给「换助手 / reset」用的：旧代的在途请求回来时，结果归调用方自己，
 * 但不许写进新代的缓存——否则新助手会拿着上一个助手的 sessionId 传文件。
 *
 * @param {{ensureSession?: () => Promise<{sessionId: string, sessionPath: string}>}} [options]
 */
export function createAttachmentSessionCache({ ensureSession } = {}) {
  if (typeof ensureSession !== 'function') throw new Error('createAttachmentSessionCache: 需要 ensureSession');

  let epoch = 0;
  /** @type {Promise<{sessionId: string, sessionPath: string}> | null} */
  let inflight = null;
  /** @type {{sessionId: string, sessionPath: string} | null} */
  let cached = null;

  return {
    /** @returns {Promise<{sessionId: string, sessionPath: string}>} */
    get() {
      if (cached) return Promise.resolve(cached);
      if (inflight) return inflight;

      const mine = epoch;
      const p = Promise.resolve()
        .then(() => ensureSession())
        .then((session) => {
          const id = session && typeof session.sessionId === 'string' ? session.sessionId : '';
          if (!id) throw fail('附件会话创建失败，请重试');
          // 只有本代的结果才允许落缓存；reset 过的代次一律丢弃。
          if (mine === epoch) {
            cached = session;
            inflight = null;
          }
          return session;
        })
        .catch((err) => {
          if (mine === epoch) inflight = null;
          throw err;
        });

      inflight = p;
      return p;
    },
    /** 换助手 / reset：丢掉缓存，旧请求回来也不再写回。 */
    reset() {
      epoch += 1;
      cached = null;
      inflight = null;
    },
    /** 当前代次，给外部做乐观态隔离用。 */
    epochOf() {
      return epoch;
    },
  };
}
