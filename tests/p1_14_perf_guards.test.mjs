/* P1-14 的几处性能护栏
 *
 * 14a workspace 搜索：readdir 回来后先做预算判定再排序。旧顺序是「排序 → 逐项计预算」，
 *     对一个马上就要被丢弃的目录仍然付了 localeCompare 的钱；超大目录（几万条）更明显。
 *
 * 14d 下载文件名冲突判定：查 DownloadManager 全表（无 LIMIT）+ 逐个 File.exists 都是同步
 *     IO，原来发生在点「下载」那一刻的 UI 线程上。
 *
 * 14e 卡片标签栏：在每秒一次的计时器刷新链上全量重建，标签会丢焦点、动画从头来过，
 *     而绝大多数秒里卡片集合和激活项都没变。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchLocalWorkspace } from '../gateway/workspace-search.mjs';

const searchSrc = fs.readFileSync(fileURLToPath(new URL('../gateway/workspace-search.mjs', import.meta.url)), 'utf8');
const tabsSrc = fs.readFileSync(fileURLToPath(new URL('../web/casual-call-view.js', import.meta.url)), 'utf8');
const javaSrc = fs.readFileSync(
  fileURLToPath(new URL('../android/src/com/hanamobile/app/MainActivity.java', import.meta.url)),
  'utf8',
);

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

/* ------------------------------- 14a ------------------------------- */

await t('预算不够时不再对整目录排序：一个超时目录不会拖慢整体', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-search-budget-'));
  try {
    // 造一个够大的目录：排序本身要花时间，而 maxVisited 会马上用尽。
    const names = [];
    for (let i = 0; i < 600; i += 1) names.push(`file-${String(i).padStart(4, '0')}-data.txt`);
    await Promise.all(names.map((n) => fsp.writeFile(path.join(root, n), 'x')));

    // maxVisited=1：第一项就把预算用光，后续目录（含排序）都该被跳过。
    const result = await searchLocalWorkspace(root, 'data', { maxVisited: 1, maxDurationMs: 5000, maxResults: 10 });
    assert.equal(result.truncated, true, '预算用尽应标 truncated');
    assert.ok(result.results.length <= 1, `不该超过预算，实际 ${result.results.length}`);
  } finally {
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

await t('源码顺序：预算门在 localeCompare 之前', () => {
  const readdirAt = searchSrc.indexOf('await fsp.readdir(current.absDir');
  const sortAt = searchSrc.indexOf('entries.sort((a, b) => a.name.localeCompare(b.name))');
  assert.ok(readdirAt > 0, '没找到 readdir');
  assert.ok(sortAt > readdirAt, '没找到排序');
  const between = searchSrc.slice(readdirAt, sortAt);
  assert.match(
    between,
    /if \(visited >= maxVisited \|\| Date\.now\(\) - startedAt >= maxDurationMs\) \{\s*truncated = true;\s*break;/,
    'readdir 与 sort 之间必须有一道预算门',
  );
});

await t('超大目录跳过排序（阈值有声明）', () => {
  assert.match(searchSrc, /const MAX_SORTABLE_ENTRIES = 2000;/, '缺阈值常量');
  assert.match(
    searchSrc,
    /if \(entries\.length <= MAX_SORTABLE_ENTRIES\) \{\s*entries\.sort\(/,
    '排序应被阈值包住',
  );
});

/* ------------------------------- 14d ------------------------------- */

await t('下载文件名判定挪到后台线程，主线程只接结果', () => {
  assert.match(javaSrc, /private final ExecutorService downloadNameWorker = Executors\.newSingleThreadExecutor\(\);/, '缺后台线程');
  assert.match(javaSrc, /downloadNameWorker\.shutdownNow\(\);/, 'onDestroy 应关掉它');

  const at = javaSrc.indexOf('private void handleDownloadStart(');
  assert.ok(at > 0, '没找到 handleDownloadStart');
  const body = javaSrc.slice(at, at + 2600);
  assert.match(body, /downloadNameWorker\.execute\(/, '重活应交给后台线程');
  // knownDownloadNames（DownloadManager 全表查询）必须只在后台那段里出现。
  const mainPart = body.slice(0, body.indexOf('downloadNameWorker.execute('));
  assert.ok(!/knownDownloadNames\(\)/.test(mainPart), 'UI 线程段不该直接查 DownloadManager');
  assert.match(body, /runOnUiThread\(/, '算完要回主线程弹确认框');
});

await t('确认框与新线程的分工在源码上成立', () => {
  assert.match(javaSrc, /private void showDownloadConfirm\(Uri target, String fileName, String userAgent, String mimeType\)/, '缺抽出来的确认框方法');
  const at = javaSrc.indexOf('private void showDownloadConfirm(');
  const body = javaSrc.slice(at, at + 1600);
  assert.ok(!/knownDownloadNames|DownloadManager/.test(body), '确认框里不该再有 DownloadManager 查询');
  assert.match(body, /enqueueWorkspaceDownload\(/, '仍在确认后入队');
});

/* ------------------------------- 14e ------------------------------- */

await t('标签栏按签名复用，不每秒重建', () => {
  assert.match(tabsSrc, /let cardTabsSignature = '';/, '缺签名状态');
  const at = tabsSrc.indexOf('function renderCardTabs()');
  assert.ok(at > 0, '没找到 renderCardTabs');
  const body = tabsSrc.slice(at, at + 1400);
  // 签名只由「激活项 + 卡片标题序列」决定，与时间无关。
  assert.match(body, /const signature = `\$\{state\.activeCardIndex\}/, '签名应包含激活项');
  assert.match(body, /if \(signature === cardTabsSignature\) return;/, '签名不变时应直接返回');
  // 清空与重建必须在签名判定之后（needsTabs=false 分支里也有一次清空，要跳过它）。
  const gateAt = body.indexOf('if (signature === cardTabsSignature) return;');
  const clearAt = body.indexOf("cardTabs.textContent = '';", gateAt);
  assert.ok(gateAt > 0, '应有签名判定');
  assert.ok(clearAt > gateAt, '清空必须发生在判定之后，否则等于没复用');
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
