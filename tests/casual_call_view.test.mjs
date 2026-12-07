/* tests/casual_call_view.test.mjs — 通话界面层（web/casual-call-view.js）
 *
 * 重点只有三个：
 *   1. 文案与显隐规则（能力弹窗、状态胶囊、点按插话、听筒按钮的有无）；
 *   2. 每秒一次的计时刷新不得让卡片重建（同一 cardId 只渲染一次）；
 *   3. 收起为胶囊后仍能恢复全屏、挂断只走一条路。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHarness } from './support/app_harness.mjs';
import { createCasualCallView, formatCallDuration } from '../web/casual-call-view.js';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');

/**
 * @param {object} [overrides]
 */
function makeHarness(overrides = {}) {
  const h = createHarness({ debug: false });
  const calls = {
    hangup: 0,
    mute: [],
    captions: [],
    bargeInMode: [],
    route: [],
    collapse: 0,
    expand: 0,
    bargeIn: 0,
    selectCard: [],
    cardExpand: [],
    saveCard: [],
  };
  /** 每次 renderCard 调用记一笔：用来断言「没有重复渲染」。 */
  const rendered = [];

  const view = createCasualCallView({
    document: h.doc,
    onHangup: () => { calls.hangup += 1; },
    onMute: (value) => calls.mute.push(value),
    onCaptions: (value) => calls.captions.push(value),
    onBargeInMode: (mode) => calls.bargeInMode.push(mode),
    onRoute: (route) => calls.route.push(route),
    onCollapse: () => { calls.collapse += 1; },
    onExpand: () => { calls.expand += 1; },
    onBargeIn: () => { calls.bargeIn += 1; },
    onSelectCard: (index) => calls.selectCard.push(index),
    onCardExpand: (expanded) => calls.cardExpand.push(expanded),
    onSaveCard: (cardId) => calls.saveCard.push(cardId),
    renderCard: (card, mount) => {
      rendered.push({ cardId: card.cardId, mount });
      const node = h.doc.createElement('div');
      node.className = 'fake-card';
      node.textContent = card.title || card.cardId;
      mount.appendChild(node);
    },
    onNotice: (text) => calls.notice = text,
    ...overrides,
  });

  h.doc.body.appendChild(view.root);

  /** 只给调用方关心的字段，其余取默认值。 */
  const snap = (partial = {}) => ({
    phase: 'active',
    agentName: '小鲸鱼',
    avatarUrl: '/avatar.png',
    durationMs: 0,
    agentState: 'listening',
    muted: false,
    captionsOpen: true,
    bargeInMode: 'auto',
    audioRoute: 'speaker',
    captions: [],
    cards: [],
    activeCardIndex: 0,
    cardExpanded: false,
    collapsed: false,
    missingCapabilities: null,
    error: null,
    ...partial,
  });

  return { h, view, calls, rendered, snap };
}

/** 在 root 里按 class 找第一个节点（假 DOM 的 querySelector 够用）。 */
const q = (view, selector) => view.root.querySelector(selector);

/* ------------------------------------------------------------------ */
/* 基础显隐                                                            */
/* ------------------------------------------------------------------ */

test('formatCallDuration：MM:SS 与 H:MM:SS', () => {
  assert.equal(formatCallDuration(0), '00:00');
  assert.equal(formatCallDuration(9_000), '00:09');
  assert.equal(formatCallDuration(65_000), '01:05');
  assert.equal(formatCallDuration(3_600_000), '1:00:00');
  assert.equal(formatCallDuration(-5), '00:00', '负数夹到 0');
  assert.equal(formatCallDuration(undefined), '00:00');
});

test('初始什么都不显示', () => {
  const { view } = makeHarness();
  assert.equal(view.isOverlayOpen(), false);
  assert.equal(view.isPillVisible(), false);
  assert.equal(view.isCapabilityOpen(), false);
});

test('通话中显示全屏层：名字、计时、状态胶囊', () => {
  const { view, snap } = makeHarness();
  view.setState(snap({ durationMs: 72_000 }));

  assert.equal(view.isOverlayOpen(), true);
  assert.equal(q(view, '.casual-call-topname').textContent, '小鲸鱼');
  assert.equal(q(view, '.casual-call-toptimer').textContent, '01:12');
  assert.equal(q(view, '.casual-call-chip').textContent, '在听你说话');

  view.setState(snap({ durationMs: 73_000, agentState: 'thinking' }));
  assert.equal(q(view, '.casual-call-toptimer').textContent, '01:13');
  assert.equal(q(view, '.casual-call-chip').textContent, '在想…');

  view.setState(snap({ muted: true }));
  assert.equal(q(view, '.casual-call-chip').textContent, '麦克风已静音');
});

test('connecting 显示「正在接通…」，挂断中显示「正在挂断…」', () => {
  const { view, snap } = makeHarness();

  view.setState(snap({ phase: 'connecting' }));
  assert.equal(q(view, '.casual-call-toptimer').textContent, '正在接通…');

  view.setState(snap({ phase: 'ending', durationMs: 5000 }));
  assert.equal(q(view, '.casual-call-toptimer').textContent, '正在挂断…');
});

