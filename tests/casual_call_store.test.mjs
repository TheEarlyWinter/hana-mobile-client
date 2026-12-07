/* tests/casual_call_store.test.mjs — 通话状态机（web/casual-call-store.js）
 *
 * 这一层不碰 DOM、不碰真 socket、不碰真音频：能力探测、建连、音频引擎全是注入的假件。
 * 所以这里能断言「先后顺序」和「代次是否对得上」——正是真机上最难复现的两类 bug。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCallStore } from '../web/casual-call-store.js';

/* ------------------------------------------------------------------ */
/* 假件                                                                */
/* ------------------------------------------------------------------ */

/** 手动推进的时钟：通话时长、挂断宽限、30 分钟兜底都靠它。 */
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
    /** 推进到 target，按到期顺序逐个执行（执行中新建的计时器也参与排序）。 */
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

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeAudio(overrides = {}) {
  const calls = {
    startCapture: 0,
    dispose: 0,
    muted: [],
    bargeInMode: [],
    ttsStart: [],
    ttsAudio: [],
    ttsEnd: [],
    stopPlayback: 0,
  };
  const engine = {
    startCapture: async () => {
      calls.startCapture += 1;
    },
    setMuted(value) {
      calls.muted.push(value);
    },
    setBargeInMode(mode) {
      calls.bargeInMode.push(mode);
    },
    handleTtsStart(utteranceId) {
      calls.ttsStart.push(utteranceId);
    },
    handleTtsAudio(utteranceId, data) {
      calls.ttsAudio.push([utteranceId, data]);
    },
    handleTtsEnd(utteranceId) {
      calls.ttsEnd.push(utteranceId);
    },
    stopSpeechPlayback() {
      calls.stopPlayback += 1;
      return { utteranceId: 'u1', playedMs: 640 };
    },
    isSpeaking: () => true,
    dispose() {
      calls.dispose += 1;
    },
    ...overrides,
  };
  return { engine, calls };
}

function makeSocket() {
  const sent = [];
  const socket = {
    callId: 'call-abc',
    isOpen: true,
    sent,
    sendAudioPcm16(pcm) {
      sent.push(['audio', pcm.length]);
      return 1;
    },
    sendBargeIn(utteranceId, playedMs) {
      sent.push(['barge', utteranceId, playedMs]);
      return true;
    },
    sendPlaybackProgress(utteranceId, playedMs, totalMs) {
      sent.push(['progress', utteranceId, playedMs, totalMs]);
      return true;
    },
    sendViewState(viewState) {
      sent.push(['view', viewState]);
      return true;
    },
    sendMute(value) {
      sent.push(['mute', value]);
      return true;
    },
    hangup(reason) {
      sent.push(['hangup', reason]);
      return true;
    },
    close() {
      sent.push(['close']);
    },
  };
  return socket;
}

/**
 * 组装一个已注入全部假件的 store。
 * @param {object} [options]
 */
