# Nini

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

**把你的编码 agent 放在一台机器上，从终端、浏览器、手机和 macOS 桌面远程控制它。**
一个 daemon 独占全部状态（会话 / 事件 / 工具 / 权限 / 文件 / PTY），CLI、Web 控制台、
iOS / Android App 和 macOS 桌面壳都只是同一份协议上的瘦客户端；服务在 NAT 后面时，
经 relay 打洞接入，链路端到端加密。

Nini is MIT licensed.

---

## 架构

```
                          同一份协议（packages/nini-protocol, PROTOCOL_VERSION=1）
                                    事件 seq 单调递增 · 断线 since 重放
        ┌──────────────────────────────┐
        │        nini-service          │   唯一状态源：会话 / 消息 / 事件 /
        │  FastAPI daemon  :4096       │   工具 / 权限 / 文件 / PTY / sqlite
        │  nini_core runtime (agent)   │
        └───┬──────────┬───────────┬───┘
            │          │           │
   REST + WS│          │ outbound  │ REST + WS (loopback)
            │          │ wss /v1/agent
            │          ▼
            │   ┌──────────────┐         经 relay 的客户端只看到一条 WS：
            │   │  nini-relay  │ :4097   事件帧 + {"type":"rpc"} 写通道（§15）
            │   │ 只见密文      │
            │   └───┬──────┬───┘
            │       │      │ wss /v1/client?h=<code_hash>
            │       │      ├─────────────┐
            ▼       ▼      ▼             ▼
        ┌────────┐ ┌──────────┐  ┌──────────────┐
        │nini-cli│ │ apps/web │  │ apps/mobile  │
        │Typer   │ │React+Vite│  │ Expo RN      │
        └────────┘ └──────────┘  │ iOS/Android  │
                                  └──────────────┘
```

桌面端（macOS，Tauri 2）不新增协议链路：它内嵌 `apps/web`，复用图中的 web 链路。

铁律（契约 `docs/nini/protocol/20261202-nini-contract-v1.md`）：

1. 所有状态变更只经 service；CLI / web / mobile / desktop / relay 不存业务状态。
2. 每个事件带单调 `seq`；客户端用 `since=seq` 重放，各端看到同一条流。
3. 协议模型只在 `packages/nini-protocol` 定义一次。

## 三种连接方式

| 方式            | 适用                            | 传输                                                  | 怎么连                                                     |
| --------------- | ------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------- |
| **直连**        | 本机 / 同网段 / VPN             | `http(s)` REST + `ws` `/ws`（PTY 走 `/api/pty/{id}`） | 填 service 地址 + `~/.nini/token`                          |
| **中继**        | service 在 NAT 后，只能主动外联 | 一条 relay WS：**端到端加密**的事件帧 + `rpc` 写通道  | service 侧 `nini pair` 取 10 位码（`XXXXX-XXXXX`），客户端填 relay 地址 + 码 |
| **开发 / Mock** | 无后端演示 UI                   | Vite dev + 内存假 service（`?mock=1`）                | `make dev` 或 `pnpm -C apps/web dev` 后打开 `/?mock=1`     |

中继模式下 REST 自动降级为 `{"type":"rpc","id","method","path","body"}`，客户端代码
无感知；`/health` 在 `/api/` 之外，所以中继用 `GET /api/info` 探活。PTY 需要独立 WS，
中继模式不支持（用直连或 CLI）。

## 安装 Nini

只装一个东西：`nini`。它同时包含 CLI 与本地守护进程（`nini serve`），不需要单独安装
`nini-service`——和 opencode 一样，用户看到的是一个 app。

```bash
# 一条命令：构建 → 装到独立 venv → 链到 ~/.local/bin/nini
git clone https://github.com/xusai2014/Nini.git && cd Nini
./scripts/install-cli.sh

# 或者不 clone，直接装
curl -fsSL https://raw.githubusercontent.com/xusai2014/Nini/main/scripts/install-cli.sh | bash -s -- --from-git
```

