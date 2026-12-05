/* tests/p2_anchored_popover.test.mjs
 *
 * P2-5「短屏 Popover 按真实可视范围限高」的行为回归。
 *
 * 全部用例都调用真实 web/anchored-popover.js 的 open()/updatePosition()，只把
 * getBoundingClientRect 换成受控矩形（触发按钮、面板自然尺寸、视口尺寸与 visualViewport
 * 偏移）。断言用的是手算出来的最终几何（面板在客户端坐标里的上/下/左/右沿、maxHeight），
 * 不看源码字符串，也不依赖样式表的猜测。
 *
 * 约定（手算基准，独立于源码常量）：
 *   MARGIN = 12  距可视边缘的最小留白
 *   GAP    = 8   面板与触发按钮之间的间隙
 *   MAX    = 360 面板最大高度
 *   面板贴底（在上方展开）时用 style.bottom（相对布局视口）；向下展开时用 style.top。
 *   面板在客户端坐标里的可见盒子 = {top, bottom, left, left+width}，高度取 maxHeight
 *   （有 maxHeight 时最坏情况就是被限到 maxHeight，比内容更矮时仍落在同一侧，故按
 *   maxHeight 检查边界是保守的）。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';
import { createAnchoredPopover } from '../web/anchored-popover.js';

const MARGIN = 12;
const GAP = 8;
const MAX = 360;

const cases = [];
function test(name, run) {
  cases.push({ name, run });
}

/* ---------------------------- 夹具 ---------------------------- */

/**
 * 造一个只含受控矩形的 Popover。返回值里的 setVisual/setLayout 会同步改假 window 与
 * 手算用的状态，方便验证 resize 后的重算结果。
 */
function createProbe({
  layout = { width: 400, height: 800 },
  visual = { width: 400, height: 800, offsetTop: 0, offsetLeft: 0 },
  trigger = { left: 100, width: 60, top: 600, height: 44 },
  surface = { width: 300, height: 300 },
  clampMaxHeight = true,
} = {}) {
  const h = createHarness();
  const state = { layout: { ...layout }, visual: visual ? { ...visual } : null, surface: { ...surface } };

  function applyLayout(next) {
    state.layout = { ...next };
    h.window.innerWidth = next.width;
    h.window.innerHeight = next.height;
  }

  function applyVisual(next) {
    state.visual = next ? { ...next } : null;
    if (!next) {
      h.window.visualViewport = undefined;
      return;
    }
    h.visualViewport.width = next.width;
    h.visualViewport.height = next.height;
    h.visualViewport.offsetTop = next.offsetTop;
    h.visualViewport.offsetLeft = next.offsetLeft;
  }

  applyLayout(state.layout);
  applyVisual(state.visual);
  // 假 DOM 的 document 没有 defaultView；真浏览器一定有，补上才会走真实视口读取与 resize 监听。
  h.doc.defaultView = h.window;

  const triggerEl = h.getEl('chatTrigger');
  const triggerRect = { left: trigger.left, width: trigger.width, top: trigger.top, height: trigger.height };
  triggerEl.getBoundingClientRect = () => ({
    left: triggerRect.left,
    top: triggerRect.top,
    width: triggerRect.width,
    height: triggerRect.height,
    right: triggerRect.left + triggerRect.width,
    bottom: triggerRect.top + triggerRect.height,
  });

  const popover = createAnchoredPopover({
    document: h.doc,
    rootId: 'probePopover',
    rootClass: 'probe-popover',
    backdropClass: 'probe-backdrop',
    surfaceClass: 'probe-surface',
    ariaLabel: '探针浮层',
    fallbackTriggerByTarget: { home: 'homeTrigger', chat: 'chatTrigger' },
    clampMaxHeight,
  });

  // 面板的「自然尺寸」由 CSS 决定，测试这边直接给受控值；限高后真浏览器量到的会更矮，
  // 所以这里的 height 始终代表未限高时的自然高度。
  popover.surface.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: state.surface.width,
    height: state.surface.height,
    right: state.surface.width,
    bottom: state.surface.height,
  });

  return {
    h,
    popover,
    triggerEl,
    triggerRect,
    state,
    setLayout: applyLayout,
    setVisual: applyVisual,
  };
}

