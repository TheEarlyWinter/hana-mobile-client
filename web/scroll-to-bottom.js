/* web/scroll-to-bottom.js — 「回到最新」按钮
 *
 * 长会话往上翻了几十屏之后，回底部只能一路往下滑。按钮很小，但有三件事容易做错，
 * 所以单独成模块，不和渲染器搅在一起：
 *
 * 1. 显隐判定跟「贴底」不是一回事。
 *    scroll-pin 关心的是「新内容来了要不要跟着走」，阈值 48 / 160 那种「算不算贴着底」；
 *    按钮关心的是「离底部够远了才出现」（几百像素）。两个口径共用一个阈值就会互相拖累：
 *    按钮冒出来的位置贴着底，点了等于没点。
 *
 * 2. 滚动回调里只读一次几何。
 *    scroll 事件在手指滑动时每帧都来，读 scrollHeight / clientHeight 会触发样式与布局结算。
 *    所以回调里不直接算，先排一帧，一帧里把要的几何一次读完、再改 class；连续滚动不会变成
 *    「读-写-读-写」的抖动。监听必须是 {passive:true}：我们不打算拦滚动，就别让浏览器
 *    等我们。
 *
 * 3. 按钮不能挂在消息容器里。
 *    切会话时 conversation-controller 直接对 #transcript 做 innerHTML = ''，挂进去的按钮
 *    会跟着没掉。所以滚动容器只用来量几何，按钮由调用方给挂载点（聊天页给输入岛，浮在它
 *    上沿），两者分开。
 *
 * 不碰的东西：不改 scroll-pin 的规则，不接管「跳到底」怎么做（调用方传 onJump），
 * 不认识会话和消息，只认几何。
 */

/** 离底部超过这么多像素才显示按钮。一屏大概 700–900px，600 大约「不到一屏」就该出现了。 */
export const DEFAULT_SHOW_DISTANCE = 600;

/** 可见状态下按钮上的修饰类（样式在 style.css 的 .scroll-bottom-btn）。 */
const VISIBLE_CLASS = 'is-visible';
const BUTTON_CLASS = 'scroll-bottom-btn';

/** 向下箭头：跟 .send-btn 的箭头同一套 viewBox 与线宽，视觉上是一家人。 */
const ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
  + ' stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M12 5v14"/><path d="M5 12l7 7 7-7"/></svg>';

/**
 * 量几何时用到的三个数（就是滚动容器的同名属性）。
 * @typedef {{scrollHeight?: number, scrollTop?: number, clientHeight?: number}} ScrollMetrics
 */

/**
 * 距底部还有多少像素。内容比视口还短时是 0（不是负数），否则空列表会被算成「离得很远」。
 * @param {ScrollMetrics|null|undefined} metrics
 * @returns {number}
 */
export function distanceFromBottom(metrics) {
  const m = metrics || {};
  const total = Number(m.scrollHeight) || 0;
  const top = Number(m.scrollTop) || 0;
  const view = Number(m.clientHeight) || 0;
  return Math.max(0, total - top - view);
}

/**
 * 该不该显示按钮：离底部超过阈值才算「翻远了」。
 * 纯函数，只有这一份判定，视图和测试都走它。
 * @param {ScrollMetrics|null|undefined} metrics
 * @param {number} [threshold] 默认 DEFAULT_SHOW_DISTANCE
 * @returns {boolean}
 */
export function shouldShow(metrics, threshold = DEFAULT_SHOW_DISTANCE) {
  const limit = Number.isFinite(threshold) ? Math.max(0, Number(threshold)) : DEFAULT_SHOW_DISTANCE;
  return distanceFromBottom(metrics) > limit;
}

