/* tests/p2_session_context.test.mjs — P2-A：会话设置归属与记忆（规格 1/2）
 *
 * 契约：
 *  1. 模型 / 思考浮层属于「当前会话」：A 打开 → 导航到 B 后必须关闭，且焦点不得留在隐藏浮层里；
 *     B 上重新打开按当前会话加载，落笔只写 B。
 *  2. 新建会话：请求里的 memoryEnabled 布尔要进会话对象；创建响应有布尔时优先用响应值，
 *     缺字段时回退本次请求的布尔值；false 不能被真假兜底吞掉。
 *  3. 首页直发新会话同样要保持 memoryEnabled，打开后 UI 显示记忆关。
 *  4. 已有会话没有权威布尔值时显示「未知」（getMemoryOn → null），不拿全局开关冒充当前会话。
 *
 * 只 mock 外部 API 与 WebSocket，用真 app.js 装配与真 DOM 桩。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

const h = createHarness();
h.getEl('homeScroll').appendChild(h.getEl('sessionList'));

const A = { sessionId: 'sess-A', path: 'C:/s/a.jsonl', title: '会话 A', namespace: 'chat', agentId: 'agent-1' };
const B = { sessionId: 'sess-B', path: 'C:/s/b.jsonl', title: '会话 B', namespace: 'chat', agentId: 'agent-1' };

const MODELS = {
  models: [
    { id: 'model-a', name: 'Model A', provider: 'fixture' },
    { id: 'model-b', name: 'Model B', provider: 'fixture' },
  ],
  providerDisplayNames: { fixture: 'Fixture' },
};

const newBodies = [];
const thinkingPosts = [];
const thinkingGets = [];
const modelSwitches = [];
const modelGets = [];
let thinkingLevel = 'high';
let createdSession = { path: 'C:/s/new-1.jsonl', sessionId: 'sess-new-1', agentId: 'agent-1' };

h.setFetch((url, init = {}) => {
  const pathname = String(url).replace(/^https?:\/\/[^/]+/, '');
  const [path, query = ''] = pathname.split('?');
  const method = String(init.method || 'GET').toUpperCase();

  if (path === '/api/web-auth/session') {
    return h.jsonRes({ authenticated: true, principal: { id: 'user-1' } });
  }
  if (path === '/api/mobile/bootstrap') {
    return h.jsonRes({
      agents: [{ id: 'agent-1', name: '助手一', chatModel: 'fixture/model-a', memoryEnabled: false }],
      currentAgent: { id: 'agent-1', name: '助手一', chatModel: 'fixture/model-a' },
      homeFolder: 'WorkSpace',
      // 全局开关是「开」：旧实现会拿它给已有会话兜底，正是要抓的坏行为。
      memoryEnabled: true,
      memoryMasterEnabled: true,
    });
  }
  if (path === '/api/sessions/new' && method === 'POST') {
    newBodies.push({ ...JSON.parse(init.body || '{}'), at: Date.now() });
    return h.jsonRes(createdSession);
  }
  if (path === '/api/sessions' || path === '/api/sessions/list') {
    return h.jsonRes({ sessions: [A, B] });
  }
  if (path.startsWith('/api/sessions/messages')) {
    return h.jsonRes({ messages: [], hasMore: false, blocks: [], sessionFiles: [] });
  }
  if (path === '/api/models' && method === 'GET') {
    modelGets.push(query);
    return h.jsonRes({ ...MODELS, activeModel: { id: 'model-a', provider: 'fixture' }, current: 'model-a' });
  }
  if (path === '/api/models/switch' && method === 'POST') {
    const body = JSON.parse(init.body || '{}');
    modelSwitches.push(body);
    return h.jsonRes({ ok: true, modelId: body.modelId, thinkingLevel });
  }
  if (path === '/api/session-thinking-level' && method === 'GET') {
    thinkingGets.push(query);
    return h.jsonRes({ thinkingLevel, thinkingLevels: ['off', 'low', 'medium', 'high'] });
  }
  if (path === '/api/session-thinking-level' && method === 'POST') {
    const body = JSON.parse(init.body || '{}');
    thinkingPosts.push(body);
    thinkingLevel = body.level;
    return h.jsonRes({ ok: true, thinkingLevel, thinkingLevels: ['off', 'low', 'medium', 'high'] });
  }
  if (path.startsWith('/api/session-files')) return h.jsonRes({ files: [] });
  return h.jsonRes({});
});

const hana = await h.loadApp();
await h.waitFor(() => hana?.S?.principal && hana?.modelPicker && hana?.thinkingPopover, 'app、modelPicker、thinkingPopover 就绪');
const S = hana.S;
const controls = () => hana.sessionControlsWiring.controls;

const picker = () => h.allNodes.find((n) => n && n.id === 'modelPicker') || null;
const thinkingPop = () => h.allNodes.find((n) => n && n.id === 'thinkingPopover') || null;
const modelRows = () => h.findAll(picker(), '.model-picker-item');
const levelBtns = () => h.findAll(thinkingPop(), '.thinking-popover-btn');

const openChat = async (session) => {
  await hana.openSession({ ...session });
  await h.waitFor(() => S.session?.path === session.path, `进入 ${session.title}`);
};

const openThinking = async () => {
  h.getEl('btnThinking').dispatchEvent('click');
  await h.waitFor(() => thinkingPop().hidden === false && levelBtns().length === 4, '思考浮层打开');
};

const openModel = async () => {
  h.getEl('modelChip').dispatchEvent('click');
  await h.waitFor(() => picker().hidden === false && modelRows().length === 2, '模型浮层打开');
};

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err?.message || err}`);
  }
}

/* ---------------------------------------------------------------- */
/* 1. 浮层归属：导航后关闭 + 安全退焦                                  */
/* ---------------------------------------------------------------- */

