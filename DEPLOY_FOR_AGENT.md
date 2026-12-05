# 让 AI Agent 帮你部署 hana-mobile

这份文档写给**替你干活的那个 AI Agent**。目标是把「一台装了官方 HanaAgent 的电脑」变成「手机能连的 hana-mobile 网关」，全程可复制粘贴、每步都有可验证的判据。

人类读者只需要看最上面那一段。

---

## 一、把这段直接复制给你的 Agent

```
请阅读并严格按 https://github.com/TheEarlyWinter/hana-mobile-client 里的 DEPLOY_FOR_AGENT.md 部署 hana-mobile。
先读第二节的硬安全守则并逐条确认，再按第三节的 Step 0→6 执行。
每一步都要给出实际命令输出作为依据，不要替我猜结果；遇到门禁失败先停下来说明原因，不要绕过或降低断言。
密码我自己在本机终端里输，任何情况下都不要向我要明文密码。
```

---

## 二、Agent 硬安全守则（执行前必读）

这几条不是建议，是边界。任何一条与"把事办成"冲突时，都选守住边界。

1. **不改官方宿主。** 不修改、不替换、不重打包 `hana-server`；不写入 `%USERPROFILE%\.hanako` 下的任何文件。这个项目全部适配都放在网关和前端，宿主永远是原样。
2. **密码绝不经过对话。** 不要向用户索要密码，不要编造默认密码或弱口令，不要把密码写进命令参数、脚本、日志、临时文件或你的输出里。
   - 正确做法：**停下来**，让用户在**自己电脑的交互终端**里运行
     ```powershell
     node gateway/set-password.mjs --username <用户名>
     ```
     这条命令内置无回显隐藏输入，密码只存在于用户和本机之间。
   - 只有极少数没有 TTY 的场景才用 `--password-stdin`，那时也必须由用户本机重定向私有输入，不经你手。
3. **动系统级设置前先问。** 放行 Windows 防火墙入站端口（TCP `24000`）、安装系统软件、改开机自启，都必须先取得用户明确同意。
4. **不要在用户电脑上装 Android SDK / JDK 去现编 APK。** 想装手机端就让用户用手机浏览器直接访问，或去 GitHub Releases 下载通用 APK。装一整套构建链来产出一个 200KB 的壳，代价和风险都不划算。
5. **只走回环和用户自己的网络。** 不要把网关暴露到公网上，除非用户明确要求并理解后果；不要自行改动 `gateway/remote.json`。
6. **不读、不打印、不转发任何 token。** `%USERPROFILE%\.hanako\server-info.json` 里那个 `loopback_token` 只需要知道它存在，内容不该出现在你的上下文里。

---

## 三、六步确定性部署流水线

### Step 0 · 环境体检

逐项检查，任何一项不满足就停下报告，不要"先跑跑看"。

| 检查项 | 命令 | 通过判据 |
|---|---|---|
| 操作系统 | — | Windows 10 / 11（自带 PowerShell 5.1 与 PowerShell 7 都支持）；macOS / Linux 见附录 |
| Node 版本 | `node -v` | **≥ 20.9.0**，推荐 Node 22 LTS |
| 宿主在跑 | 检查 `%USERPROFILE%\.hanako\server-info.json` 是否存在 | 文件存在即可，**不要打印其内容** |
| 宿主在听 | `Test-NetConnection 127.0.0.1 -Port 23917` | `TcpTestSucceeded : True` |

> **为什么卡 Node 20.9**：`package.json` 把 `sharp@0.35.5` 放在普通 `dependencies` 里（网关用它缩放头像），它的 `engines` 硬要求 `node >= 20.9.0`。低版本会在 `npm ci` 阶段装不上预编译二进制，报的却是看起来和 sharp 无关的错。
>
> 官方 HanaAgent 桌面端没启动时，`:23917` 不会有任何监听；这时起网关也能起，但登录一定失败。先确认宿主活着。

### Step 1 · 安装依赖并探测上游协议

```powershell
npm ci
npm run probe:upstream -- --json
```

`npm ci` 必须成功。随后读探针 JSON 的 `status` 字段：

- 全部 `pass` / `warn`（`skip` 仅表示该项在本机无从验证）→ 继续；
- 出现 `fail` → **立刻停下**，把 JSON 摘要（不是原始 token、不是完整响应体）报告给用户，并说明本项目已验证的上游区间是 **HanaAgent 1.6.2-beta ~ 1.6.22-beta**。宿主版本超出这个区间时，断口通常就在这里。

> 探针只读、只连回环、不输出凭据。它不需要网关在跑。

### Step 2 · 构建前端

