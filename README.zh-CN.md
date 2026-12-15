<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/brand/png/lockup-dark-1200.png">
    <img src="./docs/brand/png/lockup-light-1200.png" alt="Nini —— coding agent 的远程控制台" width="560">
  </picture>
</p>

<p align="center">
  <a href="https://demo.flygpt.cc"><img alt="在线演示" src="https://img.shields.io/badge/在线演示-demo.flygpt.cc-5B5BF5?style=flat-square"></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-yellow?style=flat-square"></a>
  <a href="./docs/protocol/contract-v1.md"><img alt="Protocol v1" src="https://img.shields.io/badge/protocol-v1-5B5BF5?style=flat-square"></a>
  <a href="./docs/ARCHITECTURE.md"><img alt="Clients" src="https://img.shields.io/badge/clients-5-2F2F2F?style=flat-square"></a>
  <a href="./README.zh-CN.md"><img alt="Tests" src="https://img.shields.io/badge/tests-1359%20passing-2F2F2F?style=flat-square"></a>
  <a href="./README.md">English</a>
</p>

<p align="center"><strong>Agent 留在你的机器上，会话跟着你走。</strong></p>

<p align="center">
  <img src="./docs/assets/readme/hero-web.png" alt="Nini 网页控制台：会话侧栏、流式 Markdown 回答、工具卡与右下角等待处理的审批" width="920">
</p>
<p align="center"><sub>网页控制台的一条真实会话 —— 侧栏、流式回答、工具调用，以及角落里等待你决定的审批。</sub></p>

Nini 是你已经在跑的那个 coding agent 的远程控制面。一个本地 daemon 独占会话：事件、工具
调用、审批、文件、PTY 与 sqlite 都在你自己的机器。CLI、网页、iOS / Android 与 macOS / Windows
桌面是同一份协议上的瘦客户端。客户端按 `seq` 从断点续传；审批可以按一次、一轮或整个会话
授权；机器在 NAT 后面时，经只看得到密文的中继接入。

Nini 不是 opencode 的 fork：它导入 opencode 的会话与部分配置（MCP、默认模型建议），
agent 本身留在原处。

```bash
curl -fsSL https://raw.githubusercontent.com/flygpt-cc/Nini/main/scripts/install-cli.sh | bash -s -- --from-git
```

然后在项目里起守护进程，从任意客户端接管：

```bash
nini serve --detach --workspace ~/code/your-project
nini status
nini pair          # 仅在 daemon 已连上 relay 后可用
```

Nini 是 MIT 许可。它不自带模型，也不托管你的代码。

<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#五端一份协议">客户端</a> ·
  <a href="#它能做什么">功能</a> ·
  <a href="#安全模型">安全</a> ·
  <a href="#状态限制与路线">限制</a> ·
  <a href="#仓库结构">仓库</a>
</p>

---

## 为什么不是又一个 agent

**它不只是又一个 agent。** Nini 自带一个最小 runtime（agent 循环、工具、权限），让整套栈
可以独立跑。但产品是控制面：它可以在 PTY 里托管 opencode、导入 opencode 历史，不要求你接受
一套新的 agent 生态。agent 可以是 opencode、你自己的脚本，或内置 runtime。

**它不要求你每一步都确认。** 工具审批不是「全部允许 / 全部拒绝」的二选一。一次授权可以只覆盖
当前调用、当前回合，或整个会话。服务端按作用域自动放行，并记为 `by=policy`，不再重复打扰你。

**它不要求你搬家。** 文件、shell、模型 key 和历史都留在原处。`nini import opencode` 把已有
会话与部分配置搬过来，重复导入不会产生重复数据；provider 可以从 opencode 或 cc-switch
导入；key 是你自己的。

