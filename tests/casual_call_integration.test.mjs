/* tests/casual_call_integration.test.mjs — 通话装配层（web/features/casual.js）
 *
 * 这一层把五块东西接起来：顶栏按钮 → 懒加载 → 状态机 → 界面 → 原生桥。
 * 音频引擎与 WebSocket 用假件（真实实现在各自单测里已覆盖），状态机与界面用真件，
 * 所以这里能端到端验证「点一下会发生什么」，而不需要麦克风与网络。
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';

import { createHarness } from './support/app_harness.mjs';
import { createCasualFeature } from '../web/features/casual.js';
import * as callStoreModule from '../web/casual-call-store.js';
import * as callViewModule from '../web/casual-call-view.js';
import * as iconsModule from '../web/ui-icons.js';
import { renderCard } from '../web/card.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** 每个用例用完都收拾干净：轮询与通话计时器是真实计时器，不收会拖着进程不退出。 */
const cleanups = [];
after(() => {
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {
      // 清理失败不能影响其他用例的结论
    }
  }
});

/**
 * 装好一个完整的闲聊特性：真状态机、真界面、假音频、假 WebSocket、假原生桥。
 * @param {object} [options]
 */
function makeHarness(options = {}) {
  const h = createHarness({ debug: false });
  const flashed = [];
  const flashLevels = [];
  const apiCalls = [];
  const nativeCalls = { hangup: [], focusLost: [] };
  const audioCalls = { start: 0, dispose: 0, mute: [] };
  const socketSent = [];
  /** @type {any} */
  let socketInput = null;
  let socketHandle = null;

  const agent = options.agent ?? { id: 'agent-1', name: '小鲸鱼' };

  const api = async (path, init) => {
    apiCalls.push({ path, method: (init && init.method) || 'GET' });
    if (path.startsWith('/api/casual/call-capability')) {
      return options.capability ?? { canStreamRecord: true, canSpeak: true, missing: [] };
    }
    if (path.includes('/style')) return { stylePackId: 'warm', appearance: {} };
    if (path.includes('/call-cards/') && path.endsWith('/save')) {
      return { ok: true, entryId: 'e-saved', cardId: 'c1', entries: [] };
    }
    if (path.includes('/messages')) return { entries: [], hasMore: false };
    if (path.includes('/summary')) return { unread: 0 };
    return {};
  };

  const fakeAudioModule = {
    createCallAudioEngine: (input) => {
      audioCalls.lastInput = input;
      return {
        startCapture: async () => { audioCalls.start += 1; },
        setMuted: (value) => audioCalls.mute.push(value),
        setBargeInMode: () => {},
        handleTtsStart: () => {},
        handleTtsAudio: () => {},
        handleTtsEnd: () => {},
        stopSpeechPlayback: () => ({ utteranceId: 'u1', playedMs: 100 }),
        isSpeaking: () => false,
        dispose: () => { audioCalls.dispose += 1; },
      };
    },
  };

  const fakeSocketModule = {
    openCasualCallSocket: async (input) => {
      socketInput = input;
      socketHandle = {
        callId: 'call-1',
        isOpen: true,
        sendAudioPcm16: () => 1,
        sendBargeIn: () => true,
        sendPlaybackProgress: () => true,
        sendViewState: (view) => { socketSent.push(['view', view]); return true; },
        sendMute: (value) => { socketSent.push(['mute', value]); return true; },
        hangup: (reason) => { socketSent.push(['hangup', reason]); return true; },
        close: () => { socketSent.push(['close']); },
      };
      return socketHandle;
    },
  };

  const nativeBridge = options.nativeBridge === undefined ? {
    available: true,
    requestMicPermission: async () => 'granted',
    startVoiceCall: async () => true,
    stopVoiceCall: async () => true,
    setVoiceCallRoute: async () => true,
    onVoiceCallHangup: (handler) => {
      nativeCalls.hangup.push(handler);
      return () => { nativeCalls.hangup = nativeCalls.hangup.filter((fn) => fn !== handler); };
    },
    onVoiceCallAudioFocusLost: (handler) => {
      nativeCalls.focusLost.push(handler);
      return () => { nativeCalls.focusLost = nativeCalls.focusLost.filter((fn) => fn !== handler); };
    },
  } : options.nativeBridge;

  const state = { currentAgent: agent, agentName: agent ? agent.name : '' };
  let ensureSocketCalls = 0;

  // 卡片宿主桥：真 renderCard 会向它注册/注销 iframe，用来验证 dispose 真的被调了
  const bridgeCalls = { register: 0, unregister: 0 };
  const cardBridge = options.cardBridge ?? {
    register() { bridgeCalls.register += 1; return { id: bridgeCalls.register }; },
    unregister() { bridgeCalls.unregister += 1; },
  };

  const feature = createCasualFeature({
    state,
    getElement: (id) => h.doc.getElementById(id),
    api,
    flash: (text, opts) => {
      flashed.push(text);
      flashLevels.push(opts && opts.level ? opts.level : 'error');
    },
    avatarUrl: () => '/avatar.png',
    cardBridge,
    nativeBridge,
    ensureSocket: () => { ensureSocketCalls += 1; },
    document: h.doc,
    // 有 card_push 的用例可以注入自定义渲染器；真 renderCard 由单独的契约用例覆盖
    renderCardImpl: options.renderCardImpl ?? (options.realRenderCard ? renderCard : undefined),
    loadCall: async () => ({
      audio: fakeAudioModule,
      socket: fakeSocketModule,
      store: callStoreModule,
      view: callViewModule,
      icons: iconsModule,
    }),
  });

  feature.mount();
  cleanups.push(() => feature.reset());

  return {
    h,
    feature,
    state,
    flashed,
    flashLevels,
    apiCalls,
    nativeCalls,
    audioCalls,
    socketSent,
    bridgeCalls,
    get ensureSocketCalls() { return ensureSocketCalls; },
    get socketInput() { return socketInput; },
    /** 通话中的服务端帧喂给状态机。 */
    frame(payload) {
      assert.ok(socketInput, '尚未建连');
      socketInput.onFrame(payload);
    },
    /** 模拟系统返回键（app.js 的那条链）。 */
    pressBack() {
      return feature.backCallLayer() || feature.back();
    },
    /** 打开闲聊面板并点顶栏电话按钮。 */
    async startCall() {
      feature.open();
      await flush();
      const btn = h.doc.querySelector('#casualCallBtn') || h.doc.querySelector('.casual-header-call');
      assert.ok(btn, '顶栏应存在通话按钮');
      btn.click();
      // 懒加载 + 能力探测 + 建连都是微任务链，多等几轮
      for (let i = 0; i < 8; i += 1) await flush();
    },
    get call() { return feature.getCall?.(); },
    /** 取出通话模块实例（只有 ensureCall 跑过才有）。 */
    peek: () => feature.getCallForTest?.(),
  };
}

