# hana-mobile

> [!IMPORTANT]
> **本仓库作为 `v0.9.20` 公开快照对外分享，不再持续更新，也不接收 Issue 或 PR。**
>
> 有使用、修 Bug 或个性化定制需求，请直接 **Fork** 到自己名下，交给你的 AI Agent 在自己的副本上按个人习惯自由修改与部署。

## 这是什么 / 不是什么

**是什么**：一份自用的 Hana 手机端实现——同源网关 + 重新编写的移动前端 + 极薄的 Android WebView 壳。

**不是什么**：

- **不是官方客户端**，与上游 `hana-server` 的维护者**没有任何隶属或授权关系**；这里的判断、缺陷与取舍都不代表上游。
- **不保证兼容**。它依赖上游**未公开的内部接口**（`127.0.0.1:23917` 上的 HTTP 与 WebSocket 契约）。上游随时可以改，改了这里就可能坏；出现这种情况本仓库没有义务跟上。
- **不提供支持**。没有 issue 响应承诺、没有版本兼容声明、没有升级迁移保证。自己部署后遇到的问题请自行排查（安全相关的报告方式见 [SECURITY.md](SECURITY.md)）。

如果你要的是稳定、可预期的官方支持，用官方桌面端，不要在手机上架这一套。

---

后端仍然是官方 `hana-server`，源码一行未改。手机上打开就是一个完整的移动端聊天界面——会话列表、流式回复、卡片、文件、闲聊、语音通话、归档都在；但它不是官方 App 的移植，是重新实现的。

实时思考条已接入五种像素花，绘制与播放独立于聊天事件。后台完成通知与语音通话保活也已接入；部分系统仍需开启应用专属后台许可，常驻前台服务不能保证免于冻结。

```
手机 / 浏览器
     │  http(s)://<网关地址>:24000
     ▼
┌─────────────────────────┐
│  gateway/server.mjs     │  静态托管 web/ + API 反代 + WS 中继 + 卡片托管
└───────────┬─────────────┘
            │  127.0.0.1:23917（本机回环）
            ▼
┌─────────────────────────┐
│  hana-server（官方）     │  源码未改
└─────────────────────────┘

Android 壳（WebView）──> 接入方式 / 返回键 / 文件选择与下载 / 通知 / 文字与文件分享 / 图片保存 / 系统主题 / 语音通话保活
```

## 界面预览

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/home.jpg" width="210" alt="首页与快捷入口" /><br /><sub>首页 · 日报与最近对话</sub></td>
    <td align="center"><img src="docs/screenshots/drawer.jpg" width="210" alt="会话与项目侧边栏" /><br /><sub>侧边栏 · 会话与项目</sub></td>
    <td align="center"><img src="docs/screenshots/settings-model.jpg" width="210" alt="模型与外观设置" /><br /><sub>设置 · 模型、字号与外观</sub></td>
    <td align="center"><img src="docs/screenshots/settings-system.jpg" width="210" alt="权限审批与接入方式" /><br /><sub>设置 · 权限审批与接入方式</sub></td>
  </tr>
</table>

## 让你的 AI Agent 一键部署

不想照着文档一步步敲？把下面这段丢给你的 AI Agent：

```
请阅读并严格按 https://github.com/TheEarlyWinter/hana-mobile-client 里的 DEPLOY_FOR_AGENT.md 部署 hana-mobile。
先读第二节的硬安全守则并逐条确认，再按第三节的 Step 0→6 执行。
每一步都要给出实际命令输出作为依据；遇到门禁失败先停下来说明原因，不要绕过或降低断言。
密码我自己在本机终端里输，任何情况下都不要向我要明文密码。
```

那份文档是写给 Agent 看的：环境体检、上游协议探测、构建、账号初始化、四种接入方式、三段式自检、常见故障，每一步都带可验证判据。手机端可以直接下 GitHub Releases 里的通用 APK，也可以不装、用浏览器直接打开。

## 最近更新

**0.9.19 → 0.9.20**（2026-12-05 → 2026-12-07）

