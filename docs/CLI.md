# CLI 与各端能力矩阵

- 状态：现行（对应 ADR-0003「桌面端与 CLI 功能对等」）
- 日期：2026-12-02
- 依据：代码实测（`apps/nini-cli`、`apps/web`、`apps/mobile`、`apps/desktop`、`apps/nini-service`、`packages/nini-core`）

本文件登记每一项**能力**在各端是否存在可达路径。ADR-0003 的要求是「能力对等、交互不同」：
任何能力都必须有 CLI 可达路径与桌面端可达路径，不允许只存在于 GUI。

图例：

- ✅ 已实现，下面注明了入口。
- ⚠️ 部分实现，注明了缺什么。
- `TODO(N24)` 尚未实现，不是「规划中已交付」，不要当成已支持。

## 能力矩阵

| 能力 | CLI 命令 | 桌面入口（Tauri 2） | Web 控制台 | 移动端（RN） |
| --- | --- | --- | --- | --- |
| 会话 / 流式 | ✅ `nini ls` / `new` / `run` / `attach`；`run --json` 输出 NDJSON | ✅ 会话列表 + 对话面板（内嵌 web） | ✅ `SessionList` + `ChatView`（WS 事件流） | ✅ `SessionsScreen` + `ChatScreen`（WS 事件流） |
| 审批 | ✅ `run` / `attach` 交互式 allow/deny；`--yes` 全放行、`--no-input` 全拒绝 | ✅ `PermissionModal` + `notification` 横幅 | ✅ `PermissionModal`（`permission.requested` → 决策） | ✅ `PermissionBar` |
| 文件 | ⚠️ 无独立 `nini file` 子命令；会话内由 agent 的 `read`/`write`/`edit` 工具间接读写。`TODO(N24)` 文件浏览/编辑命令 | ✅ `FilePanel`（预览 / 编辑 / diff） | ✅ `FilePanel`：树、内容、`PUT` 保存、diff | ⚠️ `FilesScreen` 只读浏览；`TODO(N24)` 移动端编辑 |
| 终端（PTY） | `TODO(N24)` 无本地 PTY 子命令（`attach` 是对话，不是 shell） | ✅ `TerminalPanel`（直连 `/api/pty`；中继走桥接 WS 的 `pty.*`） | ✅ `TerminalPanel`：直连 `/api/pty` 或中继 WS `pty.*`（§18） | `TODO(N24)` 无终端页 |
| 工作区 | `TODO(N24)` 无 `nini workspace` 子命令；工作区由 `NINI_WORKSPACE` / 配置决定 | ⚠️ 顶栏只显示 `server.workspace`，无切换器；`TODO(N24)` 工作区切换 | ⚠️ 顶栏只显示工作区名；`TODO(N24)` 切换器 | `TODO(N24)` |
| MCP 连接器 | `TODO(N24)`：`nini_core.mcp.McpManager` 已存在且可 opt-in，但未接 service / CLI，无 `nini mcp` 子命令 | `TODO(N24)` | `TODO(N24)` | `TODO(N24)` |
| computer-use | `TODO(N24)` 仓库内无实现 | `TODO(N24)` | `TODO(N24)` | `TODO(N24)` |
| 通知 | ⚠️ 无系统通知；脚本侧用退出码与 `--json` 判定结果 | ✅ `src-tauri/src/notify.rs`：`permission.requested` / `message.completed` 系统横幅 | ⚠️ 仅页面内 `Toasts`；`TODO(N24)` 浏览器通知 | `TODO(N24)` 无推送 |
| 自动化 | ✅ `run --json` / `--no-input` / `--yes`、退出码、管道、`nini doctor` | `TODO(N24)` ADR-0003 要求「复制等价 CLI 命令」，当前未实现 | `TODO(N24)` | `TODO(N24)` |

## 逐项说明

### 会话 / 流式

- CLI：`nini run "<prompt>"` 单轮流式；`nini attach [session]` 进入交互式会话。`--json` 把事件流按
  NDJSON 逐行输出，便于管道处理。
