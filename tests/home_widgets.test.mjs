/* tests/home_widgets.test.mjs
 *
 * 首页轻内容装配层（features/home-widgets.js）单元测试：
 *   - 复用 feed 摘要出口并用 textContent 展示 1-2 条标题（防 HTML 注入）；
 *   - 混排最近对话 2 条、异步补取另一命名空间，点击走 openSession / 全部历史走 openDrawer；
 *   - 陪伴区问候语、记忆提示（依赖真实 memoryOn）及起手式仅写空草稿、不覆盖不自动发送。
 */

import assert from 'node:assert/strict';
import { createHomeWidgetsFeature } from '../web/features/home-widgets.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`PASS  ${name}`);
  passed += 1;
}

function makeFakeDoc() {
  const byId = new Map();

  function makeClassList(el) {
    const set = new Set();
    return {
      add: (...cls) => cls.forEach((c) => c && set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      contains: (c) => set.has(c),
      toggle: (c, force) => {
        if (force === undefined ? !set.has(c) : force) set.add(c);
        else set.delete(c);
      },
      _syncFromString: (str) => {
        set.clear();
        for (const part of String(str || '').split(/\s+/).filter(Boolean)) set.add(part);
      },
    };
  }

  function makeNode(tag, id = '') {
    let classStr = '';
    let nodeId = id;
    const listeners = new Map();
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      parentNode: null,
      hidden: false,
      value: '',
      _text: '',
      get id() { return nodeId; },
      set id(val) {
        nodeId = String(val || '');
        if (nodeId) byId.set(nodeId, node);
      },
      get textContent() { return node._text; },
      set textContent(v) { node._text = String(v ?? ''); },
      get className() { return classStr; },
      set className(v) {
        classStr = String(v || '');
        node.classList._syncFromString(classStr);
      },
      classList: null,
      appendChild(child) {
        child.parentNode = node;
        node.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = node.children.indexOf(child);
        if (idx >= 0) node.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      remove() {
        node.parentNode?.removeChild(node);
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(evt) {
        const type = typeof evt === 'string' ? evt : evt?.type;
        for (const fn of [...(listeners.get(type) || [])]) fn(evt);
        return true;
      },
      click() {
        node.dispatchEvent({ type: 'click' });
      },
      focus() {},
    };
    node.classList = makeClassList(node);
    if (nodeId) byId.set(nodeId, node);
    return node;
  }

  for (const id of ['homeFeedLines', 'heroGreeting', 'homeMemoryHint', 'homeRecentSlot', 'homeInput']) {
    makeNode(id === 'homeInput' ? 'textarea' : 'div', id);
  }

  return {
    doc: {
      createElement: (tag) => makeNode(tag),
      getElementById: (id) => byId.get(id) || null,
    },
    getEl: (id) => byId.get(id) || null,
  };
}

await test('今日日报摘要绑定、XSS 转纯文本与加载/空态切换', () => {
  const { doc, getEl } = makeFakeDoc();
  let summaryState = { unreadTaskCount: 0, loading: true, hasError: false, items: [] };
  let listener = null;

  const widgets = createHomeWidgetsFeature({
    document: doc,
    getElement: (id) => doc.getElementById(id),
    api: async () => ({ sessions: [] }),
    feedFeature: {
      getSummary: () => summaryState,
      subscribeSummary: (fn) => {
        listener = fn;
        return () => { listener = null; };
      },
    },
  });
  widgets.mount();

  const lines = getEl('homeFeedLines');
  assert.equal(lines.children[0].textContent, '正在同步今日日报…');

  summaryState = {
    unreadTaskCount: 2,
    loading: false,
    hasError: false,
    items: [
      { itemId: 'fi_1', title: '<img src=x onerror=alert(1)> 第一条日报', lane: 'content', sourceName: '晨报', unread: true },
      { itemId: 'fi_2', title: '第二条日报标题', lane: 'task', sourceName: '待办', unread: true },
      { itemId: 'fi_3', title: '超出两条不应显示', lane: 'content', sourceName: '晨报', unread: false },
    ],
  };
  listener(summaryState);

  assert.equal(lines.children.length, 2, '最多展示两条摘要标题');
  const firstTextNode = lines.children[0].children[1];
  assert.equal(firstTextNode.textContent, '<img src=x onerror=alert(1)> 第一条日报', '标题必须原样以 textContent 展示');
  assert.equal(firstTextNode.children.length, 0, '绝不能解析为 HTML 子节点');
  assert.ok(lines.children[1].classList.contains('is-secondary'));

  widgets.dispose();
  assert.equal(listener, null, 'dispose 后取消摘要订阅');
});

await test('最近对话按活跃时间混排、后台补取与点击行为', async () => {
  const { doc, getEl } = makeFakeDoc();
  const nowMs = Date.UTC(2026, 10, 14, 12, 0, 0);
  const opened = [];
  let drawerCalls = 0;
  const requests = [];

  const widgets = createHomeWidgetsFeature({
    document: doc,
    getElement: (id) => doc.getElementById(id),
    api: async (pathname) => {
      requests.push(pathname);
      return {
        sessions: [
          { path: '/c1.jsonl', id: 'c1', title: 'Code 较旧', updatedAt: new Date(nowMs - 20 * 60_000).toISOString() },
        ],
      };
    },
    getIdentity: () => ({ username: 'u1', agentId: 'a1' }),
    getActiveNamespace: () => 'home',
    openSession: (s) => opened.push(s),
    openDrawer: () => { drawerCalls += 1; },
    now: () => nowMs,
  });
  widgets.mount();

  const slot = getEl('homeRecentSlot');
  assert.equal(slot.hidden, true, '无会话时隐藏区块');

  widgets.syncSessions([
    { path: '/h1.jsonl', id: 'h1', title: 'Chat 最新1', updatedAt: new Date(nowMs - 2 * 60_000).toISOString() },
    { path: '/h2.jsonl', id: 'h2', title: 'Chat 最新2', updatedAt: new Date(nowMs - 5 * 60_000).toISOString() },
  ], 'home');

  assert.equal(slot.hidden, false, '有会话后展示最近对话区块');
  await widgets.syncComplement();
  assert.deepEqual(requests, ['/api/sessions?namespace=code'], '当前在 home 时后台只补取 code');

  const recent = widgets.getRecent();
  assert.equal(recent.length, 2);
  assert.deepEqual(recent.map((r) => [r.namespace, r.title]), [
    ['home', 'Chat 最新1'],
    ['home', 'Chat 最新2'],
  ], '两条都更活跃时全展示 Chat，不强凑 Code');

  const grid = slot.children[1];
  assert.equal(grid.children.length, 2);
  grid.children[0].click();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].id, 'h1');

  const allBtn = slot.children[0].children[1];
  allBtn.click();
  assert.equal(drawerCalls, 1, '全部历史按钮触发打开抽屉');

  widgets.reset();
  assert.equal(slot.hidden, true, 'reset 后重新隐藏最近对话');
  widgets.dispose();
});

