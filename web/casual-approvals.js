/**
 * 闲聊 / 通话共用的「待决审批」数据层。
 *
 * 为什么需要它：host 的 `show_card` 等工具会走两阶段自动审查，审查器拿不定主意时
 * 落一条 `pending_decision`（`card_capability` = 卡片能力授权）。主聊天有自己的审批卡片，
 * 但闲聊页与通话层此前只把这类条目渲染成只读三件套 —— 人在手机上，却没有按钮可点，
 * 卡片就一直 pending，`card_push` 永远不下来。
 *
 * 这里只做数据与请求：快照水合 + 实时事件 + 提交。UI 由通话叠层和闲聊消息流各自渲染。
 *
 * 纪律：
 *   - 只认 host 下发的 `options`；缺失时才兜底「允许/拒绝」，绝不自己编造能力
 *   - 同一 decision 的在途提交只发一次（防连点）
 *   - 404/409 视为「已在别处处理」，按收尾处理，不当错误弹
 */

/** @typedef {{ id: string, label: string, primary: boolean, role?: string }} ApprovalOption */

/** @typedef {{ id: string, kind: string, status: string, title: string, summary: string, severity: string, agentId: string, sessionId: string, nodeId?: string, options: ApprovalOption[] }} ApprovalDecision */

/** kind → 中文标签。与主聊天 `tool-approval.js` 的口径一致，常用的就这几类。 */
const KIND_LABELS = {
  card_capability: '卡片能力授权',
  tool_approval: '工具执行确认',
  tool_action_approval: '工具执行确认',
  auto_review_escalation: '自动审查复核',
  computer_app_approval: '桌面应用操作确认',
  session_folders: '目录访问授权',
  permission_grant: '权限授权请求',
  mcp_elicitation: '扩展表单输入',
  settings: '设置变更确认',
};

/** @type {ApprovalOption[]} */
const FALLBACK_OPTIONS = [
  { id: 'allow', label: '允许', primary: true },
  { id: 'deny', label: '拒绝', primary: false },
];

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {unknown} raw
 * @returns {ApprovalOption[]}
 */
function normalizeOptions(raw) {
  const fallback = () => FALLBACK_OPTIONS.map((option) => ({ ...option }));
  if (!Array.isArray(raw) || raw.length === 0) return fallback();
  /** @type {ApprovalOption[]} */
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const anyEntry = /** @type {Record<string, any>} */ (entry);
    const id = text(anyEntry.id);
    if (!id) continue;
    const label = text(anyEntry.label) || id;
    // host 用 role 标识主/次操作（approve / deny），且 deny 经常排在第 0 位。
    // 不认 role 就会把「拒绝」高亮成主按钮——必须在选项级别就定好，不能靠位置回退。
    const role = text(anyEntry.role);
    const primary = role === 'approve' || role === 'allow'
      || anyEntry.isPrimary === true || anyEntry.primary === true || anyEntry.tone === 'primary';
    out.push({ id, label, primary, role: role || (primary ? 'approve' : '') });
  }
  if (out.length === 0) return fallback();
  // 有 role 就以 role 为准；确实一份都没有时，才把第一个非 deny 选项当主操作
  if (!out.some((option) => option.primary)) {
    const approve = out.find((option) => option.role !== 'deny');
    if (approve) approve.primary = true;
  }
  return out;
}

/** 映射闲聊条目里的旧 confirmKind 到 pending-decisions 路由 kind。 */
function mapConfirmKind(kind, reviewNote) {
  const raw = text(kind);
  if (!raw) return '';
  if (raw === 'card-host') return 'card_capability';
  if (raw === 'tool_action_approval') {
    const note = reviewNote && typeof reviewNote === 'object' ? /** @type {Record<string, any>} */ (reviewNote) : null;
    const hasReview = typeof reviewNote === 'string'
      ? Boolean(reviewNote.trim())
      : Boolean(note && (note.reasonCode || note.summary || note.reviewer));
    return hasReview ? 'auto_review_escalation' : 'tool_approval';
  }
  return raw;
}