- 三端同一条 WS 事件流，事件带单调 `seq`，断线用 `since=seq` 重放。
- 桌面端不重写协议，直接内嵌 `apps/web` 的控制台。

### 审批

- 触发：`permission.requested`；决策：任一端发 `allow` / `deny`，落 `permission.resolved{decision, by}`。
- `by ∈ cli | web | mobile | system`；超时是 `{"decision":"deny","by":"system","reason":"timeout"}`。
- CLI 的两条非交互路径：`--yes`（全部放行）、`--no-input`（全部拒绝，供 CI）。

### 文件

- 服务端 API：`GET /api/files/tree`、`GET|PUT /api/files/content`、`GET /api/files/diff`；
  写入用 `expected_hash` 乐观锁（409 冲突），路径 `resolve()` 后限制在 workspace 内（越界 403）。
- Web / 桌面：`FilePanel` 三态（预览 / 编辑 / Diff），编辑走 `PUT`。
- CLI：目前只能通过 agent 工具操作文件，**没有** `nini file` 这类直接命令 → `TODO(N24)`。
- 移动端：`FilesScreen` 只读浏览 → 编辑 `TODO(N24)`。

### 终端（PTY）

- 服务端：`POST /api/pty` 建会话；控制帧 `pty.open` / `pty.input` / `pty.resize` / `pty.close`，
  输出以 `pty.data` / `pty.exit` 回到事件流（契约 §18）。
- 中继模式同样可用：`pty.*` 控制帧走同一条桥接 WS，输出走 `pty.data` / `pty.exit`（契约 §18）。
- CLI 目前没有 shell 子命令 → `TODO(N24)`。

### 工作区

- 当前 workspace 由 service 启动参数 / `NINI_WORKSPACE` 决定，各端只**显示**，没有切换与管理入口。
- ADR-0003 规划的是 `nini workspace ...` 与桌面「工作区切换器」共用同一份 `~/.nini/workspaces/`，
  两条都还是 `TODO(N24)`。

### MCP 连接器

- `packages/nini-core/nini_core/mcp/` 已有 `McpManager` / client / tools，`Runtime` 支持传入
  `mcp_config_path` 或 `mcp_manager` 做 opt-in（无配置即行为不变）。
- 但 service 未把 MCP 配置暴露成 API/CLI，桌面与移动端也没有连接器入口。
- 因此 CLI `nini mcp ...`、桌面「连接器市场」、共用 `~/.nini/mcp.json` 全部 `TODO(N24)`。

### computer-use

- 仓库内没有 computer-use 实现（无相关模块、工具或服务端接口）。
- ADR-0003 要求它实现为 MCP server / agent 工具，CLI 与桌面共用；当前 `TODO(N24)`。

### 通知

- 桌面端：`src-tauri/src/notify.rs` 用 tokio-tungstenite 直连 `/ws?token=…`，
  `permission.requested` → 「Nini 需要你审批：<tool>」，`message.completed` 且窗口不在前台 → 「回合完成」。
- Web：只有页内 toast，没有 Web Notifications → `TODO(N24)`。
- 移动端：无本地/远程推送 → `TODO(N24)`。
- CLI：不弹系统通知，靠退出码与 `--json` 供脚本判断。

### 自动化

- CLI：`--json`（NDJSON）、`--no-input`、`--yes`、非零退出码、管道、`nini doctor` 诊断。
- 桌面端：ADR-0003 要求把当前操作「翻译」成可复制的 CLI 命令，当前未实现 → `TODO(N24)`。
- Web / 移动端：无脚本化出口 → `TODO(N24)`。

## 维护约定

- 新增 CLI 子命令或桌面入口时，必须先更新本矩阵对应单元格，再进评审（ADR-0003 的验收项）。
- 只有实际能跑通的路径才标 ✅；部分可用标 ⚠️ 并写清缺口；未实现一律 `TODO(...)`，不写「即将支持」。
