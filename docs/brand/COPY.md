# Nini 产品内文案表

> 用途：给 N60 做 i18n 与产品内文案落地。每条给出稳定 key、中文、英文与计划使用位置。
>
> 现状：仓库里的界面文案多数是硬编码中文（少量英文）。本表的 key 是**提案命名**，N60 接入
> i18n 后按 key 替换；`使用位置` 是计划落地文件，不是「已经存在这个 key」。
>
> 约定：
> - 占位符用 `{tool}` / `{n}` / `{count}` / `{machine}` / `{code}` / `{path}`，运行时替换；
> - 产品名 `Nini`、`opencode`、`relay`、`daemon`、`seq`、`PTY`、`MCP` 不翻译；
> - 中文用全角标点，英文用半角；按钮用句首大写（`Send`），说明用完整句；
> - 数字口径：`300 s` 配对码、`2 MiB` Web 文件、`4` 个 PTY、`32` 轮工具、`32 KiB` PTY 帧；
>   改动常量时同步本表与 `docs/product/FEATURES.md` §15。

---

## A. 全局动作与按钮（Actions）

| key | zh | en | 使用位置 |
| --- | --- | --- | --- |
| `action.send` | 发送 | Send | `apps/web/src/components/Composer.tsx` |
| `action.stop` | 停止 | Stop | `apps/web/src/components/Composer.tsx` |
| `action.retry` | 重试 | Retry | `apps/mobile/src/components/ErrorBanner.tsx` |
| `action.reconnect` | 重新连接 | Reconnect | `apps/mobile/src/components/ConnectionBar.tsx` |
| `action.disconnect` | 断开连接 | Disconnect | `apps/mobile/src/screens/SessionsScreen.tsx` |
| `action.cancel` | 取消 | Cancel | `apps/web/src/components/SessionList.tsx` |
| `action.confirm` | 确认 | Confirm | `apps/web/src/components/PermissionModal.tsx` |
| `action.close` | 关闭 | Close | `apps/web/src/components/PermissionModal.tsx` |
| `action.create` | 创建 | Create | `apps/web/src/components/SessionList.tsx` |
| `action.newSession` | 新建会话 | New session | `apps/web/src/components/SessionList.tsx` |
| `action.refresh` | 刷新 | Refresh | `apps/web/src/components/FilePanel.tsx` |
| `action.save` | 保存 | Save | `apps/web/src/components/FilePanel.tsx` |
| `action.dismiss` | 知道了 | Got it | `apps/web/src/components/Toasts.tsx` |
| `action.copy` | 复制 | Copy | `apps/web/src/components/ChatView.tsx` |
| `action.import` | 导入 | Import | `apps/desktop/src-tauri/src/import_ui.html` |
| `action.scan` | 扫描 | Scan | `apps/desktop/src-tauri/src/import_ui.html` |
| `action.pair` | 配对 | Pair | `apps/mobile/src/screens/ConnectScreen.tsx` |
| `action.openSettings` | 打开系统设置 | Open System Settings | `apps/nini-computer-use/nini_computer_use/permissions.py` |
| `action.learnMore` | 查看文档 | Read the docs | `apps/web/src/components/ConnectPage.tsx` |

## B. 空状态（Empty states）

