/* web/session-export-wiring.js — #btnMenu（「更多」）菜单 + 会话导出预览弹层接线
 *
 * 管什么：
 *  - 接管聊天页右上角 #btnMenu（「更多」）：基于 web/anchored-popover.js 弹出菜单，
 *    提供「导出 Markdown」「导出长图」，并在 isDebug() 为真时保留「调试日志」入口；
 *  - 打开导出预览模态框：展示格式化 Markdown 或分页长图预览，提供「复制 Markdown」、
 *    非 APK 浏览器下的「下载 .md」，以及带分页进度的「保存长图」；
 *  - 与 app.js / diagnostics-panel.js 低耦合：全部能力通过 options 注入，支持 back() / destroy()。
 */

import { createAnchoredPopover } from './anchored-popover.js';
import { blurFocusWithin, hideOverlaySafely } from './dom-focus.js';
import { formatBytes } from './attach.js';

/**
 * 创建 #btnMenu 与会话导出弹层接线器。
 *
 * @param {object} options
 * @param {HTMLElement|any|null} [options.menuBtn]
 * @param {() => ({ sessionId?: string|null, path?: string|null, title?: string|null, agentName?: string|null, createdAt?: any }|null)} options.getSession
 * @param {() => string} [options.getAgentName]
 * @param {() => boolean} [options.isDebug]
 * @param {() => void} [options.onOpenDebug]
 * @param {(() => void)|null} [options.onOpenSubConversations]
 * @param {(pathname: string, init?: object) => Promise<any>} options.api
 * @param {(msg: string, opts?: { level?: 'info'|'error' }) => void} [options.flash]
 * @param {any} [options.anchoredPopover] 可注入 createAnchoredPopover 工厂或已建好的 popover 实例
 * @param {{ save: (item: { src: string, alt?: string }) => Promise<any> }|null} [options.imageSaver]
 * @param {any} [options.nativeBridge]
 * @param {Document|null} [options.document]
 * @param {(w: number, h: number) => any} [options.createCanvas]
 * @param {(dataUrl: string) => Promise<any>} [options.loadImage]
 * @param {Function} [options.fetchImpl]
 * @param {(text: string) => Promise<{ ok: boolean, message?: string }>} [options.copyText]
 * @param {any} [options.URLImpl]
 */
