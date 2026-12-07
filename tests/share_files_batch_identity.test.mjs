/* 分享进来的这一批到底收下几个：按本批身份数，不按托盘总数差（P1-10a 收口）
 *
 * 上一轮改的是接线层（用 accepted 而不是下载成功数），但 addFiles 自己仍然是
 * 「托盘前后总数差」。那是两个时刻的全局快照，两批并发或用户同时增删都能把它搅乱：
 *    · 别批加进来的会被算到这一批头上 → 报多；
 *    · 自己加进来又被用户拿掉的会被少算 → 报少。
 *
 * 现在两条子管线各自返回它真正收下的条目，addFiles 只做汇总。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';
import { MAX_FILES } from '../web/attach.js';

const h = createHarness();
h.installImagePipeline({ delayMs: 5 });   // 让图片处理真的跨 tick，制造并发交错

h.setFetch(async (url) => {
  const path = String(url).split('?')[0];
  if (path === '/api/web-auth/session') return h.jsonRes({ authenticated: true, principal: { id: 'user-1' } });
  if (path === '/api/mobile/bootstrap') {
    return h.jsonRes({
      agents: [{ id: 'agent-1', name: 'Hana', isPrimary: true }],
      userName: 'qa',
      homeFolder: 'C:/work/workspace',
    });
  }
  if (path === '/api/sessions/messages') return h.jsonRes({ messages: [], blocks: [], hasMore: false });
  if (path === '/api/sessions') return h.jsonRes([]);
  throw new Error('unexpected fetch: ' + url);
});

const hana = await h.loadApp();
const S = hana.S;
await h.waitFor(() => S.currentAgent, 'boot 完成');

const makeImages = (prefix, count) => Array.from({ length: count }, (_v, i) => (
  h.makeImageFile(`${prefix}${i}.png`, { b64: `QUJD${prefix}${i}` })
));

/** 非图片文件：走 addFileDocuments 那条同步管线。 */
const makeDocs = (prefix, count) => Array.from({ length: count }, (_v, i) => {
  const name = `${prefix}${i}.txt`;
  const file = new File([`hello ${prefix}${i}`], name, { type: 'text/plain' });
  return file;
});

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

await t('两批并发：各报各的数，不把别批的算到自己头上', async () => {
  S.attach = [];

  const first = hana.addFiles(makeImages('a', 3), 'chat');
  // 第二批在第一批还占着槽位时进来
  const second = hana.addFiles(makeImages('b', 2), 'chat');

  const [r1, r2] = await Promise.all([first, second]);

  assert.equal(r1.requested, 3);
  assert.equal(r1.accepted, 3, `第一批只应报自己那 3 个，实际 ${r1.accepted}（总数差会把第二批的也算进来）`);
  assert.equal(r2.requested, 2);
  assert.equal(r2.accepted, 2, `第二批应报 2 个，实际 ${r2.accepted}`);
});

await t('本批被截断时只报截断后的数（回归 A：10 个文件入托 9 个）', async () => {
  S.attach = [];
  const docs = makeDocs('d', 10);

  const r = await hana.addFiles(docs, 'chat');

  assert.equal(r.requested, 10);
  assert.equal(r.accepted, MAX_FILES, `托盘文件上限是 ${MAX_FILES}，实际报 ${r.accepted}`);
  assert.equal(S.attach.filter((a) => a && a.kind === 'file').length, MAX_FILES);
});

await t('并发的另一批被整批拒绝时，这一批照常报自己的数', async () => {
  S.attach = [];
  // 先把托盘占满，再让两批同时进来：两批都会被拒，但都不该报出别的批的数
  const filler = hana.addFiles(makeImages('f', 10), 'chat');
  await filler;

  const a = hana.addFiles(makeImages('x', 2), 'chat');
  const b = hana.addFiles(makeImages('y', 2), 'chat');
  const [ra, rb] = await Promise.all([a, b]);

  assert.equal(ra.accepted, 0, `托盘满了，这批一个也进不去，实际 ${ra.accepted}`);
  assert.equal(rb.accepted, 0, `同上，实际 ${rb.accepted}`);
});

await t('混合批次：文件与图片各按自己的结果计，合计就是 accepted', async () => {
  S.attach = [];
  // 6 个文件（上限 9，全收）+ 2 张图（上限 10，全收）
  const files = [...makeDocs('m', 6), ...makeImages('p', 2)];

  const r = await hana.addFiles(files, 'chat');

  assert.equal(r.requested, 8);
  assert.equal(r.accepted, 8, `6 文件 + 2 图都应收下，实际 ${r.accepted}`);
  assert.equal(r.items.length, 8, 'items 要能把这一批的身份交出去');
});

await t('一张也没收下时 accepted 是 0，不是 NaN 或负数', async () => {
  S.attach = [];
  const r = await hana.addFiles([], 'chat');
  assert.deepEqual(r, { requested: 0, accepted: 0, items: [] });

  // 有输入但全部不合格（mime 不认识）
  const badOnes = [new File(['x'], 'a.exe', { type: 'application/x-msdownload' })];
  const r2 = await hana.addFiles(badOnes, 'chat');
  assert.equal(r2.requested, 1);
  assert.equal(r2.accepted, 0, `不认识的类型不该计成收下，实际 ${r2.accepted}`);
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
