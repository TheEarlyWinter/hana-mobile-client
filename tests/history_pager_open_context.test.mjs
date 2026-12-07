/* 一次性放行标记的归属（P1-07①）
 *
 * open 可以并发：后台对账（probe / fresh）与用户切会话可能在同一段时间里各发一次。
 * 改造前 bypassBusy 与额外 query 存在模块级变量里，由「最后结算的那次 open」的
 * finally 统一清掉——如果 A 先结束、B 后开始，A 的 finally 就把 B 的标记清了：
 *
 *   - B 在退避重试时复核 allowsLoad('open') 突然不再放行，一次本该成功的整页拉取
 *     变成 busyStop；
 *   - 两次 open 的 _nc 互相覆盖，B 可能拿着 A 的 query 去请求。
 *
 * 修法是把这两样东西变成请求自带的上下文，谁发的谁持有，与结算顺序无关。
 */

import assert from 'node:assert/strict';
import { createHistoryPager } from '../web/history-pager.js';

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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function page(messages, { hasMore = false } = {}) {
  return { messages, blocks: [], hasMore };
}

t('先结束的 open 不会清掉后开始的 open 的放行标记', async () => {
  const calls = [];
  const pending = [];
  const canLoadCalls = [];
  // 用户一开始在生成态：普通 open 一律不放行，只有 bypassBusy 能过。
  let busy = true;

  const pager = createHistoryPager({
    api: (url) => {
      calls.push(String(url));
      const d = deferred();
      pending.push(d);
      return d.promise;
    },
    onState: () => {},
    onPage: () => {},
    canLoad: (kind) => {
      canLoadCalls.push(kind);
      return !busy || kind === 'older';
    },
  });

  const openA = pager.open({ sessionId: 's1' }, { bypassBusy: true });
  assert.equal(calls.length, 1, 'A 应该发出请求');

  // A 还没回来时再来一次 bypassBusy 的 open（后台对账就是这么来的）
  const openB = pager.open({ sessionId: 's1' }, { bypassBusy: true });
  assert.equal(calls.length, 2, 'B 应该也发出请求');

  // A 先结算：旧实现在这里把 forcedOpen 清成 false
  pending[0].resolve(page([{ id: 10, role: 'user', content: 'a' }]));
  await openA;

  // B 还在路上。它接下来要提交或重试，复核必须仍然放行。
  busy = true; // 用户还在生成
  pending[1].resolve(page([{ id: 20, role: 'user', content: 'b' }]));
  const okB = await openB;

  assert.equal(okB, true, 'B 的响应应当被接受（它自己带 bypassBusy，不受 A 结算影响）');
});

t('两次 open 的额外 query 不互相串', async () => {
  const urls = [];
  const pending = [];

  let round = 0;
  const pager = createHistoryPager({
    api: (url) => {
      urls.push(String(url));
      const d = deferred();
      pending.push(d);
      return d.promise;
    },
    onState: () => {},
    onPage: () => {},
    // 每次 open 给出不同的额外参数，模拟不同来源的脏标记
    extraQuery: () => {
      round += 1;
      return { probeSource: `caller-${round}` };
    },
  });

  const openA = pager.open({ sessionId: 's1' }, { bypassBusy: true, fresh: false });
  const openB = pager.open({ sessionId: 's1' }, { bypassBusy: true, fresh: false });

  assert.equal(urls.length, 2);
  const urlA = new URL(urls[0], 'http://x');
  const urlB = new URL(urls[1], 'http://x');
  assert.equal(urlA.searchParams.get('probeSource'), 'caller-1', 'A 用自己的参数');
  assert.equal(urlB.searchParams.get('probeSource'), 'caller-2', 'B 用自己的参数');
  assert.ok(urlA.searchParams.get('_nc'), 'A 应带防缓存参数');
  assert.ok(urlB.searchParams.get('_nc'), 'B 应带防缓存参数');

  pending[0].resolve(page([{ id: 1, role: 'user', content: 'a' }]));
  pending[1].resolve(page([{ id: 2, role: 'user', content: 'b' }]));
  await Promise.all([openA, openB]);
});

t('不带放行的 open 不借用别人的 bypassBusy', async () => {
  const urlCalls = [];
  const pending = [];
  let busy = true;

  const pager = createHistoryPager({
    api: (url) => {
      urlCalls.push(String(url));
      const d = deferred();
      pending.push(d);
      return d.promise;
    },
    onState: () => {},
    onPage: () => {},
    canLoad: (kind) => !busy || kind === 'older',
  });

  // A 带 bypassBusy；B 不带。B 应当被 busy 拦下，不该搭 A 的车。
  const openA = pager.open({ sessionId: 's1' }, { bypassBusy: true });
  const openB = pager.open({ sessionId: 's2' }, { bypassBusy: false });

  assert.equal(urlCalls.length, 1, '只有 A 发出请求，B 被 busy 拦下');
  assert.equal(await openB, false);

  pending[0].resolve(page([{ id: 1, role: 'user', content: 'a' }]));
  await openA;
});

t('loadOlder 永远不借用 open 的放行', async () => {
  const urls = [];
  const pending = [];
  let busy = false;

  const pager = createHistoryPager({
    api: (url) => {
      urls.push(String(url));
      const d = deferred();
      pending.push(d);
      return d.promise;
    },
    onState: () => {},
    onPage: () => {},
    canLoad: (kind) => {
      if (kind === 'older') return true;
      return !busy;
    },
  });

  const open = pager.open({ sessionId: 's1' }, { bypassBusy: true });
  pending[0].resolve(page([{ id: 30, role: 'user', content: 'x' }], { hasMore: true }));
  await open;

  // open 已经结束（旧实现会在这里清 forcedOpen），loadOlder 照旧只看 older 口径
  const older = pager.loadOlder();
  assert.ok(urls.length >= 2, 'loadOlder 应发出请求');
  const last = new URL(urls[urls.length - 1], 'http://x');
  assert.ok(last.searchParams.get('before'), 'loadOlder 应带 before');
  assert.equal(last.searchParams.get('_nc'), null, 'loadOlder 不该带 open 的防缓存参数');
  pending[1]?.resolve(page([{ id: 20, role: 'user', content: 'y' }], { hasMore: false }));
  await older;
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
