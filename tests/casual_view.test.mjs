/* tests/casual_view.test.mjs — Hana 宿主闲聊（Casual Chat）视图层测试
 *
 * 测试覆盖：
 * 1. 8 种 item.kind 各渲染出对应节点（voice 走文字兜底）
 * 2. 未知 kind 不崩，安全退化为灰色占位
 * 3. 自己与对方气泡分侧（.casual-row--user 与 .casual-row--agent）及连续气泡圆角修饰
 * 4. pending / failed 标记与点击失败重试（onRetry）
 * 5. typing 状态的显示与隐藏
 * 6. unread 分隔线位置计算（从末尾往前数 unread 条前插入「以下为新消息」）
 * 7. 输入框交互：回车发送、点击发送、空文本拦截与发送后清空
 * 8. 滚到顶部触发 onLoadEarlier 及其节流机制（短时间内多次滚动只触发一次）
 * 9. open / close / destroy 生命周期与 scrollToLatest 滚动行为
 * 10. 顶部栏交互（返回触发 onClose、表情包按钮触发 onOpenStickers）
 * 11. 标记已读 onMarkRead 的时机与单条去重逻辑
 * 12. 已读上报失败（false / reject）不记账，下一次状态更新重试；reset() 清空去重
 * 13. reset() 清空输入框草稿（切 Agent / 登出后不带走旧草稿）
 * 14. 空历史且加载结束时展示空态文案，加载中 / 有条目时不展示
 * 15. 消息区视口变矮（键盘 / --kb）后：贴底的仍贴底、翻历史的不被拽走、
 *     仅 focus 不强跳、关闭与销毁后不再写且尺寸观察已释放（受控 clamp 几何）
 *
 * 验收规则：
 * 必须全绿并在结尾输出 ALL PASS，若失败则 process.exit(1)。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';
import { createCasualView, formatCallDuration } from '../web/casual-view.js';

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

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

/* =========================================================================
 * 1. 8 种 item.kind 渲染与 voice 文字兜底
 * ========================================================================= */
await t('8 种 item.kind 各渲染出对应结构（voice 走文字兜底）', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  const entries = [
    { id: '1', actor: 'user', occurredAt: 1700000000000, item: { kind: 'text', text: '你好呀，今天天气真好' } },
    { id: '2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'sticker', stickerId: 's1', url: 'https://img/cat.png', note: '猫猫卖萌' } },
    { id: '3', actor: 'user', occurredAt: 1700000002000, item: { kind: 'image', url: 'https://img/scenery.jpg', width: 200, height: 150 } },
    { id: '4', actor: 'agent', occurredAt: 1700000003000, item: { kind: 'card', cardId: 'c1', title: '日程安排', block: '下午三点前端评审会' } },
    { id: '5', actor: 'user', occurredAt: 1700000004000, item: { kind: 'file', fileId: 'f1', name: 'design.fig', mime: 'application/octet-stream', size: 1048576 } },
    { id: '6', actor: 'agent', occurredAt: 1700000005000, item: { kind: 'approval', approvalId: 'a1', title: '部署确认', status: '待确认', detail: '是否发布到预发环境？' } },
    { id: '7', actor: 'agent', occurredAt: 1700000006000, item: { kind: 'reset' } },
    { id: '8', actor: 'agent', occurredAt: 1700000007000, item: { kind: 'voice', text: '喵呜，好梦呀！', durationMs: 2500 } },
  ];

  view.setState({ entries });

  const root = h.doc.body.querySelector('.casual-view');
  assert.ok(root, '应渲染出根节点 .casual-view');

  // 1. text
  const textEl = root.querySelector('.casual-item--text .casual-text');
  assert.ok(textEl, 'text 应存在 .casual-text 节点');
  assert.equal(textEl.textContent, '你好呀，今天天气真好');

  // 2. sticker
  const stickerImg = root.querySelector('.casual-item--sticker .casual-sticker-img');
  assert.ok(stickerImg, 'sticker 应存在 img 节点');
  assert.equal(stickerImg.src, 'https://img/cat.png');
  assert.equal(stickerImg.alt, '猫猫卖萌');

  // 3. image
  const imgEl = root.querySelector('.casual-item--image .casual-image');
  assert.ok(imgEl, 'image 应存在 img 节点');
  assert.equal(imgEl.src, 'https://img/scenery.jpg');

  // 4. card
  const cardTitle = root.querySelector('.casual-item--card .casual-card-title');
  const cardBlock = root.querySelector('.casual-item--card .casual-card-block');
  assert.ok(cardTitle, 'card 应有标题');
  assert.equal(cardTitle.textContent, '日程安排');
  assert.equal(cardBlock.textContent, '下午三点前端评审会');

  // 5. file
  const fileName = root.querySelector('.casual-item--file .casual-file-name');
  const fileMeta = root.querySelector('.casual-item--file .casual-file-meta');
  assert.ok(fileName, 'file 应有文件名');
  assert.equal(fileName.textContent, 'design.fig');
  assert.ok(fileMeta.textContent.includes('1.0 MB'), 'file 元信息应包含格式化大小');

  // 6. approval
  const appTitle = root.querySelector('.casual-item--approval .casual-approval-title');
  const appStatus = root.querySelector('.casual-item--approval .casual-approval-status');
  const appDetail = root.querySelector('.casual-item--approval .casual-approval-detail');
  assert.equal(appTitle.textContent, '部署确认');
  assert.equal(appStatus.textContent, '待确认');
  assert.equal(appDetail.textContent, '是否发布到预发环境？');

  // 7. reset (居中系统提示)
  const resetTip = root.querySelector('.casual-reset .casual-system-tip-text');
  assert.ok(resetTip, 'reset 应渲染为系统提示条');
  assert.equal(resetTip.textContent, '会话已重置');

  // 8. voice (文字兜底)
  const voiceEl = root.querySelector('.casual-voice');
  assert.ok(voiceEl, 'voice 应对齐文字兜底节点');
  assert.equal(voiceEl.textContent, '语音：喵呜，好梦呀！');

  view.destroy();
});

/* =========================================================================
 * 2. 未知 kind 不崩
 * ========================================================================= */
