/* tests/chat_renderer_scroll_reporting.test.mjs — 未跟随就不报备（scrollToBottom 的条件门控）
 *
 * 契约：docs/superpowers/specs/2026-12-01-follow-scroll-report-design.md
 *
 * 要钉住的只有三件事：
 *   1. 三态：pinned 普通调用会报备；真实 scroll 事件脱钩后普通调用既不写滚动位置也不报备；
 *      unpinned 下 force=true 仍跟随并报备。
 *   2. 阅读历史时前插含助手正文的一页：旧锚点保持；随后锚点上方晚到的高度仍能补，
 *      证明补偿窗口没有提前收手（真实 historyView + 显式非零几何 + 注入时钟）。
 *   3. 生成中上翻后 preserveLiveTurn 前插并继续正文：实时轮身份/正文不变、不拉到底；
 *      随后真正的用户滚动应终止补偿。
 *
 * 这里不做任何计时断言，只验证「省掉调用」「真实写入」「状态时序」。
 * 夹具全部在本文件里：app_harness 的默认矩形是全 0，不能拿它当保位证据，
 * 所以下面自带一份极小的几何模型（内容高度 + 视口高度 + 夹紧的 scrollTop）。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';
import { createChatRenderer } from '../web/chat-renderer.js';
import { createHistoryPaginationView } from '../web/history-pagination-view.js';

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
/* 夹具：几何 + 时钟                                                     */
/* ------------------------------------------------------------------ */

/**
 * 极小的滚动几何模型，只服务本文件：
 *   - 每个顶层子节点有一个内容高度（默认 0，用例显式给）；
 *   - 节点的 getBoundingClientRect().top = 内容偏移 - scrollTop；
 *   - scrollHeight = 内容总高；clientHeight 固定；scrollTop 按真实浏览器夹紧。
 * 这样 historyView 的 contentTopOf（top + scrollTop）就等于内容偏移，
 * 「锚点上方长高多少」是可精确断言的值，不再依赖全 0 矩形。
 */
function installGeometry(container, { viewport = 600 } = {}) {
  const heights = new WeakMap();
  let scrollTop = 0;

  const heightOf = (node) => (heights.has(node) ? heights.get(node) : 0);
  const offsetOf = (node) => {
    let acc = 0;
    for (const child of container.children) {
      if (child === node) return acc;
      acc += heightOf(child);
    }
    return 0;
  };
  const totalHeight = () => container.children.reduce((sum, child) => sum + heightOf(child), 0);
  const maxScroll = () => Math.max(0, totalHeight() - viewport);

  const patch = (node) => {
    if (!node || node.tagName === '#TEXT') return;
    node.getBoundingClientRect = () => ({
      top: offsetOf(node) - scrollTop,
      left: 0,
      right: 400,
      width: 400,
      height: heightOf(node),
      bottom: offsetOf(node) - scrollTop + heightOf(node),
    });
  };

  Object.defineProperty(container, 'clientHeight', { configurable: true, get: () => viewport });
  Object.defineProperty(container, 'scrollHeight', { configurable: true, get: () => totalHeight() });
  /*
   * 真实浏览器里 scrollTop 一改，就会**异步**抛一次 scroll（同一帧内会合并）。
   * 只夹紧不排 echo 的话，「补偿窗口会不会被自己的写入提前打断」根本测不到：
   * historyView 靠 book.written / book.declared 认领自已的写入，取消得靠真实 scroll 事件。
   * 所以这里只排队，由用例在确定的时点显式 flush。
   */
  let pendingEcho = false;
  Object.defineProperty(container, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set(value) {
      const before = scrollTop;
      const next = Number(value) || 0;
      scrollTop = Math.max(0, Math.min(next, maxScroll()));
      if (scrollTop !== before) pendingEcho = true;
    },
  });

  const rawInsert = container.insertBefore.bind(container);
  container.insertBefore = (child, ref) => {
    const out = rawInsert(child, ref);
    patch(child);
    return out;
  };
  const rawAppend = container.appendChild.bind(container);
  container.appendChild = (child) => {
    const out = rawAppend(child);
    patch(child);
    return out;
  };

  return {
    setHeight(node, value) {
      heights.set(node, value);
      patch(node);
    },
    /**
     * 把排队的程序化 scroll echo 真的抛出去（同一帧合并成一次，最多 max 轮防止自我循环）。
     * 返回实际 dispatch 的轮数，用例可以用它证明 echo 路径真的跑过。
     */
    flushEchoes({ max = 6 } = {}) {
      let rounds = 0;
      while (pendingEcho && rounds < max) {
        pendingEcho = false;
        rounds += 1;
        container.dispatchEvent('scroll');
      }
      return rounds;
    },
    get pendingEcho() {
      return pendingEcho;
    },
    heightOf,
    offsetOf,
    totalHeight,
    maxScroll,
    patch,
    get scrollTop() {
      return scrollTop;
    },
    /** 视口内的顶边（= 内容偏移 - scrollTop），补偿是否「保位」就看它有没有变。 */
    topOf: (node) => offsetOf(node) - scrollTop,
  };
}

