/* web/message-actions.js — 单条消息的操作（复制 / 引用 / 重试 / 重发 / 编辑重发）
 *
 * 管什么：
 *  - 纯函数 actionsForMessage(message, context)：判断某条消息有哪些操作、每个操作
 *    是否可用、为什么不可用、可用时执行计划是什么；
 *  - 「引用」只产出 plan { kind: 'quote', text, author?, at }：引用条与拼正文由
 *    app 层（web/quote-bar.js）接管，本模块不读写输入框；
 *  - 请求体构造：retry 用 { sessionId, sessionPath }，replay 用 { path }；
 *  - 剪贴板复制与降级（navigator.clipboard → document.execCommand）；
 *  - 底部操作菜单视图 createMessageActionsMenu({ mount, onRun })；
 *  - 可选的执行器 runMessageAction(action, adapters)：只调用调用方注入的适配器。
 *
 * 不管什么：
 *  - 不 import app.js、不读全局 S、不直接 fetch；请求由调用方注入；
 *  - 不监听或改写消息 DOM，不决定菜单由长按、右键还是按钮触发；
 *  - 不自动发送、不自动重载历史、不判断服务端是否正在流式（由 context.streaming 传入）；
 *  - 不操作 mount 以外的节点，菜单只 append 到调用方给的 mount。
 *
 * 宿主接口（1.5.48-beta bundle 已核对）：
 *  - POST /api/sessions/turns/retry
 *      body 接受 { sessionId, sessionPath }；sessionId 存在时服务端会解析当前 locator，
 *      若同时给的 path 与 locator 不一致会返回 409，所以这里原样带当前会话的两个字段。
 *  - POST /api/sessions/latest-user-message/replay
 *      只认 body.path（也兼容 sessionPath），所以只能重发最后一条用户消息。
 *  - 没有「编辑历史消息」的接口。因此「编辑重发」不是服务端改写：把该条用户消息的
 *    正文原样填回输入框并聚焦，由用户自己确认发送。不要在这里伪造 clientMessageId
 *    或 replacementText。
 *
 * 分层：
 *  - 纯函数层不碰 DOM / 网络，可直接在 Node 里测；
 *  - 视图层只依赖 document 的最小 API，onRun 收到 { action, message, context }；
 *  - 执行器把 plan 翻译成 api / fillComposer / copy 调用，异常一律转成结果对象。
 */

const RETRY_PATH = '/api/sessions/turns/retry';
const REPLAY_PATH = '/api/sessions/latest-user-message/replay';

const COPY_LABEL = '复制全文';
const SELECT_TEXT_LABEL = '自由选词';
const QUOTE_LABEL = '引用';
const SHARE_LABEL = '分享';
const SAVE_MD_LABEL = '存为 .md';
const RETRY_LABEL = '重试';
const REPLAY_LABEL = '重发';
const EDIT_LABEL = '编辑重发';
const SUB_CONVERSATION_LABEL = '创建子对话';
const FORK_SESSION_LABEL = '分支为新会话';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** 消息正文：兼容宿主历史里的 text / content 字符串 / content 文本块数组。 */
function textOfMessage(message) {
  if (!message || typeof message !== 'object') return '';
  if (isNonEmptyString(message.text)) return message.text;
  if (isNonEmptyString(message.content)) return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((block) => {
        if (typeof block === 'string') return block;
        return typeof block?.text === 'string' ? block.text : '';
      })
      .filter((part) => part !== '')
      .join('\n');
  }
  return '';
}

/**
 * 消息自带的说话人显示名。宿主历史与渲染层字段不统一，按常见几个字段名取第一个非空值；
 * 都拿不到就返回空串，由 quoteAction 用 context 里的 userName/agentName 兜底。
 */
function speakerNameOfMessage(message) {
  for (const key of ['author', 'name', 'speakerName']) {
    if (isNonEmptyString(message?.[key])) return message[key].trim();
  }
  return '';
}

/** 时间戳：毫秒数或 ISO 字符串都原样带走，没有就返回 null（不放进 plan）。 */
function messageAtOf(message) {
  for (const key of ['at', 'ts', 'timestamp', 'createdAt', 'time']) {
    const value = message?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (isNonEmptyString(value)) return value.trim();
  }
  return null;
}

/**
 * 保留渲染层已规范化的可靠 target；不解析 turnKey / id。
 * @param {any} target
 * @param {'user'|'assistant'|null} role
 * @returns {{ role: 'user', entryId: string } | { role: 'assistant_turn', turnInputEntryId: string } | null}
 */
function normalizeForkTarget(target, role) {
  if (!target || typeof target !== 'object') return null;
  if (role === 'user' && target.role === 'user' && isNonEmptyString(target.entryId)) {
    return { role: 'user', entryId: target.entryId };
  }
  if (role === 'assistant' && target.role === 'assistant_turn' && isNonEmptyString(target.turnInputEntryId)) {
    return { role: 'assistant_turn', turnInputEntryId: target.turnInputEntryId };
  }
  return null;
}

function normalizeMessage(message) {
  const role = message?.role === 'user' || message?.role === 'assistant' ? message.role : null;
  return {
    role,
    id: message?.id ?? null,
    text: textOfMessage(message),
    author: speakerNameOfMessage(message),
    at: messageAtOf(message),
    isLastAssistant: message?.isLastAssistant,
    isLastUser: message?.isLastUser,
    forkTarget: normalizeForkTarget(message?.forkTarget, role),
  };
}

/** 会话引用：当前 app 用 path，宿主请求体用 sessionPath，两者都收。 */
function normalizeSession(session) {
  if (!session || typeof session !== 'object') return { sessionId: '', path: '' };
  const sessionId = isNonEmptyString(session.sessionId) ? session.sessionId.trim() : '';
  const path = isNonEmptyString(session.path)
    ? session.path
    : (isNonEmptyString(session.sessionPath) ? session.sessionPath : '');
  return { sessionId, path };
}

function hasSession(session) {
  return Boolean(session.sessionId || session.path);
}

/**
 * 是否最后一条。
 *
 * 消息自带 isLastAssistant / isLastUser 时以它为准（实时追加的消息没有历史 id，
 * 但渲染方知道它是不是最后一条）；否则用 context 里的 lastAssistantId/lastUserId
 * 与消息 id 比较。两边都不知道就按「不是最后一条」处理，宁可不给入口。
 */
function isLastMessage(message, context, role) {
  const flag = role === 'assistant' ? message.isLastAssistant : message.isLastUser;
  if (typeof flag === 'boolean') return flag;
  const lastId = role === 'assistant' ? context.lastAssistantId : context.lastUserId;
  if (lastId == null || message.id == null) return false;
  return String(lastId) === String(message.id);
}

