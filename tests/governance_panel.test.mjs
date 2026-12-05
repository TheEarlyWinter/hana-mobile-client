/* tests/governance_panel.test.mjs
 *
 * web/governance-panel.js 单元测试与交互契约测试。
 * 覆盖：
 * 1. 参数校验与纯格式化助手；
 * 2. 默认折叠 + 首次展开懒加载（Promise.allSettled）；
 * 3. renderInto 重渲保持展开态、子标签、筛选条件与未保存规则草稿；
 * 4. 默认新会话权限 PUT、单飞防连点与失败回滚 + flash；
 * 5. 审批规则新增 / 编辑 / 删除（confirmAction 与无注入时的内联二次确认）；
 * 6. 已授权限展示与撤销（确认后 DELETE）；
 * 7. 审批审计只读列表渲染；
 * 8. 媒体生成任务筛选与失败/中止任务重试（POST retry 后刷新）；
 * 9. reset() 代次竞态隔离（在途响应晚到不回写）与 close() 收起退焦；
 * 10. 单接口 503/403 部分失败隔离与可读错误兜底。
 */

import assert from 'node:assert/strict';
import {
  createGovernancePanel,
  extractApiError,
  formatAuditRisk,
  formatMediaStatus,
  formatMediaType,
  formatPermissionMode,
  formatRuleEffect,
  formatSubject,
  formatTimestamp,
  isMediaTaskRetryable,
} from '../web/governance-panel.js';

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

const flush = async (times = 8) => {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
};