- **适配官方 `HanaAgent 1.6.25-beta ~ 1.6.30-beta`**：闲聊主动发图/发文件与只读附件预览/多图灯箱、通话原生 `task_card`/`chat_note` 卡片、会话 6 色色标（浅/深双主题 + 防回跳串行写队列）、会话控制浮层实时上下文用量实数（含 `~` 估算标记）、语音通话灵动岛胶囊下单行实时转写条。
- **闲聊与主聊天体验打磨**：闲聊可播放语音气泡（单音频互斥、实测时长回填、默认收起转文字）、共享前缀尾部原地修补与防上跳滚动、未读锚点（贴底实时收回复零闪动，退出再进场与翻历史新来未读钉住至发消息或退出清除）、表情包容器贴合原图不撑空隙、翻历史不再被新消息头像加载强拽回底；主聊天工具/思考隔断自动拆段、窄屏行内代码自然断行、顶部断线细条避让顶栏。
- **全栈 P0/P1 安全与稳定性加固**：切站隔离、会话撤销主动回收 WS、拨号取消与切换助手防延续、触摸按住即冻结自动贴底、文件预览体积预检与回退、发版与版本号写入原子化、PS 5.1 守护路径判定兼容、Android 壳常亮来源合并/重载收通话服务/终态通知收口。

**0.9.10 → 0.9.19**（2026-11-10 → 2026-12-05）

- **适配官方 `HanaAgent 1.6.2-beta ~ 1.6.22-beta`**：本地自管认证、50 MiB 流式二进制上传、工具审批、工作区搜索与写操作、模型/服务档位/斜杠命令与治理面板。
- **闲聊实时语音通话**：全双工语音、`VoiceCallService` 前台保活、灵动岛最小化胶囊、通话内审批、`packageRef` 沙盒卡片。
- **聊天与阅读增强**：KaTeX 懒加载、移动端会话分支、Skill 胶囊去重、系统分享多文件入站、长历史阅读锚点与防跳动。
- **可移植性与跨机型加固**：Windows PowerShell 5.1 开箱兼容、WebView 锁定 `textZoom(100)` 配合内置四档字号、安全区 CSS 全量收口。

> 以上是代码层面的改动摘要。「所有机型布局都没问题」这类结论本轮没有做过系统性真机验收，不当承诺看。

## 为什么中间要加一层网关

官方服务的登录 Cookie 是 `HttpOnly; SameSite=Strict`，CORS 白名单只放 `localhost` 与 `127.0.0.1`。这意味着**任何跨源客户端都拿不到登录态**：手机直接连 `http://<电脑IP>:23917` 会被判成跨站，Cookie 一律不发，登录必然失败。

网关做的事，就是让前端和它**同源**——页面从 `:24000` 出来，API 也从 `:24000` 走，Cookie 自然带上。网关再用本机回环把请求转给宿主，宿主视角里一切都来自本机。

针对官方 `HanaAgent v1.6.2-beta+`（已移除官方内置 PWA 前端与 `/api/web-auth/*`），网关在保留既有 `upstream` 模式的同时新增**本地自管认证**（`gateway/local-auth.mjs` + 凭据文件 `gateway/auth.local.json`，默认 `HANA_GW_AUTH_MODE=auto` 下存在配置即自动启用）：使用原生 `scrypt` 校验密码并签发 `HttpOnly` 网关会话 Cookie（按 SHA-256 哈希持久化），经严格移动端 API 路由白名单过滤后，再携带本机 `loopback_token` 转发给上游，拒绝一切桌面端管理/中继/扩展接口。

顺带的好处：静态资源、卡片、下载都在同一处托管，不用为每个东西再开一个口子。

## 发送和预览文件

只附 PPT、PDF 等文档，不写正文，也可以发送（同样支持在 AI 生成期间携带图片或文件附件插话）。App 会自动加上「请查看附件。」；写了正文就不加这句。单个文档上传上限为 50 MiB，真实文件通过网关流式二进制中转 `POST /gw/upload-file` 传输（`<= 9 MiB` 在不支持中转时仅对 `1.6.2` 之前宿主回退 `/api/upload-blob`；`1.6.2-beta+` 已移除 `/api/upload-blob`，收到 `404` 会给出明确中文错误提示引导走网关中转）。