function makeHarness(options = {}) {
  const clock = options.clock ?? makeClock();
  const { engine, calls: audioCalls } = makeAudio(options.audioOverrides);
  const states = [];
  const ended = [];
  const notices = [];
  const order = [];
  const socket = makeSocket();

  /** @type {any} */
  let socketOptions = null;

  const capability = options.capability ?? {
    canStreamRecord: true,
    canSpeak: true,
    missing: [],
  };

  const client = {
    loadCallCapability: async (agentId) => {
      order.push(['capability', agentId]);
      if (options.capabilityImpl) return options.capabilityImpl(agentId);
      if (options.capabilityError) throw options.capabilityError;
      return capability;
    },
  };

  const store = createCallStore({
    client,
    openSocket: async (input) => {
      order.push(['openSocket', input.agentId, input.sampleRate]);
      socketOptions = input;
      if (options.openSocketError) throw options.openSocketError;
      return socket;
    },
    createAudio: (input) => {
      order.push(['createAudio']);
      socketOptions = socketOptions;
      harness.audioOptions = input;
      if (options.createAudioError) throw options.createAudioError;
      return engine;
    },
    nativeBridge: options.nativeBridge ?? null,
    storage: options.storage ?? null,
    isSecureContext: options.isSecureContext,
    onState: (snapshot) => states.push(snapshot),
    onCallEnded: (info) => ended.push(info),
    onNotice: (text, tone) => notices.push([text, tone]),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const harness = {
    store,
    clock,
    socket,
    states,
    ended,
    notices,
    order,
    audioCalls,
    audioOptions: null,
    /** 把一帧服务端消息喂给状态机（走真实 onFrame 路径）。 */
    frame(payload) {
      assert.ok(socketOptions, '尚未建连，没有 onFrame');
      socketOptions.onFrame(payload);
    },
    /** 模拟连接关闭。 */
    closeConnection(info = { code: 1006, reason: '' }) {
      assert.ok(socketOptions, '尚未建连，没有 onClose');
      socketOptions.onClose(info);
    },
    last: () => states[states.length - 1],
    /** 建连并推进到 active。 */
    async connect(agentId = 'agent-1') {
      const result = await store.startCall({ agentId, agentName: '小鲸鱼', avatarUrl: '/a.png' });
      assert.deepEqual(result, { ok: true });
      return result;
    },
  };

  return harness;
}

/* ------------------------------------------------------------------ */
/* 构造与入参                                                          */
/* ------------------------------------------------------------------ */

test('createCallStore 缺注入直接抛 TypeError', () => {
  assert.throws(() => createCallStore({}), /loadCallCapability/);
  assert.throws(() => createCallStore({ client: { loadCallCapability: async () => ({}) } }), /openSocket/);
  assert.throws(
    () => createCallStore({ client: { loadCallCapability: async () => ({}) }, openSocket: () => {} }),
    /createAudio/,
  );
});

test('初始快照是 idle，打断模式默认 auto', () => {
  const { store } = makeHarness();
  const state = store.getState();
  assert.equal(state.phase, 'idle');
  assert.equal(state.bargeInMode, 'auto');
  assert.equal(state.audioRoute, 'speaker');
  assert.deepEqual(state.captions, []);
  assert.deepEqual(state.cards, []);
  assert.equal(store.isActive(), false);
});

test('打断模式从 storage 读回，写坏的值退回 auto', () => {
  const manual = makeHarness({ storage: { getItem: () => 'manual' } });
  assert.equal(manual.store.getState().bargeInMode, 'manual');

  const broken = makeHarness({ storage: { getItem: () => 'wild' } });
  assert.equal(broken.store.getState().bargeInMode, 'auto');

  const throwing = makeHarness({
    storage: {
      getItem: () => {
        throw new Error('privacy mode');
      },
    },
  });
  assert.equal(throwing.store.getState().bargeInMode, 'auto');
});

/* ------------------------------------------------------------------ */
/* 拨号前置检查                                                        */
/* ------------------------------------------------------------------ */

test('明文 HTTP 直接拦下，给中文指引且不碰麦克风', async () => {
  const harness = makeHarness({ isSecureContext: false });
  const result = await harness.store.startCall({ agentId: 'agent-1' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'insecure_context');
  assert.match(harness.store.getState().error, /安全上下文/);
  assert.equal(harness.audioCalls.startCapture, 0);
  assert.equal(harness.order.length, 0, '不该发起任何网络请求');
  assert.equal(harness.store.getState().phase, 'idle');
});

test('能力缺口记录 missingCapabilities 并回到 idle', async () => {
  const harness = makeHarness({
    capability: { canStreamRecord: true, canSpeak: false, missing: ['tts'] },
  });
  const result = await harness.store.startCall({ agentId: 'agent-1' });

  assert.deepEqual(result, { ok: false, reason: 'missing_capability' });
  const state = harness.store.getState();
  assert.equal(state.phase, 'idle');
  assert.deepEqual(state.missingCapabilities, ['tts']);
  assert.equal(harness.audioCalls.startCapture, 0);
});

test('能力探测失败给错误文案，不进入 connecting', async () => {
  const harness = makeHarness({ capabilityError: new Error('network down') });
  const result = await harness.store.startCall({ agentId: 'agent-1' });

  assert.deepEqual(result, { ok: false, reason: 'capability_failed' });
  assert.match(harness.store.getState().error, /network down/);
  assert.equal(harness.store.getState().phase, 'idle');
});

test('原生麦克风被拒就不拨号', async () => {
  const calls = [];
  const harness = makeHarness({
    nativeBridge: {
      requestMicPermission: async () => {
        calls.push('requestMicPermission');
        return 'denied';
      },
      startVoiceCall: async () => calls.push('startVoiceCall'),
    },
  });

  const result = await harness.store.startCall({ agentId: 'agent-1' });
  assert.deepEqual(result, { ok: false, reason: 'mic_denied' });
  assert.deepEqual(calls, ['requestMicPermission']);
  assert.match(harness.store.getState().error, /麦克风权限/);
  assert.equal(harness.audioCalls.startCapture, 0);
});

/* ------------------------------------------------------------------ */
/* 拨号成功                                                            */
/* ------------------------------------------------------------------ */

test('拨号顺序：能力探测 → 音频 → 原生服务 → WebSocket', async () => {
  const nativeCalls = [];
  const harness = makeHarness({
    nativeBridge: {
      requestMicPermission: async () => 'granted',
      startVoiceCall: async (input) => {
        nativeCalls.push(input);
        return true;
      },
      stopVoiceCall: async () => true,
    },
  });

  const result = await harness.store.startCall({ agentId: 'agent-1', agentName: '小鲸鱼' });
  assert.deepEqual(result, { ok: true });

  const kinds = harness.order.map((entry) => entry[0]);
  assert.deepEqual(kinds, ['capability', 'createAudio', 'openSocket']);

  const state = harness.store.getState();
  assert.equal(state.phase, 'active');
  assert.equal(state.callId, 'call-abc');
  assert.equal(state.agentId, 'agent-1');
  assert.equal(state.agentName, '小鲸鱼');
  assert.equal(state.avatarUrl, '');
  assert.equal(harness.audioOptions.targetSampleRate, 16000);
  assert.deepEqual(nativeCalls, [{ agentName: '小鲸鱼', route: 'speaker' }]);
  assert.equal(harness.order[2][2], 16000);
  assert.equal(harness.socket.sent.filter(([kind]) => kind === 'close').length, 0);
});

test('拨号过程依次经过 checking 与 connecting 两次快照', async () => {
  const harness = makeHarness();
  await harness.store.startCall({ agentId: 'agent-1' });

  const phases = harness.states.map((state) => state.phase);
  assert.deepEqual(phases, ['checking', 'connecting', 'active']);
});

test('通话中重复拨号返回 busy，不会拨出第二通', async () => {
  const harness = makeHarness();
  await harness.connect();

  const before = harness.order.length;
  const result = await harness.store.startCall({ agentId: 'agent-2' });
  assert.deepEqual(result, { ok: false, reason: 'busy' });
  assert.equal(harness.order.length, before);
  assert.equal(harness.store.getState().agentId, 'agent-1');
});

test('缺 agentId 直接拒绝', async () => {
  const harness = makeHarness();
  const result = await harness.store.startCall({});
  assert.deepEqual(result, { ok: false, reason: 'no_agent' });
  assert.equal(harness.order.length, 0);
});

test('startCall 期间被 reset：迟到结果返回 stale，且不留下资源', async () => {
  let releaseCapability = null;
  const harness = makeHarness({
    capabilityImpl: () =>
      new Promise((resolve) => {
        releaseCapability = () => resolve({ canStreamRecord: true, canSpeak: true, missing: [] });
      }),
  });

  const pending = harness.store.startCall({ agentId: 'agent-1' });
  await flush();

  harness.store.reset();
  assert.equal(harness.store.getState().phase, 'idle');

  releaseCapability();
  const result = await pending;

  assert.deepEqual(result, { ok: false, reason: 'stale' });
  assert.equal(harness.audioCalls.startCapture, 0);
  assert.equal(harness.order.filter(([kind]) => kind === 'openSocket').length, 0);
  assert.equal(harness.store.getState().phase, 'idle');
});

test('连接失败时释放音频并给出错误', async () => {
  const harness = makeHarness({ openSocketError: new Error('handshake timeout') });
  const result = await harness.store.startCall({ agentId: 'agent-1' });

  assert.deepEqual(result, { ok: false, reason: 'connect_failed' });
  assert.match(harness.store.getState().error, /handshake timeout/);
  assert.equal(harness.audioCalls.dispose, 1);
  assert.equal(harness.store.getState().phase, 'idle');
});

/* ------------------------------------------------------------------ */
/* 上行音频与用户动作                                                  */
/* ------------------------------------------------------------------ */

test('只在上行阶段转发 PCM，静音后停发', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.audioOptions.onPcmChunk(new Uint8Array(3200));
  assert.deepEqual(harness.socket.sent.filter(([kind]) => kind === 'audio'), [['audio', 3200]]);

  harness.store.setMuted(true);
  harness.audioOptions.onPcmChunk(new Uint8Array(3200));
  assert.equal(harness.socket.sent.filter(([kind]) => kind === 'audio').length, 1);
  assert.deepEqual(harness.audioCalls.muted, [true]);
  assert.ok(harness.socket.sent.some(([kind, value]) => kind === 'mute' && value === true));

  harness.store.setMuted(false);
  harness.audioOptions.onPcmChunk(new Uint8Array(1600));
  assert.equal(harness.socket.sent.filter(([kind]) => kind === 'audio').length, 2);
});

test('setBargeInMode 持久化并同步给语音引擎', async () => {
  const written = [];
  const harness = makeHarness({ storage: { getItem: () => null, setItem: (k, v) => written.push([k, v]) } });
  await harness.connect();

  assert.equal(harness.store.setBargeInMode('manual'), true);
  assert.deepEqual(written, [['hana.casualCall.bargeInMode', 'manual']]);
  assert.deepEqual(harness.audioCalls.bargeInMode, ['auto', 'manual'], '建连先用当前模式初始化一次，切换再同步一次');
  assert.equal(harness.store.getState().bargeInMode, 'manual');

  assert.equal(harness.store.setBargeInMode('manual'), false, '重复设置不应写盘');
  assert.equal(written.length, 1);
});

test('手动打断：停播 + 发 barge_in + 标注被打断', async () => {
  const harness = makeHarness();
  await harness.connect();
  harness.frame({ type: 'tts_start', utteranceId: 'u1', text: '今天天气不错，适合出去走走。' });
  harness.frame({ type: 'agent_state', state: 'speaking' });

  assert.equal(harness.store.triggerManualBargeIn(), true);

  assert.equal(harness.audioCalls.stopPlayback, 1);
  assert.ok(harness.socket.sent.some(([kind, id, ms]) => kind === 'barge' && id === 'u1' && ms === 640));
  const caption = harness.store.getState().captions.find((entry) => entry.id === 'tts:u1');
  assert.equal(caption.interrupted, true);
  assert.equal(caption.live, false);
  assert.equal(harness.store.getState().agentState, 'listening');
});

test('自动打断：停播同时把状态切回 listening 并标字幕被打断', async () => {
  const harness = makeHarness();
  await harness.connect();
  harness.frame({ type: 'tts_start', utteranceId: 'u1', text: '这句话会被打断' });
  harness.frame({ type: 'agent_state', state: 'speaking' });

  // 音频引擎自己检测到插话，回调上来
  harness.audioOptions.onBargeIn({ utteranceId: 'u1', playedMs: 300 });

  const state = harness.store.getState();
  assert.equal(state.agentState, 'listening', '打断后必须回到「在听你说话」');
  const caption = state.captions.find((entry) => entry.id === 'tts:u1');
  assert.equal(caption.interrupted, true);
  assert.equal(caption.live, false);
  assert.ok(harness.socket.sent.some(([kind]) => kind === 'barge'), '仍要给服务端发 barge_in');
});

test('拨号失败只报一次错，不重复 flash', async () => {
  const harness = makeHarness({ openSocketError: new Error('handshake timeout') });
  await harness.store.startCall({ agentId: 'agent-1' });

  assert.equal(harness.notices.length, 1, `错误只能报一次，实际 ${harness.notices.length} 次：${JSON.stringify(harness.notices)}`);
  assert.match(harness.notices[0][0], /handshake timeout/);
});

test('不在说话时手动打断是空操作', async () => {
  const harness = makeHarness({ audioOverrides: { isSpeaking: () => false } });
  await harness.connect();
  harness.frame({ type: 'agent_state', state: 'listening' });

  assert.equal(harness.store.triggerManualBargeIn(), false);
  assert.equal(harness.audioCalls.stopPlayback, 0);
});

test('切换听筒路由转给原生桥', async () => {
  const routes = [];
  const harness = makeHarness({
    nativeBridge: {
      setVoiceCallRoute: async (route) => {
        routes.push(route);
        return true;
      },
    },
  });
  await harness.connect();

  assert.equal(harness.store.setAudioRoute('earpiece'), true);
  await flush();
  assert.deepEqual(routes, ['earpiece']);
  assert.equal(harness.store.getState().audioRoute, 'earpiece');
  assert.equal(harness.store.setAudioRoute('earpiece'), false);
});

/* ------------------------------------------------------------------ */
/* 帧处理                                                              */
/* ------------------------------------------------------------------ */

test('ASR：partial 累积成一条 live 字幕，final 定稿', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.frame({ type: 'asr_partial', text: '我' });
  harness.frame({ type: 'asr_partial', text: '我想问' });
  let captions = harness.store.getState().captions;
  assert.equal(captions.length, 1);
  assert.deepEqual(
    { role: captions[0].role, text: captions[0].text, live: captions[0].live, unstable: captions[0].unstable },
    { role: 'user', text: '我想问', live: true, unstable: true },
  );

  harness.frame({ type: 'asr_final', text: '我想问一下明天的安排。' });
  captions = harness.store.getState().captions;
  assert.equal(captions.length, 1);
  assert.equal(captions[0].text, '我想问一下明天的安排。');
  assert.equal(captions[0].live, false);
  assert.equal(captions[0].unstable, undefined);

  // 下一句重新开一条
  harness.frame({ type: 'asr_final', text: '还有别的吗？' });
  assert.equal(harness.store.getState().captions.length, 2);
});

test('TTS：tts_start/tts_text/tts_audio/tts_end 串起一条助手字幕', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.frame({ type: 'tts_start', utteranceId: 'u7', text: '', mimeType: 'audio/pcm', sampleRate: 24000 });
  harness.frame({ type: 'tts_text', utteranceId: 'u7', text: '好，' });
  harness.frame({ type: 'tts_text', utteranceId: 'u7', text: '好，我看看。' });
  harness.frame({ type: 'tts_audio', utteranceId: 'u7', data: 'AAA=' });
  harness.frame({ type: 'tts_end', utteranceId: 'u7', totalMs: 900 });

  const caption = harness.store.getState().captions.find((entry) => entry.id === 'tts:u7');
  assert.equal(caption.role, 'assistant');
  assert.equal(caption.text, '好，我看看。');
  assert.equal(caption.live, false);
  assert.deepEqual(harness.audioCalls.ttsStart, ['u7']);
  assert.deepEqual(harness.audioCalls.ttsAudio, [['u7', 'AAA=']]);
  assert.deepEqual(harness.audioCalls.ttsEnd, ['u7']);
});

