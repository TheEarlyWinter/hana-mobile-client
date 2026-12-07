/* tests/casual_view.test.mjs — Hana 宿主闲聊（Casual Chat）视图层测试
 *
 * 测试覆盖：
 * 1. 8 种 item.kind 各渲染出对应节点（voice 渲染为可播放语音气泡）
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
await t('8 种 item.kind 各渲染出对应结构（voice 渲染为语音气泡）', () => {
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

  // 8. voice（语音气泡：无 url 不可播，但转文字仍可展开）
  const voiceEl = root.querySelector('.casual-voice');
  assert.ok(voiceEl, 'voice 应渲染 .casual-voice 语音气泡');
  const voicePlay = voiceEl.querySelector('.casual-voice-play');
  assert.ok(voicePlay, '语音气泡应有播放入口');
  assert.equal(voicePlay.disabled, true, '无 url 的语音播放按钮必须禁用');
  assert.equal(voiceEl.querySelector('.casual-voice-transcript').hidden, true, '转文字默认收起');
  assert.ok(voiceEl.querySelector('.casual-voice-transcript').textContent.includes('喵呜，好梦呀！'));
  assert.equal(voiceEl.querySelector('.casual-voice-transcript-toggle').textContent, '转文字');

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
 * 17. 闲聊回复防上跳与增量渲染（版块 1）
 *
 * 真机现象：模型回复期间列表被反复 replaceChildren，未读从 0→1→0 各重建一次；
 * 清空瞬间 scrollTop 归零被当成用户上滑，误触 onLoadEarlier，界面还会闪一下。
 * 这里钉住：尾部增量追加零重建、unread 解耦只动分隔线、typing 跟底不拽人、
 * 重建期间的程序性 scroll 不得脱钩或补页。
 * ========================================================================= */

/** 两条以上同 actor 尾部追加的素材（时间连续，不产生时间分隔线）。 */
function casualAppendEntries() {
  return [
    { id: 'r1', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'text', text: '第一句' } },
    { id: 'r2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '第二句' } },
    { id: 'r3', actor: 'agent', occurredAt: 1700000002000, item: { kind: 'text', text: '第三句' } },
  ];
}

await t('模型连续回复 1→2→3 条：旧行节点原地保留，贴底用户始终跟随最新底部', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');
  messagesEl.clientHeight = 600;
  messagesEl.scrollHeight = 1000;

  const [r1, r2, r3] = casualAppendEntries();
  view.open();
  view.setState({ entries: [r1] });

  const firstRow = root.querySelector('.casual-row-id-r1');
  assert.ok(firstRow, '第一条应已渲染');
  assert.equal(messagesEl.scrollTop, 1000, '夹具：起始应贴底');

  messagesEl.scrollHeight = 1100;
  view.setState({ entries: [r1, r2] });
  assert.ok(root.querySelector('.casual-row-id-r1') === firstRow, '追加第 2 条不得重建第 1 条 DOM');
  assert.equal(messagesEl.scrollTop, 1100, '追加第 2 条后应继续贴底');

  const secondRow = root.querySelector('.casual-row-id-r2');
  messagesEl.scrollHeight = 1200;
  view.setState({ entries: [r1, r2, r3] });
  assert.ok(root.querySelector('.casual-row-id-r1') === firstRow, '追加第 3 条不得重建第 1 条 DOM');
  assert.ok(root.querySelector('.casual-row-id-r2') === secondRow, '追加第 3 条不得重建第 2 条 DOM');
  assert.equal(messagesEl.scrollTop, 1200, '追加第 3 条后应继续贴底');

  view.destroy();
});

await t('已读回包 unread 2→0 期间未读分隔线保持钉住，发消息/退出移除也不重建行或改 scrollTop', () => {
  const h = createHarness({ debug: false });
  let loadEarlier = 0;
  const view = createCasualView({ document: h.doc, onLoadEarlier: () => { loadEarlier += 1; } });
  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');
  messagesEl.clientHeight = 600;
  messagesEl.scrollHeight = 2000;

  const entries = [
    { id: 'm1', actor: 'user', occurredAt: 1700000000000, item: { kind: 'text', text: '1' } },
    { id: 'm2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '2' } },
    { id: 'm3', actor: 'agent', occurredAt: 1700000002000, item: { kind: 'text', text: '3' } },
    { id: 'm4', actor: 'agent', occurredAt: 1700000003000, item: { kind: 'text', text: '4' } },
  ];

  view.open();
  view.setState({ entries, unread: 2, hasMore: true, loadingEarlier: true });
  assert.ok(root.querySelector('.casual-unread-divider'), '夹具：进场未读分隔线应在');

  const m1 = root.querySelector('.casual-row-id-m1');
  const m3 = root.querySelector('.casual-row-id-m3');
  assert.ok(m1 && m3, '夹具：行应已渲染');

  // 把视口放到顶部附近并派发一次用户 scroll：若 unread 归零触发了重建/补页，
  // 这里会立刻多一次 onLoadEarlier（loadingEarlier 挡住夹具自身那一次）。
  messagesEl.scrollTop = 10;
  messagesEl.dispatchEvent('scroll');

  // 方案 A：已读回包把 unread 归零后，当前仍停留在闲聊内，分隔线应继续钉在 m3 上方，
  // 不会刚点进来 100ms 就「呼」一下消失，且不重建行、不动 scrollTop。
  view.setState({ entries, unread: 0 });
  const dividerAfterRead = root.querySelector('.casual-unread-divider');
  assert.ok(dividerAfterRead, '已读回包归零时仍应钉住进场未读分隔线，避免刚进来就闪没');
  assert.ok(dividerAfterRead.nextSibling === m3, '分隔线必须仍钉在第一条未读 m3 上方');
  assert.ok(root.querySelector('.casual-row-id-m1') === m1, 'unread 归零不得重建已有行');
  assert.ok(root.querySelector('.casual-row-id-m3') === m3, 'unread 归零不得重建已有行');
  assert.equal(messagesEl.scrollTop, 10, 'unread 归零不得写回 scrollTop');
  assert.equal(loadEarlier, 0, 'unread 归零不得误触发 onLoadEarlier');

  // 退出闲聊（close）时清掉钉住的分隔线，同样不得重建已有行或改 scrollTop。
  view.close();
  assert.ok(root.querySelector('.casual-unread-divider') === null, '退出闲聊后必须清掉未读分隔线');
  assert.ok(root.querySelector('.casual-row-id-m1') === m1, '清分隔线不得重建已有行');
  assert.ok(root.querySelector('.casual-row-id-m3') === m3, '清分隔线不得重建已有行');
  assert.equal(messagesEl.scrollTop, 10, '退出清分隔线不得写回 scrollTop');

  view.destroy();
});

await t('typing 出现/消失：贴底用户继续贴底，看历史用户纹丝不动', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');
  messagesEl.clientHeight = 600;
  messagesEl.scrollHeight = 1200;

  view.open();
  view.setState({ entries: casualAppendEntries().slice(0, 2) });
  assert.equal(messagesEl.scrollTop, 1200, '夹具：初始贴底');

  // 条目没变，只是「对方正在输入…」出现：高度变化后必须跟着贴底。
  messagesEl.scrollHeight = 1260;
  view.setState({ typing: true });
  assert.equal(messagesEl.scrollTop, 1260, '贴底用户在 typing 出现时应跟随到底');

  // 用户主动上翻看历史后，typing 的显隐都不能把视口拽回底部。
  messagesEl.scrollTop = 300;
  messagesEl.dispatchEvent('scroll');
  messagesEl.scrollHeight = 1320;
  view.setState({ typing: false });
  view.setState({ typing: true });
  assert.equal(messagesEl.scrollTop, 300, '看历史时 typing 显隐不得动滚动位置');

  view.destroy();
});

