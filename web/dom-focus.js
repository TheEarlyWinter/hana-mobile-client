/* web/dom-focus.js — 浮层/抽屉收起前的安全退焦工具
 *
 * 为什么单独成一个纯 DOM 工具模块：
 *   会话抽屉（session-panel）、设置抽屉（settings-view）以及 app 里的诊断/调试/灯箱面板
 *   都需要「在设置 aria-hidden="true" / hidden = true 之前先把仍留在子树里的焦点退掉」，
 *   避免 Chromium/WebView 报 `Blocked aria-hidden on an element because its descendant retained focus`。
 *   统一收口后不依赖具体组件状态，也兼容节点没有 .contains() 的极简假 DOM。
 */

const MAX_PARENT_HOPS = 128;

/**
 * 判断 `target` 是否位于 `root` 之内（含 `root === target`）。
 * 优先走原生 `root.contains(target)`，缺失时沿 `parentNode` 向上走（带跳数上限防环）。
 *
 * @param {any} root
 * @param {any} target
 * @returns {boolean}
 */
export function containsNode(root, target) {
  if (!root || !target) return false;
  if (root === target) return true;
  if (typeof root.contains === 'function') return Boolean(root.contains(target));
  let cur = target.parentNode || null;
  let hops = 0;
  while (cur && hops < MAX_PARENT_HOPS) {
    if (cur === root) return true;
    cur = cur.parentNode || null;
    hops += 1;
  }
  return false;
}

/**
 * 若当前 `doc.activeElement` 落在任意给定容器内部，则先调用 `.blur()` 退掉焦点。
 * 传多个候选根节点时最多只会 blur 一次，避免在不会同步更新 activeElement 的假 DOM 里重复触发。
 *
 * @param {Document | null | undefined} doc
 * @param {...any} containers
 * @returns {boolean} 是否确实触发了一次 blur
 */
export function blurFocusWithin(doc, ...containers) {
  if (!doc) return false;
  const active = /** @type {HTMLElement | null} */ (doc.activeElement);
  if (!active) return false;
  const matched = containers.some((container) => containsNode(container, active));
  if (!matched) return false;
  if (typeof active.blur === 'function') {
    active.blur();
    return true;
  }
  return false;
}

/**
 * 安全隐藏以 `hidden` 控制显隐的浮层节点：若可见则先退焦点再置 `el.hidden = true`。
 *
 * @param {Document | null | undefined} doc
 * @param {any} el
 * @returns {boolean} 此前是否处于明确展开态（`el.hidden === false`）
 */
export function hideOverlaySafely(doc, el) {
  if (!el || el.hidden !== false) return false;
  blurFocusWithin(doc, el);
  el.hidden = true;
  return true;
}
