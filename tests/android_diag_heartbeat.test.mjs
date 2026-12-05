/* 诊断心跳（仅 debuggable 包）的源代码契约。
 *
 * 为什么要有这条测试：真机上「回复完成」通知缺失时，logcat 里只有「tick 日志停住」这一条线索，
 * 分不清「tick 没被调度」「主线程卡住」还是「整个进程被冻结」。诊断心跳线程就是用来分开这三者的：
 * 心跳继续、主线程不动 → 主线程停顿；心跳也停 → 进程/系统层面被冻。
 *
 * 这条测试只证明接线与单次采样的行为：
 *   - release 包（FLAG_DEBUGGABLE=0）不起线程、不写日志；
 *   - 重复 arm 不叠加线程；
 *   - 采样日志带 t/e/round/gap；
 *   - 未到 15 秒不抓栈，超过则抓主 Looper 线程的状态与栈，每轮最多 3 次，之后只留心跳；
 *   - disarm / 销毁停线程，停完旧代次不再写日志；
 *   - 采样路径不碰 WebView、Cookie、会话坐标，也不改业务状态。
 *
 * 它**不能**证明真实调度：真线程是否真的每 10 秒被跑到、主 Looper 线程的栈在 ART 上抓到什么，
 * 只有真机 logcat 能回答（见 docs/superpowers/plans/2026-11-13-notification-diagnosis.md）。
 * 这里用 javac/java 跑 MainActivity.java 的原方法原文，Android 边界（SystemClock/Looper/Log/
 * Activity）用可观察的替身顶上，所以断言的是实现本身，不是重写一遍的影子逻辑。
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const JAVA_SRC = fileURLToPath(new URL('../android/src/com/hanamobile/app/MainActivity.java', import.meta.url));
const ARTIFACTS = fileURLToPath(new URL('./artifacts/', import.meta.url));

function stripComments(code) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < code.length) {
    const c = code[i];
    const n = code[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') {
        out += n ?? '';
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && n === '/') {
      while (i < code.length && code[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

function extractMethod(java, signature) {
  const at = java.indexOf(signature);
  if (at < 0) return null;
  const braceAt = java.indexOf('{', at);
  if (braceAt < 0) return null;
  let depth = 0;
  for (let i = braceAt; i < java.length; i += 1) {
    if (java[i] === '{') depth += 1;
    else if (java[i] === '}') {
      depth -= 1;
      if (depth === 0) return java.slice(at, i + 1);
    }
  }
  return null;
}

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures += 1;
    const detail = String(err.message || err).split('\n').slice(0, 3).join(' ').slice(0, 500);
    console.log(`FAIL  ${name}\n      ${detail}`);
  }
}

const java = stripComments(fs.readFileSync(JAVA_SRC, 'utf8'));

const signatures = [
  ['startDiagHeartbeat', 'private void startDiagHeartbeat()'],
  ['stopDiagHeartbeat', 'private void stopDiagHeartbeat()'],
  ['runDiagLoop', 'private void runDiagLoop(int round)'],
  ['diagSampleOnce', 'private int diagSampleOnce(int round, int dumps)'],
  ['mainLooperThread', 'private static Thread mainLooperThread()'],
  ['isDebuggableBuild', 'private boolean isDebuggableBuild()'],
  ['armTurnWatch', 'private void armTurnWatch(JSONObject msg)'],
  ['disarmTurnWatch', 'private void disarmTurnWatch(String reason)'],
  ['scheduleTurnWatchTick', 'private void scheduleTurnWatchTick(int round, long delayMs)'],
  ['onDestroy', 'protected void onDestroy()'],
];
const methods = Object.fromEntries(signatures.map(([name, signature]) => [name, extractMethod(java, signature)]));
const missing = signatures.filter(([name]) => !methods[name]).map(([name]) => name);
if (missing.length > 0) {
  console.log(`FAIL  缺少可抽取的方法：${missing.join(', ')}`);
  process.exit(1);
}

const constants = java.match(/private static final (?:long|int) DIAG_[A-Z0-9_]+ = [^;]+;/g) || [];
const declaredFields = [
  'private volatile long diagLastMainProgressAt;',
  'private volatile int diagRound;',
  'private volatile Thread diagThread;',
];
const missingFields = declaredFields.filter((line) => !java.includes(line));
const fields = declaredFields.filter((line) => java.includes(line));

/* ------------------------------------------------------------------ */
/* 1. 常量：节拍、判停阈值、抓栈上限                                     */
/* ------------------------------------------------------------------ */

