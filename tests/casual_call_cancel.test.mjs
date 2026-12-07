/* 拨号期挂断必须真正取消（P0-03）
 *
 * 复现的是这样一条真实链路：用户点了挂断，界面也显示挂断了，但还在路上的建连结果
 * 回来之后把状态覆写回 active——电话反而接通了，而且挂断自己的收尾因为 phase 已经
 * 不是 ending 而放弃执行。
 *
 * 这里把所有异步件都换成手动推进的假件，逐段验证「取消之后，后续每一段检查都要认账」：
 * 能力探测、麦克风权限、开麦、原生保活、建 WS 五段各有一个 await，任何一段醒来都必须
 * 发现这次拨号已经作废。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCallStore } from '../web/casual-call-store.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** 手动推进的时钟：挂断宽限、通话计时都靠它。 */
function makeClock(start = 1_000_000) {
  let time = start;
  let seq = 0;
  /** @type {Map<number, { fn: () => void, at: number }>} */
  const timers = new Map();

  return {
    now: () => time,
    setTimer(fn, ms) {
      seq += 1;
      timers.set(seq, { fn, at: time + ms });
      return seq;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    async advance(ms) {
      const target = time + ms;
      for (;;) {
        let nextId = null;
        let nextTimer = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (!nextTimer || timer.at < nextTimer.at) {
            nextId = id;
            nextTimer = timer;
          }
        }
        if (nextId === null || !nextTimer) break;
        timers.delete(nextId);
        time = Math.max(time, nextTimer.at);
        nextTimer.fn();
        await flush();
      }
      time = target;
    },
    pending: () => timers.size,
  };
}

