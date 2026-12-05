/* web/workspace-service.js
 *
 * 工作区服务层契约与通信实现。
 * 负责与后端 /api/workspace/* 交互，包含真实根发现、文件查询、基于 Range 的有界读取、
 * 保守顺序上传以及同源下载 URL 构建（downloadUrl 仍生成 /api/mobile/workspace/content
 * 以兼容已装机 Android 壳的白名单，经由网关透明改写到 /api/workspace/content）。
 *
 * 预览限制（1.6.x 实测）：服务端支持 HTTP Range 与 ETag/X-Hana-File-MtimeMs/X-Hana-File-Size；
 * 纯预览不是事务快照。
 */

/** 移动端保守上传上限：单文件 <= 10MiB */
export const MOBILE_MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
/** 移动端保守上传上限：总大小 <= 20MiB */
export const MOBILE_MAX_TOTAL_UPLOAD_BYTES = 20 * 1024 * 1024;
/** 移动端单次最多上传文件数 */
export const MOBILE_MAX_UPLOAD_FILES_COUNT = 10;

/** 安全预览单文件拉取上限：8MiB */
export const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
/** 安全预览分块拉取最大轮数：128 轮 (128 * 64KiB = 8MiB) */
export const PREVIEW_MAX_CHUNKS = 128;
/** 纯文本只读截断上限：64KiB */
export const TEXT_PREVIEW_MAX_BYTES = 64 * 1024;

/** 现有运行时会给普通 Error 附加这些字段；这里仅描述该契约。 */
/** @typedef {Error & { code?: string, status?: number, data?: unknown }} WorkspaceServiceError */
/** @typedef {{ mountId?: string, agentId?: string }} WorkspaceContext */
/** @typedef {{ workspaceId: string, mountId: string, label: string, [key: string]: unknown }} WorkspaceRoot */
/** @typedef {{ name: string, relativePath: string, parentSubdir: string, isDir: boolean, size: number, mtime: string | number, [key: string]: unknown }} WorkspaceSearchResult */
/** @typedef {{ subdir?: string, name?: unknown, offset?: number, maxLength?: number }} PreviewChunkOptions */
/** @typedef {{ subdir?: string, name?: unknown, maxBytes?: number }} TextPreviewOptions */
/** @typedef {{ subdir?: string, name?: unknown, maxBytes?: number, maxChunks?: number }} FullBytesOptions */
/** @typedef {{ name?: unknown, contentBase64?: unknown }} UploadFileDraft */
/** @typedef {{ subdir?: string, files?: UploadFileDraft[] }} UploadOptions */
/** @typedef {{ subdir?: string, name?: unknown }} MkdirOptions */
/** @typedef {{ subdir?: string, name?: unknown, content?: unknown, expectedVersion?: unknown }} WriteTextOptions */
/** @typedef {{ subdir?: string, oldName?: unknown, newName?: unknown }} RenameOptions */
/** @typedef {{ subdir?: string, name?: unknown, destSubdir?: string }} MoveOptions */
/** @typedef {{ subdir?: string, name?: unknown }} SafeDeleteOptions */
/** @typedef {{ subdir?: string, name?: unknown }} DownloadOptions */
/** @typedef {{ fetchImpl?: typeof fetch, timeoutMs?: number }} WorkspaceServiceOptions */

/**
 * 校验并清洗文件名。
 * 拒绝空、点、双点、路径分隔符、控制字符；保留原合法文件名，不进行二次 URL decode。
 */
/** @param {unknown} name @returns {string} */
export function validateFileName(name) {
  if (typeof name !== 'string') {
    /** @type {WorkspaceServiceError} */
    const err = new Error('invalid_file_name: file name must be a string');
    err.code = 'invalid_file_name';
    throw err;
  }
  const s = name;
  if (!s || s === '.' || s === '..') {
    /** @type {WorkspaceServiceError} */
    const err = new Error('invalid_file_name: file name cannot be empty, "." or ".."');
    err.code = 'invalid_file_name';
    throw err;
  }
  // 首尾空白会改变磁盘上的真实文件名（Windows 会静默 trim），这里整体拒绝，绝不 trim 后上传
  if (s.trim() !== s) {
    /** @type {WorkspaceServiceError} */
    const err = new Error('invalid_file_name: file name cannot have leading or trailing whitespace');
    err.code = 'invalid_file_name';
    throw err;
  }
  if (s.includes('/') || s.includes('\\')) {
    /** @type {WorkspaceServiceError} */
    const err = new Error('invalid_file_name: file name cannot contain path separators');
    err.code = 'invalid_file_name';
    throw err;
  }
  // 拦截 ASCII 控制字符 (0-31 及 127)
  if (/[\x00-\x1F\x7F]/.test(s)) {
    /** @type {WorkspaceServiceError} */
    const err = new Error('invalid_file_name: file name cannot contain control characters');
    err.code = 'invalid_file_name';
    throw err;
  }
  return s;
}

/**
 * 规范化并清洗子目录路径。
 * 严格拒绝绝对路径（以斜杠开头）、驱动器盘符（如 C:）及 UNC 路径（如 \\server）；
 * 统一替换反斜杠为斜杠，过滤前后空白与斜杠；严格拦截包含 ".." 的路径逃逸。
 */
