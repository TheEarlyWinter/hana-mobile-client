/* web/tool-approval.js — 会话内待决审批（pending_decision / session_confirmation / node_operation_approval）与扩展授权（tool_grant）卡片控制器
 *
 * 管什么：
 *  - 消费 WS `pending_decision_upserted` / `pending_decision_settled` 与 `content_block` 中的 `session_confirmation`，
 *    以及 `GET /api/pending-decisions` 会话水合快照；
 *  - 通过 POST /api/pending-decisions/:kind/:id/answer 提交 `{ optionId, surface: 'mobile' }`；
 *  - 消费 WS `node_operation_approval` / `node_operation_approval_resolved`，支持通过
 *    POST /api/node-operation-approvals/:confirmId 提交拒绝或（接入签名回调时）签名批准；
 *  - 消费 `block.type === 'tool_grant'`，展示连接器与工具清单并支持通过
 *    POST /api/mcp/session-permissions `{ sessionId, capability }` 授权或优雅降级。
 *
 * 安全约定：全部文本一律通过 textContent 写入 DOM，绝不拼 innerHTML；参数 JSON 格式化带循环引用与长度上限保护。
 */

const MAX_PARAMS_LENGTH = 4096;

const KIND_LABELS = {
  tool_approval: '工具执行确认',
  tool_action_approval: '工具执行确认',
  auto_review_escalation: '自动审查复核',
  computer_app_approval: '桌面应用操作确认',
  session_folders: '目录访问授权',
  permission_grant: '权限授权请求',
  card_capability: '卡片能力授权',
  mcp_elicitation: '扩展表单输入',
  plugin_elicitation: '插件信息确认',
  external_agent_permission: '外部助手权限确认',
  external_agent_elicitation: '外部助手信息确认',
  external_agent_link: '外部助手连接确认',
  repository_access: '仓库访问确认',
  execution_location: '执行位置确认',
  session_chain_renew: '跨会话接力确认',
  app_skill_customization: '技能定制确认',
  settings: '设置变更确认',
  node_operation_approval: '节点操作批准',
};

const SEVERITY_LABELS = {
  high: '高风险',
  critical: '高风险',
  danger: '高风险',
  elevated: '需注意',
  warning: '需注意',
  medium: '需注意',
};

/**
 * 将旧版 `session_confirmation.kind` 映射为 `pending_decision` 路由使用的 kind。
 *
 * @param {unknown} kind
 * @param {unknown} [reviewNote]
 * @returns {string}
 */
export function mapLegacyConfirmationKind(kind, reviewNote = null) {
  const raw = typeof kind === 'string' ? kind.trim() : '';
  if (!raw) return 'tool_approval';
  if (raw === 'tool_action_approval') {
    const note = /** @type {Record<string, any> | null} */ (reviewNote && typeof reviewNote === 'object' ? reviewNote : null);
    const hasReview = typeof reviewNote === 'string'
      ? Boolean(reviewNote.trim())
      : Boolean(note && (note.reasonCode || note.summary || note.reviewer));
    return hasReview ? 'auto_review_escalation' : 'tool_approval';
  }
  if (raw === 'card-host') return 'card_capability';
  return raw;
}

/**
 * 格式化审批审查附注（兼容字符串与 `{ summary, reviewer, reasonCode, risk }` 对象）。
 *
 * @param {unknown} note
 * @returns {string}
 */
function formatReviewNote(note) {
  if (typeof note === 'string') return note.trim();
  if (!note || typeof note !== 'object' || Array.isArray(note)) return '';
  const obj = /** @type {Record<string, any>} */ (note);
  const parts = [];
  if (typeof obj.summary === 'string' && obj.summary.trim()) parts.push(obj.summary.trim());
  if (typeof obj.reviewer === 'string' && obj.reviewer.trim()) parts.push(`审核: ${obj.reviewer.trim()}`);
  if (typeof obj.reasonCode === 'string' && obj.reasonCode.trim()) parts.push(`原因: ${obj.reasonCode.trim()}`);
  return parts.join(' · ');
}

/**
 * 安全序列化工具参数或详情（防御循环引用与超大载荷）。
 *
 * @param {any} value
 * @returns {string}
 */
export function formatApprovalParams(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') {
    return value.length > MAX_PARAMS_LENGTH
      ? value.slice(0, MAX_PARAMS_LENGTH - 16) + '\n... (truncated)'
      : value;
  }
  try {
    const seen = new WeakSet();
    const json = JSON.stringify(value, (_k, v) => {
      if (typeof v === 'object' && v !== null) {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    }, 2);
    if (!json || json === '{}' || json === '[]') return '';
    return json.length > MAX_PARAMS_LENGTH
      ? json.slice(0, MAX_PARAMS_LENGTH - 16) + '\n... (truncated)'
      : json;
  } catch (err) {
    return `[无法序列化参数: ${err instanceof Error ? err.message : String(err)}]`;
  }
}

/**
 * @typedef {object} ToolApprovalOptions
 * @property {(pathname: string, init?: object) => Promise<any>} api
 * @property {(msg: string, opts?: { level?: 'info'|'error'|string, detail?: string }) => any} [flash]
 * @property {HTMLElement | Element | null} [mount]
 * @property {Document} document
 * @property {((session: { sessionId?: string|null, path?: string|null }) => any) | null} [openSession]
 * @property {() => ({ sessionId?: string|null, path?: string|null, sessionPath?: string|null } | null | undefined)} [getSession]
 * @property {((approval: any, block: any) => Promise<any>) | null} [signNodeApproval]
 * @property {number} [dismissDelayMs]
 * @property {(info: { confirmId: string, action: string, remote: boolean }) => void} [onResolved]
 */

/**
 * 创建工具审批与授权卡片控制器。
 *
 * @param {ToolApprovalOptions} options
 */
