/* web/governance-panel.js
 *
 * 设置抽屉内的「权限策略与审批」与「媒体生成任务」治理面板模块。
 *
 * 管什么：
 * 1. 向宿主提供的容器（如 settingsView 的 bodyEl）渲染两个默认折叠的手风琴分区：
 *    - 「权限策略与审批」（.governance-section-security）：
 *      默认新会话权限 4 格分段控制、审批规则（增删改）、已授权限账本（查看/撤销）、审批审计日志（只读）；
 *    - 「媒体生成任务」（.governance-section-media）：
 *      任务筛选（全部/图片/视频/音频/收藏）、状态与错误信息展示、失败/中止任务重试。
 * 2. 懒加载与部分失败隔离：手风琴首次展开时才发请求；治理 4 个接口通过 Promise.allSettled 并发拉取，
 *    单个接口 503/403/网络失败不影响其余区块正常展示。
 * 3. 状态保持与竞态隔离：
 *    - 折叠态、当前子标签、媒体筛选、未保存规则草稿在 renderInto(containerEl) 重渲间保持；
 *    - close() 收起手风琴并在隐藏前清理焦点；
 *    - reset() 推进 generation 代次使在途请求失效，清空缓存与草稿并收起手风琴；
 *    - dispose() 释放引用与 DOM 节点。
 */

import { blurFocusWithin } from './dom-focus.js';

/** @typedef {'auto' | 'operate' | 'ask' | 'read_only'} SessionPermissionMode */
/** @typedef {'auto_allow' | 'ask_first'} ApprovalRuleEffect */
/** @typedef {'rules' | 'permissions' | 'audit'} GovernanceTab */
/** @typedef {'' | 'images' | 'videos' | 'audios' | 'favorited'} MediaTaskFilter */
/** @typedef {'idle' | 'loading' | 'ready' | 'error'} LoadStatus */

/**
 * @typedef {object} ApprovalRule
 * @property {string} ruleId
 * @property {string} text
 * @property {ApprovalRuleEffect} effect
 * @property {string | number} [createdAt]
 */

/**
 * @typedef {object} PermissionRecord
 * @property {string} recordId
 * @property {unknown} subject
 * @property {string} capability
 * @property {string} [decision]
 * @property {string} [tier]
 * @property {string | number} [decidedAt]
 */

/**
 * @typedef {object} ApprovalAuditItem
 * @property {string} auditId
 * @property {string | number} [decidedAt]
 * @property {string} [decidedBy]
 * @property {string} [reason]
 * @property {string} [risk]
 * @property {string} [action]
 * @property {string} [kind]
 * @property {string} [requestSummary]
 * @property {string} [reasonCode]
 * @property {string} [requestId]
 * @property {string} [sessionId]
 */

/**
 * @typedef {object} MediaTaskItem
 * @property {string} taskId
 * @property {string} status
 * @property {string} type
 * @property {string} [prompt]
 * @property {string} [error]
 * @property {string} [failReason]
 * @property {string} [failCode]
 * @property {string | number} [createdAt]
 * @property {string} [adapterId]
 * @property {string} [providerId]
 * @property {string} [protocolId]
 * @property {string} [modelId]
 * @property {string} [deliveryMode]
 * @property {boolean} [favorited]
 * @property {number} [retryCount]
 * @property {string} [filename]
 * @property {string[]} [files]
 * @property {Array<{ fileId?: string, name?: string, mime?: string, size?: number }>} [sessionFiles]
 * @property {string} [thumbnailUrl]
 * @property {string} [previewUrl]
 * @property {string} [imageUrl]
 * @property {string} [url]
 */

/**
 * @typedef {object} ConfirmActionOptions
 * @property {string} title
 * @property {string} message
 * @property {unknown} [details]
 */

/**
 * @typedef {object} GovernancePanelOptions
 * @property {(pathname: string, init?: { method?: string, body?: string, headers?: Record<string, string>, signal?: AbortSignal | null }) => Promise<any>} api
 * @property {Document} [document]
 * @property {(message: string) => void} [flash]
 * @property {((opts: ConfirmActionOptions) => Promise<boolean>) | null} [confirmAction]
 */

/**
 * @typedef {object} GovernancePanelInstance
 * @property {(containerEl: HTMLElement) => void} renderInto
 * @property {() => void} reset
 * @property {() => void} close
 * @property {() => void} dispose
 * @property {() => Promise<void>} reloadGovernance
 * @property {() => Promise<void>} reloadMediaTasks
 */

const CHEVRON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>';
const CHEVRON_DOWN_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';

/** @type {readonly { mode: SessionPermissionMode, label: string }[]} */
export const PERMISSION_MODE_OPTIONS = Object.freeze([
  { mode: 'auto', label: '自动' },
  { mode: 'operate', label: '操作' },
  { mode: 'ask', label: '询问' },
  { mode: 'read_only', label: '只读' },
]);

/** @type {readonly { effect: ApprovalRuleEffect, label: string }[]} */
export const RULE_EFFECT_OPTIONS = Object.freeze([
  { effect: 'auto_allow', label: '自动放行' },
  { effect: 'ask_first', label: '先询问' },
]);

/** @type {readonly { tab: GovernanceTab, label: string }[]} */
export const GOVERNANCE_TABS = Object.freeze([
  { tab: 'rules', label: '审批规则' },
  { tab: 'permissions', label: '已授权限' },
  { tab: 'audit', label: '审批审计' },
]);

/** @type {readonly { filter: MediaTaskFilter, label: string }[]} */
export const MEDIA_FILTER_OPTIONS = Object.freeze([
  { filter: '', label: '全部' },
  { filter: 'images', label: '图片' },
  { filter: 'videos', label: '视频' },
  { filter: 'audios', label: '音频' },
  { filter: 'favorited', label: '收藏' },
]);

const VALID_PERMISSION_MODES = new Set(PERMISSION_MODE_OPTIONS.map((o) => o.mode));

/**
 * 归一化新会话默认权限模式；未知值返回 null。
 *
 * @param {unknown} mode
 * @returns {SessionPermissionMode | null}
 */
export function normalizePermissionMode(mode) {
  if (typeof mode !== 'string') return null;
  return VALID_PERMISSION_MODES.has(/** @type {SessionPermissionMode} */ (mode))
    ? /** @type {SessionPermissionMode} */ (mode)
    : null;
}

/**
 * 格式化新会话默认权限标签。
 *
 * @param {unknown} mode
 * @returns {string}
 */
export function formatPermissionMode(mode) {
  const found = PERMISSION_MODE_OPTIONS.find((o) => o.mode === mode);
  return found ? found.label : (typeof mode === 'string' && mode ? mode : '未知');
}

/**
 * 格式化审批规则效果标签。
 *
 * @param {unknown} effect
 * @returns {string}
 */
export function formatRuleEffect(effect) {
  if (effect === 'auto_allow') return '自动放行';
  if (effect === 'ask_first') return '先询问';
  return typeof effect === 'string' && effect ? effect : '未知';
}

/**
 * 格式化已授权限的主体标识（支持字符串与对象形态）。
 *
 * @param {unknown} subject
 * @returns {string}
 */
export function formatSubject(subject) {
  if (typeof subject === 'string') {
    const trimmed = subject.trim();
    return trimmed || '未知主体';
  }
  if (subject && typeof subject === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (subject);
    const kind = typeof obj.kind === 'string'
      ? obj.kind
      : (typeof obj.type === 'string' ? obj.type : '');
    const id = typeof obj.id === 'string'
      ? obj.id
      : (typeof obj.name === 'string'
        ? obj.name
        : (typeof obj.value === 'string' ? obj.value : ''));
    if (kind && id) return `${kind}:${id}`;
    if (id) return id;
    if (kind) return kind;
    try {
      return JSON.stringify(subject);
    } catch {
      return '未知主体';
    }
  }
  return '未知主体';
}

/**
 * 格式化时间字段为紧凑的本地时间字符串（YYYY-MM-DD HH:mm）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatTimestamp(value) {
  if (value === null || value === undefined || value === '') return '';
  const date = new Date(/** @type {string | number} */ (value));
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

