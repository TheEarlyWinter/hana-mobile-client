/* tests/math_render.test.mjs
 *
 * Markdown 公式占位解析、按需 KaTeX + mhchem 渲染、流式安全切分、安全防注入、
 * 流式节点跨容器水合与分包隔离验证。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMarkdown, splitStableMarkdown } from '../web/md.js';
import { hydrateMath } from '../web/math-hydrator.js';
import { renderMathToHtml } from '../web/math-runtime.js';
import { readDistManifest, distDir } from '../gateway/web-build.mjs';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const webRoot = path.join(repoRoot, 'web');

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', '#39': "'" };
function decodeHtmlAttr(s) {
  return String(s).replace(/&(lt|gt|amp|quot|#39);/g, (m, k) => ENTITIES[k] || m);
}

/** 轻量真实语义 DOM 桩（支持 [data-math-src]、isConnected、contains、head）。 */
function createDomEnv() {
  const head = { children: [], appendChild(n) { n.parentNode = head; this.children.push(n); } };
  const docRoot = { tagName: 'HTML', parentNode: null };
  head.parentNode = docRoot;

  function makeEl(tag = 'div') {
    const attrs = new Map();
    const classes = new Set();
    const children = [];
    let html = '';
    const el = {
      tagName: String(tag).toUpperCase(),
      children,
      parentNode: null,
      id: '',
      textContent: '',
      get isConnected() {
        let cur = el;
        while (cur) {
          if (cur === docRoot) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      classList: {
        add(c) { classes.add(c); },
        contains(c) { return classes.has(c); },
      },
      set className(v) {
        classes.clear();
        for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c);
      },
      get className() {
        return Array.from(classes).join(' ');
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'class') el.className = v;
        if (k === 'id') el.id = String(v);
      },
      appendChild(child) {
        if (child.parentNode) {
          const prev = child.parentNode.children;
          const idx = prev.indexOf(child);
          if (idx !== -1) prev.splice(idx, 1);
        }
        children.push(child);
        child.parentNode = el;
        return child;
      },
      get firstChild() { return children[0] || null; },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      querySelectorAll(selector) {
        const attrOnly = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector);
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (attrOnly) {
              if (c.getAttribute?.(attrOnly[1]) !== null) out.push(c);
            } else if (selector.startsWith('.')) {
              if (c.classList?.contains(selector.slice(1))) out.push(c);
            }
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      get innerHTML() { return html; },
      set innerHTML(val) {
        html = String(val ?? '');
        children.length = 0;
        // 提取顶层与内层带 data-math-src 的占位元素
        const re = /<(div|span)\s+([^>]*data-math-src="[^"]*"[^>]*)>([\s\S]*?)<\/\1>/g;
        let m;
        while ((m = re.exec(html)) !== null) {
          const child = makeEl(m[1]);
          const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
          let am;
          while ((am = attrRe.exec(m[2])) !== null) {
            child.setAttribute(am[1], decodeHtmlAttr(am[2]));
          }
          child.textContent = m[3];
          el.appendChild(child);
        }
      },
    };
    return el;
  }

  const body = makeEl('body');
  body.parentNode = docRoot;
  return {
    head,
    body,
    getElementById(id) {
      return head.children.find((n) => n.id === id) || null;
    },
    createElement(tag) {
      return makeEl(tag);
    },
  };
}

