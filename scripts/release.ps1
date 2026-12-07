# scripts/release.ps1 —— 一条命令发版：预检 → 打包 → 验包 → 落到下载页
#
# 为什么每一步都是硬检查：
#   版本号写错、忘了拷 APK、把 debug 包发出去、拿旧包覆盖同版本、换了签名导致装不上——
#   这些都不是「小心一点」能避免的。发布是不可逆的对外动作，所以默认 fail-closed：
#   预检或验包任一步不过，web\download 里的 APK / latest.json / index.html 一律不动。
#   真正开始落盘后不是多文件事务：复制 APK / 写 latest.json / 写 index.html 之间如果发生
#   磁盘错误或进程被中断，可能留下部分更新，不会自动回滚（本脚本不承诺全局事务）。
#
# 用法：
#   scripts/release.ps1 -VersionName 0.9.10 -VersionCode 13
#   scripts/release.ps1 -VersionName 0.9.10 -VersionCode 13 -SkipBuild   # 已经打过包，只重做下载页
#   scripts/release.ps1 -VersionName 0.9.10 -VersionCode 13 -AllowDowngrade  # 明确知道自己在干什么时才用
#
# 版本基线：max(android/AndroidManifest.xml, web/download/latest.json)。
#   发版故意不改工作区的 manifest，所以 manifest 往往落后于线上；只按 manifest 判递增
#   会让一个比线上旧的版本号通过检查。