| key | zh | en | 使用位置 |
| --- | --- | --- | --- |
| `empty.sessions.title` | 暂无会话 | No sessions yet | `apps/web/src/components/SessionList.tsx` |
| `empty.sessions.body` | 新建一个会话开始对话。 | Create a session to start. | `apps/web/src/components/SessionList.tsx` |
| `empty.chat.title` | 还没有选中的会话 | No session selected | `apps/web/src/components/ChatView.tsx` |
| `empty.chat.body` | 在左侧新建一个会话开始对话。 | Create one in the sidebar to start. | `apps/web/src/components/ChatView.tsx` |
| `empty.messages` | 还没有消息，发一条试试。 | No messages yet — send one. | `apps/web/src/components/ChatView.tsx` |
| `empty.files.title` | 工作区为空 | This workspace is empty | `apps/web/src/components/FilePanel.tsx` |
| `empty.files.body` | 让 agent 读一个文件，或把文件放进工作区。 | Ask the agent to read a file, or add files to the workspace. | `apps/web/src/components/FilePanel.tsx` |
| `empty.models.title` | 还没有可选的模型 | No models configured | `apps/web/src/components/ModelPicker.tsx` |
| `empty.models.body` | 运行 `nini provider import opencode` 导入，或编辑 `~/.nini/providers.json`。 | Run `nini provider import opencode`, or edit `~/.nini/providers.json`. | `apps/web/src/components/ModelPicker.tsx` |
| `empty.models.search` | 没有匹配「{query}」的模型。 | No model matches “{query}”. | `apps/web/src/components/ModelPicker.tsx` |
| `empty.connectors.title` | 还没有连接器 | No connectors yet | `apps/desktop/src-tauri/src/connectors_ui.html` |
| `empty.connectors.body` | 用下方模板或「添加」写入 `mcp.json`。 | Use a template below, or “Add” to write into `mcp.json`. | `apps/desktop/src-tauri/src/connectors_ui.html` |
| `empty.connectors.tools` | 该连接器没有暴露工具。 | This connector exposes no tools. | `apps/desktop/src-tauri/src/connectors_ui.html` |
| `empty.history.loading` | 载入更早的消息… | Loading earlier messages… | `apps/web/src/components/ChatView.tsx` |
| `empty.mobile.sessions` | 还没有会话。点右上角「+ 新建」创建一个。 | No sessions yet. Tap “+ New” in the top right. | `apps/mobile/src/screens/SessionsScreen.tsx` |
| `empty.mobile.files` | 目录为空 | This folder is empty | `apps/mobile/src/screens/FilesScreen.tsx` |

## C. 审批（Approval）

| key | zh | en | 使用位置 |
| --- | --- | --- | --- |
| `approval.eyebrow` | 需要你的批准 · 本回合第 {n} 个审批 | Approval needed · request {n} this turn | `apps/web/src/components/PermissionModal.tsx` |
| `approval.titleFallback` | 该操作需要你的确认 | This action needs your approval | `apps/web/src/components/PermissionModal.tsx` |
| `approval.meta.session` | 会话 {session} | Session {session} | `apps/web/src/components/PermissionModal.tsx` |
| `approval.params` | 参数 | Arguments | `apps/web/src/components/PermissionModal.tsx` |
| `approval.params.empty` | （无参数） | (no arguments) | `apps/web/src/components/PermissionModal.tsx` |
| `approval.scope.once.label` | 允许 | Allow | `apps/web/src/components/PermissionModal.tsx` |
| `approval.scope.once.sub` | 只批这一次 | This call only | `apps/web/src/components/PermissionModal.tsx` |
| `approval.deny.label` | 拒绝 | Deny | `apps/web/src/components/PermissionModal.tsx` |
| `approval.scope.turn.label` | 本轮都允许 | Allow this turn | `apps/web/src/components/PermissionModal.tsx` |
| `approval.scope.turn.sub` | 本回合后续 {tool} 不再询问 | No more {tool} prompts this turn | `apps/web/src/components/PermissionModal.tsx` |
| `approval.scope.turnAll.label` | 本轮全部允许 | Allow everything this turn | `apps/web/src/components/PermissionModal.tsx` |
| `approval.scope.turnAll.sub` | 本回合所有工具都不再询问 | No tool prompts for the rest of this turn | `apps/web/src/components/PermissionModal.tsx` |
| `approval.scope.session.label` | 本会话都允许 | Allow this session | `apps/web/src/components/PermissionModal.tsx` |
| `approval.scope.session.sub` | 本会话内 {tool} 都不再询问 | No more {tool} prompts in this session | `apps/web/src/components/PermissionModal.tsx` |
| `approval.more` | 更多授权 | More options | `apps/web/src/components/PermissionModal.tsx` |
| `approval.hint` | 「本轮」到本回合结束；选更长的授权后，同类请求不再弹窗，只在消息流里留一行记录。 | “This turn” ends when the turn ends. Longer grants stop the prompts and leave a single line in the transcript. | `apps/web/src/components/PermissionModal.tsx` |
| `approval.misclick` | 选错范围？「本轮」在本回合结束时失效；「本会话」持续到会话删除或 service 重启。当前没有单独的撤销入口。 | Picked the wrong scope? “This turn” expires when the turn ends; “this session” lasts until the session is deleted or the daemon restarts. There is no separate revoke control yet. | `apps/web/src/components/PermissionModal.tsx` |
| `approval.reopen` | 审批 · {n} | Approval · {n} | `apps/web/src/components/PermissionModal.tsx` |
| `approval.submitted` | 已提交，等待 service 确认… | Sent — waiting for the daemon… | `apps/web/src/components/PermissionModal.tsx` |
| `approval.policyNotice` | 已按本轮授权放行 {tool} | Allowed {tool} under this turn's grant | `apps/web/src/lib/permissionScope.ts` |
| `approval.policyNotice.session` | 已按本会话授权放行 {tool} | Allowed {tool} under this session's grant | `apps/web/src/lib/permissionScope.ts` |
| `approval.by` | 由 {by} 批准 | Approved by {by} | `apps/web/src/lib/permission.ts` |
| `approval.timeout` | 系统超时拒绝 | Timed out and denied by the system | `apps/web/src/lib/permission.ts` |
| `approval.denyHint` | 拒绝只影响这一次请求；agent 会收到拒绝结果。 | Denying affects this request only; the agent receives the denial. | `apps/web/src/components/PermissionModal.tsx` |
| `approval.closeHint` | 关闭不会替你决定；请求仍在等待。 | Closing does not decide; the request is still waiting. | `apps/web/src/components/PermissionModal.tsx` |

