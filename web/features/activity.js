/**
 * 后台活动与定时规则只读查看器特性（features/activity.js）。
 *
 * 约定与归档特性（features/archive.js）一致：
 *   - 入口 `#btnActivity` 挂在 `#homeScroll` 内（位于 `#sessionList` 之前、紧邻 `#btnArchivedList`），
 *     不挤占 `#homeHeadActions`，不改动 `index.html`；
 *   - 入口动态展示「运行中 N / 异常 N」徽标；
 *   - 全屏浮层挂在 `document.body`，含「运行记录」与「定时规则」两个页签，
 *     点击活动行进入只读详情页拉取会话记录，有 `sessionFile` 时可选「提拔为对话」。
 */

import {
  activityStatusMeta,
  activityTypeLabel,
  createActivityClient,
  formatActivityTime,
  formatCronSchedule,
  formatDuration,
  summarizeActivitiesBadge,
} from '../activity-client.js';
import { createSvgIcon } from '../ui-icons.js';

const PANEL_CLASS = 'activity-panel';
const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * 构造活动脉搏图标；在缺 `createElementNS` 的测试假 DOM 里退回普通元素且不写 textContent。
 * @param {Document} doc
 */
function createActivityEntryIcon(doc) {
  const mk = (tag) => (typeof doc.createElementNS === 'function'
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag));
  const svg = mk('svg');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const poly = mk('polyline');
  poly.setAttribute('points', '22 12 18 12 15 21 9 3 6 12 2 12');
  svg.appendChild(poly);
  return svg;
}

/**
 * @typedef {import('../activity-client.js').ActivityEntry} ActivityEntry
 * @typedef {import('../activity-client.js').CronJob} CronJob
 * @typedef {import('../activity-client.js').ActivitySessionDetail} ActivitySessionDetail
 */

/**
 * @param {object} deps
 * @param {(id: string) => HTMLElement | null} deps.getElement
 * @param {(path: string, init?: object) => Promise<any>} deps.api
 * @param {(text: string) => void} [deps.flash]
 * @param {(session: object) => void} [deps.onOpenSession]
 * @param {(activity: ActivityEntry) => Promise<boolean> | boolean} [deps.confirmPromote]
 * @param {Document} [deps.document]
 */
