/*
 * history_benchmark_contract.test.mjs — 合成长历史基准的快速契约。
 *
 * 这条测试**不跑浏览器、不跑千轮性能**：它只钉住三件容易悄悄退化的事：
 *   1. CLI 与阶段口径：默认 100/500/1200 对（200/1000/2400 消息块）、每页 25 对 50 块、
 *      从末页开始往更早前插的顺序；非正整数、不严格递增、超上限一律拒绝。
 *   2. 报告口径：schemaVersion/environment/stages/caveats 必在；没有量到的指标必须是
 *      null + 原因，绝不能用 0 冒充「测出来是 0」。
 *   3. 夹具真的用真实实现：页面脚本 import 的是生产 chat-renderer 与
 *      history-pagination-view，样式是 scripts/build-web.mjs 登记的整套生产 CSS；
 *      不允许在夹具里手搓 .turn。
 *
 * 另有一条负向契约：找不到浏览器时必须明确「未测」（非 0 退出），不能生成假的 PASS，
 * 也不能留下一个看起来跑过的 run 目录。
 *
 * 真实采样是手动命令（node scripts/devtools/bench-history.mjs），默认 1200 对要等
 * 独占机器时再跑；本文件只保证「管线与口径没跑偏」。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const scriptPath = path.join(repoRoot, 'scripts', 'devtools', 'bench-history.mjs');
const buildScriptPath = path.join(repoRoot, 'scripts', 'build-web.mjs');

function pass(label) {
  console.log(`PASS  ${label}`);
}

assert.ok(existsSync(scriptPath), `基准脚本应存在于 scripts/devtools/bench-history.mjs：${scriptPath}`);
const bench = await import(pathToFileURL(scriptPath).href);

/* ------------------------------------------------------------------ 1. CLI 与阶段口径 */

assert.deepEqual(bench.DEFAULT_STAGES, [100, 500, 1200], '默认阶段必须是 100/500/1200 个对话对');
assert.equal(bench.PAGE_PAIRS, 25, '生产分页大小：每页 25 个对话对');
assert.equal(bench.PAGE_MESSAGES, 50, '25 对 = 50 条消息块');
assert.deepEqual(
  bench.DEFAULT_STAGES.map((pairs) => pairs * 2),
  [200, 1000, 2400],
  '默认阶段对应的真实消息块数必须是 200/1000/2400（不能把消息块数冒充对话对数）',
);

const defaults = bench.parseOptions([]);
assert.equal(defaults.help, false);
assert.deepEqual(defaults.stages, [100, 500, 1200]);
assert.equal(defaults.deadlineMs, bench.DEFAULT_DEADLINE_MS);
assert.ok(Number.isFinite(defaults.deadlineMs) && defaults.deadlineMs > 0, '总时限必须是有界的正数');
assert.equal(defaults.inputSamples, bench.DEFAULT_INPUT_SAMPLES);

assert.deepEqual(bench.parseOptions(['--stages', '2,4,6']).stages, [2, 4, 6], '--stages 接受自定义递增序列');
assert.equal(bench.parseOptions(['--deadline-ms', '15000']).deadlineMs, 15000);
assert.equal(bench.parseOptions(['--input-samples', '3']).inputSamples, 3);
assert.equal(bench.parseOptions(['--help']).help, true);
assert.match(bench.HELP_TEXT, /--stages/, '--help 必须列出 --stages');
assert.match(bench.HELP_TEXT, /100,500,1200/, '--help 必须写清默认阶段');
assert.match(bench.HELP_TEXT, /--deadline-ms/, '--help 必须列出总时限');
assert.match(bench.HELP_TEXT, /--input-samples/, '--help 必须列出输入采样次数');

