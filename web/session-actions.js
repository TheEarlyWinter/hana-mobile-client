/* web/session-actions.js
 *
 * 会话操作：重命名 / 置顶 / 归档 / 还原。
 *
 * 这个模块管什么：
 *   1. 把「对某个会话点某个操作」翻译成「发什么请求 + 列表怎么变」的纯函数（plan*）。
 *      一条 plan 同时带着 request 与 apply，两边一一对应，不存在只改一边的情况。
 *   2. 乐观更新的执行器（createSessionActions）：先本地改，再发请求；失败把原列表
 *      提交回去，并把错误放进返回值与 onError 回调，不静默吞。
 *   3. 一个动作菜单视图（createSessionActionsView）：只往调用方给的 mount 里挂节点，
 *      不自己找别人的 DOM。
 *
 * 这个模块不管什么：
 *   - 不发请求：fetch 由调用方注入（fetchImpl）。模块里没有 http 客户端，
 *     不 import app.js，不读全局 S，不查 document.getElementById。
 *   - 不管列表从哪来、谁来重渲染：列表通过 getList / commitList 交给调用方，
 *     状态存储与排序分组都在 app 层。
 *   - 不管「彻底删除」：宿主没有「删除活跃会话」的路由，只有针对已归档会话的
 *     /api/sessions/archived/delete，所以这里只做归档，文案也只叫「归档」。
 *
 * 宿主契约（URL 前缀 /api，需要权限 sessions.write）：
 *   POST /api/sessions/rename    { path, title }          title 必须是非空字符串，否则 400
 *   POST /api/sessions/pin       { pinned, sessionId?, sessionPath? }
 *   POST /api/sessions/archive   { sessionId?, sessionPath? }
 *   POST /api/sessions/restore   { sessionId?, sessionPath? }
 * 字段名不统一是宿主现状：rename 用 path，其余三个用 sessionPath。别「顺手统一」。
 *
 * 会话行字段容错（列表里的行有的只有 path，有的只有 sessionId）：
 *   路径：path / sessionPath
 *   标识：sessionId / id
 *   标题：title / name
 *   置顶：pinned（布尔）/ pinnedAt（时间戳）
 */

/** 会话操作规划/执行阶段的错误。code 是给调用方判分支用的稳定标识。 */
export class SessionActionError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.name = 'SessionActionError';
    this.code = code;
    if (details && typeof details === 'object') Object.assign(this, details);
  }
}

function describe(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'string') return `"${value}"`;
  if (typeof value === 'object') return 'object';
  return String(value);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

const WIN_DRIVE = /^[a-zA-Z]:\//;

/**
 * 路径归一：反斜杠转正斜杠 + 去首尾空白。
 *
 * 大小写只有盘符路径忽略：Windows 文件系统不区分，POSIX 区分——真挂 POSIX 主机时
 * `/work/A` 与 `/work/a` 是两个会话，无条件转小写会把它们并成一个（见 file-source.js
 * 的 matchWorkspaceRoot，同一个口径）。
 * 非路径的键（sessionId）也走这里比对，它们不带盘符，因此大小写原样保留。
 */
function normalizePath(value) {
  const p = text(value).replace(/\\/g, '/');
  return WIN_DRIVE.test(p) ? p.toLowerCase() : p;
}

/** 取会话文件路径。path 优先，其次 sessionPath。 */
export function sessionPathOf(session) {
  if (!session || typeof session !== 'object') return '';
  return text(session.path) || text(session.sessionPath);
}

/** 取会话 id。sessionId 优先，其次 id。 */
export function sessionIdOf(session) {
  if (!session || typeof session !== 'object') return '';
  return text(session.sessionId) || text(session.id);
}

/** 是否已置顶。pinned 布尔优先，其次 pinnedAt 这种时间戳写法。 */
export function isPinned(session) {
  if (!session || typeof session !== 'object') return false;
  if (session.pinned === true) return true;
  if (session.pinned === false) return false;
  if (session.pinned != null && session.pinned !== '') return Boolean(session.pinned);
  return Boolean(session.pinnedAt);
}

/* ------------------------------------------------------------------ */
/* 会话色标（HanaAgent 1.6.30-beta）                                    */
/* ------------------------------------------------------------------ */

/**
 * 官方 6 色枚举，顺序与服务端 / 桌面端一致（POST /api/sessions/color-tag）。
 * 这里只做本地校验与渲染顺序，颜色值一律走 CSS 变量（--tag-*-bg / --tag-*-ink）。
 */
export const SESSION_COLOR_TAGS = Object.freeze(['mist', 'sage', 'wheat', 'clay', 'rose', 'lilac']);

/** 官方中文名（核自 1.6.30-beta 的 locales/zh.json）；`none` 是「清除色标」那一项。 */
export const SESSION_COLOR_TAG_LABELS = Object.freeze({
  none: '无',
  mist: '雾蓝',
  sage: '灰绿',
  wheat: '麦黄',
  clay: '陶土',
  rose: '灰粉',
  lilac: '藕紫',
});

/**
 * 是否是官方色标值。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidColorTag(value) {
  return typeof value === 'string' && SESSION_COLOR_TAGS.includes(value);
}

/**
 * 取一行会话的有效色标；未知值（含宿主将来新增的颜色）按「无色」处理，
 * 这样旧前端碰到新色标只是不显示，不会渲染出一个没有样式的属性。
 * @param {object|null|undefined} session
 * @returns {string|null}
 */
export function colorTagOf(session) {
  if (!session || typeof session !== 'object') return null;
  const tag = /** @type {{ colorTag?: unknown }} */ (session).colorTag;
  if (typeof tag !== 'string') return null;
  return isValidColorTag(tag) ? tag : null;
}

/**
 * 两行是否同一个会话。路径是主身份（斜杠/大小写不敏感）；
 * 只有两边都缺路径时才退回 id 比对，避免「一侧有路径一侧只有 id」被错配。
 */
