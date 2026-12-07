/* Windows PowerShell 5.1 开箱兼容回归。
 *
 * 背景：Windows 自带的 PowerShell 5.1（powershell.exe）和 PowerShell 7（pwsh.exe）不是同一门语言。
 * 实测仓库里有三类写法会让 5.1 直接崩：
 *
 * 1. 中文 .ps1 文件不带 UTF-8 BOM —— 5.1 按系统 ANSI 代码页（简中机器是 GBK）解码源文件，
 *    中文注释和字符串变成乱码字节，某些字节会吃掉引号边界，报出来的是
 *    "Array index expression is missing" / "The string is missing the terminator" 这类
 *    和真实位置完全无关的语法错误。7 默认按 UTF-8 读，所以作者本机永远看不到。
 * 2. `?.`（空条件运算符）和 `??`（空合并运算符）—— 7 专属语法，5.1 在解析阶段就拒绝。
 * 3. `-Encoding utf8NoBOM` —— 7 的 Set-Content 参数值，5.1 报参数无法绑定。
 *
 * 这个测试同时钉住「文件带 BOM」「源码没有 7 专属写法」，并在 Windows 上真的把几个入口
 * 交给 powershell.exe 5.1 跑一遍。静态检查能挡住大部分问题，但挡不住「语法合法、运行到
 * 某一行才炸」的情况（例如只在 -CheckOnly 之外的分支里）。
 *
 * 运行层需要能在本机执行 .ps1：执行策略为 Restricted / AllSigned 时只做语法解析并打 SKIP，
 * 不把「机器策略不允许跑脚本」当成「脚本不兼容」。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const IS_WIN = process.platform === 'win32';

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

function skip(name, why) {
  console.log(`SKIP  ${name}\n      ${why}`);
}

/** 仓库里全部 .ps1。优先问 git（与「入库脚本」这个口径一致）；git 不可用时退化为递归扫描。 */
function listPs1() {
  const out = spawnSync('git', ['ls-files', '*.ps1'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  if (out.status === 0 && typeof out.stdout === 'string') {
    const list = out.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (list.length) return list;
  }
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.hana') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ps1')) found.push(path.relative(ROOT, full).split(path.sep).join('/'));
    }
  };
  walk(ROOT);
  return found;
}

/**
 * 去掉注释与字符串字面量，只留代码骨架。
 *
 * 断言「源码里不许出现 ?. / ??」时不能连着字符串和注释一起查：正则 `'\?\.'`、
 * 说明文字里的「`?.`」都会误报，而那些位置本来就不参与解析。
 * here-string（@" ... "@ / @' ... '@）在这里按普通字符串处理，够用。
 */
