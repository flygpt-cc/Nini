# Nini 三端互通契约 v1（冻结版）

> 状态：**FROZEN**（2026-12-02）。任何修改需走 `docs/adr/` 的新 ADR 并在任务里显式标注。
> 本文是 CLI / service / relay / web / mobile 五个实现的唯一接口真源，先有契约后有实现。

## 0. 角色与唯一真源

| 角色 | 职责 | 不做什么 |
|---|---|---|
| `nini-service` | 唯一状态源：会话、消息、事件、工具、权限、PTY、文件 | 不做 UI |
| `nini-cli` | service 的本地/远程客户端 + 守护进程管理 | 不存业务状态 |
| `nini-relay` | 公网无状态转发，NAT 穿透，配对码路由 | 不解析业务事件、不落库 |
| `web` / `mobile` | 远端客户端，读同一事件流 | 不直连模型、不直连文件系统 |

**铁律**
1. 所有状态变更只能通过 service 的 REST 或 WS 发生。
2. 所有事件带单调递增 `seq`，客户端断线用 `since=seq` 重放，保证三端看到同一条流。
3. 协议模型只在 `packages/nini-protocol` 定义一次，TS 类型由它导出，禁止手抄。

## 1. 事件信封

```jsonc
{
  "v": 1,                      // 协议版本，int
  "seq": 42,                   // service 实例内单调递增，持久化，不可跳号
  "ts": "2026-12-02T04:33:00.123Z",
  "type": "message.part.delta",
  "session": "ses_01H...",     // 可空（server.* 事件无 session）
  "data": { }
}
```

- `seq` 从 1 开始；重启后从 sqlite `events` 表最大值续号。
- 客户端本地记录 `last_seq`；重连时 `?since=<last_seq>`，service 先补发 > since 的历史事件，再切 live。
- 补发上限 5000 条；超出返回 `resync.required` 事件，客户端拉全量快照。

## 2. 事件目录（v1 必须实现）

| type | data 关键字段 | 端 |
|---|---|---|
| `server.hello` | `server_id, name, version, protocol, workspace` | 连接即发 |
| `server.heartbeat` | `uptime_s` | 30s 一次 |
| `session.created` | `session: Session` | |
| `session.updated` | `session: Session` | 标题/状态/模型变更 |
| `session.deleted` | `session_id` | |
| `message.created` | `message: Message` | |
| `message.updated` | `message: Message` | |
| `message.completed` | `message_id, usage: {input_tokens, output_tokens}` | |
| `part.updated` | `message_id, part: Part` | 整块替换（工具块、文本块） |
| `part.delta` | `message_id, part_id, delta: string` | 流式增量 |
| `tool.call` | `message_id, part_id, tool, input` | |
| `tool.result` | `message_id, part_id, status, output, duration_ms` | |
| `permission.requested` | `request: PermissionRequest` | 任一端可审批 |
| `permission.resolved` | `request_id, decision, by` | `by ∈ cli\|web\|mobile` |
| `pty.data` | `pty_id, data(base64)` | |
| `pty.exit` | `pty_id, code` | |
| `file.changed` | `path, kind ∈ created\|modified\|deleted` | |
| `error` | `code, message` | |
| `resync.required` | `since, latest` | 补发超限 |

### 核心对象

```jsonc
Session { id, title, cwd, model, status: "idle|running|error", created_at, updated_at }
Message { id, session, role: "user|assistant|system", created_at }
Part    { id, message_id, type: "text|tool|reasoning|file", text?, tool?, state? }
PermissionRequest { id, session, message_id, tool, title, payload, created_at, expires_at? }
```

## 3. REST（service）

