/* tests/session_export.test.mjs — B6 会话导出（全量分页 + Markdown + 分页长图 + #btnMenu 接线）单测
 *
 * 跑法：node tests/session_export.test.mjs
 */

import assert from 'node:assert/strict';
import {
  ANDROID_CLIPBOARD_SAFE_BYTES,
  fetchFullSession,
  normalizeSessionEntries,
  formatSessionMarkdown,
  copySessionMarkdown,
  downloadSessionMarkdown,
  wrapCanvasText,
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
    console.log(`FAIL  ${name}\n      ${String(err && err.stack ? err.stack : err).split('\n').slice(0, 10).join('\n      ')}`);
  }
}

/* ---------------------------- 假 DOM / Canvas 夹具 ---------------------------- */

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

function makeFakeCanvasFactory({ pngBase64Size = 1200, jpgBase64Size = 400 } = {}) {
  const created = [];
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
        const len = mime === 'image/jpeg' ? jpgBase64Size : pngBase64Size;
        const payload = 'A'.repeat(len - (len % 4));
        return `data:${mime};base64,${payload}`;
      },
    };
    created.push(canvas);
    return canvas;
  };
  factory.created = created;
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

/* ---------------------------- 1. 独立全量分页拉取 ---------------------------- */

await t('fetchFullSession 按 _nc=1 首页 + before 向后翻页，返回时间正序并合并块与去重', async () => {
  const requests = [];
  const api = async (url) => {
    requests.push(url);
    const parsed = new URL(url, 'http://localhost');
    const before = parsed.searchParams.get('before');
    assert.equal(parsed.searchParams.get('limit'), '200');
    if (!before) {
      assert.equal(parsed.searchParams.get('_nc'), '1');
      return {
        messages: [
          { id: '2', role: 'user', content: '第二轮问题' },
          { id: '3', role: 'assistant', content: [{ type: 'text', text: '第二轮回答' }] },
        ],
        blocks: [{ type: 'file', afterIndex: 1, sourceIndex: 30, fileId: 'sf_2', label: 'out.md', ext: 'md', size: 512 }],
        hasMore: true,
      };
    }
    if (before === '2') {
      assert.equal(parsed.searchParams.get('_nc'), null);
      return {
        messages: [
          { id: '0', role: 'user', content: '第一轮问题' },
          { id: '1', role: 'assistant', content: [{ type: 'text', text: '第一轮回答' }] },
          // 重叠消息 id=2 必须被去重
          { id: '2', role: 'user', content: '第二轮问题' },
        ],
        blocks: [{ type: 'subagent', afterIndex: 1, sourceIndex: 10, taskId: 't1', taskTitle: '检索', streamStatus: 'done' }],
        hasMore: false,
      };
    }
    throw new Error(`unexpected before=${before}`);
  };

  const full = await fetchFullSession({
    api,
    session: { sessionId: 's-1', path: '/sessions/s-1.jsonl', title: '测试会话', agentName: 'Hana' },
  });

  assert.equal(requests.length, 2);
  assert.equal(full.pageCount, 2);
  assert.deepEqual(full.rawMessages.map((m) => m.id), ['0', '1', '2', '3']);
  assert.equal(full.entries.length, 6); // 4 messages + 2 anchored blocks
  assert.equal(full.entries[2].type, 'subagent');
  assert.equal(full.entries[5].type, 'file');
});

await t('fetchFullSession 游标不前进时安全中止，不死循环', async () => {
  let calls = 0;
  const api = async () => {
    calls += 1;
    return {
      messages: [{ id: '5', role: 'user', content: '卡住的页' }],
      hasMore: true,
    };
  };
  const full = await fetchFullSession({ api, session: { path: '/s.jsonl' } });
  assert.equal(calls, 2);
  assert.equal(full.rawMessages.length, 1);
});

/* ---------------------------- 2. Markdown 格式化与交付 ---------------------------- */

