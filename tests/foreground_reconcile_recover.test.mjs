/* tests/foreground_reconcile_recover.test.mjs
 *
 * 前台恢复对账的「收尾换屏」分支（conversation-controller + history-pager 的真实接线）。
 *
 * 背景：手机回到前台、对账窗口内一条事件都没来、历史却证明这一轮其实已经跑完时，
 * 恢复链路会走 `historyPager.open(session, { bypassBusy: true, probe: true })` 探测一页，
 * 用 onPage 的**返回值**当「这一页已经换到屏上」的落地信号调 applyAdoptedPage。
 * 这条分支在 tests/foreground_resume.test.mjs 里没有覆盖（那个文件只锁到「不收尾」）。
 *
 * 本文件锁三件事：
 *   1. 历史里有更完整的回复 → 整页换屏 + 收尾在换屏之后 + pager 的 seen/cursor/hasMore
 *      按新页重建（否则下一次「加载更早」会按探测前的旧游标跳页 / 拿旧 hasMore 直接放弃）；
 *   2. 历史不比屏上更新 → 只合并：DOM 一个节点不动、busy 不动、pager 状态不动，
 *      「加载更早」仍然从屏上最早那条往前翻（上一轮修的 bug 的护栏）；
 *   3. probe 没有可比对基线（identity 为空 / 目标变了）→ 退化为普通 open，照常清状态。
 *
 * 夹具：真的 conversation-controller（内部就是真的 history-pager 与 history-pagination-view），
 * 只把 app 的注入物（renderer / api / state / DOM）换成可观察的假件；每条用例一个干净实例，
 * 不共享导航代次与对账去重标记。判据全是「发出去的请求 URL + transcript 里看得见的文本 +
 * 节点身份」，不看源码文本、不看私有字段，也不用真实等待（对账窗口在 event-router，
 * 这里直接调它的下游 reconcileAfterForeground）。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';
import { createConversationController } from '../web/conversation-controller.js';

const SESSION_A = {
  path: 'C:/offline-fixtures/reconcile-a.jsonl',
  sessionId: 'reconcile-a',
  title: '对账 A',
  agentId: 'agent-reconcile',
};
/** 只用于「目标变了」：pager 记的是 A，屏上归属已经换成 B。 */
const SESSION_B = {
  path: 'C:/offline-fixtures/reconcile-b.jsonl',
  sessionId: 'reconcile-b',
  title: '对账 B',
  agentId: 'agent-reconcile',
};

function userMessage(id, text) {
  return { id: String(id), role: 'user', content: text, timestamp: '2026-11-12T02:00:00.000Z' };
}

function assistantMessage(id, text) {
  return {
    id: String(id),
    role: 'assistant',
    content: [{ type: 'text', text }],
    timestamp: '2026-11-12T02:01:00.000Z',
  };
}

/** 宿主 /api/sessions/messages 的响应形状（messages + blocks + hasMore）。 */
function historyPage(messages, { hasMore = false, blocks = [] } = {}) {
  return { messages, blocks, hasMore };
}

/** 一条 entry 的可见正文：只用于假渲染器往 transcript 里写东西。 */
function entryText(entry) {
  const msg = entry?.message || entry;
  if (!msg || typeof msg !== 'object') return '';
  const content = msg.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return typeof msg.text === 'string' ? msg.text : '';
  return content
    .filter((block) => block && typeof block === 'object' && block.type === 'text')
    .map((block) => String(block.text || ''))
    .join('');
}

/**
 * 一个干净的对账夹具。
 *
 * api 只认历史接口，按「带不带 before」分成 initial / older 两个可换的响应；
 * 每条用例自己决定这两页是什么，夹具不猜业务。
 */