export function sameSession(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ap = sessionPathOf(a);
  const bp = sessionPathOf(b);
  if (ap && bp) return normalizePath(ap) === normalizePath(bp);
  const ai = sessionIdOf(a);
  const bi = sessionIdOf(b);
  if (ai && bi) return ai === bi;
  return false;
}

function assertList(list) {
  if (!Array.isArray(list)) {
    throw new TypeError(`会话操作需要一个会话数组，实际收到 ${describe(list)}`);
  }
  return list;
}

/** 不可变地改行：未命中的行保持同一引用。 */
function patchRows(list, target, patch) {
  assertList(list);
  return list.map((row) => (sameSession(row, target) ? { ...row, ...patch } : row));
}

function missingTarget() {
  return new SessionActionError(
    'missing-target',
    '会话既没有 sessionId 也没有路径，无法确定要操作哪一条',
  );
}

/** pin / archive / restore 共用的身份字段（宿主用 sessionPath 这个名字）。 */
function identityBody(session) {
  const body = {};
  const id = sessionIdOf(session);
  const path = sessionPathOf(session);
  if (id) body.sessionId = id;
  if (path) body.sessionPath = path;
  if (!id && !path) throw missingTarget();
  return body;
}

function normalizeTitle(title) {
  if (typeof title !== 'string') {
    throw new SessionActionError('invalid-title', `标题必须是非空字符串，实际收到 ${describe(title)}`);
  }
  const clean = title.trim();
  if (!clean) throw new SessionActionError('invalid-title', '标题不能为空');
  return clean;
}

/* ------------------------------------------------------------------ */
/* 规划：纯函数，只算「发什么」和「列表怎么变」                          */
/* ------------------------------------------------------------------ */

/**
 * 重命名。
 * @returns {{ action: 'rename', target: object,
 *             request: { method: string, url: string, body: object },
 *             apply: (list: object[]) => object[] }}
 */
export function planRename(session, title) {
  const path = sessionPathOf(session);
  const id = sessionIdOf(session);
  if (!path && !id) throw missingTarget();

  const clean = normalizeTitle(title);
  // rename 的请求体只认 path，没有路径就不能改名（只有 id 时无法定位文件）。
  if (!path) {
    throw new SessionActionError('missing-path', '重命名需要会话路径，当前会话只有 sessionId');
  }

  return {
    action: 'rename',
    target: session,
    request: { method: 'POST', url: '/api/sessions/rename', body: { path, title: clean } },
    apply: (list) => patchRows(list, { path }, { title: clean }),
  };
}

/**
 * 置顶开关：把当前 pinned 取反。视图层不自己算布尔，交给这里，避免两处口径打架。
 */
export function planTogglePin(session) {
  const body = identityBody(session);
  const pinned = !isPinned(session);
  return {
    action: 'pin',
    target: session,
    request: { method: 'POST', url: '/api/sessions/pin', body: { pinned, ...body } },
    /**
     * 置顶时补一个 pinnedAt（官方 /api/sessions/pin 成功会回一个），
     * 取消置顶时把 pinnedAt / pinOrder 一起清成 null：留着旧 pinnedAt
     * 会让「只有 pinnedAt 没有 pinned」的真实服务端行看起来还在置顶态。
     */
    apply: (list) => patchRows(
      list,
      session,
      pinned
        ? { pinned: true, pinnedAt: session?.pinnedAt || new Date().toISOString() }
        : { pinned: false, pinnedAt: null, pinOrder: null },
    ),
  };
}

/**
 * 设置会话色标（6 色或 null 清除）。
 *
 * 宿主契约：POST /api/sessions/color-tag { colorTag, sessionId?, sessionPath? }，
 * 与 /api/sessions/pin 同源（sessions.write）。非法色标在规划阶段就拒，
 * 不发请求、不动列表——服务端也会 400 (session_color_tag_invalid)。
 *
 * @param {object} session
 * @param {string|null} colorTag
 * @returns {{ action: 'color-tag', target: object,
 *             request: { method: string, url: string, body: object },
 *             apply: (list: object[]) => object[] }}
 */
export function planSetColorTag(session, colorTag) {
  const body = identityBody(session);
  if (colorTag !== null && !isValidColorTag(colorTag)) {
    throw new SessionActionError(
      'invalid-color-tag',
      `色标只接受 ${SESSION_COLOR_TAGS.join(' / ')} 或 null，实际收到 ${describe(colorTag)}`,
    );
  }
  return {
    action: 'color-tag',
    target: session,
    request: {
      method: 'POST',
      url: '/api/sessions/color-tag',
      body: { colorTag, ...body },
    },
    apply: (list) => patchRows(list, session, { colorTag }),
  };
}

/**
 * 归档。归档后的会话会从活跃列表里消失，所以 apply 直接把它摘掉。
 * 注意：这不是删除，宿主支持从归档区还原。
 */
export function planArchive(session) {
  const body = identityBody(session);
  return {
    action: 'archive',
    target: session,
    request: { method: 'POST', url: '/api/sessions/archive', body },
    apply: (list) => {
      assertList(list);
      return list.filter((row) => !sameSession(row, session));
    },
  };
}

/**
 * 还原（把已归档的会话放回活跃区）。
 * apply 只把列表里已存在的行标回 archived=false；无法凭空算出它该插在哪儿，
 * 真正的排序交给下一次列表刷新。
 */
export function planRestore(session) {
  const body = identityBody(session);
  return {
    action: 'restore',
    target: session,
    request: { method: 'POST', url: '/api/sessions/restore', body },
    apply: (list) => patchRows(list, session, { archived: false }),
  };
}

/* ------------------------------------------------------------------ */
/* 执行器：乐观更新 + 回滚                                              */
/* ------------------------------------------------------------------ */

