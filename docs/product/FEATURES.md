# Nini 产品功能描述

> 用途：官网功能页、应用商店描述、销售一页纸的共同底稿。每条都能指到代码或文档；没有证据的
> 能力不写。
>
> 状态图例：**可用** = 有代码路径且有测试 / E2E 证据；**部分** = 主体可用但有明确缺口；
> **规划中** = 只有设计或 TODO，尚未交付。
>
> 数字口径见文末 §15；文案 key 与中英对照见 [`docs/brand/COPY.md`](../brand/COPY.md)。

---

## 1. 会话接管（Session takeover）

**一句话**：在任意一端打开同一场会话，从最新一条继续，而不是另起一场。

**细节**

- 会话列表来自 daemon 的 `GET /api/sessions`，选中后先取 `GET /api/sessions/{id}/snapshot`
  （会话 + 消息 + `last_seq`），再接 `?since=last_seq` 的 WS，避免快照与订阅之间漏事件。
- 多个客户端可以同时接同一场会话，没有「独占锁」；审批、abort、发消息都是对同一个 daemon
  的操作，结果广播给所有在线端。
- 「接管」不改变归属：没有账号、没有会话所有者字段，也不会把状态复制到客户端；客户端被杀掉
  重启后从 snapshot + replay 恢复。

**适用场景**：通勤路上用手机看白天的任务；在另一台电脑的浏览器里继续同一场对话；桌面端审批、
终端里继续对话。

**证据**：`apps/nini-service/nini_service/routes.py`（`/sessions`、`/snapshot`）；
`apps/web/src/components/SessionList.tsx`、`apps/web/src/store/useStore.ts`；
`apps/mobile/src/screens/SessionsScreen.tsx`；`apps/nini-cli/nini_cli/commands/sessions.py`；
`docs/protocol/contract-v1.md` §11。

**状态**：可用。

---

## 2. 尾部加载（Tail-first history）

**一句话**：十万条消息的会话打开时停在最新回合，往上滚才加载更早的页。

**细节**

- `GET /api/sessions/{id}/messages?limit=N` 返回**最后** N 条，按时间升序；带
  `?before=<oldest_seq>` 返回这一页之前的 N 条，`before` 也接受 `message_id`。
- 响应带 `has_more` 与窗口 `seq`；客户端用窗口 `seq` 作为下一页游标，不猜索引。
- Web 在滚动到接近顶部时自动取上一页，并保持可视锚点；移动端用 `FlatList` 的
  `onEndReached` 取下一页，不在空闲时预取。

**适用场景**：导入的长会话、跑了很多回合的会话、手机弱网下只想先看最新结果。

**证据**：`apps/nini-service/nini_service/routes.py`（`_paged`、`list_messages` 的
`limit` / `before`）；`apps/web/src/store/useStore.ts`（`loadOlder`）；
`apps/mobile/src/screens/ChatScreen.tsx`；`docs/protocol/contract-v1.md` §11。

**状态**：可用。

---

## 3. 批量授权（Scoped approvals）

**一句话**：一次授权可以只批当前调用、批完本轮，或批整个会话，而不是每一步都弹窗。

**细节**

- 作用域由契约定义：`once`（默认）/ `turn`（本回合同一工具）/ `session`（本会话同一工具）；
  另有 `turn + tool="*"` 表示本回合所有工具。未知作用域被服务端 422 拒绝。
- 命中作用域时，daemon 在发出 `permission.requested` 前直接放行，并补发
  `permission.resolved{by:"policy", scope}`；超时拒绝是
  `{decision:"deny", by:"system", reason:"timeout"}`。
- UI 把「更长授权」放在二级菜单里，避免快速回车误放大权限；Web 的 `A` 需要 Shift，CLI 的
  非交互路径是 `--yes` / `--no-input`。单回合工具轮次默认 32。

**适用场景**：人在会议里，只想批一次写文件；一轮里要连续改 10 个文件；整场重构都允许
`edit`；CI 里全拒绝。