/** 可推进的注入时钟：只驱动 historyView 的 schedule / cancelSchedule。 */
function createClock() {
  let now = 1000;
  let seq = 1;
  const tasks = new Map();
  return {
    now: () => now,
    schedule(fn, ms) {
      const id = seq += 1;
      tasks.set(id, { at: now + Number(ms || 0), fn });
      return id;
    },
    cancel(id) {
      tasks.delete(id);
    },
    advance(ms) {
      const target = now + Number(ms || 0);
      for (;;) {
        let next = null;
        for (const [id, task] of tasks) {
          if (task.at <= target && (!next || task.at < next.task.at)) next = { id, task };
        }
        if (!next) break;
        tasks.delete(next.id);
        now = next.task.at;
        next.task.fn();
      }
      now = target;
    },
    pending: () => tasks.size,
  };
}

const assistantEntry = (text) => ({
  role: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
  timestamp: '2026-12-01T10:00:00.000Z',
});

const flat = (node) => String(node?.textContent ?? '').replace(/\s+/g, '');

/**
 * 启动一套「真实 renderer + 真实 historyView」。
 * 三态用例给 note 计数桩（只替 noteProgrammaticScroll，append 仍是真 append），
 * 组合用例用真 view（geometry / clock 必须一起给）。
 */
function boot({ stubNote = false, clock = null } = {}) {
  const h = createHarness({ debug: false });
  const transcript = h.getEl('transcript');
  transcript.innerHTML = '';

  const state = {
    session: { sessionId: 's-report', path: 'C:/sessions/report', agentName: 'Hana' },
    userName: '你',
    agentName: 'Hana',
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
  };

  const noteCalls = [];

  let historyView;
  if (stubNote) {
    historyView = {
      append(node) {
        transcript.appendChild(node);
      },
      isPrepending: () => false,
      noteProgrammaticScroll(top) {
        noteCalls.push(top);
        return transcript.scrollTop;
      },
    };
  } else {
    historyView = createHistoryPaginationView({
      document: h.doc,
      container: transcript,
      onLoadOlder: () => {},
      ...(clock
        ? { now: clock.now, schedule: clock.schedule, cancelSchedule: clock.cancel }
        : {}),
    });
  }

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
  });

  const turns = () => transcript.children.filter((node) => node.classList?.contains('turn'));
  return { h, transcript, state, renderer, historyView, noteCalls, turns };
}

/**
 * 用真实 scroll 事件建立「用户上翻」。
 * 先 flush 掉 setup 留下的程序化 echo，再改 scrollTop 并 dispatch：
 * 不排空的话，上一次贴底的回声会被当成用户手势，测试就变成自导自演。
 */
function userScrollTo(transcript, geometry, top) {
  geometry.flushEchoes();
  transcript.scrollTop = top;
  transcript.dispatchEvent('scroll');
}

/* ------------------------------------------------------------------ */
/* 1. 三态                                                              */
/* ------------------------------------------------------------------ */

await t('pinned：普通 scrollToBottom 会跟随到底并报备一次', () => {
  const { h, transcript, renderer, noteCalls } = boot({ stubNote: true });
  const geometry = installGeometry(transcript);
  const content = h.doc.createElement('div');
  content.className = 'turn';
  transcript.appendChild(content);
  geometry.setHeight(content, 3000);

  renderer.scrollToBottom();
  assert.equal(geometry.scrollTop, geometry.maxScroll(), 'pinned 应真的滚到底（被视口夹紧的那一档）');
  assert.equal(noteCalls.length, 1, `pinned 跟随后应报备一次，实际 ${noteCalls.length}`);
});

