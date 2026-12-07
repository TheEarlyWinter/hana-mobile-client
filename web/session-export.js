/* web/session-export.js — B6 整段会话导出（独立全量拉取 + Markdown + 分页 Canvas 2D 长图）
 *
 * 设计约束：
 *  1. 不碰实时 historyPager 与 #transcript DOM：独立用 api() 按 limit=200 向后翻页
 *     （首页带 _nc=1 绕过网关 30s tail-cache，后续带 before 直到 hasMore !== true || earliestRaw <= 0）；
 *  2. 复用 protocol / attach / file-card / tool-line / image-save 的纯函数，不重造解析轮子；
 *  3. Canvas 2D 长图支持注入 createCanvas / loadImage / fetchImpl，Node 单测可直接验证分页与换行算法，
 *     每页物理高度 <= 10800px、体积 <= 8MB，安全落在 Skia 与原生 9MB saveImage 限制内；
 *  4. 交付通道区分 Android WebView 壳与桌面/手机浏览器：壳内屏蔽 blob: <a download>（避免触发
 *     MainActivity 的同源下载白名单报错 toast），复制超过 900KB 时优雅提示 Android Binder 限制。
 */

import { contentBlocks, blockText, splitMoodBlock } from './protocol.js';
import {
  splitUserContent,
  imagesFromAttachments,
  imageBlockData,
  formatBytes,
  base64Bytes,
  dataUrlToBase64,
} from './attach.js';
import { fileCardsOf, fileMetaText } from './file-card.js';
import { prettyToolName } from './tool-line.js';
import { fileUrlFor, resourceContentUrl } from './file-urls.js';
import { imageSourceToDataUrl, imageFilename, MAX_SAVED_IMAGE_BYTES } from './image-save.js';
import { copyTextToClipboard } from './message-actions.js';
import { isAndroidWebViewUserAgent } from './shell-setup.js';

export const EXPORT_PAGE_LIMIT = 200;
export const EXPORT_MAX_PAGES = 200;
export const ANDROID_CLIPBOARD_SAFE_BYTES = 900 * 1024;
export const DEFAULT_EXPORT_WIDTH = 720;
export const DEFAULT_EXPORT_SCALE = 2;
export const MAX_CANVAS_PIXEL_HEIGHT = 10800;
export const MAX_EXPORT_PAGE_BYTES = Math.min(8 * 1024 * 1024, MAX_SAVED_IMAGE_BYTES - 512 * 1024);

/* ------------------------------------------------------------------ */
/* 取消与资源释放                                                      */
/* ------------------------------------------------------------------ */

/**
 * 造一个统一的取消异常：调用方靠 name === 'AbortError' 判断，不看文案。
 *
 * @param {string} [message]
 * @returns {Error}
 */
function createAbortError(message = '导出已取消') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/** @param {any} err */
function isAbortError(err) {
  return Boolean(err && typeof err === 'object' && err.name === 'AbortError');
}

/**
 * 在关键节点检查取消；已取消就抛，绝不继续跑后续页。
 *
 * @param {AbortSignal|null|undefined} signal
 */
function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

/**
 * 把画布尺寸归零，立即释放像素后备存储。
 * 编码结果与尺寸在释放前已经取出，释放后不再需要画布本身。
 *
 * @param {any} canvas
 */
function releaseCanvas(canvas) {
  canvas.width = 0;
  canvas.height = 0;
}

/* ------------------------------------------------------------------ */
/* 环境与交付辅助                                                      */
/* ------------------------------------------------------------------ */

/**
 * 判断当前是否运行在 Hana Android WebView 壳内。
 * 兼容真实 nativeBridge（available / status()）与单测桩（isAvailable()）。
 *
 * @param {any} nativeBridge
 * @param {Document|null} [doc]
 * @returns {boolean}
 */
export function isNativeShell(nativeBridge, doc = null) {
  if (!nativeBridge) return false;
  if (typeof nativeBridge.isAvailable === 'function') {
    return Boolean(nativeBridge.isAvailable());
  }
  if (typeof nativeBridge.available === 'boolean' && nativeBridge.available) {
    return true;
  }
  const status = typeof nativeBridge.status === 'function' ? nativeBridge.status() : '';
  if (status === 'ready') return true;
  if (status === 'waiting') {
    const ua = doc?.defaultView?.navigator?.userAgent
      || (typeof navigator !== 'undefined' ? navigator.userAgent : '');
    return isAndroidWebViewUserAgent(ua);
  }
  return false;
}

/**
 * 计算字符串的 UTF-8 字节长度（Android Binder 剪贴板限额按字节估算）。
 *
 * @param {string} text
 * @returns {number}
 */
export function utf8ByteLength(text) {
  const str = typeof text === 'string' ? text : String(text ?? '');
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(str).length;
  }
  return str.length * 3;
}

function formatClockTime(value) {
  if (!value) return '';
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function sanitizeFilenameBase(raw, fallback = 'hana-session') {
  const base = String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 60)
    .trim();
  return base || fallback;
}

/* ------------------------------------------------------------------ */
/* 独立全量分页拉取（不触碰 historyPager / #transcript）                */
/* ------------------------------------------------------------------ */

function toMessageIndex(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function earliestIndexOf(messages) {
  let earliest = null;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
    const id = toMessageIndex(msg.id);
    if (id == null) continue;
    if (earliest == null || id < earliest) earliest = id;
  }
  return earliest;
}

function parseSessionPage(raw) {
  let messages = null;
  let blocks = [];
  let sessionFiles = [];
  let hasMore = false;

  if (Array.isArray(raw)) {
    messages = raw;
  } else if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.messages)) messages = raw.messages;
    else if (Array.isArray(raw.entries)) messages = raw.entries;
    else if (Array.isArray(raw.items)) messages = raw.items;

    if (Array.isArray(raw.blocks)) blocks = raw.blocks;
    if (Array.isArray(raw.sessionFiles)) sessionFiles = raw.sessionFiles;
    if (messages) hasMore = raw.hasMore === true;
  }

  if (!Array.isArray(messages)) {
    throw new Error('会话消息响应格式不正确：期望数组或 { messages/entries/items }');
  }
  return { messages, blocks, sessionFiles, hasMore };
}

function blockIdentity(block) {
  const parts = [];
  for (const key of ['cardId', 'toolCallId', 'messageId', 'fileId', 'taskId']) {
    const value = block[key];
    if (typeof value === 'string' && value) parts.push(`${key}:${value}`);
  }
  const ref = block.packageRef;
  if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
    for (const key of ['fileId', 'sessionId', 'sessionPath', 'entryName']) {
      const value = ref[key];
      if (typeof value === 'string' && value) parts.push(`packageRef.${key}:${value}`);
    }
  }
  return parts.join('|');
}

function exportBlockKey(block, counters) {
  const source = toMessageIndex(block.sourceIndex);
  if (source == null) return null;
  const type = typeof block.type === 'string' ? block.type : '';
  const identity = blockIdentity(block);
  if (identity) return `s${source}|${type}|${identity}`;
  const base = `s${source}|${type}`;
  const next = (counters.get(base) || 0) + 1;
  counters.set(base, next);
  return `${base}|#${next}`;
}

/**
 * 独立分页拉取整个会话的历史记录（从最新页向更早页回溯，最终按时间正序输出）。
 * 绝不读写 live `historyPager` 或 `#transcript` DOM。
 *
 * @param {object} options
 * @param {(pathname: string, init?: object) => Promise<any>} options.api
 * @param {{ sessionId?: string|null, path?: string|null, title?: string|null, agentName?: string|null, createdAt?: any, updatedAt?: any }} options.session
 * @param {number} [options.pageSize=200]
 * @param {number} [options.maxPages=200]
 * @param {AbortSignal|null} [options.signal]
 * @returns {Promise<{
 *   sessionId: string|null,
 *   path: string|null,
 *   title: string,
 *   agentName: string,
 *   createdAt: any,
 *   updatedAt: any,
 *   entries: any[],
 *   rawMessages: any[],
 *   sessionFiles: any[],
 *   pageCount: number,
 *   truncated: boolean,
 *   truncatedReason: string|null,
 * }>}
 */
