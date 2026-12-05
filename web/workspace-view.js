/* web/workspace-view.js
 *
 * 工作区视图控制器。
 * 负责工作区文件抽屉挂载、真实根选择器、目录导航、面包屑渲染、工作区搜索、
 * 新建/重命名/移动/移入回收站写操作确认、重名拦截上传、并发锁控制、
 * 以及光栅图片 ObjectURL 与纯文本/Markdown 预览与内联编辑。
 */

import {
  detectRasterImageMime,
  isTextPreviewable,
  normalizeSubdir,
  validateFileName,
  MOBILE_MAX_SINGLE_FILE_BYTES,
  MOBILE_MAX_TOTAL_UPLOAD_BYTES,
  MOBILE_MAX_UPLOAD_FILES_COUNT,
  TEXT_PREVIEW_MAX_BYTES,
} from './workspace-service.js';
import { blurFocusWithin } from './dom-focus.js';
import { startDownload } from './download.js';
import { renderMarkdown as defaultRenderMarkdown } from './md.js';
import { hydrateMath } from './math-hydrator.js';

/** @typedef {ReturnType<typeof import('./workspace-service.js').createWorkspaceService>} WorkspaceServiceClient */
/** @typedef {{ name: string, isDir?: boolean, size?: number, [key: string]: unknown }} WorkspaceFileEntry */
/** @typedef {{ mountId: string, agentId?: string, agentName?: string, label: string, subdir: string, currentFiles: WorkspaceFileEntry[], reqSeq: number }} WorkspaceSnapshot */
/** @typedef {{ mountId: string, agentId: string, agentName?: string, label: string, [key: string]: unknown }} NormalizedWorkspaceRoot */
/** @typedef {{ name: string, subdir: string, isDir: boolean }} WorkspaceRowTarget */
/** @typedef {{ snapshot: WorkspaceSnapshot, subdir: string, filename: string, text: string, truncated: boolean, renderedHtml: string | null, rawMode: boolean, nowrap: boolean, editMode: boolean, isSaving: boolean, editable: boolean }} PreviewState */

/**
 * 格式化文件大小。
 */
function formatSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 判定文件扩展名是否可能为光栅图片。
 */
function mightBeRasterImage(name) {
  if (typeof name !== 'string') return false;
  const lower = name.toLowerCase();
  const rasterExts = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif'];
  return rasterExts.some((ext) => lower.endsWith(ext));
}

/**
 * 从搜索结果的 relativePath 推算父目录。
 *
 * @param {unknown} relativePath
 * @param {unknown} name
 * @returns {string}
 */
function deriveParentSubdir(relativePath, name) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) return '';
  const clean = normalizeSubdir(relativePath);
  if (!clean) return '';
  const parts = clean.split('/');
  if (typeof name === 'string' && parts[parts.length - 1] === name) {
    parts.pop();
  } else {
    parts.pop();
  }
  return parts.join('/');
}

/**
 * 判定文件名是否为 Markdown 文档（.md / .markdown，忽略大小写）。
 */
