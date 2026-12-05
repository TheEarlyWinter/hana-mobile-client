/* tests/thinking_bloom.test.mjs
 *
 * 实时思考的像素花接线：renderer 持有播放器，router 只传开始/结束。
 *
 * 锁死的行为：
 *   - thinking_start / 只有 thinking_delta 都能开动画；重复开始不叠加
 *   - thinking_end 只停花：不结束整轮、不发通知、摘要仍由 paintCurrentMeta 刷新
 *   - 正文 / 工具 / 段结束 / reset / error 都收口
 *   - 经典与沉静两种视图都留花，不丢摘要文字
 *   - 历史回放不开花；preserveLiveTurn 前插历史时不能误杀实时思考
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

const bootHarness = createHarness({ debug: false });
const { createChatRenderer } = await import('../web/chat-renderer.js');
const { createEventRouter } = await import('../web/event-router.js');
const { createStreamState } = await import('../web/stream-state.js');
const { sereneSummary } = await import('../web/turn-summary.js');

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

function boot({ viewMode = 'serene' } = {}) {
  const h = bootHarness;
  const transcript = h.getEl('transcript');
  transcript.innerHTML = '';

  const state = {
    session: { sessionId: 's-bloom', path: 'C:/sessions/bloom' },
    agentName: '小鲸鱼',
    userName: '你',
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

  const historyView = {
    append(node) { transcript.appendChild(node); },
    isPrepending: () => false,
  };
  const ends = [];

  const renderer = createChatRenderer({
    state,
    getElement: (id) => h.getEl(id),
    getHistoryView: () => historyView,
    cardController: null,
    fileUrls: { forFile: async () => ({ readUrl: null, downloadUrl: null }) },
    paintAvatar: () => {},
    agentAvatarUrlById: () => '',
    userAvatarUrl: () => '',
    flash: () => {},
    onBusyChange: () => {},
    formatSereneSummary: sereneSummary,
  });
  renderer.setViewMode(viewMode);

  const router = createEventRouter({
    state,
    getElement: (id) => h.getEl(id),
    renderer,
    sockets: { requestContextUsage() {} },
    cardBridge: null,
    streamState: createStreamState(),
    flash: () => {},
    setBusy: () => {},
    loadSessions: async () => {},
    loadHistory: async () => {},
    chatSubtitle: () => '',
    onTurnEnd: (info) => ends.push(info),
    debug: false,
  });

  const icons = (root = transcript) => root.querySelectorAll('.pixel-bloom');
  const summaryOf = (turn = state.turn) => {
    const meta = turn && turn.querySelector('.turn-meta');
    const summary = meta && meta.querySelector('summary');
    return summary ? summary.textContent : '';
  };
  const turns = () => transcript.querySelectorAll('.turn');
  const lastTurn = () => {
    const all = turns();
    return all[all.length - 1] || null;
  };

  return {
    h,
    state,
    renderer,
    router,
    ends,
    transcript,
    icons,
    summaryOf,
    turns,
    lastTurn,
    send: (ev) => router.handleEvent(ev),
    cleanup() {
      renderer.endThinking();
      renderer.finishTurn();
    },
  };
}

/** 每一条都保证最后收口，避免真实 67ms 定时器在测试进程里悬着。 */
function withBoot(name, fn, options) {
  t(name, () => {
    const c = boot(options);
    try {
      fn(c);
    } finally {
      c.cleanup();
    }
  });
}

withBoot('thinking_start 开头，thinking_end 只停花：不收整轮、不发通知、摘要仍刷新', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_delta', delta: '先看看结构' });

  assert.equal(c.icons().length, 1, '实时思考应在摘要左侧出现花');
  assert.ok(c.state.turn, '夹具：实时轮已开');
  assert.match(c.summaryOf(), /思考|先看看/, `摘要应有思考文案，实际：${c.summaryOf()}`);

  c.send({ type: 'thinking_end' });
  assert.equal(c.icons().length, 0, 'thinking_end 要停花并移除图标');
  assert.ok(c.state.turn, 'thinking_end 不是整轮结束，实时轮必须还在');
  assert.equal(c.ends.length, 0, 'thinking_end 不能触发「一轮完成」通知');
  assert.match(c.summaryOf(), /思考/, 'thinking_end 仍要保留摘要文案（paintCurrentMeta）');
});

