/* web/session-branches-view.js — 子对话列表与创建表单轻量视图
 *
 * 管什么：
 *  - 懒建 DOM：首次 showList / showCreate 才向 mount 挂载根节点；
 *  - 列表模式：展示主题主会话（子对话下含「返回主会话」）、上次已创建会话（与 children 隔离）、
 *    加载态 / 空态 / 错误态与重试、子对话列表点击打开；
 *  - 创建模式：必填标题（上限 80）、引用预览（上限 2000）、取消 0 提交、提交中禁用防重；
 *  - 纯文本渲染（绝不写 innerHTML）、关闭清状态与退焦、back() 只消费打开中的面板。
 *
 * 不管什么：
 *  - 不 fetch、不读写全局状态、不从 DOM 重建 source / target 快照。
 */

import { blurFocusWithin } from './dom-focus.js';
import { fmtAgo, sessionTime, sessionTitle } from './session-list-view.js';

const MAX_TITLE_LEN = 80;
const MAX_QUOTE_LEN = 2000;
const DEFAULT_TITLE = '关于这条消息的讨论';

function clearNode(node) {
  if (!node) return;
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function truncateText(text, maxLen) {
  const s = text == null ? '' : String(text);
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

/**
 * 创建子对话面板视图。
 *
 * @param {object} [options]
 * @param {Document} [options.document]
 * @param {HTMLElement|Element} [options.mount]
 * @param {() => void} [options.onRefresh]
 * @param {(row: any) => void} [options.onOpenSession]
 * @param {() => void} [options.onOpenParent]
 * @param {(payload: { title: string, quotedText: string }) => void} [options.onSubmit]
 * @param {() => void} [options.onClose]
 */
export function createSessionBranchesView(options = {}) {
  const {
    document: doc,
    mount,
    onRefresh = () => {},
    onOpenSession = () => {},
    onOpenParent = () => {},
    onSubmit = () => {},
    onClose = () => {},
  } = options || {};
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('createSessionBranchesView requires { document }');
  }
  if (!mount || typeof mount.appendChild !== 'function') {
    throw new TypeError('createSessionBranchesView requires { mount }');
  }

  let root = null;
  let panel = null;
  let titleEl = null;
  let refreshBtn = null;
  let closeBtn = null;
  let bodyEl = null;

  // 列表模式节点
  let listWrap = null;
  let topicWrap = null;
  let createdWrap = null;
  let stateWrap = null;
  let childrenWrap = null;

  // 创建模式节点
  let createWrap = null;
  let titleInput = null;
  let quoteRoleEl = null;
  let quotePreviewEl = null;
  let formErrorEl = null;
  let submittingHintEl = null;
  let cancelBtn = null;
  let submitBtn = null;

  /** @type {'list'|'create'|null} */
  let mode = null;
  let currentQuotedText = '';
  let submitting = false;
  let savedFocus = null;
  let disposed = false;

  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };

  function focusSafely(node) {
    if (!node || typeof node.focus !== 'function') return;
    try {
      node.focus({ preventScroll: true });
    } catch {
      try { node.focus(); } catch { /* 焦点恢复不是功能必需 */ }
    }
  }

  function restoreFocus(target) {
    if (!target || target === doc.body) return;
    const tag = String(target.tagName || '').toUpperCase();
    const editable = target.isContentEditable === true || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (editable) return;
    focusSafely(target);
  }

  function ensureDom() {
    if (disposed) return false;
    if (root) return true;

    root = el('div', 'session-branches');
    root.hidden = true;
    root.setAttribute('role', 'presentation');

    root.addEventListener('click', (event) => {
      if (event && event.target === root) close();
    });
    root.addEventListener('keydown', (event) => {
      if (!event || event.key !== 'Escape') return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      close();
    });

    panel = el('div', 'sb-panel');
    panel.tabIndex = -1;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', '子对话');

    const head = el('div', 'sb-head');
    titleEl = el('h3', 'sb-title', '子对话');

    const headActions = el('div', 'sb-head-actions');
    refreshBtn = /** @type {HTMLButtonElement} */ (el('button', 'sb-head-btn', '刷新'));
    refreshBtn.type = 'button';
    refreshBtn.setAttribute('data-sb-action', 'refresh');
    refreshBtn.addEventListener('click', () => {
      if (!refreshBtn.disabled) onRefresh();
    });

    closeBtn = /** @type {HTMLButtonElement} */ (el('button', 'sb-close', '×'));
    closeBtn.type = 'button';
    closeBtn.setAttribute('data-sb-action', 'close');
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.addEventListener('click', () => close());

    headActions.appendChild(refreshBtn);
    headActions.appendChild(closeBtn);
    head.appendChild(titleEl);
    head.appendChild(headActions);

    bodyEl = el('div', 'sb-body');

    // 列表模式容器
    listWrap = el('div', 'sb-list-view');
    topicWrap = el('div', 'sb-topic-wrap');
    createdWrap = el('div', 'sb-created-wrap');
    stateWrap = el('div', 'sb-state-wrap');
    childrenWrap = el('div', 'sb-list');
    listWrap.appendChild(topicWrap);
    listWrap.appendChild(createdWrap);
    listWrap.appendChild(stateWrap);
    listWrap.appendChild(childrenWrap);

    // 创建模式容器
    createWrap = el('div', 'sb-create-view');
    createWrap.hidden = true;

    const fieldLabel = el('label', 'sb-label', '子对话标题（必填，最多 80 字）');
    titleInput = /** @type {HTMLInputElement} */ (el('input', 'sb-input'));
    titleInput.type = 'text';
    titleInput.maxLength = MAX_TITLE_LEN;
    titleInput.setAttribute('placeholder', DEFAULT_TITLE);
    titleInput.setAttribute('aria-label', '子对话标题');
    titleInput.addEventListener('keydown', (event) => {
      // IME 组合态（isComposing 或 Android WebView 常见的 keyCode 229）回车用于确认候选词，不能当提交。
      if (!event || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && !event.shiftKey && !submitting) {
        event.preventDefault?.();
        handleSubmit();
      }
    });

    const quoteBox = el('div', 'sb-quote-box');
    quoteRoleEl = el('div', 'sb-quote-role', '引用内容');
    quotePreviewEl = el('div', 'sb-quote-preview', '');
    quoteBox.appendChild(quoteRoleEl);
    quoteBox.appendChild(quotePreviewEl);

    formErrorEl = el('div', 'sb-form-error', '');
    formErrorEl.hidden = true;

    submittingHintEl = el('div', 'sb-submitting-hint', '正在创建并整理上下文…');
    submittingHintEl.hidden = true;

    const formFoot = el('div', 'sb-form-foot');
    cancelBtn = /** @type {HTMLButtonElement} */ (el('button', 'sb-btn sb-btn-secondary', '取消'));
    cancelBtn.type = 'button';
    cancelBtn.setAttribute('data-sb-action', 'cancel');
    cancelBtn.addEventListener('click', () => close());

    submitBtn = /** @type {HTMLButtonElement} */ (el('button', 'sb-btn sb-btn-primary', '创建并打开'));
    submitBtn.type = 'button';
    submitBtn.setAttribute('data-sb-action', 'submit');
    submitBtn.addEventListener('click', () => handleSubmit());

    formFoot.appendChild(cancelBtn);
    formFoot.appendChild(submitBtn);

    createWrap.appendChild(fieldLabel);
    createWrap.appendChild(titleInput);
    createWrap.appendChild(quoteBox);
    createWrap.appendChild(formErrorEl);
    createWrap.appendChild(submittingHintEl);
    createWrap.appendChild(formFoot);

    bodyEl.appendChild(listWrap);
    bodyEl.appendChild(createWrap);
    panel.appendChild(head);
    panel.appendChild(bodyEl);
    root.appendChild(panel);
    mount.appendChild(root);
    return true;
  }

  function handleSubmit() {
    if (submitting || mode !== 'create') return;
    const raw = String(titleInput?.value || '').trim();
    if (!raw) {
      showError('请输入子对话标题');
      return;
    }
    if (formErrorEl) {
      formErrorEl.textContent = '';
      formErrorEl.hidden = true;
    }
    onSubmit({
      title: truncateText(raw, MAX_TITLE_LEN),
      quotedText: currentQuotedText,
    });
  }

  function clearFormAndListContent() {
    currentQuotedText = '';
    submitting = false;
    if (titleInput) {
      titleInput.value = '';
      titleInput.disabled = false;
    }
    if (quoteRoleEl) quoteRoleEl.textContent = '';
    if (quotePreviewEl) quotePreviewEl.textContent = '';
    if (formErrorEl) {
      formErrorEl.textContent = '';
      formErrorEl.hidden = true;
    }
    if (submittingHintEl) submittingHintEl.hidden = true;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '创建并打开';
    }
    clearNode(topicWrap);
    clearNode(createdWrap);
    clearNode(stateWrap);
    clearNode(childrenWrap);
  }

  function openOverlay() {
    const wasOpen = Boolean(root && root.hidden === false);
    if (!wasOpen) {
      savedFocus = doc.activeElement || null;
      root.hidden = false;
      focusSafely(panel);
    }
  }

  /**
   * 展示子对话列表态（含加载态、空态、错误态及同身份保留的上次已创建会话入口）。
   *
   * @param {{
   *   topic?: any,
   *   children?: Array<any>,
   *   currentSessionId?: string|null,
   *   loading?: boolean,
   *   error?: string,
   *   createdSession?: { session: any, label?: string } | any | null,
   * }} [params]
   */
  function showList({
    topic = null,
    children = [],
    currentSessionId = null,
    loading = false,
    error = '',
    createdSession = null,
  } = {}) {
    if (!ensureDom()) return;
    mode = 'list';
    submitting = false;
    currentQuotedText = '';
    if (titleInput) titleInput.value = '';
    if (quotePreviewEl) quotePreviewEl.textContent = '';
    if (formErrorEl) {
      formErrorEl.textContent = '';
      formErrorEl.hidden = true;
    }
    if (submittingHintEl) submittingHintEl.hidden = true;

    titleEl.textContent = '子对话';
    panel.setAttribute('aria-label', '子对话');
    refreshBtn.hidden = false;
    refreshBtn.disabled = Boolean(loading);
    listWrap.hidden = false;
    createWrap.hidden = true;

    // 1. 主题主会话区
    clearNode(topicWrap);
    if (topic) {
      const card = el('div', 'sb-topic-card');
      const info = el('div', 'sb-topic-info');
      info.appendChild(el('div', 'sb-topic-kicker', '所属主题'));
      info.appendChild(el('div', 'sb-topic-title', topic.title ? String(topic.title) : sessionTitle(topic)));
      card.appendChild(info);

      const inChild = Boolean(topic.sessionId && currentSessionId && topic.sessionId !== currentSessionId);
      if (inChild) {
        const backBtn = /** @type {HTMLButtonElement} */ (el('button', 'sb-topic-btn', '返回主会话'));
        backBtn.type = 'button';
        backBtn.setAttribute('data-sb-action', 'open-parent');
        backBtn.addEventListener('click', () => onOpenParent());
        card.appendChild(backBtn);
      } else {
        card.appendChild(el('span', 'sb-pill', '当前主会话'));
      }
      topicWrap.appendChild(card);
    }

    // 2. 上次已创建会话（列表之外，绝不混入 children）
    clearNode(createdWrap);
    const createdObj = createdSession && createdSession.session ? createdSession.session : createdSession;
    if (createdObj && typeof createdObj === 'object' && createdObj.sessionId) {
      const box = el('div', 'sb-created-card');
      const info = el('div', 'sb-created-info');
      const label = createdSession?.label || '上次已创建会话';
      info.appendChild(el('div', 'sb-created-kicker', label));
      info.appendChild(el('div', 'sb-created-title', sessionTitle(createdObj)));
      box.appendChild(info);

      const openBtn = /** @type {HTMLButtonElement} */ (el('button', 'sb-created-btn', '打开'));
      openBtn.type = 'button';
      openBtn.setAttribute('data-sb-action', 'open-created');
      openBtn.addEventListener('click', () => onOpenSession(createdObj));
      box.appendChild(openBtn);
      createdWrap.appendChild(box);
    }

    // 3. 状态区 & 子列表区（错误态与空态严格互斥）
    clearNode(stateWrap);
    clearNode(childrenWrap);
    const errText = String(error || '').trim();
    const list = Array.isArray(children) ? children : [];

    if (loading) {
      stateWrap.appendChild(el('div', 'sb-state sb-loading', '正在加载子对话…'));
    } else if (errText) {
      const errBox = el('div', 'sb-state sb-error');
      errBox.appendChild(el('div', 'sb-state-text', errText));
      const retryBtn = /** @type {HTMLButtonElement} */ (el('button', 'sb-btn sb-btn-secondary', '重新加载'));
      retryBtn.type = 'button';
      retryBtn.setAttribute('data-sb-action', 'retry');
      retryBtn.addEventListener('click', () => onRefresh());
      errBox.appendChild(retryBtn);
      stateWrap.appendChild(errBox);
    } else if (list.length === 0) {
      const emptyBox = el('div', 'sb-state sb-empty');
      emptyBox.appendChild(el('div', 'sb-state-text', '还没有子对话'));
      emptyBox.appendChild(el('div', 'sb-state-hint', '长按历史消息即可围绕该消息创建子对话'));
      stateWrap.appendChild(emptyBox);
    } else {
      for (const row of list) {
        const item = /** @type {HTMLButtonElement} */ (el('button', 'sb-item'));
        item.type = 'button';
        if (row?.sessionId) item.setAttribute('data-sb-session-id', String(row.sessionId));
        const isCurrent = Boolean(currentSessionId && row?.sessionId === currentSessionId);
        if (isCurrent) item.classList.add('is-current');

        const top = el('div', 'sb-item-top');
        top.appendChild(el('span', 'sb-item-title', sessionTitle(row)));
        if (isCurrent) {
          top.appendChild(el('span', 'sb-pill', '当前'));
        }
        item.appendChild(top);

        const quoted = typeof row?.quotedText === 'string' ? row.quotedText.trim() : '';
        if (quoted) {
          item.appendChild(el('div', 'sb-item-quote', truncateText(quoted, 120)));
        }

        const metaBits = [];
        const when = fmtAgo(sessionTime(row));
        if (when) metaBits.push(when);
        if (row?.namespace === 'code') metaBits.push('Code');
        if (metaBits.length) {
          item.appendChild(el('div', 'sb-item-meta', metaBits.join(' · ')));
        }

        item.addEventListener('click', () => onOpenSession(row));
        childrenWrap.appendChild(item);
      }
    }

    openOverlay();
  }

  /**
   * 展示创建子对话表单。
   * @param {{ title?: string, quotedText?: string, sourceRole?: 'user'|'assistant' }} [params]
   */
  function showCreate({ title = DEFAULT_TITLE, quotedText = '', sourceRole = 'user' } = {}) {
    if (!ensureDom()) return;
    mode = 'create';
    submitting = false;
    currentQuotedText = truncateText(String(quotedText || '').trim(), MAX_QUOTE_LEN);

    titleEl.textContent = '创建子对话';
    panel.setAttribute('aria-label', '创建子对话');
    refreshBtn.hidden = true;
    listWrap.hidden = true;
    createWrap.hidden = false;

    clearNode(topicWrap);
    clearNode(createdWrap);
    clearNode(stateWrap);
    clearNode(childrenWrap);

    const initialTitle = truncateText(String(title || DEFAULT_TITLE).trim() || DEFAULT_TITLE, MAX_TITLE_LEN);
    titleInput.value = initialTitle;
    titleInput.disabled = false;
    quoteRoleEl.textContent = sourceRole === 'assistant' ? '引用助手回复' : '引用用户消息';
    quotePreviewEl.textContent = currentQuotedText || '（无正文引用）';

    formErrorEl.textContent = '';
    formErrorEl.hidden = true;
    submittingHintEl.hidden = true;
    submitBtn.disabled = false;
    submitBtn.textContent = '创建并打开';

    openOverlay();
  }

  function setSubmitting(pending) {
    submitting = Boolean(pending);
    if (!root) return;
    if (titleInput) titleInput.disabled = submitting;
    if (submitBtn) {
      submitBtn.disabled = submitting;
      submitBtn.textContent = submitting ? '正在创建并整理上下文…' : '创建并打开';
    }
    if (submittingHintEl) submittingHintEl.hidden = !submitting;
  }

  function showError(message) {
    if (!root) return;
    const text = String(message || '').trim();
    if (mode === 'create' && formErrorEl) {
      formErrorEl.textContent = text;
      formErrorEl.hidden = !text;
      return;
    }
    if (mode === 'list' && stateWrap) {
      clearNode(stateWrap);
      if (text) {
        const errBox = el('div', 'sb-state sb-error');
        errBox.appendChild(el('div', 'sb-state-text', text));
        stateWrap.appendChild(errBox);
      }
    }
  }

  function isOpen() {
    return Boolean(root && root.hidden === false);
  }

  function close() {
    const wasOpen = isOpen();
    if (root) {
      blurFocusWithin(doc, root);
      root.hidden = true;
    }
    mode = null;
    clearFormAndListContent();
    const target = savedFocus;
    savedFocus = null;
    if (wasOpen) {
      restoreFocus(target);
      onClose();
    }
  }

  function back() {
    if (!isOpen()) return false;
    close();
    return true;
  }

  function dispose() {
    disposed = true;
    close();
    if (root && root.parentNode) {
      root.parentNode.removeChild(root);
    }
    root = null;
    panel = null;
    titleEl = null;
    refreshBtn = null;
    closeBtn = null;
    bodyEl = null;
    listWrap = null;
    topicWrap = null;
    createdWrap = null;
    stateWrap = null;
    childrenWrap = null;
    createWrap = null;
    titleInput = null;
    quoteRoleEl = null;
    quotePreviewEl = null;
    formErrorEl = null;
    submittingHintEl = null;
    cancelBtn = null;
    submitBtn = null;
  }

  return {
    showList,
    showCreate,
    setSubmitting,
    showError,
    close,
    back,
    dispose,
  };
}
