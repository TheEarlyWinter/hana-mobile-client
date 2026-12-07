/* web/casual-call-client.js — 闲聊实时通话的 /ws/call 协议客户端（纯协议 + 连接生命周期）
 *
 * 职责只有两件事：
 *   1. 把调用方的控制动作序列化成服务端 1.6.20-beta 认的 JSON 帧；
 *   2. 把服务端帧按「started 用于握手、其余交给 onFrame」分发给上层。
 * 麦克风采集与播放（casual-call-audio.js）、状态机（casual-call-store.js）都不在这里。
 *
 * 设计纪律：
 *   - 零 import、零 DOM、零全局写入；WebSocket 与 location 都由调用方注入（缺省取 globalThis 同名全局），
 *     所以能在 Node 里用一个假 WebSocket 直接单测；
 *   - 地址一律同源推导 ws(s)://<location.host>/ws/call，严禁走 /ws-ticket；
 *   - 握手以服务端 started 帧为准：started 之前收到 error、连接关闭或超时，一律关闭 socket 并
 *     reject 带 code（可选 missing）的 Error；
 *   - 所有发送都是 best-effort：socket 不在 OPEN 状态就静默丢弃并返回 false/0，绝不向音频/UI 回调链抛错。
 *
 * C → S 帧（字段与顺序照服务端契约）：
 *   start              { type, agentId, sampleRate, channels: 1, format: 'pcm_s16le', language? }
 *   audio              { type, data: base64Pcm16 }
 *   barge_in           { type, utteranceId?, playedMs }
 *   playback_progress  { type, utteranceId, playedMs, totalMs? }
 *   view_state         { type, viewState: { cards, activeIndex, expanded } }
 *   mute               { type, muted }
 *   hangup             { type, reason: 'user' | 'timeout' }
 */

export const CALL_WS_PATH = '/ws/call';
export const DEFAULT_SAMPLE_RATE = 16000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10000;
/** 100ms @ 16kHz 单声道 PCM16。 */
export const AUDIO_CHUNK_BYTES = 3200;
/** 服务端容忍的分片上限（150ms @ 16kHz PCM16），分片绝不能超过它。 */
export const MAX_AUDIO_CHUNK_BYTES = 4800;

const PCM_CHANNELS = 1;
const PCM_FORMAT = 'pcm_s16le';
/** WebSocket.OPEN，避免依赖注入进来的构造器一定带静态常量。 */
const OPEN_READY_STATE = 1;
const HANGUP_REASONS = new Set(['user', 'timeout']);
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * 线上 JSON 帧：`type` 是唯一稳定字段，其余按键随帧类型变化，不在这里逐个建模。
 * @typedef {{ type: string, [key: string]: any }} CallFrame
 */

/**
 * @typedef {object} CallCloseInfo
 * @property {string} code 关闭来源：`client_closed`（本端 close）或 `socket_closed`（服务端/网络断开）。
 * @property {string} [reason] WebSocket 关闭原因。
 * @property {boolean} [wasClean] WebSocket 是否干净关闭。
 * @property {boolean} [intentional] 是否由本端主动 close 触发。
 * @property {number} [closeCode] WebSocket 关闭码。
 */

/**
 * @typedef {object} CallStartedInfo
 * @property {string} callId
 * @property {number} sampleRate
 * @property {string | null} asrProviderId
 * @property {string | null} ttsProviderId
 */

/** 注入用的最小 WebSocket 形状（真 WebSocket 与测试替身都满足）。 */
/**
 * @typedef {object} CallSocketLike
 * @property {number} readyState
 * @property {(data: string) => void} send
 * @property {() => void} close
 * @property {((event: any) => void) | null} [onopen]
 * @property {((event: any) => void) | null} [onmessage]
 * @property {((event: any) => void) | null} [onclose]
 * @property {((event: any) => void) | null} [onerror]
 */

/**
 * @typedef {new (url: string) => CallSocketLike} CallSocketCtor
 */

/**
 * @typedef {object} CallLocationLike
 * @property {string} [protocol]
 * @property {string} [host]
 */

