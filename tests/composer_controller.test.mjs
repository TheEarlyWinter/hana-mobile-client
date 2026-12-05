/* tests/composer_controller.test.mjs
 *
 * web/composer-controller.js 单元测试：
 * 覆盖 composer.back() 契约：
 * 1. sheet 打开时（主页或聊天页目标）：关 sheet 并返回 true；
 * 2. sheet 已关闭时：返回 false；
 * 3. 关闭 sheet 时不清已选附件（S.attach / S.homeAttach）、不丢输入草稿（input / homeInput）；
 * 4. 不触发发送、不触发系统文件选择（pickCamera / pickGallery click）；
 * 5. 再次调用 back() 返回 false。
 *
 * 另覆盖附件面板的「拍照」直拍入口：点拍照只触发 pickCamera（capture 属性让
 * WebView 的 isCaptureEnabled() 生效、壳侧直拉相机），照片经 change 走与相册
 * 完全相同的 addFiles 管线进附件托盘；相册/文档入口不受影响。
 */

import assert from 'node:assert/strict';
import { createComposer } from '../web/composer-controller.js';

let bad = 0;
const pendingTests = [];
function t(name, fn) {
  pendingTests.push(async () => {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (err) {
      bad += 1;
      console.log(`FAIL  ${name}\n      ${err.message}`);
    }
  });
}

function makeMockElement(id = '') {
  const listeners = {};
  return {
    id,
    hidden: true,
    value: '',
    disabled: false,
    clicked: 0,
    click() {
      this.clicked += 1;
      (listeners['click'] || []).forEach((f) => f({ target: this }));
    },
    addEventListener(evt, fn) {
      (listeners[evt] = listeners[evt] || []).push(fn);
    },
    dispatchEvent(evt, data) {
      (listeners[evt] || []).forEach((f) => f({ target: this, ...data }));
    },
    style: {},
    querySelector() { return null; },
    // renderAttachBar 往托盘条上挂 chip 用；mock 环境里不需要真挂载。
    appendChild(child) { return child; },
    classList: {
      add() {},
      remove() {},
      contains() { return false; },
    },
  };
}

function setupComposer(initialState = {}, options = {}) {
  const elements = {};
  const getElement = (id) => {
    if (!elements[id]) elements[id] = makeMockElement(id);
    return elements[id];
  };

  const state = {
    attach: [],
    homeAttach: [],
    busy: false,
    sending: false,
    wsReady: true,
    session: { path: 'session/path', sessionId: 'session-id' },
    sentInputs: new Set(),
    ...initialState,
  };

  const rendered = [];
  const frames = [];
  let waits = 0;
  const renderer = {
    scrollToBottom() {},
    appendUser: (...args) => rendered.push(args),
    appendSystem() {},
    clearStats() {},
  };

  const sockets = {
    send(frame) { frames.push(frame); return options.sendResult === undefined ? true : options.sendResult; },
    drop() {},
  };

  const streamState = {};
  const flash = () => {};
  const waitForReady = async () => {
    waits += 1;
    return options.waitForReady ? options.waitForReady() : true;
  };
  const autoGrow = () => {};

  const composer = createComposer({
    state,
    getElement,
    renderer,
    sockets,
    streamState,
    flash,
    waitForReady,
    autoGrow,
    captureQuote: options.captureQuote,
    consumeQuote: options.consumeQuote,
    prepareOutgoingText: options.prepareOutgoingText,
    api: options.api,
    openImageViewer: options.openImageViewer,
    onHaptic: options.onHaptic,
  });

  return { composer, state, elements, getElement, frames, rendered, get waits() { return waits; } };
}

t('composer 暴露 back() 方法', () => {
  const { composer } = setupComposer();
  assert.equal(typeof composer.back, 'function', 'composer 必须导出 back 方法');
});

t('sheet 关闭时调用 back() 返回 false', () => {
  const { composer, getElement } = setupComposer();
  getElement('attachSheet').hidden = true;
  assert.equal(composer.back(), false, 'sheet 关闭时 back() 必须返回 false');
});