依赖只有 `uv`（脚本会自动准备 Python 3.12）。装完即可：

```bash
nini              # 全屏 TUI（合入后）
nini serve --detach
nini run "hello"
```

> 自建中继才需要额外的 `nini-relay`；普通用户不用装。
> PyPI / Homebrew / 单文件二进制尚未发布；当前通过本地 wheel 安装，升级时重跑脚本即可。

## 5 分钟上手

```bash
# 依赖：Python 3.12（uv 管理）+ Node >= 24 + pnpm 10
git clone <repo> && cd nini
uv sync            # Python workspace（service / cli / relay / core / protocol / client）
pnpm install       # web / mobile / SDK

make lint          # ruff + eslint + prettier，一次跑全绿
make test          # pytest 548 项（2026-12-02）+ web/sdk tsc
make e2e           # 真 service + 真 relay + 3 个中继客户端的三端互通 E2E

make dev           # service :4096 + web :5173，Ctrl-C 一起停
open http://127.0.0.1:5173/      # 连接页：填 http://127.0.0.1:4096 + token
cat ~/.nini/token                # 直连需要的 token
```

经中继（service 仍在本机时也适用，用来验证 NAT 链路）：

```bash
# 终端 A：起 relay
uv run nini-relay --host 127.0.0.1 --port 4097 --text-logs

# 终端 B：让 service 主动连 relay
NINI_RELAY_URL=ws://127.0.0.1:4097 uv run python -m nini_service --port 4096

# 终端 C：取配对码（300s 有效，10 位 Crockford；默认可被多端同时使用）
uv run nini pair
#   pairing code: 7K3QF-M9XZ2
```

浏览器连接页切「中继」，填 `ws://127.0.0.1:4097` 和配对码即可；顶栏会显示
「中继 · <machine_id>」。

## 命令表

CLI 与各端的能力对照（哪项已实现、哪项是 `TODO(N24)`）见 [`docs/CLI.md`](docs/CLI.md)。

| 命令           | 作用                                                                               |
| -------------- | ---------------------------------------------------------------------------------- |
| `make dev`     | service (`:4096`) + web (`:5173`)，一个 Ctrl-C 全停                                |
| `make lint`    | `ruff check` + `ruff format --check` + `eslint` + `prettier --check`               |
| `make test`    | `pytest`（apps + packages）+ `pnpm -r test`（web / sdk tsc）                       |
| `make e2e`     | `scripts/e2e_three_ends.py`：真 relay + 真 service + CLI/Web/APP 三个中继客户端    |
| `make e2e-web` | `apps/web/scripts/e2e-real-service.mjs`：CDP 无头浏览器对真 service（直连 + 中继） |
| `make build`   | Vite/SDK 构建 + Python wheels 到 `dist/`                                           |
| `make format`  | ruff format/fix + prettier --write                                                 |
| `make clean`   | 清 venv / node_modules / 缓存 / dist                                               |

CLI（`uv run nini …`）：

| 命令                          | 作用                                                     |
| ----------------------------- | -------------------------------------------------------- |
| `nini serve [--detach]`       | 启停 service                                             |
| `nini status` / `nini doctor` | 健康与诊断（token / service / 协议 / relay / workspace） |
| `nini ls` / `nini new`        | 列出 / 新建会话                                          |
| `nini run "<prompt>"`         | 发一条 prompt 并流式打印回复                             |
| `nini attach [session]`       | 进入交互式会话                                           |
| `nini token`                  | 查看 / 轮换 token                                        |
| `nini pair`                   | 经 relay 生成 10 位 Crockford 配对码（`XXXXX-XXXXX`）    |

## 运行时

- `nini_core` 是真实 runtime（sqlite + agent 循环 + 工具 + 权限）；不走模型时默认
  `NINI_RUNTIME=stub` 提供确定性的回显运行时，只用于测试。
