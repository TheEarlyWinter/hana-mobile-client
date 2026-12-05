/* tests/recent_sessions.test.mjs
 *
 * 验证 web/recent-sessions.js：
 * - home + code 按最近活跃时间混排前两条，不强凑各一条；
 * - syncComplement 仅异步补取缺失命名空间，不改当前抽屉列表或过滤状态；
 * - 去重、身份/reset 竞态防护正确。
 */

import assert from 'node:assert/strict';
import { createRecentSessions, mergeRecentSessions } from '../web/recent-sessions.js';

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

await t('mergeRecentSessions 按活跃时间混排前两条且不强凑各一条', () => {
  const nowMs = Date.parse('2026-11-15T01:00:00.000Z');
  const home = [
    { path: '/s/h1', title: '最新闲聊 A', updatedAt: '2026-11-15T00:59:40.000Z' },
    { path: '/s/h2', title: '较新闲聊 B', updatedAt: '2026-11-15T00:55:00.000Z' },
  ];
  const code = [
    { path: '/s/c1', title: '较旧工程 C', updatedAt: '2026-11-15T00:30:00.000Z' },
  ];

  const top2 = mergeRecentSessions(home, code, { limit: 2, nowMs });
  assert.equal(top2.length, 2);
  assert.deepEqual(top2.map((x) => [x.namespace, x.title]), [
    ['home', '最新闲聊 A'],
    ['home', '较新闲聊 B'],
  ]);
});

await t('mergeRecentSessions 能正确混排最新 Code 与 Chat 并按 path 去重', () => {
  const nowMs = Date.parse('2026-11-15T01:00:00.000Z');
  const home = [
    { path: '/s/h1', title: 'Chat 会话', updatedAt: '2026-11-15T00:50:00.000Z' },
    { path: '/s/shared', title: '共享路径旧条', updatedAt: '2026-11-15T00:40:00.000Z' },
  ];
  const code = [
    { path: '/s/c1', title: 'Code 会话', updatedAt: '2026-11-15T00:59:30.000Z' },
    { path: '/s/shared', title: '共享路径新条', updatedAt: '2026-11-15T00:45:00.000Z' },
  ];

  const top2 = mergeRecentSessions(home, code, { limit: 2, nowMs });
  assert.deepEqual(top2.map((x) => [x.namespace, x.title, x.timeLabel]), [
    ['code', 'Code 会话', '刚刚'],
    ['home', 'Chat 会话', '10 分钟前'],
  ]);

  const top4 = mergeRecentSessions(home, code, { limit: 4, nowMs });
  assert.equal(top4.length, 3, '同 path 会话只保留一条，不重复渲染');
});

await t('syncComplement 只补取缺失命名空间，且受 reset / 身份切换保护', async () => {
  const requests = [];
  let resolveSlow;
  let identity = { id: 'u1' };

  const api = (url) => {
    requests.push(url);
    if (requests.length === 1) {
      return Promise.resolve({
        sessions: [
          { path: '/s/c1', title: '刚切过去修的 Bug', namespace: 'code', updatedAt: '2026-11-15T00:59:50.000Z' },
        ],
      });
    }
    return new Promise((resolve) => { resolveSlow = resolve; });
  };

  let latest = [];
  const recent = createRecentSessions({
    api,
    getIdentity: () => identity,
    onChange: (items) => { latest = items; },
    now: () => Date.parse('2026-11-15T01:00:00.000Z'),
  });

  recent.setBucket('home', [
    { path: '/s/h1', title: '首页聊天', updatedAt: '2026-11-15T00:58:00.000Z' },
  ]);
  await recent.syncComplement('home');

  assert.deepEqual(requests, ['/api/sessions?namespace=code']);
  assert.deepEqual(latest.map((x) => x.title), ['刚切过去修的 Bug', '首页聊天']);

  const pending = recent.syncComplement('home');
  identity = { id: 'u2' };
  recent.reset();
  resolveSlow({
    sessions: [{ path: '/s/stale', title: '旧用户数据', namespace: 'code', updatedAt: '2026-11-15T00:59:59.000Z' }],
  });
  await pending;

  assert.equal(recent.getRecent().length, 0, '身份切换并 reset 后旧请求结果不得写回');
  recent.dispose();
});

