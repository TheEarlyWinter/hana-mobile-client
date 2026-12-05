/* tests/casual_call_audio.test.mjs — 闲聊实时通话的 Web 音频引擎测试
 *
 * 覆盖任务书 5.1 的硬要求：48kHz→16kHz 重采样长度与幅值、base64 往返与超 4MB 拒收、
 * 自动 VAD 的阈值/持续时长/首包屏蔽窗、手动模式绝不自动触发打断、PCM 奇字节
 * pcmCarryByte 跨包拼接、stopSpeechPlayback 递增代次拦截迟到解码；另外补采集链路
 * （Worklet 优先 + ScriptProcessor 回退）、播放排程（40ms 保护偏移、8ms 淡入、
 * 90ms 进度轮询）与 dispose 幂等释放。
 *
 * 宿主能力全部走注入的假对象：AudioContext / AudioWorkletNode / navigator.mediaDevices /
 * Blob / URL / 时钟 / 定时器，所以这个文件在 Node 里零 DOM、零真音频依赖。
 */

import assert from 'node:assert/strict';
import {
  base64ToBytes,
  bytesToBase64,
  createBargeInDetector,
  createCallAudioEngine,
  downsampleToPcm16,
} from '../web/casual-call-audio.js';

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

// ---------------------------------------------------------------- 通用小工具

/** 生成一段单频正弦，用来验证重采样的长度与幅值。 */
function sine(sampleRate, seconds, freq, amplitude) {
  const length = Math.round(sampleRate * seconds);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  return out;
}

/** 把 PCM16 小端字节解回整数样本（顺便验证字节序）。 */
function int16Samples(pcm) {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const count = Math.floor(pcm.byteLength / 2);
  const out = new Int32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = view.getInt16(i * 2, true);
  return out;
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------------------------------------------------------------- 假宿主

function createFakeAudioContext({ sampleRate = 48000 } = {}) {
  const node = {
    gains: [],
    sources: [],
    buffers: [],
    scriptProcessors: [],
  };
  const ctx = {
    sampleRate,
    currentTime: 0,
    state: 'running',
    ctorOptions: null,
    closed: 0,
    resumed: 0,
    decodeCalls: 0,
    decodeImpl: null,
    destination: { connect() {}, disconnect() {} },
    audioWorklet: {
      modules: [],
      failAdd: false,
      async addModule(url) {
        this.modules.push(url);
        if (this.failAdd) throw new Error('addModule 展不开');
      },
    },
    gains: node.gains,
    sources: node.sources,
    buffers: node.buffers,
    scriptProcessors: node.scriptProcessors,
    async resume() {
      ctx.resumed += 1;
    },
    async close() {
      ctx.closed += 1;
      ctx.state = 'closed';
    },
    createGain() {
      const gain = {
        gain: {
          value: 1,
          ops: [],
          setValueAtTime(value, at) {
            gain.gain.ops.push(['set', value, at]);
          },
          linearRampToValueAtTime(value, at) {
            gain.gain.ops.push(['ramp', value, at]);
          },
          cancelScheduledValues(at) {
            gain.gain.ops.push(['cancel', at]);
          },
        },
        connectedTo: null,
        connect(target) {
          gain.connectedTo = target;
        },
        disconnect() {},
      };
      node.gains.push(gain);
      return gain;
    },
    createBufferSource() {
      const source = {
        buffer: null,
        loop: false,
        startedAt: null,
        stopAt: null,
        onended: null,
        connectedTo: null,
        connect(target) {
          source.connectedTo = target;
        },
        disconnect() {},
        start(when) {
          source.startedAt = typeof when === 'number' ? when : ctx.currentTime;
        },
        stop(when) {
          source.stopAt = typeof when === 'number' ? when : ctx.currentTime;
        },
      };
      node.sources.push(source);
      return source;
    },
    createBuffer(channels, length, rate) {
      const data = new Float32Array(length);
      const buffer = {
        numberOfChannels: channels,
        length,
        sampleRate: rate,
        duration: length / rate,
        getChannelData() {
          return data;
        },
        copyToChannel(source) {
          data.set(source);
        },
      };
      node.buffers.push(buffer);
      return buffer;
    },
    createMediaStreamSource(stream) {
      const source = {
        stream,
        connectedTo: null,
        disconnected: false,
        connect(target) {
          source.connectedTo = target;
        },
        disconnect() {
          source.disconnected = true;
        },
      };
      return source;
    },
    createScriptProcessor(frameSize, inputChannels, outputChannels) {
      const processor = {
        frameSize,
        inputChannels,
        outputChannels,
        onaudioprocess: null,
        connectedTo: null,
        disconnected: false,
        connect(target) {
          processor.connectedTo = target;
        },
        disconnect() {
          processor.disconnected = true;
        },
      };
      node.scriptProcessors.push(processor);
      return processor;
    },
    async decodeAudioData(data) {
      ctx.decodeCalls += 1;
      if (typeof ctx.decodeImpl !== 'function') throw new Error('这个用例没有准备 decodeImpl');
      return ctx.decodeImpl(data);
    },
  };
  return ctx;
}

function createFakeWorkletCtor() {
  const instances = [];
  class FakeAudioWorkletNode {
    constructor(context, name, nodeOptions) {
      this.context = context;
      this.name = name;
      this.options = nodeOptions;
      this.connectedTo = null;
      this.disconnected = false;
      this.port = {
        onmessage: null,
        closed: false,
        close() {
          this.closed = true;
        },
        postMessage() {},
      };
      instances.push(this);
    }
    connect(target) {
      this.connectedTo = target;
    }
    disconnect() {
      this.disconnected = true;
    }
  }
  return { FakeAudioWorkletNode, instances };
}

function createFakeMedia() {
  const track = {
    kind: 'audio',
    enabled: true,
    stopped: false,
    stop() {
      track.stopped = true;
    },
  };
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  };
  const calls = [];
  const mediaDevices = {
    async getUserMedia(constraints) {
      calls.push(constraints);
      return stream;
    },
  };
  return { track, stream, calls, mediaDevices };
}