test('tts_truncated 截断字幕并标被打断', async () => {
  const harness = makeHarness();
  await harness.connect();
  harness.frame({ type: 'tts_start', utteranceId: 'u9', text: '这是一段很长的话，说到一半就被打断了。' });

  harness.frame({ type: 'tts_truncated', utteranceId: 'u9', spokenText: '这是一段很长的话' });

  const caption = harness.store.getState().captions.find((entry) => entry.id === 'tts:u9');
  assert.equal(caption.text, '这是一段很长的话');
  assert.equal(caption.interrupted, true);
  assert.equal(caption.live, false);
  assert.equal(harness.audioCalls.stopPlayback, 1);
});

test('card_push 去重追加、切换 activeIndex 并回推 view_state', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.frame({ type: 'card_push', card: { cardId: 'c1', title: '天气', blockJson: { type: 'text' } } });
  harness.frame({ type: 'card_push', card: { cardId: 'c2', title: '日程', blockJson: { type: 'list' } } });
  // 同一张卡重推：只更新标题，不新增
  harness.frame({ type: 'card_push', card: { cardId: 'c1', title: '天气（更新）' } });

  const state = harness.store.getState();
  assert.equal(state.cards.length, 2);
  assert.equal(state.cards[0].title, '天气（更新）');
  assert.deepEqual(state.cards[0].block, { type: 'text' });
  assert.equal(state.activeCardIndex, 1);

  const views = harness.socket.sent.filter(([kind]) => kind === 'view').map(([, value]) => value);
  // 重推同一张卡只刷新本地字段，不重发 view_state（避免浮层跟着抖）
  assert.equal(views.length, 2);
  assert.deepEqual(views[0], { cards: [{ cardId: 'c1', title: '天气' }], activeIndex: 0, expanded: false });
  assert.deepEqual(views[1], {
    cards: [
      { cardId: 'c1', title: '天气' },
      { cardId: 'c2', title: '日程' },
    ],
    activeIndex: 1,
    expanded: false,
  });
});

