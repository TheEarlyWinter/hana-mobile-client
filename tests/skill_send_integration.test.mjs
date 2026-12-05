/* tests/skill_send_integration.test.mjs
 *
 * 技能选用接到独立「✦ 使用技能」入口、composer 快照、写帧与首页移交的集成测试（Task 2）。
 * 跑法：node tests/skill_send_integration.test.mjs
 *
 * 全部走真 app.js + 真 composer/send-controller/attach/skill-picker：
 *  - fetch 只认本文件铺的 mock（无 /gw、无真实 24000）；
 *  - WS 用 harness 的 MockWebSocket，帧全都落在这个实例的 .sent 里。
 *
 * 覆盖：首屏零技能请求、独立「✦ 使用技能」入口直开面板→搜索多选、首页首发移交、
 * 无技能帧保持旧结构、普通 prompt 与 steer 的正式字段、WS 等待与文件上传期间改选、
 * 写帧失败不清选择、会话隔离、prepared 不借用不清、create 中切助手、logout、
 * 返回只退一层、真实 Escape 只关技能面板。
 *
 * 注意：app.js 每个进程只该 import 一次，所以这里是有序的单实例用例，逐步铺前置状态。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHarness } from './support/app_harness.mjs';

const h = createHarness();
h.installImagePipeline({ delayMs: 5 });
h.getEl('homeScroll').appendChild(h.getEl('sessionList'));

const AGENT_1 = { id: 'agent-1', name: '助手1', isPrimary: true };
const AGENT_2 = { id: 'agent-2', name: '助手2' };
const sessionA = { path: 'C:/sessions/skill-a.jsonl', sessionId: 'sess-a', title: '会话 A', agentId: 'agent-1', namespace: 'home' };
const sessionB = { path: 'C:/sessions/skill-b.jsonl', sessionId: 'sess-b', title: '会话 B', agentId: 'agent-1', namespace: 'home' };
const createdSession = {
  path: 'C:/sessions/skill-new.jsonl',
  sessionId: 'sess-new',
  title: '新对话',
  agentId: 'agent-1',
  namespace: 'home',
};

const skillRow = (name, extra = {}) => ({
  name,
  description: `${name} 说明`,
  enabled: true,
  active: true,
  hidden: false,
  shadowed: false,
  ...extra,
});

/** 每个助手各自的运行态列表；用例可临时改。 */
const skillCatalog = {
  'agent-1': [skillRow('写作'), skillRow('调研')],
  'agent-2': [skillRow('画图')],
};

const skillRequests = [];
let createGate = null;      // 设了就让 /api/sessions/new 挂住，用例自己放行
let uploadGate = null;      // 设了就让 /api/upload-blob 挂住
let historyGate = null;     // 设了就让新会话历史挂住（门住 openSession 的 await）
let createdForThisRun = createdSession;

function baseRouter(url, init = {}) {
  const [rawPath, rawQuery] = String(url).split('?');
  const path = rawPath;
  if (path === '/api/web-auth/session') {
    return h.jsonRes({ authenticated: true, principal: { id: 'user-1' } });
  }
  if (path === '/api/web-auth/logout') return h.jsonRes({ ok: true });
  if (path === '/api/mobile/bootstrap') {
    return h.jsonRes({
      agents: [AGENT_1, AGENT_2],
      currentAgent: AGENT_1,
      userName: 'qa',
      homeFolder: 'C:/work',
      auth: { token: 't-1' },
    });
  }
  if (path === '/api/skills') {
    const agentId = new URLSearchParams(rawQuery || '').get('agentId');
    skillRequests.push({ agentId, query: rawQuery });
    return h.jsonRes({ skills: skillCatalog[agentId] || [] });
  }
  if (path === '/api/sessions/new') {
    if (createGate) return createGate.promise;
    return h.jsonRes(createdForThisRun);
  }
  if (path === '/api/upload-blob') {
    if (uploadGate) return uploadGate.promise;
    return h.jsonRes({ uploads: [{ fileId: 'sf_inline', name: '合同.pdf', mime: 'application/pdf', bytes: 2048 }] });
  }
  if (path === '/api/sessions/archived') return h.jsonRes({ sessions: [] });
  if (path === '/api/sessions/list' || path === '/api/sessions') {
    return h.jsonRes({ ok: true, sessions: [sessionA, sessionB, createdForThisRun] });
  }
  if (path === '/api/sessions/messages') {
    if (historyGate) return historyGate.promise;
    return h.jsonRes({ entries: [], hasMore: false });
  }
  if (path.includes('/entries')) return h.jsonRes({ entries: [], hasMore: false });
  if (path === '/api/preferences/chat-ui') return h.jsonRes({ chatUi: { viewMode: 'serene' } });
  return h.jsonRes({});
}

