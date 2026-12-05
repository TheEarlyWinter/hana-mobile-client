/* 构建期间由 scripts/build-web.mjs 替换为内联了 .woff2 字体的 katex.min.css。
 * 源码保持为空串，使 Node 单测与 tsc --checkJs 无需打包器也能直接导入。
 */
export const KATEX_CSS_TEXT = '';