/**
 * 「回到最新」按钮的控制器。
 *
 * @param {object} [options]
 * @param {Element|null} [options.container] 滚动容器（固定注入）
 * @param {() => (Element|null)} [options.getContainer] 滚动容器（每次现取，容器可能被替换时用）
 * @param {() => void} [options.onJump] 点下去要做什么（聊天页传 scrollToBottom）。
 *   不传也能用：按钮只负责把「想回到底部」这个意图说出来。
 * @param {number} [options.threshold] 离底部超过多少像素才显示
 * @param {Element|null} [options.mount] 按钮挂到哪儿（通常在输入岛里，浮在它上沿）。
 *   不给就进「纯逻辑模式」：照常量几何、照调 onJump，但不往 DOM 里塞任何东西——
 *   没有挂载点的按钮没有位置可言，挂到别处只会是半成品。
 * @param {Document} [options.doc] 建元素用的 document（测试注入假 DOM）
 * @param {((fn: Function) => void)|null} [options.raf] 下一帧回调（默认 requestAnimationFrame）
 * @param {string} [options.label] 无障碍标签，默认「回到最新」
 * @returns {{
 *   element: Element,
 *   threshold: number,
 *   attach: () => boolean,
 *   detach: () => void,
 *   destroy: () => void,
 *   sync: () => boolean,
 *   reset: () => void,
 *   isVisible: () => boolean
 * }}
 */
export function createScrollToBottom({
  container = null,
  getContainer = null,
  onJump = null,
  threshold = DEFAULT_SHOW_DISTANCE,
  mount = null,
  doc = globalThis.document,
  raf = null,
  label = '回到最新',
} = {}) {
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('createScrollToBottom 需要一个能 createElement 的 document');
  }

  const fixedContainer = container || null;
  const readContainer = typeof getContainer === 'function' ? getContainer : () => fixedContainer;
  const jump = typeof onJump === 'function' ? onJump : null;
  const limit = Number.isFinite(threshold) ? Math.max(0, Number(threshold)) : DEFAULT_SHOW_DISTANCE;
  const scheduleFrame = resolveRaf(raf);
  const mountPoint = mount || null;

  /** 按钮节点建一次就够：切会话只改显隐，重建会丢焦点、也会让动画从头来过。 */
  const button = buildButton(doc, label);

  let visible = false;
  /** 已经绑过 scroll 的那个容器（重复 attach 不许绑出两份监听）。 */
  let bound = null;
  /** 按钮当前挂在谁身上；null 表示还没挂上（挂载点还没上屏）。 */
  let host = null;
  /** 这一帧已经排过一次同步，滚动再密也只算一趟。 */
  let framePending = false;

  /**
   * 挂载点只认调用方给的那一个。没有就不挂（见 JSDoc 里的纯逻辑模式）：
   * 退到容器父节点或 body 都会得到一个位置不对的按钮，比没有更让人纳闷。
   */
  function mountButton() {
    if (host) return true;
    if (!mountPoint || typeof mountPoint.appendChild !== 'function') return false;
    host = mountPoint;
    host.appendChild(button);
    return true;
  }

  /**
   * 真正改状态的地方：一个入口，避免「visible 变量」和「DOM 上的类」各说各话。
   * 隐藏时同时退出 tab 序列、别念给读屏：它只是个快捷键，不是内容。
   * @param {boolean} next
   */
  function apply(next) {
    const on = Boolean(next);
    if (on === visible) return;
    visible = on;
    button.classList.toggle(VISIBLE_CLASS, on);
    if (on) {
      button.removeAttribute('aria-hidden');
      button.tabIndex = 0;
    } else {
      button.setAttribute('aria-hidden', 'true');
      button.tabIndex = -1;
    }
  }

  /**
   * 按当前几何摆正显隐。一次读全部、之后只写 class——滚动回调里读写成对出现就是强制布局。
   * @returns {boolean} 现在是不是显示着
   */
  function sync() {
    framePending = false;
    const box = readContainer();
    if (!box) {
      apply(false);
      return visible;
    }
    const on = shouldShow({
      scrollHeight: box.scrollHeight,
      scrollTop: box.scrollTop,
      clientHeight: box.clientHeight,
    }, limit);
    apply(on);
    return visible;
  }

  function schedule() {
    if (framePending) return;
    framePending = true;
    scheduleFrame(sync);
  }

  /** scroll 的落点：只排队，不在事件里读几何。 */
  function onScroll() {
    schedule();
  }

  function onClick(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    // 先收起来再跳：等跳完再看 scroll 才收的话，滚动那一整段按钮还挂着，像没点中。
    // 跳到底之后位置本来就变了，下一次 scroll（或 reset 之后的一帧）会把它摆回正确状态。
    apply(false);
    if (!jump) return;
    try {
      jump();
    } catch {
      // 跳转失败不该把按钮留在「已隐藏且不会再更新」的坏状态里；下一次滚动会自己摆正。
    }
  }

  button.addEventListener('click', onClick);

  /**
   * 绑定容器的 scroll 事件并挂上按钮。
   * @returns {boolean} 容器是否已经绑上（容器没上屏时返回 false，下次再试）
   */
  function attach() {
    const box = readContainer();
    if (box && typeof box.addEventListener === 'function' && bound !== box) {
      detach();
      box.addEventListener('scroll', onScroll, { passive: true });
      bound = box;
    }
    mountButton();
    // 首屏 / 换会话之后不该等到第一次滚动才给答案。
    schedule();
    return Boolean(box) && bound === box;
  }

  /** 解绑滚动（不改 DOM、不动按钮）：视图被收起时用。 */
  function detach() {
    if (bound && typeof bound.removeEventListener === 'function') {
      bound.removeEventListener('scroll', onScroll);
    }
    bound = null;
  }

  /** 整个销毁：解绑 + 把按钮从 DOM 摘掉。 */
  function destroy() {
    detach();
    visible = false;
    if (host && button.parentNode === host && typeof host.removeChild === 'function') {
      host.removeChild(button);
    } else if (button.parentNode && typeof button.remove === 'function') {
      button.remove();
    }
    host = null;
  }

  /**
   * 整页替换（切会话 / 首屏重载）之后调用：先把按钮收掉，下一帧按新内容重新判定。
   * 为什么不是「清屏就永久隐藏」：按阅读记忆打开会话时视口可能停在历史中间，
   * 那时按钮本来就该在。所以要的是「摆正」，不是「关掉」。
   */
  function reset() {
    apply(false);
    schedule();
  }

  return {
    element: button,
    threshold: limit,
    attach,
    detach,
    destroy,
    sync,
    reset,
    isVisible: () => visible,
  };
}