test('缺 cardId 的卡片被丢弃', async () => {
  const harness = makeHarness();
  await harness.connect();
  harness.frame({ type: 'card_push', card: { title: '无 id' } });
  harness.frame({ type: 'card_push', card: null });
  assert.deepEqual(harness.store.getState().cards, []);
});

test('setCardNavigation 钳位并回推 view_state', async () => {
  const harness = makeHarness();
  await harness.connect();
  harness.frame({ type: 'card_push', card: { cardId: 'c1', title: 'A' } });
  harness.frame({ type: 'card_push', card: { cardId: 'c2', title: 'B' } });

  assert.equal(harness.store.setCardNavigation({ activeIndex: 0 }), true);
  assert.equal(harness.store.getState().activeCardIndex, 0);
  assert.equal(harness.store.setCardNavigation({ activeIndex: 99 }), true, '超上限钳到最后一张');
  assert.equal(harness.store.getState().activeCardIndex, 1);
  assert.equal(harness.store.setCardNavigation({ activeIndex: -5 }), true, '负数钳到第一张');
  assert.equal(harness.store.getState().activeCardIndex, 0);
  assert.equal(harness.store.setCardNavigation({ expanded: true }), true);
  assert.equal(harness.store.getState().cardExpanded, true);
  assert.equal(harness.store.setCardNavigation({ expanded: true }), false, '无变化不重发');

  const lastView = harness.socket.sent.filter(([kind]) => kind === 'view').pop()[1];
  assert.deepEqual(lastView, { cards: [{ cardId: 'c1', title: 'A' }, { cardId: 'c2', title: 'B' }], activeIndex: 0, expanded: true });
});