function createFakeUrlApi() {
  const created = [];
  const revoked = [];
  class FakeBlob {
    constructor(parts, options) {
      this.parts = parts;
      this.type = options && options.type;
    }
  }
  const urlApi = {
    createObjectURL(blob) {
      created.push(blob);
      return `blob:fake-${created.length}`;
    },
    revokeObjectURL(url) {
      revoked.push(url);
    },
  };
  return { FakeBlob, urlApi, created, revoked };
}

function createClock() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimer(fn, ms) {
      seq += 1;
      timers.set(seq, { fn, ms });
      return seq;
    },
    clearTimer(handle) {
      timers.delete(handle);
    },
    size() {
      return timers.size;
    },
    list() {
      return [...timers.values()].map((timer) => timer.ms);
    },
    async tick() {
      const batch = [...timers.values()];
      timers.clear();
      for (const timer of batch) await timer.fn();
    },
  };
}

/**
 * 组装一台引擎：所有宿主能力都是假对象，时钟可以手拨。
 * `scheduledFrames` 用来读「真的排进了播放队列的非静音缓冲」（静音保活源不算）。
 */
function createHarness(engineOverrides = {}) {
  const ctx = createFakeAudioContext();
  const media = createFakeMedia();
  const worklet = createFakeWorkletCtor();
  const blob = createFakeUrlApi();
  const clock = createClock();
  const chunks = [];
  const progress = [];
  const bargeIns = [];
  const errors = [];
  let clockMs = 0;

  const engine = createCallAudioEngine({
    AudioContext: function FakeAudioContext(ctorOptions) {
      ctx.ctorOptions = ctorOptions;
      return ctx;
    },
    AudioWorkletNode: worklet.FakeAudioWorkletNode,
    navigator: { mediaDevices: media.mediaDevices },
    isSecureContext: true,
    Blob: blob.FakeBlob,
    URL: blob.urlApi,
    now: () => clockMs,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onPcmChunk: (pcm, rms) => chunks.push({ pcm, rms }),
    onPlaybackProgress: (utteranceId, playedMs, totalMs) => progress.push({ utteranceId, playedMs, totalMs }),
    onBargeIn: (info) => bargeIns.push(info),
    onError: (info) => errors.push(info),
    ...engineOverrides,
  });

  const scheduledFrames = () =>
    ctx.sources
      .filter((source) => source.buffer && source.startedAt !== null)
      .map((source) => ({
        source,
        data: source.buffer.getChannelData(0),
        startAt: source.startedAt,
        sampleRate: source.buffer.sampleRate,
      }))
      .filter((frame) => frame.data.some((value) => value !== 0));

  return {
    engine,
    ctx,
    media,
    worklet,
    blob,
    clock,
    chunks,
    progress,
    bargeIns,
    errors,
    scheduledFrames,
    advance(ms) {
      clockMs += ms;
    },
  };
}

/** 把若干字节拼成 Uint8Array，测试里少写点噪音。 */
function bytes(...values) {
  return Uint8Array.from(values);
}