/* ------------------------------------------------------------------ */
/* 顶栏入口                                                            */
/* ------------------------------------------------------------------ */

test('闲聊面板顶栏有通话按钮，样式接口禁用时隐藏', async () => {
  const h = makeHarness();
  h.feature.open();
  await flush();

  const btn = h.h.doc.querySelector('.casual-header-call');
  assert.ok(btn, '按钮应存在');
  assert.equal(btn.hidden, false);
  assert.equal(btn.getAttribute('aria-label'), '打语音电话');

  h.feature.close();
});

test('样式包 showCallButton=false 时不显示通话入口', async () => {
  const h = createHarness({ debug: false });
  const feature = createCasualFeature({
    state: { currentAgent: { id: 'agent-1', name: '小鲸鱼' } },
    getElement: (id) => h.doc.getElementById(id),
    api: async (path) => {
      if (path.includes('/style')) return { stylePackId: 'warm', showCallButton: false };
      if (path.includes('/messages')) return { entries: [], hasMore: false };
      if (path.includes('/summary')) return { unread: 0 };
      return {};
    },
    flash: () => {},
    avatarUrl: () => '',
    document: h.doc,
  });

  feature.mount();
  feature.open();
  await flush();
  await flush();

  assert.equal(h.doc.querySelector('.casual-header-call').hidden, true);
  feature.close();
  feature.reset();
});

