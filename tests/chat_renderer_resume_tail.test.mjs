/* tests/chat_renderer_resume_tail.test.mjs — 首屏历史尾部按权威续流身份恢复
 *
 * 背景（父级已核实的宿主协议，见 tests/artifacts/serene-process-investigation/probe-report.md）：
 *   - 宿主每次模型步都换 streamId、保留 requestId 并递增 modelStep，普通 stream_resume
 *     只回当前模型步的缓存事件；
 *   - 历史消息 DTO 顶层带 turnInputEntryId，正文在 content、思考在 thinking 字符串、
 *     调用在 toolCalls 数组；
 *   - 冷开路径是「先取历史、再 connect」，历史页边界会清掉活动轮指针。
 *
 * 于是同一个逻辑回复被拆成两条气泡：历史里 4 个已完成 step 合成一条「已完成」，
 * 续流的第 5 个 step 因为 hasTurn()===false 另起一条「正在进行」。
 *
 * 本用例钉住唯一契约：renderer.resumeHistoryTail({turnInputEntryId, modelStep, checkpoint})
 * 只在「身份明确 + 模型步>1 + 非请求级 checkpoint + 当前无活动轮 + 候选仍挂载」时把首屏
 * 历史尾部恢复成活动轮；其余一律 false，不猜、不合并。
 *
 * 装配与 tests/turn_segment.test.mjs 同构：真 renderer + 真 router + 真 streamState +
 * app_harness 的假 DOM，renderer / router 都不 mock。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';
import { createChatRenderer } from '../web/chat-renderer.js';
import { createEventRouter } from '../web/event-router.js';
import { createHistoryPaginationView } from '../web/history-pagination-view.js';
import { createStreamState } from '../web/stream-state.js';
import { sereneSummary } from '../web/turn-summary.js';

let bad = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

/* 节点身份一律用 ===：假 DOM 的节点互相指向、环很大，deepEqual 失败时会把整棵树
   inspect 一遍，断言没命中就变成挂死。 */
const same = (a, b) => a === b;
/** 断言用的紧凑文本：假 DOM 的兄弟文本之间会补空格。 */
const flat = (node) => String(node?.textContent ?? '').replace(/\s+/g, '');

const SESSION = { sessionId: 's-tail', path: 'C:/sessions/tail' };
const INPUT_ID = 'input-current';

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

function boot() {
  const h = createHarness({ debug: false });
  const transcript = h.getEl('transcript');
  transcript.innerHTML = '';

  const state = {
    session: { sessionId: SESSION.sessionId, path: SESSION.path },
    agentName: '小鲸鱼',
    userName: '你',
    // 实时轮指针（与 clearLiveTurn 同一组）
    turn: null,
    turnBody: null,
    turnFootEl: null,
    turnMeta: null,
    thinkAt: 0,
    textEl: null,
    streamingRaw: '',
    moodEl: null,
    moodRaw: '',
    replaying: false,
    busy: false,
    turnStart: 0,
    firstTokenMs: 0,
    charCount: 0,
    speed: 0,
  };

  const historyView = createHistoryPaginationView({
    document: h.doc,
    container: transcript,
    onLoadOlder: () => {},
  });

  const ends = [];
  const busyCalls = [];

  const renderer = createChatRenderer({
    state,
    getElement: (id) => h.getEl(id),
    getHistoryView: () => historyView,
    cardController: { render: () => h.makeNode('div') },
    fileUrls: { forFile: async () => ({ readUrl: null, downloadUrl: null }) },
    paintAvatar: () => {},
    agentAvatarUrlById: () => '',
    userAvatarUrl: () => '',
    flash: () => {},
    onBusyChange: () => {},
    formatSereneSummary: sereneSummary,
  });
  renderer.setViewMode('serene');

  const router = createEventRouter({
    state,
    getElement: (id) => h.getEl(id),
    renderer,
    sockets: { requestContextUsage() {} },
    cardBridge: null,
    streamState: createStreamState(),
    flash: () => {},
    setBusy: (busy) => busyCalls.push(Boolean(busy)),
    loadSessions: async () => {},
    loadHistory: async () => {},
    chatSubtitle: () => '',
    onTurnEnd: (info) => ends.push(info),
    debug: false,
  });

  const assistantTurns = () => transcript
    .querySelectorAll('.turn')
    .filter((node) => node.classList.contains('assistant') && !node.classList.contains('pending-tip'));
  const metas = () => transcript.querySelectorAll('.turn-meta');
  const summaryOf = (turn) => {
    const meta = turn.querySelector('.turn-meta');
    if (!meta || meta.hidden) return '';
    // 沉静摘要行现在是「步骤 label + 累计 counts」两段：计数断言一律读 counts，
    // 不去猜整行文本（label 只在活跃轮出现，不代表数值）.经典/旧结构没这个节点时退回整行。
    const counts = meta.querySelector('.meta-summary-counts');
    if (counts) return counts.textContent;
    const s = meta.querySelector('summary');
    return s ? s.textContent : '';
  };

  return {
    h,
    state,
    renderer,
    historyView,
    transcript,
    ends,
    busyCalls,
    send: (ev) => router.handleEvent(ev),
    assistantTurns,
    metas,
    summaryOf,
  };
}

