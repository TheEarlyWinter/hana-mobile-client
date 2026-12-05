/* md.js — 够用的 Markdown 子集渲染器
 *
 * 目标：把 Hana 回复里 95% 的场景渲染对，渲染本体不引任何第三方依赖。
 * 支持：围栏代码块、块级/行内数学与化学公式占位（由按需 KaTeX 运行时水合）、
 *       标题、粗体/斜体/删除线、行内代码、链接、裸链接、
 *       有序/无序列表（含嵌套一层）、引用、分隔线、表格、换行。
 *
 * 安全：先整体 HTML 转义，再按规则插回标签，绝不让原始 HTML 透出。
 */

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ESC[c]);
}

function mathNodeHtmlFromEscaped(escapedTex, { tag = 'div', display = 'block', pending = false } = {}) {
  const mode = display === 'block' ? 'block' : 'inline';
  const cls = mode === 'block' ? 'md-math-block' : 'md-math-inline';
  const pendingCls = pending ? ' is-pending' : '';
  const pendingAttr = pending ? ' data-math-pending="1"' : '';
  return `<${tag} class="${cls}${pendingCls}" data-math-display="${mode}"${pendingAttr} data-math-src="${escapedTex}"><span class="md-math-raw">${escapedTex}</span></${tag}>`;
}

function hasEvenBackslashesBefore(str, idx) {
  let count = 0;
  for (let p = idx - 1; p >= 0 && str.charCodeAt(p) === 92; p -= 1) {
    count += 1;
  }
  return (count & 1) === 0;
}

const ESCAPED_CODE_TOKEN_RE = /^\u0000C\d+\u0000/;

function findClosingEscapedDelim(str, from, delim) {
  let pos = from;
  while (pos < str.length) {
    if (str.charCodeAt(pos) === 0) return -1;
    if (str.startsWith(delim, pos) && hasEvenBackslashesBefore(str, pos)) {
      return pos;
    }
    pos += 1;
  }
  return -1;
}

function findClosingInlineDollar(str, from) {
  let pos = from;
  while (pos < str.length) {
    const ch = str.charCodeAt(pos);
    if (ch === 0 || ch === 10) return -1;
    if (ch === 36 && hasEvenBackslashesBefore(str, pos)) {
      const prev = str[pos - 1];
      const next = str[pos + 1] || '';
      if (prev && !/\s/.test(prev) && next !== '$' && !/[0-9]/.test(next)) {
        return pos;
      }
    }
    pos += 1;
  }
  return -1;
}

function extractInlineMath(str, mathBlocks) {
  if (!str.includes('$') && !str.includes('\\(') && !str.includes('\\[')) {
    return str;
  }
  let res = '';
  let i = 0;
  while (i < str.length) {
    if (str.charCodeAt(i) === 0) {
      const m = ESCAPED_CODE_TOKEN_RE.exec(str.slice(i));
      if (m) {
        res += m[0];
        i += m[0].length;
        continue;
      }
    }

    if (str[i] === '\\' && (str[i + 1] === '[' || str[i + 1] === '(') && hasEvenBackslashesBefore(str, i)) {
      const isBlock = str[i + 1] === '[';
      const closeDelim = isBlock ? '\\]' : '\\)';
      const end = findClosingEscapedDelim(str, i + 2, closeDelim);
      if (end !== -1) {
        const body = str.slice(i + 2, end).trim();
        if (body) {
          mathBlocks.push(mathNodeHtmlFromEscaped(body, {
            tag: 'span',
            display: isBlock ? 'block' : 'inline',
          }));
          res += `\u0000M${mathBlocks.length - 1}\u0000`;
          i = end + 2;
          continue;
        }
      }
    }

    if (str[i] === '$' && str[i + 1] === '$' && hasEvenBackslashesBefore(str, i)) {
      const end = findClosingEscapedDelim(str, i + 2, '$$');
      if (end !== -1) {
        const body = str.slice(i + 2, end).trim();
        if (body) {
          mathBlocks.push(mathNodeHtmlFromEscaped(body, { tag: 'span', display: 'block' }));
          res += `\u0000M${mathBlocks.length - 1}\u0000`;
          i = end + 2;
          continue;
        }
      }
    }

    if (str[i] === '$' && str[i - 1] !== '$' && str[i + 1] !== '$' && hasEvenBackslashesBefore(str, i)) {
      const next = str[i + 1];
      if (next && !/\s/.test(next)) {
        const end = findClosingInlineDollar(str, i + 1);
        if (end !== -1) {
          const body = str.slice(i + 1, end).trim();
          if (body) {
            mathBlocks.push(mathNodeHtmlFromEscaped(body, { tag: 'span', display: 'inline' }));
            res += `\u0000M${mathBlocks.length - 1}\u0000`;
            i = end + 1;
            continue;
          }
        }
      }
    }

    res += str[i];
    i += 1;
  }
  return res;
}

