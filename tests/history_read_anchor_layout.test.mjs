/*
 * 真实浏览器夹具：旧长轮次首次恢复真实高度时的阅读跳位。
 *
 * 被测行为（这就是这条测试要抓的 break）：
 *   已完成的长对话里，早期轮次受 #transcript 的 content-visibility:auto + contain-intrinsic-size
 *   控制，离屏时并不持有真实高度。用户从底部慢慢往上翻，某些旧轮次第一次被真正渲染，高度从
 *   占位值跳到真实值，它上面的内容一下子变高几百到几千 px。此时若 `.transcript` 关掉了浏览器
 *   滚动锚定（overflow-anchor:none），浏览器不会补偿 scrollTop，读者眼前的文字就整体跳掉。
 *
 * 记账口径（不看源码字符串，只看读者看到的位移）：
 *   jump = 同一段文字的视口位移 - 这一步输入本来该造成的位移。
 *   没有布局变化时 jump≈0；锚定关掉又发生恢复时 jump≈恢复的高度。
 *
 * 同一进程里跑三个全新页面、同样内容，分两组：
 *
 *   ① 旧布局受控 A/B（两个页面都由夹具**显式重建旧几何**：每个 .turn 上写 flex-shrink:1，
 *      除了容器锚定策略之外，内容、尺寸、输入完全相同）：
 *        anchor=auto  —— 容器锚定 auto（旧布局 + 锚定打开：不应该跳）
 *        anchor=none  —— 强制回 none（正对照，同样旧布局：必须跳出大截）
 *      这样「auto 不跳」不是空断言：同一份旧布局在 none 下必须跳。
 *
 *   ② 当前生产布局回归（production 不做任何覆盖，真实 style.css 的
 *      `.transcript > .turn { flex-shrink: 0 }` 生效）：旧轮次离屏不再塌缩，因此不再要求
 *      「首次恢复」发生，只要求翻阅、再次经过与贴底都不跳。
 *
 * 两组页面各自的模式由 diag 里的 nearTurn.flexShrink 自检（legacy 必须是 1，production 必须是 0），
 * 防止「旧布局 A/B」与「当前布局」被混淆。
 *
 * 证据边界：真 Chromium 的真实布局与真实 content-visibility 恢复、真实输入管线（CDP 触摸手势，
 * 必要时退到滚轮），但不是 Android WebView，也不是手指在手机上滑。这里能证明机制与修复方向，
 * 真机数值仍需另测。
 *
 * 隔离：本机 loopback 静态服务 + 独立临时 profile + 随机调试端口 + 隐藏窗口。不连主网关，
 * 不碰用户已开的浏览器；只关掉本进程自己启动的那个。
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
const RUN_TAG = `run-${new Date().toISOString().replace(/[-:.]/g, '')}-${process.pid}`;
const ARTIFACT_DIR = path.join(TEST_DIR, 'artifacts', 'history-read-anchor-layout', RUN_TAG);

/** 只引入影响消息流布局的样式表（层级顺序与 scripts/build-web.mjs 的 STYLES 一致）。 */
const STYLE_FILES = ['themes/warm-paper.css', 'style.css'];

const TURN_COUNT = 16;
const PARAGRAPHS_PER_TURN = 8;
/** 每一步往历史方向翻多少 CSS px。 */
const STEP_PX = 240;
/** 真实阅读位置允许的额外跳位（CSS px）。 */
const JUMP_BUDGET = 16;
/** 正对照里「关掉锚定必须跳」的下限，远大于任何正常输入位移。 */
const BREAK_MIN_JUMP = 100;
/** 「确实发生过首次恢复」的最小累计高度。 */
const MIN_RESTORED_PX = 600;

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

if (process.env.HANA_SKIP_BROWSER_TESTS === '1') {
  console.log('SKIP  因 HANA_SKIP_BROWSER_TESTS 跳过真实浏览器阅读锚点夹具');
  process.exit(0);
}
const edgePath = findEdge();
if (!edgePath) {
  console.log('SKIP  找不到 Edge/Chrome，跳过真实浏览器阅读锚点夹具');
  process.exit(0);
}