/** 手算的可视范围（客户端坐标）。 */
function visibleBounds(state) {
  const visual = state.visual;
  if (!visual) {
    return { left: 0, top: 0, right: state.layout.width, bottom: state.layout.height };
  }
  return {
    left: visual.offsetLeft,
    top: visual.offsetTop,
    right: visual.offsetLeft + visual.width,
    bottom: visual.offsetTop + visual.height,
  };
}

/**
 * 读内联样式值：没写过（假 DOM 里是 undefined，真 DOM 里是 ''）都等于 CSS 默认值 auto。
 * 这样断言的是「有没有被定位到这个方向」，不是假 DOM 的存储细节。
 */
function readStyle(surface, prop) {
  const value = surface.style[prop];
  return value === undefined || value === null || value === '' ? 'auto' : String(value);
}

function readMaxHeight(surface) {
  const value = surface.style.maxHeight;
  return value === undefined || value === null || value === '' ? null : parseFloat(value);
}

/**
 * 把 style 还原成客户端坐标里的盒子。有 maxHeight 时按 maxHeight 算高度（最坏情况），
 * 没有就按自然高度。
 */
function layoutBox(state, popover) {
  const width = state.surface.width;
  const maxHeight = readMaxHeight(popover.surface);
  const height = maxHeight === null ? state.surface.height : maxHeight;
  const left = parseFloat(readStyle(popover.surface, 'left'));
  const topStyle = readStyle(popover.surface, 'top');
  if (topStyle !== 'auto') {
    const top = parseFloat(topStyle);
    return { left, width, height, top, bottom: top + height, maxHeight };
  }
  const bottom = state.layout.height - parseFloat(readStyle(popover.surface, 'bottom'));
  return { left, width, height, top: bottom - height, bottom, maxHeight };
}

function assertWithin(box, bounds, label) {
  assert.ok(
    box.top >= bounds.top + MARGIN - 0.01,
    `${label}：面板上沿 ${box.top} 越过可视上沿 ${bounds.top} + ${MARGIN}`,
  );
  assert.ok(
    box.bottom <= bounds.bottom - MARGIN + 0.01,
    `${label}：面板下沿 ${box.bottom} 越过可视下沿 ${bounds.bottom} - ${MARGIN}`,
  );
  assert.ok(
    box.left >= bounds.left + MARGIN - 0.01,
    `${label}：面板左沿 ${box.left} 越过可视左沿 ${bounds.left} + ${MARGIN}`,
  );
  assert.ok(
    box.left + box.width <= bounds.right - MARGIN + 0.01,
    `${label}：面板右沿 ${box.left + box.width} 越过可视右沿 ${bounds.right} - ${MARGIN}`,
  );
}

/* ---------------------------- 用例 ---------------------------- */

test('短屏：上方空间不足而下方更宽裕时向下展开，面板不越顶部', () => {
  // 布局与可视视口同为 390x480；按钮 top=100（下沿 144），面板自然高 340、宽 300。
  // 上方可用 = 100 - 8 - 12 = 80；下方可用 = (480 - 12) - 144 - 8 = 316 → 向下展开。
  const probe = createProbe({
    layout: { width: 390, height: 480 },
    visual: { width: 390, height: 480, offsetTop: 0, offsetLeft: 0 },
    trigger: { left: 40, width: 60, top: 100, height: 44 },
    surface: { width: 300, height: 340 },
  });
  probe.popover.open('chat', probe.triggerEl);

  const box = layoutBox(probe.state, probe.popover);
  assertWithin(box, visibleBounds(probe.state), '短屏向下展开');
  assert.equal(readStyle(probe.popover.surface, 'top'), '152px', '面板应从按钮下沿 144 + 8 开始');
  assert.equal(readStyle(probe.popover.surface, 'bottom'), 'auto', '向下展开时不能再压 bottom');
  assert.equal(box.maxHeight, 316, '限高应等于真实下方可用空间 316，而不是 360 或 160');
  assert.equal(box.bottom, 468, '面板下沿应贴住可视下沿留白 480-12=468');
  assert.equal(box.left, 12, '横向夹到左留白');
});

