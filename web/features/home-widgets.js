/* web/features/home-widgets.js
 *
 * 首页轻内容卡片与陪伴区装配层（从 app.js 解耦）：
 *   1. 今日日报摘要（复用 feed.getSummary / subscribeSummary，绝不重复发请求、不触发已读）；
 *   2. 接续最近对话最多 4 条（委托 recent-sessions 混排，点击走现有 openSession）；
 *   3. 陪伴主视觉文案与输入框占位符（委托 home-companion-meta）。
 */

import { createRecentSessions } from '../recent-sessions.js';
import { resolveCompanionMeta } from '../home-companion-meta.js';
import { colorTagOf } from '../session-actions.js';

function clearChildren(node) {
  if (!node) return;
  const children = [...(node.children || [])];
  for (const child of children) {
    if (typeof node.removeChild === 'function') node.removeChild(child);
    else if (typeof child?.remove === 'function') child.remove();
  }
  if (!node.children?.length && 'textContent' in node) {
    node.textContent = '';
  }
}

function unbindList(list) {
  for (const [node, type, handler] of list) {
    if (typeof node?.removeEventListener === 'function') {
      node.removeEventListener(type, handler);
    }
  }
  list.length = 0;
}

/**
 * 创建首页轻内容装配模块。
 *
 * @param {object} [deps]
 * @param {Document} [deps.document]
 * @param {(id: string) => (any|null|undefined)} [deps.getElement]
 * @param {(pathname: string) => Promise<any>} [deps.api]
 * @param {() => any} [deps.getIdentity]
 * @param {() => (object|null)} [deps.getCurrentAgent]
 * @param {() => (boolean|null)} [deps.getMemoryOn]
 * @param {() => ('home'|'code')} [deps.getActiveNamespace]
 * @param {{ getSummary?: () => any, subscribeSummary?: (fn: (s: any) => void) => (() => void) }|null} [deps.feedFeature]
 * @param {(session: object) => any} [deps.openSession]
 * @param {() => void} [deps.openDrawer]
 * @param {Record<string, { greeting?: string, hintSuffix?: string, placeholder?: string }>} [deps.presetsByAgentId]
 * @param {() => number} [deps.now]
 */
