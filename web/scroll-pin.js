/* web/scroll-pin.js — 「贴着底」这一条规则，只此一份
 *
 * 聊天主界面（chat-renderer）和闲聊面板（casual-view）都要同一套行为：
 * 新内容来了跟着走，用户往上翻就松手，用户翻回底部或自己发消息再挂上。
 * 这两处以前各写一遍，规则不一致（阈值 160 / 48、有没有记住意图），
 * 出了问题也得各修一遍。所以抽到这里，纯逻辑，不碰 DOM 之外的东西。
 *
 * 三个都是踩过的坑：
 *
 * 1. 贴底是「意图」，不是一次几何测量。
 *    列表整棵重建（replaceChildren）会把 scrollTop 打回 0，量出来永远在顶部；
 *    只有记住用户上一次的意图，重建之后才知道该不该跟到底。
 *
 * 2. 程序滚底同样会抛 scroll 事件。
 *    用它设过的位置（pinTarget）认出来，别当成「用户自己往上翻了」。
 *
 * 3. 图片、贴纸、字体是异步撑高的。
 *    滚完要补一帧；但如果这一帧里用户已经自己翻了，就不补，绝不把人拽下来。
 *
 * 4. 布局收缩会把 scrollTop 变小，而且不是用户干的。
 *    内容变矮，或者可视区域变大（键盘收起），最大可滚位置就变小，浏览器把位置夹回去
 *    （旧 top 越界了），照样抛 scroll 事件。这就是第 1 条的例外：回退量能被「滚动范围变小」
 *    解释时，意图不变，也不进用户滚动序号。
 */

/**
 * @param {object} [options]
 * @param {Element|null} [options.element]   滚动容器（固定元素）
 * @param {() => Element|null} [options.getElement] 滚动容器（每次现取，容器可能被替换时用这个）
 * @param {number} [options.threshold] 距底部多少像素内算「贴着底」，默认 48
 * @param {(fn: Function) => void} [options.raf] 下一帧回调，默认全局 requestAnimationFrame
 */