export async function fetchFullSession(options) {
  const {
    api,
    session,
    pageSize = EXPORT_PAGE_LIMIT,
    maxPages = EXPORT_MAX_PAGES,
    signal = null,
  } = options || {};
  if (typeof api !== 'function') throw new TypeError('fetchFullSession requires { api }');
  const sessionId = typeof session?.sessionId === 'string' && session.sessionId.trim()
    ? session.sessionId.trim()
    : null;
  const path = typeof session?.path === 'string' && session.path.trim()
    ? session.path.trim()
    : null;
  if (!sessionId && !path) {
    throw new TypeError('fetchFullSession requires session.sessionId or session.path');
  }

  const limit = Number.isInteger(pageSize) && pageSize > 0
    ? Math.min(pageSize, EXPORT_PAGE_LIMIT)
    : EXPORT_PAGE_LIMIT;

  const pages = [];
  let before = null;
  let prevCursor = null;
  let truncated = false;
  let truncatedReason = null;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    throwIfAborted(signal);

    const query = new URLSearchParams();
    if (sessionId) query.set('sessionId', sessionId);
    if (path) query.set('path', path);
    if (before != null) query.set('before', String(before));
    query.set('limit', String(limit));
    if (pageIndex === 0) query.set('_nc', '1');

    // signal 必须进 init：关闭弹窗时真实 HTTP 请求要能被底层中止，
    // 而不是等它慢慢返回再丢掉结果（否则关窗后还会继续拉更早的页）
    const raw = await api(
      `/api/sessions/messages?${query.toString()}`,
      signal ? { signal } : undefined,
    );
    throwIfAborted(signal);
    const parsed = parseSessionPage(raw);
    pages.push(parsed);

    const earliest = earliestIndexOf(parsed.messages);
    if (parsed.hasMore !== true) break;
    // 上游还有更早的内容，但这一页没给出能继续往前的游标：
    // 再拉也拿不到更早的，导出到此为止。这是「少给了」，必须标出来。
    if (earliest == null || earliest <= 0) {
      truncated = true;
      truncatedReason = 'missing-cursor';
      break;
    }
    // 游标没往前走（重复页）：再拉还是同一页，同样属于少给。
    if (prevCursor != null && earliest >= prevCursor) {
      truncated = true;
      truncatedReason = 'stalled-cursor';
      break;
    }
    if (pageIndex + 1 >= maxPages) {
      truncated = true;
      truncatedReason = 'max-pages';
      break;
    }
    prevCursor = earliest;
    before = earliest;
  }

  pages.reverse();

  const seenMsgIds = new Set();
  const seenBlockKeys = new Set();
  const seenFileKeys = new Set();
  const rawMessages = [];
  const entries = [];
  const sessionFiles = [];

  for (const page of pages) {
    for (const sf of page.sessionFiles) {
      if (!sf || typeof sf !== 'object') continue;
      const fKey = sf.fileId || sf.id || sf.filePath || sf.path || '';
      if (fKey && seenFileKeys.has(fKey)) continue;
      if (fKey) seenFileKeys.add(fKey);
      sessionFiles.push(sf);
    }

    const messages = page.messages;
    const blocksByAnchor = new Map();
    for (const block of page.blocks) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
      const anchor = toMessageIndex(block.afterIndex);
      if (anchor == null || anchor >= messages.length) continue;
      let bucket = blocksByAnchor.get(anchor);
      if (!bucket) {
        bucket = [];
        blocksByAnchor.set(anchor, bucket);
      }
      bucket.push(block);
    }

    const counters = new Map();
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
      const id = toMessageIndex(msg.id);
      if (id != null) {
        if (seenMsgIds.has(id)) continue;
        seenMsgIds.add(id);
      }
      rawMessages.push(msg);
      entries.push(msg);

      const anchored = blocksByAnchor.get(i);
      if (!anchored) continue;
      for (const block of anchored) {
        const key = exportBlockKey(block, counters);
        if (key != null) {
          if (seenBlockKeys.has(key)) continue;
          seenBlockKeys.add(key);
        }
        entries.push(block);
      }
    }
  }

  return {
    sessionId,
    path,
    title: String(session?.title || '').trim() || '会话记录',
    agentName: String(session?.agentName || '').trim() || 'Hana',
    createdAt: session?.createdAt ?? null,
    updatedAt: session?.updatedAt ?? null,
    entries,
    rawMessages,
    sessionFiles,
    pageCount: pages.length,
    truncated,
    truncatedReason,
  };
}

/* ------------------------------------------------------------------ */
/* 统一消息归一化与 Markdown 段落拆分                                  */
/* ------------------------------------------------------------------ */

/**
 * 把一段 Markdown 文本拆成普通文本与围栅代码块，供 Canvas 排版与结构化预览使用。
 *
 * @param {string} text
 * @returns {Array<{ kind: 'text', text: string } | { kind: 'code', lang: string, code: string }>}
 */
