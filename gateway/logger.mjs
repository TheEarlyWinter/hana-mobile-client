/**
 * 网关结构化日志：JSON Lines、按天滚、按大小切段、字段白名单 + 脱敏。
 *
 * 设计约束（出问题时 agent 要靠它自己查清发生了什么）：
 *   - 每条记录一行 JSON，字段固定；未知字段一律丢弃（顺带保证不把请求/响应正文写进来，
 *     WS 帧正文只有显式开了 HANA_GW_LOG_WS_BODY 才会走 `body` 字段）；
 *   - 文件名 `gateway-YYYY-MM-DD.jsonl`（本地时区），单文件超过 maxBytes（默认 5MB）就
 *     顺延到 `gateway-YYYY-MM-DD.1.jsonl`、`.2` …：序号只增不减，所以「谁更旧」看文件名
 *     就能判，不依赖 mtime；前缀可换（`prefix`），WS 帧日志用 `ws-frames` 单独成流，
 *     容量/保留份数参数共用一套；
 *   - 上限是「目录级事实」：目录里只保留最近 keepFiles 份（默认 5）、且总字节不超过
 *     maxBytes × keepFiles（默认 25MB）。裁剪看的是目录里所有同类文件的实际总字节数，
 *     不是本进程自己记了多少 —— 两个网关共用同一个 HANA_GATEWAY_LOG_DIR（真网关与测试网关
 *     会混在一起）时，谁滚动谁把整个目录裁到上限，不会各留一套变成 N 倍；
 *   - 段名不带 pid（外部脚本按 `<prefix>-YYYY-MM-DD[.n].jsonl` 读，格式不能动），所以「新段」
 *     用 `O_CREAT|O_EXCL`（open 'wx'）占位：占不到（EEXIST）就顺延序号，两个进程不会挑中同一段名；
 *     重启接手当天最后一段时它已经存在、占不住位，这种段按「共用段」处理 —— 每次落盘前重新
 *     stat 真实大小，不靠内存记账，所以单文件上限对它也成立（并发边界上最多各自多写一批）；
 *   - 上限靠「写之前记账 + 滚动/跨天/写满一个 maxBytes 时扫一次目录」维持，不是每个请求都扫；
 *     多进程同时写时，两次裁剪之间目录会暂时超出上限，最多超出「各进程正在写的那一段」之和，
 *     下一次裁剪即回落。要绝对封顶只能跨进程加锁，那会在崩溃/强杀后留下死锁，故不做；
 *   - 清理只碰自己命名规则的文件，绝不碰目录里的其它东西；正在写的那一份永远不删；
 *   - 轮转判断是「已知字节数累加 + 阈值比较」，阈值内不 stat：只有进程启动后第一次写到
 *     某一天（扫一次目录找当天最新段，并顺带按份数清一次）、以及碰到缓存里没有的文件时才 stat；
 *   - 删除失败的旧文件留到下一轮滚动再试，不影响当前这一批写入；
 *   - 写盘失败不影响请求：`log()` 永不抛，失败只在 stderr 留一行；
 *   - 任何字段值写出前都过一遍脱敏：Bearer 令牌、`?token=` 片段、header 形式的
 *     cookie/token/password/secret 值、卡片短时令牌。
 *
 * 同一 tick 内的多次 `log()` 会合并成一次 append（顺序保持不变），避免每个请求
 * 都触发一次写盘。
 */

import defaultFs from 'node:fs/promises';
import path from 'node:path';

const LEVELS = new Set(['info', 'warn', 'error']);
const KINDS = new Set(['http', 'ws', 'lifecycle']);
const WS_EVENTS = new Set(['open', 'close', 'error', 'frame']);
const LIFECYCLE_EVENTS = new Set(['start', 'stop', 'config']);

/**
 * 单文件上限与保留份数：两者相乘就是日志目录的硬上限（默认 5 × 5MB = 25MB）。
 * 「目录」是实义：裁剪按目录里所有同类文件的实际总字节数算，不按单个实例写了多少。
 */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_KEEP_FILES = 5;
