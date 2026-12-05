/* tests/diagnostics_panel_assets.test.mjs — 本页资源 vs 服务器资源（任务 A 新增行为）
 *
 * 断言的是「诊断文本能不能证明本页跑的是哪个版本」：
 *   1. 本页 JS 只能来自装配层注入的 loadedJsUrl（不能拿诊断模块路径或服务器清单冒充）；
 *   2. 本页 CSS 只能来自当前 document 已加载的样式表 href（未加载的 <link> 不算数）；
 *   3. 任一侧缺项 → 未知，绝不用服务器值补本页；
 *   4. JS 相同但 CSS 不同 → 不同；
 *   5. 只显示文件名，查询串 / fragment / 凭据都不出现；
 *   6. 样式表变化在下一次打开面板时反映（不新增监听或轮询）。
 *
 * 不读 cssRules、不读几何：夹具里的样式表只是 { href } 对象。
 */

import assert from 'node:assert/strict';
import { formatDiagnostics } from '../web/diagnostics.js';
import { createDiagnosticsPanel } from '../web/diagnostics-panel.js';

let passed = 0;
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`PASS  ${name}`);
    return;
  }
  console.error(`FAIL  ${name}`);
  if (detail !== undefined) console.error('      ' + detail);
  process.exitCode = 1;
}

/* ------------------------------ 夹具 ------------------------------ */

function makeDoc(styleSheets = []) {
  const nodes = new Map();
  return {
    styleSheets,
    addEventListener() {},
    getElementById(id) {
      let el = nodes.get(id);
      if (!el) {
        el = {
          id,
          hidden: true,
          textContent: '',
          setAttribute() {},
          removeAttribute() {},
          addEventListener() {},
        };
        nodes.set(id, el);
      }
      return el;
    },
  };
}

const context = () => ({ sessionId: null, agentId: null, wsReady: false, resumes: 0, nativeBridge: null });
const diagnostics = { snapshot: () => ({ events: [], failures: [] }) };

async function renderPanel({ loadedJsUrl, styleSheets = [], published = null, fetchFn } = {}) {
  const doc = makeDoc(styleSheets);
  const panel = createDiagnosticsPanel({
    document: doc,
    diagnostics,
    getContext: context,
    loadedJsUrl,
    fetchFn: fetchFn ?? (async () => ({ ok: true, json: async () => published })),
  });
  await panel.open();
  return doc.getElementById('diagnosticsBody').textContent;
}

const pageLine = (text) => (text.split('\n').find((l) => l.startsWith('本页资源')) || '').trim();
const publishedLine = (text) => (text.split('\n').find((l) => l.startsWith('服务器资源')) || '').trim();
const verdict = (text) => {
  const line = (text.split('\n').find((l) => l.startsWith('版本一致性')) || '').trim();
  return line.split('：')[1] || '';
};

/* -------------------- 1. 本页 JS 来自装配层注入 -------------------- */

const injected = await renderPanel({
  loadedJsUrl: 'http://127.0.0.1:24000/dist/app.abc12345.js?cache=1#frag',
  styleSheets: [{ href: 'http://127.0.0.1:24000/dist/app.abc12345.css?v=2' }],
  published: { js: 'app.abc12345.js', css: 'app.abc12345.css' },
});
check('本页 JS 取注入的入口文件', pageLine(injected).includes('app.abc12345.js'), pageLine(injected));
check('本页 CSS 取已加载样式表', pageLine(injected).includes('css=app.abc12345.css'), pageLine(injected));
check('两边同样时判一致', verdict(injected) === '一致', verdict(injected));

const noInjection = await renderPanel({
  styleSheets: [{ href: '/dist/app.abc12345.css' }],
  published: { js: 'app.abc12345.js', css: 'app.abc12345.css' },
});
check('没注入入口时本页 JS 是未知，不用服务器值冒充',
  pageLine(noInjection).includes('js=未知') && !pageLine(noInjection).includes('app.abc12345.js'),
  pageLine(noInjection));
check('本页缺 JS 时一致性为未知', verdict(noInjection) === '未知', verdict(noInjection));

/* ------------------------ 2. 仅 CSS 不同 ------------------------ */