/* ------------------------------------------------------------------ 夹具页面 */

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>history read anchor fixture</title>
${STYLE_FILES.map((rel) => `<link rel="stylesheet" href="/styles/${rel}">`).join('\n')}
<style>
/* 只补一条：把真实 #transcript 放进一个有确定高度的竖向 flex 壳里（真机上由 .view 提供）。 */
#fixture-shell{height:844px;display:flex;flex-direction:column}
</style>
</head><body>
<div id="fixture-shell"><div id="transcript" class="transcript"></div></div>
<script type="module" src="/fixture.js"></script>
</body></html>`;

const FIXTURE_JS = `const box = document.getElementById('transcript');
const params = new URLSearchParams(location.search);
const anchorMode = params.get('anchor') || '';

/* A/B 的唯一变量：容器锚定策略。生产 CSS 说什么就是什么，除非显式覆盖。 */
if (anchorMode === 'none') box.style.overflowAnchor = 'none';
if (anchorMode === 'auto') box.style.overflowAnchor = 'auto';

/* 旧布局受控重建：auto / none 两个变体显式写 flex-shrink:1，把「离屏轮次会被 flex 压扁」的旧几何
 * 原样造出来（生产 CSS 现在是 flex-shrink:0，不加这一行就复现不出旧行为）。
 * production 不加任何覆盖，继续走真实 CSS。 */
const LEGACY_LAYOUT = anchorMode === 'auto' || anchorMode === 'none';

const TURN_COUNT = ${TURN_COUNT};
const PARAGRAPHS_PER_TURN = ${PARAGRAPHS_PER_TURN};

function paragraphText(turn, index) {
  return '第' + turn + '轮第' + index + '段：把这条结论摊开看，它依赖三个前提，'
    + '任何一条不成立都要重新估计。第一是输入分布与采样时一致，第二是缓存窗口内的状态没有被并发写入破坏，'
    + '第三是下游消费者按约定顺序读取。三者同时偏一点点，误差就会在长链路上被放大，'
    + '所以这里把每一步的观测值和假设都写下来，便于回看时判断当时到底卡在哪一环。';
}

function build() {
  box.replaceChildren();
  for (let turn = 0; turn < TURN_COUNT; turn += 1) {
    const node = document.createElement('div');
    node.className = 'turn assistant';
    node.dataset.turn = String(turn);
    if (LEGACY_LAYOUT) node.style.flexShrink = '1';

    const head = document.createElement('div');
    head.className = 'turn-head';
    const name = document.createElement('span');
    name.className = 'turn-name';
    name.textContent = '第' + turn + '轮';
    head.appendChild(name);

    const main = document.createElement('div');
    main.className = 'turn-main';
    const body = document.createElement('div');
    body.className = 'turn-body';
    for (let i = 0; i < PARAGRAPHS_PER_TURN; i += 1) {
      const p = document.createElement('p');
      p.className = 'md-p';
      p.dataset.pid = 't' + turn + 'p' + i;
      p.textContent = paragraphText(turn, i);
      body.appendChild(p);
    }
    main.appendChild(body);
    node.appendChild(head);
    node.appendChild(main);
    box.appendChild(node);
  }
  return diag();
}

function frames(count = 3) {
  let left = count;
  return new Promise((resolve) => {
    const step = () => (left-- <= 0 ? resolve() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  });
}

/**
 * 几何快照只读滚动总量与「当前可见位置那一个外层轮」。
 * 不枚举所有 .turn / .md-p：那会把未进视口的子树都问一遍。
 */
function diag() {
  const style = getComputedStyle(box);
  const rect = box.getBoundingClientRect();
  const hit = document.elementFromPoint(Math.round(rect.left + rect.width / 2), Math.round(rect.top + 96));
  const nearTurn = hit && hit.closest ? hit.closest('.turn') : null;
  return {
    anchorMode: anchorMode || '(production)',
    overflowAnchor: style.overflowAnchor,
    top: Math.round(box.scrollTop),
    height: Math.round(box.scrollHeight),
    client: Math.round(box.clientHeight),
    max: Math.round(box.scrollHeight - box.clientHeight),
    nearTurn: nearTurn ? { index: nearTurn.dataset.turn || '', height: Math.round(nearTurn.getBoundingClientRect().height), flexShrink: getComputedStyle(nearTurn).flexShrink } : null,
  };
}

/** 打开会话就是「直接到底」，不经过中间轮次，符合首次恢复的前提。 */
async function toBottom() {
  box.scrollTop = box.scrollHeight;
  await frames(6);
  return diag();
}

let anchorEl = null;

/**
 * 只从「当前看得见的那一点」取锚点：elementFromPoint + closest。
 * 不扫全部 .md-p、不对未进视口的轮次读矩形——那会提前碰未恢复的子树，
 * 把「首次恢复」变成测试自己触发的。
 */
function pickAnchor() {
  const rect = box.getBoundingClientRect();
  const points = [
    { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + 96) },
    { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) },
  ];
  anchorEl = null;
  for (const point of points) {
    const hit = document.elementFromPoint(point.x, point.y);
    const para = hit && hit.closest ? hit.closest('.md-p') : null;
    if (para) { anchorEl = para; break; }
  }
  const r = anchorEl ? anchorEl.getBoundingClientRect() : null;
  return {
    pid: anchorEl && anchorEl.dataset ? (anchorEl.dataset.pid || '') : '',
    top: r ? r.top : null,
    before: diag(),
  };
}

