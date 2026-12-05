/* tests/active_session_action_mutation.test.mjs
 *
 * 当前活跃会话在外部被改名或归档时的联动契约测试
 * 覆盖主控要求的场景：
 * 1. 处于聊天页且归档当前活跃会话：触发 backToList()，状态复位并退出聊天页
 * 2. 归档非当前活跃会话：不触发退出聊天页
 * 3. 处于聊天页且重命名当前活跃会话：chatTitle 即时更新为新标题，S.session.title 一同更新
 * 4. 重命名失败回滚时：chatTitle 和 S.session.title 回滚为原标题
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const h = createHarness();
h.getEl('homeScroll').appendChild(h.getEl('sessionList'));

const initialSessions = [
  {
    path: 'C:/sessions/active.jsonl',
    sessionId: 'sess-active',
    title: '活跃会话',
    agentId: 'agent-1',
    cwd: 'C:/work',
    namespace: 'home',
  },
  {
    path: 'C:/sessions/other.jsonl',
    sessionId: 'sess-other',
    title: '其他会话',
    agentId: 'agent-1',
    cwd: 'C:/work',
    namespace: 'home',
  },
];

h.setFetch(async (url, init = {}) => {
  const path = String(url).split('?')[0];
  if (path === '/api/web-auth/session') {
    return h.jsonRes({ authenticated: true, principal: { id: 'user-1' } });
  }
  if (path === '/api/mobile/bootstrap') {
    return h.jsonRes({
      agents: [{ id: 'agent-1', name: '助手1' }],
      currentAgent: { id: 'agent-1', name: '助手1' },
      sessions: initialSessions,
      homeFolder: 'C:/work',
      auth: { token: 't-1' },
    });
  }
  if (path.startsWith('/api/sessions/list') || path === '/api/sessions') {
    return h.jsonRes({ ok: true, sessions: initialSessions });
  }
  return h.jsonRes({});
});

const hana = await h.loadApp();
const S = hana.S;
await h.waitFor(() => S.currentAgent, 'boot 完成');

const homeRecentTitles = () => h
  .findAll(h.getEl('homeRecentSlot'), '.home-recent-title')
  .map((node) => node.textContent);

// 打开活跃会话进入聊天页
await h.window.__hana.openSession(initialSessions[0]);
assert.equal(h.getEl('view-chat').hidden, false, '应处于聊天页');
assert.equal(h.getEl('chatTitle').textContent, '活跃会话', '聊天头部应显示活跃会话标题');

await t('重命名当前活跃会话：chatTitle 与 S.session.title 即时更新', async () => {
  // 配置 api 响应
  h.setFetch(async (url, init = {}) => {
    if (url.includes('/api/sessions/rename')) {
      return h.jsonRes({ ok: true });
    }
    return h.jsonRes({});
  });

  const actions = h.window.__hana.sessionActions;
  assert.ok(actions, 'sessionActions 必须存在');

  const res = await actions.rename(initialSessions[0], '新活跃标题');

  assert.equal(res?.ok, true, '重命名请求成功');
  assert.equal(h.getEl('chatTitle').textContent, '新活跃标题', '顶部标题必须实时更新');
  assert.equal(S.session?.title, '新活跃标题', 'S.session.title 必须同步更新');
  assert.ok(homeRecentTitles().includes('新活跃标题'), '首页最近对话卡片应同步为新标题');
  assert.equal(homeRecentTitles().includes('活跃会话'), false, '首页最近对话卡片不应残留旧标题');
});

await t('重命名失败回滚：chatTitle 与 S.session.title 回滚为原标题', async () => {
  // 配置 api 响应失败
  h.setFetch(async (url, init = {}) => {
    if (url.includes('/api/sessions/rename')) {
      return h.jsonRes({ error: 'Server Error' }, { ok: false, status: 500, statusText: 'Server Error' });
    }
    return h.jsonRes({});
  });

  const actions = h.window.__hana.sessionActions;
  const res = await actions.rename(S.session, '将失败的新标题');

  assert.equal(res?.ok, false, '重命名应失败回滚');
  assert.equal(h.getEl('chatTitle').textContent, '新活跃标题', '顶部标题必须回滚到上一版有效标题');
  assert.ok(homeRecentTitles().includes('新活跃标题'), '首页最近对话卡片必须回滚回旧标题');
  assert.equal(homeRecentTitles().includes('将失败的新标题'), false, '首页卡片不得残留失败的新标题');
  assert.equal(S.session?.title, '新活跃标题', 'S.session.title 必须同步回滚');
});

await t('归档非当前会话：不影响当前聊天页', async () => {
  h.setFetch(async (url, init = {}) => {
    if (url.includes('/api/sessions/archive')) {
      return h.jsonRes({ ok: true });
    }
    return h.jsonRes({});
  });

  const actions = h.window.__hana.sessionActions;
  await actions.archive(initialSessions[1]);

  assert.equal(h.getEl('view-chat').hidden, false, '聊天页仍应保持打开');
  assert.ok(S.session, '当前活跃会话状态不应被清空');
});

await t('归档当前活跃会话：退出聊天页，退回列表并清空 S.session', async () => {
  h.setFetch(async (url, init = {}) => {
    if (url.includes('/api/sessions/archive')) {
      return h.jsonRes({ ok: true });
    }
    return h.jsonRes({});
  });

  const actions = h.window.__hana.sessionActions;
  await actions.archive(S.session);

  assert.equal(h.getEl('view-chat').hidden, true, '聊天页必须被关闭');
  assert.equal(h.getEl('view-list').hidden, false, '必须退回到列表页');
  assert.equal(S.session, null, 'S.session 必须清空');
});

/* ------------------------------------------------------------------ */
/* W6 返修：归档必须等请求成功，且只退发起时仍为当前的会话               */
/* ------------------------------------------------------------------ */