await t('未知 kind 不崩溃，平稳退化为占位节点', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  const entries = [
    { id: 'u1', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'alien_mind_link', raw: '10101' } },
  ];

  assert.doesNotThrow(() => {
    view.setState({ entries });
  }, '渲染未知 kind 时不能抛出异常');

  const root = h.doc.body.querySelector('.casual-view');
  const unsupportedEl = root.querySelector('.casual-unsupported');
  assert.ok(unsupportedEl, '未知 kind 应渲染 .casual-unsupported 占位元素');
  assert.ok(unsupportedEl.textContent.includes('alien_mind_link'), '占位元素中应包含未知 kind 名称');

  view.destroy();
});

/* =========================================================================
 * 3. 自己与对方气泡分侧
 * ========================================================================= */
await t('气泡根据 actor 正确区分角色分侧（user 靠右，agent 靠左）', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  view.setState({
    agentName: '茉莉',
    avatarUrl: 'https://avatar/moli.png',
    entries: [
      { id: '1', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'text', text: '主人下午好喵' } },
      { id: '2', actor: 'user', occurredAt: 1700000001000, item: { kind: 'text', text: '下午好' } },
    ],
  });

  const root = h.doc.body.querySelector('.casual-view');
  const rows = root.querySelectorAll('.casual-row');
  assert.equal(rows.length, 2, '应有 2 行消息');

  // 第 1 条 agent
  assert.ok(rows[0].classList.contains('casual-row--agent'), '第 1 条应具有 agent 侧类名');
  const agentAvatar = rows[0].querySelector('.casual-avatar img');
  assert.ok(agentAvatar, 'agent 消息侧应具有头像');
  assert.equal(agentAvatar.src, 'https://avatar/moli.png');

  // 第 2 条 user
  assert.ok(rows[1].classList.contains('casual-row--user'), '第 2 条应具有 user 侧类名');

  view.destroy();
});

/* =========================================================================
 * 4. pending 与 failed 标记，点失败条目回调 onRetry
 * ========================================================================= */
await t('pending 状态显示「发送中」，failed 状态显示「!」且点击触发 onRetry', () => {
  const h = createHarness({ debug: false });
  let retriedId = null;

  const view = createCasualView({
    document: h.doc,
    onRetry: (id) => {
      retriedId = id;
    },
  });

  view.setState({
    entries: [
      { id: 'msg-pending', actor: 'user', pending: true, item: { kind: 'text', text: '正在发' } },
      { id: 'msg-failed', actor: 'user', failed: true, item: { kind: 'text', text: '发送失败了' } },
    ],
  });

  const root = h.doc.body.querySelector('.casual-view');
  const pendingNode = root.querySelector('.casual-status--pending');
  assert.ok(pendingNode, '应当渲染 .casual-status--pending 节点');
  assert.equal(pendingNode.textContent, '发送中');

  const failedNode = root.querySelector('.casual-status--failed');
  assert.ok(failedNode, '应当渲染 .casual-status--failed 节点');
  assert.equal(failedNode.textContent, '!');

  // 点击触发重试
  failedNode.click();
  assert.equal(retriedId, 'msg-failed', '点击重试应调用 onRetry 并带上对应消息 id');

  view.destroy();
});

/* =========================================================================
 * 5. typing 状态的展示与隐藏
 * ========================================================================= */
await t('typing 状态切换正确控制「对方正在输入…」', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  const root = h.doc.body.querySelector('.casual-view');
  const typingEl = root.querySelector('.casual-typing');
  assert.equal(typingEl.hidden, true, '初始 typing 应隐藏');

  view.setState({ typing: true });
  assert.equal(typingEl.hidden, false, 'typing 为 true 时应展示');
  const typingText = typingEl.querySelector('.casual-typing-text');
  assert.ok(typingText, '应存在输入提示文案节点');
  assert.ok(typingText.textContent.includes('对方正在输入'), '展示文案包含输入中提示');

  view.setState({ typing: false });
  assert.equal(typingEl.hidden, true, 'typing 恢复为 false 时隐藏');

  view.destroy();
});

/* =========================================================================
 * 6. unread 分隔线位置计算
 * ========================================================================= */
await t('unread > 0 时从末尾往前数 unread 条插入未读分隔线', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  const entries = [
    { id: 'm1', actor: 'user', occurredAt: 1700000000000, item: { kind: 'text', text: '消息1' } },
    { id: 'm2', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'text', text: '消息2' } },
    { id: 'm3', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'text', text: '消息3' } },
    { id: 'm4', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'text', text: '消息4' } },
  ];

  // 4条消息，未读2条，未读起始应在 m3（索引 2）之前
  view.setState({ entries, unread: 2 });

  const root = h.doc.body.querySelector('.casual-view');
  const divider = root.querySelector('.casual-unread-divider');
  assert.ok(divider, '应当存在 .casual-unread-divider');
  const dividerText = divider.querySelector('.casual-unread-divider-text');
  assert.ok(dividerText, '应当存在未读提示文本节点');
  assert.ok(dividerText.textContent.includes('以下为新消息'));

  // 验证未读分隔线在 DOM 树中的前后关系
  const listEl = root.querySelector('.casual-list');
  const dividerIndex = listEl.children.indexOf(divider);
  const m3Row = listEl.querySelector('.casual-row-id-m3');
  assert.ok(m3Row, '应当找到 m3 消息行');
  const m3Index = listEl.children.indexOf(m3Row);

  assert.equal(dividerIndex, m3Index - 1, '未读分隔线应当紧邻在第一条未读消息 m3 之前');

  // 当 unread 为 0 时，应不再展示未读分隔线
  view.setState({ entries, unread: 0 });
  const noDivider = root.querySelector('.casual-unread-divider');
  assert.equal(noDivider, null, 'unread 为 0 时不应渲染未读分隔线');

  view.destroy();
});

/* =========================================================================
 * 7. 输入框交互：回车发送、点击发送、空文本拦截
 * ========================================================================= */
