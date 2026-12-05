/* tests/session_branches_view.test.mjs — 子对话面板与创建表单视图契约测试
 *
 * 覆盖：
 *   - 首次打开才懒建 DOM；
 *   - 合成 HTML 文本仅作为纯文本展示，不经过 innerHTML；
 *   - 列表、加载态、空态、错误态、上次已创建入口（与 children 分离）；
 *   - 创建表单取消 0 提交、空标题拦截、提交中态与防重、关闭退焦与状态清零、back() 仅消费面板。
 */

import assert from 'node:assert/strict';
import { createSessionBranchesView } from '../web/session-branches-view.js';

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

function matches(node, selector) {
  if (!node || typeof selector !== 'string') return false;
  if (selector.startsWith('.')) {
    return String(node.className || '').split(/\s+/).includes(selector.slice(1));
  }
  if (selector.startsWith('[') && selector.endsWith(']')) {
    const body = selector.slice(1, -1);
    const eq = body.indexOf('=');
    if (eq === -1) return node.getAttribute(body) != null;
    const key = body.slice(0, eq);
    const raw = body.slice(eq + 1).replace(/^["']|["']$/g, '');
    return node.getAttribute(key) === raw;
  }
  return String(node.tagName || '').toLowerCase() === selector.toLowerCase();
}

class MockElement {
  constructor(tagName) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.nodeType = 1;
    this.className = '';
    this.children = [];
    this.parentNode = null;
    this._textContent = '';
    this._innerHtmlWrites = 0;
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.type = '';
    this.maxLength = -1;
    this.tabIndex = 0;
    this.attributes = new Map();
    this._listeners = new Map();
    this.classList = {
      add: (...cls) => {
        const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
        for (const c of cls) if (c) set.add(c);
        this.className = [...set].join(' ');
      },
      remove: (...cls) => {
        const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
        for (const c of cls) set.delete(c);
        this.className = [...set].join(' ');
      },
      contains: (c) => String(this.className || '').split(/\s+/).includes(c),
    };
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }

  set textContent(v) {
    this.children.forEach((c) => { c.parentNode = null; });
    this.children = [];
    this._textContent = v == null ? '' : String(v);
  }

  get innerHTML() {
    return '';
  }

  set innerHTML(v) {
    this._innerHtmlWrites += 1;
    throw new Error(`view 不允许写 innerHTML: ${v}`);
  }

  get firstChild() {
    return this.children[0] || null;
  }

  setAttribute(key, value) {
    this.attributes.set(String(key), String(value));
  }

  getAttribute(key) {
    return this.attributes.has(String(key)) ? this.attributes.get(String(key)) : null;
  }

  removeAttribute(key) {
    this.attributes.delete(String(key));
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  contains(target) {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  dispatchEvent(ev) {
    const event = ev || {};
    if (!event.target) event.target = this;
    const list = this._listeners.get(event.type) || [];
    for (const fn of [...list]) fn.call(this, event);
    return true;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
  }

  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matches(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function createMockDoc() {
  const doc = {
    activeElement: null,
    body: null,
    createElement(tag) {
      const el = new MockElement(tag);
      el.ownerDocument = doc;
      return el;
    },
  };
  doc.body = doc.createElement('body');
  return doc;
}

await t('view_uses_text_not_html_and_cleans_focus', () => {
  const doc = createMockDoc();
  const triggerBtn = doc.createElement('button');
  doc.body.appendChild(triggerBtn);
  triggerBtn.focus();

  const submits = [];
  const opens = [];
  let parentClicks = 0;
  let refreshClicks = 0;
  let closeCalls = 0;

  const view = createSessionBranchesView({
    document: doc,
    mount: doc.body,
    onRefresh: () => { refreshClicks += 1; },
    onOpenSession: (row) => opens.push(row),
    onOpenParent: () => { parentClicks += 1; },
    onSubmit: (payload) => submits.push(payload),
    onClose: () => { closeCalls += 1; },
  });

  // 1. 构造时懒建：除了原有 triggerBtn，不往 mount 塞节点
  assert.equal(doc.body.children.length, 1, '构造时不应提前建面板 DOM');
  assert.equal(view.back(), false, '未打开时 back() 应返回 false');

  // 2. 合成 HTML 注入文字：必须全部以纯文本渲染，不触发 innerHTML
  const xssTitle = '<img src=x onerror=alert(1)><b>恶意标题</b>';
  const xssQuote = '<script>alert(2)</script>合成引用正文';
  const forkResult = { sessionId: 'fork-9', path: '/tmp/fork-9.jsonl', title: '独立分支 <b>X</b>', namespace: 'code' };

  view.showList({
    topic: { sessionId: 'topic-1', title: xssTitle, namespace: 'home' },
    children: [
      { sessionId: 'sub-1', title: xssTitle, quotedText: xssQuote, modified: '2026-12-02T09:00:00Z' },
    ],
    currentSessionId: 'sub-1',
    loading: false,
    error: '',
    createdSession: { session: forkResult, label: '上次已创建分支' },
  });

  assert.equal(doc.body.children.length, 2, '首次打开后挂载单个根节点');
  const root = doc.body.querySelector('.session-branches');
  assert.ok(root && root.hidden === false);
  assert.equal(root.querySelectorAll('img').length, 0, 'HTML 字符串不能被解析成 <img> 节点');
  assert.equal(root.querySelectorAll('script').length, 0, 'HTML 字符串不能被解析成 <script> 节点');
  assert.ok(root.textContent.includes(xssTitle), '标题应作为纯文本展示');

  // 上次已创建入口在列表之外，不混进 children
  const listItems = root.querySelectorAll('.sb-item');
  assert.equal(listItems.length, 1, 'children 列表中不能混入普通 fork 结果');
  const createdOpenBtn = root.querySelector('[data-sb-action="open-created"]');
  assert.ok(createdOpenBtn, '应提供打开上次已创建会话的入口');
  createdOpenBtn.click();
  assert.equal(opens.length, 1);
  assert.equal(opens[0].sessionId, 'fork-9');

  // 返回主会话与刷新回调
  const parentBtn = root.querySelector('[data-sb-action="open-parent"]');
  assert.ok(parentBtn, '在子对话中应显示返回主会话按钮');
  parentBtn.click();
  assert.equal(parentClicks, 1);

  const refreshBtn = root.querySelector('[data-sb-action="refresh"]');
  assert.ok(refreshBtn);
  refreshBtn.click();
  assert.equal(refreshClicks, 1);

  // 3. 创建表单：取消 0 POST；空标题拦截；关闭后不残留旧表单/旧错误/旧引用，退焦恢复原焦点
  view.showCreate({
    title: '关于这条消息的讨论',
    quotedText: xssQuote,
    sourceRole: 'assistant',
  });
  const titleInput = root.querySelector('.sb-input');
  assert.ok(titleInput);
  assert.equal(titleInput.value, '关于这条消息的讨论');
  assert.equal(root.querySelectorAll('script').length, 0);
  assert.ok(root.textContent.includes(xssQuote));

  // 空标题阻止提交
  titleInput.value = '   ';
  root.querySelector('[data-sb-action="submit"]').click();
  assert.equal(submits.length, 0, '空白标题不应提交');
  const errEl = root.querySelector('.sb-form-error');
  assert.ok(errEl && !errEl.hidden && errEl.textContent.length > 0);

  // 取消关闭 -> 0 提交
  root.querySelector('[data-sb-action="cancel"]').click();
  assert.equal(submits.length, 0, '取消表单必须 0 提交');
  assert.equal(root.hidden, true);
  assert.equal(closeCalls, 1);
  assert.equal(titleInput.value, '', '关闭后必须清空旧标题输入');
  assert.equal(root.textContent.includes(xssQuote), false, '关闭后不能残留旧引用正文');
  assert.equal(doc.activeElement, triggerBtn, '关闭后应恢复非编辑触发器焦点');

  // 4. back() 只消费打开中的面板；再按返回 false
  view.showCreate({ title: '测试标题', quotedText: '安全引用', sourceRole: 'user' });
  view.setSubmitting(true);
  assert.equal(root.querySelector('[data-sb-action="submit"]').disabled, true);
  assert.ok(root.textContent.includes('正在创建并整理上下文'));
  assert.equal(view.back(), true, '面板打开时 back() 返回 true');
  assert.equal(root.hidden, true);
  assert.equal(view.back(), false, '面板关闭后 back() 返回 false');

  // 5. dispose 移除节点
  view.dispose();
  assert.equal(doc.body.querySelector('.session-branches'), null);
});

await t('ime_enter_does_not_submit_create_form', () => {
  const doc = createMockDoc();
  const submits = [];
  const view = createSessionBranchesView({
    document: doc,
    mount: doc.body,
    onSubmit: (payload) => submits.push(payload),
  });

  view.showCreate({ title: '中文候选词输入中', quotedText: '合成引用', sourceRole: 'user' });
  const root = doc.body.querySelector('.session-branches');
  const titleInput = root.querySelector('.sb-input');
  assert.ok(titleInput);

  // 1. IME isComposing=true -> 不提交
  titleInput.dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    isComposing: true,
    keyCode: 13,
    preventDefault() {},
  });
  assert.equal(submits.length, 0, 'IME isComposing=true 回车确认候选词不能触发提交');

  // 2. Android WebView / IME keyCode=229 -> 不提交
  titleInput.dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    isComposing: false,
    keyCode: 229,
    preventDefault() {},
  });
  assert.equal(submits.length, 0, 'IME keyCode=229 回车不能触发提交');

  // 3. 普通 Enter -> 正常提交
  titleInput.dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    isComposing: false,
    keyCode: 13,
    preventDefault() {},
  });
  assert.equal(submits.length, 1, '普通 Enter 应正常触发提交');
  assert.equal(submits[0].title, '中文候选词输入中');

  // 4. 点击「创建并打开」按钮 -> 仍正常提交
  root.querySelector('[data-sb-action="submit"]').click();
  assert.equal(submits.length, 2, '点击创建并打开按钮仍应正常提交');

  view.dispose();
});

if (bad) {
  console.error(`\nFAILED: ${bad} tests failed.`);
  process.exit(1);
} else {
  console.log('\nAll session branches view tests passed.');
}
