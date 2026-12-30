# 架构

Nini 的一句话：**一台机器上的 daemon 独占全部状态，终端 / 浏览器 / 手机 / 桌面只是同一份
协议上的瘦客户端；服务在 NAT 后面时，经无状态 relay 转发，链路端到端加密。**

本文给出拓扑、状态边界、事件模型、relay 帧与 E2E、工作区与数据目录，以及 ADR 索引。
安全取舍的细节以 [`adr/0002-relay-security.md`](adr/0002-relay-security.md) 为准；能力矩阵以
[`CLI.md`](CLI.md) 为准。

---

## 1. 五端拓扑

```text
                        同一份协议
        packages/nini-protocol, PROTOCOL_VERSION = 1
        事件 seq 单调递增 · 断线 since 重放 · 各端看到同一条流

        ┌───────────────────────────────────────────────┐
        │                nini-service                   │
        │  FastAPI daemon :4096                         │
        │  会话 / 消息 / 事件 / 工具 / 权限 / 文件 / PTY │
        │  sqlite（nini.db）· nini_core agent runtime   │
        └───┬───────────────┬───────────────────────┬───┘
            │               │                       │
   REST + WS│               │ outbound wss          │ REST + WS（loopback）
            │               │ /v1/agent             │
            │               ▼                       │
            │      ┌──────────────────┐             │
            │      │   nini-relay     │ :4097       │
            │      │  只见密文 / 无库 │             │
            │      └───┬──────────┬───┘             │
            │          │          │ wss /v1/client?h=<code_hash>
            ▼          ▼          ▼                 ▼
        ┌────────┐ ┌──────────┐ ┌──────────────┐ ┌────────────────┐
        │nini-cli│ │ apps/web │ │ apps/mobile  │ │ apps/desktop   │
        │ Typer  │ │React+Vite│ │ Expo RN      │ │ Tauri 2        │
        │        │ │          │ │ iOS/Android  │ │ 内嵌 apps/web  │
        └────────┘ └──────────┘ └──────────────┘ └────────────────┘
```

| 端 | 代码 | 技术栈 | 传输 |
| --- | --- | --- | --- |
| CLI | `apps/nini-cli` | Typer | 直连 REST + WS，或 relay |
| Web 控制台 | `apps/web` | React + Vite | 直连 REST + WS，或 relay |
| iOS | `apps/mobile` | Expo React Native | 直连 REST + WS，或 relay |
| Android | `apps/mobile` | Expo React Native | 直连 REST + WS，或 relay |
| macOS 桌面 | `apps/desktop` | Tauri 2（内嵌 `apps/web`） | 复用 web 的直连 / relay |
| relay | `apps/nini-relay` | FastAPI + WS | 由 service 主动外联 |

五个「用户可见端」里，iOS 与 Android 是同一份 Expo 代码的两个平台；桌面壳不实现自己的
协议，只加原生能力（窗口、托盘、通知、快捷键、自启、深链、多窗口）。relay 不是端，它只是
转发器。依据：[`adr/0001-architecture.md`](adr/0001-architecture.md) 决策 5、
[`adr/0003-desktop-cli-parity.md`](adr/0003-desktop-cli-parity.md)。

---

## 2. service 是唯一状态源

`nini-service` 独占并持久化：

- 会话（`Session`）、消息（`Message`）、part（文本 / 推理 / 工具）；
- 子代理会话关系（`Session.parent_id` / `kind` / `label`）：子会话有自己的消息与工具，
  默认不进主列表；父会话只通过 `subagent_summary` 聚合与 `session.subagents` 事件暴露，
  客户端只读；删除父会话级联删除后代（契约 §33）。想直接看效果又不想装任何客户端：
  `uv run python examples/subagent-task/demo.py`（`--offline` 走脚本化 provider）；
- 事件日志（`events`，`seq` 的来源）与快照（session snapshot）；
- 工具调用与权限请求/决议；
- 文件树、文件内容、diff（写入带 `expected_hash` 乐观锁）；
- PTY 句柄（直连 `/api/pty/{id}`，中继走同一 WS 的 `pty.*` 控制帧）；
- provider 选择、MCP 连接器进程与工具注册表；
- 访客名册与三档策略（`guest_users` / `guest_policy`，schema v15，契约 §43.9；存储位置见 §7）。