function measureAnchor() {
  if (!anchorEl || !anchorEl.getBoundingClientRect) return { pid: '', top: null, gone: true };
  const r = anchorEl.getBoundingClientRect();
  return { pid: anchorEl.dataset ? (anchorEl.dataset.pid || '') : '', top: r.top, gone: anchorEl.isConnected !== true };
}

function settle() { return frames(3); }

/** 追加内容并像 follow() 那样贴底，确认锚定打开后贴底没被拽走。 */
async function appendAndPin(paragraphs = 6) {
  const last = box.lastElementChild;
  const body = last ? last.querySelector('.turn-body') : null;
  if (body) {
    for (let i = 0; i < paragraphs; i += 1) {
      const p = document.createElement('p');
      p.className = 'md-p';
      p.dataset.pid = 'tail' + i;
      p.textContent = paragraphText('tail', i);
      body.appendChild(p);
    }
  }
  await frames(2);
  box.scrollTop = box.scrollHeight;
  await frames(4);
  return diag();
}

window.__fx = { build, diag, toBottom, pickAnchor, measureAnchor, settle, appendAndPin };
window.__ready = true;
`;

/* ------------------------------------------------------------------ 本机静态假服务 */

async function startServer() {
  const styles = new Map();
  for (const rel of STYLE_FILES) styles.set(rel, await fsp.readFile(path.join(WEB_DIR, rel), 'utf8'));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (type, body) => {
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(body);
    };
    if (url.pathname === '/' || url.pathname === '/index.html') return send('text/html; charset=utf-8', PAGE);
    if (url.pathname === '/fixture.js') return send('text/javascript; charset=utf-8', FIXTURE_JS);
    if (url.pathname.startsWith('/styles/')) {
      const css = styles.get(url.pathname.slice('/styles/'.length));
      if (css !== undefined) return send('text/css; charset=utf-8', css);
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

async function waitFor(cdp, expression, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, expression)) return true;
    await sleep(60);
  }
  throw new Error(`timeout waiting for ${label}`);
}

/* ------------------------------------------------------------------ 输入 */

const INPUT = { kind: 'touchdrag', sign: 1, ratio: 1 };

async function containerCenter(cdp) {
  return evaluate(cdp, `(() => {
    const r = document.getElementById('transcript').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
}

/**
 * 真触摸序列：touchStart → 多次 touchMove → touchEnd。
 * 手指往下拖（y 变大）= 往历史方向翻；走的浏览器输入管线与手指在手机上滑是同一条。
 */
async function dispatchTouchDrag(cdp, dist) {
  const { x, y } = await containerCenter(cdp);
  const startY = Math.round(y - dist / 2);
  const move = (type, py) => cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: type === 'touchEnd' ? [] : [{ x, y: py, radiusX: 6, radiusY: 6, force: 1 }],
  });
  await move('touchStart', startY);
  const steps = 6;
  for (let i = 1; i <= steps; i += 1) {
    await move('touchMove', Math.round(startY + (dist * i) / steps));
    await sleep(12);
  }
  // 松手前停住：手指静止再抬手，不产生 fling 惯性（否则多滚的那段会被误当成跳位）
  for (let i = 0; i < 3; i += 1) {
    await move('touchMove', startY + dist);
    await sleep(60);
  }
  await move('touchEnd', startY + dist);
}

async function dispatchScroll(cdp, dist) {
  const center = await containerCenter(cdp);
  if (INPUT.kind === 'wheel') {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: center.x, y: center.y, deltaX: 0, deltaY: -dist * INPUT.sign, pointerType: 'mouse',
    });
    return;
  }
  if (INPUT.kind === 'touchdrag') {
    await dispatchTouchDrag(cdp, dist * INPUT.sign);
    return;
  }
  await cdp.send('Input.synthesizeScrollGesture', {
    x: center.x,
    y: center.y,
    xDistance: 0,
    yDistance: dist * INPUT.sign,
    speed: 300,
    gestureSourceType: 'touch',
    preventFling: true,
  });
}

