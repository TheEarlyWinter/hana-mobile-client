/*
 * 真实触控回归：分支浮卡打开时的正文滚动、外点不穿透、卡内动作与生命周期。
 *
 * 被测行为（真机 P2）：从尾注「分支」打开浮卡后，在卡外滑动应当滚动正文并收起浮卡；
 * 卡外轻点应当只收起浮卡，不能触发底下的按钮；卡内两项照常各执行一次。
 *
 * 夹具纪律：
 *   - 页面加载生产 web/message-menu-wiring.js → web/message-actions.js 与生产浮卡 CSS
 *     （themes/warm-paper.css → style.css → message-actions.css → themes/dark.css，与
 *     scripts/build-web.mjs 的层叠顺序一致）；
 *   - 触摸只有 CDP Input.dispatchTouchEvent 的 touchStart / touchMove / touchEnd，
 *     不派发 scroll、不写 scrollTop、不转发手势；
 *   - 合成消息数据，只起 127.0.0.1 静态服务，独立临时 profile，不连宿主、不读凭据。
 *
 * 隔离：loopback 静态服务 + 独立 profile（保留在 artifact 里）+ 随机调试端口。
 * `--serve-only`（可选 `--port N`）：只把同一夹具挂到 127.0.0.1，不启动桌面浏览器，
 * 供父级用 adb reverse + 手机系统浏览器原生手势复验；页面顶部有只读状态栏。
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
const ARTIFACT_DIR = path.join(TEST_DIR, 'artifacts', 'message-branch-touch', RUN_TAG);

const STYLE_FILES = [
  'themes/warm-paper.css',
  'style.css',
  'message-actions.css',
  'themes/dark.css',
];
const SCRIPT_FILES = ['message-actions.js', 'message-menu-wiring.js', 'agent-label.js'];

const VIEWPORT = { width: 411, height: 844, deviceScaleFactor: 2.625 };
/** 夹具：12 轮合成消息，每轮 5 段；第 1 轮模拟未落盘实时消息（分支两项禁用）。 */
const TURNS = 12;
const PARAS = 5;
const ANCHOR_TURN = 2;
const NONE_TURN = 1;
/** 单条滑动的「明显位移」下限与回弹容差（px）。 */
const MIN_SWIPE_SHIFT = 120;
const REBOUND_TOLERANCE = 24;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ 参数 */

const argv = process.argv.slice(2);
const SERVE_ONLY = argv.includes('--serve-only');
let SERVE_PORT = 0;
{
  const idx = argv.indexOf('--port');
  if (idx !== -1) {
    const raw = Number(argv[idx + 1]);
    if (!Number.isInteger(raw) || raw < 0 || raw > 65535) {
      console.error('usage: --port 0..65535');
      process.exit(2);
    }
    SERVE_PORT = raw;
  }
}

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

/* ------------------------------------------------------------------ 夹具页面 */

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>branch pop touch fixture</title>
${STYLE_FILES.map((rel) => `<link rel="stylesheet" href="/styles/${rel}">`).join('\n')}
<style>
/* 夹具壳：只补真机上由 .view 提供的高度约束，不覆盖生产样式。 */
html,body{margin:0;height:100%;overflow:hidden}
#fixture-shell{height:100%;display:flex;flex-direction:column}
/* 只读状态栏：serve-only 时给父级看，手机手势复验时不能被它挡住，所以不吃指针。 */
#fixture-status{
  flex:0 0 auto;padding:4px 8px;font:11px/1.35 ui-monospace,Menlo,Consolas,monospace;
  color:#4a453d;background:rgba(255,255,255,0.82);border-bottom:1px solid rgba(0,0,0,0.08);
  white-space:pre-wrap;pointer-events:none;user-select:none;-webkit-user-select:none;z-index:70;
}
#transcript{flex:1 1 auto;min-height:0;overflow-y:auto;position:relative}
.fixture-under-row{padding:10px 12px 14px;display:flex;align-items:center;gap:8px}
.fixture-under-btn{
  min-height:40px;min-width:120px;padding:8px 14px;border:1px solid rgba(0,0,0,0.18);
  border-radius:10px;background:#fff;color:#2b3a4e;font:14px/1.2 sans-serif;
}
.fixture-under-input{
  flex:1 1 auto;min-width:0;min-height:40px;padding:8px 10px;box-sizing:border-box;
  border:1px solid rgba(0,0,0,0.18);border-radius:10px;background:#fff;
  color:#2b3a4e;font:14px/1.2 sans-serif;
}
</style>
</head><body>
<div id="fixture-shell">
  <div id="fixture-status" data-role="status">loading…</div>
  <div id="transcript" class="transcript"></div>
</div>
<script type="module" src="/fixture.js"></script>
</body></html>`;

const FIXTURE_JS = `import { createMessageMenuWiring } from '/message-menu-wiring.js';

const TURNS = ${TURNS};
const PARAS = ${PARAS};
const ANCHOR_TURN = ${ANCHOR_TURN};
const NONE_TURN = ${NONE_TURN};

const scroller = document.getElementById('transcript');
const statusEl = document.getElementById('fixture-status');
const runs = [];
const flashLog = [];
const inputEvents = [];
let underClicks = 0;
let inputClicks = 0;

const S = {
  session: { sessionId: 'sess_fixture', path: 'C:/fixture/branch.jsonl', namespace: 'home' },
  busy: false,
  userName: '用户',
  agentName: 'Hana',
  agents: null,
};

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function paragraphText(turn, index) {
  return '第' + turn + '轮第' + index + '段：这条结论依赖三个前提，任意一条不成立都要重新估计。'
    + '第一是输入分布与采样时一致，第二是缓存窗口内的状态没有被并发写入破坏，'
    + '第三是下游消费者按约定顺序读取。三者同时偏一点点，误差就会在长链路上被放大，'
    + '所以这里把每一步的观测值和假设都写下来，便于回看时判断当时到底卡在哪一环。'
    + '这一段刻意写长，是为了让正文在 411x844 的视口里稳定超过一屏，触摸必须真的滚起来才能读到后面。';
}