/** 宿主 canonical 平级 DTO：role/content/thinking/toolCalls/turnInputEntryId 全在顶层。 */
function canonical({ id, text = '', thinking = '', tools = [], inputId = INPUT_ID, timestamp = '2026-12-01T07:10:00.000Z' }) {
  return {
    id,
    role: 'assistant',
    content: text,
    thinking,
    toolCalls: tools.map((tool) => ({ name: tool.name, input: tool.input || {} })),
    turnInputEntryId: inputId,
    timestamp,
  };
}

/** 同一逻辑回复的 4 个已完成 step：4 段非空思考、5 次调用。 */
function canonicalTail(inputId = INPUT_ID) {
  return [
    { id: 10, role: 'user', content: '帮我把这个服务部署一下', timestamp: '2026-12-01T07:09:00.000Z' },
    canonical({ id: 11, text: '先看目录', thinking: '第一段思考', tools: [{ name: 'ls', input: { path: '.' } }], inputId }),
    canonical({ id: 12, text: '确认构建', thinking: '第二段思考', tools: [{ name: 'read', input: { file_path: 'package.json' } }], inputId }),
    canonical({
      id: 13,
      text: '检查测试',
      thinking: '第三段思考',
      tools: [{ name: 'grep', input: { pattern: 'run-all' } }, { name: 'read', input: { file_path: 'scripts/run-all-tests.mjs' } }],
      inputId,
    }),
    canonical({ id: 14, text: '改配置', thinking: '第四段思考', tools: [{ name: 'edit', input: { file_path: 'package.json' } }], inputId }),
  ];
}

/** 按 controller 的顺序回放一页历史：begin → renderEntry* → end。 */
function renderHistory(c, entries = canonicalTail()) {
  c.renderer.beginHistoryPage();
  let count = 0;
  for (const entry of entries) {
    if (c.renderer.renderEntry(entry)) count += 1;
  }
  c.renderer.endHistoryPage();
  return count;
}

/** 当前模型步的缓存帧（宿主：只含本 step 的事件 + 权威身份）。 */
function stepResume({
  inputId = INPUT_ID,
  modelStep = 5,
  runtimeIsStreaming = true,
  checkpoint,
  thinking = '第五段思考',
  events,
} = {}) {
  const envelope = {
    type: 'stream_resume',
    sessionId: SESSION.sessionId,
    sessionPath: SESSION.path,
    streamId: 'st-step-current',
    requestId: 'req-1',
    turnInputEntryId: inputId,
    runtimeIsStreaming,
    events: events || [
      { seq: 1, event: { type: 'thinking_start', streamId: 'st-step-current' } },
      { seq: 2, event: { type: 'thinking_delta', delta: thinking, streamId: 'st-step-current' } },
      { seq: 3, event: { type: 'thinking_end', streamId: 'st-step-current' } },
      { seq: 4, event: { type: 'stream_turn_end', streamId: 'st-step-current' } },
    ],
  };
  if (modelStep !== undefined) envelope.modelStep = modelStep;
  if (inputId === undefined) delete envelope.turnInputEntryId;
  if (checkpoint !== undefined) envelope.checkpoint = checkpoint;
  return envelope;
}

/* ------------------------------------------------------------------ */
/* 1. 主用例：canonical 平级 DTO + 同一身份续流                          */
/* ------------------------------------------------------------------ */