export function createActivityFeature({
  getElement,
  api,
  flash = () => {},
  onOpenSession = () => {},
  confirmPromote = null,
  document: doc = globalThis.document,
}) {
  if (typeof getElement !== 'function') throw new TypeError('createActivityFeature 需要 getElement');
  if (typeof api !== 'function') throw new TypeError('createActivityFeature 需要 api');

  const client = createActivityClient({ api });

  /** @type {HTMLButtonElement | null} */
  let entryBtn = null;
  /** @type {HTMLSpanElement | null} */
  let entryBadge = null;

  /** @type {HTMLDivElement | null} */
  let panel = null;
  /** @type {HTMLSpanElement | null} */
  let titleEl = null;
  /** @type {HTMLButtonElement | null} */
  let refreshBtn = null;
  /** @type {HTMLDivElement | null} */
  let tabsEl = null;
  /** @type {HTMLButtonElement | null} */
  let tabActivitiesBtn = null;
  /** @type {HTMLButtonElement | null} */
  let tabCronBtn = null;
  /** @type {HTMLDivElement | null} */
  let statusEl = null;
  /** @type {HTMLDivElement | null} */
  let bodyEl = null;

  let mounted = false;
  let disposed = false;
  let activeTab = /** @type {'activities' | 'cron'} */ ('activities');
  let activityFilter = /** @type {'all' | 'error' | 'running'} */ ('all');
  /** @type {ActivityEntry[]} */
  let activities = [];
  /** @type {CronJob[]} */
  let cronJobs = [];
  let activitiesError = '';
  let cronError = '';
  let loading = false;

  /** @type {{ activity: ActivityEntry, loading: boolean, error: string, detail: ActivitySessionDetail | null, promoting: boolean } | null} */
  let detailState = null;

  let loadSeq = 0;
  let detailSeq = 0;
  let resetGen = 0;

  function setStatus(text, isError = false) {
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.hidden = !text;
    statusEl.setAttribute('data-tone', isError ? 'error' : 'neutral');
  }

  function updateEntryBadge() {
    if (!entryBadge) return;
    const summary = summarizeActivitiesBadge(activities);
    entryBadge.textContent = summary.text;
    entryBadge.hidden = summary.hidden;
    entryBadge.setAttribute('data-tone', summary.tone);
  }

  function buildPanel() {
    if (panel) return panel;
    if (!doc || typeof doc.createElement !== 'function') return null;

    panel = /** @type {HTMLDivElement} */ (doc.createElement('div'));
    panel.className = PANEL_CLASS;
    panel.hidden = true;

    const head = doc.createElement('div');
    head.className = `${PANEL_CLASS}-head`;

    const backBtn = /** @type {HTMLButtonElement} */ (doc.createElement('button'));
    backBtn.type = 'button';
    backBtn.className = `icon-btn liquid-btn ${PANEL_CLASS}-back`;
    backBtn.setAttribute('aria-label', '返回');
    backBtn.appendChild(createSvgIcon(doc, 'arrow-left'));
    backBtn.addEventListener('click', () => { back(); });

    titleEl = /** @type {HTMLSpanElement} */ (doc.createElement('span'));
    titleEl.className = `${PANEL_CLASS}-title`;
    titleEl.textContent = '后台活动';

    refreshBtn = /** @type {HTMLButtonElement} */ (doc.createElement('button'));
    refreshBtn.type = 'button';
    refreshBtn.className = `icon-btn liquid-btn ${PANEL_CLASS}-refresh`;
    refreshBtn.setAttribute('aria-label', '刷新');
    refreshBtn.appendChild(createSvgIcon(doc, 'refresh'));
    refreshBtn.addEventListener('click', () => { void refresh(); });

    head.appendChild(backBtn);
    head.appendChild(titleEl);
    head.appendChild(refreshBtn);
    panel.appendChild(head);

    tabsEl = /** @type {HTMLDivElement} */ (doc.createElement('div'));
    tabsEl.className = `${PANEL_CLASS}-tabs`;
    tabsEl.setAttribute('role', 'tablist');

    tabActivitiesBtn = /** @type {HTMLButtonElement} */ (doc.createElement('button'));
    tabActivitiesBtn.type = 'button';
    tabActivitiesBtn.className = `${PANEL_CLASS}-tab is-active`;
    tabActivitiesBtn.textContent = '运行记录';
    tabActivitiesBtn.setAttribute('role', 'tab');
    tabActivitiesBtn.setAttribute('aria-selected', 'true');
    tabActivitiesBtn.addEventListener('click', () => { switchTab('activities'); });

    tabCronBtn = /** @type {HTMLButtonElement} */ (doc.createElement('button'));
    tabCronBtn.type = 'button';
    tabCronBtn.className = `${PANEL_CLASS}-tab`;
    tabCronBtn.textContent = '定时规则';
    tabCronBtn.setAttribute('role', 'tab');
    tabCronBtn.setAttribute('aria-selected', 'false');
    tabCronBtn.addEventListener('click', () => { switchTab('cron'); });

    tabsEl.appendChild(tabActivitiesBtn);
    tabsEl.appendChild(tabCronBtn);
    panel.appendChild(tabsEl);

    statusEl = /** @type {HTMLDivElement} */ (doc.createElement('div'));
    statusEl.className = `${PANEL_CLASS}-status`;
    statusEl.hidden = true;
    panel.appendChild(statusEl);

    bodyEl = /** @type {HTMLDivElement} */ (doc.createElement('div'));
    bodyEl.className = `${PANEL_CLASS}-body`;
    panel.appendChild(bodyEl);

    if (doc.body && typeof doc.body.appendChild === 'function') {
      doc.body.appendChild(panel);
    }
    return panel;
  }

  /** @param {'activities' | 'cron'} nextTab */
  function switchTab(nextTab) {
    if (activeTab === nextTab && !detailState) return;
    activeTab = nextTab;
    detailState = null;
    detailSeq += 1;
    render();
  }

  function makePill(text, tone = 'neutral') {
    const pill = doc.createElement('span');
    pill.className = `${PANEL_CLASS}-pill`;
    pill.setAttribute('data-tone', tone);
    pill.textContent = text;
    return pill;
  }

  function isActivityError(row) {
    return activityStatusMeta(row?.status).tone === 'error' || Boolean(row?.error);
  }

  function isActivityRunning(row) {
    return activityStatusMeta(row?.status).tone === 'running';
  }

  function renderActivitiesList() {
    if (!bodyEl) return;
    if (activitiesError && activities.length === 0) {
      setStatus(`读取失败：${activitiesError}`, true);
    } else if (activitiesError) {
      setStatus(`部分刷新失败：${activitiesError}`, true);
    } else if (!loading) {
      setStatus('');
    }

    if (activities.length === 0) {
      const empty = doc.createElement('div');
      empty.className = `${PANEL_CLASS}-empty`;
      empty.textContent = loading ? '正在读取后台活动…' : '暂无后台活动记录。';
      bodyEl.appendChild(empty);
      return;
    }

    const errorCount = activities.filter(isActivityError).length;
    const runningCount = activities.filter(isActivityRunning).length;

    const filterBar = doc.createElement('div');
    filterBar.className = `${PANEL_CLASS}-filters`;
    filterBar.setAttribute('role', 'group');
    filterBar.setAttribute('aria-label', '按状态筛选运行记录');

    /** @type {Array<{ id: 'all' | 'error' | 'running', label: string, count: number, danger?: boolean }>} */
    const filterDefs = [
      { id: 'all', label: '全部', count: activities.length },
      { id: 'error', label: '异常', count: errorCount, danger: errorCount > 0 },
    ];
    if (runningCount > 0 || activityFilter === 'running') {
      filterDefs.push({ id: 'running', label: '运行中', count: runningCount });
    }

    for (const def of filterDefs) {
      const btn = /** @type {HTMLButtonElement} */ (doc.createElement('button'));
      btn.type = 'button';
      const isActive = activityFilter === def.id;
      btn.className = `${PANEL_CLASS}-filter${isActive ? ' is-active' : ''}${def.danger ? ' has-errors' : ''}`;
      btn.setAttribute('data-filter', def.id);
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      btn.textContent = `${def.label} ${def.count}`;
      btn.addEventListener('click', () => {
        if (activityFilter === def.id) return;
        activityFilter = def.id;
        render();
      });
      filterBar.appendChild(btn);
    }
    bodyEl.appendChild(filterBar);

    const visibleRows = activityFilter === 'error'
      ? activities.filter(isActivityError)
      : activityFilter === 'running'
        ? activities.filter(isActivityRunning)
        : activities;

    if (visibleRows.length === 0) {
      const emptyWrap = doc.createElement('div');
      emptyWrap.className = `${PANEL_CLASS}-empty`;
      emptyWrap.textContent = activityFilter === 'error'
        ? '当前没有异常运行记录。'
        : '当前没有运行中的后台任务。';
      const showAllBtn = /** @type {HTMLButtonElement} */ (doc.createElement('button'));
      showAllBtn.type = 'button';
      showAllBtn.className = `${PANEL_CLASS}-filter-reset`;
      showAllBtn.textContent = '查看全部记录';
      showAllBtn.addEventListener('click', () => {
        activityFilter = 'all';
        render();
      });
      emptyWrap.appendChild(showAllBtn);
      bodyEl.appendChild(emptyWrap);
      return;
    }

    const list = doc.createElement('div');
    list.className = `${PANEL_CLASS}-list`;

    for (const row of visibleRows) {
      const meta = activityStatusMeta(row.status);
      const card = /** @type {HTMLButtonElement} */ (doc.createElement('button'));
      card.type = 'button';
      card.className = `${PANEL_CLASS}-row`;
      card.addEventListener('click', () => { void openDetail(row); });

      const top = doc.createElement('div');
      top.className = `${PANEL_CLASS}-row-top`;

      top.appendChild(makePill(meta.label, meta.tone));

      const typeEl = doc.createElement('span');
      typeEl.className = `${PANEL_CLASS}-type`;
      typeEl.textContent = activityTypeLabel(row.type);
      top.appendChild(typeEl);

      const title = doc.createElement('span');
      title.className = `${PANEL_CLASS}-row-title`;
      title.textContent = row.label || activityTypeLabel(row.type);
      top.appendChild(title);

      const chevron = doc.createElement('span');
      chevron.className = `${PANEL_CLASS}-row-chevron`;
      chevron.setAttribute('aria-hidden', 'true');
      chevron.appendChild(createSvgIcon(doc, 'chevron-right', { width: 14, height: 14 }));
      top.appendChild(chevron);
      card.appendChild(top);

      const sub = doc.createElement('div');
      sub.className = `${PANEL_CLASS}-row-meta`;
      const parts = [];
      if (row.agentName || row.agentId) parts.push(row.agentName || row.agentId);
      const when = formatActivityTime(row.startedAt);
      if (when) parts.push(when);
      const dur = formatDuration(row.startedAt, row.finishedAt);
      if (dur) parts.push(`耗时 ${dur}`);
      sub.textContent = parts.join(' · ');
      card.appendChild(sub);

      const previewText = row.error || row.summary;
      if (previewText) {
        const preview = doc.createElement('div');
        preview.className = row.error
          ? `${PANEL_CLASS}-row-summary is-error`
          : `${PANEL_CLASS}-row-summary`;
        preview.textContent = previewText;
        card.appendChild(preview);
      }

      list.appendChild(card);
    }

    bodyEl.appendChild(list);
  }

  function renderCronList() {
    if (!bodyEl) return;
    if (cronError && cronJobs.length === 0) {
      setStatus(`读取失败：${cronError}`, true);
    } else if (cronError) {
      setStatus(`部分刷新失败：${cronError}`, true);
    } else if (!loading) {
      setStatus('');
    }

    if (cronJobs.length === 0) {
      const empty = doc.createElement('div');
      empty.className = `${PANEL_CLASS}-empty`;
      empty.textContent = loading ? '正在读取定时规则…' : '还没有配置定时规则。';
      bodyEl.appendChild(empty);
      return;
    }

    const list = doc.createElement('div');
    list.className = `${PANEL_CLASS}-list`;

    for (const job of cronJobs) {
      const card = doc.createElement('div');
      card.className = `${PANEL_CLASS}-cron-row`;

      const top = doc.createElement('div');
      top.className = `${PANEL_CLASS}-row-top`;

      top.appendChild(makePill(job.enabled ? '已启用' : '已停用', job.enabled ? 'done' : 'neutral'));
      if (job.consecutiveErrors > 0) {
        top.appendChild(makePill(`连续异常 ${job.consecutiveErrors}`, 'error'));
      }

      const name = doc.createElement('span');
      name.className = `${PANEL_CLASS}-row-title`;
      name.textContent = job.label || job.id;
      top.appendChild(name);
      card.appendChild(top);

      const sched = doc.createElement('div');
      sched.className = `${PANEL_CLASS}-cron-schedule`;
      sched.textContent = formatCronSchedule(job);
      card.appendChild(sched);

      if (job.prompt) {
        const prompt = doc.createElement('div');
        prompt.className = `${PANEL_CLASS}-cron-prompt`;
        prompt.textContent = job.prompt;
        card.appendChild(prompt);
      }

      const times = [];
      const last = formatActivityTime(job.lastRunAt);
      const next = formatActivityTime(job.nextRunAt);
      if (last) times.push(`上次 ${last}`);
      if (next) times.push(`下次 ${next}`);
      if (times.length > 0) {
        const meta = doc.createElement('div');
        meta.className = `${PANEL_CLASS}-row-meta`;
        meta.textContent = times.join(' · ');
        card.appendChild(meta);
      }

      list.appendChild(card);
    }

    bodyEl.appendChild(list);
  }

  function renderDetail() {
    if (!bodyEl || !detailState) return;
    const { activity, loading: detailLoading, error: detailError, detail, promoting } = detailState;
    const displayActivity = detail?.activity || activity;
    const meta = activityStatusMeta(activity.status);

    setStatus('');

    const wrap = doc.createElement('div');
    wrap.className = `${PANEL_CLASS}-detail`;

    const metaCard = doc.createElement('div');
    metaCard.className = `${PANEL_CLASS}-detail-card`;

    const top = doc.createElement('div');
    top.className = `${PANEL_CLASS}-row-top`;
    top.appendChild(makePill(meta.label, meta.tone));

    const typeEl = doc.createElement('span');
    typeEl.className = `${PANEL_CLASS}-type`;
    typeEl.textContent = activityTypeLabel(displayActivity.type);
    top.appendChild(typeEl);

    const name = doc.createElement('span');
    name.className = `${PANEL_CLASS}-row-title`;
    name.textContent = displayActivity.label || activityTypeLabel(displayActivity.type);
    top.appendChild(name);
    metaCard.appendChild(top);

    const sub = doc.createElement('div');
    sub.className = `${PANEL_CLASS}-row-meta`;
    const parts = [];
    if (displayActivity.agentName || displayActivity.agentId) {
      parts.push(displayActivity.agentName || displayActivity.agentId);
    }
    const when = formatActivityTime(displayActivity.startedAt);
    if (when) parts.push(when);
    const dur = formatDuration(displayActivity.startedAt, displayActivity.finishedAt);
    if (dur) parts.push(`耗时 ${dur}`);
    sub.textContent = parts.join(' · ');
    metaCard.appendChild(sub);

    const summaryText = activity.error || displayActivity.summary;
    if (summaryText) {
      const summary = doc.createElement('div');
      summary.className = activity.error
        ? `${PANEL_CLASS}-detail-summary is-error`
        : `${PANEL_CLASS}-detail-summary`;
      summary.textContent = summaryText;
      metaCard.appendChild(summary);
    }

    if (activity.sessionFile) {
      const actions = doc.createElement('div');
      actions.className = `${PANEL_CLASS}-detail-actions`;

      const promoteBtn = /** @type {HTMLButtonElement} */ (doc.createElement('button'));
      promoteBtn.type = 'button';
      promoteBtn.className = `${PANEL_CLASS}-promote-btn`;
      promoteBtn.disabled = promoting || detailLoading;
      promoteBtn.textContent = promoting ? '提拔中…' : '提拔为对话';
      promoteBtn.addEventListener('click', () => {
        void promoteCurrentActivity(promoteBtn);
      });
      actions.appendChild(promoteBtn);
      metaCard.appendChild(actions);
    }

    wrap.appendChild(metaCard);

    if (detailLoading) {
      const state = doc.createElement('div');
      state.className = `${PANEL_CLASS}-empty`;
      state.textContent = '正在读取运行记录…';
      wrap.appendChild(state);
      bodyEl.appendChild(wrap);
      return;
    }

    if (detailError) {
      const errBox = doc.createElement('div');
      errBox.className = `${PANEL_CLASS}-detail-error`;
      errBox.textContent = `无法读取会话详情：${detailError}`;
      wrap.appendChild(errBox);
      bodyEl.appendChild(wrap);
      return;
    }

    const messages = Array.isArray(detail?.messages) ? detail.messages : [];
    if (messages.length === 0) {
      const empty = doc.createElement('div');
      empty.className = `${PANEL_CLASS}-empty`;
      empty.textContent = '该活动暂无可展示的对话消息。';
      wrap.appendChild(empty);
      bodyEl.appendChild(wrap);
      return;
    }

    const transcript = doc.createElement('div');
    transcript.className = `${PANEL_CLASS}-transcript`;

    for (const msg of messages) {
      const item = doc.createElement('div');
      const role = msg.role === 'user' ? 'user' : 'assistant';
      item.className = `${PANEL_CLASS}-msg is-${role}`;

      const roleEl = doc.createElement('div');
      roleEl.className = `${PANEL_CLASS}-msg-role`;
      roleEl.textContent = role === 'user' ? '指令' : '助手';
      item.appendChild(roleEl);

      const contentEl = doc.createElement('div');
      contentEl.className = `${PANEL_CLASS}-msg-content`;
      contentEl.textContent = msg.content;
      item.appendChild(contentEl);

      transcript.appendChild(item);
    }

    wrap.appendChild(transcript);
    bodyEl.appendChild(wrap);
  }

  function render() {
    updateEntryBadge();
    if (!panel || !bodyEl) return;

    const inDetail = Boolean(detailState);
    if (titleEl) {
      titleEl.textContent = inDetail
        ? (detailState?.activity?.label || activityTypeLabel(detailState?.activity?.type) || '活动详情')
        : '后台活动';
    }
    if (tabsEl) tabsEl.hidden = inDetail;
    if (refreshBtn) refreshBtn.hidden = inDetail;

    if (tabActivitiesBtn) {
      tabActivitiesBtn.className = `${PANEL_CLASS}-tab${activeTab === 'activities' ? ' is-active' : ''}`;
      tabActivitiesBtn.setAttribute('aria-selected', activeTab === 'activities' ? 'true' : 'false');
    }
    if (tabCronBtn) {
      tabCronBtn.className = `${PANEL_CLASS}-tab${activeTab === 'cron' ? ' is-active' : ''}`;
      tabCronBtn.setAttribute('aria-selected', activeTab === 'cron' ? 'true' : 'false');
    }

    bodyEl.innerHTML = '';
    if (inDetail) {
      renderDetail();
    } else if (activeTab === 'cron') {
      renderCronList();
    } else {
      renderActivitiesList();
    }
  }

  /** @param {ActivityEntry} row */
  async function openDetail(row) {
    if (disposed || !row?.id) return;
    const myDetailSeq = ++detailSeq;
    const gen = resetGen;
    detailState = {
      activity: row,
      loading: true,
      error: '',
      detail: null,
      promoting: false,
    };
    render();

    try {
      const detail = await client.getActivitySession(row.id);
      if (disposed || gen !== resetGen || myDetailSeq !== detailSeq || !detailState) return;
      detailState = {
        ...detailState,
        loading: false,
        detail,
      };
      render();
    } catch (err) {
      if (disposed || gen !== resetGen || myDetailSeq !== detailSeq || !detailState) return;
      detailState = {
        ...detailState,
        loading: false,
        error: err instanceof Error && err.message ? err.message : '读取失败',
      };
      render();
    }
  }

  /** @param {HTMLButtonElement} [btn] */
  async function promoteCurrentActivity(btn) {
    if (disposed || !detailState || detailState.promoting) return;
    const target = detailState.activity;
    if (!target?.id || !target.sessionFile) return;

    const gen = resetGen;
    const myDetailSeq = detailSeq;

    if (typeof confirmPromote === 'function') {
      const confirmed = await confirmPromote(target);
      if (!confirmed || disposed || gen !== resetGen || myDetailSeq !== detailSeq || !detailState) return;
    }

    detailState.promoting = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = '提拔中…';
    }

    try {
      const promoted = await client.promoteActivity(target.id);
      if (disposed || gen !== resetGen) return;

      activities = activities.filter((item) => item.id !== target.id);
      detailState = null;
      detailSeq += 1;
      updateEntryBadge();
      close();
      flash?.('已提拔为对话');
      onOpenSession?.({
        path: promoted.sessionPath,
        sessionPath: promoted.sessionPath,
        sessionId: promoted.sessionId,
        agentId: promoted.agentId,
        agentName: target.agentName || undefined,
        title: target.label || target.summary || undefined,
        namespace: 'home',
      });
    } catch (err) {
      if (disposed || gen !== resetGen) return;
      if (detailState && myDetailSeq === detailSeq) {
        detailState.promoting = false;
        render();
      } else if (btn) {
        btn.disabled = false;
        btn.textContent = '提拔为对话';
      }
      const message = err instanceof Error && err.message ? err.message : '提拔失败';
      flash?.(`提拔失败：${message}`);
    }
  }

  /**
   * 刷新后台活动（面板打开时同时拉取定时规则）。
   * 面板未打开时只静默刷新活动列表用于更新入口徽标。
   */
  async function refresh() {
    if (disposed) return;
    const mySeq = ++loadSeq;
    const gen = resetGen;
    loading = true;
    if (isOpen()) {
      setStatus('正在刷新…');
      if (refreshBtn) refreshBtn.disabled = true;
    }

    const includeCron = isOpen();
    const [actResult, cronResult] = await Promise.allSettled([
      client.listActivities(),
      includeCron ? client.listCronJobs() : Promise.resolve(null),
    ]);

    if (disposed || gen !== resetGen || mySeq !== loadSeq) return;
    loading = false;
    if (refreshBtn) refreshBtn.disabled = false;

    if (actResult.status === 'fulfilled') {
      activities = actResult.value.activities;
      activitiesError = '';
    } else {
      activitiesError = actResult.reason instanceof Error && actResult.reason.message
        ? actResult.reason.message
        : '读取活动失败';
    }

    if (includeCron) {
      if (cronResult.status === 'fulfilled' && cronResult.value) {
        cronJobs = cronResult.value.jobs;
        cronError = '';
      } else if (cronResult.status === 'rejected') {
        cronError = cronResult.reason instanceof Error && cronResult.reason.message
          ? cronResult.reason.message
          : '读取定时规则失败';
      }
    }

    render();
  }

  async function open() {
    if (disposed) return;
    const el = buildPanel();
    if (!el) return;
    detailState = null;
    detailSeq += 1;
    el.hidden = false;
    render();
    await refresh();
  }

  function close() {
    detailState = null;
    detailSeq += 1;
    if (panel) panel.hidden = true;
  }

  function isOpen() {
    return Boolean(panel && !panel.hidden);
  }

  function back() {
    if (!isOpen()) return false;
    if (detailState) {
      detailState = null;
      detailSeq += 1;
      render();
      return true;
    }
    close();
    return true;
  }

  function mount() {
    if (mounted || disposed) return;
    if (!doc || typeof doc.createElement !== 'function') return;
    const anchor = getElement('sessionList');
    const holder = anchor && anchor.parentNode ? anchor.parentNode : null;
    if (!holder) return;

    const btn = /** @type {HTMLButtonElement} */ (doc.createElement('button'));
    btn.type = 'button';
    btn.id = 'btnActivity';
    btn.className = 'activity-entry';
    btn.setAttribute('aria-label', '后台活动');

    const icon = doc.createElement('span');
    icon.className = 'activity-entry-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.appendChild(createActivityEntryIcon(doc));

    const label = doc.createElement('span');
    label.className = 'activity-entry-label';
    label.textContent = '后台活动';

    entryBadge = /** @type {HTMLSpanElement} */ (doc.createElement('span'));
    entryBadge.className = 'activity-entry-badge';
    entryBadge.hidden = true;

    const chevron = doc.createElement('span');
    chevron.className = 'activity-entry-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.appendChild(createSvgIcon(doc, 'chevron-right', { width: 15, height: 15 }));

    btn.appendChild(icon);
    btn.appendChild(label);
    btn.appendChild(entryBadge);
    btn.appendChild(chevron);
    btn.addEventListener('click', () => { void open(); });

    if (anchor && anchor.parentNode === holder) {
      holder.insertBefore(btn, anchor);
    } else {
      holder.appendChild(btn);
    }

    entryBtn = btn;
    mounted = true;
    updateEntryBadge();
  }

  function reset() {
    resetGen += 1;
    loadSeq += 1;
    detailSeq += 1;
    loading = false;
    activities = [];
    cronJobs = [];
    activitiesError = '';
    cronError = '';
    activeTab = 'activities';
    activityFilter = 'all';
    detailState = null;
    if (refreshBtn) refreshBtn.disabled = false;
    close();
    setStatus('');
    render();
  }

  function destroy() {
    if (disposed) return;
    reset();
    disposed = true;
    if (panel && typeof panel.remove === 'function') panel.remove();
    if (entryBtn && typeof entryBtn.remove === 'function') entryBtn.remove();
    panel = null;
    titleEl = null;
    refreshBtn = null;
    tabsEl = null;
    tabActivitiesBtn = null;
    tabCronBtn = null;
    statusEl = null;
    bodyEl = null;
    entryBtn = null;
    entryBadge = null;
    mounted = false;
  }

  return {
    mount,
    open,
    close,
    isOpen,
    back,
    refresh,
    reset,
    destroy,
  };
}
