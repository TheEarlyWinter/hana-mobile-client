/* web/pixel-bloom.js — 实时思考折叠条左侧的五花像素动画
 *
 * 只做三件事：
 *   1. 把五种花的 11×11 点阵按「萌芽 / 绽放 / 盛放 / 消退」采样成帧；
 *   2. 把帧转成只有两层 path 的 SVG（墨色轮廓 + 半透明花瓣，currentColor 跟随主题）；
 *   3. 用一个约 67ms 的自调度定时器播放，并在页面隐藏 / 失焦 / 减少动态偏好 / stop 时停表。
 *
 * 为什么不搬旧预览卡片的 requestAnimationFrame：手机上一个 15fps 的装饰不需要每帧
 * 唤醒；单个 setTimeout 自调度既够顺，也容易在 stop 之后证明「没有残留回调」。
 *
 * 播放器不读会话、正文或网络；它的全部输入只有 mount(summaryElement) 与 stop()。
 */

const GRID = 11;
/** 每朵花的周期：0.15 + 0.5 + 1.25 + 0.3 秒。 */
const PHASE_MS = Object.freeze({ bud: 150, bloom: 500, hold: 1250, fade: 300 });
export const FLOWER_CYCLE_MS = PHASE_MS.bud + PHASE_MS.bloom + PHASE_MS.hold + PHASE_MS.fade;
/** 15fps 上限；自调度一帧，不需要每个屏幕刷新都调 RAF。 */
export const FRAME_INTERVAL_MS = 67;

/** 旧卡片里的 3 层细化 = 每格 8×8 子采样，旋转后仍能取到 11×11 的离散格。 */
const SAMPLE = 8;
const NEAR_CENTER = 1.6;
const EDGE_GAIN = 1.08;
const STATIC_HOLD_MS = PHASE_MS.bud + PHASE_MS.bloom + PHASE_MS.hold * 0.55;

/** 4×4 Bayer 抖动阈值：让花瓣边缘按角度错开，避免一圈齐刷刷地出现。 */
const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

/** 俯视花转得多、侧视花几乎不转；这些参数来自旧五花实验卡。 */
const PROFILE = {
  top: { turn: 50, drift: 4, extra: 26 },
  side: { turn: 8, drift: 1.5, extra: 5 },
};

/** @typedef {'top'|'side'} BloomProfile */
/** @typedef {{id: string, name: string, profile: BloomProfile, origin: readonly [number, number], rows: readonly string[]}} Flower */

/** @type {ReadonlyArray<{id: string, name: string, profile: BloomProfile, origin: [number, number], rows: string[]}>} */
const FLOWER_SOURCE = [
  {
    id: 'plum',
    name: '梅花',
    profile: 'top',
    origin: [5, 5],
    rows: [
      '....OOO....',
      '...OLLLO...',
      '...OLLLO...',
      '.OOOOLOOOO.',
      'OLLLOCOLLLO',
      'OLLLCCCLLLO',
      '.OOOOCOOOO.',
      '..OLLOLLO..',
      '.OLLLOLLLO.',
      '.OLLO.OLLO.',
      '..OO...OO..',
    ],
  },
  {
    id: 'cherry',
    name: '樱花',
    profile: 'top',
    origin: [5, 5],
    rows: [
      '...OO.OO...',
      '..OLLOLLO..',
      '..OLLLLLO..',
      'OO.OLLLO.OO',
      'OLOOOLOOOLO',
      'OLLLOCOLLLO',
      '.OOOCCCOOO.',
      '..OLLOLLO..',
      '.OLLLOLLLO.',
      '.OLLLOLLLO.',
      '..O.O.O.O..',
    ],
  },
  {
    id: 'lotus',
    name: '莲花',
    profile: 'side',
    origin: [5, 8],
    rows: [
      '.....O.....',
      '....OLO....',
      '...OLLLO...',
      '.O.OLLLO.O.',
      'OLOOLLLOOLO',
      'OLLOLLLOLLO',
      '.OLLOLOLLO.',
      '..OLLOLLO..',
      '...OOOOO...',
      '...........',
      '...........',
    ],
  },
  {
    id: 'orchid',
    name: '兰花',
    profile: 'top',
    origin: [5, 5],
    rows: [
      '.....O.....',
      '....OLO....',
      '...OLLLO...',
      '...OLLLO...',
      'O..OLLLO..O',
      'OOO.OLO.OOO',
      'OLLOOCOOLLO',
      '.OLLCCCLLO.',
      '..OOOCOOO..',
      '....OLO....',
      '.....O.....',
    ],
  },
  {
    id: 'tulip',
    name: '郁金香',
    profile: 'side',
    origin: [5, 9],
    rows: [
      '...........',
      '..O..O..O..',
      '.OLOOLOOLO.',
      '.OLOLLLOLO.',
      '.OLOLLLOLO.',
      '.OLLLLLLLO.',
      '.OLLLLLLLO.',
      '..OLLLLLO..',
      '...OLLLO...',
      '....OOO....',
      '...........',
    ],
  },
];

