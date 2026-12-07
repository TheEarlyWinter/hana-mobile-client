/* tests/session_actions.test.mjs
 *
 * web/session-actions.js 的单元测试与契约测试。
 *
 * 覆盖：
 * 1. 纯规划函数：请求体构造（rename / pin / archive / restore）、身份字段容错、
 *    空标题与缺目标的拒绝、不可变更新（不改原数组、不改原行对象）。
 * 2. 执行器：乐观更新先落地、成功后不再回写、失败回滚到原列表、
 *    服务端 4xx 也回滚并带状态码、列表已被后续操作替换时不做破坏性回滚。
 * 3. 视图：菜单结构与文案、置顶/取消置顶切换、重命名内联校验、
 *    onAction 事件形状、字符串 key 解析、dispose 后不再响应。
 *
 * 断言口径：模块只注入 fetchImpl，绝不直接读全局 S、不自己查别人的 DOM 节点；
 * 本文件的 mock document 故意不提供 getElementById / querySelector，控住这条边界。
 */

import assert from 'node:assert/strict';
import { sessionTitle } from '../web/session-list-view.js';
import {
  SESSION_COLOR_TAGS,
  SESSION_COLOR_TAG_LABELS,
  SessionActionError,
  colorTagOf,
  createSessionActions,
  createSessionActionsView,
  isPinned,
  isValidColorTag,
  planArchive,
  planRename,
  planRestore,
  planSetColorTag,
  planTogglePin,
  sameSession,
  sessionIdOf,
  sessionPathOf,
} from '../web/session-actions.js';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

const PATH_A = 'C:\\Users\\\\example\\.hanako\\agents\\hanako\\sessions\\a.jsonl';
const PATH_B = 'C:\\Users\\\\example\\.hanako\\agents\\hanako\\sessions\\b.jsonl';

const rowA = {
  sessionId: 'sess_a',
  path: PATH_A,
  title: '会话 A',
  pinned: false,
  modified: 3000,
};
const rowB = {
  sessionId: 'sess_b',
  path: PATH_B,
  title: '会话 B',
  pinned: true,
  modified: 2000,
};
const rowLegacy = { path: 'C:/legacy/only-path.jsonl', title: '只有路径' };

function makeList() {
  return [rowA, rowB, rowLegacy];
}

/* ------------------------------------------------------------------ */
/* mock DOM（只提供视图真正需要的最小面）                              */
/* ------------------------------------------------------------------ */

function createMockDocument() {
  const docListeners = new Map();

  function createElement(tag) {
    const listenerMap = new Map();
    const children = [];
    const classes = new Set();
    const attrs = new Map();

    const el = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      parentNode: null,
      children,
      style: {},
      disabled: false,
      value: '',
      _text: '',
      get textContent() {
        return this._text;
      },
      set textContent(val) {
        this._text = val == null ? '' : String(val);
        children.length = 0;
      },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
        toggle: (n, on) => {
          if (on === undefined) {
            if (classes.has(n)) classes.delete(n);
            else classes.add(n);
            return classes.has(n);
          }
          if (on) classes.add(n);
          else classes.delete(n);
          return Boolean(on);
        },
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = el;
        children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      addEventListener(type, fn) {
        if (!listenerMap.has(type)) listenerMap.set(type, new Set());
        listenerMap.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listenerMap.get(type)?.delete(fn);
      },
      fire(type, extra = {}) {
        const set = listenerMap.get(type);
        if (!set) return;
        for (const fn of [...set]) {
          fn({ type, target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...extra });
        }
      },
      listenerCount() {
        let n = 0;
        for (const set of listenerMap.values()) n += set.size;
        return n;
      },
    };

    Object.defineProperty(el, 'className', {
      enumerable: true,
      get: () => Array.from(classes).join(' '),
      set: (val) => {
        classes.clear();
        String(val || '')
          .split(/\s+/)
          .filter(Boolean)
          .forEach((n) => classes.add(n));
      },
    });

    return el;
  }

  return {
    createElement,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    fire(type, extra = {}) {
      const set = docListeners.get(type);
      if (!set) return;
      for (const fn of [...set]) fn({ type, target: null, preventDefault() {}, ...extra });
    },
    listenerCount(type) {
      return docListeners.get(type)?.size || 0;
    },
  };
}

function walk(node, visit) {
  if (!node) return;
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}

function findAll(root, pred) {
  const out = [];
  walk(root, (n) => {
    if (pred(n)) out.push(n);
  });
  return out;
}

function findByClass(root, cls) {
  return findAll(root, (n) => n.classList?.contains(cls))[0] || null;
}

function findButtonByText(root, text) {
  return findAll(root, (n) => n.tagName === 'BUTTON' && n.textContent === text)[0] || null;
}

function actionButtons(root) {
  return findAll(root, (n) => n.tagName === 'BUTTON' && n.classList.contains('sa-action'));
}

/* ------------------------------------------------------------------ */
/* 1. 字段容错                                                          */
/* ------------------------------------------------------------------ */

await t('字段容错：path / sessionPath、sessionId / id 都能取到', () => {
  assert.equal(sessionPathOf({ path: PATH_A }), PATH_A);
  assert.equal(sessionPathOf({ sessionPath: PATH_A }), PATH_A);
  assert.equal(sessionPathOf({ path: '  ' }), '');
  assert.equal(sessionPathOf(null), '');
  assert.equal(sessionIdOf({ sessionId: 'sess_a' }), 'sess_a');
  assert.equal(sessionIdOf({ id: 'sess_b' }), 'sess_b');
  assert.equal(sessionIdOf({}), '');
});

await t('isPinned：布尔、pinnedAt 都算置顶，脏值按未置顶', () => {
  assert.equal(isPinned({ pinned: true }), true);
  assert.equal(isPinned({ pinned: false }), false);
  assert.equal(isPinned({ pinnedAt: '2026-11-01T00:00:00Z' }), true);
  assert.equal(isPinned({ pinned: 'yes' }), true, '非空真值也算已置顶');
  assert.equal(isPinned({}), false);
  assert.equal(isPinned(null), false);
});

await t('sameSession：路径为主身份，盘符路径斜杠与大小写不敏感；只有 id 时按 id 对齐', () => {
  assert.equal(sameSession(rowA, { path: PATH_A.toLowerCase().replace(/\\/g, '/') }), true);
  assert.equal(sameSession(rowA, rowB), false);
  assert.equal(sameSession({ sessionId: 'sess_x' }, { sessionId: 'sess_x' }), true);
  assert.equal(sameSession({ sessionId: 'sess_x' }, { sessionId: 'sess_y' }), false);
  assert.equal(sameSession({ path: PATH_A }, { sessionId: 'sess_a' }), false, '一侧只有 id 时不能乱配');
  assert.equal(sameSession(null, rowA), false);
});

await t('sameSession：POSIX 路径保持大小写敏感（/work/A 与 /work/a 是两个会话）', () => {
  const posix = { path: '/work/Proj/session.jsonl' };
  assert.equal(sameSession(posix, { path: '/work/Proj/session.jsonl' }), true);
  assert.equal(sameSession(posix, { path: String.raw`/work/Proj\session.jsonl` }), true, '反斜杠仍可归一到正斜杠');
  assert.equal(sameSession(posix, { path: '/work/proj/session.jsonl' }), false, 'POSIX 大小写不同就是不同会话');
  // Windows 盘符路径不受影响：大小写、斜杠都能对上
  assert.equal(sameSession({ path: 'C:\\Work\\A.jsonl' }, { path: 'c:/work/a.jsonl' }), true);
});

/* ------------------------------------------------------------------ */
/* 2. planRename                                                        */
/* ------------------------------------------------------------------ */