test('markCardSaved 标记不重复、未知 cardId 空操作', async () => {
  const harness = makeHarness();
  await harness.connect();
  harness.frame({ type: 'card_push', card: { cardId: 'c1', title: 'A' } });

  assert.equal(harness.store.markCardSaved('c1'), true);
  assert.equal(harness.store.getState().cards[0].savedToChat, true);
  assert.equal(harness.store.markCardSaved('c1'), false);
  assert.equal(harness.store.markCardSaved('nope'), false);
});

test('未知帧与脏帧不影响运行中的通话', async () => {
  const harness = makeHarness();
  await harness.connect();
  const before = harness.store.getState();

  harness.frame({ type: 'brand_new_server_frame', payload: 1 });
  harness.frame(null);
  harness.frame({});
  harness.frame({ type: 'agent_state', state: 'exploding' });

  const after = harness.store.getState();
  assert.equal(after.phase, 'active');
  assert.equal(after.agentState, before.agentState);
});

test('agent_state 只在三种合法状态间切换', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.frame({ type: 'agent_state', state: 'thinking' });
  assert.equal(harness.store.getState().agentState, 'thinking');
  harness.frame({ type: 'agent_state', state: 'speaking' });
  assert.equal(harness.store.getState().agentState, 'speaking');
});

/* ------------------------------------------------------------------ */
/* 收尾                                                                */
/* ------------------------------------------------------------------ */