function setArchiveAwareFetch({ archive, rename, list = initialSessions } = {}) {
  h.setFetch(async (url, init = {}) => {
    const path = String(url).split('?')[0];
    if (path === '/api/sessions/archive' && archive) return archive(url, init);
    if (path === '/api/sessions/rename' && rename) return rename(url, init);
    if (path === '/api/sessions/list' || path === '/api/sessions') {
      return h.jsonRes({ ok: true, sessions: list });
    }
    if (path === '/api/sessions/messages') {
      return h.jsonRes({ entries: [], hasMore: false });
    }
    return h.jsonRes({});
  });
}

await t('W6 归档当前会话请求挂起时：只能乐观移出列表，不得提前退出聊天', async () => {
  await h.window.__hana.openSession(initialSessions[0]);
  assert.equal(h.getEl('view-chat').hidden, false, '会话已打开');

  const gate = deferred();
  const started = deferred();
  setArchiveAwareFetch({ archive: () => { started.resolve(); return gate.promise; } });

  const pending = h.window.__hana.sessionActions.archive(initialSessions[0]);
  await started.promise;

  assert.equal(h.getEl('view-chat').hidden, false, '请求未成功前聊天页必须保持打开');
  assert.ok(S.session, '请求未成功前 S.session 不得清空');

  gate.resolve(h.jsonRes({ ok: true }));
  const result = await pending;

  assert.equal(result.ok, true);
  assert.equal(h.getEl('view-chat').hidden, true, '请求成功且活动会话仍是当前时才退出聊天');
  assert.equal(S.session, null);
});