param(
  [Parameter(Mandatory = $true)][string]$VersionName,
  [Parameter(Mandatory = $true)][string]$VersionCode,
  [switch]$SkipBuild,
  # 保留这个参数只为给出明确报错：发布不再接受 debuggable 包。
  [switch]$Debuggable,
  # 允许版本码回退：只有明确知道自己在干什么时才用（正常会挡住）。
  # 它只放宽「版本码必须 >= 基线」这一条，包身份/签名校验一条都不会被跳过。
  [switch]$AllowDowngrade
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $root 'android\AndroidManifest.xml'
$distDir = Join-Path $root 'android\dist'
$downloadDir = Join-Path $root 'web\download'
$latestPath = Join-Path $downloadDir 'latest.json'
$packageName = 'com.hanamobile.app'

# ---------- 0. 小工具 ----------

# 只认纯数字目录名，按数字段比较。预览目录（36.0.0-rc1、preview 之类）直接跳过：
# 拿 [version] 强转会在遇到 rc 名时整个脚本抛异常，也不该拿预览工具链发正式包。
function Select-StableVersionDirectory {
  param(
    [string]$Path,
    [string]$NamePattern
  )
  $candidates = foreach ($dir in @(Get-ChildItem -LiteralPath $Path -Directory -ErrorAction SilentlyContinue)) {
    if ($dir.Name -notmatch $NamePattern) { continue }
    $parts = $Matches['v'] -split '\.'
    $sortKey = ($parts | ForEach-Object { $_.PadLeft(6, '0') }) -join '.'
    [pscustomobject]@{ Name = $dir.Name; FullName = $dir.FullName; SortKey = $sortKey }
  }
  $best = @($candidates) | Sort-Object -Property SortKey -Descending | Select-Object -First 1
  if (-not $best) { return $null }
  return $best
}

# 工具后缀在不同 SDK 版本里不统一（aapt2/zipalign 是 .exe，d8/apksigner 是 .bat）。
function Resolve-SdkTool {
  param(
    [string]$Directory,
    [string]$BaseName
  )
  foreach ($ext in @('.exe', '.bat', '.cmd')) {
    $candidate = Join-Path $Directory ($BaseName + $ext)
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return $null
}

# 读线上元数据。文件不存在 = 还没发过版；存在但读不出来 = 元数据坏了，不能猜，直接停。
function Read-PublishedRelease {
  param([string]$Path, [string]$DownloadDir)
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  try {
    $data = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
  } catch {
    throw "web\download\latest.json 解析失败，先人工确认线上元数据：$($_.Exception.Message)"
  }
  $parsedCode = 0
  if (-not [int]::TryParse([string]$data.versionCode, [ref]$parsedCode)) {
    throw "web\download\latest.json 里的 versionCode 不是整数：$($data.versionCode)"
  }
  $publishedFile = [string]$data.file
  if ($publishedFile -and $publishedFile -notmatch '^hana-mobile-[0-9]+(?:\.[0-9]+)+\.apk$') {
    throw 'latest.json 里的 APK 文件名无效。'
  }
  $publishedHash = ([string]$data.sha256).ToLowerInvariant()
  $recordedHash = $publishedHash
  $signerHash = ([string]$data.signerSha256).ToLowerInvariant()
  if ($signerHash -and $signerHash -notmatch '^[0-9a-f]{64}$') {
    throw 'latest.json 里的签名证书 SHA-256 无效。'
  }
  # 老元数据可能没有 sha256：用下载目录里那份 APK 现算，作为同码重发的身份依据。
  if (-not $publishedHash -and $publishedFile) {
    $publishedApkPath = Join-Path $DownloadDir $publishedFile
    if (Test-Path -LiteralPath $publishedApkPath) {
      $publishedHash = (Get-FileHash -LiteralPath $publishedApkPath -Algorithm SHA256).Hash.ToLowerInvariant()
    }
  }
  return [pscustomobject]@{
    VersionName = [string]$data.versionName
    VersionCode = $parsedCode
    File        = $publishedFile
    Sha256      = $publishedHash
    RecordedHash = $recordedHash
    SignerSha256 = $signerHash
  }
}

# 当前发布链只有一个签名者；不从多个签名者里任选一个匹配。
function Get-VerifiedSigner {
  param([string]$Tool, [string]$ApkPath)
  $verifyRaw = & $Tool verify --print-certs $ApkPath 2>&1
  $verifyExit = $LASTEXITCODE
  $verifyText = $verifyRaw | Out-String
  if ($verifyExit -ne 0) {
    throw "apksigner verify 失败（退出码 $verifyExit），APK 签名无法验证：$($verifyText.Trim())"
  }
  $signers = [regex]::Matches($verifyText, '(?m)^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-fA-F]{64})[^\S\r\n]*\r?$')
  if ($signers.Count -ne 1) { throw '必须能核实 APK 的唯一签名证书 SHA-256。' }
  return $signers[0].Groups[1].Value.ToLowerInvariant()
}

# ---------- 1. 参数检查 ----------

if ($Debuggable) {
  throw "发布不接受 debuggable 包：调试包会开 WebView 调试端口，别外发。只做本机调试请直接用 android/build.ps1 -Debuggable。"
}
if ($VersionName -notmatch '^\d+\.\d+(\.\d+)*$') {
  throw "版本名要写成 0.9.10 这种形式，收到的是：$VersionName"
}
if ($VersionCode -notmatch '^\d+$') {
  throw "版本码必须是整数，收到的是：$VersionCode"
}
$code = [int]$VersionCode
if ($code -lt 1) {
  throw "版本码必须大于 0，收到的是：$VersionCode"
}

# ---------- 2. 版本基线：manifest 与线上元数据取大者 ----------

$manifestXml = Get-Content -LiteralPath $manifestPath -Raw
$manifestCodeMatch = [regex]::Match($manifestXml, 'android:versionCode="(\d+)"')
if (-not $manifestCodeMatch.Success) {
  throw "android\AndroidManifest.xml 里没有 versionCode，没法确定基线"
}
$manifestCode = [int]$manifestCodeMatch.Groups[1].Value
$manifestName = [regex]::Match($manifestXml, 'android:versionName="([^"]*)"').Groups[1].Value

$published = Read-PublishedRelease -Path $latestPath -DownloadDir $downloadDir
$publishedCode = if ($published) { $published.VersionCode } else { 0 }
$baselineCode = [math]::Max($manifestCode, $publishedCode)

if ($code -lt $baselineCode) {
  if (-not $AllowDowngrade) {
    throw "版本码 $code 比基线 $baselineCode 低（manifest $manifestCode / 已发布 $publishedCode）。手机装上去会 INSTALL_FAILED_VERSION_DOWNGRADE；确实要这么做就加 -AllowDowngrade"
  }
  Write-Host "==> -AllowDowngrade：允许发 $code（基线 $baselineCode）" -ForegroundColor Yellow
}

# 下载目录里的产物文件名只由 versionName 决定（见下面 $apkName），所以「同名不同码」等于
# 用另一份包覆盖已经分发出去的那份 APK，而下面那个「同码异包」校验只看 versionCode，
# 根本管不到它。这条以前是漏的：换一个版本码就能绕过 sha256 身份校验、静默覆盖线上文件。
if ($published -and $published.VersionName -and $VersionName -eq $published.VersionName -and $code -ne $published.VersionCode) {
  throw "版本名 $VersionName 已经以版本码 $($published.VersionCode) 发布过（sha256 $($published.Sha256)），本次版本码是 $code：web\download\hana-mobile-$VersionName.apk 会被另一份包覆盖，而同码异包校验只看 versionCode，挡不住这条路。要发新包请递增版本名；确实要替换线上这份，先人工更新 web\download\latest.json。"
}

# 同版本码只允许「同一份包」重发。名字对不上就是同码异包，直接停。
$republish = $false
if ($published -and $code -eq $published.VersionCode) {
  if ($VersionName -ne $published.VersionName) {
    throw "版本码 $code 已经发布过 $($published.VersionName)，不能换成 $VersionName 重发（同码异包）。要发新包请递增版本码。"
  }
  $republish = $true
}

Write-Host "==> 发版 $VersionName ($code)，基线 $baselineCode" -ForegroundColor Cyan

# ---------- 3. 预检：稳定 SDK 工具必须齐 ----------

# 没有 aapt2 / apksigner 就没法验包身份和签名，宁可不发。
$sdk = $env:ANDROID_HOME
if (-not $sdk) { $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
if (-not (Test-Path -LiteralPath $sdk)) {
  throw "Android SDK 没找到：$sdk（发版必须能用 aapt2 / apksigner 验包）"
}
$buildTools = Select-StableVersionDirectory -Path (Join-Path $sdk 'build-tools') -NamePattern '^(?<v>\d+(?:\.\d+)*)$'
if (-not $buildTools) {
  throw "Android SDK 的 build-tools 里没有稳定版本目录（只要纯数字命名，rc/preview 不算）：$(Join-Path $sdk 'build-tools')"
}
$aapt2 = Resolve-SdkTool -Directory $buildTools.FullName -BaseName 'aapt2'
if (-not $aapt2) {
  throw "缺少 aapt2，无法核对包身份：$(Join-Path $buildTools.FullName 'aapt2')"
}
$apksigner = Resolve-SdkTool -Directory $buildTools.FullName -BaseName 'apksigner'
if (-not $apksigner) {
  throw "缺少 apksigner，无法校验签名：$(Join-Path $buildTools.FullName 'apksigner')"
}
Write-Host "==> 使用 build-tools $($buildTools.Name)" -ForegroundColor DarkGray

# ---------- 4. 打包 ----------

$apkName = "hana-mobile-$VersionName.apk"
# 只按精确文件名读 dist：build.ps1 先把包签成 <name>.apk.partial，验签过了才原子替换到这个路径。
# 所以这里要么读到上一份完整的旧包（构建失败时），要么读到完整的新包，永远不会是 .partial
# 或半截文件；dist 里也没有任何地方用通配符扫 *.apk，不会把 .partial 当成产物。
$apkPath = Join-Path $distDir $apkName

if ($SkipBuild) {
  if (-not (Test-Path -LiteralPath $apkPath)) {
    # 同版本名可能有别的命名（scripts\build-apk.ps1 产出的是 -share / -Debuggable 后缀）。
    # 直接报出实际存在的文件名，比只说“找不到”省一轮排查。
    $siblings = @(Get-ChildItem -LiteralPath $distDir -Filter "hana-mobile-$VersionName*.apk" -File -ErrorAction SilentlyContinue |
      ForEach-Object { $_.Name })
    $hint = if ($siblings.Count -gt 0) {
      "android\dist 里同版本的其它命名：$($siblings -join ' / ')。本脚本只认 hana-mobile-$VersionName.apk；scripts\build-apk.ps1 产出的是带 -share / -Debuggable 后缀的名字，两者不通用。"
    } else {
      'android\dist 里没有这个版本的 APK；去掉 -SkipBuild 让本脚本自己打包。'
    }
    throw "用了 -SkipBuild，但找不到 $apkPath。$hint"
  }
  Write-Host "==> 跳过打包，用现成的 $apkName" -ForegroundColor DarkGray
} else {
  $buildScript = Join-Path $root 'android\build.ps1'
  # build.ps1 抛错会直接终止本脚本；这里只需要兜住「它没抛错但也没产出」的情况。
  $global:LASTEXITCODE = 0
  & $buildScript -VersionName $VersionName -VersionCode $VersionCode -Release
  if ($LASTEXITCODE -ne 0) {
    throw "打包失败（build.ps1 退出码 $LASTEXITCODE）"
  }
  if (-not (Test-Path -LiteralPath $apkPath)) {
    throw "打包失败，没有产出 $apkPath"
  }
}

$apk = Get-Item -LiteralPath $apkPath
if ($apk.Length -lt 50KB) {
  throw "产出的 APK 只有 $([math]::Round($apk.Length/1KB)) KB，明显不对，停下来"
}

# ---------- 5. 验包：身份、版本、调试位、签名 ----------
# 这一段之前不许碰 web\download：验不过就什么都不改。

$badgingRaw = & $aapt2 dump badging $apkPath 2>&1
$badgingExit = $LASTEXITCODE
$badgingText = ($badgingRaw | Out-String)
if ($badgingExit -ne 0) {
  throw "aapt2 dump badging 失败（退出码 $badgingExit），没法确认包身份：$($badgingText.Trim())"
}

$packageMatch = [regex]::Match($badgingText, "package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'")
if (-not $packageMatch.Success) {
  throw "aapt2 dump badging 输出里没有完整的 package 行（name / versionCode / versionName），不能确认包身份：$($badgingText.Trim())"
}
$apkPackage = $packageMatch.Groups[1].Value
$apkCode = [int]$packageMatch.Groups[2].Value
$apkVersionName = $packageMatch.Groups[3].Value

# 包名要区分大小写：PowerShell 的 -ne 默认忽略大小写，com.Hanamobile.app 会被当成
# 和 com.hanamobile.app 相等，等于放过一个不同的包身份。
if ($apkPackage -cne $packageName) {
  throw "APK 的包名是 $apkPackage，不是 $packageName，不能发"
}
if ($apkCode -ne $code) {
  throw "APK 里的 versionCode 是 $apkCode，和要发的 $code 对不上"
}
if ($apkVersionName -ne $VersionName) {
  throw "APK 里的版本名是 $apkVersionName，和要发的 $VersionName 对不上"
}
if ($badgingText -match '(?m)^application-debuggable\s*$') {
  throw "APK 是 debuggable 的（application-debuggable），不能外发"
}

$signer = Get-VerifiedSigner -Tool $apksigner -ApkPath $apkPath
$hash = (Get-FileHash -LiteralPath $apkPath -Algorithm SHA256).Hash.ToLowerInvariant()

if ($published) {
  $expectedSigner = $published.SignerSha256
  if (-not $expectedSigner -and -not $republish) {
    # 老版元数据没有签名指纹。只用与线上已记录哈希一致的上一版 APK 建立基线。
    if (-not $published.File -or -not $published.RecordedHash) {
      throw '缺少可信的历史签名证书基线，请先核对已发布的 APK 和 latest.json。'
    }
    $previousApk = Join-Path $downloadDir $published.File
    if (-not (Test-Path -LiteralPath $previousApk -PathType Leaf) -or
        (Get-FileHash -LiteralPath $previousApk -Algorithm SHA256).Hash.ToLowerInvariant() -ne $published.RecordedHash) {
      throw '无法核对历史签名证书：请先把 latest.json 对应的已发布 APK 放回下载目录，并核对 SHA-256。'
    }
    $expectedSigner = Get-VerifiedSigner -Tool $apksigner -ApkPath $previousApk
  }
  if ($expectedSigner -and $signer -ne $expectedSigner) {
    throw 'APK 签名证书与已发布版本不同，不能覆盖更新。请用原发布签名重新打包。'
  }
}
Write-Host "==> 包身份与签名核对通过" -ForegroundColor DarkGray
Write-Host "==> SHA256 $hash" -ForegroundColor DarkGray

# ---------- 6. 落盘：同版本同包幂等，其余情况才改下载目录 ----------

# 原子落盘：先写 .partial 并验字节，再一次性换名（同卷是一次目录项替换）。
# 直接 Copy-Item -Force 覆盖的风险不是「拷错」而是「拷一半」：中途失败会留下半个 APK，
# 而下载页已经指向它。换名之后才对外可见，失败时旧包一个字节不动。
function Copy-FileAtomic {
  param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [string]$ExpectSha256 = ''
  )
  $partial = "$Destination.partial"
  try {
    Copy-Item -LiteralPath $Source -Destination $partial -Force
    if ($ExpectSha256) {
      $got = (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($got -ne $ExpectSha256.ToLowerInvariant()) {
        throw "写盘后的字节与已验证的 APK 不一致（$got ≠ $ExpectSha256），下载目录未改动。"
      }
    }
    if (Test-Path -LiteralPath $Destination) {
      # PS 会把 $null 强成空串传给 .NET string 参数，必须用 [NullString]::Value 不生成备份文件。
      # 目标刚被写过时杀软/索引可能短暂持句柄，退几次再放弃（同 build.ps1 的 Move-Replace）。
      $lastErr = $null
      for ($attempt = 0; $attempt -lt 5; $attempt++) {
        try {
          [System.IO.File]::Replace($partial, $Destination, [NullString]::Value)
          $lastErr = $null
          break
        } catch {
          $lastErr = $_
          if ($attempt -lt 4) { Start-Sleep -Milliseconds (60 * ($attempt + 1)) }
        }
      }
      if ($lastErr) { throw $lastErr }
    } else {
      [System.IO.File]::Move($partial, $Destination)
    }
  } finally {
    if (Test-Path -LiteralPath $partial) {
      Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
    }
  }
}

# 文本产物同构：先写 .partial 再换名。latest.json 读到半个 JSON 会让下次发版直接卡死。
function Write-TextAtomic {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Value
  )
  $partial = "$Path.partial"
  try {
    Set-Content -LiteralPath $partial -Value $Value -Encoding UTF8
    if (Test-Path -LiteralPath $Path) {
      $lastErr = $null
      for ($attempt = 0; $attempt -lt 5; $attempt++) {
        try {
          [System.IO.File]::Replace($partial, $Path, [NullString]::Value)
          $lastErr = $null
          break
        } catch {
          $lastErr = $_
          if ($attempt -lt 4) { Start-Sleep -Milliseconds (60 * ($attempt + 1)) }
        }
      }
      if ($lastErr) { throw $lastErr }
    } else {
      [System.IO.File]::Move($partial, $Path)
    }
  } finally {
    if (Test-Path -LiteralPath $partial) {
      Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
    }
  }
}

# latest.json 是否已经描述了这次发布的事实。缺字段、旧版本、坏 JSON 一律算不一致。
function Test-DownloadMetadataOk {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [string]$VersionName = '',
    [int]$VersionCode = -1,
    [string]$File = '',
    [string]$Sha256 = ''
  )
  if (-not (Test-Path -LiteralPath $Path)) { return $false }
  try {
    $data = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    return ($data.versionName -eq $VersionName) -and
      ([int]$data.versionCode -eq $VersionCode) -and
      ($data.file -eq $File) -and
      ($data.sha256 -eq $Sha256)
  } catch {
    return $false
  }
}

#
# 下载页是否已经刷到这一版。
#
# 只测文件存在不够：真正难修的是「页面在、但内容是旧的」——上次重建断在写文件中途、
# 或者有人改过列表，文件好好地在那儿，重跑却直接 return，于是线上一直挂着旧列表。
# 要求页面同时提到本次的包名与校验值：两者都在，才说明这一版的条目已经在里面。
#
function Test-DownloadPageOk {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$File,
    [Parameter(Mandatory = $true)][string]$Sha256
  )
  if (-not $File -or -not $Sha256) { return $false }
  if (-not (Test-Path -LiteralPath $Path)) { return $false }
  try {
    $html = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    if (-not $html) { return $false }
    # 页面上 SHA256 列是截断显示的（前 16 位 + …），所以比对前 16 位；
    # 用整串匹配会永远 false，于是每次都重建——那和下条案一样治不好本问题。
    $short = if ($Sha256.Length -ge 16) { $Sha256.Substring(0, 16) } else { $Sha256 }
    return $html.Contains($File) -and $html.Contains($short)
  } catch {
    return $false
  }
}

