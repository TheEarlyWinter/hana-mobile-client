/* tests/serene_summary_layout.test.mjs — 沉静摘要行的真实浏览器布局与点击验收
 *
 * 契约（docs/superpowers/specs/2026-12-01-serene-process-summary-design.md 行为约束）：
 *   - 沉静 summary 是一行裸行：左状态图标、中间「当前步骤 + 累计计数」、右 ›；
 *     没有胶囊背景/边框，仅思考与含工具使用同一套样式；
 *   - 320 / 411 / 960 CSS px 下都只有一行，且不撑出横向滚动；步骤文案先省略，
 *     累计计数保留完整 DOM 文案；
 *   - 折叠时整个 .meta-body 不可见（summary 下面不能露最后一条工具行），
 *     点一次展开能看全部思考/工具，再点一次收起；
 *   - 心情条是独立一条，不并入过程行；
 *   - 经典模式保留工具名与原生 details 行为，不留沉静专属结构。
 *
 * 为什么必须是真浏览器：胶囊背景、一行高度、省略号与横向溢出都是布局结果，字符串匹配
 * CSS 源或假 DOM 都测不出来。这里用本机 Chrome（headless）+ 它自己的临时 profile，
 * 页面加载的是仓库里**真实的 style.css 与真实 chat-renderer.js**，夹具只提供容器骨架，
 * 不手刻 summary 或其样式。
 *
 * 浏览器缺失按失败处理（不 SKIP）：这门用例的存在意义就是真实布局证据。
 *
 * 产物（gitignored）：tests/artifacts/serene-summary-layout/*.png 与 geometry json。
 * 环境变量：SERENE_CHROME 可覆盖 Chrome 可执行文件路径。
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
const ART_DIR = path.join(ROOT, 'tests', 'artifacts', 'serene-summary-layout');
/* 每次运行一个独立目录：截图、几何、临时 profile 全在里里，不覆盖旧 run、不删任何证据。 */
const RUN_ID = `${Date.now()}-${process.pid}`;
const RUN_DIR = path.join(ART_DIR, `run-${RUN_ID}`);
const PROFILE_DIR = path.join(RUN_DIR, 'chrome-profile');

const CHROME_CANDIDATES = [
  process.env.SERENE_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
].filter(Boolean);

const WIDTHS = [320, 411, 960];

/* ------------------------------------------------------------------ */
/* 夹具页面：只有容器骨架 + 真实模块 + 真实样式                          */
/* ------------------------------------------------------------------ */

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>serene summary layout</title>
<link rel="stylesheet" href="/web/style.css">
<link rel="stylesheet" href="/web/pixel-bloom.css">
<style>
/* 只负责让容器铺满视口：不让产品样式为测试让路。 */
html, body { height: 100%; margin: 0; }
#view-chat { display: flex; flex-direction: column; height: 100%; }
</style>
</head>
<body>
<main id="view-chat" class="view view-chat">
  <div id="transcript" class="transcript"></div>
  <div id="composer" class="composer-area"></div>
</main>
<div id="lightbox" hidden><img id="lightboxImg" alt=""></div>
<script type="module">
import { createChatRenderer } from '/web/chat-renderer.js';
import { sereneSummary } from '/web/turn-summary.js';

const state = {
  session: { sessionId: 's-layout', path: 'C:/sessions/layout', agentName: 'Hana' },
  agentName: 'Hana',
  userName: '你',
  turn: null, turnBody: null, turnFootEl: null, turnMeta: null, textEl: null,
  streamingRaw: '', thinkAt: 0, replaying: false, moodEl: null, moodRaw: '',
  turnStart: 0, firstTokenMs: 0, charCount: 0, speed: 0,
};

const renderer = createChatRenderer({
  state,
  getElement: (id) => document.getElementById(id),
  getHistoryView: () => null,
  cardController: null,
  fileUrls: { forFile: async () => ({ readUrl: null, downloadUrl: null }) },
  paintAvatar: () => {},
  agentAvatarUrlById: () => '',
  userAvatarUrl: () => '',
  flash: () => {},
  onBusyChange: () => {},
  // formatter 就是装配层公开的注入点：压力场景用它造高位数累计，
  // 只验证 CSS 排版，不造假称真实累计行为。
  formatSereneSummary: (stats) => (window.__stress ? window.__stress : sereneSummary(stats)),
});
renderer.setViewMode('serene');

