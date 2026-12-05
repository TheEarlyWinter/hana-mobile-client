/* tests/ux_features_ui.test.mjs
 *
 * 测试机 真机 UX 专项验收单测（features-ui）：
 * 1. 日报：待办 Tab 未读角标按待办真实未读数计算；加载更多位于滚动流底部而非悬浮裁切卡片
 * 2. 全局搜索：清洗内部系统标签与 Windows 本机路径占位显示，且保留原始 locateSnippet；顶部安全区与键盘底边 CSS 契约
 * 3. 后台活动：运行记录支持全部 / 异常 / 运行中筛选，可一键聚焦异常项
 * 4. 归档会话：暖纸顶栏（左返回 + 右刷新）、骨架屏、客户端短缓存与强刷、摘要消歧与关键词筛选、安全区 CSS
 * 5. 闲聊交互：表情入口移至底部输入栏左侧、按时间/未读分组显示助手头像、顶栏柔和毛玻璃底衬
 * 6. 设置与媒体生成任务：折叠项（⌄ + 180deg）与跳转项（›）区分、任务列表限高独立滚动、宿主字段映射与安全缩略图兜底
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './support/app_harness.mjs';
import { createFeedView, resolveFeedBadge } from '../web/feed/view.js';
import { createMessageSearch, sanitizeSearchSnippet } from '../web/message-search.js';
import { createActivityFeature } from '../web/features/activity.js';
import { createArchiveFeature, formatArchiveSummary } from '../web/features/archive.js';
import { createCasualView } from '../web/casual-view.js';
import { createSettingsView } from '../web/settings-view.js';
import {
  createGovernancePanel,
  formatMediaType,
  resolveMediaPreviewUrl,
} from '../web/governance-panel.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readWeb = (rel) => fs.readFileSync(path.join(ROOT, 'web', rel), 'utf8');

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

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

await t('1. 日报：待办 Tab 不把全量未读数 29 误标为未读待办 29，且加载更多放入 .feed-body 滚动流内', () => {
  const taskUnread = {
    itemId: 't1',
    revision: 1,
    lane: 'task',
    laneKind: 'task',
    title: '待办一',
    source: { sourceId: 's1', displayName: '助手' },
    task: { state: 'pending', actions: [] },
    unread: true,
    favorite: false,
  };
  const taskRead = {
    ...taskUnread,
    itemId: 't2',
    title: '待办二',
    unread: false,
  };
  const contentUnread = {
    itemId: 'c1',
    revision: 1,
    lane: 'content',
    laneKind: 'content',
    title: '摘要一',
    source: { sourceId: 's1', displayName: '助手' },
    unread: true,
    favorite: false,
  };

  assert.deepEqual(
    resolveFeedBadge({ lane: 'task', unreadTaskCount: 29, items: [taskUnread, taskRead] }),
    { count: 1, kind: 'task', text: '未读待办 1', hidden: false },
  );
  assert.deepEqual(
    resolveFeedBadge({ lane: 'task', unreadTaskCount: 29, items: [taskRead] }),
    { count: 0, kind: 'task', text: '未读待办 0', hidden: true },
  );
  assert.deepEqual(
    resolveFeedBadge({ lane: 'content', unreadTaskCount: 29, items: [contentUnread] }),
    { count: 1, kind: 'unread', text: '未读 1', hidden: false },
  );
  assert.deepEqual(
    resolveFeedBadge({ lane: 'all', unreadTaskCount: 29, items: [taskUnread, contentUnread] }),
    { count: 29, kind: 'task', text: '未读待办 29', hidden: false },
  );

  const h = createHarness({ debug: false });
  const view = createFeedView({ document: h.doc, window: h.window, onAction: () => {} });
  view.open();
  view.render({
    loading: false,
    loadingMore: false,
    error: null,
    lane: 'task',
    unreadTaskCount: 29,
    cursor: 'next-1',
    items: [taskUnread, taskRead],
  });

  const panel = h.doc.body.querySelector('.feed-view');
  const badge = panel.querySelector('.feed-badge');
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '未读待办 1');

  const body = panel.querySelector('.feed-body');
  const list = body.querySelector('.feed-list');
  const foot = body.querySelector('.feed-foot');
  assert.ok(foot, '加载更多容器必须位于 .feed-body 滚动流内部');
  assert.equal(body.children.indexOf(foot) > body.children.indexOf(list), true, '加载更多应排在列表末尾');

  const feedCss = readWeb('feed/feed.css');
  assert.match(feedCss, /\.feed-view\s+\.feed-body\s*\{[\s\S]*padding-bottom:[\s\S]*--safe-bottom/);
  assert.match(feedCss, /\.feed-foot\s*\{[\s\S]*--safe-bottom/);

  view.destroy();
});

await t('2. 全局搜索：清洗系统标记与本机绝对路径，保留 onSelect 原始 locateSnippet，且顶部铺满安全区', async () => {
  const raw = '[attached_image: C:\\Users\\TestUser\\AppData\\Local\\Temp\\shot.png] '
    + '[SessionFile] {"fileId":"sf_1","name":"report.pdf","mime":"application/pdf"} '
    + '[SessionFile] {"fileId":"sf_2","mime":"image/png"} '
    + '[hana_reference]内部引用上下文 C:\\work\\secret.md[/hana_reference]'
    + '<mood>focused</mood><pulse>step</pulse> 这里讨论了真机检索逻辑 C:\\Users\\TestUser\\notes.txt';

  const cleaned = sanitizeSearchSnippet(raw);
  assert.ok(cleaned.includes('[图片]'), 'attached_image 与 image SessionFile 应转为 [图片]');
  assert.ok(cleaned.includes('[文件]'), '非图 SessionFile 与兜底路径应转为 [文件]');
  assert.ok(cleaned.includes('这里讨论了真机检索逻辑'), '正文应保留');
  assert.equal(/attached_image|SessionFile|hana_reference|<mood>|<pulse>|TestUser|C:\\/i.test(cleaned), false, `不应泄露内部标记或路径: ${cleaned}`);

  // 截断边界测试：宿主截出的半截标签也不能漏出（含真机实测带 ... 前后缀的原串）
  const truncated = '前半截正文 [hana_reference]截断未闭合参数 C:\\Users\\a\\b';
  assert.equal(sanitizeSearchSnippet(truncated), '前半截正文');
  const midClosing = '内部提示 [/hana_reference] 实际正文内容';
  assert.equal(sanitizeSearchSnippet(midClosing), '实际正文内容');

  // 测试机 verify_13_search_hana.png 两条真机原串
  const realHeadTailCut = '...image: C:\\Users\\TestUser\\AppData\\Local\\Temp\\shot.png] [hana_refere...';
  assert.equal(sanitizeSearchSnippet(realHeadTailCut), '[图片]');
  const realImgAndShortOpen = '... [attached_image: C:\\Users\\TestUser\\pic.png] [h...';
  assert.equal(sanitizeSearchSnippet(realImgAndShortOpen), '... [图片]');
  assert.equal(sanitizeSearchSnippet('... [图片] [h…'), '... [图片]');
  assert.equal(sanitizeSearchSnippet('正文内容 <mo...'), '正文内容');
  // 合法方括号/尖括号正文不能误伤
  assert.equal(sanitizeSearchSnippet('参考 [http://example.com] 与 [hello...'), '参考 [http://example.com] 与 [hello...');

  const h = createHarness({ debug: false });
  const container = h.doc.createElement('div');
  h.doc.body.appendChild(container);
  const hit = {
    sessionTitle: '[attached_image: C:\\x.png] 搜索标题',
    snippet: raw,
    path: 'C:/sessions/s1.jsonl',
    sessionId: 's1',
  };
  let picked = null;
  const searcher = createMessageSearch({
    document: h.doc,
    container,
    debounceMs: 0,
    onSearch: async () => [hit],
    onSelect: (item) => { picked = item; },
  });
  searcher.open();
  const input = container.querySelector('.message-search-input');
  input.value = '检索逻辑';
  input.dispatchEvent('input');
  await tick();

  const titleText = container.querySelector('.message-search-item-title').textContent;
  assert.equal(titleText, '[图片] 搜索标题');
  const snippetHtml = container.querySelector('.message-search-item-snippet').innerHTML;
  assert.ok(snippetHtml.includes('<mark class="search-highlight">检索逻辑</mark>'));
  assert.equal(/TestUser|hana_reference|<mood>|SessionFile/i.test(snippetHtml), false);

  container.querySelector('.message-search-item').dispatchEvent('click');
  assert.equal(picked.snippet, raw, '传回 onSelect 的原始 snippet 不能被篡改');
  searcher.destroy();

  const activityCss = readWeb('activity.css');
  assert.match(activityCss, /\.message-search-overlay\s*\{[\s\S]*padding-top:\s*0\s*;[\s\S]*padding-bottom:\s*var\(--kb,\s*0px\)/);
  // 安全区已收口到 var(--safe-top)：它在 style.css 根定义里已经 max(env(...), --native-safe-top)，
  // 海思 / HarmonyOS 上 env() 恒为 0 时也能吃到原生桥下发的值。
  assert.match(activityCss, /\.message-search-header\s*\{[\s\S]*var\(--safe-top/);
});

await t('3. 后台活动：支持「全部 / 异常 / 运行中」筛选，可一键定位异常项并随 reset 复位', async () => {
  const h = createHarness({ debug: false });
  const anchor = h.doc.createElement('div');
  anchor.id = 'sessionList';
  h.doc.body.appendChild(anchor);
  h.elements.set('sessionList', anchor);

  const mockActivities = [
    { id: 'a1', type: 'cron', label: '巡检正常1', agentId: 'hana', agentName: 'Hana', startedAt: 1700000000000, finishedAt: 1700000005000, status: 'done', summary: '正常完成', sessionFile: null, error: null },
    { id: 'a2', type: 'heartbeat', label: '巡检异常1', agentId: 'hana', agentName: 'Hana', startedAt: 1700000100000, finishedAt: 1700000102000, status: 'error', summary: '', sessionFile: null, error: '连接超时' },
    { id: 'a3', type: 'cron', label: '运行中任务', agentId: 'hana', agentName: 'Hana', startedAt: 1700000200000, finishedAt: null, status: 'running', summary: '执行中', sessionFile: null, error: null },
  ];

  const feature = createActivityFeature({
    getElement: (id) => h.elements.get(id) || null,
    document: h.doc,
    api: async (pathname) => {
      if (pathname === '/api/desk/activities') return { activities: mockActivities };
      if (pathname === '/api/desk/cron') return { jobs: [] };
      return {};
    },
  });

  feature.mount();
  await feature.open();
  const panel = h.doc.body.querySelector('.activity-panel');
  assert.equal(panel.querySelectorAll('.activity-panel-row').length, 3);

  const findFilter = (id) => panel.querySelectorAll('.activity-panel-filter')
    .find((node) => node.getAttribute('data-filter') === id);
  const errFilter = findFilter('error');
  assert.ok(errFilter, '应渲染「异常」筛选胶囊');
  assert.equal(errFilter.textContent, '异常 1');
  errFilter.click();

  const errRows = panel.querySelectorAll('.activity-panel-row');
  assert.equal(errRows.length, 1);
  assert.ok(errRows[0].textContent.includes('巡检异常1'));

  const runFilter = findFilter('running');
  assert.ok(runFilter);
  runFilter.click();
  assert.equal(panel.querySelectorAll('.activity-panel-row').length, 1);
  assert.ok(panel.querySelector('.activity-panel-row').textContent.includes('运行中任务'));

  findFilter('all').click();
  assert.equal(panel.querySelectorAll('.activity-panel-row').length, 3);

  feature.reset();
  assert.equal(panel.querySelector('.activity-panel-filter'), null, 'reset 后应清掉筛选态并关闭');
  feature.destroy();
});

await t('4. 归档会话：暖纸顶栏左返回+右刷新、骨架屏、客户端短缓存与强制刷新、筛选消歧', async () => {
  const h = createHarness({ debug: false });
  const anchor = h.doc.createElement('div');
  anchor.id = 'sessionList';
  h.doc.body.appendChild(anchor);
  h.elements.set('sessionList', anchor);

  let fetchCount = 0;
  let serverRows = [
    { path: 'C:/sessions/archived/s1.jsonl', sessionId: 'sess_alpha_112233', title: '', archivedAt: '2026-11-18T10:00:00.000Z', agentName: 'Hana', sizeBytes: 4096 },
    { path: 'C:/sessions/archived/s2.jsonl', sessionId: 'sess_beta_445566', title: '', archivedAt: '2026-11-18T09:00:00.000Z', agentName: 'Luna', sizeBytes: 2048 },
    { path: 'C:/sessions/archived/s3.jsonl', sessionId: 'sess_gamma_778899', title: '周报汇总', archivedAt: '2026-11-17T08:00:00.000Z', agentName: 'Hana', sizeBytes: 1572864 },
  ];

  const sum1 = formatArchiveSummary(serverRows[0]);
  const sum2 = formatArchiveSummary(serverRows[1]);
  assert.notEqual(sum1.meta, sum2.meta, '多个未命名会话应带助手/体积/短标识方便区分');
  assert.ok(sum1.meta.includes('#112233') && sum1.meta.includes('4 KB'));
  assert.equal(sum1.meta.includes('C:/'), false, '摘要不得暴露本机绝对路径');

  let gateResolve = null;
  const feature = createArchiveFeature({
    getElement: (id) => h.elements.get(id) || null,
    document: h.doc,
    flash: () => {},
    onRestored: () => {},
    api: async (pathname) => {
      if (pathname === '/api/sessions/archived') {
        fetchCount += 1;
        if (gateResolve) {
          return new Promise((resolve) => { gateResolve = () => resolve({ sessions: serverRows }); });
        }
        return { sessions: serverRows };
      }
      return { ok: true };
    },
  });

  feature.mount();
  // 首开：验证骨架屏可见且 status 不写干巴巴的「正在读取…」
  let pendingResolve;
  gateResolve = true;
  const apiPending = (async () => {
    const p = feature.open();
    const panel = h.doc.body.querySelector('.archive-panel');
    const sk = panel.querySelector('.archive-panel-skeleton');
    const st = panel.querySelector('.archive-panel-status');
    assert.equal(sk.hidden, false, '首次加载无缓存时应展示骨架屏');
    assert.equal(st.hidden, true, '加载中不应在状态栏写正在读取');
    pendingResolve = gateResolve;
    gateResolve = null;
    pendingResolve();
    await p;
  })();
  await apiPending;

  const panel = h.doc.body.querySelector('.archive-panel');
  assert.ok(panel.querySelector('.archive-panel-back'), '应渲染左上角圆形返回钮');
  assert.ok(panel.querySelector('.archive-panel-refresh'), '应渲染右上角刷新钮');
  assert.equal(panel.querySelector('.archive-panel-close'), null, '应移除旧版右上角纯文字关闭钮');
  assert.equal(panel.querySelector('.archive-panel-skeleton').hidden, true);
  assert.equal(panel.querySelectorAll('.archive-panel-row').length, 3);

  // 搜索筛选
  const filterInput = panel.querySelector('.archive-panel-filter-input');
  filterInput.value = 'Luna';
  filterInput.dispatchEvent('input');
  assert.equal(panel.querySelectorAll('.archive-panel-row').length, 1);
  assert.ok(panel.querySelector('.archive-panel-row').textContent.includes('#445566'));

  panel.querySelector('.archive-panel-filter-clear').click();
  assert.equal(panel.querySelectorAll('.archive-panel-row').length, 3);

  // 短缓存生效：关掉马上重开不重复请求接口
  feature.close();
  await feature.open();
  assert.equal(fetchCount, 1, 'TTL 内重开应直接命中客户端短缓存');

  // 点右上角刷新强制刷新
  serverRows = serverRows.slice(0, 2);
  panel.querySelector('.archive-panel-refresh').click();
  await tick(10);
  assert.equal(fetchCount, 2, '手动点击刷新必须绕过缓存重新拉取');
  assert.equal(panel.querySelectorAll('.archive-panel-row').length, 2);

  // 样式检查：暖米白底、安全区、深色覆写
  const activityCss = readWeb('activity.css');
  const darkCss = readWeb('themes/dark.css');
  assert.match(activityCss, /\.archive-panel\s*\{[\s\S]*background:\s*var\(--bg,\s*#F8F4ED\)/);
  assert.match(activityCss, /\.archive-panel-body\s*\{[\s\S]*var\(--safe-bottom/);
  assert.match(darkCss, /:root\[data-theme='dark'\]\s+\.archive-panel-row/);
});

await t('5. 闲聊：表情按钮移到底部输入栏左侧、按时间/未读分组显示助手头像、顶栏毛玻璃底衬', () => {
  const h = createHarness({ debug: false });
  let openedStickers = false;
  const view = createCasualView({
    document: h.doc,
    onOpenStickers: () => { openedStickers = true; },
  });

  const base = 1700000000000;
  view.setState({
    agentName: 'Hana',
    avatarUrl: '/avatar.webp',
    unread: 1,
    entries: [
      { id: '1', actor: 'agent', occurredAt: base, item: { kind: 'text', text: '早安 1' } },
      { id: '2', actor: 'agent', occurredAt: base + 60_000, item: { kind: 'text', text: '早安 2' } },
      // 跨过 5 分钟时间分隔线
      { id: '3', actor: 'agent', occurredAt: base + 10 * 60_000, item: { kind: 'text', text: '午安 1' } },
      // 与前一条未超过 5 分钟，但后面紧跟未读分隔线（unread: 1）
      { id: '4', actor: 'agent', occurredAt: base + 11 * 60_000, item: { kind: 'text', text: '未读 1' } },
    ],
  });

  const root = h.doc.body.querySelector('.casual-view');
  const header = root.querySelector('.casual-header');
  const composer = root.querySelector('.casual-composer');
  const input = composer.querySelector('.casual-input');
  const sticker = composer.querySelector('.casual-composer-sticker');

  assert.equal(header.querySelector('.casual-header-sticker'), null, '表情按钮不得留在右上角 header 里');
  assert.ok(sticker, '表情按钮必须放入底部输入栏');
  assert.equal(composer.children.indexOf(sticker) < composer.children.indexOf(input), true, '表情按钮应在输入框左侧');
  sticker.click();
  assert.equal(openedStickers, true);

  const rows = root.querySelectorAll('.casual-row');
  assert.equal(rows.length, 4);
  // 第 1 组：行 0 无头像、行 1 有头像（绝不因行 2 在下一个时间段就被吞掉）
  assert.ok(rows[0].querySelector('.casual-avatar--empty'));
  assert.ok(rows[1].querySelector('.casual-avatar-img'), '第 1 个时间组末条必须显示助手头像');
  // 第 2 组被未读分隔线拆开：行 2 与行 3 都应有头像
  assert.ok(rows[2].querySelector('.casual-avatar-img'), '未读分隔线前的助手组末条必须显示助手头像');
  assert.ok(rows[3].querySelector('.casual-avatar-img'), '未读组末条必须显示助手头像');

  const casualCss = readWeb('casual.css');
  assert.match(casualCss, /\.casual-header\s*\{[\s\S]*backdrop-filter:\s*blur\(14px\)/);

  view.destroy();
});

await t('6. 设置与治理：区分折叠向下箭(⌄)与跳转右箭(>)、媒体类型映射、限高滚动与安全缩略图兜底', async () => {
  const h = createHarness({ debug: false });
  const container = h.doc.createElement('div');
  h.doc.body.appendChild(container);

  const settingsContainer = h.doc.createElement('div');
  h.doc.body.appendChild(settingsContainer);

  const settingsView = createSettingsView({ container: settingsContainer, document: h.doc });
  settingsView.render({
    status: 'ready',
    models: [{ id: 'm1', name: 'Model 1', provider: 'p1', supportsThinking: false }],
    currentModelId: 'm1',
    currentProvider: 'p1',
    providersStatus: 'ready',
    providers: [{ id: 'p1', name: 'Provider 1', hasApiKey: true }],
    providerDisplayNames: { p1: 'Provider 1' },
  });
  const settingsRoot = settingsContainer.querySelector('.settings-panel') || settingsContainer;
  const modelChevron = settingsRoot.querySelector('.settings-model-summary-chevron');
  const provChevron = settingsRoot.querySelector('.settings-providers-summary-chevron');
  const linkArrows = settingsRoot.querySelectorAll('.settings-link-arrow');
  assert.ok(modelChevron.innerHTML.includes('M6 9l6 6 6-6'), '当前模型折叠区应使用向下箭头');
  assert.ok(provChevron.innerHTML.includes('M6 9l6 6 6-6'), '供应商连接状态折叠区应使用向下箭头');
  assert.equal(linkArrows.length >= 2, true);
  for (const arrow of linkArrows) {
    assert.ok(arrow.innerHTML.includes('M9 18l6-6-6-6'), '跳转/弹窗入口应保留向右箭头');
  }

  // 治理面板 & 媒体生成任务
  assert.equal(formatMediaType('text2image'), '图片');
  assert.equal(formatMediaType('image2image'), '图片');
  assert.equal(formatMediaType('text2video'), '视频');
  assert.equal(formatMediaType('image2video'), '视频');
  assert.equal(formatMediaType('speech'), '音频');
  assert.equal(formatMediaType('text2audio'), '音频');

  assert.equal(
    resolveMediaPreviewUrl({ status: 'done', files: ['gen_ok.webp'] }),
    '/api/media/generated/gen_ok.webp',
  );
  assert.equal(resolveMediaPreviewUrl({ status: 'done', files: ['../secret.png'] }), null);
  assert.equal(resolveMediaPreviewUrl({ status: 'done', files: ['clip.mp4'] }), null);
  assert.equal(resolveMediaPreviewUrl({ status: 'failed', files: ['broken.png'] }), null);

  const govPanel = createGovernancePanel({
    document: h.doc,
    api: async (pathname) => {
      if (pathname.startsWith('/api/media/tasks')) {
        return {
          tasks: [
            {
              taskId: 'mt-img',
              type: 'text2image',
              status: 'done',
              prompt: '画一只小猫',
              modelId: 'flux-1',
              providerId: 'fal',
              favorited: true,
              deliveryMode: 'session',
              files: ['cat_01.png'],
            },
            {
              taskId: 'mt-vid-fail',
              type: 'image2video',
              status: 'failed',
              prompt: '让猫动起来',
              modelId: 'kling-v2',
              providerId: 'kling',
              retryCount: 2,
              failReason: '上游排队超时',
              files: ['should_not_preview.png'],
            },
          ],
        };
      }
      return {};
    },
  });

  govPanel.renderInto(container);
  const govCheck = container.querySelectorAll('.governance-summary-chevron');
  assert.equal(govCheck.length, 2);
  for (const ch of govCheck) {
    assert.ok(ch.innerHTML.includes('M6 9l6 6 6-6'), '安全策略与生成任务记录折叠区应使用向下箭头');
  }

  container.querySelector('.governance-media-summary').click();
  await tick(20);

  const cards = container.querySelectorAll('.governance-media-card');
  assert.equal(cards.length, 2);
  const imgThumb = cards[0].querySelector('.governance-media-thumb');
  assert.ok(imgThumb, '已完成且带安全栅格图文件的任务应展示缩略图');
  assert.equal(imgThumb.src, '/api/media/generated/cat_01.png');
  assert.ok(cards[0].textContent.includes('图片'));
  assert.ok(cards[0].textContent.includes('已收藏'));
  assert.ok(cards[0].textContent.includes('会话内交付'));

  // 模拟图片加载失败（如文件已清理）：不能留破图占位，直接移除缩略图包装
  imgThumb.dispatchEvent('error');
  assert.equal(cards[0].querySelector('.governance-media-thumb'), null, '加载失败后应移除破图容器');

  assert.equal(cards[1].querySelector('.governance-media-thumb'), null, '失败任务不强造缩略图');
  assert.ok(cards[1].textContent.includes('视频'));
  assert.ok(cards[1].textContent.includes('上游排队超时'));
  assert.ok(cards[1].textContent.includes('已重试 2 次'));

  const settingsCss = readWeb('settings.css');
  const govCss = readWeb('governance-panel.css');
  assert.match(settingsCss, /settings-model-summary-chevron[\s\S]*rotate\(180deg\)/);
  assert.match(settingsCss, /settings-providers-summary-chevron[\s\S]*rotate\(180deg\)/);
  assert.match(govCss, /governance-summary-chevron[\s\S]*rotate\(180deg\)/);
  assert.match(govCss, /\.governance-media-list\s*\{[\s\S]*max-height:[\s\S]*overflow-y:\s*auto/);

  govPanel.dispose();
  settingsView.destroy();
});

console.log(bad === 0 ? '\nALL PASS' : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