h.setFetch(baseRouter);

const hana = await h.loadApp();
const S = hana.S;
await h.waitFor(() => S.currentAgent, 'boot 完成');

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

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const panel = () => h.allNodes.find((n) => n && n.id === 'skillPicker') || null;
const rows = () => {
  const p = panel();
  return p ? h.findAll(p, '.skill-picker-item') : [];
};
const rowTexts = () => rows().map((row) => h.textOf(row));
const chipTexts = (target) => {
  const bar = h.getEl(target === 'home' ? 'homeSkillBar' : 'skillBar');
  return (bar.children || []).map((child) => child.textContent);
};
const barHidden = (target) => h.getEl(target === 'home' ? 'homeSkillBar' : 'skillBar').hidden;

/** 真实入口：直接点输入区独立「✦ 使用技能」按钮，不经过附件菜单，等列表画完。 */
async function openViaSkillButton(target) {
  const btn = h.getEl(target === 'home' ? 'btnHomeSkills' : 'btnSkills');
  btn.dispatchEvent('click');
  assert.equal(h.getEl('attachSheet').hidden, true, '点技能按钮不弹附件菜单');
  await h.waitFor(() => panel() && panel().hidden === false, '技能面板应打开');
  await h.waitFor(() => rows().length > 0, '技能列表已渲染');
}

function lastFrame(ws, type) {
  const frames = ws.frames(type);
  return frames.length ? frames[frames.length - 1] : null;
}

/** 回首页：上一个用例可能已经把 S.session 留成新会话，不先回去会误判“已上屏”。 */
async function backToHome() {
  S.session = null;
  hana.composer.clearAttach('chat');
  hana.composer.clearAttach('home');
  const list = h.getEl('view-list');
  const chat = h.getEl('view-chat');
  if (list) list.hidden = false;
  if (chat) chat.hidden = true;
  await h.settle(4);
}

/** 所有连接上写出的 prompt 帧总数：用来断言“一条都没发”。 */
function totalSentCount() {
  return allFrames('prompt').length;
}

/** 所有连接上写出的帧：断言“一条都没发”或“只新增一条”用。 */
function allFrames(type) {
  return h.MockWebSocket.instances.flatMap((ws) => ws.frames(type));
}

/** 放行历史之后确保有一条可用连接（必要时主动重连，已有活连接就复用）。 */
async function settleWs() {
  await h.settle(4);
  if (S.wsReady !== true) hana.connectWS();
  await h.settle(4);
  for (const ws of h.MockWebSocket.instances) {
    if (ws.readyState === h.MockWebSocket.CONNECTING) ws.open();
  }
  if (h.MockWebSocket.instances.length) {
    try {
      await h.waitFor(() => S.wsReady === true, 'WS 就绪', 1500);
    } catch {
      // 中止路径本来就不需要连接
    }
  }
  await h.settle(4);
}

async function ensureWs() {
  await h.waitFor(() => h.MockWebSocket.instances.length > 0, 'WS 实例已创建');
  let ws = h.MockWebSocket.instances[h.MockWebSocket.instances.length - 1];
  if (ws.readyState === h.MockWebSocket.CLOSED) {
    const before = h.MockWebSocket.instances.length;
    hana.connectWS();
    await h.waitFor(() => h.MockWebSocket.instances.length > before, '重连实例已创建');
    ws = h.MockWebSocket.instances[h.MockWebSocket.instances.length - 1];
  }
  if (ws.readyState !== h.MockWebSocket.OPEN) ws.open();
  await h.waitFor(() => S.wsReady === true, 'WS 就绪');
  return ws;
}

async function openSession(session) {
  await hana.openSession(session);
  await h.waitFor(() => S.session && S.session.path === session.path, `打开 ${session.title}`);
  return ensureWs();
}

async function typeAndSend(text) {
  const input = h.getEl('input');
  input.value = text;
  input.dispatchEvent('input', { target: input });
  return hana.composer.sendMessage();
}

