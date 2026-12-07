/* 每通电话只取消、清理自己的资源（P0-03 收口）
 *
 * 上一轮修的是「晚到的拨号结果不会再把界面切回通话中」——那靠 isDialStale 的检查。
 * 但还有三件事没收口：
 *
 *   1. 挂断只让后续检查失效，在途的 WS 握手照样跑完，建出一条没人认领的活连接；
 *   2. 旧拨号晚到时调 teardown()，拆的是模块级的 audio/socket——而它们可能已经是
 *      新一通的；
 *   3. 同理，旧拨号会再停一次原生保活服务，把新一通的通话从后台掐掉。
 *
 * 这里的三个用例各钉一条：取消要真的到握手层；资源要跟着创建它的那一通走；
 * 保活只在该由它停的时候才停。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCallStore } from '../web/casual-call-store.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAudio() {
  const calls = { startCapture: 0, dispose: 0, bargeInMode: [] };
  return {
    calls,
    engine: {
      async startCapture() { calls.startCapture += 1; },
      dispose() { calls.dispose += 1; },
      setMuted() {},
      setBargeInMode(mode) { calls.bargeInMode.push(mode); },
      stopSpeechPlayback() { return { utteranceId: '', playedMs: 0 }; },
      isSpeaking: () => false,
      handleTtsStart() {},
      handleTtsAudio() {},
      handleTtsEnd() {},
    },
  };
}

function makeSocket(callId) {
  const calls = { close: 0, hangup: [] };
  return {
    callId,
    calls,
    close() { calls.close += 1; },
    hangup(reason) { calls.hangup.push(reason); },
    sendAudioPcm16() { return 1; },
    sendBargeIn() { return true; },
    sendPlaybackProgress() { return true; },
    sendViewState() { return true; },
    sendMute() { return true; },
  };
}

const quietClock = {
  now: () => 1_000_000,
  setTimer: () => 1,
  clearTimer: () => {},
};

test('挂断时把取消信号交给握手层，握手自己就该停', { timeout: 5000 }, async () => {
  const socketGate = deferred();
  let seenSignal = null;

  const store = createCallStore({
    client: { loadCallCapability: async () => ({ canStreamRecord: true, canSpeak: true, missing: [] }) },
    openSocket: (options) => {
      seenSignal = options && options.signal ? options.signal : null;
      return socketGate.promise;
    },
    createAudio: () => makeAudio().engine,
    nativeBridge: null,
    storage: null,
    isSecureContext: true,
    onState: () => {},
    onCallEnded: () => {},
    onNotice: () => {},
    now: quietClock.now,
    setTimer: quietClock.setTimer,
    clearTimer: quietClock.clearTimer,
  });

  const starting = store.startCall({ agentId: 'agent-a', agentName: 'A' });
  await flush();
  await flush();

  assert.ok(seenSignal, 'openSocket 应收到取消信号');
  assert.equal(seenSignal.aborted, false, '拨号途中不该已经取消');

  await store.hangup('user');
  assert.equal(seenSignal.aborted, true, '挂断必须立刻中止在途握手，而不是等它建好再关');

  socketGate.resolve(makeSocket('call-a'));
  const result = await starting;
  assert.deepEqual(result, { ok: false, reason: 'stale' });
});

test('旧拨号晚到的清理不碰新一通的音频与连接', { timeout: 5000 }, async () => {
  const gates = [deferred(), deferred()];
  const sockets = [makeSocket('call-a'), makeSocket('call-b')];
  const audios = [makeAudio(), makeAudio()];
  let openIndex = 0;
  let audioIndex = 0;

  const store = createCallStore({
    client: { loadCallCapability: async () => ({ canStreamRecord: true, canSpeak: true, missing: [] }) },
    openSocket: () => {
      const gate = gates[openIndex];
      openIndex += 1;
      return gate.promise;
    },
    createAudio: () => {
      const entry = audios[audioIndex];
      audioIndex += 1;
      return entry.engine;
    },
    nativeBridge: null,
    storage: null,
    isSecureContext: true,
    onState: () => {},
    onCallEnded: () => {},
    onNotice: () => {},
    now: quietClock.now,
    setTimer: quietClock.setTimer,
    clearTimer: quietClock.clearTimer,
  });

  // 第一通：停在握手
  const startingA = store.startCall({ agentId: 'agent-a', agentName: 'A' });
  await flush();
  await flush();
  assert.equal(store.getState().phase, 'connecting');

  // 挂断 A，立刻拨 B
  await store.hangup('user');
  const startingB = store.startCall({ agentId: 'agent-b', agentName: 'B' });
  await flush();
  await flush();

  // B 的握手先完成
  gates[1].resolve(sockets[1]);
  await flush();
  await flush();
  assert.equal(store.getState().phase, 'active', 'B 应接通');

  // A 的握手现在才回来（现实里是 abort 之后仍可能带着一个句柄）
  gates[0].resolve(sockets[0]);
  const resultA = await startingA;
  assert.deepEqual(resultA, { ok: false, reason: 'stale' });

  // A 自己那条连接要关掉，但不能动 B 的
  assert.equal(sockets[0].calls.close, 1, 'A 晚到的连接必须自己关掉，不能泄漏');
  assert.equal(sockets[1].calls.close, 0, 'B 的连接不能被 A 的清理碰到');
  assert.equal(audios[1].calls.dispose, 0, 'B 的音频不能被 A 的清理碰到');
  assert.equal(store.getState().phase, 'active', 'B 仍在通话中');

  await startingB;
});

test('旧拨号晚到不再停一次原生保活，新一通的通话不会被掐掉', { timeout: 5000 }, async () => {
  const gates = [deferred(), deferred()];
  const calls = { start: 0, stop: 0 };
  let openIndex = 0;

  const store = createCallStore({
    client: { loadCallCapability: async () => ({ canStreamRecord: true, canSpeak: true, missing: [] }) },
    openSocket: () => {
      const gate = gates[openIndex];
      openIndex += 1;
      return gate.promise;
    },
    createAudio: () => makeAudio().engine,
    nativeBridge: {
      startVoiceCall: async () => { calls.start += 1; },
      stopVoiceCall: async () => { calls.stop += 1; },
      requestMicPermission: async () => 'granted',
    },
    storage: null,
    isSecureContext: true,
    onState: () => {},
    onCallEnded: () => {},
    onNotice: () => {},
    now: quietClock.now,
    setTimer: quietClock.setTimer,
    clearTimer: quietClock.clearTimer,
  });

  const startingA = store.startCall({ agentId: 'agent-a', agentName: 'A' });
  await flush();
  await flush();

  await store.hangup('user');
  const stopAfterHangup = calls.stop;

  const startingB = store.startCall({ agentId: 'agent-b', agentName: 'B' });
  await flush();
  await flush();
  const startAfterB = calls.start;
  assert.ok(startAfterB >= 2, 'B 也应起一次保活');

  // A 的握手晚到
  gates[0].resolve(makeSocket('call-a'));
  await startingA;
  await flush();

  assert.equal(calls.stop, stopAfterHangup, 'A 晚到不该再停一次保活（会把 B 掐掉）');

  gates[1].resolve(makeSocket('call-b'));
  await startingB;
  await flush();
  assert.equal(store.getState().phase, 'active');
});

/* ------------------------- 另两条「离开通话」的入口 ------------------------- */