const metaNode = () => document.querySelector('.turn-meta');
const summaryNode = () => { const m = metaNode(); return m ? m.querySelector('summary') : null; };

window.__layout = {
  state,
  renderer,
  metaNode,
  summaryNode,

  reset() {
    window.__stress = null;
    document.getElementById('transcript').innerHTML = '';
    renderer.resetTurnState();
    renderer.setViewMode('serene');
  },

  /** 用真实 renderer 造出几种过程形态；不手写 DOM。 */
  scenario(name) {
    this.reset();
    if (name === 'thinking') {
      renderer.startAssistantTurn();
      renderer.addThinking('先看一遍这一轮的目录结构和构建脚本，再决定要不要动配置');
      return true;
    }
    if (name === 'tool') {
      renderer.startAssistantTurn();
      renderer.addThinking('先看一遍构建脚本');
      renderer.addTool('read', undefined, '运行中', 'c1', { file_path: 'web/app.js' });
      return true;
    }
    if (name === 'failed') {
      renderer.startAssistantTurn();
      renderer.addTool('edit', undefined, '运行中', 'c1', { file_path: 'web/app.js' });
      renderer.addTool('read', undefined, '运行中', 'c2', { file_path: 'web/md.js' });
      renderer.finishTool('c2', false);
      return true;
    }
    if (name === 'finished') {
      renderer.startAssistantTurn();
      renderer.addThinking('想一想');
      renderer.addTool('read', undefined, '运行中', 'c1', {});
      renderer.finishTool('c1', true);
      renderer.finishTurn();
      return true;
    }
    if (name === 'mood') {
      renderer.startAssistantTurn();
      renderer.addThinking('先看一下目录');
      renderer.addTool('read', undefined, '运行中', 'c1', { file_path: 'web/app.js' });
      renderer.setMood('第 5 步先把心情条和过程行分开看，别混成一条');
      return true;
    }
    if (name === 'heavy') {
      renderer.startAssistantTurn();
      for (let i = 0; i < 12; i += 1) {
        renderer.addThinking('第 ' + (i + 1) + ' 段思考');
        renderer.addTool('read', undefined, '运行中', 'h' + i, { file_path: 'web/app.js' });
      }
      for (let i = 12; i < 22; i += 1) {
        renderer.addTool('read', undefined, '运行中', 'h' + i, { file_path: 'web/md.js' });
      }
      renderer.finishTool('h0', false);
      renderer.finishTool('h1', false);
      renderer.finishTool('h2', false);
      return true;
    }
    if (name === 'stress') {
      // 极端计数：只通过 formatter 注入点给一串超长文案，不造几千个工具节点，
      // 不声称这是真实累计行为，只为把 CSS 排版压到物理边界。
      window.__stress = '123,456 次思考 · 789,012 项操作 · 34,567 项未成功 · 正在进行';
      renderer.startAssistantTurn();
      renderer.addThinking('看一下构建脚本');
      renderer.addTool('read', undefined, '运行中', 'c1', { file_path: 'web/app.js' });
      window.__stress = null;
      return true;
    }
    return false;
  },

  /**
   * 数「文字换了多少行」：只看文字节点，Range 的 client rect 里出现几个不同的 top。
   * 不看装饰元素（像素花是 18px 图标，会把 top 多算一个）。
   */
  lineBoxes() {
    const s = summaryNode();
    if (!s) return null;
    const range = document.createRange();
    const tops = new Set();
    const walker = document.createTreeWalker(s, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) tops.add(Math.round(rect.top * 2) / 2);
    }
    return tops.size;
  },

  /** 几何与样式快照：断言都在 Node 侧做，页面只负责量。 */
  measure() {
    const m = metaNode();
    const s = summaryNode();
    const label = m ? m.querySelector('.meta-summary-label') : null;
    const counts = m ? m.querySelector('.meta-summary-counts') : null;
    const body = m ? m.querySelector('.meta-body') : null;
    const mood = document.querySelector('.mood-strip');
    const cs = s ? getComputedStyle(s) : null;
    const rect = s ? s.getBoundingClientRect() : null;
    const lineHeight = cs ? (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4) : 0;
    return {
      viewport: { w: window.innerWidth, h: window.innerHeight },
      doc: {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        bodyScrollWidth: document.body.scrollWidth,
      },
      metaClass: m ? String(m.className) : null,
      metaOpen: m ? m.open === true : null,
      summary: s ? {
        text: s.textContent,
        rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height, right: rect.right },
        /* 内部溢出看自己的 scroll/client：文档不滚不代表 summary 内没被裁。 */
        scrollWidth: s.scrollWidth,
        clientWidth: s.clientWidth,
        contentRight: rect.right - (parseFloat(cs.paddingRight) || 0) - (parseFloat(cs.borderRightWidth) || 0),
        lineHeight,
        /* 只认 lineBoxes（按文字节点数行）。别再算 rect.h/lineHeight：
           * 行高饱和（28px 的 min-height/图标）会把它误算成 2。 */
        lineBoxes: window.__layout.lineBoxes(),
        display: cs.display,
        flexWrap: cs.flexWrap,
        backgroundColor: cs.backgroundColor,
        borderTopWidth: cs.borderTopWidth,
        borderTopStyle: cs.borderTopStyle,
        borderRadius: cs.borderTopLeftRadius,
        paddingLeft: cs.paddingLeft,
        paddingRight: cs.paddingRight,
        minHeight: cs.minHeight,
        cursor: cs.cursor,
        chevron: (() => {
          const after = getComputedStyle(s, '::after');
          return { content: after.content, fontSize: after.fontSize, display: after.display };
        })(),
      } : null,
      label: label ? {
        text: label.textContent,
        hidden: label.hidden === true,
        display: getComputedStyle(label).display,
        scrollWidth: label.scrollWidth,
        clientWidth: label.clientWidth,
        textOverflow: getComputedStyle(label).textOverflow,
        whiteSpace: getComputedStyle(label).whiteSpace,
      } : null,
      counts: counts ? {
        text: counts.textContent,
        hidden: counts.hidden === true,
        display: getComputedStyle(counts).display,
        scrollWidth: counts.scrollWidth,
        clientWidth: counts.clientWidth,
        rectRight: counts.getBoundingClientRect().right,
        rectLeft: counts.getBoundingClientRect().left,
        whiteSpace: getComputedStyle(counts).whiteSpace,
        textOverflow: getComputedStyle(counts).textOverflow,
        /* 只记录三个分量，拼字符串用 + 而不是模板字面量（这段在页面模板里）。 */
        flex: getComputedStyle(counts).flexGrow + ' ' + getComputedStyle(counts).flexShrink + ' ' + getComputedStyle(counts).flexBasis,
        minWidth: getComputedStyle(counts).minWidth,
      } : null,
      body: body ? {
        display: getComputedStyle(body).display,
        height: body.getBoundingClientRect().height,
        thinks: m.querySelectorAll('.meta-think').length,
        tools: m.querySelectorAll('.meta-tool').length,
        /* 祖先 display:none 时子节点自己仍报 display:flex，所以要看它到底有没有被渲染。 */
        renderedThinks: Array.from(m.querySelectorAll('.meta-think'))
          .filter((node) => node.getClientRects().length > 0).length,
        renderedTools: Array.from(m.querySelectorAll('.meta-tool'))
          .filter((node) => node.getClientRects().length > 0).length,
      } : null,
      mood: mood ? {
        display: getComputedStyle(mood).display,
        text: (mood.querySelector('.mood-body') || {}).textContent || '',
        insideMetaBody: Boolean(mood.closest('.meta-body')),
      } : null,
      bloom: document.querySelectorAll('.pixel-bloom').length,
      summaryLabels: document.querySelectorAll('.meta-summary-label').length,
      summaryCounts: document.querySelectorAll('.meta-summary-counts').length,
    };
  },

  /** summary 的点击中心（CSS px），给 CDP 的真实鼠标事件用。 */
  summaryCenter() {
    const s = summaryNode();
    if (!s) return null;
    const r = s.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  },
};

