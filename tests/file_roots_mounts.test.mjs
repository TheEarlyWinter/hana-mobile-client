// 本机挂载清单 → /gw/file 可读根的最小验证。
// 只测「根集合算得对不对」：真网关与真实读取已由 session_file_read 覆盖。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cases = [];
function t(name, fn) {
  cases.push([name, fn]);
}

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hana-roots-'));
const home = path.join(tmp, 'home');
const mountA = path.join(tmp, 'workspace-a');
const mountB = path.join(tmp, 'workspace-b');
const mountOff = path.join(tmp, 'workspace-disabled');
const mountRemote = path.join(tmp, 'workspace-remote');
await fs.mkdir(home, { recursive: true });
for (const dir of [mountA, mountB, mountOff, mountRemote]) await fs.mkdir(dir, { recursive: true });

const mountFile = path.join(home, 'studio-mounts.json');
await fs.writeFile(mountFile, JSON.stringify({
  schemaVersion: 1,
  mounts: [
    { mountId: 'm1', provider: 'local_fs', status: 'active', rootLocator: { path: mountA } },
    { mountId: 'm2', provider: 'local_fs', status: 'active', rootLocator: { path: mountB } },
    { mountId: 'm3', provider: 'local_fs', status: 'disabled', rootLocator: { path: mountOff } },
    { mountId: 'm4', provider: 'remote_s3', status: 'active', rootLocator: { path: mountRemote } },
    { mountId: 'm5', provider: 'local_fs', status: 'active', rootLocator: { path: 'relative/path' } },
    { mountId: 'm6', provider: 'local_fs', status: 'active', rootLocator: { path: `${mountA}${path.sep}` } },
  ],
}), 'utf8');

/** 合法但只含 mountA 的清单（上面那份包含各种反例，不适合当「恢复合法」的样本）。 */
const VALID_JSON = JSON.stringify({
  schemaVersion: 1,
  mounts: [{ mountId: 'm1', provider: 'local_fs', status: 'active', rootLocator: { path: mountA } }],
});
/** 已撤销（disabled）那份写了一半的内容：也就是宿主正在重写时的典型中间态。 */
const REVOKED_HALF_JSON = '{"schemaVersion":1,"mounts":[{"mountId":"m1","provider":"local_fs","status":"disabled","rootLocator":{"path":';

/**
 * 写清单并把 mtime 显式拨到不同的秒：同一毫秒内改写会让 `stat.mtimeMs ===` 的
 * 短路命中，缓存不失效，就测不出「改动后立即生效」这件事。
 */
let stamp = 1_700_000_000;
async function writeMounts(content) {
  stamp += 10;
  await fs.writeFile(mountFile, content, 'utf8');
  fsSync.utimesSync(mountFile, stamp, stamp);
}

// config.mjs 在 import 时读 HANA_HOME，所以必须先设环境变量，再用查询串绕开模块缓存。
process.env.HANA_HOME = home;
const mod = await import(`../gateway/file-roots.mjs?home=${encodeURIComponent(home)}`);
const { fileRoots, HANA_HOME_ROOTS } = mod;

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

t('本机挂载：active 的 local_fs 根都在，且去重', async () => {
  const roots = await fileRoots('');
  assert.ok(roots.some((r) => samePath(r, mountA)), `缺 ${mountA}`);
  assert.ok(roots.some((r) => samePath(r, mountB)), `缺 ${mountB}`);
  assert.equal(roots.filter((r) => samePath(r, mountA)).length, 1, '同一个根（末尾带分隔符）应去重');
});

t('本机挂载：disabled 的不算可读根', async () => {
  const roots = await fileRoots('');
  assert.ok(!roots.some((r) => samePath(r, mountOff)), '禁用的挂载不能出现在可读根里');
});

t('本机挂载：非 local_fs 的挂载不算', async () => {
  const roots = await fileRoots('');
  assert.ok(!roots.some((r) => samePath(r, mountRemote)), '远端挂载不属于 /gw/file 的范围');
});

t('本机挂载：相对路径被丢弃', async () => {
  const roots = await fileRoots('');
  assert.ok(!roots.some((r) => r === path.resolve('relative/path')), '相对路径不能当根');
});

t('HANA_HOME 三个固定根始终在（挂载文件坏了也不影响）', async () => {
  const before = await fileRoots('');
  for (const root of HANA_HOME_ROOTS) {
    assert.ok(before.some((r) => samePath(r, root)), `缺固定根 ${root}`);
  }
  await fs.writeFile(mountFile, '{ this is not json', 'utf8');
  const after = await fileRoots('');
  for (const root of HANA_HOME_ROOTS) {
    assert.ok(after.some((r) => samePath(r, root)), '挂载文件写坏后固定根必须还在');
  }
});

