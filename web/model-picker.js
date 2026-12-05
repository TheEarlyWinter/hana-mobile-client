/* web/model-picker.js — 首页/对话快捷选语言模型悬浮 Popover
 *
 * 管什么：
 *  - createModelPicker(...) 基于 anchored-popover 创建 #modelPicker，
 *    在首页 #homeModelChip 或对话页 #modelChip 正上方浮起轻量紧凑菜单；
 *  - 只展示「语言模型」列表（思考级别在 thinking-popover.js 独立胶囊）；
 *  - 点选模型并切换成功后（或点当前已选中模型）自动收起并将焦点交给对应输入框；
 *  - 点空白 / 再次点击模型胶囊 / Escape / 返回键关闭时，安全退焦回触发按钮。
 */

import { createAnchoredPopover } from './anchored-popover.js';
import { isModelFavorite, sortModelsWithFavorites } from './settings-controller.js';

const CHECK_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';

const KNOWN_MODEL_PREFIXES = new Set([
  'deepseek', 'claude', 'gpt', 'gemini', 'qwen', 'glm', 'llama', 'mistral',
  'mixtral', 'kimi', 'moonshot', 'doubao', 'minimax', 'grok', 'o1', 'o3', 'o4',
  'sonnet', 'opus', 'haiku', 'flash', 'codex', 'hunyuan', 'ernie', 'yi',
  'baichuan', 'step',
]);

const UPPERCASE_TOKENS = new Map([
  ['gpt', 'GPT'],
  ['glm', 'GLM'],
  ['o1', 'O1'],
  ['o3', 'O3'],
  ['o4', 'O4'],
  ['r1', 'R1'],
  ['r2', 'R2'],
  ['openai', 'OpenAI'],
  ['minimax', 'MiniMax'],
]);

function stripProviderPrefix(raw) {
  const s = String(raw || '').trim();
  const match = /^([a-z0-9._-]+)[/:](.+)$/i.exec(s);
  if (!match) return { provider: '', id: s };
  return { provider: match[1], id: match[2].trim() };
}

function formatSlugToken(token) {
  const lower = token.toLowerCase();
  if (UPPERCASE_TOKENS.has(lower)) return UPPERCASE_TOKENS.get(lower);
  if (/^v\d+(?:\.\d+)*$/i.test(token)) return `V${token.slice(1)}`;
  if (/^\d+(?:\.\d+)*[a-z]?$/i.test(token)) return token;
  return token.charAt(0).toUpperCase() + token.slice(1);
}

function shouldFormatSlug(id) {
  if (!id || /[A-Z\s]/.test(id)) return false;
  const parts = id.split(/[-_]+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.some((p) => KNOWN_MODEL_PREFIXES.has(p.toLowerCase()))) return true;
  if (parts.length >= 3) return true;
  return parts.some((p) => /\d+\.\d+/.test(p));
}

function formatModelSlug(id) {
  const clean = String(id || '').trim();
  if (!clean) return '';
  if (!shouldFormatSlug(clean)) return clean;

  const parts = clean.split(/[-_]+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length; i += 1) {
    const cur = parts[i];
    const formatted = formatSlugToken(cur);
    if (cur.toLowerCase() === 'gpt' && i + 1 < parts.length && /^\d/.test(parts[i + 1])) {
      out.push(`${formatted}-${formatSlugToken(parts[i + 1])}`);
      i += 1;
      continue;
    }
    out.push(formatted);
  }
  return out.join(' ');
}

/**
 * 统一把模型引用或对象格式化为可读展示名：
 *  1. 对象自带非空 name / label 时优先直接展示（去掉可能的前缀，若 name 本身是原始 slug 也做规范化）；
 *  2. 传入已加载的 catalog 列表时，按 provider+id（或唯一 id）查其 name；
 *  3. 冷启动尚未拉取列表时，对规范模型 slug（如 `deepseek-v4.1-flash`）做展示名格式化。
 *
 * @param {any} model
 * @param {Array<{ id?: string, provider?: string, name?: string, label?: string }>} [catalog]
 * @returns {string}
 */