await t('formatSessionMarkdown 剥除 mood、合并连续助手轮、保留代码块并汇总工具与文件', () => {
  const entries = [
    { id: '0', role: 'user', timestamp: '2026-11-17T00:10:00Z', content: '请检查这段代码' },
    {
      id: '1',
      role: 'assistant',
      timestamp: '2026-11-17T00:10:05Z',
      content: [
        { type: 'thinking', thinking: '内部推理不默认展开' },
        { type: 'toolCall', name: 'app__repo__read_file_abc123' },
        { type: 'text', text: '<mood>Vibe: focused</mood>\n\n已查看，核心实现如下：\n```js\nconst ok = true;\n```' },
      ],
    },
    {
      id: '2',
      role: 'assistant',
      content: [{ type: 'text', text: '补充：请运行测试。' }],
    },
    { type: 'file', fileId: 'sf_9', label: 'report.pdf', ext: 'pdf', size: 2048 },
    { type: 'subagent', taskTitle: '代码审计', streamStatus: 'done', summary: '无高危项' },
  ];

  const md = formatSessionMarkdown({
    title: '架构审查',
    agentName: 'Hana',
    createdAt: '2026-11-17T00:10:00Z',
    entries,
  });

  assert.ok(md.startsWith('# 架构审查\n'));
  assert.ok(md.includes('## 你'));
  // 连续两条 assistant 应合并进同一个 ## Hana 标题下
  assert.equal(md.match(/## Hana/g)?.length, 1);
  assert.ok(!md.includes('<mood>'));
  assert.ok(!md.includes('Vibe: focused'));
  assert.ok(md.includes('```js\nconst ok = true;\n```'));
  assert.ok(md.includes('工具调用：repo read file'));
  assert.ok(md.includes('附件文件：report.pdf'));
  assert.ok(md.includes('分身任务：代码审计（done） — 无高危项'));
});

await t('copySessionMarkdown 在 Android 壳超过 900KB 时拦截并给出友好警告', async () => {
  const huge = 'a'.repeat(ANDROID_CLIPBOARD_SAFE_BYTES + 1024);
  const flashes = [];
  let copyCalled = 0;

  const res = await copySessionMarkdown(huge, {
    nativeBridge: { isAvailable: () => true },
    copyText: async () => { copyCalled += 1; return { ok: true }; },
    flash: (msg, opts) => flashes.push({ msg, opts }),
  });

  assert.equal(res.ok, false);
  assert.equal(res.code, 'too-large');
  assert.equal(copyCalled, 0, 'Android 壳超 900KB 不应冒着 Binder 崩溃去写剪贴板');
  assert.equal(flashes.length, 1);
  assert.ok(flashes[0].msg.includes('900 KB'));
});

await t('downloadSessionMarkdown 在浏览器下触发 <a download>，在 Android 壳下禁止 blob 下载', () => {
  const doc = makeFakeDoc();
  const flashes = [];
  const shellRes = downloadSessionMarkdown('# hello', {
    nativeBridge: { isAvailable: () => true },
    document: doc,
    flash: (msg) => flashes.push(msg),
  });
  assert.equal(shellRes.ok, false);
  assert.equal(shellRes.code, 'shell-unsupported');
  assert.equal(doc.body.children.length, 0);

  const revoked = [];
  const origBlob = globalThis.Blob;
  globalThis.Blob = class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } };
  try {
    let clickedAnchor = null;
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const node = origCreate(tag);
      if (tag === 'a') clickedAnchor = node;
      return node;
    };
    const browserRes = downloadSessionMarkdown('# hello', {
      title: '测试/导出:对话',
      nativeBridge: { isAvailable: () => false },
      document: doc,
      flash: (msg) => flashes.push(msg),
      URLImpl: {
        createObjectURL: () => 'blob:http://localhost/123',
        revokeObjectURL: (u) => revoked.push(u),
      },
    });
    assert.equal(browserRes.ok, true);
    assert.equal(browserRes.filename, '测试-导出-对话.md');
    assert.equal(clickedAnchor.download, '测试-导出-对话.md');
    assert.equal(clickedAnchor.clicked, 1);
  } finally {
    globalThis.Blob = origBlob;
  }
});

/* ---------------------------- 3. Canvas 2D 长图分页、换行与导出 ---------------------------- */

await t('wrapCanvasText 支持英文整词折行与 CJK 逐字折行', () => {
  const measure = (s) => s.length * 10;
  const lines = wrapCanvasText('Hello world 你好世界测试文本', 100, measure);
  assert.ok(lines.length >= 2);
  for (const ln of lines) {
    assert.ok(measure(ln) <= 100, `行超宽: ${ln}`);
  }
  assert.equal(lines[0], 'Hello');
});