await t('输入框输入回车或点击发送按钮触发 onSend，空内容被拦截', () => {
  const h = createHarness({ debug: false });
  const sentList = [];

  const view = createCasualView({
    document: h.doc,
    onSend: (text) => {
      sentList.push(text);
    },
  });

  const root = h.doc.body.querySelector('.casual-view');
  const inputEl = root.querySelector('.casual-input');
  const sendBtn = root.querySelector('.casual-send-btn');

  // 1. 空内容回车
  inputEl.value = '   ';
  inputEl.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false });
  assert.equal(sentList.length, 0, '全空格文本回车不触发 onSend');

  // 2. 正常输入回车
  inputEl.value = '你好，Hana！';
  inputEl.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false });
  assert.equal(sentList.length, 1, '回车后应触发一次 onSend');
  assert.equal(sentList[0], '你好，Hana！', '发送内容准确');
  assert.equal(inputEl.value, '', '发送后输入框应被清空');

  // 3. 点击发送按钮
  inputEl.value = '今天真开心';
  sendBtn.click();
  assert.equal(sentList.length, 2, '点击发送按钮应触发 onSend');
  assert.equal(sentList[1], '今天真开心');
  assert.equal(inputEl.value, '', '点击发送后输入框应被清空');

  view.destroy();
});

/* =========================================================================
 * 8. 滚到顶部触发 onLoadEarlier 及其节流
 * ========================================================================= */
await t('滚动至顶部附近触发 onLoadEarlier，且短时间内多次滚动具有节流保护', async () => {
  const h = createHarness({ debug: false });
  let loadCalls = 0;

  const view = createCasualView({
    document: h.doc,
    onLoadEarlier: () => {
      loadCalls += 1;
    },
  });

  view.open();
  view.setState({
    hasMore: true,
    loadingEarlier: false,
    entries: [{ id: '1', actor: 'user', item: { kind: 'text', text: '旧消息' } }],
  });

  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');

  // 滚到顶部 (scrollTop <= 40)
  messagesEl.scrollTop = 10;

  // 连续触发 3 次滚动
  messagesEl.dispatchEvent('scroll');
  messagesEl.dispatchEvent('scroll');
  messagesEl.dispatchEvent('scroll');

  assert.equal(loadCalls, 1, '由于节流保护，短时间内多次滚动应仅触发 1 次 onLoadEarlier');

  // 节流期过后再次滚动
  await tick(350);
  messagesEl.dispatchEvent('scroll');
  assert.equal(loadCalls, 2, '节流时间过后再次滚动应正常触发');

  view.destroy();
});

/* =========================================================================
 * 9. open / close / destroy 生命周期与 scrollToLatest
 * ========================================================================= */
await t('open / close / destroy 状态与生命周期行为准确', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  const root = h.doc.body.querySelector('.casual-view');
  assert.equal(view.isOpen(), false, '初始状态 isOpen() 为 false');
  assert.equal(root.hidden, true, '初始 DOM hidden 为 true');

  view.open();
  assert.equal(view.isOpen(), true, 'open() 后 isOpen() 为 true');
  assert.equal(root.hidden, false, 'open() 后 DOM hidden 为 false');

  view.close();
  assert.equal(view.isOpen(), false, 'close() 后 isOpen() 为 false');
  assert.equal(root.hidden, true, 'close() 后 DOM hidden 为 true');

  // 验证 scrollToLatest
  const messagesEl = root.querySelector('.casual-messages');
  messagesEl.scrollHeight = 1200;
  view.scrollToLatest();
  assert.equal(messagesEl.scrollTop, 1200, 'scrollToLatest 应将 scrollTop 设置为 scrollHeight');

  // 销毁
  view.destroy();
  assert.equal(h.doc.body.querySelector('.casual-view'), null, 'destroy 后节点应从 DOM 树移除');
});

/* =========================================================================
 * 10. 顶部栏交互（返回与表情包按钮）
 * ========================================================================= */
await t('点击顶部返回与表情包按钮正确触发 onClose 与 onOpenStickers', () => {
  const h = createHarness({ debug: false });
  let closed = false;
  let stickersOpened = false;

  const view = createCasualView({
    document: h.doc,
    onClose: () => {
      closed = true;
    },
    onOpenStickers: () => {
      stickersOpened = true;
    },
  });

  const root = h.doc.body.querySelector('.casual-view');
  const backBtn = root.querySelector('.casual-header-back');
  const stickerBtn = root.querySelector('.casual-header-sticker');

  backBtn.click();
  assert.equal(closed, true, '点击返回按钮应当回调 onClose');

  stickerBtn.click();
  assert.equal(stickersOpened, true, '点击表情包按钮应当回调 onOpenStickers');

  view.destroy();
});

/* =========================================================================
 * 11. onMarkRead 时机与单条去重逻辑
 * ========================================================================= */
await t('对最早未读条目触发 onMarkRead 且单条消息严格去重', () => {
  const h = createHarness({ debug: false });
  const markedIds = [];

  const view = createCasualView({
    document: h.doc,
    onMarkRead: (id) => {
      markedIds.push(id);
    },
  });

  const entries = [
    { id: 'e1', actor: 'user', item: { kind: 'text', text: '1' } },
    { id: 'e2', actor: 'agent', item: { kind: 'text', text: '2' } },
    { id: 'e3', actor: 'agent', item: { kind: 'text', text: '3' } },
  ];

  // 3条消息，未读2条，最早未读是 e2
  view.setState({ entries, unread: 2 });
  view.open();

  assert.equal(markedIds.length, 1, '打开时应标记最早未读条目');
  assert.equal(markedIds[0], 'e2', '标记的 entryId 应为最早未读 e2');

  // 再次触发滚动或 open，不应重复对 e2 调用 onMarkRead
  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');
  messagesEl.dispatchEvent('scroll');
  view.open();

  assert.equal(markedIds.length, 1, '相同 entryId 不应重复上报 onMarkRead');

  view.destroy();
});

/* =========================================================================
 * 12. 顶部错误条 error 的展示与隐藏
 * ========================================================================= */
await t('error 状态展示与隐藏', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  const root = h.doc.body.querySelector('.casual-view');
  const errorBar = root.querySelector('.casual-error-bar');
  assert.equal(errorBar.hidden, true, '初始错误条隐藏');

  view.setState({ error: '网络连接异常，请重试' });
  assert.equal(errorBar.hidden, false, '设置 error 时错误条展示');
  assert.equal(errorBar.textContent, '网络连接异常，请重试');

  view.setState({ error: null });
  assert.equal(errorBar.hidden, true, 'error 清空后错误条隐藏');

  view.destroy();
});

/* =========================================================================
 * 12. 滚到底的贴底行为
 * ========================================================================= */