客户端不存权威状态：CLI 不缓存会话，Web / 移动端把本地事件缓存视为可丢弃，
桌面壳的所有业务状态仍在 service。任何端被杀掉重启，都从 service 的快照 + `since` 重放恢复。
relay 不持有 payload、不落库、不存 IP（IP 只进限流器）。

**推论**：新增能力必须先在 service 暴露 API / 事件，再让各端消费；不允许某个端在本地另存
一份业务状态，也不允许桌面端出现「只在 GUI 有」的能力（ADR-0003）。

代码入口：`apps/nini-service/nini_service/routes.py`、`ws.py`、`rpc.py`、
`apps/nini-service/nini_service/relay.py`、`packages/nini-core/nini_core/runtime.py`。

---

## 3. 协议与事件模型

协议模型只在 `packages/nini-protocol/nini_protocol/models.py` 定义一次，
`PROTOCOL_VERSION = 1`；JSON Schema 由
`packages/nini-protocol/scripts/export_schema.py` 导出到 `packages/nini-protocol/schema/`。
TS 端目前是手抄镜像（`packages/nini-sdk-ts/src/types.ts`、`apps/web/src/lib/types.ts`、
`apps/mobile/src/api/types.ts`），改动必须三处同步，长期方向是从 Schema 生成。

### 3.1 事件信封

线上事件固定为：

```jsonc
{ "v": 1, "seq": 42, "ts": "2026-12-02T12:00:00Z",
  "type": "part.delta", "session": "ses_...", "data": { } }
```

`seq` 在 **service 内全局单调递增**（`events.seq` 是主键），事件同时带 `session` 字段；
客户端按 `(session_id, seq)` 归属与去重。

> 注：`docs/adr/0001-architecture.md` 决策 3 的正文仍写作「per-session seq」，与当前
> `packages/nini-core/nini_core/store.py` 的 `events(seq PRIMARY KEY)` 不一致；实现与本文
> 以代码为准，ADR 待修订。

`EventType` 覆盖
`server.hello`、`server.heartbeat`、`session.*`、`message.*`、`part.updated`、`part.delta`、
`tool.call`、`tool.result`、`permission.requested`、`permission.resolved`、`pty.data`、
`pty.exit`、`file.changed`、`turn.started`、`turn.checkpoint`、`turn.finished`、`error`、
`resync.required`。

回合（turn）生命周期：`turn.started` →（若干 `message.*` / `tool.*` / `part.*`）→（到达
`max_iterations` 的**检查点**时 `turn.checkpoint`，同一回合继续）→ `turn.finished`
（`reason ∈ completed｜aborted｜error｜checkpoint_exhausted｜empty｜max_iterations(legacy)`）。
`max_iterations`（默认 32，`NINI_MAX_ITERATIONS`）自契约 §34 起是**检查点间隔**而不是回合上限；
自动继续次数由 `NINI_MAX_AUTO_CONTINUES`（默认 64，`0` = 到点即停）限制，硬上限是
`NINI_TURN_BUDGET_SECONDS` / `NINI_TURN_BUDGET_TOKENS`。这些参数（外加
`auto_continue_on_budget`（默认 `true`；`false` = checkpoint 后停下等用户）、
`turn_total_seconds` / `turn_total_tokens`（T1383 整条任务总上限，默认 7200 s / 2,000,000 token））
也可写在 `~/.nini/config.toml` 的 `[runtime]` 表，优先级为环境变量 > `config.toml` > 默认值，
非法值告警回退。自动继续通过**回合内 system 指令**
下发给模型（`packages/nini-core/nini_core/agent.py` 的 `CONTINUE_DIRECTIVE`），不新增 user
消息、不重发上下文；到上限时引擎要求模型先给「已完成 / 剩余步骤」小结，再以
`turn.finished{reason:"checkpoint_exhausted", checkpoints:N}` 收尾。老客户端忽略
`turn.checkpoint` 即回到旧行为（只是看不到「已自动继续 ×N」标记）。