前缀 `/api`，全部要求认证。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 免认证，`{ok,name,version}` |
| GET | `/api/info` | `{server_id, version, protocol, workspace, capabilities[]}` |
| GET | `/api/sessions?limit=50` | 列表 |
| POST | `/api/sessions` | `{title?, cwd?, model?}` → Session |
| GET | `/api/sessions/{id}` | 详情 |
| DELETE | `/api/sessions/{id}` | 删除 |
| GET | `/api/sessions/{id}/messages?limit=200` | 历史消息 |
| POST | `/api/sessions/{id}/prompt` | `{text, attachments?[]}` → `{message_id}`；立即返回，流走 WS |
| POST | `/api/sessions/{id}/abort` | 中断当前回合 |
| POST | `/api/permissions/{id}` | `{decision:"allow"\|"deny"}`；幂等 |
| GET | `/api/files/tree?path=.&depth=2` | 目录树 |
| GET | `/api/files/content?path=` | `{path, content, hash}` |
| PUT | `/api/files/content` | `{path, content, expected_hash?}` → `{hash}`；hash 冲突返回 409 |
| GET | `/api/files/diff?path=` | 未提交 diff（git 可用时） |
| POST | `/api/pty` | `{cwd?, cols, rows}` → `{pty_id}` |
| WS | `/api/pty/{id}` | 双向：文本帧=输入，`{"resize":{cols,rows}}` 控制帧 |

## 4. WS 主通道

`GET /ws?since=<seq>&token=<token>`（也接受 `Authorization` 头）。

- 连接成功先收 `server.hello`，随后补发 `> since` 的事件，再 live。
- 客户端可发 `{"type":"ping"}`，service 回 `{"type":"pong","seq":n}`。
- 客户端可发 `{"type":"prompt","session":...,"text":...}` 作为 REST 的等价快捷方式（CLI 用）。

## 5. 认证

- 单一长期 token：`~/.nini/token`，`chmod 600`，32 字节 urlsafe。
- HTTP: `Authorization: Bearer <token>`；WS: `?token=` 或同 header。
- `nini token rotate` 生成新 token 并吊销旧的。
- 服务默认只绑 `127.0.0.1`；`--host 0.0.0.0` 时启动必须打印警告与带 token 的访问 URL。

## 6. relay 协议

- 机器上线：`wss://<relay>/v1/agent?machine=<machine_id>&key=<machine_key>`（service 主动 outbound，解决 NAT）。
- 客户端接入：`wss://<relay>/v1/client?code=<pairing_code>`。
- 配对：service 生成 6 位数字码，TTL 300s，`nini pair` 打印；客户端输入码后，relay 回 `{"t":"route","machine":"<id>"}` 并开始桥接。
- **隐私约束（v1.3.1）**：relay 默认**不下发客户端 IP**（`open` 帧不含 `peer`），不持久化、不写日志；
  仅在进程内存里用 IP 做限流。只有显式 `NINI_RELAY_SHARE_PEER=1` 才下发，默认关闭。
- 桥接帧（relay 不解析内容）：
  ```jsonc
  {"t":"frame","ch":"<channel_id>","payload":"<base64>"}
  ```
- 断线：机器端 1s/2s/4s/8s 指数退避重连，最长 30s；客户端重连后重新 `since` 补发。
- V1 安全边界：TLS 传输 + pairing code；**不做**端到端加密（记入 ADR-0002 已知缺口）。

## 7. 版本与兼容

- `PROTOCOL_VERSION = 1`。
- 客户端收到 `v > 1` 必须提示升级并拒绝写入；`v < 1` 忽略未知事件类型，不崩。
- 新增字段向后兼容；删除/改义字段必须升版本。

## 8. 目录归属（并行开发不冲突）

| 路径 | 归属任务 |
|---|---|
| 根配置、Makefile、CI | N1（已完成即冻结，其他任务只读） |
| `packages/nini-protocol`、`nini-core`、`nini-client` | N2 |
| `apps/nini-service` | N3 |
| `apps/nini-cli` | N4 |
| `apps/nini-relay` | N5 |
| `apps/web` | N6 |
| `apps/mobile` | N7 |
| `packages/nini-sdk-ts` | N2（web/mobile 只消费） |
| `tests/e2e` | N8 |

## 9. Runtime 接缝（service ↔ core 的唯一耦合点）

`nini-service` 只依赖以下协议，不认识 core 内部实现；`nini-core` 必须导出 `Runtime` 并实现它。
放在 `packages/nini-core/nini_core/api.py`：

