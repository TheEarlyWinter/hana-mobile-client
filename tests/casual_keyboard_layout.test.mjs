/* tests/casual_keyboard_layout.test.mjs — 闲聊面板「键盘让消息区变矮」的真实浏览器几何复现
 *
 * 契约（docs/superpowers/plans/2026-12-01-casual-keyboard.md 目标与边界）：
 *   - 键盘占掉一截高度之后，原本贴着底的最新一条仍要完整落在消息区内（不被推到下方）；
 *   - 用户已经翻到历史里时，尺寸变化不许把人拽回底部；
 *   - 两条让位路径都要覆盖：Android adjustResize 式的布局视口变矮（--kb 恒 0），
 *     以及布局不变、--kb 变大（VisualViewport 内缩那套）。
 *
 * 为什么必须是真浏览器：遮挡距离是布局结果，假 DOM 里量不出来。这里加载仓库里
 * **真实的 web/casual-view.js 与真实 casual.css / style.css**，夹具只做三件事：
 * 合成若干条纯文本、改视口高度、改 --kb。不连宿主、不读认证、不发真实消息。
 * 本文件是「组件几何复现」，不是 Android IME 实测，报告里也不许写成实测。
 *
 * 产物（tests/artifacts 已 gitignore，只增不删）：本次 run 的 geometry.json、最小截图、
 * 独立 Chrome profile 都留在 run 目录里。环境变量 CASUAL_KEYBOARD_CHROME 可覆盖 Chrome 路径。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpSession, listTargets } from '../scripts/devtools/lib/cdp.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const ART_DIR = path.join(ROOT, 'tests', 'artifacts', 'casual-keyboard-layout');
const RUN_ID = `${Date.now()}-${process.pid}`;
const RUN_DIR = path.join(ART_DIR, `run-${RUN_ID}`);
const PROFILE_DIR = path.join(RUN_DIR, 'chrome-profile');

const CHROME_CANDIDATES = [
  process.env.CASUAL_KEYBOARD_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
].filter(Boolean);

const VIEW_WIDTH = 411;
const VIEW_HEIGHT = 800;      // 键盘没弹起来时的布局高度
const KB_PX = 300;            // 键盘吃掉的高度（两条路径都用同一个数，便于对照）

/* ------------------------------------------------------------------ */
/* 夹具页面：真实组件 + 真实样式，只补一个铺满视口的容器                  */
/* ------------------------------------------------------------------ */

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>casual keyboard layout</title>
<link rel="stylesheet" href="/web/style.css">
<link rel="stylesheet" href="/web/casual.css">
<style>
/* 只让文档自身铺满视口；不让产品样式为测试让路。 */
html, body { height: 100%; margin: 0; }
</style>
</head>
<body>
<script type="module">
import { createCasualView } from '/web/casual-view.js';

/* 合成若干条纯文本：条数足够让消息区滚起来，再加一条显眼的末条。 */
const entries = [];
for (let i = 0; i < 28; i += 1) {
  entries.push({
    id: 'k' + (i + 1),
    actor: i % 2 === 0 ? 'agent' : 'user',
    occurredAt: 1700000000000 + i * 1000,
    item: { kind: 'text', text: '第 ' + (i + 1) + ' 条消息：键盘弹起来的时候我还在不在这一屏里。' },
  });
}

const view = createCasualView({ document });
view.setState({ entries: entries, agentName: 'Hana' });
view.open();

const rootEl = () => document.querySelector('.casual-view');
const messagesEl = () => rootEl().querySelector('.casual-messages');
const composerEl = () => rootEl().querySelector('.casual-composer');
const lastRowEl = () => {
  const rows = rootEl().querySelectorAll('.casual-row');
  return rows.length ? rows[rows.length - 1] : null;
};

function rectOf(el) {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.x * 100) / 100,
    y: Math.round(r.y * 100) / 100,
    w: Math.round(r.width * 100) / 100,
    h: Math.round(r.height * 100) / 100,
    top: Math.round(r.top * 100) / 100,
    bottom: Math.round(r.bottom * 100) / 100,
    right: Math.round(r.right * 100) / 100,
  };
}

const kbPx = () => {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--kb').trim();
  return raw ? parseFloat(raw) || 0 : 0;
};

