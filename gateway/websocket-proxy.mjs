/**
 * WebSocket 反向代理：裸 socket 中继 + 可选帧日志。
 *
 * 帧日志（HANA_GW_LOG_WS=1）只记元数据：方向、帧类型、字节数、会话 id 前缀；帧正文要
 * 另开 HANA_GW_LOG_WS_BODY=1 才写（含用户输入，排障专用），见 describeFrame。
 *
 * 同一个帧扫描器还兼一份「会话活动」嗤探（`onSessionActivity`，见 describeSessionChange）：
 * 上游帧里一出现「这个会话有新轮次」就把它的尾部快照作废，不然用户从列表再点开同一条
 * 会话会拿到旧快照（“少一条回复”）。两个用途共用一份帧边界记账，不各写一份。
 *
 * 生命周期要点（都是踩过的坑）：
 *   - 客户端可能在鉴权 await 期间就断开：监听必须在 await 之前挂上；
 *   - 升级后的 socket 是半开双工，客户端发 FIN 只触发 'end'，光等 'close' 赶不上；
 *   - 上游连不上 / 迟迟不回 101 时，必须超时收尾，不能把客户端 socket 挂到天荒地老；
 *   - 双端收尾走同一条幂等路径，避免一端清了两端没收。
 *
 * 来源校验（isAllowedGatewayOrigin）由调用方注入：它是网关级策略，HTTP 与 WS 必须
 * 用同一个实现，不能在这里再写一份。
 */

import net from 'node:net';
import { LOG_WS_BODY, UPSTREAM, WS_UPSTREAM_TIMEOUT_MS } from './config.mjs';
import { WS_FRAME_BODY_MAX } from './logger.mjs';
import { isCallWsPath, isWsPath, stripHopByHopHeaders } from './security-policy.mjs';
import { createSessionConnectionRegistry } from './session-connections.mjs';
import {
  checkReadAuth,
  isLocalAuthEnabled,
  redactUrlForLog,
  resolveLocalUpstreamBearer,
  upstreamHeaders,
} from './upstream-access.mjs';

/** 握手 HTTP 头上限，和 Node 默认的 16KB 保持同一量级；超限直接安全拒绝。 */
const MAX_HANDSHAKE_BYTES = 16 * 1024;
/** 只扫帧开头这么多字符找 type/sessionId：元数据都在前面，一帧可能带几十 MB 的 base64 图片。 */
const FRAME_HEAD_SCAN = 4096;
/** 单帧超过这么多字节就不记：只跳掉它的剩余字节，保证后续帧边界不错位。 */
const FRAME_LOG_MAX_BYTES = 8_000_000;
/** 拒绝响应写完后的收尾窗口：升级过的 socket 已没有 HTTP 层超时，对端不发 FIN 就会一直挂着。 */
const REJECT_LINGER_MS = 5_000;
/** 会话 id 只留前几位：能分清是哪条会话就行，不必把完整 id 写进日志。 */
const SESSION_PREFIX_CHARS = 8;

/**
 * 一帧要记什么：方向、帧类型、字节数、会话前缀；正文默认不记（HANA_GW_LOG_WS_BODY=1 才写）。
 *
 * 为什么要摘 type/sessionId：光有字节数分不清「这帧是 prompt 还是 text_delta」，但也不能
 * JSON.parse —— 帧里可能内联图片（base64 几十 MB），在开头 4KB 里用正则找两个字段就够。
 * 正文在这里就截到上限：截断后再脱敏，不拿脱敏正则去扫几十 MB 的字符串。
 *
 * `payload` **不要求是整帧**：扫描器为了不复制几十 MB 的正文，只把开头一段交进来，
 * 真实字节数用 `bytes` 另外给（缺省就是 payload.length —— 单测直接传整帧时不用管它）。
 *
 * @param {{
 *   dir: 'c2s' | 's2c',
 *   op: 'text' | 'binary',
 *   payload: Buffer,
 *   bytes?: number,
 *   fin: boolean,
 *   withBody?: boolean,
 * }} frame
 * @returns {object} 结构化日志条目（kind: 'ws', event: 'frame'）
 */
export function describeFrame({ dir, op, payload, bytes = payload.length, fin, withBody = false }) {
  const entry = { level: 'info', kind: 'ws', event: 'frame', dir, op, bytes };
  if (!fin) entry.cont = 1;
  if (op === 'text') {
    // 只解码开头这一段找元数据：一帧可能带几十 MB 的 base64 图片，整帧 toString 等于白造一份等长字符串。
    const head = payload.subarray(0, FRAME_HEAD_SCAN).toString('utf8');
    const type = /"type"\s*:\s*"([A-Za-z0-9_.:-]{1,64})"/.exec(head);
    if (type) entry.msg = type[1];
    const session = /"sessionId"\s*:\s*"([A-Za-z0-9_.:-]{1,64})"/.exec(head);
    if (session) entry.session = session[1].slice(0, SESSION_PREFIX_CHARS);
    if (withBody) {
      const text = payload.toString('utf8');
      entry.body = text.length > WS_FRAME_BODY_MAX ? text.slice(0, WS_FRAME_BODY_MAX) : text;
    }
  }
  return entry;
}