const cssOnly = await renderPanel({
  loadedJsUrl: '/dist/app.aaa11111.js',
  styleSheets: [{ href: '/dist/app.aaa11111.css' }],
  published: { js: 'app.aaa11111.js', css: 'app.bbb22222.css' },
});
check('JS 相同但 CSS 不同必须判不同', verdict(cssOnly) === '不同', verdict(cssOnly));
check('不同时两组值都显示出来',
  publishedLine(cssOnly).includes('app.bbb22222.css') && pageLine(cssOnly).includes('app.aaa11111.css'),
  `${pageLine(cssOnly)} | ${publishedLine(cssOnly)}`);

/* ------------------- 3. 服务器不可用仍保本页信息 ------------------- */
const offline = await renderPanel({
  loadedJsUrl: '/dist/app.aaa11111.js',
  styleSheets: [{ href: '/dist/app.aaa11111.css' }],
  fetchFn: async () => { throw new Error('offline'); },
});
check('服务器不可用时服务器侧写未知', publishedLine(offline).includes('js=未知') && publishedLine(offline).includes('css=未知'), publishedLine(offline));
check('服务器不可用不影响本页信息', pageLine(offline).includes('app.aaa11111.js') && pageLine(offline).includes('app.aaa11111.css'), pageLine(offline));
check('服务器不可用时一致性为未知', verdict(offline) === '未知', verdict(offline));

/* -------------------- 4. 没有已加载样式表 -------------------- */

const noSheet = await renderPanel({
  loadedJsUrl: '/dist/app.aaa11111.js',
  styleSheets: [],
  published: { js: 'app.aaa11111.js', css: 'app.aaa11111.css' },
});
check('没有已加载 CSS 时本页 CSS 未知，不拿服务器值补',
  pageLine(noSheet).includes('css=未知') && !pageLine(noSheet).includes('app.aaa11111.css'),
  pageLine(noSheet));
check('本页缺 CSS 时一致性为未知', verdict(noSheet) === '未知', verdict(noSheet));

/* --------------------------- 5. URL 脱敏 --------------------------- */

const SECRET = 'https://user:pass@example.test/dist/app.ccc33333.js?token=abc#frag';
const sensitive = await renderPanel({
  loadedJsUrl: SECRET,
  styleSheets: [{ href: 'https://user:pass@example.test/dist/app.ddd44444.css?token=abc#frag' }],
  published: { js: 'app.ccc33333.js', css: 'app.ddd44444.css' },
});
check('本页 JS 只显示文件名', pageLine(sensitive).includes('app.ccc33333.js'), pageLine(sensitive));
check('本页 CSS 只显示文件名', pageLine(sensitive).includes('app.ddd44444.css'), pageLine(sensitive));
check('诊断文本不含凭据、查询串与路径',
  !sensitive.includes('user:pass') && !sensitive.includes('token=abc') && !sensitive.includes('example.test') && !sensitive.includes('https://'),
  sensitive);

/* ---------------- 6. 样式表变化在下一次收集里反映 ---------------- */

const sheets = [{ href: '/dist/app.eee55555.css' }];
const docForRefresh = makeDoc(sheets);
const panelForRefresh = createDiagnosticsPanel({
  document: docForRefresh,
  diagnostics,
  getContext: context,
  loadedJsUrl: '/dist/app.eee55555.js',
  fetchFn: async () => ({ ok: true, json: async () => ({ js: 'app.eee55555.js', css: 'app.eee55555.css' }) }),
});
await panelForRefresh.open();
const firstOpen = docForRefresh.getElementById('diagnosticsBody').textContent;
sheets[0].href = '/dist/app.fff66666.css';
await panelForRefresh.open();
const secondOpen = docForRefresh.getElementById('diagnosticsBody').textContent;
check('第一次打开显示当时的样式表', pageLine(firstOpen).includes('app.eee55555.css'), pageLine(firstOpen));
check('样式表变化后下一次打开显示新文件名', pageLine(secondOpen).includes('app.fff66666.css'), pageLine(secondOpen));
check('样式表变化后一致性随之变为不同', verdict(secondOpen) === '不同', verdict(secondOpen));

/* ------------------ 8. 服务器清单里给的是完整 URL ------------------ */