test('回到 idle 时全屏层与胶囊全部收起', () => {
  const { view, snap } = makeHarness();
  view.setState(snap());
  assert.equal(view.isOverlayOpen(), true);

  view.setState(snap({ phase: 'idle' }));
  assert.equal(view.isOverlayOpen(), false);
  assert.equal(view.isPillVisible(), false);
});

test('头像缺失时退化成首字', () => {
  const { view, snap } = makeHarness();
  view.setState(snap({ avatarUrl: '' }));

  const fallback = q(view, '.casual-call-avatar-fallback');
  assert.equal(fallback.hidden, false);
  assert.equal(fallback.textContent, '小');

  view.setState(snap({ avatarUrl: '/avatar.png' }));
  assert.equal(q(view, '.casual-call-avatar-img').hidden, false);
  assert.equal(q(view, '.casual-call-avatar-fallback').hidden, true);
});

/* ------------------------------------------------------------------ */
/* 计时刷新不重建卡片                                                  */
/* ------------------------------------------------------------------ */

test('计时每秒刷新，卡片只渲染一次且节点不变', () => {
  const { view, rendered, snap } = makeHarness();
  const cards = [{ cardId: 'c1', title: '天气' }];

  view.setState(snap({ cards, durationMs: 0 }));
  const firstWrapper = q(view, '.casual-call-card');
  assert.equal(rendered.length, 1);

  for (let second = 1; second <= 5; second += 1) {
    view.setState(snap({ cards: [{ ...cards[0] }], durationMs: second * 1000 }));
  }

  assert.equal(rendered.length, 1, '计时刷新不得重复渲染卡片');
  assert.equal(q(view, '.casual-call-card'), firstWrapper, '卡片容器必须复用同一个节点');
  assert.equal(q(view, '.casual-call-toptimer').textContent, '00:05');
});

test('多张卡：标签栏可切换，切回去不重建', () => {
  const { view, calls, rendered, snap } = makeHarness();
  const cards = [
    { cardId: 'c1', title: '天气' },
    { cardId: 'c2', title: '日程' },
  ];

  view.setState(snap({ cards, activeCardIndex: 0 }));
  const firstWrapper = q(view, '.casual-call-card');
  const tabs = view.root.querySelectorAll('.casual-call-card-tab');
  assert.equal(tabs.length, 2);
  assert.equal(q(view, '.casual-call-card-tabs').hidden, false);

  tabs[1].click();
  assert.deepEqual(calls.selectCard, [1]);

  view.setState(snap({ cards, activeCardIndex: 1 }));
  assert.equal(q(view, '.casual-call-card').dataset.cardId, 'c2');
  assert.equal(rendered.length, 2);

  view.setState(snap({ cards, activeCardIndex: 0 }));
  assert.equal(q(view, '.casual-call-card'), firstWrapper, '切回第一张应复用旧节点');
  assert.equal(rendered.length, 2);
});

test('单张卡不显示标签栏', () => {
  const { view, snap } = makeHarness();
  view.setState(snap({ cards: [{ cardId: 'c1', title: 'A' }] }));
  assert.equal(q(view, '.casual-call-card-tabs').hidden, true);
});

test('卡片渲染抛错不影响通话，只显示错误说明', () => {
  const { view, snap } = makeHarness({
    renderCard: (card, mount) => {
      const node = mount.ownerDocument ? null : null;
      void node;
      throw new Error('iframe 崩了');
    },
  });
  view.setState(snap({ cards: [{ cardId: 'c1', title: 'A' }] }));

  assert.equal(view.isOverlayOpen(), true);
  assert.match(q(view, '.casual-call-card-failed').textContent, /iframe 崩了/);
});

/* ------------------------------------------------------------------ */
/* 保存到聊天                                                          */
/* ------------------------------------------------------------------ */

test('保存按钮：点击一次后进入保存中，不能连点', () => {
  const { view, calls, snap } = makeHarness();
  view.setState(snap({ cards: [{ cardId: 'c1', title: 'A' }] }));

  const saveBtn = q(view, '.casual-call-card-save');
  assert.equal(saveBtn.disabled, false);
  assert.equal(saveBtn.textContent, '保存到聊天');

  saveBtn.click();
  saveBtn.click();
  assert.deepEqual(calls.saveCard, ['c1'], '连点只发一次');
  assert.equal(saveBtn.disabled, true);
  assert.equal(saveBtn.textContent, '保存中…');

  view.setCardSaving('c1', false);
  assert.equal(saveBtn.disabled, false);
  assert.equal(saveBtn.textContent, '保存到聊天');
});

test('已保存的卡片按钮变「已保存」且不可点', () => {
  const { view, calls, snap } = makeHarness();
  view.setState(snap({ cards: [{ cardId: 'c1', title: 'A', savedToChat: true }] }));

  const saveBtn = q(view, '.casual-call-card-save');
  assert.equal(saveBtn.textContent, '已保存');
  assert.equal(saveBtn.disabled, true);
  saveBtn.click();
  assert.deepEqual(calls.saveCard, []);
});