function isMarkdownFile(name) {
  if (typeof name !== 'string') return false;
  const lower = name.trim().toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

/**
 * 构造工作区根切换下拉箭头 SVG，保留假 DOM 降级兼容性。
 */
function createChevronDownIcon(doc) {
  const svgNs = 'http://www.w3.org/2000/svg';
  const hasNs = typeof doc.createElementNS === 'function';
  const mk = (tag) => (hasNs ? doc.createElementNS(svgNs, tag) : doc.createElement(tag));
  const svg = mk('svg');
  if (!hasNs) {
    svg.className = 'workspace-root-chevron';
  }
  if (typeof svg.setAttribute === 'function') {
    svg.setAttribute('class', 'workspace-root-chevron');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
  }
  const path = mk('path');
  if (typeof path.setAttribute === 'function') path.setAttribute('d', 'M6 9l6 6 6-6');
  svg.appendChild(path);
  return svg;
}

/**
 * 创建工作区视图管理器。
 *
 * @param {object} [options]
 * @param {WorkspaceServiceClient} [options.service] - workspace-service 实例
 * @param {Document} [options.document] - DOM 文档对象
 * @param {Function} [options.confirmAction] - 交互确认函数 (async ({ title, message, target, fileNames }) => boolean)，缺省 fail-closed (返回 false)
 * @param {Function} [options.toast] - 提示消息浮条
 * @param {Function} [options.download=startDownload] - 下载入口（WebView 只认导航 + Content-Disposition）
 * @param {Function} [options.now=() => Date.now()] - 时间戳生成器
 * @param {Function | null} [options.renderMarkdown=defaultRenderMarkdown] - Markdown 渲染函数 (src => html)
 * @param {((agentId: string) => (string | null | undefined)) | null} [options.getAgentName=null] - 解析友好助手名称（不暴露内部 Agent ID）
 * @param {((text: string) => Promise<boolean> | boolean) | null} [options.copyText=null] - 剪贴板写入实现
 */
export function createWorkspaceView({
  service,
  document: doc,
  confirmAction = async () => false, // 修复：缺省必须 fail-closed
  toast = (msg) => console.log(msg),
  download = startDownload,
  now = () => Date.now(),
  renderMarkdown = defaultRenderMarkdown,
  getAgentName = null,
  copyText = null,
} = {}) {
  if (!service) throw new Error('createWorkspaceView requires { service }');
  if (!doc) throw new Error('createWorkspaceView requires { document }');

  let domCreated = false;
  let isOpenState = false;
  /** @type {WorkspaceSnapshot | null} */
  let currentSnapshot = null;
  let globalReqSeq = 0;
  let searchSeq = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let searchDebounceTimer = null;
  let searchQuery = '';
  let dirDirtyDuringSearch = false;
  let currentPreviewSeq = 0;
  /** @type {string | null} */
  let activePreviewUrl = null;
  let isUploading = false; // 并发上传锁
  let isWriteBusy = false; // 写操作并发锁（mkdir/writeText/rename/move/safeDelete）
  /** @type {NormalizedWorkspaceRoot[]} */
  let availableRoots = [];

  // DOM 节点引用
  /** @type {HTMLElement | null} */
  let maskEl = null;
  /** @type {HTMLElement | null} */
  let drawerEl = null;
  /** @type {HTMLElement | null} */
  let titleEl = null;
  /** @type {HTMLElement | null} */
  let subTitleEl = null;
  /** @type {HTMLElement | null} */
  let rootPillEl = null;
  /** @type {HTMLElement | null} */
  let rootLabelEl = null;
  /** @type {HTMLSelectElement | null} */
  let rootSelectEl = null;
  /** @type {HTMLElement | null} */
  let breadcrumbEl = null;
  /** @type {HTMLFormElement | null} */
  let searchFormEl = null;
  /** @type {HTMLInputElement | null} */
  let searchInputEl = null;
  /** @type {HTMLButtonElement | null} */
  let searchClearBtn = null;
  /** @type {HTMLElement | null} */
  let bodyEl = null;
  /** @type {HTMLInputElement | null} */
  let fileInputEl = null;
  /** @type {HTMLElement | null} */
  let actionSheetEl = null;
  /** @type {HTMLElement | null} */
  let actionSheetTitleEl = null;
  /** @type {HTMLElement | null} */
  let actionSheetListEl = null;
  /** @type {HTMLElement | null} */
  let inputModalEl = null;
  /** @type {HTMLElement | null} */
  let inputModalTitleEl = null;
  /** @type {HTMLElement | null} */
  let inputModalSubtitleEl = null;
  /** @type {HTMLElement | null} */
  let inputModalBodyEl = null;
  /** @type {HTMLElement | null} */
  let inputModalErrorEl = null;
  /** @type {HTMLButtonElement | null} */
  let inputModalCancelBtn = null;
  /** @type {HTMLButtonElement | null} */
  let inputModalSubmitBtn = null;
  /** @type {(() => void) | null} */
  let inputModalSubmitHandler = null;
  /** @type {HTMLElement | null} */
  let previewModalEl = null;
  /** @type {HTMLElement | null} */
  let previewTitleEl = null;
  /** @type {HTMLButtonElement | null} */
  let previewModeBtn = null;
  /** @type {HTMLButtonElement | null} */
  let previewWrapBtn = null;
  /** @type {HTMLButtonElement | null} */
  let previewCopyBtn = null;
  /** @type {HTMLButtonElement | null} */
  let previewDownloadBtn = null;
  /** @type {HTMLButtonElement | null} */
  let previewEditBtn = null;
  /** @type {HTMLElement | null} */
  let previewBodyEl = null;
  /** @type {PreviewState | null} */
  let previewState = null;
  let currentPreviewDownloadHref = '';
  /** @type {ReturnType<typeof setTimeout> | null} */
  let previewCopyResetTimer = null;

  /**
   * @template {keyof HTMLElementTagNameMap} K
   * @param {K} tag
   * @param {string} [cls]
   * @param {string | null} [text]
   * @returns {HTMLElementTagNameMap[K]}
   */
  const el = (tag, cls, text) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  /** 懒初始化 DOM 结构，首次 open 时挂载到 body */
  function ensureDom() {
    if (domCreated) return;
    domCreated = true;

    // 1. 遮罩层
    maskEl = el('div', 'workspace-mask');
    maskEl.hidden = true;
    maskEl.addEventListener('click', close);
    doc.body.appendChild(maskEl);

    // 2. 抽屉面板
    drawerEl = el('div', 'workspace-drawer');
    drawerEl.setAttribute('aria-hidden', 'true');
    drawerEl.hidden = true;

    // 抽屉头部
    const head = el('div', 'workspace-head');
    const titleBox = el('div', 'workspace-title-box');
    titleEl = el('div', 'workspace-title', '工作区文件');
    subTitleEl = el('div', 'workspace-subtitle', '');
    titleBox.appendChild(titleEl);
    titleBox.appendChild(subTitleEl);

    const headActions = el('div', 'workspace-head-actions');
    const closeBtn = el('button', 'workspace-icon-btn', '✕');
    closeBtn.type = 'button';
    closeBtn.setAttribute('title', '关闭');
    closeBtn.addEventListener('click', close);
    headActions.appendChild(closeBtn);

    head.appendChild(titleBox);
    head.appendChild(headActions);
    drawerEl.appendChild(head);

    // 动作工具条与面包屑
    const toolbar = el('div', 'workspace-toolbar');
    breadcrumbEl = el('div', 'workspace-breadcrumb');

    rootPillEl = el('div', 'workspace-root-pill');
    rootPillEl.hidden = true;

    rootLabelEl = el('span', 'workspace-root-label');
    rootLabelEl.setAttribute('aria-hidden', 'true');

    rootSelectEl = el('select', 'workspace-root-select');
    rootSelectEl.setAttribute('aria-label', '选择工作区根');
    rootSelectEl.hidden = true;
    rootSelectEl.addEventListener('change', onRootSelectChange);

    rootPillEl.appendChild(rootLabelEl);
    rootPillEl.appendChild(createChevronDownIcon(doc));
    rootPillEl.appendChild(rootSelectEl);

    const toolbarActions = el('div', 'workspace-toolbar-actions');
    const newBtn = el('button', 'workspace-new-btn', '+ 新建');
    newBtn.type = 'button';
    newBtn.addEventListener('click', () => {
      openNewMenuSheet();
    });

    const uploadBtn = el('button', 'workspace-upload-btn');
    uploadBtn.type = 'button';
    uploadBtn.textContent = '↑ 上传文件';
    uploadBtn.addEventListener('click', () => {
      if (isUploading) {
        toast('已有上传任务进行中，请稍候');
        return;
      }
      if (fileInputEl) fileInputEl.click();
    });

    toolbarActions.appendChild(newBtn);
    toolbarActions.appendChild(uploadBtn);
    toolbar.appendChild(rootPillEl);
    toolbar.appendChild(breadcrumbEl);
    toolbar.appendChild(toolbarActions);
    drawerEl.appendChild(toolbar);

    // 工作区搜索栏（位于工具条与列表主体之间）
    searchFormEl = el('form', 'workspace-search-bar');
    searchFormEl.addEventListener('submit', (e) => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      runSearchImmediate(searchInputEl ? searchInputEl.value : '');
    });

    const searchWrap = el('div', 'workspace-search-input-wrap');
    searchInputEl = el('input', 'workspace-search-input');
    searchInputEl.type = 'search';
    searchInputEl.placeholder = '搜索当前工作区文件…';
    searchInputEl.setAttribute('aria-label', '搜索当前工作区文件');
    searchInputEl.addEventListener('input', () => {
      handleSearchInputChanged(searchInputEl ? searchInputEl.value : '');
    });
    searchInputEl.addEventListener('keydown', (e) => {
      if (e?.key === 'Enter') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        runSearchImmediate(searchInputEl ? searchInputEl.value : '');
      }
    });
    searchInputEl.addEventListener('search', () => {
      const val = searchInputEl ? searchInputEl.value : '';
      if (!String(val).trim()) {
        clearSearch({ renderList: true });
      }
    });

    searchClearBtn = el('button', 'workspace-search-clear', '✕');
    searchClearBtn.type = 'button';
    searchClearBtn.hidden = true;
    searchClearBtn.setAttribute('aria-label', '清除搜索');
    searchClearBtn.setAttribute('title', '清除搜索');
    searchClearBtn.addEventListener('click', () => {
      clearSearch({ renderList: true });
      if (searchInputEl && typeof searchInputEl.focus === 'function') {
        searchInputEl.focus();
      }
    });

    searchWrap.appendChild(searchInputEl);
    searchWrap.appendChild(searchClearBtn);
    searchFormEl.appendChild(searchWrap);
    drawerEl.appendChild(searchFormEl);

    // 文件列表主体
    bodyEl = el('div', 'workspace-body');
    drawerEl.appendChild(bodyEl);

    // 抽屉内动作菜单（新建 / 行更多操作）
    actionSheetEl = el('div', 'workspace-action-sheet');
    actionSheetEl.hidden = true;
    actionSheetEl.setAttribute('aria-hidden', 'true');
    actionSheetEl.addEventListener('click', (e) => {
      if (e?.target === actionSheetEl) closeActionSheet();
    });

    const sheetCard = el('div', 'workspace-sheet-card');
    sheetCard.setAttribute('role', 'dialog');
    sheetCard.setAttribute('aria-modal', 'true');
    actionSheetTitleEl = el('div', 'workspace-sheet-title', '');
    actionSheetListEl = el('div', 'workspace-sheet-list');
    const sheetCancelBtn = el('button', 'workspace-sheet-btn workspace-sheet-cancel', '取消');
    sheetCancelBtn.type = 'button';
    sheetCancelBtn.addEventListener('click', closeActionSheet);
    sheetCard.appendChild(actionSheetTitleEl);
    sheetCard.appendChild(actionSheetListEl);
    sheetCard.appendChild(sheetCancelBtn);
    actionSheetEl.appendChild(sheetCard);
    drawerEl.appendChild(actionSheetEl);

    // 抽屉内输入弹窗（新建文件夹/新建文件/重命名/移动）
    inputModalEl = el('div', 'workspace-input-modal');
    inputModalEl.hidden = true;
    inputModalEl.setAttribute('aria-hidden', 'true');
    inputModalEl.addEventListener('click', (e) => {
      if (e?.target === inputModalEl) closeInputModal();
    });

    const inputCard = el('div', 'workspace-input-card');
    inputCard.setAttribute('role', 'dialog');
    inputCard.setAttribute('aria-modal', 'true');
    inputModalTitleEl = el('div', 'workspace-input-title', '');
    inputModalSubtitleEl = el('div', 'workspace-input-subtitle', '');
    inputModalBodyEl = el('div', 'workspace-input-body');
    inputModalErrorEl = el('div', 'workspace-input-error', '');
    inputModalErrorEl.hidden = true;

    const inputActions = el('div', 'workspace-input-actions');
    inputModalCancelBtn = el('button', 'workspace-btn-secondary', '取消');
    inputModalCancelBtn.type = 'button';
    inputModalCancelBtn.addEventListener('click', closeInputModal);
    inputModalSubmitBtn = el('button', 'workspace-btn-primary', '确定');
    inputModalSubmitBtn.type = 'button';
    inputModalSubmitBtn.addEventListener('click', () => {
      if (typeof inputModalSubmitHandler === 'function') {
        inputModalSubmitHandler();
      }
    });
    inputActions.appendChild(inputModalCancelBtn);
    inputActions.appendChild(inputModalSubmitBtn);

    inputCard.appendChild(inputModalTitleEl);
    inputCard.appendChild(inputModalSubtitleEl);
    inputCard.appendChild(inputModalBodyEl);
    inputCard.appendChild(inputModalErrorEl);
    inputCard.appendChild(inputActions);
    inputModalEl.appendChild(inputCard);
    drawerEl.appendChild(inputModalEl);

    // 隐藏的文件上传 input
    fileInputEl = doc.createElement('input');
    fileInputEl.className = 'workspace-file-input';
    fileInputEl.type = 'file';
    fileInputEl.multiple = true;
    fileInputEl.style.display = 'none';
    fileInputEl.addEventListener('change', async (ev) => {
      try {
        const targetEl = /** @type {HTMLInputElement | null} */ (ev.target);
        const files = Array.from(targetEl?.files || []);
        if (!files.length) return;
        await handleFileInputFiles(files);
      } catch (err) {
        toast('上传处理异常：' + (err.message || String(err)));
      } finally {
        // 关键修复：异常或完成时必清理 input.value，防止 unhandledrejection
        if (fileInputEl) fileInputEl.value = '';
      }
    });
    drawerEl.appendChild(fileInputEl);

    // 3. 安全预览弹窗
    previewModalEl = el('div', 'workspace-preview-modal');
    previewModalEl.hidden = true;

    const prevHead = el('div', 'workspace-preview-head');
    previewTitleEl = el('div', 'workspace-preview-title', '预览');
    const prevActions = el('div', 'workspace-preview-head-actions');
    previewModeBtn = el('button', 'workspace-preview-mode-btn', '源码');
    previewModeBtn.type = 'button';
    previewModeBtn.hidden = true;
    previewModeBtn.setAttribute('aria-pressed', 'false');
    previewModeBtn.addEventListener('click', () => {
      if (!previewState || previewState.editMode || previewState.renderedHtml == null || !previewBodyEl) return;
      previewState.rawMode = !previewState.rawMode;
      syncPreviewHeaderButtons();
      renderTextPreviewBody(previewState);
    });

    previewWrapBtn = el('button', 'workspace-preview-wrap-btn workspace-preview-action-btn', '不换行');
    previewWrapBtn.type = 'button';
    previewWrapBtn.hidden = true;
    previewWrapBtn.setAttribute('aria-pressed', 'false');
    previewWrapBtn.addEventListener('click', () => {
      if (!previewState || previewState.editMode || !previewBodyEl) return;
      if (previewState.renderedHtml != null && !previewState.rawMode) return;
      previewState.nowrap = !previewState.nowrap;
      syncPreviewHeaderButtons();
      renderTextPreviewBody(previewState);
    });

    previewCopyBtn = el('button', 'workspace-preview-copy-btn workspace-preview-action-btn', '复制');
    previewCopyBtn.type = 'button';
    previewCopyBtn.hidden = true;
    previewCopyBtn.addEventListener('click', () => {
      void handleCopyPreviewText();
    });

    previewDownloadBtn = el('button', 'workspace-preview-download-btn workspace-preview-action-btn', '下载');
    previewDownloadBtn.type = 'button';
    previewDownloadBtn.hidden = true;
    previewDownloadBtn.addEventListener('click', () => {
      if (!currentPreviewDownloadHref) return;
      download(currentPreviewDownloadHref, {
        onReject: () => toast('这个文件没有 App 认的下载地址，暂时下不了'),
      });
    });

    previewEditBtn = el('button', 'workspace-preview-edit-btn', '编辑');
    previewEditBtn.type = 'button';
    previewEditBtn.hidden = true;
    previewEditBtn.addEventListener('click', () => {
      enterPreviewEditMode();
    });

    const prevCloseBtn = el('button', 'workspace-icon-btn workspace-preview-close-btn', '✕');
    prevCloseBtn.type = 'button';
    prevCloseBtn.setAttribute('aria-label', '关闭预览');
    prevCloseBtn.addEventListener('click', closePreview);
    prevActions.appendChild(previewModeBtn);
    prevActions.appendChild(previewWrapBtn);
    prevActions.appendChild(previewCopyBtn);
    prevActions.appendChild(previewDownloadBtn);
    prevActions.appendChild(previewEditBtn);
    prevActions.appendChild(prevCloseBtn);
    prevHead.appendChild(previewTitleEl);
    prevHead.appendChild(prevActions);

    previewBodyEl = el('div', 'workspace-preview-body');
    previewModalEl.appendChild(prevHead);
    previewModalEl.appendChild(previewBodyEl);

    doc.body.appendChild(drawerEl);
    doc.body.appendChild(previewModalEl);

    renderRootOptions();
  }

  function isOpen() {
    return isOpenState;
  }

  function rootKey(root) {
    return JSON.stringify([String(root?.mountId ?? ''), String(root?.agentId ?? '')]);
  }

  function normalizeRoot(root) {
    if (!root || typeof root !== 'object') return null;
    const mountId = typeof root.mountId === 'string' ? root.mountId : '';
    if (!mountId.trim()) return null;
    const agentId = typeof root.agentId === 'string' ? root.agentId : '';
    // default 根仍然必须绑定 agentId；named root 可以不带
    if (mountId === 'default' && !agentId) return null;
    const label = typeof root.label === 'string' && root.label ? root.label : mountId;
    return { ...root, mountId, agentId, label };
  }

  /** 只重绘选择器；不打开、不导航、不发任何请求。 */
  function renderRootOptions() {
    if (!rootSelectEl) return;
    rootSelectEl.innerHTML = '';

    const activeKey = currentSnapshot ? rootKey(currentSnapshot) : '';
    const hasActive = !!activeKey && availableRoots.some((root) => rootKey(root) === activeKey);

    if (!hasActive && availableRoots.length) {
      const placeholder = el('option', 'workspace-root-option', '选择工作区根');
      placeholder.value = '';
      placeholder.disabled = true;
      rootSelectEl.appendChild(placeholder);
    }

    for (const root of availableRoots) {
      const option = el('option', 'workspace-root-option', root.label);
      option.value = rootKey(root);
      rootSelectEl.appendChild(option);
    }

    const activeRoot = hasActive ? availableRoots.find((root) => rootKey(root) === activeKey) : null;
    if (rootLabelEl) {
      rootLabelEl.textContent = activeRoot ? activeRoot.label : (availableRoots.length ? '选择工作区根' : '');
    }

    const isEmpty = availableRoots.length === 0;
    if (rootPillEl) rootPillEl.hidden = isEmpty;
    rootSelectEl.hidden = isEmpty;
    rootSelectEl.value = hasActive ? activeKey : '';
  }

  /**
   * 父级注入 roots。接受两种形状：
   *   1) 数组：[{ mountId: 'default', agentId, label }, ...listRoots().workspaces]
   *   2) listRoots() 的原样返回：{ workspaces: [...] }
   * 形状不认识时明确提示——绝不把「传错形状」静默当成「没有具名根」（真机上就这样只剩默认项）。
   * 只重绘选择器，不隐式 open、不发送写请求；去重键为 mountId + agentId。
   */
  function setRoots(roots) {
    const candidates = Array.isArray(roots)
      ? roots
      : roots && typeof roots === 'object' && Array.isArray(roots.workspaces)
        ? roots.workspaces
        : null;
    if (candidates === null && roots != null) {
      toast('工作区根列表格式异常，已忽略');
    }

    const list = [];
    const seen = new Set();
    for (const candidate of candidates || []) {
      const root = normalizeRoot(candidate);
      if (!root) continue;
      const key = rootKey(root);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(root);
    }
    availableRoots = list;
    renderRootOptions();
  }

  /**
   * 仅解析友好助手显示名（显式 agentName → 根配置 agentName → 宿主回调），绝不把内部 ID 原样写进 `Agent: <id>`。
   *
   * @param {{ agentId?: string, agentName?: string }} [opts]
   * @returns {string}
   */
  function resolveFriendlyAgentName({ agentId, agentName } = {}) {
    if (typeof agentName === 'string' && agentName.trim()) return agentName.trim();
    if (agentId) {
      const rootWithName = availableRoots.find(
        (root) => root.agentId === agentId && typeof root.agentName === 'string' && root.agentName.trim()
      );
      if (rootWithName) return rootWithName.agentName.trim();
      if (typeof getAgentName === 'function') {
        try {
          const resolved = getAgentName(agentId);
          if (typeof resolved === 'string' && resolved.trim()) return resolved.trim();
        } catch {
          // 解析助手名异常时不阻断抽屉打开
        }
      }
    }
    return '';
  }

  async function onRootSelectChange(ev) {
    const value = ev?.target?.value ?? rootSelectEl?.value;
    const selected = availableRoots.find((root) => rootKey(root) === value);
    if (!selected) {
      toast('未知工作区根，已忽略');
      renderRootOptions();
      return;
    }
    await open({
      mountId: selected.mountId,
      agentId: selected.agentId,
      label: selected.label,
      agentName: typeof selected.agentName === 'string' ? selected.agentName : undefined,
    });
  }

  /**
   * 打开指定工作区。
   *
   * @param {object} params
   * @param {string} [params.mountId='default']
   * @param {string} [params.agentId]
   * @param {string} [params.label]
   * @param {string} [params.agentName]
   */
  async function open({ mountId = 'default', agentId, label, agentName } = {}) {
    const resolvedMountId = mountId || 'default';
    // default 根必须带 agentId；named root 可以不带，绝不用路径猜测替代身份。
    if (resolvedMountId === 'default' && !agentId) {
      toast('默认工作区需要指定 Agent');
      return { cancelled: true, reason: 'agent_id_required' };
    }

    ensureDom();
    isOpenState = true;
    clearSearch({ renderList: false });
    dirDirtyDuringSearch = false;
    closeInputModal();
    closeActionSheet();
    closePreview();

    const resolvedAgentName = resolveFriendlyAgentName({ agentId, agentName });

    // 捕获不可变快照对象与全局单调自增序号
    currentSnapshot = Object.freeze({
      mountId: resolvedMountId,
      agentId,
      agentName: resolvedAgentName,
      label: label || (resolvedMountId === 'default' ? '默认工作区' : resolvedMountId),
      subdir: '',
      currentFiles: [],
      reqSeq: ++globalReqSeq,
    });

    titleEl.textContent = currentSnapshot.label;
    subTitleEl.textContent = resolvedAgentName ? `助手：${resolvedAgentName}` : '';
    subTitleEl.hidden = !resolvedAgentName;
    renderRootOptions();

    maskEl.hidden = false;
    drawerEl.hidden = false;
    drawerEl.setAttribute('aria-hidden', 'false');

    await loadFiles(currentSnapshot);
  }

  function close() {
    if (!isOpenState) return;
    isOpenState = false;
    globalReqSeq += 1; // 废弃在途所有列表请求
    currentSnapshot = null;
    clearSearch({ renderList: false });
    dirDirtyDuringSearch = false;
    closeInputModal();
    closeActionSheet();
    closePreview();

    if (maskEl) maskEl.hidden = true;
    if (drawerEl) {
      blurFocusWithin(doc, drawerEl);
      drawerEl.hidden = true;
      drawerEl.setAttribute('aria-hidden', 'true');
    }
  }

  /** 预览层是否真的开着：只认 view 自己的实际状态，不向调用方暴露 DOM。 */
  function isPreviewOpen() {
    return !!previewModalEl && previewModalEl.hidden === false;
  }

  /** 抽屉内输入弹窗是否打开。 */
  function isInputModalOpen() {
    return !!inputModalEl && inputModalEl.hidden === false;
  }

  /** 抽屉内动作菜单是否打开。 */
  function isActionSheetOpen() {
    return !!actionSheetEl && actionSheetEl.hidden === false;
  }

  /**
   * 同步返回键：一次只退一层。
   * - 抽屉内输入弹窗或动作菜单打开：先关闭最上层弹层，返回 true；
   * - 预览打开：只 closePreview()，保留 currentSnapshot、根与目录列表，也不废弃在途目录请求；
   * - 预览不在且面板打开：走 close() 彻底关闭并废弃在途请求；
   * - 都未打开：返回 false，交还给上层（聊天/首页）。
   * Android evaluateJavascript 需要同步返回值，故这里不能是 Promise。
   *
   * @returns {boolean} 是否消费了这次返回
   */
  function back() {
    if (isInputModalOpen()) {
      closeInputModal();
      return true;
    }
    if (isActionSheetOpen()) {
      closeActionSheet();
      return true;
    }
    if (isPreviewOpen()) {
      closePreview();
      return true;
    }
    if (!isOpenState) return false;
    close();
    return true;
  }

  async function navigateTo(subdir) {
    if (!currentSnapshot || !isOpenState) return;
    clearSearch({ renderList: false });
    dirDirtyDuringSearch = false;
    closeInputModal();
    closeActionSheet();
    closePreview();

    const cleanSubdir = normalizeSubdir(subdir);
    currentSnapshot = Object.freeze({
      mountId: currentSnapshot.mountId,
      agentId: currentSnapshot.agentId,
      label: currentSnapshot.label,
      subdir: cleanSubdir,
      currentFiles: currentSnapshot.currentFiles || [],
      reqSeq: ++globalReqSeq,
    });

    await loadFiles(currentSnapshot);
  }

  /**
   * 清理搜索状态与防抖定时器。
   *
   * @param {object} [opts]
   * @param {boolean} [opts.renderList=false]
   * @param {boolean} [opts.keepInputValue=false]
   */
  function clearSearch({ renderList = false, keepInputValue = false } = {}) {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    searchSeq += 1;
    searchQuery = '';
    if (!keepInputValue && searchInputEl) {
      searchInputEl.value = '';
    }
    if (searchClearBtn) {
      const hasRaw = keepInputValue && !!searchInputEl && String(searchInputEl.value || '').length > 0;
      searchClearBtn.hidden = !hasRaw;
    }
    if (renderList && isOpenState && currentSnapshot) {
      if (dirDirtyDuringSearch) {
        dirDirtyDuringSearch = false;
        void loadFiles(currentSnapshot);
      } else {
        renderFileList(currentSnapshot);
      }
    }
  }

  /** @param {string} rawVal */
  function handleSearchInputChanged(rawVal) {
    const raw = String(rawVal ?? '');
    if (searchClearBtn) searchClearBtn.hidden = raw.length === 0;
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      clearSearch({ renderList: true, keepInputValue: raw.length > 0 });
      return;
    }
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      void executeSearch(trimmed);
    }, 240);
  }

  /** @param {string} rawVal */
  function runSearchImmediate(rawVal) {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    const trimmed = String(rawVal ?? '').trim();
    if (!trimmed) {
      clearSearch({ renderList: true });
      return;
    }
    void executeSearch(trimmed);
  }

  /**
   * 执行工作区搜索并渲染结果（带 searchSeq / reqSeq 竞态保护）。
   *
   * @param {string} trimmedQuery
   */
  async function executeSearch(trimmedQuery) {
    if (!isOpenState || !currentSnapshot) return;
    if (typeof service.search !== 'function') {
      toast('当前工作区暂不支持搜索');
      return;
    }

    searchQuery = trimmedQuery;
    if (searchClearBtn) searchClearBtn.hidden = false;

    const snapshot = currentSnapshot;
    const thisSearchSeq = ++searchSeq;
    bodyEl.innerHTML = '';
    bodyEl.appendChild(el('div', 'workspace-loading', '搜索中…'));

    try {
      const res = await service.search(snapshot, trimmedQuery);
      if (
        !isOpenState ||
        currentSnapshot !== snapshot ||
        currentSnapshot.reqSeq !== snapshot.reqSeq ||
        thisSearchSeq !== searchSeq ||
        searchQuery !== trimmedQuery
      ) {
        return;
      }
      renderSearchResults(snapshot, Array.isArray(res?.results) ? res.results : []);
    } catch (err) {
      if (
        !isOpenState ||
        currentSnapshot !== snapshot ||
        currentSnapshot.reqSeq !== snapshot.reqSeq ||
        thisSearchSeq !== searchSeq ||
        searchQuery !== trimmedQuery
      ) {
        return;
      }
      bodyEl.innerHTML = '';
      bodyEl.appendChild(
        el('div', 'workspace-error', '搜索工作区失败：' + (err?.message || String(err)))
      );
    }
  }

  /**
   * 渲染搜索结果列表，保留真实 parentSubdir 供预览、下载及行操作使用。
   *
   * @param {WorkspaceSnapshot} snapshot
   * @param {import('./workspace-service.js').WorkspaceSearchResult[]} results
   */
  function renderSearchResults(snapshot, results) {
    bodyEl.innerHTML = '';
    if (!results.length) {
      bodyEl.appendChild(el('div', 'workspace-empty', '未找到匹配的文件或文件夹'));
      return;
    }

    for (const item of results) {
      const itemName = String(item?.name ?? '');
      const itemSubdir = typeof item?.parentSubdir === 'string'
        ? normalizeSubdir(item.parentSubdir)
        : deriveParentSubdir(item?.relativePath, itemName);
      const relPath = typeof item?.relativePath === 'string' && item.relativePath
        ? item.relativePath
        : (itemSubdir ? `${itemSubdir}/${itemName}` : itemName);

      const row = el('div', 'workspace-item workspace-search-item');
      const icon = el('div', 'workspace-item-icon', item.isDir ? '📁' : '📄');
      row.appendChild(icon);

      const info = el('div', 'workspace-item-info');
      info.appendChild(el('div', 'workspace-item-name', itemName));
      info.appendChild(el('div', 'workspace-item-path', relPath));
      info.appendChild(
        el('div', 'workspace-item-meta', item.isDir ? '文件夹' : formatSize(item.size))
      );
      row.appendChild(info);

      const actions = el('div', 'workspace-item-actions');
      if (!item.isDir) {
        const dlLink = el('a', 'workspace-download-link', '↓');
        dlLink.setAttribute('title', '下载');
        dlLink.setAttribute('download', itemName);
        const href = service.downloadUrl(snapshot, { subdir: itemSubdir, name: itemName });
        dlLink.setAttribute('href', href);
        dlLink.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          download(href, { onReject: () => toast('这个文件没有 App 认的下载地址，暂时下不了') });
        });
        actions.appendChild(dlLink);
      }
      actions.appendChild(createRowMoreButton({ name: itemName, subdir: itemSubdir, isDir: !!item.isDir }));
      row.appendChild(actions);

      row.addEventListener('click', () => {
        if (item.isDir) {
          navigateTo(relPath);
        } else {
          void previewFile(itemName, { subdir: itemSubdir });
        }
      });

      bodyEl.appendChild(row);
    }
  }

  async function loadFiles(snapshot) {
    bodyEl.innerHTML = '';
    bodyEl.appendChild(el('div', 'workspace-loading', '载入中…'));
    renderBreadcrumbs(snapshot.subdir);

    try {
      const res = await service.list(snapshot, snapshot.subdir);
      // 关键修复 1：严格比对对象身份 + reqSeq + isOpenState
      if (!isOpenState || currentSnapshot !== snapshot || currentSnapshot.reqSeq !== snapshot.reqSeq) {
        return;
      }

      // 先渲染，再换引用：渲染自己抛错（比如某个文件名过不了 downloadUrl 的校验）时，
      // catch 里的身份校验还认得出「这就是本次请求」，错误能落到面板上。
      // 反过来先换引用，catch 的 `currentSnapshot !== snapshot` 会恒为真，错误被吞掉、列表停在空白。
      const updatedSnapshot = Object.freeze({
        ...snapshot,
        currentFiles: res.files || [],
      });
      if (!searchQuery) {
        renderFileList(updatedSnapshot);
      }
      currentSnapshot = updatedSnapshot;
    } catch (err) {
      // 严格比对对象身份 + reqSeq + isOpenState
      if (!isOpenState || currentSnapshot !== snapshot || currentSnapshot.reqSeq !== snapshot.reqSeq) {
        return;
      }
      if (!searchQuery) {
        bodyEl.innerHTML = '';
        bodyEl.appendChild(
          el('div', 'workspace-error', '读取工作区失败：' + (err.message || String(err)))
        );
      }
    }
  }

  function renderBreadcrumbs(subdir) {
    breadcrumbEl.innerHTML = '';
    const rootBtn = el('button', 'workspace-crumb-btn', '根目录');
    rootBtn.type = 'button';
    if (!subdir) rootBtn.classList.add('active');
    rootBtn.addEventListener('click', () => navigateTo(''));
    breadcrumbEl.appendChild(rootBtn);

    if (!subdir) return;

    const parts = subdir.split('/').filter(Boolean);
    let accum = '';
    for (let i = 0; i < parts.length; i += 1) {
      breadcrumbEl.appendChild(el('span', '', '/'));
      accum = accum ? `${accum}/${parts[i]}` : parts[i];
      const targetPath = accum;
      const crumb = el('button', 'workspace-crumb-btn', parts[i]);
      crumb.type = 'button';
      if (i === parts.length - 1) crumb.classList.add('active');
      crumb.addEventListener('click', () => navigateTo(targetPath));
      breadcrumbEl.appendChild(crumb);
    }
  }

  /**
   * 构造行右侧 `⋯` 更多操作按钮。
   *
   * @param {WorkspaceRowTarget} target
   * @returns {HTMLButtonElement}
   */
  function createRowMoreButton(target) {
    const moreBtn = el('button', 'workspace-more-btn', '⋯');
    moreBtn.type = 'button';
    moreBtn.setAttribute('aria-label', `更多操作：${target.name}`);
    moreBtn.setAttribute('title', '更多操作');
    moreBtn.addEventListener('click', (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      openRowActionSheet(target);
    });
    return moreBtn;
  }

  function renderFileList(snapshot) {
    bodyEl.innerHTML = '';
    const files = snapshot.currentFiles;
    if (!files.length) {
      bodyEl.appendChild(el('div', 'workspace-empty', '当前目录下暂无文件'));
      return;
    }

    for (const item of files) {
      const row = el('div', 'workspace-item');

      const icon = el('div', 'workspace-item-icon', item.isDir ? '📁' : '📄');
      row.appendChild(icon);

      const info = el('div', 'workspace-item-info');
      const name = el('div', 'workspace-item-name', item.name);
      const meta = el(
        'div',
        'workspace-item-meta',
        item.isDir ? '文件夹' : formatSize(item.size)
      );
      info.appendChild(name);
      info.appendChild(meta);
      row.appendChild(info);

      const actions = el('div', 'workspace-item-actions');
      if (!item.isDir) {
        const dlLink = el('a', 'workspace-download-link', '↓');
        dlLink.setAttribute('title', '下载');
        dlLink.setAttribute('download', item.name);
        const href = service.downloadUrl(snapshot, { subdir: snapshot.subdir, name: item.name });
        dlLink.setAttribute('href', href);
        // 阻止冒泡避免触发预览；下载统一走 download.js 那一个入口：
        // WebView 不认 <a download>，得靠导航 + Content-Disposition，地址也要在壳的白名单里。
        dlLink.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          download(href, { onReject: () => toast('这个文件没有 App 认的下载地址，暂时下不了') });
        });
        actions.appendChild(dlLink);
      }
      actions.appendChild(
        createRowMoreButton({ name: item.name, subdir: snapshot.subdir, isDir: !!item.isDir })
      );
      row.appendChild(actions);

      row.addEventListener('click', () => {
        if (item.isDir) {
          const next = snapshot.subdir ? `${snapshot.subdir}/${item.name}` : item.name;
          navigateTo(next);
        } else {
          void previewFile(item.name, { subdir: snapshot.subdir });
        }
      });

      bodyEl.appendChild(row);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 抽屉内动作菜单与输入弹窗（新建 / 重命名 / 移动 / 移入回收站）          */
  /* ------------------------------------------------------------------ */

  function closeActionSheet() {
    if (actionSheetListEl) actionSheetListEl.innerHTML = '';
    if (actionSheetEl) {
      blurFocusWithin(doc, actionSheetEl);
      actionSheetEl.hidden = true;
      actionSheetEl.setAttribute('aria-hidden', 'true');
    }
  }

  function closeInputModal() {
    inputModalSubmitHandler = null;
    if (inputModalErrorEl) {
      inputModalErrorEl.textContent = '';
      inputModalErrorEl.hidden = true;
    }
    if (inputModalBodyEl) inputModalBodyEl.innerHTML = '';
    if (inputModalEl) {
      blurFocusWithin(doc, inputModalEl);
      inputModalEl.hidden = true;
      inputModalEl.setAttribute('aria-hidden', 'true');
    }
  }

  /** @param {string} msg */
  function setInputModalError(msg) {
    if (!inputModalErrorEl) return;
    if (!msg) {
      inputModalErrorEl.textContent = '';
      inputModalErrorEl.hidden = true;
      return;
    }
    inputModalErrorEl.textContent = msg;
    inputModalErrorEl.hidden = false;
  }

  /**
   * 写操作确认：严格 === true 才放行，缺省与异常一律 fail-closed。
   *
   * @param {Record<string, unknown>} opts
   * @returns {Promise<boolean>}
   */
  async function askWriteConfirmation(opts) {
    try {
      const answer = await confirmAction(opts);
      return answer === true;
    } catch (_) {
      return false;
    }
  }

  /**
   * 校验目录内是否存在重名项（Windows 大小写不敏感）。
   *
   * @param {WorkspaceFileEntry[]} files
   * @param {string} candidateName
   * @param {{ excludeName?: string | null }} [opts]
   * @returns {boolean}
   */
  function hasDuplicateEntry(files, candidateName, { excludeName = null } = {}) {
    const key = String(candidateName || '').toLowerCase();
    return (files || []).some((f) => {
      const fName = String(f?.name ?? '');
      if (excludeName != null && fName === excludeName) return false;
      return fName.toLowerCase() === key;
    });
  }

  /**
   * 写操作成功后的列表/搜索同步刷新。
   *
   * @param {WorkspaceSnapshot} targetSnapshot
   * @param {number} targetReqSeq
   */
  async function refreshAfterMutation(targetSnapshot, targetReqSeq) {
    if (!isTargetCurrent(targetSnapshot, targetReqSeq)) return;
    if (searchQuery) {
      dirDirtyDuringSearch = true;
      await executeSearch(searchQuery);
      return;
    }
    await loadFiles(targetSnapshot);
  }

  /** 打开 `+ 新建` 选择菜单 */
  function openNewMenuSheet() {
    if (!isOpenState || !currentSnapshot) return;
    ensureDom();
    closeInputModal();
    actionSheetTitleEl.textContent = `新建 · /${currentSnapshot.subdir || '根目录'}`;
    actionSheetListEl.innerHTML = '';

    const mkdirBtn = el('button', 'workspace-sheet-btn', '📁 新建文件夹');
    mkdirBtn.type = 'button';
    mkdirBtn.setAttribute('data-action', 'mkdir');
    mkdirBtn.addEventListener('click', () => {
      closeActionSheet();
      openMkdirModal();
    });

    const newFileBtn = el('button', 'workspace-sheet-btn', '📄 新建文本文件');
    newFileBtn.type = 'button';
    newFileBtn.setAttribute('data-action', 'newFile');
    newFileBtn.addEventListener('click', () => {
      closeActionSheet();
      openNewTextFileModal();
    });

    actionSheetListEl.appendChild(mkdirBtn);
    actionSheetListEl.appendChild(newFileBtn);
    actionSheetEl.hidden = false;
    actionSheetEl.setAttribute('aria-hidden', 'false');
  }

  /** 打开行 `⋯` 动作菜单 */
  /** @param {WorkspaceRowTarget} target */
  function openRowActionSheet({ name, subdir, isDir }) {
    if (!isOpenState || !currentSnapshot) return;
    ensureDom();
    closeInputModal();
    const cleanSubdir = normalizeSubdir(subdir);
    actionSheetTitleEl.textContent = `${isDir ? '📁' : '📄'} ${name}`;
    actionSheetListEl.innerHTML = '';

    const renameBtn = el('button', 'workspace-sheet-btn', '重命名');
    renameBtn.type = 'button';
    renameBtn.setAttribute('data-action', 'rename');
    renameBtn.addEventListener('click', () => {
      closeActionSheet();
      openRenameModal({ name, subdir: cleanSubdir, isDir });
    });

    const moveBtn = el('button', 'workspace-sheet-btn', '移动到…');
    moveBtn.type = 'button';
    moveBtn.setAttribute('data-action', 'move');
    moveBtn.addEventListener('click', () => {
      closeActionSheet();
      openMoveModal({ name, subdir: cleanSubdir, isDir });
    });

    const delBtn = el('button', 'workspace-sheet-btn is-danger', '移入回收站');
    delBtn.type = 'button';
    delBtn.setAttribute('data-action', 'safeDelete');
    delBtn.addEventListener('click', () => {
      closeActionSheet();
      void executeSafeDelete({ name, subdir: cleanSubdir, isDir });
    });

    actionSheetListEl.appendChild(renameBtn);
    actionSheetListEl.appendChild(moveBtn);
    actionSheetListEl.appendChild(delBtn);
    actionSheetEl.hidden = false;
    actionSheetEl.setAttribute('aria-hidden', 'false');
  }

  /** 打开「新建文件夹」输入弹窗 */
  function openMkdirModal() {
    if (!isOpenState || !currentSnapshot) return;
    ensureDom();
    setInputModalError('');
    inputModalTitleEl.textContent = '新建文件夹';
    inputModalSubtitleEl.textContent = `当前目录：/${currentSnapshot.subdir || '根目录'}`;
    inputModalBodyEl.innerHTML = '';

    const nameInput = el('input', 'workspace-input-field');
    nameInput.type = 'text';
    nameInput.placeholder = '输入文件夹名称';
    nameInput.setAttribute('aria-label', '文件夹名称');
    nameInput.addEventListener('input', () => setInputModalError(''));
    nameInput.addEventListener('keydown', (e) => {
      if (e?.key === 'Enter') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof inputModalSubmitHandler === 'function') inputModalSubmitHandler();
      }
    });

    inputModalBodyEl.appendChild(nameInput);
    inputModalSubmitBtn.textContent = '创建';
    inputModalSubmitHandler = () => {
      void handleMkdirSubmit(nameInput.value);
    };

    inputModalEl.hidden = false;
    inputModalEl.setAttribute('aria-hidden', 'false');
    if (typeof nameInput.focus === 'function') nameInput.focus();
  }

  /** @param {unknown} rawName */
  async function handleMkdirSubmit(rawName) {
    if (!isOpenState || !currentSnapshot) return { cancelled: true };
    let cleanName;
    try {
      cleanName = validateFileName(rawName);
    } catch (err) {
      const msg = `文件夹名称不合法（${err?.message || String(err)}）`;
      setInputModalError(msg);
      toast(msg);
      return { cancelled: true, reason: 'invalid_file_name' };
    }

    if (hasDuplicateEntry(currentSnapshot.currentFiles, cleanName)) {
      const msg = `名称 "${cleanName}" 已存在，请换一个名称`;
      setInputModalError(msg);
      toast(msg);
      return { cancelled: true, reason: 'duplicate_name_rejected' };
    }

    if (isWriteBusy) {
      toast('已有操作进行中，请稍候');
      return { cancelled: true, reason: 'write_busy' };
    }

    const targetSnapshot = currentSnapshot;
    const targetReqSeq = targetSnapshot.reqSeq;
    closeInputModal();
    isWriteBusy = true;

    try {
      const confirmed = await askWriteConfirmation({
        title: '新建文件夹确认',
        target: {
          mountId: targetSnapshot.mountId,
          agentId: targetSnapshot.agentId,
          subdir: targetSnapshot.subdir,
        },
        folderName: cleanName,
        message: `确认在 [${targetSnapshot.label}] /${targetSnapshot.subdir || ''} 新建文件夹 "${cleanName}"？`,
      });
      if (!confirmed) {
        toast('已取消新建文件夹');
        return { cancelled: true, reason: 'not_confirmed' };
      }
      if (!isTargetCurrent(targetSnapshot, targetReqSeq)) {
        toast('工作区目录已切换或已关闭，操作已安全取消');
        return { cancelled: true, reason: 'target_changed' };
      }
      const res = await service.mkdir(targetSnapshot, {
        subdir: targetSnapshot.subdir,
        name: cleanName,
      });
      toast('文件夹创建成功');
      await refreshAfterMutation(targetSnapshot, targetReqSeq);
      return res;
    } catch (err) {
      toast('新建文件夹失败：' + (err?.message || String(err)));
      return { ok: false, error: err?.message || String(err) };
    } finally {
      isWriteBusy = false;
    }
  }

  /** 打开「新建文本文件」输入弹窗 */
  function openNewTextFileModal() {
    if (!isOpenState || !currentSnapshot) return;
    ensureDom();
    setInputModalError('');
    inputModalTitleEl.textContent = '新建文本文件';
    inputModalSubtitleEl.textContent = `当前目录：/${currentSnapshot.subdir || '根目录'}`;
    inputModalBodyEl.innerHTML = '';

    const nameInput = el('input', 'workspace-input-field');
    nameInput.type = 'text';
    nameInput.placeholder = 'notes.md';
    nameInput.setAttribute('aria-label', '文件名');
    nameInput.addEventListener('input', () => setInputModalError(''));

    const contentInput = el('textarea', 'workspace-input-textarea');
    contentInput.placeholder = '可选：输入初始文本内容…';
    contentInput.setAttribute('aria-label', '初始文本内容');

    inputModalBodyEl.appendChild(el('div', 'workspace-input-label', '文件名'));
    inputModalBodyEl.appendChild(nameInput);
    inputModalBodyEl.appendChild(el('div', 'workspace-input-label', '初始内容（可选）'));
    inputModalBodyEl.appendChild(contentInput);
    inputModalSubmitBtn.textContent = '创建';
    inputModalSubmitHandler = () => {
      void handleNewTextFileSubmit(nameInput.value, contentInput.value);
    };

    inputModalEl.hidden = false;
    inputModalEl.setAttribute('aria-hidden', 'false');
    if (typeof nameInput.focus === 'function') nameInput.focus();
  }

  /**
   * @param {unknown} rawName
   * @param {unknown} rawContent
   */
  async function handleNewTextFileSubmit(rawName, rawContent) {
    if (!isOpenState || !currentSnapshot) return { cancelled: true };
    let cleanName;
    try {
      cleanName = validateFileName(rawName);
    } catch (err) {
      const msg = `文件名不合法（${err?.message || String(err)}）`;
      setInputModalError(msg);
      toast(msg);
      return { cancelled: true, reason: 'invalid_file_name' };
    }

    if (hasDuplicateEntry(currentSnapshot.currentFiles, cleanName)) {
      const msg = `文件 "${cleanName}" 已存在，请换一个名称`;
      setInputModalError(msg);
      toast(msg);
      return { cancelled: true, reason: 'duplicate_name_rejected' };
    }

    if (isWriteBusy) {
      toast('已有操作进行中，请稍候');
      return { cancelled: true, reason: 'write_busy' };
    }

    const content = typeof rawContent === 'string' ? rawContent : String(rawContent ?? '');
    const targetSnapshot = currentSnapshot;
    const targetReqSeq = targetSnapshot.reqSeq;
    closeInputModal();
    isWriteBusy = true;

    try {
      const confirmed = await askWriteConfirmation({
        title: '新建文本文件确认',
        target: {
          mountId: targetSnapshot.mountId,
          agentId: targetSnapshot.agentId,
          subdir: targetSnapshot.subdir,
        },
        fileNames: [cleanName],
        message: `确认在 [${targetSnapshot.label}] /${targetSnapshot.subdir || ''} 新建文本文件 "${cleanName}"？`,
      });
      if (!confirmed) {
        toast('已取消新建文本文件');
        return { cancelled: true, reason: 'not_confirmed' };
      }
      if (!isTargetCurrent(targetSnapshot, targetReqSeq)) {
        toast('工作区目录已切换或已关闭，操作已安全取消');
        return { cancelled: true, reason: 'target_changed' };
      }
      const res = await service.writeText(targetSnapshot, {
        subdir: targetSnapshot.subdir,
        name: cleanName,
        content,
      });
      toast('文本文件创建成功');
      await refreshAfterMutation(targetSnapshot, targetReqSeq);
      return res;
    } catch (err) {
      toast('新建文本文件失败：' + (err?.message || String(err)));
      return { ok: false, error: err?.message || String(err) };
    } finally {
      isWriteBusy = false;
    }
  }

  /** 打开「重命名」输入弹窗 */
  /** @param {WorkspaceRowTarget} target */
  function openRenameModal({ name, subdir, isDir }) {
    if (!isOpenState || !currentSnapshot) return;
    ensureDom();
    setInputModalError('');
    inputModalTitleEl.textContent = '重命名';
    inputModalSubtitleEl.textContent = `当前${isDir ? '文件夹' : '文件'}：${subdir ? `/${subdir}/${name}` : `/${name}`}`;
    inputModalBodyEl.innerHTML = '';

    const nameInput = el('input', 'workspace-input-field');
    nameInput.type = 'text';
    nameInput.value = name;
    nameInput.placeholder = '输入新名称';
    nameInput.setAttribute('aria-label', '新名称');
    nameInput.addEventListener('input', () => setInputModalError(''));
    nameInput.addEventListener('keydown', (e) => {
      if (e?.key === 'Enter') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof inputModalSubmitHandler === 'function') inputModalSubmitHandler();
      }
    });

    inputModalBodyEl.appendChild(nameInput);
    inputModalSubmitBtn.textContent = '确定';
    inputModalSubmitHandler = () => {
      void handleRenameSubmit({ name, subdir, isDir }, nameInput.value);
    };

    inputModalEl.hidden = false;
    inputModalEl.setAttribute('aria-hidden', 'false');
    if (typeof nameInput.focus === 'function') nameInput.focus();
  }

  /**
   * @param {WorkspaceRowTarget} target
   * @param {unknown} rawNewName
   */
  async function handleRenameSubmit({ name, subdir }, rawNewName) {
    if (!isOpenState || !currentSnapshot) return { cancelled: true };
    let cleanNewName;
    try {
      cleanNewName = validateFileName(rawNewName);
    } catch (err) {
      const msg = `名称不合法（${err?.message || String(err)}）`;
      setInputModalError(msg);
      toast(msg);
      return { cancelled: true, reason: 'invalid_file_name' };
    }

    if (cleanNewName === name) {
      const msg = '新名称不能与原名称相同';
      setInputModalError(msg);
      toast(msg);
      return { cancelled: true, reason: 'same_name' };
    }

    if (
      subdir === currentSnapshot.subdir &&
      hasDuplicateEntry(currentSnapshot.currentFiles, cleanNewName, { excludeName: name })
    ) {
      const msg = `名称 "${cleanNewName}" 已存在，请换一个名称`;
      setInputModalError(msg);
      toast(msg);
      return { cancelled: true, reason: 'duplicate_name_rejected' };
    }

    if (isWriteBusy) {
      toast('已有操作进行中，请稍候');
      return { cancelled: true, reason: 'write_busy' };
    }

    const targetSnapshot = currentSnapshot;
    const targetReqSeq = targetSnapshot.reqSeq;
    closeInputModal();
    isWriteBusy = true;

    try {
      const confirmed = await askWriteConfirmation({
        title: '重命名确认',
        target: {
          mountId: targetSnapshot.mountId,
          agentId: targetSnapshot.agentId,
          subdir,
        },
        oldName: name,
        newName: cleanNewName,
        message: `确认将 [${targetSnapshot.label}] ${subdir ? `/${subdir}/` : '/'}${name} 重命名为 "${cleanNewName}"？`,
      });
      if (!confirmed) {
        toast('已取消重命名');
        return { cancelled: true, reason: 'not_confirmed' };
      }
      if (!isTargetCurrent(targetSnapshot, targetReqSeq)) {
        toast('工作区目录已切换或已关闭，操作已安全取消');
        return { cancelled: true, reason: 'target_changed' };
      }
      const res = await service.rename(targetSnapshot, {
        subdir,
        oldName: name,
        newName: cleanNewName,
      });
      toast('重命名成功');
      await refreshAfterMutation(targetSnapshot, targetReqSeq);
      return res;
    } catch (err) {
      toast('重命名失败：' + (err?.message || String(err)));
      return { ok: false, error: err?.message || String(err) };
    } finally {
      isWriteBusy = false;
    }
  }

  /** 打开「移动到…」输入弹窗 */
  /** @param {WorkspaceRowTarget} target */
  function openMoveModal({ name, subdir, isDir }) {
    if (!isOpenState || !currentSnapshot) return;
    ensureDom();
    setInputModalError('');
    inputModalTitleEl.textContent = '移动到…';
    inputModalSubtitleEl.textContent = `当前位置：/${subdir || '根目录'} · ${name}`;
    inputModalBodyEl.innerHTML = '';

    const destInput = el('input', 'workspace-input-field');
    destInput.type = 'text';
    destInput.value = '';
    destInput.placeholder = '目标子目录（留空表示根目录）';
    destInput.setAttribute('aria-label', '目标子目录');
    destInput.addEventListener('input', () => setInputModalError(''));
    destInput.addEventListener('keydown', (e) => {
      if (e?.key === 'Enter') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof inputModalSubmitHandler === 'function') inputModalSubmitHandler();
      }
    });

    /** @type {{ label: string, dest: string }[]} */
    const quickTargets = [];
    if (subdir !== '') {
      quickTargets.push({ label: '根目录 ""', dest: '' });
    }
    if (subdir.includes('/')) {
      const parentSubdir = subdir.split('/').slice(0, -1).join('/');
      quickTargets.push({ label: `上级 (${parentSubdir})`, dest: parentSubdir });
    }
    const selfPath = subdir ? `${subdir}/${name}` : name;
    for (const f of currentSnapshot.currentFiles || []) {
      if (!f?.isDir) continue;
      const folderDest = currentSnapshot.subdir ? `${currentSnapshot.subdir}/${f.name}` : f.name;
      if (folderDest === subdir) continue;
      if (isDir && (folderDest === selfPath || folderDest.startsWith(`${selfPath}/`))) continue;
      if (!quickTargets.some((q) => q.dest === folderDest)) {
        quickTargets.push({ label: `📁 ${folderDest}`, dest: folderDest });
      }
    }

    if (quickTargets.length > 0) {
      inputModalBodyEl.appendChild(el('div', 'workspace-input-label', '快捷目标目录'));
      const quickWrap = el('div', 'workspace-quick-dests');
      for (const q of quickTargets) {
        const chip = el('button', 'workspace-quick-dest-btn', q.label);
        chip.type = 'button';
        chip.setAttribute('data-dest', q.dest);
        chip.addEventListener('click', () => {
          destInput.value = q.dest;
          setInputModalError('');
        });
        quickWrap.appendChild(chip);
      }
      inputModalBodyEl.appendChild(quickWrap);
    }

    inputModalBodyEl.appendChild(el('div', 'workspace-input-label', '目标子目录路径'));
    inputModalBodyEl.appendChild(destInput);
    inputModalSubmitBtn.textContent = '移动';
    inputModalSubmitHandler = () => {
      void handleMoveSubmit({ name, subdir, isDir }, destInput.value);
    };

    inputModalEl.hidden = false;
    inputModalEl.setAttribute('aria-hidden', 'false');
    if (typeof destInput.focus === 'function') destInput.focus();
  }

  /**
   * @param {WorkspaceRowTarget} target
   * @param {unknown} rawDest
   */
  async function handleMoveSubmit({ name, subdir, isDir }, rawDest) {
    if (!isOpenState || !currentSnapshot) return { cancelled: true };
    let cleanDest;
    try {
      cleanDest = normalizeSubdir(rawDest);
    } catch (err) {
      const msg = `目标路径不合法（${err?.message || String(err)}）`;
      setInputModalError(msg);
      toast(msg);
      return { cancelled: true, reason: 'invalid_destination' };
    }

    if (cleanDest === subdir) {
      const msg = '目标目录与当前目录相同';
      setInputModalError(msg);
      toast(msg);
      return { cancelled: true, reason: 'same_destination' };
    }

    const selfPath = subdir ? `${subdir}/${name}` : name;
    if (isDir && (cleanDest === selfPath || cleanDest.startsWith(`${selfPath}/`))) {
      const msg = '不能将文件夹移动到自身或其子目录下';
      setInputModalError(msg);
      toast(msg);
      return { cancelled: true, reason: 'invalid_destination' };
    }

    if (isWriteBusy) {
      toast('已有操作进行中，请稍候');
      return { cancelled: true, reason: 'write_busy' };
    }

    const targetSnapshot = currentSnapshot;
    const targetReqSeq = targetSnapshot.reqSeq;
    closeInputModal();
    isWriteBusy = true;

    try {
      const confirmed = await askWriteConfirmation({
        title: '移动确认',
        target: {
          mountId: targetSnapshot.mountId,
          agentId: targetSnapshot.agentId,
          subdir,
        },
        name,
        destSubdir: cleanDest,
        message: `确认将 "${name}" 从 /${subdir || '根目录'} 移动到 /${cleanDest || '根目录'}？`,
      });
      if (!confirmed) {
        toast('已取消移动');
        return { cancelled: true, reason: 'not_confirmed' };
      }
      if (!isTargetCurrent(targetSnapshot, targetReqSeq)) {
        toast('工作区目录已切换或已关闭，操作已安全取消');
        return { cancelled: true, reason: 'target_changed' };
      }
      const res = await service.move(targetSnapshot, {
        subdir,
        name,
        destSubdir: cleanDest,
      });
      toast('移动成功');
      await refreshAfterMutation(targetSnapshot, targetReqSeq);
      return res;
    } catch (err) {
      toast('移动失败：' + (err?.message || String(err)));
      return { ok: false, error: err?.message || String(err) };
    } finally {
      isWriteBusy = false;
    }
  }

  /** 执行「移入回收站」安全删除 */
  /** @param {WorkspaceRowTarget} target */
  async function executeSafeDelete({ name, subdir, isDir }) {
    if (!isOpenState || !currentSnapshot) return { cancelled: true };
    if (isWriteBusy) {
      toast('已有操作进行中，请稍候');
      return { cancelled: true, reason: 'write_busy' };
    }

    const targetSnapshot = currentSnapshot;
    const targetReqSeq = targetSnapshot.reqSeq;
    isWriteBusy = true;

    try {
      const confirmed = await askWriteConfirmation({
        title: '移入回收站确认',
        target: {
          mountId: targetSnapshot.mountId,
          agentId: targetSnapshot.agentId,
          subdir,
        },
        name,
        isDir,
        message: `确认将 [${targetSnapshot.label}] ${subdir ? `/${subdir}/` : '/'}${name} 移入回收站？`,
      });
      if (!confirmed) {
        toast('已取消移入回收站');
        return { cancelled: true, reason: 'not_confirmed' };
      }
      if (!isTargetCurrent(targetSnapshot, targetReqSeq)) {
        toast('工作区目录已切换或已关闭，操作已安全取消');
        return { cancelled: true, reason: 'target_changed' };
      }
      const res = await service.safeDelete(targetSnapshot, {
        subdir,
        name,
      });
      toast('已移入回收站');
      await refreshAfterMutation(targetSnapshot, targetReqSeq);
      return res;
    } catch (err) {
      toast('移入回收站失败：' + (err?.message || String(err)));
      return { ok: false, error: err?.message || String(err) };
    } finally {
      isWriteBusy = false;
    }
  }

  function isTargetCurrent(snapshot, reqSeq) {
    return (
      isOpenState &&
      currentSnapshot === snapshot &&
      currentSnapshot?.reqSeq === reqSeq
    );
  }

  /** 整个选择/确认/读取/上传流程共用一把锁，进入时立即占用，finally 释放。 */
  function tryAcquireUploadLock() {
    if (isUploading) return false;
    isUploading = true;
    return true;
  }

  /** Windows 真实部署大小写不敏感：已列文件名与批内名称统一 toLowerCase 查重。 */
  function collectDuplicateNames(snapshot, names) {
    const existing = new Set(
      (snapshot.currentFiles || []).map((f) => String(f?.name ?? '').toLowerCase())
    );
    const seen = new Set();
    const duplicates = [];
    for (const name of names) {
      const key = name.toLowerCase();
      if (existing.has(key) || seen.has(key)) duplicates.push(name);
      seen.add(key);
    }
    return duplicates;
  }

  /** 写操作确认：缺省/异常/false/任何非严格 true 都 fail-closed。 */
  async function askUploadConfirmation(snapshot, names) {
    try {
      const answer = await confirmAction({
        title: '上传文件确认',
        target: {
          mountId: snapshot.mountId,
          agentId: snapshot.agentId,
          subdir: snapshot.subdir,
        },
        fileNames: [...names],
        message: `确认上传 ${names.length} 个文件至 [${snapshot.label}] /${snapshot.subdir || ''}：\n${names.join(', ')}？`,
      });
      return answer === true;
    } catch (_) {
      return false;
    }
  }

  /**
   * 处理已编码文件的上传（集成 API）。
   * 进入时捕获目标快照；确认/上传每个 await 恢复后都校验目标仍然有效。
   */
  async function handleFilesSelected(fileObjects) {
    if (!Array.isArray(fileObjects) || !fileObjects.length) return { cancelled: true };
    if (!currentSnapshot || !isOpenState) return { cancelled: true };
    if (!tryAcquireUploadLock()) {
      toast('已有上传任务进行中，请稍候');
      return { cancelled: true, reason: 'upload_busy' };
    }

    // 在第一个 await 之前冻结目标快照与序号
    const targetSnapshot = currentSnapshot;
    const targetReqSeq = targetSnapshot.reqSeq;
    const selected = fileObjects.slice();

    try {
      let names;
      try {
        names = selected.map((f) => validateFileName(f?.name));
      } catch (err) {
        toast(`拒绝上传：文件名不合法（${err.message || String(err)}）`);
        return { cancelled: true, reason: 'invalid_file_name', error: err.message || String(err) };
      }

      const duplicates = collectDuplicateNames(targetSnapshot, names);
      if (duplicates.length > 0) {
        toast(`拒绝上传：文件 "${duplicates.join(', ')}" 已存在。为防止无原子 noclobber 意外覆盖，请在本地改名后重试。`);
        return { cancelled: true, reason: 'duplicate_name_rejected' };
      }

      const confirmed = await askUploadConfirmation(targetSnapshot, names);
      if (!confirmed) {
        toast('已取消上传');
        return { cancelled: true, reason: 'not_confirmed' };
      }

      // 确认挂起恢复后，目标可能已换 root/目录或关闭
      if (!isTargetCurrent(targetSnapshot, targetReqSeq)) {
        toast('工作区目录已切换或已关闭，上传已安全取消');
        return { cancelled: true, reason: 'target_changed' };
      }

      toast('正在上传文件…');
      const uploadFiles = selected.map((f, i) => ({
        name: names[i],
        contentBase64: f?.contentBase64,
      }));
      const res = await service.upload(targetSnapshot, {
        subdir: targetSnapshot.subdir,
        files: uploadFiles,
      });

      if (res && res.ok === false) {
        const failedItems = (res.results || []).filter((r) => !r.ok);
        const failMsg = failedItems.map((f) => `${f.name}: ${f.error}`).join('; ');
        toast(`部分文件上传失败：${failMsg}`);
      } else {
        toast('文件上传成功');
      }

      // 仅当目标快照仍为当前活跃快照且抽屉仍打开时刷新
      if (isTargetCurrent(targetSnapshot, targetReqSeq)) {
        await loadFiles(targetSnapshot);
      }
      return res;
    } catch (err) {
      toast('上传失败：' + (err.message || String(err)));
      throw err;
    } finally {
      isUploading = false;
    }
  }

  /**
   * 处理原生 File 列表上传：
   * 1. 进入即占锁并冻结目标；所有 File 先做 size/count/total/名称检查；
   * 2. 一次明确目标与文件列表确认；
   * 3. 单 file 读取 Base64 -> 单 file upload -> 释放 Base64 -> 下一个，绝不批量堆积。
   */
  async function handleFileInputFiles(files) {
    if (!Array.isArray(files) || !files.length) return { cancelled: true };
    if (!currentSnapshot || !isOpenState) return { cancelled: true };
    if (!tryAcquireUploadLock()) {
      toast('已有上传任务进行中，请稍候');
      return { cancelled: true, reason: 'upload_busy' };
    }

    const targetSnapshot = currentSnapshot;
    const targetReqSeq = targetSnapshot.reqSeq;
    const fileList = files.slice();
    let activeFile = null;

    try {
      if (fileList.length > MOBILE_MAX_UPLOAD_FILES_COUNT) {
        const msg = `文件数量超过限制（最多 ${MOBILE_MAX_UPLOAD_FILES_COUNT} 个）`;
        toast(msg);
        throw new Error(msg);
      }

      let totalSize = 0;
      const names = [];
      for (const f of fileList) {
        const name = validateFileName(f?.name);
        const size = f?.size;
        if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
          const msg = `文件 "${name}" 的大小无效`;
          toast(msg);
          throw new Error(msg);
        }
        if (size === 0) {
          const msg = `文件 "${name}" 为 0 字节，暂不支持空文件上传`;
          toast(msg);
          throw new Error(msg);
        }
        if (size > MOBILE_MAX_SINGLE_FILE_BYTES) {
          const msg = `文件 "${name}" (${formatSize(size)}) 超过单文件 10MiB 限制`;
          toast(msg);
          throw new Error(msg);
        }
        totalSize += size;
        if (totalSize > MOBILE_MAX_TOTAL_UPLOAD_BYTES) {
          const msg = `上传总大小 (${formatSize(totalSize)}) 超过 20MiB 限制`;
          toast(msg);
          throw new Error(msg);
        }
        names.push(name);
      }

      const duplicates = collectDuplicateNames(targetSnapshot, names);
      if (duplicates.length > 0) {
        toast(`拒绝上传：文件 "${duplicates.join(', ')}" 已存在。为防止无原子 noclobber 意外覆盖，请在本地改名后重试。`);
        return { cancelled: true, reason: 'duplicate_name_rejected' };
      }

      const confirmed = await askUploadConfirmation(targetSnapshot, names);
      if (!confirmed) {
        toast('已取消上传');
        return { cancelled: true, reason: 'not_confirmed' };
      }

      if (!isTargetCurrent(targetSnapshot, targetReqSeq)) {
        toast('工作区目录已切换或已关闭，上传已安全取消');
        return { cancelled: true, reason: 'target_changed' };
      }

      toast('正在上传文件…');
      const results = [];
      let failed = false;

      for (let i = 0; i < fileList.length; i += 1) {
        if (!isTargetCurrent(targetSnapshot, targetReqSeq)) {
          toast('工作区目录已切换或已关闭，上传已安全取消');
          return { cancelled: true, ok: false, results };
        }

        const name = names[i];
        let b64 = null;
        activeFile = fileList[i];

        try {
          b64 = await readFileAsBase64(activeFile);
        } catch (err) {
          results.push({ name, ok: false, error: 'read_failed: ' + (err.message || String(err)) });
          failed = true;
          break;
        } finally {
          activeFile = null;
        }

        // 读取期间换 root/close：不得 POST，也不得借用新 root
        if (!isTargetCurrent(targetSnapshot, targetReqSeq)) {
          b64 = null;
          toast('工作区目录已切换或已关闭，上传已安全取消');
          return { cancelled: true, ok: false, results };
        }

        try {
          const res = await service.upload(targetSnapshot, {
            subdir: targetSnapshot.subdir,
            files: [{ name, contentBase64: b64 }],
          });

          if (res && res.ok === false) {
            const items = Array.isArray(res.results) && res.results.length
              ? res.results
              : [{ name, ok: false, error: res.error || 'upload_failed' }];
            results.push(...items);
            failed = true;
          } else {
            const item = (res?.results || []).find((r) => r.name === name) || { name, ok: true };
            results.push(item);
            if (item.ok === false) failed = true;
          }
        } catch (err) {
          results.push({ name, ok: false, error: err.message || String(err) });
          failed = true;
        } finally {
          // 单文件 Base64 与 File 引用都不继续持有
          b64 = null;
          activeFile = null;
        }

        if (failed) break;
      }

      if (failed) {
        const failedItems = results.filter((r) => r.ok === false);
        const failMsg = failedItems.map((f) => `${f.name}: ${f.error || 'upload_failed'}`).join('; ');
        toast(`部分文件上传失败：${failMsg}`);
      } else {
        toast('文件上传成功');
      }

      if (isTargetCurrent(targetSnapshot, targetReqSeq)) {
        await loadFiles(targetSnapshot);
      }

      return { ok: !failed, results };
    } finally {
      activeFile = null;
      isUploading = false;
    }
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const url = String(reader.result || '');
        const comma = url.indexOf(',');
        resolve(comma >= 0 ? url.slice(comma + 1) : url);
      };
      reader.onerror = () => reject(reader.error || new Error('read_file_failed'));
      reader.readAsDataURL(file);
    });
  }

  /**
   * 校验当前预览上下文是否仍然有效（未关抽屉、未关预览、未换根/目录、无更新的预览请求）。
   *
   * @param {number} seq
   * @param {WorkspaceSnapshot} snapshot
   * @returns {boolean}
   */
  function isPreviewContextValid(seq, snapshot) {
    return (
      seq === currentPreviewSeq &&
      isOpenState &&
      !!currentSnapshot &&
      currentSnapshot.reqSeq === snapshot.reqSeq &&
      currentSnapshot.mountId === snapshot.mountId &&
      currentSnapshot.agentId === snapshot.agentId
    );
  }

  /**
   * 安全预览文件；未截断的文本/Markdown 文件支持内联编辑与确认保存。
   * - 拦截未知或大型二进制，不无端发起网络拉取；
   * - 文本文件走 readTextPreview (<=64KiB)，严格 textContent 展示，超限截断为只读；
   * - 栅格图片走 readFullBytes (<=8MiB)，magic bytes 嗅探，生成 ObjectURL，关闭或换根及时 revoke；
   * - 引入 currentPreviewSeq，慢请求不覆盖快请求或已关闭的预览。
   *
   * @param {string} filename
   * @param {{ subdir?: string }} [options]
   */
  async function previewFile(filename, { subdir } = {}) {
    if (!currentSnapshot || !isOpenState) return;
    ensureDom();
    closePreview();

    const thisPreviewSeq = ++currentPreviewSeq;
    const previewSnapshot = currentSnapshot;
    const targetSubdir = subdir !== undefined ? normalizeSubdir(subdir) : previewSnapshot.subdir;

    previewTitleEl.textContent = `预览：${filename}`;
    previewBodyEl.innerHTML = '';
    previewBodyEl.appendChild(el('div', 'workspace-loading', '正在读取预览内容…'));
    previewModalEl.hidden = false;

    const downloadHref = service.downloadUrl(previewSnapshot, {
      subdir: targetSubdir,
      name: filename,
    });

    // 关键优化 5：未知或不支持的二进制类型直接引导下载，绝不先拉取 8MiB
    if (!isTextPreviewable(filename) && !mightBeRasterImage(filename)) {
      renderUnsupportedPreview(filename, '此文件类型暂不支持在线安全预览，请直接下载。', downloadHref);
      return;
    }

    try {
      // 关键优化 5：文本文件走有界 readTextPreview，最多读 64KiB，不读全量 8MiB
      if (isTextPreviewable(filename)) {
        const res = await service.readTextPreview(previewSnapshot, {
          subdir: targetSubdir,
          name: filename,
          maxBytes: TEXT_PREVIEW_MAX_BYTES,
        });

        // 关键修复 4：检查 previewSeq 序号与上下文有效性
        if (!isPreviewContextValid(thisPreviewSeq, previewSnapshot)) {
          return;
        }

        showTextOrMarkdownPreview(filename, res, {
          snapshot: previewSnapshot,
          subdir: targetSubdir,
          downloadHref,
        });
        return;
      }

      // 栅格图片走 readFullBytes
      const res = await service.readFullBytes(previewSnapshot, {
        subdir: targetSubdir,
        name: filename,
      });

      // 关键修复 4：检查 previewSeq 序号与上下文有效性
      if (!isPreviewContextValid(thisPreviewSeq, previewSnapshot)) {
        return;
      }

      if (res.oversized) {
        renderUnsupportedPreview(
          filename,
          `图片较大（${formatSize(res.totalBytes)}），超出安全在线预览限制，请直接下载。`,
          downloadHref
        );
        return;
      }

      const bytes = res.bytes;
      const detectedMime = detectRasterImageMime(bytes);

      if (detectedMime) {
        previewBodyEl.innerHTML = '';
        const blob = new Blob([bytes], { type: detectedMime });
        if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          activePreviewUrl = URL.createObjectURL(blob);
          currentPreviewDownloadHref = typeof downloadHref === 'string' ? downloadHref : '';
          syncPreviewHeaderButtons();
          const img = doc.createElement('img');
          img.className = 'workspace-preview-img';
          img.alt = filename;
          img.setAttribute('src', activePreviewUrl);
          img.src = activePreviewUrl;
          previewBodyEl.appendChild(img);
        } else {
          renderUnsupportedPreview(filename, '环境不支持 ObjectURL，请直接下载。', downloadHref);
        }
        return;
      }

      renderUnsupportedPreview(filename, '非受支持的光栅图片格式，请直接下载。', downloadHref);
    } catch (err) {
      if (!isPreviewContextValid(thisPreviewSeq, previewSnapshot)) {
        return;
      }
      const tooLarge = err?.status === 413;
      renderUnsupportedPreview(
        filename,
        tooLarge
          ? '文件超过宿主 20MiB 分块读取上限，无法在线预览，请直接下载。'
          : `读取失败：${err.message || String(err)}`,
        downloadHref
      );
    }
  }

  async function writeTextToClipboard(text) {
    if (typeof copyText === 'function') {
      const ok = await copyText(text);
      return ok !== false;
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // 某些 Android WebView 环境禁用了 Clipboard API，继续走 textarea fallback
      }
    }
    if (!doc.body || typeof doc.execCommand !== 'function') return false;
    const area = doc.createElement('textarea');
    area.value = text;
    if (area.style) {
      area.style.position = 'fixed';
      area.style.opacity = '0';
      area.style.left = '-9999px';
    }
    doc.body.appendChild(area);
    let copied = false;
    try {
      if (typeof area.focus === 'function') area.focus();
      if (typeof area.select === 'function') area.select();
      copied = Boolean(doc.execCommand('copy'));
    } catch {
      copied = false;
    } finally {
      if (typeof area.remove === 'function') area.remove();
      else doc.body.removeChild?.(area);
    }
    return copied;
  }

  async function handleCopyPreviewText() {
    if (!previewState || previewState.editMode) return;
    const copied = await writeTextToClipboard(previewState.text);
    if (!copied) {
      toast('复制失败，请长按正文选择');
      return;
    }
    if (previewCopyResetTimer) {
      clearTimeout(previewCopyResetTimer);
      previewCopyResetTimer = null;
    }
    if (previewCopyBtn) {
      previewCopyBtn.textContent = '已复制';
      previewCopyResetTimer = setTimeout(() => {
        previewCopyResetTimer = null;
        if (previewCopyBtn) previewCopyBtn.textContent = '复制';
      }, 1500);
    }
    toast('已复制文件内容');
  }

  function syncPreviewHeaderButtons() {
    const isTextView = !!previewState && !previewState.editMode;
    const isCodeView = isTextView && (previewState.renderedHtml == null || previewState.rawMode);

    if (previewModeBtn) {
      const showModeBtn = isTextView && previewState.renderedHtml != null;
      if (!showModeBtn) {
        previewModeBtn.hidden = true;
        previewModeBtn.textContent = '源码';
        previewModeBtn.setAttribute('aria-pressed', 'false');
      } else {
        previewModeBtn.hidden = false;
        previewModeBtn.textContent = previewState.rawMode ? '排版' : '源码';
        previewModeBtn.setAttribute('aria-pressed', String(previewState.rawMode));
      }
    }
    if (previewWrapBtn) {
      previewWrapBtn.hidden = !isCodeView;
      const nowrap = Boolean(isCodeView && previewState?.nowrap);
      previewWrapBtn.textContent = nowrap ? '自动换行' : '不换行';
      previewWrapBtn.setAttribute('aria-pressed', String(nowrap));
    }
    if (previewCopyBtn) {
      previewCopyBtn.hidden = !isTextView;
    }
    if (previewDownloadBtn) {
      previewDownloadBtn.hidden = !currentPreviewDownloadHref || Boolean(previewState?.editMode);
    }
    if (previewEditBtn) {
      previewEditBtn.hidden = !(previewState && previewState.editable && !previewState.editMode);
    }
  }

  function resetPreviewMode() {
    previewState = null;
    currentPreviewDownloadHref = '';
    if (previewCopyResetTimer) {
      clearTimeout(previewCopyResetTimer);
      previewCopyResetTimer = null;
    }
    if (previewCopyBtn) previewCopyBtn.textContent = '复制';
    syncPreviewHeaderButtons();
    if (previewBodyEl) {
      previewBodyEl.classList.remove('is-doc');
      previewBodyEl.scrollTop = 0;
    }
  }

  /**
   * @param {string} filename
   * @param {{ text: string, truncated?: boolean }} res
   * @param {{ snapshot: WorkspaceSnapshot, subdir: string, downloadHref?: string }} ctx
   */
  function showTextOrMarkdownPreview(filename, res, { snapshot, subdir, downloadHref = '' }) {
    previewBodyEl.classList.add('is-doc');
    currentPreviewDownloadHref = typeof downloadHref === 'string' ? downloadHref : '';
    const text = typeof res?.text === 'string' ? res.text : String(res?.text ?? '');
    const truncated = !!res?.truncated;
    const editable = isTextPreviewable(filename) && !truncated;
    let renderedHtml = null;
    if (isMarkdownFile(filename) && typeof renderMarkdown === 'function') {
      try {
        const out = renderMarkdown(text);
        if (typeof out === 'string') renderedHtml = out;
      } catch {
        // Markdown 渲染异常时降级为纯文本预览
        renderedHtml = null;
      }
    }

    previewState = {
      snapshot,
      subdir,
      filename,
      text,
      truncated,
      renderedHtml,
      rawMode: false,
      nowrap: false,
      editMode: false,
      isSaving: false,
      editable,
    };
    syncPreviewHeaderButtons();
    renderTextPreviewBody(previewState);
  }

  function enterPreviewEditMode() {
    if (!previewState || !previewState.editable || previewState.editMode) return;
    previewState.editMode = true;
    syncPreviewHeaderButtons();
    renderPreviewEditor(previewState);
  }

  /** @param {PreviewState} state */
  function renderPreviewEditor(state) {
    if (!previewBodyEl || !state) return;
    previewBodyEl.classList.add('is-doc');
    previewBodyEl.innerHTML = '';
    previewBodyEl.scrollTop = 0;

    const wrap = el('div', 'workspace-preview-editor-wrap');
    const textarea = el('textarea', 'workspace-preview-editor');
    textarea.value = state.text;
    textarea.setAttribute('aria-label', `编辑 ${state.filename}`);

    const actions = el('div', 'workspace-preview-editor-actions');
    const cancelBtn = el('button', 'workspace-preview-cancel-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => {
      if (!previewState || previewState.isSaving) return;
      previewState.editMode = false;
      syncPreviewHeaderButtons();
      renderTextPreviewBody(previewState);
    });

    const saveBtn = el('button', 'workspace-preview-save-btn', '保存修改');
    saveBtn.type = 'button';
    saveBtn.addEventListener('click', () => {
      void savePreviewEdit(textarea, saveBtn, cancelBtn);
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    wrap.appendChild(textarea);
    wrap.appendChild(actions);
    previewBodyEl.appendChild(wrap);

    if (typeof textarea.focus === 'function') textarea.focus();
  }

  /**
   * @param {HTMLTextAreaElement} textarea
   * @param {HTMLButtonElement} saveBtn
   * @param {HTMLButtonElement} cancelBtn
   */
  async function savePreviewEdit(textarea, saveBtn, cancelBtn) {
    if (!previewState || !previewState.editable || !previewState.editMode || previewState.isSaving) {
      return { cancelled: true };
    }
    if (isWriteBusy) {
      toast('已有操作进行中，请稍候');
      return { cancelled: true, reason: 'write_busy' };
    }

    const targetPreviewSeq = currentPreviewSeq;
    const targetSnapshot = previewState.snapshot;
    const targetSubdir = previewState.subdir;
    const targetFilename = previewState.filename;
    const newContent = String(textarea?.value ?? '');

    isWriteBusy = true;
    previewState.isSaving = true;
    if (saveBtn) saveBtn.disabled = true;
    if (cancelBtn) cancelBtn.disabled = true;

    try {
      const confirmed = await askWriteConfirmation({
        title: '保存文件确认',
        target: {
          mountId: targetSnapshot.mountId,
          agentId: targetSnapshot.agentId,
          subdir: targetSubdir,
        },
        fileNames: [targetFilename],
        message: `确认保存对 [${targetSnapshot.label}] ${targetSubdir ? `/${targetSubdir}/` : '/'}${targetFilename} 的修改？`,
      });

      if (!confirmed) {
        toast('已取消保存');
        return { cancelled: true, reason: 'not_confirmed' };
      }

      if (!isPreviewOpen() || !isPreviewContextValid(targetPreviewSeq, targetSnapshot) || !previewState) {
        toast('预览已关闭或工作区已切换，保存已安全取消');
        return { cancelled: true, reason: 'target_changed' };
      }

      const res = await service.writeText(targetSnapshot, {
        subdir: targetSubdir,
        name: targetFilename,
        content: newContent,
      });

      if (!isPreviewOpen() || !isPreviewContextValid(targetPreviewSeq, targetSnapshot) || !previewState) {
        return { cancelled: true, reason: 'target_changed' };
      }

      let renderedHtml = null;
      if (isMarkdownFile(targetFilename) && typeof renderMarkdown === 'function') {
        try {
          const out = renderMarkdown(newContent);
          if (typeof out === 'string') renderedHtml = out;
        } catch {
          renderedHtml = null;
        }
      }

      previewState.text = newContent;
      previewState.renderedHtml = renderedHtml;
      previewState.editMode = false;
      previewState.isSaving = false;
      syncPreviewHeaderButtons();
      renderTextPreviewBody(previewState);
      toast('文件保存成功');

      if (searchQuery) {
        dirDirtyDuringSearch = true;
        await executeSearch(searchQuery);
      } else if (currentSnapshot && currentSnapshot.subdir === targetSubdir) {
        await loadFiles(currentSnapshot);
        if (previewState && currentSnapshot && currentSnapshot.reqSeq === targetSnapshot.reqSeq) {
          previewState.snapshot = currentSnapshot;
        }
      }
      return res;
    } catch (err) {
      toast('保存失败：' + (err?.message || String(err)));
      return { ok: false, error: err?.message || String(err) };
    } finally {
      isWriteBusy = false;
      if (previewState) previewState.isSaving = false;
      if (saveBtn) saveBtn.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
    }
  }

  function renderTextPreviewBody({ text, truncated, renderedHtml, rawMode, nowrap }) {
    previewBodyEl.innerHTML = '';
    previewBodyEl.scrollTop = 0;

    if (truncated) {
      const hint = el(
        'div',
        'workspace-preview-truncated workspace-subtitle',
        '（文件较长，已仅展示前 64KiB 内容；当前为只读模式，完整内容请下载查看）'
      );
      previewBodyEl.appendChild(hint);
    }

    if (renderedHtml != null && !rawMode) {
      const docNode = el('div', 'workspace-preview-md md');
      docNode.innerHTML = renderedHtml;
      previewBodyEl.appendChild(docNode);
      hydrateMath(docNode, { doc });
      return;
    }

    const pre = el('pre', nowrap ? 'workspace-preview-text is-nowrap' : 'workspace-preview-text');
    // 关键安全点：纯文本与源码视图严格走 textContent，绝不用 innerHTML
    pre.textContent = text;
    previewBodyEl.appendChild(pre);
  }

  function renderUnsupportedPreview(filename, message, downloadHref) {
    resetPreviewMode();
    previewBodyEl.innerHTML = '';
    const box = el('div', 'workspace-preview-unsupported');
    box.appendChild(el('div', '', message));

    const dlBtn = el('a', 'workspace-upload-btn', '立即下载文件');
    dlBtn.setAttribute('href', downloadHref);
    dlBtn.setAttribute('download', filename);
    dlBtn.addEventListener('click', (e) => {
      e.preventDefault();
      download(downloadHref, { onReject: () => toast('这个文件没有 App 认的下载地址，暂时下不了') });
    });
    box.appendChild(dlBtn);

    previewBodyEl.appendChild(box);
  }

  function closePreview() {
    currentPreviewSeq += 1; // 关键修复 4：递增使在途预览回包失效
    resetPreviewMode();
    if (activePreviewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(activePreviewUrl);
      activePreviewUrl = null;
    }
    if (previewModalEl) {
      blurFocusWithin(doc, previewModalEl);
      previewModalEl.hidden = true;
    }
  }

  return {
    open,
    close,
    back,
    isOpen,
    setRoots,
    navigateTo,
    previewFile,
    closePreview,
    handleFilesSelected,
    handleFileInputFiles,
  };
}
