/* web/math-runtime.js — KaTeX + mhchem 按需运行时
 *
 * 仅由 web/math-hydrator.js 通过动态 import() 拉起，esbuild 会把它拆成独立
 * 内容哈希分块（chunk-*.js），平时没有公式的页面不会下载这里的任何字节。
 */

import katex from 'katex';
import 'katex/contrib/mhchem';
import { KATEX_CSS_TEXT } from './katex-style-text.js';

const KATEX_STYLE_ID = 'hana-katex-styles';

/**
 * 幂等注入内联了 KaTeX .woff2 字体的样式表到 <head>。
 *
 * @param {Document | null | undefined} [doc]
 * @returns {boolean}
 */
export function ensureKatexStyles(doc = globalThis.document) {
  if (!KATEX_CSS_TEXT || !doc || !doc.head || typeof doc.createElement !== 'function') {
    return false;
  }
  if (typeof doc.getElementById === 'function' && doc.getElementById(KATEX_STYLE_ID)) {
    return true;
  }
  const style = doc.createElement('style');
  style.id = KATEX_STYLE_ID;
  style.textContent = KATEX_CSS_TEXT;
  doc.head.appendChild(style);
  return true;
}

/**
 * 使用锁死的 KaTeX + mhchem 将单个 TeX 公式渲染为 HTML。
 * 关闭 trust 并限制宏展开与尺寸，防止异常输入拖垮主线程或注入危险标签。
 *
 * @param {string} tex
 * @param {boolean} [displayMode=false]
 * @returns {string}
 */
export function renderMathToHtml(tex, displayMode = false) {
  return katex.renderToString(String(tex ?? ''), {
    displayMode: Boolean(displayMode),
    throwOnError: false,
    strict: false,
    trust: false,
    maxExpand: 200,
    maxSize: 40,
  });
}