withBoot('只有 thinking_delta 没有 thinking_start，也能启动', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_delta', delta: '直接开始想' });

  assert.equal(c.icons().length, 1, '首段 delta 应兜底启动动画');
  assert.match(c.summaryOf(), /思考/);
});

withBoot('重复 thinking_delta / 重复开始不叠加图标和循环', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_delta', delta: '一' });
  c.send({ type: 'thinking_delta', delta: '二' });

  assert.equal(c.icons().length, 1, '整个过程只能有一个图标');
  assert.equal(c.icons()[0].parentNode, c.state.turnMeta.querySelector('summary'), '图标挂在当前摘要上');
});

withBoot('正文开始：停花但保留已经画出的摘要', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_delta', delta: '想一想' });
  assert.equal(c.icons().length, 1);

  c.send({ type: 'text_delta', delta: '答案在这里' });
  assert.equal(c.icons().length, 0, '正文开始时动画要收口');
  assert.ok(c.state.turn, '正文开始不是整轮结束');
  assert.match(c.summaryOf(), /思考/, '摘要文案不能因为停花被清掉');
});

withBoot('工具开始：停花但保留工具行与摘要', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_delta', delta: '先想再做' });
  assert.equal(c.icons().length, 1);

  c.send({ type: 'tool_start', toolName: 'read', toolCallId: 'c1' });
  assert.equal(c.icons().length, 0, '工具开始时动画要收口');
  assert.ok(c.state.turnMeta.querySelector('.meta-tool'), '工具行照旧要画出来');
});

withBoot('段结束：停花但这一轮仍然开着', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_delta', delta: '一段思考' });

  c.send({ type: 'stream_turn_end' });
  assert.equal(c.icons().length, 0, '一段流结束要收口动画');
  assert.ok(c.state.turn, 'stream_turn_end 不是整轮结束');
  assert.equal(c.ends.length, 0);
});

withBoot('错误：停花并照旧走整轮收尾', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_delta', delta: '想到一半' });

  c.send({ type: 'error', message: '宿主挂了' });
  assert.equal(c.icons().length, 0, '错误要收口动画');
  assert.equal(c.state.turn, null, '错误仍按旧语义收掉这一轮');
});

withBoot('reset：停花并清空实时轮', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_delta', delta: '想想' });
  assert.equal(c.icons().length, 1);

  c.renderer.resetTurnState();
  assert.equal(c.icons().length, 0, 'reset 要收口动画');
  assert.equal(c.state.turn, null);
});

withBoot('经典视图：花与思考时长并存；切到沉静也不丢', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_delta', delta: '经典模式' });

  assert.equal(c.icons().length, 1, '经典视图也要有花');
  assert.match(c.summaryOf(), /思考/, '经典视图仍报思考时长');

  c.renderer.setViewMode('serene');
  assert.equal(c.icons().length, 1, '切到沉静视图花不能丢');
  assert.match(c.summaryOf(), /1 次思考/, '沉静视图仍报思考计数');
}, { viewMode: 'classic' });

withBoot('沉静视图：花与计数摘要并存；切到经典也不丢', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_delta', delta: '沉静模式' });

  assert.equal(c.icons().length, 1, '沉静视图也要有花');
  assert.match(c.summaryOf(), /1 次思考/);

  c.renderer.setViewMode('classic');
  assert.equal(c.icons().length, 1, '切到经典视图花不能丢');
  assert.match(c.summaryOf(), /思考/);
});

withBoot('摘要重绘：多次 paintMeta 只有一个图标、文字不丢', (c) => {
  c.send({ type: 'session_status', isStreaming: true });
  c.send({ type: 'thinking_start' });
  c.send({ type: 'thinking_delta', delta: '重绘测试' });

  c.renderer.paintMeta(c.state.turnMeta);
  c.renderer.paintMeta(c.state.turnMeta);
  c.renderer.paintCurrentMeta();

  assert.equal(c.icons().length, 1, '重复重绘摘要只能有一个花');
  assert.match(c.summaryOf(), /思考/, '重绘摘要不能把文字冲掉');
});