export function splitMarkdownBlocks(text) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return [];

  const segments = [];
  const lines = src.split('\n');
  let textBuf = [];
  let inFence = false;
  let fenceMarker = '';
  let fenceLang = '';
  let codeBuf = [];

  const flushText = () => {
    const joined = textBuf.join('\n').trim();
    if (joined) segments.push({ kind: 'text', text: joined });
    textBuf = [];
  };

  const flushCode = () => {
    segments.push({
      kind: 'code',
      lang: fenceLang,
      code: codeBuf.join('\n'),
    });
    codeBuf = [];
    fenceMarker = '';
    fenceLang = '';
  };

  for (const line of lines) {
    if (!inFence) {
      const openMatch = /^\s*(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (openMatch) {
        flushText();
        inFence = true;
        fenceMarker = openMatch[1];
        fenceLang = openMatch[2].trim();
        continue;
      }
      textBuf.push(line);
    } else {
      const closeChar = fenceMarker[0];
      const closeRe = new RegExp(`^\\s*${closeChar}{${fenceMarker.length},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        flushCode();
        continue;
      }
      codeBuf.push(line);
    }
  }

  if (inFence) flushCode();
  else flushText();

  return segments;
}

function appendTextSegments(segments, rawText, stripMood = true) {
  const cleaned = stripMood ? splitMoodBlock(rawText).body : String(rawText ?? '');
  const trimmed = cleaned.trim();
  if (!trimmed) return;
  for (const part of splitMarkdownBlocks(trimmed)) {
    segments.push(part);
  }
}

function createTurn(role, author, timestamp) {
  return {
    role,
    author,
    timestamp: timestamp || '',
    segments: [],
  };
}

function pushToolSegment(turn, toolName) {
  const pretty = prettyToolName(toolName);
  const last = turn.segments[turn.segments.length - 1];
  if (last && last.kind === 'tool') {
    last.names.push(pretty);
  } else {
    turn.segments.push({ kind: 'tool', names: [pretty] });
  }
}

function pushFileSegment(turn, file) {
  const label = String(file?.label || file?.filename || file?.name || '未命名文件').trim() || '未命名文件';
  const meta = fileMetaText(file) || (Number.isFinite(file?.bytes) && file.bytes > 0 ? formatBytes(file.bytes) : '');
  turn.segments.push({ kind: 'file', label, meta });
}

/**
 * 将原始 entries / rawMessages 归一为按轮次合并的时间线数组。
 * 连续的 assistant 条目与锚定在消息上的 file / subagent / interactive_card 合并进同一轮。
 *
 * @param {object} [options]
 * @param {any[]} [options.entries]
 * @param {any[]} [options.rawMessages]
 * @param {string} [options.agentName]
 * @param {boolean} [options.includeThinking=false]
 * @returns {Array<{ role: 'user'|'assistant', author: string, timestamp: string, segments: Array<any> }>}
 */
export function normalizeSessionEntries({
  entries = null,
  rawMessages = null,
  agentName = 'Hana',
  includeThinking = false,
} = {}) {
  const source = Array.isArray(entries) && entries.length
    ? entries
    : (Array.isArray(rawMessages) ? rawMessages : []);

  const turns = [];
  let activeAssistant = null;
  let lastTurn = null;

  const ensureAssistant = (ts = '') => {
    if (!activeAssistant) {
      activeAssistant = createTurn('assistant', agentName || 'Hana', ts);
      turns.push(activeAssistant);
    } else if (!activeAssistant.timestamp && ts) {
      activeAssistant.timestamp = ts;
    }
    lastTurn = activeAssistant;
    return activeAssistant;
  };

  for (const entry of source) {
    if (!entry || typeof entry !== 'object') continue;

    if (entry.type === 'subagent') {
      const target = ensureAssistant(formatClockTime(entry.timestamp));
      const label = String(entry.taskTitle || entry.label || entry.requestedAgentName || entry.agentName || '子代理').trim();
      const status = String(entry.streamStatus || 'done').trim();
      const summary = String(entry.summary || entry.error || '').trim();
      target.segments.push({ kind: 'subagent', label, status, summary });
      continue;
    }

    if (entry.type === 'interactive_card') {
      const target = ensureAssistant(formatClockTime(entry.timestamp));
      const title = String(entry.title || entry.packageRef?.entryName || entry.cardId || '交互卡片').trim();
      target.segments.push({ kind: 'card', title });
      continue;
    }

    if (entry.type === 'file') {
      const target = lastTurn || ensureAssistant(formatClockTime(entry.timestamp));
      pushFileSegment(target, entry);
      continue;
    }

    const msg = entry.message || entry;
    const role = msg.role || entry.role;
    if (!role) continue;
    const ts = formatClockTime(entry.timestamp ?? msg.timestamp ?? msg.createdAt);

    if (role === 'toolResult' || role === 'tool_result') {
      const name = msg.toolName || entry.toolName;
      if (name === 'show_card') {
        const target = ensureAssistant(ts);
        target.segments.push({ kind: 'card', title: String(msg.title || '交互卡片') });
        continue;
      }
      const files = fileCardsOf(msg);
      if (files.length) {
        const target = lastTurn || ensureAssistant(ts);
        for (const f of files) pushFileSegment(target, f);
      }
      continue;
    }

    if (role === 'user') {
      activeAssistant = null;
      const blocks = contentBlocks(msg);
      const raw = msg.content ?? msg.text ?? blocks;
      const parsed = splitUserContent(raw, { fileUrl: fileUrlFor, resourceUrl: resourceContentUrl });
      const extraImgs = imagesFromAttachments(msg.attachments, { fileUrl: fileUrlFor });
      const images = parsed.images.length ? parsed.images : extraImgs;

      const userTurn = createTurn('user', '你', ts);
      if (parsed.text) appendTextSegments(userTurn.segments, parsed.text, false);
      for (const img of images) {
        userTurn.segments.push({ kind: 'image', src: img.src, name: img.name || '图片' });
      }
      for (const f of parsed.files) {
        pushFileSegment(userTurn, f);
      }
      if (userTurn.segments.length) {
        turns.push(userTurn);
        lastTurn = userTurn;
      }
      continue;
    }

    if (role === 'assistant') {
      const blocks = contentBlocks(msg);
      if (!blocks.length) continue;

      const assistant = ensureAssistant(ts);
      const beforeCount = assistant.segments.length;

      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'thinking' || b.type === 'reasoning') {
          if (includeThinking) {
            const thought = String(b.thinking || b.text || '').trim();
            if (thought) assistant.segments.push({ kind: 'thinking', text: thought });
          }
          continue;
        }
        if (b.type === 'toolCall' || b.type === 'tool_use' || b.type === 'tool_call') {
          pushToolSegment(assistant, b.name || b.toolName || 'tool');
          continue;
        }
        if (b.type === 'toolResult' || b.type === 'tool_result') {
          if ((b.name || b.toolName) === 'show_card') {
            assistant.segments.push({ kind: 'card', title: String(b.title || '交互卡片') });
          }
          continue;
        }
        const img = imageBlockData(b);
        if (img) {
          assistant.segments.push({
            kind: 'image',
            src: `data:${img.mimeType};base64,${img.data}`,
            name: b.name || b.filename || '图片',
          });
          continue;
        }
        const txt = blockText(b);
        if (txt && txt.trim()) {
          appendTextSegments(assistant.segments, txt, true);
        }
      }

      const extraImgs = imagesFromAttachments(msg.attachments, { fileUrl: fileUrlFor });
      for (const img of extraImgs) {
        assistant.segments.push({ kind: 'image', src: img.src, name: img.name || '图片' });
      }

      if (assistant.segments.length === beforeCount && turns[turns.length - 1] === assistant && assistant.segments.length === 0) {
        turns.pop();
        activeAssistant = null;
        if (lastTurn === assistant) lastTurn = turns[turns.length - 1] || null;
      }
    }
  }

  return turns;
}

/* ------------------------------------------------------------------ */
/* Markdown 格式化与交付                                               */
/* ------------------------------------------------------------------ */

function fenceForCode(code, lang = '') {
  const matches = String(code || '').match(/`{3,}/g) || [];
  let maxLen = 2;
  for (const m of matches) {
    if (m.length > maxLen) maxLen = m.length;
  }
  const fence = '`'.repeat(maxLen + 1);
  return `${fence}${lang ? lang : ''}\n${code}\n${fence}`;
}

/**
 * 将完整会话格式化为干净的 Markdown 文本（剥除 <mood>/<pulse>/<reflect>）。
 *
 * @param {object} [options]
 * @param {string} [options.title]
 * @param {string} [options.agentName]
 * @param {any} [options.createdAt]
 * @param {any[]} [options.entries]
 * @param {any[]} [options.rawMessages]
 * @param {boolean} [options.includeThinking=false]
 * @param {boolean} [options.truncated=false]
 * @param {string|null} [options.truncatedReason=null] 为什么没导完（max-pages / missing-cursor / stalled-cursor）
 * @param {number} [options.pageCount=0]
 * @returns {string}
 */
export function formatSessionMarkdown({
  title = '会话记录',
  agentName = 'Hana',
  createdAt = null,
  entries = null,
  rawMessages = null,
  includeThinking = false,
  truncated = false,
  truncatedReason = null,
  pageCount = 0,
} = {}) {
  const safeTitle = String(title || '').trim() || '会话记录';
  const safeAgent = String(agentName || '').trim() || 'Hana';
  const turns = normalizeSessionEntries({ entries, rawMessages, agentName: safeAgent, includeThinking });

  const lines = [`# ${safeTitle}`];
  const metaParts = [`助手：${safeAgent}`];
  const createdStr = formatClockTime(createdAt);
  if (createdStr) metaParts.push(`时间：${createdStr}`);
  if (truncated) {
    metaParts.push(pageCount > 0 ? `部分导出（已截断，仅最近 ${pageCount} 页）` : '部分导出（已截断）');
  }
  lines.push(`> ${metaParts.join(' · ')}`);
  if (truncated) {
    // 原因要分开写：以前一律说「页数上限」，而缺游标 / 游标卡住时更早的历史
    // 根本没被拉过，跟「页数用完」是两件事，排障时很容易被带偏。
    const notes = {
      'max-pages': '对话已达到单次导出页数上限，更早历史未包含在本导出中。',
      'missing-cursor': '上游说还有更早的内容，但没给出可继续的游标，更早历史未包含在本导出中。',
      'stalled-cursor': '翻页游标没有继续向前（拉到了重复页），更早历史未包含在本导出中。',
    };
    lines.push(`> 注意：${notes[truncatedReason] || '更早历史未包含在本导出中。'}`);
  }

  if (!turns.length) {
    lines.push('_（暂无消息记录）_');
    return `${lines.join('\n\n')}\n`;
  }

  for (const turn of turns) {
    const header = turn.timestamp ? `## ${turn.author} · ${turn.timestamp}` : `## ${turn.author}`;
    const bodyParts = [header];

    for (const seg of turn.segments) {
      if (seg.kind === 'text') {
        bodyParts.push(seg.text);
      } else if (seg.kind === 'code') {
        bodyParts.push(fenceForCode(seg.code, seg.lang));
      } else if (seg.kind === 'thinking') {
        bodyParts.push(`> 思考：${seg.text.replace(/\n+/g, ' ')}`);
      } else if (seg.kind === 'tool') {
        bodyParts.push(`> 工具调用：${seg.names.join('、')}`);
      } else if (seg.kind === 'file') {
        bodyParts.push(`> 附件文件：${seg.label}${seg.meta ? `（${seg.meta}）` : ''}`);
      } else if (seg.kind === 'image') {
        const href = typeof seg.src === 'string' && !seg.src.startsWith('data:') ? seg.src : 'embedded-image';
        bodyParts.push(`![${seg.name || '图片'}](${href})`);
      } else if (seg.kind === 'subagent') {
        bodyParts.push(`> 分身任务：${seg.label}（${seg.status}）${seg.summary ? ` — ${seg.summary}` : ''}`);
      } else if (seg.kind === 'card') {
        bodyParts.push(`> 交互卡片：${seg.title}`);
      }
    }

    lines.push(bodyParts.join('\n\n'));
  }

  return `${lines.join('\n\n')}\n`;
}

/**
 * 复制导出的 Markdown 文本到剪贴板，对超过 900KB Android Binder 阈值给出优雅警告。
 *
 * @param {string} markdown
 * @param {object} [options]
 * @param {(text: string) => Promise<{ ok: boolean, code?: string, message?: string }>} [options.copyText]
 * @param {any} [options.nativeBridge]
 * @param {Document|null} [options.document]
 * @param {any} [options.navigator]
 * @param {(msg: string, opts?: { level?: 'info'|'error' }) => void} [options.flash]
 * @param {number} [options.maxBytes=ANDROID_CLIPBOARD_SAFE_BYTES]
 * @returns {Promise<{ ok: boolean, code?: string, message: string, bytes: number, warning?: string }>}
 */
export async function copySessionMarkdown(markdown, {
  copyText = null,
  nativeBridge = null,
  document: doc = globalThis.document || null,
  navigator: nav = globalThis.navigator,
  flash = null,
  maxBytes = ANDROID_CLIPBOARD_SAFE_BYTES,
} = {}) {
  const text = typeof markdown === 'string' ? markdown : String(markdown ?? '');
  const bytes = utf8ByteLength(text);
  if (!text.trim()) {
    const msg = '没有可复制的会话内容';
    flash?.(msg, { level: 'error' });
    return { ok: false, code: 'empty', message: msg, bytes: 0 };
  }

  const inShell = isNativeShell(nativeBridge, doc);
  if (bytes > maxBytes) {
    if (inShell) {
      const msg = `内容约 ${formatBytes(bytes)}，超过 Android 剪贴板 900 KB 上限，请改用「导出长图」或在浏览器下载 .md`;
      flash?.(msg, { level: 'error' });
      return { ok: false, code: 'too-large', message: msg, bytes };
    }
  }

  const doCopy = typeof copyText === 'function'
    ? copyText
    : (val) => copyTextToClipboard(val, { navigator: nav, document: doc });
  const res = await doCopy(text);

  if (res && res.ok) {
    if (bytes > maxBytes) {
      const warning = `内容约 ${formatBytes(bytes)}（超过 900 KB），部分设备剪贴板可能截断，建议同步下载 .md`;
      flash?.(`已复制（${warning}）`, { level: 'info' });
      return { ok: true, message: '已复制', warning, bytes };
    }
    flash?.('已复制 Markdown 到剪贴板', { level: 'info' });
    return { ok: true, message: res.message || '已复制', bytes };
  }

  const failMsg = bytes > maxBytes
    ? `内容超过 ${formatBytes(maxBytes)}，复制失败，请改用下载 .md 或导出长图`
    : (res?.message || '复制失败，请长按正文手动复制');
  flash?.(failMsg, { level: 'error' });
  return { ok: false, code: bytes > maxBytes ? 'too-large' : (res?.code || 'copy-failed'), message: failMsg, bytes };
}

/**
 * 浏览器侧通过 <a download> 触发 .md 文件下载；Android 壳内拦截并提示，避免触发 WebView 下载报错。
 *
 * @param {string} markdown
 * @param {object} [options]
 * @param {string} [options.title]
 * @param {string} [options.filename]
 * @param {any} [options.nativeBridge]
 * @param {Document|null} [options.document]
 * @param {(msg: string, opts?: { level?: 'info'|'error' }) => void} [options.flash]
 * @param {typeof URL|any} [options.URLImpl]
 * @returns {{ ok: boolean, code?: string, filename?: string, message: string }}
 */
export function downloadSessionMarkdown(markdown, {
  title = 'hana-session',
  filename = '',
  nativeBridge = null,
  document: doc = globalThis.document || null,
  flash = null,
  URLImpl = globalThis.URL,
} = {}) {
  const text = typeof markdown === 'string' ? markdown : String(markdown ?? '');
  if (!text.trim()) {
    const msg = '没有可下载的会话内容';
    flash?.(msg, { level: 'error' });
    return { ok: false, code: 'empty', message: msg };
  }

  if (isNativeShell(nativeBridge, doc)) {
    const msg = 'Android App 内暂不支持直接下载 .md，请使用「复制 Markdown」或「导出长图」';
    flash?.(msg, { level: 'info' });
    return { ok: false, code: 'shell-unsupported', message: msg };
  }

  const base = sanitizeFilenameBase(filename ? filename.replace(/\.md$/i, '') : title, 'hana-session');
  const finalName = `${base}.md`;

  if (!doc || typeof doc.createElement !== 'function' || typeof Blob !== 'function' || typeof URLImpl?.createObjectURL !== 'function') {
    const msg = '当前环境不支持文件下载';
    flash?.(msg, { level: 'error' });
    return { ok: false, code: 'unsupported', message: msg };
  }

  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const href = URLImpl.createObjectURL(blob);
  const anchor = doc.createElement('a');
  anchor.href = href;
  anchor.download = finalName;
  anchor.style.display = 'none';
  doc.body?.appendChild?.(anchor);
  try {
    anchor.click?.();
  } finally {
    anchor.parentNode?.removeChild?.(anchor);
    if (typeof URLImpl.revokeObjectURL === 'function') {
      setTimeout(() => { try { URLImpl.revokeObjectURL(href); } catch {} }, 1000);
    }
  }

  flash?.(`已开始下载 ${finalName}`, { level: 'info' });
  return { ok: true, filename: finalName, message: '已开始下载' };
}

/* ------------------------------------------------------------------ */
/* Canvas 2D 长图排版与分页渲染                                         */
/* ------------------------------------------------------------------ */

const LIGHT_PALETTE = Object.freeze({
  bg: '#F8F4ED',
  cardBg: '#FFFDF9',
  userBubbleBg: '#EAF1F6',
  userBubbleBorder: 'rgba(83, 125, 150, 0.22)',
  codeBg: '#F2ECE2',
  codeBorder: 'rgba(122, 96, 88, 0.18)',
  pillBg: 'rgba(122, 96, 88, 0.08)',
  text: '#2E2824',
  textSecondary: '#6B6F73',
  accent: '#537D96',
  border: 'rgba(122, 96, 88, 0.16)',
});

const DARK_PALETTE = Object.freeze({
  bg: '#171310',
  cardBg: '#1E1A17',
  userBubbleBg: 'rgba(143, 180, 203, 0.15)',
  userBubbleBorder: 'rgba(143, 180, 203, 0.26)',
  codeBg: '#26211B',
  codeBorder: 'rgba(229, 216, 200, 0.16)',
  pillBg: 'rgba(255, 255, 255, 0.07)',
  text: '#E7E1D6',
  textSecondary: '#A79F93',
  accent: '#8FB4CB',
  border: 'rgba(229, 216, 200, 0.16)',
});

/**
 * 解析长图配色（默认跟随 html[data-theme="dark"]）。
 *
 * @param {'auto'|'light'|'dark'|string} [theme='auto']
 * @param {Document|null} [doc=null]
 */
export function resolveExportPalette(theme = 'auto', doc = null) {
  if (theme === 'dark') return DARK_PALETTE;
  if (theme === 'light') return LIGHT_PALETTE;
  const attr = doc?.documentElement?.getAttribute?.('data-theme');
  return attr === 'dark' ? DARK_PALETTE : LIGHT_PALETTE;
}

/** 避头点标点：折行时不让这些标点孤立落在下一行行首。 */
const NO_LINE_START_RE = /^[，。、；：！？）》」』”’.,;:!?)\]}]+$/;