/** 额外的按天保留期：闲置时把很久以前的日志清掉，正常写入时份数上限先生效。 */
const DEFAULT_RETENTION_DAYS = 14;
/** 占位新段最多顺延这么多个序号：全被别的进程占满就退回不占位（宁可撞名也不能丢日志）。 */
const CLAIM_TRIES = 32;
const TEXT_MAX = 300;
/**
 * 帧正文上限（字符）：一帧可能带内联图片（base64 几十 MB），整段写进日志既没用也写不动。
 * 导出给 websocket-proxy 用 —— 它在解析那一侧先截断，免得脱敏正则去扫几十 MB 的字符串。
 */
export const WS_FRAME_BODY_MAX = 2048;
const REDACTED = '[redacted]';

/** 只认自己写出来的文件名（`<prefix>-YYYY-MM-DD[.n].jsonl`）；`prune()` 也只按这个规则删。 */
function makeLogFileRe(prefix) {
  const escaped = String(prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}-(\\d{4})-(\\d{2})-(\\d{2})(?:\\.(\\d+))?\\.jsonl$`);
}

/**
 * 脱敏规则按顺序执行；替换完再跑一遍，覆盖 `cookie=token=...` 这类嵌套写法。
 * 目标不是完美解析，而是保证常见泄露形态（URL、header 转储、错误消息）不落盘。
 */
const REDACT_RULES = [
  [/\bBearer\s+[^\s,;]+/gi, `Bearer ${REDACTED}`],
  [
    /("(?:authorization|set-cookie|cookie|token|password|secret)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    `$1"${REDACTED}"`,
  ],
  [
    /([?&](?:access_token|refresh_token|api[-_]?key|token|password|passwd|secret|auth|key|code)=)[^&#\s]*/gi,
    `$1${REDACTED}`,
  ],
  // header/键值形式：值取到行尾（cookie 可能有多段、authorization 可能带 Basic 等 scheme）。
  [
    /(\b(?:authorization|set-cookie|cookie|access[-_]?token|refresh[-_]?token|api[-_]?key|token|password|passwd|secret|auth)\s*[=:]\s*)[^\r\n]*/gi,
    `$1${REDACTED}`,
  ],
  // 卡片短时令牌（card-host 的 t_<43 位 base64url>）也不该出现在日志里。
  [/\bt_[A-Za-z0-9_-]{43}\b/g, `t_${REDACTED}`],
];

function redactText(value) {
  let text = String(value);
  for (let pass = 0; pass < 2; pass += 1) {
    for (const [pattern, replacement] of REDACT_RULES) {
      text = text.replace(pattern, replacement);
    }
  }
  return text;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** ISO 8601，带本地时区偏移（例如 2026-11-05T17:14:00.000+08:00）。 */
function formatTimestamp(date) {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}` +
    `.${String(date.getMilliseconds()).padStart(3, '0')}${offset}`
  );
}

/** 本地日期键 `YYYY-MM-DD`，同时用于文件名和保留期比较。 */
function dateKeyOf(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function toDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/** HTTP 日志只留 pathname：query 里经常有令牌，且对定位问题没有额外价值。 */
function stripQuery(rawPath) {
  const value = String(rawPath);
  if (!value) return value;
  const looksAbsolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value);
  if (!looksAbsolute && !value.startsWith('/')) {
    return value.split('?')[0].split('#')[0];
  }
  try {
    return new URL(value, 'http://gateway.local').pathname || '/';
  } catch {
    return value.split('?')[0].split('#')[0];
  }
}

