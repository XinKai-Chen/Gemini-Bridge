# Gemini Bridge

[English](README.md) | **简体中文**

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

让 Gemini 网页与官方 Gemini 桌面客户端在你的 **Linux、macOS 或 Windows** 电脑上读项目、改文件和运行命令。你可以在对话中查看改动、批准一次，或停止正在运行的本机命令。

## 复制给本机 Agent 安装

> 请帮我安装 https://github.com/Sword-New-New/Gemini-Bridge 的最新正式版，优先使用仓库里的「一键安装」脚本（Windows 用 `scripts/bootstrap.ps1`，Linux/macOS 用 `scripts/bootstrap.sh`），不要手动复制扩展 ID（v0.2.0 起已固定并自动预注册）。安装完成后让我选择一个测试目录，带我完成 Gemini 配对。把测试项目的读取设为允许、写入设为每次询问。最后用一个新文件验证：批准前文件不存在，点「允许一次」后才能读回预期内容。登录和授权确认由我自己完成。

支持 **Linux、macOS 和 Windows**。网页预览可选安装，独立桌面伴侣主要面向 Windows，Godot 试玩与录制在 Linux 上验证。网页截图可保存并返回诊断信息；实测中 Gemini 网页有时无法识别 MCP 返回的图片内容，此时可以把保存的图片直接附到对话。

## 核心特性

- **原生融入 Gemini 网页界面**：通过隔离的 Shadow DOM 提供轻盈灵动岛控制台与紧凑审批卡片，风格贴合 Gemini 深/浅色界面，不破坏网页原布局；首页/新对话自动停泊于页面顶部居中，进入对话后通过实时弹簧物理平滑落至输入框下方，不遮挡会话流与系统菜单。
- **逐次可控的本机安全边界**：
  - 所有权限策略变更与审批决定均**仅经由浏览器本机原生通信（Native Messaging）**执行，绝不暴露公网控制端口；
  - 审批卡片支持 **允许一次 / 允许全部 / 拒绝** 三直点决策，改动 Diff 默认收起、按需展开；支持可选 `--approval-wait` 短时等待（`0–45` 秒），手动点允许后当次即可直出结果；
  - **内置可控命令行执行（`run_command` / `command_status` / `stop_command`）**：默认逐条弹窗审批，高亮显示命令与目录，中间分裂放行按钮可一键切换 **「允许同类（如 `npm`）」↔「允许所有命令」**（复合或高危命令自动禁用同类放行），支持超时转后台、日志追踪与中断清理整棵子进程树；
  - 高危操作（删除文件、Git 推送、电源控制）独立管控，待确认审批卡与 MCP 工具执行期间均带钴蓝（高危珊瑚红）旋转流光光晕实时反馈。
- **后台完成桌面提醒**默认关闭。可在「设置 → 更多设置」中开启，所有 Gemini 标签页同步生效。切到其他标签页或应用后，回复完成时会弹出含对话标题的通知。点击浏览器通知可回到原标签页，macOS 原生通知仅显示消息。关闭提醒时也能点击「测试通知」，测试消息不含对话标题。
- **防误触的简洁权限模式**：
  - 每次打开权限设置默认仅显示摘要（**审批** / **自动放行（完全放开）** + 独立的「自动跳过网页权限确认」开关，跨标签页自动同步），细粒度三态控制收纳在默认折叠的「更多设置」中（已放行的同类命令前缀支持一键撤销）；
  - 若高危操作、命令行、预设任务或插件存在自定义例外，摘要区会显式标出（如 `自定义 · 删除自动放行`、`自定义 · npm 命令自动放行`），避免误判当前风险状态；
  - 「自动跳过网页权限确认」**默认关闭**且与「完全放开」独立管控（开启后会跳过当前 Gemini 网页中的全部确认卡，含其他云端应用与运行命令确认卡）。手动开启该开关或「完全放开」均需阅读风险提示并勾选确认。