## D. 错误（Errors）

| key | zh | en | 使用位置 |
| --- | --- | --- | --- |
| `error.unauthorized.title` | 连接被拒绝 | Connection refused | `apps/web/src/components/ConnectPage.tsx` |
| `error.unauthorized.body` | Token 无效或已被轮换。在 service 机器上运行 `nini token` 查看当前 token。 | The token is invalid or was rotated. Run `nini token` on the daemon machine to read the current one. | `apps/web/src/components/ConnectPage.tsx` |
| `error.connect.title` | 连接失败 | Connection failed | `apps/web/src/components/ConnectPage.tsx` |
| `error.connect.body` | 检查 service 地址、端口和 token；本机可先运行 `nini status`。 | Check the address, port and token; on the same machine, run `nini status` first. | `apps/web/src/components/ConnectPage.tsx` |
| `error.relayOffline.title` | 中继离线 | Relay offline | `apps/mobile/src/components/ErrorBanner.tsx` |
| `error.relayOffline.body` | service 没有连上 relay。确认它已启动并配置了 `NINI_RELAY_URL`。 | The daemon is not connected to the relay. Check that it is running with `NINI_RELAY_URL` set. | `apps/mobile/src/components/ErrorBanner.tsx` |
| `error.invalidCode.title` | 配对码无效 | Invalid pairing code | `apps/mobile/src/screens/ConnectScreen.tsx` |
| `error.invalidCode.body` | 配对码是 10 位（形如 `XXXXX-XXXXX`），默认 300 s 有效。运行 `nini pair` 重新取码。 | Codes are 10 characters (for example `XXXXX-XXXXX`) and valid for 300 s by default. Run `nini pair` again. | `apps/mobile/src/screens/ConnectScreen.tsx` |
| `error.invalidToken.title` | 重连凭据失效 | Reconnect token expired | `apps/mobile/src/components/ErrorBanner.tsx` |
| `error.invalidToken.body` | 重连令牌过期，或机器已轮换 key。请用配对码重新配对。 | The client token expired, or the machine key rotated. Pair again with a code. | `apps/mobile/src/components/ErrorBanner.tsx` |
| `error.rateLimited.title` | 请求过多 | Too many requests | `apps/mobile/src/components/ErrorBanner.tsx` |
| `error.rateLimited.body` | relay 每分钟连接次数超限，请稍后再试。 | The relay's per-minute connection limit was hit. Try again shortly. | `apps/mobile/src/components/ErrorBanner.tsx` |
| `error.maxIterations.title` | 工具轮次用尽 | Tool rounds exhausted | `apps/web/src/components/ChatView.tsx` |
| `error.maxIterations.body` | 本回合已跑满 {n} 个工具轮次。继续发送一条消息即可续跑。 | This turn used all {n} tool rounds. Send another message to continue. | `apps/web/src/components/ChatView.tsx` |
| `error.contextTruncated.title` | 上下文已截断 | Context truncated | `apps/web/src/components/ChatView.tsx` |
| `error.contextTruncated.body` | 只发送了最近的对话窗口；更早的内容没有发给模型。 | Only the recent context window was sent; earlier content was not given to the model. | `apps/web/src/components/ChatView.tsx` |
| `error.fileTooLarge.title` | 文件太大 | File too large | `apps/web/src/components/FilePanel.tsx` |
| `error.fileTooLarge.body` | 超过 2 MiB 的文件不在浏览器里渲染，请用 CLI 或桌面端打开。 | Files over 2 MiB are not rendered in the browser. Open them with the CLI or desktop app. | `apps/web/src/components/FilePanel.tsx` |
| `error.conflict.title` | 文件已被修改 | File changed | `apps/web/src/components/FilePanel.tsx` |
| `error.conflict.body` | 保存前文件在别处被改过。重新加载后再保存。 | The file changed elsewhere before saving. Reload, then save. | `apps/web/src/components/FilePanel.tsx` |
| `error.rpcDisconnected.title` | 连接中断 | Connection dropped | `apps/web/src/components/ChatView.tsx` |
| `error.rpcDisconnected.body` | 中继连接断开，未完成的请求已取消。重连后可以重试。 | The relay link dropped and pending requests were cancelled. Retry after reconnecting. | `apps/web/src/components/ChatView.tsx` |
| `error.e2eFailed.title` | 加密握手失败 | Encryption handshake failed | `apps/mobile/src/components/ErrorBanner.tsx` |
| `error.e2eFailed.body` | 配对码不匹配或密文被篡改。请重新配对。 | The code did not match or the ciphertext was tampered with. Pair again. | `apps/mobile/src/components/ErrorBanner.tsx` |
| `error.permissionDenied.title` | 缺少系统权限 | Missing system permission | `apps/nini-computer-use/nini_computer_use/permissions.py` |
| `error.permissionDenied.body` | computer-use 需要「辅助功能」或「屏幕录制」权限。在系统设置里授权后重启宿主 App。 | computer-use needs Accessibility or Screen Recording. Grant it in System Settings, then restart the host app. | `apps/nini-computer-use/nini_computer_use/permissions.py` |
| `error.unsupportedService.title` | service 版本过旧 | Daemon too old | `apps/web/src/components/ConnectPage.tsx` |
| `error.unsupportedService.body` | 这个功能需要更新的 nini-service。升级后重试。 | This feature needs a newer nini-service. Upgrade it and retry. | `apps/web/src/components/ConnectPage.tsx` |