test('call_ended 释放全部资源并回调一次', async () => {
  const harness = makeHarness({
    nativeBridge: {
      requestMicPermission: async () => 'granted',
      startVoiceCall: async () => true,
      stopVoiceCall: async () => true,
    },
  });
  await harness.connect();
  harness.frame({ type: 'asr_final', text: '你好' });

  harness.frame({ type: 'call_ended', callId: 'call-abc', callEntryId: 'entry-1', durationMs: 12000, reason: 'user' });

  const state = harness.store.getState();
  assert.equal(state.phase, 'idle');
  assert.deepEqual(state.captions, []);
  assert.equal(harness.audioCalls.dispose, 1);
  assert.ok(harness.socket.sent.some(([kind]) => kind === 'close'));
  assert.deepEqual(harness.ended, [{ agentId: 'agent-1', callId: 'call-abc', reason: 'user' }]);
});

test('服务端超时挂断给一条提醒', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.frame({ type: 'call_ended', callId: 'call-abc', durationMs: 1800000, reason: 'timeout' });

  assert.equal(harness.notices.length, 1);
  assert.match(harness.notices[0][0], /时长上限/);
  assert.equal(harness.notices[0][1], 'warn');
  assert.equal(harness.store.getState().phase, 'idle');
});

test('error 帧保留错误文案与缺口后收尾', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.frame({ type: 'error', code: 'upstream_missing_capability', message: '语音合成未配置', missing: ['tts', 'unknown_gap'] });

  const state = harness.store.getState();
  assert.equal(state.phase, 'idle');
  assert.equal(state.error, '语音合成未配置');
  assert.deepEqual(state.missingCapabilities, ['tts']);
  assert.equal(harness.ended.length, 1);
});

test('连接意外断开：错误文案保留并收尾', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.closeConnection({ code: 1006, reason: 'abnormal' });

  const state = harness.store.getState();
  assert.equal(state.phase, 'idle');
  assert.match(state.error, /断开/);
  assert.deepEqual(harness.ended, [{ agentId: 'agent-1', callId: 'call-abc', reason: 'disconnected' }]);
});

test('挂断：先发 hangup，等 call_ended 立即收尾', async () => {
  const harness = makeHarness();
  await harness.connect();

  const pending = harness.store.hangup();
  assert.equal(harness.store.getState().phase, 'ending');
  assert.ok(harness.socket.sent.some(([kind, reason]) => kind === 'hangup' && reason === 'user'));

  harness.frame({ type: 'call_ended', callId: 'call-abc', durationMs: 3000, reason: 'user' });
  await pending;

  assert.equal(harness.store.getState().phase, 'idle');
  assert.deepEqual(harness.ended.map((entry) => entry.reason), ['user']);
});

test('挂断：等不到 call_ended 时 1.5 秒兜底收尾', async () => {
  const harness = makeHarness();
  await harness.connect();

  const pending = harness.store.hangup();
  assert.equal(harness.store.getState().phase, 'ending');

  await harness.clock.advance(1499);
  assert.equal(harness.store.getState().phase, 'ending', '宽限期内应保持 ending');

  await harness.clock.advance(1);
  await pending;

  assert.equal(harness.store.getState().phase, 'idle');
  assert.equal(harness.ended.length, 1);
  assert.equal(harness.audioCalls.dispose, 1);
});

test('挂断后再挂断是空操作', async () => {
  const harness = makeHarness();
  await harness.connect();
  harness.frame({ type: 'call_ended', callId: 'call-abc', durationMs: 1000, reason: 'user' });

  assert.equal(await harness.store.hangup(), false);
});