指令在 wire 上的**位置**由 provider 能力位决定（ADR-0010）：网关经实测确认接受尾部
system 消息时（`providers.json` 的 `supports.mid_system_message: true`），指令作为最后
一条 `system` 消息追加（`wire_only`，不落库、`turn.started.message_id` 指向的 user 消息
一字不改，只为保住前缀缓存）；未验证的网关仍拼进 system prompt 的第 3 段。两种路径下
契约不变：都是 system 级指令、都不新增 user 消息，`turn.checkpoint` 字段不变。

### 3.2 分配与持久化

`packages/nini-core/nini_core/bus.py` 的保证：

1. **无缺口、无重复**：`seq` 在单一锁内分配，事件先写库、再推订阅者；写失败不推进计数器。
2. **重启续号**：启动时从 `store.max_seq()` 播种。
3. **慢订阅者不阻塞发布**：每订阅者有界队列；溢出时丢弃积压并为该订阅者合成
   `resync.required`，发布继续。
4. **重放有界**：`replay(since, limit)` 只返回 `seq > since`；积压超过契约上限（5000）时只返回
   一条 `resync.required`，由客户端重建快照。

### 3.3 客户端连接与重放

`GET /ws?since=<last_seq>`（`apps/nini-service/nini_service/ws.py`）：

1. 先发 `server.hello`（含 `protocol`、`server_id`、`user_id`、`workspace` 等）；
2. 重放 `seq > since` 的事件（最多 `REPLAY_LIMIT`，超限发 `resync.required`）；
3. 切到 live 流；30s 心跳保 NAT；停止读取的客户端被丢弃而不是被 await。

第 2、3 步在总线的一个临界区里完成（`runtime.open_stream()` →
`EventStream.follow()`）：重放水位与订阅起点一致，所以「重放完再订阅」期间新落库的事件
既不会漏，也不会既重放又推送（同一条连接收到两次同一 `seq`）。

客户端义务：按 `(session_id, seq)` 归属与去重，丢弃 `seq <= 已记录的最大 seq`（全局游标）；
收到 `resync.required` 时用 session snapshot 重建，再从 `last_seq` 重连。服务端另有幂等写：
`client_request_id` 在 24h 内绑定同一 `message_id`，重复审批返回已生效的决议，
重复 abort 不产生事件（见 [`API.md`](API.md)）。

去重有一个必须的例外：`server.heartbeat`、`ack`、`error` 的 `seq` 是**当前最大指针**而不是持久位置
（`ws.py` 用 `stream.seq` 盖戳），所以已追平的客户端收到它们时 `seq == last_seq` 是正常的。这类帧既不能
按 `seq` 丢弃（否则 WS 的 `error` 永远到不了用户，失败回合的界面停在「停止」），也不能拿它推进游标
（否则重连时 `since` 会跳过尚未重放的间隔）。`server.hello`（`seq: 0`）与 `resync.required`
（带 `latest`，客户端在去重之前就处理）本来就不受影响，为保持三端名单一致才一并列入：
`SEQ_SHARED_FRAMES`（`packages/nini-sdk-ts/src/util.ts`，手机端 `store/reducer.ts` 与
`StoreProvider` 的 `seqRef`）、`SEQ_POINTER_FRAMES`（`apps/web/src/store/events.ts`）、
`SEQ_SHARED_FRAMES`（`apps/nini-cli/nini_cli/tui/store.py`）。

---

## 4. 传输：直连、relay 与 RPC

### 4.1 直连

- `http(s)://host:4096` 的 REST（`Authorization: Bearer <token>`）；
- `ws://host:4096/ws?token=<token>` 的事件流；
- PTY 走独立 `POST /api/pty` + `WS /api/pty/{id}`；
- 默认只绑 `127.0.0.1`；token 在 `$NINI_HOME/token`（0600）。

### 4.2 relay 控制帧

relay 只理解控制帧与不透明 payload，从不解析业务事件
（`apps/nini-relay/nini_relay/protocol.py`）：

