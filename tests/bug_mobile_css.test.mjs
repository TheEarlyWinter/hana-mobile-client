import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

async function readWeb(rel) {
  return fs.readFile(path.join(ROOT, 'web', rel), 'utf8');
}

function blockFor(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'm');
  const m = css.match(re);
  assert.ok(m, `Missing CSS rule block for ${selector}`);
  return m[1];
}

test('Bug #1: Home and Chat composer bars permit flex shrinking without overlap at narrow widths', async () => {
  const styleCss = await readWeb('style.css');
  const homeCss = await readWeb('home.css');

  for (const sel of ['.home-composer-bar', '.composer-bar-left', '.composer-bar-right', '.composer-chip-btn']) {
    const body = blockFor(styleCss, sel);
    assert.match(body, /min-width:\s*0\s*;/, `${sel} must allow flex shrinking via min-width: 0`);
  }
  assert.match(blockFor(styleCss, '.composer-bar-left'), /flex:\s*0\s+1\s+auto\s*;/);
  assert.match(blockFor(styleCss, '.composer-bar-right'), /margin-left:\s*auto\s*;/);
  assert.match(blockFor(styleCss, '.composer-chip-btn svg'), /flex-shrink:\s*0\s*;/);
  assert.match(blockFor(styleCss, '.composer-chip-btn .chip-text'), /min-width:\s*0\s*;[\s\S]*overflow:\s*hidden\s*;[\s\S]*text-overflow:\s*ellipsis\s*;/);

  assert.match(blockFor(styleCss, '.composer-tools'), /min-width:\s*0\s*;/);
  assert.match(blockFor(styleCss, '.composer-spacer'), /min-width:\s*4px\s*;/);
  assert.match(blockFor(styleCss, '.model-chip'), /flex:\s*0\s+1\s+auto\s*;[\s\S]*min-width:\s*0\s*;/);

  assert.match(homeCss, /@media\s*\(max-width:\s*440px\)\s*\{[\s\S]*?\.home-composer-card\s+\.home-composer-bar\s*\{\s*gap:\s*4px\s*;/);
  assert.match(homeCss, /@media\s*\(max-width:\s*340px\)\s*\{[\s\S]*?\.home-composer-card\s+\.home-composer-bar\s*\{\s*flex-wrap:\s*wrap\s*;\s*row-gap:\s*6px\s*;/);
});

test('Bug #4 CSS: #file-preview and workspace preview use single outer vertical scroll and readable Markdown styles', async () => {
  const styleCss = await readWeb('style.css');
  const workspaceCss = await readWeb('workspace.css');
  const darkCss = await readWeb('themes/dark.css');

  const fpBody = blockFor(styleCss, '.file-preview-body');
  assert.match(fpBody, /min-height:\s*0\s*;/);
  assert.match(fpBody, /overflow-y:\s*auto\s*;/);
  assert.match(fpBody, /overflow-x:\s*hidden\s*;/);
  assert.match(fpBody, /overscroll-behavior:\s*contain\s*;/);

  for (const sel of ['.file-preview-text', '.file-preview-doc']) {
    const body = blockFor(styleCss, sel);
    assert.match(body, /max-height:\s*none\s*;/, `${sel} must not cap height`);
    assert.match(body, /overflow:\s*visible\s*;/, `${sel} must not create inner vertical scrollbars`);
  }
  assert.match(styleCss, /\.file-preview-doc\.md\s*\{/);
  assert.match(styleCss, /\.file-preview-doc\.md\s+\.md-h\s*\{/);
  assert.match(styleCss, /\.file-preview-doc\.md\s+a\s*\{/);

  const wpBody = blockFor(workspaceCss, '.workspace-preview-body');
  assert.match(wpBody, /min-height:\s*0\s*;/);
  assert.match(wpBody, /overflow-y:\s*auto\s*;/);
  assert.match(wpBody, /overflow-x:\s*hidden\s*;/);

  const wpBodyDoc = blockFor(workspaceCss, '.workspace-preview-body.is-doc');
  assert.match(wpBodyDoc, /flex-direction:\s*column\s*;/);
  assert.match(wpBodyDoc, /justify-content:\s*flex-start\s*;/);

  const wpText = blockFor(workspaceCss, '.workspace-preview-text');
  assert.match(wpText, /max-height:\s*none\s*;/);
  assert.match(wpText, /overflow:\s*visible\s*;/);

  const wpMd = blockFor(workspaceCss, '.workspace-preview-md');
  assert.match(wpMd, /padding:/);
  assert.match(wpMd, /overflow-wrap:\s*anywhere\s*;/);

  assert.match(workspaceCss, /\.workspace-preview-head-actions\s*\{/);
  assert.match(workspaceCss, /\.workspace-preview-mode-btn\s*\{/);
  assert.match(workspaceCss, /\.workspace-preview-mode-btn\[hidden\]\s*\{\s*display:\s*none\s*;/);
  assert.match(workspaceCss, /\.workspace-preview-truncated\s*\{/);

  assert.match(darkCss, /:root\[data-theme='dark'\]\s+\.workspace-preview-text,\s*:root\[data-theme='dark'\]\s+\.workspace-preview-md\s*\{/);
  assert.match(darkCss, /:root\[data-theme='dark'\]\s+\.workspace-preview-md\s+\.md-h,\s*:root\[data-theme='dark'\]\s+\.file-preview-doc\.md\s+\.md-h\s*\{/);
});

test('Bug #6: clipping guards (chat top, feed foot, carousel fade) and @supports-guarded thin mobile scrollbars', async () => {
  const styleCss = await readWeb('style.css');
  const casualCss = await readWeb('casual.css');
  const feedCss = await readWeb('feed/feed.css');
  const workspaceCss = await readWeb('workspace.css');
  const settingsCss = await readWeb('settings.css');

  const carousel = blockFor(styleCss, '.agent-carousel');
  assert.match(carousel, /padding:\s*2px\s+22px\s+2px\s+2px\s*;/);
  assert.match(carousel, /mask-image:\s*linear-gradient\(to right,/);

  for (const [name, css, sel] of [
    ['style.css', styleCss, '.transcript'],
    ['casual.css', casualCss, '.casual-messages'],
  ]) {
    const body = blockFor(css, sel);
    assert.match(body, /min-height:\s*0\s*;/, `${name} ${sel} needs min-height: 0`);
    assert.match(body, /scroll-padding-top:\s*var\(--space-16/, `${name} ${sel} needs top scroll-padding`);
    assert.match(body, /mask-image:\s*linear-gradient\(to bottom,\s*transparent 0,\s*#000 12px/, `${name} ${sel} needs top fade mask`);
  }

  const feedBody = blockFor(feedCss, '.feed-body');
  assert.match(feedBody, /padding:\s*var\(--space-12\)\s+var\(--space-16\)\s+calc\(var\(--space-32\)\s*\+\s*var\(--space-8\)\)\s*;/);
  assert.match(feedBody, /scroll-padding-bottom:\s*var\(--space-24\)\s*;/);
  const feedFoot = blockFor(feedCss, '.feed-foot');
  assert.match(feedFoot, /position:\s*relative\s*;/);
  assert.match(feedFoot, /z-index:\s*2\s*;/);
  assert.match(feedCss, /\.feed-foot:has\(>\s*\.feed-more\[hidden\]\)\s*\{/);

  // Chromium 121+ ignores ::-webkit-scrollbar width when scrollbar-width is also applied;
  // every file defining scrollbar-width: thin must guard it with @supports not selector(::-webkit-scrollbar).
  for (const [name, css] of [
    ['style.css', styleCss],
    ['workspace.css', workspaceCss],
    ['feed/feed.css', feedCss],
    ['settings.css', settingsCss],
    ['casual.css', casualCss],
  ]) {
    if (css.includes('scrollbar-width: thin')) {
      assert.match(css, /@supports\s+not\s+selector\(::-webkit-scrollbar\)/, `${name} must guard scrollbar-width: thin so WebKit 4px/6px scrollbars take effect`);
    }
    assert.match(css, /::-webkit-scrollbar\s*\{[\s\S]*?width:\s*4px\s*;/, `${name} must define 4px narrow-viewport scrollbar`);
  }
});

test('Phase 2 CSS: home rhythm, idle connDot, drawer hint, login/settings controls, user bubble, compact meta/mood, workspace pill', async () => {
  const styleCss = await readWeb('style.css');
  const homeCss = await readWeb('home.css');
  const settingsCss = await readWeb('settings.css');
  const workspaceCss = await readWeb('workspace.css');
  const darkCss = await readWeb('themes/dark.css');

  // 1. Home vertical rhythm
  const homeStage = blockFor(homeCss, '.home-stage');
  assert.match(homeStage, /gap:\s*var\(--space-10\)\s*;/);
  const homeStageBefore = blockFor(homeCss, '.home-stage::before');
  assert.match(homeStageBefore, /max-height:\s*20px\s*;/);
  assert.match(blockFor(homeCss, '.companion-hero'), /padding-top:\s*var\(--space-2\)\s*;/);

  // 2. Idle #connDot
  const dotIdle = blockFor(styleCss, '.dot.idle');
  assert.match(dotIdle, /background:\s*var\(--text-muted/);
  assert.match(dotIdle, /opacity:\s*0\.52\s*;/);

  // 3. Drawer footer settings cue
  assert.match(blockFor(styleCss, '.foot-user-text'), /min-width:\s*0\s*;/);
  assert.match(blockFor(styleCss, '.foot-user-settings-hint'), /display:\s*inline-flex\s*;/);
  assert.match(blockFor(styleCss, '.foot-user-settings-hint + .foot-user-chevron'), /margin-left:\s*-4px\s*;/);

  // 4. Login password eye toggle & Settings collapsible model accordion
  assert.match(blockFor(styleCss, '.login-pass-wrap'), /position:\s*relative\s*;/);
  assert.match(blockFor(styleCss, '.login-pass-wrap .field'), /padding-right:\s*46px\s*;/);
  assert.match(blockFor(styleCss, '.login-pass-toggle'), /position:\s*absolute\s*;/);
  assert.match(blockFor(styleCss, '.login-pass-icon[hidden]'), /display:\s*none\s*!important\s*;/);

  assert.match(blockFor(settingsCss, '.settings-model-summary'), /border-radius:\s*14px\s*;/);
  assert.match(settingsCss, /\.settings-model-list\[hidden\],\s*\.settings-model-list\.is-collapsed\s*\{\s*display:\s*none\s*!important\s*;/);
  assert.match(darkCss, /:root\[data-theme='dark'\]\s+\.settings-model-summary\s*\{/);

  // 5. Main Chat .bubble-user visual unification
  const bubbleUser = blockFor(styleCss, '.bubble-user');
  assert.match(bubbleUser, /background:\s*var\(--accent,\s*#537D96\)\s*;/);
  assert.match(bubbleUser, /color:\s*var\(--on-accent,\s*#FFFFFF\)\s*;/);
  assert.match(blockFor(styleCss, '.bubble-user a'), /color:\s*inherit\s*;/);
  assert.match(blockFor(styleCss, '.bubble-user .md-h'), /color:\s*inherit\s*;/);
  assert.match(darkCss, /:root\[data-theme='dark'\]\s+\.casual-row--user\s+\.casual-bubble,\s*:root\[data-theme='dark'\]\s+\.bubble-user\s*\{\s*color:\s*var\(--on-accent\)\s*;/);

  // 6. Compact Thinking & Mood header pills
  const metaRow = blockFor(styleCss, '.turn-meta-row');
  assert.match(metaRow, /display:\s*flex\s*;/);
  assert.match(metaRow, /flex-wrap:\s*wrap\s*;/);
  assert.match(blockFor(styleCss, '.turn-meta-row[hidden]'), /display:\s*none\s*!important\s*;/);
  assert.match(blockFor(styleCss, '.mood-strip[hidden]'), /display:\s*none\s*!important\s*;/);
  // 沉静视图已按宿主改成裸行（无胶囊背景/边框）：紧凑胶囊只剩经典模式，
  // 沉静一行由 .turn-meta.serene > summary 与 label/counts 接管。
  assert.match(styleCss, /\.turn-meta-row\s*>\s*\.turn-meta\.is-compact:not\(\.serene\):not\(\[open\]\)\s*\{/);
  assert.doesNotMatch(styleCss, /\.turn-meta-row\s*>\s*\.turn-meta\.is-compact\.serene\.collapsed/);
  assert.match(styleCss, /\.turn-meta\.serene\s*>\s*summary\s*\.meta-summary-counts\s*\{/);
  assert.match(styleCss, /\.turn-meta-row\s*>\s*\.mood-strip\.is-compact:not\(\[open\]\)\s*\{/);
  assert.match(styleCss, /\.turn-meta-row\s*>\s*\.turn-meta\.has-ops,/);

  // 7. Workspace rounded pill <select>
  assert.match(blockFor(workspaceCss, '.workspace-root-pill'), /border-radius:\s*999px\s*;/);
  assert.match(workspaceCss, /\.workspace-root-pill\[hidden\],\s*\.workspace-root-pill\.hidden\s*\{\s*display:\s*none\s*;/);
  const rootSelect = blockFor(workspaceCss, '.workspace-root-select');
  assert.match(rootSelect, /appearance:\s*none\s*;/);
  assert.match(rootSelect, /border-radius:\s*999px\s*;/);
  assert.match(blockFor(workspaceCss, '.workspace-breadcrumb'), /min-width:\s*0\s*;/);
  assert.match(darkCss, /:root\[data-theme='dark'\]\s+\.workspace-root-pill\s*\{/);
});

/* ------------------------------------------------------------------ */
/* 跨机型兜底：安全区来源收口 + 旧内核特性回退 + 字体自动放大关闭        */
/* ------------------------------------------------------------------ */

/** web/ 下全部 .css（递归，跳过构建产物与预览资源）。 */
async function listWebCss() {
  const out = [];
  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'dist' || entry.name === 'download') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.css')) out.push(full);
    }
  }
  await walk(path.join(ROOT, 'web'));
  return out;
}

/** 相对 web/ 的 POSIX 路径，报错信息里好认。 */
function webRel(file) {
  return path.relative(path.join(ROOT, 'web'), file).split(path.sep).join('/');
}

// 这两处是安全区的「源头」：env() 只允许在这里读，其余文件一律走 var(--safe-*)。
// 允许它们保留的条件是逐行确认——直接给整份文件免检，等于把量产版又放回去了。
const SAFE_AREA_SOURCE_LINES = [
  { file: 'style.css', prop: '--safe-top' },
  { file: 'style.css', prop: '--safe-bottom' },
  { file: 'workspace.css', prop: '--workspace-safe-top' },
  { file: 'workspace.css', prop: '--workspace-safe-bottom' },
];

test('安全区只许在两个根定义处读 env()，其余 CSS 一律走 var(--safe-*)', async () => {
  const files = await listWebCss();
  const hits = [];
  for (const file of files) {
    const rel = webRel(file);
    const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (!/env\(safe-area-inset-(top|bottom)/.test(line)) return;
      const allowed = SAFE_AREA_SOURCE_LINES.some(
        (entry) => entry.file === rel && new RegExp(`^\\s*${entry.prop}\\s*:`).test(line),
      );
      if (!allowed) hits.push(`${rel}:${idx + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(
    hits,
    [],
    `这些地方直接读了 env(safe-area-inset-*)。华为 / HarmonyOS 等 WebView 上它恒为 0px，` +
      `而壳已经在原生桥里下发了 --native-safe-top / --native-safe-bottom，` +
      `所以这些浮层会贴着状态栏或手势条：\n      ${hits.join('\n      ')}`,
  );
});

test('每条 dvh 声明前面都有一份对应的 vh 回退', async () => {
  const files = await listWebCss();
  const hits = [];
  for (const file of files) {
    const rel = webRel(file);
    const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/);
    lines.forEach((line, idx) => {
      const units = line.match(/[\d.]+(dvh|svh|lvh)/g);
      if (!units) return;
      // 注释里的举例不算声明：subagent-sheet.css 顶部注释就写着「75dvh」。
      if (/^\s*(\*|\/\*|\/\/)/.test(line)) return;
      const prev = idx > 0 ? lines[idx - 1] : '';
      for (const unit of units) {
        const num = unit.replace(/(dvh|svh|lvh)$/, '');
        const re = new RegExp(`(?<![\\d.])${num.replace('.', '\\.')}vh`);
        if (!re.test(prev)) {
          hits.push(`${rel}:${idx + 1}: ${unit} 上一行没有 ${num}vh 回退 —— ${line.trim()}`);
        }
      }
    });
  }
  assert.deepEqual(
    hits,
    [],
    `dvh/svh/lvh 要 Chrome 108+。旧内核会把整条声明丢掉，弹层高度就变成 auto（undefined 高度会让面板直接塔掉）：\n      ${hits.join('\n      ')}`,
  );
});

test('html/body 关闭文字自动放大（text-size-adjust: 100%）', async () => {
  const styleCss = await readWeb('style.css');
  const body = blockFor(styleCss, 'html, body');
  assert.match(
    body,
    /-webkit-text-size-adjust:\s*100%\s*;/,
    'html, body 缺 -webkit-text-size-adjust: 100%：Android WebView 会在窄文本块上自动放大字号，同一份页面在不同手机上表现不一致',
  );
  assert.match(
    body,
    /(?<!-webkit-)text-size-adjust:\s*100%\s*;/,
    'html, body 缺标准属性 text-size-adjust: 100%（非 WebKit 内核的兼容写法）',
  );
});