/** 每个用例自己铺前置状态：先清掉上一条留下的选择。 */
function resetSkills() {
  hana.skillPicker.clearAll();
  assert.equal(barHidden('home'), true, '清空后首页已选区隐藏');
  assert.equal(barHidden('chat'), true, '清空后聊天已选区隐藏');
}

/** 用真入口拉面板，把当前上下文的选择调成正好 names（每次点选都会自动收起）。 */
async function selectSkills(target, names) {
  const desired = new Set(names);
  for (let i = 0; i < 8; i += 1) {
    const chips = chipTexts(target);
    const extra = chips.find((chip) => !desired.has(chip));
    const missing = names.find((name) => !chips.includes(name));
    const next = extra || missing;
    if (!next) break;
    await openViaSkillButton(target);
    const row = rows().find((r) => h.textOf(r).includes(next));
    assert.ok(row, `列表里必须有 ${next}`);
    row.dispatchEvent('click');
    assert.equal(panel().hidden, true, '点选技能后自动收起面板');
  }
  assert.deepEqual(chipTexts(target), names, '已选条与预期一致');
}

/* ------------------------------------------------------------------ */

await t('首屏零技能请求：没打开面板就不拉列表', () => {
  assert.deepEqual(skillRequests, [], '启动/列表页阶段不得请求 /api/skills');
});

await t('index.html 入口：「+」还原纯附件，旁边并列独立「使用技能」按钮，菜单不混技能项', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="btnHomeAttach"[^>]*aria-label="添加附件"/, '首页加号只负责附件');
  assert.match(html, /id="btnAttach"[^>]*aria-label="加附件"/, '聊天页加号只负责附件');
  assert.match(html, /id="btnHomeSkills"[^>]*aria-label="使用技能"/, '首页独立技能按钮');
  assert.match(html, /id="btnSkills"[^>]*aria-label="使用技能"/, '聊天页独立技能按钮');
  assert.doesNotMatch(html, /data-act="skills"/, '附件菜单不混入使用技能项');
  assert.match(html, /id="homeSkillBar"[^>]*hidden/, '首页已选条默认不占高');
  assert.match(html, /id="skillBar"[^>]*hidden/, '聊天已选条默认不占高');
});

await t('index.html DOM 顺序：两个技能按钮紧挨在加号后，已选条在各自输入框之前', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const at = (marker) => {
    const index = html.indexOf(marker);
    assert.notEqual(index, -1, `index.html 必须有 ${marker}`);
    return index;
  };

  const homeCard = at('id="homeComposer"');
  const homeBar = at('id="homeSkillBar"');
  const homeInput = at('id="homeInput"');
  const homeAttach = at('id="btnHomeAttach"');
  const homeSkills = at('id="btnHomeSkills"');
  const homeSend = at('id="btnHomeSend"');
  assert.ok(homeBar < homeInput, '首页 chip 必须排在 #homeInput 前（已选条在输入框上方）');
  assert.ok(homeCard < homeBar && homeInput < homeAttach && homeAttach < homeSkills && homeSkills < homeSend, '首页「✦」紧接在「+」旁并仍在输入卡片内');

  const chatCard = at('id="composer"');
  const chatBar = at('id="skillBar"');
  const chatInput = at('id="input"');
  const chatAttach = at('id="btnAttach"');
  const chatSkills = at('id="btnSkills"');
  assert.ok(chatBar < chatInput, '聊天 chip 必须排在 #input 前');
  assert.ok(chatCard < chatBar && chatInput < chatAttach && chatAttach < chatSkills && chatSkills < at('id="btnSend"'), '聊天「✦」紧接在「+」旁并仍在输入区内');
});

await t('真实技能按钮入口：一键直开可搜索、点选即收起并显示已选条', async () => {
  await openViaSkillButton('home');

  assert.equal(panel().parentNode, h.doc.body, '面板挂在 body');
  assert.deepEqual(skillRequests.map((r) => r.agentId), ['agent-1'], '首页按当前助手拉一次列表');
  assert.equal(skillRequests[0].query, 'agentId=agent-1&runtime=1', '运行态列表参数');
  assert.deepEqual(rowTexts(), ['写作 写作 说明', '调研 调研 说明']);

  const search = h.find(panel(), '.skill-picker-search');
  search.value = '调';
  search.dispatchEvent('input');
  assert.deepEqual(rowTexts(), ['调研 调研 说明'], '搜索按名称/描述过滤');
  search.value = '';
  search.dispatchEvent('input');

  rows().find((r) => h.textOf(r).includes('写作')).dispatchEvent('click');
  assert.equal(panel().hidden, true, '点选第一个技能后自动收起面板');
  await openViaSkillButton('home');
  rows().find((r) => h.textOf(r).includes('调研')).dispatchEvent('click');

  assert.equal(panel().hidden, true, '点选第二个技能后自动收起面板');
  assert.deepEqual(chipTexts('home'), ['写作', '调研'], '已选条出现在首页输入框上方');
  assert.equal(barHidden('home'), false);
  assert.equal(barHidden('chat'), true, '聊天页的已选区不受首页影响');
});