test('点按钮走完整链路：能力探测 → 麦克风 → 音频 → 原生保活 → WebSocket', async () => {
  const h = makeHarness();
  await h.startCall();

  assert.deepEqual(
    h.apiCalls.filter((call) => call.path.includes('call-capability')).map((call) => call.path),
    ['/api/casual/call-capability?agentId=agent-1'],
  );
  assert.equal(h.audioCalls.start, 1);
  assert.ok(h.socketInput, '应已建连');
  assert.equal(h.socketInput.agentId, 'agent-1');
  assert.equal(h.socketInput.sampleRate, 16000);
  assert.equal(h.h.doc.querySelector('.casual-call-overlay').hidden, false);
  assert.equal(h.h.doc.querySelector('.casual-call-topname').textContent, '小鲸鱼');
});

test('能力缺口：弹窗列出缺什么，不建连', async () => {
  const h = makeHarness({ capability: { canStreamRecord: true, canSpeak: false, missing: ['tts'] } });
  await h.startCall();

  assert.equal(h.socketInput, null, '能力不全不该建连');
  assert.equal(h.feature.getCallForTest().view.isCapabilityOpen(), true);
  const items = h.h.doc.querySelectorAll('.casual-call-dialog-item');
  assert.equal(items.length, 1);
  assert.match(items[0].textContent, /语音合成/);
});

/* ------------------------------------------------------------------ */
/* 返回键分层                                                          */
/* ------------------------------------------------------------------ */

test('返回键：全屏通话层只收起为胶囊，绝不挂断', async () => {
  const h = makeHarness();
  await h.startCall();

  assert.equal(h.pressBack(), true);
  await flush();

  assert.equal(h.h.doc.querySelector('.casual-call-overlay').hidden, true, '全屏层收起');
  assert.equal(h.h.doc.querySelector('.casual-call-pill').hidden, false, '胶囊出现');
  assert.equal(h.socketSent.filter(([kind]) => kind === 'hangup').length, 0, '不许挂断');
});

test('返回键：卡片展开时先收起卡片，通话层保持', async () => {
  const h = makeHarness();
  await h.startCall();
  h.frame({ type: 'card_push', card: { cardId: 'c1', title: '天气' } });

  const ctx = h.feature.getCallForTest();
  ctx.store.setCardNavigation({ expanded: true });
  assert.equal(ctx.store.getState().cardExpanded, true);

  assert.equal(h.pressBack(), true);
  assert.equal(ctx.store.getState().cardExpanded, false);
  assert.equal(h.h.doc.querySelector('.casual-call-overlay').hidden, false, '仍停在通话层');
});

test('返回键：能力弹窗先关弹窗', async () => {
  const h = makeHarness({ capability: { canStreamRecord: true, canSpeak: false, missing: ['tts'] } });
  await h.startCall();
  const ctx = h.feature.getCallForTest();
  assert.equal(ctx.view.isCapabilityOpen(), true);

  assert.equal(h.pressBack(), true);
  assert.equal(ctx.view.isCapabilityOpen(), false);
});

test('返回键：通话在胶囊里时，关闲聊面板不挂断', async () => {
  const h = makeHarness();
  await h.startCall();
  h.pressBack(); // 收起为胶囊

  // 打开闲聊面板再返回：回落到「关面板」，通话继续
  h.feature.open();
  await flush();
  assert.equal(h.pressBack(), true);

  const ctx = h.feature.getCallForTest();
  assert.equal(ctx.store.getState().phase, 'active', '通话必须还在');
  assert.equal(h.h.doc.querySelector('.casual-call-pill').hidden, false, '胶囊仍在');
});

/* ------------------------------------------------------------------ */
/* 卡片与保存                                                          */
/* ------------------------------------------------------------------ */

test('card_push 渲染卡片，保存按钮走保存接口并回写「已保存」', async () => {
  const h = makeHarness();
  await h.startCall();

  h.frame({ type: 'card_push', card: { cardId: 'c1', title: '天气', blockJson: { code: '<div>晴</div>' } } });
  await flush();

  const stage = h.h.doc.querySelector('.casual-call-cards');
  assert.equal(stage.hidden, false);

  const saveBtn = h.h.doc.querySelector('.casual-call-card-save');
  assert.equal(saveBtn.textContent, '保存到聊天');
  saveBtn.click();
  for (let i = 0; i < 6; i += 1) await flush();

  const saveCall = h.apiCalls.find((call) => call.path.includes('/call-cards/c1/save'));
  assert.ok(saveCall, '应请求保存接口');
  assert.equal(saveCall.method, 'POST');
  assert.equal(h.feature.getCallForTest().store.getState().cards[0].savedToChat, true);
  assert.equal(h.h.doc.querySelector('.casual-call-card-save').textContent, '已保存');
});