await t('点进去：数据晚于 open 到达，列表重建后仍停在底部', async () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');
  messagesEl.clientHeight = 600;
  messagesEl.scrollHeight = 2000;

  // 打开时还没有条目：open() 只能滚一个空列表
  view.open();
  await tick(20);

  // 条目到达，列表整棵重建，高度也变了
  messagesEl.scrollHeight = 2600;
  view.setState({
    entries: [
      { id: '1', actor: 'user', item: { kind: 'text', text: '第一句' } },
      { id: '2', actor: 'agent', item: { kind: 'text', text: '第二句' } },
    ],
  });

  assert.equal(messagesEl.scrollTop, 2600, '数据到达重建后应贴回底部，而不是停在中间');

  view.destroy();
});

await t('用户往上翻历史时，新消息到达不把视口拽回底部', async () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');
  messagesEl.clientHeight = 600;
  messagesEl.scrollHeight = 2600;

  view.open();
  view.setState({
    entries: [{ id: '1', actor: 'user', item: { kind: 'text', text: '第一句' } }],
  });

  // 用户在中间看历史，自己滚了一下
  messagesEl.scrollTop = 800;
  messagesEl.dispatchEvent('scroll');

  // 轮询带回新条目，列表再次重建
  messagesEl.scrollHeight = 3000;
  view.setState({
    entries: [
      { id: '1', actor: 'user', item: { kind: 'text', text: '第一句' } },
      { id: '2', actor: 'agent', item: { kind: 'text', text: '新来的' } },
    ],
  });

  assert.equal(messagesEl.scrollTop, 800, '看历史时不能被自动滚到底');

  view.destroy();
});

/* =========================================================================
 * 12. 已读上报失败后必须能重试
 * ========================================================================= */
await t('已读上报失败（reject / false）不记账，下一次状态更新必须重试，成功后不再重复', async () => {
  const h = createHarness({ debug: false });
  const attempts = [];
  let mode = 'reject';

  const view = createCasualView({
    document: h.doc,
    onMarkRead: (id) => {
      attempts.push(id);
      if (mode === 'reject') {
        const failed = Promise.reject(new Error('网络抖了一下'));
        // 夹具自保：没接这个 Promise 的实现不应把整个测试进程炸掉（否则后面的用例都跑不到）。
        failed.catch(() => {});
        return failed;
      }
      if (mode === 'false') return Promise.resolve(false);
      return Promise.resolve(true);
    },
  });

  const entries = [
    { id: 'e1', actor: 'user', item: { kind: 'text', text: '1' } },
    { id: 'e2', actor: 'agent', item: { kind: 'text', text: '2' } },
    { id: 'e3', actor: 'agent', item: { kind: 'text', text: '3' } },
  ];

  view.setState({ entries, unread: 2 });
  view.open();
  assert.equal(attempts.length, 1, '打开时应对最早未读条目发一次上报');
  // 同一批状态更新连续到达时（还在上报中）不能对同一条并发重发
  view.setState({ typing: true });
  assert.equal(attempts.length, 1, '上报未完成前不得重复调用');
  await tick();

  view.setState({ typing: false });
  assert.equal(attempts.length, 2, 'reject 之后必须重试');
  await tick();

  mode = 'false';
  view.setState({ typing: true });
  assert.equal(attempts.length, 3, '返回 false 同样算失败，也要重试');
  await tick();

  mode = 'ok';
  view.setState({ typing: false });
  assert.equal(attempts.length, 4, '没确认成功就一直重试');
  await tick();

  view.setState({ typing: true });
  view.open();
  assert.equal(attempts.length, 4, '确认成功后同一条不再重复上报');
  assert.deepEqual(attempts, ['e2', 'e2', 'e2', 'e2']);

  view.destroy();
});

await t('reset() 清空已读去重：换 Agent / 登出后同一条可以重新上报', async () => {
  const h = createHarness({ debug: false });
  const attempts = [];
  const view = createCasualView({
    document: h.doc,
    onMarkRead: (id) => {
      attempts.push(id);
      return Promise.resolve(true);
    },
  });

  const entries = [
    { id: 'e1', actor: 'user', item: { kind: 'text', text: '1' } },
    { id: 'e2', actor: 'agent', item: { kind: 'text', text: '2' } },
    { id: 'e3', actor: 'agent', item: { kind: 'text', text: '3' } },
  ];

  view.setState({ entries, unread: 2 });
  view.open();
  await tick();
  assert.deepEqual(attempts, ['e2'], '成功上报一次');

  view.open();
  assert.deepEqual(attempts, ['e2'], '同一条不应重复上报');

  view.reset();
  view.open();
  assert.deepEqual(attempts, ['e2', 'e2'], 'reset 之后旧 id 不能继续挡着');

  view.destroy();
});

/* =========================================================================
 * 13. 草稿清理
 * ========================================================================= */
await t('reset() 清空输入框草稿，close() 不动草稿（同一对象重开要保留）', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  const root = h.doc.body.querySelector('.casual-view');
  const inputEl = root.querySelector('.casual-input');

  view.open();
  inputEl.value = '写了一半的话';

  view.close();
  view.open();
  assert.equal(inputEl.value, '写了一半的话', '同一个助手的草稿关掉再打开应该还在');

  view.reset();
  assert.equal(inputEl.value, '', 'reset() 必须清空草稿');

  view.destroy();
});

/* =========================================================================
 * 14. 空态
 * ========================================================================= */
await t('空历史且加载结束时展示空态文案，加载中 / 有条目时都不展示', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  const root = h.doc.body.querySelector('.casual-view');
  const emptyEl = root.querySelector('.casual-empty');
  assert.ok(emptyEl, '视图里应有空态节点');
  assert.equal(emptyEl.hidden, true, '数据还没到时不展示');

  view.setState({ loading: true, entries: [] });
  assert.equal(emptyEl.hidden, true, '加载中交给骨架屏，不出空态');
  assert.equal(root.querySelector('.casual-skeleton').hidden, false, '加载中骨架屏应可见');

  view.setState({ loading: false, entries: [] });
  assert.equal(emptyEl.hidden, false, '加载结束且没有条目时应展示空态');
  assert.match(emptyEl.textContent, /还没有消息/);

  view.setState({
    loading: false,
    entries: [{ id: 'e1', actor: 'agent', item: { kind: 'text', text: '1' } }],
  });
  assert.equal(emptyEl.hidden, true, '有条目后空态隐藏');

  view.destroy();
});

