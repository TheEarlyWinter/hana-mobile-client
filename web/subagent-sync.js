/* web/subagent-sync.js
 *
 * 长对话（ dispatch 轮次已滑出最近 50 条历史窗）或后台派活期间漏掉 rebroadcastSession
 * 时的兜底同步器：从宿主的两个现成只读端点拉取当前会话的子代理快照并回灌：
 *   - GET /api/sessions/agent-activities?sessionId=...
 *   - GET /api/sessions/background-tasks?sessionId=...
 *
 * 纯依赖注入模块：不碰 DOM、不 import 其他 UI 模块，只依赖 protocol.js 的纯解析器。
 * - 任一端点不可用（如旧宿主或后台任务服务 503，或离线测试路由）时静默降级，不打断主流程；
 * - 切会话 / 重置时立刻 abort 在途请求并用代次拦截迟到结果，绝不串台到新会话。
 */

import {
  subagentEventFromAgentActivity,
  subagentEventFromBackgroundTask,
} from './protocol.js';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sameSessionTarget(a, b) {
  if (!a || !b) return false;
  const idA = text(a.sessionId);
  const idB = text(b.sessionId);
  if (!idA || !idB || idA !== idB) return false;
  const pathA = text(a.path);
  const pathB = text(b.path);
  return !pathA || !pathB || pathA === pathB;
}

/**
 * 建一个会话子代理活动兜底同步器。
 *
 * @param {object} [options]
 * @param {(pathname: string, init?: object) => Promise<any>} options.api JSON GET 客户端
 * @param {() => {sessionId?: string|null, path?: string|null}|null} [options.getSession] 取当前活动会话
 * @param {(ev: Record<string, any>) => boolean} [options.handleSubagentEvent] 子代理事件下游（view + bar）
 * @param {number} [options.coalesceMs=200] 同一会话短窗去重时长
 * @param {() => number} [options.now] 时间源（便于测试）
 */
export function createSubagentSync({
  api,
  getSession,
  handleSubagentEvent,
  coalesceMs = 200,
  now = () => Date.now(),
} = /** @type {any} */ ({})) {
  if (typeof api !== 'function') throw new TypeError('createSubagentSync requires { api }');

  let epoch = 0;
  /** @type {AbortController|null} */
  let activeController = null;
  let inFlight = null;
  let inFlightKey = '';
  let lastDoneAt = 0;
  let lastDoneKey = '';

  function cancel() {
    epoch += 1;
    inFlight = null;
    inFlightKey = '';
    lastDoneAt = 0;
    lastDoneKey = '';
    if (activeController) {
      try { activeController.abort(); } catch { /* 忽略取消异常 */ }
      activeController = null;
    }
  }

  /**
   * 为指定（或当前）会话补拉一次子代理活动与后台任务快照。
   *
   * @param {object} [options]
   * @param {{sessionId?: string|null, path?: string|null}|null} [options.session]
   * @param {boolean} [options.force=false]
   * @returns {Promise<{ok: boolean, skipped?: string, activitiesCount?: number, tasksCount?: number}>}
   */
  async function sync({ session = null, force = false } = {}) {
    const target = session || (typeof getSession === 'function' ? getSession() : null);
    const sessionId = text(target?.sessionId);
    if (!sessionId) return { ok: false, skipped: 'no-session-id' };

    const key = `${sessionId}::${text(target?.path)}`;
    if (!force && inFlight && inFlightKey === key) return inFlight;

    const currentTs = now();
    if (!force && lastDoneKey === key && currentTs - lastDoneAt < coalesceMs) {
      return { ok: true, skipped: 'coalesced', activitiesCount: 0, tasksCount: 0 };
    }

    if (activeController) {
      try { activeController.abort(); } catch { /* 取消前一次遗留请求 */ }
      activeController = null;
    }

    epoch += 1;
    const myEpoch = epoch;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    activeController = ctrl;

    const isStale = () => (
      myEpoch !== epoch
      || (typeof getSession === 'function' && !sameSessionTarget(getSession(), target))
    );

    const qs = `?sessionId=${encodeURIComponent(sessionId)}`;
    const reqInit = ctrl ? { signal: ctrl.signal } : {};

    const run = (async () => {
      try {
        const [activitiesRes, tasksRes] = await Promise.allSettled([
          api(`/api/sessions/agent-activities${qs}`, reqInit),
          api(`/api/sessions/background-tasks${qs}`, reqInit),
        ]);

        if (isStale()) return { ok: false, skipped: 'stale' };

        const activitiesOk = activitiesRes.status === 'fulfilled' && activitiesRes.value && typeof activitiesRes.value === 'object';
        const tasksOk = tasksRes.status === 'fulfilled' && tasksRes.value && typeof tasksRes.value === 'object';
        if (!activitiesOk && !tasksOk) {
          return { ok: false, activitiesCount: 0, tasksCount: 0 };
        }

        let activitiesCount = 0;
        let tasksCount = 0;
        const terminalIds = new Set();

        if (activitiesOk && Array.isArray(activitiesRes.value.activities)) {
          for (const rawEntry of activitiesRes.value.activities) {
            const ev = subagentEventFromAgentActivity(rawEntry);
            if (!ev) continue;
            activitiesCount += 1;
            if (ev.createIfMissing === false) terminalIds.add(ev.taskId);
            if (typeof handleSubagentEvent === 'function') handleSubagentEvent(ev);
          }
        }

        if (tasksOk && Array.isArray(tasksRes.value.tasks)) {
          for (const rawTask of tasksRes.value.tasks) {
            const parsed = subagentEventFromBackgroundTask(rawTask);
            if (!parsed || parsed.kind !== 'upsert') continue;
            const ev = parsed.event;
            // 同轮快照里 agent-activities 已判定终态时，不拿可能滞后一拍的后台任务 running 覆盖
            if (ev.createIfMissing && terminalIds.has(ev.taskId)) continue;
            tasksCount += 1;
            if (typeof handleSubagentEvent === 'function') handleSubagentEvent(ev);
          }
        }

        lastDoneKey = key;
        lastDoneAt = now();
        return { ok: true, activitiesCount, tasksCount };
      } finally {
        if (activeController === ctrl) activeController = null;
        if (inFlight === run) {
          inFlight = null;
          inFlightKey = '';
        }
      }
    })();

    inFlight = run;
    inFlightKey = key;
    return run;
  }

  return { sync, cancel };
}
