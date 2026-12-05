/* tests/bug_nav_setup.test.mjs
 *
 * Bug #2（诊断面板返回链 / Escape 层级 + 全浮层 aria-hidden/hidden 焦点安全）
 * 与 Bug #5（纯浏览器拦截 hana-setup:// 并提示，Android 壳保持手势跳转）回归测试。
 */

import assert from 'node:assert/strict';
import { createSettingsView } from '../web/settings-view.js';
import { createSessionPanel } from '../web/session-panel.js';
import { blurFocusWithin, containsNode, hideOverlaySafely } from '../web/dom-focus.js';
import { canTriggerShellSetup, createShellSetup, isAndroidWebViewUserAgent, SHELL_ONLY_SETUP_HINT, SHELL_SETUP_URL } from '../web/shell-setup.js';
import { createHarness } from './support/app_harness.mjs';

const BRIDGE_HELLO = '{"v":1,"bridge":"hana-native","max":2048}';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

/* ------------------------------------------------------------------ */
/* 通用假 DOM 与计时器控制                                              */
/* ------------------------------------------------------------------ */

function makeFakePort() {
  return {
    sent: [],
    onmessage: null,
    postMessage(data) { this.sent.push(data); },
    start() {},
    close() {},
  };
}

function trackTimers() {
  const original = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  const timeouts = new Map();
  const intervals = new Set();

  globalThis.setTimeout = (fn, ms, ...args) => {
    let handle;
    handle = original.setTimeout(() => {
      timeouts.delete(handle);
      fn(...args);
    }, ms);
    timeouts.set(handle, { fn, ms, args });
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    timeouts.delete(handle);
    return original.clearTimeout(handle);
  };
  globalThis.setInterval = (fn, ms, ...args) => {
    const handle = original.setInterval(fn, ms, ...args);
    intervals.add(handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    intervals.delete(handle);
    return original.clearInterval(handle);
  };

  return {
    flushTimeouts(minMs = 0) {
      for (const [handle, item] of [...timeouts.entries()]) {
        if ((Number(item.ms) || 0) >= minMs) {
          timeouts.delete(handle);
          original.clearTimeout(handle);
          item.fn(...item.args);
        }
      }
    },
    clearAll() {
      for (const handle of timeouts.keys()) original.clearTimeout(handle);
      for (const handle of intervals) original.clearInterval(handle);
      timeouts.clear();
      intervals.clear();
    },
    restore() {
      globalThis.setTimeout = original.setTimeout;
      globalThis.clearTimeout = original.clearTimeout;
      globalThis.setInterval = original.setInterval;
      globalThis.clearInterval = original.clearInterval;
    },
  };
}

function withUserAgent(ua, fn) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, 'navigator');
  const base = desc && 'value' in desc ? desc.value : globalThis.navigator;
  const fakeNav = Object.create(base || null);
  Object.defineProperty(fakeNav, 'userAgent', { value: ua, configurable: true, enumerable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: fakeNav,
    configurable: true,
    writable: true,
  });
  const restore = () => {
    if (hadOwn && desc) Object.defineProperty(globalThis, 'navigator', desc);
    else if (!hadOwn) delete globalThis.navigator;
    else Object.defineProperty(globalThis, 'navigator', { value: base, configurable: true, writable: true });
  };
  return Promise.resolve().then(fn).finally(restore);
}

let appImportSeq = 0;