window.__layoutReady = true;
</script>
</body></html>`;

/* ------------------------------------------------------------------ */
/* 静态服务：仓库根目录 + 一个内存里的夹具页面                            */
/* ------------------------------------------------------------------ */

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
    if (url.pathname === '/__serene_layout.html') {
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
/* Chrome + CDP                                                       */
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

/**
 * 拉起 Chrome。
 *
 * 关键：spawn 之后立刻把 child 交给外层的 holder，然后才去等 DevToolsActivePort。
 * 这样即使等端口超时/内容异常在这里 throw，外层 finally 也拿着句柄能收尾，
 * 不会留下一只没有句柄的 Chrome。
 */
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

  const activePort = path.join(profileDir, 'DevToolsActivePort');
  const text = await waitForFile(activePort);
  const port = Number(String(text).split(/\r?\n/)[0]);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`DevToolsActivePort 内容异常：${JSON.stringify(text.slice(0, 80))}`);
  }
  holder.port = port;
  return { child, port, stderr };
}

/** 等本次 child 真的退出（不包含任何全局进程清理）。 */
async function waitForExit(holder, timeoutMs) {
  if (holder.exit) return holder.exit;
  if (!holder.exitP) return null;
  const raced = await Promise.race([holder.exitP, sleep(timeoutMs).then(() => 'timeout')]);
  return raced === 'timeout' ? null : raced;
}

/**
 * 兜底：只在「自己 spawn 的进程正常关闭超时」时按确切 PID 结束它，并等结果。
 * 绝不按进程名批量杀 Chrome。
 */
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

/** 本次 run 的调试端口是否已经不在了（进程真的没了，而不是只退了 socket）。 */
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
    const targets = await listTargets(port, { baseUrl: `http://127.0.0.1:${port}` });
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

