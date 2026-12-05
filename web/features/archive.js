/**
 * 归档会话特性。
 *
 * 宿主的归档是**真的移动文件**（`sessions/archived/` 下），不是本地标记：
 *   列表  GET  /api/sessions/archived            → { sessions: [...] }
 *   归档  POST /api/sessions/archive             { sessionId?, sessionPath? }
 *   还原  POST /api/sessions/restore             { sessionId?, sessionPath? }（传归档行里的 path）
 *
 * 归档行字段：`path / sessionId / title / archivedAt / sizeBytes / agentId / agentName`。
 * 注意归档接口不带 namespace，返回的是多个助手混在一起的集合，所以这里如实展示 agentName，
 * 不再假装按 Chat/Code 过滤。
 *
 * 本模块不依赖应用状态层（仅复用纯 UI 图标原语），面板惰性创建，样式复用全局类。
 */

import { createSvgIcon, createTopbarOrb } from '../ui-icons.js';

const PANEL_CLASS = 'archive-panel';
const CACHE_TTL_MS = 20_000;

/** 归档时间只显示到分钟，读起来比 ISO 串顺眼。 */
function formatArchivedAt(value) {
  if (!value) return '';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 格式化归档文件体积。 */
function formatArchiveSize(sizeBytes) {
  const n = Number(sizeBytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return '<1 KB';
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** 为「未命名会话」提供简短区分标记，避免暴露完整本机路径。 */
function shortArchiveTag(row) {
  const sid = typeof row?.sessionId === 'string' ? row.sessionId.trim() : '';
  if (sid) return `#${sid.slice(-6)}`;
  const rawPath = typeof row?.path === 'string' ? row.path : '';
  const base = rawPath.split(/[\\/]/).pop() || '';
  const stem = base.replace(/\.jsonl$/i, '');
  return stem ? `#${stem.slice(-6)}` : '';
}

/**
 * 格式化单条归档的标题与副摘要，供面板展示与单测核验。
 * @param {Record<string, any>} row
 * @returns {{ title: string, meta: string, searchText: string }}
 */
export function formatArchiveSummary(row) {
  const rawTitle = typeof row?.title === 'string' ? row.title.trim() : '';
  const tag = shortArchiveTag(row);
  const title = rawTitle || '未命名会话';
  const parts = [];
  const agentName = typeof row?.agentName === 'string' ? row.agentName.trim() : '';
  const agentLabel = agentName
    ? (row?.agentRetired ? `${agentName}（已停用）` : agentName)
    : (typeof row?.agentId === 'string' ? row.agentId.trim() : '');
  if (agentLabel) parts.push(agentLabel);
  if (row?.sessionKind === 'code') parts.push('Code');
  const when = formatArchivedAt(row?.archivedAt);
  if (when) parts.push(`归档于 ${when}`);
  const sizeLabel = formatArchiveSize(row?.sizeBytes);
  if (sizeLabel) parts.push(sizeLabel);
  if (tag && !rawTitle) parts.push(tag);
  const meta = parts.join(' · ');
  const searchText = [
    title,
    agentLabel,
    row?.sessionId || '',
    tag,
  ].filter(Boolean).join(' ').toLowerCase();
  return { title, meta, searchText };
}

/**
 * @param {object} deps
 * @param {(id: string) => any} deps.getElement
 * @param {(path: string, init?: object) => Promise<any>} deps.api
 * @param {(text: string) => void} deps.flash
 * @param {() => void} deps.onRestored 还原成功后通知外层刷新活跃列表
 * @param {Document} deps.document
 */
export function createArchiveFeature({ getElement, api, flash, onRestored, document: doc }) {
  let panel = null;
  let listEl = null;
  let emptyEl = null;
  let statusEl = null;
  let skeletonEl = null;
  let filterWrapEl = null;
  let searchInputEl = null;
  let clearSearchBtn = null;
  let refreshBtn = null;
  let mounted = false;
  let loading = false;
  let rows = [];
  let filterQuery = '';
  let hasLoaded = false;
  let lastLoadedAt = 0;
  let loadSeq = 0;
  // 退出登录代次：只保护 restore 的迟到回调；普通 close 不推进，恢复 UI 不能被关面板废掉。
  let resetGen = 0;

  function setStatus(text) {
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.hidden = !text;
  }

  function setLoadingVisual(active) {
    if (refreshBtn) refreshBtn.disabled = Boolean(active);
    if (skeletonEl) skeletonEl.hidden = !(active && rows.length === 0);
  }

  function buildPanel() {
    if (panel) return panel;
    if (!doc || typeof doc.createElement !== 'function') return null;

    panel = doc.createElement('div');
    panel.className = PANEL_CLASS;
    panel.hidden = true;

    const head = doc.createElement('div');
    head.className = `${PANEL_CLASS}-head`;

    const backBtn = doc.createElement('button');
    backBtn.type = 'button';
    backBtn.className = `icon-btn ${PANEL_CLASS}-back`;
    backBtn.setAttribute('aria-label', '返回');
    backBtn.appendChild(createTopbarOrb(doc, 'arrow-left', { width: 19, height: 19 }));
    backBtn.addEventListener('click', () => close());
    head.appendChild(backBtn);

    const title = doc.createElement('span');
    title.className = `${PANEL_CLASS}-title`;
    title.textContent = '归档会话';
    head.appendChild(title);

    refreshBtn = doc.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = `icon-btn ${PANEL_CLASS}-refresh`;
    refreshBtn.setAttribute('aria-label', '刷新');
    refreshBtn.appendChild(createTopbarOrb(doc, 'refresh', { width: 17, height: 17 }));
    refreshBtn.addEventListener('click', () => { void reload(); });
    head.appendChild(refreshBtn);
    panel.appendChild(head);

    filterWrapEl = doc.createElement('div');
    filterWrapEl.className = `${PANEL_CLASS}-filter-wrap`;
    filterWrapEl.hidden = true;

    searchInputEl = doc.createElement('input');
    searchInputEl.type = 'search';
    searchInputEl.className = `${PANEL_CLASS}-filter-input`;
    searchInputEl.placeholder = '按标题、助手名或会话标识筛选…';
    searchInputEl.setAttribute('aria-label', '筛选归档会话');

    clearSearchBtn = doc.createElement('button');
    clearSearchBtn.type = 'button';
    clearSearchBtn.className = `${PANEL_CLASS}-filter-clear`;
    clearSearchBtn.setAttribute('aria-label', '清空筛选');
    clearSearchBtn.textContent = '✕';
    clearSearchBtn.hidden = true;

    searchInputEl.addEventListener('input', () => {
      filterQuery = String(searchInputEl.value || '').trim().toLowerCase();
      clearSearchBtn.hidden = !filterQuery;
      renderRows();
    });
    clearSearchBtn.addEventListener('click', () => {
      filterQuery = '';
      searchInputEl.value = '';
      clearSearchBtn.hidden = true;
      renderRows();
    });

    filterWrapEl.appendChild(searchInputEl);
    filterWrapEl.appendChild(clearSearchBtn);
    panel.appendChild(filterWrapEl);

    statusEl = doc.createElement('div');
    statusEl.className = `${PANEL_CLASS}-status`;
    statusEl.hidden = true;
    panel.appendChild(statusEl);

    const body = doc.createElement('div');
    body.className = `${PANEL_CLASS}-body`;

    skeletonEl = doc.createElement('div');
    skeletonEl.className = `${PANEL_CLASS}-skeleton`;
    skeletonEl.hidden = true;
    for (let i = 0; i < 4; i += 1) {
      const skCard = doc.createElement('div');
      skCard.className = `${PANEL_CLASS}-skeleton-card`;
      skeletonEl.appendChild(skCard);
    }
    body.appendChild(skeletonEl);

    listEl = doc.createElement('div');
    listEl.className = `${PANEL_CLASS}-list`;
    body.appendChild(listEl);

    emptyEl = doc.createElement('div');
    emptyEl.className = `${PANEL_CLASS}-empty`;
    emptyEl.textContent = '还没有归档的会话。长按会话可以归档。';
    emptyEl.hidden = true;
    body.appendChild(emptyEl);

    panel.appendChild(body);

    if (doc.body && typeof doc.body.appendChild === 'function') doc.body.appendChild(panel);
    return panel;
  }

  function renderRows() {
    if (!listEl) return;
    listEl.innerHTML = '';
    if (filterWrapEl) filterWrapEl.hidden = rows.length === 0;
    const query = filterQuery;
    const visible = [];
    for (const row of rows) {
      const summary = formatArchiveSummary(row);
      if (query && !summary.searchText.includes(query)) continue;
      visible.push({ row, summary });
    }
    for (const { row, summary } of visible) {
      const item = doc.createElement('div');
      item.className = `${PANEL_CLASS}-row`;

      const main = doc.createElement('div');
      main.className = `${PANEL_CLASS}-main`;

      const name = doc.createElement('div');
      name.className = `${PANEL_CLASS}-name`;
      name.textContent = summary.title;
      main.appendChild(name);

      const meta = doc.createElement('div');
      meta.className = `${PANEL_CLASS}-meta`;
      meta.textContent = summary.meta;
      main.appendChild(meta);

      const restoreBtn = doc.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = `${PANEL_CLASS}-restore`;
      restoreBtn.textContent = '还原';
      restoreBtn.addEventListener('click', () => { void restore(row, restoreBtn); });
      main.appendChild(restoreBtn);

      item.appendChild(main);
      listEl.appendChild(item);
    }
    if (loading && rows.length === 0) {
      emptyEl.hidden = true;
      return;
    }
    if (rows.length === 0) {
      emptyEl.textContent = '还没有归档的会话。长按会话可以归档。';
      emptyEl.hidden = false;
    } else if (visible.length === 0) {
      emptyEl.textContent = '没有匹配的归档会话。';
      emptyEl.hidden = false;
    } else {
      emptyEl.hidden = true;
    }
  }

  async function load({ force = false } = {}) {
    if (!force && hasLoaded && (Date.now() - lastLoadedAt) < CACHE_TTL_MS) {
      renderRows();
      setStatus('');
      return;
    }
    if (loading && !force) return;
    loading = true;
    const mySeq = ++loadSeq;
    setStatus('');
    setLoadingVisual(true);
    try {
      const res = await api('/api/sessions/archived');
      if (mySeq !== loadSeq) return;
      const list = Array.isArray(res?.sessions) ? res.sessions : Array.isArray(res) ? res : [];
      // 只保留能定位到文件的条目：没有 path 的行既打不开也还原不了。
      rows = list.filter((row) => row && typeof row.path === 'string' && row.path);
      hasLoaded = true;
      lastLoadedAt = Date.now();
      loading = false;
      setLoadingVisual(false);
      renderRows();
      setStatus('');
    } catch (err) {
      if (mySeq !== loadSeq) return;
      loading = false;
      setLoadingVisual(false);
      if (!hasLoaded) rows = [];
      renderRows();
      setStatus(err && err.message ? `读取失败：${err.message}` : '读取失败');
    } finally {
      if (mySeq === loadSeq && loading) {
        loading = false;
        setLoadingVisual(false);
      }
    }
  }

  function reload() {
    return load({ force: true });
  }

  async function restore(row, btn) {
    const gen = resetGen;
    if (btn) btn.disabled = true;
    setStatus('');
    try {
      await api('/api/sessions/restore', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // 归档行的 path 就是归档后的路径，宿主要的就是它。
        body: JSON.stringify({
          ...(row.sessionId ? { sessionId: row.sessionId } : {}),
          sessionPath: row.path,
        }),
      });
      if (gen !== resetGen) return;
      // 还原成功会改变归档集合：此前启动的列表请求可能仍带着旧行，不能让它迟到后复活。
      loadSeq += 1;
      loading = false;
      hasLoaded = false;
      lastLoadedAt = 0;
      setLoadingVisual(false);
      rows = rows.filter((r) => r.path !== row.path);
      renderRows();
      onRestored?.();
      flash?.('已还原到会话列表');
    } catch (err) {
      if (gen !== resetGen) return;
      if (btn) btn.disabled = false;
      setStatus(err && err.message ? `还原失败：${err.message}` : '还原失败');
    }
  }

  async function open() {
    const el = buildPanel();
    if (!el) return;
    el.hidden = false;
    await load();
  }

  function close() {
    if (panel) panel.hidden = true;
  }

  function isOpen() {
    return Boolean(panel && !panel.hidden);
  }

  /** 抽屉里的入口按钮。放在会话类型切换下面，属于「列表的另一种视角」。 */
  function mount() {
    if (mounted) return;
    const anchor = getElement('sessionList');
    const holder = anchor && anchor.parentNode ? anchor.parentNode : null;
    if (!holder || typeof doc.createElement !== 'function') return;

    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.id = 'btnArchivedList';
    btn.className = 'archive-entry';
    btn.setAttribute('aria-label', '归档会话');

    const icon = doc.createElement('span');
    icon.className = 'archive-entry-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.appendChild(createSvgIcon(doc, 'archive', { width: 15, height: 15 }));

    const label = doc.createElement('span');
    label.className = 'archive-entry-label';
    label.textContent = '归档会话';

    const chevron = doc.createElement('span');
    chevron.className = 'archive-entry-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.appendChild(createSvgIcon(doc, 'chevron-right', { width: 15, height: 15 }));

    btn.appendChild(icon);
    btn.appendChild(label);
    btn.appendChild(chevron);
    btn.addEventListener('click', () => { void open(); });

    if (anchor && anchor.parentNode === holder) holder.insertBefore(btn, anchor);
    else holder.appendChild(btn);
    mounted = true;
  }

  function reset() {
    resetGen += 1;
    loadSeq++;
    loading = false;
    hasLoaded = false;
    lastLoadedAt = 0;
    filterQuery = '';
    if (searchInputEl) searchInputEl.value = '';
    if (clearSearchBtn) clearSearchBtn.hidden = true;
    setLoadingVisual(false);
    close();
    rows = [];
    renderRows();
    setStatus('');
  }

  return {
    mount,
    open,
    close,
    reset,
    isOpen,
    reload,
    /** 测试用：当前渲染出来的归档行。 */
    getRows: () => rows.slice(),
    _restore: restore,
  };
}