```powershell
npm run build
```

通过判据：`web/dist/manifest.json` 生成，里面有 `js` / `css` 两个哈希文件名。

> 网关启动时也会自动检测 `web/dist` 是否缺失或比源码旧，过期会自己重建一次。但显式跑一遍能让你先看到构建错误，而不是让它在后台静默失败——那种情况下页面照样能打开，只是没有样式，很容易被误判成"布局有 bug"。

### Step 3 · 让用户自己设置网关登录账号

先只检查存在性（**不要读文件内容**）：

```powershell
Test-Path gateway\auth.local.json
```

- 返回 `True` → 已经有账号，跳到 Step 4。
- 返回 `False` → **停下**，把下面这条命令交给用户，让他在自己的终端里执行：

  ```powershell
  node gateway/set-password.mjs --username <用户名>
  ```

  说明三件事：密码至少 6 位；输入时屏幕不回显；密码不会被存成明文（存的是 `scrypt` 派生值）。

用户执行完后，你可以验证账号确实写入了：

```powershell
node gateway/set-password.mjs --list
```

> `--list` 只证明账号已写入，**不等于登录能成功**。真正的登录验收在 Step 5 第 3 步。

### Step 4 · 选接入方式并启动网关

按用户的实际场景选一种。四种模式监听地址不同，这决定了 Step 5 里该用哪个地址做检查。

**局域网（同一 Wi-Fi，最少步骤，明文）**

```powershell
powershell -ExecutionPolicy Bypass -File gateway\start.ps1 -Mode lan
```

监听 `0.0.0.0:24000`。首次运行可能弹出 Windows 防火墙提示，是否放行入站 TCP `24000` 由用户确认；已有允许规则或系统策略时可能不弹窗，**不能据此判断被拦**。端口是否可达，应以实际连接结果判断：先用手机打开实际局域网 URL（`http://<电脑局域网IP>:24000`）。如有同一网段的另一台 Windows，也可执行 `Test-NetConnection <网关电脑LAN-IP> -Port 24000`，查看 `TcpTestSucceeded`。再结合 Step 5 的本机 HTTP 自检，区分本机网关问题与网络/防火墙问题。手机和电脑应在同一个可信局域网内。

**Tailscale（跨网络，推荐给"不在同一个 Wi-Fi"的场景）**

```powershell
powershell -ExecutionPolicy Bypass -File gateway\start.ps1 -Mode tailscale
```

只绑定本机 Tailscale IPv4，**不监听** `127.0.0.1`。要求 `tailscale` 命令存在且已登录，否则脚本直接报错退出，不会悄悄退回别的模式。

**USB 线直连（不经过任何网络）**

```powershell
powershell -ExecutionPolicy Bypass -File gateway\start.ps1 -Mode usb
adb reverse tcp:24000 tcp:24000
```

监听 `127.0.0.1:24000`。手机上的"本机"经 `adb reverse` 落到电脑回环，两边都以为自己在说 localhost。

**自有反代 / 公网隧道（需要先有域名和证书）**

先按 `gateway/remote.json.example` 填好 `gateway/remote.json`，再：

```powershell
powershell -ExecutionPolicy Bypass -File gateway\start.ps1 -Mode tunnel
```

### Step 5 · 三段式端到端自检

**先分清「监听地址」和「请求地址」**，这是最容易搞错的一步：

| 模式 | 网关监听 | 本机检查用 | 手机访问用 |
|---|---|---|---|
| `usb` | `127.0.0.1:24000` | `http://127.0.0.1:24000` | `http://127.0.0.1:24000`（需 `adb reverse`） |
| `lan` | `0.0.0.0:24000` | `http://127.0.0.1:24000` | `http://<电脑局域网IP>:24000` |
| `tailscale` | `<Tailscale-IP>:24000` | `http://<Tailscale-IP>:24000` | 同左 |
| `tunnel` | `127.0.0.1:24000` | `http://127.0.0.1:24000` | `https://<你的域名>/` |

**永远不要拿 `0.0.0.0` 当请求地址**，它不是一个可以连接的地址。

下面把「本机检查地址」记作 `<checkOrigin>`，按顺序跑三步：

**1) 监听检查**

```powershell
powershell -ExecutionPolicy Bypass -File gateway\status.ps1
(Invoke-WebRequest "<checkOrigin>/" -UseBasicParsing).StatusCode
```

期望：`status.ps1` 显示本项目 node 在监听；HTTP 返回 **`200`**。

**2) 未认证安全边界检查**

```powershell
try { (Invoke-WebRequest "<checkOrigin>/api/mobile/bootstrap" -UseBasicParsing).StatusCode } catch { $_.Exception.Response.StatusCode.value__ }
```