- 模型走 OpenAI 兼容接口：`NINI_BASE_URL` / `NINI_API_KEY` / `NINI_MODEL`；不配置时
  core 用内置 echo provider。
- 工具：`read` / `grep` / `glob` 自动放行；`write` / `edit` / `bash` 需要审批
  （`permission.requested` → 任一端 `allow`/`deny` → `permission.resolved{by}`）。

## 安全边界（V1）

- **token**：单一长期 token `~/.nini/token`（`chmod 600`），HTTP 用 `Authorization: Bearer`，
  WS 用 `?token=` 或同 header；`nini token rotate` 轮换。
- **默认只绑回环**：`--host 0.0.0.0` 时启动会打印警告与带 token 的访问 URL——能访问端口且
  拿到 token 的人就能读你的工作区、跑命令。
- **工作区沙箱**：文件 API 与工具路径都被 `resolve()` 后限制在 workspace 内，越界 403；
  写入用 `expected_hash` 做乐观锁（409 冲突）。
- **中继**：TLS + **端到端加密**（契约 v1.3 §17：X25519 + HKDF-SHA256 + AES-256-GCM，
  relay 只见密文与 `code_hash`，握手中断一律失败、不降级）；配对码由 service 生成（10 位
  Crockford，`single_use=false` 默认可多端复用），`machine_key` 可轮换（§19），重连用 relay
  签发的 `client_token`（§22，TTL 7 天）。relay 不落库、不存 IP；状态默认在进程内存，可切
  `NINI_RELAY_BACKEND=redis` 共享（§20）。
  **威胁模型边界**：E2E 只防 relay 读取——**持有配对码的任何人可接入并解密**；连接内不轮换
  密钥（无 PFS 轮换），也没有帧内重放保护。细节见 `docs/adr/0002-relay-security.md`。
- **移动端随机数**：`apps/mobile/index.ts` 第一行 `import 'react-native-get-random-values'`
  （Hermes 没有 WebCrypto）。缺该原生模块时（如 Expo Go）入口会禁用 `Math.random` 回退，
  SDK 明确报 E2E 不可用，请用 dev build。`~/.nini/pairing.json`（0600）只存配对码的
  sha256，用于 service 重启后的 `?ct=` 重连。
- **帧上限**：relay 单帧 8 MiB（RPC body 8 MiB − 8 KiB 信封余量）；web 读取超过 2 MiB 的
  文件不渲染，提示用 CLI。

## 仓库结构

```
apps/
  nini-service/   FastAPI daemon（唯一状态源；/ws、RPC、PTY、files、relay 客户端、/api/mcp 连接器）
  nini-cli/       Typer CLI（serve/status/ls/new/run/attach/token/pair/doctor）
  nini-relay/     公网 relay（配对码哈希、通道多路复用、心跳、限流；只见密文）
  web/            React + Vite 控制台（直连 / 中继 / mock 三种传输）
  mobile/         Expo React Native App（iOS + Android，直连 / 中继，含 RPC 写通道）
  desktop/        Tauri 2 macOS 壳（本地 service 管理 / 托盘 / 通知 / 快捷键 / 深链 / 多窗口）
packages/
  nini-protocol/  pydantic 协议模型 + JSON Schema（唯一真源）
  nini-core/      agent 引擎：事件总线、sqlite store、provider、工具、权限
  nini-client/    Python 客户端 SDK（CLI 使用）
  nini-sdk-ts/    TypeScript 客户端 SDK（web/mobile 后续收敛目标）
scripts/          dev.sh / smoke_service.sh / e2e_relay.py / e2e_three_ends.py
deploy/           relay 的 Dockerfile + compose 示例
docs/
  adr/            架构与安全决策记录（0001 架构 / 0002 relay 安全 / 0003 桌面-CLI 对等）
  CLI.md          CLI 与各端能力矩阵
  OPERATIONS.md   部署 relay、守护 service、日志与排障
```