/**
 * @typedef {object} CallSocketHandle
 * @property {string | null} callId 握手成功后服务端给的 callId。
 * @property {boolean} isOpen socket 是否仍处于 OPEN。
 * @property {CallStartedInfo | null} started
 * @property {(pcm: Uint8Array) => number} sendAudioPcm16 返回实际发出的分片数（未连接为 0）。
 * @property {(utteranceId?: string, playedMs?: number) => boolean} sendBargeIn
 * @property {(utteranceId: string, playedMs: number, totalMs?: number) => boolean} sendPlaybackProgress
 * @property {(viewState: object) => boolean} sendViewState
 * @property {(muted: boolean) => boolean} sendMute
 * @property {(reason?: 'user' | 'timeout') => boolean} hangup
 * @property {() => void} close 幂等；重复调用只关一次 socket。
 */

/**
 * @typedef {object} CallSocketOptions
 * @property {string} [url] 显式覆盖地址；缺省同源推导 `/ws/call`。
 * @property {string} agentId 本次通话的 agent。
 * @property {number} [sampleRate] 上行采样率，默认 16000。
 * @property {string} [language] 可选识别语言提示（如 `zh-CN`）；缺省不附加该键。
 * @property {(frame: CallFrame) => void} [onFrame] started 之外的每个服务端帧都会回调。
 * @property {(info: CallCloseInfo) => void} [onClose] 连接关闭（含本端 close）时回调一次。
 * @property {CallSocketCtor} [WebSocketCtor] 默认取 `globalThis.WebSocket`。
 * @property {number} [handshakeTimeoutMs] 默认 10000。
 * @property {CallLocationLike} [location] 默认取 `globalThis.location`，用于推导同源地址。
 * @property {number} [audioChunkBytes] 上行分片字节数，默认 3200，上限 4800 且强制偶字节对齐。
 * @property {AbortSignal|null} [signal] 取消信号：abort 时立即关连接并以 `aborted` 失败。
 *   拨号方挂断/切 agent 用它对在途握手做真正的取消，而不是等连接建好再丢。
 */

/* ------------------------------------------------------------------ */
/* 错误                                                                */
/* ------------------------------------------------------------------ */

/**
 * 构造带 `code`（与可选 `missing`）的 Error。上层状态机靠 code 决定文案与去向。
 * @param {string} code
 * @param {string} message
 * @param {string[]} [missing]
 * @returns {Error & { code: string, missing?: string[] }}
 */
function callError(code, message, missing) {
  const err = /** @type {Error & { code: string, missing?: string[] }} */ (new Error(message));
  err.name = 'CasualCallError';
  err.code = code;
  if (Array.isArray(missing) && missing.length > 0) {
    err.missing = missing.filter((item) => typeof item === 'string');
  }
  return err;
}