function measure(label) {
  const m = messagesEl();
  const root = rootEl();
  const composer = composerEl();
  const row = lastRowEl();
  const mRect = rectOf(m);
  const rowRect = rectOf(row);
  const max = Math.max(0, m.scrollHeight - m.clientHeight);
  return {
    label,
    viewport: {
      innerHeight: window.innerHeight,
      innerWidth: window.innerWidth,
      vvHeight: window.visualViewport ? Math.round(window.visualViewport.height * 100) / 100 : null,
      kb: kbPx(),
    },
    root: rectOf(root),
    messages: mRect,
    composer: rectOf(composer),
    lastRow: rowRect,
    lastRowInsideMessages: rowRect && mRect
      ? Math.max(0, Math.round((rowRect.bottom - mRect.bottom) * 100) / 100)
      : null,
    scroll: {
      top: Math.round(m.scrollTop * 100) / 100,
      clientHeight: m.clientHeight,
      scrollHeight: m.scrollHeight,
      max,
    },
    atBottom: Math.abs(m.scrollTop - max) <= 1,
  };
}

function pinToBottom() {
  const m = messagesEl();
  m.scrollTop = m.scrollHeight;
  return m.scrollTop;
}

function scrollUpBy(px) {
  const m = messagesEl();
  m.scrollTop = Math.max(0, m.scrollTop - px);
  return m.scrollTop;
}

function setKb(px) {
  document.documentElement.style.setProperty('--kb', typeof px === 'number' ? px + 'px' : String(px));
  return kbPx();
}

