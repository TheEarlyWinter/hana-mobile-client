/* web/session-controls-wiring.js — 会话控制与工具审批的零耦合装配层
 *
 * 管什么：
 *  - 将 session-controls.js 与 tool-approval.js 组合为单一窄接口，
 *    让 app.js 与 event-router.js 各自只用约 10 行即可完成接入，不互相耦合；
 *  - 暴露 handleEvent(ev)（供 event-router.js 分派）、tryHandleSlashCommand(text)（供发送前拦截 /compact）、
 *    getDraftMemoryEnabled(agentId)（供新建会话携带 memoryEnabled）、onSessionOpened / onAgentChanged / back / dispose。
 */

import { createAnchoredPopover } from './anchored-popover.js';
import {
  createSessionControls,
  isCompactSlashCommand,
  formatMemoryStatusLabel,
} from './session-controls.js';
import { createToolApprovalController } from './tool-approval.js';

/**
 * @typedef {object} SessionControlsWiringOptions
 * @property {(pathname: string, init?: object) => Promise<any>} api
 * @property {(frame: Record<string, any>) => boolean | void} sendWs
 * @property {() => ({ sessionId?: string|null, path?: string|null, sessionPath?: string|null, agentId?: string|null } | null | undefined)} [getSession]
 * @property {() => (string | null | undefined)} [getAgentId]
 * @property {() => (boolean | null | undefined)} [getMemoryOn]
 * @property {() => any} [getBootstrap]
 * @property {(msg: string, opts?: { level?: 'info'|'error'|string, detail?: string }) => any} [flash]
 * @property {Document} document
 * @property {(id: string) => (HTMLElement | Element | null | undefined)} [getElement]
 * @property {HTMLElement | Element | null} [mount]
 * @property {((session: { sessionId?: string|null, path?: string|null }) => any) | null} [openSession]
 * @property {typeof createAnchoredPopover | any} [anchoredPopover]
 * @property {Storage | null} [storage]
 * @property {number} [dismissDelayMs]
 * @property {((text: string) => boolean) | null} [isKnownSlashCommand]
 * @property {(state: any) => void} [onStateChange]
 */

/**
 * 创建会话控制 + 工具审批的统一装配入口。
 *
 * @param {SessionControlsWiringOptions} options
 */
export function createSessionControlsWiring(options) {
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
    mount: approvalMount = null,
    openSession = null,
    anchoredPopover = createAnchoredPopover,
    storage = null,
    dismissDelayMs = 1200,
    isKnownSlashCommand = null,
    onStateChange = () => {},
  } = options || {};

  if (!doc) throw new TypeError('createSessionControlsWiring requires { document }');
  if (typeof api !== 'function') throw new TypeError('createSessionControlsWiring requires { api }');
  if (typeof sendWs !== 'function') throw new TypeError('createSessionControlsWiring requires { sendWs }');

  const controls = createSessionControls({
    api,
    sendWs,
    getSession,
    getAgentId,
    getMemoryOn,
    getBootstrap,
    flash,
    document: doc,
    getElement,
    anchoredPopover,
    storage,
    onStateChange,
  });

  const approvals = createToolApprovalController({
    api,
    flash,
    mount: approvalMount || doc.body || null,
    document: doc,
    openSession,
    getSession,
    dismissDelayMs,
  });

  /** @type {string | null} */
  let lastSessionKey = null;

  /** @param {any} session */
  function sessionKeyOf(session) {
    if (!session || typeof session !== 'object') return null;
    return session.sessionId || session.path || session.sessionPath || null;
  }

  /**
   * 统一事件分发入口：供 event-router.js 直接调用。
   * 返回 true 表示事件已由本层消费。
   *
   * @param {any} ev
   * @returns {boolean}
   */
  function handleEvent(ev) {
    if (controls.handleEvent(ev)) return true;
    if (approvals.handleEvent(ev)) return true;
    return false;
  }

  /**
   * 若输入为 `/compact` 或已知斜杠命令，立即走 WS 触发并返回 true，阻止当作普通聊天文本发出。
   *
   * @param {unknown} text
   * @returns {boolean}
   */
  function tryHandleSlashCommand(text) {
    if (isCompactSlashCommand(text)) {
      controls.triggerCompact();
      return true;
    }
    if (typeof text === 'string' && typeof isKnownSlashCommand === 'function' && isKnownSlashCommand(text)) {
      controls.triggerSlash(text.trim());
      return true;
    }
    return false;
  }

  /** @param {any} [session] */
  function onSessionOpened(session) {
    const active = session || getSession();
    const nextKey = sessionKeyOf(active);
    if (nextKey !== lastSessionKey) {
      lastSessionKey = nextKey;
      approvals.clear();
      controls.reset();
    }
    void controls.syncModes();
    void approvals.syncPendingDecisions(active);
    controls.syncAnchorButton();
  }

  function onAgentChanged() {
    controls.syncHomeMemoryHint();
  }

  function onBootstrapApplied() {
    controls.syncHomeMemoryHint();
  }

  function mount() {
    controls.mount();
  }

  function back() {
    return controls.back();
  }

  function close() {
    controls.close();
  }

  function clearApprovals() {
    lastSessionKey = null;
    approvals.clear();
  }

  function reset() {
    lastSessionKey = null;
    approvals.clear();
    controls.reset();
  }

  function dispose() {
    controls.dispose();
    approvals.dispose();
    lastSessionKey = null;
  }

  return {
    mount,
    reset,
    dispose,
    handleEvent,
    isCompactSlashCommand,
    tryHandleSlashCommand,
    triggerCompact: controls.triggerCompact,
    triggerSlash: controls.triggerSlash,
    syncModes: controls.syncModes,
    setPlanMode: controls.setPlanMode,
    togglePlanMode: controls.togglePlanMode,
    setPermissionMode: controls.setPermissionMode,
    setServiceTier: controls.setServiceTier,
    getDraftMemoryEnabled: controls.getDraftMemoryEnabled,
    toggleDraftMemoryEnabled: controls.toggleDraftMemoryEnabled,
    formatMemoryStatusLabel,
    onSessionOpened,
    onAgentChanged,
    onBootstrapApplied,
    back,
    close,
    clearApprovals,
    syncPendingDecisions: approvals.syncPendingDecisions,
    dismissConfirmation: approvals.dismissConfirmation,
    controls,
    approvals,
  };
}
