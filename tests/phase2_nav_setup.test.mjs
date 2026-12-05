/* Phase 2（用户视角体验完善）回归测试 — @nav-setup
 * 覆盖：
 *   1. web/conn-dot-state.js：Home 待机态（idle）、实时连接态（on）、会话等待/断线/报错态（off）
 *   2. web/index.html：#homeInput 会话式占位符、#btnSettings 设置提示、#connDot 初始待机、#btnTogglePass 结构
 *   3. web/login-view.js：密码可见性切换（aria-pressed/aria-label/图标）、pending 禁用、提交/dispose 复位
 *   4. web/settings-view.js：模型手风琴默认折叠、点击展开、保存重渲保持展开、收起前 blur 焦点、关闭复位
 *   5. App 端到端：Home 启动 / 进出聊天 / 断线重连 / 不可用时的 #connDot 切换与 #btnTogglePass 重置
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveConnDotState, describeConnDot } from '../web/conn-dot-state.js';
import { createLoginView } from '../web/login-view.js';
import { createSettingsView } from '../web/settings-view.js';
import { createHarness } from './support/app_harness.mjs';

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

await t('conn-dot-state：区分 Home 待机、实时连接与真正断线/报错', async () => {
  assert.equal(resolveConnDotState({ inChat: false, ready: false, status: 'idle' }), 'idle');
  assert.equal(resolveConnDotState({ inChat: false, ready: false, status: 'closed' }), 'idle');
  assert.equal(resolveConnDotState({ inChat: false, ready: false, status: 'connecting' }), 'idle');
  assert.equal(resolveConnDotState({ inChat: true, ready: false, status: 'connecting' }), 'off');
  assert.equal(resolveConnDotState({ inChat: true, ready: true, status: 'connected' }), 'on');
  assert.equal(resolveConnDotState({ inChat: false, ready: true, status: 'connected' }), 'on');
  assert.equal(resolveConnDotState({ inChat: false, ready: false, status: 'reconnecting' }), 'off');
  assert.equal(resolveConnDotState({ inChat: false, ready: false, status: 'error' }), 'off');
  assert.equal(resolveConnDotState({ inChat: true, ready: true, status: 'error' }), 'off');
  assert.equal(resolveConnDotState({ inChat: false, ready: false, status: 'unavailable' }), 'off');

  const idleInfo = describeConnDot({ inChat: false, ready: false, status: 'closed' });
  assert.equal(idleInfo.className, 'dot idle');
  assert.ok(idleInfo.label.includes('待机'));
  const errInfo = describeConnDot({ inChat: false, ready: false, status: 'unavailable' });
  assert.equal(errInfo.className, 'dot off');
  assert.ok(errInfo.label.includes('异常'));
});

await t('index.html：会话式占位符、抽屉设置提示、连接点待机态与密码眼睛开关', async () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.equal(html.includes('不同助手可以设置不同主文件夹'), false, '不应残留长篇巡检说明占位符');
  assert.ok(/id="homeInput"[^>]*placeholder="想说什么都可以…"/.test(html), '#homeInput 应使用简洁会话占位符');
  assert.ok(/class="dot idle"\s+id="connDot"/.test(html), '#connDot 初始应为 .dot.idle');
  assert.ok(/class="foot-user"\s+id="btnSettings"[^>]*role="button"/.test(html), '#btnSettings 契约不变');
  assert.ok(html.includes('class="foot-user-settings-hint"') && html.includes('<span>设置</span>'), '抽屉底栏应含设置提示');
  assert.ok(html.includes('class="login-pass-wrap"') && html.includes('id="btnTogglePass"'), '登录密码框应包在 .login-pass-wrap 内并带 #btnTogglePass');
});

function createLoginMockDoc() {
  const elements = new Map();
  const makeNode = (tag, extraClass = '') => {
    const listeners = new Map();
    const attrs = new Map();
    const children = [];
    const node = {
      tagName: String(tag).toUpperCase(),
      className: extraClass,
      hidden: false,
      disabled: false,
      type: 'text',
      value: '',
      textContent: '',
      children,
      appendChild(c) { children.push(c); return c; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      },
      dispatchEvent(ev) {
        const type = typeof ev === 'string' ? ev : ev.type;
        const payload = typeof ev === 'string' ? { type } : ev;
        for (const fn of [...(listeners.get(type) || [])]) fn.call(node, payload);
      },
      querySelector(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : sel;
        for (const c of children) {
          if (String(c.className).split(/\s+/).includes(cls)) return c;
        }
        return null;
      },
      listenerCount(type) { return (listeners.get(type) || []).length; },
    };
    return node;
  };
  for (const [id, tag] of [
    ['inUser', 'input'],
    ['inPass', 'input'],
    ['btnTogglePass', 'button'],
    ['btnLogin', 'button'],
    ['loginErr', 'p'],
    ['loginHint', 'p'],
    ['btnSwitchLogin', 'button'],
  ]) {
    const n = makeNode(tag);
    n.id = id;
    elements.set(id, n);
  }
  const pass = elements.get('inPass');
  pass.type = 'password';
  const toggle = elements.get('btnTogglePass');
  const showIcon = makeNode('svg', 'login-pass-icon login-pass-icon-show');
  const hideIcon = makeNode('svg', 'login-pass-icon login-pass-icon-hide');
  hideIcon.hidden = true;
  toggle.appendChild(showIcon);
  toggle.appendChild(hideIcon);
  elements.get('btnLogin').textContent = '登录';
  return {
    doc: { getElementById: (id) => elements.get(id) || null },
    $: (id) => elements.get(id),
    showIcon,
    hideIcon,
  };
}

await t('login-view：密码眼睛切换 type/aria-pressed/图标，pending 时禁用，提交与 dispose 复位回掩码', async () => {
  const { doc, $, showIcon, hideIcon } = createLoginMockDoc();
  const submitted = [];
  const view = createLoginView({ document: doc, onSubmit: (p) => submitted.push(p) });

  assert.equal($('inPass').type, 'password');
  assert.equal($('btnTogglePass').getAttribute('aria-pressed'), 'false');
  assert.equal($('btnTogglePass').getAttribute('aria-label'), '显示密码');
  assert.equal(showIcon.hidden, false);
  assert.equal(hideIcon.hidden, true);

  $('btnTogglePass').dispatchEvent('click');
  assert.equal($('inPass').type, 'text');
  assert.equal($('btnTogglePass').getAttribute('aria-pressed'), 'true');
  assert.equal($('btnTogglePass').getAttribute('aria-label'), '隐藏密码');
  assert.equal(showIcon.hidden, true);
  assert.equal(hideIcon.hidden, false);

  view.setState({ pending: true });
  assert.equal($('btnTogglePass').disabled, true);
  $('btnTogglePass').dispatchEvent('click');
  assert.equal($('inPass').type, 'text', 'pending 期间点击切换按钮无效');

  view.setState({ pending: false });
  assert.equal($('btnTogglePass').disabled, false);

  $('inUser').value = 'alice';
  $('inPass').value = 'secret';
  $('btnLogin').dispatchEvent('click');
  assert.equal(submitted.length, 1);
  assert.equal($('inPass').value, '');
  assert.equal($('inPass').type, 'password', '提交后必须切回 password 掩码');
  assert.equal($('btnTogglePass').getAttribute('aria-pressed'), 'false');
  assert.equal(showIcon.hidden, false);
  assert.equal(hideIcon.hidden, true);

  $('btnTogglePass').dispatchEvent('click');
  assert.equal($('inPass').type, 'text');
  view.dispose();
  assert.equal($('inPass').type, 'password', 'dispose 必须复位 password 掩码');
  assert.equal($('btnTogglePass').getAttribute('aria-pressed'), 'false');
  assert.equal($('btnTogglePass').listenerCount('click'), 0);
});

function createSettingsMockDoc() {
  const body = { style: {} };
  const doc = {
    activeElement: null,
    body,
    documentElement: { style: { setProperty() {} } },
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) {
      const listeners = new Map();
      const children = [];
      const attrs = new Map();
      const classSet = new Set();
      const el = {
        tagName: String(tag).toUpperCase(),
        nodeType: 1,
        children,
        dataset: {},
        parentNode: null,
        hidden: false,
        style: {},
        get className() { return Array.from(classSet).join(' '); },
        set className(val) {
          classSet.clear();
          if (val) String(val).split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
        },
        classList: {
          add: (...args) => args.forEach((c) => classSet.add(c)),
          remove: (...args) => args.forEach((c) => classSet.delete(c)),
          contains: (c) => classSet.has(c),
          toggle: (c, force) => {
            if (force === true) classSet.add(c);
            else if (force === false) classSet.delete(c);
            else if (classSet.has(c)) classSet.delete(c);
            else classSet.add(c);
          },
        },
        _text: '',
        get textContent() {
          return children.length ? children.map((c) => c.textContent).join('') : this._text;
        },
        set textContent(v) { this._text = String(v ?? ''); children.length = 0; },
        _html: '',
        get innerHTML() { return this._html; },
        set innerHTML(v) {
          this._html = String(v ?? '');
          if (v === '') { children.length = 0; this._text = ''; }
        },
        appendChild(c) { c.parentNode = this; children.push(c); return c; },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        setAttribute(k, v) {
          attrs.set(k, String(v));
          if (k.startsWith('data-')) {
            const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            this.dataset[key] = String(v);
          }
        },
        getAttribute(k) { return attrs.get(k) || null; },
        removeAttribute(k) { attrs.delete(k); },
        contains(target) {
          let cur = target;
          while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode || null;
          }
          return false;
        },
        focus() { doc.activeElement = this; },
        blur() {
          this.blurCalls = (this.blurCalls || 0) + 1;
          if (doc.activeElement === this) doc.activeElement = body;
        },
        click() {
          for (const fn of [...(listeners.get('click') || [])]) fn.call(this, { type: 'click', target: this });
        },
        querySelector(sel) {
          const wantCls = sel.startsWith('.') ? sel.slice(1) : sel;
          const queue = [...children];
          while (queue.length) {
            const cur = queue.shift();
            if (cur.classList?.contains(wantCls)) return cur;
            queue.unshift(...(cur.children || []));
          }
          return null;
        },
        querySelectorAll(sel) {
          const wantCls = sel.startsWith('.') ? sel.slice(1) : sel;
          const out = [];
          const walk = (n) => {
            for (const c of n.children || []) {
              if (c.classList?.contains(wantCls)) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
      };
      return el;
    },
  };
  return doc;
}

await t('settings-view：语言模型默认折叠为摘要行、点击展开并保留状态、收起退焦点、close 复位', async () => {
  const doc = createSettingsMockDoc();
  const container = doc.createElement('div');
  const view = createSettingsView({ container, document: doc });

  const baseState = {
    status: 'loaded',
    models: [
      { id: 'qwen-max', name: '通义千问 Max', provider: 'dashscope' },
      { id: 'deepseek-v3', name: 'DeepSeek V3', provider: 'deepseek' },
    ],
    providerDisplayNames: { dashscope: '阿里百炼', deepseek: 'DeepSeek' },
    currentModelId: 'qwen-max',
    currentProvider: 'dashscope',
    thinkingLevel: 'medium',
    thinkingLevels: ['off', 'medium', 'high'],
    fontSize: '15px',
  };

  view.open();
  view.render(baseState);

  const summary = container.querySelector('.settings-model-summary');
  const list = container.querySelector('.settings-model-list');
  assert.ok(summary && list, '应渲染 .settings-model-summary 与 .settings-model-list');
  assert.ok(summary.textContent.includes('当前模型'));
  assert.ok(summary.textContent.includes('通义千问 Max'));
  assert.ok(summary.textContent.includes('阿里百炼'));
  assert.equal(summary.getAttribute('aria-expanded'), 'false', '默认必须折叠');
  assert.equal(list.hidden, true, '默认 .settings-model-list 必须 hidden');
  assert.equal(list.classList.contains('is-collapsed'), true);

  // 点摘要展开
  summary.click();
  assert.equal(summary.getAttribute('aria-expanded'), 'true');
  assert.equal(list.hidden, false);
  assert.equal(list.classList.contains('is-collapsed'), false);

  // 保存中重渲仍保持展开，不闪退折叠
  view.render({ ...baseState, savingModel: true });
  const summaryAfter = container.querySelector('.settings-model-summary');
  const listAfter = container.querySelector('.settings-model-list');
  assert.equal(summaryAfter.getAttribute('aria-expanded'), 'true');
  assert.equal(listAfter.hidden, false);

  // 折叠前先退掉内部焦点
  const items = container.querySelectorAll('.settings-model-item');
  items[1].focus();
  assert.equal(doc.activeElement, items[1]);
  summaryAfter.click();
  assert.equal(doc.activeElement, bodyDocFocusTarget(doc));
  assert.equal(items[1].blurCalls, 1, '收起列表前必须先 blur 内部焦点');
  assert.equal(listAfter.hidden, true);

  // 再次展开后直接 close()，应重置为默认折叠
  summaryAfter.click();
  assert.equal(listAfter.hidden, false);
  view.close();
  assert.equal(listAfter.hidden, true, 'close() 后必须复位为折叠');
  assert.equal(summaryAfter.getAttribute('aria-expanded'), 'false');

  // 重新 open + render 也应处于折叠态
  view.open();
  view.render(baseState);
  assert.equal(container.querySelector('.settings-model-list').hidden, true);
});

function bodyDocFocusTarget(doc) {
  return doc.body;
}

await t('App 端到端：#connDot 状态语义与 #btnTogglePass 提交/隐藏重置', async () => {
  const h = createHarness();
  const toggleBtn = h.getEl('btnTogglePass');
  const passInput = h.getEl('inPass');
  const userInput = h.getEl('inUser');
  passInput.type = 'password';

  let authed = false;
  h.setFetch(async (url) => {
    const path = String(url).split('?')[0];
    if (path === '/api/web-auth/session') {
      return authed
        ? h.jsonRes({ authenticated: true, principal: { id: 'u1', username: 'qa' } })
        : h.jsonRes({ authenticated: false });
    }
    if (path === '/api/web-auth/login') {
      authed = true;
      return h.jsonRes({ ok: true });
    }
    if (path === '/api/web-auth/logout') {
      authed = false;
      return h.jsonRes({ ok: true });
    }
    if (path === '/api/mobile/bootstrap') {
      return h.jsonRes({
        agents: [{ id: 'a1', name: 'Hana', isPrimary: true }],
        userName: 'qa',
        homeFolder: 'C:/work',
      });
    }
    if (path === '/api/sessions') return h.jsonRes([]);
    if (path === '/api/sessions/messages') return h.jsonRes({ messages: [], blocks: [], hasMore: false });
    return h.jsonRes({});
  });

  const hana = await h.loadApp();
  const dot = h.getEl('connDot');

  // 未登录时点击眼睛开关再登录，提交后自动回到 password
  assert.equal(passInput.type, 'password');
  toggleBtn.dispatchEvent('click');
  assert.equal(passInput.type, 'text');
  assert.equal(toggleBtn.getAttribute('aria-pressed'), 'true');

  userInput.value = 'qa';
  passInput.value = 'pw';
  h.getEl('btnLogin').dispatchEvent('click');
  await h.waitFor(() => hana.S.currentAgent, '登录并进入主页');

  assert.equal(passInput.type, 'password', '登录后掩码状态必须已重置');
  assert.equal(toggleBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(dot.className, 'dot idle', '首页空闲待机态应为 .dot.idle');

  // 打开会话 → WS 就绪 → 变绿；错误/断线重连 → 变红；退回首页 → 回 idle
  await hana.openSession({ path: 'p-1', sessionId: 's-1', title: 'S1' });
  const ws1 = h.MockWebSocket.instances.at(-1);
  ws1.open();
  await h.settle(2);
  assert.equal(dot.className, 'dot on');

  ws1.dispatch('error');
  assert.equal(dot.className, 'dot off', 'WS error 时必须变红');

  ws1.serverClose();
  assert.equal(dot.className, 'dot off', '会话重连中保持 .dot.off');

  hana.S.busy = false;
  assert.equal(hana.backToList(), true);
  assert.equal(dot.className, 'dot idle', '退回首页后必须回到平静 .dot.idle');

  // 退登后在登录页再次切明文，进入主页/重置不残留
  toggleBtn.dispatchEvent('click');
  assert.equal(passInput.type, 'text');
  await hana.resetAfterLogout();
  assert.equal(passInput.type, 'password');
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