await t('W6 归档当前会话请求失败：回滚列表且不得退出聊天', async () => {
  await h.window.__hana.openSession(initialSessions[0]);
  assert.equal(h.getEl('view-chat').hidden, false, '会话已打开');

  const gate = deferred();
  const started = deferred();
  setArchiveAwareFetch({ archive: () => { started.resolve(); return gate.promise; } });

  const pending = h.window.__hana.sessionActions.archive(initialSessions[0]);
  await started.promise;
  assert.equal(h.getEl('view-chat').hidden, false, '失败前不得退出');
  assert.equal(homeRecentTitles().includes('活跃会话'), false, '归档乐观更新时首页卡片应立即移除目标');

  gate.reject(new Error('归档失败'));
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true, '失败必须回滚乐观删除');
  assert.equal(h.getEl('view-chat').hidden, false, '归档失败不得退出聊天');
  assert.ok(S.session, '归档失败不得清空当前会话');
  assert.equal(S.session.path, initialSessions[0].path);
  assert.ok(
    S.sessions.some((row) => row.path === initialSessions[0].path),
    '失败回滚后当前会话必须回到列表',
  );
  assert.ok(homeRecentTitles().includes('活跃会话'), '归档失败回滚后首页卡片应恢复目标');
});

await t('W6 当前会话不在筛选列表中：归档其他行不得误退聊天', async () => {
  await h.window.__hana.openSession(initialSessions[0]);
  assert.equal(h.getEl('view-chat').hidden, false, '会话已打开');

  // 模拟当前 namespace 的筛选结果不含当前活跃会话。
  S.sessions = [initialSessions[1]];
  setArchiveAwareFetch({ archive: () => h.jsonRes({ ok: true }), list: [initialSessions[1]] });

  const result = await h.window.__hana.sessionActions.archive(initialSessions[1]);

  assert.equal(result.ok, true);
  assert.equal(h.getEl('view-chat').hidden, false, '归档其他行不得退出当前聊天');
  assert.ok(S.session, '归档其他行不得清空当前会话');
  assert.equal(S.session.path, initialSessions[0].path);
});

await t('W6 改名挂起期间切到筛选外会话：失败回滚不得改新标题或退出', async () => {
  await h.window.__hana.openSession(initialSessions[0]);
  assert.equal(h.getEl('view-chat').hidden, false, '会话已打开');
  S.sessions = [initialSessions[0]];

  const gate = deferred();
  const started = deferred();
  setArchiveAwareFetch({ rename: () => { started.resolve(); return gate.promise; } });

  const pending = h.window.__hana.sessionActions.rename(initialSessions[0], '旧会话待回滚标题');
  await started.promise;

  // 切到一条不在当前筛选列表里的会话；旧回滚逻辑会因列表缺当前而 backToList。
  await h.window.__hana.openSession(initialSessions[1]);
  assert.equal(S.session.path, initialSessions[1].path);
  const newTitle = S.session.title;

  gate.reject(new Error('旧标题写失败'));
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(h.getEl('view-chat').hidden, false, '旧改名的回滚不得退出新会话');
  assert.equal(S.session.path, initialSessions[1].path);
  assert.equal(S.session.title, newTitle, '旧改名的回滚不得改新会话标题');
  assert.equal(h.getEl('chatTitle').textContent, newTitle);
});

await t('W6 旧 principal 的迟到回调：不写新列表、不 flash', async () => {
  await h.window.__hana.openSession(initialSessions[0]);
  assert.equal(h.getEl('view-chat').hidden, false, '会话已打开');

  const gate = deferred();
  const started = deferred();
  setArchiveAwareFetch({ rename: () => { started.resolve(); return gate.promise; } });

  const pending = h.window.__hana.sessionActions.rename(initialSessions[0], '旧身份标题');
  await started.promise;

  // 身份切换：旧请求此后晚到，既不能回滚新列表，也不能弹旧错误。
  h.window.__hana.resetAfterLogout();
  S.principal = { id: 'user-2' };
  S.sessions = [{ path: 'C:/sessions/new.jsonl', sessionId: 'sess-new', title: '新身份会话' }];
  for (const node of h.allNodes.filter((n) => n && n.id === 'flashBar')) node.remove();
  h.elements.delete('flashBar');

  gate.reject(new Error('旧身份改名失败'));
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.stale, true, '旧 principal 的结果必须标记为 stale');
  assert.equal(S.sessions.length, 1, '旧回调不得回滚新身份的列表');
  assert.equal(S.sessions[0].path, 'C:/sessions/new.jsonl');
  assert.equal(S.sessions[0].title, '新身份会话');
  const flashEl = h.elements.get('flashBar');
  assert.ok(!flashEl || !flashEl.textContent, '旧 principal 的失败不得 flash 到新身份界面');
});