test('H1 心跳 10 秒一拍、15 秒判停、每轮最多抓 3 次栈', () => {
  const interval = constants.find((line) => line.includes('DIAG_HEARTBEAT_INTERVAL_MS'));
  const stall = constants.find((line) => line.includes('DIAG_STALL_MS'));
  const dumps = constants.find((line) => line.includes('DIAG_MAX_STACK_DUMPS'));
  const frames = constants.find((line) => line.includes('DIAG_MAX_FRAMES'));
  assert.ok(interval, '缺少 DIAG_HEARTBEAT_INTERVAL_MS');
  assert.ok(stall, '缺少 DIAG_STALL_MS');
  assert.ok(dumps, '缺少 DIAG_MAX_STACK_DUMPS');
  assert.ok(frames, '缺少 DIAG_MAX_FRAMES');
  assert.match(interval, /=\s*10\s*\*\s*1000L/, '心跳间隔必须是 10 秒');
  assert.match(stall, /=\s*15\s*\*?\s*1000L/, '判停阈值必须是 15 秒');
  assert.match(dumps, /=\s*3\s*;/, '每轮抓栈上限必须是 3 次');
});

/* ------------------------------------------------------------------ */
/* 2. 跨线程状态：volatile                                          */
/* ------------------------------------------------------------------ */

test('H2 跨线程字段是 volatile（主线程写、心跳线程读）', () => {
  assert.deepEqual(missingFields, [], `缺少 volatile 声明：${missingFields.join(' / ')}`);
  assert.equal(fields.length, 3);
});

/* ------------------------------------------------------------------ */
/* 3. 生命周期接线                                                     */
/* ------------------------------------------------------------------ */

test('H3 arm 起心跳、disarm 与 onDestroy 都停心跳', () => {
  assert.match(methods.armTurnWatch, /startDiagHeartbeat\s*\(\s*\)/, 'arm 必须调 startDiagHeartbeat()');
  assert.match(methods.disarmTurnWatch, /stopDiagHeartbeat\s*\(\s*\)/, 'disarm 必须调 stopDiagHeartbeat()');
  assert.match(methods.onDestroy, /stopDiagHeartbeat\s*\(\s*\)/, 'onDestroy 必须调 stopDiagHeartbeat()');
});

test('H4 主线程每拍更新进展，且在排下一拍与发请求之前', () => {
  const tick = methods.scheduleTurnWatchTick;
  const stampAt = tick.indexOf('diagLastMainProgressAt = SystemClock.elapsedRealtime()');
  const scheduleAt = tick.indexOf('scheduleTurnWatchTick(round, TURN_WATCH_INTERVAL_MS)');
  const pollAt = tick.indexOf('pollTurnState(');
  const saturatedAt = tick.indexOf('if (inflight >= TURN_WATCH_MAX_INFLIGHT)');
  assert.ok(stampAt >= 0, '每拍都要更新 diagLastMainProgressAt');
  assert.ok(scheduleAt >= 0, '下一拍必须在这一拍里排上（poll 一卡，tick 链就断）');
  assert.ok(pollAt >= 0, '这一拍要真的去问网关');
  assert.ok(saturatedAt >= 0, '满负载的提前返回分支不能丢（否则会无限堆线程）');
  assert.ok(stampAt < scheduleAt, '进展时间要在排下一拍之前更新');
  assert.ok(stampAt < pollAt, '进展时间要在发请求之前更新');
  assert.ok(stampAt < saturatedAt, '进展时间不能落在提前返回之后，否则满负载那几拍不会被当成进展');
});

test('H5 采样路径不碰 WebView、Cookie、会话坐标，也不改业务状态', () => {
  const body = `${methods.diagSampleOnce}\n${methods.runDiagLoop}`;
  for (const forbidden of ['web', 'Cookie', 'turnWatch', 'runOnUiThread', 'notify', 'startService', 'inFlight']) {
    assert.ok(!body.includes(forbidden), `诊断线程不得触碰 ${forbidden}`);
  }
  assert.match(methods.isDebuggableBuild, /ApplicationInfo\.FLAG_DEBUGGABLE/, '调试判据必须是 FLAG_DEBUGGABLE');
});