const cleanRows = (rows) => rows.map((row) => row.replace(/C/g, 'O'));

/** @type {ReadonlyArray<Flower>} */
export const FLOWERS = Object.freeze(FLOWER_SOURCE.map((flower) => Object.freeze({
  id: flower.id,
  name: flower.name,
  profile: flower.profile,
  origin: /** @type {readonly [number, number]} */ (Object.freeze([flower.origin[0], flower.origin[1]])),
  rows: Object.freeze(cleanRows(flower.rows)),
})));

const clamp01 = (value) => Math.max(0, Math.min(1, value));
const easeInOutCubic = (value) => (
  value < 0.5
    ? 4 * value * value * value
    : 1 - ((-2 * value + 2) ** 3) / 2
);

/**
 * 3 层形态学细化：在离散网格上把花瓣边缘补成更圆润的轮廓。
 * 与旧预览卡的算法一致；这里只保留纯字符串运算。
 */
function refineRows(rows) {
  const height = rows.length;
  const width = rows[0].length;
  const at = (x, y) => (x < 0 || y < 0 || x >= width || y >= height ? '.' : rows[y][x]);
  const out = [];
  for (let y = 0; y < height; y += 1) {
    let lineA = '';
    let lineB = '';
    for (let x = 0; x < width; x += 1) {
      const here = at(x, y);
      const up = at(x, y - 1);
      const right = at(x + 1, y);
      const left = at(x - 1, y);
      const down = at(x, y + 1);
      lineA += left === up && up !== right && left !== down ? up : here;
      lineA += up === right && up !== left && right !== down ? right : here;
      lineB += left === down && left !== up && down !== right ? left : here;
      lineB += down === right && left !== down && up !== right ? right : here;
    }
    out.push(lineA, lineB);
  }
  return out;
}

const expandedCache = new Map();
function expandedRows(flower) {
  const cached = expandedCache.get(flower.id);
  if (cached) return cached;
  let rows = [...flower.rows];
  for (let i = 0; i < 3; i += 1) rows = refineRows(rows);
  expandedCache.set(flower.id, rows);
  return rows;
}

const radiusCache = new Map();
function radiusOf(flower) {
  const cached = radiusCache.get(flower.id);
  if (cached !== undefined) return cached;
  const [ox, oy] = flower.origin;
  let radius = 0;
  flower.rows.forEach((row, y) => {
    [...row].forEach((ch, x) => {
      if (ch !== '.') radius = Math.max(radius, Math.hypot(x - ox, y - oy));
    });
  });
  radiusCache.set(flower.id, radius);
  return radius;
}