function makeRig() {
  const h = createHarness();
  const transcript = h.getEl('transcript');

  const state = { session: null, busy: false, principal: { id: 'offline-user' } };
  const requests = [];
  const pages = { initial: historyPage([]), older: historyPage([]) };

  const api = async (url) => {
    const text = String(url);
    requests.push(text);
    if (!text.startsWith('/api/sessions/messages')) throw new Error(`unexpected api: ${text}`);
    const parsed = new URL(text, 'http://localhost:8080');
    return parsed.searchParams.get('before') == null ? pages.initial : pages.older;
  };

  // 假渲染器只做三件可观察的事：往 transcript 追加节点、记历史页边界、报实时正文。
  const calls = { beginHistoryPage: [], endHistoryPage: [], renderEntry: 0, scrollToBottom: 0 };
  let liveRaw = '';
  const renderer = {
    beginHistoryPage: (options) => { calls.beginHistoryPage.push(options || {}); },
    endHistoryPage: (options) => { calls.endHistoryPage.push(options || {}); return true; },
    renderEntry: (entry) => {
      calls.renderEntry += 1;
      const text = entryText(entry);
      if (!text) return false;
      const node = h.doc.createElement('div');
      node.className = 'turn';
      node.textContent = text;
      transcript.appendChild(node);
      return true;
    },
    resetTurnState: () => {},
    clearStats: () => {},
    appendSystem: (text) => {
      const node = h.doc.createElement('div');
      node.className = 'system';
      node.textContent = String(text);
      transcript.appendChild(node);
    },
    appendUser: (text) => {
      const node = h.doc.createElement('div');
      node.className = 'user';
      node.textContent = String(text);
      transcript.appendChild(node);
    },
    scrollToBottom: () => { calls.scrollToBottom += 1; },
    currentStreamingRaw: () => liveRaw,
  };

  const flashes = [];
  const recoveredCalls = [];
  /** 收尾回调被调用那一刻的屏上内容：用来证明「先换屏、再收尾」。 */
  const contentTextAt = (index) => recoveredCalls[index]?.text ?? '';

  const controller = createConversationController({
    state,
    document: h.doc,
    getElement: h.getEl,
    api,
    renderer,
    composer: { clearAttach() {}, setBusy() {}, back: () => false },
    sockets: { connect() {}, drop() {} },
    streamState: { reset() {} },
    show: () => {},
    loadSessions: async () => {},
    flash: (msg) => flashes.push(String(msg)),
    sessionFolder: () => '',
    closeDrawer: () => {},
  });

  const isHistoryChrome = (node) => String(node.className || '')
    .split(/\s+/)
    .some((cls) => cls.startsWith('history-pagination-'));
  /** 屏上真正的消息节点（跳过分页控制带）。 */
  const contentNodes = () => transcript.children.filter((node) => !isHistoryChrome(node));
  const contentText = () => contentNodes().map((node) => h.textOf(node)).join(' ');

  const historyRequests = () => requests.filter((url) => url.startsWith('/api/sessions/messages'));
  const lastHistoryRequest = () => {
    const last = historyRequests().at(-1);
    return last ? new URL(last, 'http://localhost:8080') : null;
  };

  return {
    h,
    state,
    controller,
    renderer,
    calls,
    requests,
    pages,
    flashes,
    recoveredCalls,
    contentTextAt,
    contentNodes,
    contentText,
    historyRequests,
    lastHistoryRequest,
    setLive(text) { liveRaw = String(text); },
    /** 直接调对账入口（对账窗口本身在 event-router，不属于本文件的范围）。 */
    reconcile(extra = {}) {
      return controller.reconcileAfterForeground({
        isStillQuiet: () => true,
        onRecovered: () => recoveredCalls.push({ text: contentText(), nodes: contentNodes().slice() }),
        ...extra,
      });
    },
  };
}

/** 屏上基线页：ids 1,2 的一问一答。 */
const BASELINE = historyPage(
  [userMessage(1, 'BASELINE_QUESTION'), assistantMessage(2, 'OLD_BASELINE_REPLY')],
  { hasMore: false },
);