它不是什么：不是云端 IDE，不是专家市场，不是团队账号系统，也不是模型网关。诚实的边界见
[状态、限制与路线](#状态限制与路线)。

## 安装

只装一个东西：`nini`，它同时包含 CLI 与本地守护进程（`nini serve`）。唯一的语言依赖是
[uv](https://astral.sh/uv)，脚本会自动准备 Python 3.12；`--from-git` 路径另外需要 `git` 与
`curl`。

```bash
# 从仓库安装（当前没有包管理器发行版，推荐这种方式）
curl -fsSL https://raw.githubusercontent.com/flygpt-cc/Nini/main/scripts/install-cli.sh | bash -s -- --from-git

# 或者在 clone 之后装
git clone https://github.com/flygpt-cc/Nini.git && cd Nini
./scripts/install-cli.sh
```

脚本会构建 wheel、装进独立 venv（`~/.nini/cli`），再把 `nini` 链到 `~/.local/bin`。升级时
重跑一次即可。

### 两条安装渠道互斥

`~/.local/bin/nini` 只能归一个安装器所有。本脚本把它链到 `~/.nini/cli/bin/nini`；
`uv tool install nini` / `pipx install nini` 会创建各自的 shim。混用有两种不同的失败方式：

```text
# uv tool install nini —— 拒绝并退出 2，软链不动：
error: Executable already exists: nini (use `--force` to overwrite)

# pipx install nini —— 退出码 0，打印警告，并保留现有软链：
⚠️  File exists at ~/.local/bin/nini and points to ~/.nini/cli/bin/nini. pipx leaves it
    in place instead of linking it to ~/.local/pipx/venvs/nini/bin/nini.
```

用 `pipx install nini` 时包会装进 pipx 自己的 venv，但 PATH 上的 `nini` 仍然运行之前渠道的
版本（`pipx list` 会报 `nini (symlink missing or pointing to unexpected location)`）。
安装器只看 `~/.local/bin` 里的那个可执行文件，不会删掉别的渠道放下的东西。

- **升级 `install-cli.sh` 安装的版本**：重跑同一个脚本。这条渠道没有
  `uv tool upgrade nini` —— 不要在该机器上运行 `uv tool install nini`。
- **切换到 uv / PyPI 渠道**：`uv tool install --force nini`，或先删软链
  （`rm ~/.local/bin/nini && uv tool install nini`）。切回时先运行
  `uv tool uninstall nini`（它会删掉 `~/.local/bin/nini`），再重跑 `install-cli.sh`。
- **切换到 pipx**：`pipx install --force nini`（会替换 `~/.local/bin/nini` 为 pipx 的软链），
  或先删软链再 `pipx reinstall nini`。已有别的渠道占用软链时，光跑 `pipx install nini`
  不够。切回时先运行 `pipx uninstall nini`（它只删 pipx 自己拥有的软链），再重跑
  `install-cli.sh`。
- 脚本本身也拒绝覆盖不归它管的 `nini`（例如 `uv tool` 或 `pipx` 的 shim），
  并按同样的选项以退出码 1 报错；先卸掉另一条渠道，或用 `--prefix <other-dir>`
  装到别的目录。

> 自建中继是独立组件（`nini-relay`），普通用户不需要安装。PyPI、Homebrew 与单文件二进制
> 尚未发布。

## 五分钟跑通

```bash
# 1. 在你希望 agent 工作的项目里起守护进程。
nini serve --detach --workspace ~/code/your-project

# 2. 看健康、协议版本、token 与工作区。
nini status
nini doctor

# 3. 跑一个回合。没有 provider 时用内置 echo 运行时；
#    配置真实模型用 NINI_BASE_URL / NINI_API_KEY / NINI_MODEL，
#    或者导入你已有的 provider。
nini run "读一下 README，告诉我这个项目是做什么的"

# 4. 打开全屏 TUI（同一个 daemon、同一个会话）。
nini

# 5. 可选：让另一台设备经中继接进来。daemon 默认连官方中继
#    （relay.flygpt.cc），所以 `nini pair` 直接可用；自托管用
#    NINI_RELAY_URL=wss://your-relay，关闭用 NINI_RELAY_URL=off
#    （见 docs/OPERATIONS.md）。
nini pair
#    pairing code: 7K3QF-M9XZ2   （默认 300 秒内有效）
```

从源码跑 Web 控制台：

```bash
git clone https://github.com/flygpt-cc/Nini.git && cd nini
uv sync && pnpm install
make dev            # nini-service :4096 + web :5173
cat ~/.nini/token   # 填到连接页
```

如果 `:4096` 已被上一步的 daemon 占用，只起前端：`pnpm -C apps/web dev`，再连到正在跑的
daemon。

连接页支持直连（`http://127.0.0.1:4096` + token）与中继（relay 地址 + 配对码）。
`?mock=1` 用内存假 service 跑 UI，只用于设计调试。

<p align="center">
  <img src="./docs/assets/readme/web-connect.png" alt="Nini 连接页：直连与中继两个入口，服务器地址与 token 输入框" width="420">
</p>
<p align="center"><sub>两条接入路径：本地地址 + token，或中继地址 + 10 位配对码。</sub></p>

## 五端，一份协议

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/architecture-dark.svg">
    <img src="./docs/assets/readme/architecture-light.svg" alt="架构：四个客户端经直连 REST + WebSocket 或可选的端到端加密中继接入同一个本地 nini-service；daemon 独占 sqlite、工作区文件、provider 与 MCP" width="920">
  </picture>
</p>
<p align="center"><sub>瘦客户端，一个状态所有者。中继是可选的，且永远拿不到明文。</sub></p>

| 端 | 是什么 | 传输 | 状态 |
| --- | --- | --- | --- |
| **CLI / TUI** | Typer CLI + 全屏 Textual TUI；不带子命令的 `nini` 直接进 TUI | 直连 REST + WS，或中继 | 可用 |
| **Web** | React + Vite 控制台：会话、流式、审批、文件 / diff、终端 | 直连 REST + WS，或中继（REST 自动降级为 WS RPC） | 从源码可用 |
| **iOS** | Expo React Native 客户端 | 直连，或中继 | 开发构建；尚无 App Store 包 |
| **Android** | 同一份 Expo 代码 | 直连，或中继 | 开发构建；尚无 Play 包 |
| **macOS** | Tauri 2 外壳，内嵌 Web 控制台；托盘、通知、快捷键、深链 | 复用 Web 传输 | 调试构建；未签名、未公证 |
| **Windows** | 同一个 Tauri 2 外壳；NSIS / MSI 安装包、托盘与自启 | 复用 Web 传输 | 预览；未签名，无代码签名证书 |

relay 不是端。它是无状态转发器：daemon 主动外联，客户端用配对码接入，它按 `code_hash`
转发不透明帧。

### 同一个会话，五种界面

<table>
  <tr>
    <td colspan="2">
      <a href="./docs/assets/readme/tui-dark.png"><img src="./docs/assets/readme/tui-dark.png" alt="档案馆深色主题下的 Nini TUI：会话侧栏、流式 Markdown 与工具卡" width="900"></a>
    </td>
  </tr>
  <tr>
    <td colspan="2"><sub><b>CLI / TUI</b> —— 全屏终端，不需要浏览器。同一个 daemon、同一个会话、同一套审批。</sub></td>
  </tr>
  <tr>
    <td width="34%" valign="top">
      <a href="./docs/assets/readme/mobile-chat.png"><img src="./docs/assets/readme/mobile-chat.png" alt="iPhone 上的 Nini 渲染 Markdown：标题、列表、行内代码、代码块与链接" width="300"></a>
    </td>
    <td width="66%" valign="top">
      <a href="./docs/assets/readme/ipad.png"><img src="./docs/assets/readme/ipad.png" alt="横屏 iPad 上的 Nini：会话列表与对话两栏布局" width="560"></a>
    </td>
  </tr>
  <tr>
    <td><sub><b>iOS / Android</b> —— 流式 Markdown、审批、文件，以及真 PTY。</sub></td>
    <td><sub><b>iPad</b> —— 两栏布局、键盘快捷键，不是拉伸的手机界面。</sub></td>
  </tr>
  <tr>
    <td colspan="2">
      <a href="./docs/assets/readme/desktop.png"><img src="./docs/assets/readme/desktop.png" alt="macOS 上的 Nini 桌面端：原生窗口内嵌同一份 Web 控制台" width="900"></a>
    </td>
  </tr>
  <tr>
    <td colspan="2"><sub><b>macOS / Windows</b> —— Tauri 外壳包住同一份控制台：托盘、原生通知、深链、开机自启。</sub></td>
  </tr>
</table>

## 它能做什么

### 把全部状态留在你的机器上

`nini-service` 是唯一状态源：会话、消息、part、事件、工具调用、权限决议、文件树 / 内容 /
diff、PTY、provider 与 MCP 进程都在这里，落本地 sqlite 与工作区目录。杀掉任何一个客户端再
重启，业务状态都不会丢，因为客户端本来就不持有它。

### 从准确的序号续传

每个事件带全局单调 `seq`，先落库再推送。冷启动的客户端先取一次会话快照，再用
`?since=<last_seq>` 连 WS；daemon 补发缺口后切到 live。缺口超过重放上限时，客户端收到
`resync.required`，用快照重建，而不是悄悄跳过。历史消息先取尾部（`limit`），再往前翻页
（`before`），所以十万条消息的会话打开时停在最新的回合，不是从头加载。

### 批一次、批一轮，或批整个会话

`read` / `grep` / `glob` 不问；`write` / `edit` / `bash` 要审批。请求广播到所有在线端，
答案带作用域：

- `once`：只批当前这次调用；
- `turn`：本回合内同一工具自动放行；
- `session`：本会话内同一工具自动放行，直到会话结束或 daemon 重启；
- `turn` 加 `tool="*"`：本回合所有工具放行。

命中作用域时，daemon 直接放行并发出 `permission.resolved{by:"policy"}`。超时拒绝记为
`by:"system", reason:"timeout"`，不会伪装成人类批准。单回合工具轮次默认 32，可用
`NINI_MAX_ITERATIONS` 覆盖。

<p align="center">
  <img src="./docs/assets/readme/web-approval.png" alt="网页控制台的审批弹窗：工具名、参数、允许 / 拒绝，以及本次或本回合的作用域选项" width="820">
</p>
<p align="center"><sub>一次请求，多种作用域：只批这次、本回合这个工具、本回合所有工具，或整个会话。</sub></p>

### 不开放端口，也能连到 NAT 后面的机器

daemon 主动向 relay 发起出站 WebSocket。客户端用 10 位 Crockford 配对码接入（默认 300 秒），
或者用首次路由后签发的 7 天 `client_token` 重连。不需要入站端口、动态 DNS 或自签证书。

relay 拿不到明文。daemon 与客户端连接时会协商一份新的端到端密钥，之后每个帧在离开
本机前就已加密。relay 只转发不透明密文：读不到提示词、文件与工具输出，不持久化帧，
也不存客户端 IP（IP 只用于限流）。握手失败或被篡改会被拒绝，没有明文降级。PTY 走同一条通道。

### 看文件与 diff，开一个真终端

文件 API 提供目录树、文件内容与未提交 diff。保存用 `expected_hash` 乐观锁：文件在别处被改过
就返回 409，不静默覆盖。Web / 桌面控制台有树、预览、编辑器与 diff；移动端 V1 只读浏览。

PTY 是真 shell。直连走 `POST /api/pty` 加独立 PTY WebSocket；中继走同一条加密桥上的
`pty.open/input/resize/close` 控制帧。单连接最多 4 个 PTY，单帧上限 32 KiB。

<p align="center">
  <img src="./docs/assets/readme/mobile-terminal.png" alt="手机 App 里的真 shell：ls 输出、echo hi、Ctrl+C 按钮与键盘上方的命令行" width="300">
</p>
<p align="center"><sub>同一台机器上的 PTY 搬到手机上：真 shell、真输出，<code>Ctrl+C</code> 一键可达。</sub></p>

### 隔离工作区与身份

一个工作区 profile 是 `~/.nini/workspaces/<name>` 下的目录，带自己的 token、sqlite 与身份
文件（`IDENTITY.md`、`SOUL.md`、`USER.md`、`MEMORY.md`）。每个项目还可以带 `AGENTS.md`
指令文件（全局 home、项目根与到会话 cwd 的各级子目录，见 [`docs/AGENTS.md`](./docs/AGENTS.md)）。
开放 skill 放在项目的 `.nini/skills/<name>/SKILL.md` 或 `<NINI_HOME>/skills/<name>/SKILL.md`
（优先级 `project > nini > remote`，不再导入 opencode）；`@skill:<name>` 只引导模型调用
`skill` 工具按需加载正文，`nini skill list|validate|new` 与 `nini agents init|validate`
在本地管理两者（见 [`docs/CLI.md`](./docs/CLI.md)）。
切换工作区就是用新的 `NINI_HOME`
重启 daemon；CLI 与 macOS 外壳读写同一套布局。这是文件系统隔离，不是账号系统。

### 带你自己的 MCP 与模型

MCP 连接器由 daemon 管理（`/api/mcp/**`、`~/.nini/mcp.json`，0600），CLI 与桌面都有管理
界面。V1 只支持 stdio MCP；远程 MCP 在导入时跳过，需要另行配置。

模型走 OpenAI 兼容接口。`~/.nini/providers.json` 保存 provider 与默认模型；解析优先级是
环境变量、`providers.json`、内置 echo 运行时。Web 与移动端的选择器调用
`PUT /api/providers/default`，写入配置并热切换运行时，**对新会话生效**。`nini model use`
写同一个文件，并提示重启 daemon。密钥不要求落盘：默认写 `api_key_env` 引用。

<table>
  <tr>
    <td width="52%"><a href="./docs/assets/readme/web-provider.png"><img src="./docs/assets/readme/web-provider.png" alt="在网页控制台添加 provider：名称、Base URL、API Key、模型清单与连接测试" width="100%"></a></td>
    <td width="48%"><a href="./docs/assets/readme/web-model.png"><img src="./docs/assets/readme/web-model.png" alt="按 provider 分组的模型选择器，显示上下文与输出上限" width="100%"></a></td>
  </tr>
  <tr>
    <td><sub><b>接入 provider</b> —— 名称、Base URL、密钥、模型清单；先测再存。</sub></td>
    <td><sub><b>切换模型</b> —— 按 provider 分组，带上下文与输出上限；新会话立即生效。</sub></td>
  </tr>
</table>

### 导入 opencode，而不是手工迁移

`nini import opencode` 只读 `~/.local/share/opencode/opencode.db`，把会话、消息与 part 映射
进 Nini。它是幂等的：第二次运行新增 0 个会话、0 条消息，游标保证增量导入只处理新增内容。
配置导入覆盖本地 MCP 与默认模型建议；auth token 与 key 不导入。
`nini provider import opencode|ccswitch` 导入 provider，除非显式 `--store-key`，否则不写明文
密钥。

本地一次实测：685 个会话、108,994 条消息（跳过非对话记录后映射 100,797 条）导入耗时
14.9 秒；重跑新增 0 行。细节见 [`docs/IMPORT_OPENCODE.md`](./docs/IMPORT_OPENCODE.md)。

### 用指令与上下文来写

输入框是一条命令行，不是一张表单。`/` 在输入框上方内联列出命令（`/new`、`/model`、
`/sessions`、`/clear`、`/stop`、`/import`…），`@` 列出文件，`!cmd` 在当前会话的 PTY 里
执行一次性命令。列表贴在输入框上方、不是模态窗口，`Esc` 收起；`Enter` 发送，
`Shift+Enter` 换行。在 TUI 里 `@` 还会列出 **Skills**，`@skill:<name>` 只注入一条
「调用 `skill` 工具」的短引导（正文按需加载，不再急切注入）；`#note` 追加到工作区的 `MEMORY.md`。

<p align="center">
  <img src="./docs/assets/readme/web-at.png" alt="网页输入框上方的 @ 文件内联列表：目录、文件与键位提示" width="860">
</p>
<p align="center"><sub><code>@</code> 在输入框上方打开内联文件列表。不弹模态，不丢草稿。</sub></p>

### 用一套与 opencode 对齐键位的 TUI 工作

不带子命令的 `nini` 打开全屏 TUI：会话侧栏、流式 markdown、工具卡、命令面板、模型与 agent
列表。action ID 与默认键位对齐 opencode（MIT），所有绑定都能在 `~/.nini/config.toml` 覆盖。
TUI 是本仓库自己实现的，不是复制 opencode 源码。

它天生是懒加载的：启动只拉会话列表，打开会话才拉最新 50 条，上滚按页向前补并保持阅读位置；
内存里只缓存 3 个会话，单会话最多 500 条。在 703 个会话、10.3 万条消息的库上，冷启动到可
输入是 **168ms**，RSS 56MB。

<table>
  <tr>
    <td width="50%"><a href="./docs/assets/readme/tui-slash.png"><img src="./docs/assets/readme/tui-slash.png" alt="档案馆深色主题 TUI，输入框上方是内联斜杠命令列表" width="100%"></a></td>
    <td width="50%"><a href="./docs/assets/readme/tui-light.png"><img src="./docs/assets/readme/tui-light.png" alt="纸感浅色主题 TUI，流式 Markdown 与工具卡" width="100%"></a></td>
  </tr>
  <tr>
    <td><sub><b>深色</b> —— <code>/</code> 在输入框上方补全命令。</sub></td>
    <td><sub><b>纸感</b> —— 同一个会话的浅色配色；<code>NINI_THEME</code> 或配置切换。</sub></td>
  </tr>
</table>

TUI 的 diff 查看器与常驻终端面板仍是 stub；`!cmd` 跑的是一次性 PTY，完整的 diff 与终端
面板在 Web / 桌面控制台。

### 让 agent 操作 macOS（需主动开启）

`nini-computer-use` 是一个 stdio MCP server，提供 9 个工具：截图、列窗口、移动鼠标、单击、
双击、拖拽、输入文本、按键、滚动。它只支持 macOS，需要「辅助功能」与「屏幕录制」权限，
会拒绝受保护 App，每次调用向 `~/.nini/computer-use/audit.jsonl`（0600）写一条审计。它默认
不开启，桌面的屏幕预览窗口仍在规划中。

### 在需要决定时通知你

macOS 外壳监听 `/ws`，在 `permission.requested` 时弹原生通知；`message.completed` 且窗口不在
前台时提示「回合完成」。Web 控制台只有页内 toast。移动端 V1 没有推送：退到后台会断开事件流
以省电，回到前台按游标续传；只有你自行加入 `expo-notifications` 并接上适配器时，才有本地
通知。

## 安全模型

**已经做到的：**

- 单一长期 token 在 `~/.nini/token`（0600），HTTP 用 `Authorization: Bearer`，WS 用
  `?token=`；`nini token` 可轮换。
- daemon 默认只绑 `127.0.0.1`。绑 `0.0.0.0` 会打印警告和带 token 的访问 URL；能访问端口
  且拿到 token 的人就能读工作区、跑命令。
- 文件 API 与工具路径会 `resolve()` 后限制在工作区内，越界 403；写入用 `expected_hash`，
  冲突返回 409。
- 中继链路在 daemon 与客户端之间做端到端加密；握手失败或被篡改会被拒绝，没有明文降级。
  具体构造与威胁模型见 [`docs/adr/0002-relay-security.md`](./docs/adr/0002-relay-security.md)。
- 配对码由 daemon 生成，relay 只存单向指纹，不存配对码本身；relay 无数据库、无 payload、
  无 IP 存储。

**没有做到的 —— 在相信「加密」这个词之前先读：**

- E2E 防的是 relay 读取。**持有配对码或 `client_token` 的人就是合法客户端，能解密。**
  把配对码当密码对待。
- 威胁模型文档记录了剩余边界（会话密钥生命周期、重放处理与可用性）。E2E 保护机密性，
  不保护可用性。
- relay 可以丢帧、延迟或断开连接。
- E2E 不防端点失陷（你用户会话里的恶意进程、被攻陷的手机、被篡改的构建）。
- 工作区边界**不是** OS 沙箱。`bash` 以你的用户权限运行；审批作用域决定它是否运行，不决定
  它能访问什么。

完整威胁模型：[`docs/adr/0002-relay-security.md`](./docs/adr/0002-relay-security.md)。

## 与 opencode 的关系

Nini 不是 opencode 的 fork，也不内嵌 opencode。它是可以放在你已有 agent 前面的控制面：

- `nini import opencode` 导入会话 / 消息与本地 MCP 配置；
- `nini provider import opencode` 与 `nini provider import ccswitch` 导入 provider；
- TUI 的 action ID 与默认键位对齐 opencode 的 keymap（MIT），实现独立；
- 如果你想用 opencode 的终端界面，可以在 Nini 的 PTY 里运行它，同时由 Nini 持有会话状态与
  审批。

Nini 不复制 opencode 的托管免费模型，也不声称自己是更好的 agent。如果你只在一个终端前工作、
从不离开，opencode 本身就够用。Nini 面向的是「agent 要继续跑，而人已经在别处」的场景。

## 状态、限制与路线

版本 `0.1.0`，首个公开快照。除特别标注外，下面的数字产自 2026-12-03；命令都在仓库里。

| 证据 | 结果 | 来源 |
| --- | --- | --- |
| Python 测试 | **1359 passed**，142.05 秒 | `uv run pytest -q`（2026-12-03） |
| 三端中继 E2E | **8/8 步**，4.8 秒；重连 0 缺帧 / 0 重复 | `scripts/e2e_three_ends.py`（2026-12-03） |
| 中继加密 | **13/13 检查**；relay 侧 22 个 payload，0 泄露；握手 7.2ms；seal 0.002ms / open 0.001ms | `scripts/e2e_e2e_crypto.py`（2026-12-03） |
| 中继 PTY | **11 项检查**；第 5 个 PTY 被拒，连接仍可用 | `scripts/e2e_pty_relay.py`（2026-12-03） |
| 幂等写入 | 5 个并发 prompt → 1 条消息；20 次重连、231 帧、`seq` 连续 1..231 | `scripts/e2e_dedupe.py`（2026-12-03） |
| opencode 导入 | 685 会话 / 108,994 消息 / 映射 100,797 条，14.9 秒；重跑 0 新增 | `scripts/e2e_import_opencode.py`（2026-12-03） |
| Web 真链路 | **54/54 检查**（直连 + 中继、审批弹窗、文件、PTY） | `node apps/web/scripts/e2e-real-service.mjs`（2026-12-03） |
| Web 响应式 E2E | 390 / 430 / 768 / 1024 / 1440 下 **151/151 检查** | `node apps/web/scripts/e2e-responsive.mjs`（2026-12-03） |
| TUI 冷启动 | **168ms** 到可输入，RSS 56MB，启动 2 个请求 / 0 次 snapshot（703 会话、10.3 万消息） | `apps/nini-cli/scripts/tui_lazy_bench.py`（2026-12-03） |
| 移动端测试 | **13 套 / 98 条**，0 失败；`tsc` 与 `expo export` 通过 | `pnpm -C apps/mobile test`（2026-12-03） |

**已知限制（不是路线承诺）：**

| 领域 | 限制 |
| --- | --- |
| Windows | 预览：同一个 Tauri 外壳，NSIS / MSI 安装包、托盘与自启；未签名，SmartScreen 会警告。尚无代码签名证书。 |
| 移动端 | 只有 Expo 工程；没有 App Store / Play 包，没有推送通道。本地通知需要自行加入 `expo-notifications`。 |
| macOS App | 未签名、未公证；需要右键 → 打开，或清除 quarantine 属性。 |
| 团队使用 | 没有账号、角色或按用户隔离。拿到同一个 token / 配对码的人权限相同。 |
| 中继 | 无 PFS 轮换、密码层不拒绝重放、可被拒绝服务。多实例注册可用 Redis，但活连接不跨实例路由。 |
| Web 文件 | 超过 2 MiB 的文件不在浏览器渲染；请用 CLI 或桌面端。 |
| TUI | diff 查看器与内嵌终端是 stub；排队发送、会话 fork / share 未实现；重命名只改显示。 |
| CLI | 没有 `nini stop`，没有独立的文件或 PTY 子命令。 |
| 协议类型 | TypeScript 类型是 pydantic 模型的手抄镜像；Schema 驱动的代码生成仍在规划中。 |

**规划中，尚未交付：** Schema 生成 TS 类型；relay 帧计数器；跨实例中继路由；TypeScript SDK
的中继桥接；移动端商店包与推送。列出来是为了避免被误认为现有能力。

## 仓库结构

```text
apps/
  nini-service/   FastAPI daemon：唯一状态源
  nini-cli/       Typer CLI 与 Textual TUI
  nini-relay/     无状态中继：配对哈希、通道、心跳
  web/            React + Vite 控制台
  mobile/         Expo React Native 客户端（iOS + Android）
  desktop/        Tauri 2 macOS 外壳
  nini-computer-use/  macOS 屏幕 / 输入的 stdio MCP server
packages/
  nini-protocol/  pydantic 模型 + JSON Schema（唯一定义）
  nini-core/      agent 运行时：事件总线、sqlite store、provider、工具、权限
  nini-client/    Python 客户端 SDK
  nini-sdk-ts/    TypeScript 客户端 SDK
docs/
  protocol/       冻结的契约 v1
  adr/            架构与安全决策
  product/        功能描述
  brand/          定位、文案、品牌系统
```

状态边界见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)，线协议见
[`docs/protocol/contract-v1.md`](./docs/protocol/contract-v1.md)，常见问题见
[`docs/FAQ.md`](./docs/FAQ.md)。

## 许可

MIT。全文见 [`LICENSE`](./LICENSE)。Copyright (c) 2026 Nini contributors。

贡献指南：[`CONTRIBUTING.md`](./CONTRIBUTING.md)。安全问题：[`SECURITY.md`](./SECURITY.md)。
