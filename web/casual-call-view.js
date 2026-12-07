/* web/casual-call-view.js — 闲聊实时语音通话的界面层
 *
 * 只做三件事：
 *   1. 把状态机快照（CallSnapshot）画成通话全屏层、悬浮胶囊、能力缺口弹窗；
 *   2. 把用户点按翻译成回调（挂断 / 静音 / 打断 / 切卡 / 保存…）；
 *   3. 让「每秒一次的计时刷新」不牵动卡片与字幕的 DOM。
 *
 * 不 import 状态机、音频引擎、卡片控制器：这些一律由装配层注入。所以本文件能在假 DOM
 * 里单测，也能在真机上单独排查渲染问题。
 *
 * 卡片渲染走注入的 renderCard(card, mountEl)：同一个 cardId 只渲染一次，之后靠缓存复用，
 * 否则计时器每秒一次 setState 就会让卡片 iframe 每秒重载一遍。
 */

// 纯判定函数：不碰 DOM、不持状态。只为了让「哪些卡能存」与卡片层共用同一套口径，
// 避免在这里再写一份 block.type 判断然后两边慢慢跑偏。
import { isSaveableCallCard } from './casual-card-renderer.js';

/** 状态文案与胶囊配色都从 agentState 派生，别在多处各写一份。 */
const AGENT_STATE_TEXT = Object.freeze({
  idle: '已接通',
  listening: '在听你说话',
  thinking: '在想…',
  speaking: '正在说话',
});

const PHASE_TEXT = Object.freeze({
  checking: '正在准备…',
  connecting: '正在接通…',
  ending: '正在挂断…',
});

const CAPABILITY_TEXT = Object.freeze({
  streaming_asr: '需要支持实时边说边识别的语音识别服务',
  tts: '需要可用的语音合成与音色设置',
});

/**
 * 与 casual-view.js 的 formatCallDuration 同一套格式（MM:SS，超 1 小时 H:MM:SS）。
 * @param {number} ms
 * @returns {string}
 */
export function formatCallDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {Document} doc
 * @param {K} tag
 * @param {string} [className]
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(doc, tag, className) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return /** @type {HTMLElementTagNameMap[K]} */ (/** @type {unknown} */ (node));
}

/** 带文字的元素：审批条这类小结构用得多，省得每处都先建再赋 textContent。 */
function elText(doc, tag, className, content) {
  const node = el(doc, tag, className);
  node.textContent = content;
  return node;
}

/**
 * 图标按钮。图标缺失不该让整通电话挂掉，所以取不到就退化成空容器。
 * @param {Document} doc
 * @param {string} name
 * @param {{ createSvgIcon?: Function }} icons
 * @param {number} [size]
 */
function iconInto(doc, name, icons, size = 20) {
  const host = el(doc, 'span', 'casual-call-icon');
  try {
    if (icons && typeof icons.createSvgIcon === 'function') {
      host.appendChild(icons.createSvgIcon(doc, name, { width: size, height: size }));
    }
  } catch {
    // 未知图标名：留一个空 span，按钮依然可点
  }
  return host;
}

/**
 * 创建通话界面。
 *
 * @param {object} options
 * @param {Document} options.document
 * @param {() => void} [options.onHangup]
 * @param {(muted: boolean) => void} [options.onMute]
 * @param {(open: boolean) => void} [options.onCaptions]
 * @param {(mode: 'auto'|'manual') => void} [options.onBargeInMode]
 * @param {(route: 'speaker'|'earpiece') => void} [options.onRoute]
 * @param {() => void} [options.onCollapse]
 * @param {() => void} [options.onExpand]
 * @param {() => void} [options.onBargeIn]
 * @param {(index: number) => void} [options.onSelectCard]
 * @param {(expanded: boolean) => void} [options.onCardExpand]
 * @param {(cardId: string) => void} [options.onSaveCard]
 * @param {(card: object, mount: HTMLElement) => void} [options.renderCard]
 * @param {(text: string) => void} [options.onNotice]
 * @param {(decisionId: string, optionId: string) => void} [options.onAnswerApproval] 悬浮审批条上的选择
 * @param {{ createSvgIcon?: Function }} [options.icons]
 * @param {number} [options.captionFadeMs=3500] 胶囊转写条在说完之后的停留时长（0 = 不自动淡隐）
 */