function footButton(action, label, extraClass) {
  const btn = el('button', 'turn-foot-btn turn-foot-btn-' + action + (extraClass ? ' ' + extraClass : ''));
  btn.type = 'button';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.setAttribute('data-foot-action', action);
  btn.textContent = '';
  return btn;
}

function buildTurn(turnIndex) {
  const turn = el('div', 'turn assistant');
  turn.dataset.turn = String(turnIndex);
  turn.dataset.entry = 'entry-' + turnIndex;
  if (turnIndex === NONE_TURN) turn.dataset.target = 'none';

  const head = el('div', 'turn-head');
  head.appendChild(el('span', 'turn-name', 'Hana'));
  const main = el('div', 'turn-main');
  const body = el('div', 'turn-body');
  for (let p = 0; p < PARAS; p += 1) body.appendChild(el('p', 'md-p', paragraphText(turnIndex, p)));
  main.appendChild(body);

  const foot = el('div', 'turn-foot');
  foot.appendChild(el('span', 'foot-time', '12:' + String(10 + turnIndex)));
  foot.appendChild(el('span', 'foot-stats', ' · 1.2s'));
  const actions = el('span', 'turn-foot-actions');
  actions.setAttribute('role', 'group');
  actions.setAttribute('aria-label', '消息快捷操作');
  actions.appendChild(footButton('copy', '复制全文'));
  actions.appendChild(footButton('branch', '子对话或分叉', 'is-muted'));
  actions.appendChild(footButton('more', '更多操作'));
  foot.appendChild(actions);
  main.appendChild(foot);
  turn.appendChild(head);
  turn.appendChild(main);
  return turn;
}

function underRow() {
  const row = el('div', 'fixture-under-row');
  const input = el('input', 'fixture-under-input');
  input.id = 'under-input';
  input.type = 'text';
  input.setAttribute('aria-label', '底层输入框');
  input.placeholder = '底层输入框';
  input.addEventListener('click', () => { inputClicks += 1; renderStatus(); });
  input.addEventListener('input', () => { inputEvents.push(input.value); renderStatus(); });
  row.appendChild(input);

  const btn = el('button', 'fixture-under-btn', '底层按钮');
  btn.id = 'under-btn';
  btn.type = 'button';
  btn.setAttribute('data-under', '1');
  btn.addEventListener('click', () => { underClicks += 1; renderStatus(); });
  row.appendChild(btn);
  return row;
}

const menu = createMessageMenuWiring({
  state: S,
  document,
  getElement: (id) => document.getElementById(id),
  api: async () => ({ ok: true }),
  flash: (msg) => { flashLog.push(String(msg)); },
  quoteBar: { set() {} },
  syncSendButton: () => {},
  getForkTarget: (turn) => (turn && turn.dataset && turn.dataset.target === 'none'
    ? null
    : { role: 'assistant_turn', turnInputEntryId: 'entry-' + (turn && turn.dataset ? turn.dataset.turn : '0') }),
  onForkSession: (payload) => { runs.push({ id: 'fork-session', payload }); renderStatus(); },
  onCreateSubConversation: (payload) => { runs.push({ id: 'create-sub-conversation', payload }); renderStatus(); },
});
menu.mount();

function build() {
  scroller.replaceChildren();
  runs.length = 0;
  inputEvents.length = 0;
  underClicks = 0;
  inputClicks = 0;
  for (let t = 0; t < TURNS; t += 1) {
    const turn = buildTurn(t);
    scroller.appendChild(turn);
    if (t === ANCHOR_TURN) scroller.appendChild(underRow());
  }
  alignFootNearBottom(ANCHOR_TURN);
  renderStatus();
  return metrics();
}

/**
 * 把某一轮的「分支」尾注摆到视口靠下边缘（真机上打开的常见位置）。
 * 这样浮卡会向上展开，卡外上下都有正文可滑。纯夹具定位，不是被测行为。
 */
function alignFootNearBottom(turnIndex, targetY = 690) {
  const btn = footCenter(turnIndex);
  if (!btn) return null;
  scroller.scrollTop += (btn.y - targetY);
  return footCenter(turnIndex);
}

function footCenter(turnIndex) {
  const turn = scroller.querySelector('.turn[data-turn="' + turnIndex + '"]');
  if (!turn) return null;
  const btn = turn.querySelector('.turn-foot-btn[data-foot-action="branch"]');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) },
  };
}

function underCenter() {
  const btn = document.getElementById('under-btn');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) },
    visible: r.top >= 0 && r.bottom <= window.innerHeight,
  };
}

function inputNode() { return document.getElementById('under-input'); }

function inputCenter() {
  const node = inputNode();
  if (!node) return null;
  const r = node.getBoundingClientRect();
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) },
    visible: r.top >= 0 && r.bottom <= window.innerHeight,
  };
}

/** 底层输入框的真实状态：值、焦点归属、原生 click 次数、input 事件次数。 */
function inputState() {
  const node = inputNode();
  return {
    value: node ? node.value : null,
    focused: Boolean(node && document.activeElement === node),
    clicks: inputClicks,
    events: inputEvents.length,
    lastEventValue: inputEvents.length ? inputEvents[inputEvents.length - 1] : null,
  };
}

function clearInput() {
  const node = inputNode();
  if (!node) return null;
  node.value = '';
  inputEvents.length = 0;
  if (typeof node.blur === 'function') node.blur();
  renderStatus();
  return inputState();
}

function rectOf(node) {
  if (!node) return null;
  const r = node.getBoundingClientRect();
  return {
    left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom),
    width: Math.round(r.width), height: Math.round(r.height),
    visible: r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight,
  };
}

function panelNode() { return document.querySelector('.msg-branch-pop'); }
function backdropNode() { return document.querySelector('.msg-branch-pop-backdrop'); }