function deferred() {
  /** @type {(value: any) => void} */
  let resolve;
  /** @type {(reason?: any) => void} */
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockDocument() {
  let activeElement = null;

  function createMockElement(tag, cls = '') {
    const listeners = new Map();
    const children = [];
    const classListSet = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    const attributes = new Map();
    const styleMap = new Map();

    const el = {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      children,
      attributes,
      dataset: {},
      parentNode: null,
      hidden: false,
      disabled: false,
      value: '',
      style: {
        setProperty(k, v) { styleMap.set(k, String(v)); },
        getPropertyValue(k) { return styleMap.get(k) || ''; },
      },
      get className() {
        return Array.from(classListSet).join(' ');
      },
      set className(val) {
        classListSet.clear();
        if (val) val.split(/\s+/).filter(Boolean).forEach((c) => classListSet.add(c));
      },
      classList: {
        add: (...args) => args.forEach((c) => classListSet.add(c)),
        remove: (...args) => args.forEach((c) => classListSet.delete(c)),
        contains: (c) => classListSet.has(c),
        toggle: (c, force) => {
          if (force === true) classListSet.add(c);
          else if (force === false) classListSet.delete(c);
          else if (classListSet.has(c)) classListSet.delete(c);
          else classListSet.add(c);
        },
      },
      _text: '',
      get textContent() {
        if (children.length > 0) return children.map((c) => c.textContent).join('');
        return this._text;
      },
      set textContent(val) {
        this._text = String(val == null ? '' : val);
        children.length = 0;
      },
      _html: '',
      get innerHTML() {
        return this._html;
      },
      set innerHTML(val) {
        this._html = String(val == null ? '' : val);
        if (val === '') {
          children.length = 0;
          this._text = '';
        }
      },
      appendChild(child) {
        child.parentNode = this;
        children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx !== -1) {
          children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      contains(target) {
        if (!target) return false;
        if (target === this) return true;
        return children.some((child) => child.contains(target));
      },
      focus() {
        activeElement = this;
      },
      blur() {
        this.blurCount = (this.blurCount || 0) + 1;
        if (activeElement === this) activeElement = null;
      },
      blurCount: 0,
      addEventListener(type, fn, options = {}) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push({ fn, once: !!options.once });
      },
      removeEventListener(type, fn) {
        if (!listeners.has(type)) return;
        const list = listeners.get(type);
        const idx = list.findIndex((item) => item.fn === fn);
        if (idx !== -1) list.splice(idx, 1);
      },
      dispatchEvent(event) {
        const type = typeof event === 'string' ? event : event.type;
        const list = listeners.get(type) ? [...listeners.get(type)] : [];
        for (const item of list) {
          item.fn.call(
            this,
            typeof event === 'string'
              ? { type, target: this, currentTarget: this, preventDefault() {} }
              : { target: this, currentTarget: this, preventDefault() {}, ...event },
          );
          if (item.once) this.removeEventListener(type, item.fn);
        }
      },
      setAttribute(k, v) {
        attributes.set(k, String(v));
        if (k.startsWith('data-')) {
          const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[key] = String(v);
        }
      },
      getAttribute(k) { return attributes.get(k) || null; },
      hasAttribute(k) { return attributes.has(k); },
      removeAttribute(k) {
        attributes.delete(k);
        if (k.startsWith('data-')) {
          const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          delete this.dataset[key];
        }
      },
      click() {
        if (this.disabled) return;
        this.dispatchEvent({ type: 'click' });
      },
      querySelector(sel) {
        return findFirst(this, sel);
      },
      querySelectorAll(sel) {
        const res = [];
        findAll(this, sel, res);
        return res;
      },
    };
    return el;
  }

  function matchesPart(node, sel) {
    if (!node || node.nodeType !== 1) return false;
    let rest = sel.trim();
    if (!rest) return false;
    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
      if (node.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
    let attrMatch;
    while ((attrMatch = attrRe.exec(rest)) !== null) {
      const attr = attrMatch[1];
      const val = attrMatch[2];
      if (val !== undefined) {
        if (node.getAttribute(attr) !== val) return false;
      } else if (!node.hasAttribute(attr)) {
        return false;
      }
    }
    rest = rest.replace(attrRe, '');
    if (rest) {
      const classes = rest.split('.').filter(Boolean);
      if (!classes.every((c) => node.classList.contains(c))) return false;
    }
    return true;
  }

  function hasAncestorMatching(node, parts, idx) {
    if (idx < 0) return true;
    let cur = node.parentNode;
    while (cur) {
      if (matchesPart(cur, parts[idx])) {
        return hasAncestorMatching(cur, parts, idx - 1);
      }
      cur = cur.parentNode;
    }
    return false;
  }

  function matches(node, sel) {
    const parts = sel.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    const last = parts[parts.length - 1];
    if (!matchesPart(node, last)) return false;
    return hasAncestorMatching(node, parts, parts.length - 2);
  }

  function findFirst(parent, sel) {
    for (const child of parent.children) {
      if (matches(child, sel)) return child;
      const found = findFirst(child, sel);
      if (found) return found;
    }
    return null;
  }

  function findAll(parent, sel, res) {
    for (const child of parent.children) {
      if (matches(child, sel)) res.push(child);
      findAll(child, sel, res);
    }
  }

  const documentElement = createMockElement('html');
  const body = createMockElement('body');
  documentElement.appendChild(body);

  return {
    documentElement,
    body,
    get activeElement() {
      return activeElement;
    },
    createElement: (tag) => createMockElement(tag),
  };
}

function createMockApi(routes = {}) {
  const calls = [];
  async function api(pathname, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const parsedBody = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ pathname, method, body: parsedBody, rawInit: init });
    const key = `${method} ${pathname}`;
    const handler = routes[key] || routes[pathname];
    if (!handler) {
      throw new Error(`Unexpected API call: ${key}`);
    }
    if (typeof handler === 'function') {
      return handler({ pathname, method, body: parsedBody, init });
    }
    return handler;
  }
  return { api, calls };
}

