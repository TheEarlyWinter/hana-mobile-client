/* web/slash-commands.js — Chat 斜杠命令列表缓存、查询过滤与补全浮层
 *
 * 管什么：
 *  1. 纯函数工具：
 *     - parseSlashQuery(value)：识别以 `/` 开头的单行命令前缀（排除换行、空格与路径 `/`）；
 *     - filterCommands(commands, query)：按精确命中 > 前缀命中 > 子串命中 > 描述匹配稳定排序；
 *     - matchKnownSlashCommand(text, commands, options)：仅当整行 trim 后形如 `/word...` 且 `word`
 *       精确命中已知命令 name 或 aliases（默认排除 `/compact`）时判定命中，避免误拦文件路径；
 *     - buildSlashSocketPayload(text, session)：构造 `{ type: 'slash', sessionId, sessionPath, text }`。
 *  2. 独立补全浮层 createSlashCommands(options)：
 *     - 按需（可选防抖）请求 GET /api/commands 并做内存缓存，reset() 时清缓存并作废在途请求；
 *     - 锚定在输入区/触发节点上方渲染紧凑非模态浮层，支持键盘上下/Enter/Tab/Escape 与点击填入；
 *     - 隐藏前调用 blurFocusWithin() 退焦，避免 Chromium/WebView 的 Blocked aria-hidden 告警。
 */

import { blurFocusWithin, containsNode } from './dom-focus.js';

const VIEWPORT_MARGIN = 12;
const GAP_ABOVE_ANCHOR = 8;
const MAX_POPOVER_HEIGHT = 264;
const DEFAULT_VIEWPORT_WIDTH = 390;
const DEFAULT_VIEWPORT_HEIGHT = 844;

const TEXT = {
  title: '斜杠命令',
  loading: '正在加载命令…',
  empty: '暂无可用斜杠命令',
  noMatch: '没有匹配的斜杠命令',
  failed: '命令列表加载失败',
  retry: '重试',
  regionLabel: '斜杠命令补全',
  listLabel: '可用斜杠命令',
};

/**
 * @typedef {object} RawSlashCommand
 * @property {string} name
 * @property {string[]} [aliases]
 * @property {string} [description]
 * @property {string} [permission]
 * @property {string} [scope]
 * @property {string} [source]
 */

/**
 * @typedef {object} SlashCommand
 * @property {string} name
 * @property {string[]} aliases
 * @property {string} description
 * @property {string} permission
 * @property {string} scope
 * @property {string} source
 */

/**
 * @typedef {object} SlashCommandMatch
 * @property {SlashCommand} command
 * @property {string} name
 * @property {string} matchedBy
 * @property {string} args
 * @property {string} text
 */

/**
 * @typedef {object} SlashPickContext
 * @property {string} fillText
 * @property {string} query
 * @property {() => void} [applyFill]
 */

/**
 * @typedef {object} SlashCommandsOptions
 * @property {(pathname: string, init?: object) => Promise<any>} api
 * @property {Document} document
 * @property {(id: string) => (HTMLElement | Element | null | undefined)} [getElement]
 * @property {() => (HTMLElement | Element | null | undefined)} [getInputEl]
 * @property {() => (HTMLElement | Element | null | undefined)} [getAnchorEl]
 * @property {(cmd: SlashCommand, context: SlashPickContext) => void} [onPickCommand]
 * @property {(cmd: SlashCommand, context: SlashPickContext) => void} [onSelect]
 * @property {(message: string, opts?: { level?: string, detail?: string }) => void} [onNotice]
 * @property {number} [debounceMs]
 */

/**
 * 归一化单条命令对象；无效条目返回 null。
 *
 * @param {any} item
 * @returns {SlashCommand | null}
 */
function normalizeCommandItem(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.name !== 'string') return null;
  const name = item.name.trim().replace(/^\/+/, '');
  if (!name || /[\s/]/.test(name)) return null;
  const nameLower = name.toLowerCase();

  /** @type {string[]} */
  const aliases = [];
  const seenAliases = new Set([nameLower]);
  if (Array.isArray(item.aliases)) {
    for (const rawAlias of item.aliases) {
      if (typeof rawAlias !== 'string') continue;
      const alias = rawAlias.trim().replace(/^\/+/, '');
      if (!alias || /[\s/]/.test(alias)) continue;
      const aliasLower = alias.toLowerCase();
      if (seenAliases.has(aliasLower)) continue;
      seenAliases.add(aliasLower);
      aliases.push(alias);
    }
  }

  return {
    name,
    aliases,
    description: typeof item.description === 'string' ? item.description.trim() : '',
    permission: typeof item.permission === 'string' ? item.permission.trim() : '',
    scope: typeof item.scope === 'string' ? item.scope.trim() : '',
    source: typeof item.source === 'string' ? item.source.trim() : '',
  };
}