```text
relay -> agent   {"t":"ready","machine":"<id>","v":1}
relay -> agent   {"t":"open","ch":"<ch>"}                 # 不带客户端地址
relay -> agent   {"t":"close","ch":"<ch>","reason":"..."}
agent -> relay   {"t":"frame","ch":"<ch>","payload":"<b64>"}
relay -> client  {"t":"route","machine":"<id>","ch":"<ch>"}
relay <-> both   {"t":"frame","ch":"<ch>","payload":"<b64>"}
relay -> both    {"t":"error","code":"...","message":"..."}
relay -> both    {"t":"ping"} / {"t":"pong"}
```

一条客户端 WS 上多路复用多个 channel；每个 channel 对应一次客户端连接。service 侧把
`/ws` 的同一实现 `serve_stream()` 接到 relay channel 上（`RelayChannel` 实现同样的
`send_json`/`send_text`/`receive_text`/`close`），所以「中继会话就是 `/ws` 会话」，没有第二套
代码路径。

默认单帧上限 16 MiB（解码后的 payload；`NINI_RELAY_MAX_PAYLOAD` 可调），同时装得下
RPC body 上限 8 MiB 与 `files.raw` 的 10 MiB 媒体结果（base64 后约 13.98 MiB）；service
额外留 8 KiB 信封余量。relay 默认每 IP 每分钟 60 次连接/配对限流，心跳
25s ping / 60s pong 超时。

### 4.3 中继模式下的 REST → RPC

客户端只看到一条 WS：事件帧 + 写通道帧。

```jsonc
client → service  {"type":"rpc","id":"<uuid>","method":"POST",
                   "path":"/api/sessions/ses_1/prompt","body":{"text":"hi"}}
service → client  {"type":"rpc.result","id":"<uuid>","status":200,"body":{...}}
```

`path` 必须以 `/api/` 开头，`/api/pty` 被拒绝（PTY 用 `pty.open` 等控制帧走同一 WS），
body 上限 8 MiB。`/health` 在 `/api/` 之外，所以中继用 `GET /api/info` 探活。

### 4.4 默认中继与关闭

**所有端默认使用官方中继 `wss://relay.flygpt.cc`**（机器侧实际拨 `/v1/agent`）：
没有任何配置时，daemon 也连官方中继，`nini pair` 直接可用。

- 默认值只存在于代码（`nini_service.relay.DEFAULT_RELAY_URL`），不写进
  `machine.json`；改成自托管后不会残留官方地址，官方域名变更也不需要迁移。
- 关闭（中继仍然可选）：`NINI_RELAY_URL=off`（也接受 `none` / `disabled` / 空字符串）、
  `NINI_RELAY_ENABLED=0|false|no`，或 `machine.json` 里 `"enabled": false` /
  `"relay_url": null`。
- 自托管：`NINI_RELAY_URL=wss://your-relay` 或 `machine.json.relay_url`；env 优先。
  URL 写根地址 / `/v1/agent` / 带尾斜杠都可以（`normalize_agent_url`）。
- `GET /api/relay/status`（以及 `/api/info.relay`）用 `source` 说明来源：
  `default`（内置官方）/ `env` / `file` / `off`，`default_url` 标出「这是官方默认」。
  日志在启动时打印一行 `relay: wss://relay.flygpt.cc/v1/agent (default)`。
- 离线时按 1/2/4/8/16/30 s 退避重连、永不放弃；中继不可用不影响直连。

---

## 5. relay 的 E2E 与配对

实现：`apps/nini-service/nini_service/e2e.py`、`pairing.py`、`relay.py`；
relay 侧 `apps/nini-relay/nini_relay/{app,registry,pairing,protocol}.py`。
默认 `NINI_E2E=required`；`off` 只用于测试/受信本机链路，且没有明文降级路径。

### 5.1 端到端加密

daemon 与客户端在配对后协商一份独立的会话密钥；每条业务帧在发送前就已加密，relay 只
转发密文。错误的配对码、被篡改的密文或属于其他 channel 的帧都会失败并断开，**不降级**。

具体密钥构造、生命周期与威胁模型集中在
[ADR-0002](adr/0002-relay-security.md)，本文不展开。

