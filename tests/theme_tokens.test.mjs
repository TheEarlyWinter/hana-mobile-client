/* tests/theme_tokens.test.mjs
 *
 * 强调色的单一来源守卫。
 *
 * 起因：为了让多套皮肤只改一处就能换掉强调色，--accent-light / --user-bg / 深色组件层的
 * 半透明描边全部改成 rgba(var(--accent-rgb), …) 派生。但 --accent 本身仍是十六进制字面量，
 * 于是同一支颜色有了两个来源：--accent 与 --accent-rgb。两者一旦对不上，
 * 就会出现「按钮是 A 蓝、焦点环是 B 蓝」这种只有细看才发现的错。
 *
 * 三条规则：
 * 1. 每个主题块里 --accent 的 RGB 必须等于 --accent-rgb 的三个数；
 * 2. --accent-light 与 --user-bg 必须写成 rgba(var(--accent-rgb), …) 派生；
 * 3. 除 var(--x, …) 的兜底值外，CSS 里不许再出现这两个颜色的字面量 rgba。
 * 4. 深色块里不许出现非中性、非语义的 rgb()/rgba() 字面量（浮层底/卡片底必须由
 *    --bg-rgb / --card-rgb / --border-rgb / --text-rgb 派生）。
 *
 * 规则 3 的兜底豁免是刻意的：`var(--accent-light, rgba(83, 125, 150, 0.08))` 这类写法在
 * 变量缺失时才生效，是防御而不是来源；把它们一起改掉反而会让兜底链断掉。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** web/ 下所有样式表（跳过构建产物）。 */
function listCss(dir = webRoot, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist') continue;
      listCss(full, out);
    } else if (entry.name.endsWith('.css')) {
      out.push(full);
    }
  }
  return out;
}

/** 取某个主题文件里第一条 `--name: value;` 的值。注释行以 * 开头，不会命中。 */
function tokenValue(text, name) {
  const re = new RegExp(`^\\s*--${name}:\\s*([^;]+);`, 'm');
  const match = text.match(re);
  return match ? match[1].trim() : null;
}

const hexToRgb = (hex) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].join(', ');
};

const THEMES = ['web/themes/warm-paper.css', 'web/themes/dark.css'];

await t('--accent 与 --accent-rgb 必须是同一支颜色', () => {
  for (const rel of THEMES) {
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    const accent = tokenValue(text, 'accent');
    const rgb = tokenValue(text, 'accent-rgb');
    assert.ok(accent, `${rel} 缺少 --accent`);
    assert.ok(rgb, `${rel} 缺少 --accent-rgb`);
    assert.match(accent, /^#[0-9a-fA-F]{6}$/, `${rel} 的 --accent 应是六位十六进制`);
    assert.equal(rgb.replace(/\s+/g, ' '), hexToRgb(accent), `${rel}：--accent ${accent} 与 --accent-rgb ${rgb} 对不上`);
  }
});

await t('--accent-light / --user-bg 必须由 --accent-rgb 派生', () => {
  for (const rel of THEMES) {
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    for (const name of ['accent-light', 'user-bg']) {
      const value = tokenValue(text, name);
      assert.ok(value, `${rel} 缺少 --${name}`);
      assert.equal(
        value,
        `rgba(var(--accent-rgb), ${value.match(/[\d.]+\)$/)[0]}`,
        `${rel} 的 --${name} 应写成 rgba(var(--accent-rgb), …)，实际是 ${value}`,
      );
    }
  }
});

await t('CSS 里不许再出现 accent 的字面量 rgba（var 兜底与注释除外）', () => {
  const offenders = [];
  // 块注释先在原位抹成空格（保留换行），否则注释里举反例的那行会被当成违规；
  // 行号仍然对得上原文件。
  const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '));

  for (const full of listCss()) {
    const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
    const lines = stripComments(fs.readFileSync(full, 'utf8')).split('\n');
    lines.forEach((line, i) => {
      // 先把 var(--x, rgba(...)) 这种兜底整段摘掉，剩下的才是有风险的裸写
      const stripped = line.replace(/var\(--[a-z-]+,\s*rgba\([^)]*\)\s*\)/gi, '');
      if (/rgba\(\s*(83,\s*125,\s*150|143,\s*180,\s*203)/i.test(stripped)) {
        offenders.push(`${rel}:${i + 1} ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [], `这些地方写死了强调色，换皮肤后会残留旧蓝：\n      ${offenders.join('\n      ')}`);
});

/* 语义色白名单：这两个是「坏消息」的固定信号，不跟配色走。
 * 它们故意不拆 rgb 源——冷色皮肤下危险红仍然应该是红的，改成跟随底色的灰蓝反而丢掉语义。 */
const SEMANTIC_RGB = [
  '229, 154, 154', // --danger-rgb：危险/失败态（casual 错误条、设置里的破坏性按钮、warning 角标）
  '122, 48, 46',   // .connection-banner.is-down 的深红实底：断线要被看见，语义固定
];

await t('深色块的 rgb() 字面量必须是中性色或语义色（浮层底/卡片底须走 rgb 源派生）', () => {
  const rel = 'web/themes/dark.css';
  const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
  // 注释先原位抹成空格（保留换行），否则注释里举反例的那几行会被当成违规；行号仍然对得上。
  const lines = text.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' ')).split('\n');

  const offenders = [];
  lines.forEach((line, i) => {
    // 只抓「三个数字紧跟左括号」的字面量：rgba(var(--x-rgb), …) 这类派生写法不会被误伤。
    const re = /\brgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\b/gi;
    let match;
    while ((match = re.exec(line)) !== null) {
      const rgb = [match[1], match[2], match[3]].map(Number);
      // 三数相等 = 纯黑/纯白/灰阶，与皮肤冷暖无关，放行。
      if (rgb[0] === rgb[1] && rgb[1] === rgb[2]) continue;
      if (SEMANTIC_RGB.includes(rgb.join(', '))) continue;
      offenders.push(`${rel}:${i + 1}  ${match[0]})  ${line.trim()}`);
    }
  });

  assert.deepEqual(
    offenders,
    [],
    '深色块里还有写死的暖色字面量。这会让冷色皮肤露出暖色块，改成 rgb(var(--xxx-rgb), α) 派生'
      + '（先在变量层的「辅助色」块加/复用 --bg-rgb、--card-rgb、--border-rgb、--text-rgb）：\n      '
      + offenders.join('\n      '),
  );
});

if (bad > 0) {
  console.log(`\n${bad} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