/* =========================================================================
 * 15. 键盘 / 视口尺寸变化（受控 clamp 几何）
 *
 * 真机现象：点开输入框后键盘占掉一截高度，闲聊消息区跟着变矮，但滚动位置不动，
 * 原本贴在底部的最新一条被推到可见区下方。闲聊根面板已经用 fixed top/bottom --kb 让位，
 * 缺的是「消息视口变矮之后重新贴底」。
 *
 * 这里刻意不手写「滚到底」：几何交给会 clamp 的夹具，尺寸变化交给受控的
 * ResizeObserver 替身投递，用例只断言「最后一条是否仍在可见区内」。
 * ========================================================================= */

/** 造一批纯文本条目：条数够多，消息区真的能滚起来。 */
function casualTextEntries(count) {
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    entries.push({
      id: `k${i + 1}`,
      actor: i % 2 === 0 ? 'agent' : 'user',
      occurredAt: 1700000000000 + i * 1000,
      item: { kind: 'text', text: `第 ${i + 1} 条消息：键盘弹起来的时候我还在不在。` },
    });
  }
  return entries;
}

/**
 * 把假 DOM 的滚动容器改造成「像真浏览器一样」：scrollTop 只能落在 [0, scrollHeight - clientHeight]。
 *
 * 假 DOM 里 scrollTop 是普通字段，能停在任意越界值上——用一个越界旧值去断言贴底，
 * 会让根本没跟随的实现凭假几何变绿。这里按真实最大值 clamp，并且在可视区域变大 /
 * 内容变短（浏览器会把越界位置夹回去）时补抛一次 scroll，与 scroll-pin 认的「布局收缩」一致。
 */
function installClampedScroll(el, { clientHeight, scrollHeight }) {
  let view = clientHeight;
  let total = scrollHeight;
  let top = 0;
  const maxScroll = () => Math.max(0, total - view);

  /** 布局变了：真浏览器会把越界的 scrollTop 立刻夹回最大值，并抛一次 scroll。 */
  const clampAfterLayout = () => {
    const max = maxScroll();
    if (top > max) {
      top = max;
      el.dispatchEvent('scroll');
    }
  };

  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    get: () => view,
    set: (value) => {
      view = Math.max(0, Number(value) || 0);
      clampAfterLayout();
    },
  });
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () => total,
    set: (value) => {
      total = Math.max(0, Number(value) || 0);
      clampAfterLayout();
    },
  });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value) => {
      top = Math.min(Math.max(0, Number(value) || 0), maxScroll());
    },
  });

  return {
    setViewHeight(height) {
      el.clientHeight = height;
    },
    setScrollTop(value) {
      el.scrollTop = value;
    },
    /** 最新一条底部离可见区底边还有多远（px）。0 = 完整可见。 */
    occlusion() {
      return Math.max(0, total - top - view);
    },
    get max() {
      return maxScroll();
    },
    get top() {
      return top;
    },
  };
}

/**
 * 受控的 ResizeObserver 替身。只负责「把一次尺寸变化送给自己声明要观察它的代码」，
 * 不做任何布局推算：尺寸由夹具改，断言只看夹具几何。
 */
function installResizeObserver() {
  const instances = [];

  class StubResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
      this.disconnected = false;
      instances.push(this);
    }

    observe(target) {
      if (this.disconnected) throw new Error('ResizeObserver: 断开之后不能再 observe');
      this.targets.add(target);
    }

    unobserve(target) {
      this.targets.delete(target);
    }

    disconnect() {
      this.targets.clear();
      this.disconnected = true;
    }
  }

  const previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = StubResizeObserver;

  return {
    instances,
    /** 此刻仍在这个节点上的观察者（disconnect / unobserve 之后就不算了）。 */
    observersOf(target) {
      return instances.filter((obs) => !obs.disconnected && obs.targets.has(target));
    },
    /** 投递一次「这个节点刚变了尺寸」。没人观察就什么都不发生——RED 要看的正是这块空白。 */
    deliver(target) {
      const entries = [{ target, contentRect: { width: 0, height: target.clientHeight } }];
      for (const obs of this.observersOf(target)) obs.callback(entries, obs);
    },
    uninstall() {
      if (previous === undefined) delete globalThis.ResizeObserver;
      else globalThis.ResizeObserver = previous;
    },
  };
}

await t('键盘让消息区变矮：原本贴底的最新一条仍完整可见', async () => {
  const h = createHarness({ debug: false });
  const resizeObserver = installResizeObserver();
  try {
    const view = createCasualView({ document: h.doc });
    const root = h.doc.body.querySelector('.casual-view');
    const messagesEl = root.querySelector('.casual-messages');
    const scroll = installClampedScroll(messagesEl, { clientHeight: 600, scrollHeight: 2400 });

    view.open();
    view.setState({ entries: casualTextEntries(24) });
    await tick(30);
    assert.equal(scroll.occlusion(), 0, '夹具：起始状态应当是贴着底的');
    assert.equal(messagesEl.scrollTop, scroll.max, '夹具：起始 scrollTop 应当等于真实最大值');

    // 键盘弹起：消息视口从 600 压到 300。
    // --kb 把固定面板抬起来、或 Android 布局视口直接变矮，对消息区都是「少 300px」，同一条路径。
    scroll.setViewHeight(300);
    resizeObserver.deliver(messagesEl);
    await tick(40);

    assert.equal(scroll.max, 2100, '夹具：视口变矮后新的可滚最大值应当是 2100');
    assert.equal(
      scroll.occlusion(),
      0,
      `消息区变矮后最新一条被推到可见区下方 ${scroll.occlusion()}px（贴底的人必须继续贴底）`,
    );
    assert.equal(
      messagesEl.scrollTop,
      scroll.max,
      `应当跟到新的底部 ${scroll.max}，实际 scrollTop=${messagesEl.scrollTop}`,
    );

    view.destroy();
  } finally {
    resizeObserver.uninstall();
  }
});