test('卡片渲染器返回 { node, iframe, dispose }：挂的是 node，通话结束统一释放', async () => {
  const mounted = [];
  const disposals = [];
  const h = makeHarness({
    renderCardImpl: (code) => {
      const node = h.h.doc.createElement('div');
      node.className = 'fake-card-node';
      node.textContent = code;
      mounted.push(node);
      return { node, iframe: null, dispose: () => disposals.push(code) };
    },
  });

  await h.startCall();
  h.frame({ type: 'card_push', card: { cardId: 'c1', title: 'A', blockJson: { code: 'one' } } });
  await flush();

  const holder = h.h.doc.querySelector('.casual-call-card');
  assert.equal(holder.firstChild, mounted[0], '挂进去的必须是 renderCard 返回的 node，不能是 {node, iframe, dispose} 对象');
  assert.equal(typeof holder.firstChild.tagName, 'string');
  assert.equal(disposals.length, 0, '通话中不能提前释放');

  h.frame({ type: 'card_push', card: { cardId: 'c2', title: 'B', blockJson: { code: 'two' } } });
  await flush();
  h.frame({ type: 'call_ended', callId: 'call-1', durationMs: 1000, reason: 'user' });
  await flush();

  assert.deepEqual(disposals, ['one', 'two'], '通话结束两张卡都要 dispose（hostBridge 注册与卡片定时器都要收）');
});

test('真 renderCard：返回结构与 node 类型符合装配层假设', () => {
  // card.js 用的是全局 document，假 DOM 环境里得指过去
  const previousDocument = globalThis.document;
  const doc = createHarness({ debug: false }).doc;
  globalThis.document = doc;
  const calls = { register: 0, unregister: 0 };
  try {
    const rendered = renderCard('<div>hi</div>', {
      title: '真卡',
      hostBridge: {
        register() { calls.register += 1; return { id: 1 }; },
        unregister() { calls.unregister += 1; },
      },
    });

    assert.equal(typeof rendered.node, 'object');
    assert.equal(rendered.node.tagName, 'DIV', 'return.node 才是能挂的 DOM 节点');
    assert.equal(calls.register, 1);

    rendered.dispose();
    assert.equal(calls.unregister, 1, 'dispose 必须解绑宿主桥注册');
  } finally {
    globalThis.document = previousDocument;
  }
});

/* ------------------------------------------------------------------ */
/* 原生桥下行事件                                                      */
/* ------------------------------------------------------------------ */

test('通知栏挂断：直接结束通话并释放麦克风', async () => {
  const h = makeHarness();
  await h.startCall();

  assert.equal(h.nativeCalls.hangup.length, 1, '应已订阅挂断');
  h.nativeCalls.hangup[0]();
  await flush();
  // 壳侧的挂断只是发信：真正收尾等宿主的 call_ended（宽限期 1.5s）
  h.frame({ type: 'call_ended', callId: 'call-1', durationMs: 1000, reason: 'user' });
  await flush();

  assert.equal(h.feature.getCallForTest().store.getState().phase, 'idle');
  assert.equal(h.audioCalls.dispose, 1);
});

test('永久音频焦点丢失：自动挂断并提示', async () => {
  const h = makeHarness();
  await h.startCall();

  h.nativeCalls.focusLost[0]({ permanent: true });
  await flush();
  h.frame({ type: 'call_ended', callId: 'call-1', durationMs: 1000, reason: 'user' });
  await flush();

  assert.equal(h.feature.getCallForTest().store.getState().phase, 'idle');
  assert.ok(h.flashed.some((text) => /系统通话已接管音频/.test(text)));
});

test('临时音频焦点丢失：自动静音，不挂断', async () => {
  const h = makeHarness();
  await h.startCall();

  h.nativeCalls.focusLost[0]({ permanent: false });
  await flush();

  const ctx = h.feature.getCallForTest();
  assert.equal(ctx.store.getState().muted, true);
  assert.equal(ctx.store.getState().phase, 'active');
  assert.ok(h.flashed.some((text) => /已自动静音/.test(text)));
});

