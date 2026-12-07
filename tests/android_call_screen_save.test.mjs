/* Android 壳：通话生命周期收口、常亮互斥、焦点回调强引用、保存要确认已发布（P1-09/P1-10）
 *
 * 四条都是在 Java 侧，只能锁源码结构 + 关键顺序。每条都写明「不修会怎样」，
 * 免得以后有人看到 grep 断言就顺手删掉。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(
  fileURLToPath(new URL('../android/src/com/hanamobile/app/MainActivity.java', import.meta.url)),
  'utf8',
);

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

/** 取一段方法体：从签名到下一个同缩进的收尾大括号（源码里都是 4 空格缩进的方法）。 */
function bodyOf(signature) {
  const at = src.indexOf(signature);
  assert.ok(at >= 0, `没找到 ${signature}`);
  const rest = src.slice(at + signature.length);
  const end = rest.search(/\n {4}\}\n/);
  assert.ok(end > 0, `${signature} 的方法体结尾没找到`);
  return rest.slice(0, end);
}

/* ----------------------- P1-09① 重载要收通话服务 ----------------------- */

t('主帧导航开始时收掉通话服务与常亮', () => {
  const body = bodyOf('public void onPageStarted(WebView view, String url, Bitmap favicon)');
  assert.match(
    body,
    /if \(voiceCallActive \|\| voiceCallKeptScreenOn\)/,
    'onPageStarted 里要先看有没有通话在跑',
  );
  assert.match(body, /handleVoiceCallStop\(\)/, '页面换了就得把前台服务与常亮一起收掉');
  // 顺序：先在旧文档的环境里收通话，再作废原生桥。
  assert.ok(
    body.indexOf('handleVoiceCallStop') < body.indexOf('resetNativeBridge'),
    '应该先收通话再 resetNativeBridge（reset 之后桥已经断了，收尾发不出去）',
  );
});

/* ------------------------- P1-09② 常亮互斥 ------------------------- */

t('常亮按「还有谁要」重算，不是各自 add/clear', () => {
  assert.match(src, /private void syncKeepScreenOn\(\)/, '应有统一的重算入口');
  const sync = bodyOf('private void syncKeepScreenOn()');
  assert.match(sync, /screenKeptOnByPage/, '页面那一路要计入');
  assert.match(sync, /voiceCallKeptScreenOn/, '通话那一路要计入');
  assert.match(sync, /\|\|/, '两个来源应该是「有一个要就亮」');
});

t('页面与通话都不再直接调 applyKeepScreenOn', () => {
  // 只有 syncKeepScreenOn 与 onPause 的「无条件清」可以直调。
  const calls = [...src.matchAll(/applyKeepScreenOn\((true|false|on|want)\)/g)].map((m) => m.index);
  assert.equal(calls.length, 1, `直调只应剩 syncKeepScreenOn 里一处，实际 ${calls.length} 处`);
  assert.match(src, /applyKeepScreenOn\(screenKeptOnByPage \|\| voiceCallKeptScreenOn\)/);
  // onPause 的无条件清是设计的一部分：页面看不见时不该占着屏幕
  assert.match(src, /applyKeepScreenOn\(false\);/);
});

t('onPause 清常亮时把通话标记也清掉', () => {
  const body = bodyOf('protected void onPause()');
  assert.match(body, /applyKeepScreenOn\(false\)/);
  assert.match(body, /voiceCallKeptScreenOn = false/, '标志不复位的话，onResume 前的 sync 会以为还亮着');
});

/* ---------------------- P1-09③ 焦点回调要强引用 ---------------------- */

t('音频焦点回调由字段持有强引用', () => {
  assert.match(
    src,
    /private final VoiceCallService\.AudioFocusListener voiceCallFocusListener/,
    '必须有字段持有：VoiceCallService 只拿 WeakReference',
  );
  assert.match(
    src,
    /VoiceCallService\.setAudioFocusListener\(voiceCallFocusListener\)/,
    '注册时传字段，不要现场 new lambda',
  );
  assert.ok(
    !/setAudioFocusListener\(\s*\n?\s*permanent ->/.test(src),
    '不能注册完就没人引用的临时 lambda',
  );
});

/* --------------------- P1-10 保存要确认系统已发布 --------------------- */

t('图片保存：IS_PENDING 没清掉就报失败，不回成功', () => {
  const body = bodyOf('private String writeImageToMediaStore(String dataUrl, String filename)');
  assert.match(body, /int published/, '要接 update 的返回值');
  assert.match(body, /if \(published <= 0\)/, 'update 返回 0 说明没更新到行，等于没发布');
  assert.match(body, /throw new SaveImageException\("publish"\)/, '应报 publish 失败');
  const publishAt = body.indexOf('if (published <= 0)');
  const returnAt = body.lastIndexOf('return target.toString()');
  assert.ok(publishAt > 0 && returnAt > publishAt, '发布确认必须在 return 成功之前');
});

t('文本保存：同样确认发布', () => {
  const body = bodyOf('private String writeTextToDownloads(String content, String filename)');
  assert.match(body, /int published/);
  assert.match(body, /if \(published <= 0\)/);
  assert.match(body, /throw new SaveImageException\("publish"\)/);
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