await t('unpinned：真实 scroll 事件脱钩后，普通调用不写滚动位置、也不报备', () => {
  const { h, transcript, renderer, noteCalls, state } = boot({ stubNote: true });
  const geometry = installGeometry(transcript);
  const content = h.doc.createElement('div');
  content.className = 'turn';
  transcript.appendChild(content);
  geometry.setHeight(content, 3000);

  renderer.scrollToBottom();                       // 先贴底（pinned）
  assert.equal(noteCalls.length, 1, '夹具：贴底那一次应已报备');
  userScrollTo(transcript, geometry, geometry.maxScroll() - 100);  // 真实 scroll 事件：用户上翻
  const topAfterFlip = geometry.scrollTop;
  const callsAfterFlip = noteCalls.length;

  renderer.scrollToBottom();                       // 未跟随：不该动
  assert.equal(geometry.scrollTop, topAfterFlip, 'unpinned 下普通调用不能改 scrollTop');
  assert.equal(noteCalls.length, callsAfterFlip, 'unpinned 下普通调用不能报备');

  // 真实调用路径（流式正文）同样不该报备
  renderer.startAssistantTurn();
  renderer.addAssistantText('新的一段正文');
  assert.equal(geometry.scrollTop, topAfterFlip, '上翻后流式正文不能把用户拽到底');
  assert.equal(noteCalls.length, callsAfterFlip, '上翻后流式正文不能报备');
  assert.ok(state.turn, '夹具：正文应写进实时轮');
});

await t('unpinned + force=true：仍按原语义重新跟随并报备', () => {
  const { h, transcript, renderer, noteCalls } = boot({ stubNote: true });
  const geometry = installGeometry(transcript);
  const content = h.doc.createElement('div');
  content.className = 'turn';
  transcript.appendChild(content);
  geometry.setHeight(content, 3000);

  renderer.scrollToBottom();
  userScrollTo(transcript, geometry, geometry.maxScroll() - 100);
  const callsAfterFlip = noteCalls.length;

  renderer.scrollToBottom(true);
  assert.equal(geometry.scrollTop, geometry.maxScroll(), 'force=true 必须重新贴底');
  assert.equal(noteCalls.length, callsAfterFlip + 1, 'force=true 必须报备一次');
});

/* ------------------------------------------------------------------ */
/* 2. 阅读历史：前插后锚点保持 + 晚到高度仍补偿                            */
/* ------------------------------------------------------------------ */

await t('阅读历史前插：旧锚点保持，晚到高度仍补偿（补偿窗口没有被自己的写入打断）', () => {
  const clock = createClock();
  const { h, transcript, renderer, historyView } = boot({ clock });
  const geometry = installGeometry(transcript);

  /*
   * 用一段长历史作为「用户正在读的地方」：内容 3000、视口 600，贴底后 maxScroll=2400，
   * 用户停 1800（离底 600px，远超 scrollPin 的 160px 阈值），
   * 这样补偿后的 echo 不会把 scrollPin 重新挂回近底分支，避免把「近底重挂」混进本用例。
   */
  renderer.startAssistantTurn();
  renderer.addAssistantText('最新的正文');
  const latestTurn = transcript.children.find((node) => node.classList?.contains('turn'));
  assert.ok(latestTurn, '夹具：应有最新一轮');
  geometry.setHeight(latestTurn, 3000);

  renderer.scrollToBottom();                        // 贴底 → scrollTop = maxScroll = 2400
  assert.equal(geometry.scrollTop, 2400, '夹具：贴底后 scrollTop 应是 2400');
  userScrollTo(transcript, geometry, 1800);         // 真实 scroll：用户上翻，脱钩
  assert.equal(geometry.scrollTop, 1800, '夹具：上翻后 scrollTop 应是 1800');
  const anchorTopBefore = geometry.topOf(latestTurn);

  // 生产顺序（conversation-controller 1257–1286）：renderEntry… → endHistoryPage → view.endPrepend
  renderer.beginHistoryPage({ preserveLiveTurn: true });
  historyView.beginPrepend();
  renderer.renderEntry(assistantEntry('历史一'));
  renderer.renderEntry(assistantEntry('历史二'));
  const historyTurn = transcript.children.find(
    (node) => node.classList?.contains('turn') && flat(node).includes('历史一'),
  );
  assert.ok(historyTurn, '夹具：历史轮应插在锚点前');
  geometry.setHeight(historyTurn, 600);             // 这一页撑出 600px
  renderer.endHistoryPage({ preserveLiveTurn: true });
  historyView.endPrepend();

  // endPrepend 的同步写入会排一次异步 scroll echo：真实浏览器一定会抛，
  // 补偿窗口靠 book.written 认领它；不 flush 就证明不了 G7。
  const echoRounds = geometry.flushEchoes();
  assert.ok(echoRounds >= 1, `夹具：同步补偿应排出异步 scroll echo，实际 ${echoRounds} 轮`);

  assert.equal(geometry.topOf(latestTurn), anchorTopBefore, '同步补偿 + echo 后旧锚点必须停在原位');
  assert.equal(geometry.scrollTop, 2400, '同步补偿应把插进来的 600px 加进 scrollTop（1800 → 2400）');

  // 晚到的高度（图片 / 卡片）：锚点上方又多 150px，补偿窗口不能已被自己的 echo 打断
  geometry.setHeight(historyTurn, 750);
  clock.advance(100);                               // 推进一拍采样（sampleMs=100）
  assert.equal(geometry.topOf(latestTurn), anchorTopBefore, '晚到高度补偿后锚点仍必须停在原位');
  assert.equal(geometry.scrollTop, 2550, '晚到 150px 应补进 scrollTop（2400 → 2550）');

  historyView.dispose();
});