function errorMessage(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 非空字符串 id，否则 null。 */
function optionalId(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** 毫秒数归一化：非有限数按 0，负数按 0，四舍五入到整数。 */
function toMillis(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

/** 转成 Uint8Array 视图；非字节输入返回 null（音频热路径不抛错）。 */
function asUint8(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

/** 分片大小：非法值回默认，越界钳到 [2, MAX]，并强制 16bit 偶字节对齐。 */
function normalizeChunkBytes(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return AUDIO_CHUNK_BYTES;
  const clamped = Math.min(Math.max(value, 2), MAX_AUDIO_CHUNK_BYTES);
  return clamped - (clamped % 2);
}

/* ------------------------------------------------------------------ */
/* 帧编码（纯函数）                                                     */
/* ------------------------------------------------------------------ */

/**
 * 手写 Base64（不依赖 btoa，也不为 3200 字节的小分片走 Buffer 分支）。
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  const len = bytes.length;
  let out = '';
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < len ? BASE64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < len ? BASE64_ALPHABET[b2 & 63] : '=';
  }
  return out;
}

/**
 * start 帧：字段名与顺序照服务端契约，language 仅在提供时附加。
 * @param {{ agentId: string, sampleRate: number, language?: string | null }} input
 * @returns {CallFrame}
 */
function buildStartFrame({ agentId, sampleRate, language }) {
  /** @type {CallFrame} */
  const frame = {
    type: 'start',
    agentId,
    sampleRate,
    channels: PCM_CHANNELS,
    format: PCM_FORMAT,
  };
  const lang = optionalId(language);
  if (lang) frame.language = lang;
  return frame;
}

/**
 * 把一段 PCM16 切成服务端认的 audio 帧（不改动字节，也不做奇偶对齐——那是采集端的职责）。
 * @param {Uint8Array} bytes
 * @param {number} chunkBytes
 * @returns {string[]} 已序列化的帧文本
 */
function buildAudioFrames(bytes, chunkBytes) {
  const frames = [];
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    const end = Math.min(offset + chunkBytes, bytes.length);
    frames.push(JSON.stringify({ type: 'audio', data: bytesToBase64(bytes.subarray(offset, end)) }));
  }
  return frames;
}

/* ------------------------------------------------------------------ */
/* 地址推导                                                            */
/* ------------------------------------------------------------------ */

/**
 * 同源推导 `/ws/call`：http → ws、https → wss，路径写死，永不请求 /ws-ticket。
 * @param {{ url?: string, location?: CallLocationLike }} [options]
 * @returns {string}
 */
export function deriveCallSocketUrl(options = {}) {
  const explicit = optionalId(options.url);
  if (explicit) return explicit;

  const loc = options.location || /** @type {CallLocationLike | undefined} */ (globalThis.location);
  const host = loc && typeof loc.host === 'string' ? loc.host.trim() : '';
  if (!host) {
    throw callError('no_location', '无法推导通话地址：缺少 location.host');
  }
  const scheme = loc && loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${host}${CALL_WS_PATH}`;
}

/* ------------------------------------------------------------------ */
/* 连接生命周期                                                        */
/* ------------------------------------------------------------------ */

/**
 * 打开一条 `/ws/call` 连接并完成握手。
 *
 * resolve 时返回控制句柄；以下情况 reject 带 `code` 的 Error（started 之前 socket 一定被关闭）：
 *   `invalid_agent` / `socket_unavailable` / `no_location` / `connect_failed` /
 *   服务端 error 帧的 code（另有可选 `missing`）/ `closed_before_started` / `handshake_timeout` /
 *   `start_failed` / `protocol_error`。
 *
 * @param {Partial<CallSocketOptions>} [options]
 * @returns {Promise<CallSocketHandle>}
 */
export function openCasualCallSocket(options = {}) {
  const {
    url,
    agentId,
    sampleRate = DEFAULT_SAMPLE_RATE,
    language,
    onFrame,
    onClose,
    WebSocketCtor,
    handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    location,
    audioChunkBytes: requestedChunkBytes,
    signal = null,
  } = options || {};

  /** @type {CallSocketCtor | undefined} */
  const Ctor = typeof WebSocketCtor === 'function'
    ? WebSocketCtor
    : /** @type {any} */ (globalThis.WebSocket);

  return new Promise((resolve, reject) => {
    const agent = optionalId(agentId);
    if (!agent) {
      reject(callError('invalid_agent', '缺少 agentId，无法发起通话'));
      return;
    }
    if (typeof Ctor !== 'function') {
      reject(callError('socket_unavailable', '当前环境不支持 WebSocket，无法发起通话'));
      return;
    }

    let targetUrl;
    try {
      targetUrl = deriveCallSocketUrl({ url, location });
    } catch (err) {
      reject(err);
      return;
    }

    const chunkBytes = normalizeChunkBytes(requestedChunkBytes);
    const timeoutMs = typeof handshakeTimeoutMs === 'number' && Number.isFinite(handshakeTimeoutMs) && handshakeTimeoutMs > 0
      ? handshakeTimeoutMs
      : DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const startSampleRate = typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 0
      ? sampleRate
      : DEFAULT_SAMPLE_RATE;

    /** @type {CallSocketLike} */
    let socket;
    try {
      socket = new Ctor(targetUrl);
    } catch (err) {
      reject(callError('connect_failed', `无法建立通话连接：${errorMessage(err)}`));
      return;
    }

    /** 握手是否已定局（resolved 或 rejected）。 */
    let settled = false;
    /** 本端是否已发起关闭（幂等标记）。 */
    let closeRequested = false;
    /** onClose 是否已回调过。 */
    let closeNotified = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let handshakeTimer = null;
    /** @type {CallStartedInfo | null} */
    let startedInfo = null;

    function clearHandshakeTimer() {
      if (handshakeTimer !== null) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
    }

    function detachHandlers() {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
    }

    /** 关掉 socket 但不上报 onClose：握手失败用 reject 表达，避免同一事件两条通路。 */
    function shutdownSocket() {
      closeRequested = true;
      clearHandshakeTimer();
      detachHandlers();
      try {
        socket.close();
      } catch {
        // 关闭失败说明连接已经不可用，没有需要补救的东西
      }
    }

    function notifyClose(info) {
      if (closeNotified) return;
      closeNotified = true;
      if (typeof onClose === 'function') {
        try {
          onClose(info);
        } catch {
          // onClose 是 UI 回调，异常不能反噬连接生命周期
        }
      }
    }

    function failHandshake(code, message, missing) {
      if (settled) return;
      settled = true;
      clearHandshakeTimer();
      detachAbort();
      reject(callError(code, message, missing));
      shutdownSocket();
    }

    function detachAbort() {
      if (!signal || typeof signal.removeEventListener !== 'function') return;
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // 取消订阅失败不影响已经定局的握手
      }
    }

    /**
     * 拨号方取消（挂断、切 agent）：立即关连接并让 Promise 以 aborted 失败。
     *
     * 不接这个信号的话，挂断只能让调用方的后续检查失效，WS 握手照样跑完；
     * 建出来的那条连接要等调用方发现「已 stale」再去关，中间它是一条活连接。
     */
    function onAbort() {
      failHandshake('aborted', '拨号已取消');
    }

    if (signal) {
      if (signal.aborted) {
        failHandshake('aborted', '拨号已取消');
        return;
      }
      if (typeof signal.addEventListener === 'function') {
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          // 拿不到 abort 能力就退回旧行为：靠调用方 stale 检查兜底
        }
      }
    }

    /** best-effort 发送：未 OPEN 或已请求关闭就丢弃，返回是否真的发出。 */
    function sendText(text) {
      if (closeRequested) return false;
      if (socket.readyState !== OPEN_READY_STATE) return false;
      try {
        socket.send(text);
        return true;
      } catch {
        return false;
      }
    }

    function sendFrame(frame) {
      return sendText(JSON.stringify(frame));
    }

    function dispatchFrame(frame) {
      if (typeof onFrame !== 'function') return;
      try {
        onFrame(frame);
      } catch {
        // 上层渲染/状态机出错只影响这一帧，连接继续
      }
    }

    /** @param {any} raw */
    function parseFrame(raw) {
      if (typeof raw !== 'string' || raw === '') return null;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      if (!isPlainObject(parsed)) return null;
      return typeof parsed.type === 'string' && parsed.type !== '' ? parsed : null;
    }

    /** @param {any} frame */
    function handleStarted(frame) {
      if (settled) return;
      const callId = optionalId(frame.callId);
      if (!callId) {
        failHandshake('protocol_error', '服务端 started 帧缺少 callId');
        return;
      }
      settled = true;
      clearHandshakeTimer();
      detachAbort();
      startedInfo = {
        callId,
        sampleRate: typeof frame.sampleRate === 'number' && Number.isFinite(frame.sampleRate) && frame.sampleRate > 0
          ? frame.sampleRate
          : startSampleRate,
        asrProviderId: optionalId(frame.asrProviderId),
        ttsProviderId: optionalId(frame.ttsProviderId),
      };
      resolve(createHandle());
    }

    function createHandle() {
      return {
        get callId() {
          return startedInfo ? startedInfo.callId : null;
        },
        get started() {
          return startedInfo;
        },
        get isOpen() {
          return !closeRequested && socket.readyState === OPEN_READY_STATE;
        },

        sendAudioPcm16(pcm) {
          const bytes = asUint8(pcm);
          if (!bytes || bytes.length === 0) return 0;
          const frames = buildAudioFrames(bytes, chunkBytes);
          let sent = 0;
          for (const text of frames) {
            if (!sendText(text)) break;
            sent += 1;
          }
          return sent;
        },

        sendBargeIn(utteranceId, playedMs = 0) {
          /** @type {CallFrame} */
          const frame = { type: 'barge_in' };
          const id = optionalId(utteranceId);
          if (id) frame.utteranceId = id;
          frame.playedMs = toMillis(playedMs);
          return sendFrame(frame);
        },

        sendPlaybackProgress(utteranceId, playedMs, totalMs) {
          /** @type {CallFrame} */
          const frame = {
            type: 'playback_progress',
            utteranceId: optionalId(utteranceId) || '',
            playedMs: toMillis(playedMs),
          };
          if (typeof totalMs === 'number' && Number.isFinite(totalMs)) frame.totalMs = toMillis(totalMs);
          return sendFrame(frame);
        },

        sendViewState(viewState) {
          if (!isPlainObject(viewState)) return false;
          return sendFrame({ type: 'view_state', viewState });
        },

        sendMute(muted) {
          return sendFrame({ type: 'mute', muted: Boolean(muted) });
        },

        hangup(reason = 'user') {
          const normalized = HANGUP_REASONS.has(reason) ? reason : 'user';
          return sendFrame({ type: 'hangup', reason: normalized });
        },

        close() {
          if (closeRequested) return;
          closeRequested = true;
          clearHandshakeTimer();
          notifyClose({ code: 'client_closed', reason: '', wasClean: true, intentional: true });
          detachHandlers();
          try {
            socket.close();
          } catch {
            // 同上：连接已不可用
          }
        },
      };
    }

    /* ---- 注入事件 ---- */

    socket.onopen = () => {
      if (settled) return;
      const ok = sendFrame(buildStartFrame({ agentId: agent, sampleRate: startSampleRate, language }));
      if (!ok) failHandshake('start_failed', '通话握手帧发送失败');
    };

    socket.onmessage = (event) => {
      const frame = parseFrame(event && event.data);
      if (!frame) return;
      if (frame.type === 'started') {
        handleStarted(frame);
        return;
      }
      if (frame.type === 'error' && !settled) {
        const code = optionalId(frame.code) || 'handshake_error';
        const message = typeof frame.message === 'string' && frame.message ? frame.message : '通话握手失败';
        const missing = Array.isArray(frame.missing) ? frame.missing : undefined;
        failHandshake(code, message, missing);
        return;
      }
      dispatchFrame(frame);
    };

    socket.onerror = () => {
      if (settled) return;
      failHandshake('socket_error', '通话连接出错，握手未完成');
    };

    socket.onclose = (event) => {
      const detail = event || {};
      if (!settled) {
        settled = true;
        clearHandshakeTimer();
        const code = typeof detail.code === 'number' ? `（code=${detail.code}）` : '';
        reject(callError('closed_before_started', `通话连接在握手完成前关闭${code}`));
        detachHandlers();
        return;
      }
      /** @type {CallCloseInfo} */
      const info = {
        code: 'socket_closed',
        reason: typeof detail.reason === 'string' ? detail.reason : '',
        wasClean: detail.wasClean === true,
        intentional: closeRequested,
      };
      if (typeof detail.code === 'number') info.closeCode = detail.code;
      notifyClose(info);
      detachHandlers();
    };

    handshakeTimer = setTimeout(() => {
      handshakeTimer = null;
      failHandshake('handshake_timeout', `通话握手超时（${timeoutMs}ms 内未收到 started）`);
    }, timeoutMs);
  });
}
