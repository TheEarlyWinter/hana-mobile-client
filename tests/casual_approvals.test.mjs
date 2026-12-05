/**
 * `casual-approvals` 的契约测试：事件入队、归属判定、水合、提交与收尾。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createCasualApprovalStore } from '../web/casual-approvals.js';

function decision(over = {}) {
  return {
    id: 'd1',
    kind: 'card_capability',
    status: 'pending',
    title: '卡片「测试卡」请求能力授权',
    summary: '自动审查无法给出决定',
    agentId: 'agent-1',
    origin: { agentId: 'agent-1', sessionId: 'sess_1' },
    options: [
      { id: 'allow', label: '允许', isPrimary: true },
      { id: 'deny', label: '拒绝' },
    ],
    ...over,
  };
}

function makeStore(over = {}) {
  const calls = [];
  const states = [];
  const settled = [];
  const notices = [];
  const store = createCasualApprovalStore({
    request: async (path, init) => {
      calls.push({ path, init });
      if (typeof over.request === 'function') return over.request(path, init);
      return { decisions: [] };
    },
    onState: (state) => states.push(state),
    onSettled: (id, optionId) => settled.push([id, optionId]),
    onNotice: (text, tone) => notices.push([text, tone]),
  });
  return { store, calls, states, settled, notices };
}

test('upserted：同 agent 的待决进队列，并带上 host 给的选项', () => {
  const { store } = makeStore();
  store.setScope({ agentId: 'agent-1' });

  const changed = store.handleEvent({ type: 'pending_decision_upserted', decision: decision() });

  assert.equal(changed, true);
  const state = store.snapshot();
  assert.equal(state.count, 1);
  assert.equal(state.items[0].kind, 'card_capability');
  assert.deepEqual(
    state.items[0].options.map((o) => o.id),
    ['allow', 'deny'],
  );
});

test('别的 agent 的待决不进来；闲聊条目点名的可以进来', () => {
  const { store } = makeStore();
  store.setScope({ agentId: 'agent-1' });

  assert.equal(store.handleEvent({ type: 'pending_decision_upserted', decision: decision({ id: 'd2', agentId: 'agent-2' }) }), false);
  assert.equal(store.snapshot().count, 0);

  store.setScope({ agentId: 'agent-1', knownApprovalIds: ['d2'] });
  assert.equal(store.handleEvent({ type: 'pending_decision_upserted', decision: decision({ id: 'd2', agentId: 'agent-2' }) }), true);
  assert.equal(store.snapshot().count, 1);
});

test('settled：出队并通知收尾（桌面已批时手机自动消隐）', () => {
  const { store, settled } = makeStore();
  store.setScope({ agentId: 'agent-1' });
  store.handleEvent({ type: 'pending_decision_upserted', decision: decision() });

  const changed = store.handleEvent({ type: 'pending_decision_settled', decisionId: 'd1' });

  assert.equal(changed, true);
  assert.equal(store.snapshot().count, 0);
  assert.deepEqual(settled[0], ['d1', undefined]);
});

test('answer：提交到正确的 kind/id，并带 surface=mobile', async () => {
  const { store, calls, settled } = makeStore({ request: async () => ({ ok: true }) });
  store.setScope({ agentId: 'agent-1' });
  store.handleEvent({ type: 'pending_decision_upserted', decision: decision() });

  const result = await store.answer('d1', 'allow');

  assert.deepEqual(result, { ok: true });
  const post = calls.find((call) => call.path.includes('/answer'));
  assert.equal(post.path, '/api/pending-decisions/card_capability/d1/answer');
  assert.equal(post.init.method, 'POST');
  assert.deepEqual(post.init.body, { optionId: 'allow', surface: 'mobile' });
  assert.equal(store.snapshot().count, 0);
  assert.deepEqual(settled[0], ['d1', 'allow']);
});

test('answer：在途期间再点不会发第二次请求', async () => {
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const { store, calls } = makeStore({
    request: async () => {
      await gate;
      return { ok: true };
    },
  });
  store.setScope({ agentId: 'agent-1' });
  store.handleEvent({ type: 'pending_decision_upserted', decision: decision() });

  const first = store.answer('d1', 'allow');
  const second = await store.answer('d1', 'deny');
  release();
  await first;

  assert.equal(second.ok, false);
  assert.equal(second.reason, 'in-flight');
  assert.equal(calls.filter((call) => call.path.includes('/answer')).length, 1);
});

test('answer：404 当作「已在别处处理」，静默收尾不报错', async () => {
  const err = Object.assign(new Error('gone'), { status: 404 });
  const { store, notices } = makeStore({ request: async () => { throw err; } });
  store.setScope({ agentId: 'agent-1' });
  store.handleEvent({ type: 'pending_decision_upserted', decision: decision() });

  const result = await store.answer('d1', 'allow');

  assert.equal(result.ok, true);
  assert.equal(result.reason, 'settled-elsewhere');
  assert.equal(store.snapshot().count, 0);
  assert.deepEqual(notices[0], ['这条请求已在别处处理', 'info']);
});

test('sync：水合服务端的待决，并清掉服务端已经没有的', async () => {
  const list = { decisions: [decision({ id: 'd9', agentId: 'agent-1' })] };
  const { store } = makeStore({ request: async () => list });
  store.setScope({ agentId: 'agent-1' });
  store.handleEvent({ type: 'pending_decision_upserted', decision: decision({ id: 'd8', agentId: 'agent-1' }) });
  assert.equal(store.snapshot().count, 1);

  await store.sync({ agentId: 'agent-1' });

  const state = store.snapshot();
  assert.equal(state.count, 1);
  assert.equal(state.items[0].id, 'd9');
});

test('options 缺失时兜底「允许/拒绝」，不编造能力', () => {
  const { store } = makeStore();
  store.setScope({ agentId: 'agent-1' });
  store.handleEvent({ type: 'pending_decision_upserted', decision: decision({ options: undefined }) });

  const options = store.snapshot().items[0].options;
  assert.deepEqual(options.map((o) => o.id), ['allow', 'deny']);
  assert.equal(options[0].primary, true);
});

test('重复推送同一条不重复触发渲染', () => {
  const { store, states } = makeStore();
  store.setScope({ agentId: 'agent-1' });

  assert.equal(store.handleEvent({ type: 'pending_decision_upserted', decision: decision() }), true);
  assert.equal(store.handleEvent({ type: 'pending_decision_upserted', decision: decision() }), false);

  const emissions = states.filter((state) => state.count === 1).length;
  assert.equal(emissions, 1);
});

test('已答过的 id 再推回来也不再弹', async () => {
  const { store } = makeStore({ request: async () => ({ ok: true }) });
  store.setScope({ agentId: 'agent-1' });
  store.handleEvent({ type: 'pending_decision_upserted', decision: decision() });
  await store.answer('d1', 'allow');

  assert.equal(store.handleEvent({ type: 'pending_decision_upserted', decision: decision() }), false);
  assert.equal(store.snapshot().count, 0);
});

/* ------------------------------------------------------------------ */
/* hana-server 1.6.22-beta 的实际下发结构                                */
/* ------------------------------------------------------------------ */