export function createHomeWidgetsFeature({
  document: doc = globalThis.document,
  getElement = (id) => doc?.getElementById?.(id) || null,
  api,
  getIdentity = () => null,
  getCurrentAgent = () => null,
  getMemoryOn = () => null,
  getActiveNamespace = () => 'home',
  feedFeature = null,
  openSession = () => {},
  openDrawer = () => {},
  presetsByAgentId = {},
  now = () => Date.now(),
} = {}) {
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('createHomeWidgetsFeature requires { document }');
  }
  if (typeof api !== 'function') {
    throw new TypeError('createHomeWidgetsFeature requires { api }');
  }

  let mounted = false;
  let disposed = false;
  /** @type {Array<[any, string, Function]>} */
  const recentBindings = [];
  /** @type {(() => void)|null} */
  let unsubFeed = null;

  const recent = createRecentSessions({
    api,
    getIdentity,
    onChange: (items) => renderRecent(items),
    now,
    limit: 4,
  });

  function bindClick(bag, node, handler) {
    if (!node || typeof node.addEventListener !== 'function') return;
    node.addEventListener('click', handler);
    bag.push([node, 'click', handler]);
  }

  function renderFeedSummary(summary) {
    if (disposed) return;
    const linesEl = getElement('homeFeedLines');
    if (!linesEl) return;
    clearChildren(linesEl);

    const items = Array.isArray(summary?.items) ? summary.items.slice(0, 2) : [];
    if (items.length > 0) {
      for (let i = 0; i < items.length; i += 1) {
        const entry = items[i];
        const row = doc.createElement('span');
        row.className = i === 1 ? 'home-feed-line is-secondary' : 'home-feed-line';

        const dot = doc.createElement('span');
        dot.className = 'home-feed-line-dot';
        dot.setAttribute('aria-hidden', 'true');

        const text = doc.createElement('span');
        text.className = 'home-feed-line-text';
        text.textContent = String(entry?.title || '');

        row.appendChild(dot);
        row.appendChild(text);
        linesEl.appendChild(row);
      }
      return;
    }

    const empty = doc.createElement('span');
    empty.className = 'home-feed-empty';
    if (summary?.loading) {
      empty.textContent = '正在同步今日日报…';
    } else if (summary?.hasError) {
      empty.textContent = '日报暂时无法拉取，点击进入重试';
    } else {
      empty.textContent = '今日暂无未读日报';
    }
    linesEl.appendChild(empty);
  }

  function renderRecent(items = []) {
    if (disposed) return;
    const slot = getElement('homeRecentSlot');
    if (!slot) return;

    unbindList(recentBindings);
    clearChildren(slot);

    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      slot.hidden = true;
      return;
    }
    slot.hidden = false;

    const head = doc.createElement('div');
    head.className = 'home-section-head';

    const label = doc.createElement('span');
    label.textContent = '接续最近对话';

    const allBtn = doc.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'home-section-link';
    allBtn.textContent = '全部历史';
    bindClick(recentBindings, allBtn, () => openDrawer());

    head.appendChild(label);
    head.appendChild(allBtn);

    const grid = doc.createElement('div');
    grid.className = 'home-recent-grid';

    for (const item of list) {
      const card = doc.createElement('button');
      card.type = 'button';
      card.className = 'home-recent-card';

      const meta = doc.createElement('div');
      meta.className = 'home-recent-meta';

      // 会话色标（1.6.30-beta）：7px 圆点摆在命名空间标签左侧，只用 --tag-*-bg 上色，
      // 首页继续清爽；没有色标的卡片一点都不变。
      const tag = colorTagOf(item.session);
      if (tag) {
        const dot = doc.createElement('span');
        dot.className = 'home-recent-tag';
        dot.setAttribute('data-color-tag', tag);
        dot.setAttribute('aria-hidden', 'true');
        meta.appendChild(dot);
      }

      const ns = doc.createElement('span');
      ns.className = item.namespace === 'home' ? 'home-recent-ns is-home' : 'home-recent-ns';
      ns.textContent = item.namespace === 'code' ? 'Code' : 'Chat';

      const time = doc.createElement('span');
      time.textContent = item.timeLabel || '';

      meta.appendChild(ns);
      meta.appendChild(time);

      const title = doc.createElement('div');
      title.className = 'home-recent-title';
      title.textContent = item.title || '';

      card.appendChild(meta);
      card.appendChild(title);
      bindClick(recentBindings, card, () => {
        void openSession(item.session);
      });

      grid.appendChild(card);
    }

    slot.appendChild(head);
    slot.appendChild(grid);
  }

  function renderCompanion() {
    if (disposed) return;
    const meta = resolveCompanionMeta({
      agent: getCurrentAgent(),
      memoryOn: getMemoryOn(),
      presetsByAgentId,
    });

    const greetingEl = getElement('heroGreeting');
    if (greetingEl) greetingEl.textContent = meta.greeting;

    const hintEl = getElement('homeMemoryHint');
    if (hintEl) hintEl.textContent = meta.memoryHint;

    const inputEl = getElement('homeInput');
    if (inputEl) inputEl.placeholder = meta.inputPlaceholder;
  }

  function mount() {
    if (mounted || disposed) return;
    mounted = true;

    if (typeof feedFeature?.subscribeSummary === 'function') {
      unsubFeed = feedFeature.subscribeSummary((summary) => renderFeedSummary(summary));
    }
    renderFeedSummary(typeof feedFeature?.getSummary === 'function' ? feedFeature.getSummary() : null);
    renderCompanion();
    renderRecent(recent.getRecent());
  }

  function onAgentChanged() {
    if (disposed) return;
    renderCompanion();
  }

  /**
   * 把抽屉拿到的命名空间列表写进首页最近对话缓存，并把可忽略的一次性回滚闭包透传出去。
   *
   * @param {object[]} [list]
   * @param {'home'|'code'} [namespace]
   * @returns {(() => void)|undefined}
   */
  function syncSessions(list, namespace = getActiveNamespace()) {
    if (disposed) return undefined;
    const ns = namespace === 'code' ? 'code' : 'home';
    return recent.setBucket(ns, Array.isArray(list) ? list : []);
  }

  function syncComplement() {
    if (disposed) return Promise.resolve(undefined);
    const ns = getActiveNamespace() === 'code' ? 'code' : 'home';
    return recent.syncComplement(ns);
  }

  function reset() {
    recent.reset();
    renderCompanion();
    renderFeedSummary(typeof feedFeature?.getSummary === 'function' ? feedFeature.getSummary() : null);
    renderRecent([]);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (unsubFeed) {
      unsubFeed();
      unsubFeed = null;
    }
    unbindList(recentBindings);
    recent.dispose();
    mounted = false;
  }

  return {
    mount,
    onAgentChanged,
    syncSessions,
    syncComplement,
    getRecent: () => recent.getRecent(),
    reset,
    dispose,
  };
}