await t('键盘让消息区变矮：正在翻历史的人保持原位置，不被拽到底', async () => {
  const h = createHarness({ debug: false });
  const resizeObserver = installResizeObserver();
  try {
    const view = createCasualView({ document: h.doc });
    const root = h.doc.body.querySelector('.casual-view');
    const messagesEl = root.querySelector('.casual-messages');
    const scroll = installClampedScroll(messagesEl, { clientHeight: 600, scrollHeight: 2400 });

    view.open();
    view.setState({ entries: casualTextEntries(24) });
    await tick(30);

    // 用户自己往上拖，离开底部。
    scroll.setScrollTop(600);
    messagesEl.dispatchEvent('scroll');
    assert.equal(messagesEl.scrollTop, 600, '夹具：用户停在中段');
    assert.ok(scroll.occlusion() > 0, '夹具：这时已经不贴底了');

    scroll.setViewHeight(300);
    resizeObserver.deliver(messagesEl);
    await tick(40);

    assert.equal(messagesEl.scrollTop, 600, '看历史时不能被尺寸变化拽到底');

    view.destroy();
  } finally {
    resizeObserver.uninstall();
  }
});

await t('键盘收起让消息区变高：仍贴着新底部，不留在旧位置', async () => {
  const h = createHarness({ debug: false });
  const resizeObserver = installResizeObserver();
  try {
    const view = createCasualView({ document: h.doc });
    const root = h.doc.body.querySelector('.casual-view');
    const messagesEl = root.querySelector('.casual-messages');
    const scroll = installClampedScroll(messagesEl, { clientHeight: 600, scrollHeight: 2400 });

    view.open();
    view.setState({ entries: casualTextEntries(24) });
    await tick(30);

    // 键盘弹起 → 贴着新底部（2100）。
    scroll.setViewHeight(300);
    resizeObserver.deliver(messagesEl);
    await tick(40);
    assert.equal(scroll.occlusion(), 0, '夹具：弹起后应当贴底');
    assert.equal(messagesEl.scrollTop, 2100, '夹具：弹起后应在 2100');

    // 收键盘：视口回到 600，可滚最大值降回 1800，浏览器把越界位置夹回并抛 scroll。
    scroll.setViewHeight(600);
    resizeObserver.deliver(messagesEl);
    await tick(40);

    assert.equal(scroll.max, 1800, '夹具：收起后新的可滚最大值应当是 1800');
    assert.equal(
      scroll.occlusion(),
      0,
      `收键盘后最新一条与可见区底边相差 ${scroll.occlusion()}px（贴底的人必须继续贴底）`,
    );
    assert.equal(messagesEl.scrollTop, 1800, `收键盘后应停在 1800，实际 ${messagesEl.scrollTop}`);

    view.destroy();
  } finally {
    resizeObserver.uninstall();
  }
});

await t('在缩小的高度上重新 open：一次就贴到当前底部', async () => {
  const h = createHarness({ debug: false });
  const resizeObserver = installResizeObserver();
  try {
    const view = createCasualView({ document: h.doc });
    const root = h.doc.body.querySelector('.casual-view');
    const messagesEl = root.querySelector('.casual-messages');
    const scroll = installClampedScroll(messagesEl, { clientHeight: 600, scrollHeight: 2400 });

    view.open();
    view.setState({ entries: casualTextEntries(24) });
    await tick(30);

    // 关上闲聊，此时面板还是键盘弹起后的矮高度（关闭期间尺寸变化不跟随）。
    view.close();
    scroll.setViewHeight(300);
    resizeObserver.deliver(messagesEl);
    await tick(40);
    assert.equal(messagesEl.scrollTop, 1800, '夹具：关闭期间尺寸变化不应写滚动位置');

    // 重新打开：必须按当前（矮的）高度贴底，而不是沿用关闭前的旧位置。
    view.open();
    await tick(40);
    assert.equal(scroll.max, 2100, '夹具：当前可滚最大值是 2100');
    assert.equal(
      scroll.occlusion(),
      0,
      `重新打开后最新一条与可见区底边相差 ${scroll.occlusion()}px（应当一次就贴底）`,
    );
    assert.equal(messagesEl.scrollTop, 2100, `重新打开后应贴到 2100，实际 ${messagesEl.scrollTop}`);

    view.destroy();
  } finally {
    resizeObserver.uninstall();
  }
});

await t('仅 focus 输入框不把看历史的人拽到底', async () => {
  const h = createHarness({ debug: false });
  const resizeObserver = installResizeObserver();
  try {
    const view = createCasualView({ document: h.doc });
    const root = h.doc.body.querySelector('.casual-view');
    const messagesEl = root.querySelector('.casual-messages');
    const inputEl = root.querySelector('.casual-input');
    const scroll = installClampedScroll(messagesEl, { clientHeight: 600, scrollHeight: 2400 });

    view.open();
    view.setState({ entries: casualTextEntries(24) });
    await tick(30);

    scroll.setScrollTop(800);
    messagesEl.dispatchEvent('scroll');
    assert.ok(scroll.occlusion() > 0, '夹具：这时已经离开底部');

    // 点输入框：focus 只是 focus，不是「我要看最新」。
    inputEl.dispatchEvent('focus');
    await tick(40);
    assert.equal(messagesEl.scrollTop, 800, 'focus 本身不该把人拽到底');

    // 尺寸压根没变时的一次重排通知，同样不能拽人。
    resizeObserver.deliver(messagesEl);
    await tick(40);
    assert.equal(messagesEl.scrollTop, 800, '尺寸没变又不贴底时，重排通知不该动滚动位置');

    view.destroy();
  } finally {
    resizeObserver.uninstall();
  }
});

await t('关闭后尺寸变化不再跟随，destroy 释放尺寸观察', async () => {
  const h = createHarness({ debug: false });
  const resizeObserver = installResizeObserver();
  try {
    const view = createCasualView({ document: h.doc });
    const root = h.doc.body.querySelector('.casual-view');
    const messagesEl = root.querySelector('.casual-messages');
    const scroll = installClampedScroll(messagesEl, { clientHeight: 600, scrollHeight: 2400 });

    view.open();
    view.setState({ entries: casualTextEntries(24) });
    await tick(30);
    assert.ok(
      resizeObserver.observersOf(messagesEl).length > 0,
      '打开后应当观察消息视口尺寸（否则键盘变矮后无从跟随）',
    );

    view.close();
    const topWhenClosed = messagesEl.scrollTop;
    scroll.setViewHeight(300);
    resizeObserver.deliver(messagesEl);
    await tick(40);
    assert.equal(messagesEl.scrollTop, topWhenClosed, '关闭后尺寸变化不能再写滚动位置');

    view.destroy();
    assert.equal(
      resizeObserver.observersOf(messagesEl).length,
      0,
      'destroy 之后尺寸观察必须断开（不能把整棵树留在观察者手里）',
    );

    scroll.setViewHeight(400);
    resizeObserver.deliver(messagesEl);
    await tick(40);
    assert.equal(messagesEl.scrollTop, topWhenClosed, '销毁后更不能再动滚动位置');
  } finally {
    resizeObserver.uninstall();
  }
});