const rejectedStageLists = [
  ['0', '零不是正整数'],
  ['-100', '负数不是正整数'],
  ['1.5', '小数不是整数'],
  ['abc', '非数字'],
  ['', '空串'],
  ['100,', '尾随逗号'],
  [',100', '前导逗号'],
  ['100,100', '相等不递增'],
  ['1200,100', '降序'],
  ['500,100,1200', '中间乱序'],
  ['100,500,1200,1200', '末尾重复'],
  [String(bench.MAX_STAGE_PAIRS + 1), '超上限'],
];
for (const [raw, why] of rejectedStageLists) {
  assert.throws(
    () => bench.parseStageList(raw),
    (error) => error && error.name === 'BenchUsageError',
    `--stages ${JSON.stringify(raw)} 应被拒绝（${why}）`,
  );
}
assert.deepEqual(bench.parseStageList(String(bench.MAX_STAGE_PAIRS)), [bench.MAX_STAGE_PAIRS], '上限本身允许');
assert.throws(() => bench.parseOptions(['--stages']), /参数值/, '--stages 缺值应报错');
assert.throws(() => bench.parseOptions(['--nope']), /不认识的参数/, '未知参数应报错');
assert.throws(() => bench.parseOptions(['--deadline-ms', '0']), /deadline-ms/, '总时限 0 应被拒绝');
assert.throws(() => bench.parseOptions(['--input-samples', '0']), /input-samples/, '输入采样 0 应被拒绝');
pass('CLI 口径：默认 100/500/1200 对、每页 25 对 50 块、非法阶段与参数一律拒绝');

/* ------------------------------------------------------------------ 2. 分页与前插顺序 */

const wholePage = bench.initialPageFor(1200);
assert.deepEqual(wholePage, { pairStart: 1175, pairEnd: 1200, pairs: 25 }, '从末页开始：最新一页是 [1175,1200)');
const firstEntries = bench.entriesForPage(wholePage.pairStart, wholePage.pairEnd);
assert.equal(firstEntries.length, 50, '最新一页 25 对 = 50 条消息块');

const shortHistory = bench.initialPageFor(7);
assert.deepEqual(shortHistory, { pairStart: 0, pairEnd: 7, pairs: 7 }, '不足一页时首屏就是整段历史');
assert.equal(bench.entriesForPage(shortHistory.pairStart, shortHistory.pairEnd).length, 14);

const plan = bench.pagePlan({ totalPairs: 1200, loadedPairs: 100 });
assert.equal(plan.length, 44, '首屏 100 对之后，还要前插 44 页（1100 对 / 25）');
assert.equal(
  plan.reduce((sum, page) => sum + page.pairs, 0),
  1100,
  '前插页必须正好补齐 1200 - 100 对',
);
/* 已有的是最新那 100 对，也就是索引 [1100,1200)；紧挨着它的更早一页是 [1075,1100)。 */
assert.deepEqual(
  plan[0],
  { pairStart: 1075, pairEnd: 1100, pairs: 25 },
  '第一页要插的必须是紧挨着已有内容的那一页（[1075,1100)）',
);
assert.deepEqual(plan[plan.length - 1], { pairStart: 0, pairEnd: 25, pairs: 25 }, '最后一页是最早的一段');
for (let i = 1; i < plan.length; i += 1) {
  assert.equal(plan[i].pairEnd, plan[i - 1].pairStart, `第 ${i} 页必须紧接上一页（时间顺序不能有洞或重叠）`);
  assert.ok(plan[i].pairEnd < plan[i - 1].pairEnd, '前插顺序必须从新到旧');
}
for (const page of plan) {
  assert.ok(page.pairs > 0 && page.pairs <= bench.PAGE_PAIRS, `每页不超过 ${bench.PAGE_PAIRS} 对`);
  assert.equal(bench.entriesForPage(page.pairStart, page.pairEnd).length, page.pairs * 2, '每页消息块数 = 2 × 对数');
}
assert.deepEqual(bench.pagePlan({ totalPairs: 4, loadedPairs: 2 }), [{ pairStart: 0, pairEnd: 2, pairs: 2 }], '小阶段只补差量');
assert.deepEqual(bench.pagePlan({ totalPairs: 1200, loadedPairs: 1200 }), [], '已加载满时不产生空页');

/*
 * 跨阶段口径：所有阶段共用同一份数据集（totalPairs = max(stages)），每阶段只往前多加载。
 * 用最小样本 2/4/6 验：渲染过的对索引必须恰好覆盖 0..5 一次，既不重复也不留洞。
 */