/** 按角度采样：先细化，再在 8 倍子采样上做一次旋转，落回 10.5 的整数格。 */
const sampleCache = new Map();
function sampleRows(flower, angleDeg) {
  const angle = Math.round(angleDeg) || 0;
  const key = `${flower.id}:${angle}`;
  const cached = sampleCache.get(key);
  if (cached) return cached;

  const source = expandedRows(flower);
  const size = source.length;
  const radians = (angle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const [ox, oy] = flower.origin;
  const cx = ox + 0.5;
  const cy = oy + 0.5;
  const rows = [];
  for (let y = 0; y < GRID; y += 1) {
    let row = '';
    for (let x = 0; x < GRID; x += 1) {
      const vx = x + 0.5 - cx;
      const vy = y + 0.5 - cy;
      const turnedX = vx * cos + vy * sin;
      const turnedY = -vx * sin + vy * cos;
      const sx = Math.floor((cx + turnedX) * SAMPLE);
      const sy = Math.floor((cy + turnedY) * SAMPLE);
      row += sx < 0 || sy < 0 || sx >= size || sy >= size ? '.' : source[sy][sx];
    }
    rows.push(row);
  }
  sampleCache.set(key, rows);
  return rows;
}

/** 阶段与角度：萌芽蓄力 → 绽放回正 → 盛放轻微漂移 → 消退再转开。 */
function phaseAt(profileName, timeInCycle) {
  const profile = PROFILE[profileName] || PROFILE.top;
  if (timeInCycle < PHASE_MS.bud) {
    return { phase: 'bud', angle: -profile.turn, progress: timeInCycle / PHASE_MS.bud };
  }
  if (timeInCycle < PHASE_MS.bud + PHASE_MS.bloom) {
    const progress = (timeInCycle - PHASE_MS.bud) / PHASE_MS.bloom;
    return { phase: 'bloom', angle: -profile.turn * (1 - easeInOutCubic(progress)), progress };
  }
  if (timeInCycle < PHASE_MS.bud + PHASE_MS.bloom + PHASE_MS.hold) {
    const progress = (timeInCycle - PHASE_MS.bud - PHASE_MS.bloom) / PHASE_MS.hold;
    return { phase: 'hold', angle: profile.drift * progress, progress };
  }
  const progress = clamp01((timeInCycle - PHASE_MS.bud - PHASE_MS.bloom - PHASE_MS.hold) / PHASE_MS.fade);
  return { phase: 'fade', angle: profile.drift + profile.extra * easeInOutCubic(progress), progress };
}

/** Bayer 抖动阈值：同一格在不同阶段按角度依次露头。 */
function thresholdAt(x, y) {
  return (BAYER[y % 4][x % 4] + 0.5) / 16;
}

function pixelVisible(phase, progress, distance, dx, dy, radius, threshold) {
  switch (phase) {
    case 'bud':
      return distance <= NEAR_CENTER && progress > threshold;
    case 'bloom': {
      if (distance <= NEAR_CENTER) return true;
      const anglePart = (Math.atan2(dy, -dx) / (2 * Math.PI) + 1) % 1;
      const wanted = (0.78 * distance) / radius + 0.22 * anglePart;
      return progress * EDGE_GAIN >= wanted;
    }
    case 'hold':
      return true;
    case 'fade':
      return progress < threshold;
    default:
      return false;
  }
}

/** 按阶段把采样帧裁成当前应显示的像素。 */
function maskRows(rows, flower, phase, progress) {
  const [ox, oy] = flower.origin;
  const radius = radiusOf(flower);
  return rows.map((row, y) => {
    let out = '';
    for (let x = 0; x < row.length; x += 1) {
      const ch = row[x];
      if (ch === '.') {
        out += '.';
        continue;
      }
      const dx = x - ox;
      const dy = y - oy;
      const distance = Math.hypot(dx, dy);
      out += pixelVisible(phase, progress, distance, dx, dy, radius, thresholdAt(x, y)) ? ch : '.';
    }
    return out;
  });
}

/**
 * 取某一朵花在某个本地时刻的帧。
 * @param {number} index 0..4（超出会取模）
 * @param {number} timeMs 这一朵花的本地时间（毫秒）
 */
export function frameAt(index, timeMs) {
  const flower = FLOWERS[((Math.floor(index) % FLOWERS.length) + FLOWERS.length) % FLOWERS.length];
  const duration = Number(timeMs) || 0;
  const local = ((duration % FLOWER_CYCLE_MS) + FLOWER_CYCLE_MS) % FLOWER_CYCLE_MS;
  const { phase, angle, progress } = phaseAt(flower.profile, local);
  return {
    id: flower.id,
    name: flower.name,
    phase,
    angle,
    progress: local / FLOWER_CYCLE_MS,
    rows: maskRows(sampleRows(flower, angle), flower, phase, progress),
  };
}

/** 把一层（O 或 L）拼成一条由 1×1 方块组成的 path。 */
function pathData(rows, letter) {
  const parts = [];
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      if (row[x] === letter) parts.push(`M${x} ${y}h1v1h-1z`);
    }
  });
  return parts.join('');
}