/* =========================================================================
 * 16. 通话回执（1.6.20-beta）与系统通知
 * ========================================================================= */
await t('formatCallDuration：MM:SS 与 H:MM:SS', () => {
  assert.equal(formatCallDuration(0), '00:00');
  assert.equal(formatCallDuration(85_000), '01:25');
  assert.equal(formatCallDuration(3_600_000), '1:00:00');
  assert.equal(formatCallDuration(3_723_000), '1:02:03');
  assert.equal(formatCallDuration(-5), '00:00');
  assert.equal(formatCallDuration(Number.NaN), '00:00');
  assert.equal(formatCallDuration(undefined), '00:00');
});

await t('通话回执渲染成居中按钮：标题、副行与卡片角标', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  view.setState({
    entries: [
      {
        id: 'e-call',
        actor: 'system',
        occurredAt: 1700000000000,
        item: {
          kind: 'call',
          callId: 'call_1',
          durationMs: 85_000,
          turns: [],
          cards: [{ cardId: 'c1', title: '一' }],
          summaryStatus: 'pending',
        },
      },
    ],
  });

  const root = h.doc.body.querySelector('.casual-view');
  const receipt = root.querySelector('.casual-call-receipt');
  assert.ok(receipt, 'call 应渲染成回执按钮');
  assert.equal(receipt.dataset.callId, 'call_1', '必须带 callId 供抽屉定位');
  assert.equal(receipt.dataset.entryId, 'e-call');
  assert.match(receipt.textContent, /通话 01:25/);
  assert.match(receipt.textContent, /整理中/);
  assert.match(receipt.textContent, /1 张卡片/);

  // 系统回执不参与左右气泡布局
  assert.equal(root.querySelector('.casual-row--agent'), null);
  view.destroy();
});

await t('点击回执打开抽屉：摘要 / 逐轮 / 被打断 / 卡片保存状态', async () => {
  const h = createHarness({ debug: false });
  const saves = [];
  const view = createCasualView({
    document: h.doc,
    onSaveCallCard: async (input) => {
      saves.push(input);
      return { ok: true };
    },
  });

  view.setState({
    agentName: '小鲸鱼',
    entries: [
      {
        id: 'e-call',
        actor: 'system',
        occurredAt: 1700000000000,
        item: {
          kind: 'call',
          callId: 'call_1',
          durationMs: 85_000,
          summaryStatus: 'ready',
          shortSummary: '聊了聊论文',
          detailSummary: '详细摘要：讨论了聚硫辛酸。',
          turns: [
            { role: 'user', text: '你好' },
            { role: 'assistant', text: '嗯，插一句', interrupted: true },
          ],
          cards: [
            { cardId: 'c1', title: '卡片一' },
            { cardId: 'c2', title: '卡片二', savedToChat: true },
          ],
        },
      },
    ],
  });

  const root = h.doc.body.querySelector('.casual-view');
  const receipt = root.querySelector('.casual-call-receipt');
  const list = root.querySelector('.casual-list');

  assert.equal(view.isCallDrawerOpen(), false);
  // 假 DOM 的 dispatchEvent 不冒泡：直接以回执为 target 打到委托监听器上，等价于真浏览器的冒泡结果。
  list.dispatchEvent({ type: 'click', target: receipt });
  assert.equal(view.isCallDrawerOpen(), true, '点击回执应打开抽屉');

  const drawer = root.querySelector('.casual-call-drawer');
  assert.equal(drawer.hidden, false);
  assert.match(drawer.textContent, /通话记录/);
  assert.match(drawer.textContent, /详细摘要：讨论了聚硫辛酸。/);
  assert.match(drawer.textContent, /小鲸鱼/, 'assistant 用当前助手名');
  assert.match(drawer.textContent, /被打断/);
  assert.equal(drawer.querySelectorAll('.casual-call-turn').length, 2);
  assert.equal(drawer.querySelectorAll('.casual-call-drawer-card').length, 2);

  const saveBtns = drawer.querySelectorAll('.casual-call-drawer-save');
  assert.equal(saveBtns[0].textContent, '保存到聊天');
  assert.equal(saveBtns[1].textContent, '已保存');
  assert.equal(saveBtns[1].disabled, true, '已保存的卡片不能再点');

  saveBtns[0].click();
  await tick(0);
  assert.deepEqual(saves, [{ callId: 'call_1', cardId: 'c1', callEntryId: 'e-call' }]);

  view.destroy();
});

await t('抽屉打开时摘要从「整理中…」原地刷新，不关抽屉', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  const makeCall = (summaryStatus, shortSummary) => ({
    id: 'e-call',
    actor: 'system',
    occurredAt: 1700000000000,
    item: {
      kind: 'call',
      callId: 'call_1',
      durationMs: 61_000,
      summaryStatus,
      ...(shortSummary ? { shortSummary } : {}),
      turns: [{ role: 'user', text: '你好' }],
      cards: [],
    },
  });

  view.setState({ entries: [makeCall('pending')] });
  const root = h.doc.body.querySelector('.casual-view');
  view.openCallDrawer('call_1', 'e-call');

  const drawer = root.querySelector('.casual-call-drawer');
  assert.match(drawer.textContent, /整理中/);

  view.setState({ entries: [makeCall('ready', '聊了三分钟')] });
  assert.equal(view.isCallDrawerOpen(), true, '摘要刷新不得把抽屉关掉');
  assert.match(drawer.textContent, /聊了三分钟/);
  assert.equal(drawer.textContent.includes('整理中'), false);

  view.destroy();
});