/** @param {unknown} p @returns {string} */
export function normalizeSubdir(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const raw = p.trim();

  // 严格拦截 UNC 路径 (e.g. \\server\share 或 //server/share)
  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    /** @type {WorkspaceServiceError} */
    const err = new Error('unc_path_rejected: UNC paths are not allowed in subdir');
    err.code = 'unc_path_rejected';
    throw err;
  }

  // 严格拦截以斜杠或反斜杠开头的绝对路径（不得静默转成相对路径）
  if (raw.startsWith('/') || raw.startsWith('\\')) {
    /** @type {WorkspaceServiceError} */
    const err = new Error('absolute_path_rejected: absolute paths are not allowed in subdir');
    err.code = 'absolute_path_rejected';
    throw err;
  }

  // 严格拦截 Windows 驱动器盘符 (e.g. C:, D:)
  if (/^[a-zA-Z]:/.test(raw)) {
    /** @type {WorkspaceServiceError} */
    const err = new Error('drive_path_rejected: drive letters are not allowed in subdir');
    err.code = 'drive_path_rejected';
    throw err;
  }

  const normalized = raw.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  for (const part of parts) {
    if (part === '..') {
      /** @type {WorkspaceServiceError} */
      const err = new Error('path_traversal: path cannot contain ".."');
      err.code = 'path_traversal';
      throw err;
    }
  }
  return parts.join('/');
}

/**
 * 根据文件头部的 Magic Bytes 嗅探光栅图片 MIME。
 * 仅允许已验证的安全光栅图片格式，防止利用扩展名欺骗。
 */
export function detectRasterImageMime(bytes) {
  if (!bytes || bytes.length < 4) return null;
  // PNG: 89 50 4E 47
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    return 'image/jpeg';
  }
  // GIF: 47 49 46 38
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  // WEBP: 52 49 46 46 (RIFF) ... 57 45 42 50 (WEBP)
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  // BMP: 42 4D
  if (bytes[0] === 0x42 && bytes[1] === 0x4D) {
    return 'image/bmp';
  }
  // AVIF: ftypavif / ftypavis
  if (bytes.length >= 12) {
    const box = String.fromCharCode(...bytes.slice(4, 12));
    if (box.includes('ftyp') && (box.includes('avif') || box.includes('avis'))) {
      return 'image/avif';
    }
  }
  return null;
}

/**
 * 判定文件是否属于支持纯文本安全预览的格式。
 * 包含代码、文档、配置及标量数据文件。
 */
export function isTextPreviewable(name) {
  if (typeof name !== 'string') return false;
  const lower = name.toLowerCase();
  const textExts = [
    '.txt', '.md', '.markdown', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
    '.css', '.scss', '.less', '.html', '.htm', '.svg', '.xml', '.yaml', '.yml',
    '.log', '.sh', '.ps1', '.py', '.rb', '.rs', '.go', '.java', '.c', '.cpp', '.h',
    '.hpp', '.sql', '.toml', '.ini', '.env', '.gitignore'
  ];
  return textExts.some(ext => lower.endsWith(ext));
}

/**
 * 严格标准 Base64 解码。
 * 宽容解码器会静默跳过非法字符并接受错误填充，所以必须先做字符/长度检查，
 * 再用重新编码比对，确认是规范编码。
 */
/** @param {unknown} b64 @returns {Uint8Array} */
function base64ToUint8Array(b64) {
  if (b64 == null) b64 = '';
  if (typeof b64 !== 'string') {
    /** @type {WorkspaceServiceError} */
    const err = new Error('invalid_base64: chunk data must be a string');
    err.code = 'invalid_base64';
    throw err;
  }
  if (b64.length === 0) return new Uint8Array(0);

  const validShape =
    b64.length % 4 === 0 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b64);
  if (!validShape) {
    /** @type {WorkspaceServiceError} */
    const err = new Error('invalid_base64: chunk data is not standard Base64');
    err.code = 'invalid_base64';
    throw err;
  }

  // 只用 atob/btoa：浏览器与 Node 16+ 都有。以前这里对 Node 另走 Buffer，因为担心 Node 没有 atob；
  // 现在两边在「形状已合法」之后行为一致（实测 'QR==' 都解成 'A'、重新编码都是 'QQ=='），
  // 而那个分支让类型检查必须认识 Node 全局（jsconfig 故意不引 @types/node），也留下两个解码器行为漂移的隐患。
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const canonical = btoa(bin);

  // 拒绝非规范填充位（如 "QR==" 解码成 A 但规范写法是 "QQ=="）
  if (canonical !== b64) {
    /** @type {WorkspaceServiceError} */
    const err = new Error('invalid_base64: chunk data is not canonical Base64');
    err.code = 'invalid_base64';
    throw err;
  }
  return bytes;
}

/** @param {string} code @param {string} message @returns {WorkspaceServiceError} */
function chunkError(code, message) {
  /** @type {WorkspaceServiceError} */
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

/** 版本值可能是字符串，也可能是对象；按稳定 JSON（对象键排序）比较内容而非引用。 */
function canonicalVersion(version) {
  if (version === undefined || version === null) return null;
  const sortValue = (value) => {
    if (Array.isArray(value)) return value.map(sortValue);
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) out[key] = sortValue(value[key]);
      return out;
    }
    return value;
  };
  try {
    return JSON.stringify(sortValue(version));
  } catch (_) {
    return String(version);
  }
}