test('通话时长按秒推进，30 分钟自动挂断', async () => {
  const harness = makeHarness();
  await harness.connect();

  await harness.clock.advance(3000);
  assert.equal(harness.store.getState().durationMs, 3000);

  await harness.clock.advance(30 * 60 * 1000 - 3000);
  await flush();

  assert.equal(harness.store.getState().phase, 'ending');
  assert.ok(harness.socket.sent.some(([kind, reason]) => kind === 'hangup' && reason === 'timeout'));
  assert.ok(harness.notices.some(([text]) => /时长上限/.test(text)));
});

test('reset 中途取消挂断等待，不留下悬挂 Promise', async () => {
  const harness = makeHarness();
  await harness.connect();

  const pending = harness.store.hangup();
  harness.store.reset();

  await pending;
  assert.equal(harness.store.getState().phase, 'idle');
  assert.equal(harness.clock.pending(), 0);
});

test('dispose 幂等且之后不再发快照', async () => {
  const harness = makeHarness();
  await harness.connect();
  const stateCount = harness.states.length;

  harness.store.dispose();
  harness.store.dispose();

  assert.equal(harness.audioCalls.dispose, 1);
  assert.equal(harness.states.length, stateCount);
  assert.ok(harness.socket.sent.some(([kind]) => kind === 'close'), 'dispose 要关连接');
  assert.equal(harness.clock.pending(), 0, '不留定时器');
});

test('reset 把 agent 与错误一并清空', async () => {
  const harness = makeHarness();
  await harness.store.startCall({ agentId: 'agent-1' });
  harness.frame({ type: 'error', code: 'boom', message: '炸了' });
  assert.equal(harness.store.getState().error, '炸了');

  harness.store.reset();
  const state = harness.store.getState();
  assert.equal(state.agentId, null);
  assert.equal(state.error, null);
  assert.equal(state.phase, 'idle');
});

/* ------------------------------------------------------------------ */
/* 结束路径不能被本端同步 close 回调污染（对方挂断误报红横幅的回归）    */
/* ------------------------------------------------------------------ */

/**
 * 真实 client 的 close() 是同步回调 onClose（`casual-call-client.js` 的 notifyClose 就在
 * close 体内），所以 teardown() 关连接的那一刻回调会重入 store。这里把它按真实顺序模拟。
 */
function simulateSyncClose(harness) {
  harness.socket.close = () => {
    harness.closeConnection({ code: 'client_closed', reason: '', wasClean: true, intentional: true });
  };
}

test('对方挂断：本端 close 的同步回调不得把正常结束误报成断线', async () => {
  const harness = makeHarness();
  await harness.connect();
  simulateSyncClose(harness);

  harness.frame({ type: 'call_ended', callId: 'c1', callEntryId: 'e1', durationMs: 12000, persisted: true, reason: 'agent' });

  const state = harness.last();
  assert.equal(state.phase, 'idle');
  assert.equal(state.error, null, '正常结束不能留下错误');
  assert.deepEqual(harness.notices, [['对方已挂断', 'info']], '只报一句中性提示');
  assert.equal(harness.ended.length, 1, 'onCallEnded 必须只触发一次');
  assert.equal(harness.ended[0].reason, 'agent');
});

test('超限挂断：同样不被同步 close 污染，只报超时', async () => {
  const harness = makeHarness();
  await harness.connect();
  simulateSyncClose(harness);

  harness.frame({ type: 'call_ended', callId: 'c2', durationMs: 1800000, persisted: true, reason: 'timeout' });

  assert.equal(harness.last().phase, 'idle');
  assert.equal(harness.last().error, null);
  assert.deepEqual(harness.notices, [['本次通话已达时长上限，已自动挂断', 'warn']]);
  assert.equal(harness.ended.length, 1);
  assert.equal(harness.ended[0].reason, 'timeout');
});

test('真断线：非本端关闭仍要报“通话连接已断开”并收尾', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.closeConnection({ code: 'socket_closed', intentional: false, closeCode: 1005 });

  assert.equal(harness.last().phase, 'idle');
  assert.equal(harness.last().error, '通话连接已断开');
  assert.deepEqual(harness.notices, [['通话连接已断开', 'warn']]);
  assert.equal(harness.ended.length, 1);
  assert.equal(harness.ended[0].reason, 'disconnected');
});