t('canonical 平级 DTO：历史 4 思考/5 操作 + 同身份续流 → 仍是同一轮，累计 5 思考', () => {
  const c = boot();
  renderHistory(c);

  // 历史页结束：本页历史轮不是活动轮。
  assert.equal(c.assistantTurns().length, 1, `历史应合成 1 条助手气泡，实际 ${c.assistantTurns().length}`);
  assert.equal(c.metas().length, 1, `历史应只有 1 个过程行，实际 ${c.metas().length}`);
  assert.equal(c.renderer.hasTurn(), false, '历史页结束后不能再有活动轮');
  const histTurn = c.assistantTurns()[0];
  const histSummary = c.summaryOf(histTurn);
  assert.equal(histSummary, '4 次思考 · 5 项操作', `历史摘要异常：${histSummary}`);
  const histTexts = histTurn.querySelectorAll('.turn-assistant-text')
    .map((node) => ({ node, text: flat(node) }));

  // 续流：同一 turnInputEntryId、modelStep 5、runtime true。
  c.send(stepResume());

  assert.equal(c.assistantTurns().length, 1, `续流必须续进原历史轮，实际出现 ${c.assistantTurns().length} 条助手气泡`);
  assert.equal(c.metas().length, 1, `整个过程只能有 1 个过程行，实际 ${c.metas().length}`);
  assert.ok(same(c.assistantTurns()[0], histTurn), 'DOM 上必须还是原来那一条历史轮，不能新建节点');
  const liveSummary = c.summaryOf(histTurn);
  assert.equal(liveSummary, '5 次思考 · 5 项操作 · 正在进行', `恢复后的摘要异常：${liveSummary}`);
  assert.equal(c.ends.length, 0, `本轮还没结束，不能发完成通知，实际 ${c.ends.length} 次`);

  // 原历史正文节点与文本一字未变。
  const afterTexts = histTurn.querySelectorAll('.turn-assistant-text');
  for (const { node, text } of histTexts) {
    assert.ok(afterTexts.some((n) => same(n, node)), `原历史正文节点被搬走了：${text}`);
    assert.equal(flat(node), text, '原历史正文文本被改写');
  }

  // 当前步正文另起段。
  c.send({ type: 'text_delta', delta: '现在开始写补丁', sessionId: SESSION.sessionId, streamId: 'st-step-current' });
  c.h.settleSync ? c.h.settleSync() : null;
  const textNodes = histTurn.querySelectorAll('.turn-assistant-text');
  assert.equal(textNodes.length, histTexts.length + 1, `当前正文要另起一段节点，实际 ${textNodes.length} 个正文节点`);
  const newest = textNodes[textNodes.length - 1];
  assert.ok(flat(newest).includes('现在开始写补丁'), `新正文节点内容异常：${flat(newest)}`);
  for (const { node, text } of histTexts) {
    assert.equal(flat(node), text, '新正文不能改写历史正文节点');
  }

  // 收尾：完整正文快照包含恢复进来的历史正文。
  c.send({ type: 'status', isStreaming: false, sessionId: SESSION.sessionId });
  assert.equal(c.assistantTurns().length, 1, '收尾不该新建气泡');
  assert.equal(c.summaryOf(histTurn), '5 次思考 · 5 项操作', `收尾摘要异常：${c.summaryOf(histTurn)}`);
  assert.equal(c.ends.length, 1, `整轮结束只应通知 1 次，实际 ${c.ends.length}`);
  const snapshot = c.renderer.lastFinishedTurnSnapshot();
  assert.ok(snapshot, '收尾快照应当存在');
  assert.ok(snapshot.text.includes('先看目录'), `收尾快照必须包含已恢复的历史正文，实际：${snapshot.text}`);
  assert.ok(snapshot.text.includes('现在开始写补丁'), `收尾快照必须包含当前正文，实际：${snapshot.text}`);
});

t('恢复成功会锁存 status:true 去重：随后再来 status:true 不能把这一轮收掉', () => {
  const c = boot();
  renderHistory(c);
  c.send(stepResume());
  c.send({ type: 'status', isStreaming: true, sessionId: SESSION.sessionId });
  assert.equal(c.assistantTurns().length, 1, 'status:true 不应把已恢复的一轮撕成两条');
  assert.equal(c.ends.length, 0, 'status:true 不是整轮结束');
  c.send({ type: 'status', isStreaming: false, sessionId: SESSION.sessionId });
  assert.equal(c.ends.length, 1, '整轮结束只通知一次');
});

/* ------------------------------------------------------------------ */
/* 2. legacy 嵌套形状（entry.message）                                  */
/* ------------------------------------------------------------------ */

t('legacy 嵌套：turnInputEntryId 在 entry.message 上也能恢复', () => {
  const c = boot();
  const legacy = [
    {
      id: 20,
      message: { role: 'user', content: '开始吧', turnInputEntryId: 'input-legacy' },
      timestamp: '2026-12-01T07:20:00.000Z',
    },
    {
      id: 21,
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '看一看' },
          { type: 'toolCall', name: 'ls', input: { path: '.' } },
          { type: 'text', text: '看完了' },
        ],
        turnInputEntryId: 'input-legacy',
      },
      timestamp: '2026-12-01T07:21:00.000Z',
    },
  ];
  renderHistory(c, legacy);
  const histTurn = c.assistantTurns()[0];
  assert.equal(c.summaryOf(histTurn), '1 次思考 · 1 项操作', `历史摘要异常：${c.summaryOf(histTurn)}`);

  c.send(stepResume({ inputId: 'input-legacy', modelStep: 3, thinking: '继续看' }));

  assert.equal(c.assistantTurns().length, 1, `嵌套形状也只有一个历史轮，实际 ${c.assistantTurns().length}`);
  assert.ok(same(c.assistantTurns()[0], histTurn), '恢复的必须是原历史节点');
  assert.equal(c.summaryOf(histTurn), '2 次思考 · 1 项操作 · 正在进行', `恢复后摘要异常：${c.summaryOf(histTurn)}`);
});

/* ------------------------------------------------------------------ */
/* 3. 同一帧重复到达不重复计数                                          */
/* ------------------------------------------------------------------ */