$targetApk = Join-Path $downloadDir $apkName
$pagePath = Join-Path $downloadDir 'index.html'
$targetOk = (Test-Path -LiteralPath $targetApk) -and
  ((Get-FileHash -LiteralPath $targetApk -Algorithm SHA256).Hash.ToLowerInvariant() -eq $hash)

if ($republish) {
  if (-not $published.Sha256) {
    throw "版本码 $code（$VersionName）已经发布过，但线上元数据里没有可用的 sha256，无法证明是同一份包。先人工核对 web\download 再发。"
  }
  if ($hash -ne $published.Sha256) {
    throw "版本码 $code（$VersionName）已经发布过，但这次的 APK 不是同一份（$hash ≠ $($published.Sha256)）。同码异包不能覆盖；要发新包请递增版本码。"
  }
  if (-not $targetOk) {
    New-Item -ItemType Directory -Force -Path $downloadDir | Out-Null
    Copy-FileAtomic -Source $apkPath -Destination $targetApk -ExpectSha256 $hash
    Write-Host "==> 幂等重发：已发布的 $apkName 缺失或不一致，按已验证的字节补回" -ForegroundColor DarkGray
  } else {
    Write-Host "==> 幂等重发：$apkName 与已发布的完全一致" -ForegroundColor DarkGray
  }

  # 不再无条件 return。下载页与 latest.json 是「线上事实」的另一半：它们被手滑删了、
  # 上次落盘中途断了、或者被人改旧了，重发正是唯一能补回来的机会。
  # 旧逻辑在这一步直接返回，于是「APK 在、下载页没了」这个状态永远修不好。
  $metaOk = Test-DownloadMetadataOk -Path $latestPath -VersionName $VersionName -VersionCode $code -File $apkName -Sha256 $hash
  # 只测「页面文件在不在」修不了「页面还在但内容是旧的」——那正是重跑发版最常见的
  # 坏状态（上次重建到一半断了、或者有人手改了列表）。页面要同时提到这次的包名与
  # 校验值，才算真的刷新到这一版。
  $pageOk = Test-DownloadPageOk -Path $pagePath -File $apkName -Sha256 $hash
  if ($targetOk -and $metaOk -and $pageOk) {
    Write-Host "==> 幂等重发：latest.json 与下载页同样一致，无改动" -ForegroundColor DarkGray
    Write-Host ""
    Write-Host "发版完成（幂等，无改动）：$apkName" -ForegroundColor Green
    Write-Host "  版本    $VersionName ($code)"
    Write-Host "  SHA256  $hash"
    return
  }
  Write-Host "==> 幂等重发：APK 一致，但 latest.json 或下载页缺失/过期，按已发布事实重建" -ForegroundColor Yellow
}