/**
 * 中英混排自动换行：拉丁单词尽量整词折行，CJK 与标点按字符边界折行（含中文避头点）。
 *
 * @param {string} text
 * @param {number} maxWidth
 * @param {(s: string) => number} measureWidth
 * @returns {string[]}
 */
export function wrapCanvasText(text, maxWidth, measureWidth) {
  const safeMax = Math.max(24, Number(maxWidth) || 300);
  const measure = typeof measureWidth === 'function' ? measureWidth : (s) => s.length * 8;
  const paragraphs = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];

  for (const para of paragraphs) {
    if (!para) {
      out.push('');
      continue;
    }
    // 拆分出「连续 ASCII 单词/数字」和「单个 Unicode 字符（含 CJK/空格/emoji）」
    const tokens = para.match(/[A-Za-z0-9_./:-]+|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S]/g) || [para];
    let current = '';

    for (const token of tokens) {
      const candidate = current + token;
      if (measure(candidate) <= safeMax) {
        current = candidate;
        continue;
      }
      if (current && NO_LINE_START_RE.test(token) && !/^\s+$/.test(current)) {
        const chars = Array.from(current);
        if (chars.length >= 2) {
          const carried = chars.pop();
          const prevLine = chars.join('').replace(/\s+$/g, '');
          const nextWithPunct = carried + token;
          if (prevLine && carried && !/^\s+$/.test(carried) && measure(nextWithPunct) <= safeMax) {
            out.push(prevLine);
            current = nextWithPunct;
            continue;
          }
        }
      }
      if (current) {
        out.push(current.replace(/\s+$/g, ''));
        current = '';
      }
      // 跳过行首纯空白
      if (/^\s+$/.test(token)) continue;

      if (measure(token) <= safeMax) {
        current = token;
        continue;
      }
      // 单个超长英文单词或 URL，退化为逐字符切分
      let slice = '';
      for (const ch of Array.from(token)) {
        if (slice && measure(slice + ch) > safeMax) {
          out.push(slice);
          slice = ch;
        } else {
          slice += ch;
        }
      }
      current = slice;
    }
    if (current) out.push(current);
  }

  return out.length ? out : [''];
}