**证据**：`docs/protocol/contract-v1.md` §21 / §23 / §24；
`apps/web/src/lib/permissionScope.ts`、`apps/web/src/components/PermissionModal.tsx`；
`apps/mobile/src/components/PermissionBar.tsx`；`packages/nini-core/nini_core/agent.py`
（`DEFAULT_MAX_ITERATIONS = 32`）；`scripts/e2e_dedupe.py` 第 4 步（重复审批 4 次只生效 1 次，
2026-12-03 实测）。

**状态**：可用。

---

## 4. 断线续传（Reconnect from `seq`）

**一句话**：断线只是少订阅一段，回来按 `seq` 补齐，不重来。

**细节**

- 事件先写 sqlite 再推订阅者，`seq` 在单锁内分配、重启从 `max_seq()` 续号；写失败不推进
  计数器。
- 客户端记录 `last_seq`，重连带 `?since=`；补发上限 5000 条，超出返回 `resync.required`，
  客户端用 snapshot 重建后再接。
- 幂等写兜底：`client_request_id` 在 24h 内绑定同一个 `message_id`；重复 abort 不产生事件，
  重复审批返回已生效的决议。

**适用场景**：地铁进隧道、笔记本合盖、Wi-Fi 切到蜂窝、手机被系统冻结后回到前台。

**证据**：`packages/nini-core/nini_core/bus.py`；`apps/nini-service/nini_service/ws.py`；
`docs/protocol/contract-v1.md` §1 / §11；
`scripts/e2e_three_ends.py` 第 8 步（0 缺帧 0 重复，2026-12-03 实测 8/8 步、75 项检查）；
`scripts/e2e_dedupe.py` 第 2 步（20 次重连、231 帧、`seq` 连续 1..231，2026-12-03 实测）。

**状态**：可用。

---

## 5. 中继加密（Relay E2E）

**一句话**：机器在 NAT 后面也能连；relay 只转发密文与配对码哈希。

**细节**

- **默认就用官方中继**：service 不配置也连 `wss://relay.flygpt.cc`，所有端开箱即可经中继
  配对；`NINI_RELAY_URL=off` / `NINI_RELAY_ENABLED=0` 可关闭，自托管换成
  `NINI_RELAY_URL=wss://your-relay`（详见 `docs/OPERATIONS.md` §2.4）。
- service 主动外联 relay 的 `/v1/agent`，不需要入站端口；客户端用 10 位 Crockford 码
  （默认 300s，可多端复用）或 7 天 `client_token` 接入。
- daemon 与客户端连接时协商一份独立的端到端会话密钥，之后每个业务帧在离开本机前就已加密；
  握手失败、密文被篡改或 channel 不匹配都会拒绝并断开，没有明文降级。
- relay 只转发不透明密文，不解析 payload、不落库、不存 IP（IP 只进限流器）；配对码只以
  单向指纹形式存在 relay，`machine_key` 可轮换，旧连接被 4409 顶掉。
- 具体密钥构造、生命周期与威胁模型见 `docs/adr/0002-relay-security.md`，产品介绍不展开。

**适用场景**：家里 / 公司的常开工作站没有公网 IP；不想为远程访问开端口、配证书；代码不能
经过第三方隧道明文。

**证据**：`docs/adr/0002-relay-security.md`；`apps/nini-service/nini_service/e2e.py`；
`apps/nini-relay/nini_relay/protocol.py`；`scripts/e2e_e2e_crypto.py`（13/13、22 个
relay 侧 payload 0 泄露、握手 7.2ms、seal 0.002ms / open 0.001ms，2026-12-03 实测）。

**状态**：可用。边界必须同时写：持有码的人可解密；无 PFS 轮换；无帧内重放保护；relay 可
拒绝服务；E2E 不防端点失陷。

---

## 6. 文件与 diff（Files and diffs）

**一句话**：在客户端浏览工作区、读文件、改文件、看未提交 diff，保存时检测冲突。

**细节**

- API：`GET /api/files/tree`、`GET|PUT /api/files/content`、`GET /api/files/diff`；路径
  `resolve()` 后必须仍在 workspace 内，越界 403。
- 写入带 `expected_hash` 乐观锁：文件在别处被改过返回 409，不静默覆盖；diff 在 git 可用时
  返回未提交改动。