// ---------------------------------------------------------------- 重采样

await t('downsampleToPcm16：48kHz → 16kHz 的长度、幅值与线性插值', () => {
  const input = sine(48000, 1, 100, 0.5);
  const { pcm, rms } = downsampleToPcm16(input, 48000);

  assert.equal(pcm.length, 16000 * 2, '1 秒 48kHz 应重采样成 16000 个 16bit 采样');
  const samples = int16Samples(pcm);
  assert.equal(samples.length, 16000);

  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value) / 32768);
  assert.ok(peak > 0.49 && peak <= 0.501, `峰值应≈0.5，实际 ${peak}`);

  // 0.5 幅值正弦的归一化 RMS = 0.5/√2 ≈ 0.35355
  assert.ok(Math.abs(rms - 0.35355) < 0.005, `RMS 应≈0.35355，实际 ${rms}`);
  assert.ok(rms > 0 && rms < 1, 'RMS 必须归一化在 0..1');

  // 采样率比 3:1，输出第 10 个点应落在输入第 30 个点上
  assert.ok(Math.abs(samples[10] / 32768 - input[30]) < 0.01, '线性插值应按下采样比例取点');
});

await t('downsampleToPcm16：直流幅值、小端字节序与显式目标采样率', () => {
  const input = new Float32Array(480).fill(0.25);
  const { pcm, rms } = downsampleToPcm16(input, 48000);

  assert.equal(pcm.length, 160 * 2);
  assert.equal(pcm[0], 0x00, '低字节在前');
  assert.equal(pcm[1], 0x20, '高字节在后（8192 = 0x2000）');
  assert.ok(Math.abs(rms - 0.25) < 1e-6, `直流 0.25 的 RMS 应为 0.25，实际 ${rms}`);

  const to8k = downsampleToPcm16(input, 48000, 8000);
  assert.equal(to8k.pcm.length, 80 * 2, '显式目标采样率 8kHz 应得到 80 个采样');

  // 超范围样本必须钳位，不能回绕成反向爆音
  const clipped = downsampleToPcm16(new Float32Array(48).fill(1.5), 48000);
  const clippedSamples = int16Samples(clipped.pcm);
  assert.equal(clippedSamples[0], 32767);
  assert.ok(Math.abs(clipped.rms - 32767 / 32768) < 1e-4);
});

await t('downsampleToPcm16：空输入与非法采样率', () => {
  const empty = downsampleToPcm16(new Float32Array(0), 48000);
  assert.equal(empty.pcm.length, 0);
  assert.equal(empty.rms, 0);

  assert.throws(() => downsampleToPcm16(new Float32Array(4), 0), /采样率/, '输入采样率为 0 必须报错');
  assert.throws(() => downsampleToPcm16(new Float32Array(4), 48000, Number.NaN), /采样率/);
  assert.throws(() => downsampleToPcm16(new Float32Array(4), -48000), /采样率/);
});

// ---------------------------------------------------------------- base64

await t('bytesToBase64 / base64ToBytes：往返、已知值与大块分片', () => {
  for (const sample of [
    new Uint8Array(0),
    bytes(0),
    bytes(0, 255),
    bytes(1, 2, 3),
    bytes(0, 1, 2, 3, 4),
    bytes(255, 255, 255),
  ]) {
    const encoded = bytesToBase64(sample);
    assert.deepEqual(base64ToBytes(encoded), sample, `${sample.length} 字节应能原样往返`);
  }

  assert.equal(bytesToBase64(Uint8Array.from([102, 111, 111, 98, 97, 114])), 'Zm9vYmFy');
  assert.equal(bytesToBase64(bytes(0, 255, 128)), 'AP+A');
  assert.equal(bytesToBase64(new Uint8Array(0)), '');

  // 1MB：分块编码不能因为 String.fromCharCode.apply 参数过多而爆栈
  const big = new Uint8Array(1024 * 1024);
  for (let i = 0; i < big.length; i += 1) big[i] = i % 251;
  const bigBase64 = bytesToBase64(big);
  assert.equal(bigBase64.length, Math.ceil(big.length / 3) * 4);
  const back = base64ToBytes(bigBase64);
  assert.equal(back.length, big.length);
  assert.ok(sameBytes(back, big), '1MB 往返必须逐字节一致');

  // 宽松接受换行/空白的 base64（服务端可能折行）
  assert.deepEqual(base64ToBytes('Zm9v\nYmFy '), Uint8Array.from([102, 111, 111, 98, 97, 114]));
});