/**
 * 造一条菜单项。
 *
 * options 的类型必须写成 JSDoc 参数块：available 是无默认值的解构绑定，tsc 推 JS 形参时
 * 只留下有默认值的几个（hidden/plan/reason/reasonCode），底下各条规则里的 available: true
 * 就全成了多余属性。
 *
 * @param {'copy'|'select-text'|'quote'|'share'|'save-md'|'create-sub-conversation'|'fork-session'|'retry'|'replay'|'edit-resend'} id
 * @param {string} label
 * @param {{ available?: boolean, hidden?: boolean, reason?: string, reasonCode?: any, plan?: any, note?: string }} [options]
 */
function makeAction(id, label, { available, hidden = false, reason = '', reasonCode = null, plan = null, note = '' } = {}) {
  const enabled = Boolean(available) && !hidden;
  return {
    id,
    label,
    available: enabled,
    hidden: Boolean(hidden),
    reason: enabled ? '' : reason,
    reasonCode: enabled ? null : reasonCode,
    plan: enabled ? plan : null,
    ...(enabled && note ? { note } : {}),
  };
}

function unavailable(id, label, reasonCode, reason, { hidden = false } = {}) {
  return makeAction(id, label, {
    available: false,
    hidden,
    reasonCode,
    reason,
  });
}

/** 复制：只要正文非空就可用；流式中复制不受影响。 */
function copyAction(message) {
  if (!isNonEmptyString(message.text)) {
    return unavailable('copy', COPY_LABEL, 'empty-text', '这条消息没有可复制的文字', { hidden: true });
  }
  return makeAction('copy', COPY_LABEL, {
    available: true,
    plan: { kind: 'copy', text: message.text },
  });
}

/** 自由选词：在轻量可选中文本弹层中展示正文，方便从长回复里截取局部句子或命令。 */
function selectTextAction(message) {
  if (!isNonEmptyString(message.text)) {
    return unavailable('select-text', SELECT_TEXT_LABEL, 'empty-text', '这条消息没有可选的文字', { hidden: true });
  }
  return makeAction('select-text', SELECT_TEXT_LABEL, {
    available: true,
    plan: { kind: 'select-text', text: message.text },
  });
}

/**
 * 引用：把这条消息的正文做成一条引用，交给 app 层的引用条。
 *
 * 纯本地动作：不需要会话、也不受「正在生成」限制 —— 引用一条旧消息不该被
 * 当前这一轮生成挡住。唯一的结构性不可用是没有正文（和 copy 一样直接不画）。
 *
 * @param {{role: 'user'|'assistant'|null, text: string, author: string, at: number|string|null}} message
 * @param {{userName?: string, agentName?: string}} [context] 没有消息级说话人名时的兜底
 * @param {object} [_session] 与其它 action 构造器保持同一签名；引用不依赖会话
 */
function quoteAction(message, context, _session) {
  if (!isNonEmptyString(message.text)) {
    return unavailable('quote', QUOTE_LABEL, 'empty-text', '这条消息没有可引用的文字', { hidden: true });
  }
  const plan = { kind: 'quote', text: message.text };
  const author = quoteAuthor(message, context);
  if (author) plan.author = author;
  if (message.at != null) plan.at = message.at;
  return makeAction('quote', QUOTE_LABEL, { available: true, plan });
}

/** 引用里的说话人：消息自带优先，否则助手用 agentName、用户用 userName。 */
function quoteAuthor(message, context) {
  if (isNonEmptyString(message.author)) return message.author;
  const fallback = message.role === 'assistant' ? context?.agentName : context?.userName;
  return isNonEmptyString(fallback) ? fallback.trim() : '';
}

/** 分享单条消息：Android 壳唤起系统分享，其余退回 Web Share / 复制。 */
function shareAction(message, context) {
  if (!isNonEmptyString(message.text)) {
    return unavailable('share', SHARE_LABEL, 'empty-text', '这条消息没有可分享的文字', { hidden: true });
  }
  const author = quoteAuthor(message, context);
  return makeAction('share', SHARE_LABEL, {
    available: true,
    plan: { kind: 'share', text: message.text, ...(author ? { title: author } : {}) },
  });
}

/** 存为 .md：单条消息导出为 Markdown 文件。 */
function saveMdAction(message, context, session) {
  if (!isNonEmptyString(message.text)) {
    return unavailable('save-md', SAVE_MD_LABEL, 'empty-text', '这条消息没有可保存的文字', { hidden: true });
  }
  const author = quoteAuthor(message, context) || (message.role === 'assistant' ? 'Hana' : 'User');
  const title = isNonEmptyString(/** @type {any} */ (context)?.session?.title)
    ? String(/** @type {any} */ (context).session.title).trim()
    : (session.path ? 'hana-message' : 'hana-message');
  const markdown = `# ${author}\n\n${message.text}\n`;
  return makeAction('save-md', SAVE_MD_LABEL, {
    available: true,
    plan: {
      kind: 'save-md',
      markdown,
      filename: `${title.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').slice(0, 48) || 'hana-message'}.md`,
    },
  });
}
/** 重试上一轮：只对最后一条助手回复开放；流式中禁用并说明原因。 */
function retryAction(message, context, session) {
  if (!isLastMessage(message, context, 'assistant')) {
    return unavailable('retry', RETRY_LABEL, 'not-last', '只有最后一条助手回复可以重试', { hidden: true });
  }
  if (!hasSession(session)) {
    return unavailable('retry', RETRY_LABEL, 'no-session', '没有打开的会话');
  }
  if (context.streaming === true) {
    return unavailable('retry', RETRY_LABEL, 'streaming', '正在生成回复，结束后才能重试');
  }
  const plan = buildRetryRequest(session);
  if (!plan) {
    return unavailable('retry', RETRY_LABEL, 'no-session', '没有打开的会话');
  }
  return makeAction('retry', RETRY_LABEL, { available: true, plan });
}

/** 重发最后一条用户消息：服务端只接受 path，且天然只能作用于最新一条。 */
function replayAction(message, context, session) {
  if (!isLastMessage(message, context, 'user')) {
    return unavailable('replay', REPLAY_LABEL, 'not-last', '只能重发最后一条用户消息', { hidden: true });
  }
  if (!session.path) {
    if (!session.sessionId) {
      return unavailable('replay', REPLAY_LABEL, 'no-session', '没有打开的会话');
    }
    return unavailable('replay', REPLAY_LABEL, 'no-session-path', '缺少会话路径，无法重发');
  }
  if (context.streaming === true) {
    return unavailable('replay', REPLAY_LABEL, 'streaming', '正在生成回复，结束后才能重发');
  }
  const plan = buildReplayRequest(session);
  if (!plan) {
    return unavailable('replay', REPLAY_LABEL, 'no-session-path', '缺少会话路径，无法重发');
  }
  return makeAction('replay', REPLAY_LABEL, { available: true, plan });
}