t('聊天页 sheet 打开后调用 back()：关闭 sheet 且返回 true，保留附件与输入草稿', () => {
  const { composer, state, getElement } = setupComposer({
    attach: [{ name: 'chat.png', base64: 'abc' }],
  });
  const sheet = getElement('attachSheet');
  const input = getElement('input');
  const pickCamera = getElement('pickCamera');
  const pickGallery = getElement('pickGallery');

  input.value = '保留的草稿文本';
  composer.openAttachSheet(true, 'chat');
  assert.equal(sheet.hidden, false, 'openAttachSheet 后 sheet 应当可见');

  const handled = composer.back();
  assert.equal(handled, true, 'sheet 打开时 back() 必须返回 true');
  assert.equal(sheet.hidden, true, 'back() 必须把 sheet.hidden 置为 true');

  // 严格核验副作用边界：
  assert.equal(input.value, '保留的草稿文本', 'back() 不得清空聊天输入草稿');
  assert.deepEqual(state.attach, [{ name: 'chat.png', base64: 'abc' }], 'back() 不得清空已选附件');
  assert.equal(pickCamera.clicked, 0, '不得触发拍照调用');
  assert.equal(pickGallery.clicked, 0, '不得触发相册选择');
  assert.equal(state.sending, false, '不得触发消息发送');

  // 再次调用返回 false
  assert.equal(composer.back(), false, '已关闭后再次调用 back() 必须返回 false');
});

t('主页 sheet 打开后调用 back()：关闭 sheet 且返回 true，保留主页草稿与附件', () => {
  const { composer, state, getElement } = setupComposer({
    homeAttach: [{ name: 'home.png', base64: 'xyz' }],
  });
  const sheet = getElement('attachSheet');
  const homeInput = getElement('homeInput');
  homeInput.value = '主页保留草稿';

  composer.openAttachSheet(true, 'home');
  assert.equal(sheet.hidden, false);

  const handled = composer.back();
  assert.equal(handled, true);
  assert.equal(sheet.hidden, true);

  assert.equal(homeInput.value, '主页保留草稿', '不得清空主页草稿');
  assert.deepEqual(state.homeAttach, [{ name: 'home.png', base64: 'xyz' }], '不得清空主页已选附件');

  assert.equal(composer.back(), false);
});

async function at(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

await at('sendPrepared 共享发送管线但不改普通草稿、附件或引用', async () => {
  let captured = 0;
  let consumed = 0;
  const attachment = { id: 'ordinary-file', kind: 'file', name: 'keep.pdf', fileId: 'sf-keep', base64: 'file' };
  const setup = setupComposer({
    attach: [attachment],
  }, {
    captureQuote: () => { captured += 1; return 8; },
    consumeQuote: () => { consumed += 1; },
  });
  const { composer, state, getElement, frames, rendered } = setup;
  getElement('input').value = '普通草稿必须保留';
  state.busy = false;
  const feed = { itemId: 'fi_0123456789ABCDEFGHJKMNPQRS', revision: 3, title: '冻结标题' };
  const result = await composer.sendPrepared({ text: '关于这条日报', feed, isCurrent: () => true });

  assert.deepEqual(result, { frameWritten: true, committed: true, inputId: frames[0].inputId });
  assert.equal(setup.waits, 1, 'prepared 只走一次现有 WS ready wait');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].feedItemId, feed.itemId);
  assert.equal(frames[0].feedRevision, 3);
  assert.deepEqual(state.attach, [attachment], '不得消费普通附件');
  assert.equal(getElement('input').value, '普通草稿必须保留', '不得清普通聊天草稿');
  assert.equal(captured, 0, '不得捕获普通引用');
  assert.equal(consumed, 0, '不得消费普通引用');
  assert.equal(rendered.length, 1, '本地消息仍正常登记');
  assert.equal(rendered[0][0], '关于这条日报');
  assert.deepEqual(rendered[0][1], []);
  assert.deepEqual(rendered[0][2], []);
  assert.equal(state.sentInputs.has(result.inputId), true);
  assert.equal(state.busy, true);
});

await at('sendPrepared 写帧失败保留普通输入和附件且返回明确未发送结果', async () => {
  const attachment = { id: 'ordinary-image', name: 'keep.png', mimeType: 'image/png', base64: 'AAAA' };
  const { composer, state, getElement, frames } = setupComposer({ attach: [attachment] }, { sendResult: false });
  getElement('input').value = '保留';
  const result = await composer.sendPrepared({
    text: '日报问题',
    feed: { itemId: 'fi_0123456789ABCDEFGHJKMNPQRS', revision: 1 },
    isCurrent: () => true,
  });
  assert.equal(result.frameWritten, false);
  assert.equal(result.committed, false);
  assert.ok(result.error instanceof Error);
  assert.equal(frames.length, 1);
  assert.equal(getElement('input').value, '保留');
  assert.deepEqual(state.attach, [attachment]);
  assert.equal(state.sentInputs.size, 0);
});