/* ------------------------------ 行内 ------------------------------ */

/**
 * 行级记忆化。
 *
 * 流式重绘时同一条消息每帧都要整份重解析，而已经完成的行（段落、标题、列表项、表格单元）
 * 内容不再变：不缓存的话每帧开销都是「整篇长度」，一轮长回复下来是 O(n²)。
 * inlineOnce 是纯函数（输出只由入参决定，没有上下文参数），按原文做键安全；
 * 只缓存短行、条数封顶，超了整体倒掉（不做 LRU），内存上限 ≈ 256 × 2048 字符。
 */
const INLINE_CACHE_MAX_ENTRIES = 256;
const INLINE_CACHE_MAX_LEN = 2048;
const inlineCache = new Map();

function inline(src) {
  const key = String(src ?? '');
  if (key.length > INLINE_CACHE_MAX_LEN) return inlineOnce(key);
  const hit = inlineCache.get(key);
  if (hit !== undefined) return hit;
  const html = inlineOnce(key);
  if (inlineCache.size >= INLINE_CACHE_MAX_ENTRIES) inlineCache.clear();
  inlineCache.set(key, html);
  return html;
}

function inlineOnce(src) {
  let out = escapeHtml(src);

  // 行内代码优先占位，避免里面的符号被后续规则吃掉
  const codes = [];
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000C${codes.length - 1}\u0000`;
  });

  // 行内/段内公式次之占位，避免公式里的 *、~~、_、[]() 被 Markdown 行内规则吃掉
  const mathBlocks = [];
  out = extractInlineMath(out, mathBlocks);

  // 图片 ![alt](src)
  // 注意：out 已经是转义态（第一行就 escapeHtml 过了），这里捕获到的 alt/src 已经是
  // 安全的属性文本，**不能再转义一次**：`&amp;` 会被写成 `&amp;amp;`，
  // `?a=1&b=2` 到属性里就变成 `?a=1&amp;b=2`，链接和图片地址双双坏掉。
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => {
    const safe = /^(https?:|\/|data:image\/)/i.test(url) ? url : '';
    if (!safe) return alt;
    return `<img class="md-img" src="${safe}" alt="${alt}" loading="lazy" />`;
  });

  // 链接 [text](url)。协议白名单只放行 http(s) 与 mailto：`/` 开头的相对地址
  // （含 `//host`）会把壳里的 WebView 主 frame 导走，聊到一半整页被替掉，一律不给跳。
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, href) => {
    const ok = /^(https?:|mailto:)/i.test(href);
    const url = ok ? href : '#';
    const ext = /^https?:/i.test(url) ? ' target="_blank" rel="noopener noreferrer"' : '';
    return `<a href="${url}"${ext}>${text}</a>`;
  });

  // 裸链接（前面可能是空格、左括号，也可能是中文标点）
  out = out.replace(/(^|[\s(\uFF08\u3010\uFF1A\uFF0C\u3002\uFF1B\u3001])(https?:\/\/[^\s<>")\]]+)/g, (_, pre, url) => {
    return `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  });

  // 粗体 / 斜体 / 删除线
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, '<em>$1</em>');
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // 还原行内公式与行内代码
  if (mathBlocks.length) {
    out = out.replace(/\u0000M(\d+)\u0000/g, (_, i) => mathBlocks[Number(i)]);
  }
  out = out.replace(/\u0000C(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);

  return out;
}

/* ------------------------------ 表格 ------------------------------ */

function isTableSep(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function renderTable(rows) {
  if (rows.length < 2) return '';
  const head = splitRow(rows[0]);
  const body = rows.slice(2).map(splitRow);
  const th = head.map((c) => `<th>${inline(c)}</th>`).join('');
  const tb = body
    .map((r) => `<tr>${head.map((_, i) => `<td>${inline(r[i] ?? '')}</td>`).join('')}</tr>`)
    .join('');
  return `<div class="md-table-wrap"><table class="md-table"><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`;
}

/* ------------------------------ 代码块 ------------------------------ */

/**
 * 去掉围栅自身的缩进（列表里缩进两格写的代码块，不该带着两格空白进 <pre>）。
 *
 * 原来是每行现造一个 `new RegExp("^\\s{0," + indent + "}")`：流式期间一个几百行的
 * 代码块每帧重建几百个正则。这里按 indent 缓存正则（indent 只来自真实围栏行，取值极少），
 * 并对「首字符不是空白」的行直接返回 —— 那种行上该正则匹配的是空串，等于没改。
 */
const indentReCache = new Map();
const WS_CHAR_RE = /^\s$/;

function stripLeadingIndent(line, indent) {
  if (!line) return line;
  const c0 = line.charCodeAt(0);
  if (c0 !== 32 && c0 !== 9 && !WS_CHAR_RE.test(line[0])) return line;
  let re = indentReCache.get(indent);
  if (!re) {
    re = new RegExp(`^\\s{0,${indent}}`);
    indentReCache.set(indent, re);
  }
  return line.replace(re, '');
}

/**
 * 代码块正文转义。
 * escapeHtml 是逐字符替换，天然可拼：escape(a + b) === escape(a) + escape(b)。
 * 未闭合的那个尾块每帧都在变长，所以接着上一帧的结果只转义新长出来的那一段；
 * 成立条件是「上一帧的正文是新正文的前缀」，不成立就整块重算，
 * 因此返回值和 escapeHtml(raw) 永远相同。
 * 记忆只留一份（同一时刻只有一个尾块在长），超大块不记忆，避免长留一份几 MB 的字符串。
 */
const CODE_ESC_MEMO_MAX = 512 * 1024;
let lastCodeRaw = '';
let lastCodeHtml = '';

function escapeCodeBody(raw) {
  if (raw.length <= CODE_ESC_MEMO_MAX && raw.startsWith(lastCodeRaw)) {
    lastCodeHtml = lastCodeHtml + escapeHtml(raw.slice(lastCodeRaw.length));
    lastCodeRaw = raw;
    return lastCodeHtml;
  }
  const html = escapeHtml(raw);
  if (raw.length <= CODE_ESC_MEMO_MAX) {
    lastCodeRaw = raw;
    lastCodeHtml = html;
  }
  return html;
}

/* --------------------------- 流式缓存 --------------------------- */

/**
 * 流式重绘时每帧都拿整篇正文重调 renderMarkdown，而代码块每帧整体 escapeHtml 重算；
 * 未闭合的那个块每帧都在长，缓存命中率为零 —— 一条带大代码块的长回复就是 O(n²)。
 *
 * 但围栏一旦闭合，它之前的内容就再也不会变：围栏行本身会终止段落/列表/引用/表格，
 * 所以「最后一个已闭合围栏的行尾」是一个安全的切点。按它把正文切成 前缀 + 尾块：
 *   前缀 → 整段渲染结果进缓存，只在新围栏闭合时才重算（流式期间命中率≈100%）
 *   尾块 → 每帧照常渲染，它正是每帧都在增长的那部分
 * 两边都从块边界开始，拼起来与整篇渲染逐字节相同（不是新的增量解析器，只是切段） 。
 * 内存上限：HEAD_CACHE_MAX × 一篇前缀的 HTML。
 */
const HEAD_CACHE_MAX = 2;
/** @type {{ head: string, html: string }[]} */
const headCache = [];

const FENCE_OPEN_RE = /^(\s*)```([\w+-]*)\s*$/;
const FENCE_CLOSE_RE = /^\s*```\s*$/;
const BLANK_ONLY_RE = /^\s*$/;

const MATH_SINGLE_BRACKET_RE = /^\s*\\\[(.+?)\\\]\s*$/;
const MATH_SINGLE_DOLLAR_RE = /^\s*\$\$(.+?)\$\$\s*$/;
const MATH_OPEN_BRACKET_RE = /^\s*\\\[(.*)$/;
const MATH_OPEN_DOLLAR_RE = /^\s*\$\$(.*)$/;
const MATH_CLOSE_BRACKET_RE = /^(.*)\\\]\s*$/;
const MATH_CLOSE_DOLLAR_RE = /^(.*)\$\$\s*$/;

function matchSingleLineMath(line) {
  let m = MATH_SINGLE_BRACKET_RE.exec(line);
  if (m) {
    const tex = m[1].trim();
    if (tex && !/\\\]/.test(m[1])) return tex;
  }
  m = MATH_SINGLE_DOLLAR_RE.exec(line);
  if (m) {
    const tex = m[1].trim();
    if (tex && !m[1].includes('$$')) return tex;
  }
  return null;
}

/**
 * @param {string} line
 * @returns {{ kind: 'bracket' | 'dollar', rest: string } | null}
 */
function matchMathBlockOpen(line) {
  if (matchSingleLineMath(line) !== null) return null;
  let m = MATH_OPEN_BRACKET_RE.exec(line);
  if (m && !/\\\]/.test(m[1])) return { kind: 'bracket', rest: m[1] };
  m = MATH_OPEN_DOLLAR_RE.exec(line);
  if (m && !m[1].includes('$$')) return { kind: 'dollar', rest: m[1] };
  return null;
}

function matchMathBlockClose(line, kind) {
  const re = kind === 'bracket' ? MATH_CLOSE_BRACKET_RE : MATH_CLOSE_DOLLAR_RE;
  const m = re.exec(line);
  return m ? m[1] : null;
}

function isMathBlockStart(line) {
  return matchSingleLineMath(line) !== null || matchMathBlockOpen(line) !== null;
}

/**
 * 找出「已彻底闭合、后续追加文本也不会再改变前面块结构」的切点下标（没有则返回 -1）。
 *
 * 与 renderBlocks 判定逐条对齐：
 *  1. 围栏代码块一旦闭合，闭合行之后即安全边界；
 *  2. 块级公式（单行或跨行 `\[...\]` / `$$...$$`）一旦闭合，闭合行之后即安全边界；
 *  3. 围栏/公式外遇到带换行的空行（且此前已有非空内容），空行终止前方的段落/标题/列表/引用/表格/分隔线；
 *  4. 未闭合围栏与未闭合块级公式内部永不切分（哪怕中间出现空行）。
 */
function stableBlockCut(text) {
  let inBlock = false;
  /** @type {'bracket' | 'dollar' | null} */
  let inMath = null;
  let hasContent = false;
  let cut = -1;
  let pos = 0;
  const len = text.length;

  while (pos < len) {
    let lineEnd = text.indexOf('\n', pos);
    if (lineEnd === -1) lineEnd = len;
    const line = text.slice(pos, lineEnd);
    const nextPos = lineEnd < len ? lineEnd + 1 : len;

    if (inBlock) {
      if (FENCE_CLOSE_RE.test(line)) {
        inBlock = false;
        hasContent = true;
        cut = nextPos;
      }
    } else if (inMath) {
      if (matchMathBlockClose(line, inMath) !== null) {
        inMath = null;
        hasContent = true;
        cut = nextPos;
      }
    } else if (FENCE_OPEN_RE.test(line)) {
      inBlock = true;
      hasContent = true;
    } else if (matchSingleLineMath(line) !== null) {
      hasContent = true;
      cut = nextPos;
    } else {
      const mathOpen = matchMathBlockOpen(line);
      if (mathOpen) {
        inMath = mathOpen.kind;
        hasContent = true;
      } else if (BLANK_ONLY_RE.test(line)) {
        if (hasContent && lineEnd < len) {
          cut = nextPos;
        }
      } else {
        hasContent = true;
      }
    }

    if (lineEnd === len) break;
    pos = nextPos;
  }

  return cut;
}

/**
 * 把 Markdown 原文切分为「已闭合稳定前缀 + 仍在生长的尾部」（均保留归一化后的 `\n`）。
 * 流式渲染器据此只增量追加新闭合的块，避免每帧整篇销毁重建 DOM。
 *
 * @param {string} src Markdown 原文
 * @returns {{ stable: string, tail: string }}
 */
export function splitStableMarkdown(src) {
  const text = String(src ?? '').replace(/\r\n?/g, '\n');
  const cut = stableBlockCut(text);
  if (cut <= 0) return { stable: '', tail: text };
  return {
    stable: text.slice(0, cut),
    tail: cut < text.length ? text.slice(cut) : '',
  };
}

function cachedHeadHtml(head) {
  for (let k = 0; k < headCache.length; k += 1) {
    if (headCache[k].head === head) return headCache[k].html;
  }
  const html = renderBlocks(head);
  if (headCache.length >= HEAD_CACHE_MAX) headCache.shift();
  headCache.push({ head, html });
  return html;
}

/* ------------------------------ 主函数 ------------------------------ */

/**
 * 渲染一段 Markdown。
 *
 * 对外仍然是纯函数（输出只由入参决定）：下面的切段缓存只影响耗时，不影响结果字节。
 * 流式调用方每帧传整篇正文就行，不需要自己拆。
 *
 * @param {string} src Markdown 原文
 * @returns {string} HTML
 */
export function renderMarkdown(src) {
  const text = String(src ?? '').replace(/\r\n?/g, '\n');
  const cut = stableBlockCut(text);
  if (cut <= 0) return renderBlocks(text);
  const tail = cut < text.length ? renderBlocks(text.slice(cut)) : '';
  return cachedHeadHtml(text.slice(0, cut)) + tail;
}

/**
 * 单篇（已归一化 \r\n → \n 的）正文的块级渲染。
 * 从 renderMarkdown 里抽出来，是为了让上面的流式缓存能把前缀和尾块分别渲染。
 *
 * @param {string} text 已经做过换行归一化的正文
 */
function renderBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      const indent = fence[1].length;
      const lang = fence[2] || '';
      const buf = [];
      i += 1;
      while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i])) {
        // 去掉围栅自身的缩进：列表里缩进两格写的代码块，不该带着两格空白进 <pre>
        buf.push(indent ? stripLeadingIndent(lines[i], indent) : lines[i]);
        i += 1;
      }
      i += 1; // 跳过结束围栏
      const code = escapeCodeBody(buf.join('\n'));
      const label = lang ? `<span class="code-lang">${escapeHtml(lang)}</span>` : '';
      out.push(`<div class="md-code">${label}<pre><code>${code}</code></pre></div>`);
      continue;
    }

    // 块级数学/化学公式（单行或跨行 `\[...\]` / `$$...$$`）
    const singleMath = matchSingleLineMath(line);
    if (singleMath !== null) {
      out.push(mathNodeHtmlFromEscaped(escapeHtml(singleMath), { tag: 'div', display: 'block', pending: false }));
      i += 1;
      continue;
    }

    const mathOpen = matchMathBlockOpen(line);
    if (mathOpen) {
      const buf = [mathOpen.rest];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const closeHead = matchMathBlockClose(lines[i], mathOpen.kind);
        if (closeHead !== null) {
          buf.push(closeHead);
          closed = true;
          i += 1;
          break;
        }
        buf.push(lines[i]);
        i += 1;
      }
      const tex = buf.join('\n').trim();
      if (tex || !closed) {
        out.push(mathNodeHtmlFromEscaped(escapeHtml(tex || line.trim()), {
          tag: 'div',
          display: 'block',
          pending: !closed,
        }));
      }
      continue;
    }

    // 空行
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 分隔线
    if (/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr class="md-hr" />');
      i += 1;
      continue;
    }

    // 标题
    const h = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
    if (h) {
      const level = h[1].length;
      out.push(`<h${level} class="md-h">${inline(h[2].trim())}</h${level}>`);
      i += 1;
      continue;
    }

    // 表格
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const rows = [line];
      let j = i + 1;
      while (j < lines.length && lines[j].includes('|') && lines[j].trim()) {
        rows.push(lines[j]);
        j += 1;
      }
      out.push(renderTable(rows));
      i = j;
      continue;
    }

    // 引用
    if (/^\s{0,3}>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i += 1;
      }
      const raw = buf.join('\n');
      if (raw.trim()) {
        out.push(`<blockquote class="md-quote">${inline(raw).replace(/\n/g, '<br />')}</blockquote>`);
      }
      continue;
    }

    // 列表
    const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (!m || /\d/.test(m[2]) !== ordered) break;
        const indent = m[1].length;
        items.push({ indent, text: m[3], ordered });
        i += 1;
        // 续行
        while (
          i < lines.length &&
          /^\s{2,}\S/.test(lines[i]) &&
          !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]) &&
          // 遇围栅或块级公式就停：列表里嵌代码块/展示公式没法用一个 li 表达，
          // 让列表到此结束、围栅/公式交给外层按独立块渲染。
          !/^\s*```/.test(lines[i]) &&
          !isMathBlockStart(lines[i])
        ) {
          items[items.length - 1].text += '\n' + lines[i].trim();
          i += 1;
        }
      }
      const base = Math.min(...items.map((x) => x.indent));
      const html = items
        .map((it) => {
          const nested = it.indent > base ? ' md-li-nested' : '';
          const text = inline(it.text).replace(/\n/g, '<br />');
          return `<li class="md-li${nested}">${text}</li>`;
        })
        .join('');
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag} class="md-list">${html}</${tag}>`);
      continue;
    }

    // 普通段落（吃到空行为止）
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !isMathBlockStart(lines[i]) &&
      !/^\s{0,3}#{1,6}\s/.test(lines[i]) &&
      !/^\s{0,3}>\s?/.test(lines[i]) &&
      !/^(\s*)([-*+]|\d+[.)])\s+/.test(lines[i]) &&
      !/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]) &&
      // 表头：这一行带 |、下一行是分隔行 → 交给表格分支，别吞进段落。
      // 模型经常不空行就给出表格（“数据如下：”下一行就是表头）。
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))
    ) {
      para.push(lines[i]);
      i += 1;
    }
    if (para.length) {
      out.push(`<p class="md-p">${inline(para.join('\n')).replace(/\n/g, '<br />')}</p>`);
    } else {
      i += 1;
    }
  }

  return out.join('');
}
