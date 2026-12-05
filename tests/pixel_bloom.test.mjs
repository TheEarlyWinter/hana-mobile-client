/* tests/pixel_bloom.test.mjs
 *
 * 纯花形与播放器资源：不碰真浏览器、不跑 RAF。
 *
 * 花形部分锁死「五花可区分、阶段推进、网格与两层像素路径」；
 * 播放器部分用可控时钟锁死「一个自调度定时器、67ms、停止后零回调、
 * blur/visibility/reduced-motion 的动态暂停与恢复、摘要重绘后幂等复挂」。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';
import {
  FLOWERS,
  FLOWER_CYCLE_MS,
  FRAME_INTERVAL_MS,
  frameAt,
  rowsToSvg,
  createPixelBloom,
} from '../web/pixel-bloom.js';

let bad = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

function signature(frame) {
  return frame.rows.join('\n');
}

t('五花：五朵、名字互不相同、网格都是 11×11 的 . / O / L', () => {
  assert.equal(FLOWERS.length, 5, '必须有五种花');
  assert.deepEqual(
    FLOWERS.map((f) => f.id),
    ['plum', 'cherry', 'lotus', 'orchid', 'tulip'],
    '花的顺序要稳定：梅、樱、莲、兰、郁',
  );
  for (const flower of FLOWERS) {
    assert.equal(flower.rows.length, 11, `${flower.id} 应有 11 行`);
    for (const row of flower.rows) {
      assert.equal(row.length, 11, `${flower.id} 的行宽应为 11`);
      assert.match(row, /^[.OL]{11}$/, `${flower.id} 只能有 . / O / L：${row}`);
    }
  }
  assert.equal(new Set(FLOWERS.map((f) => f.name)).size, 5, '五朵花要有可区分的名字');
});

t('花形：盛开时刻五朵互不相同（不是同一张图换个名字）', () => {
  const holdMs = 1100; // bud 150 + bloom 500 之后的盛放段
  const signatures = new Set();
  for (let i = 0; i < FLOWERS.length; i += 1) {
    const frame = frameAt(i, holdMs);
    assert.equal(frame.phase, 'hold', `${FLOWERS[i].id} 在 ${holdMs}ms 应处于盛放`);
    assert.equal(frame.rows.length, 11);
    assert.ok(frame.rows.some((row) => row !== '...........'), `${FLOWERS[i].id} 盛放时不该是空白`);
    signatures.add(signature(frame));
  }
  assert.equal(signatures.size, 5, '五朵花在盛放段必须两两不同');
});

t('阶段：每朵 2.2 秒，萌芽 / 绽放 / 盛放 / 消退依次推进', () => {
  assert.equal(FLOWER_CYCLE_MS, 2200, '单花周期约 2.2 秒');
  const at = (ms) => frameAt(0, ms);
  assert.equal(at(50).phase, 'bud');
  assert.equal(at(300).phase, 'bloom');
  assert.equal(at(1100).phase, 'hold');
  assert.equal(at(2100).phase, 'fade');
  assert.equal(at(2200).phase, 'bud', '跨过一整圈回到萌芽');

  const bud = at(50);
  const bloom = at(300);
  const hold = at(1100);
  const fade = at(2100);
  assert.notEqual(signature(hold), signature(bloom), '盛放与绽放的像素图不能一样');
  assert.notEqual(signature(hold), signature(fade), '盛放与消退的像素图不能一样');
  assert.ok(hold.rows.join('').length >= bud.rows.join('').length, '盛放至少要覆盖萌芽的格子');
  assert.notEqual(frameAt(0, 0).angle, frameAt(0, 1100).angle, '绽放过程中要有角度变化');
});

t('SVG：只有两层像素 path、11×11 viewBox、18px、无外部资源', () => {
  const frame = frameAt(0, 1100);
  const svg = rowsToSvg(frame.rows);
  assert.equal((svg.match(/<path\b/g) || []).length, 2, '一帧只产出两个 path');
  assert.match(svg, /viewBox="0 0 11 11"/);
  assert.match(svg, /width="18"/);
  assert.match(svg, /height="18"/);
  assert.match(svg, /shape-rendering="crispEdges"/);
  assert.match(svg, /currentColor/);
  assert.doesNotMatch(svg, /https?:|url\(|xlink:href|href=/, '不能引用外部图片或样式');
  assert.match(svg, /<path[^>]*\bd="/, 'path 上要有像素方块的 d');
});

t('播放器：一个 67ms 自调度定时器，15fps 上限，图标首帧即上屏', () => {
  const h = createHarness({ debug: false });
  const clock = makeClock();
  const bloom = createPixelBloom({ document: h.doc, window: clock.window });
  const host = h.makeNode('summary');
  host.textContent = '思考 3 秒';

  try {
    const icon = bloom.mount(host);
    assert.ok(icon, 'mount 应返回图标节点');
    assert.equal(host.querySelectorAll('.pixel-bloom').length, 1, '摘要里只有一个图标');
    assert.equal(host.firstChild, icon, '图标在摘要最左侧');
    assert.equal(host.textContent, '思考 3 秒', '挂图标不能改动摘要文字');
    assert.equal(clock.pending(), 1, '同一时刻只允许一个待执行定时器');
    assert.equal(clock.lastDelay(), 67, '帧间隔 67ms（约 15fps）');
    assert.equal(FRAME_INTERVAL_MS, 67);

    for (let i = 0; i < 40; i += 1) {
      const next = clock.next();
      assert.ok(next.fn, `第 ${i + 1} 帧应有待执行回调`);
      next.run();
      assert.ok(clock.pending() <= 1, `第 ${i + 1} 帧之后也只能有一个待执行定时器`);
    }
    assert.equal(clock.pending(), 1);
    assert.ok(icon.querySelector('.pixel-bloom-ink').getAttribute('d'), '跑了若干帧后应画出墨色层');
    assert.equal(icon.dataset.flower, 'cherry', '40 帧（约 2.68s）后轮到第二朵樱花');
  } finally {
    bloom.dispose();
  }
});

t('播放器：mount 幂等，摘要重绘（textContent 清空）后复挂同一图标且不多开循环', () => {
  const h = createHarness({ debug: false });
  const clock = makeClock();
  const bloom = createPixelBloom({ document: h.doc, window: clock.window });
  const host = h.makeNode('summary');
  host.textContent = '思考';

  try {
    const icon = bloom.mount(host);
    bloom.mount(host);
    assert.equal(host.querySelectorAll('.pixel-bloom').length, 1, '重复 mount 不复制图标');
    assert.equal(clock.pending(), 1, '重复 mount 不叠加计时器');
    assert.equal(clock.created(), 1, '第一次 mount 只排了首帧，第二次没有新开循环');

    const createdBefore = clock.created();
    const ink = icon.querySelector('.pixel-bloom-ink');
    let paints = 0;
    const setD = ink.setAttribute.bind(ink);
    ink.setAttribute = (name, value) => {
      if (name === 'd') paints += 1;
      setD(name, value);
    };
    // paintMeta 每次都是 textContent = '...'，会把图标一起清掉。
    host.textContent = '思考 6 秒';
    assert.equal(host.querySelectorAll('.pixel-bloom').length, 0, '夹具：textContent 确实清掉了图标');
    bloom.mount(host);

    assert.equal(host.querySelectorAll('.pixel-bloom').length, 1, '复挂后仍只有一个图标');
    assert.equal(host.firstChild, icon, '复挂的是同一个图标节点');
    assert.equal(host.textContent, '思考 6 秒', '复挂不能把摘要文字冲掉');
    assert.equal(clock.pending(), 1, '复挂不新增待执行定时器');
    assert.equal(clock.created(), createdBefore, '复挂不新开循环');
    assert.equal(paints, 0, '复挂不能额外绘制一帧（绘制只由 67ms tick 驱动）');

    // 下一帧仍由原定时器驱动，绘制次数只加 1。
    clock.next().run();
    assert.equal(paints, 1, '复挂后的绘制应来自下一个 tick，而不是 mount 本身');
  } finally {
    bloom.dispose();
  }
});

t('播放器：stop 移除图标、释放监听与计时器；陈旧回调不再续命', () => {
  const h = createHarness({ debug: false });
  const docListeners = trackDocument(h.doc);
  const clock = makeClock();
  const bloom = createPixelBloom({ document: h.doc, window: clock.window });
  const host = h.makeNode('summary');
  host.textContent = '思考';

  const icon = bloom.mount(host);
  const stale = clock.next();
  const createdBefore = clock.created();

  bloom.stop();
  assert.equal(clock.pending(), 0, 'stop 之后没有待执行定时器');
  assert.equal(icon.parentNode, null, 'stop 要把图标从摘要上摘掉');
  assert.equal(host.querySelectorAll('.pixel-bloom').length, 0);
  assert.equal(clock.windowListeners('blur'), 0, 'stop 要摘掉 window 监听');
  assert.equal(clock.windowListeners('focus'), 0);
  assert.equal(docListeners.count('visibilitychange'), 0, 'stop 要摘掉 visibility 监听');

  // 模拟清除瞬间已经排队、又晚一步执行的回调：不得再画、也不得再排下一帧。
  stale.fn();
  assert.equal(clock.pending(), 0, '陈旧回调不能续命');
  assert.equal(clock.created(), createdBefore, '陈旧回调不能新增定时器');

  bloom.stop();
  assert.equal(clock.pending(), 0, 'stop 幂等');
});

t('播放器：dispose 幂等，dispose 之后 mount 不再启动', () => {
  const h = createHarness({ debug: false });
  const clock = makeClock();
  const bloom = createPixelBloom({ document: h.doc, window: clock.window });
  const host = h.makeNode('summary');

  bloom.dispose();
  assert.doesNotThrow(() => bloom.dispose(), 'dispose 可重复调用');
  const icon = bloom.mount(host);
  assert.equal(icon, null, 'dispose 后 mount 应直接拒绝');
  assert.equal(clock.pending(), 0);
  assert.equal(host.querySelectorAll('.pixel-bloom').length, 0);
});

t('播放器：blur 停、focus 仅在仍活动时恢复；hidden 同理', () => {
  const h = createHarness({ debug: false });
  const clock = makeClock();
  const bloom = createPixelBloom({ document: h.doc, window: clock.window });
  const host = h.makeNode('summary');

  try {
    bloom.mount(host);
    assert.equal(clock.pending(), 1);

    const stale = clock.savedLast();
    clock.fire('blur');
    assert.equal(clock.pending(), 0, 'blur（Android WebView 可能只发这个）必须停表');
    stale.fn();
    assert.equal(clock.pending(), 0, 'blur 期间陈旧回调不能恢复循环');

    clock.fire('focus');
    assert.equal(clock.pending(), 1, '思考仍在进行时，focus 恢复');

    h.doc.visibilityState = 'hidden';
    h.fireDocument('visibilitychange');
    assert.equal(clock.pending(), 0, 'hidden 停表');

    h.doc.visibilityState = 'visible';
    h.fireDocument('visibilitychange');
    assert.equal(clock.pending(), 1, 'visible 且思考仍在进行时恢复');

    bloom.stop();
    clock.fire('focus');
    assert.equal(clock.pending(), 0, 'stop 之后 focus 不能再启动循环');
  } finally {
    bloom.dispose();
  }
});

t('播放器：启动前已经失焦时不排表，focus 后才开始', () => {
  const h = createHarness({ debug: false });
  h.doc.hasFocus = () => false;
  const clock = makeClock();
  const bloom = createPixelBloom({ document: h.doc, window: clock.window });
  const host = h.makeNode('summary');

  try {
    bloom.mount(host);
    assert.equal(clock.pending(), 0, '失焦时收到思考事件不能启动计时器（WebView 可能仍报 visible）');
    assert.equal(host.querySelectorAll('.pixel-bloom').length, 1, '图标可以先挂上，但不要动');

    clock.fire('focus');
    assert.equal(clock.pending(), 1, 'focus 之后才起表');
  } finally {
    bloom.dispose();
  }
});

t('播放器：stop 期间偏好改为减少动态，下一次 mount 会读新值', () => {
  const h = createHarness({ debug: false });
  const clock = makeClock();
  const bloom = createPixelBloom({ document: h.doc, window: clock.window });
  const host = h.makeNode('summary');

  try {
    clock.setReduced(true);
    bloom.mount(host);
    assert.equal(clock.pending(), 0, '减少动态下不排周期回调');

    bloom.stop();
    clock.setReduced(false); // stop 已解绑监听，这里不会触发回调
    bloom.mount(host);
    assert.equal(clock.pending(), 1, '重新 mount 必须读取当前的 prefers-reduced-motion，而不是缓存的旧值');
  } finally {
    bloom.dispose();
  }
});

t('播放器：reduced-motion 静态盛开、零周期回调；偏好动态变化立即同步', () => {
  const h = createHarness({ debug: false });
  const clock = makeClock();
  const bloom = createPixelBloom({ document: h.doc, window: clock.window });
  const host = h.makeNode('summary');

  try {
    clock.setReduced(true);
    const icon = bloom.mount(host);
    assert.equal(clock.pending(), 0, '减少动态偏好下不排周期回调');
    assert.equal(icon.dataset.phase, 'hold', '静态图应是盛开相');
    assert.ok(icon.querySelector('.pixel-bloom-ink').getAttribute('d'), '静态图也要有像素');

    clock.setReduced(false);
    assert.equal(clock.pending(), 1, '偏好改回后恢复动画');

    clock.setReduced(true);
    assert.equal(clock.pending(), 0, '偏好改成减少动态后立即停表');
    assert.equal(icon.dataset.phase, 'hold', '停表后停在静态盛开图');

    bloom.stop();
    assert.equal(clock.reducedListeners(), 0, 'stop 要摘掉偏好监听');
  } finally {
    bloom.dispose();
  }
});

/* ------------------------------ 可控时钟 ------------------------------ */