t('同一 resume 到达两次：仍 1 轮 5 思考，不重复计数', () => {
  const c = boot();
  renderHistory(c);
  const histTurn = c.assistantTurns()[0];

  c.send(stepResume());
  const afterFirst = c.summaryOf(histTurn);
  c.send(stepResume());

  assert.equal(c.assistantTurns().length, 1, `重复帧不能新建气泡，实际 ${c.assistantTurns().length}`);
  assert.equal(c.summaryOf(histTurn), afterFirst, `重复帧不能重复计数：${afterFirst} → ${c.summaryOf(histTurn)}`);
  assert.equal(c.summaryOf(histTurn), '5 次思考 · 5 项操作 · 正在进行', `摘要异常：${c.summaryOf(histTurn)}`);
});

/* ------------------------------------------------------------------ */
/* 4. API 守卫：不明确就一律 false（不猜、不建轮）                       */
/* ------------------------------------------------------------------ */

t('resumeHistoryTail 守卫：缺身份 / 步数 / checkpoint / 不一致一律 false', () => {
  const c = boot();
  renderHistory(c);
  const api = c.renderer.resumeHistoryTail;
  assert.equal(typeof api, 'function', '渲染器必须导出 resumeHistoryTail');

  const cases = [
    ['空对象', {}],
    ['缺 ID', { modelStep: 5 }],
    ['ID 为空串', { turnInputEntryId: '', modelStep: 5 }],
    ['ID 为空白', { turnInputEntryId: '   ', modelStep: 5 }],
    ['ID 非字符串', { turnInputEntryId: 42, modelStep: 5 }],
    ['ID 不一致', { turnInputEntryId: 'input-other', modelStep: 5 }],
    ['缺 modelStep', { turnInputEntryId: INPUT_ID }],
    ['modelStep=1', { turnInputEntryId: INPUT_ID, modelStep: 1 }],
    ['modelStep=0', { turnInputEntryId: INPUT_ID, modelStep: 0 }],
    ['modelStep=2.5', { turnInputEntryId: INPUT_ID, modelStep: 2.5 }],
    ['modelStep 为字符串', { turnInputEntryId: INPUT_ID, modelStep: '5' }],
    ['checkpoint:true', { turnInputEntryId: INPUT_ID, modelStep: 5, checkpoint: true }],
  ];
  for (const [label, args] of cases) {
    assert.equal(api(args), false, `${label} 不该恢复`);
    assert.equal(c.renderer.hasTurn(), false, `${label} 不该把历史轮变成活动轮`);
  }
  assert.equal(c.assistantTurns().length, 1, '守卫失败时不能多出气泡');

  // 已定契约：只有顶层 checkpoint===true 代表请求级；false / 缺失都放行。
  assert.equal(api({ turnInputEntryId: INPUT_ID, modelStep: 5, checkpoint: false }), true, 'checkpoint:false 应允许恢复');
  assert.equal(c.renderer.hasTurn(), true, '恢复成功后必须成为活动轮');

  // 单次使用：恢复过一次就不再对同一帧生效。
  assert.equal(api({ turnInputEntryId: INPUT_ID, modelStep: 5 }), false, '候选必须单次使用');
});

t('历史身份与续流身份不一致：不恢复，另起一轮（缺 ID 不猜）', () => {
  const c = boot();
  renderHistory(c, canonicalTail('input-old'));
  c.send(stepResume({ inputId: INPUT_ID, modelStep: 5 }));
  assert.equal(c.assistantTurns().length, 2, `身份不一致必须另起一轮，实际 ${c.assistantTurns().length} 条`);
  const first = c.summaryOf(c.assistantTurns()[0]);
  assert.equal(first, '4 次思考 · 5 项操作', `历史轮不能被改写：${first}`);
});

t('历史完全没有 turnInputEntryId：不恢复', () => {
  const c = boot();
  const entries = canonicalTail().map((entry) => {
    const copy = { ...entry };
    delete copy.turnInputEntryId;
    return copy;
  });
  renderHistory(c, entries);
  c.send(stepResume());
  assert.equal(c.assistantTurns().length, 2, `没有权威身份时不能猜，实际 ${c.assistantTurns().length} 条`);
});

t('runtimeIsStreaming:false：router 不调用恢复，照旧收尾', () => {
  const c = boot();
  renderHistory(c);
  c.send(stepResume({ runtimeIsStreaming: false }));
  assert.equal(c.assistantTurns().length, 2, `runtime false 不该恢复，实际 ${c.assistantTurns().length} 条`);
  assert.equal(c.renderer.hasTurn(), false, 'runtime false 应把本轮收掉');
  assert.equal(c.ends.length, 1, `权威空闲应通知一次，实际 ${c.ends.length}`);
});

t('runtimeIsStreaming 缺失：router 不调用恢复', () => {
  const c = boot();
  renderHistory(c);
  const frame = stepResume();
  delete frame.runtimeIsStreaming;
  c.send(frame);
  assert.equal(c.assistantTurns().length, 2, `缺运行态时不能猜，实际 ${c.assistantTurns().length} 条`);
});

/* ------------------------------------------------------------------ */
/* 5. 失效边界：用户消息 / 新活动轮 / 重置 / prepend                     */
/* ------------------------------------------------------------------ */