/**
 * @param {Document} doc
 * @param {string} label
 * @returns {HTMLButtonElement}
 */
function buildButton(doc, label) {
  const btn = doc.createElement('button');
  btn.className = BUTTON_CLASS;
  btn.setAttribute('type', 'button');
  btn.setAttribute('aria-label', label);
  // 初始不可见：不进 tab 序列、不念给读屏（可见时由 apply 打开）。
  btn.setAttribute('aria-hidden', 'true');
  btn.tabIndex = -1;
  btn.innerHTML = ICON;
  return btn;
}

/** @param {((fn: Function) => void)|null} injected */
function resolveRaf(injected) {
  if (typeof injected === 'function') return injected;
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  if (typeof g.requestAnimationFrame === 'function') {
    return (fn) => g.requestAnimationFrame(fn);
  }
  return (fn) => fn();
}

const DEFAULT_INITIAL_SETTLE_MS = 5000;
const DEFAULT_CARD_TRANSITION_FOLLOWUP_MS = 220;

/**
 * 初始进会话的异步撑高贴底守卫。
 *
 * 场景：长对话末尾含大交互卡片（iframe / package card）或图片时，首屏历史落地后
 * `scrollToBottom(true)` 会先执行，但卡片的异步 HEAD / SHA-256 挂载以及 iframe 内部
 * `__hanaCardHeight` 高度撑开往往发生在几十到上千毫秒之后，导致首屏停在半途、右下角悬出 `↓`。
 *
 * 契约：
 *   - 只在未恢复非底部阅读记忆、进入会话尾巴时由装配层 `arm()`；
 *   - 窗口期内若用户主动上滑（scrollTop 明显变小且非内容缩短所致）或向上滚轮，立刻 `disarm()`；
 *   - 卡片挂载（onCardLayout）、`__hanaCardHeight` 消息、图片/iframe load 或 ResizeObserver
 *     触发布局增长时自动补滚到底并通知 `onSettled()` 收掉 `↓`；
 *   - 切换会话 / 加载更早页 / 超出窗口期 / dispose 时自动解除全部监听。
 *
 * @param {object} [options]
 * @param {HTMLElement|null} [options.container]
 * @param {(() => HTMLElement|null)|null} [options.getContainer]
 * @param {((force?: boolean) => void)|null} [options.scrollToBottom]
 * @param {(() => void)|null} [options.onSettled]
 * @param {(() => boolean)|null} [options.isPinned]
 * @param {() => number} [options.now]
 * @param {(fn: Function, ms: number) => any} [options.setTimer]
 * @param {(id: any) => void} [options.clearTimer]
 * @param {((fn: Function) => void)|null} [options.raf]
 * @param {any} [options.windowObj]
 * @param {any} [options.ResizeObserverCtor]
 * @param {number} [options.maxWindowMs]
 * @param {number} [options.transitionFollowupMs]
 */
