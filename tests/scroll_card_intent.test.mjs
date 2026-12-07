/* 被动内容不能重新抢滚动（P1-06）
 *
 * scroll-pin 现在能认出手势意图了，但只要还有调用点传 force=true，那条意图就被绕过：
 * force 直接走 pin()，把 pinned 改回 true。文件卡、交互卡都是「被动到达」的内容——
 * 用户已经在看历史，这时插一张卡不该把他拽回底部。
 *
 * 这里钉住四件事：
 *   1. 两类卡片（文件 / 交互）都不再传 force；
 *   2. 首屏补位（bottomSettler）认 scrollPin 的意图，而不是自己算几何；
 *   3. 键盘/视口复位复用同一个意图，不另起一份 nearBottom 状态；
 *   4. 真正该强制贴底的路径还在（用户自己发消息、点回底按钮）——不能一刀切删掉 force。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const renderer = fs.readFileSync(fileURLToPath(new URL('../web/chat-renderer.js', import.meta.url)), 'utf8');
const settler = fs.readFileSync(fileURLToPath(new URL('../web/scroll-to-bottom.js', import.meta.url)), 'utf8');
const lifecycle = fs.readFileSync(fileURLToPath(new URL('../web/mobile-lifecycle.js', import.meta.url)), 'utf8');

let bad = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

function extractFunction(body, signature) {
  const at = body.indexOf(signature);
  if (at < 0) return null;
  const braceAt = body.indexOf('{', at);
  if (braceAt < 0) return null;
  let depth = 0;
  for (let i = braceAt; i < body.length; i += 1) {
    const c = body[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return body.slice(at, i + 1);
    }
  }
  return null;
}

const appendFileCards = extractFunction(renderer, 'function appendFileCards(files, host = null)');
const appendHistory = extractFunction(renderer, 'function appendHistoryFileCards(files)');
// appendCard 的签名带解构参数（`{ sessionFiles = [] } = {}`），大括号配对会提前命中参数里的 {
// 所以用切片而不是 extractFunction。
const appendCardAt = renderer.indexOf('function appendCard(');
const appendCard = appendCardAt >= 0 ? renderer.slice(appendCardAt, appendCardAt + 900) : null;

t('实时文件卡不再强制贴底', () => {
  assert.ok(appendFileCards, '没找到 appendFileCards');
  assert.ok(!/scrollToBottom\(true\)/.test(appendFileCards), '文件卡到达时不应传 force');
  assert.match(appendFileCards, /if \(!isPrepending\(\)\) scrollToBottom\(\);/, '应改成跟随当前意图');
});

t('历史回放的文件卡也不再强制贴底（两条分支都算）', () => {
  assert.ok(appendHistory, '没找到 appendHistoryFileCards');
  assert.ok(!/scrollToBottom\(true\)/.test(appendHistory), '历史文件卡不应传 force');
  const calls = appendHistory.match(/scrollToBottom\(\)/g) || [];
  assert.ok(calls.length >= 2, `两条分支都应改成无条件跟随，实际找到 ${calls.length} 处`);
});

t('交互卡（show_card / plugin_card / interactive_artifact）同样不抢滚动', () => {
  assert.ok(appendCard, '没找到 appendCard');
  assert.ok(!/scrollToBottom\(true\)/.test(appendCard), '交互卡不应传 force');
  assert.match(appendCard, /if \(!isPrepending\(\)\) scrollToBottom\(\);/, '应改成跟随当前意图');
});

t('首屏补位认滚动意图，不只靠 2px 几何容差', () => {
  assert.match(settler, /isPinned = null,/, 'createInitialBottomSettler 应接受 isPinned');
  assert.match(
    settler,
    /const userLeft = typeof isPinned === 'function' \? !isPinned\(\) : hasScrolledUp\(before\);/,
    'catchUp 应优先用意图判定，缺省时才退回几何判定',
  );
  assert.match(renderer, /isPinned: \(\) => scrollPin\.isPinned\(\),/, 'renderer 应把意图来源传给 settler');
});

t('键盘 / 视口复位复用同一份意图状态', () => {
  assert.match(
    lifecycle,
    /pinned = typeof renderer\.isPinned === 'function' \? renderer\.isPinned\(\) : renderer\.nearBottom\(\);/,
    'trackPinned 应优先读 scrollPin 的意图，而不是自己算 nearBottom',
  );
});

t('该强制贴底的路径还在：不能一刀切删掉 force', () => {
  // 用户自己发消息：appendUser 必须仍然跟到底
  const appendUser = extractFunction(renderer, 'function appendUser(');
  assert.ok(appendUser, '没找到 appendUser');
  assert.match(appendUser, /scrollToBottom\(true\)/, '用户自己发消息仍应强制贴底');

  // 回底按钮 / 开会话 / 首屏定位这些显式动作也保留
  const forced = renderer.match(/scrollToBottom\(true\)/g) || [];
  assert.ok(forced.length >= 3, `强制贴底的调用点不该只剩 ${forced.length} 处`);
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
