/* tests/model_picker.test.mjs
 *
 * 首页与对话页「语言模型」底部弹层（#modelPicker）与「思考级别」悬浮胶囊（#thinkingPopover）
 * 的单元 + 真 app.js 集成测试：
 *  - 首页 #homeModelChip 与对话页 #modelChip 只开「语言模型」弹层，无思考档位混入；
 *  - 首页 #btnHomeThinking 与对话页 #btnThinking 只开「思考级别」悬浮胶囊（支持再点收起、点空白关闭）；
 *  - 思考胶囊点选新档位发起 POST /api/session-thinking-level，成功后自动收起并聚焦输入框；点当前档直接收起不发请求；
 *  - 模型弹层点选模型发起 POST /api/models/switch（会话）或 /api/models/set（首页），成功后刷新胶囊并自动收起、聚焦输入框；
 *  - 流式生成中模型行禁用并提示，#btnThinking 仍可调档并自动收起；返回键关闭各浮层安全退焦回对应触发按钮；logout 全收起。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHarness } from './support/app_harness.mjs';
import { createModelPicker } from '../web/model-picker.js';

const h = createHarness();
h.getEl('homeScroll').appendChild(h.getEl('sessionList'));

let currentModelId = 'deepseek-v4.1-flash';
let currentProvider = 'deepseek';
let currentThinking = 'high';
let favoritesPayload = [];
const switchRequests = [];
const thinkingRequests = [];

const MODELS_PAYLOAD = {
  models: [
    { id: 'deepseek-v4.1-flash', name: 'Deepseek V4.1 Flash', provider: 'deepseek' },
    { id: 'claude-4.5-sonnet', name: 'Claude 4.5 Sonnet', provider: 'anthropic' },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', provider: 'openai' },
  ],
  providerDisplayNames: {
    deepseek: 'DeepSeek',
    anthropic: 'Anthropic',
    openai: 'OpenAI',
  },
};

h.setFetch((url, init) => {
  const pathname = String(url).replace(/^https?:\/\/[^/]+/, '');
  const method = String(init?.method || 'GET').toUpperCase();

  if (pathname === '/api/web-auth/session') {
    return h.jsonRes({ authenticated: true, principal: { id: 'user-1' } });
  }
  if (pathname === '/api/web-auth/logout') {
    return h.jsonRes({ ok: true });
  }
  if (pathname === '/api/mobile/bootstrap') {
    return h.jsonRes({
      userName: 'tester',
      currentAgent: { id: 'agent-1', name: '小鲸鱼', chatModel: 'deepseek/deepseek-v4.1-flash' },
      agents: [
        { id: 'agent-1', name: '小鲸鱼', chatModel: 'deepseek/deepseek-v4.1-flash' },
      ],
      homeFolder: 'WorkSpace',
      auth: { token: 't-1' },
    });
  }
  if (pathname === '/api/sessions' || pathname.startsWith('/api/sessions?')) {
    return h.jsonRes({
      sessions: [
        { sessionId: 'sess-1', path: 'C:/s/1.jsonl', title: '对话一', namespace: 'chat', agentId: 'agent-1' },
      ],
    });
  }
  if (pathname.startsWith('/api/session-files')) {
    return h.jsonRes({ files: [] });
  }
  if (pathname.startsWith('/api/session-history')) {
    return h.jsonRes({ messages: [], hasMore: false });
  }
  if (pathname.startsWith('/api/models') && method === 'GET') {
    const query = pathname.split('?')[1] || '';
    const hasSession = query.includes('sessionPath=');
    return h.jsonRes({
      ...MODELS_PAYLOAD,
      ...(hasSession
        ? { activeModel: { id: currentModelId, provider: currentProvider } }
        : { current: currentModelId }),
    });
  }
  if (pathname === '/api/models/switch' && method === 'POST') {
    const body = JSON.parse(init?.body || '{}');
    switchRequests.push({ endpoint: pathname, ...body });
    currentModelId = body.modelId;
    currentProvider = body.provider;
    return h.jsonRes({
      ok: true,
      model: `${body.provider}/${body.modelId}`,
      modelId: body.modelId,
      thinkingLevel: currentThinking,
    });
  }
  if (pathname === '/api/models/set' && method === 'POST') {
    const body = JSON.parse(init?.body || '{}');
    switchRequests.push({ endpoint: pathname, ...body });
    currentModelId = body.modelId;
    currentProvider = body.provider;
    return h.jsonRes({
      ok: true,
      model: `${body.provider}/${body.modelId}`,
      modelId: body.modelId,
      thinkingLevel: currentThinking,
    });
  }
  if (pathname.startsWith('/api/session-thinking-level') && method === 'GET') {
    return h.jsonRes({
      thinkingLevel: currentThinking,
      thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
    });
  }
  if (pathname === '/api/session-thinking-level' && method === 'POST') {
    const body = JSON.parse(init?.body || '{}');
    thinkingRequests.push(body);
    currentThinking = body.level;
    return h.jsonRes({
      ok: true,
      thinkingLevel: currentThinking,
      thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
    });
  }
  if (pathname === '/api/preferences/model-favorites' && method === 'GET') {
    return h.jsonRes({ favorites: favoritesPayload });
  }
  return h.jsonRes({});
});

const hana = await h.loadApp();
await h.waitFor(() => hana?.S?.principal && hana?.modelPicker && hana?.thinkingPopover, 'app、modelPicker 与 thinkingPopover 就绪');
const S = hana.S;

const picker = () => h.allNodes.find((n) => n && n.id === 'modelPicker') || null;
const thinkingPop = () => h.allNodes.find((n) => n && n.id === 'thinkingPopover') || null;
const titleText = () => h.find(picker(), '.model-picker-title')?.textContent || '';
const modelRows = () => h.findAll(picker(), '.model-picker-item');
const pickerThinkingBtns = () => h.findAll(picker(), '.settings-level-btn');
const popoverThinkingBtns = () => h.findAll(thinkingPop(), '.thinking-popover-btn');

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.error(`FAIL  ${name}\n      ${err?.stack || err}`);
  }
}

await t('index.html 与样式契约：对话页 #modelChip 为 <button>、#btnThinking 紧跟 #btnSkills、胶囊浮层样式就位', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /<button[^>]*id="btnHomeThinking"/, '首页有 #btnHomeThinking');
  assert.match(html, /id="btnSkills"[\s\S]*?<button[^>]*id="btnThinking"[^>]*class="tool-btn"/, '对话页 #btnSkills 后紧跟 #btnThinking');
  assert.match(html, /<button[^>]*class="model-chip"[^>]*id="modelChip"/, '#modelChip 必须是可点击按钮');
  const css = readFileSync(new URL('../web/model-picker.css', import.meta.url), 'utf8');
  assert.match(css, /\.model-picker[\s\S]*?z-index:\s*250/, '模型悬浮菜单层级 250');
  assert.match(css, /\.model-picker-popover\s*\{[\s\S]*width:\s*min\(296px/, '模型悬浮菜单紧凑宽度');
  assert.match(css, /\.thinking-popover-pill\s*\{[\s\S]*border-radius:\s*999px/, '悬浮胶囊圆角 999px');
  const styleCss = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8');
  assert.match(styleCss, /#btnHomeThinking\.has-thinking[\s\S]*#btnThinking\.has-thinking/, '思考按钮启用态高亮规则就位');
  const homeCss = readFileSync(new URL('../web/home.css', import.meta.url), 'utf8');
  assert.match(homeCss, /#homeModelChip|\.chip-model\s+\.chip-text/, '首页窄屏模型与工作区宽度分配规则就位');
  const casualCss = readFileSync(new URL('../web/casual.css', import.meta.url), 'utf8');
  assert.match(casualCss, /#btnCasual\.casual-entry-btn\s+\.casual-dot\s*\{[\s\S]*top:\s*-4px;\s*right:\s*-4px;/, '闲聊胶囊未读角标外挂右上缘不压字');
});

await t('首页拆开验证：#btnHomeThinking 弹悬浮胶囊选完自动收起，#homeModelChip 只开语言模型弹层', async () => {
  const homeInput = h.getEl('homeInput');
  let homeFocused = 0;
  homeInput.focus = () => { homeFocused += 1; h.doc.activeElement = homeInput; };

  const homeThinkBtn = h.getEl('btnHomeThinking');
  let homeThinkFocused = 0;
  homeThinkBtn.focus = () => { homeThinkFocused += 1; h.doc.activeElement = homeThinkBtn; };

  // 1) 点思考按钮 -> 打开悬浮胶囊，#modelPicker 保持关闭
  await h.waitFor(() => homeThinkBtn.classList.contains('has-thinking'), '冷启动拉取默认高档位并点亮 #btnHomeThinking');
  assert.equal(homeThinkBtn.getAttribute('title'), '思考级别：高');
  assert.equal(homeThinkBtn.getAttribute('aria-pressed'), null, '不使用 aria-pressed 以防 WebView 变 ToggleButton');

  homeThinkBtn.dispatchEvent('click');
  assert.equal(thinkingPop().hidden, false, '点击 #btnHomeThinking 打开 #thinkingPopover');
  assert.equal(picker().hidden, true, '#modelPicker 不被打开');
  await h.waitFor(() => popoverThinkingBtns().length === 5, '悬浮胶囊 5 档按钮渲染完成');

  // 再点一次思考按钮 -> 原地 toggle 关闭并退焦回 #btnHomeThinking
  homeThinkBtn.dispatchEvent('click');
  assert.equal(thinkingPop().hidden, true, '再点同一思考按钮收起胶囊');
  assert.equal(homeThinkFocused, 1);

  // 重新打开并选 xhigh -> POST /api/session-thinking-level -> 自动收起聚焦 #homeInput
  homeThinkBtn.dispatchEvent('click');
  await h.waitFor(() => popoverThinkingBtns().length === 5);
  const xhighBtn = popoverThinkingBtns().find((b) => b.getAttribute('data-level') === 'xhigh');
  xhighBtn.dispatchEvent('click');
  await h.waitFor(() => thinkingRequests.length === 1 && thinkingPop().hidden === true, '思考档位切换成功并自动收起胶囊');
  assert.equal(currentThinking, 'xhigh');
  assert.equal(homeThinkBtn.classList.contains('has-thinking'), true);
  assert.equal(homeThinkBtn.getAttribute('title'), '思考级别：极高');
  assert.equal(homeFocused, 1, '选完思考档位焦点交回 #homeInput');

  // 再打开点已激活档位 -> 直接收起且不发重复请求
  homeThinkBtn.dispatchEvent('click');
  await h.waitFor(() => popoverThinkingBtns().length === 5);
  const currentLvlBtn = popoverThinkingBtns().find((b) => b.getAttribute('data-level') === 'xhigh');
  assert.equal(currentLvlBtn.classList.contains('active'), true, '新档位回显高亮');
  currentLvlBtn.dispatchEvent('click');
  assert.equal(thinkingPop().hidden, true, '点当前档位直接收起');
  assert.equal(thinkingRequests.length, 1, '不发重复请求');
  assert.equal(homeFocused, 2);

  // 2) 点模型胶囊 -> 只开「语言模型」底部弹层，无思考按钮
  h.getEl('homeModelChip').dispatchEvent('click');
  assert.equal(picker().hidden, false, '点击 #homeModelChip 打开 #modelPicker');
  assert.equal(titleText(), '语言模型');
  await h.waitFor(() => modelRows().length === 3, '模型列表渲染完成');
  assert.equal(pickerThinkingBtns().length, 0, '模型弹层不得混入思考档位');

  const claudeBtn = modelRows().find((b) => b.getAttribute('data-model-id') === 'claude-4.5-sonnet');
  claudeBtn.dispatchEvent('click');
  await h.waitFor(() => switchRequests.length === 1 && picker().hidden === true, '模型切换成功并自动收起');
  assert.equal(switchRequests[0].endpoint, '/api/models/set');
  assert.equal(switchRequests[0].modelId, 'claude-4.5-sonnet');
  assert.equal(h.getEl('homeModelName').textContent, 'Claude 4.5 Sonnet', '首页模型胶囊同步更新为展示名');
  assert.equal(homeFocused, 3, '选完模型焦点交回 #homeInput');
});

await t('对话页拆开验证：#btnThinking 专调悬浮胶囊，#modelChip 专选语言模型与安全退焦', async () => {
  await hana.openSession({
    sessionId: 'sess-1',
    path: 'C:/s/1.jsonl',
    title: '对话一',
    namespace: 'chat',
    agentId: 'agent-1',
  });
  await h.waitFor(() => S.session?.path === 'C:/s/1.jsonl', '进入会话');

  const chatInput = h.getEl('input');
  let chatInputFocused = 0;
  chatInput.focus = () => { chatInputFocused += 1; h.doc.activeElement = chatInput; };

  const chatThinkingBtn = h.getEl('btnThinking');
  let thinkingTriggerFocused = 0;
  chatThinkingBtn.focus = () => { thinkingTriggerFocused += 1; h.doc.activeElement = chatThinkingBtn; };

  const chatChip = h.getEl('modelChip');
  let chipFocused = 0;
  chatChip.focus = () => { chipFocused += 1; h.doc.activeElement = chatChip; };

  // 1) 对话页思考按钮 -> 开悬浮胶囊，切完自动收起回 #input
  chatThinkingBtn.dispatchEvent('click');
  assert.equal(thinkingPop().hidden, false);
  assert.equal(thinkingPop().getAttribute('data-target'), 'chat');
  assert.equal(picker().hidden, true);
  await h.waitFor(() => popoverThinkingBtns().length === 5);

  const lowBtn = popoverThinkingBtns().find((b) => b.getAttribute('data-level') === 'low');
  lowBtn.dispatchEvent('click');
  await h.waitFor(() => thinkingRequests.length === 2 && thinkingPop().hidden === true, '会话内思考档位切换并自动收起');
  assert.equal(thinkingRequests[1].sessionPath, 'C:/s/1.jsonl');
  assert.equal(thinkingRequests[1].level, 'low');
  assert.equal(chatInputFocused, 1, '焦点回到 #input');

  // 从 #btnThinking 打开按返回键取消 -> 退焦还回 #btnThinking 且不退出会话
  chatThinkingBtn.dispatchEvent('click');
  await h.waitFor(() => thinkingPop().hidden === false);
  assert.equal(globalThis.HanaMobile.back(), true, '返回键消费思考悬浮胶囊');
  assert.equal(thinkingPop().hidden, true);
  assert.equal(thinkingTriggerFocused, 1, '取消关闭把焦点还回 #btnThinking');
  assert.equal(S.session?.path, 'C:/s/1.jsonl');

  // 点空白 backdrop 也能关胶囊并还焦到 #btnThinking
  chatThinkingBtn.dispatchEvent('click');
  await h.waitFor(() => thinkingPop().hidden === false);
  h.find(thinkingPop(), '.thinking-popover-backdrop').dispatchEvent('click');
  assert.equal(thinkingPop().hidden, true, '点空白关闭悬浮胶囊');
  assert.equal(thinkingTriggerFocused, 2);

  // 2) 对话页模型胶囊 -> 只开语言模型弹层，切模型带 sessionPath
  chatChip.dispatchEvent('click');
  assert.equal(picker().hidden, false);
  assert.equal(titleText(), '语言模型');
  await h.waitFor(() => modelRows().length === 3);
  assert.equal(pickerThinkingBtns().length, 0);

  const gptBtn = modelRows().find((b) => b.getAttribute('data-model-id') === 'gpt-6.1-sol');
  gptBtn.dispatchEvent('click');
  await h.waitFor(() => switchRequests.length === 2 && picker().hidden === true, '会话内切换模型并自动收起');
  assert.equal(switchRequests[1].endpoint, '/api/models/switch');
  assert.equal(switchRequests[1].sessionPath, 'C:/s/1.jsonl');
  assert.equal(switchRequests[1].modelId, 'gpt-6.1-sol');
  assert.equal(chatChip.textContent, 'GPT-6.1 Sol');
  assert.equal(chatInputFocused, 2);

  // 从 #modelChip 打开再点一次可 toggle 收起，点空白 backdrop 也可关，返回键安全退焦还回 #modelChip
  chatChip.dispatchEvent('click');
  await h.waitFor(() => picker().hidden === false && modelRows().length === 3);
  chatChip.dispatchEvent('click');
  assert.equal(picker().hidden, true, '再点 #modelChip 收起模型浮层');
  assert.equal(chipFocused, 1, 'toggle 收起把焦点还回 #modelChip');

  chatChip.dispatchEvent('click');
  await h.waitFor(() => picker().hidden === false && modelRows().length === 3);
  h.find(picker(), '.model-picker-backdrop').dispatchEvent('click');
  assert.equal(picker().hidden, true, '点空白关闭模型浮层');
  assert.equal(chipFocused, 2);

  chatChip.dispatchEvent('click');
  await h.waitFor(() => picker().hidden === false && modelRows().length === 3);
  const firstRow = modelRows()[0];
  let blurred = false;
  firstRow.blur = () => { blurred = true; h.doc.activeElement = null; };
  h.doc.activeElement = firstRow;
  assert.equal(globalThis.HanaMobile.back(), true);
  assert.equal(blurred, true, '关闭前安全退焦');
  assert.equal(picker().hidden, true);
  assert.equal(chipFocused, 3, '取消关闭把焦点还回 #modelChip');
});

await t('流式生成中：模型行禁用并提示，#btnThinking 仍可调档并自动收起；logout 全收起', async () => {
  S.busy = true;
  hana.applyBusyUi?.(true);

  h.getEl('modelChip').dispatchEvent('click');
  await h.waitFor(() => modelRows().length === 3);
  const otherRow = modelRows().find((b) => b.getAttribute('data-model-id') === 'deepseek-v4.1-flash');
  assert.equal(otherRow.classList.contains('disabled'), true, '生成中非当前模型禁用');
  otherRow.dispatchEvent('click');
  assert.equal(picker().hidden, false);
  assert.equal(switchRequests.length, 2);
  assert.ok(h.textOf(h.getEl('flashBar')).includes('正在生成'));

  // 点思考按钮自动顺手关掉模型弹层并开悬浮胶囊
  h.getEl('btnThinking').dispatchEvent('click');
  assert.equal(picker().hidden, true);
  await h.waitFor(() => thinkingPop().hidden === false && popoverThinkingBtns().length === 5);
  const medBtn = popoverThinkingBtns().find((b) => b.getAttribute('data-level') === 'medium');
  medBtn.dispatchEvent('click');
  await h.waitFor(() => thinkingRequests.length === 3 && currentThinking === 'medium' && thinkingPop().hidden === true, '流式生成中仍允许切思考级别并自动收起');
  assert.equal(h.getEl('btnThinking').classList.contains('has-thinking'), true);
  assert.equal(h.getEl('btnThinking').getAttribute('title'), '思考级别：中');

  // 切回关闭态 -> 熄灭 .has-thinking
  h.getEl('btnThinking').dispatchEvent('click');
  await h.waitFor(() => popoverThinkingBtns().length === 5);
  const offBtn = popoverThinkingBtns().find((b) => b.getAttribute('data-level') === 'off');
  offBtn.dispatchEvent('click');
  await h.waitFor(() => thinkingRequests.length === 4 && currentThinking === 'off' && thinkingPop().hidden === true);
  assert.equal(h.getEl('btnThinking').classList.contains('has-thinking'), false, '关闭档位不亮起 .has-thinking');
  assert.equal(h.getEl('btnThinking').getAttribute('title'), '思考级别：关闭');

  S.busy = false;
  hana.applyBusyUi?.(false);

  // 验证集成场景下：/api/preferences/model-favorites 返回收藏模型时，#modelPicker 自动置顶并点亮 ★
  favoritesPayload = [{ provider: 'openai', id: 'gpt-6.1-sol' }];
  h.getEl('modelChip').dispatchEvent('click');
  await h.waitFor(() => {
    const rows = modelRows();
    return rows.length === 3 && rows[0].getAttribute('data-model-id') === 'gpt-6.1-sol';
  }, '收藏模型 gpt-6.1-sol 必须在弹层列表置顶');
  const topFavBtn = h.find(modelRows()[0], '.model-picker-item-fav');
  assert.equal(topFavBtn?.textContent, '★');
  assert.equal(topFavBtn?.getAttribute('aria-pressed'), 'true');
  assert.equal(topFavBtn?.getAttribute('aria-label'), '收藏模型');
  h.getEl('modelChip').dispatchEvent('click');
  assert.equal(picker().hidden, true);

  h.getEl('btnThinking').dispatchEvent('click');
  await h.waitFor(() => thinkingPop().hidden === false);
  hana.resetAfterLogout();
  assert.equal(thinkingPop().hidden, true, '退出登录必须收起思考胶囊');
  assert.equal(picker().hidden, true, '退出登录必须收起模型弹层');
  assert.equal(h.getEl('btnHomeThinking').getAttribute('title'), '思考级别', 'logout 重置按钮无障碍提示');
});

await t('model-picker 单元测试：收藏置顶排序、星标点击 stopPropagation 不选模型也不关弹层', async () => {
  const trigger = h.doc.createElement('button');
  trigger.id = 'unitPickerTrigger';
  h.doc.body.appendChild(trigger);

  const selected = [];
  const toggled = [];
  const unitPicker = createModelPicker({
    document: h.doc,
    getElement: (id) => (id === 'unitPickerTrigger' ? trigger : h.getEl(id)),
    onSelectModel: async (id, prov) => {
      selected.push({ id, prov });
      return true;
    },
    onToggleFavorite: (id, prov) => {
      toggled.push({ id, prov });
    },
  });

  unitPicker.open({ target: 'chat', trigger });
  unitPicker.render({
    status: 'loaded',
    models: [
      { id: 'm1', name: 'M1', provider: 'p1' },
      { id: 'm2', name: 'M2', provider: 'p2' },
      { id: 'm3', name: 'M3', provider: 'p3' },
    ],
    providerDisplayNames: { p1: 'P1', p2: 'P2', p3: 'P3' },
    favorites: [{ provider: 'p3', id: 'm3' }],
    currentModelId: 'm1',
    currentProvider: 'p1',
  });

  assert.equal(unitPicker.isOpen(), true);
  const unitEl = h.allNodes.filter((n) => n && n.id === 'modelPicker').at(-1);
  const rows = h.findAll(unitEl, '.model-picker-item');
  assert.deepEqual(rows.map((r) => r.getAttribute('data-model-id')), ['m3', 'm1', 'm2']);

  const star0 = h.find(rows[0], '.model-picker-item-fav');
  const star1 = h.find(rows[1], '.model-picker-item-fav');
  assert.equal(star0.textContent, '★');
  assert.equal(star0.getAttribute('aria-pressed'), 'true');
  assert.equal(star0.getAttribute('aria-label'), '收藏模型');
  assert.equal(star1.textContent, '☆');
  assert.equal(star1.getAttribute('aria-pressed'), 'false');

  let stopped = false;
  star1.dispatchEvent({
    type: 'click',
    stopPropagation: () => { stopped = true; },
  });
  // 模拟若 target 来自星标按钮但冒泡到父项时的保护
  rows[1].dispatchEvent({ type: 'click', target: star1 });

  assert.equal(stopped, true, '点击星标必须调用 stopPropagation');
  assert.deepEqual(toggled, [{ id: 'm1', prov: 'p1' }]);
  assert.deepEqual(selected, [], '点击星标不得触发 onSelectModel');
  assert.equal(unitPicker.isOpen(), true, '点击星标不得关闭弹层');

  unitPicker.close();
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
