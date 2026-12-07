/* tests/scroll_pin.test.mjs — web/scroll-pin.js 的规则测试
 *
 * 这个模块是两个视图共用的「贴着底」规则，所以这里锁的是**规则本身**，
 * 不是某个界面的表现：
 * 1. 贴底是意图：用户往上翻就松手，翻回底部再挂上
 * 2. 程序滚底产生的 scroll 事件不能算用户翻了
 * 3. 补帧只在用户没动过的前提下生效（图片异步撑高的场景）
 * 4. 容器缺失时不抛错（视图创建早于上屏）
 */

import assert from 'node:assert/strict';
import { createScrollPin } from '../web/scroll-pin.js';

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

/** 假滚动容器：没有真实布局，几何全部由测试摆。 */
function makeBox({ scrollHeight = 2000, clientHeight = 600, scrollTop = 0 } = {}) {
  const listeners = [];
  const box = {
    scrollHeight,
    clientHeight,
    scrollTop,
    listeners,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    removeEventListener(type, fn) {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    /** 模拟用户滚动：先改位置，再抛事件。 */
    userScrollTo(top) {
      box.scrollTop = top;
      for (const l of [...listeners]) l.fn({ type: 'scroll' });
    },
    /** 模拟内容变高（图片加载、新消息插入）。 */
    growTo(height) { box.scrollHeight = height; },
  };
  return box;
}

/**
 * 会 clamp 的假容器：真浏览器不允许 scrollTop 越过 [0, scrollHeight - clientHeight]。
 * 旧夹具能直接摆一个越界位置，于是「布局收缩后浏览器把位置夹回新的底」这一类
 * 不带任何手势的变化根本模拟不出来——而这正是手机上误判的来源。
 */
function makeClampedBox({ scrollHeight = 2000, clientHeight = 600, scrollTop = 0 } = {}) {
  const listeners = [];
  const geom = { scrollHeight, clientHeight };
  let top = 0;
  const maxScroll = () => Math.max(0, geom.scrollHeight - geom.clientHeight);
  const clamp = (value) => Math.min(Math.max(0, Number(value) || 0), maxScroll());

  const box = {
    listeners,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    removeEventListener(type, fn) {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    get scrollHeight() { return geom.scrollHeight; },
    get clientHeight() { return geom.clientHeight; },
    get scrollTop() { return top; },
    set scrollTop(value) { top = clamp(value); },
    get maxScroll() { return maxScroll(); },
    /** 浏览器抛出的 scroll 事件。 */
    emit() { for (const l of [...listeners]) l.fn({ type: 'scroll' }); },
    /** 用户手势：写位置（越界会被 clamp）再抛事件。 */
    userScrollTo(value) { box.scrollTop = value; box.emit(); },
    /**
     * 布局变化：内容或视口高度变了，浏览器先把 scrollTop 夹回新范围，
     * 位置真的变了才抛 scroll——这条路径上没有任何用户手势。
     * @returns {{before: number, after: number, dropped: number}}
     */
    layoutTo({ scrollHeight: height, clientHeight: view } = {}) {
      const before = top;
      if (Number.isFinite(height)) geom.scrollHeight = height;
      if (Number.isFinite(view)) geom.clientHeight = view;
      const after = clamp(before);
      top = after;
      if (after !== before) box.emit();
      return { before, after, dropped: before - after };
    },
  };
  box.scrollTop = scrollTop;
  return box;
}

/** 可手动驱动的帧调度器。 */
function makeRaf() {
  const queue = [];
  return {
    raf: (fn) => { queue.push(fn); },
    flush() {
      const pending = queue.splice(0, queue.length);
      for (const fn of pending) fn();
    },
    get size() { return queue.length; },
  };
}

await t('容器还没上屏时：不抛错，几何判定按「到底」处理', () => {
  const pin = createScrollPin({ getElement: () => null });
  assert.equal(pin.nearBottom(), true);
  assert.equal(pin.isPinned(), true);
  assert.doesNotThrow(() => pin.pin());
  assert.doesNotThrow(() => pin.follow());
  assert.equal(pin.attach(), false, '容器不存在时 attach 应返回 false');
});

await t('阈值边界：距底部 48px 内算贴着底，超过就算脱钩', () => {
  const box = makeBox({ scrollHeight: 2000, clientHeight: 600 });
  const pin = createScrollPin({ element: box, threshold: 48, raf: () => {} });

  box.scrollTop = 1400; // 2000 - 1400 - 600 = 0
  assert.equal(pin.nearBottom(), true);
  box.scrollTop = 1352; // 差 48
  assert.equal(pin.nearBottom(), true, '正好 48 算到底');
  box.scrollTop = 1300; // 差 100
  assert.equal(pin.nearBottom(), false, '超过阈值不算到底');
});

await t('内容比视口还短时按「到底」算，空列表不会被判成离底', () => {
  const box = makeBox({ scrollHeight: 300, clientHeight: 600, scrollTop: 0 });
  const pin = createScrollPin({ element: box });
  assert.equal(pin.nearBottom(), true);
});

await t('pin()：立即贴底，下一帧再补一次', () => {
  const box = makeBox({ scrollHeight: 2000, clientHeight: 600 });
  const raf = makeRaf();
  const pin = createScrollPin({ element: box, raf: raf.raf });

  pin.pin();
  assert.equal(box.scrollTop, 2000, 'pin() 应当即到底');
  assert.equal(raf.size, 1, '应当排一次补帧');

  box.growTo(2600); // 图片撑高
  raf.flush();
  assert.equal(box.scrollTop, 2600, '补帧要跟上撑高后的高度');
});

await t('用户往上翻之后：follow() 不再拽人', () => {
  const box = makeBox({ scrollHeight: 2000, clientHeight: 600 });
  const raf = makeRaf();
  const pin = createScrollPin({ element: box, raf: raf.raf });
  pin.attach();

  box.userScrollTo(400); // 用户翻上去看历史
  assert.equal(pin.isPinned(), false, '往上翻应脱钩');

  box.growTo(2400); // 新消息进来
  assert.equal(pin.follow(), false, '脱钩状态下不跟');
  assert.equal(box.scrollTop, 400, '视口不能被拽到底');
});

await t('只往上拖一点，即使还在阈值内也立刻脱钩（流式内容涨得比手快的情况）', () => {
  const box = makeBox({ scrollHeight: 2000, clientHeight: 600 });
  const pin = createScrollPin({ element: box, threshold: 160, raf: () => {} });
  pin.attach();

  pin.pin(); // 贴底到 2000
  box.userScrollTo(1350); // 只往上拖了 50px，离底部还有 50px
  assert.equal(pin.isPinned(), false, '方向优先：往上拖就是不想跟了');

  box.growTo(2400);
  assert.equal(pin.follow(), false, '脱钩后不再跟');
  assert.equal(box.scrollTop, 1350);
});

await t('往下翻回底部后重新挂上', () => {
  const box = makeBox({ scrollHeight: 2000, clientHeight: 600 });
  const pin = createScrollPin({ element: box, threshold: 160, raf: () => {} });
  pin.attach();

  pin.pin();
  box.userScrollTo(1000);
  assert.equal(pin.isPinned(), false);

  box.userScrollTo(1400); // 自己翻回底部
  assert.equal(pin.isPinned(), true);
});

await t('翻回底部后重新挂钩', () => {
  const box = makeBox({ scrollHeight: 2000, clientHeight: 600 });
  const pin = createScrollPin({ element: box, raf: () => {} });
  pin.attach();

  box.userScrollTo(400);
  assert.equal(pin.isPinned(), false);

  box.userScrollTo(1400); // 自己翻回底部
  assert.equal(pin.isPinned(), true, '回到阈值内应重新挂上');

  box.growTo(2400);
  assert.equal(pin.follow(), true);
  assert.equal(box.scrollTop, 2400);
});

await t('程序滚底抛出的 scroll 事件不算用户操作', () => {
  const box = makeBox({ scrollHeight: 2000, clientHeight: 600 });
  const raf = makeRaf();
  const pin = createScrollPin({ element: box, raf: raf.raf });
  pin.attach();

  pin.pin();
  // 浏览器会把这次设值补一个 scroll 事件出来
  for (const l of [...box.listeners]) l.fn({ type: 'scroll' });

  assert.equal(pin.isPinned(), true, '自己滚的不算用户翻走');
  raf.flush();
  assert.equal(box.scrollTop, 2000);
});

await t('补帧前用户已经翻走：补帧作废', () => {
  const box = makeBox({ scrollHeight: 2000, clientHeight: 600 });
  const raf = makeRaf();
  const pin = createScrollPin({ element: box, raf: raf.raf });
  pin.attach();

  pin.pin();
  box.userScrollTo(300); // 同一帧里用户往上翻
  box.growTo(2600);
  raf.flush();

  assert.equal(box.scrollTop, 300, '用户翻走之后补帧不能再拽到底');
});

await t('follow({force:true})：无视脱钩状态强行贴底（用户自己发消息）', () => {
  const box = makeBox({ scrollHeight: 2000, clientHeight: 600 });
  const pin = createScrollPin({ element: box, raf: () => {} });
  pin.attach();

  box.userScrollTo(200);
  assert.equal(pin.isPinned(), false);

  assert.equal(pin.follow({ force: true }), true);
  assert.equal(box.scrollTop, 2000, '强制跟到底');
  assert.equal(pin.isPinned(), true, '强制之后重新挂钩');
});

await t('attach() 幂等，detach() 之后不再响应滚动', () => {
  const box = makeBox();
  const pin = createScrollPin({ element: box, raf: () => {} });

  assert.equal(pin.attach(), true);
  // 一次 attach 会挂上一组监听（scroll + 手势）：数量本身不是契约，
  // 「重复 attach 不再增加」才是。
  const bound = box.listeners.length;
  assert.ok(bound >= 1, '至少要绑上 scroll');
  assert.equal(pin.attach(), true);
  assert.equal(box.listeners.length, bound, '重复 attach 不能绑出两份监听');
  assert.equal(box.listeners.filter((l) => l.type === 'scroll').length, 1, 'scroll 只能有一份');

  pin.detach();
  assert.equal(box.listeners.length, 0, 'detach 要把这一组监听全部摘掉');

  box.scrollTop = 300;
  assert.equal(pin.isPinned(), true, 'detach 之后不再跟踪');
});

await t('容器被替换（getElement 每次现取）：跟着新容器走', () => {
  const first = makeBox({ scrollHeight: 1000, clientHeight: 600 });
  const second = makeBox({ scrollHeight: 3000, clientHeight: 600 });
  let current = first;
  const pin = createScrollPin({ getElement: () => current, raf: () => {} });

  pin.pin();
  assert.equal(first.scrollTop, 1000);

  current = second;
  pin.pin();
  assert.equal(second.scrollTop, 3000, '应当滚新的容器');
});

/* ---- 布局收缩下的浏览器 clamp：不是用户意图 ---- */

await t('布局收缩把位置夹回新的底：仍然贴底（2400/600/1800 → 2100/600/1500）', () => {
  const box = makeClampedBox({ scrollHeight: 2400, clientHeight: 600 });
  const raf = makeRaf();
  const pin = createScrollPin({ element: box, threshold: 160, raf: raf.raf });
  pin.attach();

  pin.pin();
  raf.flush();
  assert.equal(box.scrollTop, 1800, '夹具：贴底之后停在 1800');

  const moved = box.layoutTo({ scrollHeight: 2100 });
  assert.deepEqual(moved, { before: 1800, after: 1500, dropped: 300 }, '夹具：浏览器把位置夹到新的最大可滚位置');

  assert.equal(pin.isPinned(), true, '没有任何手势，只是滚动范围变小了');
  assert.equal(pin.nearBottom(), true, '夹完之后本来就还在底部');

  box.layoutTo({ scrollHeight: 2400 });
  assert.equal(pin.follow(), true, '内容恢复高度后仍然跟着');
  assert.equal(box.scrollTop, 1800);
});

await t('可视高度变大同样触发 clamp，不掉跟随（clientHeight 600 → 900）', () => {
  const box = makeClampedBox({ scrollHeight: 2400, clientHeight: 600 });
  const pin = createScrollPin({ element: box, threshold: 160, raf: () => {} });
  pin.attach();
  pin.pin();
  assert.equal(box.scrollTop, 1800);

  const moved = box.layoutTo({ clientHeight: 900 });
  assert.equal(moved.after, 1500, '夹具：可视区变高，最大可滚位置降到 1500');
  assert.equal(pin.isPinned(), true, '视口高度变化也不是用户意图');
  assert.equal(pin.follow(), true);
  assert.equal(box.scrollTop, 1500);
});

await t('内容高度没变时，用户上滑 50px 仍旧立刻脱钩（clamp 规则不能吞掉手势）', () => {
  const box = makeClampedBox({ scrollHeight: 2400, clientHeight: 600 });
  const pin = createScrollPin({ element: box, threshold: 160, raf: () => {} });
  pin.attach();
  pin.pin();

  box.userScrollTo(1750);
  assert.equal(box.scrollTop, 1750, '夹具：没越过范围，不会被夹');
  assert.equal(pin.isPinned(), false, '方向优先，哪怕离底只有 50px');

  box.layoutTo({ scrollHeight: 3000 });
  assert.equal(pin.follow(), false, '脱钩以后新内容不拽人');
  assert.equal(box.scrollTop, 1750);
});

await t('已经脱钩时布局收缩不回底，也不被重新挂钩', () => {
  const box = makeClampedBox({ scrollHeight: 2400, clientHeight: 600 });
  const pin = createScrollPin({ element: box, threshold: 160, raf: () => {} });
  pin.attach();
  pin.pin();

  box.userScrollTo(1200);
  assert.equal(pin.isPinned(), false);

  const moved = box.layoutTo({ scrollHeight: 1400 });
  assert.equal(moved.after, 800, '夹具：位置被夹到 800');
  assert.equal(pin.isPinned(), false, 'clamp 只是几何变化，不能把翻历史的用户挂回去');

  box.layoutTo({ scrollHeight: 2400 });
  assert.equal(pin.follow(), false);
  assert.equal(box.scrollTop, 800, '不能被拽到底');
});

await t('clamp 之后用户再上滑：仍然脱钩', () => {
  const box = makeClampedBox({ scrollHeight: 2400, clientHeight: 600 });
  const pin = createScrollPin({ element: box, threshold: 160, raf: () => {} });
  pin.attach();
  pin.pin();

  box.layoutTo({ scrollHeight: 2100 });
  assert.equal(pin.isPinned(), true, '前一步只是 clamp');

  box.userScrollTo(1450);
  assert.equal(pin.isPinned(), false, '夹下来之后再真上滑，照样脱钩');
});

await t('clamp 不能取消 pin() 已排队的补帧（收缩→恢复→补帧仍落到新的底）', () => {
  const box = makeClampedBox({ scrollHeight: 2400, clientHeight: 600 });
  const raf = makeRaf();
  const pin = createScrollPin({ element: box, threshold: 160, raf: raf.raf });
  pin.attach();

  pin.pin(); // 2400/600 → 停在 1800，并排一帧补偿（图片 / 字体还会推高）
  assert.equal(box.scrollTop, 1800, '夹具：贴底到 1800');
  assert.equal(raf.size, 1, '夹具：补帧已排队');

  // 中间夹一次布局收缩：浏览器把位置夹到 1500，零手势。
  // 这一下不是用户滚的，不能占掉「用户动过没有」的序号。
  box.layoutTo({ scrollHeight: 2100 });
  assert.equal(box.scrollTop, 1500, '夹具：被夹到新的底');
  assert.equal(pin.isPinned(), true, '夹完仍是贴底意图');

  // 高度又恢复（变高不会产生 scroll 事件），此时补帧该落地了
  box.layoutTo({ scrollHeight: 2400 });
  raf.flush();

  assert.equal(box.scrollTop, 1800, '用户没动过，补帧不能被 clamp 作废');
  assert.equal(pin.isPinned(), true);
});

await t('用户的真上翻仍然作废补帧（clamp 例外不能放过手势）', () => {
  const box = makeClampedBox({ scrollHeight: 2400, clientHeight: 600 });
  const raf = makeRaf();
  const pin = createScrollPin({ element: box, threshold: 160, raf: raf.raf });
  pin.attach();

  pin.pin();
  box.userScrollTo(1600); // 同一帧里用户往上拖了 200px
  raf.flush();

  assert.equal(box.scrollTop, 1600, '用户翻走之后补帧不能把人拽回去');
  assert.equal(pin.isPinned(), false);
});

await t('异步 scroll 到达前内容快速撑高超阈值：只要还在 pinTarget 处就保持贴底，手势上滑仍脱钩', () => {
  const box = makeClampedBox({ scrollHeight: 1600, clientHeight: 600 });
  const pin = createScrollPin({ element: box, threshold: 160, raf: () => {} });
  pin.attach();

  pin.pin();
  assert.equal(box.scrollTop, 1000, '夹具：pinNow() 落在 1000');

  // 下一批流式 token 先把 scrollHeight 撑高 +300（大于 threshold=160），随后上一拍 pinNow 的异步 scroll 才到
  box.layoutTo({ scrollHeight: 1900 });
  box.emit();
  assert.equal(pin.isPinned(), true, 'pinTarget 处的异步 scroll 绝不可误判脱钩');
  assert.equal(pin.follow(), true, '保持贴底后 follow() 应继续跟到底');
  assert.equal(box.scrollTop, 1300);

  // 真上滑 50px（top=1250 != pinTarget=1300）必须立刻脱钩
  box.userScrollTo(1250);
  assert.equal(pin.isPinned(), false, '用户手势上滑仍立刻脱钩');
});

await t('键盘收起与内容并发增长：clientHeight 变大带来的回退保持贴底，follow 正常跟底', () => {
  const box = makeClampedBox({ scrollHeight: 1460, clientHeight: 1050 });
  const pin = createScrollPin({ element: box, threshold: 160, raf: () => {} });
  pin.attach();

  pin.pin();
  assert.equal(box.scrollTop, 410, '夹具：键盘弹起时停在 410');

  // 键盘收起 clientHeight 1050 -> 1823，同时 showPending 将 scrollHeight 推高 1460 -> 1840 (maxScroll=17)
  // 浏览器将 scrollTop 夹回 0（若先变高后或并发触发 scroll），drop=410 <= viewGrew=773
  box.layoutTo({ scrollHeight: 1840, clientHeight: 1823 });
  assert.equal(pin.isPinned(), true, '可视高度扩大额度内的回退不得误判脱钩');

  // 随后正文继续增长，follow() 必须继续贴底
  box.layoutTo({ scrollHeight: 2100, clientHeight: 1823 });
  assert.equal(pin.follow(), true);
  assert.equal(box.scrollTop, 277);
});

await t('follow() 合并下一帧补齐重排增长，并在用户上滑时作废', () => {
  const box = makeClampedBox({ scrollHeight: 2000, clientHeight: 600 });
  const raf = makeRaf();
  const pin = createScrollPin({ element: box, threshold: 160, raf: raf.raf });
  pin.attach();
  pin.pin();
  raf.flush();
  assert.equal(box.scrollTop, 1400);

  // 多次连续 follow 只合并为 1 个 rAF
  box.layoutTo({ scrollHeight: 2100 });
  assert.equal(pin.follow(), true);
  assert.equal(pin.follow(), true);
  assert.equal(raf.size, 1, '连续 follow 应合并下一帧补帧');

  // rAF 落地前公式/字体二次撑高 +120px
  box.layoutTo({ scrollHeight: 2220 });
  raf.flush();
  assert.equal(box.scrollTop, 1620, '下一帧补帧应追到新底部');

  // 若补帧前用户明确往上翻走，补帧必须作废
  box.layoutTo({ scrollHeight: 2300 });
  assert.equal(pin.follow(), true);
  box.userScrollTo(1200);
  box.layoutTo({ scrollHeight: 2450 });
  raf.flush();
  assert.equal(box.scrollTop, 1200, '用户上翻后 follow 排队的补帧绝不能拽回');
  assert.equal(pin.isPinned(), false);
});

if (bad > 0) {
  console.error(`\nFAILED (${bad} tests failed)`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