test('展开按钮切换文案并回调', () => {
  const { view, calls, snap } = makeHarness();
  view.setState(snap({ cards: [{ cardId: 'c1', title: 'A' }] }));

  const btn = q(view, '.casual-call-card-btn');
  assert.equal(btn.textContent, '展开查看');
  btn.click();
  assert.deepEqual(calls.cardExpand, [true]);

  view.setState(snap({ cards: [{ cardId: 'c1', title: 'A' }], cardExpanded: true }));
  assert.equal(q(view, '.casual-call-card-btn').textContent, '收起');
  assert.equal(q(view, '.casual-call-cards').classList.contains('is-expanded'), true);
});

/* ------------------------------------------------------------------ */
/* 字幕                                                                */
/* ------------------------------------------------------------------ */

test('字幕：区分你与助手，进行中加 is-live，被打断带标签', () => {
  const { view, snap } = makeHarness();
  view.setState(snap({
    captions: [
      { id: 'asr:1', role: 'user', text: '我明天有空', live: false },
      { id: 'tts:u1', role: 'assistant', text: '好的，我记一下', live: true, unstable: true },
      { id: 'tts:u2', role: 'assistant', text: '那个安排', live: false, interrupted: true },
    ],
  }));

  const rows = view.root.querySelectorAll('.casual-call-caption');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].dataset.role, 'user');
  assert.equal(rows[0].textContent.includes('你'), true);
  assert.equal(rows[1].dataset.role, 'assistant');
  assert.equal(rows[1].classList.contains('is-live'), true);
  assert.equal(rows[1].classList.contains('is-unstable'), true);
  assert.equal(rows[2].classList.contains('is-live'), false);

  const tag = rows[2].querySelector('.casual-call-caption-tag');
  assert.equal(tag.hidden, false);
  assert.equal(tag.textContent, '被打断');
});

test('字幕：增量更新文本，不重建整块', () => {
  const { view, snap } = makeHarness();
  view.setState(snap({ captions: [{ id: 'asr:1', role: 'user', text: '我', live: true }] }));
  const firstRow = view.root.querySelector('.casual-call-caption');

  view.setState(snap({ captions: [{ id: 'asr:1', role: 'user', text: '我想问', live: false }] }));
  assert.equal(view.root.querySelector('.casual-call-caption'), firstRow);
  assert.equal(firstRow.querySelector('.casual-call-caption-text').textContent, '我想问');
  assert.equal(firstRow.classList.contains('is-live'), false);
});

test('字幕：关闭后整块隐藏，条目被移除时同步删节点', () => {
  const { view, snap } = makeHarness();
  view.setState(snap({ captions: [{ id: 'asr:1', role: 'user', text: '甲', live: false }] }));
  assert.equal(q(view, '.casual-call-captions').hidden, false);

  view.setState(snap({ captions: [{ id: 'asr:1', role: 'user', text: '甲', live: false }], captionsOpen: false }));
  assert.equal(q(view, '.casual-call-captions').hidden, true);

  view.setState(snap({ captions: [], captionsOpen: true }));
  assert.equal(view.root.querySelectorAll('.casual-call-caption').length, 0);
});

/* ------------------------------------------------------------------ */
/* 底部操作                                                            */
/* ------------------------------------------------------------------ */

test('静音 / 字幕按钮回调取反值', () => {
  const { view, calls, snap } = makeHarness();
  view.setState(snap());

  const auxButtons = view.root.querySelectorAll('.casual-call-auxbtn');
  // 顺序：静音、字幕、打断模式、听筒
  auxButtons[0].click();
  auxButtons[1].click();
  assert.deepEqual(calls.mute, [true]);
  assert.deepEqual(calls.captions, [false]);

  view.setState(snap({ muted: true, captionsOpen: false }));
  assert.equal(auxButtons[0].title, '取消静音');
  assert.equal(auxButtons[1].title, '打开字幕');
});

test('打断模式：默认自动，切到防误打断会给提示', () => {
  const { view, calls, snap } = makeHarness();
  view.setState(snap());
  const bargeBtn = view.root.querySelectorAll('.casual-call-auxbtn')[2];
  assert.equal(bargeBtn.title, '自动打断');

  bargeBtn.click();
  assert.deepEqual(calls.bargeInMode, ['manual']);
  assert.match(calls.notice, /防误打断/);

  view.setState(snap({ bargeInMode: 'manual' }));
  assert.equal(bargeBtn.title, '防误打断');
  assert.equal(bargeBtn.querySelector('.casual-call-auxlabel').textContent, '防误打断');
});

test('防误打断模式且正在说话时才显示「点按插话」', () => {
  const { view, calls, snap } = makeHarness();
  const bargeEl = () => q(view, '.casual-call-barge');

  view.setState(snap({ bargeInMode: 'auto', agentState: 'speaking' }));
  assert.equal(bargeEl().hidden, true);

  view.setState(snap({ bargeInMode: 'manual', agentState: 'speaking' }));
  assert.equal(bargeEl().hidden, false);

  view.setState(snap({ bargeInMode: 'manual', agentState: 'listening' }));
  assert.equal(bargeEl().hidden, true);

  view.setState(snap({ bargeInMode: 'manual', agentState: 'speaking' }));
  bargeEl().click();
  assert.equal(calls.bargeIn, 1);
});

