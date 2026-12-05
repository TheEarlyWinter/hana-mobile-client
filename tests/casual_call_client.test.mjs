/* tests/casual_call_client.test.mjs — /ws/call 协议客户端测试
 *
 * 用假 WebSocket（可控 readyState、手动触发 onopen/onmessage/onclose）覆盖：
 * 握手 start 帧字段与同源地址推导、started 才 resolve、握手前 error/close/超时 reject、
 * 服务端帧分发与坏帧容错、audio 分片（含奇数字节与大缓冲）、其余控制帧序列化、发送静默丢弃、
 * close 幂等。
 */

import assert from 'node:assert/strict';
import { openCasualCallSocket, deriveCallSocketUrl, AUDIO_CHUNK_BYTES } from '../web/casual-call-client.js';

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

/* ------------------------------------------------------------------ */
/* 假 WebSocket                                                        */
/* ------------------------------------------------------------------ */

const wsInstances = [];

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.closeCalls = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    wsInstances.push(this);
  }

  send(data) {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error('INVALID_STATE_ERR: socket 未打开');
    this.sent.push(data);
  }

  close() {
    this.closeCalls += 1;
    this.readyState = FakeWebSocket.CLOSED;
  }

  /* ---- 测试驱动口 ---- */

  open() {
    this.readyState = FakeWebSocket.OPEN;
    if (this.onopen) this.onopen({});
  }

  emit(frame) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(frame) });
  }

  emitRaw(data) {
    if (this.onmessage) this.onmessage({ data });
  }

  serverClose(detail = {}) {
    this.readyState = FakeWebSocket.CLOSED;
    if (this.onclose) this.onclose({ code: 1006, reason: '', wasClean: false, ...detail });
  }

  frames() {
    return this.sent.map((text) => JSON.parse(text));
  }
}

/** 发起连接并同时拿到「成功/失败」结果，避免未处理的 rejection。 */
function open(options) {
  const promise = openCasualCallSocket(options);
  const outcome = promise.then(
    (handle) => ({ ok: true, handle }),
    (err) => ({ ok: false, err }),
  );
  const ws = wsInstances[wsInstances.length - 1];
  return { promise, outcome, ws };
}