await t('renderSessionToCanvases 自动分页保持每页 < 11000px、体积 <= 8MB，并加载缩略图与深色主题', async () => {
  const canvasFactory = makeFakeCanvasFactory({ pngBase64Size: 1600, jpgBase64Size: 400 });
  const entries = [];
  for (let i = 0; i < 40; i += 1) {
    entries.push({ id: String(i * 2), role: 'user', content: `第 ${i + 1} 个问题：请分析一下这里的并发分页策略与边界条件。` });
    entries.push({
      id: String(i * 2 + 1),
      role: 'assistant',
      content: [
        { type: 'text', text: `<mood>calm</mood>第 ${i + 1} 条回答：这是一段较长的中文与 English 混合说明，用来触发多页拆分。` },
        ...(i === 0 ? [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'first.png' }] : []),
      ],
    });
  }
  // 再加一条 /gw/file 外链图验证 fetchImpl -> imageSourceToDataUrl
  entries.push({
    id: '900',
    role: 'user',
    content: '[attached_image: /tmp/pic.png]',
  });

  const fetchedUrls = [];
  const rendered = await renderSessionToCanvases(
    { title: '长对话压测', agentName: 'Hana', entries },
    {
      createCanvas: canvasFactory,
      fetchImpl: async (url) => { fetchedUrls.push(url); return pngStubResponse(); },
      loadImage: async () => ({ width: 320, height: 180 }),
      theme: 'dark',
      // 用较小 maxHeight 在单测里明确触发多页拆分
      maxHeight: 2400,
    },
  );

  assert.ok(rendered.totalPages >= 2, `期望至少拆成 2 页，实际 ${rendered.totalPages}`);
  assert.ok(fetchedUrls.some((u) => u.startsWith('/gw/file/')), '应通过 imageSourceToDataUrl 拉取同源图片');
  for (const page of rendered.pages) {
    assert.ok(page.height <= 10800 && page.height < 11000, `页高越界: ${page.height}`);
    assert.ok(page.bytes <= 8 * 1024 * 1024, `页体积越界: ${page.bytes}`);
  }
  // 深色背景 #171310 检查：页对象不再持有 Canvas，从夹具创建过的画布看真实绘图
  const paintedCanvases = canvasFactory.created.filter((c) => c.ops.some((o) => o.op === 'fillRect'));
  assert.ok(paintedCanvases.length > 0, '应至少有一张实际绘制的页面画布');
  const firstFill = paintedCanvases[0].ops.find((o) => o.op === 'fillRect');
  assert.equal(firstFill.fill, '#171310');
  // 图片确实画上了 canvas
  const hasDrawImage = paintedCanvases.some((c) => c.ops.some((o) => o.op === 'drawImage'));
  assert.equal(hasDrawImage, true);
});

await t('renderSessionToCanvases 当 PNG 超出 maxPageBytes 时自动退回 JPEG 压缩', async () => {
  // PNG 设为 9MB（超出 8MB 预算），JPEG 设为 1KB
  const bigPngChars = 12 * 1024 * 1024;
  const canvasFactory = makeFakeCanvasFactory({ pngBase64Size: bigPngChars, jpgBase64Size: 1024 });
  const rendered = await renderSessionToCanvases(
    { title: '大图回退', agentName: 'Hana', entries: [{ id: '0', role: 'user', content: 'hi' }] },
    { createCanvas: canvasFactory, maxPageBytes: 8 * 1024 * 1024 },
  );
  assert.equal(rendered.pages[0].mimeType, 'image/jpeg');
  assert.ok(rendered.pages[0].bytes <= 8 * 1024 * 1024);
});

await t('exportSessionLongImages 在 APK 走 nativeBridge.saveImage，在浏览器走 <a download>', async () => {
  const savedBridge = [];
  const fakePages = [
    { pageNumber: 1, totalPages: 2, mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA', width: 1440, height: 2000, bytes: 3 },
    { pageNumber: 2, totalPages: 2, mimeType: 'image/png', dataUrl: 'data:image/png;base64,BBBB', width: 1440, height: 1500, bytes: 3 },
  ];
  const progress = [];
  const apkRes = await exportSessionLongImages({
    sessionData: { title: '工作总结' },
    pages: fakePages,
    nativeBridge: {
      isAvailable: () => true,
      saveImage: async (dataUrl, filename) => {
        savedBridge.push({ dataUrl, filename });
        return { ok: true, uri: 'content://media/1' };
      },
    },
    onProgress: (p) => progress.push(p),
  });
  assert.equal(apkRes.ok, true);
  assert.equal(apkRes.savedCount, 2);
  assert.equal(savedBridge.length, 2);
  assert.ok(savedBridge[0].filename.endsWith('-p1.png'));
  assert.ok(savedBridge[1].filename.endsWith('-p2.png'));
  assert.equal(progress.length, 2);

  // 浏览器端走 <a download>
  const doc = makeFakeDoc();
  const anchors = [];
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const n = origCreate(tag);
    if (tag === 'a') anchors.push(n);
    return n;
  };
  const webRes = await exportSessionLongImages({
    sessionData: { title: '工作总结' },
    pages: fakePages,
    nativeBridge: { isAvailable: () => false },
    document: doc,
  });
  assert.equal(webRes.ok, true);
  assert.equal(anchors.length, 2);
  assert.equal(anchors[0].clicked, 1);
});