- Web / 桌面有树、只读预览、编辑器（hash 校验保存）与 diff；移动端 V1 只读浏览；浏览器不
  渲染超过 2 MiB 的文件，提示改用 CLI。

**适用场景**：手机上 review agent 改了什么；在 Web 上直接改一行再保存；确认写入没有覆盖
同事的改动。

**证据**：`apps/nini-service/nini_service/files.py`、`routes.py`；
`apps/web/src/components/FilePanel.tsx`；`apps/mobile/src/screens/FilesScreen.tsx`；
`docs/CLI.md`「文件」；`README.md`「安全边界」。

**状态**：可用（移动端只读；Web 大文件不渲染）。

---

## 7. 终端（PTY）

**一句话**：开一个真 shell，直连和中继都能用。

**细节**

- 直连：`POST /api/pty` 建会话，`WS /api/pty/{id}` 双向；文本帧是输入，`resize` 是控制帧。
- 中继：`pty.open/input/resize/close` 走同一条加密桥，输出仍是 `pty.data` / `pty.exit`；
  单 WS 最多 4 个 PTY，单帧 ≤32 KiB，第 5 个返回 `pty_limit_reached` 且连接仍可用。
- Web / 桌面有 xterm 面板；CLI 没有独立 shell 子命令，TUI 的终端面板是 stub。

**适用场景**：agent 跑测试时想看实时输出；在手机上接手一个卡住的命令；经中继在远端机器上
开 shell。

**证据**：`apps/nini-service/nini_service/pty.py`；`docs/protocol/contract-v1.md` §18；
`apps/web/src/components/TerminalPanel.tsx`；`scripts/e2e_pty_relay.py`（11 项检查，
2026-12-03 实测）。

**状态**：可用（CLI / TUI 无 shell 面板）。

---

## 8. 工作区身份（Workspace identity）

**一句话**：不同项目用不同工作区，各自带 token、数据库与身份文件。

**细节**

- 一个工作区 = `$NINI_HOME/workspaces/<name>` 目录，含 `token`（0600）、`nini.db`、
  `workspace.json` 与 `IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md`。
- 切工作区 = 用新的 `NINI_HOME` 重启 daemon（`nini workspace use <name> --restart`）；名字按
  `[a-z0-9-]{1,32}` 校验并断言仍在 `workspaces/` 下，越界在触碰文件系统前拒绝。
- CLI 与桌面共用同一布局；Web 顶栏只显示工作区名，移动端没有切换器；身份文件用
  `nini identity show|edit` 编辑。

**适用场景**：工作和个人项目分开；不同客户环境用不同 token / 数据库；给 agent 一套固定的
身份与记忆文件。

**证据**：`apps/nini-cli/nini_cli/workspace.py`；
`apps/desktop/src-tauri/src/workspace.rs`；`docs/ARCHITECTURE.md` §6；
`docs/CLI.md`「工作区」。

**状态**：部分（Web / 移动端没有工作区切换器；移动端没有身份编辑）。

---

## 9. MCP 连接器（MCP connectors）

**一句话**：把 stdio MCP server 接进 agent，由 daemon 管进程、工具与配置。

**细节**

- `nini-core` 的 `McpManager` 管进程与工具注册表；`nini-service` 暴露 `/api/mcp/**` 并拥有
  `~/.nini/mcp.json`（0600）；CLI / 桌面只是 REST 客户端。
- 支持列表、启停、重启、工具清单、日志（服务端上限 500 行）、配置校验后保存、只读工具自动
  放行；桌面「连接器…」窗口提供模板与 JSON 校验。
- V1 只支持 stdio；`nini import opencode` 会跳过 remote MCP 并在报告里列出；Web / 移动端没有
  MCP 管理界面。

**适用场景**：接公司内部工具、数据库、浏览器自动化或 `computer-use`；给 agent 一组受控的
外部能力。

**证据**：`apps/nini-service/nini_service/mcp_api.py`；
`packages/nini-core/nini_core/mcp.py`；`apps/desktop/src-tauri/src/connectors.rs`；
`docs/CLI.md`「MCP 连接器」。