New-Item -ItemType Directory -Force -Path $downloadDir | Out-Null
if (-not $targetOk) {
  Copy-FileAtomic -Source $apkPath -Destination $targetApk -ExpectSha256 $hash
} else {
  Write-Host "==> $apkName 已在位且字节一致，不重复写" -ForegroundColor DarkGray
}

# 仓库里的 manifest 故意不动：发版不该把工作区弄脏。
# 但它落后于线上时，不带参数直接打包会被 build.ps1 挡住，这里提前说一声。
$declaredCode = [regex]::Match($manifestXml, 'android:versionCode="([0-9]+)"').Groups[1].Value
if ($manifestName -ne $VersionName -or $declaredCode -ne $VersionCode) {
  Write-Host "==> 提醒：android/AndroidManifest.xml 里还写着 $manifestName ($declaredCode)，落后于线上。" -ForegroundColor Yellow
  Write-Host "    不带 -VersionName/-VersionCode 直接跑 build.ps1 会被拒绝；发布请始终显式带版本。" -ForegroundColor Yellow
}

# ---------- 7. 重新生成下载页 ----------

$apks = Get-ChildItem -LiteralPath $downloadDir -Filter '*.apk' -File |
  Sort-Object LastWriteTime -Descending |
  ForEach-Object {
    $versionMatch = [regex]::Match($_.Name, 'hana-mobile-([\d.]+)\.apk')
    [pscustomobject]@{
      file = $_.Name
      version = if ($versionMatch.Success) { $versionMatch.Groups[1].Value } else { '未知' }
      sizeMB = [math]::Round($_.Length / 1MB, 2)
      sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
      builtAt = $_.LastWriteTime.ToString('yyyy-MM-dd HH:mm')
    }
  }