await t('planRename：请求体是 { method, url, body:{ path, title } }，标题去空白', () => {
  const plan = planRename(rowA, '  新标题  ');
  assert.equal(plan.action, 'rename');
  assert.equal(plan.request.method, 'POST');
  assert.equal(plan.request.url, '/api/sessions/rename');
  assert.deepEqual(plan.request.body, { path: PATH_A, title: '新标题' });
});

await t('planRename：只有 sessionPath 的会话也能构造请求', () => {
  const plan = planRename({ sessionId: 'sess_c', sessionPath: PATH_B }, '改名');
  assert.deepEqual(plan.request.body, { path: PATH_B, title: '改名' });
});

await t('planRename：空标题 / 纯空白 / 非字符串一律拒绝，且不带请求', () => {
  for (const title of ['', '   ', '\t\n', null, undefined, 42, {}]) {
    assert.throws(
      () => planRename(rowA, title),
      (err) => {
        assert.ok(err instanceof SessionActionError, `期望 SessionActionError，实际 ${err?.name}`);
        assert.equal(err.code, 'invalid-title');
        return true;
      },
      `标题 ${JSON.stringify(title)} 应被拒绝`,
    );
  }
});

await t('planRename：缺 path 拒 missing-path，无任何身份拒 missing-target', () => {
  assert.throws(() => planRename({ sessionId: 'sess_a' }, '标题'), (err) => err.code === 'missing-path');
  assert.throws(() => planRename(null, '标题'), (err) => err.code === 'missing-target');
  assert.throws(() => planRename({}, '标题'), (err) => err.code === 'missing-target');
});

await t('planRename.apply：返回新数组，原数组与原行对象都不改', () => {
  const list = makeList();
  const snapshot = list.map((s) => ({ ...s }));
  const plan = planRename(rowA, '改过的 A');
  const next = plan.apply(list);

  assert.notEqual(next, list, '必须返回新数组');
  assert.equal(next.length, list.length);
  assert.deepEqual(list, snapshot, '原数组不能被改');
  assert.equal(rowA.title, '会话 A', '原行对象不能被改');
  assert.equal(next[0].title, '改过的 A');
  assert.equal(next[0].pinned, false, '其余字段原样保留');
  assert.equal(next[1], rowB, '未命中的行保持同一引用');
  assert.equal(next[2], rowLegacy);
});

await t('planRename.apply：路径大小写/斜杠差异也能命中目标行', () => {
  const list = makeList();
  const plan = planRename({ path: PATH_A.replace(/\\/g, '/').toUpperCase() }, '命中');
  const next = plan.apply(list);
  assert.equal(next[0].title, '命中');
  assert.equal(next[1], rowB);
});

await t('planRename.apply：列表不是数组时抛 TypeError', () => {
  const plan = planRename(rowA, '标题');
  assert.throws(() => plan.apply(null), TypeError);
  assert.throws(() => plan.apply({ sessions: [] }), TypeError);
});

/* ------------------------------------------------------------------ */
/* 3. planTogglePin                                                     */
/* ------------------------------------------------------------------ */

await t('planTogglePin：pinned 严格取反，body 带身份字段', () => {
  const on = planTogglePin(rowA);
  assert.equal(on.action, 'pin');
  assert.equal(on.request.url, '/api/sessions/pin');
  assert.equal(on.request.method, 'POST');
  assert.equal(on.request.body.pinned, true);
  assert.equal(on.request.body.sessionId, 'sess_a');
  assert.equal(on.request.body.sessionPath, PATH_A);

  const off = planTogglePin(rowB);
  assert.equal(off.request.body.pinned, false, '已置顶的会话要取反成 false');

  for (const plan of [on, off]) {
    assert.equal(typeof plan.request.body.pinned, 'boolean', 'pinned 必须是布尔，不能是字符串');
    assert.ok(!('path' in plan.request.body), 'pin 用 sessionPath，不能用 rename 的 path');
  }
});

await t('planTogglePin：pinnedAt 形式的行取反成 false；只有 id 时 body 只带 sessionId', () => {
  assert.equal(planTogglePin({ sessionId: 'sess_p', pinnedAt: '2026-11-01T00:00:00Z' }).request.body.pinned, false);
  const plan = planTogglePin({ sessionId: 'sess_only_id' });
  assert.deepEqual(plan.request.body, { pinned: true, sessionId: 'sess_only_id' });
});

await t('planTogglePin.apply：只改目标行的 pinned，不改原数组', () => {
  const list = makeList();
  const snapshot = list.map((s) => ({ ...s }));
  const next = planTogglePin(rowA).apply(list);

  assert.notEqual(next, list);
  assert.deepEqual(list, snapshot);
  assert.equal(rowA.pinned, false, '原行对象不能被改');
  assert.equal(next[0].pinned, true);
  assert.equal(next[1], rowB);
});

await t('planTogglePin.apply：以当前行取反，连续两次回到原值', () => {
  const list = makeList();
  const once = planTogglePin(rowA).apply(list);
  // 第二次要以「已置顶后的那一行」为输入，这才是真实调用顺序（视图反查的是列表里的最新行）
  const twice = planTogglePin(once[0]).apply(once);
  assert.equal(once[0].pinned, true);
  assert.equal(planTogglePin(once[0]).request.body.pinned, false, '取反依据是输入行自身');
  assert.equal(twice[0].pinned, false);
  assert.equal(list[0].pinned, false);
  assert.equal(rowA.pinned, false, '原行对象始终不被改');
});

/* ------------------------------------------------------------------ */
/* 4. planArchive / planRestore                                          */
/* ------------------------------------------------------------------ */

await t('planArchive：POST /api/sessions/archive，body 只放身份字段', () => {
  const plan = planArchive(rowA);
  assert.equal(plan.action, 'archive');
  assert.equal(plan.request.method, 'POST');
  assert.equal(plan.request.url, '/api/sessions/archive');
  assert.deepEqual(plan.request.body, { sessionId: 'sess_a', sessionPath: PATH_A });
  assert.ok(!('path' in plan.request.body));
  assert.ok(!('pinned' in plan.request.body));
});

await t('planArchive：文案不叫删除 —— 模块只暴露归档语义', () => {
  assert.equal(planArchive(rowLegacy).action, 'archive');
  assert.ok(!('delete' in planArchive(rowLegacy)));
  assert.throws(() => planArchive(null), (err) => err.code === 'missing-target');
  assert.throws(() => planArchive({}), (err) => err.code === 'missing-target');
});

await t('planArchive.apply：从列表里移除目标行，原数组不动', () => {
  const list = makeList();
  const snapshot = list.map((s) => ({ ...s }));
  const next = planArchive(rowA).apply(list);

  assert.notEqual(next, list);
  assert.equal(next.length, 2);
  assert.equal(next[0], rowB, '剩余行保持同一引用');
  assert.equal(next[1], rowLegacy);
  assert.deepEqual(list, snapshot, '原数组不能被改');
});

await t('planRestore：POST /api/sessions/restore，apply 把 archived 置回 false', () => {
  const archived = { ...rowA, archived: true };
  const list = [archived, rowB];
  const plan = planRestore(archived);
  assert.equal(plan.action, 'restore');
  assert.equal(plan.request.url, '/api/sessions/restore');
  assert.deepEqual(plan.request.body, { sessionId: 'sess_a', sessionPath: PATH_A });

  const next = plan.apply(list);
  assert.equal(next[0].archived, false);
  assert.equal(archived.archived, true, '原行对象不能被改');
  assert.equal(next[1], rowB);
});

/* ------------------------------------------------------------------ */
/* 5. 执行器：乐观更新 + 回滚                                            */
/* ------------------------------------------------------------------ */