test('短屏：两侧都挤且上方更宽裕时留在上方，按真实上方空间限高（不再强撑 160px）', () => {
  // 布局与可视视口 390x300；按钮 top=140（下沿 184），面板自然高 500、宽 300。
  // 上方可用 = 140 - 8 - 12 = 120；下方可用 = (300 - 12) - 184 - 8 = 96 → 上方更大，留在上方。
  const probe = createProbe({
    layout: { width: 390, height: 300 },
    visual: { width: 390, height: 300, offsetTop: 0, offsetLeft: 0 },
    trigger: { left: 40, width: 60, top: 140, height: 44 },
    surface: { width: 300, height: 500 },
  });
  probe.popover.open('chat', probe.triggerEl);

  const box = layoutBox(probe.state, probe.popover);
  assertWithin(box, visibleBounds(probe.state), '短屏上方限高');
  assert.equal(box.maxHeight, 120, '限高应等于真实上方可用空间 120');
  assert.equal(readStyle(probe.popover.surface, 'bottom'), '168px', '上方展开用 bottom：300 - 140 + 8');
  assert.equal(box.top, 12, '面板上沿应正好贴住可视上沿留白 12');
});

test('普通屏幕：上方放得下时仍在上方，限高不超过 360px', () => {
  // 布局与可视视口 400x800；按钮 top=600（下沿 644，中心 x=330），面板宽 296、自然高 300。
  // 上方可用 580 ≥ 300 → 上方；限高 min(360, 580) = 360。
  // 横向：ideal = 330 - 148 = 182，右界 = 400 - 296 - 12 = 92 → 夹到 92。
  const probe = createProbe({
    layout: { width: 400, height: 800 },
    visual: { width: 400, height: 800, offsetTop: 0, offsetLeft: 0 },
    trigger: { left: 300, width: 60, top: 600, height: 44 },
    surface: { width: 296, height: 300 },
  });
  probe.popover.open('chat', probe.triggerEl);

  const box = layoutBox(probe.state, probe.popover);
  assertWithin(box, visibleBounds(probe.state), '普通屏幕上方');
  assert.equal(box.maxHeight, MAX, '普通屏幕不应被压低限高');
  assert.equal(readStyle(probe.popover.surface, 'bottom'), '208px', '800 - 600 + 8');
  assert.equal(box.left, 92, '右边界夹到 400 - 296 - 12');
  assert.equal(box.top, 232, '592 - 360');
});

test('左右靠边：横向仍夹在可视边界内', () => {
  const base = {
    layout: { width: 390, height: 800 },
    visual: { width: 390, height: 800, offsetTop: 0, offsetLeft: 0 },
    trigger: { left: 0, width: 40, top: 700, height: 44 },
    surface: { width: 340, height: 200 },
  };

  // 左靠边：中心 x=20，ideal = 20 - 170 = -150 → 夹到 12。
  const leftProbe = createProbe(base);
  leftProbe.popover.open('chat', leftProbe.triggerEl);
  const leftBox = layoutBox(leftProbe.state, leftProbe.popover);
  assert.equal(leftBox.left, 12, '左靠边夹到留白 12');
  assertWithin(leftBox, visibleBounds(leftProbe.state), '左靠边');

  // 右靠边：中心 x=375，ideal = 375 - 170 = 205 → 右界 390 - 340 - 12 = 38。
  const rightProbe = createProbe({ ...base, trigger: { left: 360, width: 30, top: 700, height: 44 } });
  rightProbe.popover.open('chat', rightProbe.triggerEl);
  const rightBox = layoutBox(rightProbe.state, rightProbe.popover);
  assert.equal(rightBox.left, 38, '右靠边夹到 390 - 340 - 12');
  assert.equal(rightBox.left + rightBox.width, 378, '面板右沿应留出 12');
  assertWithin(rightBox, visibleBounds(rightProbe.state), '右靠边');
});

