/* web/session-list-view.js
 *
 * 会话列表视图控制器与纯函数工具。
 * 从 web/app.js 抽取，负责会话列表的渲染、格式化、DOM 构建及交互事件处理。
 */

import { createAvatarView, agentAvatarUrl } from './avatar-view.js';
import { colorTagOf, isPinned } from './session-actions.js';
import { formatUnread, sessionKeyOf } from './session-read-state.js';

/**
 * 提取路径中的基名 (basename)。
 * 支持 Windows 反斜杠及 POSIX 斜杠，自动忽略尾部斜杠。
 */
export function baseName(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

/**
 * 计算会话排序与展示的时间戳。
 * 优先级：modified > updatedAt > lastActiveAt > mtime > createdAt。
 */
export function sessionTime(s) {
  if (!s) return 0;
  const raw = s.modified || s.updatedAt || s.lastActiveAt || s.mtime || s.createdAt;
  if (!raw) return 0;
  const t = typeof raw === 'number' ? raw : Date.parse(raw);
  return Number.isFinite(t) ? t : 0;
}

/**
 * 格式化相对时间。
 * 缺省或 0 返回空字符串；支持注入当前时间基准。
 */
export function fmtAgo(ts, nowMs = Date.now()) {
  if (!ts) return '';
  const diff = nowMs - ts;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} 小时前`;
  if (diff < 7 * 86400e3) return `${Math.floor(diff / 86400e3)} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/**
 * 今天 / 昨天 / 最近一周 / 更早 —— 按本地日期分段。
 * 支持注入当前时间基准。
 */
export function dayBucket(ts, nowMs = Date.now()) {
  if (!ts) return '更早';
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startOfToday) return '今天';
  if (ts >= startOfToday - 86400e3) return '昨天';
  if (ts >= startOfToday - 7 * 86400e3) return '最近一周';
  return '更早';
}

/**
 * 提取会话标题。
 * 优先级：title || name -> firstMessage(前60字) -> '(无标题)'。
 */
export function sessionTitle(s) {
  if (!s) return '(无标题)';
  const t = s.title || s.name;
  if (t && String(t).trim()) return String(t).trim();
  const first = s.firstMessage && String(s.firstMessage).trim();
  if (first) return first.slice(0, 60);
  return '(无标题)';
}

/**
 * 计算会话所属文件夹展示名。
 * 保证先 basename 后 homeFolder fallback。
 */
export function sessionFolder(s, homeFolder = '') {
  if (!s) return homeFolder || '';
  const base = baseName(s.cwd || s.workspace || s.folder || s.homeFolder || '');
  return base || homeFolder || '';
}

/**
 * 判断是否为空白幽灵会话（无标题且明确 0 条消息的非置顶非活跃会话）。
 * 严格要求 messageCount 明确等于 0（undefined / null 一律不折叠，兼容缺省字段测试夹具）。
 *
 * @param {Record<string, any>|null|undefined} s
 * @param {{ isActive?: boolean }} [opts]
 * @returns {boolean}
 */
export function isEmptyGhostSession(s, { isActive = false } = {}) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
  if (isActive) return false;
  if (isPinned(s)) return false;
  if (s.isNew || s.streaming || s.busy) return false;
  const count = s.messageCount;
  const isZeroCount = typeof count === 'number'
    ? count === 0
    : (typeof count === 'string' && count.trim() === '0');
  if (!isZeroCount) return false;
  return sessionTitle(s) === '(无标题)';
}

/**
 * 判断两条会话记录是否指向同一会话（仅在折叠保护时用于豁免当前活跃会话）。
 */
function sameSessionRef(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (a === b) return true;
  const ka = sessionKeyOf(a);
  const kb = sessionKeyOf(b);
  if (ka && kb && ka === kb) return true;
  if (a.sessionId && b.sessionId && a.sessionId === b.sessionId) return true;
  if (a.path && b.path && a.path === b.path) return true;
  return false;
}

/**
 * 置顶组内的排序（HanaAgent 1.6.30-beta 的 pinOrder）：
 *   - 双方都有有限 pinOrder → 按数值升序（0 在最前，与桌面端拖拽后的顺序一致）；
 *   - 只有一方有 → 有 order 的在前（服务端显式排过序的比「只有 pinnedAt」的更权威）；
 *   - 都没有 → 维持外层的 sessionTime 降序（旧宿主 / 乐观更新都不带 pinOrder）。
 */
function comparePinnedOrder(a, b) {
  const ao = Number.isFinite(a?.pinOrder) ? a.pinOrder : null;
  const bo = Number.isFinite(b?.pinOrder) ? b.pinOrder : null;
  if (ao !== null && bo !== null) return ao - bo;
  if (ao !== null) return -1;
  if (bo !== null) return 1;
  return sessionTime(b) - sessionTime(a);
}

