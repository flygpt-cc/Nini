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
| `tool.call` | `message_id, part_id, tool, input, call_id?` | `call_id`（T1293，模型调用 id `call_…`）与快照 tool part 的 `tool.call_id` 同值；老生产者省略 |
| `tool.result` | `message_id, part_id, status, output, duration_ms` | |
| `permission.requested` | `request: PermissionRequest, host_only?: bool`（T1110；缺省=false） | 任一端可审批；`host_only:true` 只有主机可决议 |
| `permission.resolved` | `request_id, decision, by` | `by ∈ cli\|web\|mobile\|external\|system\|policy` |
| `pty.data` | `pty_id, data(base64)` | |
| `pty.exit` | `pty_id, code` | |
| `file.changed` | `path, kind ∈ created\|modified\|deleted` | |
| `turn.started` | `message_id, started_at` | 回合开始（§29）；`message_id` 是用户消息 |
| `turn.finished` | `message_id, reason, duration_ms, steps, error?, iterations?` | 回合终态（§29）：`completed\|aborted\|error\|max_iterations\|empty` |
| `skill.index.loaded` | `names, sources, count, tokens_est, max_tokens, trimmed` | §53：≤300 tokens 技能索引进入回合上下文（增量） |
| `skill.body.loaded` | `name, source, permission, bytes, tokens_est, truncated` | §53：`skill` 工具按需加载正文（增量） |
| `skill.denied` | `name, reason, source?, permission?` | §53：正文加载被拒（policy / permission / unattended / not_found，增量） |
| `error` | `code, message` | |
| `resync.required` | `since, latest` | 补发超限 |

### 核心对象

```jsonc
Session { id, title, cwd, model, status: "idle|running|error", pinned_at, created_at, updated_at }
Message { id, session, role: "user|assistant|system|synthetic", created_at }
Part    { id, message_id, type: "text|tool|reasoning|file", text?, tool?, state? }
PermissionRequest { id, session, message_id, tool, title, payload, created_at, expires_at? }
```

## 3. REST（service）

前缀 `/api`，全部要求认证。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 免认证，`{ok,name,version}` |
| GET | `/api/info` | `{server_id, version, protocol, workspace, capabilities[]}` |
| GET | `/api/sessions?limit=30&before=<cursor>` | 列表（游标分页，§27；置顶块 §32）→ `{items, pinned, has_more, next_before}` |
| POST | `/api/sessions` | `{title?, cwd?, model?, agent?, project?}` → Session（`project` 见 §3.1） |
| GET | `/api/sessions/{id}` | 详情（含 `pinned_at`） |
| PATCH | `/api/sessions/{id}` | 改名/改目录/换模型（§35、R2.2、§35.5；均只影响后续回合）→ `{session}` |
| DELETE | `/api/sessions/{id}` | 删除 |
| POST | `/api/sessions/{id}/pin` | 置顶（§32，幂等）→ `{ok, session}` |
| DELETE | `/api/sessions/{id}/pin` | 取消置顶（§32，幂等）→ `{ok, session}` |
| GET | `/api/sessions/{id}/messages?limit=200` | 历史消息 |
| POST | `/api/sessions/{id}/prompt` | `{text, attachments?[]}` → `{message_id}`；立即返回，流走 WS |
| POST | `/api/sessions/{id}/abort` | 中断当前回合 |
| POST | `/api/permissions/{id}` | `{decision:"allow"\|"deny"}`；幂等 |
| GET | `/api/permissions/{id}` | 单条审批状态（host-only，T1129；`status`/`capability`/`created_at` 等，**不含 `payload`**） |
| GET | `/api/files/tree?path=.&depth=2` | 目录树 |
| GET | `/api/files/content?path=` | `{path, content, hash}` |
| PUT | `/api/files/content` | `{path, content, expected_hash?}` → `{hash}`；hash 冲突返回 409 |
| GET | `/api/files/diff?path=` | 未提交 diff（git 可用时） |
| POST | `/api/pty` | `{cwd?, cols, rows}` → `{pty_id}` |
| WS | `/api/pty/{id}` | 双向：文本帧=输入，`{"resize":{cols,rows}}` 控制帧 |

### 3.1 在项目下新建会话（`POST /api/sessions` 的可选 `project`）

`POST /api/sessions` 的 body 增加**可选**字段 `project`：项目 id 或绝对路径，解析口径与
`GET /api/sessions?project=` **完全一致**（先按 id 查，未命中再按 `realpath` 路径查）。

```jsonc
{"title": "修一下登录", "project": "3f9c1d2e7a4b"}
```

| 请求 | 结果 |
|---|---|
| 只传 `project` | 新会话的 `cwd` = 该项目根；会话归档到该项目（`project_id` = 该项目，`path = ""`） |
| `project` + 落在根内的 `cwd` | 保留该 `cwd`；`path` 为相对项目根的路径（cwd 就是根时 `path = ""`） |
| `project` + 根外 `cwd` | `422 {"code":"cwd_outside_project"}`，**不落库**（没有新会话） |
| 未知 `project`（假 id / 不存在路径） | `404 {"code":"project_not_found"}`（与列表过滤同一错误码） |
| 不传 `project` | 与今日**逐字节一致**：`cwd`（缺省为 daemon `--workspace`）决定归档，响应与请求都不多任何字段 |

- "根内"判定用 `realpath` 前缀比较：`..` 穿越、指向根外的符号链接都算根外。
- 相对 `cwd` 按**项目根**解析（今日相对 `cwd` 按 workspace 解析的同一规则），所以
  `cwd:"."` 就是项目根、`cwd:"src"` 就是 `<项目根>/src`。
- **不加新能力位**：`projects.list` 就代表 projects 可用（`GET /api/info.capabilities`）。
  没有该位的运行时（stub、没连上 core 的代理）传 `project` → `501 {"code":"projects_unsupported"}`，
  客户端应退回"不传 `project`"的老路径。
- 老客户端不传 `project` 时行为不变，因此这是纯增量变更（`PROTOCOL_VERSION` 不升）。

## 4. WS 主通道

`GET /ws?since=<seq>&token=<token>`（也接受 `Authorization` 头）。

- 连接成功先收 `server.hello`，随后补发 `> since` 的事件，再 live。
- 客户端可发 `{"type":"ping"}`，service 回 `{"type":"pong","seq":n}`。
- 客户端可发 `{"type":"prompt","session":...,"text":...}` 作为 REST 的等价快捷方式（CLI 用）。
- `server.heartbeat` / `ack` / `error` 的 `seq` 是**当前最大指针**（`ws.py` 用 `stream.seq` 盖戳），
  不是持久位置：已追平的客户端会收到 `seq == last_seq`。这类帧不参与 `seq <= since` 去重
  （否则失败回合的 `error` 会被静默丢掉），也不推进游标（否则重连的 `since` 会跳过尚未重放的间隔）。
  `server.hello` 的 `seq` 固定为 `0`，`resync.required` 带 `latest` 且在去重之前处理，二者不受影响。

## 5. 认证

- 单一长期 token：`~/.nini/token`，`chmod 600`，32 字节 urlsafe。
- HTTP: `Authorization: Bearer <token>`；WS: `?token=` 或同 header。
- `nini token rotate` 生成新 token 并吊销旧的。
- 服务默认只绑 `127.0.0.1`；`--host 0.0.0.0` 时启动必须打印警告与带 token 的访问 URL。
- **「生产 URL 带凭证 = 0」的判据（增量，T1075）**：唯一判据是 `scripts/scan_token_url.py`
  （`make audit`）输出的**「生产」组命中数 = 0** 且 `--strict` 退出码为 0；**不是**
  `grep -rn "token="` 无输出——`grep` 抓不到 `urlencode({"token": …})`、
  `URLSearchParams` / `searchParams.set('token', …)`、`qs.stringify({token})` 与
  模板串 `` `${base}?token=${t}` ``（T1056 的 `grep` 因此漏了 2 处 `/ws` 生产点）。
  「测试 / 注释 / 非 URL」三组不计入；清零完成前 `--strict` 只放行
  `KNOWN_PRODUCTION_HITS` 里带原因登记的存量项，任何新增生产命中都失败。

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
    async def create_session(
        self, title: str | None = None, cwd: str | None = None, model: str | None = None
    ) -> Session: ...
    async def get_session(self, session_id: str) -> Session: ...
    async def delete_session(self, session_id: str) -> None: ...
    async def list_messages(self, session_id: str, limit: int = 200) -> list[Message]: ...
    async def prompt(
        self, session_id: str, text: str, attachments: list[dict] | None = None
    ) -> str:  # 返回 message_id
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
5. `GET /api/sessions/{id}/messages` 与 `snapshot` 的响应还带 `truncated: boolean`（缺省
   `false`）：为 `true` 表示**这次读取被截断**，更早的历史本次没给到；`oldest_seq` 是被截断后
   的真值，不是假设的 `1`。语义、兼容与客户端处理见 §39。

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
  - `POST /api/relay/pair` → `{code, pairing_id, id, created_at, expires_at, relay_url, machine_id, single_use}`（调用 relay 的 `POST /v1/pairing/register`，只登记摘要；未连接时 503 `relay_offline`。`pairing_id` / `id` / `created_at` 是 §49.1 的增量字段；`id` 自 T872 起 deprecated，用 `pairing_id` 寻址）
  - `GET /api/relay/status` → `{enabled, connected, relay_url, machine_id, paired_clients, pairings}`（`pairings` 是 §49.2 的增量计数）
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

- `POST /api/relay/rotate-key` → `{rotated_at}`（T907：**响应不再回传新的 `machine_key`**；那是与密码同级的凭据，已由 daemon 自己持久化到 `machine.json`，客户端不使用它。旧客户端忽略缺失字段即可）；service 立即持久化并重连 relay，旧连接被 relay 以 4409 顶掉。
- relay 侧：同一 machine_id 用新 key 重注册时，旧 key 立即失效（不保留宽限期）。
- **单通道断开（T1247 追加，§49.7）**：只想让一台设备立刻下线而不踢掉所有人时，用
  `GET /api/relay/channels` 列出当前通道（不透明 `channel` id、前缀、建立时间、最近活动、空闲毫秒），
  再 `POST /api/relay/channels/{ch}/close` 关闭这一条（service 取消该虚拟 `/ws` 会话并向 relay 发
  `{"t":"close","ch":<ch>}`）。两者均为 host/admin 门禁；`rotate-key` 仍是整机动作，两者不互相替代。

## 20. registry 后端

- `NINI_RELAY_BACKEND=memory|redis`（默认 memory）。
- 抽象接口：`register_machine / drop_machine / register_code / resolve_code / consume_code / bind_channel / drop_channel`。
- redis 实现键前缀 `nini:{env}:`，TTL 与内存版一致；多实例共享同一 redis 即可水平扩展。
- 语义要求：`consume_code` 必须原子（redis 用 Lua 或 `SET NX` + `DEL`）。

## 21. 审批超时语义

- `permission.resolved.by` 枚举：`cli|web|mobile|external|system|policy`（原增 `system`；
  T1242 增 `external`）。`external` 表示**非 Nini 客户端**（opencode TUI/desktop 等外部界面里的
  真人回复）：它是人的决定，不得再写成 `system` 冒充系统/策略/超时。
- 超时拒绝写作 `{decision:"deny", by:"system", reason:"timeout"}`。
- `reason` 为可选字符串，枚举 `timeout|client_lost|policy|no_approval_channel|restart`。
  「用户主动拒绝」不设 reason：它由 `by ∈ cli|web|mobile|external` 表达。
- **审批不能活过守护进程**（T928）：daemon 重启时，上一个进程遗留的 `pending` 审批行一律收口为
  `{decision:"deny", by:"system", reason:"restart"}`，并补发一条 `permission.resolved`，让重连的
  客户端撤掉一条已经无法回答的审批条——与 §40.5 的决策卡同一口径（`start()` 里两条 sweep 相邻）。
  `reason` 只出现在事件里：`permissions` 行没有 reason 列，行用 `decision=deny` / `by=system`
  记「谁决定的」，事件用 `reason=restart` 记「为什么」；两者都随 `seq` 重放，所以理由在重启之后
  仍然可追溯。**T951**：重启对账还覆盖 tool part——上一进程遗留的 `status:"pending"` 的 tool part
  收口为 `{status:"error", error:"interrupted", reason:"restart"}`（与审批 sweep 同一 `reason`
  口径），已完成/已拒绝的 part 不动，且不为此追加第二条 `permission.resolved`；于是历史里
  不再出现「审批条已消失、工具块还在永远等待」的幽灵状态。
- **谁负责播报：写成功的那一方，且恰好一条**（T927）。`permission.resolved` 属于**把该行从
  `pending` 写成 `resolved` 的那一次条件写**（`WHERE id=? AND status='pending'`），不属于挂在上面的
  等待者：
  - REST/CLI 的 `permissions.resolve`：路由自己写、自己发；
  - 回合中止/失败 sweep（`Agent._settle_pending_permissions`）与启动 sweep（上一条）：各自写成功后各自发；
  - 只有 waiter 自己写成功时（120s 超时那条路径）waiter 才发。
  同一行只会有一个写者拿到 `rowcount=1`；输的一方（`rowcount=0`）**不发任何事件**，只把行里的
  `decision`/`by` 当作自己的结论返回。因此「有 waiter / 没 waiter / 重启遗留 / 另一个进程或另一端点决议」
  四种情形都恰好一条 `permission.resolved`——既不会「行改了没人播报」（旧实现：没有活 waiter 时永远静默，
  而权限表既无启动 sweep（上一条）也无 `GET`，沉默就是永久的），也不会「一行两条」。
- 没有 waiter 时事件**不带 `scope`**：缺省即 `once`。没有任何在等的请求可以授予 `turn`/`session`
  规则，事件声称一条并不存在的规则比不声称更糟（与 §23 的「事件只回显实际存下的 scope」同一口径）。
  **T966**：此时客户端若请求 `scope:"turn"|"session"`，REST 的 `permissions` 决议回执必须显式
  降级——`scope:"once"` + `downgraded_from:"<请求的 scope>"` + `downgrade_reason:"no_live_waiter"`
  + 可读 `downgrade_message`（不静默吞掉）；有活 waiter 时 `session`/`turn` 照常生效。
  **T936**：120s 超时与 REST 决议同 tick 竞争、REST 赢下条件写时，等待者输掉写入但该行的授予
  仍在内存作用域表里，唯一的那条 `permission.resolved` 必须回显赢家实际存下的 `scope`/`tool`。
  **T1255 路由透传**：`POST /api/permissions/{id}` 的回执同样回显赢家 `scope` 与
  `downgraded_from`/`downgrade_reason`/`downgrade_message`（deny 时不回显 scope / 降级字段）。
- **T929 审批读取口径（resync 以服务端为准）**：`GET /api/permissions?session=` 合并两类行：
  ① §43.5.2 的 host-only 队列可见行（主机全量、访客仅自己触发，`status ∈ pending|resolved`）；
  ② 运行时账本的 **pending** 审批行（core `permissions` 表 / 适配器上报；形状
  `{id, session, message_id, tool, title, payload, status:"pending", host_only, created_at, expires_at}`）。
  已处理（resolved / deny / timeout）的账本行不再返回；访客只看到 `author` 命中自己的运行时行。
  客户端重连或收到 `resync.required` 后应**拉一次并用返回结果覆盖本地待办集合**（不叠加、不保留
  未出现的旧卡），避免 replay 的旧 `permission.requested` 重画已关闭的卡。
- **T1129 单条审批只读（`GET /api/permissions/{id}`）**：host-only 端点——访客一律
  `403 {"code":"guest_forbidden","reason":"host_only"}`（直连 HTTP 也在路由内再判一次）；
  未知 id → `404`。先查 host-only 队列，再查运行时账本行（core `permissions` 表 / 适配器 /
  stub），返回
  `{id, session, message_id, tool, capability, title, status, decision, by, reason, resolved_by_source, host_only, created_at, expires_at, resolved_at, author?, requested_by?}`。
  **永不含 `payload`**（其中可能含命令、文件内容、diff 正文等）。e2e 的「ask 仍为 pending」
  应走本端点而不是只读 sqlite；`status` 在审批收口后变为 `resolved` 并带 `decision`/`by`。
- **T1030 时间口径**：`resolved_at` 是**结算时刻**（惰性 sweep，无人读时可能晚于到期）；`expires_at`
  才是到期时刻。审计/UI 展示「到期时间」必须用 `expires_at`，不得把 `resolved_at` 当到期时间。
- **T1212 HTTP 路径无人应答**：`auto_approve` 关闭且无人点击时，超时按本节收口为
  `{decision:"deny", by:"system", reason:"timeout"}`，工具结果 `denied`（`permission denied`），
  回合以 `turn.finished{reason:"completed"}` 结束（不是通用 `error`）。
- **T1111**：`PermissionManager.request()` 的 `author` 是**必填 keyword-only**（没有默认值）；
  漏传/传非 mapping 直接 `TypeError`，不再静默退化成 `unknown`→非 guest。直接 `start()` /
  pre-v14 归因显式传 `{"kind":"unknown"}`（由 `turn_author(...)` 产出）。
- 时序：`permission.resolved` 在 `seq` 上先于被它放行的工具随后产生的事件（`tool.*`）——写行走在派发之前，
  播报走在唤醒之后但仍在同一个协程、同一个总线锁内取号，所以重放不会出现「先跑了、后批准」。
- **审批来源 `source`（T815，`resolved_by_source` 列）**：`by` 只说明**哪个客户端**提交
  （`cli`/`web`/`mobile`；外部 TUI 回复记 `external` 且不带 source），区分不了「人点了允许」与
  「`--yes` / 无输入通道自动放行」。因此
  `POST /api/permissions/{id}` 增加可选 `source`，白名单 `user | auto | yes`；缺省（含旧客户端）
  记 `user`，其他值 `400 bad_source` 且不得收口该请求。落库列名 `resolved_by_source`（迁移
  v18，可空），`permission.resolved` 事件带同名字段 `source`；CLI 只在 `--yes` 发 `yes`、
  非交互（`--json`/`--no-input`/无 TTY）发 `auto`，交互式（含 `always`/`timeout`/`interrupt`）
  不带该字段（与旧请求体逐字节一致）。内部/策略/超时/重启收口不传 source：列 `NULL` 且事件
  不带该字段，不把系统自动决定伪装成用户批准。
- `no_approval_channel`：会话无人值守（子代理会话），没有客户端能应答，立即拒绝而不空等超时。
  它必须与 `timeout` 区分：前者是「问了没人」，后者是「没人来得及答」，混写会让模型向用户
  报告一次并不存在的拒绝。
- 拒绝原因随 `Part.state` 落库（`state.reason`），回放时一并返回；仅靠 `state.by` 无法区分
  「用户点了拒绝」与「系统超时」。

## 21.1 工作区外路径审批

- 工作区是**声明**而非牢笼：工具默认拒绝工作区外路径（`path_escape`），但当审批通道存在时，
  应先请求授权，而不是直接报错。
- 该请求以 `tool:"external_path"` 发出，`payload` 含 `path`（已解析的绝对路径）、`argument`
  （模型原本的入参）与 `workspace`。
- 批准后若客户端回传 `scope:"session"`，本会话后续外部路径自动放行，不再逐次打扰——批量
  操作正是靠这一点避免每个文件弹一次；`scope:"once"` 则每次都问。
- 拒绝则工具返回 `external_path_denied`，与 `path_escape` 区分：前者是「问了，被拒」
  （含无人值守的 `no_approval_channel`——通道存在但无人应答）；后者是「宿主根本没有接上
  审批通道」，只能按安全默认直接拒绝，连问都没法问。
- 写入类工具必须在**落盘前**请求授权，拒绝时磁盘不得有任何改动。
- **只读豁免**：本轮**引用（`@skill:` 引导）或经 `skill` 工具加载**的本地 skill 基础目录
  （`<skill dir=…>` 指向的那个目录）内的路径，读类工具（`read`/`grep`/`glob`）直接放行，
  不请求审批。这些路径是模型**已经拿到的指令**所指的文件，而不是新请求；而无人值守会话
  （子代理）里 `external_path` 必然以 `no_approval_channel` 立即拒绝，豁免缺失会让
  「照 skill 做」在唯一需要它的场景里失败。豁免**只对读生效**：`write`/`edit`/`bash`
  仍按本节规则请求授权，且范围按路径分量判定（`skills/deploy` 不覆盖 `skills/deploy-secrets`），
  随回合结束失效（下一轮重新解析，不继承）。

## 26. Provider 管理 API（应用内配置模型）

> 已有 `GET /api/providers`、`GET /api/models`、`PUT /api/providers/default`。本节补齐增删改与连通性测试。

```jsonc
POST   /api/providers            // 新增；body 见下
PATCH  /api/providers/{id}       // 部分更新（name/base_url/api_key/models/enabled）
DELETE /api/providers/{id}       // 删除；若为 default 则清空 default
POST   /api/providers/{id}/test  // 用当前配置探测 {base_url}/models
GET    /api/providers/presets    // 内置主流厂商预设（不含 key）
```

新增/更新 body：

```jsonc
{
  "id": "my-gateway",          // 可选；缺省由 name 生成，冲突返回 409
  "name": "My gateway",
  "base_url": "https://.../v1",
  "api_key": "sk-...",         // 可选；与 api_key_env 二选一
  "api_key_env": "MY_KEY",     // 可选
  "models": [{"id":"m1","name":"M1","context":128000,"output":8192,"reasoning":true}],
  "refresh_models": true       // true 时调用 {base_url}/models 拉取清单（失败不阻断保存）
}
```

- 响应与 `GET /api/providers` 同形，**永不返回 key**，只返回 `has_key`。
- `POST .../test` 返回 `{ok, status, latency_ms, models:[{id}], error?}`，超时 10s。
- 写入 `~/.nini/providers.json`（0600，原子写）；保存后热更新 runtime（若该 provider 是 default）。
- 预设（`presets`）：OpenAI、DeepSeek、智谱 GLM、硅基流动、OpenRouter、Jojo、Ollama（`base_url` + 常见模型建议，不含 key）。
- 错误：`provider_exists` 409、`provider_not_found` 404、`invalid_base_url` 422、`key_required` 422（部分端点必须带 key）。

## 25. Runtime Adapter 协议（接入任意 Personal Agent）

目标：任何已有 agent（Personal Agent、内部 agent、脚本）实现 9 个方法，即可被 Nini 五端接管。

### 传输

- 默认：stdio，换行分隔的 JSON-RPC 2.0。
- 可选：`ws://` 长连接，帧格式相同。
- 启动参数由 `~/.nini/config.toml` 指定：
  ```toml
  [runtime]
  kind = "adapter"           # core | stub | adapter
  command = ["my-agent", "--nini-adapter"]
  # 或 url = "ws://127.0.0.1:7788/adapter"
  ```

### 握手

```jsonc
// host → adapter
{"jsonrpc":"2.0","id":1,"method":"initialize",
 "params":{"protocol":1,"workspace":"/path","client":{"name":"nini","version":"0.1.0"}}}
// adapter → host
{"jsonrpc":"2.0","id":1,"result":{"name":"my-agent","version":"1.2.0",
 "capabilities":{"tools":true,"pty":false,"resume":true}}}
```

### 方法（adapter 必须实现）

| 方法 | 参数 | 返回 |
|---|---|---|
| `sessions.list` | `{limit?}` | `{items:[Session]}` |
| `sessions.create` | `{title?, cwd?, model?}` | `Session` |
| `sessions.get` | `{id}` | `Session` |
| `sessions.delete` | `{id}` | `{ok:true}` |
| `messages.list` | `{session, limit?, before?}` | `{items:[Message], has_more, oldest_seq}` |
| `snapshot` | `{session, limit?}` | `{session, messages, last_seq}` |
| `prompt` | `{session, text, client_request_id?}` | `{message_id}` |
| `abort` | `{session}` | `{ok:true}` |
| `permissions.resolve` | `{request_id, decision, scope?, tool?}` | `{ok:true}` |

### 事件

adapter 主动向 host 推送（stdio 时同样是 JSON-RPC notification）：

```jsonc
{"jsonrpc":"2.0","method":"event",
 "params":{"seq":42,"type":"part.delta","session":"s1",
           "data":{"message_id":"m1","part_id":"p1","delta":"hi"}}}
```

- 事件类型沿用 §2 全表；adapter 负责 `seq` 单调递增与持久化（重启续号）。
- host 收到后原样进入 service 事件总线，并由其分配 wire `seq`（两套序号互不影响：adapter 序号用于 `since` 请求，wire 序号用于客户端重放）。
- **终态顺序（T1190，必须）**：adapter **必须在发出某回合终态 `message.completed` 之前完成该回合的全部副作用**
  （工具写盘、文件修改、外部调用等）。`message.completed` 是「这一轮已经做完/没做」的判据
  —— 客户端与测试会在收到它之后断言「某文件不存在 / 某操作未发生」；若 adapter 先报完成
  再落盘，否定断言会在写盘前通过（假绿），而正效应还没发生。回合被 `abort`/失败结束的
  终态同样先收尾已开始的副作用再发终态事件。core 引擎遵循同一顺序（`_complete_message`
  在写盘之后发布）。

### 职责边界

| 能力 | host（nini-service） | adapter |
|---|---|---|
| REST / WS / 鉴权 / relay / 中继加密 | ✅ | ❌ |
| 文件读写 / diff / PTY | ✅（`capabilities.pty=false` 时自行提供） | 可选 |
| 会话、推理、工具、记忆 | ❌ | ✅ |
| 审批策略执行 | 转发作用域 | 执行 |

### 错误

`-32601` 方法不存在、`-32602` 参数非法、`-32010` `session_not_found`、`-32011` `session_busy`、`-32012` `adapter_failed`。

### 错误到 HTTP 状态码（T1041）

host 侧把「会话不存在」和「后端暂不可用」分得很开，客户端必须按状态码 / `code` 区分：

| 场景 | 异常 / 来源 | HTTP | `code` | 客户端动作 |
|---|---|---|---|---|
| 适配器未启动 / 重启窗口 / 管道断开 / 无法启动 | `AdapterUnavailable`（`http_status = 503`） | **503** | `adapter_unavailable` | 暂时不可用：**保留**本地会话并重试，不得当成会话不存在删除 |
| 会话不存在（含越权不可见，§43） | adapter `-32010 session_not_found` → `RemoteRuntime` 转 `KeyError` → 路由 `not_found` | **404** | `not_found` | 会话不存在：可从列表移除 |
| 同一会话已有一轮在跑 | `-32011 session_busy` → `AdapterSessionBusy` | 409 | `session_busy` | 等待 / 中断 |
| agent 侧丢了会话而 Nini 行还在 | `session_missing` → `AdapterSessionMissing` | 409 | `session_missing` | 提示新建 / 重新导入，**不是** 404 |
| 适配器请求超时 | `AdapterTimeout` | 504 | `adapter_timeout` | 可重试 |
| 适配器故障 / 非法帧 | `AdapterFailed` / `AdapterProtocolError` | 502 | `adapter_failed` / `adapter_protocol_error` | 报错 |
| 需要登录 | `AdapterAuthRequired` | 502 | `auth_required`（带 `auth_url`） | 打开登录链接 |

- 判据固定在适配器接缝：`AdapterUnavailable.http_status == 503`；`-32010` 经
  `RemoteRuntime._translate` 变成 `KeyError`，`SessionScope.get_or_404` 只把
  `LookupError` / `KeyError` 转成 `404 not_found`。`SessionScope._live_row` **只**吞
  `LookupError` / `KeyError`，所以适配器不可用会原样冒到 `NiniError` 处理器 → 503。
- 列表路径是刻意的例外：多 agent 路由的 `sessions.list` 对不可用 / 坏掉的 agent
  **跳过该 agent**（记 warning，返回其余 agent 的行，200）；单 adapter 的列表才直接
  503。`sessions.get` / 详情路由按上表给 503 / 404。
- 测试：`packages/nini-adapter/tests/test_error_status_mapping.py` 钉住「不可用 → 503、
  不存在 → KeyError/404」；service 侧 HTTP 断言（`/api/sessions/{id}` 503 vs 404）
  待 `apps/nini-service/tests/` 补（见 T1041 报告缺口，模块互斥期间未改 service）。

### 会话 id 复用：已知残余与上游提议（T1040 / T1063）

- **现状**：id 由 agent 在 `sessions.create` / ACP `session/new` 给出，ACP 对字符串没有
  任何唯一性约束。T1040 的三道防线只覆盖 host 看得到的信号：(1) **受限 A**——owner
  记录带 `owner_since`（创建时的 `created_at`），live 行的 `created_at` 早于它才判为
  另一世代并 fail closed、丢掉记录；(2) **对账 C**——只在 agent 返回完整列表
  （`has_more:false`）时，连续 `OWNER_MISSES_BEFORE_DROP`（2）次看不到 id 才丢 owner；
  (3) **create 路径**——`sessions.create` 返回一个已在 `_owners` 里的 id，判为复用：
  丢旧记录、记 warning、不给新行打旧 owner。
- **残余（不可判定）**：在 Nini **之外**新建的会话复用 id、且该 id 仍在列表里时，运行期
  无法识别——唯一真判别是历史内容，而「旧会话从未有消息」与「新空会话」不可区分。
  opencode 实测不复用（`ses_` + 48bit 时间 + 14 位 base62 随机，复用概率 ≈ 62⁻¹⁴），
  真实风险低；通用 ACP agent 没有这个前提。
- **三个契约级选项**：

| 选项 | 要求 | 谁必须改 | 能力 / 代价 |
|---|---|---|---|
| **A** 能力位 | 握手 `capabilities` 增加「id 永不复用」声明 | adapter / agent 自述 + host 读取 | 成本最低；**是自述、无强制力**，只能作提示 / 降级开关 |
| **B** 稳定 `createdAt`（推荐） | ACP 行给出真出生时刻，**不派生自 `updatedAt`** | ACP 上游 / agent + `nini-acp-bridge` 映射 | 让 T1040 的 birth-stamp 判据真正可用；字段级改动，成本中 |
| **C** incarnation 标记 | 同一 id 的不同世代带不同标记 | ACP 上游 + agent 存储 + 所有 consumer | 最强、可直接判别；改动与迁移最大 |

- **推荐 B**：现有 `birth_stamp_allows` 判据已在，但当前 ACP 路径的 `created_at` 由
  `updatedAt` 派生、每个回合都向前走，只能挡住「新行比旧记录更早」的反常；B 用一个
  有强制力的语义字段补齐这个判据，比 C 小、比 A 可信。A 可作为过渡声明位（不替代 B）；
  C 仅在 agent 必须复用 id 时再启用。
- **上游不配合时的上限**：就是现状三道防线（受限 A / 对账 C / create 路径检测）；host
  无法在运行期识别「外部新建且复用了列表内 id」的会话，也不猜。可做的只有：fail closed
  （判据不符不打 owner）、完整列表对账、create 路径清旧 owner，以及文档化残余与建议
  agent 使用全局唯一 id。**不**把无法判定的 id 归给任何访客。

### 会话元数据：写合并不等于读最新（T1038 / T1087）

- **现状核实**：`RemoteRuntime.__init__` 只在构造时用 `SessionMetaCache.all()` 把
  `agent_sessions.json` 的 owner 一次性 seed 进 `_owners`（`remote.py`）；随后读路径
  的 `SessionMetaCache.get()` 就是 `self._rows.get(session_id)`（`session_cache.py`），
  **不回盘**；只有 `flush()`（写）才重新读文件做合并。T1038 保证的是**写不丢**
  （merge over fresh read），不是**读到最新**。
- **决策 A（契约前提）**：**同一时刻只允许一条拓扑在线**，并且同一 `NINI_HOME` 只允许
  一个 daemon 进程；切换拓扑（单 adapter 的 bare `RemoteRuntime` ↔ 多 profile 的
  `AgentRouter`；增删 `[[runtime.agents]]` / 改 transport）**必须重启进程**。两个读者
  各持内存 map 时，A 写入的 owner 行在 B 看不到——访客在 B 上访问自己刚在 A 建的会话
  会得到 404，而文件里明明有这条；要支持两拓扑同时在线需要「读也重载」（方案 B，
  暂不做）。
- **可判定运维说明**：
  1. 切换拓扑后重启：`nini service restart`（或 stop 后 start），确认出现新 pid——
     `pgrep -af 'nini serve'`。
  2. 诊断「文件里有 owner 但访客 404」：先查文件
     `grep -F '"<session_id>"' "$NINI_HOME/agent_sessions.json"`；有行但 GET 仍 404 →
     当前进程是在该行写入之前启动的旧读者，重启进程即可；若是两个 daemon 共享一个
     home，`agent_sessions.json.lock` 的 `pid` 与 `pgrep -f 'nini serve'` 不止一个
     pid，日志有 `session_cache.foreign_writer` WARNING → 停掉多余进程。
  3. 验收：重启后同一访客请求 `GET /api/sessions/<id>` 返回 200（不再 404）。

### 参考实现

`packages/nini-adapter` 提供 `AdapterServer`（供 agent 侧继承）与 `RemoteRuntime`（host 侧代理）；`examples/echo-agent` 是最小可用示例。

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
  `scope` 在事件 schema 里是**可选字段**；**不带 `scope` 即表示 `once`**（缺省语义与 §21
  「无 waiter 不带 `scope`」一致），`meta.effective_scope` 同理。
- **T936**：`scope`/`tool` 回显的是**实际存下的授予**；120s 超时与 REST 同 tick 竞争时，
  只要 REST 赢下条件写，`session`/`turn` 授予仍要写进作用域表并在那条唯一事件里回显，
  不得因为等待者输掉丢失 scope。
- **T966**：没有活 waiter 时无法挂 `turn`/`session` 规则；REST 回执显式降级为
  `{scope:"once", downgraded_from:<请求值>, downgrade_reason:"no_live_waiter",
  downgrade_message:<可读理由>}`，事件仍按 §21 不带 `scope`；客户端据此提示用户「本次只批一次」。
  服务端「有 waiter 且 `session` 生效」的路径保持不变。
- 服务端在 `permission.requested` 前先查作用域表，命中则直接放行并补发 `permission.resolved{by:"policy", scope}`，不再打扰用户。
- `by` 枚举新增 `policy`（自动放行，非人类决策）。
- 作用域表在内存里，**重启即空**：`session` 档的「已同意」不跨守护进程延续。重启时上一个进程遗留的
  `pending` 审批行按 §21 收口为 `deny` / `by="system"` / `reason="restart"`：既不让它悬着，也不会
  把「问过一次」在重启后算成「同意过」。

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

## 27. 会话列表游标分页（增量，向后兼容）

`GET /api/sessions` 支持 keyset 分页，解决「只能看到最近 N 个会话、翻不到更早」的问题（真实库已有数百个会话）。

### 27.1 请求

| 参数 | 默认 | 说明 |
|---|---|---|
| `limit` | `30` | 页大小；上限 `200`（更大的值按 200 截断）。`<=0` 或非整数 → `400 invalid_limit` |
| `before` | 无 | 不透明游标（推荐）；亦接受旧客户端的 `updated_at` 时间戳（§27.5）；不传即第一页 |

- 排序是 **`updated_at DESC, id DESC`**（总序）。同一 `updated_at` 的多个会话由 `id` 定序，因此翻页**不跳、不重**。
- **置顶会话不参与本分页**（§32）：`items` 已排除置顶块里的会话；`has_more` / `next_before` 只描述 `items`。
  置顶超过 50 条时，只把前 50 条放进 `pinned`，其余仍留在 `items` 且保留 `pinned_at`。
- 不传 `before` 时与旧版语义一致：`items` 仍是最新优先的数组（只多出 `pinned` / `has_more` / `next_before` 字段）。

### 27.2 响应

```jsonc
{
  "items": [Session, ...],   // 未置顶会话，与旧版同形（置顶块另见 pinned）
  "pinned": [Session, ...],  // §32 置顶块，最多 50 条，不参与分页
  "has_more": true,          // 还有更早的（未置顶）会话
  "next_before": "MjAyNi0xMi0wM1QwNDo0NjoxNC43MzIyMzMrMDA6MDB8c2VzX2FiYw"
}
```

- 最后一页：`has_more: false`、`next_before: null`。
- `next_before` 是**不透明**游标（base64url 的 `updated_at|id`）。客户端必须原样回传为 `before`；
  **不要**用 `item.updated_at` 自己拼游标——线上时间戳截断到毫秒，而游标携带的是存储精度 + id，
  自带拼会在同毫秒并发写入时跳到错误位置。
- 翻页期间新建的会话 `updated_at` 最新，只会出现在**第一页**；已经翻过的页不会重复。

### 27.3 错误

| HTTP | `code` | 触发 |
|---|---|---|
| 400 | `invalid_limit` | `limit` 非整数或 `<= 0` |
| 400 | `invalid_cursor` | `before` 既不是服务端签发的游标，也不是合法的 ISO-8601 时间戳（乱码、被截断、日期无时刻） |
| 501 | `paging_unsupported` | 运行时（如 adapter 代理）不支持 keyset，调用方却传了 `before` |

### 27.4 兼容性

- 无字段改名、无默认排序变化；旧客户端不传 `before` 继续工作（只是拿不到更早的页）。
- `GET /api/info` 的 `capabilities` 增加 `sessions.page`，客户端可据此决定是否显示「加载更多」。

### 27.5 Legacy `before=<updated_at>` 仍接受（返回新游标）

已发布的 Web / Mobile 版本把「列表最后一条的 `updated_at`」直接当 `before` 发
（`apps/web/src/store/useStore.ts`、`apps/mobile/src/store/StoreProvider.tsx`）。
旧服务**忽略**了这个参数，于是这些客户端只能停在第一页。

服务端解码 `before` 的顺序：

1. 先按 §27.2 的不透明游标（base64url 的 `updated_at|id`）解码；
2. 失败时按 **ISO-8601 时间戳**解析（`Z` / `+00:00` / 有或无小数位都接受，必须含 `T`）。

命中 (2) 时走 **legacy keyset**：`WHERE updated_at < <该时间戳>`，排序仍是
`updated_at DESC, id DESC`，`LIMIT n+1` 决定 `has_more`；响应里的 `next_before`
**是新的不透明游标**，客户端拿到后可继续精确翻页。

语义（明确写死，避免误用）：

- legacy 边界只有时间戳、没有 `id`，所以**该时间戳所在的整毫秒被排除**：
  与游标同一毫秒、且客户端上一页没显示过的会话会被**跳过**（不会重复）。
  损失上限是「同一毫秒内写入的会话数」；重复会污染客户端列表，跳过只影响刷新前的可见性。
- 因此 **`before=<updated_at>` 只保证「不重」，不保证「不漏」**；要精确分页必须用 `next_before`。
- 旧行为（忽略 `before`、返回同一页）已移除——那会让客户端误以为「到底了」。
- 运行时（如 adapter 代理）不支持 keyset 且传了 legacy 时间戳时，返回 `501 paging_unsupported`，
  而不是静默返回第一页。

```bash
# 旧客户端形状：before=<最后一条的 updated_at>
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/sessions?limit=30&before=2026-12-03T04:46:14.732Z" | jq '{n:(.items|length), has_more, next_before}'
# → next_before 是 base64url 游标，后续请求原样回传即可精确翻页
```

## 28. 提示队列（忙时排队，增量，向后兼容）

回合运行中再发 prompt 目前返回 `409 session_busy`。契约 §28 增加**服务端队列**：
客户端显式声明 `queue=true`，消息进入会话 FIFO，当前回合正常结束后自动按顺序执行。

### 28.1 入队（`POST /api/sessions/{id}/prompt`）

请求体在 §3 的基础上多一个可选字段：

```jsonc
{
  "text": "接下来做这个",
  "attachments": [],
  "client_request_id": "01J…",
  "queue": true,
  "priority": false
}
```

`priority`（可选，默认 `false`）只在 `queue=true` 且忙时生效：

| `priority` | 位置 |
|---|---|
| `false`（默认） | 追加到队尾（原 FIFO 行为） |
| `true` | **插到队首**（position 1），当前回合结束后先跑它；原队首及之后整体后移 |

| 条件 | 行为 |
|---|---|
| 不带 / `queue=false`，且回合在跑 | **完全保持旧行为**：`409 session_busy`（带 `running_ms` / `closing`，见 §28.7） |
| `queue=true`，且回合**空闲**且队列为空 | 正常立刻执行，`200 {session, message_id}` |
| `queue=true`，且回合在跑（或已有排队项） | **不创建 message 行**，入内存队列，返回 `202`： |

```json
{ "queued": true, "queue_id": "q_…", "position": 1, "message_id": null }
```

- 入队时**不写库**：当前回合的 provider transcript 不会看到下一条问题（关键）。
- 队列上限 **10**；第 11 条 → `429 {"code":"queue_full"}`。
- 同一 `client_request_id` 重复提交 → 返回**同一个 `queue_id` 与 position**，不重复排队。
- `attachments` 在队列里保留完整对象（含 `data` base64），但事件 / 查询只暴露
  `{name, mime, size}`，**不在事件里广播 base64**。
- 队列是**进程内**的：daemon 重启即丢失（不假装持久化）。

### 28.2 出队时序（严格 FIFO，一次只跑一条）

当前回合结束（`message.completed` / `error` / `aborted`，工具循环不算结束）后：

1. 取队首；
2. 创建 user message + parts（与 idle 时发 prompt 完全一致：`message.created`、`part.updated`、
   `skill_append`、幂等键、attachments 都保留）；
3. 发 `prompt.dequeued`；
4. 启动下一回合。

下一条只会在这一回合结束后再出队，因此任何时刻最多一条 running。

### 28.3 事件

| type | data |
|---|---|
| `prompt.queued` | `{queue_id, position, text, attachments:[{name,mime,size}], created_at}` |
| `prompt.dequeued` | `{queue_id, position, message_id}` |
| `queue.cleared` | `{reason: "abort"\|"user", items:[{queue_id, text}]}` |
| `queue.reordered` | `{items:[queue_id…], reason: "promote"}`（`items` 是新的执行顺序，队首在前） |

`prompt.dequeued.message_id` 就是随后的 `turn.started.message_id`：出队时先落一条 user
message，再发 `prompt.dequeued`，然后用**同一个** id 启动回合（§29）。因此
`prompt.dequeued` ↔ `turn.started` 可按 `message_id` 直接配对；排队耗时看
`turn.started.enqueued_at`（见 §29.1）。

事件走同一条 `seq` 总线（可 replay），客户端按 `seq` 恢复即可。

### 28.4 查询 / 删除队列

| 方法 | 路径 | 响应 |
|---|---|---|
| GET | `/api/sessions/{id}/queue` | `{items:[{queue_id, position, text, attachments:[{name,mime,size}], created_at}]}`（不含 base64） |
| DELETE | `/api/sessions/{id}/queue` | `{removed: N, items:[…]}`，并广播 `queue.cleared{reason:"user"}` |
| DELETE | `/api/sessions/{id}/queue/{queue_id}` | `{removed: true}`；不存在 → `404 not_found`，并广播对应 `queue.cleared` |
| POST | `/api/sessions/{id}/queue/{queue_id}/promote` | `{ok:true, queue_id, position:1, items:[queue_id…]}`，并广播 `queue.reordered{reason:"promote"}`；不存在 → `404 queue_item_not_found` |

`GET /queue` 的 `items` 顺序**就是执行顺序**（队首在前），每条 `position` 从 1 开始。
`promote` 是稳定移动：把目标移到队首，其余条目的相对顺序不变；目标已在队首时同样返回 200
并广播一次 `queue.reordered`。已经出队 / 被清空 / 不在本会话的 id → `404 queue_item_not_found`。

### 28.5 abort 与删除会话

- `POST /api/sessions/{id}/abort`：停止当前回合**并清空队列**。响应增加
  `cleared:[{queue_id, text}]`，同时广播 `queue.cleared{reason:"abort"}`；客户端据此把
  未执行的问题恢复成草稿。
- `DELETE /api/sessions/{id}`：会话删除时清掉它的队列（不再尝试出队）。

### 28.6 只读派生字段

`GET /api/sessions/{id}` 与 `GET /api/sessions` 的每个 session 增加 `queue_len`（缺省 0，
不改变任何旧字段）。客户端可用它显示「排队中 N 条」。

### 28.7 `409 session_busy` 的两种语义与收尾窗口（T1157，增量，向后兼容）

`409 session_busy` 有两种完全不同的情况，客户端必须能区分：

| 语义 | 判据 | `closing` | 客户端应做什么 |
|---|---|---|---|
| **真在跑** | 回合任务活着且 `turn_id` 存在 | `false` | 等待 / 中断（`abort`），不要 `force-idle` |
| **正在收尾** | 回合任务仍活着（发布 `turn.finished` / 清理中）但 `turn_id` 已被摘掉，持续 ~ms | `true` | 等一小段重试即可；**不是**残留状态行，不要 `force-idle` |

响应体新增顶层布尔 `closing`（老客户端忽略即可）：

```jsonc
// 真在跑
{ "code": "session_busy", "message": "a turn is still running for this session (12.4s)",
  "running_ms": 12400, "closing": false }
// 正在收尾（通常只有几毫秒）
{ "code": "session_busy", "message": "a turn is still running for this session (0.0s)",
  "running_ms": 28, "closing": true }
```

- **服务端先兜住（A 方案）**：`POST /api/sessions/{id}/prompt` 撞到收尾窗口（`closing`）时，
  服务端最多等 `1 s`（实测尾巴 20–40 ms），任务结束后**自动重试一次**同一条 prompt，因此
  按 `message.completed` / 行 `idle` / `turn.finished` 立刻发下一句的客户端拿到的是 **200**，
  不是 409。真在跑的回合**不等待、不重试**，仍立即 `409`。
- `closing: true` 仍可能出现在等待超时 / 直连 adapter 等路径上，供客户端做兜底重试（不必改
  客户端即可正常工作）。
- `closing` 与 `running_ms` 是**可区分字段**：只有 `closing:true` 才是「刚收尾」，`running_ms`
  为正且 `closing:false` 是真在跑。两者都**不是** `force-idle` 的适用情形（残留行是
  `running_ms: 0` 且无活任务）。
- **只读探针 `GET /api/sessions/{id}/turn`（T1158 方案 A）**：同一判定源的只读视图，
  不写任何状态：
  ```jsonc
  // 真的空闲
  { "running": false, "closing": false, "since_ms": 0 }
  // 收尾窗口
  { "running": true, "closing": true, "since_ms": 28 }
  // 真在跑
  { "running": true, "closing": false, "since_ms": 12400 }
  ```
  未知会话 → `404`；权限位 `sessions.read`。客户端 / 脚本用它代替「拿
  `POST /force-idle` 当读探针」：`running:false && closing:false` 就是发下一条 prompt 的门。

## 29. 回合生命周期（`turn.started` / `turn.finished`）

解决「模型连续调工具后返回空 assistant，会话静默卡住，TUI 只有 `bash · running`」：
每个回合都必须有明确的开始与**终态**，终态必须说明**为什么结束**。

### 29.1 事件（增量，向后兼容）

| type | data | 时机 |
|---|---|---|
| `turn.started` | `{message_id, started_at, enqueued_at}` | 用户消息落库之后、agent 开始跑之前（`session.updated{running}` 之后） |
| `turn.finished` | `{message_id, reason, duration_ms, steps, agent_version, model?, error?, iterations?}` | 回合最后一个事件：`message.completed` 与 `session.updated{idle}` 之后 |

- `message_id`：本回合的**用户消息** id（回合身份；不是 assistant 消息 id）。
- `agent_version`：跑完本回合的引擎版本（`nini_core.__version__`，跟随发行号）。**总是存在**，
  指标/故障排查可按版本分段，不必再从 `budget_hit` 之类的可选字段反推。
- `model`：本回合实际使用的模型 id（可选；回合在第一次模型调用前就被 abort 时缺省）。
- `enqueued_at`（`turn.started`）：该 prompt **最初进入 §28 队列的时间**（ISO，取自
  `prompt.queued.created_at`）。直接发进空闲会话的 prompt 为 `null`，它从未排队。因此
  `queue_wait_ms = turn.started.ts − enqueued_at` 只靠事件流即可算出，不需要再按 `queue_id` join。
- `reason` ∈ `completed | aborted | error | max_iterations | empty`，**每个回合恰好一次** `turn.finished`。
- `duration_ms`：从 `turn.started` 到结束，**包含工具执行时间**（不改任何工具超时）。
- `steps`：本回合的模型轮次（= 工具轮次 + 最终回答轮），TUI 显示「完成 · N 步」。
- `error`：仅 `reason="error"`，一行可读摘要（`<code>: <message>`，≤300 字符，**不含堆栈**）。
- `iterations`：仅 `reason="max_iterations"`，回显上限（默认 32）。

状态机（客户端）：

```
idle --prompt--> running --turn.started--> (tool.call/tool.result/part.*) --message.completed--> turn.finished{reason}
                                                                    |                                        |
                                                             abort --> message.completed{aborted} --> turn.finished{aborted}
                                                             error --> error + message.completed{error} --> turn.finished{error}
```

客户端规则：

1. 收到 `turn.started` → 显示「回合进行中」与已用时间；`session.status=running` 兜底。
2. 收到 `turn.finished` → **一定**回 idle；按 `reason` 显示终态，不再等 `message.completed`。
3. 断线重连：`session.status`（running/idle）先恢复基本状态；`GET /api/sessions/{id}` 的
   `last_turn`（可选字段，`{message_id, reason, duration_ms, steps, finished_at}`）可显示上次终态。
   事件流仍是唯一真源。

### 29.2 空响应 / 只有工具 / 轮次上限必须可见

模型「什么都没说」时，服务端**不允许静默结束**，会在该回合的 assistant 消息上追加一个
`text` part（`part.updated` 在 `message.completed` 之前），并把 `notice` 写进
`message.data.notice` 与 `message.completed.notice`：

| 场景 | `reason` | 追加文本（`notice`） |
|---|---|---|
| 无文本、无工具调用（空响应） | `empty` | `模型没有返回内容（空响应）。可以重试、换个模型，或把任务拆小一点。`（`empty`） |
| 有工具调用、最终无文本 | `completed` | `本回合只执行了工具，没有文本总结。`（`tools_only`） |
| 达到单回合工具轮次上限 | `max_iterations` | `已达到单回合 N 次工具调用上限。发送「继续」可以接着做，或把任务拆小。`（`max_iterations`） |

- 文本语言跟随 `NINI_LOCALE`（默认 `zh`；`en` 为英文同义文本）。
- `max_iterations` 同时保留 §24 的 `message.completed{error:"max_iterations", iterations:N}`，
  **不伪装成成功**。
- 工具全部成功但模型没话说时，回合仍是 `completed`（工具确实跑完了），只是补一行说明。

### 29.3 兼容性

- 两个事件是**新增**类型；旧客户端按 §7 忽略未知事件，行为不变。
- `GET /api/sessions/{id}` 的 `last_turn` 为可选增量字段，runtime 不支持时该字段不出现。
- `snapshot` 的 `{session, messages, last_seq}` 三键不变。

### 29.4 父子会话的 `turn.finished` 顺序（T1105，增量，向后兼容）

父会话与子会话（§33）是**两个独立会话**，各有自己的回合与事件流；它们之间的
`turn.finished` **没有跨会话的先后保证**：

- 父会话被 abort 时，父的 `turn.finished{reason:"aborted"}` 可能在子会话的
  `turn.finished` **之前**送达；子的 `turn.finished` / 最后一条 `session.updated{idle}`
  是**晚到的合法事件**，不是重复，也不是新的回合。
- 客户端 **不得**做「父完成 ⇒ 所有子完成」的推断，也不得因为收到父的
  `turn.finished` 就把子会话标成 `idle`/`running=false`。每个会话只能按**它自己的**
  事件更新（本轮 `turn.finished` / `session.updated`，或断线重连后用
  `GET /api/sessions/{id}` / 重放修复）。
- 晚到的子 `turn.finished` 必须按正常终态处理（幂等：同一会话同一回合只认第一个
  `turn.finished`，但晚到的事件不得丢弃）；父列表上的折叠行由 `session.subagents`
  的聚合更新，不依赖子会话事件与父事件在同一时刻到达。
- 服务端在 `abort` 返回前保证子树的行状态已是终态（ADR-0021 §3，`status="idle"`），
  但**不承诺**子的 `turn.finished` 已在父的 `turn.finished` 之前发布。

## 30. 会话永久删除（`DELETE /api/sessions/{id}`）

删除是**物理删除**：`DELETE /api/sessions/{id}` 之后，服务端不再持有该会话的任何行、
任何图片字节、任何进程内状态。唯一的残留是**一条** `session.deleted` 事件（客户端需要它
才知道这个 id 已经不存在，而不是「还没加载出来」）。

### 30.1 执行顺序（不可调换）

1. **停止写入**：清空该会话的提示队列（§28），`abort` 正在运行的回合并**等待其结束**，
   清掉该会话的授权作用域（§23）。
2. **收集引用**：扫描该会话**全部**消息（`message.data.attachments`）与 part
   （`part.state`），得到 `sha256 -> mime` 集合。此时行还在，采集是完整的。
3. **删行**：`messages` / `parts` / `permissions` / `events` / `prompt_keys` /
   `import_state`（导入会话）/ `sessions` 中该会话的行全部删除。
4. **广播墓碑**：行删除之后 publish `session.deleted{session_id}`——这是该会话
   **唯一**保留的事件；旧事件（含 abort 产生的 `queue.cleared`、`turn.finished`）已随第 3 步消失。
5. **删文件**：对第 2 步收集到的每个 `sha256`，重新检查**剩余**行是否还引用它；
   只有**无引用**时才删除 `<uploads_dir>/<sha256>.<ext>`（ext 由 mime 决定：
   `image/png→png`、`image/jpeg→jpg`、`image/webp→webp`、`image/gif→gif`）。

### 30.2 上传引用的判定

- 引用检查同时匹配 `sha256`（64 位小写十六进制）与上传 id（`up_<sha256 前 24 位>`）：
  任一行/part 的 payload 里出现任一 needle，文件就**保留**。
- 提示队列是进程内的、没有行：删除时会把**其他会话**仍在排队的 prompt 附件也算作引用，
  避免删掉别人队列里还要用的图片；被删会话自己队列里的附件则会一并回收。
- 判定偏保守：多留一个文件是可接受的泄漏，误删别人还在用的图片是数据丢失。
- 只有 `POST /api/uploads` 产出的 `<sha256>.<ext>` 才是候选；必须是 uploads 目录的
  **直接普通子文件**（拒绝符号链接、非普通文件、目录外路径）。**用户工作区文件永不参与删除**，
  即使它与某张图片同名。

### 30.3 进程内状态

- 清空该会话的 `last_turn` 摘要、回合 id、回合级 system 追加、待处理的用户消息 id、
  回合计时；`abort` 之后不再有任何 turn 任务存活。
- 提示队列（内存 FIFO）随会话删除清空，客户端可用 abort 返回的 `cleared` 恢复草稿。

### 30.4 404 语义

- 会话不存在（含**第二次** DELETE）→ `404`，body 为路由既有的
  `{"code":"not_found","message":"unknown session <id>"}`。
- 并发两个 DELETE：只有一个执行真正删除，另一个 404——**不会**出现第二条
  `session.deleted`。
- 删除成功 → `200 {"ok":true,"session_id":"<id>"}`；随后 `GET` 该会话 / 消息 / 快照
  一律 `404`，`GET /api/uploads/{id}` 也是 `404`（字节已删）。

### 30.5 客户端规则

1. 收到 `session.deleted{session_id}` → 从列表移除该会话并关闭其详情页；
   **不要**再用旧 id 去拉消息（会 404），也不要把 404 当成「网络失败」重试。
2. 本地若缓存了该会话的历史/图片，可一并清除（服务端不再提供）。
3. 删除是幂等的**结果**（第二次 404），但客户端不应反复重试 404。

### 30.6 兼容性与边界

- 响应体、事件名、其它事件类型均不变；旧客户端忽略 `session.deleted` 也不会崩。
- 会话删除**不影响**其它会话的事件序列（`seq` 单调，被删事件留下空隙，重放按 `seq > since` 取剩余行）。
- **PTY 不在会话删除范围内**：`POST /api/pty` 创建的终端不绑定会话 id（`PtyHandle` 只有
  cwd/pid），运行时无法按会话定位，故暂不关闭；PTY 仍由 `POST /api/pty` +
  `WS /api/pty/{id}` 的既有生命周期（或 daemon 退出）回收。见 `pty.py` 的 TODO。

## 32. 会话置顶（增量，向后兼容）

侧边栏需要「常用会话固定在顶部」，但会话列表本身是按 `updated_at` 排序的分页流。
把置顶混进同一个排序会让游标语义变复杂（置顶项的 `updated_at` 可能很旧，翻页时会
突然出现在第 3 页），因此置顶**单独成块**：列表响应多一个 `pinned` 数组，`items`
只装未置顶（或超出置顶窗口）的会话。

### 32.1 数据模型

- `sessions` 新增 `pinned_at TEXT NULL`（ISO-8601 UTC）。`NULL` = 未置顶。
- 旧库启动时自动迁移：先 `PRAGMA table_info(sessions)` 检查列是否存在，缺失才
  `ALTER TABLE sessions ADD COLUMN pinned_at TEXT`；旧行保持 `NULL`，无需回填。
- **置顶不修改 `updated_at`**：置顶/取消都不会让会话在 `items` 里换位置，也不会让
  已签发的分页游标失效。

`Session` 模型（§2）新增字段：

```jsonc
Session { id, title, cwd, model, status, pinned_at: string|null, created_at, updated_at }
```

`pinned_at` 为 `null` 表示未置顶；旧客户端忽略该字段即可。

### 32.2 置顶 / 取消置顶

| 方法 | 路径 | 响应 |
|---|---|---|
| POST | `/api/sessions/{id}/pin` | `{ok: true, session: Session}`（`pinned_at` 已设置） |
| DELETE | `/api/sessions/{id}/pin` | `{ok: true, session: Session}`（`pinned_at: null`） |

- **幂等**：已置顶再 POST 不变（保留首次 `pinned_at`），未置顶再 DELETE 不变；
  两种重复调用都返回 `200` 与当前 session。
- **404 仅当会话不存在**：`{"code":"not_found","message":"unknown session <id>"}`。
- 状态**真正变化**时广播一条 `session.updated`，`data.session` 是完整 Session
  （含 `pinned_at`）。重复调用不改变状态，因此不产生额外事件。
- 并发：两个客户端同时 pin 同一会话，数据库层
  `UPDATE ... WHERE pinned_at IS NULL` 只有一个生效（rowcount=1），
  存储的 `pinned_at` 是首次写入的那个，不会出现重复行或第二个时间戳。
- 运行时（adapter 代理）不支持置顶 → `501 pin_unsupported`；
  `GET /api/info.capabilities` 含 `sessions.pin` 时才可调用。

```bash
# 置顶
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID/pin" \
  | jq '{ok, pinned_at: .session.pinned_at}'
# → {"ok":true,"pinned_at":"2026-12-03T05:00:00.000Z"}

# 取消
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID/pin" \
  | jq '{ok, pinned_at: .session.pinned_at}'
# → {"ok":true,"pinned_at":null}
```

### 32.3 列表拆分（`pinned` + `items`）

`GET /api/sessions?limit=&before=` 的响应新增 `pinned`，**其余字段语义不变**：

```jsonc
{
  "items":   [Session, ...],  // 未置顶会话；按 updated_at DESC, id DESC 分页
  "pinned":  [Session, ...],  // 置顶会话；按 pinned_at DESC, updated_at DESC（最多 50）
  "has_more": false,          // 只描述 items
  "next_before": null         // 只描述 items
}
```

- `pinned` 每一页都返回（与 `before` 无关），客户端据此渲染顶部固定区；
  它**不参与分页**，所以不需要、也不应该拿 `next_before` 去翻它。
- `items` **排除** `pinned` 里的会话。`has_more` / `next_before` 只描述 `items`，
  因此游标不需要把置顶混进排序。
- `pinned` 最多 50 条：超过 50 个置顶会话时，按 `pinned_at DESC` 取前 50 进 `pinned`，
  其余仍留在 `items`（并保留各自的 `pinned_at` 字段），保证任何会话都不会从列表消失。
- 不带 `limit` 的旧调用同样返回 `pinned`；旧客户端只读 `items` 不受影响。

### 32.4 兼容性

- 纯增量：新增 `Session.pinned_at`、新增 `pinned` 响应字段、新增两个路由；
  无字段改名、默认排序不变。
- `GET /api/sessions/{id}`、`snapshot.session`、`session.created` / `session.updated`
  携带同一个 `pinned_at`（未置顶为 `null`）。
- `Queue` / 删除 / 导入等既有路径不受影响；置顶状态随会话行一起物理删除。
- 存储迁移是追加式（`SCHEMA_VERSION` 3 → 4），旧数据库无损打开。

## 33. 子代理会话（增量，向后兼容）

opencode / 各类 agent 会把子任务写成**子代理会话**：它们有自己的消息与工具调用，
但属于某个父会话，不应该出现在主会话列表里。产品口径（2026-12-03 定）：

1. **默认折叠**：子代理不出现于主列表，父会话行显示 `↳ N 个子代理`；
2. **只看**：客户端只能读，不能启动/停止子代理；
3. **细节收进卡片**：子代理的工具调用不进父会话时间线，点开卡片看独立时间线。

### 33.1 数据模型

`sessions` 新增三列（迁移 `SCHEMA_VERSION` 5 → 6，追加式）：

| 列 | 类型 | 语义 |
|---|---|---|
| `parent_id` | `TEXT NULL` | 父会话 id；`NULL` = root |
| `kind` | `TEXT NOT NULL DEFAULT 'root'` | `root` / `subagent`，**由 `parent_id` 推导** |
| `label` | `TEXT NULL` | 短显示名（`explore` / `plan` / …），root 为 `NULL` |

- 索引：`(parent_id)` 与 `(parent_id IS NULL, updated_at DESC)` 部分索引；
  默认列表与 `parent_id=` 查询都走索引，不做全表扫描后再过滤。
- `kind` 与 `parent_id` 必须一致：有父 → `subagent`，无父 → `root`。
  迁移与每次写入都会以 `parent_id` 为准修复 `kind`。
- 导入来源的额外字段（opencode `fork_session_id`、token 拆分、`cost`）存进
  `sessions.metadata`（JSON），不进入 contract 核心字段；本地会话为 `NULL`。
- 旧库自动加列：先 `PRAGMA table_info(sessions)`，缺列才 `ALTER TABLE`；
  753 条既有会话保持数据不变（`parent_id=NULL`、`kind='root'`、`label=NULL`）。

`Session` 模型新增三个**可选**字段（缺省即 root，旧客户端忽略即可）：

```jsonc
Session {
  id, title, cwd, model, status, pinned_at, created_at, updated_at,
  parent_id?: string | null,   // 缺省 = root
  kind?: "root" | "subagent",  // 缺省 = root
  label?: string | null        // 子代理短名；root 不出现
}
```

序列化规则：root 会话的 `parent_id` / `label` / `kind` **不出现在 JSON 里**，
因此 root 的 wire 形状与 §32 完全一致；子代理才携带这三个字段。

`subagent_summary`（父会话聚合，见 33.4）：

```jsonc
{ "total": 2, "running": 1, "descendants": 3,
  "children": [
    { "id": "ses_…", "label": "explore", "status": "running",
      "started_at": "2026-12-03T05:00:00.000Z", "finished_at": null,
      "tool_calls": 14, "tokens": 8120, "cost": 0.0123 },
    { "id": "ses_…", "label": "plan", "status": "idle",
      "started_at": "…", "finished_at": "…", "tool_calls": 3, "tokens": 900 }
  ] }
```

- `children` 只列**直接**子级（点开卡片展示的层级）；
- `total` = 直接子级数；`descendants` = 所有层级总数（折叠行 `↳ N` 用这个）；
- `running` 统计直接子级中 `status="running"` 的数量；
- `tokens` 优先用导入源汇总（`metadata.tokens`），本地会话用消息里持久化的
  `usage` 求和；`cost` 仅在来源提供时出现。

### 33.2 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/sessions` | 默认**只返回 root**；`?include=all` 返回全部；`?parent_id=<id>` 返回该父的直接子级 |
| GET | `/api/sessions/{id}/children` | 直接子级 + 每个状态摘要（只读） |
| GET | `/api/sessions/{id}` | 父会话的响应带 `subagent_summary` |

- `include` 只接受 `root` / `all`（缺省 `root`）；其它值 → `400 invalid_include`。
- 列表每项若确有子代理，附加 `subagent_summary`；没有子代理的会话**不出现该键**
  （保持旧 payload 形状）。摘要由一次批量聚合查询得到，不做 N+1。
- `GET /api/sessions/{id}/children` → `{session_id, total, running, descendants, children: [...]}`
  （与 `session.subagents` 的 `data` 同形）。
- 子代理不能通过 `POST /api/sessions` 创建：HTTP 层不暴露 `parent_id`；
  引擎内部（core / import）才写这个字段。客户端对子代理**只读**。
- 运行时（adapter 代理）不支持 → `501 subagents_unsupported`；
  `GET /api/info.capabilities` 含 `sessions.subagents` 时才可调用。

### 33.3 事件 `session.subagents`

父会话的事件流里新事件（客户端据此更新折叠行，不必加载子会话）：

```jsonc
{
  "v": 1, "seq": 42, "ts": "2026-12-03T05:00:00.000Z",
  "type": "session.subagents",
  "session": "ses_parent",
  "data": {
    "session_id": "ses_parent",
    "total": 2, "running": 1, "descendants": 3,
    "children": [ { "id": "ses_child", "label": "explore", "status": "running",
                    "started_at": "…", "finished_at": null,
                    "tool_calls": 14, "tokens": 8120 } ]
  }
}
```

- 触发点：子会话**创建**、**状态变化**（running/idle/error）、**删除**时各推一条，
  都发在父会话的 `session` 下；`seq` 与其它事件共享同一条连续序列，不跳号。
- 子代理自己的消息 / 工具事件仍用子会话的 `session_id`，**从不**进入父会话流。
- 删除父会话会级联删除所有后代（含多级嵌套），并对每个被删会话各发一条
  `session.deleted`。

### 33.4 列表与摘要语义

- 默认 `GET /api/sessions` 等价于 `WHERE parent_id IS NULL`；`pinned` 块同样只含 root。
- `?include=all` 用于「显示全部」的管理视图；`?parent_id=` 用于展开某个父级。
  两者与 `limit` / `before` 游标可以组合，游标语义不变（仍按 `updated_at DESC, id DESC`）。
- `subagent_summary` 的聚合在固定次数查询内完成：
  子会话行（一次）、工具调用计数（一次）、token 汇总（一次）、后代计数（一次递归 CTE）。

### 33.5 导入与 `--relink`

opencode 真实库（`~/.local/share/opencode/opencode.db`，只读 `mode=ro`）事实：

- 表 `session_v2`，`parent_id` 非空即子代理；2026-12-03 实测 766 会话 / 646 子代理。
- 映射：`parent_id` → `Session.parent_id`；`kind = parent_id ? subagent : root`；
  `label` 优先取 `agent` 列，空则取标题首个 `·` / `(` / `（` / `/` 之前的片段，
  再空则 `subagent`。
- `tokens = tokens_input + tokens_output + tokens_reasoning`，连同 `cost`、
  `fork_session_id` 存入 `metadata`；`fork_session_id` 非空当前按 root 处理
  （实测 0 条），但字段不丢。
- 导入报告区分根/子代理：`N 个会话（其中 M 个子代理 / K 个根）`，`--json` 里是
  `sessions_root`、`sessions_subagent`、`subagents_imported`、`subagents_updated`、
  `orphaned_parents`。
- 孤儿：`parent_id` 指向源里不存在的会话时**降级为 root**并计入 `orphaned_parents`，
  不产生悬空 `parent_id`。
- `nini import opencode --relink`：只按源 `id` 匹配已导入的 `oc_*` 行，回填
  `parent_id` / `kind` / `label`（并把源的 token/cost 写回 `metadata`）；不重复插入、
  不重读消息，幂等（两次结果一致）。
  报告：`扫描 766 · 回填 646 · 已是根 107 · 未匹配 N`（`relinked` / `roots` /
  `unmatched` / `orphaned_parents`）。

### 33.6 兼容性

- 纯增量：新增可选字段、三个路由与一个事件；无字段改名、默认列表在全是 root 的
  库上行为与 §32 完全相同。
- 老客户端不发送 `include` / `parent_id` 时只拿到 root 列表，行为不变；
  老客户端忽略 `parent_id` / `kind` / `label` / `subagent_summary` /
  `session.subagents` 也照常工作。
- 删除父会话 → 级联删除后代（选定策略）；删除子会话 → 只影响自身，并刷新父摘要。
- 存储迁移是追加式（`SCHEMA_VERSION` 5 → 6），旧数据库无损打开。

## 34. 回合检查点与自动继续（`turn.checkpoint`）

单回合的工具步数上限是**检查点**，不是回合终点。到达 `max_iterations`（默认 32）时，
引擎继续同一回合，并广播 `turn.checkpoint`；客户端据此在转录里留一个轻量标记。

```jsonc
// turn.checkpoint
{
  "message_id": "msg_…",
  "step": 32,              // 本轮已执行的模型往返数
  "attempt": 1,            // 第几次自动继续（从 1 开始）
  "segment": 2,            // 可选，本次检查点开启的第几段（从 2 开始）
  "max_auto_continues": 12, // 上限：被计次的自动续段次数（步数检查点不计次，见规则 2）
  "auto": true,
  "budget_hit": "steps",   // 可选，触发本段的原因：steps / tokens / seconds
  "budget": 32,            // 可选，触发上限的值（步数 / token 数 / 秒数）
  "tokens_used": 82000,    // 可选，整回合累计（非缓存 input + output）
  "segment_tokens_used": 41000, // 可选，刚结束那一段的 token 数
  "auto_continue_on_budget": true, // 可选，当前自动续段开关
  "elapsed_ms": 540000     // 可选，整回合耗时
}
```

规则：

1. 发出 `turn.checkpoint` 后**不结束回合**：同一 `turn_id` 继续，助理消息与工具结果
   保持在同一条转录里（不新开 user 消息，不重发上下文）。
2. 到达 `max_iterations`（默认 32）是**检查点**，不是终点：引擎自动开启下一段——
   重置本段步数/token/秒数计数，播报 `turn.checkpoint`，并注入一段
   **确定性进度摘要**（已完成步数、工具调用概况、token/耗时预算、最近助理输出，并明确
   「继续未完成的工作」）；摘要走既有的 system directive / trailing wire-only system
   message 通道，**不新增 user 消息、不额外调用模型**，前缀不受影响。
   - **步数检查点不消耗 `max_auto_continues`**（2026-12-29 修订）：现场一个仍在推进的长
     任务在 32×13 = 416 步被截断并提示「上下文耗尽，需要手动继续」，而当时
     `tokens_used` 928,983/2,000,000、active 885s/7200s 都远未触顶。现在只由下面的
     **总保护上限**（`turn_total_tokens` / `turn_total_seconds`）收尾；`turn.checkpoint`
     的 `attempt` 仍逐次递增（供界面显示「已自动继续 N 次」），但不再是步数检查点的闸门。
   - `max_auto_continues` 仍约束**预算触发的**自动续段（`budget_hit` 为 `tokens` /
     `seconds`），`NINI_MAX_AUTO_CONTINUES=0` 仍是「到点即停」（步数检查点直接走收尾路径），
     被 ADR-0014 钉住每会话预算切片的子会话也保留计次行为。
   - 收尾：总保护上限到顶、预算自动续段用完、或 `max_auto_continues=0` 时，引擎要求模型
     先给出「已完成 / 剩余步骤」小结，再以
     `turn.finished{reason:"checkpoint_exhausted"}` 结束（`budget_hit` 说明是哪一条）。
3. `turn.finished` 新增可选字段 `checkpoints: N`（本回合播报过的 `turn.checkpoint` 数）。
4. 硬上限用资源表达：`turn_budget_seconds`（默认 1800，**按段、按 active time**）与
   `turn_budget_tokens`（默认 400000，**按段**）。任一超限时，若
   `auto_continue_on_budget` 开启（默认 true）且未到 `max_auto_continues` 与总保护上限，
   则与第 2 条一样自动开下一段并重置该段计数；否则走收尾路径，`reason:"checkpoint_exhausted"`，
   并带可选字段 `budget_hit: "tokens" | "seconds" | "total_tokens" | "total_seconds"`、
   `tokens_used`、`budget`（`budget` 的单位由 `budget_hit` 决定：token 数或秒数）。
   字段都可缺省，老客户端忽略；`reason` 枚举不变。
   - `auto_continue_on_budget=false`（`NINI_AUTO_CONTINUE_ON_BUDGET=0/false/off`）恢复旧行为：
     预算一超就停并提示「继续」（步数检查点仍按第 2 条自动继续）。
   - **总保护上限**（不会被自动续段重置）：`turn_total_tokens`（默认 2000000 = 5×段预算）与
     `turn_total_seconds`（默认 7200，active time）；达到时以 `checkpoint_exhausted` 结束，
     `budget_hit` 为 `total_tokens` / `total_seconds`，`budget` 为总上限值。
   - 子代理按 ADR-0014 钉住的每会话预算切片（`set_turn_budget`）是**硬上限**，不会被
     预算自动续段重置。
5. `turn_budget_tokens` **只计真实工作量**：`input_non_cached + output`
   （`input_tokens - cached_tokens`，下限 0）。`output` 即提供方的
   `completion_tokens`，已经包含 reasoning token
   （`completion_tokens_details.reasoning_tokens` 是其子集，不能重复加）。
   缓存命中的 prompt token 便宜一个数量级，不计入预算，否则预算会提前几个数量级耗尽。
   `turn_total_tokens` 用同一口径，但累计整回合且不重置。
6. **秒数预算扣除工具执行耗时**：每段墙钟减去本段工具实际执行秒数（`turn.checkpoint`
   与 `turn.finished` 的 `elapsed_ms` 仍是整回合墙钟）。长 gate / build 等待不烧时间预算；
   工具耗时由引擎在工具调用处统计并注入可替换时钟，便于单测。
7. 用户显式 stop / abort 立即生效：取消当前回合任务与 scope，不再开启下一段，
   `turn.finished{reason:"aborted"}` 的 `checkpoints` 与实际播报的 `turn.checkpoint` 数一致。
8. 客户端：
   - 收到 checkpoint → 在对应消息后渲染一行 `↳ 已自动继续 ×N`（可点击展开细节）；
   - 收到 `checkpoint_exhausted` → 显示「继续」动作，复用同一会话上下文；
   - 老客户端忽略该事件即回到旧行为（只是看不到标记）；新字段全部为增量可选。
9. 配置：`NINI_MAX_ITERATIONS`（检查点步数）、`NINI_MAX_AUTO_CONTINUES`（默认 12）、
   `NINI_AUTO_CONTINUE_ON_BUDGET`（`0/1/false/true/off/on`，默认 on，非法值回退默认并告警）、
   `NINI_TURN_BUDGET_SECONDS`、`NINI_TURN_BUDGET_TOKENS`、`NINI_TURN_TOTAL_SECONDS`、
   `NINI_TURN_TOTAL_TOKENS`；`NINI_MAX_AUTO_CONTINUES=0` 等价旧行为（到达检查点即停）。
   `GET /api/info` 暴露 `max_iterations`、`max_auto_continues`、`turn_budget_seconds`、
   `turn_budget_tokens`、`auto_continue_on_budget`、`turn_total_seconds`、`turn_total_tokens`
   （平铺）以及等价的 `turn{}` 对象，`nini status` 的 `turn` 行展示同样四个数。
10. `turn.finished` 另外**总是**带 `agent_version`（跑完该回合的引擎版本）以及 `model`
    （该回合实际使用的模型 id，回合在首次模型调用前被 abort 时可缺省）。两者都是增量可选
    字段，老客户端忽略即可；指标按版本分段与「模型慢还是预算紧」的排查都依赖它们。

## 35. 会话重命名（增量，向后兼容）

会话标题在协议里一直可读不可写：`POST /api/sessions` 只能创建时给标题，改名只能靠客户端
本地改内存，重启即丢。§35 补上写路径，并且**只允许改 title**——`updated_at` 是列表排序与
游标分页的依据，`pinned_at` 决定置顶块，`status` 是引擎状态，三者都不能被一次改名顺手动到。

### 35.1 REST

| 方法 | 路径 | body | 响应 |
|---|---|---|---|
| PATCH | `/api/sessions/{id}` | `{"title"?, "cwd"?, "model"?}` | `200 {"session": Session}` |

```bash
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"title":"周报整理"}' "$BASE/api/sessions/ses_01H..." | jq
# → {"session":{"id":"ses_01H...","title":"周报整理","cwd":"/w","model":"...",
#               "status":"idle","pinned_at":null,
#               "created_at":"2026-12-04T10:37:38.189Z",
#               "updated_at":"2026-12-04T10:37:38.189Z","queue_len":0}}
```

- **标题规则**：`title.strip()` 后长度必须是 `1..200`。空白（含纯空白）、超过 200 字符、
  缺字段 → `422 {"code":"invalid_title","message":"..."}`。
- **未知会话** → `404 {"code":"not_found"}`。
- **响应体**与 `GET /api/sessions/{id}` 的 dump 一致（`queue_len`、`subagent_summary` 等增量
  字段照带；有回合历史时同样带可选 `last_turn`），客户端可以直接用它替换缓存行。
- **语义**：只改 `title`。`updated_at`、`pinned_at`、`status` 及其它列**逐字节不变**，
  因此改名不会让会话在 `items` 里换位置，也不会让已签发的 `before` / `next_before` 游标失效。
- 标题**真正变化**时广播一条 `session.updated`（`data.session` 是完整 Session）；改成同一个
  标题（strip 后相同）返回 `200` 且不产生事件。
- **子会话只读（§33 一致性）**：`parent_id` 非空（`kind=subagent`）的会话在 UI 上是只读的，它只是
  父回合的一部分，不是用户独立驱动的对话。因此 PATCH 只要带 `model` 就回
  `409 {"code":"subagent_read_only","message":"...","session":"ses_..."}`，且**不写任何列**；
  `title` / `cwd` 的既有行为不变（§35.1 与 R2.2 都没有排除子会话，仍可改）。
- 运行时（adapter 代理）不支持改名 → `501 {"code":"rename_unsupported"}`；
  `GET /api/info.capabilities` 含 `sessions.rename` 时才可调用。

### 35.2 能力位

`GET /api/info` → `capabilities` 数组新增 `"sessions.rename"`（与 `sessions.pin` 同级、同样
按运行时能力探测：stub 与 core 都为 true，不支持该 hook 的 adapter 代理不出现）。

### 35.3 WS RPC（中继模式）

| 方法 | params | 结果 |
|---|---|---|
| `sessions.rename` | `{"id": "...", "title": "..."}` | `{"session": Session}` |

中继模式下客户端不直连 service，写通道走 §15 的 `rpc` 帧：帧里的 `method` 就是 REST 动词
（`PATCH` / `POST` / `DELETE` 等），`path` 是 `/api/...`，service 把它派发进自己的 ASGI 应用，
所以 `PATCH /api/sessions/{id}` 与直连的语义、状态码、错误体完全一致——中继只搬字节，不解包。
对 agent 侧，adapter 用同名 JSON-RPC 方法 `sessions.rename`——它是 **§25 必需方法集合之外的可选扩展**
（与 §32 的 `sessions.pin` 同级：只在 `_HANDLERS` 里可派发，不进 `protocol.METHODS`），
能力位 `sessions.rename` 同样只在 adapter 覆盖了 `rename_session` hook 时声明；未覆盖时调用回
`-32601 method_not_found`，且能力位不出现。

### 35.4 兼容性

- 纯增量：新路由 + 一个新能力位 + 一个可选 RPC 方法，无字段改名、无默认行为变化。
- 老客户端不调用 `PATCH` 时行为完全不变；老 service 收到 `PATCH` 会回 `405`，新客户端应先
  看 `/api/info.capabilities` 是否含 `sessions.rename`。
- `Session` 模型不变（§2 已有 `title`）；存储不变（`sessions.title` 早已存在），无迁移。

### 35.5 同一次 PATCH 换模型（§35 增量，只影响后续回合）

「在已有会话里换模型」不是改默认模型：`PUT /api/providers/default` 只把**新会话**指向新的
`provider/model`，从不改写已有会话行（它的 docstring 就是这么写的）。而每个回合是按**会话行
自己的 `sessions.model`** 路由 provider 的，所以已有会话换模型必须写会话行——就是这里。

- **body**：`{"model": "provider/model"}`。与 `title` / `cwd` 一样可选、可组合；**只给
  `model`** 也是合法 PATCH（不触发 `invalid_patch`），三者都没有才是 `invalid_patch`。
- **语义**：只影响**后续回合**。`sessions.model` 是回合开始时 `_route_provider` 的输入；
  正在跑的回合在开始时已经绑定 provider（`turn["provider"]`），切模型不会换掉它，也不会
  重写历史消息。
- **不动时间戳/状态**：`updated_at`、`pinned_at`、`status` 逐字节不变——理由与 §35.1 相同
  （列表排序、游标分页、置顶块都不能被一次编辑弄乱）。
- **校验（写之前，只读）**：ref 必须是 `provider/model` 且能在 `providers.json` 的 catalogue
  里路由到一个 provider；否则
  `422 {"code":"invalid_model_ref"}`（格式不对）/
  `422 {"code":"model_not_found"}`（catalogue 里没有，或该 provider 不列这个 model）。
  这两个码与 `PUT /api/providers/default` 完全一致（§26）。**被拒时行不被修改**，也不会写入
  一个永远路由不到的 model 字符串（那会让后续回合静默回落到默认网关或 503）。
- **响应与事件**：与 §35.1 相同——`200 {"session": Session}`（`GET /api/sessions/{id}` 同一
  dump）；模型**真正变化**时广播一条 `session.updated`（`data.session` 是完整 Session），
  改成同一个 ref 返回 `200` 且不产生事件。
- **能力位**：`GET /api/info.capabilities` 新增 `"sessions.model"`，与 `sessions.rename` 同样
  按运行时探测（core 实现了 `set_session_model` 才宣告）。未宣告 = 老 daemon，客户端保持
  「切换只影响新会话」的旧行为；运行时在但缺少该 hook → `501 {"code":"model_switch_unsupported"}`。
- **子会话只读**：`parent_id` 非空（`kind=subagent`）的会话不可换模型——
  `PATCH {"model": "..."}` → `409 {"code":"subagent_read_only","session":"ses_..."}`，行不被修改；
  `title` / `cwd` 不受影响（见 §35.1）。
- **存储**：`sessions.model` 从 v1 就有，无迁移；`Session` 模型不变。

## 36. 中途投递（`delivery`，增量，向后兼容）

回合进行中想改主意（"先别跑测试，先改 README"）以前只有两条路：等这回合跑完（§28 排队），
或 `abort` 后重发整段上下文。§36 增加一个可选 body 字段 `delivery`，让一条 prompt 在**当前回合
的下一个模型调用边界**注入（`steer`），或在必要时打断当前回合让队列接管（`break`）。
同会话仍然最多一个回合：`steer` 只能落在既有回合的 step 边界上，不并发第二个回合。

### 36.1 请求：`delivery`

`POST /api/sessions/{id}/prompt` 在 §3 / §28.1 的 body 上多一个可选字段：

```jsonc
{
  "text": "先别跑测试，先改 README",
  "attachments": [],
  "client_request_id": "01J…",
  "delivery": "auto"   // 缺省 = 不带该键 = 旧行为，逐字节不变
}
```

| `delivery` | 行为 | 对当前回合 |
|---|---|---|
| `queue` | 下一回合执行（等价 §28 `queue=true`） | 无影响 |
| `steer` | 当前回合下一个边界注入，模型下一步读到 | 无影响（不改 transcript，等边界） |
| `break` | 打断当前回合，消息接管（必要时占队头） | 丢弃进行中的工具/子代理 |
| `auto`（缺省） | 按回合阶段判定：`tools`/`streaming`→`steer`，`awaiting-subagent`→`queue`，`idle`→普通开回合 | — |

- **`delivery` 非空时压过 `queue` 布尔**：是否排队由 `delivery` 决定，body 里同时带的 `queue`
  被忽略而不是报错（`delivery:"queue"` 与 `queue:true` 是同一个请求）。`priority` 仍按 §28
  生效于排队路径。
- **缺省 `delivery`（不带该键）逐字节保持 §28 现状**：`queue=false` 且忙仍 `409 session_busy`，
  `queue=true` 仍是 §28 的 202 入队。
- **未知取值** → pydantic `422`，在触碰会话之前拒绝（不落库、不开回合）。
- `auto` 的判据是 agent 显式维护的**回合阶段**（`tools` / `streaming` / `awaiting-subagent` /
  `idle`），不是流式期间不可判的"有没有工具在跑"。

### 36.2 状态码

| 场景 | 码 | body |
|---|---|---|
| `steer`，受理到存活回合 | 200 | `{"message_id":"msg_…","delivered":"steer","delivery_state":"accepted","turn_id":"msg_…"}` |
| `steer`，受理时无存活回合（降级为普通开回合，不写 `steer_of`） | 200 | `{"message_id":"msg_…","delivered":"turn","turn_id":"msg_…"}` |
| `queue`（§28 不变） | 202 | `{"queued":true,"queue_id":"q_…","position":2,"message_id":null}` |
| `break` 出口 A：旧回合已退场，新回合立即开 | 200 | `{"aborted":true,"queued_next":false,"message_id":"msg_…","cleared_queue":0,"kept_partial":true}` |
| `break` 出口 B：≤10 s 未退场，消息落库并占优先段 index 0 | 202 | `{"aborted":true,"queued_next":true,"message_id":"msg_…","turn_id":null,"cleared_queue":0,"kept_partial":true}` |

- `delivered` 只有 `steer` / `turn` 两值；break 用 `aborted` + `queued_next` 区分，不用 `delivered`。
- `delivery_state` **只**出现在 `delivered:"steer"`，且只有 `accepted`——响应不谎报"已注入"，
  它只表示"已受理、等待边界"；`turn.steered` 才是"provider 已读到"。
- `delivered:"turn"`（steer 打到 idle）不产生 `turn.steered` / `turn.steer_dropped`，与旧客户端
  `queue=false` 路径的普通回合一致。
- `break` 无活回合时退化为普通开回合：`aborted:false`、`kept_partial:false`。
- break 出口 B 的 `queue_id` / `position:1` 通过 `turn.broken` 下发，不进响应体（见 §36.3）。

### 36.3 新事件

```jsonc
// turn.steered —— 一条 steer 被 provider 读到（每 message_id 至多一次）
{"message_id":"msg_…","turn_id":"msg_…","step":7,"submitted_step":6,"requested_at":"…","at":"…"}

// turn.steer_dropped —— 这条 steer 没在本回合被读（转排队或撤回）
{"message_id":"msg_…","turn_id":"msg_…","outcome":"queued|discarded",
 "reason":"no_boundary|timeout|aborted|failed|user",
 "queue_id":"q_…","position":1}

// turn.broken —— break 的唯一受理事件，两个出口都发
{"message_id":"msg_…","phase":"tools|streaming|awaiting-subagent",
 "kept_partial":true,"queued_next":false,"queue_id":null,"position":null}

// turn.break_failed —— 60 s 仍未退场（卡死出口），消息留在队头、只补终态事件
{"message_id":"msg_…","queue_id":"q_…","reason":"turn_stuck","retired_after_s":60}
```

- `turn.steered` 只在 provider 确认后发布（首个 delta 或流正常 `Done`）；`consumed` 之后不再发
  该消息的任何 `turn.steer_dropped`。
- `turn.steer_dropped.outcome` 区分"转排队仍会送达"（`queued`）与"未送达"（`discarded`）；
  `position` 是 1-based 定稿位置，布局未定稿前可能为 `null`（由 `queue.reordered` 一并定稿）。
- `turn.broken` 是 break 的**唯一受理事件**，两个出口都发；出口 B 的 `position` 恒为 `1`。
- `turn.break_failed` 只在任务吞掉取消、60 s 仍未退场时出现；消息不丢，仍在队列 index 0。

### 36.4 扩展既有事件与队列事件（加可选字段）

```jsonc
// turn.finished 追加
{"…":"…","steers":2,"steers_evicted":1}

// queue.reordered 复用 §28.3 的事件与 items 字段，只新增一个 reason 取值
{"items":["q_…","q_…"],"reason":"steer_promoted"}
```

- `steers` = 本回合真正 `consumed` 的插话次数；`steers_evicted` = 被移出上下文窗口的插话数。
  **两者总是存在**（无插话时为 `0`），是纯增量字段，老客户端忽略即可。
- `queue.reordered` 的既有取值 `promote`（§28.4）不变；`steer_promoted` 只在 steer 转排队、
  优先段布局定稿时出现一次。
- **`kept_partial` 不在 `turn.finished`**：它只出现在 break 的响应体与 `turn.broken` 里。

### 36.5 `messages.data`（随 `message.updated` 广播，无协议升级）

一条 steer 的 user message 行带三个新键：

```jsonc
{"steer_of":"msg_<turn 的 user message id>", "step": 7,
 "steer_state":"pending|inflight|consumed|queued|discarded"}
```

| `steer_state` | 含义 | 是否进本轮 wire |
|---|---|---|
| `pending` | 已受理，等边界 | 否 |
| `inflight` | 已进本次请求，等 provider 确认 | 是（本次请求携带） |
| `consumed` | 已注入且 provider 已确认 | 是（后续请求携带） |
| `queued` | 转下一回合 | 否 |
| `discarded` | 未送达不补发 | 否 |

- `inflight` 的**可见性**：它已是"本次请求在途"，对模型可见，但客户端不新增第五种视觉状态，
  文案与 `pending` 相同（避免"已受理 → 已读到"之间的二次跳变）。
- `pending` / `queued` / `discarded` 的 steer 行**不进**本轮 provider transcript；只有 `inflight`
  / `consumed` 可见。未知取值按 `consumed` 读回（保守：宁可让历史插话可见，也不静默吞掉）。
- `steer_state` 是只读投影；唯一写入者是 agent 的 `_settle_steers` 单点迁移，客户端
  **不得**自行推断"应该已经读到了"。

### 36.6 能力位与常量

- `GET /api/info.capabilities` 增加布尔值 `prompt.steer`。缺该位 → 客户端应隐藏 steer、退回
  queue / 旧行为；adapter 代理或 `NINI_STEER=off` 时该位**不出现**（而不是出现后静默降级）。
- `NINI_STEER=off` 使服务端把每个 `delivery` 都解成 `queue`，同时不宣告 `prompt.steer`。
- 超时：`NINI_STEER_BOUNDARY_TIMEOUT_S`（默认 90 s，夹到 `[10, 600]`）。`pending` 超过它且
  仍在 `streaming` → 结算为 `queued`（`turn.steer_dropped{reason:"timeout"}`）；`inflight`
  不超时（请求已发出，由 provider 自己的超时接管）。
- 运行时（非契约）：break 退场等待 `10 s`，退场守望截止 `60 s`。

### 36.7 break ≠ abort

`abort`（§28.5）停止当前回合**并清空队列**；`break` 不碰队列的其余条目——它把新消息
落到队头，旧回合退场后让**队列接管**。所以 break 之后用户排队的问题还在，只是新消息先跑。

### 36.8 兼容性

| 面 | 承诺 |
|---|---|
| §25 METHODS | 仍为 9 个、顺序不变；`prompt` 仍是 `delivery` 的载体，不新增方法 |
| §28 `prompt.queued` / `prompt.dequeued` | 字段语义不动；steer 入队走 `turn.steer_dropped` + `queue.reordered` |
| 老服务端 + 新客户端 | 不认 `delivery` 即忽略 → 行为等价 `queue` / 现状（服务端无该字段时按 §28 处理） |
| 新服务端 + 老客户端 | 不发 `delivery` → 请求 / 响应逐字节不变；`turn.finished` 多两个恒为 `0` 的统计字段（`steers`/`steers_evicted`），忽略即回到旧行为 |
| `messages.data` | 是 JSON 列，加三个键无需 schema 升级、无迁移脚本 |

- 一次请求不带 `delivery` 时，§28 的入队响应与事件完全不变；§29 的 `turn.finished` 只多出
  `steers` / `steers_evicted` 两个恒为 `0` 的统计字段，其余字段与语义不变。
- 回退是单点的：客户端删掉 steer 入口，或服务端 `NINI_STEER=off`，都退回 §28 行为。

### 36.9 多 agent：能力位含义与 `409 delivery_unsupported`

能力位 `prompt.steer` 是**全局**的，会话是**具体**的，两者在守护进程里配了多个 agent 时必须分开读：

- 只要**已连上**的 agent 里有一个支持 §36（例如内建 core），能力位就是 true；
- 一个都不支持，或还没有 agent 连上 → false。**不做冷启动猜测**：不能拿"某个还没握手的
  profile 也许支持"去覆盖已连接 agent 的明确否定，否则前端会渲染一个点下去必然报错的按钮；
- core 即使不是 `default` 也会在守护进程启动时被预热（in-process，幂等），否则
  `default = ACP` 的配置会永远看不到这个能力位。

对**不支持 §36 的那个 agent 的会话**发 `delivery:"steer"` 或 `"break"`：

```
409 {"code": "delivery_unsupported", "message": "agent 'acp' cannot be steered (delivery='steer' needs contract §36)"}
```

服务端**不会**把它悄悄降级成排队——"你以为插话了、其实排到了队尾"是比报错更糟的谎，而且这条消息
既没有落库也没有入队。客户端有两种合法处理：

1. 提示"该 agent 不支持插话"；
2. 改用 `delivery:"queue"` 重发，并告诉用户"已改为排队"。

只支持 §28 的 agent 收到 `delivery:"queue"` 会按 `queue: true` 直接送达，不会 409。
`delivery:"auto"` 打到不支持 §36 的 agent 同样 409——在不支持回合阶段的运行时上无法正确解释 `auto`。



## 37. 项目 → 多个会话（增量，向后兼容）

v5 起「项目」是数据库里的一行，不是进程：一个项目可以有任意多个会话，会话列表能按项目
过滤。§37 把这条关系补进契约——`GET /api/projects` 回答"有哪些项目、各自几个会话"，
`GET /api/sessions?project=` 回答"这个项目的会话"，能力位 `projects.list` 告诉客户端
能不能画这个入口。

**不传 `project` 的会话列表逐字节不变**：`GET /api/sessions` 不带 `?project=` 时，响应
（`items` / `pinned` / `has_more` / `next_before` / `queue_len`）与 §27 / §32 完全一致，
老客户端读到的仍是原来那份 JSON。会话的 wire 形状也没有新增 `project_id` / `path` 键
（§37.4 是数据库列，不是 REST 字段）。

### 37.1 `GET /api/projects`

```
GET /api/projects
→ 200 {"items": [{"id", "path", "name", "remote", "last_used", "sessions"}]}
```

| 字段 | 类型 | 语义 |
|---|---|---|
| `id` | string | 项目 id，**12 位十六进制**（`sha256(realpath)[:12]`）。它同时是 `sessions.project_id` 和 `?project=` 接受的值 |
| `path` | string \| null | 归一化后的绝对根（`realpath`），也是 `projects.path` 的唯一键；同样可作为 `?project=` 的值 |
| `name` | string | 显示名，`"<basename>-<id 前 8 位>"`；没有名字时是 `""`（不是 null） |
| `remote` | string \| null | git `origin` 远程（读 `.git/config`，非 git 根为 null） |
| `last_used` | string \| null | 最近一次**在线**写入（归档会话或登记根）的时间（毫秒 `Z`）；`null` = 没有记录——迁移/导入写入的行不会带这个戳，所以 `null` 不等于"从未用过" |
| `sessions` | int | **该项目的根会话数**，口径见下 |

- **`sessions` 只数根会话，且只数 core 持有的行**：`parent_id IS NULL`（子代理是父会话
  的一部分，不是侧边栏的第二行）且 `source IS NULL`（导入镜像如 opencode 的 `oc_*` 副本
  不算，因为项目视图只问 core，数进去会承诺列表随后拒绝显示的会话）。
- **顺序**：`last_used DESC`；`last_used` 为 null 的项目排在所有有戳的项目之后；同一时间戳
  再按 `path` 排，保证顺序是全序（客户端不会看到两次请求之间抖动）。
- **空表就是 `{"items": []}`（200）**：没登记过项目、runtime 没有 `projects` 表、adapter
  代理降级，三者同形，**永不报错**——"这台机器还没有项目"是正常状态，客户端不需要特判。
- 该端点**没有**分页参数（`limit` / `before` 会被忽略，不报错）：项目数是一个人能手数过来的
  量级，列表一次性返回。

### 37.2 `GET /api/sessions?project=<id | 绝对路径>`

在 §27 的列表上多一个可选查询参数：

```
GET /api/sessions?project=<id | 绝对路径>&limit=&before=&include=&parent_id=
```

- **过滤范围是 `items` 和 `pinned` 两块，不是只 `items`**：置顶块必须和 `items` 处在同一个
  项目里，否则 A 项目的视图会显示 B 项目的置顶（§32 的 `pinned` 因此也接收同一个
  `project_id`）。
- **分页语义不变**：`has_more` / `next_before` 只描述**过滤后**的列表，游标在过滤条件内续页
  （`WHERE project_id = ?` 是每页查询的一部分），所以项目内翻页不重不漏，也不会把别的
  项目的会话漏进来。"不重不漏"指行不重复、不跳过；一页的条数不会因为"剔行"而短于实际
  命中数。
- **项目视图只含 core 自己持有的行**：导入镜像（`source` 非 NULL、属于别的 agent 的会话
  副本）在 core 的分页 SQL 里就被排除（`WHERE project_id = ? AND source IS NULL`），
  `limit + 1`、`has_more`、页长与 `GET /api/projects` 的 `sessions` 计数都基于同一结果集。
  因此 `items: []` 确实表示项目里没有更多会话，客户端可以用"空页 = 到底"终止，而不必只
  依赖 `has_more`。镜像行仍出现在不带 `project` 的全机器列表里。
- **`include` / `parent_id` 与项目过滤正交**：`include=root`（缺省）在项目视图里仍然折叠
  子代理；`parent_id` 优先于 `include`，且子代理永远不跨项目（`?project=B&parent_id=<A 的
  父会话>` 得到空列表，而不是 A 的子代理）。
- **值可以是 id 也可以是绝对路径**：路径先 `realpath` 归一化（`/x/../x`、软链、结尾 `/`
  都落到同一条 `projects.path`），再匹配；id 先按 id 查，查不到才按路径查。
- **`project=` 为空串或纯空白 = 不传**（与其它查询参数一致），请求仍是全机器列表。

状态码：

| 场景 | 码 | body |
|---|---|---|
| 命中项目 | 200 | §27 的形状，`items` / `pinned` 都在过滤内 |
| id 或路径不指向任何项目 | 404 | `{"code": "project_not_found", "message": "…"}`，**不带 `items`** |
| runtime 不能按项目过滤（adapter 代理 / 无 `projects` 能力的旧实现） | 501 | `{"code": "projects_unsupported", "message": "…"}` |

- **404 绝不退化成"返回全部"**：一个以为自己在看某项目的客户端，拿到全机器列表比拿到错误
  更糟。所以未知 id/路径是 404，响应体里没有 `items` 键。
- **501 也绝不退化成"忽略参数"**：runtime 没有该能力时（`get_project` 不可调用，或有
  `get_project` 但列表不能按项目分页），一律 501 `projects_unsupported`，而不是把过滤悄悄
  丢掉。
- 404 与 501 是两种不同的失败：404 说"这个项目不在"，501 说"这台守护进程不会"。客户端
  处理也不同——404 清掉保存的选择并提示一次，501 直接退回扁平列表。

兼容承诺：

| 组合 | 行为 |
|---|---|
| 新服务端 + 不带 `?project=` 的请求 | 与 §27 / §32 逐字节一致（含 `pinned` 与 `queue_len`） |
| 新服务端 + 带 `?project=` | 本节语义 |
| 老服务端 + 带 `?project=` | 未知查询参数被忽略，返回全机器列表；因此客户端**必须先看能力位**（§37.3），不能盲发 |
| 老客户端 + 新服务端 | 不发 `?project=` 即回到旧行为；项目字段不在会话 payload 里，无需迁移 |

### 37.3 能力位 `projects.list` 与多 agent 口径

`GET /api/info.capabilities` 增加一个布尔位 `projects.list`。

- **缺该位 = 不要画项目入口**：老守护进程、adapter 代理、没有 `projects` 表的运行时都
  不宣告它。客户端据此保持扁平列表，而不是渲染一个永远空的"项目"栏。
- **探测规则与 §32 / §35 同构**：runtime 若显式实现 `projects_supported`，以它的答案为准；
  没有这个钩子时，才看 `list_projects` 是否可调用。这样 adapter 代理/演示 stub 能诚实地说
  "不支持"，而不是先宣告再 501。
- **`/api/projects` 即使能力位缺失也会回 200 `{"items": []}`**：能力位回答的是"这份列表
  有没有可能非空"，端点本身永远不报错。两者不要混着读。

**多 agent 口径（重要）**：项目属于 **core（内建）profile**，ACP 会话不属于任何项目。

- 连接了 core + ACP 时，`projects.list` 的答案来自**已连上的 core profile**，不是 router
  自己（router 必须拥有 `list_projects` 才能转发，用它自己的 `callable` 判断会永远为真）。
  core 没连上、或 core 版本早于项目 API → 不宣告该位。
- **选中项目时，列表里只有 core 会话**：带 `project_id` 的 `page_sessions` /
  `list_pinned_sessions` 只问 core，不把 ACP 的并集混进项目视图（混进去会显示这个项目从
  没持有过的会话）。`has_more` / 游标也来自 core 自己，在过滤内续页。
- **ACP 会话不会消失**：它们仍在**不带 `project`** 的全量列表里，也仍可按 id 深链打开
  （`GET /api/sessions/{id}` 200，带 `agent` 字段）。项目视图是"缩小"，不是"替换"。
- 带 `project` 的列表请求在 router 上是**唯一**能用 `before` 的路径；不带 `project` 的并集
  列表没有跨 agent 游标，`before` 仍是既有的 501（§27 的既有行为，不是新增限制）。

### 37.4 数据模型

v5 迁移新增一张表与两列（`projects` 表由 `_DDL_V5` 建，`sessions` 的两列同日加入）：

```sql
CREATE TABLE projects (
    id             TEXT PRIMARY KEY,
    path           TEXT UNIQUE,        -- realpath 后的绝对根，唯一
    name           TEXT NOT NULL DEFAULT '',
    git_common_dir TEXT,
    remote         TEXT,
    created_at     TEXT NOT NULL,
    last_used      TEXT                 -- 可为 NULL（迁移/导入行没有这个戳）
);

ALTER TABLE sessions ADD COLUMN project_id TEXT;  -- → projects.id
ALTER TABLE sessions ADD COLUMN path       TEXT;  -- cwd 相对项目根
```

`sessions.project_id` 与 `sessions.path` 的语义：

| 列 | 取值 | 含义 |
|---|---|---|
| `project_id` | 12 位十六进制 | 会话归档到的项目（= `projects.id`） |
| `project_id` | `NULL` | **未归档**：该行建立时还不存在项目归档规则（升级前的存量会话），或运行时无法归档 |
| `path` | `''` | 会话 `cwd` **就是**项目根本身 |
| `path` | 相对路径 | 会话 `cwd` 在项目根之下，例如 `"packages/core"` |
| `path` | `NULL` | `cwd` 未知，或该项目没有文件系统根（迁移里的 legacy 项目） |

**归档规则**：会话创建或改 `cwd`（`PATCH /api/sessions/{id}`）时，按 `cwd` 归到**最具体**
的已注册根（嵌套根里深者胜，与 v5 迁移同一条规则），`path` = `cwd` 相对该根；同一步
upsert `projects` 行并刷新 `last_used`，所以新会话立刻出现在 `GET /api/projects` 里，
其 id 也立刻能在 `?project=` 解析。根来自可写根白名单（workspace ∪ 已登记项目根），
归档**不会扩大**守护进程可写的范围。

`projects` 行还有第二个写入者：**登记一个根**（`POST /api/workspaces`，即
`nini workspace add`）也会 upsert 该行并写 `last_used`——所以"项目存在但没有会话"
（`sessions: 0`）是正常状态，不是脏数据。

- 项目属于 **core** 的库：`projects` 表与 `sessions.project_id` 都住在内建 runtime 里，
  ACP 会话没有这两列的值（未归档）。
- 两个字段**不在会话的 REST/WS payload 里**：`Session` 模型没有 `project_id` / `path` 键，
  它们是服务端内部归档状态。客户端只通过 `?project=` 与 `GET /api/projects` 使用它们。

### 37.5 已知限制

1. **升级前的存量会话可能 `project_id` 为 `NULL`**。归档只发生在会话创建/改 `cwd` 时，
   以及 v5 迁移对 `--source` 旧目录的会话做一次推断（按 `cwd` 找 `.git` 根，找不到再退回
   该源的 registry 路径）。已经躺在合并后 v5 目标库里、`project_id` 仍为 NULL 的行，
   当前**没有**单独的"回填"命令，它们不会出现在任何项目视图里（但在全量列表里在）。
2. **输入框新建会话若客户端未指定 `cwd`，会落到守护进程的 workspace 项目**。`cwd` 缺省时
   `RootSet.resolve` 回落到 `--workspace`，会话因此归档到 workspace 那个项目，而不是用户
   正在看的项目——客户端要在新建请求里显式传 `cwd` 才能落到想要的项目。

## 38. 收藏：回合快照跨端共享（增量，向后兼容）

收藏的对象是**一个回合**：该回合的原文 + 会话标题 + 模型 + 两个时间戳，不引用会话行或消息行，
所以会话被删除、被导入到别处都不影响它。v1.3 之前这条列表只存在于 web 的 `localStorage`
（key `nini.web.favorites`，上限 200），同一台守护进程的浏览器与 App 因此各有一份互不相干的
数据。§38 把列表搬到守护进程，并用事件实时推送——客户端不需要轮询，也不需要重开面板才看到
另一端的写入。

存储是**独立 sqlite 文件** `<NINI_HOME>/favorites.db`（WAL），不与会话库混用：收藏是客户端
自己写的文本，导入/清理会话不能碰到它。鉴权沿用 §5 的 `TokenAuthMiddleware`（Bearer token /
`?token=`），**没有** loopback 例外，本机 CLI 与远端客户端同一口径。

### 38.1 数据模型

```sql
CREATE TABLE favorites (
    id            TEXT PRIMARY KEY,   -- message id，同时是幂等键
    session_id    TEXT,
    session_title TEXT,
    role          TEXT NOT NULL,
    text          TEXT NOT NULL,
    model         TEXT,
    at            TEXT,               -- 消息本身的时间（客户端给，可空）
    saved_at      TEXT NOT NULL       -- 收藏时间（**服务端**写，不可客户端覆盖）
);
CREATE INDEX favorites_saved_at_idx ON favorites (saved_at);
```

线上形状 camelCase，与 web 的 `FavoriteTurn` 完全相同（web 可原样存取）：

```jsonc
FavoriteTurn {
  id: string,            // message id，唯一
  sessionId: string | null,
  sessionTitle: string | null,
  role: string,          // 缺省 "assistant"
  text: string,          // 原文，必须非空白
  model: string | null,
  at: string | null,     // 消息时间
  savedAt: string        // 收藏时间（服务端写；客户端传了也忽略）
}
```

- `role` 缺省 `"assistant"`；`sessionId` / `sessionTitle` / `model` / `at` 传空串或纯空白时
  落库为 `null`（客户端显示"未知"而不是空标签）。
- **T856 保留字掩码**：`model` 若是保留演示引擎名 `echo`（历史收藏行仍可能存着），出网时
  `_wire()` 置为 `null`；**库列保持原值**（与 T854 同一口径，复用 `is_reserved_engine` 唯一判定）。
  `/api/favorites` 列表与 POST/单条响应都走同一个 `_wire()`；本切片不存在
  `/api/favorites/search` 路由。
- `id`：`strip()` 后非空且 ≤ 256 字符。
- `text`：`strip()` 后非空；**UTF-8 编码后 ≤ 65536 字节（64 KiB）**，超出拒绝（不截断）。

### 38.2 端点

前缀 `/api`，全部要求认证。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/favorites` | → `{items: [FavoriteTurn], total}`；`savedAt` 倒序，同刻按 `id` 倒序 |
| POST | `/api/favorites` | body = `FavoriteTurn`（`savedAt` 由服务端写）→ `{ok, favorite, created, total}` |
| DELETE | `/api/favorites/{id}` | 删单条 → `{ok, removed, total}`；不存在 = 200 + `removed:false` |
| DELETE | `/api/favorites` | 清空 → `{ok, removed}` |

```jsonc
// POST /api/favorites     首次
{"id":"msg_01H...","sessionId":"ses_01H...","sessionTitle":"周报整理",
 "role":"assistant","text":"……","model":"gpt-5","at":"2026-12-12T08:00:00.000Z"}
// → 200
{"ok":true,"created":true,"total":3,
 "favorite":{"id":"msg_01H...","sessionId":"ses_01H...","sessionTitle":"周报整理",
             "role":"assistant","text":"……","model":"gpt-5",
             "at":"2026-12-12T08:00:00.000Z","savedAt":"2026-12-12T09:31:02.418Z"}}

// DELETE /api/favorites/msg_01H...（第二次，已被另一端删掉）
// → 200 {"ok":true,"removed":false,"total":2}
```

**幂等（按 `id`）**：

- POST 同一 `id` 第二次：**不覆盖、不改 `saved_at`**，返回第一次存下的行 + `created:false`，
  `total` 不变。也就是"第一次保存的文本和收藏时间胜出"。
- DELETE 幂等：不存在的 id 返回 **200** `{"ok":true,"removed":false,"total":n}`，**不是 404**
  ——另一台设备已经删过时，重试的 DELETE 必须算成功，客户端不弹错。
- 清空一个空列表 = `{"ok":true,"removed":0}`。

**上限 200 与淘汰**：每次**真正新增**（`created:true`）后若 `COUNT(*) > 200`，按
`ORDER BY saved_at ASC, id ASC` 删除最旧的前若干行直到回到 200。同毫秒批量写入时按 `id`
定序，因此每次运行淘汰的是同一批行（确定性）。**刚插入的这一行不参与本次淘汰**——它是
`saved_at` 最大者，本来也轮不到；把它排除是为了让"同一毫秒批量写入"也不会出现"插入即消失"。

### 38.3 事件 `favorites.changed`

每次**真实变更**发一条（走 `/ws` 主通道，§1 信封）：

```jsonc
{"type":"favorites.changed",
 "data":{"action":"added"|"removed"|"cleared","id":"<message id>"|null,"count":5}}
```

| action | `id` | `count` | 何时发 |
|---|---|---|---|
| `added` | 新收藏的 message id | 变更后总数 | POST 第一次写入（`created:true`） |
| `removed` | 被删的 message id | 变更后总数 | DELETE 单条真正删掉了一行 |
| `cleared` | `null` | `0` | `DELETE /api/favorites` 至少删掉一行 |

- **幂等重复的 POST 不产生事件**（`created:false` 没有任何变化，两端不必刷新）。
- 删不存在的 id、清空空列表同样**不发**事件。
- `count` 是事件提交后的当前总数，客户端可据此校准角标而不必再 GET。
- 事件进 §1 的事件日志（参与 `seq` 与 `?since=` 补发），所以重连的客户端会按序收到离线期间的
  变更；**首次连接仍应 `GET /api/favorites` 取一次全量**，补发超过 5000 条时会被
  `resync.required` 截断（§1）。

### 38.4 校验与错误码

| 情况 | 状态 | `code` |
|---|---|---|
| 缺 token / token 错 | 401 | `unauthorized` |
| body 不是 JSON 或缺 `id` / `text` 字段 | 422 | `validation_error` |
| `id` 为空或纯空白 | 422 | `unprocessable` |
| `id` 超过 256 字符 | 422 | `unprocessable` |
| `text` 为空或纯空白 | 422 | `unprocessable` |
| `text` UTF-8 超过 64 KiB | 422 | `favorite_too_large`（`details: {limit, actual}`） |

校验失败**不落库、不发事件**。

### 38.5 能力位

`GET /api/info.capabilities` 含 `"favorites"`（位置挨着 `"workspaces"`）。没有该位的是老
daemon（没有这四个路由），客户端保持自己的本地列表，不要盲发请求（web 旧数据的迁移见 T711）。

### 38.6 已知限制

1. **"跨端"= 跨同一守护进程的客户端，不是跨机器**。收藏住在 `NINI_HOME/favorites.db`，
   两台机器各自 `nini serve` 就有两份互不相关的列表；想让两台机器共享，必须让客户端连
   同一个 daemon（relay 指向同一台机器）。
2. **200 条上限对用户是硬约束**：第 201 条会静默淘汰最旧的一条（不提示）。这是沿用 web
   原有限制；客户端应当在列表满时提示"再收藏会移除最早的一条"，而不是让用户事后发现。
3. **同毫秒批量写入**：`saved_at` 是毫秒精度，同一毫秒内写入的若干条按 `id` 定序淘汰；刚插入
   的那一条被显式排除，不会"插入即消失"。正常人工收藏不可能触发，批量脚本才会遇到。
4. **没有分用户**：一个 daemon 一份列表，与本机的多会话/多 workspace 无关；与 §33 的子代理、
   §37 的项目都不产生关联。

## 39. 读路径截断标记（`truncated`，增量，向后兼容）

`GET /api/sessions/{id}/messages` 与 `GET /api/sessions/{id}/snapshot` 的响应体都带一个
`truncated: boolean`，缺省 `false`。

```jsonc
// GET /api/sessions/{id}/messages?limit=200
{ "items": [...], "has_more": true, "oldest_seq": 8001, "truncated": true }
// GET /api/sessions/{id}/snapshot
{ "session": {...}, "messages": [...], "last_seq": 1234,
  "has_more": true, "oldest_seq": 8001, "truncated": true }
```

### 39.1 语义

- **`truncated: true` 只说明读取被截断**：服务端的读窗口（`SNAPSHOT_LIMIT` 等）或 agent 侧的
  上限结束了这次读取，**更早的历史这次没给到**。它不说明会话被删、损坏或不存在，也不说明
  服务端无法继续服务这个会话。
- **`truncated: false`**：这次回答覆盖了整个会话；此时 `has_more` 只描述分页——用 `before`
  继续往前翻即可。
- 它是**读路径**的事实，与事件流无关：`last_seq`、`?since=` 重连、`session.deleted` 墓碑的
  语义都不受它影响。
- **完整性的证明（T1231）**：只有自带游标的读（`messages.paging` 握手能力位 /
  `history_page` / 声明了 `before` 的 `list_messages`）或本机自持的消息存储，才能让短页
  证明「整个会话就这些」。**不声明 `messages.paging` 的 adapter 短页不算证明**：service
  会改读 `HISTORY_READ_LIMIT`（窗口 + 1 行），仍无法证明完整时回答 `truncated: true`，
  绝不从截断的短页报 `truncated: false`。

### 39.2 缺省与向后兼容

- **缺字段 = 未知/未截断**：老 daemon 不返回该字段，客户端按 `false` 处理，**不得因此报错**，
  也不得把它当成「服务端不支持该接口」。
- 新增字段不改既有形状：`snapshot` 的 `{session, messages, last_seq}` 三键不变（§29.3），
  `/messages` 的 `{items, has_more, oldest_seq}` 不变；旧客户端忽略即可。

### 39.3 `oldest_seq` 是被截断后的真值

- `oldest_seq` 是**这一页第一条消息的真实序号**，不是假设的 `1`。
  - `truncated: false`：一直翻到 `oldest_seq == 1`，拿到的就是会话的全部历史。
  - `truncated: true`：`oldest_seq` 指向**服务端本次能给出的最旧一行**；比它更早的行这次
    取不到。它仍可原样作为 `before` 游标回传，只是再往前翻会得到空页（`has_more: false`），
    不会假装已经翻到 `1`。
  - **无法证明完整（T1231）**：adapter 未声明 `messages.paging` 时本地短读同样报
    `truncated: true`，且序号从 `2` 起（`oldest_seq: 2`），不声称自己拿到了第 1 条；
    与本机窗口截断的序号刻度一致（`base = 1`）。
- `has_more` 与 `truncated` 一起读：
  - `has_more: true` + `truncated: false`：还有更早的，继续用 `before` 翻；
  - `has_more: true` + `truncated: true`：还有更早的，但更早的历史本次取不到；翻到窗口头
    之后再往前会得到空页（`has_more: false`），不会假装翻到了 `1`；
  - 空页的 `oldest_seq` 是 `null`，且 `has_more: false`（空页不产生游标）。

### 39.4 客户端应如何处理

- 可以提示「更早的历史本机/本次取不到」；这与 `local_state: 'replicas'` 的「仅本地副本」
  （ADR `20261212-t694` §8.1）是两句不同的提示，不要合并。
- **不得**据此判定会话已删、清掉本地行、或拒绝为该会话发送 prompt。
- 落库时保留这个事实：被截断的窗口不能当作完整历史对外宣称完整。
- 不需要为截断新增轮询或自动补页；更早的内容按用户实际打开/翻页的读路径去取。

### 39.5 兼容性

- 两个响应都是**新增字段**，不改状态码与既有字段；老客户端行为不变。
- 字段只在上述两个读路径上；`GET /api/sessions` 的列表项不带 `truncated`（列表本身用
  `has_more` / `next_before` 描述分页，§27）。


## 40. 决策卡（`question`，增量，向后兼容）

agent 需要「只有用户知道/能决定」的信息时（选方案、选名字、二选一），通过 `question`
工具向用户提问；用户答完，回合带着答案继续跑。它**不是**权限系统：问用户不是特权操作，
所以 `question` 进 `DEFAULT_AUTO_ALLOW`，不会先弹审批框再弹决策卡。

### 40.1 工具与 schema

```jsonc
// name = "question"（对齐 opencode 的 question 工具语义）
{
  "type": "object",
  "properties": {
    "questions": {
      "type": "array", "minItems": 1, "maxItems": 8,
      "items": {
        "type": "object",
        "properties": {
          "question": {"type": "string", "maxLength": 500},
          "header":   {"type": "string", "maxLength": 30},
          "options":  {"type": "array", "minItems": 1, "maxItems": 20,
            "items": {"type": "object",
              "properties": {"label": {"type": "string", "maxLength": 120},
                             "description": {"type": "string", "maxLength": 300}},
              "required": ["label", "description"]}},
          "multiple": {"type": "boolean"}
        },
        "required": ["question", "header", "options"]
      }
    }
  },
  "required": ["questions"]
}
```

- `header` 是极短标签（≤30 字符）；`label` 1–5 个词，推荐项放第一个并在 label 里带
  `(Recommended)`。
- 客户端自动追加「自己输入」入口；模型**不得**自己加 `Other` / 自定义选项。
- 工具没有 300s 通用上限（`deadline_s = null`）：等人可以合法地久一点，超时由 40.5
  的 1800s 规则统一处理。

### 40.2 数据模型

```jsonc
Request = {
  "id": "qst_<rand>",
  "session": "ses_…",
  "tool_call_id": "call_…" | null,
  "created_at": ISO8601,
  "expires_at": ISO8601 | null,
  "questions": [ {"question": str, "header": str,
                  "options": [{"label": str, "description": str}],
                  "multiple": bool} ]
}
```

`answers` 是逐题数组：`answers[i]` = 第 i 题被选中的 label 列表；空数组 = 这题没答。
用户手打的自由文本由客户端原样 append 到该题数组（可以不含任何 label，只有一段文本）。

**T1361 `Request.author`（可选，仅归因）**：`question.requested` 的 `request` 可带一个
可选的 `author`（与 `Message.author` / `PermissionRequest.author` 同形：
`{"kind": "host"|"guest"|"unknown", "id"?, "label"?}`），由 **adapter** 上报时回显发起
该回合的 `prompt.author`（同一回合来源；`capability: prompt.author`）。它只用于 daemon
判定「谁能答」（§40.4.1），**不上线给客户端**：`GET /api/questions` 返回的卡片会剥掉这个
字段，客户端可见字段与形状不变（仍是上面的 `Request`）。adapter 不知道作者时必须省略
这个键（不得伪造 `{"kind": "unknown"}`）；没有 `author` 的卡按 §40.4.1 host-only /
fail-closed 处理（只有主机能答）。缺省时事件线格式与 pre-T1361 逐字节一致。

**空 `answers` ≠ 未回答的同一个事实**：`[]` 只说明「没有选中任何 label」，它**不能**
区分下面两种完全不同的处境，而它们必须可区分：

1. **用户看过、主动什么都没选** —— 正常的 `resolved`、`reason=null`；
2. **根本没有通道能问到用户**（非 tty / `--yes` / CI）—— 不是答案，是「没人被问过」，
   必须落 `expired` + `reason="no_channel"`（§40.4 的 `reason` 字段）。

客户端不许把第 2 种渲染成第 1 种（那正是「已在其它设备回答」这句假话的来源），
服务端也不许把它记成第 1 种。

### 40.3 事件

```jsonc
// question.requested
{ "request": Request }

// question.resolved
{ "request_id": str, "answers": string[][],
  "by": "cli" | "web" | "mobile" | "system",
  "tool_call_id": str | null,
  "reason": "timeout" | "no_channel" | "aborted" | "restart" | "loop" | null }
```

`question.resolved` 是**恰好一条**（首答者胜）：重复提交、abort 扫尾、超时自动收口
都不会再发第二条。

**T1136 事件投递按作者**：`question.requested` / `question.resolved` 只投递给主机与该卡
`questions.author` 名下的访客集合（多访客 steer 按 `authors` 集合判定）；主机发起或无法归因的
卡**不投递给访客**（避免「能看见但点了才 403」的死人卡）。注意：`GET /api/questions` 的列表
可见性不变（§45.3 共享区），只是事件不推给无权回答的访客。

`reason="no_channel"` 有两条来源，事件形状相同：引擎自己判定无人可答（子代理 / `/loop`，
§40.5），或客户端在提交时声明（§40.4）。后者 `by` 记提交方（`cli|web|mobile`），
`status` 记 `expired` —— 客户端**按 `status`/`reason` 渲染「无人可答」，不要按 `by`
说「别人答了」**。

### 40.4 REST

```jsonc
// GET /api/questions?session=<ses_…>
{ "questions": [Request…] }              // 只返回 pending，按 created_at 升序

// POST /api/questions/{id}
// body = { "answers": string[][], "by": "cli" | "web" | "mobile",
//          "reason"?: "no_channel" }
{ "ok": true, "request_id": str,
  "status": "resolved" | "expired",
  "answers": string[][], "by": str, "tool_call_id": str | null,
  "reason": "no_channel" | null }   // T892: 回显行里实际存下的 reason
```

- **幂等、先到先得**：第二次提交返回已存的那一份（不改写、不 `409`）。
- 未知 id → `404 code=unknown_question`（**刻意**与 §40.5 的 `expire_question` 相反，
  理由见本节末「两种未知 id」）。T901：**404 只表示卡不存在**——路由只捕获
  `QuestionNotFound`，存储层的普通 `KeyError` 等内部错误向上冒泡为 `500`（并记日志），
  不会伪装成 `404 unknown_question`。
- `answers` 形状非法（不是“数组的数组的字符串”）→ `400 code=bad_answers`。
- `by` 只收 `cli|web|mobile`；`system` 不能由客户端声明。
- `reason` **可选**，白名单只有一个值 `no_channel`：
  - 带 `reason="no_channel"` → 行记 `status="expired"`、`reason="no_channel"`，
    `question.resolved` 事件同样带 `reason="no_channel"`。语义是「**没有任何通道
    能问到人**」（非 tty 的 `nini run`、`--yes`、CI、管道输入）：其它客户端因此渲染
    「已过期 · 无人可答」，而不是「已在其它设备回答」。
  - 不带 `reason` → 与本节旧行为**逐字节一致**（`status="resolved"`、
    `reason=null`），老客户端的提交一个字都不用改。
  - 其它值（`timeout` / `aborted` / `restart` / `loop`）→ `400 code=bad_reason`：
    这些描述的是**引擎**做了什么（§40.5），客户端不许冒充。
  - `no_channel` 是完整的一句话：**答案不能搭车**。声明了它就等于说「一题都没问过
    人」，服务端按空答案落库（`answers[i] = []`），提交里夹带的非空答案不被采信。
  - 提交方声明 `no_channel` 时，行与事件里的 `by` 仍是提交方（记下「哪个客户端
    报告的无人可答」）；**渲染依据是 `status="expired"`**，客户端不得只按 `by`
    说「别人答了」。
  - 引擎无法记录原因（例如把卡片交给远端 adapter 的部署）→ `501
    code=reason_unsupported`；客户端应退回不带 `reason` 的提交，不得把 501 当成
    答案已送达。
  - **T892 回读与老 daemon 降级**：响应的 `reason` 字段回显**实际落库**的 reason
    （正常回答 `null`，`no_channel` 提交为 `"no_channel"`），客户端据此确认 `reason`
    是否生效，无需额外 GET。只认旧字段（`{answers, by}`）的老 daemon 会**静默忽略**
    多出的 `reason` 并回 `200`（落 `resolved`、无 `reason` 字段）：**这是可接受的降级**
    ——旧 daemon 没有该能力，客户端不得把「带 `reason` 的请求返回 200」当作 reason 已
    落库；响应缺少 `reason`（或为 `null` 而请求带了 `no_channel`）即说明未记录。
    当前 daemon 对未知 runtime（既不会存 reason、也没有可写收口的 seams）回 `501
    reason_unsupported`，那才是明确的「不支持」，客户端按旧字段重发。
- 幂等与 `reason` 无关：先带的那个提交定案（带不带 `reason` 都一样），后到的
  提交读到它，不会被改写成 `expired` 或反过来。

#### 40.4.1 访客只能回答「问自己的」那张卡（T1124）

一张决策卡问的是**某个人**：「谁能答」=「谁被问」，不是「谁能看见这张卡」。

- 卡记录**发起该回合的人**：`questions.author`，与 `permissions.author`（§21 的
  审批行）**同一个来源**（引擎的 `turn_author`：开回合的那条消息的作者，或接管该
  回合的访客）。这条身份**不上线**——`GET /api/questions` 与 `question.requested`
  仍然只有 §40.1 的字段，客户端不需要、也拿不到别人的配对 id。
  *T1361 adapter 拓扑*：远端 adapter 上报 `question.requested` 时，在
  `QuestionRequest.author` 上回显它从 `prompt.author` 拿到的身份（可选字段，同形，
  §40.2）；service 在 `GET /api/questions` 与 `question.requested` 事件广播边界都会
  剥掉 `author`（总线里的副本保留给归因判定），所以客户端可见形状不变。
  adapter 不知道作者时省略该键；没有 `author` 的卡在 daemon 侧按 host-only /
  fail-closed 处理（只有主机能答，访客答不了）。
- 访客回答归属判定：是他自己那次回合问的 → 允许；**机器主人可以回答任何一张**；
  其余（主人问的、别的访客问的、发起者不详的旧行或没有台账的 adapter）→
  `403 {"code": "question_not_yours", "request_id": "<qst_…>"}`，且**卡片保持
  pending**（拒绝不落答案）。
- 可见性判定**不变**（§45.3 的共享访客区）：同一张卡对所有访客可见，能看见 ≠ 能回答。
  不可见 / 未知 id 仍然是 `404 code=unknown_question`（不确认 id 是否存在）。
- 这是授权口径，不是角色名：换成任何新的「问人」能力都按同一句话判。

#### 两种未知 id：回答是「点名」，收口是「扫尾」

**唯一权威（T902）**：本小节是「未知 id 语义」的单一真源。§40.5、
`runtime.py` 的 `resolve_question` docstring 与 `test_question_per_card.py`
的对应测试 docstring 只保留指针 + 一句话结论；改动本小节必须同步检查这些引用
（防漂移测试：`packages/nini-core/tests/test_question_contract_refs.py`）。

`resolve`（本节 `POST /api/questions/{id}`）与 `expire`（§40.5
`expire_question(request_id, reason=…)`）对未知 id 的语义**故意不同**，不是历史遗留：

| | 回答（`resolve`） | 收口（`expire`） |
| --- | --- | --- |
| 谁触发 | 人/客户端，明确点名一张卡 | 引擎扫尾：超时计时器、abort、重启清扫 |
| 未知 id → | `404 code=unknown_question`（抛异常） | `applied=false`、`known=false`、`status=null`（绝不抛） |
| 为什么 | id 是调用方自己拼/复制的，拼错必须**立刻**暴露 | 走到这里时卡**可能已被别的路径关掉**，那不是错误 |

- **回答是点名的动作**：`{id}` 由调用方从列表里取、或自己拼出来再 POST。拼错时唯一
  无害的反馈就是「没有这张卡」。若静默回 `200{"status":"resolved"}`，调用方会以为答案
  已经送达、继续等一个**永远不会被唤醒**的回合——真正的错因（id 拼错）被推迟到 1800s
  超时之后，且已经查不出来。所以这里让失败**立刻**发生，且 `code` 精确到
  `unknown_question`（不是笼统的 `not_found`）：客户端据此清掉本地这张卡或重新
  `GET /api/questions` 取列表，**不要重试**这个 id（重试一个拼错的 id 永远等不到 200）。
- **收口是扫尾的动作**：超时、abort、daemon 重启清扫都在「卡可能已经被别的路径答掉 /
  关掉」的时刻按 id 收口（首写者胜，§40.3 只有一条 `question.resolved`）。扫尾期间抛
  异常等于让清理本身失败：一张早已关掉的卡会让整个会话的 teardown 半途而废，还没关的
  卡反而留在 pending。所以它是结果型的——未知 id 回 `applied=false` / `known=false`，
  由调用方按 `status` 区分「已答」「已过期」「不存在」。
- **因此不要把两者「统一」**：把这里的 404 改成 200，等于把「拼错 id」变成一次看起来
  成功的提交（错误静默）；反过来让 `expire` 对未知 id 抛异常，等于让扫尾因为一张不
  存在的卡而失败（清理不幂等）。一句话：**点名回答要能被 id 纠正，扫尾关闭不能因 id
  而失败**——这两种动作对「id 不存在」的正确反应本来就是相反的。

### 40.5 超时 / 无人值守 / 中断（口径统一）

- **默认 1800s（30 分钟）**：到期 auto-resolve，answers 全空，`reason="timeout"`，
  回合**继续**（工具返回 `Unanswered`），绝不让 turn 挂死。
- **子代理（unattended）或 `/loop` bypass**：**立即**返回，`reason="no_channel"` /
  `"loop"`，不阻塞、不落 pending 行。
- **abort**：该会话所有 pending 立刻 resolve，`reason="aborted"`。
- **abort 对账覆盖 tool part**（T1293）：被取消的工具协程不会再走到正常收尾，abort 完成时把该 assistant 消息里仍 `status:"pending"` 的 tool part 收口为 `status:"error"` + `error:"interrupted"` + `reason:"aborted"`，并补发 `tool.result`（`status:"error"`, `error:"interrupted"`）与 `part.updated`，客户端不得把已中止的工具行继续渲染成运行中（EVAL-20261215-033）。
- **daemon 重启**：pending 标 `expired`，`reason="restart"`，并补发 `question.resolved`，
  让重连的客户端清掉已经无法回答的卡。**重启对账覆盖 tool part**（T951）：同一启动对账把
  遗留 `status:"pending"` 的 tool part 收口为 `status:"error"` + `error:"interrupted"` +
  `reason:"restart"`（与 §21 审批 sweep 同一 reason），历史消息里不再渲染永远等待的块。
- **客户端自己就没有通道**（非 tty 的 `nini run`、`--yes`、CI、管道输入）：这种会话
  有客户端、**照常落 pending 行**（不属于上面两种「引擎判定无人可答」），由提交方在
  `POST /api/questions/{id}` 时声明 `reason="no_channel"`（§40.4）。服务端据此记
  `expired` + `reason="no_channel"`，事件同口径。**T888**：客户端声明的 `no_channel`
  是**环境事实**（没人可问，不是谁选了啥），所以它是唯一白名单进工具返回的 reason：
  `meta.reason="no_channel"`，未答题渲染为 `Unanswered (no channel)`（§40.6）；
  其它客户端声明值在 §40.4 就 400 `bad_reason`，`declined`（正常 resolved 空答案）/
  `timeout` 等不因这条路径进入文本白名单。
- **收口粒度是「一张卡」，不是「一个会话」**（T814）：一张卡超时或被关掉，**只关它
  自己**。引擎的 `expire_question(request_id, reason=…)` 只把这一行写成 `expired`、
  只发一条带该 `reason` 的 `question.resolved`、只唤醒这一个等待中的工具调用；同一会话
  里其它 pending 卡的行、事件与 waiter 都不受影响。它是幂等的「结果型」API：卡片已答、
  已过期、乃至 id 不存在都不抛异常，而是回 `applied=false` + 当前 `status`/`reason`
  （不存在时 `status=null`），调用方据此区分「已答」与「已过期」。`POST
  /api/questions/{id}` 的未知 id 仍按 §40.4 回 `404 code=unknown_question`：那是回答
  一张不存在的卡，与「已经关掉的卡再关一次」不是一回事（机制理由见 §40.4「两种未知
  id：回答是「点名」，收口是「扫尾」」）。
  `reason` 只落在行与事件里，**只在 T888 白名单下进模型上下文**：唯一例外是
  `no_channel`（§40.6，环境事实不是决策内容，客户端声明的也按上一条给模型
  `meta.reason="no_channel"` + `Unanswered (no channel)`）；其它 reason 仍不进。

### 40.6 工具返回（给模型看）

`ok = true` —— 用户没答**不是**工具错误，不许把 turn 弄红：

```text
output = User has answered your questions: "<q1>"="<a1, a2>", "<q2>"="Unanswered". You can now continue with the user's answers in mind.
meta   = { "answers": string[][], "reason": null | "timeout" | "no_channel" | "loop" | "aborted" }
```

未回答的那题写 `"Unanswered"`；当 `meta.reason="no_channel"` 时改写为
`"Unanswered (no channel)"`（T888 的唯一白名单：环境事实，不是决策内容；引擎自己
判定无人可答与客户端声明 `no_channel` 走同一形状）。其它 reason（`timeout` / `loop` /
`aborted` / `null`）仍只写 `"Unanswered"`，`declined` 也不出现。`meta.reason` 写明
原因（`restart` 只出现在事件里，不会出现在工具返回，因为重启后没有在等的工具调用）。

### 40.7 能力位

`"questions"` 进 `GET /api/info.capabilities`（runtime 真的能服务时才声明）。

### 40.8 交互口径（三端一致）

- 单题单选用**点击即提交**（选中即答案）；多选要「确认」按钮；都提供「自己输入」。
- 多个待答按到达顺序排队，先展示最早的一条，显示 `1/2` 之类计数。
- 卡片位置 = 对话流里该 tool 调用所在处（内联），并提供一个「N 个问题待回答」的重开
  入口，防止用户滚走后再也找不到。
- Esc / 关闭 = 只是收起，**不提交任何答案**（pending 保持）。

### 40.9 兼容矩阵

| 组合 | 行为 |
| --- | --- |
| 新客户端 + 新 daemon | 完整决策卡：内联卡片、`question.requested/resolved`、REST 兜底 |
| 老客户端 + 新 daemon | 不认 `questions` 能力位 → 不渲染卡片 UI；`question` 的 tool part 按普通 tool 处理，**不得显示为错误**；用户仍可通过 REST 回答 |
| 新客户端 + 老 daemon | `/api/info` 没有 `questions` → 不渲染卡片相关 UI，不把 tool part 当错误；不调用 `GET/POST /api/questions`。若仍要走 REST 兜底提交，`reason` 会被老 daemon 当未知字段忽略（照旧记 `resolved`/`reason=null`），客户端必须自己把「我本来无人可答」渲染出来，不许照抄服务端的「已答」 |
| 单 agent / adapter / router | 能力位只有在该 runtime 真能服务时才出现；不出现即按老 daemon 处理 |

未知事件类型仍按 §7 容忍（`Event.known == false`），新增事件不改既有事件形状。

### 40.10 工具 part 与决策卡的 id 关联（T1293，增量，向后兼容）

- **两个 id 命名空间**：tool part 的 `id` 是服务端 `part_…`；模型调用 id 是 `call_…`，
  存在 tool part 的 `tool.call_id`（快照 / `part.updated`）以及 T1293 起
  `tool.call` 事件的可选 `call_id` 字段上。`question.requested.request.tool_call_id`
  指向的是模型调用 id，**不是** part id。
- **关联规则**（三端一致）：客户端渲染 tool part 时，按请求的 `tool_call_id` 匹配
  part 的 `call_id`（事件 `call_id` 或快照 `tool.call_id`）；`tool_call_id === part.id`
  仅作为旧 mock / 旧生产者的兼容路径；请求 `tool_call_id: null` 时才允许同会话兜底。
  折叠的 tool run 展开判据、吸底条滚动定位使用同一映射。
- **事件字段兼容**：`tool.call.call_id` 可选且缺省时不出现在 wire 上；客户端必须保留
  已有/快照带来的 `call_id`（`tool.result` 不得把它抹掉），没有该字段时回退旧路径。
- **CLI TUI 跨设备回答**：收到带真实 label 的 `question.resolved` 且 `by` 是其它客户端时，
  渲染「已在其它设备回答（{by}）」，不再误报「本题未回答」。系统行角色标签只出现一次
  （`· system`）。


## 41. 二进制只读通道（`files.raw`，增量，向后兼容）

图片 / 音频 / 视频的预览**只有这一个通道**：`GET /api/files/raw` 直接返回文件字节。
`GET /api/files/content` 是 UTF-8 文本接口（JSON 包裹、4 MiB、非文本 422），不能用来预览
媒体；客户端也不应绕过 daemon 去读本地路径（远程/配对场景根本没有本地路径）。

```
GET /api/files/raw?path=<相对路径>&root=<绝对根>&session=<会话 id>
Authorization: Bearer <token>
# 或（媒体元素带不了头）：&mt=<媒体令牌>，见 §41.8
Range: bytes=0-1023            # 可选
If-None-Match: "<etag>"        # 可选
```

- `path` 必填，相对路径按 `root`（缺省 = daemon workspace）解析；绝对路径必须落在同一个
  根里。只读：**只有 `GET` 与 `HEAD`**，没有写方法，也不列目录。
- 根校验与 `/files/tree|content|search` **完全同一套**（§R2.1）：`workspace ∪ projects.path`，
  外加 `session=<id>` 时该会话的 `cwd`。不新增第二套允许列表。

### 41.1 成功响应

| 头 | 值 |
| --- | --- |
| `Content-Type` | 按扩展名映射，见下；未知扩展名 `application/octet-stream` |
| `Content-Length` | 本次返回的字节数（206 时是区间长度，不是文件大小） |
| `ETag` | `"<16 位 hex>"`，`sha256("<mtime_ns>:<size>")` 的前 16 位，强校验（带引号） |
| `Cache-Control` | `private, max-age=0, must-revalidate` |
| `Accept-Ranges` | `bytes` |

扩展名映射（小写，取最后一个 `.` 之后）：`png→image/png`、`jpg/jpeg→image/jpeg`、
`webp→image/webp`、`gif→image/gif`、`pdf→application/pdf`、`mp3→audio/mpeg`、
`m4a→audio/mp4`、`wav→audio/wav`、`mp4→video/mp4`、`srt→application/x-subrip`。

`HEAD` 与 `GET` **返回完全相同的头**（含 `Content-Type` / `Content-Length` /
`ETag` / `Cache-Control` / `Accept-Ranges`），**body 为空**，状态 `200`；`If-None-Match`
命中时同样 `304` + 无 body。RFC 9110 §9.3.2 要求通用服务器对任何 GET 资源支持 HEAD，
客户端也**可以（并且应该）用 `HEAD` 探测 `Accept-Ranges`** 来决定进度条能否拖动——
这是移动端与 Web 端媒体播放器的标准做法，见 §41.2。

### 41.2 Range（音频/视频拖动的前提）

- 支持单个区间：`bytes=a-b`、`bytes=a-`（到文件尾）、`bytes=-n`（最后 n 字节）。
  `b` 超出文件尾按 RFC 9110 §14.1.2 **截断到 `size-1`**。
- 命中 → `206 Partial Content`，带 `Content-Range: bytes a-b/<size>` 与区间长度的
  `Content-Length`。
- 不可满足 → `416`，带 `Content-Range: bytes */<size>`，body 是标准错误体
  （`code: "range_not_satisfiable"`）。不可满足包括：起点 ≥ 文件大小、`a > b`、非数字、
  `bytes=-0`、空区间、**多区间（`,`）**——daemon 不合并多区间，客户端应自己拆成单区间重试。
- 请求头缺失或为空 → `200` 整文件。`If-Range` 不实现：带 `Range` 一律按区间处理。
- **`HEAD` 上的 `Range` 被忽略**（RFC 9110 §14.2 允许）：`HEAD` 永远 `200` + 全量
  `Content-Length`，**不会** `206`，也**不会** `416`。这样「先 HEAD 探能力、再带 Range 取
  数据」的两步客户端不会因为探针的参数被判成不支持拖动。

### 41.3 重校验（304）

- `If-None-Match` 与当前 `ETag` 命中（弱比较，逗号分隔多值、`W/` 前缀、`*` 都支持）→
  `304 Not Modified`，**无 body**，仍带 `ETag` / `Cache-Control` / `Accept-Ranges`。
- 比较发生在 `Range` 之前：条件请求永远先得到 304。
- 文件内容变化会改 `mtime_ns` 或 `size`，因此会换 `ETag`；客户端重新拉取即可。

### 41.4 错误码

| 状态 | `code` | 场景 |
| --- | --- | --- |
| 400 | `bad_path` | `path` 含 NUL 字节（纯防御：这种路径在 POSIX 上无法表示，不能让它变成 500） |
| 400 | `not_a_file` | `path` 指向目录（或 fifo/socket 等没有字节的东西） |
| 403 | `path_escape` | `../` / 绝对路径越出根；符号链接指向根外；**daemon 私有目录**（`$NINI_HOME` 与默认 `~/.nini`，即使被注册成 project 也不给） |
| 403 | `root_not_allowed` | `root=` 不在 `workspace ∪ projects.path ∪ 会话 cwd` 里（与其它文件接口一致） |
| 404 | `not_found` | 文件不存在（私有目录里的路径也先被 403 拦下，不泄露存在性） |
| 405 | — | `GET`/`HEAD` 以外的方法（`POST`/`PUT`/`DELETE`/`PATCH`/…）；响应带 `Allow: GET, HEAD` |
| 403 | `forbidden_path` | 文件存在但当前进程无权读取（如 `chmod 000`）——**发响应头之前**判定（T827） |
| 500 | `file_unreadable` | 其它读取失败（I/O 错误，或 `st_size > 0` 但首块读出 0 字节）（T827） |
| 413 | `file_too_large` | 文件 > 10 MiB（`details: {size, limit}`）；刚好 10 MiB 允许 |
| 416 | `range_not_satisfiable` | 见 §41.2 |

- **绝不返回 `200` + 空 body**（T827）：`FileService.raw()` 在发响应头之前 `open()` 并读
  首块；权限失败 `403 forbidden_path`、其它读失败 `500 file_unreadable`。真正 0 字节的
  可读文件仍是 `200` + `content-length: 0`（不许误拦）。`HEAD` 与 `GET` 状态码一致。
- 若响应**已经开始**（流式过程中文件被截断/读失败），服务端只能断开连接；客户端以
  `content-length` 校验完整性，**截断 = 失败**，不得当成成功渲染。

### 41.5 能力位

`files.raw` 进 `GET /api/info.capabilities`。**老 daemon 没有这一位**：客户端此时不得把
媒体渲染成 `<img src>`/`<audio>`/`<video>`，降级为「文件名 + 大小 + 下载/打开」的空态，
且不得因此报错或反复重试。

### 41.6 安全边界（逐条）

- **只读**：只有 `GET`/`HEAD`；`POST`/`PUT`/`DELETE`/`PATCH` 一律 405，不创建、不修改、
  不列目录。`HEAD` 是只读探针，语义等同 GET 的头部（§41.1）。
- **私有目录**：daemon 自己的状态目录（`token`、`nini.db`、`uploads/`）**一律拒绝**，这是
  硬边界，注册成 project 也不解除。唯一例外是 T836 的访客 echo 桶：`$NINI_HOME/echo`
  子树只对「作用域里有可见 echo 会话」的访客开放（§45.4），`$NINI_HOME` 自身与其余
  子目录仍拒绝，主机也仍全部拒绝。
- **符号链接**：先 `realpath` 再判包含，指向根外的链接与 `../` 同为 `403 path_escape`。
- **上限**：10 MiB，防止把 daemon 的磁盘带宽变成任意下载通道；更大的媒体由客户端走
  「打开」入口，而不是内联预览。
- 响应按块（64 KiB）从磁盘流式读取，不把整个文件读进内存，也不阻塞事件循环。

### 41.7 兼容矩阵

| 组合 | 行为 |
| --- | --- |
| 新客户端 + 新 daemon | 内联预览，Range 拖动、ETag 复用 |
| 老客户端 + 新 daemon | 不认 `files.raw` → 继续只显示文件名/大小；接口不回退、不报错 |
| 新客户端 + 老 daemon | `/api/info` 没有 `files.raw` → 同「老客户端」降级，不发请求 |

### 41.8 媒体令牌（`mt=`，增量，向后兼容）

`<img>` / `<audio>` / `<video>` 带不了 `Authorization`，所以「把它指向 `files.raw`」的
唯一办法曾经是 `?token=<daemon bearer>`。那等于把**整台 daemon 的长期凭证**写进 DOM 属性、
浏览器缓存键、新标签页地址栏和服务端访问日志：一次泄漏 = 整机权限。§41.8 用一个
**短命、限定路径、单一用途**的媒体令牌替换它。

#### 签发

```
POST /api/files/raw/token
Authorization: Bearer <token>            # 现有会话鉴权；媒体令牌本身不能再签一个
{"path": "assets/cover.png",             # 作用域：一个文件，或一个目录子树
 "root": "/abs/project",                 # 可选：与 `files.raw` 的 `?root=` 同一套解析
 "session": "<id>",                      # 可选：与会话 cwd 同一套解析
 "ttl": 300}                             # 可选：默认 300 s
→ 200 {"token": "<43 字符 urlsafe>",
       "expires_at": "2026-12-13T08:00:00.000Z",
       "scope": {"prefix": "assets/cover.png", "root": "/abs/workspace"}}
```

- **作用域就是请求的路径**：`prefix` 是**解析后**的根相对路径（符号链接换成目标、
  `.` 段折叠），授权规则是「目标 == prefix 或目标在 prefix/ 之下」。签 `bucket/` 的令牌
  读不到 `other/x.txt`，也读不到 `bucket/../other/x.txt`（见下）。
- **根绑定**：`scope.root` 是签发时的 `realpath`。同一个相对前缀换一个 `?root=` 不成立
  （`401 reason="root"`）。作用域经**与 `files.raw` 相同的** `_files_of()` 解析
  （`workspace ∪ projects.path ∪ 会话 cwd`，访客是 echo 桶 ∪ 自己的会话 cwd），所以
  「这个令牌能读什么」不会比「这个调用方能读什么」更宽。
- **默认 TTL 300 s**，`ttl` 被夹到 `[30, 900]`。令牌只存在内存里：daemon 重启后
  所有旧 URL 立即失效（客户端重签即可，播放位置不变）。
- `path` 为空 / `"."` / 绝对路径 / 含 `..` / 含控制字符 → `400 invalid_scope`。
  `path` 指向 daemon 私有目录 → `403 path_escape`（与 §41.6 同一条判定）。

#### 使用

```
GET /api/files/raw?path=assets/cover.png&mt=<media token>
```

- `mt` 与 `Authorization` 二选一；**带了 `mt` 就以 `mt` 为准**（即使同时带了 bearer），
  这样一次 stale URL 的失败不会因为旁边恰好有个正确 bearer 而变得原因不明。
- 不带 `mt` 的请求与 T811 之前**逐字节相同**：`Authorization` / `?token=` 仍照旧。
- Range / 304 / HEAD 语义与 §41.1–§41.3 **完全相同**，媒体令牌只改变「谁证明身份」。

#### 拒绝（逐条）

| 状态 | `code` | `details.reason` | 场景 |
| --- | --- | --- | --- |
| 401 | `media_token_invalid` | `unknown` | 令牌不存在（伪造 / 上一个 daemon 进程签的） |
| 401 | `media_token_invalid` | `expired` | 过期；服务端同时丢弃该 grant |
| 401 | `media_token_invalid` | `root` | 令牌为另一个 `root` 签发 |
| 401 | `media_token_invalid` | `scope` | 目标不在 `prefix` 之下（含 `a/b/../c` 与指向 prefix 外的符号链接） |
| 401 | `media_token_invalid` | `wrong_route` | 在**任何其它路由**上出现 `mt`（中间件拒绝，路由代码不执行） |

- **一律 401，不是 403**：客户端的正确反应是「重新签一个」，403 会被读成「永远不许」。
  唯一的 403 是路径本身越出根（`path_escape`，§41.4）——那时重签也没有意义。
- **不能当 bearer 用**：`Authorization: Bearer <media token>` → `401 unauthorized`；
  用 `mt` 调 `/api/sessions`、`/api/files/content`、`POST /api/files/raw/token`
  （再签一次）或 `/ws` 全部被拒。
- 越界检查发生在**解析之后**：先 `resolve()` 得到规范路径再比对 prefix，所以
  `bucket/../other/x` 与指向子树外的符号链接不会被字符串前缀骗过。

#### 续期（客户端义务）

- 播放器打开前先签一个；在 `expires_at - 60 s`（或 token 寿命的 1/5，取较大者，最少 15 s）
  定时续签，**旧令牌在真正过期前一直可用**：续签只是拿到一个新 URL，不会让正在播放的元素
  因为旧 URL 被撤而失败。
- 整个文件已在缓冲区（上限 10 MiB，见 §41.6）时，续签不改变 `src`；需要新字节时才切换到
  新 URL，并把当前 `currentTime` 带过去，播放不从头开始。
- 续签失败 / 401 的降级文案是「此文件需要重新授权」，**不是白屏、不是坏图**；`401
  media_token_invalid` 是唯一会触发重签的状态码（`404`/`413`/`416` 照旧各自归类）。

#### 审计

- 每次签发记 `media.token.issued`，每次拒绝记 `media.token.rejected`；两者都只带
  `prefix` / `root` / `expires_at` / `subject` / `reason` / `method` / `route`，
  **永远不含令牌本身**（字段是白名单，调用方想塞也塞不进去）。
- 拒绝事件覆盖四类：`unknown` / `expired` / `root` / `scope`，以及中间件产生的
  `wrong_route` —— 「有人拿媒体令牌敲别的路由」正是最该被看见的那一条。


## 42. 自动压缩（`context.autocompact`，请求前同步，向后兼容）

`/compact` 只是人工的一次性全局操作。撞上字符预算时，`assemble_context` 会静默丢掉最老的
请求 unit（`TRIM_TARGET_RATIO=0.7`），模型随后会重读文件、重跑命令。§42 在**每次发起
provider 请求之前**用水位线检查下一请求的估算大小，超过阈值时**同步**压缩到阈值以下并
留出本回合增长的 headroom；低于阈值时不做任何事，摘要、floor 与请求前缀逐字节不变。
这样前缀只在真正的压缩边界改变一次，而不是每个回合甚至每一步都失效。

### 42.1 触发（请求前水位线）

- 每个 turn 的每一步在构造请求之前（`Agent._compact_before_request`，位于 `_run`
  循环顶部、`_transcript` 之前）估算「下一请求 wire chars」：有效 system prompt 长度 +
  **已提交 compaction floor 之后所有请求 unit 的 wire 字符数**（`request_estimate_chars`
  / `wire_unit_chars`：先按 `tool_output_chars` / `tool_arguments_chars` 截断，再计字符，
  不是原始入库载荷）。**不**复用已经修剪过的 `assemble_context.stats.chars`（那个数已经
  回到预算以内，掩盖了真实需求）。
- 估算先走廉价增量路径：复用上一请求留下的 `(last_id, history_chars, units)` 估算，只读
  一页 `list_messages` 补齐新增行；锚点不在尾页时回退一次全量估算。真正超过阈值前会用
  新鲜的全量估算复核一次，避免锚点陈旧导致白花一次摘要调用。
- 估算值 `>` `budget.chars * NINI_COMPACT_TRIGGER_RATIO`（默认 `0.5`）时在请求前同步
  压缩；否则什么也不做（水位线以下不是失败，不发事件、不调用摘要、不改写 summary/floor）。
- 压缩目标 `compact_target_chars = threshold - 0.20 * budget.chars`（阈值 100k / 预算
  200k 时目标 60k），给本回合后续增长留 headroom；触发比例很低时回退为阈值的 80%，
  目标最小为 1。
- `NINI_COMPACT_TRIGGER_RATIO` 必须是 `(0, 1]` 的浮点；非法值回退 `0.5` 并打 warning。
- 少于 `keep + COMPACT_MIN_DROPPED`（6 + 2）个 unit 时没有可压缩段，每个 turn 最多发布
  一次 `context.compact_skipped(reason=too_small)`，不调用摘要。
- 旧的 `auto_compact_once` / `auto_compact_due` / `AUTO_COMPACT_DEBOUNCE_SECONDS` 入口与
  `COMPACT_MAX_DROPPED_CHARS=24000` 的增量步长保留给手动/测试/兼容调用；**回合生命周期
  不再在回合结束时自动调度后台压缩**，也没有 0.25s 合并窗口等待。

### 42.2 同步压缩与回合快照

- 同步压缩在请求发出的同一任务里进行，受 session 压缩锁保护；若同一 session 已有压缩
  持锁（手动 `/compact` 或在途调用），请求前检查**不等待**：发布一次
  `context.compact_skipped(reason=already_running)`，本回合按当前快照继续。
- 同步压缩成功提交时，立即更新当前 turn 的快照（`_turn_compaction`）与
  `turn.history_floor` 到新的 summary/floor，下一步请求即使用新摘要与新 floor。这是
  **规划内的一次压缩边界**：前缀在该步改变一次，之后保持逐字节稳定，直到下一次触发。
- 后台/手动压缩（非同步路径）提交时仍只更新数据库与缓存，**不**改写正在运行 turn 的
  快照；下一个 turn 启动时才加载新状态。
- 低于阈值时回合不获取压缩锁、不调用摘要模型，也不改变任何前缀字节。

### 42.3 一次性压到目标（有界折叠）

- 同步路径第一次折叠只在新 floor 之后保留最新 `COMPACT_KEEP_DEFAULT=6` 个 unit，把
  其余部分一次压成摘要；摘要输入仍受 `COMPACT_MAX_INPUT_CHARS=60000` 渲染字符上限约束
  （丢弃顺序见 §42.4）。
- 若第一次折叠后的估算目标仍未达成（例如 system prompt / 保留尾部本身很大），允许再做
  一次更窄的折叠，保留 `COMPACT_KEEP_MIN=2` 个 unit；单次请求前同步压缩最多
  `COMPACT_MAX_SYNC_FOLDS=2` 折。仍超过阈值时停止重试（本回合标记
  `pre_compact_exhausted`），由 §42.4 的 char-trim 安全阀兜底。
- 每一折都是 all-or-nothing：只有非空摘要 + 成功合并后才推进 `floor`、写
  `sessions.metadata.compaction` 与 `sessions.metadata.context.floor`；失败时两者逐字节
  不变。`floor` = 本次没有折叠的第一个 unit，下一次压缩从这里继续。
- 旧的 `auto_compact_once` 增量路径仍按 `COMPACT_MAX_DROPPED_CHARS = 24000` 字符
  （另有 `COMPACT_MAX_UNITS_PER_CALL = 200` unit）分步折叠，但这不是回合生命周期路径。
- 压缩用的模型调用 usage 单独记录在结果/事件里，**不计入回合 token 预算**（与手动
  `/compact` 同一口径）。

### 42.4 丢弃优先级（与账本共享）

`_render_units_text` 触到 `COMPACT_MAX_INPUT_CHARS=60000` 时按固定顺序丢：

1. tool 原始输出 / 长结果行（`tool_result`，最老先丢）；
2. assistant 长文本（`assistant_text`）；
3. tool 调用行（`tool_call`）；
4. 用户自己的话（`user_text`，最后才丢）。

该顺序由 `nini_core/workstate.py` 的 `EVICTION_RANKS` + `drop_to_limit` 唯一定义，
`nini_core/agent.py` 直接复用，不另写一套优先级。`facts` 与 `dead_ends` 不属于被裁的行：
它们由 `render_protected_sections` 追加在 60k 预算之外，**永不因上限丢弃**。

### 42.5 结构化摘要模板

模型固定输出九个二级标题（顺序固定）：

```
## 目标
## 需求
## 已完成
## 关键事实
## 决策
## 死路
## 相关文件
## 未决
## 下一步
```

- `关键事实` 逐字取自 `session_workstate.facts`，模型不得改写路径/数值/命令；
- `死路` 逐字保留账本 `dead_ends`（`what` + `why`），模型只能追加；
- `已完成` 每条要带证据（文件:行、命令、数值）。

第二段压缩按小节合并旧摘要：`关键事实` 与 `死路` 取并集去重（facts 以账本为准，
模型新写的、账本里没有的 fact 行被丢弃）；`已完成` 只保留最近 20 条；`相关文件` 取
并集去重；`目标` / `需求` / `决策` / `未决` / `下一步` 取新摘要、空则回退旧摘要。
**不许整篇重写**。模型若返回没有固定标题的自由文本（老模型/旧摘要），按 T808 之前的
行为整篇替换。

合并后的摘要再经 `fit_summary` 裁到 `COMPACT_SUMMARY_MAX_CHARS = 8000` 字符（2026-12-23）：
超限时按「`已完成` → `相关文件` → `关键事实` → `死路`」逐条丢**最旧**条目，四张列表都空了
才轮到 `目标` / `需求` / `决策` / `未决` / `下一步`（对半缩短）。在此之前并集没有上限：
138 次真实自动压缩里 125 次 `after_chars > before_chars`，最大摘要 87,075 字符，且它每轮
都躺在 system prompt 里。

### 42.6 事件、floor 与失败退化

压缩完成：

```json
{"type":"context.compacted","session":"ses_…","data":{
  "floor":"msg_…","count":1,"summary_chars":123,
  "before_chars":9000,"after_chars":2000,
  "kept_units":6,"dropped_units":12,
  "kept_messages":6,"dropped_messages":12,
  "mode":"auto","usage":{"input":0,"output":0,"cached":0,"reasoning":0}}}
```

`kept_units` / `dropped_units` 是请求 unit；`kept_messages` / `dropped_messages` 是同一个数的
旧字段（向后兼容）。`mode` 为 `auto` 或 `manual`。

- 压缩提交时推进 `sessions.metadata.context.floor` 到新的 compaction floor，**不再清空**
  它；`Agent._pin_history_floor` 在存在 compaction floor 时与之对齐，因此连续回合的
  system prompt 摘要与首条 kept unit 保持稳定，直到下一次真正触发压缩。
- `context.py` 的 char-trim 安全阀（v1.3 steer 路径与 legacy 路径一致）只在请求真正超过
  硬 `budget.chars` 时触发，并一次降到 `TRIM_TARGET_RATIO=0.7`（留 30% headroom），不再
  在 70%–100% 区间每步丢 1–5 个 unit 滑动前缀；单个超大工具输出仍按常规截断规则处理。

跳过 / 失败**从不静默**，发布：

```json
{"type":"context.compact_skipped","session":"ses_…","data":{
  "reason":"too_small|disabled|already_running|failed",
  "detail":"one line, optional","mode":"auto"}}
```

- `too_small`：请求前同步触发时可用 unit 少于 `COMPACT_KEEP_DEFAULT + COMPACT_MIN_DROPPED`
  （6 + 2，同一回合最多发布一次），或实际可折叠窗口不足 2 个 unit；
- `disabled`：`NINI_AUTOCOMPACT=0`（或旧别名 `NINI_AUTOCONTEXT=0` 且未设 `NINI_AUTOCOMPACT`）；
- `already_running`：同 session 已有压缩（请求前同步/后台任务或手动 `/compact`）持锁；
  请求前同步路径不等待，发布一次后按当前快照继续；
- `failed`：模型调用失败 / 超时 / 空摘要 / 合并失败 / session 正在删除。请求前同步路径
  保留原 summary/floor 与全部库内消息，在本回合标记 `pre_compact_blocked`，后续步骤不再
  反复重试，由 char-trim 安全阀兜底。

压缩是 all-or-nothing（每一折）：只有非空摘要 + 成功合并后才写 floor/summary，失败时
`sessions.metadata.compaction`、`sessions.metadata.context.floor` 与缓存逐字节不变，
不写半截 floor。

### 42.7 开关与能力位

- `NINI_AUTOCOMPACT=0/1`（默认 **1**，T879）。关闭 → 回到旧行为：只有手动 `/compact`，
  撞线时仍丢最老 unit；**账本注入（`## 工作台状态`，T807）与项目归档继承（见
  `docs/WORKSTATE.md §2.6`）不受该开关影响**。旧变量 `NINI_AUTOCONTEXT` 单独设置时
  仍是「压缩 + 继承两个都关」的兼容别名（默认都是开）；两个开关拆开后的语义见
  `docs/WORKSTATE.md §2.6`。
- `GET /api/info.capabilities` 增加 `"context.autocompact"`。老 daemon 没有该位；
  客户端不据此改变请求行为，只用于展示/诊断。未知事件类型仍按 §7 容忍
  （`Event.known == false`），新增事件不改既有事件形状。

### 42.8 兼容矩阵

| 组合 | 行为 |
| --- | --- |
| 新客户端 + 新 daemon | 收到 `context.compacted` 可画分隔线；忽略 `context.compact_skipped` 也不影响会话 |
| 老客户端 + 新 daemon | 不认识两个事件 → 按 §7 忽略；手动 `/compact`、摘要注入照旧 |
| 新客户端 + 老 daemon | `/api/info` 没有 `context.autocompact` → 不展示自动压缩状态；不调用任何新接口 |
| `NINI_AUTOCOMPACT=0`（或单独设 `NINI_AUTOCONTEXT=0` 的旧别名） | 请求前同步自动压缩关闭；手动 `/compact`、摘要注入、账本注入全部照旧 |

## 43. 访客身份与能力位策略（`guest-policy`，增量，向后兼容）

中继通道（`relay.RelayClient` 建立的 §17 加密会话）承载的是**访客（guest）**，不是机器
主人。历史实现把 `ws.serve_stream` 同时用于本机 `/ws` 与中继通道，`pty.*` 控制帧对任何
socket 无条件处理 ⇒ 一个配对进来的访客可在主机上开交互式 shell。本节定义访客身份的
来源、能力位矩阵与三处判定闸门。

### 43.1 身份（不新增握手、不改中继协议）

- `e2e.server_handshake` 逐条试 `sha256(canonical_code)` 派生密钥，**知道哪一张配对码
  匹配**；把命中的 digest 留在 `SecureChannel.pairing_digest`（服务端专用）。
- `ws.serve_stream` 入口由传输自带的标记判定 `actor`：
  - `{"kind":"host","code_id":null,"channel":null}` —— 经 `TokenAuthMiddleware` 的真
    `/ws`（本机）；
  - `{"kind":"guest","code_id":"<base64url(digest)>","channel":"<relay ch>"}` ——
    `RelayChannel` / `SecureChannel`（`is_guest = true`）。
- 身份**只认这个标记**，不读 `scope["client"]`、不读任何首部字段；`code_id` 是凭证摘要，
  **绝不下发给客户端**。
- 策略按 `code_id` 存：改一张码的策略对已连接访客即时生效，无需重连。`e2e=off`（仅测试/
  可信本地跳）时没有 digest，`code_id=null`，只吃 `default`。

### 43.2 策略存储：`guest_policy` 表（v15；§43.9 取代 `guest-policy.json`）

> **T824 起**：策略与访客名册存进 daemon 数据库的两张表（`guest_policy` /
> `guest_users`，schema v15），三档解析 `code 覆盖 > 用户模板 > default`。旧的
> `$NINI_HOME/guest-policy.json` 只在启动时被**迁移一次**并改名为
> `guest-policy.json.migrated.<ts>` 留证，内容绝不改写；损坏则打 warning、原样保留、
> 按内置默认继续服务。细节见 **§43.9**。下面这段 JSON 形状仍是对旧版本 daemon 的
> 兼容描述（`GET /api/policy/guest` 的返回形状不变）。

`NINI_HOME` 取 `settings.home`。缺失则写内置默认；损坏 / 未知能力位 / 非法取值一律回落
内置默认且不影响 daemon 启动。旧实现写盘为临时文件 + `os.replace` 原子替换，进程内加锁。

```json
{
  "default": { "<capability>": "allow|ask|deny", "...": "全量能力位" },
  "codes":   { "<code_id>": { "<capability>": "allow|ask|deny" } }
}
```

`codes` 只存与该码 `default` 不同的项（T824 起：与该码**本该继承到的值**不同）。三态：
`allow` / `ask`（待 host-only 审批，T804）/ `deny`。

### 43.3 能力位（36 位 = 35 功能位 + `guest.policy`）

> 任务卡曾写「28 位」，是计数笔误；以下枚举为准（6+5+4+3+2+14+1+1 = 36）。
> `agents.tools` 是本文件最近一次增位（T1141），它不改任何枚举顺序，只把一条一直存在
> 但从未被命名的权力单独命名。

| 能力位 | 默认 | 说明 |
| --- | --- | --- |
| `sessions.list` | allow | 会话列表 |
| `sessions.read` | allow | 单个会话元数据 + 会话类只读（检索/收藏） |
| `sessions.create` | **deny** | 建会话（**T803 起默认 deny**：配对本身不带建会话权；host 按码授予后再另看 select，见 43.4.1） |
| `sessions.prompt` | allow | 发消息（WS 帧与 REST 同一能力位） |
| `sessions.manage` | deny | 改名/置顶/删除/清队列 |
| `sessions.abort` | deny | 中止回合 |
| `agents.list` | allow | agent 目录 |
| `agents.use` | **allow** | 可以把会话绑到**内置 Nini**（T812）；没有它 → 落 echo |
| `agents.select` | deny | 指定**其它** agent（不是 Nini，也不是 echo） |
| `agents.tools` | **deny** | **让访客的发消息驱动一个会执行主机工具的会话**（T1141）。判据是**会话的 `engine`**，不是路由、也不是建会话时点的名：`engine="echo"` 免检（虚拟兜底，不碰 provider 也不碰工具）；其余一切（`nini` 内置 + 任何已配置 agent + `engine` 缺失的旧 daemon）都要这一位。与 `agents.select` 是**两条轴**：select 决定"绑哪个 agent"，tools 决定"能不能让它替你动手" |
| `agents.manage` | deny | 增删改 agent |
| `projects.list` | allow | 项目/工作区列表 |
| `projects.select` | deny | 切换项目（决定 cwd） |
| `projects.add` | deny | 注册新 root（= 变相任意路径读写） |
| `projects.remove` | deny | 移除 root |
| `files.read` | allow | 树/正文/搜索/二进制 |
| `files.write` | deny | 写文件 |
| `files.upload` | deny | 上传 |
| `pty.open` | deny | 交互式终端（等价于 ssh 进来） |
| `shell.jobs` | deny | 后台 `!cmd` |
| `git.read` | allow | git 只读 |
| `git.write` | deny | stage/unstage/discard |
| `media.generate` | deny | 生成媒体 |
| `questions.answer` | allow | 回答/读取决策卡 |
| `permissions.approve` | deny | 批准权限请求（访客不能批自己） |
| `settings.read` | deny | 读 config/模型目录 |
| `settings.write` | deny | 写 config |
| `providers.manage` | deny | provider 增删改/测试 |
| `mcp.manage` | deny | MCP server 管理 |
| `imports.run` | deny | 导入 |
| `pairing.manage` | deny | 配对/中继管理 |
| `restart` | deny | 重启服务 |
| `insights.read` | deny | 洞察看板 |
| `workspaces.manage` | deny | 工作区管理 |
| `info.read` | **allow** | `GET /api/info`：客户端启动第一步（能力位/版本/health） |
| `guest.policy` | deny | 策略 API 自身（host-only） |

`ask` 默认空；host 可把任一项改成 `ask`（走 host-only 审批，T804）。
`pty.open`、`files.write`、`projects.add`、`permissions.approve` 默认全 `deny`。

> **T812：agent 与 project 是两条独立的轴**（43.4.1 两张真值表为准）：
> - agent 轴：有 `agents.use` → 绑内置 Nini（`engine="nini"`）；没有 → 绑虚拟 `echo`
>   （`engine="echo"`）。显式指定**别的** agent 需要 `agents.select`。
> - project 轴：有 `projects.select` 才能显式选项目；没有（或没传）→ 数据层落虚拟项目
>   `echo`（`project_id="echo"`），对外一律 `project_id: null`。
>
> 两个轴互不影响：`engine="nini"` + echo 项目是正常组合。`echo` 是所有人的兜底（host 也
> 一样，只是 host 通常有全部权限）。`sessions.create` 默认 **`deny`**（T803，2026-12-13
> 起；T812 的 `allow` 已被推翻——配对只代表「能聊天」，新建会话是 host 按码授予的权利）；
> `projects.add` 仍 deny。

### 43.4 路由 → 能力位（唯一事实来源）

实现为 `guest_policy.ROUTE_RULES`（正则表）+ 参数化单测逐条断言。**未在表里的 `/api/**`
一律 deny（白名单，不是黑名单）**。

> 本表只回答「访客能不能用这个接口」。**行级数据范围**（能不能看到别的项目/越界的会话、
> 检索命中是否越权、收藏是否跨项目）由 T803 负责；这里不写第二套过滤，避免两处规则漂移。
>
> **过渡语义（合并 T802 到 T803 落地之前）**：`sessions.read` 是**纯路由级**判定，访客因此
> 仍可读到**任意会话的正文**（`/messages`、`/snapshot`、`/children`、`/console-log`、
> `/loop/audit` 等）。这与 T802 之前的实际行为一致——那时访客经中继拥有全部权限，所以这
> **不是新增暴露**。T803 必须把 `sessions.read` 收窄到策略允许的会话，越界一律回 `404`
> （不泄露存在性），并同时覆盖检索/收藏的行级范围。
> `/api/search` 与 `/api/favorites*` 因此挂在 `sessions.read` 下按「会话类只读」放行。

| 方法 / 路径 | 能力位 |
| --- | --- |
| `GET /api/info` | `info.read` |
| `GET /api/sessions` | `sessions.list` |
| `GET /api/sessions/{id}` | `sessions.read` |
| `GET /api/sessions/{id}/messages`、`/snapshot`、`/children`、`/console-log`、`/loop/audit`、`/turn` | `sessions.read` |
| `POST /api/sessions` | `sessions.create`（显式 `cwd`/`project` 另加 `projects.select`；显式 `agent:"nini"` 另加 `agents.use`；显式别的 agent 另加 `agents.select`；见 43.4.1） |
| `PATCH`/`DELETE /api/sessions/{id}` | `sessions.manage`（PATCH 带 `project`/`cwd` 另加 `projects.select`） |
| `POST /api/sessions/{id}/messages`、`/prompt` | `sessions.prompt` |
| `POST /api/sessions/{id}/abort` | `sessions.abort` |
| `* /api/sessions/{id}/queue*` | `sessions.prompt` |
| `GET /api/search`、`/api/search/recent` | `sessions.read` |
| `GET/POST/DELETE /api/favorites*` | `sessions.read` |
| `GET /api/agents`、`/api/agents/{id}`、`/api/agents/presets` | `agents.list` |
| `POST/PATCH/DELETE /api/agents*` | `agents.manage`（含 `/api/agents/{id}/sessions/adopt`、`/import`） |
| `GET /api/projects`、`/api/workspaces` | `projects.list` |
| `POST /api/workspaces` | `projects.add` |
| `DELETE /api/workspaces` | `projects.remove` |
| `GET/HEAD /api/files/{tree,content,raw,search}` | `files.read` |
| `GET /api/files/diff` | `git.read`（与 `/api/git/diff` 同类，不单开能力位） |
| `PUT/POST /api/files/*` | `files.write` |
| `POST /api/uploads` | `files.upload` |
| WS `pty.open/input/resize/close` | `pty.open` |
| `* /api/shell/jobs*` | `shell.jobs` |
| `GET /api/git/{probe,status,diff,worktrees}` | `git.read` |
| `POST /api/git/{stage,unstage,discard}` | `git.write`（`POST /api/git/worktrees`、`/api/git/worktrees/remove` 是写操作，未映射 → 访客 deny） |
| `* /api/media/*` | `media.generate` |
| `GET/POST /api/questions*` | `questions.answer` |
| `POST /api/permissions/{id}` | `permissions.approve` |
| `GET /api/models`、`GET /api/mcp/config` | `settings.read` |
| `PUT/POST/PATCH /api/mcp/config` | `settings.write` |
| `* /api/providers*` | `providers.manage` |
| `* /api/mcp/*` | `mcp.manage` |
| `* /api/import/*` | `imports.run` |
| `* /api/relay/*` | `pairing.manage` |
| `* /api/service*` | `restart` |
| `* /api/insights/*` | `insights.read` |
| 其它 `/api/**`（含 `/api/settings`、`/api/logs`、`/api/skills`、`/api/identity`、`/api/browse`、`/api/local-workspaces` 等） | **deny** |

> **T1211 死规则清理**：上表里从未存在路由的 5 条 allow 规则已删除——`POST /api/agents/{id}/sessions`、
> `POST /api/projects`、`DELETE /api/projects/{id}`、`/api/servers*`、`/api/restart*`。
> 启动时 `guest_policy.check_route_rule_coverage(app.routes)` 校验每条 `ROUTE_RULES` 至少匹配一条
> 已挂载的真实路由（含 method），否则**启动失败**；新增死 allow 规则不再静默存在。

#### 43.4.1 组合真值表（agent 与 project 两条独立轴）

T802 的「`sessions.create` / `projects.select` / `agents.select` 任一 deny 就拒」作废：
它把「继承主机默认」和「访客主动选择」混成一件，导致放开 `sessions.create` 也建不出会话。
T812 改为：

- **总是**校验 `sessions.create`（allow 才继续）；
- 显式 `cwd` / `project` → 另需 `projects.select` 非 deny；
- 显式 `agent:"nini"`（内置引擎别名）→ 另需 `agents.use` 非 deny；
- 显式其它 agent → 另需 `agents.select` 非 deny；`agent:"echo"` → `400 invalid_agent`
  （echo 只能服务端兜底写入）；
- 不显式指定时按「有无权限」自动绑定，两条轴各自独立。

**agent 轴（与 project 无关）**

| `sessions.create` | 显式 `agent` | `agents.use` | 结果 |
| --- | --- | --- | --- |
| allow | `"nini"` | 非 deny | 201，`engine="nini"`、`agent=null` |
| allow | `"nini"` | deny | **403 `agents.use`** |
| allow | 其它 id | `agents.select` 非 deny | 201，`engine=agent`、`agent=agent` |
| allow | 其它 id | deny | **403 `agents.select`** |
| allow | `"echo"` | 任意 | **400 `invalid_agent`** |
| allow | 不传 / `null` | 非 deny 且能提供内置引擎 | 201，`engine="nini"`、`agent=null` |
| allow | 不传 / `null` | deny（或无法提供内置引擎） | 201，`engine="echo"`、`agent/model=null` |
| deny / ask | 任意 | 任意 | **403 `sessions.create`**（先于其它判定） |

**project 轴（与 agent 无关）**

| 显式 `cwd` / `project` | `projects.select` | 数据层 `project_id` | 对外 |
| --- | --- | --- | --- |
| 是 | 非 deny | 所选项目 | `project_id` = 项目 id，`path` = 相对路径 |
| 是 | deny | —— | **403 `projects.select`** |
| 否 | 非 deny | 无项目（`NULL`，cwd 用主机 workspace） | `project_id: null` |
| 否 | deny | 虚拟项目 `"echo"`，根 `$NINI_HOME/echo` | `project_id: null`、`path: null` |

> **echo 项目只存在于数据层**：`sessions.project_id="echo"`、`sessions.cwd=$NINI_HOME/echo`
> （0700，按需创建）。对外一律 `project_id/path = null`（不是字符串 `"echo"`），且
> `GET /api/projects` / `GET /api/workspaces` 不返回它；`files.*` 只对**可见 echo 会话的
> 访客**开放 `$NINI_HOME/echo` 子树（T836，见 §45.4），其余 `$NINI_HOME/**` 仍是
> `403 path_escape`。「无项目」由 `project_id: null` 表达，客户端**不渲染
> 项目选择器/项目标记**；不要再发明 `project:"echo"` 这种会漏到 UI 的值。
>
> **显式 `"echo"` 一律 400**：`agent:"echo"` → `400 invalid_agent`，`project:"echo"` →
> `400 invalid_project`；echo 只能服务端兜底写入。`PATCH {project|cwd}` 对 guest 需要
> `projects.select`（host 可改），改成 echo 同样 400。

**`engine` / `model` 矩阵（新建与 `PATCH` 一致）**

| `engine` | `model` 行为 |
| --- | --- |
| `"nini"` | **保留模型选择器**：接受 `model`，按 `providers.json` 目录校验（非法 → `422 invalid_model_ref` / `model_not_found`），写入 `sessions.model`；不传则用默认模型。`PATCH {agent:"nini"}` 可把 echo 会话绑回主引擎。 |
| 其它 agent id | 模型由 agent 自己管理：带 `model` → **`422 model_not_applicable`**（不静默忽略）；`sessions.model` 用该 agent 的模型。 |
| `"echo"` | 永远没有模型（`model: null`）；带 `model` → **`422 model_not_applicable`**。 |

**兼容矩阵（客户端如何判断引擎）**

| 字段形态 | 解释 |
| --- | --- |
| `engine="nini"`、`agent=null` | 内置主引擎；模型可读，选择器可用 |
| `engine=<id>`、`agent=<id>` | 普通配置 agent；模型由 agent 管理 |
| `engine="echo"`、`agent=null`、`model=null` | 虚拟兜底；UI 不显示 echo 这个名字 |
| **无 `engine` 字段（老 daemon）** | `agent == null && model != null` → 当主引擎处理（允许改模型）；否则按 `agent` 判断 |

判定在每次请求时**现查**策略文档（与 43.1 一致）：host 改 `sessions.create` /
`agents.use` / 任一 select 后，已连接访客的**下一次**建会话立即按新值判定，**不需要重连**。

### 43.5 三处判定闸门

1. **PTY**（`PtyBridge.handle`）：`actor.kind=guest` 且 `pty.open != allow` →
   `{"type":"error","code":"guest_forbidden","capability":"pty.open"}`（`ask` 额外带
   `"reason":"ask"`），**不分配 PTY / 不拉子进程**。
2. **prompt**（WS `prompt` 帧与 REST `POST .../prompt` 同一能力位 `sessions.prompt`）：不允许
   即拒。**T1141：`sessions.prompt` 之外还要过 §43.5.4 的工具闸**——两个门都要过，且两个门
   用同一份判定（`approvals.tools_decision`）。
3. **rpc**（`handle_rpc(app, frame, actor)`）：`parse_request` 之后、`call_asgi` 之前按
   `(method, path)` 查表；`POST /api/sessions` 额外解析请求体判断 `project` / `agent` 是否
   **显式**给出（43.4.1），其余路由不看请求体。`deny`/`ask`/未列出统一回：

   ```json
   {"type":"rpc.result","id":...,"status":403,
    "body":{"code":"guest_forbidden","capability":"<bit|null>","reason":"deny|ask"}}
   ```

   `ask` 回 `reason:"ask"` 并附 `approval_id`（T804 的 host-only 审批队列；模式为
   `deny` 时回 `reason:"deny"` 且不入队，见 43.5.2）；两种拒绝都发审计。
4. **策略 API 自身**：`/api/policy/**` 对 guest 无条件 403（`capability:"guest.policy"`,
   `reason:"host_only"`）——访客能改自己的权限就是提权。

#### 43.5.1 echo 会话（虚拟兜底，只存不回）

`agent="echo"` 的会话永远不进入模型：

- **实现点只有一处**：`nini_core.runtime.RuntimeBase.prompt()` 入口短路
  （`sessions.agent == "echo"`），在写用户消息之前分支——REST `POST .../prompt` 与 WS
  `prompt` 帧都经 `call_prompt → runtime.prompt`，queue 也在其前拦截，因此三条入口共用同一
  个判定。service 的 in-repo stub 只是镜像同一行为供测试，不构成第二个实现。
- 写入**用户消息**（`message.created` + parts，与普通会话一致），随后发
  `turn.started` + `turn.finished{reason:"echo"}`；**不调用 provider、不写 assistant 行、
  不记 usage**。
- `POST /api/sessions/{id}/loop` 在 echo 会话上拒绝（`echo_session`），否则循环会绕过
  绑定把会话送进模型；`abort`/`queue` 不构成额外路径（都经由 `prompt()` 或空队列）。
- `PATCH {agent:"nini"}` 把 echo 会话绑回主引擎后，下一次 prompt 立即走模型（策略按请求现查）。

#### 43.5.2 host-only 审批（T804）

访客触发的操作命中 `ask` 时，**批准权在主机**。模式由 `policy.approval.mode` 决定：

| 值 | 行为 |
| --- | --- |
| `deny` | 直接拒绝（`reason:"deny"`），**不发** `permission.requested`，不入队（T804 之前的语义） |
| `ask-host`（默认） | 入队一条 host-only 请求，发 `permission.requested{host_only:true}`，访客被拒时回 `403 reason:"ask"` + `approval_id` |

- `policy.approval.timeout_s`（默认 120s）：无人处理时按 §21 收口为
  `{decision:"deny", by:"system", reason:"timeout"}`；收口发生在下一次读/决议时
  （惰性 sweep），不依赖后台定时器。
- **只有主机能决议**：访客 `POST /api/permissions/{id}` 对 host-only 请求回
  `403 {"code":"host_only_approval","reason":"host_only"}`，且**请求保持 pending**
  （不能被顺手结掉）。主机批准后，该访客下一次同一个动作放行一次（一次性 grant），
  之后重新询问。
- **广播不泄漏**：`permission.requested` / `permission.resolved` 的 `data` 形如
  `{host_only:true, capability, requested_by:{id,label,channel}, request:{id,session,title,...}}`；
  事件只投递给触发它的访客与主机（`requested_by.id` 是配对行的稳定 id，不是码摘要）。
- **读取队列**：`GET /api/permissions?session=` —— 主机看全量，访客**只看自己触发的**；
  host-only 队列行的 `host_only` 恒为 `true`，`status ∈ pending|resolved`；另合并运行时账本的
  **pending** 审批行（§21 T929）。客户端 resync 时以该读取覆盖本地待办，而不是叠加。
- **T1029 批准=放行下一次重试**：host-only 队列没有等待者，被拒那次调用已经结束。`ask` 拒绝体
  带 `message` / `message_en`（「已提交主机批准；主机批准后请重新执行该操作」/「Approval requested
  from the host; re-run the action once it is approved」）；批准后的 `permission.resolved` 带
  `retry:true` 与 `message` / `message_en`（「已批准，可重试」/「Approved — retry the action」）。
- **T1253 双语拒绝文案**：`guest_forbidden`（含 `agent_tools_denied`）与 `admin_required` 的
  拒绝体除中文 `message` 外附 `message_en`（旧客户端忽略该新字段）。
- **T1121 `attributed` 缺省 fail-closed**：服务端读到的 `permission_row` 缺 `attributed` 时视为
  `false`（host-only）；只有本进程自有 core 账本（runtime 带 store，服务端标为 `true`）或显式
  `attributed:true`（stub / 适配器）才按 `author` 身份判定。
- **T1143 运行时审批 `host_only`**：运行时（core / 适配器）发出的 `permission.requested` /
  `permission.resolved` 若未带 `host_only`，由服务在投递前调用 `host_only_for_request` 计算并
  写入连接副本；`host_only:true` 时只投递给发起者访客（`author` 集合）与主机，无法归因的只给主机。
- **T1110 `permission.requested.data.host_only` 协议字段**：`PermissionRequestedData` 声明
  `host_only: bool = False`（schema `permission_requested_data.json`）。服务端在连接副本上写
  派生值（主机审批行与运行时账本都覆盖）；只送布尔、不送身份（身份在 `request.author`，
  T1109/§25）。**兼容矩阵**：旧客户端忽略未知字段 → 行为不变（仍可画出「批准」，点了服务端
  照旧 `403 host_only_approval`，安全）；旧 daemon 不发该字段 → 新客户端按 `false` 读，
  主机视图行为不变；访客侧三端在 `host_only:true` 时不产生可点的批准动作（web/mobile 已按
  「访客连接 + hostOnly」显示等待态，CLI 仅在非 `host` 角色时进入等待态）。
- **T1144 服务端出口脱敏**：访客连接收到的审批事件副本由服务端统一脱敏：绝对路径转相对/
  basename，剥离 `rawInput/input/arguments/diff/content/command/output/metadata` 等正文；主机侧
  事件保持原文。403 体中的 `capability` 同样不引用主机绝对路径。
- **T1241 预设透传 `--auto-approve`**：`POST /api/agents` 接受
  `{"preset":"opencode","auto_approve":true}`（缺省 false，保持 T1210 的 ask-by-default），写出
  `nini-opencode-http ... --auto-approve`；其它 preset 或自定义 command 传 `auto_approve:true`
  返回 `422`。

> T1123 行为变化（发布说明）：访客对未知审批 id 的 `POST /api/permissions/{id}` 从旧版
> `404` 改为 `403 host_only_approval`（不泄露该 id 是否存在）；无法归因（账本缺失 / 重启
> 窗口 / 未订阅）的模型发起审批一律 host-only，`reason:"host_only_unattributed"`。
- **审计**：批准/拒绝都记 `permission.resolved.by` 与触发请求的 `channel`
  （`GET /api/policy/guest/denied` 可读，host-only）。

> T965（策略可见性）：`GET/PUT /api/policy/guest/{entry_id}` 的响应新增只读字段
> `applies: boolean` 与 `reason: string|null`；`GET /api/policy/guest` 顶层新增
> `policy_applies: {code_overrides: boolean, reason: string|null}`。`e2e=off`（没有 §17
> digest，访客 `code_id` 恒为 `null`，见 §43.1）时 `applies:false, reason:"e2e_off"`——码层
> 覆盖仍可保存（便于先配置再开密封），但接口明确告知当前配置下不会生效；不拒绝 PUT，
> 不改默认策略与三层解析顺序。

#### 43.5.3 模型发起的审批（T1028）

43.5.2 的队列只覆盖**闸门**类 `ask`（路由能力位 / WS prompt / PTY）——那些请求由访客自己
的能力位检查打开。模型在回合里发起的 `write` / `edit` / `bash` / MCP 工具审批不在其中，
它们的 host-only 判定**不看能力位名，只看发起者身份**：

- **落点**：`permissions.author`（schema v16），core 创建请求时随同一行写入。取值来自开启
  该回合的用户消息的 `message_authors` 行（§44.2 / T816）；访客 steer 一个进行中的回合时，
  该回合之后的审批同样归属该访客。旧行 / 无法归属 = `{"kind":"unknown"}`。
- **规则**：`author.kind == "guest"` ⇒ host-only。主机发起的请求**不是** host-only，持有
  `permissions.approve` 的访客仍可决议（与 T804 之前一致）；`unknown` 同理，不臆测访客。
  访客 steer 一个回合时，`author` 记下所有接管过该回合的访客（有序 `authors` 列表 + 最后一个
  作为主 `id`，单访客形状不变）；判定按集合（`nini_core.authors.author_ids` /
  `author_matches`），不再是「最后接管者胜」。
- **拒绝形状**与 43.5.2 相同：`403 {"code":"host_only_approval","capability":"<tool>",
  "reason":"host_only_guest|host_only_unattributed","approval_id":"<id>"}`，且请求保持
  `pending`。T1123 起 `reason` 区分两种情况：`host_only_guest` = 该访客自己的回合发起
  （`permissions.author.kind == "guest"`）；`host_only_unattributed` = 账本未读到 / 适配器
  无法归因 / 未知 id（fail-closed，不泄露存在性——未知 id 仍是 `403`，**不是** `404`）。
  客户端按 `code`（`host_only_approval`）分支；`reason` 只用于提示与日志。

#### 43.5.4 发消息 → 工具执行（T1141）

`sessions.prompt` 是 allow，而一条 prompt 落到会话上时，agent 会用**主机用户的身份**
执行 `bash` / `write` / `edit`。两个引擎，两种形状的同一缺失：

- 内置 `nini` 引擎会为这三个工具弹审批（`read`/`grep`/`glob` 之外一律问），但审批是
  host-only（§43.5.3），**能触发它的人批不了它**；
- 已配置的 agent（opencode 等）**默认一声不问**——它的 V2 base policy 是
  `{action:"*", resource:"*", effect:"allow"}`，桥只转发 agent 自愿发出的 ask。

所以"让它替你动手"必须是一条**自己的**能力位，不能借用 `agents.select`：后者只决定
"绑哪个 agent"，而绑定一次就等于把主机的 shell 交出去，是**授权位的名字说小了**。

**判据 = 会话的 `engine`**（不是路由、不是建会话时点的名）：

| `engine` | 含义 | 一次 prompt 需要 |
| --- | --- | --- |
| `echo` | 虚拟兜底（不碰 provider、不碰工具） | 只要 `sessions.prompt` |
| `nini` | 内置 core 引擎 | `sessions.prompt` **+ `agents.tools`** |
| `<agent id>` | 已配置 agent | 同上 |
| 缺失 | 旧 daemon / 读不到 | 同上（**fail closed**，缺失一律按有工具处理） |

- 判据看 **engine** 而不是创建请求，是因为同一个 `agent=None` 建出来的会话在不同拓扑上
  分别是 `nini`（daemon 能服务内置）/ 注册表默认 agent（纯 adapter 拓扑）/ `echo`（访客没有
  `agents.use`）——挂在上游任一条路上，都只覆盖"恰好想到了的那条"。
- **两个 prompt 门都要过**：REST `POST /api/sessions/{id}/prompt`（`rpc._guest_gate`）与
  WS `prompt` 帧（`ws._prompt`）共用 `approvals.tools_decision`，不各写一份。
- **可见性先判**：不在 scope 内的会话仍回 `404`，**不许**用 `403` 确认它存在。
- **拒绝形状**（`effect=deny`）：

  ```json
  {"type":"rpc.result","id":...,"status":403,
   "body":{"code":"agent_tools_denied","capability":"agents.tools","reason":"deny",
           "message":"访客默认不能驱动会执行主机工具的 agent，请主机在访客权限里开启"}}
  ```

  WS 帧同形：`{"type":"error","code":"agent_tools_denied","capability":"agents.tools"}`。
  `agents.tools` 被设成 `ask` 时走 §43.5.2 的 host-only 审批（`reason:"ask"` +
  `approval_id`，`code` 仍为 `guest_forbidden`）——`ask` 不是"被拒"，别把两种形状混成一种。
- **不受影响**：host 的 prompt（本闸只对 `kind=guest`）；`echo` 会话；`GET`/只读路由。
- **审计**：拒绝照 §43.7 发 `guest.denied`，`capability="agents.tools"`。
- **与 §43.5.3 的关系**：43.5.3 管"这次 ask 谁来结"，43.5.4 管"这一轮该不该被交给一个会动手
  的 agent"。二者正交：补上前者不会让后者成立，反之亦然。

### 43.6 策略 API（host-only）
- `GET /api/policy/guest` → `{default, codes, effective, capabilities, policy_applies, approval, migrations}`；
  `codes` / `effective` **以 `entry_id`（稳定 uuid）为键**（T918），不再以摘要为键。
- `PUT /api/policy/guest` → 接受 `{"default": {...}, "codes": {...}}`（`codes` 以 `entry_id` 为键；
  未知 `entry_id` → `422 invalid_policy`）或扁平的 default map；校验能力位名与取值
  （非法 → `422 invalid_policy`），原子写 + 0600。
- `GET/PUT /api/policy/guest/{entry_id}` → 单张码覆盖 `{entry_id, override, effective, applies, reason}`；
  `PUT` 只存与 default 不同的项；未知 `entry_id` → `404 not_found`（不再接受摘要路径）。
- `GET /api/policy/guest/denied?limit=N` → 最近 N 条审计；条目里的摘要位（内部仍记摘要）
  在出网前翻译为 `entry_id`（解析不到时为 `null`），不再带 `code_id`（T918）。
- 能力位 `guest.policy` 进 `GET /api/info.capabilities`。
- **T918 唯一口径**：库内 `guest_policy` 的码层 ref 继续用摘要（KDF/存储用途），
  但**任何响应/路径/审计都不出现摘要**——对外一律 `entry_id`；`migrations[]` 也以
  `entry_id` 命名码（不再回显 `code_id`）。注册表式遍历测试
  `test_t1252_digest_registry.py` 覆盖 `/api/guest`、`/api/policy`、`/api/relay`、
  `/api/sessions` 四个前缀：新增端点必须登记，否则测试红。

### 43.7 审计

每次拒绝 / 待批发一个内存事件（不入事件流、不落盘），内部 payload 只含
`type`（`guest.denied` / `guest.ask`）、`code_id`（内部摘要）、`channel`、`capability`、`method`、
`path`、`at`；**不含请求体**。环缓冲区保留最近 200 条。对外读取
（`GET /api/policy/guest/denied`、`GET /api/policy/guest/audit`）在出网前把摘要
翻译为 `entry_id`，不含 `code_id`（T918）。

### 43.8 兼容性

- 本机 `/ws` / REST（host）**行为不变**：host actor 绕过全部策略判定。
- 旧客户端经中继调用被 deny 的接口时收到 `403 guest_forbidden`（RPC 为
  `rpc.result.status=403`），不再是静默成功；`server.hello` 与只读能力位不受影响。
- **T812 默认值变化**：新 daemon 的访客默认可以 `POST /api/sessions`（不带 `cwd`/
  `project`/`agent`）：有 `agents.use` → 内置 Nini，没有 → echo；没有 `projects.select`
  → 数据层 echo 项目（对外 null）。旧 daemon 默认直接 403。客户端按 `capability` 提示 host
  打开对应项；`engine` 缺失时按 43.4.1 兼容矩阵推断。
- 老 daemon 没有本节的闸门与 `guest.policy` 能力位；新客户端据此决定是否渲染策略面板。

### 43.9 访客名册与三档策略（`guest_users` / `guest_policy`，schema v15）

一个配对码认证的是**设备**，权限、配额和显示名属于**人**。43.1–43.8 把 `code_id`（摘要）
当作策略键，于是一部手机 + 一台笔记本只能是两个人；本节把人变成一等公民。

#### 43.9.1 两张表（迁移 v15，纯增量）

```sql
CREATE TABLE guest_users (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL DEFAULT '未命名',
  note            TEXT NOT NULL DEFAULT '',
  avatar          TEXT,
  email           TEXT,
  tags            TEXT NOT NULL DEFAULT '[]',   -- JSON 字符串数组
  enabled         INTEGER NOT NULL DEFAULT 1,
  token_quota_in  INTEGER,                      -- NULL = 不限（执行口径见 43.9.8）
  token_quota_out INTEGER,
  codes           TEXT NOT NULL DEFAULT '[]',   -- 见下
  role            TEXT NOT NULL DEFAULT 'member',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_guest_users_name ON guest_users(name) WHERE name <> '未命名';

CREATE TABLE guest_policy (
  scope      TEXT NOT NULL,   -- default | user | code
  ref        TEXT NOT NULL DEFAULT '',  -- default:'' / user:<guest_users.id> / code:<code_id>
  capability TEXT NOT NULL,
  state      TEXT NOT NULL,   -- allow | ask | deny
  PRIMARY KEY (scope, ref, capability)
);
```

`codes` 是这一行拥有的码的 JSON 数组，一个元素：

```jsonc
{ "code_id": "<base64url(sha256(code))>", "id": "<uuid>",   // id = PairingEntry.id（§44.2）
  "label": "访客", "machine_id": "…", "client_token_hash": null,
  "created_at": "…Z", "expires_at": "…Z" | null, "revoked_at": "…Z" | null }
```

- **不建独立 `pairings` 表**：码总是被当成「这个人有哪些码」整体读写（0–3 条），拆表会把
  一次加码/撤销变成两表写入，而丢第二次写入会留下「能认证但不属于任何人」的码。
- `codes` 是**整列读改写**，因此每个写入者都在 `BEGIN IMMEDIATE` 事务内完成
  （WAL + `busy_timeout=5000`）。不用事务的后果是可复现的：6 个并发加码只剩 1 条。
- `name` 的唯一索引是**部分索引**：真实姓名不可重名（`PATCH` 重名 → 409），而迁移占位
  `未命名` 可以出现在多行（旧文件一个码一行，一个名字都没有）。
- **`codes[].code_id` 只是库内键**：它是 `base64url(sha256(code))`，用来做 KDF 和
  `guest_policy` 的码层 ref，**不出现在任何响应体里**（§43.9.5 / §44.3，T871）。
  对外一张码只有 `id`（稳定 uuid，§44.2）+ `label` + 时间戳。
- `guest_policy` 只存**与该层本该继承到的值不同**的位：默认层与内置默认比，用户模板与默认
  层比，码覆盖与「用户模板 > 默认」比。这样发布默认值改动会被继承，而不是被冻结。
- **T857 迁移规则（service `guest_db.ensure_schema` 的硬边界）**：v15 对 guest 表是**纯增量**
  （只允许 `CREATE TABLE` / `CREATE INDEX`，不含 ALTER/DROP/UPDATE/DELETE）。stub runtime 没有
  core store，`ensure_schema` 直接重放 v15 DDL，因此**它不是第二套迁移链**：以后任何迁移若
  需要 ALTER `guest_users` / `guest_policy`，必须同时改 `ensure_schema`（委派 core store 或显式
  raise），二者只能有一处实现。当前 `ensure_schema` 启动时校验：v15 只含 CREATE、且 v15+ 无
  guest 表变更，违规直接 `RuntimeError`。注意「所有版本都无 ALTER」不成立——v16–v19 在
  `permissions`/`questions`/`messages` 上有 ALTER，由 core 迁移链负责，不受此门影响。

#### 43.9.2 解析顺序：`code 覆盖 > 用户模板 > default`

- 判定在**每次请求**现查（同 43.1），所以改用户模板对**已连接**的码立即生效，无需重连。
- 码覆盖存的是「与它本该继承到的值」的差异 ⇒ 用户模板放宽后，某张码仍可以被单独收窄回默认。
- 未知 `code_id`（不属于本机任何用户）只吃 `default`。

#### 43.9.3 `enabled=0`

该用户名下**所有**码立刻从 `digests()`（握手白名单）消失 → 新握手一律 `e2e_failed`。行保留：
`entry_for(code_id)` 仍能解析出 `id`/`label`，历史消息的作者不变。已建立的通道不会被打断。

#### 43.9.4 撤销码：只写 `revoked_at`

`DELETE /api/guest/users/{id}/codes/{entry_id}` **不删条目**，只写 `revoked_at`：码立即不再
可用于握手，但它的 `id` 永远可解析（§44.2 的作者快照不会变成孤儿）。重复撤销幂等。
删除**用户**要求名下没有可用码（否则 409 `codes_active`）——不许静默丢码。

`entry_id` 是 `PairingEntry.id`（稳定 uuid），**不是**摘要（T871）：摘要不出现在任何应答里，
所以客户端手上没有任何摘要可用作路径；而序号（数组下标）不安全——重复加同一张码会把它
挪到数组末尾，旧下标就会指向同一个人的**另一台**设备。稳定 `id` 在重复 `add` / 重启后都不变。

#### 43.9.5 API（全部 host-only）

> **T834**：这些端点仍然 host-only（访客一律 `403 guest_forbidden / reason=host_only`，
> 包括 `role=admin` 的访客）。访客想读**自己**的有效位只有一个出口：
> `GET /api/info.effective`（**§48**），它不新增权限、不泄漏任何别的码。

| 方法 / 路径 | 说明 |
| --- | --- |
| `GET /api/policy/guest`、`PUT /api/policy/guest`、`GET/PUT /api/policy/guest/{entry_id}` | 形状见 43.6；T918 起地址键为 `entry_id`（uuid），不再用摘要 |
| `GET /api/guest/users` | `{items, total}` 名册 |
| `POST /api/guest/users` | 建人（`name`/`note`/`avatar`/`email`/`tags`/`enabled`/`token_quota_*`） |
| `GET /api/guest/users/{id}` | 单人 + `quota{in:{limit,used},out:{limit,used}}` + `quota_excluded`（§43.9.8） |
| `PATCH /api/guest/users/{id}` | 改名/备注/配额/启停；重名 → **409 `name_taken`** |
| `DELETE /api/guest/users/{id}` | 有可用码 → **409 `codes_active`** |
| `PUT /api/guest/users/{id}/template` | 用户模板（中间档）；`GET` 同名返回 `{override, effective}` |
| `PATCH /api/guest/users/{id}/role` | `member`/`admin`；降级**最后一个** admin → **409 `last_admin`** |
| `POST /api/guest/users/{id}/codes` | `{"code": "XXXXX-XXXXX", "label"?: …}` 加码；码已属别人 → **409 `code_taken`** |
| `DELETE /api/guest/users/{id}/codes/{entry_id}` | 撤销（43.9.4），`entry_id` = 稳定 `id`，不是摘要 |
| `GET /api/guest/codes` | 全部码扁平列表（含 `user_id`/`user_name`/`active`） |

- 访客访问上述任一 → `403 guest_forbidden`（RPC 闸门先判 `/api/guest/**` 为 host-only，
  路由内还有第二道锁）。
- `code_id`（摘要）**不出现在这些应答里**，也不出现在这条撤销路由的路径里（T871）。
  一张码在库里确实有摘要（`guest_users.codes[].code_id`，§43.9.1；握手白名单和
  `guest_policy` 的码层 ref 都用它），但**本节所有应答都不下发摘要**：对外只有稳定 `id` +
  `label` + 时间戳（`PairingEntry.public_json()`）。撤销按 `id` 寻址（§43.9.4），所以
  「一张码」既能被定位、又不把凭据交出去。`PairingEntry.as_json()` 仍是
  `{id, label, expires_at}`。行内 `id` 与 §49.2 名册里那个 `pairing_id` 是同一个值（uuid），
  只是 §43.9.5 沿用 T824 的字段名。
- 理由不是「host-only 就无所谓」：host 本来就有库，但浏览器 devtools、扩展、截图和日志会
  把它带出机器；10 位 Crockford 配对码只有 2^50 量级，单卡枚举约 15 小时，**摘要 = 那张码**，
  拿到就能以那个访客身份新开通道。T800/T801 的名册 UI 一旦把码渲染进前端状态就会扩散。
- `GET /api/info` 新增 `actor_role`：调用者**自己**的 `host` / `admin` / `member`。不返回
  别人的角色，也不新增任何用户列表。

#### 43.9.6 超级管理员

`is_super_admin(actor)` 是**唯一**实现：本机 host 恒真（`actor.kind != "guest"`），访客仅当
其码所属用户的 `role == "admin"`。角色在每次 RPC 调用时由 `resolve_actor` 从 `guest_users`
现查（降级不必等重连）。未解析出角色的 actor 一律按 `member` 处理——失败即收紧。

#### 43.9.7 兼容与边界

- 旧 daemon 没有这两张表；`GET /api/info.capabilities` 里 `guest.policy` 位不变，新客户端
  用 `GET /api/guest/users` 是否存在判断名册能力。
- `pairing.json` / `guest-policy.json` 迁移：一个条目 → 一个用户；**T860 起用户名有区分度**：
  码带非空 `label` 用该 label（重名加 `-2`/`-3` 后缀）；无 label 按导入顺序命名
  `未命名-1` / `未命名-2`（稳定，重复导入不产生新序号）。name/email/tags 仍**不编造**
  （email/tags 保持空）；全部成功后才把文件改名为 `*.migrated.<ts>`；失败或损坏 →
  warning + 原文件原样保留 + 按空/默认继续（绝不半迁移）。
- **与 §47 并存**：relay 一台机器同一时刻只有一张**活码**（再签新码会顶掉旧码）。名册允许
  一个人持有多张码，是为了「不同时间接入的设备 / 历史归属 / 配额与人绑定」，**不是**为了
  同时发放多张待用码；多端接入请按 §47.2（同一张多用途码，或 `?ct=` 重连）。
- `NINI_E2E=off`（`persist=False`）：配对存储走内存库，**不写库、不迁移**。
- `token_quota_in` / `token_quota_out` 的**执行**见 §43.9.8（T825）。

#### 43.9.8 token 配额执行（T825）

- **用户级**：配额属于 `guest_users` 行；同一用户的多个码合并计算
  （`console_calls.session → sessions.owner_code_id → guest_users.codes[].code_id`）。
  `NULL` = 不限（不是 0 = 不限）。
- **唯一聚合**：`nini_service.usage.console_usage_for_codes()` / `user_token_usage()`
  从 `console_calls.usage_json` 汇总（`input`/`output`/`cached`/`reasoning`）；
  T823 的 `/api/usage/stats` 复用同一函数，不许另读 `messages.data.usage` 形成两套数字。
- **判定点**：访客发起 prompt 的**两个入口**——REST `POST /api/sessions/{id}/prompt`
  与 WS `prompt` 帧——都调用 `usage.prompt_quota_refusal()`；host actor 永不限制。
  `used_in >= quota_in` 或 `used_out >= quota_out` → **429**：

  ```json
  {"code": "quota_exceeded", "message": "…",
   "dimension": "in|out", "limit": 100, "used": 100,
   "cached": 0, "reasoning": 0,
   "reason": "not incremental cost: input includes the cache hit, output includes reasoning"}
  ```

  `cached` / `reasoning` 不计入配额（不是新增成本口径：`input` 已含 cache hit、`output` 已含
  reasoning），但显式单独给出并说明原因。响应示例里的可选 `resets_at` 本版不提供（配额无
  自动重置周期）。
- **已开始的回合不打断**：判定只在 prompt 入口；超限拒绝**新** prompt，正在跑的回合继续跑完。
- **可见性**：`GET /api/guest/users/{id}` 返回
  `quota{in:{limit,used},out:{limit,used}}` 与 `quota_excluded{cached,reasoning,reason}`。
- 测试：`apps/nini-service/tests/test_guest_quota.py`（NULL／刚好到限／两码合并／host／
  cached+reasoning／运行中不打断／WS 帧同一判定／GET user 可见性／坏 usage_json 读 0）。

## 44. 消息发送人身份（`message_authors`，增量，向后兼容）

一个会话可能有多个人说话：host 在机器上打字，若干配对访客各自从自己设备发消息，同一
会话可以同时出现多个 `pairing_id`。**谁说的**必须能被看见，但**绝不能进入模型上下文**。

### 44.1 存哪：独立表，不是 `messages` 的列

```sql
CREATE TABLE message_authors (
  message_id TEXT PRIMARY KEY,
  session    TEXT NOT NULL,
  actor_kind TEXT,          -- 'host' | 'guest'
  pairing_id TEXT,          -- PairingEntry.id（稳定 uuid），host 为 NULL
  label      TEXT,          -- 快照，host 为 NULL
  at         TEXT
);
CREATE INDEX idx_message_authors_session ON message_authors(session);
```

迁移 **v14**（v13 是 T803 的 `sessions.owner_code_id`）。没有外键：行在消息落库的同一次
调用里写入，删会话时显式清理（`_delete_session_rows`），缺行即 `unknown`。

**为什么是独立表**——这是本节的核心约束，理由是两条，都不是风格问题：

1. **污染推理**：`[访客 3] 你好` 不是模型该模仿或推理的东西；回合是关于请求本身，
   不是关于说话人的来源。
2. **prompt 注入面**：`label` 是攻击者相邻的自由文本（访客可以被命名成任何东西）；
   一旦它出现在 provider payload 里，模型无法把它和「该遵守的指令」区分开。

因此身份只落在 `message_authors`，`messages` 行保持 v14 之前的列集；转录构建
（`_transcript_units` / `_render_units_text`）、压缩摘要输入、provider 请求体读的都是
消息行 ⇒ 「模型看不到作者」是**结构事实**，不是靠每个写代码的人记得不合并。测试仍然
直接断言**真实 provider payload 与压缩输入**里没有 `author` / `pairing_id` / `label` /
`actor_kind` 任一键（`EchoProvider.calls`），因为只读代码的测试在有人把作者并回消息行
那天照样会绿。

### 44.2 `PairingEntry` 增加稳定身份

- `id`：uuid（**不是**摘要），创建时生成；重复 `add` 同一张码保留原 `id`（一张码多端
  共用），重启后从 `guest_users.codes`（v15，§43.9.1）读回；T816 之前写在
  `pairing.json` 里的记录在首次加载时迁入并补发一次 `id`，不会每次启动换一个身份。
  **T873**：迁移只保留严格 32 位小写 hex 的 `id`（`pairing_store.is_entry_id`）；手工改过的
  非 uuid `id`（列表可见但 `PATCH`/`DELETE` 会因形状不符 404）在迁移时重新生成 uuid4 hex，
  该码可正常列表/改名/撤销。真实数据无此类行（旧文件无 `id` 字段，`message_authors` 无指向
  非 uuid 的行），作者归属不受影响。
- `label`：显示名，默认 `访客`，trim / 单行 / ≤64 字符；`PATCH /api/relay/pairings/{pairing_id}`
  改名（host 或 admin，寻址键是 uuid，见 §49.2）。
- `as_json()` 是**对外投影**：`{id, label, expires_at}`，不含 `code_sha256`、`machine_id`、
  `client_token_hash`（都是凭证或摘要）。旧磁盘记录另走 `to_record()`（迁移仍产出这个形状），
  存储行则走 `to_column()`（数组元素，见 §43.9.1）。
- **T866 修订（撤销 T799 的例外）**：配对管理端点 `GET /api/relay/pairings` 也不再按
  `code_id` 命名一张码。摘要对 50 bit 的码就是明文（见 §44.3），因此列表与
  `DELETE` / `PATCH` 的路径参数都只用 `pairing_id`（uuid）；`participants[].id` 仍是 uuid。

### 44.3 写入与出口

- `POST /api/sessions/{id}/prompt` 与 WS `prompt` 帧共用 `routes.call_prompt` ⇒
  `routes.message_author(state, actor)` 是唯一身份实现：host → `{"kind":"host"}`；
  guest → `{kind:"guest", id:<uuid>, label:<快照>}`；配对表查不到该 digest 时**不编造
  id**，只回 `{"kind":"guest"}`。HTTP 请求体里没有任何身份字段可供客户端伪造。
- 所有投递模式都带作者：普通、排队（item 携带）、steer（agent 侧插入接收）、break、echo。
- `label` 是**快照**：撤销/改名不重写历史消息。
- 出口：`GET /api/sessions/{id}/messages`、`/snapshot`、`message.created` 的每条消息带
  `author: {kind, id?, label?}`；无记录（v14 之前的历史、不支持的运行时）为
  `{"kind":"unknown"}`——**不假装 host**。
- `GET /api/sessions/{id}` 追加 `participants: [{id, label, at}]`（空则整个 key 省略）：
  按 `pairing_id` 去重，`at` = 首次出现，`label` = 该 pairing 最近一次快照；host 不是
  participant（它是 owner）。跨会话可见性仍由 §43 / T803 的行级规则决定。
- 摘要绝不下发：任何 REST/事件响应体里都不出现 `code_sha256` / `sha256` /
  `client_token_hash`，包括 `GET /api/relay/pairings`。任何端点都不拿摘要当路径参数。
  **T866 修订（撤销 T799 的豁免）**：T799 曾把本端点豁免出这条规则，理由是「主机要按
  `code_id` 撤掉一张码」。这个豁免是错的：配对码只有 50 bit（`pairing.py`：10 位
  Crockford Base32；旧版中继签发的 6 位码更少），sha256 是快速哈希，消费级 GPU 每秒可算
  数十亿次 —— 枚举完整个码空间只需数小时。拿到摘要 = 拿到明文码 = 能以那个访客的身份
  **新开通道**，读它可见的会话（不是「撤销全机码」那么轻，是冒充一个具体访客）。
  因此本端点只按 `pairing_id`（uuid）命名一张码，摘要既不出现、也不接受（旧摘要路径 →
  `404`，§49.2）。消息正文 / `participants` / 事件流同样干净（一直如此）。
- **唯一例外（T943/T872，可判定）**：`POST /api/relay/pair` 响应里的 `id`
  （= `code_id` = `base64url(sha256(canonical_code))`）。**为什么这里可以**：同一个响应体
  里紧挨着明文 `code`，拿到响应的人已经拿到明文，摘要不增加任何信息（hash of a string
  you already have）。由此得出唯一豁免的边界：**除此之外任何 REST/事件响应体都不带摘要**，
  包括 `/api/relay/pairings`、`/api/relay/status`、`/api/info`、`/api/policy/**`、
  `/api/guest/**`、`/api/sessions/**`；**任何端点都不拿摘要做路径参数**。
  该 `id` 字段自 T872 起 **deprecated**：新客户端改用 `pairing_id`（与 §49.2 名册行同一个
  稳定 uuid，可跨端点对账）；服务端为兼容旧客户端暂保留 `id`，回归断言钉住
  `id == code_sha256(明文)` 且 `pairing_id` 与名册一致。
- `machine_id` **保留**（T866 的判断）：它是**本机身份**，不是凭证 —— 由本机生成，原本就在
  `/api/relay/status`、`POST /api/relay/pair` 响应（§16）与本端点的信封里下发，作用只是让
  host 区分多台机器；它与任何配对码的摘要无关，反推不出码。本条禁发清单约束的是
  「凭证 / 摘要」，不含本机标识。**若发现某字符串能单独认证或开通道，它就不是 machine_id**
  —— 那种情况删掉，并在此处记录依据。
- **T871 把 §43.9.5 名册族收干净**：`GET/POST/PATCH /api/guest/users*`、
  `GET /api/guest/codes`、`POST /api/guest/users/{id}/codes`、
  `DELETE /api/guest/users/{id}/codes/{entry_id}` 的应答里没有任何活码的摘要，撤销也不再
  拿摘要当路径参数（摘要路径 → `404`）。守卫是逐端点的反向断言：按测试自己给的明文算出每
  张活码的摘要，再断言整段 `json.dumps` 里一个都不出现
  （`test_guest_users.py::test_no_guest_endpoint_body_carries_a_code_digest`）。
- **T918 把 T871 列的同类出口三处收口**（共同解法：对外一律 `PairingEntry.id` / `entry_id`，
  库内 ref 不动）：
  1. `GET/PUT /api/policy/guest*` 的 `codes`/`effective`/单码端点的键与路径参数改成 `entry_id`
     （§43.6）；响应与 `migrations[]` 不再出现摘要。
  2. `GET /api/policy/guest/denied` 与 `/audit` 出网前把 `code_id` 换成 `entry_id`。
  3. `GET/POST/PATCH /api/sessions*` 的 `Session` 线形不再携带 `owner_code_id`
     （`nini_service.models.session_wire` 剥掉；存储列与 §43 行级规则不变）。
- `POST /api/relay/pair` 的 `id` 也是摘要，但它是 §44.3 写明的**唯一豁免**（明文 `code`
  在同一响应体里）；T872 给响应补了稳定寻址键 `pairing_id` 并把 `id` 标为 deprecated，
  不再新增任何摘要出口。逐端点摘要守卫（`test_t1252_digest_registry.py`）把该端点显式列为
  带理由的豁免。

### 44.4 兼容性

- 旧 daemon 无本节字段；客户端把缺失的 `author` 当作 `unknown`（新 daemon 永远显式给）。
- 旧库 v12/v13 打开即补表并盖 v14，不重放、不改行；旧消息读回 `unknown`。
- assistant 消息的行没有「发送人」语义，读回也是 `unknown`（不硬塞 host）。

## 45. Web 本地存储与项目可见性口径（`web-cache` / `projects.select` / echo 访客区，增量，向后兼容）

本节把三条此前只存在于聊天与任务 result 里的口径写进契约。它们都不是新功能，而是
**已经生效的边界**：一条规定「清空界面缓存」能删什么，一条规定项目 UI 为什么必须挂在
`projects.select` 上，一条规定 echo 访客区为什么是共享区而不是越权漏洞。

### 45.1 清缓存的边界：三类 + 一条判定线

Web 的「清空界面缓存」只允许删**缓存**，不允许动**偏好**、**用户数据**和**状态标记**。
实现不是一段散文，而是一张可枚举、可测试的分类表：`apps/web/src/lib/webCache.ts` 的
`classifyCacheKey`（`webCache.ts:138`）给每个 key 定类，`clearWebCaches`（`webCache.ts:183`）
只对分类为 `cache` 的 key 调 `removeItem`，并同时清扫 `sessionStorage` 与 `localStorage`
（`webCache.ts:183-218`）。

| 类别 | key（真实名） | 处置 |
| --- | --- | --- |
| 缓存 | `nini.sessionSnapshot:*`（`sessionStorage`，列表快照） | **清** |
| 缓存 | `nini.consolelog.box`（控制台浮窗位置/尺寸） | **清** |
| 缓存 | `nini.web.gitBox`（git 浮窗位置/尺寸） | **清** |
| 缓存 | `nini.web.gitDiffBox`（diff 浮窗尺寸） | **清** |
| 用户数据（条件缓存） | `nini.web.favorites` | 老 daemon：**不清**（它就是收藏本体）；`favoritesRemote` 为真：只清副本 |
| 偏好 | `nini.localCacheMb`（名字叫缓存，语义是容量设置）、`nini.theme`、`nini.web.lang`、`nini.web.project`、`nini.web.agentFilter`、`nini.web.showSystem`、`nini.localRetention`、`nini.web.connection` / `nini.web.connection.client`、`nini.desktop.autoConnect` / `nini.desktop.lastClient`、`nini.web.rightWidth`、`nini.web.gitFab.v2`、`nini.dataLayer` / `nini.shadowDataLayer` / `nini.shadowAccount`、`nini.web.hosts` / `nini.web.hosts.bak` / `nini.web.hosts.client` / `nini.web.hosts.client.bak` / `nini.web.hostSecrets` | **不清** |
| 用户数据 | `nini.web.entertainment.*`（玩家存档） | **不清** |
| 状态标记 | `nini.web.favorites.migrated` / `nini.web.favorites.remote` | **不清** |

判定线原文：**常驻布局 = 偏好，可开可关的浮窗位置 = 缓存。**

- **常驻布局是偏好**：`nini.web.rightWidth`（右栏宽度）、`nini.web.gitFab.v2`（git 球）
  是用户拖过一次就希望下次还这样的持久 chrome。清掉等于替用户改选择。
- **浮窗位置是缓存**：`nini.consolelog.box`、`nini.web.gitBox`、`nini.web.gitDiffBox`
  只描述「这次打开的框在哪、多大」；窗口关掉再开时按视口默认值重算，丢的只是一个 frame，
  不是数据，也不是选择。
- **名单之外一律不清**：`classifyCacheKey` 返回 `unknown` 的 key 被 `clearWebCaches` 跳过
  （`webCache.ts:198-199`）。新增 key 必须先在这张表里定类；把偏好误加进清缓存名单会被
  守卫测试直接打红（`apps/web/scripts/web-cache.test.mjs:181`，断言每个 `PREFERENCE_KEYS`
  都不在 `CACHE_LOCAL_KEYS` 里）。
- **OPFS 本地转录库不在本动作可达范围**：`nini-opfs-sahpool` / `nini-client-<account>`
  是用户离线要保留的缓存，`webCache.ts` 的模块注释明确不碰它。

`nini.web.favorites` 必须单独读：它在 `CACHE_LOCAL_KEYS` 里（`webCache.ts:83`），但
`classifyCacheKey` 在它之前先判偏好/用户数据，只有 `favoritesServerOwned === true` 时才
把它降级成 `cache`（`webCache.ts:142-147`，favorites 一行在 `:144`）。调用方传的是 `favoritesRemote`
（`components/SettingsPage.tsx:179`），而 `favoritesRemote` 为真的条件是「daemon 广告了
`favorites` 能力位，或本机记着 `nini.web.favorites.remote`」
（`lib/favoritesApi.ts:36` / `:60`；`store/useStore.ts:3916`、`:3328`、`:4261`）。

**老 daemon（没有 `favorites` 能力位）下，`nini.web.favorites` 就是收藏本体，不是副本。**
此时清掉它等于删用户收藏——这是数据事故，不是「缓存清理」。§38 的 `favorites` 能力位与
迁移标记就是为这一刻存在的，清缓存必须尊重它。

### 45.2 项目可见性：`projects.list` → `projects.select` 是**收窄**

两个能力位回答两个不同的问题：

- `projects.list`：这个 daemon **有项目行**（`GET /api/projects` 可读；`projects.ts:44`）。
- `projects.select`：这个客户端**可以决定会话的 cwd / 项目归属**（`projects.ts:56`，
  契约 §43.3）。

从 `projects.list` 到 `projects.select` 是**收窄**，不是同义词。只有 `projects.select`
才允许：

1. **渲染项目过滤/选择器**：`components/SessionFilters.tsx:124` 只在 `canSelectProject`
   为真时构造 `projectSwitcherModel`；`SessionList.tsx:396` 的 `filtersActive` 也只在
   能选时才把项目算作过滤条件。
2. **发送 `?project=`**：会话列表的 scope 在 `store/useStore.ts:2083-2090` 同时要求
   `projects.list` **和** `projects.select`；新建会话的项目值在
   `lib/projects.ts:330-343` 的 `createProjectValue` 里同样双闸门。只有 `projects.list`
   的 daemon 永远收不到 `project` 参数，列表请求保持与无项目功能时逐字节一致。
3. **在列表/详情显示项目名**：`lib/projects.ts:78-84` 的 `sessionProjectLabel` 在
   `canSelectProject` 为假时直接返回 `''`；`SessionList.tsx:522` 的 footer 项目同样是
   「没有 select 就没有名字」。

因此，**只广告 `projects.list` 的 daemon 会失去项目 UI——这是有意为之，不是回归。**
「能看列表但不能选」没有正确的 UI 语义：给一个只读列表加选择器，用户点下去只会得到
`403 projects.select`；把项目名显示出来，用户就会以为自己能按项目建会话。两个结果都比
不显示更糟。

这也是访客的默认形态：§43.3 的能力位表里 `projects.list` 默认 `allow`、
`projects.select` 默认 `deny`。访客能读到项目目录清单（如果 host 给），但没有项目
选择器、没有 `?project=`、没有项目名。

`lib/sessionCreate.ts` 只管**新建入口**的能力位（`sessions.create`，`sessionCreate.ts:1-30`），
不携带项目判断；项目轴由 `projects.createProjectValue` 单独决定。两条轴不要混。

若产品日后要改成「只看不选」（渲染列表但不允许选），这与本条的语义冲突：§43.3 已经把
`projects.list` 定义为「有行」、`projects.select` 定义为「能决定归属」。**必须先改契约**
（新增一个明确的只读展示位或改写两bit的含义），再改 UI；不能先让 UI 展示、再补契约。

### 45.3 echo 访客区是**共享区**（2026-12-13 用户拍板）

任何新评审第一次看 echo 访客区，都会把它当越权漏洞，因为现象确实是：

- **不同配对码互相可见同一个 echo 会话**：A 码连进来的访客能 `GET` B 码访客所在的
  echo 会话，能翻它的消息，能在搜索里搜到正文。

这是**有意设计，不是缺陷**。行级规则写在 `apps/nini-service/nini_service/scope.py`：

```python
# guest sees  = (session.project_id == "echo") | (session.owner_code_id == actor.code_id)
```

- `SessionScope.may_see_row()`（`scope.py:148-172`）对 `project_id == "echo"` 直接返回
  `True`（`scope.py:161`），对 `engine == "echo"` 再做一次兜底（同一行 `_is_echo_row()`，
  兼容 wire 上 `project_id` 被 `build_session` 抹成 `null` 的 echo 行）。
- 单条读取、列表过滤与事件投递都汇到这一条规则：`may_see()` 调 `may_see_row()`
  （`scope.py:197-218`），`filter()` 走 `may_see()`（`scope.py:222-232`），
  `delivers()` 也走 `may_see()`（`scope.py:321+`）。所以「共享」不是某个路由忘了过滤，
  而是唯一规则明确允许。

**若将来要改成「各自独占草稿」**，可见性规则需要加第三态：`owner_code_id` 独占 +
显式共享标记。**唯一改动点是 `SessionScope.may_see_row()`（`scope.py:148`）**——不要
在 `routes.py` 里逐路由加判断，也不要在事件过滤器里复制第二套规则；那正是 T803 之前
两处规则漂移的成因。

**文件域跟着这条可见性走（T836）。** 访客能读的磁盘范围是「echo 桶 + 自己建的会话
cwd」，其中 echo 桶（`$NINI_HOME/echo`）的开放条件就是**本规则**——作用域里存在一条可见
echo 行。反过来，**其它任何 `$NINI_HOME/**` 仍然 `403 path_escape`**，包括父目录
`$NINI_HOME` 自己（`token`、`nini.db` 在那里）。完整的四类判定与拒绝形状见 §45.4。

### 45.4 访客的文件域：`$NINI_HOME/echo` 是唯一被开放的子树（T836）

T803 把访客的文件根集收成「echo 桶 ∪ 自己会话的 cwd」，但 `FileService.is_private`
（`files.py`）把 `$NINI_HOME` 及其**全部子目录**列为永不服务——而 echo 桶正在其中。
后果是 T803 自己的自曝缺口：访客能在 echo 区**聊天**，却**读不了 echo 区的文件**。
本节把那一棵子树按「恰好一条、且必须可见」的口径开出来。

| 请求 | 访客 | 主机 |
| --- | --- | --- |
| `echo/**`（作用域里有可见 echo 行） | **200**（经 `/files/{content,raw,tree,search}`） | **403 `path_escape`** |
| `echo/**`（作用域里**没有**可见 echo 行） | **403 `path_escape`**（pre-T836 形状不变） | 同上 |
| `$NINI_HOME` 本身 / `$NINI_HOME/<其它>`（显式 `?root=` 形态） | **403 `path_escape`** | **403 `path_escape`** |
| `$NINI_HOME` 本身 / `$NINI_HOME/<其它>`（绝对 `path` / `..`，text 路由） | **403**（text 路由历史 `forbidden`，raw 为 `path_escape`；T1001 措辞精确化） | 同左 |
| `..` 或符号链接逃出 echo 桶 | **403**（text 路由历史 `forbidden`，raw 为 `path_escape`） | 同左 |
| `?session=<不在作用域的 id>` | **404 `not_found`**（§43：不确认 id 存在） | 不适用（主机全可见） |

实现口径（三处，各只做一件事）：

1. **可见性是唯一规则**：`SessionScope.sees_echo_bucket()` 问「作用域里有没有一条可见
   echo 行」，答案直接取 `may_see_row()`（`scope.py`）。路由层**不重写**
   `project_id == "echo"`，也不抄一份会话名单；没有可见 echo 行时连 `?root=` 都不接受
   echo 桶（`_guest_files_of`）。
2. **私有名单只做减法**：`FileService(private=..., private_allow=...)`
   （`files.py`）中 `private_allow` 只会把**已属于 private 的子树**重新判为可服务；
   它不新增根，也**不覆盖父目录**——`$NINI_HOME` 仍 private。`?root=` 无法把它带出
   echo 桶：候选值必须落在 `echo 桶 ∪ 自己的会话 cwd` 内。
3. **不新开路由、不新开能力位**：仍是 §41 的 `files.raw` 与 `files.read` /
   `files.write` 能力位；写仍然是 deny（访客只读）。

`sees_echo_bucket()` 只看「是否存在可见 echo 行」，因此**主机恒为 `False`**——
§41.6 的私有目录硬边界对机器主人同样成立（那正是 T836 之前的断言，回归测试在
`tests/test_guest_echo_files.py` 的 `test_host_still_cannot_read_the_private_home`）。

`?session=` 的 404 是 §43「越权等于不存在」在文件域的落地：A 码访客传**不在它作用域里**
的会话 id（主机的工作会话、别的码的非 echo 会话、subagent、不存在的 id）得到
`404 not_found`，不是 `403`——`403` 会承认这个 id 存在。**能看见的 echo 会话仍是 200**
（§45.3 的共享区口径）：共享桶里没有「别人的 echo 文件」这种东西。
**T1002 永久断言**：`test_guest_echo_files.py::test_a_guest_reads_a_file_under_another_guests_echo_session`
——访客 B 命名访客 A 的 echo 会话读 `$NINI_HOME/echo` 下的文件 → **200**（`_guest_files_of`
的可见根是整桶 `echo_root`，不是按会话子目录；2026-12-13 用户拍板的 A 选项=共享）。若将来
改成按会话隔离，必须把这条断言一起翻成 404 并在本节写明。

## 46. 访客桶属于 core store，不属于 agent（`echo`，增量，向后兼容）

### 46.1 只有一个保留的访客区 id

`echo` 是**一个保留的存储 id**，不是某个 agent 的别名：

- `ECHO_ENGINE = "echo"` 与 `ECHO_PROJECT_ID = "echo"` 定义在
  `apps/nini-service/nini_service/models.py:24-25`。
- 访客可见性的唯一判定读的是**存下来的行**：`SessionScope.may_see_row()` 对
  `project_id == "echo"` 返回 `True`（`scope.py:124-145`，`:137`），对
  `engine == "echo"` 再做一次兜底（`:139-141`，因为 wire 上的 `project_id` 会被
  `build_session` 抹成 `null`）。
- 访客区的种子只有一个：`EchoAreaSeeder.ensure()`（`echo_area.py:207-246`）在首次启用
  中继的启动时建一条 root 会话，`_find_area()`（`echo_area.py:249-286`）先按
  `project_id == "echo"` 找已有行并 adopt，marker 是
  `$NINI_HOME/echo-area.json`（`echo_area.py:76`）。已有行存在就不会再建第二条。
  T848：`creating` claim 带 `pid` + `started_at`，活着的 claim（pid 存在且未超 10 分钟）
  不会被另一个进程当崩溃残留接管；接管/收尾旧 claim 用独占的 `.lock` 串行化，并发
  `ensure()` 只落一行。
- 「一个访客区」指**一个保留的桶 id**；桶里可以有多条会话（访客各自建的 echo 会话），
  但不存在第二个保留桶名，也没有「每个 agent 一个访客区」。

### 46.2 桶不在 agent 身上：命名 agent 不能拥有自己的桶

路由会把 echo 归档从命名 agent 手里拿走，固定落到 core：

```python
# packages/nini-adapter/nini_adapter/router.py:1523
echo = agent == ECHO_ENGINE or project_marker == ECHO_ENGINE
if echo:
    core = self.registry.core_spec()
    if core is None:
        raise EchoUnsupported(...)  # 501 echo_unsupported，绝不误写成默认 agent 的行
    target = core.id
```

- `router.create_session(agent="alpha", project_marker="echo")` 会走 `echo=True` 分支，
  **目标 profile 被改成 core**，命名 agent `alpha` 不会被转发
  （只有 `agent == ECHO_ENGINE` 才把 `agent` 传给 core，`router.py:1547-1552`）。
  会话因此落在 core store 的 echo 桶里，绑定也是 core（`_claim`，`router.py:653`；
  测试 `test_the_visitor_area_is_always_created_on_core`，
  `packages/nini-adapter/tests/test_router_echo.py:220-230` 断言 binding 为 `nini`）。
  **这条路径没有「warning 之后仍落 alpha」的中间态**：命名 agent 被直接覆盖。
- 若 daemon 没有 `transport = "core"` profile，echo 归档没有 store 可落，
  `create_session` 抛 `EchoUnsupported`（501），而不是写一条访客看不见的默认 agent 行
  （`router.py:1524-1529`；测试 `test_router_echo.py:261-273`）。
- 唯一的 `log.warning` 在**非 echo** 的 `project_marker` 被交给外部 agent 时：
  外部 agent 没有 project store，marker 被丢掉，行仍是那个 agent 自己的普通会话
  （`router.py:1554-1567`；测试 `test_router_echo.py:249-259`）。这不是第二个桶，
  也不是 echo 路径。
- `echo_host()` 是「这个 runtime 能不能归档到 echo 桶」的唯一判断，种子与访客建会话的
  兜底都调它，不各写一份（`echo_area.py:114`；`echo_supported()` 在
  `router.py:924`，`routes._create_binding` 在 `routes.py:2242-2246`）。

访客建会话时两条轴是独立的：agent 轴没有 `agents.use`/Nini 时落 echo（`routes.py:2242-2246`）；
project 轴没有 `projects.select` 时 `project_marker = "echo"`（`routes.py:2138-2146`）。
两个轴都汇到同一个 core 桶，而不是「某个 agent 的私有区」。

### 46.3 这是有意的限制，不是未实现项

「只支持一个 echo 桶」是当前**有意**的设计，理由不是省事：

1. **可见性是一条存储事实**。`SessionScope` 只认 `project_id == "echo"`；如果桶挂在
   agent 上，规则就得同时知道「这个 agent 的哪个桶共享给谁」，列表、事件、检索、文件根
   都要各自复制一份判断——那正是 T803 之前两处规则漂移的老路。
2. **访客兜底必须有一个所有 agent 都写得进的公共落点**。echo 桶住 daemon 自己的
   store（`transport = "core"`），所以不论访客选了哪个 agent，都有一条可见的会话行；
   命名 agent 自己的 store 不保证访客能读。
3. **多桶先要有规则**。若将来要支持多个访客桶，**先定义「多桶的可见性规则」**
   （谁能看见哪个桶、`owner_code_id` 与共享标记如何组合、检索/事件/文件根分别落在哪），
   **再改 `SessionScope`**。不要先加桶、再补规则——规则后补时，列表、事件、收藏、文件
   往往已经各自漏了一条。

## 47. relay 一台机器只保留一个活码（`pairing`，增量，向后兼容）

### 47.1 规则：`register_code` 先吊销同机旧码

同一台机器**同一时刻只能有一张有效配对码**。每次注册新码，relay 都会先按 `machine_id`
删掉该机器已有的全部码：

- 进程内 registry：`register_code`（`apps/nini-relay/nini_relay/registry.py:316-343`）
  在写入新 `CodeEntry` 之前调用 `self._revoke_machine_codes(machine_id)`
  （注释 `# One live code per machine...`，`registry.py:329`；调用 `:330`；helper
  `:368-372` 遍历 `self._codes` 删掉同机条目）。
- Redis registry：`register_code`（`registry.py:495-531`）在 `:509` 调同名 helper
  （`:624-635`，删 `code:<digest>` 与 `mcode:<machine>` 索引）。
- File registry：`register_code`（`registry.py:725-751`）在事务里执行
  `DELETE FROM codes WHERE machine_id=?`（注释 `:741`，SQL `:742`）。

两个注册入口都走这条路径：`POST /v1/pairing/register`（`app.py:271-325`，调用
`register_code` 在 `:305`）与兼容用的 `POST /v1/pairing`（`app.py:328-361`，调用在 `:349`）。
所以**再签一张新码，会让同机的旧码立刻失效**（`resolve_code(old) → None`），不是
「两张码并存、分别给两个客户端」。

### 47.2 正确的多码/多端验证姿势

因为「活码」是单例，验证多端时不要把「同时存在多张待用码」当成前提：

1. **pair → connect → 再 pair 下一个**。
   - 先 `nini pair`（service `RelayClient.request_pair`，`apps/nini-service/nini_service/relay.py:766-800`），
     客户端连上；首个成功路由会签发该连接的 `client_token`（`app.py:612-615`）。
   - 再签下一张码。`_revoke_machine_codes` 只删**码**，不吊销已签发的 token，也不断开
     已建立的 channel（`revoke_machine_tokens` 是另一个动作，只有 `drop_machine` /
     轮换等路径才调）。所以已连上的 profile 不受影响。
2. **一张多用途码让多端接入**。service 层 `request_pair` 默认 `single_use=False`
   （`relay.py:766-773`），`POST /api/relay/pair` 的 `PairIn.single_use` 也默认 `False`
   （`routes.py:3648-3653`）；TTL 内 CLI + web + mobile 可以共用同一张码。relay 自己的
   `PairingRegister.single_use` 默认仍是 `True`（`app.py:132-139`），只有请求显式传
   `single_use:false` 才多端可用。无论哪种，**同机仍只有一张活码**。
3. **`?ct=` 重连，不重新消费码**。首次路由成功后，客户端应持久化
   `relayUrl + client_token` 并用 `WS /v1/client?ct=<client_token>` 重连
   （`app.py:533-546`，与 §22 一致）：token 路径直接路由到 machine，
   **不查、也不消费配对码**，所以一次性码保持「已消费」状态。

### 47.3 「多浏览器 profile 各持一张活码」：不支持

**不支持**「同一台机器同时保留多张待用码，让多个浏览器 profile 各自拿一张、稍后逐个连」。
新码一签发就会顶掉旧码（47.1），后连的 profile 会收到 `invalid_code`
（测试 `test_reissuing_invalidates_the_previous_code`，`apps/nini-relay/tests/test_pairing.py:45-55`；
`test_reissuing_replaces_the_previous_code`，`test_pairing_hash.py:247-258`；
`test_pairing_codes_are_single_use_and_superseded_per_machine`，
`test_registry_file.py:40-56`）。

这不是 bug，是「一台机器一个活码」的直接结果。替代做法：

- **串行**：pair → connect profile A → pair → connect profile B。A 连上后用自己的
  `client_token`，不依赖那张已被顶掉的码。
- **共用一张多用途码**：service 默认 `single_use=false`，TTL 内多个客户端用同一张码接入
  （各自拿自己的 `client_token`）。
- **重连用 `?ct=`**：不要为了重连再签一张码；token 就是为此存在的（§22）。

### 47.4 QA 自检：`RELAY HAS <code>` 怎么判

任务里用的那行自检记作：

```text
RELAY HAS <code> = False/True
```

它**不是 relay 的运行日志**，而是 QA 侧对 registry 的探测：把展示码按 §16 算成
`code_hash = base64url(sha256(utf8(canonical_code)))`，再问
`resolve_code(code_hash)`：

```python
# True  = 这张码还活着
# False = 已被同机新码顶掉 / 已被消费 / 已过期
RELAY_HAS = (await registry.resolve_code(code_hash)) is not None
```

源码依据就是 47.1 的注释与 `_revoke_machine_codes`：`registry.py:329`（内存）、
`:741`（File）。看到 `False` 时先回查「是不是同机又签过一张码」，不要把它当 relay
异常或客户端 bug。

## 48. 调用者有效策略快照（`/api/info.effective`，增量，向后兼容）

T802 / §43 定义了「访客能做什么」，但客户端拿不到**自己**的答案：

- `/api/info.capabilities` 描述的是**这个 daemon 支持哪些功能位**（daemon 能力），
  与调用者无关；
- 每码策略在 `GET /api/policy/guest`，是 **host-only**（§43.9.5 + `rpc._guest_gate`
  对 `/api/policy/**` 的先于一切的 deny），访客读不到自己；
- 于是客户端只能按契约默认值保守推断。`sessions.create` / `projects.select` 默认
  `deny`（T803）⇒ **host 真的给某张码开了 `sessions.create`，App / Web 仍显示禁用**；
  反向也成立：老 daemon 既有该功能位、又没有策略哨兵时，客户端只能「维持旧行为放行」
  ⇒ 用户点了才吃到 403。

本节只做一件事：把「**我这个调用者的有效位**」加进 `/api/info`，**不新增端点、不改变
任何现有字段的含义**。

### 48.1 形状

`GET /api/info` 新增一个**顶层** `effective` 对象（其余字段一字不动）：

```jsonc
{
  "capabilities": ["sessions", "files.tree", "guest.policy", "..."],  // 原义：daemon 功能位
  "actor_role": "member",                                            // T824，不变
  "effective": {
    "capabilities": ["sessions.list", "sessions.read", "sessions.prompt", "info.read"],
    "source": "code"                                                 // host|code|user|default
  }
}
```

- `effective.capabilities`：**能力位名**（§43.3 的 36 位之一），按矩阵顺序，**只含
  `allow`**，且（T865）**只含本 daemon 真正支持的位** —— 定义是
  **`policy ∩ daemon_capabilities`**（策略允许 且 本 daemon 支持），不是纯策略投影。
  例如 daemon 没有 `pty` 功能位时 `pty.open` 不出现、没有 `shell.background` 时
  `shell.jobs` 不出现。客户端**不再自己求交集**：`effective` 就是「我现在真的能用的位」。
- `effective.source`：本次快照**由哪一档决定**：`host` / `code` / `user` / `default`。
  语义不变（仍只描述策略档位）。
- 两个键都是必须的；`effective` 本身在老 daemon 上**不存在**（见 48.4）。

### 48.2 口径（唯一实现：`guest_policy.GuestPolicy.effective_and_source` / `.snapshot`）

1. **host = 策略全量 ∩ daemon 能力**：机器主人不受策略门禁（`is_super_admin` 对非 guest
   恒真），但 T865 的交集对 host 同样生效：`effective.capabilities` 是 §43.3 的 36 位
   **减去本 daemon 不支持的功能位**（`source = "host"`）。**授权默认值不影响 host**：
   `default` 档只描述访客。
   **条件位 → daemon 功能位**（唯一映射表，`routes.EFFECTIVE_DAEMON_GATES`；未列出的策略位
   由始终挂载的路由承载，恒为可服务）：
   `pty.open→pty`、`shell.jobs→shell.background`、`projects.list→projects.list`、
   `media.generate→media.generate`、`questions.answer→questions`、
   `agents.manage→agents.manage`、`pairing.manage→relay.pairings`、
   `restart→service.restart`、`insights.read→insights.context`、
   `imports.run→import.opencode`、`workspaces.manage→workspaces`、
   `mcp.manage→mcp`、`guest.policy→guest.policy`。功能位取自同一次 `/api/info` 的
   `capabilities` 列表（同一判定，不另写一份探测）。
2. **guest = 三档解析**（§43.9.2）：`code 覆盖 > 用户模板 > default`。
3. **`ask` 不算可用**：`rpc._guest_gate` 对 `decision != allow` 一律 403，所以
   `ask` 与 `deny` 一样**不出现在** `effective.capabilities` 里（否则客户端会渲染一个
   点了 403 的入口）。想表达「可申请」必须等 §43.9.6 的审批流落地并新增字段。
4. **`source` 的定义**：**实际贡献了至少一位的最高档**——
   - 该 `code_id` 在本档有存储行（策略只存 diff，有行即有改变）⇒ `code`；
   - 否则持有该码的用户模板有存储行 ⇒ `user`；
   - 否则 ⇒ `default`。
   它描述「这次快照主要吃哪一档」，**不是**每一位各自的来源（逐位来源不对外，避免把
   别人的策略形状暴露成指纹）。
5. **每次请求现算**：随 `handle_rpc` 已解析的 actor（`scope["state"]["actor"]`）现查三档，
   host 改码 / 改用户模板 / 改默认后**下一跳 `/api/info` 即生效，无需重连**（与 §43.1、
   §43.9.2 同一条语义）。
6. **失败关闭**：拿不到 `guest_policy` 对象时返回 `{capabilities: [], source: "default"}`，
   绝不「未知所以放行」。

### 48.3 谁可读、不泄漏什么

- **谁能读**：任何能调 `GET /api/info` 的调用者（`info.read`，默认 allow），即 host 与
  每个访客都只读得到**自己**的一份。这就是它必须挂在 `/api/info` 而不是
  `/api/policy/self` 的原因：后者要么在图里开一个 `/api/policy/**` 的例外（把「这一族
  端点对访客整体不可达」的唯一不变量打破），要么把一条隐藏规则塞进 gate。
- **不泄漏**：`effective` 只含**能力位名**与一个档位词。任何情况下都不得出现：
  其它 pairing 的 `id` / `label` / `code_id`（digest）/ 用户名，也包括调用者自己的
  `code_id`（§43.1：digest 是凭证）。响应体里出现 `code_id` 视为契约违约。
  （这是 `/api/info` 的专属约束；配对管理端点 `GET /api/relay/pairings` 同样不下发摘要，
  见 §44.3 / §49.2。）
- **不替代鉴权**：`effective` 是**提示**，不是门禁。真正的判定仍是
  `rpc._guest_gate` + `guest_policy.ROUTE_RULES`（`/api/policy/**` 与 `/api/guest/**`
  对访客仍然一律 `403 guest_forbidden / reason=host_only`，`admin` 角色的访客也一样）。
  客户端读到「有位」而实际 403 时，按 403 的 `capability` 收敛 UI，不要缓存成「允许」。

### 48.4 客户端优先级（T842 适配；服务端已保证向后兼容）

判据**只看位，不看版本**：

1. `/api/info.effective` 存在 ⇒ **以它为准**（`effective.capabilities` 是唯一真源，
   `source` 只用于诊断 / 文案）。
2. 没有 `effective`（老 daemon）⇒ 沿用现有规则：功能位 + 契约默认值推断
   （`capabilities` 里没有该功能 ⇒ 不支持；有 ⇒ 按 §43.3 默认值）。
3. 两者都没有把握 ⇒ **旧行为放行**（可点击），把 403 当运行时错误提示，而不是把入口
   永久置灰。

`capabilities` 的语义**不得**被客户端重新解释成「调用者有效位」：它仍表示 daemon 功能
位，对 host 与访客完全相同（`test_host_and_guest_get_identical_info` 锁住这一点）。

### 48.5 自检（QA 可直接抄）

```bash
# host：策略全量 ∩ 本 daemon 支持 + source=host
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4096/api/info | jq '.effective'
# → {"capabilities": [36 位]（策略全量减去本 daemon 不支持的功能位）, "source": "host"}

# 访客（经中继 /ws）：只回自己的位
# → {"capabilities": ["sessions.list", ...], "source": "user"}
```

- 给码 X 开 `sessions.create` 后，X 的 `effective.capabilities` 含该位，别的码不含；
- 改用户模板后**不重连**，下一次 `/api/info` 即反映；
- 响应体 `grep` 不到任何 `code_id` / `label` / 其它 pairing 的 `id`；
- （T865）daemon 没有 `pty` / `shell.background` 功能位时，`effective` 里也没有
  `pty.open` / `shell.jobs`（与同一响应里的 `capabilities` 一致，不再是「capabilities 摘掉、
  effective 还在」）。

## 49. 配对管理 API 与超级管理员闸门（`relay.pairings`，增量，向后兼容）

T816 / §44 给了配对码一个显示名，T824 / §43.9 把码与人搬进了库（`guest_users.codes`，
schema v15）。但**管理**一个码的动作一直缺三样东西：生成时不知道它是谁（没有 id /
出生时间）、列表里没有身份（拿不到 `code_id`，撤不掉单独一张码）、以及「谁能管」这条
线从来没写过（`/api/relay/**` 只按 `pairing.manage` 能力位，一个被授予该位的访客即可
轮换机器密钥、踢掉所有已连接客户端）。

本节补齐这三样，**不新增数据表、不改变任何现有字段的含义**：

- 生成端点**只加字段**（49.1）；
- 新增列表 / 撤销 / 全撤销三个动作，并给 `status` 补计数（49.2）；
- 写清撤销的**三层语义**（已开通道 / `?ct=` 重连 / 主动断开）与「本机不知道设备名」（49.3）；
- 六个端点的准入统一为 `is_super_admin(actor)`，错误码 `admin_required`（49.4）；
- 能力位 `relay.pairings` 与客户端的降级方式（49.5）。

> **T866 修订**：本节最初让列表按 `code_id`（sha256 摘要）命名一张码，并把该摘要作为
> `DELETE` / `PATCH` 的路径参数。这是错的 —— 50 bit 的码在 GPU 面前等于明文，摘要即凭证
> （§44.3）。列表行里已删除 `id`，路径参数改为 `pairing_id`（uuid），旧摘要路径返回 `404`。

### 49.1 生成端点：`pairing_id` / `id`（deprecated）与 `created_at`

`POST /api/relay/pair` 响应（§16 的字段一个不少）：

```jsonc
{
  "code": "AB12C-DE34F",             // 明文，见下方不变量
  "pairing_id": "<32 位小写 hex>",    // uuid，T872：与 §49.2 名册同一张码的寻址键
  "id": "1pTa2rYTWd5...",            // deprecated（T872）；= code_id = base64url(sha256(canonical_code))
  "created_at": "2026-12-13T06:09:54Z",
  "expires_at": "2026-12-13T07:09:54Z",  // 可为 null
  "relay_url": "wss://relay.example/v1/agent",
  "machine_id": "mac-1",
  "single_use": false
}
```

- `pairing_id` 是这张码的稳定 uuid（`PairingEntry.id`，`uuid4().hex`），与
  `GET /api/relay/pairings` 里同一张码的 `pairing_id` **相等** —— 客户端可以拿它直接
  `PATCH` / `DELETE` / 和名册行对账（T872）。旧版中继回落路径（`_legacy_pair`）同样返回。
- `id` 与 §43.1 的 `code_id` 是**同一个字符串**：
  `base64url(sha256(utf8(canonical_code)))`，无 padding。它**只在这一响应里**出现，因为明文码
  就在旁边 —— 这就是 §44.3 的唯一豁免。T872 起 **deprecated**：新客户端用 `pairing_id`；
  它既不接受为路径参数，也不出现在任何列表/后续响应里（§49.2）。
- `created_at` 是 ISO8601 秒精度（`…Z`），来自 `guest_users.codes[].created_at`。
- **不变量（T799 的硬约束，三条都有测试）**：
  1. 明文配对码**只在这一个响应里出现**：既不落库（库里只有 `code_id` 摘要），也不写
     日志，也不进事件流；
  2. 中继只收到摘要（`code_hash`），明文从不上线；
  3. 此后的任何响应（`/api/relay/pairings` / `/api/relay/status` / `/api/info`）都不含明文。

### 49.2 列表 / 撤销 / 全撤销

#### `GET /api/relay/pairings`

```jsonc
{
  "enabled": true,                       // relay 是否配置启用
  "connected": true,                     // 当前是否连着中继
  "relay_url": "wss://relay.example/v1/agent",
  "machine_id": "mac-1",
  "paired_clients": 2,                   // 当前打开的 channel 数
  "pairings": [
    { "pairing_id": "<uuid>", "label": "iPhone",
      "created_at": "...", "expires_at": null, "revoked_at": null,
      "user_id": "<guest_users.id>", "user_name": "Jerry",
      "connected": 1, "connections": 3, "last_active_at": "..." }
  ],
  "capability": { "device_names": false }
}
```

> **T908（服务端非敏感元数据）**：行新增 `connected`（该码当前打开的通道数）、
> `connections`（本次 daemon 启动以来累计连接次数）、`last_active_at`（最近活动时间；
> 无则 `null`）。只在内存里统计（重启归零）；`e2e=off` 的明文通道没有 digest，无法
> 归属到码，不计入。三者都不含凭证/设备指纹/IP/码摘要，是撤销确认弹窗可核对的辅助信息；
> 客户端撤销弹窗文案仍归 web/mobile（不在 T1247 的 service 边界内）。

- **顺序**：未撤销按 `expires_at` 升序（`null` 永不过期的排在这些之后），**已撤销排在其后**
  （已撤销组内同样按到期升序）。顺序是一份契约，不是一个实现的副作用。
- **`revoked_at` 不为空的行仍然出现**：撤销是时间戳，不是删除；历史与归因都靠这一行。
- **`enabled=false` / `connected=false` 仍是 `200`**：relay 关掉或掉线是**状态**，不是错误。
  `503` 会让客户端把「这台机器现在不能配对」渲染成「没有配对」，那是两件事。
- **一行只按 `pairing_id`（uuid）命名一张码**（T866）：`DELETE` / `PATCH` 的路径参数、
  `participants[].id`、消息作者快照指向的都是这个 uuid。**没有 `id` 字段，没有摘要别名。**
- **不返回任何凭证或可反推凭证的东西**：行里只有 uuid、主机自己打的 `label`、秒级时间戳、
  `user_id` / `user_name`；信封里的 `machine_id` 是本机身份（§44.3），不是凭证。
  响应体里不出现明文码、`code_sha256` / `sha256`、`client_token_hash`。
  这不是风格问题：配对码只有 50 bit，sha256 的摘要对 GPU 是数小时可枚举的空间，
  下发摘要等于下发明文码（§44.3 有完整推导）。

#### `DELETE /api/relay/pairings/{pairing_id}`

- 写 `revoked_at`，返回 `{"revoked": true, "pairing": {…该行…}}`。
- **幂等**：同一张码再撤一次仍返回 `revoked: true`，且 `revoked_at` **保持第一次的值**
  （「凭证什么时候死的」是历史，不是最近一次调用时间）。
- **`pairing_id` 形如 32 位小写 hex（`uuid4().hex`）**；不是这个形状的路径（包括旧摘要
  `base64url(sha256(code))`）一律 **`404`** —— 不留兼容口，因为兼容口就是泄漏面（T866）。
- **形状正确但不存在**：`200 {"revoked": false, "pairing_id": "<原样回显>"}`，**不报 404**。
  「这张码已经没有用了」这句话在它从来没存在过时同样成立。

#### `POST /api/relay/pairings/revoke-all`

- 一次事务内撤销**所有用户的所有码**，返回 `{"revoked": <本次撤掉的张数>, "pairings": [...]}`。
- 重复调用返回 `{"revoked": 0, "pairings": []}`：已经死掉的码不再记一次死亡时间。

#### `GET /api/relay/status`

- 增量字段 `pairings`：**当前可用**的码张数（启用用户 + 未撤销 + 未过期 + 本机 `machine_id`）。
  已撤销的码是历史，不计入。

### 49.3 语义：撤销按「三层」生效；本机不知道设备名

这一节的每一条都不是实现细节，是客户端文案与产品承诺的依据。

> **T875 修订（用户已拍板「接受真实语义」，不改代码行为）**：本节原文第 2 条把两层混成了
> 一句话 ——「`?ct=` 重连时中继直接路由到本机，**不查、也不消费配对码**」。那半句只对
> **中继**成立（T870 用真 `nini_relay` 进程验过：撤销后 `?ct=` 仍被 `route`），
> **对 service 不成立**：每个新 channel（`?ct=` 重连就是一个新 channel）都要过 §17 握手，
> 而撤销的码已经不在 `PairingStore.digests()` 里，于是重连被 `e2e_failed` 打回。
> 原样实现那条文案，用户会先看到「已连上」再被打回，且文案里找不到原因。下面是**可执行**
> 的三层语义：每层写清**谁负责**、**失败时客户端看到什么**、**钉这条的测试**。

**适用前提与可观测信号（T904，contract §49.3）**：「拒绝」只在 §17 开启时存在
（`NINI_E2E != off`，`config.py:192-193`）。`e2e=off` 时 service 不做握手，`?ct=` 重连在
撤销后仍然成功 —— 那不是承诺，是「关掉加密就没有 §17 语义」的直接结果；生产默认开启，
客户端文案按**开启**写。为了让这种「安全操作静默失效」不再不可见：
- 启动时向 stderr 打印醒目警告（`__main__.e2e_warning()`：明说「撤销只删码记录、已配对设备
  仍可重连」）；
- `GET /api/info.e2e` 暴露当前模式（`"required"` / `"off"`），客户端在配对管理区据此显示
  「当前未启用端到端加密，撤销仅删除码记录，已配对设备不会被阻断」；`e2e=off` 下撤销接口
  本身仍返回 200 并只删码记录（不改成 409，开发期可用性保留）。

| 层 | 场景 | 谁负责 | 结果 | 客户端看到什么 |
|---|---|---|---|---|
| 1 | 已经打开、正在用的通道 | service（**不动作**） | 不受影响，继续可用 | 无变化 |
| 2 | 断线后用 `?ct=` 重连 | relay **放行** + service **拒绝** | **失败，必须重新配对** | `e2e_failed` 帧 + 断开 |
| 3 | 要立刻断开一台/所有 | service `rotate-key` → relay §19 | 全部 token 与通道失效 | 旧 token `4405` / 断开 |

1. **层 1：已经打开的通道不踢。** 撤销只写 `revoked_at`（`pairing_store.py:797-817`，
   注释原文：*the code immediately leaves `digests` (so no new handshake succeeds)*），
   不看 `relay.channels`，也不给中继发 `t:close`。已建立的会话用它握手时拿到的密钥继续跑，
   `SecureChannel` 之后只做 AEAD，不再回头查码。**谁负责**：service，而它**没有**那条连接的
   关闭句柄（中继签发的 token 只有中继认识），也不尝试去关。
   测试：`test_layer1_an_open_channel_keeps_answering_after_its_code_is_revoked`。

2. **层 2：断线后 `?ct=` 重连失败 → 必须重新配对。** 两个半场各有一句话：
   - **relay 半场：放行。** `?ct=` 只校验 token（`nini_relay/app.py:533-546`），不查、也不
     消费配对码；撤销码**不吊销已签发的 token**（`_revoke_machine_codes` 只删码），所以中继
     照样 `route` 到本机并开一个新 channel（T870 实测 `ch_000002` → `ch_000003`）。
   - **service 半场：拒绝。** 每个新 channel 都跑 `server_handshake(channel,
     code_digests())`（`relay.py:686-700`；`code_digests()` = `PairingStore.digests()`，
     `relay.py:560-561` / `pairing_store.py:587-603`）。客户端密钥是
     HKDF(`shared || sha256(canonical_code)`)（`e2e.py:92-95`），`client_token` **不参与**；
     重连变不出新密钥，永远匹配不到活码 → `e2e_failed`（`e2e.py:255-266`）。
   - **客户端看到什么**（顺序是契约）：先 `e2e.hello`，再
     `{"t":"error","code":"e2e_failed","message":"client proof does not match any live pairing code"}`，
     随后 service 发 `t:close` 给中继，中继以 **1000** 关闭客户端 socket
     （`nini_relay/app.py:731-745`）。SDK 把它当**致命**错误并提示「请重新配对」，不自动重连
     （`packages/nini-sdk-ts/src/relay-transport.ts:894-900`）。
   - **文案规则**：可以说「这台设备下次连上时需要重新配对」，**不许**说「撤销后已连接的设备
     不受影响」然后让重连静默死掉；也不许把 `e2e_failed` 渲染成网络错误。
   - **为什么这不是特例分支**：中继的 `t:open` 只带 `{"t":"open","ch":…}`（`app.py:626`），
     没有码、没有 token、没有「这是重连」的标记 —— service **无法**（也不需要）区分，规则只有
     一条。测试：`test_layer2_a_ct_reconnect_after_the_revoke_is_refused_with_e2e_failed`、
     `test_layer2_the_service_applies_one_rule_to_reconnects_and_fresh_connects`、
     `test_layer2_another_live_code_does_not_rescue_a_revoked_one`。
   - **§22 与 §47.2 第 3 条里的「不消费 / 不要求码仍有效」说的是中继的路由决定**，
     端到端结论以本节层 2 为准；那两节不是「重连一定能连上」的承诺。

3. **层 3：要主动断开，只有 `POST /api/relay/rotate-key`（§19）。** 它换掉机器密钥、
   通知中继并重拨：`rotate_key()` → `reconnect()` → `stop()` → `_close_channels("shutdown")`
   （`relay.py:863-894`），旧链路（含所有 token）随之失效。**本版没有单通道
   `channels/{ch}/close` 这类端点**：`/api/relay/*` 只有 pair / rotate-key / status /
   pairings / revoke-all（`routes.py:3759-3935`）。所以「断开这一台」在客户端只能翻译成
   「撤销这张码（它**下次**连上时失效）」或「轮换密钥（**现在**失效）」，
   界面上「撤销单个」和「断开所有」是两个动作，文案不得混用。
   测试：`test_layer3_rotate_key_is_what_drops_every_channel`。

4. **撤销 ≠ 踢人 ≠ 吊销 token**：三个动作三种范围 —— 撤销码 = 这张码不能再用于任何新握手
   （`?ct=` 重连时的 service 握手也算）；`rotate-key` = 换机器密钥重拨，token 与 channel
   一起死；中继吊销单个 token = `4405`（`nini_relay/protocol.py:87`）。**本版没有任何动作能
   在「不换机器密钥」的前提下断开某台已连接的设备**，实现里没有这个原语
   （`routes.py:3897-3901` 的 docstring 是同一句话），客户端不许渲染成有。
   T799 的 `test_a_revoked_code_cannot_open_a_new_channel_but_does_not_kill_an_open_one`
   覆盖层 1 与层 2 的「新握手」半边；`?ct=` 那一半由本节的
   `apps/nini-service/tests/test_revoke_reconnect.py` 补齐。

5. **本机不知道每个码是哪台设备用的**：中继签发的 token 是不透明的，握手只证明「持有某个
   码的摘要」，不告诉本机型号、平台或客户端名。因此列表里**没有**「设备名」字段，
   只有主机自己填的 `label`；`capability.device_names: false` 就是告诉客户端
   「不要去找设备名，也不要用猜的填一个」。**不许编。**

### 49.4 超级管理员闸门：`admin_required`

下列端点的准入是 **`guest_policy.is_super_admin(actor) == True`**，且这是**唯一**判据
（唯一实现来自 T824 / §43.9.6，路由不得各自判 `actor["kind"] == "host"`）：

```
POST   /api/relay/pair
GET    /api/relay/pairings
PATCH  /api/relay/pairings/{pairing_id}
DELETE /api/relay/pairings/{pairing_id}
POST   /api/relay/pairings/revoke-all
POST   /api/relay/rotate-key
```

> **T867 修订**：`PATCH /api/relay/pairings/{pairing_id}`（改名）此前漏在本清单外 ——
> 一个被授予 `pairing.manage` 的 `member` 能改别人码的 `label`。`label` 是「这张码是谁」
> 的**唯一人类可读标识**（§49.3.4 没有设备名），改它等于把访客 A 指向成「访客 B」，
> 后续审计与撤销都会认错人。因此它与另外五个端点同规则：`is_super_admin(actor)`
> 是唯一判据，失败同为 `403 admin_required`。

- `is_super_admin`：**主机恒真**；访客当且仅当其码所属用户在 `guest_users.role` 上写着
  `admin` 时为真。
- 拒绝形状（REST 与 RPC 同码）：

```jsonc
// HTTP 403
{"code": "admin_required", "message": "only the host or an admin guest may manage pairings",
 "capability": null, "reason": "admin_required"}
// rpc.result
{"type":"rpc.result","id":"…","status":403,
 "body":{"code":"admin_required","capability":null,"reason":"admin_required","message":"只有主机或管理员可以管理配对"}}
```

#### 唯一真源与 status 白名单（T896 / T897）

- **一张表**：`guest_policy.ADMIN_ONLY_RULES` 是配对管理准入的唯一真源。RPC 层
  （`rpc._guest_gate`）先判角色；REST 层由 `routes.router` 的路由级依赖
  `_pairing_admin_gate` 读**同一张表**再判，不再在 8 个 handler 里各自硬编码调用。
  启动时 `guest_policy.check_admin_rule_coverage(api_router.routes)` 校验每个
  `/api/relay/*` 路由都在表内（唯一豁免 `GET /api/relay/status`），漏登记 → 启动失败（T897）。
- **`GET /api/relay/status` 字段白名单**：响应 key 集合恰为
  `{enabled, connected, relay_url, machine_id, paired_clients, pairings, source, default_url}`
  （T896，`test_t1252_service_security.py` 断言精确相等）；新增任何能指认人的字段
  （`user_name`/`label` 等）必须同步改测试并重新评估是否要 `admin_required`。

#### `admin_required` 与 `host_only` 的区别（契约原文，勿混用）

> **`host_only`** = 只有本机主人可用：没有任何角色能把它放宽（例：`/api/policy/**`、
> `/api/guest/**`，它们改的是授权本身，一个能改自己权限的访客等于一步提权）。
> **`admin_required`** = 本机主人 **或** `role == 'admin'` 的访客可用：判据是**角色**，
> 不是路径，因此满足条件的访客**能通过**。
> 客户端读到 `host_only` 可以把入口永久隐藏；读到 `admin_required` 只能说「需要管理员」，
> 对 host / admin 仍然照常渲染。

（`rpc.py` 里对 `/api/policy/**` 的「按路径一刀切」**不是**本节的实现：那条规则对
所有访客都 deny，与角色无关，也不能回答「谁是 admin」。）

#### 降级立刻生效

`resolve_actor` **每次调用**都从 `guest_users` 现读角色（不缓存、不按连接缓存），并随
`handle_rpc` 的每一帧重新解析；REST 门禁在路由里再解析一次。因此：

- 用户被降级（`admin` → `member`）后，**已连接**的会话**下一次** `/api/relay/*` 即 `403
  admin_required`，不需要重连、不需要等 token 过期；
- 晋升同样立刻生效（对称）；
- 被 `enabled=false` 的用户或已撤销的码，角色一律按 `member` 处理（fail closed，§43.9.3）。

### 49.5 能力位与客户端降级

- `/api/info.capabilities` 新增 `relay.pairings`（daemon 功能位，对所有调用者相同）。
- **客户端判定顺序**：有 `relay.pairings` **且** `/api/info.actor_role ∈ {host, admin}`
  ⇒ 渲染配对管理入口；否则**整段不渲染**（不要渲染成禁用按钮，也不要显示空列表）。
- 老 daemon（无 `relay.pairings`）：不渲染。老的 `POST /api/relay/pair` 也**没有**本节的
  闸门，把入口渲染出来会让一个 `member` 直接轮换机器密钥。
- 已经有 `relay` / `relay.rotate_key` 位的客户端**不能**据此推断本节存在：那两个位在
  T799 之前就有了，且当时的 `rotate-key` 只受 `pairing.manage` 管。

### 49.6 自检（QA 可直接抄）

```bash
# 1) 生成：id 必须是 code 的 sha256 摘要，且有 created_at
body=$(curl -s -X POST -H "Authorization: Bearer $TOKEN" -d '{}' \
  http://127.0.0.1:4096/api/relay/pair)
echo "$body" | jq '{id, created_at, code}'
python - <<'PY' "$body"
import sys, json
from nini_service.pairing import pairing_code_hash
b = json.loads(sys.argv[1]); assert b["id"] == pairing_code_hash(b["code"].replace("-",""))
PY
# 2) 库里只有摘要、没有明文（把码换成上一步的 code）
sqlite3 ~/.nini/nini.db "select codes from guest_users" | grep -v 'AB12CDE34F'

# 3) 列表：关掉 relay 也是 200
NINI_RELAY_ENABLED=0 nini-service & sleep 1
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4096/api/relay/pairings | jq '{enabled,connected,capability}'

# 3b) T866：列表里没有任何一张已发码的摘要（用上一步 pair 的 code 现算）
python - <<'PY' "$body" "$(curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4096/api/relay/pairings)"
import sys, json
from nini_service.pairing import pairing_code_hash
pair, roster = json.loads(sys.argv[1]), sys.argv[2]
assert pairing_code_hash(pair["code"].replace("-", "")) not in roster
PY

# 4) 撤销幂等（PAIRING_ID 取列表行的 pairing_id，不是摘要）
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4096/api/relay/pairings/$PAIRING_ID | jq .revoked
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4096/api/relay/pairings/0123456789abcdef0123456789abcdef | jq .revoked  # false
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE -H "Authorization: Bearer $TOKEN" \
  http://127.0.0.1:4096/api/relay/pairings/$(python -c "from nini_service.pairing import pairing_code_hash;print(pairing_code_hash('AB12CDE34F'))")  # 404
```

- `member` 访客调上面任一写动作 → `403 admin_required`；
- 把某个访客的用户 `role` 改成 `admin` → **不重连**，下一次即 200；
- 把它改回 `member` → **不重连**，下一次即 403。

### 49.7 通道清单与单通道断开（T1247 追加 / T905 B 服务端部分）

T805 的访客权限 UI 需要「谁当前在线」的空态与「断开」动作；此前只有整机 `rotate-key`。
新增两个路由，均与 §49 的配对管理同级：**host 或 admin 角色**（`ADMIN_ONLY_RULES` 含
`GET /api/relay/channels` 与 `POST /api/relay/channels/{ch}/close`；`member` 访客
`403 admin_required`，其他访客先被 `/api/relay/.*` 的 `pairing.manage` 拒绝）。

#### `GET /api/relay/channels`

```jsonc
{
  "items": [
    { "channel": "ch_abc123",     // 不透明通道 id（close 用）
      "prefix": "ch_abc",         // 展示用前缀
      "created_at": "...",        // 建立时间
      "last_activity_at": "...",  // 最近活动（收到/发出帧）
      "idle_ms": 1234, "closed": false }
  ],
  "paired_clients": 1, "enabled": true, "connected": true
}
```

- 不含 `code_id`/digest/设备名/IP/码；通道 id 是中继分配的不透明句柄，不是凭证。

#### `POST /api/relay/channels/{ch}/close`

- 只断开**这一条**通道：服务端取消该虚拟 `/ws` 会话，并向 relay 发送
  `{"t":"close","ch":<ch>}`；其它设备与其他通道不受影响（对比 `rotate-key` 踢掉所有设备）。
  两条关闭路径（`_serve` 的 finally / `_close_channel_local`）统一为「先停任务再清表」，
  且传输层对已 `shutdown` 的通道拒发帧（T1205：`RelayChannel.send_payload` 抛错，不再往已
  关闭的通道写 payload）。
- 返回 `{"ok": true, "channel": "<ch>", "closed": <关闭前是否存在>}`；对不存在/已断开的
  `ch` 幂等 `200` + `closed:false`（与 §49.2 的撤销幂等同口径）。
- 这不是撤销配对码（§49.3 层 2）：该码仍可重新配对；要禁止重连请同时撤销/吊销该码。

### 49.8 策略变更审计（T1247 追加 / T805 缺口 2）

`PUT /api/policy/guest`（默认层 / approval / 一次多码）与 `PUT /api/policy/guest/{entry_id}`
每次成功写入都向既有内存审计环追加一条 `guest.policy.updated`：

```jsonc
{ "type": "guest.policy.updated", "at": "...",
  "who": "host",                       // 改动人（当前策略 API 仅 host 可写）
  "action": "update_guest_policy" | "update_code_policy",
  "target": {"kind": "default"} | {"kind": "code", "entry_id": "..."},
  "before": {...}, "after": {...} }    // 深拷贝的策略快照（default/codes/approval 或该码覆盖）
```

读取接口：`GET /api/policy/guest/audit?limit=50`（host-only）→
`{"items": [...], "total": n}`，返回环中 `type` 以 `guest.policy.` 开头的条目（含 T1218 的
迁移授予），按时间顺序（新条目在后）。条目只含能力位/approval/时间，不含请求体、明文码或
摘要；能力位不合法导致的 422 不写审计。

## 50. 媒体生成后端（`media.generate` / `/api/media/*`，增量，向后兼容）

创作管线（`packages/nini-creative`）在 T795 已经定了「生成什么」：封面、分镜、播客片段、
成片。本节补上「**由本机哪个进程真的生成**」——一个 kind 一个文件，生成器是本机的
argv 数组，产出落回工作区，客户端用 `files.raw`（§41）预览字节。

三条不变量：

1. **永不经过 shell**：生成器是 argv 数组，`create_subprocess_exec` 直接 exec；没有
   `shell=True`、没有 `sh -c`、没有 shlex。占位符只有五个
   （`{prompt}` / `{out}` / `{duration}` / `{size}` / `{seed}`），每个替换值都**保持为
   一个 argv 元素**——prompt 里的 `; rm -rf /`、`$(whoami)`、反引号、换行原样到达子进程。
2. **一个 job 产出一个文件**：批量属于上层编排（`media-plan` 逐个提交），用户可以随时
   `DELETE` 杀掉一个 job。一个 job 内不循环生成 N 张。
3. **不报钱**：任何响应 / 事件 / 日志 / 文案里只有**次数 / 墙钟时长 / 字节数**，没有金额
   （与 token 口径同一条红线）。

### 50.1 形状

```
GET    /api/media/generators        → {items:[row], config_path, error}
POST   /api/media/jobs              body {...} → {job_id, status}
GET    /api/media/jobs?session=     → {items:[job]}
GET    /api/media/jobs/{id}         → job
DELETE /api/media/jobs/{id}         → job（已取消 / 已结束时的幂等读）
```

`row`：

```jsonc
{
  "id": "arkcli-image",
  "kind": "image",                  // image | audio | video | music
  "label": "arkcli（方舟图像生成）",
  "available": false,
  "reason": "未配置 arkcli 图像资源（先 arkcli auth login volc-sso，再 …）",  // null = 可用
  "argv_template": ["{arkcli}", "+gen", "{prompt}", "…"],
  "output_ext": ".png",
  "timeout": 180
}
```

`items` 而不是裸数组：`apps/mobile/src/creation/transport.ts` 已经按 `items` 读，且
`config_path` / `error` 需要一个对象承载。

`POST /api/media/jobs` body：

```jsonc
{
  "kind": "image",
  "work": "book-slug",              // 可选；相对 out 挂在 <workspace>/nini-works/<work>/
  "prompt": "…",                    // 必填，非空，≤ 20000 字符
  "out": "assets/cover.png",        // 必填；相对 work 目录，或绝对路径（须在 root 集内）
  "params": {"duration": 5, "size": "1024x1024", "seed": 0},
  "inputs": ["assets/panel-01.png", "assets/panel-02.png"],  // 可选；见下
  "session": "ses_…"                // 可选；GET /api/media/jobs?session= 用它过滤
}
```

- `params.duration` 接受数字（整数或小数秒，`0 < d ≤ 3600`；T885 起以对上 media-plan 的
  `6.5` 等值）。
- `inputs`（T885）：按顺序的输入文件路径（每个都要在 root 集内，否则 `403
  path_escape`）。`ffmpeg-video`（`compose: "slideshow"`）把它当分镜图：每张图按自己的
  时长 `-loop 1 -t <d> -i` 进入 `concat` 滤镜，输出一个 mp4（硬切、`params.size` 缩放
  补边、h264/yuv420p、帧率 30）。每格时长取值顺序：`params.durations`（与 `inputs`
  等长，否则 `400 invalid_inputs`）→ prompt 里的 media-plan 行
  `1. assets/panel-01.png —— 2s` → 按 `params.duration` 均分。可选字幕：`params.subtitle`
  或 prompt 行 `字幕烧入：assets/episode.srt`，作为 `mov_text` 软字幕轨（`-map N:s
  -c:s mov_text`）封进 mp4（本机 ffmpeg 无 libass `subtitles` 滤镜，不烧入画面）；文件
  不存在 `400 invalid_inputs`。没有 `inputs` 时仍用 `argv_template` 的测试图案。

`job`：`job_id` / `kind` / `work` / `out`（**原样回显调用者的键**）/ `path`（解析后的
绝对真实路径）/ `session` / `status` / `exit_code` / `duration_ms` / `bytes` /
`error` / `error_code` / `http_status` / `started_at` / `finished_at`。

`status` 四态加一个终态：`queued` → `running` → `done` | `failed`，被取消的是
`cancelled`（`error_code="cancelled"`）。

### 50.2 生成器注册与探测（`~/.nini/generators.json`）

缺失时由 daemon 用内置模板写出（`0600`）；已存在但读不动时**不覆盖**，而是
`GET /api/media/generators` 回 `items: []` + `error`，`POST` 回 `400 generator_missing`
并带上配置路径。行字段：`id` / `kind` / `label` / `enabled` / `reason` / `requires`
（二进制名数组）/ `out_mode`（`file` | `dir`）/ `output_ext` / `timeout` /
`argv_template`。

探测结果是**缓存**的（`/api/info` 与 `/api/media/generators` 同一份），`available` 的判据：

| kind | 内置行 | 可用条件 |
| --- | --- | --- |
| image | `arkcli-image` | `arkcli` 存在 **且** `arkcli auth status` 有 API Key **且** profile 解析到图像资源（platform 类型） |
| audio | `say-speech` | `/usr/bin/say` + `ffmpeg` |
| video | `ffmpeg-video` | `ffmpeg` + `ffprobe`（有 `inputs` 时按分镜图 + 每格时长 + 可选字幕合成；无 `inputs` 时仍是合成测试图案，label 写明） |
| music | `music-local` | `enabled:false` + reason「需要配置音乐生成器」——**不许假装有** |

- `arkcli --version` 通过**不是**可用性证据：凭证与默认图像资源都要真的读到，否则
  `available:false` + 可执行的修复文案（`arkcli auth login volc-sso` /
  `arkcli profile set-default --modality image <ep-id>`）。
- 探测只读本机状态，启动时一次（`asyncio.to_thread`，不阻塞事件循环）；结果缓存，
  每个请求不再跑子进程。
- `out_mode:"dir"`：`arkcli --save-to` 是一个**目录**，daemon 在 `out` 旁的私有 staging
  目录里运行它，结束后把唯一产物搬到 `out`（staging 会被删除）。

### 50.3 安全边界（每一条都有测试）

1. **argv 注入**：prompt 带 `; rm -rf /` / `$(whoami)` / 反引号 / 换行 → 子进程
   `sys.argv` 与之**逐字节一致**，且元素个数不变（`test_media_api.py::
   test_prompt_metacharacters_reach_the_child_byte_identical`）。
2. **不能是 shell**：`argv_template[0]` 是 `sh`/`bash`/`zsh`/`dash` 的行直接
   `available:false`；运行时渲染器再拒一次。
3. **越界 `out`**：`out` 必须 resolve 在 workspace ∪ `projects.path`（§R2.1 同一 root
   集）内，越界 `403 path_escape`（`..` 与符号链接都先 realpath）。
4. **扩展名**：`image: .png/.jpg/.webp`、`audio: .m4a/.mp3/.wav`、`video: .mp4`、
   `music: .m4a/.mp3`，不符 `400 bad_extension`（带 `allowed`）。
5. **单文件上限**：image 20 MiB / audio 100 MiB / video 500 MiB / music 100 MiB；超限
   **删除文件**并把 job 标 `failed`，`error_code:"file_too_large"`、`http_status:413`。
   异步 job 不把 413 当成 POST 的状态码，`http_status` 是给客户端读的「本该是 413」。
6. **超时杀进程组**：默认 image 180 s / audio 300 s / video 900 s（行可覆盖）；
   超时 `killpg(SIGTERM)`，2 s 后 `SIGKILL`，job `failed` + `error_code:"timeout"`。
7. **并发上限 2**：同时最多两个生成器在跑，其余 `queued`（FIFO），**排队而不是打满机器**。
8. **取消**：`DELETE` 对 `running` 杀进程组、对 `queued` 直接终结；都回 200 + 终态；
   对已结束的 job 是幂等读。

### 50.4 事件

`media.job.started`（进程真正起来、`status:"running"`）与 `media.job.finished`
（终态）挂在 job 的 `session` 上，payload 固定带：

```jsonc
{"job_id":"mj_…","kind":"image","out":"assets/cover.png","path":"/abs/…","session":null,
 "status":"done","exit_code":0,"duration_ms":1234,"bytes":4567}
```

失败时追加 `error` / `error_code` / `http_status`。`queued` 阶段不发事件；排队时被
`DELETE` 的 job 只有一条 `media.job.finished`（`status:"cancelled"`）。

### 50.5 能力位与降级

- **`media.generate`**：`/api/info.capabilities` 里**只有在至少一个生成器可用时才出现**
  （本机通常来自 `say`/`ffmpeg`，`arkcli` 要看凭证 + 图像资源）。没有任何可用生成器时
  位不出现，客户端显示「未配置生成器」，不转圈、不画假进度。
- 客户端必须只看位：没有位就不请求；有位但 `POST` 回 `400 generator_missing` 时展示
  `message`（里面带 `generators.json` 路径），不要重试循环。
- 历史笔误：`apps/mobile/src/creation/transport.ts` 用 `media.jobs` 作为闸门（§11.3 的
  旧名）。本节口径只有 `media.generate`；该文件不在 T794 的改动范围内，客户端兼容由
  后续卡片处理，**服务端不会为它多报一个位**。
- 既有的访客路由规则不变：`* /api/media/*` → `media.generate`（§43.3），访客没有该位
  一律 `403`。

### 50.6 成本口径

`bytes` 是磁盘上的真实大小，`duration_ms` 是墙钟时间；`meta.media` 不写 `tokens`，响应 /
事件 / 日志里不出现金额。`arkcli` 是按量计费的外部调用，所以它可用与否**必须**由探测
决定，而不是「装了 CLI 就报可用」。

### 50.7 自检

```bash
TOKEN=$(cat ~/.nini/token)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4096/api/media/generators | jq '.items[] | {id, kind, available, reason}'
# → audio/video available:true；image 取决于 arkcli 凭证 + 图像资源；music available:false

curl -s -H "Authorization: Bearer $TOKEN" -X POST http://127.0.0.1:4096/api/media/jobs \
  -d '{"kind":"audio","work":"demo","prompt":"你好。","out":"assets/seg-01.m4a"}' | jq .
# → {"job_id":"mj_…","status":"queued"}；轮询 GET /api/media/jobs/<id> 到 done，bytes>0

curl -s -H "Authorization: Bearer $TOKEN" -X POST http://127.0.0.1:4096/api/media/jobs \
  -d '{"kind":"image","prompt":"x","out":"../../etc/passwd.png"}' | jq .code
# → "path_escape"（403）
```

- 没有任何可用生成器时 `POST` → `400 generator_missing`，body 带 `config_path`；
- prompt 里塞 `; touch /tmp/pwned` 后 `/tmp/pwned` **不存在**，子进程 argv 原样；
- 超大产物被删（`file_too_large`，`http_status:413`），目录里不留残留文件。

---

## 51. agent 目录、`?agent=` 与创建绑定同一条口径（增量，向后兼容）

T1034 定下的一句话：**「目录里有的，过滤一定认」；用户要哪个就是哪个，要不到就明确报错。**

> **T1049**：这句口径覆盖**两个写入口**——`POST /api/sessions` 的创建绑定与
> `PATCH /api/sessions/{id}` 的改绑。改绑复用同一个判定函数、同一个错误码，
> 见 51.2 的第三列。

### 51.1 唯一目录：`GET /api/agents`

`GET /api/agents`（`{"default": <id>, "items": [{id, name, transport, builtin, default, ...}]}`）
是**唯一**的 agent 目录。服务端所有「这个 id 算不算 agent」的判定都读同一份实现
（`_agent_catalogue`）：`?agent=` 过滤、`POST /api/sessions {agent}`、
`PATCH /api/sessions/{id} {agent}`、`GET /api/agents/{id}/sessions`。
目录与判定**不可能**各说一套 —— 只改目录不改过滤（或反之）会让客户端默认过滤落到
core 之后把单 agent 列表清空（T840 的教训）。

目录内容按运行时形状决定（不变）：

| 形状 | `runtime` | `agents.multi` | 目录 `items` |
| --- | --- | --- | --- |
| 内建引擎（`nini_core` / stub） | `nini_core` / `stub` | 否 | `[nini]` |
| 单 adapter（裸 `[runtime] command`） | `adapter` | 否 | `[nini]`（adapter 自己的 id 见 51.3） |
| 单 adapter 声明 `agents.multi` | `adapter` | **否**（`/api/info.agents` 只有 router 发布） | `[nini, <agent 自己的行>]` |
| router（`[[runtime.agents]]` 多个） | `adapter` | 是 | 配置里的每个 profile（`nini` 恒在） |

> `nini` 行是 T812 的「主引擎」行：单 adapter 部署下它**不是**「本 daemon 的默认引擎」
> 的别名，而是「内建 core 引擎」这个**引擎本身**。没有 core store 的 daemon 上它不可服务
> （见 51.2 第三行），这是 T1034 推翻的旧语义（旧实现把 `agent:"nini"` 静默当成默认引擎）。

> **T1106 补充：内置行的 id 来自 core profile，不是写死的 `nini`。** 当 router 的 core
> profile 配成别的 id（例如 `id = "core"` + `transport = "core"`）时，目录里的内置行
> 必须是 `core_spec().id`（`core`），而不是再硬插一行永远绑不上的 `nini`
> （`422 agent_not_available`）。`_builtin_agent_ids` 与 `_ensure_builtin_agent` 读同一处
> `core_spec()`；只有没有 core profile 的 runtime 才用常量 `nini`。目录里每个列出的 id
> 都由 `POST /api/sessions {"agent": id}` 在可服务时 `201` 接受。

### 51.2 判定表（三个判定 × 三个入口）

「**可服务**」= 这个 daemon 真能把它绑定成会话：router 的每个 profile；单 adapter 的
`agent_id`（旧配置是 `"default"`）；内建运行时（core/stub）的 `nini`。

| 请求里的 id | `GET /api/sessions?agent=<id>` | `POST /api/sessions {"agent": "<id>"}` | `PATCH /api/sessions/{id} {"agent": "<id>"}` |
| --- | --- | --- | --- |
| 可服务 | `200` + **该 agent 的真实集合**（`items` 与 `pinned` 同过滤） | `201` + 该 agent 的会话 | `200` + 行改成该 agent；运行时**没有** `bind_session_agent` 时 `501 agent_switch_unsupported`（「这个 daemon 不支持改绑」） |
| 不可服务但目录里有 | `200` + **该 id 的真实集合**（这里是空集）；行里若出现，必属该 id | `422 agent_not_available`，**不写任何东西** | `422 agent_not_available`（**与创建同一份 body，逐字相同**），**行不被修改** |
| 可服务性/目录都没有 | `404 unknown_agent` | `422 unknown_agent` | `422 unknown_agent`，行不被修改 |

两条口径的理由：

- **过滤为什么是 200 而不是 4xx**：过滤回答的是「这个 agent 有哪些会话」。目录列了它，
  客户端的选择器就会把它摆出来（`lib/sessionAgentFilter.ts` 的默认值就是 core 行），
  对它回 404 等于「目录有、过滤不认」。它在这个 daemon 上没有 store，真实集合就是空集
  —— 回空集是**真话**，也让「没有会话」与「没有这个 agent」（404）能被客户端区分开。
  **写路径**才是「要不到就明确报错」的地方：建会话要求确有落点，所以 `422`。
- **单 adapter 上 `nini` 为什么不可服务**：会话只能落在 adapter 上（没有 core store）。
  旧实现把 `agent:"nini"` 映射成「不带 agent」，于是行被写成 adapter 的 id —— 客户端
  要的是 Nini，拿到的是另一个引擎。T1034 起这条路直接拒绝，不再有静默吸附。
- **改绑为什么复用创建判定（T1049）**：PATCH 曾经先问「这个运行时有没有绑钩子」
  （没有就 `501`），再问「这个 id 是谁」，于是同一个洞换了个动词：一个**有** binder 但
  **没有** `transport="core"` profile 的 router 会回 `200` 并把行写成内建引擎
  （`agent=null`、`engine="nini"`），而它后面的 store 根本不在。所以改绑走**同一个**
  `_require_bindable_agent`、给**同一个** `agent_not_available`；`501` 只保留它本来的
  意思——「这个 daemon 没有改绑这个操作」，与「你选的 agent 在这里不可用」是两句话，
  客户端对它们的处理也不同（前者降级为只改新会话，后者换一个可选 agent）。

`_belongs_to_agent` 同步补一条：**行里没有 `agent` 的会话属于「本 daemon 自己的 store」**，
所以 `?agent=nini` 在内建引擎 daemon 上返回**整张列表**（那些行存的就是 `agent=NULL`），
不是空列表 —— 否则目录里唯一的 id 查不到任何东西。

唯一的例外是 **echo 访客区**（`engine="echo"` 的兜底会话，来自访客提问的服务端归档）：
router 会把 core profile 的 id 盖在它的 `agent` 上，但它**不属于任何引擎**，所以
engine 判据优先 —— 任何 `?agent=<id>` 都不返回它（否则「Nini 的会话」里会混进一条
没人回答的访客提问）。

### 51.3 错误码（新增一个）

```jsonc
// 422
{"code": "agent_not_available",
 "message": "agent 'nini' is listed by this daemon but cannot serve sessions here (it has no store behind it); pick an agent this daemon really runs"}
```

- `422 agent_not_available`：id 在目录里，但这个 daemon 没有能承载它的 store/进程
  （单 adapter 上的 `nini`；router 没有 `transport="core"` profile 时目录里那个 `nini` 行）。
  **创建与改绑共用这一个码、这一份 body**（T1049）：客户端已经处理了 `POST` 的它，
  就不该为 `PATCH` 再写一个分支。
- `422 unknown_agent`：既有语义不变（目录里没有、也不可服务）。
- `404 unknown_agent`：`?agent=` / `GET /api/agents/{id}/sessions` 的既有语义不变。
- `501 agent_switch_unsupported`：**只**表示这个运行时没有 `bind_session_agent`
  （它连改绑都不支持），与上面两个码不是同一个意思。

**判定只有一处实现**（T1089）：上表的两个写入口（`POST` / `PATCH`）都走 `_require_bindable_agent`，它从
`_servable_agent_ids` / `_agent_catalogue` 读同一份事实。旧的那份 `_validate_agent`
已删除——它对「目录里有但不可服务」的 id 答 `422 unknown_agent`（客户端刚读到的目录里
明明有它），与本节相反；两份只在「严格的那份恰好先跑」时才一致，下一次单独改任一份就会
让创建与改绑**静默**分叉。改绑对同一个 id 不再二次判定：`POST` 与 `PATCH` 的拒绝
body 逐字相同。

`echo` 的 `400 invalid_agent` 属于**判定**，先于能力探测：同一个 body 在 `POST` 与
`PATCH` 上都是 `400`，不会因为运行时没有 `bind_session_agent` 而变成 `501`。

### 51.4 自检

```bash
TOKEN=$(cat ~/.nini/token); BASE=http://127.0.0.1:4096
# 目录里每个 id 都必须 200（单 adapter 上 nini 是空集，adapter 自己的 id 有行）
for id in $(curl -s -H "Authorization: Bearer $TOKEN" $BASE/api/agents | jq -r '.items[].id'); do
  printf '%s -> ' "$id"; curl -s -o /dev/null -w '%{http_code}\n' \
    -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?agent=$id"
done
# 单 adapter 上显式要 nini：422，且没有多出一条会话
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"agent":"nini"}' $BASE/api/sessions | jq -r .code   # → agent_not_available
# 改绑同一个 id（T1049）：同样是 422 + 同一份 body，行不变
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"agent":"nini"}' $BASE/api/sessions/ses_… | jq -r .code   # → agent_not_available
```

### 51.5 兼容矩阵

| 消费者 | 影响 |
| --- | --- |
| 老客户端（不发 `?agent=`） | 无：不传该参数时响应逐字节不变 |
| T840 起的 Web/Mobile | 只有在 `agents.multi`（router）时才发 `?agent=`；单 adapter 上 filter 保持 `null`，行为不变 |
| router（多 profile） | 无：每个 profile 照旧 200，未知 id 照旧 404 |
| 内建引擎 daemon | `?agent=nini` 由 404 变为 200 + 整张列表（修的就是这条） |
| 单 adapter 上的 `POST agent="nini"` | 由 `201`（吸附到 adapter）变为 `422 agent_not_available` |
| 单 adapter 上的 `PATCH agent="nini"`（T1049） | 由 `501 agent_switch_unsupported` 变为 `422 agent_not_available`，body 与 `POST` 逐字相同 |
| 有 binder、无 core profile 的 router 上的 `PATCH agent="nini"`（T1049） | 由 `200`（行被静默写成 `agent=null`、`engine="nini"`）变为 `422`，**行不被修改** |
| 单 adapter 上的 `PATCH agent="<adapter 自己的 id>"` | 无：仍然 `501 agent_switch_unsupported`（确实没有改绑能力） |
| 没有 `bind_session_agent` 的运行时上的 `PATCH agent="echo"`（T1089） | 由 `501 agent_switch_unsupported` 变为 `400 invalid_agent`，body 与 `POST` 逐字相同（`echo` 是判定拒绝，不是能力缺失） |

## 52. 写锁预算按路径分级（`store_busy`，增量，向后兼容）

> **T1104**。§29 的回合写与本章的请求写共用同一批 store 写（`nini_core.store
> ._write`）。T1098 给它们配了一份**很长的**重试预算（12 次 × 5s busy 窗口 ≈ 63s），
> 这对回合是对的（用户在看着流式输出，等得起），对 HTTP 是错的：`POST /api/sessions`
> 与 `.../prompt` 的写入是**同步**的，一次永久锁会让请求安静卡一分钟，最后还不一定是
> 503。本章只新增一种响应形状，不改任何既有成功响应。

### 52.1 规则：预算是「谁在等」的属性，不是语句的属性

同一条 `INSERT INTO messages` 既服务回合，也服务 `POST .../prompt`。所以预算按
**调用方**注入，两处各定义一次、调用点只引用常量，不复制数字：

| 路径 | 预算 | 最坏等待 | 用尽时 |
| --- | --- | --- | --- |
| 回合内后台写（状态行、消息、parts、事件、作者） | `TURN_WRITE_BUDGET`（12 次尝试） | `12 × BUSY_TIMEOUT_MS` ≈ 63s | 回合按既有语义失败（§29 `error` 事件），**不变** |
| 请求内同步写（`POST /api/sessions`、`PATCH /api/sessions/{id}`、`POST /api/sessions/{id}/prompt`） | `REQUEST_WRITE_BUDGET`（1 次尝试） | `1 × BUSY_TIMEOUT_MS` ≈ 5s | **`503 store_busy`**，什么都没写 |

- 「1 次尝试」不是「不等」：这一次尝试仍然吃满一个 SQLite busy 窗口
  （`PRAGMA busy_timeout`），所以瞬时邻居（bigram 批次、console/import 事务）照旧被
  等过去；变的只是**不再连续等十二个窗口**。
- 一次尝试的失败是**拒绝**，不是静默成功：语句在 autocommit 下单语句执行，要么提交要么
  没提交，503 意味着**没有写入**。客户端重试不会产生重复消息（幂等仍由
  `client_request_id` → `prompt_keys` 保证，§3/§28 不变）。
- **约束错误不属于 busy**：`UNIQUE`/`CHECK` 等照旧在第一次就抛（`409 duplicate_event`、
  `409 prompt_key_conflict`…），预算与它们无关。

### 52.2 响应形状（唯一新增）

```jsonc
// 503 Service Unavailable
{
  "code": "store_busy",
  "message": "the session store is busy; nothing was written — retry the request",
  "waited_ms": 5013,        // 这次请求**实测**等了多久（不是预算）
  "retry_after_ms": 1000,   // 建议客户端等多久再重试（预算带来的具体值）
  "budget": "request"       // 哪个预算用尽了（"request" / "turn"）
}
```

同时回 `Retry-After: 1`（秒，`ceil(retry_after_ms/1000)`），让不读 body 的通用 HTTP
客户端也能退避。

- `waited_ms` 是**实测**值：文件在第 N 毫秒放手、或某次尝试提前失败，都会让它小于预算。
  客户端拿它做日志/提示，不要拿它做判定。
- `retry_after_ms` 是**常量**（来自 `REQUEST_WRITE_BUDGET`，当前 1000ms），同一台
  daemon 上恒定，便于客户端退避策略可预测。**不要**把它当「再等这么久一定成功」——
  永久锁下重试会再拿一个 503，客户端应做有上限的指数退避并给用户可操作提示。
- 既有错误形状不变：写不进去的**非 busy** 原因仍是原来的码（`409` / `422` / `500`）。

### 52.3 覆盖哪些写（口径，不是清单的复制）

请求预算按**路由**注入（`routes.answers_a_waiter`），覆盖该 handler 在返回响应之前
触发的**每一个** store 写 —— 会话行、项目行、用户消息、作者行、parts、以及
`bus.publish` 同步落盘的 `events` 行。加新的同步写不需要再写一遍数字，它天然落在
同一个 scope 里。

回合同样在**唯一入口**（`Agent.start` → 回合任务）把预算重置为
`TURN_WRITE_BUDGET`：`asyncio.create_task` 会复制创建时的 context，不重置的话「请求
里发起的回合」会继承那份只有 1 次尝试的短预算（那正是 T1098 修掉的回归）。

WS / JSON-RPC 路径（`ws.py` / `rpc.py` 的 prompt）**不在本章范围**：它们没有 HTTP
响应语义，仍走回合预算。若要收口，另开一章而不是在这里悄悄改。

### 52.4 自检

```bash
TOKEN=$(cat ~/.nini/token); BASE=http://127.0.0.1:4096
# 另一个连接按住写锁（永久锁），30s 后自己放开
python3 -c 'import os, sqlite3, time
c = sqlite3.connect(os.path.expanduser("~/.nini/nini.db"), isolation_level=None)
c.execute("BEGIN IMMEDIATE"); time.sleep(30)' &
sleep 1
# 请求路径：约一个 busy 窗口后 503（这里是 5s），body 带两个数字
curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' \
  -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"busy"}' $BASE/api/sessions
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"busy"}' $BASE/api/sessions | jq '{code, waited_ms, retry_after_ms}'
# → 503 / {"code":"store_busy","waited_ms":5xxx,"retry_after_ms":1000}
# 锁释放后同一个 daemon 立刻恢复：201
```

### 52.5 兼容矩阵

| 消费者 | 影响 |
| --- | --- |
| 回合内写（流式输出、工具、事件） | 无：预算与用尽后的失败语义都照旧（12 次） |
| 空闲时的 `POST /api/sessions` / `PATCH` / `prompt` | 无：文件不 busy 时一次成功，响应逐字节不变 |
| 瞬时邻居（< 1 个 busy 窗口，约 5s） | 无：仍被等过去，不出现 503 |
| 永久锁下的上述三个请求 | 由「卡 ≈63s 后可能 500」变为「≈5s 后 503 `store_busy` + 两个数字」 |
| 不认识 `store_busy` 的旧客户端 | 仍是 `5xx`，按既有失败路径提示；body 是合法 JSON，多出的键被忽略 |
| WS / RPC prompt | 无：本章不覆盖，仍走回合预算 |

### 52.6 写锁可观测与 CI 验收口径（T1103，增量）

T1098 的重试修复**本地复现不到**（含 load 160），所以「CI 没红」不能当作「修好了」：
必须同时看到「锁真的发生过、重试真的被走过、而回合没死」。`SqliteStore._write` 在
每次 busy/locked 时发出可 grep 的 WARNING（不改重试策略、不改预算数字）：

```text
store.busy_write{phase=locked, attempt=1, busy_write_retries=1, budget=turn, session=ses_…, waited_ms=26}
store.busy_write{phase=retry, attempt=1, busy_write_retries=1, budget=turn, session=ses_…, backoff_ms=50}
store.busy_write{phase=recovered, retries=1, busy_write_retries=1, budget=turn, session=ses_…, waited_ms=77}
store.busy_write{phase=exhausted, attempt=1, busy_write_retries=1, budget=request, session=ses_…, waited_ms=5013} write gave up
```

| 字段 | 含义 |
| --- | --- |
| `phase=locked` | 一次 SQLite busy/locked 拒绝（「锁发生」） |
| `phase=retry` | 该次拒绝之后进入下一次尝试（「重试发生」，只有 `attempt < budget.attempts` 才有） |
| `phase=recovered` | 重试后写成功；`retries` = 这次写吸收的重试次数 |
| `phase=exhausted` | 预算用尽（回合预算的失败语义 / 请求预算的 `503 store_busy`） |
| `attempt` / `busy_write_retries` | 本次写的第几次拒绝 / 该 store 实例累计的 `busy_write_retries` 计数 |
| `budget` / `session` | 哪份预算（`turn` / `request`）/ 调用方给的 session id（无则 `-`） |

pytest 默认只在**失败**用例里显示捕获的日志，绿灯时会吞掉上面这些行；所以
`packages/nini-core/tests/conftest.py` 的 `pytest_terminal_summary` 无论红绿都会在
全仓 `uv run pytest -q` 结尾打印一行汇总：

```text
store.busy_write_summary{locked=4, retry=4, recovered=2, exhausted=0}
```

**一条 grep 命令**（CI 日志）能分别定位「锁发生」与「重试发生」：

```bash
grep -oE 'database is locked|store\.busy_write\{phase=(locked|retry|recovered|exhausted)|store\.busy_write_summary\{[^}]*\}' ci.log | sort | uniq -c
```

- **锁发生**：`database is locked`（未被吸收的原始错误，必须是 0）、`phase=locked`（被拒绝的写）。
- **重试发生**：`phase=retry`（重试真的跑过）、`phase=recovered`、以及 summary 里的 `retry=` / `recovered=` 非零。

**验收口径（必须逐条同时成立）**：

1. 连续 **N ≥ 5 次**全仓 CI（`uv run pytest -q`）中，`database is locked` 出现次数 **= 0**；
2. 同一批 CI 日志里 `phase=retry`（或 summary `retry=`）出现次数 **> 0** ——
   **证明重试路径真的被走到过而问题没有发生**；光看「没红」不够；
3. 若连续 N 次 `retry` 一直为 **0**：说明重试路径从未被执行，**T1098 的修复没有被验证**，
   不得写成「已修好」，必须继续等到（或构造）一次重试发生；
4. 若出现 `phase=exhausted` 且伴随回合 `error` / `503 store_busy`，按 §29/§52 的既有语义处理；
   它是预算用尽，不是锁重试失效。

## 53. Skill 机制：渐进披露 / 来源分层 / 技能级权限（增量，向后兼容）

> 落地 ADR-0004（T1287 运行时主链，T1288 service 接线与观测）。协议增量：三个事件类型、
> `GET /api/skills` item 的新字段 `permission`、envelope 的 `stale` /
> `unavailable_sources` / `sources` / `index`，以及 `/api/info` 的
> `instructions` / `skills` 观测对象与 `skills.project` / `instructions.agents`
> 能力位；旧客户端忽略未知事件/字段即可，既有 REST 形状与 `@skill:` 语法保留。

### 53.1 来源与格式

- 优先级 first-wins（同名不合并正文）：`project`（`<项目根>/.nini/skills/<name>/SKILL.md`）>
  `nini`（`<NINI_HOME>/skills/<name>/SKILL.md`）> `remote`（http(s) `manifest.json` 目录）。
  `project` 项目根按 session `cwd` 解析（`RootSet.root_for`，回退 workspace），session 间隔离；
  cwd / 文件变化在**下一轮**生效。**不再扫描 `~/.config/opencode/skills`**（`NINI_OPENCODE_SKILLS`
  忽略）；旧目录需用户迁移到 `NINI_HOME/skills` 或项目 `.nini/skills`。
- frontmatter：`name` / `description` / `triggers` / 可选 `permission: allow|ask|deny`（缺省 `ask`；
  非法值按安全缺省 `ask` 并记录 WARNING）。损坏/非 UTF-8 文件跳过，不 500。
- 远程 manifest item 为 `{name, description, triggers, permission?, path}`（无 permission 缺省 `ask`）；
  TTL 300s + 离线缓存 `stale` 语义不变（§4.4）。

### 53.2 渐进披露

- **索引**：常驻 system prompt 的技能摘要 `- <name> [<source>/<permission>]: <description> (triggers: …)`，
  总预算用 `tokens_est_hi` 计 **≤300 tokens**；超限按 LRU 裁剪（最近经 `skill` 工具加载或
  `@skill:` 引用的优先保留，冷启动按名字排序稳定打底；输出顺序始终按名字排序），被裁条目以
  `[已裁剪] N 个：…` 说明。
- **`skill` 工具**：参数 `{name: string}`（schema ≤400 字符）；正文单条 ≤4096 bytes，超出截断并给出
  原始字节数、`SKILL.md` 路径、可作 `read offset` 的 0-based 文件行号、未注入的 `##` 章节地图
  （超 8 个给「…另有 N 个」）。本地 skill 输出 `<skill name=… source=… dir=…>`（`dir` 为基础目录），
  远端不带 `dir`。
- **`@skill:<name>` 引导式**：prompt 进入时只注入短引导
  `如需加载其正文，请调用 skill(name="<name>")`，**不注入正文**；未知名称 →
  `400 {"code":"skill_not_found"}`，`permission: deny` → `400 {"code":"skill_denied"}`，
  均在消息落库前失败。正文加载统一经 `skill` 工具，权限不绕过。

### 53.3 技能级权限与只读豁免

- frontmatter `permission`：`allow`（直通）、`ask`（走 `PermissionManager`，`tool:"skill"`，复用
  session/turn scope；无人值守会话立即 `no_approval_channel` 拒绝，不空等）、`deny`（工具返回
  `ToolResult{ok:false, code:"skill_denied"}`，不弹窗、不读正文）。索引列出始终允许（只读元数据）。
- 本回合引用/加载的本地 skill 基础目录进入 `readable_roots`：`read`/`grep`/`glob` 只读放行；
  `write`/`edit`/`bash` 仍按 §21.1 审批；随回合结束清除。

### 53.4 事件

| 事件 | 字段 | 说明 |
| --- | --- | --- |
| `skill.index.loaded` | `names, sources, count, tokens_est, max_tokens, trimmed` | 索引在某会话构建/变化时发布（每会话签名去重） |
| `skill.body.loaded` | `name, source, permission, bytes, tokens_est, truncated` | `skill` 工具成功加载正文 |
| `skill.denied` | `name, reason, source?, permission?` | `reason ∈ policy\|no_approval_channel\|permission_denied\|skill_not_found` 等 |

### 53.5 兼容矩阵

| 消费者 | 影响 |
| --- | --- |
| 旧客户端 | 三个新事件按未知类型忽略；`GET /api/skills` 旧字段不变（新增 `permission` 及 envelope 增量）；`/api/info` 新增 `instructions` / `skills` 字段可忽略 |
| `@skill:` 语义 | 语法保留；从「急切注入正文」升级为「引导调用 `skill` 工具」 |
| 旧 opencode 技能目录 | 不再自动加载；按 §53.1 迁移到 `NINI_HOME/skills` 或项目 `.nini/skills` |

### 53.6 服务端接线与观测（T1288，增量）

- **`GET /api/skills` envelope**（旧字段 `items` / `count` / `generated_at` 与 item 的
  `name/description/source/path/triggers/stale` 全部保留；item 另带 `permission`）：

  ```json
  {
    "items": [
      {"name": "demo", "description": "…", "source": "project",
       "path": "/proj/.nini/skills/demo/SKILL.md", "triggers": ["…"],
       "stale": false, "permission": "ask"}
    ],
    "count": 1,
    "generated_at": "…GMT",
    "stale": false,
    "unavailable_sources": [],
    "sources": [
      {"source": "project", "kind": "local", "count": 1, "stale": false, "available": true},
      {"source": "nini", "kind": "local", "count": 0, "stale": false, "available": true},
      {"source": "catalog-id", "kind": "remote", "count": 2, "stale": true, "available": true}
    ],
    "index": {
      "tokens_est": 42.5, "max_tokens": 300,
      "included": ["demo"], "trimmed": []
    }
  }
  ```

  - `sources` 中本地 `project` / `nini` 恒列出（`count` 可为 0），随后是每个远程目录：
    `available=false` 表示该远程失败且无缓存（同时出现在 `unavailable_sources`），
    `stale=true` 表示条目来自离线缓存；`stale` / `unavailable_sources` 顶层字段保留以兼容旧客户端。
  - `index` 是常驻 system prompt 的技能索引账本（`tokens_est_hi ≤ max_tokens=300`；
    `included` 与 `trimmed` 互斥、并集为完整目录，与 `?q=` 过滤无关）；`?q=` 只过滤 `items`。
  - stub / 未带 registry 的 runtime 回退扫描 `<NINI_HOME>/skills` 与 `<workspace>/.nini/skills`。
- **错误映射**：`@skill:<name>` 引用 `permission: deny` 的 skill 时 service 返回
  `400 {"code":"skill_denied"}`（core `SkillDenied` → HTTP 400，与未知名称
  `400 {"code":"skill_not_found"}` 一样在消息落库前失败）。
- **`GET /api/info.instructions`**（T1286 核心 + T1288 接线）：恒为对象，
  `{"files": [{name, path, source, status, bytes}], "chars": N}`；`files/chars` 来自
  `runtime.info()["instructions"]`，stub/adapter 无该字段时为 `{"files": [], "chars": 0}`。
  **只含元数据，永不含文件正文**。详见 §55。
- **`GET /api/info.skills`**（T1288）：恒为对象，
  `{count, stale, unavailable_sources, sources, index, recent}`（`sources` / `index` 形状同上；
  `recent` 是最近经 `skill` 工具加载或 `@skill:` 引用过的技能名，按最近优先）。
- **能力位**：`GET /api/info.capabilities` 在 live runtime 真正支持时追加
  `skills.project`（runtime 拥有的 project/nini/remote registry 与按会话解析）与
  `instructions.agents`（`runtime.info()` 携带 `instructions` 对象）；缺位的旧 daemon
  按「无项目指令层 / 无 project 技能来源」降级。

---

## 54. Service 通用补充（T829 / T911，增量，向后兼容）

### 53.1 `DELETE /api/identity`（T829）

`GET/PUT /api/identity` 编辑 `$NINI_HOME` 下的四个工作区身份文件
`IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md`（`packages/nini-core/nini_core/
identity_prompt.py` 的 `IDENTITY_FILES`）。「删除身份」是**真删除**，不是把四个文件
`PUT` 成空：

- `DELETE /api/identity`（host-only；访客 `403 guest_forbidden`）→ **`unlink`** 已存在的
  文件，响应 `{"ok": true, "removed": <删掉的文件数>, "files": [<name>…]}`。
- 幂等：没有可删文件 → `200 {"ok": true, "removed": 0, "files": []}`。
- 删除后立刻刷新进程内身份缓存（`runtime.refresh_identity()`，`/api/info.identity` 变为
  全部 `skipped_missing` / `chars: 0`，下次回合的 system prompt 不再含旧文本），并发布
  既有的 `file.changed` 事件（`kind: "deleted"`）让各端重新读取。
- **`/api/info.user_id` 不变**：那是机器身份（主机 + OS 账户指纹，`docs/IDENTITY.md`），
  设计上稳定；删除工作区身份文件不改变它。

### 53.2 `GET /api/files/tree` 的不可读条目（T911）

条目新增可选字段 `error: string | null`。文件 `stat()` 失败时 **`size: null` +
`error: "unreadable"`**，不再写成 `size: 0`；真正 0 字节文件仍是 `size: 0` 且无 `error`。
消费方据此区分「空文件」与「读不到」（读不到 → 跳过，不判为待写）。`FileNode` model 已
同步（schema 重新导出）。


### 53.3 `Message.client_request_id` 的持久化（T1233）

`messages.client_request_id`（schema v19，nullable）保存产生该用户消息的幂等键；
`prompt_keys` 仍是 24h 幂等的唯一权威。读路径（`snapshot` / `GET /messages` /
`message.created`）优先读 `messages.client_request_id`，缺失时回退只读反查
`prompt_keys`。因此：**24h TTL 过期、账本清理或 daemon 重启后，旧消息的
`client_request_id` 仍在**（`GET /messages` 与 `snapshot` 都返回该字段）；无 key 的
prompt、assistant 行仍**不带**该字段。v19 迁移把账本中已有的 key 反向回填到
`messages`（`SELECT key ... ORDER BY created_at LIMIT 1`），不改动幂等/409 语义。

### 53.4 策略写路径的锁竞争（T1128）

`GET/PUT /api/policy/guest` 与 `GET/PUT /api/policy/guest/{entry_id}` 的 SQLite
读写改为在 FastAPI 线程池执行（路由为同步 `def`）：`BEGIN IMMEDIATE` 的 busy
等待不再阻塞事件循环 —— 否则 core 的 bigram 索引批次持锁时无法在事件循环上完成
提交，会把毫秒级锁放大成整个 busy window（5 s）的互等。若邻居仍把锁持有到超过
服务的 busy 窗口，写请求返回与 §52.2 同形的
`503 {"code":"store_busy","message":…,"waited_ms":N,"retry_after_ms":1000,"budget":"request"}`
（`Retry-After: 1`），且**没有写入**；非 busy 的校验错误（`422 invalid_policy`）不变。

---

## 55. Token 用量统计（`GET /api/usage/stats`，T823，增量，向后兼容）

本机模型调用的 token 消耗统计，按 `project` / `agent` / `code` / `user` 四个维度聚合。
**只给 token 数，不出现任何金额 / 单价 / 估算费用字段**（本机拿不到可靠单价，编出来的
金额是假数据）。

### 55.1 数据源与口径

- 唯一数据源：`console_calls.usage_json`（每次模型调用一行，四键
  `{input, output, cached, reasoning}`，与 T825 `usage.py` 的 `USAGE_KEYS` 同一套）。
  **不读** `messages.data.usage`（另一套 `*_tokens` 键名，属 assistant 消息行）。
- 响应中的四个计数器与合计：
  - `input` / `output` / `cached` / `reasoning` 为列出的 token 数；
  - `total = input + output`（`input` 已含缓存命中、`output` 已含推理，
    四者相加会双算）；
  - `calls` = 该组内 `console_calls` 行数；`sessions` = 该组内不同 `session` id 数
    （含已删除 session 的孤儿 call 的 session id）。
  - 非法/负数/非整数 usage 读作 0；`json_valid(usage_json)=0` 的行读作四个 0，
    但行仍计入 `calls` / `sessions`。
- 时间按 `started_at`（ISO 字符串）过滤，**显式 `tz`**（IANA 名，默认 `UTC`）把
  date-only 的 `from` / `to` 与无时区时间戳转换成 UTC 边界；
  `from=YYYY-MM-DD` 取该时区当天 00:00:00，`to=YYYY-MM-DD` 取该时区当天
  23:59:59.999999，均为闭区间。**不使用** SQLite 的隐式 `localtime`。
- `include_subagents`（默认 `true`）：`false` 时排除 `sessions.parent_id` 非空的子会话调用。

### 55.2 维度与归属（未归属 = `unattributed`，不回填）

每个 call 通过 `session` 左连接 `sessions`；session 行缺失 → 四个维度均归
`unattributed`。维度值解析：

| 维度 | 值 | 归属失败（→ `unattributed`） |
| --- | --- | --- |
| `project` | `sessions.project_id`；否则 `cwd` 按 `projects.path` 最长前缀映射到项目 id；否则 `cwd` 本身 | `project_id` 与 `cwd` 均空 |
| `agent` | `sessions.agent`；为空时按 ADR-0006 归内置引擎 `nini` | session 行缺失 |
| `code` | `guest_users.codes[].id`（配对码的公开稳定 id） | 宿主调用（`owner_code_id` NULL）或旧码/未绑定 digest |
| `user` | `guest_users.id`（同一用户的多个码合并） | 未绑定/查找不到的用户 |

- **`code` 只返回公开 id**，`sessions.owner_code_id` 与 `guest_users.codes[].code_id`
  的 digest 永不出现在响应（§44.3 禁发摘要）。
- `user` 维度展开用一次性 CTE（`guest_users` × `json_each(codes)`），再 join
  `sessions.owner_code_id`，**禁止**逐行相关子查询。
- 未绑定任何用户的码不并入真实用户；旧数据与无法归属的调用统一进 `unattributed`，
  绝不按「同一 code 后续会话」猜测或回填。
- 没有调用的维度值不产生 0 行（例如 `echo` 会话没有模型调用）。

### 55.3 请求

```
GET /api/usage/stats?group_by=project[&from=YYYY-MM-DD][&to=YYYY-MM-DD][&tz=UTC][&include_subagents=true]
```

- `group_by`（必填）：`project` / `agent` / `code` / `user`，逗号分隔 1–2 个且不重复；
  二维时每行同时带两个维度键（如 `user,agent`）。
- `from` / `to`：ISO 日期或 ISO 时间戳；可只给一端。
- `tz`：IANA 时区名，默认 `UTC`。
- `include_subagents`：布尔，默认 `true`。

### 55.4 响应（200）

```json
{
  "generated_at": "2026-12-15T03:00:00+00:00",
  "group_by": ["project"],
  "tz": "Asia/Shanghai",
  "rows": [
    {
      "project": "proj-a",
      "input": 100, "output": 20, "cached": 30, "reasoning": 5,
      "total": 120, "calls": 1, "sessions": 1
    }
  ],
  "totals": {
    "input": 100, "output": 20, "cached": 30, "reasoning": 5,
    "total": 120, "calls": 1, "sessions": 1
  },
  "coverage": {
    "from": "2026-12-14T03:00:00.000000+00:00",
    "to": "2026-12-14T03:00:00.000000+00:00",
    "window_from": "2026-12-14T00:00:00+00:00",
    "window_to": "2026-12-14T23:59:59.999999+00:00",
    "instrumented_from": "2026-12-14T03:00:00.000000+00:00",
    "unattributed_calls": 0,
    "unattributed_tokens": 0
  }
}
```

- `rows` 按 `total` 降序（同值按 `calls` 降序，再按维度键升序）；`totals` 是各列对
  `rows` 的求和。
- `coverage`：
  - `from` / `to`：本次结果中最早 / 最晚 `started_at`（无数据为 `null`）；
  - `window_from` / `window_to`：按 `tz` 换算后的 UTC 边界（请求未给该端时为 `null`）；
  - `instrumented_from`：**已归属**（本次请求的每个维度都不是 `unattributed`）的调用中
    最早的 `started_at`；无已归属调用时为 `null`。用于提示「归属可信起点」；
  - `unattributed_calls` / `unattributed_tokens`：本次结果中任一请求维度为
    `unattributed` 的 `calls` 数 / `total` 之和。
- 缺少 `console_calls` 表（adapter/未初始化库）返回 200 空结果（`rows: []`、计数全 0、
  coverage 全 `null`/0），不返回 404/500。
- 响应中**不得**出现 `code_id` / `owner_code_id` / `sha256` / `digest` 等摘要字段，
  也不得出现任何金额 / 币种 / 估算费用字段。

### 55.5 错误

| 情况 | 状态码 | `code` | 附带 |
| --- | --- | --- | --- |
| `group_by` 缺失 / 未知 / 超过 2 维 / 重复 | 400 | `invalid_group_by` | `allowed: ["project","agent","code","user"]` |
| `from` 晚于 `to` | 400 | `invalid_range` | — |
| `tz` 不是合法 IANA 名 | 400 | `invalid_tz` | — |
| `from` / `to` 无法解析 | 400 | `invalid_time` | — |

### 55.6 能力位与权限

- `GET /api/info.capabilities` 在本地 runtime（`insights_available(runtime)` 成立、可读
  本机 `console_calls`）时追加 `usage.stats`；adapter 模式不宣告。
- 客户端在能力位缺失（旧 daemon）时显示「此服务不支持用量统计」，不发请求也不留空白。
- 路由权限沿用 `insights.read`（访客策略 `ROUTE_RULES`：`/api/usage/stats`）。

### 55.7 性能与迁移（schema v20）

- 迁移 v20 新增 `CREATE INDEX IF NOT EXISTS idx_console_calls_started
  ON console_calls(started_at, session)`（增量，不改行）。
- 聚合只扫描时间窗内 `console_calls`，连接 `sessions`（主键）与展开后的
  `guest_users` CTE；**不触碰** `events` / `messages` / `parts`。
- 时间过滤为索引友好形式：`started_at >= floor(from)` / `< ceil(to)` 加
  `julianday` 精确边界；无时间参数时扫描 `console_calls` 全表（该表按调用计，量级远
  小于 `events`）。
- 动态列回退：旧库（如 v10 无 `guest_users` 表或 `sessions.owner_code_id` 列）仍可
  查询，缺列维度归 `unattributed`。

### 55.8 客户端（桌面 / Web / App）

- 桌面与 Web 共用 Web UI：设置页「服务」段内嵌用量面板（`settings-usage`）——
  四维切换（`project` / `agent` / `code` / `user`）、7/30/90 天范围、未归属提示、
  横向可滚动 token 表格。
- App：同一套维度与范围，设置页「服务」tab 内嵌（`settings-usage`），窄屏横向滚动。
- 两端均只显示 token 数，不存在金额列。

### 55.9 兼容矩阵

| 端 / 服务 | 新 daemon（有 `usage.stats`） | 老 daemon（无该能力位） |
| --- | --- | --- |
| Web / 桌面 | 面板请求 `/api/usage/stats` 并渲染表格 | 显示「此服务不支持用量统计」 |
| App | 同上 | 同上 |
| adapter 模式 | 不宣告能力位，面板降级同上 | — |

### 55.10 自检

- `apps/nini-service/tests/test_usage_stats_api.py`：空库/缺表、单会话计数与
  `total=input+output`、跨项目（cwd 映射 / 未映射 / 孤儿 call）、agent 与子会话开关、
  多码合一用户与不可回填的未归属、时间窗 tz（Asia/Shanghai vs UTC）、非法参数 400、
  损坏/负数 usage、能力位、120k 行索引计划与耗时、无摘要/无金额守卫。
- `packages/nini-core/tests/test_usage_stats_index.py`：v20 索引 + `EXPLAIN QUERY PLAN`，
  以及 `session_tokens()` 读取的键与 agent 实际写入（`Usage.to_dict()` 的
  `input_tokens` / `output_tokens`）一致（诊断，不是 bug）。


---

## 56. 娱乐 v1 补与创作产线加固（T783 / T882 / T883，增量，向后兼容）

### 56.1 每日一局（`nini.game.daily/1`，T783）

- **生成**：客户端向已连接 agent 发一次 prompt（最多重试 1 次），要求返回完整的
  `nini.game/1` JSON 包；模型输出只作为数据，经 `validatePack` 全量校验 + 质量自检
  （choice-only 回合、每个结局 ≥3 回合、win 与 lose 均可达、无死路/闭环）才入库。
- **失败回落**：任一生成失败（agent 失败 / 校验失败 / 质量不足）回落到按日期确定性
  选取的内置包，并保留 `fallbackReason`（`agent_failed` / `invalid_pack` /
  `quality_loop` / `quality_turns` / `quality_outcome` / `offline` / `old_daemon`）。
- **同日幂等**：本地按本地日历日缓存 `nini.entertainment.daily.1.<YYYY-MM-DD>`；
  同一台机器同一日两次请求返回同一局（同 pack / 同 seed）。`seed = FNV1a(date)`。
- **成本**：生成前展示估算（1 次调用 + token 粗估，**只有 token 数**）；生成后展示
  `console-log` 观察到的真实 usage，拿不到写「未获取到用量」，不出现金额/币种。
- **降级**：离线（`mode=local`）或老 daemon（`/api/info.capabilities` 不含
  `snapshot`）时每日一局入口显示不可用原因文案，不渲染可点按钮；内置 8 包仍可离线玩。

### 56.2 回放与分享（`nini.game.replay/1`，T783）

- 对局每消费一回合，客户端按 T770 的公式追加一条 `TurnRecord`：
  `hash_n = sha256(prev_hash + canonical({idx,input,narration,events,stateHash}))`，
  输入里内嵌模型判定的 `answer`，回放校验不重调模型。
- 回放条目保存完整包快照 + `RunLog` + `labels`；校验先重算链，再重执行记录输入比对
  状态哈希与叙述。任何篡改/断链/包哈希不符都显示「回放已损坏」，不渲染回放内容。
- 分享只导出**文本**（Web 复制/下载 `.md`，App 走系统分享面板），内容为局名、
  回合数、结果、真实 token 消耗（`usage=null` 写「未获取到用量」），不含金额与任何
  排名/榜单。

### 56.3 创作产线：半截章节与完成标记（T882）

- **写盘取证**：web/mobile 的 `CreativeTransport.writeText` 与 daemon
  `PUT /api/files/content` 都是整文件覆盖（非追加/流式）；daemon `FileService.write`
  已改为**同目录临时文件 + `fsync` + `os.replace`**，崩溃不会留下半截写入。
  agent 侧 `write` 工具是整文件 `write_bytes`（非流式，但非原子），因此读侧仍需判完整性。
- **完成标记**：新建作品（`meta.json` 带 `chapter_end_marker: true`）的章节 prompt 要求
  在整章写完后的最后一行写入 `<!-- nini:chapter:end -->`。缺该标记的非空文件被判为
  `partial`，**不**算 `done`：产线记录 `chapter_partial` 错误并发出 `chapter:partial`
  事件，该章保持/标为 `failed` 并在下一次运行时重写。
- **兼容**：旧作品（`meta.json` 无 `chapter_end_marker`）继续按「正文非空白」判定；
  T820 的「内容优先」只在**完整**文件上成立。

### 56.4 创作 prompt 等待：老 daemon 分支（T883）

- **取证**：`POST /api/sessions/{id}/prompt` 的 `message_id` 自初版契约（§3/§25
  `PromptResponse.message_id`）即必填；adapter 在响应缺少 `message_id` 时直接拒绝
  （`packages/nini-adapter/nini_adapter/server.py:688`），仓库内不存在不返回
  `message_id` 的 daemon 实现。
- **未验证声明**：`packages/nini-creative` 的 120 s `no_message_id` 兜底与
  `baseline` 条数分支仅用于兼容**极老/非本仓库**的 daemon，**未在真老 daemon 上验证**。
- **收紧**：当发 prompt 前的快照带有用户消息 id（`baselineUserIds`）时，无
  `message_id` 的结束判据必须是「baseline 中未见过的用户消息之后出现 assistant 文本」；
  仅「assistant 条数 > baseline」不再能结束回合。因此快照脏读少回 1 条 assistant
  不会把尚未回复的新回合误判为完成（超时仍报 `no_message_id`）。空 baseline 才退回
  旧的条数信号。