/**
 * 归一化命令数组并按小写名称去重。
 *
 * @param {any[]} list
 * @returns {SlashCommand[]}
 */
function normalizeCommandArray(list) {
  /** @type {SlashCommand[]} */
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const cmd = normalizeCommandItem(item);
    if (!cmd) continue;
    const key = cmd.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cmd);
  }
  return out;
}

/**
 * 归一化宿主 `GET /api/commands` 响应；契约不符时返回 null。
 *
 * @param {any} raw
 * @returns {SlashCommand[] | null}
 */
export function normalizeSlashCommands(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.commands)) return null;
  return normalizeCommandArray(raw.commands);
}

/**
 * 解析输入框文本是否为可补全的斜杠命令单行前缀。
 * 返回不含 `/` 的查询串（例如 `'/' -> ''`、`'/he' -> 'he'`）；
 * 含换行、空白、第二道 `/` 或非 `/` 开头一律返回 `null`。
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function parseSlashQuery(value) {
  if (typeof value !== 'string') return null;
  if (!value.startsWith('/')) return null;
  if (value.includes('\n') || value.includes('\r')) return null;
  const rest = value.slice(1);
  if (/\s/.test(rest) || rest.includes('/')) return null;
  return rest;
}

/**
 * 过滤并按匹配度稳定排序斜杠命令列表：
 * name 精确 > alias 精确 > name 前缀 > alias 前缀 > name/alias 子串 > description 子串。
 *
 * @param {readonly RawSlashCommand[] | null | undefined} commands
 * @param {unknown} [query]
 * @returns {SlashCommand[]}
 */
export function filterCommands(commands, query = '') {
  if (!Array.isArray(commands) || commands.length === 0) return [];
  const normalized = normalizeCommandArray(/** @type {any[]} */ (commands));
  const q = typeof query === 'string' ? query.trim().replace(/^\/+/, '').toLowerCase() : '';
  if (!q) return normalized;

  /** @type {{ cmd: SlashCommand, rank: number, index: number }[]} */
  const scored = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const cmd = normalized[i];
    const nameLower = cmd.name.toLowerCase();
    const aliasLowers = cmd.aliases.map((a) => a.toLowerCase());
    const descLower = cmd.description.toLowerCase();

    let rank = -1;
    if (nameLower === q) {
      rank = 0;
    } else if (aliasLowers.includes(q)) {
      rank = 1;
    } else if (nameLower.startsWith(q)) {
      rank = 2;
    } else if (aliasLowers.some((a) => a.startsWith(q))) {
      rank = 3;
    } else if (nameLower.includes(q) || aliasLowers.some((a) => a.includes(q))) {
      rank = 4;
    } else if (descLower.includes(q)) {
      rank = 5;
    }

    if (rank >= 0) scored.push({ cmd, rank, index: i });
  }

  scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));
  return scored.map((entry) => entry.cmd);
}

/**
 * 判断输入文本是否精确命中已知斜杠命令（默认排除 `/compact`，由会话控制优先处理）。
 * 只有整行 trim 后形如 `/word` 或 `/word args` 且 `word` 精确命中已知命令的 `name` 或 `aliases`
 * 才返回匹配结果，避免把 `/usr/bin/node` 这类路径误判为斜杠命令。
 *
 * @param {unknown} text
 * @param {readonly RawSlashCommand[] | null | undefined} commands
 * @param {{ excludeCompact?: boolean }} [options]
 * @returns {SlashCommandMatch | null}
 */
