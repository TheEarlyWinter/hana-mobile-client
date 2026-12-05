#!/usr/bin/env node
/*
 * scripts/devtools/bench-history.mjs — 合成长历史的本地测量（手动运行，不进全量测试）
 *
 * 要回答的问题：消息区在 100 / 500 / 1200 个「用户+助手」对话对（200 / 1000 / 2400 条消息块）
 * 时，前插一页更早历史的耗时、滚动帧间隔、DOM 节点数与 JS 堆各是多少，值不值得做虚拟列表。
 *
 * 口径（决定这份数据能被当成什么、不能当成什么）：
 *   - 页面用**真实** web/chat-renderer.js 的 createChatRenderer、真实
 *     web/history-pagination-view.js 的 createHistoryPaginationView、真实 createRendererState，
 *     样式是 scripts/build-web.mjs 登记的整套生产 CSS（第一层暖纸主题 + style.css + … + dark.css）。
 *     夹具自己只提供壳、合成文本与身份/头像的固定回调，不手搓 .turn。
 *   - 每页 25 对 = 50 条消息块（与生产分页一致）；首屏渲染最新一页，然后**从末页往前走**，
 *     逐页 beginHistoryPage({preserveLiveTurn:true}) → view.beginPrepend() → renderEntry…
 *     → renderer.endHistoryPage() → view.endPrepend()，顺序与 web/conversation-controller.js
 *     的 renderHistoryPage 相同。
 *   - 合成文本固定可复现：普通段落 + 列表 + 围栏代码块。不读真实会话、不连网关、不发消息。
 *   - domNodes / documents 来自 CDP Memory.getDOMCounters（整页节点计数），不是
 *     querySelectorAll('*') 的元素数。
 *   - jsHeapUsedBytes 来自 Runtime.getHeapUsage，不强制 GC：含未回收的垃圾，不等于总 RSS，
 *     阶段之间不保证单调。
 *   - prependMs = 单页前插的同步 JS + 真实锚点补偿布局耗时（endPrepend 自己会量锚点）。
 *   - scrollFrameMs = 滚动手势期间页面 rAF 帧间隔的分位数；over32ms 是 >32ms 的帧数。
 *   - inputDispatchMs = 固定 textarea 上「input 事件 → 下一帧 rAF」的间隔（代理值）；
 *     inputCdpRoundTripMs 是 CDP Input.insertText 的往返。两者都不是键盘事件真实排队，
 *     也不是 IME 组合输入延迟。
 *   - 缺浏览器、缺样本、阶段没跑完：一律 null + 原因，绝不填 0，也绝不打印 PASS。
 *
 * 隔离与清理：本机 loopback 静态服务 + 随机调试端口 + 本次新建的临时 profile；结束时只
 * Browser.close 再必要时 kill 自己启动的那个进程，不按名字杀、不递归删。run 目录与 profile
 * 全部保留，方便复核。
 *
 * 用法：
 *   node scripts/devtools/bench-history.mjs [--stages 100,500,1200] [--deadline-ms 900000]
 *                                          [--input-samples 12] [--out <目录>] [--browser <路径>]
 *   node scripts/devtools/bench-history.mjs --help
 *
 * 默认 100/500/1200 是完整采样，请在别的重测试（A/B 的浏览器夹具）停下后独占运行。
 * 只想验证管线时用 --stages 2,4,6 这类小样本。
 */

/* ------------------------------------------------------------------ 常量与口径 */

export const SCHEMA_VERSION = 1;
/** 生产分页大小：一页 25 个对话对。 */
export const PAGE_PAIRS = 25;
/** 一页的消息块数：每对 = 1 条 user + 1 条 assistant。 */
export const PAGE_MESSAGES = PAGE_PAIRS * 2;
export const DEFAULT_STAGES = [100, 500, 1200];
/** 单阶段对数上限：再大就不是「手机长历史」而是压力测试了，内存与时长都不可控。 */
export const MAX_STAGE_PAIRS = 20_000;
export const DEFAULT_DEADLINE_MS = 15 * 60_000;
export const MAX_DEADLINE_MS = 6 * 60 * 60_000;
export const DEFAULT_INPUT_SAMPLES = 12;
export const MAX_INPUT_SAMPLES = 200;
export const VIEWPORT = Object.freeze({ width: 411, height: 844, deviceScaleFactor: 2.625, mobile: true });
/** 滚动测量：脚本每帧写一次 scrollTop，写多少帧、走多远。 */
export const SCROLL_FRAMES = 30;
export const SCROLL_STRIDE_PX = 64;
/** 一帧超过多少毫秒算「卡」（60Hz 两帧）。 */
export const SLOW_FRAME_MS = 32;

const BASE_TIMESTAMP_MS = Date.parse('2026-01-01T00:00:00.000Z');
const STAGE_DEADLINE_CODE = 3;

export class BenchUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BenchUsageError';
  }
}

/* ------------------------------------------------------------------ CLI */

export const HELP_TEXT = [
  '合成长历史测量（真实 chat-renderer + 真实 history-pagination-view + 生产 CSS）',
  '',
  '用法：',
  '  node scripts/devtools/bench-history.mjs [选项]',
  '',
  '选项：',
  `  --stages <a,b,c>      阶段对话对数，严格递增的正整数，默认 ${DEFAULT_STAGES.join(',')}`,
  `                        （对应 ${DEFAULT_STAGES.map((pairs) => pairs * 2).join('/')} 条消息块）`,
  `  --deadline-ms <n>     整轮总时限（毫秒），默认 ${DEFAULT_DEADLINE_MS}；超时把没跑完的阶段标 null 并退出 3`,
  `  --input-samples <n>   每阶段固定 textarea 输入采样次数，默认 ${DEFAULT_INPUT_SAMPLES}`,
  '  --out <dir>           run 目录的父目录，默认 tests/artifacts/bench-history',
  '  --browser <path>      Chromium 内核可执行文件；默认查 CHROME_PATH 与常见 Chrome/Edge 安装位置',
  '  --help                显示本说明',
  '',
  '退出码：0 = 全部阶段量到；2 = 用法错误或找不到浏览器（未测）；3 = 总时限用尽；5 = 夹具/测量异常。',
  '每页 25 个对话对 = 50 条消息块；页面按真实生产顺序从最新一页往更早前插。',
  '不是 Android WebView 的性能验收，也不发真实消息。',
].join('\n');

function parsePositiveInt(flag, raw, max) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new BenchUsageError(`${flag} 只接受十进制正整数，收到「${raw}」`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BenchUsageError(`${flag} 必须是正整数，收到 ${value}`);
  }
  if (value > max) {
    throw new BenchUsageError(`${flag} 最多 ${max}，收到 ${value}`);
  }
  return value;
}

/** `100,500,1200` → 严格递增的正整数数组。 */
export function parseStageList(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new BenchUsageError(`--stages 需要一串严格递增的正整数，例如 ${DEFAULT_STAGES.join(',')}`);
  }
  const parts = raw.split(',').map((part) => part.trim());
  const values = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      throw new BenchUsageError(`--stages 只接受十进制正整数，收到「${part}」`);
    }
    const value = Number(part);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new BenchUsageError(`--stages 只接受正整数，收到 ${part}`);
    }
    if (value > MAX_STAGE_PAIRS) {
      throw new BenchUsageError(`--stages 单阶段最多 ${MAX_STAGE_PAIRS} 对，收到 ${value}；再大就该换压测了`);
    }
    values.push(value);
  }
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] <= values[i - 1]) {
      throw new BenchUsageError(`--stages 必须严格递增（收到 ${values.join(',')}）`);
    }
  }
  return values;
}