export function createCasualCallView({
  document: doc,
  onHangup,
  onMute,
  onCaptions,
  onBargeInMode,
  onRoute,
  onCollapse,
  onExpand,
  onBargeIn,
  onSelectCard,
  onCardExpand,
  onSaveCard,
  renderCard,
  onNotice,
  onAnswerApproval,
  icons = {},
  captionFadeMs = 3500,
}) {
  if (!doc || typeof doc.createElement !== 'function') {
    throw new Error('createCasualCallView: document is required');
  }

  /** 当前快照：所有渲染都基于它，避免各处回调拿到过期数据。 */
  let state = {
    phase: 'idle',
    agentName: '',
    avatarUrl: '',
    durationMs: 0,
    agentState: 'listening',
    muted: false,
    captionsOpen: true,
    bargeInMode: 'auto',
    audioRoute: 'speaker',
    captions: [],
    cards: [],
    activeCardIndex: 0,
    cardExpanded: false,
    collapsed: false,
    missingCapabilities: null,
    error: null,
  };
  let hasNativeBridge = false;
  let capabilityOpen = false;

  /** 保存中的卡片：防连点。 */
  const savingCards = new Set();
  /** cardId → 已渲染的卡片容器（复用它，绝不每次重建）。 */
  const cardWrappers = new Map();
  /** 字幕 id → 行节点与内部文本节点。 */
  const captionNodes = new Map();

  /* ------------------------------------------------------------------ */
  /* DOM                                                                 */
  /* ------------------------------------------------------------------ */

  const root = el(doc, 'div', 'casual-call-root');

  /* ---- 全屏通话层 ---- */

  const overlay = el(doc, 'div', 'casual-call-overlay');
  overlay.hidden = true;

  const top = el(doc, 'div', 'casual-call-top');

  const collapseBtn = el(doc, 'button', 'casual-call-iconbtn');
  collapseBtn.type = 'button';
  collapseBtn.title = '收起通话画面';
  collapseBtn.setAttribute('aria-label', '收起通话画面');
  collapseBtn.appendChild(iconInto(doc, 'minimize', icons, 18));
  collapseBtn.addEventListener('click', () => {
    if (typeof onCollapse === 'function') onCollapse();
  });

  const topInfo = el(doc, 'div', 'casual-call-topinfo');
  const topName = el(doc, 'div', 'casual-call-topname');
  const topTimer = el(doc, 'div', 'casual-call-toptimer');
  topInfo.appendChild(topName);
  topInfo.appendChild(topTimer);

  const topSpacer = el(doc, 'span', 'casual-call-spacer');
  topSpacer.setAttribute('aria-hidden', 'true');

  const stateChip = el(doc, 'div', 'casual-call-chip');
  stateChip.dataset.state = 'listening';

  top.appendChild(collapseBtn);
  top.appendChild(topInfo);
  top.appendChild(topSpacer);
  top.appendChild(stateChip);

  const hero = el(doc, 'div', 'casual-call-hero');
  const avatarWrap = el(doc, 'div', 'casual-call-avatar');
  avatarWrap.dataset.state = 'listening';
  const avatarImg = el(doc, 'img', 'casual-call-avatar-img');
  avatarImg.hidden = true;
  avatarImg.alt = '';
  const avatarFallback = el(doc, 'span', 'casual-call-avatar-fallback');
  avatarFallback.hidden = true;
  avatarWrap.appendChild(avatarImg);
  avatarWrap.appendChild(avatarFallback);

  const heroName = el(doc, 'div', 'casual-call-hero-name');
  const heroHint = el(doc, 'div', 'casual-call-hero-hint');

  const bargeBtn = el(doc, 'button', 'casual-call-barge');
  bargeBtn.type = 'button';
  bargeBtn.textContent = '点按插话';
  bargeBtn.hidden = true;
  bargeBtn.addEventListener('click', () => {
    if (typeof onBargeIn === 'function') onBargeIn();
  });

  hero.appendChild(avatarWrap);
  hero.appendChild(heroName);
  hero.appendChild(heroHint);
  hero.appendChild(bargeBtn);

  /* ---- 卡片轨 ---- */

  const cardsEl = el(doc, 'section', 'casual-call-cards');
  cardsEl.hidden = true;

  const cardTabs = el(doc, 'div', 'casual-call-card-tabs');

  const cardStage = el(doc, 'div', 'casual-call-card-stage');
  const cardHolder = el(doc, 'div', 'casual-call-card-holder');
  const cardEmpty = el(doc, 'div', 'casual-call-card-empty');
  cardEmpty.textContent = '卡片加载中…';
  cardEmpty.hidden = true;
  cardHolder.appendChild(cardEmpty);

  const cardTools = el(doc, 'div', 'casual-call-card-tools');
  const expandBtn = el(doc, 'button', 'casual-call-card-btn');
  expandBtn.type = 'button';
  expandBtn.textContent = '展开查看';
  expandBtn.addEventListener('click', () => {
    if (typeof onCardExpand === 'function') onCardExpand(!state.cardExpanded);
  });

  const saveBtn = el(doc, 'button', 'casual-call-card-btn casual-call-card-save');
  saveBtn.type = 'button';
  saveBtn.textContent = '保存到聊天';
  saveBtn.addEventListener('click', () => {
    const card = state.cards[state.activeCardIndex];
    if (!card || card.savedToChat === true || savingCards.has(card.cardId)) return;
    savingCards.add(card.cardId);
    renderSaveBtn();
    if (typeof onSaveCard === 'function') onSaveCard(card.cardId);
  });

  cardTools.appendChild(expandBtn);
  cardTools.appendChild(saveBtn);
  cardStage.appendChild(cardHolder);
  cardStage.appendChild(cardTools);

  cardsEl.appendChild(cardTabs);
  cardsEl.appendChild(cardStage);

  /* ---- 字幕 ---- */

  const captionsEl = el(doc, 'section', 'casual-call-captions');
  captionsEl.hidden = true;
  const captionList = el(doc, 'div', 'casual-call-caption-list');
  captionsEl.appendChild(captionList);

  /* ---- 底部操作 ---- */

  const controls = el(doc, 'div', 'casual-call-controls');
  const auxRow = el(doc, 'div', 'casual-call-aux');

  /**
   * @param {string} iconName
   * @param {string} label
   * @returns {HTMLButtonElement}
   */
  function makeAuxButton(iconName, label) {
    const btn = el(doc, 'button', 'casual-call-auxbtn');
    btn.type = 'button';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.appendChild(iconInto(doc, iconName, icons, 20));
    const text = el(doc, 'span', 'casual-call-auxlabel');
    text.textContent = label;
    btn.appendChild(text);
    return btn;
  }

  const muteBtn = makeAuxButton('mic', '静音');
  muteBtn.addEventListener('click', () => {
    if (typeof onMute === 'function') onMute(!state.muted);
  });

  const captionsBtn = makeAuxButton('captions', '字幕');
  captionsBtn.addEventListener('click', () => {
    if (typeof onCaptions === 'function') onCaptions(!state.captionsOpen);
  });

  const bargeModeBtn = makeAuxButton('volume-2', '自动打断');
  bargeModeBtn.addEventListener('click', () => {
    const next = state.bargeInMode === 'manual' ? 'auto' : 'manual';
    if (typeof onBargeInMode === 'function') onBargeInMode(next);
    if (next === 'manual' && typeof onNotice === 'function') {
      onNotice('已开启防误打断，点按「点按插话」可打断');
    }
  });

  const routeBtn = makeAuxButton('earpiece', '听筒');
  routeBtn.hidden = true;
  routeBtn.addEventListener('click', () => {
    if (typeof onRoute === 'function') onRoute(state.audioRoute === 'speaker' ? 'earpiece' : 'speaker');
  });

  auxRow.appendChild(muteBtn);
  auxRow.appendChild(captionsBtn);
  auxRow.appendChild(bargeModeBtn);
  auxRow.appendChild(routeBtn);

  const hangupBtn = el(doc, 'button', 'casual-call-hangup');
  hangupBtn.type = 'button';
  hangupBtn.setAttribute('aria-label', '挂断');
  hangupBtn.title = '挂断';
  hangupBtn.appendChild(iconInto(doc, 'phone-off', icons, 26));
  hangupBtn.addEventListener('click', () => {
    if (typeof onHangup === 'function') onHangup();
  });

  controls.appendChild(auxRow);
  controls.appendChild(hangupBtn);

  overlay.appendChild(top);
  overlay.appendChild(hero);
  overlay.appendChild(cardsEl);
  overlay.appendChild(captionsEl);
  overlay.appendChild(controls);

  /* ---- 悬浮胶囊 ---- */

  const pill = el(doc, 'div', 'casual-call-pill');
  pill.hidden = true;

  const pillMain = el(doc, 'button', 'casual-call-pill-main');
  pillMain.type = 'button';
  pillMain.title = '回到通话';
  pillMain.setAttribute('aria-label', '回到通话界面');
  const pillDot = el(doc, 'span', 'casual-call-pill-dot');
  pillDot.setAttribute('aria-hidden', 'true');
  // 3 柱微型声波条：说话/聆听/静音/接通各自不同节奏，替代静态绿点
  for (let i = 0; i < 3; i += 1) {
    pillDot.appendChild(el(doc, 'span', 'casual-call-pill-bar'));
  }
  const pillName = el(doc, 'span', 'casual-call-pill-name');
  const pillTimer = el(doc, 'span', 'casual-call-pill-timer');
  pillMain.appendChild(pillDot);
  pillMain.appendChild(pillName);
  pillMain.appendChild(pillTimer);
  pillMain.addEventListener('click', () => {
    if (typeof onExpand === 'function') onExpand();
  });

  const pillHangup = el(doc, 'button', 'casual-call-pill-hangup');
  pillHangup.type = 'button';
  pillHangup.title = '挂断';
  pillHangup.setAttribute('aria-label', '挂断');
  pillHangup.appendChild(iconInto(doc, 'phone-off', icons, 13));
  pillHangup.addEventListener('click', () => {
    if (typeof onHangup === 'function') onHangup();
  });

  pill.appendChild(pillMain);
  pill.appendChild(pillHangup);

  /*
   * 胶囊正下方的单行实时转写条（1.6.30-beta）。
   * 只读不点：CSS 里对 `.casual-call-root > .casual-call-pill-caption` 显式 pointer-events: none，
   * 否则 .casual-call-root > * 的 auto 会让这条横在顶栏下方的浮条吃掉页面的滑动与点击。
   */
  const pillCaption = el(doc, 'div', 'casual-call-pill-caption');
  pillCaption.hidden = true;
  pillCaption.setAttribute('aria-live', 'polite');
  pillCaption.setAttribute('aria-atomic', 'true');
  const pillCaptionRole = el(doc, 'span', 'casual-call-pill-caption-role');
  const pillCaptionText = el(doc, 'span', 'casual-call-pill-caption-text');
  pillCaption.appendChild(pillCaptionRole);
  pillCaption.appendChild(pillCaptionText);

  /* ---- 能力缺口弹窗 ---- */

  const dialog = el(doc, 'div', 'casual-call-dialog');
  dialog.hidden = true;

  const dialogCard = el(doc, 'div', 'casual-call-dialog-card');
  const dialogTitle = el(doc, 'h3', 'casual-call-dialog-title');
  dialogTitle.textContent = '还差一点就能打电话了';
  const dialogDesc = el(doc, 'p', 'casual-call-dialog-desc');
  dialogDesc.textContent = '开始实时语音通话前，需要先在桌面端设置里准备好：';
  const dialogList = el(doc, 'ul', 'casual-call-dialog-list');
  const dialogAck = el(doc, 'button', 'casual-call-dialog-ok');
  dialogAck.type = 'button';
  dialogAck.textContent = '知道了';
  dialogAck.addEventListener('click', () => hideCapabilityDialog());

  dialogCard.appendChild(dialogTitle);
  dialogCard.appendChild(dialogDesc);
  dialogCard.appendChild(dialogList);
  dialogCard.appendChild(dialogAck);
  dialog.appendChild(dialogCard);

  root.appendChild(overlay);
  root.appendChild(pill);
  root.appendChild(pillCaption);
  root.appendChild(dialog);

  /* ------------------------------------------------------------------ */
  /* 审批悬浮条（通话中 host 请求授权时从顶部滑出）                        */
  /* ------------------------------------------------------------------ */

  const approvalHost = el(doc, 'div', 'casual-call-approval-host');
  approvalHost.hidden = true;
  const approvalCard = el(doc, 'div', 'casual-call-approval-toast');
  approvalHost.appendChild(approvalCard);
  root.appendChild(approvalHost);

  /** 当前展示的待决（队首一条）；approvalFeedback 是点完后的短暂反馈态。 */
  /** @type {{ id?: string, title?: string, summary?: string, options?: Array<{ id: string, label: string, primary?: boolean }> } | null} */
  let approvalItem = null;
  /** @type {{ id: string, label: string } | null} */
  let approvalFeedback = null;
  let approvalFeedbackTimer = null;
  let approvalCount = 0;
  function clearApprovalFeedbackTimer() {
    if (approvalFeedbackTimer !== null) {
      if (typeof clearTimeout === 'function') clearTimeout(approvalFeedbackTimer);
      approvalFeedbackTimer = null;
    }
  }

  /**
   * 审批条的对外入口：画完审批条后同步一次胶囊转写条。
   * 两条都挂在顶栏下方，审批条出现时转写条必须先让位（它 pointer-events: none，
   * 让位是为了别在视觉上叠成一坨），审批条收起且仍在说话时再恢复。
   */
  function renderApproval() {
    paintApproval();
    renderPillCaption(isPillVisible());
  }

  function paintApproval() {
    clearApprovalFeedbackTimer();
    approvalCard.replaceChildren();

    // 通话结束了就不能再浮在闲聊页上（待决仍可在闲聊的审批卡片里处理）
    const callAlive = state.phase !== 'idle';

    if (!approvalItem || !callAlive) {
      // 队列空了但刚批完：先把「✓ 已允许」停 450ms 再收起
      if (callAlive && approvalFeedback) {
        approvalHost.hidden = false;
        approvalCard.appendChild(elText(doc, 'div', 'casual-call-approval-done', `✓ ${approvalFeedback.label}`));
        if (typeof setTimeout === 'function') {
          approvalFeedbackTimer = setTimeout(() => {
            approvalFeedbackTimer = null;
            approvalFeedback = null;
            renderApproval();
          }, 450);
        }
        return;
      }
      approvalHost.hidden = true;
      return;
    }
    approvalHost.hidden = false;

    const head = el(doc, 'div', 'casual-call-approval-head');
    const badge = elText(doc, 'span', 'casual-call-approval-badge', '请求确认');
    head.appendChild(badge);
    if (approvalCount > 1) {
      head.appendChild(elText(doc, 'span', 'casual-call-approval-more', `+${approvalCount - 1}`));
    }
    approvalCard.appendChild(head);

    approvalCard.appendChild(elText(doc, 'div', 'casual-call-approval-title', approvalItem.title || '需要你确认'));
    if (approvalItem.summary) {
      approvalCard.appendChild(elText(doc, 'div', 'casual-call-approval-summary', approvalItem.summary));
    }

    if (approvalFeedback) {
      const done = elText(doc, 'div', 'casual-call-approval-done', `✓ ${approvalFeedback.label}`);
      approvalCard.appendChild(done);
      if (typeof setTimeout === 'function') {
        approvalFeedbackTimer = setTimeout(() => {
          approvalFeedbackTimer = null;
          approvalFeedback = null;
          renderApproval();
        }, 450);
      }
      return;
    }

    const row = el(doc, 'div', 'casual-call-approval-actions');
    for (const option of approvalItem.options || []) {
      const btn = el(doc, 'button', 'casual-call-approval-btn');
      btn.type = 'button';
      btn.textContent = option.label;
      if (option.primary) btn.classList.add('is-primary');
      if (approvalBusy) {
        btn.disabled = true;
        btn.textContent = '处理中…';
      }
      btn.addEventListener('click', () => {
        if (approvalBusy) return;
        if (typeof onAnswerApproval === 'function') {
          onAnswerApproval(approvalItem.id, option.id);
        }
      });
      row.appendChild(btn);
    }
    approvalCard.appendChild(row);
  }

  let approvalBusy = false;

  /**
   * 推进审批队列。
   * @param {{ items?: Array<object>, count?: number, busy?: boolean, feedback?: { id: string, label: string } | null }} next
   */
  function setApprovals(next = {}) {
    const items = Array.isArray(next.items) ? next.items : [];
    const nextBusy = next.busy === true;
    const nextCount = typeof next.count === 'number' ? next.count : items.length;
    const first = items[0] || null;
    const firstAny = /** @type {Record<string, any> | null} */ (first);

    // 先记下旧值：之前先赋值再比较，等价于自己跟自己比，永远为真，
    // 「处理中…」和 `+N` 计数就永远不更新。
    const prevBusy = approvalBusy;
    const prevCount = approvalCount;
    const prevId = approvalItem ? approvalItem.id : null;

    approvalBusy = nextBusy;
    approvalCount = nextCount;
    if (next.feedback !== undefined) approvalFeedback = next.feedback;

    const sameItem = Boolean(firstAny && prevId && firstAny.id === prevId);
    if (sameItem && prevBusy === nextBusy && prevCount === nextCount && next.feedback === undefined) {
      // 同一个待决、状态也没变：不重建 DOM，否则每秒重渲染会把按钮点成双击
      approvalItem = firstAny;
      return;
    }

    approvalItem = firstAny;
    if (!firstAny && next.feedback === undefined) approvalFeedback = null;
    renderApproval();
  }

  /* ------------------------------------------------------------------ */
  /* 渲染                                                                */
  /* ------------------------------------------------------------------ */

  function renderTop() {
    const phaseText = PHASE_TEXT[state.phase];
    topTimer.textContent = phaseText || formatCallDuration(state.durationMs);
    topName.textContent = state.agentName || '通话';
    const chipText = state.muted
      ? '麦克风已静音'
      : phaseText || AGENT_STATE_TEXT[state.agentState] || AGENT_STATE_TEXT.listening;
    stateChip.textContent = chipText;
    stateChip.dataset.state = state.muted ? 'muted' : state.agentState;
  }

  function renderHero() {
    heroName.textContent = state.agentName || '';
    const hint = state.phase === 'active'
      ? AGENT_STATE_TEXT[state.agentState] || AGENT_STATE_TEXT.listening
      : PHASE_TEXT[state.phase] || '';
    heroHint.textContent = state.muted && state.phase === 'active' ? '麦克风已静音' : hint;
    avatarWrap.dataset.state = state.phase === 'active' ? state.agentState : 'connecting';

    const url = typeof state.avatarUrl === 'string' ? state.avatarUrl : '';
    if (url) {
      avatarImg.src = url;
      avatarImg.hidden = false;
      avatarFallback.hidden = true;
    } else {
      avatarImg.hidden = true;
      if (typeof avatarImg.removeAttribute === 'function') avatarImg.removeAttribute('src');
      avatarFallback.hidden = false;
      avatarFallback.textContent = (state.agentName || '通').slice(0, 1);
    }

    const showBarge = state.bargeInMode === 'manual'
      && state.agentState === 'speaking'
      && state.phase === 'active';
    bargeBtn.hidden = !showBarge;
  }

  function renderControls() {
    muteBtn.classList.toggle('is-on', state.muted);
    muteBtn.title = state.muted ? '取消静音' : '静音';
    muteBtn.setAttribute('aria-label', state.muted ? '取消静音' : '静音');

    captionsBtn.classList.toggle('is-on', state.captionsOpen);
    captionsBtn.title = state.captionsOpen ? '关闭字幕' : '打开字幕';

    bargeModeBtn.classList.toggle('is-on', state.bargeInMode === 'manual');
    const bargeLabel = state.bargeInMode === 'manual' ? '防误打断' : '自动打断';
    bargeModeBtn.title = bargeLabel;
    bargeModeBtn.setAttribute('aria-label', bargeLabel);
    const bargeText = bargeModeBtn.querySelector('.casual-call-auxlabel');
    if (bargeText) bargeText.textContent = bargeLabel;

    routeBtn.hidden = !hasNativeBridge;
    const routeLabel = state.audioRoute === 'earpiece' ? '外放' : '听筒';
    routeBtn.title = routeLabel;
    routeBtn.setAttribute('aria-label', routeLabel);
    const routeText = routeBtn.querySelector('.casual-call-auxlabel');
    if (routeText) routeText.textContent = routeLabel;
  }

  /** 字幕按 id 增量更新：整块重建会让正在滚动的字幕跳。 */
  function renderCaptions() {
    const visible = state.captionsOpen && state.captions.length > 0 && state.phase !== 'idle';
    captionsEl.hidden = !visible;
    if (!visible) {
      // 不可见时不保留节点：字幕关掉 / 一通电话结束后还挂着几十行 DOM 是白占内存
      for (const entry of captionNodes.values()) entry.row.remove();
      captionNodes.clear();
      return;
    }

    const seen = new Set();
    const nearBottom = captionList.scrollHeight - captionList.scrollTop - captionList.clientHeight < 48;

    for (const caption of state.captions) {
      if (!caption || typeof caption.id !== 'string') continue;
      seen.add(caption.id);

      let entry = captionNodes.get(caption.id);
      if (!entry) {
        const row = el(doc, 'div', 'casual-call-caption');
        const role = el(doc, 'span', 'casual-call-caption-role');
        const text = el(doc, 'span', 'casual-call-caption-text');
        const tag = el(doc, 'span', 'casual-call-caption-tag');
        tag.hidden = true;
        row.appendChild(role);
        row.appendChild(text);
        row.appendChild(tag);
        captionList.appendChild(row);
        entry = { row, role, text, tag };
        captionNodes.set(caption.id, entry);
      }

      entry.row.dataset.role = caption.role === 'user' ? 'user' : 'assistant';
      entry.role.textContent = caption.role === 'user' ? '你' : state.agentName || '助手';
      if (entry.text.textContent !== caption.text) entry.text.textContent = caption.text;
      entry.row.classList.toggle('is-live', caption.live === true);
      entry.row.classList.toggle('is-unstable', caption.unstable === true);
      const interrupted = caption.interrupted === true;
      entry.tag.hidden = !interrupted;
      if (interrupted) entry.tag.textContent = '被打断';
    }

    for (const [id, entry] of captionNodes) {
      if (seen.has(id)) continue;
      entry.row.remove();
      captionNodes.delete(id);
    }

    if (nearBottom) captionList.scrollTop = captionList.scrollHeight;
  }

  function renderSaveBtn() {
    const card = state.cards[state.activeCardIndex];
    // task_card / chat_note 不能存：服务端 saveCallCardToCasual 会把任意 blockJson
    // 改写成 interactive_card + code:''，存下去就是一张空卡。直接不显示按钮。
    if (!isSaveableCallCard(card)) {
      saveBtn.hidden = true;
      saveBtn.disabled = true;
      return;
    }
    saveBtn.hidden = false;
    const saving = Boolean(card && savingCards.has(card.cardId));
    const saved = Boolean(card && card.savedToChat === true);
    saveBtn.disabled = saving || saved;
    saveBtn.textContent = saved ? '已保存' : saving ? '保存中…' : '保存到聊天';
    saveBtn.classList.toggle('is-saved', saved);
  }

  /**
   * 标签栏只在「卡片集合或激活项」真的变了时才重建。
   *
   * 它是每秒一次的计时器刷新链上的一个环节：全量重建会让标签失去焦点、
   * 按钮的按压/高亮动画从头来过，而绝大多数秒里其实什么都没变。
   */
  let cardTabsSignature = '';

  function renderCardTabs() {
    const needsTabs = state.cards.length > 1;
    cardTabs.hidden = !needsTabs;
    if (!needsTabs) {
      if (cardTabsSignature !== '') {
        cardTabs.textContent = '';
        cardTabsSignature = '';
      }
      return;
    }

    const signature = `${state.activeCardIndex}\u0000${state.cards.map((card) => card.title || '').join('\u0001')}`;
    if (signature === cardTabsSignature) return;
    cardTabsSignature = signature;
    cardTabs.textContent = '';

    state.cards.forEach((card, index) => {
      const tab = el(doc, 'button', 'casual-call-card-tab');
      tab.type = 'button';
      tab.dataset.index = String(index);
      tab.classList.toggle('is-active', index === state.activeCardIndex);
      tab.textContent = card.title || `卡片 ${index + 1}`;
      tab.addEventListener('click', () => {
        if (typeof onSelectCard === 'function') onSelectCard(index);
      });
      cardTabs.appendChild(tab);
    });
  }

  /**
   * 卡片区：每个 cardId 只渲染一次，切卡只是把缓存节点换进容器。
   * 这是「计时器每秒刷新不得重载卡片」的唯一实现点。
   */
  function renderCards() {
    const hasCards = state.cards.length > 0 && state.phase !== 'idle';
    cardsEl.hidden = !hasCards;
    cardsEl.classList.toggle('is-expanded', state.cardExpanded === true);
    expandBtn.textContent = state.cardExpanded ? '收起' : '展开查看';
    if (!hasCards) return;

    const index = Math.min(Math.max(0, state.activeCardIndex), state.cards.length - 1);
    const card = state.cards[index];
    if (!card) return;

    renderCardTabs();

    let entry = cardWrappers.get(card.cardId);
    if (!entry) {
      const wrapper = el(doc, 'div', 'casual-call-card');
      wrapper.dataset.cardId = card.cardId;
      let handle = null;
      cardEmpty.hidden = true;
      try {
        if (typeof renderCard === 'function') handle = renderCard(card, wrapper);
      } catch (cause) {
        const failed = el(doc, 'div', 'casual-call-card-failed');
        failed.textContent = `卡片加载失败：${cause && cause.message ? cause.message : '未知错误'}`;
        wrapper.appendChild(failed);
      }
      entry = {
        wrapper,
        cardRef: card,
        update: handle && typeof handle.update === 'function' ? handle.update : null,
        dispose: handle && typeof handle.dispose === 'function' ? handle.dispose : null,
      };
      cardWrappers.set(card.cardId, entry);
    } else if (entry.cardRef !== card) {
      // card_update / 重推到了：引用变了才原地刷新。
      // 每秒计时器 tick 不会产生新引用，所以这条分支不会被反复触发。
      if (typeof entry.update === 'function') {
        try {
          entry.update(card);
        } catch {
          // 原地更新失败不能影响通话本体
        }
      }
      entry.cardRef = card;
    }

    const wrapper = entry.wrapper;

    // 只换可见的那一个，其它缓存节点先摘下来（不销毁，切回来不用重建）
    if (wrapper.parentNode !== cardHolder) {
      for (const child of [...cardHolder.children]) {
        if (child !== cardEmpty) cardHolder.removeChild(child);
      }
      cardHolder.appendChild(wrapper);
    }

    renderSaveBtn();
  }

  function renderPill() {
    const active = state.phase === 'connecting' || state.phase === 'active' || state.phase === 'ending';
    const show = active && state.collapsed === true;
    pill.hidden = !show;
    renderPillCaption(show);
    if (!show) return;
    pillName.textContent = state.agentName || '通话中';
    pillTimer.textContent = PHASE_TEXT[state.phase] || formatCallDuration(state.durationMs);
    pillDot.dataset.state = state.phase === 'connecting'
      ? 'connecting'
      : state.muted
        ? 'muted'
        : state.agentState === 'speaking'
          ? 'speaking'
          : state.agentState === 'thinking'
            ? 'thinking'
            : 'active';
  }

  /* ---- 胶囊下方单行转写条 ------------------------------------------- */

  /** 转写条当前内容的签名：只有它变了才允许刷新文案并重置淡隐计时。 */
  let pillCaptionSignature = '';
  /** 这条字幕是否已经过期（淡隐过）。过期后只能用「新字幕」唤醒。 */
  let pillCaptionExpired = false;
  /** @type {any} 浏览器里是 number，Node 单测里是带 unref 的 Timeout 对象 */
  let pillCaptionTimer = null;

  function clearPillCaptionTimer() {
    if (pillCaptionTimer !== null) {
      if (typeof clearTimeout === 'function') clearTimeout(pillCaptionTimer);
      pillCaptionTimer = null;
    }
  }

  /**
   * 启动淡隐计时。只在「还没过期、还不是 live、当前没有计时器」时补一次，
   * 这样审批条 / captionsOpen 把计时器清掉后，恢复显示时还能重新计时，
   * 不会留下一条永远不淡隐的僵尸字幕。
   */
  function schedulePillCaptionFade() {
    if (pillCaptionTimer !== null || pillCaptionExpired) return;
    if (captionFadeMs <= 0 || typeof setTimeout !== 'function') return;
    pillCaptionTimer = setTimeout(() => {
      pillCaptionTimer = null;
      pillCaptionExpired = true;
      pillCaption.hidden = true;
      pillCaption.classList.remove('is-visible');
    }, captionFadeMs);
    // 定时器不能把页面/进程吊住（Node 单测与后台预热环境都要能自然退出）
    pillCaptionTimer?.unref?.();
  }

  /** 从字幕末尾向前找第一条有文字的；找不到返回 null。 */
  function latestCaption() {
    const captions = Array.isArray(state.captions) ? state.captions : [];
    for (let i = captions.length - 1; i >= 0; i -= 1) {
      const caption = captions[i];
      if (!caption || typeof caption.text !== 'string') continue;
      if (!caption.text.trim()) continue;
      return caption;
    }
    return null;
  }

  /**
   * 画胶囊下方的转写条。
   *
   * 关键约束（每秒一次的计时 tick 会反复调到这里）：
   *   - 只在「最新非空字幕的签名（id + role + text + live）」真的变化时才刷新文案、重置定时器，
   *     否则 tick 会把已经淡隐的旧字幕重新唤醒；
   *   - 定时器一定 unref，且在收起解除 / 字幕关闭 / 通话结束 / 审批条弹出 / destroy 时清掉。
   *
   * @param {boolean} showPill 胶囊此刻是否可见
   */
  function renderPillCaption(showPill) {
    const latest = latestCaption();
    const canShow = showPill
      && state.captionsOpen !== false
      && approvalHost.hidden === true
      && Boolean(latest);

    if (!canShow) {
      clearPillCaptionTimer();
      pillCaption.hidden = true;
      pillCaption.classList.remove('is-visible');
      // 回到全屏 / 通话结束：连「淡隐过」这个状态一起复位，下次收起从干净状态开始
      if (!showPill) {
        pillCaptionSignature = '';
        pillCaptionExpired = false;
      }
      return;
    }

    const caption = /** @type {{ id?: string, role?: string, text: string, live?: boolean }} */ (latest);
    const trimmed = caption.text.trim();
    const sig = `${caption.id ?? ''}\u0000${caption.role ?? ''}\u0000${trimmed}\u0000${caption.live === true ? 1 : 0}`;

    if (sig !== pillCaptionSignature) {
      pillCaptionSignature = sig;
      pillCaptionExpired = false;
      pillCaptionRole.textContent = caption.role === 'user' ? '你' : (state.agentName || '助手');
      pillCaptionText.textContent = trimmed;
      pillCaption.dataset.role = caption.role === 'user' ? 'user' : 'assistant';
      pillCaption.classList.toggle('is-live', caption.live === true);

      clearPillCaptionTimer();
      // live（还在说）不设到期；说完了才给它 captionFadeMs 让用户读完。
      if (caption.live !== true) schedulePillCaptionFade();
    }

    // 审批条 / captionsOpen 曾在淡隐前打断过显示：恢复时签名没变，
    // 但计时器已被清掉，这里必须补启，否则字幕会永久挂在屏幕上。
    if (caption.live !== true) schedulePillCaptionFade();

    const visible = !pillCaptionExpired;
    pillCaption.hidden = !visible;
    pillCaption.classList.toggle('is-visible', visible);
  }

  function renderOverlay() {
    const active = state.phase !== 'idle';
    overlay.hidden = !active || state.collapsed === true;
    if (overlay.hidden) return;
    root.dataset.phase = state.phase;
    renderTop();
    renderHero();
    renderControls();
    renderCards();
    renderCaptions();
  }

  /**
   * 应用一份新快照。幂等：同一份快照来回传不会制造差异。
   * @param {object} snapshot
   */
  function setState(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    const prevCards = state.cards;
    const prevPhase = state.phase;
    state = { ...state, ...snapshot };
    if (!Array.isArray(state.captions)) state.captions = [];
    if (!Array.isArray(state.cards)) state.cards = [];
    // 通话结束：悬浮审批条不能留在闲聊页上（待决仍能在闲聊卡片里批）
    if (prevPhase !== 'idle' && state.phase === 'idle' && approvalHost) {
      clearApprovalFeedbackTimer();
      approvalFeedback = null;
      approvalHost.hidden = true;
    }
    if (state.cards !== prevCards) {
      // 卡片被换掉（新一通电话 / reset）：旧缓存连同之前的保存态一起作废
      const liveIds = new Set(state.cards.map((card) => card.cardId));
      for (const id of [...cardWrappers.keys()]) {
        if (liveIds.has(id)) continue;
        const entry = cardWrappers.get(id);
        if (entry && typeof entry.dispose === 'function') {
          try {
            entry.dispose();
          } catch {
            // 释放失败不能拦住后续清理
          }
        }
        cardWrappers.delete(id);
      }
      for (const id of [...savingCards]) {
        if (!liveIds.has(id)) savingCards.delete(id);
      }
    }
    if (state.phase === 'idle') savingCards.clear();
    renderOverlay();
    renderPill();
  }

  /** 保存完成（成功或失败）后解除按钮的「保存中」。 */
  function setCardSaving(cardId, saving) {
    if (saving) savingCards.add(cardId);
    else savingCards.delete(cardId);
    renderSaveBtn();
  }

  function showCapabilityDialog(missing) {
    const list = Array.isArray(missing) ? missing : [];
    dialogList.textContent = '';
    for (const entry of list) {
      const text = CAPABILITY_TEXT[entry];
      if (!text) continue;
      const li = el(doc, 'li', 'casual-call-dialog-item');
      li.textContent = text;
      dialogList.appendChild(li);
    }
    if (!dialogList.children.length) {
      const li = el(doc, 'li', 'casual-call-dialog-item');
      li.textContent = '需要先在桌面端准备实时语音服务';
      dialogList.appendChild(li);
    }
    capabilityOpen = true;
    dialog.hidden = false;
    return true;
  }

  function hideCapabilityDialog() {
    if (!capabilityOpen) return false;
    capabilityOpen = false;
    dialog.hidden = true;
    return true;
  }

  function isOverlayOpen() {
    return overlay.hidden !== true;
  }

  function isPillVisible() {
    return pill.hidden !== true;
  }

  function isCapabilityOpen() {
    return capabilityOpen;
  }

  function setNativeBridgeAvailable(available) {
    hasNativeBridge = available === true;
    renderControls();
  }

  function destroy() {
    for (const entry of captionNodes.values()) entry.row.remove();
    captionNodes.clear();
    for (const entry of cardWrappers.values()) {
      if (entry && typeof entry.dispose === 'function') {
        try {
          entry.dispose();
        } catch {
          // 单个卡片释放失败不能拦住视图销毁
        }
      }
    }
    cardWrappers.clear();
    savingCards.clear();
    // 反馈态定时器也要清：否则视图拆了还会在 450ms 后去动已不在文档里的节点
    clearApprovalFeedbackTimer();
    // 转写条的淡隐定时器同理：视图没了还去改 hidden 就是动已摘掉的节点
    clearPillCaptionTimer();
    pillCaption.hidden = true;
    pillCaption.classList.remove('is-visible');
    pillCaptionSignature = '';
    pillCaptionExpired = false;
    if (root.parentNode) root.parentNode.removeChild(root);
  }

  return {
    root,
    setState,
    setCardSaving,
    setNativeBridgeAvailable,
    setApprovals,
    showCapabilityDialog,
    hideCapabilityDialog,
    isOverlayOpen,
    isPillVisible,
    /** 胶囊下方那条单行转写条此刻是否可见（供单测与调试）。 */
    isPillCaptionVisible: () => pillCaption.hidden !== true,
    isCapabilityOpen,
    destroy,
    /** 测试与调试用：当前快照。 */
    getState: () => state,
  };
}