/** 审查附注兼容字符串或 `{ summary, reviewer, reasonCode }` 对象。 */
function reviewNoteText(note) {
  if (typeof note === 'string') return note.trim();
  if (!note || typeof note !== 'object') return '';
  const anyNote = /** @type {Record<string, any>} */ (note);
  return text(anyNote.summary) || text(anyNote.reasonCode) || '';
}

/**
 * @param {Record<string, any>} raw host 下发的 decision
 * @returns {ApprovalDecision|null}
 */
function normalizeDecision(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id) || text(raw.decisionId);
  if (!id) return null;
  const kind = text(raw.kind) || 'tool_approval';
  const origin = raw.origin && typeof raw.origin === 'object' ? raw.origin : {};
  const header = raw.header && typeof raw.header === 'object' ? raw.header : {};
  const content = raw.content && typeof raw.content === 'object' ? raw.content : {};
  const requester = raw.requester && typeof raw.requester === 'object' ? raw.requester : {};
  const agentId = text(raw.agentId) || text(origin.agentId);
  const sessionId = text(origin.localOriginSessionId) || text(origin.sessionId) || text(raw.sessionId);
  const nodeId = text(origin.nodeId) || text(raw.nodeId);
  // 真实下发在 header/content/requester 里，顶层是预算外的兼容读法
  const title = text(header.title) || text(raw.title) || text(requester.label) || KIND_LABELS[kind] || '待确认';
  const summary = text(header.summary)
    || (content.type === 'text' ? text(content.text) : '')
    || text(raw.summary)
    || text(raw.detail)
    || reviewNoteText(raw.reviewNote)
    || '';
  return {
    id,
    kind,
    status: text(raw.status) || 'pending',
    title,
    summary,
    severity: text(raw.severity) || '',
    agentId,
    sessionId,
    nodeId,
    options: normalizeOptions(raw.options),
  };
}

/**
 * @param {object} deps
 * @param {(path: string, init?: object) => Promise<any>} deps.request 已登录的同源请求
 * @param {(state: { items: Array<ApprovalDecision>, count: number, busy?: boolean }) => void} [deps.onState]
 * @param {(text: string, tone?: 'info'|'warn') => void} [deps.onNotice]
 * @param {(decisionId: string, optionId?: string, label?: string) => void} [deps.onSettled]
 */