window.__kb = {
  view, measure, pinToBottom, scrollUpBy, setKb, close: () => view.close(), open: () => view.open(), messagesEl, rootEl,
};
await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
window.__kbReady = true;
</script>
</body></html>`;

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function startServer() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/__casual_keyboard.html') {
      res.writeHead(200, { 'content-type': MIME['.html'] });
      res.end(PAGE_HTML);
      return;
    }
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(ROOT, rel);
    if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    try {
      const buf = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
      res.end(buf);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/* ------------------------------------------------------------------ */
/* Chrome + CDP（与 serene_summary_layout 同一套启动/收尾约定）           */
/* ------------------------------------------------------------------ */

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(file, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const text = await readFile(file, 'utf8');
      if (text.trim()) return text;
    } catch {
      /* 还没写出来 */
    }
    await sleep(100);
  }
  throw new Error(`等待 ${file} 超时（Chrome 没有写出调试端口）`);
}

/** 拉起 Chrome：spawn 之后立刻把 child 交给外层句柄，等端口超时也能在 finally 收尾。 */
async function launchChrome(binary, profileDir, holder) {
  const child = spawn(binary, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  holder.child = child;
  holder.exitP = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      holder.exit = { code, signal, at: Date.now() };
      resolve(holder.exit);
    });
    child.once('error', (err) => {
      holder.spawnError = String(err && err.message ? err.message : err);
    });
  });

  const stderr = [];
  holder.stderr = stderr;
  child.stderr.on('data', (chunk) => stderr.push(String(chunk)));

  const text = await waitForFile(path.join(profileDir, 'DevToolsActivePort'));
  const port = Number(String(text).split(/\r?\n/)[0]);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`DevToolsActivePort 内容异常：${JSON.stringify(text.slice(0, 80))}`);
  }
  holder.port = port;
  return { child, port, stderr };
}

async function waitForExit(holder, timeoutMs) {
  if (holder.exit) return holder.exit;
  if (!holder.exitP) return null;
  const raced = await Promise.race([holder.exitP, sleep(timeoutMs).then(() => 'timeout')]);
  return raced === 'timeout' ? null : raced;
}

/** 兜底：只结束自己 spawn 的那一个 PID（含子进程树），绝不按进程名批量杀 Chrome。 */
async function killOwnPid(pid) {
  if (!Number.isInteger(pid)) return null;
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      killer.once('exit', (code) => resolve({ killed: true, code }));
      killer.once('error', (err) => resolve({ killed: false, error: String(err.message || err) }));
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
    return { killed: true, code: null };
  } catch (err) {
    return { killed: false, error: String(err.message || err) };
  }
}

async function portGone(port, timeoutMs = 3000) {
  if (!Number.isInteger(port)) return null;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
      if (!res.ok) return true;
      await sleep(100);
    } catch {
      return true;
    }
  }
  return false;
}

async function connectPage(port) {
  const started = Date.now();
  while (Date.now() - started < 15000) {
    const targets = await listTargets(port);
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (page) return CdpSession.connect(page.webSocketDebuggerUrl);
    await sleep(100);
  }
  throw new Error('没有拿到可连接的 page target');
}

async function waitInPage(session, expression, label, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const res = await session.evaluate(`Boolean(${expression})`);
    if (res.ok && res.value === true) return;
    if (res.ok === false) throw new Error(`${label} 期间页面报错：${res.error}`);
    await sleep(100);
  }
  throw new Error(`等待 ${label} 超时`);
}

/* ------------------------------------------------------------------ */
/* 断言工具                                                            */
/* ------------------------------------------------------------------ */

let bad = 0;
const failures = [];
function t(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    failures.push(`${name}: ${err.message}`);
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

/**
 * 「最新一条还在可见区内」：末条行的底边不能越过消息视口底边。
 * 贴底时行底边还会比视口底边高出一个 padding，所以这里只卡上界。
 */
const assertLatestVisible = (m, scene) => {
  assert.ok(m, `${scene} 没有量到几何`);
  assert.ok(
    m.lastRowInsideMessages <= 1,
    `${scene}：最新一条被推到消息视口下方 ${m.lastRowInsideMessages}px（应当 <= 1）`,
  );
};

/* ------------------------------------------------------------------ */
/* 主流程                                                             */
/* ------------------------------------------------------------------ */

const chromePath = findChrome();
if (!chromePath) {
  console.error('FAIL  本机没有可用的 Chrome，真实几何复现无法进行（这门用例不允许 SKIP）');
  console.error(`      找过：${CHROME_CANDIDATES.join(' / ')}`);
  process.exit(1);
}

await mkdir(PROFILE_DIR, { recursive: true });

const geometry = {
  chrome: chromePath,
  runId: RUN_ID,
  runPath: RUN_DIR,
  profilePath: PROFILE_DIR,
  note: '组件几何复现，不是 Android IME 实测',
  scenes: {},
  shots: [],
  chromeClosed: null,
};

const chromeHolder = { child: null, exitP: null, exit: null, port: null, stderr: [], spawnError: null };
let session = null;
let serverHandle = null;

try {
  serverHandle = await startServer();
  const base = `http://127.0.0.1:${serverHandle.port}`;

  const launched = await launchChrome(chromePath, PROFILE_DIR, chromeHolder);
  session = await connectPage(launched.port);

  await session.request('Page.enable');
  await session.request('Runtime.enable');
  await session.request('Emulation.setDeviceMetricsOverride', {
    width: VIEW_WIDTH, height: VIEW_HEIGHT, deviceScaleFactor: 1, mobile: true,
  });
  await session.request('Page.navigate', { url: `${base}/__casual_keyboard.html` });
  await waitInPage(session, 'window.__kbReady === true', '夹具页面就绪');

  const run = async (expression) => {
    const res = await session.evaluate(expression);
    if (!res.ok) throw new Error(`页面内执行失败：${res.error}`);
    return res.value;
  };
  const shot = async (name) => {
    const res = await session.request('Page.captureScreenshot', { format: 'png' });
    const file = path.join(RUN_DIR, `${name}.png`);
    await writeFile(file, Buffer.from(res.data, 'base64'));
    geometry.shots.push(file);
    return file;
  };
  const setViewportHeight = async (height) => {
    await session.request('Emulation.setDeviceMetricsOverride', {
      width: VIEW_WIDTH, height, deviceScaleFactor: 1, mobile: true,
    });
    await sleep(250); // 布局 + 尺寸观察回调 + 补帧
  };
  const measure = (label) => run(`window.__kb.measure(${JSON.stringify(label)})`);

  /* ---------------- 基线：键盘没弹，贴着底 ---------------- */

  await run('window.__kb.pinToBottom()');
  await sleep(120);
  geometry.scenes.baseline = await measure('baseline');
  await shot('casual-keyboard-411-baseline');

  /* ---------------- 路径 A：Android adjustResize 式布局视口变矮（--kb 恒 0） ---------------- */

  await setViewportHeight(VIEW_HEIGHT - KB_PX);
  geometry.scenes.layoutShrink = await measure('layoutShrink');
  await shot('casual-keyboard-411-layout-shrink');

  /* 恢复原布局并重新贴底，进入路径 B。 */
  await setViewportHeight(VIEW_HEIGHT);
  await run('window.__kb.pinToBottom()');
  await sleep(150);

  /* ---------------- 路径 B：布局不变，--kb 变大 ---------------- */

  await run(`window.__kb.setKb(${KB_PX})`);
  await sleep(250);
  geometry.scenes.kbInset = await measure('kbInset');
  await shot('casual-keyboard-411-kb-inset');

  /* ---------------- 收键盘：面板变高，不能留在旧位置 ---------------- */

  await run('window.__kb.setKb(0)');
  await sleep(250);
  geometry.scenes.kbReleased = await measure('kbReleased');
  await shot('casual-keyboard-411-kb-released');

  /* ---------------- 在矮面板上关掉再打开：一次就贴底 ---------------- */

  await run('window.__kb.close()');
  await run(`window.__kb.setKb(${KB_PX})`);
  await sleep(200);
  await run('window.__kb.open()');
  await sleep(250);
  geometry.scenes.reopenShrunk = await measure('reopenShrunk');
  await shot('casual-keyboard-411-reopen-shrunk');

  /* ---------------- 路径 C：已翻历史，再让 --kb 变大 ---------------- */

  await run('window.__kb.setKb(0)');
  await sleep(200);
  await run('window.__kb.pinToBottom()');
  await sleep(120);
  await run('window.__kb.scrollUpBy(400)');   // 用户自己往上翻
  await sleep(150);
  geometry.scenes.historyBefore = await measure('historyBefore');

  await run(`window.__kb.setKb(${KB_PX})`);
  await sleep(250);
  geometry.scenes.historyDuring = await measure('historyDuring');
  await shot('casual-keyboard-411-history-kb');

  await writeFile(path.join(RUN_DIR, 'geometry.json'), `${JSON.stringify(geometry, null, 2)}\n`, 'utf8');
} catch (err) {
  console.error(`FAIL  浏览器几何复现流程中断：${err && err.stack ? err.stack : err}`);
  bad += 1;
  failures.push(`流程中断: ${err && err.message ? err.message : err}`);
} finally {
  /* 收尾（不删任何证据）：先请浏览器自己关 → 等本次 child 真退出 → 只在超时时按确切 PID 兜底。 */
  const chromeClosed = { browserClose: null, exited: null, fallbackKill: null, afterKillExit: null, portGone: null };
  if (session && !session.closed) {
    try {
      await session.request('Browser.close', {}, { timeout: 5000 });
      chromeClosed.browserClose = 'ok';
    } catch (err) {
      chromeClosed.browserClose = `error: ${err && err.message ? err.message : err}`;
    }
  }

  const exited = await waitForExit(chromeHolder, 10000);
  chromeClosed.exited = exited || 'timeout';
  if (!exited && chromeHolder.child) {
    chromeClosed.fallbackKill = await killOwnPid(chromeHolder.child.pid);
    chromeClosed.afterKillExit = (await waitForExit(chromeHolder, 5000)) || 'timeout';
  }

  chromeClosed.portGone = await portGone(chromeHolder.port, 3000);
  chromeClosed.childExitCode = chromeHolder.child ? chromeHolder.child.exitCode : null;
  geometry.chromeClosed = chromeClosed;

  try { session?.close(); } catch { /* 已经断了就算了 */ }
  if (serverHandle?.server) serverHandle.server.close();

  try {
    await writeFile(path.join(RUN_DIR, 'geometry.json'), `${JSON.stringify(geometry, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.error(`note  geometry 收尾写入失败：${err && err.message ? err.message : err}`);
  }
}

/* ------------------------------------------------------------------ */
/* 断言（几何齐了才跑；流程中断时上面已经记了一条失败）                   */
/* ------------------------------------------------------------------ */

const scene = (name) => geometry.scenes[name];

t('夹具自检：两条路径都真的让消息视口变矮了', () => {
  const base = scene('baseline');
  const shrink = scene('layoutShrink');
  const kb = scene('kbInset');
  assert.ok(base && shrink && kb, '几何数据缺失');
  assert.equal(base.viewport.kb, 0, `基线 --kb 应为 0，实际 ${base.viewport.kb}`);
  assert.ok(
    shrink.messages.h <= base.scroll.clientHeight - KB_PX + 2,
    `布局视口变矮后消息区应少约 ${KB_PX}px：${shrink.messages.h} vs ${base.scroll.clientHeight}`,
  );
  assert.equal(shrink.viewport.kb, 0, 'adjustResize 式变矮时 --kb 仍为 0');
  assert.equal(kb.viewport.kb, KB_PX, `--kb 应为 ${KB_PX}px，实际 ${kb.viewport.kb}`);
  assert.ok(
    kb.messages.h <= base.scroll.clientHeight - KB_PX + 2,
    `--kb 抬高面板后消息区应少约 ${KB_PX}px：${kb.messages.h} vs ${base.scroll.clientHeight}`,
  );
});

t('基线：键盘没弹时最新一条完整可见', () => {
  const base = scene('baseline');
  assert.ok(base, '基线几何缺失');
  assert.equal(base.atBottom, true, `基线应贴着底，实际 top=${base.scroll.top} max=${base.scroll.max}`);
  assertLatestVisible(base, '基线');
});

t('布局视口变矮（adjustResize）：最新一条仍在输入区上方，不被推到下方', () => {
  const shrink = scene('layoutShrink');
  assertLatestVisible(shrink, '布局视口变矮');
  assert.equal(
    shrink.atBottom,
    true,
    `布局变矮后仍应贴着新底部，实际 top=${shrink.scroll.top} max=${shrink.scroll.max}`,
  );
});

t('布局不变、--kb 变大：最新一条仍在输入区上方，不被推到下方', () => {
  const kb = scene('kbInset');
  assertLatestVisible(kb, '--kb 变大');
  assert.equal(
    kb.atBottom,
    true,
    `--kb 变大后仍应贴着新底部，实际 top=${kb.scroll.top} max=${kb.scroll.max}`,
  );
});

t('已翻历史时 --kb 变大：位置保持，不被拽到底', () => {
  const before = scene('historyBefore');
  const during = scene('historyDuring');
  assert.ok(before && during, '历史场景几何缺失');
  assert.equal(before.atBottom, false, '夹具：翻历史后应当不贴底');
  assert.ok(
    Math.abs(during.scroll.top - before.scroll.top) <= 1,
    `翻历史时位置应保持 ${before.scroll.top}，实际 ${during.scroll.top}`,
  );
  assert.equal(during.atBottom, false, '翻历史时不能被尺寸变化拽到底');
});

t('收键盘：消息区变高后仍贴着新底部', () => {
  const released = scene('kbReleased');
  assert.ok(released, '收键盘场景几何缺失');
  assert.equal(released.viewport.kb, 0, `收键盘后 --kb 应回到 0，实际 ${released.viewport.kb}`);
  assertLatestVisible(released, '收键盘');
  assert.equal(
    released.atBottom,
    true,
    `收键盘后应贴着新底部，实际 top=${released.scroll.top} max=${released.scroll.max}`,
  );
});

t('在矮面板上关闭再打开：一次就贴到当前底部', () => {
  const reopened = scene('reopenShrunk');
  assert.ok(reopened, '重开场景几何缺失');
  assert.equal(reopened.viewport.kb, KB_PX, `重开时面板仍是矮的（--kb=${reopened.viewport.kb}）`);
  assertLatestVisible(reopened, '矮面板重开');
  assert.equal(
    reopened.atBottom,
    true,
    `重开后应贴着当前底部，实际 top=${reopened.scroll.top} max=${reopened.scroll.max}`,
  );
});

t('收尾：浏览器由自己关掉，本次子进程退出、调试端口释放', () => {
  const c = geometry.chromeClosed;
  assert.ok(c, '没有记录收尾结果');
  assert.equal(c.browserClose, 'ok', `Browser.close 未成功：${c.browserClose}`);
  assert.notEqual(c.exited, 'timeout', 'Browser.close 之后子进程没有退出');
  assert.equal(c.fallbackKill, null, '不该走到按 PID 兜底');
  assert.equal(c.portGone, true, '调试端口没有释放');
});

/* ------------------------------------------------------------------ */

console.log('\n---- 几何摘要（取自本次 geometry.json 实值） ----');
for (const [name, m] of Object.entries(geometry.scenes)) {
  if (!m) continue;
  console.log(
    `${name.padEnd(14)} kb=${m.viewport.kb} innerH=${m.viewport.innerHeight}`
    + ` messages=${m.messages.w}x${m.messages.h} top=${m.scroll.top}/${m.scroll.max}`
    + ` lastRowBottomOver=${m.lastRowInsideMessages} atBottom=${m.atBottom}`,
  );
}
console.log(`runPath=${RUN_DIR}`);
console.log(`profilePath=${PROFILE_DIR}（保留，不删）`);
if (geometry.chromeClosed) {
  const c = geometry.chromeClosed;
  console.log(`Browser.close=${c.browserClose} childExit=${JSON.stringify(c.exited)} fallbackKill=${JSON.stringify(c.fallbackKill)} portGone=${c.portGone}`);
}

if (bad > 0) {
  console.error(`\nFAILED: ${bad} 项失败`);
  for (const line of failures) console.error(`  - ${line}`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