手机上点开会话里的文件卡片，不下载也能看：

| 格式 | 能看到什么 | 看不到什么 |
|---|---|---|
| 图片 / Markdown / 纯文本 / 代码 / CSV | 原样显示（CSV 是等宽文本） | — |
| `.docx` | 正文与标题层级 | 表格、图片、页眉页脚、颜色、批注 |
| `.xlsx` | 真表格（表头与行号列固定、横向滚动）、多工作表 | 超过 200 行 × 30 列截断；日期显示为序列号；合并单元格/列宽/图片 |
| `.pptx` | 每页标题、要点、备注 | 版式（颜色/位置/图片）不做还原；120 页上限 |
| `.pdf` | 逐页渲染，宽度自适应 | 只渲前 30 页；整份读入内存；依赖外部 CMap 的 CJK 可能缺字 |
| `.doc` / `.xls` / `.ppt` | 不支持（97-2003 二进制），只能下载后用系统应用打开 | — |

`.docx`/`.xlsx`/`.pptx` 都是 zip 容器，前端自己解包（`DecompressionStream`），不靠服务端转格式。PDF 用 `pdf.js`，它**不在主包里**：开 PDF 时才按需下载那个 chunk（约 1.4MB，之后长期缓存）。

## 目录

| 目录 | 是什么 |
|---|---|
| `gateway/` | 网关：静态托管、API 反代、WebSocket 中继、卡片托管、边界策略 |
| `web/` | 138 个原生 ES 模块 + 37 份样式表，`app.js` 负责装配；构建产物在 `web/dist/`（不进仓库） |
| `web/features/` | 按功能拆出来的部件（闲聊、搜索、归档），注册表负责顺序与销毁 |
| `android/` | 壳：`MainActivity.java` + 手写构建脚本（aapt2 + javac + d8，无 Gradle） |
| `scripts/` | 全量测试 runner、前端打包、发版脚本、真机调试工具 |
| `tests/` | 独立 Node 测试脚本（当前 294 个文件）；每个文件独立进程、硬超时 60 秒。多数不需要浏览器，真布局与真滚动用例需要本机 Chrome 或 Edge |
| `docs/` | 前端构建说明（`docs/dev-build.md`）与类型检查基线 |

## 前端构建

前端原本是几十个 ES 模块 + 20 份样式表裸跑，网关对文本资源发 `no-store`，冷启动要重走 100 来个往返。现在合成两份产物，实测冷启动请求 **103 → 16**（静态资源 99 → 3）。

```powershell
npm install          # 安装 package.json 声明的依赖
npm run build        # 构建 web/dist 下的哈希产物与 manifest.json
npm run build:watch  # 开发时自动重建
```

网关启动时按清单里的 `builtAt` 与源文件 mtime 判断是否过期，**过期、清单缺失、或清单点名的文件不在就自动重建**，忘了打包也不会让手机跑旧代码。这里不能用产物 mtime 当基准：产物名带哈希，文件名每次都变，那样会永远判过期、每次启动都重建。细节、约束与排查见 [docs/dev-build.md](docs/dev-build.md)。

产物名带内容哈希（`app.<8hex>.js` / `app.<8hex>.css`、`chunk-*.js` + `manifest.json`），首页在响应时按清单注入真名。重模块（文件预览、会话导出、治理面板等）已通过动态 `import()` 拆成按需分块；构建期还会为 `>= 1024B` 的产物预生成 `.br` / `.gz`，由网关按 `Accept-Encoding` 协商发送。哈希产物发 `immutable` 长缓存，页面本身 `no-store`，所以**改代码下次打开就是新的，没改的 bundle 一条请求都不发**（真机实测：第二次冷启动 `/dist/` 请求 0 条）。

## 你需要的环境

