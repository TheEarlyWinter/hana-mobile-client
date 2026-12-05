/* web/anchored-popover.js — 贴在触发按钮上方浮出的轻量 Popover 通用底座
 *
 * 管什么：
 *  - thinkingPopover 与 modelPicker 共用同一套非模态浮层交互：
 *    1. 全屏透明点击空白关闭层（无黑底、无全屏模糊）；
 *    2. 基于触发按钮 getBoundingClientRect() 的居中对齐、视口防裁边与可选安全 maxHeight；
 *    3. toggle / open / close({ focusInput }) / back / isOpen、Escape 键与 resize 纠偏；
 *    4. 关闭前 blurFocusWithin，防止 hidden 祖先下聚焦态引起辅助功能警告。
 *
 * 方向与限高：
 *  - 优先向上展开；上方放不下而下方的空间更宽裕时，向下展开（只写 top/bottom 之一，
 *    两者互斥）。顶部导航栏的菜单（如导出菜单）就靠这条规则往下展开。
 *  - clampMaxHeight 时才限高：上限仍是 360px，但按「真实可视范围」算实际可用空间，
 *    不再有 160px 下限——下限会让面板在短屏上照旧顶出屏幕；两个方向都按各自
 *    可用空间限高，面板内部继续滚动。
 *  - 可视范围优先取 window.visualViewport（含 offsetLeft/offsetTop，键盘弹出时会同时
 *    改高度和偏移）；接口缺失或不完整时退回普通视口（innerWidth/innerHeight）。
 */

import { blurFocusWithin } from './dom-focus.js';

const VIEWPORT_MARGIN = 12;
const GAP_ABOVE_TRIGGER = 8;
const GAP_ABOVE_COMPOSER = 10;
const MAX_POPOVER_HEIGHT = 360;
const DEFAULT_VIEWPORT_WIDTH = 390;
const DEFAULT_VIEWPORT_HEIGHT = 844;

/** 沿着祖先链查找包围按钮的输入岛卡片，让工具栏按钮上的浮层落到整张卡片上方，避免压住输入框。 */
function findComposerCard(el) {
  if (!el) return null;
  if (typeof el.closest === 'function') {
    const hit = el.closest('.composer-card, .home-composer-card');
    if (hit) return hit;
  }
  let cur = el.parentNode || null;
  while (cur) {
    const cls = cur.classList;
    if (cls && typeof cls.contains === 'function'
      && (cls.contains('composer-card') || cls.contains('home-composer-card'))) {
      return cur;
    }
    cur = cur.parentNode || null;
  }
  return null;
}

/**
 * 创建锚定在触发按钮上方的 Popover 底座。
 *
 * @param {object} options
 * @param {Document} options.document
 * @param {(id: string) => (HTMLElement|Element|null|undefined)} [options.getElement]
 * @param {string} options.rootId
 * @param {string} options.rootClass
 * @param {string} options.backdropClass
 * @param {string} options.surfaceClass
 * @param {string} options.ariaLabel
 * @param {{ home: string, chat: string }} options.fallbackTriggerByTarget
 * @param {{ home: string, chat: string }} [options.inputByTarget]
 * @param {boolean} [options.clampMaxHeight]
 * @param {((panel: { target: 'home'|'chat', triggerEl: Element|null, epoch: number }) => (Element|null|undefined))|null} [options.getVerticalAnchorEl]
 * @param {(panel: { target: 'home'|'chat', triggerEl: Element|null, epoch: number }) => void} [options.onOpen]
 * @param {(panel: { target: 'home'|'chat', triggerEl: Element|null, epoch: number }) => void} [options.onClose]
 */