/** 空载荷 / 空队列用它，省得反复 alloc。 */
const EMPTY_BUFFER = Buffer.alloc(0);

/**
 * 一条 WS 连接的帧正文能不能写进日志。
 *
 * 排障开关（HANA_GW_LOG_WS_BODY=1）只对普通会话 `/ws` 生效；`/ws/call` 上跑的是
 * 用户说话与 TTS 的 Base64 音频，正文等于录音与朗读内容，它连这个开关都不给——
 * 不管环境变量怎么配，这条路径都强制 false。
 *
 * @param {string} rawUrl
 * @param {boolean} bodyEnabled 当前进程的正文开关（配置里的 LOG_WS_BODY）
 * @returns {boolean}
 */
export function allowsWsFrameBody(rawUrl, bodyEnabled = LOG_WS_BODY) {
  return Boolean(bodyEnabled) && !isCallWsPath(rawUrl);
}

/**
 * 哪些帧说明「这个会话的 transcript 变了」（尾部快照该作废）。
 *
 * 全部取「一轮的边界」，绝不取 text_delta：后者每来一个就作废一次，等于让生成期间的每次
 * 打开都走上游（那时内容本来也不完整），白花三秒还不算错。
 *   - `status` / `session_status`：宿主真实的整轮起止信号（2026-11-05 真机 logcat 实测）。
 *     起和止都算：起＝马上有新内容，止＝新内容已经落库。
 *   - `stream_turn_end`：一段流结束，每个工具回合都会来一次（不是整轮，但内容确实变了）。
 *   - `turn_end` / `done` / `complete`：轮次终态的三种写法（宿主版本不同）。
 *   - `session_user_message`：用户消息已入库。
 *   - `session_created`：新会话（它自己可能还没有快照，但同一个 sessionId 的历史可能变）。
 * 会话被删 / 切分支没有对应的帧（归档是 HTTP POST /api/sessions/archive），
 * 所以这里只能盖「新轮次」这一类；归档/还原后路径本身变了，旧快照也对不上新请求。
 */
const SESSION_CHANGE_TYPES = new Set([
  'status',
  'session_status',
  'turn_start',
  'stream_start',
  'stream_turn_end',
  'turn_end',
  'done',
  'complete',
  'block_update',
  'agent_activity',
  'session_background_task',
  'session_user_message',
  'session_created',
]);

/** 判断 stream_resume 帧头是否明确带着仍在跑或刚积攒的未落盘事件。 */
function hasActiveStreamResume(head) {
  return /"runtimeIsStreaming"\s*:\s*true/.test(head)
    || /"isStreaming"\s*:\s*true/.test(head)
    || /"events"\s*:\s*\[\s*\{/.test(head);
}

/** 反转义正则抓到的 JSON 字符串内容（Windows 路径里 `\\` 很常见）；解不出来就当空。 */
function jsonStringValue(raw) {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return '';
  }
}

/**
 * 从帧开头那段文本里摘出「哪个会话的什么事」：类型、会话坐标、`isStreaming`。
 *
 * 两个下游（尾部快照失效、回合状态）共用这一次解析：正则跑一遍就够了，
 * 帧里可能有几十 MB 的 base64，绝不为同一个字段各扫一次，也绝不 JSON.parse。
 *
 * @param {string} head 帧载荷开头 FRAME_HEAD_SCAN 字节（已解码）
 * @returns {{ type: string, sessionId?: string, path?: string, streaming: boolean|null } | null}
 *   `streaming` 只认真正的布尔值，字段缺失 / 非布尔一律 null（不推断）。
 */
export function describeSessionFrameHead(head) {
  if (typeof head !== 'string' || !head) return null;
  const type = /"type"\s*:\s*"([A-Za-z0-9_.:-]{1,64})"/.exec(head);
  if (!type) return null;

  const frame = { type: type[1], streaming: null };
  const idMatch = /"sessionId"\s*:\s*"([A-Za-z0-9_.:-]{1,64})"/.exec(head);
  if (idMatch) frame.sessionId = idMatch[1];
  const pathMatch = /"sessionPath"\s*:\s*"((?:[^"\\]|\\.){1,512})"/.exec(head);
  if (pathMatch) {
    const decoded = jsonStringValue(pathMatch[1]);
    if (decoded) frame.path = decoded;
  }
  // 整轮起止只在字段里（status / session_status），所以顺带摘出来给回合状态用。
  const streaming = /"isStreaming"\s*:\s*(true|false)/.exec(head);
  if (streaming) frame.streaming = streaming[1] === 'true';
  return frame;
}

