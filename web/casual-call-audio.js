/* web/casual-call-audio.js — 闲聊实时通话的 Web 音频引擎
 *
 * 只干两件事：把麦克风音频变成服务端认的 16kHz 单声道 PCM16（上行），把服务端推下来的
 * PCM / MP3 分片排程播出来（下行）；顺带在播放期间用麦克风 RMS 做「被回声/用户打断」检测。
 *
 * 为什么是独立模块、为什么零 import：
 *  - 通话链路由 features/casual.js 按需动态 import()，不能进首屏包；
 *  - 单测要在 Node 里跑，所以 AudioContext / AudioWorkletNode / navigator.mediaDevices /
 *    Blob / URL / 时钟 / 定时器全部按依赖注入或从 globalThis 惰性取，模块顶层不碰任何宿主对象。
 *
 * 分层：纯函数（重采样、base64、VAD）不依赖宿主，可以直接在 Node 调用；
 * WebAudio 编排集中在 createCallAudioEngine 里，采集与播放各自成组，互不绕线。
 */

// ---------------------------------------------------------------- 常量

/** 上行目标采样率：服务端 /ws/call 只认 16kHz 单声道 PCM16。 */
const DEFAULT_TARGET_SAMPLE_RATE = 16000;

/** 一个 PCM16 采样的字节数。 */
const PCM16_BYTES = 2;

/** base64 解码默认上限：单个 tts_audio 帧 4MB，超过基本可以断定是协议错乱。 */
const DEFAULT_MAX_AUDIO_BYTES = 4 * 1024 * 1024;

/** base64 编码每次处理多少原始字节：必须是 3 的整数倍（一组正好吐出 4 个字符）。 */
const BASE64_BLOCK_BYTES = 3 * 4096;

/** base64 字符表与补齐符；解码用的反查表在下面按需建一次。 */
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_PAD = '=';

/** base64 反查表：下标是 ASCII 码，值是 0..63，非字符是 -1。 */
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[BASE64_ALPHABET.charCodeAt(index)] = index;
  }
  return table;
})();

/** 采集 Worklet 的注册名（主线程与 Worklet 源码共用）。 */
const WORKLET_PROCESSOR_NAME = 'hana-pcm-tap';

/** 降级用 ScriptProcessor 的帧长；2048 是各端都不至于爆音的保守值。 */
const SCRIPT_PROCESSOR_FRAME_SIZE = 2048;

/**
 * 上行聚合阈值（输入采样数）。
 *
 * AudioWorklet 的 process() 每 128 采样就跑一次：48kHz 下 375 次/秒。
 * 每次都降采样并发一帧的话，上行就是 375 个小帧/秒的 WS JSON 风暴，公网隧道必卡。
 * 按 40–80ms 攒一块：48k → 2048（42.7ms），16k → 1280（80ms）。
 */
const CAPTURE_BATCH_MAX_SAMPLES = 2048;
const CAPTURE_BATCH_MIN_SAMPLES = 1024;

/**
 * 采集 Worklet 源码，内联成 Blob 加载：
 *  - 不发额外请求，不用改 CSP / 静态文件白名单，离线壳里也能用；
 *  - 只把每块单声道 Float32 拷贝一份 postMessage 回主线程（transfer 零复制），
 *    重采样留给主线程——在音频线程里算线性插值会拖垮实时性并造成爆音；
 *  - 永远 return true 保持 processor 存活，直到链路被断开。
 */
const CAPTURE_WORKLET_SOURCE = `
class HanaPcmTapProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) {
      const copy = new Float32Array(channel.length);
      copy.set(channel);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('${WORKLET_PROCESSOR_NAME}', HanaPcmTapProcessor);
`;

/** 首包前补的保护偏移：覆盖蓝牙 / DAC 起播延迟，否则开头几个字会被吞。 */
const PCM_LEAD_IN_MS = 40;

/** 首包淡入时长：直接起播在 D/A 上会有「咔」声。 */
const PCM_FADE_IN_SEC = 0.008;

/** 打断时的线性淡出时长。 */
const PLAYBACK_FADE_OUT_MS = 50;

/** 播放进度轮询周期。 */
const PROGRESS_POLL_MS = 90;

/** 静音保活源的长度：循环播放一小段全零缓冲，让输出通路不被设备挂起。 */
const KEEP_ALIVE_SECONDS = 0.05;

/**
 * 打断检测默认参数。比桌面端（0.032 / 140ms）适度收紧：
 * 手机外放的回声更脏，宁可比用户晚 40ms，也不要自己把自己打断。
 */
const BARGE_IN_DEFAULTS = Object.freeze({ threshold: 0.045, hangoverMs: 180, onsetGuardMs: 250 });

/** 采集约束：三项回声/噪声处理全开，单声道——上行只认一路。 */
const AUDIO_CONSTRAINTS = Object.freeze({
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
});

// ---------------------------------------------------------------- 小工具

/**
 * 造一个带 code 的中文 Error。宿主层的失败要用它抛，不要漏出裸 TypeError。
 * @param {string} code 稳定的机读错误码
 * @param {string} message 给用户看的中文说明
 * @returns {Error & { code: string }}
 */
function createAudioError(code, message) {
  const error = /** @type {Error & { code?: string }} */ (new Error(message));
  error.code = code;
  return /** @type {Error & { code: string }} */ (error);
}

/** @param {unknown} err */
function messageOf(err) {
  if (err && typeof err === 'object' && 'message' in err) return String(/** @type {any} */ (err).message);
  return String(err);
}

/** 正数就用它，否则回落到 fallback。 */
function positiveOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 非负有限数（0 合法）就用它，否则回落到 fallback。 */
function nonNegativeOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** `?.` 容易漏掉「调用本身抛 InvalidStateError」的情形，统一收口成静默失败。 */
function disconnectQuietly(/** @type {any} */ node) {
  try {
    node?.disconnect?.();
  } catch {
    /* 已经断连过的节点再断一次会抛，忽略 */
  }
}

// ---------------------------------------------------------------- 重采样

/**
 * @typedef {object} Pcm16Chunk
 * @property {Uint8Array} pcm 小端 PCM16 单声道字节
 * @property {number} rms 归一化 RMS（0..1，按量化后的采样算）
 */

/**
 * 线性插值重采样到目标采样率，并量化成小端 PCM16，同时给出归一化 RMS。
 *
 * 为什么自己写而不用 OfflineAudioContext：采集链路上的每一帧都要立刻上行，
 * 走离线上下文要额外拷贝 + 异步，纯算术反而更快也更好测。
 *
 * @param {ArrayLike<number>} float32Samples 输入的单声道采样（-1..1）
 * @param {number} inputSampleRate 输入采样率（一般就是 AudioContext.sampleRate）
 * @param {number} [targetSampleRate] 目标采样率，默认 16kHz
 * @returns {Pcm16Chunk}
 */
