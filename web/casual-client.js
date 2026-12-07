/* web/casual-client.js — Hana 宿主「闲聊」通道的纯 HTTP 客户端
 *
 * 宿主闲聊是独立于主会话的通道，客户端可用的接口全在 HTTP 上：
 *   GET  /api/casual/{agentId}/summary             → { preview: {text, occurredAt, previewKind?} | null, unread }
 *   GET  /api/casual/{agentId}/entries?limit=50    → { entries, hasMore, typing }（可带 &before=<sourceEntryId>）
 *   POST /api/casual/{agentId}/messages            → { entryId, entries, reset? }
 *   POST /api/casual/{agentId}/read                → 回执
 *   GET  /api/casual/{agentId}/style               → { stylePackId, appearance }
 *   GET  /api/casual/stickers                      → { packs }
 * 文本命令 /reset 走 messages 接口，回执里带 { reset: true }。
 *
 * Entry 形状：
 *   { id, sourceEntryId, actor: 'agent'|'user', occurredAt: ISO, clientMessageId?, item }
 * item.kind 共 8 种：text / card / sticker / image / file / approval / reset / voice。
 *
 * 设计纪律：
 *   - 零 import、不读全局（只有默认 newId 会看 globalThis.crypto）、无 DOM、除 agentId 外无状态；
 *   - request(path, { method, body }) 由调用方注入（app.js 传现有 api()）。宿主的 api() 只接受
 *     字符串 body，所以序列化在本模块内完成；
 *   - 每个响应都校验并归一化成稳定形状，缺必需字段就抛带中文说明的 Error，脏数据不往下游传；
 *   - file / voice 这类结构复杂的 item 原样透传，绝不裁剪字段。
 */

const PAGE_LIMIT = 50;
const RESET_COMMAND = '/reset';
// 1.6.20-beta 起闲聊里多了系统回执（通话记录、系统通知）：actor 与 item.kind 都要放行。
const ACTORS = new Set(['agent', 'user', 'system']);
const ENTRY_KINDS = new Set([
  'text',
  'card',
  'sticker',
  'image',
  'file',
  'approval',
  'reset',
  'voice',
  'call',
  'notice',
]);
const APPROVAL_STATUSES = new Set(['pending', 'approved', 'denied', 'expired']);
/** 通话摘要的三种状态：认不出的值一律回 pending（宿主后台摘要未生成时就是这个）。 */
const CALL_SUMMARY_STATUSES = new Set(['pending', 'ready', 'failed']);
/** 通话回执里的一条对话轮次。 */
const CALL_TURN_ROLES = new Set(['user', 'assistant']);
/** 能力缺口只认这两项；其它字符串一律丢弃，不往下游传未知能力。 */
const CALL_CAPABILITY_GAPS = new Set(['streaming_asr', 'tts']);

/* ------------------------------------------------------------------ */
/* 默认 clientMessageId                                                */
/* ------------------------------------------------------------------ */