/** 共用：开一通卡在握手层的电话，返回句柄与观察点。 */
async function dialAndHold(entryName) {
  const socketGate = deferred();
  const seen = { signal: null, stateCalls: 0 };

  const store = createCallStore({
    client: { loadCallCapability: async () => ({ canStreamRecord: true, canSpeak: true, missing: [] }) },
    openSocket: (options) => {
      seen.signal = options && options.signal ? options.signal : null;
      return socketGate.promise;
    },
    createAudio: () => makeAudio().engine,
    nativeBridge: null,
    storage: null,
    isSecureContext: true,
    onState: () => { seen.stateCalls += 1; },
    onCallEnded: () => {},
    onNotice: () => {},
    now: quietClock.now,
    setTimer: quietClock.setTimer,
    clearTimer: quietClock.clearTimer,
  });

  const starting = store.startCall({ agentId: 'agent-a', agentName: 'A' });
  await flush();
  await flush();
  assert.ok(seen.signal, `${entryName}：拨号应该已经到了握手层`);
  assert.equal(store.getState().phase, 'connecting', `${entryName}：应该正卡在握手`);
  return { store, socketGate, starting, seen };
}

test('reset（换 Agent / 登出）也要立刻取消在途拨号', { timeout: 5000 }, async () => {
  const { store, socketGate, starting, seen } = await dialAndHold('reset');

  store.reset();

  // 不等握手落定：调用返回那一刻信号就该是 aborted
  assert.equal(seen.signal.aborted, true, 'reset 必须中止在途握手，而不是等它建好再当过期关掉');
  assert.equal(store.getState().phase, 'idle');

  // 握手晚到也不该把状态拉回通话中
  socketGate.resolve(makeSocket('call-a'));
  const result = await starting;
  assert.deepEqual(result, { ok: false, reason: 'stale' });
  assert.equal(store.getState().phase, 'idle', 'reset 之后不能又被晚到的握手拉回 active');
});

test('dispose（页面销毁）同样立刻取消，且不再发快照', { timeout: 5000 }, async () => {
  const { store, socketGate, starting, seen } = await dialAndHold('dispose');

  const before = seen.stateCalls;

  store.dispose();

  assert.equal(seen.signal.aborted, true, 'dispose 必须中止在途握手');
  assert.equal(seen.stateCalls, before, 'dispose 不该再往 UI 发快照');

  socketGate.resolve(makeSocket('call-a'));
  await starting;
  assert.equal(store.getState().phase, 'idle');
});
