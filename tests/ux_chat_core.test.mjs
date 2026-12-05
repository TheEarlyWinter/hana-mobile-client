/* tests/ux_chat_core.test.mjs — chat-core 六项 测试机 真机修复回归测试
 *
 * 覆盖：
 *   1. P0 返回层级：codePanel / codeFolderPicker / filePreview 打开时 HanaMobile.back() 逐层关闭且留在会话内；
 *   2. P0 长对话含交互卡片打开时异步撑高贴底（createInitialBottomSettler 单元 + app 集成）；
 *   3. P0 空会话「加载中…」不与「这个会话还没有消息。」同屏（historyPaginationView + conversation-controller）；
 *   4. P1 沉静视图展开可看真实思考块、折叠态不再垂出多余工具行、不虚报空思考次数；
 *   5. 输入工具栏浮层（思考/模型/会话控制）对齐到整个 composer 卡片上方，不再遮挡 textarea；
 *   6. 视觉与交互打磨：回底按钮避让、斜杠列表底部柔和裁切、消息菜单消除首项焦点蓝框并支持「自由选词」。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHarness } from './support/app_harness.mjs';
import { createInitialBottomSettler } from '../web/scroll-to-bottom.js';
import { createHistoryPaginationView } from '../web/history-pagination-view.js';
import { createChatRenderer } from '../web/chat-renderer.js';
import { sereneSummary } from '../web/turn-summary.js';
import { createAnchoredPopover } from '../web/anchored-popover.js';
import { actionsForMessage, createMessageActionsMenu, runMessageAction } from '../web/message-actions.js';
import { openFilePreview } from '../web/file-preview.js';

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

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/* ================================================================== */
/* 1. 静态 CSS 结构回归（Bug #4 / #5 / #6）                           */
/* ================================================================== */