/**
 * 这一帧是不是「这个会话变了」，是的话把它的会话坐标交出去。
 *
 * 只扫开头 FRAME_HEAD_SCAN 字节，和 describeFrame 用同一个窗口；同样不做 JSON.parse，
 * 理由一样（帧里可能有几十 MB 的 base64）。
 *
 * `sessionId` 与 `sessionPath` 任一存在就能定位会话（tail-cache 的 entry 里两份坐标都存）。
 * 两个都没有就返回 null：全表清空会把别的会话的历史一起打回上游，而这一帧本身也没说清
 * 是谁变了 —— 宁可在这一帧上漏一次，也不能把无关会话都拖下水。
 *
 * @param {Buffer} payload 帧载荷开头一段（未掩码）
 * @returns {{ sessionId?: string, path?: string } | null}
 */
export function describeSessionChange(payload) {
  if (!payload || payload.length === 0) return null;
  const head = payload.subarray(0, FRAME_HEAD_SCAN).toString('utf8');
  return sessionChangeFromFrame(describeSessionFrameHead(head), head);
}

/**
 * 从已解析的帧头判断「这个会话变了」。
 *
 * 抽出来的原因：扫描器手里已经有 frame 与 head，它以前自己内联了一遍
 * sessionCoordinates(..., { onlyWhenChanged: true })，于是 stream_resume 的豁免分支
 * 只存在于这个导出函数里，实际运行时从来走不到——续流里带回来的未落盘事件不会
 * 让旧快照失效，手机继续拿缓存里的旧历史。两处判定必须共用同一份。
 *
 * @param {{ type: string, sessionId?: string, path?: string }|null} frame
 * @param {string} head
 */
function sessionChangeFromFrame(frame, head) {
  if (!frame) return null;
  if (frame.type === 'stream_resume' && hasActiveStreamResume(head)) {
    return sessionCoordinates(frame, { onlyWhenChanged: false });
  }
  return sessionCoordinates(frame, { onlyWhenChanged: true });
}

/**
 * 帧描述里的会话坐标。`onlyWhenChanged` 时还要看类型在不在 SESSION_CHANGE_TYPES 里
 * （尾部快照只关心轮次边界帧；回合状态自己判类型，不受这个集合限制）。
 */
function sessionCoordinates(frame, { onlyWhenChanged = false } = {}) {
  if (!frame) return null;
  if (onlyWhenChanged && !SESSION_CHANGE_TYPES.has(frame.type)) return null;
  /** @type {{ sessionId?: string, path?: string }} */
  const session = {};
  if (frame.sessionId) session.sessionId = frame.sessionId;
  if (frame.path) session.path = frame.path;
  return session.sessionId || session.path ? session : null;
}

/**
 * WS 帧扫描器：把一条字节流切成帧，交给三个下游。
 *   - `writeFrame`：排障用的帧日志（describeFrame 出的元数据）；
 *   - `onSessionActivity`：会话活动嗅探（只认 s2c 文本帧，命中「这个会话变了」就回调）；
 *   - `onSessionFrame`：帧描述（类型 / 会话坐标 / isStreaming）原样交出，回合状态自己判
 *     （只认 s2c 文本帧）。
 *
 * 三个下游共用一个扫描器是刻意的：帧边界的记账（长度、掩码、跨 chunk、超大帧跳过）只写
 * 一遍，日志与两个嗅探就不可能各算各的把边界算错；帧头也只解码一次。
 *
 * 队列结构（性能相关，改之前先读完这段）：
 *   以前每个 chunk 都 `Buffer.concat([buffer, chunk])`。一个 8MB 帧按 64KB 分包要复制一百
 *   多次、累计几百 MB，这期间 WS 中继和所有 HTTP 请求一起停摆（chunk 都是同一个事件循环
 *   里的回调）。
 *   现在 `chunks` 里存的是**引用**，`pending` 只记总字节数：来一个 chunk 只 push 一次，
 *   解析循环只在「整帧到齐」那一刻、并且只把「真有人要看的那几个字节」拼起来：
 *     · 只要元数据（默认）：拼帧头 + 开头 FRAME_HEAD_SCAN 字节，剩下的整段直接丢引用；
 *     · 要正文（HANA_GW_LOG_WS_BODY=1）：排障模式，整帧拼接还能接受；
 *     · 谁都不看这一帧（ping/pong/close，或两个下游都没开）：一个字节都不拼。
 *   跨 chunk 不重复解析、不丢字节靠的是两道闸：
 *     1. `pending < 整帧长度` 时**一个字节都不消费**，原地返回，下一个 chunk 来了从同一位
 *        置接着判断（已经收下的字节留在队列里，不会被重新拼一遍）；
 *     2. `pending` 是精确记账（push 加、摘引用减），所以「不足一帧」永远不会误判成「到齐」。
 *   超大帧仍走原来的 `skipping` 精确跳过：只减计数、不往队列里攒，帧边界不会错位。
 */