test('对方挂断：一句 info 级提示，没有红色报错', async () => {
  const h = makeHarness();
  await h.startCall();

  h.frame({ type: 'call_ended', callId: 'call-1', callEntryId: 'e1', durationMs: 9000, persisted: true, reason: 'agent' });
  await flush();

  assert.ok(h.flashed.includes('对方已挂断'), `应提示对方已挂断，实际：${JSON.stringify(h.flashed)}`);
  assert.equal(
    h.flashLevels[h.flashed.indexOf('对方已挂断')],
    'info',
    '正常挂断不能弹红色报错条',
  );
  assert.equal(
    h.flashed.some((text) => /通话连接已断开/.test(text)),
    false,
    '不能把对方挂断误报成断线',
  );
});

test('通话收在胶囊里时点顶栏按钮回到全屏，不重复拨号', async () => {
  const h = makeHarness();
  await h.startCall();
  const ctx = h.feature.getCallForTest();

  ctx.store.setCollapsed(true);
  await flush();
  assert.equal(h.h.doc.querySelector('.casual-call-pill').hidden, false, '先收成胶囊');

  h.feature.open();
  await flush();
  h.h.doc.querySelector('.casual-header-call').click();
  await flush();

  assert.equal(ctx.store.getState().collapsed, false);
  assert.equal(h.h.doc.querySelector('.casual-call-overlay').hidden, false, '应回到全屏通话层');
  assert.equal(h.audioCalls.start, 1, '不能又拨一通');
});

test('原生桥握手晚于拨号：就绪后听筒按钮自动出现，拨号不受阻', async () => {
  let settleReady = null;
  const ready = new Promise((resolve) => { settleReady = resolve; });
  const h = makeHarness({
    nativeBridge: {
      available: false,
      whenReady: () => ready,
      requestMicPermission: async () => 'unknown',
      startVoiceCall: async () => false,
      stopVoiceCall: async () => false,
      setVoiceCallRoute: async () => false,
    },
  });

  await h.startCall();
  assert.ok(h.socketInput, '桥还没就绪也要能拨号（保活只是加分项）');
  const routeBtn = () => h.h.doc.querySelectorAll('.casual-call-auxbtn')[3];
  assert.equal(routeBtn().hidden, true, '未就绪先隐藏听筒');

  settleReady(true);
  await flush();
  await flush();
  assert.equal(routeBtn().hidden, false, '就绪后自动出现，不用重拨');
});

/* ------------------------------------------------------------------ */
/* 生命周期清理                                                        */
/* ------------------------------------------------------------------ */
test('换 Agent：通话先挂断，麦克风与原生服务都释放', async () => {
  const h = makeHarness();
  await h.startCall();
  assert.equal(h.audioCalls.dispose, 0);

  h.state.currentAgent = { id: 'agent-2', name: '另一个' };
  h.feature.setAgent();
  for (let i = 0; i < 4; i += 1) await flush();

  assert.equal(h.audioCalls.dispose, 1, '音频引擎必须释放');
  assert.equal(h.feature.getCallForTest(), null, '通话上下文应已拆掉');
  assert.equal(h.h.doc.querySelector('.casual-call-overlay'), null, '通话层 DOM 应已摘掉');
});

test('登出：通话拆干净，再次打开不会复用旧上下文', async () => {
  const h = makeHarness();
  await h.startCall();

  h.feature.reset();
  for (let i = 0; i < 4; i += 1) await flush();

  assert.equal(h.feature.getCallForTest(), null);
  assert.equal(h.audioCalls.dispose, 1);
  assert.equal(h.h.doc.querySelector('.casual-call-pill'), null, '胶囊节点应已摘掉');
});

test('没有原生桥（网页版）：不显示听筒按钮，拨号照常', async () => {
  const h = makeHarness({ nativeBridge: null });
  await h.startCall();

  assert.ok(h.socketInput, '无壳也要能拨号');
  const routeBtn = h.h.doc.querySelectorAll('.casual-call-auxbtn')[3];
  assert.equal(routeBtn.hidden, true);
});