function panelItemCenter(actionId) {
  const panel = panelNode();
  if (!panel) return null;
  const btn = panel.querySelector('.msg-actions-item[data-action="' + actionId + '"]');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    disabled: btn.disabled === true,
    text: (btn.textContent || '').trim().slice(0, 60),
  };
}

function pointInfo(x, y) {
  const node = document.elementFromPoint(x, y);
  if (!node) return { tag: '', cls: '', inPanel: false, inBackdrop: false };
  const panel = panelNode();
  const backdrop = backdropNode();
  return {
    tag: String(node.tagName || ''),
    cls: String(node.className || ''),
    inPanel: Boolean(panel && panel.contains(node)),
    inBackdrop: Boolean(backdrop && node === backdrop),
  };
}

function metrics() {
  const panel = panelNode();
  const backdrop = backdropNode();
  const cs = (node) => (node ? getComputedStyle(node) : null);
  const panelStyle = cs(panel);
  const backdropStyle = cs(backdrop);
  return {
    top: Math.round(scroller.scrollTop),
    height: Math.round(scroller.scrollHeight),
    client: Math.round(scroller.clientHeight),
    documentTop: Math.round(document.scrollingElement ? document.scrollingElement.scrollTop : 0),
    isOpen: menu.isOpen(),
    underClicks,
    runs: runs.map((entry) => entry.id),
    panel: rectOf(panel),
    backdrop: rectOf(backdrop),
    panelPointerEvents: panelStyle ? panelStyle.pointerEvents : '',
    backdropPointerEvents: backdropStyle ? backdropStyle.pointerEvents : '',
    panelBg: panelStyle ? panelStyle.backgroundColor : '',
    bodyBg: getComputedStyle(document.body).backgroundColor,
    activeEl: document.activeElement
      ? (String(document.activeElement.className || '') || String(document.activeElement.tagName || ''))
      : '',
    input: inputState(),
  };
}

function renderStatus() {
  const m = metrics();
  const counts = { 'create-sub-conversation': 0, 'fork-session': 0 };
  for (const entry of runs) counts[entry.id] = (counts[entry.id] || 0) + 1;
  statusEl.textContent = 'scrollTop=' + m.top + '  menu.isOpen=' + (m.isOpen ? 'true' : 'false')
    + '  underClicks=' + m.underClicks
    + '  sub=' + counts['create-sub-conversation'] + '  fork=' + counts['fork-session']
    + '  inputFocus=' + (m.input.focused ? 'true' : 'false')
    + '  inputClicks=' + m.input.clicks
    + '  theme=' + (document.documentElement.dataset.theme || 'light');
}

function setTheme(name) {
  if (name === 'dark') document.documentElement.dataset.theme = 'dark';
  else document.documentElement.removeAttribute('data-theme');
  renderStatus();
  return document.documentElement.dataset.theme || 'light';
}

function destroyMenu() {
  menu.menu.destroy();
  renderStatus();
  return { isOpen: menu.isOpen(), backdrop: Boolean(backdropNode()), panel: Boolean(panelNode()) };
}

setInterval(renderStatus, 150);