await t('首页首发：技能随新会话第一帧发出，正文不带客户端前缀', async () => {
  const homeInput = h.getEl('homeInput');
  homeInput.value = '用这两个技能帮我整理';

  const before = h.MockWebSocket.instances.length;
  const pending = hana.sendFromHome();
  await h.waitFor(() => h.MockWebSocket.instances.length > before, '首页发送应打开新连接');
  const ws = h.MockWebSocket.instances[h.MockWebSocket.instances.length - 1];
  ws.open();
  await pending;
  await h.waitFor(() => S.wsReady === true, 'WS 就绪');
  await h.settle(4);

  const frame = lastFrame(ws, 'prompt');
  assert.ok(frame, '必须真的写出一帧 prompt');
  assert.equal(frame.text, '用这两个技能帮我整理', '正文原样');
  assert.deepEqual(frame.skills, ['写作', '调研'], '顶层 skills 是本次选择');
  assert.deepEqual(frame.displayMessage.skills, ['写作', '调研'], 'displayMessage.skills 同步');
  assert.equal(/Use skill/i.test(JSON.stringify(frame)), false, '帧里不得出现客户端拼的 Use skill');

  assert.equal(barHidden('home'), true, '首页已选区在移交后清空');
  assert.deepEqual(chipTexts('home'), []);
  assert.deepEqual(chipTexts('chat'), [], '发送成功后按同一版本消费聊天草稿');
});

await t('无技能：普通 prompt 保持旧帧结构', async () => {
  const ws = await openSession(sessionA);
  await typeAndSend('没有技能的一句话');

  const frame = lastFrame(ws, 'prompt');
  assert.ok(frame);
  assert.equal('skills' in frame, false, '没选择就不加字段');
  assert.deepEqual(frame.displayMessage, { text: '没有技能的一句话' });
});

await t('普通 prompt 与 steer：都带本次手动快照', async () => {
  const ws = await ensureWs();
  resetSkills();
  await selectSkills('chat', ['调研']);
  assert.equal(skillRequests[skillRequests.length - 1].agentId, 'agent-1');
  assert.deepEqual(chipTexts('chat'), ['调研']);

  await typeAndSend('普通带技能');
  const prompt = lastFrame(ws, 'prompt');
  assert.deepEqual(prompt.skills, ['调研']);
  assert.deepEqual(prompt.displayMessage.skills, ['调研']);
  assert.deepEqual(chipTexts('chat'), [], '发送成功后按同一版本消费');

  // 生成中：同一个键变成「插话」，插话也带本次快照（发完上一条后需重新选）
  await selectSkills('chat', ['调研']);
  S.busy = true;
  h.getEl('input').value = '插一句';
  h.getEl('input').dispatchEvent('input', { target: h.getEl('input') });
  h.getEl('btnSend').dispatchEvent('click');
  await h.settle(4);
  const steer = lastFrame(ws, 'steer');
  assert.ok(steer, '生成中要写成 steer 帧');
  assert.equal(steer.text, '插一句');
  assert.deepEqual(steer.skills, ['调研'], 'steer 也带本次快照');
  S.busy = false;
});