await t('思考浮层：A 打开后导航到 B 必须关闭，焦点不得留在隐藏浮层里', async () => {
  await openChat(A);
  await openThinking();
  const inside = levelBtns()[1];
  let blurred = 0;
  inside.focus = () => { h.doc.activeElement = inside; };
  inside.blur = () => { blurred += 1; h.doc.activeElement = null; };
  h.doc.activeElement = inside;

  await openChat(B);

  assert.equal(thinkingPop().hidden, true, '导航到 B 后旧思考浮层必须关闭');
  assert.equal(blurred, 1, '关闭前要对浮层内的焦点安全退焦');
  assert.equal(h.doc.activeElement, null, '焦点不得留在已隐藏的浮层里');
});

await t('思考浮层：B 上重新打开按 B 读取，落笔只写 B', async () => {
  const before = thinkingGets.length;
  await openThinking();
  await h.waitFor(
    () => thinkingGets.slice(before).some((q) => q.includes(`sessionPath=${encodeURIComponent(B.path)}`)),
    '重新打开时按当前会话 B 读取档位',
  );

  const offBtn = levelBtns().find((b) => b.getAttribute('data-level') === 'off');
  assert.ok(offBtn, '思考档位里有 off');
  offBtn.dispatchEvent('click');
  await h.waitFor(() => thinkingPosts.length >= 1, '思考写入发出');

  const last = thinkingPosts[thinkingPosts.length - 1];
  assert.equal(last.sessionPath, B.path, '思考写入必须落在当前会话 B，不能是上一个会话 A');
  assert.equal(last.level, 'off');
  assert.equal(S.session.path, B.path);
});

await t('模型浮层：A 打开后导航到 B 必须关闭；B 重开只写 B', async () => {
  await openChat(A);
  await openModel();
  await openChat(B);
  assert.equal(picker().hidden, true, '导航到 B 后旧模型浮层必须关闭');

  await openModel();
  const row = modelRows().find((n) => n.getAttribute('data-model-id') === 'model-b');
  assert.ok(row, '模型行 model-b 存在');
  row.dispatchEvent('click');
  await h.waitFor(() => modelSwitches.length >= 1, '模型切换请求发出');

  const last = modelSwitches[modelSwitches.length - 1];
  assert.equal(last.sessionPath, B.path, '模型切换必须落在当前会话 B');
  assert.equal(last.modelId, 'model-b');
});