export function formatModelDisplayName(model, catalog = []) {
  if (!model) return '';

  if (typeof model === 'object') {
    const explicit = model.name || model.label;
    if (typeof explicit === 'string' && explicit.trim()) {
      const stripped = stripProviderPrefix(explicit.trim()).id;
      return formatModelSlug(stripped);
    }
  }

  const raw = typeof model === 'string'
    ? model
    : (model.id || model.model || '');
  if (typeof raw !== 'string' || !raw.trim()) return '';

  const parsed = stripProviderPrefix(raw);
  const explicitProvider = typeof model === 'object' && typeof model.provider === 'string'
    ? model.provider.trim()
    : parsed.provider;

  if (Array.isArray(catalog) && catalog.length > 0) {
    let matched = null;
    if (explicitProvider) {
      matched = catalog.find((m) => m && m.id === parsed.id && m.provider === explicitProvider) || null;
    }
    if (!matched) {
      const idMatches = catalog.filter((m) => m && m.id === parsed.id);
      if (idMatches.length === 1) matched = idMatches[0];
      else if (idMatches.length > 1) matched = idMatches.find((m) => typeof m.name === 'string' && m.name.trim()) || null;
    }
    if (matched && typeof matched.name === 'string' && matched.name.trim()) {
      return matched.name.trim();
    }
  }

  return formatModelSlug(parsed.id);
}

/**
 * 读取列表子项相对于滚动容器 listEl 内容顶部的纵向偏移，
 * 兼容 listEl 为 position: relative（offsetParent === listEl）及共享父级定位容器的场景。
 *
 * @param {any} listEl
 * @param {any} node
 * @returns {number}
 */
function itemOffsetInList(listEl, node) {
  const raw = Number(node?.offsetTop);
  if (!Number.isFinite(raw)) return NaN;
  if (node?.offsetParent == null && listEl?.offsetParent == null) return raw;
  if (node?.offsetParent === listEl) return raw;
  const listTop = Number(listEl?.offsetTop);
  if (node?.offsetParent && node.offsetParent === listEl?.offsetParent && Number.isFinite(listTop)) {
    return raw - listTop;
  }
  if (typeof node?.getBoundingClientRect === 'function' && typeof listEl?.getBoundingClientRect === 'function') {
    const nr = node.getBoundingClientRect();
    const lr = listEl.getBoundingClientRect();
    if (nr && lr && Number.isFinite(nr.top) && Number.isFinite(lr.top)) {
      return (nr.top - lr.top) + (Number(listEl.scrollTop) || 0);
    }
  }
  return Number.isFinite(listTop) ? (raw - listTop) : raw;
}

/**
 * 把列表对齐到整数行起点，确保当前激活项完整可见且顶行不被头部标题栏截半。
 *
 * @param {any} listEl
 * @param {any} activeEl
 */