await t('同一身份下，新列表先到、旧补拉后到：按命名空间版本拒绝覆盖新桶', async () => {
  let identity = { id: 'same-user' };
  const pendingResolvers = [];

  const api = () => new Promise((resolve) => {
    pendingResolvers.push(resolve);
  });

  let latest = [];
  const recent = createRecentSessions({
    api,
    getIdentity: () => identity,
    onChange: (items) => { latest = items; },
    now: () => Date.parse('2026-11-15T01:00:00.000Z'),
  });

  recent.setBucket('home', [
    { path: '/s/h1', title: '首页聊天', updatedAt: '2026-11-15T00:50:00.000Z' },
  ]);

  // 后台发起 code 补拉，但在途被挂起
  const staleComplement = recent.syncComplement('home');
  assert.equal(pendingResolvers.length, 1);

  // 同一身份下用户切到 Code 抽屉，新列表先一步落地
  recent.setBucket('code', [
    { path: '/s/c-fresh', title: '用户切Tab拿到的新Code', namespace: 'code', updatedAt: '2026-11-15T00:58:00.000Z' },
  ]);
  assert.deepEqual(
    recent.getRecent().map((x) => x.title),
    ['用户切Tab拿到的新Code', '首页聊天'],
  );

  // 随后迟到的旧补拉返回（哪怕时间看似更新），也不得覆盖同命名空间的新桶
  pendingResolvers[0]({
    sessions: [
      { path: '/s/c-stale', title: '迟到旧补拉Code', namespace: 'code', updatedAt: '2026-11-15T00:59:59.000Z' },
    ],
  });
  const res = await staleComplement;
  assert.equal(res, undefined);
  assert.deepEqual(
    recent.getRecent().map((x) => x.title),
    ['用户切Tab拿到的新Code', '首页聊天'],
  );
  assert.deepEqual(
    latest.map((x) => x.title),
    ['用户切Tab拿到的新Code', '首页聊天'],
  );

  // 之后同一身份回到 home 再重新发起新的补拉，新版本预期应仍可正常更新
  const freshComplement = recent.syncComplement('home');
  assert.equal(pendingResolvers.length, 2);
  pendingResolvers[1]({
    sessions: [
      { path: '/s/c-next', title: '后续新一轮补拉Code', namespace: 'code', updatedAt: '2026-11-15T00:59:00.000Z' },
    ],
  });
  await freshComplement;
  assert.deepEqual(
    recent.getRecent().map((x) => x.title),
    ['后续新一轮补拉Code', '首页聊天'],
  );

  recent.dispose();
});

await t('setBucket 返回可忽略的一次性回滚：版本未变时恢复旧桶并通知上屏，第二次调用无效', () => {
  let latest = [];
  let emits = 0;
  const recent = createRecentSessions({
    api: async () => ({ sessions: [] }),
    onChange: (items) => { latest = items; emits += 1; },
    now: () => Date.parse('2026-11-15T01:00:00.000Z'),
  });

  recent.setBucket('code', [
    { path: '/s/c1', title: 'Code 原标题', namespace: 'code', updatedAt: '2026-11-15T00:58:00.000Z' },
  ]);
  const optimistic = [
    { path: '/s/c1', title: 'Code 乐观改名', namespace: 'code', updatedAt: '2026-11-15T00:58:00.000Z' },
  ];
  const undo = recent.setBucket('code', optimistic);
  assert.equal(typeof undo, 'function', 'setBucket 必须返回可忽略的回滚函数');
  assert.deepEqual(recent.getRecent().map((x) => x.title), ['Code 乐观改名']);

  const emitsBefore = emits;
  undo();
  assert.deepEqual(recent.getRecent().map((x) => x.title), ['Code 原标题'], '回滚应恢复本次写入前的旧桶');
  assert.deepEqual(latest.map((x) => x.title), ['Code 原标题'], '回滚后首页应立刻看到旧桶');
  assert.ok(emits > emitsBefore, '回滚必须触发一次上屏通知');

  const emitsAfterUndo = emits;
  undo();
  assert.equal(emits, emitsAfterUndo, '同一个回滚函数只能生效一次');
  assert.deepEqual(recent.getRecent().map((x) => x.title), ['Code 原标题']);

  recent.dispose();
});

await t('回滚只作用于自己的命名空间：不影响另一命名空间的桶', () => {
  const recent = createRecentSessions({
    api: async () => ({ sessions: [] }),
    now: () => Date.parse('2026-11-15T01:00:00.000Z'),
  });

  recent.setBucket('home', [
    { path: '/s/h1', title: '首页聊天', updatedAt: '2026-11-15T00:50:00.000Z' },
  ]);
  const undo = recent.setBucket('code', [
    { path: '/s/c1', title: 'Code 乐观', namespace: 'code', updatedAt: '2026-11-15T00:59:00.000Z' },
  ]);
  undo();

  assert.deepEqual(
    recent.getRecent().map((x) => x.title),
    ['首页聊天'],
    '回滚 Code 桶后 Code 条消失，Home 桶不受影响',
  );
  recent.dispose();
});

