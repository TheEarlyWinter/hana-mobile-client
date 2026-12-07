/* A2 回归：Activity 销毁时必须释放 WebView、原生对话框与等待中的文件选择回调。
 *
 * 抽取 MainActivity.java 真实的 onDestroy / resetNativeBridge / closeBridgePort /
 * finishFileChooser / filterAcceptedFiles / FileChooserState 等方法，放进 JVM 上的
 * 轻量 Android 边界替身（AlertDialog、WebView、ViewGroup、Handler、WebMessagePort），
 * 观察真实方法产生的副作用，而不是 grep 方法名。
 * 临时源码与 class 保留在 tests/artifacts/audit-android-a2-*。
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
  ['onDestroy', 'protected void onDestroy()'],
  ['resetNativeBridge', 'private void resetNativeBridge()'],
  ['denyPendingWebPermission', 'private void denyPendingWebPermission()'],
  ['denyWebPermission', 'private void denyWebPermission(PermissionRequest request)'],
  ['closeBridgePort', 'private void closeBridgePort()'],
  ['finishFileChooser', 'private void finishFileChooser(Uri[] result)'],
  ['filterAcceptedFiles', 'private Uri[] filterAcceptedFiles(Uri[] result, ArrayList<String> acceptedTypes)'],
  ['FileChooserState', 'static final class FileChooserState'],
  ['isAllowedContentUri', 'static boolean isAllowedContentUri(String scheme, String authority)'],
  ['acceptsFileMimeType', 'static boolean acceptsFileMimeType(String actualMimeType, ArrayList<String> acceptedTypes)'],
  ['matchesAcceptedMimeType', 'static boolean matchesAcceptedMimeType(String actualMimeType, String acceptedType)'],
  ['isSafeHttpUrl', 'static boolean isSafeHttpUrl(String raw)'],
  ['sameOrigin', 'static boolean sameOrigin(String candidate, String configuredUrl)'],
];
const methods = Object.fromEntries(signatures.map(([name, signature]) => [name, extractMethod(java, signature)]));
const missing = signatures.filter(([name]) => !methods[name]).map(([name]) => name);
if (missing.length > 0) {
  console.log(`FAIL  A2 缺少可抽取的方法：${missing.join(', ')}`);
  process.exit(1);
}

// 保活服务的清理是 Android 侧的活，探针用空实现顶上（见上面 probe 里的 stub）。
// 但「onDestroy 必须把它收掉」这条约束不能因此失守：Activity 没了而服务还在，
// 就会永久挂着一条「正在等待」的假通知。所以单独静态断言调用点还在。
test('A2 销毁时收掉保活服务', () => {
  assert.match(
    methods.onDestroy,
    /stopTurnWatchService\(\)/,
    'onDestroy 必须调 stopTurnWatchService()，否则 Activity 被回收后保活服务会一直挂着假通知',
  );
});

// 诊断心跳线程同理：它只读时钟，但线程本体是 Activity 起的，销毁时必须跟着停。
// 同样的空实现 stub，同样的静态断言兜底。
test('A2 销毁时停掉诊断心跳', () => {
  assert.match(
    methods.onDestroy,
    /stopDiagHeartbeat\(\)/,
    'onDestroy 必须调 stopDiagHeartbeat()，否则诊断线程会活过 Activity',
  );
});

// 通话保活服务（0.9.19）同理：没人来停它，那条「正在通话」的通知就会永远挂着，
// 麦克风指示灯也一直亮着。探针里给空实现（要真的 Service 才跑得起来），调用点单独钉住。
test('A2 销毁时收掉通话保活服务', () => {
  assert.match(
    methods.onDestroy,
    /stopVoiceCallService\(\)/,
    'onDestroy 必须调 stopVoiceCallService()，否则 Activity 被回收后通话通知与麦克风指示灯都留在那里',
  );
});

// 还挂在系统录音权限框上的 WebView 请求：Activity 一销毁就不会再有回调，
// 不在这里 deny 掉，页面会一直等一个不可能来的结论。这一条探针里跑的是真实逻辑。
test('A2 销毁时拒掉等待中的 WebView 权限请求', () => {
  assert.match(
    methods.onDestroy,
    /denyPendingWebPermission\(\)/,
    'onDestroy 必须调 denyPendingWebPermission()，否则页面那边的 getUserMedia 永远悬着',
  );
});

const outDir = path.join(ARTIFACTS, `audit-android-a2-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
fs.mkdirSync(outDir, { recursive: true });

const stubs = {
  'android/content/Context.java': `package android.content;
public class Context {
    public ContentResolver getContentResolver() { return null; }
}
`,
  'android/content/ContentResolver.java': `package android.content;
public class ContentResolver {
    public String getType(android.net.Uri uri) { return null; }
}
`,
  'android/app/Activity.java': `package android.app;
public class Activity extends android.content.Context {
    protected void onDestroy() {}
    public void runOnUiThread(Runnable action) { if (action != null) action.run(); }
}
`,
  'android/app/AlertDialog.java': `package android.app;
public class AlertDialog {
    public boolean showing;
    public int dismissCalls;
    public boolean isShowing() { return showing; }
    public void dismiss() { dismissCalls += 1; showing = false; }
}
`,
  'android/net/Uri.java': `package android.net;
public class Uri {
    public String getScheme() { return null; }
    public String getAuthority() { return null; }
}
`,
  'android/os/Handler.java': `package android.os;
public class Handler {
    public boolean callbacksCleared;
    public void removeCallbacksAndMessages(Object token) { callbacksCleared = true; }
}
`,
  'android/view/ViewParent.java': `package android.view;
public interface ViewParent {}
`,
  'android/view/View.java': `package android.view;
public class View {
    private ViewParent parent;
    public ViewParent getParent() { return parent; }
    public void setParent(ViewParent value) { parent = value; }
}
`,
  'android/view/ViewGroup.java': `package android.view;
public class ViewGroup extends View implements ViewParent {
    public View removed;
    public int removeCalls;
    public void removeView(View view) { removeCalls += 1; removed = view; }
}
`,
  'android/webkit/WebView.java': `package android.webkit;
public class WebView extends android.view.View {
    public boolean stopped;
    public boolean destroyed;
    public void stopLoading() { stopped = true; }
    public void destroy() { destroyed = true; }
}
`,
  'android/webkit/WebMessagePort.java': `package android.webkit;
public interface WebMessagePort {
    void close();
}
`,
  'android/webkit/PermissionRequest.java': `package android.webkit;
public interface PermissionRequest {
    void deny();
    void grant(String[] resources);
}
`,
  'android/webkit/ValueCallback.java': `package android.webkit;
public interface ValueCallback<T> {
    void onReceiveValue(T value);
}
`,
  'android/widget/Toast.java': `package android.widget;
public class Toast {
    public static final int LENGTH_LONG = 1;
    public static Toast makeText(android.content.Context context, CharSequence text, int duration) {
        return new Toast();
    }
    public void show() {}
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

const fields = [
  '    private WebView web;',
  '    private AlertDialog urlDialog;',
  '    private AlertDialog foreignPageDialog;',
  '    private ValueCallback<Uri[]> fileCallback;',
  '    private final FileChooserState fileChooserState = new FileChooserState();',
  '    private ArrayList<String> pendingAcceptTypes;',
  '    private Uri cameraUri;',
  '    private WebMessagePort bridgePort;',
  '    private WebMessagePort permissionPort;',
  '    private String permissionRequestId;',
  '    private PermissionRequest pendingWebPermissionRequest;',
  '    private WebMessagePort micPermissionPort;',
  '    private String micPermissionRequestId;',
  '    private boolean bridgeAcked;',
  '    private int bridgeRound;',
  '    private Handler bridgeHandler;',
].join('\n');

const probe = [
  'import android.app.Activity;',
  'import android.app.AlertDialog;',
  'import android.net.Uri;',
  'import android.os.Handler;',
  'import android.webkit.PermissionRequest;',
  'import android.webkit.ValueCallback;',
  'import android.webkit.WebMessagePort;',
  'import android.webkit.WebView;',
  'import android.view.ViewGroup;',
  'import android.view.ViewParent;',
  'import android.widget.Toast;',
  'import java.net.URI;',
  'import java.util.ArrayList;',
  'import java.util.ArrayDeque;',
  'import java.util.concurrent.ExecutorService;',
  'import java.util.concurrent.Executors;',
  'import java.util.Locale;',
  '',
  'public final class AndroidDestroyProbe extends Activity {',
  fields,
  '',
  ...signatures.map(([name]) => methods[name]),
  '',
  // onDestroy 会调它收掉保活服务，但那个服务要真的 Android Service 才跑得起来。
  // 本探针只审计 WebView / 对话框 / 文件回调的释放，服务清理给个空实现即可编过；
  // 「onDestroy 确实调了它」由下面的静态断言守着，不会被这个空壳掩掉。
  '    private void stopTurnWatchService() {}',
  // 诊断心跳线程也一样：线程生命周期不是这条用例的靶子（见 android_diag_heartbeat.test.mjs），
  // 这里只需要 onDestroy 能编过，调用点由静态断言守着。
  '    private void stopDiagHeartbeat() {}',
  // 通话保活服务同样：它要真的 Service 才跑得起来，这里给空实现，
  // 「onDestroy 确实调了它」由上面的静态断言守着。
  '    private void stopVoiceCallService() {}',
  '    private final ExecutorService shareWorker = Executors.newSingleThreadExecutor();',
  '    private final ExecutorService turnWatchExecutor = Executors.newSingleThreadExecutor();',
  // 下载文件名判定的后台线程（P1-14d）：同样只需要 onDestroy 能编过。
  '    private final ExecutorService downloadNameWorker = Executors.newSingleThreadExecutor();',
  '    private final ArrayDeque<Object> pendingShares = new ArrayDeque<>();',
  '    private int discardedShares;',
  '    private void discardShareFiles(Object share) { discardedShares++; }',
  '',
  '    static final class ProbePort implements WebMessagePort {',
  '        int closeCalls;',
  '        public void close() { closeCalls += 1; }',
  '    }',
  '',
  '    static final class ProbeCallback implements ValueCallback<Uri[]> {',
  '        int calls;',
  '        Uri[] value;',
  '        public void onReceiveValue(Uri[] result) { calls += 1; value = result; }',
  '    }',
  '',
  '    static final class ProbePermission implements PermissionRequest {',
  '        int denials;',
  '        int grants;',
  '        public void deny() { denials += 1; }',
  '        public void grant(String[] resources) { grants += 1; }',
  '    }',
  '',
  '    void destroy() { onDestroy(); }',
  '',
  '    private static String lifecycle() {',
  '        AndroidDestroyProbe p = new AndroidDestroyProbe();',
  '        AlertDialog url = new AlertDialog();',
  '        AlertDialog foreign = new AlertDialog();',
  '        url.showing = true;',
  '        foreign.showing = true;',
  '        p.urlDialog = url;',
  '        p.foreignPageDialog = foreign;',
  '        ProbePort bridge = new ProbePort();',
  '        ProbePort permission = new ProbePort();',
  '        p.bridgePort = bridge;',
  '        p.permissionPort = permission;',
  '        p.permissionRequestId = "req-1";',
  '        p.micPermissionPort = new ProbePort();',
  '        p.micPermissionRequestId = "mic-1";',
  '        ProbePermission webPermission = new ProbePermission();',
  '        p.pendingWebPermissionRequest = webPermission;',
  '        p.bridgeAcked = true;',
  '        p.bridgeRound = 7;',
  '        Handler handler = new Handler();',
  '        p.bridgeHandler = handler;',
  '        WebView view = new WebView();',
  '        ViewGroup container = new ViewGroup();',
  '        view.setParent(container);',
  '        p.web = view;',
  '        ProbeCallback callback = new ProbeCallback();',
  '        p.fileCallback = callback;',
  '        p.pendingAcceptTypes = new ArrayList<>();',
  '        p.pendingAcceptTypes.add("image/*");',
  '        p.cameraUri = new Uri();',
  '        boolean busyBefore = p.fileChooserState.begin("http://app.test:24000/")',
  '                && p.fileChooserState.markPickerInFlight(',
  '                        "http://app.test:24000/chat", "http://app.test:24000/");',
  '        p.pendingShares.add(new Object());',
  '        p.pendingShares.add(new Object());',
  '        p.destroy();',
  '        return "busyBefore=" + busyBefore',
  '                + ";workerStopped=" + p.shareWorker.isShutdown()',
  '                + ";turnWatchStopped=" + p.turnWatchExecutor.isShutdown()',
  '                + ";downloadNameStopped=" + p.downloadNameWorker.isShutdown()',
  '                + ";discardedShares=" + p.discardedShares',
  '                + ";queueEmpty=" + p.pendingShares.isEmpty()',
  '                + ";urlDismiss=" + url.dismissCalls',
  '                + ";foreignDismiss=" + foreign.dismissCalls',
  '                + ";urlNull=" + (p.urlDialog == null)',
  '                + ";foreignNull=" + (p.foreignPageDialog == null)',
  '                + ";webStopped=" + view.stopped',
  '                + ";webRemoveCalls=" + container.removeCalls',
  '                + ";webDestroyed=" + view.destroyed',
  '                + ";webNull=" + (p.web == null)',
  '                + ";bridgeCloseCalls=" + bridge.closeCalls',
  '                + ";bridgeNull=" + (p.bridgePort == null)',
  '                + ";permissionNull=" + (p.permissionPort == null)',
  '                + ";micPermissionNull=" + (p.micPermissionPort == null)',
  '                + ";micRequestIdNull=" + (p.micPermissionRequestId == null)',
  '                + ";webPermissionNull=" + (p.pendingWebPermissionRequest == null)',
  '                + ";webPermissionDenied=" + webPermission.denials',
  '                + ";requestIdNull=" + (p.permissionRequestId == null)',
  '                + ";acked=" + p.bridgeAcked',
  '                + ";round=" + p.bridgeRound',
  '                + ";handlerCleared=" + handler.callbacksCleared',
  '                + ";handlerNull=" + (p.bridgeHandler == null)',
  '                + ";callbackCalls=" + callback.calls',
  '                + ";callbackNullValue=" + (callback.value == null)',
  '                + ";fileCallbackNull=" + (p.fileCallback == null)',
  '                + ";pendingNull=" + (p.pendingAcceptTypes == null)',
  '                + ";cameraNull=" + (p.cameraUri == null)',
  '                + ";busyAfter=" + p.fileChooserState.isBusy();',
  '    }',
  '',
  '    private static String nullWeb() {',
  '        AndroidDestroyProbe p = new AndroidDestroyProbe();',
  '        AlertDialog idle = new AlertDialog();',
  '        idle.showing = false;',
  '        p.urlDialog = idle;',
  '        Handler handler = new Handler();',
  '        p.bridgeHandler = handler;',
  '        try {',
  '            p.destroy();',
  '            p.destroy();',
  '            return "noThrow=true;idleDismiss=" + idle.dismissCalls',
  '                    + ";handlerCleared=" + handler.callbacksCleared',
  '                    + ";secondDestroy=true";',
  '        } catch (Throwable t) {',
  '            return "noThrow=false;error=" + t.getClass().getName() + ": " + t.getMessage();',
  '        }',
  '    }',
  '',
  '    public static void main(String[] args) {',
  '        System.out.println("LIFE|" + lifecycle());',
  '        System.out.println("NULL|" + nullWeb());',
  '    }',
  '}',
  '',
].join('\n');

const srcFile = path.join(outDir, 'AndroidDestroyProbe.java');
fs.writeFileSync(srcFile, probe, 'utf8');

let lines = new Map();
try {
  execFileSync('javac', ['--release', '17', '-encoding', 'UTF-8', '-d', outDir, srcFile, ...stubFiles], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
  });
  const stdout = execFileSync('java', ['-cp', outDir, 'AndroidDestroyProbe'], {
    encoding: 'utf8',
    timeout: 120000,
  });
  lines = new Map(stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [name, payload] = line.split('|');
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
  console.log(`FAIL  javac/java 销毁探针\n      ${detail.split('\n').slice(0, 20).join('\n      ')}`);
}

const life = lines.get('LIFE');
const nulls = lines.get('NULL');

test('销毁时停止分享与轮询线程并清理所有未投递批次', () => {
  assert.ok(life, '缺少 LIFE 结果');
  assert.equal(life.workerStopped, 'true');
  assert.equal(life.turnWatchStopped, 'true');
  assert.equal(life.discardedShares, '2');
  assert.equal(life.queueEmpty, 'true');
});

test('A2 销毁后两类对话框已 dismiss 并解除引用', () => {
  assert.ok(life, '缺少 LIFE 结果');
  assert.equal(life.urlDismiss, '1');
  assert.equal(life.foreignDismiss, '1');
  assert.equal(life.urlNull, 'true');
  assert.equal(life.foreignNull, 'true');
});

test('A2 销毁后 WebView 已停止、从父容器移除、销毁并置空', () => {
  assert.ok(life, '缺少 LIFE 结果');
  assert.equal(life.webStopped, 'true');
  assert.equal(life.webRemoveCalls, '1');
  assert.equal(life.webDestroyed, 'true');
  assert.equal(life.webNull, 'true');
});

test('A2 销毁后文件选择回调收到 null 且状态清理', () => {
  assert.ok(life, '缺少 LIFE 结果');
  assert.equal(life.busyBefore, 'true');
  assert.equal(life.callbackCalls, '1');
  assert.equal(life.callbackNullValue, 'true');
  assert.equal(life.fileCallbackNull, 'true');
  assert.equal(life.pendingNull, 'true');
  assert.equal(life.cameraNull, 'true');
  assert.equal(life.busyAfter, 'false');
});

test('A2 销毁后 native bridge 与 handler 已清理', () => {
  assert.ok(life, '缺少 LIFE 结果');
  assert.equal(life.bridgeCloseCalls, '1');
  assert.equal(life.bridgeNull, 'true');
  assert.equal(life.permissionNull, 'true');
  assert.equal(life.micPermissionNull, 'true');
  assert.equal(life.micRequestIdNull, 'true');
  assert.equal(life.webPermissionNull, 'true');
  assert.equal(life.webPermissionDenied, '1');
  assert.equal(life.requestIdNull, 'true');
  assert.equal(life.acked, 'false');
  assert.equal(life.round, '8');
  assert.equal(life.handlerCleared, 'true');
  assert.equal(life.handlerNull, 'true');
});

test('A2 web=null 时销毁不抛异常（可重复销毁）', () => {
  assert.ok(nulls, '缺少 NULL 结果');
  assert.equal(nulls.noThrow, 'true', nulls.error || '');
  assert.equal(nulls.idleDismiss, '0');
  assert.equal(nulls.handlerCleared, 'true');
  assert.equal(nulls.secondDestroy, 'true');
});

if (failures > 0) {
  console.log(`\n${failures} TESTS FAILED`);
  process.exit(1);
}
console.log('\nALL PASS');