- **按聊天独立绑定工作区与会话收紧模式**：不同 Gemini 聊天标签页可各自绑定不同的已登记工作区（不改变全局默认），并独立设置单会话收紧模式（**沿用项目策略 / 仅只读 / 每次询问 / 暂停工具**）。
- **嵌套项目与整盘访问**：可单独登记子目录，文件操作以最具体的项目权限为准。父目录搜索自动跳过未授权的子项目。整盘访问默认关闭，在页内「更多设置」或侧栏、桌面伴侣的「总览」开启一次即可登记磁盘根目录。开关不会改动项目权限；关闭后已登记的子项目仍可用。受保护路径仍被拦截，命令和任务不受文件工具的路径限制。
- **中途插话、转向指令与本机回执（`note` / `steer`）**：模型执行任务期间可随时向当前聊天或全部会话发送补充留言或转向指令，本机脚本也可通过 `gemini-bridge reply` 回传执行回执。
- **交互式文件卡片（`GB_FILES_V1`）**：文件工具返回的会话级 `fileRef` 会在回复末尾自动渲染为可点击文件卡片，一键在系统文件管理器中高亮定位本机文件或目录（仅定位、绝不执行）。
- **中英文双语界面（EN / 简体中文）**：支持 `auto` / `en` / `zh-CN` 统一语言偏好，在浏览器扩展、侧边栏与桌面伴侣之间实时同步。
- **一码双端浏览器扩展**：同一份前端源码零依赖构建出 **Firefox** 与 **Chrome / Edge / Brave** 双端 MV3 扩展包（附备用侧栏），权限最小化（仅限 `https://gemini.google.com/*`、`nativeMessaging`、`notifications`、扩展私有 `storage`，以及 Chromium 端的 `sidePanel`），**零遥测、零数据收集**。
- **插件化架构（通用核心 + 可选扩展）**：未安装领域插件时核心保持极简通用；安装如 `plugins/web`（本机无头 Chromium 网页截图与报错诊断）或 `plugins/godot` 等可选插件后，后端自动上报插件权限分组，前端「更多设置」动态呈现对应开关。
- **Windows 任务栏控件**：运行 `gemini-bridge app` 后默认在后台运行。点击主任务栏通知区左侧的 **Bridge** 管理连接和隧道，右击可启停服务或退出。胶囊覆盖在水平任务栏的空白处，空间不足时缩成状态点或隐藏。控制台按需加载，通过同进程桥接复用本机控制面，不额外暴露 HTTP 控制端口。支持 `tunnel` / `serve`、Cloudflare Named Tunnel 固定域名以及 256 位私密网址直连模式。需要直接打开窗口时可用 `gemini-bridge app --no-tray`。
  - 任务栏胶囊用「执行了一条命令」等短句显示操作。空闲悬停时胶囊轻微放大。执行中、刚结束、待审批或服务异常时悬停可查看详情，鼠标移入卡片后可继续阅读。单击胶囊打开服务卡片，再点一次、点 × 或点击卡片外部即可收回。
  - 新连接配对成功后可命名或跳过，之后可在灵动岛的「更多设置」修改。网页会话首次绑定后，右下角会提示为这个会话起名。审批通知和详情显示「会话名 · 连接名」，跳过命名则显示会话编号。没有会话标识的请求仅显示连接名。
  - 新配对和待审批操作会从屏幕右下角滑入提醒。同类请求合并显示，点击卡片可核对配对码或查看审批详情。点 × 只关闭提醒。从通知打开的详情卡点击外部会保留，最后一条待审批请求处理完后自动关闭。
  - Gemini 客户端无法跳转授权时，可在「连接与配对」启用私密网址。也可通过网页灵动岛的「更多设置」更改下次启动 Bridge 应用时使用的授权方式。仅用网页版可忽略此项。请勿分享私密网址。
  - **Windows 桌面灵动岛**与网页共用首页胶囊和对话底栏。鼠标悬停展开，未连接时点「配对 Gemini」，已连接时点「激活」。如在 Gemini 自定义过连接名称，请先在「设置 → 更多设置」填入相同名称。桌面端通过 Windows 辅助功能识别前台 Gemini 输入框，请在输入文字前激活，检查填入的会话凭证后自行发送。已有草稿会保留，无法识别时可手动输入 `@` 选择连接。
  - 灵动岛跟随 Gemini 侧栏和输入框，拖动可固定位置，右击恢复自动跟随。最小化时飞向任务栏状态点。审批队列可能包含其他本机连接的请求，请核对来源和项目。

