/* tests/activity_feature.test.mjs — 后台活动与 Cron 只读查看器单元测试 */

import assert from 'node:assert/strict';
import {
  activityStatusMeta,
  activityTypeLabel,
  createActivityClient,
  formatCronSchedule,
  formatDuration,
  summarizeActivitiesBadge,
} from '../web/activity-client.js';
import { createActivityFeature } from '../web/features/activity.js';

function createDoc() {
  const body = makeNode('body');
  return {
    body,
    createElement(tag) {
      return makeNode(tag);
    },
  };
}

function makeNode(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    id: '',
    className: '',
    hidden: false,
    disabled: false,
    type: '',
    parentNode: null,
    children: [],
    attrs: {},
    listeners: new Map(),
    setAttribute(name, value) {
      this.attrs[name] = String(value);
      this[name] = value;
    },
    getAttribute(name) {
      return this.attrs[name] ?? this[name];
    },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    dispatchEvent(type) {
      for (const fn of this.listeners.get(type) || []) fn({ type, target: this });
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx < 0) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    get textContent() {
      if (this._text != null) return this._text;
      return this.children.map((c) => c.textContent).join('');
    },
    set textContent(value) {
      this._text = String(value);
      this.children.length = 0;
    },
    set innerHTML(value) {
      this._html = value;
      this.children.length = 0;
    },
    get innerHTML() {
      return this._html || '';
    },
  };
}

function findAll(root, predicate, acc = []) {
  if (!root) return acc;
  if (predicate(root)) acc.push(root);
  for (const child of root.children || []) findAll(child, predicate, acc);
  return acc;
}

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

await t('纯格式化器：Cron 表达、耗时、状态、类型、角标统计', async () => {
  assert.equal(formatCronSchedule({ type: 'every', schedule: 300_000 }), '每 5 分钟');
  assert.equal(formatCronSchedule({ type: 'every', trigger: { kind: 'every', intervalMs: 7_200_000 } }), '每 2 小时');
  assert.equal(formatCronSchedule({ type: 'cron', schedule: '0 9 * * *' }), '每天 09:00');
  assert.equal(formatCronSchedule({ type: 'cron', schedule: '30 8 * * 1-5' }), '工作日 08:30');
  assert.equal(formatCronSchedule({ type: 'cron', schedule: '0 10 * * 0,6' }), '周末 10:00');
  assert.equal(formatCronSchedule({ type: 'cron', schedule: '15 18 * * 5' }), '每周五 18:15');
  assert.equal(formatCronSchedule({ type: 'cron', schedule: '*/10 * * * *' }), '每 10 分钟');
  assert.ok(formatCronSchedule({ type: 'at', schedule: '2026-11-17T09:00:00.000Z' }).startsWith('单次 · '));

  assert.equal(formatDuration(1000, 1000), '0秒');
  assert.equal(formatDuration(1000, 1400), '<1秒');
  assert.equal(formatDuration(1000, 19_000), '18秒');
  assert.equal(formatDuration(0, 125_000), '2分5秒');
  assert.equal(formatDuration(0, 4_500_000), '1小时15分');
  assert.equal(formatDuration(1000, null), '');

  assert.equal(activityStatusMeta('running').label, '运行中');
  assert.equal(activityStatusMeta('done').tone, 'done');
  assert.equal(activityStatusMeta('error').label, '异常');

  assert.equal(activityTypeLabel('cron'), '定时任务');
  assert.equal(activityTypeLabel('heartbeat'), '心跳巡检');
  assert.equal(activityTypeLabel('feed-patrol'), '日报巡检');
  assert.equal(activityTypeLabel('markdown'), '文档巡检');

  const badge = summarizeActivitiesBadge([
    { status: 'running' },
    { status: 'error' },
    { status: 'done' },
  ]);
  assert.equal(badge.runningCount, 1);
  assert.equal(badge.errorCount, 1);
  assert.equal(badge.text, '运行中 1 · 异常 1');
  assert.equal(badge.hidden, false);
});

await t('createActivityClient 校验 ID 并处理 promote 业务错误', async () => {
  const calls = [];
  const client = createActivityClient({
    api: async (url, init) => {
      calls.push({ url, init });
      if (url === '/api/desk/activities/bad_promote/promote') {
        return { error: 'no session file' };
      }
      return { ok: true, sessionPath: '/a.jsonl', sessionId: 's1', agentId: 'hana' };
    },
  });
  await assert.rejects(() => client.getActivitySession('../bad'), /不合法/);
  await assert.rejects(() => client.promoteActivity('bad_promote'), /no session file/);
  const promoted = await client.promoteActivity('cron_1');
  assert.equal(promoted.sessionPath, '/a.jsonl');
  assert.equal(calls[1].init.method, 'POST');
});