export function createInitialBottomSettler({
  container = null,
  getContainer = null,
  scrollToBottom = null,
  onSettled = null,
  /**
   * 滚动意图的真相来源（scrollPin.isPinned），首屏补位前先问它。
   *
   * 为什么不能只看几何：位置判断用的是 2px 容差，而流式输出每 ~75ms 就贴一次底，
   * 慢速上滑的位移会被基线重置抹平。手势意图（连同它的粘性）比几何可靠。
   * 不传时退回到原来的 hasScrolledUp 判定，单独使用本模块的场合不受影响。
   */
  isPinned = null,
  now = () => Date.now(),
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
  raf = null,
  windowObj = typeof window !== 'undefined' ? window : null,
  ResizeObserverCtor = typeof globalThis !== 'undefined' ? globalThis.ResizeObserver : null,
  maxWindowMs = DEFAULT_INITIAL_SETTLE_MS,
  transitionFollowupMs = DEFAULT_CARD_TRANSITION_FOLLOWUP_MS,
} = {}) {
  const scheduleFrame = resolveRaf(raf);
  const readContainer = () => (typeof getContainer === 'function' ? getContainer() : container);

  let armed = false;
  let armedAt = 0;
  let lastScrollTop = 0;
  let lastScrollHeight = 0;
  let ignoringScroll = false;
  let frameScheduled = false;
  let boundBox = null;
  let boundWin = null;
  let windowTimer = null;
  let followupTimer = null;
  let resizeObserver = null;
  const observedNodes = new Set();

  function clearOneTimer(id) {
    if (id == null) return;
    try { clearTimer(id); } catch {}
  }

  function unrefIfPossible(id) {
    if (id && typeof id === 'object' && typeof id.unref === 'function') {
      try { id.unref(); } catch {}
    }
  }

  function metricsOf(box) {
    return {
      top: Number(box?.scrollTop) || 0,
      height: Number(box?.scrollHeight) || 0,
      client: Number(box?.clientHeight) || 0,
    };
  }

  function hasScrolledUp(m) {
    return m.top < lastScrollTop - 2 && m.height >= lastScrollHeight - 2;
  }

  function catchUp() {
    frameScheduled = false;
    if (!armed) return;
    if (now() - armedAt > maxWindowMs) {
      disarm();
      return;
    }
    const box = readContainer();
    if (!box) {
      disarm();
      return;
    }
    const before = metricsOf(box);
    // 手势意图优先：用户已经脱钩（慢滑也算）就别再补这一帧。
    const userLeft = typeof isPinned === 'function' ? !isPinned() : hasScrolledUp(before);
    if (userLeft) {
      disarm();
      return;
    }
    ignoringScroll = true;
    try {
      if (typeof scrollToBottom === 'function') scrollToBottom(true);
    } finally {
      ignoringScroll = false;
    }
    const after = metricsOf(box);
    lastScrollTop = after.top;
    lastScrollHeight = after.height;
    if (typeof onSettled === 'function') {
      try { onSettled(); } catch {}
    }
  }

  function scheduleCatchUp(withFollowup = false) {
    if (!armed) return;
    if (now() - armedAt > maxWindowMs) {
      disarm();
      return;
    }
    if (!frameScheduled) {
      frameScheduled = true;
      scheduleFrame(catchUp);
    }
    if (withFollowup && transitionFollowupMs > 0) {
      clearOneTimer(followupTimer);
      followupTimer = setTimer(() => {
        followupTimer = null;
        if (!armed) return;
        scheduleFrame(catchUp);
      }, transitionFollowupMs);
      unrefIfPossible(followupTimer);
    }
  }

  function onScroll() {
    if (!armed || ignoringScroll) return;
    const box = readContainer();
    if (!box) {
      disarm();
      return;
    }
    const m = metricsOf(box);
    if (hasScrolledUp(m)) {
      disarm();
      return;
    }
    lastScrollTop = m.top;
    lastScrollHeight = m.height;
  }

  function onWheel(event) {
    if (!armed) return;
    if (Number(event?.deltaY) < 0) disarm();
  }

  function onLoadCapture() {
    if (!armed) return;
    scheduleCatchUp(true);
  }

  function onWindowMessage(event) {
    if (!armed) return;
    const data = event?.data;
    if (!data || typeof data !== 'object' || typeof data.__hanaCardHeight !== 'number') return;
    Promise.resolve().then(() => {
      if (armed) scheduleCatchUp(true);
    });
  }

  function observeNode(node) {
    if (!armed || !node || typeof ResizeObserverCtor !== 'function') return;
    if (!resizeObserver) {
      try {
        resizeObserver = new ResizeObserverCtor(() => {
          if (armed) scheduleCatchUp(false);
        });
      } catch {
        resizeObserver = null;
        return;
      }
    }
    const targets = [node];
    if (typeof node.querySelectorAll === 'function') {
      for (const frame of Array.from(node.querySelectorAll('.card-frame'))) targets.push(frame);
    }
    for (const target of targets) {
      if (!target || observedNodes.has(target)) continue;
      try {
        resizeObserver.observe(target);
        observedNodes.add(target);
      } catch {}
    }
  }

  function unbindListeners() {
    clearOneTimer(windowTimer);
    windowTimer = null;
    clearOneTimer(followupTimer);
    followupTimer = null;
    if (boundBox && typeof boundBox.removeEventListener === 'function') {
      boundBox.removeEventListener('scroll', onScroll);
      boundBox.removeEventListener('wheel', onWheel);
      boundBox.removeEventListener('load', onLoadCapture, true);
    }
    boundBox = null;
    if (boundWin && typeof boundWin.removeEventListener === 'function') {
      boundWin.removeEventListener('message', onWindowMessage);
    }
    boundWin = null;
    if (resizeObserver && typeof resizeObserver.disconnect === 'function') {
      try { resizeObserver.disconnect(); } catch {}
    }
    resizeObserver = null;
    observedNodes.clear();
  }

  function disarm() {
    armed = false;
    frameScheduled = false;
    unbindListeners();
  }

  function arm() {
    disarm();
    const box = readContainer();
    if (!box) return false;
    const m = metricsOf(box);
    armed = true;
    armedAt = now();
    lastScrollTop = m.top;
    lastScrollHeight = m.height;

    if (typeof box.addEventListener === 'function') {
      box.addEventListener('scroll', onScroll, { passive: true });
      box.addEventListener('wheel', onWheel, { passive: true });
      box.addEventListener('load', onLoadCapture, true);
      boundBox = box;
    }
    if (windowObj && typeof windowObj.addEventListener === 'function') {
      windowObj.addEventListener('message', onWindowMessage);
      boundWin = windowObj;
    }
    if (typeof box.querySelectorAll === 'function') {
      for (const node of Array.from(box.querySelectorAll('.card-controller-wrapper, .card-frame'))) {
        observeNode(node);
      }
      const turns = Array.from(box.querySelectorAll('.turn'));
      for (const turn of turns.slice(-8)) observeNode(turn);
    }
    scheduleCatchUp(false);
    windowTimer = setTimer(() => {
      windowTimer = null;
      disarm();
    }, maxWindowMs);
    unrefIfPossible(windowTimer);
    return true;
  }

  function notifyLayoutGrowth(node = null) {
    if (!armed) return false;
    if (node) observeNode(node);
    scheduleCatchUp(true);
    return true;
  }

  return {
    arm,
    disarm,
    observe: observeNode,
    notifyLayoutGrowth,
    isArmed: () => armed,
    dispose: disarm,
  };
}
