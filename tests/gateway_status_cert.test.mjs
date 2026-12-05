/* gateway/status.ps1 离线 X.509 公钥证书到期提醒回归。
 *
 * 全程在临时目录用 .NET CertificateRequest 生成自签名 PEM 证书，
 * 不读取真实 %USERPROFILE%\hana-tunnel，不启动/停止任何网关进程，不发网络请求。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATUS_PS1 = path.join(ROOT, 'gateway', 'status.ps1');
const PS = process.platform === 'win32' ? 'pwsh' : null;

const tests = [];
function t(name, fn) {
  tests.push([name, fn]);
}

function encodePwsh(scriptText) {
  return Buffer.from(scriptText, 'utf16le').toString('base64');
}

function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runStatus(args) {
  const argLiterals = args.map((arg) => {
    if (arg.startsWith('-')) return arg;
    return psSingleQuote(arg);
  });
  const wrapper = [
    '$utf8 = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = $utf8',
    '[Console]::Error.Flush()',
    `$OutputEncoding = $utf8`,
    `& ${psSingleQuote(STATUS_PS1)} ${argLiterals.join(' ')}`,
    'exit $LASTEXITCODE',
  ].join('\n');
  const child = spawnSync(PS, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePwsh(wrapper)], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  return {
    code: child.status,
    out: child.stdout || '',
    err: child.stderr || '',
    text: `${child.stdout || ''}\n${child.stderr || ''}`,
  };
}

function generateTestCerts(dir) {
  const psScript = `
$ErrorActionPreference = 'Stop'
$dir = '${dir.replace(/'/g, "''")}'
$ecdsa = [System.Security.Cryptography.ECDsa]::Create()
try {
  $now = [DateTimeOffset]::UtcNow
  $specs = @(
    @{ Name = 'good.pem';    From = $now.AddDays(-1);  To = $now.AddDays(180) },
    @{ Name = 'soon.pem';    From = $now.AddDays(-1);  To = $now.AddDays(10)  },
    @{ Name = 'expired.pem'; From = $now.AddDays(-10); To = $now.AddDays(-2)  }
  )
  foreach ($item in $specs) {
    $req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
      'CN=127.0.0.1',
      $ecdsa,
      [System.Security.Cryptography.HashAlgorithmName]::SHA256
    )
    $cert = $req.CreateSelfSigned($item.From, $item.To)
    try {
      [System.IO.File]::WriteAllText((Join-Path $dir $item.Name), $cert.ExportCertificatePem(), [System.Text.UTF8Encoding]::new($false))
    } finally {
      $cert.Dispose()
    }
  }
} finally {
  $ecdsa.Dispose()
}
`;
  const res = spawnSync(PS, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePwsh(psScript)], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, `生成临时测试证书失败：\n${res.stdout}\n${res.stderr}`);
}

let tmpDir = null;

t('正常证书（180 天后到期）：status.ps1 显示正常且无到期告警', () => {
  if (!PS) return;
  const res = runStatus(['-CertFile', path.join(tmpDir, 'good.pem')]);
  assert.equal(res.code, 0, res.text);
  assert.match(res.out, /公网证书\s*:\s*正常（剩余/);
  assert.doesNotMatch(res.out, /\[即将到期\]/);
  assert.doesNotMatch(res.out, /\[过期\]/);
});

t('临近到期证书（10 天后到期，阈值 30）：显示 [即将到期] 并给出续签提示', () => {
  if (!PS) return;
  const res = runStatus(['-CertFile', path.join(tmpDir, 'soon.pem'), '-CertWarnDays', '30']);
  assert.equal(res.code, 0, res.text);
  assert.match(res.out, /公网证书\s*:\s*\[即将到期\]/);
  assert.match(res.out, /请尽快按 docs\/ops-current-link\.md 续签/);
});

t('已过期证书：显示 [过期] 与已过期天数并提示续签', () => {
  if (!PS) return;
  const res = runStatus(['-CertFile', path.join(tmpDir, 'expired.pem')]);
  assert.equal(res.code, 0, res.text);
  assert.match(res.out, /公网证书\s*:\s*\[过期\] 已过期/);
  assert.match(res.out, /公网证书已过期/);
});

t('损坏证书或缺失路径：退出码仍为 0（不崩脚本）并标注 [异常]', async () => {
  if (!PS) return;
  const brokenPath = path.join(tmpDir, 'broken.pem');
  await fsp.writeFile(brokenPath, 'NOT-A-VALID-PEM', 'utf8');

  const brokenRes = runStatus(['-CertFile', brokenPath]);
  assert.equal(brokenRes.code, 0, brokenRes.text);
  assert.match(brokenRes.out, /公网证书\s*:\s*\[异常\]/);

  const missingRes = runStatus(['-CertFile', path.join(tmpDir, 'missing.pem')]);
  assert.equal(missingRes.code, 0, missingRes.text);
  assert.match(missingRes.out, /公网证书\s*:\s*\[异常\] 找不到指定证书文件/);
});

t('-NoCertCheck：即使传入过期证书也跳过证书检查输出', () => {
  if (!PS) return;
  const res = runStatus(['-CertFile', path.join(tmpDir, 'expired.pem'), '-NoCertCheck']);
  assert.equal(res.code, 0, res.text);
  assert.doesNotMatch(res.out, /公网证书/);
});

t('非法 -CertWarnDays 0：明确拒绝并退出非零', () => {
  if (!PS) return;
  const res = runStatus(['-CertWarnDays', '0']);
  assert.notEqual(res.code, 0, res.text);
  assert.match(res.text, /证书预警天数非法/);
});

let bad = 0;
try {
  if (PS) {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-status-cert-'));
    generateTestCerts(tmpDir);
  }
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (err) {
      bad += 1;
      console.log(`FAIL  ${name}\n      ${err?.stack || err}`);
    }
  }
} finally {
  if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true });
}

if (bad) {
  console.log(`\n${bad} 个用例失败`);
  process.exitCode = 1;
}