function defaultNewId() {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    try {
      return cryptoObj.randomUUID();
    } catch {
      // 非安全上下文下 randomUUID 可能直接抛，退回时间戳+随机数
    }
  }
  return `cm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* ------------------------------------------------------------------ */
/* 校验与归一化工具                                                     */
/* ------------------------------------------------------------------ */

function badShape(detail) {
  return new Error(`闲聊接口返回异常：${detail}`);
}

function inputError(detail) {
  return new Error(`闲聊请求参数不正确：${detail}`);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asObject(value, label) {
  if (!isPlainObject(value)) throw badShape(`${label}不是对象`);
  return value;
}

function asString(value, label, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw badShape(`${label}缺失或不是字符串`);
  if (!allowEmpty && value.trim() === '') throw badShape(`${label}为空`);
  return value;
}

function asOptionalString(value, label) {
  if (value == null) return undefined;
  if (typeof value !== 'string') throw badShape(`${label}不是字符串`);
  return value;
}

function asOptionalNumber(value, label) {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw badShape(`${label}不是合法数字`);
  return value;
}

function asIsoTime(value, label) {
  const text = asString(value, label);
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw badShape(`${label}不是合法时间：${text}`);
  return new Date(ms).toISOString();
}

/* ------------------------------------------------------------------ */
/* 通话回执与系统通知的字段归一化                                       */
/* ------------------------------------------------------------------ */

/**
 * 通话回执里的一轮对话。
 *
 * 结构不对的轮次整条丢掉：一段回执里有一两条脏数据，不该让手机端连闲聊都拉不开。
 * `interrupted` 只在显式 true 时保留（DTO 里缺省就是没被打断）。
 *
 * @param {any} raw
 * @returns {{ role: 'user'|'assistant', text: string, interrupted?: true, at?: string } | null}
 */
function normalizeCallTurn(raw) {
  if (!isPlainObject(raw)) return null;
  if (!CALL_TURN_ROLES.has(raw.role)) return null;
  if (typeof raw.text !== 'string') return null;
  const turn = { role: raw.role, text: raw.text };
  if (raw.interrupted === true) turn.interrupted = true;
  if (typeof raw.at === 'string') turn.at = raw.at;
  return turn;
}

/**
 * 通话里提到过的一张卡片。
 *
 * `block` 的结构由卡片模块定义（这里原样透传）；`savedToChat` 只在显式 true 时保留，
 * 和宿主 DTO 一致——没保存过的卡片不该带一个 false 让下游当状态处理。
 *
 * @param {any} raw
 * @returns {{ cardId: string, title: string, block?: any, savedToChat?: true } | null}
 */
function normalizeCallCard(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.cardId !== 'string' || raw.cardId.trim() === '') return null;
  if (typeof raw.title !== 'string') return null;
  const card = { cardId: raw.cardId, title: raw.title };
  if (raw.block !== undefined && raw.block !== null) card.block = raw.block;
  if (raw.savedToChat === true) card.savedToChat = true;
  return card;
}

/**
 * 通话回执（`hana.chat.call`）。
 *
 * 逐字段对齐 1.6.20-beta 的 `callItemDtoFromEntry`：
 *   - `durationMs` 缺失按 0，负数与小数都夹到非负整数；
 *   - `summaryStatus` 认不出就回 `pending`（后台摘要还没生成时宿主就是这么发的）；
 *   - `turns` / `cards` 里结构不对的项丢弃，不抛错。
 *
 * @param {any} item
 * @param {string} label
 */
function normalizeCallItem(item, label) {
  const rawDuration = item.durationMs == null ? 0 : item.durationMs;
  const durationMs =
    typeof rawDuration === 'number' && Number.isFinite(rawDuration)
      ? Math.max(0, Math.round(rawDuration))
      : 0;

  const out = {
    kind: 'call',
    callId: asString(item.callId, `${label}的通话 callId`),
    durationMs,
    turns: Array.isArray(item.turns) ? item.turns.map(normalizeCallTurn).filter(Boolean) : [],
    cards: Array.isArray(item.cards) ? item.cards.map(normalizeCallCard).filter(Boolean) : [],
    summaryStatus: CALL_SUMMARY_STATUSES.has(item.summaryStatus) ? item.summaryStatus : 'pending',
  };

  const shortSummary = asOptionalString(item.shortSummary, `${label}的通话 shortSummary`);
  if (shortSummary !== undefined) out.shortSummary = shortSummary;
  const detailSummary = asOptionalString(item.detailSummary, `${label}的通话 detailSummary`);
  if (detailSummary !== undefined) out.detailSummary = detailSummary;
  return out;
}

/**
 * 系统通知（`hana.chat.system.notice`）：一句提示文本，可选挂 jobId。
 * @param {any} item
 * @param {string} label
 */
function normalizeNoticeItem(item, label) {
  const out = {
    kind: 'notice',
    text: asString(item.text, `${label}的系统提示`, { allowEmpty: true }),
  };
  const jobId = asOptionalString(item.jobId, `${label}的系统提示 jobId`);
  if (jobId) out.jobId = jobId;
  return out;
}

/* ------------------------------------------------------------------ */
/* item 归一化                                                         */
/* ------------------------------------------------------------------ */

function normalizeItem(raw, label) {
  const item = asObject(raw, `${label}的 item`);
  const kind = asString(item.kind, `${label}的 item.kind`);
  if (!ENTRY_KINDS.has(kind)) throw badShape(`${label}的 item.kind 不受支持：${kind}`);

  switch (kind) {
    case 'text':
      // 文本允许空串：宿主偶尔会推一条刚被清空/占位的文本条目，条目本身不能丢。
      return { kind, text: asString(item.text, `${label}的文本`, { allowEmpty: true }) };

    case 'card': {
      const out = { kind, cardId: asString(item.cardId, `${label}的卡片 cardId`) };
      const title = asOptionalString(item.title, `${label}的卡片 title`);
      if (title !== undefined) out.title = title;
      // block 的结构由卡片模块定义，这里不解析、不裁剪。
      if (item.block !== undefined && item.block !== null) out.block = item.block;
      return out;
    }

    case 'sticker': {
      const out = {
        kind,
        stickerId: asString(item.stickerId, `${label}的贴纸 stickerId`),
        url: asString(item.url, `${label}的贴纸 url`),
      };
      const note = asOptionalString(item.note, `${label}的贴纸 note`);
      if (note !== undefined) out.note = note;
      return out;
    }

    case 'image': {
      const out = { kind, url: asString(item.url, `${label}的图片 url`) };
      const fileId = asOptionalString(item.fileId, `${label}的图片 fileId`);
      if (fileId !== undefined) out.fileId = fileId;
      const width = asOptionalNumber(item.width, `${label}的图片 width`);
      if (width !== undefined) out.width = width;
      const height = asOptionalNumber(item.height, `${label}的图片 height`);
      if (height !== undefined) out.height = height;
      return out;
    }

    case 'file':
      // 文件条目结构复杂且由其它模块消费：原样透传，绝不丢字段。
      return { ...item };

    case 'approval': {
      const status = item.status;
      if (!APPROVAL_STATUSES.has(status)) {
        throw badShape(`${label}的审批 status 不合法：${String(status)}`);
      }
      const out = {
        kind,
        approvalId: asString(item.approvalId, `${label}的审批 approvalId`),
        title: asString(item.title, `${label}的审批 title`, { allowEmpty: true }),
        status,
      };
      const detail = asOptionalString(item.detail, `${label}的审批 detail`);
      if (detail !== undefined) out.detail = detail;
      if (item.source !== undefined && item.source !== null) out.source = item.source;
      // 1.6.22-beta 闲聊审批条目自带待决元数据与选项：原样保留（仅在存在时挂键，不破坏旧快照契约），
      // 即使 /ws 暂时断开或未触发水合，闲聊卡片也能直接画出真实按钮。
      const pendingDecisionId = asOptionalString(item.pendingDecisionId, `${label}的审批 pendingDecisionId`);
      if (pendingDecisionId) out.pendingDecisionId = pendingDecisionId;
      const pendingDecisionKind = asOptionalString(item.pendingDecisionKind, `${label}的审批 pendingDecisionKind`);
      if (pendingDecisionKind) out.pendingDecisionKind = pendingDecisionKind;
      const confirmKind = asOptionalString(item.confirmKind, `${label}的审批 confirmKind`);
      if (confirmKind) out.confirmKind = confirmKind;
      const originNodeId = asOptionalString(item.originNodeId, `${label}的审批 originNodeId`);
      if (originNodeId) out.originNodeId = originNodeId;
      const risk = asOptionalString(item.risk, `${label}的审批 risk`);
      if (risk) out.risk = risk;
      if (Array.isArray(item.pendingOptions)) out.pendingOptions = item.pendingOptions;
      if (Array.isArray(item.options)) out.options = item.options;
      if (item.header && typeof item.header === 'object') out.header = item.header;
      if (item.content && typeof item.content === 'object') out.content = item.content;
      if (item.requester && typeof item.requester === 'object') out.requester = item.requester;
      if (item.reviewNote !== undefined && item.reviewNote !== null) out.reviewNote = item.reviewNote;
      return out;
    }

    case 'reset':
      return { kind };

    case 'voice':
      // 本轮不做语音，但条目必须保留：整对象透传（text / fileId / durationMs 及额外字段）。
      return { ...item };

    case 'call':
      return normalizeCallItem(item, label);

    case 'notice':
      return normalizeNoticeItem(item, label);
  }

  throw badShape(`${label}的 item.kind 不受支持：${kind}`);
}

function normalizeEntry(raw, index) {
  const label = `第 ${index + 1} 条闲聊条目`;
  const entry = asObject(raw, label);
  const actor = entry.actor;
  if (!ACTORS.has(actor)) throw badShape(`${label}的 actor 只能是 agent、user 或 system`);
  const clientMessageId = asOptionalString(entry.clientMessageId, `${label}的 clientMessageId`);

  const out = {
    id: asString(entry.id, `${label}的 id`),
    sourceEntryId: asString(entry.sourceEntryId, `${label}的 sourceEntryId`),
    actor,
    occurredAt: asIsoTime(entry.occurredAt, `${label}的 occurredAt`),
    item: normalizeItem(entry.item, label),
  };
  if (clientMessageId) out.clientMessageId = clientMessageId;
  return out;
}

/* ------------------------------------------------------------------ */
/* 各接口响应归一化                                                     */
/* ------------------------------------------------------------------ */

function normalizeSummary(raw) {
  const summary = asObject(raw, '闲聊摘要');
  if (typeof summary.unread !== 'number' || !Number.isFinite(summary.unread)) {
    throw badShape('闲聊摘要的 unread 缺失或不是数字');
  }
  const unread = Math.max(0, Math.trunc(summary.unread));

  let preview = null;
  if (summary.preview != null) {
    const p = asObject(summary.preview, '闲聊摘要的 preview');
    preview = {
      text: asString(p.text, '闲聊摘要 preview 的 text', { allowEmpty: true }),
      occurredAt: asIsoTime(p.occurredAt, '闲聊摘要 preview 的 occurredAt'),
    };
    const previewKind = asOptionalString(p.previewKind, '闲聊摘要 preview 的 previewKind');
    if (previewKind !== undefined) preview.previewKind = previewKind;
  }

  return { preview, unread };
}

function normalizePage(raw) {
  const page = asObject(raw, '闲聊条目分页');
  if (!Array.isArray(page.entries)) throw badShape('闲聊条目分页的 entries 不是数组');
  return {
    entries: page.entries.map(normalizeEntry),
    hasMore: page.hasMore === true,
    typing: page.typing === true,
  };
}

function normalizeSendResult(raw) {
  const result = asObject(raw, '闲聊发送回执');
  // 1.6.25-beta 的 /reset 只回 { reset: true }，重置分隔条由 WS casual_entry 推送，
  // 不带 entryId / entries；不能按普通发消息强校验而把 /reset 误标为发送失败。
  if (result.reset === true) {
    const entries = Array.isArray(result.entries) ? result.entries.map(normalizeEntry) : [];
    const entryId = asOptionalString(result.entryId, '闲聊发送回执的 entryId') || '';
    return { entryId, entries, reset: true };
  }
  if (!Array.isArray(result.entries)) throw badShape('闲聊发送回执的 entries 不是数组');
  return {
    entryId: asString(result.entryId, '闲聊发送回执的 entryId'),
    entries: result.entries.map(normalizeEntry),
    reset: false,
  };
}

function normalizeReceipt(raw, label) {
  if (raw == null) return { ok: true, reset: false };
  const receipt = asObject(raw, label);
  return { ok: receipt.ok !== false, reset: receipt.reset === true };
}

function normalizeStyle(raw) {
  const style = asObject(raw, '闲聊风格');
  const stylePackId = asString(style.stylePackId, '闲聊风格的 stylePackId');
  let appearance = null;
  if (style.appearance != null) {
    appearance = { ...asObject(style.appearance, '闲聊风格的 appearance') };
  }
  const out = { stylePackId, appearance };
  // 宿主只在「这个 Agent 关掉了通话入口」时下发 false；缺省与 true 都不加键，
  // 保持既有 loadStyle() 的 deepEqual 契约不变（见 tests/casual_client.test.mjs）。
  if (style.showCallButton === false) out.showCallButton = false;
  return out;
}

/**
 * 通话能力探测：宿主必须同时具备流式 ASR 与流式 TTS 才允许拨号。
 * `missing` 只保留认识的缺口名，未知字符串不往下游传。
 * @param {any} raw
 */
function normalizeCallCapability(raw) {
  const payload = asObject(raw, '通话能力');
  if (typeof payload.canStreamRecord !== 'boolean') {
    throw badShape('通话能力的 canStreamRecord 缺失或不是布尔值');
  }
  if (typeof payload.canSpeak !== 'boolean') {
    throw badShape('通话能力的 canSpeak 缺失或不是布尔值');
  }
  const missing = Array.isArray(payload.missing)
    ? payload.missing.filter((entry) => CALL_CAPABILITY_GAPS.has(entry))
    : [];
  return { canStreamRecord: payload.canStreamRecord, canSpeak: payload.canSpeak, missing };
}

/**
 * 保存通话卡片的回执。`entryId` / `cardId` 取不到就给空串：调用方本来就有这两个值，
 * 不该因为回执少一个只用于展示的字段就判定整次保存失败。
 * @param {any} raw
 */
function normalizeSaveCallCard(raw) {
  const result = asObject(raw, '保存通话卡片回执');
  if (!Array.isArray(result.entries)) throw badShape('保存通话卡片回执的 entries 不是数组');
  return {
    ok: result.ok !== false,
    entryId: asOptionalString(result.entryId, '保存通话卡片回执的 entryId') || '',
    cardId: asOptionalString(result.cardId, '保存通话卡片回执的 cardId') || '',
    entries: result.entries.map(normalizeEntry),
  };
}

function normalizeSticker(raw, index) {
  const label = `第 ${index + 1} 张贴纸`;
  const sticker = asObject(raw, label);
  const out = {
    id: asString(sticker.id, `${label}的 id`),
    url: asString(sticker.url, `${label}的 url`),
  };
  const note = asOptionalString(sticker.note, `${label}的 note`);
  if (note !== undefined) out.note = note;
  return out;
}

function normalizePack(raw, index) {
  const label = `第 ${index + 1} 个贴纸包`;
  const pack = asObject(raw, label);
  if (!Array.isArray(pack.stickers)) throw badShape(`${label}的 stickers 不是数组`);
  return {
    id: asString(pack.id, `${label}的 id`),
    name: asString(pack.name, `${label}的 name`, { allowEmpty: true }),
    editable: pack.editable === true,
    stickers: pack.stickers.map(normalizeSticker),
  };
}

function normalizeStickerPacks(raw) {
  const payload = asObject(raw, '贴纸包列表');
  if (!Array.isArray(payload.packs)) throw badShape('贴纸包列表缺少 packs 数组');
  return { packs: payload.packs.map(normalizePack) };
}

/* ------------------------------------------------------------------ */
/* 发送参数归一化                                                       */
/* ------------------------------------------------------------------ */

function normalizeAttachments(raw) {
  if (!Array.isArray(raw)) throw inputError('attachments 必须是数组');
  return raw.map((att, index) => {
    const label = `第 ${index + 1} 个附件`;
    if (!isPlainObject(att)) throw inputError(`${label}不是对象`);
    const fileId = att.fileId;
    if (typeof fileId !== 'string' || fileId.trim() === '') {
      throw inputError(`${label}缺少 fileId`);
    }
    const mime = att.mime;
    if (typeof mime !== 'string' || mime.trim() === '') {
      throw inputError(`${label}缺少 mime`);
    }
    const out = { fileId, mime };
    if (att.name != null) {
      if (typeof att.name !== 'string') throw inputError(`${label}的 name 必须是字符串`);
      out.name = att.name;
    }
    return out;
  });
}

/* ------------------------------------------------------------------ */
/* 工厂                                                                */
/* ------------------------------------------------------------------ */

/**
 * @typedef {object} CasualSticker
 * @property {string} id
 * @property {string} url
 * @property {string} [note]
 */

/**
 * @typedef {object} CasualStickerPack
 * @property {string} id
 * @property {string} name
 * @property {boolean} editable
 * @property {CasualSticker[]} stickers
 */

/**
 * 创建闲聊通道的 HTTP 客户端。
 *
 * @param {object} [options]
 * @param {(path: string, init?: {method?: string, body?: string}) => Promise<any>} [options.request] 注入的请求函数
 * @param {string} [options.agentId] 当前闲聊的 agent id；也可稍后用 setAgentId 设置
 * @param {() => string} [options.newId] clientMessageId 生成器，默认 crypto.randomUUID（不可用时时间戳+随机）
 * @returns {{
 *   getAgentId: () => string|null,
 *   setAgentId: (id: string) => string,
 *   loadSummary: () => Promise<{preview: object|null, unread: number}>,
 *   loadPage: (options?: {before?: string}) => Promise<{entries: object[], hasMore: boolean, typing: boolean}>,
 *   send: (message?: object) => Promise<{entryId: string, entries: object[], reset: boolean}>,
 *   ensureAttachmentSession: () => Promise<{sessionId: string, sessionPath: string}>,
 *   markRead: (entryId: string) => Promise<{ok: boolean, reset: boolean}>,
 *   loadStyle: () => Promise<{stylePackId: string, appearance: object|null, showCallButton?: false}>,
 *   loadCallCapability: (overrideAgentId?: string) => Promise<{canStreamRecord: boolean, canSpeak: boolean, missing: string[]}>,
 *   saveCallCard: (input: {callId: string, cardId: string, callEntryId?: string}) => Promise<{ok: boolean, entryId: string, cardId: string, entries: object[]}>,
 *   loadStickerPacks: () => Promise<{packs: CasualStickerPack[]}>,
 *   reset: () => Promise<{entryId: string, entries: object[], reset: boolean}>,
 * }}
 */
export function createCasualClient({ request, agentId, newId = defaultNewId } = {}) {
  if (typeof request !== 'function') {
    throw new TypeError('createCasualClient 需要注入 request(path, init) 函数');
  }
  if (typeof newId !== 'function') {
    throw new TypeError('createCasualClient 的 newId 必须是生成 clientMessageId 的函数');
  }

  let currentAgentId = normalizeInitialAgentId(agentId);

  function normalizeInitialAgentId(value) {
    if (value == null) return null;
    if (typeof value !== 'string' || value.trim() === '') {
      throw new TypeError('createCasualClient 的 agentId 必须是非空字符串');
    }
    return value;
  }

  /** 所有按 agent 分组的接口共用的前缀。没有 agentId 时直接报错，不发半截请求。 */
  function agentBase() {
    if (!currentAgentId) throw new Error('闲聊客户端尚未设置 agentId，无法请求该接口');
    return `/api/casual/${encodeURIComponent(currentAgentId)}`;
  }

  function getAgentId() {
    return currentAgentId;
  }

  function setAgentId(id) {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new Error('setAgentId 需要非空的 agentId 字符串');
    }
    currentAgentId = id;
    return currentAgentId;
  }

  async function loadSummary() {
    const raw = await request(`${agentBase()}/summary`, { method: 'GET' });
    return normalizeSummary(raw);
  }

  /** @param {{ before?: string }} [options] */
  async function loadPage({ before } = {}) {
    const query = new URLSearchParams();
    query.set('limit', String(PAGE_LIMIT));
    if (before != null) {
      if (typeof before !== 'string' || before.trim() === '') {
        throw new Error('loadPage 的 before 必须是非空的 sourceEntryId 字符串');
      }
      query.set('before', before);
    }
    const raw = await request(`${agentBase()}/entries?${query.toString()}`, { method: 'GET' });
    return normalizePage(raw);
  }

  /**
   * @param {object} [message]
   * @param {string} [message.text]
   * @param {string} [message.stickerId]
   * @param {object[]} [message.attachments]
   * @param {string} [message.clientMessageId]
   */
  async function send({ text, stickerId, attachments, clientMessageId } = {}) {
    const payload = {};
    let hasContent = false;

    if (text != null) {
      if (typeof text !== 'string') throw inputError('text 必须是字符串');
      if (text.trim() !== '') {
        payload.text = text;
        hasContent = true;
      }
    }

    if (stickerId != null) {
      if (typeof stickerId !== 'string' || stickerId.trim() === '') {
        throw inputError('stickerId 必须是非空字符串');
      }
      payload.stickerId = stickerId;
      hasContent = true;
    }

    if (attachments != null) {
      const normalized = normalizeAttachments(attachments);
      if (normalized.length > 0) {
        payload.attachments = normalized;
        hasContent = true;
      }
    }

    if (!hasContent) throw inputError('发送内容为空：文本、贴纸与附件至少要有一项');

    let messageId;
    if (clientMessageId != null) {
      if (typeof clientMessageId !== 'string' || clientMessageId.trim() === '') {
        throw inputError('clientMessageId 必须是非空字符串');
      }
      messageId = clientMessageId;
    } else {
      messageId = newId();
      if (typeof messageId !== 'string' || messageId.trim() === '') {
        throw new Error('newId() 必须返回非空字符串作为 clientMessageId');
      }
    }

    const body = JSON.stringify({ ...payload, clientMessageId: messageId });
    const raw = await request(`${agentBase()}/messages`, { method: 'POST', body });
    return normalizeSendResult(raw);
  }

  async function markRead(entryId) {
    if (typeof entryId !== 'string' || entryId.trim() === '') {
      throw new Error('markRead 需要非空的 entryId');
    }
    const raw = await request(`${agentBase()}/read`, {
      method: 'POST',
      body: JSON.stringify({ entryId }),
    });
    return normalizeReceipt(raw, '闲聊已读回执');
  }

  async function loadStyle() {
    const raw = await request(`${agentBase()}/style`, { method: 'GET' });
    return normalizeStyle(raw);
  }

  /**
   * 开一个附件上传会话。
   *
   * /api/session-files/upload 要求带 sessionId，而闲聊没有主会话路径，
   * 所以由宿主按当前助手现开一个，同一次闲聊里可以反复用同一个。
   *
   * @returns {Promise<{sessionId: string, sessionPath: string}>}
   */
  async function ensureAttachmentSession() {
    const raw = await request(`${agentBase()}/attachment-session`, { method: 'POST' });
    const payload = asObject(raw, '附件会话');
    const sessionId = payload.sessionId;
    const sessionPath = payload.sessionPath;
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw badShape('附件会话缺少 sessionId');
    }
    if (typeof sessionPath !== 'string' || sessionPath.trim() === '') {
      throw badShape('附件会话缺少 sessionPath');
    }
    return { sessionId, sessionPath };
  }

  /**
   * 通话能力探测（chat.read）。
   *
   * 路由不带 agentId 段，id 走 query；不传 override 就用当前 agent。
   * 宿主只有同时具备流式 ASR 与流式 TTS 才会说 canStreamRecord / canSpeak 都为 true。
   *
   * @param {string} [overrideAgentId] 覆盖当前 agentId（闲聊面板还没切过去时用）
   * @returns {Promise<{ canStreamRecord: boolean, canSpeak: boolean, missing: string[] }>}
   */
  async function loadCallCapability(overrideAgentId) {
    let targetId = currentAgentId;
    if (overrideAgentId != null) {
      if (typeof overrideAgentId !== 'string' || overrideAgentId.trim() === '') {
        throw inputError('agentId 必须是非空字符串');
      }
      targetId = overrideAgentId;
    }
    if (!targetId) throw new Error('闲聊客户端尚未设置 agentId，无法请求该接口');
    const query = new URLSearchParams();
    query.set('agentId', targetId);
    const raw = await request(`/api/casual/call-capability?${query.toString()}`, { method: 'GET' });
    return normalizeCallCapability(raw);
  }

  /**
   * 把通话中推送的卡片保存到闲聊记录（chat.write）。
   *
   * 回执里的 entries 是宿主重算后的整段列表片段：调用方拿它直接并入闲聊列表，
   * 不必等下一轮轮询。
   *
   * @param {{ callId?: string, cardId?: string, callEntryId?: string }} [input]
   * @returns {Promise<{ ok: boolean, entryId: string, cardId: string, entries: object[] }>}
   */
  async function saveCallCard(input = {}) {
    const { callId, cardId, callEntryId } = input;
    if (typeof callId !== 'string' || callId.trim() === '') {
      throw inputError('callId 必须是非空字符串');
    }
    if (typeof cardId !== 'string' || cardId.trim() === '') {
      throw inputError('cardId 必须是非空字符串');
    }
    /** @type {{ callId: string, callEntryId?: string }} */
    const payload = { callId };
    if (callEntryId != null) {
      if (typeof callEntryId !== 'string' || callEntryId.trim() === '') {
        throw inputError('callEntryId 必须是非空字符串');
      }
      payload.callEntryId = callEntryId;
    }
    const raw = await request(`${agentBase()}/call-cards/${encodeURIComponent(cardId)}/save`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return normalizeSaveCallCard(raw);
  }

  async function loadStickerPacks() {
    const raw = await request('/api/casual/stickers', { method: 'GET' });
    return normalizeStickerPacks(raw);
  }

  /** /reset 是文本命令，不是独立接口；回执里的 reset:true 表示宿主已重置闲聊。 */
  async function reset() {
    return send({ text: RESET_COMMAND });
  }

  return {
    getAgentId,
    setAgentId,
    loadSummary,
    loadPage,
    send,
    ensureAttachmentSession,
    markRead,
    loadStyle,
    loadCallCapability,
    saveCallCard,
    loadStickerPacks,
    reset,
  };
}