/**
 * 一帧只产出两个 path：半透明花瓣层 + currentColor 墨色层。
 * @param {string[]} rows 11×11 的 . / O / L
 * @param {number} [size] CSS 像素
 */
export function rowsToSvg(rows, size = 18) {
  const light = pathData(rows, 'L');
  const ink = pathData(rows, 'O');
  return `<svg class="pixel-bloom-svg" viewBox="0 0 ${GRID} ${GRID}" width="${size}" height="${size}" shape-rendering="crispEdges" aria-hidden="true" focusable="false"><path class="pixel-bloom-light" fill="currentColor" fill-opacity="0.38" d="${light}"/><path class="pixel-bloom-ink" fill="currentColor" d="${ink}"/></svg>`;
}

/**
 * 播放器：每个 renderer 创建一个实例。
 *
 * mount(summary) 负责「挂图标 + 开始跑」；重复 mount 只补挂、不重开循环。
 * stop() 会摘图标、清定时器、摘掉所有监听；dispose() 之后再 mount 不会启动。
 *
 * @param {{document?: Document, window?: any}} [options]
 */
export function createPixelBloom({ document: docArg, window: winArg } = {}) {
  const doc = docArg || globalThis.document || null;
  const win = winArg || globalThis.window || globalThis;

  let host = null;
  let icon = null;
  let lightPath = null;
  let inkPath = null;
  let timer = null;
  let elapsed = 0;
  let running = false;
  let disposed = false;
  let blurred = false;

  let reducedQuery = null;
  let reduced = false;
  let reducedBound = false;
  let reducedRemove = null;

  let listenersBound = false;
  let docBound = false;
  let winBound = false;

  const setTimer = typeof win.setTimeout === 'function'
    ? (fn, ms) => win.setTimeout(fn, ms)
    : (fn, ms) => globalThis.setTimeout(fn, ms);
  const clearTimerHandle = typeof win.clearTimeout === 'function'
    ? (handle) => win.clearTimeout(handle)
    : (handle) => globalThis.clearTimeout(handle);

  function isHidden() {
    return Boolean(doc) && doc.visibilityState === 'hidden';
  }

  function clearFrameTimer() {
    if (timer === null) return;
    clearTimerHandle(timer);
    timer = null;
  }

  function paint() {
    if (!icon || !lightPath || !inkPath) return;
    const frame = reduced
      ? frameAt(0, STATIC_HOLD_MS)
      : frameAt(Math.floor(elapsed / FLOWER_CYCLE_MS), elapsed % FLOWER_CYCLE_MS);
    lightPath.setAttribute('d', pathData(frame.rows, 'L'));
    inkPath.setAttribute('d', pathData(frame.rows, 'O'));
    // 仅作调试/测试观察用：不参与布局，也不影响读屏（图标本身 aria-hidden）。
    icon.dataset.flower = frame.id;
    icon.dataset.phase = frame.phase;
  }

  function active() {
    return running && !disposed && !reduced && !blurred && !isHidden();
  }

  function schedule() {
    if (!active() || timer !== null) return;
    const handle = setTimer(tick, FRAME_INTERVAL_MS);
    // Node 测试/命令行没有浏览器事件循环：纯装饰的循环不该把进程撑活。
    // 浏览器返回数字，没有 unref；与 subagent-bar 的 ticker 同一策略。
    if (handle && typeof handle.unref === 'function') handle.unref();
    timer = handle;
  }

  function tick() {
    timer = null;
    if (!active()) return;
    elapsed += FRAME_INTERVAL_MS;
    paint();
    schedule();
  }

  function buildIcon() {
    const span = doc.createElement('span');
    span.className = 'pixel-bloom';
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = rowsToSvg([], 18);
    lightPath = span.querySelector('.pixel-bloom-light');
    inkPath = span.querySelector('.pixel-bloom-ink');
    return span;
  }

  function ensureReducedQuery() {
    if (!reducedQuery && typeof win.matchMedia === 'function') {
      reducedQuery = win.matchMedia('(prefers-reduced-motion: reduce)');
    }
    // stop 之后监理解绑，闲置期间偏好可能已经变了：每次重新激活都从当前 query 同步一次。
    if (reducedQuery) reduced = Boolean(reducedQuery.matches);
  }

  function onReducedChange(event) {
    reduced = event && typeof event.matches === 'boolean'
      ? event.matches
      : Boolean(reducedQuery && reducedQuery.matches);
    if (!running) return;
    if (reduced) {
      clearFrameTimer();
      paint();
      return;
    }
    paint();
    schedule();
  }

  function bindReduced() {
    ensureReducedQuery();
    if (!reducedQuery || reducedBound) return;
    if (typeof reducedQuery.addEventListener === 'function') {
      reducedQuery.addEventListener('change', onReducedChange);
      reducedRemove = () => reducedQuery.removeEventListener('change', onReducedChange);
    } else if (typeof reducedQuery.addListener === 'function') {
      reducedQuery.addListener(onReducedChange);
      reducedRemove = () => reducedQuery.removeListener(onReducedChange);
    } else {
      return;
    }
    reducedBound = true;
  }

  function unbindReduced() {
    if (reducedBound && typeof reducedRemove === 'function') reducedRemove();
    reducedBound = false;
    reducedRemove = null;
  }

  function onVisibilityChange() {
    if (!running) return;
    if (isHidden()) {
      clearFrameTimer();
      return;
    }
    paint();
    schedule();
  }

  function onBlur() {
    blurred = true;
    clearFrameTimer();
  }

  function onFocus() {
    blurred = false;
    if (!running) return;
    paint();
    schedule();
  }

  function bindListeners() {
    if (listenersBound) return;
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', onVisibilityChange);
      docBound = true;
    }
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('blur', onBlur);
      win.addEventListener('focus', onFocus);
      winBound = true;
    }
    bindReduced();
    listenersBound = true;
  }

  function unbindListeners() {
    if (!listenersBound) return;
    if (docBound && doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (winBound && win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('blur', onBlur);
      win.removeEventListener('focus', onFocus);
    }
    unbindReduced();
    docBound = false;
    winBound = false;
    listenersBound = false;
  }

  /**
   * 挂到摘要行并开始播放。
   * @param {Element} summary 这一轮 .turn-meta 的 <summary>
   * @returns {Element|null}
   */
  function mount(summary) {
    if (disposed || !summary || !doc) return null;
    if (!icon) icon = buildIcon();
    if (host !== summary || icon.parentNode !== summary) {
      if (icon.parentNode) icon.parentNode.removeChild(icon);
      summary.insertBefore(icon, summary.firstChild || null);
      host = summary;
    }

    const alreadyRunning = running;
    running = true;
    bindListeners();
    if (!alreadyRunning) {
      elapsed = 0;
      // 首次启动要读真实失焦态：blur 可能发生在 thinking_start 之前，
      // 而 Android WebView 的 visibilityState 仍然报 visible。
      blurred = typeof doc.hasFocus === 'function' ? !doc.hasFocus() : false;
      paint();
    }
    // 已在跑时只补挂图标，不重采样/不改 path：摘要每个 delta 都会重绘，
    // 若每次 mount 都画一帧，15fps 上限会被高频重绘突破。
    schedule();
    return icon;
  }

  /** 停掉动画：摘图标、清定时器、摘监听。可重复调用。 */
  function stop() {
    running = false;
    clearFrameTimer();
    unbindListeners();
    if (icon && icon.parentNode) icon.parentNode.removeChild(icon);
    host = null;
    blurred = false;
    elapsed = 0;
  }

  /** 释放实例；之后再 mount 不会启动。可重复调用。 */
  function dispose() {
    if (disposed) return;
    stop();
    disposed = true;
    icon = null;
    lightPath = null;
    inkPath = null;
    reducedQuery = null;
    reduced = false;
  }

  return { mount, stop, dispose };
}