await t('WS 等待期间改选：帧用发起时快照，成功后不清新选择', async () => {
  const ws = await ensureWs();
  resetSkills();
  await selectSkills('chat', ['调研']);
  // 先断开，让这次发送卡在「等就绪」。
  ws.close();
  await h.waitFor(() => S.wsReady === false, '连接已断开');

  const pending = typeAndSend('等待期间改选');
  await h.settle(2);

  // 等待期间再加一项（不是替换）：这是用户真实会做的事。
  await openViaSkillButton('chat');
  rows().find((r) => h.textOf(r).includes('写作')).dispatchEvent('click');
  h.find(panel(), '.skill-picker-close').dispatchEvent('click');
  assert.deepEqual(chipTexts('chat'), ['调研', '写作'], '等待期间可以继续改选');

  const before = h.MockWebSocket.instances.length;
  hana.connectWS();
  await h.waitFor(() => h.MockWebSocket.instances.length > before, '重连实例已创建');
  const fresh = h.MockWebSocket.instances[h.MockWebSocket.instances.length - 1];
  fresh.open();
  await pending;

  const frame = lastFrame(fresh, 'prompt');
  assert.ok(frame, '连接恢复后写出帧');
  assert.deepEqual(frame.skills, ['调研'], '帧里是发起时的快照');
  assert.deepEqual(chipTexts('chat'), ['调研', '写作'], '等待期间的新选择必须保留（版本不同，不消费）');
});

await t('写帧失败：不清选择，失败不清草稿', async () => {
  const ws = await ensureWs();
  resetSkills();
  await selectSkills('chat', ['调研']);
  const originalSend = ws.send;
  ws.send = () => { throw new Error('ws write failed'); };
  let threw = false;
  try {
    await typeAndSend('写帧失败的一条');
  } catch {
    threw = true;
  } finally {
    ws.send = originalSend;
  }
  assert.equal(threw, true, '传输层抛错要让发送失败显式暴露');
  assert.deepEqual(chipTexts('chat'), ['调研'], '写帧失败不得消费选择');
  assert.equal(h.getEl('input').value, '写帧失败的一条', '输入框保留原文供重试');
});

await t('文件上传期间改选：帧用发起时快照，上传后新选择保留', async () => {
  const ws = await ensureWs();
  resetSkills();
  await selectSkills('chat', ['调研', '写作']);
  uploadGate = deferred();
  let uploadStarted = false;
  const routerWithGate = (url, init) => {
    if (String(url).startsWith('/api/upload-blob')) uploadStarted = true;
    return baseRouter(url, init);
  };
  h.setFetch(routerWithGate);

  hana.composer.addFiles([{ name: '合同.pdf', type: 'application/pdf', size: 2048 }], 'chat');
  assert.equal((S.attach || []).length, 1, '文件已进托盘');

  const pending = typeAndSend('发个文件');
  await h.waitFor(() => uploadStarted, '上传已经开始');

  await openViaSkillButton('chat');
  rows().find((r) => h.textOf(r).includes('写作')).dispatchEvent('click');   // 取消写作
  h.find(panel(), '.skill-picker-close').dispatchEvent('click');
  assert.deepEqual(chipTexts('chat'), ['调研'], '上传期间取消了一项');

  uploadGate.resolve(h.jsonRes({ uploads: [{ fileId: 'sf_1', name: '合同.pdf', mime: 'application/pdf', bytes: 2048 }] }));
  uploadGate = null;
  await pending;
  h.setFetch(baseRouter);

  const frame = lastFrame(ws, 'prompt');
  assert.deepEqual(frame.skills, ['调研', '写作'], '帧用点发送那一刻的名称快照（上传期间取消不影响这一条）');
  assert.equal(frame.text, '发个文件');
  assert.equal(frame.sessionFileRefs?.length, 1, '文件引用照旧');
  assert.deepEqual(chipTexts('chat'), ['调研'], '上传期间的选择保留');
});

await t('会话隔离：另一个会话看不到本会话的选择', async () => {
  resetSkills();
  await selectSkills('chat', ['调研']);
  assert.deepEqual(chipTexts('chat'), ['调研']);
  await openSession(sessionB);
  assert.deepEqual(chipTexts('chat'), [], '换会话后已选区为空');
  assert.equal(S.session.path, sessionB.path);
  await openSession(sessionA);
  assert.deepEqual(chipTexts('chat'), ['调研'], '回到原会话恢复内存选择');
});

await t('prepared（日报追问）不借用也不清手动选择', async () => {
  const ws = await ensureWs();
  resetSkills();
  await selectSkills('chat', ['调研']);
  const result = await hana.composer.sendPrepared({ text: '继续解释原因' });
  assert.equal(result?.frameWritten, true, 'prepared 应成功写帧');

  const frame = lastFrame(ws, 'prompt');
  assert.equal(frame.text, '继续解释原因');
  assert.equal('skills' in frame, false, 'prepared 不读取手动选择');
  assert.deepEqual(chipTexts('chat'), ['调研'], 'prepared 不消费手动选择');
});