test('visualViewport 带 offsetTop/offsetLeft：贴住可视区域而不是整屏', () => {
  // 布局 800x1000（整屏），可视视口 360x400、偏移 (30, 120)：
  // 可视范围 x∈[30, 390]、y∈[120, 520]。按钮 top=200（下沿 244，中心 x=130），面板宽 320、自然高 400。
  // 上方可用 = 200 - 8 - (120 + 12) = 60；下方可用 = (520 - 12) - 244 - 8 = 256 → 向下展开。
  const probe = createProbe({
    layout: { width: 800, height: 1000 },
    visual: { width: 360, height: 400, offsetTop: 120, offsetLeft: 30 },
    trigger: { left: 100, width: 60, top: 200, height: 44 },
    surface: { width: 320, height: 400 },
  });
  probe.popover.open('chat', probe.triggerEl);

  const box = layoutBox(probe.state, probe.popover);
  assertWithin(box, visibleBounds(probe.state), 'visualViewport 偏移');
  assert.equal(readStyle(probe.popover.surface, 'top'), '252px', '从按钮下沿 244 + 8 开始');
  assert.equal(box.maxHeight, 256, '限高应等于可视区域内的下方可用空间 256');
  assert.equal(box.left, 42, '左界 = 可视左沿 30 + 12');
  assert.equal(box.bottom, 508, '下沿贴住可视下沿留白 520 - 12');
});

test('visualViewport resize 后按新的可视范围重新夹取', () => {
  const probe = createProbe({
    layout: { width: 400, height: 800 },
    visual: { width: 400, height: 800, offsetTop: 0, offsetLeft: 0 },
    trigger: { left: 100, width: 60, top: 600, height: 44 },
    surface: { width: 300, height: 300 },
  });
  probe.popover.open('chat', probe.triggerEl);
  const before = layoutBox(probe.state, probe.popover);
  assert.equal(before.maxHeight, MAX, '初始：上方 580px 足够，限高 360');
  assert.equal(readStyle(probe.popover.surface, 'bottom'), '208px', '初始：800 - 600 + 8');

  // 键盘/内嵌视图把可视区压到 380x300、并下移 340：可视 y∈[340, 640]。
  // 上方可用 = 600 - 8 - (340 + 12) = 240；下方可用 = (640 - 12) - 644 - 8 < 0 → 0。
  probe.setVisual({ width: 380, height: 300, offsetTop: 340, offsetLeft: 0 });
  probe.h.fireVisualViewport('resize');
  probe.h.fireWindow('resize');

  const after = layoutBox(probe.state, probe.popover);
  assertWithin(after, visibleBounds(probe.state), 'resize 后');
  assert.equal(after.maxHeight, 240, 'resize 后按可视区重算限高');
  assert.equal(after.top, 352, '上沿贴住可视上沿留白 340 + 12');
  assert.equal(after.bottom, 592, '下沿仍固定在按钮上沿 - 8');
});

test('没有 visualViewport 接口时退回普通视口', () => {
  // 布局 400x700，无 visualViewport；按钮 top=500（下沿 544），面板宽 300、自然高 300。
  // 上方可用 = 500 - 8 - 12 = 480 → 上方；限高 360；bottom = 700 - 500 + 8 = 208。
  const probe = createProbe({
    layout: { width: 400, height: 700 },
    visual: null,
    trigger: { left: 100, width: 60, top: 500, height: 44 },
    surface: { width: 300, height: 300 },
  });
  probe.popover.open('chat', probe.triggerEl);

  const box = layoutBox(probe.state, probe.popover);
  assertWithin(box, visibleBounds(probe.state), '无 visualViewport');
  assert.equal(box.maxHeight, MAX, '普通视口下同样按 360 封顶');
  assert.equal(readStyle(probe.popover.surface, 'bottom'), '208px', '700 - 500 + 8');
  assert.equal(box.left, 12, '中心 130 - 150 = -20 → 夹到 12');
});