export function parseOptions(argv) {
  const options = {
    help: false,
    stages: [...DEFAULT_STAGES],
    deadlineMs: DEFAULT_DEADLINE_MS,
    inputSamples: DEFAULT_INPUT_SAMPLES,
    outDir: null,
    browser: null,
  };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--stages' || arg === '--deadline-ms' || arg === '--input-samples' || arg === '--out' || arg === '--browser') {
      const value = list[i + 1];
      if (value === undefined || String(value).startsWith('--')) {
        throw new BenchUsageError(`${arg} 需要一个参数值`);
      }
      i += 1;
      if (arg === '--stages') options.stages = parseStageList(value);
      else if (arg === '--deadline-ms') options.deadlineMs = parsePositiveInt(arg, value, MAX_DEADLINE_MS);
      else if (arg === '--input-samples') options.inputSamples = parsePositiveInt(arg, value, MAX_INPUT_SAMPLES);
      else if (arg === '--out') options.outDir = String(value);
      else options.browser = String(value);
      continue;
    }
    throw new BenchUsageError(`不认识的参数：${arg}（用 --help 看用法）`);
  }
  return options;
}

/* ------------------------------------------------------------------ 生产样式表 */

/**
 * 从 scripts/build-web.mjs 的 `export const STYLES = [...]` 里取出生产层叠顺序。
 * 不去 import 它（那边顶层 import esbuild，浏览器端加载不了），但也不许另抄一份：
 * 抄一份就会悄悄跑偏。解析失败必须报错，不能默默退成「随便两份 CSS」。
 */
export function parseStyleList(source) {
  const text = String(source || '');
  const match = /export\s+const\s+STYLES\s*=\s*\[([\s\S]*?)\];/.exec(text);
  if (!match) {
    throw new Error('无法从 scripts/build-web.mjs 解析 STYLES 列表：基准必须用整套生产 CSS');
  }
  const styles = [];
  const literal = /'([^']+)'|"([^"]+)"/g;
  let hit = literal.exec(match[1]);
  while (hit) {
    styles.push(hit[1] || hit[2]);
    hit = literal.exec(match[1]);
  }
  if (styles.length < 2) {
    throw new Error('scripts/build-web.mjs 的 STYLES 列表解析结果不合理（少于 2 份样式表）');
  }
  return styles;
}

/* ------------------------------------------------------------------ 合成内容 */

/**
 * 第 index 个对话对（从 0 开始）的固定文本。
 * 只有普通段落、列表和围栏代码块——刻意不含图片、卡片、公式、附件与工具调用，
 * 因为那些会引入异步内容，把「前插一页要多久」变成「等资源多久」。
 */
export function syntheticPair(index) {
  const n = index + 1;
  const userText = `第 ${n} 轮追问：把「观测窗口 ${n}」这段结论重新过一遍，`
    + '重点看前提有没有被破坏、采样是否还一致，并按条目列出需要复核的地方。';
  const assistantText = [
    `第 ${n} 轮回答：这段结论依赖三个前提，任意一条不成立都要重新估计。`,
    '',
    `- 输入分布与采样时一致（窗口 ${n}）`,
    '- 缓存窗口内的状态没有被并发写入破坏',
    '- 下游消费者按约定顺序读取',
    '',
    '```js',
    `const windowIndex = ${n};`,
    "const assumptions = ['sampled', 'consistent', 'ordered'];",
    'assumptions.forEach((name) => record(name, windowIndex));',
    '```',
    '',
    '三者同时偏一点点，误差就会在长链路上被放大，所以这里把每一步的观测值和假设都写下来，'
      + '便于回看时判断当时到底卡在哪一环。这一段故意写得像真实回答：先给结论，再摊开前提，'
      + '最后留下可复核的代码片段。',
  ].join('\n');
  return { userText, assistantText, chars: userText.length + assistantText.length };
}

/** 一段对话对 → 两条消息块（user 在前、assistant 在后），形状与宿主历史一致。 */
export function entriesForPage(pairStart, pairEnd) {
  const entries = [];
  for (let index = pairStart; index < pairEnd; index += 1) {
    const pair = syntheticPair(index);
    entries.push({
      id: `m${index * 2}`,
      role: 'user',
      content: pair.userText,
      timestamp: new Date(BASE_TIMESTAMP_MS + index * 60_000).toISOString(),
    });
    entries.push({
      id: `m${index * 2 + 1}`,
      role: 'assistant',
      content: pair.assistantText,
      timestamp: new Date(BASE_TIMESTAMP_MS + index * 60_000 + 30_000).toISOString(),
    });
  }
  return entries;
}

/** 区间内合成文本的字符数（阶段报告里的 textChars）。 */
export function textCharsFor(pairStart, pairEnd) {
  let total = 0;
  for (let index = pairStart; index < pairEnd; index += 1) total += syntheticPair(index).chars;
  return total;
}

/* ------------------------------------------------------------------ 分页计划 */

/** 首屏（数据集最新一页）：不足一页就是整段。targetPairs 是本阶段要加载多少对。 */
export function initialPageFor(totalPairs, targetPairs) {
  const target = Number.isFinite(targetPairs) ? Math.min(targetPairs, totalPairs) : totalPairs;
  const count = Math.min(PAGE_PAIRS, target);
  return { pairStart: Math.max(0, totalPairs - count), pairEnd: totalPairs, pairs: count };
}

/**
 * 还需要前插的页：从「紧挨着已有内容的那一页」往更早排。
 *   - totalPairs：数据集总对数，所有阶段共用同一份（绝对索引不能因为阶段变大而漂移）
 *   - loadedPairs：屏上已有多少对（从最新一端数）
 *   - targetPairs：本阶段要加载到多少对，默认就是整个数据集
 */
export function pagePlan({ totalPairs, loadedPairs, targetPairs }) {
  const target = Number.isFinite(targetPairs) ? Math.min(targetPairs, totalPairs) : totalPairs;
  const missing = Math.max(0, target - loadedPairs);
  if (missing === 0) return [];
  const floor = totalPairs - target;
  let cursor = totalPairs - loadedPairs;
  const pages = [];
  while (cursor > floor) {
    const start = Math.max(floor, cursor - PAGE_PAIRS);
    pages.push({ pairStart: start, pairEnd: cursor, pairs: cursor - start });
    cursor = start;
  }
  return pages;
}

/* ------------------------------------------------------------------ 统计 */

function round2(value) {
  return Math.round(value * 100) / 100;
}