/**
 * 一条乐观覆写。pending 表示写请求在途；settled 表示已成功落地，
 * 但还要在「这次 GET 发起时它有没有落地」这个窗口里继续覆写服务端数据。
 *
 * @typedef {object} SessionActionOverlay
 * @property {number} id 入队序号（越大越晚）
 * @property {string} key 会话写队列分桶键（空串表示没有身份，不排队）
 * @property {string} action
 * @property {object} target
 * @property {(list: object[]) => object[]} apply
 * @property {'pending'|'settled'} status
 * @property {number} settledMark 落地时取的时钟刻度（与 beginListLoad 同源）
 * @property {number} settledAt 落地时刻（now()）
 * @property {any} context 入队时的身份快照
 */

function sameList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * 创建会话操作执行器。
 *
 * @param {object} [options]
 * @param {(url: string, init: object) => Promise<any>} [options.fetchImpl]
 *   注入的 fetch（缺省读 globalThis.fetch）。模块不自己建客户端。
 * @param {() => object[]} [options.getList] 读当前列表
 * @param {(list: object[], meta?: {action: string, target: object, phase: 'optimistic'|'rollback'}) => (((() => void)|void))} [options.commitList]
 *   落地列表（乐观更新与回滚都走它；meta 供装配层只同步目标会话）。
 *   可选返回关联首页缓存的一次性回滚闭包；返回 void 的旧调用方保持兼容。
 * @param {() => any} [options.getContext] 可选身份/上下文快照；await 后若变化，
 *   不再提交回滚、不再触发 onError，结果以 stale=true 返回
 * @param {(event: object) => void} [options.onError] 失败回调，用于闪提示
 * @param {number} [options.timeoutMs=15000] 单次请求超时
 * @param {() => number} [options.now=() => Date.now()] 单调时间源（只给单测确定性验证用）
 * @param {number} [options.settledHoldMs=15000] 已落地覆写的兜底保留时长（毫秒）
 * @returns {{
 *   run: (plan: object) => Promise<object>,
 *   rename: (session: object, title: string) => Promise<object>,
 *   togglePin: (session: object) => Promise<object>,
 *   archive: (session: object) => Promise<object>,
 *   restore: (session: object) => Promise<object>,
 *   setColorTag: (session: object, colorTag: string|null) => Promise<object>,
 *   beginListLoad: () => number,
 *   reconcileList: (serverList: object[], meta?: { loadMark?: number|null }) => object[],
 *   reset: () => void
 * }}
 *
 * 每个方法都解析成同一个结果形状，不 reject（避免调用方漏 catch）：
 *   成功 { ok: true,  action, phase: 'request', list, stale }
 *   失败 { ok: false, action, phase: 'plan' | 'request', error,
 *          rolledBack: boolean, stale: boolean, list }
 *   - phase 'plan'：规划阶段就被拒（空标题、缺身份），没有发请求、没动列表。
 *   - phase 'request'：请求失败。rolledBack=true 表示已把乐观更新回滚。
 *   - stale=true：失败时列表已经被别的操作替换，此时不强行回滚（会把别人的新状态顶掉），
 *     rolledBack 报 false，以错误回调里的 stale 提示调用方刷新。
 */
