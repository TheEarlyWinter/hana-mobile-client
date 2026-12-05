/* 板块二回归：半路切入（stream_resume）与子代理实时/历史补齐链路。
 *
 * 直接组合真实模块：
 *   web/subagent-view.js + web/subagent-bar.js + web/chat-renderer.js +
 *   web/event-router.js + web/history-pagination-view.js + web/history-pager.js +
 *   web/stream-state.js
 * 仅用 tests/support/app_harness.mjs 提供假 DOM。
 *
 * 覆盖四类核心场景：
 *   1. 半路切入 stream_resume：末尾已是 [.turn.assistant(1), .turn.user(2)] 时，
 *      脱敏 block_update({ streamKey, sessionId, agentName }) 必须先建第 3 轮 .turn.assistant，
 *      后续 text_delta 复用同一轮，block_update(done) 同步更新卡片并收掉胶囊；
 *   2. 替代/缺省身份字段：childSessionPath / sessionPath / 仅 sessionId（无 streamKey），
 *      以及在卡建出前先到的 model/executorModel/label 记忆；同时钉死 workflow 补丁
 *      不建卡、不建胶囊、不催生空助手轮；
 *   3. tool_end 直抽：subagent_reply 与 codemode.nestedCalls（忽略 cancelled）
 *      在不发 content_block 时仍经 event-router 建卡建胶囊，并在 done 后清胶囊；
 *   4. 历史 prepend：更早页带 subagent 块挂进更早页自己的 turn 而非贴在底部，
 *      跨页孤立 subagent 包进非流式助手轮，history-pager 按 taskId 对跨页重叠块去重。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

const h = createHarness({ debug: false });

const { createSubagentView } = await import('../web/subagent-view.js');
const { createSubagentBar } = await import('../web/subagent-bar.js');
const { createChatRenderer } = await import('../web/chat-renderer.js');
const { createEventRouter } = await import('../web/event-router.js');
const { createHistoryPaginationView } = await import('../web/history-pagination-view.js');
const { createHistoryPager } = await import('../web/history-pager.js');
const { createStreamState } = await import('../web/stream-state.js');
const { createRendererState } = await import('../web/renderer-state.js');
const { sereneSummary } = await import('../web/turn-summary.js');

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

function makeClock(start = 1000) {
  let nowMs = start;
  return {
    now: () => nowMs,
    advance(ms) { nowMs += ms; },
    setInterval: () => 1,
    clearInterval: () => {},
  };
}

function userEntry(text, id = null) {
  return {
    ...(id != null ? { id } : {}),
    role: 'user',
    message: { role: 'user', content: text },
    timestamp: '2026-11-15T10:00:00.000Z',
  };
}

function assistantEntry(text, id = null) {
  return {
    ...(id != null ? { id } : {}),
    role: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    timestamp: '2026-11-15T10:00:10.000Z',
  };
}

function bootStack({ sessionId = 'sess-mid', path = 'C:/sessions/mid.jsonl' } = {}) {
  const transcript = h.getEl('transcript');
  transcript.innerHTML = '';
  const barMount = h.doc.createElement('div');
  const cardOpens = [];
  const barOpens = [];
  const clock = makeClock();

  const rendererState = createRendererState();
  const appState = {
    session: { sessionId, path, agentName: 'Hana', agentId: 'agent-main' },
    userName: '你',
    agentName: 'Hana',
    currentAgent: { id: 'agent-main' },
    busy: false,
  };

  let renderer = null;
  const historyView = createHistoryPaginationView({
    document: h.doc,
    container: transcript,
    onLoadOlder: () => {},
  });

  const subagentView = createSubagentView({
    document: h.doc,
    onOpenSession: (target) => cardOpens.push(target),
    ensureHost: () => renderer.ensureAssistantBody(),
  });

  const subagentBar = createSubagentBar({
    document: h.doc,
    mount: barMount,
    clock,
    onOpen: (target) => barOpens.push(target),
  });

  renderer = createChatRenderer({
    state: rendererState,
    appState,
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
    renderSubagent: (entry, opts) => {
      const drawn = subagentView.render(entry, opts);
      if (drawn && entry && entry.type === 'subagent') {
        subagentBar.consume({ type: 'content_block', block: entry }, { startUnknown: true });
      }
      return drawn;
    },
  });
  renderer.setViewMode('serene');

  const streamState = createStreamState();
  const router = createEventRouter({
    state: appState,
    getElement: (id) => h.getEl(id),
    renderer,
    sockets: { requestContextUsage() {} },
    cardBridge: null,
    streamState,
    flash: () => {},
    setBusy: (busy) => { appState.busy = Boolean(busy); },
    loadSessions: async () => {},
    loadHistory: async () => {},
    chatSubtitle: () => '',
    handleSubagentEvent: (ev) => {
      const handled = subagentView.handleEvent(ev);
      subagentBar.consume(ev);
      return handled;
    },
    debug: false,
  });

  const topTurns = () => transcript.children.filter((n) => n.classList?.contains('turn'));

  return {
    transcript,
    historyView,
    renderer,
    rendererState,
    appState,
    streamState,
    router,
    subagentView,
    subagentBar,
    cardOpens,
    barOpens,
    topTurns,
    cleanup() {
      subagentBar.destroy();
      historyView.dispose();
    },
  };
}

await test('1. 半路切入 stream_resume：末尾有 user turn 时新建第 3 轮 assistant，text_delta 复用同轮且 done 同步双端', () => {
  const ctx = bootStack({ sessionId: 'sess-resume', path: 'C:/sessions/resume.jsonl' });
  try {
    ctx.renderer.beginHistoryPage();
    ctx.renderer.renderEntry(assistantEntry('第一轮旧助手回复'));
    ctx.renderer.renderEntry(userEntry('第二轮用户提问'));
    ctx.renderer.endHistoryPage();

    const beforeTurns = ctx.topTurns();
    assert.equal(beforeTurns.length, 2, '初始应为 1 个 assistant turn + 1 个 user turn');
    assert.equal(beforeTurns[0].classList.contains('assistant'), true);
    assert.equal(beforeTurns[1].classList.contains('user'), true);
    assert.equal(ctx.rendererState.turn, null, '历史页结束后没有活跃实时轮');

    // 半路切入，宿主回放只有剥过字段的 running block_update（没有前置 content_block）
    ctx.router.handleEvent({
      type: 'stream_resume',
      streamId: 'st-mid-1',
      sessionId: 'sess-resume',
      sessionPath: 'C:/sessions/resume.jsonl',
      events: [
        {
          seq: 1,
          event: {
            type: 'block_update',
            taskId: 'task-mid-1',
            patch: {
              streamKey: 'agents/explorer/child-1.jsonl',
              sessionId: 'child-1',
              agentName: '寻迹',
              streamStatus: 'running',
            },
          },
        },
      ],
    });

    const midTurns = ctx.topTurns();
    assert.equal(midTurns.length, 3, '必须在 user turn 之后新建第 3 轮 assistant');
    assert.equal(midTurns[2].classList.contains('assistant'), true);
    assert.equal(beforeTurns[0].querySelectorAll('.subagent-card').length, 0, '绝不能倒灌进第 1 轮旧助手气泡');
    assert.equal(beforeTurns[1].querySelectorAll('.subagent-card').length, 0, '绝不能挂进第 2 轮用户气泡');

    const card = midTurns[2].querySelector('.subagent-card');
    assert.ok(card, '第 3 轮里必须挂上子代理卡片');
    assert.equal(ctx.subagentBar.element.children.length, 1, '胶囊条同步挂上运行中子代理');
    assert.equal(ctx.subagentBar.element.hidden, false);
    assert.match(h.textOf(ctx.subagentBar.element), /寻迹/);

    // 紧接着同一条流续吐 text_delta：必须复用这第 3 轮，不能再拆第 4 轮
    ctx.router.handleEvent({
      type: 'text_delta',
      seq: 2,
      streamId: 'st-mid-1',
      sessionId: 'sess-resume',
      delta: '子代理已经开始梳理模块。',
    });

    const afterDeltaTurns = ctx.topTurns();
    assert.equal(afterDeltaTurns.length, 3, 'text_delta 必须复用刚建出的第 3 轮');
    assert.equal(afterDeltaTurns[2], midTurns[2]);
    assert.match(h.textOf(afterDeltaTurns[2]), /子代理已经开始梳理模块/);
    assert.equal(afterDeltaTurns[2].querySelectorAll('.subagent-card').length, 1, '原卡片仍稳稳留在第 3 轮里');

    // 收尾补丁：卡片翻成 done 并写进摘要，胶囊同步摘除，点击卡片能透传子会话身份
    ctx.router.handleEvent({
      type: 'block_update',
      seq: 3,
      streamId: 'st-mid-1',
      sessionId: 'sess-resume',
      taskId: 'task-mid-1',
      patch: {
        streamStatus: 'done',
        summary: '已完成协议检查',
      },
    });

    assert.equal(card.dataset.status, 'done');
    assert.match(h.textOf(card), /已完成协议检查/);
    assert.equal(ctx.subagentBar.element.children.length, 0, 'done 后胶囊必须收掉');
    assert.equal(ctx.subagentBar.element.hidden, true);

    card.click();
    assert.equal(ctx.cardOpens.length, 1, '卡片必须可点开详情');
    assert.equal(ctx.cardOpens[0].taskId, 'task-mid-1');
    assert.equal(ctx.cardOpens[0].sessionPath, 'agents/explorer/child-1.jsonl');
    assert.equal(ctx.cardOpens[0].sessionId, 'child-1');
  } finally {
    ctx.cleanup();
  }
});

await test('2. childSessionPath / sessionPath / 仅 sessionId + 前置 model/label 记忆 + workflow 不误建', () => {
  const ctx = bootStack({ sessionId: 'sess-alt', path: 'C:/sessions/alt.jsonl' });
  try {
    ctx.renderer.beginHistoryPage();
    ctx.renderer.renderEntry(userEntry('只放一条用户消息，还没有助手轮'));
    ctx.renderer.endHistoryPage();

    // A) workflow 终态补丁（只有 streamStatus/finishedAt/summary，没有子会话身份）：绝不能建卡、建胶囊或建空助手轮
    ctx.router.handleEvent({
      type: 'block_update',
      sessionId: 'sess-alt',
      taskId: 'wf-1',
      patch: { streamStatus: 'done', finishedAt: 1 },
    });
    ctx.router.handleEvent({
      type: 'block_update',
      sessionId: 'sess-alt',
      taskId: 'wf-2',
      patch: { streamStatus: 'done', summary: 'workflow settled', finishedAt: 2 },
    });
    assert.equal(ctx.topTurns().length, 1, 'workflow 补丁不能催生空白 assistant turn');
    assert.equal(ctx.transcript.querySelectorAll('.subagent-card').length, 0);
    assert.equal(ctx.subagentBar.element.children.length, 0);

    // B) 先来只带 model/executorModel/label 的预热补丁：暂存记忆、先不乱建无身份空卡
    ctx.router.handleEvent({
      type: 'block_update',
      sessionId: 'sess-alt',
      taskId: 'task-child-path',
      patch: {
        agentName: '探路者',
        model: 'gpt-5',
        executorModel: 'gpt-5-mini',
        label: '审查1',
      },
    });
    assert.equal(ctx.transcript.querySelectorAll('.subagent-card').length, 0, '未拿到子会话引用前暂不落 DOM 卡片');

    // 再来带 childSessionPath（无 streamKey）：合入记忆并立卡+出胶囊
    ctx.router.handleEvent({
      type: 'block_update',
      sessionId: 'sess-alt',
      taskId: 'task-child-path',
      patch: {
        childSessionPath: 'agents/scout/s-child.jsonl',
        streamStatus: 'running',
      },
    });
    assert.equal(ctx.topTurns().length, 2, '拿到 childSessionPath 后确保建出助手轮');
    const cardA = ctx.topTurns()[1].querySelector('.subagent-card');
    assert.ok(cardA, 'childSessionPath 必须足以催生卡片');
    cardA.click();
    assert.equal(ctx.cardOpens.at(-1).sessionPath, 'agents/scout/s-child.jsonl');
    assert.equal(ctx.cardOpens.at(-1).model, 'gpt-5');
    assert.equal(ctx.cardOpens.at(-1).label, '审查1');

    assert.equal(ctx.subagentBar.element.children.length, 1);
    ctx.subagentBar.element.children[0].click();
    assert.equal(ctx.barOpens.at(-1).sessionPath, 'agents/scout/s-child.jsonl');
    assert.equal(ctx.barOpens.at(-1).model, 'gpt-5');
    assert.equal(ctx.barOpens.at(-1).label, '审查1');

    // C) 仅带 sessionPath（无 streamKey / sessionId）
    ctx.router.handleEvent({
      type: 'block_update',
      sessionId: 'sess-alt',
      taskId: 'task-session-path',
      patch: {
        sessionPath: 'agents/only-path/s2.jsonl',
        agentName: '路径号',
        streamStatus: 'running',
      },
    });
    // D) 仅带 sessionId（无 streamKey / sessionPath / childSessionPath）
    ctx.router.handleEvent({
      type: 'block_update',
      sessionId: 'sess-alt',
      taskId: 'task-session-id',
      patch: {
        sessionId: 'only-child-sess-id',
        agentName: '纯编号',
        streamStatus: 'running',
      },
    });

    const cards = ctx.transcript.querySelectorAll('.subagent-card');
    assert.equal(cards.length, 3, '三种替代身份字段都应各建出一张卡');
    assert.equal(ctx.subagentBar.element.children.length, 3, '三条胶囊均应出现');

    cards[1].click();
    assert.equal(ctx.cardOpens.at(-1).sessionPath, 'agents/only-path/s2.jsonl');
    cards[2].click();
    assert.equal(ctx.cardOpens.at(-1).sessionId, 'only-child-sess-id');

    // 验证三条胶囊都能通过终态补丁 cleanly 移除
    for (const id of ['task-child-path', 'task-session-path', 'task-session-id']) {
      ctx.router.handleEvent({
        type: 'block_update',
        sessionId: 'sess-alt',
        taskId: id,
        patch: { streamStatus: 'done' },
      });
    }
    assert.equal(ctx.subagentBar.element.children.length, 0);
    assert.equal(ctx.subagentBar.element.hidden, true);
  } finally {
    ctx.cleanup();
  }
});

await test('3. tool_end 直抽：subagent_reply 与 codemode 嵌套（忽略 cancelled）无需 content_block 建卡建胶囊并在 done 收尾', () => {
  const ctx = bootStack({ sessionId: 'sess-tool', path: 'C:/sessions/tool.jsonl' });
  try {
    ctx.router.handleEvent({
      type: 'status',
      sessionId: 'sess-tool',
      sessionPath: 'C:/sessions/tool.jsonl',
      isStreaming: true,
    });

    // 宿主不推 content_block，只推 subagent_reply 的 tool_end
    ctx.router.handleEvent({
      type: 'tool_end',
      seq: 10,
      sessionId: 'sess-tool',
      name: 'subagent_reply',
      toolCallId: 'tc-reply-1',
      details: {
        taskId: 'task-reply-1',
        requestedAgentId: 'agent-qing',
        requestedAgentNameSnapshot: '日下晴',
        executorAgentId: 'agent-qing',
        executorAgentNameSnapshot: '日下晴',
        childSessionId: 'cs-reply-1',
        childSessionPath: 'agents/qing/r1.jsonl',
        taskTitle: '复查模块边界',
        streamStatus: 'running',
      },
    });

    // codemode 嵌套：一条 cancelled 必须忽略，另外两条 subagent / subagent_reply 都要进场
    ctx.router.handleEvent({
      type: 'tool_end',
      seq: 11,
      sessionId: 'sess-tool',
      name: 'codemode',
      toolCallId: 'tc-cm-1',
      details: {
        codemode: {
          nestedCalls: [
            {
              toolName: 'subagent',
              status: 'cancelled',
              details: {
                taskId: 'task-cm-cancelled',
                agentName: '已取消Ghost',
                sessionId: 'cs-cancel',
                streamKey: 'agents/ghost.jsonl',
              },
            },
            {
              toolName: 'subagent',
              status: 'done',
              details: {
                taskId: 'task-cm-1',
                agentName: 'Worker1',
                sessionId: 'cs-1',
                streamKey: 'agents/w1/s1.jsonl',
                streamStatus: 'running',
              },
            },
            {
              name: 'subagent_reply',
              status: 'done',
              details: {
                taskId: 'task-cm-2',
                agentName: 'Worker2',
                childSessionId: 'cs-2',
                childSessionPath: 'agents/w2/s2.jsonl',
                streamStatus: 'running',
              },
            },
          ],
        },
      },
    });

    const cards = ctx.transcript.querySelectorAll('.subagent-card');
    assert.equal(cards.length, 3, '应建出 subagent_reply + 2 个有效 codemode 嵌套子代理卡片，跳过 cancelled');
    assert.equal(ctx.subagentBar.element.children.length, 3);
    assert.doesNotMatch(h.textOf(ctx.transcript), /已取消Ghost/);
    assert.doesNotMatch(h.textOf(ctx.subagentBar.element), /已取消Ghost/);

    for (const [taskId, summary] of [
      ['task-reply-1', '复查完毕'],
      ['task-cm-1', 'Worker1 完成'],
      ['task-cm-2', 'Worker2 完成'],
    ]) {
      ctx.router.handleEvent({
        type: 'block_update',
        sessionId: 'sess-tool',
        taskId,
        patch: { streamStatus: 'done', summary },
      });
    }

    assert.equal(ctx.subagentBar.element.children.length, 0, '三条子代理 done 后胶囊全部收掉');
    assert.equal(ctx.subagentBar.element.hidden, true);
    assert.match(h.textOf(ctx.transcript), /复查完毕/);
    assert.match(h.textOf(ctx.transcript), /Worker1 完成/);
    assert.match(h.textOf(ctx.transcript), /Worker2 完成/);
  } finally {
    ctx.cleanup();
  }
});

await test('4. 历史 prepend：更早页 subagent 落在更早页节点内、孤立分身包进非流式助手轮、pager 按 taskId 去重', async () => {
  const ctx = bootStack({ sessionId: 'sess-hist', path: 'C:/sessions/hist.jsonl' });
  try {
    // 先在屏上画较新的一页（第 1 轮 newer）
    ctx.renderer.beginHistoryPage();
    ctx.renderer.renderEntry(assistantEntry('较新一页的回复', '20'));
    ctx.renderer.endHistoryPage();

    const newerTurn = ctx.topTurns()[0];
    assert.ok(newerTurn && h.textOf(newerTurn).includes('较新一页的回复'));

    // 4A) 往前 prepend 一页：带「更早一页的回复」+ 其子代理块；子代理卡片绝不能跑到 newerTurn 里或最底部
    ctx.historyView.beginPrepend();
    ctx.renderer.beginHistoryPage();
    ctx.renderer.renderEntry(assistantEntry('更早一页的回复', '10'));
    ctx.renderer.renderEntry({
      type: 'subagent',
      taskId: 'task-hist-1',
      agentName: '历史分身',
      streamStatus: 'done',
      summary: '更早页结果',
      sessionId: 'hs-1',
      streamKey: 'agents/hs-1.jsonl',
    });
    ctx.renderer.endHistoryPage();
    ctx.historyView.endPrepend();

    const afterPageA = ctx.topTurns();
    assert.equal(afterPageA.length, 2);
    assert.ok(h.textOf(afterPageA[0]).includes('更早一页的回复'), '第 1 轮应是刚刚 prepend 的更早页');
    assert.equal(afterPageA[1], newerTurn, '原较新页必须留在后面');
    assert.equal(afterPageA[0].querySelectorAll('.subagent-card').length, 1, '历史 subagent 必须挂进更早页这一轮');
    assert.equal(afterPageA[1].querySelectorAll('.subagent-card').length, 0, '不能错挂进底部较新页里');

    // 4B) 再往前 prepend 一页：分页边界把助手文字截在前一页，这一页劈头就是孤立 subagent 块
    ctx.historyView.beginPrepend();
    ctx.renderer.beginHistoryPage();
    ctx.renderer.renderEntry({
      type: 'subagent',
      taskId: 'task-orphan-1',
      agentName: '跨页孤立分身',
      streamStatus: 'done',
      summary: '跨页收尾',
      sessionId: 'hs-2',
      streamKey: 'agents/hs-2.jsonl',
    });
    ctx.renderer.endHistoryPage();
    ctx.historyView.endPrepend();

    const afterPageB = ctx.topTurns();
    assert.equal(afterPageB.length, 3, '孤立历史 subagent 应包出自己的独立助手轮插在最前');
    assert.equal(afterPageB[0].classList.contains('assistant'), true);
    assert.equal(afterPageB[0].classList.contains('streaming'), false, '包出来的历史容器不能带 streaming 类');
    assert.equal(afterPageB[0].querySelectorAll('.subagent-card').length, 1);
    assert.match(h.textOf(afterPageB[0]), /跨页孤立分身/);

    // 4C) history-pager：同 sourceIndex 的 codemode 多子代理跨页重叠时，按 taskId 精确去重（绝不靠页内序号误杀兄弟块）
    const pages = [];
    let callIdx = 0;
    const pager = createHistoryPager({
      api: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            messages: [
              { id: '11', role: 'user', content: 'm11' },
              { id: '12', role: 'assistant', content: 'm12' },
            ],
            blocks: [
              { type: 'subagent', taskId: 'task-overlap-1', sourceIndex: 100, afterIndex: 1, agentName: '重叠A', streamStatus: 'done' },
            ],
            hasMore: true,
          };
        }
        return {
          messages: [
            { id: '9', role: 'user', content: 'm9' },
            { id: '10', role: 'assistant', content: 'm10' },
          ],
          blocks: [
            { type: 'subagent', taskId: 'task-older-2', sourceIndex: 100, afterIndex: 1, agentName: '同源兄弟B', streamStatus: 'done' },
            { type: 'subagent', taskId: 'task-overlap-1', sourceIndex: 100, afterIndex: 1, agentName: '重叠A', streamStatus: 'done' },
          ],
          hasMore: false,
        };
      },
      onPage: (page) => pages.push(page),
      onState: () => {},
    });

    await pager.open({ sessionId: 'sess-pager', path: 'C:/sessions/pager.jsonl' });
    await pager.loadOlder();
    assert.equal(pages.length, 2);
    const olderSubagents = pages[1].entries.filter((e) => e && e.type === 'subagent');
    assert.deepEqual(olderSubagents.map((e) => e.taskId), ['task-older-2'], '重叠的 task-overlap-1 必须被去重');
    pager.dispose();
  } finally {
    ctx.cleanup();
  }
});

if (failures > 0) {
  console.error(`\n${failures} test(s) failed`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