await t('同 actor 尾部增量追加：前一行同步隐藏头像并更新 consecutive / group 类', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  const root = h.doc.body.querySelector('.casual-view');
  const user = { id: 'u1', actor: 'user', occurredAt: 1700000000000, item: { kind: 'text', text: '我来啦' } };
  const r2 = { id: 'r2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '第二条' } };
  const r3 = { id: 'r3', actor: 'agent', occurredAt: 1700000002000, item: { kind: 'text', text: '第三条' } };

  view.setState({ agentName: '小鲸鱼', avatarUrl: 'https://avatar/a.png', entries: [user, r2] });
  const row2 = root.querySelector('.casual-row-id-r2');
  assert.ok(row2, '第二条应已渲染');
  assert.equal(row2.classList.contains('casual-row--consecutive'), false, '夹具：用户与助手不同组，不是 consecutive');
  const avatar2 = row2.querySelector('.casual-avatar');
  assert.ok(avatar2, '助手行应有头像框');
  assert.ok(avatar2.querySelector('img'), '夹具：组尾行头像应有图');

  view.setState({ entries: [user, r2, r3] });
  assert.ok(root.querySelector('.casual-row-id-r2') === row2, '增量追加不得重建前一行');
  assert.equal(row2.classList.contains('casual-row--group-start'), true, '前一行应从组尾变成组首');
  assert.equal(row2.classList.contains('casual-row--group-end'), false, '前一行不再是组尾');
  assert.equal(avatar2.classList.contains('casual-avatar--empty'), true, '前一行头像应被占位隐藏');
  assert.ok(avatar2.querySelector('img') === null, '占位头像不应残留图片');

  const row3 = root.querySelector('.casual-row-id-r3');
  assert.equal(row3.classList.contains('casual-row--group-end'), true, '新尾行应为组尾');

  // 再追加一条：原本的组尾变成中间行（consecutive + 头像占位），新行成为组尾。
  const r4 = { id: 'r4', actor: 'agent', occurredAt: 1700000003000, item: { kind: 'text', text: '第四条' } };
  view.setState({ entries: [user, r2, r3, r4] });
  assert.ok(root.querySelector('.casual-row-id-r3') === row3, '连续追加不得重建已有行');
  assert.equal(row3.classList.contains('casual-row--consecutive'), true, '中间行应为 consecutive');
  assert.equal(row3.querySelector('.casual-avatar').classList.contains('casual-avatar--empty'), true, '中间行头像应占位');
  assert.equal(root.querySelector('.casual-row-id-r4').classList.contains('casual-row--group-end'), true, '末行应为组尾');

  view.destroy();
});

await t('全量重建期间 scrollTop 被浏览器暂置 0：不脱钩、不误拉更早页', () => {
  const h = createHarness({ debug: false });
  let loadEarlier = 0;
  const view = createCasualView({ document: h.doc, onLoadEarlier: () => { loadEarlier += 1; } });
  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');
  const listEl = root.querySelector('.casual-list');
  messagesEl.clientHeight = 600;
  messagesEl.scrollHeight = 1200;

  const newer = { id: 'p2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '新一点' } };
  const older = { id: 'p1', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'text', text: '更早' } };
  view.open();
  view.setState({ entries: [newer], hasMore: true, loadingEarlier: false });
  assert.equal(messagesEl.scrollTop, 1200, '夹具：贴底');

  // 模拟浏览器：replaceChildren 清空高度时同步派发一次 scrollTop=0 的 scroll。
  const original = listEl.replaceChildren.bind(listEl);
  let injected = false;
  listEl.replaceChildren = (...args) => {
    if (!injected) {
      injected = true;
      messagesEl.scrollTop = 0;
      messagesEl.dispatchEvent('scroll');
    }
    return original(...args);
  };

  // 前插一页更早历史（首条 id 变化，走全量重建；贴底意图不能被清零）。
  messagesEl.scrollHeight = 1400;
  view.setState({ entries: [older, newer] });
  listEl.replaceChildren = original;
  assert.ok(injected, '夹具：重建路径确实被走过');
  assert.equal(loadEarlier, 0, '重建期间的 scrollTop=0 不得误触发 onLoadEarlier');
  assert.equal(messagesEl.scrollTop, 1400, '贴底意图必须保住并跟到新底部');

  // 若重建期间被误脱钩，这次尾部追加就不会跟底。
  messagesEl.scrollHeight = 1500;
  view.setState({
    entries: [older, newer, { id: 'p3', actor: 'agent', occurredAt: 1700000002000, item: { kind: 'text', text: '又一条' } }],
  });
  assert.equal(messagesEl.scrollTop, 1500, '重建后仍应保持贴底意图');

  view.destroy();
});

await t('.casual-messages 声明 overflow-anchor: none，阻断浏览器滚动锚定补偿', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const css = fs.readFileSync(path.join(repoRoot, 'web', 'casual.css'), 'utf8');
  const block = /(?:^|\n)\.casual-messages\s*\{([^}]*)\}/m.exec(css);
  assert.ok(block, 'casual.css 应存在 .casual-messages 规则');
  assert.match(block[1], /overflow-anchor:\s*none\s*;/, '.casual-messages 必须关闭 overflow-anchor');
});

await t('列表内容异步撑高（如历史卡片 iframe 加载）：贴底时跟到底，翻历史时不拽回', async () => {
  const h = createHarness({ debug: false });
  const resizeObserver = installResizeObserver();
  try {
    const view = createCasualView({ document: h.doc });
    const root = h.doc.body.querySelector('.casual-view');
    const messagesEl = root.querySelector('.casual-messages');
    const listEl = root.querySelector('.casual-list');
    const scroll = installClampedScroll(messagesEl, { clientHeight: 600, scrollHeight: 2400 });

    view.open();
    view.setState({ entries: casualTextEntries(24) });
    await tick(30);
    assert.ok(
      resizeObserver.observersOf(listEl).length > 0,
      '必须同时观察 .casual-list，否则卡片异步撑高时 overflow-anchor:none 会把最新消息挤到屏外',
    );
    assert.equal(messagesEl.scrollTop, 1800, '夹具：初始贴底');

    // 模拟更早一条卡片 iframe 异步回填高度（+600px）：clientHeight 不变，scrollHeight 变大。
    messagesEl.scrollHeight = 3000;
    resizeObserver.deliver(listEl);
    await tick(30);
    assert.equal(messagesEl.scrollTop, 2400, '贴底时 listEl 撑高必须补跟到新底部');

    // 用户往上翻看历史后，listEl 再次撑高绝不能把人拽回底部。
    messagesEl.scrollTop = 900;
    messagesEl.dispatchEvent('scroll');
    messagesEl.scrollHeight = 3400;
    resizeObserver.deliver(listEl);
    await tick(30);
    assert.equal(messagesEl.scrollTop, 900, '翻历史时 listEl 撑高绝不能强拽回底部');

    view.destroy();
    assert.equal(resizeObserver.observersOf(listEl).length, 0, 'destroy 必须断开 listEl 的尺寸观察');
  } finally {
    resizeObserver.uninstall();
  }
});

