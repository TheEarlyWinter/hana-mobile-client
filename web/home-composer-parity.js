/* web/home-composer-parity.js — 首页输入岛与聊天输入区能力对齐（粘贴/拖放/自适应高度/发送按钮态）
 *
 * 为什么单独抽出纯辅助 + 控制器：
 *  - 剪贴板取文件（extractClipboardFiles）、拖拽取文件（extractDropFiles）与绑定器
 *    （bindFilePasteAndDrop）与具体视图解耦，首页与聊天页可共用同一条路径，避免两份重复监听逻辑；
 *  - createHomeComposerParity 只依赖显式注入的 DOM 节点与回调，不读写全局 S，方便在 Node 假 DOM 下单测。
 */

/**
 * 从 paste 事件的 clipboardData 提取文件列表（兼容 items 与 files 两种浏览器形态）。
 *
 * @param {any} e
 * @returns {File[]}
 */
export function extractClipboardFiles(e) {
  const dt = e?.clipboardData;
  if (!dt) return [];
  const items = Array.from(dt.items || []);
  const fromItems = items
    .filter((it) => it && it.kind === 'file' && typeof it.getAsFile === 'function')
    .map((it) => it.getAsFile())
    .filter(Boolean);
  if (fromItems.length) return fromItems;
  return Array.from(dt.files || []).filter(Boolean);
}

/**
 * 判断拖拽事件是否携带文件。
 *
 * @param {any} e
 * @returns {boolean}
 */
export function hasDropFiles(e) {
  const dt = e?.dataTransfer;
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  if (types.includes('Files')) return true;
  return Boolean(dt.files && dt.files.length > 0);
}

/**
 * 从 drop 事件的 dataTransfer 提取文件列表。
 *
 * @param {any} e
 * @returns {File[]}
 */
export function extractDropFiles(e) {
  return Array.from(e?.dataTransfer?.files || []).filter(Boolean);
}

/**
 * 为输入框与拖放区域绑定统一的文件粘贴 + 拖拽上传。
 *
 * @param {object} options
 * @param {EventTarget|any|null} [options.inputEl] 监听 paste 的输入元素
 * @param {EventTarget|any|null} [options.dropEl] 监听 dragover/dragleave/drop 的容器
 * @param {any|any[]|null} [options.highlightEl] 拖拽悬停时添加 `.is-drop-active` 的节点，缺省为 dropEl
 * @param {(files: File[], source: 'paste'|'drop', event: any) => any} options.onFiles
 * @param {Document|null} [options.document]
 * @returns {{ dispose: () => void }}
 */
export function bindFilePasteAndDrop(options) {
  const {
    inputEl = null,
    dropEl = null,
    highlightEl = null,
    onFiles,
    document: _doc = null,
  } = options || {};
  if (typeof onFiles !== 'function') {
    throw new TypeError('bindFilePasteAndDrop requires { onFiles }');
  }

  const rawHighlights = Array.isArray(highlightEl)
    ? highlightEl
    : [highlightEl || dropEl];
  const highlightTargets = rawHighlights.filter((node, idx, arr) => node && arr.indexOf(node) === idx);

  function setDropActive(active) {
    for (const node of highlightTargets) {
      if (!node?.classList) continue;
      if (active) node.classList.add('is-drop-active');
      else node.classList.remove('is-drop-active');
    }
  }

  /** @param {any} e */
  function handlePaste(e) {
    const files = extractClipboardFiles(e);
    if (!files.length) return;
    e.preventDefault?.();
    onFiles(files, 'paste', e);
  }

  /** @param {any} e */
  function handleDragOver(e) {
    if (!hasDropFiles(e)) return;
    e.preventDefault?.();
    setDropActive(true);
  }

  /** @param {any} e */
  function handleDragLeave(e) {
    const related = e?.relatedTarget;
    if (related && dropEl && typeof dropEl.contains === 'function' && dropEl.contains(related)) {
      return;
    }
    setDropActive(false);
  }

  /** @param {any} e */
  function handleDrop(e) {
    setDropActive(false);
    const files = extractDropFiles(e);
    if (!files.length) return;
    e.preventDefault?.();
    onFiles(files, 'drop', e);
  }

  if (inputEl && typeof inputEl.addEventListener === 'function') {
    inputEl.addEventListener('paste', handlePaste);
  }
  if (dropEl && typeof dropEl.addEventListener === 'function') {
    dropEl.addEventListener('dragover', handleDragOver);
    dropEl.addEventListener('dragleave', handleDragLeave);
    dropEl.addEventListener('drop', handleDrop);
  }

  function dispose() {
    setDropActive(false);
    if (inputEl && typeof inputEl.removeEventListener === 'function') {
      inputEl.removeEventListener('paste', handlePaste);
    }
    if (dropEl && typeof dropEl.removeEventListener === 'function') {
      dropEl.removeEventListener('dragover', handleDragOver);
      dropEl.removeEventListener('dragleave', handleDragLeave);
      dropEl.removeEventListener('drop', handleDrop);
    }
  }

  return { dispose };
}