/**
 * 先把一页基线历史真的上屏（loadHistory 走的是和 app 一样的「原会话重载」路径：
 * 拿到页之后整页替换 + 渲染），这样 pager 有了 identity / cursor / hasMore，
 * 屏上也有了可以被「换掉」或「不许动」的内容。
 */
async function loadBaseline(rig, page = BASELINE) {
  rig.state.session = SESSION_A;
  rig.state.busy = false;
  rig.pages.initial = page;
  await rig.controller.loadHistory();
  assert.ok(rig.contentText().includes('OLD_BASELINE_REPLY'), '夹具：基线历史应上屏');
  assert.equal(rig.historyRequests().length, 1, '夹具：基线只该拉一页');
}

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

/* ------------------------------------------------------------------ */
/* 1. 收尾换屏：历史里有更完整的回复                                     */
/* ------------------------------------------------------------------ */

await t('1a 对账拿到更新的完整回复：整页换屏，收尾发生在换屏之后', async () => {
  const rig = makeRig();
  // 基线这一页没有更早（hasMore:false）：换屏后如果 pager 没重建，hasMore 仍是 false，
  // 下一次「加载更早」会直接放弃——这正是要防的。
  await loadBaseline(rig);

  // 屏上这一轮还在跑：实时正文只有半截。
  rig.setLive('PARTIAL_ANSWER');
  rig.state.busy = true;
  // 历史里已经有整轮跑完的版本（包含屏上这段、而且更长）。
  rig.pages.initial = historyPage(
    [userMessage(51, 'SECOND_QUESTION'), assistantMessage(52, 'PARTIAL_ANSWER and the rest of the reply')],
    { hasMore: true },
  );

  const recovered = await rig.reconcile();
  assert.equal(recovered, true, '历史比屏上更完整时必须按「跑完了」收尾');

  // 换屏：旧一轮整页没了，新一页上屏。
  assert.ok(!rig.contentText().includes('OLD_BASELINE_REPLY'), '换屏必须整页替换，不能两份叠着');
  assert.ok(rig.contentText().includes('and the rest of the reply'), '完整回复必须上屏');

  // 收尾顺序：onRecovered 被调用的那一刻，屏上已经是权威历史。
  assert.equal(rig.recoveredCalls.length, 1, '收尾回调只该走一次');
  assert.ok(
    rig.contentTextAt(0).includes('and the rest of the reply'),
    `收尾必须在换屏之后：回调里屏上还看不到完整回复（实际：${rig.contentTextAt(0)}）`,
  );

  // probe 的请求形状：绕过 busy 的一次性放行（带 _nc），且不是「加载更早」。
  const probe = rig.lastHistoryRequest();
  assert.equal(probe.searchParams.get('before'), null, '对账探测的是最新一页，不能带 before');
  assert.ok(probe.searchParams.get('_nc'), '对账必须绕过一次 busy 门禁（bypassBusy 的 _nc）');
});

await t('1b 换屏之后 pager 的 cursor/hasMore/seen 按新页重建（下一次「加载更早」从新页往前翻）', async () => {
  const rig = makeRig();
  await loadBaseline(rig);
  rig.setLive('PARTIAL_ANSWER');
  rig.state.busy = true;
  rig.pages.initial = historyPage(
    [userMessage(51, 'SECOND_QUESTION'), assistantMessage(52, 'PARTIAL_ANSWER and the rest of the reply')],
    { hasMore: true },
  );
  assert.equal(await rig.reconcile(), true, '夹具：这条用例要的是真的收尾换屏');

  // 换屏后「加载更早」：游标必须是新页最早那条（51），hasMore 必须按新页重建成 true。
  // 更早页里故意带一条已经上屏的消息（52）——seen 也要按新页重建，否则会重复渲染。
  rig.pages.older = historyPage(
    [
      userMessage(3, 'OLDER_QUESTION'),
      assistantMessage(4, 'OLDER_ONLY_REPLY'),
      assistantMessage(52, 'DUPLICATE_OF_ADOPTED_PAGE'),
    ],
    { hasMore: false },
  );
  const beforeCount = rig.historyRequests().length;
  await rig.controller.loadOlderPage();

  assert.equal(rig.historyRequests().length, beforeCount + 1, '换屏后 hasMore 必须重建，否则「加载更早」发不出去');
  const older = rig.lastHistoryRequest();
  assert.equal(
    older.searchParams.get('before'),
    '51',
    `游标必须按新页重建（期望 51，实际 ${older.searchParams.get('before')}）`,
  );
  assert.ok(rig.contentText().includes('OLDER_ONLY_REPLY'), '更早页的内容要能上屏');
  assert.ok(
    !rig.contentText().includes('DUPLICATE_OF_ADOPTED_PAGE'),
    'seen 必须按新页重建：已经上屏的消息不能再渲染一次',
  );
});