await t('乐观发送转服务端确认（尾部替换）：只原地修补尾部，零 replaceChildren 且不重复时间分隔线', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  const root = h.doc.body.querySelector('.casual-view');
  const listEl = root.querySelector('.casual-list');

  const e1 = { id: 'e1', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'text', text: '旧消息1' } };
  const e2 = { id: 'e2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '旧消息2' } };
  // 跨过 5 分钟门槛，顺带验证尾部替换不会留下重复的 .casual-time-divider
  const pending = {
    id: 'local-1',
    actor: 'user',
    occurredAt: 1700000400000,
    pending: true,
    item: { kind: 'text', text: '刚发的' },
  };
  const confirmed = {
    id: 'srv-101',
    actor: 'user',
    occurredAt: 1700000400500,
    pending: false,
    item: { kind: 'text', text: '刚发的' },
  };

  view.open();
  view.setState({ entries: [e1, e2, pending] });
  const rowsBefore = listEl.querySelectorAll('.casual-row');
  assert.equal(rowsBefore.length, 3);
  const row1Before = rowsBefore[0];
  const row2Before = rowsBefore[1];
  assert.equal(listEl.querySelectorAll('.casual-time-divider').length, 2, '夹具：2 条时间分隔线');

  let rebuildCalls = 0;
  const origReplace = listEl.replaceChildren.bind(listEl);
  listEl.replaceChildren = (...args) => {
    rebuildCalls += 1;
    return origReplace(...args);
  };

  // 乐观条目转为服务端确认条目（id / pending / occurredAt 变化）：应走尾部修补，绝不整表重建。
  view.setState({ entries: [e1, e2, confirmed] });
  assert.equal(rebuildCalls, 0, '乐观发送转服务端确认不得触发 replaceChildren 整表重建');
  const rowsAfter = listEl.querySelectorAll('.casual-row');
  assert.equal(rowsAfter.length, 3);
  assert.ok(rowsAfter[0] === row1Before, '前序节点 1 必须原地保留（避免重挂历史卡片 iframe）');
  assert.ok(rowsAfter[1] === row2Before, '前序节点 2 必须原地保留');
  assert.equal(listEl.querySelectorAll('.casual-status--pending').length, 0, '确认后不应再有发送中标记');
  assert.equal(listEl.querySelectorAll('.casual-time-divider').length, 2, '尾部替换不能产生重复时间分隔线');

  // 紧接着模型回复追加：仍零整表重建。
  const reply = { id: 'srv-102', actor: 'agent', occurredAt: 1700000402000, item: { kind: 'text', text: '收到' } };
  view.setState({ entries: [e1, e2, confirmed, reply] });
  assert.equal(rebuildCalls, 0, '确认后再追加回复也不得整表重建');
  assert.ok(listEl.querySelectorAll('.casual-row')[0] === row1Before, '回复到达后前序节点仍原地保留');

  listEl.replaceChildren = origReplace;
  view.destroy();
});

await t('被替换的尾部包含卡片条目时安全退回整表重建，避免卡片桥泄漏', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  const root = h.doc.body.querySelector('.casual-view');
  const listEl = root.querySelector('.casual-list');

  const e1 = { id: 'e1', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'text', text: '前缀' } };
  const c1 = { id: 'c1', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'card', block: { cardId: 'k1', title: 'v1' } } };
  const c2 = { id: 'c1', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'card', block: { cardId: 'k1', title: 'v2' } } };

  view.open();
  view.setState({ entries: [e1, c1] });

  let rebuildCalls = 0;
  const origReplace = listEl.replaceChildren.bind(listEl);
  listEl.replaceChildren = (...args) => {
    rebuildCalls += 1;
    return origReplace(...args);
  };

  view.setState({ entries: [e1, c2] });
  assert.equal(rebuildCalls, 1, '被替换的尾部含卡片时必须走 rebuild 以执行 disposeMountedCards');

  listEl.replaceChildren = origReplace;
  view.destroy();
});