/** 可控的 Promise：测试自己决定什么时候 resolve。 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAudio({ captureGate = null } = {}) {
  const calls = { startCapture: 0, dispose: 0, stopPlayback: 0, bargeInMode: [], muted: [] };
  const engine = {
    async startCapture() {
      calls.startCapture += 1;
      if (captureGate) await captureGate.promise;
    },
    dispose() {
      calls.dispose += 1;
    },
    setMuted(value) {
      calls.muted.push(value);
    },
    setBargeInMode(mode) {
      calls.bargeInMode.push(mode);
    },
    stopSpeechPlayback() {
      calls.stopPlayback += 1;
      return { utteranceId: '', playedMs: 0 };
    },
    isSpeaking: () => false,
    handleTtsStart() {},
    handleTtsAudio() {},
    handleTtsEnd() {},
  };
  return { engine, calls };
}

function makeSocket({ callId = 'call-1' } = {}) {
  const calls = { close: 0, hangup: [], audio: 0, bargeIn: 0, progress: 0, viewState: 0, mute: [] };
  return {
    callId,
    calls,
    close() {
      calls.close += 1;
    },
    hangup(reason) {
      calls.hangup.push(reason);
    },
    sendAudioPcm16() {
      calls.audio += 1;
      return 1;
    },
    sendBargeIn() {
      calls.bargeIn += 1;
      return true;
    },
    sendPlaybackProgress() {
      calls.progress += 1;
      return true;
    },
    sendViewState() {
      calls.viewState += 1;
      return true;
    },
    sendMute(value) {
      calls.mute.push(value);
      return true;
    },
  };
}

function makeStore(overrides = {}) {
  const clock = overrides.clock || makeClock();
  const audio = overrides.audio || makeAudio();
  const events = { states: [], ended: [], notices: [] };
  const store = createCallStore({
    client: {
      loadCallCapability:
        overrides.loadCallCapability || (async () => ({ canStreamRecord: true, canSpeak: true, missing: [] })),
    },
    openSocket: overrides.openSocket || (async () => makeSocket()),
    createAudio: overrides.createAudio || (() => audio.engine),
    nativeBridge: overrides.nativeBridge || null,
    storage: null,
    isSecureContext: true,
    onState: (snapshot) => events.states.push(snapshot),
    onCallEnded: (payload) => events.ended.push(payload),
    onNotice: (text, tone) => events.notices.push({ text, tone }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return { store, clock, audio, events };
}

test('能力检查期间挂断：晚到的探测结果不能把通话接通', { timeout: 5000 }, async () => {
  const gate = deferred();
  const audio = makeAudio();
  let createdAudio = 0;
  const { store, events } = makeStore({
    loadCallCapability: () => gate.promise,
    createAudio: () => {
      createdAudio += 1;
      return audio.engine;
    },
  });

  const starting = store.startCall({ agentId: 'agent-a', agentName: 'A' });
  await flush();
  assert.equal(store.getState().phase, 'checking', '应停在能力检查阶段');

  // 用户在这一刻点了挂断
  const hung = await store.hangup('user');
  assert.equal(hung, true, '拨号中的挂断应被受理');
  assert.equal(store.getState().phase, 'idle', '挂断后必须立刻回到 idle，不能停在 ending 等 1.5 秒');

  // 探测结果现在才回来
  gate.resolve({ canStreamRecord: true, canSpeak: true, missing: [] });
  const result = await starting;

  assert.deepEqual(result, { ok: false, reason: 'stale' }, '过期的拨号必须报 stale');
  assert.equal(createdAudio, 0, '取消之后不能再申请麦克风');
  assert.equal(store.getState().phase, 'idle', 'phase 不能被覆写回 active');
  assert.equal(events.ended.length, 1, '取消要走一次正常的结束回调，让装配层去对账');
});

test('握手未完成时挂断：拿到的 socket 必须被关掉，不能留下一条活连接', { timeout: 5000 }, async () => {
  const socketGate = deferred();
  const socket = makeSocket();
  const audio = makeAudio();
  const { store } = makeStore({
    createAudio: () => audio.engine,
    openSocket: () => socketGate.promise,
  });

  const starting = store.startCall({ agentId: 'agent-a', agentName: 'A' });
  await flush();
  await flush();
  assert.equal(store.getState().phase, 'connecting', '应进入建连阶段');

  await store.hangup('user');
  assert.equal(store.getState().phase, 'idle');

  // 握手结果现在才回来
  socketGate.resolve(socket);
  const result = await starting;

  assert.deepEqual(result, { ok: false, reason: 'stale' });
  assert.equal(socket.calls.close, 1, '取消后拿到的 socket 必须被关闭，否则服务端会多一条活隧道');
  assert.equal(store.getState().phase, 'idle');
});

test('已接通后挂断：仍能靠 call_ended 提前收尾（不白等 1.5 秒）', { timeout: 5000 }, async () => {
  const clock = makeClock();
  const socket = makeSocket();
  const audio = makeAudio();
  let frameSink = null;
  const { store } = makeStore({
    clock,
    audio,
    createAudio: () => audio.engine,
    openSocket: async ({ onFrame }) => {
      frameSink = onFrame;
      return socket;
    },
  });

  const started = await store.startCall({ agentId: 'agent-a', agentName: 'A' });
  assert.deepEqual(started, { ok: true });
  assert.equal(store.getState().phase, 'active');

  const hung = store.hangup('user');
  await flush();
  assert.equal(store.getState().phase, 'ending');
  assert.deepEqual(socket.calls.hangup, ['user'], '应先通知服务端');

  // 服务端回 call_ended：这一帧必须能被处理，不能被代次检查拦掉
  assert.ok(frameSink, '应拿到帧回调');
  frameSink({ type: 'call_ended', reason: 'user' });
  await hung;

  assert.equal(store.getState().phase, 'idle', 'call_ended 应让挂断立即完成');
  assert.equal(clock.pending(), 0, '不能留下没清掉的挂断宽限计时器');
});

test('挂断后立刻重拨：旧拨号醒来不得拆掉新通话', { timeout: 5000 }, async () => {
  const firstGate = deferred();
  const firstSocket = makeSocket({ callId: 'call-1' });
  const secondSocket = makeSocket({ callId: 'call-2' });
  const audio = makeAudio();
  let openCount = 0;
  const { store } = makeStore({
    audio,
    createAudio: () => audio.engine,
    openSocket: async () => {
      openCount += 1;
      if (openCount === 1) return firstGate.promise;
      return secondSocket;
    },
  });

  // 第一通：卡在握手里
  const first = store.startCall({ agentId: 'agent-a', agentName: 'A' });
  await flush();
  await flush();
  await store.hangup('user');
  assert.equal(store.getState().phase, 'idle');

  // 立刻拨第二通并接通
  const second = await store.startCall({ agentId: 'agent-b', agentName: 'B' });
  assert.deepEqual(second, { ok: true });
  assert.equal(store.getState().phase, 'active');
  assert.equal(store.getState().agentId, 'agent-b');

  // 第一通的握手现在才回来
  firstGate.resolve(firstSocket);
  const firstResult = await first;
  assert.deepEqual(firstResult, { ok: false, reason: 'stale' });

  assert.equal(store.getState().phase, 'active', '旧拨号的收尾不能把新通话拆掉');
  assert.equal(store.getState().agentId, 'agent-b');
  assert.equal(secondSocket.calls.close, 0, '新通话的连接不能被旧取消顺手关掉');
});

test('取消是幂等的：ending / idle 阶段再点挂断不重复收尾', { timeout: 5000 }, async () => {
  const socket = makeSocket();
  const audio = makeAudio();
  const { store, clock } = makeStore({
    clock: makeClock(),
    audio,
    createAudio: () => audio.engine,
    openSocket: async () => socket,
  });

  await store.startCall({ agentId: 'agent-a', agentName: 'A' });
  const first = store.hangup('user');
  await flush();
  assert.equal(await store.hangup('user'), false, 'ending 阶段不该再受理一次挂断');
  await clock.advance(1500);
  await first;
  assert.equal(await store.hangup('user'), false, 'idle 阶段不该再受理挂断');
  assert.equal(socket.calls.hangup.length, 1, '只应通知服务端一次');
  assert.equal(audio.calls.dispose, 1, '资源只释放一次');
});

test('拨号中挂断会释放已经建好的麦克风', { timeout: 5000 }, async () => {
  const captureGate = deferred();
  const audio = makeAudio({ captureGate });
  const { store } = makeStore({
    audio,
    createAudio: () => audio.engine,
  });

  const starting = store.startCall({ agentId: 'agent-a', agentName: 'A' });
  await flush();
  await flush();
  await flush();
  assert.equal(audio.calls.startCapture, 1, '应已经进入开麦阶段');

  await store.hangup('user');
  assert.equal(audio.calls.dispose, 1, '拨号中挂断必须释放麦克风，不能等它自然结束');

  captureGate.resolve();
  const result = await starting;
  assert.deepEqual(result, { ok: false, reason: 'stale' });
  assert.equal(store.getState().phase, 'idle');
});