await t('1. 手机截图磷钼酸与硫辛酸真实消息：占位与 KaTeX 全链路渲染正确', () => {
  const phoneMsg = [
    '按附件第 5 节，磷钼酸是氧化引发剂，硫辛酸是开环聚合的单体。可写成下面两式。',
    '',
    '**1. 引发：磷钼酸接受硫辛酸的一个电子**',
    '',
    '\\[',
    '\\mathrm{TA}+[PMo_{12}O_{40}]^{3-}',
    '\\longrightarrow',
    '\\mathrm{TA}^{\\bullet+}+[PMo_{12}O_{40}]^{4-}',
    '\\]',
    '',
    'TA 是硫辛酸，\\(\\mathrm{TA}^{\\bullet+}\\) 是硫辛酸自由基阳离子。',
    '',
    '**2. 总反应：硫辛酸的五元二硫环开环，形成聚硫辛酸（PTA）**',
    '',
    '\\[',
    'n\\,\\mathrm{TA}',
    '\\xrightarrow[\\text{丙酮，室温}]',
    '{\\mathrm{H_3PMo_{12}O_{40}}\\;(\\text{引发剂})}',
    '\\left[-\\mathrm{S-CH(R)-CH_2-CH_2-S}-\\right]_n',
    '\\qquad',
    'R=\\mathrm{-(CH_2)_4-COOH}',
    '\\]',
  ].join('\n');

  const html = renderMarkdown(phoneMsg);
  const env = createDomEnv();
  const box = env.createElement('div');
  env.body.appendChild(box);
  box.innerHTML = html;

  const nodes = box.querySelectorAll('[data-math-src]');
  assert.equal(nodes.length, 3, '应识别出 2 个块级公式 + 1 个行内公式');
  assert.equal(nodes[0].getAttribute('data-math-display'), 'block');
  assert.equal(nodes[1].getAttribute('data-math-display'), 'inline');
  assert.equal(nodes[2].getAttribute('data-math-display'), 'block');
  assert.ok(!html.includes('\\longrightarrow') || html.includes('data-math-src="'), '公式应包在占位标签内');

  for (const n of nodes) {
    const tex = n.getAttribute('data-math-src');
    const display = n.getAttribute('data-math-display') === 'block';
    const katexHtml = renderMathToHtml(tex, display);
    assert.ok(katexHtml.includes('katex'), 'KaTeX 应产出 .katex 节点');
    if (display) assert.ok(katexHtml.includes('katex-display'), '块级公式应产出 .katex-display');
    assert.ok(!katexHtml.includes('katex-error'), `真实方程式不应出现报错：\n${katexHtml}`);
    assert.ok(!katexHtml.includes('\\['), '输出不应漏出原始定界符');
  }
});

await t('2. mhchem 化学式 \\ce{...} 正常经 KaTeX 运行时渲染', () => {
  const md = '反应：$$\\ce{n TA ->[H3PMo12O40] [-S-CH(R)-CH2-CH2-S-]_n}$$';
  const html = renderMarkdown(md);
  const env = createDomEnv();
  const box = env.createElement('div');
  box.innerHTML = html;
  const node = box.querySelectorAll('[data-math-src]')[0];
  assert.ok(node);
  const katexHtml = renderMathToHtml(node.getAttribute('data-math-src'), true);
  assert.ok(katexHtml.includes('katex-display'));
  assert.ok(!katexHtml.includes('katex-error'), 'mhchem \\ce 语法不应触发 katex-error');
});

await t('3. 四套定界符、价格防误伤与代码屏蔽', () => {
  const md = [
    '四套：$x^2+y^2=z^2$、\\(a < b & c\\)、\\[E=mc^2\\]、$$\\alpha+\\beta$$。',
    '',
    '价格反例：$100、预算 $100 到 $200 之间、价格 $5-$10、带空格 $ 100 $、转义 \\$x\\$。',
    '',
    '行内代码 `$not_math$` 与围栏代码块：',
    '```tex',
    '\\[keep_raw_in_fence\\]',
    '```',
  ].join('\n');

  const html = renderMarkdown(md);
  const env = createDomEnv();
  const box = env.createElement('div');
  box.innerHTML = html;
  const mathNodes = box.querySelectorAll('[data-math-src]');
  assert.equal(mathNodes.length, 4, `只应有 4 个真实公式，实得 ${mathNodes.length}`);
  assert.equal(mathNodes[0].getAttribute('data-math-src'), 'x^2+y^2=z^2');
  assert.equal(mathNodes[1].getAttribute('data-math-src'), 'a < b & c');
  assert.equal(mathNodes[2].getAttribute('data-math-src'), 'E=mc^2');
  assert.equal(mathNodes[3].getAttribute('data-math-src'), '\\alpha+\\beta');

  assert.ok(html.includes('$100'), '$100 应保持普通文本');
  assert.ok(html.includes('$5-$10'), '$5-$10 不应被误判为公式');
  assert.ok(html.includes('$ 100 $'), '$ 100 $ 不应被误判为公式');
  assert.ok(html.includes('<code>$not_math$</code>'), '行内代码内的 $ 不应触发公式');
  assert.ok(html.includes('<pre><code>\\[keep_raw_in_fence\\]</code></pre>'), '围栏代码块内公式应原样输出');

  // 对包含 < & 的行内公式调用真实 KaTeX，不出现二次转义错误
  const ltOut = renderMathToHtml(mathNodes[1].getAttribute('data-math-src'), false);
  assert.ok(ltOut.includes('katex') && !ltOut.includes('&amp;lt;'));
});