export function createAnchoredPopover(options) {
  const {
    document: doc,
    getElement = (id) => doc?.getElementById?.(id),
    rootId,
    rootClass,
    backdropClass,
    surfaceClass,
    ariaLabel,
    fallbackTriggerByTarget,
    inputByTarget = { home: 'homeInput', chat: 'input' },
    clampMaxHeight = false,
    getVerticalAnchorEl = null,
    onOpen = () => {},
    onClose = () => {},
  } = options || {};
  if (!doc) throw new TypeError('createAnchoredPopover requires { document }');

  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };

  const root = el('div', rootClass);
  root.id = rootId;
  root.hidden = true;

  const backdrop = el('div', backdropClass);
  const surface = el('div', surfaceClass);
  surface.setAttribute('role', 'dialog');
  surface.setAttribute('aria-label', ariaLabel);

  root.appendChild(backdrop);
  root.appendChild(surface);
  doc.body?.appendChild?.(root);

  /**
   * naturalHeight 记的是「没被限高时」的高度：限高之后量到的只是上一次的裁剪值，
   * 留着自然高度，resize 时就不会在两侧之间来回翻面。
   *
   * @type {{ target: 'home'|'chat', triggerEl: Element|null, epoch: number, naturalHeight: number }|null}
   */
  let panel = null;
  let openEpoch = 0;

  function updatePosition() {
    if (!panel || root.hidden) return;
    const triggerEl = panel.triggerEl || getElement(fallbackTriggerByTarget[panel.target]);
    const rect = triggerEl && typeof triggerEl.getBoundingClientRect === 'function'
      ? triggerEl.getBoundingClientRect()
      : null;
    const surfaceRect = typeof surface.getBoundingClientRect === 'function'
      ? surface.getBoundingClientRect()
      : null;
    if (!rect || !surfaceRect || rect.width <= 0 || surfaceRect.width <= 0) return;

    // 可视区（客户端坐标）：visualViewport 宽高都可用时以它为准（offsetLeft/offsetTop 是它
    // 在布局视口里的位置，键盘弹出/内嵌视图会同时改高度与偏移）；宽高任一不可用就退回布局视口，
    // 避免两套坐标混着用。layoutHeight 始终是布局视口高度，用于把客户端坐标换算成
    // position: fixed 的 bottom 值。
    const win = doc.defaultView || null;
    const layoutWidth = win?.innerWidth || doc.documentElement?.clientWidth || DEFAULT_VIEWPORT_WIDTH;
    const layoutHeight = win?.innerHeight || doc.documentElement?.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
    const vv = win?.visualViewport || null;
    const vvWidth = Number(vv?.width);
    const vvHeight = Number(vv?.height);
    const hasVisualViewport = vvWidth > 0 && vvHeight > 0;
    const viewLeft = hasVisualViewport ? Number(vv?.offsetLeft) || 0 : 0;
    const viewTop = hasVisualViewport ? Number(vv?.offsetTop) || 0 : 0;
    const view = {
      left: viewLeft,
      top: viewTop,
      right: hasVisualViewport ? viewLeft + vvWidth : layoutWidth,
      bottom: hasVisualViewport ? viewTop + vvHeight : layoutHeight,
      layoutHeight,
    };

    // 横向：以触发按钮中心对齐，再夹进可视范围（面板比可视范围还宽时优先保左边）。
    const surfaceWidth = surfaceRect.width;
    const minLeft = view.left + VIEWPORT_MARGIN;
    const maxLeft = Math.max(minLeft, view.right - surfaceWidth - VIEWPORT_MARGIN);
    const idealLeft = rect.left + rect.width / 2 - surfaceWidth / 2;
    surface.style.left = `${Math.round(Math.min(Math.max(minLeft, idealLeft), maxLeft))}px`;
    surface.style.right = 'auto';

    // 纵向：若触发按钮位于输入岛卡片底栏内，则对齐到整张卡片顶边之上，避免向下覆盖输入框正文。
    const verticalEl = (typeof getVerticalAnchorEl === 'function' ? getVerticalAnchorEl(panel) : null)
      || findComposerCard(triggerEl);
    const verticalRect = verticalEl && typeof verticalEl.getBoundingClientRect === 'function'
      ? verticalEl.getBoundingClientRect()
      : null;
    const useComposerAnchor = Boolean(
      verticalRect && verticalEl !== triggerEl && verticalRect.width > 0 && verticalRect.height > 0,
    );
    const vRect = useComposerAnchor ? verticalRect : rect;
    const anchorGap = useComposerAnchor ? GAP_ABOVE_COMPOSER : GAP_ABOVE_TRIGGER;

    const triggerTop = Number(vRect.top) || 0;
    const triggerBottom = Number.isFinite(vRect.bottom) ? vRect.bottom : triggerTop + (Number(vRect.height) || 0);
    const spaceAbove = Math.max(0, triggerTop - anchorGap - (view.top + VIEWPORT_MARGIN));
    const spaceBelow = Math.max(0, view.bottom - VIEWPORT_MARGIN - (triggerBottom + anchorGap));

    // 自然高度：限高后量到的只是上一次的裁剪值，取历史最大值，resize 时就不会来回翻面；
    // 还没量到（未渲染完成）时按最大可能高度判断方向，宁可按“放不下”处理。
    const measured = Number(surfaceRect.height) || 0;
    const naturalHeight = Math.max(measured, panel.naturalHeight || 0);
    if (naturalHeight > 0) panel.naturalHeight = naturalHeight;
    const wanted = naturalHeight > 0 ? naturalHeight : MAX_POPOVER_HEIGHT;
    const fitsAbove = wanted <= spaceAbove;
    const fitsBelow = wanted <= spaceBelow;
    const placeBelow = fitsAbove ? false : fitsBelow ? true : spaceBelow > spaceAbove;

    if (clampMaxHeight) {
      const available = placeBelow ? spaceBelow : spaceAbove;
      surface.style.maxHeight = `${Math.max(0, Math.floor(Math.min(MAX_POPOVER_HEIGHT, available)))}px`;
    }

    if (placeBelow) {
      surface.style.top = `${Math.round(triggerBottom + anchorGap)}px`;
      surface.style.bottom = 'auto';
    } else {
      // bottom 相对布局视口；限高已经按可视视口算过，这里只把客户端坐标换算成 bottom。
      surface.style.bottom = `${Math.round(view.layoutHeight - triggerTop + anchorGap)}px`;
      surface.style.top = 'auto';
    }
  }

  function open(target = 'chat', triggerEl = null) {
    const resolvedTarget = target === 'home' ? 'home' : 'chat';
    openEpoch += 1;
    panel = {
      target: resolvedTarget,
      triggerEl: triggerEl || getElement(fallbackTriggerByTarget[resolvedTarget]) || null,
      epoch: openEpoch,
      naturalHeight: 0,
    };
    root.setAttribute('data-target', resolvedTarget);
    surface.style.left = '';
    surface.style.top = '';
    surface.style.bottom = '';
    surface.style.right = '';
    if (clampMaxHeight) surface.style.maxHeight = '';
    root.hidden = false;
    onOpen(panel);
    updatePosition();
  }

  function close({ focusInput = false } = {}) {
    if (!panel) {
      root.hidden = true;
      return;
    }
    const closedPanel = panel;
    const { target, triggerEl } = closedPanel;
    blurFocusWithin(doc, root);
    root.hidden = true;
    panel = null;
    onClose(closedPanel);
    const nextFocus = /** @type {any} */ (
      (focusInput && getElement(inputByTarget[target]))
      || triggerEl
      || getElement(fallbackTriggerByTarget[target])
    );
    if (nextFocus && typeof nextFocus.focus === 'function') nextFocus.focus();
  }

  function toggle(target = 'chat', triggerEl = null) {
    const resolvedTarget = target === 'home' ? 'home' : 'chat';
    if (panel && panel.target === resolvedTarget) {
      close();
      return;
    }
    open(resolvedTarget, triggerEl);
  }

  function back() {
    if (!panel) return false;
    close();
    return true;
  }

  backdrop.addEventListener('click', () => close());
  doc.addEventListener('keydown', (event) => {
    if (!panel) return;
    if (event?.key !== 'Escape') return;
    event.preventDefault?.();
    close();
  });

  const win = doc.defaultView;
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('resize', updatePosition);
    win.visualViewport?.addEventListener?.('resize', updatePosition);
  }

  return {
    root,
    surface,
    el,
    open,
    toggle,
    close,
    back,
    isOpen: () => panel !== null,
    getPanel: () => panel,
    updatePosition,
  };
}
