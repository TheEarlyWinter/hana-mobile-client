/* 版本三份文件与 APK/idsig 两步替换的写入顺序（P1-13②③）
 *
 * 两件事都只能在 PowerShell / Node 源码层面锁：
 *
 *   1. version.mjs 以前三份各自 writeFileSync，中途抛错就停在「package.json 新、
 *      manifest 旧」的半新半旧状态。现在是两阶段（.tmp 全写好再 rename）+ 回滚。
 *   2. android/build.ps1 以前先换 idsig 再换 APK：两步之间失败会留下「新 idsig +
 *      旧 APK」，adb --incremental / fastdeploy 拿新增量补丁去接旧包。
 *      现在是 APK 先落（提交点），idsig 跟着走，且这次没有新 idsig 时要删掉旧的。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (rel) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const versionSrc = read('../scripts/version.mjs');
const buildSrc = read('../android/build.ps1');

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

/** setVersion 的写入段（从「三份都备好了才写」那句注释到 return）。 */
function writeSection() {
  const at = versionSrc.indexOf('三份都备好了才写');
  assert.ok(at > 0, '没找到写入段');
  const end = versionSrc.indexOf('return { version: nextVersion', at);
  assert.ok(end > at, '没找到 return');
  return versionSrc.slice(at, end);
}

t('版本文件走两阶段：先全部写 .tmp，再逐个 rename', () => {
  const body = writeSection();
  assert.match(body, /\.version-tmp/, '需要临时文件');
  assert.match(body, /fs\.renameSync\(tmp, filePath\)/, '需要 rename 提交');
  const tmpAt = body.indexOf('.version-tmp');
  const renameAt = body.indexOf('fs.renameSync');
  assert.ok(tmpAt > 0 && renameAt > tmpAt, '先写临时文件，再 rename');
  // 不许再出现直接写正式文件（那是旧写法）
  assert.ok(
    !/fs\.writeFileSync\((packageJsonPath|manifestPath|lockPath), next/.test(body),
    '不能再直接覆盖正式文件：中途失败会留下半新半旧',
  );
});

t('rename 阶段失败要把已换掉的写回去', () => {
  const body = writeSection();
  const renameAt = body.indexOf('fs.renameSync');
  const after = body.slice(renameAt);
  assert.match(after, /catch/, 'rename 段要有 catch');
  assert.match(after, /回滚/, '注释要说明这是回滚');
  assert.match(after, /plan\.find/, '回滚要拿回原始内容');
  assert.match(after, /fs\.writeFileSync\(filePath, before/, '把原内容写回');
});

t('临时文件准备失败要清干净并说明「三份都没改」', () => {
  const body = writeSection();
  const stageEnd = body.indexOf('const changed');
  const stage = body.slice(0, stageEnd);
  assert.match(stage, /fs\.unlinkSync\(tmp\)/, '失败时清临时文件');
  assert.match(stage, /三份都没改/, '错误信息要说清楚没改任何文件');
});

/* --------------------------- build.ps1：idsig --------------------------- */

/** 从「提交点」注释附近切出替换段。 */
function commitSection() {
  const at = buildSrc.indexOf('提交点：先换 APK，再同步 idsig');
  assert.ok(at > 0, '没找到替换段');
  const end = buildSrc.indexOf('} catch {', at);
  assert.ok(end > at, '没找到 catch');
  return buildSrc.slice(at, end);
}

t('APK 是提交点：先换 APK，再换 idsig', () => {
  const body = commitSection();
  const apkAt = body.indexOf('Move-Replace -Source $partialApk -Destination $outApk');
  const sigAt = body.indexOf('Move-Replace -Source $partialSig -Destination $outSig');
  assert.ok(apkAt > 0, 'APK 的原子替换不能少');
  assert.ok(sigAt > apkAt, 'idsig 必须在 APK 之后：反过来的话会留下「新 idsig + 旧 APK」');
});

t('APK 换成功但这次没有 idsig：旧的必须删掉', () => {
  const body = commitSection();
  assert.match(body, /\$oldSigBackup/, '旧 idsig 要先挪到备份名');
  assert.match(body, /\$apkCommitted/, '要记着 APK 有没有真的换上');
  // 成功分支里清备份（等价于「旧的不能留」）
  const finallyPart = body.slice(body.indexOf('} finally {'));
  assert.match(finallyPart, /Remove-Item -LiteralPath \$oldSigBackup/, '成功之后旧备份要删掉');
});

t('APK 没换成：旧 idsig 还原', () => {
  const body = commitSection();
  const finallyPart = body.slice(body.indexOf('} finally {'));
  assert.match(finallyPart, /-not \$apkCommitted/, '失败分支要判 apkCommitted');
  assert.match(finallyPart, /Move-Item -LiteralPath \$oldSigBackup -Destination \$outSig/, '把旧的还回去');
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