function defaultRoutes(overrides = {}) {
  return {
    'GET /api/preferences/session-permission-default': { permissionMode: 'ask' },
    'GET /api/approval-rules': {
      rules: [
        { ruleId: 'r1', text: '允许读取项目 README', effect: 'auto_allow', createdAt: '2026-11-18T08:00:00Z' },
        { ruleId: 'r2', text: '删除工作区文件前先确认', effect: 'ask_first', createdAt: '2026-11-18T08:10:00Z' },
      ],
    },
    'GET /api/permissions': {
      permissions: [
        {
          recordId: 'p1',
          subject: 'app:com.hana.notes',
          capability: 'fs.read',
          decision: 'allow',
          tier: 'session',
          decidedAt: '2026-11-18T07:30:00Z',
        },
      ],
    },
    'GET /api/approval-audit': {
      audits: [
        {
          auditId: 'a1',
          decidedAt: '2026-11-18T07:45:00Z',
          decidedBy: 'user',
          reason: '用户手动放行脚本运行',
          risk: 'high',
          action: 'allow',
          kind: 'shell.exec',
          requestSummary: 'npm run build',
          reasonCode: 'USER_APPROVED',
        },
      ],
    },
    'GET /api/media/tasks': {
      tasks: [
        {
          taskId: 'm1',
          status: 'completed',
          type: 'image',
          prompt: 'warm paper illustration of a quiet desk',
          createdAt: '2026-11-18T07:00:00Z',
          filename: 'desk.png',
          modelId: 'flux-1',
        },
        {
          taskId: 'm2',
          status: 'failed',
          type: 'video',
          prompt: 'looping rain on window pane with soft lantern glow',
          error: '上游算力超时',
          failCode: 'TIMEOUT',
          createdAt: '2026-11-18T07:15:00Z',
        },
      ],
    },
    ...overrides,
  };
}

// ---------------- 测试用例 ----------------