async function withApp({ authenticated = true, userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0', debug = true, caseName = 'case' } = {}, body) {
  const timers = trackTimers();
  let hana = null;
  const h = createHarness({ debug });

  // app_harness 的 doc.dispatchEvent 不透传 key；这里记录 keydown 监听以便测试真实的 Escape 链路。
  const keydownListeners = [];
  const origAdd = h.doc.addEventListener.bind(h.doc);
  const origRemove = h.doc.removeEventListener.bind(h.doc);
  h.doc.addEventListener = (type, fn, opts) => {
    if (type === 'keydown') keydownListeners.push(fn);
    return origAdd(type, fn, opts);
  };
  h.doc.removeEventListener = (type, fn) => {
    if (type === 'keydown') {
      const idx = keydownListeners.indexOf(fn);
      if (idx >= 0) keydownListeners.splice(idx, 1);
    }
    return origRemove(type, fn);
  };
  const dispatchEscape = () => {
    for (const fn of [...keydownListeners]) {
      fn({ type: 'keydown', key: 'Escape', target: h.doc, preventDefault() {} });
    }
  };

  h.getEl('homeScroll').appendChild(h.getEl('sessionList'));

  let createdCount = 0;
  h.setFetch(async (url, init = {}) => {
    const path = String(url).split('?')[0];
    if (path === '/api/web-auth/session') {
      return authenticated
        ? h.jsonRes({ authenticated: true, principal: { id: 'user-1' } })
        : h.jsonRes({ authenticated: false, principal: null });
    }
    if (path === '/api/mobile/bootstrap') {
      return h.jsonRes({
        agents: [{ id: 'agent-1', name: 'Hana', isPrimary: true }],
        userName: 'qa',
        homeFolder: 'C:/work/workspace',
      });
    }
    if (path === '/api/sessions' && init.method === 'POST') {
      createdCount += 1;
      return h.jsonRes({ session: { path: `p-new-${createdCount}`, sessionId: `s-new-${createdCount}`, namespace: 'home', agentId: 'agent-1' } });
    }
    if (path === '/api/sessions') return h.jsonRes([]);
    if (path === '/api/session-thinking-level') return h.jsonRes({ thinkingLevel: 'medium' });
    if (path === '/api/models') {
      return h.jsonRes({
        models: [{ id: 'm1', name: 'Model 1', provider: 'p1', thinkingLevels: ['off', 'medium', 'high'] }],
        currentModelId: 'm1',
        currentProvider: 'p1',
        thinkingLevel: 'medium',
      });
    }
    if (path === '/api/preferences/chat-ui') return h.jsonRes({ chatUi: { viewMode: 'serene' } });
    if (path === '/api/sessions/messages') return h.jsonRes({ entries: [], hasMore: false, sessionFiles: [] });
    if (path.startsWith('/api/casual/')) {
      if (path.endsWith('/summary')) return h.jsonRes({ preview: null, unread: 0 });
      if (path.endsWith('/entries')) return h.jsonRes({ entries: [], hasMore: false, typing: false });
      return h.jsonRes({ ok: true });
    }
    return h.jsonRes({});
  });

  return await withUserAgent(userAgent, async () => {
    try {
      delete h.window.__hana;
      const moduleUrl = new URL('../web/app.js', import.meta.url);
      moduleUrl.searchParams.set('bug-nav-case', `${++appImportSeq}-${caseName}`);
      await import(moduleUrl.href);
      await h.waitFor(() => Boolean(h.window.__hana), `${caseName}: window.__hana`);
      hana = h.window.__hana;
      if (authenticated) {
        await h.waitFor(() => Boolean(hana.S.currentAgent) && h.getEl('view-list').hidden === false, `${caseName}: authenticated boot`);
      } else {
        await h.waitFor(() => h.getEl('view-login').hidden === false, `${caseName}: login view`);
      }
      return await body({ h, hana, timers, dispatchEscape });
    } finally {
      try {
        hana?.resetAfterLogout?.();
      } catch {
        // 清理失败不掩盖主断言
      }
      for (const ws of h.MockWebSocket.instances) {
        try { ws.close(); } catch { /* ignore */ }
      }
      timers.clearAll();
      timers.restore();
      delete h.window.__hana;
    }
  });
}

function makeUnitDoc() {
  const nodes = new Map();
  const docListeners = new Map();
  function makeNode(tag = 'div', id = '') {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      id,
      parentNode: null,
      children,
      hidden: false,
      disabled: false,
      textContent: '',
      style: { setProperty() {}, getPropertyValue() { return ''; } },
      classList: {
        add: (...args) => args.forEach((c) => classes.add(c)),
        remove: (...args) => args.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      get className() { return Array.from(classes).join(' '); },
      set className(val) {
        classes.clear();
        if (val) String(val).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
      },
      appendChild(child) {
        child.parentNode = node;
        children.push(child);
        return child;
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        if (!listeners.has(type)) return;
        listeners.set(type, listeners.get(type).filter((f) => f !== fn));
      },
      dispatchEvent(evt) {
        const type = typeof evt === 'string' ? evt : evt.type;
        for (const fn of [...(listeners.get(type) || [])]) {
          fn.call(node, typeof evt === 'string' ? { type, target: node } : { target: node, ...evt });
        }
      },
      click() { node.dispatchEvent('click'); },
      querySelector(sel) {
        const wantCls = sel.startsWith('.') ? sel.slice(1) : null;
        const queue = [...children];
        while (queue.length) {
          const cur = queue.shift();
          if (wantCls && cur.classList.contains(wantCls)) return cur;
          queue.push(...(cur.children || []));
        }
        return null;
      },
    };
    return node;
  }
  const getEl = (id) => {
    if (!id) return null;
    if (!nodes.has(id)) nodes.set(id, makeNode('div', id));
    return nodes.get(id);
  };
  return {
    activeElement: null,
    body: makeNode('body', 'body'),
    documentElement: makeNode('html', 'html'),
    getElementById: getEl,
    createElement: (tag) => makeNode(tag, ''),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!docListeners.has(type)) return;
      docListeners.set(type, docListeners.get(type).filter((f) => f !== fn));
    },
    dispatchEvent(evt) {
      const type = typeof evt === 'string' ? evt : evt.type;
      for (const fn of [...(docListeners.get(type) || [])]) fn(evt);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 0. 单元测试：dom-focus 与 shell-setup 纯模块边界                      */
/* ------------------------------------------------------------------ */

await t('dom-focus: containsNode / blurFocusWithin / hideOverlaySafely 支持无 .contains 的假 DOM 且只 blur 一次', async () => {
  const doc = makeUnitDoc();
  const rootA = doc.createElement('div');
  const rootB = doc.createElement('div');
  const child = doc.createElement('button');
  rootA.appendChild(child);
  rootB.appendChild(rootA);

  assert.equal(containsNode(rootB, child), true);
  assert.equal(containsNode(rootA, rootB), false);

  let blurs = 0;
  child.blur = () => { blurs += 1; };
  doc.activeElement = child;
  assert.equal(blurFocusWithin(doc, rootA, rootB), true);
  assert.equal(blurs, 1, '传入多个包含同一节点的容器时也只触发一次 blur');

  const panel = doc.createElement('div');
  const closeBtn = doc.createElement('button');
  panel.appendChild(closeBtn);
  panel.hidden = false;
  const order = [];
  closeBtn.blur = () => order.push('blur');
  doc.activeElement = closeBtn;
  assert.equal(hideOverlaySafely(doc, panel), true);
  assert.equal(panel.hidden, true);
  assert.deepEqual(order, ['blur']);
  assert.equal(hideOverlaySafely(doc, panel), false);
});

await t('shell-setup: 同步区分 Hana 壳、Android WebView 首屏与独立浏览器', async () => {
  const chromeUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0';
  const wvUa = 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36';
  assert.equal(isAndroidWebViewUserAgent(chromeUa), false);
  assert.equal(isAndroidWebViewUserAgent(wvUa), true);

  assert.equal(canTriggerShellSetup({ bridge: { available: true, status: () => 'ready' }, userAgent: chromeUa }), true);
  assert.equal(canTriggerShellSetup({ bridge: { available: false, status: () => 'waiting' }, userAgent: chromeUa }), false);
  assert.equal(canTriggerShellSetup({ bridge: { available: false, status: () => 'waiting' }, userAgent: wvUa }), true);
  assert.equal(canTriggerShellSetup({ bridge: { available: false, status: () => 'unavailable' }, userAgent: wvUa }), false);

  let navigated = '';
  const notices = [];
  const browserSetup = createShellSetup({
    getBridge: () => ({ available: false, status: () => 'unavailable' }),
    navigate: (url) => { navigated = url; },
    getUserAgent: () => chromeUa,
    flash: (text, opts) => notices.push({ text, opts }),
  });
  assert.equal(browserSetup.open(), false);
  assert.equal(navigated, '');
  assert.deepEqual(notices, [{ text: SHELL_ONLY_SETUP_HINT, opts: { level: 'info' } }]);

  const shellSetup = createShellSetup({
    getBridge: () => ({ available: true, status: () => 'ready' }),
    navigate: (url) => { navigated = url; },
    getUserAgent: () => chromeUa,
    flash: (text, opts) => notices.push({ text, opts }),
  });
  assert.equal(shellSetup.open(), true);
  assert.equal(navigated, SHELL_SETUP_URL);
});

/* ------------------------------------------------------------------ */
/* 1. 单元测试：settings-view 与 session-panel 必须在 aria-hidden 前退焦点 */
/* ------------------------------------------------------------------ */

await t('settings-view: 关闭按钮 / 遮罩 / Escape / close() 都在 aria-hidden="true" 之前先 blur 抽屉内焦点', async () => {
  const doc = makeUnitDoc();
  const container = doc.createElement('div');
  let allowEscape = true;
  const view = createSettingsView({
    container,
    document: doc,
    canCloseOnEscape: () => allowEscape,
  });
  view.render({
    status: 'loaded',
    models: [{ id: 'm1', name: 'M1', provider: 'p1' }],
    currentModelId: 'm1',
    currentProvider: 'p1',
    thinkingLevel: 'off',
    thinkingLevels: ['off'],
    fontSize: '15px',
  });

  const drawer = container.querySelector('.settings-drawer');
  const mask = container.querySelector('.settings-mask');
  const closeBtn = container.querySelector('.settings-close-btn');
  const diagRow = container.querySelector('.settings-section-diagnostics').querySelector('.settings-link-row');
  assert.ok(drawer && mask && closeBtn && diagRow);

  const trace = [];
  const origSetAttr = drawer.setAttribute.bind(drawer);
  drawer.setAttribute = (k, v) => {
    if (k === 'aria-hidden' || k === 'inert') trace.push(`${k}:${v}`);
    return origSetAttr(k, v);
  };
  for (const btn of [closeBtn, diagRow]) {
    btn.blur = () => {
      trace.push(`blur:${btn === closeBtn ? 'close' : 'diagRow'}`);
      if (doc.activeElement === btn) doc.activeElement = doc.body;
    };
  }

  // (a) 点关闭按钮
  trace.length = 0;
  view.open();
  doc.activeElement = closeBtn;
  closeBtn.click();
  assert.deepEqual(trace.slice(0, 3), ['aria-hidden:false', 'blur:close', 'aria-hidden:true']);
  assert.equal(trace[3], 'inert:');

  // (b) 点遮罩
  trace.length = 0;
  view.open();
  doc.activeElement = diagRow;
  mask.click();
  assert.deepEqual(trace.slice(0, 3), ['aria-hidden:false', 'blur:diagRow', 'aria-hidden:true']);

  // (c) canCloseOnEscape() = false 时 Escape 不关设置；恢复 true 后先 blur 再关
  trace.length = 0;
  view.open();
  doc.activeElement = diagRow;
  allowEscape = false;
  doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(view.isOpen(), true, '上层有遮挡时 Escape 不得关闭设置');
  allowEscape = true;
  doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(view.isOpen(), false);
  assert.deepEqual(trace.slice(0, 3), ['aria-hidden:false', 'blur:diagRow', 'aria-hidden:true']);
});

await t('session-panel: 点关闭按钮 / 遮罩 / closeDrawer()（含新建对话后收抽屉）都在 aria-hidden="true" 前先 blur', async () => {
  const doc = makeUnitDoc();
  doc.getElementById('drawerMask').hidden = true;
  const panelEl = doc.getElementById('drawerPanel');
  const closeBtn = doc.createElement('button');
  closeBtn.id = 'btnCloseDrawer';
  const newChatBtn = doc.createElement('button');
  newChatBtn.id = 'btnNewChat';
  panelEl.appendChild(closeBtn);
  panelEl.appendChild(newChatBtn);
  doc.getElementById('btnNew').appendChild(doc.createElement('span'));
  doc.getElementById('btnNamespaceHome');
  doc.getElementById('btnNamespaceCode');

  const trace = [];
  const origSetAttr = panelEl.setAttribute.bind(panelEl);
  panelEl.setAttribute = (k, v) => {
    if (k === 'aria-hidden') trace.push(`aria-hidden:${v}`);
    return origSetAttr(k, v);
  };
  closeBtn.blur = () => {
    trace.push('blur:closeDrawer');
    if (doc.activeElement === closeBtn) doc.activeElement = doc.body;
  };
  newChatBtn.blur = () => {
    trace.push('blur:newChat');
    if (doc.activeElement === newChatBtn) doc.activeElement = doc.body;
  };

  const panel = createSessionPanel({
    document: doc,
    getElement: doc.getElementById,
    api: async () => ({ sessions: [] }),
    sessionListView: { render() {}, row: () => doc.createElement('div'), showLoading() {}, showError() {} },
    sessionActionsView: { setList() {} },
  });

  // (a) 点关闭按钮
  panel.openDrawer();
  doc.activeElement = closeBtn;
  doc.getElementById('btnCloseDrawer').dispatchEvent('click');
  // btnCloseDrawer 在 doc 里是通过 getElementById('btnCloseDrawer') 取出来的，若作为子节点挂入 panelEl：
  // 上面 appendChild 的是 closeBtn 而不是 getElementById('btnCloseDrawer')，测两处：
  trace.length = 0;
  panelEl.appendChild(doc.getElementById('btnCloseDrawer'));
  doc.getElementById('btnCloseDrawer').blur = () => {
    trace.push('blur:btnCloseDrawer');
    doc.activeElement = doc.body;
  };
  panel.openDrawer();
  doc.activeElement = doc.getElementById('btnCloseDrawer');
  doc.getElementById('btnCloseDrawer').click();
  assert.deepEqual(trace, ['aria-hidden:false', 'blur:btnCloseDrawer', 'aria-hidden:true']);

  // (b) 新建对话按钮拿焦点后 closeDrawer()
  trace.length = 0;
  panel.openDrawer();
  doc.activeElement = newChatBtn;
  panel.closeDrawer();
  assert.deepEqual(trace, ['aria-hidden:false', 'blur:newChat', 'aria-hidden:true']);
});

/* ------------------------------------------------------------------ */
/* 2. 集成测试：Bug #2（诊断面板 Back / Escape 顺序与全路径焦点清理）      */
/* ------------------------------------------------------------------ */

await t('Bug #2: 设置 -> 诊断信息打开时，HanaMobile.back() 先关诊断保留设置，再关设置，再关侧边抽屉', async () => {
  await withApp({ authenticated: true, caseName: 'diag-back' }, async ({ h }) => {
    const hook = globalThis.HanaMobile;
    const nodeByClass = (cls) =>
      h.allNodes.find((n) => n && typeof n.className === 'string' && n.className.split(/\s+/).includes(cls)) || null;

    h.getEl('btnOpenDrawer').dispatchEvent('click');
    h.getEl('btnSettings').dispatchEvent('click');

    const settingsDrawer = nodeByClass('settings-drawer');
    const diagSection = settingsDrawer.querySelector('.settings-section-diagnostics');
    const diagRow = diagSection.querySelector('.settings-link-row');
    assert.ok(settingsDrawer && diagRow);

    let diagRowBlurred = 0;
    diagRow.blur = () => {
      diagRowBlurred += 1;
      if (h.doc.activeElement === diagRow) h.doc.activeElement = h.body;
    };
    h.doc.activeElement = diagRow;

    diagRow.click();
    const diagPanel = h.getEl('diagnostics');
    assert.equal(diagPanel.hidden, false, '点击诊断信息应打开 #diagnostics');
    assert.ok(diagRowBlurred >= 1, '打开 #diagnostics 时应先把设置行按钮上的焦点退掉');
    assert.equal(settingsDrawer.classList.contains('open'), true);
    assert.equal(settingsDrawer.getAttribute('aria-hidden'), 'false');

    // Back #1：只关 #diagnostics
    assert.equal(hook.back(), true, '第 1 下 back 消费诊断面板');
    assert.equal(diagPanel.hidden, true, '#diagnostics 应已隐藏');
    assert.equal(settingsDrawer.classList.contains('open'), true, '第 1 下 back 不得提前关闭底层设置');
    assert.equal(settingsDrawer.getAttribute('aria-hidden'), 'false');

    // Back #2：关设置抽屉（先 blur 内部焦点再设 aria-hidden）
    const settingsCloseBtn = settingsDrawer.querySelector('.settings-close-btn');
    const settingsTrace = [];
    const origSettingsSetAttr = settingsDrawer.setAttribute.bind(settingsDrawer);
    settingsDrawer.setAttribute = (k, v) => {
      if (k === 'aria-hidden') settingsTrace.push(`aria-hidden:${v}`);
      return origSettingsSetAttr(k, v);
    };
    settingsCloseBtn.blur = () => {
      settingsTrace.push('blur:settingsClose');
      h.doc.activeElement = h.body;
    };
    h.doc.activeElement = settingsCloseBtn;

    assert.equal(hook.back(), true, '第 2 下 back 关设置');
    assert.equal(settingsDrawer.classList.contains('open'), false);
    assert.deepEqual(settingsTrace, ['blur:settingsClose', 'aria-hidden:true']);

    // Back #3：关侧边抽屉
    assert.equal(hook.back(), true, '第 3 下 back 关侧边抽屉');
    assert.equal(h.getEl('drawerPanel').classList.contains('open'), false);

    // Back #4：交给原生
    assert.equal(hook.back(), false);
  });
});

await t('Bug #2: Escape 顺序、btnDiagnosticsClose / btnDebugClose / + 新建 Chat 对话 / resetAfterLogout 焦点与清理', async () => {
  await withApp({ authenticated: true, debug: true, caseName: 'diag-escape-newchat' }, async ({ h, hana, dispatchEscape }) => {
    const nodeByClass = (cls) =>
      h.allNodes.find((n) => n && typeof n.className === 'string' && n.className.split(/\s+/).includes(cls)) || null;

    // 1. Escape 先关 #diagnostics，再关设置
    h.getEl('btnSettings').dispatchEvent('click');
    const settingsDrawer = nodeByClass('settings-drawer');
    const getLiveDiagRow = () => settingsDrawer.querySelector('.settings-section-diagnostics').querySelector('.settings-link-row');
    getLiveDiagRow().click();
    assert.equal(h.getEl('diagnostics').hidden, false);
    assert.equal(settingsDrawer.classList.contains('open'), true);

    dispatchEscape();
    assert.equal(h.getEl('diagnostics').hidden, true, '第 1 下 Escape 应先关 #diagnostics');
    assert.equal(settingsDrawer.classList.contains('open'), true, '第 1 下 Escape 不得关掉底层设置');

    dispatchEscape();
    assert.equal(settingsDrawer.classList.contains('open'), false, '第 2 下 Escape 才关设置');

    // 2. 点 #btnDiagnosticsClose 在 hidden = true 前先 blur
    h.getEl('btnSettings').dispatchEvent('click');
    getLiveDiagRow().click();
    const diagPanel = h.getEl('diagnostics');
    const diagCloseBtn = h.getEl('btnDiagnosticsClose');
    diagPanel.appendChild(diagCloseBtn);
    let diagCloseBlurred = false;
    diagCloseBtn.blur = () => {
      assert.equal(diagPanel.hidden, false, 'blur 必须在 #diagnostics.hidden = true 之前执行');
      diagCloseBlurred = true;
      h.doc.activeElement = h.body;
    };
    h.doc.activeElement = diagCloseBtn;
    diagCloseBtn.dispatchEvent('click');
    assert.equal(diagPanel.hidden, true);
    assert.equal(diagCloseBlurred, true);
    globalThis.HanaMobile.back(); // 关掉设置

    // 3. 点 #btnDebugClose 在 hidden = true 前先 blur
    const debugPanel = h.getEl('debug');
    const debugCloseBtn = h.getEl('btnDebugClose');
    debugPanel.appendChild(debugCloseBtn);
    debugPanel.hidden = false;
    let debugCloseBlurred = false;
    debugCloseBtn.blur = () => {
      assert.equal(debugPanel.hidden, false, 'blur 必须在 #debug.hidden = true 之前执行');
      debugCloseBlurred = true;
      h.doc.activeElement = h.body;
    };
    h.doc.activeElement = debugCloseBtn;
    debugCloseBtn.dispatchEvent('click');
    assert.equal(debugPanel.hidden, true);
    assert.equal(debugCloseBlurred, true);

    // 4. 点 + 新建 Chat 对话（#btnNewChat）在 drawerPanel aria-hidden="true" 前先 blur
    const drawerPanel = h.getEl('drawerPanel');
    const btnNewChat = h.getEl('btnNewChat');
    drawerPanel.appendChild(btnNewChat);
    h.getEl('btnOpenDrawer').dispatchEvent('click');
    const newChatTrace = [];
    const origDrawerSetAttr = drawerPanel.setAttribute.bind(drawerPanel);
    drawerPanel.setAttribute = (k, v) => {
      if (k === 'aria-hidden') newChatTrace.push(`aria-hidden:${v}`);
      return origDrawerSetAttr(k, v);
    };
    btnNewChat.blur = () => {
      newChatTrace.push('blur:btnNewChat');
      h.doc.activeElement = h.body;
    };
    h.doc.activeElement = btnNewChat;
    btnNewChat.dispatchEvent('click');
    await h.waitFor(() => drawerPanel.getAttribute('aria-hidden') === 'true', '新建对话后抽屉收起');
    assert.equal(newChatTrace[0], 'blur:btnNewChat', '首次设 aria-hidden="true" 前必须先 blur #btnNewChat');
    assert.equal(newChatTrace[1], 'aria-hidden:true');

    // 5. resetAfterLogout 关闭未收起的 #diagnostics 与 #debug
    h.getEl('btnSettings').dispatchEvent('click');
    getLiveDiagRow().click();
    debugPanel.hidden = false;
    hana.resetAfterLogout();
    assert.equal(diagPanel.hidden, true, '退出登录后不得留下诊断面板');
    assert.equal(debugPanel.hidden, true, '退出登录后不得留下调试面板');
  });
});

/* ------------------------------------------------------------------ */
/* 3. 集成测试：Bug #5（纯浏览器拦截 hana-setup://，Android 壳保留）      */
/* ------------------------------------------------------------------ */

await t('Bug #5: 独立浏览器在登录页（waiting 与 unavailable）和设置页点接入方式都不跳 hana-setup:// 并给提示', async () => {
  await withApp({ authenticated: false, caseName: 'browser-login' }, async ({ h, timers }) => {
    const btnLoginMode = h.getEl('btnLoginServerMode');
    assert.equal(h.window.location.href, 'http://localhost:8080/');

    // 握手尚未超时（waiting）时纯浏览器也不能跳 hana-setup://
    btnLoginMode.dispatchEvent('click');
    assert.equal(h.window.location.href, 'http://localhost:8080/', '纯浏览器 waiting 期间不得跳转到 hana-setup://');
    const flashBar1 = h.getEl('flashBar');
    assert.ok(h.textOf(flashBar1).includes('Hana App'), `应给出应用内才能切换接入方式的提示，实际：${h.textOf(flashBar1)}`);

    // 触发 3 秒握手超时变成 unavailable
    timers.flushTimeouts(2500);
    btnLoginMode.dispatchEvent('click');
    assert.equal(h.window.location.href, 'http://localhost:8080/', '纯浏览器 unavailable 后不得跳转到 hana-setup://');
  });

  await withApp({ authenticated: true, caseName: 'browser-settings' }, async ({ h, timers }) => {
    timers.flushTimeouts(2500);
    const nodeByClass = (cls) =>
      h.allNodes.find((n) => n && typeof n.className === 'string' && n.className.split(/\s+/).includes(cls)) || null;

    h.getEl('btnSettings').dispatchEvent('click');
    const settingsDrawer = nodeByClass('settings-drawer');
    const connSection = settingsDrawer.querySelector('.settings-section-connection');
    const serverRow = connSection.querySelector('.settings-link-row');
    serverRow.click();

    assert.equal(h.window.location.href, 'http://localhost:8080/', '纯浏览器设置页不得跳转到 hana-setup://');
    const flashBar = h.getEl('flashBar');
    assert.ok(h.textOf(flashBar).includes('Hana App'), `设置页应给友好提示，实际：${h.textOf(flashBar)}`);
  });
});

await t('Bug #5: 第三方 Android WebView（含 wv UA）在握手超时后也必须拦下 hana-setup://', async () => {
  const wvUa = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A; wv) AppleWebKit/537.36 Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36';
  await withApp({ authenticated: false, userAgent: wvUa, caseName: 'third-party-wv' }, async ({ h, timers }) => {
    timers.flushTimeouts(2500);
    h.getEl('btnLoginServerMode').dispatchEvent('click');
    assert.equal(h.window.location.href, 'http://localhost:8080/');
    assert.ok(h.textOf(h.getEl('flashBar')).includes('Hana App'));
  });
});

await t('Bug #5: Hana Android 壳（nativeBridge 握手成功）在登录页与设置页保持同步 hana-setup://edit-url 跳转', async () => {
  await withApp({ authenticated: false, caseName: 'shell-login' }, async ({ h }) => {
    const port = makeFakePort();
    h.fireWindow('message', {
      origin: 'http://localhost:8080',
      data: BRIDGE_HELLO,
      ports: [port],
    });
    h.getEl('btnLoginServerMode').dispatchEvent('click');
    assert.equal(h.window.location.href, 'hana-setup://edit-url', '壳内登录页必须同步走 hana-setup://edit-url');
  });

  await withApp({ authenticated: true, caseName: 'shell-settings' }, async ({ h }) => {
    const port = makeFakePort();
    h.fireWindow('message', {
      origin: 'http://localhost:8080',
      data: BRIDGE_HELLO,
      ports: [port],
    });
    const nodeByClass = (cls) =>
      h.allNodes.find((n) => n && typeof n.className === 'string' && n.className.split(/\s+/).includes(cls)) || null;
    h.getEl('btnSettings').dispatchEvent('click');
    const settingsDrawer = nodeByClass('settings-drawer');
    const serverRow = settingsDrawer.querySelector('.settings-section-connection').querySelector('.settings-link-row');
    serverRow.click();
    assert.equal(h.window.location.href, 'hana-setup://edit-url', '壳内设置页必须同步走 hana-setup://edit-url');
  });
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