await t('base64ToBytes：超过 4MB 上限拒收，非法输入报错', () => {
  const limit = 4 * 1024 * 1024;

  assert.throws(
    () => base64ToBytes(bytesToBase64(bytes(1, 2, 3, 4)), 3),
    (err) => err.code === 'payload_too_large',
    '显式上限必须生效并带 code',
  );

  const oversize = new Uint8Array(limit + 1);
  assert.throws(() => base64ToBytes(bytesToBase64(oversize)), /上限/, '默认上限是 4MB');

  const exact = base64ToBytes(bytesToBase64(new Uint8Array(limit)));
  assert.equal(exact.length, limit, '正好 4MB 必须放行');

  assert.throws(() => base64ToBytes('Zm9v*'), /Base64/, '非法字符要报错');
  assert.throws(() => base64ToBytes('Zm9'), /Base64/, '长度不是 4 的倍数要报错');
});

// ---------------------------------------------------------------- VAD

const autoFeed = (detector, rms, frameMs, elapsed) =>
  detector.feed(rms, frameMs, { speaking: true, speakingElapsedMs: elapsed, mode: 'auto' });

await t('createBargeInDetector：默认参数与 180ms 连续超阈值只触发一次', () => {
  const detector = createBargeInDetector();
  assert.deepEqual(detector.options, { threshold: 0.045, hangoverMs: 180, onsetGuardMs: 250 });

  // 8 帧 × 20ms = 160ms，还差一帧
  for (let i = 0; i < 8; i += 1) assert.equal(autoFeed(detector, 0.06, 20, 400), false, `第 ${i + 1} 帧不应触发`);
  assert.equal(autoFeed(detector, 0.06, 20, 400), true, '累计 180ms 必须触发');

  // 触发后锁定到本轮播放结束
  for (let i = 0; i < 5; i += 1) assert.equal(autoFeed(detector, 0.9, 20, 600), false, '同一轮只触发一次');

  // 播放结束解锁：新一轮要从零开始重新累计
  assert.equal(detector.feed(0.9, 20, { speaking: false, speakingElapsedMs: 0, mode: 'auto' }), false);
  for (let i = 0; i < 8; i += 1) assert.equal(autoFeed(detector, 0.06, 20, 400), false, '新一轮先累计 160ms');
  assert.equal(autoFeed(detector, 0.06, 20, 400), true, '新的一轮重新累计到 180ms 才触发');
});

await t('createBargeInDetector：首包屏蔽窗内绝不因回声触发', () => {
  const detector = createBargeInDetector();
  const fired = [];
  for (let elapsed = 0; elapsed <= 1200; elapsed += 20) {
    if (autoFeed(detector, 0.2, 20, elapsed)) fired.push(elapsed);
    if (fired.length) break;
  }
  assert.equal(fired.length, 1, '长时间大声也必须只触发一次');
  assert.ok(fired[0] > 250, `首包 250ms 屏蔽窗内不得触发，实际 ${fired[0]}ms`);
  assert.ok(fired[0] >= 400 && fired[0] <= 460, `屏蔽窗结束后还需约 180ms，实际 ${fired[0]}ms`);

  // 窗口外也要真的能触发：阈值正上方的一点噪音不算
  const quiet = createBargeInDetector();
  for (let i = 0; i < 30; i += 1) {
    assert.equal(quiet.feed(0.045, 20, { speaking: true, speakingElapsedMs: 1000, mode: 'auto' }), false, '等于阈值不算超过');
  }
});

await t('createBargeInDetector：手动模式绝不自动触发，切回自动从零累计', () => {
  const detector = createBargeInDetector();
  for (let i = 0; i < 120; i += 1) {
    assert.equal(
      detector.feed(0.9, 20, { speaking: true, speakingElapsedMs: 5000, mode: 'manual' }),
      false,
      '防误打断模式下永远不能自动触发',
    );
  }
  for (let i = 0; i < 8; i += 1) assert.equal(autoFeed(detector, 0.9, 20, 5000), false, '切回自动后要重新累计');
  assert.equal(autoFeed(detector, 0.9, 20, 5000), true);
});

