/* web/session-read-state.js — 会话未读状态（B5）
 *
 * 一个会话算「未读」，条件是它的消息数比上次看到的多。
 *
 * 为什么用条数而不是时间戳：
 *   1. 条数单调递增，不会因为本机与服务端时钟偏差把旧会话判成新的；
 *   2. 不需要相信 `modified` / `updatedAt` 哪个字段更权威（宿主不同版本给的不一样）；
 *   3. 「多了几条」本身就是能显示给用户的数字，不用再推。
 *
 * 为什么存 localStorage：未读是本机偏好，换设备不该同步。隐私模式下存储不可用时
 * 退化成内存 Map，本次会话内行为一致，刷新后重新从「都算已读」开始——宁可少标，
 * 也不要因为读不到存储就把整屏点成红的。
 *
 * 首次见到某会话一律按已读处理并记下当前条数：否则第一次装新版、或新会话刚出现时，
 * 列表会整片标红，那是在惩罚用户而不是提醒用户。
 */

const STORAGE_KEY = 'hana-mobile:session-read';

/** 最多记多少个会话。超出后按最近写入时间淘汰最旧的，防止 localStorage 无限长。 */
const MAX_ENTRIES = 300;

/** 存储不可用时的兜底：只活在这个闭包里。 */
function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

/** 取一个能用的 storage；隐私模式里连访问 `localStorage` 都可能抛。 */
function pickStorage() {
  try {
    if (typeof localStorage !== 'undefined') {
      const probe = '__hana_probe__';
      localStorage.setItem(probe, '1');
      localStorage.removeItem(probe);
      return localStorage;
    }
  } catch { /* 落到内存 */ }
  return memoryStorage();
}

/**
 * @typedef {{ path?: string, sessionId?: string, messageCount?: number }} SessionLike
 */

/** 会话的稳定标识：优先路径（跨会话唯一且不变），退到 sessionId。 */
export function sessionKeyOf(session) {
  if (!session || typeof session !== 'object') return null;
  const path = typeof session.path === 'string' ? session.path.trim() : '';
  if (path) return path;
  const id = typeof session.sessionId === 'string' ? session.sessionId.trim() : '';
  return id || null;
}

/**
 * 建一个已读状态记录器。
 *
 * @param {object} [options]
 * @param {{ getItem: Function, setItem: Function, removeItem: Function }} [options.storage] 注入存储（测试用）
 * @param {() => number} [options.now] 时间源（淘汰旧条目时用）
 */
export function createSessionReadState({ storage = pickStorage(), now = () => Date.now() } = {}) {
  /** @type {Map<string, { count: number, at: number }>} */
  const entries = new Map();

  // 读盘：坏数据一律当空，不让一条脏记录废掉整个功能
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof key !== 'string' || !key) continue;
          const count = Number(/** @type {any} */ (value)?.count);
          const at = Number(/** @type {any} */ (value)?.at);
          if (Number.isFinite(count) && count >= 0) {
            entries.set(key, { count, at: Number.isFinite(at) ? at : 0 });
          }
        }
      }
    }
  } catch { /* 坏数据当空 */ }

  let writeTimer = null;

  /** 写盘做合并写：列表一次渲染能碰到几十个会话，逐条 setItem 太浪费。 */
  function schedulePersist() {
    if (writeTimer !== null) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      persistNow();
    }, 120);
  }

  function persistNow() {
    // 超上限时按时间淘汰最旧的
    if (entries.size > MAX_ENTRIES) {
      const sorted = [...entries.entries()].sort((a, b) => a[1].at - b[1].at);
      const drop = entries.size - MAX_ENTRIES;
      for (let i = 0; i < drop; i += 1) entries.delete(sorted[i][0]);
    }
    // 空的时候直接删键，而不是写一个 '{}'：语义上「没有任何记录」比「记录是空对象」清楚。
    if (entries.size === 0) {
      try { storage.removeItem(STORAGE_KEY); } catch { /* 无所谓 */ }
      return;
    }
    const out = {};
    for (const [key, value] of entries) out[key] = { count: value.count, at: value.at };
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(out));
    } catch { /* 配额满了也不能崩：本次会话内仍然按内存里的值工作 */ }
  }

  function remember(key, count) {
    const prev = entries.get(key);
    if (prev && prev.count === count) return;
    entries.set(key, { count, at: now() });
    schedulePersist();
  }

  /**
   * 把这个会话标成看到最新。没变化时不写盘。
   *
   * 定义成闭包而不是对象方法：markAllRead 要用它，而对象方法经解构调用会丢 this。
   *
   * @param {SessionLike} session
   * @returns {boolean} 是否真的更新了记录
   */
  function markRead(session) {
    const key = sessionKeyOf(session);
    const total = Number(session?.messageCount);
    if (!key || !Number.isFinite(total) || total <= 0) return false;
    const seen = entries.get(key);
    if (seen && seen.count >= total) return false;
    remember(key, total);
    return true;
  }

  return {
    /**
     * 这个会话还有几条没看。
     *
     * 返回 0 有两种情况：确实看过了，或者第一次见到（此时顺手记下当前条数，
     * 下次就能真正比较了）。两种对调用方都是「不标记」。
     *
     * @param {SessionLike} session
     * @returns {number}
     */
    unreadOf(session) {
      const key = sessionKeyOf(session);
      const total = Number(session?.messageCount);
      if (!key || !Number.isFinite(total) || total <= 0) return 0;
      const seen = entries.get(key);
      if (!seen) {
        remember(key, total);
        return 0;
      }
      return Math.max(0, total - seen.count);
    },

    markRead,

    /** 全部标为已读（退出登录、或用户主动点时用）。 */
    markAllRead(sessions) {
      let changed = false;
      for (const s of Array.isArray(sessions) ? sessions : []) {
        if (markRead(s)) changed = true;
      }
      return changed;
    },

    /** 当前记录数（测试与诊断用）。 */
    size: () => entries.size,

    /** 立即落盘（页面要卸载时调；平时走 120ms 合并写）。 */
    flush() {
      if (writeTimer !== null) {
        clearTimeout(writeTimer);
        writeTimer = null;
      }
      persistNow();
    },

    /** 清空记录（退出登录时不该把上一个人的已读带给下一个人）。 */
    clear() {
      entries.clear();
      try { storage.removeItem(STORAGE_KEY); } catch { /* 无所谓 */ }
    },
  };
}

/** 未读数的展示文案：超过 99 就不再显示精确值。 */
export function formatUnread(count) {
  const n = Number(count);
  if (!Number.isFinite(n) || n <= 0) return '';
  return n > 99 ? '99+' : String(n);
}