export function downsampleToPcm16(float32Samples, inputSampleRate, targetSampleRate = DEFAULT_TARGET_SAMPLE_RATE) {
  if (!(typeof inputSampleRate === 'number' && Number.isFinite(inputSampleRate) && inputSampleRate > 0)) {
    throw new Error('重采样失败：输入采样率无效');
  }
  if (!(typeof targetSampleRate === 'number' && Number.isFinite(targetSampleRate) && targetSampleRate > 0)) {
    throw new Error('重采样失败：目标采样率无效');
  }

  const input = /** @type {ArrayLike<number>} */ (float32Samples || []);
  const inputLength = typeof input.length === 'number' ? input.length : 0;
  const ratio = inputSampleRate / targetSampleRate;
  // 一帧至少给 1 个采样：空输入给空结果，不抛错（Worklet 偶尔会推空块）。
  const outputLength = inputLength > 0 ? Math.max(1, Math.floor(inputLength / ratio)) : 0;
  const pcm = new Uint8Array(outputLength * PCM16_BYTES);

  let sumSquares = 0;
  for (let index = 0; index < outputLength; index += 1) {
    const position = index * ratio;
    const lowerIndex = Math.floor(position);
    const fraction = position - lowerIndex;
    const lower = input[lowerIndex] ?? 0;
    // 末尾保持最后一个样本，避免越界读成 0 造成断音
    const upper = input[lowerIndex + 1] ?? lower;
    const sample = lower + (upper - lower) * fraction;
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
    const quantized = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    const int16 = quantized < -32768 ? -32768 : quantized > 32767 ? 32767 : quantized;

    pcm[index * 2] = int16 & 0xff;
    pcm[index * 2 + 1] = (int16 >> 8) & 0xff;

    const normalized = int16 / 32768;
    sumSquares += normalized * normalized;
  }

  const rms = outputLength > 0 ? Math.min(1, Math.sqrt(sumSquares / outputLength)) : 0;
  return { pcm, rms };
}

// ---------------------------------------------------------------- base64

/**
 * 字节转 base64。分块生成字符串：`String.fromCharCode.apply` 一次性吃下几百万个
 * 参数会直接爆栈，这里每组处理 12KB 原始字节，块与块之间用数组 join 拼。
 * @param {Uint8Array} uint8
 * @returns {string}
 */
export function bytesToBase64(uint8) {
  const bytes = uint8;
  const length = bytes && typeof bytes.length === 'number' ? bytes.length : 0;
  if (length === 0) return '';

  const blocks = [];
  for (let start = 0; start < length; start += BASE64_BLOCK_BYTES) {
    const end = Math.min(start + BASE64_BLOCK_BYTES, length);
    const size = end - start;
    const remainder = size % 3;
    // 非末尾块的 size 一定是 3 的整数倍（BLOCK 是 3 的倍数），补齐只出现在最后一块。
    const chars = new Array(((size - remainder) / 3) * 4 + (remainder ? 4 : 0));
    let cursor = 0;

    for (let index = start; index + 2 < end; index += 3) {
      const b0 = bytes[index];
      const b1 = bytes[index + 1];
      const b2 = bytes[index + 2];
      chars[cursor] = BASE64_ALPHABET[b0 >> 2];
      cursor += 1;
      chars[cursor] = BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
      cursor += 1;
      chars[cursor] = BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
      cursor += 1;
      chars[cursor] = BASE64_ALPHABET[b2 & 0x3f];
      cursor += 1;
    }

    if (remainder === 1) {
      const b0 = bytes[end - 1];
      chars[cursor] = BASE64_ALPHABET[b0 >> 2];
      cursor += 1;
      chars[cursor] = BASE64_ALPHABET[(b0 & 0x03) << 4];
      cursor += 1;
      chars[cursor] = BASE64_PAD;
      cursor += 1;
      chars[cursor] = BASE64_PAD;
    } else if (remainder === 2) {
      const b0 = bytes[end - 2];
      const b1 = bytes[end - 1];
      chars[cursor] = BASE64_ALPHABET[b0 >> 2];
      cursor += 1;
      chars[cursor] = BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
      cursor += 1;
      chars[cursor] = BASE64_ALPHABET[(b1 & 0x0f) << 2];
      cursor += 1;
      chars[cursor] = BASE64_PAD;
    }

    blocks.push(chars.join(''));
  }

  return blocks.join('');
}

/** 空白字符（折行的 base64 也得认）。 */
function isBase64Space(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c;
}

/**
 * base64 转字节。先按字符数算解码后长度，超上限直接拒收，不先分配大数组。
 * @param {string} b64
 * @param {number} [maxBytes] 解出字节数上限，默认 4MB
 * @returns {Uint8Array}
 * @throws {Error & { code: string }} 超上限时 code 为 payload_too_large
 */
export function base64ToBytes(b64, maxBytes = DEFAULT_MAX_AUDIO_BYTES) {
  const text = typeof b64 === 'string' ? b64 : '';
  const limit = positiveOr(maxBytes, DEFAULT_MAX_AUDIO_BYTES);

  let charCount = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (!isBase64Space(text.charCodeAt(index))) charCount += 1;
  }
  if (charCount === 0) return new Uint8Array(0);
  if (charCount % 4 !== 0) throw new Error('Base64 长度不合法：必须是 4 的整数倍');

  // 收紧成纯字符序列，顺便校验字符集与补齐位置。
  const codes = new Uint8Array(charCount);
  let cursor = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (isBase64Space(code)) continue;
    if (code === BASE64_PAD.charCodeAt(0)) {
      codes[cursor] = code;
      cursor += 1;
      continue;
    }
    if (code < 128 && BASE64_LOOKUP[code] >= 0) {
      codes[cursor] = code;
      cursor += 1;
      continue;
    }
    throw new Error(`Base64 含非法字符：${text[index]}`);
  }

  let padding = 0;
  while (padding < 2 && charCount - 1 - padding >= 0 && codes[charCount - 1 - padding] === BASE64_PAD.charCodeAt(0)) {
    padding += 1;
  }
  for (let index = 0; index < charCount - padding; index += 1) {
    if (codes[index] === BASE64_PAD.charCodeAt(0)) throw new Error('Base64 补齐符位置不合法');
  }

  const decodedLength = (charCount / 4) * 3 - padding;
  if (decodedLength > limit) {
    throw createAudioError('payload_too_large', `音频分片超过 ${Math.round(limit / 1024 / 1024)}MB 上限，已拒收`);
  }

  const out = new Uint8Array(decodedLength);
  let write = 0;
  for (let index = 0; index < charCount; index += 4) {
    const c0 = BASE64_LOOKUP[codes[index]];
    const c1 = BASE64_LOOKUP[codes[index + 1]];
    const c2 = index + 2 < charCount && codes[index + 2] !== BASE64_PAD.charCodeAt(0) ? BASE64_LOOKUP[codes[index + 2]] : -1;
    const c3 = index + 3 < charCount && codes[index + 3] !== BASE64_PAD.charCodeAt(0) ? BASE64_LOOKUP[codes[index + 3]] : -1;

    if (write < decodedLength) out[write] = ((c0 << 2) | (c1 >> 4)) & 0xff;
    write += 1;
    if (c2 >= 0 && write < decodedLength) {
      out[write] = ((c1 << 4) | (c2 >> 2)) & 0xff;
      write += 1;
    } else {
      write += 1;
    }
    if (c3 >= 0 && write < decodedLength) {
      out[write] = ((c2 << 6) | c3) & 0xff;
      write += 1;
    } else {
      write += 1;
    }
  }

  return out;
}