function harness({ fetchImpl, initial = makeList() } = {}) {
  let list = initial;
  const commits = [];
  const errors = [];
  const calls = [];

  const impl =
    fetchImpl ||
    (() => Promise.resolve({ ok: true, status: 200, text: async () => '{"ok":true}' }));

  const actions = createSessionActions({
    fetchImpl: (url, init) => {
      calls.push({ url, init });
      return impl(url, init);
    },
    getList: () => list,
    commitList: (next) => {
      commits.push(next);
      list = next;
    },
    onError: (event) => errors.push(event),
  });

  return {
    actions,
    commits,
    errors,
    calls,
    get list() {
      return list;
    },
    setList(next) {
      list = next;
    },
  };
}

await t('执行器：成功路径发一次 POST，先乐观落地，结果返回 ok + 新列表', async () => {
  const h = harness();
  const result = await h.actions.rename(rowA, '  新名字 ');

  assert.equal(h.calls.length, 1);
  const { url, init } = h.calls[0];
  assert.equal(url, '/api/sessions/rename');
  assert.equal(init.method, 'POST');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(init.body), { path: PATH_A, title: '新名字' });

  assert.equal(h.commits.length, 1, '成功后只提交乐观结果，不再回写');
  assert.equal(h.commits[0][0].title, '新名字');
  assert.equal(h.list, h.commits[0]);

  assert.equal(result.ok, true);
  assert.equal(result.action, 'rename');
  assert.equal(result.list[0].title, '新名字');
  assert.equal(h.errors.length, 0);
});

await t('执行器：请求失败回滚到原列表，返回值带上错误', async () => {
  const h = harness({ fetchImpl: () => Promise.reject(new Error('网络断了')) });
  const before = h.list;
  const result = await h.actions.rename(rowA, '新名字');

  assert.equal(h.commits.length, 2, '先乐观提交，再回滚提交');
  assert.equal(h.commits[0][0].title, '新名字');
  assert.equal(h.commits[1], before, '回滚要把原列表原样提交回去');
  assert.equal(h.list, before);

  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.phase, 'request');
  assert.equal(result.error.message, '网络断了');
  assert.equal(result.list, before);

  assert.equal(h.errors.length, 1);
  assert.equal(h.errors[0].type, 'error');
  assert.equal(h.errors[0].action, 'rename');
  assert.equal(h.errors[0].rolledBack, true);
});

await t('执行器：服务端 4xx 也回滚，错误信息带状态码与服务端 detail', async () => {
  const h = harness({
    fetchImpl: () =>
      Promise.resolve({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: async () => '{"detail":"title must be non-empty"}',
      }),
  });
  const before = h.list;
  const result = await h.actions.rename(rowA, '新名字');

  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.error.status, 400);
  assert.match(result.error.message, /400/);
  assert.match(result.error.message, /title must be non-empty/);
  assert.equal(h.list, before);
});

await t('执行器：规划阶段被拒（空标题）不发请求、不动列表', async () => {
  const h = harness();
  const before = h.list;
  const result = await h.actions.rename(rowA, '   ');

  assert.equal(h.calls.length, 0, '空标题不能发请求');
  assert.equal(h.commits.length, 0, '空标题不能改列表');
  assert.equal(h.list, before);
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'plan');
  assert.equal(result.rolledBack, false);
  assert.equal(result.error.code, 'invalid-title');
  assert.equal(h.errors.length, 1);
});

await t('执行器：列表已被后续操作替换时不覆盖，rolledBack 报 false', async () => {
  let rejectFn = () => {};
  const h = harness({
    fetchImpl: () =>
      new Promise((resolve, reject) => {
        rejectFn = reject;
      }),
  });

  const pending = h.actions.togglePin(rowA);
  await Promise.resolve();
  assert.equal(h.commits.length, 1, '乐观更新已落地');

  const other = [rowB];
  h.setList(other);
  rejectFn(new Error('晚了'));
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, false, '别人的新状态不能被旧请求的回滚顶掉');
  assert.equal(h.list, other);
  assert.equal(h.errors[0].rolledBack, false);
  assert.equal(h.errors[0].stale, true);
});

await t('执行器：pin 走 /api/sessions/pin 且布尔取反；archive 走归档路由', async () => {
  const h = harness();
  await h.actions.togglePin(rowA);
  assert.equal(h.calls[0].url, '/api/sessions/pin');
  assert.equal(JSON.parse(h.calls[0].init.body).pinned, true);

  await h.actions.togglePin(rowB);
  assert.equal(JSON.parse(h.calls[1].init.body).pinned, false);

  await h.actions.archive(rowA);
  assert.equal(h.calls[2].url, '/api/sessions/archive');
  assert.ok(!('pinned' in JSON.parse(h.calls[2].init.body)));
  assert.equal(h.list.some((s) => s.sessionId === 'sess_a'), false, '归档后列表里不再有它');
});

await t('执行器：只用注入的 fetchImpl，不去碰 globalThis.fetch', async () => {
  const original = globalThis.fetch;
  let globalCalls = 0;
  globalThis.fetch = () => {
    globalCalls += 1;
    return Promise.reject(new Error('不应该走到全局 fetch'));
  };
  try {
    const h = harness();
    const result = await h.actions.rename(rowA, '新名字');
    assert.equal(result.ok, true);
    assert.equal(h.calls.length, 1);
    assert.equal(globalCalls, 0, '模块不能自己 fetch');
  } finally {
    globalThis.fetch = original;
  }
});

await t('执行器：注入的 fetch 不可用时报错，而不是静默成功', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = undefined;
  try {
    const holder = { list: makeList() };
    const actions = createSessionActions({
      fetchImpl: null,
      getList: () => holder.list,
      commitList: (next) => {
        holder.list = next;
      },
    });
    const result = await actions.rename(rowA, '新名字');
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, true, '没有 fetch 也属于请求失败，要回滚');
    assert.equal(result.error.code, 'no-fetch');
    assert.equal(holder.list[0].title, '会话 A', '列表要回到原状');
  } finally {
    globalThis.fetch = original;
  }
});

await t('执行器：commitList 抛异常时不 reject，错误也能返回', async () => {
  const actions = createSessionActions({
    fetchImpl: () => Promise.resolve({ ok: true, status: 200 }),
    getList: () => makeList(),
    commitList: () => {
      throw new Error('渲染炸了');
    },
  });
  const result = await actions.rename(rowA, '新名字');
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'plan');
  assert.equal(result.error.message, '渲染炸了');
});

await t('复审补测：commitList 返回的回滚闭包抛异常时不 reject，仍返回原请求错误', async () => {
  const requestError = new Error('改名请求炸了');
  let undoCalls = 0;
  let optimisticCommits = 0;
  const holder = { list: makeList() };

  const actions = createSessionActions({
    fetchImpl: () => Promise.reject(requestError),
    getList: () => holder.list,
    commitList: (next, meta) => {
      holder.list = next;
      if (meta?.phase !== 'optimistic') return undefined;
      optimisticCommits += 1;
      return () => {
        undoCalls += 1;
        throw new Error('首页桶回滚炸了');
      };
    },
  });

  const pending = actions.rename(rowA, '新名字');
  assert.ok(pending instanceof Promise, '执行器必须只返回 Promise');

  let rejectedWith = null;
  const result = await pending.catch((err) => {
    rejectedWith = err;
    return null;
  });

  assert.equal(rejectedWith, null, '注入的回滚闭包抛错也不得向外 reject');
  assert.ok(result, '必须解析成失败结果对象');
  assert.equal(optimisticCommits, 1, '乐观写入只做一次');
  assert.equal(undoCalls, 1, '请求失败时乐观写入返回的闭包必须被调用，且只调一次');
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'request');
  assert.equal(result.error, requestError, '保留原请求错误对象，不被回滚异常盖住');
  assert.equal(result.error.message, '改名请求炸了');
  assert.equal(holder.list[0].title, '会话 A', '抽屉列表仍按 sameList 回滚到原状');
});