/**
 * 默认图片解码：可选第二个参数观察取消，单参数注入仍然兼容。
 *
 * @param {string} dataUrl
 * @param {{ signal?: AbortSignal|null }} [options]
 * @returns {Promise<any|null>}
 */
function defaultLoadImage(dataUrl, { signal = null } = {}) {
  if (typeof Image !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => {
      img.src = '';
      finish(null);
    };
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener?.('abort', onAbort, { once: true });
    }
    img.src = dataUrl;
  });
}

/**
 * 把轮次里的图片地址解析成可 drawImage 的图对象。
 *
 * @param {Array<any>} turns
 * @param {{ fetchImpl?: Function, loadImage?: Function, signal?: AbortSignal|null }} options
 * @returns {Promise<Map<string, { img: any, width: number, height: number }|null>>}
 */
async function resolveSessionImages(turns, { fetchImpl, loadImage, signal = null } = {}) {
  const map = new Map();
  const sources = [];
  for (const turn of turns) {
    for (const seg of turn.segments) {
      if (seg.kind === 'image' && seg.src && !map.has(seg.src)) {
        map.set(seg.src, null);
        sources.push(seg.src);
      }
    }
  }
  // image-save 是共享模块，不改它；signal 只在本模块的 fetch 封装里转发。
  // 它在内部会把拉取异常降级成 { ok:false }，所以取消后还得到下面再查一次 signal。
  const fetchWithSignal = typeof fetchImpl === 'function'
    ? (url, init) => fetchImpl(url, signal ? { ...(init || {}), signal } : init)
    : fetchImpl;

  for (const src of sources) {
    throwIfAborted(signal);
    try {
      const res = await imageSourceToDataUrl(src, { fetchImpl: fetchWithSignal });
      throwIfAborted(signal);
      if ('dataUrl' in res && res.dataUrl) {
        const img = typeof loadImage === 'function' ? await loadImage(res.dataUrl, { signal }) : null;
        throwIfAborted(signal);
        if (img && Number(img.width) > 0 && Number(img.height) > 0) {
          map.set(src, { img, width: Number(img.width), height: Number(img.height) });
        }
      }
    } catch (err) {
      // 取消不能被「单图失败回退占位」的降级路径吃掉
      if (isAbortError(err) || signal?.aborted) throw createAbortError();
      // 单个图片拉取失败时退回文本占位卡片，不阻塞整场长图导出
    }
  }
  return map;
}

/**
 * 纯布局分页计算：把规范化轮次切分成一页页严格低于 maxHeight 的绘制指令。
 * 可独立在 Node 下单测，不要求真实 DOM Canvas。
 *
 * @param {object} options
 * @param {string} [options.title]
 * @param {string} [options.agentName]
 * @param {any} [options.createdAt]
 * @param {Array<any>} [options.turns]
 * @param {(text: string, font?: string) => number} [options.measureWidth]
 * @param {number} [options.width=DEFAULT_EXPORT_WIDTH] 逻辑宽度（px）
 * @param {number} [options.scale=DEFAULT_EXPORT_SCALE] 设备倍率
 * @param {number} [options.maxHeight=MAX_CANVAS_PIXEL_HEIGHT] 单页物理像素高度上限
 * @param {Map<string, any>} [options.loadedImages]
 */