await t('装配级回归：Chat 与 Code 改名/归档（乐观更新、失败回滚、成功）同步首页最近对话且互不覆盖', async () => {
  const homeRows = [
    {
      path: 'C:/sessions/u2-h1.jsonl',
      sessionId: 'sess-u2-h1',
      title: 'Home 会话 1',
      namespace: 'home',
      updatedAt: '2026-11-15T01:00:00.000Z',
    },
    {
      path: 'C:/sessions/u2-h2.jsonl',
      sessionId: 'sess-u2-h2',
      title: 'Home 会话 2',
      namespace: 'home',
      updatedAt: '2026-11-15T00:30:00.000Z',
    },
  ];
  const codeRows = [
    {
      path: 'C:/sessions/u2-c1.jsonl',
      sessionId: 'sess-u2-c1',
      title: 'Code 任务 1',
      namespace: 'code',
      updatedAt: '2026-11-15T01:20:00.000Z',
    },
    {
      path: 'C:/sessions/u2-c2.jsonl',
      sessionId: 'sess-u2-c2',
      title: 'Code 任务 2',
      namespace: 'code',
      updatedAt: '2026-11-15T00:40:00.000Z',
    },
  ];

  let renameGate = null;
  let archiveGate = null;
  h.setFetch(async (url) => {
    const u = new URL(String(url), 'http://localhost');
    if (u.pathname === '/api/sessions') {
      const ns = u.searchParams.get('namespace');
      return h.jsonRes({ ok: true, sessions: ns === 'code' ? codeRows : homeRows });
    }
    if (u.pathname === '/api/sessions/rename') {
      return renameGate ? renameGate.promise : h.jsonRes({ ok: true });
    }
    if (u.pathname === '/api/sessions/archive') {
      return archiveGate ? archiveGate.promise : h.jsonRes({ ok: true });
    }
    return h.jsonRes({});
  });

  // 通过真实按钮装入两个命名空间列表，不直接调 syncSessions()
  h.getEl('btnOpenDrawer').click();
  h.getEl('btnNamespaceHome').click();
  await h.waitFor(() => homeRecentTitles().includes('Home 会话 1'), '切回 Chat 加载 home 桶');
  h.getEl('btnNamespaceCode').click();
  await h.waitFor(() => homeRecentTitles().includes('Code 任务 1'), '切到 Code 加载 code 桶并混排上屏');
  assert.deepEqual(homeRecentTitles(), ['Code 任务 1', 'Home 会话 1', 'Code 任务 2', 'Home 会话 2']);

  // 1) 在 Code tab 执行改名（乐观更新 -> 失败回滚），不得覆写 home 桶
  renameGate = deferred();
  const codeRenameFail = h.window.__hana.sessionActions.rename(codeRows[0], 'Code 改名失败试探');
  await h.waitFor(() => homeRecentTitles()[0] === 'Code 改名失败试探', 'Code 改名乐观更新应立刻同步首页');
  assert.deepEqual(homeRecentTitles(), ['Code 改名失败试探', 'Home 会话 1', 'Code 任务 2', 'Home 会话 2']);

  renameGate.resolve(h.jsonRes({ error: 'boom' }, { ok: false, status: 500, statusText: 'boom' }));
  renameGate = null;
  await codeRenameFail;
  assert.deepEqual(homeRecentTitles(), ['Code 任务 1', 'Home 会话 1', 'Code 任务 2', 'Home 会话 2'], 'Code 改名失败应回滚首页标题');

  // 2) 在 Code tab 执行归档（乐观移除 -> 失败回滚 -> 成功），次新条由 Home / Code 正确补位
  archiveGate = deferred();
  const codeArchiveFail = h.window.__hana.sessionActions.archive(codeRows[0]);
  await h.waitFor(() => !homeRecentTitles().includes('Code 任务 1'), 'Code 归档乐观移除应同步首页');
  assert.deepEqual(homeRecentTitles(), ['Home 会话 1', 'Code 任务 2', 'Home 会话 2']);

  archiveGate.resolve(h.jsonRes({ error: 'boom' }, { ok: false, status: 500, statusText: 'boom' }));
  archiveGate = null;
  await codeArchiveFail;
  assert.deepEqual(homeRecentTitles(), ['Code 任务 1', 'Home 会话 1', 'Code 任务 2', 'Home 会话 2'], 'Code 归档失败应回滚首页卡片');

  const codeArchiveOk = await h.window.__hana.sessionActions.archive(codeRows[0]);
  assert.equal(codeArchiveOk.ok, true);
  assert.deepEqual(homeRecentTitles(), ['Home 会话 1', 'Code 任务 2', 'Home 会话 2'], 'Code 归档成功后首页移除该项并由次新会话补位');

  // 3) 切回 Chat 对 Home 会话改名成功，首页更新且保持 Code 桶结果仍在
  h.getEl('btnNamespaceHome').click();
  await h.waitFor(() => S.sessions.some((r) => r.path === homeRows[0].path), '切回 Chat');
  const homeRenameOk = await h.window.__hana.sessionActions.rename(homeRows[0], 'Home 改名成功');
  assert.equal(homeRenameOk.ok, true);
  assert.deepEqual(homeRecentTitles(), ['Home 改名成功', 'Code 任务 2', 'Home 会话 2'], 'Chat 改名成功后首页即时更新且保留 Code 桶');
  h.getEl('btnCloseDrawer').click();
});