| 需要 | 说明 |
|---|---|
| **Node.js ≥ 20.9（推荐 Node 22 LTS）** | 运行时依赖 `sharp@0.35.5` 硬要求 `node >= 20.9.0`；网关、构建脚本与测试直接跑源码 |
| **一台已安装并启动官方 HanaAgent 桌面端的电脑** | 网关不跑模型，只反代本机 `127.0.0.1:23917`（已验证区间：`HanaAgent 1.6.2-beta ~ 1.6.30-beta`） |
| **Windows 10 / 11（推荐）** | 启停与守护脚本（`gateway/*.ps1`、`supervise.cmd`）兼容系统自带 PowerShell 5.1 与 PowerShell 7；macOS / Linux 可用 `node gateway/server.mjs` 直启（见 [`DEPLOY_FOR_AGENT.md`](DEPLOY_FOR_AGENT.md) 附录） |
| **手机浏览器或通用 Android APK** | 手机浏览器免安装即可打开；Android 壳可直接从 GitHub Releases 下载通用 APK（建议 Android 11+ / WebView ≥ 108；局域网明文 HTTP 下聊天/文件可用，**语音通话需 HTTPS 或 USB `127.0.0.1`**） |
| **可选的 Android SDK + JDK 17** | 只有自己编译 APK 时才需要；普通使用直接下 Releases 现成 APK 即可 |

## 跑起来

```powershell
# 0. 首次：装依赖（Node ≥ 20.9，推荐 Node 22 LTS）；对接官方 HanaAgent 1.6.2-beta+ 时再设一次本地登录账号
npm ci
node gateway/set-password.mjs --username <你的用户名>

# 1. 起网关（会自动把宿主 API 反代到 24000；加 -ExecutionPolicy Bypass 兼容默认执行策略）
powershell -ExecutionPolicy Bypass -File gateway\start.ps1 -Mode lan

# 2. 手机和电脑连同一个 Wi-Fi，浏览器打开
#    http://<电脑IP>:24000
```

电脑上桌面端 Hana 需要是开着的——网关自己不跑模型，它只是转发。

> `npm ci` 会在 `sharp@0.35.5` 这一步卡 Node 版本：它硬要求 `node >= 20.9.0`。报错信息看起来和 sharp 无关，但根因在这里。装完可以用 `npm run probe:upstream -- --json` 确认本机宿主仍与网关契约兼容（纯只读、只连回环、不输出凭据）。

## 别的电脑怎么用

分两种情况，别混在一起：**只是拿别人的电脑当客户端**，和**把整套服务搬到另一台电脑上**。

### 当客户端：什么都不用装

浏览器直接开网关地址，前端全在网关那边：

```
http://<网关所在电脑的IP>:24000
```

手机同理——壳里在「接入方式」填这个地址即可，不需要那台电脑装任何东西。

### 当服务端：换一台电脑跑

前提是这台电脑上**已经装了官方桌面端 Hana 并登录**。网关不跑模型，它只是把宿主的 `127.0.0.1:23917` 反代出来；宿主没装、没登录、或换了端口，网关都起不来。

```powershell
# 1. 拿代码（clone 或直接拷目录都行），安装项目依赖
npm ci

# 2. 若桌面端为 HanaAgent 1.6.2-beta+，设置一次网关本地登录凭据
node gateway/set-password.mjs --username <你的用户名>

# 3. 起网关（会自动把宿主 API 反代到 24000）
powershell -ExecutionPolicy Bypass -File gateway\start.ps1 -Mode lan

# 4. 另开一个窗口确认它在听且鉴权生效
(Invoke-WebRequest http://127.0.0.1:24000/ -UseBasicParsing).StatusCode   # 期望 200
```

手机和这台电脑连同一个 Wi-Fi，浏览器打开 `http://<这台电脑的IP>:24000`。

