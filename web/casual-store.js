/* web/casual-store.js — 闲聊通道的状态机（无 DOM、无网络、零 import）
 *
 * 只依赖注入进来的 casual client（鸭子类型：getAgentId / setAgentId / loadSummary /
 * loadPage / send / markRead），不 import casual-client.js，也不碰任何其它功能模块，
 * 因此可以在 node 里用假 client + 假定时器完整单测。
 *
 * 对外快照（每次 onState 都传一份不可变副本）：
 *   {
 *     agentId,        // 当前闲聊对象
 *     entries,        // 服务端条目 + 尚未被服务端确认的本地乐观条目，按 occurredAt → id 排序
 *     hasMore,        // 是否还有更早的历史
 *     typing,         // 宿主是否正在输入
 *     unread,         // 摘要里的未读数（markReadThrough 到最新 agent 条目后本地清零）
 *     preview,        // 摘要里的最近一条预览 {text, occurredAt, previewKind?} | null（额外字段，供列表项）
 *     loading,        // 首屏 / 手动 refresh 进行中
 *     loadingEarlier, // loadEarlier 进行中
 *     error,          // 最近一次失败（Error | null）
 *     sending,        // Map<clientMessageId, {clientMessageId, payload, status, error, entryId, sentAt}>
 *   }
 *
 * 本地乐观条目在 Entry 形状上额外带：local:true / pending / failed / confirmed / error / payload。
 * 合并规则：按 id（缺失时回退 sourceEntryId）去重、按 occurredAt 再按 id 排序、服务端条目优先于本地 pending。
 */

const POLL_ERROR_THRESHOLD = 3;

/**
 * @typedef {object} CasualStoreClient
 * @property {() => string|null} getAgentId
 * @property {(id: string) => string} setAgentId
 * @property {() => Promise<object>} loadSummary
 * @property {(options?: { before?: string }) => Promise<object>} loadPage
 * @property {(message?: object) => Promise<{ entryId?: string, entries?: object[], reset?: boolean }>} send
 * @property {(entryId: string) => Promise<object>} markRead
 * @property {(input: { callId?: string, cardId?: string, callEntryId?: string }) => Promise<object>} [saveCallCard]
 */

/**
 * @typedef {object} CasualStoreState
 * @property {string|null} agentId
 * @property {readonly object[]} entries
 * @property {boolean} hasMore
 * @property {boolean} typing
 * @property {number} unread
 * @property {object|null} preview
 * @property {boolean} loading
 * @property {boolean} loadingEarlier
 * @property {Error|null} error
 * @property {Map<string, object>} sending
 */

/**
 * @param {object} [options]
 * @param {CasualStoreClient} [options.client] casual client（鸭子类型：getAgentId / setAgentId / loadSummary / loadPage / send / markRead）
 * @param {() => number} [options.now]
 * @param {number} [options.pollMs]
 * @param {(fn: Function, ms: number) => any} [options.setTimer]
 * @param {(handle: any) => void} [options.clearTimer]
 * @param {(state: CasualStoreState) => void} [options.onState]
 */