await t('贴底实时看回复：不闪出「以下为新消息」分隔线，但仍静默上报已读', () => {
  const h = createHarness({ debug: false });
  const markedIds = [];
  const view = createCasualView({
    document: h.doc,
    onMarkRead: (id) => {
      markedIds.push(id);
      return Promise.resolve(true);
    },
  });
  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');
  messagesEl.clientHeight = 600;
  messagesEl.scrollHeight = 1600;

  const e1 = { id: 'live-1', actor: 'user', occurredAt: 1700000000000, item: { kind: 'text', text: '发十条' } };
  // 模拟真实进场：open → loading → 首屏到达（无未读）
  view.open();
  view.setState({ loading: true, entries: [], unread: 0 });
  view.setState({ loading: false, entries: [e1], unread: 0 });
  assert.ok(root.querySelector('.casual-unread-divider') === null, '首屏无未读时无分隔线');

  // 停在底部连续收到两批回复：每批宿主都会把 unread 顶成 1，然后已读回包归零。
  const r1 = { id: 'live-2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '1' } };
  messagesEl.scrollHeight = 1700;
  view.setState({ entries: [e1, r1], unread: 1 });
  assert.ok(root.querySelector('.casual-unread-divider') === null, '贴底实时看回复不得闪出「以下为新消息」');
  assert.deepEqual(markedIds, ['live-2'], '不画分隔线但仍需静默上报已读');

  view.setState({ entries: [e1, r1], unread: 0 });
  assert.ok(root.querySelector('.casual-unread-divider') === null);

  const r2 = { id: 'live-3', actor: 'agent', occurredAt: 1700000002000, item: { kind: 'text', text: '2' } };
  messagesEl.scrollHeight = 1800;
  view.setState({ entries: [e1, r1, r2], unread: 1 });
  assert.ok(root.querySelector('.casual-unread-divider') === null, '连续第 2 条实时回复同样不得闪出分隔线');
  assert.deepEqual(markedIds, ['live-2', 'live-3'], '第 2 条同样静默上报已读');

  view.destroy();
});

await t('退出期间有新消息再进场：未读分隔线钉在首条未读上不闪走，连发不飘，发新消息或退出才清', () => {
  const h = createHarness({ debug: false });
  const markedIds = [];
  const view = createCasualView({
    document: h.doc,
    onMarkRead: (id) => {
      markedIds.push(id);
      return Promise.resolve(true);
    },
  });
  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');
  const inputEl = root.querySelector('.casual-input');
  const sendBtn = root.querySelector('.casual-send-btn');
  messagesEl.clientHeight = 600;
  messagesEl.scrollHeight = 2000;

  const base = [
    { id: 'u1', actor: 'user', occurredAt: 1700000000000, item: { kind: 'text', text: '旧' } },
    { id: 'u2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '未读1' } },
    { id: 'u3', actor: 'agent', occurredAt: 1700000002000, item: { kind: 'text', text: '未读2' } },
  ];

  // 1. 退出状态期间 WS 收到 2 条未读，再点进闲聊：open 立即上报已读，同时把分隔线钉在 u2。
  view.setState({ loading: false, entries: base, unread: 2 });
  view.open();
  assert.deepEqual(markedIds, ['u2'], '进场立刻上报已读让首页红点清零');
  // 模拟紧随 open 的 store.refresh（loading → false）与已读回包（unread → 0）
  view.setState({ loading: true, entries: base, unread: 2 });
  view.setState({ showCallButton: true });
  view.setState({ loading: false, entries: base, unread: 0 });
  const u2Row = root.querySelector('.casual-row-id-u2');
  const divAfterRead = root.querySelector('.casual-unread-divider');
  assert.ok(divAfterRead, '已读回包归零后，本次停留在闲聊期间分隔线必须留着不闪走');
  assert.ok(divAfterRead.nextSibling === u2Row, '分隔线仍应钉在首条未读 u2 上方');

  // 2. 助手在末尾继续连发 u4：分隔线依然钉在 u2，不跟着往下飘。
  const u4 = { id: 'u4', actor: 'agent', occurredAt: 1700000003000, item: { kind: 'text', text: '续发3' } };
  view.setState({ entries: [...base, u4], unread: 1 });
  view.setState({ entries: [...base, u4], unread: 0 });
  const divAfterMore = root.querySelector('.casual-unread-divider');
  assert.ok(divAfterMore && divAfterMore.nextSibling === u2Row, '后续连发期间锚点稳稳留在 u2 上方');

  // 3. 用户自己发新消息（输入发送）：立刻清除未读分隔线。
  inputEl.value = '看到了';
  inputEl.dispatchEvent('input');
  sendBtn.click();
  assert.ok(root.querySelector('.casual-unread-divider') === null, '用户发新消息时应立刻清除未读分隔线');
  const u5 = { id: 'u5', actor: 'user', occurredAt: 1700000004000, item: { kind: 'text', text: '看到了' } };
  view.setState({ entries: [...base, u4, u5], unread: 0 });
  assert.ok(root.querySelector('.casual-unread-divider') === null, '发送落盘后不再闪回分隔线');

  // 4. 用户往上翻历史（脱钩）后新来一条回复：重新钉出「以下为新消息」，且已读归零仍留着，直到贴纸/用户消息或退出才清。
  messagesEl.scrollTop = 200;
  messagesEl.dispatchEvent('scroll');
  const u6 = { id: 'u6', actor: 'agent', occurredAt: 1700000005000, item: { kind: 'text', text: '翻历史时新来' } };
  view.setState({ entries: [...base, u4, u5, u6], unread: 1 });
  view.setState({ entries: [...base, u4, u5, u6], unread: 0 });
  const divScrolledUp = root.querySelector('.casual-unread-divider');
  assert.ok(divScrolledUp && divScrolledUp.nextSibling === root.querySelector('.casual-row-id-u6'), '翻历史时新来的未读应钉在 u6 上方不闪走');

  // 模拟贴纸等绕过输入框的用户消息追加：同样自动清掉未读分隔线。
  const u7 = { id: 'u7', actor: 'user', occurredAt: 1700000006000, item: { kind: 'sticker', url: '/s/1.png' } };
  view.setState({ entries: [...base, u4, u5, u6, u7], unread: 0 });
  assert.ok(root.querySelector('.casual-unread-divider') === null, '用户发出贴纸等新消息后自动清除未读分隔线');

  view.destroy();
});

await t('翻历史期间新消息头像/贴纸 img 触发 load，不得把视口强制拽回底部；贴底时正常跟底', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  const root = h.doc.body.querySelector('.casual-view');
  const messagesEl = root.querySelector('.casual-messages');
  const listEl = root.querySelector('.casual-list');
  messagesEl.clientHeight = 600;
  messagesEl.scrollHeight = 2000;

  const base = [
    { id: 'ml-1', actor: 'user', occurredAt: 1700000000000, item: { kind: 'text', text: '旧消息' } },
    { id: 'ml-2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '旧回复' } },
  ];
  view.open();
  view.setState({ avatarUrl: '/api/agents/hakimi/avatar', entries: base, unread: 0 });
  assert.equal(messagesEl.scrollTop, 2000, '夹具：初始贴底');

  // 用户往上翻看历史（脱钩）
  messagesEl.scrollTop = 200;
  messagesEl.dispatchEvent('scroll');

  // 模型发来一条带头像的新消息，随后头像 <img> 触发 load（捕获阶段落到 listEl）
  const next = { id: 'ml-3', actor: 'agent', occurredAt: 1700000002000, item: { kind: 'text', text: '新消息' } };
  messagesEl.scrollHeight = 2120;
  view.setState({ entries: [...base, next], unread: 1 });
  const avatarImg = root.querySelector('.casual-row-id-ml-3 .casual-avatar-img');
  assert.ok(avatarImg, '夹具：新助手消息应带头像 img');
  listEl.dispatchEvent('load', { target: avatarImg });
  assert.equal(messagesEl.scrollTop, 200, '翻历史时新消息头像 img load 绝不能强拽回底部');

  // 用户自己滚回底部重新挂钩后，贴纸/图片异步加载撑高应正常跟到底
  messagesEl.scrollTop = 1520;
  messagesEl.dispatchEvent('scroll');
  const sticker = {
    id: 'ml-4',
    actor: 'agent',
    occurredAt: 1700000003000,
    item: { kind: 'sticker', stickerId: 's1', url: '/api/casual/stickers/file/p/a.webp' },
  };
  view.setState({ entries: [...base, next, sticker], unread: 1 });
  messagesEl.scrollHeight = 2300;
  const stickerImg = root.querySelector('.casual-row-id-ml-4 .casual-sticker-img');
  assert.ok(stickerImg, '夹具：贴纸应带 img');
  listEl.dispatchEvent('load', { target: stickerImg });
  assert.equal(messagesEl.scrollTop, 2300, '贴底时贴纸 img load 撑高必须继续跟到底');

  view.destroy();
});

/* =========================================================================
 * 18. 闲聊可播放语音气泡（版块 2）
 *
 * 真实 DTO 常常不带 durationMs / waveform：前端绝不能显示 0" 或 NaN"，
 * 必须在 loadedmetadata 后回填并按 key 缓存；转文字默认收起，展开态跨轮询保持；
 * 播放器是闭包级单实例，严格互斥，close/reset/destroy 立刻静音。
 * ========================================================================= */

/** 假 Audio：记录 play/pause 与监听器，用例可以手动派发 loadedmetadata / playing / error。 */
function createMockAudio() {
  const listeners = new Map();
  const audio = {
    src: '',
    paused: true,
    currentTime: 0,
    duration: Number.NaN,
    playCalls: 0,
    pauseCalls: 0,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter((one) => one !== fn));
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn({ type, target: audio });
    },
    listenerCount() {
      let total = 0;
      for (const list of listeners.values()) total += list.length;
      return total;
    },
    listenersFor(type) {
      return [...(listeners.get(type) || [])];
    },
    play() {
      audio.playCalls += 1;
      audio.paused = false;
      return Promise.resolve();
    },
    pause() {
      audio.pauseCalls += 1;
      audio.paused = true;
      audio.emit('pause');
    },
    setDuration(seconds) {
      audio.duration = seconds;
      audio.emit('loadedmetadata');
    },
  };
  return audio;
}

const voiceEntry = (overrides = {}, entryId = 'v1') => ({
  id: entryId,
  actor: 'agent',
  occurredAt: 1700000000000,
  item: {
    kind: 'voice',
    text: '诶，怎么了，这会儿情绪还在吗？',
    url: '/api/resources/res_1/content',
    mime: 'audio/mpeg',
    durationMs: 2500,
    ...overrides,
  },
});

await t('有效语音：可播按钮 + 时长 3" + 转文字默认收起', () => {
  const h = createHarness({ debug: false });
  const audio = createMockAudio();
  const view = createCasualView({ document: h.doc, createAudio: () => audio });
  view.setState({ entries: [voiceEntry()] });

  const root = h.doc.body.querySelector('.casual-view');
  const voice = root.querySelector('.casual-voice');
  assert.ok(voice, '应渲染语音气泡');
  assert.equal(voice.dataset.voiceKey, 'v1');
  assert.equal(voice.dataset.playable, 'true');

  const play = voice.querySelector('.casual-voice-play');
  assert.ok(play, '应有播放入口');
  assert.equal(play.disabled, false);
  assert.equal(play.getAttribute('aria-pressed'), 'false');
  assert.equal(voice.querySelector('.casual-voice-duration').textContent, '3"');

  const toggle = voice.querySelector('.casual-voice-transcript-toggle');
  assert.ok(toggle, '有原文时应给「转文字」');
  assert.equal(toggle.textContent, '转文字');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  const transcript = voice.querySelector('.casual-voice-transcript');
  assert.equal(transcript.hidden, true, '转文字默认必须收起');
  assert.ok(transcript.textContent.includes('这会儿情绪还在吗'));

  view.destroy();
});

