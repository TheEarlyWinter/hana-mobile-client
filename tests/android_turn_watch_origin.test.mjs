/* 回合盯梢的站点归属（P0-01）：真 JVM 单测 + 源码结构断言
 *
 * 背景：壳在后台每 5 秒问一次网关「这个会话还在跑吗」，为此在 arm 的那一刻把登录
 * Cookie 抓成字符串存下来。如果请求地址现算 `originOf(startUrl)`，而 Cookie 是 arm 时
 * 抓的，那么用户切站之后（startUrl 已经变成新站）下一拍就是**把旧站的令牌送进新站主机的
 * 请求头**。这条测试钉的就是「地址和凭据必须由同一个不可变任务派生」。
 *
 * 两层：
 *   1. 真 JVM：把 MainActivity 里的 isSafeHttpUrl / originOf 原文抽出来编译执行，
 *      验证 origin 的判定口径（scheme + host + 有效端口，默认端口归一，路径不参与）。
 *   2. 源码结构：切站入口是否先 disarm、arm 是否快照 origin、请求是否只读快照、
 *      轮询前是否复核、页面导航到别的站点是否兜底收尾。
 *
 * 结构断言不替代行为测试：它保证「那条路还在」，但「切站后真的不再发请求」需要真机网络
 * 抓包才能坐实，见 P0-01 的待验项。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const JAVA_SRC = fileURLToPath(new URL('../android/src/com/hanamobile/app/MainActivity.java', import.meta.url));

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

const java = fs.readFileSync(JAVA_SRC, 'utf8');

/** 从 `签名` 起按大括号配对切出整个方法体（这些方法的字符串字面量不含大括号）。 */
function extractMethod(source, signature) {
  const at = source.indexOf(signature);
  if (at < 0) return null;
  const braceAt = source.indexOf('{', at);
  if (braceAt < 0) return null;
  let depth = 0;
  for (let i = braceAt; i < source.length; i += 1) {
    const c = source[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(at, i + 1);
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 一、真 JVM：origin 判定口径                                          */
/* ------------------------------------------------------------------ */

const isSafeHttpUrl = extractMethod(java, 'static boolean isSafeHttpUrl(String raw)');
const originOf = extractMethod(java, 'static String originOf(String raw)');

if (!isSafeHttpUrl || !originOf) {
  console.log('FAIL  没在 MainActivity.java 里找到 isSafeHttpUrl / originOf 的纯 Java 实现');
  process.exitCode = 1;
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hana-origin-'));
  const srcFile = path.join(tmp, 'OriginProbe.java');
  const source = [
    'import java.net.URI;',
    'import java.util.Locale;',
    '',
    'public final class OriginProbe {',
    isSafeHttpUrl,
    '',
    originOf,
    '',
    '  public static void main(String[] args) {',
    '    print(args[0]);',
    '  }',
    '',
    '  private static void print(String raw) {',
    '    String value = originOf("__NIL__".equals(raw) ? null : raw);',
    '    System.out.println(value == null ? "<null>" : value);',
    '  }',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(srcFile, source, 'utf8');

  let compiled = true;
  try {
    execFileSync('javac', ['--release', '17', '-encoding', 'UTF-8', '-d', tmp, srcFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    });
  } catch (err) {
    compiled = false;
    const detail = String(err.stderr || err.stdout || err.message || err);
    console.log('FAIL  origin 判定代码编译不过（javac）');
    console.log(detail.split('\n').slice(0, 10).map((l) => '      ' + l).join('\n'));
  }

  if (compiled) {
    const run = (raw) =>
      execFileSync('java', ['-cp', tmp, 'OriginProbe', raw], {
        encoding: 'utf8',
        timeout: 60000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();

    t('同一 host 不同端口是两个 origin（换端口等于换站点）', () => {
      assert.notEqual(run('http://192.168.1.100:24000/'), run('http://192.168.1.100:24001/'));
      assert.equal(run('http://192.168.1.100:24000/chat'), 'http://192.168.1.100:24000');
    });
    t('同一 host 不同 scheme 是两个 origin', () => {
      assert.notEqual(run('http://hana.example.com/'), run('https://hana.example.com/'));
    });
    t('默认端口归一：http:80 与 https:443 不进 origin', () => {
      assert.equal(run('http://hana.example.com:80/x'), 'http://hana.example.com');
      assert.equal(run('https://hana.example.com:443/x'), 'https://hana.example.com');
      assert.notEqual(run('https://hana.example.com:8443/'), 'https://hana.example.com');
    });
    t('路径、查询串、片段都不参与 origin（同一站点的不同页面仍是同一站点）', () => {
      assert.equal(run('http://hana.example.com:24000/a/b?c=1#d'), run('http://hana.example.com:24000/other'));
    });
    t('非 http(s)、带 userinfo、空值一律给 null（不猜 origin）', () => {
      assert.equal(run('javascript:alert(1)'), '<null>');
      assert.equal(run('file:///sdcard/x'), '<null>');
      assert.equal(run('http://user@hana.example.com/'), '<null>');
      assert.equal(run('__NIL__'), '<null>');
      assert.equal(run('http:///nohost'), '<null>');
    });
  }

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
}

/* ------------------------------------------------------------------ */
/* 二、源码结构：地址与凭据由同一个不可变任务派生                        */
/* ------------------------------------------------------------------ */

/** 取一个方法的原文，找不到就返回空串（让断言给出可读的失败）。 */
function methodOrEmpty(signature) {
  return extractMethod(java, signature) || '';
}

t('字段：这一轮盯梢持有自己的 origin 快照', () => {
  assert.match(
    java,
    /private String turnWatchOrigin = "";/,
    '缺少 turnWatchOrigin 字段：没有它就只能现算 originOf(startUrl)，切站后地址与凭据会分家',
  );
});

t('arm：origin 与 cookie 在同一处快照，且地址非法时直接不 arm', () => {
  const arm = methodOrEmpty('private void armTurnWatch(JSONObject msg)');
  assert.ok(arm, '没找到 armTurnWatch');
  assert.match(arm, /String origin = originOf\(startUrl\);/, 'arm 应在入口派生一次 origin');
  assert.match(arm, /if \(origin == null\)[\s\S]{0,200}?return;/, 'origin 为 null 时必须拒绝 arm，不能猜一个 base 发请求');
  assert.match(arm, /turnWatchOrigin = origin;/, 'arm 必须把 origin 锁进这一轮');
  const deriveAt = arm.indexOf('String origin = originOf(startUrl);');
  const nullGuardAt = arm.indexOf('if (origin == null)');
  const roundAt = arm.indexOf('turnWatchRound += 1;');
  const assignAt = arm.indexOf('turnWatchOrigin = origin;');
  assert.ok(roundAt >= 0, 'arm 结构不完整');
  assert.ok(deriveAt >= 0 && deriveAt < roundAt, 'origin 必须在代次推进前派生（否则提交了一个不知道站点的回合）');
  assert.ok(nullGuardAt >= 0 && nullGuardAt < roundAt, '地址非法时必须在本回合提交前返回，不能先推进代次再失败');
  assert.ok(assignAt > roundAt, 'origin 应与 session/path 等字段在同一批提交里落进这一轮');
});

t('disarm：origin 随这一轮一起清掉，不留到下一位', () => {
  const disarm = methodOrEmpty('private void disarmTurnWatch(String reason)');
  assert.ok(disarm, '没找到 disarmTurnWatch');
  assert.match(disarm, /turnWatchOrigin = "";/, 'disarm 必须清空 turnWatchOrigin');
});

t('请求地址只由快照派生：turnStateUrl 不再把 startUrl 当唯一来源', () => {
  const fn = methodOrEmpty('private String turnStateUrl(String session, String path)');
  assert.ok(fn, '没找到 turnStateUrl');
  assert.match(fn, /String origin = turnWatchOrigin;/, 'turnStateUrl 必须先读快照');
  const snapshotAt = fn.indexOf('turnWatchOrigin');
  const liveAt = fn.indexOf('originOf(startUrl)');
  assert.ok(snapshotAt >= 0, 'turnStateUrl 完全没有用快照');
  if (liveAt >= 0) {
    assert.ok(snapshotAt < liveAt, '快照必须优先于实时 startUrl');
    assert.match(
      fn.slice(liveAt - 80, liveAt + 60),
      /isEmpty\(\)/,
      '只有在快照为空时才允许回退到 startUrl（否则等于没改）',
    );
  }
});

t('轮询前复核：实时站点与快照不一致就先收尾，不发请求', () => {
  const poll = methodOrEmpty('private void pollTurnState(int round, String session, String path, String title)');
  assert.ok(poll, '没找到 pollTurnState');
  const guardAt = poll.indexOf('liveOrigin');
  const requestAt = poll.indexOf('turnWatchExecutor.execute');
  assert.ok(guardAt >= 0, 'pollTurnState 缺少 origin 一致性复核');
  assert.ok(requestAt >= 0, 'pollTurnState 结构变了，找不到发请求的位置');
  assert.ok(guardAt < requestAt, '复核必须发生在请求发出之前');
  assert.match(
    poll.slice(guardAt - 120, guardAt + 260),
    /disarmTurnWatch\("origin changed"\)/,
    '不一致时必须 disarm，而不是照样发出去',
  );
});

t('切站入口：改 startUrl 之前先收掉上一站的盯梢', () => {
  const fn = methodOrEmpty('private void startWithUrl(String normalized)');
  assert.ok(fn, '没找到 startWithUrl');
  const disarmAt = fn.indexOf('disarmTurnWatch("start url changed")');
  const assignAt = fn.indexOf('startUrl = normalized;');
  assert.ok(disarmAt >= 0, 'startWithUrl 必须在改地址前 disarm');
  assert.ok(assignAt >= 0, 'startWithUrl 结构变了');
  assert.ok(disarmAt < assignAt, 'disarm 必须在 startUrl 被改写之前，否则已经带着新 origin 跑过一拍');
});

t('兜底：页面导航到别的站点时也收掉这一轮', () => {
  const idx = java.indexOf('public void onPageStarted(WebView view, String url, Bitmap favicon)');
  assert.ok(idx >= 0, '找不到 onPageStarted');
  const body = extractMethod(java, 'public void onPageStarted(WebView view, String url, Bitmap favicon)') || '';
  assert.match(body, /disarmTurnWatch\("page origin changed"\)/, 'onPageStarted 缺少站点变更兜底');
  assert.match(body, /originOf\(url\)/, '兜底要用当前导航的 url 判定站点，而不是 startUrl');
});

t('页面主动 arm/disarm 的桥接仍然存在（没有被上面的改动挤掉）', () => {
  assert.match(java, /armTurnWatch\(msg\);/, 'turnWatch 的 arm 入口不见了');
  assert.match(java, /disarmTurnWatch\("page asked"\);/, '页面主动 disarm 的入口不见了');
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