export function createCasualStore({
  client,
  now = () => Date.now(),
  pollMs = 4000,
  setTimer,
  clearTimer,
  onState,
} = {}) {
  if (!client || typeof client !== 'object') {
    throw new TypeError('createCasualStore 需要注入 casual client');
  }
  for (const method of ['getAgentId', 'setAgentId', 'loadSummary', 'loadPage', 'send', 'markRead']) {
    if (typeof client[method] !== 'function') {
      throw new TypeError(`createCasualStore 的 client 缺少 ${method}() 方法`);
    }
  }
  if (typeof now !== 'function') throw new TypeError('createCasualStore 的 now 必须是函数');

  const setTimerImpl = typeof setTimer === 'function' ? setTimer : (fn, ms) => {
    const handle = /** @type {number | { unref?: () => void }} */ (globalThis.setTimeout(fn, ms));
    // Node 里让进程在只剩轮询定时器时能退出：否则一个 30 秒的兜底轮询会把测试/脚本挂住。
    // 浏览器里 setTimeout 返回数字，没有 unref，这行等于不存在。
    if (handle && typeof handle !== 'number' && typeof handle.unref === 'function') handle.unref();
    return handle;
  };
  const clearTimerImpl = typeof clearTimer === 'function' ? clearTimer : (handle) => globalThis.clearTimeout(handle);

  /* ---------------- 内部状态 ---------------- */

  let agentId = client.getAgentId() || null;
  let entries = []; // 合并后的对内外条目
  let serverEntries = []; // 服务端条目（服务端返回顺序仅作插入顺序）
  const serverIndex = new Map(); // id（回退 sourceEntryId）→ serverEntries 下标
  const localEntries = new Map(); // clientMessageId → 本地乐观条目
  const sending = new Map(); // clientMessageId → 发送状态

  let hasMore = false;
  let typing = false;
  let unread = 0;
  let preview = null;
  let loading = false;
  let loadingEarlier = false;
  let error = null;
  let loadedEarlier = false;

  let opened = false;
  let pollGen = 0;
  // 登录上下文代次：reset / 换 agent 时推进。同一个 agent 重登也必须让旧请求作废。
  let contextEpoch = 0;
  // 摘要代次：WS 推送和本地更新（已读清零 / reset）各推一次。摘要请求发起时记下它，
  // 回来时如果已经变了，说明手上这份摘要比本地状态旧，不能拿它盖掉 unread / preview。
  let summarySeq = 0;
  let pollFailures = 0;
  let timerHandle = null;
  let refreshPromise = null;
  // 实际轮询间隔：WS 连着的时候可以放得很大，断线了再收回来。
  let currentPollMs = pollMs;

  const reportedRead = new Set(); // 已成功上报的 entryId
  let readInFlight = null; // { entryId, promise }

  /* ---------------- 小工具 ---------------- */

  function toError(value) {
    return value instanceof Error ? value : new Error(String(value));
  }

  /**
   * @template T
   * @param {() => T | PromiseLike<T>} thunk
   * @returns {Promise<{ ok: true, value: T } | { ok: false, error: unknown }>}
   */
  function settle(thunk) {
    try {
      return Promise.resolve(thunk()).then(
        (value) => ({ ok: true, value }),
        (reason) => ({ ok: false, error: reason }),
      );
    } catch (reason) {
      return Promise.resolve({ ok: false, error: reason });
    }
  }

  function timeOf(entry) {
    const ms = Date.parse(entry && entry.occurredAt);
    return Number.isFinite(ms) ? ms : 0;
  }

  function compareEntries(a, b) {
    const delta = timeOf(a) - timeOf(b);
    if (delta !== 0) return delta;
    const idA = String(a && a.id != null ? a.id : '');
    const idB = String(b && b.id != null ? b.id : '');
    if (idA === idB) return 0;
    return idA < idB ? -1 : 1;
  }

  function defaultMessageId() {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      try {
        return cryptoObj.randomUUID();
      } catch {
        // 非安全上下文下退回时间戳+随机数
      }
    }
    return `casual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function stamp() {
    const value = Number(now());
    const ms = Number.isFinite(value) ? value : Date.now();
    return new Date(ms).toISOString();
  }

  /* ---------------- 快照 ---------------- */

  function snapshotEntry(entry) {
    // item / payload 里可能有 block、attachments 等嵌套结构：深拷贝后冻结，
    // 既不把内部引用递给监听器，也不会因为监听器改动而反噬重试用的 payload。
    const copy = {
      ...entry,
      item: cloneAndFreeze(entry.item),
    };
    if (entry.payload) copy.payload = cloneAndFreeze(entry.payload);
    return Object.freeze(copy);
  }

  function cloneAndFreeze(value) {
    if (Array.isArray(value)) {
      return Object.freeze(value.map((item) => cloneAndFreeze(item)));
    }
    if (value && typeof value === 'object') {
      const copy = {};
      for (const key of Object.keys(value)) copy[key] = cloneAndFreeze(value[key]);
      return Object.freeze(copy);
    }
    return value;
  }

  function snapshotSending() {
    const copy = new Map();
    for (const [key, value] of sending) {
      copy.set(key, Object.freeze({ ...value }));
    }
    return copy;
  }

  function snapshot() {
    return Object.freeze({
      agentId,
      entries: Object.freeze(entries.map(snapshotEntry)),
      hasMore,
      typing,
      unread,
      preview: preview ? Object.freeze({ ...preview }) : null,
      loading,
      loadingEarlier,
      error,
      sending: snapshotSending(),
    });
  }

  function emit() {
    if (typeof onState !== 'function') return;
    try {
      onState(snapshot());
    } catch {
      // 监听器自己炸了不能反噬状态机（尤其是轮询回调里）
    }
  }

  /* ---------------- 合并 ---------------- */

  /**
   * 把服务端条目并入列表：按 id（缺失时回退 sourceEntryId）去重，同 key 用新对象覆盖。
   * 1.6.25 同一条用户消息的文字 / 多附件 / 贴纸共享 sourceEntryId，各自拥有唯一 id
   * （如 `<id>` / `<id>:attachment:00` / `<id>:attachment:01`），绝不能按 sourceEntryId 合并吞掉。
   * 返回是否真的发生了合并。
   */
  function mergeServerEntries(list) {
    if (!Array.isArray(list)) throw new Error('闲聊分页数据缺少 entries 数组');
    let changed = false;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') throw new Error('闲聊条目格式不正确');
      const key =
        typeof entry.id === 'string' && entry.id
          ? entry.id
          : typeof entry.sourceEntryId === 'string' && entry.sourceEntryId
            ? entry.sourceEntryId
            : null;
      if (!key) throw new Error('闲聊条目缺少 id / sourceEntryId');

      const index = serverIndex.get(key);
      if (index == null) {
        serverEntries.push(entry);
        serverIndex.set(key, serverEntries.length - 1);
        changed = true;
      } else if (serverEntries[index] !== entry) {
        serverEntries[index] = entry;
        changed = true;
      }
    }
    if (changed) rebuild();
    return changed;
  }

  /** 重建对外的 entries：服务端条目优先，被服务端确认过的本地乐观条目直接丢掉。 */
  function rebuild() {
    const confirmed = new Set();
    for (const entry of serverEntries) {
      if (entry && typeof entry.clientMessageId === 'string' && entry.clientMessageId) {
        confirmed.add(entry.clientMessageId);
      }
    }
    // 正在发（含重试）的那几条不能按「服务端已有同 clientMessageId」收掉：那条服务端条目
    // 可能是上一次尝试留下的，收掉等于把用户刚点重试的乐观气泡和在途状态一起抹掉。
    // 它们等真正有结果时再对账；在途期间由下面的 visibleServer 让本地那份顶掉服务端副本。
    const inFlight = new Set();
    for (const [clientMessageId, info] of sending) {
      if (info && info.status === 'sending') inFlight.add(clientMessageId);
    }
    for (const clientMessageId of confirmed) {
      if (inFlight.has(clientMessageId)) continue;
      localEntries.delete(clientMessageId);
      sending.delete(clientMessageId);
    }

    // 回执不一定带回 clientMessageId（宿主侧没有这个契约）。发成功时本地条目已经把 id
    // 换成了宿主给的 entryId，所以「本地条目的 id 能在服务端列表里找到」同样说明是同一条：
    // 这类本地副本必须收掉，否则屏幕上会出现两条一模一样的气泡，直到下一轮轮询才消失。
    // 服务端条目的两个 id 都要进集合：索引键用的是 sourceEntryId || id，而回执给的
    // entryId 可能是剥掉 source 前缀的那一个。
    const serverKeys = new Set();
    for (const entry of serverEntries) {
      if (!entry) continue;
      if (typeof entry.sourceEntryId === 'string' && entry.sourceEntryId) serverKeys.add(entry.sourceEntryId);
      if (typeof entry.id === 'string' && entry.id) serverKeys.add(entry.id);
    }
    for (const [clientMessageId, local] of localEntries) {
      if (!local || local.confirmed !== true) continue;
      if (typeof local.id === 'string' && serverKeys.has(local.id)) {
        localEntries.delete(clientMessageId);
      }
    }

    const locals = [];
    for (const entry of localEntries.values()) locals.push(entry);
    // 在途那条与它的服务端副本同时存在时只留本地那份：否则重试期间屏幕上会有两条一样的消息。
    const visibleServer = serverEntries.filter((entry) => !(
      entry
      && typeof entry.clientMessageId === 'string'
      && inFlight.has(entry.clientMessageId)
      && localEntries.has(entry.clientMessageId)
    ));
    entries = [...visibleServer, ...locals].sort(compareEntries);
  }

  function earliestServerEntry() {
    let earliest = null;
    for (const entry of serverEntries) {
      if (!earliest || compareEntries(entry, earliest) < 0) earliest = entry;
    }
    return earliest;
  }

  /**
   * 已成功上报过的那几条里最靠后的一条之后还剩几条，就是本地口径的未读数。
   * 口径必须和 casual-view 的 `entries.length - unread` 一致：视图就是拿它反推第一条未读的。
   * 一条都没上报过时返回 null，调用方保持服务端摘要给的值。
   */
  function unreadAfterReported() {
    if (!reportedRead.size || !entries.length) return null;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const id = entries[index] && entries[index].id;
      if (typeof id === 'string' && reportedRead.has(id)) {
        return Math.max(0, entries.length - 1 - index);
      }
    }
    return null;
  }

  /* ---------------- 应用摘要 / 分页 ---------------- */

  function applySummary(summary) {
    if (!summary || typeof summary !== 'object') throw new Error('闲聊摘要格式不正确');
    if (typeof summary.unread === 'number' && Number.isFinite(summary.unread)) {
      unread = Math.max(0, Math.trunc(summary.unread));
    }
    preview = summary.preview || null;
  }

  /** 本地状态比在途摘要新了，推进代次。 */
  function bumpSummarySeq() {
    summarySeq += 1;
  }

  function applyPage(page, { first = false } = {}) {
    if (!page || typeof page !== 'object') throw new Error('闲聊分页数据格式不正确');
    mergeServerEntries(page.entries);
    typing = page.typing === true;
    // 已经翻过更早的历史时，第一页的 hasMore 不能把状态改回「还有更多」。
    if (!first || !loadedEarlier) hasMore = page.hasMore === true;
  }

  /* ---------------- 通话回执同步 ---------------- */

  /**
   * 把接口返回的条目并入列表。
   *
   * 「保存通话卡片」「抽屉手动刷新」这类既不是分页、也不是 WS 推送的来源走这里，
   * 复用同一套去重/对账/排序，不另写一份合并逻辑。
   * `mergeServerEntries` 内部已经 rebuild，这里不再重复调。
   *
   * @param {object[]} list
   * @returns {boolean} 是否真的发生了变化
   */
  function ingestEntries(list) {
    if (!Array.isArray(list) || list.length === 0) return false;
    if (!mergeServerEntries(list)) return false;
    // 列表比在途的摘要新：推进代次，旧摘要回来时自动作废。
    bumpSummarySeq();
    emit();
    return true;
  }

  /**
   * 把某条通话回执里的某张卡片改成「已保存到聊天」。
   *
   * 不可变更新：换掉 entry 与其 item.cards，旧对象保持不变（视图靠引用变化决定重绘）。
   * 找不到对应条目 / 卡片已经保存过时返回 false，不发多余的一次渲染。
   *
   * @param {string} callId
   * @param {string} cardId
   * @returns {boolean}
   */
  function markCallCardSaved(callId, cardId) {
    if (!callId || !cardId) return false;
    let changed = false;
    for (let index = 0; index < serverEntries.length; index += 1) {
      const entry = serverEntries[index];
      const item = entry && entry.item;
      if (!item || item.kind !== 'call' || item.callId !== callId) continue;
      if (!Array.isArray(item.cards)) continue;

      let cardChanged = false;
      const cards = item.cards.map((card) => {
        if (!card || card.cardId !== cardId || card.savedToChat === true) return card;
        cardChanged = true;
        return { ...card, savedToChat: true };
      });
      if (!cardChanged) continue;

      serverEntries[index] = { ...entry, item: { ...item, cards } };
      changed = true;
    }
    if (!changed) return false;
    rebuild();
    emit();
    return true;
  }

  /**
   * 保存通话中的一张卡片。
   *
   * 成功后立刻把回执条目并入列表、并把卡片翻成已保存：不等下一轮轮询，
   * 聊天页与通话中的卡片轨同时看到结果。换 Agent / reset 之后回来的结果直接丢掉。
   *
   * @param {{ callId?: string, cardId?: string, callEntryId?: string }} [input]
   * @returns {Promise<{ ok: boolean, stale?: boolean, error?: Error, entryId?: string, cardId?: string }>}
   */
  async function saveCallCard(input = {}) {
    const { callId, cardId, callEntryId } = input;
    if (typeof client.saveCallCard !== 'function') {
      return { ok: false, error: new Error('当前客户端不支持保存通话卡片') };
    }
    const agentAtCall = agentId;
    const epochAtCall = contextEpoch;

    let result;
    try {
      result = await client.saveCallCard({
        callId,
        cardId,
        ...(callEntryId ? { callEntryId } : {}),
      });
    } catch (cause) {
      if (epochAtCall !== contextEpoch || agentAtCall !== agentId) return { ok: false, stale: true };
      return { ok: false, error: toError(cause) };
    }

    // 上一段会话认领的回执不属于现在这段：静默丢弃，不污染新列表。
    if (epochAtCall !== contextEpoch || agentAtCall !== agentId) return { ok: false, stale: true };

    if (result && Array.isArray(result.entries) && result.entries.length > 0) {
      ingestEntries(result.entries);
    }
    markCallCardSaved(callId, cardId);

    const ok = !result || result.ok !== false;
    return {
      ok,
      ...(ok ? {} : { error: new Error('宿主未确认卡片已保存') }),
      ...(result && typeof result.entryId === 'string' ? { entryId: result.entryId } : {}),
      ...(result && typeof result.cardId === 'string' ? { cardId: result.cardId } : {}),
    };
  }

  /* ---------------- 发送 ---------------- */

  function normalizeOutgoing(input) {
    if (typeof input === 'string') {
      if (input.trim() === '') throw new Error('发送内容为空：文本不能只有空白');
      return { text: input };
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('send 需要文本字符串或 { text, stickerId, attachments } 对象');
    }

    const payload = {};
    if (input.text != null) {
      if (typeof input.text !== 'string') throw new Error('send 的 text 必须是字符串');
      if (input.text.trim() !== '') payload.text = input.text;
    }
    if (input.stickerId != null) {
      if (typeof input.stickerId !== 'string' || input.stickerId.trim() === '') {
        throw new Error('send 的 stickerId 必须是非空字符串');
      }
      payload.stickerId = input.stickerId;
      if (typeof input.stickerUrl === 'string' && input.stickerUrl) payload.stickerUrl = input.stickerUrl;
    }
    if (input.attachments != null) {
      if (!Array.isArray(input.attachments)) throw new Error('send 的 attachments 必须是数组');
      if (input.attachments.length > 0) {
        // 本地完整收一份（带预览图 / size / kind），真正的网络载荷在 dispatch 里清洗。
        // 分开的理由：乐观气泡要有图，发出去的字节里只能有服务端白名单认的字段。
        payload.attachments = input.attachments.map((att) => ({ ...att }));
      }
    }

    const hasContent = Boolean(
      payload.text || payload.stickerId || (payload.attachments && payload.attachments.length),
    );
    if (!hasContent) throw new Error('发送内容为空：文本、贴纸与附件至少要有一项');
    return payload;
  }

  /**
   * 网络载荷里的附件只能有 { fileId, mime, name? }。
   *
   * 宿主对 attachments 是严格白名单：多一个 previewUrl / size 就是 400
   * “Unknown attachment field”。本地留多少字段都行，发出去前必须剥干净。
   */
  function cleanAttachments(list) {
    if (!Array.isArray(list)) return undefined;
    return list.map((att) => {
      const out = { fileId: String(att.fileId), mime: String(att.mime) };
      if (typeof att.name === 'string' && att.name) out.name = att.name;
      return out;
    });
  }

  /** 乐观条目先给界面一个可渲染的 item；真实内容以服务端回显为准。 */
  function localItemFor(payload) {
    if (payload.stickerId) {
      return {
        kind: 'sticker',
        stickerId: payload.stickerId,
        url: payload.stickerUrl || '',
      };
    }
    if (payload.text && payload.text.trim() !== '') {
      return { kind: 'text', text: payload.text };
    }
    const list = Array.isArray(payload.attachments) ? payload.attachments : [];
    const first = list[0];
    if (!first) return { kind: 'text', text: '' };

    // 单张图：直接用本地预览图铺满气泡，上传完之前也能看到自己发了什么。
    if (list.length === 1) {
      const isImage = first.kind === 'image' || String(first.mime || '').startsWith('image/');
      const preview = first.previewUrl || first.url || '';
      if (isImage && preview) {
        return {
          kind: 'image',
          url: preview,
          name: first.name || '',
          mime: first.mime,
          size: first.size,
          localPreview: true,
        };
      }
      return {
        kind: 'file',
        fileId: first.fileId,
        name: first.name || '附件',
        mime: first.mime,
        size: first.size,
        status: first.status,
        isDirectory: first.isDirectory === true,
      };
    }

    // 多附件：先给一个合并气泡（列表由服务端回显拆开成多条）。
    return {
      kind: 'file',
      name: `${list.length} 个附件`,
      mime: '',
      attachments: list.map((att) => ({ ...att })),
    };
  }

  function createLocalEntry(payload, clientMessageId) {
    return {
      id: `local:${clientMessageId}`,
      sourceEntryId: null,
      actor: 'user',
      occurredAt: stamp(),
      clientMessageId,
      item: localItemFor(payload),
      local: true,
      pending: true,
      failed: false,
      payload: { ...payload },
    };
  }

  /** reset 回执：宿主已经清空闲聊，本地不能还留着旧条目。 */
  function applyReset() {
    serverEntries = [];
    serverIndex.clear();
    localEntries.clear();
    sending.clear();
    hasMore = false;
    typing = false;
    unread = 0;
    preview = null;
    loadedEarlier = false;
    reportedRead.clear();
    error = null;
    // 还没回来的摘要属于 reset 之前的那一版，不能再把未读顶回来。
    bumpSummarySeq();
    rebuild();
  }

  /**
   * 退出登录 / 身份切换：作废所有在途异步（包括同 agent 重登），并释放刷新单飞标记。
   * 宿主 /reset 回执仍走 applyReset()，不推进上下文代次。
   */
  function reset() {
    contextEpoch += 1;
    pollGen += 1;
    stopTimer();
    refreshPromise = null;
    loading = false;
    loadingEarlier = false;
    readInFlight = null;
    pollFailures = 0;
    opened = false;
    applyReset();
    emit();
  }

  async function dispatch(payload, clientMessageId, { reuse = false } = {}) {
    const local = reuse ? localEntries.get(clientMessageId) : null;
    if (local) {
      local.pending = true;
      local.failed = false;
      delete local.error;
    } else {
      localEntries.set(clientMessageId, createLocalEntry(payload, clientMessageId));
    }

    const previous = sending.get(clientMessageId);
    sending.set(clientMessageId, {
      clientMessageId,
      payload,
      status: 'sending',
      error: null,
      entryId: previous ? previous.entryId : null,
      sentAt: now(),
    });
    rebuild();
    emit();

    const agentAtSend = agentId;
    const epochAtSend = contextEpoch;
    try {
      const result = await client.send({
        ...payload,
        attachments: cleanAttachments(payload.attachments),
        clientMessageId,
      });
      if (epochAtSend !== contextEpoch || agentAtSend !== agentId) {
        return {
          ok: false,
          clientMessageId,
          error: new Error('闲聊上下文已重置，本次发送结果已丢弃'),
          stale: true,
        };
      }

      const isReset = Boolean(result && result.reset === true);
      if (isReset) applyReset();
      if (result && Array.isArray(result.entries)) mergeServerEntries(result.entries);

      sending.delete(clientMessageId);
      const pendingLocal = localEntries.get(clientMessageId);
      if (pendingLocal) {
        // 服务端回显里若带了同 clientMessageId 的条目，rebuild 会丢掉本地副本；
        // 没带的时候先把它标成已确认，等下一轮轮询到达后再由 rebuild 收掉。
        pendingLocal.pending = false;
        pendingLocal.failed = false;
        pendingLocal.confirmed = true;
        if (result && typeof result.entryId === 'string' && result.entryId) {
          pendingLocal.id = result.entryId;
        }
        delete pendingLocal.error;
      }
      rebuild();
      emit();
      // 1.6.25-beta /reset 回执只给 { reset: true }，若 WS 先到会被 applyReset 清掉；
      // 此时顺手异步拉一页把「会话已重置」同步回来，不留空白屏。
      if (isReset && (!result.entries || result.entries.length === 0) && opened) {
        void refresh();
      }
      return {
        ok: true,
        clientMessageId,
        entryId: result && result.entryId ? result.entryId : null,
        ...(result && result.reset === true ? { reset: true } : {}),
      };
    } catch (cause) {
      if (epochAtSend !== contextEpoch || agentAtSend !== agentId) {
        return {
          ok: false,
          clientMessageId,
          error: new Error('闲聊上下文已重置，本次发送结果已丢弃'),
          stale: true,
        };
      }
      const failure = toError(cause);
      const info = sending.get(clientMessageId);
      if (info) sending.set(clientMessageId, { ...info, status: 'failed', error: failure });
      const failedLocal = localEntries.get(clientMessageId);
      if (failedLocal) {
        failedLocal.pending = false;
        failedLocal.failed = true;
        failedLocal.error = failure.message;
      }
      rebuild();
      emit();
      return { ok: false, clientMessageId, error: failure };
    }
  }

  /* ---------------- 轮询 ---------------- */

  function stopTimer() {
    if (timerHandle != null) {
      clearTimerImpl(timerHandle);
      timerHandle = null;
    }
  }

  function schedulePoll() {
    if (!opened) return;
    stopTimer();
    const generation = pollGen;
    timerHandle = setTimerImpl(() => {
      timerHandle = null;
      // 返回 promise，测试里的假定时器可以直接 await 这一轮
      return pollOnce(generation);
    }, currentPollMs);
  }

  async function pollOnce(generation) {
    if (!opened || generation !== pollGen) return;
    const agentAtPoll = agentId;
    const epochAtPoll = contextEpoch;
    const seqAtPoll = summarySeq;

    const [summaryResult, pageResult] = await Promise.all([
      settle(() => client.loadSummary()),
      settle(() => client.loadPage()),
    ]);

    if (!opened || generation !== pollGen || epochAtPoll !== contextEpoch || agentAtPoll !== agentId) return;

    let failure = null;
    try {
      // 请求期间来了 WS 推送（或本地把未读清了）：这份摘要已经旧了。整份丢掉，
      // 下一轮就补回来；只挑字段套用会出现「新未读数 + 旧预览」这类错配。
      if (summaryResult.ok && seqAtPoll === summarySeq) {
        applySummary(summaryResult.value);
      } else if (summaryResult.ok === false) {
        failure = toError(summaryResult.error);
      }
    } catch (cause) {
      failure = toError(cause);
    }
    try {
      if (pageResult.ok) {
        applyPage(pageResult.value, { first: true });
      } else if (pageResult.ok === false) {
        failure = failure || toError(pageResult.error);
      }
    } catch (cause) {
      failure = failure || toError(cause);
    }

    // 连续失败 3 轮才把 error 抬给界面；任何一轮全部成功就恢复。
    if (failure) {
      pollFailures += 1;
      if (pollFailures >= POLL_ERROR_THRESHOLD) error = failure;
    } else {
      pollFailures = 0;
      error = null;
    }

    rebuild();
    emit();

    schedulePoll();
  }

  /* ---------------- WS 事件 ---------------- */

  /**
   * 应用一条宿主推来的闲聊事件。
   *
   * 宿主会在同一条 `/ws` 连接上推五类事件（它给 studio 订阅放行，不需要额外订阅帧）：
   *   casual_entry  { agentId, entry }        新条目；超大时 entry 只有 { id, sourceEntryId, deferred:true }
   *   casual_typing { agentId, state }        state 只有 'start' / 'end'，只在状态变化时发
   *   casual_unread { agentId, unread, preview }  摘要推送
   *   casual_error  { agentId, code }
   *   casual_style  { agentId }               风格变了，面板下次打开自己重拉
   *
   * 返回是否真的改动了状态。不是本 agent 的事件、认不出的类型、格式不对，都安静返回 false，
   * 不抛给调用方——WS 回调里抛异常会把整条连接的消息处理链打断。
   */
  function applyEvent(event) {
    if (!event || typeof event !== 'object') return false;
    if (typeof event.type !== 'string' || !event.type.startsWith('casual_')) return false;
    if (typeof event.agentId === 'string' && event.agentId && event.agentId !== agentId) return false;

    let changed = false;

    try {
      switch (event.type) {
        case 'casual_entry': {
          const entry = event.entry;
          if (!entry || typeof entry !== 'object') return false;
          // 帖子太大时宿主只推壳，让客户端自己拉：整页刷一次比猜单条接口稳。
          if (entry.deferred) {
            // 先推进代次再 refresh：refresh 会在发起时记下新代次，自己那份摘要不会被自己丢掉。
            bumpSummarySeq();
            void refresh();
            return true;
          }
          changed = mergeServerEntries([entry]);
          break;
        }
        case 'casual_typing': {
          if (event.state === 'start') changed = typing !== true;
          else if (event.state === 'end') changed = typing !== false;
          else return false;
          typing = event.state === 'start';
          break;
        }
        case 'casual_unread': {
          const beforeUnread = unread;
          const beforePreview = preview;
          applySummary(event);
          changed =
            beforeUnread !== unread ||
            JSON.stringify(beforePreview) !== JSON.stringify(preview);
          break;
        }
        case 'casual_error': {
          const code = typeof event.code === 'string' ? event.code : 'unknown';
          error = new Error(`闲聊暂时不可用（${code}）`);
          error.code = code;
          changed = true;
          break;
        }
        case 'casual_style':
          // 风格数据不归状态机管：面板打开时自己重拉，这里不触发重渲染。
          return false;
        default:
          return false;
      }
    } catch {
      // 单条事件格式不对不应该影响连接，也不应该让界面报错。
      return false;
    }

    if (changed) {
      // 推送带的是此刻的真值：在途的摘要一律作废。
      bumpSummarySeq();
      rebuild();
      emit();
    }
    return changed;
  }

  /* ---------------- 首屏 / 手动刷新 ---------------- */

  async function runRefresh() {
    const agentAtLoad = agentId;
    const epochAtLoad = contextEpoch;
    const seqAtLoad = summarySeq;
    const [summaryResult, pageResult] = await Promise.all([
      settle(() => client.loadSummary()),
      settle(() => client.loadPage()),
    ]);

    if (epochAtLoad !== contextEpoch || agentAtLoad !== agentId) return false;

    let failure = null;
    try {
      // 同 pollOnce：发起后本地又变过（WS 推送 / 已读清零）就丢掉这份旧摘要。
      if (summaryResult.ok && seqAtLoad === summarySeq) {
        applySummary(summaryResult.value);
      } else if (summaryResult.ok === false) {
        failure = toError(summaryResult.error);
      }
    } catch (cause) {
      failure = toError(cause);
    }
    try {
      if (pageResult.ok) applyPage(pageResult.value, { first: true });
      else if (pageResult.ok === false) failure = failure || toError(pageResult.error);
    } catch (cause) {
      failure = failure || toError(cause);
    }

    if (failure) {
      error = failure;
    } else {
      error = null;
      pollFailures = 0;
    }

    loading = false;
    rebuild();
    emit();
    return !failure;
  }

  function refresh() {
    if (refreshPromise) return refreshPromise;
    loading = true;
    const task = runRefresh();
    // 先占位再 emit：监听器里若同步调用 refresh()/open()，拿到的也是同一个请求。
    refreshPromise = task;
    const clear = () => {
      if (refreshPromise === task) refreshPromise = null;
    };
    task.then(clear, clear);
    emit();
    return task;
  }

  /* ---------------- 对外方法 ---------------- */

  async function open() {
    if (opened) return true;
    opened = true;
    pollGen += 1;
    const generation = pollGen;
    const ok = await refresh();
    if (opened && generation === pollGen) schedulePoll();
    return ok;
  }

  function close() {
    if (!opened) return;
    opened = false;
    pollGen += 1;
    stopTimer();
    loading = false;
    loadingEarlier = false;
    // 关面板时按「已成功上报到本地哪一条」兜一次底：在途或迟到的摘要可能还是上报前的旧值，
    // 直接沿用它，入口角标就会把刚读过的那几条又显示出来。只降不升；
    // 服务端下一份摘要到达时仍然以服务端为准（applySummary 直接覆盖这里算的值）。
    const floored = unreadAfterReported();
    if (floored !== null && floored < unread) unread = floored;
    emit();
  }

  async function loadEarlier() {
    if (loadingEarlier) return false;
    if (!hasMore) return false;

    const earliest = earliestServerEntry();
    if (!earliest || !earliest.sourceEntryId) {
      hasMore = false;
      emit();
      return false;
    }

    const agentAtLoad = agentId;
    const epochAtLoad = contextEpoch;
    loadingEarlier = true;
    emit();

    try {
      const page = await client.loadPage({ before: earliest.sourceEntryId });
      if (epochAtLoad !== contextEpoch || agentAtLoad !== agentId) return false;
      applyPage(page, { first: false });
      loadedEarlier = true;
      error = null;
      return true;
    } catch (cause) {
      if (epochAtLoad !== contextEpoch || agentAtLoad !== agentId) return false;
      error = toError(cause);
      return false;
    } finally {
      if (epochAtLoad === contextEpoch && agentAtLoad === agentId) {
        loadingEarlier = false;
        emit();
      }
    }
  }

  async function send(input) {
    const payload = normalizeOutgoing(input);
    return dispatch(payload, defaultMessageId());
  }

  async function retry(clientMessageId) {
    if (typeof clientMessageId !== 'string' || clientMessageId.trim() === '') {
      throw new Error('retry 需要非空的 clientMessageId');
    }
    // 视图层点重试时传的是条目 id；本地乐观条目的 id 是 local:<clientMessageId>。
    // 两种写法都认，接线时不用再转换。
    let key = clientMessageId;
    if (!sending.has(key) && key.startsWith('local:')) key = key.slice('local:'.length);

    const info = sending.get(key);
    if (!info || info.status !== 'failed') {
      return {
        ok: false,
        clientMessageId: key,
        error: new Error('没有可重试的失败条目'),
      };
    }
    // 关键：沿用同一个 clientMessageId，服务端才能把两次请求认成同一条消息。
    return dispatch({ ...info.payload }, key, { reuse: true });
  }

  async function markReadThrough(entryId) {
    if (typeof entryId !== 'string' || entryId.trim() === '') return false;
    if (entryId.startsWith('local:')) return false; // 本地乐观条目没有服务端 id
    if (reportedRead.has(entryId)) return false;

    // 身份快照必须在任何 await 之前：B 排队等 A 时如果 reset/换 Agent，
    // 排队结束后的 B 仍属于旧上下文，不能拿新身份继续发请求。
    const agentAtRead = agentId;
    const epochAtRead = contextEpoch;

    if (readInFlight) {
      try {
        await readInFlight.promise;
      } catch {
        // 上一次已读失败不影响这一次
      }
      // 等待期间 reset/换 Agent：直接作废 B，不碰可能已经属于新上下文的 readInFlight。
      if (agentAtRead !== agentId || epochAtRead !== contextEpoch) return false;
      if (reportedRead.has(entryId)) return false;
    }

    const holder = { entryId, promise: null };
    readInFlight = holder;

    const attempt = (async () => {
      try {
        await client.markRead(entryId);
        if (epochAtRead !== contextEpoch || agentAtRead !== agentId) return false;
        reportedRead.add(entryId);
        // 本地已读比在途摘要新：别让那份摘要把未读又顶回来。
        bumpSummarySeq();
        // 按「已上报到列表里的哪一条」把本地未读换算下来，而不是只在读完最后一条时清零：
        // 后者会让打开面板后的未读要等一串轮询才降，关面板时角标还把旧值顶回来。
        // 只降不升：上报一条更早的条目不该把别处已经降下来的未读又抬上去。
        const floored = unreadAfterReported();
        if (floored !== null && floored < unread) {
          unread = floored;
          emit();
        }
        return true;
      } catch {
        // 已读是尽力而为：失败不置全局 error，也不记账，下次状态更新会再试
        return false;
      } finally {
        if (readInFlight === holder) readInFlight = null;
      }
    })();

    holder.promise = attempt;
    return attempt;
  }

  async function setAgentId(nextAgentId) {
    if (typeof nextAgentId !== 'string' || nextAgentId.trim() === '') {
      throw new Error('setAgentId 需要非空的 agentId 字符串');
    }
    if (nextAgentId === agentId) return true;

    client.setAgentId(nextAgentId);
    agentId = nextAgentId;
    contextEpoch += 1;

    entries = [];
    serverEntries = [];
    serverIndex.clear();
    localEntries.clear();
    sending.clear();
    hasMore = false;
    typing = false;
    unread = 0;
    preview = null;
    loading = false;
    loadingEarlier = false;
    error = null;
    loadedEarlier = false;
    pollFailures = 0;
    reportedRead.clear();
    readInFlight = null;
    // 旧 agent 的 refresh 即使还在途也不能再占着 refreshPromise，否则本次重载拿不到新数据。
    refreshPromise = null;

    pollGen += 1;
    stopTimer();
    rebuild();
    emit();

    if (!opened) return true;

    const ok = await refresh();
    if (opened) schedulePoll();
    return ok;
  }

  /**
   * 调轮询间隔。
   *
   * WS 连着时事件是推的，轮询只用来兜底校正（默认放到 30 秒），面板开着也不用心疼流量；
   * 断线了就收回 4 秒。面板没开时只记下数值，等下次打开按新值跑。
   */
  function setPollMs(nextMs) {
    const value = Number(nextMs);
    if (!Number.isFinite(value) || value < 1000) {
      throw new Error('setPollMs 需要一个不小于 1000 的毫秒值');
    }
    if (value === currentPollMs) return false;
    currentPollMs = value;
    if (opened) schedulePoll();
    return true;
  }

  function getState() {
    return snapshot();
  }

  return {
    open,
    close,
    reset,
    refresh,
    loadEarlier,
    send,
    retry,
    markReadThrough,
    setAgentId,
    applyEvent,
    setPollMs,
    ingestEntries,
    markCallCardSaved,
    saveCallCard,
    isOpen: () => opened,
    getState,
  };
}