await t('4. splitStableMarkdown 流式切分：闭合/未闭合（含内部空行）逐字节一致且带 pending 标记', () => {
  const closedDoc = [
    '前文段落。',
    '',
    '\\[',
    'A = B',
    '',
    'C = D',
    '\\]',
    '后续段落',
  ].join('\n');
  const closedSplit = splitStableMarkdown(closedDoc);
  assert.equal(closedSplit.stable + closedSplit.tail, closedDoc);
  assert.equal(
    renderMarkdown(closedSplit.stable) + renderMarkdown(closedSplit.tail),
    renderMarkdown(closedDoc),
  );
  assert.ok(closedSplit.stable.includes('\\]'), '闭合后的公式块应进入 stable');

  const openDoc = '前文。\n\n$$\nx = 1\n\ny = 2';
  const openSplit = splitStableMarkdown(openDoc);
  assert.equal(openSplit.stable, '前文。\n\n');
  assert.equal(openSplit.tail, '$$\nx = 1\n\ny = 2');
  assert.equal(
    renderMarkdown(openSplit.stable) + renderMarkdown(openSplit.tail),
    renderMarkdown(openDoc),
  );
  const openHtml = renderMarkdown(openDoc);
  assert.ok(openHtml.includes('data-math-pending="1"'), '未闭合跨行公式应标记 data-math-pending="1"');
});

