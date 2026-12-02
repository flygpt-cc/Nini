# Nini API：幂等与去重

- 状态：现行（P0 要求：**绝不出现重复数据**）
- 日期：2026-12-02
- 依据：代码实测（`packages/nini-core`、`apps/nini-service`、`packages/nini-sdk-ts`、
  `scripts/e2e_dedupe.py`）

本文件是「重复数据治理」的权威说明：每一个可能产生重复的入口、服务端的保证、
客户端的义务，以及怎么验证。协议本体见
`docs/nini/protocol/20261202-nini-contract-v1.md`。

一句话：**服务端负责幂等（写入侧唯一），客户端负责去重（读取侧按 seq）**。
两边都要有，任何一边单独做都会被另一种失败模式打穿。

---

## 1. 重复数据的六个来源与处理方式

| # | 来源 | 服务端处理 | 客户端处理 | 证据 |
| --- | --- | --- | --- | --- |
| 1 | prompt 重试（RPC/HTTP 超时后重发） | `client_request_id` 幂等键：同 session + 同 key 24h 内返回**同一个 `message_id`**，不新建消息、不重复触发 agent | 重试必须复用同一个 key | `scripts/e2e_dedupe.py` 步骤 1、6 |
| 2 | snapshot + replay 衔接处 | `?since=N` 只返回 `seq > N`（严格大于） | 按 `seq` 去重（丢弃 `seq <= 已收最大 seq`） | 步骤 3；`packages/nini-sdk-ts` 的事件通道 |
| 3 | 同一 seq 二次落库 | `events(seq PRIMARY KEY)` 冲突时抛 `DuplicateEvent`（409），**不静默覆盖** | — | `test_idempotency.py::test_appending_an_existing_seq_is_refused` |
| 4 | 权限重复决议 | 只有第一次生效；后续调用返回**当前存储状态**（`decision`/`by`/`status`），不是回显请求值 | 可以直接重试（幂等） | 步骤 4 |
| 5 | abort 幂等 | 没有进行中回合时不报错、**不产生任何事件**；返回 `aborted:false` | 可以重试 | 步骤 5 |
| 6 | 客户端自动重试 | 只允许幂等方法（见 §4） | `RETRY_POLICY` + `isRetrySafe()` | `node packages/nini-sdk-ts/scripts/test.mjs` |

---

## 2. `client_request_id`（唯一推荐的幂等键）

### 2.1 用法

```http
POST /api/sessions/ses_abc/prompt
Content-Type: application/json
Authorization: Bearer <token>

{
  "text": "把 README 里的安装段落改一下",
  "attachments": [],
  "client_request_id": "01J8Z6T3Q9W4N7K2M5P8R1V6X4"
}
```

也可以用请求头（二选一，body 优先）：

```http
Idempotency-Key: 01J8Z6T3Q9W4N7K2M5P8R1V6X4
```

- **生成**：客户端自己生成，UUID/ULID/`${prefix}_${randomUUID()}` 都行；长度 ≤ 200。
  SDK 的 `client.prompt()` 不传就自动生成一个。
- **作用域**：`(session_id, client_request_id)`。同一个 key 在不同 session 上是两条独立消息。
- **有效期**：24 小时（`nini_core.runtime.PROMPT_KEY_TTL_SECONDS`）。过期后同一个 key 会产生新消息。
- **重试必须复用**：一个 key 只绑定一次「用户本来就想发的那句话」。跨进程/跨重启的重试（
  App 被杀、笔记本合盖、超时后用户点重试）要把 key 存下来再带上，否则服务端无从判断。

### 2.2 保证

| 场景 | 结果 |
| --- | --- |
| 第一次调用 | 200 `{session, message_id}`，写入 1 条 user 消息 + 1 个回合 |
| 24h 内同 key 再调用 | 200，**同一个 `message_id`**；不写消息、不写 part、不触发 agent、不发事件 |
| 同 key 并发到达（同时 5 个） | 只有 1 个赢；其余 4 个拿到同一个 `message_id` |
| 同 key 但正文不同 | `409 prompt_key_conflict`（不静默吞掉第二条消息） |
| 空字符串 / 只有空白 | 视为「没有幂等键」，每次都新建（不做幂等） |
| 超过 200 字符 | `422` |

**为什么能跨进程 / 抗重启**：唯一性由 sqlite 表 `prompt_keys(session, key)` 的主键保证，
不是进程内字典。`claim_prompt_key()` 是一条 `INSERT … ON CONFLICT … WHERE 过期` 语句，
sqlite 在语句期间持有写锁，两个进程同时抢同一个 key 不可能都拿到 `created=True`。
`apps/nini-service` 本身单写者，但这条约束让「两个 daemon 指同一个库」也不会重复。