export function createSessionActions({
  fetchImpl,
  getList = () => [],
  commitList = () => {},
  getContext,
  onError = () => {},
  timeoutMs = 15000,
  now = () => Date.now(),
  settledHoldMs = 15000,
} = {}) {
  /*
   * 防回跳的三件套（弱网 / 公网隧道下 GET /api/sessions 比写操作回得更晚是常态）：
   *   clock        — 单调刻度。beginListLoad() 与写操作落地共用同一支计数器，
   *                  所以「这次 GET 发起时写操作落地了没有」可以精确比较。
   *   overlays     — 有序乐观覆写层。每次写操作入队时推一条，落地后转 settled 保留一阵子，
   *                  期间任何列表刷新都先把这些补丁叠回服务端数据上。
   *   queuesByKey  — 按会话分桶的串行网络队列。同一会话的写请求严格按触发顺序发出，
   *                  不同会话互不等待。
   */
  let clock = 0;
  let overlaySeq = 0;
  /** @type {SessionActionOverlay[]} */
  const overlays = [];
  /** @type {Map<string, Promise<void>>} */
  const queuesByKey = new Map();
  /** @type {{ rawList: object[], resultList: object[], context: any, loadMark: number|null }|null} */
  let lastReconciled = null;

  function readList() {
    const list = getList();
    return Array.isArray(list) ? list : [];
  }

  /** 会话写队列的分桶键：路径优先（归一化），其次 sessionId；都没有就不排队。 */
  function queueKeyOf(target) {
    return normalizePath(sessionPathOf(target)) || sessionIdOf(target) || '';
  }

  /** 当前身份快照：与 run() 里比对的是同一个口径。 */
  function currentContext() {
    return typeof getContext === 'function' ? getContext() : undefined;
  }

  /**
   * 把任务挂到该会话队列的尾部。
   * 队列的「队尾」永远是一个不会 reject 的 Promise：前序请求失败不阻断后续请求，
   * 但严格保证同会话的写请求按触发顺序先后发往服务端。
   *
   * @param {string} key
   * @param {() => Promise<any>} task
   * @returns {Promise<any>} 本次任务自身的 Promise（成败由调用方处理）
   */
  function enqueueByKey(key, task) {
    const prev = queuesByKey.get(key);
    // 队空时立刻发（同步进入 perform，请求必须在调用返回前就出去，
    // 上层依赖「点完这一下就已经在途」的时序）；只有真的排在别的请求后面时才延后。
    let chained;
    if (prev) {
      chained = prev.then(() => task());
    } else {
      try {
        chained = Promise.resolve(task());
      } catch (error) {
        chained = Promise.reject(error);
      }
    }
    const tail = chained.then(() => undefined, () => undefined);
    queuesByKey.set(key, tail);
    tail.then(() => {
      if (queuesByKey.get(key) === tail) queuesByKey.delete(key);
    });
    return chained;
  }

  /**
   * 把当前生效的覆写条目依次叠到给定列表上。单条 apply 抛异常只跳过该条，
   * 不能让一条坏数据把整张列表变成空的。
   *
   * @param {object[]} list
   * @param {SessionActionOverlay[]} entries 已按本次 GET 过滤后的覆写条目
   * @param {any} context
   * @returns {object[]}
   */
  function applyActiveOverlays(list, entries, context) {
    let acc = list;
    for (const entry of entries) {
      if (entry.context !== context) continue;
      try {
        acc = entry.apply(acc);
      } catch {
        // 隔离单条异常：剩下几条照叠
      }
    }
    return acc;
  }

  /**
   * 当前这次 GET 真正生效的覆写条目。
   * 已落地（settled）的条目只在「GET 发起时它还没落地」时算，避免旧值被重新带回。
   */
  function activeOverlaysFor(context, loadMark) {
    return overlays.filter(
      (entry) => entry.context === context
        && (entry.status === 'pending' || (loadMark != null && entry.settledMark > loadMark)),
    );
  }

  function removeOverlay(entry) {
    const idx = overlays.indexOf(entry);
    if (idx >= 0) overlays.splice(idx, 1);
  }

  function sameListSafe(list) {
    try {
      return sameList(readList(), list);
    } catch {
      return false;
    }
  }

  /**
   * 列表里是否真有这条会话。
   * 用于判定「该不该对这份列表做 reconcile 回滚」：改名的会话在 Code 桶里，
   * 抽屉这时装的是 Chat 列表——那份列表里根本没有这条会话，谈不上回滚它，
   * 硬回滚只会把当前抽屉换成另一份（内容相同、引用不同）的列表。
   *
   * @param {any} list
   * @param {object} target
   * @returns {boolean}
   */
  function listContainsSession(list, target) {
    if (!Array.isArray(list)) return false;
    try {
      return list.some((row) => sameSession(row, target));
    } catch {
      return false;
    }
  }

  /**
   * 发起一次 GET /api/sessions 前调用：拿到的刻度传回 reconcileList，
   * 用于判定「这条覆写在这次刷新发起时落地了没有」。
   * @returns {number}
   */
  function beginListLoad() {
    clock += 1;
    return clock;
  }

  /**
   * 把服务端列表与在途/刚落地的乐观覆写合并。
   *
   * @param {object[]} serverList 服务端原样列表（不会被就地修改）
   * @param {{ loadMark?: number|null }} [meta] loadMark 来自 beginListLoad()
   * @returns {object[]} 合并后的列表；无生效覆写时原样返回 serverList
   */
  function reconcileList(serverList, { loadMark = null } = {}) {
    const list = Array.isArray(serverList) ? serverList : [];
    const context = currentContext();
    const stamp = typeof now === 'function' ? now() : Date.now();

    // 1. 清理：身份已换、这条 GET 发起时覆写就已落地、或保留期已过。
    for (let i = overlays.length - 1; i >= 0; i -= 1) {
      const entry = overlays[i];
      if (entry.status !== 'settled') continue;
      const coveredByLoad = loadMark != null && loadMark >= entry.settledMark;
      const expired = stamp - entry.settledAt > settledHoldMs;
      if (entry.context !== context || coveredByLoad || expired) overlays.splice(i, 1);
    }

    // 2. 仍生效的条目：在途的一定算；已落地的只在「这次 GET 是它落地之前发起的」时算。
    const active = activeOverlaysFor(context, loadMark);

    if (!active.length) {
      lastReconciled = null;
      return list;
    }

    const resultList = applyActiveOverlays(list, active, context);
    lastReconciled = { rawList: list, resultList, context, loadMark };
    return resultList;
  }

  /** 账号切换 / 退出登录：在途覆写、串行队列与回滚快照一起作废。 */
  function reset() {
    overlays.length = 0;
    queuesByKey.clear();
    lastReconciled = null;
  }

  // 读数失败也不能把异常漏给调用方：统一退化成空列表，只影响本次判断。
  function safeReadList() {
    try {
      return readList();
    } catch {
      return [];
    }
  }

  /**
   * 报错。phase 由调用方给（'plan' | 'request'），只往回调与返回结果里带，不参与流程判定。
   * @param {string} action
   * @param {any} error
   * @param {{ phase?: 'plan'|'request', rolledBack?: boolean, stale?: boolean }} [options]
   */
  function reportError(action, error, { phase, rolledBack = false, stale = false } = {}) {
    const list = safeReadList();
    try {
      onError({ type: 'error', action, error, phase, rolledBack, stale, list });
    } catch {
      // 回调抛异常不能盖住原始错误
    }
    return { ok: false, action, error, phase, rolledBack, stale, list };
  }

  async function perform(request) {
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    if (typeof doFetch !== 'function') {
      throw new SessionActionError('no-fetch', '没有可用的 fetch 实现，无法发送会话操作请求');
    }

    // 注解不能省：doFetch 是「注入实现」与 globalThis.fetch 的联合，实参得同时满足
    // RequestInit；不标注时 credentials 会被推成 string，对不上 RequestCredentials。
    /** @type {RequestInit} */
    const init = {
      method: request.method || 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(request.body === undefined ? {} : request.body),
    };

    let timer = null;
    if (timeoutMs > 0 && typeof AbortController === 'function') {
      const control = new AbortController();
      init.signal = control.signal;
      timer = setTimeout(() => {
        try {
          control.abort();
        } catch {
          // 忽略 abort 异常
        }
      }, timeoutMs);
    }

    let res;
    try {
      res = await doFetch(request.url, init);
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new SessionActionError('timeout', `请求超时：${request.url}`);
      }
      if (error instanceof Error) throw error;
      throw new SessionActionError('request-failed', String(error));
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (res && res.ok === false) {
      let body = null;
      try {
        const raw = typeof res.text === 'function' ? await res.text() : '';
        body = raw ? JSON.parse(raw) : raw;
      } catch {
        body = null;
      }
      const detail = (body && (body.detail || body.error || body.message)) || res.statusText || '';
      throw new SessionActionError('request-failed', `${res.status || ''} ${detail}`.trim(), {
        status: Number(res.status) || 0,
        body,
      });
    }
    return res;
  }

  async function run(plan) {
    if (!plan || typeof plan.apply !== 'function' || !plan.request || !plan.request.url) {
      return reportError(plan && plan.action ? plan.action : 'unknown',
        new SessionActionError('invalid-plan', '无效的会话操作计划'), { phase: 'plan' });
    }

    const action = plan.action || 'unknown';
    const context = currentContext();
    const contextChanged = () => typeof getContext === 'function' && getContext() !== context;
    const before = safeReadList();

    let after;
    try {
      after = plan.apply(before);
    } catch (error) {
      return reportError(action, error, { phase: 'plan' });
    }

    // 乐观更新：先让界面动，再发请求。这一步必须在第一个 await 之前同步落地，
    // 调用方「调完马上看列表」的口径才不会退化。
    // commitList 可能返回关联首页缓存的一次性回滚闭包；返回 void 的调用方照样兼容。
    let undoOptimistic;
    try {
      undoOptimistic = commitList(after, { action, target: plan.target, phase: 'optimistic' });
    } catch (error) {
      return reportError(action, error, { phase: 'plan' });
    }

    // 记一条覆写：写请求在途 / 刚落地期间，任何列表刷新都要先把它叠回去。
    const key = queueKeyOf(plan.target);
    overlaySeq += 1;
    /** @type {SessionActionOverlay} */
    const entry = {
      id: overlaySeq,
      key,
      action,
      target: plan.target,
      apply: plan.apply,
      status: 'pending',
      settledMark: Infinity,
      settledAt: 0,
      context,
    };
    overlays.push(entry);

    /** 真正发请求前再确认一次身份：排队等待期间可能已经换号/换上下文。 */
    const sendRequest = () => {
      if (contextChanged()) {
        throw new SessionActionError('stale-context', '身份已切换，这次会话操作没有发出');
      }
      return perform(plan.request);
    };

    try {
      if (key) await enqueueByKey(key, sendRequest);
      else await sendRequest();

      if (contextChanged()) {
        removeOverlay(entry);
        return { ok: true, action, phase: 'request', list: after, stale: true };
      }
      // 落地：转 settled 并记下刻度，但绝不再调一次 commitList——
      // 列表已经停在自己的乐观结果上，重复提交会让上层白白重绘一次。
      entry.status = 'settled';
      entry.settledMark = clock += 1;
      entry.settledAt = now();
      return { ok: true, action, phase: 'request', list: after, stale: false };
    } catch (error) {
      removeOverlay(entry);

      // await 后身份已换：旧请求既不能回滚新列表，也不能把旧错误闪到新界面。
      if (contextChanged()) {
        return {
          ok: false,
          action,
          error,
          phase: 'request',
          rolledBack: false,
          stale: true,
          list: safeReadList(),
        };
      }

      // 同一会话上已有更晚的操作（同字段写，或归档）：失败的是被覆盖的那一次，
      // 回滚会把用户刚点的新状态顶掉，所以只报错不回滚。
      const superseded = Boolean(key) && overlays.some(
        (other) => other.id > entry.id
          && other.key === key
          && (other.action === action || other.action === 'archive'),
      );
      if (superseded) {
        return reportError(action, error, { phase: 'request', rolledBack: false, stale: true });
      }

      let rolledBack = false;
      // 只有列表还停在自己的乐观结果上才原样回滚；否则说明用户/别的操作已经改了列表。
      const stillMine = sameListSafe(after);
      if (stillMine) {
        try {
          commitList(before, { action, target: plan.target, phase: 'rollback' });
          rolledBack = true;
        } catch {
          rolledBack = false;
        }
      } else if (
        lastReconciled
        && lastReconciled.context === context
        && listContainsSession(lastReconciled.rawList, plan.target)
        && sameListSafe(lastReconciled.resultList)
      ) {
        /*
         * 期间有过一次 reconcileList：抽屉里现在装的是「服务端列表 + 在途补丁」，
         * 不再是 after，靠 sameList 判不出「还是我的」。这时把这条失败条目摘掉之后
         * 重新对原始服务端列表叠一遍，回滚才闭合——否则失败的乐观色标会永远卡在界面上。
         */
        const active = activeOverlaysFor(lastReconciled.context, lastReconciled.loadMark);
        const reconciledRollback = applyActiveOverlays(
          lastReconciled.rawList,
          active,
          lastReconciled.context,
        );
        lastReconciled.resultList = reconciledRollback;
        try {
          commitList(reconciledRollback, { action, target: plan.target, phase: 'rollback' });
          rolledBack = true;
        } catch {
          rolledBack = false;
        }
      }
      // 抽屉已经切走（列表不再是自己那份）时，首页桶仍可能停在自己的乐观结果上：
      // 用乐观写入时拿到的一次性闭包只恢复那个命名空间的首页缓存，版本已被推进则自行失效。
      // 抽屉列表依旧只在上面两条成立时回滚，不能把旧列表写回当前抽屉。
      if (typeof undoOptimistic === 'function') {
        try {
          undoOptimistic();
        } catch {
          // 回滚闭包自身出错不影响错误上报与返回值形状
        }
      }
      return reportError(action, error, {
        phase: 'request',
        rolledBack,
        stale: !rolledBack,
      });
    }
  }

  // 规划阶段的拒绝也要走同一条错误通道，返回值形状保持一致。
  function guarded(action, build) {
    let plan;
    try {
      plan = build();
    } catch (error) {
      return Promise.resolve(reportError(action, error, { phase: 'plan' }));
    }
    return run(plan);
  }

  return {
    run,
    rename: (session, title) => guarded('rename', () => planRename(session, title)),
    togglePin: (session) => guarded('pin', () => planTogglePin(session)),
    archive: (session) => guarded('archive', () => planArchive(session)),
    restore: (session) => guarded('restore', () => planRestore(session)),
    setColorTag: (session, colorTag) => guarded('color-tag', () => planSetColorTag(session, colorTag)),
    beginListLoad,
    reconcileList,
    reset,
  };
}