function oneLineText(value) {
  return String(value)
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function segmentName(prefix, dateKey, index) {
  return index === 0
    ? `${prefix}-${dateKey}.jsonl`
    : `${prefix}-${dateKey}.${index}.jsonl`;
}

/**
 * @param {{
 *   dir?: string,
 *   prefix?: string,
 *   now?: () => Date,
 *   retentionDays?: number,
 *   maxBytes?: number,
 *   keepFiles?: number,
 *   fs?: typeof import('node:fs/promises'),
 * }} options
 */
export function createLogger(options = {}) {
  const fs = options.fs || defaultFs;
  const dir = path.resolve(String(options.dir || path.join('gateway', 'logs')));
  /**
   * 文件名前缀，默认 `gateway`。WS 帧日志用 `ws-frames` 单独一条流：帧量远大于请求量，
   * 混在一起会把请求记录挤出保留窗口。两边的容量/保留份数参数是同一套。
   */
  const prefix =
    typeof options.prefix === 'string' && options.prefix.trim() ? options.prefix.trim() : 'gateway';
  const fileRe = makeLogFileRe(prefix);
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const retentionDays =
    Number.isFinite(options.retentionDays) && options.retentionDays >= 0
      ? Math.floor(options.retentionDays)
      : DEFAULT_RETENTION_DAYS;
  const maxBytes =
    Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_BYTES;
  const keepFiles =
    Number.isFinite(options.keepFiles) && options.keepFiles > 0
      ? Math.floor(options.keepFiles)
      : DEFAULT_KEEP_FILES;

  /** @type {{ dateKey: string, line: string }[]} */
  let pending = [];
  let flushScheduled = false;
  let writing = Promise.resolve();
  let dirReady = false;

  /** 已写文件的字节数（累加记账）：阈内判断只看它，不做 stat。 */
  const sizes = new Map();
  /** 当天当前使用的段 (dateKey -> { index, file })：序号只增，避免重启后回到写满的 base。 */
  const active = new Map();
  /** 有段滚动过就置位，落盘后按目录总量裁一次；扫目录不会发生在每个请求上。 */
  let needPrune = false;
  /**
   * 大小不可信的段：重启后接手的那一份（不是本进程占位出来的，别的进程可能也在追加）。
   * 对这些段每次都重新 stat；自己占位出来的段照旧靠 sizes 记账。
   */
  const shared = new Set();
  /** 自上次扫目录以来本进程写出的字节数：够一个 maxBytes 就再核一次目录总量。 */
  let bytesSinceScan = 0;

  function reportFailure(err) {
    // 只有这一行；不把失败批次的内容再打一遍（里面可能本来就有敏感信息）。
    // stderr 本身出问题也不能反过来影响请求，所以这里再兜一层。
    try {
      const message = err && err.message ? err.message : String(err);
      console.error(`[gateway-log] write failed: ${message}`);
    } catch {
      // ignore
    }
  }

  async function ensureDir() {
    if (dirReady) return;
    await fs.mkdir(dir, { recursive: true });
    dirReady = true;
  }

  async function statSize(file) {
    try {
      const stat = await fs.stat(file);
      return Number(stat && stat.size) || 0;
    } catch {
      return 0;
    }
  }

  /**
   * 写路径上的字节记账：
   *   - 本进程占位出来的段：只看内存里的累加值，阈内不 stat；
   *   - `shared` 里的段（重启接手、可能有两个进程在追加）：每次都重新 stat 真实大小，
   *     否则两边都以为还有余量，单文件上限就没人守了。
   * `fresh` 是本批已经重新 stat 过的文件，避免同一批里每行都 stat 一次。
   */
  async function writeSizeOf(file, fresh) {
    if (fresh && fresh.has(file)) return sizes.get(file) || 0;
    if (!sizes.has(file) || shared.has(file)) {
      const size = await statSize(file);
      sizes.set(file, size);
      if (fresh) fresh.add(file);
      return size;
    }
    return sizes.get(file);
  }

  /**
   * 用 `O_CREAT|O_EXCL`（open 'wx'）占住一个段名。
   * true = 占到了（文件已建出来，0 字节）；false = 名字已被别的进程占用（该顺延）；
   * null = 这套 fs 不支持/报了个不相干的错 —— 不去猜，按没有下标前的老办法直接写。
   */
  async function claimSegment(file) {
    if (typeof fs.open !== 'function') return null;
    let handle = null;
    try {
      handle = await fs.open(file, 'wx');
      return true;
    } catch (err) {
      return err && err.code === 'EEXIST' ? false : null;
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // 关不掉也不影响后续 append；不把日志写盘的事搞得更糟。
        }
      }
    }
  }

  /** 从 fromIndex 起找一个能占住的段名；占不到（fs 不支持占位）就先用 fromIndex 本名。 */
  async function openSegment(dateKey, fromIndex) {
    for (let attempt = 0; attempt < CLAIM_TRIES; attempt += 1) {
      const index = fromIndex + attempt;
      const file = path.join(dir, segmentName(prefix, dateKey, index));
      const claimed = await claimSegment(file);
      if (claimed === false) continue;
      // 刚建出来的空段不用再 stat；占不到位时保持原样，让 writeSizeOf 自己看磁盘。
      if (claimed === true) sizes.set(file, 0);
      shared.delete(file);
      return { index, file };
    }
    const file = path.join(dir, segmentName(prefix, dateKey, fromIndex + CLAIM_TRIES));
    shared.delete(file);
    return { index: fromIndex + CLAIM_TRIES, file };
  }

  /** 目录里符合自己命名规则的文件；顺序未定，调用方自己排。 */
  async function readLogFiles() {
    let names;
    try {
      names = await fs.readdir(dir);
    } catch (err) {
      // 目录还没建出来是正常状态（第一次启动）；其它错误留一行提示。
      if (err && err.code !== 'ENOENT') reportFailure(err);
      return [];
    }
    const files = [];
    for (const name of names) {
      const match = fileRe.exec(String(name));
      if (!match) continue;
      files.push({
        name: String(name),
        file: path.join(dir, String(name)),
        dateKey: `${match[1]}-${match[2]}-${match[3]}`,
        index: match[4] === undefined ? 0 : Number(match[4]),
      });
    }
    return files;
  }

  /**
   * 进程内第一次写某一天：找当天已存在的最新段。
   *   - 它还有空间就接着写（重启不会另起一段白占一份保留额度）；
   *   - 已经写满就从它的下一个序号开始（绝不回头写更旧的序号：那会让文件名顺序变歧义）。
   * 只有这里会扫一次目录，之后全靠内存里的 active。
   *
   * 接手的那一段已经存在，占不住位（别的进程也可能接手同一段），所以标成 shared：
   * 对它的字节数不再信内存记账。新段则用 O_EXCL 占位，抢不到就顺延序号。
   *
   * 跨天第一次写也顺手置 needPrune：低流量时一天只有一份小的、永远碰不到 5MB 滚动，
   * 不在这里清就会一天攒一份，份数上限变成空文。
   */
  async function ensureActiveFile(dateKey, bytes, fresh) {
    const known = active.get(dateKey);
    if (known) return known;

    let state = null;
    const sameDay = (await readLogFiles()).filter((item) => item.dateKey === dateKey);
    if (sameDay.length > 0) {
      sameDay.sort((a, b) => a.index - b.index);
      const last = sameDay[sameDay.length - 1];
      const size = await writeSizeOf(last.file, fresh);
      if (size === 0 || size + bytes <= maxBytes) {
        state = { index: last.index, file: last.file };
        shared.add(last.file);
      } else {
        state = await openSegment(dateKey, last.index + 1);
      }
    } else {
      state = await openSegment(dateKey, 0);
    }

    active.set(dateKey, state);
    needPrune = true;
    return state;
  }

  /**
   * 选当天的写入段：
   *   - 空段/不存在直接用（即使这一批比 maxBytes 还大，也不能丢）；
   *   - 放不下就顺延到下一段（新段名靠占位定，不靠猜），并把 needPrune 置位。
   */
  async function pickFile(dateKey, bytes, reserved, fresh) {
    const state = await ensureActiveFile(dateKey, bytes, fresh);
    for (;;) {
      const used = (await writeSizeOf(state.file, fresh)) + (reserved.get(state.file) || 0);
      if (used === 0 || used + bytes <= maxBytes) return state.file;
      const next = await openSegment(dateKey, state.index + 1);
      state.index = next.index;
      state.file = next.file;
      needPrune = true;
    }
  }

  async function appendChunk(file, data, bytes) {
    await fs.appendFile(file, data, 'utf8');
    sizes.set(file, (sizes.get(file) || 0) + bytes);
    bytesSinceScan += bytes;
  }

  async function writeBatch(items) {
    await ensureDir();
    // 同一批里也要按 maxBytes 切段：先记账再落盘，避免把整批都塞进同一个文件。
    const reserved = new Map();
    /** 本批已经重新 stat 过的共用段：同一批里不重复 stat。 */
    const fresh = new Set();
    let cursor = 0;
    while (cursor < items.length) {
      const { dateKey } = items[cursor];
      let file = null;
      let lines = [];
      let bytes = 0;
      while (cursor < items.length && items[cursor].dateKey === dateKey) {
        const { line } = items[cursor];
        const lineBytes = Buffer.byteLength(line, 'utf8');
        const target = await pickFile(dateKey, lineBytes, reserved, fresh);
        if (file && target !== file) {
          await appendChunk(file, lines.join(''), bytes);
          reserved.delete(file);
          lines = [];
          bytes = 0;
        }
        file = target;
        lines.push(line);
        bytes += lineBytes;
        reserved.set(file, (reserved.get(file) || 0) + lineBytes);
        cursor += 1;
      }
      if (file) await appendChunk(file, lines.join(''), bytes);
    }
    // 滚动/跨天/自己写满一个 maxBytes 才核一次目录总量，不是每批都扫（5MB 一次，代价可忽略）。
    // 上限是目录级事实：扫的是整个目录，不是本进程写了多少。
    if (needPrune || bytesSinceScan >= maxBytes) {
      needPrune = false;
      bytesSinceScan = 0;
      await pruneToLimits();
    }
  }

  function enqueuePending() {
    if (pending.length === 0) return writing;
    const batch = pending;
    pending = [];
    writing = writing.then(() => writeBatch(batch)).catch(reportFailure);
    return writing;
  }

  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      enqueuePending();
    });
  }

  function putText(record, key, raw, { oneLine = false, max = 0 } = {}) {
    if (raw === undefined || raw === null) return;
    let text = typeof raw === 'string' ? raw : String(raw);
    if (oneLine) text = oneLineText(text);
    text = redactText(text);
    if (max > 0) text = Array.from(text).slice(0, max).join('');
    if (text === '') return;
    record[key] = text;
  }

  function putNumber(record, key, raw) {
    if (raw === undefined || raw === null || raw === '') return;
    const value = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(value)) return;
    record[key] = Math.round(value);
  }

  function buildRecord(entry, date) {
    const level = LEVELS.has(entry.level) ? entry.level : 'info';
    const kind = KINDS.has(entry.kind) ? entry.kind : 'lifecycle';
    const record = { ts: formatTimestamp(date), level, kind };

    if (kind === 'http') {
      putText(record, 'method', entry.method);
      if (entry.path !== undefined && entry.path !== null && entry.path !== '') {
        putText(record, 'path', stripQuery(entry.path));
      }
      putNumber(record, 'status', entry.status);
      putNumber(record, 'ms', entry.ms);
      // 诊断用：实际下发字节（压缩后）与上游那一跳自己的耗时。
      // ms 明显大于 upstreamMs 就说明慢在「发给客户端」，反之慢在上游。
      putNumber(record, 'bytes', entry.bytes);
      putNumber(record, 'upstreamMs', entry.upstreamMs);
      putText(record, 'requestId', entry.requestId);
      // 客户端地址：手机与记录本机请求混在一起时，靠它分清这条是谁打的（原来只在 console 里）。
      putText(record, 'ip', entry.ip);
    } else if (kind === 'ws') {
      if (WS_EVENTS.has(entry.event)) record.event = entry.event;
      putNumber(record, 'ms', entry.ms);
      putNumber(record, 'code', entry.code);
      putText(record, 'path', entry.path);
      // 帧记录（event: 'frame'）：只留方向/帧类型/字节数/会话前缀，正文默认不落盘。
      putText(record, 'dir', entry.dir);
      putText(record, 'op', entry.op);
      putNumber(record, 'bytes', entry.bytes);
      putNumber(record, 'cont', entry.cont);
      putText(record, 'msg', entry.msg);
      putText(record, 'session', entry.session);
      putText(record, 'body', entry.body, { oneLine: true, max: WS_FRAME_BODY_MAX });
    } else {
      if (LIFECYCLE_EVENTS.has(entry.event)) record.event = entry.event;
      // port/pid 用来分辨某行是哪个网关实例写的（真网关与测试网关日志一旦混在一起，没有这两个字段很难认）。
      putNumber(record, 'port', entry.port);
      putNumber(record, 'pid', entry.pid);
      putText(record, 'detail', entry.detail, { oneLine: true, max: TEXT_MAX });
    }

    // 错误字段不分 kind：HTTP 5xx 和 WS error 都要能按 errorCode 查。
    putText(record, 'errorCode', entry.errorCode);
    putText(record, 'error', entry.error, { oneLine: true, max: TEXT_MAX });
    return record;
  }

  /** 永不抛：解析/脱敏/排队任何一步出错都只回落到 stderr 一行。 */
  function log(entry) {
    try {
      const date = toDate(now());
      const record = buildRecord(entry && typeof entry === 'object' ? entry : {}, date);
      pending.push({ dateKey: dateKeyOf(date), line: `${JSON.stringify(record)}\n` });
      scheduleFlush();
    } catch (err) {
      reportFailure(err);
    }
  }

  /** 把当前缓冲写掉；返回的 Promise 不会 reject，失败已经回落到 stderr。 */
  async function flush() {
    await enqueuePending();
  }

  /** 删除超过 retentionDays 的日志；只动本前缀的 `<prefix>-YYYY-MM-DD[.n].jsonl`。 */
  async function pruneByAge() {
    let removed = 0;
    const files = await readLogFiles();

    const cutoff = new Date(toDate(now()).getTime());
    cutoff.setHours(0, 0, 0, 0);
    cutoff.setDate(cutoff.getDate() - retentionDays);
    const cutoffKey = dateKeyOf(cutoff);

    for (const item of files) {
      if (item.dateKey >= cutoffKey) continue;
      try {
        await fs.unlink(item.file);
        sizes.delete(item.file);
        shared.delete(item.file);
        removed += 1;
      } catch {
        // 单个文件删不掉（被占用等）不影响其它文件，也不影响网关运行。
      }
    }
    return removed;
  }

  /**
   * 把整个目录裁到上限以内 —— 两项上限都是目录级事实，不是本进程记了多少：
   *   - 份数：目录里只留最近 keepFiles 份；
   *   - 字节：目录总字节不超过 maxBytes × keepFiles（默认 25MB）。
   * 「最近」按文件名里的 (日期, 序号) 判，不看 mtime —— 序号只增不减，重启/并发写得乱也不会误删最新的。
   *
   * 字节数一律按磁盘实际大小算：本进程自己的段用内存记账（滚动后刚做过 append，值是准的），
   * 别的进程的段一律 stat —— 别的进程往它们的段里写了什么，本进程的 sizes 里根本没有。
   * 正在写的那一份永远跳过；最新那份也跳过（它是某个进程正在写的概率最高，删了会被立刻重建）。
   *
   * 预算遇到「单份就比 maxBytes 还大」（一条记录比阈值还长，切不开）时按「最大那份 × keepFiles」放宽：
   * 这种段合法地超额，而份数保留的都是同量级文件，为了凑字节数把份数删到 1 以下只会丢日志。
   */
  async function pruneToLimits() {
    const files = await readLogFiles();
    if (files.length === 0) return 0;

    let total = 0;
    let largest = 0;
    for (const item of files) {
      const size = sizes.has(item.file) ? sizes.get(item.file) || 0 : await statSize(item.file);
      item.size = size;
      total += size;
      if (size > largest) largest = size;
    }
    const budget = Math.max(maxBytes * keepFiles, largest * keepFiles);

    if (files.length <= keepFiles && total <= budget) return 0;

    const writing = new Set([...active.values()].map((state) => path.resolve(state.file)));
    files.sort((a, b) => {
      if (a.dateKey !== b.dateKey) return a.dateKey < b.dateKey ? -1 : 1;
      return a.index - b.index;
    });
    const newest = path.resolve(files[files.length - 1].file);

    let remaining = files.length;
    let removed = 0;
    for (const item of files) {
      if (remaining <= keepFiles && total <= budget) break;
      const resolved = path.resolve(item.file);
      if (writing.has(resolved) || resolved === newest) continue;
      try {
        await fs.unlink(item.file);
        sizes.delete(item.file);
        shared.delete(item.file);
        remaining -= 1;
        total -= item.size;
        removed += 1;
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          // 别的进程刚刚已经删掉了：按删掉算，否则为了凑数会多删还活着的段。
          sizes.delete(item.file);
          shared.delete(item.file);
          remaining -= 1;
          total -= item.size;
          continue;
        }
        // 被占用等其它原因删不掉：留到下一轮再试，不影响当前写入。
      }
    }
    return removed;
  }

  /** 启动时清一次：先按天，再按目录总量（份数 × 单文件上限保证磁盘不会被写满）。永不 reject。 */
  async function prune() {
    const byAge = await pruneByAge();
    const byLimits = await pruneToLimits();
    return byAge + byLimits;
  }

  return { log, flush, prune };
}