await t('5. 安全性：XSS、javascript: 协议、\\htmlClass 与过量宏展开均受限', () => {
  const scriptHtml = renderMarkdown('$<script>alert(1)</script>$');
  assert.ok(!scriptHtml.includes('<script>'));

  const hrefOut = renderMathToHtml('\\href{javascript:alert(1)}{click}', false);
  assert.ok(!/<a\b/i.test(hrefOut) && !/href\s*=\s*["']?\s*javascript:/i.test(hrefOut), 'trust: false 下不应渲染可点击 javascript: 链接');

  const clsOut = renderMathToHtml('\\htmlClass{evil}{x}', false);
  assert.ok(!/class="[^"]*\bevil\b/i.test(clsOut) && clsOut.includes('#cc0000'), 'trust: false 不应透出任意 class 属性');

  const macroLoop = '\\def\\a{\\a\\a}\\a';
  const macroOut = renderMathToHtml(macroLoop, false);
  assert.ok(typeof macroOut === 'string' && macroOut.includes('katex-error'));
});

await t('6. hydrateMath：零公式零加载、流式节点跨容器保留、同步缓存与单节点错误降级', async () => {
  const env = createDomEnv();
  let calls = 0;
  const loader = async () => {
    calls += 1;
    return {
      ensureKatexStyles(d) {
        const s = d.createElement('style');
        s.id = 'hana-katex-styles';
        d.head.appendChild(s);
      },
      renderMathToHtml(tex, display) {
        if (tex === 'BOOM') throw new Error('boom');
        return `<span class="${display ? 'katex-display' : 'katex'}">${tex}</span>`;
      },
    };
  };

  // (a) 零公式不触发 loadRuntime
  const plain = env.createElement('div');
  env.body.appendChild(plain);
  plain.innerHTML = renderMarkdown('纯文本没有公式。');
  const zeroRes = await hydrateMath(plain, { doc: env, loadRuntime: loader });
  assert.equal(zeroRes, 0);
  assert.equal(calls, 0);

  // (b) 模拟 chat-renderer 的 holder -> .md-stream-stable 异步搬迁
  const holder = env.createElement('div');
  const stableContainer = env.createElement('div');
  env.body.appendChild(stableContainer);
  holder.innerHTML = renderMarkdown('$$a+b$$');
  let resolveLoader;
  const pendingLoader = () => new Promise((r) => { resolveLoader = r; });
  const hydratePromise = hydrateMath(holder, { doc: env, loadRuntime: pendingLoader });
  while (holder.firstChild) stableContainer.appendChild(holder.firstChild);
  resolveLoader({
    ensureKatexStyles() {},
    renderMathToHtml: (tex) => `<span class="katex-display">${tex}</span>`,
  });
  const movedCount = await hydratePromise;
  assert.equal(movedCount, 1, '已迁移进文档的 holder 节点仍应完成水合');
  const hydratedEl = stableContainer.querySelectorAll('[data-math-src]')[0];
  assert.equal(hydratedEl.getAttribute('data-math-rendered'), '1');
  assert.ok(hydratedEl.innerHTML.includes('katex-display'));

  // (c) 单节点渲染异常降级，不影响同容器其它公式与原始降级文本
  const errBox = env.createElement('div');
  env.body.appendChild(errBox);
  errBox.innerHTML = renderMarkdown('$$BOOM$$\n\n$$OK$$');
  const errCount = await hydrateMath(errBox, { doc: env, loadRuntime: loader });
  assert.equal(errCount, 1);
  const pair = errBox.querySelectorAll('[data-math-src]');
  assert.equal(pair[0].getAttribute('data-math-rendered'), 'error');
  assert.ok(pair[0].textContent.includes('BOOM'), '失败节点应保留 .md-math-raw 原文');
  assert.equal(pair[1].getAttribute('data-math-rendered'), '1');

  // (d) 默认路径连续水合两次，第二次同步返回（缓存且已加载 runtime）
  const liveA = env.createElement('div');
  env.body.appendChild(liveA);
  liveA.innerHTML = renderMarkdown('$E=mc^2$');
  const asyncCount = await hydrateMath(liveA, { doc: env });
  assert.equal(asyncCount, 1);

  const liveB = env.createElement('div');
  env.body.appendChild(liveB);
  liveB.innerHTML = renderMarkdown('$E=mc^2$');
  const syncCount = hydrateMath(liveB, { doc: env });
  assert.equal(typeof syncCount, 'number', '已加载默认 runtime 后应同步返回渲染计数');
  assert.equal(syncCount, 1);
});

await t('7. 构建分包隔离：主包 app.<hash>.js 不含 KaTeX，按需分块内含内联字体样式', async () => {
  const manifest = await readDistManifest(webRoot);
  assert.ok(manifest, '应先跑过 npm run build 生成 manifest.json');
  const distPath = distDir(webRoot);
  const mainJs = await fs.readFile(path.join(distPath, manifest.js), 'utf8');
  assert.ok(!mainJs.includes('KaTeX_Main'), '主入口包不应包含 KaTeX 字体名');
  assert.ok(!mainJs.includes('katex-display'), '主入口包不应包含 KaTeX 渲染逻辑');

  const jsChunks = (manifest.chunks || []).filter((n) => n.endsWith('.js'));
  let foundMathChunk = false;
  for (const name of jsChunks) {
    const code = await fs.readFile(path.join(distPath, name), 'utf8');
    if (code.includes('katex-display') && code.includes('data:font/woff2;base64,')) {
      foundMathChunk = true;
      break;
    }
  }
  assert.ok(foundMathChunk, '应在按需 chunk 中找到 katex-display 与内联 data:font/woff2;base64');
});

if (bad > 0) {
  console.error(`\nFAILED: ${bad} test(s) failed.`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