export function createSessionExportWiring(options) {
  const {
    menuBtn = null,
    getSession,
    getAgentName = () => 'Hana',
    isDebug = () => false,
    onOpenDebug = () => {},
    onOpenSubConversations = null,
    api,
    flash = () => {},
    anchoredPopover = createAnchoredPopover,
    imageSaver = null,
    nativeBridge = null,
    document: doc = globalThis.document || null,
    createCanvas = null,
    loadImage = undefined,
    fetchImpl = undefined,
    copyText = null,
    URLImpl = undefined,
  } = options || {};
  if (!doc) throw new TypeError('createSessionExportWiring requires { document }');
  if (typeof api !== 'function') throw new TypeError('createSessionExportWiring requires { api }');
  if (typeof getSession !== 'function') throw new TypeError('createSessionExportWiring requires { getSession }');

  let mounted = false;
  let destroyed = false;
  let loadEpoch = 0;

  let popover = null;
  let modalOverlay = null;
  let modalTitleEl = null;
  let modalSubEl = null;
  let modalBodyEl = null;
  let modalHintEl = null;
  let modalActionsEl = null;

  /** @type {'markdown'|'image'|null} */
  let activeMode = null;
  let currentSessionData = null;
  let currentMarkdown = '';
  let currentPages = [];
  let saveInFlightEpoch = 0;
  /** 本次导出的取消手柄；关闭 / 重开 / destroy 都要中止它 @type {AbortController|null} */
  let exportController = null;
  /** @type {Promise<typeof import('./session-export.js')>|null} */
  let sessionExportModPromise = null;
  /** @type {typeof import('./session-export.js')|null} */
  let sessionExportMod = null;

  function ensureSessionExport() {
    if (sessionExportMod) return Promise.resolve(sessionExportMod);
    if (!sessionExportModPromise) {
      sessionExportModPromise = import('./session-export.js').then(
        (mod) => {
          sessionExportMod = mod;
          return mod;
        },
        (err) => {
          sessionExportModPromise = null;
          throw err;
        },
      );
    }
    return sessionExportModPromise;
  }

  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };

  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function isAbortError(err) {
    return Boolean(err && typeof err === 'object' && err.name === 'AbortError');
  }

  /** 摘掉预览图前先断开 dataURL 引用：隐藏的 DOM 不该继续持有上一会话的图片。 */
  function releasePreviewImages(node) {
    if (!node) return;
    for (const child of node.children || []) {
      if (String(child.tagName || '').toLowerCase() === 'img') {
        child.src = '';
        child.removeAttribute?.('src');
      }
      releasePreviewImages(child);
    }
  }

  /** 清掉上一会话的缓存数据与预览/操作 DOM（关闭、重开、销毁、登出共用）。 */
  function clearExportState() {
    currentSessionData = null;
    currentMarkdown = '';
    currentPages = [];
    if (modalBodyEl) {
      releasePreviewImages(modalBodyEl);
      clearNode(modalBodyEl);
    }
    if (modalActionsEl) clearNode(modalActionsEl);
    if (modalSubEl) modalSubEl.textContent = '';
    if (modalHintEl) modalHintEl.textContent = '';
  }

  /** 中止当前导出任务；调用方负责确保不会误清新任务的控制器。 */
  function abortExportTask() {
    const controller = exportController;
    exportController = null;
    if (!controller) return;
    controller.abort();
  }

  function positionMenuBelowTrigger() {
    const surface = popover?.surface;
    if (!surface || !menuBtn || typeof menuBtn.getBoundingClientRect !== 'function') return;
    const rect = menuBtn.getBoundingClientRect();
    if (!rect || rect.height <= 0) return;
    // #btnMenu 位于顶部导航栏，需要向下展开而非像底部输入按钮那样向上浮出
    if (rect.top < 160 && surface.style) {
      const win = doc.defaultView;
      const vw = win?.innerWidth || doc.documentElement?.clientWidth || 390;
      surface.style.bottom = 'auto';
      surface.style.top = `${Math.round(rect.bottom + 8)}px`;
      surface.style.left = 'auto';
      surface.style.right = `${Math.max(12, Math.round(vw - rect.right))}px`;
    }
  }

  function renderMenuItems() {
    const surface = popover?.surface;
    if (!surface) return;
    clearNode(surface);

    const addItem = (action, label) => {
      const btn = el('button', 'export-menu-item', label);
      btn.type = 'button';
      btn.setAttribute('data-export-action', action);
      btn.addEventListener('click', () => {
        closeMenu();
        if (action === 'sub-conversations') onOpenSubConversations?.();
        else if (action === 'markdown') void openExport('markdown');
        else if (action === 'image') void openExport('image');
        else if (action === 'debug') onOpenDebug?.();
      });
      surface.appendChild(btn);
      return btn;
    };

    if (typeof onOpenSubConversations === 'function') {
      addItem('sub-conversations', '子对话');
      surface.appendChild(el('div', 'export-menu-divider'));
    }
    addItem('markdown', '导出 Markdown');
    addItem('image', '导出长图');
    if (isDebug?.()) {
      surface.appendChild(el('div', 'export-menu-divider'));
      addItem('debug', '调试日志');
    }
    positionMenuBelowTrigger();
  }

  function ensurePopover() {
    if (popover) return popover;
    if (anchoredPopover && typeof anchoredPopover === 'object' && typeof anchoredPopover.open === 'function') {
      popover = anchoredPopover;
      return popover;
    }
    const factory = typeof anchoredPopover === 'function' ? anchoredPopover : createAnchoredPopover;
    popover = factory({
      document: doc,
      getElement: (id) => (id === 'btnMenu' ? menuBtn : doc.getElementById?.(id)),
      rootId: 'exportMenuPopover',
      rootClass: 'export-menu',
      backdropClass: 'export-menu-backdrop',
      surfaceClass: 'export-menu-surface',
      ariaLabel: '更多操作',
      fallbackTriggerByTarget: { home: 'btnMenu', chat: 'btnMenu' },
      onOpen: () => {
        renderMenuItems();
      },
    });
    return popover;
  }

  function ensureModal() {
    if (modalOverlay) return modalOverlay;

    modalOverlay = el('div', 'export-modal-overlay');
    modalOverlay.id = 'exportModalOverlay';
    modalOverlay.hidden = true;

    const dialog = el('div', 'export-modal');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', '会话导出预览');

    const head = el('div', 'export-modal-head');
    const titleWrap = el('div', 'export-modal-title-wrap');
    modalTitleEl = el('h3', 'export-modal-title', '导出会话');
    modalSubEl = el('div', 'export-modal-sub', '');
    titleWrap.appendChild(modalTitleEl);
    titleWrap.appendChild(modalSubEl);

    const closeBtn = el('button', 'export-modal-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.addEventListener('click', () => closeModal());

    head.appendChild(titleWrap);
    head.appendChild(closeBtn);

    modalBodyEl = el('div', 'export-modal-body');

    const foot = el('div', 'export-modal-foot');
    modalHintEl = el('div', 'export-modal-hint', '');
    modalActionsEl = el('div', 'export-modal-actions');
    foot.appendChild(modalHintEl);
    foot.appendChild(modalActionsEl);

    dialog.appendChild(head);
    dialog.appendChild(modalBodyEl);
    dialog.appendChild(foot);
    modalOverlay.appendChild(dialog);

    modalOverlay.addEventListener('click', (e) => {
      if (e.target === modalOverlay) closeModal();
    });

    doc.body?.appendChild?.(modalOverlay);
    return modalOverlay;
  }

  function setStatus(text, isError = false) {
    if (!modalBodyEl) return;
    clearNode(modalBodyEl);
    const node = el('div', `export-modal-status${isError ? ' is-error' : ''}`, text);
    modalBodyEl.appendChild(node);
  }

  function renderMarkdownPreview(exportMod) {
    clearNode(modalBodyEl);
    clearNode(modalActionsEl);

    const pre = el('pre', 'export-md-preview', currentMarkdown);
    modalBodyEl.appendChild(pre);

    const bytes = exportMod.utf8ByteLength(currentMarkdown);
    const msgCount = currentSessionData?.rawMessages?.length || 0;
    const isTruncated = currentSessionData?.truncated === true;
    const fetchedPages = currentSessionData?.pageCount || 0;
    modalSubEl.textContent = `${currentSessionData?.title || '会话记录'} · ${msgCount} 条消息${isTruncated ? ' · 已截断（部分导出）' : ''}`;
    const hints = [`约 ${formatBytes(bytes)}`];
    if (isTruncated) {
      hints.push(`仅含最近 ${fetchedPages} 页（已达上限，已截断）`);
    }
    if (bytes > 900 * 1024) hints.push('超过 Android 剪贴板 900 KB 阈值');
    modalHintEl.textContent = hints.join(' · ');

    const copyBtn = el('button', 'export-btn export-btn-primary', '复制 Markdown');
    copyBtn.type = 'button';
    copyBtn.setAttribute('data-export-btn', 'copy');
    copyBtn.addEventListener('click', async () => {
      const myEpoch = loadEpoch;
      const mdSnap = currentMarkdown;
      copyBtn.disabled = true;
      try {
        const res = await exportMod.copySessionMarkdown(mdSnap, {
          copyText,
          nativeBridge,
          document: doc,
          flash,
        });
        if (res.ok && !destroyed && myEpoch === loadEpoch) {
          copyBtn.textContent = '已复制';
          setTimeout(() => {
            if (!destroyed && myEpoch === loadEpoch) copyBtn.textContent = '复制 Markdown';
          }, 1600);
        }
      } finally {
        if (!destroyed && myEpoch === loadEpoch) copyBtn.disabled = false;
      }
    });
    modalActionsEl.appendChild(copyBtn);

    const inNativeShell = exportMod.isNativeShell(nativeBridge, doc);
    if (!inNativeShell || typeof nativeBridge?.saveTextFile === 'function') {
      const dlBtn = el('button', 'export-btn', inNativeShell ? '保存 .md' : '下载 .md');
      dlBtn.type = 'button';
      dlBtn.setAttribute('data-export-btn', 'download');
      dlBtn.addEventListener('click', async () => {
        if (inNativeShell && typeof nativeBridge?.saveTextFile === 'function') {
          const base = String(currentSessionData?.title || 'hana-session').replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').trim() || 'hana-session';
          const myEpoch = loadEpoch;
          dlBtn.disabled = true;
          try {
            const saved = await nativeBridge.saveTextFile(currentMarkdown, `${base}.md`);
            if (!destroyed && myEpoch === loadEpoch) {
              if (saved?.ok) flash?.(`已保存到 下载/Hana/${saved.uri || `${base}.md`}`, { level: 'info' });
              else flash?.('保存 .md 失败，请重试', { level: 'error' });
            }
          } finally {
            if (!destroyed && myEpoch === loadEpoch) dlBtn.disabled = false;
          }
          return;
        }
        exportMod.downloadSessionMarkdown(currentMarkdown, {
          title: currentSessionData?.title || 'hana-session',
          nativeBridge,
          document: doc,
          flash,
          URLImpl,
        });
      });
      modalActionsEl.appendChild(dlBtn);
    }
  }

  function renderImagePreview(exportMod) {
    clearNode(modalBodyEl);
    clearNode(modalActionsEl);

    const total = currentPages.length;
    const msgCount = currentSessionData?.rawMessages?.length || 0;
    const isTruncated = currentSessionData?.truncated === true;
    const fetchedPages = currentSessionData?.pageCount || 0;
    modalSubEl.textContent = `${currentSessionData?.title || '会话记录'} · ${msgCount} 条消息 · 共 ${total} 页${isTruncated ? ' · 已截断' : ''}`;
    const baseHint = total > 1 ? `已自动拆分为 ${total} 页以适配相册与内存上限` : '共 1 页长图';
    modalHintEl.textContent = isTruncated
      ? `部分导出（已达分页上限，仅含最近 ${fetchedPages} 页） · ${baseHint}`
      : baseHint;

    const list = el('div', 'export-image-list');
    for (const page of currentPages) {
      const card = el('div', 'export-image-page');
      const label = el(
        'div',
        'export-image-page-label',
        `第 ${page.pageNumber} / ${page.totalPages} 页 · ${page.width}×${page.height}px`,
      );
      card.appendChild(label);
      if (page.dataUrl) {
        const img = doc.createElement('img');
        img.className = 'export-image-thumb';
        img.src = page.dataUrl;
        img.alt = `会话长图第 ${page.pageNumber} 页`;
        // 一页长图动辄几 MB：不要一打开弹窗就把所有页同步解码进显存
        img.loading = 'lazy';
        img.decoding = 'async';
        card.appendChild(img);
      }
      list.appendChild(card);
    }
    modalBodyEl.appendChild(list);

    const saveBtn = el('button', 'export-btn export-btn-primary', '保存长图');
    saveBtn.type = 'button';
    saveBtn.setAttribute('data-export-btn', 'save-images');
    saveBtn.addEventListener('click', async () => {
      const myEpoch = loadEpoch;
      const pagesSnap = currentPages;
      const sessionSnap = currentSessionData;
      const saveSignal = exportController?.signal || null;
      if (saveInFlightEpoch === myEpoch || !pagesSnap.length) return;
      saveInFlightEpoch = myEpoch;
      saveBtn.disabled = true;
      saveBtn.textContent = `保存中 0/${pagesSnap.length}…`;
      try {
        const res = await exportMod.exportSessionLongImages({
          sessionData: sessionSnap,
          pages: pagesSnap,
          imageSaver,
          nativeBridge,
          document: doc,
          signal: saveSignal,
          flash: (msg, opts) => {
            if (!destroyed && myEpoch === loadEpoch) flash?.(msg, opts);
          },
          onProgress: ({ stage, current, total: sum }) => {
            if (destroyed || myEpoch !== loadEpoch) return;
            if (stage === 'save') {
              saveBtn.textContent = `保存中 ${current}/${sum}…`;
              modalHintEl.textContent = `正在保存第 ${current} / ${sum} 页…`;
            }
          },
        });
        if (!destroyed && myEpoch === loadEpoch && res?.cancelled) {
          modalHintEl.textContent = `已取消，已完成 ${res.savedCount}/${pagesSnap.length} 页`;
        } else if (!destroyed && myEpoch === loadEpoch && res?.ok) {
          modalHintEl.textContent = `已完成 ${pagesSnap.length} 页长图导出`;
        }
      } finally {
        if (saveInFlightEpoch === myEpoch) saveInFlightEpoch = 0;
        if (!destroyed && myEpoch === loadEpoch) {
          saveBtn.disabled = false;
          saveBtn.textContent = '保存长图';
        }
      }
    });
    modalActionsEl.appendChild(saveBtn);
  }

  function closeMenu() {
    if (popover && typeof popover.close === 'function') {
      popover.close();
    }
  }

  function openMenu() {
    if (destroyed) return;
    const pop = ensurePopover();
    if (typeof pop.toggle === 'function') {
      pop.toggle('chat', menuBtn);
      // 兜底：注入的假 popover 可能不自动触发 onOpen
      if (pop.isOpen?.() && pop.surface) renderMenuItems();
    } else if (typeof pop.open === 'function') {
      pop.open('chat', menuBtn);
      if (pop.surface) renderMenuItems();
    }
  }

  function closeModal() {
    const wasOpen = Boolean(modalOverlay && modalOverlay.hidden === false);
    loadEpoch += 1;
    saveInFlightEpoch = 0;
    activeMode = null;
    // 关闭即取消：在途的历史拉取、图片下载与分页渲染都不该继续跑
    abortExportTask();
    // 登出（app.js）与重开也走这条路径：隐藏的弹层不能留着上一会话的内容
    clearExportState();
    if (!wasOpen) return false;
    blurFocusWithin(doc, modalOverlay);
    hideOverlaySafely(doc, modalOverlay);
    if (menuBtn && typeof menuBtn.focus === 'function') {
      try { menuBtn.focus(); } catch {}
    }
    return true;
  }

  /**
   * 拉取完整会话并打开导出预览弹层。
   *
   * @param {'markdown'|'image'} mode
   */
  async function openExport(mode) {
    if (destroyed) return false;
    const session = getSession?.();
    if (!session || (!session.sessionId && !session.path)) {
      flash?.('请先打开一个会话', { level: 'info' });
      return false;
    }

    ensureModal();
    activeMode = mode === 'image' ? 'image' : 'markdown';
    const myEpoch = ++loadEpoch;
    saveInFlightEpoch = 0;
    // 重开也是一次取消：旧任务立即中止，但旧任务的收尾不得清掉这里的新控制器
    abortExportTask();
    const controller = new AbortController();
    exportController = controller;
    clearExportState();

    modalTitleEl.textContent = activeMode === 'image' ? '导出长图' : '导出 Markdown';
    modalSubEl.textContent = session.title || '会话记录';
    modalHintEl.textContent = '正在拉取完整对话…';
    setStatus('正在拉取完整对话记录…');
    modalOverlay.hidden = false;

    try {
      const resolvedAgent = String(session.agentName || getAgentName?.() || 'Hana').trim() || 'Hana';
      const exportMod = await ensureSessionExport();
      if (destroyed || myEpoch !== loadEpoch || exportController !== controller) return false;
      const fetched = await exportMod.fetchFullSession({
        api,
        session: {
          ...session,
          agentName: resolvedAgent,
        },
        signal: controller.signal,
      });
      if (destroyed || myEpoch !== loadEpoch || exportController !== controller) return false;
      currentSessionData = fetched;

      if (!fetched.entries.length && !fetched.rawMessages.length) {
        modalHintEl.textContent = '0 条消息';
        setStatus('这个会话还没有可导出的消息。');
        return true;
      }

      if (activeMode === 'markdown') {
        // fetched 里已经带着 truncated / truncatedReason，整份传给格式化：
        // 少导了内容就得在文件里写清楚「少在哪一步」。
        currentMarkdown = exportMod.formatSessionMarkdown(fetched);
        renderMarkdownPreview(exportMod);
        return true;
      }

      setStatus('正在生成分页长图…');
      modalHintEl.textContent = '正在渲染画布…';
      const rendered = await exportMod.renderSessionToCanvases(fetched, {
        createCanvas,
        loadImage,
        fetchImpl,
        document: doc,
        signal: controller.signal,
        onProgress: ({ current, total }) => {
          if (destroyed || myEpoch !== loadEpoch) return;
          modalHintEl.textContent = `正在生成第 ${current} / ${total} 页…`;
        },
      });
      if (destroyed || myEpoch !== loadEpoch || exportController !== controller) return false;
      currentPages = rendered.pages;
      renderImagePreview(exportMod);
      return true;
    } catch (err) {
      if (destroyed || myEpoch !== loadEpoch || exportController !== controller) return false;
      // 关闭/重开导致的取消是预期路径，不该在界面上报成导出失败
      if (isAbortError(err) || controller.signal.aborted) return false;
      const msg = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
      modalHintEl.textContent = '导出失败';
      setStatus(`读取或生成失败：${msg}`, true);
      return false;
    }
  }

  function handleMenuClick() {
    openMenu();
  }

  function handleKeyDown(e) {
    if (e?.key !== 'Escape') return;
    if (isModalOpen()) {
      e.preventDefault?.();
      closeModal();
    }
  }

  function mount() {
    if (mounted || destroyed) return;
    mounted = true;
    if (menuBtn) {
      menuBtn.hidden = false;
      menuBtn.addEventListener?.('click', handleMenuClick);
    }
    doc.addEventListener?.('keydown', handleKeyDown);
  }

  function isMenuOpen() {
    return Boolean(popover?.isOpen?.());
  }

  function isModalOpen() {
    return Boolean(modalOverlay && modalOverlay.hidden === false);
  }

  function isOpen() {
    return isModalOpen() || isMenuOpen();
  }

  function back() {
    if (closeModal()) return true;
    if (popover && typeof popover.back === 'function' && popover.back()) return true;
    return false;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    loadEpoch += 1;
    closeModal();
    closeMenu();
    if (menuBtn && typeof menuBtn.removeEventListener === 'function') {
      menuBtn.removeEventListener('click', handleMenuClick);
    }
    if (typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('keydown', handleKeyDown);
    }
    popover?.root?.parentNode?.removeChild?.(popover.root);
    modalOverlay?.parentNode?.removeChild?.(modalOverlay);
    popover = null;
    modalOverlay = null;
  }

  mount();

  return {
    mount,
    openMenu,
    closeMenu,
    openExport,
    closeModal,
    isMenuOpen,
    isModalOpen,
    isOpen,
    back,
    destroy,
  };
}