> `error.contextTruncated` 是提案：当前只有 `/api/info` 的 `context` stats（`apps/nini-service/nini_service/routes.py`），
> UI 尚未展示；N60 落地前需要先在事件或 info 里把它变成可见信号。

## E. 引导（Onboarding）

| key | zh | en | 使用位置 |
| --- | --- | --- | --- |
| `onboard.firstRun.title` | 先连上一台机器 | Connect a machine first | `apps/web/src/components/ConnectPage.tsx` |
| `onboard.firstRun.body` | Nini 不托管你的会话；它连接你机器上的 `nini-service`。 | Nini does not host your sessions; it connects to `nini-service` on your machine. | `apps/web/src/components/ConnectPage.tsx` |
| `onboard.direct.title` | 直连（本机 / 同网段 / VPN） | Direct (local / LAN / VPN) | `apps/web/src/components/ConnectPage.tsx` |
| `onboard.direct.body` | 填 service 地址和 `~/.nini/token` 的内容。 | Enter the daemon URL and the contents of `~/.nini/token`. | `apps/web/src/components/ConnectPage.tsx` |
| `onboard.relay.title` | 中继（NAT 后也能连） | Relay (works behind NAT) | `apps/web/src/components/ConnectPage.tsx` |
| `onboard.relay.step1` | 在 service 机器运行 `nini pair`，得到 10 位配对码。 | Run `nini pair` on the daemon machine to get a 10-character code. | `apps/web/src/components/ConnectPage.tsx` |
| `onboard.relay.step2` | 填 relay 地址和配对码；默认 300 s 内有效。 | Enter the relay URL and the code; it is valid for 300 s by default. | `apps/web/src/components/ConnectPage.tsx` |
| `onboard.relay.step3` | 连上后客户端会保存重连凭据，断线自动续传。 | After connecting, the client keeps a reconnect token and resumes automatically. | `apps/web/src/components/ConnectPage.tsx` |
| `onboard.noModel.title` | 还没有真实模型 | No real model yet | `apps/web/src/components/ModelPicker.tsx` |
| `onboard.noModel.body` | 当前是 echo 演示，不会真正推理。导入 provider 或填 `~/.nini/providers.json`。 | This is the echo demo; it does not reason. Import a provider or edit `~/.nini/providers.json`. | `apps/web/src/components/ModelPicker.tsx` |
| `onboard.import.title` | 从 opencode 导入 | Import from opencode | `apps/desktop/src-tauri/src/import_ui.html` |
| `onboard.import.body` | 会话、MCP 连接器与默认模型可以一起导入；重复导入不会产生重复数据。 | Sessions, MCP connectors and the default model can be imported together; re-importing creates no duplicates. | `apps/desktop/src-tauri/src/import_ui.html` |
| `onboard.import.keys` | 密钥不会导入。导入后请自己配置 key。 | Keys are not imported. Configure them yourself after importing. | `apps/desktop/src-tauri/src/import_ui.html` |
| `onboard.tui.title` | 在终端里工作 | Work in the terminal | `apps/nini-cli/nini_cli/tui/app.py` |
| `onboard.tui.body` | 直接运行 `nini` 打开 TUI；键位与 opencode 对齐，可在 `~/.nini/config.toml` 改。 | Run `nini` to open the TUI. Keys follow opencode and can be changed in `~/.nini/config.toml`. | `apps/nini-cli/nini_cli/tui/app.py` |
| `onboard.mock.hint` | 演示模式提供假会话、流式回复、工具卡片、权限弹窗、文件与 diff；不连接真实 service。 | Demo mode provides fake sessions, streaming, tool cards, approvals and files; it does not connect to a real daemon. | `apps/web/src/components/ConnectPage.tsx` |
| `onboard.mobile.demo` | 离线演示只用于商店审核与体验，不会连接你的机器。 | The offline demo is for store review and trials; it does not connect to your machine. | `apps/mobile/src/components/DemoBanner.tsx` |

