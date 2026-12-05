/* tests/tool_approval.test.mjs — web/tool-approval.js 契约测试 */

import assert from 'node:assert/strict';
import {
  createToolApprovalController,
  formatApprovalParams,
  mapLegacyConfirmationKind,
} from '../web/tool-approval.js';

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
  class MockClassList {
    constructor() { this.set = new Set(); }
    add(...c) { c.forEach((x) => x && this.set.add(x)); }
    remove(...c) { clsFor(this.set, c, false); }
    contains(c) { return this.set.has(c); }
    toString() { return [...this.set].join(' '); }
  }
  function clsFor(set, list, add) {
    for (const x of list) {
      if (!x) continue;
      if (add) set.add(x);
      else set.delete(x);
    }
  }
  class MockElement {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this._className = '';
      this.classList = new MockClassList();
      this.children = [];
      this.parentNode = null;
      this.textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.type = '';
      this.attributes = new Map();
      this._listeners = new Map();
    }
    set className(val) {
      this._className = String(val || '');
      this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get className() { return this.classList.toString() || this._className; }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    hasAttribute(k) { return this.attributes.has(k); }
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
    async click() {
      if (this.disabled) return;
      for (const fn of [...(this._listeners.get('click') || [])]) {
        await fn({ type: 'click', target: this, preventDefault() {} });
      }
    }
    findAll(pred) {
      const out = [];
      for (const c of this.children) {
        if (pred(c)) out.push(c);
        out.push(...c.findAll(pred));
      }
      return out;
    }
  }

  const mount = new MockElement('div');
  const body = new MockElement('body');
  body.appendChild(mount);
  const doc = {
    body,
    documentElement: body,
    createElement: (tag) => new MockElement(tag),
  };
  return { doc, mount };
}

await t('formatApprovalParams 与 mapLegacyConfirmationKind 映射规则', () => {
  const circ = { a: 1 };
  circ.self = circ;
  const formatted = formatApprovalParams(circ);
  assert.match(formatted, /\[Circular\]/);

  const huge = 'x'.repeat(5000);
  const truncated = formatApprovalParams(huge);
  assert.ok(truncated.length <= 4096);
  assert.match(truncated, /truncated/);

  assert.equal(mapLegacyConfirmationKind('tool_action_approval'), 'tool_approval');
  assert.equal(mapLegacyConfirmationKind('tool_action_approval', { reasonCode: 'shell_danger' }), 'auto_review_escalation');
  assert.equal(mapLegacyConfirmationKind('card-host'), 'card_capability');
  assert.equal(mapLegacyConfirmationKind('session_folders'), 'session_folders');
});

await t('session_confirmation 渲染全部字段、XSS 隔离并提交 POST /api/pending-decisions/tool_approval/:id/answer', async () => {
  const { doc, mount } = createMockDom();
  const requests = [];
  let resolveApi = null;

  const ctrl = createToolApprovalController({
    api: (pathname, init) => new Promise((resolve) => {
      requests.push({ pathname, init });
      resolveApi = resolve;
    }),
    mount,
    document: doc,
    dismissDelayMs: 0,
  });

  const handled = ctrl.handleEvent({
    type: 'content_block',
    block: {
      type: 'session_confirmation',
      confirmId: 'conf-123',
      kind: 'tool_action_approval',
      severity: 'high',
      status: 'pending',
      title: '执行命令 <img src=x onerror=alert(1)>',
      body: '即将运行清理脚本',
      subject: { label: 'Bash', detail: 'rm -rf ./dist' },
      payload: { toolName: 'bash', params: { command: 'rm -rf ./dist' } },
      reviewNote: { summary: '检测到破坏性命令', reviewer: 'guard', reasonCode: 'rm_dist' },
      actions: { confirmLabel: '同意执行', rejectLabel: '取消' },
    },
  });
  assert.equal(handled, true);
  assert.equal(ctrl.pendingCount(), 1);

  const stack = mount.children[0];
  assert.equal(stack.hidden, false);
  const allNodes = stack.findAll(() => true);
  assert.equal(allNodes.some((n) => n.tagName === 'IMG'), false, '不允许把标题解析为 HTML 元素');
  const reviewNode = stack.findAll((n) => n.classList?.contains('ta-review-note'))[0];
  assert.match(reviewNode.textContent, /检测到破坏性命令.*guard/);

  const confirmBtn = stack.findAll((n) => n.getAttribute?.('data-action') === 'confirm')[0];
  const rejectBtn = stack.findAll((n) => n.getAttribute?.('data-action') === 'reject')[0];
  assert.equal(confirmBtn.textContent, '同意执行');
  assert.equal(rejectBtn.textContent, '取消');

  // reviewNote 带对象时应映射至 auto_review_escalation，发起请求期间禁用连点
  const clickPromise = confirmBtn.click();
  assert.equal(confirmBtn.disabled, true);
  assert.equal(rejectBtn.disabled, true);
  await confirmBtn.click();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].pathname, '/api/pending-decisions/auto_review_escalation/conf-123/answer');
  assert.deepEqual(JSON.parse(requests[0].init.body), { optionId: 'approve', surface: 'mobile' });

  resolveApi({ ok: true });
  await clickPromise;
  assert.equal(ctrl.pendingCount(), 0);
  assert.equal(stack.hidden, true);
});