$latestJson = [ordered]@{
  versionName = $VersionName
  versionCode = $code
  file = $apkName
  sha256 = $hash
  signerSha256 = $signer
  sizeBytes = $apk.Length
  builtAt = (Get-Date).ToString('o')
} | ConvertTo-Json
# 幂等重建时，已经与本次发布一致的元数据不重写（builtAt 会变，那算噪声）。
if (-not $republish -or -not $metaOk) {
  Write-TextAtomic -Path $latestPath -Value $latestJson
} else {
  Write-Host "==> latest.json 已与本次发布一致，不重写" -ForegroundColor DarkGray
}

$rows = foreach ($item in $apks) {
  # 「最新」按这次发布的文件名标记，不按 mtime：-SkipBuild 重发旧产物时 mtime 可能更早。
  $isLatest = ($item.file -eq $apkName)
  $tag = if ($isLatest) { ' <span class="tag">最新</span>' } else { '' }
  @"
    <tr>
      <td><a href="/download/$($item.file)">$($item.file)</a>$tag</td>
      <td>$($item.version)</td>
      <td>$($item.sizeMB) MB</td>
      <td class="mono">$($item.sha256.Substring(0, 16))…</td>
      <td>$($item.builtAt)</td>
    </tr>
"@
}

$html = @"
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hana Mobile 安装包</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 24px 18px 48px; font: 15px/1.6 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p.note { margin: 0 0 20px; opacity: .65; font-size: 13px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid rgba(128,128,128,.25); }
  th { font-weight: 600; opacity: .7; font-size: 12px; }
  a { color: #2a6df4; text-decoration: none; }
  .tag { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 6px; background: #2a6df4; color: #fff; font-size: 11px; vertical-align: 1px; }
  .mono { font-family: ui-monospace, Consolas, monospace; font-size: 12px; opacity: .7; }
  footer { margin-top: 24px; font-size: 12px; opacity: .55; }
</style>
</head>
<body>
<h1>Hana Mobile 安装包</h1>
<p class="note">同签名覆盖安装，不会清数据。装之前确认手机与电脑在同一个局域网。</p>
<table>
  <thead><tr><th>文件</th><th>版本</th><th>大小</th><th>SHA256</th><th>构建时间</th></tr></thead>
  <tbody>
$($rows -join "`n")
  </tbody>
</table>
<footer>由 scripts/release.ps1 自动生成，别手改。</footer>
</body>
</html>
"@
if (-not $republish -or -not $pageOk) {
  Write-TextAtomic -Path $pagePath -Value $html
} else {
  Write-Host "==> 下载页已存在，不重写" -ForegroundColor DarkGray
}

# ---------- 8. 汇报 ----------

# 只报「能上网的那张网卡」的地址：带默认网关、且不是虚拟网卡。
# 不这么筛的话，WSL / Hyper-V / VPN 的 172.x 会被选中，报出去手机根本连不上。
$lanIp = (Get-NetIPConfiguration -ErrorAction SilentlyContinue |
  Where-Object {
    $_.IPv4DefaultGateway -and
    $_.IPv4Address.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)' -and
    $_.InterfaceAlias -notmatch 'vEthernet|Hyper-V|WSL|Loopback|VirtualBox|VMware|Tailscale|ZeroTier'
  } |
  Sort-Object { if ($_.IPv4Address.IPAddress -like '192.168.*') { 0 } else { 1 } } |
  Select-Object -First 1).IPv4Address.IPAddress

Write-Host ""
Write-Host "发版完成：$apkName" -ForegroundColor Green
Write-Host "  版本    $VersionName ($code)"
Write-Host "  大小    $([math]::Round($apk.Length / 1KB)) KB"
Write-Host "  下载页  web\download\index.html"
if ($lanIp) {
  Write-Host "  手机上打开  http://${lanIp}:24000/download/"
}
Write-Host "  提醒：web\download\*.apk 不进仓库；index.html 与 latest.json 会进。" -ForegroundColor DarkGray
