/* web/session-controls.js — 会话内控制：/compact、权限模式、服务档位与记忆草稿开关
 *
 * 管什么：
 *  1. /compact 上下文压缩：isCompactSlashCommand / triggerCompact，发送 WS `{ type: 'compact', sessionId, sessionPath }`，
 *     消费 compaction_accepted / compaction_result / compaction_lifecycle_start / compaction_lifecycle_end 并给出中文提示；
 *  2. 权限模式与服务档位：通过 GET/POST /api/session-permission-mode 与 /api/session-service-tier 同步，
 *     消费 WS permission_mode / access_mode / plan_mode，管理锚定在 #btnSessionControls 上方的轻量浮层；
 *  3. 记忆状态与首页草稿开关：以 localStorage['hana.memoryByAgent.v1'] 按 agentId 存储新建对话的记忆草稿，
 *     绑定 #homeMemoryHint 交互胶囊，并在聊天浮层与副标题格式化中诚实提示「记忆在新建对话时确定」。
 */

import { createAnchoredPopover } from './anchored-popover.js';

export const MEMORY_STORAGE_KEY = 'hana.memoryByAgent.v1';

export const PERMISSION_MODES = /** @type {const} */ ([
  { id: 'auto', label: '自动', hint: '按规则自动决策' },
  { id: 'operate', label: '操作', hint: '允许常规文件与命令操作' },
  { id: 'ask', label: '询问', hint: '敏感操作前先征询确认' },
  { id: 'read_only', label: '只读', hint: '只读规划，不改动文件' },
]);

const PERMISSION_MODE_LABELS = {
  auto: '自动',
  operate: '操作',
  ask: '询问',
  read_only: '只读',
};

const SERVICE_TIER_LABELS = {
  standard: '标准',
  default: '标准',
  fast: '极速',
  flex: '弹性',
};

/**
 * 格式化服务档位显示文案（未命中映射时保留原文）。
 *
 * @param {string} tier
 * @returns {string}
 */
function formatServiceTierLabel(tier) {
  if (typeof tier !== 'string') return '';
  const trimmed = tier.trim();
  if (!trimmed) return '';
  return SERVICE_TIER_LABELS[trimmed] || SERVICE_TIER_LABELS[trimmed.toLowerCase()] || trimmed;
}

const COMPACT_REASON_MESSAGES = {
  already_compacted: '上下文已是最新压缩状态',
  nothing_to_compact: '当前内容较少，无需压缩',
  already_compacting: '正在压缩上下文，请稍候',
  session_streaming: '正在回复中，请稍后再试压缩',
  experiment_disabled: '当前未开启上下文压缩',
  session_unavailable: '当前会话暂不可压缩',
  agent_deleted: '关联助手不存在，无法压缩',
  compaction_failed: '压缩上下文失败',
};

