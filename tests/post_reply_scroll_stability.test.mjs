/* tests/post_reply_scroll_stability.test.mjs
 *
 * 回复结束防向上跳动全链路回归：
 *   1. finishTurn 原地拆壳复用 .md-stream-stable 子节点、并在 pinned 时贴底（不拽回已上翻用户）；
 *   2. onSessionIdle 400ms 静默同步若历史尾轮与刚完成的 WS 实时轮完全一致，跳过 replaceTranscriptHistory，保留 DOM 节点与滚动位置；
 *   3. 若服务端确实多出新文本或卡片/文件，仍正常整页替换补全并更新页面签名；
 *   4. 切后台/聚焦触发的同签名同步同样跳过整页重建；
 *   5. CSS 仍把末尾六轮留在常规布局（离屏隔离只对更早的轮次生效），且 bottomSettler 监听末尾 .turn 尺寸变化；
 *   6. chat-panel 异步公式水合后非强制补滚贴底（已上翻不拖拽）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './support/app_harness.mjs';
import { createChatRenderer } from '../web/chat-renderer.js';
import { createInitialBottomSettler } from '../web/scroll-to-bottom.js';
import { createChatPanel } from '../web/chat-panel.js';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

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

await t('1. finishTurn 原地拆壳复用稳定子节点并补贴底，已上翻用户不被拽回', async () => {
  const h = createHarness({ debug: false });
  const box = h.getEl('transcript');
  box.scrollHeight = 1000;
  box.clientHeight = 500;
  box.scrollTop = 500;

  const renderer = createChatRenderer({
    state: { session: null, agentName: 'Hana', replaying: false },
    getElement: (id) => h.getEl(id),
    getHistoryView: () => null,
    paintAvatar: () => {},
    agentAvatarUrlById: () => null,
    userAvatarUrl: () => null,
  });

  // Case A: pinned 状态下流式生成并 finishTurn
  renderer.startAssistantTurn();
  renderer.addAssistantText('第一段');
  renderer.addAssistantText('已完结。\n\n第二段末尾');
  await h.settle(3);
  const stableEl = box.querySelector('.md-stream-stable');
  assert.ok(stableEl, '多段应建立 .md-stream-stable');
  const firstStableChild = stableEl.children[0];
  assert.ok(firstStableChild, '稳定区第一段节点应已建立');

  // 模拟最后一段与 foot 新增撑高，同时仍在贴底意图下收尾
  box.scrollHeight = 1400;
  renderer.addAssistantText('追加完成。');
  renderer.finishTurn();

  const textEl = box.querySelector('.turn-assistant-text');
  assert.equal(textEl.querySelector('.md-stream-stable'), null, 'finishTurn 后不应保留增量壳');
  assert.equal(textEl.querySelector('.md-stream-tail'), null);
  assert.equal(textEl.children[0], firstStableChild, '稳定段 DOM 节点必须原地拆壳保留，零重绘销毁');
  assert.equal(box.scrollTop, 1400, '贴底用户在 finishTurn 收尾后应跟到底部');

  const snap = renderer.lastFinishedTurnSnapshot();
  assert.ok(snap && snap.text.includes('第一段已完结'), 'finishTurn 应留下内容快照');

  // Case B: 用户在流式期间明确往上翻看历史 -> finishTurn 绝不拽回底部
  box.scrollHeight = 2000;
  box.scrollTop = 1500;
  box.dispatchEvent('scroll');
  // 用户手势上滑 800px（prevTop=1500 -> top=700）
  box.scrollTop = 700;
  box.dispatchEvent('scroll');

  renderer.startAssistantTurn();
  renderer.addAssistantText('新回复。\n\n尾巴');
  await h.settle(3);
  box.scrollHeight = 2400;
  renderer.finishTurn();
  assert.equal(box.scrollTop, 700, '用户已主动上翻时 finishTurn 绝不可拽回底部');
});

let sharedApp = null;

await t('2-4. onSessionIdle 与聚焦回归：同内容静默跳过整页重建，真差异照常补全', async () => {
  const h = createHarness();
  const messageUrls = [];
  let serverReplyText = '这是完整回复。';
  let serverExtraBlocks = [];

  h.setFetch(async (url) => {
    const raw = String(url);
    const p = raw.split('?')[0];
    if (p === '/api/web-auth/session') {
      return h.jsonRes({ authenticated: true, principal: { id: 'u1' } });
    }
    if (p === '/api/mobile/bootstrap') {
      return h.jsonRes({
        agents: [{ id: 'agent-1', name: 'Hana', isPrimary: true }],
        userName: 'qa',
        homeFolder: 'C:/work',
      });
    }
    if (p === '/api/sessions') return h.jsonRes([]);
    if (p === '/api/sessions/messages') {
      messageUrls.push(raw);
      return h.jsonRes({
        messages: [
          { id: '1', role: 'user', content: '你好', timestamp: '2026-11-30T09:00:00.000Z' },
          { id: '2', role: 'assistant', content: serverReplyText, timestamp: '2026-11-30T09:00:05.000Z' },
        ],
        blocks: serverExtraBlocks,
        hasMore: false,
      });
    }
    throw new Error('unexpected fetch: ' + raw);
  });

  const hana = await h.loadApp();
  const S = hana.S;
  await h.waitFor(() => S.currentAgent, 'boot');

  const session = {
    sessionId: 'sess-jump',
    path: 'C:/sessions/jump.jsonl',
    title: '防跳动测试',
    agentId: 'agent-1',
  };
  await hana.openSession(session);
  await h.waitFor(() => h.getEl('transcript').querySelectorAll('.turn').length === 2, '首屏两轮上屏');

  const ws = h.MockWebSocket.instances.at(-1);
  ws.open();
  await h.waitFor(() => S.wsReady, 'WS ready');

  // 发送第二问并经 WS 完整流完
  const box = h.getEl('transcript');
  serverReplyText = '第一段内容已说完。\n\n第二段尾巴也推全了。';
  // 先更新后端准备好的第三轮、第四轮历史
  h.setFetch(async (url) => {
    const raw = String(url);
    const p = raw.split('?')[0];
    if (p === '/api/sessions') return h.jsonRes([]);
    if (p === '/api/sessions/messages') {
      messageUrls.push(raw);
      return h.jsonRes({
        messages: [
          { id: '1', role: 'user', content: '你好', timestamp: '2026-11-30T09:00:00.000Z' },
          { id: '2', role: 'assistant', content: '这是完整回复。', timestamp: '2026-11-30T09:00:05.000Z' },
          { id: '3', role: 'user', content: '再问一句', timestamp: '2026-11-30T09:01:00.000Z' },
          { id: '4', role: 'assistant', content: serverReplyText, timestamp: '2026-11-30T09:01:05.000Z' },
        ],
        blocks: serverExtraBlocks,
        hasMore: false,
      });
    }
    throw new Error('unexpected fetch: ' + raw);
  });

  // 在前端通过用户轮 + WS 实时回复落屏
  ws.push({ type: 'status', isStreaming: true, sessionId: session.sessionId, sessionPath: session.path });
  // 通过 session_user_message + text_delta 让前端渲染出第 3、4 轮
  const existingFirstTurn = box.querySelectorAll('.turn')[0];
  ws.push({
    type: 'session_user_message',
    text: '再问一句',
    sessionId: session.sessionId,
    sessionPath: session.path,
  });
  ws.push({
    type: 'text_delta',
    text: '第一段内容已说完。\n\n',
    sessionId: session.sessionId,
    sessionPath: session.path,
  });
  ws.push({
    type: 'text_delta',
    text: '第二段尾巴也推全了。',
    sessionId: session.sessionId,
    sessionPath: session.path,
  });
  await h.settle(3);

  // 模拟用户从底部往上划看回复开头并停在 900（触发 scrollPin 脱钩）
  const syncCountBeforeIdle = messageUrls.length;
  box.scrollHeight = 1800;
  box.clientHeight = 600;
  box.scrollTop = 1200;
  box.dispatchEvent('scroll');
  box.scrollTop = 900;
  box.dispatchEvent('scroll');
  ws.push({ type: 'status', isStreaming: false, sessionId: session.sessionId, sessionPath: session.path });

  // 等待 400ms scheduleHistorySync 请求发出并完成
  await h.waitFor(() => messageUrls.length === syncCountBeforeIdle + 1, 'idle 后应发出 _nc 校验请求', 2000);
  await h.settle(6);

  assert.match(messageUrls.at(-1), /_nc=/, '静默同步仍走 _nc 绕过缓存');
  assert.equal(
    box.querySelectorAll('.turn')[0],
    existingFirstTurn,
    'WS 与历史尾轮一字不差时，不得清空重建 DOM，原 .turn 节点引用必须保留',
  );
  assert.equal(box.scrollTop, 900, '跳过整页替换时滚动位置必须零跳动');

  // 4. 聚焦回流同样命中同签名跳过重建
  const countBeforeFocus = messageUrls.length;
  h.fireWindow('focus');
  await h.waitFor(() => messageUrls.length === countBeforeFocus + 1, 'focus 后发起同步', 2000);
  await h.settle(6);
  assert.equal(box.querySelectorAll('.turn')[0], existingFirstTurn, '同签名聚焦回归仍跳过整页重建');

  // 3. 若后端历史真的比屏上多出文字，必须放行整页替换补全
  serverReplyText = '第一段内容已说完。\n\n第二段尾巴也推全了。补充：这是漏掉的最后一句。';
  const countBeforeDiff = messageUrls.length;
  h.fireWindow('focus');
  await h.waitFor(() => messageUrls.length === countBeforeDiff + 1, '有新增正文时发起同步', 2000);
  await h.waitFor(
    () => h.textOf(box).includes('这是漏掉的最后一句'),
    '历史正文确有新增内容时必须替换为权威历史',
    2000,
  );
  assert.notEqual(box.querySelectorAll('.turn')[0], existingFirstTurn, '真有内容差异时执行了整页替换');
  ws.close();
  sharedApp = { h, hana };
});

await t('8. session_output_receipt_required 与用户消息文案变化检测（无 userTextOf 遮蔽）', async () => {
  assert.ok(sharedApp, '前置 app 实例应已就绪');
  const { h, hana } = sharedApp;
  const messageUrls = [];
  let serverUserText = '你好';
  let serverReplyText = '完整回复内容。';

  h.setFetch(async (url) => {
    const raw = String(url);
    const p = raw.split('?')[0];
    if (p === '/api/sessions') return h.jsonRes([]);
    if (p === '/api/sessions/messages') {
      messageUrls.push(raw);
      return h.jsonRes({
        messages: [
          { id: '1', role: 'user', content: serverUserText, timestamp: '2026-11-30T09:00:00.000Z' },
          { id: '2', role: 'assistant', content: serverReplyText, timestamp: '2026-11-30T09:00:05.000Z' },
        ],
        blocks: [],
        hasMore: false,
      });
    }
    throw new Error('unexpected fetch: ' + raw);
  });

  const session = { path: 'C:/work/s-receipt.jsonl', sessionId: 's-receipt', namespace: 'home', agentId: 'agent-1' };
  await hana.openSession(session);
  await h.waitFor(() => h.getEl('transcript').querySelectorAll('.turn').length === 2, '首屏两轮上屏', 2000);
  const ws = h.MockWebSocket.instances.at(-1);
  ws.open();
  await h.waitFor(() => hana.S.wsReady, 'WS ready', 2000);

  const box = h.getEl('transcript');
  const firstTurnRef = box.querySelectorAll('.turn')[0];
  assert.ok(firstTurnRef, '首屏会话应已上屏');

  // 触发 session_output_receipt_required 时内容一致 → 跳过整页重建
  const countBeforeReceipt = messageUrls.length;
  ws.push({ type: 'error', code: 'session_output_receipt_required', sessionId: session.sessionId, sessionPath: session.path });
  await h.waitFor(() => messageUrls.length === countBeforeReceipt + 1, 'receipt_required 触发历史校验', 2000);
  await h.settle(6);
  assert.equal(box.querySelectorAll('.turn')[0], firstTurnRef, '同内容 receipt_required 不得整页销毁重建');

  // 只修改用户消息文本时，computePageSignature / canSkipSilentSyncReplace 必须识别到变化并放行替换
  serverUserText = '你好（已编辑用户文案）';
  const countBeforeUserDiff = messageUrls.length;
  h.fireWindow('focus');
  await h.waitFor(() => messageUrls.length === countBeforeUserDiff + 1, '用户消息变动触发 focus 校验', 2000);
  await h.waitFor(() => h.textOf(box).includes('已编辑用户文案'), '用户消息变化必须触发整页替换', 2000);
  assert.notEqual(box.querySelectorAll('.turn')[0], firstTurnRef, '用户消息变化后应更新 DOM');
  ws.close();
});

await t('9. 带技能消息回复结束后静默同步：宿主 [Use skill: ...] 前缀命中跳过重绘且零假气泡', async () => {
  assert.ok(sharedApp, '前置 app 实例应已就绪');
  const { h, hana } = sharedApp;
  const messageUrls = [];
  let serverHistory = [
    { id: '1', role: 'user', content: '上一轮', timestamp: '2026-12-05T14:00:00.000Z' },
    { id: '2', role: 'assistant', content: '上一轮回复', timestamp: '2026-12-05T14:00:05.000Z' },
  ];

  h.setFetch(async (url) => {
    const raw = String(url);
    const p = raw.split('?')[0];
    if (p === '/api/sessions') return h.jsonRes([]);
    if (p === '/api/skills') {
      return h.jsonRes({
        skills: [{ name: 'summary', description: '总结', enabled: true, active: true, hidden: false, shadowed: false }],
      });
    }
    if (p === '/api/sessions/messages') {
      messageUrls.push(raw);
      return h.jsonRes({ messages: serverHistory, blocks: [], hasMore: false });
    }
    throw new Error('unexpected fetch: ' + raw);
  });

  const session = { path: 'C:/work/s-skill-sync.jsonl', sessionId: 's-skill-sync', namespace: 'home', agentId: 'agent-1' };
  await hana.openSession(session);
  await h.waitFor(() => h.getEl('transcript').querySelectorAll('.turn').length === 2, '首屏两轮上屏', 2000);
  const ws = h.MockWebSocket.instances.at(-1);
  ws.open();
  await h.waitFor(() => hana.S.wsReady, 'WS ready', 2000);

  // 通过技能按钮选择 summary 并发送消息
  h.getEl('btnSkills').dispatchEvent('click');
  await h.waitFor(() => h.allNodes.some((n) => n && n.id === 'skillPicker' && n.hidden === false), '技能面板打开', 2000);
  const panel = h.allNodes.find((n) => n && n.id === 'skillPicker');
  await h.waitFor(() => h.findAll(panel, '.skill-picker-item').length > 0, '技能列表就绪', 2000);
  h.findAll(panel, '.skill-picker-item')[0].dispatchEvent('click');
  await h.settle(2);

  h.getEl('input').value = '帮我写本周实验总结';
  h.getEl('input').dispatchEvent({ type: 'input' });
  await hana.sendMessage();
  await h.settle(3);

  const box = h.getEl('transcript');
  const firstTurnRef = box.querySelectorAll('.turn')[0];
  assert.deepEqual(
    box.querySelectorAll('.user-skill-chip-name').map((n) => h.textOf(n).trim()),
    ['summary'],
    '发送当下应渲染技能胶囊',
  );

  // 宿主落盘带 [Use skill: summary] 前缀，同时经 WS 推完助手回复
  serverHistory = [
    ...serverHistory,
    { id: '3', role: 'user', content: '[Use skill: summary]\n帮我写本周实验总结', timestamp: '2026-12-05T14:03:00.000Z' },
    { id: '4', role: 'assistant', content: '本周实验工作总结已完成。', timestamp: '2026-12-05T14:04:00.000Z' },
  ];
  ws.push({ type: 'status', isStreaming: true, sessionId: session.sessionId, sessionPath: session.path });
  ws.push({ type: 'text_delta', text: '本周实验工作总结已完成。', sessionId: session.sessionId, sessionPath: session.path });
  await h.settle(3);

  const countBeforeIdle = messageUrls.length;
  ws.push({ type: 'status', isStreaming: false, sessionId: session.sessionId, sessionPath: session.path });
  await h.waitFor(() => messageUrls.length === countBeforeIdle + 1, 'idle 静默同步发出', 2000);
  await h.settle(6);

  assert.equal(box.querySelectorAll('.turn')[0], firstTurnRef, '带技能消息回复结束后静默同步应跳过 DOM 整页重建');
  assert.equal(box.querySelectorAll('.turn.user').length, 2, '绝不得在模型回复后再多出重复用户气泡');
  assert.equal(box.querySelectorAll('.turn').at(-1).classList.contains('assistant'), true, '末尾轮必须保持为助手回复');
  ws.close();
});

await t('5. CSS 末尾六轮保持常规布局且 bottomSettler 监听末尾 .turn', () => {
  const css = fs.readFileSync(path.join(repoRoot, 'web', 'style.css'), 'utf8');
  assert.match(css, /#transcript\s+\.turn:not\(\.streaming\):not\(:has\(iframe\)\)\s*\{[\s\S]*content-visibility:\s*auto/);
  assert.match(css, /#transcript\.transcript\s+\.turn:nth-last-child\(-n\+6\)\s*\{[\s\S]*content-visibility:\s*visible/);

  const h = createHarness({ debug: false });
  const box = h.getEl('transcript');
  for (let i = 0; i < 10; i += 1) {
    const turn = h.makeNode('div', '');
    turn.className = 'turn assistant';
    box.appendChild(turn);
  }
  const observed = [];
  class MockRO {
    observe(target) { observed.push(target); }
    disconnect() {}
  }
  let scrollCalls = 0;
  const settler = createInitialBottomSettler({
    container: box,
    scrollToBottom: () => { scrollCalls += 1; },
    ResizeObserverCtor: MockRO,
    raf: (fn) => fn(),
  });
  settler.arm();
  const turns = box.querySelectorAll('.turn');
  assert.equal(observed.length, 8, '应只监听末尾最多 8 条 .turn');
  assert.equal(observed[0], turns[2]);
  assert.equal(observed[7], turns[9]);
  assert.equal(scrollCalls, 1, 'arm() 应在首帧触发一次异步补滚检查');
  settler.disarm();
});

await t('6. chat-panel 异步公式水合：有水合结果时非强制调用 scrollToBottom()', async () => {
  const h = createHarness({ debug: false });
  const box = h.getEl('transcript');
  box.scrollHeight = 1200;
  box.clientHeight = 600;
  box.scrollTop = 600;

  let scrollCalls = 0;
  let forceFlags = [];
  const fakeRenderer = {
    scrollToBottom(force) {
      scrollCalls += 1;
      forceFlags.push(Boolean(force));
    },
    container: () => box,
    setViewMode: () => 'serene',
    findTurnByText: () => null,
  };
  let capturedOnBlocks = null;
  createChatPanel({
    document: h.doc,
    getElement: (id) => h.getEl(id),
    copyText: async () => ({ ok: true }),
    rendererState: {},
    appState: { session: null },
    cardController: null,
    fileUrls: () => ({}),
    avatars: { paint: () => {}, agentUrlById: () => null, userUrl: () => null },
    flash: () => {},
    onBusyChange: () => {},
    formatSereneSummary: () => '',
    renderSubagent: () => false,
    openImageViewer: () => {},
    createRenderer(opts) {
      capturedOnBlocks = opts.onBlocksRendered;
      return fakeRenderer;
    },
  });

  const turnNode = h.makeNode('div', '');
  const mathNode = h.makeNode('div', '');
  mathNode.className = 'md-math-block';
  mathNode.setAttribute('data-math-display', 'block');
  mathNode.setAttribute('data-math-src', 'E=mc^2');
  turnNode.appendChild(mathNode);
  box.appendChild(turnNode);

  // 为极简桩补上 [data-math-src] 查询，实测异步 KaTeX 水合完成后的非强制补滚
  const origQsa = turnNode.querySelectorAll.bind(turnNode);
  turnNode.querySelectorAll = (sel) => (sel === '[data-math-src]' ? [mathNode] : origQsa(sel));

  assert.equal(typeof capturedOnBlocks, 'function');
  capturedOnBlocks(turnNode);
  await h.waitFor(() => scrollCalls === 1, '异步公式水合完成后应触发非强制补滚', 2000);
  assert.deepEqual(forceFlags, [false], '公式水合补滚必须是非强制的（不拽走已上翻的用户）');
});

await t('7. showPending→clearPending→startAssistantTurn→startThinking→快速正文→finishTurn 全程保持贴底', async () => {
  const h = createHarness({ debug: false });
  const box = h.getEl('transcript');
  box.scrollHeight = 1400;
  box.clientHeight = 600;
  box.scrollTop = 800;

  const renderer = createChatRenderer({
    state: { session: null, agentName: 'Hana', replaying: false },
    getElement: (id) => h.getEl(id),
    getHistoryView: () => null,
    paintAvatar: () => {},
    agentAvatarUrlById: () => null,
    userAvatarUrl: () => null,
  });

  // 模拟发出消息后进占位、占位转思考、快速增量吐字后结束
  renderer.showPending();
  box.scrollHeight = 1520;
  box.scrollTop = 1520;
  // 模拟上一拍 scrollHeight 先涨了一截，pinNow 的异步 scroll 才到
  box.scrollHeight = 1750;
  box.dispatchEvent('scroll');
  assert.equal(renderer.isPinned(), true, 'pinTarget 处的异步 scroll 不可导致流式前脱钩');

  renderer.clearPending();
  box.scrollHeight = 1500;
  box.scrollTop = 900;
  box.dispatchEvent('scroll');
  assert.equal(renderer.isPinned(), true, 'clearPending 缩容不得脱钩');

  renderer.startAssistantTurn();
  renderer.startThinking();
  box.scrollHeight = 1620;
  renderer.addThinking('思考推导中');
  box.scrollHeight = 1780;
  renderer.addAssistantText('胡克定律公式为 $F = -kx$，');
  renderer.addAssistantText('其中 $k$ 为劲度系数，$x$ 为形变量。');
  await h.settle(3);
  box.scrollHeight = 1960;
  renderer.finishTurn();

  assert.equal(renderer.isPinned(), true, '整轮结束后仍保持贴底意图');
  assert.equal(box.scrollTop, 1960, 'finishTurn 后 scrollTop 应贴到最新回复底部');
});


/* =========================================================================
 * 10. 流式多步工具调用自动拆段（版块 3）
 *
 * 真机现象：工具/思考/卡片隔断后，后续正文继续拼进同一个 state.streamingRaw，
 * 最后变成一整面文字墙；同时每个旧段落都挂着流式光标。
 * ========================================================================= */