await t('create 期间切助手：不接管页面，也不把旧技能发给新助手', async () => {
  // 回首页，重新在 agent-1 下选一项技能
  S.session = null;
  h.getEl('view-chat').hidden = true;
  h.getEl('view-list').hidden = false;
  await openViaSkillButton('home');
  rows().find((r) => h.textOf(r).includes('写作')).dispatchEvent('click');
  h.find(panel(), '.skill-picker-close').dispatchEvent('click');
  assert.deepEqual(chipTexts('home'), ['写作']);

  const homeInput = h.getEl('homeInput');
  homeInput.value = '切助手期间的草稿';
  createGate = deferred();
  const beforeFrames = h.MockWebSocket.instances.reduce((sum, ws) => sum + ws.sent.length, 0);
  const pending = hana.sendFromHome();
  await h.waitFor(() => h.getEl('view-chat').hidden === true, '还在等待 create');

  hana.selectAgent(AGENT_2);
  assert.equal(S.currentAgent.id, 'agent-2');
  assert.equal(barHidden('home'), true, '切助手后首页已选区按新助手为空');

  createGate.resolve(h.jsonRes(createdSession));
  createGate = null;
  await pending;

  assert.equal(S.session, null, '切换助手后不得接管页面');
  assert.equal(h.getEl('view-list').hidden, false, '仍停在列表页');
  assert.equal(homeInput.value, '切助手期间的草稿', '首页草稿保留');
  const afterFrames = h.MockWebSocket.instances.reduce((sum, ws) => sum + ws.sent.length, 0);
  assert.equal(afterFrames, beforeFrames, '不得向任何连接写帧');
  hana.selectAgent(AGENT_1);
});

await t('首页首发等待历史：新会话没被动过，仍按捕获的首页快照发送', async () => {
  resetSkills();
  hana.composer.clearAttach('chat');
  await backToHome();
  const homeInput = h.getEl('homeInput');
  homeInput.value = '普通无干预';
  await selectSkills('home', ['写作']);

  historyGate = deferred();
  const pending = hana.sendFromHome();
  await h.waitFor(() => S.session && S.session.path === createdSession.path, '新会话已同步显示');

  historyGate.resolve(h.jsonRes({ entries: [], hasMore: false }));
  historyGate = null;
  const promptsBefore = allFrames('prompt').length;
  await settleWs();
  await pending;

  const prompts = allFrames('prompt');
  assert.equal(prompts.length, promptsBefore + 1, '新会话仍为空时必须发出一条首页消息');
  const frame = prompts[prompts.length - 1];
  assert.ok(frame, '新会话仍为空时必须发出首页那条');
  assert.equal(frame.text, '普通无干预');
  assert.deepEqual(frame.skills, ['写作'], '帧里是首页捕获的快照');
  assert.equal(homeInput.value, '', '安全移交后首页草稿清空');
});

await t('首页首发等待历史：新会话已选技能，就停止自动发送并保留两边草稿', async () => {
  resetSkills();
  await backToHome();
  const homeInput = h.getEl('homeInput');
  const chatInput = h.getEl('input');
  homeInput.value = '首页发起的文本';
  await selectSkills('home', ['写作']);
  assert.deepEqual(chipTexts('home'), ['写作']);

  const before = totalSentCount();
  historyGate = deferred();
  const pending = hana.sendFromHome();
  await h.waitFor(() => S.session && S.session.path === createdSession.path, '新会话已同步显示');
  assert.equal(h.getEl('view-chat').hidden, false, '前置：新 chat 已上屏、历史还在路上');

  await selectSkills('chat', ['调研']);
  assert.deepEqual(chipTexts('chat'), ['调研'], '等待期间可先在新会话选技能');

  historyGate.resolve(h.jsonRes({ entries: [], hasMore: false }));
  historyGate = null;
  await settleWs();
  await pending;

  assert.equal(totalSentCount(), before, '不得替用户发出首页那条旧 prompt');
  assert.deepEqual(chipTexts('home'), ['写作'], '首页技能保留');
  assert.deepEqual(chipTexts('chat'), ['调研'], '新会话技能保留，不能被首页快照覆盖');
  assert.equal(homeInput.value, '首页发起的文本', '首页草稿保留');
  assert.equal(chatInput.value, '', '新会话正文不被首页文本覆盖');
});