### 换电脑时最容易踩的五个坑

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 网关起不来，报端口占用 | 24000 被上次的进程或别的程序占着 | `Get-NetTCPConnection -State Listen -LocalPort 24000` 找到 PID，确认后再处理 |
| 首页能开，登录失败 / 接口 401、403 或 503 | `401` 多为未建本地账号或会话过期；`403` 多为 Origin 不在白名单；`503` 多为宿主未启动或未在本机 `127.0.0.1:23917` | 确认桌面端已启动且在本机运行，再核对 `gateway/auth.local.json` 与 `gateway/remote.json` |
| 首页白屏，控制台找不到 `/dist/app.*.js` | `web/dist` 不进仓库，那台机器没构建过 | `npm ci && npm run build`；网关启动也会自动补，但需要依赖已装 |
| 本机能开，手机连不上 | Windows 防火墙拦了入站 | 首次弹窗时勾「专用网络」，或手动放行入站 TCP 24000 |
| macOS / Linux 上 `start.ps1` 跑不了 | 守护脚本是 Windows 专用的（`Get-NetTCPConnection`、`Get-CimInstance`、`supervise.cmd`） | 网关本体跨平台，可直接用 `node gateway/server.mjs` 手动启动（见 [`DEPLOY_FOR_AGENT.md`](DEPLOY_FOR_AGENT.md) 附录） |

两台电脑各跑各的网关没问题，但**别让 A 的网关指向 B 的宿主**：这条路依赖本机回环和宿主侧的 Cookie 策略，跨机会被判成跨站。

公网访问（隧道）是额外一套，默认不开；需要时看本文「公网隧道（自有反代 / SSH 反向隧道）」一节。

## 三种连法：局域网 / 公网隧道 / 本机 USB（附 Tailscale）

先分清两套名词，不然后面一定乱：

- **网关启动模式**（`start.ps1 -Mode ...`）决定**监听哪个地址、cookie 要不要带 `Secure`、允许哪些 Origin**。它只影响服务端。
- **壳里的接入方式**（本机 / USB、Tailscale、公网隧道、自定义）只决定 **App 打开哪个 URL**，以及该 URL 存在本地哪一格。

两者可以任意组合，但只有四种“对得上”的组合：

| 连法 | 网关怎么起 | 监听地址 | 手机壳里选 | 填什么 | 加密 | 谁能连到 |
|---|---|---|---|---|---|---|
| 局域网 | `-Mode lan` | `0.0.0.0:24000` | 自定义 | `http://<电脑IP>:24000` | ❌ 明文 | 同一 Wi-Fi 下的任何人 |
| 公网隧道 | `-Mode tunnel` | `127.0.0.1:24000` | 公网隧道 | `https://<你的域名>/` | ✅ 外部反代/隧道终止 TLS | 整个互联网（靠登录拦） |
| 本机 / USB | `-Mode usb` | `127.0.0.1:24000` | 本机 / USB | `http://127.0.0.1:24000/` | 不过网络 | 只有这台电脑 |
| Tailscale | `-Mode tailscale` | `<100.x 地址>:24000` | Tailscale | `http://100.x.y.z:24000` | ✅ Tailscale 加密 | 你自己的 tailnet |

不知道自己现在跑的是哪种、手机该填什么，直接问：

```powershell
powershell -ExecutionPolicy Bypass -File gateway\status.ps1
# （示例输出）
#  模式       : tunnel
#  监听地址   : 127.0.0.1:24000（本项目 node PID 27516）
#  上游服务器 : 0.0.0.0:23917 在监听（PID 25208）
#  手机填写   : https://<你的域名>
```

### 局域网

最少的步骤，也是唯一没有加密的那条。

```powershell
powershell -ExecutionPolicy Bypass -File gateway\start.ps1 -Mode lan
```

它做两件事：监听 `0.0.0.0:24000`（不再只是本机），并显式设 `HANA_GW_ALLOW_INSECURE_LAN=1`——网关默认拒绝“非回环 + 明文”的组合，不打开这个开关就起不来。

手机侧：壳里选「自定义」，填 `http://<电脑IP>:24000`。IP 用 `gateway\status.ps1` 看，或 `ipconfig` 找 `192.168.x.x`。

验证：

```powershell
(Invoke-WebRequest http://127.0.0.1:24000/ -UseBasicParsing).StatusCode   # 本机，期望 200
(Invoke-WebRequest http://<电脑IP>:24000/ -UseBasicParsing).StatusCode    # 走局域网，期望 200
```