// ---------------------------------------------------------------- 打断检测

/**
 * @typedef {object} BargeInFrame
 * @property {boolean} speaking 当前是否正在播 TTS
 * @property {number} speakingElapsedMs 本轮开口已经过了多少毫秒
 * @property {'auto'|'manual'} mode 打断模式
 *
 * @typedef {object} BargeInDetector
 * @property {(rms: number, frameMs: number, frame: BargeInFrame) => boolean} feed 喂一帧 RMS，返回是否该打断
 * @property {() => void} reset 清空累计与锁定
 * @property {{ threshold: number, hangoverMs: number, onsetGuardMs: number }} options 生效的阈值
 */

/**
 * 双模式打断检测。
 *
 * 三条规则：
 *  1. `mode === 'manual'`（防误打断）或当前没在播放 → 一律清零返回 false，手动模式永不自触发；
 *  2. 每次开口的头 `onsetGuardMs` 里直接不计时：TTS 首包的回声瞬态最容易骗过阈值；
 *  3. 连续高于阈值累计到 `hangoverMs` 才单次触发，触发后锁定到本轮播放结束或 reset()。
 *
 * @param {{ threshold?: number, hangoverMs?: number, onsetGuardMs?: number }} [options]
 * @returns {BargeInDetector}
 */
export function createBargeInDetector(options = {}) {
  const settings = options || {};
  const threshold = positiveOr(settings.threshold, BARGE_IN_DEFAULTS.threshold);
  const hangoverMs = positiveOr(settings.hangoverMs, BARGE_IN_DEFAULTS.hangoverMs);
  const onsetGuardMs = nonNegativeOr(settings.onsetGuardMs, BARGE_IN_DEFAULTS.onsetGuardMs);

  /** 连续超阈值的累计时长。 */
  let aboveMs = 0;
  /** 本轮是否已经触发过（锁定标志）。 */
  let fired = false;

  function reset() {
    aboveMs = 0;
    fired = false;
  }

  /**
   * @param {number} rms 这一帧的归一化 RMS
   * @param {number} frameMs 这一帧覆盖的毫秒数
   * @param {BargeInFrame} frame
   */
  function feed(rms, frameMs, frame) {
    const speaking = Boolean(frame && frame.speaking);
    const mode = frame && frame.mode === 'manual' ? 'manual' : 'auto';
    if (mode === 'manual' || !speaking) {
      reset();
      return false;
    }
    if (fired) return false;

    const elapsedMs = frame && typeof frame.speakingElapsedMs === 'number' && frame.speakingElapsedMs > 0
      ? frame.speakingElapsedMs
      : 0;
    if (elapsedMs < onsetGuardMs) {
      // 首包回声屏蔽窗：不计时也不累计，但保持未触发
      aboveMs = 0;
      return false;
    }

    if (!(typeof rms === 'number' && Number.isFinite(rms) && rms > threshold)) {
      aboveMs = 0;
      return false;
    }

    aboveMs += positiveOr(frameMs, 0);
    if (aboveMs + 1e-9 >= hangoverMs) {
      fired = true;
      return true;
    }
    return false;
  }

  return {
    feed,
    reset,
    get options() {
      return { threshold, hangoverMs, onsetGuardMs };
    },
  };
}

// ---------------------------------------------------------------- 引擎

/**
 * @typedef {object} CaptureState
 * @property {any} stream
 * @property {any} source
 * @property {any} node
 * @property {any} sink
 * @property {Array<any>} tracks
 * @property {'worklet'|'script'} kind
 *
 * @typedef {object} ScheduledSource
 * @property {any} source
 * @property {any} gain
 * @property {number} durationSec
 * @property {UtteranceState} state
 *
 * @typedef {object} UtteranceState
 * @property {string} utteranceId
 * @property {string} mimeType
 * @property {number} sampleRate
 * @property {number|null} pcmCarryByte 上一包落单的那个字节
 * @property {Array<Uint8Array>} buffered 非 PCM 格式的解码前分片
 * @property {ScheduledSource[]} sources 当前在播/排队中的源
 * @property {number} scheduledMs 已排程的总时长
 * @property {number} declaredTotalMs tts_end 声明的总时长
 * @property {number|null} anchorTime 第一个源的实际起播时间（ctx 时钟）
 * @property {number} nextStartTime 下一个源的无缝起播时间（ctx 时钟）
 * @property {boolean} firstScheduled 是否已经排过首包（淡入只做一次）
 * @property {boolean} ended 是否已收到 tts_end
 * @property {number} pendingDecodes 这一句自己的在途解码数（解码中不能判定「已播完」）
 *
 * @typedef {object} PlaybackProgress
 * @property {string|null} utteranceId
 * @property {number} playedMs
 * @property {number} totalMs
 *
 * @typedef {object} CallAudioEngine
 * @property {() => Promise<void>} startCapture 申请麦克风并开始上行
 * @property {() => void} stopCapture 停掉麦克风（保留 AudioContext 给播放）
 * @property {(muted: boolean) => boolean} setMuted 静音开关
 * @property {(mode: 'auto'|'manual') => 'auto'|'manual'} setBargeInMode 打断模式
 * @property {(utteranceId: string, mimeType?: string, sampleRate?: number) => void} handleTtsStart
 * @property {(utteranceId: string, base64: string) => void} handleTtsAudio
 * @property {(utteranceId: string, totalMs?: number) => void} handleTtsEnd
 * @property {(options?: { graceful?: boolean }) => { utteranceId: string|null, playedMs: number }} stopSpeechPlayback
 * @property {() => PlaybackProgress} getPlaybackProgress
 * @property {() => boolean} isSpeaking
 * @property {() => Promise<void>} dispose 幂等释放
 */