await t('首页首发等待历史：新会话已有正文，就不借用首页文本也不借用新选择', async () => {
  resetSkills();
  await backToHome();
  const homeInput = h.getEl('homeInput');
  const chatInput = h.getEl('input');
  homeInput.value = '首页文本-无技能';
  chatInput.value = '';
  assert.equal(barHidden('home'), true, '前置：首页没选技能');

  const before = totalSentCount();
  historyGate = deferred();
  const pending = hana.sendFromHome();
  await h.waitFor(() => S.session && S.session.path === createdSession.path, '新会话已同步显示');

  chatInput.value = '新会话草稿';
  chatInput.dispatchEvent('input', { target: chatInput });
  await selectSkills('chat', ['调研']);

  historyGate.resolve(h.jsonRes({ entries: [], hasMore: false }));
  historyGate = null;
  await settleWs();
  await pending;

  assert.equal(totalSentCount(), before, '不得发任何首页 prompt');
  assert.equal(chatInput.value, '新会话草稿', '新会话草稿保留');
  assert.deepEqual(chipTexts('chat'), ['调研'], '新会话技能保留且未被消费');
  assert.equal(homeInput.value, '首页文本-无技能', '首页草稿保留');
});

await t('首页首发等待历史：新会话已加附件，就停止自动发送并保留附件与首页草稿', async () => {
  resetSkills();
  await backToHome();
  const homeInput = h.getEl('homeInput');
  const chatInput = h.getEl('input');
  homeInput.value = '首页文本-附件';
  chatInput.value = '';

  const before = totalSentCount();
  historyGate = deferred();
  const pending = hana.sendFromHome();
  await h.waitFor(() => S.session && S.session.path === createdSession.path, '新会话已同步显示');

  hana.composer.addFiles([h.makeImageFile('新会话.png')], 'chat');
  await h.waitFor(() => (S.attach || []).some((item) => item && item.base64), '新会话附件已就绪');
  historyGate.resolve(h.jsonRes({ entries: [], hasMore: false }));
  historyGate = null;
  await settleWs();
  await pending;

  assert.equal(totalSentCount(), before, '不得发任何首页 prompt');
  assert.equal((S.attach || []).length, 1, '新会话附件保留');
  assert.equal(homeInput.value, '首页文本-附件', '首页草稿保留');
});

await t('返回只退一层：技能面板开着时返回只关面板', async () => {
  const ws = await openSession(sessionA);
  assert.ok(ws);
  await openViaSkillButton('chat');
  assert.equal(panel().hidden, false);

  const handled = h.window.HanaMobile.back();
  assert.equal(handled, true, '返回被技能面板消费');
  assert.equal(panel().hidden, true, '只关面板');
  assert.equal(h.getEl('view-chat').hidden, false, '不退聊天页');
  assert.equal(h.getEl('drawerPanel').classList.contains('open'), false, '不顺手打开/关闭抽屉');
});

await t('真实 Escape：只关技能面板，不碰底层抽屉与输入', async () => {
  h.getEl('btnOpenDrawer').dispatchEvent('click');
  assert.equal(h.getEl('drawerPanel').classList.contains('open'), true, '前置：抽屉打开');
  await openViaSkillButton('chat');
  assert.equal(panel().hidden, false);

  h.fireDocument('keydown', { key: 'Escape' });
  assert.equal(panel().hidden, true, 'Escape 关技能面板');
  assert.equal(h.getEl('drawerPanel').classList.contains('open'), true, '底层抽屉保持打开');
  assert.equal(h.getEl('view-chat').hidden, false, '仍停在聊天页');
});

await t('logout：清空全部选择并关闭面板', async () => {
  await openSession(sessionA);
  resetSkills();
  await selectSkills('chat', ['调研']);
  assert.ok(chipTexts('chat').length > 0, '前置：聊天里还有已选技能');
  assert.equal(await hana.loginController.logout(), true, 'logout 成功');
  await h.settle(2);

  assert.deepEqual(chipTexts('chat'), [], '退登清空聊天已选');
  assert.deepEqual(chipTexts('home'), [], '退登清空首页已选');
  assert.equal(hana.skillPicker.capture('chat'), null, '退登后不得还能取到快照');
  assert.equal(panel().hidden, true, '退登收起技能面板');
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
