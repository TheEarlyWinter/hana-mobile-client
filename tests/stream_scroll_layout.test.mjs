/*
 * 真实浏览器布局夹具：滚动范围收缩时浏览器 clamp 出来的回退，不是用户上滑。
 *
 * 为什么必须在真浏览器里跑：
 *   「内容或可视高度变小 → 浏览器把 scrollTop 夹回新的最大值 → 抛一次 scroll」
 *   这条链是浏览器实现，不是我们的代码。假容器里可以随便摆越界位置，
 *   永远摆不出「没写 scrollTop 也被改小」这件事；只有真 Chromium 会这么干。
 *
 * 证据边界（写清楚，免得被当成真机结论）：
 *   - 这里读的是真实 Edge/Chromium 的 scrollTop/scrollHeight/clientHeight 与真实 scroll 事件；
 *   - 但它不是 Android WebView，也不是真机手势：用户上滑用 CDP 的滚轮事件走浏览器输入管线
 *     （不是直接写 scrollTop），仍然不等于手指拖动；
 *   - 本用例只证明「clamp 会被 onScroll 误判成上滑」这个机制，不证明真机首次上跳的具体触发源。
 *
 * 隔离：本机 loopback 静态假服务 + 独立临时 profile + 随机调试端口 + 隐藏窗口，
 * 不连主网关（24000）、不碰用户已开的浏览器。
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.HANA_SKIP_BROWSER_TESTS === '1';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..');
const PIN_SOURCE = path.join(ROOT, 'web', 'scroll-pin.js');
const RUN_TAG = `run-${new Date().toISOString().replace(/[-:.]/g, '')}-${process.pid}`;
const ARTIFACT_DIR = path.join(TEST_DIR, 'artifacts', 'stream-scroll-layout', RUN_TAG);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findEdge() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

if (SKIP) {
  console.log('SKIP  因 HANA_SKIP_BROWSER_TESTS 跳过真实浏览器布局夹具');
  process.exit(0);
}
const edgePath = findEdge();
if (!edgePath) {
  console.log('SKIP  找不到 Edge/Chrome，跳过真实浏览器布局夹具');
  process.exit(0);
}

/* ------------------------------------------------------------------ 夹具页面 */

/*
 * 页面只做三件事：把真实 web/scroll-pin.js 挂到一个真滚动容器上、按指令改布局/追加内容、
 * 把每次观察到的几何与 pinned 交回去。规则本身不在这里实现。
 */