t('thinking_start 尚无 delta：两种视图都先露出摘要与花，结束无残留空行', () => {
  for (const viewMode of ['classic', 'serene']) {
    const c = boot({ viewMode });
    try {
      c.send({ type: 'session_status', isStreaming: true });
      c.send({ type: 'thinking_start' });

      const meta = c.state.turnMeta;
      assert.ok(meta, `${viewMode}：thinking_start 应先建出摘要行`);
      assert.equal(meta.hidden, false, `${viewMode}：还没有 delta 时摘要行也必须可见`);
      assert.equal(c.summaryOf(), '正在思考', `${viewMode}：临时文案只用于露面`);
      assert.equal(c.icons().length, 1, `${viewMode}：此时花必须已经实际可见`);

      c.send({ type: 'thinking_end' });
      assert.equal(c.icons().length, 0, `${viewMode}：结束后花要撤掉`);
      assert.equal(meta.hidden, true, `${viewMode}：没有真实内容时不留空摘要行`);
      assert.ok(c.state.turn, `${viewMode}：thinking_end 仍不是整轮结束`);
    } finally {
      c.cleanup();
    }
  }
});

t('只有 thinking_start 的实时占位不被历史回放抢走', () => {
  const c = boot({ viewMode: 'classic' });
  try {
    c.renderer.startAssistantTurn();
    c.renderer.startThinking();
    const liveMeta = c.state.turnMeta;
    assert.equal(liveMeta.hidden, false, '实时占位行应可见');
    assert.equal(c.summaryOf(), '正在思考');

    c.renderer.beginHistoryPage({ preserveLiveTurn: true });
    c.renderer.renderEntry({
      role: 'assistant',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '历史里的旧思考' }] },
    });
    const historyTurn = c.lastTurn();

    assert.equal(c.icons(historyTurn).length, 0, '历史轮不能有花');
    assert.equal(c.icons(liveMeta).length, 1, '实时占位行上的花仍在');
    assert.equal(liveMeta.hidden, false, '历史渲染不能把实时占位行藏起来');
    assert.equal(liveMeta.querySelector('summary').textContent, '正在思考', '实时占位的临时文案不能丢');

    c.renderer.endHistoryPage();
    assert.equal(c.state.turnMeta, liveMeta, '页结束后实时摘要是主人');
    c.renderer.endThinking();
    assert.equal(liveMeta.hidden, true, '真正的思考结束后才收回占位');
  } finally {
    c.cleanup();
  }
});

t('stream_resume 缓存思考不起新循环；回放后的真实 delta 才启动', () => {
  const frameTimers = trackFrameTimers();
  const c = boot();
  try {
    c.send({ type: 'session_status', isStreaming: true });
    c.send({
      type: 'stream_resume',
      sessionPath: 'C:/sessions/bloom',
      sessionId: 's-bloom',
      streamId: 'stream-resume-1',
      sinceSeq: 0,
      runtimeIsStreaming: true,
      events: [
        { seq: 1, event: { type: 'thinking_start' } },
        { seq: 2, event: { type: 'thinking_delta', delta: '缓存里的思考' } },
      ],
    });

    assert.equal(c.icons().length, 0, '回放里的 thinking_start/delta 不能启动动画');
    assert.equal(frameTimers.count(), 0, '回放缓存思考不能新开 67ms 计时器');
    assert.match(c.summaryOf(), /思考/, '回放文本与计数仍要照常保留');
    assert.ok(c.state.turn, 'runtimeIsStreaming:true 时这一轮仍开着');

    // 回放结束不等于现实在思考：真实链路的下一条 delta 才启动。
    c.send({ type: 'thinking_delta', delta: '真正的实时思考' });
    assert.equal(c.icons().length, 1, '回放后的真实 delta 应启动动画');
    assert.ok(frameTimers.count() >= 1, '真实 delta 应排上 67ms 计时器');
  } finally {
    c.cleanup();
    frameTimers.restore();
  }
});

t('stream_resume 缓存思考 + runtimeIsStreaming:false：不开花，照旧收尾', () => {
  const frameTimers = trackFrameTimers();
  const c = boot();
  try {
    c.send({
      type: 'stream_resume',
      sessionPath: 'C:/sessions/bloom',
      sessionId: 's-bloom',
      streamId: 'stream-resume-2',
      sinceSeq: 0,
      runtimeIsStreaming: false,
      events: [
        { seq: 1, event: { type: 'thinking_start' } },
        { seq: 2, event: { type: 'thinking_delta', delta: '已经结束的缓存思考' } },
      ],
    });

    assert.equal(c.icons().length, 0, '回放缓存思考不能开花');
    assert.equal(frameTimers.count(), 0, 'runtime false 的缓存同样不能排计时器');
    assert.equal(c.state.turn, null, '宿主说已经空闲：旧语义仍然整轮收尾');
  } finally {
    c.cleanup();
    frameTimers.restore();
  }
});