test('听筒按钮只在有原生桥时出现', () => {
  const { view, calls, snap } = makeHarness();
  view.setState(snap());

  const routeBtn = () => view.root.querySelectorAll('.casual-call-auxbtn')[3];
  assert.equal(routeBtn().hidden, true);

  view.setNativeBridgeAvailable(true);
  assert.equal(routeBtn().hidden, false);
  assert.equal(routeBtn().title, '听筒');

  routeBtn().click();
  assert.deepEqual(calls.route, ['earpiece']);

  view.setState(snap({ audioRoute: 'earpiece' }));
  assert.equal(routeBtn().title, '外放');
  routeBtn().click();
  assert.deepEqual(calls.route, ['earpiece', 'speaker']);
});

test('挂断按钮与胶囊挂断都走同一个回调', () => {
  const { view, calls, snap } = makeHarness();
  view.setState(snap());
  q(view, '.casual-call-hangup').click();
  assert.equal(calls.hangup, 1);

  view.setState(snap({ collapsed: true }));
  q(view, '.casual-call-pill-hangup').click();
  assert.equal(calls.hangup, 2);
});

/* ------------------------------------------------------------------ */
/* 收起与胶囊                                                          */
/* ------------------------------------------------------------------ */

test('收起后只留胶囊，点胶囊回到全屏', () => {
  const { view, calls, snap } = makeHarness();
  view.setState(snap({ durationMs: 61_000 }));
  assert.equal(view.isPillVisible(), false);

  q(view, '.casual-call-iconbtn').click();
  assert.equal(calls.collapse, 1);

  view.setState(snap({ collapsed: true, durationMs: 61_000 }));
  assert.equal(view.isOverlayOpen(), false);
  assert.equal(view.isPillVisible(), true);
  assert.equal(q(view, '.casual-call-pill-timer').textContent, '01:01');
  assert.equal(q(view, '.casual-call-pill-name').textContent, '小鲸鱼');

  q(view, '.casual-call-pill-main').click();
  assert.equal(calls.expand, 1);
});

test('connecting 阶段收起也显示胶囊（正在接通）', () => {
  const { view, snap } = makeHarness();
  view.setState(snap({ phase: 'connecting', collapsed: true }));
  assert.equal(view.isPillVisible(), true);
  assert.equal(q(view, '.casual-call-pill-timer').textContent, '正在接通…');
  assert.equal(q(view, '.casual-call-pill-dot').dataset.state, 'connecting');
  assert.equal(view.root.querySelectorAll('.casual-call-pill-bar').length, 3, '灵动胶囊应有 3 柱动态声波条');

  view.setState(snap({ phase: 'active', collapsed: true, agentState: 'speaking', muted: false }));
  assert.equal(q(view, '.casual-call-pill-dot').dataset.state, 'speaking');

  view.setState(snap({ phase: 'active', collapsed: true, agentState: 'thinking', muted: false }));
  assert.equal(q(view, '.casual-call-pill-dot').dataset.state, 'thinking');

  view.setState(snap({ phase: 'active', collapsed: true, agentState: 'speaking', muted: true }));
  assert.equal(q(view, '.casual-call-pill-dot').dataset.state, 'muted');
});

/* ------------------------------------------------------------------ */
/* 能力缺口弹窗                                                        */
/* ------------------------------------------------------------------ */

test('能力弹窗：按 missing 精准列条目，未知项忽略', () => {
  const { view } = makeHarness();
  view.showCapabilityDialog(['streaming_asr', 'unknown_gap']);

  assert.equal(view.isCapabilityOpen(), true);
  const items = view.root.querySelectorAll('.casual-call-dialog-item');
  assert.equal(items.length, 1);
  assert.equal(items[0].textContent, '需要支持实时边说边识别的语音识别服务');

  view.hideCapabilityDialog();
  view.showCapabilityDialog(['tts']);
  assert.equal(view.root.querySelectorAll('.casual-call-dialog-item')[0].textContent, '需要可用的语音合成与音色设置');
});

test('能力弹窗：空列表给兜底文案，知道了可关闭', () => {
  const { view } = makeHarness();
  view.showCapabilityDialog([]);

  const items = view.root.querySelectorAll('.casual-call-dialog-item');
  assert.equal(items.length, 1);
  assert.match(items[0].textContent, /实时语音服务/);

  q(view, '.casual-call-dialog-ok').click();
  assert.equal(view.isCapabilityOpen(), false);
  assert.equal(q(view, '.casual-call-dialog').hidden, true);
});

/* ------------------------------------------------------------------ */
/* 生命周期                                                            */
/* ------------------------------------------------------------------ */

test('新一通电话重置卡片缓存与保存态', () => {
  const { view, rendered, snap } = makeHarness();
  view.setState(snap({ cards: [{ cardId: 'c1', title: 'A' }] }));
  assert.equal(rendered.length, 1);

  view.setState(snap({ phase: 'idle', cards: [] }));
  view.setState(snap({ cards: [{ cardId: 'c2', title: 'B' }] }));
  assert.equal(rendered.length, 2);
  assert.equal(q(view, '.casual-call-card').dataset.cardId, 'c2');
});