await t('执行器：onError 回调自己抛异常也不会盖住原始错误', async () => {
  const actions = createSessionActions({
    fetchImpl: () => Promise.reject(new Error('网络断了')),
    getList: () => makeList(),
    commitList: () => {},
    onError: () => {
      throw new Error('提示框炸了');
    },
  });
  const result = await actions.togglePin(rowA);
  assert.equal(result.ok, false);
  assert.equal(result.error.message, '网络断了');
});

/* ------------------------------------------------------------------ */
/* 6. 视图                                                              */
/* ------------------------------------------------------------------ */

function makeView({ list = makeList() } = {}) {
  const doc = createMockDocument();
  const mount = doc.createElement('div');
  const events = [];
  const view = createSessionActionsView({
    document: doc,
    mount,
    list,
    onAction: (event) => events.push(event),
  });
  return { doc, mount, events, view };
}

await t('视图：open 后挂出菜单，标题取会话标题，三个动作文案正确', () => {
  const { mount, view } = makeView();
  assert.equal(view.isOpen(), false, '构造后不该自己打开');

  assert.equal(view.open(rowA), true);
  assert.equal(view.isOpen(), true);
  assert.equal(mount.children.length, 1, '菜单挂在传入的 mount 上');

  const root = mount.children[0];
  assert.equal(root.style.display, 'flex');
  assert.equal(findButtonByText(root, '重命名') != null, true);
  assert.equal(findButtonByText(root, '置顶') != null, true);
  assert.equal(findButtonByText(root, '归档') != null, true);
  assert.equal(findButtonByText(root, '删除'), null, '不能出现「删除」文案');

  const name = findByClass(root, 'sa-session-name');
  assert.equal(name.textContent, '会话 A');
});

await t('视图：已置顶的会话显示「取消置顶」，未置顶显示「置顶」', () => {
  const { mount, view } = makeView();
  view.open(rowA);
  assert.equal(findButtonByText(mount.children[0], '置顶') != null, true);

  view.open(rowB);
  assert.equal(findButtonByText(mount.children[0], '取消置顶') != null, true);
  assert.equal(findButtonByText(mount.children[0], '置顶'), null);
});

await t('视图：点置顶回调 { type:"pin", session } 并关闭', () => {
  const { mount, events, view } = makeView();
  view.open(rowA);
  const btn = findButtonByText(mount.children[0], '置顶');
  btn.fire('click');

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'pin');
  assert.equal(events[0].session, rowA);
  assert.equal(view.isOpen(), false);
});

await t('视图：点归档先进入确认态，不直接回调', () => {
  const { mount, events, view } = makeView();
  view.open(rowA);
  findButtonByText(mount.children[0], '归档').fire('click');

  assert.equal(events.length, 0, '归档不能点一下就生效');
  assert.equal(view.isOpen(), true);
  const root = mount.children[0];
  const text = findByClass(root, 'sa-confirm-text');
  assert.equal(text.textContent, '归档后从列表移除，可在桌面端恢复');
  assert.equal(findButtonByText(root, '置顶'), null, '确认态里动作列表已收起');

  // 确认后才回调，且文案仍是归档
  findByClass(root, 'sa-btn-danger').fire('click');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'archive');
  assert.equal(events[0].session, rowA);
  assert.equal(view.isOpen(), false);
});

await t('视图：进入重命名后输入框预填当前标题，空标题不发事件并提示', () => {
  const { mount, events, view } = makeView();
  view.open(rowA);
  findButtonByText(mount.children[0], '重命名').fire('click');

  const root = mount.children[0];
  const input = findByClass(root, 'sa-rename-input');
  assert.equal(input.value, '会话 A', '预填当前标题');
  assert.equal(findButtonByText(root, '重命名'), null, '重命名模式下动作列表收起');

  input.value = '   ';
  findButtonByText(root, '保存').fire('click');
  assert.equal(events.length, 0, '空标题不能触发重命名');
  const err = findByClass(root, 'sa-error');
  assert.ok(err.textContent.length > 0, '要给出可见提示');
  assert.equal(view.isOpen(), true, '校验失败时保持打开');

  input.value = '  新标题  ';
  findButtonByText(root, '保存').fire('click');
  assert.equal(events.length, 1);
  assert.deepEqual(
    { type: events[0].type, title: events[0].title },
    { type: 'rename', title: '新标题' },
    '标题要 trim 后回传',
  );
  assert.equal(view.isOpen(), false);
});

await t('视图：输入框回车等同保存', () => {
  const { mount, events, view } = makeView();
  view.open(rowA);
  findButtonByText(mount.children[0], '重命名').fire('click');

  const input = findByClass(mount.children[0], 'sa-rename-input');
  input.value = '回车改名';
  input.fire('keydown', { key: 'Enter' });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'rename');
  assert.equal(events[0].title, '回车改名');
});

await t('视图：用 path / sessionId 字符串也能打开，并取列表里最新的 pinned 状态', () => {
  const { mount, events, view } = makeView();
  assert.equal(view.open(PATH_A), true);
  assert.equal(findButtonByText(mount.children[0], '置顶') != null, true);

  view.close();
  view.setList(makeList().map((s) => (s.sessionId === 'sess_a' ? { ...s, pinned: true } : s)));
  assert.equal(view.open('sess_a'), true);
  assert.equal(findButtonByText(mount.children[0], '取消置顶') != null, true);

  findButtonByText(mount.children[0], '取消置顶').fire('click');
  assert.equal(events[0].session.sessionId, 'sess_a');
  assert.equal(events[0].session.pinned, true, '事件里的 session 是列表中的最新行');
});

await t('视图：未知 key 打不开，也不留下半开状态', () => {
  const { mount, view } = makeView();
  assert.equal(view.open('不存在的 key'), false);
  assert.equal(view.isOpen(), false);
  assert.equal(mount.children.length, 0);
});

await t('视图：遮罩点击与 Escape 都能关闭', () => {
  const { doc, mount, view } = makeView();
  view.open(rowA);
  const root = mount.children[0];
  root.fire('click', { target: root });
  assert.equal(view.isOpen(), false);

  view.open(rowA);
  doc.fire('keydown', { key: 'Escape' });
  assert.equal(view.isOpen(), false);
});

await t('视图：setBusy 禁用按钮，避免重复提交', () => {
  const { mount, view } = makeView();
  view.open(rowA);
  const root = mount.children[0];
  view.setBusy(true);
  assert.equal(actionButtons(root).every((b) => b.disabled === true), true);
  view.setBusy(false);
  assert.equal(actionButtons(root).every((b) => b.disabled === false), true);
});

await t('视图：dispose 摘掉节点、解绑监听，之后不再回调', () => {
  const { mount, events, view } = makeView();
  view.open(rowA);
  const root = mount.children[0];
  view.dispose();

  assert.equal(mount.children.length, 0, 'dom 要被摘掉');
  findButtonByText(root, '归档').fire('click');
  assert.equal(events.length, 0, 'dispose 之后不能再回调');
  assert.equal(view.isOpen(), false);
});

await t('视图：没有 document / mount 时立即报错，不静默降级', () => {
  assert.throws(() => createSessionActionsView({ mount: {} }), /document/);
  assert.throws(() => createSessionActionsView({ document: createMockDocument() }), /mount/);
});

/* ------------------------------------------------------------------ */
/* 7. 标题回退（宿主 title 恒为 null，会话名在 firstMessage 里）            */
/* ------------------------------------------------------------------ */

// 真机上的真实形状：title 是 null，名字只有 firstMessage。
const rowNullTitle = {
  sessionId: 'sess_untitled',
  path: 'C:\\sessions\\untitled.jsonl',
  title: null,
  firstMessage: '测速一下',
  pinned: false,
  modified: 1500,
};