const dataset = 6;
const targets = [2, 4, 6];
const firstPage = bench.initialPageFor(dataset, targets[0]);
assert.deepEqual(firstPage, { pairStart: 4, pairEnd: 6, pairs: 2 }, '首屏取数据集末尾 min(25, 首阶段目标) 对');
const touched = [];
for (let index = firstPage.pairStart; index < firstPage.pairEnd; index += 1) touched.push(index);
let loaded = firstPage.pairs;
for (const target of targets) {
  const pages = bench.pagePlan({ totalPairs: dataset, loadedPairs: loaded, targetPairs: target });
  for (const page of pages) {
    for (let index = page.pairStart; index < page.pairEnd; index += 1) touched.push(index);
    loaded += page.pairs;
  }
  assert.equal(loaded, target, `阶段 ${target} 应恰好加载到 ${target} 对`);
}
assert.deepEqual(touched.slice().sort((a, b) => a - b), [0, 1, 2, 3, 4, 5], '跨阶段渲染的对索引必须恰好覆盖数据集一次（无重复、无缺口）');
assert.equal(new Set(touched).size, dataset, '同一对不许被渲染两次（否则 DOM 与实际历史对不上）');
assert.equal(new Set(bench.entriesForPage(0, dataset).map((entry) => entry.id)).size, dataset * 2, '数据集内消息 id 唯一');
pass('分页口径：末页 25 对/50 块、前插从新到旧无洞、每页消息块数 = 2 × 对数；跨阶段共用同一数据集无重复无缺口');

/* ------------------------------------------------------------------ 3. 合成内容 */