await t('createBargeInDetector：回落清零、未播放不累计、reset 清锁', () => {
  const detector = createBargeInDetector({ threshold: 0.05, hangoverMs: 100, onsetGuardMs: 0 });

  for (let i = 0; i < 4; i += 1) assert.equal(autoFeed(detector, 0.06, 20, 1000), false);
  assert.equal(autoFeed(detector, 0.02, 20, 1000), false, '一帧回落到阈值下必须清零');
  for (let i = 0; i < 4; i += 1) assert.equal(autoFeed(detector, 0.06, 20, 1000), false, '清零后重新累计');
  assert.equal(autoFeed(detector, 0.06, 20, 1000), true);

  detector.reset();
  for (let i = 0; i < 4; i += 1) assert.equal(autoFeed(detector, 0.06, 20, 1000), false, 'reset 后重新累计');
  assert.equal(autoFeed(detector, 0.06, 20, 1000), true, 'reset 后仍能在 100ms 处触发');

  // 没在说话时喂进来只会清状态，不会触发
  for (let i = 0; i < 30; i += 1) {
    assert.equal(detector.feed(0.9, 20, { speaking: false, speakingElapsedMs: 0, mode: 'auto' }), false);
  }
});

// ---------------------------------------------------------------- 播放

await t('引擎：PCM 奇字节 pcmCarryByte 跨包拼接，末尾单字节丢弃', async () => {
  const h = createHarness();
  h.engine.handleTtsStart('u-pcm', 'audio/pcm;rate=24000', 24000);

  h.engine.handleTtsAudio('u-pcm', bytesToBase64(bytes(1)));
  assert.equal(h.scheduledFrames().length, 0, '单独一个字节凑不成采样，只能留作进位');

  h.engine.handleTtsAudio('u-pcm', bytesToBase64(bytes(2, 3, 4)));
  let frames = h.scheduledFrames();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].data.length, 2, '1+3=4 字节正好凑出 2 个采样');
  assert.ok(Math.abs(frames[0].data[0] - 0x0201 / 32768) < 1e-6, '上一包尾字节 0x01 必须补在低位');
  assert.ok(Math.abs(frames[0].data[1] - 0x0403 / 32768) < 1e-6);

  h.engine.handleTtsAudio('u-pcm', bytesToBase64(bytes(5)));
  assert.equal(h.scheduledFrames().length, 1, '又是单字节：继续进位，不排程');

  h.engine.handleTtsAudio('u-pcm', bytesToBase64(bytes(6, 7)));
  frames = h.scheduledFrames();
  assert.equal(frames.length, 2);
  assert.equal(frames[1].data.length, 1);
  assert.ok(Math.abs(frames[1].data[0] - 0x0605 / 32768) < 1e-6, '0x05 是上一包的进位');

  h.engine.handleTtsEnd('u-pcm', 10);
  assert.equal(h.scheduledFrames().length, 2, '剩下的单字节 0x07 凑不成采样，直接丢弃');
  await h.engine.dispose();
});

await t('引擎：stopSpeechPlayback 递增代次，拦截迟到解码', async () => {
  const h = createHarness();
  let resolveDecode = null;
  h.ctx.decodeImpl = () => new Promise((resolve) => {
    resolveDecode = resolve;
  });

  h.engine.handleTtsStart('u-late', 'audio/mpeg', 24000);
  assert.equal(h.engine.isSpeaking(), true);
  h.engine.handleTtsAudio('u-late', bytesToBase64(bytes(1, 2, 3, 4)));
  h.engine.handleTtsEnd('u-late', 500);

  await flush();
  assert.equal(h.ctx.decodeCalls, 1, 'tts_end 后应开始解码');

  const stopped = h.engine.stopSpeechPlayback({ graceful: true });
  assert.deepEqual(stopped, { utteranceId: 'u-late', playedMs: 0 });
  assert.equal(h.engine.isSpeaking(), false);

  // 解码在打断之后才回来：必须被代次拦截，不能偷偷把声音播出来
  const lateBuffer = h.ctx.createBuffer(1, 12000, 24000);
  lateBuffer.getChannelData(0).fill(0.25);
  resolveDecode(lateBuffer);
  await flush();
  await flush();
  assert.equal(h.scheduledFrames().length, 0, '打断后到的解码结果不得排程');
  assert.equal(h.engine.isSpeaking(), false);
  await h.engine.dispose();
});