t('尾部之后又追加了用户消息：旧候选失效，不复活', () => {
  const c = boot();
  renderHistory(c);
  c.renderer.appendUser('再跑一次测试', [], [], Date.now());
  c.send(stepResume());
  assert.equal(c.assistantTurns().length, 2, `用户消息之后不能复活旧候选，实际 ${c.assistantTurns().length} 条`);
});

t('尾部之后已经开了新活动轮：不把历史轮抢回来', () => {
  const c = boot();
  renderHistory(c);
  c.renderer.startAssistantTurn();
  c.renderer.addThinking('新一轮思考');
  const live = c.state.turn;
  c.send(stepResume());
  assert.ok(same(c.state.turn, live), '活动轮不能被历史尾部顶掉');
  assert.equal(c.assistantTurns().length, 2, `应保持历史 + 新轮两条，实际 ${c.assistantTurns().length} 条`);
});

t('导航重置之后：旧候选不能复活', () => {
  const c = boot();
  renderHistory(c);
  c.renderer.resetTurnState();
  c.send(stepResume());
  assert.equal(c.assistantTurns().length, 2, `重置之后不能复活旧候选，实际 ${c.assistantTurns().length} 条`);
});

t('无活轮的权威 idle（finishIdleWithoutTurn）：也作废旧候选', () => {
  const c = boot();
  renderHistory(c);
  assert.equal(c.renderer.hasTurn(), false, '夹具：历史页结束后没有活动轮');

  // 宿主说会话已经空闲、本地又没有活轮——这条路径不经过 resetTurnState，
  // 走的是 finishIdleWithoutTurn → endStaleStreamingTurns。
  c.send({ type: 'status', isStreaming: false, sessionId: SESSION.sessionId });

  c.send(stepResume());
  assert.equal(c.assistantTurns().length, 2, `权威 idle 之后不能复活旧候选，实际 ${c.assistantTurns().length} 条`);
});

t('历史尾部节点已被从消息区摘下：候选失效，不恢复', () => {
  const c = boot();
  renderHistory(c);
  const histTurn = c.assistantTurns()[0];
  histTurn.remove();

  assert.equal(
    c.renderer.resumeHistoryTail({ turnInputEntryId: INPUT_ID, modelStep: 5 }),
    false,
    '离树的候选不能恢复',
  );
  assert.equal(c.renderer.hasTurn(), false, '不能把离树的节点当活动轮');
});

t('prepend 更早页：保留实时轮指针，两侧摘要各归各的，且不生成候选', () => {
  const c = boot();
  // 先有一段实时流
  c.send({ type: 'status', isStreaming: true, sessionId: SESSION.sessionId });
  c.send({ type: 'thinking_start', sessionId: SESSION.sessionId });
  c.send({ type: 'thinking_delta', delta: '实时思考', sessionId: SESSION.sessionId });
  c.send({ type: 'thinking_end', sessionId: SESSION.sessionId });
  const liveTurn = c.state.turn;
  assert.ok(liveTurn, '夹具：应有实时轮');

  // 生成中往更早翻一页（与 controller 同一套：beginPrepend → 回放 → endPrepend）
  c.renderer.beginHistoryPage({ preserveLiveTurn: true });
  c.historyView.beginPrepend();
  c.renderer.renderEntry({
    id: 5,
    role: 'assistant',
    content: '更早的回复',
    thinking: '更早的思考',
    toolCalls: [{ name: 'ls', input: {} }],
    turnInputEntryId: 'input-older',
    timestamp: '2026-12-01T06:00:00.000Z',
  });
  c.renderer.endHistoryPage({ preserveLiveTurn: true });
  c.historyView.endPrepend();

  assert.ok(same(c.state.turn, liveTurn), 'prepend 必须原样还原实时轮指针');
  assert.equal(c.renderer.hasTurn(), true, 'prepend 之后实时轮仍是活动的');
  assert.equal(c.assistantTurns().length, 2, `应有实时轮 + 更早页两条，实际 ${c.assistantTurns().length} 条`);

  // 更早页插在实时轮前面：摘要必须各归各的。
  const summaries = c.assistantTurns().map((turn) => c.summaryOf(turn));
  assert.equal(summaries[0], '1 次思考 · 1 项操作', `更早页的摘要应保持已完成：${summaries[0]}`);
  assert.equal(summaries[1], '1 次思考 · 正在进行', `实时轮摘要应保持进行中：${summaries[1]}`);
  assert.equal(c.metas().length, 2, `两侧各一个过程行，实际 ${c.metas().length}`);

  // prepend 页的身份不能变成候选。
  assert.equal(
    c.renderer.resumeHistoryTail({ turnInputEntryId: 'input-older', modelStep: 2 }),
    false,
    'prepend 页不能生成候选',
  );
});

/* ------------------------------------------------------------------ */
/* 6. 真实两轮仍然分离                                                  */
/* ------------------------------------------------------------------ */