/** 编辑重发：只做「回填输入框 + 聚焦」的本地计划，不是服务端改写。 */
function editResendAction(message, context, session) {
  if (!isNonEmptyString(message.text)) {
    return unavailable('edit-resend', EDIT_LABEL, 'empty-text', '这条消息没有可回填的文字', { hidden: true });
  }
  if (context.streaming === true) {
    return unavailable('edit-resend', EDIT_LABEL, 'streaming', '正在生成回复，结束后再编辑发送');
  }
  if (!hasSession(session)) {
    return unavailable('edit-resend', EDIT_LABEL, 'no-session', '没有打开的会话');
  }
  return makeAction('edit-resend', EDIT_LABEL, {
    available: true,
    plan: { kind: 'edit', text: message.text },
  });
}

/**
 * 围绕历史消息创建子对话或分支为新会话：纯可用性判定与计划构造，不发 HTTP。
 *
 * @param {'create-sub-conversation'|'fork-session'} id
 * @param {string} label
 * @param {{ role: 'user'|'assistant'|null, text: string, forkTarget: { role: 'user', entryId: string } | { role: 'assistant_turn', turnInputEntryId: string } | null }} message
 * @param {MessageActionContext} context
 * @param {{ sessionId: string, path: string }} session
 */
function sessionBranchAction(id, label, message, context, session) {
  if (!session.sessionId) {
    return unavailable(id, label, 'no-session', '缺少稳定会话标识，暂时不可用');
  }
  const ns = /** @type {any} */ (context?.session)?.namespace;
  if (ns !== 'home' && ns !== 'code') {
    return unavailable(id, label, 'invalid-namespace', '当前会话类型不支持该操作');
  }
  if (context.streaming === true) {
    return unavailable(id, label, 'streaming', '正在生成回复，结束后可用');
  }
  if (!message.forkTarget) {
    return unavailable(id, label, 'no-durable-target', '重新打开会话后可用');
  }
  const note = id === 'fork-session' && message.role === 'assistant' ? '包含本轮完整回复' : '';
  return makeAction(id, label, {
    available: true,
    note,
    plan: {
      kind: id,
      target: message.forkTarget,
      session: context.session,
      sourceRole: message.role,
      quotedText: message.text,
    },
  });
}

/**
 * @typedef {object} MessageActionContext
 * @property {{ sessionId?: string|null, path?: string|null, sessionPath?: string|null, namespace?: string|null } | null} [session]
 * @property {boolean} [streaming]
 * @property {string|number|null} [lastAssistantId]
 * @property {string|number|null} [lastUserId]
 * @property {string} [userName]
 * @property {string} [agentName]
 * @property {boolean} [enableExport] 是否附带「分享 / 存为 .md / 自由选词」导出与扩展入口（默认 false，保持核心五动作契约稳定）
 * @property {boolean} [enableSelectText] 是否单独开启「自由选词」入口（默认跟随 enableExport）
 * @property {boolean} [enableSessionBranches] 是否附带「创建子对话 / 分支为新会话」入口（默认 false，未接入时隐藏）
 */

/**
 * 一条消息能做什么。
 *
 * @param {object} message
 *   { id?, role: 'user'|'assistant', text?, content?, author?, name?, at?, ts?,
 *     isLastAssistant?, isLastUser?, forkTarget? }
 *   text 优先；没有 text 时兼容 content 字符串或文本块数组。
 *   author/name/at/ts 只有引用用得到，缺了就不写进 plan。
 * @param {MessageActionContext} [context]
 *   {
 *     session: { sessionId?, path?, namespace? } | null,
 *     streaming: boolean,             // 当前是否正在生成回复
 *     lastAssistantId?: string|number,
 *     lastUserId?: string|number,
 *     userName?: string,              // 引用时给用户消息兜底说话人
 *     agentName?: string,             // 引用时给助手消息兜底说话人
 *     enableSessionBranches?: boolean
 *   }
 * @returns {{ role: 'user'|'assistant'|null, actions: Array<{
 *   id: 'copy'|'select-text'|'quote'|'share'|'save-md'|'create-sub-conversation'|'fork-session'|'retry'|'replay'|'edit-resend',
 *   label: string,
 *   available: boolean,
 *   hidden: boolean,                 // true = 连入口都不该画（结构性不适用）
 *   reason: string,                  // available=false 时的中文原因
 *   reasonCode: string|null,         // no-session / streaming / not-last / empty-text …
 *   plan: object|null,               // 可用时的执行计划
 *   note?: string                    // 可用时的简短附注（如助手分支覆盖范围）
 * }> }}
 */
export function actionsForMessage(message, context = {}) {
  const normalized = normalizeMessage(message);
  if (!normalized.role) return { role: null, actions: [] };

  const ctx = /** @type {MessageActionContext} */ (context && typeof context === 'object' ? context : {});
  const session = normalizeSession(ctx.session);
  const withSelectText = ctx.enableSelectText === true || (ctx.enableExport === true && ctx.enableSelectText !== false);
  const extraSelectText = withSelectText ? [selectTextAction(normalized)] : [];
  const extraExport = ctx.enableExport === true
    ? [shareAction(normalized, ctx), saveMdAction(normalized, ctx, session)]
    : [];
  const extraBranches = ctx.enableSessionBranches === true
    ? [
      sessionBranchAction('create-sub-conversation', SUB_CONVERSATION_LABEL, normalized, ctx, session),
      sessionBranchAction('fork-session', FORK_SESSION_LABEL, normalized, ctx, session),
    ]
    : [];

  const actions = normalized.role === 'assistant'
    ? [copyAction(normalized), ...extraSelectText, quoteAction(normalized, ctx), ...extraBranches, ...extraExport, retryAction(normalized, ctx, session)]
    : [copyAction(normalized), ...extraSelectText, quoteAction(normalized, ctx), ...extraBranches, ...extraExport, editResendAction(normalized, ctx, session), replayAction(normalized, ctx, session)];

  return { role: normalized.role, actions };
}

/**
 * 重试计划。body 里只放确实存在的字段：sessionId 能让服务端解析 locator，
 * sessionPath 是当前会话路径；两者都没有就返回 null，不发空请求。
 */
export function buildRetryRequest(session) {
  const ref = normalizeSession(session);
  if (!ref.sessionId && !ref.path) return null;
  const body = {};
  if (ref.sessionId) body.sessionId = ref.sessionId;
  if (ref.path) body.sessionPath = ref.path;
  return { kind: 'http', method: 'POST', path: RETRY_PATH, body };
}

