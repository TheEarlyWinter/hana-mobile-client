/* tests/session_controls.test.mjs — web/session-controls.js 与 web/session-controls-wiring.js 契约测试 */

import assert from 'node:assert/strict';
import {
  MEMORY_STORAGE_KEY,
  createSessionControls,
  formatContextUsageSummary,
  formatMemoryStatusLabel,
  formatTokenCount,
  getDraftMemoryEnabled,
  isCompactSlashCommand,
  toggleDraftMemoryEnabled,
} from '../web/session-controls.js';
import { createSessionControlsWiring } from '../web/session-controls-wiring.js';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err?.stack || err}`);
  }
}

function createMockDom() {
  const byId = new Map();
  const docListeners = new Map();

  class MockClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    add(...cls) { cls.forEach((c) => c && this.set.add(c)); }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); }
    toggle(c, force) {
      if (force === undefined) {
        if (this.set.has(c)) { this.set.delete(c); return false; }
        this.set.add(c); return true;
      }
      if (force) { this.set.add(c); return true; }
      this.set.delete(c); return false;
    }
    contains(c) { return this.set.has(c); }
    toString() { return [...this.set].join(' '); }
  }

  class MockElement {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this._id = '';
      this._className = '';
      this.classList = new MockClassList(this);
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this.textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.type = '';
      this.attributes = new Map();
      this._listeners = new Map();
    }
    set id(val) {
      this._id = val;
      if (val) byId.set(val, this);
    }
    get id() { return this._id; }
    set className(val) {
      this._className = String(val || '');
      this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get className() {
      return this.classList.toString() || this._className;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    }
    async click() {
      if (this.disabled) return;
      for (const fn of [...(this._listeners.get('click') || [])]) {
        await fn({ type: 'click', target: this, currentTarget: this, preventDefault() {} });
      }
    }
    dispatchEvent(ev) {
      for (const fn of [...(this._listeners.get(ev.type) || [])]) {
        fn({ target: this, currentTarget: this, preventDefault() {}, ...ev });
      }
    }
    getBoundingClientRect() {
      return { left: 24, top: 700, width: 32, height: 32, right: 56, bottom: 732 };
    }
    focus() {}
    querySelectorAll(predicate) {
      const out = [];
      for (const c of this.children) {
        if (predicate(c)) out.push(c);
        out.push(...c.querySelectorAll(predicate));
      }
      return out;
    }
  }

  const body = new MockElement('body');
  const doc = {
    body,
    documentElement: { clientWidth: 390, clientHeight: 844 },
    defaultView: { innerWidth: 390, innerHeight: 844, addEventListener() {} },
    createElement: (tag) => new MockElement(tag),
    getElementById: (id) => byId.get(id) || null,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = docListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
  };

  return { doc, body, MockElement, byId };
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

await t('isCompactSlashCommand 仅匹配前后空白修剪后的 /compact', () => {
  assert.equal(isCompactSlashCommand('/compact'), true);
  assert.equal(isCompactSlashCommand('  /compact \n'), true);
  assert.equal(isCompactSlashCommand('/compact extra'), false);
  assert.equal(isCompactSlashCommand('hello /compact'), false);
  assert.equal(isCompactSlashCommand(''), false);
  assert.equal(isCompactSlashCommand(null), false);
});

await t('triggerCompact 检查活动会话并发送 { type: "compact", sessionId, sessionPath }', () => {
  const { doc } = createMockDom();
  const flashes = [];
  const frames = [];
  let activeSession = null;

  const ctrl = createSessionControls({
    api: async () => ({}),
    sendWs: (f) => { frames.push(f); return true; },
    getSession: () => activeSession,
    flash: (msg, opts) => flashes.push({ msg, opts }),
    document: doc,
  });

  // 无活动会话时阻止发送并提示
  assert.equal(ctrl.triggerCompact(), false);
  assert.equal(frames.length, 0);
  assert.match(flashes.at(-1).msg, /打开一个会话/);

  // 有会话时发送 WS 帧并进入 compacting 状态
  activeSession = { sessionId: 'sess-1', path: '/tmp/sess-1.jsonl' };
  assert.equal(ctrl.triggerCompact(), true);
  assert.deepEqual(frames[0], {
    type: 'compact',
    sessionId: 'sess-1',
    sessionPath: '/tmp/sess-1.jsonl',
  });
  assert.equal(ctrl.getState().compacting, true);

  // 压缩中禁止重复连点
  assert.equal(ctrl.triggerCompact(), false);
  assert.equal(frames.length, 1);
});

await t('compaction_* 事件正确更新压缩状态并给出可读中文反馈', () => {
  const { doc } = createMockDom();
  const flashes = [];
  const ctrl = createSessionControls({
    api: async () => ({}),
    sendWs: () => true,
    getSession: () => ({ sessionId: 'sess-1', path: '/p/s1' }),
    flash: (msg, opts) => flashes.push({ msg, opts }),
    document: doc,
  });

  assert.equal(ctrl.handleEvent({ type: 'compaction_accepted', sessionId: 'sess-1', mode: 'auto' }), true);
  assert.equal(ctrl.getState().compacting, true);
  assert.match(flashes.at(-1).msg, /开始压缩/);

  // 非当前会话事件不污染本会话状态
  ctrl.handleEvent({ type: 'compaction_result', sessionId: 'other-sess', status: 'failed' });
  assert.equal(ctrl.getState().compacting, true);

  assert.equal(ctrl.handleEvent({
    type: 'compaction_result',
    sessionId: 'sess-1',
    status: 'succeeded',
    tokensBefore: 18000,
    tokensAfter: 6200,
  }), true);
  assert.equal(ctrl.getState().compacting, false);
  assert.equal(ctrl.getState().tokensBefore, 18000);
  assert.equal(ctrl.getState().tokensAfter, 6200);
  assert.match(flashes.at(-1).msg, /18000 → 6200/);

  // noop 原因映射
  ctrl.handleEvent({
    type: 'compaction_result',
    sessionId: 'sess-1',
    status: 'noop',
    reason: 'nothing_to_compact',
  });
  assert.match(flashes.at(-1).msg, /无需压缩/);

  // lifecycle start / end
  ctrl.handleEvent({ type: 'compaction_lifecycle_start', sessionId: 'sess-1', reason: 'threshold' });
  assert.equal(ctrl.getState().compacting, true);
  ctrl.handleEvent({ type: 'compaction_lifecycle_end', sessionId: 'sess-1', aborted: true, willRetry: false });
  assert.equal(ctrl.getState().compacting, false);
  assert.match(flashes.at(-1).msg, /中断/);
});

await t('权限模式：零 /api/plan-mode 请求，仅通过 /api/session-permission-mode 同步、WS 联动与 allowedModes 约束', async () => {
  const { doc, byId } = createMockDom();
  const anchorBtn = doc.createElement('button');
  anchorBtn.id = 'btnSessionControls';
  doc.body.appendChild(anchorBtn);

  const apiCalls = [];
  const flashes = [];
  const api = async (pathname, init = {}) => {
    apiCalls.push({ pathname, init });
    if (pathname.startsWith('/api/session-permission-mode') && !init.method) {
      return { mode: 'read_only', accessMode: 'read_only', defaultMode: 'auto', allowedModes: ['auto', 'ask', 'read_only'] };
    }
    if (pathname === '/api/session-permission-mode' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      return { ok: true, mode: body.mode, accessMode: body.mode === 'read_only' ? 'read_only' : 'operate', defaultMode: 'auto' };
    }
    return {};
  };

  const ctrl = createSessionControls({
    api,
    sendWs: () => true,
    getSession: () => ({ sessionId: 's1', path: '/ws/s1.jsonl' }),
    getMemoryOn: () => true,
    flash: (msg, opts) => flashes.push({ msg, opts }),
    document: doc,
  });
  ctrl.mount();

  await ctrl.syncModes();
  assert.equal(apiCalls.some((c) => c.pathname === '/api/plan-mode'), false, '绝不请求已移除的 /api/plan-mode');
  assert.equal(ctrl.getState().planEnabled, true);
  assert.equal(ctrl.getState().permissionMode, 'read_only');
  assert.deepEqual(ctrl.getState().allowedModes, ['auto', 'ask', 'read_only']);
  assert.equal(anchorBtn.classList.contains('is-plan-on'), true);
  assert.match(anchorBtn.getAttribute('title'), /权限：只读/);

  // 点击打开浮层：不再渲染独立的 .sc-plan-row，但 disallowed 的 operate 按钮必须禁用
  await anchorBtn.click();
  assert.equal(ctrl.isOpen(), true);
  const popoverRoot = byId.get('sessionControlsPopover');
  assert.ok(popoverRoot && !popoverRoot.hidden);
  assert.equal(popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-plan-row')).length, 0);

  const operateBtn = popoverRoot.querySelectorAll((n) => n.getAttribute?.('data-mode') === 'operate')[0];
  assert.equal(operateBtn.disabled, true, 'allowedModes 未包含 operate 时应禁用该按钮');
  assert.equal(await ctrl.setPermissionMode('operate'), false);
  assert.match(flashes.at(-1).msg, /不允许/);

  // 点击 ask 权限模式并验证 setPlanMode 兼容垫片
  const askBtn = popoverRoot.querySelectorAll((n) => n.getAttribute?.('data-mode') === 'ask')[0];
  assert.ok(askBtn, '浮层应包含 ask 按钮');
  await askBtn.click();

  const postPerm = apiCalls.find((c) => c.pathname === '/api/session-permission-mode' && c.init?.method === 'POST');
  assert.ok(postPerm);
  assert.deepEqual(JSON.parse(postPerm.init.body), {
    mode: 'ask',
    sessionPath: '/ws/s1.jsonl',
    currentSessionOnly: true,
  });
  assert.equal(ctrl.getState().planEnabled, false);
  assert.equal(anchorBtn.classList.contains('is-plan-on'), false);

  // setPlanMode(true) / setPlanMode(false) 兼容垫片仍可用，且只走 /api/session-permission-mode
  assert.equal(await ctrl.setPlanMode(true), true);
  assert.equal(ctrl.getState().permissionMode, 'read_only');
  assert.equal(ctrl.getState().planEnabled, true);
  assert.equal(await ctrl.setPlanMode(false), true);
  assert.equal(ctrl.getState().permissionMode, 'auto');
  assert.equal(ctrl.getState().planEnabled, false);
  assert.equal(apiCalls.some((c) => c.pathname === '/api/plan-mode'), false);

  // WS plan_mode / permission_mode / access_mode 联动更新
  ctrl.handleEvent({ type: 'permission_mode', mode: 'read_only', readOnly: true, sessionPath: '/ws/s1.jsonl' });
  assert.equal(ctrl.getState().planEnabled, true);
  assert.equal(anchorBtn.classList.contains('is-plan-on'), true);

  ctrl.handleEvent({ type: 'plan_mode', enabled: false, mode: 'auto', sessionPath: '/ws/s1.jsonl' });
  assert.equal(ctrl.getState().planEnabled, false);
  assert.equal(anchorBtn.classList.contains('is-plan-on'), false);

  ctrl.handleEvent({ type: 'access_mode', mode: 'read_only', permissionMode: 'read_only', readOnly: true, sessionPath: '/ws/s1.jsonl' });
  assert.equal(ctrl.getState().permissionMode, 'read_only');
  assert.equal(ctrl.getState().accessMode, 'read_only');
  assert.equal(ctrl.getState().planEnabled, true);

  // 浮层里包含诚实记忆说明
  const footTexts = popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-foot-note')).map((n) => n.textContent);
  assert.match(footTexts[0], /记忆在新建对话时确定/);

  // 点击外部遮罩关闭浮层后，aria-expanded 必须同步复位（is-active 仍反映非 auto 权限态）
  assert.equal(anchorBtn.classList.contains('is-active'), true);
  assert.equal(anchorBtn.getAttribute('aria-expanded'), 'true');
  const backdrop = popoverRoot.querySelectorAll((n) => n.classList?.contains('session-controls-backdrop'))[0];
  assert.ok(backdrop, '应存在遮罩节点');
  await backdrop.click();
  assert.equal(ctrl.isOpen(), false);
  assert.equal(anchorBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(anchorBtn.classList.contains('is-active'), true);

  ctrl.dispose();
});

await t('setPermissionMode 当服务端返回 ok:false 时不得误报成功提示', async () => {
  const { doc } = createMockDom();
  const flashes = [];
  const ctrl = createSessionControls({
    api: async (_pathname, init = {}) => {
      if (init.method === 'POST') {
        return { ok: false, error: 'streaming_locked', mode: 'auto', accessMode: 'operate' };
      }
      return { mode: 'auto', accessMode: 'operate' };
    },
    sendWs: () => true,
    getSession: () => ({ sessionId: 's1', path: '/ws/s1.jsonl' }),
    flash: (msg, opts) => flashes.push({ msg, opts }),
    document: doc,
  });

  const ok = await ctrl.setPermissionMode('ask');
  assert.equal(ok, false);
  assert.equal(ctrl.getState().permissionMode, 'auto');
  assert.equal(flashes.at(-1).opts?.level, 'error');
  assert.match(flashes.at(-1).msg, /streaming_locked/);
});

await t('Memory 草稿存储：hana.memoryByAgent.v1 按 agent 隔离、主开关兜底与容错、#homeMemoryHint 交互', async () => {
  const storage = createMemoryStorage();
  const boot = { memoryMasterEnabled: true, memoryEnabled: true, agents: [{ id: 'a1', memoryEnabled: true }, { id: 'a2', memoryEnabled: false }] };

  assert.equal(getDraftMemoryEnabled('a1', boot, storage), true);
  assert.equal(getDraftMemoryEnabled('a2', boot, storage), false);

  assert.equal(toggleDraftMemoryEnabled('a1', boot, storage), false);
  assert.equal(getDraftMemoryEnabled('a1', boot, storage), false);
  assert.equal(getDraftMemoryEnabled('a2', boot, storage), false);

  const saved = JSON.parse(storage.getItem(MEMORY_STORAGE_KEY));
  assert.equal(saved.a1, false);

  // 主开关关闭时强制为 false 且不可切换
  const disabledBoot = { memoryMasterEnabled: false, memoryEnabled: true };
  assert.equal(getDraftMemoryEnabled('a1', disabledBoot, storage), false);
  assert.equal(toggleDraftMemoryEnabled('a1', disabledBoot, storage), false);

  // 损坏 storage / 抛错 storage 不崩溃
  const brokenStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
  };
  assert.equal(getDraftMemoryEnabled('a1', boot, brokenStorage), true);
  assert.equal(toggleDraftMemoryEnabled('a1', boot, brokenStorage), false);

  // 副标题格式化
  assert.equal(formatMemoryStatusLabel(true), '记忆开');
  assert.equal(formatMemoryStatusLabel(false), '记忆关');
  assert.equal(formatMemoryStatusLabel(null), '');

  // DOM 绑定 #homeMemoryHint
  const { doc } = createMockDom();
  const hint = doc.createElement('div');
  hint.id = 'homeMemoryHint';
  doc.body.appendChild(hint);

  let currentAgentId = 'a1';
  const hintFlashes = [];
  const ctrl = createSessionControls({
    api: async () => ({}),
    sendWs: () => true,
    getAgentId: () => currentAgentId,
    getBootstrap: () => boot,
    flash: (msg) => hintFlashes.push(msg),
    document: doc,
    storage,
  });
  ctrl.mount();
  assert.equal(hint.getAttribute('role'), 'button');
  assert.equal(hint.getAttribute('aria-pressed'), 'false');
  assert.equal(hint.textContent, '新 Chat 记忆：关闭');

  await hint.click();
  assert.equal(hint.getAttribute('aria-pressed'), 'true');
  assert.equal(hint.textContent, '新 Chat 记忆：开启');
  assert.equal(hintFlashes.length, 0, '点击切换首页记忆时不弹通知');

  // 键盘 Enter 切换
  hint.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(hint.getAttribute('aria-pressed'), 'false');
});

await t('createSessionControlsWiring 零耦合协调 /compact、事件路由与会话切换清理', async () => {
  const { doc } = createMockDom();
  const frames = [];
  const apiCalls = [];
  const storage = createMemoryStorage();

  const wiring = createSessionControlsWiring({
    api: async (pathname, init = {}) => {
      apiCalls.push({ pathname, init });
      if (pathname.startsWith('/api/session-permission-mode')) return { mode: 'auto', accessMode: 'operate' };
      if (pathname.startsWith('/api/pending-decisions')) return { decisions: [] };
      return { ok: true };
    },
    sendWs: (f) => { frames.push(f); return true; },
    getSession: () => ({ sessionId: 's-wire', path: '/p/s-wire' }),
    getAgentId: () => 'hana',
    getMemoryOn: () => true,
    getBootstrap: () => ({ memoryMasterEnabled: true, memoryEnabled: true }),
    document: doc,
    storage,
    dismissDelayMs: 0,
  });

  wiring.mount();
  assert.equal(wiring.tryHandleSlashCommand('普通消息'), false);
  assert.equal(wiring.tryHandleSlashCommand(' /compact '), true);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, 'compact');

  // 路由认领测试
  assert.equal(wiring.handleEvent({ type: 'text_delta', text: 'hi' }), false);
  assert.equal(wiring.handleEvent({ type: 'content_block', block: { type: 'text', text: 'hi' } }), false);
  assert.equal(wiring.handleEvent({
    type: 'content_block',
    block: { type: 'session_confirmation', confirmId: 'c1', kind: 'tool_action_approval', title: '确认' },
  }), true);
  assert.equal(wiring.approvals.pendingCount(), 1);

  // 切换会话清空旧会话遗留审批卡并同步新模式与待决列表
  wiring.onSessionOpened({ sessionId: 's-next', path: '/p/s-next' });
  assert.equal(wiring.approvals.pendingCount(), 0);
  await Promise.resolve();
  assert.equal(apiCalls.some((c) => c.pathname === '/api/plan-mode'), false);
  assert.ok(apiCalls.some((c) => c.pathname.startsWith('/api/session-permission-mode')));
  assert.ok(apiCalls.some((c) => c.pathname === '/api/pending-decisions?status=pending&sessionId=s-next'));

  wiring.dispose();
});

await t('竞态防护：快速切会话时 syncModes 不被旧请求跳过，且旧会话延迟回包不覆盖新会话', async () => {
  const { doc } = createMockDom();
  let currentSession = { sessionId: 'sA', path: '/p/A' };
  const deferred = [];

  const api = (pathname) => new Promise((resolve) => {
    deferred.push({ pathname, resolve });
  });

  const ctrl = createSessionControls({
    api,
    sendWs: () => true,
    getSession: () => currentSession,
    document: doc,
  });

  // 在会话 A 发起同步（session-permission-mode、session-service-tier）
  const pA = ctrl.syncModes();
  assert.equal(deferred.length, 2);

  // 立即切换到会话 B 并发起同步：不得因 loadingModes 被跳过
  currentSession = { sessionId: 'sB', path: '/p/B' };
  const pB = ctrl.syncModes();
  assert.equal(deferred.length, 4);
  assert.match(deferred[2].pathname, /\/api\/session-permission-mode\?sessionPath=%2Fp%2FB/);
  assert.match(deferred[3].pathname, /\/api\/session-service-tier\?sessionPath=%2Fp%2FB/);

  // 先让 B 返回，再让 A 迟到返回：最终状态必须保持 B 的值
  deferred[2].resolve({ mode: 'operate', accessMode: 'operate', defaultMode: 'auto' });
  deferred[3].resolve({ serviceTier: 'fast', serviceTiers: ['standard', 'fast'] });
  await pB;

  deferred[0].resolve({ mode: 'read_only', accessMode: 'read_only', defaultMode: 'read_only' });
  deferred[1].resolve({ serviceTier: 'standard', serviceTiers: ['standard', 'flex'] });
  await pA;

  const snap = ctrl.getState();
  assert.equal(snap.planEnabled, false);
  assert.equal(snap.permissionMode, 'operate');
  assert.equal(snap.accessMode, 'operate');
  assert.equal(snap.locked, false);
  assert.equal(snap.serviceTier, 'fast');
  assert.deepEqual(snap.serviceTiers, ['standard', 'fast']);
  assert.equal(snap.loadingModes, false);
});

await t('reset() 与切会话/登出复位：清理 compacting、指标、模式与在途 setPlanMode/setPermissionMode 写回', async () => {
  const { doc } = createMockDom();
  const anchorBtn = doc.createElement('button');
  anchorBtn.id = 'btnSessionControls';
  doc.body.appendChild(anchorBtn);

  let currentSession = { sessionId: 'sA', path: '/p/A' };
  const pendingWrites = [];

  const wiring = createSessionControlsWiring({
    api: (pathname, init = {}) => new Promise((resolve) => {
      if (init.method === 'POST') {
        pendingWrites.push({ pathname, resolve });
      } else {
        resolve({ mode: 'auto', accessMode: 'operate', decisions: [] });
      }
    }),
    sendWs: () => true,
    getSession: () => currentSession,
    document: doc,
    dismissDelayMs: 0,
  });
  wiring.mount();

  // 会话 A 触发压缩并在途修改 Permission 模式（注意单飞锁下分别发一笔后切换会话）
  assert.equal(wiring.triggerCompact(), true);
  assert.equal(anchorBtn.classList.contains('is-compacting'), true);
  wiring.handleEvent({
    type: 'compaction_result',
    sessionId: 'sA',
    status: 'succeeded',
    tokensBefore: 1000,
    tokensAfter: 300,
  });
  assert.equal(wiring.triggerCompact(), true); // 再次进入 compacting
  const pPerm = wiring.setPermissionMode('read_only');
  assert.equal(pendingWrites.length, 1);

  // 切换到会话 B：应立即复位 A 的 compacting 与指标，且丢弃 A 的在途 POST 写回
  currentSession = { sessionId: 'sB', path: '/p/B' };
  wiring.onSessionOpened(currentSession);

  let snap = wiring.controls.getState();
  assert.equal(snap.compacting, false);
  assert.equal(snap.tokensBefore, null);
  assert.equal(anchorBtn.classList.contains('is-compacting'), false);
  assert.equal(anchorBtn.classList.contains('is-plan-on'), false);

  pendingWrites[0].resolve({ ok: true, mode: 'read_only', accessMode: 'read_only' });
  assert.equal(await pPerm, false);

  snap = wiring.controls.getState();
  assert.equal(snap.planEnabled, false);
  assert.equal(snap.permissionMode, 'auto');

  // 登出 reset() 清理一切状态与按钮指示
  wiring.handleEvent({ type: 'plan_mode', enabled: true, mode: 'ask' });
  assert.equal(anchorBtn.classList.contains('is-plan-on'), true);
  wiring.reset();
  snap = wiring.controls.getState();
  assert.equal(snap.planEnabled, false);
  assert.equal(snap.permissionMode, 'auto');
  assert.equal(snap.compacting, false);
  assert.equal(anchorBtn.classList.contains('is-plan-on'), false);

  wiring.dispose();
});

await t('Code 会话在控制浮层明确显示不启用长期记忆', async () => {
  const { doc, byId } = createMockDom();
  const anchorBtn = doc.createElement('button');
  anchorBtn.id = 'btnSessionControls';
  doc.body.appendChild(anchorBtn);

  const ctrl = createSessionControls({
    api: async () => ({ mode: 'operate', accessMode: 'operate' }),
    sendWs: () => true,
    getSession: () => ({ sessionId: 'c1', path: '/p/code-1', namespace: 'code' }),
    getMemoryOn: () => false,
    document: doc,
  });
  ctrl.mount();
  await anchorBtn.click();

  const popoverRoot = byId.get('sessionControlsPopover');
  const badges = popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-memory-badge')).map((n) => n.textContent);
  const footTexts = popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-foot-note')).map((n) => n.textContent);
  assert.deepEqual(badges, ['Code 无记忆']);
  assert.equal(footTexts[0], 'Code 对话不启用长期记忆');
  ctrl.dispose();
});

await t('服务档位：拉取、标签映射渲染、切换提交、无档位隐藏与 404 静默容错', async () => {
  const { doc, byId } = createMockDom();
  const anchorBtn = doc.createElement('button');
  anchorBtn.id = 'btnSessionControls';
  doc.body.appendChild(anchorBtn);

  const flashes = [];
  const apiCalls = [];
  let tierResponse = { serviceTier: 'standard', serviceTiers: ['standard', 'fast', 'flex', 'custom_tier'] };
  let shouldRejectTier = false;

  const ctrl = createSessionControls({
    api: async (pathname, init = {}) => {
      apiCalls.push({ pathname, init });
      if (pathname.startsWith('/api/session-permission-mode') && !init.method) {
        return { mode: 'operate', accessMode: 'operate', defaultMode: 'auto' };
      }
      if (pathname.startsWith('/api/session-service-tier') && !init.method) {
        if (shouldRejectTier) throw new Error('404 Not Found');
        return tierResponse;
      }
      if (pathname === '/api/session-service-tier' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        return { ok: true, serviceTier: body.tier, serviceTiers: tierResponse.serviceTiers };
      }
      return {};
    },
    sendWs: () => true,
    getSession: () => ({ sessionId: 's-tier', path: '/ws/tier.jsonl' }),
    flash: (msg, opts) => flashes.push({ msg, opts }),
    document: doc,
  });
  ctrl.mount();

  await ctrl.syncModes();
  assert.equal(ctrl.getState().serviceTier, 'standard');
  assert.deepEqual(ctrl.getState().serviceTiers, ['standard', 'fast', 'flex', 'custom_tier']);

  await anchorBtn.click();
  const popoverRoot = byId.get('sessionControlsPopover');
  const tierBtns = popoverRoot.querySelectorAll((n) => Boolean(n.getAttribute?.('data-tier')));
  assert.deepEqual(
    tierBtns.map((b) => [b.getAttribute('data-tier'), b.textContent, b.getAttribute('aria-pressed')]),
    [
      ['standard', '标准', 'true'],
      ['fast', '极速', 'false'],
      ['flex', '弹性', 'false'],
      ['custom_tier', 'custom_tier', 'false'],
    ],
  );

  // 点击切换为 fast
  await tierBtns[1].click();
  const postTier = apiCalls.find((c) => c.pathname === '/api/session-service-tier' && c.init?.method === 'POST');
  assert.ok(postTier);
  assert.deepEqual(JSON.parse(postTier.init.body), { sessionPath: '/ws/tier.jsonl', tier: 'fast' });
  assert.equal(ctrl.getState().serviceTier, 'fast');
  assert.match(flashes.at(-1).msg, /极速/);

  // 无档位时隐藏服务档位区块
  tierResponse = { serviceTier: null, serviceTiers: null };
  await ctrl.syncModes();
  assert.equal(ctrl.getState().serviceTiers, null);
  assert.equal(popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-tier-section')).length, 0);

  // GET 404 时静默容错，不影响 Plan/Permission 同步
  shouldRejectTier = true;
  await ctrl.syncModes();
  assert.equal(ctrl.getState().serviceTiers, null);
  assert.equal(ctrl.getState().permissionMode, 'operate');

  ctrl.dispose();
});

await t('服务档位竞态防护：切会话/reset() 丢弃在途 POST 写回', async () => {
  const { doc } = createMockDom();
  let currentSession = { sessionId: 'sA', path: '/p/A' };
  const pendingPosts = [];

  const ctrl = createSessionControls({
    api: (pathname, init = {}) => new Promise((resolve) => {
      if (init.method === 'POST') {
        pendingPosts.push({ pathname, resolve });
      } else {
        resolve({ enabled: false, mode: 'auto', accessMode: 'operate', locked: false });
      }
    }),
    sendWs: () => true,
    getSession: () => currentSession,
    document: doc,
  });

  const pSave = ctrl.setServiceTier('fast');
  assert.equal(pendingPosts.length, 1);
  assert.equal(ctrl.getState().savingTier, true);

  // 切会话并 reset()
  currentSession = { sessionId: 'sB', path: '/p/B' };
  ctrl.reset();
  assert.equal(ctrl.getState().savingTier, false);
  assert.equal(ctrl.getState().serviceTier, null);

  // A 的延迟写回返回必须被丢弃
  pendingPosts[0].resolve({ ok: true, serviceTier: 'fast', serviceTiers: ['standard', 'fast'] });
  assert.equal(await pSave, false);
  assert.equal(ctrl.getState().serviceTier, null);
  assert.equal(ctrl.getState().serviceTiers, null);
  ctrl.dispose();
});

await t('triggerSlash、slash_result 消费与 tryHandleSlashCommand 扩展', () => {
  const { doc } = createMockDom();
  const frames = [];
  const flashes = [];
  let activeSession = null;
  let wsReady = true;

  const wiring = createSessionControlsWiring({
    api: async () => ({}),
    sendWs: (f) => {
      if (!wsReady) return false;
      frames.push(f);
      return true;
    },
    getSession: () => activeSession,
    flash: (msg, opts) => flashes.push({ msg, opts }),
    isKnownSlashCommand: (text) => /^\/(help|status|model)\b/.test(text.trim()),
    document: doc,
  });

  // 无会话时阻止发送斜杠命令
  assert.equal(wiring.controls.triggerSlash('/status'), false);
  assert.equal(frames.length, 0);
  assert.match(flashes.at(-1).msg, /打开一个会话/);

  // 离线提示
  activeSession = { sessionId: 's1', path: '/p/s1' };
  wsReady = false;
  assert.equal(wiring.controls.triggerSlash('/status'), false);
  assert.match(flashes.at(-1).msg, /连接未就绪/);

  // 正常拦截 /compact 与已知斜杠命令，未知命令返回 false
  wsReady = true;
  assert.equal(wiring.tryHandleSlashCommand('普通文本'), false);
  assert.equal(wiring.tryHandleSlashCommand('/unknown'), false);
  assert.equal(wiring.tryHandleSlashCommand(' /compact '), true);
  assert.equal(wiring.tryHandleSlashCommand('  /status --all  '), true);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].type, 'compact');
  assert.deepEqual(frames[1], {
    type: 'slash',
    sessionId: 's1',
    sessionPath: '/p/s1',
    text: '/status --all',
  });

  // slash_result 事件消费与会话匹配
  const flashCountBefore = flashes.length;
  assert.equal(wiring.handleEvent({
    type: 'slash_result',
    sessionPath: '/p/other',
    text: '不该显示',
    level: 'success',
  }), true);
  assert.equal(flashes.length, flashCountBefore);

  assert.equal(wiring.handleEvent({
    type: 'slash_result',
    sessionPath: '/p/s1',
    text: '   ',
    level: 'info',
  }), true);
  assert.equal(flashes.length, flashCountBefore);

  assert.equal(wiring.handleEvent({
    type: 'slash_result',
    sessionPath: '/p/s1',
    text: '状态正常',
    level: 'success',
  }), true);
  assert.deepEqual(flashes.at(-1), { msg: '状态正常', opts: { level: 'info' } });

  assert.equal(wiring.handleEvent({
    type: 'slash_result',
    sessionPath: '/p/s1',
    text: '命令执行失败',
    level: 'error',
  }), true);
  assert.deepEqual(flashes.at(-1), { msg: '命令执行失败', opts: { level: 'error' } });

  // 未注入 isKnownSlashCommand 时仅拦截 /compact
  const defaultWiring = createSessionControlsWiring({
    api: async () => ({}),
    sendWs: (f) => { frames.push(f); return true; },
    getSession: () => activeSession,
    document: doc,
  });
  assert.equal(defaultWiring.tryHandleSlashCommand('/status'), false);
  assert.equal(defaultWiring.tryHandleSlashCommand('/compact'), true);

  wiring.dispose();
  defaultWiring.dispose();
});

/* ------------------------------------------------------------------ */
/* 上下文用量实数（1.6.30-beta：tokens / contextWindow + ~ 估算标记）      */
/* ------------------------------------------------------------------ */

await t('formatTokenCount：千位以下原样，k/M 去尾零', () => {
  assert.equal(formatTokenCount(0), '0');
  assert.equal(formatTokenCount(850), '850');
  assert.equal(formatTokenCount(999), '999');
  assert.equal(formatTokenCount(1000), '1k');
  assert.equal(formatTokenCount(18234), '18.2k');
  assert.equal(formatTokenCount(200000), '200k');
  assert.equal(formatTokenCount(1000000), '1M');
  assert.equal(formatTokenCount(1250000), '1.25M');
  assert.equal(formatTokenCount(null), '');
  assert.equal(formatTokenCount(undefined), '');
  assert.equal(formatTokenCount(Number.NaN), '');
  assert.equal(formatTokenCount(-1), '');
  assert.equal(formatTokenCount('18234'), '');
});

await t('formatContextUsageSummary：精确值 / ~ 估算 / 只有百分比 / 只有 tokens / 全空', () => {
  assert.equal(
    formatContextUsageSummary({ tokens: 18234, contextWindow: 200000, percent: 9.1 }),
    '18.2k / 200k · 9%',
  );
  assert.equal(
    formatContextUsageSummary({ tokens: 18234, contextWindow: 200000, percent: 9.1, contextWindowEstimated: true }),
    '18.2k / ~200k · 9%',
  );
  assert.equal(formatContextUsageSummary({ tokens: 5000, contextWindow: 100000 }), '5k / 100k');
  assert.equal(formatContextUsageSummary({ percent: 42.6 }), '43%');
  assert.equal(formatContextUsageSummary({ tokens: 850 }), '850 tokens');
  assert.equal(formatContextUsageSummary({}), '');
  assert.equal(formatContextUsageSummary(), '');
  // 窗口未知（0 / null）时不能拼出「/ 0」
  assert.equal(formatContextUsageSummary({ tokens: 1000, contextWindow: 0, percent: 0 }), '0%');
  assert.equal(formatContextUsageSummary({ tokens: 1000, contextWindow: null }), '1k tokens');
});

function makeUsageControls({ session = { sessionId: 'sess-u', path: '/p/u.jsonl' } } = {}) {
  const { doc, byId } = createMockDom();
  const anchorBtn = doc.createElement('button');
  anchorBtn.id = 'btnSessionControls';
  doc.body.appendChild(anchorBtn);

  const ctrl = createSessionControls({
    api: async (pathname) => {
      if (pathname.startsWith('/api/session-permission-mode')) {
        return { mode: 'operate', accessMode: 'operate', defaultMode: 'auto' };
      }
      return {};
    },
    sendWs: () => true,
    getSession: () => session,
    document: doc,
  });
  ctrl.mount();
  return { ctrl, doc, byId, anchorBtn };
}

await t('context_usage：只接受当前会话，跨会话事件被忽略', () => {
  const { ctrl } = makeUsageControls();

  assert.equal(ctrl.handleEvent({
    type: 'context_usage',
    sessionPath: '/p/u.jsonl',
    tokens: 18234,
    contextWindow: 200000,
    percent: 9.1,
  }), true);
  assert.equal(ctrl.getState().contextTokens, 18234);
  assert.equal(ctrl.getState().contextWindow, 200000);
  assert.equal(ctrl.getState().contextPercent, 9);

  // 别的会话：不能污染当前用量
  ctrl.handleEvent({
    type: 'context_usage',
    sessionPath: '/p/other.jsonl',
    tokens: 99999,
    contextWindow: 1000,
    percent: 88,
  });
  assert.equal(ctrl.getState().contextTokens, 18234, '跨会话事件不得改当前 tokens');
  assert.equal(ctrl.getState().contextPercent, 9, '跨会话事件不得改当前百分比');

  // null 是「未知」，要能清空成 null，而不是留旧值
  ctrl.handleEvent({ type: 'context_usage', sessionPath: '/p/u.jsonl', tokens: null, percent: null });
  assert.equal(ctrl.getState().contextTokens, null);
  assert.equal(ctrl.getState().contextPercent, null);
  ctrl.dispose();
});

await t('context_usage：contextWindowEstimated 跟随窗口取值，窗口清空后回到 false', () => {
  const { ctrl } = makeUsageControls();
  ctrl.handleEvent({
    type: 'context_usage',
    sessionPath: '/p/u.jsonl',
    tokens: 1000,
    contextWindow: 200000,
    contextWindowEstimated: true,
    percent: 1,
  });
  assert.equal(ctrl.getState().contextWindowEstimated, true);

  ctrl.handleEvent({
    type: 'context_usage',
    sessionPath: '/p/u.jsonl',
    tokens: 1000,
    contextWindow: 200000,
    percent: 1,
  });
  assert.equal(ctrl.getState().contextWindowEstimated, false, '缺字段就是精确值');

  ctrl.handleEvent({ type: 'context_usage', sessionPath: '/p/u.jsonl', contextWindow: null });
  assert.equal(ctrl.getState().contextWindowEstimated, false);
  ctrl.dispose();
});

await t('reset()：切换会话清空上下文用量与估算标记', () => {
  const { ctrl } = makeUsageControls();
  ctrl.handleEvent({
    type: 'context_usage',
    sessionPath: '/p/u.jsonl',
    tokens: 18234,
    contextWindow: 200000,
    contextWindowEstimated: true,
    percent: 9,
  });
  ctrl.reset();
  assert.equal(ctrl.getState().contextTokens, null);
  assert.equal(ctrl.getState().contextWindow, null);
  assert.equal(ctrl.getState().contextPercent, null);
  assert.equal(ctrl.getState().contextWindowEstimated, false);
  ctrl.dispose();
});

await t('浮层：有用量时渲染 .sc-context-box 与实数，无用量时不渲染假 0 / 0', async () => {
  const { ctrl, byId, anchorBtn } = makeUsageControls();

  // 没有用量：不渲染用量块
  await anchorBtn.click();
  const popoverRoot = byId.get('sessionControlsPopover');
  assert.equal(
    popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-context-box')).length,
    0,
    '没有用量时不能凭空画一个 0 / 0',
  );
  ctrl.close();

  ctrl.handleEvent({
    type: 'context_usage',
    sessionPath: '/p/u.jsonl',
    tokens: 18234,
    contextWindow: 200000,
    percent: 9,
  });
  await anchorBtn.click();

  const boxes = popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-context-box'));
  assert.equal(boxes.length, 1);
  const values = popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-context-value'));
  assert.equal(values[0].textContent, '18.2k / 200k · 9%');
  const fills = popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-context-fill'));
  assert.equal(fills.length, 1);
  assert.equal(fills[0].style.width, '9%');
  assert.equal(boxes[0].getAttribute('data-estimated'), 'false');

  // 估算窗口：值里要有 ~
  ctrl.handleEvent({
    type: 'context_usage',
    sessionPath: '/p/u.jsonl',
    tokens: 18234,
    contextWindow: 200000,
    contextWindowEstimated: true,
    percent: 9,
  });
  const estimatedBoxes = popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-context-box'));
  const estimatedValues = popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-context-value'));
  assert.equal(estimatedValues[0].textContent, '18.2k / ~200k · 9%');
  assert.equal(estimatedBoxes[0].getAttribute('data-estimated'), 'true');
  assert.equal(estimatedValues[0].getAttribute('title'), '模型上下文窗口为估算值');
  ctrl.dispose();
});

await t('浮层：用量进度条阈值配色（<80 accent / 80~91 warn / >=92 high）', async () => {
  const { ctrl, byId, anchorBtn } = makeUsageControls();
  await anchorBtn.click();
  const popoverRoot = byId.get('sessionControlsPopover');
  const fillNow = () => popoverRoot.querySelectorAll((n) => n.classList?.contains('sc-context-fill'))[0];

  ctrl.handleEvent({ type: 'context_usage', sessionPath: '/p/u.jsonl', tokens: 50000, contextWindow: 200000, percent: 25 });
  let bar = fillNow();
  assert.equal(bar.classList.contains('is-warn'), false);
  assert.equal(bar.classList.contains('is-high'), false);

  ctrl.handleEvent({ type: 'context_usage', sessionPath: '/p/u.jsonl', tokens: 170000, contextWindow: 200000, percent: 85 });
  bar = fillNow();
  assert.equal(bar.classList.contains('is-warn'), true);
  assert.equal(bar.classList.contains('is-high'), false);

  ctrl.handleEvent({ type: 'context_usage', sessionPath: '/p/u.jsonl', tokens: 190000, contextWindow: 200000, percent: 96 });
  bar = fillNow();
  assert.equal(bar.classList.contains('is-warn'), false);
  assert.equal(bar.classList.contains('is-high'), true);
  assert.equal(bar.style.width, '96%');

  // 只有 tokens / contextWindow（没有 percent）时用比例兜底，且钳到 [0,100]
  ctrl.handleEvent({ type: 'context_usage', sessionPath: '/p/u.jsonl', tokens: 100000, contextWindow: 100000, percent: null });
  bar = fillNow();
  assert.equal(bar.style.width, '100%');
  ctrl.dispose();
});

await t('compaction_lifecycle_end：同步 contextTokens 与百分比', () => {
  const { ctrl } = makeUsageControls();
  ctrl.handleEvent({
    type: 'compaction_lifecycle_end',
    sessionPath: '/p/u.jsonl',
    tokens: 6200,
    contextWindow: 200000,
    percent: 3.1,
  });
  assert.equal(ctrl.getState().contextTokens, 6200);
  assert.equal(ctrl.getState().contextPercent, 3);
  assert.equal(ctrl.getState().contextWindow, 200000);
  ctrl.dispose();
});

console.log(`\nsession_controls tests: pass=${bad === 0 ? 'yes' : 'no'}${bad ? ` failing=${bad}` : ''}`);
if (bad > 0) process.exitCode = 1;