/* ------------------------------------------------------------------ */
/* 视图：动作菜单                                                       */
/* ------------------------------------------------------------------ */

/* 标题解析：优先级与「会话列表」完全一致。
 * 规则抄自 web/session-list-view.js 的 sessionTitle（title → name → firstMessage 前 60 字
 * → '(无标题)'），不 import 那边是为了不让两个视图模块互相依赖（它还会拖进头像渲染）。
 * 改这里的规则时必须同步改 session-list-view.js，否则菜单标题会和列表行对不上。
 *
 * 宿主现状：/api/sessions 返回的行 title 恒为 null，会话名只存在于 firstMessage，
 * 所以只读 title / name 会让菜单永远显示「(无标题)」。
 */
const TITLE_FALLBACK = '(无标题)';
const TITLE_PREVIEW_CHARS = 60;

function resolveTitle(session) {
  if (!session) return TITLE_FALLBACK;
  const named = session.title || session.name;
  if (named && String(named).trim()) return String(named).trim();
  const first = session.firstMessage && String(session.firstMessage).trim();
  if (first) return first.slice(0, TITLE_PREVIEW_CHARS);
  return TITLE_FALLBACK;
}

/** 重命名输入框的预填值：与标题同一套回退，但不把占位串预填进去，否则用户得先删掉它。 */
function renameSeed(session) {
  const title = resolveTitle(session);
  return title === TITLE_FALLBACK ? '' : title;
}