await t('引擎：PCM 首包 40ms 保护偏移、8ms 淡入，后续包无缝接续', async () => {
  const h = createHarness();
  h.ctx.currentTime = 1;
  h.engine.handleTtsStart('u-lead', 'audio/pcm;rate=24000', 24000);
  h.engine.handleTtsAudio('u-lead', bytesToBase64(new Uint8Array(2400).fill(0x40)));

  const [first] = h.scheduledFrames();
  assert.ok(first, '首包必须排程');
  assert.ok(Math.abs(first.startAt - 1.04) < 1e-6, `首包前应补 40ms 偏移，实际 ${first.startAt}`);
  const ops = first.source.connectedTo.gain.ops;
  const ramp = ops.find(([op]) => op === 'ramp');
  assert.ok(ramp, '首包必须带淡入斜坡');
  assert.equal(ramp[1], 1);
  assert.ok(Math.abs(ramp[2] - (1.04 + 0.008)) < 1e-6, '淡入时长应为 8ms');

  h.engine.handleTtsAudio('u-lead', bytesToBase64(new Uint8Array(2400).fill(0x40)));
  const frames = h.scheduledFrames();
  assert.equal(frames.length, 2);
  assert.ok(Math.abs(frames[1].startAt - 1.09) < 1e-6, '第二包应紧接在首包 50ms 之后');
  assert.equal(frames[1].source.connectedTo.gain.ops.filter(([op]) => op === 'ramp').length, 0, '只有首包淡入');

  h.ctx.currentTime = 1.06;
  assert.deepEqual(h.engine.getPlaybackProgress(), { utteranceId: 'u-lead', playedMs: 20, totalMs: 100 });
  await h.engine.dispose();
});

await t('引擎：播放中每 90ms 轮询进度，停止后不再轮询', async () => {
  const h = createHarness();
  h.engine.handleTtsStart('u-prog', 'audio/pcm;rate=24000', 24000);
  h.engine.handleTtsAudio('u-prog', bytesToBase64(new Uint8Array(2400).fill(0x20)));

  assert.deepEqual(h.clock.list(), [90], '开始播放后应按 90ms 轮询');
  h.ctx.currentTime = 0.06;
  await h.clock.tick();
  assert.equal(h.progress.length, 1);
  assert.deepEqual(h.progress[0], { utteranceId: 'u-prog', playedMs: 20, totalMs: 50 });
  assert.deepEqual(h.clock.list(), [90], '没播完就要继续轮询');

  h.engine.stopSpeechPlayback({ graceful: true });
  assert.equal(h.clock.size(), 0, '停止后必须清掉轮询定时器');
  await h.engine.dispose();
});

await t('引擎：非 PCM 分片先缓存，tts_end 时串行解码再排程', async () => {
  const h = createHarness();
  h.ctx.decodeImpl = async () => {
    const buffer = h.ctx.createBuffer(1, 4800, 24000);
    buffer.getChannelData(0).fill(0.25);
    return buffer;
  };

  h.engine.handleTtsStart('u-mp3', 'audio/mpeg', 24000);
  h.engine.handleTtsAudio('u-mp3', bytesToBase64(bytes(1, 2, 3)));
  h.engine.handleTtsAudio('u-mp3', bytesToBase64(bytes(4, 5, 6)));
  await flush();
  assert.equal(h.ctx.decodeCalls, 0, '分片没到齐前不能解码');

  h.engine.handleTtsEnd('u-mp3', 200);
  await flush();
  await flush();
  assert.equal(h.ctx.decodeCalls, 1);
  const frames = h.scheduledFrames();
  assert.equal(frames.length, 1);
  assert.ok(frames[0].startAt >= 0.04, '解码回来的首包也要有保护偏移');
  await h.engine.dispose();
});

await t('引擎：自动模式回声打断会停播并上报 barge_in 信息，手动模式不动', async () => {
  const auto = createHarness();
  await auto.engine.startCapture();
  auto.engine.setBargeInMode('auto');
  auto.engine.handleTtsStart('u-vad', 'audio/pcm;rate=24000', 24000);
  auto.engine.handleTtsAudio('u-vad', bytesToBase64(new Uint8Array(2400).fill(0x30)));
  const node = auto.worklet.instances[0];

  auto.advance(400); // 说话已经进行 400ms，过了 250ms 首包屏蔽窗
  let firedAt = -1;
  for (let i = 0; i < 60; i += 1) {
    node.port.onmessage({ data: new Float32Array(480).fill(0.5) }); // 每帧 10ms
    if (auto.bargeIns.length) {
      firedAt = i;
      break;
    }
  }
  assert.ok(firedAt >= 17, `180ms 持续才能触发（每帧 10ms），实际第 ${firedAt + 1} 帧`);
  assert.equal(auto.engine.isSpeaking(), false, '自动打断必须停掉在播语音');
  assert.equal(auto.bargeIns[0].utteranceId, 'u-vad');
  assert.equal(typeof auto.bargeIns[0].playedMs, 'number');
  await auto.engine.dispose();

  const manual = createHarness();
  await manual.engine.startCapture();
  manual.engine.setBargeInMode('manual');
  manual.engine.handleTtsStart('u-manual', 'audio/pcm;rate=24000', 24000);
  manual.engine.handleTtsAudio('u-manual', bytesToBase64(new Uint8Array(2400).fill(0x30)));
  const manualNode = manual.worklet.instances[0];
  manual.advance(5000);
  for (let i = 0; i < 120; i += 1) manualNode.port.onmessage({ data: new Float32Array(480).fill(0.9) });
  assert.equal(manual.bargeIns.length, 0, '防误打断模式下无论多大声都不许自动打断');
  assert.equal(manual.engine.isSpeaking(), true);
  // 采集现在按 48kHz / 2048 采样（≈43ms）一块上行：120 帧 × 480 采样 → 28 块
  assert.equal(manual.chunks.length, Math.floor((120 * 480) / 2048), '麦克风上行不能因为模式不同而中断');
  await manual.engine.dispose();
});