function makeClock() {
  const tasks = new Map();
  const delays = [];
  const windowListeners = new Map();
  const mqListeners = [];
  let seq = 0;
  let lastId = null;

  const mq = {
    matches: false,
    addEventListener(type, fn) {
      if (type === 'change') mqListeners.push(fn);
    },
    removeEventListener(type, fn) {
      if (type !== 'change') return;
      const index = mqListeners.indexOf(fn);
      if (index !== -1) mqListeners.splice(index, 1);
    },
  };

  const win = {
    setTimeout(fn, ms) {
      seq += 1;
      const id = seq;
      tasks.set(id, fn);
      delays.push(ms);
      lastId = id;
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!windowListeners.has(type)) return;
      windowListeners.set(type, windowListeners.get(type).filter((f) => f !== fn));
    },
    matchMedia(query) {
      assert.equal(query, '(prefers-reduced-motion: reduce)');
      return mq;
    },
  };

  return {
    window: win,
    pending: () => tasks.size,
    created: () => delays.length,
    lastDelay: () => delays[delays.length - 1],
    next() {
      const entry = tasks.entries().next().value;
      if (!entry) return { id: null, fn: null, run() {} };
      const [id, fn] = entry;
      return {
        id,
        fn,
        run() {
          tasks.delete(id);
          fn();
        },
      };
    },
    /** 取最近一次排过的回调，但不从待执行表里删（模拟 stop 之后才跑起来的旧回调）。 */
    savedLast() {
      assert.ok(lastId != null, '夹具：还没有排过定时器');
      const fn = tasks.get(lastId) || (() => {});
      return { fn };
    },
    fire(type) {
      for (const fn of [...(windowListeners.get(type) || [])]) fn({ type });
    },
    windowListeners: (type) => (windowListeners.get(type) || []).length,
    reducedListeners: () => mqListeners.length,
    setReduced(value) {
      mq.matches = Boolean(value);
      for (const fn of [...mqListeners]) fn({ matches: mq.matches });
    },
  };
}

/** 给夹具 document 的 visibility 监听记账：stop 必须把它摘掉。 */
function trackDocument(doc) {
  const listeners = new Map();
  const add = doc.addEventListener.bind(doc);
  const remove = doc.removeEventListener.bind(doc);
  doc.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
    add(type, fn);
  };
  doc.removeEventListener = (type, fn) => {
    if (listeners.has(type)) listeners.set(type, listeners.get(type).filter((f) => f !== fn));
    remove(type, fn);
  };
  return { count: (type) => (listeners.get(type) || []).length };
}

if (bad > 0) {
  console.error(`\nFAILED: ${bad} tests failed.`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