```python
class Runtime(Protocol):
    async def start(self) -> None: ...
    async def stop(self) -> None: ...
    async def list_sessions(self, limit: int = 50) -> list[Session]: ...
    async def create_session(self, title: str | None = None, cwd: str | None = None,
                             model: str | None = None) -> Session: ...
    async def get_session(self, session_id: str) -> Session: ...
    async def delete_session(self, session_id: str) -> None: ...
    async def list_messages(self, session_id: str, limit: int = 200) -> list[Message]: ...
    async def prompt(self, session_id: str, text: str,
                     attachments: list[dict] | None = None) -> str:  # 返回 message_id
        ...
    async def abort(self, session_id: str) -> None: ...
    async def resolve_permission(self, request_id: str, decision: str) -> None: ...
    async def replay(self, since: int, limit: int = 5000) -> list[Event]: ...
    def subscribe(self) -> AsyncIterator[Event]: ...
```

- PTY 与文件读写由 service 自己实现，不进 Runtime。
- 事件总线由 core 持有，service 通过 `subscribe()` 转发到 WS。
- 测试替身：`nini_core.memory.MemoryRuntime` 提供不接模型的最小实现，service 单测用它对跑。

## 10. 并行协作规则（所有 agent 必读）

1. 只写目录归属表里属于自己的路径；根配置只读。
2. **禁止**执行 `git add/commit/checkout/reset/stash/branch`，提交由主控统一做。
3. **禁止**执行 `uv add` / `uv sync --upgrade` / `pnpm add` / `pnpm install`，锁文件已冻结。
4. 测试只跑自己的范围（`uv run pytest packages/nini-core -q`），不要跑全仓库。
5. lint 只检查自己的路径（`uv run ruff check packages/nini-core`）。
6. 需要改协议或改由别人负责的接口，先回报，不要擅自改。

---

# v1.1 增补（2026-12-02，N2a 评审后裁决）

> 以下条目**覆盖**前文有冲突的表述，其余不变。

## 11. 历史内容与快照（补 §2/§3 缺口）

1. **`Message` 增加可选字段 `parts: Part[] | null`**。
   - WS 事件里的 `Message` 不带 parts（走 `part.updated` 增量）。
   - REST 返回的 `Message` **必须**带 parts（按 part 顺序），这是 web/mobile 冷启动唯一可靠来源。
2. 新增 `GET /api/sessions/{id}/snapshot` → `SessionSnapshot`：
   ```jsonc
   { "session": Session, "messages": Message[], "last_seq": 1234 }
   ```
   客户端冷启动只调这一个接口，然后用 `?since=last_seq` 接 WS。
3. `resync.required` 的语义改为：客户端收到后调 snapshot 重建，再用 `since=last_seq` 重连。
4. 列表类接口统一返回 `{ "items": [...] }`；v1 的裸数组仍被客户端兼容，但新实现一律用 `items`。

## 12. 补齐未定义形状

```jsonc
Attachment { name, id?, mime?, size?, path?, data? }
Part.tool  : string | object | null
Part.state : object | null
tool.result.status ∈ pending|running|completed|error|denied
PermissionRequest.message_id : string | null   // 键必填，值可空
Session.title 默认 "New session"；cwd / model 为 string | null
Usage { input_tokens?, output_tokens?, cache_read_tokens?, cache_write_tokens? }
FileDiff { path, diff }
```

## 13. 拼写纠正

- §1 示例里的 `"message.part.delta"` 是笔误，正确为 `part.delta`（客户端对两种拼写都容错）。
- 事件类型总数按 §2 表为 **19** 个。

---

# v1.2 增补（2026-12-02，relay 联调后）

## 14. service 侧 relay 接入

配置（优先 env，其次 `~/.nini/machine.json`）：
```jsonc
{ "relay_url": "wss://relay.example/v1/agent", "machine_id": "mac-1",
  "machine_key": "<32B urlsafe>", "enabled": true }
```
- 启动时若 `enabled`，service 主动连 relay（指数退避 1/2/4/8/16/30s，永不放弃）。
- 新增端点：
  - `POST /api/relay/pair` → `{code, expires_at, relay_url, machine_id}`（调用 relay 的 `POST /v1/pairing`；未连接时 503 `relay_offline`）
  - `GET /api/relay/status` → `{enabled, connected, relay_url, machine_id, paired_clients}`