await t('无 durationMs 时不显示 0"/NaN"，loadedmetadata 后回填并按 key 缓存', () => {
  const h = createHarness({ debug: false });
  const audio = createMockAudio();
  const view = createCasualView({ document: h.doc, createAudio: () => audio });
  const noDuration = voiceEntry({ durationMs: undefined });
  view.setState({ entries: [noDuration] });

  const root = h.doc.body.querySelector('.casual-view');
  const voice = root.querySelector('.casual-voice');
  const durationEl = voice.querySelector('.casual-voice-duration');
  assert.doesNotMatch(durationEl.textContent, /0"|NaN/);

  voice.querySelector('.casual-voice-play').click();
  audio.emit('playing');
  assert.equal(voice.classList.contains('is-playing'), true, 'playing 事件后进入播放态');

  audio.setDuration(4.4);
  assert.equal(durationEl.textContent, '4"', 'loadedmetadata 后应按实测时长回填');

  // 切走再切回来：缓存命中，不依赖服务端 durationMs。
  view.setState({ entries: [voiceEntry({ durationMs: undefined }, 'v2')] });
  const second = root.querySelector('.casual-voice');
  assert.equal(second.dataset.voiceKey, 'v2');
  assert.equal(second.querySelector('.casual-voice-duration').textContent, '语音');

  view.destroy();
});

await t('点「转文字」展开原文并切换收起文案，轮询 / 追加新消息后展开态保持', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc, createAudio: () => createMockAudio() });
  view.setState({ entries: [voiceEntry()] });
  const root = h.doc.body.querySelector('.casual-view');
  let voice = root.querySelector('.casual-voice');
  const toggle = voice.querySelector('.casual-voice-transcript-toggle');

  toggle.click();
  assert.equal(voice.querySelector('.casual-voice-transcript').hidden, false, '点击后应展开');
  assert.equal(toggle.textContent, '收起文字');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');

  // 同条目轮询：签名不变，不能把展开态冲掉。
  view.setState({ typing: true });
  voice = root.querySelector('.casual-voice');
  assert.equal(voice.querySelector('.casual-voice-transcript').hidden, false, '轮询后展开态保持');
  assert.equal(voice.querySelector('.casual-voice-transcript-toggle').textContent, '收起文字');

  // 尾部追加新消息：旧语音节点保留，展开态继续保持。
  view.setState({
    entries: [
      voiceEntry(),
      { id: 't2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '新的一条' } },
    ],
  });
  voice = root.querySelector('.casual-voice');
  assert.equal(voice.querySelector('.casual-voice-transcript').hidden, false, '追加新消息后展开态保持');

  // 再次点击收起。
  voice.querySelector('.casual-voice-transcript-toggle').click();
  assert.equal(voice.querySelector('.casual-voice-transcript').hidden, true);
  assert.equal(voice.querySelector('.casual-voice-transcript-toggle').textContent, '转文字');

  view.destroy();
});

await t('单音频严格互斥：A→B 自动停 A，再点 B 停止，切歌不产生 pause 误复位', () => {
  const h = createHarness({ debug: false });
  const audio = createMockAudio();
  const view = createCasualView({ document: h.doc, createAudio: () => audio });
  view.setState({
    entries: [
      voiceEntry({ url: '/a.mp3' }, 'va'),
      voiceEntry({ url: '/b.mp3' }, 'vb'),
    ],
  });
  const root = h.doc.body.querySelector('.casual-view');
  const [voiceA, voiceB] = root.querySelectorAll('.casual-voice');

  voiceA.querySelector('.casual-voice-play').click();
  audio.emit('playing');
  assert.equal(audio.src, '/a.mp3');
  assert.equal(voiceA.classList.contains('is-playing'), true);

  voiceB.querySelector('.casual-voice-play').click();
  assert.equal(audio.pauseCalls >= 1, true, '切歌前必须先暂停上一条');
  assert.equal(audio.src, '/b.mp3');
  audio.emit('playing');
  assert.equal(voiceB.classList.contains('is-playing'), true);
  assert.equal(voiceA.classList.contains('is-playing'), false, 'A 必须停下来');
  assert.equal(audio.playCalls, 2);

  // 再点 B：停止并回到空闲。
  voiceB.querySelector('.casual-voice-play').click();
  assert.equal(voiceB.classList.contains('is-playing'), false);
  assert.equal(voiceB.querySelector('.casual-voice-play').getAttribute('aria-pressed'), 'false');

  view.destroy();
});

await t('播放 A 期间模型追加新消息：播放不断、语音节点不被重建', () => {
  const h = createHarness({ debug: false });
  const audio = createMockAudio();
  const view = createCasualView({ document: h.doc, createAudio: () => audio });
  view.setState({ entries: [voiceEntry({ id: 'va', url: '/a.mp3' })] });
  const root = h.doc.body.querySelector('.casual-view');
  const voice = root.querySelector('.casual-voice');
  voice.querySelector('.casual-voice-play').click();
  audio.emit('playing');
  const pauseBefore = audio.pauseCalls;

  view.setState({
    entries: [
      voiceEntry({ id: 'va', url: '/a.mp3' }),
      { id: 'new1', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '插一条新消息' } },
    ],
  });

  const sameVoice = root.querySelector('.casual-voice');
  assert.ok(sameVoice === voice, '增量追加不得重建正在播放的语音节点');
  assert.equal(sameVoice.classList.contains('is-playing'), true, '轮询追加不得中断播放');
  assert.equal(audio.pauseCalls, pauseBefore, '不得调用 pause');
  assert.equal(audio.src, '/a.mp3');

  view.destroy();
});

await t('play() reject 与 error 事件都安全降级为错误态，不抛未捕获异常', async () => {
  const h = createHarness({ debug: false });
  const audio = createMockAudio();
  audio.play = () => Promise.reject(new Error('autoplay blocked'));
  const view = createCasualView({ document: h.doc, createAudio: () => audio });
  view.setState({ entries: [voiceEntry()] });
  const root = h.doc.body.querySelector('.casual-view');
  const voice = root.querySelector('.casual-voice');

  voice.querySelector('.casual-voice-play').click();
  await tick(0);
  assert.equal(voice.classList.contains('is-error'), true, 'play reject 必须落到错误态，不能是未处理拒绝');
  assert.equal(voice.querySelector('.casual-voice-error').hidden, false, '应显示失败提示');

  // 再点一次重试：这次成功。
  audio.play = () => { audio.playCalls += 1; return Promise.resolve(); };
  voice.querySelector('.casual-voice-play').click();
  audio.emit('playing');
  assert.equal(voice.classList.contains('is-playing'), true);
  assert.equal(voice.classList.contains('is-error'), false);

  // 播放中触发 error：同样安全回到错误态。
  audio.emit('error');
  assert.equal(voice.classList.contains('is-error'), true);
  assert.equal(voice.classList.contains('is-playing'), false);

  view.destroy();
});