**状态**：部分（仅 stdio；Web / 移动端无管理界面）。

---

## 10. 模型切换（Model switching）

**一句话**：模型 key 自带，目录里选一个，新会话立刻用新默认，不用重启。

**细节**

- 目录在 `~/.nini/providers.json`（0600），支持多个 provider、`provider/model` 引用、
  `api_key_env` 间接引用；解析优先级是环境变量、文件、内置 echo。
- Web / 移动端选择器调用 `PUT /api/providers/default`：写入配置并热切换 runtime，**对新会话
  生效**；CLI `nini model use` 写同一个文件并提示重启 daemon。
- 导入 opencode / cc-switch provider 默认不落盘 key；报告只显示 key 前缀 4 位；未配置真实
  模型时 UI 标注「演示模型（无真实推理）」。

**适用场景**：国内 / 海外端点切换；临时换便宜模型；给不同项目用不同 provider；从 opencode
迁移已有配置。

**证据**：`apps/nini-service/nini_service/providers_api.py`；
`packages/nini-core/nini_core/providers.py`；`apps/web/src/components/ModelPicker.tsx`；
`apps/mobile/src/components/ModelSheet.tsx`；`docs/PROVIDERS.md`。

**状态**：可用（Web / 移动端 / CLI；桌面复用 Web）。不承诺免费模型或免费额度。

---

## 11. opencode 导入（opencode import）

**一句话**：把 opencode 的会话、消息、本地 MCP 与默认模型建议搬进来，重复导入不产生重复数据。

**细节**

- 只读打开 `~/.local/share/opencode/opencode.db`（`mode=ro`，不复制、不加锁）；`session_v2` /
  `session_message` 映射到 Nini 的 session / message / part，`compaction` 等非对话记录跳过。
- 幂等：`UNIQUE(source, source_id)` + `ON CONFLICT DO UPDATE` + 会话级游标；重跑新增 0 会话、
  0 消息，只更新可变字段；中断后从游标继续。
- 不导入 auth token / 凭据；remote MCP 跳过并报告；默认模型只给建议，key 由用户自己配置。

**适用场景**：已经在 opencode 里积累了几百场会话；想保留 MCP 配置；不想手工重建 provider。

**证据**：`docs/IMPORT_OPENCODE.md`；`apps/nini-service/nini_service/importers/`；
`apps/nini-cli/nini_cli/commands/import_cmd.py`；
`scripts/e2e_import_opencode.py`（685 会话 / 108,994 消息 / 映射 100,797 条 / 14.9s；重跑
0 新增，2026-12-03 实测）。

**状态**：可用。

---

## 12. computer-use（macOS 屏幕与输入）

**一句话**：让 agent 截屏、点按、输入、滚动，但只在 macOS、只在用户授权后、只通过 MCP 工具。

**细节**

- 独立 stdio MCP server（`apps/nini-computer-use`），9 个工具：`screenshot`、`list_windows`、
  `mouse_move`、`click`、`double_click`、`drag`、`type_text`、`key`、`scroll`；Python 做
  校验 / 权限 / 审计，Swift helper 做 CGEvent 注入与截图。
- 只检测不请求系统权限：缺「辅助功能」或「屏幕录制」时返回结构化 `permission_denied` 与
  deeplink；受保护 App 与禁止快捷键会被拒绝；每次调用写一条 `audit.jsonl`（0600）。
- 默认不启用；用 `nini mcp add computer-use` 或 `~/.nini/mcp.json` 接入。仅 macOS，Linux /
  Windows 未实现；桌面端屏幕预览窗口仍在规划中。

**适用场景**：让 agent 操作只有 GUI 的内部工具；在 macOS 上做重复点击 / 输入；需要审计的
桌面自动化。

**证据**：`docs/COMPUTER_USE.md`；`apps/nini-computer-use/nini_computer_use/tools.py`、
`permissions.py`、`safety.py`、`audit.py`；`apps/nini-computer-use/native/main.swift`。

**状态**：部分（仅 macOS；桌面预览窗口规划中）。

---

## 13. 通知（Notifications）

**一句话**：需要你审批或回合结束时，让设备提醒你；没有推送的端如实说明。