test('destroy 把整棵树摘掉', () => {
  const { view, h, snap } = makeHarness();
  view.setState(snap());
  assert.equal(view.root.parentNode, h.doc.body);

  view.destroy();
  assert.equal(view.root.parentNode, null);
});

test('setState 接受脏数据不崩', () => {
  const { view } = makeHarness();
  view.setState(null);
  view.setState({});
  view.setState({ captions: 'not-an-array', cards: 42 });
  assert.equal(view.isOverlayOpen(), false);
});

/* ------------------------------------------------------------------ */
/* 悬浮审批条                                                          */
/* ------------------------------------------------------------------ */

test('有待决时浮出悬浮条：标题、主次按钮与剩余计数', () => {
  const { view, h, snap } = makeHarness();
  view.setState(snap({ phase: 'active' }));

  view.setApprovals({
    items: [
      {
        id: 'd1',
        title: '卡片「测试卡」请求能力授权',
        summary: '自动审查无法给出决定',
        options: [
          { id: 'allow', label: '允许', primary: true },
          { id: 'deny', label: '拒绝' },
        ],
      },
      { id: 'd2', title: '下一单', options: [] },
    ],
    count: 2,
  });

  const host = h.doc.body.querySelector('.casual-call-approval-host');
  assert.equal(host.hidden, false);
  assert.match(host.textContent, /请求能力授权/);
  assert.equal(h.doc.body.querySelector('.casual-call-approval-more').textContent, '+1');

  const buttons = host.querySelectorAll('.casual-call-approval-btn');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].textContent, '允许');
  assert.equal(buttons[0].classList.contains('is-primary'), true);
});

test('点悬浮条上的选项：只把决定交给回调，不自己改队列', () => {
  const answered = [];
  const { view, h, snap } = makeHarness({ onAnswerApproval: (id, optionId) => answered.push([id, optionId]) });
  view.setState(snap({ phase: 'active' }));
  view.setApprovals({
    items: [{ id: 'd1', title: 't', options: [{ id: 'allow', label: '允许', primary: true }] }],
    count: 1,
  });

  h.doc.body.querySelector('.casual-call-approval-btn').click();
  assert.deepEqual(answered, [['d1', 'allow']]);
});

test('队列空了就收起，不留幽灵条', () => {
  const { view, h, snap } = makeHarness();
  view.setState(snap({ phase: 'active' }));
  view.setApprovals({ items: [{ id: 'd1', title: 't', options: [] }], count: 1 });
  assert.equal(h.doc.body.querySelector('.casual-call-approval-host').hidden, false);

  view.setApprovals({ items: [], count: 0 });
  assert.equal(h.doc.body.querySelector('.casual-call-approval-host').hidden, true);
});

test('同一条待决的 busy / count 变化必须重渲染（旧代码自己跟自己比永远相等）', () => {
  const { view, h, snap } = makeHarness();
  view.setState(snap({ phase: 'active' }));
  const items = [
    { id: 'd1', title: 't', summary: 's', options: [{ id: 'allow', label: '允许', primary: true }] },
    { id: 'd2', title: 't2', summary: 's2', options: [{ id: 'allow', label: '允许', primary: true }] },
  ];
  view.setApprovals({ items, count: 2, busy: false });

  const host = h.doc.body.querySelector('.casual-call-approval-host');
  const counter = () => host.querySelector('.casual-call-approval-more');
  assert.equal(counter()?.textContent, '+1', '先看到队列长度');

  // 同一条、开始提交：按钮要变「处理中…」
  view.setApprovals({ items, count: 2, busy: true });
  const btn = host.querySelector('.casual-call-approval-btn');
  assert.equal(btn.disabled, true);
  assert.equal(btn.textContent, '处理中…');

  // 队列变短且不再 busy：计数与按钮都要恢复
  view.setApprovals({ items: [items[1]], count: 1, busy: false });
  assert.equal(counter(), null, '只剩一条就不再显示 +N');
  assert.equal(host.querySelector('.casual-call-approval-btn').disabled, false);
});

test('提交成功后停 450ms 的 ✓ 反馈，再随空队列收起', async () => {
  const { view, h, snap } = makeHarness();
  view.setState(snap({ phase: 'active' }));
  view.setApprovals({
    items: [{ id: 'd1', title: 't', options: [{ id: 'allow', label: '允许', primary: true }] }],
    count: 1,
  });

  // store 侧删除条目后，先推空队列 + 反馈
  view.setApprovals({ items: [], count: 0, feedback: { id: 'd1', label: '已允许' } });
  const host = h.doc.body.querySelector('.casual-call-approval-host');
  assert.equal(host.hidden, false, '反馈期间不能直接收掉');
  assert.equal(host.textContent.includes('✓ 已允许'), true);

  await new Promise((resolve) => setTimeout(resolve, 520));
  assert.equal(host.hidden, true, '450ms 后收起');
});