t('stream_resume 缓存的 thinking_end/text/tool 仍照常清理已有动画', () => {
  const c = boot();
  try {
    c.send({ type: 'session_status', isStreaming: true });
    c.send({ type: 'thinking_start' });
    c.send({ type: 'thinking_delta', delta: '实时思考' });
    assert.equal(c.icons().length, 1);

    c.send({
      type: 'stream_resume',
      sessionPath: 'C:/sessions/bloom',
      sessionId: 's-bloom',
      streamId: 'stream-resume-3',
      sinceSeq: 0,
      runtimeIsStreaming: true,
      events: [
        { seq: 1, event: { type: 'thinking_end' } },
      ],
    });

    assert.equal(c.icons().length, 0, '回放里的 thinking_end 仍要收掉已有动画');
    assert.ok(c.state.turn, 'thinking_end 仍不是整轮结束');
  } finally {
    c.cleanup();
  }
});

t('历史回放：preserveLiveTurn 前插历史时，实时花不被误杀，历史轮也不开花', () => {
  const c = boot();
  try {
    c.renderer.startAssistantTurn();
    c.renderer.startThinking();
    c.renderer.addThinking('实时思考');
    const liveTurn = c.state.turn;
    const liveMeta = c.state.turnMeta;
    assert.equal(c.icons(liveTurn).length, 1);

    c.renderer.beginHistoryPage({ preserveLiveTurn: true });
    assert.equal(c.icons(liveTurn).length, 1, '保留实时轮的历史前插不能停掉实时动画');
    assert.equal(c.state.turn, null, '页内实时轮指针本来就会被清空（保持旧语义）');

    const drew = c.renderer.renderEntry({
      role: 'assistant',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '历史里的旧思考' }] },
      timestamp: '2026-11-05T10:00:00.000Z',
    });
    assert.equal(drew, true, '历史轮应画出来');
    const historyTurn = c.lastTurn();
    assert.notEqual(historyTurn, liveTurn, '历史轮必须是新节点');
    assert.equal(c.icons(historyTurn).length, 0, '历史回放绝对不能开花');
    assert.equal(c.icons(liveTurn).length, 1, '实时轮上的花不能被历史轮顶掉');

    c.renderer.endHistoryPage();
    assert.equal(c.state.turn, liveTurn, 'endHistoryPage 要还原实时轮');
    assert.equal(c.state.turnMeta, liveMeta, 'endHistoryPage 要还原实时摘要指针');

    c.renderer.addThinking('继续实时思考');
    assert.equal(c.icons(liveTurn).length, 1, '还原后继续思考仍只有一个花');
    assert.equal(c.icons(historyTurn).length, 0, '历史轮永远不该有花');
  } finally {
    c.cleanup();
  }
});

t('历史回放：普通页边界（切会话/整页替换）必须停花', () => {
  const c = boot();
  try {
    c.renderer.startAssistantTurn();
    c.renderer.startThinking();
    c.renderer.addThinking('实时思考');
    assert.equal(c.icons().length, 1);

    c.renderer.beginHistoryPage();
    assert.equal(c.icons().length, 0, '普通历史页边界要停掉上一轮的花');

    c.renderer.endHistoryPage();
    assert.equal(c.icons().length, 0, '没有暂存就不该把花还回来');
  } finally {
    c.cleanup();
  }
});

t('直接 renderEntry 回放思考（没有任何页边界）也不开花', () => {
  const c = boot();
  try {
    c.renderer.beginHistoryPage();
    c.renderer.renderEntry({
      role: 'assistant',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '旧会话的思考' }] },
    });
    assert.equal(c.icons().length, 0, '历史思考不能启动实时动画');
    c.renderer.endHistoryPage();
    assert.equal(c.icons().length, 0);
  } finally {
    c.cleanup();
  }
});

if (bad > 0) {
  console.error(`\nFAILED: ${bad} tests failed.`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}

/** 只统计 67ms 的思考花定时器；其余定时器（harness 自己的）不计。 */
function trackFrameTimers() {
  const original = globalThis.setTimeout;
  let count = 0;
  globalThis.setTimeout = function tracked(fn, ms, ...rest) {
    if (ms === 67) count += 1;
    return original.call(this, fn, ms, ...rest);
  };
  return {
    count: () => count,
    restore() { globalThis.setTimeout = original; },
  };
}
