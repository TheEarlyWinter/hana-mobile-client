/* web/recent-sessions.js
 *
 * 首页最近活跃对话混排器（home + code）。
 *
 * 职责：
 *   - 复用抽屉已拉取的命名空间列表（如启动时的 home），不重复发同一条列表请求；
 *   - 在后台静默补取缺失的另一命名空间（如 code），不阻塞首屏，也绝不改抽屉的
 *     当前筛选状态或覆盖抽屉列表；
 *   - 合并去重后按最近活跃时间（sessionTime）降序截取前 N 条（默认 4 条），
 *     自动过滤「(无标题) · 0 条」空白幽灵会话，不按 Chat/Code 强行配额。
 *
 * 依赖注入：api / getIdentity / onChange / now；不读全局、不碰 DOM。
 */

import { normalizeSessionsForNamespace } from './session-list-controller.js';
import { sessionTime, sessionTitle, fmtAgo, isEmptyGhostSession } from './session-list-view.js';
import { sessionKeyOf } from './session-read-state.js';

const COMPLEMENT_NAMESPACE = {
  home: 'code',
  code: 'home',
};

function identitySnapshot(getIdentity) {
  if (typeof getIdentity !== 'function') return '';
  try {
    const id = getIdentity();
    return id == null ? '' : JSON.stringify(id);
  } catch {
    return '';
  }
}

function rowKey(session, namespace, index) {
  const stable = sessionKeyOf(session);
  if (stable) return stable;
  const fallback = session?.id;
  if (typeof fallback === 'string' && fallback.trim()) return `id:${fallback.trim()}`;
  return `row:${namespace}:${index}`;
}

/**
 * 合并两个命名空间的会话列表并按最近活跃时间降序取前 limit 条。
 *
 * @param {object[]} homeList
 * @param {object[]} codeList
 * @param {{ limit?: number, nowMs?: number }} [opts]
 * @returns {{ session: object, namespace: 'home'|'code', title: string, updatedAtMs: number, timeLabel: string }[]}
 */
export function mergeRecentSessions(homeList = [], codeList = [], { limit = 4, nowMs = Date.now() } = {}) {
  const seen = new Set();
  const merged = [];
  /** @type {Array<{ ns: 'home'|'code', list: object[] }>} */
  const sources = [
    { ns: 'home', list: Array.isArray(homeList) ? homeList : [] },
    { ns: 'code', list: Array.isArray(codeList) ? codeList : [] },
  ];

  for (const { ns, list } of sources) {
    for (let i = 0; i < list.length; i += 1) {
      const session = list[i];
      if (!session || typeof session !== 'object' || Array.isArray(session)) continue;
      if (isEmptyGhostSession(session)) continue;
      const key = rowKey(session, ns, i);
      if (seen.has(key)) continue;
      seen.add(key);

      const updatedAtMs = sessionTime(session);
      merged.push({
        session,
        namespace: ns,
        title: sessionTitle(session),
        updatedAtMs,
        timeLabel: fmtAgo(updatedAtMs, nowMs),
        order: merged.length,
      });
    }
  }

  merged.sort((a, b) => {
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    return a.order - b.order;
  });

  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : 4;
  return merged.slice(0, cap).map(({ order: _order, ...item }) => item);
}

/**
 * 创建首页最近对话混排控制器。
 *
 * @param {object} [options]
 * @param {(pathname: string) => Promise<any>} [options.api]
 * @param {() => any} [options.getIdentity]
 * @param {(items: ReturnType<typeof mergeRecentSessions>) => void} [options.onChange]
 * @param {() => number} [options.now]
 * @param {number} [options.limit=4]
 */