**风险与边界**：这条路上没有 TLS，同一 Wi-Fi 下的人可以嗅到登录 Cookie，只在自家或可信局域网开；且由于浏览器安全上下文限制，局域网明文 HTTP 下聊天和文件预览可用，但**实时语音通话无法开麦**（开麦请走 HTTPS 或 USB）。

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 本机能开，手机打不开 | 防火墙拦了入站 | 首次弹窗勾「专用网络」，或手动放行入站 TCP 24000 |
| 起不来，报需要 ALLOW_INSECURE_LAN | 只改了 `HANA_GW_HOST` 没走脚本 | 用 `start.ps1 -Mode lan`，或手动补 `HANA_GW_ALLOW_INSECURE_LAN=1` |
| 页面能开，接口返回 401 / 503 | `401` 为未登录或未建本地账号；`503` 为宿主未启动 | 先建账号并登录（`node gateway/set-password.mjs`），确认桌面端 Hana 正在运行 |
| 手机打开是错误页 | 地址写错（不是 24000，或用了 https） | 局域网模式是 `http://`，端口跟 `-Port` 一致 |

### 公网隧道（自有反代 / SSH 反向隧道）

不在同一网络、且需要公网 HTTPS（含实时语音通话）时用这条。网关在 `-Mode tunnel` 下始终只监听本机回环 `127.0.0.1:24000`，由你自己的反代/隧道（Cloudflare Tunnel、Caddy/Nginx + SSH 反向隧道等）终止 TLS 并把流量转回 `127.0.0.1:24000`：

```
手机 ──https:443──> 外部反代 / 隧道（终止 TLS）
                         │ 转发至本机回环
                    http://127.0.0.1:24000
                     网关（-Mode tunnel）
```

1. 复制 `gateway/remote.json.example` 为 `gateway/remote.json`，填入你的公网 `publicBaseUrl` 与 `allowedOrigins`（字段细节见 [`gateway/remote.md`](gateway/remote.md)）。
2. 启动网关：
   ```powershell
   powershell -ExecutionPolicy Bypass -File gateway\start.ps1 -Mode tunnel
   ```
   该模式下网关监听 `127.0.0.1:24000`、自动注入 `HANA_GW_EXTERNAL_HTTPS=1`（给 Cookie 补 `Secure`），并按 `remote.json` 校验写请求 Origin。
3. 如使用自备 VPS + SSH 反向隧道，可直接复用仓库内置的守护脚本 `gateway/tunnel.ps1`（将你的 VPS 主机、端口、私钥路径写在仓库外的 `%USERPROFILE%\.hana-mobile\tunnel.json`，不在仓库中留任何真实主机或密钥）。

> [!TIP]
> **出门连家里怎么选服务器？**
> - **国内轻量服务器 / 小鸡（最推荐）**：百元级/年即可，不挑配置、只做转发；配合反代终结 HTTPS + 反向隧道（如 `gateway/tunnel.ps1` 或 frp）把本机 `127.0.0.1:24000` 映出去。国内直连延迟低、断流少，手机在外面 4G/5G 下流式打字、传大文件和实时语音通话体验最稳（用域名走常规公网 HTTPS 需域名备案）。
> - **海外小鸡（免备案省事）**：域名免备案，配 Caddy/Nginx 自动签 Let's Encrypt 证书或套 Cloudflare Tunnel 就能拿到系统直接信任的 HTTPS。缺点是跨国线路延迟较高、晚高峰易抖动，日常文字聊天够用，大文件与实时语音通话不如国内线路稳（建议优先选香港 / 日本 / 新加坡等近距离节点）。
> - **不想买服务器**：优先用下面的 **Tailscale**（免费、加密、零公网配置）。

验证（重点看 `cache-control` 和状态码）：