test('通话回 idle 时悬浮条立即隐藏（挂断后不留在闲聊页上）', () => {
  const { view, h, snap } = makeHarness();
  view.setState(snap({ phase: 'active' }));
  view.setApprovals({ items: [{ id: 'd1', title: 't', options: [] }], count: 1 });
  assert.equal(h.doc.body.querySelector('.casual-call-approval-host').hidden, false);

  view.setState(snap({ phase: 'idle' }));
  view.setApprovals({ items: [{ id: 'd1', title: 't', options: [] }], count: 1 });
  assert.equal(h.doc.body.querySelector('.casual-call-approval-host').hidden, true);
});

/* ---- 1.6.25 原生卡片：保存按钮与原地更新 ---- */

test('激活卡是 task_card / chat_note 时不显示「保存到聊天」', () => {
  const { view, snap } = makeHarness();
  view.setState(snap({
    cards: [{ cardId: 'task:t1', title: '后台任务', block: { type: 'task_card', taskId: 't1' } }],
    activeCardIndex: 0,
  }));
  const saveBtn = q(view, '.casual-call-card-save');
  assert.equal(saveBtn.hidden, true);

  // 切回普通可存卡 → 按钮回来
  view.setState(snap({
    cards: [{ cardId: 'c1', title: 'HTML', block: { code: '<b>hi</b>' } }],
    activeCardIndex: 0,
  }));
  assert.equal(q(view, '.casual-call-card-save').hidden, false);

  // chat_note 同样不给
  view.setState(snap({
    cards: [{ cardId: 'note:n1', title: '便签', block: { type: 'chat_note', text: 'x' } }],
    activeCardIndex: 0,
  }));
  assert.equal(q(view, '.casual-call-card-save').hidden, true);
});

test('card_update 到达时原地 update，不重建卡片', () => {
  const updates = [];
  const rendered = [];
  const h2 = makeHarness({
    renderCard: (card, mount) => {
      rendered.push({ cardId: card.cardId, mount });
      const node = h2.h.doc.createElement('div');
      node.className = 'fake-card';
      mount.appendChild(node);
      return {
        dispose() {},
        update(next) {
          updates.push({ cardId: next.cardId, block: next.block });
        },
      };
    },
  });
  const block1 = { type: 'task_card', taskId: 't1', status: 'running' };
  // 与真实快照一致：同一张没变过的卡，每次 snapshot 给出的是同一个冻结对象
  const cardA = Object.freeze({ cardId: 'task:t1', title: 'T', block: block1 });
  h2.view.setState(h2.snap({
    cards: [cardA],
    activeCardIndex: 0,
  }));
  assert.equal(rendered.length, 1, '首次挂载渲染一次');

  // 同一引用（每秒计时器 tick）：不该再渲染，也不该 update
  h2.view.setState(h2.snap({
    cards: [cardA],
    activeCardIndex: 0,
    durationMs: 1000,
  }));
  assert.equal(rendered.length, 1, '引用没变不重建');
  assert.equal(updates.length, 0, '引用没变不调用 update');

  // 新引用（card_update 到了）：只 update，不重建
  const block2 = { type: 'task_card', taskId: 't1', status: 'completed' };
  const cardB = Object.freeze({ cardId: 'task:t1', title: 'T', block: block2 });
  h2.view.setState(h2.snap({
    cards: [cardB],
    activeCardIndex: 0,
  }));
  assert.equal(rendered.length, 1, '不重建');
  assert.equal(updates.length, 1, '调用一次 update');
  assert.equal(updates[0].block.status, 'completed');
});

test('destroy() 会释放所有已缓存卡片的 dispose 句柄', () => {
  const disposed = [];
  const h2 = makeHarness({
    renderCard: (card) => ({
      dispose() { disposed.push(card.cardId); },
      update() {},
    }),
  });
  h2.view.setState(h2.snap({
    cards: [
      Object.freeze({ cardId: 'task:d1', title: 'T1', block: { type: 'task_card', taskId: 'd1' } }),
      Object.freeze({ cardId: 'note:d2', title: 'N2', block: { type: 'chat_note', text: 'x' } }),
    ],
    activeCardIndex: 0,
  }));
  h2.view.setState(h2.snap({
    cards: [
      Object.freeze({ cardId: 'task:d1', title: 'T1', block: { type: 'task_card', taskId: 'd1' } }),
      Object.freeze({ cardId: 'note:d2', title: 'N2', block: { type: 'chat_note', text: 'x' } }),
    ],
    activeCardIndex: 1,
  }));
  assert.deepEqual(disposed, []);
  h2.view.destroy();
  assert.deepEqual(disposed.sort(), ['note:d2', 'task:d1']);
});