export function layoutSessionPages({
  title = '会话记录',
  agentName = 'Hana',
  createdAt = null,
  turns = [],
  measureWidth = (s) => String(s || '').length * 8,
  width = DEFAULT_EXPORT_WIDTH,
  scale = DEFAULT_EXPORT_SCALE,
  maxHeight = MAX_CANVAS_PIXEL_HEIGHT,
  loadedImages = new Map(),
} = {}) {
  const logicalWidth = Math.max(360, Number(width) || DEFAULT_EXPORT_WIDTH);
  const safeScale = Math.max(1, Number(scale) || DEFAULT_EXPORT_SCALE);
  const maxLogicalHeight = Math.max(480, Math.floor((Number(maxHeight) || MAX_CANVAS_PIXEL_HEIGHT) / safeScale));

  const padX = 28;
  const contentWidth = logicalWidth - padX * 2;
  const userMaxBubbleW = Math.floor(contentWidth * 0.84);
  const assistantMaxW = contentWidth;
  const lineHeight = 23;
  const codeLineHeight = 20;
  const footerHeight = 40;
  const topPad = 24;

  const fontBody = '15px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", sans-serif';
  const fontCode = '13px ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace';
  const fontTitle = 'bold 21px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", sans-serif';
  const fontMeta = '12.5px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", sans-serif';

  const measureBody = (s) => measureWidth(s, fontBody);
  const measureCode = (s) => measureWidth(s, fontCode);
  const measureTitle = (s) => measureWidth(s, fontTitle);

  const safeTitle = String(title || '').trim() || '会话记录';
  const safeAgent = String(agentName || '').trim() || 'Hana';
  const createdStr = formatClockTime(createdAt);

  const pages = [];
  const createPage = (isFirst) => {
    const items = [];
    let y = topPad;
    if (isFirst) {
      const titleLines = wrapCanvasText(safeTitle, contentWidth - 8, measureTitle);
      const headerH = 26 + titleLines.length * 28 + 24;
      items.push({
        type: 'doc-header',
        x: padX,
        y,
        w: contentWidth,
        h: headerH,
        titleLines,
        meta: `${safeAgent}${createdStr ? ` · ${createdStr}` : ''}`,
      });
      y += headerH + 18;
    } else {
      const contH = 34;
      items.push({
        type: 'cont-header',
        x: padX,
        y,
        w: contentWidth,
        h: contH,
        title: safeTitle,
      });
      y += contH + 14;
    }
    return { items, y };
  };

  let cur = createPage(true);
  const limitY = () => maxLogicalHeight - footerHeight - 16;

  const startNewPage = () => {
    pages.push(cur);
    cur = createPage(false);
  };

  const ensureSpace = (neededH) => {
    if (cur.y + neededH > limitY() && cur.items.length > 1) {
      startNewPage();
    }
  };

  if (!turns.length) {
    cur.items.push({
      type: 'text-block',
      role: 'assistant',
      x: padX,
      y: cur.y,
      w: assistantMaxW,
      h: 44,
      lines: ['（这个会话还没有消息记录）'],
    });
    cur.y += 44;
  }

  for (const turn of turns) {
    const isUser = turn.role === 'user';
    const turnHeaderH = 24;
    // 先保证角色标题 + 至少一行内容能同页放下
    ensureSpace(turnHeaderH + 40);

    cur.items.push({
      type: 'turn-header',
      role: turn.role,
      x: padX,
      y: cur.y,
      w: contentWidth,
      h: turnHeaderH,
      author: turn.author,
      timestamp: turn.timestamp,
    });
    cur.y += turnHeaderH + 6;

    const textBoxMaxW = isUser ? userMaxBubbleW - 28 : assistantMaxW - 8;

    for (const seg of turn.segments) {
      if (seg.kind === 'text') {
        const allLines = wrapCanvasText(seg.text, textBoxMaxW, measureBody);
        let offset = 0;
        while (offset < allLines.length) {
          const padV = isUser ? 22 : 8;
          const availLines = Math.max(1, Math.floor((limitY() - cur.y - padV) / lineHeight));
          if (availLines < 2 && offset === 0 && cur.items.length > 1) {
            startNewPage();
            continue;
          }
          const take = Math.min(allLines.length - offset, availLines);
          const chunk = allLines.slice(offset, offset + take);
          offset += take;

          let maxLineW = 0;
          for (const ln of chunk) maxLineW = Math.max(maxLineW, measureBody(ln));
          const boxW = isUser
            ? Math.min(userMaxBubbleW, Math.max(72, Math.ceil(maxLineW) + 28))
            : assistantMaxW;
          const boxH = chunk.length * lineHeight + padV;
          const boxX = isUser ? (logicalWidth - padX - boxW) : padX;

          cur.items.push({
            type: 'text-block',
            role: turn.role,
            x: boxX,
            y: cur.y,
            w: boxW,
            h: boxH,
            lines: chunk,
            padV: isUser ? 11 : 4,
            padH: isUser ? 14 : 0,
          });
          cur.y += boxH + 10;

          if (offset < allLines.length) startNewPage();
        }
        continue;
      }

      if (seg.kind === 'code') {
        const codeW = isUser ? userMaxBubbleW - 24 : assistantMaxW - 24;
        const allLines = wrapCanvasText(seg.code, codeW, measureCode);
        let offset = 0;
        while (offset < allLines.length) {
          const headerH = offset === 0 && seg.lang ? 24 : 8;
          const availLines = Math.max(1, Math.floor((limitY() - cur.y - headerH - 16) / codeLineHeight));
          if (availLines < 2 && cur.items.length > 1) {
            startNewPage();
            continue;
          }
          const take = Math.min(allLines.length - offset, availLines);
          const chunk = allLines.slice(offset, offset + take);
          offset += take;

          const boxW = isUser ? userMaxBubbleW : assistantMaxW;
          const boxH = headerH + chunk.length * codeLineHeight + 14;
          const boxX = isUser ? (logicalWidth - padX - boxW) : padX;

          cur.items.push({
            type: 'code-block',
            x: boxX,
            y: cur.y,
            w: boxW,
            h: boxH,
            lang: offset === take ? seg.lang : '',
            lines: chunk,
          });
          cur.y += boxH + 10;

          if (offset < allLines.length) startNewPage();
        }
        continue;
      }

      if (seg.kind === 'image') {
        const loaded = loadedImages?.get?.(seg.src) || null;
        if (loaded && loaded.width > 0 && loaded.height > 0) {
          const maxImgW = isUser ? Math.min(320, userMaxBubbleW) : Math.min(460, assistantMaxW);
          const maxImgH = 380;
          const ratio = Math.min(maxImgW / loaded.width, maxImgH / loaded.height, 1);
          const drawW = Math.max(48, Math.round(loaded.width * ratio));
          const drawH = Math.max(48, Math.round(loaded.height * ratio));
          ensureSpace(drawH + 12);
          const boxX = isUser ? (logicalWidth - padX - drawW) : padX;
          cur.items.push({
            type: 'image',
            x: boxX,
            y: cur.y,
            w: drawW,
            h: drawH,
            img: loaded.img,
          });
          cur.y += drawH + 10;
        } else {
          const label = `[图片] ${seg.name || '图片'}`;
          const pillW = Math.min(contentWidth, Math.max(120, Math.ceil(measureWidth(label, fontMeta)) + 28));
          const pillH = 32;
          ensureSpace(pillH + 8);
          cur.items.push({
            type: 'pill',
            x: isUser ? (logicalWidth - padX - pillW) : padX,
            y: cur.y,
            w: pillW,
            h: pillH,
            text: label,
          });
          cur.y += pillH + 8;
        }
        continue;
      }

      // tool / file / subagent / card / thinking 统一收成紧凑摘要胶囊
      let summaryText = '';
      if (seg.kind === 'tool') summaryText = `工具：${seg.names.join('、')}`;
      else if (seg.kind === 'file') summaryText = `附件：${seg.label}${seg.meta ? `（${seg.meta}）` : ''}`;
      else if (seg.kind === 'subagent') summaryText = `分身：${seg.label}（${seg.status}）`;
      else if (seg.kind === 'card') summaryText = `卡片：${seg.title}`;
      else if (seg.kind === 'thinking') summaryText = `思考：${seg.text.slice(0, 80)}`;

      if (summaryText) {
        const lines = wrapCanvasText(summaryText, contentWidth - 28, measureWidth);
        const pillH = 14 + lines.length * 19;
        ensureSpace(pillH + 8);
        const pillW = isUser ? Math.min(userMaxBubbleW, contentWidth) : contentWidth;
        cur.items.push({
          type: 'pill',
          x: isUser ? (logicalWidth - padX - pillW) : padX,
          y: cur.y,
          w: pillW,
          h: pillH,
          lines,
          text: lines[0],
        });
        cur.y += pillH + 8;
      }
    }

    cur.y += 10;
  }

  pages.push(cur);

  const totalPages = pages.length;
  return pages.map((p, idx) => {
    const logicalHeight = Math.min(maxLogicalHeight, Math.max(220, p.y + footerHeight));
    const pixelWidth = Math.round(logicalWidth * safeScale);
    const pixelHeight = Math.round(logicalHeight * safeScale);
    return {
      pageNumber: idx + 1,
      totalPages,
      logicalWidth,
      logicalHeight,
      width: pixelWidth,
      height: pixelHeight,
      scale: safeScale,
      items: p.items,
    };
  });
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, radius);
    return;
  }
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function paintPageToCanvas(page, palette, canvas) {
  canvas.width = page.width;
  canvas.height = page.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法获取 Canvas 2D 上下文');

  if (typeof ctx.save === 'function') ctx.save();
  if (typeof ctx.scale === 'function') ctx.scale(page.scale, page.scale);

  // 背景纸面
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, page.logicalWidth, page.logicalHeight);

  const fontBody = '15px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", sans-serif';
  const fontCode = '13px ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace';
  const fontTitle = 'bold 21px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", sans-serif';
  const fontMeta = '12.5px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", sans-serif';
  const fontRole = 'bold 13px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", sans-serif';

  for (const item of page.items) {
    if (item.type === 'doc-header') {
      drawRoundedRect(ctx, item.x, item.y, item.w, item.h, 14);
      ctx.fillStyle = palette.cardBg;
      ctx.fill();
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = palette.text;
      ctx.font = fontTitle;
      item.titleLines.forEach((ln, idx) => {
        ctx.fillText(ln, item.x + 16, item.y + 32 + idx * 28);
      });
      ctx.fillStyle = palette.textSecondary;
      ctx.font = fontMeta;
      ctx.fillText(item.meta, item.x + 16, item.y + item.h - 14);
      continue;
    }

    if (item.type === 'cont-header') {
      ctx.fillStyle = palette.textSecondary;
      ctx.font = fontMeta;
      ctx.fillText(`${item.title}（续）`, item.x, item.y + 18);
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(item.x, item.y + item.h - 4);
      ctx.lineTo(item.x + item.w, item.y + item.h - 4);
      ctx.stroke();
      continue;
    }

    if (item.type === 'turn-header') {
      ctx.font = fontRole;
      ctx.fillStyle = item.role === 'user' ? palette.accent : palette.textSecondary;
      const label = item.timestamp ? `${item.author} · ${item.timestamp}` : item.author;
      if (item.role === 'user') {
        const w = ctx.measureText ? ctx.measureText(label).width : label.length * 8;
        ctx.fillText(label, item.x + item.w - w, item.y + 16);
      } else {
        ctx.fillText(label, item.x, item.y + 16);
      }
      continue;
    }

    if (item.type === 'text-block') {
      if (item.role === 'user') {
        drawRoundedRect(ctx, item.x, item.y, item.w, item.h, 14);
        ctx.fillStyle = palette.userBubbleBg;
        ctx.fill();
        ctx.strokeStyle = palette.userBubbleBorder;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.fillStyle = palette.text;
      ctx.font = fontBody;
      const padH = item.padH || 0;
      const padV = item.padV || 4;
      item.lines.forEach((ln, idx) => {
        ctx.fillText(ln, item.x + padH, item.y + padV + 17 + idx * 23);
      });
      continue;
    }

    if (item.type === 'code-block') {
      drawRoundedRect(ctx, item.x, item.y, item.w, item.h, 10);
      ctx.fillStyle = palette.codeBg;
      ctx.fill();
      ctx.strokeStyle = palette.codeBorder;
      ctx.lineWidth = 1;
      ctx.stroke();

      let textStartY = item.y + 22;
      if (item.lang) {
        ctx.fillStyle = palette.textSecondary;
        ctx.font = fontMeta;
        ctx.fillText(item.lang, item.x + 12, item.y + 18);
        textStartY = item.y + 38;
      }
      ctx.fillStyle = palette.text;
      ctx.font = fontCode;
      item.lines.forEach((ln, idx) => {
        ctx.fillText(ln, item.x + 12, textStartY + idx * 20);
      });
      continue;
    }

    if (item.type === 'image' && item.img) {
      drawRoundedRect(ctx, item.x, item.y, item.w, item.h, 10);
      ctx.fillStyle = palette.cardBg;
      ctx.fill();
      ctx.drawImage(item.img, item.x, item.y, item.w, item.h);
      continue;
    }

    if (item.type === 'pill') {
      drawRoundedRect(ctx, item.x, item.y, item.w, item.h, 8);
      ctx.fillStyle = palette.pillBg;
      ctx.fill();
      ctx.fillStyle = palette.textSecondary;
      ctx.font = fontMeta;
      const lines = Array.isArray(item.lines) ? item.lines : [item.text || ''];
      lines.forEach((ln, idx) => {
        ctx.fillText(ln, item.x + 12, item.y + 20 + idx * 19);
      });
    }
  }

  // 页脚页码
  ctx.fillStyle = palette.textSecondary;
  ctx.font = fontMeta;
  const footText = `第 ${page.pageNumber} / ${page.totalPages} 页 · Hana`;
  const footW = ctx.measureText ? ctx.measureText(footText).width : footText.length * 7;
  ctx.fillText(footText, (page.logicalWidth - footW) / 2, page.logicalHeight - 16);

  if (typeof ctx.restore === 'function') ctx.restore();
}