function menuName(list, target) {
  const { mount, view } = makeView({ list });
  assert.equal(view.open(target), true);
  return findByClass(mount.children[0], 'sa-session-name').textContent;
}

await t('标题回退：title 为 null 时用 firstMessage，不能显示 (无标题)', () => {
  assert.equal(menuName([rowNullTitle], rowNullTitle), '测速一下');
});

await t('标题回退：从列表反查权威行后依然用 firstMessage（接线层注入的假 title 不算数）', () => {
  // 复现缺陷路径：调用方为了兜底传了 { ...s, title: '假标题' }，
  // 视图会优先用列表里的权威行，所以模块自己的解析必须能从 firstMessage 取到名字。
  const patched = { ...rowNullTitle, title: '假标题' };
  assert.equal(menuName([rowNullTitle], patched), '测速一下');
});

await t('标题回退：优先级 title → name → firstMessage；空白串不算有值', () => {
  assert.equal(
    menuName([{ ...rowNullTitle, title: '正式标题', name: '旧名字' }], rowNullTitle),
    '正式标题',
    'title 优先于 name',
  );
  assert.equal(menuName([{ ...rowNullTitle, title: null, name: '旧名字' }], rowNullTitle), '旧名字');
  assert.equal(
    menuName([{ ...rowNullTitle, title: '   ' }], rowNullTitle),
    '测速一下',
    '空白 title 要继续回退到 firstMessage',
  );
});

await t('标题回退：firstMessage 前 60 字截断，与 session-list-view 的 sessionTitle 一致', () => {
  const long = '字'.repeat(80);
  const { mount, view } = makeView({ list: [{ ...rowNullTitle, firstMessage: long }] });
  view.open(rowNullTitle);
  const shown = findByClass(mount.children[0], 'sa-session-name').textContent;
  assert.equal(shown, '字'.repeat(60));
  assert.equal(shown.length, 60);
});

await t('标题回退：firstMessage 去首尾空白', () => {
  const { mount, view } = makeView({ list: [{ ...rowNullTitle, firstMessage: '  测速一下  ' }] });
  view.open(rowNullTitle);
  assert.equal(findByClass(mount.children[0], 'sa-session-name').textContent, '测速一下');
});

await t('标题回退：重命名输入框预填 firstMessage 派生的标题', () => {
  const { mount, view } = makeView({ list: [rowNullTitle] });
  view.open(rowNullTitle);
  findButtonByText(mount.children[0], '重命名').fire('click');
  assert.equal(findByClass(mount.children[0], 'sa-rename-input').value, '测速一下');
});

await t('标题回退：完全没有名字时显示 (无标题)，重命名预填留空', () => {
  const bare = { sessionId: 'sess_bare', path: 'C:\\sessions\\bare.jsonl', title: null, firstMessage: '   ' };
  const { mount, view } = makeView({ list: [bare] });
  view.open(bare);
  assert.equal(findByClass(mount.children[0], 'sa-session-name').textContent, '(无标题)');

  findButtonByText(mount.children[0], '重命名').fire('click');
  assert.equal(findByClass(mount.children[0], 'sa-rename-input').value, '', '占位标题不能预填进输入框');
});

await t('标题回退：与 session-list-view 的 sessionTitle 逐例对齐', () => {
  const cases = [
    { title: '正式标题', name: '名字', firstMessage: '第一句' },
    { title: null, name: '名字', firstMessage: '第一句' },
    { title: null, firstMessage: '测速一下' },
    { title: '   ', firstMessage: '测速一下' },
    { title: null, firstMessage: '  测速一下  ' },
    { title: null, firstMessage: '字'.repeat(80) },
    { title: null, firstMessage: '   ' },
    { title: null },
    {},
  ];
  for (const fixture of cases) {
    const row = { ...rowNullTitle, ...fixture };
    const expected = sessionTitle(row);
    assert.equal(menuName([row], row), expected, `与列表不一致：${JSON.stringify(fixture)}`);
  }
});

/* ------------------------------------------------------------------ */
/* 8. 归档二次确认（菜单内的状态机，不是第二个弹窗）                       */
/* ------------------------------------------------------------------ */

// 把视图接到真的执行器上：能数出到底发了几次请求。
function makeLiveView() {
  const h = harness();
  const doc = createMockDocument();
  const mount = doc.createElement('div');
  const events = [];
  const view = createSessionActionsView({
    document: doc,
    mount,
    list: makeList(),
    onAction: (event) => {
      events.push(event);
      if (event.type === 'archive') h.actions.archive(event.session);
      if (event.type === 'pin') h.actions.togglePin(event.session);
    },
  });
  return { h, doc, mount, events, view, root: () => mount.children[0] };
}

await t('归档确认：确认后才发一次 POST /api/sessions/archive', async () => {
  const { h, mount, view } = makeLiveView();
  view.open(rowA);
  findButtonByText(mount.children[0], '归档').fire('click');
  assert.equal(h.calls.length, 0, '进入确认态不能发请求');

  findByClass(mount.children[0], 'sa-btn-danger').fire('click');
  await Promise.resolve();
  assert.equal(h.calls.length, 1, '只发一次');
  assert.equal(h.calls[0].url, '/api/sessions/archive');
  assert.equal(h.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(h.calls[0].init.body), { sessionId: 'sess_a', sessionPath: PATH_A });
  assert.equal(view.isOpen(), false, '执行后菜单收起');
});

await t('归档确认：取消回到操作列表，不发请求', () => {
  const { h, mount, events, view } = makeLiveView();
  view.open(rowA);
  findButtonByText(mount.children[0], '归档').fire('click');
  findByClass(mount.children[0], 'sa-confirm-cancel').fire('click');

  assert.equal(h.calls.length, 0);
  assert.equal(events.length, 0);
  assert.equal(view.isOpen(), true, '取消只是退出确认态');
  assert.equal(findButtonByText(mount.children[0], '置顶') != null, true, '回到动作列表');
  assert.equal(findByClass(mount.children[0], 'sa-confirm-text'), null);
});

await t('归档确认：返回键先退确认态，再按一次才关菜单', () => {
  const { doc, mount, view } = makeLiveView();
  view.open(rowA);
  findButtonByText(mount.children[0], '归档').fire('click');

  doc.fire('keydown', { key: 'Escape' });
  assert.equal(view.isOpen(), true, '第一下只收确认态');
  assert.equal(findButtonByText(mount.children[0], '置顶') != null, true);

  doc.fire('keydown', { key: 'Escape' });
  assert.equal(view.isOpen(), false, '第二下才关菜单');
});

await t('归档确认：遮罩点击也只是退回操作列表', () => {
  const { mount, view } = makeLiveView();
  view.open(rowA);
  findButtonByText(mount.children[0], '归档').fire('click');
  const root = mount.children[0];
  root.fire('click', { target: root });
  assert.equal(view.isOpen(), true);
  assert.equal(findButtonByText(root, '置顶') != null, true);
});

await t('归档确认：确认按钮保持危险色，取消是普通按钮', () => {
  const { mount, view } = makeLiveView();
  view.open(rowA);
  findButtonByText(mount.children[0], '归档').fire('click');
  const root = mount.children[0];
  const confirm = findByClass(root, 'sa-btn-danger');
  assert.equal(confirm.textContent, '归档');
  assert.equal(findByClass(root, 'sa-confirm-cancel').textContent, '取消');
  assert.equal(findButtonByText(root, '归档'), confirm, '确认态里只有这一个归档按钮');
});

await t('归档确认：重命名的校验错误不会被确认态吃掉', () => {
  const { doc, mount, view } = makeLiveView();
  view.open(rowA);
  findButtonByText(mount.children[0], '重命名').fire('click');
  findByClass(mount.children[0], 'sa-rename-input').value = '  ';
  findButtonByText(mount.children[0], '保存').fire('click');
  assert.ok(findByClass(mount.children[0], 'sa-error').textContent.length > 0);

  doc.fire('keydown', { key: 'Escape' }); // 退出重命名
  findButtonByText(mount.children[0], '归档').fire('click');

  const err = findByClass(mount.children[0], 'sa-error');
  assert.equal(err.textContent, '标题不能为空', '错误提示在确认态里仍然可见');
  assert.equal(err.style.display, 'block');
});

