/* Android WebView 安全边界：纯 Java URL/文件名探针 + 原生壳源码约束。
 *
 * URL 与文件名用例抽取 MainActivity.java 的真实方法，再用 javac/java 执行。
 * Android API 行为无法在裸 JVM 复现；相关边界用源码断言钉住，设备验收另做。
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const JAVA_SRC = fileURLToPath(new URL('../android/src/com/hanamobile/app/MainActivity.java', import.meta.url));
const VOICE_SERVICE_SRC = fileURLToPath(new URL('../android/src/com/hanamobile/app/VoiceCallService.java', import.meta.url));
const MANIFEST_SRC = fileURLToPath(new URL('../android/AndroidManifest.xml', import.meta.url));
const ARTIFACTS = fileURLToPath(new URL('../android/build-artifacts/', import.meta.url));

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

const rawJava = fs.readFileSync(JAVA_SRC, 'utf8');
const java = stripComments(rawJava);
const signatures = [
  ['isSafeHttpUrl', 'static boolean isSafeHttpUrl(String raw)'],
  ['sameOrigin', 'static boolean sameOrigin(String candidate, String configuredUrl)'],
  ['isWorkspaceContentUrl', 'static boolean isWorkspaceContentUrl(String candidate, String configuredUrl)'],
  ['sanitizeDownloadFileName', 'static String sanitizeDownloadFileName(String raw)'],
  ['uniqueDownloadFileName', 'static String uniqueDownloadFileName(String raw, File dir, Set<String> knownNames)'],
  ['matchesAcceptedMimeType', 'static boolean matchesAcceptedMimeType(String actualMimeType, String acceptedType)'],
  ['acceptsFileMimeType', 'static boolean acceptsFileMimeType(String actualMimeType, ArrayList<String> acceptedTypes)'],
  ['isAllowedContentUri', 'static boolean isAllowedContentUri(String scheme, String authority)'],
  ['FileChooserState', 'static final class FileChooserState'],
];
const methods = Object.fromEntries(signatures.map(([name, signature]) => [name, extractMethod(rawJava, signature)]));
const hasPureHelpers = Object.values(methods).every(Boolean);

const nav = extractMethod(java, 'public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request)');
const chooser = extractMethod(java, 'public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params)');
const filePicker = extractMethod(java, 'private void launchFileChooser(WebChromeClient.FileChooserParams params, ArrayList<String> acceptedTypes)');
const download = extractMethod(java, 'private void handleDownloadStart(String url, String userAgent, String contentDisposition, String mimeType)');
const enqueueDownload = extractMethod(java, 'private void enqueueWorkspaceDownload(Uri target, String userAgent, String mimeType, String fileName)');
const confirm = extractMethod(java, 'private void showDownloadConfirm(Uri target, String fileName, String userAgent, String mimeType)');
const activityResult = extractMethod(java, 'protected void onActivityResult(int requestCode, int resultCode, Intent data)');
const finishFileChooser = extractMethod(java, 'private void finishFileChooser(Uri[] result)');
const filterAcceptedFiles = extractMethod(java, 'private Uri[] filterAcceptedFiles(Uri[] result, ArrayList<String> acceptedTypes)');

test('纯 Java URL 与文件名安全函数存在', () => {
  assert.ok(hasPureHelpers, `缺少方法：${signatures.filter(([name]) => !methods[name]).map(([name]) => name).join(', ')}`);
});

test('WebView 禁止混合内容、第三方 Cookie 和本地文件读取', () => {
  assert.match(java, /setMixedContentMode\s*\(\s*WebSettings\.MIXED_CONTENT_NEVER_ALLOW\s*\)/);
  assert.match(java, /setAcceptThirdPartyCookies\s*\(\s*web\s*,\s*false\s*\)/);
  assert.match(java, /setAllowFileAccess\s*\(\s*false\s*\)/);
  assert.match(java, /setAllowContentAccess\s*\(\s*false\s*\)/);
  assert.match(java, /setAllowFileAccessFromFileURLs\s*\(\s*false\s*\)/);
  assert.match(java, /setAllowUniversalAccessFromFileURLs\s*\(\s*false\s*\)/);
});

test('导航只放行严格同源；拒绝跨源子帧和无手势外链', () => {
  assert.ok(nav, '找不到 WebViewClient.shouldOverrideUrlLoading');
  assert.match(nav, /sameOrigin\s*\(\s*uri\.toString\(\)\s*,\s*startUrl\s*\)/);
  assert.match(nav, /request\.isForMainFrame\s*\(\s*\)/);
  assert.match(nav, /request\.hasGesture\s*\(\s*\)/);
  assert.match(nav, /isSafeHttpUrl\s*\(\s*uri\.toString\(\)\s*\)/);
  assert.match(nav, /Intent\.ACTION_VIEW/);
  assert.doesNotMatch(nav, /host\.equals\s*\(\s*"localhost"\s*\)/);
  assert.doesNotMatch(nav, /startsWith\s*\(\s*"file:\/\/"\s*\)/);
});

test('setup 协议只在错误页主帧生效', () => {
  assert.ok(nav, '找不到 shouldOverrideUrlLoading');
  const setupAt = nav.indexOf('SCHEME_SETUP.equals(scheme)');
  assert.ok(setupAt >= 0, '缺少 setup 协议拦截');
  const setupBlock = nav.slice(setupAt, setupAt + 360);
  assert.match(setupBlock, /request\.isForMainFrame\s*\(\s*\)/);
  assert.match(setupBlock, /errorPageShown/);
});

test('文件选择校验当前顶层同源，并保留 accept、capture、多选', () => {
  assert.ok(chooser, '找不到 onShowFileChooser');
  assert.match(chooser, /sameOrigin\s*\(\s*view\.getUrl\(\)\s*,\s*startUrl\s*\)/);
  assert.match(chooser, /getAcceptTypes\s*\(\s*\)/);
  assert.ok(filePicker, '找不到原生文件选择器构建方法');
  assert.match(filePicker, /MODE_OPEN_MULTIPLE/);
  assert.match(filePicker, /isCaptureEnabled\s*\(\s*\)/);
  assert.match(filePicker, /acceptsImage\s*\(/);
  assert.match(java, /EXTRA_MIME_TYPES/);
  assert.match(java, /getContentResolver\(\)\.getType\s*\(/);
  assert.match(java, /acceptsFileMimeType\s*\(/);
  assert.ok(filterAcceptedFiles, '找不到选中文件验证方法');
  assert.match(filterAcceptedFiles, /isAllowedContentUri\s*\(/);
  // 用户要求：每次选图前不再额外确认。校验通过后必须直接进系统选择器。
  assert.match(chooser, /launchFileChooser\s*\(\s*params\s*,\s*acceptedTypes\s*\)/, '同源与类型校验后要直接启动系统选择器');
  assert.doesNotMatch(chooser, /AlertDialog|showFileChooserConfirmation|setPositiveButton|setNegativeButton/, 'onShowFileChooser 不得再构造应用内确认');
  assert.doesNotMatch(java, /fileChoiceDialog|showFileChooserConfirmation/, '确认框 helper 与专属字段应该已删除');
});

test('选择器单飞、拒绝串用，并在确认和结果交付前重验 origin', () => {
  assert.ok(chooser, '找不到 onShowFileChooser');
  const busyAt = chooser.indexOf('fileCallback != null || fileChooserState.isBusy()');
  assert.ok(busyAt >= 0, '新 callback 必须先检查旧回调或在途选择器');
  assert.doesNotMatch(chooser.slice(0, busyAt), /fileChoiceDialog[.]dismiss|finishFileChooser|cameraUri\s*=/);
  const busyBlock = chooser.slice(busyAt, busyAt + 220);
  assert.match(busyBlock, /callback\.onReceiveValue\(null\)/);
  assert.match(busyBlock, /return true/);
  assert.match(chooser, /fileChooserState\.begin\(startUrl\)/);
  assert.ok(filePicker, '找不到原生文件选择器构建方法');
  assert.match(filePicker, /fileChooserState\.isAuthorized\s*\(/);
  assert.equal((filePicker.match(/markPickerInFlight\s*\(/g) || []).length, 2, '相机与文档选择器启动前都要登记在途状态');
  assert.equal((filePicker.match(/markPickerInFlight\(web == null \? null : web\.getUrl\(\), startUrl\)/g) || []).length, 2, '启动 picker 前必须读取最新顶层 URL 并复核配置 origin');
  assert.ok(activityResult, '找不到 onActivityResult');
  assert.match(activityResult, /fileChooserState\.isPickerInFlight\s*\(/);
  assert.match(activityResult, /fileChooserState\.complete\s*\(/);
  assert.match(activityResult, /if\s*\(!sameOriginAtDelivery\)\s*result\s*=\s*null/);
  assert.match(finishFileChooser, /fileChooserState\.cancel\s*\(/);
});

test('下载仅经 DownloadManager；精确校验接口并先确认，不打开外部应用', () => {
  assert.match(java, /setDownloadListener\s*\(/);
  assert.ok(download, '找不到 handleDownloadStart');
  assert.match(download, /isWorkspaceContentUrl\s*\(\s*url\s*,\s*startUrl\s*\)/);
  // 确认框从 handleDownloadStart 抽到了 showDownloadConfirm（P1-14d：文件名与冲突判定
  // 挪到后台线程后，主线程只负责弹框）。断言改成「走的是同一个确认函数」。
  assert.match(download, /showDownloadConfirm\s*\(/);
  assert.ok(confirm, '找不到 showDownloadConfirm');
  assert.match(confirm, /new\s+AlertDialog\.Builder/, '下载前仍要原生确认');
  assert.match(java, /DownloadManager/);
  // 入队发生在用户点「确认」之后，原来就在 handleDownloadStart 里；
  // P1-14d 把确认那一半抽成 showDownloadConfirm，断言跟着走。
  assert.match(confirm, /enqueueWorkspaceDownload/);
  assert.match(download, /sanitizeDownloadFileName/);
  assert.match(download, /uniqueDownloadFileName/);
  assert.doesNotMatch(download, /Intent\.ACTION_VIEW|startActivity\s*\(/);
  assert.doesNotMatch(confirm, /Intent\.ACTION_VIEW|startActivity\s*\(/);
  assert.ok(enqueueDownload, '找不到 DownloadManager 入队方法');
  assert.doesNotMatch(enqueueDownload, /Intent\.ACTION_VIEW|startActivity\s*\(/);
  assert.match(java, /getCookie\s*\(/);
  assert.match(java, /addRequestHeader\s*\(\s*"Cookie"/);
  assert.match(java, /setDestinationInExternalPublicDir\s*\(\s*Environment\.DIRECTORY_DOWNLOADS/);
  assert.match(rawJava, /HTTP[^\"]*(未加密|风险)/);
});

if (!hasPureHelpers) {
  console.log('\n纯 Java 探针未运行：安全 helper 尚不存在。');
} else {
  const outDir = path.join(ARTIFACTS, `android-security-${Date.now()}-${crypto.randomUUID()}`);
  fs.mkdirSync(outDir, { recursive: true });
  const methodSource = signatures.map(([name]) => methods[name]).join('\n\n');
  const probe = [
    'import java.net.URI;',
    'import java.io.File;',
    'import java.util.UUID;',
    'import java.util.Set;',
    'import java.util.Locale;',
    'import java.util.ArrayList;',
    '',
    'public final class AndroidSecurityProbe {',
    methodSource,
    '    private static final class ProbeCallback {',
    '        String result = "unset";',
    '        void onReceiveValue(String value) { result = value; }',
    '    }',
    '    private static String simulateChooserFlow(String topUrl, String configuredUrl) {',
    '        FileChooserState state = new FileChooserState();',
    '        ProbeCallback callbackA = new ProbeCallback();',
    '        ProbeCallback callbackB = new ProbeCallback();',
    '        String original = "http://app.test:24000/chat";',
    '        boolean acceptedA = state.begin(original);',
    '        if (!acceptedA) callbackA.onReceiveValue(null);',
    '        if (!state.begin(original)) callbackB.onReceiveValue(null);',
    '        boolean started = state.markPickerInFlight(original, original);',
    '        boolean mayDeliver = started && state.complete(topUrl, configuredUrl);',
    '        callbackA.onReceiveValue(mayDeliver ? "file-A" : null);',
    '        return "A:" + callbackA.result + "|B:" + callbackB.result;',
    '    }',
    '    private static String decode(String value) {',
    '        return "~".equals(value) ? null : new String(java.util.Base64.getDecoder().decode(value), java.nio.charset.StandardCharsets.UTF_8);',
    '    }',
    '    public static void main(String[] args) {',
    '        for (int i = 0; i < args.length; i += 3) {',
    '            String op = args[i];',
    '            String a = decode(args[i + 1]);',
    '            String b = decode(args[i + 2]);',
    '            String out;',
    '            if ("safe".equals(op)) out = String.valueOf(isSafeHttpUrl(a));',
    '            else if ("origin".equals(op)) out = String.valueOf(sameOrigin(a, b));',
    '            else if ("download".equals(op)) out = String.valueOf(isWorkspaceContentUrl(a, b));',
    '            else if ("name".equals(op)) out = sanitizeDownloadFileName(a);',
    '            else if ("unique".equals(op)) out = uniqueDownloadFileName(a, b == null ? null : new File(b), Set.of());',
    '            else if ("uniqueKnown".equals(op)) out = uniqueDownloadFileName(a, null, Set.of(b.split(",")));',
    '            else if ("mime".equals(op)) out = String.valueOf(matchesAcceptedMimeType(a, b));',
    '            else if ("uri".equals(op)) out = String.valueOf(isAllowedContentUri(a, b));',
    '            else if ("accept-mime".equals(op)) {',
    '                ArrayList<String> accepted = new ArrayList<>();',
    '                if (b != null) for (String item : b.split(",", -1)) accepted.add(item);',
    '                out = String.valueOf(acceptsFileMimeType(a, accepted));',
    '            }',
    '            else if ("flow".equals(op)) out = simulateChooserFlow(a, b);',
    '            else throw new IllegalArgumentException(op);',
    '            System.out.println(i / 3 + "\\t" + (out == null ? "N" : "V" + java.util.Base64.getEncoder().encodeToString(out.getBytes(java.nio.charset.StandardCharsets.UTF_8))));',
    '        }',
    '    }',
    '}',
    '',
  ].join('\n');
  const srcFile = path.join(outDir, 'AndroidSecurityProbe.java');
  fs.writeFileSync(srcFile, probe, 'utf8');

  // 下载目录样本：空目录、已有同名、已有同名且占用了 -2、无扩展名/隐藏文件混合目录
  const dlEmpty = path.join(outDir, 'dl-empty');
  const dlOne = path.join(outDir, 'dl-one');
  const dlTwo = path.join(outDir, 'dl-two');
  const dlMixed = path.join(outDir, 'dl-mixed');
  const dlMissing = path.join(outDir, 'dl-not-created');
  fs.mkdirSync(dlEmpty, { recursive: true });
  fs.mkdirSync(dlOne, { recursive: true });
  fs.mkdirSync(dlTwo, { recursive: true });
  fs.mkdirSync(dlMixed, { recursive: true });
  fs.writeFileSync(path.join(dlOne, 'photo.jpg'), 'x');
  fs.writeFileSync(path.join(dlTwo, 'photo.jpg'), 'x');
  fs.writeFileSync(path.join(dlTwo, 'photo-2.jpg'), 'x');
  fs.writeFileSync(path.join(dlMixed, 'README'), 'x');
  fs.writeFileSync(path.join(dlMixed, 'README.md'), 'x');
  fs.writeFileSync(path.join(dlMixed, '.env'), 'x');

  const cases = [
    ['safe', 'http://example.com/path', null, 'true'],
    ['safe', 'HTTPS://example.com:443/', null, 'true'],
    ['safe', 'ftp://example.com/', null, 'false'],
    ['safe', 'http://user:pw@example.com/', null, 'false'],
    ['safe', 'http://example.com:0/', null, 'false'],
    ['safe', 'file:///tmp/a', null, 'false'],
    ['origin', 'http://example.com/a', 'http://EXAMPLE.com:80/b', 'true'],
    ['origin', 'https://example.com/a', 'https://example.com:443/b', 'true'],
    ['origin', 'http://example.com/', 'https://example.com/', 'false'],
    ['origin', 'http://example.com:8080/', 'http://example.com:8081/', 'false'],
    ['origin', 'http://user@same.example/', 'http://same.example/', 'false'],
    ['origin', 'http://[::1]:24000/a', 'http://[::1]:24000/b', 'true'],
    ['download', 'http://host:24000/api/mobile/workspace/content?path=a', 'http://host:24000/', 'true'],
    ['download', 'http://host/api/mobile/workspace/content', 'http://host:80/', 'true'],
    ['download', 'http://host/api/mobile/workspace/content/', 'http://host/', 'false'],
    ['download', 'http://host/api/mobile/workspace/content-old', 'http://host/', 'false'],
    ['download', 'http://host:24001/api/mobile/workspace/content', 'http://host:24000/', 'false'],
    ['download', 'https://host/api/mobile/workspace/content', 'http://host/', 'false'],
    ['download', 'http://host/api/mobile/workspace%2fcontent', 'http://host/', 'false'],
    ['download', 'http://host/api/mobile/workspace/content#fragment', 'http://host/', 'false'],
    ['download', 'http://user@host/api/mobile/workspace/content', 'http://host/', 'false'],
    ['download', 'file:///api/mobile/workspace/content', 'http://host/', 'false'],
    ['name', 'C:\\Users\\alice\\photo.jpg', null, 'photo.jpg'],
    ['name', '/../../secret.txt', null, 'secret.txt'],
    // 先取 basename 再清洗：只剩 passwd，没有分隔符也没有 ..，所以清洗通过而不是 null
    ['name', '../../etc/passwd', null, 'passwd'],
    ['name', '..', null, null],
    ['name', '   ', null, null],
    ['name', 'bad\r\nname.txt', null, 'badname.txt'],
    ['name', null, null, null],
    ['unique', 'photo.jpg', dlEmpty, 'photo.jpg'],
    ['unique', 'photo.jpg', dlOne, 'photo-2.jpg'],
    ['unique', 'photo.jpg', dlTwo, 'photo-3.jpg'],
    ['unique', 'photo.jpg', '~', 'photo.jpg'],
    ['uniqueKnown', 'photo.jpg', 'photo.jpg,photo-2.jpg', 'photo-3.jpg'],
    ['unique', '.profile', '~', '.profile'],
    // 路径片段在清洗阶段就被截成 basename：落盘的是 passwd，不是 null；
    // 目录里真有一个 passwd 时同样按 -2 规则让位，这里目录为 null 所以保持原名
    ['unique', '../../etc/passwd', '~', 'passwd'],
    ['unique', '../../etc/passwd', dlOne, 'passwd'],
    // 无扩展名：dot 为 -1，不能让 substring 抛异常，也不能把扩展名当后缀拼
    ['unique', 'README', dlMixed, 'README-2'],
    ['unique', 'README', dlEmpty, 'README'],
    // 有扩展名：序号插在扩展名之前，而不是追加到末尾
    ['unique', 'README.md', dlMixed, 'README-2.md'],
    ['unique', 'README.md', dlEmpty, 'README.md'],
    // 隐藏文件：dot 落在 0，必须当作无扩展名处理，否则会变成 -2.env
    ['unique', '.env', dlMixed, '.env-2'],
    ['unique', '.env', dlEmpty, '.env'],
    // 目录不存在时退化成原名，交给 DownloadManager 自己处理重名
    ['unique', 'photo.jpg', dlMissing, 'photo.jpg'],
    // 超长名：清洗把名字压到 180 字节，留出的余量足够再加 -2（182）或 8 位随机（189），都不会撞 255 字节上限
    ['unique', 'a'.repeat(200) + '.docx', dlEmpty, 'a'.repeat(175) + '.docx'],
    ['mime', 'image/jpeg', 'image/*', 'true'],
    ['mime', 'image/jpeg', 'image/jpeg', 'true'],
    ['mime', 'application/pdf', 'image/*', 'false'],
    ['mime', 'application/pdf', '*/*', 'true'],
    ['mime', 'image/jpeg; charset=utf-8', 'image/*', 'true'],
    ['mime', null, 'image/*', 'false'],
    ['accept-mime', null, '*/*', 'true'],
    ['accept-mime', null, 'image/*', 'false'],
    ['accept-mime', 'image/jpeg', 'image/*', 'true'],
    ['accept-mime', 'application/pdf', 'image/*', 'false'],
    ['uri', 'content', 'provider.example', 'true'],
    ['uri', 'content', null, 'false'],
    ['uri', 'http', 'provider.example', 'false'],
    ['uri', 'https', 'provider.example', 'false'],
    ['uri', 'file', '', 'false'],
    ['uri', 'data', '', 'false'],
    ['uri', 'javascript', '', 'false'],
    ['flow', 'http://app.test:24000/chat', 'http://app.test:24000/', 'A:file-A|B:null'],
    ['flow', 'http://evil.test/', 'http://app.test:24000/', 'A:null|B:null'],
    ['flow', 'http://app.test:24000/chat', 'http://evil.test/', 'A:null|B:null'],
  ];

  try {
    execFileSync('javac', ['--release', '17', '-encoding', 'UTF-8', '-d', outDir, srcFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    });
    const enc = (value) => value === null ? '~' : Buffer.from(value, 'utf8').toString('base64');
    const args = cases.flatMap(([op, a, b]) => [op, enc(a), enc(b)]);
    const stdout = execFileSync('java', ['-cp', outDir, 'AndroidSecurityProbe', ...args], {
      encoding: 'utf8',
      timeout: 120000,
    });
    const got = new Map(stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [index, payload] = line.split('\t');
      return [Number(index), payload === 'N' ? null : Buffer.from(payload.slice(1), 'base64').toString('utf8')];
    }));
    for (let i = 0; i < cases.length; i += 1) {
      const [op, a, b, expected] = cases[i];
      test(`JVM ${op}: ${JSON.stringify(a)}`, () => {
        assert.equal(got.get(i), expected, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(got.get(i))}`);
      });
    }
    console.log(`JVM 探针产物保留在：${outDir}`);
  } catch (err) {
    failures += 1;
    const detail = String(err.stderr || err.stdout || err.message || err);
    console.log(`FAIL  javac/java 安全探针\n      ${detail.split('\n').slice(0, 16).join('\n      ')}`);
  }
}

/* ---- 文件选择入口：抽取真实 onShowFileChooser 方法体，用最小 Android 桩执行 ---- */

const chooserMethod = extractMethod(rawJava, 'public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params)');
const chooserBody = chooserMethod ? chooserMethod.slice(chooserMethod.indexOf('{')) : null;
const resolveAcceptTypesMethod = extractMethod(rawJava, 'private ArrayList<String> resolveAcceptTypes(String[] rawTypes)');
const isValidMimeTypeMethod = extractMethod(rawJava, 'private static boolean isValidMimeType(String value)');

test('文件选择入口可抽取真实方法体（onShowFileChooser / resolveAcceptTypes / FileChooserState）', () => {
  assert.ok(chooserBody, '找不到 onShowFileChooser 方法体');
  assert.ok(resolveAcceptTypesMethod, '找不到 resolveAcceptTypes');
  assert.ok(isValidMimeTypeMethod, '找不到 isValidMimeType');
  assert.ok(methods.sameOrigin && methods.FileChooserState, '缺少 sameOrigin 或 FileChooserState');
});

if (chooserBody && resolveAcceptTypesMethod && isValidMimeTypeMethod && methods.sameOrigin && methods.FileChooserState) {
  const outDir = path.join(ARTIFACTS, `android-file-chooser-${Date.now()}-${crypto.randomUUID()}`);
  fs.mkdirSync(outDir, { recursive: true });

  // 只桩 Android 平台类型；onShowFileChooser 的方法体本身是产品源码原样抽出来的。
  const stubs = {
    'android/content/Context.java': 'package android.content;\npublic class Context {}\n',
    'android/app/Activity.java': 'package android.app;\npublic class Activity extends android.content.Context {}\n',
    'android/net/Uri.java': 'package android.net;\npublic class Uri {}\n',
    'android/webkit/ValueCallback.java': 'package android.webkit;\npublic interface ValueCallback<T> {\n    void onReceiveValue(T value);\n}\n',
    'android/webkit/WebView.java': 'package android.webkit;\npublic class WebView {\n    public String url = "";\n    public String getUrl() { return url; }\n}\n',
    'android/webkit/WebChromeClient.java': 'package android.webkit;\npublic class WebChromeClient {\n    public static class FileChooserParams {\n        public String[] acceptTypes;\n        public String[] getAcceptTypes() { return acceptTypes; }\n    }\n}\n',
    'android/webkit/MimeTypeMap.java': 'package android.webkit;\npublic class MimeTypeMap {\n    private static final MimeTypeMap INSTANCE = new MimeTypeMap();\n    public static MimeTypeMap getSingleton() { return INSTANCE; }\n    public String getMimeTypeFromExtension(String ext) {\n        if (ext == null) return null;\n        switch (ext) {\n            case "jpg":\n            case "jpeg": return "image/jpeg";\n            case "png": return "image/png";\n            case "pdf": return "application/pdf";\n            case "txt": return "text/plain";\n            default: return null;\n        }\n    }\n}\n',
    'android/widget/Toast.java': 'package android.widget;\npublic class Toast {\n    public static final int LENGTH_LONG = 1;\n    public static int shown;\n    public static Toast makeText(android.content.Context context, CharSequence text, int duration) { return new Toast(); }\n    public void show() { shown += 1; }\n}\n',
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
    'import android.net.Uri;',
    'import android.webkit.ValueCallback;',
    'import android.webkit.WebChromeClient;',
    'import android.webkit.WebView;',
    'import android.webkit.MimeTypeMap;',
    'import android.widget.Toast;',
    'import java.util.ArrayList;',
    'import java.util.Locale;',
    'import java.net.URI;',
    '',
    'public class MainActivity extends Activity {',
    '    private ValueCallback<Uri[]> fileCallback;',
    '    private final FileChooserState fileChooserState = new FileChooserState();',
    '    private ArrayList<String> pendingAcceptTypes;',
    '    private Uri cameraUri;',
    '    private boolean errorPageShown;',
    '    private String startUrl = "http://app.test:24000/";',
    '',
    '    static int launchCalls;',
    '    static int confirmCalls;',
    '    static String launchedTypes = "";',
    '',
    '    private void launchFileChooser(WebChromeClient.FileChooserParams params, ArrayList<String> acceptedTypes) {',
    '        launchCalls += 1;',
    '        launchedTypes = acceptedTypes == null ? "<null>" : String.join(",", acceptedTypes);',
    '    }',
    '',
    '    // 确认层若被加回来，这个记录桩就会被调到，用例随之变红。',
    '    private void showFileChooserConfirmation(WebChromeClient.FileChooserParams params, ArrayList<String> acceptedTypes) {',
    '        confirmCalls += 1;',
    '    }',
    '',
    methods.FileChooserState,
    methods.isSafeHttpUrl,
    methods.sameOrigin,
    resolveAcceptTypesMethod,
    isValidMimeTypeMethod,
    '',
    '    boolean onShow(WebView view, ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) ' + chooserBody,
    '',
    '    static final class ProbeCallback implements ValueCallback<Uri[]> {',
    '        int calls;',
    '        Uri[] value;',
    '        public void onReceiveValue(Uri[] result) { calls += 1; value = result; }',
    '    }',
    '',
    '    static void reset() { launchCalls = 0; confirmCalls = 0; launchedTypes = ""; Toast.shown = 0; }',
    '',
    '    static String scenario(String url, boolean errorPage, boolean busy, String[] accept, boolean nullCallback) {',
    '        reset();',
    '        MainActivity p = new MainActivity();',
    '        p.errorPageShown = errorPage;',
    '        WebView view = new WebView();',
    '        view.url = url;',
    '        if (busy) p.fileCallback = new ProbeCallback();',
    '        ProbeCallback cb = nullCallback ? null : new ProbeCallback();',
    '        WebChromeClient.FileChooserParams params = new WebChromeClient.FileChooserParams();',
    '        params.acceptTypes = accept;',
    '        boolean ret = p.onShow(view, cb, params);',
    '        return "ret=" + ret',
    '                + ";launch=" + launchCalls',
    '                + ";launchTypes=" + launchedTypes',
    '                + ";confirm=" + confirmCalls',
    '                + ";toasts=" + Toast.shown',
    '                + ";cbCalls=" + (cb == null ? "n/a" : String.valueOf(cb.calls))',
    '                + ";cbNullResult=" + (cb == null ? "n/a" : String.valueOf(cb.value == null))',
    '                + ";fileCbSet=" + (p.fileCallback != null)',
    '                + ";pending=" + (p.pendingAcceptTypes == null ? "<null>" : (p.pendingAcceptTypes.isEmpty() ? "<empty>" : String.join(",", p.pendingAcceptTypes)))',
    '                + ";stateBusy=" + p.fileChooserState.isBusy();',
    '    }',
    '',
    '    public static void main(String[] args) {',
    '        System.out.println("ok|" + scenario("http://app.test:24000/chat", false, false, new String[]{"image/*"}, false));',
    '        System.out.println("ok-wildcard|" + scenario("http://app.test:24000/chat", false, false, new String[]{"*/*"}, false));',
    '        System.out.println("ok-noaccept|" + scenario("http://app.test:24000/chat", false, false, null, false));',
    '        System.out.println("foreign|" + scenario("http://evil.test/", false, false, new String[]{"image/*"}, false));',
    '        System.out.println("errorpage|" + scenario("http://app.test:24000/chat", true, false, new String[]{"image/*"}, false));',
    '        System.out.println("badtypes|" + scenario("http://app.test:24000/chat", false, false, new String[]{"not-a-mime"}, false));',
    '        System.out.println("busy|" + scenario("http://app.test:24000/chat", false, true, new String[]{"image/*"}, false));',
    '        System.out.println("nullcb|" + scenario("http://app.test:24000/chat", false, false, new String[]{"image/*"}, true));',
    '    }',
    '}',
    '',
  ].join('\n');

  const srcFile = path.join(outDir, 'MainActivity.java');
  fs.writeFileSync(srcFile, probe, 'utf8');

  // 期望值：合法请求必须「直接启动」，confirm 必须是 0；拒绝路径保持原语义。
  const expected = {
    ok: 'ret=true;launch=1;launchTypes=image/*;confirm=0;toasts=0;cbCalls=0;cbNullResult=true;fileCbSet=true;pending=image/*;stateBusy=true',
    'ok-wildcard': 'ret=true;launch=1;launchTypes=*/*;confirm=0;toasts=0;cbCalls=0;cbNullResult=true;fileCbSet=true;pending=*/*;stateBusy=true',
    'ok-noaccept': 'ret=true;launch=1;launchTypes=;confirm=0;toasts=0;cbCalls=0;cbNullResult=true;fileCbSet=true;pending=<empty>;stateBusy=true',
    foreign: 'ret=true;launch=0;launchTypes=;confirm=0;toasts=1;cbCalls=1;cbNullResult=true;fileCbSet=false;pending=<null>;stateBusy=false',
    errorpage: 'ret=true;launch=0;launchTypes=;confirm=0;toasts=1;cbCalls=1;cbNullResult=true;fileCbSet=false;pending=<null>;stateBusy=false',
    badtypes: 'ret=true;launch=0;launchTypes=;confirm=0;toasts=1;cbCalls=1;cbNullResult=true;fileCbSet=false;pending=<null>;stateBusy=false',
    busy: 'ret=true;launch=0;launchTypes=;confirm=0;toasts=0;cbCalls=1;cbNullResult=true;fileCbSet=true;pending=<null>;stateBusy=false',
    nullcb: 'ret=true;launch=0;launchTypes=;confirm=0;toasts=0;cbCalls=n/a;cbNullResult=n/a;fileCbSet=false;pending=<null>;stateBusy=false',
  };

  try {
    execFileSync('javac', ['--release', '17', '-encoding', 'UTF-8', '-d', outDir, srcFile, ...stubFiles], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    });
    const stdout = execFileSync('java', ['-cp', outDir, 'MainActivity'], { encoding: 'utf8', timeout: 120000 });
    const got = new Map(stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const at = line.indexOf('|');
      return [line.slice(0, at), line.slice(at + 1)];
    }));
    for (const [name, want] of Object.entries(expected)) {
      test(`JVM 文件选择入口 ${name}：行为不变且不经过应用内确认`, () => {
        assert.equal(got.get(name), want);
      });
    }
    console.log(`文件选择入口探针产物保留在：${outDir}`);
  } catch (err) {
    failures += 1;
    const detail = String(err.stderr || err.stdout || err.message || err);
    console.log(`FAIL  javac/java 文件选择入口探针\n      ${detail.split('\n').slice(0, 16).join('\n      ')}`);
  }
}

/* 存相册：只支持分区存储（Android 10+），不申请任何存储权限。
 *
 * 为什么就这几条断言：目标设备是 Android 13，pre-Q 那条 insertImage 路径本机无法验证，
 * 已整条删掉；能钉住的就是「它不会回来」和「没偷偷要权限」。
 */
const saveImageHandler = extractMethod(java, 'private void handleSaveImage(WebMessagePort port, JSONObject msg)');
const mediaWrite = extractMethod(java, 'private String writeImageToMediaStore(String dataUrl, String filename)');
const manifestText = fs.readFileSync(MANIFEST_SRC, 'utf8');

test('存相册只用分区存储：源码里不再出现 MediaStore.Images.Media.insertImage', () => {
  assert.ok(saveImageHandler, '找不到 handleSaveImage()');
  assert.ok(mediaWrite, '找不到 writeImageToMediaStore()');
  assert.doesNotMatch(java, /MediaStore\.Images\.Media\.insertImage[\s\S]{0,40}/, 'pre-Q 的 insertImage 路径应该已删除');
  assert.doesNotMatch(java, /FileOutputStream/, '只为 pre-Q 存在的那条写临时文件路径应该也一起删了');
});

test('低版本（SDK < 29）直接回一句人话，不去试写相册', () => {
  assert.match(saveImageHandler, /SDK_INT\s*<\s*Build\.VERSION_CODES\.Q/);
  assert.match(saveImageHandler, /replySaveImage\(replyPort, id, false, null, "需要 Android 10 及以上"\)/);
  // 先判版本再开线程：低版本不该为一张存不进去的图去解码几 MB 的 base64
  const gateAt = saveImageHandler.indexOf('VERSION_CODES.Q');
  const threadAt = saveImageHandler.indexOf('new Thread(');
  assert.ok(gateAt >= 0 && threadAt > gateAt, '版本门应该在启动写盘线程之前');
});

test('分区存储细节：IS_PENDING 先 1 后 0，落在 Pictures/Hana', () => {
  assert.match(mediaWrite, /MediaStore\.Images\.Media\.RELATIVE_PATH/);
  assert.match(mediaWrite, /IS_PENDING, 1/);
  assert.match(mediaWrite, /IS_PENDING, 0/);
  assert.ok(mediaWrite.indexOf('IS_PENDING, 1') < mediaWrite.indexOf('IS_PENDING, 0'), '先置 PENDING 再清');
});

test('不申请任何存储权限（写相册靠分区存储）', () => {
  assert.doesNotMatch(manifestText, /WRITE_EXTERNAL_STORAGE|READ_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE/);
});

test('网络信任边界：只信任系统 CA，不带任何私有证书或 IP 白名单', () => {
  assert.match(manifestText, /android:networkSecurityConfig="@xml\/network_security_config"/);
  const nscPath = fileURLToPath(new URL('../android/res/xml/network_security_config.xml', import.meta.url));
  const nscXml = fs.readFileSync(nscPath, 'utf8');

  const baseMatch = nscXml.match(/<base-config\b[\s\S]*?<\/base-config>/);
  assert.ok(baseMatch, '必须显式声明 <base-config>');
  assert.match(baseMatch[0], /<certificates\s+src="system"\s*\/>/);
  assert.doesNotMatch(baseMatch[0], /@raw|src="user"/, '<base-config> 绝不能信任用户或私有证书');

  // 公开版不放大任何一个域名/IP 的信任面：证书由用户自己的反代负责，App 只认系统 CA。
  assert.doesNotMatch(nscXml, /<domain-config\b/, '公开版不该出现 <domain-config>');
  assert.doesNotMatch(nscXml, /<pin-set\b/, '不做公钥固定：服务端证书一轮换就把 App 锁死在外面');
  assert.doesNotMatch(nscXml, /@raw|src="user"/, '不得引用仓库内的私有证书');
  assert.doesNotMatch(nscXml, /\b\d{1,3}(?:\.\d{1,3}){3}\b/, '不得把任何 IPv4 字面量写进网络安全配置');

  // 证书只能由用户自备：仓库里连目录都不该有，有目录也不许出现证书后缀。
  const rawDir = fileURLToPath(new URL('../android/res/raw', import.meta.url));
  if (fs.existsSync(rawDir)) {
    const found = fs.readdirSync(rawDir).filter((name) => /\.(pem|crt|cer|der)$/i.test(name));
    assert.deepEqual(found, [], `android/res/raw 不该随仓库分发任何证书文件：${found.join(', ')}`);
  }
});

/* 麦克风权限与语音通话（0.9.19）。
 *
 * 这两个边界都只能在真机上得出最终结论（系统权限框、前台服务类型、硬件 AEC），
 * 所以这里钉的是「源码里那几道门没有消失」：同源两道、资源白名单一道、
 * 前台服务的三参 startForeground 与 try/catch 降级、唤醒锁的硬超时与 onDestroy 的还原顺序。
 */
const permissionRequest = extractMethod(java, 'public void onPermissionRequest(PermissionRequest request)');
const webPermissionGate = extractMethod(java, 'private void handleWebPermissionRequest(PermissionRequest request)');
const trustedCapture = extractMethod(java, 'private boolean isTrustedAudioCaptureRequest(PermissionRequest request)');
const grantPermission = extractMethod(java, 'private void grantWebPermission(PermissionRequest request)');
const micResult = extractMethod(java, 'private void handleRecordAudioResult(int[] grantResults)');
const voiceService = stripComments(fs.readFileSync(VOICE_SERVICE_SRC, 'utf8'));

test('getUserMedia 走 onPermissionRequest 的四道检查', () => {
  assert.ok(permissionRequest, '缺少 WebChromeClient.onPermissionRequest：没它的话页面永远拿不到麦克风');
  assert.match(permissionRequest, /handleWebPermissionRequest\s*\(\s*request\s*\)/, '权限请求必须交给统一的四道检查');
  assert.ok(webPermissionGate, '找不到 handleWebPermissionRequest()');
  assert.ok(trustedCapture, '找不到 isTrustedAudioCaptureRequest()');
  assert.match(trustedCapture, /request\s*==\s*null\s*\|\|\s*errorPageShown/, '错误页上不开麦');
  assert.match(trustedCapture, /sameOrigin\s*\(\s*current\.getUrl\(\)\s*,\s*startUrl\s*\)/, '顶层页面必须与配置地址严格同源');
  assert.match(trustedCapture, /request\.getOrigin\s*\(\s*\)/, '要读发起帧的 origin');
  assert.match(trustedCapture, /sameOrigin\s*\(\s*origin\.toString\(\)\s*,\s*startUrl\s*\)/, '发起帧（卡片 iframe）也必须同源');
  assert.match(trustedCapture, /getResources\s*\(\s*\)/, '要读请求的资源列表');
  assert.match(trustedCapture, /!PermissionRequest\.RESOURCE_AUDIO_CAPTURE\.equals\s*\(\s*resource\s*\)\)\s*return false;/, '只放行录音，其余资源全拒');
  // 未通过检查的那一支必须是真的 deny，而且排在授权分支之前
  const denyAt = webPermissionGate.indexOf('denyWebPermission(request)');
  const grantAt = webPermissionGate.indexOf('grantWebPermission(request)');
  assert.ok(denyAt >= 0, '不信任的请求必须 deny()');
  assert.ok(grantAt > denyAt, '先拒后授：deny 分支必须在 grant 分支之前');
});

test('只授 RESOURCE_AUDIO_CAPTURE：视频 / 相机 / DRM 一律不出现', () => {
  assert.ok(grantPermission, '找不到 grantWebPermission()');
  assert.match(
    grantPermission,
    /grant\s*\(\s*new\s+String\[\]\{\s*PermissionRequest\.RESOURCE_AUDIO_CAPTURE\s*\}\s*\)/,
    'grant 只能带音频采集这一个资源',
  );
  assert.doesNotMatch(java, /RESOURCE_(VIDEO_CAPTURE|VIDEO_SHARE|PROTECTED_MEDIA_ID|MIDI_SYSEX)/, '壳里不得出现音频以外的 WebView 资源');
});

test('未授权时单飞暂存，系统回调后按此刻来源复核', () => {
  assert.match(java, /REQ_RECORD_AUDIO\s*=\s*0x6205/, '录音权限请求码应为 0x6205');
  assert.match(webPermissionGate, /denyPendingWebPermission\s*\(\s*\)/, '新请求到来时先把旧的拒掉（单飞）');
  assert.match(webPermissionGate, /pendingWebPermissionRequest\s*=\s*request/);
  assert.match(
    webPermissionGate,
    /requestPermissions\s*\(\s*new\s+String\[\]\{\s*Manifest\.permission\.RECORD_AUDIO\s*\}\s*,\s*REQ_RECORD_AUDIO\s*\)/,
    '必须先弽系统录音权限框',
  );
  const result = extractMethod(java, 'public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults)');
  assert.ok(result, '找不到 onRequestPermissionsResult');
  assert.match(result, /requestCode\s*==\s*REQ_RECORD_AUDIO/, '录音权限的结论必须单独分流，不能和通知权限串用');
  assert.match(result, /handleRecordAudioResult\s*\(\s*grantResults\s*\)/);
  assert.ok(micResult, '找不到 handleRecordAudioResult()');
  assert.match(micResult, /sameOrigin\s*\(\s*current\.getUrl\(\)\s*,\s*startUrl\s*\)/, '授权后仍要复核顶层来源（弹框期间可能已导航走）');
  assert.match(micResult, /denyWebPermission\s*\(\s*pending\s*\)/, '来源不符就拒');
  assert.match(micResult, /replyMicPermission\s*\(\s*micPort\s*,\s*micId\s*,/, '桥上的等待项也要一并回执');
});

test('麦克风权限回执与通知权限的回执字段完全分开', () => {
  assert.match(java, /"micPermission"/, '回执 reply 必须是 micPermission');
  assert.match(java, /private WebMessagePort micPermissionPort/, '要有独立的等待端口字段');
  assert.match(java, /private String micPermissionRequestId/, '要有独立的请求 id 字段');
  const reset = extractMethod(java, 'private void resetNativeBridge()');
  assert.ok(reset, '找不到 resetNativeBridge');
  assert.match(reset, /micPermissionPort\s*=\s*null/, '桥重置时麦克风等待项也要清');
  assert.match(reset, /micPermissionRequestId\s*=\s*null/);
});

test('voiceCallStart 先验 RECORD_AUDIO 再起前台服务（防 Android 14+ SecurityException）', () => {
  const start = extractMethod(java, 'private void handleVoiceCallStart(JSONObject msg)');
  assert.ok(start, '找不到 handleVoiceCallStart()');
  assert.match(
    start,
    /checkSelfPermission\s*\(\s*Manifest\.permission\.RECORD_AUDIO\s*\)\s*!=\s*PackageManager\.PERMISSION_GRANTED/,
    '未授权就要拒绝启动',
  );
  assert.ok(start.indexOf('startVoiceCallService()') > start.indexOf('PERMISSION_GRANTED'), '权限核验必须在启动之前');
  const route = extractMethod(java, 'static String normalizeVoiceCallRoute(String raw)');
  assert.ok(route, '找不到 normalizeVoiceCallRoute()');
  assert.match(route, /VoiceCallService\.ROUTE_SPEAKER/);
  assert.match(route, /VoiceCallService\.ROUTE_EARPIECE/);
});

test('通知栏挂断经 onNewIntent 回到页面，音频焦点也转给页面', () => {
  const newIntent = extractMethod(java, 'protected void onNewIntent(Intent intent)');
  assert.ok(newIntent, '找不到 onNewIntent');
  assert.match(newIntent, /VoiceCallService\.ACTION_HANGUP_VOICE_CALL/, '要认杂通知栏的挂断动作');
  assert.match(newIntent, /handleVoiceCallHangup\s*\(\s*\)/);
  const hangup = extractMethod(java, 'private void handleVoiceCallHangup()');
  assert.ok(hangup, '找不到 handleVoiceCallHangup()');
  assert.match(hangup, /"voiceCallHangup"/);
  assert.match(hangup, /stopVoiceCallService\s*\(\s*\)/, '无桥时兵底直接停服务');
  const focus = extractMethod(java, 'private void postVoiceCallAudioFocusLost(boolean permanent)');
  assert.ok(focus, '找不到 postVoiceCallAudioFocusLost()');
  assert.match(focus, /"voiceCallAudioFocusLost"/);
  assert.match(focus, /payload\.put\s*\(\s*"permanent"\s*,\s*permanent\s*\)/);
});

test('切后台不冻音频：onPause 不 pause WebView，只交还屏幕常亮', () => {
  const pause = extractMethod(java, 'protected void onPause()');
  assert.ok(pause, '找不到 onPause');
  assert.doesNotMatch(pause, /pauseTimers|resumeTimers|web\.onPause\s*\(/, '通话中不得让 WebView 停下：采集、播放、WS 心跳全靠它');
  assert.match(pause, /applyKeepScreenOn\s*\(\s*false\s*\)/, 'onPause 仍要无条件交还常亮（允许熄屏）');
});

test('两处原生源码都没有 addJavascriptInterface', () => {
  assert.doesNotMatch(java, /addJavascriptInterface\s*\(/);
  assert.doesNotMatch(voiceService, /addJavascriptInterface\s*\(/);
});

test('通话服务：独立通道 / 通知 ID / 常驻计时与挂断动作', () => {
  assert.match(voiceService, /CHANNEL_ID_CALL\s*=\s*"hana_voice_call"/);
  assert.match(voiceService, /NOTIFICATION_ID_CALL\s*=\s*0x48414E43/, '通知 ID 要与完成通知 0x48414E41 / 保活 0x48414E42 错开');
  assert.match(voiceService, /setOngoing\s*\(\s*true\s*\)/);
  assert.match(voiceService, /setCategory\s*\(\s*Notification\.CATEGORY_CALL\s*\)/);
  assert.match(voiceService, /setUsesChronometer\s*\(\s*true\s*\)/);
  assert.match(voiceService, /"正在与 "\s*\+\s*agentName\s*\+\s*" 通话"/, '标题应为「正在与 {agentName} 通话」');
  assert.match(voiceService, /"点击回到通话界面"/);
  assert.match(voiceService, /REQUEST_CODE_OPEN\s*=\s*2;/);
  assert.match(voiceService, /REQUEST_CODE_HANGUP\s*=\s*3;/);
  assert.match(voiceService, /Intent\.FLAG_ACTIVITY_SINGLE_TOP/);
  assert.match(voiceService, /ACTION_HANGUP_VOICE_CALL/);
  assert.match(voiceService, /"挂断"/);
});

test('通话服务：API 29+ 三参 startForeground(MICROPHONE)，全局 try/catch 降级', () => {
  assert.match(voiceService, /Build\.VERSION\.SDK_INT\s*>=\s*Build\.VERSION_CODES\.Q/);
  assert.match(
    voiceService,
    /startForeground\s*\(\s*NOTIFICATION_ID_CALL\s*,\s*notification\s*,\s*ServiceInfo\.FOREGROUND_SERVICE_TYPE_MICROPHONE\s*\)/,
    'API 29+ 必须三参声明 microphone 类型',
  );
  assert.match(voiceService, /startForeground\s*\(\s*NOTIFICATION_ID_CALL\s*,\s*notification\s*\)/, 'API 26–28 走两参版');
  const threeArgAt = voiceService.indexOf('FOREGROUND_SERVICE_TYPE_MICROPHONE');
  const qAt = voiceService.indexOf('VERSION_CODES.Q');
  assert.ok(qAt >= 0 && threeArgAt > qAt, '三参版必须在版本判断之内');
  const guard = voiceService.slice(threeArgAt, threeArgAt + 500);
  assert.match(guard, /catch\s*\(\s*Throwable\s+\w+\s*\)/, 'startForeground 必须被 try/catch(Throwable) 包住');
  assert.match(guard, /stopSelf\s*\(\s*\)/, '被拒时只能自己退场，不能带崩主进程');
});

test('通话服务：音频焦点 LOSS / LOSS_TRANSIENT 上报，并使用通话语境模式', () => {
  assert.match(voiceService, /new AudioFocusRequest\.Builder\s*\(\s*AudioManager\.AUDIOFOCUS_GAIN_TRANSIENT\s*\)/);
  assert.match(voiceService, /AudioAttributes\.USAGE_VOICE_COMMUNICATION/);
  assert.match(voiceService, /AudioAttributes\.CONTENT_TYPE_SPEECH/);
  assert.match(voiceService, /case AudioManager\.AUDIOFOCUS_LOSS:/);
  assert.match(voiceService, /case AudioManager\.AUDIOFOCUS_LOSS_TRANSIENT:/);
  assert.match(voiceService, /notifyFocusLost\s*\(\s*true\s*\)/);
  assert.match(voiceService, /notifyFocusLost\s*\(\s*false\s*\)/);
  assert.match(voiceService, /setMode\s*\(\s*AudioManager\.MODE_IN_COMMUNICATION\s*\)/, '必须进 IN_COMMUNICATION 才有硬件 AEC');
  assert.match(voiceService, /setMode\s*\(\s*AudioManager\.MODE_NORMAL\s*\)/, '退出时还原音频模式');
});

test('通话服务：外放 / 听筒切换，蓝牙或有线在连时不抢切', () => {
  assert.match(voiceService, /ROUTE_SPEAKER\s*=\s*"speaker"/);
  assert.match(voiceService, /ROUTE_EARPIECE\s*=\s*"earpiece"/);
  assert.match(voiceService, /setSpeakerphoneOn\s*\(\s*wantSpeaker\s*\)/);
  assert.match(voiceService, /TYPE_BLUETOOTH_A2DP/);
  assert.match(voiceService, /TYPE_WIRED_HEADSET/);
  assert.match(voiceService, /wantSpeaker\s*&&\s*isHeadsetConnected\s*\(\s*am\s*\)/, '耳机连着时不得强制外放');
});

test('通话服务：PARTIAL_WAKE_LOCK 硬超时 32 分钟，服务 31 分钟自停', () => {
  assert.match(voiceService, /WAKE_LOCK_MAX_MS\s*=\s*32L\s*\*\s*60L\s*\*\s*1000L/);
  assert.match(voiceService, /SERVICE_MAX_MS\s*=\s*31L\s*\*\s*60L\s*\*\s*1000L/, '兜底应比服务端 30 分钟上限多一分钟');
  assert.match(voiceService, /PowerManager\.PARTIAL_WAKE_LOCK/);
  assert.match(voiceService, /"hana:voice_call"/);
  assert.match(voiceService, /acquire\s*\(\s*WAKE_LOCK_MAX_MS\s*\)/, '唤醒锁必须带硬超时');
  assert.doesNotMatch(voiceService, /\.acquire\s*\(\s*\)/, '不带超时的 acquire() 会把电池耗干');
  assert.match(voiceService, /postDelayed\s*\(\s*expire\s*,\s*SERVICE_MAX_MS\s*\)/);
});

test('通话服务 onDestroy 顺序：停定时器 → 放锁 → 放焦点 → MODE_NORMAL → 收回通知', () => {
  const destroy = extractMethod(voiceService, 'public void onDestroy()');
  assert.ok(destroy, '找不到 VoiceCallService.onDestroy');
  const order = ['removeCallbacks(expire)', 'releaseWakeLock()', 'abandonAudioFocus()', 'restoreAudioMode()', 'STOP_FOREGROUND_REMOVE'];
  const positions = order.map((needle) => destroy.indexOf(needle));
  positions.forEach((pos, i) => assert.ok(pos >= 0, `onDestroy 缺少 ${order[i]}`));
  for (let i = 1; i < positions.length; i += 1) {
    assert.ok(positions[i] > positions[i - 1], `${order[i]} 必须在 ${order[i - 1]} 之后`);
  }
  assert.match(voiceService, /private void restoreAudioMode\(\)[\s\S]{0,400}setMode\s*\(\s*AudioManager\.MODE_NORMAL\s*\)/);
});

test('manifest：版本 ≥ 0.9.19 且与 package.json 一致、四项新权限与不导出的 microphone 前台服务', () => {
  const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  const codeMatch = manifestText.match(/android:versionCode="(\d+)"/);
  assert.ok(codeMatch && Number(codeMatch[1]) >= 919, 'versionCode 必须 >= 919');
  assert.ok(manifestText.includes(`android:versionName="${pkg.version}"`), `versionName 必须与 package.json (${pkg.version}) 一致`);
  for (const perm of ['RECORD_AUDIO', 'MODIFY_AUDIO_SETTINGS', 'FOREGROUND_SERVICE_MICROPHONE', 'WAKE_LOCK']) {
    assert.match(
      manifestText,
      new RegExp(`<uses-permission android:name="android\\.permission\\.${perm}" />`),
      `缺少权限 ${perm}`,
    );
  }
  const serviceMatch = manifestText.match(/<service\b[^>]*android:name="\.VoiceCallService"[^>]*\/>/);
  assert.ok(serviceMatch, 'manifest 里必须注册 .VoiceCallService');
  assert.match(serviceMatch[0], /android:exported="false"/, '服务不得导出');
  assert.match(serviceMatch[0], /android:foregroundServiceType="microphone"/, '类型必须是 microphone');
  assert.match(
    manifestText,
    /android:name="\.TurnWatchService"[\s\S]{0,400}foregroundServiceType="specialUse"/,
    'TurnWatchService 的声明保持不变',
  );
  assert.match(manifestText, /android:allowBackup="false"/, 'allowBackup 保持 false');
});

if (failures > 0) {
  console.log(`\n${failures} TESTS FAILED`);
  process.exit(1);
}
console.log('\nALL PASS');