await at('文件上传等待期间引用与正文同一 tick 快照，成功后只消费发起时的引用', async () => {
  const previousDocument = globalThis.document;
  const previousFileReader = globalThis.FileReader;
  const makeNode = (tag) => ({
    tagName: tag,
    children: [],
    className: '',
    textContent: '',
    appendChild(child) { this.children.push(child); return child; },
    addEventListener() {},
    setAttribute() {},
  });
  globalThis.document = { createElement: makeNode };
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = 'data:application/pdf;base64,UEZERg==';
      this.onload();
    }
  };

  let quoteText = '引用旧版';
  let quoteToken = 1;
  const captured = [];
  const consumed = [];
  let resolveUpload;
  let markUploadStarted;
  const uploadStarted = new Promise((resolve) => { markUploadStarted = resolve; });
  const uploadResult = new Promise((resolve) => { resolveUpload = resolve; });
  try {
    const file = { name: 'quote.pdf', type: 'application/pdf', size: 4 };
    const attachment = { id: 'quote-file', kind: 'file', name: file.name, mimeType: file.type, file, base64: 'file' };
    const { composer, getElement, frames } = setupComposer({ attach: [attachment] }, {
      api: async (path) => {
        assert.equal(path, '/api/upload-blob');
        markUploadStarted();
        return uploadResult;
      },
      prepareOutgoingText: (text) => `${quoteText}\\n${text}`,
      captureQuote: () => { captured.push(quoteToken); return quoteToken; },
      consumeQuote: (token) => consumed.push(token),
    });
    getElement('input').value = '发送时正文';

    const sending = composer.sendMessage();
    await uploadStarted;
    assert.deepEqual(captured, [1], '点击发送时就要捕获引用版本');

    quoteText = '引用新版本';
    quoteToken = 2;
    getElement('input').value = '上传期间的新草稿';
    resolveUpload({ uploads: [{ fileId: 'sf-quote', name: file.name, mime: file.type }] });
    await sending;

    assert.equal(frames.length, 1);
    assert.equal(frames[0].text, '引用旧版\\n发送时正文', '写帧正文必须与发起时的引用配对');
    assert.deepEqual(consumed, [1], '不得消费上传期间新选的引用');
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousFileReader === undefined) delete globalThis.FileReader;
    else globalThis.FileReader = previousFileReader;
  }
});

/* ---- 拍照直拍入口回归：壳侧 MainActivity.launchFileChooser 依赖
 * <input capture> 触发的 isCaptureEnabled() 才会直拉相机，
 * 这里锁住「点拍照 → 只触发 pickCamera → change 走同一 addFiles 管线」的前端链路。 */

t('附件面板点「拍照」只触发 pickCamera，不碰相册与文档入口', () => {
  const { composer, getElement } = setupComposer();
  const sheet = getElement('attachSheet');
  composer.openAttachSheet(true, 'chat');
  assert.equal(sheet.hidden, false);

  sheet.dispatchEvent('click', {
    target: { closest: () => ({ dataset: { act: 'camera' } }) },
  });

  assert.equal(sheet.hidden, true, '选完来源要收起面板');
  assert.equal(getElement('pickCamera').clicked, 1, '「拍照」必须触发 pickCamera（capture 直拍入口）');
  assert.equal(getElement('pickGallery').clicked, 0, '拍照不得误触相册入口');
  assert.equal(getElement('pickDocument').clicked, 0, '拍照不得误触文档入口');
});

t('附件面板点「从相册选」只触发 pickGallery，拍照入口并存不受影响', () => {
  const { composer, getElement } = setupComposer();
  const sheet = getElement('attachSheet');
  composer.openAttachSheet(true, 'chat');

  sheet.dispatchEvent('click', {
    target: { closest: () => ({ dataset: { act: 'gallery' } }) },
  });

  assert.equal(sheet.hidden, true);
  assert.equal(getElement('pickGallery').clicked, 1, '「从相册选」必须触发 pickGallery');
  assert.equal(getElement('pickCamera').clicked, 0, '相册入口不得误触拍照');
  assert.equal(getElement('pickDocument').clicked, 0, '相册入口不得误触文档入口');
});