test('真实下发结构：标题/说明从 header/content/requester 里读，主按钮认 role', () => {
  const { store } = makeStore();
  store.setScope({ agentId: 'agent-1' });

  store.handleEvent({
    type: 'pending_decision_upserted',
    decision: {
      id: 'd_real',
      kind: 'card_capability',
      status: 'pending',
      agentId: 'agent-1',
      header: { title: '卡片「周报卡」请求运行能力', summary: '自动审查无法给出决定，需要你确认' },
      content: { type: 'text', text: '允许后卡片可以读取当前会话上下文' },
      requester: { label: '卡片周报卡' },
      reviewNote: '自动审批未能得出有效结论',
      origin: { agentId: 'agent-1', sessionId: 'sess_1', nodeId: 'node_7' },
      // deny 故意排在第 0 位：不能因为位置就把它当主操作
      options: [
        { id: 'deny', label: '拒绝', role: 'deny' },
        { id: 'allow', label: '允许', role: 'approve' },
      ],
    },
  });

  const item = store.snapshot().items[0];
  assert.equal(item.title, '卡片「周报卡」请求运行能力');
  assert.equal(item.summary, '自动审查无法给出决定，需要你确认');
  assert.equal(item.nodeId, 'node_7');
  assert.deepEqual(
    item.options.map((o) => [o.id, o.primary]),
    [['deny', false], ['allow', true]],
  );
});