/**
 * 首页大输入岛的附件/输入体验对齐控制器：
 *  - paste / drag-drop 路由至 addFiles(files, 'home')
 *  - input 事件联动 autoGrow(homeInput) 与 syncHomeSendButton()
 *  - 空文本且无就绪附件 / 正在发送 / 附件仍在处理或上传中 时禁用 #btnHomeSend
 *
 * @param {object} [options]
 * @param {HTMLTextAreaElement|any|null} [options.homeInput]
 * @param {HTMLElement|any|null} [options.viewListEl]
 * @param {HTMLElement|any|null} [options.homeComposerEl]
 * @param {HTMLButtonElement|any|null} [options.btnHomeSend]
 * @param {(files: File[], trayName: 'home'|'chat') => any} [options.addFiles]
 * @param {(el: any) => void} [options.autoGrow]
 * @param {() => Array<any>} [options.getHomeAttachments]
 * @param {() => boolean} [options.getSendingFlag]
 * @param {Document|null} [options.document]
 * @returns {{ syncHomeSendButton: () => boolean, dispose: () => void }}
 */
export function createHomeComposerParity({
  homeInput = null,
  viewListEl = null,
  homeComposerEl = null,
  btnHomeSend = null,
  addFiles = () => {},
  autoGrow = () => {},
  getHomeAttachments = () => [],
  getSendingFlag = () => false,
  document = null,
} = {}) {
  function syncHomeSendButton() {
    const text = typeof homeInput?.value === 'string' ? homeInput.value.trim() : '';
    const rawList = typeof getHomeAttachments === 'function' ? getHomeAttachments() : [];
    const attachments = Array.isArray(rawList) ? rawList : [];
    const sending = Boolean(typeof getSendingFlag === 'function' && getSendingFlag());
    const hasUploading = attachments.some((a) => !a || a.pending === true || a.uploading === true || !a.base64);
    const hasReadyAttachment = attachments.some((a) => Boolean(a && a.base64 && !a.pending && !a.uploading));
    const disabled = sending || hasUploading || (!text && !hasReadyAttachment);

    if (btnHomeSend) {
      btnHomeSend.disabled = disabled;
      if (disabled) btnHomeSend.setAttribute?.('disabled', '');
      else btnHomeSend.removeAttribute?.('disabled');
    }
    return disabled;
  }

  const dropEl = viewListEl || homeComposerEl || null;
  const highlightTargets = [homeComposerEl, viewListEl].filter(Boolean);
  const binding = bindFilePasteAndDrop({
    inputEl: homeInput,
    dropEl,
    highlightEl: highlightTargets.length ? highlightTargets : dropEl,
    onFiles: (files) => addFiles(files, 'home'),
    document,
  });

  function handleInput() {
    if (homeInput && typeof autoGrow === 'function') {
      autoGrow(homeInput);
    }
    syncHomeSendButton();
  }

  if (homeInput && typeof homeInput.addEventListener === 'function') {
    homeInput.addEventListener('input', handleInput);
  }

  syncHomeSendButton();

  function dispose() {
    binding.dispose();
    if (homeInput && typeof homeInput.removeEventListener === 'function') {
      homeInput.removeEventListener('input', handleInput);
    }
  }

  return {
    syncHomeSendButton,
    dispose,
  };
}