export function createToolApprovalController(options) {
  const {
    api,
    flash = () => {},
    mount = null,
    document: doc,
    openSession = null,
    getSession = () => null,
    signNodeApproval = null,
    dismissDelayMs = 1200,
    onResolved = () => {},
  } = options || {};

  if (!doc) throw new TypeError('createToolApprovalController requires { document }');
  if (typeof api !== 'function') throw new TypeError('createToolApprovalController requires { api }');

  /** @type {HTMLElement | null} */
  let hostEl = null;

  let clearGen = 0;
  let syncSeq = 0;

  /**
   * @typedef {object} ConfirmationEntry
   * @property {string} confirmId
   * @property {'pending_decision' | 'node_operation_approval'} transport
   * @property {string} decisionKind
   * @property {string | null} nodeId
   * @property {HTMLElement} card
   * @property {HTMLButtonElement[]} buttons
   * @property {HTMLButtonElement | null} confirmBtn
   * @property {HTMLButtonElement | null} rejectBtn
   * @property {HTMLElement} statusEl
   * @property {boolean} inFlight
   * @property {boolean} resolved
   * @property {ReturnType<typeof setTimeout> | null} dismissTimer
   */

  /** @type {Map<string, ConfirmationEntry>} */
  const confirmations = new Map();

  /** @type {Map<string, HTMLElement>} */
  const grants = new Map();

  /** @param {string} tag @param {string} [cls] @param {string} [text] */
  function el(tag, cls, text) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function ensureHost() {
    if (hostEl) return hostEl;
    const targetMount = mount || doc.body || doc.documentElement;
    if (!targetMount) return null;
    hostEl = el('div', 'tool-approval-stack');
    hostEl.setAttribute('aria-live', 'polite');
    targetMount.appendChild(hostEl);
    return hostEl;
  }

  function syncHostVisibility() {
    if (!hostEl) return;
    const hasCards = confirmations.size > 0 || grants.size > 0;
    hostEl.hidden = !hasCards;
  }

  /** @param {string} confirmId */
  function removeConfirmation(confirmId) {
    const entry = confirmations.get(confirmId);
    if (!entry) return;
    if (entry.dismissTimer !== null) {
      clearTimeout(entry.dismissTimer);
      entry.dismissTimer = null;
    }
    confirmations.delete(confirmId);
    if (entry.card.parentNode) {
      entry.card.parentNode.removeChild(entry.card);
    }
    syncHostVisibility();
  }

  /**
   * @param {string} confirmId
   * @param {string} action
   * @param {{ remote?: boolean, statusText?: string }} [opts]
   */
  function markConfirmationResolved(confirmId, action, opts = {}) {
    const entry = confirmations.get(confirmId);
    if (!entry) return false;
    const remote = Boolean(opts.remote);
    if (entry.resolved && remote) {
      return true;
    }
    const normalizedAction = action === 'confirmed' ? 'confirmed' : 'rejected';
    entry.inFlight = false;
    entry.resolved = true;
    for (const btn of entry.buttons) {
      btn.disabled = true;
    }
    entry.card.classList?.remove('is-busy');
    entry.card.classList?.add('is-resolved', normalizedAction === 'confirmed' ? 'is-confirmed' : 'is-rejected');

    const defaultLabel = remote
      ? (normalizedAction === 'confirmed' ? '已在其他端允许' : '已在其他端拒绝')
      : (normalizedAction === 'confirmed' ? '已允许' : '已拒绝');
    entry.statusEl.textContent = opts.statusText || defaultLabel;
    entry.statusEl.hidden = false;

    try {
      onResolved({ confirmId, action: normalizedAction, remote });
    } catch {
      // 回调异常不影响收起
    }

    if (entry.dismissTimer !== null) clearTimeout(entry.dismissTimer);
    if (dismissDelayMs <= 0) {
      removeConfirmation(confirmId);
    } else {
      entry.dismissTimer = setTimeout(() => removeConfirmation(confirmId), dismissDelayMs);
    }
    return true;
  }

  /** @param {ConfirmationEntry} entry @param {boolean} busy */
  function setEntryButtonsBusy(entry, busy) {
    for (const btn of entry.buttons) {
      if (busy) {
        btn.disabled = true;
      } else {
        btn.disabled = btn.getAttribute('data-locked') === '1';
      }
    }
  }

  /** @param {any} err */
  function extractErrStatus(err) {
    return typeof err === 'object' && err && 'status' in err && Number.isFinite(Number(err.status))
      ? Number(err.status)
      : null;
  }

  /**
   * @param {string} confirmId
   * @param {{ id: string, role?: string, label?: string }} option
   */
  async function submitPendingDecision(confirmId, option) {
    const entry = confirmations.get(confirmId);
    if (!entry || entry.inFlight || entry.resolved) return false;

    const isDeny = option.role === 'deny' || option.id === 'deny' || option.id === 'deny_always' || option.id === 'rejected';
    const resolvedAction = isDeny ? 'rejected' : 'confirmed';

    entry.inFlight = true;
    setEntryButtonsBusy(entry, true);
    entry.card.classList?.add('is-busy');
    entry.statusEl.textContent = isDeny ? '正在拒绝…' : '正在允许…';
    entry.statusEl.hidden = false;

    const query = entry.nodeId ? `?nodeId=${encodeURIComponent(entry.nodeId)}` : '';
    const pathname = `/api/pending-decisions/${encodeURIComponent(entry.decisionKind)}/${encodeURIComponent(confirmId)}/answer${query}`;

    try {
      const res = await api(pathname, {
        method: 'POST',
        body: JSON.stringify({ optionId: option.id, surface: 'mobile' }),
      });
      if (res && typeof res === 'object' && res.ok === false) {
        const err = /** @type {any} */ (new Error(res.message || res.error || '审批提交失败'));
        if (res.status !== undefined) err.status = res.status;
        throw err;
      }
      markConfirmationResolved(confirmId, resolvedAction, { remote: false });
      return true;
    } catch (err) {
      const status = extractErrStatus(err);
      if (status === 410) {
        markConfirmationResolved(confirmId, 'rejected', { remote: true, statusText: '该确认已过期' });
        return false;
      }
      if (status === 404 || status === 409) {
        markConfirmationResolved(confirmId, resolvedAction, { remote: true, statusText: '该确认已处理或已过期' });
        return false;
      }
      entry.inFlight = false;
      setEntryButtonsBusy(entry, false);
      entry.card.classList?.remove('is-busy');
      entry.statusEl.textContent = '提交失败，请重试';
      entry.statusEl.hidden = false;
      flash('提交审批结果失败：' + (err instanceof Error ? err.message : String(err)), { level: 'error' });
      return false;
    }
  }

  /**
   * @param {string} confirmId
   * @param {'confirmed'|'rejected'} action
   * @param {any} [block]
   */
  async function submitNodeOperationApproval(confirmId, action, block = null) {
    const entry = confirmations.get(confirmId);
    if (!entry || entry.inFlight || entry.resolved) return false;

    let bodyPayload;
    if (action === 'confirmed') {
      if (typeof signNodeApproval !== 'function') {
        entry.statusEl.textContent = '网页端暂不支持节点签名批准，请前往已配对设备操作';
        entry.statusEl.hidden = false;
        return false;
      }
      entry.inFlight = true;
      setEntryButtonsBusy(entry, true);
      entry.card.classList?.add('is-busy');
      entry.statusEl.textContent = '正在签名并提交…';
      entry.statusEl.hidden = false;
      try {
        const signed = await signNodeApproval(block?.payload?.approval ?? null, block);
        if (!signed || typeof signed !== 'object') {
          throw new Error('节点审批签名无效');
        }
        bodyPayload = { action: 'confirmed', value: { approval: signed } };
      } catch (err) {
        entry.inFlight = false;
        setEntryButtonsBusy(entry, false);
        entry.card.classList?.remove('is-busy');
        entry.statusEl.textContent = '签名失败，请重试';
        entry.statusEl.hidden = false;
        flash('节点审批签名失败：' + (err instanceof Error ? err.message : String(err)), { level: 'error' });
        return false;
      }
    } else {
      entry.inFlight = true;
      setEntryButtonsBusy(entry, true);
      entry.card.classList?.add('is-busy');
      entry.statusEl.textContent = '正在拒绝…';
      entry.statusEl.hidden = false;
      bodyPayload = { action: 'rejected' };
    }

    try {
      const res = await api(`/api/node-operation-approvals/${encodeURIComponent(confirmId)}`, {
        method: 'POST',
        body: JSON.stringify(bodyPayload),
      });
      if (res && typeof res === 'object' && res.ok === false) {
        const err = /** @type {any} */ (new Error(res.message || res.error || '节点审批提交失败'));
        if (res.status !== undefined) err.status = res.status;
        throw err;
      }
      markConfirmationResolved(confirmId, action, { remote: false });
      return true;
    } catch (err) {
      const status = extractErrStatus(err);
      if (status === 410) {
        markConfirmationResolved(confirmId, 'rejected', { remote: true, statusText: '该确认已过期' });
        return false;
      }
      if (status === 404 || status === 409) {
        markConfirmationResolved(confirmId, action, { remote: true, statusText: '该确认已处理或已过期' });
        return false;
      }
      entry.inFlight = false;
      setEntryButtonsBusy(entry, false);
      entry.card.classList?.remove('is-busy');
      entry.statusEl.textContent = '提交失败，请重试';
      entry.statusEl.hidden = false;
      flash('提交节点审批结果失败：' + (err instanceof Error ? err.message : String(err)), { level: 'error' });
      return false;
    }
  }

  /**
   * 若待确认不属于当前打开的会话且提供了 openSession，附加「前往会话」跳转按钮。
   *
   * @param {HTMLElement} actionsRow
   * @param {string} targetSessionId
   * @param {string} targetSessionPath
   */
  function maybeAppendJumpButton(actionsRow, targetSessionId, targetSessionPath) {
    const currentSession = getSession();
    const sameSession = !targetSessionId && !targetSessionPath
      ? true
      : (Boolean(targetSessionId && currentSession?.sessionId === targetSessionId)
        || Boolean(targetSessionPath && (currentSession?.path === targetSessionPath || currentSession?.sessionPath === targetSessionPath)));

    if (!sameSession && typeof openSession === 'function') {
      const jumpBtn = /** @type {HTMLButtonElement} */ (el('button', 'ta-btn ta-btn-link', '前往会话'));
      jumpBtn.type = 'button';
      jumpBtn.addEventListener('click', () => {
        void openSession({ sessionId: targetSessionId || null, path: targetSessionPath || null });
      });
      actionsRow.appendChild(jumpBtn);
    }
  }

  /**
   * @param {string} confirmId
   * @param {{ decision?: any, status?: string, settlement?: any }} payload
   */
  function settlePendingDecision(confirmId, payload) {
    const entry = confirmations.get(confirmId);
    if (!entry) return false;
    const status = payload.decision?.status || payload.status || payload.settlement?.status || '';
    const resolution = payload.decision?.resolution || null;
    if (status === 'expired' || payload.settlement?.outcome === 'timeout' || resolution?.outcome === 'timeout') {
      return markConfirmationResolved(confirmId, 'rejected', { remote: true, statusText: '该确认已过期' });
    }
    if (status === 'cancelled' || payload.settlement?.outcome === 'aborted' || resolution?.outcome === 'aborted') {
      return markConfirmationResolved(confirmId, 'rejected', { remote: true, statusText: '该确认已取消' });
    }
    const decisionOutcome = resolution?.decision
      || (payload.settlement?.outcome === 'confirmed' ? 'approve' : payload.settlement?.outcome === 'rejected' ? 'deny' : '');
    const action = decisionOutcome === 'approve' ? 'confirmed' : 'rejected';
    return markConfirmationResolved(confirmId, action, { remote: true });
  }

  /**
   * 渲染 `1.6.2-beta` 统一待决事项卡片（PendingDecision）。
   *
   * @param {any} decision
   * @param {any} [envelope]
   */
  function renderPendingDecision(decision, envelope = null) {
    if (!decision || typeof decision !== 'object') return false;
    const confirmId = typeof decision.id === 'string' ? decision.id.trim() : '';
    const decisionKind = typeof decision.kind === 'string' ? decision.kind.trim() : '';
    if (!confirmId || !decisionKind) return false;

    const status = typeof decision.status === 'string' ? decision.status : 'pending';
    if (status !== 'pending') {
      if (confirmations.has(confirmId)) {
        settlePendingDecision(confirmId, { decision, status });
      }
      return true;
    }

    const existing = confirmations.get(confirmId);
    if (existing) {
      if (existing.inFlight || existing.resolved) return true;
      removeConfirmation(confirmId);
    }

    const host = ensureHost();
    if (!host) return false;

    const card = /** @type {HTMLElement} */ (el('section', 'ta-card ta-confirmation-card'));
    card.setAttribute('role', 'region');
    card.setAttribute('data-confirm-id', confirmId);
    card.setAttribute('data-kind', decisionKind);
    card.setAttribute('data-decision-kind', decisionKind);

    const head = el('div', 'ta-head');
    head.appendChild(el('span', 'ta-kind-badge', KIND_LABELS[decisionKind] || '操作确认'));
    const risk = typeof decision.risk === 'string' ? decision.risk.toLowerCase() : '';
    if (risk && SEVERITY_LABELS[risk]) {
      head.appendChild(el('span', `ta-severity-badge is-${risk}`, SEVERITY_LABELS[risk]));
    }
    card.appendChild(head);

    const titleText = (typeof decision.header?.title === 'string' && decision.header.title.trim())
      || (typeof decision.requester?.label === 'string' && decision.requester.label.trim())
      || '需要确认操作';
    card.appendChild(el('h4', 'ta-title', titleText));

    const summaryText = typeof decision.header?.summary === 'string' ? decision.header.summary.trim() : '';
    const contentText = decision.content?.type === 'text' && typeof decision.content.text === 'string'
      ? decision.content.text.trim()
      : '';
    if (summaryText) {
      card.appendChild(el('p', 'ta-body', summaryText));
    }
    if (contentText && contentText !== summaryText && contentText !== titleText) {
      card.appendChild(el('p', 'ta-body', contentText));
    }

    const reqLabel = typeof decision.requester?.label === 'string' ? decision.requester.label.trim() : '';
    const mcpArgs = typeof decision.requester?.mcp?.argsSummary === 'string'
      ? decision.requester.mcp.argsSummary.trim()
      : '';
    if (reqLabel || mcpArgs) {
      const subjectBox = el('div', 'ta-subject');
      if (reqLabel) subjectBox.appendChild(el('div', 'ta-subject-label', reqLabel));
      if (mcpArgs && mcpArgs !== summaryText) subjectBox.appendChild(el('div', 'ta-subject-detail', mcpArgs));
      card.appendChild(subjectBox);
    }

    const reviewText = formatReviewNote(decision.reviewNote);
    if (reviewText) {
      card.appendChild(el('div', 'ta-review-note', reviewText));
    }

    const schema = decision.content?.type === 'form' ? decision.content.schema : null;
    const isFormWithInputs = decision.content?.type === 'form' && Boolean(
      (schema?.properties && typeof schema.properties === 'object' && Object.keys(schema.properties).length > 0)
      || (Array.isArray(schema?.required) && schema.required.length > 0),
    );
    if (isFormWithInputs) {
      card.appendChild(el('div', 'ta-review-note', '此确认需要填写表单，请在桌面端完成或在此拒绝'));
    }

    const statusEl = /** @type {HTMLElement} */ (el('div', 'ta-status'));
    statusEl.hidden = true;
    card.appendChild(statusEl);

    const actionsRow = el('div', 'ta-actions');
    const targetSessionId = (typeof decision.origin?.localOriginSessionId === 'string' && decision.origin.localOriginSessionId)
      || (typeof decision.origin?.sessionId === 'string' && decision.origin.sessionId)
      || (typeof envelope?.sessionId === 'string' ? envelope.sessionId : '');
    const targetSessionPath = typeof envelope?.sessionPath === 'string' ? envelope.sessionPath : '';
    maybeAppendJumpButton(actionsRow, targetSessionId, targetSessionPath);

    const rawOptions = Array.isArray(decision.options) && decision.options.length > 0
      ? decision.options
      : [
          { id: 'deny', label: '拒绝', role: 'deny' },
          { id: 'approve', label: '允许', role: 'approve' },
        ];
    const denyOpts = rawOptions.filter((/** @type {any} */ o) => o && typeof o.id === 'string' && o.role === 'deny');
    const approveOpts = rawOptions.filter((/** @type {any} */ o) => o && typeof o.id === 'string' && o.role !== 'deny');
    const orderedOpts = [...denyOpts, ...approveOpts];

    /** @type {HTMLButtonElement[]} */
    const buttons = [];
    /** @type {HTMLButtonElement | null} */
    let confirmBtn = null;
    /** @type {HTMLButtonElement | null} */
    let rejectBtn = null;

    for (const opt of orderedOpts) {
      const isDeny = opt.role === 'deny';
      const label = typeof opt.label === 'string' && opt.label.trim() ? opt.label.trim() : (isDeny ? '拒绝' : '允许');
      const btn = /** @type {HTMLButtonElement} */ (el('button', `ta-btn ${isDeny ? 'ta-btn-reject' : 'ta-btn-confirm'}`, label));
      btn.type = 'button';
      btn.setAttribute('data-option-id', opt.id);
      btn.setAttribute('data-action', isDeny ? 'reject' : 'confirm');
      if (isFormWithInputs && !isDeny) {
        btn.disabled = true;
        btn.setAttribute('data-locked', '1');
      }
      btn.addEventListener('click', () => {
        void submitPendingDecision(confirmId, opt);
      });
      actionsRow.appendChild(btn);
      buttons.push(btn);
      if (isDeny && !rejectBtn) rejectBtn = btn;
      if (!isDeny && !confirmBtn) confirmBtn = btn;
    }

    card.appendChild(actionsRow);
    host.appendChild(card);

    const nodeId = typeof decision.origin?.nodeId === 'string' && decision.origin.nodeId.trim()
      ? decision.origin.nodeId.trim()
      : null;

    confirmations.set(confirmId, {
      confirmId,
      transport: 'pending_decision',
      decisionKind,
      nodeId,
      card,
      buttons,
      confirmBtn,
      rejectBtn,
      statusEl,
      inFlight: false,
      resolved: false,
      dismissTimer: null,
    });
    syncHostVisibility();
    return true;
  }

  /**
   * 渲染 `session_confirmation` 审批卡片（映射至 `/api/pending-decisions/:kind/:id/answer`）。
   *
   * @param {any} block
   * @param {any} [envelope]
   */
  function renderSessionConfirmation(block, envelope = null) {
    if (!block || typeof block !== 'object') return false;
    const confirmId = typeof block.confirmId === 'string' ? block.confirmId.trim() : '';
    if (!confirmId) return false;

    const status = typeof block.status === 'string' ? block.status : 'pending';
    if (status !== 'pending') {
      if (confirmations.has(confirmId)) {
        markConfirmationResolved(confirmId, status === 'confirmed' ? 'confirmed' : 'rejected', { remote: true });
      }
      return true;
    }

    const existing = confirmations.get(confirmId);
    if (existing) {
      if (existing.inFlight || existing.resolved) return true;
      removeConfirmation(confirmId);
    }

    const host = ensureHost();
    if (!host) return false;

    const decisionKind = mapLegacyConfirmationKind(block.kind, block.reviewNote);

    const card = /** @type {HTMLElement} */ (el('section', 'ta-card ta-confirmation-card'));
    card.setAttribute('role', 'region');
    card.setAttribute('data-confirm-id', confirmId);
    card.setAttribute('data-decision-kind', decisionKind);
    if (typeof block.kind === 'string' && block.kind) {
      card.setAttribute('data-kind', block.kind);
    }

    const head = el('div', 'ta-head');
    const kindText = (typeof block.kind === 'string' && KIND_LABELS[block.kind])
      || KIND_LABELS[decisionKind]
      || '操作确认';
    head.appendChild(el('span', 'ta-kind-badge', kindText));
    const sev = typeof block.severity === 'string' ? block.severity.toLowerCase() : '';
    if (sev && SEVERITY_LABELS[sev]) {
      const sevBadge = el('span', `ta-severity-badge is-${sev}`, SEVERITY_LABELS[sev]);
      head.appendChild(sevBadge);
    }
    card.appendChild(head);

    const title = el('h4', 'ta-title', typeof block.title === 'string' && block.title.trim() ? block.title : '需要确认操作');
    card.appendChild(title);

    if (typeof block.body === 'string' && block.body.trim()) {
      card.appendChild(el('p', 'ta-body', block.body));
    }

    const subjectLabel = typeof block.subject?.label === 'string' ? block.subject.label.trim() : '';
    const subjectDetail = typeof block.subject?.detail === 'string' ? block.subject.detail.trim() : '';
    if (subjectLabel || subjectDetail) {
      const subjectBox = el('div', 'ta-subject');
      if (subjectLabel) subjectBox.appendChild(el('div', 'ta-subject-label', subjectLabel));
      if (subjectDetail) subjectBox.appendChild(el('div', 'ta-subject-detail', subjectDetail));
      card.appendChild(subjectBox);
    }

    const toolName = typeof block.payload?.toolName === 'string' ? block.payload.toolName.trim() : '';
    const paramsText = formatApprovalParams(block.payload?.params);
    if (toolName || paramsText) {
      const payloadBox = el('div', 'ta-payload');
      if (toolName) {
        const toolLine = el('div', 'ta-tool-name');
        toolLine.appendChild(el('span', 'ta-tool-key', '工具'));
        toolLine.appendChild(el('code', 'ta-tool-val', toolName));
        payloadBox.appendChild(toolLine);
      }
      if (paramsText) {
        payloadBox.appendChild(el('pre', 'ta-params', paramsText));
      }
      card.appendChild(payloadBox);
    }

    const reviewText = formatReviewNote(block.reviewNote);
    if (reviewText) {
      card.appendChild(el('div', 'ta-review-note', reviewText));
    }

    const statusEl = /** @type {HTMLElement} */ (el('div', 'ta-status'));
    statusEl.hidden = true;
    card.appendChild(statusEl);

    const actionsRow = el('div', 'ta-actions');
    const targetSessionId = typeof block.sessionId === 'string' ? block.sessionId : (typeof envelope?.sessionId === 'string' ? envelope.sessionId : '');
    const targetSessionPath = typeof block.sessionPath === 'string' ? block.sessionPath : (typeof envelope?.sessionPath === 'string' ? envelope.sessionPath : '');
    maybeAppendJumpButton(actionsRow, targetSessionId, targetSessionPath);

    const rejectLabel = typeof block.actions?.rejectLabel === 'string' && block.actions.rejectLabel.trim()
      ? block.actions.rejectLabel
      : '拒绝';
    const confirmLabel = typeof block.actions?.confirmLabel === 'string' && block.actions.confirmLabel.trim()
      ? block.actions.confirmLabel
      : '允许';

    const rejectBtn = /** @type {HTMLButtonElement} */ (el('button', 'ta-btn ta-btn-reject', rejectLabel));
    rejectBtn.type = 'button';
    rejectBtn.setAttribute('data-action', 'reject');
    rejectBtn.setAttribute('data-option-id', 'deny');

    const confirmBtn = /** @type {HTMLButtonElement} */ (el('button', 'ta-btn ta-btn-confirm', confirmLabel));
    confirmBtn.type = 'button';
    confirmBtn.setAttribute('data-action', 'confirm');
    confirmBtn.setAttribute('data-option-id', 'approve');

    rejectBtn.addEventListener('click', () => {
      void submitPendingDecision(confirmId, { id: 'deny', role: 'deny', label: rejectLabel });
    });
    confirmBtn.addEventListener('click', () => {
      void submitPendingDecision(confirmId, { id: 'approve', role: 'approve', label: confirmLabel });
    });

    actionsRow.appendChild(rejectBtn);
    actionsRow.appendChild(confirmBtn);
    card.appendChild(actionsRow);

    host.appendChild(card);
    confirmations.set(confirmId, {
      confirmId,
      transport: 'pending_decision',
      decisionKind,
      nodeId: null,
      card,
      buttons: [rejectBtn, confirmBtn],
      confirmBtn,
      rejectBtn,
      statusEl,
      inFlight: false,
      resolved: false,
      dismissTimer: null,
    });
    syncHostVisibility();
    return true;
  }

  /**
   * 渲染节点操作批准卡片（`node_operation_approval`）。
   *
   * @param {any} block
   * @param {any} [envelope]
   */
  function renderNodeOperationApproval(block, envelope = null) {
    if (!block || typeof block !== 'object') return false;
    const confirmId = typeof block.confirmId === 'string' ? block.confirmId.trim() : '';
    if (!confirmId) return false;

    const status = typeof block.status === 'string' ? block.status : 'pending';
    if (status !== 'pending') {
      if (confirmations.has(confirmId)) {
        markConfirmationResolved(confirmId, status === 'confirmed' ? 'confirmed' : 'rejected', { remote: true });
      }
      return true;
    }

    const existing = confirmations.get(confirmId);
    if (existing) {
      if (existing.inFlight || existing.resolved) return true;
      removeConfirmation(confirmId);
    }

    const host = ensureHost();
    if (!host) return false;

    const card = /** @type {HTMLElement} */ (el('section', 'ta-card ta-confirmation-card'));
    card.setAttribute('role', 'region');
    card.setAttribute('data-confirm-id', confirmId);
    card.setAttribute('data-kind', 'node_operation_approval');

    const head = el('div', 'ta-head');
    head.appendChild(el('span', 'ta-kind-badge', KIND_LABELS.node_operation_approval));
    const sev = typeof block.severity === 'string' ? block.severity.toLowerCase() : 'elevated';
    if (sev && SEVERITY_LABELS[sev]) {
      head.appendChild(el('span', `ta-severity-badge is-${sev}`, SEVERITY_LABELS[sev]));
    }
    card.appendChild(head);

    const titleText = typeof block.title === 'string' && block.title.trim() ? block.title : '节点操作批准';
    card.appendChild(el('h4', 'ta-title', titleText));

    if (typeof block.body === 'string' && block.body.trim()) {
      card.appendChild(el('p', 'ta-body', block.body));
    }

    const subjectLabel = typeof block.subject?.label === 'string' ? block.subject.label.trim() : '';
    const subjectDetail = typeof block.subject?.detail === 'string' ? block.subject.detail.trim() : '';
    if (subjectLabel || subjectDetail) {
      const subjectBox = el('div', 'ta-subject');
      if (subjectLabel) subjectBox.appendChild(el('div', 'ta-subject-label', subjectLabel));
      if (subjectDetail) subjectBox.appendChild(el('div', 'ta-subject-detail', subjectDetail));
      card.appendChild(subjectBox);
    }

    const canSignApprove = typeof signNodeApproval === 'function';
    if (!canSignApprove) {
      card.appendChild(el('div', 'ta-review-note', '网页端暂不支持节点密钥签名批准，可在此拒绝或前往已配对设备批准'));
    }

    const statusEl = /** @type {HTMLElement} */ (el('div', 'ta-status'));
    statusEl.hidden = true;
    card.appendChild(statusEl);

    const actionsRow = el('div', 'ta-actions');
    const targetSessionId = typeof block.sessionId === 'string' ? block.sessionId : (typeof envelope?.sessionId === 'string' ? envelope.sessionId : '');
    const targetSessionPath = typeof block.sessionPath === 'string' ? block.sessionPath : (typeof envelope?.sessionPath === 'string' ? envelope.sessionPath : '');
    maybeAppendJumpButton(actionsRow, targetSessionId, targetSessionPath);

    const rejectLabel = typeof block.actions?.rejectLabel === 'string' && block.actions.rejectLabel.trim()
      ? block.actions.rejectLabel
      : '拒绝';
    const confirmLabel = typeof block.actions?.confirmLabel === 'string' && block.actions.confirmLabel.trim()
      ? block.actions.confirmLabel
      : '允许';

    const rejectBtn = /** @type {HTMLButtonElement} */ (el('button', 'ta-btn ta-btn-reject', rejectLabel));
    rejectBtn.type = 'button';
    rejectBtn.setAttribute('data-action', 'reject');

    const confirmBtn = /** @type {HTMLButtonElement} */ (el('button', 'ta-btn ta-btn-confirm', confirmLabel));
    confirmBtn.type = 'button';
    confirmBtn.setAttribute('data-action', 'confirm');
    if (!canSignApprove) {
      confirmBtn.disabled = true;
      confirmBtn.setAttribute('data-locked', '1');
      confirmBtn.setAttribute('title', '需要已配对设备签名批准');
    }

    rejectBtn.addEventListener('click', () => {
      void submitNodeOperationApproval(confirmId, 'rejected', block);
    });
    confirmBtn.addEventListener('click', () => {
      void submitNodeOperationApproval(confirmId, 'confirmed', block);
    });

    actionsRow.appendChild(rejectBtn);
    actionsRow.appendChild(confirmBtn);
    card.appendChild(actionsRow);

    host.appendChild(card);
    confirmations.set(confirmId, {
      confirmId,
      transport: 'node_operation_approval',
      decisionKind: 'node_operation_approval',
      nodeId: null,
      card,
      buttons: [rejectBtn, confirmBtn],
      confirmBtn,
      rejectBtn,
      statusEl,
      inFlight: false,
      resolved: false,
      dismissTimer: null,
    });
    syncHostVisibility();
    return true;
  }

  /**
   * 渲染 `tool_grant` 扩展授权卡片。
   *
   * @param {any} block
   */
  function renderToolGrant(block) {
    if (!block || typeof block !== 'object') return false;
    const grant = (block.grant && typeof block.grant === 'object') ? block.grant : block;
    const connectorId = typeof grant.connectorId === 'string' ? grant.connectorId.trim() : '';
    const connectorName = typeof grant.connectorName === 'string' && grant.connectorName.trim()
      ? grant.connectorName.trim()
      : (connectorId || '扩展工具');
    const grantKey = typeof block.grantId === 'string' && block.grantId
      ? block.grantId
      : `grant:${connectorId || connectorName}`;

    if (grants.has(grantKey)) {
      const prev = grants.get(grantKey);
      prev?.parentNode?.removeChild(prev);
      grants.delete(grantKey);
    }

    const host = ensureHost();
    if (!host) return false;

    const card = /** @type {HTMLElement} */ (el('section', 'ta-card ta-grant-card'));
    card.setAttribute('data-grant-id', grantKey);

    const head = el('div', 'ta-head');
    head.appendChild(el('span', 'ta-kind-badge', '扩展权限请求'));
    card.appendChild(head);

    card.appendChild(el('h4', 'ta-title', `${connectorName} 请求工具权限`));

    const tools = Array.isArray(grant.tools) ? grant.tools : [];
    if (tools.length > 0) {
      const list = el('ul', 'ta-grant-tools');
      for (const tool of tools) {
        if (!tool || typeof tool !== 'object') continue;
        const li = el('li', 'ta-grant-tool-item');
        const nameText = typeof tool.title === 'string' && tool.title.trim()
          ? tool.title.trim()
          : (typeof tool.name === 'string' ? tool.name : '未命名工具');
        li.appendChild(el('div', 'ta-grant-tool-name', nameText));
        if (typeof tool.description === 'string' && tool.description.trim()) {
          li.appendChild(el('div', 'ta-grant-tool-desc', tool.description.trim()));
        }
        list.appendChild(li);
      }
      card.appendChild(list);
    }

    const statusEl = /** @type {HTMLElement} */ (el('div', 'ta-status'));
    const alreadyGranted = grant.granted === true;
    const alreadyDenied = grant.denied === true;
    if (alreadyGranted) {
      statusEl.textContent = '已授权本会话使用';
      statusEl.hidden = false;
    } else if (alreadyDenied) {
      statusEl.textContent = '已拒绝授权';
      statusEl.hidden = false;
    } else {
      statusEl.hidden = true;
    }
    card.appendChild(statusEl);

    if (!alreadyGranted && !alreadyDenied) {
      const actionsRow = el('div', 'ta-actions');
      const dismissBtn = /** @type {HTMLButtonElement} */ (el('button', 'ta-btn ta-btn-reject', '暂不授权'));
      dismissBtn.type = 'button';
      dismissBtn.setAttribute('data-action', 'dismiss-grant');

      const allowBtn = /** @type {HTMLButtonElement} */ (el('button', 'ta-btn ta-btn-confirm', '本会话允许'));
      allowBtn.type = 'button';
      allowBtn.setAttribute('data-action', 'allow-grant');

      dismissBtn.addEventListener('click', () => {
        grants.delete(grantKey);
        if (card.parentNode) card.parentNode.removeChild(card);
        syncHostVisibility();
      });

      allowBtn.addEventListener('click', async () => {
        const activeSession = getSession();
        const sessionId = (typeof block.sessionId === 'string' && block.sessionId.trim())
          || (typeof grant.sessionId === 'string' && grant.sessionId.trim())
          || (typeof activeSession?.sessionId === 'string' && activeSession.sessionId.trim())
          || '';
        const capability = (typeof grant.capability === 'string' && grant.capability.trim())
          || connectorId
          || connectorName;

        if (!sessionId || !capability) {
          statusEl.textContent = '缺少会话标识，请在当前对话内重试或于桌面端授权';
          statusEl.hidden = false;
          flash('当前无法在线完成扩展授权（缺少会话 ID）', { level: 'error' });
          return;
        }

        allowBtn.disabled = true;
        dismissBtn.disabled = true;
        card.classList?.add('is-busy');
        statusEl.textContent = '正在授予本会话权限…';
        statusEl.hidden = false;

        try {
          await api('/api/mcp/session-permissions', {
            method: 'POST',
            body: JSON.stringify({ sessionId, capability }),
          });
          card.classList?.remove('is-busy');
          card.classList?.add('is-resolved', 'is-confirmed');
          statusEl.textContent = '已授权本会话使用';
          flash(`已授权 ${connectorName}`, { level: 'info' });
        } catch (err) {
          card.classList?.remove('is-busy');
          const status = extractErrStatus(err);
          if (status === 404 || status === 405 || status === 501) {
            statusEl.textContent = '当前服务端不支持此授权接口，请在桌面端确认';
            flash('当前服务端暂不支持移动端直接授权此扩展', { level: 'info' });
          } else {
            allowBtn.disabled = false;
            dismissBtn.disabled = false;
            statusEl.textContent = '授权失败，请重试';
            flash('授权扩展失败：' + (err instanceof Error ? err.message : String(err)), { level: 'error' });
          }
        }
      });

      actionsRow.appendChild(dismissBtn);
      actionsRow.appendChild(allowBtn);
      card.appendChild(actionsRow);
    }

    host.appendChild(card);
    grants.set(grantKey, card);
    syncHostVisibility();
    return true;
  }

  /**
   * 主动向宿主同步当前会话的待决审批快照（用于会话重连 / 打开恢复）。
   * 失败静默容错，绝不弹打扰提示。
   *
   * @param {any} [sessionOverride]
   */
  async function syncPendingDecisions(sessionOverride = null) {
    const mySyncSeq = ++syncSeq;
    const myClearGen = clearGen;
    const session = sessionOverride || getSession();
    const sessionId = typeof session?.sessionId === 'string' ? session.sessionId.trim() : '';
    const pathname = sessionId
      ? `/api/pending-decisions?status=pending&sessionId=${encodeURIComponent(sessionId)}`
      : '/api/pending-decisions?status=pending';

    try {
      const res = await api(pathname);
      if (mySyncSeq !== syncSeq || myClearGen !== clearGen) return;
      if (!res || typeof res !== 'object' || !Array.isArray(res.decisions)) return;

      const liveIds = new Set();
      for (const decision of res.decisions) {
        if (!decision || typeof decision !== 'object' || typeof decision.id !== 'string') continue;
        if (decision.status && decision.status !== 'pending') continue;
        const id = decision.id.trim();
        if (!id) continue;
        liveIds.add(id);
        renderPendingDecision(decision, sessionId ? { sessionId } : null);
      }

      for (const [id, entry] of [...confirmations.entries()]) {
        if (entry.transport === 'pending_decision' && !liveIds.has(id) && !entry.inFlight && !entry.resolved) {
          removeConfirmation(id);
        }
      }
    } catch {
      // 水合失败静默容错，等待 WS 后续事件推送
    }
  }

  /**
   * 由卡片桥接层接管的 `card_capability` 等确认被认领时立即移除重复浮卡。
   *
   * @param {string} confirmId
   */
  function dismissConfirmation(confirmId) {
    const id = typeof confirmId === 'string' ? confirmId.trim() : '';
    if (!id) return false;
    if (!confirmations.has(id)) return false;
    removeConfirmation(id);
    return true;
  }

  /**
   * 消费来自 event-router 的实时事件。
   *
   * @param {any} ev
   * @returns {boolean} 是否由本控制器处理
   */
  function handleEvent(ev) {
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return false;
    if (ev.type === 'pending_decision_upserted') {
      if (ev.decision && typeof ev.decision === 'object') {
        return renderPendingDecision(ev.decision, ev);
      }
      return true;
    }
    if (ev.type === 'pending_decision_settled') {
      const confirmId = (typeof ev.id === 'string' && ev.id.trim())
        || (typeof ev.decision?.id === 'string' && ev.decision.id.trim())
        || '';
      if (confirmId) {
        settlePendingDecision(confirmId, ev);
      }
      return true;
    }
    if (ev.type === 'node_operation_approval') {
      const req = (ev.request && typeof ev.request === 'object') ? ev.request : ev;
      return renderNodeOperationApproval(req, ev);
    }
    if (ev.type === 'node_operation_approval_resolved') {
      const confirmId = typeof ev.confirmId === 'string' ? ev.confirmId.trim() : '';
      if (!confirmId) return false;
      markConfirmationResolved(confirmId, typeof ev.action === 'string' ? ev.action : 'rejected', { remote: true });
      return true;
    }
    if (ev.type === 'content_block') {
      const block = ev.block;
      if (!block || typeof block !== 'object') return false;
      if (block.type === 'session_confirmation') {
        return renderSessionConfirmation(block, ev);
      }
      if (block.type === 'node_operation_approval') {
        return renderNodeOperationApproval(block, ev);
      }
      if (block.type === 'tool_grant') {
        return renderToolGrant(block);
      }
      return false;
    }
    if (ev.type === 'confirmation_resolved') {
      const confirmId = typeof ev.confirmId === 'string' ? ev.confirmId.trim() : '';
      if (!confirmId) return false;
      markConfirmationResolved(confirmId, typeof ev.action === 'string' ? ev.action : 'rejected', { remote: true });
      return true;
    }
    return false;
  }

  function clear() {
    clearGen += 1;
    syncSeq += 1;
    for (const confirmId of [...confirmations.keys()]) {
      removeConfirmation(confirmId);
    }
    for (const [key, card] of [...grants.entries()]) {
      grants.delete(key);
      if (card.parentNode) card.parentNode.removeChild(card);
    }
    syncHostVisibility();
  }

  function dispose() {
    clear();
    if (hostEl && hostEl.parentNode) {
      hostEl.parentNode.removeChild(hostEl);
    }
    hostEl = null;
  }

  return {
    handleEvent,
    syncPendingDecisions,
    dismissConfirmation,
    clear,
    dispose,
    pendingCount: () => [...confirmations.values()].filter((e) => !e.resolved).length,
    grantCount: () => grants.size,
  };
}
