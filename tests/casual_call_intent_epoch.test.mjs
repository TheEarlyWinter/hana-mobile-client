/* 拨号意图与助手身份（P0-04）
 *
 * 两个绑在一起的问题：
 *   1. 目标和显示身份分两次读。首载通话模块要下载五个 chunk，这段窗口够用户切一次
 *      助手，于是屏幕上是 B 的名字头像、实际拨给 A；
 *   2. 懒加载回来之后没有第二次核对，切走的拨号照样建上下文、照样拨。
 *
 * 这里钉的是取法与检查位置——这两条正是行为测试最难稳定复现的部分（需要精确卡在
 * chunk 下载窗口里切人），而它们一旦写错就是「到底打给谁」这类不能靠人工发现的错。
 * 状态机自己的行为由 casual_call_cancel / casual_call_store 覆盖。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../web/features/casual.js', import.meta.url));
const source = fs.readFileSync(SRC, 'utf8');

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

/** 按大括号配对切出一个函数体（这些函数的字符串字面量不含大括号）。 */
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

const startCall = extractFunction(source, 'async function startCall()');
const disposeCall = extractFunction(source, 'function disposeCall()');
const setAgent = extractFunction(source, 'function setAgent()');
const loadModules = extractFunction(source, 'function loadCallModules()');

t('identify：目标 ID 与显示身份在同一个快照里取', () => {
  assert.ok(startCall, '没找到 startCall');
  // 只允许出现一次 state.currentAgent 读取，且必须赋给局部变量后统一使用
  const reads = startCall.match(/state\.currentAgent/g) || [];
  assert.equal(reads.length, 1, `startCall 里读了 ${reads.length} 次 state.currentAgent；应当只在入口取一次快照`);
  assert.match(startCall, /const agent = state\.currentAgent;/, '快照应落在局部 agent 上');
  assert.match(startCall, /agentIdOf\(agent\)/, 'agentId 必须来自同一个快照');
  assert.match(startCall, /agentNameOf\(agent\)/, 'agentName 必须来自同一个快照');
  assert.match(startCall, /avatarUrl\(agent\)/, 'avatarUrl 必须来自同一个快照');
});

t('identify：三样东西进同一个对象，不再分两次读', () => {
  assert.ok(startCall);
  assert.match(
    startCall,
    /const target = \{[\s\S]{0,200}?agentId,[\s\S]{0,200}?agentName:[\s\S]{0,200}?avatarUrl:/,
    '应把 agentId / agentName / avatarUrl 收进同一个 target 对象',
  );
  assert.match(startCall, /ctx\.store\.startCall\(target\)/, '拨号必须直接传这份快照');
});

t('epoch：拨号意图有自己的代次，并且在懒加载之后复核', () => {
  assert.ok(startCall);
  assert.match(startCall, /const epoch = \+\+callEpoch;/, '拨号起点必须推进代次');
  const awaitAt = startCall.indexOf('const ctx = await ensureCall();');
  const checkAt = startCall.indexOf('if (epoch !== callEpoch) return;', awaitAt);
  assert.ok(awaitAt >= 0, '找不到 ensureCall 的调用点');
  assert.ok(checkAt > awaitAt, '懒加载返回后必须复核代次——这正是「显示 B 拨给 A」的那条缝');
});

t('epoch：建连途中被切走时把这一通收掉，而不是留着占麦克风', () => {
  assert.ok(startCall);
  const startAt = startCall.indexOf('await ctx.store.startCall(target)');
  assert.ok(startAt >= 0);
  const tail = startCall.slice(startAt);
  assert.match(
    tail,
    /if \(epoch !== callEpoch\) \{[\s\S]{0,200}?ctx\.store\.hangup\('user'\)/,
    '建连途中被切走必须 hangup，否则麦克风与前台服务会留在后台',
  );
});

t('锁：只解自己那一把，不把新拨号的锁解掉', () => {
  assert.ok(startCall);
  assert.match(startCall, /callStartingEpoch = epoch;/, '加锁时要记下所有者');
  assert.match(
    startCall,
    /finally \{[\s\S]{0,160}?if \(callStartingEpoch === epoch\) callStarting = false;/,
    'finally 必须只解自己的锁：旧拨号收尾时不能把新拨号的锁解掉',
  );
});

t('epoch：切助手 / 销毁会作废在途拨号', () => {
  assert.ok(disposeCall, '没找到 disposeCall');
  assert.match(disposeCall, /callEpoch \+= 1;/, 'disposeCall 必须推进代次，让卡在懒加载里的拨号作废');
  assert.ok(setAgent, '没找到 setAgent');
  assert.match(setAgent, /disposeCall\(\);/, '换助手必须走 disposeCall（也就是作废在途拨号）');
});

t('懒加载失败不缓存：下一次点电话要重新下载', () => {
  assert.ok(loadModules, '没找到 loadCallModules');
  assert.match(loadModules, /\.catch\(/, '缺少失败分支：会把这个 Promise 的拒绝缓存成永久状态');
  assert.match(
    loadModules,
    /callModulesPromise = null;/,
    '失败后必须把缓存置空，否则这一页里点多少次「重试」都是同一个 rejected Promise',
  );
});

t('回归保护：这些检查不能退回到「只在最后补一条 if」', () => {
  assert.ok(startCall);
  // 失败提示也要认代次：旧拨号失败不该在新界面上闪一条
  assert.match(
    startCall,
    /catch \{[\s\S]{0,200}?if \(epoch === callEpoch\) flash\(/,
    '失败提示必须只在仍是当前拨号时出现',
  );
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