await t('back()：菜单未打开返回 false；确认态一步退层，再按才关', () => {
  const { mount, view } = makeLiveView();
  assert.equal(view.back(), false, '没开会就把退出决定留给原生');

  view.open(rowA);
  findButtonByText(mount.children[0], '归档').fire('click');
  assert.equal(view.back(), true, '确认态退一层也算已处理');
  assert.equal(view.isOpen(), true, '退掉确认态后菜单还在');
  assert.equal(view.back(), true);
  assert.equal(view.isOpen(), false);
  assert.equal(view.back(), false);
});

/* ------------------------------------------------------------------ */
/* 9. 会话色标：纯函数与规划器（1.6.30-beta 6 色 + 清除）                 */
/* ------------------------------------------------------------------ */

await t('SESSION_COLOR_TAGS / 标签：顺序固定 6 色，中文名对齐官方 locales/zh.json', () => {
  assert.deepEqual([...SESSION_COLOR_TAGS], ['mist', 'sage', 'wheat', 'clay', 'rose', 'lilac']);
  assert.equal(Object.isFrozen(SESSION_COLOR_TAGS), true, '枚举必须冻结，避免被就地改掉');
  assert.deepEqual(
    { ...SESSION_COLOR_TAG_LABELS },
    { none: '无', mist: '雾蓝', sage: '灰绿', wheat: '麦黄', clay: '陶土', rose: '灰粉', lilac: '藕紫' },
  );
  assert.equal(Object.isFrozen(SESSION_COLOR_TAG_LABELS), true);
});

await t('isValidColorTag / colorTagOf：只认 6 色字符串，其余一律 null', () => {
  for (const tag of SESSION_COLOR_TAGS) assert.equal(isValidColorTag(tag), true, `${tag} 应有效`);
  for (const bad of ['', 'none', 'blue', 'MIST', null, undefined, 123, {}, []]) {
    assert.equal(isValidColorTag(bad), false, `${JSON.stringify(bad)} 不应有效`);
  }
  assert.equal(colorTagOf({ colorTag: 'rose' }), 'rose');
  assert.equal(colorTagOf({ colorTag: null }), null);
  assert.equal(colorTagOf({ colorTag: 'blue' }), null, '未知色标按无色处理');
  assert.equal(colorTagOf({}), null);
  assert.equal(colorTagOf(null), null);
});

await t('planSetColorTag：6 色与 null 都能构造请求，body 带 colorTag + 身份字段', () => {
  for (const tag of SESSION_COLOR_TAGS) {
    const plan = planSetColorTag(rowA, tag);
    assert.equal(plan.action, 'color-tag');
    assert.equal(plan.request.method, 'POST');
    assert.equal(plan.request.url, '/api/sessions/color-tag');
    assert.deepEqual(plan.request.body, { colorTag: tag, sessionId: 'sess_a', sessionPath: PATH_A });
    assert.equal(plan.target, rowA);
  }
  assert.deepEqual(planSetColorTag(rowLegacy, null).request.body, {
    colorTag: null,
    sessionPath: 'C:/legacy/only-path.jsonl',
  });
});

await t('planSetColorTag：非法色标一律拒 invalid-color-tag，且带不上请求', () => {
  for (const bad of ['', 'blue', 'none', undefined, 123, {}, true]) {
    assert.throws(
      () => planSetColorTag(rowA, bad),
      (err) => {
        assert.ok(err instanceof SessionActionError, `期望 SessionActionError，实际 ${err?.name}`);
        assert.equal(err.code, 'invalid-color-tag');
        return true;
      },
      `色标 ${JSON.stringify(bad)} 应被拒`,
    );
  }
});

await t('planSetColorTag：缺身份拒 missing-target', () => {
  assert.throws(() => planSetColorTag(null, 'mist'), (err) => err.code === 'missing-target');
  assert.throws(() => planSetColorTag({}, 'mist'), (err) => err.code === 'missing-target');
});

await t('planSetColorTag.apply：不可变改行，null 也能清除', () => {
  const list = [{ ...rowA, colorTag: 'sage' }, rowB, rowLegacy];
  const snapshot = list.map((s) => ({ ...s }));
  const set = planSetColorTag(list[0], 'clay').apply(list);

  assert.notEqual(set, list, '必须返回新数组');
  assert.equal(set[0].colorTag, 'clay');
  assert.equal(set[1], rowB, '未命中的行保持同一引用');
  assert.deepEqual(list, snapshot, '原数组不能被改');

  const cleared = planSetColorTag(set[0], null).apply(set);
  assert.equal(cleared[0].colorTag, null);
  assert.equal(set[0].colorTag, 'clay', '原行对象不能被改');
});

await t('planTogglePin.apply：取消置顶显式清空 pinnedAt 与 pinOrder', () => {
  const row = { ...rowB, pinnedAt: '2026-11-01T00:00:00Z', pinOrder: 3 };
  const next = planTogglePin(row).apply([row]);
  assert.equal(next[0].pinned, false);
  assert.equal(next[0].pinnedAt, null, '取消置顶必须把 pinnedAt 清成 null');
  assert.equal(next[0].pinOrder, null, '取消置顶必须把 pinOrder 清成 null');
  assert.equal(row.pinnedAt, '2026-11-01T00:00:00Z', '原行对象不能被改');
  assert.equal(isPinned(next[0]), false);
});

await t('planTogglePin.apply：只带 pinnedAt 的服务端行取消置顶后彻底不算置顶', () => {
  const serverRow = { sessionId: 'sess_srv', path: '/srv/a.jsonl', pinnedAt: '2026-11-02T00:00:00Z' };
  assert.equal(isPinned(serverRow), true, '前置：只有 pinnedAt 也算置顶');
  const next = planTogglePin(serverRow).apply([serverRow]);
  assert.equal(isPinned(next[0]), false);
  assert.equal(next[0].pinnedAt, null);
  assert.equal(next[0].pinOrder, null);
});

await t('planTogglePin.apply：置顶时补出 pinnedAt，已有值不动', () => {
  const fresh = planTogglePin(rowA).apply([rowA]);
  assert.equal(fresh[0].pinned, true);
  assert.match(String(fresh[0].pinnedAt), /^\d{4}-\d{2}-\d{2}T/, '置顶要写一个 ISO 时间');

  const existing = { ...rowB, pinnedAt: '2026-11-01T00:00:00Z', pinOrder: 1 };
  const rePinned = planTogglePin({ ...existing, pinned: false }).apply([existing]);
  assert.equal(rePinned[0].pinnedAt, '2026-11-01T00:00:00Z');
});

/* ------------------------------------------------------------------ */
/* 10. 单会话串行写队列 + 防回跳乐观覆写层                                */
/* ------------------------------------------------------------------ */

const tick0 = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 可精确控制每次请求何时回包、并注入 now 的执行器夹具。 */
function gateHarness({ initial = makeList(), now = () => 0, settledHoldMs = 15000 } = {}) {
  let list = initial;
  const commits = [];
  const errors = [];
  const gates = [];
  const urls = [];

  const actions = createSessionActions({
    fetchImpl: (url) => {
      urls.push(url);
      return new Promise((resolve, reject) => gates.push({ resolve, reject }));
    },
    getList: () => list,
    commitList: (next) => {
      commits.push(next);
      list = next;
    },
    onError: (event) => errors.push(event),
    now,
    settledHoldMs,
  });

  return {
    actions,
    commits,
    errors,
    gates,
    urls,
    get list() {
      return list;
    },
    setList(next) {
      list = next;
    },
  };
}