await t('构造校验与纯格式化助手输出稳定', async () => {
  assert.throws(() => createGovernancePanel({}), TypeError);
  assert.equal(formatPermissionMode('auto'), '自动');
  assert.equal(formatPermissionMode('read_only'), '只读');
  assert.equal(formatRuleEffect('auto_allow'), '自动放行');
  assert.equal(formatRuleEffect('ask_first'), '先询问');
  assert.equal(formatSubject('app:vscode'), 'app:vscode');
  assert.equal(formatSubject({ kind: 'app', id: 'notes' }), 'app:notes');
  assert.equal(formatSubject(null), '未知主体');
  assert.match(formatTimestamp('2026-11-18T08:00:00Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(formatAuditRisk('high').label, '高风险');
  assert.equal(formatMediaType('videos'), '视频');
  assert.equal(formatMediaStatus('aborted').label, '已中止');
  assert.equal(isMediaTaskRetryable('failed'), true);
  assert.equal(isMediaTaskRetryable('error'), true);
  assert.equal(isMediaTaskRetryable('aborted'), true);
  assert.equal(isMediaTaskRetryable('completed'), false);
  const err503 = Object.assign(new Error('503 Service Unavailable'), {
    status: 503,
    body: { error: 'Approval rules disabled', code: 'RULES_DISABLED' },
  });
  assert.equal(extractApiError(err503), 'Approval rules disabled (RULES_DISABLED)');
});

await t('默认折叠不发请求；点击展开才懒加载治理 4 接口与媒体任务接口', async () => {
  const doc = createMockDocument();
  const container = doc.createElement('div');
  const { api, calls } = createMockApi(defaultRoutes());
  const panel = createGovernancePanel({ api, document: doc });

  panel.renderInto(container);
  assert.equal(calls.length, 0, '挂载时默认折叠，不应提前请求');

  const secSummary = container.querySelector('.governance-security-summary');
  const secBody = container.querySelector('.governance-security-body');
  const mediaSummary = container.querySelector('.governance-media-summary');
  const mediaBody = container.querySelector('.governance-media-body');

  assert.equal(secSummary.getAttribute('aria-expanded'), 'false');
  assert.equal(secBody.hidden, true);
  assert.equal(mediaSummary.getAttribute('aria-expanded'), 'false');
  assert.equal(mediaBody.hidden, true);

  // 展开「权限策略与审批」
  secSummary.click();
  await flush();
  assert.equal(secSummary.getAttribute('aria-expanded'), 'true');
  assert.equal(secBody.hidden, false);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.pathname}`).sort(),
    [
      'GET /api/approval-audit',
      'GET /api/approval-rules',
      'GET /api/permissions',
      'GET /api/preferences/session-permission-default',
    ],
  );

  // 再次折叠、展开不重复发全量请求
  secSummary.click();
  secSummary.click();
  await flush();
  assert.equal(calls.length, 4);

  // 展开「媒体生成任务」
  mediaSummary.click();
  await flush();
  assert.equal(mediaSummary.getAttribute('aria-expanded'), 'true');
  assert.equal(mediaBody.hidden, false);
  assert.equal(calls.length, 5);
  assert.equal(calls[4].pathname, '/api/media/tasks');
});

await t('跨 settingsView.render() 重渲保持展开态、子标签、筛选条件与未保存草稿', async () => {
  const doc = createMockDocument();
  const container = doc.createElement('div');
  const { api } = createMockApi(defaultRoutes({
    'GET /api/media/tasks?filter=videos': {
      tasks: [{ taskId: 'm2', status: 'failed', type: 'video', prompt: 'rain' }],
    },
  }));
  const panel = createGovernancePanel({ api, document: doc });
  panel.renderInto(container);

  // 展开安全区并输入未保存规则草稿
  container.querySelector('.governance-security-summary').click();
  await flush();
  const input = container.querySelector('.governance-rule-input');
  input.value = '未提交的草稿规则';
  input.dispatchEvent('input');
  container.querySelector('.governance-effect-btn[data-effect="auto_allow"]').click();

  // 展开媒体区并选 videos 筛选
  container.querySelector('.governance-media-summary').click();
  await flush();
  container.querySelector('.governance-filter-btn[data-filter="videos"]').click();
  await flush();

  // 模拟 settingsView.render() 清空宿主容器后再次调用 renderInto(container)
  container.innerHTML = '';
  panel.renderInto(container);

  assert.equal(container.querySelector('.governance-security-summary').getAttribute('aria-expanded'), 'true');
  assert.equal(container.querySelector('.governance-media-summary').getAttribute('aria-expanded'), 'true');
  assert.equal(container.querySelector('.governance-rule-input').value, '未提交的草稿规则');
  assert.ok(container.querySelector('.governance-effect-btn[data-effect="auto_allow"]').classList.contains('active'));
  assert.ok(container.querySelector('.governance-filter-btn[data-filter="videos"]').classList.contains('active'));

  // 切到权限子标签后再原地重渲（不清空 container），不应重复追加分区
  container.querySelector('.governance-tab-btn[data-tab="permissions"]').click();
  panel.renderInto(container);
  assert.equal(container.querySelectorAll('.governance-section').length, 2);
  assert.equal(container.querySelector('.governance-tab-panel').getAttribute('data-active-tab'), 'permissions');
});

await t('默认新会话权限：PUT 切换、单飞防连点与失败回滚并 flash', async () => {
  const doc = createMockDocument();
  const container = doc.createElement('div');
  const flashes = [];
  const putGate = deferred();
  let putShouldFail = false;

  const { api, calls } = createMockApi(defaultRoutes({
    'PUT /api/preferences/session-permission-default': ({ body }) => {
      if (putShouldFail) return Promise.reject(new Error('500 Write failed'));
      return putGate.promise.then(() => ({ ok: true, permissionMode: body.permissionMode }));
    },
  }));
  const panel = createGovernancePanel({
    api,
    document: doc,
    flash: (m) => flashes.push(m),
  });
  panel.renderInto(container);
  container.querySelector('.governance-security-summary').click();
  await flush();

  const askBtn = container.querySelector('.governance-perm-btn[data-permission-mode="ask"]');
  const autoBtn = container.querySelector('.governance-perm-btn[data-permission-mode="auto"]');
  assert.ok(askBtn.classList.contains('active'));

  // 点击 auto 发起单飞请求
  autoBtn.click();
  const putCallsBefore = calls.filter((c) => c.method === 'PUT').length;
  assert.equal(putCallsBefore, 1);
  assert.equal(calls.find((c) => c.method === 'PUT').body.permissionMode, 'auto');

  // 在途时按钮被禁用，再次点击 operate 不应发第二个 PUT
  const operateBtn = container.querySelector('.governance-perm-btn[data-permission-mode="operate"]');
  assert.equal(operateBtn.disabled, true);
  operateBtn.click();
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);

  putGate.resolve(null);
  await flush();
  assert.ok(container.querySelector('.governance-perm-btn[data-permission-mode="auto"]').classList.contains('active'));

  // 失败回滚与 flash
  putShouldFail = true;
  container.querySelector('.governance-perm-btn[data-permission-mode="read_only"]').click();
  await flush();
  assert.ok(container.querySelector('.governance-perm-btn[data-permission-mode="auto"]').classList.contains('active'));
  assert.equal(flashes.length, 1);
  assert.match(flashes[0], /Write failed/);
});

await t('审批规则：新增、编辑保存、confirmAction 确认删除与无注入内联二次确认', async () => {
  const doc = createMockDocument();
  const container = doc.createElement('div');
  const flashes = [];
  const confirmCalls = [];
  let confirmAnswer = true;

  const { api, calls } = createMockApi(defaultRoutes({
    'POST /api/approval-rules': ({ body }) => ({
      rule: { ruleId: 'r3', text: body.text, effect: body.effect, createdAt: '2026-11-18T09:00:00Z' },
    }),
    'PUT /api/approval-rules/r1': ({ body }) => ({
      rule: { ruleId: 'r1', text: body.text, effect: body.effect, createdAt: '2026-11-18T08:00:00Z' },
    }),
    'DELETE /api/approval-rules/r2': () => ({ ok: true }),
    'DELETE /api/approval-rules/r3': () => ({ ok: true }),
  }));

  const panel = createGovernancePanel({
    api,
    document: doc,
    flash: (m) => flashes.push(m),
    confirmAction: async (opts) => {
      confirmCalls.push(opts);
      return confirmAnswer;
    },
  });
  panel.renderInto(container);
  container.querySelector('.governance-security-summary').click();
  await flush();

  // 空描述点击添加：提示而不发请求
  container.querySelector('.governance-rule-add-btn').click();
  assert.equal(flashes.length, 1);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);

  // 新增规则
  const input = container.querySelector('.governance-rule-input');
  input.value = '允许列出目录';
  input.dispatchEvent('input');
  container.querySelector('.governance-effect-btn[data-effect="auto_allow"]').click();
  container.querySelector('.governance-rule-add-btn').click();
  await flush();
  assert.equal(container.querySelectorAll('.governance-rule-item').length, 3);
  assert.equal(container.querySelector('.governance-rule-input').value, '');

  // 编辑 r1 并保存
  const r1 = container.querySelector('.governance-rule-item[data-rule-id="r1"]');
  r1.querySelector('.governance-rule-edit-btn').click();
  const editInput = container.querySelector('.governance-rule-edit-input');
  editInput.value = '仅允许读取只读文档';
  editInput.dispatchEvent('input');
  container.querySelector('.governance-edit-effect-btn[data-effect="ask_first"]').click();
  container.querySelector('.governance-rule-save-btn').click();
  await flush();
  const putCall = calls.find((c) => c.method === 'PUT' && c.pathname === '/api/approval-rules/r1');
  assert.deepEqual(putCall.body, { text: '仅允许读取只读文档', effect: 'ask_first' });
  assert.match(container.querySelector('.governance-rule-item[data-rule-id="r1"]').textContent, /仅允许读取只读文档/);

  // 取消确认时不删除
  confirmAnswer = false;
  container.querySelector('.governance-rule-item[data-rule-id="r2"] .governance-rule-delete-btn').click();
  await flush();
  assert.equal(confirmCalls.length, 1);
  assert.equal(container.querySelectorAll('.governance-rule-item').length, 3);

  // 允许确认后删除 r2
  confirmAnswer = true;
  container.querySelector('.governance-rule-item[data-rule-id="r2"] .governance-rule-delete-btn').click();
  await flush();
  assert.equal(container.querySelectorAll('.governance-rule-item').length, 2);
  assert.equal(container.querySelector('.governance-rule-item[data-rule-id="r2"]'), null);

  // 无 confirmAction 时走内联二次确认
  const doc2 = createMockDocument();
  const c2 = doc2.createElement('div');
  const { api: api2, calls: calls2 } = createMockApi(defaultRoutes({
    'DELETE /api/approval-rules/r1': () => ({ ok: true }),
  }));
  const panel2 = createGovernancePanel({ api: api2, document: doc2 });
  panel2.renderInto(c2);
  c2.querySelector('.governance-security-summary').click();
  await flush();
  c2.querySelector('.governance-rule-item[data-rule-id="r1"] .governance-rule-delete-btn').click();
  assert.equal(calls2.filter((c) => c.method === 'DELETE').length, 0);
  c2.querySelector('.governance-rule-item[data-rule-id="r1"] .governance-rule-confirm-delete-btn').click();
  await flush();
  assert.equal(calls2.filter((c) => c.method === 'DELETE').length, 1);
  assert.equal(c2.querySelector('.governance-rule-item[data-rule-id="r1"]'), null);
});

await t('已授权限撤销（带确认）与审批审计只读展示', async () => {
  const doc = createMockDocument();
  const container = doc.createElement('div');
  const confirmCalls = [];
  const { api, calls } = createMockApi(defaultRoutes({
    'DELETE /api/permissions/p1': () => ({ ok: true }),
  }));
  const panel = createGovernancePanel({
    api,
    document: doc,
    confirmAction: async (opts) => {
      confirmCalls.push(opts);
      return true;
    },
  });
  panel.renderInto(container);
  container.querySelector('.governance-security-summary').click();
  await flush();

  // 切到「审批审计」
  container.querySelector('.governance-tab-btn[data-tab="audit"]').click();
  const auditCard = container.querySelector('.governance-audit-item[data-audit-id="a1"]');
  assert.ok(auditCard);
  assert.match(auditCard.textContent, /allow · shell\.exec/);
  assert.match(auditCard.textContent, /高风险/);
  assert.match(auditCard.textContent, /npm run build/);
  assert.match(auditCard.textContent, /用户手动放行脚本运行/);
  assert.match(auditCard.textContent, /决定者：user/);

  // 切到「已授权限」并撤销 p1
  container.querySelector('.governance-tab-btn[data-tab="permissions"]').click();
  const permCard = container.querySelector('.governance-permission-item[data-record-id="p1"]');
  assert.ok(permCard);
  assert.match(permCard.textContent, /app:com\.hana\.notes/);
  assert.match(permCard.textContent, /fs\.read/);
  assert.match(permCard.textContent, /已允许/);
  assert.match(permCard.textContent, /当前会话/);

  permCard.querySelector('.governance-permission-revoke-btn').click();
  await flush();
  assert.equal(confirmCalls.length, 1);
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.pathname === '/api/permissions/p1'));
  assert.equal(container.querySelector('.governance-permission-item[data-record-id="p1"]'), null);
});

await t('媒体生成任务筛选与失败任务重试', async () => {
  const doc = createMockDocument();
  const container = doc.createElement('div');
  let retried = false;
  const { api, calls } = createMockApi({
    'GET /api/media/tasks': () => ({
      tasks: [
        { taskId: 'm1', status: 'completed', type: 'image', prompt: 'forest light' },
        {
          taskId: 'm2',
          status: retried ? 'running' : 'failed',
          type: 'video',
          prompt: 'ocean waves',
          error: retried ? undefined : '模型超时',
        },
      ],
    }),
    'GET /api/media/tasks?filter=favorited': () => ({
      tasks: [{ taskId: 'm1', status: 'completed', type: 'image', prompt: 'forest light' }],
    }),
    'POST /api/media/tasks/m2/retry': () => {
      retried = true;
      return { ok: true, taskId: 'm2', placeholder: { taskId: 'm2', status: 'running' } };
    },
  });

  const panel = createGovernancePanel({ api, document: doc });
  panel.renderInto(container);
  container.querySelector('.governance-media-summary').click();
  await flush();

  const m1 = container.querySelector('.governance-media-card[data-task-id="m1"]');
  const m2 = container.querySelector('.governance-media-card[data-task-id="m2"]');
  assert.equal(m1.querySelector('.governance-media-retry-btn'), null, '已完成任务不显示重试按钮');
  assert.ok(m2.querySelector('.governance-media-retry-btn'), '失败任务显示重试按钮');
  assert.match(m2.textContent, /模型超时/);

  // 点击重试触发 POST retry 并刷新列表
  m2.querySelector('.governance-media-retry-btn').click();
  await flush();
  assert.ok(calls.some((c) => c.method === 'POST' && c.pathname === '/api/media/tasks/m2/retry'));
  const m2After = container.querySelector('.governance-media-card[data-task-id="m2"]');
  assert.equal(m2After.getAttribute('data-status'), 'running');
  assert.equal(m2After.querySelector('.governance-media-retry-btn'), null);

  // 点击收藏筛选
  container.querySelector('.governance-filter-btn[data-filter="favorited"]').click();
  await flush();
  assert.ok(calls.some((c) => c.method === 'GET' && c.pathname === '/api/media/tasks?filter=favorited'));
  assert.equal(container.querySelectorAll('.governance-media-card').length, 1);
});

await t('reset() 竞态隔离与 close() 折叠前退焦', async () => {
  const doc = createMockDocument();
  const container = doc.createElement('div');
  const slowPerm = deferred();
  const slowMedia = deferred();

  const { api } = createMockApi(defaultRoutes({
    'GET /api/preferences/session-permission-default': () => slowPerm.promise,
    'GET /api/media/tasks': () => slowMedia.promise,
  }));

  const panel = createGovernancePanel({ api, document: doc });
  panel.renderInto(container);

  container.querySelector('.governance-security-summary').click();
  container.querySelector('.governance-media-summary').click();
  const draftInput = container.querySelector('.governance-rule-input');
  if (draftInput) {
    draftInput.value = '将被清空的草稿';
    draftInput.dispatchEvent('input');
  }

  // 把焦点放在展开的媒体刷新按钮上，测试 close() 会先退焦
  const mediaRefresh = container.querySelector('.governance-media-refresh-btn');
  mediaRefresh.focus();
  assert.equal(doc.activeElement, mediaRefresh);
  panel.close();
  assert.equal(mediaRefresh.blurCount, 1);
  assert.equal(container.querySelector('.governance-media-body').hidden, true);
  assert.equal(container.querySelector('.governance-security-body').hidden, true);

  // reset() 推进代次并清空缓存/草稿，晚到的在途响应不得回写
  panel.reset();
  slowPerm.resolve({ permissionMode: 'auto' });
  slowMedia.resolve({ tasks: [{ taskId: 'stale', status: 'completed', type: 'image', prompt: 'stale' }] });
  await flush();

  assert.equal(container.querySelector('.governance-security-summary').getAttribute('aria-expanded'), 'false');
  assert.equal(container.querySelectorAll('.governance-media-card').length, 0);
  assert.doesNotMatch(container.querySelector('.governance-security-summary').textContent, /自动/);
});

await t('部分接口 503/403 降级：其余区块照常渲染且失败区展示可读提示', async () => {
  const doc = createMockDocument();
  const container = doc.createElement('div');

  const { api } = createMockApi(defaultRoutes({
    'GET /api/approval-rules': () => Promise.reject(Object.assign(new Error('503 Unavailable'), {
      status: 503,
      body: { error: 'Approval rules disabled by host', code: 'APPROVAL_RULES_DISABLED' },
    })),
    'GET /api/media/tasks': () => Promise.reject(Object.assign(new Error('403 Forbidden'), {
      status: 403,
      body: { error: 'Media gallery forbidden', code: 'FORBIDDEN' },
    })),
  }));

  const panel = createGovernancePanel({ api, document: doc });
  panel.renderInto(container);

  container.querySelector('.governance-security-summary').click();
  container.querySelector('.governance-media-summary').click();
  await flush();

  // 规则 tab 展示 503 可读错误 + 重试
  const rulesErr = container.querySelector('.governance-tab-panel .governance-error-text');
  assert.ok(rulesErr);
  assert.match(rulesErr.textContent, /Approval rules disabled by host \(APPROVAL_RULES_DISABLED\)/);
  assert.ok(container.querySelector('.governance-tab-panel .governance-retry-btn'));

  // 其余接口（默认权限、已授权限、审批审计）照常展示
  assert.ok(container.querySelector('.governance-perm-btn[data-permission-mode="ask"]').classList.contains('active'));
  container.querySelector('.governance-tab-btn[data-tab="permissions"]').click();
  assert.ok(container.querySelector('.governance-permission-item[data-record-id="p1"]'));
  container.querySelector('.governance-tab-btn[data-tab="audit"]').click();
  assert.ok(container.querySelector('.governance-audit-item[data-audit-id="a1"]'));

  // 媒体区展示 403 可读错误 + 重试
  const mediaErr = container.querySelector('.governance-media-body .governance-error-text');
  assert.ok(mediaErr);
  assert.match(mediaErr.textContent, /Media gallery forbidden \(FORBIDDEN\)/);
});

if (bad > 0) {
  console.error(`\n${bad} test(s) failed`);
  process.exit(1);
}
console.log('\nAll governance_panel tests passed');
