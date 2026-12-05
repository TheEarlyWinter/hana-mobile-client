/* tests/ux_home_pickers.test.mjs
 *
 * 专项回归与单测：覆盖 测试机 真机反馈的 5 项体验与交互修复：
 *   1. 模型展示名统一格式化（formatModelDisplayName）与首页冷启动 hero 一致性；
 *   2. 首页胶囊记忆开关、助手轮播水平溢出标记（has-overflow-left/right）与清理、
 *      最近对话默认 4 条（2x2）+ 幽灵过滤、#homeWorkspaceChip 文件夹图标；
 *   3. 技能选择器描述清洗（剥离反引号/触发词/系统标记，保留纯文本）与 2 行截断 CSS；
 *   4. 模型选择器实时搜索（名称/ID/供应商）、收藏置顶、顶部不截半对齐；
 *   5. 侧边抽屉折叠非活跃无标题 0 条空白会话（置顶/当前活跃/缺省计数豁免 + 展开收起）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatModelDisplayName, createModelPicker } from '../web/model-picker.js';
import { cleanSkillDescription, createSkillPicker } from '../web/skill-picker.js';
import { createAgentCarousel } from '../web/agent-carousel.js';
import { createRecentSessions, mergeRecentSessions } from '../web/recent-sessions.js';
import { createHomeWidgetsFeature } from '../web/features/home-widgets.js';
import { createSessionListView, isEmptyGhostSession } from '../web/session-list-view.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function makeDom() {
  const byId = new Map();
  class ClassList {
    constructor(el) { this.el = el; this._set = new Set(); }
    _sync() { this.el._className = [...this._set].join(' '); }
    syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    add(...tokens) { for (const x of tokens) if (x) this._set.add(x); this._sync(); }
    remove(...tokens) { for (const x of tokens) this._set.delete(x); this._sync(); }
    toggle(token, force) {
      if (force === true) { this._set.add(token); this._sync(); return true; }
      if (force === false) { this._set.delete(token); this._sync(); return false; }
      if (this._set.has(token)) { this._set.delete(token); this._sync(); return false; }
      this._set.add(token); this._sync(); return true;
    }
    contains(token) { return this._set.has(token); }
  }

  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = {};
      this.listeners = new Map();
      this._className = '';
      this.classList = new ClassList(this);
      this._text = '';
      this.hidden = false;
      this.value = '';
      this.type = '';
      this.style = {
        setProperty: () => {},
        removeProperty: () => {},
      };
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.scrollWidth = 0;
      this.clientWidth = 0;
      this.clientHeight = 0;
      this.scrollHeight = 0;
      this.offsetTop = 0;
      this.offsetHeight = 0;
      this.focused = false;
    }
    get className() { return this._className; }
    set className(v) {
      this._className = String(v || '');
      this.classList.syncFromString(this._className);
    }
    get id() { return this.attrs.id || ''; }
    set id(v) { this.setAttribute('id', v); }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    set innerHTML(v) {
      if (v === '') {
        this.children = [];
        this._text = '';
      }
      this._innerHTML = String(v ?? '');
    }
    get innerHTML() { return this._innerHTML || ''; }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) {
        this.children.splice(i, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      this.parentNode?.removeChild(this);
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id' && v) byId.set(String(v), this);
    }
    getAttribute(k) {
      return k in this.attrs ? this.attrs[k] : null;
    }
    hasAttribute(k) { return k in this.attrs; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(evt) {
      const event = evt || {};
      event.target = event.target || this;
      event.preventDefault = event.preventDefault || (() => {});
      event.stopPropagation = event.stopPropagation || (() => {});
      for (const fn of [...(this.listeners.get(event.type) || [])]) {
        fn(event);
      }
    }
    click() {
      this.dispatchEvent({ type: 'click', target: this });
    }
    focus() {
      this.focused = true;
      doc.activeElement = this;
    }
    blur() {
      this.focused = false;
      if (doc.activeElement === this) doc.activeElement = doc.body;
    }
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains(node));
    }
    closest(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : sel;
      let cur = this;
      while (cur) {
        if (cur.classList?.contains(cls)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (cls && c.classList.contains(cls)) out.push(c);
          else if (!cls && c.tagName.toLowerCase() === sel.toLowerCase()) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    getBoundingClientRect() {
      return { top: 48, bottom: 84, left: 16, right: 160, width: 144, height: 36 };
    }
  }

  const doc = {
    body: null,
    activeElement: null,
    defaultView: {
      innerWidth: 412,
      innerHeight: 915,
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: () => ({ paddingTop: '8px', paddingBottom: '8px' }),
    },
    createElement: (tag) => new FakeEl(tag),
    getElementById: (id) => byId.get(id) || null,
    addEventListener: () => {},
    removeEventListener: () => {},
    _register(id, el) { el.id = id; return el; },
  };
  doc.body = new FakeEl('body');
  doc.activeElement = doc.body;
  return { doc, FakeEl };
}

await t('1. formatModelDisplayName：Slug 美化、目录优先与合成占位符保护', () => {
  assert.equal(formatModelDisplayName('deepseek-v4.1-flash'), 'Deepseek V4.1 Flash');
  assert.equal(formatModelDisplayName('claude-4.5-sonnet'), 'Claude 4.5 Sonnet');
  assert.equal(formatModelDisplayName('gpt-6.1-sol'), 'GPT-6.1 Sol');
  assert.equal(formatModelDisplayName('gpt-4o-mini'), 'GPT-4o Mini');
  assert.equal(formatModelDisplayName('gemini-2.5-pro'), 'Gemini 2.5 Pro');
  assert.equal(formatModelDisplayName('openai-codex'), 'OpenAI Codex');

  // 合成测试 ID 与已格式化展示名保持原样
  assert.equal(formatModelDisplayName('model-2'), 'model-2');
  assert.equal(formatModelDisplayName('model-a'), 'model-a');
  assert.equal(formatModelDisplayName('Home Default'), 'Home Default');
  assert.equal(formatModelDisplayName('OpenAI Codex (OAuth)'), 'OpenAI Codex (OAuth)');

  // 目录按 provider+id 精确优先，缺省回退唯一 id
  const catalog = [
    { id: 'deepseek-v4.1-flash', provider: 'deepseek', name: 'DeepSeek V4.1 Flash' },
    { id: 'deepseek-v4.1-flash', provider: 'proxy', name: 'Proxy DeepSeek V4.1' },
  ];
  assert.equal(
    formatModelDisplayName({ provider: 'deepseek', id: 'deepseek-v4.1-flash' }, catalog),
    'DeepSeek V4.1 Flash',
  );
  assert.equal(
    formatModelDisplayName({ provider: 'proxy', id: 'deepseek-v4.1-flash' }, catalog),
    'Proxy DeepSeek V4.1',
  );
  assert.equal(
    formatModelDisplayName('claude-4.5-sonnet', catalog),
    'Claude 4.5 Sonnet',
  );
});

await t('2a. agentCarousel：冷启动原始模型 ID 走统一展示名，且正确切换左右溢出类', () => {
  const { doc } = makeDom();
  const wrapper = doc.createElement('div');
  wrapper.className = 'agent-carousel-wrapper';
  const box = doc._register('agentCarousel', doc.createElement('div'));
  box.className = 'agent-carousel';
  box.clientWidth = 360;
  box.scrollWidth = 540;
  box.scrollLeft = 0;
  wrapper.appendChild(box);

  const hero = doc._register('companionHero', doc.createElement('div'));
  const avatar = doc._register('heroAgentAvatar', doc.createElement('div'));
  const modelName = doc._register('homeModelName', doc.createElement('span'));
  const wsName = doc._register('homeWorkspaceName', doc.createElement('span'));
  doc.body.appendChild(hero);
  doc.body.appendChild(wrapper);

  const agents = [
    { id: 'hana', name: '小花', chatModel: 'deepseek-v4.1-flash' },
    { id: 'a2', name: '雪乃' },
    { id: 'a3', name: '星野' },
    { id: 'a4', name: '夏目' },
    { id: 'a5', name: '望月怜' },
  ];

  const carousel = createAgentCarousel({
    document: doc,
    getElement: (id) => doc.getElementById(id),
    paintAvatar: (el, opts) => { el.textContent = opts.name || ''; },
    agentAvatarUrl: () => null,
    modelLabel: (m) => (typeof m === 'string' ? m : (m?.name || m?.id || '')),
    onSelect: () => {},
  });

  carousel.render({ agents, currentAgent: agents[0], agentName: '小花', homeFolder: 'WorkSpace' });
  assert.equal(modelName.textContent, 'Deepseek V4.1 Flash');
  assert.equal(wsName.textContent, 'WorkSpace');
  assert.equal(wrapper.classList.contains('has-overflow-left'), false);
  assert.equal(wrapper.classList.contains('has-overflow-right'), true);

  // 滚动到中间：左右两侧都应亮起渐隐标记
  box.scrollLeft = 60;
  box.dispatchEvent({ type: 'scroll' });
  assert.equal(wrapper.classList.contains('has-overflow-left'), true);
  assert.equal(wrapper.classList.contains('has-overflow-right'), true);

  // 滚到最右端：右侧溢出提示关闭
  box.scrollLeft = 180;
  box.dispatchEvent({ type: 'scroll' });
  assert.equal(wrapper.classList.contains('has-overflow-left'), true);
  assert.equal(wrapper.classList.contains('has-overflow-right'), false);

  // dispose 后滚动监听不再驱动溢出类变化
  carousel.dispose();
  box.scrollLeft = 0;
  box.dispatchEvent({ type: 'scroll' });
  assert.equal(wrapper.classList.contains('has-overflow-left'), true);
  assert.ok(avatar && hero);
});

await t('2b. recentSessions 与 home-widgets：默认展示 4 条 2x2 卡片并过滤幽灵会话', async () => {
  const nowMs = Date.parse('2026-11-19T12:00:00.000Z');
  const home = [
    { path: '/h1', title: '对话 1', updatedAt: '2026-11-19T11:55:00.000Z', messageCount: 4 },
    { path: '/ghost', updatedAt: '2026-11-19T11:58:00.000Z', messageCount: 0 },
    { path: '/h2', title: '对话 2', updatedAt: '2026-11-19T11:40:00.000Z', messageCount: 2 },
    { path: '/h3', title: '对话 3（最旧应淘汰）', updatedAt: '2026-11-19T11:00:00.000Z', messageCount: 3 },
  ];
  const code = [
    { path: '/c1', title: 'Code 1', namespace: 'code', updatedAt: '2026-11-19T11:52:00.000Z', messageCount: 5 },
    { path: '/c2', title: 'Code 2', namespace: 'code', updatedAt: '2026-11-19T11:45:00.000Z', messageCount: 1 },
  ];

  const merged = mergeRecentSessions(home, code, { nowMs });
  assert.deepEqual(
    merged.map((x) => x.title),
    ['对话 1', 'Code 1', 'Code 2', '对话 2'],
    '默认上限应为 4 条，且过滤 (无标题) · 0 条 幽灵会话',
  );

  const { doc } = makeDom();
  const recentSlot = doc._register('homeRecentSlot', doc.createElement('section'));
  const homeInput = doc._register('homeInput', doc.createElement('textarea'));
  doc.body.appendChild(recentSlot);
  doc.body.appendChild(homeInput);

  const widgets = createHomeWidgetsFeature({
    document: doc,
    getElement: (id) => doc.getElementById(id),
    api: async () => ({ sessions: code }),
    getActiveNamespace: () => 'home',
    now: () => nowMs,
  });
  widgets.mount();
  widgets.syncSessions(home, 'home');
  await widgets.syncComplement();

  const cards = recentSlot.querySelectorAll('.home-recent-card');
  assert.equal(cards.length, 4);
  widgets.dispose();
});

await t('3. skill-picker：cleanSkillDescription 剥离机器触发词/反引号但保留纯文本与搜索能力', async () => {
  const cleaned = cleanSkillDescription(
    'Refactor `web/model-picker.js` cleanly with **zero** noise. Also trigger on: 改模型, refactor-picker. Do not use for CSS.',
  );
  assert.equal(cleaned, 'Refactor web/model-picker.js cleanly with zero noise.');
  assert.equal(cleanSkillDescription('<b>粗体</b>'), '<b>粗体</b>');
  assert.equal(
    cleanSkillDescription('<system-reminder>secret</system-reminder>分析构建日志并定位失败原因。触发词：看日志、查报错'),
    '分析构建日志并定位失败原因。',
  );

  const { doc } = makeDom();
  const btnHomeSkills = doc._register('btnHomeSkills', doc.createElement('button'));
  doc.body.appendChild(btnHomeSkills);

  const principal = { u: 'u1' };
  const picker = createSkillPicker({
    document: doc,
    getContext: () => ({ principal, agentId: 'hana' }),
    api: async () => ({
      skills: [
        {
          name: 'log-audit',
          enabled: true,
          active: true,
          description: 'Inspect runtime crash traces cleanly. Trigger phrases: 查报错, 崩了',
        },
      ],
    }),
  });
  picker.open('home');
  await Promise.resolve();
  await Promise.resolve();

  const descEl = doc.body.querySelector('.skill-picker-item-desc');
  assert.equal(descEl.textContent, 'Inspect runtime crash traces cleanly.');

  // 剥离掉的触发词仍可被搜索命中
  const searchEl = doc.body.querySelector('.skill-picker-search');
  searchEl.value = '查报错';
  searchEl.dispatchEvent({ type: 'input' });
  assert.equal(doc.body.querySelectorAll('.skill-picker-item').length, 1);
  picker.close();
});

await t('4. model-picker：顶部防截半对齐、搜索过滤与收藏置顶', async () => {
  const { doc } = makeDom();
  const chip = doc._register('homeModelChip', doc.createElement('button'));
  doc.body.appendChild(chip);

  const models = Array.from({ length: 16 }, (_, idx) => {
    if (idx === 10) {
      return { id: 'openai-codex', provider: 'openai-codex', name: 'OpenAI Codex (OAuth)' };
    }
    if (idx === 14) {
      return { id: 'deepseek-v4.1-flash', provider: 'deepseek' };
    }
    return { id: `m-${idx + 1}`, provider: idx % 2 === 0 ? 'anthropic' : 'google' };
  });

  let currentState = {
    status: 'loaded',
    models,
    favorites: [{ provider: 'anthropic', id: 'm-3' }],
    currentModelId: 'deepseek-v4.1-flash',
    currentProvider: 'deepseek',
    providerDisplayNames: { deepseek: '深度求索', 'openai-codex': 'OpenAI OAuth' },
  };

  let picked = null;
  const picker = createModelPicker({
    document: doc,
    getElement: (id) => doc.getElementById(id),
    onSelectModel: async (id, provider) => { picked = { id, provider }; return true; },
    onToggleFavorite: (id, provider) => {
      const exists = currentState.favorites.some((f) => f.id === id && f.provider === provider);
      currentState = {
        ...currentState,
        favorites: exists
          ? currentState.favorites.filter((x) => !(x.id === id && x.provider === provider))
          : [...currentState.favorites, { id, provider }],
      };
      picker.render(currentState);
    },
  });

  picker.open('home');
  const listEl = doc.body.querySelector('.model-picker-list');
  listEl.clientHeight = 280;
  listEl.scrollHeight = 816;

  // 重新渲染确认收藏排序与展示名格式化
  picker.render(currentState);
  assert.equal(listEl.children[0].getAttribute('data-model-id'), 'm-3', '收藏模型应排在首位');
  const deepseekRow = listEl.children.find((r) => r.getAttribute('data-model-id') === 'deepseek-v4.1-flash');
  assert.equal(deepseekRow.querySelector('.model-picker-item-name').textContent, 'Deepseek V4.1 Flash');

  // 收藏切换应保留当前搜索条件
  const searchInput = doc.body.querySelector('.model-picker-filter-input');
  const searchClear = doc.body.querySelector('.model-picker-filter-clear');
  searchInput.value = '深度求索';
  searchInput.dispatchEvent({ type: 'input' });
  assert.equal(searchClear.hidden, false);
  assert.equal(listEl.children.length, 1);
  assert.equal(listEl.children[0].getAttribute('data-model-id'), 'deepseek-v4.1-flash');
  listEl.children[0].querySelector('.model-picker-item-fav').click();
  assert.equal(searchInput.value, '深度求索', '星标重渲染应保留当前搜索关键字');
  assert.equal(listEl.children.length, 1);

  // 无匹配给空态提示
  searchInput.value = 'nonexistent-model-xyz';
  searchInput.dispatchEvent({ type: 'input' });
  assert.equal(doc.body.querySelector('.model-picker-tip').textContent, '没有匹配的模型');

  // 清空搜索恢复全部 16 项
  searchClear.click();
  assert.equal(listEl.children.length, 16);

  // 搜索后选定应触发回调
  searchInput.value = 'codex';
  searchInput.dispatchEvent({ type: 'input' });
  listEl.children[0].click();
  await Promise.resolve();
  assert.deepEqual(picked, { id: 'openai-codex', provider: 'openai-codex' });
});

await t('4b. model-picker：16 项真实几何滚动与跨 offsetParent 不将首可见行截半', () => {
  const { doc } = makeDom();
  const chip = doc._register('homeModelChip', doc.createElement('button'));
  doc.body.appendChild(chip);

  const models = Array.from({ length: 16 }, (_, i) => ({
    id: `model-${i}`,
    provider: 'p',
    name: i === 0 ? 'OpenAI Codex (OAuth)' : (i === 1 ? 'OpenCode Go' : (i === 2 ? 'Deepseek V4.1 Flash' : `Model ${i}`)),
  }));

  const queued = [];
  doc.defaultView.requestAnimationFrame = (cb) => { queued.push(cb); return queued.length; };
  doc.defaultView.cancelAnimationFrame = () => {};

  const picker = createModelPicker({ document: doc, getElement: (id) => doc.getElementById(id) });
  picker.open('home');

  // 场景 A：第 3 项（索引 2）激活且子项共享外层 popover offsetParent（offsetTop 多出头部 96px）
  picker.render({
    status: 'loaded',
    models,
    favorites: [],
    currentModelId: 'model-2',
    currentProvider: 'p',
  });
  const popoverEl = doc.body.querySelector('.model-picker-popover');
  const listEl = doc.body.querySelector('.model-picker-list');
  listEl.offsetParent = popoverEl;
  listEl.offsetTop = 96;
  listEl.clientHeight = 280;
  listEl.scrollHeight = 816;
  listEl.scrollTop = 0;
  listEl.children.forEach((row, i) => {
    row.offsetParent = popoverEl;
    row.offsetTop = 96 + 8 + i * 50;
    row.offsetHeight = 48;
  });

  for (const cb of queued.splice(0)) cb();
  assert.equal(listEl.scrollTop, 0, '第 3 项已在可视区且减去 listEl.offsetTop 后不应误滚导致首行截半');

  // 场景 B：第 15 项（索引 14）激活时，scrollTop 应紧贴前一行底边，顶边绝不出现被腰斩的子行
  picker.render({
    status: 'loaded',
    models,
    favorites: [],
    currentModelId: 'model-14',
    currentProvider: 'p',
  });
  listEl.offsetParent = popoverEl;
  listEl.offsetTop = 96;
  listEl.clientHeight = 280;
  listEl.scrollHeight = 816;
  listEl.scrollTop = 0;
  listEl.children.forEach((row, i) => {
    row.offsetParent = listEl;
    row.offsetTop = 8 + i * 50;
    row.offsetHeight = 48;
  });

  for (const cb of queued.splice(0)) cb();
  const clippedTopRow = listEl.children.find((r) => r.offsetTop < listEl.scrollTop && (r.offsetTop + r.offsetHeight) > listEl.scrollTop);
  assert.equal(clippedTopRow, undefined, `scrollTop=${listEl.scrollTop} 不得把顶行裁半`);
  const activeRow = listEl.children[14];
  assert.ok(activeRow.offsetTop >= listEl.scrollTop);
  assert.ok(activeRow.offsetTop + activeRow.offsetHeight <= listEl.scrollTop + listEl.clientHeight - 8);
});

await t('5. session-list-view：折叠非活跃 (无标题)·0 条空白会话并保护豁免条件', () => {
  const nowMs = Date.parse('2026-11-19T12:00:00.000Z');
  assert.equal(isEmptyGhostSession({ path: '/g1', messageCount: 0 }), true);
  assert.equal(isEmptyGhostSession({ path: '/g2', messageCount: '0' }), true);
  assert.equal(isEmptyGhostSession({ path: '/legacy' }), false, '缺省 messageCount 绝不当作幽灵');
  assert.equal(isEmptyGhostSession({ path: '/pinned', messageCount: 0, pinned: true }), false, '置顶豁免');
  assert.equal(isEmptyGhostSession({ path: '/titled', title: '已有标题', messageCount: 0 }), false, '有标题豁免');
  assert.equal(isEmptyGhostSession({ path: '/active', messageCount: 0 }, { isActive: true }), false, '当前活跃豁免');

  const { doc } = makeDom();
  const container = doc.createElement('div');
  const activeSess = { path: '/active-empty', sessionId: 's-act', messageCount: 0, updatedAt: '2026-11-19T11:59:00.000Z' };

  const view = createSessionListView({
    document: doc,
    container,
    getContext: () => ({ agentName: '小花', homeFolder: 'WorkSpace', agents: [], activeSession: activeSess }),
    now: () => nowMs,
  });

  view.render([
    activeSess,
    { path: '/normal', sessionId: 's-1', title: '真实对话', messageCount: 6, updatedAt: '2026-11-19T11:50:00.000Z' },
    { path: '/g1', sessionId: 's-g1', messageCount: 0, updatedAt: '2026-11-19T11:40:00.000Z' },
    { path: '/g2', sessionId: 's-g2', messageCount: 0, updatedAt: '2026-11-19T11:30:00.000Z' },
  ]);

  const ghostToggle = container.querySelector('.session-ghost-toggle');
  const ghostList = container.querySelector('.session-ghost-list');
  assert.ok(ghostToggle && ghostList, '应渲染空白会话折叠区');
  assert.equal(ghostToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(ghostList.hidden, true);
  assert.equal(ghostList.children.length, 2);
  assert.ok(ghostToggle.textContent.includes('2 个空白会话'));

  // 主列表包含当前活跃空会话 + 正常会话（2 条）
  const mainItems = container.children.filter((c) => c.classList.contains('session-item'));
  assert.equal(mainItems.length, 2);

  // 点击展开并支持重渲染保留展开状态，showLoading 重置
  ghostToggle.click();
  assert.equal(ghostList.hidden, false);
  assert.equal(ghostToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(ghostToggle.classList.contains('is-expanded'), true);

  view.render([
    activeSess,
    { path: '/normal', sessionId: 's-1', title: '真实对话（已改名）', messageCount: 6, updatedAt: '2026-11-19T11:50:00.000Z' },
    { path: '/g1', sessionId: 's-g1', messageCount: 0, updatedAt: '2026-11-19T11:40:00.000Z' },
  ]);
  assert.equal(container.querySelector('.session-ghost-list').hidden, false);

  view.showLoading();
  view.render([
    { path: '/normal', sessionId: 's-1', title: '真实对话', messageCount: 6, updatedAt: '2026-11-19T11:50:00.000Z' },
    { path: '/g1', sessionId: 's-g1', messageCount: 0, updatedAt: '2026-11-19T11:40:00.000Z' },
  ]);
  assert.equal(container.querySelector('.session-ghost-list').hidden, true);
});

await t('6. HTML 与 CSS 静态契约：工作区文件夹图标、深色规则与无 6 位 Hex 违规', () => {
  const html = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
  const wsMatch = html.match(/<button[^>]*id="homeWorkspaceChip"[\s\S]*?<\/button>/);
  assert.ok(wsMatch, 'index.html 存在 #homeWorkspaceChip');
  assert.ok(wsMatch[0].includes('浏览工作区文件'), '#homeWorkspaceChip 标注浏览工作区文件语义');
  assert.ok(wsMatch[0].includes('id="homeWorkspaceName"'), '#homeWorkspaceChip 保留名称节点');
  assert.equal(wsMatch[0].includes('6 9 12 15 18 9'), false, '不再使用容易误会为目录切换器的下拉箭头');

  const homeCss = fs.readFileSync(path.join(ROOT, 'web/home.css'), 'utf8');
  assert.ok(homeCss.includes('#homeMemoryHint.memory-hint-pill.is-memory-on'));
  assert.ok(homeCss.includes('.agent-carousel-wrapper.has-overflow-right'));
  assert.ok(homeCss.includes('.session-ghost-toggle'));
  assert.ok(homeCss.includes(':root[data-theme="dark"] #homeMemoryHint'));

  const modelCss = fs.readFileSync(path.join(ROOT, 'web/model-picker.css'), 'utf8');
  assert.ok(modelCss.includes('.model-picker-filter-wrap'));
  assert.ok(/\.model-picker-list\s*\{[^}]*position:\s*relative\s*;/s.test(modelCss), '.model-picker-list 必须声明 position: relative 作为 offsetParent');
  assert.ok(modelCss.includes('scroll-padding-top'));
  assert.ok(modelCss.includes(':root[data-theme="dark"] .model-picker-filter-input'));

  const skillCss = fs.readFileSync(path.join(ROOT, 'web/skill-picker.css'), 'utf8');
  assert.ok(skillCss.includes('-webkit-line-clamp: 2'));
  assert.ok(skillCss.includes(':root[data-theme="dark"] .skill-picker-item'));
  assert.equal(/#[0-9a-fA-F]{6}\b/.test(skillCss), false, 'skill-picker.css 不允许出现 6 位硬编码 hex');
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