**细节**

- macOS 外壳用 tokio-tungstenite 直连 `/ws?token=…`：`permission.requested` →
  「Nini 需要你审批：<tool>」；`message.completed` 且窗口不在前台 → 「回合完成」；断线 5s
  重连。
- Web 只有页内 toast，没有 Web Notifications；CLI 不弹系统通知，用退出码与 `--json`。
- 移动端 V1 没有 APNs / 推送；退到后台断开事件流省电，回到前台按游标续传并高亮待审批；
  只有自行加入 `expo-notifications` 并接上适配器才有本地通知。

**适用场景**：人在别的窗口写文档，等 agent 跑完；手机放桌上，回来看到有待审批；不想让后台
长连接耗电。

**证据**：`apps/desktop/src-tauri/src/notify.rs`；
`apps/mobile/src/notify/local.ts`；`apps/mobile/src/store/lifecycle.ts`；
`apps/web/src/components/Toasts.tsx`；`docs/CLI.md`「通知」。

**状态**：部分（Web 仅页内 toast；移动端无推送）。

---

## 14. TUI（终端界面）

**一句话**：不带子命令的 `nini` 打开全屏 TUI，键位与 opencode 对齐，可在配置里改。

**细节**

- Textual 实现：会话侧栏、流式 markdown、工具卡、reasoning 折叠、命令面板、模型 / agent
  列表；action 表在 `nini_cli/tui/keymap.py`，组件只 dispatch `action.id`。
- 默认键位对齐 opencode（`<leader>` = `ctrl+x`，1500ms）：`ctrl+p` 命令面板、`ctrl+x n` 新建、
  `ctrl+x l` 列表、`ctrl+x m` 模型、`enter` 发送、四种换行；`~/.nini/config.toml` 可覆盖或
  禁用。
- 明确未做：diff 查看器与内嵌终端是 stub；排队发送、session fork / share、消息编辑 / 重新
  生成未实现；重命名只改本地显示；模型选择只影响新建会话。

**适用场景**：不想离开终端；SSH 到开发机后直接接管；用键盘完成会话切换与审批。

**证据**：`docs/TUI.md`；`apps/nini-cli/nini_cli/tui/`；
`apps/nini-cli/tests/test_tui_keymap.py`（34）、`test_tui_app.py`（23）、
`test_tui_markdown.py`（29）；`uv run pytest apps/nini-cli -q` 325 passed（2026-12-03，
37.16s）。

**状态**：部分（diff / 终端面板为 stub；排队发送与会话 fork 未实现）。

---

## 15. 数字口径

| 数字 | 含义 | 来源 |
| --- | --- | --- |
| 1115 passed / 97.19s | 全量 Python 测试 | `uv run pytest -q`（2026-12-03） |
| 8/8 步、75 项检查、4.8s | 三端中继 E2E | `scripts/e2e_three_ends.py`（2026-12-03） |
| 13/13、22 个 payload、7.2ms、0.002ms / 0.001ms | 中继加密 E2E | `scripts/e2e_e2e_crypto.py`（2026-12-03） |
| 11 项检查 | 中继 PTY | `scripts/e2e_pty_relay.py`（2026-12-03） |
| 20 次重连、231 帧、1..231 | 幂等与重连 | `scripts/e2e_dedupe.py`（2026-12-03） |
| 685 / 108,994 / 100,797 / 14.9s | opencode 导入规模与耗时 | `scripts/e2e_import_opencode.py`（2026-12-03） |
| 325 passed | CLI / TUI 测试 | `uv run pytest apps/nini-cli -q`（2026-12-03，37.16s） |
| 49/49 | Web 真链路 E2E | `apps/web/scripts/e2e-real-service.mjs`（2026-12-02，记录于 git 历史） |

数字只在上表有出处时使用。能力常量（300s 配对码、8 MiB 中继帧、4 个 PTY、32 KiB PTY 帧、
32 轮工具、2 MiB Web 文件）分别来自 `docs/protocol/contract-v1.md`、`docs/ARCHITECTURE.md`
与 `README.md`；改常量时必须同步本文与文案。