```powershell
curl.exe -sS -D- -o NUL https://<你的域名>/                      # 期望 200 + no-store
curl.exe -sS -D- -o NUL https://<你的域名>/dist/<app 哈希>.js     # 期望 immutable
```

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 502 / 网关不可达 | 隧道断开，或本机网关未启动 | 先跑 `powershell -ExecutionPolicy Bypass -File gateway\status.ps1` 确认本机网关在听，再查隧道进程 |
| 能开页，登录或写请求 403 | 公网 Origin 未登记进白名单 | 核对 `gateway/remote.json` 的 `allowedOrigins` 是否与浏览器地址栏完全一致 |
| 接口返回 401 / 503 | 未登录 / 未建账号（`401`），或宿主未启动（`503`） | 确认已建本地账号并确认桌面端 Hana 在运行 |

### 本机 / USB

改代码、验收、排查全走这条：不经过任何网络，不依赖 Wi-Fi，也不涉及 TLS（`127.0.0.1` 同样满足浏览器安全上下文，可直接测语音通话）。

```powershell
adb reverse tcp:24000 tcp:24000      # 手机的 127.0.0.1:24000 → 电脑的 24000
powershell -ExecutionPolicy Bypass -File gateway\start.ps1 -Mode usb
```

手机壳里选「本机 / USB」，地址固定 `http://127.0.0.1:24000/`。手机上的“本机”经 `adb reverse` 落到电脑的回环，所以这条路上**两边都以为自己在说 localhost**。

```powershell
adb reverse --list        # 看映射还在不在
```

`adb reverse` 在 App 重启、adb server 重启、拔插线之后会掉，掉了就重跑一次。这是这条通道唯一的毛病。

### Tailscale

不想开公网端口、也不想让流量经过第三方 CDN 时用这条。

```powershell
tailscale up                                                              # 首次
powershell -ExecutionPolicy Bypass -File gateway\start.ps1 -Mode tailscale  # 监听 tailnet 的 100.x 地址
```

它要求 `tailscale` 命令存在且已登录，否则直接报错退出——**不会悄悄退回其他模式**。手机侧装同一个 tailnet 的 Tailscale，壳里选「Tailscale」，填 `http://100.x.y.z:24000`（若需在 Tailscale 下使用实时语音通话，可搭配 `tailscale serve` 提供 HTTPS）。

好处：端到端加密、不暴露公网端口、不依赖任何第三方 CDN。代价：两端都要装 Tailscale；打洞失败时走中继，速度看中继质量。

### 换连法时要改哪些地方

| 改什么 | 不用动什么 |
|---|---|
| 网关重启成新 `-Mode` | 代码、APK、`web/dist` 都不用动 |
| 壳里换「接入方式」+ 地址 | 不用重装 APK |
| 隧道相关的：`remote.json` 的 Origin、反代/隧道转发目标 | 前端一行不改 |

还有两个容易忽略的副作用：

- **主题按 origin 存在本机**（`localStorage`）。从 `127.0.0.1` 换到域名，或从局域网 IP 换到域名，深色会回到默认，要重选一次。
- **同一端口只能有一个网关**。`tunnel` 和 `lan` 不要同时起两个；切换时先把旧的停掉（`gateway\status.ps1` 能看到当前那个的 PID）。

## 测试

```powershell
node scripts/run-all-tests.mjs              # 全量（当前 270 个测试文件）
node scripts/run-all-tests.mjs --shard 1/4  # 只跑四分之一，CI 用
node scripts/run-all-tests.mjs --filter settings
```

每个文件单独起 Node 进程，**默认硬超时 60 秒**；V8 堆上限默认 512 MB。Windows 默认用 `tasklist` 每秒采样直接测试 PID 的 RSS（1024 MB），超限算失败；这不是整棵进程树的内存硬上限。RSS 监控仅在 Windows 生效，`--max-rss 0` 可显式关闭。

