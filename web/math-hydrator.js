/* web/math-hydrator.js — 公式占位节点按需水合器
 *
 * 只在页面节点中出现已闭合的 [data-math-src] 时才动态加载 ./math-runtime.js，
 * 未命中公式时零异步请求、零首屏体积代价。
 */

const MATH_CACHE_MAX = 256;
/** @type {Map<string, string>} */
const mathHtmlCache = new Map();

/** @type {Promise<{ ensureKatexStyles?: Function, renderMathToHtml: Function }> | null} */
let runtimePromise = null;
/** @type {{ ensureKatexStyles?: Function, renderMathToHtml: Function } | null} */
let cachedRuntime = null;

function defaultLoadRuntime() {
  if (cachedRuntime) return Promise.resolve(cachedRuntime);
  if (!runtimePromise) {
    runtimePromise = import('./math-runtime.js')
      .then((mod) => {
        cachedRuntime = mod;
        return mod;
      })
      .catch((err) => {
        runtimePromise = null;
        throw err;
      });
  }
  return runtimePromise;
}

function renderCached(runtime, tex, displayMode) {
  const key = `${displayMode ? 'B' : 'I'}:${tex}`;
  const hit = mathHtmlCache.get(key);
  if (hit !== undefined) return hit;
  const html = runtime.renderMathToHtml(tex, displayMode);
  if (mathHtmlCache.size >= MATH_CACHE_MAX) mathHtmlCache.clear();
  mathHtmlCache.set(key, html);
  return html;
}

function applyRuntime(runtime, targets, root, doc, useCache) {
  runtime.ensureKatexStyles?.(doc);
  let count = 0;
  for (const node of targets) {
    if (!node) continue;
    // 流式阶段 decorateBlocks(holder) 之后子节点会同步移入 .md-stream-stable，
    // 所以要么仍在 document（isConnected !== false），要么尚在当前 root 内。
    if (node.isConnected === false && !root?.contains?.(node)) continue;
    if (node.getAttribute?.('data-math-rendered')) continue;
    const tex = node.getAttribute?.('data-math-src') ?? '';
    const displayMode = node.getAttribute?.('data-math-display') === 'block';
    try {
      const html = useCache
        ? renderCached(runtime, tex, displayMode)
        : runtime.renderMathToHtml(tex, displayMode);
      node.innerHTML = html;
      node.setAttribute?.('data-math-rendered', '1');
      node.classList?.add?.('is-rendered');
      count += 1;
    } catch {
      node.setAttribute?.('data-math-rendered', 'error');
    }
  }
  return count;
}

/**
 * 扫描 root 下待渲染的公式占位节点；若无候选节点则立即返回 0，不加载运行时。
 *
 * @param {Element | null | undefined} root
 * @param {{ doc?: Document, loadRuntime?: () => Promise<any> }} [options]
 * @returns {number | Promise<number>}
 */
export function hydrateMath(root, { doc = globalThis.document, loadRuntime } = {}) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  const nodes = root.querySelectorAll('[data-math-src]');
  const targets = [];
  for (const node of nodes) {
    if (!node || typeof node.getAttribute !== 'function') continue;
    if (node.getAttribute('data-math-rendered') || node.getAttribute('data-math-pending')) continue;
    targets.push(node);
  }
  if (!targets.length) return 0;

  const customLoader = typeof loadRuntime === 'function';
  if (!customLoader && cachedRuntime) {
    return applyRuntime(cachedRuntime, targets, root, doc, true);
  }

  const loader = customLoader ? loadRuntime : defaultLoadRuntime;
  return loader().then((runtime) => {
    if (!runtime || typeof runtime.renderMathToHtml !== 'function') return 0;
    return applyRuntime(runtime, targets, root, doc, !customLoader);
  });
}