await t('CSS：沉静视图折叠态收起全部 .meta-body，展开态保留 .meta-think 可见', () => {
  const styleCss = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8');
  assert.match(styleCss, /\.turn-meta\.collapsed\s+\.meta-body\s*\{\s*display:\s*none\s*;/);
  assert.doesNotMatch(styleCss, /\.turn-meta\.collapsed\s+\.meta-body\s*>\s*:not\(\.meta-tool\.last\)/);
  assert.doesNotMatch(styleCss, /\.turn-meta\.serene\s+\.meta-think[\s\S]*?display:\s*none\s*;/);
});

await t('CSS：回底按钮避让右侧与底边，斜杠列表底部带柔和渐变裁切与留白，消息面板取消初始焦点蓝框', () => {
  const styleCss = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8');
  const slashCss = readFileSync(new URL('../web/slash-commands.css', import.meta.url), 'utf8');
  const scCss = readFileSync(new URL('../web/session-controls.css', import.meta.url), 'utf8');
  const msgCss = readFileSync(new URL('../web/message-actions.css', import.meta.url), 'utf8');

  assert.match(styleCss, /\.scroll-bottom-btn\s*\{[\s\S]*?right:\s*var\(--space-8\)/);
  assert.match(styleCss, /\.scroll-bottom-btn\s*\{[\s\S]*?bottom:\s*calc\(100%\s*\+\s*var\(--scroll-bottom-gap\)\s*\+\s*var\(--space-4\)\)/);

  assert.match(slashCss, /\.slash-commands-list\s*\{[\s\S]*?scroll-padding-bottom:\s*var\(--space-16/);
  assert.match(slashCss, /\.slash-commands-list\s*\{[\s\S]*?mask-image:\s*linear-gradient\(to bottom,/);

  assert.match(scCss, /\.session-controls-surface\s*\{[\s\S]*?\+\s*124px\)/);

  assert.match(msgCss, /\.msg-actions-panel:focus[\s\S]*?outline:\s*none\s*;/);
  assert.match(msgCss, /\.msg-actions-item:focus:not\(:focus-visible\)[\s\S]*?outline:\s*none\s*;/);
  assert.match(msgCss, /\.msg-select-text\s*\{[\s\S]*?user-select:\s*text\s*;/);
});

/* ================================================================== */
/* 2. Bug #2 单元：createInitialBottomSettler 异步卡片撑高贴底与主动上滑解除 */
/* ================================================================== */

await t('InitialBottomSettler：卡片异步撑高时自动补滚到底并回调隐藏按钮，用户上滑立即解除', async () => {
  const boxListeners = new Map();
  const winListeners = new Map();
  let currentTime = 1000;
  let timers = [];
  let settledCount = 0;

  const box = {
    scrollHeight: 1400,
    clientHeight: 800,
    scrollTop: 600,
    addEventListener(type, fn) {
      if (!boxListeners.has(type)) boxListeners.set(type, []);
      boxListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (boxListeners.has(type)) boxListeners.set(type, boxListeners.get(type).filter((f) => f !== fn));
    },
    querySelectorAll() { return []; },
  };
  const winObj = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (winListeners.has(type)) winListeners.set(type, winListeners.get(type).filter((f) => f !== fn));
    },
  };

  let observedTargets = [];
  class FakeResizeObserver {
    constructor(cb) { this.cb = cb; }
    observe(target) { observedTargets.push(target); }
    disconnect() { observedTargets = []; }
  }

  const settler = createInitialBottomSettler({
    container: box,
    scrollToBottom: () => {
      box.scrollTop = Math.max(0, box.scrollHeight - box.clientHeight);
    },
    onSettled: () => { settledCount += 1; },
    now: () => currentTime,
    setTimer: (fn, ms) => {
      const entry = { at: currentTime + ms, fn, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimer: (entry) => { if (entry) entry.cleared = true; },
    windowObj: winObj,
    ResizeObserverCtor: FakeResizeObserver,
    maxWindowMs: 5000,
    transitionFollowupMs: 220,
  });

  assert.equal(settler.arm(), true);
  assert.equal(settler.isArmed(), true);

  // 1) 卡片异步挂载并撑高容器
  box.scrollHeight = 2200;
  settler.notifyLayoutGrowth({ querySelectorAll: () => [] });
  assert.equal(box.scrollTop, 1400, '卡片挂载通知后应立即补滚到底部');
  assert.ok(settledCount >= 1);

  // 2) iframe postMessage 上报 __hanaCardHeight 后再撑高 + CSS 过渡二次检查
  box.scrollHeight = 2900;
  for (const fn of winListeners.get('message') || []) {
    fn({ data: { __hanaCardHeight: 900 } });
  }
  await delay(0);
  assert.equal(box.scrollTop, 2100, '__hanaCardHeight 后应补滚到新底部');

  // 模拟过渡结束后的再次长高，由 followup 定时器接住
  box.scrollHeight = 3020;
  currentTime += 225;
  for (const entry of timers.filter((e) => !e.cleared && e.at <= currentTime)) {
    entry.cleared = true;
    entry.fn();
  }
  assert.equal(box.scrollTop, 2220, '过渡跟进定时器应兜住 CSS height transition 后的余量');

  // 3) 用户主动上滑：立即解除贴底，此后卡片继续长高也不抢滚动条
  box.scrollTop = 1500;
  for (const fn of boxListeners.get('scroll') || []) fn({ type: 'scroll' });
  assert.equal(settler.isArmed(), false, '用户主动上滑后必须立刻解除贴底守卫');

  box.scrollHeight = 3600;
  settler.notifyLayoutGrowth();
  assert.equal(box.scrollTop, 1500, '解除后不得再强制拉回底部');
});

/* ================================================================== */
/* 3. Bug #3 单元：historyPaginationView 空态时不显示「加载中…」       */
/* ================================================================== */

await t('historyPaginationView：容器已显示 .msg-empty-hint 且无更多历史时，loading 不再顶出「加载中…」', () => {
  const uh = createHarness();
  const box = uh.makeNode('div', 'unit-transcript');
  const view = createHistoryPaginationView({
    document: uh.doc,
    container: box,
    onLoadOlder: () => {},
  });

  const hint = uh.makeNode('div');
  hint.className = 'msg-system msg-empty-hint';
  hint.dataset.emptyHint = '1';
  hint.textContent = '这个会话还没有消息。';
  box.appendChild(hint);

  view.setState({ loading: true, hasMore: false, error: null, phase: 'initial' });
  const bar = box.querySelector('.history-pagination-bar');
  assert.ok(bar, '控制带节点存在');
  assert.equal(bar.hidden, true, '空态提示在屏上时 loading 状态不能把控制带显示出来');

  // 对照：出错后重试仍可显示控制带
  view.setState({ loading: false, hasMore: false, error: new Error('fail'), phase: 'initial' });
  assert.equal(bar.hidden, false, '报错时应正常显示重试入口');
});

/* ================================================================== */
/* 4. Bug #4 单元：沉静视图多段思考展示与空白思考不虚报                 */
/* ================================================================== */

await t('沉静视图：3 次思考 · 3 项操作生成 3 个独立 .meta-think 块；空白思考不虚报计数', () => {
  const rh = createHarness({ debug: false });
  const transcript = rh.getEl('transcript');
  transcript.innerHTML = '';
  const state = {
    session: { sessionId: 's-serene', path: 'C:/sessions/s-serene.jsonl' },
    agentName: 'Hana',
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
  };
  const renderer = createChatRenderer({
    state,
    getElement: (id) => rh.getEl(id),
    getHistoryView: () => null,
    cardController: { render: () => rh.makeNode('div') },
    fileUrls: { forFile: async () => ({ readUrl: null, downloadUrl: null }) },
    paintAvatar: () => {},
    agentAvatarUrlById: () => '',
    userAvatarUrl: () => '',
    flash: () => {},
    onBusyChange: () => {},
    formatSereneSummary: sereneSummary,
  });
  renderer.setViewMode('serene');

  // 1) 三段思考 + 三次工具
  renderer.startAssistantTurn();
  renderer.addThinking('第一步：定位路由');
  renderer.addTool('read', undefined, '运行中', 'c1', { file_path: 'a.js' });
  renderer.finishTool('c1', true);
  renderer.addThinking('第二步：检查边界');
  renderer.addTool('bash', undefined, '运行中', 'c2', { command: 'node test' });
  renderer.finishTool('c2', true);
  renderer.addThinking('第三步：补全测试');
  renderer.addTool('edit', undefined, '运行中', 'c3', { file_path: 'b.js' });
  renderer.finishTool('c3', true);
  renderer.addAssistantText('修改已完成。');
  renderer.finishTurn();

  const meta = transcript.querySelector('.turn-meta');
  assert.ok(meta.classList.contains('collapsed'), '沉静视图默认应折叠');
  const summaryText = meta.querySelector('summary').textContent;
  assert.match(summaryText, /3 次思考\s*·\s*3 项操作/, `摘要计数应为 3 次思考 · 3 项操作，实际：${summaryText}`);

  const thinkNodes = meta.querySelectorAll('.meta-think');
  assert.equal(thinkNodes.length, 3, '展开区应保留 3 个独立 .meta-think 块');
  assert.equal(thinkNodes[0].textContent, '第一步：定位路由');
  assert.equal(thinkNodes[1].textContent, '第二步：检查边界');
  assert.equal(thinkNodes[2].textContent, '第三步：补全测试');

  // 2) 空/纯空白思考不应虚报「1 次思考」
  renderer.startAssistantTurn();
  renderer.startThinking();
  renderer.addThinking('   \n\t  ');
  renderer.endThinking();
  renderer.addTool('read', undefined, '运行中', 'c4', { file_path: 'c.js' });
  renderer.finishTool('c4', true);
  renderer.finishTurn();

  const metas = transcript.querySelectorAll('.turn-meta');
  const secondMeta = metas[1];
  assert.equal(secondMeta.querySelectorAll('.meta-think').length, 0, '纯空白思考不得生成空的 .meta-think');
  const secondSummary = secondMeta.querySelector('summary').textContent;
  assert.equal(secondSummary, '1 项操作', `无真实思考内容时不得虚报思考次数，实际：${secondSummary}`);
});

/* ================================================================== */
/* 5. Bug #5 单元：输入区工具栏 Popover 对齐到整张 composer 卡片上方     */
/* ================================================================== */

await t('anchored-popover：输入卡片内按钮的浮层锚到卡片顶边上方，不遮挡 textarea 正文', () => {
  const ph = createHarness();
  ph.window.innerWidth = 400;
  ph.window.innerHeight = 844;
  ph.visualViewport.width = 400;
  ph.visualViewport.height = 844;
  ph.visualViewport.offsetTop = 0;
  ph.visualViewport.offsetLeft = 0;
  ph.doc.defaultView = ph.window;

  const homeCard = ph.makeNode('div');
  homeCard.className = 'home-composer-card';
  homeCard.getBoundingClientRect = () => ({ left: 16, top: 640, width: 368, height: 120, right: 384, bottom: 760 });

  const homeBtn = ph.makeNode('button', 'btnHomeThinking');
  homeBtn.getBoundingClientRect = () => ({ left: 120, top: 720, width: 32, height: 30, right: 152, bottom: 750 });
  homeCard.appendChild(homeBtn);
  ph.body.appendChild(homeCard);

  const pop = createAnchoredPopover({
    document: ph.doc,
    rootId: 'testPopover',
    rootClass: 'test-popover',
    backdropClass: 'test-popover-backdrop',
    surfaceClass: 'test-popover-surface',
    ariaLabel: '测试浮层',
    fallbackTriggerByTarget: { home: 'btnHomeThinking', chat: 'btnHomeThinking' },
    clampMaxHeight: true,
  });
  pop.surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 240, height: 120, right: 240, bottom: 120 });

  pop.open('home', homeBtn);
  const bottomCss = parseFloat(pop.surface.style.bottom);
  const surfaceBottomY = 844 - bottomCss;
  assert.ok(surfaceBottomY <= 640 - 10 + 0.01, `浮层下沿 (${surfaceBottomY}) 必须落在卡片顶边 (640) 之上，不能压住 textarea`);
  pop.close();

  // 对照：顶部栏按钮（不在 composer-card 内）仍按按钮自身矩形向下展开
  const headerBtn = ph.makeNode('button', 'btnHeaderMenu');
  headerBtn.getBoundingClientRect = () => ({ left: 320, top: 16, width: 36, height: 36, right: 356, bottom: 52 });
  ph.body.appendChild(headerBtn);
  pop.open('chat', headerBtn);
  assert.equal(pop.surface.style.top, '60px', '顶栏按钮应按按钮自身下沿 52 + 8 向下展开');
  pop.close();
});

/* ================================================================== */
/* 6. Bug #6 单元：消息长按去焦点蓝框 + 「自由选词」弹层交互             */
/* ================================================================== */

await t('message-actions：打开不聚焦首项按钮，包含「自由选词」且打开可选中文本弹层', async () => {
  const mh = createHarness();
  const focusCalls = [];
  const origCreateElement = mh.doc.createElement.bind(mh.doc);
  mh.doc.activeElement = null;
  mh.doc.createElement = (tag) => {
    const node = origCreateElement(tag);
    node.focus = (opts) => {
      focusCalls.push({ node, opts: opts || null });
      mh.doc.activeElement = node;
    };
    return node;
  };
  const runs = [];

  // 纯函数契约：未开启 enableExport/enableSelectText 时保持原列表；开启后含 select-text
  const plain = actionsForMessage({ role: 'assistant', text: '色号 #537D96' }, { session: { path: '/a' } });
  assert.equal(plain.actions.some((a) => a.id === 'select-text'), false);

  const withExport = actionsForMessage(
    { role: 'assistant', text: '色号 #537D96 命令 ls -la' },
    { session: { path: '/a' }, enableExport: true },
  );
  assert.equal(withExport.actions[1]?.id, 'select-text');
  assert.equal(withExport.actions[1]?.label, '自由选词');

  const delegated = await runMessageAction(withExport.actions[1]);
  assert.equal(delegated.ok, true);
  assert.equal(delegated.code, 'select-text-delegated');

  // 菜单与自由选词弹层交互
  const menu = createMessageActionsMenu({
    mount: mh.body,
    document: mh.doc,
    onRun: (payload) => runs.push(payload),
  });

  const msgText = '第一行包含命令 npm run typecheck:gate\n第二行包含色号 #537D96';
  assert.equal(menu.open({
    message: { role: 'assistant', text: msgText, isLastAssistant: true },
    context: { session: { path: '/a' }, enableExport: true },
  }), true);

  const copyBtn = mh.body.querySelectorAll('.msg-actions-item').find((n) => n.getAttribute('data-action') === 'copy');
  const panel = mh.body.querySelector('.msg-actions-panel');
  assert.ok(copyBtn && panel);
  assert.equal(panel.tabIndex, -1);
  assert.notEqual(mh.doc.activeElement, copyBtn, '打开菜单时不得直接把焦点打在第一项「复制全文」上');
  assert.equal(mh.doc.activeElement, panel, '焦点应停留在无轮廓容器 .msg-actions-panel');
  assert.equal(focusCalls.some((c) => c.node === copyBtn), false, '不得对第一项按钮调用 focus()');

  const selectBtn = mh.body.querySelectorAll('.msg-actions-item').find((n) => n.getAttribute('data-action') === 'select-text');
  assert.ok(selectBtn, '菜单应包含「自由选词」入口');
  assert.equal(selectBtn.textContent, '自由选词');

  selectBtn.dispatchEvent({ type: 'click' });
  assert.equal(runs.length, 0, '点击「自由选词」应在菜单内部接管，不应触发 onRun');
  assert.equal(menu.isOpen(), true, '自由选词弹层打开期间 menu.isOpen() 必须保持为 true');
  assert.equal(mh.body.querySelector('.msg-actions').hidden, true, '底部的操作单应已收起');

  const selectRoot = mh.body.querySelector('.msg-select');
  assert.ok(selectRoot && selectRoot.hidden === false, '应显示 .msg-select 自由选词弹层');
  assert.equal(selectRoot.querySelector('.msg-select-text').textContent, msgText, '正文必须原样展示且可自由选中');

  // 关闭动作
  selectRoot.querySelector('.msg-select-close').dispatchEvent({ type: 'click' });
  assert.equal(menu.isOpen(), false);
  assert.equal(selectRoot.hidden, true);
});

/* ================================================================== */
/* 7. App 端到端集成（Bug #1 返回层级 / Bug #2 卡片贴底 / Bug #3 空态） */
/* ================================================================== */

const appH = createHarness({ debug: true });
const SESSION_CODE = {
  sessionId: 'sess-code-1',
  path: 'C:/sessions/code-1.jsonl',
  title: 'Code 调试',
  namespace: 'code',
  cwd: 'C:/repo/hana-mobile',
  agentId: 'agent-1',
  agentName: 'Hana',
};
const SESSION_EMPTY = {
  sessionId: 'sess-empty-back',
  path: 'C:/sessions/empty-back.jsonl',
  title: '空白会话',
  namespace: 'home',
  messageCount: 0,
  agentId: 'agent-1',
  agentName: 'Hana',
};
const SESSION_CARD = {
  sessionId: 'sess-card-long',
  path: 'C:/sessions/card-long.jsonl',
  title: '查看附件内容',
  namespace: 'home',
  messageCount: 2,
  agentId: 'agent-1',
  agentName: 'Hana',
};

let holdHistoryDeferred = null;
let cardHistoryPayload = {
  messages: [
    { id: 'u1', role: 'user', content: '打开大卡片', timestamp: '2026-11-19T10:00:00.000Z' },
    {
      id: 'a1',
      role: 'assistant',
      timestamp: '2026-11-19T10:00:02.000Z',
      content: [
        { type: 'text', text: '下面是你的交互卡片：' },
        {
          type: 'toolResult',
          toolName: 'show_card',
          details: { cardId: 'card-big-1', title: '长内容卡片', code: '<div>Big Card</div>' },
        },
      ],
    },
  ],
  blocks: [],
  hasMore: false,
};

appH.setFetch(async (url) => {
  const path = String(url).split('?')[0];
  if (path === '/api/web-auth/session') {
    return appH.jsonRes({ authenticated: true, principal: { id: 'u-ux' } });
  }
  if (path === '/api/mobile/bootstrap') {
    return appH.jsonRes({
      agents: [{ id: 'agent-1', name: 'Hana', isPrimary: true, chatModel: 'deepseek-v4.1-flash' }],
      userName: '测试用户',
      homeFolder: 'C:/work',
    });
  }
  if (path === '/api/sessions') return appH.jsonRes([SESSION_CODE, SESSION_EMPTY, SESSION_CARD]);
  if (path === '/api/models') {
    return appH.jsonRes({ models: [{ id: 'deepseek-v4.1-flash', provider: 'deepseek', name: 'DeepSeek V4.1 Flash' }], activeModel: null });
  }
  if (path === '/api/sessions/thinking') {
    return appH.jsonRes({ thinkingLevel: 'medium', thinkingLevels: ['off', 'medium', 'high'] });
  }
  if (path === '/api/git/status' || path === '/api/code/status') {
    return appH.jsonRes({ ok: true, branch: 'main', dirty: false, changes: [], worktrees: [] });
  }
  if (path === '/api/workspace/roots') {
    return appH.jsonRes({ workspaces: [{ mountId: 'repo', label: 'repo', nativeRootPath: 'C:/repo/hana-mobile' }] });
  }
  if (path === '/api/sessions/messages') {
    if (String(url).includes('empty-back') && holdHistoryDeferred) {
      const gate = holdHistoryDeferred;
      holdHistoryDeferred = null;
      return gate.promise;
    }
    if (String(url).includes('card-long')) {
      return appH.jsonRes(cardHistoryPayload);
    }
    return appH.jsonRes({ messages: [], blocks: [], hasMore: false });
  }
  return appH.jsonRes({});
});

const hana = await appH.loadApp();
await appH.waitFor(() => hana.S.currentAgent, 'app 初始化完成');

await t('App 集成：首页模型名称规范化与 Bug #1 仓库现状 / 目录选择 / 文件预览返回不退出会话', async () => {
  assert.equal(appH.getEl('homeModelName').textContent, 'Deepseek V4.1 Flash', '冷启动 slug 应被 formatModelDisplayName 格式化');

  // 打开代码目录选择器后按返回：只关选择器，不退 App
  appH.getEl('btnNamespaceCode').dispatchEvent({ type: 'click' });
  appH.getEl('btnNewChat').dispatchEvent({ type: 'click' });
  await appH.settle(4);
  assert.ok(appH.body.querySelector('.code-folder-root'), '应弹出代码目录选择器');
  assert.equal(appH.window.HanaMobile.back(), true, '目录选择器打开时返回键应被消费');
  assert.equal(appH.body.querySelector('.code-folder-root'), null, '按返回应关闭目录选择器');
  appH.getEl('btnNamespaceHome').dispatchEvent({ type: 'click' });

  // 进入 Code 会话
  await hana.openSession(SESSION_CODE);
  await appH.settle(5);
  assert.equal(appH.getEl('view-chat').hidden, false);
  assert.equal(hana.S.session.sessionId, SESSION_CODE.sessionId);

  // 打开「仓库现状」后按一次返回：只关仓库面板，留在 Code 会话内
  appH.getEl('btnRepo').dispatchEvent({ type: 'click' });
  await appH.settle(5);
  assert.ok(appH.body.querySelector('.code-panel-root'), '点击仓库入口应打开 codePanel');

  assert.equal(appH.window.HanaMobile.back(), true, 'codePanel 打开时按返回应被消费');
  assert.equal(appH.body.querySelector('.code-panel-root'), null, '按一次返回必须关闭 codePanel');
  assert.equal(appH.getEl('view-chat').hidden, false, '关闭 codePanel 后必须仍停留在聊天会话内');
  assert.equal(hana.S.session.sessionId, SESSION_CODE.sessionId, '关闭 codePanel 不得清掉当前 Code 会话');

  // 打开文件预览 sheet 后按一次返回：只关预览，不退会话
  void openFilePreview({
    file: { name: 'note.md' },
    readUrl: '/api/workspace/file?path=note.md',
  });
  await appH.settle(3);
  const previewEl = appH.body.querySelector('.file-preview');
  assert.ok(previewEl && previewEl.hidden === false, '文件预览 sheet 应打开');
  assert.equal(appH.window.HanaMobile.back(), true);
  assert.equal(previewEl.hidden, true, '按返回应只关闭文件预览');
  assert.equal(appH.getEl('view-chat').hidden, false);

  // 动作确认弹窗优先级高于图片灯箱（z-index 9999 > 灯箱）
  let confirmCancelled = false;
  const origIsOpen = hana.actionConfirmation.isOpen;
  const origCancelAll = hana.actionConfirmation.cancelAll;
  hana.actionConfirmation.isOpen = () => true;
  hana.actionConfirmation.cancelAll = () => { confirmCancelled = true; };
  assert.equal(appH.window.HanaMobile.back(), true);
  assert.equal(confirmCancelled, true, '确认弹窗打开时返回键应优先消费');
  hana.actionConfirmation.isOpen = origIsOpen;
  hana.actionConfirmation.cancelAll = origCancelAll;

  // 打开消息长按菜单「自由选词」弹层后按系统返回：只关自由选词弹层，留在会话内
  const userTurn = hana.appendUser('选词测试句子 #537D96');
  appH.getEl('transcript').dispatchEvent('contextmenu', { target: userTurn });
  assert.equal(hana.messageActionsMenu.isOpen(), true);
  const selectMenuBtn = appH.body.querySelectorAll('.msg-actions-item')
    .find((n) => n.getAttribute('data-action') === 'select-text');
  assert.ok(selectMenuBtn, '真实会话菜单应提供「自由选词」入口');
  selectMenuBtn.dispatchEvent({ type: 'click' });
  assert.equal(hana.messageActionsMenu.isOpen(), true, '进入自由选词弹层时菜单应仍判定为打开');
  assert.equal(appH.window.HanaMobile.back(), true, '自由选词打开时返回键应消费并关闭它');
  assert.equal(hana.messageActionsMenu.isOpen(), false);
  assert.equal(appH.getEl('view-chat').hidden, false, '关闭自由选词后必须留在会话内');

  // 再次返回：从 Code 会话退回首页列表
  assert.equal(appH.window.HanaMobile.back(), true);
  assert.equal(appH.getEl('view-list').hidden, false);
  assert.equal(hana.S.session, null);

  // 首页直接打开工作区，按返回应先关闭工作区而非退出 App
  appH.getEl('homeWorkspaceChip').dispatchEvent({ type: 'click' });
  await appH.settle(4);
  assert.equal(hana.workspaceView.isOpen(), true, '点击首页工作区芯片应打开 workspaceView');
  assert.equal(appH.window.HanaMobile.back(), true, '首页工作区打开时返回键应只关闭工作区');
  assert.equal(hana.workspaceView.isOpen(), false);
  assert.equal(appH.window.HanaMobile.back(), false, '首页无弹层时返回键交回原生');
});

await t('App 集成：Bug #3 空会话后台重载挂起期间不出现「加载中…」', async () => {
  await hana.openSession(SESSION_EMPTY);
  await appH.settle(6);
  const transcript = appH.getEl('transcript');
  assert.equal(transcript.querySelectorAll('.msg-empty-hint').length, 1, '空会话应已渲染空态提示');

  const gate = deferred();
  holdHistoryDeferred = gate;
  const reloading = hana.loadHistory({ fresh: true, silentBusy: true });
  await appH.settle(4);

  const bar = transcript.querySelector('.history-pagination-bar');
  assert.equal(bar.hidden, true, '空提示在屏上且后台同步挂起时，分页条「加载中…」必须保持隐藏');
  assert.equal(transcript.querySelectorAll('.msg-empty-hint').length, 1);

  gate.resolve(appH.jsonRes({ messages: [], blocks: [], hasMore: false }));
  await reloading;
  await appH.settle(4);
  assert.equal(bar.hidden, true);
  appH.window.HanaMobile.back();
});

await t('App 集成：Bug #2 长对话含 show_card 时，卡片异步挂载并报高后自动补滚到底并隐藏 ↓', async () => {
  const transcript = appH.getEl('transcript');
  let rawTop = 0;
  Object.defineProperty(transcript, 'scrollTop', {
    configurable: true,
    enumerable: true,
    get: () => rawTop,
    set(val) {
      const max = Math.max(0, (Number(transcript.scrollHeight) || 0) - (Number(transcript.clientHeight) || 0));
      rawTop = Math.min(max, Math.max(0, Number(val) || 0));
    },
  });
  transcript.clientHeight = 700;
  transcript.scrollHeight = 1500;
  transcript.scrollTop = 0;

  await hana.openSession(SESSION_CARD);
  await appH.waitFor(() => transcript.querySelector('iframe.card-frame'), '异步卡片 iframe 应挂载进 transcript');
  const beforeGrowthTop = transcript.scrollTop;
  assert.equal(beforeGrowthTop, 800, '首次渲染完应先落在初始底部 1500 - 700 = 800');

  // 模拟卡片异步加载与内容撑高 + iframe __hanaCardHeight 回调
  transcript.scrollHeight = 2650;
  const frame = transcript.querySelector('iframe.card-frame');
  appH.doc.defaultView = appH.window;
  appH.fireWindow('message', { data: { __hanaCardHeight: 920 }, source: frame.contentWindow || null });
  transcript.dispatchEvent('load');
  await appH.settle(6);

  assert.equal(
    transcript.scrollTop,
    1950,
    `长对话卡片撑高后应自动贴底 (${transcript.scrollTop} vs 1950)`,
  );
  const scrollBtn = appH.getEl('composer').querySelector('.scroll-bottom-btn');
  if (scrollBtn) {
    assert.equal(scrollBtn.classList.contains('is-visible'), false, '自动贴底后右下角 ↓ 按钮应同步隐藏');
  }

  appH.window.HanaMobile.back();
});

if (bad > 0) {
  console.log(`\n${bad} 个用例失败`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