const TRANSPARENT = new Set(['rgba(0, 0, 0, 0)', 'transparent']);
const isOneLine = (m) => m.summary && m.summary.lineBoxes === 1 && m.summary.rect.h <= m.summary.lineHeight * 2;

/* ------------------------------------------------------------------ */
/* 主流程                                                             */
/* ------------------------------------------------------------------ */

const chromePath = findChrome();
if (!chromePath) {
  console.error('FAIL  本机没有可用的 Chrome，真实布局验收无法进行（这门用例不允许 SKIP）');
  console.error(`      找过：${CHROME_CANDIDATES.join(' / ')}`);
  process.exit(1);
}

await mkdir(PROFILE_DIR, { recursive: true });

const geometry = {
  chrome: chromePath,
  runId: RUN_ID,
  runPath: RUN_DIR,
  profilePath: PROFILE_DIR,
  widths: {},
  clicks: {},
  classic: {},
  shots: [],
};
/** spawn 后就交给外层的句柄：helper 内部报错也能在 finally 里收尾。 */
const chromeHolder = { child: null, exitP: null, exit: null, port: null, stderr: [], spawnError: null };
let session = null;
let serverHandle = null;
let chromeClosed = null;

try {
  serverHandle = await startServer();
  const base = `http://127.0.0.1:${serverHandle.port}`;

  const launched = await launchChrome(chromePath, PROFILE_DIR, chromeHolder);
  session = await connectPage(launched.port);

  await session.request('Page.enable');
  await session.request('Runtime.enable');
  await session.request('Emulation.setDeviceMetricsOverride', {
    width: 411, height: 800, deviceScaleFactor: 1, mobile: true,
  });
  await session.request('Page.navigate', { url: `${base}/__serene_layout.html` });
  await waitInPage(session, 'window.__layoutReady === true', '夹具页面就绪');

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

  /* ---------------- 三个视口 × 六种过程形态 ---------------- */

  for (const width of WIDTHS) {
    await session.request('Emulation.setDeviceMetricsOverride', {
      width, height: 800, deviceScaleFactor: 1, mobile: width <= 480,
    });
    geometry.widths[width] = {};
    for (const scenario of ['thinking', 'tool', 'failed', 'finished', 'heavy', 'stress']) {
      await run(`window.__layout.scenario(${JSON.stringify(scenario)})`);
      await sleep(60);
      const measured = await run('window.__layout.measure()');
      geometry.widths[width][scenario] = measured;
      await shot(`serene-summary-${width}-${scenario}`);
    }
  }

  /* ---------------- 点击一次展开 / 再点收起（411，真实鼠标事件） ---------------- */

  await session.request('Emulation.setDeviceMetricsOverride', {
    width: 411, height: 800, deviceScaleFactor: 1, mobile: true,
  });
  await run("window.__layout.scenario('tool')");
  await sleep(60);
  const beforeClick = await run('window.__layout.measure()');
  const center = await run('window.__layout.summaryCenter()');
  await session.request('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: center.x, y: center.y, button: 'left', clickCount: 1,
  });
  await session.request('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: center.x, y: center.y, button: 'left', clickCount: 1,
  });
  await sleep(120);
  const afterOpen = await run('window.__layout.measure()');
  await shot('serene-summary-411-tool-expanded');

  const center2 = await run('window.__layout.summaryCenter()');
  await session.request('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: center2.x, y: center2.y, button: 'left', clickCount: 1,
  });
  await session.request('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: center2.x, y: center2.y, button: 'left', clickCount: 1,
  });
  await sleep(120);
  const afterClose = await run('window.__layout.measure()');
  geometry.clicks = { beforeClick, afterOpen, afterClose };

  /* ---------------- 心情条独立 ---------------- */

  await run("window.__layout.scenario('mood')");
  await sleep(60);
  geometry.mood = await run('window.__layout.measure()');
  await shot('serene-summary-411-mood');

  /* ---------------- 经典模式隔离 ---------------- */

  await run("window.__layout.scenario('tool')");
  await run("window.__layout.renderer.setViewMode('classic')");
  await sleep(60);
  geometry.classic.afterSwitch = await run('window.__layout.measure()');
  await shot('serene-summary-411-classic');

  await writeFile(path.join(RUN_DIR, 'geometry.json'), `${JSON.stringify(geometry, null, 2)}\n`, 'utf8');
} catch (err) {
  console.error(`FAIL  浏览器验收流程中断：${err && err.stack ? err.stack : err}`);
  bad += 1;
} finally {
  // 收尾顺序（不删任何证据）：CDP 请浏览器自己关 → 等本次 child 真退出 → 关 CDP → 关 server。
  chromeClosed = { browserClose: null, exited: null, fallbackKill: null, portGone: null };
  if (session && !session.closed) {
    try {
      await session.request('Browser.close', {}, { timeout: 5000 });
      chromeClosed.browserClose = 'ok';
    } catch (err) {
      chromeClosed.browserClose = `error: ${err && err.message ? err.message : err}`;
    }
  } else {
    chromeClosed.browserClose = 'no-session';
  }

  const exited = await waitForExit(chromeHolder, 10000);
  chromeClosed.exited = exited || 'timeout';
  if (!exited && chromeHolder.child) {
    chromeClosed.fallbackKill = await killOwnPid(chromeHolder.child.pid);
    const afterKill = await waitForExit(chromeHolder, 5000);
    chromeClosed.afterKillExit = afterKill || 'timeout';
  }

  chromeClosed.portGone = await portGone(chromeHolder.port, 3000);
  chromeClosed.childExitCode = chromeHolder.child ? chromeHolder.child.exitCode : null;
  geometry.recycle = chromeClosed;

  try { session?.close(); } catch { /* 已经断了就算了 */ }
  if (serverHandle?.server) serverHandle.server.close();

  // 收尾结果补写进本次 run 的 geometry（证据目录只增不删）。
  try {
    await writeFile(path.join(RUN_DIR, 'geometry.json'), `${JSON.stringify(geometry, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.error(`note  geometry 收尾写入失败：${err && err.message ? err.message : err}`);
  }
  console.log(`\n---- 回收 ----`);
  console.log(`runPath=${RUN_DIR}`);
  console.log(`profilePath=${PROFILE_DIR}（保留，不删）`);
  console.log(`Browser.close=${chromeClosed.browserClose} childExit=${JSON.stringify(chromeClosed.exited)} fallbackKill=${JSON.stringify(chromeClosed.fallbackKill)} portGone=${chromeClosed.portGone}`);
}

/* ------------------------------------------------------------------ */
/* 断言（数据齐了才跑；流程中断时这里会再报一遍缺失）                     */
/* ------------------------------------------------------------------ */

const at = (w, s) => geometry.widths?.[w]?.[s];

for (const width of WIDTHS) {
  t(`${width}px：沉静摘要只有一行且不撑出横向滚动`, () => {
    for (const scenario of ['thinking', 'tool', 'failed', 'finished', 'heavy']) {
      const m = at(width, scenario);
      assert.ok(m, `${scenario} 没有量到数据`);
      assert.ok(
        isOneLine(m),
        `${scenario} 不是一行：h=${m.summary && m.summary.rect.h} lh=${m.summary && m.summary.lineHeight} lineBoxes=${m.summary && m.summary.lineBoxes}`,
      );
      assert.ok(
        m.doc.scrollWidth <= m.doc.clientWidth + 1,
        `${scenario} 横向撑出：scrollWidth=${m.doc.scrollWidth} clientWidth=${m.doc.clientWidth}`,
      );
    }
  });

  t(`${width}px：沉静摘要是裸行（无胶囊背景/边框/圆角）`, () => {
    for (const scenario of ['thinking', 'tool']) {
      const m = at(width, scenario);
      assert.ok(TRANSPARENT.has(m.summary.backgroundColor), `${scenario} 不该有胶囊背景：${m.summary.backgroundColor}`);
      assert.equal(m.summary.borderTopWidth, '0px', `${scenario} 不该有边框`);
      assert.equal(m.summary.borderRadius, '0px', `${scenario} 不该有圆角胶囊`);
      assert.equal(m.summary.borderTopStyle, 'none', `${scenario} 边框样式应为 none`);
    }
  });

  t(`${width}px：仅思考与含工具用同一套沉静行样式`, () => {
    const a = at(width, 'thinking').summary;
    const b = at(width, 'tool').summary;
    for (const key of ['backgroundColor', 'borderTopWidth', 'borderRadius', 'paddingLeft', 'paddingRight', 'lineHeight', 'display']) {
      assert.equal(a[key], b[key], `${key} 不一致：${a[key]} vs ${b[key]}`);
    }
  });

  t(`${width}px：步骤 label 保留省略号、counts 完整可读`, () => {
    for (const scenario of ['thinking', 'tool']) {
      const m = at(width, scenario);
      assert.ok(m.label, `${scenario} 缺 .meta-summary-label`);
      assert.ok(m.counts, `${scenario} 缺 .meta-summary-counts`);
      assert.equal(m.label.textOverflow, 'ellipsis', `${scenario} label 应可省略`);
      assert.equal(m.label.whiteSpace, 'nowrap', `${scenario} label 不该换行`);
      assert.equal(m.counts.whiteSpace, 'nowrap', `${scenario} counts 不该换行`);
      assert.ok(
        m.counts.scrollWidth <= m.counts.clientWidth + 1,
        `${scenario} counts 被裁掉了：scrollWidth=${m.counts.scrollWidth} clientWidth=${m.counts.clientWidth}`,
      );
      assert.ok(m.counts.text.includes('次思考'), `${scenario} counts 文案异常：${m.counts.text}`);
      assert.equal(m.summaryLabels, 1, `${scenario} 只能有一份 label`);
      assert.equal(m.summaryCounts, 1, `${scenario} 只能有一份 counts`);
    }
  });
}

t('极长计数（22 项操作 / 3 项未成功）：不撑出横向滚动，DOM 文案仍完整', () => {
  for (const width of WIDTHS) {
    const m = at(width, 'heavy');
    assert.ok(m, `${width}px 没有量到 heavy`);
    assert.ok(isOneLine(m), `${width}px heavy 不是一行：h=${m.summary.rect.h} lineBoxes=${m.summary.lineBoxes}`);
    assert.ok(
      m.doc.scrollWidth <= m.doc.clientWidth + 1,
      `${width}px heavy 横向撑出：${m.doc.scrollWidth}/${m.doc.clientWidth}`,
    );
    // 物理放不下时允许 CSS 省略，但完整可读文案必须还在 DOM 里。
    assert.equal(m.counts.text, '12 次思考 · 22 项操作 · 3 项未成功 · 正在进行', `${width}px counts 文案被改：${m.counts.text}`);
    assert.equal(m.counts.textOverflow, 'ellipsis', `${width}px counts 应只靠 CSS 省略`);
    assert.ok(m.label.clientWidth > 0, `${width}px 步骤 label 不能被挤成 0 宽`);
    assert.equal(m.summaryLabels, 1, `${width}px 只能有一份 label`);
    assert.equal(m.summaryCounts, 1, `${width}px 只能有一份 counts`);
  }
});

t('summary 自身不溢出：点/间距/箭头/counts 都在 summary 内容盒内', () => {
  for (const width of WIDTHS) {
    for (const scenario of ['thinking', 'tool', 'failed', 'finished', 'heavy', 'stress']) {
      const m = at(width, scenario);
      assert.ok(m, `${width}px ${scenario} 没有量到数据`);
      // 文档不滚不代表 summary 里没被牌掉：看它自己的 scroll/client。
      assert.ok(
        m.summary.scrollWidth <= m.summary.clientWidth + 1,
        `${width}px ${scenario} summary 内部溢出：scroll=${m.summary.scrollWidth} client=${m.summary.clientWidth}`,
      );
      // 最右边的真实子节点不能越过 summary 内容盒（越过就是被箭头/边框牌掉）。
      assert.ok(
        m.counts.rectRight <= m.summary.contentRight + 0.5,
        `${width}px ${scenario} counts 越出 summary：countsRight=${m.counts.rectRight} contentRight=${m.summary.contentRight}`,
      );
      assert.ok(
        m.summary.chevron && m.summary.chevron.content && m.summary.chevron.content !== 'none',
        `${width}px ${scenario} 缺展开箭头：${JSON.stringify(m.summary.chevron)}`,
      );
    }
  }
});

t('正常长计数（12/22/3）：计数完整优先，步骤才允许省略', () => {
  for (const width of WIDTHS) {
    const m = at(width, 'heavy');
    assert.ok(m, `${width}px 没有量到 heavy`);
    assert.ok(
      m.counts.scrollWidth <= m.counts.clientWidth + 1,
      `${width}px heavy 计数被截了：${m.counts.scrollWidth}/${m.counts.clientWidth}`,
    );
    assert.ok(m.label.clientWidth > 0, `${width}px heavy 步骤 label 不该被挤没：${m.label.clientWidth}`);
  }
});

t('极长计数压力（formatter 注入，仅验 CSS 排版）：counts 才截断，DOM 文案完整', () => {
  const STRESS = '123,456 次思考 · 789,012 项操作 · 34,567 项未成功 · 正在进行';
  for (const width of WIDTHS) {
    const m = at(width, 'stress');
    assert.ok(m, `${width}px 没有量到 stress`);
    assert.equal(m.counts.text, STRESS, `${width}px 压力文案被改：${m.counts.text}`);
    assert.ok(isOneLine(m), `${width}px stress 不是一行：h=${m.summary.rect.h} lineBoxes=${m.summary.lineBoxes}`);
    assert.ok(
      m.doc.scrollWidth <= m.doc.clientWidth + 1,
      `${width}px stress 横向撑出：${m.doc.scrollWidth}/${m.doc.clientWidth}`,
    );
    const truncated = m.counts.scrollWidth > m.counts.clientWidth + 1;
    assert.equal(m.counts.textOverflow, 'ellipsis', `${width}px 压到边界时 counts 应靠 CSS 省略`);
    if (truncated) {
      // 优先级：计数完整 > 步骤可见；真到了物理极限，计数必须占大头，步骤才允许坍。
      assert.ok(
        m.counts.clientWidth >= Math.floor(m.summary.clientWidth * 0.5),
        `${width}px 极端收缩时 counts 应仍占大头：${m.counts.clientWidth}/${m.summary.clientWidth}`,
      );
    } else {
      // 在放得下的视口里，计数就是应该完整，那只允许步骤先省略，不允许它消失。
      assert.ok(m.counts.clientWidth > 0, `${width}px counts 宽度异常`);
      assert.ok(m.label.clientWidth > 0, `${width}px 计数放得下时步骤 label 不该被挤没`);
    }
    geometry.stressTruncatedAt = geometry.stressTruncatedAt || [];
    if (truncated) geometry.stressTruncatedAt.push(width);
    // 记在内存里只供控制台摘要用（geometry.json 在 finally 就已落盘）。
    // 看不见不代表丢了：文案仍在 DOM 里，展开后完整可读。
    assert.ok(m.label.text.length > 0, `${width}px 步骤文案不该被清空`);
  }
});

t('折叠时整个 .meta-body 不可见（summary 下不露最后一条工具行）', () => {
  const m = at(411, 'tool');
  assert.ok(m.body, '缺 .meta-body');
  assert.equal(m.body.display, 'none', `折叠态 meta-body 应 display:none，实际 ${m.body.display}`);
  assert.equal(m.body.height, 0, `折叠态 meta-body 不应占高度，实际 ${m.body.height}`);
  assert.equal(m.body.renderedTools, 0, `折叠态不该渲染出任何工具行，实际 ${m.body.renderedTools}`);
  assert.equal(m.body.renderedThinks, 0, `折叠态不该渲染出任何思考块，实际 ${m.body.renderedThinks}`);
});

t('收尾后只留计数：没有步骤文案，也没有「正在进行」', () => {
  const m = at(411, 'finished');
  assert.equal(m.label.text, '', `结束后不该有步骤文案：${m.label.text}`);
  assert.ok(m.label.hidden || m.label.display === 'none', '结束后步骤节点应隐藏');
  assert.equal(m.counts.text, '1 次思考 · 1 项操作', `结束后 counts 异常：${m.counts.text}`);
  assert.ok(!m.summary.text.includes('正在进行'), `结束后不该再说正在进行：${m.summary.text}`);
});

t('失败计数不丢：counts 里含「1 项未成功」', () => {
  const m = at(411, 'failed');
  assert.ok(m.counts.text.includes('1 项未成功'), `失败计数丢了：${m.counts.text}`);
  assert.ok(m.counts.text.includes('2 项操作'), `操作数不该因失败减少：${m.counts.text}`);
});

t('点击一次展开、再点一次收起（真实鼠标事件）', () => {
  const { beforeClick, afterOpen, afterClose } = geometry.clicks;
  assert.ok(beforeClick && afterOpen && afterClose, '点击数据缺失');
  assert.equal(beforeClick.body.display, 'none', '点击前应收起');
  assert.notEqual(afterOpen.body.display, 'none', '点一次应展开');
  assert.ok(afterOpen.body.renderedThinks > 0 && afterOpen.body.renderedTools > 0, '展开后应能看到思考与工具');
  assert.ok(afterOpen.body.height > 0, `展开后正文高度应大于 0：${afterOpen.body.height}`);
  assert.equal(afterClose.body.display, 'none', '再点一次应收起');
});

t('心情条独立：不并入过程行，收起过程行也不影响它', () => {
  const m = geometry.mood;
  assert.ok(m && m.mood, '没有量到心情条');
  assert.notEqual(m.mood.display, 'none', '心情条应可见');
  assert.equal(m.mood.insideMetaBody, false, '心情条不能在 .meta-body 里');
  assert.equal(m.body.display, 'none', '过程行此时仍是收起的');
});

t('切到经典：summary 恢复工具名文本，且不留沉静结构', () => {
  const m = geometry.classic.afterSwitch;
  assert.ok(m, '经典模式没有量到数据');
  assert.ok(!String(m.metaClass).includes('serene'), `经典模式不该带 serene 类：${m.metaClass}`);
  assert.equal(m.summaryLabels, 0, '经典模式不该留 .meta-summary-label');
  assert.equal(m.summaryCounts, 0, '经典模式不该留 .meta-summary-counts');
  assert.ok(m.summary.text.includes('read'), `经典 summary 应含工具名：${m.summary.text}`);
  assert.ok(!m.summary.text.includes('项操作'), `经典 summary 不该用计数文案：${m.summary.text}`);
});

/* ------------------------------------------------------------------ */

console.log('\n---- 几何摘要（全部取自本次 geometry.json 实值） ----');
for (const width of WIDTHS) {
  for (const scenario of ['thinking', 'tool', 'failed', 'finished', 'heavy', 'stress']) {
    const m = at(width, scenario);
    if (!m) continue;
    console.log(
      `${width}px ${scenario.padEnd(8)} h=${Math.round(m.summary.rect.h)} lineBoxes=${m.summary.lineBoxes}`
      + ` summaryScroll=${m.summary.scrollWidth}/${m.summary.clientWidth}`
      + ` label=${m.label ? `${m.label.clientWidth}/${m.label.scrollWidth}` : '-'}`
      + ` counts=${m.counts ? `${m.counts.clientWidth}/${m.counts.scrollWidth}` : '-'}`
      + ` doc=${m.doc.scrollWidth}/${m.doc.clientWidth}`
      + ` counts="${m.counts ? m.counts.text : ''}"`,
    );
  }
}
console.log(`runPath：${RUN_DIR}`);
console.log(`profilePath：${PROFILE_DIR}`);

if (bad > 0) {
  console.error(`\nFAILED: ${bad} 项失败`);
  for (const line of failures) console.error(`  - ${line}`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