test('短时间连点两次，只拨出去一次', async () => {
  const h = makeHarness();
  h.feature.open();
  await flush();
  const btn = h.h.doc.querySelector('.casual-header-call');

  btn.click();
  btn.click();
  for (let i = 0; i < 10; i += 1) await flush();

  assert.equal(h.audioCalls.start, 1);
  assert.equal(h.apiCalls.filter((call) => call.path.includes('call-capability')).length, 1);
});

test('打开闲聊与拨号均主动拉起主 /ws，且新到达的 pending 审批条目立即可点', async () => {
  const h = makeHarness();
  h.feature.open();
  await flush();
  assert.equal(h.ensureSocketCalls >= 1, true, '打开闲聊必须主动确保 /ws 建连');

  // 即使 /ws 的 pending_decision_upserted 尚未到达，casual_entry 自带 pendingOptions 也必须直接渲染按钮
  h.feature.handleSocketMessage({
    type: 'casual_entry',
    agentId: 'agent-1',
    entry: {
      id: 'e-ap-1',
      sourceEntryId: 'e-ap-1',
      actor: 'agent',
      occurredAt: new Date().toISOString(),
      item: {
        kind: 'approval',
        approvalId: 'ap_rt_1',
        pendingDecisionId: 'ap_rt_1',
        pendingDecisionKind: 'auto_review_escalation',
        title: '授权我用一下 发消息？',
        detail: 'Automatic approval review could not produce a valid decision.',
        status: 'pending',
        pendingOptions: [
          { id: 'approve', label: '允许', role: 'approve' },
          { id: 'deny', label: '拒绝', role: 'deny' },
        ],
      },
    },
  });
  await flush();

  const buttons = h.h.doc.body.querySelectorAll('.casual-approval-btn');
  assert.equal(buttons.length, 2, '闲聊新审批卡片必须立刻出现允许/拒绝按钮，不能误报已失效');
  assert.equal(h.h.doc.body.querySelector('.casual-approval-stale'), null);

  buttons[0].click();
  await flush();
  assert.ok(
    h.apiCalls.some((c) => c.path === '/api/pending-decisions/auto_review_escalation/ap_rt_1/answer' && c.method === 'POST'),
    '点击允许应直接向正确 kind/id 提交审批',
  );

  // 拨号期间 isCallActive 为 true 且再次确保主 /ws 在线
  const beforeCall = h.ensureSocketCalls;
  await h.startCall();
  assert.equal(h.feature.isCallActive(), true);
  assert.ok(h.ensureSocketCalls > beforeCall, '拨号成功必须确保主 /ws 在线');
});

test('端到端 task_card：renderCallCard 返回 handle，card_update 实时原地刷新 DOM 且不暴露保存键', async () => {
  const h = makeHarness();
  await h.startCall();

  h.frame({
    type: 'card_push',
    card: {
      cardId: 'task:bg-1',
      title: '代码分析',
      blockJson: {
        type: 'task_card',
        cardId: 'task:bg-1',
        taskId: 'bg-1',
        title: '代码分析',
        summary: '正在扫描依赖',
        status: 'running',
      },
    },
  });
  await flush();

  const cardNode = h.h.doc.querySelector('.casual-task-card');
  assert.ok(cardNode, '应挂载原生 task_card');
  assert.equal(cardNode.querySelector('.casual-native-badge').textContent, '进行中');
  assert.equal(h.h.doc.querySelector('.casual-call-card-save').hidden, true, 'task_card 必须隐藏保存到聊天按钮');

  // 推送 card_update：必须命中 handle.update 原地更新同一 DOM 节点
  h.frame({
    type: 'card_update',
    cardId: 'task:bg-1',
    statePatch: {
      status: 'completed',
      resultText: '全部 3 处热点已整理完毕',
      targetSessionId: 'code-sess-42',
    },
  });
  await flush();

  const cardNodeAfter = h.h.doc.querySelector('.casual-task-card');
  assert.equal(cardNodeAfter, cardNode, 'card_update 必须原地刷新，不重建卡片容器');
  assert.equal(cardNodeAfter.querySelector('.casual-native-badge').textContent, '已完成');
  assert.match(cardNodeAfter.textContent, /全部 3 处热点已整理完毕/);
  assert.equal(
    h.apiCalls.filter((c) => c.path.includes('/call-cards/')).length,
    0,
    '不应误触发任何保存卡片请求',
  );
});