/* ---------------------------- 4. #btnMenu 菜单与预览弹层接线 ---------------------------- */

await t('createSessionExportWiring 接入 #btnMenu：Debug 控制调试日志显隐，APK 隐藏 .md 下载，支持导出预览与 back()', async () => {
  const doc = makeFakeDoc();
  const menuBtn = doc.createElement('button');
  menuBtn.id = 'btnMenu';
  menuBtn.hidden = true;
  doc.body.appendChild(menuBtn);

  let debugFlag = false;
  let debugOpened = 0;
  let inShell = false;
  const copied = [];
  const savedImages = [];

  const api = async () => ({
    messages: [
      { id: '0', role: 'user', content: '整理会议纪要' },
      { id: '1', role: 'assistant', content: [{ type: 'text', text: '<mood>happy</mood>好的，纪要如下。' }] },
    ],
    hasMore: false,
  });

  const wiring = createSessionExportWiring({
    menuBtn,
    getSession: () => ({ sessionId: 's-9', path: '/s-9.jsonl', title: '周会纪要' }),
    getAgentName: () => 'Hana',
    isDebug: () => debugFlag,
    onOpenDebug: () => { debugOpened += 1; },
    api,
    nativeBridge: {
      isAvailable: () => inShell,
      saveImage: async (dataUrl, filename) => {
        savedImages.push({ dataUrl, filename });
        return { ok: true };
      },
    },
    copyText: async (txt) => { copied.push(txt); return { ok: true }; },
    createCanvas: makeFakeCanvasFactory(),
    document: doc,
  });

  assert.equal(menuBtn.hidden, false, '挂载后应显露 #btnMenu');

  // 非 Debug：只有 导出 Markdown + 导出长图
  menuBtn.click();
  assert.equal(wiring.isMenuOpen(), true);
  const popRoot = doc.getElementById('exportMenuPopover');
  const menuTexts = [...popRoot.children[1].children].map((n) => n.textContent).filter(Boolean);
  assert.deepEqual(menuTexts, ['导出 Markdown', '导出长图']);

  // 开启 Debug 后重新打开：出现「调试日志」并可触发 onOpenDebug
  debugFlag = true;
  wiring.closeMenu();
  menuBtn.click();
  const debugTexts = [...popRoot.children[1].children].map((n) => n.textContent).filter(Boolean);
  assert.deepEqual(debugTexts, ['导出 Markdown', '导出长图', '调试日志']);
  const debugItem = popRoot.children[1].children.find((n) => n.getAttribute('data-export-action') === 'debug');
  debugItem.click();
  assert.equal(debugOpened, 1);
  assert.equal(wiring.isMenuOpen(), false);

  // 点「导出 Markdown」（非 APK）：显示 复制 Markdown 与 下载 .md
  menuBtn.click();
  const mdItem = popRoot.children[1].children.find((n) => n.getAttribute('data-export-action') === 'markdown');
  mdItem.click();
  // 等待异步拉取渲染完成
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(wiring.isModalOpen(), true);
  const modal = doc.getElementById('exportModalOverlay');
  const findAttr = (root, attr, val) => {
    for (const c of root.children || []) {
      if (c.getAttribute?.(attr) === val) return c;
      const hit = findAttr(c, attr, val);
      if (hit) return hit;
    }
    return null;
  };
  const copyBtn = findAttr(modal, 'data-export-btn', 'copy');
  const dlBtn = findAttr(modal, 'data-export-btn', 'download');
  assert.ok(copyBtn, '应有复制按钮');
  assert.ok(dlBtn, '非 APK 应有下载 .md 按钮');
  copyBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(copied.length, 1);
  assert.ok(copied[0].includes('# 周会纪要'));
  assert.ok(!copied[0].includes('<mood>'));

  // back() 消费弹层关闭
  assert.equal(wiring.back(), true);
  assert.equal(wiring.isModalOpen(), false);
  assert.equal(wiring.back(), false);

  // APK 环境下：隐藏 下载 .md，导出长图走 nativeBridge.saveImage
  inShell = true;
  await wiring.openExport('markdown');
  assert.equal(findAttr(modal, 'data-export-btn', 'download'), null, 'APK 下不应显示下载 .md 按钮');

  await wiring.openExport('image');
  const saveImgBtn = findAttr(modal, 'data-export-btn', 'save-images');
  assert.ok(saveImgBtn, '应有保存长图按钮');
  saveImgBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(savedImages.length, 1);

  wiring.destroy();
});

