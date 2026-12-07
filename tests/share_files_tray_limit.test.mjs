/* 分享进来的文件：收下几个就报几个（P1-10a）
 *
 * 壳一次最多接 10 个分享文件，而发送托盘的文件上限是 9（与宿主对齐）。空托盘直接
 * 分享 10 个时，第 10 个必定被截断，但接线层用的是「下载成功几个文件」——10 个都
 * 下载成功，于是提示「已加入 10 个分享文件」。用户以为都进去了，实际少一个。
 *
 * 托盘自己的截断提示走的是 appendSystem / flash，和这条成功提示是两条独立路径，
 * 一条说假话就足以让人判断错。修法是让 addFiles 返回真实接收数，接线层只认它。
 */

import assert from 'node:assert/strict';
import { createShellBridgeWiring } from '../web/shell-bridge-wiring.js';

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

const tick = () => new Promise((r) => setTimeout(r, 20));

/**
 * 造一份最小接线：只保留分享文件这条路径需要的依赖。
 * @param {{ accepted?: number, failedFetches?: number, total?: number }} plan
 */
function makeHarness({ accepted = 0, failedFetches = 0, total = 10 } = {}) {
  const flashes = [];
  const added = [];
  let shareFilesHandler = null;
  let fetchCount = 0;

  const wiring = createShellBridgeWiring({
    state: { session: null, sessions: [], wsReady: false, currentAgent: null },
    window: null,
    getElement: (id) => {
      if (id === 'view-chat') return { hidden: true };
      return null;
    },
    nativeBridge: {
      onTurnAnnounced: () => {},
      onShare: () => {},
      onOpenSession: () => {},
      onInsets: () => {},
      onShareFiles: (cb) => {
        shareFilesHandler = cb;
      },
    },
    notifications: {
      noteShellAnnounced: () => {},
      arm: async () => {},
    },
    diagnostics: { snapshot: () => ({ events: [], failures: [] }), clear: () => {} },
    composer: {
      setText: () => {},
      addFiles: async (files, trayName) => {
        added.push({ count: files.length, trayName });
        return { requested: files.length, accepted };
      },
    },
    show: () => {},
    openSession: () => {},
    getBootReady: () => null,
    getResumes: () => 0,
    flash: (msg, opts) => {
      flashes.push({ msg, level: opts?.level || 'info' });
    },
    fetchImpl: async () => {
      fetchCount += 1;
      if (fetchCount <= failedFetches) return { ok: false };
      return {
        ok: true,
        blob: async () => new Blob(['x'], { type: 'application/octet-stream' }),
      };
    },
  });

  wiring.mount();
  assert.ok(shareFilesHandler, 'mount() 应注册 onShareFiles');

  return {
    flashes,
    added,
    async share() {
      const files = Array.from({ length: total }, (_, i) => ({
        token: `tok-${i}`,
        name: `f${i}.txt`,
        mime: 'text/plain',
      }));
      shareFilesHandler({ files, text: '', title: '' });
      await tick();
    },
  };
}

await t('10 个分享、托盘只收 9 个：提示说 9 个，不假报 10 个', async () => {
  const h = makeHarness({ accepted: 9, total: 10 });
  await h.share();

  assert.equal(h.added.length, 1, 'addFiles 应被调用一次');
  assert.equal(h.added[0].count, 10, '下载成功的 10 个都应该交给托盘（截断由托盘自己做）');

  const last = h.flashes.at(-1);
  assert.ok(last, '应该给出提示');
  assert.match(last.msg, /已加入 9 个/, `提示应说 9 个，实际：${last.msg}`);
  assert.ok(!/已加入 10 个/.test(last.msg), '不能报「已加入 10 个」');
  assert.match(last.msg, /1 个超出上限或格式不支持/, '要说清少的那一个去哪了');
});

await t('全部收下时仍报全部', async () => {
  const h = makeHarness({ accepted: 10, total: 10 });
  await h.share();

  const last = h.flashes.at(-1);
  assert.match(last.msg, /已加入 10 个分享文件，确认后发送/);
});

await t('读取失败和被截断同时发生时，两个原因都报', async () => {
  const h = makeHarness({ accepted: 8, failedFetches: 1, total: 10 });
  await h.share();

  const last = h.flashes.at(-1);
  assert.match(last.msg, /已加入 8 个/);
  assert.match(last.msg, /1 个超出上限或格式不支持/);
  assert.match(last.msg, /1 个未能读取/);
});

await t('下载都成功但一个也没进托盘：报错而不是报成功', async () => {
  const h = makeHarness({ accepted: 0, total: 3 });
  await h.share();

  const last = h.flashes.at(-1);
  assert.equal(last.level, 'error');
  assert.match(last.msg, /都没能放进发送栏/);
});

await t('全部读取失败：提示重新分享', async () => {
  const h = makeHarness({ accepted: 0, failedFetches: 3, total: 3 });
  await h.share();

  const last = h.flashes.at(-1);
  assert.equal(last.level, 'error');
  assert.match(last.msg, /已过期或无法读取/);
});

await t('addFiles 不返回值时按原样回报（老装配路径不至于静默）', async () => {
  // 有些装配只传 composer 的旧接口；返回值缺失时退回到「下载成功几个」，
  // 这是修前的行为，明确保留成兜底而不是让它变成 NaN。
  const flashes = [];
  let handler = null;
  createShellBridgeWiring({
    state: { session: null, sessions: [] },
    window: null,
    getElement: (id) => (id === 'view-chat' ? { hidden: true } : null),
    nativeBridge: {
      onTurnAnnounced: () => {},
      onShare: () => {},
      onOpenSession: () => {},
      onInsets: () => {},
      onShareFiles: (cb) => {
        handler = cb;
      },
    },
    notifications: { noteShellAnnounced: () => {}, arm: async () => {} },
    diagnostics: { snapshot: () => ({ events: [], failures: [] }), clear: () => {} },
    composer: { setText: () => {}, addFiles: async () => undefined },
    show: () => {},
    openSession: () => {},
    getBootReady: () => null,
    getResumes: () => 0,
    flash: (msg, opts) => flashes.push({ msg, level: opts?.level }),
    fetchImpl: async () => ({ ok: true, blob: async () => new Blob(['x']) }),
  }).mount();

  handler({ files: [{ token: 'a', name: 'a.txt', mime: 'text/plain' }], text: '', title: '' });
  await tick();

  assert.match(flashes.at(-1).msg, /已加入 1 个分享文件/);
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