期望：**`401`**。

> 这一步证明本地认证真的生效了。如果这里返回 `200`，说明网关在裸奔——同桌网络里任何人都能直接用你的宿主，必须停下来查 `HANA_GW_AUTH_MODE` 和 `gateway/auth.local.json`。

**3) 登录闭环检查**

由**用户自己**在手机或本机浏览器打开访问地址，完成登录。然后确认：

- 页面进入会话列表，不是停在登录页或错误页；
- 浏览器开发者工具里，`/api/web-auth/session` 返回 `200`；
- 带会话 Cookie 请求 `/api/mobile/bootstrap` 返回 `200`。

三条都满足才算通。

### Step 6 · 交付地址与使用边界

交付时给出：

1. 手机访问 URL（局域网 IP / Tailscale IP / 域名，按模式给对应的那个）；
2. 手机端两种用法：手机浏览器直接打开（免安装），或从 GitHub Releases 下载通用 APK（WebView 壳，装一次即可，前端更新不需要重装）；
3. 下面三条边界，**必须原样告诉用户**，不要省：

> **① 语音通话需要 HTTPS。** 局域网明文 HTTP 下，聊天、文件预览/上传、卡片全部可用，但浏览器安全上下文限制会让麦克风拿不到，实时语音通话开不了麦。要开麦得走 HTTPS（`tailscale serve`、自有反代，或 USB 的 `127.0.0.1` 也算安全上下文）。
>
> **② 系统字体与显示大小的影响。** App 已锁定 WebView `textZoom(100)`，系统"字体大小"不会再放大页面；阅读字号请用 App 设置里的四档（14 / 15 / 17 / 19px）。但系统"显示大小"改变的是屏幕逻辑宽度（dp），窄到一定程度仍受设备分辨率制约，这部分取决于具体机型。
>
> **③ 后台通知与熄屏通话要手动放行。** 需要在手机系统设置里关闭对本 App 的电池优化、允许后台运行，否则会被系统冻结。

---

## 四、附录

### macOS / Linux 手动直启

没有 PowerShell 脚本时，直接用 Node 起网关：

```bash
npm ci
npm run build
node gateway/set-password.mjs --username <用户名>
HANA_GW_HOST=0.0.0.0 HANA_GW_PORT=24000 HANA_GW_ALLOW_INSECURE_LAN=1 HANA_GW_AUTH_MODE=local node gateway/server.mjs
```

检查方式与 Step 5 相同，把 `<checkOrigin>` 换成 `http://127.0.0.1:24000`。

### 常用运维命令

```powershell
powershell -ExecutionPolicy Bypass -File gateway\status.ps1   # 看当前模式、监听、上游、手机该填什么
powershell -ExecutionPolicy Bypass -File gateway\stop.ps1     # 停网关
node gateway/set-password.mjs --list                          # 列出账号（不打印哈希）
node gateway/set-password.mjs --username <名>                  # 改密码
node gateway/set-password.mjs --delete <名>                    # 删账号
```

### 常见故障

| 现象 | 先查这个 |
|---|---|
| `npm ci` 在 `sharp` 上失败 | `node -v` 是否 ≥ 20.9.0；公司网络是否拦了二进制下载 |
| 网关起不来，报上游不可达 | 官方 HanaAgent 桌面端是否在跑、`:23917` 是否在听 |
| 手机打开是「连不上」 | 手机和电脑是否同一网段；防火墙是否放行 TCP 24000；地址是不是写成了 `https://` |
| 登录页一直转、登录后立刻退回 | 是否用 `127.0.0.1` 起的账号但用 `192.168.x.x` 访问（Cookie 域不匹配）；`gateway/auth.local.json` 是否存在 |
| 页面打开但没有样式 | `web/dist` 没构建成功；看终端里 `npm run build` 的报错，别在浏览器里找原因 |
| 提示 401 | 还没建账号（Step 3），或会话已过期，重新登录 |
| 端口被占用 | 换 `-Port`，或先 `gateway\stop.ps1` |

### 已验证与未验证的边界

- 上游兼容区间：**HanaAgent 1.6.2-beta ~ 1.6.22-beta**。
- 部署链路（Windows + Node ≥ 20.9 + PowerShell 5.1/7）：**已在本机（Node v25）实跑验证，CI 目标环境为 Node 22**。
- 多品牌 Android 真机安装、系统字体/显示大小的真机表现、真机语音通话：**未做系统性真机验收**。布局相关的自动化用例覆盖了窄屏与安全区，但不能替代真机。