- 收到 relay `open` → 建一个虚拟 WS 会话，喂给与 `/ws` **同一套**处理逻辑（事件补发、ping、RPC）。
- 客户端断开 → 关闭虚拟会话并释放订阅。

## 15. WS RPC（中继模式下的写通道）

远端无法直接访问 service 的 REST 时，复用同一条 WS：

```jsonc
// client → server
{"type":"rpc","id":"<uuid>","method":"POST","path":"/api/sessions/ses_1/prompt","body":{"text":"hi"}}
// server → client
{"type":"rpc.result","id":"<uuid>","status":200,"body":{"session":"...","message_id":"..."}}
// 失败
{"type":"rpc.result","id":"<uuid>","status":409,"body":{"code":"conflict","message":"..."}}
```

规则：
- `path` 必须以 `/api/` 开头；禁止 `/api/pty`（PTY 继续走独立 WS）。
- `body` 上限 8 MiB；超限回 `413`。
- 服务端用当前连接的身份内部派发到自己的 ASGI app，不产生外网回环。
- 客户端 30s 无响应视为超时，可重试（幂等接口才可重试）。
- web / mobile 在 relay 模式下，**所有 REST 调用自动降级为 RPC**；直连模式仍走 HTTP。
- RPC 不替代事件流：事件仍通过 `part.delta` 等事件推送。

---

# v1.3 增补（2026-12-02，补齐 v1.2 已知缺口）

## 16. 配对码改由 service 生成（relay 不再知道码）

- service 生成 **10 位 Crockford Base32**（50 bit）配对码，`nini pair` 展示为 `XXXXX-XXXXX`。
- service 向 relay 注册：`POST /v1/pairing/register {machine, key, code_hash, single_use, ttl}`
  - `code_hash = base64url(sha256(utf8(code)))`，relay **只存哈希**。
- 客户端路由：`WS /v1/client?h=<code_hash>`（客户端本地算哈希）。relay 用哈希查机器，永不接触明文码。
- 一次性：默认 `single_use=true`，首个成功路由即消费；`false` 时 TTL 内可多端接入。
- 兼容：v1.2 的 `?code=` 保留 30 天，默认按 `single_use=true` 处理。

## 17. 端到端加密（E2E）

握手在业务帧之前，`t` 前缀控制帧，不进入事件流：

```jsonc
// service → client（relay 原样转发）
{"t":"e2e.hello","v":1,"pk":"<b64 x25519 pub>","salt":"<b64 16B>"}
// client → service
{"t":"e2e.init","pk":"<b64 x25519 pub>"}
// 双方计算：
//   shared = X25519(own_priv, peer_pub)
//   ikm    = shared || sha256(utf8(code))
//   key    = HKDF-SHA256(ikm, salt, info="nini-e2e-v1", len=32)
// client → service
{"t":"e2e.ready","proof":"<b64 HMAC-SHA256(key, "client-ready")>"}
// service → client
{"t":"e2e.ok","proof":"<b64 HMAC-SHA256(key, "server-ok")>"}
```

- 握手成功后，**所有 `frame.payload` 改为密文**：`nonce(12B) || AES-256-GCM(key, plaintext, aad=channel_id)`。
- 失败/超时（10s）→ `{"t":"error","code":"e2e_failed"}` 并断开。
- `e2e.required` 由 relay `/health.capabilities` 声明；v1.2 客户端收到 `e2e.hello` 应报错退出，不得明文降级。
- 密码学选型：X25519 + HKDF-SHA256 + AES-256-GCM。
  - Python 用 `cryptography`；JS/RN 用 `@noble/curves` + `@noble/hashes` + `@noble/ciphers`（纯 JS，两端通用）。
- 威胁模型：relay 只看到密文与 `code_hash`；持有配对码者可解密（码即口令）。不做前向保密轮换（V1）。