/** 重发计划。服务端 replay 只认 path，缺 path 就不构造。 */
export function buildReplayRequest(session) {
  const ref = normalizeSession(session);
  if (!ref.path) return null;
  return {
    kind: 'http',
    method: 'POST',
    path: REPLAY_PATH,
    body: { path: ref.path },
  };
}

/**
 * 复制文本到系统剪贴板。
 *
 * 优先 navigator.clipboard.writeText（安全上下文 + 有用户手势时可用），
 * 失败或不支持时退回 document.execCommand('copy')（老 WebView 的唯一办法）。
 * 无论哪条路失败都返回明确状态，不抛异常。
 *
 * @returns {Promise<{ok: boolean, via?: 'clipboard'|'execCommand', code?: string, message: string}>}
 */
export async function copyTextToClipboard(text, {
  navigator: nav = globalThis.navigator,
  document: doc = globalThis.document,
} = {}) {
  if (!isNonEmptyString(text)) {
    return { ok: false, code: 'empty', message: '没有可复制的文字' };
  }

  const clipboard = nav && nav.clipboard;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return { ok: true, via: 'clipboard', message: '已复制' };
    } catch {
      // 权限/非安全上下文/WebView 限制：继续走 execCommand，不在这里判死刑。
    }
  }

  return copyWithExecCommand(text, doc);
}

/**
 * @param {string} text
 * @param {Document} doc
 * @returns {{ok: boolean, via?: 'clipboard'|'execCommand', code?: string, message: string}}
 */
function copyWithExecCommand(text, doc) {
  if (
    !doc
    || typeof doc.createElement !== 'function'
    || !doc.body
    || typeof doc.execCommand !== 'function'
  ) {
    return { ok: false, code: 'unsupported', message: '当前环境不支持复制，请长按选择文字手动复制' };
  }

  let area = null;
  let previous = null;
  try {
    previous = doc.activeElement || null;
    area = doc.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    if (area.style) {
      area.style.position = 'fixed';
      area.style.top = '-9999px';
      area.style.left = '-9999px';
    }
    doc.body.appendChild(area);
    if (typeof area.focus === 'function') area.focus();
    if (typeof area.select === 'function') area.select();
    if (typeof area.setSelectionRange === 'function') area.setSelectionRange(0, text.length);

    const copied = Boolean(doc.execCommand('copy'));
    if (copied) return { ok: true, via: 'execCommand', message: '已复制' };
    return { ok: false, code: 'copy-failed', message: '复制失败，请长按选择文字手动复制' };
  } catch {
    return { ok: false, code: 'copy-failed', message: '复制失败，请长按选择文字手动复制' };
  } finally {
    if (area && area.parentNode) area.parentNode.removeChild(area);
    if (previous && previous !== doc.body && typeof previous.focus === 'function') {
      try { previous.focus(); } catch { /* 恢复焦点失败不影响复制结果 */ }
    }
  }
}

function normalizeCopyResult(result) {
  if (result && typeof result === 'object' && typeof result.ok === 'boolean') return result;
  if (result === true) return { ok: true, code: 'copied', message: '已复制' };
  return { ok: false, code: 'copy-failed', message: '复制失败，请长按选择文字手动复制' };
}

/**
 * 执行一个操作计划。适配器全部由调用方注入：
 *   api(path, init)        同源请求函数（app 的 createApiClient 即可）
 *   fillComposer(text)     把正文填回输入框并聚焦（不发送）
 *   copy(text)             可选，默认 copyTextToClipboard
 *
 * 成功/失败都返回结果对象，绝不抛异常；HTTP 409 归为 session-busy。
 */
export async function runMessageAction(action, adapters = {}) {
  const plan = action && action.available === true && action.plan
    ? action.plan
    : null;
  if (!plan || typeof plan !== 'object') {
    return { ok: false, code: 'unavailable', message: action?.reason || '这个操作当前不可用' };
  }

  try {
    if (plan.kind === 'copy') {
      const copy = typeof adapters.copy === 'function' ? adapters.copy : copyTextToClipboard;
      return normalizeCopyResult(await copy(plan.text));
    }

    if (plan.kind === 'edit') {
      if (typeof adapters.fillComposer !== 'function') {
        return { ok: false, code: 'composer-unavailable', message: '输入框不可用，无法编辑重发' };
      }
      await adapters.fillComposer(plan.text);
      return { ok: true, code: 'composer-filled', message: '已填回输入框，确认后发送' };
    }

    // 引用不走通用执行器：本模块只产出 plan，引用条与拼正文由 app 层接管。
    // 这里显式返回，不让它落到下面的 unknown-plan。
    if (plan.kind === 'quote') {
      return { ok: false, code: 'quote-delegated', message: '引用由消息菜单直接处理，不经过执行器' };
    }

    if (plan.kind === 'select-text') {
      return { ok: true, code: 'select-text-delegated', message: '自由选词已由菜单弹层接管' };
    }

    if (plan.kind === 'create-sub-conversation' || plan.kind === 'fork-session') {
      return { ok: false, code: 'branch-delegated', message: '子对话与分支操作由消息菜单直接处理，不经过执行器' };
    }

    if (plan.kind === 'share') {
      if (typeof adapters.shareText === 'function') {
        const sent = await adapters.shareText({ text: plan.text, title: plan.title || '' });
        if (sent) return { ok: true, code: 'shared', message: '已调起系统分享' };
      }
      const nav = adapters.navigator || globalThis.navigator;
      if (nav && typeof nav.share === 'function') {
        try {
          await nav.share({ ...(plan.title ? { title: plan.title } : {}), text: plan.text });
          return { ok: true, code: 'shared', message: '已分享' };
        } catch (shareErr) {
          if (shareErr?.name === 'AbortError') return { ok: true, code: 'share-cancelled', message: '' };
        }
      }
      const copy = typeof adapters.copy === 'function' ? adapters.copy : copyTextToClipboard;
      const copied = normalizeCopyResult(await copy(plan.text));
      return copied.ok
        ? { ok: true, code: 'copied-fallback', message: '已复制，可直接去其他应用粘贴' }
        : copied;
    }

    if (plan.kind === 'save-md') {
      if (typeof adapters.saveTextFile === 'function') {
        const saved = await adapters.saveTextFile(plan.markdown, plan.filename);
        if (saved && saved.ok) {
          return { ok: true, code: 'saved-md', message: `已保存到 下载/Hana/${saved.uri || plan.filename}` };
        }
        if (saved && saved.error && saved.error !== 'unsupported') {
          return { ok: false, code: 'save-md-failed', message: '保存 Markdown 失败' };
        }
      }
      const doc = adapters.document || globalThis.document;
      const URLImpl = adapters.URL || globalThis.URL;
      if (doc && typeof doc.createElement === 'function' && typeof Blob === 'function' && typeof URLImpl?.createObjectURL === 'function') {
        const blob = new Blob([plan.markdown], { type: 'text/markdown;charset=utf-8' });
        const href = URLImpl.createObjectURL(blob);
        const anchor = doc.createElement('a');
        anchor.href = href;
        anchor.download = plan.filename || 'hana-message.md';
        anchor.style.display = 'none';
        doc.body?.appendChild?.(anchor);
        try { anchor.click?.(); } finally {
          anchor.parentNode?.removeChild?.(anchor);
          if (typeof URLImpl.revokeObjectURL === 'function') {
            setTimeout(() => { try { URLImpl.revokeObjectURL(href); } catch {} }, 1000);
          }
        }
        return { ok: true, code: 'saved-md', message: `已开始下载 ${plan.filename || 'hana-message.md'}` };
      }
      return { ok: false, code: 'save-md-unsupported', message: '当前环境不支持导出 .md 文件' };
    }

    if (plan.kind === 'http') {
      if (typeof adapters.api !== 'function') {
        return { ok: false, code: 'api-unavailable', message: '请求执行器未注入' };
      }
      const response = await adapters.api(plan.path, {
        method: plan.method || 'POST',
        body: JSON.stringify(plan.body || {}),
      });
      return { ok: true, code: 'request-ok', message: '已提交', response };
    }

    return { ok: false, code: 'unknown-plan', message: '不支持的操作类型' };
  } catch (err) {
    const status = err && typeof err === 'object' ? err.status : undefined;
    const serverCode = err?.body?.error || err?.code || '';
    if (plan.kind === 'http' && status === 409 && (serverCode === 'session_busy' || /session_busy/.test(String(err?.message || '')))) {
      return { ok: false, code: 'session-busy', status, message: '会话正在生成回复，稍后再试' };
    }
    if (plan.kind === 'copy') {
      return { ok: false, code: 'copy-failed', message: '复制失败，请长按选择文字手动复制' };
    }
    if (plan.kind === 'edit') {
      return { ok: false, code: 'composer-failed', message: '输入框写入失败，请手动复制' };
    }
    return {
      ok: false,
      code: 'request-failed',
      status,
      message: `请求失败：${err?.message || String(err)}`,
    };
  }
}