function assertNonNegativeSafeInteger(value, code, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw chunkError(code, `${label} must be a non-negative safe integer`);
  }
}

/** @param {Headers | Record<string, any> | null | undefined} headers @param {string} name @returns {string | null} */
function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const val = headers.get(name);
    return typeof val === 'string' ? val : null;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return v;
  }
  return null;
}

/**
 * 严格解析 Content-Range 头：
 *   - `bytes <start>-<end>/<totalBytes>`
 *   - `bytes *\/<totalBytes>`（416 不可满足区间，例如 0 字节文件）
 * 非法形状返回 null。
 *
 * @param {string | null} raw
 * @returns {{ kind: 'range', start: number, end: number, totalBytes: number } | { kind: 'unsatisfiable', totalBytes: number } | null}
 */
function parseContentRangeHeader(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(trimmed);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    const totalBytes = Number(rangeMatch[3]);
    if (
      !Number.isSafeInteger(start) || start < 0 ||
      !Number.isSafeInteger(end) || end < start ||
      !Number.isSafeInteger(totalBytes) || totalBytes <= 0 ||
      end >= totalBytes
    ) {
      return null;
    }
    return { kind: 'range', start, end, totalBytes };
  }
  const unsatMatch = /^bytes\s+\*\/(\d+)$/i.exec(trimmed);
  if (unsatMatch) {
    const totalBytes = Number(unsatMatch[1]);
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) return null;
    return { kind: 'unsatisfiable', totalBytes };
  }
  return null;
}

/** 从响应头提取内容版本指纹，供多块拉取检测并发改写。 */
function extractContentVersion(headers) {
  const etag = headerValue(headers, 'etag');
  const mtimeMs = headerValue(headers, 'x-hana-file-mtimems');
  const size = headerValue(headers, 'x-hana-file-size');
  /** @type {Record<string, string>} */
  const version = {};
  if (etag && etag.trim()) version.etag = etag.trim();
  if (mtimeMs && mtimeMs.trim()) version.mtimeMs = mtimeMs.trim();
  if (size && size.trim()) version.size = size.trim();
  return Object.keys(version).length > 0 ? version : null;
}

/** @param {Uint8Array} bytes @returns {string} */
function uint8ToBase64(bytes) {
  if (!bytes || bytes.length === 0) return '';
  let bin = '';
  const step = 8192;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + step));
    bin += String.fromCharCode(...slice);
  }
  return btoa(bin);
}

/** @param {Response} res @returns {Promise<WorkspaceServiceError>} */
async function makeHttpError(res) {
  let bodyData;
  try {
    bodyData = await res.json();
  } catch (_) {
    try {
      bodyData = await res.text();
    } catch (_) {
      bodyData = '';
    }
  }
  /** @type {WorkspaceServiceError} */
  const err = new Error(
    `HTTP ${res.status} ${res.statusText}${
      bodyData ? ': ' + (typeof bodyData === 'string' ? bodyData : JSON.stringify(bodyData)) : ''
    }`
  );
  err.status = res.status;
  err.data = bodyData;
  return err;
}

function assertChunkMatchesBaseline(chunk, expectedTotal, expectedVersion) {
  if (chunk.totalBytes !== expectedTotal) {
    throw chunkError(
      'total_bytes_changed',
      `totalBytes changed from ${expectedTotal} to ${chunk.totalBytes} during chunk reading`
    );
  }
  const version = canonicalVersion(chunk.version);
  if (version !== expectedVersion) {
    throw chunkError('version_conflict', 'file content changed during chunk reading');
  }
}

/**
 * 创建工作区服务客户端实例。
 *
 * @param {WorkspaceServiceOptions} [options]
 */