## 18. PTY 复用同一条 WS（中继可用）

直连仍可用 `/api/pty/{id}`；两种模式都支持以下 WS 控制消息：

```jsonc
{"type":"pty.open","id":"c1","cwd":".","cols":100,"rows":30}
→ {"type":"pty.opened","id":"c1","pty_id":"pty_..."}
{"type":"pty.input","id":"c1","data":"ls\r"}
{"type":"pty.resize","id":"c1","cols":120,"rows":40}
{"type":"pty.close","id":"c1"}
→ 事件流里的 pty.data / pty.exit（带 pty_id）
```

- `id` 是客户端自定义的会话句柄，同一 WS 上可开多个。
- 上限：单 WS 最多 4 个 PTY；`data` 单帧 ≤ 32 KiB。
- 中继模式不再返回 501。

## 19. machine_key 轮换

- `POST /api/relay/rotate-key` → `{machine_key, rotated_at}`；service 立即持久化并重连 relay，旧连接被 relay 以 4409 顶掉。
- relay 侧：同一 machine_id 用新 key 重注册时，旧 key 立即失效（不保留宽限期）。

## 20. registry 后端

- `NINI_RELAY_BACKEND=memory|redis`（默认 memory）。
- 抽象接口：`register_machine / drop_machine / register_code / resolve_code / consume_code / bind_channel / drop_channel`。
- redis 实现键前缀 `nini:{env}:`，TTL 与内存版一致；多实例共享同一 redis 即可水平扩展。
- 语义要求：`consume_code` 必须原子（redis 用 Lua 或 `SET NX` + `DEL`）。

## 21. 审批超时语义

- `permission.resolved.by` 枚举增加 `system`。
- 超时拒绝写作 `{decision:"deny", by:"system", reason:"timeout"}`。
- `reason` 为可选字符串，枚举 `timeout|client_lost|policy`。

## 23. 授权作用域（批量授权）

`POST /api/permissions/{id}` 请求体增加可选 `scope`：

```jsonc
{"decision": "allow", "scope": "once" | "turn" | "session"}
```

| scope | 语义 |
|---|---|
| `once`（默认） | 只批这一次 |
| `turn` | 本回合内，**同一工具**后续请求自动放行；回合结束（idle/abort）失效 |
| `session` | 本会话内，同一工具自动放行；服务重启或会话删除失效 |

- 还需支持 `{"decision":"allow","scope":"turn","tool":"*"}`：本回合内**所有工具**放行（UI 用「本轮全部允许」）。
- `permission.resolved` 事件回显 `scope` 与 `tool`，便于其他端显示「本轮已全部允许」。
- 服务端在 `permission.requested` 前先查作用域表，命中则直接放行并补发 `permission.resolved{by:"policy", scope}`，不再打扰用户。
- `by` 枚举新增 `policy`（自动放行，非人类决策）。

## 24. 工具轮次上限

- 默认 `max_iterations` 从 8 提高到 **32**，环境变量 `NINI_MAX_ITERATIONS` 可覆盖。
- 达到上限时事件为 `message.completed{error:"max_iterations", iterations:N}`，客户端应提示「工具轮次用尽，可继续发送以续跑」而不是静默停止。

## 22. 重连令牌（解决一次性码与自动重连冲突）

- 首次以 `?h=<code_hash>` 路由成功时，relay 签发 32B urlsafe `client_token`，只存 `sha256(token)`，TTL 7 天，并在 `route` 帧返回：
  ```jsonc
  {"t":"route","machine":"...","ch":"ch_000001","client_token":"<b64url>"}
  ```
- 重连：`WS /v1/client?ct=<client_token>`，直接路由到该 machine，不消费配对码、不要求码仍有效。
- 失效：过期、机器重新注册、`rotate-key`、机器被顶替 → `{"t":"error","code":"invalid_token"}`，客户端必须重新配对。
- 同一 token 允许多连接（多标签/多设备），各自分配独立 channel。
- 客户端（SDK）必须把 `relayUrl + client_token` 与展示用配对码分开持久化；优先用 token 重连。