function bootRendererForSegments() {
  const h = createHarness({ debug: false });
  const box = h.getEl('transcript');
  box.scrollHeight = 1000;
  box.clientHeight = 500;
  box.scrollTop = 500;
  const renderer = createChatRenderer({
    state: { session: null, agentName: 'Hana', replaying: false },
    getElement: (id) => h.getEl(id),
    getHistoryView: () => null,
    paintAvatar: () => {},
    agentAvatarUrlById: () => null,
    userAvatarUrl: () => null,
  });
  return { h, box, renderer };
}

const streamingSegs = (box) => box.querySelectorAll('.is-streaming-seg');

await t('10. text → tool → text → tool → text：拆成 3 个独立段落，仅活跃段带光标', () => {
  const { box, renderer } = bootRendererForSegments();

  renderer.startAssistantTurn();
  renderer.addAssistantText('第一段');
  assert.equal(box.querySelectorAll('.turn-assistant-text').length, 1);
  assert.equal(streamingSegs(box).length, 1, '正在吐字的段落应带光标标记');

  renderer.addTool('Read', undefined, '运行中', 'call-1');
  assert.equal(streamingSegs(box).length, 0, '工具运行期间不允许任何段落挂残留光标');
  renderer.finishTool('call-1', true);

  renderer.addAssistantText('第二段');
  assert.equal(box.querySelectorAll('.turn-assistant-text').length, 2, '工具隔断后应另起一段');
  assert.equal(streamingSegs(box).length, 1, '只有第二个活跃段带光标');

  renderer.addTool('Bash', undefined, '运行中', 'call-2');
  assert.equal(streamingSegs(box).length, 0);
  renderer.finishTool('call-2', true);

  renderer.addAssistantText('第三段');
  assert.equal(box.querySelectorAll('.turn-assistant-text').length, 3, '第二个工具隔断后应再另起一段');
  renderer.finishTurn();

  const segs = box.querySelectorAll('.turn-assistant-text');
  assert.equal(segs.length, 3, '整轮结束后仍应是 3 个独立段落');
  const texts = segs.map((node) => String(node.textContent).replace(/\s+/g, ''));
  assert.deepEqual(texts, ['第一段', '第二段', '第三段'], '每段内容不得互相粘连');
  assert.equal(streamingSegs(box).length, 0, 'finishTurn 后所有段落都不能再带光标');
  assert.equal(segs[0].querySelector('.md-stream-stable'), null, '已封口的段落必须已 finalize 解包');
  assert.equal(segs[0].querySelector('.md-stream-tail'), null, '已封口的段落必须已 finalize 解包');

  const snap = renderer.lastFinishedTurnSnapshot();
  assert.ok(snap, 'finishTurn 应留下快照');
  assert.equal(snap.text, '第一段第二段第三段', '快照必须仍由三段原文完整拼出（与静默同步同一口径）');
});