/** 线性插值分位数（与 numpy 默认一致），调用前已排序。 */
function quantileSorted(sorted, p) {
  if (sorted.length === 1) return sorted[0];
  const position = (sorted.length - 1) * p;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

/**
 * 毫秒样本 → {p50,p95,p99,over32ms,n}。
 * 空样本返回 null（不是 0）：没量到和「量到 0ms」是两件事。
 */
export function msStats(samples) {
  if (!Array.isArray(samples)) return null;
  const values = samples.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  if (values.length === 0) return null;
  return {
    p50: round2(quantileSorted(values, 0.5)),
    p95: round2(quantileSorted(values, 0.95)),
    p99: round2(quantileSorted(values, 0.99)),
    over32ms: values.filter((value) => value > SLOW_FRAME_MS).length,
    n: values.length,
  };
}

/* ------------------------------------------------------------------ 报告 */

export const CAVEATS = Object.freeze([
  '这是桌面 Chromium（headless）在 411x844 移动视口 / DPR 2.625 下的测量，不是 Android WebView，也不是完整 App；手机上的真实耗时必须另测。',
  '历史内容全部是固定生成的合成文本（普通段落 + 列表 + 围栏代码块），不含图片、卡片、附件、子代理、工具调用与流式生成；已知的 90 万字符单条超长消息也不在本轮覆盖范围内。',
  'jsHeapUsedBytes 来自 Runtime.getHeapUsage，不强制 GC：含尚未回收的垃圾，不等于整机 RSS，阶段之间不保证单调增长。',
  'domNodes / documents 来自 CDP Memory.getDOMCounters 的整页节点计数（含尚未回收的脱离节点，不是 querySelectorAll("*") 的元素数）；documents 会随浏览器内部页不同而变化（本会话见过 1 与 4），跳 run 比较前先看 documents 是否一致，并参照同一条里的 counts（.turn / .md-p / .md-code）校对。',
  'inputDispatchMs 是固定 textarea 上「input 事件 → 下一帧 rAF」的代理值，inputCdpRoundTripMs 是 CDP Input.insertText 往返（含 8ms 轮询粒度，是上界）；两者都不是键盘事件真实排队，也不是 IME 组合输入延迟。',
  'scrollFrameMs 是滚动期间页面 rAF 帧间隔的分位数（over32ms 为 >32ms 帧数），滚动由页面脚本每帧写 scrollTop 驱动：每帧都真的在滚，但它是脚本滚动，不是手指滑动，也不覆盖手指触控/键盘输入管线。headless 下帧由合成器 BeginFrame 驱动，与真机 GPU 合成路径不同，只能看相对量级。',
  '身份与头像回调是固定占位（不发网络请求），也没有接入宿主顶栏与输入岛；消息容器可用高度约等于整个视口。',
  '离屏轮次沿用生产 content-visibility / contain-intrinsic-size，不对它们读几何；prependMs 只含该页的同步 renderEntry 与 endPrepend 锚点补偿，随后生产默认 1200ms 的 settle 补偿窗口是单独等待的、不计入 prependMs，也不含网络时延与用户点击。',
  '容器高度只在阶段边界与滚动采样边界读取（滚动帧内不读高度，也不扫描离屏轮次的矩形）；页间等待生产默认 settleMs 补偿窗口结束后才继续，避免上一页的采样污染下一页。',
  '阶段 1 的 initialRenderMs 含页面首次渲染的样式/脚本预热，不能当作稳定态首屏成本；scrollFrameMs 在 60Hz 上限下 16.7ms 就是节流值，看不出更快的帧。',
]);

/**
 * 一个阶段的原始测量 → 报告里的一条记录。
 * 任何没量到的指标都是 null，并在 missing 里留下人能读懂的原因。
 */
export function buildStageRecord(raw) {
  const input = raw || {};
  const pages = input.pages || { loaded: 0, prepended: 0 };
  const record = {
    rounds: input.rounds ?? null,
    messageBlocks: input.messageBlocks ?? null,
    textChars: input.textChars ?? null,
    pages: { loaded: pages.loaded ?? 0, prepended: pages.prepended ?? 0 },
    viewport: { ...VIEWPORT },
    initialRenderMs: Number.isFinite(input.initialRenderMs) ? round2(input.initialRenderMs) : null,
    prependMs: msStats(input.prependSamples),
    domNodes: null,
    documents: null,
    jsEventListeners: null,
    jsHeapUsedBytes: null,
    jsHeapTotalBytes: null,
    scrollFrameMs: null,
    scrollDistancePx: null,
    inputDispatchMs: null,
    inputCdpRoundTripMs: null,
    counts: input.counts && typeof input.counts === 'object' ? input.counts : null,
    missing: {},
  };
  const missing = record.missing;

  if (record.prependMs === null) {
    missing.prependMs = input.prependError || '本阶段没有成功完成任何一页前插，没有可统计样本';
  }
  if (record.initialRenderMs === null) {
    missing.initialRenderMs = input.initialRenderError || '本阶段没有渲染首屏（阶段是接着上一阶段前插的）';
  }

  const dom = input.dom;
  if (dom && Number.isFinite(dom.nodes)) {
    record.domNodes = dom.nodes;
    record.documents = Number.isFinite(dom.documents) ? dom.documents : null;
    record.jsEventListeners = Number.isFinite(dom.jsEventListeners) ? dom.jsEventListeners : null;
    if (record.documents === null) missing.documents = 'Memory.getDOMCounters 没有返回 documents';
  } else {
    missing.domNodes = input.domError || 'Memory.getDOMCounters 没有返回节点计数';
    missing.documents = input.domError || 'Memory.getDOMCounters 没有返回 documents';
  }

  const heap = input.heap;
  if (heap && Number.isFinite(heap.usedSize)) {
    record.jsHeapUsedBytes = heap.usedSize;
    record.jsHeapTotalBytes = Number.isFinite(heap.totalSize) ? heap.totalSize : null;
  } else {
    missing.jsHeapUsedBytes = input.heapError || 'Runtime.getHeapUsage 没有返回结果';
  }

  const scroll = input.scroll;
  if (scroll && Array.isArray(scroll.frames) && scroll.frames.length > 0) {
    record.scrollFrameMs = msStats(scroll.frames);
    record.scrollDistancePx = Number.isFinite(scroll.distancePx) ? scroll.distancePx : null;
    if (record.scrollDistancePx === null) missing.scrollDistancePx = '滚动输入没有回传位移';
    else if (record.scrollDistancePx === 0) missing.scrollDistancePx = '滚动手势没有改变 scrollTop';
  } else {
    missing.scrollFrameMs = input.scrollError || '滚动期间没有采到任何 rAF 帧';
  }

  const inputSamples = input.input;
  if (inputSamples && Array.isArray(inputSamples.frames) && inputSamples.frames.length > 0) {
    record.inputDispatchMs = msStats(inputSamples.frames);
  } else {
    missing.inputDispatchMs = input.inputError || '没有成功的输入采样';
  }
  if (inputSamples && Array.isArray(inputSamples.rtt) && inputSamples.rtt.length > 0) {
    record.inputCdpRoundTripMs = msStats(inputSamples.rtt);
  } else {
    missing.inputCdpRoundTripMs = input.inputError || '没有成功的 CDP 输入往返';
  }

  if (record.counts === null) missing.counts = input.countsError || '阶段边界没有取到节点与滚动高度计数';
  return record;
}

export function buildReport({
  environment,
  stageRecords = [],
  caveats = CAVEATS,
  startedAt = null,
  finishedAt = null,
  options = null,
  run = null,
}) {
  const chosen = options || {};
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: 'hana-mobile-history-benchmark',
    generatedAt: new Date().toISOString(),
    startedAt,
    finishedAt,
    environment: environment || null,
    plan: {
      stages: Array.isArray(chosen.stages) ? chosen.stages : [...DEFAULT_STAGES],
      pagePairs: PAGE_PAIRS,
      pageMessages: PAGE_MESSAGES,
      deadlineMs: chosen.deadlineMs ?? null,
      inputSamples: chosen.inputSamples ?? null,
      scrollFrames: SCROLL_FRAMES,
      scrollStridePx: SCROLL_STRIDE_PX,
    },
    stages: stageRecords,
    caveats: [...caveats],
    run: run || null,
  };
}

/* ------------------------------------------------------------------ 夹具页面 */

/**
 * 页面用的生产层叠顺序（与 scripts/build-web.mjs 的 STYLES 逐项一致）。
 * 这份常量是给人读的“到底跑了哪套 CSS”，运行时仍会重新解析 build-web.mjs 并**核对**；
 * 两边不相同时直接失败，不默默地拿两套不同的样式去量。契约测试也钉住它。
 */
export const STYLE_FILES = Object.freeze([
  'themes/warm-paper.css',
  'style.css',
  'home.css',
  'workspace.css',
  'action-confirmation.css',
  'settings.css',
  'session-actions.css',
  'message-actions.css',
  'casual.css',
  'casual-stickers.css',
  'casual-call.css',
  'card-height.css',
  'code-copy.css',
  'lightbox.css',
  'code-folder-picker.css',
  'code-panel.css',
  'connection-banner.css',
  'pending-state.css',
  'pixel-bloom.css',
  'feed/feed.css',
  'subagent-sheet.css',
  'xlsx-preview.css',
  'pptx-preview.css',
  'pdf-preview.css',
  'toast.css',
  'diagnostics.css',
  'skill-picker.css',
  'model-picker.css',
  'session-controls.css',
  'tool-approval.css',
  'session-export.css',
  'activity.css',
  'slash-commands.css',
  'governance-panel.css',
  'math.css',
  'session-branches.css',
  'themes/dark.css',
]);