t('真实的 true→false→true 两轮：摘要各自独立，不合并', () => {
  const c = boot();
  renderHistory(c);

  c.send({ type: 'status', isStreaming: true, sessionId: SESSION.sessionId });
  c.send({ type: 'thinking_start', sessionId: SESSION.sessionId });
  c.send({ type: 'thinking_delta', delta: '第二轮思考', sessionId: SESSION.sessionId });
  c.send({ type: 'thinking_end', sessionId: SESSION.sessionId });
  c.send({ type: 'status', isStreaming: false, sessionId: SESSION.sessionId });

  c.send({ type: 'status', isStreaming: true, sessionId: SESSION.sessionId });
  c.send({ type: 'thinking_start', sessionId: SESSION.sessionId });
  c.send({ type: 'thinking_delta', delta: '第三轮思考', sessionId: SESSION.sessionId });
  c.send({ type: 'thinking_end', sessionId: SESSION.sessionId });

  const turns = c.assistantTurns();
  assert.equal(turns.length, 3, `历史 + 两轮真实回复应为 3 条，实际 ${turns.length} 条`);
  assert.equal(c.summaryOf(turns[0]), '4 次思考 · 5 项操作', `历史轮摘要异常：${c.summaryOf(turns[0])}`);
  assert.equal(c.summaryOf(turns[1]), '1 次思考', `第二轮摘要异常：${c.summaryOf(turns[1])}`);
  assert.equal(c.summaryOf(turns[2]), '1 次思考 · 正在进行', `第三轮摘要异常：${c.summaryOf(turns[2])}`);
});

/* ------------------------------------------------------------------ */
/* 7. 组身份严格一致：任一缺 / 空 / 非 string 或与组首不同 → 整组不可恢复   */
/* ------------------------------------------------------------------ */

/** 平级 DTO 的另一种写法：inputId 传 undefined 时**完全不写** turnInputEntryId 键。 */
function flatEntry({ id, text = '', thinking = '', tools = [], inputId }) {
  const entry = {
    id,
    role: 'assistant',
    content: text,
    thinking,
    toolCalls: tools.map((tool) => ({ name: tool.name, input: tool.input || {} })),
    timestamp: '2026-12-01T07:30:00.000Z',
  };
  if (inputId !== undefined) entry.turnInputEntryId = inputId;
  return entry;
}

t('组身份：组首缺 ID，后续补同 ID 也不能恢复', () => {
  const c = boot();
  renderHistory(c, [
    flatEntry({ id: 31, text: '甲', thinking: '思考甲', tools: [{ name: 'ls' }] }),
    flatEntry({ id: 32, text: '乙', thinking: '思考乙', tools: [{ name: 'read' }], inputId: 'input-group' }),
  ]);
  assert.equal(c.assistantTurns().length, 1, '夹具：两条连续 assistant 应合成一轮');

  c.send(stepResume({ inputId: 'input-group', modelStep: 2 }));
  assert.equal(c.assistantTurns().length, 2, `组首缺 ID 必须整组拒绝，实际 ${c.assistantTurns().length} 条`);
});

t('组身份：组内有 ID 而某条缺 ID，整组不能恢复', () => {
  const c = boot();
  renderHistory(c, [
    flatEntry({ id: 33, text: '甲', thinking: '思考甲', tools: [{ name: 'ls' }], inputId: 'input-group' }),
    flatEntry({ id: 34, text: '乙', thinking: '思考乙', tools: [{ name: 'read' }] }),
  ]);
  assert.equal(c.assistantTurns().length, 1, '夹具：两条连续 assistant 应合成一轮');

  c.send(stepResume({ inputId: 'input-group', modelStep: 2 }));
  assert.equal(c.assistantTurns().length, 2, `组内缺 ID 必须整组拒绝，实际 ${c.assistantTurns().length} 条`);
});

t('组身份：组内出现不同 ID 后即使回到原 ID，也不恢复', () => {
  const c = boot();
  renderHistory(c, [
    flatEntry({ id: 35, text: '甲', thinking: '思考甲', tools: [{ name: 'ls' }], inputId: 'input-group' }),
    flatEntry({ id: 36, text: '乙', thinking: '思考乙', tools: [{ name: 'grep' }], inputId: 'input-other' }),
    flatEntry({ id: 37, text: '丙', thinking: '思考丙', tools: [{ name: 'read' }], inputId: 'input-group' }),
  ]);
  assert.equal(c.assistantTurns().length, 1, '夹具：三条连续 assistant 应合成一轮');

  c.send(stepResume({ inputId: 'input-group', modelStep: 2 }));
  assert.equal(c.assistantTurns().length, 2, `组内身份不一致必须整组拒绝，实际 ${c.assistantTurns().length} 条`);
});