/* ---------------------------------------------------------------- */
/* 2. 新建会话的 memoryEnabled                                        */
/* ---------------------------------------------------------------- */

await t('新建会话：请求 false 且响应缺字段时，会话保持 false，UI 显示记忆关', async () => {
  createdSession = { path: 'C:/s/new-false.jsonl', sessionId: 'sess-new-false', agentId: 'agent-1' };
  newBodies.length = 0;
  await hana.newSession('home', { memoryEnabled: false });
  await h.waitFor(() => S.session?.path === createdSession.path, '新建的会话已打开');

  assert.equal(newBodies.length, 1);
  assert.equal(newBodies[0].memoryEnabled, false, '请求里必须带 false');
  assert.equal(S.session.memoryEnabled, false, '响应缺字段时要回退到本次请求的 false，不能被吞成 undefined/true');
  assert.equal(controls().getState().memoryOn, false, '会话控制要显示记忆关');
  const subFalse = h.getEl('chatSub').textContent;
  assert.ok(subFalse.includes('记忆关'), `头部副标题要显示记忆关（实得：${subFalse}）`);
  assert.ok(!subFalse.includes('记忆开'), `头部副标题不得显示记忆开（实得：${subFalse}）`);
});

await t('新建会话：请求 true 且响应缺字段时，会话保持 true', async () => {
  createdSession = { path: 'C:/s/new-true.jsonl', sessionId: 'sess-new-true', agentId: 'agent-1' };
  newBodies.length = 0;
  await hana.newSession('home', { memoryEnabled: true });
  await h.waitFor(() => S.session?.path === createdSession.path, '新建的会话已打开');

  assert.equal(newBodies[0].memoryEnabled, true);
  assert.equal(S.session.memoryEnabled, true);
  assert.equal(controls().getState().memoryOn, true);
  const subTrue = h.getEl('chatSub').textContent;
  assert.ok(subTrue.includes('记忆开'), `头部副标题要显示记忆开（实得：${subTrue}）`);
  assert.ok(!subTrue.includes('记忆关'), `头部副标题不得同时显示记忆关（实得：${subTrue}）`);
});

await t('新建会话：创建响应的布尔值优先于请求值', async () => {
  createdSession = { path: 'C:/s/new-resp.jsonl', sessionId: 'sess-new-resp', agentId: 'agent-1', memoryEnabled: true };
  newBodies.length = 0;
  await hana.newSession('home', { memoryEnabled: false });
  await h.waitFor(() => S.session?.path === createdSession.path, '新建的会话已打开');

  assert.equal(newBodies[0].memoryEnabled, false, '请求仍按草稿发送 false');
  assert.equal(S.session.memoryEnabled, true, '宿主明确返回 true 时以响应为准');
  assert.equal(controls().getState().memoryOn, true);
  const subResp = h.getEl('chatSub').textContent;
  assert.ok(subResp.includes('记忆开'), `响应优先为 true 时头部应显示记忆开（实得：${subResp}）`);
  assert.ok(!subResp.includes('记忆关'), `响应优先为 true 时头部不得显示记忆关（实得：${subResp}）`);
});