await t('串行队列：同会话两次写操作严格按触发顺序先后发出', async () => {
  const h = gateHarness();
  const p1 = h.actions.setColorTag(rowA, 'mist');
  const p2 = h.actions.setColorTag({ ...rowA }, 'sage');

  await tick0();
  assert.equal(h.gates.length, 1, '第二个请求必须等第一个结束后才发出');

  h.gates[0].resolve({ ok: true, status: 200 });
  await tick0();
  assert.equal(h.gates.length, 2, '第一个结束后第二个才发出');

  h.gates[1].resolve({ ok: true, status: 200 });
  const r1 = await p1;
  const r2 = await p2;

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.deepEqual(h.urls, ['/api/sessions/color-tag', '/api/sessions/color-tag']);
  assert.equal(h.list[0].colorTag, 'sage', '最终落在最后点的那一色');
});

await t('串行队列：不同会话的写操作并行发出，互不等待', async () => {
  const h = gateHarness();
  const p1 = h.actions.setColorTag(rowA, 'mist');
  const p2 = h.actions.setColorTag(rowB, 'lilac');

  await tick0();
  assert.equal(h.gates.length, 2, '不同会话不能互相排队');

  h.gates[0].resolve({ ok: true, status: 200 });
  h.gates[1].resolve({ ok: true, status: 200 });
  assert.equal((await p1).ok, true);
  assert.equal((await p2).ok, true);
  assert.equal(h.list.find((r) => r.sessionId === 'sess_a').colorTag, 'mist');
  assert.equal(h.list.find((r) => r.sessionId === 'sess_b').colorTag, 'lilac');
});

await t('串行队列：前一个请求失败不阻断后一个', async () => {
  const h = gateHarness();
  const p1 = h.actions.setColorTag(rowA, 'mist');
  const p2 = h.actions.setColorTag({ ...rowA }, 'sage');

  await tick0();
  h.gates[0].reject(new Error('第一条挂了'));
  await tick0();
  assert.equal(h.gates.length, 2, '失败也要放行后续请求');
  h.gates[1].resolve({ ok: true, status: 200 });

  await p1;
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(h.list[0].colorTag, 'sage');
});

await t('防回跳 1：写在途时列表刷新回旧值，reconcileList 保持乐观新值', async () => {
  const h = gateHarness();
  const pending = h.actions.setColorTag(rowA, 'mist');
  await tick0();
  assert.equal(h.list[0].colorTag, 'mist', '乐观值已落地');

  const loadMark = h.actions.beginListLoad();
  const serverOld = makeList(); // 服务端还没写进去
  const reconciled = h.actions.reconcileList(serverOld, { loadMark });

  assert.notEqual(reconciled, serverOld, '必须返回新数组');
  assert.equal(reconciled[0].colorTag, 'mist', '在途乐观色标必须覆写服务端旧值');
  assert.equal(serverOld[0].colorTag, undefined, '不能就地改服务端数组');

  h.gates[0].resolve({ ok: true, status: 200 });
  assert.equal((await pending).ok, true);
});

await t('防回跳 2：写在途期间发起的 GET（loadMark < settledMark）晚到仍覆写', async () => {
  const h = gateHarness();
  const pending = h.actions.setColorTag(rowA, 'mist');
  await tick0();

  const loadMark = h.actions.beginListLoad(); // 早于写操作落地

  h.gates[0].resolve({ ok: true, status: 200 });
  const result = await pending;
  assert.equal(result.ok, true);

  const serverStale = makeList();
  const reconciled = h.actions.reconcileList(serverStale, { loadMark });
  assert.equal(reconciled[0].colorTag, 'mist', '早于写完成的 GET 不能把新值顶回去');
});

await t('防回跳 3：写完成后发起的新 GET（loadMark >= settledMark）自动释放覆写', async () => {
  const h = gateHarness();
  const pending = h.actions.setColorTag(rowA, 'mist');
  await tick0();
  h.gates[0].resolve({ ok: true, status: 200 });
  await pending;

  const loadMark = h.actions.beginListLoad(); // 写操作已完成之后才发起
  const serverFresh = makeList(); // 服务端仍没带上色标（极端情况）
  const reconciled = h.actions.reconcileList(serverFresh, { loadMark });
  assert.equal(reconciled, serverFresh, '已落地的覆写必须释放，以服务端最新为准');
});

await t('防回跳 4：在途期间经历过 reconcile 刷新，随后写失败要回滚到 rawList', async () => {
  const h = gateHarness();
  const pending = h.actions.setColorTag(rowA, 'mist');
  await tick0();

  const loadMark = h.actions.beginListLoad();
  const serverList = makeList();
  const reconciled = h.actions.reconcileList(serverList, { loadMark });
  h.setList(reconciled); // 宿主把 reconcile 结果写进 S.sessions 并重绘

  h.gates[0].reject(new Error('色标写入失败'));
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true, 'reconcile 之后失败也要回滚，不能把乐观色标永久卡住');
  assert.equal(result.stale, false);
  assert.equal(result.list[0].colorTag, undefined, '失败后色标必须回到服务端原状');
  assert.equal(h.list, serverList, '回滚提交的是 rawList');
  assert.equal(h.commits.at(-1), serverList);
});

await t('防回跳 4b：reconcile 之后失败，置顶也要回到原状', async () => {
  const h = gateHarness();
  const pending = h.actions.togglePin(rowA);
  await tick0();
  assert.equal(h.list[0].pinned, true);

  const loadMark = h.actions.beginListLoad();
  const serverList = makeList();
  h.setList(h.actions.reconcileList(serverList, { loadMark }));

  h.gates[0].reject(new Error('置顶失败'));
  const result = await pending;

  assert.equal(result.rolledBack, true);
  assert.equal(isPinned(h.list[0]), false, '失败后不能留在置顶态');
  assert.equal(h.list[0].pinnedAt, undefined);
});

await t('防回跳 5：同会话连点 mist → sage，前者失败不得覆盖后者', async () => {
  const h = gateHarness();
  const p1 = h.actions.setColorTag(rowA, 'mist');
  const p2 = h.actions.setColorTag({ ...rowA }, 'sage');

  await tick0();
  h.gates[0].reject(new Error('第一条失败'));
  await tick0();
  h.gates[1].resolve({ ok: true, status: 200 });

  const r1 = await p1;
  const r2 = await p2;

  assert.equal(r1.ok, false);
  assert.equal(r1.rolledBack, false, '已被同字段新操作覆盖时不得回滚');
  assert.equal(r1.stale, true);
  assert.equal(r2.ok, true);
  assert.equal(h.list[0].colorTag, 'sage', '后点的色标必须留住');
  assert.equal(h.commits.length, 2, '只有两次乐观提交，失败那次不回滚覆盖新态');
});

await t('reset()：清空在途覆写与串行队列', async () => {
  const h = gateHarness();
  const pending = h.actions.setColorTag(rowA, 'mist');
  await tick0();

  h.actions.reset();

  const loadMark = h.actions.beginListLoad();
  const serverList = makeList();
  assert.equal(h.actions.reconcileList(serverList, { loadMark }), serverList, 'reset 后不再有任何覆写');

  // 队列也清空了：新写操作不必等待旧请求。
  const p2 = h.actions.setColorTag(rowB, 'rose');
  await tick0();
  assert.equal(h.gates.length, 2, 'reset 后的新请求立刻发出');

  h.gates[0].resolve({ ok: true, status: 200 });
  h.gates[1].resolve({ ok: true, status: 200 });
  await pending;
  assert.equal((await p2).ok, true);
});