/* ------------------------------------------------------------------ */
/* 胶囊正下方的单行实时转写条（1.6.30-beta）                             */
/* ------------------------------------------------------------------ */

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('胶囊转写条 CSS：必须显式 pointer-events: none，绝不挡下方页面的滑动与点击', () => {
  const css = fs.readFileSync(path.join(WEB_ROOT, 'casual-call.css'), 'utf8');

  // 陷阱源头：.casual-call-root > * 把所有直接子节点设成 auto。
  assert.match(
    css,
    /\.casual-call-root\s*>\s*\*\s*\{[^}]*pointer-events:\s*auto/,
    '前置：.casual-call-root > * 仍然是 pointer-events: auto（否则这条守卫就没有意义了）',
  );

  // 转写条必须有一条明确针对它的、优先级更高（或更靠后）的穿透声明。
  const pierce = css.match(/\.casual-call-root\s*>\s*\.casual-call-pill-caption\s*\{([^}]*)\}/);
  assert.ok(pierce, '缺少 .casual-call-root > .casual-call-pill-caption 的穿透规则');
  assert.match(pierce[1], /pointer-events:\s*none\s*;/, '转写条必须 pointer-events: none');

  // 穿透规则要排在 .casual-call-root > * 之后（同特异性时靠顺序取胜）。
  const baseIndex = css.indexOf('.casual-call-root > *');
  const pierceIndex = css.search(/\.casual-call-root\s*>\s*\.casual-call-pill-caption/);
  assert.ok(baseIndex >= 0 && pierceIndex > baseIndex, '穿透规则必须写在 .casual-call-root > * 之后');

  // 定位只用 --safe-top 变量，不直接读 env()（华为/鸿蒙 WebView 上 env() 恒为 0）
  const block = css.match(/(?:^|\n)\.casual-call-pill-caption\s*\{([^}]*)\}/m);
  assert.ok(block, '缺少 .casual-call-pill-caption 主样式块');
  assert.match(block[1], /top:\s*calc\(var\(--safe-top,\s*0px\)/, '顶部位置必须走 var(--safe-top)');
  assert.doesNotMatch(css.slice(0, css.indexOf('.casual-call-dialog')), /env\(safe-area-inset/);

  // 单行截断：文本节点不许换行，超出用省略号
  const textBlock = css.match(/(?:^|\n)\.casual-call-pill-caption-text\s*\{([^}]*)\}/m);
  assert.ok(textBlock, '缺少 .casual-call-pill-caption-text 样式块');
  assert.match(textBlock[1], /white-space:\s*nowrap/, '单行转写条不能换行');
  assert.match(textBlock[1], /text-overflow:\s*ellipsis/);
});

test('胶囊转写条：全屏通话态不显示', () => {
  const { view, snap } = makeHarness({ captionFadeMs: 30 });
  view.setState(snap({
    collapsed: false,
    captions: [{ id: 'asr:1', role: 'user', text: '喂喂', live: false }],
  }));

  const caption = q(view, '.casual-call-pill-caption');
  assert.ok(caption, '节点必须存在（靠 hidden 控制显隐，不能凭空出现）');
  assert.equal(caption.hidden, true, '全屏通话里不要再叠一条转写条');
  assert.equal(view.isPillCaptionVisible(), false);
});

test('胶囊转写条：收起后展示最新一条非空字幕与角色名', () => {
  const { view, snap } = makeHarness({ captionFadeMs: 0 });
  view.setState(snap({
    collapsed: true,
    captions: [
      { id: 'asr:1', role: 'user', text: '我明天有空', live: false },
      { id: 'asr:2', role: 'user', text: '   ', live: false },
      { id: 'tts:u1', role: 'assistant', text: '好的，我记一下', live: true },
    ],
  }));

  const caption = q(view, '.casual-call-pill-caption');
  assert.equal(caption.hidden, false);
  assert.equal(view.isPillCaptionVisible(), true);
  assert.equal(q(view, '.casual-call-pill-caption-text').textContent, '好的，我记一下');
  assert.equal(q(view, '.casual-call-pill-caption-role').textContent, '小鲸鱼', '助手用 agentName');
  assert.equal(caption.dataset.role, 'assistant');
  assert.equal(caption.classList.contains('is-live'), true);
  assert.equal(caption.getAttribute('aria-live'), 'polite', '转写条要能被读屏播报');

  // 用户说话时角色名是「你」，文本去首尾空白
  view.setState(snap({
    collapsed: true,
    captions: [{ id: 'asr:2', role: 'user', text: '  我明天有空  ', live: false }],
  }));
  assert.equal(q(view, '.casual-call-pill-caption-text').textContent, '我明天有空');
  assert.equal(q(view, '.casual-call-pill-caption-role').textContent, '你');
  assert.equal(q(view, '.casual-call-pill-caption').dataset.role, 'user');
});

test('胶囊转写条：live 字幕不提前消失，转成非 live 后经过 captionFadeMs 自动淡隐', async () => {
  const { view, snap } = makeHarness({ captionFadeMs: 30 });
  const live = [{ id: 'tts:u1', role: 'assistant', text: '正在说', live: true }];

  view.setState(snap({ collapsed: true, captions: live }));
  assert.equal(view.isPillCaptionVisible(), true);

  await wait(90);
  assert.equal(view.isPillCaptionVisible(), true, 'live 字幕不能因为计时到期就消失');

  view.setState(snap({
    collapsed: true,
    durationMs: 2000,
    captions: [{ ...live[0], live: false }],
  }));
  assert.equal(view.isPillCaptionVisible(), true, '刚说完还要停一下让用户读完');
  await wait(90);
  assert.equal(view.isPillCaptionVisible(), false, '非 live 字幕到期后自动淡隐');
});