const readTop = (cdp) => evaluate(cdp, 'Math.round(document.getElementById("transcript").scrollTop)');
const readHeight = (cdp) => evaluate(cdp, 'Math.round(document.getElementById("transcript").scrollHeight)');

/**
 * 手势偶尔会被上一条手势吞掉。判据不能只看 scrollTop：锚定打开时，浏览器可以把手势的位移
 * 正好补回去（净变化为 0），那说明手势生效了、不应该重发。
 * 所以「scrollTop 或 scrollHeight 任一变」都算生效；两者都没变才重发。
 * @returns {{input: number, attempts: number, swallowed: boolean}}
 */
async function scrollUp(cdp, dist) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const topBefore = await readTop(cdp);
    const heightBefore = await readHeight(cdp);
    await dispatchScroll(cdp, dist);
    await evaluate(cdp, 'window.__fx.settle()');
    const topAfter = await readTop(cdp);
    const heightAfter = await readHeight(cdp);
    if (topAfter !== topBefore || heightAfter !== heightBefore) {
      return { input: dist, attempts: attempt + 1, swallowed: false };
    }
    await sleep(80);
  }
  return { input: 0, attempts: 3, swallowed: true };
}

/** 标定：先试真触摸序列，不行退到触摸手势，再不行退到滚轮；同时量出「手势距离 → 实际滚动」的比例。 */
async function calibrate(cdp) {
  const order = ['touchdrag', 'gesture', 'wheel'];
  for (const kind of order) {
    INPUT.kind = kind;
    const before = await readTop(cdp);
    const attempt = await scrollUp(cdp, STEP_PX);
    const after = await readTop(cdp);
    if (attempt.swallowed) continue;
    const moved = before - after;
    if (moved <= 0) {
      INPUT.sign = -1;
      continue;
    }
    INPUT.ratio = moved / STEP_PX;
    return { kind, sign: INPUT.sign, attempts: attempt.attempts, moved, ratio: Number(INPUT.ratio.toFixed(3)) };
  }
  return { kind: INPUT.kind, sign: INPUT.sign, attempts: 3, swallowed: true, ratio: 1 };
}

/** 一步：取锚点 → 输入 → 量位移。 */
async function step(cdp) {
  const before = await evaluate(cdp, 'window.__fx.pickAnchor()');
  const move = await scrollUp(cdp, STEP_PX);
  const afterAnchor = await evaluate(cdp, 'window.__fx.measureAnchor()');
  const after = await evaluate(cdp, 'window.__fx.diag()');
  const scrolled = before.before.top - after.top;
  const rectMoved = afterAnchor.top - before.top;
  // 输入本该把文字往下推「手势距离 × 校准比例」；差额才是读者看到的额外跳位。
  // 不能拿 scrolled 当基准：锚定打开时 scrolled 里就含着浏览器补的那一段。
  const expected = STEP_PX * INPUT.ratio;
  return {
    pid: before.pid,
    inputPx: move.input,
    attempts: move.attempts,
    swallowed: move.swallowed,
    topBefore: before.before.top,
    topAfter: after.top,
    heightBefore: before.before.height,
    heightAfter: after.height,
    restored: after.height - before.before.height,
    scrolled,
    expected,
    anchorCompensation: scrolled - expected,
    rectMoved,
    jump: rectMoved - expected,
    anchorGone: afterAnchor.gone === true,
  };
}

function summarize(steps, label, diagState) {
  // 手势被吞掉、或锚点在这一步里已经离开文档的，没有可比对的位移，跳过（数量单独记录）
  const usable = steps.filter((s) => s.inputPx > 0 && !s.anchorGone);
  const restorations = usable.filter((s) => Math.abs(s.restored) > 2);
  const restoredTotal = restorations.reduce((sum, s) => sum + s.restored, 0);
  const maxJump = usable.reduce((max, s) => Math.max(max, Math.abs(s.jump)), 0);
  const worst = usable.reduce((best, s) => (Math.abs(s.jump) > Math.abs(best.jump) ? s : best), usable[0] || null);
  return {
    label,
    steps: steps.length,
    usable: usable.length,
    droppedGestures: steps.length - usable.length,
    restorations,
    restoredTotal,
    maxJump,
    worst,
    diag: diagState,
  };
}