await test('陪伴文案与输入框占位符随当前 Agent 与记忆开关同步更新', () => {
  const { doc, getEl } = makeFakeDoc();
  let agent = { id: 'hana-1', name: 'Hana' };
  let memoryOn = true;

  const widgets = createHomeWidgetsFeature({
    document: doc,
    getElement: (id) => doc.getElementById(id),
    api: async () => ({ sessions: [] }),
    getCurrentAgent: () => agent,
    getMemoryOn: () => memoryOn,
  });
  widgets.mount();

  assert.equal(getEl('homeMemoryHint').textContent, '新建 Chat 对话 · 参考长期记忆');
  assert.equal(getEl('homeInput').placeholder, '发消息给 Hana…');

  memoryOn = false;
  agent = { id: 'other-2', name: '晴' };
  widgets.onAgentChanged();
  assert.equal(getEl('homeMemoryHint').textContent, '新建 Chat 对话 · 长期记忆未开启');
  assert.equal(getEl('homeInput').placeholder, '发消息给 晴…');

  agent = null;
  widgets.onAgentChanged();
  assert.equal(getEl('homeInput').placeholder, '想说什么都可以…');

  widgets.dispose();
});

await test('最近对话卡片带会话色点：有色标才渲染 7px 圆点，且在命名空间标签左侧', async () => {
  const { doc, getEl } = makeFakeDoc();
  const nowMs = Date.UTC(2026, 10, 14, 12, 0, 0);

  const widgets = createHomeWidgetsFeature({
    document: doc,
    getElement: (id) => doc.getElementById(id),
    api: async () => ({ sessions: [] }),
    getIdentity: () => ({ username: 'u1', agentId: 'a1' }),
    getActiveNamespace: () => 'home',
    now: () => nowMs,
  });
  widgets.mount();

  widgets.syncSessions(
    [
      { path: '/c1.jsonl', id: 'c1', title: '雾蓝会话', colorTag: 'mist', updatedAt: new Date(nowMs - 60_000).toISOString() },
      { path: '/c2.jsonl', id: 'c2', title: '无色会话', colorTag: null, updatedAt: new Date(nowMs - 120_000).toISOString() },
      { path: '/c3.jsonl', id: 'c3', title: '非法色会话', colorTag: 'blue', updatedAt: new Date(nowMs - 180_000).toISOString() },
    ],
    'home',
  );

  const grid = getEl('homeRecentSlot').children[1];
  assert.equal(grid.children.length, 3);

  const meta0 = grid.children[0].children[0];
  assert.equal(meta0.classList.contains('home-recent-meta'), true);
  assert.equal(meta0.children[0].className, 'home-recent-tag', '色点必须是 meta 的第一个子节点');
  assert.equal(meta0.children[0].getAttribute('data-color-tag'), 'mist');
  assert.equal(meta0.children[0].getAttribute('aria-hidden'), 'true', '色点只是视觉提示，不进无障碍树');
  assert.equal(meta0.children[0].textContent, '', '色点是纯色块，不带文字');
  assert.equal(meta0.children[1].className, 'home-recent-ns is-home', '色点之后才是命名空间标签');

  for (const idx of [1, 2]) {
    const meta = grid.children[idx].children[0];
    assert.equal(
      meta.children.some((c) => c.className === 'home-recent-tag'),
      false,
      `第 ${idx + 1} 张卡片没有有效色标，不能画色点`,
    );
  }

  widgets.dispose();
});

console.log(`Passed ${passed}/4 test(s)`);