const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>stream scroll layout fixture</title>
<style>
html,body{margin:0;padding:0;background:#fff;color:#111;font:16px/1.6 sans-serif}
/* 与真机一致的形状：固定高的滚动容器，内容比它长 */
#transcript{height:600px;overflow-y:auto;overflow-anchor:auto;padding:0 12px;box-sizing:border-box}
.turn{margin:0 0 12px;border:1px solid #ddd;border-radius:8px;box-sizing:border-box}
.turn p{margin:0 0 8px}
</style></head><body>
<div id="transcript"></div>
<script type="module">
import { createScrollPin } from '/scroll-pin.js';

const box = document.getElementById('transcript');
const pin = createScrollPin({ element: box, threshold: 160 });
pin.attach();

const scrollTops = [];
box.addEventListener('scroll', () => { scrollTops.push(box.scrollTop); }, { passive: true });

function frames(count = 3) {
  let left = count;
  return new Promise((resolve) => {
    const step = () => (left-- <= 0 ? resolve() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  });
}

function snap(tag) {
  const max = box.scrollHeight - box.clientHeight;
  const tail = box.lastElementChild;
  const tailRect = tail ? tail.getBoundingClientRect() : null;
  const boxRect = box.getBoundingClientRect();
  return {
    tag,
    top: box.scrollTop,
    height: box.scrollHeight,
    client: box.clientHeight,
    max: max,
    pinned: pin.isPinned(),
    nearBottom: pin.nearBottom(),
    scrollEvents: scrollTops.length,
    lastScrollTops: scrollTops.slice(-4),
    tailVisible: !!(tailRect && tailRect.bottom <= boxRect.bottom + 1),
  };
}

/** 6 轮 × 400px：够长，能滚，且视口上方留得下「变矮」的轮次。 */
function build() {
  box.replaceChildren();
  for (let i = 0; i < 6; i += 1) {
    const turn = document.createElement('div');
    turn.className = 'turn';
    turn.style.height = '400px';
    turn.textContent = '历史轮 ' + i;
    box.appendChild(turn);
  }
  return snap('built');
}

async function pinToBottom() {
  pin.pin();
  await frames(3);
  return snap('pinned');
}

/**
 * 视口上方的轮次变矮：定型后重排、代码块折叠、图片回落都会这样。
 * scrollTop 的下降完全是浏览器自己做的（clamp / 滚动锚定），这里没有任何手势。
 */
async function shrinkAbove(px) {
  const first = box.firstElementChild;
  first.style.height = px + 'px';
  await frames(3);
  return snap('shrunk');
}

/** 追加一段流式正文（真高 600px）。 */
function appendTail() {
  const turn = document.createElement('div');
  turn.className = 'turn';
  turn.id = 'tail';
  turn.style.height = '600px';
  turn.textContent = '最新输出';
  box.appendChild(turn);
}

async function follow() {
  const ok = pin.follow();
  await frames(3);
  return Object.assign({ followReturned: ok }, snap('follow'));
}

/** 与 web/style.css:3271-3275 同一条离屏隔离规则，只用于测量，不作为断言依据。 */
async function measureContentVisibility() {
  const before = snap('cv-before');
  const target = box.children[1];
  target.style.contain = 'layout style';
  target.style.contentVisibility = 'auto';
  target.style.containIntrinsicSize = 'auto 120px';
  await frames(4);
  return { before: before, after: snap('cv-after') };
}

window.__fixture = { pin, box, build, pinToBottom, shrinkAbove, appendTail, follow, snap, measureContentVisibility };
window.__ready = true;
</script>
</body></html>`;

/* ------------------------------------------------------------------ 本机静态假服务 */

async function startServer() {
  const pinSource = await fsp.readFile(PIN_SOURCE, 'utf8');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(PAGE);
      return;
    }
    if (url.pathname === '/scroll-pin.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(pinSource);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

/* ------------------------------------------------------------------ CDP */

async function startEdge(profile) {
  const env = {};
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    const actual = Object.keys(process.env).find((key) => key.toUpperCase() === name.toUpperCase());
    if (actual && process.env[actual]) env[name] = process.env[actual];
  }
  const child = spawn(edgePath, [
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
      if (child.exitCode !== null) throw new Error(`Edge exited ${child.exitCode}: ${stderr}`);
      try {
        const port = Number((await fsp.readFile(activePort, 'utf8')).split(/\r?\n/)[0]);
        if (Number.isInteger(port) && port > 0) return { child, port };
      } catch { /* DevToolsActivePort 还没写出来 */ }
      await sleep(100);
    }
    throw new Error(`Edge DevToolsActivePort not ready: ${stderr}`);
  } catch (error) {
    // 端口没等到也算「自己启动的」：child 是本函数 spawn 的，就在这里收回。
    // 只动自己的句柄，不按进程名或端口去猜别的浏览器。
    try { child.kill(); } catch { /* 已经退出 */ }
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
    } catch { /* Edge 还在起 */ }
    await sleep(100);
  }
  throw new Error('isolated Edge page target did not become ready');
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
    socket.addEventListener('error', () => reject(new Error('Edge CDP websocket connection failed')));
  });
  return {
    send(method, params = {}) {
      return new Promise((done, fail) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          fail(new Error(`CDP ${method} timeout`));
        }, 20_000);
        pending.set(id, { resolve: done, reject: fail, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { try { socket.close(); } catch { /* 已经关了 */ } },
  };
}

async function evaluate(cdp, expression) {
  const response = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
  }
  return response.result.value;
}

async function waitFor(cdp, expression, label, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await evaluate(cdp, expression);
    if (value) return value;
    await sleep(60);
  }
  throw new Error(`timeout waiting for ${label}`);
}

/* ------------------------------------------------------------------ 用例 */

let bad = 0;
function check(ok, name, detail) {
  if (ok) {
    console.log(`PASS  ${name}`);
    return;
  }
  bad += 1;
  console.log(`FAIL  ${name}\n      ${detail === undefined ? '' : detail}`);
}

async function run() {
  await fsp.mkdir(ARTIFACT_DIR, { recursive: true });
  const profile = await fsp.mkdtemp(path.join(ARTIFACT_DIR, 'browser-profile-'));
  const started = await startServer();
  let browser = null;
  let cdp = null;

  try {
    browser = await startEdge(profile);
    const wsUrl = await waitForPageTarget(browser.port);
    cdp = await connectCdp(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 411,
      height: 858,
      deviceScaleFactor: 2.625,
      mobile: true,
    });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${started.port}/` });
    await waitFor(cdp, 'window.__ready === true && !!window.__fixture', '夹具页面挂载真实 scroll-pin');

    const url = await evaluate(cdp, 'location.href');
    check(url.startsWith(`http://127.0.0.1:${started.port}/`), `夹具页面来自隔离 loopback（${url}）`);

    /* ---- 1. 建立长列表并贴底 ---- */
    const built = await evaluate(cdp, 'window.__fixture.build()');
    const pinned = await evaluate(cdp, 'window.__fixture.pinToBottom()');
    console.log(`BROWSER_LAYOUT pinned ${JSON.stringify(pinned)}`);
    check(pinned.max > 1200, '容器的滚动范围足够长', JSON.stringify(pinned));
    check(pinned.pinned === true, '贴底后 pinned=true');
    check(Math.abs(pinned.top - pinned.max) <= 2, '贴底后 scrollTop 落在最大值', JSON.stringify(pinned));

    /* ---- 2. 视口上方变矮：浏览器自己把 scrollTop 变小（无手势） ---- */
    const shrunk = await evaluate(cdp, 'window.__fixture.shrinkAbove(100)');
    console.log(`BROWSER_LAYOUT shrunk ${JSON.stringify({ before: pinned, after: shrunk })}`);
    check(shrunk.height < pinned.height, '真浏览器里内容确实变矮了（scrollHeight 下降）', `${pinned.height} → ${shrunk.height}`);
    check(shrunk.max < pinned.max, '滚动范围随之收缩', `${pinned.max} → ${shrunk.max}`);
    check(shrunk.top < pinned.top, '浏览器自己把 scrollTop 改小了（没有任何手势）', `${pinned.top} → ${shrunk.top}`);
    check(shrunk.scrollEvents > pinned.scrollEvents, '这次 clamp 真的抛了 scroll 事件', `${pinned.scrollEvents} → ${shrunk.scrollEvents}`);
    check(shrunk.nearBottom === true, '此时几何上仍贴着底', JSON.stringify(shrunk));
    check(shrunk.pinned === true, 'clamp 不能被当成用户上滑（仍是 pinned）', JSON.stringify(shrunk));

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    await fsp.writeFile(path.join(ARTIFACT_DIR, 'after-shrink.png'), Buffer.from(shot.data, 'base64'));

    /* ---- 3. 继续流式：仍然跟到底、最新内容可见 ---- */
    await evaluate(cdp, 'window.__fixture.appendTail()');
    const followed = await evaluate(cdp, 'window.__fixture.follow()');
    console.log(`BROWSER_LAYOUT followed ${JSON.stringify(followed)}`);
    check(followed.followReturned === true, 'pinned 状态下 follow() 返回 true', JSON.stringify(followed));
    check(Math.abs(followed.top - followed.max) <= 2, '追加内容后仍在底部', JSON.stringify(followed));
    check(followed.tailVisible === true, '最新一段落在容器可视区内', JSON.stringify(followed));

    /* ---- 4. 真手势上滑：立即脱钩 ---- */
    const rect = await evaluate(cdp, `(() => {
      const box = document.getElementById('transcript');
      const r = box.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: rect.x, y: rect.y, deltaX: 0, deltaY: -400, pointerType: 'mouse',
    });
    await evaluate(cdp, 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))');
    const gesture = await evaluate(cdp, 'window.__fixture.snap("gesture")');
    console.log(`BROWSER_LAYOUT gesture ${JSON.stringify(gesture)}`);
    check(gesture.top < followed.top - 50, '滚轮事件真的把视图往上带了', `${followed.top} → ${gesture.top}`);
    check(gesture.pinned === false, '用户手势上滑立即脱钩', JSON.stringify(gesture));

    /* ---- 5. 脱钩状态下再收缩：不许被拉回底部，也不许重新挂钩 ---- */
    const shrunkAgain = await evaluate(cdp, 'window.__fixture.shrinkAbove(60)');
    await evaluate(cdp, 'window.__fixture.appendTail()');
    const stayed = await evaluate(cdp, 'window.__fixture.follow()');
    console.log(`BROWSER_LAYOUT detached ${JSON.stringify({ shrunkAgain, stayed })}`);
    check(stayed.pinned === false, '布局收缩没有把翻历史的用户重新挂上', JSON.stringify(stayed));
    check(stayed.followReturned === false, '脱钩后 follow() 不跟', JSON.stringify(stayed));
    check(stayed.top < stayed.max - 100, '视图没有被拽到底', `top=${stayed.top} max=${stayed.max}`);

    /* ---- 6. content-visibility 只测量、不断言（计划里明说它是待核对项） ---- */
    const cv = await evaluate(cdp, 'window.__fixture.measureContentVisibility()');
    console.log(`BROWSER_LAYOUT content-visibility ${JSON.stringify(cv)}`);

    const state = { built, pinned, shrunk, followed, gesture, shrunkAgain, stayed, cv };
    await fsp.writeFile(path.join(ARTIFACT_DIR, 'measurements.json'), JSON.stringify(state, null, 2), 'utf8');
  } finally {
    // 先让这个独立浏览器通过自己建立的 CDP 自行退出，再用自有 child 句柄兜底。
    // 不按进程名/端口搜杀：那可能命中用户自己开的 Edge。
    try { await cdp?.send('Browser.close'); } catch { /* 已经关了 */ }
    try { cdp?.close(); } catch { /* ignore */ }
    const child = browser?.child || null;
    if (child) {
      const exitedByCdp = await Promise.race([
        once(child, 'exit').then(() => true),
        sleep(4000).then(() => false),
      ]);
      if (!exitedByCdp) {
        try { child.kill(); } catch { /* 已经退出 */ }
        await Promise.race([once(child, 'exit'), sleep(3000)]);
      }
      console.log(`BROWSER_EXIT byCdp=${exitedByCdp} exitCode=${child.exitCode} signal=${child.signalCode}`);
    } else {
      console.log('BROWSER_EXIT no-browser');
    }
    await new Promise((resolve) => started.server.close(resolve));
  }

  console.log(`\n${bad === 0 ? 'ALL PASS' : `${bad} TEST(S) FAILED`}`);
  console.log(`ARTIFACTS ${ARTIFACT_DIR}`);
  process.exit(bad === 0 ? 0 : 1);
}

run().catch((error) => {
  console.error('测试运行异常:', error);
  process.exit(1);
});
