/**
 * 后台活动与定时规则只读客户端与纯格式化器。
 *
 * 零 DOM 依赖、零全局状态：负责请求归一化、参数校验、状态与 Cron 表达式中文格式化。
 */

const ACTIVITY_ID_RE = /^[a-zA-Z0-9._-]+$/;
const WEEKDAY_CN = ['日', '一', '二', '三', '四', '五', '六'];

/**
 * @typedef {object} ActivityEntry
 * @property {string} id
 * @property {string} type
 * @property {string | null} label
 * @property {string} agentId
 * @property {string} agentName
 * @property {number} startedAt
 * @property {number | null} finishedAt
 * @property {string} status
 * @property {string} summary
 * @property {string | null} sessionFile
 * @property {string | null} error
 * @property {object | null} [digest]
 * @property {number} [digestScan]
 * @property {string} [targetFilePath]
 */

/**
 * @typedef {object} CronTrigger
 * @property {string} [kind]
 * @property {string | number} [schedule]
 * @property {number} [intervalMs]
 * @property {string} [expression]
 */

/**
 * @typedef {object} CronJob
 * @property {string} id
 * @property {string} type
 * @property {string | number} schedule
 * @property {CronTrigger} [trigger]
 * @property {string} prompt
 * @property {string} mode
 * @property {string} label
 * @property {string | { id?: string, provider?: string }} [model]
 * @property {boolean} enabled
 * @property {number} consecutiveErrors
 * @property {string} [createdAt]
 * @property {string | null} lastRunAt
 * @property {string | null} nextRunAt
 * @property {string} [actorAgentId]
 */

/**
 * @typedef {object} ActivityTranscriptMessage
 * @property {string} role
 * @property {string} content
 */

/**
 * @typedef {object} ActivitySessionDetail
 * @property {ActivityEntry | null} activity
 * @property {string} sessionPath
 * @property {string | null} sessionId
 * @property {ActivityTranscriptMessage[]} messages
 */

/**
 * @typedef {object} PromotedActivitySession
 * @property {boolean} ok
 * @property {string} path
 * @property {string} sessionPath
 * @property {string | null} sessionId
 * @property {string} agentId
 */

/** @param {number} n */
function pad2(n) {
  return String(n).padStart(2, '0');
}

/** @param {string | number | null | undefined} value */
function parseEpochMs(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && /^\d+(?:\.\d+)?$/.test(value.trim())) return num;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 把时间戳格式化为 `YYYY-MM-DD HH:mm`。
 * @param {string | number | null | undefined} value
 * @returns {string}
 */