test('重开清样式：top 与 bottom 互斥，旧限高与旧方向都不残留', () => {
  const probe = createProbe({
    layout: { width: 400, height: 800 },
    visual: { width: 400, height: 800, offsetTop: 0, offsetLeft: 0 },
    trigger: { left: 300, width: 60, top: 600, height: 44 },
    surface: { width: 296, height: 300 },
  });

  probe.popover.open('chat', probe.triggerEl);
  assert.equal(readStyle(probe.popover.surface, 'top'), 'auto', '上方展开不写 top');
  assert.equal(readStyle(probe.popover.surface, 'bottom'), '208px');
  assert.equal(readMaxHeight(probe.popover.surface), 360);
  probe.popover.close();

  // 换成短屏（390x480）且按钮到 top=100：上方 80 < 自然高 300 ≤ 下方 316 → 翻到下方。
  probe.setLayout({ width: 390, height: 480 });
  probe.setVisual({ width: 390, height: 480, offsetTop: 0, offsetLeft: 0 });
  probe.triggerRect.top = 100;
  probe.popover.open('chat', probe.triggerEl);
  const shortBox = layoutBox(probe.state, probe.popover);
  assertWithin(shortBox, visibleBounds(probe.state), '重开后的短屏');
  assert.equal(readStyle(probe.popover.surface, 'top'), '152px', '重开后按新方向写 top');
  assert.equal(readStyle(probe.popover.surface, 'bottom'), 'auto', '旧 bottom 必须清掉');
  assert.equal(readMaxHeight(probe.popover.surface), 316, '旧限高不得残留');
  probe.popover.close();

  // 再换回高屏：重新回到上方，top 同样要被清掉。
  probe.setLayout({ width: 400, height: 900 });
  probe.setVisual({ width: 400, height: 900, offsetTop: 0, offsetLeft: 0 });
  probe.triggerRect.top = 700;
  probe.popover.open('chat', probe.triggerEl);
  assertWithin(layoutBox(probe.state, probe.popover), visibleBounds(probe.state), '重开后的高屏');
  assert.equal(readStyle(probe.popover.surface, 'top'), 'auto', '回到上方时旧 top 必须清掉');
  assert.equal(readStyle(probe.popover.surface, 'bottom'), '208px', '900 - 700 + 8');
  assert.equal(readMaxHeight(probe.popover.surface), 360);
});

test('未开 clampMaxHeight 的浮层不受限高影响', () => {
  // 思考级别胶囊不传 clampMaxHeight：即使自然高度超过 360 也不写 maxHeight，仍贴在上方。
  const probe = createProbe({
    layout: { width: 400, height: 800 },
    visual: { width: 400, height: 800, offsetTop: 0, offsetLeft: 0 },
    trigger: { left: 300, width: 60, top: 600, height: 44 },
    surface: { width: 296, height: 600 },
    clampMaxHeight: false,
  });
  probe.popover.open('chat', probe.triggerEl);
  assert.equal(readMaxHeight(probe.popover.surface), null, '不开限高就不写 maxHeight');
  assert.equal(readStyle(probe.popover.surface, 'bottom'), '208px');
  assert.equal(readStyle(probe.popover.surface, 'top'), 'auto');
});