function encodeCanvasPage(canvas, maxPageBytes) {
  const tryEncode = (mime, quality) => {
    const dataUrl = quality != null ? canvas.toDataURL(mime, quality) : canvas.toDataURL(mime);
    const bytes = base64Bytes(dataUrlToBase64(dataUrl));
    return { dataUrl, mimeType: mime, bytes };
  };

  const png = tryEncode('image/png');
  if (png.bytes <= maxPageBytes) return png;

  const jpgHigh = tryEncode('image/jpeg', 0.88);
  if (jpgHigh.bytes <= maxPageBytes) return jpgHigh;

  return tryEncode('image/jpeg', 0.76);
}

/**
 * 将会话内容渲染为分页 Canvas 2D 长图序列。
 *
 * @param {object} sessionData
 * @param {string} [sessionData.title]
 * @param {string} [sessionData.agentName]
 * @param {any} [sessionData.createdAt]
 * @param {any[]} [sessionData.entries]
 * @param {any[]} [sessionData.rawMessages]
 * @param {object} [options]
 * @param {(w: number, h: number) => any} [options.createCanvas]
 * @param {(dataUrl: string) => Promise<any>} [options.loadImage]
 * @param {Function} [options.fetchImpl]
 * @param {'auto'|'light'|'dark'|string} [options.theme='auto']
 * @param {number} [options.width=DEFAULT_EXPORT_WIDTH]
 * @param {number} [options.scale=DEFAULT_EXPORT_SCALE]
 * @param {number} [options.maxHeight=MAX_CANVAS_PIXEL_HEIGHT]
 * @param {number} [options.maxPageBytes=MAX_EXPORT_PAGE_BYTES]
 * @param {boolean} [options.includeThinking=false]
 * @param {Document|null} [options.document]
 * @param {AbortSignal|null} [options.signal] 取消信号：中止后不再渲染后续页
 * @param {(info: { stage: 'render', current: number, total: number }) => void} [options.onProgress]
 * @returns {Promise<{
 *   pages: Array<{ dataUrl: string, mimeType: string, bytes: number, width: number, height: number, pageNumber: number, totalPages: number }>,
 *   totalPages: number,
 *   width: number,
 *   scale: number,
 * }>}
 */