/* ------------------------------------------------------------------ */
/* 2. 只合并：历史不比屏上更新                                          */
/* ------------------------------------------------------------------ */

await t('2 历史不比屏上更新：DOM 不动、busy 不动、pager 状态不动（before 仍是屏上最早那条）', async () => {
  const rig = makeRig();
  // 基线这一页明确还有更早（hasMore:true）：只合并那条路不该动它，所以下一拍必须还能按 1 往前翻。
  await loadBaseline(
    rig,
    historyPage(
      [userMessage(1, 'BASELINE_QUESTION'), assistantMessage(2, 'OLD_BASELINE_REPLY')],
      { hasMore: true },
    ),
  );

  // 屏上正在跑，实时正文比历史里的最后一条长得多 → 历史没跑出新回复，只能合并。
  rig.setLive('STREAMING_PARTIAL_ANSWER_STILL_GOING_ON');
  rig.state.busy = true;
  rig.pages.initial = historyPage(
    [userMessage(2, 'PROBE_QUESTION'), assistantMessage(3, 'SHORT')],
    { hasMore: true },
  );
  const nodesBefore = rig.contentNodes();
  const textBefore = rig.contentText();
  const boundariesBefore = rig.calls.beginHistoryPage.length;

  const recovered = await rig.reconcile();

  assert.equal(recovered, false, '历史不比屏上更新时不能按「跑完了」收尾');
  assert.equal(rig.recoveredCalls.length, 0, '不收尾就不能走收尾回调（清 busy 会掐掉还在跑的流）');
  assert.equal(rig.state.busy, true, '只合并必须保持 busy 原样，等宿主权威 idle');

  // DOM 一个节点不动：节点身份、数量、正文都要与对账前完全一致。
  const nodesAfter = rig.contentNodes();
  assert.equal(nodesAfter.length, nodesBefore.length, '只合并不能在屏上加节点（那是整页替换才做的事）');
  nodesBefore.forEach((node, index) => {
    assert.ok(nodesAfter[index] === node, `第 ${index + 1} 个消息节点被换掉了，说明走了整页替换`);
  });
  assert.equal(rig.contentText(), textBefore, '只合并不能改屏上正文');
  assert.ok(!rig.contentText().includes('PROBE_QUESTION'), '探测页的内容不该被渲染上屏');
  assert.equal(rig.calls.beginHistoryPage.length, boundariesBefore, '只合并不能开新的历史页边界');

  // pager 状态不动：游标还是屏上最早那条（1），不是探测页的 2；hasMore 也还是基线那份。
  rig.pages.older = historyPage([assistantMessage(0, 'OLDER_PAGE_CONTENT')], { hasMore: false });
  await rig.controller.loadOlderPage();
  const older = rig.lastHistoryRequest();
  assert.equal(
    older.searchParams.get('before'),
    '1',
    `只合并不能动游标（期望仍是屏上最早那条 1，实际 ${older.searchParams.get('before')}）`,
  );
});