await t('装配级回归：同一身份下慢后台补拉先发、切到 Code 新列表先到、旧补拉后到不覆盖首页卡片', async () => {
  const homeRows = [
    {
      path: 'C:/sessions/race-h1.jsonl',
      sessionId: 'sess-race-h1',
      title: 'Race Chat 1',
      namespace: 'home',
      updatedAt: '2026-11-15T01:00:00.000Z',
    },
  ];
  const freshCodeRows = [
    {
      path: 'C:/sessions/race-c-fresh.jsonl',
      sessionId: 'sess-race-c-fresh',
      title: '新切来的 Code 列表',
      namespace: 'code',
      updatedAt: '2026-11-15T01:30:00.000Z',
    },
  ];
  const staleCodeRows = [
    {
      path: 'C:/sessions/race-c-stale.jsonl',
      sessionId: 'sess-race-c-stale',
      title: '迟到的旧后台补拉 Code',
      namespace: 'code',
      updatedAt: '2026-11-15T01:55:00.000Z',
    },
  ];

  let codeRequests = 0;
  const staleComplementGate = deferred();
  const complementStarted = deferred();

  h.setFetch(async (url) => {
    const u = new URL(String(url), 'http://localhost');
    if (u.pathname === '/api/sessions') {
      const ns = u.searchParams.get('namespace');
      if (ns === 'home') return h.jsonRes({ ok: true, sessions: homeRows });
      if (ns === 'code') {
        codeRequests += 1;
        if (codeRequests === 1) {
          complementStarted.resolve();
          return staleComplementGate.promise;
        }
        return h.jsonRes({ ok: true, sessions: freshCodeRows });
      }
    }
    return h.jsonRes({});
  });

  // 先确保抽屉当前停留在 Chat（home）
  h.getEl('btnNamespaceHome').click();
  await h.waitFor(() => homeRecentTitles()[0] === 'Race Chat 1', 'Chat 列表就绪');

  // 点抽屉刷新触发后台 code 补拉（第一个 code 请求被挂起）
  h.getEl('btnRefresh').click();
  await complementStarted.promise;

  // 慢补拉尚未返回时，用户切到 Code 并更快取得新列表
  h.getEl('btnNamespaceCode').click();
  await h.waitFor(() => homeRecentTitles().includes('新切来的 Code 列表'), '切到 Code 的新列表先一步落盘首页');

  // 现在才放行之前挂起的迟到后台补拉（同身份、表面时间更新）
  staleComplementGate.resolve(h.jsonRes({ ok: true, sessions: staleCodeRows }));
  await sleep(30);

  assert.deepEqual(
    homeRecentTitles(),
    ['新切来的 Code 列表', 'Race Chat 1'],
    '迟到的后台补拉不得覆盖同一身份切 tab 拿到的新 Code 列表',
  );
});