/**
 * 格式化权限决定与层级标签。
 *
 * @param {unknown} decision
 * @returns {string}
 */
export function formatDecision(decision) {
  if (decision === 'allow' || decision === 'allowed' || decision === 'granted') return '已允许';
  if (decision === 'deny' || decision === 'denied') return '已拒绝';
  return typeof decision === 'string' && decision ? decision : '已记录';
}

/**
 * 格式化权限持久层级。
 *
 * @param {unknown} tier
 * @returns {string}
 */
export function formatTier(tier) {
  if (tier === 'once') return '单次';
  if (tier === 'session') return '当前会话';
  if (tier === 'permanent' || tier === 'always' || tier === 'persistent') return '长期有效';
  return typeof tier === 'string' && tier ? tier : '';
}

/**
 * 格式化审计风险级别。
 *
 * @param {unknown} risk
 * @returns {{ label: string, tone: 'high' | 'medium' | 'low' | 'neutral' }}
 */
export function formatAuditRisk(risk) {
  const norm = typeof risk === 'string' ? risk.trim().toLowerCase() : '';
  if (norm === 'high' || norm === 'critical') return { label: '高风险', tone: 'high' };
  if (norm === 'medium' || norm === 'moderate') return { label: '中风险', tone: 'medium' };
  if (norm === 'low') return { label: '低风险', tone: 'low' };
  return { label: norm || '一般', tone: 'neutral' };
}

/**
 * 格式化媒体类型标签。
 *
 * @param {unknown} type
 * @returns {string}
 */
export function formatMediaType(type) {
  const norm = typeof type === 'string' ? type.trim().toLowerCase() : '';
  if (!norm) return '媒体';
  if (norm === 'image' || norm === 'images' || norm === 'text2image' || norm === 'image2image') return '图片';
  if (norm === 'video' || norm === 'videos' || norm.includes('video')) return '视频';
  if (norm === 'audio' || norm === 'audios' || norm === 'speech' || norm.includes('speech') || norm.includes('audio')) return '音频';
  return norm;
}

const SAFE_RASTER_EXT_RE = /\.(png|jpe?g|webp|gif|avif)$/i;
const SAFE_DATA_IMG_RE = /^data:image\/(?:png|jpe?g|webp|gif|avif);base64,[a-z0-9+/=]+$/i;

function isSafeGeneratedBasename(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return !/%2f|%5c/i.test(trimmed);
}

/**
 * 解析媒体任务的可安全加载图片预览地址；无可安全展示的栅格图时返回 null（不强造破图）。
 *
 * @param {MediaTaskItem | null | undefined} task
 * @returns {string | null}
 */
export function resolveMediaPreviewUrl(task) {
  if (!task || typeof task !== 'object') return null;
  for (const field of [task.thumbnailUrl, task.previewUrl, task.imageUrl, task.url]) {
    if (typeof field !== 'string') continue;
    const raw = field.trim();
    if (!raw) continue;
    if (SAFE_DATA_IMG_RE.test(raw)) return raw;
    if (raw.startsWith('/api/media/generated/') && !raw.includes('..')) return raw;
    if (/^https?:\/\//i.test(raw) && (SAFE_RASTER_EXT_RE.test(raw.split('?')[0]) || field !== task.url)) return raw;
  }
  const done = formatMediaStatus(task.status).tone === 'ok';
  if (!done) return null;
  const candidates = [];
  if (Array.isArray(task.files)) candidates.push(...task.files);
  if (typeof task.filename === 'string' && task.filename) candidates.push(task.filename);
  for (const name of candidates) {
    if (!isSafeGeneratedBasename(name)) continue;
    const clean = name.trim();
    if (SAFE_RASTER_EXT_RE.test(clean)) {
      return `/api/media/generated/${encodeURIComponent(clean)}`;
    }
  }
  return null;
}

/**
 * 格式化媒体任务状态标签与语义色。
 *
 * @param {unknown} status
 * @returns {{ label: string, tone: 'ok' | 'running' | 'failed' | 'neutral' }}
 */
export function formatMediaStatus(status) {
  const norm = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (norm === 'completed' || norm === 'succeeded' || norm === 'done' || norm === 'success') {
    return { label: '已完成', tone: 'ok' };
  }
  if (norm === 'running' || norm === 'processing' || norm === 'generating' || norm === 'in_progress') {
    return { label: '生成中', tone: 'running' };
  }
  if (norm === 'queued' || norm === 'pending') {
    return { label: '排队中', tone: 'running' };
  }
  if (norm === 'failed' || norm === 'error') {
    return { label: '失败', tone: 'failed' };
  }
  if (norm === 'aborted' || norm === 'cancelled' || norm === 'canceled') {
    return { label: '已中止', tone: 'failed' };
  }
  return { label: norm || '未知', tone: 'neutral' };
}

/**
 * 判断媒体任务是否允许触发重试（仅 failed / error / aborted）。
 *
 * @param {unknown} status
 * @returns {boolean}
 */
export function isMediaTaskRetryable(status) {
  const norm = typeof status === 'string' ? status.trim().toLowerCase() : '';
  return norm === 'failed' || norm === 'error' || norm === 'aborted';
}

/**
 * 从 http-client 错误或响应对象提取可读错误文本。
 *
 * @param {unknown} err
 * @param {string} [fallback='操作失败']
 * @returns {string}
 */
export function extractApiError(err, fallback = '操作失败') {
  if (!err) return fallback;
  if (typeof err === 'string') return err;
  const obj = /** @type {{ body?: any, status?: number, code?: string, message?: string }} */ (err);
  const body = obj.body && typeof obj.body === 'object' ? obj.body : null;
  const bodyMsg = body ? (body.detail || body.error || body.message) : null;
  const code = (body && typeof body.code === 'string' && body.code) || (typeof obj.code === 'string' ? obj.code : '');
  const baseMsg = typeof bodyMsg === 'string' && bodyMsg
    ? bodyMsg
    : (typeof obj.message === 'string' && obj.message ? obj.message : fallback);
  if (code && !baseMsg.includes(code)) {
    return `${baseMsg} (${code})`;
  }
  return baseMsg;
}

/**
 * 判断 node 是否为 parent 节点的直接子节点（兼容测试假 DOM 的 innerHTML='' 清空）。
 *
 * @param {HTMLElement | null} parent
 * @param {HTMLElement | null} node
 * @returns {boolean}
 */
function isDirectChild(parent, node) {
  if (!parent || !node) return false;
  const list = parent.children;
  if (!list) return false;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === node) return true;
  }
  return false;
}

/**
 * 创建设置面板中的治理（权限策略与审批 + 媒体生成任务）控制模块。
 *
 * @param {GovernancePanelOptions} options
 * @returns {GovernancePanelInstance}
 */