// ---------------------------------------------------------------- 采集

await t('引擎：非安全上下文与缺麦克风时抛带 code 的中文错误', async () => {
  const insecure = createCallAudioEngine({
    isSecureContext: false,
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          throw new Error('不该走到 getUserMedia');
        },
      },
    },
  });
  await assert.rejects(insecure.startCapture(), (err) => {
    assert.ok(err instanceof Error, '必须是 Error，不能是裸 TypeError');
    assert.equal(err.code, 'insecure_context');
    assert.match(err.message, /HTTPS/);
    return true;
  });
  await insecure.dispose();

  const noMic = createCallAudioEngine({ isSecureContext: true, navigator: {} });
  await assert.rejects(noMic.startCapture(), (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.code, 'mic_unavailable');
    assert.match(err.message, /麦克风/);
    return true;
  });
  await noMic.dispose();
});

await t('引擎：Worklet 优先采集、参数正确、静音开关与释放', async () => {
  const h = createHarness();
  await h.engine.startCapture();

  assert.equal(h.media.calls.length, 1);
  assert.deepEqual(h.media.calls[0], {
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    video: false,
  });
  assert.equal(h.ctx.resumed, 1, '必须在用户手势链上解锁 AudioContext');
  assert.equal(h.ctx.audioWorklet.modules.length, 1);
  assert.deepEqual(h.blob.revoked, ['blob:fake-1'], 'Worklet 的 ObjectURL 必须立刻 revoke');
  assert.equal(h.worklet.instances.length, 1);

  const node = h.worklet.instances[0];
  assert.equal(node.name, 'hana-pcm-tap');
  assert.equal(typeof node.port.onmessage, 'function');
  assert.ok(node.connectedTo, 'Worklet 节点要接到静音汇');

  node.port.onmessage({ data: new Float32Array(1500).fill(0.5) });
  assert.equal(h.chunks.length, 0, '不足一块不上行（避免每 2.7ms 一个 WS 小帧）');

  node.port.onmessage({ data: new Float32Array(548).fill(0.5) });
  assert.equal(h.chunks.length, 1, '攒满 2048 采样（≈43ms）才发一块');
  const pcmBytes = h.chunks[0].pcm.length;
  assert.ok(pcmBytes > 1300 && pcmBytes % 2 === 0, `2048 采样 48k→16k 应产生约 682 个采样，实际 ${pcmBytes} 字节`);
  assert.ok(Math.abs(h.chunks[0].rms - 0.5) < 1e-3);

  h.engine.setMuted(true);
  assert.equal(h.media.track.enabled, false, '静音必须同步关掉轨道');
  node.port.onmessage({ data: new Float32Array(2048).fill(0.5) });
  assert.equal(h.chunks.length, 1, '静音期间不能上行音频');

  h.engine.setMuted(false);
  assert.equal(h.media.track.enabled, true);
  node.port.onmessage({ data: new Float32Array(2048).fill(0.5) });
  assert.equal(h.chunks.length, 2, '解除静音后重新攒够一块就恢复上行');

  h.engine.stopCapture();
  assert.equal(h.media.track.stopped, true, '停止采集必须停掉 MediaStreamTrack');
  assert.equal(node.disconnected, true);
  assert.equal(node.port.onmessage, null);

  await h.engine.dispose();
  assert.equal(h.ctx.closed, 1);
});