/**
 * 创建会话列表视图。
 *
 * @param {object} [options]
 * @param {Document} [options.document] - DOM 工厂实例，杜绝全局隐式读取
 * @param {HTMLElement} [options.container] - 列表挂载容器
 * @param {Function} [options.getContext] - 获取实时上下文 { agentName, homeFolder, agents, activeSession, activeSessionKey }
 * @param {Function} [options.onOpenSession] - 会话项点击回调
 * @param {Function} [options.onRowAction] - 长按 / 右键回调，用于会话操作菜单
 * @param {((session: object) => number)|null} [options.unreadOf] - 返回未读条数（0 = 已读）；不传则不标记
 * @param {((session: object) => boolean)|null} [options.isActiveSession] - 可选外部判定当前活跃会话（豁免折叠）
 * @param {Function} [options.now=() => Date.now()] - 时间基准生成函数，便于单测精确控制
 */
export function createSessionListView({
  document: doc,
  container,
  getContext,
  onOpenSession,
  onRowAction,
  unreadOf = null,
  isActiveSession = null,
  now = () => Date.now(),
} = {}) {
  if (!doc) {
    throw new Error('createSessionListView requires { document }');
  }
  if (!container) {
    throw new Error('createSessionListView requires { container }');
  }

  const { paintAvatar } = createAvatarView({ document: doc });
  let ghostsExpanded = false;

  const el = (tag, cls, text) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  function isSessionActive(s, ctx) {
    if (typeof isActiveSession === 'function' && isActiveSession(s)) return true;
    if (ctx?.activeSession && sameSessionRef(s, ctx.activeSession)) return true;
    if (ctx?.activeSessionKey) {
      const k = sessionKeyOf(s);
      if (k && k === ctx.activeSessionKey) return true;
    }
    return false;
  }

  function showLoading() {
    ghostsExpanded = false;
    container.innerHTML = '';
    container.appendChild(el('div', 'empty', '载入中…'));
  }

  function showError(error) {
    const msg = typeof error === 'string' ? error : (error?.message || String(error || ''));
    container.innerHTML = '';
    container.appendChild(el('div', 'empty', '拉取会话失败：' + msg));
  }

  function row(s) {
    const rowEl = el('div', 'session-item');
    // 记下稳定的会话标识：上层标已读时要回找到这一行就地摘角标，
    // 不重绘整个列表（重绘会丢掉抽屉的滚动位置）。
    const key = sessionKeyOf(s);
    if (key) rowEl.setAttribute('data-session-key', key);
    // 会话色标（1.6.30-beta）：只有服务端给的有效 6 色才写属性，样式全走 CSS 变量。
    const tag = colorTagOf(s);
    if (tag) rowEl.setAttribute('data-color-tag', tag);
    const ctx = getContext?.() || {};

    const agent = s.agentName || s.agentId || ctx.agentName || '';
    const av = el('div', 'avatar avatar-agent');

    // 智能体头像：仅按 id 匹配
    const matchedAgent = s.agentId ? (ctx.agents || []).find((a) => a.id === s.agentId) : null;
    const avatarUrl = matchedAgent ? agentAvatarUrl(matchedAgent) : null;

    paintAvatar(av, { url: avatarUrl, name: agent, fallback: agent });
    av.title = agent;

    const body = el('div', 'session-body');
    body.appendChild(el('div', 'session-title', sessionTitle(s)));

    const metaBits = [];
    if (agent) metaBits.push(agent);
    if (s.messageCount != null) metaBits.push(`${s.messageCount} 条`);
    const folder = sessionFolder(s, ctx.homeFolder);
    if (folder) metaBits.push(folder);

    const meta = el('div', 'session-meta', metaBits.join(' · '));
    // 仅使用宿主已提供的 relation / subConversationCount 做非交互轻标记，不发请求、不重排。
    const branchLabel = s.relation === 'subchat'
      ? '子对话'
      : (typeof s.subConversationCount === 'number' && Number.isFinite(s.subConversationCount) && s.subConversationCount > 0
        ? `子对话 ${Math.floor(s.subConversationCount)}`
        : '');
    if (branchLabel) {
      const branchBadge = el('span', 'session-branch-badge', branchLabel);
      if (typeof meta.insertBefore === 'function') meta.insertBefore(branchBadge, meta.firstChild || null);
      else meta.appendChild(branchBadge);
    }
    // Code 会话在 meta 里多一枚轻量标识；Chat 行布局与文案保持原样。
    if (s.namespace === 'code') {
      const badge = el('span', 'session-ns-badge', 'Code');
      if (typeof meta.insertBefore === 'function') meta.insertBefore(badge, meta.firstChild || null);
      else meta.appendChild(badge);
    }
    body.appendChild(meta);

    const when = fmtAgo(sessionTime(s), now());

    /* 未读：只由外部传入的判定函数决定，视图不认识存储（规则在 session-read-state.js）。
     * 数字放在时间那一列的下方（.session-side）：标题是两行截断的块，
     * 往里面插件会把 -webkit-line-clamp 撑坏。 */
    const unread = Math.max(0, Number(unreadOf?.(s)) || 0);
    const side = el('div', 'session-side');
    side.appendChild(el('div', 'session-time', when));
    if (unread > 0) {
      rowEl.classList.add('is-unread');
      side.appendChild(el('span', 'session-unread', formatUnread(unread)));
    }

    rowEl.appendChild(av);
    rowEl.appendChild(body);
    rowEl.appendChild(side);

    /*
     * 长按 / 右键：把这一行交给上层开会话操作菜单（重命名、置顶、归档）。
     * 长按触发后要吞掉紧随的 click，否则松手会先弹出菜单又立刻把会话打开。
     */
    let suppressClick = false;
    if (typeof onRowAction === 'function') {
      let timer = null;
      const cancel = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      rowEl.addEventListener('pointerdown', () => {
        cancel();
        timer = setTimeout(() => {
          timer = null;
          suppressClick = true;
          onRowAction(s);
        }, 480);
      });
      rowEl.addEventListener('pointerup', cancel);
      rowEl.addEventListener('pointercancel', cancel);
      rowEl.addEventListener('pointerleave', cancel);
      rowEl.addEventListener('touchmove', cancel, { passive: true });
      rowEl.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        cancel();
        suppressClick = true;
        onRowAction(s);
      });
    }

    rowEl.addEventListener('click', () => {
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      onOpenSession?.(s);
    });
    return rowEl;
  }

  function render(list) {
    container.innerHTML = '';
    const rawList = Array.isArray(list) ? list : (list?.sessions || []);
    if (!rawList.length) {
      ghostsExpanded = false;
      container.appendChild(el('div', 'empty', '还没有会话。'));
      return;
    }

    // 严禁改动原数组：浅拷贝后按时间降序排序
    const sorted = [...rawList].sort((a, b) => sessionTime(b) - sessionTime(a));
    const ctx = getContext?.() || {};

    // 将非当前活跃且非置顶的「(无标题) · 0 条」空白会话折叠收纳，避免占据抽屉顶部
    const normal = [];
    const ghosts = [];
    for (const s of sorted) {
      if (isEmptyGhostSession(s, { isActive: isSessionActive(s, ctx) })) ghosts.push(s);
      else normal.push(s);
    }

    // 置顶的单独成组放最前面，剩下的才按日期分组（日期从剩下的里算，避免把置顶挤掉）
    // 置顶组内优先按 pinOrder 升序（1.6.30-beta），没有 pinOrder 的仍旧按时间降序。
    const pinned = normal.filter((s) => isPinned(s)).sort(comparePinnedOrder);
    const rest = normal.filter((s) => !isPinned(s));
    if (pinned.length) {
      container.appendChild(el('div', 'group-label', '置顶'));
      for (const s of pinned) container.appendChild(row(s));
    }

    const currentNow = now();
    const buckets = new Map();
    for (const s of rest) {
      const key = dayBucket(sessionTime(s), currentNow);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(s);
    }

    for (const [label, items] of buckets) {
      container.appendChild(el('div', 'group-label', label));
      for (const s of items) container.appendChild(row(s));
    }

    if (ghosts.length) {
      const section = el('div', 'session-ghost-section');
      const toggle = doc.createElement('button');
      toggle.type = 'button';
      toggle.className = ghostsExpanded ? 'session-ghost-toggle is-expanded' : 'session-ghost-toggle';
      toggle.setAttribute('aria-expanded', ghostsExpanded ? 'true' : 'false');

      const toggleLabel = el('span', 'session-ghost-toggle-label', `${ghosts.length} 个空白会话`);
      const toggleMeta = el('span', 'session-ghost-toggle-meta');
      const toggleState = el('span', 'session-ghost-toggle-state', ghostsExpanded ? '收起' : '展开');
      const chevron = el('span', 'session-ghost-chevron', '▾');
      toggleMeta.appendChild(toggleState);
      toggleMeta.appendChild(chevron);
      toggle.appendChild(toggleLabel);
      toggle.appendChild(toggleMeta);

      const ghostList = el('div', 'session-ghost-list');
      ghostList.hidden = !ghostsExpanded;
      for (const s of ghosts) ghostList.appendChild(row(s));

      toggle.addEventListener('click', () => {
        ghostsExpanded = !ghostsExpanded;
        ghostList.hidden = !ghostsExpanded;
        toggle.setAttribute('aria-expanded', ghostsExpanded ? 'true' : 'false');
        if (toggle.classList?.toggle) toggle.classList.toggle('is-expanded', ghostsExpanded);
        toggleState.textContent = ghostsExpanded ? '收起' : '展开';
      });

      section.appendChild(toggle);
      section.appendChild(ghostList);
      container.appendChild(section);
    } else {
      ghostsExpanded = false;
    }
  }

  return {
    render,
    row,
    showLoading,
    showError,
  };
}