## 桌面端（macOS，Tauri 2）

桌面端是五个端之一（CLI / Web / iOS / Android / macOS），构建与验收清单见
[`apps/desktop/README.md`](apps/desktop/README.md)。

`apps/desktop` 把 `apps/web` 的控制台原样装进一个原生窗口，并补上浏览器给不了的能力。
Rust 侧不实现协议，只做外壳：窗口、托盘、通知、快捷键、开机自启、`nini://` 深链、
多窗口、文件拖拽、单实例；所有业务状态仍然只存在于 `nini-service`。

功能与代码位置：

| 能力 | 行为 | 位置 |
| --- | --- | --- |
| 窗口 | 1280×860、最小 960×600、深色标题栏；dev 载 `http://localhost:5173`，打包载 `apps/web/dist` | `src-tauri/src/windows.rs`、`tauri.conf.json` |
| 本地服务 | 启动探测 `NINI_HOME/token` + `127.0.0.1:4096`；已在跑且 token 匹配就复用，否则 `nini serve --detach`（缺失时 `uv run nini serve --detach`） | `src-tauri/src/service.rs` |
| 托盘 | 打开窗口 / ●运行中 / ○未运行 / 启动 / 停止 / 重启 / 打开日志 / 连接器… / 新建窗口 / 重置并连接本地服务 / 快捷键 / 开机自启 / 退出；每 5 s 探活刷新 | `src-tauri/src/tray.rs` |
| 通知 | tokio-tungstenite 直连 `/ws?token=…`；`permission.requested` → 「Nini 需要你审批：<tool>」，`message.completed` 且窗口不在前台 → 「回合完成」；断线 5 s 重连 | `src-tauri/src/notify.rs` |
| 全局快捷键 | `CmdOrCtrl+Shift+N` 唤出/聚焦窗口，托盘可关 | `src-tauri/src/tray.rs` |
| 开机自启 | `autostart` LaunchAgent，托盘勾选，状态写回 `NINI_HOME/desktop-settings.json` | `src-tauri/src/tray.rs`、`src-tauri/src/settings.rs` |
| 深链 | 注册 `nini://`；`nini://pair?code=…&relay=…` 聚焦窗口并派发 Tauri 事件 `nini://pair`（web 侧监听即可，当前不改 web） | `src-tauri/src/windows.rs`、`Info.plist` |
| 多窗口 | 托盘「新建窗口」各开一个 webview，共享同一 service（label `win-N`） | `src-tauri/src/tray.rs` |
| 拖拽 | 窗口收到文件后派发事件 `nini://files`（payload `{ paths: [...] }`） | `src-tauri/src/windows.rs` |
| 连接器 | 托盘「连接器…」独立窗口：MCP 列表（状态点 / 工具数 / 错误）、启停重启、日志、JSON 模板 + `PUT` 校验、只读工具自动放行；全部走 `/api/mcp/**`，不另存状态 | `src-tauri/src/connectors.rs`、`src-tauri/src/connectors_ui.html`、`nini-service/nini_service/mcp_api.py` |
| 单实例 | 第二次启动只聚焦已有窗口，并把 `nini://` 参数转交 | `src-tauri/src/main.rs` |

启动 / 打包：

```bash
make desktop-dev      # pnpm -C apps/desktop tauri dev（自动起 Vite :5173）
make desktop-build    # 先 pnpm -C apps/web build，再 tauri build --debug
open apps/desktop/src-tauri/target/debug/bundle/macos/Nini.app
```

- 首次编译需要几分钟（Rust 依赖），产物在
  `apps/desktop/src-tauri/target/debug/bundle/macos/Nini.app`，日志在
  `$NINI_HOME/logs/service.log`。
- 想在不碰本机服务的情况下试：`NINI_HOME=/tmp/nini-desktop-try NINI_PORT=4096 open -n Nini.app --env NINI_HOME=… --env NINI_PORT=…`。
  桌面壳只在 token 匹配时复用端口上的服务，识别到别的进程占用端口或 token 不匹配会报错而不清理。