## F. 通知（Notifications）

| key | zh | en | 使用位置 |
| --- | --- | --- | --- |
| `notify.permission.title` | Nini 需要你审批 | Nini needs your approval | `apps/desktop/src-tauri/src/notify.rs` |
| `notify.permission.body` | {tool} 正在等待你的决定。 | {tool} is waiting for your decision. | `apps/desktop/src-tauri/src/notify.rs` |
| `notify.permission.multi` | {count} 个操作在等你审批 | {count} actions are waiting for your approval | `apps/mobile/src/notify/local.ts` |
| `notify.turn.title` | 回合完成 | Turn complete | `apps/desktop/src-tauri/src/notify.rs` |
| `notify.turn.body` | Nini 已完成一个回合，点击回到控制台。 | Nini finished a turn. Click to return to the console. | `apps/desktop/src-tauri/src/notify.rs` |
| `notify.background.title` | 后台已暂停 | Paused in background | `apps/mobile/src/store/lifecycle.ts` |
| `notify.background.body` | 为省电，App 在后台断开事件流；回到前台会从上次 `seq` 续传。 | To save power, the app drops the event stream in the background and resumes from the last `seq` when you return. | `apps/mobile/src/store/lifecycle.ts` |

## G. 连接状态与传输（Status）

| key | zh | en | 使用位置 |
| --- | --- | --- | --- |
| `status.connection.idle` | 未连接 | Not connected | `apps/web/src/components/StatusPill.tsx` |
| `status.connection.connecting` | 连接中 | Connecting | `apps/web/src/components/StatusPill.tsx` |
| `status.connection.connected` | 已连接 | Connected | `apps/web/src/components/StatusPill.tsx` |
| `status.connection.reconnecting` | 重连中 | Reconnecting | `apps/web/src/components/StatusPill.tsx` |
| `status.connection.disconnected` | 已断开 | Disconnected | `apps/web/src/components/StatusPill.tsx` |
| `status.connection.error` | 连接失败 | Connection failed | `apps/web/src/components/StatusPill.tsx` |
| `status.session.idle` | 空闲 | Idle | `apps/web/src/components/ChatView.tsx` |
| `status.session.running` | 运行中 | Running | `apps/web/src/components/ChatView.tsx` |
| `status.session.error` | 错误 | Error | `apps/web/src/components/ChatView.tsx` |
| `status.needsApproval` | 等待审批 | Needs approval | `apps/web/src/components/SessionList.tsx` |
| `status.modelEcho` | 演示模型（无真实推理） | Demo model (no real inference) | `apps/web/src/components/ModelPicker.tsx` |
| `status.relayBadge` | 中继 · {machine} | Relay · {machine} | `apps/web/src/components/AppLayout.tsx` |
| `status.transport.direct` | 直连 · HTTP | Direct · HTTP | `apps/mobile/src/components/ConnectionBar.tsx` |
| `status.transport.relay` | 中继 · WS RPC | Relay · WS RPC | `apps/mobile/src/components/ConnectionBar.tsx` |
| `status.reconnectBanner` | 连接中断，正在重连… | Connection lost. Reconnecting… | `apps/web/src/components/ChatView.tsx` |
| `status.offlineComposer` | 连接已断开，恢复后再发送 | Disconnected. Reconnect to send. | `apps/web/src/components/Composer.tsx` |