await t('引擎：Worklet 不可用或 addModule 失败时自动回退 ScriptProcessor', async () => {
  const failed = createHarness();
  failed.ctx.audioWorklet.failAdd = true;
  await failed.engine.startCapture();

  assert.equal(failed.worklet.instances.length, 0);
  assert.equal(failed.ctx.scriptProcessors.length, 1);
  assert.deepEqual(failed.blob.revoked.length, 1, '失败路径也必须 revoke ObjectURL');

  const processor = failed.ctx.scriptProcessors[0];
  assert.equal(processor.frameSize, 2048);
  processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(2048).fill(0.25) } });
  assert.equal(failed.chunks.length, 1);
  assert.equal(failed.chunks[0].pcm.length, Math.floor(2048 / 3) * 2, '2048 帧 48kHz 应降成 682 个采样');
  assert.ok(Math.abs(failed.chunks[0].rms - 0.25) < 1e-3);
  await failed.engine.dispose();

  const none = createHarness();
  delete none.ctx.audioWorklet;
  await none.engine.startCapture();
  assert.equal(none.ctx.scriptProcessors.length, 1, '没有 audioWorklet 时直接走 ScriptProcessor');
  await none.engine.dispose();
});

await t('引擎：48kHz 逐个 128 采样回调，上行合并到 ~43ms 一块', async () => {
  const h = createHarness();
  await h.engine.startCapture();
  const node = h.worklet.instances[0];

  // 48kHz 下 128 采样 = 2.67ms：输 32 块（共 4096 采样）只该上行 2 次
  for (let i = 0; i < 32; i += 1) node.port.onmessage({ data: new Float32Array(128).fill(0.4) });

  assert.equal(h.chunks.length, 2, '32 块 128 采样应只触发 2 次 onPcmChunk（不是 32 次）');
  for (const chunk of h.chunks) {
    assert.ok(chunk.pcm.length > 1300, `每块应接近 43ms 的 16kHz PCM，实际 ${chunk.pcm.length} 字节`);
    assert.equal(chunk.pcm.length % 2, 0, 'PCM16 必须偶字节');
  }
  await h.engine.dispose();
});

await t('引擎：分句流式 TTS 多轮排队，后一句不会把前一句掐断', async () => {
  const h = createHarness();
  h.ctx.currentTime = 1;

  h.engine.handleTtsStart('u0', 'audio/pcm;rate=24000', 24000);
  h.engine.handleTtsAudio('u0', bytesToBase64(new Uint8Array(4800).fill(0x20))); // 100ms
  assert.equal(h.scheduledFrames().length, 1);

  // 第一句还没播完，第二句的 tts_start 就到了（分句流式 TTS 的常态）
  h.engine.handleTtsStart('u1', 'audio/pcm;rate=24000', 24000);
  h.engine.handleTtsAudio('u1', bytesToBase64(new Uint8Array(4800).fill(0x20)));

  const frames = h.scheduledFrames();
  assert.equal(frames.length, 2, '两句都要排上，不能因为新一句到达就掐掉上一句');
  assert.ok(Math.abs(frames[1].startAt - (frames[0].startAt + 0.1)) < 1e-6, '句间应无缝衔接：首包保护偏移不能再补一次');

  assert.equal(h.engine.isSpeaking(), true);
  assert.equal(h.engine.getPlaybackProgress().utteranceId, 'u0', '进度报最早还没播完的那句');

  const stopped = h.engine.stopSpeechPlayback({ graceful: true });
  assert.equal(stopped.utteranceId, 'u0');
  assert.equal(h.engine.isSpeaking(), false, '打断要把整队清空');
  assert.equal(h.engine.getPlaybackProgress().utteranceId, null);
  await h.engine.dispose();
});

// ---------------------------------------------------------------- 释放

await t('引擎：dispose 幂等释放全部资源，释放后拒绝再采集', async () => {
  const h = createHarness();
  await h.engine.startCapture();
  h.engine.handleTtsStart('u-d', 'audio/pcm;rate=24000', 24000);
  h.engine.handleTtsAudio('u-d', bytesToBase64(new Uint8Array(240).fill(0x11)));
  assert.equal(h.engine.isSpeaking(), true);
  assert.ok(h.clock.size() >= 1, '播放中应该有进度定时器');

  await h.engine.dispose();
  assert.equal(h.media.track.stopped, true);
  assert.equal(h.ctx.closed, 1);
  assert.equal(h.engine.isSpeaking(), false);
  assert.equal(h.clock.size(), 0, '所有定时器都要清掉');

  await h.engine.dispose();
  await h.engine.dispose();
  assert.equal(h.ctx.closed, 1, '重复 dispose 不能再关一次 AudioContext');

  await assert.rejects(h.engine.startCapture(), /释放/);
  assert.equal(h.media.calls.length, 1, '释放后不能再申请麦克风');
});

process.exitCode = bad ? 1 : 0;