await t('保存按钮在途时禁用，连点只发一次请求', async () => {
  const h = createHarness({ debug: false });
  const saves = [];
  let release = null;
  const view = createCasualView({
    document: h.doc,
    onSaveCallCard: (input) => {
      saves.push(input);
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });

  view.setState({
    entries: [
      {
        id: 'e-call',
        actor: 'system',
        occurredAt: 1700000000000,
        item: {
          kind: 'call',
          callId: 'call_1',
          durationMs: 61_000,
          summaryStatus: 'ready',
          turns: [],
          cards: [{ cardId: 'c1', title: '一' }],
        },
      },
    ],
  });
  const root = h.doc.body.querySelector('.casual-view');
  view.openCallDrawer('call_1');
  const drawer = root.querySelector('.casual-call-drawer');

  drawer.querySelectorAll('.casual-call-drawer-save')[0].click();
  await tick(0);
  assert.equal(saves.length, 1);

  const inFlightBtn = drawer.querySelectorAll('.casual-call-drawer-save')[0];
  assert.equal(inFlightBtn.disabled, true, '在途期间按钮必须禁用');
  inFlightBtn.click();
  await tick(0);
  assert.equal(saves.length, 1, '在途期间连点不得重复发请求');

  release({ ok: true });
  await tick(0);

  view.destroy();
});

await t('close() / reset() 关抽屉；条目消失时抽屉自动收起', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  const callItem = {
    id: 'e-call',
    actor: 'system',
    occurredAt: 1700000000000,
    item: { kind: 'call', callId: 'call_1', durationMs: 1000, summaryStatus: 'ready', turns: [], cards: [] },
  };

  view.setState({ entries: [callItem] });
  view.openCallDrawer('call_1');
  assert.equal(view.isCallDrawerOpen(), true);
  view.close();
  assert.equal(view.isCallDrawerOpen(), false, 'close() 必须关抽屉');

  view.setState({ entries: [callItem] });
  view.openCallDrawer('call_1');
  view.reset();
  assert.equal(view.isCallDrawerOpen(), false, 'reset() 必须关抽屉');

  view.setState({ entries: [callItem] });
  view.openCallDrawer('call_1');
  view.setState({ entries: [] });
  assert.equal(view.isCallDrawerOpen(), false, '条目没了不能留一张空白 sheet');

  view.destroy();
});

await t('系统通知渲染成居中提示行，并把相邻助手气泡断成两组', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });

  view.setState({
    entries: [
      { id: 'a1', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'text', text: '一' } },
      { id: 'n1', actor: 'system', occurredAt: 1700000001000, item: { kind: 'notice', text: '日报已生成' } },
      { id: 'a2', actor: 'agent', occurredAt: 1700000002000, item: { kind: 'text', text: '二' } },
    ],
  });

  const root = h.doc.body.querySelector('.casual-view');
  const tip = root.querySelector('.casual-notice .casual-system-tip-text');
  assert.ok(tip, 'notice 应渲染成居中提示');
  assert.equal(tip.textContent, '日报已生成');

  const rows = root.querySelectorAll('.casual-row--agent');
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(
      String(row.className).includes('casual-row--consecutive'),
      false,
      '系统提示必须把连续气泡断开',
    );
  }

  view.destroy();
});

await t('顶栏通话按钮：显示时收起右侧占位，样式包禁用时又让回对称', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  const root = h.doc.body.querySelector('.casual-view');
  const callBtn = root.querySelector('.casual-header-call');
  const spacer = root.querySelector('.casual-header-spacer');
  assert.ok(callBtn && spacer);

  view.setState({ agentName: '小鲸鱼' });
  assert.equal(callBtn.hidden, false, '缺省允许通话');
  assert.equal(spacer.hidden, true, '按钮出现时占位必须收起，否则标题会往右偏');

  view.setState({ showCallButton: false });
  assert.equal(callBtn.hidden, true);
  assert.equal(spacer.hidden, false, '按钮隐藏后占位恢复右边对称');

  view.setState({ showCallButton: true, callActive: true });
  assert.equal(callBtn.classList.contains('casual-header-call--active'), true, '通话中按钮要点亮');

  view.destroy();
});

await t('闲聊审批：pending 且有活体决策时给按钮，点击交给同一个审批队列', () => {
  const h = createHarness({ debug: false });
  const answered = [];
  const view = createCasualView({
    document: h.doc,
    getPendingDecision: (id) => (id === 'a1'
      ? { id: 'a1', title: '卡片能力授权', options: [{ id: 'allow', label: '允许', primary: true }, { id: 'deny', label: '拒绝' }] }
      : null),
    onAnswerApproval: (id, optionId) => answered.push([id, optionId]),
  });
  view.setState({
    entries: [
      {
        id: 'e1',
        actor: 'agent',
        occurredAt: 1700000000000,
        item: {
          kind: 'approval',
          approvalId: 'a1',
          title: '授权我用一下 Interactive Card?',
          status: 'pending',
          detail: 'Automatic approval review could not produce a valid decision.',
        },
      },
    ],
  });

  const root = h.doc.body.querySelector('.casual-view');
  const buttons = root.querySelectorAll('.casual-approval-btn');
  assert.equal(buttons.length, 2, '应渲染允许/拒绝两个按钮');
  assert.equal(buttons[0].textContent, '允许');
  assert.equal(buttons[0].classList.contains('is-primary'), true);

  buttons[0].click();
  assert.deepEqual(answered, [['a1', 'allow']]);

  view.destroy();
});

await t('闲聊审批：pending 但拿不到活体决策时只说明失效，不留死按钮', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({
    document: h.doc,
    getPendingDecision: () => null,
    onAnswerApproval: () => assert.fail('不应有按钮可点'),
  });
  view.setState({
    entries: [
      {
        id: 'e2',
        actor: 'agent',
        occurredAt: 1700000000000,
        item: { kind: 'approval', approvalId: 'a2', title: '授权', status: 'pending', detail: '等确认' },
      },
    ],
  });

  const root = h.doc.body.querySelector('.casual-view');
  assert.equal(root.querySelectorAll('.casual-approval-btn').length, 0, '不能留死按钮');
  assert.match(root.querySelector('.casual-approval-stale').textContent, /已失效|其他端处理/);

  view.destroy();
});

/* =========================================================================
 * 总结判定
 * ========================================================================= */
if (bad > 0) {
  console.error(`\nFAILED (${bad} tests failed)`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