export function createCasualApprovalStore({ request, onState, onNotice, onSettled }) {
  if (typeof request !== 'function') throw new TypeError('createCasualApprovalStore 需要 request(path, init)');

  /** @type {Map<string, ApprovalDecision>} 顺序即展示顺序（先来先显示）。 */
  const items = new Map();
  /** @type {Set<string>} 在途提交，防连点。 */
  const inFlight = new Set();
  /** @type {Set<string>} 本端已经处理过的 id：后续事件/快照里再出现不再弹。 */
  const answered = new Set();

  /** 当前作用域：agentId 与「闲聊里已知的 pending 条目 id」。 */
  let scope = { agentId: '', knownApprovalIds: new Set() };

  function snapshot() {
    return {
      items: [...items.values()].map((item) => ({ ...item, options: item.options.map((o) => ({ ...o })) })),
      count: items.size,
      busy: inFlight.size > 0,
    };
  }

  function emit() {
    if (typeof onState === 'function') {
      try {
        onState(snapshot());
      } catch {
        // 渲染失败不能拖垮数据层
      }
    }
  }

  /** 归属判定：本 agent 的，或闲聊条目里点名的那几条。 */
  function inScope(decision) {
    if (!decision) return false;
    if (scope.knownApprovalIds.has(decision.id)) return true;
    if (scope.agentId && decision.agentId === scope.agentId) return true;
    return false;
  }

  function upsert(decision) {
    if (!decision || decision.status !== 'pending') return false;
    if (answered.has(decision.id)) return false;
    if (!inScope(decision)) return false;
    const existing = items.get(decision.id);
    // 内容没变就别 emit：悬浮条不该因为同一条重复推送反复动画
    if (existing && existing.title === decision.title && existing.summary === decision.summary) return false;
    items.set(decision.id, decision);
    return true;
  }

  function remove(id) {
    if (!items.has(id)) return false;
    items.delete(id);
    return true;
  }

  /**
   * 实时事件：upserted / settled。
   * @param {Record<string, any>} ev
   */
  function handleEvent(ev) {
    if (!ev || typeof ev !== 'object') return false;
    if (ev.type === 'pending_decision_upserted') {
      const decision = normalizeDecision(ev.decision);
      if (!decision) return false;
      if (decision.status !== 'pending') {
        const changed = remove(decision.id);
        if (changed) emit();
        if (typeof onSettled === 'function') onSettled(decision.id);
        return changed;
      }
      const changed = upsert(decision);
      if (changed) emit();
      return changed;
    }
    if (ev.type === 'pending_decision_settled') {
      const id = text(ev.decisionId) || text(ev.id) || text(ev.decision?.id);
      if (!id) return false;
      // 别处（桌面）批掉了：本地队列同步消隐
      if (answered.has(id)) return false;
      const changed = remove(id);
      if (changed) emit();
      if (typeof onSettled === 'function') onSettled(id);
      return changed;
    }
    return false;
  }

  /**
   * 水合：打开闲聊、切 agent、开始通话时对一次账。
   * @param {{ agentId?: string, knownApprovalIds?: Iterable<string> }} [next]
   */
  async function sync(next = {}) {
    const agentId = text(next.agentId) || scope.agentId;
    const known = new Set(next.knownApprovalIds ? [...next.knownApprovalIds] : scope.knownApprovalIds);
    scope = { agentId, knownApprovalIds: known };

    let list = [];
    try {
      const query = agentId ? `?status=pending&agentId=${encodeURIComponent(agentId)}` : '?status=pending';
      const res = await request(`/api/pending-decisions${query}`, { method: 'GET' });
      list = Array.isArray(res?.decisions) ? res.decisions : Array.isArray(res?.items) ? res.items : [];
    } catch {
      // 拉不到不代表没有：保持现有队列，不制造假空态
      return snapshot();
    }

    const seen = new Set();
    let changed = false;
    for (const raw of list) {
      const decision = normalizeDecision(raw);
      if (!decision || decision.status !== 'pending') continue;
      if (!inScope(decision)) continue;
      seen.add(decision.id);
      if (upsert(decision)) changed = true;
    }
    // 服务端已经没有的，本地也清掉（别处处理过）
    for (const id of [...items.keys()]) {
      if (seen.has(id)) continue;
      items.delete(id);
      changed = true;
      if (typeof onSettled === 'function') onSettled(id);
    }
    if (changed) emit();
    return snapshot();
  }

  /**
   * 提交一个选项。
   * @param {string} decisionId
   * @param {string} optionId
   * @returns {Promise<{ ok: boolean, reason?: string }>}
   */
  async function answer(decisionId, optionId) {
    const item = items.get(decisionId);
    if (!item) return { ok: false, reason: 'not-found' };
    if (inFlight.has(decisionId)) return { ok: false, reason: 'in-flight' };
    const chosen = item.options.find((option) => option.id === optionId);
    if (!chosen) return { ok: false, reason: 'bad-option' };

    inFlight.add(decisionId);
    emit();
    try {
      // nodeId 是节点操作的定位参数；卡片授权这类不需要它就不带
      const query = item.nodeId ? `?nodeId=${encodeURIComponent(item.nodeId)}` : '';
      const res = await request(
        `/api/pending-decisions/${encodeURIComponent(item.kind)}/${encodeURIComponent(decisionId)}/answer${query}`,
        { method: 'POST', body: { optionId, surface: 'mobile' } },
      );
      // 壳的 api() 对 2xx 也可能回 { ok: false }：那是服务端拒绝，不能当成功收起
      if (res && res.ok === false) {
        throw Object.assign(new Error(text(res.error) || text(res.message) || 'answer rejected'), {
          status: Number(res.status) || 0,
        });
      }
      answered.add(decisionId);
      items.delete(decisionId);
      emit();
      if (typeof onSettled === 'function') onSettled(decisionId, chosen.id, chosen.label);
      return { ok: true };
    } catch (err) {
      const status = Number(err && err.status);
      if (status === 404 || status === 409 || status === 410) {
        // 已在别处批过 / 已过期：当收尾处理，不要把用户卡在一条永远点不动的条上
        answered.add(decisionId);
        items.delete(decisionId);
        emit();
        if (typeof onNotice === 'function') onNotice('这条请求已在别处处理', 'info');
        if (typeof onSettled === 'function') onSettled(decisionId, chosen.id);
        return { ok: true, reason: 'settled-elsewhere' };
      }
      if (typeof onNotice === 'function') onNotice('提交失败，请稍后再试', 'warn');
      return { ok: false, reason: 'request-failed' };
    } finally {
      inFlight.delete(decisionId);
      emit();
    }
  }

  function isPending(decisionId) {
    return items.has(decisionId);
  }

  function get(decisionId) {
    const item = items.get(decisionId);
    return item ? { ...item, busy: inFlight.has(decisionId), options: item.options.map((o) => ({ ...o })) } : null;
  }

  /**
   * 直接从闲聊条目水合待决审批：1.6.22-beta 的 approval 条目自带 pendingDecisionKind 与
   * pendingOptions，无需等 /ws 或额外一次 GET 就能立刻出按钮；已结案条目也顺手清出队列。
   * @param {readonly any[]} entries
   * @returns {boolean} 是否改变了队列
   */
  function ingestCasualEntries(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return false;
    let changed = false;
    for (const entry of entries) {
      const item = entry && entry.item ? entry.item : null;
      if (!item || item.kind !== 'approval') continue;
      const id = text(item.pendingDecisionId) || text(item.approvalId);
      if (!id) continue;
      if (item.status !== 'pending') {
        if (remove(id)) changed = true;
        continue;
      }
      // 只有条目自身带着待决类型或选项时才本地入队，避免拿老格式条目猜错 kind
      const hasInlineDecision = Array.isArray(item.pendingOptions)
        || Array.isArray(item.options)
        || Boolean(text(item.pendingDecisionKind))
        || Boolean(text(item.confirmKind));
      if (!hasInlineDecision) continue;
      const kind = text(item.pendingDecisionKind) || mapConfirmKind(item.confirmKind, item.reviewNote) || 'tool_approval';
      const normalized = normalizeDecision({
        id,
        kind,
        status: 'pending',
        title: item.title,
        detail: item.detail,
        header: item.header,
        content: item.content,
        requester: item.requester,
        reviewNote: item.reviewNote,
        severity: item.risk,
        agentId: scope.agentId,
        nodeId: item.originNodeId,
        options: Array.isArray(item.pendingOptions) && item.pendingOptions.length > 0 ? item.pendingOptions : item.options,
      });
      if (!normalized) continue;
      if (answered.has(normalized.id)) continue;
      const existing = items.get(normalized.id);
      if (existing) continue;
      items.set(normalized.id, normalized);
      changed = true;
    }
    if (changed) emit();
    return changed;
  }

  function reset() {
    items.clear();
    inFlight.clear();
    answered.clear();
    scope = { agentId: '', knownApprovalIds: new Set() };
    emit();
  }

  return { handleEvent, sync, answer, ingestCasualEntries, isPending, get, reset, snapshot, setScope(next = {}) {
    scope = {
      agentId: text(next.agentId) || scope.agentId,
      knownApprovalIds: next.knownApprovalIds ? new Set(next.knownApprovalIds) : scope.knownApprovalIds,
    };
  } };
}