/** 从当前位置一路往上翻到顶部（或步数上限）。 */
async function traverse(cdp, label, maxSteps) {
  const steps = [];
  for (let i = 0; i < maxSteps; i += 1) {
    const top = await readTop(cdp);
    if (top <= 1) break;
    const record = await step(cdp);
    record.index = i;
    steps.push(record);
    if (record.anchorGone) break;
  }
  return summarize(steps, label, await evaluate(cdp, 'window.__fx.diag()'));
}

/* ------------------------------------------------------------------ 主流程 */

let bad = 0;
function check(ok, name, detail) {
  if (ok) {
    console.log(`PASS  ${name}`);
    return;
  }
  bad += 1;
  console.log(`FAIL  ${name}\n      ${detail === undefined ? '' : detail}`);
}

async function runVariant(cdp, { url, label, maxSteps }) {
  await cdp.send('Page.navigate', { url });
  await waitFor(cdp, 'window.__ready === true && !!window.__fx', `${label}: 夹具挂载`);
  await evaluate(cdp, 'window.__fx.build()');
  const loaded = await evaluate(cdp, 'window.__fx.diag()');
  const bottom = await evaluate(cdp, 'window.__fx.toBottom()');
  const calibration = await calibrate(cdp);
  const traversal = await traverse(cdp, label, maxSteps);
  console.log(`DIAG ${label} loaded ${JSON.stringify(loaded)}`);
  console.log(`DIAG ${label} bottom ${JSON.stringify(bottom)}`);
  console.log(`CAL  ${label} ${JSON.stringify(calibration)}`);
  console.log(`MEAS ${label} ${JSON.stringify({
    steps: traversal.steps,
    usable: traversal.usable,
    droppedGestures: traversal.droppedGestures,
    restorations: traversal.restorations.map((s) => ({ index: s.index, pid: s.pid, restored: s.restored, jump: Math.round(s.jump) })),
    restoredTotal: traversal.restoredTotal,
    maxJump: Math.round(traversal.maxJump),
    worst: traversal.worst,
    heights: traversal.diag.nearTurn,
  })}`);
  return { loaded, bottom, calibration, traversal };
}