const pair = bench.syntheticPair(0);
const laterPair = bench.syntheticPair(17);
assert.ok(pair.userText.length > 0, '用户消息非空');
assert.ok(pair.assistantText.length > 0, '助手消息非空');
assert.match(pair.assistantText, /\n- /, '助手消息必须含列表项（普通列表）');
assert.match(pair.assistantText, /\n```/, '助手消息必须含围栏代码块');
assert.ok(pair.assistantText.split('\n').filter((line) => line.trim()).length >= 5, '助手消息至少 5 个非空行（多段落）');
assert.notEqual(pair.assistantText, laterPair.assistantText, '不同轮次的合成文本必须不同（便于定位）');
assert.equal(pair.chars, pair.userText.length + pair.assistantText.length, 'chars 口径 = 用户 + 助手字符数');

const slice = bench.entriesForPage(3, 5);
assert.equal(slice.length, 4, '2 对 = 4 条消息块');
assert.deepEqual(slice.map((entry) => entry.role), ['user', 'assistant', 'user', 'assistant'], '角色顺序必须是 user/assistant 交替');
assert.equal(slice[0].content, bench.syntheticPair(3).userText, '第 3 对的用户消息内容要对得上');
assert.equal(slice[1].content, bench.syntheticPair(3).assistantText, '第 3 对的助手消息内容要对得上');
assert.equal(new Set(slice.map((entry) => entry.id)).size, 4, '消息 id 必须唯一');
for (const entry of slice) {
  assert.equal(Number.isFinite(Date.parse(entry.timestamp)), true, '每条消息都要有可解析的时间戳');
}
assert.equal(
  bench.textCharsFor(0, 10),
  Array.from({ length: 10 }, (_, index) => bench.syntheticPair(index).chars).reduce((sum, value) => sum + value, 0),
  'textChars 按实际合成文本累计',
);
assert.ok(bench.textCharsFor(0, 1200) > bench.textCharsFor(0, 100), '文本规模随阶段增长');
pass('合成内容：普通段落 + 列表 + 代码块，角色交替、id 唯一、textChars 可核');

/* ------------------------------------------------------------------ 4. 统计口径 */

assert.equal(bench.msStats([]), null, '没有样本必须是 null，不是 0');
assert.equal(bench.msStats([Number.NaN]), null, '全是无效样本也必须是 null');
const stats = bench.msStats([10, 20, 30, 40]);
assert.equal(stats.n, 4, 'n 是有效样本数');
assert.equal(stats.p50, 25, 'p50 用线性插值');
assert.equal(stats.p95, 38.5);
assert.equal(stats.p99, 39.7);
assert.equal(stats.over32ms, 1, 'over32ms 统计严格大于 32ms 的样本');
assert.equal(bench.msStats([16, 16, 16]).over32ms, 0, '没有超过 32ms 时 over32ms 是真实的 0（这是统计值，不是缺失值）');
pass('统计口径：p50/p95/p99 线性插值、over32ms 与 n；空样本为 null');

/* ------------------------------------------------------------------ 5. 报告与缺失原因 */

const complete = bench.buildStageRecord({
  rounds: 100,
  messageBlocks: 200,
  textChars: 48_000,
  pages: { loaded: 4, prepended: 3 },
  initialRenderMs: 120,
  prependSamples: [10, 20, 40],
  dom: { nodes: 12_345, documents: 2, jsEventListeners: 640 },
  heap: { usedSize: 8_000_000, totalSize: 20_000_000 },
  scroll: { frames: [16, 17, 40], distancePx: 600 },
  input: { frames: [8, 9], rtt: [21, 22] },
  counts: { turns: 200, codeBlocks: 100 },
});
assert.equal(complete.domNodes, 12_345);
assert.equal(complete.documents, 2);
assert.equal(complete.jsHeapUsedBytes, 8_000_000);
assert.equal(complete.prependMs.n, 3);
assert.equal(complete.prependMs.over32ms, 1);
assert.equal(complete.scrollFrameMs.n, 3);
assert.equal(complete.scrollDistancePx, 600);
assert.equal(complete.inputDispatchMs.n, 2);
assert.equal(complete.inputCdpRoundTripMs.n, 2);
assert.deepEqual(complete.missing, {}, '全部量到的时候不该留下缺失原因');

const empty = bench.buildStageRecord({
  rounds: 500,
  messageBlocks: 1000,
  textChars: 240_000,
  pages: { loaded: 20, prepended: 16 },
  initialRenderMs: 150,
  prependSamples: [],
  dom: null,
  domError: 'CDP Memory.getDOMCounters 超时',
  heap: null,
  heapError: 'Runtime.getHeapUsage 不可用',
  scroll: null,
  scrollError: '滚动输入没有改变 scrollTop',
  input: null,
  inputError: '页面没有回收到 input 事件',
  counts: null,
});
for (const key of ['domNodes', 'documents', 'jsHeapUsedBytes', 'prependMs', 'scrollFrameMs', 'inputDispatchMs', 'inputCdpRoundTripMs']) {
  assert.equal(empty[key], null, `${key} 没量到必须是 null`);
  assert.equal(
    typeof empty.missing[key],
    'string',
    `${key} 为 null 时必须写清原因，不能只留一个空字段`,
  );
  assert.ok(empty.missing[key].length > 4, `${key} 的缺失原因要能读懂：${empty.missing[key]}`);
}
assert.notEqual(empty.domNodes, 0, '缺失不能填 0 冒充「测出来是 0」');
assert.equal(empty.rounds, 500, '缺失不影响阶段口径字段');

const report = bench.buildReport({
  environment: { platform: 'win32', browser: { product: 'HeadlessChrome/999' }, viewport: bench.VIEWPORT },
  stageRecords: [complete, empty],
  startedAt: '2026-12-01T00:00:00.000Z',
  finishedAt: '2026-12-01T00:10:00.000Z',
  options: defaults,
});
assert.equal(report.schemaVersion, bench.SCHEMA_VERSION);
assert.equal(typeof report.environment, 'object');
assert.ok(Array.isArray(report.stages) && report.stages.length === 2);
assert.ok(Array.isArray(report.caveats) && report.caveats.length >= 5, 'caveats 必须写清证据边界');
assert.equal(report.plan.pagePairs, 25);
assert.equal(report.plan.pageMessages, 50);
const caveatText = report.caveats.join('\n');
assert.match(caveatText, /Android/, 'caveats 必须写明不是 Android WebView');
assert.match(caveatText, /RSS/, 'caveats 必须写明 JS heap 不等于整机内存');
assert.match(caveatText, /rAF|帧/, 'caveats 必须写明滚动帧口径');
assert.match(caveatText, /input|输入/, 'caveats 必须写明输入代理口径');
assert.doesNotMatch(
  caveatText,
  /手指[^。\n]*inputDispatchMs|inputDispatchMs[^。\n]*手指/,
  'caveats 不能把 inputDispatchMs 说成手指/触控输入管线的延迟',
);
assert.match(caveatText, /textarea/, 'caveats 要写清 inputDispatchMs 是固定 textarea 上的代理值');
assert.equal(JSON.stringify(report).includes('undefined'), false, '报告里不能出现 undefined 字段');
pass('报告口径：schemaVersion/environment/stages/caveats + 缺失为 null 且带原因');

/* ------------------------------------------------------------------ 6. 夹具引用真实实现 */

const fixture = bench.FIXTURE_SCRIPT;
assert.match(fixture, /from '\/chat-renderer\.js'/, '夹具必须 import 生产 chat-renderer');
assert.match(fixture, /createChatRenderer\s*\(/, '夹具必须真的调用 createChatRenderer');
assert.match(fixture, /from '\/history-pagination-view\.js'/, '夹具必须 import 生产 history-pagination-view');
assert.match(fixture, /createHistoryPaginationView\s*\(/, '夹具必须真的调用 createHistoryPaginationView');
assert.match(fixture, /from '\/renderer-state\.js'/, '状态袋必须用生产 createRendererState');
assert.match(fixture, /renderer\.beginHistoryPage\(/, '每页必须有历史回放边界');
assert.match(fixture, /view\.beginPrepend\(\)/, '更早页必须走真实 view.beginPrepend');
assert.match(fixture, /view\.endPrepend\(\)/, '更早页必须走真实 view.endPrepend');
assert.match(fixture, /renderer\.renderEntry\(/, '消息必须走真实 renderEntry');
assert.doesNotMatch(
  fixture,
  /className\s*=\s*['"`]turn/,
  '夹具不许手搓 .turn（那会绕过真实渲染器与真实 CSS）',
);
assert.doesNotMatch(fixture, /appendChild\([^)]*'turn'/, '夹具不许手搓 .turn');
assert.doesNotMatch(fixture, /setInterval\(/, '夹具不许加逐帧扫描/轮询采样');
assert.doesNotMatch(fixture, /querySelectorAll\('\.turn'\)[\s\S]{0,80}getBoundingClientRect/, '夹具不许对全部轮次读几何');

const html = bench.FIXTURE_HTML(bench.STYLE_FILES);
assert.match(html, /class="transcript"/, '页面必须用真实 .transcript 容器');
assert.match(html, /class="view"/, '页面必须放在真实 .view 里');
assert.match(html, /\/styles\/app\.css/, '页面必须加载生产样式表');
assert.match(html, /<textarea[^>]*id="bench-input"/, '固定 textarea 输入代理必须在页面上');

const styleSource = readFileSync(buildScriptPath, 'utf8');
const productionStyles = bench.parseStyleList(styleSource);
assert.deepEqual(bench.STYLE_FILES, productionStyles, '基准用的样式表必须与 build-web.mjs 登记的整套生产 CSS 完全一致');
assert.equal(productionStyles[0], 'themes/warm-paper.css', '第一层必须是暖纸主题');
assert.ok(productionStyles.includes('style.css'), '必须含消息流主样式 style.css');
pass('夹具口径：真实 renderer/view/状态袋 + 整套生产 CSS，无手搓 .turn、无轮询扫描');

/* ------------------------------------------------------------------ 7. 无浏览器不是 PASS */

const tempOut = mkdtempSync(path.join(os.tmpdir(), 'hana-bench-contract-'));
try {
  const missingBrowser = path.join(tempOut, 'definitely-not-a-browser', 'chrome.exe');
  const noBrowser = spawnSync(
    process.execPath,
    [scriptPath, '--browser', missingBrowser, '--out', tempOut, '--stages', '2'],
    { cwd: repoRoot, encoding: 'utf8', timeout: 30_000 },
  );
  const noBrowserOutput = `${noBrowser.stdout || ''}${noBrowser.stderr || ''}`;
  assert.equal(noBrowser.error, undefined, `无浏览器场景不应崩溃：${noBrowserOutput}`);
  assert.notEqual(noBrowser.status, 0, `找不到浏览器时不能以 0 退出（会冒充 PASS）：${noBrowserOutput}`);
  assert.match(noBrowserOutput, /NOT_MEASURED/, `找不到浏览器时必须明说未测：${noBrowserOutput}`);
  assert.doesNotMatch(noBrowserOutput, /(^|\n)\s*PASS\b/, '没跑浏览器时不能打印 PASS');
  assert.deepEqual(readdirSync(tempOut), [], '找不到浏览器时不该留下任何 run 目录（不伪造一次运行）');

  const helpRun = spawnSync(process.execPath, [scriptPath, '--help'], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000 });
  const helpOutput = `${helpRun.stdout || ''}${helpRun.stderr || ''}`;
  assert.equal(helpRun.status, 0, `--help 必须以 0 退出：${helpOutput}`);
  assert.match(helpOutput, /--stages/, '--help 输出要能被用户读懂');
  assert.match(helpOutput, /100,500,1200/, '--help 要写默认阶段');
  assert.doesNotMatch(helpOutput, /NOT_MEASURED/, '--help 不是一次测量，不该打未测');
} finally {
  /* 只收自己的临时空目录：非空说明有意外产物，留着给人看，不做递归删除。 */
  try {
    rmdirSync(tempOut);
  } catch {
    console.log(`NOTE  临时目录非空，保留现场：${tempOut}`);
  }
}
pass('CLI 负向：无浏览器以非 0 退出并明说 NOT_MEASURED，不留下假 run；--help 正常');

console.log('\nALL PASS  history benchmark contract');