await t('close / reset / destroy 立刻停止播放并清理解码器；reset 清展开态', () => {
  const h = createHarness({ debug: false });
  const audio = createMockAudio();
  const view = createCasualView({ document: h.doc, createAudio: () => audio });
  view.setState({ entries: [voiceEntry()] });
  const root = h.doc.body.querySelector('.casual-view');
  const play = () => {
    root.querySelector('.casual-voice-play').click();
    audio.emit('playing');
  };

  view.open();
  play();
  assert.equal(root.querySelector('.casual-voice').classList.contains('is-playing'), true);
  const beforeClose = audio.pauseCalls;
  view.close();
  assert.equal(audio.pauseCalls > beforeClose, true, 'close() 必须立刻静音');
  assert.equal(root.querySelector('.casual-voice').classList.contains('is-playing'), false);

  view.open();
  play();
  root.querySelector('.casual-voice-transcript-toggle').click();
  assert.equal(root.querySelector('.casual-voice-transcript').hidden, false);
  const beforeReset = audio.pauseCalls;
  view.reset();
  assert.equal(audio.pauseCalls > beforeReset, true, 'reset() 必须停止播放');
  // reset 后同一份 entries 重新到达：重建后转文字回到默认收起。
  view.setState({ entries: [voiceEntry()] });
  assert.equal(root.querySelector('.casual-voice-transcript').hidden, true, 'reset() 必须清掉展开态');

  view.open();
  play();
  const beforeDestroy = audio.pauseCalls;
  view.destroy();
  assert.equal(audio.pauseCalls > beforeDestroy, true, 'destroy() 必须停止播放');
  assert.equal(audio.listenerCount(), 0, 'destroy() 必须解绑 audio 全部监听');
});

await t('expired / missing / 无 url：播放禁用并给不可用文案，转文字仍可看', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc, createAudio: () => createMockAudio() });
  view.setState({
    entries: [
      voiceEntry({ status: 'expired', url: '/e.mp3' }, 've'),
      voiceEntry({ status: 'missing', url: '/m.mp3' }, 'vm'),
      voiceEntry({ url: '' }, 'vn'),
    ],
  });
  const root = h.doc.body.querySelector('.casual-view');
  const voices = root.querySelectorAll('.casual-voice');
  assert.equal(voices.length, 3);

  for (const voice of voices) {
    assert.equal(voice.dataset.playable, 'false');
    assert.equal(voice.querySelector('.casual-voice-play').disabled, true, '不可播按钮必须真禁用');
  }
  assert.equal(voices[0].querySelector('.casual-voice-duration').textContent, '已过期');
  assert.equal(voices[1].querySelector('.casual-voice-duration').textContent, '语音不可用');
  assert.equal(voices[2].querySelector('.casual-voice-duration').textContent, '语音不可用');

  // 不可播但有原文：转文字仍能展开。
  voices[0].querySelector('.casual-voice-transcript-toggle').click();
  assert.equal(voices[0].querySelector('.casual-voice-transcript').hidden, false);

  view.destroy();
});

await t('语音签名纳入 url / status / durationMs：变更后会重绘对应气泡', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc, createAudio: () => createMockAudio() });
  view.setState({ entries: [voiceEntry()] });
  const root = h.doc.body.querySelector('.casual-view');
  assert.equal(root.querySelector('.casual-voice-duration').textContent, '3"');

  view.setState({ entries: [voiceEntry({ durationMs: 5000 })] });
  assert.equal(root.querySelector('.casual-voice-duration').textContent, '5"', 'durationMs 变化必须重绘');

  view.setState({ entries: [voiceEntry({ durationMs: 5000, status: 'expired' })] });
  assert.equal(root.querySelector('.casual-voice-play').disabled, true, 'status 变化必须重绘');
  assert.equal(root.querySelector('.casual-voice-duration').textContent, '已过期');

  view.destroy();
});



await t('reset() 清空已渲染元数据：同前缀新列表必须整表重建，不能增量复用死卡片', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc, createAudio: () => createMockAudio() });
  const v1 = voiceEntry({}, 'r1');
  const v2 = voiceEntry({}, 'r2');
  const v3 = voiceEntry({}, 'r3');

  view.setState({ entries: [v1, v2] });
  const root = h.doc.body.querySelector('.casual-view');
  const firstBefore = root.querySelector('.casual-voice');
  assert.ok(firstBefore, '初始应渲染语音行');

  // reset 会 disposeMountedCards()，旧 DOM 的卡片桥已注销；此时若还允许 append，
  // 会把死卡片留在屏上。清空 _renderedEntries / _renderedFirstId 后必须走 rebuild。
  view.reset();
  view.setState({ entries: [v1, v2, v3] });

  const firstAfter = root.querySelector('.casual-voice');
  assert.ok(firstAfter !== firstBefore, 'reset 后必须重建节点，不能复用已注销桥的旧节点');
  assert.equal(root.querySelectorAll('.casual-voice').length, 3, '重建后三行都在');

  view.destroy();
});

await t('语音 URL 白名单：只放行站内路径 / http(s) / blob，脚本与协议相对外链一律不可播', () => {
  const h = createHarness({ debug: false });
  const audio = createMockAudio();
  const view = createCasualView({ document: h.doc, createAudio: () => audio });
  view.setState({
    entries: [
      voiceEntry({ url: 'javascript:alert(1)' }, 'x1'),
      voiceEntry({ url: '//evil.example/a.mp3' }, 'x2'),
      voiceEntry({ url: 'data:audio/mpeg;base64,AAAA' }, 'x3'),
      voiceEntry({ url: 'https://cdn.example/a.mp3' }, 'x4'),
    ],
  });
  const root = h.doc.body.querySelector('.casual-view');
  const voices = root.querySelectorAll('.casual-voice');
  assert.equal(voices.length, 4);

  assert.equal(voices[0].dataset.playable, 'false', 'javascript: 不可播');
  assert.equal(voices[0].querySelector('.casual-voice-play').disabled, true);
  assert.equal(voices[1].dataset.playable, 'false', '协议相对 //host 不是站内路径');
  assert.equal(voices[2].dataset.playable, 'false', 'data: 不在白名单');
  assert.equal(voices[3].dataset.playable, 'true', 'https: 正常放行');

  voices[3].querySelector('.casual-voice-play').click();
  assert.equal(audio.src, 'https://cdn.example/a.mp3', '放行的 https 地址应真正交给 audio');

  view.destroy();
});