await t('settledHoldMs：已落地覆写在保留窗口内仍生效，超过后按时间兜底清理', async () => {
  let stamp = 1000;
  const h = gateHarness({ now: () => stamp, settledHoldMs: 50 });
  const pending = h.actions.setColorTag(rowA, 'mist');
  await tick0();
  const loadMark = h.actions.beginListLoad(); // 早于写操作落地
  h.gates[0].resolve({ ok: true, status: 200 });
  await pending;

  const serverList = makeList();
  assert.equal(
    h.actions.reconcileList(serverList, { loadMark })[0].colorTag,
    'mist',
    '保留窗口内的旧 GET 仍要覆写',
  );

  // 时间推过 settledHoldMs：即便 GET 早于写完成，也不能再一直压着服务端
  stamp += 10_000;
  assert.equal(
    h.actions.reconcileList(serverList, { loadMark })[0].colorTag,
    undefined,
    '过期条目必须被清理，以服务端为准',
  );
});

await t('reconcileList：不传 loadMark 时不覆写已落地条目，原样返回服务端列表', async () => {
  const h = gateHarness();
  const pending = h.actions.setColorTag(rowA, 'mist');
  await tick0();
  h.gates[0].resolve({ ok: true, status: 200 });
  await pending;

  const serverList = makeList();
  assert.equal(h.actions.reconcileList(serverList), serverList);
});

await t('reconcileList：无 loadMark 时只叠 pending，不能把已落地 settled 条目带回', async () => {
  const h = gateHarness();

  // A 的色标已经成功落地，成为 settled 覆写。
  const done = h.actions.setColorTag(rowA, 'mist');
  await tick0();
  h.gates[0].resolve({ ok: true, status: 200 });
  await done;

  // B 的色标仍在途：这次无 loadMark 的刷新只应叠 B 的 pending。
  const pending = h.actions.setColorTag(rowB, 'lilac');
  await tick0();

  const serverList = makeList();
  const reconciled = h.actions.reconcileList(serverList);
  const a = reconciled.find((row) => row.sessionId === 'sess_a');
  const b = reconciled.find((row) => row.sessionId === 'sess_b');

  assert.equal(a.colorTag, undefined, '已落地 settled 条目被 active 过滤掉后不得被整份 overlays 重新叠回');
  assert.equal(b.colorTag, 'lilac', 'pending 条目仍要生效');

  h.gates[1].resolve({ ok: true, status: 200 });
  await pending;
});

await t('setColorTag：内部错误不 reject，返回值形状与其它动作一致', async () => {
  const h = gateHarness();
  const bad = await h.actions.setColorTag(rowA, 'blue');
  assert.equal(bad.ok, false);
  assert.equal(bad.phase, 'plan');
  assert.equal(bad.error.code, 'invalid-color-tag');
  assert.equal(h.gates.length, 0, '非法色标不能发请求');
});

/* ------------------------------------------------------------------ */
/* 11. 菜单色标行                                                        */
/* ------------------------------------------------------------------ */

function colorSwatches(root) {
  return findAll(root, (n) => n.classList?.contains('sa-color-swatch'));
}

await t('菜单色标：渲染「无」+ 6 色共 7 个色点，顺序与 aria-label 对齐官方文案', () => {
  const { mount, view } = makeView();
  view.open(rowA);
  const root = mount.children[0];

  const rowEl = findByClass(root, 'sa-color-row');
  assert.ok(rowEl, '动作面板里要有色标行');
  assert.equal(rowEl.getAttribute('role'), 'radiogroup');
  assert.equal(findByClass(root, 'sa-color-label').textContent, '颜色');

  const swatches = colorSwatches(root);
  assert.deepEqual(
    swatches.map((b) => b.getAttribute('data-color-tag')),
    ['none', 'mist', 'sage', 'wheat', 'clay', 'rose', 'lilac'],
  );
  assert.deepEqual(
    swatches.map((b) => b.getAttribute('aria-label')),
    ['无', '雾蓝', '灰绿', '麦黄', '陶土', '灰粉', '藕紫'],
  );
});

await t('菜单色标：三个 .sa-action 主按钮不受影响（色点不是 .sa-action）', () => {
  const { mount, view } = makeView();
  view.open(rowA);
  const root = mount.children[0];
  assert.deepEqual(actionButtons(root).map((b) => b.textContent), ['重命名', '置顶', '归档']);
});

await t('菜单色标：高亮当前色标，无 colorTag 时高亮「无」', () => {
  const { mount, view } = makeView({
    list: [{ ...rowA, colorTag: 'sage' }, rowB, rowLegacy],
  });
  view.open(rowA);
  const checked = colorSwatches(mount.children[0])
    .filter((b) => b.getAttribute('aria-checked') === 'true')
    .map((b) => b.getAttribute('data-color-tag'));
  assert.deepEqual(checked, ['sage']);
  const selected = colorSwatches(mount.children[0])
    .filter((b) => b.classList.contains('is-selected'))
    .map((b) => b.getAttribute('data-color-tag'));
  assert.deepEqual(selected, ['sage']);

  view.close();
  view.open(rowB);
  const noneChecked = colorSwatches(mount.children[0])
    .filter((b) => b.getAttribute('aria-checked') === 'true')
    .map((b) => b.getAttribute('data-color-tag'));
  assert.deepEqual(noneChecked, ['none'], '没有色标时选中的是「无」');
});

await t('菜单色标：点新色标发出 { type:"color-tag", session, colorTag } 并关闭', () => {
  const { mount, events, view } = makeView();
  view.open(rowA);
  const root = mount.children[0];
  colorSwatches(root).find((b) => b.getAttribute('data-color-tag') === 'wheat').fire('click');

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'color-tag');
  assert.equal(events[0].session, rowA);
  assert.equal(events[0].colorTag, 'wheat');
  assert.equal(view.isOpen(), false);
});

await t('菜单色标：点「无」发 colorTag: null（清除）', () => {
  const { mount, events, view } = makeView({
    list: [{ ...rowA, colorTag: 'clay' }, rowB, rowLegacy],
  });
  view.open(rowA);
  colorSwatches(mount.children[0]).find((b) => b.getAttribute('data-color-tag') === 'none').fire('click');

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'color-tag');
  assert.equal(events[0].colorTag, null);
});

await t('菜单色标：点当前已选色标只关闭，不发无意义的重复 POST', () => {
  const { mount, events, view } = makeView({
    list: [{ ...rowA, colorTag: 'rose' }, rowB, rowLegacy],
  });
  view.open(rowA);
  colorSwatches(mount.children[0]).find((b) => b.getAttribute('data-color-tag') === 'rose').fire('click');

  assert.equal(events.length, 0, '同一色标不重复提交');
  assert.equal(view.isOpen(), false);
});

await t('菜单色标：setBusy(true) 同步禁用全部色点，busy 时点击不发事件', () => {
  const { mount, events, view } = makeView();
  view.open(rowA);
  const root = mount.children[0];

  view.setBusy(true);
  assert.equal(colorSwatches(root).every((b) => b.disabled === true), true);

  colorSwatches(root).find((b) => b.getAttribute('data-color-tag') === 'sage').fire('click');
  assert.equal(events.length, 0, 'busy 时不能发事件');

  view.setBusy(false);
  assert.equal(colorSwatches(root).every((b) => b.disabled === false), true);
  colorSwatches(root).find((b) => b.getAttribute('data-color-tag') === 'sage').fire('click');
  assert.equal(events.length, 1);
});

await t('菜单色标：dispose 后色点监听一并解绑', () => {
  const { mount, events, view } = makeView();
  view.open(rowA);
  const root = mount.children[0];
  const sageBtn = colorSwatches(root).find((b) => b.getAttribute('data-color-tag') === 'sage');
  view.dispose();
  sageBtn.fire('click');
  assert.equal(events.length, 0);
});

if (bad > 0) {
  console.error(`\nFAILED (${bad} tests failed)`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