/**
 * 判断输入文本是否为 `/compact` 斜杠命令。
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isCompactSlashCommand(text) {
  return typeof text === 'string' && text.trim() === '/compact';
}

/** 去掉小数尾部的 0 与孤立的小数点：`18.20` → `18.2`、`1.00` → `1`。 */
function trimFixed(value, digits) {
  const fixed = value.toFixed(digits);
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

/**
 * 把 token 数格式化成手机上读得下的短写法。
 *
 * 契约（1.6.30-beta 的 context_usage 实数展示）：
 *   - 非有限数 / 负数 → ''（未知就是未知，绝不显示 0）
 *   - < 1000 → 整数原样（0 / 850）
 *   - < 1000000 → `k`：≥ 100_000 取整（200k），其余 1 位小数去尾零（18.2k / 1k）
 *   - ≥ 1000000 → `M`：最多 2 位小数去尾零（1M / 1.25M）
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatTokenCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '';
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) {
    const k = value / 1000;
    return k >= 100 ? `${Math.round(k)}k` : `${trimFixed(k, 1)}k`;
  }
  return `${trimFixed(value / 1_000_000, 2)}M`;
}

/**
 * 上下文用量的一行摘要：`18.2k / ~200k · 9%`。
 *
 * 窗口未知（null / 0）时不拼 `/ 0`，退回只报百分比或只报 tokens；
 * 全都未知就返回空串，调用方据此不渲染用量块（绝不用假 0 / 0 占位）。
 *
 * @param {{ tokens?: unknown, contextWindow?: unknown, percent?: unknown, contextWindowEstimated?: unknown }} [usage]
 * @returns {string}
 */
export function formatContextUsageSummary(usage = {}) {
  const { tokens, contextWindow, percent, contextWindowEstimated } = usage || {};
  const hasTokens = typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0;
  const hasWindow = typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0;
  const hasPercent = typeof percent === 'number' && Number.isFinite(percent);

  if (hasTokens && hasWindow) {
    const est = contextWindowEstimated === true ? '~' : '';
    const ratio = `${formatTokenCount(tokens)} / ${est}${formatTokenCount(contextWindow)}`;
    return hasPercent ? `${ratio} · ${Math.round(percent)}%` : ratio;
  }
  if (hasPercent) return `${Math.round(percent)}%`;
  if (hasTokens) return `${formatTokenCount(tokens)} tokens`;
  return '';
}

/**
 * 格式化会话记忆状态短标签（用于副标题与只读提示）。
 *
 * @param {boolean | null | undefined} memoryOn
 * @param {{ detailed?: boolean, fallback?: string }} [options]
 * @returns {string}
 */
export function formatMemoryStatusLabel(memoryOn, options = {}) {
  const { detailed = false, fallback = '' } = options || {};
  if (memoryOn === true) return detailed ? '记忆开（记忆在新建对话时确定）' : '记忆开';
  if (memoryOn === false) return detailed ? '记忆关（记忆在新建对话时确定）' : '记忆关';
  return fallback;
}

/** @returns {Storage | null} */
function resolveStorage(explicitStorage) {
  if (explicitStorage) return explicitStorage;
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * 读取 per-agent 记忆草稿映射表（安全 try/catch，兼容隐私模式与无存储环境）。
 *
 * @param {Storage | null} [storage]
 * @returns {Record<string, boolean>}
 */
function readMemoryMap(storage) {
  const store = resolveStorage(storage);
  if (!store || typeof store.getItem !== 'function') return {};
  try {
    const raw = store.getItem(MEMORY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    /** @type {Record<string, boolean>} */
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'boolean') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * @param {Record<string, boolean>} map
 * @param {Storage | null} [storage]
 */
function writeMemoryMap(map, storage) {
  const store = resolveStorage(storage);
  if (!store || typeof store.setItem !== 'function') return false;
  try {
    store.setItem(MEMORY_STORAGE_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string | null | undefined} agentId
 * @returns {string}
 */
function memoryAgentKey(agentId) {
  return typeof agentId === 'string' && agentId.trim() ? agentId.trim() : '__default__';
}

/**
 * @param {string | null | undefined} agentId
 * @param {any} boot
 * @returns {boolean}
 */
function defaultMemoryFromBoot(agentId, boot) {
  if (!boot || typeof boot !== 'object') return true;
  if (boot.memoryMasterEnabled === false) return false;
  if (agentId && Array.isArray(boot.agents)) {
    const match = boot.agents.find((a) => a && (a.id === agentId || a.agentId === agentId));
    if (match && typeof match.memoryEnabled === 'boolean') return match.memoryEnabled;
  }
  return boot.memoryEnabled !== false;
}

/**
 * 读取指定助手的新建对话记忆草稿状态。
 *
 * @param {string | null | undefined} agentId
 * @param {any} [boot]
 * @param {Storage | null} [storage]
 * @returns {boolean}
 */
export function getDraftMemoryEnabled(agentId, boot = null, storage = null) {
  if (boot && typeof boot === 'object' && boot.memoryMasterEnabled === false) {
    return false;
  }
  const key = memoryAgentKey(agentId);
  const map = readMemoryMap(storage);
  if (typeof map[key] === 'boolean') return map[key];
  return defaultMemoryFromBoot(agentId, boot);
}

/**
 * 切换指定助手的新建对话记忆草稿状态并持久化。
 *
 * @param {string | null | undefined} agentId
 * @param {any} [boot]
 * @param {Storage | null} [storage]
 * @returns {boolean}
 */
export function toggleDraftMemoryEnabled(agentId, boot = null, storage = null) {
  if (boot && typeof boot === 'object' && boot.memoryMasterEnabled === false) {
    return false;
  }
  const key = memoryAgentKey(agentId);
  const next = !getDraftMemoryEnabled(agentId, boot, storage);
  const map = readMemoryMap(storage);
  map[key] = next;
  writeMemoryMap(map, storage);
  return next;
}

/**
 * @param {string | null | undefined} raw
 * @returns {string}
 */
function normalizePath(raw) {
  return typeof raw === 'string' ? raw.trim().replace(/\\/g, '/').toLowerCase() : '';
}

/**
 * @typedef {object} SessionControlsSession
 * @property {string | null} [sessionId]
 * @property {string | null} [path]
 * @property {string | null} [sessionPath]
 * @property {string | null} [agentId]
 * @property {string | null} [namespace]
 */

/**
 * @typedef {object} AnchoredPopoverInstance
 * @property {HTMLElement} root
 * @property {HTMLElement} surface
 * @property {(tag: string, cls?: string, text?: string) => HTMLElement} el
 * @property {(target?: 'home'|'chat', triggerEl?: Element|null) => void} open
 * @property {(target?: 'home'|'chat', triggerEl?: Element|null) => void} toggle
 * @property {(opts?: { focusInput?: boolean }) => void} close
 * @property {() => boolean} back
 * @property {() => boolean} isOpen
 * @property {() => ({ target: 'home'|'chat', triggerEl: Element|null, epoch: number }|null)} getPanel
 * @property {() => void} updatePosition
 */

/**
 * @typedef {object} SessionControlsOptions
 * @property {(pathname: string, init?: object) => Promise<any>} api
 * @property {(frame: Record<string, any>) => boolean | void} sendWs
 * @property {() => (SessionControlsSession | null | undefined)} [getSession]
 * @property {() => (string | null | undefined)} [getAgentId]
 * @property {() => (boolean | null | undefined)} [getMemoryOn]
 * @property {() => any} [getBootstrap]
 * @property {(msg: string, opts?: { level?: 'info'|'error'|string, detail?: string }) => any} [flash]
 * @property {Document} document
 * @property {(id: string) => (HTMLElement | Element | null | undefined)} [getElement]
 * @property {typeof createAnchoredPopover | { createAnchoredPopover?: typeof createAnchoredPopover } | AnchoredPopoverInstance | null} [anchoredPopover]
 * @property {Storage | null} [storage]
 * @property {(state: any) => void} [onStateChange]
 */

/**
 * 创建会话内控制模块（/compact、Plan/Permission Mode、Memory 草稿开关）。
 *
 * @param {SessionControlsOptions} options
 */
export function createSessionControls(options) {
  const {
    api,
    sendWs,
    getSession = () => null,
    getAgentId = () => null,
    getMemoryOn = () => null,
    getBootstrap = () => null,
    flash = () => {},
    document: doc,
    getElement = (id) => doc?.getElementById?.(id),
    anchoredPopover = null,
    storage = null,
    onStateChange = () => {},
  } = options || {};

  if (!doc) throw new TypeError('createSessionControls requires { document }');
  if (typeof api !== 'function') throw new TypeError('createSessionControls requires { api }');
  if (typeof sendWs !== 'function') throw new TypeError('createSessionControls requires { sendWs }');

  const state = {
    compacting: false,
    lastCompactionStatus: /** @type {string | null} */ (null),
    lastCompactionReason: /** @type {string | null} */ (null),
    lastCompactionMessage: /** @type {string | null} */ (null),
    lastCompactionMode: /** @type {string | null} */ (null),
    tokensBefore: /** @type {number | null} */ (null),
    tokensAfter: /** @type {number | null} */ (null),
    contextWindow: /** @type {number | null} */ (null),
    contextPercent: /** @type {number | null} */ (null),
    // 1.6.30-beta：context_usage 会带 tokens 与「窗口是估算值」的标记。
    // 服务端只下发 tokens 总数，没有文本/图片拆分字段，所以这里也只有总数。
    contextTokens: /** @type {number | null} */ (null),
    contextWindowEstimated: false,

    planEnabled: false,
    permissionMode: /** @type {string} */ ('auto'),
    accessMode: /** @type {string} */ ('operate'),
    defaultMode: /** @type {string | null} */ (null),
    allowedModes: /** @type {string[] | null} */ (null),
    locked: false,
    loadingModes: false,
    savingPlan: false,
    savingPermission: false,

    serviceTier: /** @type {string | null} */ (null),
    serviceTiers: /** @type {string[] | null} */ (null),
    savingTier: false,
  };

  let mounted = false;
  let resetGen = 0;
  let syncSeq = 0;
  let planSeq = 0;
  let permSeq = 0;
  let tierSeq = 0;
  /** @type {AnchoredPopoverInstance | null} */
  let popover = null;
  /** @type {HTMLElement | Element | null} */
  let boundAnchorBtn = null;
  /** @type {HTMLElement | Element | null} */
  let boundMemoryHint = null;

  /** @param {any} session */
  function sessionKeyOf(session) {
    if (!session || typeof session !== 'object') return null;
    return session.sessionId || session.path || session.sessionPath || null;
  }

  /** @param {any} node */
  function clearChildren(node) {
    if (!node) return;
    for (const child of [...(node.children || [])]) {
      node.removeChild?.(child);
    }
  }

  function snapshotState() {
    return {
      ...state,
      memoryOn: getMemoryOn(),
      draftMemoryEnabled: getDraftMemoryEnabled(getAgentId(), getBootstrap(), storage),
    };
  }

  function emitChange() {
    syncAnchorButton();
    if (popover?.isOpen?.()) renderPopover();
    try {
      onStateChange(snapshotState());
    } catch {
      // 状态回调异常不阻断控制层
    }
  }

  /** @returns {AnchoredPopoverInstance} */
  function ensurePopover() {
    if (popover) return popover;
    if (anchoredPopover && typeof (/** @type {any} */ (anchoredPopover)).open === 'function') {
      popover = /** @type {AnchoredPopoverInstance} */ (anchoredPopover);
      return popover;
    }
    const factory = typeof anchoredPopover === 'function'
      ? anchoredPopover
      : (anchoredPopover && typeof (/** @type {any} */ (anchoredPopover)).createAnchoredPopover === 'function'
          ? (/** @type {any} */ (anchoredPopover)).createAnchoredPopover
          : createAnchoredPopover);

    popover = factory({
      document: doc,
      getElement,
      rootId: 'sessionControlsPopover',
      rootClass: 'session-controls-popover',
      backdropClass: 'session-controls-backdrop',
      surfaceClass: 'session-controls-surface',
      ariaLabel: '会话控制',
      fallbackTriggerByTarget: { home: 'btnSessionControls', chat: 'btnSessionControls' },
      clampMaxHeight: true,
      onOpen: () => {
        renderPopover();
        void syncModes();
      },
      onClose: () => {
        syncAnchorButton();
      },
    });
    return popover;
  }

  /**
   * 检查事件是否匹配当前会话（无 sessionPath / sessionId 的事件直接放行）。
   *
   * @param {any} ev
   * @returns {boolean}
   */
  function matchesActiveSession(ev) {
    if (!ev || typeof ev !== 'object') return false;
    const active = getSession();
    const evId = typeof ev.sessionId === 'string' ? ev.sessionId : '';
    const evPath = normalizePath(ev.sessionPath || ev.path);
    if (!evId && !evPath) return true;
    if (!active) return false;
    const curId = typeof active.sessionId === 'string' ? active.sessionId : '';
    const curPath = normalizePath(active.path || active.sessionPath);
    if (evId && curId) return evId === curId;
    if (evPath && curPath) return evPath === curPath;
    return false;
  }

  /**
   * 兼容极简假 DOM 的 class 切换（部分夹具仅实现 add/remove，未提供 classList.toggle）。
   *
   * @param {any} node
   * @param {string} cls
   * @param {boolean} active
   */
  function setClass(node, cls, active) {
    const cl = node?.classList;
    if (!cl) return;
    if (typeof cl.toggle === 'function') {
      cl.toggle(cls, Boolean(active));
    } else if (active) {
      cl.add?.(cls);
    } else {
      cl.remove?.(cls);
    }
  }

  /**
   * 更新聊天输入区 #btnSessionControls 按钮的激活态、title 与 aria-label。
   */
  function syncAnchorButton() {
    const btn = getElement('btnSessionControls');
    if (!btn) return;
    const planOn = Boolean(state.planEnabled);
    const modeLabel = PERMISSION_MODE_LABELS[state.permissionMode] || state.permissionMode || '自动';
    const isNonDefault = planOn || (state.permissionMode && state.permissionMode !== 'auto') || state.compacting;
    if (btn.classList) {
      setClass(btn, 'is-plan-on', planOn);
      setClass(btn, 'is-active', Boolean(isNonDefault));
      setClass(btn, 'is-compacting', Boolean(state.compacting));
    }
    const labelParts = ['会话控制'];
    labelParts.push(`权限：${modeLabel}`);
    if (state.compacting) labelParts.push('压缩中');
    const summary = labelParts.join(' · ');
    btn.setAttribute?.('title', summary);
    btn.setAttribute?.('aria-label', summary);
    btn.setAttribute?.('aria-pressed', planOn ? 'true' : 'false');
    btn.setAttribute?.('aria-expanded', popover?.isOpen?.() ? 'true' : 'false');
  }

  /**
   * 同步首页 #homeMemoryHint 交互胶囊文案与状态。
   */
  function syncHomeMemoryHint() {
    const hint = getElement('homeMemoryHint');
    if (!hint) return;
    const boot = getBootstrap();
    const agentId = getAgentId();
    const masterDisabled = Boolean(boot && typeof boot === 'object' && boot.memoryMasterEnabled === false);
    const enabled = getDraftMemoryEnabled(agentId, boot, storage);

    if (hint.classList) {
      hint.classList.add('memory-hint-pill');
      setClass(hint, 'is-memory-on', enabled && !masterDisabled);
      setClass(hint, 'is-memory-off', !enabled || masterDisabled);
      setClass(hint, 'is-disabled', masterDisabled);
    }
    hint.setAttribute?.('role', 'button');
    hint.setAttribute?.('tabindex', masterDisabled ? '-1' : '0');
    hint.setAttribute?.('aria-pressed', enabled ? 'true' : 'false');
    hint.setAttribute?.('aria-disabled', masterDisabled ? 'true' : 'false');

    if (masterDisabled) {
      hint.textContent = '长期记忆已全局关闭';
      hint.setAttribute?.('title', '长期记忆已在全局设置中关闭');
    } else if (enabled) {
      hint.textContent = '新 Chat 记忆：开启';
      hint.setAttribute?.('title', '新建 Chat 对话将参考长期记忆（Code 对话不启用）');
    } else {
      hint.textContent = '新 Chat 记忆：关闭';
      hint.setAttribute?.('title', '新建 Chat 对话不启用记忆');
    }
  }

  /**
   * @param {string} msg
   * @param {'info'|'error'} [level]
   */
  function notify(msg, level = 'info') {
    flash(msg, { level });
  }

  /**
   * 触发上下文压缩（/compact）。
   *
   * @param {{ method?: 'lossy_local' | null }} [opts]
   * @returns {boolean}
   */
  function triggerCompact(opts = {}) {
    const session = getSession();
    const sessionId = typeof session?.sessionId === 'string' ? session.sessionId.trim() : '';
    const sessionPath = typeof (session?.path || session?.sessionPath) === 'string'
      ? String(session?.path || session?.sessionPath).trim()
      : '';

    if (!sessionId && !sessionPath) {
      notify('请先打开一个会话再压缩上下文', 'error');
      return false;
    }
    if (state.compacting) {
      notify('正在压缩上下文，请稍候', 'info');
      return false;
    }

    /** @type {Record<string, any>} */
    const frame = {
      type: 'compact',
      sessionId: sessionId || undefined,
      sessionPath: sessionPath || undefined,
    };
    if (opts && opts.method) frame.method = opts.method;

    const sent = sendWs(frame);
    if (sent === false) {
      notify('连接未就绪，暂时无法压缩上下文', 'error');
      return false;
    }

    state.compacting = true;
    state.lastCompactionStatus = 'pending';
    state.lastCompactionReason = null;
    state.lastCompactionMessage = null;
    emitChange();
    notify('正在请求压缩上下文…', 'info');
    return true;
  }

  /**
   * 发送通用斜杠命令（WS `{ type: 'slash', sessionId, sessionPath, text }`）。
   *
   * @param {unknown} text
   * @returns {boolean}
   */
  function triggerSlash(text) {
    const cmdText = typeof text === 'string' ? text.trim() : '';
    if (!cmdText) return false;

    const session = getSession();
    const sessionId = typeof session?.sessionId === 'string' ? session.sessionId.trim() : '';
    const sessionPath = typeof (session?.path || session?.sessionPath) === 'string'
      ? String(session?.path || session?.sessionPath).trim()
      : '';

    if (!sessionId && !sessionPath) {
      notify('请先打开一个会话再执行斜杠命令', 'error');
      return false;
    }

    /** @type {Record<string, any>} */
    const frame = {
      type: 'slash',
      sessionId: sessionId || undefined,
      sessionPath: sessionPath || undefined,
      text: cmdText,
    };

    const sent = sendWs(frame);
    if (sent === false) {
      notify('连接未就绪，暂时无法发送斜杠命令', 'error');
      return false;
    }

    return true;
  }

  function syncDerivedPlanState() {
    state.planEnabled = state.permissionMode === 'read_only' || state.accessMode === 'read_only';
  }

  /**
   * 从宿主同步 Session Permission Mode 与服务档位。
   */
  async function syncModes() {
    const mySyncSeq = ++syncSeq;
    const myResetGen = resetGen;
    const session = getSession();
    const targetSessionKey = sessionKeyOf(session);
    state.loadingModes = true;
    emitChange();

    const sessionPath = typeof (session?.path || session?.sessionPath) === 'string'
      ? String(session?.path || session?.sessionPath).trim()
      : '';
    const permPath = sessionPath
      ? `/api/session-permission-mode?sessionPath=${encodeURIComponent(sessionPath)}`
      : '/api/session-permission-mode';
    const tierPath = sessionPath
      ? `/api/session-service-tier?sessionPath=${encodeURIComponent(sessionPath)}`
      : null;

    try {
      const requests = [
        api(permPath),
        ...(tierPath ? [api(tierPath)] : []),
      ];
      const [permRes, tierRes] = await Promise.allSettled(requests);

      if (
        mySyncSeq !== syncSeq
        || myResetGen !== resetGen
        || sessionKeyOf(getSession()) !== targetSessionKey
      ) {
        return;
      }

      if (permRes.status === 'fulfilled' && permRes.value && typeof permRes.value === 'object') {
        const s = permRes.value;
        if (typeof s.mode === 'string' && s.mode) state.permissionMode = s.mode;
        if (typeof s.accessMode === 'string' && s.accessMode) state.accessMode = s.accessMode;
        if (typeof s.defaultMode === 'string' && s.defaultMode) state.defaultMode = s.defaultMode;
        if (Array.isArray(s.allowedModes)) {
          const filtered = s.allowedModes.filter((/** @type {unknown} */ m) => typeof m === 'string' && m.trim());
          state.allowedModes = filtered.length > 0 ? filtered : null;
        } else {
          state.allowedModes = null;
        }
        syncDerivedPlanState();
      }

      if (tierPath && tierRes && tierRes.status === 'fulfilled' && tierRes.value && typeof tierRes.value === 'object') {
        const t = tierRes.value;
        const tiers = Array.isArray(t.serviceTiers)
          ? t.serviceTiers.filter((/** @type {unknown} */ x) => typeof x === 'string' && x.trim())
          : null;
        state.serviceTiers = tiers && tiers.length > 0 ? tiers : null;
        state.serviceTier = typeof t.serviceTier === 'string' && t.serviceTier.trim()
          ? t.serviceTier.trim()
          : null;
      } else {
        state.serviceTiers = null;
        state.serviceTier = null;
      }
    } finally {
      if (mySyncSeq === syncSeq && myResetGen === resetGen) {
        state.loadingModes = false;
        emitChange();
      }
    }
  }

  /**
   * 兼容垫片：收敛至 /api/session-permission-mode（开启对应 read_only，关闭恢复 defaultMode 或 auto）。
   *
   * @param {boolean} enabled
   * @returns {Promise<boolean>}
   */
  async function setPlanMode(enabled) {
    if (state.savingPlan) return false;
    if (state.locked) {
      notify('当前计划模式已锁定，暂时无法切换', 'info');
      return false;
    }
    const targetMode = enabled
      ? 'read_only'
      : (state.defaultMode && state.defaultMode !== 'read_only' && PERMISSION_MODE_LABELS[state.defaultMode]
          ? state.defaultMode
          : 'auto');
    return setPermissionMode(targetMode);
  }

  /** @returns {Promise<boolean>} */
  function togglePlanMode() {
    return setPlanMode(!state.planEnabled);
  }

  /**
   * 设置会话执行权限模式（auto / operate / ask / read_only）。
   *
   * @param {'auto'|'operate'|'ask'|'read_only'|string} mode
   * @returns {Promise<boolean>}
   */
  async function setPermissionMode(mode) {
    if (!PERMISSION_MODE_LABELS[mode] || state.savingPermission) return false;
    if (Array.isArray(state.allowedModes) && !state.allowedModes.includes(mode)) {
      notify('当前策略不允许切换到该权限模式', 'info');
      return false;
    }
    const myResetGen = resetGen;
    const myPermSeq = ++permSeq;
    const session = getSession();
    const targetSessionKey = sessionKeyOf(session);
    const sessionPath = typeof (session?.path || session?.sessionPath) === 'string'
      ? String(session?.path || session?.sessionPath).trim()
      : '';

    state.savingPermission = true;
    emitChange();
    try {
      /** @type {Record<string, any>} */
      const payload = { mode };
      if (sessionPath) {
        payload.sessionPath = sessionPath;
        payload.currentSessionOnly = true;
      }
      const res = await api('/api/session-permission-mode', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (
        myResetGen !== resetGen
        || myPermSeq !== permSeq
        || sessionKeyOf(getSession()) !== targetSessionKey
      ) {
        return false;
      }
      if (res && typeof res === 'object' && res.ok === false) {
        if (typeof res.mode === 'string' && res.mode) state.permissionMode = res.mode;
        if (typeof res.accessMode === 'string' && res.accessMode) state.accessMode = res.accessMode;
        if (typeof res.defaultMode === 'string' && res.defaultMode) state.defaultMode = res.defaultMode;
        if (Array.isArray(res.allowedModes)) {
          const filtered = res.allowedModes.filter((/** @type {unknown} */ m) => typeof m === 'string' && m.trim());
          state.allowedModes = filtered.length > 0 ? filtered : null;
        }
        syncDerivedPlanState();
        notify(res.error ? `切换权限模式失败：${res.error}` : '切换权限模式失败', 'error');
        return false;
      }
      if (res && typeof res === 'object') {
        if (typeof res.mode === 'string' && res.mode) state.permissionMode = res.mode;
        else state.permissionMode = mode;
        if (typeof res.accessMode === 'string' && res.accessMode) state.accessMode = res.accessMode;
        if (typeof res.defaultMode === 'string' && res.defaultMode) state.defaultMode = res.defaultMode;
        if (Array.isArray(res.allowedModes)) {
          const filtered = res.allowedModes.filter((/** @type {unknown} */ m) => typeof m === 'string' && m.trim());
          state.allowedModes = filtered.length > 0 ? filtered : null;
        }
      } else {
        state.permissionMode = mode;
      }
      syncDerivedPlanState();
      notify(`权限模式已切换为：${PERMISSION_MODE_LABELS[state.permissionMode] || state.permissionMode}`, 'info');
      return true;
    } catch (err) {
      if (
        myResetGen !== resetGen
        || myPermSeq !== permSeq
        || sessionKeyOf(getSession()) !== targetSessionKey
      ) {
        return false;
      }
      notify('切换权限模式失败：' + (err?.message || String(err)), 'error');
      return false;
    } finally {
      if (myResetGen === resetGen && myPermSeq === permSeq) {
        state.savingPermission = false;
        emitChange();
      }
    }
  }

  /**
   * 设置当前会话服务档位。
   *
   * @param {string} tier
   * @returns {Promise<boolean>}
   */
  async function setServiceTier(tier) {
    const nextTier = typeof tier === 'string' ? tier.trim() : '';
    if (!nextTier || state.savingTier) return false;
    const session = getSession();
    const sessionPath = typeof (session?.path || session?.sessionPath) === 'string'
      ? String(session?.path || session?.sessionPath).trim()
      : '';
    if (!sessionPath) {
      notify('当前会话暂不支持切换服务档位', 'error');
      return false;
    }

    const myResetGen = resetGen;
    const myTierSeq = ++tierSeq;
    const targetSessionKey = sessionKeyOf(session);
    state.savingTier = true;
    emitChange();

    try {
      const res = await api('/api/session-service-tier', {
        method: 'POST',
        body: JSON.stringify({ sessionPath, tier: nextTier }),
      });
      if (
        myResetGen !== resetGen
        || myTierSeq !== tierSeq
        || sessionKeyOf(getSession()) !== targetSessionKey
      ) {
        return false;
      }
      if (res && typeof res === 'object' && res.ok === false) {
        notify(res.error ? `切换服务档位失败：${res.error}` : '切换服务档位失败', 'error');
        return false;
      }
      if (res && typeof res === 'object') {
        if (Array.isArray(res.serviceTiers)) {
          const tiers = res.serviceTiers.filter((/** @type {unknown} */ x) => typeof x === 'string' && x.trim());
          state.serviceTiers = tiers.length > 0 ? tiers : null;
        }
        state.serviceTier = typeof res.serviceTier === 'string' && res.serviceTier.trim()
          ? res.serviceTier.trim()
          : nextTier;
      } else {
        state.serviceTier = nextTier;
      }
      notify(`服务档位已切换为：${formatServiceTierLabel(state.serviceTier || nextTier)}`, 'info');
      return true;
    } catch (err) {
      if (
        myResetGen !== resetGen
        || myTierSeq !== tierSeq
        || sessionKeyOf(getSession()) !== targetSessionKey
      ) {
        return false;
      }
      notify('切换服务档位失败：' + (err?.message || String(err)), 'error');
      return false;
    } finally {
      if (myResetGen === resetGen && myTierSeq === tierSeq) {
        state.savingTier = false;
        emitChange();
      }
    }
  }

  /**
   * 消费来自 WebSocket 的会话控制相关事件。
   *
   * @param {any} ev
   * @returns {boolean} 是否为本模块识别并消费的事件
   */
  function handleEvent(ev) {
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return false;
    const type = ev.type;

    if (type === 'compaction_accepted') {
      if (!matchesActiveSession(ev)) return true;
      state.compacting = true;
      state.lastCompactionStatus = 'accepted';
      state.lastCompactionMode = ev.mode || state.lastCompactionMode;
      emitChange();
      notify('已开始压缩上下文…', 'info');
      return true;
    }

    if (type === 'compaction_lifecycle_start') {
      if (!matchesActiveSession(ev)) return true;
      state.compacting = true;
      state.lastCompactionReason = ev.reason ?? state.lastCompactionReason;
      state.lastCompactionMode = ev.mode || state.lastCompactionMode;
      emitChange();
      return true;
    }

    if (type === 'compaction_result') {
      if (!matchesActiveSession(ev)) return true;
      state.compacting = false;
      state.lastCompactionStatus = typeof ev.status === 'string' ? ev.status : null;
      state.lastCompactionReason = typeof ev.reason === 'string' ? ev.reason : null;
      state.lastCompactionMessage = typeof ev.message === 'string' ? ev.message : null;
      state.lastCompactionMode = ev.mode || state.lastCompactionMode;
      if (Number.isFinite(ev.tokensBefore)) state.tokensBefore = ev.tokensBefore;
      if (Number.isFinite(ev.tokensAfter)) state.tokensAfter = ev.tokensAfter;
      if (Number.isFinite(ev.contextWindow)) state.contextWindow = ev.contextWindow;

      const reasonText = (state.lastCompactionReason && COMPACT_REASON_MESSAGES[state.lastCompactionReason])
        || state.lastCompactionMessage
        || '';

      if (ev.status === 'succeeded') {
        const span = Number.isFinite(ev.tokensBefore) && Number.isFinite(ev.tokensAfter)
          ? `（${ev.tokensBefore} → ${ev.tokensAfter} tokens）`
          : '';
        notify(`上下文已压缩${span}`, 'info');
      } else if (ev.status === 'noop') {
        notify(reasonText || '无需压缩上下文', 'info');
      } else {
        notify(reasonText ? `上下文压缩失败：${reasonText}` : '上下文压缩失败', 'error');
      }
      emitChange();
      return true;
    }

    if (type === 'compaction_lifecycle_end') {
      if (!matchesActiveSession(ev)) return true;
      if (!ev.willRetry) state.compacting = false;
      state.lastCompactionReason = ev.reason ?? state.lastCompactionReason;
      state.lastCompactionMode = ev.mode || state.lastCompactionMode;
      if (Number.isFinite(ev.tokens)) state.tokensAfter = ev.tokens;
      // 压缩收尾也带一份实时用量：浮层的实数与百分比跟着一起更新。
      if (Number.isFinite(ev.tokens) && ev.tokens >= 0) state.contextTokens = ev.tokens;
      if (Number.isFinite(ev.contextWindow)) state.contextWindow = ev.contextWindow;
      if (Number.isFinite(ev.percent)) state.contextPercent = Math.round(ev.percent);
      if (ev.aborted) {
        notify('上下文压缩已中断', 'info');
      }
      emitChange();
      return true;
    }

    if (type === 'context_usage') {
      if (!matchesActiveSession(ev)) return true;
      // 服务端的三种取值：数字 = 有值；null = 明确未知（要清空）；缺字段 = 保留旧值。
      if (Number.isFinite(ev.tokens) && ev.tokens >= 0) state.contextTokens = ev.tokens;
      else if (ev.tokens === null) state.contextTokens = null;

      if (Number.isFinite(ev.contextWindow) && ev.contextWindow > 0) state.contextWindow = ev.contextWindow;
      else if (ev.contextWindow === null) state.contextWindow = null;

      if (Number.isFinite(ev.percent)) state.contextPercent = Math.round(ev.percent);
      else if (ev.percent === null) state.contextPercent = null;

      // 只有「窗口有值时」才谈得上估算标记；窗口被清空，标记也必须回到 false。
      if (ev.contextWindow != null) state.contextWindowEstimated = ev.contextWindowEstimated === true;
      else if (ev.contextWindow === null) state.contextWindowEstimated = false;

      emitChange();
      return true;
    }

    if (type === 'plan_mode') {
      if (!matchesActiveSession(ev)) return true;
      if (typeof ev.enabled === 'boolean') state.planEnabled = ev.enabled;
      if (typeof ev.mode === 'string' && ev.mode) state.permissionMode = ev.mode;
      state.accessMode = state.planEnabled ? 'read_only' : 'operate';
      emitChange();
      return true;
    }

    if (type === 'permission_mode') {
      if (!matchesActiveSession(ev)) return true;
      if (typeof ev.mode === 'string' && ev.mode) state.permissionMode = ev.mode;
      if (typeof ev.readOnly === 'boolean') {
        state.accessMode = ev.readOnly ? 'read_only' : 'operate';
      }
      syncDerivedPlanState();
      if (ev.readOnly === true) state.planEnabled = true;
      emitChange();
      return true;
    }

    if (type === 'access_mode') {
      if (!matchesActiveSession(ev)) return true;
      if (typeof ev.mode === 'string' && ev.mode) state.accessMode = ev.mode;
      if (typeof ev.permissionMode === 'string' && ev.permissionMode) {
        state.permissionMode = ev.permissionMode;
      } else if (typeof ev.mode === 'string' && ev.mode && PERMISSION_MODE_LABELS[ev.mode]) {
        state.permissionMode = ev.mode;
      }
      if (typeof ev.readOnly === 'boolean') {
        state.accessMode = ev.readOnly ? 'read_only' : 'operate';
      }
      syncDerivedPlanState();
      if (ev.readOnly === true) state.planEnabled = true;
      emitChange();
      return true;
    }

    if (type === 'slash_result') {
      if (!matchesActiveSession(ev)) return true;
      const msg = typeof ev.text === 'string' ? ev.text : '';
      if (msg.trim()) {
        notify(msg, ev.level === 'error' ? 'error' : 'info');
      }
      return true;
    }

    return false;
  }

  /**
   * 渲染 #sessionControlsPopover 内部面板。
   */
  function renderPopover() {
    const p = ensurePopover();
    const panel = p.getPanel?.();
    if (!panel) return;
    const { surface, el, close, updatePosition } = p;
    clearChildren(surface);

    const activeSession = getSession();
    const isCodeSession = activeSession?.namespace === 'code';

    // 1. 头部：标题 + 只读记忆标签
    const head = el('div', 'sc-head');
    head.appendChild(el('span', 'sc-title', '会话控制'));
    if (isCodeSession) {
      head.appendChild(el('span', 'sc-memory-badge is-off', 'Code 无记忆'));
    } else {
      const memLabel = formatMemoryStatusLabel(getMemoryOn());
      if (memLabel) {
        const memBadge = el('span', `sc-memory-badge${getMemoryOn() ? ' is-on' : ' is-off'}`, memLabel);
        head.appendChild(memBadge);
      }
    }
    surface.appendChild(head);

    // 2. 权限模式分段按钮
    const permSection = el('div', 'sc-section');
    permSection.appendChild(el('div', 'sc-section-label', '工具执行权限'));
    const permGrid = el('div', 'sc-mode-grid');
    for (const item of PERMISSION_MODES) {
      const active = state.permissionMode === item.id;
      const modeDisallowed = Array.isArray(state.allowedModes) && !state.allowedModes.includes(item.id);
      const modeBtn = /** @type {HTMLButtonElement} */ (el(
        'button',
        `sc-mode-btn${active ? ' active' : ''}`,
        item.label,
      ));
      modeBtn.type = 'button';
      modeBtn.setAttribute('data-mode', item.id);
      modeBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      modeBtn.setAttribute('title', item.hint);
      modeBtn.disabled = Boolean(state.savingPermission || modeDisallowed);
      modeBtn.addEventListener('click', async () => {
        if (active) {
          close({ focusInput: true });
          return;
        }
        await setPermissionMode(item.id);
      });
      permGrid.appendChild(modeBtn);
    }
    permSection.appendChild(permGrid);
    surface.appendChild(permSection);

    // 3.5. 服务档位分段切换（仅当存在可用档位列表时展示）
    if (Array.isArray(state.serviceTiers) && state.serviceTiers.length > 0) {
      const tierSection = el('div', 'sc-section sc-tier-section');
      tierSection.appendChild(el('div', 'sc-section-label', '服务档位'));
      const tierGrid = el('div', 'sc-mode-grid sc-tier-grid');
      tierGrid.style.gridTemplateColumns = `repeat(${Math.min(state.serviceTiers.length, 4)}, minmax(0, 1fr))`;
      for (const tier of state.serviceTiers) {
        const active = state.serviceTier === tier;
        const tierBtn = /** @type {HTMLButtonElement} */ (el(
          'button',
          `sc-mode-btn${active ? ' active' : ''}`,
          formatServiceTierLabel(tier),
        ));
        tierBtn.type = 'button';
        tierBtn.setAttribute('data-tier', tier);
        tierBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
        tierBtn.setAttribute('title', tier);
        tierBtn.disabled = Boolean(state.savingTier);
        tierBtn.addEventListener('click', async () => {
          if (active) {
            close({ focusInput: true });
            return;
          }
          await setServiceTier(tier);
        });
        tierGrid.appendChild(tierBtn);
      }
      tierSection.appendChild(tierGrid);
      surface.appendChild(tierSection);
    }

    // 4. 上下文用量 + 压缩 (/compact)
    const compactSection = el('div', 'sc-section sc-compact-section');

    /*
     * 实时用量：只有真的拿到数字才画这一块。
     * 全空时（老会话可能永远拿不到用量）宁可什么都不显示，也不写「0 / 0 · 0%」。
     */
    const usageText = formatContextUsageSummary({
      tokens: state.contextTokens,
      contextWindow: state.contextWindow,
      percent: state.contextPercent,
      contextWindowEstimated: state.contextWindowEstimated,
    });
    if (usageText) {
      const estimated = state.contextWindowEstimated === true;
      const box = el('div', `sc-context-box${estimated ? ' is-estimated' : ''}`);
      box.setAttribute('data-estimated', estimated ? 'true' : 'false');

      const boxHead = el('div', 'sc-context-head');
      boxHead.appendChild(el('span', 'sc-section-label', '上下文用量'));
      const valueEl = el('span', 'sc-context-value', usageText);
      if (estimated) valueEl.setAttribute('title', '模型上下文窗口为估算值');
      boxHead.appendChild(valueEl);
      box.appendChild(boxHead);

      // 百分比优先用服务端报的，没有就用 tokens / contextWindow 兜底，钳在 [0, 100]。
      const hasPercent = Number.isFinite(state.contextPercent);
      const derived = Number.isFinite(state.contextTokens)
        && Number.isFinite(state.contextWindow)
        && state.contextWindow > 0
        ? (state.contextTokens / state.contextWindow) * 100
        : null;
      const ratio = hasPercent ? state.contextPercent : derived;
      if (Number.isFinite(ratio)) {
        const width = Math.min(100, Math.max(0, Math.round(ratio)));
        const tone = width >= 92 ? ' is-high' : width >= 80 ? ' is-warn' : '';
        const bar = el('div', 'sc-context-bar');
        bar.setAttribute('aria-hidden', 'true');
        const fill = el('div', `sc-context-fill${tone}`);
        fill.style.width = `${width}%`;
        bar.appendChild(fill);
        box.appendChild(bar);
      }

      compactSection.appendChild(box);
    }

    const hasSession = Boolean(activeSession && (activeSession.sessionId || activeSession.path || activeSession.sessionPath));
    const compactBtn = /** @type {HTMLButtonElement} */ (el(
      'button',
      `sc-action-btn${state.compacting ? ' is-busy' : ''}`,
      state.compacting ? '正在压缩上下文…' : '压缩上下文 (/compact)',
    ));
    compactBtn.type = 'button';
    compactBtn.setAttribute('data-action', 'compact');
    compactBtn.disabled = Boolean(state.compacting || !hasSession);
    compactBtn.addEventListener('click', () => {
      const ok = triggerCompact();
      if (ok) close({ focusInput: true });
    });
    compactSection.appendChild(compactBtn);

    if (state.lastCompactionStatus === 'succeeded' && Number.isFinite(state.tokensBefore) && Number.isFinite(state.tokensAfter)) {
      compactSection.appendChild(el(
        'div',
        'sc-compact-meta',
        `上次压缩：${state.tokensBefore} → ${state.tokensAfter} tokens`,
      ));
    }
    surface.appendChild(compactSection);

    // 5. 诚实的记忆说明（会话级不可中途切换；Code 对话固定不承担长期记忆）
    const memFoot = el('div', 'sc-foot-note');
    const memDetail = isCodeSession
      ? 'Code 对话不启用长期记忆'
      : getMemoryOn() === true
        ? '当前对话已启用长期记忆 · 记忆在新建对话时确定'
        : getMemoryOn() === false
          ? '当前对话未启用长期记忆 · 记忆在新建对话时确定'
          : '记忆在新建对话时确定';
    memFoot.textContent = memDetail;
    surface.appendChild(memFoot);

    updatePosition?.();
  }

  function onAnchorClick() {
    const p = ensurePopover();
    const trigger = getElement('btnSessionControls') || null;
    p.toggle('chat', trigger);
    syncAnchorButton();
  }

  function onMemoryHintClick() {
    const boot = getBootstrap();
    if (boot && typeof boot === 'object' && boot.memoryMasterEnabled === false) {
      notify('长期记忆已在全局设置中关闭', 'info');
      return;
    }
    toggleDraftMemoryEnabled(getAgentId(), boot, storage);
    syncHomeMemoryHint();
  }

  /** @param {KeyboardEvent} e */
  function onMemoryHintKeydown(e) {
    if (!e || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault?.();
    onMemoryHintClick();
  }

  function mount() {
    if (!mounted) mounted = true;
    const anchorBtn = getElement('btnSessionControls') || null;
    if (anchorBtn && anchorBtn !== boundAnchorBtn) {
      boundAnchorBtn?.removeEventListener?.('click', onAnchorClick);
      boundAnchorBtn = anchorBtn;
      boundAnchorBtn.addEventListener?.('click', onAnchorClick);
    }

    const hintEl = getElement('homeMemoryHint') || null;
    if (hintEl && hintEl !== boundMemoryHint) {
      boundMemoryHint?.removeEventListener?.('click', onMemoryHintClick);
      boundMemoryHint?.removeEventListener?.('keydown', onMemoryHintKeydown);
      boundMemoryHint = hintEl;
      boundMemoryHint.addEventListener?.('click', onMemoryHintClick);
      boundMemoryHint.addEventListener?.('keydown', onMemoryHintKeydown);
    }

    syncAnchorButton();
    syncHomeMemoryHint();
  }

  function close(opts) {
    popover?.close?.(opts);
    syncAnchorButton();
  }

  function back() {
    const handled = Boolean(popover?.back?.());
    syncAnchorButton();
    return handled;
  }

  function isOpen() {
    return Boolean(popover?.isOpen?.());
  }

  function reset() {
    resetGen += 1;
    syncSeq += 1;
    planSeq += 1;
    permSeq += 1;
    tierSeq += 1;

    state.compacting = false;
    state.lastCompactionStatus = null;
    state.lastCompactionReason = null;
    state.lastCompactionMessage = null;
    state.lastCompactionMode = null;
    state.tokensBefore = null;
    state.tokensAfter = null;
    state.contextWindow = null;
    state.contextPercent = null;
    state.contextTokens = null;
    state.contextWindowEstimated = false;

    state.planEnabled = false;
    state.permissionMode = 'auto';
    state.accessMode = 'operate';
    state.defaultMode = null;
    state.allowedModes = null;
    state.locked = false;
    state.loadingModes = false;
    state.savingPlan = false;
    state.savingPermission = false;

    state.serviceTier = null;
    state.serviceTiers = null;
    state.savingTier = false;

    popover?.close?.();
    emitChange();
    syncHomeMemoryHint();
  }

  function dispose() {
    boundAnchorBtn?.removeEventListener?.('click', onAnchorClick);
    boundMemoryHint?.removeEventListener?.('click', onMemoryHintClick);
    boundMemoryHint?.removeEventListener?.('keydown', onMemoryHintKeydown);
    boundAnchorBtn = null;
    boundMemoryHint = null;
    reset();
    mounted = false;
  }

  return {
    mount,
    reset,
    dispose,
    triggerCompact,
    triggerSlash,
    syncModes,
    setPlanMode,
    togglePlanMode,
    setPermissionMode,
    setServiceTier,
    handleEvent,
    syncAnchorButton,
    syncHomeMemoryHint,
    openPopover: () => {
      const p = ensurePopover();
      p.open('chat', getElement('btnSessionControls') || null);
      syncAnchorButton();
    },
    togglePopover: () => onAnchorClick(),
    close,
    back,
    isOpen,
    getState: snapshotState,
    isCompactSlashCommand,
    formatMemoryStatusLabel,
    getDraftMemoryEnabled: (agentId = getAgentId(), boot = getBootstrap()) =>
      getDraftMemoryEnabled(agentId, boot, storage),
    toggleDraftMemoryEnabled: (agentId = getAgentId(), boot = getBootstrap()) =>
      toggleDraftMemoryEnabled(agentId, boot, storage),
  };
}