test('顶部导航的菜单（导出菜单不走 clampMaxHeight）照样向下展开，不被推到屏外', () => {
  // #btnMenu 在顶栏：布局 400x800，按钮 top=60（下沿 104，靠右），面板宽 200、自然高 260。
  // 上方可用 = 60 - 8 - 12 = 40；下方可用 = 788 - 104 - 8 = 676 → 向下展开；不限高。
  // 横向：中心 x=362，ideal = 362 - 100 = 262 → 右界 400 - 200 - 12 = 188。
  const probe = createProbe({
    layout: { width: 400, height: 800 },
    visual: { width: 400, height: 800, offsetTop: 0, offsetLeft: 0 },
    trigger: { left: 340, width: 44, top: 60, height: 44 },
    surface: { width: 200, height: 260 },
    clampMaxHeight: false,
  });
  probe.popover.open('home', probe.triggerEl);

  const box = layoutBox(probe.state, probe.popover);
  assertWithin(box, visibleBounds(probe.state), '顶栏菜单向下展开');
  assert.equal(readStyle(probe.popover.surface, 'top'), '112px', '从按钮下沿 104 + 8 开始');
  assert.equal(readStyle(probe.popover.surface, 'bottom'), 'auto', '向下展开时不压 bottom');
  assert.equal(box.maxHeight, null, '不限高的浮层不写 maxHeight');
  assert.equal(box.left, 188, '右边界夹到 400 - 200 - 12');
});

test('既有交互不回退：Escape、返回、点空白关闭并退焦回触发按钮，focusInput 聚焦输入框', () => {
  const probe = createProbe({
    layout: { width: 400, height: 800 },
    visual: { width: 400, height: 800, offsetTop: 0, offsetLeft: 0 },
    trigger: { left: 300, width: 60, top: 600, height: 44 },
    surface: { width: 296, height: 300 },
  });
  const { popover, triggerEl, h } = probe;
  const focusOrder = [];
  triggerEl.focus = () => { focusOrder.push('trigger'); };
  const inputEl = h.getEl('input');
  inputEl.focus = () => { focusOrder.push('input'); };

  assert.equal(popover.isOpen(), false, '初始关闭');
  assert.equal(popover.root.hidden, true);

  popover.toggle('chat', triggerEl);
  assert.equal(popover.isOpen(), true, 'toggle 打开');
  assert.equal(popover.root.hidden, false);
  assert.equal(popover.root.getAttribute('data-target'), 'chat');

  popover.toggle('chat', triggerEl);
  assert.equal(popover.isOpen(), false, '再 toggle 收起');
  assert.equal(popover.root.hidden, true);
  assert.deepEqual(focusOrder, ['trigger'], '收起后退焦回触发按钮');

  popover.open('home', triggerEl);
  assert.equal(popover.root.getAttribute('data-target'), 'home');
  h.fireDocument('keydown', { key: 'Escape' });
  assert.equal(popover.isOpen(), false, 'Escape 收起');
  assert.equal(popover.root.hidden, true);
  assert.equal(focusOrder.at(-1), 'trigger', 'Escape 后继续退焦回触发按钮');

  popover.open('chat', triggerEl);
  popover.root.children[0].dispatchEvent('click');
  assert.equal(popover.isOpen(), false, '点空白层收起');

  popover.open('chat', triggerEl);
  assert.equal(popover.back(), true, '返回键收起浮层');
  assert.equal(popover.isOpen(), false);
  assert.equal(popover.back(), false, '已收起时返回键不再吃事件');

  popover.open('chat', triggerEl);
  popover.close({ focusInput: true });
  assert.equal(popover.isOpen(), false);
  assert.equal(focusOrder.at(-1), 'input', 'focusInput 时聚焦当前会话输入框');
  assert.equal(popover.getPanel(), null);

  popover.updatePosition();
  assert.equal(popover.isOpen(), false, '收起后更新定位不应重新打开');
});

/* ---------------------------- 运行 ---------------------------- */

let failed = 0;
for (const { name, run } of cases) {
  try {
    run();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}\n      ${error.stack || error.message}`);
  }
}

console.log(failed === 0 ? `\nALL PASS (${cases.length} cases)` : `\n${failed} FAILED of ${cases.length}`);
process.exitCode = failed === 0 ? 0 : 1;