window.__fx = {
  build,
  alignFootNearBottom,
  footCenter,
  underCenter,
  inputCenter,
  inputState,
  clearInput,
  panelItemCenter,
  panelRect: () => rectOf(panelNode()),
  pointInfo,
  metrics,
  setTheme,
  destroyMenu,
  runs: () => runs.map((entry) => entry.id),
  flashLog: () => flashLog.slice(),
  underClicks: () => underClicks,
  transcriptTop: () => Math.round(scroller.scrollTop),
  setTranscriptTop: (value) => { scroller.scrollTop = Number(value) || 0; return Math.round(scroller.scrollTop); },
  menuOpen: () => menu.isOpen(),
  statusText: () => statusEl.textContent,
  cardNodes: () => ({ backdrop: Boolean(backdropNode()), panel: Boolean(panelNode()) }),
};
build();
window.__ready = true;
`;

/* ------------------------------------------------------------------ 静态服务 */

async function readWebFile(rel) {
  return fsp.readFile(path.join(WEB_DIR, rel), 'utf8');
}

async function startServer(port = 0) {
  const styles = new Map();
  for (const rel of STYLE_FILES) styles.set(rel, await readWebFile(rel));
  const scripts = new Map();
  for (const rel of SCRIPT_FILES) scripts.set(rel, await readWebFile(rel));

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
    if (url.pathname.startsWith('/')) {
      const js = scripts.get(url.pathname.slice(1));
      if (js !== undefined) return send('text/javascript; charset=utf-8', js);
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, port: server.address().port };
}

/* ------------------------------------------------------------------ CDP */

async function startBrowser(profile) {
  const env = {};
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    const actual = Object.keys(process.env).find((key) => key.toUpperCase() === name.toUpperCase());
    if (actual && process.env[actual]) env[name] = process.env[actual];
  }
  const child = spawn(findBrowser(), [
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

/* ------------------------------------------------------------------ 输入：真实触摸 */

/** 一次真实轻点：touchStart → touchEnd（Chromium 据此合成 click）。 */
async function tap(cdp, x, y, holdMs = 60) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await sleep(holdMs);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(260);
}

/**
 * 一次真实滑动：逐点 touchMove，中途只读 scrollTop；不派发 scroll、不写 scrollTop。
 * 返回手势内 scrollTop 轨迹；结束后再采样由调用方负责。
 */
async function swipe(cdp, { x, y0, y1, steps = 14, stepDelay = 16 }) {
  const trace = [];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
  for (let i = 1; i <= steps; i += 1) {
    const y = Math.round(y0 + ((y1 - y0) * i) / steps);
    await sleep(stepDelay);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    trace.push({ i, y, top: await evaluate(cdp, 'window.__fx.transcriptTop()') });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  return trace;
}

async function pressEscape(cdp) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(180);
}

/* ------------------------------------------------------------------ 主流程 */

let bad = 0;
const failures = [];
function check(ok, name, detail) {
  if (ok) {
    console.log(`PASS  ${name}`);
    return true;
  }
  bad += 1;
  failures.push({ name, detail });
  console.log(`FAIL  ${name}\n      ${detail === undefined ? '' : detail}`);
  return false;
}

async function openFromFoot(cdp, turnIndex) {
  const foot = await evaluate(cdp, `window.__fx.footCenter(${turnIndex})`);
  if (!foot) return { ok: false, reason: 'foot button missing' };
  const hit = await evaluate(cdp, `window.__fx.pointInfo(${foot.x}, ${foot.y})`);
  if (!hit || hit.inPanel) return { ok: false, reason: `foot point hit card: ${JSON.stringify(hit)}` };
  await tap(cdp, foot.x, foot.y);
  const open = await evaluate(cdp, 'window.__fx.menuOpen()');
  return { ok: open === true, foot, hit };
}

async function run() {
  await fsp.mkdir(ARTIFACT_DIR, { recursive: true });
  const started = await startServer(SERVE_PORT);
  const url = `http://127.0.0.1:${started.port}/`;

  if (SERVE_ONLY) {
    const meta = {
      kind: 'message-branch-touch-fixture',
      mode: 'serve-only',
      url,
      bind: '127.0.0.1',
      styles: STYLE_FILES,
      scripts: SCRIPT_FILES,
      turns: TURNS,
      startedAt: new Date().toISOString(),
    };
    await fsp.writeFile(path.join(ARTIFACT_DIR, 'serve-meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    console.log(`SERVE_ONLY ${url}`);
    console.log('SERVE_ONLY  只读状态栏：scrollTop / menu.isOpen / 底层按钮计数 / branch 动作计数 / 输入框焦点与 click 计数');
    console.log('SERVE_ONLY  无桌面浏览器、无驱动；进程常驻，Ctrl-C 结束');
    const stop = () => { started.server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 800).unref(); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  const profile = await fsp.mkdtemp(path.join(ARTIFACT_DIR, 'profile-'));
  let browser = null;
  let cdp = null;
  const meta = {
    kind: 'message-branch-touch-fixture',
    target: 'production web/message-menu-wiring.js + web/message-actions.js + message-actions.css',
    viewport: `${VIEWPORT.width}x${VIEWPORT.height} dpr${VIEWPORT.deviceScaleFactor}`,
    styles: STYLE_FILES,
    turns: TURNS,
    minSwipeShift: MIN_SWIPE_SHIFT,
    reboundTolerance: REBOUND_TOLERANCE,
    browserPath: findBrowser(),
    profile,
    url,
    startedAt: new Date().toISOString(),
  };
  const measurements = {};

  try {
    browser = await startBrowser(profile);
    cdp = await connectCdp(await waitForPageTarget(browser.port));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...VIEWPORT, mobile: true });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

    await cdp.send('Page.navigate', { url });
    await waitFor(cdp, 'window.__ready === true && !!window.__fx', '夹具挂载');
    await evaluate(cdp, 'window.__fx.build()');
    await sleep(120);

    const loaded = await evaluate(cdp, 'window.__fx.metrics()');
    measurements.loaded = loaded;
    console.log(`DIAG loaded ${JSON.stringify(loaded)}`);
    check(loaded.height > loaded.client * 2, '合成正文远超一屏（滑动有真实可滚空间）', JSON.stringify(loaded));
    check(loaded.top > 0, '初始 scrollTop 位于正文中段（不是顶部贴边）', JSON.stringify({ top: loaded.top }));
    check(loaded.isOpen === false, '初始浮卡未打开', JSON.stringify({ isOpen: loaded.isOpen }));

    /* ---------- 1. 从靠下边缘的尾注打开浮卡，向旧历史方向真实 swipe ---------- */

    const anchor = await evaluate(cdp, `window.__fx.alignFootNearBottom(${ANCHOR_TURN})`);
    const opened = await openFromFoot(cdp, ANCHOR_TURN);
    check(opened.ok, '真实触摸轻点尾注「分支」后浮卡打开', JSON.stringify(opened));

    const beforeSwipe = await evaluate(cdp, 'window.__fx.metrics()');
    const footNow = await evaluate(cdp, `window.__fx.footCenter(${ANCHOR_TURN})`);
    const underNow = await evaluate(cdp, 'window.__fx.underCenter()');
    console.log(`DIAG anchor ${JSON.stringify({ anchor, footNow, underNow, panel: beforeSwipe.panel })}`);
    check(beforeSwipe.isOpen === true, '浮卡打开后 menu.isOpen 为真', JSON.stringify({ isOpen: beforeSwipe.isOpen }));
    check(
      Boolean(beforeSwipe.panel && beforeSwipe.panel.visible && beforeSwipe.panel.top > 0 && beforeSwipe.panel.bottom <= VIEWPORT.height),
      '浮卡完整落在视口内（浅色）',
      JSON.stringify(beforeSwipe.panel),
    );
    check(
      Boolean(underNow && underNow.visible),
      '底层按钮在浮卡外且可见（外点穿透的观察点）',
      JSON.stringify(underNow),
    );
    check(
      Boolean(underNow && beforeSwipe.panel && underNow.rect.top >= beforeSwipe.panel.bottom),
      '底层按钮位于浮卡下方（不与卡片重叠）',
      JSON.stringify({ under: underNow && underNow.rect, panel: beforeSwipe.panel }),
    );

    /* 滑动起点：卡外正文；先记录 hit-test，确认触摸没有落到浮卡里。 */
    const swipeX = Math.round(VIEWPORT.width / 2);
    const swipeY0 = 200;
    const swipeY1 = 460;
    const startHit = await evaluate(cdp, `window.__fx.pointInfo(${swipeX}, ${swipeY0})`);
    console.log(`DIAG swipe-start-hit ${JSON.stringify(startHit)}`);

    const trace = await swipe(cdp, { x: swipeX, y0: swipeY0, y1: swipeY1, steps: 14, stepDelay: 16 });
    const afterGesture = await evaluate(cdp, 'window.__fx.transcriptTop()');
    const settle = [];
    let elapsed = 0;
    for (const at of [0, 80, 160, 260, 420, 640, 900]) {
      if (at > elapsed) await sleep(at - elapsed);
      elapsed = at;
      settle.push({ at, top: await evaluate(cdp, 'window.__fx.transcriptTop()') });
    }
    const finalMetrics = await evaluate(cdp, 'window.__fx.metrics()');
    const gestureMin = Math.min(beforeSwipe.top, ...trace.map((step) => step.top), ...settle.map((s) => s.top));
    const finalTop = finalMetrics.top;
    const shift = beforeSwipe.top - finalTop;
    const rebound = finalTop - gestureMin;
    measurements.swipe = {
      beforeTop: beforeSwipe.top,
      startHit,
      trace,
      afterGesture,
      settle,
      finalTop,
      gestureMin,
      shift,
      rebound,
      isOpenAfter: finalMetrics.isOpen,
      documentTop: finalMetrics.documentTop,
    };
    console.log(`MEAS swipe ${JSON.stringify(measurements.swipe)}`);

    /* 断言顺序按计划：RED 必须落在「正文没有滚」上，而不是别的检查。 */
    check(
      shift >= MIN_SWIPE_SHIFT,
      '浮卡打开时卡外真实 swipe 让正文明显滚动（向旧历史方向）',
      `期望位移 ≥ ${MIN_SWIPE_SHIFT}px，实际 ${shift}px（${beforeSwipe.top} → ${finalTop}；手势轨迹 ${JSON.stringify(trace.map((s) => s.top))}；settle ${JSON.stringify(settle.map((s) => s.top))}）`,
    );
    check(
      rebound <= REBOUND_TOLERANCE,
      '滚动结束未回弹（最终位置贴着手势最远处）',
      `手势最远 ${gestureMin}，最终 ${finalTop}，回弹 ${rebound}px（容差 ${REBOUND_TOLERANCE}px）`,
    );
    check(finalMetrics.isOpen === false, '正文实际滚动后浮卡被收起（复用现有 scroll 关卡）', JSON.stringify({ isOpen: finalMetrics.isOpen }));
    check(finalMetrics.documentTop === 0, '页面本身没有跟着滚（只有正文容器滚）', JSON.stringify({ documentTop: finalMetrics.documentTop }));
    check(
      Boolean(startHit && startHit.inPanel === false && startHit.inBackdrop === false),
      '滑动起点命中的是正文，不是浮卡外壳或卡片',
      JSON.stringify(startHit),
    );
    check(beforeSwipe.backdropPointerEvents === 'none', '浮卡外壳 pointer-events 为 none（命中透传）', JSON.stringify({ backdropPointerEvents: beforeSwipe.backdropPointerEvents }));
    check(beforeSwipe.panelPointerEvents === 'auto', '浮卡卡片本身 pointer-events 为 auto（卡内可点）', JSON.stringify({ panelPointerEvents: beforeSwipe.panelPointerEvents }));

    /* ---------- 2. 外点：先不穿透，关闭后同按钮正常执行 ---------- */

    await evaluate(cdp, `window.__fx.alignFootNearBottom(${ANCHOR_TURN})`);
    const reopened = await openFromFoot(cdp, ANCHOR_TURN);
    check(reopened.ok, '滚动关闭后浮卡可再次打开', JSON.stringify(reopened));
    const underOpen = await evaluate(cdp, 'window.__fx.metrics()');
    check(underOpen.isOpen === true, '再次打开后浮卡可见', JSON.stringify({ isOpen: underOpen.isOpen }));

    const underTarget = await evaluate(cdp, 'window.__fx.underCenter()');
    await tap(cdp, underTarget.x, underTarget.y);
    const afterOutsideTap = await evaluate(cdp, 'window.__fx.metrics()');
    measurements.outsideTap = { underTarget, afterOutsideTap };
    console.log(`MEAS outside-tap ${JSON.stringify(measurements.outsideTap)}`);
    check(afterOutsideTap.underClicks === 0, '浮卡外轻点没有触发底层按钮（计数保持 0）', JSON.stringify({ underClicks: afterOutsideTap.underClicks }));
    check(afterOutsideTap.isOpen === false, '浮卡外轻点把浮卡收起', JSON.stringify({ isOpen: afterOutsideTap.isOpen }));

    const underTarget2 = await evaluate(cdp, 'window.__fx.underCenter()');
    await tap(cdp, underTarget2.x, underTarget2.y);
    const afterFreeTap = await evaluate(cdp, 'window.__fx.metrics()');
    measurements.freeTap = { underTarget2, afterFreeTap };
    console.log(`MEAS free-tap ${JSON.stringify(measurements.freeTap)}`);
    check(afterFreeTap.underClicks === 1, '浮卡关闭后同一按钮正常执行一次', JSON.stringify({ underClicks: afterFreeTap.underClicks }));

    /* ---------- 2b. 卡外输入框：首次只关闭不抢焦点，第二次正常聚焦 ---------- */

    await evaluate(cdp, 'window.__fx.clearInput()');
    await evaluate(cdp, `window.__fx.alignFootNearBottom(${ANCHOR_TURN})`);
    const openedForInput = await openFromFoot(cdp, ANCHOR_TURN);
    check(openedForInput.ok, '输入框契约前浮卡打开', JSON.stringify(openedForInput));
    const inputOpenMetrics = await evaluate(cdp, 'window.__fx.metrics()');
    const inputPoint = await evaluate(cdp, 'window.__fx.inputCenter()');
    const inputStartState = await evaluate(cdp, 'window.__fx.inputState()');
    const inputHit = await evaluate(cdp, `window.__fx.pointInfo(${inputPoint ? inputPoint.x : 0}, ${inputPoint ? inputPoint.y : 0})`);
    console.log(`DIAG input ${JSON.stringify({ inputPoint, inputStartState, inputHit, panel: inputOpenMetrics.panel })}`);
    check(Boolean(inputPoint && inputPoint.visible), '底层输入框可见', JSON.stringify(inputPoint));
    check(
      Boolean(inputOpenMetrics.panel && inputPoint && inputPoint.rect.top >= inputOpenMetrics.panel.bottom),
      '底层输入框位于浮卡外（不与卡片重叠）',
      JSON.stringify({ input: inputPoint && inputPoint.rect, panel: inputOpenMetrics.panel }),
    );
    check(Boolean(inputHit && inputHit.inPanel === false && inputHit.inBackdrop === false), '输入框位置上命中的是它自己，不是浮卡', JSON.stringify(inputHit));
    check(inputStartState.focused === false, '前置：浮卡打开时输入框未聚焦', JSON.stringify(inputStartState));

    const underBeforeInputTaps = await evaluate(cdp, 'window.__fx.underClicks()');
    await tap(cdp, inputPoint.x, inputPoint.y);
    const afterFirstInputTap = await evaluate(cdp, 'window.__fx.metrics()');
    const inputAfterFirst = await evaluate(cdp, 'window.__fx.inputState()');
    measurements.inputFirstTap = { inputPoint, inputHit, inputStartState, afterFirstInputTap, inputAfterFirst };
    console.log(`MEAS input-first-tap ${JSON.stringify(measurements.inputFirstTap)}`);
    check(afterFirstInputTap.isOpen === false, '浮卡开着时首次轻点输入框只收起浮卡', JSON.stringify({ isOpen: afterFirstInputTap.isOpen }));
    check(inputAfterFirst.focused === false, '首次轻点不把焦点交给输入框（与旧遮罩外点语义一致）', JSON.stringify(inputAfterFirst));
    check(
      inputAfterFirst.clicks === inputStartState.clicks && inputAfterFirst.value === inputStartState.value,
      '首次轻点不产生输入框 click 动作与输入值',
      JSON.stringify({ before: inputStartState, after: inputAfterFirst }),
    );
    check(afterFirstInputTap.underClicks === underBeforeInputTaps, '首次轻点输入框也没有穿透到底层按钮', JSON.stringify({ before: underBeforeInputTaps, after: afterFirstInputTap.underClicks }));

    await tap(cdp, inputPoint.x, inputPoint.y);
    const afterSecondInputTap = await evaluate(cdp, 'window.__fx.metrics()');
    const inputAfterSecond = await evaluate(cdp, 'window.__fx.inputState()');
    measurements.inputSecondTap = { afterSecondInputTap, inputAfterSecond };
    console.log(`MEAS input-second-tap ${JSON.stringify(measurements.inputSecondTap)}`);
    check(inputAfterSecond.focused === true, '浮卡关闭后第二次轻点正常聚焦输入框', JSON.stringify(inputAfterSecond));
    check(
      inputAfterSecond.clicks === inputAfterFirst.clicks + 1,
      '第二次轻点正常产生一次输入框 click',
      JSON.stringify({ before: inputAfterFirst.clicks, after: inputAfterSecond.clicks }),
    );

    await cdp.send('Input.insertText', { text: '浮卡外输入' });
    await sleep(160);
    const inputAfterTyping = await evaluate(cdp, 'window.__fx.inputState()');
    measurements.inputTyping = { inputAfterTyping };
    console.log(`MEAS input-typing ${JSON.stringify(measurements.inputTyping)}`);
    check(inputAfterTyping.value === '浮卡外输入', '关卡后普通输入正常进入输入框（全局监听不影响输入）', JSON.stringify(inputAfterTyping));
    check(inputAfterTyping.events >= 1, '输入事件正常派发（没有被全局捕获吃掉）', JSON.stringify({ events: inputAfterTyping.events }));

    const inputAfterClear = await evaluate(cdp, 'window.__fx.clearInput()');
    measurements.inputCleared = { inputAfterClear };

    /* ---------- 3. 卡内两项各自只执行一次 ---------- */

    await evaluate(cdp, `window.__fx.alignFootNearBottom(${ANCHOR_TURN})`);
    const openForItems = await openFromFoot(cdp, ANCHOR_TURN);
    check(openForItems.ok, '卡内动作前浮卡重新打开', JSON.stringify(openForItems));
    const underBeforeCardTaps = await evaluate(cdp, 'window.__fx.underClicks()');
    const subCenter = await evaluate(cdp, 'window.__fx.panelItemCenter("create-sub-conversation")');
    const forkCenter = await evaluate(cdp, 'window.__fx.panelItemCenter("fork-session")');
    console.log(`DIAG card items ${JSON.stringify({ subCenter, forkCenter })}`);
    check(Boolean(subCenter && forkCenter && !subCenter.disabled && !forkCenter.disabled), '两项分支动作在浮卡内可用', JSON.stringify({ subCenter, forkCenter }));

    await tap(cdp, subCenter.x, subCenter.y);
    const afterSub = await evaluate(cdp, 'window.__fx.metrics()');
    check(
      afterSub.runs.filter((id) => id === 'create-sub-conversation').length === 1 && afterSub.isOpen === false,
      '轻点「创建子对话」只执行一次并收起浮卡',
      JSON.stringify({ runs: afterSub.runs, isOpen: afterSub.isOpen }),
    );

    await evaluate(cdp, `window.__fx.alignFootNearBottom(${ANCHOR_TURN})`);
    await openFromFoot(cdp, ANCHOR_TURN);
    const forkCenter2 = await evaluate(cdp, 'window.__fx.panelItemCenter("fork-session")');
    await tap(cdp, forkCenter2.x, forkCenter2.y);
    const afterFork = await evaluate(cdp, 'window.__fx.metrics()');
    check(
      afterFork.runs.filter((id) => id === 'fork-session').length === 1 && afterFork.isOpen === false,
      '轻点「分支为新会话」只执行一次并收起浮卡',
      JSON.stringify({ runs: afterFork.runs, isOpen: afterFork.isOpen }),
    );
    measurements.cardItems = { subCenter, forkCenter, afterSub, afterFork };
    check(
      afterFork.underClicks === underBeforeCardTaps,
      '卡内轻点没有穿透到底层按钮',
      JSON.stringify({ before: underBeforeCardTaps, after: afterFork.underClicks }),
    );

    /* ---------- 4. 弱态（未落盘实时消息）两项仍不可执行 ---------- */

    await evaluate(cdp, `window.__fx.alignFootNearBottom(${NONE_TURN})`);
    const weakOpen = await openFromFoot(cdp, NONE_TURN);
    check(weakOpen.ok, '未落盘消息也能打开浮卡（展示禁用原因）', JSON.stringify(weakOpen));
    const weakSub = await evaluate(cdp, 'window.__fx.panelItemCenter("create-sub-conversation")');
    const weakFork = await evaluate(cdp, 'window.__fx.panelItemCenter("fork-session")');
    check(Boolean(weakSub && weakFork && weakSub.disabled && weakFork.disabled), '弱态两项都是禁用态', JSON.stringify({ weakSub, weakFork }));
    const runsBeforeWeak = await evaluate(cdp, 'window.__fx.runs()');
    await tap(cdp, weakSub.x, weakSub.y);
    await tap(cdp, weakFork.x, weakFork.y);
    const afterWeak = await evaluate(cdp, 'window.__fx.metrics()');
    check(
      JSON.stringify(afterWeak.runs) === JSON.stringify(runsBeforeWeak),
      '禁用项轻点不执行任何分支动作',
      JSON.stringify({ before: runsBeforeWeak, after: afterWeak.runs }),
    );
    check(afterWeak.isOpen === true, '禁用项轻点后浮卡仍开着（没有误关）', JSON.stringify({ isOpen: afterWeak.isOpen }));
    measurements.weak = { weakSub, weakFork, afterWeak };

    /* ---------- 5. Escape 关闭 ---------- */

    await pressEscape(cdp);
    const afterEscape = await evaluate(cdp, 'window.__fx.metrics()');
    check(afterEscape.isOpen === false, 'Escape 关闭浮卡', JSON.stringify({ isOpen: afterEscape.isOpen, activeEl: afterEscape.activeEl }));

    /* ---------- 6. 浅 / 深色：命中、显示与定位一致 ---------- */

    await evaluate(cdp, `window.__fx.alignFootNearBottom(${ANCHOR_TURN})`);
    const lightOpen = await openFromFoot(cdp, ANCHOR_TURN);
    const lightMetrics = await evaluate(cdp, 'window.__fx.metrics()');
    const lightCenterHit = await evaluate(
      cdp,
      'window.__fx.pointInfo(' + Math.round((lightMetrics.panel.left + lightMetrics.panel.right) / 2)
        + ', ' + Math.round((lightMetrics.panel.top + lightMetrics.panel.bottom) / 2) + ')',
    );
    const lightStartHit = await evaluate(cdp, `window.__fx.pointInfo(${swipeX}, ${swipeY0})`);
    check(lightOpen.ok, '浅色下浮卡打开', JSON.stringify(lightOpen));
    check(Boolean(lightCenterHit && lightCenterHit.inPanel), '浅色下卡内中心命中卡片自身', JSON.stringify(lightCenterHit));
    check(lightMetrics.backdropPointerEvents === 'none', '浅色下外壳不命中', JSON.stringify({ backdropPointerEvents: lightMetrics.backdropPointerEvents }));
    const shotLightOpen = await cdp.send('Page.captureScreenshot', { format: 'png' });
    await fsp.writeFile(path.join(ARTIFACT_DIR, 'shot-light-open.png'), Buffer.from(shotLightOpen.data, 'base64'));

    const themeName = await evaluate(cdp, 'window.__fx.setTheme("dark")');
    await sleep(160);
    const darkMetrics = await evaluate(cdp, 'window.__fx.metrics()');
    const darkCenterHit = await evaluate(
      cdp,
      'window.__fx.pointInfo(' + Math.round((darkMetrics.panel.left + darkMetrics.panel.right) / 2)
        + ', ' + Math.round((darkMetrics.panel.top + darkMetrics.panel.bottom) / 2) + ')',
    );
    const darkStartHit = await evaluate(cdp, `window.__fx.pointInfo(${swipeX}, ${swipeY0})`);
    measurements.themes = { lightMetrics, lightCenterHit, lightStartHit, themeName, darkMetrics, darkCenterHit, darkStartHit };
    console.log(`MEAS themes ${JSON.stringify(measurements.themes)}`);
    check(themeName === 'dark', '深色主题已切到 dark', JSON.stringify({ themeName }));
    check(darkMetrics.bodyBg !== lightMetrics.bodyBg, '深色主题下页面 body 背景随主题变化', JSON.stringify({ lightBodyBg: lightMetrics.bodyBg, darkBodyBg: darkMetrics.bodyBg }));
    check(darkMetrics.isOpen === true, '深色下浮卡仍可见', JSON.stringify({ isOpen: darkMetrics.isOpen }));
    check(darkMetrics.backdropPointerEvents === 'none' && darkMetrics.panelPointerEvents === 'auto', '深色下命中规则一致（外壳 none / 卡片 auto）', JSON.stringify({
      backdropPointerEvents: darkMetrics.backdropPointerEvents,
      panelPointerEvents: darkMetrics.panelPointerEvents,
    }));
    check(
      Boolean(darkMetrics.panel && darkMetrics.panel.visible && darkMetrics.panel.top > 0 && darkMetrics.panel.bottom <= VIEWPORT.height),
      '深色下浮卡仍在视口内（无定位回退）',
      JSON.stringify(darkMetrics.panel),
    );
    check(
      JSON.stringify(darkMetrics.panel) === JSON.stringify(lightMetrics.panel),
      '浅深色浮卡位置一致',
      JSON.stringify({ light: lightMetrics.panel, dark: darkMetrics.panel }),
    );
    check(Boolean(darkCenterHit && darkCenterHit.inPanel), '深色下卡内中心命中卡片自身', JSON.stringify(darkCenterHit));
    check(Boolean(darkStartHit && darkStartHit.inBackdrop === false && darkStartHit.inPanel === false), '深色下卡外仍命中正文', JSON.stringify(darkStartHit));
    const shotDarkOpen = await cdp.send('Page.captureScreenshot', { format: 'png' });
    await fsp.writeFile(path.join(ARTIFACT_DIR, 'shot-dark-open.png'), Buffer.from(shotDarkOpen.data, 'base64'));

    /* 深色下真实 swipe 仍能滚正文（浅深色行为一致） */
    await pressEscape(cdp);
    await evaluate(cdp, `window.__fx.alignFootNearBottom(${ANCHOR_TURN})`);
    await openFromFoot(cdp, ANCHOR_TURN);
    const darkBefore = await evaluate(cdp, 'window.__fx.metrics()');
    const darkTrace = await swipe(cdp, { x: swipeX, y0: swipeY0, y1: swipeY1, steps: 12, stepDelay: 16 });
    await sleep(700);
    const darkAfter = await evaluate(cdp, 'window.__fx.metrics()');
    const darkShift = darkBefore.top - darkAfter.top;
    measurements.darkSwipe = { darkBefore, darkTrace, darkAfter, darkShift };
    console.log(`MEAS dark-swipe ${JSON.stringify({ darkShift, isOpen: darkAfter.isOpen, trace: darkTrace.map((s) => s.top) })}`);
    check(darkShift >= MIN_SWIPE_SHIFT, '深色下卡外真实 swipe 同样滚动正文', `位移 ${darkShift}px`);
    check(darkAfter.isOpen === false, '深色下滚动后浮卡同样收起', JSON.stringify({ isOpen: darkAfter.isOpen }));

    const shotLight = await cdp.send('Page.captureScreenshot', { format: 'png' });
    await fsp.writeFile(path.join(ARTIFACT_DIR, 'shot-dark-after-swipe.png'), Buffer.from(shotLight.data, 'base64'));

    await evaluate(cdp, 'window.__fx.setTheme("light")');

    /* ---------- 7. destroy：不残留捕获监听，也不再吞点击 ---------- */

    await evaluate(cdp, `window.__fx.alignFootNearBottom(${ANCHOR_TURN})`);
    await openFromFoot(cdp, ANCHOR_TURN);
    const beforeDestroy = await evaluate(cdp, 'window.__fx.metrics()');
    check(beforeDestroy.isOpen === true, 'destroy 前浮卡打开', JSON.stringify({ isOpen: beforeDestroy.isOpen }));
    const destroyed = await evaluate(cdp, 'window.__fx.destroyMenu()');
    check(destroyed.isOpen === false && destroyed.backdrop === false && destroyed.panel === false, 'destroy 移除浮卡节点并清零状态', JSON.stringify(destroyed));

    const underAfterDestroy = await evaluate(cdp, 'window.__fx.underCenter()');
    const underBefore3 = await evaluate(cdp, 'window.__fx.underClicks()');
    await tap(cdp, underAfterDestroy.x, underAfterDestroy.y);
    await tap(cdp, underAfterDestroy.x, underAfterDestroy.y);
    const afterDestroyTaps = await evaluate(cdp, 'window.__fx.metrics()');
    check(
      afterDestroyTaps.underClicks === underBefore3 + 2,
      'destroy 后不再吞点击：底层按钮连续两次都执行',
      JSON.stringify({ before: underBefore3, after: afterDestroyTaps.underClicks }),
    );

    const footAfterDestroy = await evaluate(cdp, `window.__fx.footCenter(${ANCHOR_TURN})`);
    if (footAfterDestroy) await tap(cdp, footAfterDestroy.x, footAfterDestroy.y);
    const afterDestroyFootTap = await evaluate(cdp, 'window.__fx.metrics()');
    check(afterDestroyFootTap.isOpen === false, 'destroy 后尾注轻点不再打开浮卡', JSON.stringify({ isOpen: afterDestroyFootTap.isOpen }));
    measurements.destroy = { destroyed, underAfterDestroy, afterDestroyTaps, footAfterDestroy, afterDestroyFootTap };

    await fsp.writeFile(path.join(ARTIFACT_DIR, 'measurements.json'), `${JSON.stringify(measurements, null, 2)}\n`, 'utf8');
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
    await fsp.writeFile(path.join(ARTIFACT_DIR, 'run-meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  }

  console.log(`\n${bad === 0 ? 'ALL PASS' : `${bad} CHECK(S) FAILED`}`);
  console.log(`ARTIFACTS ${ARTIFACT_DIR}`);
  if (bad > 0) {
    for (const failure of failures) console.log(`RED_REASON ${failure.name}: ${failure.detail}`);
  }
  process.exit(bad === 0 ? 0 : 1);
}

if (!SERVE_ONLY) {
  if (process.env.HANA_SKIP_BROWSER_TESTS === '1') {
    console.log('SKIP  因 HANA_SKIP_BROWSER_TESTS 跳过分支浮卡真实触控夹具');
    process.exit(0);
  }
  if (!findBrowser()) {
    console.log('SKIP  找不到 Edge/Chrome，跳过分支浮卡真实触控夹具（--serve-only 仍可用于手机复验）');
    process.exit(0);
  }
}

run().catch((error) => {
  console.error('测试运行异常:', error);
  process.exit(2);
});