export function createRecentSessions({
  api,
  getIdentity = () => null,
  onChange = () => {},
  now = () => Date.now(),
  limit = 4,
} = {}) {
  if (typeof api !== 'function') {
    throw new TypeError('createRecentSessions requires { api }');
  }

  /** @type {{ home: object[], code: object[] }} */
  const buckets = { home: [], code: [] };
  /** 按命名空间记录写入版本，防止迟到的后台补拉覆盖随后已更新的新列表。 */
  const bucketVersions = { home: 0, code: 0 };
  let disposed = false;
  let generation = 0;
  let complementSeq = 0;

  function emit() {
    if (disposed) return;
    try {
      onChange(getRecent());
    } catch {
      // 上层展示出错不影响数据状态维护。
    }
  }

  function getRecent() {
    return mergeRecentSessions(buckets.home, buckets.code, {
      limit,
      nowMs: now(),
    });
  }

  /**
   * 写入某一命名空间的最新列表（通常由抽屉列表加载回调顺手喂入）。
   *
   * 返回一个可忽略的一次性回滚函数：它捕获本次写入前的旧桶、写入时的 generation 与
   * 本次写入版本。调用时只有「版本仍属于本次写入」才恢复旧桶并推进版本，因此更晚的
   * 权威写入、reset、dispose 之后的旧回滚都是空操作；同一个闭包也只会生效一次。
   * 不需要回滚的调用方直接忽略返回值（保持原有的 void 用法）。
   *
   * @param {'home'|'code'} namespace
   * @param {object[]} list
   * @returns {(() => void)|undefined} 一次性回滚闭包；不合法命名空间或已 dispose 时为 undefined
   */
  function setBucket(namespace, list) {
    if (disposed) return undefined;
    if (namespace !== 'home' && namespace !== 'code') return undefined;

    const gen = generation;
    const previous = buckets[namespace].slice();
    bucketVersions[namespace] += 1;
    const version = bucketVersions[namespace];
    buckets[namespace] = Array.isArray(list) ? list.slice() : [];
    emit();

    let used = false;
    return function rollbackBucket() {
      if (used) return;
      used = true;
      // 身份/生命周期已换，或期间又落了更权威的列表：旧回滚不能覆盖当前状态。
      if (disposed || gen !== generation) return;
      if (bucketVersions[namespace] !== version) return;
      bucketVersions[namespace] += 1;
      buckets[namespace] = previous;
      emit();
    };
  }

  /**
   * 异步补取抽屉当前未加载的另一个命名空间（例如当前是 home 就补取 code）。
   * 不返回阻塞启动的依赖：调用方可直接使用 `void syncComplement(ns)`。
   *
   * @param {'home'|'code'} activeNamespace
   * @returns {Promise<object[]|undefined>}
   */
  function syncComplement(activeNamespace) {
    if (disposed) return Promise.resolve(undefined);
    const target = COMPLEMENT_NAMESPACE[activeNamespace];
    if (!target) return Promise.resolve(undefined);

    const gen = generation;
    const seq = ++complementSeq;
    const expectedVersion = bucketVersions[target];
    const owner = identitySnapshot(getIdentity);

    let pending;
    try {
      pending = api(`/api/sessions?namespace=${target}`);
    } catch {
      return Promise.resolve(undefined);
    }

    return Promise.resolve(pending).then(
      (raw) => {
        if (disposed || gen !== generation || seq !== complementSeq) return undefined;
        if (identitySnapshot(getIdentity) !== owner) return undefined;
        if (bucketVersions[target] !== expectedVersion) return undefined;
        let list;
        try {
          list = normalizeSessionsForNamespace(raw, target);
        } catch {
          return undefined;
        }
        bucketVersions[target] += 1;
        buckets[target] = list;
        emit();
        return list;
      },
      () => undefined,
    );
  }

  function reset() {
    if (disposed) return;
    generation += 1;
    complementSeq += 1;
    bucketVersions.home += 1;
    bucketVersions.code += 1;
    buckets.home = [];
    buckets.code = [];
    emit();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    generation += 1;
    complementSeq += 1;
    bucketVersions.home += 1;
    bucketVersions.code += 1;
    buckets.home = [];
    buckets.code = [];
  }

  return {
    setBucket,
    syncComplement,
    getRecent,
    reset,
    dispose,
  };
}