await t('createActivityFeature 完整交互流程：挂载、徽标、列表/Cron切换、详情、提拔、返回与销毁', async () => {
  const doc = createDoc();
  const scroll = makeNode('div');
  scroll.id = 'homeScroll';
  const archivedBtn = makeNode('button');
  archivedBtn.id = 'btnArchivedList';
  const sessionList = makeNode('div');
  sessionList.id = 'sessionList';
  scroll.appendChild(archivedBtn);
  scroll.appendChild(sessionList);

  const apiCalls = [];
  let activities = [
    {
      id: 'cron_1',
      type: 'cron',
      label: '早报整理',
      agentId: 'hana',
      agentName: 'Hana',
      startedAt: 1_700_000_000_000,
      finishedAt: 1_700_000_045_000,
      status: 'done',
      summary: '已生成今日摘要',
      sessionFile: 'cron_1.jsonl',
      error: null,
    },
    {
      id: 'hb_2',
      type: 'heartbeat',
      label: '心跳巡检',
      agentId: 'hana',
      agentName: 'Hana',
      startedAt: 1_700_000_100_000,
      finishedAt: null,
      status: 'running',
      summary: '正在检查邮箱',
      sessionFile: null,
      error: null,
    },
  ];
  const cronJobs = [
    {
      id: 'studio_job_1',
      type: 'cron',
      schedule: '0 9 * * *',
      prompt: '每天早上总结待办事项',
      mode: 'isolated',
      label: '每日早报',
      enabled: true,
      consecutiveErrors: 0,
      lastRunAt: '2026-11-16T09:00:00.000Z',
      nextRunAt: '2026-11-17T09:00:00.000Z',
    },
  ];

  const openedSessions = [];
  const flashes = [];

  const feature = createActivityFeature({
    document: doc,
    getElement: (id) => ({ homeScroll: scroll, btnArchivedList: archivedBtn, sessionList }[id] || null),
    flash: (msg) => flashes.push(msg),
    onOpenSession: (s) => openedSessions.push(s),
    api: async (url, init = {}) => {
      apiCalls.push({ url, method: init.method || 'GET' });
      if (url === '/api/desk/activities') return { activities };
      if (url === '/api/desk/cron') return { jobs: cronJobs };
      if (url === '/api/desk/activities/cron_1/session') {
        return {
          activity: activities[0],
          sessionPath: '/agents/hana/activity/cron_1.jsonl',
          sessionId: 'act-sess-1',
          messages: [
            { role: 'user', content: '请总结今日待办' },
            { role: 'assistant', content: '共整理 3 条待办。' },
          ],
        };
      }
      if (url === '/api/desk/activities/hb_2/session') {
        return {
          activity: activities[1],
          sessionPath: '',
          sessionId: null,
          messages: [],
        };
      }
      if (url === '/api/desk/activities/cron_1/promote') {
        return {
          ok: true,
          sessionPath: '/agents/hana/sessions/cron_1.jsonl',
          sessionId: 'sess-promoted-1',
          agentId: 'hana',
        };
      }
      return {};
    },
  });

  feature.mount();
  const entry = scroll.children.find((n) => n.id === 'btnActivity');
  assert.ok(entry, '应在 #homeScroll 挂载 #btnActivity');
  assert.ok(scroll.children.indexOf(entry) < scroll.children.indexOf(sessionList), '应在 #sessionList 之前');

  // 关闭状态下 refresh 更新入口徽标
  await feature.refresh();
  const badge = findAll(entry, (n) => n.className === 'activity-entry-badge')[0];
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '运行中 1');

  // 打开面板
  await feature.open();
  assert.equal(feature.isOpen(), true);
  const panel = doc.body.children.find((n) => n.className === 'activity-panel');
  assert.ok(panel);
  assert.ok(panel.textContent.includes('早报整理'));
  assert.ok(panel.textContent.includes('耗时 45秒'));

  // 切换到定时规则页签
  const tabs = findAll(panel, (n) => n.getAttribute?.('role') === 'tab');
  assert.equal(tabs.length, 2, '应有两个 tab');
  tabs[1].dispatchEvent('click');
  assert.ok(panel.textContent.includes('每日早报'));
  assert.ok(panel.textContent.includes('每天 09:00'));

  // 切回运行记录并打开无 sessionFile 的活动
  tabs[0].dispatchEvent('click');
  const rows = findAll(panel, (n) => n.className === 'activity-panel-row');
  rows[1].dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(findAll(panel, (n) => n.className === 'activity-panel-promote-btn').length, 0, '无 sessionFile 不应显示提拔按钮');

  // back() 从详情退回列表，面板仍保持打开
  assert.equal(feature.back(), true);
  assert.equal(feature.isOpen(), true);

  // 打开有 sessionFile 的活动详情并提拔为对话
  const rows2 = findAll(panel, (n) => n.className === 'activity-panel-row');
  rows2[0].dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(panel.textContent.includes('共整理 3 条待办。'));

  const promoteBtn = findAll(panel, (n) => n.className === 'activity-panel-promote-btn')[0];
  assert.ok(promoteBtn);
  promoteBtn.dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(feature.isOpen(), false, '提拔成功后应关闭浮层');
  assert.equal(openedSessions.length, 1);
  assert.equal(openedSessions[0].sessionPath, '/agents/hana/sessions/cron_1.jsonl');
  assert.ok(flashes.some((f) => f.includes('提拔')));

  // reset 与 destroy 清理
  feature.reset();
  assert.equal(badge.hidden, true);
  feature.destroy();
  assert.equal(scroll.children.includes(entry), false);
  assert.equal(doc.body.children.includes(panel), false);
  assert.equal(feature.back(), false);
});

console.log(bad === 0 ? '\nALL PASS' : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