/**
 * 创建会话动作菜单视图。
 *
 * @param {object} [options]
 * @param {Document} [options.document] DOM 工厂（必填，杜绝全局隐式读取）
 * @param {Element} [options.mount] 宿主容器（必填）：菜单挂在这里，模块不找别人的节点
 * @param {(event: object) => void} [options.onAction] 动作回调：
 *   { type: 'pin', session }
 *   { type: 'archive', session }（只会在归档确认态里再点一次之后发出）
 *   { type: 'rename', session, title }（title 已 trim，非空）
 * @param {object[]} [options.list] 初始会话列表，用来按 path / sessionId 反查最新行
 * @returns {{
 *   open: (target: object|string) => boolean,
 *   close: () => void,
 *   back: () => boolean,
 *   isOpen: () => boolean,
 *   setList: (list: object[]) => void,
 *   setBusy: (busy: boolean) => void,
 *   dispose: () => void
 * }}
 *
 * open(target) 接受会话对象或 path / sessionId 字符串；字符串必须能在 list 里命中，
 * 命中不到返回 false 且不挂任何 DOM。传对象时优先用 list 里的同一行（pinned/title 可能更新）。
 * 视图只负责「切哪个场景」和「标题是不是空的」，不发请求、不碰列表。
 * setBusy(true) 只是禁用按钮防重复提交；请求结束后必须由调用方 setBusy(false) 恢复。
 *
 * 场景机（都在同一个 sheet 里换面板，不弹第二个窗）：
 *   actions —动作列表：重命名 / 置顶 / 归档
 *   rename  —重命名输入
 *   archive —归档二次确认（点归档不直接执行，必须在这里再确认一次）
 * 返回类交互（Escape、遮罩、关闭按钮、壳的返回键）走 back()：
 *   子场景先退一层，回到动作列表后菜单仍在；已在动作列表才真关。
 *   back() 返回 true 表示「这一下网页已处理」，false 表示菜单本来就没开（退出权交回壳）。
 * close() 是程序化全关，不区分场景；给导航/切换用户这类调用方用。
 */