async function run() {
  await fsp.mkdir(ARTIFACT_DIR, { recursive: true });
  const profile = await fsp.mkdtemp(path.join(ARTIFACT_DIR, 'profile-'));
  const started = await startServer();
  let browser = null;
  let cdp = null;

  try {
    browser = await startEdge(profile);
    cdp = await connectCdp(await waitForPageTarget(browser.port));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 411, height: 844, deviceScaleFactor: 2.625, mobile: true });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

    const baseUrl = `http://127.0.0.1:${started.port}/`;

    const auto = await runVariant(cdp, { url: `${baseUrl}?anchor=auto`, label: 'anchor-auto', maxSteps: 60 });
    const prod = await runVariant(cdp, { url: baseUrl, label: 'production', maxSteps: 60 });

    /* 第二遍：用正常手势往下翻回去，再往上走一遍，覆盖「再次经过」（不是程序瞬间跳位） */
    for (let i = 0; i < 8; i += 1) {
      await scrollUp(cdp, -STEP_PX);
      await evaluate(cdp, 'window.__fx.settle()');
    }
    const secondStart = await evaluate(cdp, 'window.__fx.diag()');
    const second = await traverse(cdp, 'production-second-pass', 20);
    console.log(`MEAS production-second-pass ${JSON.stringify({ fromTop: secondStart.top, steps: second.steps, usable: second.usable, restorations: second.restorations.length, maxJump: Math.round(second.maxJump), worst: second.worst })}`);

    /* 贴底：锚定打开后追加内容仍然跟到底 */
    const pin = await evaluate(cdp, 'window.__fx.appendAndPin()');
    console.log(`MEAS pin ${JSON.stringify({ top: pin.top, max: pin.max })}`);

    const control = await runVariant(cdp, { url: `${baseUrl}?anchor=none`, label: 'anchor-none-control', maxSteps: 60 });

    const data = { input: INPUT, auto, prod, second, pin, control, jumpBudget: JUMP_BUDGET, breakMinJump: BREAK_MIN_JUMP, minRestoredPx: MIN_RESTORED_PX };
    await fsp.writeFile(path.join(ARTIFACT_DIR, 'measurements.json'), JSON.stringify(data, null, 2), 'utf8');

    check(prod.loaded.overflowAnchor === (auto.loaded.overflowAnchor), '生产与 auto 变体的锚定取值一致（说明生产已是 auto）', JSON.stringify({ prod: prod.loaded.overflowAnchor, auto: auto.loaded.overflowAnchor }));
    check(control.loaded.overflowAnchor === 'none', '正对照确实把容器锚定强制回 none', JSON.stringify({ control: control.loaded.overflowAnchor }));

    /* 模式自检：legacy 两页必须是旧几何（flex-shrink:1），生产页必须是当前几何（0）。
     * 取遍历结束时的可见轮次：legacy 加载瞬间可能已无轮次落在取样点上（nearTurn 为 null），
     * 那时改用遍历后仍可见的那个，仍然是「现有可见轮次」的 computed 值。 */
    check(
      auto.traversal.diag.nearTurn?.flexShrink === '1' && control.traversal.diag.nearTurn?.flexShrink === '1',
      '受控 A/B 两页确实是旧布局（可见轮次 flex-shrink:1）',
      JSON.stringify({ auto: auto.traversal.diag.nearTurn, none: control.traversal.diag.nearTurn }),
    );
    check(
      prod.traversal.diag.nearTurn?.flexShrink === '0',
      '生产页确实是当前布局（可见轮次 flex-shrink:0，未被夹具覆盖）',
      JSON.stringify({ prod: prod.traversal.diag.nearTurn }),
    );

    check(prod.traversal.usable >= 10, '翻过足够多的步数', JSON.stringify({ usable: prod.traversal.usable, steps: prod.traversal.steps }));

    /* 效力前提挂在旧布局 auto 上：旧几何里确实发生了「首次恢复」。 */
    check(
      auto.traversal.restoredTotal >= MIN_RESTORED_PX,
      `旧布局（锚定 auto）确实触发了旧轮次首次恢复（累计 ≥ ${MIN_RESTORED_PX}px）`,
      JSON.stringify({ restoredTotal: auto.traversal.restoredTotal, restorations: auto.traversal.restorations.length, nearTurn: auto.bottom.nearTurn }),
    );
    /* 受控 A/B：同一份旧布局，auto 不跳。 */
    check(
      auto.traversal.maxJump <= JUMP_BUDGET,
      `旧布局 + 锚定 auto：首次翻阅旧长轮次的额外跳位 ≤ ${JUMP_BUDGET}px`,
      JSON.stringify({ maxJump: Math.round(auto.traversal.maxJump), worst: auto.traversal.worst }),
    );
    check(
      control.traversal.maxJump >= BREAK_MIN_JUMP,
      `正对照（旧布局 + 锚定关掉）确实冲突出 ≥ ${BREAK_MIN_JUMP}px 的跳位，证明夹具不空转`,
      JSON.stringify({ maxJump: Math.round(control.traversal.maxJump), worst: control.traversal.worst, restoredTotal: control.traversal.restoredTotal }),
    );

    /* 当前生产布局回归（不要求塌缩发生，只要求不跳）。 */
    check(
      prod.traversal.maxJump <= JUMP_BUDGET,
      `生产布局：翻阅整段历史的额外跳位 ≤ ${JUMP_BUDGET}px`,
      JSON.stringify({ maxJump: Math.round(prod.traversal.maxJump), worst: prod.traversal.worst }),
    );
    check(
      second.usable >= 5 && second.maxJump <= JUMP_BUDGET,
      `再次经过的轮次同样 ≤ ${JUMP_BUDGET}px`,
      JSON.stringify({ usable: second.usable, maxJump: Math.round(second.maxJump), restorations: second.restorations.length, worst: second.worst }),
    );
    check(Math.abs(pin.top - pin.max) <= 2, '追加流式内容后仍在底部（锚定打开不把贴底拽走）', JSON.stringify({ top: pin.top, max: pin.max }));
  } finally {
    try { await cdp?.send('Browser.close'); } catch { /* 已经关了 */ }
    try { cdp?.close(); } catch { /* ignore */ }
    const child = browser?.child || null;
    if (child) {
      const exited = await Promise.race([once(child, 'exit').then(() => true), sleep(4000).then(() => false)]);
      if (!exited) {
        try { child.kill(); } catch { /* 已经退出 */ }
        await Promise.race([once(child, 'exit'), sleep(3000)]);
      }
      console.log(`BROWSER_EXIT byCdp=${exited} exitCode=${child.exitCode}`);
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