const serverFullUrl = await renderPanel({
  loadedJsUrl: '/dist/app.aaa11111.js',
  styleSheets: [{ href: '/dist/app.aaa11111.css' }],
  published: {
    js: 'https://review-user:FAKE_REVIEW_SECRET@example.test/dist/app.aaa11111.js?token=FAKE_TOKEN#frag',
    css: 'https://review-user:FAKE_REVIEW_SECRET@example.test/dist/app.aaa11111.css?token=FAKE_TOKEN',
  },
});
check('服务器完整 URL 只显示文件名',
  publishedLine(serverFullUrl).includes('js=app.aaa11111.js') && publishedLine(serverFullUrl).includes('css=app.aaa11111.css'),
  publishedLine(serverFullUrl));
check('服务器完整 URL 归一后仍能正确比较', verdict(serverFullUrl) === '一致', verdict(serverFullUrl));
check('服务器完整 URL 不泄露凭据与查询串',
  !serverFullUrl.includes('FAKE_REVIEW_SECRET') && !serverFullUrl.includes('FAKE_TOKEN') && !serverFullUrl.includes('example.test'),
  serverFullUrl.split('\n').filter((l) => /资源|一致性/.test(l)).join(' | '));

const serverBadUrl = await renderPanel({
  loadedJsUrl: '/dist/app.aaa11111.js',
  styleSheets: [{ href: '/dist/app.aaa11111.css' }],
  published: { js: 'http://test-user:FAKE_REVIEW_SECRET@[', css: 'http://test-user:FAKE_REVIEW_SECRET@[' },
});
check('服务器 URL 无法解析时写未知',
  publishedLine(serverBadUrl).includes('js=未知') && publishedLine(serverBadUrl).includes('css=未知'),
  publishedLine(serverBadUrl));
check('无法解析的服务器 URL 不回显原文',
  !serverBadUrl.includes('FAKE_REVIEW_SECRET') && !serverBadUrl.includes('test-user'),
  serverBadUrl.split('\n').filter((l) => /资源|一致性/.test(l)).join(' | '));
check('服务器 URL 无法解析时一致性为未知', verdict(serverBadUrl) === '未知', verdict(serverBadUrl));

const pageBadUrl = await renderPanel({
  loadedJsUrl: 'http://test-user:FAKE_REVIEW_SECRET@[',
  styleSheets: [{ href: '/dist/app.aaa11111.css' }],
  published: { js: 'app.aaa11111.js', css: 'app.aaa11111.css' },
});
check('本页 URL 无法解析时写未知且不回显',
  pageLine(pageBadUrl).includes('js=未知') && !pageBadUrl.includes('FAKE_REVIEW_SECRET'),
  pageLine(pageBadUrl));

/* --------------------- 7. formatDiagnostics 规格 --------------------- */

const onlyJsKnown = formatDiagnostics({
  at: Date.now(),
  assets: { js: 'app.aaa11111.js', css: null },
  publishedAssets: { js: 'app.aaa11111.js', css: 'app.aaa11111.css' },
});
check('只有 JS 一致不足以判一致', onlyJsKnown.includes('版本一致性：未知'), onlyJsKnown.split('\n').slice(0, 8).join(' | '));

const bothDifferent = formatDiagnostics({
  at: Date.now(),
  assets: { js: 'app.11111111.js', css: 'app.11111111.css' },
  publishedAssets: { js: 'app.22222222.js', css: 'app.22222222.css' },
});
check('JS 与 CSS 都不同时判不同', bothDifferent.includes('版本一致性：不同'));

const devEntry = formatDiagnostics({
  at: Date.now(),
  assets: { js: 'app.js', css: 'style.css' },
  publishedAssets: { js: 'app.js', css: 'style.css' },
});
check('源码入口（app.js / style.css）同样可识别并判一致',
  devEntry.includes('app.js') && devEntry.includes('style.css') && devEntry.includes('版本一致性：一致'),
  devEntry.split('\n').slice(0, 8).join(' | '));

const missingPublished = formatDiagnostics({
  at: Date.now(),
  assets: { js: 'app.11111111.js', css: 'app.11111111.css' },
});
check('没有服务器信息时判未知，不假定一致',
  missingPublished.includes('版本一致性：未知') && missingPublished.includes('服务器资源：js=未知 / css=未知'),
  missingPublished.split('\n').slice(0, 8).join(' | '));

check('诊断文本仍带免责说明', injected.includes('不含消息正文与凭据'));

console.log(`\n${process.exitCode ? '有失败' : 'ALL PASS'}（${passed} 项通过）`);