/**
 * 建一台通话音频引擎。
 *
 * 注入项全部可选，默认从 globalThis 惰性取；Node 单测用假对象替换即可。
 *
 * @param {object} [options]
 * @param {(pcm: Uint8Array, rms: number) => void} [options.onPcmChunk] 每个上行的 16kHz PCM 分片
 * @param {(utteranceId: string, playedMs: number, totalMs: number) => void} [options.onPlaybackProgress]
 * @param {(info: { utteranceId: string|null, playedMs: number }) => void} [options.onBargeIn] 自动打断命中
 * @param {(info: { code: string, message: string }) => void} [options.onError] 非致命错误（丢帧、解码失败）
 * @param {any} [options.AudioContext] AudioContext 构造器
 * @param {any} [options.AudioWorkletNode] AudioWorkletNode 构造器
 * @param {any} [options.navigator] 只用到 navigator.mediaDevices
 * @param {boolean} [options.isSecureContext] 覆盖安全上下文判定
 * @param {any} [options.Blob] Blob 构造器（Worklet 源码打包用）
 * @param {{ createObjectURL: (blob: any) => string, revokeObjectURL: (url: string) => void }} [options.URL]
 * @param {() => number} [options.now] 单调时钟（毫秒）
 * @param {(fn: () => void, ms: number) => any} [options.setTimer]
 * @param {(handle: any) => void} [options.clearTimer]
 * @param {number} [options.targetSampleRate] 上行采样率，默认 16kHz
 * @param {number} [options.maxAudioBytes] 单帧 base64 解出上限，默认 4MB
 * @param {{ threshold?: number, hangoverMs?: number, onsetGuardMs?: number }} [options.bargeIn] VAD 阈值
 * @returns {CallAudioEngine}
 */