function makeWsFrameScanner(
  dir,
  { writeFrame = null, onSessionActivity = null, onSessionFrame = null, allowBody = true } = {},
  { skipHttpHeader = false } = {},
) {
  const wantsFrame = typeof writeFrame === 'function';
  const wantsActivity = typeof onSessionActivity === 'function';
  const wantsTurnFrame = typeof onSessionFrame === 'function';
  /** 两个嗅探只要开一个，帧头就得解一次码。 */
  const wantsSniff = wantsActivity || wantsTurnFrame;

  /** 待解析的 chunk 引用（都是 socket 交来的原始 Buffer，未复制）。 */
  let chunks = [];
  /** 队列里的总字节数。判断「整帧到齐了吗」只看它，不看 chunks.length。 */
  let pending = 0;
  /** 正在跳过的超大帧还差多少字节。只清队列不记账，后面的帧边界会全部错位。 */
  let skipping = 0;
  let skippedHeader = !skipHttpHeader;

  /** 从队列头部摘掉 n 字节（不复制，只摘引用）。调用方保证 n <= pending。 */
  function dropBytes(n) {
    let left = n;
    while (left > 0 && chunks.length > 0) {
      const head = chunks[0];
      if (head.length <= left) {
        left -= head.length;
        chunks.shift();
      } else {
        chunks[0] = head.subarray(left);
        left = 0;
      }
    }
    pending -= n - left;
  }

  /** 从队列头部取 n 字节并消费掉；不够就一个字都不动、返回 null。 */
  function takeBytes(n) {
    if (n <= 0) return EMPTY_BUFFER;
    if (n > pending) return null;
    // 只有一块：直接切视图，一次复制都不做（绝大多数小帧都走这里）。
    if (chunks.length === 1) {
      const only = chunks[0];
      const taken = only.subarray(0, n);
      if (only.length === n) {
        chunks = [];
        pending = 0;
      } else {
        chunks[0] = only.subarray(n);
        pending -= n;
      }
      return taken;
    }
    // 跨块：这里才是唯一真正复制的地方，而且只复制这一帧要的那几个字节。
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      const head = chunks[0];
      const need = n - filled;
      if (head.length <= need) {
        head.copy(out, filled);
        filled += head.length;
        chunks.shift();
      } else {
        head.copy(out, filled, 0, need);
        chunks[0] = head.subarray(need);
        filled = n;
      }
    }
    pending -= n;
    return out;
  }

  /**
   * 只看开头 n 字节但不消费（帧头最长 14 字节：2 + 8 扩展长度 + 4 掩码键）。
   * 「先读长度，再决定要不要拼」全靠它——有了它才能干净地做到「不足一帧就不拼」。
   */
  function peekBytes(n) {
    if (n > pending) return null;
    const head = chunks[0];
    if (head.length >= n) return head.subarray(0, n);
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    for (const chunk of chunks) {
      const need = n - filled;
      if (chunk.length >= need) {
        chunk.copy(out, filled, 0, need);
        break;
      }
      chunk.copy(out, filled);
      filled += chunk.length;
    }
    return out;
  }

  return (chunk) => {
    if (skipping > 0) {
      const take = Math.min(skipping, chunk.length);
      skipping -= take;
      chunk = chunk.subarray(take);
      if (chunk.length === 0) return;
    }
    if (chunk.length > 0) {
      chunks.push(chunk);
      pending += chunk.length;
    }

    // 上游方向的第一个 chunk 是 HTTP 101 响应头，必须先剥掉，否则帧全部错位。
    // 只有这一段允许整块拼：它只在连接开头出现一次，量级就是握手头那么大。
    if (!skippedHeader) {
      const all = takeBytes(pending) ?? EMPTY_BUFFER;
      const idx = all.indexOf('\r\n\r\n');
      if (idx === -1) {
        // 头还没到齐：把已收的字节放回队列（就一块），等下一个 chunk。
        if (all.length > 0) {
          chunks = [all];
          pending = all.length;
        }
        return;
      }
      const rest = all.subarray(idx + 4);
      chunks = rest.length > 0 ? [rest] : [];
      pending = rest.length;
      skippedHeader = true;
    }

    while (pending >= 2) {
      // 帧头最多 14 字节：先只看这么多，整帧长度在这里就能算出来。
      const head = peekBytes(Math.min(pending, 14));
      const fin = (head[0] & 0x80) !== 0;
      const opcode = head[0] & 0x0f;
      const masked = (head[1] & 0x80) !== 0;
      let len = head[1] & 0x7f;
      let headerLen = 2;
      if (len === 126) {
        if (pending < 4) return;
        len = head.readUInt16BE(2);
        headerLen = 4;
      } else if (len === 127) {
        if (pending < 10) return;
        const big = head.readBigUInt64BE(2);
        if (big > BigInt(FRAME_LOG_MAX_BYTES)) {
          // 超大帧不看（也不在内存里攒）：按整帧长度把它的剩余字节跳掉，
          // 不能只清队列 —— 那样会把帧中间的内容当成下一帧的帧头。
          const total = 10 + (masked ? 4 : 0) + Number(big);
          if (total <= pending) {
            dropBytes(total);
            continue;
          }
          skipping = total - pending;
          dropBytes(pending);
          return;
        }
        len = Number(big);
        headerLen = 10;
      }
      const maskOffset = headerLen;
      const payloadOffset = headerLen + (masked ? 4 : 0);
      const total = payloadOffset + len;
      // 整帧没到齐：一个字节都不消费。这就是「跨 chunk 的帧不重复解析」的落点。
      if (pending < total) return;

      const isText = opcode === 0x1;
      const logThis = wantsFrame && (opcode === 0x1 || opcode === 0x2);
      // 只嗅探上游文本帧：宿主是落库的唯一真相源，客户端自己的 prompt 只是「已发出」，
      // 那时回复还没写进去（而且客户端发完会带 `_nc` 自己重拉一次）。
      const sniffThis = wantsSniff && dir === 's2c' && isText;
      if (!logThis && !sniffThis) {
        dropBytes(total);
        continue;
      }

      // 要就多拼，不要就少拼：正文开关打开时整帧都要（排障用，几十 MB 也认）。
      // `allowBody` 是路径级的硬约束：/ws/call 的语音正文连排障模式下都不拼进来。
      const wantFull = isText && logThis && allowBody && LOG_WS_BODY;
      const headLen = wantFull ? len : Math.min(len, FRAME_HEAD_SCAN);
      const take = payloadOffset + headLen;
      const prefix = takeBytes(take);
      const bodyView = prefix.subarray(payloadOffset);
      let payload = bodyView;
      if (masked) {
        // 客户端帧是掩码的：解掩得写回副本，绝不能就地改 socket 交来的 Buffer。
        const maskKey = prefix.subarray(maskOffset, maskOffset + 4);
        payload = Buffer.from(bodyView);
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
      }
      // 剩下的字节（大帧的正文）直接丢引用：不复制、不留在内存里。
      dropBytes(total - take);

      if (logThis) {
        writeFrame(
          describeFrame({
            dir,
            op: isText ? 'text' : 'binary',
            payload,
            bytes: len,
            fin,
            withBody: wantFull,
          }),
        );
      }
      if (sniffThis) {
        // 帧头只解一次码，两个嗅探共用（帧里有几十 MB base64 时这一句就是白花的时间）。
        const head = payload.subarray(0, FRAME_HEAD_SCAN).toString('utf8');
        const frame = describeSessionFrameHead(head);
        if (frame) {
          if (wantsActivity) {
            // 与 describeSessionChange 共用同一条判定：两处各写一遍的后果是
            // stream_resume 的豁免只在测试里成立，续流带回的未落盘事件不让缓存失效。
            const activity = sessionChangeFromFrame(frame, head);
            if (activity) onSessionActivity(activity);
          }
          if (wantsTurnFrame) onSessionFrame(frame);
        }
      }
    }
  };
}