await t('拒绝按钮提交 deny 至对应 kind 路由并在接口失败时恢复按钮且提示错误', async () => {
  const { doc, mount } = createMockDom();
  const flashes = [];
  const calls = [];
  let shouldFail = true;

  const ctrl = createToolApprovalController({
    api: async (pathname, init) => {
      calls.push({ pathname, init });
      if (shouldFail) throw new Error('500 internal error');
      return { ok: true };
    },
    flash: (msg, opts) => flashes.push({ msg, opts }),
    mount,
    document: doc,
    dismissDelayMs: 0,
  });

  ctrl.handleEvent({
    type: 'content_block',
    block: {
      type: 'session_confirmation',
      confirmId: 'conf-err',
      kind: 'session_folders',
      title: '访问目录',
    },
  });

  const stack = mount.children[0];
  const rejectBtn = stack.findAll((n) => n.getAttribute?.('data-action') === 'reject')[0];
  const confirmBtn = stack.findAll((n) => n.getAttribute?.('data-action') === 'confirm')[0];
  assert.equal(rejectBtn.textContent, '拒绝');
  assert.equal(confirmBtn.textContent, '允许');

  await rejectBtn.click();
  assert.equal(calls[0].pathname, '/api/pending-decisions/session_folders/conf-err/answer');
  assert.deepEqual(JSON.parse(calls[0].init.body), { optionId: 'deny', surface: 'mobile' });
  assert.equal(rejectBtn.disabled, false);
  assert.equal(confirmBtn.disabled, false);
  assert.equal(ctrl.pendingCount(), 1);
  assert.match(flashes.at(-1).msg, /失败/);

  shouldFail = false;
  await rejectBtn.click();
  assert.equal(ctrl.pendingCount(), 0);
});