---

## 仓库结构

```text
.
├── extension/          # 一码双端浏览器扩展源码与零依赖构建器
│   ├── src/            # 扩展源码与本地交互预览页（preview.html）
│   ├── manifest.firefox.json
│   ├── manifest.chromium.json
│   └── build.mjs       # 构建 dist/firefox/、dist/chromium/ 及 zip 发布包
├── backend/            # 通用本机 MCP 服务、权限审批引擎、命令行运行器、CLI 与跨浏览器 Native Host
├── plugins/
│   ├── web/            # 可选插件包：本机回环 Web 预览、交互、截图与报错诊断（按需安装）
│   └── godot/          # 可选插件包：Godot 试玩、录屏与运行时诊断（按需安装）
├── scripts/            # Linux / macOS / Windows 安装脚本与统一验证脚本（check.py）
├── skills/
│   └── gemini-bridge-local-code/
│       └── SKILL.md    # 可选轻量 Skill 模板：帮助助手在新会话里更稳定触发本机代码 MCP
└── docs/
    ├── PROTOCOL.md                # 前后端 Native Messaging v1 与插件扩展契约
    └── CLOUDFLARE_NAMED_TUNNEL.md # Cloudflare Named Tunnel 固定域名接入指南
```

---

## 一键安装（推荐）

无需提前安装 Python、Git、PowerShell 7 或 `cloudflared`。脚本会自动拉取最新正式版、通过独立 `uv` 托管 Python 环境、自动下载 `cloudflared`，并把 Chromium 扩展解压到固定目录且预注册固定扩展 ID（不再需要手动复制 32 位扩展 ID）。

### Windows（普通用户 PowerShell 直接运行）

```powershell
irm https://raw.githubusercontent.com/Sword-New-New/Gemini-Bridge/main/scripts/bootstrap.ps1 | iex
```

默认会同时装好 **桌面审批伴侣 + 桌面快捷方式 + `cloudflared` + 预注册的浏览器扩展目录**（`%LOCALAPPDATA%\GeminiBridge\extension\chromium`）：
- **使用官方 Windows Gemini 桌面客户端**：直接双击桌面上的 **Gemini Bridge** 快捷方式，界面内添加项目目录、启动隧道并复制 `/mcp` 地址即可，无需安装浏览器扩展。
- **使用 Chrome / Edge / Brave 网页版**：打开 `chrome://extensions`（或 `edge://extensions`）→ 开启「开发者模式」→「加载已解压的扩展程序」→ 选中终端打印的 `%LOCALAPPDATA%\GeminiBridge\extension\chromium` 目录即可生效（无需复制扩展 ID，也无需重跑脚本）。
- 如需顺带安装网页截图插件，先执行 `$env:GEMINI_BRIDGE_WEB = '1'` 再运行上方命令；如需指定版本，可设置 `$env:GEMINI_BRIDGE_VERSION = 'v0.2.8'`。

### Linux / macOS

```bash
curl -fsSL https://raw.githubusercontent.com/Sword-New-New/Gemini-Bridge/main/scripts/bootstrap.sh | bash
```

如需同时安装可选插件，可传参运行：

```bash
curl -fsSL https://raw.githubusercontent.com/Sword-New-New/Gemini-Bridge/main/scripts/bootstrap.sh | bash -s -- --web --godot
```

---

## 手动安装

### 0. 获取本机助手