## H. 文件与终端（Files / Terminal）

| key | zh | en | 使用位置 |
| --- | --- | --- | --- |
| `files.title` | 文件 | Files | `apps/web/src/components/FilePanel.tsx` |
| `files.previewHint` | 点击文件打开只读预览；编辑页支持 hash 校验保存与未提交 diff。 | Click a file for a read-only preview; the editor saves with a hash check and shows the uncommitted diff. | `apps/web/src/components/FilePanel.tsx` |
| `files.saveConflict` | 文件已在别处修改，未保存。 | The file changed elsewhere; nothing was saved. | `apps/web/src/components/FilePanel.tsx` |
| `files.saved` | 已保存 | Saved | `apps/web/src/components/FilePanel.tsx` |
| `terminal.title` | 终端 | Terminal | `apps/web/src/components/TerminalPanel.tsx` |
| `terminal.closed` | 终端已关闭（退出码 {code}） | Terminal closed (exit {code}) | `apps/web/src/components/TerminalPanel.tsx` |
| `terminal.limit` | 最多同时开 4 个终端。 | Up to 4 terminals per connection. | `apps/web/src/components/TerminalPanel.tsx` |
| `terminal.unavailable` | 终端连接已断开，请重新打开。 | The terminal disconnected. Reopen the panel. | `apps/web/src/components/TerminalPanel.tsx` |

## I. 导入（Import）