await t('pending_decision_upserted：多选项排序、nodeId 透传、form 锁非拒绝按钮，及 settled 回声防重入', async () => {
  const { doc, mount } = createMockDom();
  const calls = [];
  const resolved = [];

  const ctrl = createToolApprovalController({
    api: async (pathname, init) => {
      calls.push({ pathname, init });
      return { ok: true };
    },
    mount,
    document: doc,
    dismissDelayMs: 60,
    onResolved: (info) => resolved.push(info),
  });

  // 1. 多选项 permission_grant（含远程 origin.nodeId 与 <script> XSS）
  ctrl.handleEvent({
    type: 'pending_decision_upserted',
    decision: {
      id: 'dec-perm-1',
      kind: 'permission_grant',
      status: 'pending',
      risk: 'elevated',
      origin: { sessionId: 's1', nodeId: 'node_remote_9' },
      requester: { type: 'mcp', label: 'Filesystem', mcp: { argsSummary: 'write: /etc/hosts' } },
      header: { title: '<script>evil()</script> 权限请求', summary: '申请写权限' },
      options: [
        { id: 'approve', label: '允许', role: 'approve' },
        { id: 'approve_session', label: '本会话允许', role: 'approve' },
        { id: 'deny', label: '拒绝', role: 'deny' },
        { id: 'deny_always', label: '始终拒绝', role: 'deny' },
      ],
    },
  });

  const stack = mount.children[0];
  assert.equal(stack.findAll((n) => n.tagName === 'SCRIPT').length, 0);
  const permButtons = stack.findAll((n) => n.tagName === 'BUTTON');
  assert.deepEqual(
    permButtons.map((b) => b.getAttribute('data-option-id')),
    ['deny', 'deny_always', 'approve', 'approve_session'],
    'deny 选项应排在左侧、approve 选项排在右侧且各自保持相对顺序',
  );

  // 点击本会话允许
  await permButtons[3].click();
  assert.equal(
    calls[0].pathname,
    '/api/pending-decisions/permission_grant/dec-perm-1/answer?nodeId=node_remote_9',
  );
  assert.deepEqual(JSON.parse(calls[0].init.body), { optionId: 'approve_session', surface: 'mobile' });
  assert.equal(resolved.length, 1);
  assert.deepEqual(resolved[0], { confirmId: 'dec-perm-1', action: 'confirmed', remote: false });

  // WS pending_decision_settled 回声不得重复触发 onResolved 或改写“已允许”状态文案
  ctrl.handleEvent({
    type: 'pending_decision_settled',
    id: 'dec-perm-1',
    kind: 'permission_grant',
    decision: { id: 'dec-perm-1', kind: 'permission_grant', status: 'resolved', resolution: { decision: 'approve' } },
  });
  assert.equal(resolved.length, 1, '本地提交后的 settled 回声不得二次触发 onResolved');
  const statusNode = stack.findAll((n) => n.classList?.contains('ta-status'))[0];
  assert.equal(statusNode.textContent, '已允许');

  await new Promise((r) => setTimeout(r, 80));

  // 2. form 类型且包含字段 schema：非 deny 按钮禁用并锁定，deny 仍可点击
  ctrl.handleEvent({
    type: 'pending_decision_upserted',
    decision: {
      id: 'dec-form-1',
      kind: 'mcp_elicitation',
      status: 'pending',
      header: { title: '补充参数' },
      content: { type: 'form', schema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] } },
      options: [
        { id: 'approve', label: '提交', role: 'approve' },
        { id: 'deny', label: '取消', role: 'deny' },
      ],
    },
  });
  const formApprove = stack.findAll((n) => n.getAttribute?.('data-option-id') === 'approve')[0];
  const formDeny = stack.findAll((n) => n.getAttribute?.('data-option-id') === 'deny')[0];
  assert.equal(formApprove.disabled, true);
  assert.equal(formApprove.getAttribute('data-locked'), '1');
  assert.equal(formDeny.disabled, false);
  await formDeny.click();
  assert.equal(calls.at(-1).pathname, '/api/pending-decisions/mcp_elicitation/dec-form-1/answer');
});

await t('pending_decision_settled (expired/cancelled/approve) 与 HTTP 410/409 状态收尾', async () => {
  const { doc, mount } = createMockDom();
  let nextStatusError = 410;

  const ctrl = createToolApprovalController({
    api: async () => {
      const err = new Error('http err');
      err.status = nextStatusError;
      throw err;
    },
    mount,
    document: doc,
    dismissDelayMs: 40,
  });

  // WS expired
  ctrl.handleEvent({
    type: 'pending_decision_upserted',
    decision: { id: 'd-exp', kind: 'tool_approval', status: 'pending', header: { title: '超时审批' } },
  });
  ctrl.handleEvent({
    type: 'pending_decision_settled',
    id: 'd-exp',
    kind: 'tool_approval',
    decision: { id: 'd-exp', kind: 'tool_approval', status: 'expired' },
  });
  const expStatus = mount.children[0].findAll((n) => n.classList?.contains('ta-status'))[0];
  assert.equal(expStatus.textContent, '该确认已过期');

  // WS cancelled
  ctrl.handleEvent({
    type: 'pending_decision_upserted',
    decision: { id: 'd-can', kind: 'tool_approval', status: 'pending', header: { title: '取消审批' } },
  });
  ctrl.handleEvent({
    type: 'pending_decision_settled',
    id: 'd-can',
    kind: 'tool_approval',
    decision: { id: 'd-can', kind: 'tool_approval', status: 'cancelled' },
  });
  const canStatuses = mount.children[0].findAll((n) => n.classList?.contains('ta-status'));
  assert.equal(canStatuses.at(-1).textContent, '该确认已取消');

  await new Promise((r) => setTimeout(r, 60));

  // HTTP 410 -> 已过期
  ctrl.handleEvent({
    type: 'pending_decision_upserted',
    decision: { id: 'd-http-410', kind: 'tool_approval', status: 'pending', header: { title: 'HTTP 410' } },
  });
  const btn410 = mount.children[0].findAll((n) => n.getAttribute?.('data-action') === 'confirm')[0];
  await btn410.click();
  assert.equal(mount.children[0].findAll((n) => n.classList?.contains('ta-status'))[0].textContent, '该确认已过期');

  await new Promise((r) => setTimeout(r, 60));

  // HTTP 409 -> 已处理或已过期
  nextStatusError = 409;
  ctrl.handleEvent({
    type: 'pending_decision_upserted',
    decision: { id: 'd-http-409', kind: 'tool_approval', status: 'pending', header: { title: 'HTTP 409' } },
  });
  const btn409 = mount.children[0].findAll((n) => n.getAttribute?.('data-action') === 'confirm')[0];
  await btn409.click();
  assert.match(mount.children[0].findAll((n) => n.classList?.contains('ta-status'))[0].textContent, /已处理或已过期/);
});