/* ------------------------------------------------------------------ */
/* 3. probe 退化为普通 open：没有可比对基线                              */
/* ------------------------------------------------------------------ */

await t('3a 没有基线（identity 为空）：probe 退化成普通 open，照常发请求并落成普通 open 终态', async () => {
  const rig = makeRig();
  // 从来没取过这个会话的历史：pager 没有 identity / cursor / seen，「不能动」的状态不存在。
  rig.state.session = SESSION_A;
  rig.setLive('LIVE_PARTIAL_ANSWER');
  rig.state.busy = true;
  rig.pages.initial = historyPage(
    [userMessage(51, 'QUESTION'), assistantMessage(52, 'LIVE_PARTIAL_ANSWER plus more')],
    { hasMore: true },
  );

  const recovered = await rig.reconcile();

  assert.equal(recovered, true, '历史里有更完整的回复，仍然要收尾');
  assert.equal(rig.historyRequests().length, 1, '没有基线时 probe 必须退化成真的 open（该发的请求照发）');
  const probe = rig.lastHistoryRequest();
  assert.equal(probe.searchParams.get('before'), null, '退化后的 open 仍是「取最新一页」，不带 before');
  assert.ok(probe.searchParams.get('_nc'), '退化后仍是一次性绕过 busy 的 open');
  assert.ok(rig.contentText().includes('plus more'), '退化成普通 open 也要把这一页落到屏上');

  // 状态照常写：游标按这一页重建（51），下一次「加载更早」从它往前翻。
  rig.pages.older = historyPage([assistantMessage(0, 'OLDER_PAGE_CONTENT')], { hasMore: false });
  await rig.controller.loadOlderPage();
  assert.equal(
    rig.lastHistoryRequest().searchParams.get('before'),
    '51',
    '退化成普通 open 时 pager 状态必须照常重建',
  );
});

await t('3b 目标变了（pager 停在 A，屏上归属已是 B）：不沿用 A 的游标，按普通 open 清状态', async () => {
  const rig = makeRig();
  // 基线属于 A：pager 里留着 A 的 cursor=1 / hasMore=true。
  await loadBaseline(
    rig,
    historyPage(
      [userMessage(1, 'BASELINE_QUESTION'), assistantMessage(2, 'OLD_BASELINE_REPLY')],
      { hasMore: true },
    ),
  );

  // 归属已经换成 B（真实导航里 openSession 会紧接着重开 pager，这里直接改归属是为了
  // 把「pager 记的是 A、对账要的是 B」这个退化条件逼出来）。
  // 注：这一组合里「决定为只合并」后 DOM 仍停在 A 的那一页（只合并路径刻意不碰 DOM），
  // 它不可达（identity 始终跟着归属走），所以这里只锁 pager 契约要求的「别沿用旧游标」。
  rig.state.session = SESSION_B;
  rig.setLive('LIVE_PARTIAL_ANSWER');
  rig.state.busy = true;
  rig.pages.initial = historyPage(
    [userMessage(71, 'B_QUESTION'), assistantMessage(72, 'SHORT')],
    { hasMore: true },
  );

  const recovered = await rig.reconcile();

  assert.equal(recovered, false, 'B 这一页没有更完整的回复：只合并');
  const probe = rig.lastHistoryRequest();
  assert.equal(probe.searchParams.get('sessionId'), SESSION_B.sessionId, '对账必须请求当前归属的那个会话');

  // 退化后的普通 open 必须把 A 的游标清掉：下一次「加载更早」按 B 这一页最早那条（71）。
  rig.pages.older = historyPage([assistantMessage(0, 'OLDER_PAGE_CONTENT')], { hasMore: false });
  await rig.controller.loadOlderPage();
  assert.equal(
    rig.lastHistoryRequest().searchParams.get('before'),
    '71',
    '目标变了就不能沿用旧会话的游标',
  );
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
} else {
  console.log('\nALL PASS (reconcile recover branch)');
}
process.exit(bad > 0 ? 1 : 0);