const QUICK_ACTION_IDS = new Set(['copy', 'select-text', 'quote', 'share']);
const BRANCH_ACTION_IDS = new Set(['create-sub-conversation', 'fork-session']);

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * 动作图标的纯矢量描述（无 innerHTML，兼容最小 DOM 测试夹具）。
 * @type {Record<string, Array<[string, Record<string, string>]>>}
 */
const ACTION_ICON_SHAPES = {
  copy: [
    ['rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
  ],
  'select-text': [
    ['path', { d: 'M4 7V4h3' }],
    ['path', { d: 'M20 7V4h-3' }],
    ['path', { d: 'M4 17v3h3' }],
    ['path', { d: 'M20 17v3h-3' }],
    ['path', { d: 'M8 9h8' }],
    ['path', { d: 'M8 15h5' }],
  ],
  quote: [
    ['path', { d: 'M9 14L4 9l5-5' }],
    ['path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }],
  ],
  share: [
    ['circle', { cx: '18', cy: '5', r: '2.5' }],
    ['circle', { cx: '6', cy: '12', r: '2.5' }],
    ['circle', { cx: '18', cy: '19', r: '2.5' }],
    ['path', { d: 'M8.2 10.7l7.6-4.4' }],
    ['path', { d: 'M8.2 13.3l7.6 4.4' }],
  ],
  'create-sub-conversation': [
    ['path', { d: 'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z' }],
    ['path', { d: 'M9 12h6' }],
    ['path', { d: 'M12 9v6' }],
  ],
  'fork-session': [
    ['circle', { cx: '6', cy: '6', r: '2.5' }],
    ['circle', { cx: '18', cy: '6', r: '2.5' }],
    ['circle', { cx: '6', cy: '18', r: '2.5' }],
    ['path', { d: 'M6 8.5v7' }],
    ['path', { d: 'M18 8.5c0 4-3 5.5-12 5.5' }],
  ],
  'save-md': [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['path', { d: 'M14 2v6h6' }],
    ['path', { d: 'M9 15l2 2 4-4' }],
  ],
  retry: [
    ['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }],
    ['path', { d: 'M3 3v5h5' }],
  ],
  'edit-resend': [
    ['path', { d: 'M12 20h9' }],
    ['path', { d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z' }],
  ],
  replay: [
    ['path', { d: 'M22 2L11 13' }],
    ['path', { d: 'M22 2l-7 20-4-9-9-4 20-7z' }],
  ],
};

/**
 * 构造纯矢量图标节点；假 DOM 无 createElementNS 时回落为空 span，绝不注入文本。
 * @param {Document} doc
 * @param {string} actionId
 * @param {number} [size]
 */
function buildActionIcon(doc, actionId, size = 18) {
  const shapes = ACTION_ICON_SHAPES[actionId];
  if (!shapes || typeof doc?.createElementNS !== 'function') {
    const fallback = doc.createElement('span');
    fallback.className = 'msg-actions-icon-svg';
    fallback.setAttribute('aria-hidden', 'true');
    return fallback;
  }
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'msg-actions-icon-svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of shapes) {
    const node = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v);
    }
    svg.appendChild(node);
  }
  return svg;
}

/**
 * 底部操作菜单。
 *
 * 只 append 到调用方给的 mount（通常是一个全屏浮层或 document.body），
 * 不读取、不改写入参消息节点。open() 自己计算 actionsForMessage，hidden
 * 为 true 的操作不画；不可用的操作画出来但不可点，并显示原因。
 *
 * @param {object} [options]
 * @param {Element} [options.mount] 菜单挂载容器（必须支持 appendChild）
 * @param {(payload: {action: object, message: object, context: object}) => any} [options.onRun]
 * @param {(err: Error) => void} [options.onError] onRun 同步抛错或异步 reject 时调用
 * @param {Document} [options.document]
 * @returns {{ open: Function, openBranchMenu: Function, closeBranchMenu: Function, close: Function, destroy: Function, isOpen: Function }}
 */
export function createMessageActionsMenu({
  mount,
  onRun,
  onError,
  document: doc = globalThis.document,
} = {}) {
  if (!mount || typeof mount.appendChild !== 'function') {
    throw new TypeError('createMessageActionsMenu requires { mount }');
  }

  let root = null;
  let panel = null;
  let list = null;
  let cancelButton = null;
  let selectRoot = null;
  let selectPanel = null;
  let selectHintEl = null;
  let selectBodyEl = null;
  let selectTextEl = null;
  let branchRoot = null;
  let branchPanel = null;
  let branchList = null;
  let branchAnchor = null;
  let itemButtons = [];
  let openState = null;
  let savedFocus = null;
  let outsideClickHost = null;
  let disposed = false;

  const DEFAULT_SELECT_HINT = '长按拖动选择需要的句子、色号或命令';
  /** 轻浮卡里分支项可用时的辅助说明（不占 .msg-actions-reason，避免混淆不可用原因）。 */
  const BRANCH_HINTS = {
    'create-sub-conversation': '挂在当前主会话下，随时可返回',
    'fork-session': '从这条消息分出独立平级会话',
  };

  function reportError(err) {
    if (typeof onError === 'function') {
      try { onError(err); } catch { /* 调用方的错误处理也不能拖垮菜单 */ }
      return;
    }
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[message-actions]', err);
    }
  }

  function ensureDom() {
    if (disposed) return false;
    if (root) return true;
    if (!doc || typeof doc.createElement !== 'function') return false;

    root = doc.createElement('div');
    root.className = 'msg-actions';
    root.hidden = true;
    root.setAttribute('role', 'presentation');

    root.addEventListener('click', (event) => {
      if (event && event.target === root) close();
    });
    root.addEventListener('keydown', (event) => {
      if (!event || event.key !== 'Escape') return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      close();
    });

    panel = doc.createElement('div');
    panel.className = 'msg-actions-panel';
    panel.tabIndex = -1;
    panel.setAttribute('role', 'menu');
    panel.setAttribute('aria-label', '消息操作');

    const handle = doc.createElement('div');
    handle.className = 'msg-actions-handle';
    handle.setAttribute('aria-hidden', 'true');

    const title = doc.createElement('div');
    title.className = 'msg-actions-title';
    title.textContent = '消息操作';

    list = doc.createElement('div');
    list.className = 'msg-actions-list';

    cancelButton = doc.createElement('button');
    cancelButton.type = 'button';
    cancelButton.className = 'msg-actions-cancel';
    cancelButton.textContent = '取消';
    cancelButton.addEventListener('click', () => close());

    panel.appendChild(handle);
    panel.appendChild(title);
    panel.appendChild(list);
    panel.appendChild(cancelButton);
    root.appendChild(panel);
    mount.appendChild(root);
    return true;
  }

  function clearActiveSelection() {
    const win = doc?.defaultView || globalThis.window;
    const sel = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
    if (sel && typeof sel.removeAllRanges === 'function') {
      try { sel.removeAllRanges(); } catch {}
    }
  }

  function readSelectedText() {
    const win = doc?.defaultView || globalThis.window;
    const sel = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
    if (!sel) return '';
    return String(sel.toString() || '');
  }

  function selectAllOverlayText() {
    if (!selectTextEl) return false;
    const win = doc?.defaultView || globalThis.window;
    const sel = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
    if (!sel || typeof doc?.createRange !== 'function' || typeof sel.removeAllRanges !== 'function'
      || typeof sel.addRange !== 'function') {
      return false;
    }
    try {
      const range = doc.createRange();
      range.selectNodeContents(selectTextEl);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    } catch {
      return false;
    }
  }

  function ensureSelectDom() {
    if (disposed) return false;
    if (selectRoot) return true;
    if (!doc || typeof doc.createElement !== 'function') return false;

    selectRoot = doc.createElement('div');
    selectRoot.className = 'msg-select';
    selectRoot.hidden = true;
    selectRoot.setAttribute('role', 'dialog');
    selectRoot.setAttribute('aria-modal', 'true');
    selectRoot.setAttribute('aria-label', '自由选词');

    selectRoot.addEventListener('click', (event) => {
      if (event && event.target === selectRoot) close();
    });
    selectRoot.addEventListener('keydown', (event) => {
      if (!event || event.key !== 'Escape') return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      close();
    });

    selectPanel = doc.createElement('div');
    selectPanel.className = 'msg-select-panel';
    selectPanel.tabIndex = -1;

    const head = doc.createElement('div');
    head.className = 'msg-select-head';

    const titleWrap = doc.createElement('div');
    titleWrap.className = 'msg-select-title-wrap';
    const title = doc.createElement('div');
    title.className = 'msg-select-title';
    title.textContent = SELECT_TEXT_LABEL;
    selectHintEl = doc.createElement('div');
    selectHintEl.className = 'msg-select-hint';
    selectHintEl.textContent = DEFAULT_SELECT_HINT;
    titleWrap.appendChild(title);
    titleWrap.appendChild(selectHintEl);

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'msg-select-close';
    closeBtn.textContent = '关闭';
    closeBtn.addEventListener('click', () => close());

    head.appendChild(titleWrap);
    head.appendChild(closeBtn);

    selectBodyEl = doc.createElement('div');
    selectBodyEl.className = 'msg-select-body';
    selectTextEl = doc.createElement('div');
    selectTextEl.className = 'msg-select-text';
    selectBodyEl.appendChild(selectTextEl);

    const foot = doc.createElement('div');
    foot.className = 'msg-select-foot';

    const selectAllBtn = doc.createElement('button');
    selectAllBtn.type = 'button';
    selectAllBtn.className = 'msg-select-btn';
    selectAllBtn.setAttribute('data-select-action', 'select-all');
    selectAllBtn.textContent = '全选';
    selectAllBtn.addEventListener('click', () => {
      const ok = selectAllOverlayText();
      if (selectHintEl) {
        selectHintEl.textContent = ok ? '已全选，可点复制选中或用系统菜单复制' : DEFAULT_SELECT_HINT;
      }
    });

    const copySelBtn = doc.createElement('button');
    copySelBtn.type = 'button';
    copySelBtn.className = 'msg-select-btn msg-select-btn-primary';
    copySelBtn.setAttribute('data-select-action', 'copy-selection');
    copySelBtn.textContent = '复制选中';
    copySelBtn.addEventListener('click', async () => {
      const selected = readSelectedText();
      if (!isNonEmptyString(selected)) {
        if (selectHintEl) selectHintEl.textContent = '请先长按拖动选中片段，或点「全选」后再复制';
        return;
      }
      const res = await copyTextToClipboard(selected, { document: doc });
      if (res.ok) {
        close();
      } else if (selectHintEl) {
        selectHintEl.textContent = res.message || '复制失败，请使用系统复制菜单';
      }
    });

    foot.appendChild(selectAllBtn);
    foot.appendChild(copySelBtn);

    selectPanel.appendChild(head);
    selectPanel.appendChild(selectBodyEl);
    selectPanel.appendChild(foot);
    selectRoot.appendChild(selectPanel);
    mount.appendChild(selectRoot);
    return true;
  }

  function openSelectOverlay(text) {
    if (!ensureSelectDom()) return false;
    if (root) root.hidden = true;
    selectTextEl.textContent = String(text ?? '');
    if (selectHintEl) selectHintEl.textContent = DEFAULT_SELECT_HINT;
    if (selectBodyEl) selectBodyEl.scrollTop = 0;
    clearActiveSelection();
    selectRoot.hidden = false;
    if (selectPanel && typeof selectPanel.focus === 'function') {
      try { selectPanel.focus({ preventScroll: true }); } catch {
        try { selectPanel.focus(); } catch {}
      }
    }
    return true;
  }

  function clearBranchAnchor() {
    if (branchAnchor && branchAnchor.classList) {
      branchAnchor.classList.remove('is-active');
    }
    branchAnchor = null;
  }

  /**
   * 分支浮卡可见时的卡外 click：先吃掉这次点击，再关闭浮卡。
   *
   * 为什么要挂在 body 捕获阶段：外壳已经 pointer-events:none，卡外轻点的真实目标是正文
   * 里被挡住的控件；不消费的话，「关闭浮卡」会顺手触发底下的动作。卡片内部的点击不拦，
   * 两项分支按钮照旧各走一次。
   *
   * 卡外首点（含输入框）只关闭、不把焦点交给底层控件：旧全屏遮罩本来就不让首点命中
   * 下层控件，这里保持同一语义；要输入就再点一次。
   */
  function handleBranchOutsideClick(event) {
    if (!branchRoot || branchRoot.hidden !== false) return;
    if (branchPanel && typeof branchPanel.contains === 'function' && branchPanel.contains(event?.target)) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (event && typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    close();
  }

  function ensureBranchDom() {
    if (disposed) return false;
    if (branchRoot) return true;
    if (!doc || typeof doc.createElement !== 'function') return false;

    branchRoot = doc.createElement('div');
    branchRoot.className = 'msg-branch-pop-backdrop';
    branchRoot.hidden = true;
    branchRoot.setAttribute('role', 'presentation');

    branchRoot.addEventListener('click', (event) => {
      if (event && event.target === branchRoot) close();
    });
    branchRoot.addEventListener('keydown', (event) => {
      if (!event || event.key !== 'Escape') return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      close();
    });

    branchPanel = doc.createElement('div');
    branchPanel.className = 'msg-branch-pop';
    branchPanel.tabIndex = -1;
    branchPanel.setAttribute('role', 'menu');
    branchPanel.setAttribute('aria-label', '分支操作');

    branchList = doc.createElement('div');
    branchList.className = 'msg-branch-pop-list';

    branchPanel.appendChild(branchList);
    branchRoot.appendChild(branchPanel);
    mount.appendChild(branchRoot);

    // 监听只建一次（ensureBranchDom 成功后不会再进），destroy 时移除。
    // 只处理 click，不碰 touchmove/scroll 热路径；滚动仍由 message-menu-wiring 的 scroll 关卡收起浮卡。
    outsideClickHost = doc.body || null;
    if (outsideClickHost && typeof outsideClickHost.addEventListener === 'function') {
      outsideClickHost.addEventListener('click', handleBranchOutsideClick, true);
    }
    return true;
  }

  function positionBranchPopover(anchor) {
    if (!branchPanel || !branchPanel.style) return;
    const win = doc?.defaultView || globalThis.window;
    const winW = Number(win?.innerWidth || 0);
    const winH = Number(win?.innerHeight || 0);
    const rect = anchor && typeof anchor.getBoundingClientRect === 'function'
      ? anchor.getBoundingClientRect()
      : null;
    if (!rect || (rect.width === 0 && rect.height === 0) || winW <= 0 || winH <= 0) {
      branchPanel.style.left = '';
      branchPanel.style.right = '';
      branchPanel.style.margin = '';
      branchPanel.style.top = '';
      branchPanel.style.width = '';
      branchPanel.style.bottom = '';
      return;
    }
    const margin = 12;
    const popW = Math.min(288, Math.max(220, winW - margin * 2));
    branchPanel.style.width = `${popW}px`;
    const popH = Number(branchPanel.offsetHeight || 0) || 136;
    const left = Math.min(Math.max(margin, rect.right - popW), Math.max(margin, winW - popW - margin));
    const belowTop = rect.bottom + 8;
    const fitsBelow = belowTop + popH <= winH - margin;
    const top = fitsBelow ? belowTop : Math.max(margin, rect.top - popH - 8);
    branchPanel.style.left = `${Math.round(left)}px`;
    branchPanel.style.right = 'auto';
    branchPanel.style.margin = '0';
    branchPanel.style.top = `${Math.round(top)}px`;
    branchPanel.style.bottom = 'auto';
  }

  function createActionButton(action, variant, { showBranchHint = false } = {}) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = variant === 'tile'
      ? 'msg-actions-item msg-actions-tile'
      : 'msg-actions-item msg-actions-row';
    button.setAttribute('data-action', action.id);
    button.setAttribute('role', 'menuitem');

    const iconWrap = doc.createElement('span');
    iconWrap.className = variant === 'branch'
      ? 'msg-actions-icon msg-actions-icon-accent'
      : 'msg-actions-icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.appendChild(buildActionIcon(doc, action.id, variant === 'tile' ? 18 : 16));
    button.appendChild(iconWrap);

    const label = doc.createElement('span');
    label.className = 'msg-actions-label';
    label.textContent = action.label;

    if (variant === 'tile') {
      button.appendChild(label);
    } else {
      const copy = doc.createElement('span');
      copy.className = 'msg-actions-copy';
      copy.appendChild(label);
      if (!action.available) {
        const reason = doc.createElement('span');
        reason.className = 'msg-actions-reason';
        reason.textContent = action.reason;
        copy.appendChild(reason);
      } else if (action.note) {
        const noteEl = doc.createElement('span');
        noteEl.className = 'msg-actions-reason';
        noteEl.textContent = action.note;
        copy.appendChild(noteEl);
      } else if (showBranchHint && BRANCH_HINTS[action.id]) {
        const desc = doc.createElement('span');
        desc.className = 'msg-actions-desc';
        desc.textContent = BRANCH_HINTS[action.id];
        copy.appendChild(desc);
      }
      button.appendChild(copy);
    }

    if (!action.available) {
      button.disabled = true;
      button.setAttribute('aria-disabled', 'true');
      button.title = action.reason;
    } else {
      button.addEventListener('click', () => choose(action));
    }

    return button;
  }

  function render(actions) {
    for (const node of [...list.children]) list.removeChild(node);
    itemButtons = [];

    const quickActions = [];
    const branchActions = [];
    const secondaryActions = [];

    for (const action of actions) {
      if (QUICK_ACTION_IDS.has(action.id) && action.available && !action.note) {
        quickActions.push(action);
      } else if (BRANCH_ACTION_IDS.has(action.id)) {
        branchActions.push(action);
      } else {
        secondaryActions.push(action);
      }
    }

    if (quickActions.length) {
      const grid = doc.createElement('div');
      grid.className = 'msg-actions-grid';
      grid.setAttribute('data-cols', String(Math.min(quickActions.length, 4)));
      for (const action of quickActions) {
        const button = createActionButton(action, 'tile');
        grid.appendChild(button);
        itemButtons.push(button);
      }
      list.appendChild(grid);
    }

    if (branchActions.length) {
      const group = doc.createElement('div');
      group.className = 'msg-actions-group msg-actions-group-branch';
      for (const action of branchActions) {
        const button = createActionButton(action, 'branch');
        group.appendChild(button);
        itemButtons.push(button);
      }
      list.appendChild(group);
    }

    if (secondaryActions.length) {
      const group = doc.createElement('div');
      group.className = 'msg-actions-group msg-actions-group-secondary';
      for (const action of secondaryActions) {
        const button = createActionButton(action, 'row');
        group.appendChild(button);
        itemButtons.push(button);
      }
      list.appendChild(group);
    }
  }

  function choose(action) {
    const current = openState;
    if (action?.id === 'select-text') {
      const text = action?.plan?.text ?? current?.message?.text ?? '';
      if (openSelectOverlay(text)) return;
    }
    close();
    if (!current || typeof onRun !== 'function') return;
    try {
      const pending = onRun({
        action,
        message: current.message,
        context: current.context,
      });
      if (pending && typeof pending.then === 'function') {
        Promise.resolve(pending).catch((err) => reportError(err));
      }
    } catch (err) {
      reportError(err);
    }
  }

  /**
   * @param {object} [params]
   * @param {object} [params.message]
   * @param {MessageActionContext} [params.context]
   */
  function open({ message, context } = {}) {
    if (disposed) return false;
    const result = actionsForMessage(message, context);
    const visible = result.actions.filter((action) => !action.hidden);
    if (!visible.length) {
      close();
      return false;
    }
    if (!ensureDom()) return false;
    if (selectRoot) selectRoot.hidden = true;
    if (branchRoot) branchRoot.hidden = true;
    clearBranchAnchor();

    openState = {
      message,
      context: context && typeof context === 'object' ? context : {},
    };
    render(visible);
    savedFocus = doc.activeElement || null;
    root.hidden = false;

    // 焦点停在无轮廓容器上（panel tabIndex=-1）：键盘 Tab/Escape 仍可接管，但触屏长按打开时不会给第一项「复制全文」套上蓝色焦点框。
    if (panel && typeof panel.focus === 'function') {
      try { panel.focus({ preventScroll: true }); } catch {
        try { panel.focus(); } catch { /* 焦点不是功能必需 */ }
      }
    }
    return true;
  }

  /**
   * 尾注「分支」图标点击后的二选一轻浮卡：只展示「创建子对话 / 分支为新会话」。
   * @param {object} [params]
   * @param {object} [params.message]
   * @param {MessageActionContext} [params.context]
   * @param {Element|null} [params.anchor]
   */
  function openBranchMenu({ message, context, anchor = null } = {}) {
    if (disposed) return false;
    if (anchor && branchRoot && branchRoot.hidden === false && branchAnchor === anchor) {
      close();
      return false;
    }
    const result = actionsForMessage(message, context);
    const branchActions = result.actions.filter(
      (action) => !action.hidden && BRANCH_ACTION_IDS.has(action.id),
    );
    if (!branchActions.length) {
      close();
      return false;
    }
    if (!ensureBranchDom()) return false;
    if (root) root.hidden = true;
    if (selectRoot) selectRoot.hidden = true;
    clearBranchAnchor();

    openState = {
      message,
      context: context && typeof context === 'object' ? context : {},
    };
    for (const node of [...branchList.children]) branchList.removeChild(node);
    for (const action of branchActions) {
      branchList.appendChild(createActionButton(action, 'branch', { showBranchHint: true }));
    }

    if (anchor && anchor.classList) {
      branchAnchor = anchor;
      branchAnchor.classList.add('is-active');
    }

    savedFocus = doc.activeElement || null;
    branchRoot.hidden = false;
    positionBranchPopover(anchor);

    if (branchPanel && typeof branchPanel.focus === 'function') {
      try { branchPanel.focus({ preventScroll: true }); } catch {
        try { branchPanel.focus(); } catch { /* 焦点不是功能必需 */ }
      }
    }
    return true;
  }

  function closeBranchMenu() {
    if (branchRoot && branchRoot.hidden === false) close();
  }

  function close() {
    const wasOpen = Boolean(
      (root && root.hidden === false)
      || (selectRoot && selectRoot.hidden === false)
      || (branchRoot && branchRoot.hidden === false),
    );
    if (root) root.hidden = true;
    if (selectRoot) selectRoot.hidden = true;
    if (branchRoot) branchRoot.hidden = true;
    clearBranchAnchor();
    clearActiveSelection();
    openState = null;
    const focusTarget = savedFocus;
    savedFocus = null;
    // 不把焦点还给输入框：长按消息时输入框可能还处于聚焦态，还回去会把键盘重新弹起来。
    const editable = focusTarget && (
      focusTarget.isContentEditable === true
      || ['INPUT', 'TEXTAREA', 'SELECT'].includes(String(focusTarget.tagName || '').toUpperCase())
    );
    if (wasOpen && focusTarget && !editable && focusTarget !== doc?.body && typeof focusTarget.focus === 'function') {
      try { focusTarget.focus(); } catch { /* 恢复焦点失败不影响关闭 */ }
    }
  }

  function destroy() {
    disposed = true;
    if (outsideClickHost) {
      if (typeof outsideClickHost.removeEventListener === 'function') {
        outsideClickHost.removeEventListener('click', handleBranchOutsideClick, true);
      }
      outsideClickHost = null;
    }
    clearBranchAnchor();
    clearActiveSelection();
    if (root && root.parentNode) root.parentNode.removeChild(root);
    if (selectRoot && selectRoot.parentNode) selectRoot.parentNode.removeChild(selectRoot);
    if (branchRoot && branchRoot.parentNode) branchRoot.parentNode.removeChild(branchRoot);
    root = null;
    panel = null;
    list = null;
    cancelButton = null;
    selectRoot = null;
    selectPanel = null;
    selectHintEl = null;
    selectBodyEl = null;
    selectTextEl = null;
    branchRoot = null;
    branchPanel = null;
    branchList = null;
    itemButtons = [];
    openState = null;
    savedFocus = null;
  }

  function isOpen() {
    return Boolean(
      (root && root.hidden === false)
      || (selectRoot && selectRoot.hidden === false)
      || (branchRoot && branchRoot.hidden === false),
    );
  }

  return { open, openBranchMenu, closeBranchMenu, close, destroy, isOpen };
}