await t('node_operation_approval 渲染、无签名锁允许按钮、拒绝走 POST /api/node-operation-approvals/:id 与 resolved 收起', async () => {
  const { doc, mount } = createMockDom();
  const calls = [];

  const ctrl = createToolApprovalController({
    api: async (pathname, init) => {
      calls.push({ pathname, init });
      return { ok: true };
    },
    mount,
    document: doc,
    dismissDelayMs: 0,
  });

  // 顶层 node_operation_approval 事件
  assert.equal(ctrl.handleEvent({
    type: 'node_operation_approval',
    request: {
      confirmId: 'node-op-1',
      kind: 'node_operation_approval',
      status: 'pending',
      title: '桌面节点请求执行脚本',
      body: 'uname -a',
      subject: { label: 'Laptop', detail: 'uname -a' },
    },
  }), true);
  assert.equal(ctrl.pendingCount(), 1);

  const stack = mount.children[0];
  const confirmBtn = stack.findAll((n) => n.getAttribute?.('data-action') === 'confirm')[0];
  const rejectBtn = stack.findAll((n) => n.getAttribute?.('data-action') === 'reject')[0];
  assert.equal(confirmBtn.disabled, true, '无节点签名器时允许按钮必须锁定');
  assert.equal(rejectBtn.disabled, false);

  await rejectBtn.click();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/node-operation-approvals/node-op-1');
  assert.deepEqual(JSON.parse(calls[0].init.body), { action: 'rejected' });
  assert.equal(ctrl.pendingCount(), 0);

  // content_block 包装与 node_operation_approval_resolved 跨端收起
  ctrl.handleEvent({
    type: 'content_block',
    block: {
      type: 'node_operation_approval',
      confirmId: 'node-op-2',
      status: 'pending',
      title: '文件读取确认',
    },
  });
  assert.equal(ctrl.pendingCount(), 1);
  assert.equal(ctrl.handleEvent({
    type: 'node_operation_approval_resolved',
    confirmId: 'node-op-2',
    action: 'confirmed',
  }), true);
  assert.equal(ctrl.pendingCount(), 0);
});

await t('syncPendingDecisions 水合、清退失效卡、clear 竞态防护与 dismissConfirmation 去重', async () => {
  const { doc, mount } = createMockDom();
  let resolveHydrate = null;

  const ctrl = createToolApprovalController({
    api: (pathname) => new Promise((resolve) => {
      resolveHydrate = { pathname, resolve };
    }),
    mount,
    document: doc,
    getSession: () => ({ sessionId: 'sess-sync', path: '/p/sync' }),
    dismissDelayMs: 0,
  });

  // 先挂一张本地 card_capability 与一张旧 pending_decision
  ctrl.handleEvent({
    type: 'pending_decision_upserted',
    decision: { id: 'stale-1', kind: 'tool_approval', status: 'pending', header: { title: '已过期旧卡' } },
  });
  ctrl.handleEvent({
    type: 'pending_decision_upserted',
    decision: { id: 'card-cap-1', kind: 'card_capability', status: 'pending', header: { title: '卡片授权' } },
  });
  assert.equal(ctrl.pendingCount(), 2);

  // card-bridge 认领后立即消重
  assert.equal(ctrl.dismissConfirmation('card-cap-1'), true);
  assert.equal(ctrl.pendingCount(), 1);

  // 发起水合：服务端只返回 dec-fresh，旧的 stale-1 应被清退
  const pSync = ctrl.syncPendingDecisions();
  assert.equal(resolveHydrate.pathname, '/api/pending-decisions?status=pending&sessionId=sess-sync');
  resolveHydrate.resolve({
    decisions: [
      { id: 'dec-fresh', kind: 'tool_approval', status: 'pending', header: { title: '服务端同步待审批' } },
    ],
  });
  await pSync;
  assert.equal(ctrl.pendingCount(), 1);
  assert.equal(mount.children[0].children[0].getAttribute('data-confirm-id'), 'dec-fresh');

  // clear() 后迟到的水合响应不得污染新会话
  const pStaleSync = ctrl.syncPendingDecisions();
  ctrl.clear();
  resolveHydrate.resolve({
    decisions: [{ id: 'ghost-old', kind: 'tool_approval', status: 'pending', header: { title: '幽灵卡' } }],
  });
  await pStaleSync;
  assert.equal(ctrl.pendingCount(), 0);
});