export function matchKnownSlashCommand(text, commands, options = {}) {
  const { excludeCompact = true } = options || {};
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  if (/[\r\n]/.test(trimmed)) return null;

  const m = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!m) return null;
  const token = m[1];
  if (!token || token.includes('/')) return null;
  const tokenLower = token.toLowerCase();

  if (!Array.isArray(commands) || commands.length === 0) return null;
  const normalized = normalizeCommandArray(/** @type {any[]} */ (commands));

  for (const cmd of normalized) {
    let matchedBy = '';
    if (cmd.name.toLowerCase() === tokenLower) {
      matchedBy = cmd.name;
    } else {
      const aliasMatch = cmd.aliases.find((a) => a.toLowerCase() === tokenLower);
      if (aliasMatch) matchedBy = aliasMatch;
    }
    if (!matchedBy) continue;
    if (excludeCompact && cmd.name.toLowerCase() === 'compact') return null;
    return {
      command: cmd,
      name: cmd.name,
      matchedBy,
      args: (m[2] || '').trim(),
      text: trimmed,
    };
  }

  return null;
}

/**
 * 构造发送非 `/compact` 斜杠命令的 WS 帧。
 *
 * @param {unknown} text
 * @param {{ sessionId?: string | null, sessionPath?: string | null, path?: string | null } | null | undefined} [session]
 * @returns {{ type: 'slash', sessionId: string | null, sessionPath: string | null, text: string } | null}
 */
export function buildSlashSocketPayload(text, session = null) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed || !trimmed.startsWith('/')) return null;
  return {
    type: 'slash',
    sessionId: session?.sessionId || null,
    sessionPath: session?.sessionPath || session?.path || null,
    text: trimmed,
  };
}

/** @param {any} node */
function clearChildren(node) {
  if (!node) return;
  for (const child of [...(node.children || [])]) {
    node.removeChild?.(child);
  }
}

/**
 * @param {Document} doc
 */
function buildOverlay(doc) {
  /** @param {string} tag @param {string} [cls] @param {string} [text] */
  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };

  const root = el('div', 'slash-commands');
  root.id = 'slashCommands';
  root.hidden = true;
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', TEXT.regionLabel);

  const head = el('div', 'slash-commands-head');
  const title = el('span', 'slash-commands-title', TEXT.title);
  const count = el('span', 'slash-commands-count');
  head.appendChild(title);
  head.appendChild(count);

  const status = el('div', 'slash-commands-status');
  status.hidden = true;
  const statusText = el('span', 'slash-commands-status-text');
  const retryBtn = /** @type {HTMLButtonElement} */ (el('button', 'slash-commands-retry'));
  retryBtn.type = 'button';
  retryBtn.hidden = true;
  status.appendChild(statusText);
  status.appendChild(retryBtn);

  const list = el('div', 'slash-commands-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', TEXT.listLabel);

  root.appendChild(head);
  root.appendChild(status);
  root.appendChild(list);
  doc.body?.appendChild?.(root);

  return { root, head, count, status, statusText, retryBtn, list };
}

/**
 * 创建斜杠命令列表缓存与补全浮层控制器。
 *
 * @param {SlashCommandsOptions} options
 */