await t('装配级回归：改名挂起时切命名空间，失败后恢复原命名空间首页桶且不覆写当前抽屉', async () => {
  const homeRows = [
    {
      path: 'C:/sessions/t1-h1.jsonl',
      sessionId: 'sess-t1-h1',
      title: 'Home 会话 1',
      namespace: 'home',
      updatedAt: '2026-11-15T01:00:00.000Z',
    },
    {
      path: 'C:/sessions/t1-h2.jsonl',
      sessionId: 'sess-t1-h2',
      title: 'Home 会话 2',
      namespace: 'home',
      updatedAt: '2026-11-15T00:30:00.000Z',
    },
  ];
  const codeRows = [
    {
      path: 'C:/sessions/t1-c1.jsonl',
      sessionId: 'sess-t1-c1',
      title: 'Code 任务 1',
      namespace: 'code',
      updatedAt: '2026-11-15T01:20:00.000Z',
    },
    {
      path: 'C:/sessions/t1-c2.jsonl',
      sessionId: 'sess-t1-c2',
      title: 'Code 任务 2',
      namespace: 'code',
      updatedAt: '2026-11-15T00:40:00.000Z',
    },
  ];

  let renameGate = null;
  let archiveGate = null;
  h.setFetch(async (url) => {
    const u = new URL(String(url), 'http://localhost');
    if (u.pathname === '/api/sessions') {
      const ns = u.searchParams.get('namespace');
      return h.jsonRes({ ok: true, sessions: ns === 'code' ? codeRows : homeRows });
    }
    if (u.pathname === '/api/sessions/rename') {
      return renameGate ? renameGate.promise : h.jsonRes({ ok: true });
    }
    if (u.pathname === '/api/sessions/archive') {
      return archiveGate ? archiveGate.promise : h.jsonRes({ ok: true });
    }
    return h.jsonRes({});
  });

  // 用真实按钮装入两个命名空间
  h.getEl('btnOpenDrawer').click();
  h.getEl('btnNamespaceHome').click();
  await h.waitFor(() => homeRecentTitles().includes('Home 会话 1'), '切回 Chat 加载 home 桶');
  h.getEl('btnNamespaceCode').click();
  await h.waitFor(() => homeRecentTitles().includes('Code 任务 1'), '切到 Code 加载 code 桶');
  assert.deepEqual(homeRecentTitles(), ['Code 任务 1', 'Home 会话 1', 'Code 任务 2', 'Home 会话 2']);

  // 1) 改名挂起后切到 Chat，再让请求失败：首页 Code 桶必须恢复原标题，抽屉不得被旧 Code 列表覆盖
  renameGate = deferred();
  const pendingRename = h.window.__hana.sessionActions.rename(codeRows[0], '切走后才失败的标题');
  await h.waitFor(() => homeRecentTitles()[0] === '切走后才失败的标题', '乐观改名即时同步首页');

  h.getEl('btnNamespaceHome').click();
  await h.waitFor(() => S.sessions.some((row) => row.path === homeRows[0].path), '抽屉已切回 Chat');

  renameGate.resolve(h.jsonRes({ error: 'boom' }, { ok: false, status: 500, statusText: 'boom' }));
  renameGate = null;
  const renameResult = await pendingRename;

  assert.equal(renameResult.ok, false, '改名请求失败');
  assert.equal(renameResult.rolledBack, false, '抽屉已切走，不得回滚当前 Chat 列表');
  assert.deepEqual(
    homeRecentTitles(),
    ['Code 任务 1', 'Home 会话 1', 'Code 任务 2', 'Home 会话 2'],
    '失败后应恢复原命名空间（Code）首页桶，不得残留失败标题',
  );
  assert.ok(
    S.sessions.every((row) => String(row.path).startsWith('C:/sessions/t1-h')),
    '抽屉必须仍是当前 Chat 列表，不能把旧 Code 列表写回',
  );

  // 2) 归档挂起后切走，再让请求失败：同一条目必须回到首页 Code 桶
  h.getEl('btnNamespaceCode').click();
  await h.waitFor(() => S.sessions.some((row) => row.path === codeRows[0].path), '抽屉切回 Code');
  await h.waitFor(() => homeRecentTitles()[0] === 'Code 任务 1', 'Code 桶恢复就绪');

  archiveGate = deferred();
  const pendingArchive = h.window.__hana.sessionActions.archive(codeRows[0]);
  await h.waitFor(() => !homeRecentTitles().includes('Code 任务 1'), '乐观归档即时同步首页');
  assert.deepEqual(homeRecentTitles(), ['Home 会话 1', 'Code 任务 2', 'Home 会话 2']);

  h.getEl('btnNamespaceHome').click();
  await h.waitFor(() => S.sessions.some((row) => row.path === homeRows[0].path), '抽屉已再次切回 Chat');

  archiveGate.resolve(h.jsonRes({ error: 'boom' }, { ok: false, status: 500, statusText: 'boom' }));
  archiveGate = null;
  const archiveResult = await pendingArchive;

  assert.equal(archiveResult.ok, false, '归档请求失败');
  assert.equal(archiveResult.rolledBack, false, '抽屉已切走，不得回滚当前 Chat 列表');
  assert.deepEqual(
    homeRecentTitles(),
    ['Code 任务 1', 'Home 会话 1', 'Code 任务 2', 'Home 会话 2'],
    '归档失败后首页 Code 桶应恢复被乐观移除的条目',
  );
  assert.ok(
    S.sessions.every((row) => String(row.path).startsWith('C:/sessions/t1-h')),
    '抽屉必须仍是当前 Chat 列表',
  );

  // 3) 同一 Tab 下的普通回滚不得退化
  h.getEl('btnNamespaceCode').click();
  await h.waitFor(() => S.sessions.some((row) => row.path === codeRows[0].path), '抽屉回到 Code');
  renameGate = deferred();
  const sameTabRename = h.window.__hana.sessionActions.rename(codeRows[0], '同Tab失败标题');
  await h.waitFor(() => homeRecentTitles().includes('同Tab失败标题'), '同 Tab 乐观更新上屏');
  renameGate.resolve(h.jsonRes({ error: 'boom' }, { ok: false, status: 500, statusText: 'boom' }));
  renameGate = null;
  const sameTabResult = await sameTabRename;
  assert.equal(sameTabResult.ok, false);
  assert.equal(sameTabResult.rolledBack, true, '同一 Tab 下仍应回滚抽屉列表');
  assert.deepEqual(homeRecentTitles(), ['Code 任务 1', 'Home 会话 1', 'Code 任务 2', 'Home 会话 2'], '同 Tab 失败回滚首页不退化');
  assert.ok(S.sessions.some((row) => row.path === codeRows[0].path), '抽屉列表仍含被回滚的行');
  h.getEl('btnCloseDrawer').click();
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
