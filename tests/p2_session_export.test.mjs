/* tests/p2_session_export.test.mjs — P2-B「导出资源生命周期与取消」行为回归
 *
 * 覆盖：多页 Canvas 释放峰值、编码异常释放、关窗/重开 DOM 清理、
 *       历史分页挂起时关闭即取消且不续拉、图片与渲染等待期间取消、
 *       旧导出迟到不污染新弹窗、取消后不开始下一页保存。
 *
 * 跑法：node tests/p2_session_export.test.mjs
 * 说明：假 API / 假 Canvas 只隔离边界，不测量真实进程内存，也不代表真机行为。
 */

import assert from 'node:assert/strict';
import {
  fetchFullSession,
  renderSessionToCanvases,
  exportSessionLongImages,
} from '../web/session-export.js';
import { createSessionExportWiring } from '../web/session-export-wiring.js';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${String(err && err.stack ? err.stack : err).split('\n').slice(0, 12).join('\n      ')}`);
  }
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------- 假 DOM 夹具 ---------------------------- */

function makeFakeDoc() {
  const listeners = new Map();
  const bodyChildren = [];
  const doc = {
    documentElement: {
      clientWidth: 390,
      clientHeight: 844,
      attributes: new Map(),
      getAttribute(k) { return this.attributes.get(k) ?? null; },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
    },
    activeElement: null,
    defaultView: { innerWidth: 390, innerHeight: 844, addEventListener: () => {}, removeEventListener: () => {} },
    body: {
      children: bodyChildren,
      appendChild(node) {
        node.parentNode = doc.body;
        bodyChildren.push(node);
        return node;
      },
      removeChild(node) {
        const idx = bodyChildren.indexOf(node);
        if (idx >= 0) bodyChildren.splice(idx, 1);
        node.parentNode = null;
        return node;
      },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      const ev = { ...event, type, preventDefault() {} };
      for (const fn of [...(listeners.get(type) || [])]) fn(ev);
    },
    getElementById(id) {
      return findById(doc.body, id);
    },
    createElement(tag) {
      return makeNode(tag, doc);
    },
  };
  return doc;
}

function findById(root, id) {
  for (const child of root.children || []) {
    if (child.id === id) return child;
    const hit = findById(child, id);
    if (hit) return hit;
  }
  return null;
}

function makeNode(tag, doc) {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const children = [];
  let text = '';
  const node = {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    hidden: false,
    disabled: false,
    href: '',
    download: '',
    src: '',
    alt: '',
    type: '',
    style: {},
    parentNode: null,
    children,
    get firstChild() { return children[0] || null; },
    get textContent() {
      if (children.length && !text) return children.map((c) => c.textContent).join('');
      return text;
    },
    set textContent(v) {
      text = String(v ?? '');
      children.length = 0;
    },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    appendChild(child) {
      child.parentNode = node;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    contains(target) {
      if (target === node) return true;
      return children.some((c) => c.contains(target));
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    click() {
      node.clicked = (node.clicked || 0) + 1;
      for (const fn of [...(listeners.get('click') || [])]) fn({ target: node, preventDefault() {} });
    },
    focus() { doc.activeElement = node; },
    blur() { if (doc.activeElement === node) doc.activeElement = null; },
    getBoundingClientRect() {
      if (node.id === 'btnMenu') return { top: 8, bottom: 44, left: 340, right: 378, width: 38, height: 36 };
      return { top: 100, bottom: 140, left: 20, right: 220, width: 200, height: 40 };
    },
  };
  return node;
}

function findAttr(root, attr, val) {
  for (const c of root.children || []) {
    if (c.getAttribute?.(attr) === val) return c;
    const hit = findAttr(c, attr, val);
    if (hit) return hit;
  }
  return null;
}

function findClass(root, cls) {
  for (const c of root.children || []) {
    if (String(c.className || '').split(/\s+/).includes(cls)) return c;
    const hit = findClass(c, cls);
    if (hit) return hit;
  }
  return null;
}

function findTag(root, tag) {
  const want = String(tag).toLowerCase();
  for (const c of root.children || []) {
    if (String(c.tagName || '').toLowerCase() === want) return c;
    const hit = findTag(c, tag);
    if (hit) return hit;
  }
  return null;
}

/* ---------------------------- 假 Canvas 夹具 ---------------------------- */

function makeFakeCanvasFactory({ pngBase64Size = 1200, jpgBase64Size = 400, throwOnDataUrlCall = null } = {}) {
  const created = [];
  let dataUrlCalls = 0;
  let peakLive = 0;

  const liveCount = () => created.filter((c) => Number(c.width) > 0 && Number(c.height) > 0).length;
  const sample = () => {
    const n = liveCount();
    if (n > peakLive) peakLive = n;
    return n;
  };

  const factory = (w = 0, h = 0) => {
    const ops = [];
    const ctx = {
      font: '',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      save: () => ops.push({ op: 'save' }),
      restore: () => ops.push({ op: 'restore' }),
      scale: (sx, sy) => ops.push({ op: 'scale', sx, sy }),
      fillRect: (x, y, rw, rh) => ops.push({ op: 'fillRect', x, y, w: rw, h: rh, fill: ctx.fillStyle }),
      beginPath: () => ops.push({ op: 'beginPath' }),
      roundRect: (x, y, rw, rh, r) => ops.push({ op: 'roundRect', x, y, w: rw, h: rh, r }),
      moveTo: () => {},
      lineTo: () => {},
      quadraticCurveTo: () => {},
      closePath: () => {},
      fill: () => ops.push({ op: 'fill', fill: ctx.fillStyle }),
      stroke: () => ops.push({ op: 'stroke', stroke: ctx.strokeStyle }),
      fillText: (str, x, y) => ops.push({ op: 'fillText', str, x, y }),
      drawImage: (img, x, y, dw, dh) => ops.push({ op: 'drawImage', img, x, y, w: dw, h: dh }),
      measureText: (str) => ({ width: String(str || '').length * 8 }),
    };
    const canvas = {
      width: w,
      height: h,
      ops,
      getContext: (kind) => (kind === '2d' ? ctx : null),
      toDataURL: (mime = 'image/png') => {
        dataUrlCalls += 1;
        sample();
        if (throwOnDataUrlCall != null && dataUrlCalls === throwOnDataUrlCall) {
          throw new Error('编码失败：假 Canvas');
        }
        const len = mime === 'image/jpeg' ? jpgBase64Size : pngBase64Size;
        const payload = 'A'.repeat(len - (len % 4));
        return `data:${mime};base64,${payload}`;
      },
    };
    created.push(canvas);
    sample();
    return canvas;
  };

  factory.created = created;
  Object.defineProperty(factory, 'peakLive', { get: () => peakLive });
  factory.liveCount = liveCount;
  return factory;
}

function pngStubResponse() {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  return {
    ok: true,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'image/png' : null) },
    async arrayBuffer() { return bytes.buffer; },
  };
}

function longEntries(count, { chars = 600, images = 0 } = {}) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    rows.push({
      id: String(i),
      role: i % 2 ? 'assistant' : 'user',
      content: `第 ${i + 1} 条：${'文'.repeat(chars)}`,
    });
  }
  for (let i = 0; i < images; i += 1) {
    rows.push({
      id: `img-${i}`,
      role: 'assistant',
      content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png', name: `p${i}.png` }],
    });
  }
  return rows;
}

/* ---------------------------- 1. Canvas 生命周期 ---------------------------- */

await t('多页渲染：Canvas 峰值不随页数增长，返回页不持有 Canvas', async () => {
  const factory = makeFakeCanvasFactory();
  const rendered = await renderSessionToCanvases(
    { title: '峰值压测', agentName: 'Hana', entries: longEntries(60, { chars: 700 }) },
    { createCanvas: factory, width: 480, scale: 1, maxHeight: 1600 },
  );

  assert.ok(rendered.totalPages >= 3, `期望至少 3 页，实际 ${rendered.totalPages}`);
  assert.ok(
    factory.peakLive <= 2,
    `同时在世的画布峰值应随单页而非页数增长，实际峰值 ${factory.peakLive}（页数 ${rendered.totalPages}）`,
  );
  assert.equal(factory.liveCount(), 0, '渲染完成后不应残留未归零的画布');
  for (const page of rendered.pages) {
    assert.equal('canvas' in page, false, '返回的页只应保留编码结果与尺寸，不再持有 Canvas');
    assert.ok(typeof page.dataUrl === 'string' && page.dataUrl.startsWith('data:image/'));
    assert.ok(page.width > 0 && page.height > 0);
    assert.ok(page.bytes > 0);
  }
});

await t('编码异常：同样释放当页与探测 Canvas，并抛出原始编码错误', async () => {
  const factory = makeFakeCanvasFactory({ throwOnDataUrlCall: 1 });
  await assert.rejects(
    () => renderSessionToCanvases(
      { title: '编码异常', entries: [{ id: '0', role: 'user', content: 'hi' }] },
      { createCanvas: factory },
    ),
    (err) => {
      assert.equal(err.message, '编码失败：假 Canvas');
      return true;
    },
  );
  assert.equal(factory.liveCount(), 0, '编码失败后画布尺寸必须归零');
});

/* ---------------------------- 2. 历史分页取消 ---------------------------- */

await t('fetchFullSession 把 signal 交给 api，await 后中止就不再续拉下一页', async () => {
  const controller = new AbortController();
  const inits = [];
  const api = async (url, init) => {
    inits.push(init);
    controller.abort();
    return { messages: [{ id: '400', role: 'user', content: '卡在首页' }], hasMore: true };
  };

  await assert.rejects(
    () => fetchFullSession({ api, session: { sessionId: 's-1' }, signal: controller.signal }),
    (err) => err.name === 'AbortError',
  );
  assert.equal(inits.length, 1, '取消后不得再发下一次历史请求');
  assert.ok(inits[0] && inits[0].signal, '历史请求 init 应携带 signal');
  assert.equal(inits[0].signal.aborted, true);
});

/* ---------------------------- 3. 图片与渲染取消 ---------------------------- */

await t('图片请求挂起时取消：取消不被降级 catch 吞掉，也不落成占位页', async () => {
  const controller = new AbortController();
  const factory = makeFakeCanvasFactory();
  const fetchInits = [];
  const hangingFetch = (url, init) => new Promise((resolve, reject) => {
    fetchInits.push(init);
    init?.signal?.addEventListener?.('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });

  const pending = renderSessionToCanvases(
    { title: '图片取消', entries: [{ id: '0', role: 'user', content: '[attached_image: /tmp/pic.png]' }] },
    { createCanvas: factory, fetchImpl: hangingFetch, loadImage: async () => ({ width: 10, height: 10 }), signal: controller.signal },
  );
  await tick();
  assert.equal(fetchInits.length, 1, '应发起一次图片请求');
  assert.ok(fetchInits[0] && fetchInits[0].signal, '图片请求应转发导出 signal');
  assert.equal(fetchInits[0].signal.aborted, false);

  controller.abort();
  await assert.rejects(pending, (err) => err.name === 'AbortError');
  assert.equal(fetchInits[0].signal.aborted, true);
  assert.equal(factory.liveCount(), 0, '取消后不应留下未释放的画布');
});

await t('图片解码等待期间取消：抛 AbortError 而不是画出占位胶囊', async () => {
  const controller = new AbortController();
  const factory = makeFakeCanvasFactory();
  let releaseImage;
  const gate = new Promise((resolve) => { releaseImage = resolve; });

  const pending = renderSessionToCanvases(
    {
      title: '解码取消',
      entries: [{ id: '0', role: 'assistant', content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'a.png' }] }],
    },
    {
      createCanvas: factory,
      loadImage: async () => {
        await gate;
        return { width: 320, height: 180 };
      },
      signal: controller.signal,
    },
  );

  await tick();
  controller.abort();
  releaseImage();
  await assert.rejects(pending, (err) => err.name === 'AbortError');
  assert.equal(factory.liveCount(), 0);
});

await t('分页渲染取消：中止后不再开始下一页，已绘制页也释放', async () => {
  const controller = new AbortController();
  const factory = makeFakeCanvasFactory();
  const pending = renderSessionToCanvases(
    { title: '渲染取消', entries: longEntries(60, { chars: 700 }) },
    {
      createCanvas: factory,
      width: 480,
      scale: 1,
      maxHeight: 1600,
      signal: controller.signal,
      onProgress: ({ current }) => {
        if (current === 1) controller.abort();
      },
    },
  );

  await assert.rejects(pending, (err) => err.name === 'AbortError');
  const pageCanvases = factory.created.length - 1; // 扣除探测 Canvas
  assert.equal(pageCanvases, 1, `取消后不应继续绘制后续页，实际绘制 ${pageCanvases} 页`);
  assert.equal(factory.liveCount(), 0, '取消后已绘制页也要释放');
});

/* ---------------------------- 4. 弹层清理与旧新竞态 ---------------------------- */

await t('关闭弹窗清理旧标题/提示/预览图，重开后只含新会话数据', async () => {
  const doc = makeFakeDoc();
  const menuBtn = doc.createElement('button');
  menuBtn.id = 'btnMenu';
  doc.body.appendChild(menuBtn);

  let session = { sessionId: 's-A', path: '/a.jsonl', title: '会话 A' };
  const wiring = createSessionExportWiring({
    menuBtn,
    getSession: () => session,
    api: async () => ({
      messages: [
        { id: '0', role: 'user', content: 'A 的问题' },
        { id: '1', role: 'assistant', content: [{ type: 'text', text: 'A 的回答' }] },
      ],
      hasMore: false,
    }),
    createCanvas: makeFakeCanvasFactory(),
    document: doc,
  });

  await wiring.openExport('image');
  const modal = doc.getElementById('exportModalOverlay');
  const body = findClass(modal, 'export-modal-body');
  const sub = findClass(modal, 'export-modal-sub');
  const hint = findClass(modal, 'export-modal-hint');
  const actions = findClass(modal, 'export-modal-actions');
  const thumb = findClass(body, 'export-image-thumb');

  assert.ok(body.children.length > 0, '打开后应有预览内容');
  assert.ok(sub.textContent.includes('会话 A'));
  assert.ok(thumb && String(thumb.src).startsWith('data:image/png'), '预览应带图片');

  assert.equal(wiring.closeModal(), true);
  assert.equal(wiring.isModalOpen(), false);
  assert.equal(body.children.length, 0, '关闭后预览 DOM 应清空');
  assert.equal(actions.children.length, 0, '关闭后操作区应清空');
  assert.equal(sub.textContent, '', '关闭后不应残留旧会话标题');
  assert.equal(hint.textContent, '', '关闭后不应残留状态提示');
  assert.equal(thumb.src, '', '关闭后应释放预览图的 dataURL 引用');

  session = { sessionId: 's-B', path: '/b.jsonl', title: '会话 B' };
  await wiring.openExport('image');
  assert.ok(sub.textContent.includes('会话 B'), '重开应显示当前会话');
  assert.ok(!sub.textContent.includes('会话 A'), '重开不得残留上一会话标题');
  assert.equal(hint.textContent, '共 1 页长图');
  assert.ok(body.children.length > 0);

  wiring.destroy();
  assert.equal(body.children.length, 0, 'destroy 也应清空预览 DOM');
});

await t('第一页历史挂起时关闭：立即中止请求，放行后不再续拉且不写旧内容', async () => {
  const doc = makeFakeDoc();
  const menuBtn = doc.createElement('button');
  menuBtn.id = 'btnMenu';
  doc.body.appendChild(menuBtn);

  const calls = [];
  const inits = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const api = async (url, init) => {
    calls.push(url);
    inits.push(init);
    if (calls.length === 1) await gate;
    return { messages: [{ id: '400', role: 'user', content: '第一页' }], hasMore: true };
  };

  const wiring = createSessionExportWiring({
    menuBtn,
    getSession: () => ({ sessionId: 's-1', path: '/s-1.jsonl', title: '挂起会话' }),
    api,
    createCanvas: makeFakeCanvasFactory(),
    document: doc,
  });

  const pending = wiring.openExport('markdown');
  await tick();
  assert.equal(calls.length, 1);
  const signal = inits[0]?.signal;
  assert.ok(signal, '历史请求应携带导出 signal');
  assert.equal(signal.aborted, false);

  wiring.closeModal();
  assert.equal(signal.aborted, true, '关闭弹窗应立即中止旧任务');

  release();
  assert.equal(await pending, false);
  assert.equal(calls.length, 1, '关闭后不得继续拉更早的历史页');

  const modal = doc.getElementById('exportModalOverlay');
  const body = findClass(modal, 'export-modal-body');
  assert.equal(body.children.length, 0);
  assert.equal(wiring.isModalOpen(), false);

  wiring.destroy();
});

await t('旧导出迟到完成不覆盖新弹窗，也不清掉新任务', async () => {
  const doc = makeFakeDoc();
  const menuBtn = doc.createElement('button');
  menuBtn.id = 'btnMenu';
  doc.body.appendChild(menuBtn);

  let session = { sessionId: 's-A', path: '/a.jsonl', title: '会话 A' };
  const inits = [];
  const calls = [];
  let releaseA;
  const gate = new Promise((resolve) => { releaseA = resolve; });
  const api = async (url, init) => {
    calls.push(url);
    inits.push(init);
    if (calls.length === 1) await gate;
    return {
      messages: [
        { id: '0', role: 'user', content: `第 ${calls.length} 次拉取` },
        { id: '1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      ],
      hasMore: false,
    };
  };

  const wiring = createSessionExportWiring({
    menuBtn,
    getSession: () => session,
    api,
    createCanvas: makeFakeCanvasFactory(),
    document: doc,
  });

  const pendingA = wiring.openExport('image');
  await tick();
  assert.equal(calls.length, 1);
  const signalA = inits[0]?.signal;
  assert.ok(signalA);

  wiring.closeModal();
  assert.equal(signalA.aborted, true);

  session = { sessionId: 's-B', path: '/b.jsonl', title: '会话 B' };
  assert.equal(await wiring.openExport('image'), true);

  const modal = doc.getElementById('exportModalOverlay');
  const sub = findClass(modal, 'export-modal-sub');
  const hint = findClass(modal, 'export-modal-hint');
  assert.ok(sub.textContent.includes('会话 B'));
  assert.equal(hint.textContent, '共 1 页长图');

  releaseA();
  await pendingA;
  assert.ok(sub.textContent.includes('会话 B'), '旧任务迟到完成不得覆盖新弹窗标题');
  assert.ok(!sub.textContent.includes('会话 A'));
  assert.equal(hint.textContent, '共 1 页长图', '旧任务不得改写新弹窗的状态提示');
  assert.ok(findAttr(modal, 'data-export-btn', 'save-images'), '新弹窗的保存按钮应仍在');

  wiring.destroy();
});

/* ---------------------------- 5. 保存取消 ---------------------------- */

await t('保存长图取消：已发出的原生保存不撤回，但不再开始下一页', async () => {
  const controller = new AbortController();
  const saved = [];
  const pages = [1, 2, 3].map((n) => ({
    pageNumber: n,
    totalPages: 3,
    mimeType: 'image/png',
    dataUrl: `data:image/png;base64,AAAA${n}`,
    width: 720,
    height: 1000,
    bytes: 8,
  }));

  const res = await exportSessionLongImages({
    sessionData: { title: '取消保存' },
    pages,
    signal: controller.signal,
    nativeBridge: {
      isAvailable: () => true,
      saveImage: async (_dataUrl, filename) => {
        saved.push(filename);
        controller.abort();
        return { ok: true };
      },
    },
  });

  assert.equal(saved.length, 1, '取消后不得再开始后续页保存');
  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(res.savedCount, 1);
  assert.equal(res.results.length, 1);
});

await t('保存长图开始前已取消：一页都不发', async () => {
  const controller = new AbortController();
  controller.abort();
  const saved = [];
  const res = await exportSessionLongImages({
    sessionData: { title: '预取消' },
    pages: [{ pageNumber: 1, totalPages: 1, mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA', width: 720, height: 1000, bytes: 8 }],
    signal: controller.signal,
    nativeBridge: {
      isAvailable: () => true,
      saveImage: async (_dataUrl, filename) => { saved.push(filename); return { ok: true }; },
    },
  });
  assert.equal(saved.length, 0);
  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(res.savedCount, 0);
});

await t('more_menu_opens_children_without_breaking_export', async () => {
  const doc = makeFakeDoc();
  const menuBtn = doc.createElement('button');
  menuBtn.id = 'btnMenu';
  doc.body.appendChild(menuBtn);

  let subOpenCount = 0;
  let debugOpenCount = 0;
  const apiCalls = [];

  const wiring = createSessionExportWiring({
    menuBtn,
    getSession: () => ({ sessionId: 'sess-exp-1', path: '/tmp/exp.jsonl', title: '导出会话' }),
    getAgentName: () => 'Hana',
    isDebug: () => true,
    onOpenDebug: () => { debugOpenCount += 1; },
    onOpenSubConversations: () => { subOpenCount += 1; },
    api: async (url) => {
      apiCalls.push(url);
      return { messages: [{ role: 'user', content: '你好' }], hasMore: false };
    },
    flash: () => {},
    document: doc,
  });

  // mount 幂等：只绑定一次 click，菜单点击不触发两次
  wiring.mount();
  wiring.mount();
  menuBtn.click();

  const popover = doc.getElementById('exportMenuPopover');
  assert.ok(popover && popover.hidden === false, '点更多按钮应打开菜单');
  const findAction = (name) => {
    const walk = (n) => {
      for (const c of n.children || []) {
        if (c.getAttribute?.('data-export-action') === name) return c;
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(popover);
  };

  const subBtn = findAction('sub-conversations');
  const mdBtn = findAction('markdown');
  const imgBtn = findAction('image');
  const dbgBtn = findAction('debug');
  assert.ok(subBtn, '应包含子对话入口');
  assert.equal(subBtn.textContent, '子对话');
  assert.ok(mdBtn, '原导出 Markdown 入口不变');
  assert.ok(imgBtn, '原导出长图入口不变');
  assert.ok(dbgBtn, '原调试日志入口不变');

  // 点「子对话」只触发一次回调并关闭菜单
  subBtn.click();
  assert.equal(subOpenCount, 1);
  assert.equal(popover.hidden, true);

  // 原调试日志入口照常工作
  menuBtn.click();
  findAction('debug').click();
  assert.equal(debugOpenCount, 1);

  // 原 Markdown 导出入口照常工作
  menuBtn.click();
  findAction('markdown').click();
  await tick(30);
  assert.ok(apiCalls.some((u) => u.includes('/api/sessions/messages')), '导出 Markdown 仍照常拉取消息');

  wiring.destroy();

  // 未注入 onOpenSubConversations 的旧调用方不显示子对话项
  const doc2 = makeFakeDoc();
  const btn2 = doc2.createElement('button');
  btn2.id = 'btnMenu';
  doc2.body.appendChild(btn2);
  const legacy = createSessionExportWiring({
    menuBtn: btn2,
    getSession: () => ({ sessionId: 'sess-legacy', path: '/tmp/legacy.jsonl' }),
    api: async () => ({ messages: [], hasMore: false }),
    document: doc2,
  });
  legacy.mount();
  btn2.click();
  const pop2 = doc2.getElementById('exportMenuPopover');
  const hasSubInLegacy = (function has(n) {
    for (const c of n?.children || []) {
      if (c.getAttribute?.('data-export-action') === 'sub-conversations') return true;
      if (has(c)) return true;
    }
    return false;
  })(pop2);
  assert.equal(hasSubInLegacy, false, '未传入回调时不应显示子对话入口');
  legacy.destroy();
});

if (bad > 0) process.exitCode = 1;