### 5.2 配对码与重连凭据

- 服务端是唯一见过明文配对码的地方；码为 10 位 Crockford Base32（50 bit），显示为
  `XXXXX-XXXXX`，输入时折叠 `I/L→1`、`O→0`。
- relay 只拿到配对码的单向指纹，只存指纹，日志也不记录明文配对码。
- 默认 TTL 300s（上限 3600s），默认 `single_use=false`：一个码可同时接入 CLI + Web + 手机，
  码有效期内可再次配对；`single_use=true` 首次路由即消费。
- 首次路由时 relay 签发 `client_token`（只存 sha256，**默认不过期**：`client_token_ttl = 0`，
  `<= 0` 即永不过期；`NINI_RELAY_CLIENT_TOKEN_TTL` 可设上限；`machine_key` 轮换或机器被移除时
  吊销），客户端用 `?ct=` 重连，避免一次性码消费后把自动重连的客户端锁在外面。
- `?ct=` 的免配对只在**中继层**生效；端到端开启（默认 `NINI_E2E=required`）时每个新 channel
  仍要过 §17 握手并对照当前活码摘要，所以码被撤销后 `?ct=` 虽被中继路由，却会被 service 以
  `e2e_failed` 拒绝、必须重新配对（契约 §49.3 层 2；`NINI_E2E=off` 仅测试例外）。
- `machine_key` 是 service 的长期身份（`~/.nini/machine.json`，0600），支持通过
  `/v1/machine/rotate` 轮换；relay 用 `hmac.compare_digest` 校验。
- relay 注册表可切 `NINI_RELAY_BACKEND=redis` 共享 machine / code hash / client_token
  （契约 §20），但活连接仍在接收它的进程内。

### 5.3 明确不提供的保护

- **连接内无 PFS 轮换**：会话密钥握手时派生一次，长连接不 rekey。
- **通道内无重放保护**：AAD 只有 `channel_id`，没有帧计数器；业务事件按 `(session, seq)`
  幂等降低了影响，但密码层不拒绝重复帧。
- **配对码可共享**：持有码的人在 TTL 内就是合法客户端。
- **relay 可拒绝服务**：E2E 保护机密性，不保护可用性。

这些是公开的已知边界，文档与 UI 不得宣称已解决。详见 ADR-0002「Remaining risks」。

---

## 6. 工作区模型

「workspace」在 Nini 里有两个不同含义，代码与文档都按上下文区分：

### 6.1 agent 工作目录（`--workspace`）

service 启动时的 `settings.workspace`（默认 `Path.cwd()`），是 agent 工具与文件 API 的根：

- 所有路径 `resolve()` 后必须仍在 workspace 内，越界返回 403；
- 写文件用 `expected_hash` 做乐观锁，冲突返回 409；
- 文件监听默认开启，`file.changed` 会合并/限流，并忽略重目录；workspace 是 `$HOME` 时默认
  不监听整棵家目录（可用 `NINI_WATCH_SUBDIRS` 限定）。
- 改工作目录不改 `NINI_HOME`：`nini serve --workspace ~/code/project`。

### 6.2 工作区 Profile（`nini workspace`）

多套身份 / 数据目录，纯文件系统，CLI 与桌面共用同一布局
（`apps/nini-cli/nini_cli/workspace.py`、`apps/desktop/src-tauri/src/workspace.rs`）：

```text
$NINI_HOME/                     # 根：~/.nini（或 $NINI_HOME）
├── active                      # 0600，一行：当前工作区名
├── desktop-settings.json       # 桌面壳的设置（根级，不属于某个工作区）
└── workspaces/                 # 0700
    └── <name>/                 # 0700，名字限 [a-z0-9-]{1,32}
        ├── token               # 0600，64 hex
        ├── nini.db             # 由 nini-service 独占
        ├── workspace.json      # { name, created_at, last_used, model? }
        └── IDENTITY.md SOUL.md USER.md MEMORY.md
```

- 每个工作区目录**本身就是** daemon 的 `NINI_HOME`；切工作区 = 用新的 `NINI_HOME` 重启
  service（`nini workspace use <name> --restart`）。