await t('首页直发新会话：请求带 memoryEnabled=false，打开后会话保持 false', async () => {
  createdSession = { path: 'C:/s/home-send.jsonl', sessionId: 'sess-home-send', agentId: 'agent-1' };
  newBodies.length = 0;
  const homeInput = h.getEl('homeInput');
  homeInput.value = '首页直发带记忆关闭';

  const pending = hana.sendFromHome();
  await h.waitFor(() => h.MockWebSocket.instances.length > 0, 'WS 实例已创建');
  const ws = h.MockWebSocket.instances[h.MockWebSocket.instances.length - 1];
  if (ws.readyState !== 1) ws.open();
  await pending;
  await h.waitFor(() => S.session?.path === createdSession.path, '首页直发已打开新会话');

  assert.equal(newBodies.length, 1);
  assert.equal(newBodies[0].memoryEnabled, false, '首页直发请求必须带 draft 的 false');
  assert.equal(S.session.memoryEnabled, false, '首页直发打开的会话也要保留 memoryEnabled');
  assert.equal(controls().getState().memoryOn, false, '打开后会话控制显示记忆关');
});

/* ---------------------------------------------------------------- */
/* 3. 已有会话没有权威值 → 未知                                       */
/* ---------------------------------------------------------------- */

await t('已有会话没有 memoryEnabled 时显示未知，不拿全局开关冒充', async () => {
  await openChat(A);
  assert.equal(S.boot.memoryEnabled, true, '前置：全局开关是开的（旧实现会拿它兜底）');
  assert.equal(S.session.memoryEnabled, undefined, '已有会话对象不应凭空多出布尔值');
  assert.equal(controls().getState().memoryOn, null, '没有权威值时必须是 null（未知），不能是全局的 true');

  controls().openPopover();
  await h.waitFor(() => controls().isOpen(), '会话控制浮层打开');
  const pop = h.allNodes.find((n) => n && n.id === 'sessionControlsPopover') || null;
  const text = h.textOf(pop);
  assert.ok(text.includes('记忆在新建对话时确定'), `浮层要说明记忆在新建对话时确定（实得：${text}）`);
  assert.ok(!text.includes('记忆开'), '未知状态不得显示「记忆开」');
  assert.ok(!text.includes('记忆关'), '未知状态不得显示「记忆关」');

  const subUnknown = h.getEl('chatSub').textContent;
  assert.ok(!subUnknown.includes('记忆开'), `未知会话的头部副标题不得显示记忆开（实得：${subUnknown}）`);
  assert.ok(!subUnknown.includes('记忆关'), `未知会话的头部副标题不得显示记忆关（实得：${subUnknown}）`);
  controls().close();
});

/* ---------------------------------------------------------------- */
/* 4. context_usage 事件：副标题零回归 + 浮层实数                       */
/* ---------------------------------------------------------------- */

await t('context_usage 帧：保留 #chatSub 的上下文 XX%，并同步到会话控制浮层', async () => {
  await openChat(A);

  const ws = h.MockWebSocket.instances[h.MockWebSocket.instances.length - 1];
  assert.ok(ws, '前置：WS 实例已创建');
  if (ws.readyState !== 1) ws.open();

  ws.push({
    type: 'context_usage',
    sessionPath: A.path,
    tokens: 18234,
    contextWindow: 200000,
    percent: 9.1,
  });
  await h.waitFor(
    () => String(h.getEl('chatSub').textContent || '').includes('上下文 9%'),
    '副标题显示上下文 9%',
  );

  // 浮层里要能看到实数，而不是只有百分比
  controls().openPopover();
  await h.waitFor(() => controls().isOpen(), '会话控制浮层打开');
  const pop = h.allNodes.find((n) => n && n.id === 'sessionControlsPopover') || null;
  const text = h.textOf(pop);
  assert.ok(text.includes('18.2k / 200k · 9%'), `浮层要展示 tokens / contextWindow 实数（实得：${text}）`);
  assert.equal(controls().getState().contextTokens, 18234, '用量归会话控制持有');
  assert.equal(controls().getState().contextPercent, 9);
  controls().close();

  // null 用量：副标题不留旧百分比（未知就是未知）
  ws.push({ type: 'context_usage', sessionPath: A.path, tokens: null, percent: null });
  await h.waitFor(
    () => !String(h.getEl('chatSub').textContent || '').includes('上下文'),
    '未知用量时副标题不再显示上下文占用',
  );
  assert.equal(controls().getState().contextTokens, null);
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