export function createCallAudioEngine(options = {}) {
  const settings = options || {};
  const targetSampleRate = positiveOr(settings.targetSampleRate, DEFAULT_TARGET_SAMPLE_RATE);
  const maxAudioBytes = positiveOr(settings.maxAudioBytes, DEFAULT_MAX_AUDIO_BYTES);
  const now = typeof settings.now === 'function' ? settings.now : defaultNow;
  const setTimer = typeof settings.setTimer === 'function'
    ? settings.setTimer
    : (fn, ms) => globalThis.setTimeout(fn, ms);
  const clearTimer = typeof settings.clearTimer === 'function'
    ? settings.clearTimer
    : (handle) => globalThis.clearTimeout(handle);

  /** @type {any} */
  let ctx = null;
  /** @type {any} */
  let masterGain = null;
  /** @type {CaptureState|null} */
  let captureState = null;
  /** 上行聚合缓冲：worklet 每 128 采样回调一次，攒够一块再降采样上行。 */
  /** @type {Float32Array|null} */
  let pendingFrame = null;
  let pendingSamples = 0;
  /** @type {Promise<void>|null} */
  let captureStartPromise = null;
  /**
   * 本通电话里所有 TTS 轮次。
   *
   * 服务端会分句流式下发（#0 / #1 / #2）——一句还没播完，下一句的 tts_start 就到了。
   * 用单槽 current 的话，新一句一到达就会把上一句直接从中间掐断，听感就是每句只说一半。
   * 所以这里按 utteranceId 排队，共用全局 nextPlaybackTime 顺次无缝排程；
   * 只有 打断 / tts_truncated / 挂断 才清队。
   * @type {Map<string, UtteranceState>}
   */
  const utterances = new Map();
  /** 到达顺序：用来找「最早还没播完的那一句」。 */
  /** @type {string[]} */
  const utteranceOrder = [];
  /** 全局排程游标：后到的句子自动接在前一句结尾之后。 */
  let nextPlaybackTime = 0;
  /** @type {any} */
  let keepAliveSource = null;
  /** @type {any} */
  let progressTimer = null;
  /** @type {Promise<any>} */
  let decodeChain = Promise.resolve();
  let pendingDecodes = 0;
  let disposed = false;
  /** @type {Promise<void>|null} */
  let disposePromise = null;
  let muted = false;
  /** @type {'auto'|'manual'} */
  let bargeInMode = 'auto';
  /** 每次停播/换轮都 +1，在途异步解码靠它作废。 */
  let playbackGeneration = 0;
  /** @type {number|null} 本轮 TTS 开口的时刻（now() 口径） */
  let speakingStartedAt = null;

  const detector = createBargeInDetector(settings.bargeIn);

  // ------------------------------------------------------------ 宿主解析

  function defaultNow() {
    const perf = globalThis.performance;
    if (perf && typeof perf.now === 'function') return perf.now();
    return Date.now();
  }

  /** 当前 AudioContext 构造器（含老 WebView 的 webkit 前缀）。 */
  function resolveAudioContextCtor() {
    if (typeof settings.AudioContext === 'function') return settings.AudioContext;
    const host = /** @type {any} */ (globalThis);
    if (typeof host.AudioContext === 'function') return host.AudioContext;
    if (typeof host.webkitAudioContext === 'function') return host.webkitAudioContext;
    return null;
  }

  function resolveAudioWorkletNodeCtor() {
    if (typeof settings.AudioWorkletNode === 'function') return settings.AudioWorkletNode;
    const host = /** @type {any} */ (globalThis);
    return typeof host.AudioWorkletNode === 'function' ? host.AudioWorkletNode : null;
  }

  function resolveBlobCtor() {
    if (typeof settings.Blob === 'function') return settings.Blob;
    const host = /** @type {any} */ (globalThis);
    return typeof host.Blob === 'function' ? host.Blob : null;
  }

  function resolveUrlApi() {
    const api = settings.URL !== undefined ? settings.URL : globalThis.URL;
    if (!api || typeof api.createObjectURL !== 'function' || typeof api.revokeObjectURL !== 'function') return null;
    return api;
  }

  function resolveMediaDevices() {
    const nav = settings.navigator !== undefined ? settings.navigator : globalThis.navigator;
    const devices = nav && nav.mediaDevices;
    return devices && typeof devices.getUserMedia === 'function' ? devices : null;
  }

  function isSecure() {
    if (typeof settings.isSecureContext === 'boolean') return settings.isSecureContext;
    return globalThis.isSecureContext === true;
  }

  function currentTimeOf(/** @type {any} */ context) {
    return context && typeof context.currentTime === 'number' && Number.isFinite(context.currentTime)
      ? context.currentTime
      : 0;
  }

  function reportError(/** @type {string} */ code, /** @type {string} */ message) {
    try {
      settings.onError?.({ code, message });
    } catch {
      /* 上报回调自己抛错不能影响通话 */
    }
  }

  // ------------------------------------------------------------ AudioContext

  /** 惰性建 AudioContext（播放与采集共用一份）。 */
  function ensureContext() {
    if (ctx) return ctx;
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) throw createAudioError('audio_unavailable', '当前浏览器不支持 Web 音频，无法进行实时通话');
    try {
      // eslint-disable-next-line new-cap
      ctx = new Ctor({ latencyHint: 'interactive' });
    } catch {
      ctx = new Ctor();
    }
    masterGain = typeof ctx.createGain === 'function' ? ctx.createGain() : null;
    if (masterGain) {
      masterGain.gain.value = 1;
      masterGain.connect(ctx.destination);
    }
    return ctx;
  }

  /**
   * 恢复 AudioContext。
   *
   * resume() 在移动端是异步的（尤其 Android WebView 从后台回来）：不 await 就调
   * getUserMedia / 挂 worklet，会碰上一个还停着的 context，表现为“接通了但没声”。
   * @returns {Promise<void>}
   */
  function resumeContext() {
    try {
      const result = ctx?.resume?.();
      if (result && typeof result.then === 'function') return result.catch(() => {});
    } catch {
      /* 已经被用户手势解锁或上下文已关闭，忽略 */
    }
    return Promise.resolve();
  }

  // ------------------------------------------------------------ 采集

  /**
   * 安全上下文与麦克风可用性预检：只抛带 code 的中文 Error（审查重点 7）。
   */
  function assertCaptureAllowed() {
    if (!isSecure()) {
      throw createAudioError('insecure_context', '需要 HTTPS 才能使用麦克风：请用 https:// 或本机地址打开后再拨打');
    }
    if (!resolveMediaDevices()) {
      throw createAudioError('mic_unavailable', '当前环境无法访问麦克风（navigator.mediaDevices 不可用），请更换浏览器或升级系统');
    }
  }

  /** 用内联 Blob 加载 Worklet；任何一步不顺就返回 null 交给 ScriptProcessor 兜底。 */
  async function createWorkletTap(/** @type {any} */ context) {
    const WorkletNode = resolveAudioWorkletNodeCtor();
    const worklet = context.audioWorklet;
    const BlobCtor = resolveBlobCtor();
    const urlApi = resolveUrlApi();
    if (!WorkletNode || !worklet || typeof worklet.addModule !== 'function' || !BlobCtor || !urlApi) return null;

    /** @type {string|null} */
    let moduleUrl = null;
    try {
      moduleUrl = urlApi.createObjectURL(new BlobCtor([CAPTURE_WORKLET_SOURCE], { type: 'application/javascript' }));
      await worklet.addModule(moduleUrl);
      return new WorkletNode(context, WORKLET_PROCESSOR_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
      });
    } catch {
      // addModule / 构造都可能因为 CSP、旧内核、被禁的 worklet 倒下来
      return null;
    } finally {
      // 不管成功失败都要收回 ObjectURL：模块加进去后 URL 就没用了
      if (moduleUrl) {
        try {
          urlApi.revokeObjectURL(moduleUrl);
        } catch {
          /* 忽略 */
        }
      }
    }
  }

  function createScriptTap(/** @type {any} */ context) {
    if (typeof context.createScriptProcessor !== 'function') return null;
    try {
      return context.createScriptProcessor(SCRIPT_PROCESSOR_FRAME_SIZE, 1, 1);
    } catch {
      return null;
    }
  }

  /** 采集节点：Worklet 优先，失败自动平滑降级到 ScriptProcessor。 */
  async function buildCaptureTap(/** @type {any} */ context) {
    const workletNode = await createWorkletTap(context);
    if (workletNode) return { node: workletNode, kind: /** @type {'worklet'|'script'} */ ('worklet') };
    const scriptNode = createScriptTap(context);
    if (scriptNode) return { node: scriptNode, kind: /** @type {'worklet'|'script'} */ ('script') };
    return null;
  }

  function stopTracks(/** @type {Array<any>} */ tracks) {
    for (const track of tracks) {
      try {
        track.stop?.();
      } catch {
        /* 已停过的轨道再 stop 会抛，忽略 */
      }
    }
  }

  /**
   * 一块要攒多少输入采样：固定 40–80ms，且不超出 worklet 每次回调的几倍。
   * @param {number} inputRate
   */
  function captureBatchSamples(inputRate) {
    const rate = Number.isFinite(inputRate) && inputRate > 0 ? inputRate : targetSampleRate;
    return Math.min(CAPTURE_BATCH_MAX_SAMPLES, Math.max(CAPTURE_BATCH_MIN_SAMPLES, Math.round(rate * 0.08)));
  }

  /** 丢掉未发完的尾巴：静音、停采集、释放之后都不能把旧声音补发出去。 */
  function resetPendingFrame() {
    pendingFrame = null;
    pendingSamples = 0;
  }

  /** 追加一块输入采样，容量按需增长（不每帧新建数组）。 */
  function appendPendingFrame(/** @type {any} */ samples) {
    const need = pendingSamples + samples.length;
    if (!pendingFrame || pendingFrame.length < need) {
      const next = new Float32Array(Math.max(need, CAPTURE_BATCH_MAX_SAMPLES * 2));
      if (pendingFrame && pendingSamples > 0) next.set(pendingFrame.subarray(0, pendingSamples), 0);
      pendingFrame = next;
    }
    pendingFrame.set(samples, pendingSamples);
    pendingSamples = need;
  }

  /** 取走前 count 个采样，余数搬回头部。 */
  function takePendingFrame(/** @type {number} */ count) {
    const frame = /** @type {Float32Array} */ (pendingFrame);
    const out = frame.slice(0, count);
    const rest = pendingSamples - count;
    if (rest > 0) frame.copyWithin(0, count, pendingSamples);
    pendingSamples = rest;
    return out;
  }

  /** 降采样 → 上行回调 → 喂 VAD。一整块只走一次。 */
  function flushCaptureBlock(/** @type {Float32Array} */ block, /** @type {number} */ inputRate) {
    const { pcm, rms } = downsampleToPcm16(block, inputRate, targetSampleRate);
    if (pcm.length > 0) {
      try {
        settings.onPcmChunk?.(pcm, rms);
      } catch {
        /* 上行回调抛错不能拖垮采集线程 */
      }
    }
    feedBargeIn(rms, (block.length / inputRate) * 1000);
  }

  /** 采集帧入口：先攒块，够一块再降采样上行。 */
  function handleCaptureFrame(/** @type {any} */ samples) {
    const state = captureState;
    if (!state || disposed) return;
    if (muted) {
      // 静音期间不攒：一解除静音就补发前几秒的声音是事故
      resetPendingFrame();
      return;
    }
    if (!samples || typeof samples.length !== 'number' || samples.length === 0) return;

    const context = ctx;
    const inputRate = currentSampleRateOf(context) || targetSampleRate;
    const batch = captureBatchSamples(inputRate);
    appendPendingFrame(samples);

    while (pendingSamples >= batch) {
      flushCaptureBlock(takePendingFrame(batch), inputRate);
    }
  }

  function currentSampleRateOf(/** @type {any} */ context) {
    return context && typeof context.sampleRate === 'number' && context.sampleRate > 0 ? context.sampleRate : 0;
  }

  function handleScriptFrame(/** @type {any} */ event) {
    if (!captureState || disposed) return;
    const input = event && event.inputBuffer;
    const channel = input && typeof input.getChannelData === 'function' ? input.getChannelData(0) : null;
    if (channel && channel.length) handleCaptureFrame(channel);
  }

  /**
   * 采集与打断模式无关：静音只是不再上行，VAD 也不该在静音时触发。
   */
  function startCapture() {
    if (disposed) {
      return Promise.reject(createAudioError('audio_disposed', '通话已结束，音频引擎已释放'));
    }
    if (captureState) return Promise.resolve();
    if (captureStartPromise) return captureStartPromise;

    captureStartPromise = (async () => {
      // 预检必须在建 AudioContext、碰 getUserMedia 之前
      assertCaptureAllowed();
      const context = ensureContext();
      // 先等 context 真正跑起来，再谈采集与播放排程
      await resumeContext();

      const mediaDevices = resolveMediaDevices();
      let stream = null;
      let source = null;
      let sink = null;
      let tracks = /** @type {Array<any>} */ ([]);
      try {
        stream = await mediaDevices.getUserMedia({ audio: { ...AUDIO_CONSTRAINTS }, video: false });
        tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
        // 等待授权期间可能已经被挂断：拿到轨道也要立刻还回去
        if (disposed) throw createAudioError('audio_disposed', '通话已结束，音频引擎已释放');
        source = context.createMediaStreamSource(stream);
        sink = typeof context.createGain === 'function' ? context.createGain() : null;
        if (sink) {
          // 零增益汇接 destination：ScriptProcessor 必须接出去才会跑，Worklet 也让链路保持活跃
          sink.gain.value = 0;
        }

        const tap = await buildCaptureTap(context);
        if (disposed) throw createAudioError('audio_disposed', '通话已结束，音频引擎已释放');
        if (!tap) {
          throw createAudioError('mic_unavailable', '麦克风采集初始化失败，请重新拨号');
        }

        if (tap.kind === 'worklet') {
          tap.node.port.onmessage = (/** @type {any} */ event) => handleCaptureFrame(event && event.data);
        } else {
          tap.node.onaudioprocess = (/** @type {any} */ event) => handleScriptFrame(event);
        }

        source.connect(tap.node);
        tap.node.connect(sink || context.destination);
        if (sink) sink.connect(context.destination);

        captureState = { stream, source, node: tap.node, sink, tracks, kind: tap.kind };
        applyMuteToTracks();
        detector.reset();
        speakingStartedAt = null;
      } catch (err) {
        // 失败路径也要把已经拿到的东西全部还回去
        stopTracks(tracks);
        disconnectQuietly(source);
        disconnectQuietly(sink);
        if (err && typeof err === 'object' && 'code' in err) throw err;
        throw createAudioError('mic_unavailable', `无法使用麦克风：${messageOf(err)}`);
      }
    })().finally(() => {
      captureStartPromise = null;
    });

    return captureStartPromise;
  }

  function stopCapture() {
    const state = captureState;
    if (!state) return;
    captureState = null;
    resetPendingFrame();

    if (state.kind === 'worklet') {
      try {
        state.node.port.onmessage = null;
        state.node.port.close?.();
      } catch {
        /* 忽略 */
      }
    } else {
      try {
        state.node.onaudioprocess = null;
      } catch {
        /* 忽略 */
      }
    }

    disconnectQuietly(state.source);
    disconnectQuietly(state.node);
    disconnectQuietly(state.sink);
    stopTracks(state.tracks);
    detector.reset();
    speakingStartedAt = null;
  }

  function applyMuteToTracks() {
    const tracks = captureState ? captureState.tracks : [];
    for (const track of tracks) {
      try {
        track.enabled = !muted;
      } catch {
        /* 轨道可能已经结束，忽略 */
      }
    }
  }

  /**
   * @param {boolean} value
   * @returns {boolean}
   */
  function setMuted(value) {
    muted = value === true;
    detector.reset();
    applyMuteToTracks();
    if (!muted) resumeContext();
    return muted;
  }

  /**
   * @param {'auto'|'manual'} mode
   * @returns {'auto'|'manual'}
   */
  function setBargeInMode(mode) {
    bargeInMode = mode === 'manual' ? 'manual' : 'auto';
    detector.reset();
    return bargeInMode;
  }

  // ------------------------------------------------------------ 打断

  /**
   * 队列里最靠前、还没播完的轮次。
   * 只要还在队列里就算活跃（可能正在解码、正在播、或排队等播）；播完的会被
   * maybeFinalizePlayback 出队，所以第一个就是「当前该报进度的那一句」。
   * @returns {UtteranceState|null}
   */
  function activeUtterance() {
    for (const id of utteranceOrder) {
      const state = utterances.get(id);
      if (state) return state;
    }
    return null;
  }

  /**
   * @param {string} utteranceId
   * @param {string} mimeType
   * @param {number} sampleRate
   * @returns {UtteranceState}
   */
  function createUtterance(utteranceId, mimeType, sampleRate) {
    return {
      utteranceId,
      mimeType,
      sampleRate,
      pcmCarryByte: null,
      buffered: [],
      sources: [],
      scheduledMs: 0,
      declaredTotalMs: 0,
      anchorTime: null,
      nextStartTime: 0,
      firstScheduled: false,
      ended: false,
      pendingDecodes: 0,
    };
  }

  /** 把一个轮次从队列里摘掉（不负责停源，调用方自己决定怎么收）。 */
  function dropUtterance(/** @type {string} */ utteranceId) {
    utterances.delete(utteranceId);
    const index = utteranceOrder.indexOf(utteranceId);
    if (index >= 0) utteranceOrder.splice(index, 1);
  }

  function feedBargeIn(/** @type {number} */ rms, /** @type {number} */ frameMs) {
    const speaking = utterances.size > 0;
    const speakingElapsedMs = speakingStartedAt === null ? 0 : Math.max(0, now() - speakingStartedAt);
    const fired = detector.feed(rms, frameMs, { speaking, speakingElapsedMs, mode: bargeInMode });
    if (!fired) return;

    // 命中即停播，并把 playedMs 交给上层上报 barge_in
    const info = stopSpeechPlayback({ graceful: true });
    try {
      settings.onBargeIn?.(info);
    } catch {
      /* 上报回调不能拖垮采集 */
    }
  }

  // ------------------------------------------------------------ 播放排程

  function ensureKeepAlive() {
    if (keepAliveSource) return;
    const context = ctx;
    if (!context) return;
    try {
      const length = Math.max(1, Math.round(currentSampleRateOf(context) * KEEP_ALIVE_SECONDS));
      const buffer = context.createBuffer(1, length, context.sampleRate);
      // 全零缓冲：只为让输出通路保持活跃，蓝牙耳机 / 部分 DAC 在静音后会吞掉开口的字
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      source.connect(masterGain || context.destination);
      source.start();
      keepAliveSource = source;
    } catch {
      keepAliveSource = null;
    }
  }

  function stopKeepAlive() {
    const source = keepAliveSource;
    if (!source) return;
    keepAliveSource = null;
    try {
      source.stop();
    } catch {
      /* 忽略 */
    }
    disconnectQuietly(source);
  }

  function startProgressTimer() {
    if (progressTimer !== null || utterances.size === 0) return;
    const tick = () => {
      progressTimer = null;
      if (disposed || utterances.size === 0) return;
      const progress = getPlaybackProgress();
      try {
        settings.onPlaybackProgress?.(progress.utteranceId ?? '', progress.playedMs, progress.totalMs);
      } catch {
        /* 忽略 */
      }
      startProgressTimer();
    };
    progressTimer = setTimer(tick, PROGRESS_POLL_MS);
  }

  function stopProgressTimer() {
    if (progressTimer === null) return;
    clearTimer(progressTimer);
    progressTimer = null;
  }

  /**
   * 排一个 AudioBuffer：首包补 40ms 保护偏移 + 8ms 淡入，之后按 nextStartTime 无缝接。
   * 多个 utterance 共用全局 nextPlaybackTime，所以后一句会自然排在前一句之后。
   * @param {UtteranceState} state
   * @param {any} buffer
   * @param {boolean} leadIn 是否给这一包补保护偏移与淡入
   */
  function scheduleBuffer(/** @type {UtteranceState} */ state, /** @type {any} */ buffer, /** @type {boolean} */ leadIn) {
    const context = ensureContext();
    const durationSec = typeof buffer.duration === 'number' && buffer.duration > 0
      ? buffer.duration
      : buffer.length / buffer.sampleRate;
    const contextTime = currentTimeOf(context);
    // 保护偏移只给「本次播报的第一包」：接在上一句后面的首包必须无缝，不能再空 40ms
    const base = Math.max(nextPlaybackTime, contextTime);
    const needsLeadIn = leadIn && nextPlaybackTime <= contextTime;
    const startAt = state.firstScheduled
      ? Math.max(state.nextStartTime, contextTime)
      : base + (needsLeadIn ? PCM_LEAD_IN_MS / 1000 : 0);

    const source = context.createBufferSource();
    source.buffer = buffer;

    const gain = typeof context.createGain === 'function' ? context.createGain() : null;
    if (gain) {
      gain.gain.value = 1;
      if (leadIn) {
        // 用增益斜坡做淡入而不是改采样：不污染上行/下行 PCM 数据，也省一次拷贝
        try {
          gain.gain.setValueAtTime(0, startAt);
          gain.gain.linearRampToValueAtTime(1, startAt + PCM_FADE_IN_SEC);
        } catch {
          /* 忽略 */
        }
      }
      source.connect(gain);
      gain.connect(masterGain || context.destination);
    } else {
      source.connect(masterGain || context.destination);
    }

    const entry = { source, gain, durationSec, state };
    source.onended = () => {
      removeSource(entry);
      maybeFinalizePlayback();
    };
    try {
      source.start(startAt);
    } catch {
      reportError('playback_schedule_failed', '语音播放排程失败，已跳过这一包');
      return null;
    }

    state.sources.push(entry);
    state.firstScheduled = true;
    if (state.anchorTime === null) state.anchorTime = startAt;
    state.nextStartTime = startAt + durationSec;
    state.scheduledMs += durationSec * 1000;
    nextPlaybackTime = Math.max(nextPlaybackTime, state.nextStartTime);

    ensureKeepAlive();
    startProgressTimer();
    return entry;
  }

  function removeSource(/** @type {ScheduledSource} */ entry) {
    const state = entry.state;
    if (!state) return;
    const index = state.sources.indexOf(entry);
    if (index >= 0) state.sources.splice(index, 1);
  }

  function finalizePlayback() {
    stopProgressTimer();
    stopKeepAlive();
    detector.reset();
    speakingStartedAt = null;
    utterances.clear();
    utteranceOrder.length = 0;
    nextPlaybackTime = 0;
  }

  /** 所有轮次都播完、也没有在途解码时收尾。 */
  function maybeFinalizePlayback() {
    if (utterances.size > 0) {
      // 已结束且播完的轮次出队；还没播到的不动
      for (const id of [...utteranceOrder]) {
        const state = utterances.get(id);
        if (!state) {
          dropUtterance(id);
          continue;
        }
          if (state.ended && state.sources.length === 0 && state.buffered.length === 0 && state.pendingDecodes === 0) {
            dropUtterance(id);
          }
      }
    }
    if (utterances.size > 0) return;
    if (pendingDecodes > 0) return;
    finalizePlayback();
  }

  /**
   * @param {UtteranceState} state
   * @returns {PlaybackProgress}
   */
  function progressOf(state) {
    const scheduledMs = Math.max(0, Math.round(state.scheduledMs));
    const totalMs = Math.max(scheduledMs, Math.max(0, Math.round(state.declaredTotalMs)));
    const contextTime = currentTimeOf(ctx);
    const elapsedMs = state.anchorTime === null ? 0 : Math.max(0, (contextTime - state.anchorTime) * 1000);
    const playedMs = Math.round(Math.min(totalMs, Math.min(elapsedMs, scheduledMs)));
    return { utteranceId: state.utteranceId, playedMs, totalMs };
  }

  /**
   * @returns {PlaybackProgress}
   */
  function getPlaybackProgress() {
    const state = activeUtterance();
    if (!state) return { utteranceId: null, playedMs: 0, totalMs: 0 };
    return progressOf(state);
  }

  function isSpeaking() {
    return utterances.size > 0;
  }

  /**
   * 把在播/排队中的源淡出后停掉。
   * @param {UtteranceState} state
   * @param {boolean} graceful 打断报的收尾用淡出；dispose 直接切
   */
  function fadeOutAndStop(state, graceful) {
    const context = ctx;
    const contextTime = currentTimeOf(context);
    for (const entry of state.sources.splice(0)) {
      try {
        if (graceful && entry.gain && entry.gain.gain && typeof entry.gain.gain.linearRampToValueAtTime === 'function') {
          const stopAt = contextTime + PLAYBACK_FADE_OUT_MS / 1000;
          entry.gain.gain.cancelScheduledValues?.(contextTime);
          entry.gain.gain.setValueAtTime(entry.gain.gain.value, contextTime);
          entry.gain.gain.linearRampToValueAtTime(0, stopAt);
          entry.source.stop(stopAt);
        } else {
          entry.source.stop(contextTime);
        }
      } catch {
        /* 已经停掉的源再 stop 会抛 InvalidStateError，忽略 */
      }
      entry.source.onended = null;
      disconnectQuietly(entry.source);
      disconnectQuietly(entry.gain);
    }
  }

  /**
   * 停播：递增代次作废在途解码，再淡出停源。
   * @param {{ graceful?: boolean }} [stopOptions]
   * @returns {{ utteranceId: string|null, playedMs: number }}
   */
  function stopSpeechPlayback(stopOptions = {}) {
    const graceful = !stopOptions || stopOptions.graceful !== false;
    playbackGeneration += 1;

    const state = activeUtterance();
    if (!state) {
      // 队列里可能只剩还没排上的句子（例如刚开始就挂断）
      for (const queued of utterances.values()) fadeOutAndStop(queued, graceful);
      stopProgressTimer();
      stopKeepAlive();
      speakingStartedAt = null;
      utterances.clear();
      utteranceOrder.length = 0;
      nextPlaybackTime = 0;
      return { utteranceId: null, playedMs: 0 };
    }

    const { playedMs } = progressOf(state);
    for (const queued of utterances.values()) fadeOutAndStop(queued, graceful);
    state.buffered.length = 0;
    state.pcmCarryByte = null;
    finalizePlayback();
    return { utteranceId: state.utteranceId, playedMs };
  }

  // ------------------------------------------------------------ TTS 下行

  function isPcmMime(/** @type {string} */ mimeType) {
    return String(mimeType).toLowerCase().includes('pcm');
  }

  /** PCM16 小端字节 → Float32 采样。 */
  function pcm16ToFloat32(/** @type {Uint8Array} */ bytes) {
    const count = Math.floor(bytes.length / PCM16_BYTES);
    const out = new Float32Array(count);
    for (let index = 0; index < count; index += 1) {
      const lo = bytes[index * 2];
      const hi = bytes[index * 2 + 1];
      let value = (hi << 8) | lo;
      if (value >= 0x8000) value -= 0x10000;
      out[index] = value / 32768;
    }
    return out;
  }

  /**
   * PCM 分片：先接上上一包落单的字节，凑齐偶字节才当采样用。
   * @param {UtteranceState} state
   * @param {Uint8Array} bytes
   */
  function appendPcmChunk(state, bytes) {
    let payload = bytes;
    if (state.pcmCarryByte !== null) {
      const merged = new Uint8Array(bytes.length + 1);
      merged[0] = state.pcmCarryByte;
      merged.set(bytes, 1);
      payload = merged;
    }

    const usable = payload.length - (payload.length % PCM16_BYTES);
    state.pcmCarryByte = payload.length % PCM16_BYTES === 1 ? payload[usable] : null;
    if (usable === 0) return;

    const samples = pcm16ToFloat32(usable === payload.length ? payload : payload.subarray(0, usable));
    const buffer = ensureContext().createBuffer(1, samples.length, state.sampleRate);
    if (typeof buffer.copyToChannel === 'function') {
      buffer.copyToChannel(samples, 0);
    } else {
      buffer.getChannelData(0).set(samples);
    }
    scheduleBuffer(state, buffer, !state.firstScheduled);
  }

  /**
   * 非 PCM（mp3/ogg/wav）：分片先攒着，tts_end 时整段解码——半截 mp3 解不出来。
   * 多轮的解码用 decodeChain 串起来，且每步都复核代次与当前轮次。
   * @param {UtteranceState} state
   * @param {Array<Uint8Array>} parts
   */
  function enqueueDecode(state, parts) {
    const context = ensureContext();
    const generation = playbackGeneration;
    pendingDecodes += 1;
    state.pendingDecodes += 1;
    decodeChain = decodeChain
      .then(async () => {
        if (disposed || generation !== playbackGeneration) return;
        const total = parts.reduce((sum, part) => sum + part.length, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          merged.set(part, offset);
          offset += part.length;
        }

        /** @type {any} */
        let decoded = null;
        try {
          decoded = await context.decodeAudioData(merged.buffer);
        } catch (err) {
          if (generation === playbackGeneration) {
            reportError('tts_decode_failed', `语音分片解码失败：${messageOf(err)}`);
          }
          return;
        }

        // 解码期间可能被打断/整队被清：代次与这个轮次本身都要复核
        if (disposed || generation !== playbackGeneration) return;
        if (utterances.get(state.utteranceId) !== state) return;
        scheduleBuffer(state, decoded, !state.firstScheduled);
      })
      .catch((err) => {
        if (generation === playbackGeneration) reportError('tts_decode_failed', messageOf(err));
      })
      .then(() => {
        pendingDecodes -= 1;
        state.pendingDecodes = Math.max(0, state.pendingDecodes - 1);
        maybeFinalizePlayback();
      });
  }

  /**
   * 新一句开始。
   * 分句流式 TTS 下，上一句往往还在播：这里不会动它，两句共用全局排程游标依次接上。
   * @param {string} utteranceId
   * @param {string} [mimeType]
   * @param {number} [sampleRate]
   */
  function handleTtsStart(utteranceId, mimeType = 'audio/mpeg', sampleRate = 24000) {
    if (disposed) return;
    if (typeof utteranceId !== 'string' || !utteranceId) return;

    // 同一个 utteranceId 重发（服务端重试）：只重置它自己，不碰别的句子
    const existing = utterances.get(utteranceId);
    if (existing) {
      fadeOutAndStop(existing, false);
      dropUtterance(utteranceId);
    }

    utterances.set(
      utteranceId,
      createUtterance(
        utteranceId,
        typeof mimeType === 'string' && mimeType ? mimeType : 'audio/mpeg',
        positiveOr(sampleRate, 24000),
      ),
    );
    utteranceOrder.push(utteranceId);
    detector.reset();
    speakingStartedAt = now();
    startProgressTimer();
  }

  /**
   * @param {string} utteranceId
   * @param {string} base64
   */
  function handleTtsAudio(utteranceId, base64) {
    if (disposed) return;
    const state = utterances.get(utteranceId);
    if (!state) return;
    // tts_end 之后的音频帧一定是协议错乱，丢掉（不能让它把 isSpeaking 卡住）
    if (state.ended) return;

    /** @type {Uint8Array} */
    let bytes;
    try {
      bytes = base64ToBytes(base64, maxAudioBytes);
    } catch (err) {
      // 单帧坏掉只丢这一帧，不能把整通电话带崩
      reportError(isPayloadTooLarge(err) ? 'tts_audio_too_large' : 'tts_audio_invalid', messageOf(err));
      return;
    }
    if (bytes.length === 0) return;

    if (isPcmMime(state.mimeType)) {
      appendPcmChunk(state, bytes);
      return;
    }
    state.buffered.push(bytes);
  }

  function isPayloadTooLarge(/** @type {any} */ err) {
    return Boolean(err && typeof err === 'object' && err.code === 'payload_too_large');
  }

  /**
   * @param {string} utteranceId
   * @param {number} [totalMs]
   */
  function handleTtsEnd(utteranceId, totalMs = 0) {
    if (disposed) return;
    const state = utterances.get(utteranceId);
    if (!state) return;

    state.declaredTotalMs = nonNegativeOr(totalMs, state.declaredTotalMs);
    state.ended = true;
    if (state.buffered.length > 0) {
      const parts = state.buffered.splice(0);
      enqueueDecode(state, parts);
    }
    // 末尾落单的单字节凑不成 PCM16 采样，直接丢
    state.pcmCarryByte = null;
    maybeFinalizePlayback();
  }

  // ------------------------------------------------------------ 释放

  async function dispose() {
    if (disposePromise) return disposePromise;
    disposed = true;

    disposePromise = (async () => {
      // 顺序要紧：先停在播/清定时器（还要用 ctx 做淡出），最后再关上下文
      stopCapture();
      stopSpeechPlayback({ graceful: false });
      stopProgressTimer();
      stopKeepAlive();
      finalizePlayback();

      const context = ctx;
      ctx = null;
      masterGain = null;
      if (context) {
        try {
          await context.close?.();
        } catch {
          /* 上下文可能已经被系统关掉 */
        }
      }
    })();

    return disposePromise;
  }

  return {
    startCapture,
    stopCapture,
    setMuted,
    setBargeInMode,
    handleTtsStart,
    handleTtsAudio,
    handleTtsEnd,
    stopSpeechPlayback,
    getPlaybackProgress,
    isSpeaking,
    dispose,
  };
}