- 路径安全：名字先正则校验，再 `resolve()` 断言仍在 `<root>/workspaces` 下；`../escape`、
  `a/b` 在触碰文件系统前就被拒绝（exit 2）。
- 迁移：`workspaces/` 不存在且根目录还有旧 `token`/`nini.db` 时，`nini workspace ls` 会把它们
  移进 `workspaces/default` 并写 `active`；根目录 `service.pid` 指向存活进程时跳过迁移。

---

## 7. 数据目录 `~/.nini`

`NINI_HOME` 默认 `~/.nini`（`apps/nini-service/nini_service/config.py`）。工作区模式下，
daemon 的 home 是 `~/.nini/workspaces/<name>`。常见文件：

| 路径 | 作用 | 备注 |
| --- | --- | --- |
| `token` | 直连 Bearer token | 0600；`nini token rotate` 轮换；工作区模式下在 `<workspace>/token` |
| `nini.db` | sessions / messages / parts / events；访客名册与三档策略（`guest_users` / `guest_policy`，schema v15） | 事件 `seq` 的来源；备份的核心 |
| `service-events.db` | stub runtime 的事件日志 | 仅 `NINI_RUNTIME=stub` 测试时用 |
| `machine.json` | relay URL（仅显式配置时）、`machine_id`、`machine_key`、`enabled` | 0600；首次启动生成；默认官方中继不写入 |
| `pairing.json` → `pairing.json.migrated.<ts>` | 配对码已进 `nini.db` 的 `guest_users.codes`（一人一行，含码摘要；摘要不出现在任何应答里） | 旧的 `pairing.json` 只在首次启动迁移时被读一次，成功后改名为 `*.migrated.<ts>` 留证（0600；不重写、不删除，可删）；损坏或读不出 JSON 对象时原样保留并告警；`NINI_E2E=off` 不迁移 |
| `guest-policy.json` → `guest-policy.json.migrated.<ts>` | 三档策略已进 `nini.db` 的 `guest_policy` 表（`code 覆盖 > 用户模板 > default`） | 旧的 `guest-policy.json` 只在首次启动迁移时被读一次，成功后改名为 `*.migrated.<ts>` 留证（不重写、不删除，可删）；损坏或读不出 JSON 对象时按内置默认继续并原样保留；始终持久化（不受 `NINI_E2E=off` 影响） |
| `providers.json` | 模型 provider 目录与默认模型 | 0600；机器级，workspace home 没有时会回退到根 `~/.nini/providers.json` |
| `mcp.json` | MCP 连接器配置 | 0600；由 service 拥有，CLI/桌面只经 API 读写 |
| `server_id` | `server.hello.server_id` | 变了客户端会认为换了机器 |
| `identity.json` | `user_id`、`platform`、`platform_source`、`created_at` | 0600；**OS 用户级**（不随 `NINI_HOME`/workspace 变）；只存 hash 结果与平台名，不含原始 UUID/用户名；见 [`IDENTITY.md`](IDENTITY.md) |
| `agents.json` | 多 agent 路由表：`session id → agent id`（`SessionBindings`） | 与 `agent_sessions.json` 同目录；丢了会话仍会列出，但绑定需手工恢复（缓存行里的 `agent` 可作兜底） |
| `agent_sessions.json` | 多 agent 会话的本地 UI 元数据（置顶、用户改名、会话级 model、访客归属；不含消息正文） | 0600；与 `agents.json` 同目录；原子写；损坏则忽略并告警；删掉只丢本地 UI 元数据，会话本身仍在 agent 里 |
| `agent_sessions.json.lock` | 写者 claim（`pid` / `host` / `claimed_at`，POSIX 持 `flock`），只用于向同一 home 的第二个写者告警（`session_cache.foreign_writer`） | 0600；**不是数据锁、不是状态文件，可删可重建**（停服后下次构造 cache / 重启 daemon 时重建）；进程运行时删除会立即丢掉它的写者声明、且不会马上重建，削弱对第二个写者的告警，建议停服后清；残留文件无害，锁随进程退出自动释放 |
| `service.pid` | 后台 service 的 pid | `nini serve --detach` 写 |
| `logs/service.log` | 后台 service 日志 | 桌面托盘「打开日志」也指向这里 |
| `workspaces/<name>/IDENTITY.md` 等 | 工作区身份四件套 | 0600，`nini identity` 编辑 |