export async function renderSessionToCanvases(sessionData = {}, {
  createCanvas = null,
  loadImage = defaultLoadImage,
  fetchImpl = globalThis.fetch,
  theme = 'auto',
  width = DEFAULT_EXPORT_WIDTH,
  scale = DEFAULT_EXPORT_SCALE,
  maxHeight = MAX_CANVAS_PIXEL_HEIGHT,
  maxPageBytes = MAX_EXPORT_PAGE_BYTES,
  includeThinking = false,
  document: doc = globalThis.document || null,
  signal = null,
  onProgress = null,
} = {}) {
  const canvasFactory = typeof createCanvas === 'function'
    ? createCanvas
    : (w, h) => {
        if (!doc || typeof doc.createElement !== 'function') {
          throw new TypeError('renderSessionToCanvases requires { document } or { createCanvas }');
        }
        const c = doc.createElement('canvas');
        c.width = w;
        c.height = h;
        return c;
      };

  const title = String(sessionData.title || '').trim() || '会话记录';
  const agentName = String(sessionData.agentName || '').trim() || 'Hana';
  const turns = normalizeSessionEntries({
    entries: sessionData.entries,
    rawMessages: sessionData.rawMessages,
    agentName,
    includeThinking,
  });

  throwIfAborted(signal);
  const loadedImages = await resolveSessionImages(turns, { fetchImpl, loadImage, signal });
  throwIfAborted(signal);
  const palette = resolveExportPalette(theme, doc);

  // 先用探测 canvas 取得精确字体测量函数；它只在布局期间需要，布局算完就释放
  const probeCanvas = canvasFactory(10, 10);
  let layoutPages;
  try {
    const probeCtx = probeCanvas.getContext('2d');
    const measureWidth = (text, font) => {
      if (!probeCtx || typeof probeCtx.measureText !== 'function') return String(text || '').length * 8;
      if (font) probeCtx.font = font;
      return probeCtx.measureText(String(text || '')).width;
    };

    layoutPages = layoutSessionPages({
      title,
      agentName,
      createdAt: sessionData.createdAt,
      turns,
      measureWidth,
      width,
      scale,
      maxHeight,
      loadedImages,
    });
  } finally {
    releaseCanvas(probeCanvas);
  }

  const pages = [];
  for (let i = 0; i < layoutPages.length; i += 1) {
    throwIfAborted(signal);
    const layout = layoutPages[i];
    const canvas = canvasFactory(layout.width, layout.height);
    let encoded;
    try {
      paintPageToCanvas(layout, palette, canvas);
      // 编码结果与尺寸在释放前取出，页对象不再持有画布
      encoded = encodeCanvasPage(canvas, maxPageBytes);
    } finally {
      // 成功与编码异常都要把尺寸归零，否则内存峰值会随页数累加
      releaseCanvas(canvas);
    }
    pages.push({
      dataUrl: encoded.dataUrl,
      mimeType: encoded.mimeType,
      bytes: encoded.bytes,
      width: layout.width,
      height: layout.height,
      pageNumber: layout.pageNumber,
      totalPages: layout.totalPages,
    });
    onProgress?.({ stage: 'render', current: i + 1, total: layoutPages.length });

    if (i + 1 < layoutPages.length) {
      // 页间让出一轮事件循环：真实 UI 的关闭事件才有机会插进来把 signal 置为 aborted
      /** @type {Promise<void>} */
      const yielded = new Promise((resolve) => setTimeout(resolve, 0));
      await yielded;
      throwIfAborted(signal);
    }
  }

  return {
    pages,
    totalPages: pages.length,
    width: Math.round(width * scale),
    scale,
  };
}

function triggerBrowserDataUrlDownload(doc, dataUrl, filename) {
  if (!doc || typeof doc.createElement !== 'function') {
    return { ok: false, error: 'unsupported' };
  }
  const anchor = doc.createElement('a');
  anchor.href = dataUrl;
  anchor.download = filename;
  anchor.style.display = 'none';
  doc.body?.appendChild?.(anchor);
  try {
    anchor.click?.();
  } finally {
    anchor.parentNode?.removeChild?.(anchor);
  }
  return { ok: true, filename };
}

/**
 * 渲染并导出分页长图（APK 走 nativeBridge.saveImage / imageSaver；浏览器走 <a download>）。
 *
 * @param {object} options
 * @param {any} [options.sessionData]
 * @param {any[]} [options.pages] 可传入已渲染好的 pages 跳过重复渲染
 * @param {{ save: (item: { src: string, alt?: string }) => Promise<any> }|null} [options.imageSaver]
 * @param {any} [options.nativeBridge]
 * @param {Document|null} [options.document]
 * @param {(msg: string, opts?: { level?: 'info'|'error' }) => void} [options.flash]
 * @param {(info: { stage: 'render'|'save', current: number, total: number }) => void} [options.onProgress]
 * @param {(w: number, h: number) => any} [options.createCanvas]
 * @param {(dataUrl: string) => Promise<any>} [options.loadImage]
 * @param {Function} [options.fetchImpl]
 * @param {string} [options.theme]
 * @param {number} [options.width]
 * @param {number} [options.scale]
 * @param {number} [options.maxHeight]
 * @param {number} [options.maxPageBytes]
 * @param {AbortSignal|null} [options.signal] 取消信号：中止后不再开始下一页保存
 */
export async function exportSessionLongImages({
  sessionData = {},
  pages: preRenderedPages = null,
  imageSaver = null,
  nativeBridge = null,
  document: doc = globalThis.document || null,
  flash = null,
  onProgress = null,
  createCanvas = null,
  loadImage = defaultLoadImage,
  fetchImpl = globalThis.fetch,
  theme = 'auto',
  width = DEFAULT_EXPORT_WIDTH,
  scale = DEFAULT_EXPORT_SCALE,
  maxHeight = MAX_CANVAS_PIXEL_HEIGHT,
  maxPageBytes = MAX_EXPORT_PAGE_BYTES,
  signal = null,
} = {}) {
  // 开始前已取消：一页都不发，也不报成导出失败
  if (signal?.aborted) {
    return {
      ok: false,
      savedCount: 0,
      totalPages: Array.isArray(preRenderedPages) ? preRenderedPages.length : 0,
      results: [],
      cancelled: true,
      error: '导出已取消',
    };
  }
  let rendered;
  try {
    rendered = Array.isArray(preRenderedPages) && preRenderedPages.length
      ? { pages: preRenderedPages, totalPages: preRenderedPages.length }
      : await renderSessionToCanvases(sessionData, {
          createCanvas,
          loadImage,
          fetchImpl,
          theme,
          width,
          scale,
          maxHeight,
          maxPageBytes,
          document: doc,
          signal,
          onProgress,
        });
  } catch (err) {
    // 渲染阶段被取消当成终止态回报，而不是抛给点击处理链路
    if (isAbortError(err) || signal?.aborted) {
      return { ok: false, savedCount: 0, totalPages: 0, results: [], cancelled: true, error: '导出已取消' };
    }
    throw err;
  }

  const pages = rendered.pages;
  const total = pages.length;
  const baseTitle = sanitizeFilenameBase(sessionData?.title, 'hana-session');
  const inShell = isNativeShell(nativeBridge, doc);
  const results = [];
  let savedCount = 0;
  let cancelled = false;

  for (let i = 0; i < pages.length; i += 1) {
    // 取消后不再开始下一页保存；已经发出的原生保存无法撤回，只能等它回执
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    const page = pages[i];
    const suffix = total > 1 ? `-p${i + 1}` : '';
    const filename = imageFilename({ name: `${baseTitle}${suffix}`, mime: page.mimeType });
    onProgress?.({ stage: 'save', current: i + 1, total });

    let res;
    if (inShell) {
      if (typeof nativeBridge?.saveImage === 'function') {
        res = await nativeBridge.saveImage(page.dataUrl, filename);
      } else if (typeof imageSaver?.save === 'function') {
        res = await imageSaver.save({ src: page.dataUrl, alt: filename });
      } else {
        res = { ok: false, error: 'unsupported' };
      }
    } else if (doc && typeof doc.createElement === 'function') {
      res = triggerBrowserDataUrlDownload(doc, page.dataUrl, filename);
    } else if (typeof imageSaver?.save === 'function') {
      res = await imageSaver.save({ src: page.dataUrl, alt: filename });
    } else {
      res = { ok: false, error: 'unsupported' };
    }

    results.push({ pageNumber: i + 1, filename, ...res });
    if (res && res.ok) savedCount += 1;
  }

  if (cancelled || signal?.aborted) {
    return { ok: false, savedCount, totalPages: total, results, cancelled: true, error: '导出已取消' };
  }

  if (savedCount === total && total > 0) {
    flash?.(inShell ? `已保存 ${total} 张长图到相册` : `已导出 ${total} 张长图`, { level: 'info' });
    return { ok: true, savedCount, totalPages: total, results };
  }

  const errMsg = savedCount > 0
    ? `仅完成 ${savedCount}/${total} 张长图保存`
    : '长图导出失败，请稍后重试';
  flash?.(errMsg, { level: 'error' });
  return { ok: false, savedCount, totalPages: total, results, error: errMsg };
}