await t('后续权威 setBucket 之后，旧回滚不再生效', () => {
  const recent = createRecentSessions({
    api: async () => ({ sessions: [] }),
    now: () => Date.parse('2026-11-15T01:00:00.000Z'),
  });

  recent.setBucket('code', [
    { path: '/s/c1', title: 'Code 原标题', namespace: 'code', updatedAt: '2026-11-15T00:20:00.000Z' },
  ]);
  const undo = recent.setBucket('code', [
    { path: '/s/c1', title: 'Code 乐观改名', namespace: 'code', updatedAt: '2026-11-15T00:20:00.000Z' },
  ]);

  // 更晚的权威列表（例如重新加载 / 切 tab 后的服务端结果）先落地
  recent.setBucket('code', [
    { path: '/s/c1', title: '服务端权威标题', namespace: 'code', updatedAt: '2026-11-15T00:30:00.000Z' },
  ]);

  undo();
  assert.deepEqual(
    recent.getRecent().map((x) => x.title),
    ['服务端权威标题'],
    '版本已推进，旧回滚不得覆盖更晚的权威写入',
  );
  recent.dispose();
});

await t('reset 之后旧回滚不生效', () => {
  let latest = [];
  const recent = createRecentSessions({
    api: async () => ({ sessions: [] }),
    onChange: (items) => { latest = items; },
    now: () => Date.parse('2026-11-15T01:00:00.000Z'),
  });

  recent.setBucket('home', [
    { path: '/s/h1', title: '旧身份聊天', updatedAt: '2026-11-15T00:50:00.000Z' },
  ]);
  const undo = recent.setBucket('home', [
    { path: '/s/h1', title: '旧身份乐观改名', updatedAt: '2026-11-15T00:50:00.000Z' },
  ]);

  recent.reset();
  undo();

  assert.deepEqual(recent.getRecent(), [], 'reset 之后旧回滚不得把旧身份数据写回');
  assert.deepEqual(latest, []);
  recent.dispose();
});

await t('dispose 之后旧回滚不生效且不再上屏', () => {
  let emits = 0;
  const recent = createRecentSessions({
    api: async () => ({ sessions: [] }),
    onChange: () => { emits += 1; },
    now: () => Date.parse('2026-11-15T01:00:00.000Z'),
  });

  recent.setBucket('home', [
    { path: '/s/h1', title: '销毁前聊天', updatedAt: '2026-11-15T00:50:00.000Z' },
  ]);
  const undo = recent.setBucket('home', [
    { path: '/s/h1', title: '销毁前乐观改名', updatedAt: '2026-11-15T00:50:00.000Z' },
  ]);

  recent.dispose();
  const emitsBefore = emits;
  undo();

  assert.equal(emits, emitsBefore, 'dispose 之后回滚不得再通知上屏');
  assert.deepEqual(recent.getRecent(), []);
});

await t('复审补测：乐观写入的回滚闭包不得覆盖随后成功的后台补拉结果', async () => {
  let emits = 0;
  const recent = createRecentSessions({
    api: async () => ({
      sessions: [
        { path: '/s/c-new', title: '补拉得到的新Code', namespace: 'code', updatedAt: '2026-11-15T00:59:00.000Z' },
      ],
    }),
    onChange: () => { emits += 1; },
    now: () => Date.parse('2026-11-15T01:00:00.000Z'),
  });

  recent.setBucket('code', [
    { path: '/s/c1', title: 'Code 原标题', namespace: 'code', updatedAt: '2026-11-15T00:30:00.000Z' },
  ]);
  const undo = recent.setBucket('code', [
    { path: '/s/c1', title: 'Code 乐观标题', namespace: 'code', updatedAt: '2026-11-15T00:30:00.000Z' },
  ]);
  assert.equal(typeof undo, 'function');
  assert.deepEqual(recent.getRecent().map((x) => x.title), ['Code 乐观标题']);

  // 后台补拉成功，同一个 code 桶被更晚的权威列表覆盖
  const complemented = await recent.syncComplement('home');
  assert.ok(Array.isArray(complemented), '补拉必须真的成功写入（不是被版本保护挡掉）');
  assert.deepEqual(recent.getRecent().map((x) => x.title), ['补拉得到的新Code']);

  const emitsBefore = emits;
  undo();
  assert.equal(emits, emitsBefore, '旧回滚不应因版本已推进而上屏');
  assert.deepEqual(
    recent.getRecent().map((x) => x.title),
    ['补拉得到的新Code'],
    '成功补拉之后，早先的乐观回滚闭包不得把桶覆盖回乐观前快照',
  );

  recent.dispose();
});

process.exit(bad ? 1 : 0);