t('挂载文件删掉：不抛、不崩，只剩固定根', async () => {
  await fs.rm(mountFile, { force: true });
  const roots = await fileRoots('');
  assert.equal(roots.length, HANA_HOME_ROOTS.length, `应只剩固定根，实际 ${roots.length}`);
});

// ---- 失败关闭：读不出可用内容时绝不放行上一次的缓存 ----

const hasRoot = (roots, target) => roots.some((r) => samePath(r, target));
t('挂载文件读到半截 JSON：本次为空（不返回旧缓存），写回合法内容后又能读到', async () => {
  await writeMounts(VALID_JSON);
  let roots = await fileRoots('');
  assert.ok(hasRoot(roots, mountA), '前置：合法内容应能读到 mountA');

  // 宿主落盘时的中间态：合法内容的前半截。
  await writeMounts(VALID_JSON.slice(0, 60));
  roots = await fileRoots('');
  assert.ok(!hasRoot(roots, mountA), '解析失败不能返回上一次的缓存根（mountA）');
  assert.equal(roots.length, HANA_HOME_ROOTS.length, `解析失败应只剩固定根，实际 ${roots.length}`);

  await writeMounts(VALID_JSON);
  roots = await fileRoots('');
  assert.ok(hasRoot(roots, mountA), '写回合法内容后应恢复');
});

t('撤销后即使 JSON 半截，也不能返回被撤销的目录', async () => {
  await writeMounts(VALID_JSON);
  assert.ok(hasRoot(await fileRoots(''), mountA), '前置：撤销前 mountA 可用');

  // 用户刚点了撤销，宿主正把 status=disabled 写下去，此刻只读到半截。
  await writeMounts(REVOKED_HALF_JSON);
  const roots = await fileRoots('');
  assert.ok(!hasRoot(roots, mountA), '撤销窗口内不能因为旧缓存继续放行 mountA');
  assert.equal(roots.length, HANA_HOME_ROOTS.length, `应只剩固定根，实际 ${roots.length}`);
});

t('形状不对（mounts 不是数组 / 顶层不是对象）：同样失败关闭', async () => {
  await writeMounts(VALID_JSON);
  assert.ok(hasRoot(await fileRoots(''), mountA), '前置：合法内容应能读到 mountA');

  await writeMounts('{"schemaVersion":1,"mounts":"oops"}');
  assert.equal((await fileRoots('')).length, HANA_HOME_ROOTS.length, 'mounts 不是数组时应只剩固定根');

  await writeMounts(VALID_JSON);
  assert.ok(hasRoot(await fileRoots(''), mountA), '前置：恢复合法');

  await writeMounts('null');
  assert.equal((await fileRoots('')).length, HANA_HOME_ROOTS.length, '顶层不是对象时应只剩固定根');

  await writeMounts(VALID_JSON);
  assert.ok(hasRoot(await fileRoots(''), mountA), '写回合法内容后应恢复');
});

t('挂载文件不存在：空数组、不抛', async () => {
  await writeMounts(VALID_JSON);
  assert.ok(hasRoot(await fileRoots(''), mountA), '前置：合法内容应能读到 mountA');
  await fs.rm(mountFile, { force: true });
  let roots = [];
  await assert.doesNotReject(async () => { roots = await fileRoots(''); }, '文件不存在不能抛');
  assert.equal(roots.length, HANA_HOME_ROOTS.length, `应只剩固定根，实际 ${roots.length}`);
  assert.equal((await fileRoots('')).length, HANA_HOME_ROOTS.length, '再读一次也应是固定根');
});

t('解析失败只 warn 一次（连续请求不刷屏），恢复后再坏才重新记', async () => {
  const lines = [];
  const realWarn = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  const mountWarns = () => lines.filter((l) => l.includes('studio-mounts.json'));
  try {
    await writeMounts(VALID_JSON);
    await fileRoots(''); // 先恢复一次，清掉「已告过警」的状态
    assert.equal(mountWarns().length, 0, '正常读取不该 warn');

    await writeMounts(REVOKED_HALF_JSON);
    await fileRoots('');
    await fileRoots('');
    await fileRoots('');
    assert.equal(mountWarns().length, 1, `同一次故障只应 warn 一次，实际 ${mountWarns().length}`);
    assert.ok(!mountWarns()[0].includes(mountA), 'warn 不该带文件内容/具体路径');

    await writeMounts(VALID_JSON);
    await fileRoots('');
    await writeMounts(REVOKED_HALF_JSON);
    await fileRoots('');
    assert.equal(mountWarns().length, 2, '恢复后再次变坏应再记一条（从可用变不可用的那一刻）');
  } finally {
    console.warn = realWarn;
    await writeMounts(VALID_JSON);
  }
});

let bad = 0;
for (const [name, fn] of cases) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err && err.message ? err.message : err}`);
  }
}
await fs.rm(tmp, { recursive: true, force: true });
console.log(bad ? `\n${bad} FAILED` : '\nALL PASS');
process.exit(bad ? 1 : 0);