超时或 RSS 超限时，只尝试终止本 runner 启动的进程树：Windows 按捕获的 PID 调用 `taskkill /T`，命令最多等待 1 秒；POSIX 使用 runner 自有进程组。不会按进程名或端口杀进程。若再等 1.5 秒后 stdout/stderr 管道仍未关闭，runner 会销毁自己持有的管道并以 `CLEANUP` 不完整结算为失败；后代是否退出未确认，不声称已清理整棵树。测试进程只收到白名单环境变量；真实 `HANA_HOME`、凭据和 `NODE_OPTIONS` 不会继承。`HANA_SKIP_BROWSER_TESTS=1` 会保留；runner 会标出整文件 SKIP 与部分场景 SKIP，跳过的浏览器场景不算已覆盖。

这条硬超时不是洁癖：之前有测试断言全过、日志打出 `ALL PASS`，但进程因为留着定时器永远不退，外面等的人分不清"还在跑"和"已经卡死"。

CI 在 `.github/workflows/ci.yml`：先做语法与类型门禁，再按当前测试集合分成四片并行跑。

## 打安装包

```powershell
scripts/build-apk.ps1                 # share 包（默认），版本读 package.json
scripts/build-apk.ps1 -Mode debug    # debuggable 包，开 WebView 调试端口，别外发
scripts/build-apk.ps1 -DryRun        # 只打印要执行的命令，不构建
```

版本号只有一个来源：`package.json` 的 `version`；`versionCode` 不再手写，按 `major*10000 + minor*100 + patch` 算（`0.9.11` → 911）。改版本：

```powershell
npm run version:set -- 0.9.11
```

产物在 `android/dist/`。构建脚本只用 Android SDK 自带的 `aapt2` / `d8` / `apksigner`，不依赖 Gradle。

发版（打包 + 校验 + 生成下载页）：

```powershell
scripts/release.ps1 -VersionName 0.9.11 -VersionCode 911
```

发布会自动使用 `build.ps1 -Release`。缺现有签名 key 时，在构建前停止，不生成新 key。普通开发构建仍可生成调试 key，不要用它替换发布身份。

版本基线取 Manifest 与 `web/download/latest.json` 的较大值。新包应递增版本码；同码重发必须同版本、同 SHA256。稳定 SDK 工具、包名、实际版本、非 debuggable 和 APK 签名都要校验通过，才写下载目录。发布拒绝 `-Debuggable`；`-AllowDowngrade` 只放宽版本降低，不跳过其他校验。发布会核对签名证书指纹，现有 key 必须妥善保管。旧版 `latest.json` 未记录指纹时，首次升级需保留与其中 SHA-256 一致的已发布 APK；新元数据会自动记录指纹。

## 几条不该被推翻的决定

- **不改宿主源码**。它升级时我们不该被拖住，所以适配全部放在网关和前端。
- **保持原生前端，不引重框架**。ES 模块由 esbuild 打包，TypeScript 用于静态检查；PDF 预览使用按需加载的 `pdfjs-dist`，数学/化学公式渲染使用按需加载的 `katex`，网关头像缩放使用 `sharp`。依赖以 `package.json` 为准，不再称“唯一依赖”或“零运行时依赖”。Android 侧仍用手写脚本，不用 Gradle。
- **壳不许 `addJavascriptInterface`**。那个接口对所有 frame 生效，卡片 iframe 也能摸到原生对象。网页与原生只走 `WebMessageChannel`，端口只能由壳创建。
- **前端更新不靠 APK 版本号**。先更新构建产物，再刷新网页；页面 `no-store`，哈希资源按内容缓存。不需要重装 APK，也不需要重启网关。只改源码而未更新产物时，正在运行的网关不会自动得到新界面。

## 文档

- [`DEPLOY_FOR_AGENT.md`](DEPLOY_FOR_AGENT.md)：交给 AI Agent 的部署手册（人照着做也完全可行）。
- [`docs/dev-build.md`](docs/dev-build.md)：前端构建产物的形状、过期判定与排查。
- [`CONTRIBUTING.md`](CONTRIBUTING.md)：怎么跑测试、怎么提改动。
- [`SECURITY.md`](SECURITY.md)：安全问题怎么报。

## 边界

这个项目只服务自己用：网关默认只监听回环（`-Mode usb`），要局域网得显式 `-Mode lan`，要公网得自己套隧道；没有多用户隔离。想公开访问请自负安全责任。