await t('快速切歌：A 迟到的 loadedmetadata / error 不得污染已切到的 B', () => {
  const h = createHarness({ debug: false });
  const audio = createMockAudio();
  // A 一直 loading，模拟弱网下 metadata 迟到。
  audio.play = () => new Promise(() => {});
  const view = createCasualView({ document: h.doc, createAudio: () => audio });
  view.setState({
    entries: [
      voiceEntry({ url: '/a.mp3', durationMs: undefined }, 'ga'),
      voiceEntry({ url: '/b.mp3', durationMs: undefined }, 'gb'),
    ],
  });
  const root = h.doc.body.querySelector('.casual-view');
  const [voiceA, voiceB] = root.querySelectorAll('.casual-voice');

  voiceA.querySelector('.casual-voice-play').click();
  assert.equal(voiceA.classList.contains('is-loading'), true);
  const staleMetadataA = audio.listenersFor('loadedmetadata').at(-1);
  const staleErrorA = audio.listenersFor('error').at(-1);

  voiceB.querySelector('.casual-voice-play').click();
  assert.equal(voiceB.classList.contains('is-loading'), true, 'B 应接管 loading');
  assert.equal(voiceA.classList.contains('is-loading'), false, 'A 必须回到空闲');

  // A 的旧回调迟到：即使 audio.duration 此刻有值，也不能写到 B 的时长上。
  audio.duration = 9;
  staleMetadataA();
  assert.equal(voiceB.querySelector('.casual-voice-duration').textContent, '语音', 'B 的时长不能被 A 的元数据污染');
  assert.doesNotMatch(voiceB.querySelector('.casual-voice-duration').textContent, /9"/);

  staleErrorA();
  assert.equal(voiceB.classList.contains('is-error'), false, 'A 的错误不能把 B 打成错误态');
  assert.equal(voiceB.classList.contains('is-loading'), true, 'B 仍在正常 loading');

  audio.emit('playing');
  assert.equal(voiceB.classList.contains('is-playing'), true);

  view.destroy();
});

await t('真实公网 origin 绝对 currentSrc 匹配站内相对语音地址：不吞 loadedmetadata 与 playing', () => {
  const h = createHarness({ debug: false });
  // 模拟真机在公网隧道 HTTPS 页面下运行（不是 http://localhost）
  h.doc.baseURI = 'https://mobile.example.test:8443/';
  const audio = createMockAudio();
  // 模拟真实 WebView：赋值相对路径 /api/resources/... 后浏览器将 currentSrc 解析为公网 HTTPS 绝对 URL。
  audio.play = () => {
    audio.playCalls += 1;
    audio.currentSrc = `https://mobile.example.test:8443${audio.src}`;
    return Promise.resolve();
  };
  const view = createCasualView({ document: h.doc, createAudio: () => audio });
  view.setState({
    entries: [
      voiceEntry({ url: '/api/resources/res_sf_real1/content', durationMs: undefined }, 'pub1'),
    ],
  });
  const root = h.doc.body.querySelector('.casual-view');
  const voice = root.querySelector('.casual-voice');

  voice.querySelector('.casual-voice-play').click();
  audio.duration = 4.2;
  audio.emit('loadedmetadata');
  audio.emit('playing');

  assert.equal(voice.classList.contains('is-playing'), true, '公网绝对 currentSrc 必须匹配成功并切入播放态');
  assert.equal(voice.querySelector('.casual-voice-duration').textContent, '4"', '公网绝对 currentSrc 必须正确回填时长');

  // 不同路径的音频源仍必须被拒绝
  audio.currentSrc = 'https://mobile.example.test:8443/api/resources/res_sf_other/content';
  audio.duration = 19;
  audio.emit('loadedmetadata');
  assert.equal(voice.querySelector('.casual-voice-duration').textContent, '4"', '其他语音路径的 metadata 不得覆盖当前时长');

  view.destroy();
});

await t('错误提示可点击重试：失败后点提示本身即可重新起播', async () => {
  const h = createHarness({ debug: false });
  const audio = createMockAudio();
  audio.play = () => Promise.reject(new Error('network'));
  const view = createCasualView({ document: h.doc, createAudio: () => audio });
  view.setState({ entries: [voiceEntry()] });
  const root = h.doc.body.querySelector('.casual-view');
  const voice = root.querySelector('.casual-voice');
  const errorEl = voice.querySelector('.casual-voice-error');

  voice.querySelector('.casual-voice-play').click();
  await tick(0);
  assert.equal(errorEl.hidden, false, '失败后错误提示应显示');
  assert.ok(errorEl.textContent.includes('重试'), '文案要告诉用户点这里重试');

  audio.play = () => { audio.playCalls += 1; return Promise.resolve(); };
  errorEl.click();
  assert.equal(voice.classList.contains('is-loading'), true, '点错误提示应重新进入 loading');
  audio.emit('playing');
  assert.equal(voice.classList.contains('is-playing'), true);
  assert.equal(errorEl.hidden, true, '重试成功后错误提示必须收起');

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

/* =========================================================================
 * 1.6.25 附件只读交互：文件夹不可点、普通文件进预览、图片进灯箱
 * ========================================================================= */
await t('文件夹只展示不可点，副行写明是桌面端本地目录', () => {
  const h = createHarness({ debug: false });
  const seen = [];
  const view = createCasualView({ document: h.doc, onOpenFile: (item) => seen.push(item) });
  view.setState({
    entries: [
      { id: '1', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'file', name: 'photos', mime: 'inode/directory', isDirectory: true } },
      { id: '2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'file', name: 'gone', mime: 'inode/directory', isDirectory: true, status: 'missing' } },
    ],
  });
  const root = h.doc.body.querySelector('.casual-view');
  const boxes = root.querySelectorAll('.casual-file');
  assert.equal(boxes.length, 2, '两个文件夹气泡');
  for (const box of boxes) {
    assert.equal(box.tagName, 'DIV', '文件夹不能用 button，点了会什么都没有');
    assert.ok(box.className.includes('is-directory'));
    assert.notEqual(box.disabled, true, '文件夹不需要禁用态，它根本不响应点击');
  }
  const metas = root.querySelectorAll('.casual-file-meta').map((n) => n.textContent);
  assert.equal(metas[0], '文件夹 · 桌面端本地目录');
  assert.equal(metas[1], '原目录已移走');
  assert.equal(seen.length, 0, '文件夹不该触发预览');
});

await t('普通文件可点，点了把 name/size/url 交给预览层', () => {
  const h = createHarness({ debug: false });
  const seen = [];
  const view = createCasualView({ document: h.doc, onOpenFile: (item) => seen.push(item) });
  view.setState({
    entries: [
      { id: '1', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'file', name: 'report.md', mime: 'text/markdown', size: 2048, url: '/api/casual/agent-1/previews/e1/0' } },
    ],
  });
  const root = h.doc.body.querySelector('.casual-view');
  const box = root.querySelector('.casual-file');
  assert.equal(box.tagName, 'BUTTON');
  assert.ok(box.className.includes('is-clickable'));
  box.click();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, 'report.md');
  assert.equal(seen[0].url, '/api/casual/agent-1/previews/e1/0');
  assert.equal(seen[0].size, 2048);
});

await t('没有 url / 已失效的文件按钮不亮，点了也没反应', () => {
  const h = createHarness({ debug: false });
  const seen = [];
  const view = createCasualView({ document: h.doc, onOpenFile: (item) => seen.push(item) });
  view.setState({
    entries: [
      { id: '1', actor: 'agent', occurredAt: 1700000000000, item: { kind: 'file', name: 'a.txt', mime: 'text/plain' } },
      { id: '2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'file', name: 'b.txt', mime: 'text/plain', url: '/api/x', status: 'missing' } },
      { id: '3', actor: 'agent', occurredAt: 1700000002000, item: { kind: 'file', name: 'c.txt', mime: 'text/plain', url: '/api/y', status: 'elsewhere' } },
    ],
  });
  const root = h.doc.body.querySelector('.casual-view');
  const boxes = root.querySelectorAll('.casual-file');
  for (const box of boxes) {
    assert.equal(box.disabled, true, '不可预览要真 disabled');
    assert.ok(box.className.includes('is-disabled'));
    assert.equal(box.className.includes('is-clickable'), false);
  }
  const metas = root.querySelectorAll('.casual-file-meta').map((n) => n.textContent);
  assert.equal(metas[1], '文件已过期或移走');
  assert.equal(metas[2], '位于其他设备');
  assert.equal(seen.length, 0);
});

await t('点一张图：把整个列表里能显示的图汇总成组，序号对得上', () => {
  const h = createHarness({ debug: false });
  const opened = [];
  const view = createCasualView({
    document: h.doc,
    onOpenImage: (items, index) => opened.push({ items, index }),
  });
  view.setState({
    entries: [
      { id: '1', actor: 'user', occurredAt: 1700000000000, item: { kind: 'image', url: 'https://img/a.jpg' } },
      { id: '2', actor: 'agent', occurredAt: 1700000001000, item: { kind: 'text', text: '中间这句不是图' } },
      { id: '3', actor: 'agent', occurredAt: 1700000002000, item: { kind: 'image', previewUrl: 'https://img/b-thumb.jpg' } },
      { id: '4', actor: 'user', occurredAt: 1700000003000, item: { kind: 'image', url: '' } },
    ],
  });
  const root = h.doc.body.querySelector('.casual-view');
  const wraps = root.querySelectorAll('.casual-image-wrap');
  assert.equal(wraps.length, 3);
  assert.equal(wraps[0].className.includes('is-clickable'), true);
  assert.equal(wraps[1].className.includes('is-clickable'), true, '只有 previewUrl 也要能点开');
  assert.equal(wraps[2].className.includes('is-clickable'), false, '没图源就别做成可点');

  wraps[1].click();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].items.length, 2, '只收集有图源的两张');
  assert.equal(opened[0].items[0].src, 'https://img/a.jpg');
  assert.equal(opened[0].items[1].src, 'https://img/b-thumb.jpg');
  assert.equal(opened[0].index, 1, '序号要指向被点的那张');
});