/** 页面壳：与 web/index.html 的消息区同构（.view > .transcript + #composer）。 */
export function FIXTURE_HTML(styleFiles) {
  const list = Array.isArray(styleFiles) && styleFiles.length ? styleFiles : STYLE_FILES;
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">',
    '<title>hana history benchmark</title>',
    '<link rel="stylesheet" href="/styles/app.css">',
    '<style>#bench-note{position:fixed;left:0;bottom:0;font:10px/1.2 monospace;color:#999;z-index:9}</style>',
    '</head><body>',
    '<div class="paper-layer" aria-hidden="true"></div>',
    '<main id="view-chat" class="view">',
    '<div id="transcript" class="transcript"></div>',
    '<div id="composer" class="composer-area">',
    '<div class="composer-card">',
    '<textarea id="bench-input" class="composer-input" rows="1" placeholder="输入代理：只量事件到下一帧"></textarea>',
    '</div>',
    '</div>',
    '</main>',
    '<div id="bench-note">' + list.length + ' 份生产样式</div>',
    '<script type="module" src="/fixture.js"></script>',
    '</body></html>',
  ].join('\n');
}

/*
 * 页面脚本：只搭壳，消息一律走真实渲染器与真实分页视图。
 * 这里刻意不用 backtick / 模板字符串，避免和外层模板打架。
 */
export const FIXTURE_SCRIPT = `
import { createChatRenderer } from '/chat-renderer.js';
import { createHistoryPaginationView } from '/history-pagination-view.js';
import { createRendererState } from '/renderer-state.js';
import { installCodeCopy } from '/code-copy.js';
import { hydrateMath } from '/math-hydrator.js';
import { entriesForPage } from '/bench-history.mjs';

const box = document.getElementById('transcript');
const inputEl = document.getElementById('bench-input');
const SESSION_FILES = [];

/* 历史控制带：与生产一致地挂在 #transcript 里（有更早历史时可见）。 */
const view = createHistoryPaginationView({
  document,
  container: box,
  onLoadOlder: () => {},
});

/* 身份与头像：固定值，不发网络请求。 */
const appState = {
  session: { agentName: 'Hana', agentId: 'bench-agent' },
  principal: { id: 'bench-principal' },
  agentName: 'Hana',
  userName: '测量用户',
  currentAgent: { id: 'bench-agent' },
};

function paintAvatar(node, options) {
  if (!node) return;
  const label = options && options.fallback ? String(options.fallback) : '';
  node.textContent = label ? label.slice(0, 1) : '';
}

const codeCopy = installCodeCopy({
  root: box,
  doc: document,
  copy: () => Promise.resolve({ ok: true }),
});

const state = createRendererState();
const renderer = createChatRenderer({
  state,
  appState,
  getElement: (id) => document.getElementById(id),
  getHistoryView: () => view,
  cardController: null,
  fileUrls: null,
  paintAvatar,
  agentAvatarUrlById: () => null,
  userAvatarUrl: () => null,
  flash: () => {},
  formatSereneSummary: (stats) => String((stats && stats.opCount) || 0) + ' 项操作',
  onBlocksRendered: (node) => {
    codeCopy.sync(node);
    const pending = hydrateMath(node, { doc: document });
    if (pending && typeof pending.then === 'function') pending.catch(() => {});
  },
});
renderer.setViewMode('serene');

function boot() {
  view.setState({ hasMore: true, loading: false });
  const rootStyle = getComputedStyle(document.documentElement);
  return {
    renderer: {
      factory: 'web/chat-renderer.js#createChatRenderer',
      renderEntry: typeof renderer.renderEntry,
      beginHistoryPage: typeof renderer.beginHistoryPage,
      endHistoryPage: typeof renderer.endHistoryPage,
      scrollToBottom: typeof renderer.scrollToBottom,
    },
    view: {
      factory: 'web/history-pagination-view.js#createHistoryPaginationView',
      beginPrepend: typeof view.beginPrepend,
      append: typeof view.append,
      endPrepend: typeof view.endPrepend,
      isPrepending: typeof view.isPrepending,
      noteProgrammaticScroll: typeof view.noteProgrammaticScroll,
    },
    css: {
      links: document.querySelectorAll('link[rel="stylesheet"]').length,
      accent: rootStyle.getPropertyValue('--accent').trim(),
      transcriptDisplay: getComputedStyle(box).display,
      transcriptOverflow: getComputedStyle(box).overflowY,
      overflowAnchor: getComputedStyle(box).overflowAnchor,
      clientHeight: Math.round(box.clientHeight),
      viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
    },
    input: { ready: Boolean(inputEl) },
  };
}

/* 首屏：最新一页，落在底部。 */
function renderInitial(page) {
  const started = performance.now();
  renderer.beginHistoryPage();
  let drawn = 0;
  for (const entry of entriesForPage(page.pairStart, page.pairEnd)) {
    if (renderer.renderEntry(entry, { sessionFiles: SESSION_FILES })) drawn += 1;
  }
  renderer.endHistoryPage();
  renderer.scrollToBottom(true);
  renderer.armInitialBottomSettle();
  return { ms: performance.now() - started, drawn, pairs: page.pairs };
}

/* 更早一页：顺序与 web/conversation-controller.js 的 renderHistoryPage 一致。 */
function prependPage(page) {
  const started = performance.now();
  /* 首屏的贴底守卫必须先摘掉，否则它会前插期间的顶部竞争（与 controller 同理）。 */
  renderer.disarmInitialBottomSettle?.();
  renderer.beginHistoryPage({ preserveLiveTurn: true });
  view.beginPrepend();
  let drawn = 0;
  for (const entry of entriesForPage(page.pairStart, page.pairEnd)) {
    if (renderer.renderEntry(entry, { sessionFiles: SESSION_FILES })) drawn += 1;
  }
  renderer.endHistoryPage({ preserveLiveTurn: true });
  view.endPrepend();
  return { ms: performance.now() - started, drawn, pairs: page.pairs };
}

/* 点「加载更早」之前用户是在顶部的：每阶段开始前回到顶部一次。 */
function scrollToTop() {
  box.scrollTop = 0;
  return { top: Math.round(box.scrollTop) };
}

function scrollTopNow() {
  return Math.round(box.scrollTop);
}

/*
 * 等 view 自己的 prepend 补偿窗口放手：窗口期间它把容器 overflow-anchor 临时改成 none，
 * 结束再还原。只探容器一个元素的 computedStyle，不扫任何轮次。
 */
function waitSettle(maxMs) {
  const started = performance.now();
  return new Promise((resolve) => {
    const tick = () => {
      const anchor = getComputedStyle(box).overflowAnchor;
      const elapsed = performance.now() - started;
      if (anchor !== 'none' || elapsed >= maxMs) {
        resolve({ exited: anchor !== 'none', elapsedMs: elapsed, overflowAnchor: anchor });
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

/* 阶段边界：只读计数与一次 scrollHeight，不枚举轮次几何。 */
function lastTurnNode() {
  for (let i = box.children.length - 1; i >= 0; i -= 1) {
    const child = box.children[i];
    if (child.classList && child.classList.contains('turn')) return child;
  }
  return null;
}

function stats() {
  const firstTurn = box.querySelector('.turn');
  const lastTurn = lastTurnNode();
  const bar = box.querySelector('.history-pagination-bar');
  return {
    scrollHeight: Math.round(box.scrollHeight),
    scrollTop: Math.round(box.scrollTop),
    clientHeight: Math.round(box.clientHeight),
    turns: box.querySelectorAll('.turn').length,
    userTurns: box.querySelectorAll('.turn.user').length,
    assistantTurns: box.querySelectorAll('.turn.assistant').length,
    paragraphs: box.querySelectorAll('.md-p').length,
    lists: box.querySelectorAll('.md-list').length,
    codeBlocks: box.querySelectorAll('.md-code').length,
    copyButtons: box.querySelectorAll('.code-copy-btn').length,
    firstTurnKey: firstTurn && firstTurn.dataset ? firstTurn.dataset.turnKey || null : null,
    lastTurnKey: lastTurn && lastTurn.dataset ? lastTurn.dataset.turnKey || null : null,
    barVisible: bar ? bar.hidden !== true : null,
    overflowAnchor: getComputedStyle(box).overflowAnchor,
    contentVisibility: firstTurn ? getComputedStyle(firstTurn).contentVisibility : null,
    turnFlexShrink: firstTurn ? getComputedStyle(firstTurn).flexShrink : null,
  };
}

/* rAF 帧间隔采样：只在握手期间记录时间戳，不做任何 DOM 读取。 */
let stopSampler = null;
function startFrames() {
  const deltas = [];
  let previous = 0;
  let running = true;
  const tick = (timestamp) => {
    if (!running) return;
    if (previous) deltas.push(timestamp - previous);
    previous = timestamp;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  stopSampler = () => {
    running = false;
    return deltas;
  };
  return true;
}

function stopFrames() {
  const stop = stopSampler;
  stopSampler = null;
  return stop ? stop() : [];
}

/*
 * 滚动帧：每帧写一次 scrollTop，逼出「真的滚动 + 布局 + 绘制」的一帧。
 * headless 里发一个 CDP 手势往往一帧就跳完，采到的只是空闲帧，看着很漂亮但没信息量；
 * 这里改成脚本驱动——帧数可控、每帧都真的在滚，量的是滚动本身的成本，
 * 手指触控或键盘输入管线的延迟不在本轮范围内（inputDispatchMs 只量 textarea 的
 * input 事件到下一帧，不是手指滑动也不是键盘排队）。
 *
 * 高度只在开始前读一次（算出可滚范围）与结束后读一次（算实际位移），帧内不读任何几何。
 */
function scrollFrames(options) {
  const steps = options && options.steps ? options.steps : 30;
  const stridePx = options && options.stridePx ? options.stridePx : 64;
  const range = box.scrollHeight - box.clientHeight;
  if (range <= 1) {
    return Promise.resolve({ frames: [], distancePx: 0, steps: 0, reason: 'content-not-scrollable' });
  }
  const before = Math.round(box.scrollTop);
  /* 已经在顶部就往下滚：只要真的产生滚动位移就有参考价值，不硬要求方向。 */
  const direction = before <= 1 ? 1 : -1;
  const limit = direction > 0
    ? Math.min(range, before + steps * stridePx)
    : Math.max(0, before - steps * stridePx);
  const frames = [];
  let previous = 0;
  let index = 0;
  return new Promise((resolve) => {
    const tick = (timestamp) => {
      if (previous) frames.push(timestamp - previous);
      previous = timestamp;
      if (index >= steps) {
        const distancePx = Math.abs(Math.round(box.scrollTop) - before);
        resolve({ frames, distancePx, steps: index, reason: null });
        return;
      }
      index += 1;
      const current = box.scrollTop;
      box.scrollTop = direction > 0
        ? Math.min(limit, current + stridePx)
        : Math.max(limit, current - stridePx);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/* 固定 textarea 输入代理：input 事件 → 下一帧回调执行完成。 */
const inputLatency = [];
inputEl.addEventListener('input', () => {
  const at = performance.now();
  requestAnimationFrame(() => {
    /* 用回调真正执行的时刻减去事件时刻；rAF 的参数 timestamp 可以早于本次事件处理完成，
     * 拿它相减会出负样本。 */
    inputLatency.push(performance.now() - at);
  });
});

function prepareInput() {
  inputEl.value = '';
  inputEl.focus();
  inputLatency.length = 0;
  return { focused: document.activeElement === inputEl, length: inputEl.value.length };
}

function inputState() {
  return { length: inputEl.value.length, samples: inputLatency.slice() };
}

window.__bench = {
  boot,
  renderInitial,
  prependPage,
  scrollToTop,
  scrollTopNow,
  waitSettle,
  stats,
  startFrames,
  stopFrames,
  scrollFrames,
  prepareInput,
  inputState,
};
window.__benchReady = true;
`;