t('组身份：整组 ID 完全一致才恢复（不把正常组误伤）', () => {
  const c = boot();
  renderHistory(c, [
    flatEntry({ id: 38, text: '甲', thinking: '思考甲', tools: [{ name: 'ls' }], inputId: 'input-group' }),
    flatEntry({ id: 39, text: '乙', thinking: '思考乙', tools: [{ name: 'read' }], inputId: 'input-group' }),
  ]);
  const histTurn = c.assistantTurns()[0];

  c.send(stepResume({ inputId: 'input-group', modelStep: 2 }));
  assert.equal(c.assistantTurns().length, 1, `整组一致应恢复，实际 ${c.assistantTurns().length} 条`);
  assert.ok(same(c.assistantTurns()[0], histTurn), '恢复的必须是原历史节点');
  assert.equal(c.summaryOf(histTurn), '3 次思考 · 2 项操作 · 正在进行', `摘要异常：${c.summaryOf(histTurn)}`);
});

/* ------------------------------------------------------------------ */
/* 8. 收尾快照必须用原始 Markdown，不能拿渲染后的 DOM 文本              */
/* ------------------------------------------------------------------ */

t('收尾快照保留原始 Markdown 标记与顺序（标题 / 链接 / 代码块）', () => {
  const c = boot();
  const raw = '## 部署步骤\n\n见 [文档](https://example.com/doc)。\n\n```js\nconst a = 1;\n```\n';
  renderHistory(c, [
    { id: 40, role: 'user', content: '怎么部署', timestamp: '2026-12-01T08:00:00.000Z' },
    {
      id: 41,
      role: 'assistant',
      content: raw,
      thinking: '想一下',
      toolCalls: [{ name: 'ls', input: {} }],
      turnInputEntryId: 'input-md',
      timestamp: '2026-12-01T08:01:00.000Z',
    },
  ]);
  const histTurn = c.assistantTurns()[0];
  // 夹具前提：markdown 渲染后的 DOM 文本一定不含原始标记，否则这条用例证明不了 raw 源。
  assert.ok(!flat(histTurn).includes('##'), '夹具前提：渲染后的 DOM 不含 ##');
  assert.ok(!flat(histTurn).includes('```'), '夹具前提：渲染后的 DOM 不含围栅');

  c.send(stepResume({ inputId: 'input-md', modelStep: 2, thinking: '继续想' }));
  c.send({ type: 'status', isStreaming: false, sessionId: SESSION.sessionId });

  const snapshot = c.renderer.lastFinishedTurnSnapshot();
  assert.ok(snapshot, '收尾快照应当存在');
  assert.ok(snapshot.text.includes('## 部署步骤'), `快照丢了标题标记：${snapshot.text}`);
  assert.ok(snapshot.text.includes('[文档](https://example.com/doc)'), `快照丢了链接标记：${snapshot.text}`);
  assert.ok(snapshot.text.includes('```js'), `快照丢了围栅：${snapshot.text}`);
  assert.ok(snapshot.text.includes('const a = 1;'), `快照丢了代码：${snapshot.text}`);
  assert.ok(
    snapshot.text.indexOf('## 部署步骤') < snapshot.text.indexOf('```js'),
    `快照段落顺序被打乱：${snapshot.text}`,
  );
});

/* ------------------------------------------------------------------ */
/* 9. 恢复保留历史心情：短心情不能把长心情缩短 / 不能多出第二条            */
/* ------------------------------------------------------------------ */

t('恢复保留历史心情：后来的短心情不缩短原文、仍只有一条', () => {
  const c = boot();
  const longMood = 'Vibe: 先把目录摸清楚，再决定要不要动构建脚本，别急着改';
  const raw = `<mood>\n${longMood}\n</mood>\n\n先看看目录\n`;
  renderHistory(c, [
    { id: 50, role: 'user', content: '开始', timestamp: '2026-12-01T08:10:00.000Z' },
    {
      id: 51,
      role: 'assistant',
      content: raw,
      thinking: '第一段思考',
      toolCalls: [{ name: 'ls', input: {} }],
      turnInputEntryId: 'input-mood',
      timestamp: '2026-12-01T08:11:00.000Z',
    },
  ]);
  const histTurn = c.assistantTurns()[0];
  const strip = histTurn.querySelector('.mood-strip');
  assert.ok(strip, '夹具：历史轮应有心情条');
  assert.equal(strip.querySelector('.mood-body').textContent, longMood, '夹具：历史心情应原样落地');

  c.send(stepResume({ inputId: 'input-mood', modelStep: 2, thinking: '接着想' }));
  // 恢复后正文里又来一段短心情（走 addAssistantText → splitMoodBlock → setMood）。
  c.send({
    type: 'text_delta',
    delta: '<mood>\n短\n</mood>\n\n补充说明\n',
    sessionId: SESSION.sessionId,
    streamId: 'st-step-current',
  });

  assert.equal(strip.querySelector('.mood-body').textContent, longMood, '历史长心情不能被短心情缩短');
  assert.equal(c.transcript.querySelectorAll('.mood-strip').length, 1, '整页只该有一条心情');
  const userTurn = c.transcript.querySelectorAll('.turn').filter((node) => node.classList.contains('user'))[0];
  assert.equal(userTurn.querySelectorAll('.mood-strip').length, 0, '心情不能污染前一条用户消息');
  assert.ok(flat(histTurn).includes('补充说明'), '短心情块后面的正文仍要正常落地');
});