/* =========================================================================
 * 1.6.25 待发附件：入口、托盘、上传中禁发、仅附件可发
 * ========================================================================= */
await t('选图与选文件是两个独立 input：图带 accept=image/*，都支持多选', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  view.open();
  const root = h.doc.body.querySelector('.casual-view');
  const inputs = root.querySelectorAll('.casual-attach-input');
  assert.equal(inputs.length, 2, '媒体与文件必须分开，壳的 picker 只看 accept');
  const imageInput = inputs.find((n) => n.accept === 'image/*');
  const fileInput = inputs.find((n) => n.accept !== 'image/*');
  assert.ok(imageInput, '图片 input 要带 accept=image/*');
  assert.equal(imageInput.multiple, true);
  assert.ok(fileInput, '文件 input 不带 accept，才能调起文档选择器');
  assert.equal(fileInput.multiple, true);
  assert.equal(imageInput.hidden, true, 'input 本身不显示');
});

await t('托盘：有附件才展开，图显示缩略图、文件显示大小，删除回调带 id', () => {
  const h = createHarness({ debug: false });
  const removed = [];
  const view = createCasualView({ document: h.doc, onRemoveAttachment: (id) => removed.push(id) });
  view.open();
  const root = h.doc.body.querySelector('.casual-view');
  const tray = root.querySelector('.casual-attach-tray');
  assert.equal(tray.hidden, true, '空托盘不占高度');

  view.setAttachments([
    { id: 'a1', name: '猫.png', size: 2048, kind: 'image', previewUrl: 'blob:cat', status: 'done' },
    { id: 'a2', name: '报告.pdf', size: 10240, kind: 'file', status: 'uploading', progress: 0.42 },
  ]);

  assert.equal(tray.hidden, false);
  const items = tray.querySelectorAll('.casual-attach-item');
  assert.equal(items.length, 2);
  const thumb = items[0].querySelector('.casual-attach-thumb');
  assert.equal(thumb.src, 'blob:cat');
  const metas = items.map((n) => n.querySelector('.casual-attach-meta').textContent);
  assert.equal(metas[0], '2.0 KB');
  assert.equal(metas[1], '上传中 42%');

  items[1].querySelector('.casual-attach-remove').click();
  assert.deepEqual(removed, ['a2']);

  view.setAttachments([]);
  assert.equal(tray.hidden, true, '清空后要收回去');
});

await t('有附件在上传时，发送键是禁用的，点了也不会发', () => {
  const h = createHarness({ debug: false });
  const sent = [];
  const notices = [];
  const view = createCasualView({
    document: h.doc,
    onSend: (text, atts) => sent.push({ text, atts }),
    onNotice: (text) => notices.push(text),
  });
  view.open();
  const root = h.doc.body.querySelector('.casual-view');
  const sendBtn = root.querySelector('.casual-send-btn');

  view.setAttachments([{ id: 'a1', name: '大文件.zip', size: 1024, kind: 'file', status: 'uploading', progress: 0.1 }]);
  assert.equal(sendBtn.disabled, true);

  sendBtn.click();
  assert.equal(sent.length, 0, '上传中绝不能发出去一条少附件的消息');
  assert.match(notices[0] || '', /还在上传/);

  view.setAttachments([{ id: 'a1', name: '大文件.zip', size: 1024, kind: 'file', status: 'done' }]);
  assert.equal(sendBtn.disabled, false, '传完了就能发');
});

await t('只发附件不写字：点发送也能发，且发完托盘清空', () => {
  const h = createHarness({ debug: false });
  const sent = [];
  const view = createCasualView({ document: h.doc, onSend: (text, atts) => sent.push({ text, atts }) });
  view.open();
  const root = h.doc.body.querySelector('.casual-view');
  const tray = root.querySelector('.casual-attach-tray');

  view.setAttachments([{ id: 'a1', name: '图.png', size: 10, kind: 'image', previewUrl: 'blob:x', status: 'done' }]);
  root.querySelector('.casual-send-btn').click();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '');
  assert.equal(sent[0].atts.length, 1);
  assert.equal(sent[0].atts[0].id, 'a1');
  assert.equal(tray.hidden, true, '发完托盘要清');
  assert.equal(view.getAttachments().length, 0);
});

await t('clearDraft 连托盘一起清：换助手不能把旧附件带过去', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  view.open();
  const root = h.doc.body.querySelector('.casual-view');
  view.setAttachments([{ id: 'a1', name: '旧.png', size: 10, kind: 'image', previewUrl: 'blob:old', status: 'done' }]);
  assert.equal(root.querySelector('.casual-attach-tray').hidden, false);

  view.clearDraft();
  assert.equal(view.getAttachments().length, 0);
  assert.equal(root.querySelector('.casual-attach-tray').hidden, true);
});

await t('附件菜单点击外部、close 与 reset 都会自动收起', () => {
  const h = createHarness({ debug: false });
  const view = createCasualView({ document: h.doc });
  view.open();
  const root = h.doc.body.querySelector('.casual-view');
  const attachBtn = root.querySelector('.casual-composer-attach');
  const menu = root.querySelector('.casual-attach-menu');
  const messages = root.querySelector('.casual-messages');

  attachBtn.click();
  assert.equal(menu.hidden, false);
  assert.equal(view.isAttachMenuOpen(), true);

  // 点击面板内非菜单区域收起
  root.dispatchEvent({ type: 'click', target: messages });
  assert.equal(menu.hidden, true);
  assert.equal(view.isAttachMenuOpen(), false);

  // close 也必须收起
  attachBtn.click();
  assert.equal(view.isAttachMenuOpen(), true);
  view.close();
  assert.equal(view.isAttachMenuOpen(), false);
  view.destroy();
});

await t('托盘含失败附件时发纯文字：文字正常发出，失败附件保留在托盘不失步', () => {
  const h = createHarness({ debug: false });
  const sent = [];
  const view = createCasualView({ document: h.doc, onSend: (text, atts) => sent.push({ text, atts }) });
  view.open();
  const root = h.doc.body.querySelector('.casual-view');
  const input = root.querySelector('.casual-input');
  const tray = root.querySelector('.casual-attach-tray');

  view.setAttachments([{ id: 'f1', name: '坏.bin', size: 10, kind: 'file', status: 'failed', error: '网络断开' }]);
  input.value = '先发一句文字';
  root.querySelector('.casual-send-btn').click();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '先发一句文字');
  assert.equal(sent[0].atts.length, 0);
  assert.equal(tray.hidden, false, '失败附件仍留在托盘让用户看见或手动移除');
  assert.equal(view.getAttachments().length, 1);
  assert.equal(view.getAttachments()[0].id, 'f1');
  view.destroy();
});

/* =========================================================================
 * 总结判定
 * ========================================================================= */
if (bad > 0) {
  console.error(`\nFAILED (`+bad+` tests failed)`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}