/* ------------------------------------------------------------------ 进程内：浏览器 / 服务 / 测量 */

function isMainModule() {
  if (typeof process === 'undefined' || !Array.isArray(process.argv) || !process.argv[1]) return false;
  const entry = String(process.argv[1]).replace(/\\/g, '/').toLowerCase();
  let self = '';
  try {
    self = decodeURIComponent(new URL(import.meta.url).pathname);
  } catch {
    return false;
  }
  self = self.replace(/\\/g, '/').replace(/^\//, '').toLowerCase();
  return self === entry || entry.endsWith(self) || self.endsWith(entry);
}

const BROWSER_RELATIVE_CANDIDATES = [
  'Google\\Chrome\\Application\\chrome.exe',
  'Google\\Chrome\\Application\\chrome',
  'Microsoft\\Edge\\Application\\msedge.exe',
];

function browserCandidates(env) {
  const list = [];
  const explicit = env && env.CHROME_PATH;
  if (explicit) list.push(explicit);
  const roots = [];
  if (env) {
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'LOCALAPPDATA']) {
      if (env[key]) roots.push(env[key]);
    }
  }
  for (const root of roots) {
    for (const rel of BROWSER_RELATIVE_CANDIDATES) list.push(`${root}\\${rel}`);
  }
  list.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  return list;
}

async function readStyles(fs, repoRootUrl) {
  const buildSource = await fs.readFile(new URL('scripts/build-web.mjs', repoRootUrl), 'utf8');
  const parsed = parseStyleList(buildSource);
  const same = parsed.length === STYLE_FILES.length && parsed.every((rel, index) => rel === STYLE_FILES[index]);
  if (!same) {
    throw new Error(`build-web.mjs 的 STYLES 与 STYLE_FILES 不一致：\n  生产：${parsed.join(', ')}\n  基准：${STYLE_FILES.join(', ')}`);
  }
  return parsed;
}

async function collectCss(fs, repoRootUrl, styles) {
  const parts = [];
  for (const rel of styles) {
    const text = await fs.readFile(new URL(`web/${rel}`, repoRootUrl), 'utf8');
    parts.push(`/* ${rel} */\n${text}`);
  }
  return parts.join('\n');
}

const MIME = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.woff2', 'font/woff2'],
]);

async function startServer({ http, fs, path, repoRoot, fixtureHtml, appCss }) {
  const webRoot = path.join(repoRoot, 'web');
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const send = (type, body) => {
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(body);
    };
    try {
      if (url.pathname === '/' || url.pathname === '/index.html') {
        send('text/html; charset=utf-8', fixtureHtml);
        return;
      }
      if (url.pathname === '/fixture.js') {
        send('text/javascript; charset=utf-8', FIXTURE_SCRIPT);
        return;
      }
      if (url.pathname === '/bench-history.mjs') {
        send('text/javascript; charset=utf-8', await fs.readFile(new URL(import.meta.url), 'utf8'));
        return;
      }
      if (url.pathname === '/styles/app.css') {
        send('text/css; charset=utf-8', appCss);
        return;
      }
      const rel = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
      const target = path.resolve(webRoot, rel);
      const inside = target.toLowerCase().startsWith(webRoot.toLowerCase() + path.sep.toLowerCase());
      if (!inside) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('forbidden');
        return;
      }
      const body = await fs.readFile(target);
      send(MIME.get(path.extname(target).toLowerCase()) || 'application/octet-stream', body);
    } catch (error) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`not found: ${url.pathname}`);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