t('pickCamera 的 change 把照片按图片占位送进聊天附件托盘（与相册同一管线）', () => {
  // renderAttachBar 会建 DOM；Node 环境没有 document，给一个只覆盖用到的最小 stub。
  if (!globalThis.document) {
    globalThis.document = {
      createElement: (tag) => ({
        tagName: tag,
        children: [],
        className: '',
        textContent: '',
        title: '',
        appendChild(child) { this.children.push(child); return child; },
        setAttribute() {},
        addEventListener() {},
      }),
    };
  }
  const { state, getElement } = setupComposer({ attachSeq: 0 });
  const shot = { name: 'shot.jpg', type: 'image/jpeg', size: 2048 };
  const pickCamera = getElement('pickCamera');
  pickCamera.files = [shot];

  pickCamera.dispatchEvent('change');

  // addFiles 先同步预留槽位，再进入异步压缩；这里断言同步占位已进托盘。
  // 后续 prepareImage 在 Node 里会失败并把占位移除，不影响这个同步断言。
  assert.equal(state.attach.length, 1, '拍完的照片应立即占住附件位');
  assert.equal(state.attach[0].name, 'shot.jpg');
  assert.equal(state.attach[0].pending, true, '压缩完成前是 pending 占位');
  assert.equal(state.attach[0].file, shot, '原始 File 留到发送时再读');
});

t('托盘缩略图支持点击放大查看，文件上传百分比与触觉反馈接线正确', async () => {
  const prevDoc = globalThis.document;
  const makeNode = (tag) => {
    const ls = {};
    const node = {
      tagName: tag,
      children: [],
      className: '',
      textContent: '',
      title: '',
      innerHTML: '',
      hidden: false,
      style: {},
      appendChild(child) { this.children.push(child); return child; },
      setAttribute() {},
      addEventListener(evt, fn) { (ls[evt] = ls[evt] || []).push(fn); },
      dispatchEvent(evt, data) { (ls[evt] || []).forEach((f) => f({ target: node, ...data })); },
      click() { this.dispatchEvent('click'); },
    };
    return node;
  };
  globalThis.document = { createElement: makeNode };
  try {
    const opened = [];
    const haptics = [];
    const { composer, state, elements, getElement } = setupComposer({
      attach: [
        { id: 'img-1', name: 'a.jpg', mimeType: 'image/jpeg', previewUrl: 'data:image/jpeg;base64,AAA', base64: 'AAA' },
        { id: 'doc-1', name: 'doc.pdf', kind: 'file', mimeType: 'application/pdf', fileId: 'f1', base64: 'file', uploading: true, uploadProgress: 64, bytes: 2048 },
        { id: 'img-2', name: 'b.png', mimeType: 'image/png', previewUrl: 'data:image/png;base64,BBB', base64: 'BBB' },
      ],
    }, {
      openImageViewer: (items, index) => opened.push({ items, index }),
      onHaptic: (kind) => haptics.push(kind),
    });

    const bar = makeNode('div');
    elements.attachBar = bar;
    composer.renderAttachBar('chat');
    const imgs = [];
    const collect = (n) => {
      if (n.tagName === 'img') imgs.push(n);
      for (const c of n.children || []) collect(c);
    };
    collect(bar);
    assert.equal(imgs.length, 2, '两张图应渲染出来');
    imgs[1].click();
    assert.equal(opened.length, 1);
    assert.equal(opened[0].index, 1, '点第二张图应打开 index=1');
    assert.equal(opened[0].items.length, 2);

    const txtDump = JSON.stringify(bar);
    assert.ok(txtDump.includes('上传中 64%'), `文件芯片应显示真实百分比：${txtDump}`);

    getElement('input').value = '发个消息';
    getElement('btnSend').dispatchEvent('click');
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(haptics.includes('tap'), '点发送应触发 tap 触感');
    assert.ok(haptics.includes('success'), '发送成功应触发 success 触感');
  } finally {
    globalThis.document = prevDoc;
  }
});

for (const run of pendingTests) await run();
if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
