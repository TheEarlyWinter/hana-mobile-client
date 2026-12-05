/* tests/home_composer_parity.test.mjs — 首页输入岛附件与交互对齐单测
 *
 * 跑法：node tests/home_composer_parity.test.mjs
 */

import assert from 'node:assert/strict';
import {
  extractClipboardFiles,
  extractDropFiles,
  hasDropFiles,
  bindFilePasteAndDrop,
  createHomeComposerParity,
} from '../web/home-composer-parity.js';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${String(err && err.stack ? err.stack : err).split('\n').slice(0, 8).join('\n      ')}`);
  }
}

function makeFakeEl(tag = 'div') {
  const listeners = new Map();
  const classes = new Set();
  const attrs = new Map();
  const children = [];
  const el = {
    tagName: tag.toUpperCase(),
    value: '',
    disabled: false,
    children,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    hasAttribute: (k) => attrs.has(k),
    contains: (node) => node === el || children.includes(node),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
    dispatch: (type, event = {}) => {
      const ev = { ...event, type, preventDefaultCalled: false, preventDefault() { this.preventDefaultCalled = true; } };
      for (const fn of [...(listeners.get(type) || [])]) fn(ev);
      return ev;
    },
    listenerCount: (type) => listeners.get(type)?.size || 0,
  };
  return el;
}

await t('extractClipboardFiles 只取 kind=file 并在无 items 时回退 clipboardData.files', () => {
  const imgFile = { name: 'shot.png', type: 'image/png' };
  const fromItems = extractClipboardFiles({
    clipboardData: {
      items: [
        { kind: 'string', getAsFile: () => null },
        { kind: 'file', getAsFile: () => imgFile },
      ],
    },
  });
  assert.deepEqual(fromItems, [imgFile]);

  const docFile = { name: 'note.md', type: 'text/markdown' };
  const fromFiles = extractClipboardFiles({
    clipboardData: { items: [], files: [docFile] },
  });
  assert.deepEqual(fromFiles, [docFile]);
  assert.deepEqual(extractClipboardFiles({}), []);
});

await t('extractDropFiles 与 hasDropFiles 正确识别文件拖拽', () => {
  const file = { name: 'a.pdf', type: 'application/pdf' };
  const ev = { dataTransfer: { types: ['Files'], files: [file] } };
  assert.equal(hasDropFiles(ev), true);
  assert.deepEqual(extractDropFiles(ev), [file]);

  const textDrag = { dataTransfer: { types: ['text/plain'], files: [] } };
  assert.equal(hasDropFiles(textDrag), false);
  assert.deepEqual(extractDropFiles(textDrag), []);
});

await t('bindFilePasteAndDrop 处理粘贴/悬停高亮/子元素防闪烁/释放', () => {
  const inputEl = makeFakeEl('textarea');
  const dropEl = makeFakeEl('div');
  const childEl = makeFakeEl('span');
  dropEl.children.push(childEl);
  const highlightEl = makeFakeEl('div');

  const received = [];
  const binding = bindFilePasteAndDrop({
    inputEl,
    dropEl,
    highlightEl,
    onFiles: (files, source) => received.push({ files, source }),
  });

  // 1. 纯文本粘贴不拦截
  const textPaste = inputEl.dispatch('paste', {
    clipboardData: { items: [{ kind: 'string', getAsFile: () => null }] },
  });
  assert.equal(textPaste.preventDefaultCalled, false);
  assert.equal(received.length, 0);

  // 2. 文件粘贴拦截并回调
  const pastedFile = { name: 'clip.png' };
  const filePaste = inputEl.dispatch('paste', {
    clipboardData: { items: [{ kind: 'file', getAsFile: () => pastedFile }] },
  });
  assert.equal(filePaste.preventDefaultCalled, true);
  assert.deepEqual(received[0], { files: [pastedFile], source: 'paste' });

  // 3. dragover 添加 .is-drop-active；子元素 dragleave 不误清；离开 dropEl 才清
  const overEv = dropEl.dispatch('dragover', { dataTransfer: { types: ['Files'], files: [] } });
  assert.equal(overEv.preventDefaultCalled, true);
  assert.equal(highlightEl.classList.contains('is-drop-active'), true);

  dropEl.dispatch('dragleave', { relatedTarget: childEl });
  assert.equal(highlightEl.classList.contains('is-drop-active'), true, '移入子元素不应熄灭高亮');

  dropEl.dispatch('dragleave', { relatedTarget: null });
  assert.equal(highlightEl.classList.contains('is-drop-active'), false);

  // 4. drop 熄灭高亮并路由文件
  dropEl.dispatch('dragover', { dataTransfer: { types: ['Files'], files: [] } });
  const droppedFile = { name: 'report.docx' };
  const dropEv = dropEl.dispatch('drop', { dataTransfer: { files: [droppedFile] } });
  assert.equal(dropEv.preventDefaultCalled, true);
  assert.equal(highlightEl.classList.contains('is-drop-active'), false);
  assert.deepEqual(received[1], { files: [droppedFile], source: 'drop' });

  // 5. dispose 清理所有监听
  binding.dispose();
  assert.equal(inputEl.listenerCount('paste'), 0);
  assert.equal(dropEl.listenerCount('dragover'), 0);
  assert.equal(dropEl.listenerCount('dragleave'), 0);
  assert.equal(dropEl.listenerCount('drop'), 0);
});

await t('createHomeComposerParity 完整覆盖首页粘贴/拖放/autoGrow 与发送按钮禁用状态机', () => {
  const homeInput = makeFakeEl('textarea');
  const viewListEl = makeFakeEl('main');
  const homeComposerEl = makeFakeEl('div');
  const btnHomeSend = makeFakeEl('button');

  let attachments = [];
  let sending = false;
  let growCount = 0;
  const addCalls = [];

  const parity = createHomeComposerParity({
    homeInput,
    viewListEl,
    homeComposerEl,
    btnHomeSend,
    addFiles: (files, tray) => addCalls.push({ files, tray }),
    autoGrow: () => { growCount += 1; },
    getHomeAttachments: () => attachments,
    getSendingFlag: () => sending,
  });

  // 初始空态：禁用发送按钮
  assert.equal(btnHomeSend.disabled, true);
  assert.equal(btnHomeSend.hasAttribute('disabled'), true);

  // 输入文字：触发 autoGrow 并启用发送按钮
  homeInput.value = '你好 Hana';
  homeInput.dispatch('input');
  assert.equal(growCount, 1);
  assert.equal(btnHomeSend.disabled, false);
  assert.equal(btnHomeSend.hasAttribute('disabled'), false);

  // 清空成纯空白：重新禁用
  homeInput.value = '   ';
  homeInput.dispatch('input');
  assert.equal(btnHomeSend.disabled, true);

  // 空文字 + 有处理中附件：仍禁用
  attachments = [{ id: 'slot-1', pending: true }];
  parity.syncHomeSendButton();
  assert.equal(btnHomeSend.disabled, true);

  // 有文字 + 仍有附件处理/上传中：必须禁用
  homeInput.value = '看这张图';
  attachments = [{ id: 'file-1', kind: 'file', base64: 'file', uploading: true }];
  parity.syncHomeSendButton();
  assert.equal(btnHomeSend.disabled, true);

  // 空文字 + 附件已就绪（图片或文档）：允许发送
  homeInput.value = '';
  attachments = [{ id: 'img-1', base64: 'AAAA' }];
  parity.syncHomeSendButton();
  assert.equal(btnHomeSend.disabled, false);

  // 发送中（sending=true）：禁用
  sending = true;
  parity.syncHomeSendButton();
  assert.equal(btnHomeSend.disabled, true);

  sending = false;
  parity.syncHomeSendButton();
  assert.equal(btnHomeSend.disabled, false);

  // 粘贴/拖放路由到 'home' 托盘，并在拖放时高亮 homeComposerEl 与 viewListEl
  const f1 = { name: 'paste.png' };
  const f2 = { name: 'drop.pdf' };
  homeInput.dispatch('paste', { clipboardData: { items: [{ kind: 'file', getAsFile: () => f1 }] } });
  viewListEl.dispatch('dragover', { dataTransfer: { types: ['Files'], files: [] } });
  assert.equal(homeComposerEl.classList.contains('is-drop-active'), true);
  assert.equal(viewListEl.classList.contains('is-drop-active'), true);
  viewListEl.dispatch('drop', { dataTransfer: { files: [f2] } });
  assert.equal(homeComposerEl.classList.contains('is-drop-active'), false);
  assert.equal(viewListEl.classList.contains('is-drop-active'), false);

  assert.deepEqual(addCalls, [
    { files: [f1], tray: 'home' },
    { files: [f2], tray: 'home' },
  ]);

  parity.dispose();
  assert.equal(homeInput.listenerCount('input'), 0);
});

if (bad > 0) process.exitCode = 1;