function rejectUpgrade(socket, status, message) {
  const reason =
    { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout' }[status] ||
    'Forbidden';
  const body = message || reason;
  const response = [
    `HTTP/1.1 ${status} ${reason}`,
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    'Cache-Control: no-store',
    'Referrer-Policy: no-referrer',
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    body,
  ].join('\r\n');
  try {
    socket.end(response);
    // 对端可能永远不关（手机半断网）：留一个 unref 的兜底，到点直接销毁，别让半开连接堆着。
    setTimeout(() => socket.destroy(), REJECT_LINGER_MS).unref();
  } catch {
    socket.destroy();
  }
}

/**
 * @param {{
 *   isAllowedGatewayOrigin: (req: import('node:http').IncomingMessage) => boolean,
 *   log?: (entry: object) => void,
 *   frameLog?: (entry: object) => void,
 *   onSessionActivity?: (session: { sessionId?: string, path?: string }) => void,
 *   onSessionFrame?: (frame: { type: string, sessionId?: string, path?: string, streaming: boolean|null }) => void,
 * }} deps
 *   `log` 是主日志（open/close/error）；`frameLog` 是 WS 帧日志的单独一条流，
 *   不注入就不解析帧日志（server.mjs 按 HANA_GW_LOG_WS 决定）；`onSessionActivity` 是
 *   会话活动回调（尾部快照失效用）：上游帧里一出现「这个会话有新轮次」就调一次，参数只有
 *   会话坐标 —— 帧里也没有别的。`onSessionFrame` 把每条上游文本帧的描述原样交出去，
 *   给回合状态（`gateway/turn-state.mjs`）自己判类型：帧语义不写在这里，
 *   这里只负责把帧边界算对、把帧头解一次码。三个都不注入才真的完全不解帧。
 */
export function createWebsocketProxy({
  isAllowedGatewayOrigin,
  log = null,
  frameLog = null,
  onSessionActivity = null,
  onSessionFrame = null,
  onSessionRevoked = null,
}) {
  /** 两个 sink 都不能把异常扫回中继里。 */
  const safeWrite = (sink, entry) => {
    if (typeof sink !== 'function') return;
    try {
      sink(entry);
    } catch {
      // 日志永远不能影响 WS 中继
    }
  };
  /** 结构化日志只记 open/close/error，绝不带帧内容。 */
  const writeLog = (entry) => safeWrite(log, entry);
  /** 帧日志：内容由 describeFrame 决定，默认只有元数据。 */
  const writeFrame = (entry) => safeWrite(frameLog, entry);
  /** 会话活动回调同样不能把异常扫回中继里：失效失败最多让下一次打开多等一次上游。 */
  const notifySessionActivity = (session) => safeWrite(onSessionActivity, session);
  /** 回合状态同理：状态记错最多漏一条通知，绝不能把 WS 中继搞断。 */
  const notifySessionFrame = (frame) => safeWrite(onSessionFrame, frame);

  /**
   * 已建立（含升级在途）的隧道按会话标识登记。
   *
   * 主键是 tokenHash（sha256 摘要，不可逆），索引本身不存令牌原文。
   * 为什么需要这一层见 session-connections.mjs 的模块注释。
   */
  const sessionConnections = createSessionConnectionRegistry();

  function revokeSessionConnections(sessionKey) {
    const count = sessionConnections.revoke(sessionKey);
    if (count > 0) {
      // 只记条数，不记会话标识与凭据。
      writeLog({ level: 'info', kind: 'ws', event: 'session_revoked', connections: count });
    }
    return count;
  }

  if (typeof onSessionRevoked === 'function') {
    // 订阅失败只是少了主动回收，不影响任何一条正常连接的科学性
    try {
      onSessionRevoked(revokeSessionConnections);
    } catch {
      // 同上
    }
  }

  async function handleUpgrade(req, socket, head) {
    let clientGone = false;
    let upstreamSocket = null;
    let finished = false;
    let handshakeTimer = null;
    let handshakeBuffer = Buffer.alloc(0);
    let handshakeDone = false;
    let relayCleanup = null;
    let openedAt = 0;
    let closeLogged = false;
    let errorLogged = false;
    /** 这条隧道归属的会话（tokenHash）；非本地认证模式或鉴权前为 null。 */
    let sessionKey = null;
    /** 提前声明：shutdown 可能在登记之前就被触发（客户端在鉴权途中断开）。 */
    let unregisterSession = () => {};

    const logWsError = (errorCode, error) => {
      if (errorLogged) return;
      errorLogged = true;
      writeLog({ level: 'error', kind: 'ws', event: 'error', errorCode, error });
    };
    const logWsClose = () => {
      if (!openedAt || closeLogged) return;
      closeLogged = true;
      writeLog({ level: 'info', kind: 'ws', event: 'close', ms: Date.now() - openedAt });
    };

    // 双端收尾只写一份：幂等，客户端先走、上游先走、超时都走这条路。
    // graceful=true 表示客户端 socket 已经 end()（已写好响应），只需关上游。
    const shutdown = ({ graceful = false } = {}) => {
      if (finished) return;
      finished = true;
      unregisterSession();
      if (handshakeTimer) clearTimeout(handshakeTimer);
      handshakeTimer = null;
      handshakeBuffer = Buffer.alloc(0);
      if (relayCleanup) {
        relayCleanup();
        relayCleanup = null;
      }
      if (upstreamSocket) upstreamSocket.destroy();
      if (!graceful) socket.destroy();
      logWsClose();
    };

    // 关键：在任何 await 之前就盯住客户端。它可能在鉴权途中就断开，
    // 那时候再往上游 net.connect 就白连一条，还得等对端超时。
    // 注意要用 'end'：升级后的 socket 是半开双工，客户端发完 FIN 时只会触发 'end'，
    // 'close' 要等写端也结束（实测断言过），光等 'close' 根本赶不上鉴权窗口。
    const onClientGone = () => {
      clientGone = true;
      shutdown();
    };
    socket.on('end', onClientGone);
    socket.on('close', onClientGone);
    socket.on('error', onClientGone);

    /**
     * 会话归属登记：鉴权成功就挂到按会话索引的回收表上。
     *
     * 升级在途也算在内：会话在握手还没完成时被撤销，这里能把半开的这一条一起收掉；
     * 收尾统一走 shutdown，所以「自然断开 / 服务器停服 / 升级取消 / 登出」只有一条路径。
     */
    let releaseSession = () => {};
    const registerSession = (key) => {
      if (!key) return;
      sessionKey = key;
      releaseSession = sessionConnections.add(key, shutdown);
    };
    unregisterSession = () => {
      if (!sessionKey) return;
      releaseSession();
      releaseSession = () => {};
      sessionKey = null;
    };

    // 只允许 /ws 与 /ws/call（query 可以）；其它 upgrade 路径在碰上游之前就拒绝。
    if (!isWsPath(req.url || '')) {
      rejectUpgrade(socket, 404, 'not found');
      return;
    }

    // 实时通话中继：语音/TTS 一秒几十帧 Base64，既不是会话轮次帧、正文也不能落盘，
    // 两个会话嗅探都不挂；帧日志仍保留（只记元数据），见下面的 allowBody。
    const isCall = isCallWsPath(req.url || '');

    // Origin 先于鉴权：坏源不触发 session 查询，更不连上游 WS。
    if (!isAllowedGatewayOrigin(req)) {
      rejectUpgrade(socket, 403, 'forbidden');
      return;
    }

    const auth = await checkReadAuth(req);
    if (clientGone || finished || socket.destroyed || socket.readableEnded) return;
    if (!auth.ok) {
      rejectUpgrade(socket, auth.status, auth.status === 401 ? 'unauthorized' : 'auth service unavailable');
      return;
    }
    // 会话归属从这一刻开始：后面每一次 await 醒来都会重新看到 finished，
    // 所以会话在握手途中被撤销时，这里不会“收完了还继续连上游”。
    registerSession(auth.sessionKey);

    const localAuthMode = isLocalAuthEnabled();
    let bearerToken = null;
    if (localAuthMode) {
      const owner = resolveLocalUpstreamBearer();
      if (!owner?.ok || !owner.token) {
        rejectUpgrade(socket, 503, 'upstream auth unavailable');
        return;
      }
      bearerToken = owner.token;
    }

    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    // 升级握手必需的 connection/upgrade 保留，其余 hop-by-hop 头照样剥
    const headers = stripHopByHopHeaders(
      upstreamHeaders(
        req.headers,
        localAuthMode
          ? { bearerToken, stripCookie: true, stripOrigin: true }
          : undefined,
      ),
      { keepUpgrade: true },
    );
    for (const [k, v] of Object.entries(headers)) {
      if (Array.isArray(v)) for (const item of v) lines.push(`${k}: ${item}`);
      else lines.push(`${k}: ${v}`);
    }

    upstreamSocket = net.connect(UPSTREAM.port, UPSTREAM.host, () => {
      if (clientGone || finished) {
        shutdown();
        return;
      }
      upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstreamSocket.write(head);

      // 客户端 → 上游可以立刻开始；上游 → 客户端必须先等完整 HTTP 头。
      // 如果先把半截头转给客户端、超时后再拼 504，客户端收到的是损坏的响应。
      socket.pipe(upstreamSocket);

      const onHandshakeData = (chunk) => {
        if (finished || handshakeDone) return;
        handshakeBuffer = Buffer.concat([handshakeBuffer, chunk]);
        const headerEnd = handshakeBuffer.indexOf('\r\n\r\n');
        const complete = headerEnd !== -1;
        const tooLarge = complete
          ? headerEnd + 4 > MAX_HANDSHAKE_BYTES
          : handshakeBuffer.length > MAX_HANDSHAKE_BYTES;

        if (tooLarge) {
          // 握手阶段还没向客户端转发过任何上游字节，可以安全回明确错误。
          handshakeDone = true;
          upstreamSocket.off('data', onHandshakeData);
          logWsError('WS_HANDSHAKE_TOO_LARGE', `upstream handshake exceeded ${MAX_HANDSHAKE_BYTES} bytes`);
          rejectUpgrade(socket, 502, 'upstream handshake too large');
          shutdown({ graceful: true });
          return;
        }
        if (!complete) return;

        handshakeDone = true;
        upstreamSocket.off('data', onHandshakeData);
        if (handshakeTimer) clearTimeout(handshakeTimer);
        handshakeTimer = null;

        const buffered = handshakeBuffer;
        handshakeBuffer = Buffer.alloc(0);
        const statusLine = buffered.subarray(0, Math.max(0, buffered.indexOf('\r\n'))).toString('latin1');
        const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(statusLine);
        const status = statusMatch ? Number(statusMatch[1]) : 0;

        if (status === 101) {
          openedAt = Date.now();
          // 实时通话：40–100ms 的小音频分片不能被 Nagle 攒着（TCP 延迟确认会把双向通话
          // 拖成一顿一顿）。普通 /ws 不开，保持原来的发送行为。
          if (isCall) {
            try {
              socket.setNoDelay?.(true);
              upstreamSocket.setNoDelay?.(true);
            } catch {
              // setNoDelay 不是关键路径：拿不到就按系统默认
            }
          }
          // 带上（已脱敏的）WS 地址：query 里的 client=mobile 之类是分清「哪一端连的」的依据，
          // 以前是帧日志里的 OPEN 行提供的，现在并进 open 记录。
          writeLog({
            level: 'info',
            kind: 'ws',
            event: 'open',
            path: redactUrlForLog(req.url || ''),
          });
          // 101 头（以及同 chunk 的首帧）一次性交给客户端，之后恢复裸流中继。
          socket.write(buffered);
          upstreamSocket.pipe(socket);
          return;
        }

        // 上游给的是完整 HTTP 错误响应：原样转发剩余正文并收尾，不当作 WS。
        logWsError(
          `WS_UPSTREAM_HTTP_${status || 'UNKNOWN'}`,
          `upstream responded HTTP ${status || 'unknown'} instead of 101`,
        );
        socket.unpipe(upstreamSocket);
        // 非 101 的正文没有 WS 生命周期。无论是分块持久连接还是只发了一半，
        // 都给转发收尾一个总期限；已经转发了 HTTP 头，超时只能关闭，不能再写 504。
        handshakeTimer = setTimeout(() => shutdown(), WS_UPSTREAM_TIMEOUT_MS);
        const bufferedAccepted = socket.write(buffered);

        const headerText = buffered.subarray(0, headerEnd + 4).toString('latin1');
        const lengthMatch = /(?:^|\r\n)content-length:\s*(\d+)\s*(?:\r\n|$)/i.exec(headerText);
        const contentLength = lengthMatch ? Number(lengthMatch[1]) : null;
        const initialBodyBytes = buffered.length - (headerEnd + 4);
        if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
          // 没有可用的 Content-Length：按上游 close 收尾（错误响应通常会关连接）。
          upstreamSocket.pipe(socket);
          return;
        }
        if (initialBodyBytes >= contentLength) {
          socket.end();
          shutdown({ graceful: true });
          return;
        }

        // 有 Content-Length：只转发声明长度的正文，不依赖上游是否 keep-alive。
        let remaining = contentLength - initialBodyBytes;
        let waitingDrain = false;
        let bodyDone = false;

        const onDrain = () => {
          waitingDrain = false;
          if (finished || bodyDone) return;
          upstreamSocket.resume();
        };
        const pauseForDrain = () => {
          if (waitingDrain || finished || bodyDone) return;
          waitingDrain = true;
          upstreamSocket.pause();
          socket.once('drain', onDrain);
        };
        const cleanupBodyRelay = () => {
          upstreamSocket.off('data', onErrorBodyData);
          socket.off('drain', onDrain);
        };
        const onErrorBodyData = (bodyChunk) => {
          if (finished || bodyDone || remaining <= 0) return;
          const take = Math.min(remaining, bodyChunk.length);
          if (take > 0) {
            const accepted = socket.write(bodyChunk.subarray(0, take));
            remaining -= take;
            if (remaining === 0) {
              bodyDone = true;
              cleanupBodyRelay();
              relayCleanup = null;
              socket.end();
              shutdown({ graceful: true });
              return;
            }
            if (!accepted) pauseForDrain();
          }
        };
        relayCleanup = cleanupBodyRelay;
        upstreamSocket.on('data', onErrorBodyData);
        // 首块 buffered 已经写入；如果它触发 backpressure，先 pause，
        // 否则后续 body 的 data 监听会在 drain 前继续拉取。
        if (!bufferedAccepted) pauseForDrain();
      };
      upstreamSocket.on('data', onHandshakeData);
    });

    // 连接/握手超时：上游拒收、扫挂、或者连上了却迟迟不回完整 HTTP 头，
    // 都不能把客户端 socket 永远挂在半路。只有完整 HTTP 头到齐才算握手完成。
    handshakeTimer = setTimeout(() => {
      handshakeTimer = null;
      if (finished || handshakeDone) return;
      // 握手阶段没有向客户端转发过上游字节，可以安全回 504。
      logWsError('WS_HANDSHAKE_TIMEOUT', `upstream websocket handshake timeout after ${WS_UPSTREAM_TIMEOUT_MS}ms`);
      rejectUpgrade(socket, 504, 'upstream timeout');
      shutdown({ graceful: true });
    }, WS_UPSTREAM_TIMEOUT_MS);

    // 帧解析现在有三个用途：排障日志（HANA_GW_LOG_WS=1）、尾部快照失效、回合状态
    // （注入了 onSessionActivity / onSessionFrame 就开）。三个都没有就完全不解析——
    // 按帧记账要遍历每个 chunk。
    const wantsFrame = typeof frameLog === 'function';
    // /ws/call 不走会话嗅探：那里每秒几十帧 Base64 音频，且根本没有轮次帧可认。
    const wantsActivity = !isCall && typeof onSessionActivity === 'function';
    const wantsTurnFrame = !isCall && typeof onSessionFrame === 'function';
    if (wantsFrame || wantsActivity || wantsTurnFrame) {
      const sinks = {
        writeFrame: wantsFrame ? writeFrame : null,
        onSessionActivity: wantsActivity ? notifySessionActivity : null,
        onSessionFrame: wantsTurnFrame ? notifySessionFrame : null,
        // 路径级的正文约束：/ws/call 即使开了 HANA_GW_LOG_WS_BODY 也只记元数据。
        allowBody: allowsWsFrameBody(req.url || '', LOG_WS_BODY),
      };
      // 客户端方向只为帧日志而扫（嗅探只认上游帧），省一份每帧记账。
      if (wantsFrame) socket.on('data', makeWsFrameScanner('c2s', sinks));
      upstreamSocket.on('data', makeWsFrameScanner('s2c', sinks, { skipHttpHeader: true }));
    }

    upstreamSocket.on('error', (err) => {
      logWsError(err?.code || 'WS_UPSTREAM_ERROR', err?.message || 'upstream socket error');
      shutdown();
    });
    upstreamSocket.on('close', () => {
      if (handshakeDone) {
        // 非 101 响应正文 / 正常 WS 收尾可能还在写队列里：先让客户端写完。
        shutdown({ graceful: true });
        if (!socket.writableEnded && !socket.destroyed) socket.end();
        return;
      }
      shutdown();
    });
  }

  function proxyUpgrade(req, socket, head) {
    handleUpgrade(req, socket, head).catch(() => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });
  }

  return { handleUpgrade, proxyUpgrade };
}