async function launchBrowser({ spawn, fs, path, browserPath, profileDir, sleep }) {
  const env = {};
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'LOCALAPPDATA', 'USERPROFILE']) {
    const actual = Object.keys(process.env).find((key) => key.toUpperCase() === name.toUpperCase());
    if (actual && process.env[actual]) env[name] = process.env[actual];
  }
  const child = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-component-update',
    '--metrics-recording-only',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-4000);
  });
  const activePortFile = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + 25_000;
  try {
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`浏览器提前退出（code ${child.exitCode}）：${stderr.slice(-800)}`);
      try {
        const raw = await fs.readFile(activePortFile, 'utf8');
        const port = Number(raw.split(/\r?\n/)[0]);
        if (Number.isInteger(port) && port > 0) return { child, port, stderr: () => stderr };
      } catch {
        /* DevToolsActivePort 还没写出来 */
      }
      await sleep(100);
    }
    throw new Error(`等不到 DevToolsActivePort：${stderr.slice(-800)}`);
  } catch (error) {
    try { child.kill(); } catch { /* 已经退出 */ }
    throw error;
  }
}

async function main() {
  const { default: fs } = { default: await import('node:fs/promises') };
  const { default: path } = { default: await import('node:path') };
  const http = await import('node:http');
  const os = await import('node:os');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { fileURLToPath } = await import('node:url');
  const { CdpSession, fetchDebugJson, pickTarget } = await import('./lib/cdp.mjs');

  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const log = (line) => console.log(line);

  let options;
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (error) {
    console.error(`用法错误：${error.message}`);
    console.error('用 node scripts/devtools/bench-history.mjs --help 看用法');
    return 2;
  }
  if (options.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  /* 先确认样式表能对上生产层叠顺序，再谈测量。 */
  let styles;
  let appCss;
  try {
    styles = await readStyles(fs, new URL('../..', import.meta.url));
    appCss = await collectCss(fs, new URL('../..', import.meta.url), styles);
  } catch (error) {
    log(`NOT_MEASURED  读不到生产样式表：${error.message}`);
    return 2;
  }

  /* 没有浏览器就明确「未测」：不建 run 目录、不打印 PASS。 */
  const candidatesToTry = options.browser ? [options.browser] : browserCandidates(process.env);
  let resolvedBrowser = null;
  for (const candidate of candidatesToTry) {
    try {
      await fs.access(candidate);
      resolvedBrowser = candidate;
      break;
    } catch {
      /* 换下一个候选 */
    }
  }
  if (!resolvedBrowser) {
    log('NOT_MEASURED  找不到 Chromium 内核浏览器（Chrome/Edge）。可用 --browser <path> 或 CHROME_PATH 指定。');
    log('NOT_MEASURED  这次没有测量结果：不要把它读成「没问题」。');
    return 2;
  }

  const outRoot = options.outDir
    ? path.resolve(process.cwd(), options.outDir)
    : path.join(repoRoot, 'tests', 'artifacts', 'bench-history');
  const tag = `run-${new Date().toISOString().replace(/[-:.]/g, '')}-${process.pid}`;
  const runDir = path.join(outRoot, tag);
  await fs.mkdir(runDir, { recursive: true });
  const profileDir = await fs.mkdtemp(path.join(runDir, 'profile-'));

  const startedAt = new Date().toISOString();
  const deadlineAt = Date.now() + options.deadlineMs;
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    log('INTERRUPT  收到 Ctrl+C：跑完当前页就收尾，已完成阶段照实写盘');
  };
  process.once('SIGINT', onSigint);

  const stageRecords = [];
  const environment = {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cpuCount: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    browser: null,
    viewport: { ...VIEWPORT, emulated: 'Emulation.setDeviceMetricsOverride' },
    styles,
    renderer: 'web/chat-renderer.js#createChatRenderer',
    historyView: 'web/history-pagination-view.js#createHistoryPaginationView',
    rendererState: 'web/renderer-state.js#createRendererState',
    pagePairs: PAGE_PAIRS,
    pageMessages: PAGE_MESSAGES,
    scrollFrames: SCROLL_FRAMES,
    scrollStridePx: SCROLL_STRIDE_PX,
    profileDir,
    runDir,
  };

  let server = null;
  let browser = null;
  let cdp = null;
  let exitCode = 0;
  let fatal = null;

  const pageEval = async (expression, { timeout = 120_000 } = {}) => {
    const result = await cdp.evaluate(expression, { timeout });
    if (!result.ok) {
      throw new Error(`页面内执行失败：${result.error}\n  表达式：${expression.slice(0, 200)}`);
    }
    return result.value;
  };
  const callBench = (method, arg) => pageEval(
    arg === undefined ? `window.__bench.${method}()` : `window.__bench.${method}(${JSON.stringify(arg)})`,
  );

  try {
    const started = await startServer({
      http,
      fs,
      path,
      repoRoot,
      fixtureHtml: FIXTURE_HTML(styles),
      appCss,
    });
    server = started.server;
    browser = await launchBrowser({
      spawn, fs, path, browserPath: resolvedBrowser, profileDir, sleep,
    });
    const target = pickTarget(await fetchDebugJson(browser.port, '/json/list', { timeout: 15_000 }));
    cdp = await CdpSession.connect(target.webSocketDebuggerUrl);
    await cdp.request('Page.enable');
    await cdp.request('Runtime.enable');
    const version = await cdp.request('Browser.getVersion');
    environment.browser = {
      product: version.product || null,
      revision: version.revision || null,
      protocolVersion: version.protocolVersion || null,
      jsVersion: version.jsVersion || null,
      userAgent: version.userAgent || null,
      executable: resolvedBrowser,
      headless: true,
    };
    await cdp.request('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT.width,
      height: VIEWPORT.height,
      deviceScaleFactor: VIEWPORT.deviceScaleFactor,
      mobile: VIEWPORT.mobile,
    });
    await cdp.request('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

    await cdp.request('Page.navigate', { url: `http://127.0.0.1:${started.port}/` });
    const readyDeadline = Date.now() + 20_000;
    let ready = false;
    while (Date.now() < readyDeadline) {
      ready = await pageEval('window.__benchReady === true && Boolean(window.__bench)').catch(() => false);
      if (ready) break;
      await sleep(80);
    }
    if (!ready) throw new Error('夹具没有挂载起来（window.__bench 不存在）');

    const boot = await callBench('boot');
    const bootProblems = [];
    for (const [scope, api] of Object.entries({ renderer: boot.renderer, view: boot.view })) {
      for (const [key, value] of Object.entries(api)) {
        if (key !== 'factory' && value !== 'function') bootProblems.push(`${scope}.${key} 不是函数（${value}）`);
      }
    }
    if (boot.css.accent !== '#537D96') bootProblems.push(`暖纸主题变量没生效：--accent = ${JSON.stringify(boot.css.accent)}`);
    if (boot.css.transcriptOverflow !== 'auto') bootProblems.push(`.transcript 不是滚动容器：overflow-y = ${boot.css.transcriptOverflow}`);
    if (boot.css.clientHeight <= 0) bootProblems.push(`消息容器高度为 0（${boot.css.clientHeight}）`);
    log(`MOUNT  ${JSON.stringify(boot)}`);
    if (bootProblems.length) {
      for (const problem of bootProblems) log(`FAIL  夹具自检：${problem}`);
      throw new Error(`夹具自检失败，拒绝继续产出数据：${bootProblems.join('；')}`);
    }

    let loadedPairs = 0;
    let planIndex = 0;
    /*
     * 全阶段共用同一份数据集（totalPairs = max(stages)）：每阶段只是“多加载几对更早的”，
     * 绝对索引从头到尾不变。否则次阶段一扩大总量，旧消息的身份就会整体漂移，
     * 前插区间会与已有内容重叠并漏掉末尾。
     */
    const datasetPairs = Math.max(...options.stages);
    log(`DATA   数据集 ${datasetPairs} 对 / ${datasetPairs * 2} 条消息块；阶段目标 ${options.stages.join(',')}`);
    for (const rounds of options.stages) {
      planIndex += 1;
      const stageStartedAt = Date.now();
      let initialRenderMs = null;
      let initialRenderError = null;
      const prependSamples = [];
      let prepared = true;
      const abortReason = () => {
        if (interrupted) return '收到 Ctrl+C，本阶段未跑完';
        if (Date.now() > deadlineAt) return `总时限 ${options.deadlineMs}ms 用尽，本阶段未跑完`;
        return null;
      };

      try {
        if (loadedPairs === 0) {
          const page = initialPageFor(datasetPairs, options.stages[0]);
          const rendered = await callBench('renderInitial', page);
          initialRenderMs = rendered.ms;
          loadedPairs = page.pairs;
          const settled = await callBench('waitSettle', 2000);
          log(`STAGE  ${planIndex}/${options.stages.length} rounds=${rounds} 首屏 [${page.pairStart},${page.pairEnd}) ${page.pairs} 对 / ${rendered.drawn} 块 ${rendered.ms.toFixed(1)}ms settle=${settled.exited}`);
        }
        const pages = pagePlan({ totalPairs: datasetPairs, loadedPairs, targetPairs: rounds });
        /* 点「加载更早」之前用户是在顶部的。 */
        await callBench('scrollToTop');
        for (const page of pages) {
          const reason = abortReason();
          if (reason) {
            initialRenderError = reason;
            prepared = false;
            break;
          }
          const result = await callBench('prependPage', page);
          prependSamples.push(result.ms);
          loadedPairs += page.pairs;
          await callBench('waitSettle', 2000);
        }
        if (loadedPairs !== rounds) {
          prepared = false;
          initialRenderError = abortReason() || `本阶段应加载到 ${rounds} 对，实际只有 ${loadedPairs} 对`;
          log(`FAIL  阶段 ${rounds} 未加载完：${initialRenderError}`);
        }
      } catch (error) {
        prepared = false;
        initialRenderError = `阶段中断：${error.message}`;
        log(`FAIL  阶段 ${rounds} 前插失败：${error.message}`);
      }

      /* 首屏或最后一页的 settle 可能跨过总时限：这里必须再判一次，否则过期阶段会继续取指标并冒充通过。 */
      if (prepared) {
        const late = abortReason();
        if (late) {
          prepared = false;
          initialRenderError = late;
        }
      }

      /*
       * 没跑完的阶段不取任何测量：半截 DOM 上的节点数、堆、滚动帧都是误导。
       * 只记口径与原因，剩下的交给报告里的 null + 原因。
       */
      if (!prepared) {
        const reason = initialRenderError || '本阶段没有跑完';
        stageRecords.push(buildStageRecord({
          rounds,
          messageBlocks: rounds * 2,
          textChars: textCharsFor(datasetPairs - rounds, datasetPairs),
          pages: { loaded: loadedPairs, prepended: prependSamples.length },
          initialRenderMs,
          initialRenderError: reason,
          prependSamples: [],
          prependError: reason,
          domError: `${reason}；不取 DOM 计数`,
          heapError: `${reason}；不取堆快照`,
          scrollError: `${reason}；不做滚动采样`,
          inputError: `${reason}；不做输入采样`,
          countsError: `${reason}；不取边界计数`,
        }));
        log(`STAGE  ${planIndex}/${options.stages.length} rounds=${rounds} 未完成：${reason}`);
        if (abortReason()) {
          exitCode = STAGE_DEADLINE_CODE;
        } else if (!fatal) {
          fatal = new Error(reason);
          exitCode = 5;
        }
        break;
      }

      /* 阶段边界测量：计数、DOM、堆、滚动帧、输入代理。 */
      let counts = null;
      let countsError = null;
      try {
        counts = await callBench('stats');
        /*
         * 顺序自检：屏上必须是数据集最新 rounds 对，也就是绝对索引
         * [datasetPairs - rounds, datasetPairs) 连续无洞、无重复。
         */
        const expectedTurns = rounds * 2;
        const expectedFirstKey = `m:m${(datasetPairs - rounds) * 2}`;
        const expectedLastKey = `m:m${datasetPairs * 2 - 1}`;
        if (counts.turns !== expectedTurns || counts.firstTurnKey !== expectedFirstKey || counts.lastTurnKey !== expectedLastKey) {
          throw new Error(
            `前插区间不对：turns=${counts.turns}（应为 ${expectedTurns}），`
            + `first=${counts.firstTurnKey}（应为 ${expectedFirstKey}），last=${counts.lastTurnKey}（应为 ${expectedLastKey}）`,
          );
        }
      } catch (error) {
        counts = null;
        countsError = `阶段边界计数失败：${error.message}`;
        if (!fatal) {
          fatal = error;
          exitCode = 5;
        }
        log(`FAIL  ${countsError}`);
      }

      let dom = null;
      let domError = null;
      try {
        const counters = await cdp.request('Memory.getDOMCounters');
        dom = {
          nodes: counters.nodes,
          documents: counters.documents,
          jsEventListeners: counters.jsEventListeners,
        };
      } catch (error) {
        domError = `Memory.getDOMCounters 失败：${error.message}`;
      }

      let heap = null;
      let heapError = null;
      try {
        const usage = await cdp.request('Runtime.getHeapUsage');
        heap = { usedSize: usage.usedSize, totalSize: usage.totalSize };
      } catch (error) {
        heapError = `Runtime.getHeapUsage 失败：${error.message}`;
      }

      const scroll = await measureScroll({ callBench, log });
      const inputSamples = await measureInput({ cdp, callBench, pageEval, count: options.inputSamples, log });

      const record = buildStageRecord({
        rounds,
        messageBlocks: rounds * 2,
        textChars: textCharsFor(datasetPairs - rounds, datasetPairs),
        pages: { loaded: loadedPairs, prepended: prependSamples.length },
        initialRenderMs,
        initialRenderError,
        prependSamples,
        dom,
        domError,
        heap,
        heapError,
        scroll: scroll.value,
        scrollError: scroll.error,
        input: inputSamples.value,
        inputError: inputSamples.error,
        counts,
        countsError,
      });
      stageRecords.push(record);
      const cost = ((Date.now() - stageStartedAt) / 1000).toFixed(1);
      log(`BENCH  ${JSON.stringify({
        rounds: record.rounds,
        messageBlocks: record.messageBlocks,
        textChars: record.textChars,
        domNodes: record.domNodes,
        documents: record.documents,
        jsHeapUsedBytes: record.jsHeapUsedBytes,
        prependPages: record.pages.prepended,
        prependMs: record.prependMs,
        scrollFrameMs: record.scrollFrameMs,
        inputDispatchMs: record.inputDispatchMs,
        costSeconds: cost,
      })}`);
    }

    /* 没跑到的阶段：明确标 null + 原因，不留空白也不填 0。 */
    const doneRounds = new Set(stageRecords.map((record) => record.rounds));
    for (const rounds of options.stages) {
      if (doneRounds.has(rounds)) continue;
      stageRecords.push(buildStageRecord({
        rounds,
        messageBlocks: rounds * 2,
        textChars: textCharsFor(datasetPairs - rounds, datasetPairs),
        pages: { loaded: 0, prepended: 0 },
        prependError: interrupted
          ? '收到 Ctrl+C，本阶段没有开始'
          : `总时限 ${options.deadlineMs}ms 用尽，本阶段没有开始`,
        domError: '本阶段没有运行，未取 DOM 计数',
        heapError: '本阶段没有运行，未取堆快照',
        scrollError: '本阶段没有运行，未做滚动采样',
        inputError: '本阶段没有运行，未做输入采样',
        countsError: '本阶段没有运行，未取边界计数',
      }));
    }
  } catch (error) {
    fatal = error;
    exitCode = 5;
    log(`FAIL  ${error && error.message ? error.message : error}`);
    if (error && error.stack) log(error.stack.split('\n').slice(0, 6).join('\n'));
  } finally {
    /* 只关自己启动的浏览器：先 Browser.close，等不到再 kill 这个 pid。 */
    try {
      if (cdp) await cdp.request('Browser.close', {}, { timeout: 5000 });
    } catch { /* 已经关了 */ }
    try { cdp?.close(); } catch { /* ignore */ }
    const child = browser?.child || null;
    if (child) {
      const exited = await Promise.race([once(child, 'exit').then(() => true), sleep(4000).then(() => false)]);
      if (!exited) {
        try { child.kill(); } catch { /* 已经退出 */ }
        await Promise.race([once(child, 'exit'), sleep(3000)]);
      }
      log(`BROWSER_EXIT byCdp=${exited} exitCode=${child.exitCode}`);
      if (!exited) log(`BROWSER_STDERR ${JSON.stringify((browser.stderr() || '').slice(-400))}`);
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    process.removeListener('SIGINT', onSigint);
  }

  const finishedAt = new Date().toISOString();
  const report = buildReport({
    environment,
    stageRecords,
    startedAt,
    finishedAt,
    options,
    run: {
      outDir: runDir,
      profileDir,
      exitCode: fatal ? 5 : exitCode,
      interrupted,
      fatal: fatal ? String(fatal.message || fatal) : null,
      argv: process.argv.slice(2),
    },
  });
  await fs.writeFile(path.join(runDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  await fs.writeFile(path.join(runDir, 'report.md'), renderBrief(report), 'utf8');

  log(`REPORT ${path.join(runDir, 'report.json')}`);
  log(`PROFILE ${profileDir}（保留，未删除）`);
  const measured = stageRecords.filter((record) => record.domNodes !== null || record.prependMs !== null).length;
  if (exitCode === 0 && !fatal) {
    log(`MEASURED ${measured}/${stageRecords.length} 个阶段有真实数据；桌面 Chromium 结果，不是 Android WebView`);
  } else {
    log('NOT_MEASURED  本轮没有完整通过：上面每个 null 都有原因，不要读成 PASS');
  }
  return exitCode;
}

/**
 * 滚动帧测量：页面脚本每帧写一次 scrollTop，采到的每帧都是真的滚动 + 布局 + 绘制。
 * 内容不足一屏或根本滚不动时返回 null + 原因，不编造帧数。
 */
async function measureScroll({ callBench, log }) {
  try {
    const result = await callBench('scrollFrames', { steps: SCROLL_FRAMES, stridePx: SCROLL_STRIDE_PX });
    if (!result || !Array.isArray(result.frames) || result.frames.length === 0) {
      const reason = result && result.reason === 'content-not-scrollable'
        ? '消息区内容不足一屏（scrollHeight <= clientHeight），无法测滚动帧'
        : '滚动驱动期间没有采到任何 rAF 帧';
      log(`SCROLL 未采到滚动帧：${reason}`);
      return { value: null, error: reason };
    }
    if (!(result.distancePx > 0)) {
      const reason = `脚本滚动了 0px（steps=${result.steps}），帧间隔无法解释为滚动成本`;
      log(`SCROLL ${reason}`);
      return { value: null, error: reason };
    }
    log(`SCROLL 脚本滚动 ${result.steps} 步 / ${result.distancePx}px，采到 ${result.frames.length} 帧`);
    return {
      value: { frames: result.frames, distancePx: result.distancePx, gesture: 'scripted-rAF-scrollTop' },
      error: null,
    };
  } catch (error) {
    log(`SCROLL 滚动测量失败：${error.message}`);
    return { value: null, error: `滚动测量失败：${error.message}` };
  }
}

/** 固定 textarea 输入代理：CDP 插入文本 → input 事件 → 下一帧 rAF。 */
async function measureInput({ cdp, callBench, pageEval, count, log }) {
  const frames = [];
  const rtt = [];
  const failures = [];
  for (let index = 0; index < count; index += 1) {
    const prepared = await callBench('prepareInput');
    if (!prepared.focused) {
      failures.push('textarea 拿不到焦点');
      break;
    }
    const startedAtPerf = Date.now();
    try {
      await cdp.request('Input.insertText', { text: '测' }, { timeout: 20_000 });
    } catch (error) {
      failures.push(`Input.insertText 失败：${error.message}`);
      break;
    }
    let sample = null;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const current = await callBench('inputState');
      if (current.length >= 1 && current.samples.length >= 1) {
        sample = current.samples[current.samples.length - 1];
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
    const roundTrip = Date.now() - startedAtPerf;
    if (sample === null) {
      failures.push('input 事件或下一帧 rAF 没回来');
      break;
    }
    frames.push(sample);
    rtt.push(roundTrip);
  }
  if (frames.length === 0) {
    const reason = failures.length ? failures[0] : '没有成功的输入采样';
    log(`INPUT 未采到可信输入延迟：${reason}`);
    return { value: null, error: reason };
  }
  if (failures.length) {
    log(`INPUT 部分采样失败（${frames.length}/${count} 成功）：${failures[0]}`);
  }
  log(`INPUT ${frames.length}/${count} 次采样；代理口径 = input 事件 → 下一帧 rAF`);
  return { value: { frames, rtt }, error: null };
}

/** run 目录里的简短人读简报（不是 docs/ 的测量结论，结论由父代理据实撰写）。 */
function renderBrief(report) {
  const lines = [
    '# 合成长历史基准（自动生成）',
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 浏览器：${report.environment?.browser?.product || '未知'} @ ${report.environment?.browser?.executable || '未知'}`,
    `- 视口：${report.environment?.viewport?.width}x${report.environment?.viewport?.height} DPR ${report.environment?.viewport?.deviceScaleFactor}（模拟移动，不是真机）`,
    `- 分页：每页 ${report.plan.pagePairs} 对 / ${report.plan.pageMessages} 条消息块`,
    '',
    '| 阶段(对) | 消息块 | textChars | DOM 节点 | documents | JS heap | 前插 p50/p95/p99 (n, >32ms) | 滚动帧 p50/p95/p99 (n, >32ms) | 输入代理 p50/p95/p99 (n) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const fmt = (stats) => (stats ? `${stats.p50}/${stats.p95}/${stats.p99} (${stats.n}, ${stats.over32ms})` : 'null');
  for (const stage of report.stages || []) {
    lines.push(`| ${stage.rounds} | ${stage.messageBlocks} | ${stage.textChars} | ${stage.domNodes ?? 'null'} | ${stage.documents ?? 'null'} | ${stage.jsHeapUsedBytes ?? 'null'} | ${fmt(stage.prependMs)} | ${fmt(stage.scrollFrameMs)} | ${fmt(stage.inputDispatchMs)} |`);
  }
  lines.push('', '## 缺失与原因', '');
  let anyMissing = false;
  for (const stage of report.stages || []) {
    const keys = Object.keys(stage.missing || {});
    if (!keys.length) continue;
    anyMissing = true;
    lines.push(`- ${stage.rounds} 对：${keys.map((key) => `${key}=${stage.missing[key]}`).join('；')}`);
  }
  if (!anyMissing) lines.push('- 无');
  lines.push('', '## 证据边界', '');
  for (const caveat of report.caveats || []) lines.push(`- ${caveat}`);
  lines.push('');
  return lines.join('\n');
}

if (isMainModule()) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(`基准脚本异常：${error && error.stack ? error.stack : error}`);
    process.exitCode = 5;
  });
}