| key | zh | en | 使用位置 |
| --- | --- | --- | --- |
| `import.scan.title` | 扫描 opencode 库 | Scan the opencode database | `apps/desktop/src-tauri/src/import_ui.html` |
| `import.scan.body` | 只读打开 `~/.local/share/opencode/opencode.db`，不复制、不修改。 | Opens `~/.local/share/opencode/opencode.db` read-only; nothing is copied or modified. | `apps/desktop/src-tauri/src/import_ui.html` |
| `import.select.title` | 勾选要导入的会话 | Choose sessions to import | `apps/desktop/src-tauri/src/import_ui.html` |
| `import.progress` | 已处理 {sessions} 个会话 · {messages} 条消息 | {sessions} sessions · {messages} messages processed | `apps/desktop/src-tauri/src/import_ui.html` |
| `import.done.title` | 导入完成 | Import complete | `apps/desktop/src-tauri/src/import_ui.html` |
| `import.done.idempotent` | 没有新增数据：上次导入的内容已经在库里。 | Nothing new: the previous import is already in the database. | `apps/desktop/src-tauri/src/import_ui.html` |
| `import.error.unsupported` | service 版本不支持导入，请升级。 | This daemon version does not support import. Upgrade it. | `apps/desktop/src-tauri/src/import_ui.html` |

## J. TUI

| key | zh | en | 使用位置 |
| --- | --- | --- | --- |
| `tui.help.title` | 快捷键 | Shortcuts | `apps/nini-cli/nini_cli/tui/app.py` |
| `tui.commandPalette` | 命令面板 | Command palette | `apps/nini-cli/nini_cli/tui/app.py` |
| `tui.empty.transcript` | 还没有消息，输入后回车发送。 | No messages yet. Type and press Enter. | `apps/nini-cli/nini_cli/tui/widgets.py` |
| `tui.status.disconnected` | 未连接 service（运行 `nini serve`） | Not connected to the daemon (run `nini serve`) | `apps/nini-cli/nini_cli/tui/app.py` |
| `tui.approval.hint` | `y` 允许 · `a` 本会话允许 · `n` 拒绝 | `y` allow · `a` allow this session · `n` deny | `apps/nini-cli/nini_cli/tui/widgets.py` |
| `tui.stub.diff` | diff 视图尚未实现，请用 Web 或桌面端。 | The diff view is not implemented here. Use the web or desktop console. | `apps/nini-cli/nini_cli/tui/app.py` |
| `tui.stub.terminal` | 内嵌终端尚未实现，请用 Web 或桌面端。 | The embedded terminal is not implemented here. Use the web or desktop console. | `apps/nini-cli/nini_cli/tui/app.py` |

## K. 覆盖检查

- 空状态：会话 / 消息 / 文件 / 模型 / 连接器都有 title + body，另有搜索无结果与历史加载。
- 按钮：发送、停止、允许、本轮都允许、本会话都允许、拒绝、重连、导入、配对、扫描、保存、
  刷新、关闭、复制、打开系统设置。
- 审批：标题、说明、三种作用域 + 本轮全部允许、误点提示、关闭提示、重新打开、提交中、
  策略放行记录、超时拒绝、审批方。
- 错误：401、连接失败、relay 离线、invalid_code、invalid_token、rate_limited、
  max_iterations、上下文截断、文件过大、409 冲突、rpc 断开、e2e 失败、系统权限缺失、
  service 版本过旧。
- 引导：首次进入、直连、中继三步、无模型、导入、导入不搬 key、TUI、mock、移动端演示。
- 通知：权限请求（单 / 多）、回合完成、后台暂停。
- 状态：在线 / 连接中 / 重连中 / 离线 / 失败 / 运行中 / 空闲 / 等待审批 / 演示模型 /
  中继徽标 / 两种传输。
- 文件与终端：标题、预览提示、保存冲突、已保存、终端关闭 / 上限 / 不可用。
- 导入：扫描、说明、勾选、进度、完成、幂等、版本不支持。
- TUI：帮助、命令面板、空消息、未连接、审批提示、两个 stub 提示。

共 **150** 条，key 唯一，zh / en 成对。N60 接入时按 key 建资源文件，不要改 key 名；改文案
只改值，并在 PR 里附截图。