test('H13 正式包不再保留 tick 级临时日志', () => {
  // 这四条是追通知缺失时临时加的：每个 tick 都写一行，正式包里只会把 logcat 淹掉。
  // 结论已经落到独立心跳上（见 H6-H12），所以按「不为了测试保留冗余日志」钢掉；
  // 接线（每拍更新进展、满负载提前返回）由 H4 的位置断言守着。
  for (const needle of ['"tick fire', '"tick skipped', '"poll begin', '"poll end']) {
    assert.equal(
      java.indexOf(needle),
      -1,
      `${needle} 必须撤掉：正式包不该为诊断付永久的日志成本`,
    );
  }
});

/* ------------------------------------------------------------------ */
/* 4. 行为：用真实方法原文在 JVM 上跑                                   */
/* ------------------------------------------------------------------ */

const outDir = path.join(ARTIFACTS, `diag-heartbeat-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
fs.mkdirSync(outDir, { recursive: true });

const stubs = {
  'android/content/pm/ApplicationInfo.java': `package android.content.pm;
public class ApplicationInfo {
    public static final int FLAG_DEBUGGABLE = 2;
    public int flags;
}
`,
  'android/app/Activity.java': `package android.app;
public class Activity {
    public android.content.pm.ApplicationInfo appInfo = new android.content.pm.ApplicationInfo();
    public android.content.pm.ApplicationInfo getApplicationInfo() { return appInfo; }
}
`,
  'android/os/SystemClock.java': `package android.os;
public final class SystemClock {
    public static volatile long uptime;
    public static volatile long elapsed;
    public static long uptimeMillis() { return uptime; }
    public static long elapsedRealtime() { return elapsed; }
}
`,
  'android/os/Looper.java': `package android.os;
public final class Looper {
    private static final Thread MAIN_THREAD = Thread.currentThread();
    private static final Looper MAIN = new Looper();
    public static Looper getMainLooper() { return MAIN; }
    public Thread getThread() { return MAIN_THREAD; }
}
`,
  'android/util/Log.java': `package android.util;
public final class Log {
    public static final java.util.List<String> LINES = new java.util.ArrayList<>();
    public static int i(String tag, String msg) {
        synchronized (LINES) { LINES.add(tag + "|" + msg); }
        return 0;
    }
    public static int w(String tag, String msg) {
        synchronized (LINES) { LINES.add(tag + "|" + msg); }
        return 0;
    }
}
`,
};
const stubFiles = [];
for (const [rel, source] of Object.entries(stubs)) {
  const file = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source, 'utf8');
  stubFiles.push(file);
}

const probe = [
  'import android.app.Activity;',
  'import android.content.pm.ApplicationInfo;',
  'import android.os.Looper;',
  'import android.os.SystemClock;',
  'import android.util.Log;',
  '',
  'public final class DiagHeartbeatProbe extends Activity {',
  '    private static final String TAG = "HanaMobile";',
  ...constants.map((line) => `    ${line}`),
  ...fields.map((line) => `    ${line}`),
  '',
  ...signatures.slice(0, 6).map(([name]) => methods[name]),
  '',
  '    /* ---------------- 探针辅助（不属于 MainActivity） ---------------- */',
  '',
  '    private static String kv(Object... pairs) {',
  '        StringBuilder out = new StringBuilder();',
  '        for (int i = 0; i + 1 < pairs.length; i += 2) {',
  '            if (out.length() > 0) out.append(";");',
  '            out.append(pairs[i]).append("=").append(pairs[i + 1]);',
  '        }',
  '        return out.toString();',
  '    }',
  '',
  '    private static void clearLogs() {',
  '        synchronized (Log.LINES) { Log.LINES.clear(); }',
  '    }',
  '',
  '    private static int logCount(String needle) {',
  '        int n = 0;',
  '        synchronized (Log.LINES) {',
  '            for (String line : Log.LINES) if (line.contains(needle)) n += 1;',
  '        }',
  '        return n;',
  '    }',
  '',
  '    private static String firstLog(String needle) {',
  '        synchronized (Log.LINES) {',
  '            for (String line : Log.LINES) if (line.contains(needle)) return line;',
  '        }',
  '        return "";',
  '    }',
  '',
  '    private static String joinedLogs() {',
  '        StringBuilder out = new StringBuilder();',
  '        synchronized (Log.LINES) {',
  '            for (String line : Log.LINES) out.append(line).append("\\n");',
  '        }',
  '        return out.toString();',
  '    }',
  '',
  '    private static int heartbeatThreads() {',
  '        int n = 0;',
  '        for (Thread thread : Thread.getAllStackTraces().keySet()) {',
  '            if ("hana-diag-heartbeat".equals(thread.getName())) n += 1;',
  '        }',
  '        return n;',
  '    }',
  '',
  '    private static boolean waitDead(Thread thread, long maxMs) {',
  '        long deadline = System.currentTimeMillis() + maxMs;',
  '        while (System.currentTimeMillis() < deadline) {',
  '            if (!thread.isAlive()) return true;',
  '            try { Thread.sleep(10); } catch (InterruptedException stop) { return !thread.isAlive(); }',
  '        }',
  '        return !thread.isAlive();',
  '    }',
  '',
  '    private static DiagHeartbeatProbe armed(long now) {',
  '        DiagHeartbeatProbe probe = new DiagHeartbeatProbe();',
  '        probe.appInfo.flags = ApplicationInfo.FLAG_DEBUGGABLE;',
  '        SystemClock.elapsed = now;',
  '        SystemClock.uptime = now;',
  '        probe.diagRound = 5;',
  '        probe.diagLastMainProgressAt = now;',
  '        return probe;',
  '    }',
  '',
  '    private static String gate() {',
  '        clearLogs();',
  '        DiagHeartbeatProbe probe = new DiagHeartbeatProbe();',
  '        probe.appInfo.flags = 0;',
  '        SystemClock.elapsed = 4000;',
  '        probe.startDiagHeartbeat();',
  '        return kv("threadNull", probe.diagThread == null,',
  '                "threads", heartbeatThreads(),',
  '                "startLogs", logCount("diag heartbeat start"),',
  '                "round", probe.diagRound,',
  '                "progress", probe.diagLastMainProgressAt);',
  '    }',
  '',
  '    private static String start() {',
  '        clearLogs();',
  '        DiagHeartbeatProbe probe = new DiagHeartbeatProbe();',
  '        probe.appInfo.flags = ApplicationInfo.FLAG_DEBUGGABLE;',
  '        SystemClock.elapsed = 9000;',
  '        probe.startDiagHeartbeat();',
  '        Thread first = probe.diagThread;',
  '        probe.startDiagHeartbeat();',
  '        String result = kv("name", first == null ? "null" : first.getName(),',
  '                "daemon", first != null && first.isDaemon(),',
  '                "sameThread", first == probe.diagThread,',
  '                "threads", heartbeatThreads(),',
  '                "startLogs", logCount("diag heartbeat start"),',
  '                "round", probe.diagRound,',
  '                "progress", probe.diagLastMainProgressAt,',
  '                "startLine", firstLog("diag heartbeat start"));',
  '        probe.stopDiagHeartbeat();',
  '        return result;',
  '    }',
  '',
  '    private static String sample() {',
  '        clearLogs();',
  '        DiagHeartbeatProbe probe = armed(1000);',
  '        SystemClock.elapsed = 11000;',
  '        SystemClock.uptime = 12000;',
  '        int dumps = probe.diagSampleOnce(5, 0);',
  '        return kv("dumps", dumps,',
  '                "hbLogs", logCount("diag hb "),',
  '                "stallLogs", logCount("diag stall"),',
  '                "frameLogs", logCount("diag frame"),',
  '                "hbLine", firstLog("diag hb "));',
  '    }',
  '',
  '    private static String stall() {',
  '        clearLogs();',
  '        DiagHeartbeatProbe probe = armed(1000);',
  '        SystemClock.elapsed = 17000;',
  '        int dumps = probe.diagSampleOnce(5, 0);',
  '        return kv("dumps", dumps,',
  '                "frameLogs", logCount("diag frame "),',
  '                "stackLogged", joinedLogs().contains("diagSampleOnce"),',
  '                "stallLine", firstLog("diag stall"));',
  '    }',
  '',
  '    private static String limit() {',
  '        clearLogs();',
  '        DiagHeartbeatProbe probe = armed(1000);',
  '        SystemClock.elapsed = 20000;',
  '        int dumps = 0;',
  '        for (int i = 0; i < 5; i += 1) {',
  '            SystemClock.elapsed += 1000;',
  '            dumps = probe.diagSampleOnce(5, dumps);',
  '        }',
  '        return kv("dumps", dumps,',
  '                "stallLogs", logCount("diag stall"),',
  '                "hbLogs", logCount("diag hb "));',
  '    }',
  '',
  '    private static String stop() {',
  '        clearLogs();',
  '        DiagHeartbeatProbe probe = new DiagHeartbeatProbe();',
  '        probe.appInfo.flags = ApplicationInfo.FLAG_DEBUGGABLE;',
  '        SystemClock.elapsed = 1000;',
  '        probe.startDiagHeartbeat();',
  '        Thread thread = probe.diagThread;',
  '        int roundBefore = probe.diagRound;',
  '        probe.stopDiagHeartbeat();',
  '        boolean dead = waitDead(thread, 2000);',
  '        int dumpsAfter = probe.diagSampleOnce(roundBefore, 0);',
  '        probe.stopDiagHeartbeat();',
  '        return kv("dead", dead,',
  '                "threadNull", probe.diagThread == null,',
  '                "roundBefore", roundBefore,',
  '                "roundAfter", probe.diagRound,',
  '                "hbLogsAfterStop", logCount("diag hb "),',
  '                "stallLogsAfterStop", logCount("diag stall"),',
  '                "dumpsAfterStaleSample", dumpsAfter,',
  '                "stopLogs", logCount("diag heartbeat stopped"));',
  '    }',
  '',
  '    private static String hygiene() {',
  '        clearLogs();',
  '        DiagHeartbeatProbe probe = armed(1000);',
  '        SystemClock.elapsed = 60000;',
  '        probe.diagSampleOnce(5, 0);',
  '        String text = joinedLogs();',
  '        return kv("lines", logCount(""),',
  '                "url", text.contains("http"),',
  '                "cookie", text.toLowerCase().contains("cookie"),',
  '                "session", text.toLowerCase().contains("session"),',
  '                "path", text.toLowerCase().contains("path"));',
  '    }',
  '',
  '    public static void main(String[] args) {',
  '        System.out.println("GATE|" + gate());',
  '        System.out.println("START|" + start());',
  '        System.out.println("SAMPLE|" + sample());',
  '        System.out.println("STALL|" + stall());',
  '        System.out.println("LIMIT|" + limit());',
  '        System.out.println("STOP|" + stop());',
  '        System.out.println("HYGIENE|" + hygiene());',
  '    }',
  '}',
  '',
].join('\n');

const srcFile = path.join(outDir, 'DiagHeartbeatProbe.java');
fs.writeFileSync(srcFile, probe, 'utf8');

let results = new Map();
try {
  execFileSync('javac', ['--release', '17', '-encoding', 'UTF-8', '-d', outDir, srcFile, ...stubFiles], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
  });
  const stdout = execFileSync('java', ['-cp', outDir, 'DiagHeartbeatProbe'], {
    encoding: 'utf8',
    timeout: 120000,
  });
  results = new Map(stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    // 日志行里带 `tag|msg`，所以只能按第一个竖线切，不能整行 split。
    const sep = line.indexOf('|');
    const name = line.slice(0, sep);
    const payload = line.slice(sep + 1);
    const values = Object.fromEntries(payload.split(';').map((pair) => {
      const at = pair.indexOf('=');
      return [pair.slice(0, at), pair.slice(at + 1)];
    }));
    return [name, values];
  }));
  console.log(`JVM 探针产物保留在：${outDir}`);
} catch (err) {
  failures += 1;
  const detail = String(err.stderr || err.stdout || err.message || err);
  console.log(`FAIL  javac/java 诊断心跳探针\n      ${detail.split('\n').slice(0, 20).join('\n      ')}`);
}

test('H6 release 包（FLAG_DEBUGGABLE=0）不起心跳线程、不写日志', () => {
  const gate = results.get('GATE');
  assert.ok(gate, '缺少 GATE 结果');
  assert.equal(gate.threadNull, 'true');
  assert.equal(gate.threads, '0');
  assert.equal(gate.startLogs, '0');
  assert.equal(gate.progress, '0', 'release 包连进展时间都不该写');
});

test('H7 debuggable 包起一条 daemon 线程，重复 arm 不叠加', () => {
  const start = results.get('START');
  assert.ok(start, '缺少 START 结果');
  assert.equal(start.name, 'hana-diag-heartbeat');
  assert.equal(start.daemon, 'true', '诊断线程不能把进程吊住');
  assert.equal(start.sameThread, 'true', '重复 arm 必须复用同一条线程');
  assert.equal(start.threads, '1');
  assert.equal(start.startLogs, '1');
  assert.equal(start.round, '1');
  assert.equal(start.progress, '9000');
  assert.match(start.startLine, /interval=10000/, '启动日志要写明节拍');
  assert.match(start.startLine, /stall=15000/, '启动日志要写明判停阈值');
});

test('H8 未到 15 秒只打心跳，日志带 t/e/round/gap', () => {
  const sample = results.get('SAMPLE');
  assert.ok(sample, '缺少 SAMPLE 结果');
  assert.equal(sample.dumps, '0');
  assert.equal(sample.hbLogs, '1');
  assert.equal(sample.stallLogs, '0');
  assert.equal(sample.frameLogs, '0');
  assert.match(sample.hbLine, /t=12000/, '心跳要带 uptimeMillis');
  assert.match(sample.hbLine, /e=11000/, '心跳要带 elapsedRealtime');
  assert.match(sample.hbLine, /round=5/, '心跳要带代次');
  assert.match(sample.hbLine, /gap=10000/, '心跳要带与主线程最后进展的间隔');
});

test('H9 超过 15 秒抓主 Looper 线程状态与调用栈', () => {
  const stall = results.get('STALL');
  assert.ok(stall, '缺少 STALL 结果');
  assert.equal(stall.dumps, '1');
  assert.match(stall.stallLine, /main=RUNNABLE/, '要记主 Looper 线程的状态');
  assert.match(stall.stallLine, /dump=1\/3/, '要记这是本轮第几次抓栈');
  assert.equal(stall.stackLogged, 'true', '要打出真实调用栈帧');
  assert.ok(Number(stall.frameLogs) > 0, '至少应有一帧');
});

test('H10 每轮最多抓 3 次栈，之后只留心跳', () => {
  const limit = results.get('LIMIT');
  assert.ok(limit, '缺少 LIMIT 结果');
  assert.equal(limit.dumps, '3', '采样返回的累计次数要停在 3');
  assert.equal(limit.stallLogs, '3', '五次超时采样只应抓三次栈');
  assert.equal(limit.hbLogs, '5', '心跳本身不能跟着停');
});

test('H11 停线程后旧代次不再写日志，重复停无害', () => {
  const stop = results.get('STOP');
  assert.ok(stop, '缺少 STOP 结果');
  assert.equal(stop.dead, 'true', '停止必须打断 sleep，让线程立刻退出');
  assert.equal(stop.threadNull, 'true');
  assert.equal(stop.roundBefore, '1');
  assert.equal(stop.roundAfter, '3', '两次 stop 各推进一次代次（停过就作废旧代次，重复停不能再跑）');
  assert.equal(stop.hbLogsAfterStop, '0', '停了以后不许再有心跳日志');
  assert.equal(stop.stallLogsAfterStop, '0');
  assert.equal(stop.dumpsAfterStaleSample, '0');
  assert.equal(stop.stopLogs, '1', '只有真的停掉一条线程才记一笔；第二次 stop 没有线程可停，安静返回（不抛、不刷日志）');
});

test('H12 诊断日志不含 URL / Cookie / 会话坐标 / 路径', () => {
  const hygiene = results.get('HYGIENE');
  assert.ok(hygiene, '缺少 HYGIENE 结果');
  assert.ok(Number(hygiene.lines) > 0, '这一轮应至少打一条日志');
  assert.equal(hygiene.url, 'false', '不得出现 http(s) 地址');
  assert.equal(hygiene.cookie, 'false');
  assert.equal(hygiene.session, 'false');
  assert.equal(hygiene.path, 'false');
});

if (failures > 0) {
  console.log(`\n${failures} TESTS FAILED`);
  process.exit(1);
}
console.log('\nALL PASS');