function codeOnly(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === '<' && n === '#') {
      i += 2;
      while (i < text.length && !(text[i] === '#' && text[i + 1] === '>')) i += 1;
      i += 2;
      continue;
    }
    if (c === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '@' && (n === '"' || n === "'")) {
      const quote = n;
      const closer = `${quote}@`;
      i += 2;
      while (i < text.length && !(text[i] === quote && text[i + 1] === '@')) i += 1;
      i += closer.length;
      out += ' ';
      continue;
    }
    if (c === "'") {
      i += 1;
      while (i < text.length) {
        if (text[i] === "'" && text[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (text[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    if (c === '"') {
      i += 1;
      while (i < text.length) {
        if (text[i] === '`') {
          i += 2;
          continue;
        }
        if (text[i] === '"' && text[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      out += '""';
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** PS7 专属写法：解析阶段就会被 5.1 拒绝，属于「整份脚本报废」级别。 */
const PS7_ONLY = [
  { name: '空条件运算符 ?.', re: /\?\./, hint: '改成先取到变量再判空：$cmd = Get-Command x -EA SilentlyContinue; $v = if ($cmd) { $cmd.Source } else { $null }' },
  { name: '空合并运算符 ?? / ??=', re: /\?\?/, hint: '用 if / else 显式赋值' },
  { name: 'Set-Content -Encoding utf8NoBOM', re: /-Encoding\s+utf8NoBOM\b/i, hint: '改用 [System.IO.File]::WriteAllText($p, $s, (New-Object System.Text.UTF8Encoding($false)))' },
  { name: 'ForEach-Object -Parallel', re: /-Parallel\b/i, hint: 'PS5.1 没有 -Parallel，改用 jobs 或串行' },
  { name: '三元运算符 ? :', re: /\$[A-Za-z_][\w.\[\]]*\s*\?\s*[^?\s]/, hint: '改用 if / else' },
];

const ps1Files = listPs1();

t('仓库里能找到 .ps1 脚本', () => {
  assert.ok(ps1Files.length >= 11, `只找到 ${ps1Files.length} 个 .ps1，仓库至少应有 11 个`);
});

t('每个 .ps1 都以 UTF-8 BOM 开头（5.1 才不会按 GBK 解码中文）', () => {
  const missing = [];
  for (const rel of ps1Files) {
    const full = path.join(ROOT, rel);
    const head = fs.readFileSync(full).subarray(0, 3);
    if (!head.equals(UTF8_BOM)) missing.push(rel);
  }
  assert.deepEqual(
    missing,
    [],
    `以下脚本缺少 UTF-8 BOM，PowerShell 5.1 会把中文按系统代码页解码并报出无关的语法错误：\n      ${missing.join('\n      ')}`,
  );
});

t('源码不含 PowerShell 7 专属写法', () => {
  const hits = [];
  for (const rel of ps1Files) {
    const code = codeOnly(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    for (const rule of PS7_ONLY) {
      if (rule.re.test(code)) hits.push(`${rel}: ${rule.name} —— ${rule.hint}`);
    }
  }
  assert.deepEqual(hits, [], `发现 5.1 会在解析阶段就拒绝的写法：\n      ${hits.join('\n      ')}`);
});

/** 跑一次 powershell.exe，返回 { status, stdout, stderr }；超时按失败处理。 */
function ps51(args, opts = {}) {
  const run = spawnSync('powershell.exe', args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: opts.timeout ?? 45_000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '', error: run.error };
}

/** 解析 KEY=VALUE 行，供 -Command 批量取数。 */
function keyValues(stdout) {
  const map = {};
  for (const line of stdout.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) map[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return map;
}

/**
 * 本机能不能执行 .ps1。
 *
 * 不问 Get-ExecutionPolicy：受限环境里 Microsoft.PowerShell.Security 模块可能根本加载不了
 * （实测 HanaAgent 的子进程就是这样，报「找不到 Get-ExecutionPolicy」），那和「策略禁止
 * 运行脚本」是两件事。直接扔一个最小脚本给 -File，跑通就是能跑。
 */
function probeRunnableScript() {
  const probeFile = path.join(os.tmpdir(), `hana-ps51-runnable-${process.pid}.ps1`);
  fs.writeFileSync(probeFile, Buffer.concat([UTF8_BOM, Buffer.from('Write-Output "PS51_RUNNABLE"\n', 'utf8')]));
  try {
    const run = ps51(['-NoProfile', '-File', probeFile], { timeout: 20_000 });
    return run.status === 0 && /PS51_RUNNABLE/.test(run.stdout);
  } finally {
    fs.rmSync(probeFile, { force: true });
  }
}

if (!IS_WIN) {
  skip('powershell.exe 5.1 语法与实跑验证', '非 Windows 平台没有 Windows PowerShell 5.1');
} else {
  const probe = spawnSync('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  const major = Number((probe.stdout ?? '').trim());

  if (probe.status !== 0 || major !== 5) {
    skip(
      'powershell.exe 5.1 语法与实跑验证',
      `powershell.exe 不是 5.x（退出码 ${probe.status}，主版本 ${probe.stdout?.trim() || '空'}）；这台机器没有 5.1 可验`,
    );
  } else {
    const quoted = ps1Files.map((rel) => `'${path.join(ROOT, rel).replace(/'/g, "''")}'`).join(',');
    const script = [
      '$ErrorActionPreference = "Continue"',
      `$files = @(${quoted})`,
      'foreach ($f in $files) {',
      '  $errs = $null; $tokens = $null',
      '  [System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$errs) | Out-Null',
      '  "PARSE=" + [System.IO.Path]::GetFileName($f) + "|" + $errs.Count',
      '  foreach ($e in $errs) { "  ERR=" + $e.Extent.StartLineNumber + "|" + $e.Message }',
      '}',
      // 顺带验一次「无 BOM 落盘」这条替代写法本身是干净的：产出的 .cmd 不能被 cmd.exe 读到假命令。
      '$probe = Join-Path $env:TEMP ("hana-ps51-bom-" + [Guid]::NewGuid().ToString("N") + ".cmd")',
      '[System.IO.File]::WriteAllText($probe, "# probe`r`n", (New-Object System.Text.UTF8Encoding($false)))',
      '$bytes = [System.IO.File]::ReadAllBytes($probe)',
      'Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue',
      '"BOM3=" + ($bytes[0..2] -join ",")',
    ].join('\n');

    // 用 -EncodedCommand（Base64/UTF-16LE）传脚本：多行内容、中文、单引号都不用经过 Windows
    // 命令行解析，也就不会出现「参数被截断在第一个引号」这种只在某些机器上复现的诡异失败。
    const parsed = ps51(['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
    assert.equal(parsed.error?.code, undefined, `powershell.exe 启动失败：${parsed.error?.message}`);
    const kv = keyValues(parsed.stdout);

    t('PowerShell 5.1 能零错误解析全部 .ps1', () => {
      const failures = Object.entries(kv)
        .filter(([key]) => key.startsWith('PARSE='))
        .map(([key, value]) => ({ file: key.slice('PARSE='.length), count: Number(value) }))
        .filter((item) => item.count > 0);
      const errLines = parsed.stdout.split(/\r?\n/).filter((l) => l.includes('ERR='));
      assert.deepEqual(
        failures,
        [],
        `5.1 解析失败：${failures.map((f) => `${f.file}(${f.count})`).join(', ')}\n${errLines.join('\n')}`,
      );
    });

    t('无 BOM 写入的 .cmd 首字节不是 UTF-8 BOM', () => {
      const got = kv.BOM3;
      assert.ok(got, `探针没有返回 BOM3（stdout=${JSON.stringify(parsed.stdout.slice(0, 200))}）`);
      assert.notEqual(got, '239,187,191', 'WriteAllText + UTF8Encoding($false) 产出了带 BOM 的文件，cmd.exe 会把 BOM 当第一行命令');
      assert.equal(got, '35,32,112', `首 3 字节应为 "#" 空格 "p"（35,32,112），实际 ${got}`);
    });

    const canRunScripts = probeRunnableScript();

    if (!canRunScripts) {
      skip(
        '三个入口在 PowerShell 5.1 下实跑',
        '本机执行策略禁止运行 .ps1（试探脚本没跑通）；这不代表脚本不兼容 5.1',
      );
    } else {
      t('gateway/start.ps1 -CheckOnly 在 5.1 下跑通', () => {
        const run = ps51(['-NoProfile', '-File', path.join(ROOT, 'gateway', 'start.ps1'), '-Mode', 'usb', '-Port', '24099', '-CheckOnly']);
        assert.equal(run.status, 0, `退出码 ${run.status}\n${run.stdout}\n${run.stderr}`);
        // 断言只认 ASCII：5.1 的输出按控制台代码页编码，CI 英文机器上是 CP437，
        // 拿中文串断言会在那边变成乱码而假红。要确认的是「真的跑到了 -CheckOnly 分支」。
        assert.match(run.stdout, /127\.0\.0\.1:24099/, `实际输出没有回显监听地址：\n${run.stdout}`);
      });

      t('scripts/build-apk.ps1 -DryRun 在 5.1 下跑通', () => {
        const run = ps51(['-NoProfile', '-File', path.join(ROOT, 'scripts', 'build-apk.ps1'), '-DryRun']);
        assert.equal(run.status, 0, `退出码 ${run.status}\n${run.stdout}\n${run.stderr}`);
        assert.match(run.stdout, /DryRun/, 'DryRun 应打印将要执行的命令而不是真的构建');
      });

      t('gateway/process-identity.ps1 在 5.1 下可正确识别本项目 supervise 与完整路径', () => {
        const piPath = path.join(ROOT, 'gateway', 'process-identity.ps1').replace(/'/g, "''");
        const repoEsc = ROOT.replace(/'/g, "''");
        const supEsc = path.join(ROOT, 'gateway', 'supervise.cmd').replace(/'/g, "''");
        const probe = [
          `. '${piPath}'`,
          `$eq = Test-GatewayPathEqual '${supEsc}' '${supEsc.toUpperCase()}'`,
          `$rel = Test-GatewayPathEqual 'C:foo\\supervise.cmd' '${supEsc}'`,
          `$cmd = 'cmd.exe /d /c set "HANA_GW_MODE=tunnel" && set "HANA_GW_PORT=24000" && set "HANA_GW_HOST=127.0.0.1" && call "' + '${supEsc}' + '"'`,
          `$info = Get-GatewaySupervisorCommand -CommandLine $cmd -RepoRoot '${repoEsc}'`,
          '"EQ=" + $eq',
          '"REL=" + $rel',
          '"OWNED=" + $info.IsOwned',
          '"MODE=" + $info.Mode',
        ].join('\n');
        const run = ps51(['-NoProfile', '-EncodedCommand', Buffer.from(probe, 'utf16le').toString('base64')]);
        assert.equal(run.status, 0, `退出码 ${run.status}\n${run.stdout}\n${run.stderr}`);
        const res = keyValues(run.stdout);
        assert.equal(res.EQ, 'True', `5.1 下完整路径比较失败：${run.stdout}`);
        assert.equal(res.REL, 'False', `5.1 下盘符相对路径应被拒绝：${run.stdout}`);
        assert.equal(res.OWNED, 'True', `5.1 下 Get-GatewaySupervisorCommand 未认出本项目守护：${run.stdout}`);
        assert.equal(res.MODE, 'tunnel', `5.1 下 Mode 解析异常：${run.stdout}`);
      });

      t('gateway/tunnel.ps1 -CheckOnly 在 5.1 下跑通（临时桩密钥）', () => {
        const tmp = os.tmpdir();
        // keyPath 会被拼进 run.cmd，脚本自己会拒绝含 cmd 元字符的路径；这里提前避开而不是去测它的拒绝逻辑。
        if (/[&|<>^"%\r\n]/.test(tmp)) {
          skip('gateway/tunnel.ps1 -CheckOnly 在 5.1 下跑通', `临时目录路径含 cmd 元字符：${tmp}`);
          return;
        }
        const stub = path.join(tmp, `hana-ps51-stub-${process.pid}.key`);
        fs.writeFileSync(stub, 'stub');
        try {
          const run = ps51([
            '-NoProfile', '-File', path.join(ROOT, 'gateway', 'tunnel.ps1'),
            '-CheckOnly',
            '-Config', path.join(tmp, `hana-ps51-missing-${process.pid}.json`),
            '-VpsHost', '127.0.0.1',
            '-VpsPort', '22',
            '-VpsUser', 'stub',
            '-KeyPath', stub,
            '-RemotePort', '24001',
            '-LocalPort', '24000',
          ]);
          assert.equal(run.status, 0, `退出码 ${run.status}\n${run.stdout}\n${run.stderr}`);
          assert.match(run.stdout, /stub@127\.0\.0\.1:22/, `实际输出没有回显隧道目标：\n${run.stdout}`);
        } finally {
          fs.rmSync(stub, { force: true });
        }
      });
    }
  }
}

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