await t('createSessionExportWiring 保存长图跨会话关窗竞态：旧保存迟到不阻塞新会话且不污染新弹层提示', async () => {
  const doc = makeFakeDoc();
  const menuBtn = doc.createElement('button');
  menuBtn.id = 'btnMenu';
  doc.body.appendChild(menuBtn);

  let currentSession = { sessionId: 's-A', path: '/a.jsonl', title: '会话 A' };
  const flashes = [];
  const pendingSaves = [];

  const wiring = createSessionExportWiring({
    menuBtn,
    getSession: () => currentSession,
    getAgentName: () => 'Hana',
    api: async () => ({
      messages: [
        { id: '0', role: 'user', content: 'hi' },
        { id: '1', role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      ],
      hasMore: false,
    }),
    flash: (msg) => flashes.push(msg),
    nativeBridge: {
      isAvailable: () => true,
      saveImage: (_dataUrl, filename) => new Promise((resolve) => {
        pendingSaves.push({ filename, resolve });
      }),
    },
    createCanvas: makeFakeCanvasFactory(),
    document: doc,
  });

  const findAttr = (root, attr, val) => {
    for (const c of root.children || []) {
      if (c.getAttribute?.(attr) === val) return c;
      const hit = findAttr(c, attr, val);
      if (hit) return hit;
    }
    return null;
  };
  const findClass = (root, cls) => {
    for (const c of root.children || []) {
      if (String(c.className || '').split(/\s+/).includes(cls)) return c;
      const hit = findClass(c, cls);
      if (hit) return hit;
    }
    return null;
  };

  await wiring.openExport('image');
  const modal = doc.getElementById('exportModalOverlay');
  const saveBtnA = findAttr(modal, 'data-export-btn', 'save-images');
  saveBtnA.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingSaves.length, 1);

  // 关闭弹窗并切到会话 B 再打开长图导出
  wiring.closeModal();
  currentSession = { sessionId: 's-B', path: '/b.jsonl', title: '会话 B' };
  await wiring.openExport('image');
  const hintB = findClass(modal, 'export-modal-hint');
  const saveBtnB = findAttr(modal, 'data-export-btn', 'save-images');
  assert.equal(hintB.textContent, '共 1 页长图');

  // 旧的 A 保存迟到完成：既不能改写 B 的提示/按钮，也不能阻断 B 自己发起保存
  pendingSaves[0].resolve({ ok: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(hintB.textContent, '共 1 页长图', 'A 迟到完成不应覆盖 B 的提示');
  assert.equal(flashes.length, 0, 'A 迟到完成不应在 B 页面弹 toast');

  saveBtnB.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingSaves.length, 2, 'B 点击保存不应被 A 在途保存卡住');
  pendingSaves[1].resolve({ ok: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(hintB.textContent, '已完成 1 页长图导出');

  wiring.destroy();
});

await t('fetchFullSession 达到 maxPages 分页上限时明确标记 truncated 并写入提示', async () => {
  const api = async (url) => {
    const u = new URL(url, 'http://localhost');
    const before = u.searchParams.get('before');
    if (!before) {
      return {
        messages: [{ id: '10', role: 'user', content: '最新页' }],
        blocks: [],
        hasMore: true,
      };
    }
    return {
      messages: [{ id: '5', role: 'assistant', content: '上一页' }],
      blocks: [],
      hasMore: true,
    };
  };
  const fetched = await fetchFullSession({
    api,
    session: { sessionId: 's-trunc', path: '/trunc.jsonl', title: '超长对话' },
    maxPages: 2,
  });
  assert.equal(fetched.truncated, true, 'hasMore 仍为 true 时达到 maxPages 必须标记 truncated=true');
  assert.equal(fetched.truncatedReason, 'max-pages');
  const md = formatSessionMarkdown(fetched);
  assert.match(md, /部分导出（已截断，仅最近 2 页）/);
  assert.match(md, /已达到单次导出页数上限/);
});

await t('wrapCanvasText 遵守中文避头点，不让句号等标点孤立出现在下一行行首', async () => {
  const { wrapCanvasText } = await import('../web/session-export.js');
  // 假定每字宽 10px，maxWidth = 60px（每行最多 6 字）：第 7 个字符刚好是「。」
  const lines = wrapCanvasText('这是给我看的。', 60, (s) => Array.from(s).length * 10);
  assert.deepEqual(lines, ['这是给我看', '的。']);
});

if (bad > 0) process.exitCode = 1;