export function createSlashCommands(options) {
  const {
    api,
    document: doc,
    getElement = (id) => doc?.getElementById?.(id) ?? null,
    getInputEl = () => getElement('input'),
    getAnchorEl = () => getElement('composer') || getInputEl(),
    onPickCommand = null,
    onSelect = null,
    onNotice = null,
    debounceMs = 0,
  } = options || {};

  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('createSlashCommands requires { document }');
  }
  if (typeof api !== 'function') {
    throw new TypeError('createSlashCommands requires { api }');
  }

  const els = buildOverlay(doc);
  /** @type {WeakSet<object>} */
  const handledKeyEvents = new WeakSet();

  /** @type {SlashCommand[] | null} */
  let cachedCommands = null;
  /** @type {Promise<SlashCommand[]> | null} */
  let inflightLoad = null;
  let loadGen = 0;
  let loading = false;
  /** @type {string | null} */
  let loadError = null;
  let noticeSentForError = false;

  let open = false;
  let currentQuery = '';
  /** @type {SlashCommand[]} */
  let visibleCommands = [];
  let activeIndex = -1;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let debounceTimer = null;
  let disposed = false;

  /** @type {any} */
  let boundInputEl = null;

  /** @returns {HTMLInputElement | HTMLTextAreaElement | null} */
  function resolveInputEl() {
    const el = getInputEl?.() ?? null;
    return /** @type {HTMLInputElement | HTMLTextAreaElement | null} */ (el);
  }

  function clearDebounce() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function emitErrorNoticeOnce(message) {
    if (noticeSentForError || typeof onNotice !== 'function') return;
    noticeSentForError = true;
    try {
      onNotice(message, { level: 'error' });
    } catch {
      // 提示回调异常不阻断主流程
    }
  }

  function updatePosition() {
    if (!open || els.root.hidden) return;
    const anchorEl = getAnchorEl?.() || resolveInputEl();
    const rect = anchorEl && typeof anchorEl.getBoundingClientRect === 'function'
      ? anchorEl.getBoundingClientRect()
      : null;

    if (!rect || (rect.width <= 0 && rect.height <= 0 && rect.top <= 0)) {
      els.root.style.left = '';
      els.root.style.right = '';
      els.root.style.top = '';
      els.root.style.bottom = '';
      els.root.style.width = '';
      els.list.style.maxHeight = '';
      return;
    }

    const win = doc.defaultView || null;
    const layoutWidth = win?.innerWidth || doc.documentElement?.clientWidth || DEFAULT_VIEWPORT_WIDTH;
    const layoutHeight = win?.innerHeight || doc.documentElement?.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
    const vv = win?.visualViewport || null;
    const vvWidth = Number(vv?.width);
    const vvHeight = Number(vv?.height);
    const hasVv = vvWidth > 0 && vvHeight > 0;
    const viewLeft = hasVv ? Number(vv?.offsetLeft) || 0 : 0;
    const viewTop = hasVv ? Number(vv?.offsetTop) || 0 : 0;
    const viewRight = hasVv ? viewLeft + vvWidth : layoutWidth;
    const viewBottom = hasVv ? viewTop + vvHeight : layoutHeight;
    const viewWidth = Math.max(160, viewRight - viewLeft);

    const maxWidth = Math.max(160, viewWidth - VIEWPORT_MARGIN * 2);
    const width = Math.min(maxWidth, Math.max(Math.min(280, maxWidth), Math.min(440, rect.width || maxWidth)));
    const minLeft = viewLeft + VIEWPORT_MARGIN;
    const maxLeft = Math.max(minLeft, viewRight - width - VIEWPORT_MARGIN);
    const idealLeft = Number(rect.left) || minLeft;
    const left = Math.round(Math.min(Math.max(minLeft, idealLeft), maxLeft));

    const anchorTop = Number(rect.top) || 0;
    const anchorBottom = Number.isFinite(rect.bottom) ? rect.bottom : anchorTop + (Number(rect.height) || 0);
    const spaceAbove = Math.max(0, anchorTop - GAP_ABOVE_ANCHOR - (viewTop + VIEWPORT_MARGIN));
    const spaceBelow = Math.max(0, viewBottom - VIEWPORT_MARGIN - (anchorBottom + GAP_ABOVE_ANCHOR));
    const placeBelow = spaceAbove < 96 && spaceBelow > spaceAbove;

    const available = placeBelow ? spaceBelow : spaceAbove;
    const listMax = Math.max(88, Math.floor(Math.min(MAX_POPOVER_HEIGHT, available) - 42));

    els.root.style.left = `${left}px`;
    els.root.style.right = 'auto';
    els.root.style.width = `${Math.round(width)}px`;
    els.list.style.maxHeight = `${listMax}px`;

    if (placeBelow) {
      els.root.style.top = `${Math.round(anchorBottom + GAP_ABOVE_ANCHOR)}px`;
      els.root.style.bottom = 'auto';
    } else {
      els.root.style.bottom = `${Math.round(layoutHeight - anchorTop + GAP_ABOVE_ANCHOR)}px`;
      els.root.style.top = 'auto';
    }
  }

  function updateActiveItemUI() {
    const items = els.list.children || [];
    for (let i = 0; i < items.length; i += 1) {
      const row = /** @type {HTMLElement} */ (items[i]);
      const isActive = i === activeIndex;
      row.classList?.toggle?.('is-active', isActive);
      row.setAttribute?.('aria-selected', isActive ? 'true' : 'false');
      if (isActive && typeof row.scrollIntoView === 'function') {
        try {
          row.scrollIntoView({ block: 'nearest' });
        } catch {
          // 极简环境忽略 scrollIntoView 参数异常
        }
      }
    }
  }

  /**
   * @param {SlashCommand} cmd
   */
  function applyFillToInput(cmd) {
    const fillText = `/${cmd.name} `;
    const inputEl = resolveInputEl();
    if (inputEl && 'value' in inputEl) {
      inputEl.value = fillText;
      if (typeof inputEl.setSelectionRange === 'function') {
        try {
          inputEl.setSelectionRange(fillText.length, fillText.length);
        } catch {
          // 部分输入类型不支持 setSelectionRange
        }
      }
      if (typeof inputEl.dispatchEvent === 'function' && typeof Event === 'function') {
        try {
          inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        } catch {
          // 假 DOM 环境忽略 Event 构造限制
        }
      }
      if (typeof inputEl.focus === 'function') inputEl.focus();
    }
    return fillText;
  }

  /**
   * @param {SlashCommand} cmd
   */
  function pickCommand(cmd) {
    if (!cmd || disposed) return;
    const fillText = `/${cmd.name} `;
    const querySnapshot = currentQuery;

    if (typeof onSelect === 'function') {
      close({ focusInput: false });
      onSelect(cmd, {
        fillText,
        query: querySnapshot,
        applyFill: () => applyFillToInput(cmd),
      });
      return;
    }

    close({ focusInput: false });
    applyFillToInput(cmd);
    if (typeof onPickCommand === 'function') {
      onPickCommand(cmd, { fillText, query: querySnapshot });
    }
  }

  function render() {
    if (!open) return;

    clearChildren(els.list);

    if (loading && cachedCommands === null) {
      visibleCommands = [];
      activeIndex = -1;
      els.count.textContent = '';
      els.statusText.textContent = TEXT.loading;
      els.retryBtn.hidden = true;
      els.retryBtn.textContent = '';
      els.status.hidden = false;
      els.list.hidden = true;
      els.root.hidden = false;
      updatePosition();
      return;
    }

    if (loadError && cachedCommands === null) {
      visibleCommands = [];
      activeIndex = -1;
      els.count.textContent = '';
      els.statusText.textContent = loadError;
      els.retryBtn.textContent = TEXT.retry;
      els.retryBtn.hidden = false;
      els.status.hidden = false;
      els.list.hidden = true;
      els.root.hidden = false;
      updatePosition();
      return;
    }

    const allCommands = cachedCommands || [];
    visibleCommands = filterCommands(allCommands, currentQuery);

    if (!allCommands.length) {
      activeIndex = -1;
      els.count.textContent = '0';
      els.statusText.textContent = TEXT.empty;
      els.retryBtn.hidden = true;
      els.retryBtn.textContent = '';
      els.status.hidden = false;
      els.list.hidden = true;
      els.root.hidden = false;
      updatePosition();
      return;
    }

    if (!visibleCommands.length) {
      activeIndex = -1;
      els.count.textContent = '0';
      els.statusText.textContent = TEXT.noMatch;
      els.retryBtn.hidden = true;
      els.retryBtn.textContent = '';
      els.status.hidden = false;
      els.list.hidden = true;
      els.root.hidden = false;
      updatePosition();
      return;
    }

    els.status.hidden = true;
    els.retryBtn.hidden = true;
    els.retryBtn.textContent = '';
    els.list.hidden = false;
    els.count.textContent = String(visibleCommands.length);
    if (activeIndex < 0 || activeIndex >= visibleCommands.length) {
      activeIndex = 0;
    }

    for (let i = 0; i < visibleCommands.length; i += 1) {
      const cmd = visibleCommands[i];
      const isActive = i === activeIndex;
      const row = /** @type {HTMLButtonElement} */ (doc.createElement('button'));
      row.type = 'button';
      row.className = isActive ? 'slash-commands-item is-active' : 'slash-commands-item';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', isActive ? 'true' : 'false');
      row.setAttribute('data-command', cmd.name);

      const main = doc.createElement('div');
      main.className = 'slash-commands-item-main';

      const nameEl = doc.createElement('span');
      nameEl.className = 'slash-commands-name';
      nameEl.textContent = `/${cmd.name}`;
      main.appendChild(nameEl);

      if (cmd.aliases.length > 0) {
        const aliasesWrap = doc.createElement('span');
        aliasesWrap.className = 'slash-commands-aliases';
        for (const alias of cmd.aliases) {
          const badge = doc.createElement('span');
          badge.className = 'slash-commands-alias';
          badge.textContent = `/${alias}`;
          aliasesWrap.appendChild(badge);
        }
        main.appendChild(aliasesWrap);
      }

      row.appendChild(main);

      if (cmd.description) {
        const descEl = doc.createElement('div');
        descEl.className = 'slash-commands-desc';
        descEl.textContent = cmd.description;
        row.appendChild(descEl);
      }

      row.addEventListener('pointerdown', (ev) => {
        ev?.preventDefault?.();
      });
      row.addEventListener('mousedown', (ev) => {
        ev?.preventDefault?.();
      });
      row.addEventListener('click', () => {
        pickCommand(cmd);
      });

      els.list.appendChild(row);
    }

    els.root.hidden = false;
    updatePosition();
  }

  /**
   * 拉取并缓存 `/api/commands`；支持并发复用与 reset() 后作废过期结果。
   *
   * @param {{ force?: boolean }} [loadOptions]
   * @returns {Promise<SlashCommand[]>}
   */
  async function ensureLoaded(loadOptions = {}) {
    if (disposed) return [];
    const { force = false } = loadOptions || {};
    if (!force && cachedCommands !== null) return cachedCommands;
    if (!force && inflightLoad) return inflightLoad;

    const gen = loadGen;
    loading = true;
    loadError = null;
    if (open) render();

    const promise = (async () => {
      try {
        const raw = await api('/api/commands');
        if (disposed || gen !== loadGen) return [];
        const normalized = normalizeSlashCommands(raw);
        if (normalized === null) {
          loadError = TEXT.failed;
          emitErrorNoticeOnce(TEXT.failed);
          return [];
        }
        cachedCommands = normalized;
        loadError = null;
        noticeSentForError = false;
        return cachedCommands;
      } catch {
        if (disposed || gen !== loadGen) return [];
        loadError = TEXT.failed;
        emitErrorNoticeOnce(TEXT.failed);
        return [];
      } finally {
        if (gen === loadGen) {
          loading = false;
          inflightLoad = null;
          if (!disposed && open) render();
        }
      }
    })();

    inflightLoad = promise;
    return promise;
  }

  /**
   * 同步输入框当前值：命中斜杠前缀时展开并过滤，否则收起浮层。
   *
   * @returns {Promise<void>}
   */
  async function syncFromInput() {
    if (disposed) return;
    bindInputIfNeeded();
    const inputEl = resolveInputEl();
    if (!inputEl || /** @type {any} */ (inputEl).disabled || /** @type {any} */ (inputEl).readOnly) {
      close({ focusInput: false });
      return;
    }

    const query = parseSlashQuery(/** @type {any} */ (inputEl).value);
    if (query === null) {
      loadError = null;
      noticeSentForError = false;
      close({ focusInput: false });
      return;
    }

    const queryChanged = currentQuery !== query;
    currentQuery = query;
    if (queryChanged || !open) activeIndex = 0;
    open = true;

    if (cachedCommands === null) {
      render();
      if (!loadError && !inflightLoad) {
        await ensureLoaded();
      }
      return;
    }

    render();
  }

  /**
   * 收起补全浮层；隐藏前先清除浮层内部焦点，防止 Blocked aria-hidden。
   *
   * @param {{ focusInput?: boolean }} [closeOptions]
   */
  function close(closeOptions = {}) {
    const { focusInput = false } = closeOptions || {};
    clearDebounce();
    blurFocusWithin(doc, els.root);
    els.retryBtn.hidden = true;
    els.retryBtn.textContent = '';
    els.root.hidden = true;
    open = false;
    visibleCommands = [];
    activeIndex = -1;
    if (focusInput && !disposed) {
      const inputEl = resolveInputEl();
      if (inputEl && typeof inputEl.focus === 'function') inputEl.focus();
    }
  }

  /**
   * 返回键处理：仅在浮层展开时收起并回焦输入框。
   *
   * @returns {boolean}
   */
  function back() {
    if (!open) return false;
    close({ focusInput: true });
    return true;
  }

  /**
   * 处理输入框键盘事件；返回 true 表示事件已被补全浮层消费。
   *
   * @param {KeyboardEvent | { key?: string, isComposing?: boolean, keyCode?: number, shiftKey?: boolean, ctrlKey?: boolean, metaKey?: boolean, altKey?: boolean, preventDefault?: () => void, stopPropagation?: () => void } | null | undefined} ev
   * @returns {boolean}
   */
  function handleKeydown(ev) {
    if (!open || disposed || !ev) return false;
    if (typeof ev === 'object') {
      if (handledKeyEvents.has(ev)) return false;
      handledKeyEvents.add(ev);
    }

    const key = ev.key;
    if (key === 'Escape') {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      close({ focusInput: true });
      return true;
    }

    if (key === 'ArrowDown') {
      ev.preventDefault?.();
      if (visibleCommands.length > 0) {
        activeIndex = (activeIndex + 1 + visibleCommands.length) % visibleCommands.length;
        updateActiveItemUI();
      }
      return true;
    }

    if (key === 'ArrowUp') {
      ev.preventDefault?.();
      if (visibleCommands.length > 0) {
        activeIndex = activeIndex <= 0 ? visibleCommands.length - 1 : activeIndex - 1;
        updateActiveItemUI();
      }
      return true;
    }

    if (key === 'Enter' || key === 'Tab') {
      if (ev.isComposing || ev.keyCode === 229) return false;
      if (key === 'Enter' && (ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey)) {
        return false;
      }
      if (activeIndex >= 0 && activeIndex < visibleCommands.length) {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        pickCommand(visibleCommands[activeIndex]);
        return true;
      }
      return false;
    }

    return false;
  }

  /**
   * 重置模块状态与内存命令缓存（登出 / 切换身份时调用）。
   */
  function reset() {
    loadGen += 1;
    clearDebounce();
    cachedCommands = null;
    inflightLoad = null;
    loading = false;
    loadError = null;
    noticeSentForError = false;
    currentQuery = '';
    close({ focusInput: false });
  }

  function handleInputEvent() {
    if (disposed) return;
    if (debounceMs > 0) {
      clearDebounce();
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void syncFromInput();
      }, debounceMs);
      return;
    }
    void syncFromInput();
  }

  /** @param {any} ev */
  function handleInputKeydown(ev) {
    handleKeydown(ev);
  }

  function bindInputIfNeeded() {
    const nextInput = resolveInputEl();
    if (nextInput === boundInputEl) return;
    if (boundInputEl && typeof boundInputEl.removeEventListener === 'function') {
      boundInputEl.removeEventListener('input', handleInputEvent);
      boundInputEl.removeEventListener('keydown', handleInputKeydown);
    }
    boundInputEl = nextInput;
    if (boundInputEl && typeof boundInputEl.addEventListener === 'function') {
      boundInputEl.addEventListener('input', handleInputEvent);
      boundInputEl.addEventListener('keydown', handleInputKeydown);
    }
  }

  /** @param {any} ev */
  function handleOutsidePointer(ev) {
    if (!open || disposed) return;
    const target = ev?.target || null;
    if (!target) return;
    if (containsNode(els.root, target)) return;
    if (containsNode(resolveInputEl(), target)) return;
    close({ focusInput: false });
  }

  function handleViewportResize() {
    if (open && !disposed) updatePosition();
  }

  els.retryBtn.addEventListener('pointerdown', (ev) => {
    ev?.preventDefault?.();
  });
  els.retryBtn.addEventListener('click', () => {
    void ensureLoaded({ force: true });
  });

  doc.addEventListener?.('pointerdown', handleOutsidePointer);
  const win = doc.defaultView || null;
  win?.addEventListener?.('resize', handleViewportResize);
  win?.visualViewport?.addEventListener?.('resize', handleViewportResize);

  bindInputIfNeeded();

  /**
   * 销毁浮层 DOM 并解绑所有监听器。
   */
  function dispose() {
    if (disposed) return;
    reset();
    disposed = true;
    if (boundInputEl && typeof boundInputEl.removeEventListener === 'function') {
      boundInputEl.removeEventListener('input', handleInputEvent);
      boundInputEl.removeEventListener('keydown', handleInputKeydown);
    }
    boundInputEl = null;
    doc.removeEventListener?.('pointerdown', handleOutsidePointer);
    win?.removeEventListener?.('resize', handleViewportResize);
    win?.visualViewport?.removeEventListener?.('resize', handleViewportResize);
    els.root.parentNode?.removeChild?.(els.root);
  }

  return {
    root: els.root,
    ensureLoaded,
    syncFromInput,
    handleKeydown,
    close,
    back,
    isOpen: () => open,
    reset,
    dispose,
    getCommands: () => (cachedCommands ? [...cachedCommands] : []),
    /**
     * @param {unknown} text
     * @param {{ excludeCompact?: boolean }} [matchOptions]
     */
    matchCommand: (text, matchOptions) => matchKnownSlashCommand(text, cachedCommands || [], matchOptions),
    updatePosition,
  };
}
