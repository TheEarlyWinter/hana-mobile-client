/*
 * 真实浏览器红灯：加载更早历史后，原来正在看的那一段是否仍在屏幕原位。
 *
 * 被测行为：用户在历史顶部点「加载更早」，8 条更早轮次插到上方；原阅读段落应留在
 * 同一可见点。原段落一旦不在该点（hit-test 到别的段落或空白），就是阅读位置丢失。
 *
 * 与现有 history_read_anchor_layout.test.mjs 的区别：那条抓的是离屏轮次首次恢复高度
 * 时的跳位；本条抓的是 pagination view 自己的 beginPrepend/endPrepend 补偿窗口在
 * 前插 + content-visibility 收缩/恢复时是否守住原锚。
 *
 * 测量纪律（防止测试自己造成假阳性）：
 *   - 只从固定可见点 elementFromPoint 取原段落身份（dataset.pid），点击后各时间点
 *     只对同一个点做 hit-test，比对 pid；
 *   - 绝不对已离屏段落 getBoundingClientRect，绝不枚举全部 .md-p / .turn 读矩形；
 *   - 只有 hit-test 确认原段落仍可见时，才读它自己的 rect 作位移参考。
 *
 * 真实：web/style.css + themes/warm-paper.css、真实 #transcript、真实
 * history-pagination-view、真实「加载更早」按钮点击、生产默认 settleMs（不传）。
 * 仅 mock 数据来源：onLoadOlder 直接插 8 条真实文本轮次，与 main 探针
 * probe_load_more_default_passive.mjs 的前插场景一致。
 *
 * 隔离：loopback 静态服务 + 独立临时 profile（保留在 artifact 里）+ 随机调试端口，
 * 不连网络、不碰用户浏览器、不读凭据/真实会话。
 */

import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..');
const WEB_DIR = path.join(ROOT, 'web');
const RUN_TAG = `run-${new Date().toISOString().replace(/[-:.TZ]/g, '')}-${process.pid}`;
const ARTIFACT_DIR = path.join(TEST_DIR, 'artifacts', 'history-prepend-anchor-control', RUN_TAG);

const STYLE_FILES = ['themes/warm-paper.css', 'style.css'];

/** 与真实长会话同量级：10 轮 live + 每页 8 轮更早。 */
const LIVE_TURNS = 10;
const PAGE_TURNS = 8;
const PARAGRAPHS_PER_TURN = 6;
/** 点击后采样时间（ms）。生产 settleMs 默认 1200，不覆盖。 */
const SAMPLE_AT = [120, 400, 800, 1200, 1600, 2400, 3200];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

if (process.env.HANA_SKIP_BROWSER_TESTS === '1') {
  console.log('SKIP  因 HANA_SKIP_BROWSER_TESTS 跳过加载更早阅读锚点夹具');
  process.exit(0);
}
const browserPath = findBrowser();
if (!browserPath) {
  console.log('SKIP  找不到 Edge/Chrome，跳过加载更早阅读锚点夹具');
  process.exit(0);
}

/* ------------------------------------------------------------------ 夹具页面 */

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>history prepend anchor fixture</title>
${STYLE_FILES.map((rel) => `<link rel="stylesheet" href="/styles/${rel}">`).join('\n')}
<style>
/* 真机上由 .view 提供确定高度；这里只补这一条壳。 */
#fixture-shell{height:844px;display:flex;flex-direction:column}
</style>
</head><body>
<div id="fixture-shell"><div id="transcript" class="transcript"></div></div>
<script type="module" src="/fixture.js"></script>
</body></html>`;

const FIXTURE_JS = `import { createHistoryPaginationView } from '/history-pagination-view.js';

const box = document.getElementById('transcript');
const LIVE_TURNS = ${LIVE_TURNS};
const PAGE_TURNS = ${PAGE_TURNS};
const PARAGRAPHS_PER_TURN = ${PARAGRAPHS_PER_TURN};