function scrollActiveItemCleanly(listEl, activeEl) {
  if (!listEl || !activeEl) return;
  const clientHeight = Number(listEl.clientHeight) || 0;
  const scrollHeight = Number(listEl.scrollHeight) || 0;
  const itemTop = itemOffsetInList(listEl, activeEl);
  const itemHeight = Number(activeEl.offsetHeight) || 0;

  if (clientHeight <= 0 || scrollHeight <= clientHeight || !Number.isFinite(itemTop) || itemHeight <= 0) {
    if (typeof activeEl.scrollIntoView === 'function') {
      try { activeEl.scrollIntoView({ block: 'nearest' }); } catch {}
    }
    return;
  }

  const padTop = 8;
  const padBottom = 8;
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  const curTop = Number(listEl.scrollTop) || 0;
  const itemBottom = itemTop + itemHeight;
  const visibleTop = curTop + padTop;
  const visibleBottom = curTop + clientHeight - padBottom;

  let targetScroll = curTop;
  if (itemTop < visibleTop || itemBottom > visibleBottom) {
    targetScroll = itemTop - (clientHeight - itemHeight) / 2;
  }
  targetScroll = Math.max(0, Math.min(maxScroll, targetScroll));

  if (targetScroll <= padTop) {
    listEl.scrollTop = 0;
    return;
  }

  const children = Array.from(listEl.children || []);
  const minRequiredScroll = Math.max(0, itemBottom - (clientHeight - padBottom));
  const rowStartOf = (idx) => {
    const ct = itemOffsetInList(listEl, children[idx]);
    if (!Number.isFinite(ct)) return NaN;
    if (idx === 0) return 0;
    const prev = children[idx - 1];
    const pt = itemOffsetInList(listEl, prev);
    const ph = Number(prev?.offsetHeight) || 0;
    return Number.isFinite(pt) && ph > 0 ? Math.max(0, pt + ph) : Math.max(0, ct - 2);
  };

  const validStarts = [];
  for (let i = 0; i < children.length; i += 1) {
    const cand = rowStartOf(i);
    if (Number.isFinite(cand) && cand >= minRequiredScroll && cand <= maxScroll) {
      validStarts.push(cand);
    }
  }

  let aligned = minRequiredScroll;
  const atOrBelowTarget = validStarts.find((s) => s >= targetScroll - 4);
  if (atOrBelowTarget !== undefined) {
    aligned = atOrBelowTarget;
  } else if (validStarts.length > 0) {
    aligned = validStarts[validStarts.length - 1];
  }

  listEl.scrollTop = Math.max(0, Math.min(maxScroll, aligned));
}

/**
 * 创建语言模型快捷悬浮 Popover。
 *
 * @param {object} [options]
 * @param {Document} [options.document]
 * @param {(id: string) => (HTMLElement|Element|null|undefined)} [options.getElement]
 * @param {() => void} [options.onLoadContext]
 * @param {(modelId: string, provider: string) => Promise<boolean>} [options.onSelectModel]
 * @param {(modelId: string, provider: string) => any} [options.onToggleFavorite]
 * @param {() => void} [options.onRetry]
 * @param {(msg: string) => void} [options.onNotice]
 */