`agent_sessions.json.lock` 的写者 claim 假定**一个 home 只被一个 daemon 使用**
（§6.1 的「一个工作区 = 一个 `NINI_HOME`」；拓扑前提见 [`ADAPTER.md`](ADAPTER.md) §10）。
它只报告第二个写者，不做互斥；若将来支持同一 home 多 daemon，需先回答「另一个进程的内存视图
何时刷新」（`agent_sessions.json` 读路径不回盘的残余，见 T1087 与契约 §25「会话元数据：写合并不等于读最新」），
否则这条警告会变成常态噪音。

relay 不需要备份：它无库、无 volume、无 payload。备份与迁移见
[`OPERATIONS.md`](OPERATIONS.md) §4.8。

### 7.1 MCP 连接器：stdio 与 Streamable HTTP

`~/.nini/mcp.json` 的每个条目按字段选择传输，两种互斥：

| 条目 | 传输 | 实现 |
| --- | --- | --- |
| `command`（+ `args` / `env` / `cwd`） | stdio，逐行 NDJSON | `McpStdioClient` |
| `url`（`http://` / `https://`，可选 `headers`） | MCP Streamable HTTP | `HttpMcpClient` |
| `url` 为 `ws://` / `wss://`，或同时给 `command` 和 `url` | — | 配置错误，跳过该条目并告警 |

```json
{
  "mcpServers": {
    "remote": {
      "url": "https://mcp.example.com/mcp",
      "headers": {"Authorization": "Bearer ${MCP_TOKEN}"},
      "autoApprove": ["search"]
    }
  }
}
```

HTTP 客户端语义：

- 每个 JSON-RPC 请求是 `POST`，请求头固定带
  `Content-Type: application/json` 与 `Accept: application/json, text/event-stream`；
  配置里的 `headers` 原样附加（`${VAR}` 展开），`ws://` 不实现。
- 响应可以是普通 JSON，也可以是 `text/event-stream`：从 `data:` 行（可跨多行、跨传输块）
  拼出 JSON-RPC 消息，`[DONE]` 视为流结束。
- `initialize` 响应里的 `Mcp-Session-Id` 在后续请求回传；服务端返回 `404` / `410`
  （会话被回收）时客户端重新 `initialize` 一次并重放当前请求，仍失败才报错。
- `initialize` / `notifications/initialized` / `tools/list` / `tools/call` 与 stdio
  共用同一套 `McpError` 映射和工具注册表；超时默认 30s。
- 未实现：OAuth（授权头由配置提供）、GET 长连接流、`Last-Event-ID` 断点续传。

---

## 8. ADR 索引

| ADR | 主题 | 关键结论 |
| --- | --- | --- |
| [`0001-architecture.md`](adr/0001-architecture.md) | 总体架构 | service 是唯一状态源；协议只在 `nini-protocol`；事件按 `seq` 重放；relay 无业务状态；五端 + relay；客户端可替换 |
| [`0002-relay-security.md`](adr/0002-relay-security.md) | relay 安全 | 端到端加密与明确威胁模型；配对码只存指纹；`client_token` 默认不过期（可设 TTL）；`machine_key` 可轮换 |
| [`0003-desktop-cli-parity.md`](adr/0003-desktop-cli-parity.md) | 桌面 / CLI 对等 | 能力必须两端可达；桌面只做体验增强；CLI 做自动化增强；computer-use 以 MCP 工具提供；配置落 `~/.nini/*` 且两端可改 |

尚未收敛的偏差（TS 类型手抄、relay 帧计数器、relay 多实例路由、mobile/web 未接
`@nini/sdk-ts`）集中登记在根 `README.md` 的「已知限制（与契约的偏差）」表；改架构前先读那张表，
不要把它当成已解决。