export function createScrollPin(options = {}) {
  const fixedElement = options.element || null;
  const getElement = typeof options.getElement === 'function' ? options.getElement : null;
  const threshold = Number.isFinite(options.threshold) ? Math.max(0, options.threshold) : 48;
  const scheduleFrame = resolveRaf(options.raf);

  /** 用户意图：还贴着底吗。只在 onScroll / pin / reset 时变。 */
  let pinned = true;
  /** 用户真滚动次数，用来判断「这一帧里用户动过没有」。 */
  let scrollSeq = 0;
  /** 上一次程序滚底落到的位置，用来看出「这次 scroll 是我自己弄的」。 */
  let pinTarget = -1;
  /** 上一次观测到的 scrollTop，用来判断用户是往上还是往下。 */
  let lastTop = -1;
  /** 上一次观测到的可视高度与内容总高度，用来识别「键盘收起/内容缩容导致的非手势回退」。 */
  let lastView = -1;
  let lastTotal = -1;
  let followRafPending = false;
  /** 已经绑过 scroll 的元素，防止重复绑定。 */
  /** @type {Element|null} */
  let attached = null;

  /**
   * 手势已经明确表示「要看历史」，且还没有自己滚回底部。
   *
   * 为什么需要这个标记：手势脱钩之后位置往往仍在 threshold 内（上滑 10px 也还在
   * 160px 里），纯几何的 nearBottom() 会立刻把意图改回 true，下一批字一到就又把人
   * 拽到底。脱钩必须有粘性，只有用户自己向下滚回底部或显式 pin() 才能恢复。
   */
  let gestureDetached = false;
  /**
   * 手指正按在内容上。
   *
   * 为什么不是靠脱钩阈值就行：慢慢拖够 6px 要上百毫秒，而流式内容每 ~75ms 到一批，
   * 中间 pinNow 每次都把人拽回底部——真机上的手感就是「来回拉扯」。手指已经落在
   * 内容上，这本身就是「我要接管滚动」的信号，不必等位移攒够。
   * 这里只冻结自动跟随，不设粘性；抬手时若没真正翻历史，意图回到几何判定。
   */
  let touchActive = false;
  /** 触摸手势的锚点与累计位移（向上看历史为正）。 */
  let touchAnchorY = null;
  let touchAccum = 0;

  function resolveElement() {
    const node = getElement ? getElement() : fixedElement;
    return node || null;
  }

  function nearBottom() {
    const node = resolveElement();
    if (!node) return true;
    const total = Number(node.scrollHeight) || 0;
    const top = Number(node.scrollTop) || 0;
    const view = Number(node.clientHeight) || 0;
    // 内容比视口还短时按「到底」算，否则空列表会被判成不在底部。
    return total - top - view <= threshold;
  }

  function pinNow() {
    const node = resolveElement();
    if (!node) return false;
    node.scrollTop = node.scrollHeight;
    pinTarget = node.scrollTop;
    lastTop = node.scrollTop;
    lastView = Number(node.clientHeight) || 0;
    lastTotal = Number(node.scrollHeight) || 0;
    return true;
  }

  /** 立即滚到底并重新挂钩，下一帧再补一次（异步内容可能这时才撑高）。 */
  function pin() {
    pinned = true;
    // 显式回底（用户点按钮、自己发消息）也要把「手势脱钩」这条标记清掉，
    // 否则后续粘性逻辑会把他又按回不跟随。
    gestureDetached = false;
    pinNow();
    const seq = scrollSeq;
    scheduleFrame(() => {
      // 这一帧里用户自己翻过，就别再拽回来。
      if (scrollSeq !== seq) return;
      if (!pinned) return;
      pinNow();
    });
  }

  /**
   * 内容变了之后调用。
   * @param {{force?: boolean}} [opts] force=true 无条件贴底（比如用户自己发的消息）
   * @returns {boolean} 有没有真的跟
   */
  function follow(opts = {}) {
    if (opts && opts.force) {
      pin();
      return true;
    }
    // 手指按在内容上：先别动。等抬手再按几何位置决定要不要继续跟。
    if (touchActive) return false;
    if (!pinned) return false;
    pinNow();
    if (!followRafPending) {
      followRafPending = true;
      const seq = scrollSeq;
      scheduleFrame(() => {
        followRafPending = false;
        if (scrollSeq !== seq) return;
        if (!pinned) return;
        pinNow();
      });
    }
    return true;
  }

  /** 用户往上拖就脱钩的容差：小于这个位移当作抖动或亚像素舍入。 */
  const DRIFT = 2;

  /**
   * 手势累计到这么多像素就认定「用户要看历史」，不等下一次 scroll 事件。
   *
   * 为什么不能靠 scroll 的方向判定扛下来：流式内容每 ~75ms 贴一次底，pinNow 每次都把
   * lastTop 重置到新底部。每步 ≤2px 的慢滑正好落在 DRIFT 的严格小于与回声容差
   * （<= DRIFT）之间，整段手势祭不出位移，一帧都逃不掉。触摸/滚轮事件的粒度比 scroll
   * 高得多，而且它表达的是人的意图，不需要跟基线比较。
   */
  const GESTURE_DETACH_PX = 6;

  /**
   * 手势表明要看历史：立刻暂停自动跟随，并让已排队的补帧失效。
   *
   * scrollSeq 递增是一个关键点：follow() / pin() 排的那一帧醒来会先对 scrollSeq，
   * 不先作废它，脱钩之后还会被补一次底。
   */
  function detachByGesture() {
    if (!pinned && gestureDetached) return false;
    pinned = false;
    gestureDetached = true;
    scrollSeq += 1;
    return true;
  }

  function onTouchStart(event) {
    const touches = event && event.touches;
    if (!touches || touches.length === 0) {
      touchAnchorY = null;
      touchAccum = 0;
      touchActive = false;
      return;
    }
    // 任何手指数都算「手在屏幕上」：双指缩放时也别把内容拽走。
    touchActive = true;
    if (touches.length !== 1) {
      touchAnchorY = null;
      touchAccum = 0;
      return;
    }
    const y = Number(touches[0] && touches[0].clientY);
    touchAnchorY = Number.isFinite(y) ? y : null;
    touchAccum = 0;
  }

  function onTouchMove(event) {
    if (touchAnchorY === null) return;
    const touches = event && event.touches;
    if (!touches || touches.length !== 1) return;
    const y = Number(touches[0] && touches[0].clientY);
    if (!Number.isFinite(y)) return;
    const delta = y - touchAnchorY;
    touchAnchorY = y;
    if (delta > 0) {
      // 手指向下 = 内容向上 = 看更早的内容
      touchAccum += delta;
      if (touchAccum >= GESTURE_DETACH_PX) detachByGesture();
      return;
    }
    // 反向（或零位移）把累计清零：来回抹动不算「要看历史」。
    touchAccum = 0;
  }

  function onTouchEnd() {
    // 只有真的按下过才收尾：touchend 也可能在没有触摸时被别的路径调进来。
    const wasActive = touchActive;
    touchAnchorY = null;
    touchAccum = 0;
    touchActive = false;
    if (!wasActive) return;
    // 全程没攒够脱钩阈值：手指只是点了一下或小幅抖动，把手势期间的临时冻结
    // 交还给几何判定。已经真脱钩的（gestureDetached）不受影响，继续粘住。
    if (!gestureDetached) pinned = nearBottom();
  }

  function onWheel(event) {
    const deltaY = Number(event && event.deltaY);
    if (!Number.isFinite(deltaY)) return;
    // 只认向上滚。deltaMode 是行/页也不影响方向判断。
    if (deltaY < 0) detachByGesture();
  }

  /** 绑到 scroll 事件上，把用户意图记下来。 */
  function onScroll() {
    const node = resolveElement();
    if (!node) return pinned;
    const top = Number(node.scrollTop) || 0;
    const total = Number(node.scrollHeight) || 0;
    const view = Number(node.clientHeight) || 0;
    const prevTop = lastTop;
    const prevView = lastView;
    const prevTotal = lastTotal;
    lastTop = top;
    lastView = view;
    lastTotal = total;

    // 往上拖 = 用户要看历史，立刻脱钩，不看他离底部还有多远。
    // 以前只看距离（默认 48px / 聊天 160px），而流式内容涨得比手指快，
    // 用户永远被按在阈值内、怎么翻都被拽回去。方向才是意图。
    if (prevTop >= 0 && top < prevTop - DRIFT) {
      // 但「位置变小」并不只有手指办得到：内容变矮、或者可视区域变大（键盘收起）时，
      // 最大可滚位置变小，浏览器会把 scrollTop 夹回去，同时抛一次 scroll。
      // 即使此时内容同时略微长高（例如收起键盘并插入思考占位块），只要回退量不超过
      // 本次布局缩容额度（viewGrew + contentShrank），仍属于非手势重排。
      const maxScroll = Math.max(0, total - view);
      const drop = prevTop - top;
      const viewGrew = prevView >= 0 && view > prevView + DRIFT ? view - prevView : 0;
      const contentShrank = prevTotal >= 0 && total < prevTotal - DRIFT ? prevTotal - total : 0;
      const layoutShrinkAllowance = viewGrew + contentShrank;
      if (
        (prevTop > maxScroll + DRIFT && top >= maxScroll - DRIFT)
        || (layoutShrinkAllowance > 0 && drop <= layoutShrinkAllowance + DRIFT)
      ) {
        // 布局收缩：意图不变，也不计进用户滚动序号——pin() 排的补帧还欠着，
        // 用户没动过就不该作废；已经翻历史的人也不会被一次重排重新挂上。
        return pinned;
      }
      if (top !== pinTarget) scrollSeq += 1;
      pinned = false;
      return pinned;
    }

    if (pinned && pinTarget >= 0 && Math.abs(top - pinTarget) <= DRIFT) {
      // 程序滚底对应的异步 scroll 事件：到达时即便快速流式输出已把 scrollHeight 撑高超阈值，
      // 也不能把贴底意图误翻成 false。
      return pinned;
    }

    // 程序滚底也会走到这里：位置和 pinTarget 一样就不是用户干的。
    if (top !== pinTarget) scrollSeq += 1;

    // 手势脱钩的粘性：上滑 10px 时位置仍在 threshold 内，纯几何判定会立刻把他挂回去。
    // 只有「用户自己向下滚到底」才恢复跟随。
    if (gestureDetached) {
      // prevTop >= 0 是前提：第一次观测时基线还没建立，-1 参与比较会把任何位置都算成「向下」。
      if (prevTop >= 0 && top > prevTop && nearBottom()) {
        gestureDetached = false;
        pinned = true;
      } else {
        pinned = false;
      }
      return pinned;
    }

    // 其余情况（往下翻、程序改位置、位置本来就停在历史处）依旧按距离判。
    pinned = nearBottom();
    return pinned;
  }

  /** 绑定容器的 scroll / 手势事件；容器还没上屏时返回 false，下次调用再试。 */
  function attach() {
    const node = resolveElement();
    if (!node || typeof node.addEventListener !== 'function') return false;
    if (attached === node) return true;
    detach();
    node.addEventListener('scroll', onScroll, { passive: true });
    // 手势事件单独绑：scroll 是在内容已经动过之后才来的，而「用户要看历史」这个意图
    // 在手指动的那一刻就已经确定。两条都绑，快速滑动靠 scroll 方向，慢速拖动靠手势累计。
    node.addEventListener('touchstart', onTouchStart, { passive: true });
    node.addEventListener('touchmove', onTouchMove, { passive: true });
    node.addEventListener('touchend', onTouchEnd, { passive: true });
    node.addEventListener('touchcancel', onTouchEnd, { passive: true });
    node.addEventListener('wheel', onWheel, { passive: true });
    attached = node;
    return true;
  }

  function detach() {
    if (!attached || typeof attached.removeEventListener !== 'function') {
      attached = null;
      return;
    }
    attached.removeEventListener('scroll', onScroll);
    attached.removeEventListener('touchstart', onTouchStart);
    attached.removeEventListener('touchmove', onTouchMove);
    attached.removeEventListener('touchend', onTouchEnd);
    attached.removeEventListener('touchcancel', onTouchEnd);
    attached.removeEventListener('wheel', onWheel);
    attached = null;
    touchAnchorY = null;
    touchAccum = 0;
  }

  return {
    pin,
    follow,
    onScroll,
    attach,
    detach,
    nearBottom,
    isPinned: () => pinned,
    setPinned: (value) => { pinned = Boolean(value); },
    reset: () => {
      pinned = true;
      gestureDetached = false;
      touchAnchorY = null;
      touchAccum = 0;
      lastTop = -1;
      lastView = -1;
      lastTotal = -1;
      pinTarget = -1;
      followRafPending = false;
    },
    threshold,
  };
}

function resolveRaf(injected) {
  if (typeof injected === 'function') return injected;
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  if (typeof g.requestAnimationFrame === 'function') {
    return (fn) => g.requestAnimationFrame(fn);
  }
  return () => {};
}