test('card_push 记得住 savedToChat：chat_note 自动视为已发到聊天', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.frame({
    type: 'card_push',
    card: {
      cardId: 'note:n1',
      title: '便签',
      blockJson: { type: 'chat_note', cardId: 'note:n1', title: '便签', text: '你好' },
      savedToChat: true,
    },
  });
  const cards = harness.last().cards;
  assert.equal(cards.length, 1);
  assert.equal(cards[0].savedToChat, true);

  // 服务端没带 savedToChat，但类型是 chat_note：同样该记成已发
  const h2 = makeHarness();
  await h2.connect();
  h2.frame({
    type: 'card_push',
    card: { cardId: 'note:n2', title: '便签', blockJson: { type: 'chat_note', text: '哦' } },
  });
  assert.equal(h2.last().cards[0].savedToChat, true);
});

test('card_push 同 cardId 重推：只合并内容，不抢用户当前看的那一页', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.frame({ type: 'card_push', card: { cardId: 'c1', title: '第一张', blockJson: { code: '<b>1</b>' } } });
  harness.frame({ type: 'card_push', card: { cardId: 'c2', title: '第二张', blockJson: { code: '<b>2</b>' } } });
  assert.equal(harness.last().activeCardIndex, 1, '追加新卡会切过去');

  // 用户手动翻回第一张
  harness.store.setCardNavigation({ activeIndex: 0 });
  assert.equal(harness.last().activeCardIndex, 0);

  // 宿主重推第一张（内容变了）
  harness.frame({ type: 'card_push', card: { cardId: 'c1', title: '第一张改', blockJson: { code: '<b>1b</b>' } } });

  assert.equal(harness.last().cards.length, 2, '不该多出一张');
  assert.equal(harness.last().cards[0].title, '第一张改', '内容要更新');
  assert.equal(harness.last().activeCardIndex, 0, '不该把用户拽到别的卡');
});

test('card_update 不可变合并 block 与 title，状态变化补发带 summary 的 view_state', async () => {
  const harness = makeHarness();
  await harness.connect();

  harness.frame({
    type: 'card_push',
    card: {
      cardId: 'task:t1',
      title: '后台任务',
      blockJson: { type: 'task_card', taskId: 't1', title: '后台任务', status: 'running', summary: '跑着' },
    },
  });
  const firstView = harness.socket.sent.filter((s) => s[0] === 'view').pop();
  assert.equal(firstView[1].cards[0].summary, 'task:running', '首次推送就要带 summary');

  harness.socket.sent.length = 0;
  harness.frame({
    type: 'card_update',
    cardId: 'task:t1',
    statePatch: { status: 'completed', resultText: '做完了', title: '后台任务（已完成）' },
  });

  const card = harness.last().cards[0];
  assert.equal(card.block.status, 'completed');
  assert.equal(card.block.resultText, '做完了');
  assert.equal(card.block.summary, '跑着', '没在 patch 里的字段不能被抹掉');
  assert.equal(card.title, '后台任务（已完成）');

  const view = harness.socket.sent.filter((s) => s[0] === 'view').pop();
  assert.ok(view, '状态变了要补发 view_state');
  assert.equal(view[1].cards[0].summary, 'task:completed');
});

test('card_update 状态没变就不重复广播 view_state', async () => {
  const harness = makeHarness();
  await harness.connect();
  harness.frame({
    type: 'card_push',
    card: { cardId: 'task:t1', title: 'T', blockJson: { type: 'task_card', taskId: 't1', status: 'running' } },
  });
  harness.socket.sent.length = 0;

  harness.frame({ type: 'card_update', cardId: 'task:t1', statePatch: { resultText: '中间态' } });

  assert.equal(harness.socket.sent.filter((s) => s[0] === 'view').length, 0, 'status 没变不广播');
  assert.equal(harness.last().cards[0].block.resultText, '中间态');
});

test('setApprovalSummaries 只进 view_state，不污染 cards', async () => {
  const harness = makeHarness();
  await harness.connect();

  const changed = harness.store.setApprovalSummaries([
    { cardId: 'approval:abc', title: '要写文件', summary: 'approval:pending' },
  ]);
  assert.equal(changed, true);

  const view = harness.socket.sent.filter((s) => s[0] === 'view').pop();
  assert.ok(view[1].cards.some((c) => c.cardId === 'approval:abc' && c.summary === 'approval:pending'));
  assert.equal(harness.last().cards.length, 0, '审批不写进卡片叠');

  // 同样的内容不重复广播
  harness.socket.sent.length = 0;
  assert.equal(
    harness.store.setApprovalSummaries([{ cardId: 'approval:abc', title: '要写文件', summary: 'approval:pending' }]),
    false,
  );
  assert.equal(harness.socket.sent.filter((s) => s[0] === 'view').length, 0);

  // 清空后 view_state 里也不再有它
  harness.store.setApprovalSummaries([]);
  const cleared = harness.socket.sent.filter((s) => s[0] === 'view').pop();
  assert.ok(!cleared[1].cards.some((c) => c.cardId === 'approval:abc'));
});