export function createSessionActionsView({
  document: doc,
  mount,
  onAction = () => {},
  list = [],
} = {}) {
  if (!doc) throw new Error('createSessionActionsView requires { document }');
  if (!mount) throw new Error('createSessionActionsView requires { mount }');

  let items = Array.isArray(list) ? list : [];
  let current = null;
  // actions：动作列表；rename：重命名输入；archive：归档二次确认。
  // 三个场景共用同一个 sheet，只换面板，不开第二个弹窗。
  let mode = 'actions';
  let busy = false;
  let disposed = false;

  let root = null;
  let sheet = null;
  let actionsPanel = null;
  let colorRow = null;
  /** @type {any[]} 色标行里的 7 个色点（none + 6 色），单独维护以便 busy 同步 */
  const swatchBtns = [];
  let renamePanel = null;
  let confirmPanel = null;
  let confirmTextEl = null;
  let confirmCancelBtn = null;
  let confirmOkBtn = null;
  let nameEl = null;
  let pinBtn = null;
  let renameInput = null;
  let errorEl = null;
  let saveBtn = null;
  let cancelBtn = null;
  let closeBtn = null;

  const bindings = [];
  let escapeBound = false;

  function el(tag, cls, label) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (label != null) node.textContent = label;
    return node;
  }

  function bind(node, type, handler) {
    node.addEventListener(type, handler);
    bindings.push([node, type, handler]);
  }

  function resolveTarget(target) {
    if (!target) return null;
    if (typeof target === 'string') {
      const key = target.trim();
      if (!key) return null;
      const wanted = normalizePath(key);
      return (
        items.find((row) => {
          const rowPath = sessionPathOf(row);
          if (rowPath && normalizePath(rowPath) === wanted) return true;
          return sessionIdOf(row) === key;
        }) || null
      );
    }
    if (typeof target !== 'object') return null;
    // 列表里的同一行才是最新状态（pinned 可能刚被改过）；列表里没有就用传入对象。
    return items.find((row) => sameSession(row, target)) || target;
  }

  function isAttached(node, parent) {
    return Boolean(node) && node.parentNode === parent;
  }

  function showPanel(panel) {
    for (const candidate of [actionsPanel, renamePanel, confirmPanel]) {
      if (!candidate) continue;
      if (candidate === panel && !isAttached(candidate, sheet)) sheet.appendChild(candidate);
      else if (candidate !== panel && isAttached(candidate, sheet)) sheet.removeChild(candidate);
    }
  }

  function paintBusy() {
    for (const btn of [pinBtn, saveBtn, cancelBtn, confirmCancelBtn, confirmOkBtn]) {
      if (btn) btn.disabled = busy;
    }
    for (const btn of actionButtons()) btn.disabled = busy;
    // 色点不在 actionButtons() 的扫描范围里（它们挂在 .sa-color-swatches 内），单独同步。
    for (const btn of swatchBtns) btn.disabled = busy;
  }

  /** 把当前会话的色标高亮到 7 个色点上（无有效色标时高亮「无」）。 */
  function paintColorRow() {
    if (!colorRow) return;
    const activeTag = colorTagOf(current) || 'none';
    for (const btn of swatchBtns) {
      const tag = btn.getAttribute('data-color-tag');
      const selected = tag === activeTag;
      btn.setAttribute('aria-checked', selected ? 'true' : 'false');
      btn.classList.toggle('is-selected', selected);
    }
  }

  function actionButtons() {
    if (!actionsPanel) return [];
    const out = [];
    for (const child of actionsPanel.children || []) {
      if (child && child.tagName === 'BUTTON') out.push(child);
    }
    return out;
  }

  function paint() {
    if (!root) return;
    nameEl.textContent = current ? resolveTitle(current) : '';
    pinBtn.textContent = isPinned(current) ? '取消置顶' : '置顶';
    paintColorRow();

    if (mode === 'rename') {
      renameInput.value = current ? renameSeed(current) : '';
      showPanel(renamePanel);
    } else if (mode === 'archive') {
      showPanel(confirmPanel);
    } else {
      showPanel(actionsPanel);
    }
    paintBusy();
  }

  function ensureDom() {
    if (root) return;
    root = el('div', 'sa-overlay');
    root.style.display = 'none';
    root.setAttribute('role', 'presentation');
    root.setAttribute('aria-hidden', 'true');

    sheet = el('div', 'sa-sheet');
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', '会话操作');

    const head = el('div', 'sa-head');
    nameEl = el('div', 'sa-session-name', '');
    closeBtn = el('button', 'sa-close', '关闭');
    closeBtn.setAttribute('type', 'button');
    head.appendChild(nameEl);
    head.appendChild(closeBtn);

    actionsPanel = el('div', 'sa-actions');

    /*
     * 色标行放在动作列表顶部：单手一眼可见，且不改动下面三个整行按钮的结构
     * （也正因为它是个 div 包着的按钮组，actionButtons() 只会扫到那三个 .sa-action）。
     */
    colorRow = el('div', 'sa-color-row');
    colorRow.setAttribute('role', 'radiogroup');
    colorRow.setAttribute('aria-label', '会话颜色');
    colorRow.appendChild(el('span', 'sa-color-label', '颜色'));
    const swatchBox = el('div', 'sa-color-swatches');
    for (const tag of ['none', ...SESSION_COLOR_TAGS]) {
      const swatch = el('button', 'sa-color-swatch');
      swatch.setAttribute('type', 'button');
      swatch.setAttribute('data-color-tag', tag);
      swatch.setAttribute('aria-label', SESSION_COLOR_TAG_LABELS[tag]);
      swatch.setAttribute('aria-checked', tag === 'none' ? 'true' : 'false');
      swatchBtns.push(swatch);
      bind(swatch, 'click', () => pickColor(tag));
      swatchBox.appendChild(swatch);
    }
    colorRow.appendChild(swatchBox);
    actionsPanel.appendChild(colorRow);

    const renameBtn = el('button', 'sa-action', '重命名');
    renameBtn.setAttribute('type', 'button');
    pinBtn = el('button', 'sa-action', '置顶');
    pinBtn.setAttribute('type', 'button');
    const archiveBtn = el('button', 'sa-action sa-danger', '归档');
    archiveBtn.setAttribute('type', 'button');
    actionsPanel.appendChild(renameBtn);
    actionsPanel.appendChild(pinBtn);
    actionsPanel.appendChild(archiveBtn);

    renamePanel = el('div', 'sa-rename-panel');
    renameInput = el('input', 'sa-rename-input');
    renameInput.setAttribute('type', 'text');
    renameInput.setAttribute('placeholder', '会话标题');
    const renameRow = el('div', 'sa-btn-row');
    cancelBtn = el('button', 'sa-btn', '取消');
    cancelBtn.setAttribute('type', 'button');
    saveBtn = el('button', 'sa-btn sa-btn-primary', '保存');
    saveBtn.setAttribute('type', 'button');
    renameRow.appendChild(cancelBtn);
    renameRow.appendChild(saveBtn);
    renamePanel.appendChild(renameInput);
    renamePanel.appendChild(renameRow);

    // 归档二次确认：文案把后果说全（宿主能还原，但手机端没有归档列表入口）。
    confirmPanel = el('div', 'sa-confirm');
    confirmPanel.setAttribute('role', 'group');
    confirmPanel.setAttribute('aria-label', '确认归档');
    confirmTextEl = el('div', 'sa-confirm-text', '归档后从列表移除，可在桌面端恢复');
    const confirmRow = el('div', 'sa-btn-row');
    confirmCancelBtn = el('button', 'sa-btn sa-confirm-cancel', '取消');
    confirmCancelBtn.setAttribute('type', 'button');
    confirmOkBtn = el('button', 'sa-btn sa-btn-danger', '归档');
    confirmOkBtn.setAttribute('type', 'button');
    confirmRow.appendChild(confirmCancelBtn);
    confirmRow.appendChild(confirmOkBtn);
    confirmPanel.appendChild(confirmTextEl);
    confirmPanel.appendChild(confirmRow);

    // 错误行放在 sheet 层（不属于任何一个面板）：重命名/置顶失败后切到确认态也不会被吃掉。
    errorEl = el('div', 'sa-error', '');
    errorEl.style.display = 'none';

    sheet.appendChild(head);
    sheet.appendChild(errorEl);
    sheet.appendChild(actionsPanel);
    root.appendChild(sheet);
    mount.appendChild(root);

    // 事件全部绑在模块自己创建的节点上，不依赖宿主的选择器约定。
    bind(closeBtn, 'click', () => back());
    bind(renameBtn, 'click', () => {
      if (busy || !current) return;
      setMode('rename');
      if (typeof renameInput.focus === 'function') renameInput.focus();
    });
    bind(pinBtn, 'click', () => act('pin'));
    // 归档不直接执行：先进确认态，点第二下才发 intent。
    bind(archiveBtn, 'click', () => {
      if (busy || !current) return;
      setMode('archive');
    });
    bind(cancelBtn, 'click', () => setMode('actions'));
    bind(saveBtn, 'click', () => submitRename());
    bind(renameInput, 'keydown', (event) => {
      if (event && event.key === 'Enter') submitRename();
    });
    bind(confirmCancelBtn, 'click', () => setMode('actions'));
    bind(confirmOkBtn, 'click', () => act('archive'));
    bind(root, 'click', (event) => {
      // 只有点到遮罩本身才退；点面板内不退。
      if (event && event.target === root) back();
    });

    if (typeof doc.addEventListener === 'function' && !escapeBound) {
      doc.addEventListener('keydown', onKeyDown);
      escapeBound = true;
    }
  }

  function onKeyDown(event) {
    if (event && event.key === 'Escape') back();
  }

  function setMode(next) {
    mode = next;
    // 进入重命名时清掉上一次的提示；退出重命名不清，否则失败反馈会被下一个场景吃掉。
    if (next === 'rename') clearError();
    paint();
  }

  function clearError() {
    if (!errorEl) return;
    errorEl.textContent = '';
    errorEl.style.display = 'none';
  }

  /**
   * 返回键 / 遮罩 / 关闭按钮的统一入口。
   * 有子场景（确认归档、重命名）先只退一层，菜单留着；已经是动作列表才真关。
   * 返回值按壳的约定：true = 这一下网页已处理（不论只退了一层还是关了菜单）。
   */
  function back() {
    if (!current) return false;
    if (mode !== 'actions') {
      setMode('actions');
      return true;
    }
    close();
    return true;
  }

  function close() {
    current = null;
    mode = 'actions';
    if (root) {
      root.style.display = 'none';
      root.setAttribute('aria-hidden', 'true');
    }
  }

  function showError(message) {
    errorEl.textContent = message;
    errorEl.style.display = 'block';
  }

  function submitRename() {
    if (busy || !current) return;
    const raw = renameInput.value;
    const title = typeof raw === 'string' ? raw.trim() : '';
    if (!title) {
      showError('标题不能为空');
      return;
    }
    const session = current;
    onAction({ type: 'rename', session, title });
    close();
  }

  function act(type) {
    if (busy || !current) return;
    const session = current;
    onAction({ type, session });
    close();
  }

  /**
   * 点色点：`none` 翻译成 null（清除）。
   * 点到当前已选的那一支就直接关菜单——省掉一次没有意义的 POST。
   * @param {string} tag
   */
  function pickColor(tag) {
    if (busy || !current) return;
    const nextTag = tag === 'none' ? null : tag;
    if (nextTag === colorTagOf(current)) {
      close();
      return;
    }
    const session = current;
    onAction({ type: 'color-tag', session, colorTag: nextTag });
    close();
  }

  function open(target) {
    if (disposed) return false;
    const session = resolveTarget(target);
    if (!session) return false;
    current = session;
    mode = 'actions';
    ensureDom();
    clearError();
    paint();
    root.style.display = 'flex';
    root.setAttribute('aria-hidden', 'false');
    return true;
  }

  function setList(next) {
    items = Array.isArray(next) ? next : [];
  }

  function setBusy(value) {
    busy = Boolean(value);
    if (root) paintBusy();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    current = null;
    mode = 'actions';
    for (const [node, type, handler] of bindings) {
      if (node && typeof node.removeEventListener === 'function') {
        node.removeEventListener(type, handler);
      }
    }
    bindings.length = 0;
    if (escapeBound && doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('keydown', onKeyDown);
      escapeBound = false;
    }
    if (root && root.parentNode) root.parentNode.removeChild(root);
    root = null;
    sheet = null;
    actionsPanel = null;
    colorRow = null;
    swatchBtns.length = 0;
    renamePanel = null;
    confirmPanel = null;
    confirmTextEl = null;
    confirmCancelBtn = null;
    confirmOkBtn = null;
    nameEl = null;
    pinBtn = null;
    renameInput = null;
    errorEl = null;
    saveBtn = null;
    cancelBtn = null;
    closeBtn = null;
  }

  return { open, close, back, isOpen: () => Boolean(current), setList, setBusy, dispose };
}