function paragraphText(turn, index) {
  return '第' + turn + '轮第' + index + '段：这条结论依赖三个前提，任意一条不成立都要重新估计。'
    + '第一是输入分布与采样时一致，第二是缓存窗口内的状态没有被并发写入破坏，'
    + '第三是下游消费者按约定顺序读取。三者同时偏一点点，误差就会在长链路上被放大，'
    + '所以这里把每一步的观测值和假设都写下来，便于回看时判断当时到底卡在哪一环。';
}

function turn(turnId) {
  const node = document.createElement('div');
  node.className = 'turn assistant';
  node.dataset.turn = String(turnId);
  const head = document.createElement('div');
  head.className = 'turn-head';
  const name = document.createElement('span');
  name.className = 'turn-name';
  name.textContent = '第' + turnId + '轮';
  head.appendChild(name);
  const main = document.createElement('div');
  main.className = 'turn-main';
  const body = document.createElement('div');
  body.className = 'turn-body';
  for (let i = 0; i < PARAGRAPHS_PER_TURN; i += 1) {
    const p = document.createElement('p');
    p.className = 'md-p';
    p.dataset.pid = 't' + turnId + 'p' + i;
    p.textContent = paragraphText(turnId, i);
    body.appendChild(p);
  }
  main.appendChild(body);
  node.appendChild(head);
  node.appendChild(main);
  return node;
}

let pageNo = 0;
/* 生产默认：不传 settleMs / sampleMs / stableMs。 */
const view = createHistoryPaginationView({
  document,
  container: box,
  onLoadOlder: () => loadOlder(),
});

function loadOlder() {
  pageNo += 1;
  view.setState({ hasMore: true, loading: true });
  view.beginPrepend();
  for (let i = 0; i < PAGE_TURNS; i += 1) view.append(turn('old' + pageNo + '_' + i));
  view.endPrepend();
  view.setState({ hasMore: true, loading: false });
}

function frames(count = 3) {
  let left = count;
  return new Promise((resolve) => {
    const step = () => (left-- <= 0 ? resolve() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  });
}

function build() {
  box.replaceChildren();
  for (let i = 0; i < LIVE_TURNS; i += 1) box.appendChild(turn('live' + i));
  view.setState({ hasMore: true, loading: false });
  return diag();
}

/** 只读滚动量与节点数；不碰任何段落/轮次矩形。 */
function diag() {
  const bar = document.querySelector('.history-pagination-bar');
  const firstTurn = box.querySelector('.turn');
  return {
    top: Math.round(box.scrollTop),
    height: Math.round(box.scrollHeight),
    client: Math.round(box.clientHeight),
    max: Math.round(box.scrollHeight - box.clientHeight),
    turns: box.querySelectorAll('.turn').length,
    barHidden: bar ? bar.hidden === true : null,
    firstTurnContentVisibility: firstTurn ? getComputedStyle(firstTurn).contentVisibility : null,
    overflowAnchor: getComputedStyle(box).overflowAnchor,
  };
}

function toTop() {
  box.scrollTop = 0;
  return frames(6).then(diag);
}

/* 固定可见点：只在初始取身份时确定一次；之后所有 hit-test 都用它。 */
let fixed = null;
let expectedPid = ''; /* 原段落身份；点击后只认它 */

function hitParagraph() {
  if (!fixed) return null;
  const hit = document.elementFromPoint(fixed.x, fixed.y);
  return hit && hit.closest ? hit.closest('.md-p') : null;
}

/**
 * 初始取锚：只从可见点 elementFromPoint 取段落；点选在消息区域内的固定位置。
 * 返回锚点身份；rect 只在此时（锚点可见）读一次，用于确认点落在段内。
 */
function pickAnchor() {
  const r = box.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2);
  const candidates = [96, 160, 240, 320].map((dy) => Math.round(r.top + dy));
  fixed = null;
  let para = null;
  for (const y of candidates) {
    const hit = document.elementFromPoint(x, y);
    const p = hit && hit.closest ? hit.closest('.md-p') : null;
    if (p) { para = p; fixed = { x, y }; break; }
  }
  if (!para) return { pid: '', y: null, anchorTop: null, anchorBottom: null };
  expectedPid = para.dataset.pid;
  const ar = para.getBoundingClientRect();
  return {
    pid: para.dataset.pid,
    y: fixed.y,
    anchorTop: Math.round(ar.top),
    anchorBottom: Math.round(ar.bottom),
  };
}