- 验证钩子：`NINI_DESKTOP_SNAPSHOT=/tmp/nini.png` 启动时会在窗口内 `WKWebView.takeSnapshot`
  写一张 PNG（不依赖屏幕录制权限），也提供 `nini_desktop_snapshot` 命令。

已知限制：

- **未签名、未公证**，首次打开需要右键 → 打开，或 `xattr -dr com.apple.quarantine Nini.app`；
  debug 包直接 `open` 即可。
- 通知的「点击打开窗口」受 `tauri-plugin-notification` 能力限制：点击横幅会激活 App，
  由 `RunEvent::Reopen` 聚焦窗口；无法在 Rust 侧拿到单条通知的点击回调。
- `nini://` scheme 只有从 `.app` 启动时才会注册到 LaunchServices；`tauri dev` 下需要显式
  `open "nini://pair?code=…"` 才能触发同一套 `on_open_url` 逻辑（单实例转交亦然）。
- 打包载入的是编译期嵌入的可执行文件资源（Tauri 2 的 `frontendDist` 行为），不是运行时可改的
  `Contents/Resources` 目录；改 web 需要重新 `tauri build`。
- 停止服务优先 `nini stop`（当前 CLI 还没有该子命令，会回退到 `service.pid` + SIGTERM/SIGKILL）；
  没有 pid 文件却占着端口的进程一律不动。

## 验收现状（2026-12-02）

| 层         | 证据                                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------------- |
| Python     | `pytest` 548 passed（protocol 121 / core 85 / service 125 / relay 130 / cli 82 / client 5，2026-12-02）          |
| TS         | web / sdk `tsc --noEmit` 通过；mobile `tsc` + 单测 + `expo export` 通过                                          |
| 三端互通   | `make e2e` 8/8 步：三端 hello/seq 一致、同一 delta 流、跨端审批 `by=web`、跨端 abort、`since` 重连 0 缺帧 0 重复 |
| Web 真链路 | `make e2e-web` 49/49：真 service 直连 + 真 relay 中继，建会话 / 流式 / 审批 / 写文件 / 改文件 / PTY              |

## 已知限制（与契约的偏差）

| 偏差                                                     | 现状                                                                                                                                          | 计划                                                                 |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| TS 类型是手抄镜像                                        | `nini-sdk-ts/types.ts`、`web/src/lib/types.ts`、`mobile/src/api/types.ts` 与 pydantic 模型对齐，但未从 JSON Schema 生成（契约 §0 期望“导出”） | 把 `packages/nini-protocol/schema/*.json` 接进代码生成，替换手抄类型 |
| relay 密文无帧计数器（重放）                              | relay 已只见密文（§17 X25519 + HKDF + AES-GCM，N12 完成）；同一通道内重放旧密文仍是空白                                        | AAD/计数器或按 rpc id 去重                                           |
| relay 多实例路由                                        | `RedisRegistry` 已可共享 machine / code hash / client_token（§20），但活连接仍留在接收它的进程内，跨实例路由需 presence/pubsub | 见 `docs/adr/0002-relay-security.md` 的剩余风险清单                   |
| mobile / web 未接 `@nini/sdk-ts`                         | SDK 是可用直连客户端但没有 relay 桥接/RPC；两端保留自带 transport（`TODO(N8)`）                                                               | 把 relay 能力并入 SDK 后统一                                         |
| ~~中继模式不支持 PTY~~                                    | 已支持（§18）：`pty.open/input/resize/close` 走同一条桥接 WS，输出仍为 `pty.data`/`pty.exit` 事件；单连接最多 4 个、单帧 ≤32 KiB | —                                                                    |

## License

MIT. 全文见 [`LICENSE`](LICENSE)；Copyright (c) 2026 Nini contributors。

Contributions: see [CONTRIBUTING.md](CONTRIBUTING.md)