export function formatActivityTime(value) {
  const ms = parseEpochMs(value);
  if (ms === null) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 格式化执行耗时，例如 `<1秒`、`18秒`、`2分15秒`、`1小时10分`。
 * `finishedAt` 为空或早于 `startedAt` 时返回空串（`=== startedAt` 返回 `0秒`）。
 *
 * @param {string | number | null | undefined} startedAt
 * @param {string | number | null | undefined} finishedAt
 * @returns {string}
 */
export function formatDuration(startedAt, finishedAt) {
  const start = parseEpochMs(startedAt);
  const end = parseEpochMs(finishedAt);
  if (start === null || end === null || end < start) return '';
  const ms = end - start;
  if (ms === 0) return '0秒';
  if (ms < 1000) return '<1秒';

  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}秒`;

  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return remSeconds > 0 ? `${totalMinutes}分${remSeconds}秒` : `${totalMinutes}分`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return remMinutes > 0 ? `${hours}小时${remMinutes}分` : `${hours}小时`;
}

/**
 * 活动状态元信息（中文文案与视觉色调）。
 * @param {string | null | undefined} status
 * @returns {{ status: string, label: string, tone: 'running' | 'done' | 'error' | 'neutral' }}
 */
export function activityStatusMeta(status) {
  const key = typeof status === 'string' ? status.trim().toLowerCase() : '';
  switch (key) {
    case 'running':
      return { status: 'running', label: '运行中', tone: 'running' };
    case 'done':
      return { status: 'done', label: '已完成', tone: 'done' };
    case 'error':
      return { status: 'error', label: '异常', tone: 'error' };
    default:
      return { status: key || 'unknown', label: key || '未知', tone: 'neutral' };
  }
}

/**
 * 活动类型中文标签。
 * @param {string | null | undefined} type
 * @returns {string}
 */
export function activityTypeLabel(type) {
  const key = typeof type === 'string' ? type.trim().toLowerCase() : '';
  switch (key) {
    case 'cron':
      return '定时任务';
    case 'heartbeat':
      return '心跳巡检';
    case 'feed-patrol':
      return '日报巡检';
    case 'markdown':
      return '文档巡检';
    default:
      return typeof type === 'string' && type.trim() ? type.trim() : '后台任务';
  }
}

/**
 * 格式化 `at` / `every` / `cron` 定时规则为中文描述。
 * @param {CronJob | null | undefined} job
 * @returns {string}
 */
export function formatCronSchedule(job) {
  if (!job || typeof job !== 'object') return '未设定';
  const kind = String(job.trigger?.kind || job.type || '').trim().toLowerCase();

  if (kind === 'at') {
    const raw = job.trigger?.schedule ?? job.schedule;
    const formatted = formatActivityTime(raw);
    if (formatted) return `单次 · ${formatted}`;
    const text = raw != null ? String(raw).trim() : '';
    return text ? `单次 · ${text}` : '单次执行';
  }

  if (kind === 'every') {
    const ms = Number(job.trigger?.intervalMs ?? job.schedule);
    if (!Number.isFinite(ms) || ms <= 0) return '周期执行';
    if (ms < 1000) return `每 ${Math.round(ms)} 毫秒`;
    if (ms < 60_000) return `每 ${Math.round(ms / 1000)} 秒`;
    if (ms < 3_600_000) {
      const mins = Math.floor(ms / 60_000);
      const secs = Math.round((ms % 60_000) / 1000);
      return secs > 0 ? `每 ${mins} 分 ${secs} 秒` : `每 ${mins} 分钟`;
    }
    if (ms < 86_400_000) {
      const hours = Math.floor(ms / 3_600_000);
      const mins = Math.round((ms % 3_600_000) / 60_000);
      return mins > 0 ? `每 ${hours} 小时 ${mins} 分钟` : `每 ${hours} 小时`;
    }
    const days = Math.floor(ms / 86_400_000);
    const hours = Math.round((ms % 86_400_000) / 3_600_000);
    return hours > 0 ? `每 ${days} 天 ${hours} 小时` : `每 ${days} 天`;
  }

  const expr = String(job.trigger?.expression ?? job.schedule ?? '').trim();
  if (!expr) return '定时规则';

  const parts = expr.split(/\s+/);
  if (parts.length !== 5) return `Cron · ${expr}`;
  const [min, hour, dom, mon, dow] = parts;

  if (min === '*' && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return '每分钟';
  }
  const everyMinMatch = /^\*\/(\d+)$/.exec(min);
  if (everyMinMatch && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `每 ${Number(everyMinMatch[1])} 分钟`;
  }
  if (/^\d+$/.test(min) && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `每小时第 ${Number(min)} 分`;
  }
  const everyHourMatch = /^\*\/(\d+)$/.exec(hour);
  if (/^\d+$/.test(min) && everyHourMatch && dom === '*' && mon === '*' && dow === '*') {
    return `每 ${Number(everyHourMatch[1])} 小时第 ${Number(min)} 分`;
  }

  if (/^\d+$/.test(min) && /^\d+$/.test(hour)) {
    const m = Number(min);
    const h = Number(hour);
    if (m >= 0 && m <= 59 && h >= 0 && h <= 23) {
      const hhmm = `${pad2(h)}:${pad2(m)}`;
      if (dom === '*' && mon === '*' && dow === '*') return `每天 ${hhmm}`;
      if (dom === '*' && mon === '*' && dow === '1-5') return `工作日 ${hhmm}`;
      if (dom === '*' && mon === '*' && (dow === '0,6' || dow === '6,0')) return `周末 ${hhmm}`;
      if (dom === '*' && mon === '*' && /^[0-7]$/.test(dow)) {
        return `每周${WEEKDAY_CN[Number(dow) % 7]} ${hhmm}`;
      }
      if (/^\d+$/.test(dom) && mon === '*' && dow === '*') {
        return `每月 ${Number(dom)} 日 ${hhmm}`;
      }
    }
  }

  return `Cron · ${expr}`;
}

/**
 * 统计入口角标摘要：运行中数量与异常数量。
 * @param {ActivityEntry[] | { activities?: ActivityEntry[] } | null | undefined} input
 * @returns {{ runningCount: number, errorCount: number, totalCount: number, text: string, tone: 'running' | 'error' | 'neutral', hidden: boolean }}
 */
export function summarizeActivitiesBadge(input) {
  const list = Array.isArray(input)
    ? input
    : Array.isArray(input?.activities)
      ? input.activities
      : [];
  let runningCount = 0;
  let errorCount = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
    if (status === 'running') runningCount += 1;
    else if (status === 'error') errorCount += 1;
  }
  let text = '';
  if (runningCount > 0 && errorCount > 0) {
    text = `运行中 ${runningCount} · 异常 ${errorCount}`;
  } else if (runningCount > 0) {
    text = `运行中 ${runningCount}`;
  } else if (errorCount > 0) {
    text = `异常 ${errorCount}`;
  }
  const tone = runningCount > 0 ? 'running' : errorCount > 0 ? 'error' : 'neutral';
  return {
    runningCount,
    errorCount,
    totalCount: list.length,
    text,
    tone,
    hidden: runningCount === 0 && errorCount === 0,
  };
}

/** @param {string} id */
function assertActivityId(id) {
  const trimmed = typeof id === 'string' ? id.trim() : '';
  if (!trimmed || trimmed === '.' || trimmed === '..' || !ACTIVITY_ID_RE.test(trimmed)) {
    throw new Error('活动 ID 不合法');
  }
  return trimmed;
}

/** @param {any} raw @returns {ActivityEntry | null} */
function normalizeActivity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  return {
    id,
    type: typeof raw.type === 'string' ? raw.type : '',
    label: typeof raw.label === 'string' && raw.label ? raw.label : null,
    agentId: typeof raw.agentId === 'string' ? raw.agentId : '',
    agentName: typeof raw.agentName === 'string' ? raw.agentName : '',
    startedAt: typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) ? raw.startedAt : 0,
    finishedAt: typeof raw.finishedAt === 'number' && Number.isFinite(raw.finishedAt) ? raw.finishedAt : null,
    status: typeof raw.status === 'string' ? raw.status : 'unknown',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    sessionFile: typeof raw.sessionFile === 'string' && raw.sessionFile ? raw.sessionFile : null,
    error: typeof raw.error === 'string' && raw.error ? raw.error : null,
    ...(raw.digest !== undefined ? { digest: raw.digest } : {}),
    ...(typeof raw.digestScan === 'number' ? { digestScan: raw.digestScan } : {}),
    ...(typeof raw.targetFilePath === 'string' ? { targetFilePath: raw.targetFilePath } : {}),
  };
}

/** @param {any} raw @returns {CronJob | null} */
function normalizeCronJob(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  return {
    id,
    type: typeof raw.type === 'string' ? raw.type : '',
    schedule: raw.schedule ?? '',
    ...(raw.trigger && typeof raw.trigger === 'object' ? { trigger: raw.trigger } : {}),
    prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
    mode: typeof raw.mode === 'string' ? raw.mode : 'isolated',
    label: typeof raw.label === 'string' ? raw.label : '',
    ...(raw.model !== undefined ? { model: raw.model } : {}),
    enabled: raw.enabled !== false,
    consecutiveErrors: Number.isFinite(Number(raw.consecutiveErrors)) ? Number(raw.consecutiveErrors) : 0,
    ...(typeof raw.createdAt === 'string' ? { createdAt: raw.createdAt } : {}),
    lastRunAt: typeof raw.lastRunAt === 'string' && raw.lastRunAt ? raw.lastRunAt : null,
    nextRunAt: typeof raw.nextRunAt === 'string' && raw.nextRunAt ? raw.nextRunAt : null,
    ...(typeof raw.actorAgentId === 'string' ? { actorAgentId: raw.actorAgentId } : {}),
  };
}

/**
 * 构造后台活动与 Cron 只读客户端。
 * @param {{ api: (path: string, init?: object) => Promise<any> }} deps
 */
export function createActivityClient({ api }) {
  if (typeof api !== 'function') {
    throw new TypeError('createActivityClient 需要 api 函数');
  }

  /** @returns {Promise<{ activities: ActivityEntry[] }>} */
  async function listActivities() {
    const res = await api('/api/desk/activities');
    if (res && typeof res === 'object' && typeof res.error === 'string' && res.error) {
      throw new Error(res.error);
    }
    const rawList = Array.isArray(res?.activities)
      ? res.activities
      : Array.isArray(res)
        ? res
        : null;
    if (!rawList) throw new Error('活动列表接口返回异常');
    const activities = rawList.map(normalizeActivity).filter(Boolean);
    return { activities };
  }

  /** @returns {Promise<{ jobs: CronJob[] }>} */
  async function listCronJobs() {
    const res = await api('/api/desk/cron');
    if (res && typeof res === 'object' && typeof res.error === 'string' && res.error) {
      throw new Error(res.error);
    }
    const rawList = Array.isArray(res?.jobs)
      ? res.jobs
      : Array.isArray(res)
        ? res
        : null;
    if (!rawList) throw new Error('定时规则接口返回异常');
    const jobs = rawList.map(normalizeCronJob).filter(Boolean);
    return { jobs };
  }

  /**
   * @param {string} id
   * @returns {Promise<ActivitySessionDetail>}
   */
  async function getActivitySession(id) {
    const safeId = assertActivityId(id);
    const res = await api(`/api/desk/activities/${encodeURIComponent(safeId)}/session`);
    if (!res || typeof res !== 'object' || Array.isArray(res)) {
      throw new Error('活动详情接口返回异常');
    }
    if (typeof res.error === 'string' && res.error) {
      throw new Error(res.error);
    }
    const rawMessages = Array.isArray(res.messages) ? res.messages : [];
    const messages = rawMessages
      .filter((m) => m && typeof m === 'object')
      .map((m) => ({
        role: typeof m.role === 'string' ? m.role : 'assistant',
        content: typeof m.content === 'string' ? m.content : String(m.content ?? ''),
      }));
    return {
      activity: normalizeActivity(res.activity),
      sessionPath: typeof res.sessionPath === 'string' ? res.sessionPath : '',
      sessionId: typeof res.sessionId === 'string' && res.sessionId ? res.sessionId : null,
      messages,
    };
  }

  /**
   * @param {string} id
   * @returns {Promise<PromotedActivitySession>}
   */
  async function promoteActivity(id) {
    const safeId = assertActivityId(id);
    const res = await api(`/api/desk/activities/${encodeURIComponent(safeId)}/promote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (!res || typeof res !== 'object' || Array.isArray(res)) {
      throw new Error('提拔为对话接口返回异常');
    }
    if (typeof res.error === 'string' && res.error) {
      throw new Error(res.error);
    }
    if (res.ok !== true || typeof res.sessionPath !== 'string' || !res.sessionPath) {
      throw new Error('提拔为对话失败');
    }
    return {
      ok: true,
      path: res.sessionPath,
      sessionPath: res.sessionPath,
      sessionId: typeof res.sessionId === 'string' && res.sessionId ? res.sessionId : null,
      agentId: typeof res.agentId === 'string' ? res.agentId : '',
    };
  }

  return {
    listActivities,
    listCronJobs,
    getActivitySession,
    promoteActivity,
  };
}