export function createModelPicker({
  document: doc,
  getElement = (id) => doc?.getElementById?.(id),
  onLoadContext = () => {},
  onSelectModel = async () => false,
  onToggleFavorite = () => {},
  onRetry = () => {},
  onNotice = () => {},
} = {}) {
  if (!doc) throw new TypeError('createModelPicker requires { document }');

  let lastState = { status: 'idle', models: [], providerDisplayNames: {}, favorites: [] };
  let cachedModels = [];
  let searchQuery = '';
  let popover = null;

  function clearChildren(node) {
    for (const child of [...(node?.children || [])]) node.removeChild?.(child);
  }

  popover = createAnchoredPopover({
    document: doc,
    getElement,
    rootId: 'modelPicker',
    rootClass: 'model-picker',
    backdropClass: 'model-picker-backdrop',
    surfaceClass: 'model-picker-popover',
    ariaLabel: '语言模型',
    fallbackTriggerByTarget: { home: 'homeModelChip', chat: 'modelChip' },
    clampMaxHeight: true,
    onOpen: () => {
      searchQuery = '';
      searchInput.value = '';
      searchClear.hidden = true;
      list.scrollTop = 0;
      render(lastState);
      onLoadContext();
    },
  });

  const { surface, el, close, updatePosition } = popover;

  const head = el('div', 'model-picker-head');
  head.appendChild(el('span', 'model-picker-title', '语言模型'));
  const modelsBadge = el('span', 'model-picker-badge');
  head.appendChild(modelsBadge);

  const searchWrap = el('div', 'model-picker-filter-wrap');
  searchWrap.hidden = true;
  const searchInput = /** @type {HTMLInputElement} */ (el('input', 'model-picker-filter-input'));
  searchInput.type = 'search';
  searchInput.placeholder = '搜索模型 / 供应商';
  searchInput.setAttribute('aria-label', '搜索模型');
  searchInput.setAttribute('autocomplete', 'off');
  searchInput.setAttribute('autocapitalize', 'off');
  searchInput.setAttribute('spellcheck', 'false');

  const searchClear = /** @type {HTMLButtonElement} */ (el('button', 'model-picker-filter-clear', '✕'));
  searchClear.type = 'button';
  searchClear.setAttribute('aria-label', '清空模型搜索');
  searchClear.hidden = true;

  searchWrap.appendChild(searchInput);
  searchWrap.appendChild(searchClear);

  const list = el('div', 'model-picker-list');
  list.setAttribute('role', 'list');

  surface.appendChild(head);
  surface.appendChild(searchWrap);
  surface.appendChild(list);

  searchInput.addEventListener('input', () => {
    searchQuery = String(searchInput.value ?? '');
    searchClear.hidden = !searchQuery;
    render(lastState, { fromSearch: true });
  });

  searchClear.addEventListener('click', () => {
    searchQuery = '';
    searchInput.value = '';
    searchClear.hidden = true;
    render(lastState, { fromSearch: true });
    searchInput.focus?.();
  });

  /**
   * @param {any} state
   * @param {{ fromSearch?: boolean }} [opts]
   */
  function render(state, { fromSearch = false } = {}) {
    lastState = state && typeof state === 'object' ? state : lastState;
    if (lastState.status === 'idle') {
      cachedModels = [];
      searchQuery = '';
      searchInput.value = '';
      searchClear.hidden = true;
    } else if (Array.isArray(lastState.models) && lastState.models.length > 0) {
      cachedModels = lastState.models;
    }

    const panel = popover.getPanel();
    if (!panel) return;

    clearChildren(list);

    const models = Array.isArray(lastState.models) ? lastState.models : [];
    const streaming = lastState.streaming === true;
    const saving = lastState.savingModel === true;
    const showSearch = lastState.status !== 'loading'
      && lastState.status !== 'idle'
      && lastState.status !== 'error'
      && models.length > 0;
    searchWrap.hidden = !showSearch;
    if (showSearch) {
      searchInput.value = searchQuery;
      searchClear.hidden = !searchQuery;
    }

    const query = searchQuery.trim().toLowerCase();
    const orderedModels = sortModelsWithFavorites(models, lastState.favorites);
    const filteredModels = query
      ? orderedModels.filter((m) => {
          const displayName = formatModelDisplayName(m).toLowerCase();
          const rawName = String(m.name || '').toLowerCase();
          const id = String(m.id || '').toLowerCase();
          const providerId = String(m.provider || '').toLowerCase();
          const providerName = String(
            (lastState.providerDisplayNames && lastState.providerDisplayNames[m.provider]) || '',
          ).toLowerCase();
          return displayName.includes(query)
            || rawName.includes(query)
            || id.includes(query)
            || providerId.includes(query)
            || providerName.includes(query);
        })
      : orderedModels;

    modelsBadge.textContent = saving
      ? '正在切换'
      : streaming
        ? '正在生成'
        : lastState.status === 'loaded'
          ? (query ? `${filteredModels.length}/${models.length}` : `${models.length} 可用`)
          : '';
    modelsBadge.className = (saving || streaming)
      ? 'model-picker-badge warning'
      : 'model-picker-badge';

    if (lastState.status === 'loading' || lastState.status === 'idle') {
      list.appendChild(el('div', 'model-picker-tip', '正在读取模型列表…'));
      updatePosition();
      return;
    }

    if (lastState.status === 'error') {
      const errRow = el('div', 'model-picker-inline-error');
      errRow.appendChild(el('span', 'model-picker-tip', lastState.error || '模型列表加载失败'));
      const retryBtn = el('button', 'model-picker-retry', '重试');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => onRetry());
      errRow.appendChild(retryBtn);
      list.appendChild(errRow);
      updatePosition();
      return;
    }

    if (models.length === 0) {
      list.appendChild(el('div', 'model-picker-tip', '未检测到可用模型配置'));
      updatePosition();
      return;
    }

    if (filteredModels.length === 0) {
      list.appendChild(el('div', 'model-picker-tip', '没有匹配的模型'));
      updatePosition();
      return;
    }

    const activeEpoch = panel.epoch;
    let activeItem = null;
    for (const m of filteredModels) {
      const isCurrent = Boolean(lastState.currentProvider)
        && m.id === lastState.currentModelId
        && m.provider === lastState.currentProvider;
      const isFav = isModelFavorite(m, lastState.favorites);
      const isDisabled = (!isCurrent && streaming) || saving;
      const cls = `model-picker-item${isCurrent ? ' active' : ''}${isDisabled ? ' disabled' : ''}${isFav ? ' is-favorite' : ''}`;
      const item = el('div', cls);
      item.setAttribute('role', 'button');
      item.setAttribute('tabindex', isDisabled ? '-1' : '0');
      item.setAttribute('data-model-id', m.id);
      item.setAttribute('data-provider', m.provider);
      item.setAttribute('aria-pressed', isCurrent ? 'true' : 'false');
      if (isDisabled) item.setAttribute('aria-disabled', 'true');

      const info = el('div', 'model-picker-item-info');
      info.appendChild(el('div', 'model-picker-item-name', formatModelDisplayName(m)));
      const providerName = (lastState.providerDisplayNames && lastState.providerDisplayNames[m.provider]) || m.provider;
      info.appendChild(el('div', 'model-picker-item-provider', providerName));

      const check = el('div', 'model-picker-item-check');
      check.innerHTML = CHECK_SVG;

      const favBtn = el('button', `model-picker-item-fav${isFav ? ' is-favorite' : ''}`, isFav ? '★' : '☆');
      favBtn.type = 'button';
      favBtn.setAttribute('aria-label', '收藏模型');
      favBtn.setAttribute('aria-pressed', isFav ? 'true' : 'false');
      favBtn.addEventListener('click', (/** @type {MouseEvent} */ e) => {
        e?.stopPropagation?.();
        onToggleFavorite(m.id, m.provider || '');
      });
      favBtn.addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.stopPropagation?.();
        }
      });

      item.appendChild(info);
      item.appendChild(check);
      item.appendChild(favBtn);
      if (isCurrent) activeItem = item;

      const activateItem = async () => {
        const live = popover.getPanel();
        if (!live || live.epoch !== activeEpoch) return;
        if (isCurrent) {
          close({ focusInput: true });
          return;
        }
        if (lastState.savingModel) return;
        if (lastState.streaming) {
          onNotice('正在生成，结束后再切');
          return;
        }
        const ok = await onSelectModel(m.id, m.provider);
        const after = popover.getPanel();
        if (ok && after && after.epoch === activeEpoch) {
          close({ focusInput: true });
        }
      };

      item.addEventListener('click', async (/** @type {MouseEvent} */ e) => {
        if (e?.target && typeof (/** @type {any} */ (e.target)).closest === 'function'
          && (/** @type {Element} */ (e.target)).closest('.model-picker-item-fav')) {
          return;
        }
        await activateItem();
      });

      item.addEventListener('keydown', async (/** @type {KeyboardEvent} */ e) => {
        if (e.target !== item) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          await activateItem();
        }
      });

      list.appendChild(item);
    }

    updatePosition();
    if (fromSearch) {
      list.scrollTop = 0;
    } else if (activeItem) {
      scrollActiveItemCleanly(list, activeItem);
      const raf = doc.defaultView?.requestAnimationFrame || globalThis.requestAnimationFrame;
      if (typeof raf === 'function') {
        raf(() => {
          const live = popover.getPanel();
          if (!live || live.epoch !== activeEpoch) return;
          scrollActiveItemCleanly(list, activeItem);
        });
      }
    }
  }

  return {
    open: popover.open,
    toggle: popover.toggle,
    render,
    close,
    back: popover.back,
    isOpen: popover.isOpen,
    getModels: () => cachedModels,
    formatModelName: (model) => formatModelDisplayName(model, cachedModels),
  };
}