/* ------------------------------------------------------------------ */
/* 10. 纯正文尾部（没有过程行）带权威身份：恢复后按需新建唯一过程行       */
/* ------------------------------------------------------------------ */

t('纯正文尾部（无过程行）带权威身份：恢复后一个 turn、过程行按需新建', () => {
  const c = boot();
  const plain = '先说明一下背景：这个服务只在本机跑。';
  renderHistory(c, [
    { id: 60, role: 'user', content: '你好', timestamp: '2026-12-01T08:20:00.000Z' },
    { id: 61, role: 'assistant', content: plain, turnInputEntryId: 'input-plain', timestamp: '2026-12-01T08:21:00.000Z' },
  ]);
  const histTurn = c.assistantTurns()[0];
  assert.equal(c.metas().length, 0, '夹具：纯正文历史没有过程行');

  c.send(stepResume({ inputId: 'input-plain', modelStep: 2 }));

  assert.equal(c.assistantTurns().length, 1, `纯正文尾部也必须恢复，实际 ${c.assistantTurns().length} 条`);
  assert.ok(same(c.assistantTurns()[0], histTurn), '恢复的必须是原历史节点');
  assert.equal(c.metas().length, 1, `新过程必须生成唯一过程行，实际 ${c.metas().length} 条`);
  assert.equal(c.summaryOf(histTurn), '1 次思考 · 正在进行', `摘要异常：${c.summaryOf(histTurn)}`);
  const textNode = histTurn.querySelector('.turn-assistant-text');
  assert.equal(flat(textNode), plain, '旧正文必须原样保留');
});

/* ------------------------------------------------------------------ */
/* 11. round2：prepend 不能破坏既有候选；真实插话要作废旧候选            */
/* ------------------------------------------------------------------ */

t('已有首屏候选后 prepend 更早页：候选不丢，同身份续流仍能恢复', () => {
  const c = boot();
  renderHistory(c);
  const tailTurn = c.assistantTurns()[0];
  assert.equal(c.summaryOf(tailTurn), '4 次思考 · 5 项操作', '夹具：首屏尾部应是已完成的历史轮');

  // 生成中往更早翻一页：回放里的 assistant 条目会走 startAssistantTurn。
  c.renderer.beginHistoryPage({ preserveLiveTurn: true });
  c.historyView.beginPrepend();
  c.renderer.renderEntry({
    id: 4,
    role: 'assistant',
    content: '更早的回复',
    thinking: '更早的思考',
    toolCalls: [{ name: 'ls', input: {} }],
    turnInputEntryId: 'input-older',
    timestamp: '2026-12-01T05:00:00.000Z',
  });
  c.renderer.endHistoryPage({ preserveLiveTurn: true });
  c.historyView.endPrepend();

  assert.equal(c.assistantTurns().length, 2, `prepend 后应有更早页 + 首屏尾两条，实际 ${c.assistantTurns().length} 条`);

  // 首屏尾部的候选必须还在：续流应接回它，而不是另起第三条。
  c.send(stepResume({ inputId: INPUT_ID, modelStep: 5 }));
  assert.equal(c.assistantTurns().length, 2, `prepend 不能破坏既有候选，实际 ${c.assistantTurns().length} 条`);
  assert.ok(same(c.state.turn, tailTurn), '续流必须接回首屏尾部那条历史轮');
  assert.equal(c.summaryOf(c.assistantTurns()[0]), '1 次思考 · 1 项操作', '更早页的摘要不能被续流改写');
  assert.equal(c.summaryOf(tailTurn), '5 次思考 · 5 项操作 · 正在进行', `首屏尾部摘要异常：${c.summaryOf(tailTurn)}`);
});

t('首屏候选 + 无活动轮时插话：旧候选作废，不把续流接回过期轮', () => {
  const c = boot();
  renderHistory(c);
  const tailTurn = c.assistantTurns()[0];
  assert.equal(c.renderer.hasTurn(), false, '夹具：历史页结束后没有活动轮');

  // 真实插话（composer-controller 的 delivery==='steer' 走这里）：没有活动轮可收尾，
  // 但它确实把用户的新一句画进了当前对话，之前的尾部不再是「这一轮的尾巴」。
  c.renderer.appendInterjection('等一下，先别动构建脚本', [], [], Date.now());

  c.send(stepResume({ inputId: INPUT_ID, modelStep: 5 }));
  assert.equal(c.assistantTurns().length, 2, `插话后不能恢复过期候选，实际 ${c.assistantTurns().length} 条`);
  assert.equal(c.summaryOf(tailTurn), '4 次思考 · 5 项操作', `过期轮不能被续流写脏：${c.summaryOf(tailTurn)}`);
  assert.equal(c.renderer.hasTurn(), true, '续流应另起一轮并成为活动轮');
});

/* ------------------------------------------------------------------ */

if (bad > 0) {
  console.error(`\nFAILED: ${bad} tests failed.`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