export function createGovernancePanel({
  api,
  document: customDoc,
  flash = () => {},
  confirmAction = null,
} = /** @type {GovernancePanelOptions} */ ({})) {
  if (typeof api !== 'function') {
    throw new TypeError('createGovernancePanel requires { api }');
  }

  const doc = customDoc || (typeof document !== 'undefined' ? document : null);
  if (!doc) {
    throw new TypeError('createGovernancePanel requires { document }');
  }

  let disposed = false;
  let generation = 0;
  let govLoadSeq = 0;
  let mediaLoadSeq = 0;

  // 手风琴与导航状态（跨 renderInto 重渲保持）
  let securityExpanded = false;
  let mediaExpanded = false;
  /** @type {GovernanceTab} */
  let activeTab = 'rules';
  /** @type {MediaTaskFilter} */
  let mediaFilter = '';

  // 治理数据与加载状态
  let govLoadedOnce = false;
  let govLoading = false;

  /** @type {SessionPermissionMode | null} */
  let permissionMode = null;
  /** @type {LoadStatus} */
  let permissionStatus = 'idle';
  /** @type {string | null} */
  let permissionError = null;
  let permissionSaving = false;

  /** @type {ApprovalRule[]} */
  let rules = [];
  /** @type {LoadStatus} */
  let rulesStatus = 'idle';
  /** @type {string | null} */
  let rulesError = null;

  /** @type {PermissionRecord[]} */
  let permissions = [];
  /** @type {LoadStatus} */
  let permissionsStatus = 'idle';
  /** @type {string | null} */
  let permissionsError = null;

  /** @type {ApprovalAuditItem[]} */
  let audits = [];
  /** @type {LoadStatus} */
  let auditsStatus = 'idle';
  /** @type {string | null} */
  let auditsError = null;

  // 新增 / 编辑规则草稿（跨 renderInto 重渲保持）
  let ruleDraftText = '';
  /** @type {ApprovalRuleEffect} */
  let ruleDraftEffect = 'ask_first';
  let ruleAdding = false;

  /** @type {string | null} */
  let editingRuleId = null;
  let editingRuleText = '';
  /** @type {ApprovalRuleEffect} */
  let editingRuleEffect = 'ask_first';
  /** @type {string | null} */
  let savingRuleId = null;

  /** @type {string | null} */
  let pendingConfirmRuleId = null;
  /** @type {Set<string>} */
  const deletingRuleIds = new Set();

  /** @type {string | null} */
  let pendingConfirmPermissionId = null;
  /** @type {Set<string>} */
  const revokingRecordIds = new Set();

  // 媒体任务状态
  let mediaLoadedOnce = false;
  /** @type {LoadStatus} */
  let mediaStatus = 'idle';
  /** @type {string | null} */
  let mediaError = null;
  /** @type {MediaTaskItem[]} */
  let mediaTasks = [];
  /** @type {Set<string>} */
  const retryingTaskIds = new Set();

  // DOM 挂载引用
  /** @type {HTMLElement | null} */
  let hostContainer = null;
  /** @type {HTMLElement | null} */
  let securitySectionEl = null;
  /** @type {HTMLButtonElement | null} */
  let securitySummaryBtn = null;
  /** @type {HTMLElement | null} */
  let securityBodyEl = null;

  /** @type {HTMLElement | null} */
  let mediaSectionEl = null;
  /** @type {HTMLButtonElement | null} */
  let mediaSummaryBtn = null;
  /** @type {HTMLElement | null} */
  let mediaBodyEl = null;

  /** @param {string} msg */
  function safeFlash(msg) {
    if (typeof flash !== 'function' || !msg) return;
    try {
      flash(msg);
    } catch {
      // 忽略提示回调异常
    }
  }

  /**
   * @param {string} tag
   * @param {string} [cls]
   * @param {string | null} [text]
   * @returns {HTMLElement}
   */
  function el(tag, cls = '', text = null) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  /**
   * @param {string} cls
   * @param {string | null} [text]
   * @returns {HTMLButtonElement}
   */
  function buttonEl(cls = '', text = null) {
    const btn = /** @type {HTMLButtonElement} */ (el('button', cls, text));
    btn.setAttribute('type', 'button');
    return btn;
  }

  /**
   * @param {string} cls
   * @param {string} value
   * @param {string} placeholder
   * @returns {HTMLInputElement}
   */
  function inputEl(cls, value, placeholder) {
    const input = /** @type {HTMLInputElement} */ (el('input', cls));
    input.setAttribute('type', 'text');
    input.setAttribute('placeholder', placeholder);
    input.value = value;
    return input;
  }

  /**
   * 同步手风琴折叠/展开态，并在收起前退掉内部焦点，避免 Blocked aria-hidden。
   *
   * @param {{ sectionEl: HTMLElement | null, summaryBtn: HTMLButtonElement | null, bodyEl: HTMLElement | null, expanded: boolean }} opts
   */
  function applyAccordionState({ sectionEl, summaryBtn, bodyEl, expanded }) {
    const openState = Boolean(expanded);
    if (!openState && bodyEl) {
      blurFocusWithin(doc, bodyEl);
    }
    if (sectionEl?.classList?.toggle) {
      sectionEl.classList.toggle('is-expanded', openState);
    }
    if (summaryBtn) {
      if (summaryBtn.classList?.toggle) {
        summaryBtn.classList.toggle('is-expanded', openState);
      }
      if (typeof summaryBtn.setAttribute === 'function') {
        summaryBtn.setAttribute('aria-expanded', openState ? 'true' : 'false');
      }
    }
    if (bodyEl) {
      bodyEl.hidden = !openState;
      if (bodyEl.classList?.toggle) {
        bodyEl.classList.toggle('is-collapsed', !openState);
      }
    }
  }

  /**
   * 构建或重绘「权限策略与审批」手风琴区块。
   */
  function paintSecuritySection() {
    if (!securitySectionEl) return;
    securitySectionEl.innerHTML = '';

    const secHead = el('div', 'settings-section-head');
    secHead.appendChild(el('div', 'settings-section-title', '权限策略与审批'));
    const headActions = el('div', 'settings-section-head-actions');
    const refreshBtn = buttonEl(
      `settings-refresh-models-btn governance-refresh-btn${govLoading ? ' is-refreshing' : ''}`,
      govLoading ? '刷新中…' : '刷新',
    );
    refreshBtn.setAttribute('aria-label', '刷新权限策略与审批');
    if (govLoading) refreshBtn.disabled = true;
    refreshBtn.addEventListener('click', () => {
      if (disposed || govLoading) return;
      if (!securityExpanded) securityExpanded = true;
      void reloadGovernance();
    });
    headActions.appendChild(refreshBtn);
    secHead.appendChild(headActions);
    securitySectionEl.appendChild(secHead);

    // 摘要折叠开关
    const summaryBtn = buttonEl('governance-summary governance-security-summary');
    let summarySubText = '点击展开配置默认权限、规则与审计';
    if (govLoading) {
      summarySubText = '正在读取权限策略与审批记录…';
    } else if (govLoadedOnce) {
      const parts = [];
      if (permissionMode) parts.push(`默认：${formatPermissionMode(permissionMode)}`);
      if (rulesStatus === 'ready') parts.push(`${rules.length} 条规则`);
      if (permissionsStatus === 'ready') parts.push(`${permissions.length} 项授权`);
      summarySubText = parts.length > 0 ? parts.join(' · ') : '点击查看详情与重试';
    }
    summaryBtn.setAttribute('aria-label', `权限策略与审批，${summarySubText}`);

    const summaryInfo = el('div', 'governance-summary-info');
    summaryInfo.appendChild(el('div', 'governance-summary-title', '安全策略与审批记录'));
    summaryInfo.appendChild(el('div', 'governance-summary-sub', summarySubText));

    const summaryMeta = el('div', 'governance-summary-meta');
    if (permissionMode) {
      summaryMeta.appendChild(el('span', 'governance-summary-pill', formatPermissionMode(permissionMode)));
    }
    const chevron = el('span', 'governance-summary-chevron');
    chevron.setAttribute('aria-hidden', 'true');
    chevron.innerHTML = CHEVRON_DOWN_SVG;
    summaryMeta.appendChild(chevron);

    summaryBtn.appendChild(summaryInfo);
    summaryBtn.appendChild(summaryMeta);
    summaryBtn.addEventListener('click', () => {
      if (disposed) return;
      securityExpanded = !securityExpanded;
      applyAccordionState({
        sectionEl: securitySectionEl,
        summaryBtn: securitySummaryBtn,
        bodyEl: securityBodyEl,
        expanded: securityExpanded,
      });
      if (securityExpanded && !govLoadedOnce && !govLoading) {
        void reloadGovernance();
      }
    });

    const body = el('div', 'governance-body governance-security-body');
    securitySummaryBtn = summaryBtn;
    securityBodyEl = body;

    securitySectionEl.appendChild(summaryBtn);
    securitySectionEl.appendChild(body);

    paintSecurityBody();
    applyAccordionState({
      sectionEl: securitySectionEl,
      summaryBtn: securitySummaryBtn,
      bodyEl: securityBodyEl,
      expanded: securityExpanded,
    });
  }

  /**
   * 仅重绘「权限策略与审批」展开内容区。
   */
  function paintSecurityBody() {
    if (!securityBodyEl) return;
    securityBodyEl.innerHTML = '';

    // 1. 默认新会话权限
    const permBox = el('div', 'governance-subcard governance-perm-default');
    const permHead = el('div', 'governance-subcard-head');
    permHead.appendChild(el('div', 'governance-subcard-title', '默认新会话权限'));
    if (permissionSaving) {
      permHead.appendChild(el('span', 'governance-inline-hint', '保存中…'));
    }
    permBox.appendChild(permHead);

    if (permissionStatus === 'loading' && !permissionMode) {
      permBox.appendChild(el('div', 'settings-unsupported-tip', '正在读取默认权限…'));
    } else if (permissionStatus === 'error' && !permissionMode) {
      const errWrap = el('div', 'governance-error-box');
      errWrap.appendChild(el('div', 'governance-error-text', permissionError || '读取默认权限失败'));
      const retryBtn = buttonEl('settings-btn governance-retry-btn', '重试');
      retryBtn.addEventListener('click', () => { void reloadGovernance(); });
      errWrap.appendChild(retryBtn);
      permBox.appendChild(errWrap);
    } else {
      const segGroup = el('div', 'settings-segmented-control governance-perm-group');
      for (const opt of PERMISSION_MODE_OPTIONS) {
        const isCurrent = opt.mode === permissionMode;
        const btn = buttonEl(
          `settings-segment-btn governance-perm-btn${isCurrent ? ' active' : ''}`,
          opt.label,
        );
        btn.setAttribute('data-permission-mode', opt.mode);
        btn.setAttribute('aria-pressed', isCurrent ? 'true' : 'false');
        if (permissionSaving) btn.disabled = true;
        btn.addEventListener('click', () => {
          void handleSelectPermissionMode(opt.mode);
        });
        segGroup.appendChild(btn);
      }
      permBox.appendChild(segGroup);
    }
    securityBodyEl.appendChild(permBox);

    // 2. 子标签切换：审批规则 | 已授权限 | 审批审计
    const tabGroup = el('div', 'settings-segmented-control governance-tabs');
    tabGroup.setAttribute('role', 'tablist');
    for (const item of GOVERNANCE_TABS) {
      const isActive = activeTab === item.tab;
      const btn = buttonEl(
        `settings-segment-btn governance-tab-btn${isActive ? ' active' : ''}`,
        item.label,
      );
      btn.setAttribute('role', 'tab');
      btn.setAttribute('data-tab', item.tab);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      btn.addEventListener('click', () => {
        if (disposed || activeTab === item.tab) return;
        activeTab = item.tab;
        paintSecurityBody();
      });
      tabGroup.appendChild(btn);
    }
    securityBodyEl.appendChild(tabGroup);

    // 3. 子标签内容
    const panel = el('div', 'governance-tab-panel');
    panel.setAttribute('data-active-tab', activeTab);
    if (activeTab === 'rules') {
      paintRulesTab(panel);
    } else if (activeTab === 'permissions') {
      paintPermissionsTab(panel);
    } else {
      paintAuditTab(panel);
    }
    securityBodyEl.appendChild(panel);
  }

  /**
   * 渲染「审批规则」子标签页。
   *
   * @param {HTMLElement} panel
   */
  function paintRulesTab(panel) {
    if (rulesStatus === 'loading' && rules.length === 0) {
      panel.appendChild(el('div', 'settings-unsupported-tip', '正在读取审批规则…'));
      return;
    }

    if (rulesStatus === 'error') {
      const errWrap = el('div', 'governance-error-box');
      errWrap.appendChild(el('div', 'governance-error-text', rulesError || '审批规则不可用'));
      const retryBtn = buttonEl('settings-btn governance-retry-btn', '重试');
      retryBtn.addEventListener('click', () => { void reloadGovernance(); });
      errWrap.appendChild(retryBtn);
      panel.appendChild(errWrap);
      return;
    }

    // 内嵌新增规则表单
    const form = el('div', 'governance-rule-form');
    const textInput = inputEl('governance-input governance-rule-input', ruleDraftText, '输入规则描述，如：允许读取项目文件');
    textInput.setAttribute('aria-label', '新审批规则描述');
    textInput.disabled = ruleAdding;
    textInput.addEventListener('input', () => {
      ruleDraftText = textInput.value;
    });
    textInput.addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void handleAddRule();
      }
    });
    form.appendChild(textInput);

    const formRow = el('div', 'governance-rule-form-row');
    const effectGroup = el('div', 'settings-segmented-control governance-effect-group');
    for (const opt of RULE_EFFECT_OPTIONS) {
      const isSelected = ruleDraftEffect === opt.effect;
      const btn = buttonEl(
        `settings-segment-btn governance-effect-btn${isSelected ? ' active' : ''}`,
        opt.label,
      );
      btn.setAttribute('data-effect', opt.effect);
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      if (ruleAdding) btn.disabled = true;
      btn.addEventListener('click', () => {
        if (disposed || ruleAdding) return;
        ruleDraftEffect = opt.effect;
        paintSecurityBody();
      });
      effectGroup.appendChild(btn);
    }

    const addBtn = buttonEl(
      'governance-btn governance-btn-primary governance-rule-add-btn',
      ruleAdding ? '添加中…' : '添加规则',
    );
    if (ruleAdding) addBtn.disabled = true;
    addBtn.addEventListener('click', () => {
      void handleAddRule();
    });

    formRow.appendChild(effectGroup);
    formRow.appendChild(addBtn);
    form.appendChild(formRow);
    panel.appendChild(form);

    // 规则列表
    if (rules.length === 0) {
      panel.appendChild(el('div', 'settings-empty-tip', '暂无审批规则'));
      return;
    }

    const listEl = el('div', 'governance-list governance-rules-list');
    for (const rule of rules) {
      const card = el('div', 'governance-card governance-rule-item');
      card.setAttribute('data-rule-id', rule.ruleId);
      const isEditing = editingRuleId === rule.ruleId;
      const isSaving = savingRuleId === rule.ruleId;
      const isDeleting = deletingRuleIds.has(rule.ruleId);

      if (isEditing) {
        const editInput = inputEl('governance-input governance-rule-edit-input', editingRuleText, '输入规则描述');
        editInput.setAttribute('aria-label', '编辑规则描述');
        editInput.disabled = isSaving;
        editInput.addEventListener('input', () => {
          editingRuleText = editInput.value;
        });
        card.appendChild(editInput);

        const editRow = el('div', 'governance-rule-form-row');
        const editEffectGroup = el('div', 'settings-segmented-control governance-edit-effect-group');
        for (const opt of RULE_EFFECT_OPTIONS) {
          const isSelected = editingRuleEffect === opt.effect;
          const btn = buttonEl(
            `settings-segment-btn governance-edit-effect-btn${isSelected ? ' active' : ''}`,
            opt.label,
          );
          btn.setAttribute('data-effect', opt.effect);
          btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
          if (isSaving) btn.disabled = true;
          btn.addEventListener('click', () => {
            if (disposed || isSaving) return;
            editingRuleEffect = opt.effect;
            paintSecurityBody();
          });
          editEffectGroup.appendChild(btn);
        }
        editRow.appendChild(editEffectGroup);

        const editActions = el('div', 'governance-card-actions');
        const saveBtn = buttonEl(
          'governance-btn governance-btn-primary governance-rule-save-btn',
          isSaving ? '保存中…' : '保存',
        );
        if (isSaving) saveBtn.disabled = true;
        saveBtn.addEventListener('click', () => {
          void handleSaveRule(rule.ruleId);
        });

        const cancelEditBtn = buttonEl('governance-action-btn governance-rule-cancel-edit-btn', '取消');
        if (isSaving) cancelEditBtn.disabled = true;
        cancelEditBtn.addEventListener('click', () => {
          editingRuleId = null;
          paintSecurityBody();
        });

        editActions.appendChild(saveBtn);
        editActions.appendChild(cancelEditBtn);
        editRow.appendChild(editActions);
        card.appendChild(editRow);
      } else {
        const cardHead = el('div', 'governance-card-head');
        const badgeCls = rule.effect === 'auto_allow' ? 'is-allow' : 'is-ask';
        cardHead.appendChild(el('span', `governance-badge ${badgeCls}`, formatRuleEffect(rule.effect)));
        const timeStr = formatTimestamp(rule.createdAt);
        if (timeStr) {
          cardHead.appendChild(el('span', 'governance-meta-time', timeStr));
        }
        card.appendChild(cardHead);

        card.appendChild(el('div', 'governance-rule-text', rule.text || ''));

        const actions = el('div', 'governance-card-actions');
        const editBtn = buttonEl('governance-action-btn governance-rule-edit-btn', '编辑');
        if (isDeleting) editBtn.disabled = true;
        editBtn.addEventListener('click', () => {
          pendingConfirmRuleId = null;
          editingRuleId = rule.ruleId;
          editingRuleText = rule.text || '';
          editingRuleEffect = rule.effect === 'auto_allow' ? 'auto_allow' : 'ask_first';
          paintSecurityBody();
        });
        actions.appendChild(editBtn);

        if (pendingConfirmRuleId === rule.ruleId && typeof confirmAction !== 'function') {
          const confirmBtn = buttonEl(
            'governance-action-btn is-danger governance-rule-confirm-delete-btn',
            isDeleting ? '删除中…' : '确认删除',
          );
          if (isDeleting) confirmBtn.disabled = true;
          confirmBtn.addEventListener('click', () => {
            void executeDeleteRule(rule);
          });
          const cancelBtn = buttonEl('governance-action-btn governance-rule-cancel-delete-btn', '取消');
          if (isDeleting) cancelBtn.disabled = true;
          cancelBtn.addEventListener('click', () => {
            pendingConfirmRuleId = null;
            paintSecurityBody();
          });
          actions.appendChild(confirmBtn);
          actions.appendChild(cancelBtn);
        } else {
          const delBtn = buttonEl(
            'governance-action-btn is-danger governance-rule-delete-btn',
            isDeleting ? '删除中…' : '删除',
          );
          if (isDeleting) delBtn.disabled = true;
          delBtn.addEventListener('click', () => {
            void handleDeleteRuleClick(rule);
          });
          actions.appendChild(delBtn);
        }

        card.appendChild(actions);
      }

      listEl.appendChild(card);
    }
    panel.appendChild(listEl);
  }

  /**
   * 渲染「已授权限」子标签页。
   *
   * @param {HTMLElement} panel
   */
  function paintPermissionsTab(panel) {
    if (permissionsStatus === 'loading' && permissions.length === 0) {
      panel.appendChild(el('div', 'settings-unsupported-tip', '正在读取已授权限…'));
      return;
    }

    if (permissionsStatus === 'error') {
      const errWrap = el('div', 'governance-error-box');
      errWrap.appendChild(el('div', 'governance-error-text', permissionsError || '已授权限读取失败'));
      const retryBtn = buttonEl('settings-btn governance-retry-btn', '重试');
      retryBtn.addEventListener('click', () => { void reloadGovernance(); });
      errWrap.appendChild(retryBtn);
      panel.appendChild(errWrap);
      return;
    }

    if (permissions.length === 0) {
      panel.appendChild(el('div', 'settings-empty-tip', '暂无已授予的权限记录'));
      return;
    }

    const listEl = el('div', 'governance-list governance-permissions-list');
    for (const item of permissions) {
      const card = el('div', 'governance-card governance-permission-item');
      card.setAttribute('data-record-id', item.recordId);
      const isRevoking = revokingRecordIds.has(item.recordId);

      const head = el('div', 'governance-card-head');
      head.appendChild(el('div', 'governance-subject', formatSubject(item.subject)));
      if (item.capability) {
        head.appendChild(el('span', 'governance-badge is-capability', item.capability));
      }
      card.appendChild(head);

      const meta = el('div', 'governance-card-meta');
      if (item.decision) {
        meta.appendChild(el('span', 'governance-meta-tag', formatDecision(item.decision)));
      }
      const tierText = formatTier(item.tier);
      if (tierText) {
        meta.appendChild(el('span', 'governance-meta-tag', tierText));
      }
      const timeStr = formatTimestamp(item.decidedAt);
      if (timeStr) {
        meta.appendChild(el('span', 'governance-meta-time', timeStr));
      }
      if (meta.children.length > 0) {
        card.appendChild(meta);
      }

      const actions = el('div', 'governance-card-actions');
      if (pendingConfirmPermissionId === item.recordId && typeof confirmAction !== 'function') {
        const confirmBtn = buttonEl(
          'governance-action-btn is-danger governance-permission-confirm-revoke-btn',
          isRevoking ? '撤销中…' : '确认撤销',
        );
        if (isRevoking) confirmBtn.disabled = true;
        confirmBtn.addEventListener('click', () => {
          void executeRevokePermission(item);
        });
        const cancelBtn = buttonEl('governance-action-btn governance-permission-cancel-revoke-btn', '取消');
        if (isRevoking) cancelBtn.disabled = true;
        cancelBtn.addEventListener('click', () => {
          pendingConfirmPermissionId = null;
          paintSecurityBody();
        });
        actions.appendChild(confirmBtn);
        actions.appendChild(cancelBtn);
      } else {
        const revokeBtn = buttonEl(
          'governance-action-btn is-danger governance-permission-revoke-btn',
          isRevoking ? '撤销中…' : '撤销',
        );
        if (isRevoking) revokeBtn.disabled = true;
        revokeBtn.addEventListener('click', () => {
          void handleRevokePermissionClick(item);
        });
        actions.appendChild(revokeBtn);
      }
      card.appendChild(actions);

      listEl.appendChild(card);
    }
    panel.appendChild(listEl);
  }

  /**
   * 渲染「审批审计」只读子标签页。
   *
   * @param {HTMLElement} panel
   */
  function paintAuditTab(panel) {
    if (auditsStatus === 'loading' && audits.length === 0) {
      panel.appendChild(el('div', 'settings-unsupported-tip', '正在读取审批审计…'));
      return;
    }

    if (auditsStatus === 'error') {
      const errWrap = el('div', 'governance-error-box');
      errWrap.appendChild(el('div', 'governance-error-text', auditsError || '审批审计读取失败'));
      const retryBtn = buttonEl('settings-btn governance-retry-btn', '重试');
      retryBtn.addEventListener('click', () => { void reloadGovernance(); });
      errWrap.appendChild(retryBtn);
      panel.appendChild(errWrap);
      return;
    }

    if (audits.length === 0) {
      panel.appendChild(el('div', 'settings-empty-tip', '暂无审批审计记录'));
      return;
    }

    const listEl = el('div', 'governance-list governance-audit-list');
    for (const item of audits) {
      const card = el('div', 'governance-card governance-audit-item');
      card.setAttribute('data-audit-id', item.auditId);

      const head = el('div', 'governance-card-head');
      const actionLabel = [item.action, item.kind].filter(Boolean).join(' · ') || '审批记录';
      head.appendChild(el('span', 'governance-audit-action', actionLabel));
      const riskInfo = formatAuditRisk(item.risk);
      head.appendChild(el('span', `governance-badge governance-risk-badge is-${riskInfo.tone}`, riskInfo.label));
      const timeStr = formatTimestamp(item.decidedAt);
      if (timeStr) {
        head.appendChild(el('span', 'governance-meta-time', timeStr));
      }
      card.appendChild(head);

      if (item.requestSummary) {
        card.appendChild(el('div', 'governance-audit-summary', item.requestSummary));
      }

      if (item.reason || item.reasonCode) {
        const reasonText = [item.reason, item.reasonCode ? `(${item.reasonCode})` : ''].filter(Boolean).join(' ');
        card.appendChild(el('div', 'governance-audit-reason', reasonText));
      }

      const meta = el('div', 'governance-card-meta');
      if (item.decidedBy) {
        meta.appendChild(el('span', 'governance-meta-tag', `决定者：${item.decidedBy}`));
      }
      if (item.sessionId) {
        meta.appendChild(el('span', 'governance-meta-tag', `会话：${item.sessionId}`));
      }
      if (meta.children.length > 0) {
        card.appendChild(meta);
      }

      listEl.appendChild(card);
    }
    panel.appendChild(listEl);
  }

  /**
   * 构建或重绘「媒体生成任务」手风琴区块。
   */
  function paintMediaSection() {
    if (!mediaSectionEl) return;
    mediaSectionEl.innerHTML = '';

    const secHead = el('div', 'settings-section-head');
    secHead.appendChild(el('div', 'settings-section-title', '媒体生成任务'));
    secHead.appendChild(el('div', 'settings-section-desc', '图片、视频与音频队列'));
    mediaSectionEl.appendChild(secHead);

    const summaryBtn = buttonEl('governance-summary governance-media-summary');
    const isMediaLoading = mediaStatus === 'loading';
    let summarySubText = '点击展开查看任务状态与重试失败项';
    if (isMediaLoading) {
      summarySubText = '正在读取媒体生成任务…';
    } else if (mediaStatus === 'error') {
      summarySubText = '读取失败，点击展开重试';
    } else if (mediaLoadedOnce) {
      summarySubText = `${mediaTasks.length} 个任务`;
    }
    summaryBtn.setAttribute('aria-label', `媒体生成任务，${summarySubText}`);

    const summaryInfo = el('div', 'governance-summary-info');
    summaryInfo.appendChild(el('div', 'governance-summary-title', '生成任务记录'));
    summaryInfo.appendChild(el('div', 'governance-summary-sub', summarySubText));

    const summaryMeta = el('div', 'governance-summary-meta');
    if (mediaLoadedOnce && mediaStatus === 'ready') {
      summaryMeta.appendChild(el('span', 'governance-summary-pill', `${mediaTasks.length}`));
    }
    const chevron = el('span', 'governance-summary-chevron');
    chevron.setAttribute('aria-hidden', 'true');
    chevron.innerHTML = CHEVRON_DOWN_SVG;
    summaryMeta.appendChild(chevron);

    summaryBtn.appendChild(summaryInfo);
    summaryBtn.appendChild(summaryMeta);
    summaryBtn.addEventListener('click', () => {
      if (disposed) return;
      mediaExpanded = !mediaExpanded;
      applyAccordionState({
        sectionEl: mediaSectionEl,
        summaryBtn: mediaSummaryBtn,
        bodyEl: mediaBodyEl,
        expanded: mediaExpanded,
      });
      if (mediaExpanded && !mediaLoadedOnce && mediaStatus !== 'loading') {
        void reloadMediaTasks();
      }
    });

    const body = el('div', 'governance-body governance-media-body');
    mediaSummaryBtn = summaryBtn;
    mediaBodyEl = body;

    mediaSectionEl.appendChild(summaryBtn);
    mediaSectionEl.appendChild(body);

    paintMediaBody();
    applyAccordionState({
      sectionEl: mediaSectionEl,
      summaryBtn: mediaSummaryBtn,
      bodyEl: mediaBodyEl,
      expanded: mediaExpanded,
    });
  }

  /**
   * 仅重绘「媒体生成任务」展开内容区。
   */
  function paintMediaBody() {
    if (!mediaBodyEl) return;
    mediaBodyEl.innerHTML = '';

    // 筛选条 + 刷新按钮
    const toolbar = el('div', 'governance-media-toolbar');
    const filterBar = el('div', 'governance-media-filters');
    for (const opt of MEDIA_FILTER_OPTIONS) {
      const isSelected = mediaFilter === opt.filter;
      const btn = buttonEl(
        `governance-filter-btn${isSelected ? ' active' : ''}`,
        opt.label,
      );
      btn.setAttribute('data-filter', opt.filter);
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      btn.addEventListener('click', () => {
        if (disposed || mediaFilter === opt.filter) return;
        mediaFilter = opt.filter;
        paintMediaBody();
        void reloadMediaTasks();
      });
      filterBar.appendChild(btn);
    }

    const isLoading = mediaStatus === 'loading';
    const refreshBtn = buttonEl(
      `settings-refresh-models-btn governance-media-refresh-btn${isLoading ? ' is-refreshing' : ''}`,
      isLoading ? '刷新中…' : '刷新',
    );
    refreshBtn.setAttribute('aria-label', '刷新媒体生成任务');
    if (isLoading) refreshBtn.disabled = true;
    refreshBtn.addEventListener('click', () => {
      if (disposed || mediaStatus === 'loading') return;
      void reloadMediaTasks();
    });

    toolbar.appendChild(filterBar);
    toolbar.appendChild(refreshBtn);
    mediaBodyEl.appendChild(toolbar);

    if (mediaStatus === 'loading' && mediaTasks.length === 0) {
      mediaBodyEl.appendChild(el('div', 'settings-unsupported-tip', '正在读取媒体生成任务…'));
      return;
    }

    if (mediaStatus === 'error') {
      const errWrap = el('div', 'governance-error-box');
      errWrap.appendChild(el('div', 'governance-error-text', mediaError || '媒体任务读取失败'));
      const retryBtn = buttonEl('settings-btn governance-retry-btn', '重试');
      retryBtn.addEventListener('click', () => { void reloadMediaTasks(); });
      errWrap.appendChild(retryBtn);
      mediaBodyEl.appendChild(errWrap);
      return;
    }

    if (mediaTasks.length === 0) {
      mediaBodyEl.appendChild(el('div', 'settings-empty-tip', mediaFilter ? '当前筛选下暂无媒体任务' : '暂无媒体生成任务'));
      return;
    }

    const listEl = el('div', 'governance-list governance-media-list');
    for (const task of mediaTasks) {
      const card = el('div', 'governance-card governance-media-card');
      card.setAttribute('data-task-id', task.taskId);
      card.setAttribute('data-status', task.status || '');

      const head = el('div', 'governance-card-head');
      head.appendChild(el('span', 'governance-badge is-media-type', formatMediaType(task.type)));
      const statusInfo = formatMediaStatus(task.status);
      head.appendChild(el('span', `governance-badge governance-media-status is-${statusInfo.tone}`, statusInfo.label));
      if (task.favorited) {
        head.appendChild(el('span', 'governance-badge is-favorited', '已收藏'));
      }
      const timeStr = formatTimestamp(task.createdAt);
      if (timeStr) {
        head.appendChild(el('span', 'governance-meta-time', timeStr));
      }
      card.appendChild(head);

      const previewUrl = resolveMediaPreviewUrl(task);
      if (previewUrl) {
        const thumbWrap = el('div', 'governance-media-thumb-wrap');
        const img = /** @type {HTMLImageElement} */ (el('img', 'governance-media-thumb'));
        img.loading = 'lazy';
        img.alt = task.prompt ? String(task.prompt).slice(0, 48) : '媒体生成预览';
        img.src = previewUrl;
        img.addEventListener('error', () => {
          if (thumbWrap.parentNode) thumbWrap.parentNode.removeChild(thumbWrap);
          else thumbWrap.hidden = true;
        });
        thumbWrap.appendChild(img);
        card.appendChild(thumbWrap);
      }

      if (task.prompt) {
        card.appendChild(el('div', 'governance-media-prompt', task.prompt));
      }

      const meta = el('div', 'governance-card-meta');
      if (task.modelId) meta.appendChild(el('span', 'governance-meta-tag', task.modelId));
      const sourceProvider = task.providerId || task.adapterId;
      if (sourceProvider) meta.appendChild(el('span', 'governance-meta-tag', sourceProvider));
      if (task.deliveryMode === 'session') meta.appendChild(el('span', 'governance-meta-tag', '会话内交付'));
      if (Number(task.retryCount) > 0) meta.appendChild(el('span', 'governance-meta-tag', `已重试 ${task.retryCount} 次`));
      if (Array.isArray(task.files) && task.files.length > 0) {
        const fileSummary = task.files.length === 1 && isSafeGeneratedBasename(task.files[0])
          ? task.files[0].trim()
          : `${task.files.length} 个文件`;
        meta.appendChild(el('span', 'governance-meta-tag', fileSummary));
      } else if (task.filename) {
        meta.appendChild(el('span', 'governance-meta-tag', task.filename));
      }
      if (meta.children.length > 0) {
        card.appendChild(meta);
      }

      const rawError = task.failReason || task.error || '';
      if (rawError || task.failCode) {
        const errMsg = `${task.failCode ? `[${task.failCode}] ` : ''}${rawError || '生成失败'}`;
        card.appendChild(el('div', 'governance-media-error', errMsg));
      }

      if (isMediaTaskRetryable(task.status)) {
        const isRetrying = retryingTaskIds.has(task.taskId);
        const actions = el('div', 'governance-card-actions');
        const retryBtn = buttonEl(
          'governance-btn governance-media-retry-btn',
          isRetrying ? '重试中…' : '重试',
        );
        if (isRetrying) retryBtn.disabled = true;
        retryBtn.addEventListener('click', () => {
          void handleRetryMediaTask(task.taskId);
        });
        actions.appendChild(retryBtn);
        card.appendChild(actions);
      }

      listEl.appendChild(card);
    }
    mediaBodyEl.appendChild(listEl);
  }

  /**
   * 单飞更新新会话默认权限模式；失败回滚并 flash。
   *
   * @param {SessionPermissionMode} nextMode
   * @returns {Promise<void>}
   */
  async function handleSelectPermissionMode(nextMode) {
    if (disposed || permissionSaving) return;
    if (nextMode === permissionMode) return;
    const gen = generation;
    const prevMode = permissionMode;
    permissionMode = nextMode;
    permissionSaving = true;
    paintSecuritySection();

    try {
      const res = await api('/api/preferences/session-permission-default', {
        method: 'PUT',
        body: JSON.stringify({ permissionMode: nextMode }),
      });
      if (disposed || gen !== generation) return;
      permissionMode = normalizePermissionMode(res?.permissionMode) || nextMode;
      permissionStatus = 'ready';
      permissionError = null;
    } catch (err) {
      if (disposed || gen !== generation) return;
      permissionMode = prevMode;
      safeFlash(extractApiError(err, '更新默认权限失败'));
    } finally {
      if (!disposed && gen === generation) {
        permissionSaving = false;
        paintSecuritySection();
      }
    }
  }

  /**
   * 提交新增审批规则。
   *
   * @returns {Promise<void>}
   */
  async function handleAddRule() {
    if (disposed || ruleAdding) return;
    const text = ruleDraftText.trim();
    if (!text) {
      safeFlash('请输入规则描述');
      return;
    }
    const gen = generation;
    const effect = ruleDraftEffect;
    ruleAdding = true;
    paintSecurityBody();

    try {
      const res = await api('/api/approval-rules', {
        method: 'POST',
        body: JSON.stringify({ text, effect }),
      });
      if (disposed || gen !== generation) return;
      const created = res && res.rule ? res.rule : null;
      if (created && created.ruleId) {
        rules = [...rules, created];
      }
      ruleDraftText = '';
      ruleAdding = false;
      paintSecuritySection();
    } catch (err) {
      if (disposed || gen !== generation) return;
      ruleAdding = false;
      safeFlash(extractApiError(err, '添加审批规则失败'));
      paintSecurityBody();
    }
  }

  /**
   * 保存正在编辑的审批规则。
   *
   * @param {string} ruleId
   * @returns {Promise<void>}
   */
  async function handleSaveRule(ruleId) {
    if (disposed || savingRuleId) return;
    const text = editingRuleText.trim();
    if (!text) {
      safeFlash('规则描述不能为空');
      return;
    }
    const gen = generation;
    const effect = editingRuleEffect;
    savingRuleId = ruleId;
    paintSecurityBody();

    try {
      const res = await api(`/api/approval-rules/${encodeURIComponent(ruleId)}`, {
        method: 'PUT',
        body: JSON.stringify({ text, effect }),
      });
      if (disposed || gen !== generation) return;
      const updated = res && res.rule ? res.rule : { ruleId, text, effect };
      rules = rules.map((r) => (r.ruleId === ruleId ? { ...r, ...updated } : r));
      editingRuleId = null;
      savingRuleId = null;
      paintSecuritySection();
    } catch (err) {
      if (disposed || gen !== generation) return;
      savingRuleId = null;
      safeFlash(extractApiError(err, '保存审批规则失败'));
      paintSecurityBody();
    }
  }

  /**
   * 点击删除规则（有 confirmAction 则走外部确认，否则进入内联二次确认）。
   *
   * @param {ApprovalRule} rule
   * @returns {Promise<void>}
   */
  async function handleDeleteRuleClick(rule) {
    if (disposed || deletingRuleIds.has(rule.ruleId)) return;
    if (typeof confirmAction !== 'function') {
      pendingConfirmRuleId = rule.ruleId;
      paintSecurityBody();
      return;
    }
    const gen = generation;
    let allowed = false;
    try {
      allowed = Boolean(await confirmAction({
        title: '删除审批规则',
        message: '确定删除这条审批规则吗？',
        details: rule.text,
      }));
    } catch {
      allowed = false;
    }
    if (!allowed || disposed || gen !== generation) return;
    await executeDeleteRule(rule);
  }

  /**
   * 执行删除审批规则请求。
   *
   * @param {ApprovalRule} rule
   * @returns {Promise<void>}
   */
  async function executeDeleteRule(rule) {
    if (disposed || deletingRuleIds.has(rule.ruleId)) return;
    const gen = generation;
    deletingRuleIds.add(rule.ruleId);
    pendingConfirmRuleId = null;
    paintSecurityBody();

    try {
      await api(`/api/approval-rules/${encodeURIComponent(rule.ruleId)}`, {
        method: 'DELETE',
      });
      if (disposed || gen !== generation) return;
      rules = rules.filter((r) => r.ruleId !== rule.ruleId);
      if (editingRuleId === rule.ruleId) editingRuleId = null;
    } catch (err) {
      if (disposed || gen !== generation) return;
      safeFlash(extractApiError(err, '删除审批规则失败'));
    } finally {
      deletingRuleIds.delete(rule.ruleId);
      if (!disposed && gen === generation) {
        paintSecuritySection();
      }
    }
  }

  /**
   * 点击撤销已授权限（有 confirmAction 则走外部确认，否则进入内联二次确认）。
   *
   * @param {PermissionRecord} record
   * @returns {Promise<void>}
   */
  async function handleRevokePermissionClick(record) {
    if (disposed || revokingRecordIds.has(record.recordId)) return;
    if (typeof confirmAction !== 'function') {
      pendingConfirmPermissionId = record.recordId;
      paintSecurityBody();
      return;
    }
    const gen = generation;
    let allowed = false;
    try {
      allowed = Boolean(await confirmAction({
        title: '撤销已授权限',
        message: `确定撤销 ${formatSubject(record.subject)} 的 ${record.capability || '该'} 权限吗？`,
        details: record,
      }));
    } catch {
      allowed = false;
    }
    if (!allowed || disposed || gen !== generation) return;
    await executeRevokePermission(record);
  }

  /**
   * 执行撤销已授权限请求。
   *
   * @param {PermissionRecord} record
   * @returns {Promise<void>}
   */
  async function executeRevokePermission(record) {
    if (disposed || revokingRecordIds.has(record.recordId)) return;
    const gen = generation;
    revokingRecordIds.add(record.recordId);
    pendingConfirmPermissionId = null;
    paintSecurityBody();

    try {
      await api(`/api/permissions/${encodeURIComponent(record.recordId)}`, {
        method: 'DELETE',
      });
      if (disposed || gen !== generation) return;
      permissions = permissions.filter((p) => p.recordId !== record.recordId);
    } catch (err) {
      if (disposed || gen !== generation) return;
      safeFlash(extractApiError(err, '撤销权限失败'));
    } finally {
      revokingRecordIds.delete(record.recordId);
      if (!disposed && gen === generation) {
        paintSecuritySection();
      }
    }
  }

  /**
   * 重试失败或中止的媒体生成任务。
   *
   * @param {string} taskId
   * @returns {Promise<void>}
   */
  async function handleRetryMediaTask(taskId) {
    if (disposed || !taskId || retryingTaskIds.has(taskId)) return;
    const gen = generation;
    retryingTaskIds.add(taskId);
    paintMediaBody();

    try {
      await api(`/api/media/tasks/${encodeURIComponent(taskId)}/retry`, {
        method: 'POST',
      });
      if (disposed || gen !== generation) return;
      retryingTaskIds.delete(taskId);
      await reloadMediaTasks();
    } catch (err) {
      if (disposed || gen !== generation) return;
      retryingTaskIds.delete(taskId);
      safeFlash(extractApiError(err, '重试媒体任务失败'));
      paintMediaBody();
    }
  }

  /**
   * 并发加载治理全部 4 个接口（Promise.allSettled，单项失败不阻断其他区块）。
   *
   * @returns {Promise<void>}
   */
  async function reloadGovernance() {
    if (disposed) return;
    const gen = generation;
    const seq = ++govLoadSeq;

    govLoading = true;
    permissionStatus = 'loading';
    rulesStatus = 'loading';
    permissionsStatus = 'loading';
    auditsStatus = 'loading';
    permissionError = null;
    rulesError = null;
    permissionsError = null;
    auditsError = null;
    paintSecuritySection();

    const results = await Promise.allSettled([
      api('/api/preferences/session-permission-default'),
      api('/api/approval-rules'),
      api('/api/permissions'),
      api('/api/approval-audit'),
    ]);

    if (disposed || gen !== generation || seq !== govLoadSeq) return;

    const [permRes, rulesRes, ledgerRes, auditRes] = results;

    if (permRes.status === 'fulfilled') {
      permissionMode = normalizePermissionMode(permRes.value?.permissionMode);
      permissionStatus = 'ready';
      permissionError = null;
    } else {
      permissionStatus = 'error';
      permissionError = extractApiError(permRes.reason, '读取默认权限失败');
    }

    if (rulesRes.status === 'fulfilled') {
      rules = Array.isArray(rulesRes.value?.rules) ? rulesRes.value.rules : [];
      rulesStatus = 'ready';
      rulesError = null;
    } else {
      rulesStatus = 'error';
      rulesError = extractApiError(rulesRes.reason, '读取审批规则失败');
    }

    if (ledgerRes.status === 'fulfilled') {
      permissions = Array.isArray(ledgerRes.value?.permissions) ? ledgerRes.value.permissions : [];
      permissionsStatus = 'ready';
      permissionsError = null;
    } else {
      permissionsStatus = 'error';
      permissionsError = extractApiError(ledgerRes.reason, '读取已授权限失败');
    }

    if (auditRes.status === 'fulfilled') {
      audits = Array.isArray(auditRes.value?.audits) ? auditRes.value.audits : [];
      auditsStatus = 'ready';
      auditsError = null;
    } else {
      auditsStatus = 'error';
      auditsError = extractApiError(auditRes.reason, '读取审批审计失败');
    }

    govLoadedOnce = true;
    govLoading = false;
    paintSecuritySection();
  }

  /**
   * 按当前筛选条件加载媒体生成任务列表。
   *
   * @returns {Promise<void>}
   */
  async function reloadMediaTasks() {
    if (disposed) return;
    const gen = generation;
    const seq = ++mediaLoadSeq;
    const filter = mediaFilter;

    mediaStatus = 'loading';
    mediaError = null;
    paintMediaSection();

    const pathname = filter
      ? `/api/media/tasks?filter=${encodeURIComponent(filter)}`
      : '/api/media/tasks';

    try {
      const res = await api(pathname);
      if (disposed || gen !== generation || seq !== mediaLoadSeq) return;
      mediaTasks = Array.isArray(res?.tasks) ? res.tasks : [];
      mediaStatus = 'ready';
      mediaError = null;
      mediaLoadedOnce = true;
    } catch (err) {
      if (disposed || gen !== generation || seq !== mediaLoadSeq) return;
      mediaStatus = 'error';
      mediaError = extractApiError(err, '读取媒体生成任务失败');
      mediaLoadedOnce = true;
    }
    paintMediaSection();
  }

  /**
   * 将两个治理分区渲染/挂载到目标容器内；跨重渲保留展开态、子标签、筛选与草稿。
   *
   * @param {HTMLElement} containerEl
   */
  function renderInto(containerEl) {
    if (disposed || !containerEl) return;
    hostContainer = containerEl;

    if (!securitySectionEl) {
      securitySectionEl = el('div', 'settings-section governance-section governance-section-security');
    }
    if (!mediaSectionEl) {
      mediaSectionEl = el('div', 'settings-section governance-section governance-section-media');
    }

    paintSecuritySection();
    paintMediaSection();

    if (!isDirectChild(containerEl, securitySectionEl)) {
      containerEl.appendChild(securitySectionEl);
    }
    if (!isDirectChild(containerEl, mediaSectionEl)) {
      containerEl.appendChild(mediaSectionEl);
    }
  }

  /**
   * 收起两个手风琴，并退掉内部焦点防止 Blocked aria-hidden。
   */
  function close() {
    securityExpanded = false;
    mediaExpanded = false;
    pendingConfirmRuleId = null;
    pendingConfirmPermissionId = null;

    applyAccordionState({
      sectionEl: securitySectionEl,
      summaryBtn: securitySummaryBtn,
      bodyEl: securityBodyEl,
      expanded: false,
    });
    applyAccordionState({
      sectionEl: mediaSectionEl,
      summaryBtn: mediaSummaryBtn,
      bodyEl: mediaBodyEl,
      expanded: false,
    });
  }

  /**
   * 推进代次、作废在途请求、清空缓存与草稿并收起手风琴。
   */
  function reset() {
    generation += 1;
    govLoadSeq += 1;
    mediaLoadSeq += 1;

    close();

    activeTab = 'rules';
    mediaFilter = '';

    govLoadedOnce = false;
    govLoading = false;
    permissionMode = null;
    permissionStatus = 'idle';
    permissionError = null;
    permissionSaving = false;

    rules = [];
    rulesStatus = 'idle';
    rulesError = null;

    permissions = [];
    permissionsStatus = 'idle';
    permissionsError = null;

    audits = [];
    auditsStatus = 'idle';
    auditsError = null;

    ruleDraftText = '';
    ruleDraftEffect = 'ask_first';
    ruleAdding = false;
    editingRuleId = null;
    editingRuleText = '';
    editingRuleEffect = 'ask_first';
    savingRuleId = null;
    deletingRuleIds.clear();
    revokingRecordIds.clear();

    mediaLoadedOnce = false;
    mediaStatus = 'idle';
    mediaError = null;
    mediaTasks = [];
    retryingTaskIds.clear();

    if (hostContainer && isDirectChild(hostContainer, securitySectionEl)) {
      paintSecuritySection();
    }
    if (hostContainer && isDirectChild(hostContainer, mediaSectionEl)) {
      paintMediaSection();
    }
  }

  /**
   * 彻底销毁清理 DOM 引用与在途响应。
   */
  function dispose() {
    if (disposed) return;
    reset();
    disposed = true;
    securitySectionEl?.remove?.();
    mediaSectionEl?.remove?.();
    hostContainer = null;
    securitySectionEl = null;
    securitySummaryBtn = null;
    securityBodyEl = null;
    mediaSectionEl = null;
    mediaSummaryBtn = null;
    mediaBodyEl = null;
  }

  return {
    renderInto,
    reset,
    close,
    dispose,
    reloadGovernance,
    reloadMediaTasks,
  };
}