test('胶囊转写条：淡隐之后每秒 durationMs tick 不会把旧字幕重新唤醒', async () => {
  const { view, snap } = makeHarness({ captionFadeMs: 30 });
  const captions = [{ id: 'tts:u1', role: 'assistant', text: '说完了', live: false }];

  view.setState(snap({ collapsed: true, captions }));
  await wait(90);
  assert.equal(view.isPillCaptionVisible(), false);

  // 计时器每秒推一次 setState：durationMs 递增，captions 引用/内容不变
  for (let second = 1; second <= 3; second += 1) {
    view.setState(snap({ collapsed: true, durationMs: second * 1000, captions }));
  }
  assert.equal(view.isPillCaptionVisible(), false, '每秒 tick 不得复显已淡隐的旧字幕');
  assert.equal(q(view, '.casual-call-pill-caption-text').textContent, '说完了', '文案仍是那一条，只是不可见');
});

test('胶囊转写条：新字幕到来立刻重新显示并刷新文案', async () => {
  const { view, snap } = makeHarness({ captionFadeMs: 30 });
  view.setState(snap({
    collapsed: true,
    captions: [{ id: 'asr:1', role: 'user', text: '第一句', live: false }],
  }));
  await wait(90);
  assert.equal(view.isPillCaptionVisible(), false);

  view.setState(snap({
    collapsed: true,
    durationMs: 3000,
    captions: [
      { id: 'asr:1', role: 'user', text: '第一句', live: false },
      { id: 'tts:u2', role: 'assistant', text: '第二句', live: true },
    ],
  }));
  assert.equal(view.isPillCaptionVisible(), true, '新字幕必须立刻回来');
  assert.equal(q(view, '.casual-call-pill-caption-text').textContent, '第二句');
});

test('胶囊转写条：captionsOpen=false 时不显示', () => {
  const { view, snap } = makeHarness({ captionFadeMs: 0 });
  view.setState(snap({
    collapsed: true,
    captionsOpen: false,
    captions: [{ id: 'asr:1', role: 'user', text: '喂喂', live: true }],
  }));
  assert.equal(view.isPillCaptionVisible(), false, '关掉字幕就不该有转写条');
});

test('胶囊转写条：顶部审批悬浮条弹出时退让，审批消失后恢复', () => {
  const { view, snap } = makeHarness({ captionFadeMs: 0 });
  view.setState(snap({
    collapsed: true,
    captions: [{ id: 'tts:u1', role: 'assistant', text: '在说话', live: true }],
  }));
  assert.equal(view.isPillCaptionVisible(), true);

  view.setApprovals({
    items: [{ id: 'd1', title: '请求授权', options: [{ id: 'allow', label: '允许', primary: true }] }],
    count: 1,
  });
  assert.equal(view.isPillCaptionVisible(), false, '审批条出现时转写条要让位，不重叠');

  view.setApprovals({ items: [], count: 0 });
  assert.equal(view.isPillCaptionVisible(), true, '审批条消失且仍在说话时要恢复');
});

test('胶囊转写条：审批条打断淡隐后恢复，仍会按 captionFadeMs 正常淡隐', async () => {
  const { view, snap } = makeHarness({ captionFadeMs: 30 });
  view.setState(snap({
    collapsed: true,
    captions: [{ id: 'tts:u1', role: 'assistant', text: '说完这句', live: false }],
  }));
  assert.equal(view.isPillCaptionVisible(), true);

  // 还没过期时审批条弹出：清掉淡隐计时，转写条让位。
  view.setApprovals({
    items: [{ id: 'd1', title: '请求授权', options: [{ id: 'allow', label: '允许', primary: true }] }],
    count: 1,
  });
  assert.equal(view.isPillCaptionVisible(), false);

  // 审批消失后恢复显示，签名没变，但必须补启新的淡隐计时。
  view.setApprovals({ items: [], count: 0 });
  assert.equal(view.isPillCaptionVisible(), true, '审批结束后应恢复显示');
  await wait(90);
  assert.equal(view.isPillCaptionVisible(), false, '恢复后的字幕仍要正常淡隐，不能变僵尸字幕');
});

test('胶囊转写条：通话结束与 destroy 都不留悬空定时器', async () => {
  const { view, snap } = makeHarness({ captionFadeMs: 30 });
  view.setState(snap({
    collapsed: true,
    captions: [{ id: 'tts:u1', role: 'assistant', text: '说完这句', live: false }],
  }));
  assert.equal(view.isPillCaptionVisible(), true);

  view.setState(snap({ phase: 'idle', collapsed: true, captions: [] }));
  assert.equal(view.isPillCaptionVisible(), false, '通话结束立刻收起转写条');
  await wait(90);
  assert.equal(view.isPillCaptionVisible(), false);

  // destroy 时还有在途淡隐定时器：不能抛错，也不能留下可见节点
  const second = makeHarness({ captionFadeMs: 30 });
  second.view.setState(second.snap({
    collapsed: true,
    captions: [{ id: 'tts:u2', role: 'assistant', text: '收尾', live: false }],
  }));
  second.view.destroy();
  await wait(90);
  assert.equal(second.view.isPillCaptionVisible(), false, 'destroy 之后不得再动已摘掉的节点');
});