await t('跨会话确认提供前往会话入口并调用 openSession', async () => {
  const { doc, mount } = createMockDom();
  const opened = [];
  const ctrl = createToolApprovalController({
    api: async () => ({ ok: true }),
    mount,
    document: doc,
    getSession: () => ({ sessionId: 'curr', path: '/p/curr' }),
    openSession: (s) => opened.push(s),
    dismissDelayMs: 0,
  });

  ctrl.handleEvent({
    type: 'content_block',
    block: {
      type: 'session_confirmation',
      confirmId: 'conf-other',
      sessionId: 'other-id',
      sessionPath: '/p/other',
      title: '其他会话审批',
    },
  });

  const jumpBtn = mount.children[0].findAll((n) => n.classList?.contains('ta-btn-link'))[0];
  assert.ok(jumpBtn);
  await jumpBtn.click();
  assert.deepEqual(opened[0], { sessionId: 'other-id', path: '/p/other' });
});

await t('tool_grant 渲染扩展工具并调用 POST /api/mcp/session-permissions，不支持时优雅降级', async () => {
  const { doc, mount } = createMockDom();
  const flashes = [];
  const calls = [];
  let mode = 'ok';

  const ctrl = createToolApprovalController({
    api: async (pathname, init) => {
      calls.push({ pathname, init });
      if (mode === 'unsupported') {
        const err = new Error('404 Not Found');
        err.status = 404;
        throw err;
      }
      return { ok: true };
    },
    flash: (msg, opts) => flashes.push({ msg, opts }),
    mount,
    document: doc,
    getSession: () => ({ sessionId: 'sess-mcp' }),
  });

  assert.equal(ctrl.handleEvent({
    type: 'content_block',
    block: {
      type: 'tool_grant',
      grant: {
        connectorId: 'github-mcp',
        connectorName: 'GitHub',
        tools: [{ name: 'create_issue', title: '创建 Issue', description: '在仓库中新建 issue' }],
      },
    },
  }), true);

  assert.equal(ctrl.grantCount(), 1);
  const stack = mount.children[0];
  const allowBtn = stack.findAll((n) => n.getAttribute?.('data-action') === 'allow-grant')[0];
  await allowBtn.click();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/mcp/session-permissions');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    sessionId: 'sess-mcp',
    capability: 'github-mcp',
  });
  assert.match(flashes.at(-1).msg, /已授权 GitHub/);

  // 降级：服务端返回 404 时给出中文降级提示而不是未捕获异常
  mode = 'unsupported';
  ctrl.handleEvent({
    type: 'content_block',
    block: {
      type: 'tool_grant',
      grant: { connectorId: 'slack-mcp', connectorName: 'Slack', tools: [] },
    },
  });
  const slackCard = stack.findAll((n) => n.getAttribute?.('data-grant-id') === 'grant:slack-mcp')[0];
  const slackAllow = slackCard.findAll((n) => n.getAttribute?.('data-action') === 'allow-grant')[0];
  await slackAllow.click();
  const statusEl = slackCard.findAll((n) => n.classList?.contains('ta-status'))[0];
  assert.match(statusEl.textContent, /桌面端确认/);
});

console.log(`\ntool_approval tests: pass=${bad === 0 ? 'yes' : 'no'}${bad ? ` failing=${bad}` : ''}`);
if (bad > 0) process.exitCode = 1;