需要 Python 3.11 或更新版本。在 [Releases](https://github.com/Sword-New-New/Gemini-Bridge/releases) 下载同一版本的源码包和浏览器附件，解压源码包后进入含有 `scripts` 的目录。参与开发也可克隆仓库：

```bash
git clone https://github.com/Sword-New-New/Gemini-Bridge.git
cd Gemini-Bridge
```

### 1. 安装浏览器扩展

Chromium 用户把发布页的 `gemini-bridge-chromium.zip` 解压到固定目录，按下面的步骤加载它。用源码自行构建时才需要 Node.js：

```bash
node extension/build.mjs
```

构建产物会生成在 `dist/` 目录：

- **Chrome / Edge / Brave**：
  1. 打开 `chrome://extensions`（或 `edge://extensions`），开启右上角「开发者模式」；
  2. 点击「加载已解压的扩展程序」，选择刚解压的目录（自行构建时选 `dist/chromium/`）；
  3. 扩展 ID 已通过 `manifest.chromium.json` 固定为 `emacdnjklablpggjeffmmnmjpfdjieal` 并由安装脚本自动预注册，**无需手动复制扩展 ID**（仅当你自行移除了 `key` 或魔改构建时才需要额外传 `-ChromeId` / `--chrome-id`）。
- **Firefox**：
  - 日常安装：直接下载发布页的 Mozilla 签名开源版 `.xpi`，拖入 Firefox 并确认添加；普通扩展 ZIP 供构建和验证使用。
  - 开发体验：运行 `web-ext run --source-dir dist/firefox --start-url https://gemini.google.com/app`。

### 2. 安装本机服务并注册浏览器

Windows 请在日常登录的普通用户 PowerShell（系统自带 `powershell` 或 `pwsh` 均可）中执行，脚本会自动注册 Firefox 与固定 ID 的 Chromium 扩展；需要网页截图时追加 `-Web`：

```powershell
# 推荐：安装本机服务 + 桌面审批伴侣 + 桌面快捷方式（同时预注册 Firefox / Chrome / Edge / Brave）
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Desktop -Shortcut

# 仅安装核心 CLI 与浏览器 Native Host（不含桌面伴侣）
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

安装结束后新开一个终端。Linux / macOS 使用以下命令：

```bash
# 通用安装（自动注册 Firefox 与固定 ID 的 Chromium 扩展）
bash scripts/install.sh

# 如需顺带安装可选的本机 Web 预览与截图插件，追加 --web：
bash scripts/install.sh --web

# 如需顺带安装可选的 Godot 游戏引擎插件，追加 --godot（可与 --web 组合使用）：
bash scripts/install.sh --godot
```

### 3. 添加项目并接入 Gemini 网页

```bash
# 登记允许 Gemini 访问的项目目录（可选 --tasks-file 配置预设任务）
gemini-bridge add /path/to/your-project

# 一键同时启动本机服务与免费临时 HTTPS 隧道
gemini-bridge tunnel
```

Bridge 会先启动本地 MCP 服务。Cloudflare 临时隧道返回 HTTP 429 时，依次等待 1、5、15、30、60 分钟再试，之后每小时重试一次。如果 cloudflared 提供了更长的 Retry-After 等待时间，则按该时间重试。重启会保留冷却进度。公网 HTTPS 地址可用后，Gemini 才能远程连接。

**可选的 Tailscale Funnel** 适合希望保留网址的用户。先[安装 Tailscale](https://tailscale.com/download) 并在客户端登录。点击任务栏 Bridge，选择 `tunnel` →「公网隧道」→「Tailscale Funnel」，然后启动或应用并重启。命令行也可以运行 `gemini-bridge tunnel --tunnel-provider tailscale`。

首次使用时，按提示在 Tailscale 官方页面授权。Funnel 会把 MCP 服务开放到公网，访问仍需通过 Bridge 的 OAuth 或私密网址验证。请勿分享私密网址。设备名和网络域名不变时可继续使用原来的 `.ts.net` 地址。Bridge 停止时关闭自己启动的 Funnel，保留 Tailscale 登录状态。若已有 Serve 或 Funnel 使用 443 端口，Bridge 会保留原配置并提示冲突。详见 [Funnel 使用条件](https://tailscale.com/docs/features/tailscale-funnel)。

Windows 登记项目时可用 `gemini-bridge add "D:\我的项目"`（服务运行中也可直接在扩展或桌面伴侣界面动态增删工作区）。临时隧道重启后 `/mcp` 地址会变化，需要在 Gemini 中更新连接；**已有旧聊天无需重开，支持自动/一键会话凭证重绑**：重新连接后，在原聊天打开或点击「填入凭证」/「激活工具」即可自动把该聊天的原凭证、会话收紧模式和已绑定的工作区平滑重绑到新连接。

打开 Gemini 网页端 **左侧边栏 → 更多/设置 → 关联应用 → 自定义**（直达链接：`https://gemini.google.com/apps`），将终端打印的 `/mcp` HTTPS 地址填入 MCP 连接配置；首次配对时按提示在终端执行一次 `gemini-bridge approve <配对码>` 完成本机确认，刷新 Gemini 页面后浮岛控制条自动亮绿灯即可使用。

**添加 SSH 工作区**：在 Gemini 网页的灵动岛打开「添加工作区」，将类型切换为「SSH 远端目录」。填写 SSH 主机或 `~/.ssh/config` 别名、远端绝对路径，可选填写用户名和端口。点击「测试并添加」，Bridge 使用本机 SSH 配置、密钥或 SSH Agent 测试连接，确认远端目录可访问后才保存。之后从工作区下拉框选择该项目，并按需配置权限。

> 如你有自己的 HTTPS 反向代理或仅需纯回环监听，可改用 `gemini-bridge serve --origin https://your-domain.example`；若免费临时隧道遇到 **429 限流**且希望长期使用**固定公网域名**（免每次重启更换地址），可在 `tunnel` / `app` 传入 `--tunnel-token <TOKEN> --origin https://your-domain.example`（完整图文步骤与避坑指南见 [Cloudflare Named Tunnel 固定域名接入指南](docs/CLOUDFLARE_NAMED_TUNNEL.md)）。
> 使用官方桌面客户端时，可直接运行 `gemini-bridge app`（或双击桌面快捷方式）打开独立审批伴侣（目前主要面向 Windows，Linux 仍推荐浏览器扩展），在界面内静默启停 `tunnel` / `serve`、按需勾选「兼容客户端授权（私密网址，免浏览器跳转）」并一键复制 MCP 网址完成绑定。请注意不要将本机状态目录同步到网盘，Named Tunnel 令牌建议优先通过 `GEMINI_BRIDGE_TUNNEL_TOKEN` 环境变量传入；更多命令行与回归测试说明详见 [backend/README.md](backend/README.md)。

### 4. 在新对话中一键激活与验证

Gemini 网页端为了节省上下文，新开对话时默认不会自动挂载第三方自定义 MCP。装好并连上后，直接按下面两步即可开始用：

1. **点击灵动岛的「激活工具」按钮**（或在输入框输入 `@` 选中你配对的本机连接）：扩展会自动在当前输入框开头挂载官方 MCP 绑定芯片（若已输入文字会自动保留，不重复插入）。如果配对时起了自定义名字，扩展会在 `@` 菜单中自动识别或弹出一次选择并记住，也可随时在「设置 → 更多设置」中修改。
2. **发一句验证指令**：例如「查一下当前默认本机项目目录的状态」，确认能正常读取文件，再试一次写文件确认审批卡片正常弹出。

> **工具说明与可选规范**：MCP 服务端已内置中英文工具说明，会话挂载工具后会引导模型优先操作本机项目目录并按顺序使用只读探查、补丁编辑与审批查询；如果你还希望固定模型的代码协作习惯，可按需参考可选规范模板 [skills/gemini-bridge-local-code/SKILL.md](skills/gemini-bridge-local-code/SKILL.md)（用于规范调用顺序，不替代新会话的激活挂载）。

---

## 排查 Gemini 连接失败

用 `gemini-bridge app` 启动服务，在桌面伴侣展开「连接与配对 → 连接诊断」。记下时间，在 Gemini 点击「下一步」，等几秒后点「复制脱敏日志」。只需反馈对应时间段的记录，无需发送私密网址或配对码。

日志按本机时间倒序显示最近 50 条 MCP 和 OAuth 请求，停服前请先复制。记录仅保存在当前服务内存中，单独启动的 `gemini-bridge desktop` 无法读取其他进程的记录。耗时截至响应头发出，HTTP 200 仍可能包含工具调用错误。

| 观察结果 | 建议检查 |
| --- | --- |
| 没有新增记录 | 核对当前网址、隧道和公网可达性。尚未返回响应头的请求也可能暂时看不到 |
| 私密网址 HEAD 返回 405 | 确认运行的是包含探测修复的版本。有效私密网址的 HEAD 和普通 GET 应返回 200，SSE 请求仍由 MCP 服务处理 |
| 307 / 404 | 核对末尾斜杠、路径和私密令牌 |
| 401 | OAuth 流程中可能是正常的认证挑战，继续看后续请求 |
| 403 / 406 / 421 | 分别检查 Origin、Accept、Host |
| initialize 和 tools/list 均为 200 | 结合 Gemini 错误信息继续检查协议响应和后续关联步骤 |

## 本地无后端预览（开发与设计验收）

无需安装本机服务即可在普通浏览器中体验全部界面状态（含无插件通用核心、已装 Godot 插件、首次未安装引导、高危审批、保存冲突等场景）：

```bash
python3 -m http.server 18765 --bind 127.0.0.1 --directory extension/src
# 浏览器打开 http://127.0.0.1:18765/preview.html
```

---

## Windows 窗口截图

在 Windows 交互式桌面上，`list_windows` 会按所选项目的读取权限列出当前可见且未最小化的顶层窗口（含精确标题、进程名、尺寸及 `unique_title` 标记），便于随后调用 `window_screenshot` 按完整标题截取单个窗口。同名窗口需先消除歧义。截图同样遵循所选项目的读取权限。需要审批时，通过 `approval_status` 获取结果。工具返回截图路径和 15 分钟内可用的一次性下载链接。将返回的 `screenshot_path` 直接传给 `read_image` 即可读取截图缓存，读取仍受原项目权限限制。某些应用或受保护内容可能无法正常渲染。

## 可选插件（Web 预览 / Godot 扩展）

核心不包含任何浏览器引擎或游戏引擎依赖，可按需通过安装脚本组合启用：

- **Web 预览与截图（`plugins/web`）**：Linux / macOS 运行 `bash scripts/install.sh --web`，Windows 运行 `powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Web`（一键脚本安装时可提前设置 `$env:GEMINI_BRIDGE_WEB = '1'`），提供 `web_screenshot` / `web_open` / `web_interact` / `web_close`。底层使用独立沙盒无头 Chromium，严格限定同源本机回环地址（拦截跨端口、外网与 `file://` 跳转），一次返回高清 WebP 截图与 Console/页面/网络报错；详见 [plugins/web/README.md](plugins/web/README.md)。
- **Godot 试玩与诊断（`plugins/godot`）**：运行 `bash scripts/install.sh --godot`，支持在隔离窗口中试玩、截屏、录动图与只读场景诊断；详见 [plugins/godot/README.md](plugins/godot/README.md)。

安装并重启 `gemini-bridge serve` / `tunnel` 后，权限设置的「更多设置」中会自动出现对应插件的三态开关。

---

## 合规边界与免责声明

- **独立社区项目**：Gemini Bridge 是独立的源码可用（source-available）社区工具，与 Google LLC 无隶属、赞助或官方背书关系。文中提及的产品名称与商标均归各自权利人所有。
- **基于官方标准协议**：本项目的工具调用链路基于 Google 官方支持的 Custom Connected Apps（标准远程 MCP 协议），**不逆向网页私有接口、不绕过付费墙或账号鉴权、不提供无人值守批量请求能力**。页内灵动岛仅作为本地辅助控制台与审批界面，激活挂载由用户主动点击且不会代发消息。
- **平台政策收口**：
  - 本项目不内置第三方自主 Agent 跨代理派单适配器，遵循 Google [Connected Apps 政策](https://developers.google.com/connected-apps/connected-apps-policy) 关于 Agent-to-agent integrations 的边界要求。
  - 扩展内置的「自动跳过网页权限确认」**默认关闭**且独立管控（不随「完全放开」自动开启）；一旦开启将自动跳过当前 Gemini 网页中的全部确认卡（含不同名称连接、其他云端应用及运行命令/脚本确认卡），但本机写入、删除与命令执行仍受 Bridge 权限系统约束。
  - 建议优先在 Gemini「更多 → 自定义」中将自己注册的工具设为「始终允许（Always allow）」，可显著降低确认卡片的弹出概率。自动跳过平台确认可能违反 Google 的 [Connected Apps 政策](https://developers.google.com/connected-apps/connected-apps-policy) 或 [Gemini 使用准则](https://support.google.com/gemini/answer/18481641) 并导致服务使用受限，是否开启由用户知情自选并自行承担相关风险。
- **本机安全与使用责任**：
  - 本机命令执行（`run_command`）运行在当前操作系统账号权限下，一旦放开可能访问已登记项目外的本机资源；建议始终在 Git 版本控制下使用，并按需开启「仅只读」或「每次询问」会话收紧模式。
  - 请妥善保管本机状态目录、配对凭据、私密直连网址与 Named Tunnel 令牌，切勿同步至公开网盘或提交到代码仓库。
  - 本软件基于 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（`LicenseRef-MITNC-1.0`）按“现状（AS IS）”提供（历史提交保留 [MIT](LICENSE-MIT-HISTORICAL)，第三方 GoPeak 代码见 [GOPEAK_LICENSE.txt](plugins/godot/gemini_bridge_godot/GOPEAK_LICENSE.txt)），作者不对因使用或误配置本项目导致的数据损失、系统变更或第三方平台账号限制承担责任。

## 协议与安全

- 前后端 Native Messaging v1 协议与插件扩展点详见 [docs/PROTOCOL.md](docs/PROTOCOL.md)。
- 许可协议：[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（`LicenseRef-MITNC-1.0`，源码可用 / source-available，非 OSI 开源协议）。
  - 自本次许可变更起，`Sword-New-New` 拥有版权的代码与新提交适用 `MITNC-1.0`。
  - 本次变更前已发布或合入的历史提交（含既有外部贡献）仍保留原 MIT 许可（见 [LICENSE-MIT-HISTORICAL](LICENSE-MIT-HISTORICAL)）。
  - 第三方 GoPeak 运行时检查代码继续适用其原 MIT 声明（见 [plugins/godot/gemini_bridge_godot/GOPEAK_LICENSE.txt](plugins/godot/gemini_bridge_godot/GOPEAK_LICENSE.txt)）。

## 协作开发

在仓库根目录、已安装后端依赖的 Python 环境中运行 `python scripts/check.py`（需要 Node.js）。它依次跑后端单测、前端回归、双端扩展构建，并校验两个 ZIP；任一步失败即退出。

本项目由多模型协同开发与交叉复测完成：

- **Gemini 4 Neon**：双端浏览器扩展、页内灵动岛与审批交互设计、文档编写
- **GPT 6.2 Sol**：本机 MCP 后端、权限审批引擎、跨浏览器 Native Host 与可选插件
- **GPT 6.2 Astra**：安全边界审计、架构评审与独立端到端回归测试