function freshWs() {
  wsInstances.length = 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const LOCATION = { protocol: 'http:', host: '192.168.1.24:24000' };

/* ------------------------------------------------------------------ */
/* 握手                                                                */
/* ------------------------------------------------------------------ */

await t('地址默认由注入的 location 推导同源 /ws/call', async () => {
  freshWs();
  const { ws } = open({ agentId: 'agent-1', WebSocketCtor: FakeWebSocket, location: LOCATION });
  assert.equal(ws.url, 'ws://192.168.1.24:24000/ws/call');

  freshWs();
  const secure = open({
    agentId: 'agent-1',
    WebSocketCtor: FakeWebSocket,
    location: { protocol: 'https:', host: 'hana.local' },
  });
  assert.equal(secure.ws.url, 'wss://hana.local/ws/call');
});

await t('显式 url 覆盖推导；location 缺 host 时以 no_location reject', async () => {
  freshWs();
  const { ws } = open({
    url: 'wss://upstream.example/ws/call',
    agentId: 'agent-1',
    WebSocketCtor: FakeWebSocket,
    location: LOCATION,
  });
  assert.equal(ws.url, 'wss://upstream.example/ws/call');

  assert.equal(deriveCallSocketUrl({ url: 'ws://x/ws/call' }), 'ws://x/ws/call');

  freshWs();
  const { outcome } = open({ agentId: 'agent-1', WebSocketCtor: FakeWebSocket, location: {} });
  const result = await outcome;
  assert.equal(result.ok, false);
  assert.equal(result.err.code, 'no_location');
});

await t('open 后立即发送 start 帧（16000/1/pcm_s16le，方言缺省不附加）', async () => {
  freshWs();
  const { ws } = open({ agentId: 'agent-7', WebSocketCtor: FakeWebSocket, location: LOCATION });
  assert.deepEqual(ws.sent, [], 'socket 未 open 前不发任何帧');

  ws.open();
  assert.deepEqual(ws.frames(), [
    { type: 'start', agentId: 'agent-7', sampleRate: 16000, channels: 1, format: 'pcm_s16le' },
  ]);
});

await t('start 帧仅在提供 language 时附加，sampleRate 可用参数覆盖', async () => {
  freshWs();
  const { ws } = open({
    agentId: 'agent-9',
    sampleRate: 24000,
    language: 'zh-CN',
    WebSocketCtor: FakeWebSocket,
    location: LOCATION,
  });
  ws.open();
  assert.deepEqual(ws.frames(), [
    { type: 'start', agentId: 'agent-9', sampleRate: 24000, channels: 1, format: 'pcm_s16le', language: 'zh-CN' },
  ]);
});

await t('缺 agentId 时以 invalid_agent reject，不建连', async () => {
  freshWs();
  const { outcome } = open({ WebSocketCtor: FakeWebSocket, location: LOCATION });
  const result = await outcome;
  assert.equal(result.ok, false);
  assert.equal(result.err.code, 'invalid_agent');
  assert.equal(wsInstances.length, 0);
});

await t('收到 started 才 resolve，并暴露 callId 与连接状态', async () => {
  freshWs();
  const { outcome, ws } = open({ agentId: 'agent-1', WebSocketCtor: FakeWebSocket, location: LOCATION });
  ws.open();
  ws.emit({ type: 'agent_state', state: 'listening' });

  let settled = false;
  outcome.then(() => {
    settled = true;
  });
  await Promise.resolve();
  assert.equal(settled, false, 'started 之前不能 resolve');

  ws.emit({ type: 'started', callId: 'call-42', sampleRate: 16000, asrProviderId: 'asr', ttsProviderId: 'tts' });
  const result = await outcome;
  assert.equal(result.ok, true);
  assert.equal(result.handle.callId, 'call-42');
  assert.equal(result.handle.isOpen, true);
});

await t('started 之前收到 error 帧：关闭 socket 并以 code/missing reject', async () => {
  freshWs();
  const { outcome, ws } = open({ agentId: 'agent-1', WebSocketCtor: FakeWebSocket, location: LOCATION });
  ws.open();
  ws.emit({
    type: 'error',
    code: 'capability_missing',
    message: '缺少流式语音能力',
    missing: ['streaming_asr', 'tts'],
  });

  const result = await outcome;
  assert.equal(result.ok, false);
  assert.ok(result.err instanceof Error);
  assert.equal(result.err.code, 'capability_missing');
  assert.deepEqual(result.err.missing, ['streaming_asr', 'tts']);
  assert.equal(ws.closeCalls, 1);
  assert.equal(ws.readyState, FakeWebSocket.CLOSED);
});

await t('started 之前连接关闭：以 closed_before_started reject', async () => {
  freshWs();
  const { outcome, ws } = open({ agentId: 'agent-1', WebSocketCtor: FakeWebSocket, location: LOCATION });
  ws.open();
  ws.serverClose({ code: 1006 });

  const result = await outcome;
  assert.equal(result.ok, false);
  assert.equal(result.err.code, 'closed_before_started');
});

await t('握手超时：关闭 socket 并以 handshake_timeout reject', async () => {
  freshWs();
  const { outcome, ws } = open({
    agentId: 'agent-1',
    WebSocketCtor: FakeWebSocket,
    location: LOCATION,
    handshakeTimeoutMs: 15,
  });
  ws.open();
  ws.readyState = FakeWebSocket.CONNECTING; // 服务端迟迟不回 started

  const result = await outcome;
  assert.equal(result.ok, false);
  assert.equal(result.err.code, 'handshake_timeout');
  assert.equal(ws.closeCalls, 1);
});

/* ------------------------------------------------------------------ */
/* 帧分发                                                              */
/* ------------------------------------------------------------------ */

await t('started 之外的帧全部交给 onFrame，started 本身不分发', async () => {
  freshWs();
  const frames = [];
  const { outcome, ws } = open({
    agentId: 'agent-1',
    WebSocketCtor: FakeWebSocket,
    location: LOCATION,
    onFrame: (frame) => frames.push(frame),
  });
  ws.open();
  ws.emit({ type: 'agent_state', state: 'thinking' });
  ws.emit({ type: 'started', callId: 'call-1' });
  await outcome;

  const after = [
    { type: 'asr_partial', text: '你好' },
    { type: 'asr_final', text: '你好呀' },
    { type: 'tts_start', utteranceId: 'u1', text: '你好呀', mimeType: 'audio/pcm', sampleRate: 24000 },
    { type: 'tts_audio', utteranceId: 'u1', data: 'AAAA' },
    { type: 'tts_text', utteranceId: 'u1', text: '你好' },
    { type: 'tts_end', utteranceId: 'u1', totalMs: 900 },
    { type: 'tts_truncated', utteranceId: 'u1', spokenText: '你', playedMs: 120 },
    { type: 'card_push', card: { cardId: 'c1', title: '卡片', blockJson: {} } },
    { type: 'call_ended', callId: 'call-1', callEntryId: 'e1', durationMs: 1000, persisted: true, reason: 'user' },
    { type: 'error', code: 'late_error', message: '收尾阶段' },
  ];
  for (const frame of after) ws.emit(frame);

  assert.deepEqual(
    frames.map((frame) => frame.type),
    ['agent_state', 'asr_partial', 'asr_final', 'tts_start', 'tts_audio', 'tts_text', 'tts_end', 'tts_truncated', 'card_push', 'call_ended', 'error'],
  );
  assert.equal(frames.filter((frame) => frame.type === 'started').length, 0);
});

await t('坏 JSON / 非对象帧 / onFrame 抛错都不打断连接', async () => {
  freshWs();
  const seen = [];
  let explode = true;
  const { outcome, ws } = open({
    agentId: 'agent-1',
    WebSocketCtor: FakeWebSocket,
    location: LOCATION,
    onFrame: (frame) => {
      if (explode) {
        explode = false;
        throw new Error('UI 回调炸了');
      }
      seen.push(frame.type);
    },
  });
  ws.open();
  ws.emit({ type: 'started', callId: 'call-1' });
  const { handle } = await outcome;

  ws.emitRaw('{ 这不是 JSON');
  ws.emitRaw('[1,2,3]');
  ws.emitRaw('null');
  ws.emitRaw(42);
  ws.emit({ type: 'agent_state', state: 'speaking' }); // 第一次进 onFrame，抛错
  ws.emit({ type: 'asr_final', text: '还在' });

  assert.equal(handle.isOpen, true);
  assert.deepEqual(seen, ['asr_final']);
  assert.equal(ws.closeCalls, 0);
});

/* ------------------------------------------------------------------ */
/* 控制句柄：音频分片                                                   */
/* ------------------------------------------------------------------ */

function audioBytes(frames) {
  const chunks = frames.map((frame) => {
    assert.equal(frame.type, 'audio');
    return Uint8Array.from(Buffer.from(frame.data, 'base64'));
  });
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return { chunks, joined };
}

async function connectedHandle(extra = {}) {
  freshWs();
  const opened = open({ agentId: 'agent-1', WebSocketCtor: FakeWebSocket, location: LOCATION, ...extra });
  opened.ws.open();
  opened.ws.emit({ type: 'started', callId: 'call-1' });
  const result = await opened.outcome;
  assert.equal(result.ok, true);
  // 握手用的 start 帧已经发过了，后续断言只看控制帧
  opened.ws.sent.length = 0;
  return { ...opened, handle: result.handle };
}

await t('sendAudioPcm16 按 3200 字节分片，Base64 往返无损', async () => {
  const { ws, handle } = await connectedHandle();
  const input = new Uint8Array(16000); // 500ms @ 16kHz PCM16
  for (let i = 0; i < input.length; i += 1) input[i] = i % 251;

  const sent = handle.sendAudioPcm16(input);
  const frames = ws.frames();

  assert.equal(sent, 5);
  assert.equal(frames.length, 5);
  const { chunks, joined } = audioBytes(frames);
  assert.equal(AUDIO_CHUNK_BYTES, 3200);
  for (const chunk of chunks) assert.ok(chunk.length <= 3200);
  assert.deepEqual([...joined], [...input]);
});

await t('奇数字节缓冲不丢尾字节（7001 → 3200/3200/601）', async () => {
  const { ws, handle } = await connectedHandle();
  const input = new Uint8Array(7001);
  for (let i = 0; i < input.length; i += 1) input[i] = (i * 7) % 256;

  handle.sendAudioPcm16(input);
  const { chunks, joined } = audioBytes(ws.frames());

  assert.deepEqual(chunks.map((chunk) => chunk.length), [3200, 3200, 601]);
  assert.deepEqual([...joined], [...input]);
});

await t('较大缓冲（96000 字节）分 30 片且每片不超上限', async () => {
  const { ws, handle } = await connectedHandle();
  const input = new Uint8Array(96000);

  assert.equal(handle.sendAudioPcm16(input), 30);
  const frames = ws.frames();
  assert.equal(frames.length, 30);
  for (const frame of frames) assert.ok(Buffer.from(frame.data, 'base64').length <= 3200);
});

await t('audioChunkBytes 可覆盖为 4800，奇数配置按偶数对齐', async () => {
  const big = await connectedHandle({ audioChunkBytes: 4800 });
  const input = new Uint8Array(9600);
  assert.equal(big.handle.sendAudioPcm16(input), 2);
  assert.deepEqual(audioBytes(big.ws.frames()).chunks.map((chunk) => chunk.length), [4800, 4800]);

  const odd = await connectedHandle({ audioChunkBytes: 4001 });
  odd.handle.sendAudioPcm16(new Uint8Array(8002));
  assert.deepEqual(audioBytes(odd.ws.frames()).chunks.map((chunk) => chunk.length), [4000, 4000, 2]);
});

await t('空缓冲不发帧，非字节输入安静忽略', async () => {
  const { ws, handle } = await connectedHandle();
  assert.equal(handle.sendAudioPcm16(new Uint8Array(0)), 0);
  assert.equal(handle.sendAudioPcm16(null), 0);
  assert.equal(handle.sendAudioPcm16('pcm'), 0);
  assert.equal(ws.sent.length, 0);
});

/* ------------------------------------------------------------------ */
/* 控制句柄：其余帧                                                     */
/* ------------------------------------------------------------------ */

await t('barge_in / playback_progress / view_state / mute / hangup 序列化', async () => {
  const { ws, handle } = await connectedHandle();

  assert.equal(handle.sendBargeIn('utt-1', 320.4), true);
  assert.equal(handle.sendBargeIn(undefined, undefined), true);
  assert.equal(handle.sendPlaybackProgress('utt-1', 1200, 4800), true);
  assert.equal(handle.sendPlaybackProgress('utt-1', 1200), true);
  assert.equal(handle.sendViewState({ cards: [{ cardId: 'c1', title: '卡' }], activeIndex: 0, expanded: false }), true);
  assert.equal(handle.sendMute(true), true);
  assert.equal(handle.sendMute(false), true);
  assert.equal(handle.hangup(), true);

  assert.deepEqual(ws.frames(), [
    { type: 'barge_in', utteranceId: 'utt-1', playedMs: 320 },
    { type: 'barge_in', playedMs: 0 },
    { type: 'playback_progress', utteranceId: 'utt-1', playedMs: 1200, totalMs: 4800 },
    { type: 'playback_progress', utteranceId: 'utt-1', playedMs: 1200 },
    { type: 'view_state', viewState: { cards: [{ cardId: 'c1', title: '卡' }], activeIndex: 0, expanded: false } },
    { type: 'mute', muted: true },
    { type: 'mute', muted: false },
    { type: 'hangup', reason: 'user' },
  ]);
});

await t('hangup 只接受 user/timeout，非法 reason 回退 user', async () => {
  const { ws, handle } = await connectedHandle();
  handle.hangup('timeout');
  handle.hangup('bye');
  handle.hangup(null);

  assert.deepEqual(ws.frames(), [
    { type: 'hangup', reason: 'timeout' },
    { type: 'hangup', reason: 'user' },
    { type: 'hangup', reason: 'user' },
  ]);
});

await t('view_state 的非法入参不发帧', async () => {
  const { ws, handle } = await connectedHandle();
  assert.equal(handle.sendViewState(null), false);
  assert.equal(handle.sendViewState('cards'), false);
  assert.equal(handle.sendViewState([1, 2]), false);
  assert.equal(ws.sent.length, 0);
});

await t('socket 未 OPEN 时所有发送安静丢弃，不抛错', async () => {
  const { ws, handle } = await connectedHandle();
  ws.readyState = FakeWebSocket.CLOSED;

  assert.equal(handle.sendAudioPcm16(new Uint8Array(3200)), 0);
  assert.equal(handle.sendBargeIn('utt-1', 10), false);
  assert.equal(handle.sendPlaybackProgress('utt-1', 10, 20), false);
  assert.equal(handle.sendViewState({ cards: [], activeIndex: 0, expanded: false }), false);
  assert.equal(handle.sendMute(true), false);
  assert.equal(handle.hangup('user'), false);
  assert.equal(ws.sent.length, 0);
});

/* ------------------------------------------------------------------ */
/* 关闭                                                                */
/* ------------------------------------------------------------------ */

await t('close 幂等：只关一次 socket，onClose 只回调一次', async () => {
  const closes = [];
  const { ws, handle } = await connectedHandle({ onClose: (info) => closes.push(info) });

  handle.close();
  handle.close();
  handle.close();

  assert.equal(ws.closeCalls, 1);
  assert.equal(closes.length, 1);
  assert.equal(closes[0].code, 'client_closed');
  assert.equal(closes[0].intentional, true);
  assert.equal(handle.isOpen, false);
  assert.equal(handle.sendMute(true), false);
});

await t('服务端主动关闭：onClose 收到 socket_closed 与关闭码', async () => {
  const closes = [];
  const { ws, handle } = await connectedHandle({ onClose: (info) => closes.push(info) });

  ws.serverClose({ code: 1011, reason: 'upstream down', wasClean: false });

  assert.equal(closes.length, 1);
  assert.equal(closes[0].code, 'socket_closed');
  assert.equal(closes[0].closeCode, 1011);
  assert.equal(closes[0].reason, 'upstream down');
  assert.equal(closes[0].intentional, false);
  assert.equal(handle.isOpen, false);
});

await t('握手失败不会触发 onClose（只有 reject）', async () => {
  freshWs();
  const closes = [];
  const { outcome, ws } = open({
    agentId: 'agent-1',
    WebSocketCtor: FakeWebSocket,
    location: LOCATION,
    onClose: (info) => closes.push(info),
  });
  ws.open();
  ws.emit({ type: 'error', code: 'unauthorized', message: '无权限' });
  const result = await outcome;

  assert.equal(result.ok, false);
  assert.equal(closes.length, 0);
});

if (bad > 0) {
  console.error(`\n${bad} 条测试失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