失败回滚：如果抢到 key 之后写消息失败（例如 session 忙 `409 session_busy`），
`release_prompt_key()` 会把 key 还回去，重试仍能正常创建——**不会留下「幽灵 message_id」**。

### 2.3 为什么用「当前状态」而不是回显

`POST /api/permissions/{request_id}` 重复（甚至互相矛盾）调用时，响应里的
`decision`/`by`/`status` 是**库里已经生效的那一条**：

```json
{"ok": true, "request_id": "perm_1", "decision": "allow", "status": "resolved", "by": "web"}
```

先 `allow` 再 `deny`，第二个响应仍然是 `allow`。回显请求值会让客户端以为「我改成 deny 了」，
而实际上什么都没变——那是另一种数据不一致。

---

## 3. 事件流：`seq` 是唯一的去重依据

- 服务端保证：`events.seq` 是主键、单调递增、无空洞；同一 seq 二次写入被拒绝（`DuplicateEvent`，409）。
- `?since=N` 语义是 **严格大于**：`GET /ws?since=5` 不会重发 seq 5 本身。
- 心跳（`server.heartbeat`）与 `ack` **不携带独立的 seq**：它们的 `seq` 就是「当前最大 seq」，
  可能和上一条持久事件同号。**去重只针对持久事件**：遇到 `seq <= cursor` 的持久事件就丢弃，
  心跳/ack 按类型单独处理（本来就不该进持久模型）。
- `resync.required` 表示「缺口太大，请用 snapshot 重建」，不是重复，也不受上面的丢弃规则约束。
- 客户端实现：
  - Web：`apps/web/src/store/events.ts` 按 `seq` 去重（已有）。
  - TS SDK 直连：`HttpTransport` 的事件通道维护 `lastSeq`，丢弃 `seq <= lastSeq` 的持久帧，
    并把 `resync.required` 的 `latest` 作为新游标（`duplicateEvents` 可观测被丢弃的帧数）。

推荐的重连流程（不会重复、不会漏）：

```
snapshot  ->  { messages, last_seq: L }
GET /ws?since=L  ->  hello(seq=0)  ->  只收 seq > L 的事件
断线  ->  用「已收到的最大 seq」重连
```

---

## 4. 客户端重试策略（SDK）

`packages/nini-sdk-ts/src/retry.ts` 是唯一的策略来源：

```ts
export const RETRY_POLICY = { maxAttempts: 2, baseDelayMs: 250, retryableCodes: [...] };

isRetrySafe('GET',  '/api/sessions')                                   // true
isRetrySafe('POST', '/api/sessions/s1/prompt', { text: 'hi' })         // false（无 key）
isRetrySafe('POST', '/api/sessions/s1/prompt', { text: 'hi', client_request_id: 'k' }) // true
isRetrySafe('POST', '/api/permissions/p1')                             // true
isRetrySafe('POST', '/api/sessions')                                   // false
isRetrySafe('PUT',  '/api/files/content')                              // false
isRetrySafe('POST', '/api/sessions/s1/abort')                          // false（服务端幂等，但不在自动重试白名单）
```

规则：

1. `GET`/`HEAD` 永远安全。
2. `POST …/prompt` **只有**带 `client_request_id` 时才算幂等（服务端会回放原 `message_id`）。
3. `POST /api/permissions/{id}` 幂等（第一次生效，之后报当前状态）。
4. 其他一切（建会话、删会话、写文件、开 PTY、abort）**不自动重试**。
5. 只有「不确定服务端是否已执行」的错误才重试：`network_error` / `rpc_timeout` / `timeout`
   （`status === 0`）。`409`/`422`/`4xx` 是确定性失败，直接抛给调用方。
6. 预算只有一个额外尝试：重试是为了兜一次丢包，不是掩盖服务不可用。

`NiniClient.prompt()` / `resolvePermission()` 已经按这个策略接好了（`retryOnTimeout()`）；
其余方法保持「一次调用一次请求」。

---

## 5. 自测

```bash
# 存储层与运行时：唯一性、过期、重启、并发、seq 冲突、abort/权限幂等
uv run pytest packages/nini-core -q

# 服务层：HTTP/WS 入口、真实 socket 并发、重启同库
uv run pytest apps/nini-service -q

# 真实 service + 真 sqlite + 真实 WS 的端到端（退出码 0 = 全部不变量成立）
uv run python scripts/e2e_dedupe.py

# SDK：去重、重试白名单、重试复用同一个 key
node packages/nini-sdk-ts/scripts/test.mjs
```

`scripts/e2e_dedupe.py` 打印每一步的计数（唯一 id 数、消息/part 行数、seq 范围、模型调用次数），
这些数字就是「没有重复」的证据；失败时以非 0 退出。