/** 点击后各时间点：仅对同一固定点 hit-test；只有仍是原段落时才读 rect。 */
function anchorAt() {
  const p = hitParagraph();
  if (!p) return { pid: '', top: null, connected: anchorEl ? anchorEl.isConnected === true : null };
  const same = p.dataset.pid === expectedPid;
  const ar = same ? p.getBoundingClientRect() : null;
  return { pid: p.dataset.pid, top: ar ? Math.round(ar.top) : null, connected: anchorEl ? anchorEl.isConnected === true : null };
}

/* 原段落节点是否还在文档里（不读矩形，不算视觉位置）。 */
let anchorEl = null;
function rememberAnchor() {
  anchorEl = hitParagraph();
  return anchorEl ? anchorEl.isConnected === true : null;
}

function buttonCenter() {
  const b = document.querySelector('.history-load-older');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    visible: r.top >= 0 && r.bottom <= window.innerHeight,
    disabled: b.disabled === true,
  };
}

window.__fx = { build, diag, toTop, pickAnchor, anchorAt, rememberAnchor, buttonCenter, frames };
window.__ready = true;
`;

/* ------------------------------------------------------------------ 静态服务 */

async function startServer() {
  const styles = new Map();
  for (const rel of STYLE_FILES) styles.set(rel, await fsp.readFile(path.join(WEB_DIR, rel), 'utf8'));
  const viewSrc = await fsp.readFile(path.join(WEB_DIR, 'history-pagination-view.js'), 'utf8');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (type, body) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    if (url.pathname === '/') return send('text/html; charset=utf-8', PAGE);
    if (url.pathname === '/fixture.js') return send('text/javascript; charset=utf-8', FIXTURE_JS);
    if (url.pathname === '/history-pagination-view.js') return send('text/javascript; charset=utf-8', viewSrc);
    if (url.pathname.startsWith('/styles/')) {
      const css = styles.get(url.pathname.slice('/styles/'.length));
      if (css !== undefined) return send('text/css; charset=utf-8', css);
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

/* ------------------------------------------------------------------ CDP（复用现有夹具规范） */

async function startBrowser(profile) {
  const env = {};
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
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
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2000); });
  const activePort = path.join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + 20_000;
  try {
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`browser exited ${child.exitCode}: ${stderr}`);
      try {
        const port = Number((await fsp.readFile(activePort, 'utf8')).split(/\r?\n/)[0]);
        if (Number.isInteger(port) && port > 0) return { child, port, stderr: () => stderr };
      } catch { /* 端口文件还没写 */ }
      await sleep(100);
    }
    throw new Error(`DevToolsActivePort not ready: ${stderr}`);
  } catch (error) {
    try { child.kill(); } catch { /* 已退出 */ }
    throw error;
  }
}

async function waitForPageTarget(port) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const page = (await response.json()).find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch { /* 还在起 */ }
    await sleep(100);
  }
  throw new Error('isolated browser page target did not become ready');
}

async function connectCdp(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(message.error.message || 'CDP command failed'));
    else waiter.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', () => reject(new Error('browser CDP websocket connection failed')));
  });
  return {
    send(method, params = {}) {
      return new Promise((done, fail) => {
        const id = ++sequence;
        const timer = setTimeout(() => { pending.delete(id); fail(new Error(`CDP ${method} timeout`)); }, 20_000);
        pending.set(id, { resolve: done, reject: fail, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { try { socket.close(); } catch { /* 已关 */ } },
  };
}

async function evaluate(cdp, expression) {
  const response = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
  }
  return response.result.value;
}

async function waitFor(cdp, expression, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, expression)) return true;
    await sleep(60);
  }
  throw new Error(`timeout waiting for ${label}`);
}

/* ------------------------------------------------------------------ 主流程 */

let bad = 0;
const failures = [];
function check(ok, name, detail) {
  if (ok) { console.log(`PASS  ${name}`); return; }
  bad += 1;
  failures.push({ name, detail });
  console.log(`FAIL  ${name}\n      ${detail === undefined ? '' : detail}`);
}

async function clickLoadOlder(cdp) {
  const rect = await evaluate(cdp, 'window.__fx.buttonCenter()');
  check(Boolean(rect && rect.visible && !rect.disabled), '「加载更早」按钮在可见区域且可点', JSON.stringify(rect));
  if (!rect || !rect.visible) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1, pointerType: 'mouse' });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1, pointerType: 'mouse' });
  return true;
}

async function runLoad(cdp, label, round) {
  const toTop = await evaluate(cdp, 'window.__fx.toTop()');
  const picked = await evaluate(cdp, 'window.__fx.pickAnchor()');
  const anchorConnected = await evaluate(cdp, 'window.__fx.rememberAnchor()');
  check(Boolean(picked.pid), `${label}：固定可见点上确实取到段落锚点`, JSON.stringify(picked));
  check(anchorConnected === true, `${label}：取到的锚点段落节点在文档里`, JSON.stringify({ pid: picked.pid, connected: anchorConnected }));
  const before = await evaluate(cdp, 'window.__fx.diag()');
  check(before.barHidden === false, `${label}：加载更早控制带可见`, JSON.stringify(before));
  const turnsBefore = before.turns;

  const clicked = await clickLoadOlder(cdp);
  const t0 = Date.now();
  const samples = [];
  let firstLoss = null;
  if (clicked) {
    for (const at of SAMPLE_AT) {
      const wait = at - (Date.now() - t0);
      if (wait > 0) await sleep(wait);
      const hit = await evaluate(cdp, 'window.__fx.anchorAt()');
      const diag = await evaluate(cdp, 'window.__fx.diag()');
      const sample = {
        at,
        pid: hit.pid,
        same: hit.pid === picked.pid,
        anchorTop: hit.top,
        anchorConnected: hit.connected,
        top: diag.top,
        height: diag.height,
        turns: diag.turns,
        barHidden: diag.barHidden,
      };
      samples.push(sample);
      if (!sample.same && firstLoss === null) firstLoss = sample;
    }
  }

  const finalDiag = await evaluate(cdp, 'window.__fx.diag()');
  /* 只在「命中原段落 + 有安全 top 读数」的样本上算漂移；失去身份的样本不参与。 */
  const sameSamples = samples.filter((sample) => sample.same && typeof sample.anchorTop === 'number');
  const maxAnchorDrift = sameSamples.length && typeof picked.anchorTop === 'number'
    ? Math.max(...sameSamples.map((sample) => Math.abs(sample.anchorTop - picked.anchorTop)))
    : null;
  console.log(`MEAS ${label} ${JSON.stringify({ round, picked, before, samples, finalDiag, maxAnchorDrift, sameSampleCount: sameSamples.length })}`);

  check(finalDiag.turns === turnsBefore + PAGE_TURNS, `${label}：点击确实前插了 ${PAGE_TURNS} 条更早轮次（夹具有效）`, JSON.stringify({ turnsBefore, turnsAfter: finalDiag.turns }));
  check(
    firstLoss === null,
    `${label}：点击后原段落仍留在同一可见点（阅读位置保持）`,
    firstLoss === null ? '' : `首次丢失于 ${firstLoss.at}ms：原锚 ${picked.pid}，该点 hit-test 变成 ${firstLoss.pid || '(无段落)'}`
      + `；末次采样 ${samples[samples.length - 1].at}ms 为 ${samples[samples.length - 1].pid || '(无段落)'}`
      + `（原节点 connected=${samples[samples.length - 1].anchorConnected}）`
      + `；scrollTop ${before.top}->${firstLoss.top}，height ${before.height}->${firstLoss.height}，turns ${turnsBefore}->${firstLoss.turns}`,
  );
  if (maxAnchorDrift !== null) {
    check(
      maxAnchorDrift <= 2,
      `${label}：命中原段落的样本相对初始屏幕位置漂移 ≤ 2px`,
      JSON.stringify({ maxAnchorDrift, sameSampleCount: sameSamples.length }),
    );
  } else {
    console.log(`NOTE  ${label}：没有同时满足「命中原段落 + 有安全 top 读数」的样本，漂移断言未触发（身份丢失已由上一条断言覆盖）`);
  }
  return { label, round, picked, before, samples, finalDiag, firstLoss, maxAnchorDrift, sameSampleCount: sameSamples.length };
}

async function run() {
  await fsp.mkdir(ARTIFACT_DIR, { recursive: true });
  const profile = await fsp.mkdtemp(path.join(ARTIFACT_DIR, 'profile-'));
  const started = await startServer();
  let browser = null;
  let cdp = null;
  const meta = {
    kind: 'browser-prepend-anchor-layout',
    target: 'production CSS + web/history-pagination-view.js',
    viewport: '411x844 dpr2.625',
    settleMs: 'default 1200 (not passed)',
    liveTurns: LIVE_TURNS,
    pageTurns: PAGE_TURNS,
    sampleAt: SAMPLE_AT,
    browserPath,
    profile,
    startedAt: new Date().toISOString(),
  };

  try {
    browser = await startBrowser(profile);
    cdp = await connectCdp(await waitForPageTarget(browser.port));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 411, height: 844, deviceScaleFactor: 2.625, mobile: true });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${started.port}/` });
    await waitFor(cdp, 'window.__ready === true && !!window.__fx', '夹具挂载');
    await evaluate(cdp, 'window.__fx.build()');
    await evaluate(cdp, 'window.__fx.frames(3)');
    const loaded = await evaluate(cdp, 'window.__fx.diag()');
    console.log(`DIAG loaded ${JSON.stringify(loaded)}`);

    check(loaded.turns === LIVE_TURNS, '夹具装了预期数量的 live 轮次', JSON.stringify(loaded));
    check(loaded.firstTurnContentVisibility === 'auto', '真实 content-visibility 生效（离屏轮次仍按 auto 处理）', JSON.stringify(loaded));
    check(loaded.overflowAnchor === 'auto', '容器原生锚定仍是 auto（生产 CSS 未被测试覆盖）', JSON.stringify(loaded));

    const first = await runLoad(cdp, 'load-older#1', 1);

    /* 真机失败发生在连续第二次加载；第一遍仍守锚时再点一次。 */
    let second = null;
    if (first.firstLoss === null) {
      second = await runLoad(cdp, 'load-older#2', 2);
    } else {
      console.log('NOTE  第一次加载已丢失原锚，不再追加第二次');
    }

    const data = { meta, loaded, rounds: [first, second].filter(Boolean) };
    await fsp.writeFile(path.join(ARTIFACT_DIR, 'measurements.json'), JSON.stringify(data, null, 2), 'utf8');
  } finally {
    try { await cdp?.send('Browser.close'); } catch { /* 已关 */ }
    try { cdp?.close(); } catch { /* ignore */ }
    const child = browser?.child || null;
    if (child) {
      const exited = await Promise.race([once(child, 'exit').then(() => true), sleep(4000).then(() => false)]);
      if (!exited) {
        try { child.kill(); } catch { /* 已退出 */ }
        await Promise.race([once(child, 'exit'), sleep(3000)]);
      }
      console.log(`BROWSER_EXIT byCdp=${exited} exitCode=${child.exitCode} stderr=${JSON.stringify((browser.stderr() || '').slice(-400))}`);
    }
    await new Promise((resolve) => started.server.close(resolve));
    meta.finishedAt = new Date().toISOString();
    meta.failures = failures;
    meta.verdict = bad === 0 ? 'PASS' : 'RED';
    await fsp.writeFile(path.join(ARTIFACT_DIR, 'run-meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  }

  console.log(`\n${bad === 0 ? 'ALL PASS' : `${bad} CHECK(S) FAILED`}`);
  console.log(`ARTIFACTS ${ARTIFACT_DIR}`);
  if (bad > 0) {
    for (const failure of failures) console.log(`RED_REASON ${failure.name}: ${failure.detail}`);
  }
  process.exit(bad === 0 ? 0 : 1);
}

run().catch((error) => {
  console.error('测试运行异常:', error);
  process.exit(2);
});