export function createWorkspaceService({ fetchImpl, timeoutMs = 15000 } = {}) {
  const getFetch = () => fetchImpl || globalThis.fetch;

  /**
   * 有限超时包装：覆盖 fetch() 本身以及响应体读取（res.json() / res.arrayBuffer()），
   * 防止 mock/宿主忽略 signal 或响应头已到、正文永不解析。
   *
   * @template T
   * @param {string} url
   * @param {(signal: AbortSignal | undefined) => Promise<T>} taskFn
   * @param {AbortSignal} [externalSignal]
   * @returns {Promise<T>}
   */
  async function runWithTimeout(url, taskFn, externalSignal) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const mergedSignal = externalSignal || controller?.signal;
    let timer = null;
    const timeoutValue = Number(timeoutMs);
    const effectiveTimeout = Number.isFinite(timeoutValue) && timeoutValue > 0 ? timeoutValue : 0;

    const work = taskFn(mergedSignal);

    let timeoutPromise = null;
    if (effectiveTimeout > 0) {
      timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          /** @type {WorkspaceServiceError} */
          const timeoutErr = new Error(
            `request_timeout: request to ${url} timed out after ${effectiveTimeout}ms`
          );
          timeoutErr.name = 'AbortError';
          timeoutErr.code = 'request_timeout';
          try {
            controller?.abort(timeoutErr);
          } catch (_) {
            // abort 失败不影响下面的 reject，race 仍然有界
          }
          reject(timeoutErr);
        }, effectiveTimeout);
      });
    }

    try {
      return timeoutPromise ? await Promise.race([work, timeoutPromise]) : await work;
    } catch (err) {
      if (err?.name === 'AbortError' || err?.code === 'request_timeout') {
        /** @type {WorkspaceServiceError} */
        const timeoutErr = new Error(`request_timeout: request to ${url} timed out`);
        timeoutErr.code = 'request_timeout';
        throw timeoutErr;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** @param {string} url @param {RequestInit} [init] */
  async function request(url, init = {}) {
    const fn = getFetch();
    return runWithTimeout(
      url,
      async (signal) => {
        const res = await fn(url, { ...init, signal });
        if (!res.ok) throw await makeHttpError(res);
        return await res.json();
      },
      init.signal ?? undefined,
    );
  }

  /** @param {WorkspaceContext | null | undefined} context @returns {{ mountId: string, agentId: string }} */
  function validateContext(context) {
    const mountId = context?.mountId || 'default';
    const agentId = context?.agentId || '';
    if (mountId === 'default' && !agentId) {
      /** @type {WorkspaceServiceError} */
      const err = new Error('agent_id_required: default root requires an explicit agentId');
      err.code = 'agent_id_required';
      throw err;
    }
    return { mountId, agentId };
  }

  /**
   * 读取工作室真实工作区根列表。
   * 数据源是 GET /api/studio/workspaces（files.read），不是 bootstrap 推断。
   * 响应里的 mountId 才是工作区根身份；这里不构造任何文件系统路径。
   *
   * 返回值是一个信封，不是数组：装配层要取 `workspaces` 才能拿到具名根。
   * studioId 来自服务端 JSON，现有逻辑不校验其具体形状，因此保留为 unknown。
   * @returns {Promise<{ ok: boolean, studioId: unknown, localDeviceName: string, workspaces: WorkspaceRoot[] }>}
   */
  async function listRoots() {
    const data = await request('/api/studio/workspaces');

    if (data && (data.ok === false || (typeof data.error === 'string' && data.error))) {
      /** @type {WorkspaceServiceError} */
      const err = new Error(data.error || 'list_roots_failed');
      err.code = data.error || 'list_roots_failed';
      throw err;
    }
    if (!data || !Array.isArray(data.workspaces)) {
      /** @type {WorkspaceServiceError} */
      const err = new Error('invalid_roots_response: workspaces must be an array');
      err.code = 'invalid_roots_response';
      throw err;
    }

    /** @type {WorkspaceRoot[]} */
    const workspaces = [];
    for (const item of data.workspaces) {
      if (!item || typeof item !== 'object') continue;
      const mountId = typeof item.mountId === 'string' ? item.mountId : '';
      if (!mountId.trim()) continue; // 没有 mountId 的条目不可选，绝不猜路径
      workspaces.push({
        ...item,
        workspaceId: typeof item.workspaceId === 'string' ? item.workspaceId : '',
        mountId,
        label: typeof item.label === 'string' && item.label ? item.label : mountId,
      });
    }

    return {
      ok: true,
      studioId: data.studioId ?? null,
      localDeviceName: typeof data.localDeviceName === 'string' ? data.localDeviceName : '',
      workspaces,
    };
  }

  /**
   * 拉取指定工作区子目录的文件列表。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {string} [subdir=''] - 目标子目录
   */
  async function list(context, subdir = '') {
    const { mountId, agentId } = validateContext(context);
    const cleanSubdir = normalizeSubdir(subdir);

    const q = new URLSearchParams();
    q.set('mountId', mountId);
    if (agentId) q.set('agentId', agentId);
    if (cleanSubdir) q.set('subdir', cleanSubdir);

    const queryString = q.toString().replace(/\+/g, '%20');
    const data = await request(`/api/workspace/files?${queryString}`);

    // HTTP 200 ok: false 或包含 error 时抛出异常，绝不伪造 ok: true
    if (data && data.ok === false) {
      /** @type {WorkspaceServiceError} */
      const err = new Error(data.error || 'list_files_failed');
      err.code = data.error || 'list_files_failed';
      throw err;
    }

    return {
      ok: true,
      rootId: data.rootId || mountId,
      mountId: data.mountId || mountId,
      subdir: data.subdir || cleanSubdir,
      files: Array.isArray(data.files) ? data.files : [],
      agentId: data.agentId || agentId,
    };
  }

  /**
   * 在指定工作区内按关键字搜索文件与目录。
   * 空查询直接返回空结果，不发起网络请求。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {string} [query=''] - 搜索关键字
   * @returns {Promise<{ ok: boolean, rootId: string, mountId: string, agentId: string, query: string, results: WorkspaceSearchResult[] }>}
   */
  async function search(context, query = '') {
    const { mountId, agentId } = validateContext(context);
    const cleanQuery = typeof query === 'string' ? query.trim() : String(query ?? '').trim();

    if (!cleanQuery) {
      return {
        ok: true,
        rootId: mountId,
        mountId,
        agentId,
        query: '',
        results: [],
      };
    }

    const q = new URLSearchParams();
    q.set('mountId', mountId);
    if (agentId) q.set('agentId', agentId);
    q.set('q', cleanQuery);

    const queryString = q.toString().replace(/\+/g, '%20');
    const data = await request(`/api/workspace/search?${queryString}`);

    if (data && data.ok === false) {
      const code =
        (typeof data.error === 'string' && data.error) ||
        (typeof data.code === 'string' && data.code) ||
        'search_failed';
      /** @type {WorkspaceServiceError} */
      const err = new Error(code);
      err.code = code;
      err.data = data;
      throw err;
    }

    return {
      ok: true,
      rootId: data?.rootId || mountId,
      mountId: data?.mountId || mountId,
      agentId: data?.agentId || agentId,
      query: typeof data?.query === 'string' ? data.query : cleanQuery,
      results: Array.isArray(data?.results) ? data.results : [],
    };
  }

  /**
   * 通过 `GET /api/workspace/content` + `Range` 拉取有界字节片段。
   * 仅对返回头与实际读取字节做严格核对，绝不盲信声明长度。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {PreviewChunkOptions} [params]
   */
  async function fetchRangeChunk(context, { subdir = '', name, offset = 0, maxLength = 64 * 1024 } = {}) {
    const { mountId, agentId } = validateContext(context);
    const cleanName = validateFileName(name);
    const cleanSubdir = normalizeSubdir(subdir);
    assertNonNegativeSafeInteger(offset, 'invalid_offset', 'offset');
    assertNonNegativeSafeInteger(maxLength, 'invalid_max_length', 'maxLength');

    const q = new URLSearchParams();
    q.set('mountId', mountId);
    if (agentId) q.set('agentId', agentId);
    if (cleanSubdir) q.set('subdir', cleanSubdir);
    q.set('name', cleanName);

    const url = `/api/workspace/content?${q.toString().replace(/\+/g, '%20')}`;
    const fn = getFetch();

    return runWithTimeout(url, async (signal) => {
      if (maxLength === 0) {
        const res = await fn(url, { method: 'HEAD', signal });
        if (!res.ok) throw await makeHttpError(res);
        const rawLen = headerValue(res.headers, 'content-length');
        const totalBytes = rawLen !== null && /^\d+$/.test(rawLen.trim()) ? Number(rawLen.trim()) : NaN;
        if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
          throw chunkError('invalid_total_bytes', 'missing or invalid Content-Length on HEAD response');
        }
        return {
          ok: true,
          offset,
          length: 0,
          totalBytes,
          eof: offset >= totalBytes,
          bytes: new Uint8Array(0),
          version: extractContentVersion(res.headers),
        };
      }

      const rangeEnd = offset + maxLength - 1;
      const res = await fn(url, {
        headers: { Range: `bytes=${offset}-${rangeEnd}` },
        signal,
      });

      if (res.status === 416) {
        const parsed = parseContentRangeHeader(headerValue(res.headers, 'content-range'));
        if (parsed?.kind === 'unsatisfiable' && parsed.totalBytes === 0 && offset === 0) {
          return {
            ok: true,
            offset: 0,
            length: 0,
            totalBytes: 0,
            eof: true,
            bytes: new Uint8Array(0),
            version: extractContentVersion(res.headers),
          };
        }
        const err = chunkError('range_not_satisfiable', 'requested range is not satisfiable');
        err.status = 416;
        throw err;
      }

      if (!res.ok) throw await makeHttpError(res);

      if (res.status === 206) {
        const parsed = parseContentRangeHeader(headerValue(res.headers, 'content-range'));
        if (!parsed || parsed.kind !== 'range') {
          throw chunkError('invalid_content_range', 'missing or malformed Content-Range header');
        }
        if (parsed.start !== offset) {
          throw chunkError(
            'offset_mismatch',
            `expected chunk offset ${offset}, but received ${parsed.start}`
          );
        }
        const declaredLen = parsed.end - parsed.start + 1;
        if (declaredLen > maxLength) {
          throw chunkError(
            'length_exceeds_max',
            `chunk.length ${declaredLen} exceeds this round maxLength ${maxLength}`
          );
        }
        if (parsed.start + declaredLen > parsed.totalBytes) {
          throw chunkError('chunk_overrun', 'chunk extends beyond totalBytes');
        }

        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length !== declaredLen) {
          throw chunkError(
            'length_mismatch',
            `decoded bytes length ${bytes.length} does not match Content-Range length ${declaredLen}`
          );
        }
        const eof = parsed.start + bytes.length >= parsed.totalBytes;
        if (bytes.length === 0 && !eof) {
          throw chunkError('zero_progress', 'received 0 bytes before EOF');
        }
        return {
          ok: true,
          offset: parsed.start,
          length: bytes.length,
          totalBytes: parsed.totalBytes,
          eof,
          bytes,
          version: extractContentVersion(res.headers),
        };
      }

      if (res.status === 200) {
        const rawLen = headerValue(res.headers, 'content-length');
        const declaredTotal = rawLen !== null && /^\d+$/.test(rawLen.trim()) ? Number(rawLen.trim()) : null;
        if (declaredTotal !== null && declaredTotal > PREVIEW_MAX_BYTES) {
          throw chunkError('range_not_supported', 'server ignored Range header for oversized file');
        }
        const full = new Uint8Array(await res.arrayBuffer());
        if (full.length > PREVIEW_MAX_BYTES) {
          throw chunkError('range_not_supported', 'server ignored Range header for oversized file');
        }
        if (offset > full.length) {
          const err = chunkError('range_not_satisfiable', 'offset exceeds file length');
          err.status = 416;
          throw err;
        }
        const bytes = full.subarray(offset, Math.min(full.length, offset + maxLength));
        return {
          ok: true,
          offset,
          length: bytes.length,
          totalBytes: full.length,
          eof: offset + bytes.length >= full.length,
          bytes,
          version: extractContentVersion(res.headers),
        };
      }

      throw chunkError('chunk_read_failed', `unexpected status ${res.status}`);
    });
  }

  /**
   * 单块拉取文件内容片段（兼容调用方返回 base64 形状）。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {PreviewChunkOptions} [params]
   */
  async function previewChunk(context, { subdir = '', name, offset = 0, maxLength = 64 * 1024 } = {}) {
    const chunk = await fetchRangeChunk(context, { subdir, name, offset, maxLength });
    return {
      ok: true,
      offset: chunk.offset,
      length: chunk.length,
      totalBytes: chunk.totalBytes,
      eof: chunk.eof,
      data: uint8ToBase64(chunk.bytes),
      ...(chunk.version ? { version: chunk.version } : {}),
    };
  }

  /**
   * 纯文本专用有界分块读取（最多拉取 maxBytes <= 64KiB），绝不为了读文本拉取 8MiB 全量。
   * 基于 `GET /api/workspace/content` 的 HTTP Range，携带版本头跨块核对；无锁读取，不是事务快照。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {TextPreviewOptions} [params]
   */
  async function readTextPreview(context, { subdir = '', name, maxBytes = TEXT_PREVIEW_MAX_BYTES } = {}) {
    const requestedCap =
      Number.isSafeInteger(maxBytes) && maxBytes >= 0 ? maxBytes : TEXT_PREVIEW_MAX_BYTES;
    const capBytes = Math.min(requestedCap, TEXT_PREVIEW_MAX_BYTES);
    let offset = 0;
    let expectedVersion = null;
    let totalBytes = null;
    const byteChunks = [];
    let accumulatedLength = 0;
    let complete = false;

    if (capBytes === 0) {
      return {
        ok: true,
        filename: name,
        text: '',
        truncated: true,
        totalBytes: null,
      };
    }

    // 文本拉取最多 8 轮；每轮仍受 64KiB 硬上限约束，服务端返回多大都不信声明值。
    const maxRounds = 8;
    for (let round = 0; round < maxRounds; round += 1) {
      if (accumulatedLength >= capBytes) {
        complete = true;
        break;
      }

      const needed = capBytes - accumulatedLength;
      const maxLength = Math.min(64 * 1024, needed);
      const chunk = await fetchRangeChunk(context, { subdir, name, offset, maxLength });

      if (totalBytes === null) {
        totalBytes = chunk.totalBytes;
        expectedVersion = canonicalVersion(chunk.version);
      } else {
        assertChunkMatchesBaseline(chunk, totalBytes, expectedVersion);
      }

      byteChunks.push(chunk.bytes);
      accumulatedLength += chunk.length;
      offset += chunk.length;

      if (accumulatedLength >= totalBytes) {
        complete = true;
        break;
      }
      if (accumulatedLength >= capBytes) {
        complete = true;
        break;
      }
    }

    if (!complete && accumulatedLength < (totalBytes ?? Infinity)) {
      throw chunkError('max_chunks_exceeded', 'text preview exceeded bounded chunk rounds');
    }

    const fullBytes = new Uint8Array(accumulatedLength);
    let curPos = 0;
    for (const piece of byteChunks) {
      fullBytes.set(piece, curPos);
      curPos += piece.length;
    }

    const text = new TextDecoder('utf-8', { fatal: false }).decode(fullBytes);
    const isTruncated = totalBytes === null || totalBytes > accumulatedLength;

    return {
      ok: true,
      filename: name,
      text,
      truncated: isTruncated,
      totalBytes: totalBytes ?? accumulatedLength,
    };
  }

  /**
   * 有界循环分块拉取完整文件字节（专用于安全光栅图片预览）。
   * 包含首块尺寸核对、严格 offset / Content-Range / 实际字节数与版本头一致性校验。
   * 纯预览不是交易快照，不能据此声称文件内容在读取期间稳定。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {FullBytesOptions} [params]
   */
  async function readFullBytes(
    context,
    {
      subdir = '',
      name,
      maxBytes = PREVIEW_MAX_BYTES,
      maxChunks = PREVIEW_MAX_CHUNKS,
    } = {}
  ) {
    assertNonNegativeSafeInteger(maxBytes, 'invalid_max_bytes', 'maxBytes');
    if (!Number.isSafeInteger(maxChunks) || maxChunks <= 0) {
      throw chunkError('invalid_max_chunks', 'maxChunks must be a positive safe integer');
    }
    // 预览上限是硬上限：调用方传更大值也不能越过 8MiB / 128 轮
    const effectiveMaxBytes = Math.min(maxBytes, PREVIEW_MAX_BYTES);
    const effectiveMaxChunks = Math.min(maxChunks, PREVIEW_MAX_CHUNKS);

    let offset = 0;
    let expectedVersion = null;
    let totalBytes = null;
    const byteChunks = [];
    let accumulatedLength = 0;
    let complete = false;

    for (let round = 0; round < effectiveMaxChunks; round += 1) {
      if (totalBytes !== null && offset >= totalBytes) {
        complete = true;
        break;
      }

      const remaining =
        totalBytes === null ? effectiveMaxBytes - accumulatedLength : totalBytes - offset;
      // 0 字节文件也允许发一次 Range: bytes=0-0，由 416 bytes */0 或 200 空响应返回 totalBytes=0。
      const maxLength = Math.min(64 * 1024, Math.max(1, remaining));
      const chunk = await fetchRangeChunk(context, { subdir, name, offset, maxLength });

      if (totalBytes === null) {
        totalBytes = chunk.totalBytes;
        expectedVersion = canonicalVersion(chunk.version);
        if (totalBytes > effectiveMaxBytes) {
          return {
            ok: false,
            oversized: true,
            totalBytes,
            filename: name,
          };
        }
      } else {
        assertChunkMatchesBaseline(chunk, totalBytes, expectedVersion);
      }

      byteChunks.push(chunk.bytes);
      accumulatedLength += chunk.length;
      offset += chunk.length;

      if (accumulatedLength === totalBytes) {
        complete = true;
        break;
      }
    }

    if (!complete || totalBytes === null || accumulatedLength !== totalBytes) {
      throw chunkError('max_chunks_exceeded', 'file exceeded chunk retrieval limit');
    }

    // 拼装所有字节片段
    const fullBytes = new Uint8Array(accumulatedLength);
    let curPos = 0;
    for (const piece of byteChunks) {
      fullBytes.set(piece, curPos);
      curPos += piece.length;
    }

    return {
      ok: true,
      oversized: false,
      filename: name,
      totalBytes: accumulatedLength,
      bytes: fullBytes,
    };
  }

  /**
   * 上传文件列表（保守移动端限制：单文件 <= 10MiB，总 <= 20MiB，<= 10件，禁止空文件）。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {UploadOptions} [params]
   */
  async function upload(context, { subdir = '', files = [] } = {}) {
    const { mountId, agentId } = validateContext(context);
    const cleanSubdir = normalizeSubdir(subdir);

    if (!Array.isArray(files) || files.length === 0) {
      throw new Error('files_required: files array must not be empty');
    }
    if (files.length > MOBILE_MAX_UPLOAD_FILES_COUNT) {
      /** @type {WorkspaceServiceError} */
      const err = new Error(`too_many_files: maximum ${MOBILE_MAX_UPLOAD_FILES_COUNT} files allowed`);
      err.code = 'too_many_files';
      throw err;
    }

    let totalBytes = 0;
    const validatedFiles = [];
    for (const f of files) {
      const cleanName = validateFileName(f?.name);
      const b64 = typeof f?.contentBase64 === 'string'
        ? f.contentBase64
        : String(f?.contentBase64 ?? '');
      if (!b64.trim()) {
        /** @type {WorkspaceServiceError} */
        const err = new Error(`empty_file_not_supported: file "${cleanName}" has empty content`);
        err.code = 'empty_file_not_supported';
        throw err;
      }

      let bytes;
      try {
        bytes = base64ToUint8Array(b64);
      } catch (cause) {
        /** @type {WorkspaceServiceError} */
        const err = new Error(
          `invalid_base64: file "${cleanName}" is not standard Base64 (${cause.message})`
        );
        err.code = 'invalid_base64';
        throw err;
      }
      const fileBytes = bytes.length;
      if (fileBytes === 0) {
        /** @type {WorkspaceServiceError} */
        const err = new Error(`empty_file_not_supported: file "${cleanName}" has empty content`);
        err.code = 'empty_file_not_supported';
        throw err;
      }

      if (fileBytes > MOBILE_MAX_SINGLE_FILE_BYTES) {
        /** @type {WorkspaceServiceError} */
        const err = new Error(
          `file_too_large: file "${cleanName}" (${fileBytes} bytes) exceeds 10MiB limit`
        );
        err.code = 'file_too_large';
        throw err;
      }
      totalBytes += fileBytes;
      validatedFiles.push({ name: cleanName, contentBase64: b64 });
    }

    if (totalBytes > MOBILE_MAX_TOTAL_UPLOAD_BYTES) {
      /** @type {WorkspaceServiceError} */
      const err = new Error(
        `total_size_too_large: total upload size (${totalBytes} bytes) exceeds 20MiB limit`
      );
      err.code = 'total_size_too_large';
      throw err;
    }

    const payload = {
      mountId,
      ...(agentId ? { agentId } : {}),
      subdir: cleanSubdir,
      files: validatedFiles,
    };

    const res = await request('/api/workspace/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    return res;
  }

  /**
   * 向宿主工作区动作端点发送 POST 请求并校验业务响应。
   *
   * @param {string} action
   * @param {WorkspaceContext} context
   * @param {Record<string, unknown>} [bodyFields]
   * @returns {Promise<{ ok?: boolean, [key: string]: unknown }>}
   */
  async function postAction(action, context, bodyFields = {}) {
    const { mountId, agentId } = validateContext(context);
    const payload = {
      action,
      mountId,
      ...(agentId ? { agentId } : {}),
      ...bodyFields,
    };

    const data = await request('/api/workspace/actions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (data && data.ok === false) {
      const code =
        (typeof data.error === 'string' && data.error) ||
        (typeof data.code === 'string' && data.code) ||
        `${action}_failed`;
      /** @type {WorkspaceServiceError} */
      const err = new Error(code);
      err.code = code;
      err.data = data;
      throw err;
    }

    return data;
  }

  /**
   * 在工作区指定子目录下新建文件夹。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {MkdirOptions} [params]
   */
  async function mkdir(context, { subdir = '', name } = {}) {
    validateContext(context);
    const cleanSubdir = normalizeSubdir(subdir);
    const cleanName = validateFileName(name);
    return postAction('mkdir', context, {
      subdir: cleanSubdir,
      name: cleanName,
    });
  }

  /**
   * 在工作区指定子目录下创建或覆写文本文件。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {WriteTextOptions} [params]
   */
  async function writeText(context, { subdir = '', name, content = '', expectedVersion } = {}) {
    validateContext(context);
    const cleanSubdir = normalizeSubdir(subdir);
    const cleanName = validateFileName(name);
    if (typeof content !== 'string') {
      /** @type {WorkspaceServiceError} */
      const err = new Error('invalid_content: content must be a string');
      err.code = 'invalid_content';
      throw err;
    }
    return postAction('writeText', context, {
      subdir: cleanSubdir,
      name: cleanName,
      content,
      ...(expectedVersion ? { expectedVersion } : {}),
    });
  }

  /**
   * 重命名工作区指定子目录下的文件或文件夹。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {RenameOptions} [params]
   */
  async function rename(context, { subdir = '', oldName, newName } = {}) {
    validateContext(context);
    const cleanSubdir = normalizeSubdir(subdir);
    const cleanOld = validateFileName(oldName);
    const cleanNew = validateFileName(newName);
    if (cleanOld === cleanNew) {
      /** @type {WorkspaceServiceError} */
      const err = new Error('same_name: oldName and newName must be different');
      err.code = 'same_name';
      throw err;
    }
    return postAction('rename', context, {
      subdir: cleanSubdir,
      oldName: cleanOld,
      newName: cleanNew,
    });
  }

  /**
   * 将工作区文件或文件夹移动到目标子目录。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {MoveOptions} [params]
   */
  async function move(context, { subdir = '', name, destSubdir = '' } = {}) {
    validateContext(context);
    const cleanSubdir = normalizeSubdir(subdir);
    const cleanName = validateFileName(name);
    const cleanDest = normalizeSubdir(destSubdir);
    if (cleanDest === cleanSubdir) {
      /** @type {WorkspaceServiceError} */
      const err = new Error('same_destination: destination subdir is the same as source subdir');
      err.code = 'same_destination';
      throw err;
    }
    const selfPath = cleanSubdir ? `${cleanSubdir}/${cleanName}` : cleanName;
    if (cleanDest === selfPath || cleanDest.startsWith(`${selfPath}/`)) {
      /** @type {WorkspaceServiceError} */
      const err = new Error('invalid_destination: cannot move a folder into itself or its descendant');
      err.code = 'invalid_destination';
      throw err;
    }
    return postAction('move', context, {
      subdir: cleanSubdir,
      name: cleanName,
      destSubdir: cleanDest,
    });
  }

  /**
   * 安全删除工作区指定子目录下的文件或文件夹。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {SafeDeleteOptions} [params]
   */
  async function safeDelete(context, { subdir = '', name } = {}) {
    validateContext(context);
    const cleanSubdir = normalizeSubdir(subdir);
    const cleanName = validateFileName(name);
    return postAction('safeDelete', context, {
      subdir: cleanSubdir,
      name: cleanName,
    });
  }

  /**
   * 生成规范的同源下载 URL。
   *
   * @param {WorkspaceContext} context - { mountId, agentId }
   * @param {DownloadOptions} [params]
   */
  function downloadUrl(context, { subdir = '', name } = {}) {
    const { mountId, agentId } = validateContext(context);
    const cleanName = validateFileName(name);
    const cleanSubdir = normalizeSubdir(subdir);

    const q = new URLSearchParams();
    q.set('mountId', mountId);
    if (agentId) q.set('agentId', agentId);
    if (cleanSubdir) q.set('subdir', cleanSubdir);
    q.set('name', cleanName);

    const queryString = q.toString().replace(/\+/g, '%20');
    // 已装机 Android 壳（0.9.18 MainActivity.isWorkspaceContentUrl）仅放行
    // /api/mobile/workspace/content；网关在本地认证模式下会将其透明改写为 /api/workspace/content。
    return `/api/mobile/workspace/content?${queryString}`;
  }

  return {
    listRoots,
    list,
    search,
    previewChunk,
    readTextPreview,
    readFullBytes,
    upload,
    mkdir,
    writeText,
    rename,
    move,
    safeDelete,
    downloadUrl,
  };
}