test('提交：带 nodeId 查询参数；410 与 404/409 一样当已过期静默收尾', async () => {
  const err = Object.assign(new Error('gone'), { status: 410 });
  const { store, calls, notices } = makeStore({ request: async () => { throw err; } });
  store.setScope({ agentId: 'agent-1' });
  store.handleEvent({
    type: 'pending_decision_upserted',
    decision: decision({ origin: { agentId: 'agent-1', sessionId: 'sess_1', nodeId: 'node_7' } }),
  });

  const result = await store.answer('d1', 'allow');

  assert.equal(result.ok, true);
  assert.equal(result.reason, 'settled-elsewhere');
  assert.equal(store.snapshot().count, 0);
  assert.deepEqual(notices[0], ['这条请求已在别处处理', 'info']);
  const post = calls.find((call) => call.path.includes('/answer'));
  assert.equal(post.path, '/api/pending-decisions/card_capability/d1/answer?nodeId=node_7');
});

test('提交：2xx 但服务端回 ok:false 不算成功，条目留在队列里', async () => {
  const { store, notices } = makeStore({ request: async () => ({ ok: false, error: 'denied' }) });
  store.setScope({ agentId: 'agent-1' });
  store.handleEvent({ type: 'pending_decision_upserted', decision: decision() });

  const result = await store.answer('d1', 'allow');

  assert.equal(result.ok, false);
  assert.equal(store.snapshot().count, 1);
  assert.deepEqual(notices[0], ['提交失败，请稍后再试', 'warn']);
});

test('ingestCasualEntries：直接从闲聊条目自带元数据水合待决，并在结案后移出队列', async () => {
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const { store, calls } = makeStore({
    request: async () => {
      await gate;
      return { ok: true };
    },
  });
  store.setScope({ agentId: 'hanako' });

  const changed = store.ingestCasualEntries([
    {
      id: 'e1',
      item: {
        kind: 'approval',
        approvalId: 'ap_live',
        pendingDecisionId: 'ap_live',
        pendingDecisionKind: 'auto_review_escalation',
        originNodeId: 'node_1',
        title: '授权我用一下 发消息？',
        detail: 'Automatic approval review could not produce a valid decision.',
        status: 'pending',
        pendingOptions: [
          { id: 'deny', label: '拒绝', role: 'deny' },
          { id: 'approve', label: '允许', role: 'approve' },
        ],
      },
    },
  ]);

  assert.equal(changed, true);
  const live = store.get('ap_live');
  assert.ok(live, '应立即可查，无需等 /ws 或 GET');
  assert.equal(live.kind, 'auto_review_escalation');
  assert.equal(live.nodeId, 'node_1');
  assert.equal(live.busy, false);
  assert.deepEqual(live.options.map((o) => [o.id, o.primary]), [['deny', false], ['approve', true]]);

  // 提交中 get() 必须暴露 busy:true
  const pending = store.answer('ap_live', 'approve');
  assert.equal(store.get('ap_live').busy, true);
  release();
  await pending;
  assert.equal(calls.find((c) => c.path.includes('/answer')).path, '/api/pending-decisions/auto_review_escalation/ap_live/answer?nodeId=node_1');
  assert.equal(store.get('ap_live'), null);

  // 已答过的条目再次轮询回来不得复活
  assert.equal(
    store.ingestCasualEntries([
      {
        id: 'e1',
        item: {
          kind: 'approval',
          approvalId: 'ap_live',
          pendingDecisionKind: 'auto_review_escalation',
          status: 'pending',
          pendingOptions: [{ id: 'approve', label: '允许', role: 'approve' }],
        },
      },
    ]),
    false,
  );
  assert.equal(store.snapshot().count, 0);

  // 未答条目在别处结案（status: 'expired'）应被移出队列
  store.ingestCasualEntries([
    {
      id: 'e2',
      item: {
        kind: 'approval',
        approvalId: 'ap_2',
        pendingDecisionKind: 'tool_approval',
        status: 'pending',
        pendingOptions: [{ id: 'approve', label: '允许', role: 'approve' }],
      },
    },
  ]);
  assert.equal(store.isPending('ap_2'), true);
  assert.equal(
    store.ingestCasualEntries([{ id: 'e2', item: { kind: 'approval', approvalId: 'ap_2', status: 'expired' } }]),
    true,
  );
  assert.equal(store.isPending('ap_2'), false);
});