/* ------------------------------------------------------------------ */
/* 3. 生成中上翻：前插 + 继续正文，不拉底；真用户滚动终止补偿               */
/* ------------------------------------------------------------------ */

await t('生成中上翻前插：实时轮身份与正文不变、不拉到底；真用户滚动后停止补偿', async () => {
  const clock = createClock();
  const { h, transcript, state, renderer, historyView } = boot({ clock });
  const geometry = installGeometry(transcript);

  // 同用例 4：用长历史把用户放在离底远超 160px 的位置，避免补偿 echo 撞上近底重挂。
  renderer.startAssistantTurn();
  renderer.addAssistantText('实时正文');
  const liveTurn = state.turn;
  const liveBody = state.turnBody;
  assert.ok(liveTurn, '夹具：应有实时轮');
  geometry.setHeight(liveTurn, 3000);

  renderer.scrollToBottom();
  userScrollTo(transcript, geometry, 1800);         // 生成中上翻
  const liveTopBefore = geometry.topOf(liveTurn);

  renderer.beginHistoryPage({ preserveLiveTurn: true });
  historyView.beginPrepend();
  renderer.renderEntry(assistantEntry('历史正文'));
  const historyTurn = transcript.children.find(
    (node) => node.classList?.contains('turn') && flat(node).includes('历史正文'),
  );
  assert.ok(historyTurn, '夹具：历史轮应插进来');
  geometry.setHeight(historyTurn, 400);
  renderer.endHistoryPage({ preserveLiveTurn: true });
  historyView.endPrepend();

  const echoRounds = geometry.flushEchoes();
  assert.ok(echoRounds >= 1, `夹具：同步补偿应排出异步 scroll echo，实际 ${echoRounds} 轮`);
  assert.equal(geometry.topOf(liveTurn), liveTopBefore, '前插 + echo 后实时轮在视口里的位置不能变');
  assert.equal(geometry.scrollTop, 2200, '前插 400px 应补进 scrollTop（1800 → 2200）');
  assert.ok(state.turn === liveTurn, '页边界结束后必须还原成同一份实时轮引用');
  assert.ok(state.turnBody === liveBody, '实时轮正文节点必须是原来那一个');

  // 继续正文：必须写回原轮，且不能把用户拽到底
  renderer.addAssistantText('继续');
  await h.settle(4);
  assert.ok(flat(liveTurn).includes('实时正文继续'), `delta 应续进实时轮，实际：${flat(liveTurn)}`);
  assert.ok(!flat(historyTurn).includes('继续'), 'delta 不能落进历史轮');
  assert.equal(geometry.scrollTop, 2200, '上翻状态下的 delta 不能拉到底');

  // 锚点**下方**长高（实时轮继续变长）：不该被当成 prepend 高度补，位置必须不动
  geometry.setHeight(liveTurn, 3300);
  clock.advance(100);
  assert.equal(geometry.scrollTop, 2200, '锚点下方长高不能补 scrollTop');
  assert.equal(geometry.topOf(liveTurn), liveTopBefore, '下方长高时实时轮在视口里的位置也不能变');

  // 真用户滚动：补偿窗口必须立刻收手
  userScrollTo(transcript, geometry, 1500);
  geometry.setHeight(historyTurn, 600);             // 锚点上方又长高 200px
  clock.advance(200);
  assert.equal(geometry.scrollTop, 1500, '用户自己滚过之后不能再补（scrollTop 必须停在 1500）');

  historyView.dispose();
});

if (bad > 0) {
  console.error(`\nFAILED: ${bad} tests failed.`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