await t('11. 末段工具后没有新正文：快照仍由已封口段落完整拼出', () => {
  const { box, renderer } = bootRendererForSegments();

  renderer.startAssistantTurn();
  renderer.addAssistantText('前半句');
  renderer.addTool('Read', undefined, '运行中', 'call-a');
  renderer.finishTool('call-a', true);
  renderer.addAssistantText('后半句');
  renderer.addTool('Bash', undefined, '运行中', 'call-b');
  // 工具结束后直接整轮收尾：没有第三段正文。
  renderer.finishTurn();

  const snap = renderer.lastFinishedTurnSnapshot();
  assert.ok(snap, 'finishTurn 应留下快照');
  assert.equal(snap.text, '前半句后半句', '最后一段工具后无正文时，快照也必须取到已封口的全部原文');
  assert.equal(box.querySelectorAll('.turn-assistant-text').length, 2, '只有两段正文');
});

await t('12. 思考隔断同样拆段：段A / 思考 / 段B 不合并', () => {
  const { box, renderer } = bootRendererForSegments();

  renderer.startAssistantTurn();
  renderer.addAssistantText('段A');
  renderer.addThinking('想一下');
  assert.equal(streamingSegs(box).length, 0, '思考开始时旧段落的光标必须摘掉');
  renderer.addAssistantText('段B');
  assert.equal(box.querySelectorAll('.turn-assistant-text').length, 2, '思考隔断后应另起一段');
  assert.equal(streamingSegs(box).length, 1);
  renderer.finishTurn();

  const texts = box.querySelectorAll('.turn-assistant-text')
    .map((node) => String(node.textContent).replace(/\s+/g, ''));
  assert.deepEqual(texts, ['段A', '段B']);
});

await t('13. 连续纯 text_delta 无隔断：仍合并在同一个段落里（增量复用零回归）', () => {
  const { box, renderer } = bootRendererForSegments();

  renderer.startAssistantTurn();
  renderer.addAssistantText('甲');
  renderer.addAssistantText('乙');
  renderer.finishTurn();

  const segs = box.querySelectorAll('.turn-assistant-text');
  assert.equal(segs.length, 1, '纯连续流式必须保持单节点增量复用');
  assert.equal(String(segs[0].textContent).replace(/\s+/g, ''), '甲乙');
  assert.equal(renderer.lastFinishedTurnSnapshot().text, '甲乙');
});


if (bad > 0) {
  console.error(`\nFAILED: ${bad} test(s) failed.`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
