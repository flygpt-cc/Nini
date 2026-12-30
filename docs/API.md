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

### 3.1 回合终态：`turn.started` / `turn.finished`（协议 §29）

一个回合以 `turn.started` 开始、以**恰好一条** `turn.finished` 结束；`turn.finished` 是该回合
的最后一个事件（在 `message.completed` 与 `session.updated{idle}` 之后）。

| 事件 | data | 说明 |
| --- | --- | --- |
| `turn.started` | `{message_id, started_at}` | `message_id` = 本回合的用户消息 id |
| `turn.checkpoint` | `{message_id, step, attempt, max_auto_continues, auto, tokens_used?, elapsed_ms?}` | 到达检查点间隔（§34）；**回合继续**，不发 `turn.finished` |
| `turn.finished` | `{message_id, reason, duration_ms, steps, error?, iterations?, checkpoints?, budget_hit?, tokens_used?, budget?}` | `reason ∈ completed\|aborted\|error\|checkpoint_exhausted\|empty\|max_iterations(legacy)` |

- `turn.checkpoint`（协议 §34）：`max_iterations`（默认 32，`NINI_MAX_ITERATIONS`）是**检查点间隔**
  而不是回合上限。到点后同一回合继续（同一 `turn_id`、同一条用户消息、不重发上下文），
  `attempt` 从 1 开始计数；`tokens_used` / `elapsed_ms` 是整回合累计值。老客户端忽略该事件即可。
- `checkpoints: N` = 本回合播报过的 `turn.checkpoint` 数（含步数检查点；没到检查点时不出现，不是 0）。
- `reason="checkpoint_exhausted"`：硬预算超限（`NINI_TURN_BUDGET_SECONDS` /
  `NINI_TURN_BUDGET_TOKENS`，或整回合总上限 `NINI_TURN_TOTAL_SECONDS` / `NINI_TURN_TOTAL_TOKENS`）
  或预算触发的自动续段用尽 `NINI_MAX_AUTO_CONTINUES`（默认 64；`0` = 到点即停）。
  **步数检查点不再消耗 `max_auto_continues`**（§34 2026-12-29 修订）：只要总保护上限没到，
  仍在推进的回合可以一直跑下去，不再在 32×(1+12)=416 步被截断；`turn.checkpoint.attempt`
  仍逐次递增（界面「已自动继续 N 次」照旧），但它不再是步数检查点的闸门。引擎会先让模型输出
  「已完成 / 剩余步骤」小结，再收尾；客户端据此显示「继续」动作，复用同一会话上下文。
  预算超限时额外带 `budget_hit: "tokens" | "seconds"`、`tokens_used` 与 `budget`（单位跟
  `budget_hit` 走：token 数或秒数），三者都可缺省，`reason` 枚举不变。
  `NINI_TURN_BUDGET_TOKENS` 只计 `input_non_cached + output`（缓存命中的 prompt token 不计入；
  `output` = 提供方的 `completion_tokens`，已含 reasoning，不能重复加），否则预算会提前几个
  数量级耗尽。
- `duration_ms` 含工具执行时间；`steps` = 模型轮次（TUI「完成 · N 步」；含自动继续的轮次与收尾轮）。
- `error` 只有 `reason="error"` 时出现，是一行摘要（`<code>: <message>`），不是堆栈。
- 中途投递（协议 §36，见 §18）：`turn.finished` 带 `steers`（本回合被模型读到的插话数）/
  `steers_evicted`（滑出上下文的插话数），无插话时为 `0`。另有独立事件 `turn.steered` /
  `turn.steer_dropped` / `turn.broken` / `turn.break_failed`；`queue.reordered` 新增
  `reason:"steer_promoted"` 取值。这两个统计字段是纯增量，老客户端忽略即可。
- 空响应 / 只有工具 / 检查点用尽时，服务端会在 assistant 消息上追加一条可见 `text` part
  （`message.data.notice = empty|tools_only|max_iterations|checkpoint_exhausted`，
  `message.completed.notice` 同步），**不会静默结束**，也不会把「轮次用尽」写成成功。
- 去重规则不变：`turn.*` 是普通持久事件，按 `seq` 去重；`reason=aborted` 的回合也一定有
  `turn.finished`，客户端不能把「等 message.completed」当唯一终态信号。
- 冷启动：`GET /api/sessions/{id}` 可选返回 `last_turn:{message_id, reason, duration_ms,
  steps, checkpoints, budget_hit, finished_at}`（runtime 不提供时缺省），供客户端显示上次回合终态；
  事件流仍是唯一真源。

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

---

## 6. 上下文预算（发给模型的内容是有损的）

模型请求体由 `nini_core/agent.py::_transcript` 组装，规则实现在
`nini_core/context.py`。**V1 不做 LLM 摘要**：超出预算的旧上下文直接丢弃，
所以模型看到的是一个滑动窗口，不是完整历史。

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `NINI_CONTEXT_MESSAGES` | `60` | 只保留最近 N 条**存储消息**（一条 assistant 消息连同它的工具结果算一条；发出的 wire 消息可能更多） |
| `NINI_CONTEXT_CHARS` | `200000` | 整份 transcript 的字符预算；超预算时从最旧端**一次性**裁到预算的 70%（留 30% 余量，见下） |
| `NINI_TOOL_OUTPUT_CHARS` | `4000` | 单条 tool 输出上限；超出截断并追加 `\n…[truncated N chars]` |

工具调用参数（`function.arguments` JSON）超过 2000 字符也会截断，但**保持 JSON 有效**：
超限时替换成 `{"_truncated": true, "_original_chars": N, "preview": "<原文开头>"}`，
避免把半个 JSON 丢给网关。

**按块裁剪**：字符预算超限时不是「刚好压线」，而是从最旧的单元一次丢到剩余 ≤ 70%
预算（`TRIM_TARGET_RATIO`）。多出来的 30% 是同一个回合后续步骤的增长余量，所以一次
回合里前缀最多只在真正裁剪的那一步变化，provider 的 prompt cache 不会被每步打掉。
若只剩保护集（system + 最后一条 user + 最新单元）仍超限，允许超限，不会无限裁剪。

**保留规则**（不会因为预算/窗口被丢）：
1. system prompt 永远是第一条；
2. 最后一条 `user` 消息一定保留（丢了问题就没意义了）；
3. 不产生孤儿 tool 消息：assistant 消息与它产生的 tool 结果按「单元」一起丢弃，
   组装后再做一次兜底过滤，没有前置 assistant `tool_calls` 的 tool 消息会被删掉；
4. `reasoning` part 只存给 UI 看，**永远不进 transcript**（只取 `type == "text"`）。

**可观测**：`GET /api/info` 的 `context` 字段是最近一次组装的结果：

```json
{
  "context": {
    "messages": 103,          // 实际发给模型的条数（含 system）
    "chars": 38224,           // 载荷字符数（content + tool 参数）
    "limit_messages": 60,     // 本次生效的条数窗口
    "limit_chars": 200000,    // 本次生效的字符预算
    "dropped_messages": 140,  // 被窗口/预算丢弃的存储消息数（= 下面两者之和）
    "dropped_chars": 153583,
    "dropped_by_window": 140, // 本次请求排除的历史条数（体积，不参与 trigger 判定）
    "dropped_by_chars": 0,    // 只被字符预算丢掉的单元数
    "window_moved": false,    // 本步首条消息相对上一步是否变了（前缀是否真的移动）
    "trigger": "none",        // none | message_count | char_count | both
    "truncated_messages": 15, // 被截断的存储消息数
    "truncated_chars": 13735,
    "limits": {"messages": 60, "chars": 200000, "tool_output_chars": 4000, "tool_arguments_chars": 2000}
  }
}
```

非法配置（非数字、0、负数）回落默认值并打 warning，不会让 daemon 起不来。

### 6.1 每步裁剪归因（`message.completed.data.context`）

`GET /api/info` 只能看到「最近一次」，而缓存失效要回溯到**具体哪一步**被裁。因此每个
`message.completed` 事件（除 `usage_scope="turn"` 的回合汇总行）都带 `context`：

```json
{
  "type": "message.completed",
  "session": "ses_…",
  "data": {
    "message_id": "msg_…",
    "usage": {"input_tokens": 38300, "output_tokens": 412, "reasoning_tokens": 0, "cached_tokens": 1024},
    "context": {
      "messages": 60, "chars": 149027,
      "limit_messages": 60, "limit_chars": 200000,
      "dropped_messages": 9, "dropped_by_window": 0, "dropped_by_chars": 9,
      "window_moved": false,
      "floor_lost": false, "refetched": false,
      "rows_fetched": 312, "window_start": "msg_01j…",
      "trigger": "char_count", "truncated_messages": 3
    }
  }
}
```

两个字段回答两个不同的问题，不要混用：

* `dropped_by_window` 是**体积**——本次请求没带上的历史条数（例如历史 267 条、窗口 60，
  就是 207）。只要历史比窗口长它就一直 `> 0`，哪怕窗口在整个回合里被钉死、前缀一个字节
  都没变。它**不参与** `trigger` 判定。
* `window_moved` 是**前缀信号**——这一步实际发出的第一条消息 id 与上一步是否不同。
  每个会话记住上一步的第一条消息 id（跨回合保留；存在 compaction floor 时与之对齐，
  直到下一次真正触发压缩）；第一次请求没有上一步，记 `false`。只有它为 `true` 才可能
  打断 provider 的前缀缓存。

上下文健康埋点（都来自 `_transcript` 的真实执行路径）：

| 字段 | 含义 |
| --- | --- |
| `floor_lost` | 这一步「历史地板」在**第一轮取数**里找不到（触发过重取或滑动回退） |
| `refetched` | 这一步因为地板找不到而扩大了取数（`list_all_messages` / 全量重取）；每回合最多 `true` 一次，之后按已知丢失处理 |
| `rows_fetched` | 第一轮 `list_messages` 实际取回的行数（不含重取）；`floor_lost` 的判据就是它是否覆盖到了地板 |
| `window_start` | 这一步实际发出的第一条消息 id（客户端只做等值比较；老数据为 `null`） |

`floor_lost=true` 只表示「这一步的取数页没罩住地板」，不代表一定发生了缓存失效：
重取成功时前缀仍然不变（`window_moved` 仍为 `false`）；只有 `floor_lost` 并且走了滑动
回退时，后续步才会出现 `window_moved=true`。

**裁剪推进地板**：当 `dropped_by_chars > 0`（字符预算真的裁了东西）时，本回合的
`history_floor` 会推进到这一步**第一个被保留的单元**；下一步从新地板取数，不会把刚裁掉
的那 40k 又从老地板重建回来。char-trim 安全阀只在请求真正超过硬 `budget.chars` 时触发，
并一次降到 `TRIM_TARGET_RATIO=0.7` 留 30% headroom（v1.3 steer 路径与 legacy 路径一致）；
正常回合的自动压缩在**每次 provider 请求前**按水位线同步完成（§42），低于阈值时前缀逐字节
不变。因此 `trigger` 在裁剪步是 `char_count`（若同时移动了前缀则 `both`），之后回到
`none`，而不是每步都裁同一批消息或每步滑 1–5 个 unit。

`trigger` 判定（`nini_core/context.py::resolve_trigger`，由 `window_moved` +
`dropped_by_chars` 决定）：

| 值 | 判定 | 含义 |
| --- | --- | --- |
| `both` | `window_moved && dropped_by_chars > 0` | 前缀移动了，字符预算又裁了 |
| `message_count` | `window_moved` 且字符没裁 | 前缀移动了（窗口/地板滑了） |
| `char_count` | `!window_moved` 且 `dropped_by_chars > 0` | 前缀没动，但字符预算排除了消息 |
| `none` | 其余 | 前缀没动，字符预算也没丢东西 |

`dropped_messages` 保持为 `dropped_by_window + dropped_by_chars`（向后兼容）。
`dropped_by_window` 只描述「这次请求排除了多少历史」，`trigger` 只描述「前缀有没有真的
变化」；两者解耦，正是为了让「正常排除历史」（97–99% 缓存命中）不再被误报为
`message_count`。
老版本写的事件没有 `context`、或没有 `window_moved` / `trigger` 字段：读取方必须按
「未知」/ `false` 处理，不能报错（`/api/insights/context` 仍把缺失的 `trigger` 计入
`unknown`，取值集合不变）。

### 6.2 聚合接口 `GET /api/insights/context`

只读，回答一个问题：**缓存为什么失效，是哪种裁剪造成的**。数据源是 `events` 表里
带 `usage` 的 `message.completed`（排除 `usage_scope="turn"` 的回合汇总行），按 `ts`
取最近 N 天。

**只统计 Nini 原生会话**：从 opencode 导入的历史（`sessions.source IS NOT NULL`，
id 形如 `oc_…`）不计入任何统计——它们的 `message.completed` 没有 `context` 字段、
缓存语义也属于另一个客户端，混进来会把原生会话的曲线冲平（真实机器上一条 2 870 步的
导入会话就做到了）。被排除的步数单独放在 `excluded_imported` 里，口径可见、可核对。
判据只认 `sessions.source` 这一列（`nini_core/store.py`：本地行该列恒为 `NULL`），
不靠 id 前缀猜。本次不提供参数切换该行为。

```
GET /api/insights/context?days=7&limit=50
Authorization: Bearer <token>
```

| 参数 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `days` | `7` | 1–90 | 时间窗（越界 422 `unprocessable`） |
| `limit` | `50` | 1–200 | `sessions` 最多返回几条（越界 422） |

响应：

```json
{
  "window_days": 7,
  "generated_at": "2026-12-06T09:12:33.412Z",
  "steps": {"total": 2147, "measured": 1694},
  "excluded_imported": 2870,
  "cached_ratio": {"weighted": 0.278, "p50": 0.044, "p90": 0.985},
  "non_cached_tokens": {"total": 35230000, "per_turn_p50": 60000},
  "triggers": {"none": 900, "message_count": 500, "char_count": 200, "both": 94, "unknown": 453},
  "context_health": {
    "window_moved_steps": 12,
    "floor_lost_steps": 8,
    "refetched_steps": 8,
    "avg_rows_fetched": 312.5
  },
  "series": [
    {"date": "2026-12-01", "steps": 200, "cached_ratio": 0.31, "non_cached": 120000,
     "triggers": {"none": 120, "message_count": 60, "char_count": 10, "both": 5, "unknown": 5}}
  ],
  "sessions": [
    {"id": "ses_…", "title": "…", "steps": 18, "cached_ratio": 0.04, "non_cached": 419316,
     "triggers": {"char_count": 18}}
  ]
}
```

字段口径：

* `steps.total` — 窗口内带 `usage` 的步数（`message.completed` 一行 = 一次模型轮次），
  只含原生会话；`steps.measured` — 其中 `input_tokens > 0`、能算出缓存比的步数；
* `excluded_imported` — 同一窗口里因属于导入会话而被排除的步数（不参与
  `steps` / `cached_ratio` / `non_cached_tokens` / `triggers` / `context_health` /
  `series` / `sessions`）；
* `cached_ratio.weighted` — `sum(cached_tokens) / sum(input_tokens)`；
  `p50` / `p90` — 每步 `cached_tokens / input_tokens` 的分位数（Python `statistics`，
  插值法），40% 命中与 100% 命中的分布是双峰的，均值会骗人；
* `non_cached_tokens.total` — `sum(input_tokens - cached_tokens)`，即真正为缓存未命中
  付费的 token 数；`per_turn_p50` — 按回合（`turn.finished` 的 `seq` 为边界，一个回合
  可含多步）汇总后再取中位数；
* `triggers` — 五个桶之和 = `steps.total`（排除导入会话之后）；`unknown` 是老数据
  （没有 `context`、没有 `trigger`，或未来新增的取值）；
* `context_health` — 上下文健康度。`window_moved_steps` / `floor_lost_steps` /
  `refetched_steps` 是窗口内对应布尔字段为 `true` 的**原生会话**步数；
  `avg_rows_fetched` 是 `rows_fetched` 的算术平均。**每个字段各用「带该字段的步数」
  作分母**：没有这些字段的老事件直接从分子和分母里排除，不会被当成 `false` / `0`
  稀释掉信号；一个字段都没有时四项全 `0`（`avg_rows_fetched` 为 `0.0`）。`triggers`
  口径不变，新块是附加字段；
* `series` — 按 UTC 日期聚合，只含窗口内有数据的天；`sessions` — 按 `non_cached` 降序，
  只含实际出现的 trigger 键（`{"char_count": 18}`，不打印 `none: 0`）；
* 无数据（事件表为空 / 表还没建）→ `200` + 全 0 + `series: []`，不报错。

能力位：`GET /api/info` 的 `capabilities` 含 `insights.context` 时该端点才可用。
**adapter 模式下不声明**——事件在远端 adapter 里，本地聚合出来的是别人的日志，宁可不说。

### 6.3 聚合接口 `GET /api/insights/model`（模型流速，schema v10）

只读，回答一个问题：**模型这几天是变快还是变慢了，慢在哪一段**（首字 / 生成 / 收尾 /
上下文膨胀 / 错误）。数据源是 `console_calls`（一次模型调用一行，v9 建表；v10 补三个列，
见 §23.5），按 `started_at` 的 **UTC 日**聚合。

```
GET /api/insights/model?days=20&provider=<provider-id>
Authorization: Bearer <token>
```

| 参数 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `days` | `7` | 1–90 | 时间窗（越界 422 `unprocessable`） |
| `provider` | 无 | — | 可选 provider id。v10 之前的行 `provider` 为 `NULL`，**不匹配**任何具体 id，但 `coverage` 仍按全表算 |

响应：

```json
{
  "window_days": 20,
  "generated_at": "2026-12-11T13:13:41.683Z",
  "provider": null,
  "days": [
    {
      "day": "2026-12-11",
      "calls": 585,
      "errors": 2,
      "speed": {"p50": 183.7, "p75": 211.0, "p90": 237.0, "n": 260, "insufficient": false},
      "gen":   {"p50": null, "n": 0, "insufficient": true},
      "ttft":  {"p50": null, "p90": null, "n": 0, "insufficient": true},
      "e2e":   {"p50": 140.8, "p90": 215.0, "n": 583, "insufficient": false},
      "context": {"p50": 53887, "p90": 68467, "n": 583, "insufficient": false}
    }
  ],
  "coverage": {
    "from": "2026-12-08T13:25:17.754010+00:00",
    "to": "2026-12-11T13:13:20.878344+00:00",
    "window_from": "2026-11-21T13:14:27.210843+00:00",
    "instrumented_from": null,
    "truncated": true,
    "truncated_sessions": 1
  }
}
```

字段口径：

* `days[]` — **只含窗口内有记录的天**，按日期升序；没有调用的一天**不出现**（图上是断线，
  不是 0）。`day` 是 UTC 日（`started_at` 是 UTC ISO，与 §6.2 同口径）；
* `calls` — 当日全部调用行数（含失败）；`errors` — 其中 `error` 非空的**最终失败**行数
  （provider 重试成功不会多一行，因此这里**不是**抖动率）；
* `speed` — 长回复（`output >= 500`）的 `output / duration`，**含首字**，tok/s；
  `gen` — `output / (duration - first_token)`，首字之后，tok/s，要求
  `output >= 50` 且 `first_token_ms` 非空；`e2e` — 全部有输出的调用
  （`output > 0`）的 `output / duration`；`ttft` — `first_token_ms` 原值（毫秒，整数）；
  `context` — `usage.input`（**已含缓存命中**）；
* `n` — **该指标自己的**样本数（各块独立，不等于 `calls`）；`insufficient` —
  `n < 30` 时为 `true`，此时该块所有分位为 `null`（"样本不足"与"值为 0"是两回事）；
* 失败行（`error` 非空）**不进** `speed` / `gen` / `e2e` / `ttft`（计时描述的是坏掉的
  流），但**进** `calls` / `errors` / `context`（请求确实发出去了，上下文规模是真实的）；
* 语义翻译：`output`（`completion_tokens`）**已含 `reasoning`**，`input` 已含 `cached`，
  所以不能再相加（会分别重复计一次、把上下文放大约 2 倍）；这是 Nini adapter 与
  Anthropic 口径的差别，见 T690 设计稿 §2.3；
* `coverage.from` — 全表最早 `started_at`（数据真正的起点）；`window_from` — 本次窗口
  起点；`instrumented_from` — 全表第一条 `first_token_ms` 非空的行（v10 上线日），
  `null` 表示还没开始采集。三者不能合并：**历史不可回填**，TTFT 与生成阶段只能从
  `instrumented_from` 起画；
* `coverage.truncated` / `truncated_sessions` — 窗口内达到 **500 行/会话**上限的会话数
  （`console.calls` 的保留策略，见 §23.5）。达到上限意味着该会话更早的行已被丢弃，
  早期日桶可能偏低；本端点只**声明**，不改保留策略；
* `duration_ms` 优先取 v10 列（单调时钟）；v10 之前的行该列为 `NULL`，退回
  `finished_at - started_at` 的墙钟差；
* **分位算法**：`sorted[round((n-1)*p/100)]`（Python 内置 `round`，银行家舍入）。
  它**不是** `ceil(p*n)-1`，也**不是**插值——与 §6.2 的 `p50/p90`（线性插值）在同一天
  可能差一个样本，这是刻意的：两套数字各自有文档。参考实现与复算见 T693 脚本；
* 无数据（`console_calls` 不存在 / 表为空）→ `200` + `days: []` + `coverage.from: null`，
  不是 404、不是 500。

能力位：`GET /api/info` 的 `capabilities` 含 `insights.model` 时该端点才有意义。
**adapter 模式下不声明**（调用发生在远端，本地表是空的）。

### 6.4 工作区身份文件（`identity`）

`GET /api/info` 的 `identity` 是**只读**信息：home 目录下
`IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md` 四个文件是否被拼进了
system prompt（设计见 [`IDENTITY-FILES.md`](./IDENTITY-FILES.md)）。

```json
{
  "identity": {
    "files": [
      {"name": "IDENTITY.md", "status": "loaded", "bytes": 1022},
      {"name": "SOUL.md", "status": "skipped_missing", "bytes": 0}
    ],
    "chars": 2411
  }
}
```

| 字段 | 口径 |
| --- | --- |
| `files[].name` | 固定四项，顺序永远是 `IDENTITY.md`、`SOUL.md`、`USER.md`、`MEMORY.md` |
| `files[].status` | `loaded` / `truncated` / `skipped_missing` / `skipped_empty` / `skipped_not_file` / `skipped_unreadable` / `skipped_budget` |
| `files[].bytes` | 该文件实际拼入的字节数（跳过 = `0`，截断 = `8192`） |
| `chars` | 拼入后 system prompt 比默认 prompt 多出的字符数；没有加载任何文件时为 `0` |

- **没有身份文件时**返回 `{"files": [], "chars": 0}`（stub / adapter 同样如此），
  不是 `null`，客户端不需要额外判空。
- 只给文件名、状态与大小，**不返回文件内容**。
- 纯信息字段，**不新增能力位**：老客户端忽略即可。
- 文件改动在**下一次 `prompt` 时生效**（每次 prompt 前 4 次 `stat`；内容变了才重载），
  不需要重启 daemon。

---

## 7. Provider 管理（应用内配置模型，契约 §26）

`~/.nini/providers.json` 是 provider 目录的**唯一写入口**：service 内的增删改都经过
`nini_core.providers.load/save`，原子写 + 权限 `0600`。四个端点让 Web / 桌面 / 手机
完全不碰文件系统就能配置模型。

> 安全约束：**任何响应、日志、错误信息都不包含 key**（完整值不行，前缀也不行）。
> provider 只暴露 `has_key: true/false`；key 只存在于 `0600` 文件或用户自己的环境变量里。

### 7.1 列表与选择（已有，本次只增字段）

```http
GET /api/providers
→ {"default":"deepseek-mainland/deepseek-flash",
   "providers":[{"id":"deepseek-mainland","name":"DeepSeek (mainland)",
                 "base_url":"https://.../v1","has_key":true,
                 "source":"manual","enabled":true,
                 "models":[{"id":"deepseek-flash","name":"DeepSeek Flash",
                            "context":1000000,"output":384000,"reasoning":true}]}]}
```

`enabled` 是本次新增字段（老客户端可忽略）；缺失时按 `true` 处理。运行时解析顺序
（环境变量 > `providers.json` > echo）不变，`enabled=false` 只是给 UI 灰显用。

```http
GET /api/models
→ [{"ref":"deepseek-mainland/deepseek-flash","provider":"deepseek-mainland",
    "name":"DeepSeek Flash","context":1000000,"output":384000,
    "reasoning":true,"current":true}]

PUT /api/providers/default
{"model":"deepseek-mainland/deepseek-flash"}
→ {"ok":true,"default":"...","model":"deepseek-flash",
   "model_source":"file","provider_id":"deepseek-mainland"}
```

`PUT .../default` 写文件并热切换 runtime：**新会话**立即用新模型，已打开的会话保留
创建时记录的 model。

### 7.2 新增 `POST /api/providers`

```http
POST /api/providers
{
  "id": "my-gateway",              // 可选；缺省由 name slug 生成（"My Gateway" → "my-gateway"）
  "name": "My gateway",
  "base_url": "https://gateway.test/v1",   // 必填，http/https；尾斜杠会被去掉
  "api_key": "sk-...",             // 二选一；存进 0600 文件
  "api_key_env": "MY_KEY",         // 二选一；只在运行时读环境变量
  "models": [{"id":"m1","name":"M1","context":128000,"output":8192,"reasoning":true}],
  "refresh_models": true           // 可选：调用 {base_url}/models 拉清单，失败只 warning
}
→ 201
{"id":"my-gateway","name":"My gateway","base_url":"https://gateway.test/v1",
 "models":[{"id":"m1","name":"M1","context":128000,"output":8192,"reasoning":true}],
 "has_key":true,"source":"manual","enabled":true}
```

- `refresh_models=true`：以 `Authorization: Bearer <key>` 请求 `{base_url}/models`，把返回的
  `id` 合并进 `models`；已有条目（含用户填的 name/context）**不覆盖**。网络失败/401/超时
  只写 warning，**provider 照常保存**。
- 需要 key 的预设（OpenAI / DeepSeek / 智谱 / 硅基流动 / OpenRouter）未给
  `api_key` 或 `api_key_env` → `422 key_required`；Ollama 不需要。
- `id` 冲突（显式给的或 slug 生成的）→ `409 provider_exists`。
- 新增的 provider 不会自动成为默认；要生效再调 `PUT /api/providers/default`。

### 7.3 部分更新 `PATCH /api/providers/{id}`

```http
PATCH /api/providers/my-gateway
{"name":"Renamed", "base_url":"https://gw2.test/v1", "enabled":false}
→ 200  // 响应与 7.2 同形
```

- 可改字段：`name` / `base_url` / `api_key` / `api_key_env` / `models` / `enabled`。
- 只传要改的字段，**不传的字段保持原值**（改名不会丢 key）。
- `api_key: ""` 清掉文件里的 key；`api_key_env: ""` 清掉环境变量引用；
  两个字段同时给非空值 → `422 key_conflict`。
- 改到的是**默认 provider** 时，service 会调 `runtime.set_default_model(当前 default)`
  重建 runtime（新 base_url / 新 key 立即生效，同样只影响新会话）。
- 清空 body（`{}`）→ `422 validation_error`。

### 7.4 删除 `DELETE /api/providers/{id}`

```http
DELETE /api/providers/doomed
→ {"ok":true,"deleted":"doomed","default":null,
   "model":"echo","model_source":"echo"}
```

- 未知 id → `404 provider_not_found`。
- 删的是默认 provider：`default` 置空，runtime 回退到「环境变量 > echo」；
  响应里的 `model` / `model_source` 是回退后的实时状态（上例即演示模型）。

### 7.5 连通性探测 `POST /api/providers/{id}/test`

```http
POST /api/providers/my-gateway/test
→ {"ok":true,"status":200,"latency_ms":42,
   "models":[{"id":"m1"},{"id":"m2"}]}
```

- 用**已保存的配置**（含 key 优先级：文件明文 > `api_key_env`）请求 `{base_url}/models`，
  超时 **10s**。
- 失败也返回 HTTP 200，用 `ok=false` 表达，避免前端把「网络不通」当成接口坏了：

```jsonc
{"ok":false,"status":401,"latency_ms":18,"models":[],"error":"http_401"}
{"ok":false,"status":null,"latency_ms":10002,"models":[],"error":"timeout"}
{"ok":false,"status":null,"latency_ms":3,"models":[],"error":"ConnectError: ..."}  // 已脱敏
```

- `error` 只含错误类型/状态码，key 与请求头不会出现在任何字段里。

### 7.6 预设 `GET /api/providers/presets`

```http
GET /api/providers/presets
→ {"presets":[
     {"id":"openai","name":"OpenAI","base_url":"https://api.openai.com/v1",
      "api_key_required":true,"notes":"官方端点，OpenAI 兼容",
      "models":[{"id":"gpt-5","name":"GPT-5"}, ...]},
     {"id":"ollama","name":"Ollama","base_url":"http://127.0.0.1:11434/v1",
      "api_key_required":false,"notes":"本地推理，无需 key","models":[...]}
   ]}
```

内置 7 个：OpenAI / DeepSeek / 智谱 GLM / 硅基流动 / OpenRouter / Jojo / Ollama。预设只提供
`base_url` 与常见模型建议，**不含 key**；用户选定后仍需 `POST /api/providers` 自带 key。

### 7.7 错误码

| HTTP | code | 场景 |
| --- | --- | --- |
| 404 | `provider_not_found` | PATCH / DELETE / test 的 id 不在目录里 |
| 409 | `provider_exists` | POST 的 id（含由 name 生成的）已存在 |
| 422 | `invalid_base_url` | 不是 http/https、没有 host、带 query/fragment |
| 422 | `invalid_provider_id` | 显式 id 不匹配 `[A-Za-z0-9][A-Za-z0-9._-]*` |
| 422 | `key_required` | 需要 key 的预设既没 `api_key` 也没 `api_key_env` |
| 422 | `key_conflict` | `api_key` 与 `api_key_env` 同时给了非空值 |
| 422 | `model_not_found` | PATCH 把默认 provider 的当前模型从清单里删掉 |
| 422 | `validation_error` | body 缺必填字段，或 PATCH 空 body |

错误体统一为 `{"code": "...", "message": "..."}`（见 `nini_service/errors.py`）。

---

## 8. 回合失败与 `409 session_busy`

### 8.1 失败回合不残留

回合异常结束时（provider 报错、网关 404/503、内部异常）engine 保证：

1. 当前 assistant 消息以 `message.completed{error:<code>, provider_id, model}` 收尾
   （不是静默中断，也不再复用 `aborted:true`）；
2. 会话状态回到 `idle`（旧行为是 `error`，客户端会渲染成「卡住、发不出去」）；
3. 仍在等待的审批按 `deny` / `by:"system"` / `reason:"failed|aborted"` 结清并广播
   `permission.resolved`，不会留下点了没反应的弹窗；
4. `_tasks` / scope / turn 授权清理干净 —— 下一条 prompt 立刻可以发。

### 8.2 409 的 body

`POST /api/sessions/{id}/prompt` 在真有一回合在跑时返回 `409`：

```json
{ "code": "session_busy", "message": "a turn is still running for this session (12.4s)", "running_ms": 12400, "closing": false }
```

`running_ms` 由 engine 的回合开始时间算出；`message` 是给人看的句子（不再把 session id
当消息体）。客户端据此显示「上一回合仍在运行（已 N 秒），可等待或中止」，不再出现
`发送失败：<session>（HTTP 409）`。

T1157：同一 code 还有第二种语义「正在收尾」（回合任务仍在发布 `turn.finished` / 清理，
但 `turn_id` 已摘掉，持续几毫秒），此时 `closing: true`。服务端撞到收尾窗口会最多等 1 s
并自动重试一次 prompt，所以按事件/行 idle 立刻发下一句的客户端通常直接拿到 200；真在跑
仍立即 409。契约 §28.7。

### 8.3 `POST /api/sessions/{id}/force-idle`（需认证）

状态行残留（daemon 在回合中途被杀、状态写失败）但**没有活任务**时，把它复位成 `idle`：

```json
{ "ok": true, "session_id": "ses_…", "status": "idle", "previous_status": "error", "reset": true, "running": false }
```

* 有活任务 → 同样 `409 session_busy`（**绝不杀真正在跑的回合**）；
* 未知会话 → `404`；无 token → `401`；
* 客户端只在 409 的 body 表明状态不一致（`running_ms` 为 0 或缺失）时调用它，并**只重试一次**。

### 8.4 `GET /api/sessions/{id}/turn`（需认证，只读，T1157/T1158）

读当前回合生命周期，不写任何状态、不杀回合：

```json
{ "running": false, "closing": false, "since_ms": 0 }
```

- `running`：回合任务是否活着；`closing`：任务活着但 `turn_id` 已摘掉（收尾窗口，~ms）；
  `since_ms`：当前回合已运行毫秒（空闲为 0）。
- `running:false && closing:false` 就是「可以发下一句」的只读判据；客户端与脚本用它代替
  把 `POST /force-idle` 当读探针。
- 未知会话 → `404`；权限位 `sessions.read`。

## 9. 会话列表：游标分页（`before` / `next_before`）

`GET /api/sessions` 按 `updated_at DESC, id DESC` 分页；`next_before` 是**不透明**游标，
原样回传即可（不要用 `item.updated_at` 自己拼）。契约见 §27。

```bash
TOKEN=$(cat ~/.nini/workspaces/default/token)
BASE=http://127.0.0.1:4096

# 第一页：limit 默认 30，上限 200
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?limit=30" | jq '{n: (.items|length), has_more, next_before}'
# → {"n":30,"has_more":true,"next_before":"MjAyNi0xMi0wM1QwNDo0NjoxNC43MzIyMzMrMDA6MDB8c2VzX2FiYw"}

# 下一页：把上一页的 next_before 原样作为 before
CURSOR=$(curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?limit=30" | jq -r .next_before)
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?limit=30&before=$CURSOR" | jq '{n: (.items|length), has_more, next_before}'

# 最后一页：has_more=false、next_before=null
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?limit=30&before=$LAST_CURSOR" | jq '{n: (.items|length), has_more, next_before}'
# → {"n":13,"has_more":false,"next_before":null}
```

按 id 找重复（应为空）：

```bash
"$BASE/api/sessions?limit=200"  # 第一页
jq -r '.items[].id' page1.json page2.json page3.json | sort | uniq -d   # → 无输出
```

错误码：`limit=0` / `limit=abc` → `400 invalid_limit`；`before=garbage` → `400 invalid_cursor`。
不传 `before` 的响应是 `{items, pinned, has_more, next_before}`：`items` 与旧版同形，
`pinned` 是 §12 / 契约 §32 的置顶块（旧客户端忽略即可），`has_more` / `next_before` 只描述 `items`。

### 9.1 旧客户端（`before=<updated_at>`）仍可用

已发布的 Web / Mobile 把最后一条的 `updated_at` 当 `before` 发。这类值仍被接受，
服务端按「严格早于该时间戳」翻页，并回新的 `next_before`（后续请改用这个游标，它才不丢行）：

```bash
# 旧形状：Z + 毫秒
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/sessions?limit=30&before=2026-12-03T04:46:14.732Z" \
  | jq '{n:(.items|length), has_more, next_before}'
```

语义：legacy 边界没有 id，**同一毫秒内、上一页没显示过的会话会被跳过**（不会重复）；
要精确分页必须用 `next_before`。详见契约 §27.5。

### 9.2 按 agent 过滤（`agent=<id>`）

`GET /api/sessions?agent=<id>` 只回该 agent 的会话（ADR-0006），`items` 与 `pinned` 一起过滤，
和 `?project=` 对称：

```bash
# 只看内置引擎（多 agent daemon 上 id 通常是 nini）
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?agent=nini" | jq -r '.items[].agent'
# → 全是 nini（内建引擎 daemon 上就是整张列表）

# 项目 + agent 取交集：先按项目取行，再只留该 agent 的
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/sessions?project=<id>&agent=nini" | jq '{n:(.items|length), pinned:(.pinned|length)}'

# 目录里列出、但这个 daemon 没有 store 的 id（如单 adapter 上的 nini）→ 200 + 空集
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?agent=nini" | jq '{n:(.items|length)}'
# → {"n":0}

# 既不可服务、目录里也没有的 id → 404，不是空列表
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?agent=nope" | jq -r .code
# → unknown_agent
```

- **判定与 `GET /api/agents` 同一份目录（T1034）**：目录里有的 id 一定被认 —— 可服务的 id 回
  它的真实集合；目录里列出但本 daemon 不能服务的 id（单 adapter / 没有 `core` profile 的
  router 上的 `nini`）回 `200` + 空集，**不是 404**（客户端选择器就摆着这个 id）。
- 既不可服务、目录里也没有的 id → `404 {"code":"unknown_agent"}`。
  ⚠️ **写路径不是同一个状态码**：`POST /api/sessions {agent}` /
  `PATCH /api/sessions/{id} {agent}` 对「目录里有但不可服务」回 `422 agent_not_available`，
  对未知 id 回 `422 unknown_agent`，`echo` 回 `400 invalid_agent`（见 §16.3）。
- **权威口径**：判定表与兼容矩阵见 `docs/protocol/contract-v1.md` **§51**（单 agent / router /
  单 adapter 三种形状，过滤 / 创建 / 改绑三个入口）。本节是客户端速查，两者冲突时以 §51 为准。
- **不传 `agent`** → 响应与加这个参数之前逐字节一致（`{items, pinned, has_more, next_before}`，
  行内字段不变）；单 agent / 老 daemon 永远走这条。
- 分页：`before` 只描述**过滤后**的列表（`?project=` 的游标在项目内翻页，`agent` 再筛），
  不跳过也不重复。多 agent 合并列表（无游标）在没有 `project` 时是特例：服务端按
  `limit` 上限取一个较宽的窗口再筛，因此能拿到该 agent 的一整页，`has_more` 仍为 `false`。

### 9.3 agent 离线：该 agent 的行缺席，不是旧快照

多 agent daemon（agent 模式）在 adapter 侧**只存 UI 元数据**：`agent_sessions.json` 里只有
`id` / `agent` / `pinned_at`（置顶）/ `title_override`（用户改名）/ `model`（会话级模型）。
会话事实 —— `title`、`cwd`、`status`、`updated_at`、`project_id`、`path` —— **全部来自 agent 的
实时 `sessions.list`**；adapter 只把置顶、改名与 model 覆盖到 agent 的实时行上。

因此 `GET /api/sessions` 在 agent 不可用时的语义是：

- **该 agent 的行直接缺席**：`items` 与 `pinned` 里都不会出现它，客户端应显示「agent 未连接」，
  而不是拿本地旧快照假装历史还在（这正是 agent 模式二期去掉的行为）；
- 置顶 / 改名 / model 的**元数据记录仍保留在文件里**：该 agent 恢复并重新列出这条会话后，
  置顶与用户改名自动回来；
- agent 那边删掉的会话同样从列表、置顶块里消失，但 pin 记录不删除 —— 会话再次被列出时它仍置顶；
- `POST/DELETE /api/sessions/{id}/pin` 与 `PATCH /api/sessions/{id}` 的 `title` **只改本地元数据**，
  不会调用 agent 的置顶/改名；`cwd` 仍属于 agent（core）的会话事实。
- **访客归属（T845/T1040）**：guest 建的会话在元数据里多一条 `owner_code_id`（配对码的
  sha256，**永不进 wire**）与 `owner_since`（建档时那一行的 `created_at`）。会话 id 由 agent
  分配，所以「id 已被 agent 复用」时这条归属**不能跟着走**：读路径会拿 live 行的 `created_at`
  与 `owner_since` 比对（只拒「比记录更早」的行；agent 只报 `updatedAt` 时 `created_at` 会
  前进，前进是合法的，不拒），`create` 拿到一个已有归属的 id 也会直接换归属并记 warning；
  **连续两次**完整列表（`has_more:false`）里都不出现的 id 会清掉归属。
  失败方向一律是 fail-closed：宁可少一个 owner，不给错的 owner。
  归属行永不按预算淘汰（T845），所以 `agent_sessions.json` 没有硬行数上界：预期 ≤ 5000 行，
  超过只记一次 `WARNING`（`session_cache.row_ceiling`），不删表（T1008）。

---

## 10. 提示队列（`queue=true`，契约 §28）

回合运行中直接再发 prompt 会 `409 session_busy`。想「等这一回合跑完自动接着跑」，
在 body 加 `"queue": true`：服务端不写 message 行，先把问题放进会话 FIFO，返回 202。

> 想「不等回合结束、立刻改主意」用 §18 的 `delivery`（`steer` / `break`）；`queue` 仍是本节的
> 语义，`delivery:"queue"` 与 `queue:true` 等价。

```bash
# 1) 忙时入队（202；position 从 1 开始，message_id 为 null）
curl -s -X POST "$BASE/api/sessions/$SID/prompt" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"跑完上一回合后做这个","queue":true,"client_request_id":"q-001"}' | jq
# → {"queued":true,"queue_id":"q_ab12…","position":1,"message_id":null}

# 同一个 client_request_id 重试 → 同一个 queue_id（不会排两条）
curl -s -X POST "$BASE/api/sessions/$SID/prompt" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"跑完上一回合后做这个","queue":true,"client_request_id":"q-001"}' | jq
# → {"queued":true,"queue_id":"q_ab12…","position":1,"message_id":null}

# 插队：priority=true 放到队首（当前回合结束先跑它），position=1
curl -s -X POST "$BASE/api/sessions/$SID/prompt" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"这条更急","queue":true,"priority":true}' | jq
# → {"queued":true,"queue_id":"q_cd34…","position":1,"message_id":null}

# 2) 查队列（顺序=执行顺序，队首在前；不含 base64，只有 name/mime/size）
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID/queue" | jq
# → {"items":[{"queue_id":"q_ab12…","position":1,"text":"…","attachments":[],"created_at":"…"}]}

# 3) 把已排队的一条提到队首（稳定移动，其余相对顺序不变）
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/sessions/$SID/queue/q_cd34…/promote" | jq
# → {"ok":true,"queue_id":"q_cd34…","position":1,"items":["q_cd34…","q_ab12…"]}
# 不存在 / 已出队 → 404 {"code":"queue_item_not_found","message":"…"}

# 4) 删一条 / 清空全部
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/sessions/$SID/queue/q_ab12…" | jq          # → {"removed":true}
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/sessions/$SID/queue" | jq                  # → {"removed":1,"items":[…]}

# 5) abort：停止当前回合并清空队列，客户端可把 cleared 恢复成草稿
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID/abort" | jq
# → {"ok":true,"session_id":"ses_…","aborted":true,
#     "cleared":[{"queue_id":"q_ab12…","text":"跑完上一回合后做这个"}]}

# 6) 会话对象多一个只读 queue_len（缺省 0）
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID" | jq '{id,status,queue_len}'
```

- 上限 **10**：第 11 条 → `429 {"code":"queue_full"}`。
- 队列**进程内**：daemon 重启即丢失。
- 事件：`prompt.queued` / `prompt.dequeued` / `queue.cleared`，顺序按 `seq` 恢复即可。
- 不带 `queue` 的老请求在忙时仍然 `409 session_busy`（行为完全不变）。

## 11. 会话永久删除（`DELETE /api/sessions/{id}`，契约 §30）

删除是**物理删除**，不是标记删除。这条接口的副作用清单（服务端顺序执行）：

| 目标 | 处理 | 说明 |
| --- | --- | --- |
| 正在跑的回合 | 先 `abort` 并**等待结束** | 删除生效时不会再有 turn 任务写行/写事件 |
| 提示队列（§28） | 清空 | 进程内 FIFO；abort 的 `cleared` 已在删除前返回给调用方 |
| 授权作用域（§23） | 清空 | 该会话的 session / turn 授权全部丢弃 |
| `messages` / `parts` | 全删 | 含所有历史与工具调用 part |
| `permissions` | 全删 | 含 pending 与已决 |
| `events` | 全删 | 随后只 publish **一条** `session.deleted`，它是该会话唯一保留的事件 |
| `prompt_keys` | 全删 | 幂等账本不再应答一个已被删除的 message id |
| `import_state` | 导入会话解除游标 | 删掉后可重新导入（幂等语义不变） |
| `sessions` | 删行 | — |
| 上传图片 | **无引用才删** `<NINI_HOME>/uploads/<sha256>.<ext>` | 同一张图其它会话/消息还在用则保留；工作区普通文件永不删 |
| 进程内状态 | `last_turn` / 回合 id / 回合级 system / 暂存用户消息 | 同名 id 之后不会读到旧状态 |

上传引用的判定：扫描该会话**全部**消息的 `data.attachments` 与 part 的 `state`，得到
`sha256`（同时用 `up_<sha256 前 24 位>` 作为 needle）；删行后再检查**剩余**行，仍有引用就
保留文件。**其他会话仍在排队的 prompt 附件也算引用**（队列在内存、没有行）；只有
`uploads` 目录下的**直接普通文件**才是候选（拒绝符号链接与非普通文件）。

```bash
# 成功：物理删除；随后该会话的 GET/消息/快照/其图片全部 404
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID" | jq
# → {"ok":true,"session_id":"ses_…"}

# 第二次 DELETE（或本来就不存在的 id）→ 404，路由既有错误体
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE \
  -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID"
# → 404
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID" | jq
# → {"code":"not_found","message":"unknown session ses_…"}

# 图片已被删 → 读图也 404
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer $TOKEN" "$BASE/api/uploads/up_<sha256 前 24 位>"
# → 404
```

- **404 不等于失败重试**：客户端收到 `session.deleted` 后应移除该会话，不要再用旧 id 拉数据。
- 事件序列不为删除「回填」空隙：`seq` 单调，其它会话的事件不受影响（按 `seq > since` 重放即可）。
- **PTY 不随会话关闭**：`POST /api/pty` 创建的终端不绑定会话 id，无法按会话定位；
  终端仍按自身生命周期（`WS /api/pty/{id}` / daemon 退出）回收。

---

## 12. 会话置顶（`POST` / `DELETE /api/sessions/{id}/pin`，契约 §32）

置顶会话固定显示在侧边栏顶部，但**不混入** `items` 的分页排序：列表响应多一个
`pinned` 数组，`items` 只装未置顶（或超出置顶窗口）的会话。

### 12.1 置顶与取消（幂等）

```bash
# 置顶：pinned_at 变为 ISO 时间戳；已置顶再调用仍是同一个值
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID/pin" \
  | jq '{ok, pinned_at: .session.pinned_at}'
# → {"ok":true,"pinned_at":"2026-12-03T05:00:00.000Z"}

# 取消：pinned_at 变为 null；未置顶再调用也返回 200
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID/pin" \
  | jq '{ok, pinned_at: .session.pinned_at}'
# → {"ok":true,"pinned_at":null}

# 会话不存在才 404（重复置顶/取消都不是 404）
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/ses_nope/pin" | jq
# → {"code":"not_found","message":"unknown session ses_nope"}
```

- 状态**真正变化**时发一条 `session.updated`（`data.session` 是完整 Session，含
  `pinned_at`）；重复调用不产生事件。
- 置顶**不改 `updated_at`**：不会让会话在 `items` 里换位置，也不会让已签发的分页游标失效。
- 两个客户端同时 pin 同一会话：只有一个生效，存储的是首次写入的 `pinned_at`，不会重复。

### 12.2 列表：`pinned` 与 `items` 分开

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?limit=30" \
  | jq '{items: (.items|map(.id)), pinned: (.pinned|map(.id)), has_more, next_before}'
# → {"items":["ses_b","ses_a"],"pinned":["ses_fixed","ses_star"],"has_more":false,"next_before":null}
```

- `pinned`：全部置顶会话，`pinned_at DESC, updated_at DESC`，**最多 50 条**，与 `before` 无关；
  它不参与分页，`has_more` / `next_before` 也不描述它。
- `items`：**排除** `pinned` 里的会话，继续按 `updated_at DESC, id DESC` 分页。
- 超过 50 个置顶时，只有前 50 个进 `pinned`；其余仍在 `items` 中且各自保留 `pinned_at`，
  所以按 `items` 翻页不会丢会话。
- 旧客户端只读 `items` 即可；新客户端把 `pinned` 渲染在顶部固定区，其余渲染 `items`。
- `GET /api/sessions/{id}` 以及 `session.created` / `session.updated` 事件都带同一个
  `pinned_at`。能力位：`GET /api/info.capabilities` 含 `sessions.pin` 时才支持调用
  （adapter 代理运行时可能返回 `501 pin_unsupported`）。

---

## 13. 子代理会话（契约 §33）

子代理会话（subagent session）是某个父会话的子任务：有自己的消息与工具调用，
但**默认不出现在主会话列表**，父会话行显示 `↳ N 个子代理`；点开卡片看子会话的
独立时间线。客户端对子代理**只读**，不能启动/停止。协议全文见
`docs/protocol/contract-v1.md` §33。

### 13.1 列表：默认只含 root

```bash
# 默认：只返回 root（老客户端行为不变）
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?limit=30" \
  | jq '{items: (.items|map({id, kind, label, subagents: .subagent_summary.descendants}))}'
# → {"items":[{"id":"ses_parent","kind":null,"label":null,"subagents":3},
#            {"id":"ses_other","kind":null,"label":null,"subagents":null}]}

# 全部（管理视图，含子代理）
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?include=all&limit=200" \
  | jq '[.items[] | {id, kind, label, parent_id}]'

# 某个父的直接子级
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions?parent_id=$SID" \
  | jq '[.items[] | {id, kind, label}]'
```

- `include` 只接受 `root`（缺省）/ `all`，其它值 → `400 invalid_include`。
- 有子代理的会话在列表项里附 `subagent_summary`；没有子代理的会话没有该键
  （root 的旧 payload 形状保持不变）。
- `pinned` 块同样只含 root；`limit` / `before` 游标语义不变。

### 13.2 父会话详情与子级端点

```bash
# 父会话详情：带 subagent_summary
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID" | jq .subagent_summary
# → {"total":2,"running":1,"descendants":3,
#    "children":[{"id":"ses_child","label":"explore","status":"running",
#                 "started_at":"…","finished_at":null,"tool_calls":14,"tokens":8120}]}

# 直接子级（只读；与 session.subagents 的 data 同形）
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID/children" | jq
# → {"session_id":"ses_parent","total":2,"running":1,"descendants":3,"children":[…]}
```

- `children` 只列直接子级；`descendants` 是所有层级总数（折叠行用它）。
- 子代理不存在 → `404 not_found`；运行时（adapter）不支持 → `501 subagents_unsupported`。
- 能力位：`GET /api/info.capabilities` 含 `sessions.subagents`。

### 13.3 事件 `session.subagents`

父会话的事件流里收到（子代理创建 / 状态变化 / 删除时各一条，`seq` 连续）：

```jsonc
{"v":1,"seq":42,"ts":"2026-12-03T05:00:00.000Z","type":"session.subagents",
 "session":"ses_parent",
 "data":{"session_id":"ses_parent","total":2,"running":1,"descendants":3,
         "children":[{"id":"ses_child","label":"explore","status":"running",
                      "started_at":"…","finished_at":null,"tool_calls":14,"tokens":8120}]}}
```

客户端只靠这条事件更新折叠行，不必加载子会话。子代理自己的 `message.*` /
`tool.*` 事件仍挂在子会话 id 下，**不会**进入父会话时间线。

### 13.4 删除与导入

- `DELETE /api/sessions/{parent}` → **级联删除**该父的所有后代（含多级嵌套），
  每个被删会话各发一条 `session.deleted`。
- `nini import opencode` 把源 `session_v2.parent_id` 映射为子代理；报告区分根/子代理：
  `753 个会话（其中 646 个子代理 / 107 个根）`，`--json` 含
  `sessions_root` / `sessions_subagent` / `subagents_imported` / `orphaned_parents`。
- 父不存在（孤儿）的会话降级为 root 并计入 `orphaned_parents`。
- `nini import opencode --relink`：只回填已导入行的 `parent_id`/`kind`/`label`，
  不重复插入、不重读消息、幂等；报告 `扫描 766 · 回填 646 · 已是根 107 · 未匹配 N`。

### 13.5 端到端实测

本章的每条结论都有一次真实服务的跑批兜底（退出码 0 = 全部成立）：

```bash
# 真 service + 真 nini_core runtime + 真 sqlite + 真 WS，脚本化模型调 `task`
uv run python scripts/e2e_subagent_task.py          # --verbose 看每步耗时，--dump-events P 存原始 WS 帧
```

它走的是 Web/Mobile 真正说的那条路（HTTP + `/ws`），逐步断言：`task` 先卡在
`permission.requested(tool=task)`；`POST /api/permissions/{id}` 放行后才真建出子会话
（一行 `kind=subagent`，不是内层循环）；`/children` 报出它；子级在默认列表里隐藏、
`include=all` 才出现；父行带 `subagent_summary`；父 transcript 里只有**摘要**（子会话的
正文只出现在卡片输出里，不再作为父自己的话），子会话正文留在子会话；父流上 `session.subagents`
照发而子事件不进父时间线；`seq` 单调；服务日志无 traceback、无 500。

---

## 14. 会话改名、改目录与换模型（`PATCH /api/sessions/{id}`，契约 §35 / R2.2 / §35.5）

`title` 从「只能创建时给」变成「可以改」，R2.2 起同一个 PATCH 还能改 `cwd`，§35.5 起还能改
`model`；三个字段都**只动自己**：`updated_at`、`pinned_at`、`status` 一律不动。这条不是洁癖——`items` 按
`updated_at DESC, id DESC` 排序，`before` / `next_before` 游标也是它算出来的；一次编辑如果
顺手更新 `updated_at`，会话会在列表里跳到顶部，正在翻页的客户端还会漏行。

### 14.1 改名（只动 title）

```bash
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"title":"周报整理"}' "$BASE/api/sessions/$SID" | jq
# → {"session":{"id":"ses_01H…","title":"周报整理","cwd":"/w","model":"m",
#               "status":"idle","pinned_at":null,
#               "created_at":"2026-12-04T10:37:38.189Z",
#               "updated_at":"2026-12-04T10:37:38.189Z","queue_len":0}}
```

- 响应体是 `{"session": Session}`，与 `GET /api/sessions/{id}` 同一 dump（含
  `subagent_summary`、`queue_len`，有回合历史时还有可选 `last_turn`）。
- 标题规则：`strip()` 后 **1..200** 字符。空白 / 超长 →
  `422 {"code":"invalid_title","message":"title must be 1..200 characters after trimming"}`。
- R2.2 起，请求体里**一个字段都没有**（`{}` / `{"title":null}` / `{"cwd":"  "}`）→
  `422 {"code":"invalid_patch"}`：那是「忘了带 body」，不是「想改空标题」。
- 未知会话 → `404 {"code":"not_found","message":"unknown session …"}`。
- 改成同一个标题（strip 后相同）也返回 `200`，状态无变化、无事件。
- 标题真正变化时发一条 `session.updated`（`data.session` 是完整 Session），别的端据此刷新。

```bash
# 边界：201 个字符
python3 -c 'print("x"*201)' | jq -R '{title: .}' \
  | curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
      -d @- "$BASE/api/sessions/$SID" | jq -c
# → {"code":"invalid_title","message":"title must be 1..200 characters after trimming"}
```

### 14.2 为什么 `updated_at` 不变（用固定时间戳验）

```bash
BE=$(curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SID" | jq -r .updated_at)
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"title":"改了名也不上浮"}' "$BASE/api/sessions/$SID" \
  | jq --arg be "$BE" '{title: .session.title, same_updated_at: (.session.updated_at == $be)}'
# → {"title":"改了名也不上浮","same_updated_at":true}
```

置顶会话同样：`pinned_at` 原样返回，`pinned` 块的顺序不变。

### 14.3 改目录（R2.2，只影响后续回合）

```bash
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"cwd":"/Users/jerry/other-repo"}' "$BASE/api/sessions/$SID" | jq '{cwd:.session.cwd, updated_at:.session.updated_at}'
# → {"cwd":"/Users/jerry/other-repo","updated_at":"2026-12-04T10:37:38.189Z"}   # 时间戳没变
```

- 语义：**只改后续回合的工作目录**；历史消息不重写，工具/终端下次从这个目录开始。
- 校验与 `POST /api/sessions {"cwd"}` 同一个集合（§15.2）：`403 root_not_allowed`
  （body 带 `hint` / `path`），不是目录 → `422 unprocessable`。
- 同时刷新 `sessions.project_id` / `sessions.path`（按 §15.4 的口径：`path` 是 cwd 相对
  该根的路径，正好在根上时是 `""`），所以会话在列表里归到新的项目。
- `title` + `cwd` 可以一起给：**只发一条** `session.updated`；`updated_at` 仍不变。
- 能力位：`sessions.rename` 决定能否 PATCH；`cwd` 需要运行时实现 `update_session`，
  否则 `501 {"code":"cwd_unsupported"}`（只改 title 的旧运行时照旧可用）。

### 14.4 能力位与中继

- `GET /api/info.capabilities` 含 `sessions.rename` 时才可调用；运行时（adapter 代理）
  不支持 → `501 {"code":"rename_unsupported"}`。
- 中继模式：SDK 把 `PATCH /api/sessions/{id}` 原样放进 §15 的 `rpc` 帧（`method` 就是
  `PATCH`，`path` 是 `/api/sessions/...`），service 在自己的 ASGI 应用里派发，语义与直连
  完全一致；adapter 侧对应方法是 JSON-RPC `sessions.rename`。
- SDK：
  - Python：`await client.update_session(sid, title="新的名字")`、
    `await client.update_session(sid, cwd="/Users/jerry/other-repo")`（两者可同时给）
    → Session dict；`await client.set_pin(sid, True)` / `set_pin(sid, False)` → Session dict。
  - TS：`await client.updateSession(id, { title })`、`await client.setPin(id, true)` → `Session`。

### 14.5 换模型（§35.5，只影响后续回合）

```bash
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"model":"mainland/deepseek-flash"}' "$BASE/api/sessions/$SID" \
  | jq '{model:.session.model, updated_at:.session.updated_at}'
# → {"model":"mainland/deepseek-flash","updated_at":"2026-12-04T10:37:38.189Z"}   # 时间戳没变
```

- **为什么需要它**：每个回合按**会话行自己的 `model`** 路由 provider。客户端的模型选择器
  原来只调 `PUT /api/providers/default`，而那个端点明确「只影响新会话、从不改写已有行」
  （§26）——所以老会话里换模型等于什么都没发生。想换已有会话，就写这一行。
- 语义：**只影响后续回合**。正在跑的回合在开始时已经绑定 provider，切模型不会换掉它，历史
  消息也不重写（与 `cwd` 同一类语义）。
- 校验：ref 必须是 `provider/model` 且能在 `providers.json` 里路由到 provider；格式不对 →
  `422 {"code":"invalid_model_ref"}`，catalogue 里没有（或该 provider 不列这个 model）→
  `422 {"code":"model_not_found"}`，与 `PUT /api/providers/default` 同一套码。**被拒时行不被
  修改**。
- 只给 `model`（不带 title/cwd）是合法 PATCH；`{}` 仍是 `422 invalid_patch`。
- 模型真正变化时发一条 `session.updated`；`title` + `cwd` + `model` 可同一次给（title/cwd 一条
  事件、model 一条事件），`updated_at` 仍不变。
- 能力位：`GET /api/info.capabilities` 含 `sessions.model` 才能用（core 有
  `set_session_model` 即宣告）；老 daemon 不宣告 → 客户端按旧行为（只对新建会话生效）；
  运行时缺 hook → `501 {"code":"model_switch_unsupported"}`。
- SDK 未加新方法：继续用 `update_session` 的 dict 通道（`{"model": ref}`）或直接发 PATCH。

## 15. 多根工作区（`GET/POST/DELETE /api/workspaces`，R1 + R2/R4）

服务端曾经只有**一个**可写根（`serve --workspace`），于是

```bash
cd ~/my-other-repo && nini        # 新会话的 cwd 被静默改成 workspace
cd ~/my-other-repo && nini run …  # POST /api/sessions {"cwd": …} → 403 escapes the workspace
```

R1 把「写权限」对齐到数据模型：可写根集合 = `workspace ∪ projects.path`；R2 让文件 API 也能
按根读写，R4 补上「取消登记」与客户端的提示。

### 15.1 列出与登记

```http
GET  /api/workspaces
→ {"roots": [{"id","path","name","git_common_dir","remote","created_at","last_used"}], "workspace": "..."}

POST /api/workspaces
{"path": "/Users/jerry/my-other-repo", "name": "我的项目"}   # name 可选
→ 200 {"root": {...}}
```

- **只接受 loopback**（`127.0.0.1` / `::1`）；其它来源 → `403 {"code":"local_only"}`。
  中继对端不能扩大本机可写范围。
- `path` 必须是**已存在的目录**（`realpath` 之后判断），否则 `422`。
- **幂等**：同一个 realpath 再登记只刷新 `last_used`，`id` / `created_at` 不变；
  行写进 `projects` 表（`id = sha256(realpath)[:12]`，`name = "<basename>-<id[:8]>"`，
  与 v5 导入口径一致），重启后依旧有效。
- 能力位：`GET /api/info.capabilities` 含 `workspaces`。

#### `name`：可选的项目显示名（新建弹窗的「名称」）

| 输入 | 处理 | 结果 |
| --- | --- | --- |
| 未提供（缺键 / `null`） | 不碰现有名字：首次登记用默认名，重复登记**保留**已存的名字 | `200` |
| `"我的项目"` | `strip()` 后写入 `projects.name`；重复登记同名路径 → **改名**（`id` / `created_at` 不变） | `200` |
| `"   "`（strip 后为空） | 视为未提供 | `200`（默认名 / 原名） |
| 长度 > 64（strip 后） | `422 {"code":"validation_error","message":"name: … 1..64 …"}` | 422 |
| 含控制字符（`Cc`，如 `\n` `\t` `\x00` `\x7f`） | `422 {"code":"validation_error"}` | 422 |

- 长度按**字符**计（`len()`，不是字节），区间 `1..64`。
- 幂等语义一句话：**`name` 提供就覆盖，不提供就不动**——重复登记绝不会清空用户改过的名字。
- 回读：`GET /api/projects` 与 `GET /api/workspaces` 的 `name` 都是这里设置的值；
  `POST` 的响应 `{"root": {...}}` 也直接带回它，客户端不必再猜。
- 老客户端只发 `{"path"}`：行为与之前完全一致（默认名），不需要升级。

### 15.2 取消登记（`DELETE /api/workspaces`，R4.1）

```http
DELETE /api/workspaces?path=/Users/jerry/my-other-repo[&force=true]
→ 200 {"ok": true, "removed": true, "path": "…", "root": {...}}
```

- **只接受 loopback**，与登记同一条规则；**幂等**：路径本来不在集合里 →
  `{"removed": false}`（重试不会报错）。
- daemon 自己的 `workspace`（`serve --workspace`）永远是可写根 → `409 {"code":"workspace_not_removable"}`。
- **还有会话的 cwd 在该根下 → 默认拒绝**：`409 {"code":"root_in_use"}`，body 带前 5 条：

```json
{"code":"root_in_use",
 "message":"6 session(s) still work in /Users/jerry/my-other-repo; …",
 "details":{"total":6,"sessions":[{"id","title","cwd","updated_at"} × 最多 5]},
 "hint":"nini workspace remove /Users/jerry/my-other-repo --force"}
```

- `force=true` **只从根集合移除**：不删会话、不改 `sessions.cwd`；那些会话只是暂时不可写，
  重新 `POST /api/workspaces` 就恢复。

### 15.3 `cwd` 校验

`POST /api/sessions {"cwd": …}` 与 `POST /api/pty {"cwd": …}` 都按同一个集合校验：

- `workspace` 本身及其子目录 → 通过（无需登记）；
- 已登记项目根及其子目录 → 通过；
- 其它路径（含 `..` 穿越、指向根外的符号链接）→ `403 {"code":"root_not_allowed"}`，
  `message` 里带被拒路径与登记方法：

```json
{"code":"root_not_allowed","message":"/tmp is not inside the daemon workspace or a registered project root; start nini in that directory, or register it with POST /api/workspaces {\"path\": \"/tmp\"} (nini workspace add <path>)"}
```

PTY / `PATCH /api/sessions {"cwd"}` 走同一个错误：R4.2 起 body 里还多两行可直接展示的字段
（旧服务端只有 `code`/`message`，客户端向后兼容）：

```json
{"code":"root_not_allowed",
 "message":"/tmp is not inside the daemon workspace or a registered project root; …",
 "hint":"nini workspace add /tmp",
 "path":"/tmp"}
```

WS（`pty.open` 控制帧）的 error 帧带同样的 `hint`/`path`。客户端只显示这一行提示，
**不会**自动把终端切到父根或 workspace——那会把「这个目录丢了」藏起来。

### 15.4 文件 API 按根解析（`?root=`，R2.1）

`/api/files/*` 全部接受可选查询参数 `root=<abs path>`：

```bash
curl -s "$BASE/api/files/content?path=src/main.py&root=/Users/jerry/my-other-repo" | jq -r .content
curl -s "$BASE/api/files/tree?path=.&depth=1&root=/Users/jerry/my-other-repo" | jq -c '.children[].path'
curl -s -X PUT -H "...": -d '{"path":"notes.md","content":"hi"}' \
  "$BASE/api/files/content?root=/Users/jerry/my-other-repo"
```

- **省略 `root` = workspace**，与 R2 之前逐字节一致（老客户端不受影响）。
- `root` 必须通过 `RootSet.contains()`（即 `workspace ∪ projects.path` 之内）：
  - 不在集合内 → `403 {"code":"root_not_allowed","hint":"nini workspace add …","path":"…"}`；
  - 不是目录 → `422 unprocessable`。
- 给了 `root` 时：**相对路径**按该根解析（返回的 `path` 也是相对该根的），**绝对路径**
  必须落在该根内，否则仍是 `403 {"code":"forbidden"}`（`..`、指向根外的符号链接同理）。
- `path` 相对 `root` 解析，根自己写作 `.`；注意这与会话归档用的 `sessions.path` **写法不同**
  ——后者在项目根上是空串 `""`（见 §14.3）。
- 能力位：`GET /api/info.capabilities` 含 `files.roots`。

### 15.5 CLI 自动登记

`nini`（TUI 新建会话）与 `nini run` 在创建会话前，把 `projects.host_root()`（git 根，
否则当前目录）`POST` 到 `/api/workspaces`，随后以 `cwd=os.getcwd()` 创建会话；
所以 `cd ~/my-other-repo && nini` 的会话就属于那个仓库。

- 失败是 **best effort**：旧服务端（404）静默跳过，行为与 R1 之前完全一致；其它错误只在
  终端提示一行，不阻断。
- 被服务端拒绝时，`nini run` 提示「路径不在已登记的项目根内」+ 登记方法；TUI 用同一个
  文案弹出 toast。R4.2 起优先用服务端 body 里的 `hint`（一行、措辞与 Web 一致）。

### 15.6 `nini workspace list|add|remove`

```
nini workspace list              # 根 + last_used + 是否当前 workspace（`*`）/ 当前目录所在根（`›`）
nini workspace add [<path>]      # POST /api/workspaces（幂等，默认当前目录）
nini workspace remove <path> [--force] [--yes]
```

- `remove` 的安全规则与服务端一致：**还有会话的 cwd 在该根下时默认拒绝**，列出前 5 条并给出
  `--force`；`--force` 只取消登记（不删会话、不改 cwd）。
- daemon workspace 不可移除；旧服务端（没有 `/api/workspaces`，404）→ 明确提示
  「服务端版本不支持」。
- 注意：`nini workspace ls|new|use|rm` 管理的是 `$NINI_HOME` 下的**工作区（profile）**，
  `list|add|remove` 管理的是 daemon 的**可写项目根**——两套东西，同一组命令。

## 16. 多 agent 路由（ADR-0006）

一个 daemon 可以同时接入多个 agent。配置写在 `[runtime]` 的 `[[runtime.agents]]`
（见 `docs/ADAPTER.md` §10）；本节只写客户端可见的 REST 面。

### 16.1 `GET /api/info` 的 `agents` 与能力位

多 profile 时：

```jsonc
{
  "runtime": "adapter",
  "capabilities": ["...", "agents.multi", "agents.items"],
  "agents": {
    "items": [
      {"id": "nini", "name": "Nini", "transport": "core",
       "default": true, "running": true, "pid": null, "capabilities": {}, "error": null},
      {"id": "opencode", "name": "OpenCode", "transport": "stdio",
       "default": false, "running": false, "pid": null, "capabilities": {}, "error": null}
    ],
    "default": "nini"
  }
}
```

- 单 profile（旧行为）→ **没有** `agents` 字段，`capabilities` 也**不含** `agents.multi`，
  客户端据能力位决定是否展示 agent 选择。
- `agents.items` 表示 `items[].id` 在**可服务时**可以直接作为 `POST /api/sessions` 的
  `agent`；目录里列出但本 daemon 不能承载的 id（例如没有 `core` profile 的 router 上的
  `nini`）会得到 `422 agent_not_available`（判定见 §16.3 / contract-v1 §51）。
  `transport = "core"` 的一行是 daemon 内置 runtime（`pid` 为 `null`）。
- `running`/`pid` 反映 agent 进程现状；懒启动，第一次用到才拉起。

### 16.2 `GET /api/agents`

返回 `{items, default}` —— **唯一的 agent 目录**（多 agent router 与 `/api/info.agents`
同形；单 agent daemon 也有目录，返回内置引擎行 `[{id: "nini", ...}]`，返回 `200`，
旧版「单 agent daemon 没有目录 / 404」已移除）。`?agent=` 过滤、创建 / 改绑（§16.3）、
agent 历史（§16.4）都读这一份目录，口径见 `docs/protocol/contract-v1.md` §51。

内置 Nini 行带 `"model"`（T818：选择器里那一行只读/下拉用的模型）：

- 配置了真实 provider → 回该模型名（如 `"deepseek-flash"`）；
- **未配置 provider**（运行时回退到演示引擎）→ `"model": null`。`echo` 是保留字
  （引擎 id + 演示 provider 的模型名），**不出现在任何客户端载荷里**；
  `GET /api/info` 的 `model` / `model_source` 同理置 `null`，客户端按自己的
  `model_source ?? 'echo'` 兜底继续标注「演示模型」。唯一保留的 `echo` 标记是能力位
  `agent.echo`（协议 token，非模型名）。

```bash
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7654/api/agents
```

### 16.3 `POST /api/sessions` 的 `agent`

```jsonc
{"title": "on doubao", "agent": "doubao"}
```

- 响应与 `GET /api/sessions/{id}`、`snapshot.session` 都带 `"agent": "doubao"`。
- 不传 `agent` → 绑到 `default`（单 agent runtime 走它自己的 id）；老数据
  （`sessions.agent` 为空）不输出该字段。
- 绑定是持久的：同一会话后续 `prompt`/`abort`/`snapshot` 都路由回该 agent，事件信封
  额外带 `"agent": "<id>"`。
- **显式 `agent` 的判定（T1034 / T1049，与 `?agent=` 同源，权威表见 contract-v1 §51）**：

| 请求里的 id | 状态码 | `code` | 说明 |
| --- | --- | --- | --- |
| 可服务（router 的 profile、单 adapter 自己的 id、内建引擎 `nini`） | `201` | — | 行绑到该 agent |
| 目录里有但不可服务（单 adapter / 无 `core` profile 的 router 上的 `nini`） | `422` | `agent_not_available` | **不写任何东西**，不静默吸附到别的引擎 |
| 既不可服务、目录里也没有 | `422` | `unknown_agent` | 不写任何东西 |
| `echo`（保留字） | `400` | `invalid_agent` | 先于能力探测；`PATCH` 同 body |

- **单 adapter daemon 的可服务集合**是它自己的 id（旧配置 `"default"`，或配置的 `"ext"`）：
  `"nini"` 出现在目录里但不可服务 → `422 agent_not_available`，其它 id → `422 unknown_agent`。
- `PATCH /api/sessions/{id} {"agent": ...}` 复用同一判定与错误码（`422 agent_not_available`
  / `422 unknown_agent` / `400 invalid_agent`）；运行时没有 `bind_session_agent` 时，
  对**可服务** id 的改绑回 `501 agent_switch_unsupported`（`422` 判定仍先于 `501`）。
- 手写客户端照此实现的机器可读表（测试读取，见 `apps/nini-service/tests/test_api_doc_agents_guard.py`）：

<!-- agents-status-table:start -->
```json
{
  "GET /api/sessions?agent=<id>": {
    "servable": {"status": 200, "code": null},
    "listed_unservable": {"status": 200, "code": null},
    "unknown": {"status": 404, "code": "unknown_agent"}
  },
  "POST /api/sessions": {
    "servable": {"status": 201, "code": null},
    "listed_unservable": {"status": 422, "code": "agent_not_available"},
    "unknown": {"status": 422, "code": "unknown_agent"},
    "echo": {"status": 400, "code": "invalid_agent"}
  },
  "PATCH /api/sessions/{id}": {
    "listed_unservable": {"status": 422, "code": "agent_not_available"},
    "unknown": {"status": 422, "code": "unknown_agent"},
    "echo": {"status": 400, "code": "invalid_agent"}
  }
}
```
<!-- agents-status-table:end -->

### 16.4 agent 自己的历史：浏览与接入（adopt）

某个 agent 本来就有自己的历史（本机所有 `opencode` CLI 会话、某个聊天 App 的旧线程）。
Nini 的会话列表只含 Nini 创建的会话（否则点开是「还没有消息」），这些历史通过下面两个
端点单独提供：**先浏览，再接入**。接入后它就是一个普通 Nini 会话 —— 但**不是复制**：
会话 id 原样复用、归属仍是这个 agent，后续对话直接在这个 agent 的线程上继续。

前提：该 agent 的适配器实现了 `sessions.remote` / `sessions.adopt`（`docs/ADAPTER.md` §3），
`GET /api/info.capabilities` 才会出现 `agents.history`。

#### 浏览：`GET /api/agents/{id}/sessions`

```bash
# 第一页（默认 50，上限 200；默认只含 cwd 在 daemon workspace 下的会话）
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/agents/opencode/sessions?limit=2" | jq
# → {"items":[
#      {"id":"ses_own_2","title":"second chat","cwd":"/Users/me/proj/nini-app",
#       "created_at":"2026-12-02T00:00:00.000Z","updated_at":"2026-12-02T00:00:00.000Z",
#       "messages":2},
#      {"id":"ses_own_1","title":"first chat","cwd":"/Users/me/proj/nini-app",
#       "created_at":"2026-12-01T00:00:00.000Z","updated_at":"2026-12-01T00:00:00.000Z",
#       "messages":1}],
#    "has_more":true,"next_before":"MjAyNi0xMi0wMlQwMDowMDowMC4wMDBafHNlc19vd25fMg"}

# 下一页：原样回传 next_before
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/agents/opencode/sessions?limit=2&before=$NEXT" | jq

# 看这个 agent 在同一台机器上的**全部**历史（含其他项目）：必须显式 opt-in
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/agents/opencode/sessions?scope=all" | jq
```

- `items` 是 **agent 自己的**会话，不含 Nini 创建的、也不含已接入的；`messages` 是条数，
  agent 知道才带（缺省就没有这个键）。
- **`scope` 默认 `workspace`（隐私）**：只返回 `cwd` 等于 daemon workspace 或在其下的会话
  （`realpath` 前缀比较，没有 `cwd` 字段的行不返回）。agent 的历史是整个机器范围的
  —— 本机所有 `opencode` 会话、其他项目的线程都在里面 —— 默认把它们挡在外面，
  免得「来自该 agent」的标签页一点就翻到别人的项目。
  `?scope=all` 是**显式的「不做目录过滤」**：不再按 cwd 裁剪，返回该 agent 的全部原生会话
  （`cwd` 参数此时被忽略）；其它值 → `400 invalid_scope`。
  注意：`scope` 只是**产品默认值**，不是 ACL —— 持有 token 的客户端仍然可以显式
  `scope=all` 看到该 agent 的全部原生会话，按用户/工作区隔离需要后续的鉴权层。
- **`include_subagents` 默认 `false`**：agent 会把自己的会话和**子代理会话**（用户在某个
  回合里派出去的子任务）列在同一份历史里——opencode 上实测 84/100 行是子代理。它们不属于
  用户的会话列表，默认隐藏；`?include_subagents=true` 才放出来（排障用）。
  子代理会话的 id 仍然可以直接导入（`POST …/sessions/import`），不受该默认值影响。
- 分页与 `GET /api/sessions` 同一个信封：`limit` + 不透明 `before` → `has_more` /
  `next_before`；`before` 也可以用上一页最后一行的 `id`。计数是**过滤之后**的行数
  （`scope=workspace` 的分页不会因为机器上还有别的项目而偏短）。
- 未知 agent（既不可服务也不在目录）→ `404 {"code":"unknown_agent"}`；目录里列出但本 daemon
  不可服务（如单 adapter 上的 `nini`）或不支持 `sessions.remote` → `501
  {"code":"agent_history_unsupported"}`（判断同 §9.2 / contract-v1 §51）。**不需要**先绑定
  会话——这是列表场景。

#### 接入：`POST /api/agents/{id}/sessions/adopt`

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":"ses_own_2","title":"接续的会话"}' \
  "$BASE/api/agents/opencode/sessions/adopt" | jq
# → {"session":{"id":"ses_own_2","title":"接续的会话","cwd":"/Users/me/proj/nini-app",
#               "agent":"opencode","status":"idle","created_at":"…","updated_at":"…"},
#    "already":true}

# 重试 / 重复点「继续对话」：同一个 id 不会新建任何东西
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":"ses_own_2"}' "$BASE/api/agents/opencode/sessions/adopt" | jq .already
# → true
```

- **agent 模式下这是「绑定并打开」**：agent 自己的会话列表就是唯一索引，会话 id 本来就存在、
  `sessions.list` 已经能看到它，第一次读历史直接 `session/load` 回放。所以端点不再复制任何东西，
  也不再在本地写一条会话行；`title` 只作为本地 `title_override` 保存。
- `already` **恒为 `true`**：本地没有「第一次导入」这个状态可以区分（没有本地副本），
  保留这个字段只是让老客户端继续能读。

- **这是「接入（adopt）/ 继续对话」，不是「复制」**：会话还是这个 agent 的，Nini 只是把它
  登记成一个可以在这里打开的会话。**不会把历史复制成一份新会话**。
- **Nini 会话 id 就是 agent 的会话 id**（原样复用），所以重试指向同一行；
  响应再带 `"agent": "<id>"`，后续 `prompt`/`messages`/`snapshot` 按绑定路由回该 agent。
- **历史与对话都在 agent 那边**：第一次读历史时，ACP 桥接器用 `session/load` 把 agent 的
  记录回放一次，只落到本地缓存用于渲染；之后的每次 `prompt` 都由 Nini 通过 ACP 发给
  agent 本身，继续的就是这条原生线程。
- `title` 可选；缺省沿用 agent 那边的标题，给了就记成本地 `title_override`。
- 去重判据只有一个：**agent 自己那份会话表**（ACP 桥接器是 `sessions.list`）；本地不保存会话行，
  所以没有「是否已导入」的额外状态。
- `/import` 是本端点的**弃用别名**（`deprecated alias of /adopt`）：语义同样是 adopt 而不是
  copy，实现与响应逐字段相同，只为老客户端保留，新客户端请用 `/adopt`。
- 与 `nini import opencode`（`docs/IMPORT_OPENCODE.md`）的区别：那条命令是**迁移**
  —— 把 opencode 的历史复制成 Nini 自己的新会话（id 变成 `oc_*`）；本端点不做迁移，
  也不复制任何东西。
- 接入后行为：
  - 立刻出现在 `GET /api/sessions`（行来自 agent 的实时列表）；
  - `GET /api/sessions/{id}/messages` 按正常首次加载逻辑读历史（ACP 桥接器在这里
    `session/load` 一次，落 sqlite 后再分页）；
  - agent 那边把它删了以后，该行从 `GET /api/sessions` 消失（agent 是唯一事实来源）；
    本地只有置顶/改名元数据，不会把旧行留下来。
  - **`DELETE /api/sessions/{id}` 只删 Nini 侧绑定与 UI 元数据**，不调用 agent 的删除：
    agent 的原生历史不受影响，删完还能在 `GET /api/agents/{id}/sessions` 里看到并再次接入。
- 错误：未知 agent（既不可服务也不在目录）→ `404 unknown_agent`；agent 不可服务或不支持
  （没有 `sessions.adopt`）→ `501 agent_history_unsupported`；agent 不认识这个会话 id →
  `404 not_found`。

---

## 17. 授权作用域与工具轮次上限（契约 §23 / §24）

一个任务里连续弹十几次审批，和「跑满 8 轮就悄悄停」，是同一类问题的两面：**服务端没有地方
记住「你刚才已经同意过」**。§23 把同意拆成三种作用域，§24 把轮次上限从 8 提到 32 并让它
**可见**。

### 17.1 `POST /api/permissions/{id}` 的 `scope`

```bash
# 只批这一次（默认，等价于旧客户端）
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"decision":"allow"}' "$BASE/api/permissions/perm_1" | jq

# 本会话内，write 这个工具不再问
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"decision":"allow","scope":"session"}' "$BASE/api/permissions/perm_1" | jq

# 本回合内，write 这个工具不再问
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"decision":"allow","scope":"turn"}' "$BASE/api/permissions/perm_1" | jq

# 本回合内，**所有工具**都不再问（UI 的「本轮全部允许」）
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"decision":"allow","scope":"turn","tool":"*"}' \
  "$BASE/api/permissions/perm_1" | jq
# → {"ok":true,"request_id":"perm_1","decision":"allow","status":"resolved",
#    "by":"cli","scope":"turn","tool":"*"}
```

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `decision` | `allow` \| `deny` | 必需 |
| `by` | `cli` \| `web` \| `mobile` | 谁点的，默认 `cli` |
| `scope` | `once`（默认）\| `turn` \| `session` | `deny` 忽略它 |
| `tool` | 工具名 \| `"*"` | 缺省 = 这条请求自己的工具；`"*"` 只在 `allow` 时有意义 |

**生效规则**（服务端内存表，重启即失效）：

| 键 | 生命周期 |
| --- | --- |
| `session:<会话>:<工具>` / `session:<会话>:*` | 会话删除时清（`DELETE /api/sessions/{id}`） |
| `turn:<会话>:<回合>:<工具>` / `turn:<会话>:<回合>:*` | 回合结束（idle / abort / 失败）即清 |

- 命中作用域表时**不发 `permission.requested`**，直接放行并补一条
  `permission.resolved{decision:"allow", by:"policy", scope, tool}`。
  `by="policy"` 表示「这是之前那个决定的延续」，**不是**某个人此刻点的。
- `tool` 与请求本身不一致时会被忽略（给 `write` 批的 scope 不会顺手放行 `bash`）；
  `tool="*"` 是唯一能放宽的写法。
- `turn` 作用域需要**活跃回合**：没有回合时的 `scope:"turn"` 不落表，事件里如实回显
  `scope:"once"`，UI 不会显示一条并不存在的规则。
- 配置层 `auto_allow`（read / grep / glob、MCP 的 `autoApprove`）**优先**：这些工具连
  `permission.resolved` 都不发。
- 非法 `scope` → `422 {"code":"validation_error"}`，请求保持 pending；重复决议仍按 §2.3
  返回库里的**当前状态**，不会因为第二次带了 `scope` 就改写已生效的决议。
- `GET /api/info.capabilities` 含 `permission.scope`，客户端可据此决定是否渲染作用域选项；
  `permission.requested` 里的 `request.scope_options` 固定是 `["once","turn","session"]`。
- `request.author`（T1109，可选）说明**谁开启了这一轮**：`{kind:"host"}` 或
  `{kind:"guest", id, label}`；缺省表示无法判断。只有主机能批一条由访客回合触发的
  审批（访客请求得 `403 host_only_approval{capability, approval_id}`，弹窗保持
  pending）；缺省/`unknown` 也按主机处理（老 adapter 的安全默认值）。
- `permission.requested.data.host_only`（T1110，布尔，缺省 `false`）：服务端派生的判定位，
  `true` 表示**只有主机能批**。访客端（Web / Mobile / CLI 非 `host` 角色）读到 `true` 时
  只显示「等待主机批准」状态，不产生可点的批准按钮；主机端仍可正常批准。
  旧客户端忽略未知字段 → 行为不变（服务端照旧 `403 host_only_approval`，安全）；
  旧 daemon 不发该字段 → 按 `false` 读。权威定义见 contract-v1 §43.5.2。

### 17.2 轮次上限：`max_iterations`（默认 32）

```bash
NINI_MAX_ITERATIONS=64 nini serve     # 环境变量覆盖，默认 32
```

预算 / 检查点参数（`max_iterations`、`max_auto_continues`、`turn_budget_seconds`、
`turn_budget_tokens`、`auto_continue_on_budget`）也可以写进 `~/.nini/config.toml` 的
`[runtime]` 表（与 `kind = "adapter"` / `[[runtime.agents]]` 同一个文件；单 core runtime
模式同样生效）：

```toml
[runtime]
kind = "adapter"
default = "nini"

# [runtime] 里的 §34 预算参数（可选；环境变量优先，非法值告警后回退）
max_iterations = 32            # 检查点间隔（步）
max_auto_continues = 64        # 计次的自动续段上限（预算触发的续段；步数检查点不计次）；0 = 到点即停
turn_budget_seconds = 1800     # 单回合（两检查点之间）墙钟预算（秒）
turn_budget_tokens = 400000    # 单回合（两检查点之间）token 预算（input_non_cached + output）
auto_continue_on_budget = true # false = 任何 checkpoint 都停下来等用户「继续」
turn_total_seconds = 7200      # 整条任务（含自动继续）总墙钟上限（秒）
turn_total_tokens = 2000000    # 整条任务（含自动继续）总 token 上限
```

优先级：**环境变量**（`NINI_MAX_ITERATIONS` / `NINI_MAX_AUTO_CONTINUES` /
`NINI_TURN_BUDGET_SECONDS` / `NINI_TURN_BUDGET_TOKENS` / `NINI_AUTO_CONTINUE_ON_BUDGET` /
`NINI_TURN_TOTAL_SECONDS` / `NINI_TURN_TOTAL_TOKENS`）
> `config.toml [runtime]` > 默认值。非法值（负数、非数字、非布尔、畸形 TOML）只告警
并回退到下一层，**不会**让 daemon 启动失败。`$NINI_HOME` 决定 `config.toml` 的位置
（默认 `~/.nini/config.toml`），与 daemon 的 `--home` / settings.home 一致。

- 默认 **32**（旧版 8，多文件改造会在中途被切断）；`0`/负数按 1 处理，非法值回退 32 并记日志。
- 到达上限**不是静默停止**：`turn.checkpoint` → 步数检查点自动续段（**不计次**，2026-12-29 起；
  只受整回合总上限 `turn_total_seconds` / `turn_total_tokens` 约束），预算触发的续段才计
  `max_auto_continues`（默认 64，`NINI_MAX_AUTO_CONTINUES`）→ 仍到顶则回合以
  `turn.finished{reason:"checkpoint_exhausted", iterations:32}` 收尾，
  同时最后一条 `message.completed` 带 `error:"checkpoint_exhausted"` + `iterations`
  （§34 引入 checkpoint 之后，§24 的 `error:"max_iterations"` 是旧事件日志的兼容值）。
- 客户端提示「本回合已跑满 N 个工具轮次，继续发送一条消息即可续跑」，**不要**渲染成崩溃。
- `GET /api/info` 顶层带 `max_iterations` / `max_auto_continues` / `turn_budget_seconds` /
  `turn_budget_tokens` / `auto_continue_on_budget` / `turn_total_seconds` / `turn_total_tokens`，
  且嵌套在 `turn{steps, max_auto_continues, budget_seconds, budget_tokens,
  auto_continue_on_budget, total_seconds, total_tokens}`，便于排查「为什么停了」与在 UI
  上画剩余预算条。core runtime 和多 agent router（含 `transport = "core"` profile）都返回
  真实配置值；stub 或纯外部适配器为 `null`（表示不支持 §34），同时不声明
  `turn.budget` 能力位，客户端据此隐藏预算条。`nini status` 的 `turn` 行同样展示自动继续开关
  与总上限。
- Web / Mobile 对话界面在 composer 上方展示当前回合剩余 token / 时间预算与自动继续状态：
  token 已用 = 本回合各 `message.completed` 的 `max(0, input_tokens - cached_tokens) +
  output_tokens` 之和，`turn.checkpoint` 的 `tokens_used` / `elapsed_ms` 作为整回合校准。
  `auto_continue_on_budget` 目前只读展示；修改它请编辑 `~/.nini/config.toml` 的
  `[runtime] auto_continue_on_budget`（改完重启 daemon），或设置
  `NINI_AUTO_CONTINUE_ON_BUDGET=false`。

## 18. 中途投递（`delivery`，契约 §36）

回合运行中想改主意（"先别跑测试，先改 README"），以前只能等回合结束（§10 排队）或 `abort`
后重发。现在给 `POST /api/sessions/{id}/prompt` 的 body 加一个可选 `delivery`，一条 prompt 就能
在**当前回合的下一个模型调用边界**被读到（`steer`），或打断当前回合让队列接手（`break`）。

### 18.1 怎么发

```jsonc
{
  "text": "先别跑测试，先改 README",
  "delivery": "auto"   // auto | queue | steer | break；不带该键 = 旧行为，逐字节不变
}
```

| `delivery` | 你得到的结果 |
| --- | --- |
| `auto`（缺省） | 按回合阶段自动判定：`tools`/`streaming`→steer，`awaiting-subagent`→queue，`idle`→普通开回合 |
| `queue` | 等这回合跑完再跑（等价 §10 的 `queue:true`，202） |
| `steer` | 当前回合下一步注入；打到空闲会话时降级成普通开回合 |
| `break` | 打断当前回合，这条消息接管（必要时占队头） |

- **`delivery` 非空时压过 `queue` 布尔**：带 `delivery` 时 body 里的 `queue` 被忽略而不是报错；
  `priority` 仍按 §10 生效于排队路径。
- **不带 `delivery` 时完全是 §10/§8 的旧行为**，老客户端无感。
- 未知取值 → `422`，在触碰会话前就拒绝（不落库、不开回合）。

最小 curl（`steer` 与 `break`）：

```bash
# 运行中插话：200，delivered:"steer"，等下一个边界被读到
curl -s -X POST "$BASE/api/sessions/$SID/prompt" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"先别跑测试，先改 README","delivery":"steer"}'
# → {"message_id":"msg_…","delivered":"steer","delivery_state":"accepted","turn_id":"msg_…"}

# 打断当前回合，让这条消息接管：出口 A 立刻开新回合（200），出口 B 落队头（202）
curl -s -X POST "$BASE/api/sessions/$SID/prompt" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"停，改做这个","delivery":"break"}'
# 出口 A → 200 {"aborted":true,"queued_next":false,"message_id":"msg_…","cleared_queue":0,"kept_partial":true}
# 出口 B → 202 {"aborted":true,"queued_next":true,"message_id":"msg_…","turn_id":null,"cleared_queue":0,"kept_partial":true}
```

### 18.2 拿到什么（状态码）

| 场景 | 码 | 关键字段 |
| --- | --- | --- |
| steer 受理到存活回合 | 200 | `delivered:"steer"`、`delivery_state:"accepted"`、`turn_id` |
| steer 打到 idle（降级） | 200 | `delivered:"turn"`、`turn_id == message_id` |
| queue | 202 | `queued:true`、`queue_id`、`position`、`message_id:null` |
| break 出口 A（旧回合已退场） | 200 | `aborted:true`、`queued_next:false`、`kept_partial:true` |
| break 出口 B（≤10 s 未退场） | 202 | `aborted:true`、`queued_next:true`、`kept_partial:true` |

- `delivery_state` 只有 `accepted`——它表示"已受理、等边界"，**不代表**已注入；"已读到"看 `turn.steered`。
- break 出口 B 的 `queue_id` / `position:1` 通过 `turn.broken` 下发，响应体里没有。

### 18.3 看哪些事件驱动 UI

| 事件 | 用途 |
| --- | --- |
| `turn.steered{message_id, turn_id, step, submitted_step, requested_at, at}` | 一条插话真被模型读到（每 `message_id` 至多一次）→ 芯片从"已受理"变"已插话 · 第 N 步读到" |
| `turn.steer_dropped{message_id, turn_id, outcome, reason, queue_id, position}` | 没在本回合被读：`outcome:"queued"`（转下一回合）或 `"discarded"`（撤回） |
| `turn.broken{message_id, phase, kept_partial, queued_next, queue_id, position}` | break 的唯一受理事件，两个出口都发 → 渲染打断芯片 |
| `turn.break_failed{message_id, queue_id, reason:"turn_stuck", retired_after_s}` | 60 s 未退场：消息不丢、仍在队头，提示"打断失败，请重试" |
| `turn.finished{…, steers, steers_evicted}` | 回合收尾统计；`steers_evicted>0` 时提示"N 条插话已滑出上下文" |
| `queue.reordered{items, reason:"steer_promoted"}` | steer 转排队、优先段布局定稿（`reason:"promote"` 的旧取值不变） |

`messages.data` 上每条 steer 行带 `steer_of` / `step` / `steer_state`
（`pending|inflight|consumed|queued|discarded`，随 `message.updated` 广播）。`inflight` 与
`pending` 同文案，客户端不要新增第五种视觉状态；`pending`/`queued`/`discarded` 的行不进本轮 wire。

### 18.4 能力位缺失怎么降级

- 先看 `GET /api/info.capabilities` 是否含 `prompt.steer`。**缺位**（老服务端、adapter 代理、
  或服务端 `NINI_STEER=off`）时：不要发 `delivery`、不要渲染 steer/break 键位与芯片，
  一律退回 §10 的 `queue:true` / 旧行为。原因不同：`NINI_STEER=off` 是服务端把 `delivery`
  解成 `queue`，而老服务端/旧代理会**忽略** `delivery` 键（忙时仍可能是 `409`），所以统一发
  `queue:true` 最稳。
- 只有 `prompt.steer` 在、才使用 `delivery:"steer"` / `"break"`；`delivery:"queue"` 可以先发，
  但既然它就是 §10 的 202 语义，缺位时直接用 `queue:true` 更稳。
- 老客户端忽略上述新事件即回到旧行为；不带 `delivery` 的请求输出与 §10 逐字节一致。

---

## 19. 项目 → 多个会话（`GET /api/projects` + `?project=`，契约 §37）

一个项目可以有任意多个会话。客户端要做的只有两件事：**先列项目**，再**按项目取会话**。
项目 id 由服务端分配（`GET /api/projects` 返回什么就回传什么），客户端不要自己算、不要假设
它的格式——它是不透明标识，只是恰好长得像 12 位十六进制。

### 19.1 先看能力位，再决定画不画

```bash
TOKEN=$(cat ~/.nini/workspaces/default/token)
BASE=http://127.0.0.1:4096

curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/info" \
  | jq 'any(.capabilities[]; . == "projects.list")'
# → true（有项目入口）
# → false（老守护进程 / adapter 代理：这台服务没有项目入口）
```

- `projects.list` **在**：可以画项目列表 / 切换器。
- `projects.list` **不在**：保持扁平会话列表。**不要发 `?project=`**——老服务端会忽略未知
  查询参数并返回整个机器的列表，客户端会以为"过滤生效了"，实际看到的是全部。
- 注意：`GET /api/projects` 在缺位时**也回 200 `{"items": []}`**，所以"列表是空的"不能
  当作能力判断依据，只能读能力位。

### 19.2 列项目

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/projects" \
  | jq '.items[] | {id, name, sessions}'
# → {"id":"9f2c1ab34d5e","name":"nini-9f2c1ab3","sessions":128}
#   {"id":"0b7e44c9a1d2","name":"work-notes-0b7e44c9","sessions":3}
```

每一行：`id`（回传给 `?project=`）、`path`（绝对根，也能当 `?project=` 的值）、`name`、
`remote`（git origin，非 git 为 null）、`last_used`（毫秒 `Z`；迁移/导入的行没有这个戳，
所以 null 不等于"从未用过"）、`sessions`（该项目**根会话**数，不含子代理、不含导入镜像）。

顺序是 `last_used DESC`，没有戳的项目排最后。没有项目时就是 `{"items": []}`，不是错误。

### 19.3 按项目取会话

```bash
# 用 19.2 拿到的 id（用 path 也行，服务端会 realpath 归一化后匹配）
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/sessions?project=9f2c1ab34d5e&limit=30" \
  | jq '{n:(.items|length), pins:(.pinned|length), has_more, next_before}'
# → {"n":30,"pins":2,"has_more":true,"next_before":"MjAyNi0xMi0wN1Qw…"}
```

- 过滤同时作用于 `items` **和** `pinned`——项目 A 的视图里不会出现项目 B 的置顶。
- `has_more` / `next_before` 只描述过滤后的列表；翻页照旧把 `next_before` 原样回传给
  `before`（§9），游标自动在项目内续页，不重不漏。
- **判断"到底了"只看 `has_more`，不要看 `items` 是否为空**：多 agent 守护进程会在一页取好
  之后剔掉"导入镜像"行（别的 agent 的副本），被剔的不会补位，所以某一页可能只有
  `limit-1` 条，极端情况下 `limit=1` 时这一页是空的但 `has_more` 仍是 `true`。游标照样推进，
  继续翻即可收敛；用空 `items` 当终止条件会提前停止并漏掉后面所有会话。
- 其它参数（`include`、`parent_id`）与 `project` 一起用仍然成立，子代理不跨项目。
- 不传 `project` 的请求与 §9 / §12 逐字节一致——这是兼容承诺，不是"大致相同"。

### 19.4 出错怎么处理

| 码 | `code` | 客户端该做什么 |
|---|---|---|
| 404 | `project_not_found` | 这个项目已被删除或改名。清掉保存的选择，**只提示一次**，然后不带 `project` 重新拉列表——不要停在错误页（项目没了不是故障） |
| 501 | `projects_unsupported` | 这台服务不会按项目过滤。退回扁平列表并隐藏项目入口；不需要重试 |

404 的响应体里**没有 `items`**：服务端宁可报错，也不拿全机器列表冒充项目视图。

### 19.5 老服务端怎么退化

| 服务端 | `projects.list` | `/api/projects` | `?project=` |
|---|---|---|---|
| 当前版本（core） | 有 | 真实列表 | 过滤生效 |
| 老守护进程（无项目 API） | 无 | 200 `{"items": []}` | 忽略参数，返回全量 |
| adapter 代理 / 无该能力的运行时 | 无 | 200 `{"items": []}` | 501 `projects_unsupported` |

所以正确姿势只有一条：**能力位在 → 用；不在 → 完全不碰 `?project=`**。这样三种服务端上
客户端行为都正确：有入口的画入口，没入口的画扁平列表，而不会有人以为过滤生效了却看到全量。

### 19.6 一个项目里有多少会话（口径）

`GET /api/projects` 的 `sessions` 与 `?project=` 列表是**两套计数**，不要互相校验得太死：

- `sessions` 是**根会话**数：不含子代理（`parent_id` 非 NULL），不含导入镜像
  （`source` 非 NULL 的 `oc_*` 副本）——项目视图只问 core，数进去会承诺列表随后拒绝显示的行。
- `?project=` 的 `items` 在缺省 `include` 下同样只含根会话，但带 `include=all` 时会把子代理
  也列出来，此时 `items` 的条数会大于 `sessions`。这是预期行为，不是数据不一致。
- 另外，`items` **不含置顶行**（§12.2：置顶被提到 `pinned` 块里），所以把 `items` 全程翻完
  再数，得到的数可能略小于 `sessions`；要数"这个项目一共几个会话"用 `sessions`，不要用
  `items` 的累计条数。

---

## 20. 在项目下新建会话（`POST /api/sessions {"project"}`，契约 §3.1）

以前 `POST /api/sessions` 只有 `{title?, cwd?, model?, agent?}`：daemon 用 `cwd` 归档项目，
客户端不传 `cwd` 时用 daemon 的 `--workspace`。于是「在项目 A 的筛选下点新建」永远落到
workspace 项目，筛选里看不到。现在 body 多了**可选** `project`（项目 id 或绝对路径，解析口径与
`GET /api/sessions?project=` 一致：id 优先、`realpath` 路径回退）：

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"title":"修一下登录","project":"3f9c1d2e7a4b"}' http://127.0.0.1:7654/api/sessions | jq
# → 201 Session：cwd 已是该项目根，归档到该项目的 project_id / path=""
```

| 请求 | 结果 |
|---|---|
| 只传 `project` | `cwd` = 项目根；归档到该项目（`sessions.project_id` = 该项目，`path = ""`） |
| `project` + 根内 `cwd` | 保留 `cwd`；`path` = 相对项目根（cwd 是根时 `""`） |
| `project` + 根外 `cwd` | `422 {"code":"cwd_outside_project"}`，**不落库** |
| 未知 `project` | `404 {"code":"project_not_found"}` |
| 不传 `project` | 与今天逐字节一致（响应不多字段，请求语义不变） |

- "根内"是 `realpath` 前缀比较（`..` 穿越、指向根外的符号链接算根外）；根外请求在校验阶段就拒绝，
  **不会留下半条会话**。相对 `cwd` 按项目根解析（`"."` = 项目根，`"src"` = `<项目根>/src`）。
- 能力位不新增：`GET /api/info.capabilities` 含 `projects.list` 才支持 `project`。缺位（stub /
  未连 core 的代理）时传 `project` → `501 {"code":"projects_unsupported"}`；老 daemon 则**忽略**
  未知字段。
- 归档效果可查：新建后 `GET /api/projects` 里该项目的 `sessions` 计数 +1，且
  `GET /api/sessions?project=<id>` 立刻能看到这条会话。

### 20.1 客户端接线

- **Web / 手机**：侧边栏有「当前项目」时，新建会话的 body 一律带 `"project": <当前项目 id>`
  （`GET /api/projects` 的 `items[].id`）；同时传 `cwd` 时只需保证它在项目根内（默认别传，让
  daemon 填项目根）。没有选中项目（"全部会话"视图）时**不要**传 `project`，保持老请求。
- **创建后不要自己猜归属**：用响应里的 `cwd`，或直接刷新 `GET /api/sessions?project=<当前项目>`
  让新会话出现在筛选里；响应本身不新增 `project_id` 字段。
- **降级**：先看 capabilities。
  - 没有 `projects.list` → 不要发 `project`（或收到 `501 projects_unsupported` 后记住并停发），
    退回今天的"只用 `cwd`（或 daemon workspace）"行为，新建仍可用，只是归档到 workspace。
  - 老 daemon（`projects.list` 不存在且不认识该字段）会忽略它——所以**不要**因为 201 就相信
    会话落在项目里；客户端应保留"创建后按 `?project=` 复核一次"的兜底（仅老 daemon 需要）。

---

## 21. 托管循环 `/loop`（`POST/GET/PATCH/DELETE /api/sessions/{id}/loop`）

`/loop` 是**受监督的自动循环**：给一个目标，服务端按「普通回合」一轮轮跑下去，直到预算用完、
连续几轮没有进展、或者人按下停止。它不是新的执行模型——每一轮都是普通 `prompt` 回合（§28 队列、
§36 中途投递、§34 预算照旧生效），只是回合结束后由引擎决定要不要开下一轮。

> ### ⚠️ 风险声明（必须先读）
>
> **循环期间，该会话（以及它派生出的全部子代理会话）的每一次工具调用都会被自动放行，没有确认框。**
> 不做命令审查，`rm -rf ~` 也一样放行。这是用户显式承认的行为（产品决定），保留的三件事只有：
>
> 1. **开启确认** —— `acknowledged` 必须显式为 `true`，否则引擎在任何状态/放行建立之前就拒绝（409）；
> 2. **审计事件** —— 每次自动放行发一条 `loop.auto_approved`，带 `tool` 与 `argv_digest`
>    （`sha256(json(argv))[:16]`，只留指纹，**不含命令原文**，因为参数里可能有密钥）；
> 3. **随时停止** —— `DELETE .../loop` 会**先摘掉放行**、再中止正在跑的回合，顺序不可颠倒。
>
> 放行是一个**只存在于内存**的集合：不写 `once`/`turn`/`session` 规则表，进程退出、daemon 重启、
> `DELETE .../loop` 都会清掉它；从磁盘读回来的 loop 状态一定是 `paused`，**不会自己续跑**。
>
> 客户端在调用 `POST` 之前**必须**向用户明确展示上面这段，并且只有用户点了「我明白」才带
> `acknowledged: true`；**不要**为了「少一次点击」默认带上它。

### 21.1 端点

| 方法 | 路径 | 语义 | 成功 |
|---|---|---|---|
| `POST` | `/api/sessions/{id}/loop` | 开启一轮循环 | `201 {"loop": <state>}` |
| `GET` | `/api/sessions/{id}/loop` | 查询当前状态（含 `rounds`/`spent`/`checks`） | `200 {"loop": <state>}` / `{"loop": null}` |
| `PATCH` | `/api/sessions/{id}/loop` | `{"action": "pause" \| "resume" \| "done"}` | `200 {"loop": <state>}` |
| `DELETE` | `/api/sessions/{id}/loop` | 停止（幂等） | `200 {"loop": <state>}` / `{"loop": null}` |
| `POST` | `/api/sessions/{id}/loop/resume` | 继续一个 `paused` 的循环（等价 `PATCH resume`） | `200 {"loop": <state>}` |
| `GET` | `/api/sessions/{id}/loop/audit` | 审计：最近的自动放行记录 | `200 {"items": [...]}` |

**没有循环不是错误**：`GET` 答 200 + `{"loop": null}`，客户端轮询时不把 404 当失败处理。
`DELETE` 同样幂等——对一个从没开过循环（或已经 `stopped`/`done`）的会话调用也是 200。

### 21.2 开启：`POST /api/sessions/{id}/loop`

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{
        "goal": "把 `pytest -q` 跑到全绿，不许改 nini-core",
        "budgets": {"max_rounds": 40, "no_progress_rounds": 3},
        "acknowledged": true
      }' \
  http://127.0.0.1:7654/api/sessions/ses_abc/loop | jq
```

```json
{
  "loop": {
    "session": "ses_abc",
    "goal": "把 `pytest -q` 跑到全绿，不许改 nini-core",
    "phase": "explore",
    "round": 1,
    "started_at": "2026-12-07T14:05:31.505949+00:00",
    "status": "running",
    "budgets": {
      "max_rounds": 40,
      "max_wall_s": 14400.0,
      "no_progress_rounds": 3,
      "explore_rounds": 2,
      "force_converge_round": 12
    },
    "spent": {"rounds": 1, "no_progress": 0, "elapsed_ms": 0},
    "rounds": [
      {"round": 1, "phase": "explore", "reason": null, "steps": 0,
       "started_at": "2026-12-07T14:05:31.51+00:00", "finished_at": null}
    ],
    "checks": [],
    "last_reason": null,
    "last_summary": ""
  }
}
```

请求字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `goal` | 是 | 固定目标，`strip()` 后不能为空（空白 → `422 bad_request`）。引擎每一轮都用它渲染提示词，模型**改不了**这个目标 |
| `budgets` | 否 | JSON **对象**，键只能是下面五个；未知键、非数字、非对象一律 `422 bad_request`（**不静默忽略**——否则客户端以为设了上限，实际还是默认值） |
| `acknowledged` | 是（必须 `true`） | 缺省 / `false` → `409 loop_not_acknowledged`，且**什么都不会建立**（没有状态、没有放行、没有回合） |

`budgets` 允许的键（不传就用默认值）：

| 键 | 默认 | 含义 |
|---|---|---|
| `max_rounds` | 30 | 最多跑多少轮 |
| `max_wall_s` | 14400（4 h） | 墙钟上限（秒） |
| `no_progress_rounds` | 3 | 连续多少轮没有任何工具成功就停（`0` = 关闭这一项） |
| `explore_rounds` | 2 | 前几轮是 `explore`（搭骨架），之后是 `converge`（只做最小增量） |
| `force_converge_round` | 12 | 硬上限：到这一轮强制进 `converge`，即使 `explore_rounds` 更大 |

状态字段（四个端点返回同一个 `state` 形状）：

| 字段 | 说明 |
|---|---|
| `session` / `goal` | 会话 id / 固定目标 |
| `phase` | `explore` \| `converge` |
| `round` | 当前（或最后一轮）轮号，从 1 开始 |
| `started_at` | 开始时间（ISO-8601，UTC） |
| `status` | `running` \| `paused` \| `stopped` \| `done` |
| `budgets` | 本次生效的预算（含被覆盖的值与默认值） |
| `spent` | `{"rounds": 已跑轮数, "no_progress": 连续无进展轮数, "elapsed_ms": 已用毫秒}` |
| `rounds` | 轮次账本，见下表；没有任何轮次记录时是 `[]`（**不编造**） |
| `checks` | **恒为 `[]`**：验收命令（design §1.4 的机械层）尚未实现，字段先占位，客户端不要据此显示「x/y 通过」 |
| `last_reason` | 上一轮结束原因 / 停止原因（`stopped`、`budget_rounds`、`budget_wall`、`no_progress`、`error`、`user_done` …） |
| `last_summary` | 上一轮的机械摘要（原因 · 步数 · 有无工具成功 · 耗时），**不是模型写的散文** |

`rounds[]` 的每一项：

| 字段 | 说明 |
|---|---|
| `round` | 轮号（从 1 连续递增） |
| `phase` | 该轮的阶段（`explore` / `converge`） |
| `reason` | 该轮结束原因（回合 `turn.finished.reason`），未结束为 `null` |
| `steps` | 该轮的步数（来自机械摘要，取不到就是 `0`） |
| `started_at` / `finished_at` | 该轮开始 / 结束时间（ISO-8601，UTC）；未结束为 `null` |

`rounds` 最多保留最近 200 条（防止 `sessions.metadata` 无限增长），默认 30 轮预算下不会触顶。

`status` 的含义：

- `running`：正在跑（可能正在执行某一轮，也可能在两轮之间）；
- `paused`：**重启后从磁盘读回来的状态**，或用户 `PATCH pause` 的结果。放行集合在进程内仍然有效
  （`pause` 不摘授权），但**不会再开下一轮**；只有 `PATCH resume` / `POST .../resume` 能让它继续；
- `stopped`：被 `DELETE`（或回合 `aborted`/`error`）终止；
- `done`：预算用完（`budget_rounds` / `budget_wall` / `no_progress`）或用户 `PATCH done`（`last_reason == "user_done"`）。

### 21.3 暂停 / 继续 / 完成：`PATCH /api/sessions/{id}/loop`

```bash
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"action": "pause"}' http://127.0.0.1:7654/api/sessions/ses_abc/loop | jq
# {"loop": {"status": "paused", ...}}
```

| `action` | 语义 | 结果 |
|---|---|---|
| `pause` | 停止开下一轮；**不摘工具授权**（设计 §3.4：暂停 ≠ 停止，`resume` 无需重新确认）。已经在跑的那一轮允许跑完 | `200`，`status == "paused"` |
| `resume` | 与 `POST .../loop/resume` 完全等价（同一个引擎调用） | `200`，`status == "running"`，轮号 +1 |
| `done` | 用户**强制判完成**：状态置 `done`、`last_reason == "user_done"`，**先摘授权再中止当前回合**（同 `DELETE` 的顺序） | `200`，`status == "done"` |

幂等性：

- `pause` 对已 `paused` 的循环 = 200，不重复发事件；对 `stopped` / `done` → `409 loop_not_running`
  （生命周期已经结束，暂停没有意义）。
- `done` 对已 `done` 的循环 = 200（状态与 `last_reason` 不变，不会再中止一次）。
- `resume` 对非 `paused` → `409 loop_not_paused`（与 `POST .../resume` 一致）。
- 未知 `action`（含空串）→ `422 bad_request`，**什么都没变**。

> **暂停不清授权，停止/完成才清**：`pause` 特意不调用 `end_bypass`，这样 `resume` 上来就能继续
> （设计 §3.4「暂停不等于停止授权」）；`done` / `DELETE` 才是「结束」，先摘放行再 abort。

### 21.4 审计：`GET /api/sessions/{id}/loop/audit?last=50&round=3`

```json
{"items": [
  {"tool": "bash",  "argv_digest": "cbd58faf921eae91", "at": "2026-12-08T02:11:07.31+00:00", "round": 2},
  {"tool": "write", "argv_digest": "0123456789abcdef", "at": "2026-12-08T02:11:09.02+00:00", "round": 2}
]}
```

- 数据源是**事件日志**里的 `loop.auto_approved`（不是内存、不是新表），只读。
- `last` 默认 `50`，按 `1..200` **夹取**（`0` → 1，`9999` → 200），不报错。
- `round=<n>` 只看某一轮；此时窗口取最近 200 条再按 `round` 过滤，再取 `last` 条。
- 按 `seq` 升序（旧 → 新），可直接追加渲染。
- 只有 `argv_digest`（`sha256(json(argv))[:16]`），**没有 argv 原文**——参数里可能带密钥。
- 从没 loop 过的会话 → `200 {"items": []}`（审计是读，不是必须存在的资源）。
- 子代理会话的放行记录挂在**子会话 id** 下（设计 §3.2），不在 root 的列表里。

### 21.5 停止：`DELETE /api/sessions/{id}/loop`

body 可选：`{"reason": "user"}`（不传就是 `"stopped"`）。返回最终状态：

```json
{"loop": {"session": "ses_abc", "status": "stopped", "last_reason": "user", "...": "..."}}
```

停止的语义是**先摘放行、再中止回合**：正在执行的工具不会在 abort 收尾期间再被自动放行一次。
再次 `DELETE` 仍返回 200（幂等）；对一个从没开过循环的会话，返回 `{"loop": null}`。

### 21.6 继续：`POST /api/sessions/{id}/loop/resume`

只对 `paused` 有效：→ `200 {"loop": state}`，`status == "running"`，轮号 +1。
对 `running` / `stopped` / `done` 调用 → `409 loop_not_paused`（已经结束的循环必须**重新开启**
并重新确认，不能"续跑"）。恢复时如果墙钟/轮数预算已耗尽，会直接结束并返回 `done` 状态。

与 `PATCH {"action":"resume"}` 完全等价（两条门、一个引擎调用），保留旧路径是为了不破坏已上线的客户端。

### 21.7 错误码

| 端点 | 条件 | `code` | HTTP |
|---|---|---|---|
| 全部 | 会话不存在 | `not_found` | 404 |
| `POST` | `goal` 为空/空白、`budgets` 不是对象、未知键、非数字 | `bad_request` | 422 |
| `PATCH` | `action` 不是 `pause` / `resume` / `done`（含缺失、空串） | `bad_request` | 422 |
| `POST` | `acknowledged` 缺失或不是 `true` | `loop_not_acknowledged` | 409 |
| `POST` | 该会话已经有一个 `running` 的循环 | `loop_already_running` | 409 |
| `POST` / `PATCH` / `DELETE` / `GET` / `resume` / `audit` | 会话归属的 agent 不支持 `/loop`（opencode / ACP） | `loop_unsupported` | 501 |
| `resume` / `PATCH resume` | 当前不是 `paused` | `loop_not_paused` | 409 |
| `PATCH pause` | 当前不是 `running`（已 `stopped` / `done`） | `loop_not_running` | 409 |
| `PATCH done` | 当前是 `stopped`（已结束的生命周期不能再判完成） | `loop_not_running` | 409 |
| `resume` / `PATCH` / `DELETE` / `audit` | 该会话从来没有循环 | `loop_not_found` | 404（`audit` 答 `{"items": []}`，不报错） |
| `POST` | 该会话有回合正在跑（不是循环引起的，例如用户自己的提问） | `session_busy` | 409 |

`loop_not_acknowledged` / `loop_already_running` / `loop_not_paused` / `loop_not_running` 都是
**409 而不是 500**：它们是"客户端可以处理的拒绝"，不是引擎故障。

### 21.8 能力位

`GET /api/info.capabilities` 里与 `/loop` 有关的只有两位：

| 位 | 何时出现 | 含义 |
|---|---|---|
| `loop` | 有一个**能服务它**的在线 agent（core） | 可以开循环；ACP 会话仍然 501 |
| `loop.audit` | 同上，且运行时能读审计日志 | 可以调 `GET .../loop/audit` |

**没有 `loop.checks`**：验收命令（`--check`、机械层 `done` 判定）还没实现，`state.checks` 恒为 `[]`；
一个点了就 501 / 永远空的入口等于撒谎，所以不宣告。等验收层落地再补这位。

### 21.9 多 agent：一个会话能不能 loop，看它归属谁

`/loop` 需要引擎（`nini_core`）的回合调度器与权限管理器，所以**只有 core 会话能 loop**。
`GET /api/info.capabilities` 含 `loop` 只说明"这个 daemon 里至少有一个 agent 能服务它"：

- daemon 默认配置（`nini` core + 其他 agent）→ 位在；
- 纯 ACP daemon（没有 `transport = "core"` 的配置）→ 位不在，客户端不要画入口；
- **opencode / ACP 会话即使位在也调不通**：`POST .../loop` → `501 loop_unsupported`。
  放行是按会话（含子代理树）授予的，一个 opencode 会话不能因为隔壁 nini 支持就被允许 `/loop`。
  `GET` / `PATCH` / `DELETE` / `resume` / `audit` 对这类会话同样是 501。

### 21.10 事件

只列**现在真的会发**的事件；设计文档里的 `loop.phase` / `loop.checks.verified` / `loop.ack` /
`loop.blocked` / `loop.budget` 属于后续阶段，服务端尚未发布，客户端不要订阅期待值。

| 事件 | 时机 | `data` |
|---|---|---|
| `loop.started` | 状态与放行建立之后、第一轮开始之前 | `{goal, phase, budgets}` |
| `loop.round` | 每一轮开始，**先于**该轮的 `turn.started` | `{round, phase, message}`：`message` 是该轮 synthetic 用户消息的 id，**与随后 `turn.started.message_id` 相同**；客户端靠它挂转录分隔线 |
| `loop.round_failed` | `loop.round` 之后该轮没能开起来（竞态/启动异常） | `{round, message}`：同一个锚点 + 轮号，客户端据此**撤掉**那条分隔线 |
| `loop.auto_approved` | 每次工具被放行 | `{message_id, tool, argv_digest, at, round}`（只有 argv 的指纹；子会话的 `round` 为 `null`） |
| `loop.paused` | `PATCH pause` 生效 | `{round, phase}` |
| `loop.resumed` | 从 `paused` 恢复、开下一轮之前 | `{round, phase}` |
| `loop.finished` | 结束（停止/预算/无进展/错误/用户判完成） | `{reason, round, phase, elapsed_ms}`；用户 `done` 时另有 `by: "user"`，`reason` 仍是闭集里的 `done` |

一轮的真实序列（`max_rounds=1` 的 echo 回合，从集成测试抓取）：

```text
seq=2   loop.started    {"goal": "iterate until green", "phase": "explore", "budgets": {...}}
seq=3   loop.round      {"round": 1, "phase": "explore", "message": "msg_…"}
seq=4   turn.started    {"message_id": "msg_…"}      ← 与上面 loop.round.message 完全相同
seq=65  turn.finished   {"reason": "completed", "steps": 1, "model": "echo"}
seq=66  loop.finished   {"reason": "budget_rounds", "round": 1, "phase": "explore", "elapsed_ms": 20}
```

该轮没能开起来时（`start_round` 抛异常，例如用户自己的提问抢到了会话）：

```text
loop.round        {"round": 3, "phase": "converge", "message": "msg_…"}
loop.round_failed {"round": 3, "message": "msg_…"}   ← 同一个锚点，撤掉分隔线
（没有 turn.started）
```

有工具被放行时，`loop.auto_approved` 会出现在 `turn.started` 与 `turn.finished` 之间：

```text
loop.auto_approved {"tool": "bash", "argv_digest": "cbd58faf921eae91", "round": 2, "message_id": "msg_…"}
```

### 21.11 状态落点（当前，后续迁移）

**现在**：loop 状态与轮次账本写在 `sessions.metadata.loop`（临时落点）。审计记录不在这里，
在 `events` 表（`loop.auto_approved`）。这是为了让接口先跑通，代价是：没法按 `status` 扫表恢复、
和 `sessions.metadata` 作为 import 留证的语义混在一起。

**后续**：迁到独立的三张表（`loop_runs` / `loop_rounds` / `loop_checks`，schema v9，见设计文档 §1.2）。
迁移是单独任务，**不改本节的 HTTP 形状**——客户端不应依赖落点。

### 21.12 客户端接线

- 先看 `capabilities` 有没有 `loop`；没有就**完全不画**这个入口（不要靠 501 探测）。
- 开启前弹出风险说明，用户确认后才发 `acknowledged: true`；收到 409 `loop_not_acknowledged`
  说明客户端漏了这个确认，**不要**自动重试成 `true`。
- 展示状态用 `GET .../loop` 轮询 + 订阅 `loop.*` 事件（两者不冲突：事件只是实时推送）。
- `status` 是 `paused` 的会话在重启后出现，界面上应是「已暂停，是否继续」而不是「正在运行」。
- 「暂停」用 `PATCH pause`（授权还在，恢复不需要重新确认）；「停止」用 `DELETE`；
  「我已经满意了」用 `PATCH done`（会清授权，之后要跑就是新的一轮 `/loop`）。
- 审计面板调 `GET .../loop/audit?last=50`，只有 digest，不要指望显示命令原文。
- `checks` 目前恒为 `[]`：**不要**画「x/y 通过」的进度；这是未实现，不是都通过。
- 停止永远是 `DELETE .../loop`（用户随时可以按），并且可以重复按。

---

## 22. 添加 / 移除 agent（`agents.manage`）

桌面端的「＋ 添加 Agent」把 `config.toml` 里的 `[[runtime.agents]]` 变成可点的卡片。
三个端点都**只写共享模块允许的字段**（`nini_adapter.agents_config` 是 CLI 与 daemon 唯一的
写入者：备份、原子写、`tomllib` 校验、注释保留都在那里），这里只负责校验与状态码映射。

### 22.0 能力位与门禁

`GET /api/info.capabilities` 出现 `agents.manage` **当且仅当**这个 daemon 读的是本机
`config.toml` 而且那个位置可写：

- `nini_core`（内置 runtime）/ `adapter`（单 profile 或路由）→ 位在；
- `stub`（无配置可写）/ 远程代理（`transport = "ws"`，agent 不在本机）→ 位不在；
- 配置目录只读（或文件本身只读）→ 位不在。

客户端**只按能力位决定是否渲染入口**，不靠 501 探测。位不在时三个端点一律
`501 {"code": "agents_manage_unsupported"}`。老 daemon 没有这个路由，`GET .../presets`
是 `404`——同样不要渲染入口。

### 22.1 `GET /api/agents/presets`

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/agents/presets" | jq
```

```jsonc
{
  "items": [
    {
      "id": "workbuddy",
      "name": "WorkBuddy",
      "preset": true,
      "available": true,
      "detail": "product.json: /Applications/WorkBuddy.app/…/product.json · 通过 /usr/local/bin/nini-acp-bridge",
      "how_to_fix": null,
      "auth": {"required": true, "url": "https://www.workbuddy.cn/login?…",
               "method": "internal", "provider": "workbuddy"}
    },
    {
      "id": "opencode",
      "name": "OpenCode",
      "preset": true,
      "available": false,
      "detail": "未找到 opencode 可执行文件",
      "how_to_fix": "安装 opencode：https://opencode.ai/docs",
      "auth": null
    }
  ]
}
```

- `available` / `detail` / `how_to_fix` 原样来自共享模块（`list_presets`），这里只加
  `preset: true` 与 `auth`。
- `auth` 只在**该 id 已经出现在 `GET /api/agents`** 且它还有未完成的登录时给出
  （即 `/api/agents` 行的 `auth`，来自 `adapter.auth_required` 事件）；其余一律 `null`。
- `available: false` 的卡片是灰的，`how_to_fix` 说明装什么。

### 22.2 `POST /api/agents`

预设（`cwd` 省略 = daemon workspace）：

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"preset":"workbuddy","restart":true}' "$BASE/api/agents" | jq
# → {"agent":{"id":"workbuddy","name":"WorkBuddy","command":["…/nini-acp-bridge","--acp-command","…","--acp-auth","internal",…]},
#    "restarting":true}
```

完全自定义（`command` 可以是字符串或数组；**它是 agent 自己的命令行**，服务端负责套上
`nini-acp-bridge`，与 `nini agent add --id --command` 一致）：

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":"codebuddy","name":"CodeBuddy","command":"codebuddy --acp","cwd":"/Users/me/proj"}' \
  "$BASE/api/agents" | jq
# → 201 {"agent":{"id":"codebuddy","name":"CodeBuddy","command":["…/nini-acp-bridge","--acp-command","codebuddy --acp"]},
#        "restarting":false}
```

字段：

| 字段 | 说明 |
|---|---|
| `preset` | `"workbuddy"` 或 `"opencode"`；给了就忽略自定义字段（`id`/`name`/`command`） |
| `id` | 自定义时必填；`[A-Za-z0-9][A-Za-z0-9._-]*`，≤128 字符 |
| `name` | 可选，缺省同 `id` |
| `command` | 自定义时必填；字符串（按 shell 规则拆）或数组，每个元素必须是字符串、非空、≤4096 字符 |
| `cwd` | 可选，缺省 daemon workspace；给了必须是绝对路径 |
| `handshake_timeout` / `request_timeout` | 可选，正数秒 |
| `restart` | 可选，默认 `false`；见 22.4 |
| `force` | 可选，默认 `false`；同 id 已存在时替换该块（保留文件其余内容与注释） |

同一份 `config.toml` 的写入由共享模块保证：写前备份 `config.toml.bak-<ts>`、临时文件 +
`os.replace` 原子替换、写入前用 `tomllib` 校验（绝不拿坏文件覆盖好文件）。

### 22.3 `DELETE /api/agents/{id}`

```bash
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$BASE/api/agents/codebuddy" | jq
# → {"removed":true,"restarting":false}
```

- 删的是 `[[runtime.agents]]` 块本身，文件其余内容逐字节保留。
- 不存在 → `404 {"code":"agent_not_found"}`。
- 可选的 `?restart=true` 与 `POST` 的 `restart` 同义。

### 22.4 `restart: true` 的语义

- 重启是**异步**的：接口把参数写进 `service.json`、拉起一个 detached helper，然后**立即**
  返回 `restarting: true`；本进程约 0.4 秒后才优雅退出，helper 重新 `nini serve --detach`。
  所以**响应一定先到**，客户端不要等连接断开。
- 客户端拿到 `restarting: true` 等于「配置已写入、daemon 马上重启」，应显示「正在重启，
  稍后自动重连…」并走既有的重连路径（重新 `GET /api/info` / 刷新 agent 目录），**不要**
  立刻重试同一个 POST（重启期间那次请求会失败）。
- 已经有一次重启在进行中 → 本次 `restart` 被跳过（响应仍是 `201`，`restarting: false`）：
  配置已经落盘，等那一轮重启把两份改动一起带起来即可。
- `restart: false`（默认）只是写文件；客户端可提示用户「下次重启生效」。

### 22.5 错误码

| 端点 | 条件 | `code` | HTTP |
|---|---|---|---|
| 全部 | daemon 不能写配置（stub / 远程代理 / 只读目录） | `agents_manage_unsupported` | 501 |
| `GET presets` | 老 daemon 无此路由 | — | 404 |
| `POST` | 未知 preset；自定义缺 `id`/`command`；`command` 解析为空；id 非法；`cwd` 非绝对路径；超时非正数 | `bad_request` | 422 |
| `POST` | 同 id 已存在且没有 `force` | `agent_exists` | 409 |
| `POST` | 写配置失败（磁盘/权限/TOML 等） | `config_write_failed` | 500 |
| `DELETE` | id 不存在 | `agent_not_found` | 404 |
| `DELETE` | 该 id 不是标准 `[[runtime.agents]]` 块（改不动） | `bad_request` | 422 |
| `DELETE` | 写配置失败 | `config_write_failed` | 500 |

### 22.6 安全边界

- **只能写 `[[runtime.agents]]` 的字段**：`id` / `name` / `command` / `cwd` /
  `handshake_timeout` / `request_timeout`。没有任何「写我指定的文件」入口——不接受
  `config_path`，路径永远由 `resolve_config_path(settings.home)` 算出。
- `id` 必须匹配 `[A-Za-z0-9][A-Za-z0-9._-]*`；`command` 的每个元素必须是字符串且 ≤4096
  字符；`cwd` 必须是绝对路径。任何越界都是 422，文件不被动。
- 写失败时原文件**保持不变**（共享模块先渲染 → `tomllib` 校验 → 备份 → 原子替换）。
- 每次成功写入记录一条事件：`agent.added` / `agent.removed`，`data` 只有 `{"id": "<id>"}`，
  **不带命令行全文**（命令可能含密钥或令牌）。

## 23. `/consolelog`：每次模型调用的用量与缓存归因

面向开发者的一扇只读窗口：按**会话**列出每次模型调用（请求摘要、usage、前缀指纹、响应计数），
并给出本次调用的缓存命中率与「为什么前缀断了」的归因。它**从不发送 prompt**：
`/consolelog` 在 Composer 的提交路径里被本地拦截（`handleConsoleLogSubmit`），
窗口只发 `GET …/console-log` 与 `GET …/snapshot`。

### 23.1 内容边界（重要）

| 字段 | 来源 | 说明 |
|---|---|---|
| `request`（messages/chars/tools/roles） | 调用记录 | 请求负载本身不落库，只留计数 |
| `usage`（input/output/cached/reasoning） | provider 响应 | 转录里没有，必须存 |
| `prefix`（两个哈希 + 消息哈希 + 分叉） | 调用当时的前缀 | 转录是结果，trim/注入/steer 后会变，事后无法还原 |
| `response`（text_chars/tool_calls） | provider 响应 | 便宜，可快速筛「空响应」 |
| 响应正文 / 工具入参 | **转录** `messages`/`parts` | 用 `turn` 关联，console log **不复制** |
| `preview` | — | **不存在**：窗口按 `turn` 去 `GET …/snapshot` 读正文 |

一句话：**历史内容 = 转录；调用指标 = `console_calls`；两者用 `turn` 关联。**
内存 ring 同样只留计数，不留 `preview`。

v10 之后从库里读回的条目还可能带两个**可选**字段（老行没有，缺省即可，不保证存在）：
`first_token_ms`（首个流式增量距 `started` 的毫秒，单调时钟）与 `provider`（provider id）；
`duration_ms` 也改为优先取 v10 列（老行退回 `finished_at - started_at`）。
它们只用于 §6.3 的模型流速面板，不扩大暴露面（时长与枚举级标签，没有正文）。

### 23.2 `GET /api/sessions/{id}/console-log`

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/sessions/ses_…/console-log?limit=50" | jq
# → {"items":[{
#      "id":"call_8","at":"2026-12-08T10:00:03.412Z","turn":"turn_…",
#      "model":"deepseek-mainland/deepseek-flash","status":"done","source":"db",
#      "request":{"messages":12,"chars":34567,"tools":9,"roles":{…}},
#      "prefix":{"system_hash":"a1b2c3d4e5f6","tools_hash":"f6e5d4c3b2a1",
#                "message_ids":[…],"message_hashes":[…],
#                "common_prefix":2,"diverged_at":2,"reason":"history_trimmed"},
#      "usage":{"input":12345,"output":678,"cached":9000,"reasoning":0},
#      "cache_hit_rate":0.7290,"response":{"text_chars":1234,"tool_calls":2},
#      "duration_ms":1234}, …],
#    "has_more":true,"next_before":"call_3","source":"db"}
```

- `limit` 默认 50，上限 200；`before` 是**不含**的游标（`call_id`，按
  `(started_at, rowid)` 定位，同一毫秒不会跳过）。
- 已完成的调用从 v9 的 `console_calls` 表读（进程重启仍在）；仍在流式中的调用
  只存在于内存 ring，排在页首（`source:"live"`，不落库）。
- 库不可用 / 迁移未跑 → 退回内存 ring，整页 `source:"memory"`。
- 运行时没有该钩子（多 agent 路由下的 ACP agent）→ `501 console_log_unsupported`。
- `cache_hit_rate = cached / input`；`input == 0` 时为 `null`（web 显示 `—`）。

### 23.3 前缀归因（`prefix.reason`）

判定顺序（先命中先返回）：

1. 首次调用 → `first_call`
2. 换模型 → `model_changed`；换 provider → `provider_changed`
3. `system_hash` 变 → `system_changed`
4. `tools_hash` 变 → `tools_changed`
5. 前缀在第 `diverged_at` 条断开：当前该位是新 id → `message_inserted`；上次该位 id 消失 → `history_trimmed`
6. 前缀完全相同但命中率比上次降 > 10 个百分点 → `provider_cache_miss`
7. 其它 → `none`

`message_ids` 只保留前 10 + 后 10，`message_hashes` 前 40 + 后 20；每条记录只多约 1 KB，
且**不存消息内容**。

### 23.4 实时事件（`started` / `finished`）

```text
console.call.started {
  call_id, session, turn, model,
  request {messages, chars, tools, roles},
  prefix {system_hash, tools_hash, common_prefix, diverged_at, reason},
  started_at
}
console.call.finished {
  call_id,
  usage {input, output, cached, reasoning},
  cache_hit_rate, duration_ms,
  response {text_chars, tool_calls},
  error: null | "<code>",
  prefix {…}            // 增量字段：最终归因（started 时还无法知道 provider_cache_miss）
}
```

两帧都已登记进 `nini-protocol`（`EventType` / `KNOWN_EVENT_TYPES` /
`EVENT_DATA_MODELS`），老客户端忽略，新客户端用 `call_id` 原地更新；同一帧重复到达是幂等
（只更新，不新增卡片）。窗口关闭后不再订阅；重新打开先拉一页历史，再跟增量；
relay 重连（`connected` 状态恢复）后重新拉一页，避免漏掉断线期间的调用。

### 23.5 存储与保留（schema v9 → v10）

```sql
CREATE TABLE IF NOT EXISTS console_calls (
  call_id       TEXT PRIMARY KEY,
  session       TEXT NOT NULL,
  turn          TEXT,
  model         TEXT,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  request_json  TEXT NOT NULL,   -- 计数：messages/chars/tools/roles
  prefix_json   TEXT NOT NULL,   -- 哈希与分叉
  usage_json    TEXT,            -- input/output/cached/reasoning
  response_json TEXT,            -- text_chars/tool_calls（无 preview、无正文）
  error         TEXT
);
CREATE INDEX IF NOT EXISTS idx_console_calls_session
  ON console_calls(session, started_at DESC);

-- v10（全部 nullable，v9 的行原样保留、读出来是 NULL）：
ALTER TABLE console_calls ADD COLUMN first_token_ms INTEGER;  -- 首个流式增量距 started 的毫秒（单调时钟）；NULL = 无增量/旧行
ALTER TABLE console_calls ADD COLUMN duration_ms   INTEGER;   -- 单调时钟的调用总时长；NULL = 旧行
ALTER TABLE console_calls ADD COLUMN provider      TEXT;      -- provider id；NULL = 旧行
```

- 只在 `console.call.finished` 落库；`INSERT OR REPLACE` 保证重试幂等。
- 每会话最多 **500** 条，写入时在同一事务里删最旧：
  `DELETE … WHERE session=? AND rowid NOT IN (SELECT rowid … ORDER BY started_at DESC, rowid DESC LIMIT 500)`。
- `first_token_ms` 在流式循环里第一次收到 `TextDelta` / `ReasoningDelta` / `ToolCallDelta`
  时采样（三类都算：推理模型先到思维链，纯工具调用可能没有正文）；**一个增量都没收到**
  （含直接 `ErrorEvent`、重试后仍失败、非流式）就写 `NULL`，**不用 0 兜底**——0 会把
  完全失败的调用画成"首字极快"。它与 `duration_ms` 同一时钟域（`time.monotonic()` 差值），
  所以 `duration_ms - first_token_ms` 是真实时长。
- v9 只新增表；v10 只给 `console_calls` 加上述三列。`PRAGMA user_version` 8→9→10，
  迁移语句的 `ADD COLUMN` 守卫按 **(表, 列)** 判断（`statements_for`），
  所以「列已在、版本号还停在旧版」的库也能正常打开，重复打开幂等。
- 历史不可回填：`first_token_ms` 在 v10 之前不存在，TTFT/生成阶段只能从
  `coverage.instrumented_from` 起画（见 §6.3）。

## 24. 上下文压缩 `/compact`（2026-12-08）

把**较早的一段转录**交给模型压成一份结构化摘要，之后每次请求用「摘要 + 最近 N 条」
代替完整历史。**手动触发**、**只改请求窗口，不删消息**：原始消息全部留在库里，
用户随时还能往上翻（`GET …/messages` 一条不少）。压缩本身**不占回合 token 预算**，
用量单独在响应和事件里上报。

请求前自动压缩（§42）在**每次 provider 请求之前**按水位线同步触发，不占用回合 token
预算；低于阈值时不调用摘要、不改写 summary/floor，也不在回合结束时调度后台压缩。

### 24.1 能力位

`GET /api/info` 的 `capabilities` 里有 `context.compact` 才画输入框/命令面板里的入口。
**只有 core 运行时才宣告**：多 agent 路由下由 `compact_supported()` 探测「已连接的
agent 里有没有 `compact`」；纯 ACP daemon 不宣告，因为那边点下去必然是 501。

### 24.2 `POST /api/sessions/{id}/compact`

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"keep": 6}' "$BASE/api/sessions/ses_…/compact" | jq
# → {"session":"ses_…","floor":"msg_…","count":1,
#    "summary_chars":1234,"dropped_messages":14,"kept_messages":6,
#    "before_chars":123456,"after_chars":23456,
#    "usage":{"input":8123,"output":934,"cached":4096,"reasoning":0}}
```

请求体可省略。`keep` = 保留最近多少个**请求单元**原文（默认 6），服务端夹到
`2..40`：`0` → 2（不会「全压」），`999` → 40（不会花了调用却什么都没压）。

语义：

- 请求单元（unit）= 一次请求里的一条消息；assistant 消息和它产出的 tool result 属于
  同一个 unit（复用 `Agent._transcript_units`，即请求真正使用的切分路径，含 steer
  可见性与图片策略）。
- `dropped = units[:-keep]`（**第二次压缩**从上次的 `floor` 起算，只压「新的一段」），
  `kept = units[-keep:]`；`len(dropped) < 2` → `400 nothing_to_compact`。
- `floor` = `kept[0]` 的 message id。之后构造请求时，`floor` 之前的单元全部不进请求
  （`floor` 那条保留）；它与每回合的条数窗口（`turn.history_floor`）**各自独立**，
  两者取更靠后的那个。T1385 起压缩提交时会把 `sessions.metadata.context.floor` 推进到
  新的 compaction floor（不再清空），`_pin_history_floor` 在存在 compaction floor 时与之
  对齐，因此连续回合的首条 kept unit 保持稳定，直到下一次真正触发压缩。
- 摘要调用：`provider.stream([{system: 固定提示词}, {user: 渲染段}], tools=[], model=<会话模型>)`。
  提示词固定九段式：目标 / 需求 / 已完成 / 关键事实 / 决策 / 死路 / 相关文件 / 未决 /
  下一步，并要求「不超过 1200 tokens，不要客套」。
- 渲染规则（同一份日志两次压缩得到同一份输入）：用户/assistant 文本取前 800 字；工具调用
  只写 `[tool] name(参数前 120 字)`；工具结果只写 `[tool result] ok|error: 前 200 字`。
  渲染后总长超过 60k 字符时**从最旧**开始丢（引擎日志记 `compaction input … dropped
  the N oldest rendered line(s)`）。
- **第二次压缩**的 user 内容 = `## 已有摘要` + 旧摘要 + `## 新增对话` + 新的一段；
  摘要按小节合并（`关键事实`/`死路`/`相关文件` 取并集，`已完成` 保留最近 20 条，
  `目标`/`需求`/`决策`/`未决`/`下一步` 新摘要优先、空则回退旧摘要；详见
  `docs/protocol/contract-v1.md` §42.5），`count += 1`。
- 全有或全无：只有拿到非空摘要才写 `metadata` 和事件；失败时库里的状态一点没变。

### 24.3 摘要怎么进请求

`_effective_system()` 在「会话 role」之后、turn 级 system 之前插入：

```text
## Session summary (earlier messages were compacted)

{summary}
```

系统提示词、role、turn system、指令的顺序其余不变，所以压缩后第一次请求只会
在摘要位置产生一次前缀变化（和换回合同性质的一次 cache miss）。

### 24.4 会话 JSON 的 `compaction`（可选字段）

```json
{"id":"ses_…", "…": "…",
 "compaction":{"count":1,"at":"2026-12-08T10:00:03.412Z",
               "floor":"msg_…","summary_chars":1234}}
```

从未压缩过的会话**没有这个键**（老客户端读到的一直是原来的形状）。摘要正文不上会话
JSON（可能上万字，列表页会白扛带宽）：模型从 system 里读，客户端只用 `floor` 画
「以上为摘要」分隔线、用 `summary_chars` 估算折叠块高度。

### 24.5 事件 `context.compacted`

```text
context.compacted {
  session, floor, count, summary_chars,
  dropped_messages, kept_messages,
  before_chars, after_chars,
  usage {input, output, cached, reasoning}
}
```

已登记进 `nini-protocol`（`EventType` / `KNOWN_EVENT_TYPES` / `EVENT_DATA_MODELS` +
`ContextCompactedData`）；老客户端忽略即可。**转录里不会插入任何消息**——可见性完全靠
这条事件 + `floor`。摘要先落库、再发事件，所以错过事件的客户端在下次请求/详情读里
依然看得到 `compaction`。

### 24.6 `before_chars` / `after_chars` 的口径（估算）

都是**字符数**，不是 token，专门用来回答「这次压缩省了多少」：

- `before_chars` = `len(render(dropped))` + `len(render(kept))`
  ——「若立刻发请求，被折叠段 + 保留段占多少字符」；
- `after_chars` = `len(summary)` + `len(render(kept))`
  ——「压缩后同一份请求占多少字符」。

`render()` 与摘要输入同一套规则（文本 800 / 参数 120 / 结果 200 截断），因此这是
**下界估算**：真实请求还带 tool 输出的 4000 字预算、图片等，字符数也不等于 token。
压缩本身的那次模型调用（提示词 + 渲染段）不计入这两个数。

### 24.7 错误码

| 状态 | `code` | 含义 | 会话是否被改 |
|---|---|---|---|
| 200 | — | 成功 | 写入摘要 + floor |
| 400 | `nothing_to_compact` | 可折叠单元不足 2 个 | 否 |
| 404 | `not_found` | 会话不存在 | 否 |
| 409 | `turn_running` | 该会话有回合在跑（转录还在长），响应带 `running_ms` | 否 |
| 409 | `compact_running` | 同一会话已有一次压缩在进行 | 否 |
| 501 | `compact_unsupported` | 会话归属的 agent 自己管上下文（ACP：opencode / workbuddy），我们不假装能压 | 否 |
| 502 | `compact_failed` | 摘要调用失败 / 空摘要 | 否 |

`turn_running` 与 `prompt` 撞车时的 `session_busy` 是**不同**的 code：前者语义是
「等这一回合结束再压」，客户端按 `running_ms` 显示倒计时即可。

### 24.8 持久化

摘要与 floor 存在会话行的 `metadata`（JSON 文本列，无需新表/迁移）：

```json
{"compaction": {"summary": "…", "floor": "msg_…", "at": "…Z",
                "count": 1, "dropped_messages": 14, "kept_messages": 6,
                "usage": {"input":8123,"output":934,"cached":4096,"reasoning":0}}}
```

daemon 重启后照旧生效（引擎在每回合开始时从库里读一次）。`floor` 指向的消息如果
被删除了：**忽略 floor**（摘要照旧注入，日志里 `log.warning` 一次），不回退成崩。

## 25. 全文搜索本机历史（`GET /api/search`）

「联网搜索全部」的服务端。Web 控制台本地只索引**已加载**的会话，所以「搜索全部」
必须问持有完整历史的机器——就是 daemon 自己。

```
GET /api/search?q=<关键词>&limit=<1..50>&cursor=<上一页的 cursor>   Authorization: Bearer <token>
```

| 参数 | 说明 |
| --- | --- |
| `q` | 必填。去空白后为空 → `400 invalid_query`（不做「空查询返回全库」的傻事） |
| `limit` | 可选，默认 20，上限 50，**钳制**不报错（`0`/负数 → 1）。**短查询（`len(q) < SEARCH_MIN_CHARS`，即比 trigram 下限 3 字短、且没有走 T683 bigram 的）数的是会话，不是消息**（T684，§25.12）：一页里同一会话最多一条 |
| `cursor` | 可选。上一页响应里的 `cursor` 原样带回。缺省/空串 = 正常第一页；带了但不认（另一条查询、索引变过、解不开）→ 从第一页重来并带 `restarted: true` |

响应：

```json
{
  "items": [
    { "sessionId": "ses_…", "messageId": "msg_…", "snippet": "…上下文片段…", "score": 0.83 }
  ],
  "hasMore": true,
  "degraded": true,
  "cursor": "eyJlcG9jaCI6IjIxMDAwMDoyMTAwMDAiLCJtb2RlIjoiZnRzNSIsInF1ZXJ5IjoiXHU0ZWE0XHU0ZWQ4XHU1NmRlXHU2MmE1IiwicmFuayI6LTEuMTI1NzAxNjA1NTM0NTI1N2UtMDYsInJvd2lkIjo0MiwidiI6Mn0",
  "degradedReason": "short_query",
  "restarted": true,
  "restartReason": "index_changed"
}
```

上例把四件「可选」的事一次列全了（真实一页不会既是 `short_query` 又 `restarted/index_changed`
——这里只是为了把字段形状写在一处）。游标解开是
`{"v":2,"query":"交付回报","mode":"fts5","epoch":"210000:210000","rank":-1.1257016055345257e-06,"rowid":42}`
——**这是实现细节，不是契约**：客户端只许原样回传，解析它等于把内部排序键写进 UI。

`items` / `hasMore` / `degraded` 必有；其余是增量字段（老 daemon 不返回，客户端读到就用）：

| 字段 | 语义 |
| --- | --- |
| `cursor` | 不透明续页游标（base64url(JSON)，**客户端不许解析**）。本端点**总是**带这个键：还有下一页时是字符串，最后一页是 `null`。唯一的例外是运行时根本不能翻页（适配器：`degradedReason: contract_scan`），此时是 `hasMore: true` + `cursor: null`，循环条件请写成 `hasMore && cursor` |
| `degradedReason` | 仅在 `degraded: true` 时出现，说明为什么没走索引：`short_query`（trigram 3 字符下限，短查询按设计走 LIKE）、`no_fts5`（这个 SQLite 构建没有 fts5）、`like_fallback`（索引查询报错，这一页降级为 LIKE）、`contract_scan`（适配器模式，只有契约 9 方法的运行时，改走有界扫描）、`unavailable`（库里没有 `parts` 表） |
| `restarted` | 只在**带了 cursor 但用不上**时出现（`true`）。含义是「这一页是第一页，把已渲染的先清掉重画」；空/缺省 cursor 是正常第一页，**不会**出现这个字段 |
| `restartReason` | 与 `restarted` 同时出现：`query_changed`（游标属于另一条查询）、`index_changed`（索引重建/新增了正文，bm25 分数不可比；**T684 起也包括「聚合规则变了 / 游标来自另一种投影」**）、`cursor_unreadable`（解不开、被截断、格式版本不符）、`cursor_unsupported`（运行时没有可翻页的 `search_messages`，如适配器） |
| `cursorDropped` | 仅 **短查询按会话聚合**的页（T684，§25.12）在「已展示会话集合」溢出 512 而 FIFO 淘汰过时出现：一个正整数，表示这个游标已经记不全展示过的会话。分页仍然正确（键集才是顺序），这是排障/提示用 |

### 25.1 查什么、不查什么

索引的正文是 `parts` 里 `type='text'` 的行（用户提问、助手答复、引擎通知）。
不索引：

- `messages.content`：它是同一段文本的镜像列（引擎写正文时同时写 part），再索引
  一遍等于把每句话存两次。真实库实测 19 270 条非空 `content` **全部**有对应的
  非空 text part，所以不漏内容；
- `reasoning`：默认不索引。真实库上它占 132.7 MB（正文只有 12 MB），且没有人翻历史找
  思考过程；想要的人用 `NINI_SEARCH_INDEX_REASONING=1` 显式打开（§25.8，含实测代价）；
- `tool` / `file`：没有 `text`。

### 25.2 索引与降级

FTS5 虚表 `search_parts_fts`（`tokenize='trigram'`），**首次打开时幂等建表并回填**，
之后由 `parts` 上的三个触发器维护（插入 / 流式 upsert / 删除），索引行的 `rowid`
就是 `parts.rowid`，所以查询是 `SEARCH parts USING INTEGER PRIMARY KEY (rowid=?)`
而不是二次扫表（测试里有 `EXPLAIN QUERY PLAN` 断言）。

`trigram` 是 SQLite 内置分词器里唯一能做 **CJK 子串**匹配的（`unicode61` 会把
一整串汉字当一个 token，搜「世界」永远匹配不到「你好世界」）。代价是它的 3 字符
下限：更短的查询无法走索引，改用 `LIKE` 新→旧扫描，并回 `degraded: true` +
`degradedReason: "short_query"`（Web 据此提示「关键词太短，这是慢的那条路」）。
运行环境的 SQLite 没有 fts5 时同样降级（**不 500**），理由是 `no_fts5`。

**例外（T683，§25.10）**：**2 个 CJK 字**的查询由一张独立的 bigram 派生表回答，
走 `bm25` 排序、毫秒级、`degraded: false`。ASCII / 标点 / 中英混排的 2 字查询、
1 字查询仍是上面的 LIKE 降级；3 字及以上完全不变。

### 25.3 作用域

路由只有 `q` / `limit` / `cursor` 三个入参：没有 `path` / `root` / `db` / `session`，
调用方无法把搜索指向另一个 `$NINI_HOME`、另一个 OS 账号的库或另一台机器；请求也
不会被中继聚合到别的机器。`cursor` 是同一条查询在**本 daemon 索引**里的位置，不是一个
「从哪儿读」的地址——认不出来时它只会让这一页变成第一页（`restarted`），不会去别处取数。
鉴权与其它 `/api/**` 一致（`TokenAuthMiddleware`，缺 token → 401）。

### 25.4 实测

| 场景 | p50 | p95 |
| --- | --- | --- |
| 5 000 条消息，FTS 命中（`limit=20`，T669 分页语句） | 3.8 ms | **7.0 ms** |
| 同上，翻到第 6 页（keyset 续页，深度无关） | 6.9 ms | 7.0 ms |
| 1 字符 CJK（LIKE 降级） | 6.9 ms | — |
| 50 000 条消息，命中全部文档的最坏查询 | 1.7 ms | 39.9 ms |
| 真实库副本（19 270 条可索引正文，1.2 GB） | 0.3–1.6 ms | — |
| 真实库副本，2 字符 CJK（LIKE 降级） | 22–41 ms | — |
| 真实库副本，2 字符 CJK（T683 bigram，57 条查询） | **0.19–0.23 ms** | **0.32–0.41 ms** |

第 1 页与第 6 页同一量级是 keyset 的定义性质（没有 `OFFSET` 起身成本）：只要命中集合
不变，第 N 页的代价与第 1 页相同。5000 条那张表比旧语句（1.7 / 5.7 ms）略高，
差在 `ROW_NUMBER()` 取「每条消息最好的那行」——换来的是**消息不会横跨页边界重复**。

真实库副本首次打开（v6→v9 迁移 + 回填 210 k 条 part）耗时 **4.9 s**，文件增长约
7%（1283 MB → 1370 MB）；第二次打开 0.00 s（`search_index_meta` 记录了已回填的
`rowid` 高水位）。已知边界：在 210 k 条 **每条都命中** 的极端查询上 p95 约 283 ms
——`bm25` 要对全部命中排序，这是排序权重层面的取舍，未做优化（见 §25.6）。

### 25.5 翻页游标（keyset，无 OFFSET）

`hasMore` 只说「还有」，`cursor` 说「从哪接着翻」。翻页是**keyset**，不是 `OFFSET`：
偏移量越翻越慢，而且在索引被写入时会重复或漏掉行。

- 排序键 = `(bm25 rank ASC, parts.rowid ASC)`。**rowid 不是可选的**：bm25 打平时它才是
  唯一的次序——实测 80 条命中只有 18 个不同的 bm25 值，只按 `rank` 续页会把整个平局组
  丢掉或重复。`rowid` 每行唯一，所以 `(rank, rowid)` 是全序。
- 续页条件是严格`(rank > ?) OR (rank = ? AND rowid > ?)`；`rank = ?` 的等值比较在
  IEEE-754 double 上往返无损（游标里的 float 由 Python `repr` 序列化）。
- **一条消息一页只出现一次**：一条消息可能有多个命中的 text part（回合中途追加的通知）。
  SQL 用 `ROW_NUMBER() OVER (PARTITION BY message_id ORDER BY rank, rowid)` 先取每条消息
  最好的那行，所以消息不会横跨页边界被列两次（页内去重看不到这种情况）。
- 降级路径同样可翻：LIKE 分支的 keyset 是 `parts.rowid DESC`（新→旧），代表行取该消息
  **最新**的命中 part。**T684 起这一页按会话聚合**（一页里同一会话最多一条，`limit` 数会话），
  键集与游标形状见 §25.12；索引路径的分页一个字节都没改。
- 游标绑定三样东西：**查询串**、**应答通道**（`fts5` / `like`）、**索引高水位**
  `epoch = "<search_index_meta.built_upto>:<MAX(parts.rowid)>"`。
  - `built_upto` 变（索引重建/回填）→ 旧游标作废；
  - `MAX(parts.rowid)` 变（**触发器**新索引的行不会动 `built_upto`，这是两个数都要的原因）
    → 语料变了，bm25 的 IDF / 平均文档长度跟着变，分数不可比，旧游标同样作废；
  - 两者任一变化 → `restarted: true` + `index_changed`，回到第一页，**不静默返回错乱结果**。
- 游标解不开（截断、手改、`v` 版本不符、字段类型不对、超长）→ 同样 `restarted` +
  `cursor_unreadable`，HTTP 仍是 200。
- 保证：把一条查询**分页取完**的序列与**一次性大 limit** 的序列**逐位相同**（不只是集合
  相同）——`apps/nini-service/tests/test_search_api.py` 里有 `[10, 10, 5]` 三页并集等于全量、
  且无重复的断言。
- 已知边界：翻页途中**删除**一条既不是 `MAX(rowid)`、也不改 `built_upto` 的行不会被发现
  （任何作用于变化中语料的 keyset 分页都有这一条）。真要强一致，就在一个游标生命周期内
  不写库，或等一轮索引重建。

> **T682 起 trigram 页的排序键是 `(tier, bm25, parts.rowid)`**（`tier` = 会话标题是否命中），
> 因此它的游标是 **三键**（多一个 `tier`）、`epoch` 多一段 `ranker:v2-title`，旧的两键游标
> 会 `restarted` + `index_changed`。LIKE 与 bigram 页**不受影响**（仍是上面的两键 / rowid 键，
> epoch 逐字节不变）。细节、实测数字与按 kind 分解见 **§25.11**。

### 25.6 未做

- 跨机器聚合（一次只搜本 daemon 的库）；
- 排序权重调优（bm25 原样，跨 part 类型不再加权）；
- 客户端 SDK 封装（`nini-client` 尚无 `search` 方法，Web 直接打 HTTP）。

### 25.7 `/api/info` 的搜索能力位与 `search` 对象（T670）

客户端不该「先搜一次再猜」这台 daemon 能不能搜、走哪条路、最短几个字、`limit` 封顶多少。
`GET /api/info` 因此多了两组**从真实状态算出来**的字段（不是常量抄写）：

```json
{
  "capabilities": ["sessions", "…", "search", "search.cursor", "search.degraded"],
  "search": { "available": true, "mode": "fts5", "minChars": 3, "maxLimit": 50 }
}
```

能力位（沿用现有字符串风格，**都只在真的支持时才出现**）：

| 位 | 语义 | 缺省含义 |
| --- | --- | --- |
| `search` | 本 daemon 会应答 `GET /api/search`（索引、LIKE 扫描、内存扫描或契约扫描皆可） | 没有可搜的语料（库里没有 `parts`） |
| `search.cursor` | `cursor` 能翻页：应答实现接受 T669 的 `cursor` 关键字 | 只能取第一页；带 `cursor` 会回 `restarted: true` / `cursor_unsupported` |
| `search.degraded` | 一页可能合法地是降级结果（`degraded: true` + `degradedReason`）——索引可用时是短于 `minChars` 的查询，无索引时是每一页 | 不会出现降级页 |
| `search.recent` | `GET /api/search/recent`（按消息时间翻页，T673，§25.9）能应答时出现 | 端点不存在或本机 runtime 不实现 `search_recent`（适配器/stub）→ 不参与跨机时间序搜索 |

**T683 没有新增能力位**（有意为之）：2 字 CJK 走不走索引，客户端唯一能据以行动的
问句是「最短的索引查询几个字」，而那已经由 `minChars` 一个表达回答（就绪 2 / 否则 3）。
再加一个 `search.bigram` 就是同一个问句的第二个拼写，正是 T670 立的规矩要防的东西；
`mode` 的枚举（`fts5` / `like` / `null`）同样不动——它回答「**有没有**索引」，
不回答「**哪张**索引」。哪张索引只活在游标里（`mode: "bigram"`，§25.10）。
**归属**：这份词汇表仍归 T670；T683 的结论是「不新增」，依据写在这里，避免下一轮
又有人加一个与 `minChars` 同义的位。

**归属（别让两张卡各写一半）**：`search` 对象的形状与上面这份能力位**词汇表**归 T670；
`search.recent` 置不置 1 **只由「recent 端点是否存在」决定**——两道闸都在
`nini_service.search_api`：`SEARCH_RECENT_ROUTE_READY`（T673 与路由同一提交里翻成 `True`）
且运行时真的实现了 `search_recent`；任一不满足就不发这一位（T673 起第一道恒为真，
所以现在**取决于 runtime**：真库 daemon 发，适配器/stub 不发）。
因此这里**没有 `orders: ["recent","relevance"]` 之类第二个说法**：
「能不能按时间搜」只有 `search.recent` 一个表达，`mode` 只描述 fts5/like 应答通道。

`search` 对象（每个请求现算，不缓存）：

| 字段 | 语义 |
| --- | --- |
| `available` | 是否有搜索能力（`false` 时能力位里不会出现任何 `search*`） |
| `mode` | `"fts5"`＝本机 trigram 索引；`"like"`＝非索引路径（LIKE 扫描 / 内存 dict 扫描 / 适配器或契约扫描）；没有搜索能力时 `null` |
| `minChars` | 走索引的最短查询长度。**T683 起是活的**：CJK bigram 索引就绪且队列清空时是 2，否则是 3（`SqliteStore.search_min_chars()`，常量 `SEARCH_BIGRAM_MIN_CHARS` / `SEARCH_MIN_CHARS` 兜底）。读到 3 只说明「2 字现在还得走慢路径」，不说明这台机器永远不行；`mode: "like"` 时永远是 3 |
| `maxLimit` | `limit` 钳制上限＝`nini_service.search_api.SEARCH_MAX_LIMIT`（当前 50，与 `clamp_limit` 同一来源） |

**老 daemon（0.5.0 及更早的发布版）没有 `search` 对象、也没有这几位能力位**，客户端按此降级：

1. `search` 缺失或 `search.available !== true` → 不渲染「搜索全部」入口（或只给本地搜索）；
2. 有 `search` 但 `mode === "like"` → 搜索照用，但别承诺「快/按相关度」，可提示「慢路径」；
3. `minChars` 缺失 → 按 3 处理（老 daemon 的 trigram 下限也确实是 3）；`maxLimit` 缺失 → 按 50 处理再靠 `400`/钳制兜底；
4. 能力位是**增量**的：老 daemon 的 `capabilities` 里没有 `search*` 不代表搜索一定不能用（它可能只是没声明），
   所以「入口显不显示」的判据是 `search.available`（新）**或** `search` 位（旧），两者取或。

### 25.8 reasoning 是否入索引：`NINI_SEARCH_INDEX_REASONING`（T672）

索引的语料是 `parts` 里 `type IN (...)` 的行；默认 `('text')`，与 0.5.0 完全一致。
`reasoning`（思考过程）默认**不进索引**。如果想要，显式打开：

```
NINI_SEARCH_INDEX_REASONING=1     # 1 / true / yes / on（大小写不敏感）
```

- **默认关闭**，任何拼写错误/空值/`0` 都保持默认（不会因为一个 typo 改变索引内容）；
- 打开后：索引与 LIKE 降级路径的语料同步变成 `text` + `reasoning`（短查询不会看到两套答案）；
  `nini_core.MemoryStore`（内存库，供测试和 `MemoryRuntime` 用）跟随同一开关，保证两套实现的
  答案一致；daemon 的 in-process stub 没有索引，开关对它无意义；
- **切换会让 `epoch` 变**：epoch 现在是 `"<flavor>:<built_upto>:<MAX(parts.rowid)>"`，
  `flavor` 为 `text` / `text+reasoning`。只靠两个 rowid 数字看不出「语料换了」——完全重建后
  `built_upto` 与 `MAX(rowid)` 可能碰巧相同，所以语料标签是 epoch 的一部分，旧游标一律
  `restarted: true` + `index_changed`；
- 切换是一次重启（开关在 store 构造时读一次）；索引会**自动重建**：`search_index_meta.flavor`
  与当前语料不符时先清空 `search_parts_fts` 再回填，两个方向都对称（开→关也会把 reasoning 行清掉）；
- 打开后索引体积与延迟代价见下表。实测环境：真实库 `~/.nini/nini.db` 的
  `sqlite3.backup` 副本（753 会话 / 111 296 条消息 / 210 747 个 part），
  Python 3.12 + SQLite 3.53.1（fts5 trigram），macOS 24 核；两种语料各用同一份副本、
  同一批 14 条查询。

| 语料（真实库 753 会话 / 111 296 条消息） | 索引行数 | FTS 索引字节 | 文件体积 | 首开耗时 |
| --- | --- | --- | --- | --- |
| 默认：`text`（19 273 个 part，12.0 MB 正文） | 19 270 | 75 677 696（75.7 MB） | 1.37 GB | 0.02 s（沿用已有索引） |
| 打开：`text` + `reasoning`（+76 980 个 part，132.7 MB） | 96 244 | 587 702 272（587.7 MB） | 1.88 GB | 34.81 s（整库重建） |
| 变化 | +76 974（+399%） | **+512 024 576（+676.6%）** | +513 MB（+37.5%） | — |

延迟（每条查询 15 次、`limit=20` 第一页、预热后计时，单位 ms）：

| 指标 | 默认（text） | 打开（+reasoning） | 变化 |
| --- | --- | --- | --- |
| 全部 210 次 p50 | 0.46 | 0.95 | +0.49 |
| 全部 210 次 p95 | 8.05 | **447.18** | +439.13 |
| 高频宽查询（`Let me` / `request`）p50 | 4.19 | 81.77 | +77.58 |
| 同上 p95 | 8.58 | **549.67** | +541.09 |

召回（命中**消息数**，按同一批关键词）：

| 查询 | 默认 | 打开 | 变化 |
| --- | --- | --- | --- |
| `代码质量`（对照，几乎只在正文） | 12 | 12 | 0 |
| `网关请求` | 3 | 4 | +1 |
| `实现方式` | 19 | 28 | +9 |
| `文件内容` | 23 | 37 | +14 |
| `需要检查` | 3 | 22 | +19 |
| `测试结果` | 23 | 54 | +31 |
| `让我看看` | 0 | 62 | +62 |
| `确认一下` | 75 | 146 | +71 |
| `function` | 67 | 4 339 | +4 272 |
| `should be` | 12 | 6 792 | +6 780 |
| `request` | 488 | 6 178 | +5 690 |
| `the user` | 39 | 12 201 | +12 162 |
| `Let me` | 664 | **59 831** | +59 167 |

**结论：默认不进索引（保持 0.5.0 行为）。** 依据三条实测：

1. **体积**：索引 +512 MB（+676.6%），整个库 +37.5%；索引从「正文的 6.3 倍」变成
   「正文的 49 倍」——132.7 MB 的思考过程被 trigram 放大成 512 MB 索引；
2. **延迟**：高频宽查询 p50 4.19 → 81.77 ms、p95 8.58 → 549.67 ms（`Let me` 命中 6 万行，
   `bm25` 要对整组排序）。日常短词不受影响，但最容易被用户试的那类「常见词」直接慢 20–60 倍；
3. **召回**：增量几乎全是英文思考碎片（`Let me` 一条涨 59 167 条），中文查询只涨个位数到
   几十条；同时高频思考词会把正文命中的 `bm25` 排名压下去（语料从 1.9 万篇变成 9.6 万篇，
   IDF 被稀释）。换句话说，多付 6.8 倍索引体积，换来的是把「翻历史找答案」变成「搜到一堆
   Let me」。

想搜思考过程的人可以显式打开（代价是首开 ~35 s 重建、索引约大 7 倍）；这也正是它必须是
**显式开关**、而不是默认值的原因。


### 25.9 时间序翻页：`GET /api/search/recent`（T673，跨机合并的服务端一半）

「一次查询覆盖多台机器」的合并序是**时间**（跨库唯一可比、可解释、可无状态续页的量）。
这条路由就是它的服务端一半：**排序键与翻页键是同一把全序**
`(messages.created_at DESC, messages.id ASC)`，所以合并层可以「恰好排除已经发出的行」，
而不必在两套顺序之间翻译。

```
GET /api/search/recent?q=<关键词>&limit=<1..50>&beforeT=<ISO>&beforeMessageId=<msg_…>
Authorization: Bearer <token>
```

| 参数 | 说明 |
| --- | --- |
| `q` | 必填。去空白后为空 → `400 invalid_query` |
| `limit` | 可选，默认 20，上限 50，**钳制**不报错（与 §25 同一个 `clamp_limit`） |
| `beforeT` | 可选。上一页 `next.t`（或任一 `items[].createdAt`）**原样**回传；缺省 = 最新一页 |
| `beforeMessageId` | 可选。上一页 `next.messageId`。**必须与 `beforeT` 同时传**；只传它 → `400 invalid_cursor` |

续页条件是严格「排在后面」，与排序方向完全一致：

```sql
created_at < :beforeT OR (created_at = :beforeT AND message_id > :beforeMessageId)
```

- `createdAt` 取 **`messages.created_at`**（消息时间），不是命中 part 的时间：一条消息只有
  一个排序键，与命中哪个 part 无关，否则同一条消息会随命中 part 在时间轴上跳位；
- 只传 `beforeT` 是**允许**的（人工调试），语义是 `created_at < :beforeT`——它会把同一毫秒
  剩下的行**跳过**；聚合层（客户端）**永远两个一起传**；
- `beforeMessageId` 单独出现只能表示「忽略锚点、重新给第一页」，那正是这条路由要防的重复，
  所以是 `400`；
- `beforeT` **不做格式归一化**：它和 `messages.created_at` 是同一个字符串比较。
  `…10.412Z` 与 `…10.412+00:00` 是同一时刻但不同字符串，改写任何一边都会移动页边界。
  客户端原样回传即可；手打一个另一种拼写的 `beforeT`，得到的是「字典序更旧」而不是
  「时间更旧」。

响应：

```json
{
  "order": "recent",
  "items": [
    { "sessionId": "ses_a", "messageId": "msg_0192f3a1c0", "snippet": "…deploy gateway…",
      "score": 1.93, "createdAt": "2026-12-11T03:22:10.412000+00:00" }
  ],
  "hasMore": true,
  "next": { "t": "2026-12-11T03:22:10.412000+00:00", "messageId": "msg_0192f3a1c0" },
  "degraded": false,
  "partial": false,
  "epoch": "text:210000:210000",
  "builtUpto": 210000
}
```

| 字段 | 语义 |
| --- | --- |
| `order` | 恒为 `"recent"`。**它是被报出来的，不是被假设的**：聚合层读到 `200` 但 `order` 不是这个值，必须判 `unsupported`，不能把它的页混进时间轴（老 daemon 可能静默忽略排序参数） |
| `items[]` | `{sessionId, messageId, snippet, score, createdAt}`，按 `createdAt DESC, messageId ASC`。`score` 是 bm25，**只用于展示**（库内量纲，跨库不可比） |
| `hasMore` | 还有下一页。**末页 `next: null`**；`hasMore: true` 而 `next: null` 只有一种解释：应答方不能翻页 |
| `next` | `{t, messageId}` = 本页最后一条的**合并键**，直接当下一页的 `beforeT` / `beforeMessageId`；末页是 `null` |
| `degraded` / `degradedReason` | **只装「答了但走了慢路径」**：`short_query`（trigram 3 字符下限）、`no_fts5`（这个 SQLite 构建没有 fts5）、`like_fallback`（索引查询报错，本页降级为扫描）。命中集合在 `hasMore` 语义内是完整的 |
| `partial` / `partialReason` | **装「这一页答不全」**：`unavailable`（库里没有 `parts` 表——**不是**「没搜到」）。与 `degraded` 是硬边界，互不冒充 |
| `epoch` | 索引高水位的字符串形式（同 §25.5 的三段：`<flavor>:<built_upto>:<MAX(parts.rowid)>`）。**时间序翻页不看它**——时间锚点跨索引重建、跨 fts5↔LIKE 都仍然有效；报出来只是让客户端能提示「索引还在回填」 |
| `builtUpto` | `search_index_meta.built_upto`（索引已覆盖到的 `parts.rowid` 高水位）。同上，只是信息，不使锚点失效 |

**错误码**

| 状态 | `code` | 触发 |
| --- | --- | --- |
| 400 | `invalid_query` | `q` 去空白后为空 |
| 400 | `invalid_cursor` | `beforeMessageId` 没有配 `beforeT`；或 `beforeT` 不是 ISO-8601 |
| 401 | `unauthorized` | 缺 token（与所有 `/api/**` 一致） |
| 404 | `unsupported` | 本机 runtime 不实现 `search_recent`（适配器 / stub）。**注意**：路由存在但答不了时给 404，与「老 daemon 根本没有这条路由」是同一个信号 |
| 500 | — | 未预期的库错误（索引查询失败会先降级为 LIKE 并标 `like_fallback`，不是 500） |

**老 daemon 降级（客户端顺序）**

1. **首选 `/api/info` 能力位**：没有 `search.recent`（§25.7）→ 直接判 `unsupported`，一次探测、
   不发注定 404 的搜索请求。`search.cursor` **不能**替代它——那只说明「能翻 bm25 页」，
   不说明「能按时间翻页」；
2. **兜底路径探测**：`GET /api/search/recent` 返回 `404/405/501` → `unsupported`；
3. **`200` 但 `order !== "recent"`** → 也判 `unsupported`：那台机器的页不是时间序，
   混进合并列表会让用户看到的顺序既不是时间也不是相关度。

加了一位 `search.recent` 不代表老 bm25 端点变了：`/api/search` 的 `cursor`、`epoch`、
`restarted` 与短查询降级一个字都没动（T674 的基线数字依赖它）。两类游标**不互通**：
`/api/search` 的游标锚在 `(bm25 rank, parts.rowid)`，这里的锚是 `(created_at, message_id)`；
拿错游标的结果是「同一毫秒重复或漏行」，而且在返回体里**不会变红**。

**索引**：`messages(created_at DESC, id ASC)`（`idx_messages_created`），在 store 打开时
幂等创建（`_REQUIRED_INDEXES`，已标记版本的库也能补上）。建在 `messages` 上而不是 `parts` 上：
排序键是消息级的，建在 `parts` 上会让 keyset 与排序键再次不同构。LIKE 降级页也走这个索引
（`SCAN m USING INDEX idx_messages_created`，每条消息用 `idx_parts_message` 探一次 parts，
命中即停），所以**降级页与索引页翻的是同一把键**——否则跨机合并会漏行。

#### 25.9.1 新旧版本并存：选择规则、混合版本判据与回退语义（T689）

**一句话**：`/api/search` 回答"按相关度找到一条"，`/api/search/recent` 回答"按时间翻页、可跨机合并"。
客户端按**要回答的问句**选路由，不按"哪条先成功"选；两条路由的游标**不互通**。

**一次搜索走哪条**

| 场景 | 路由 | 判据 |
| --- | --- | --- |
| 单机搜自己的历史（结果页 / 命令面板命中列表） | `/api/search` | 只有一个 host，相关度有用，`cursor` 在同一索引内可翻页 |
| 多机「搜索全部」（≥2 台，结果合成一张列表） | `/api/search/recent` | 合并需要一把跨库可比的键＝消息时间；bm25 分数不可跨库比较 |
| 单机但要**时间序**（"最近聊了什么"） | `/api/search/recent` | 问句是时间不是相关度；`search.recent` 位在就优先它 |
| 0.5 主机（无 `search.recent`） | 不参与联邦；单机路径仍是 `/api/search` | `/api/info` 无 `search` 对象、无 `search*` 位 |

**不得混用**：不能把 `/api/search` 的一页按 `createdAt` 塞进时间轴——0.5 的命中项根本没有 `createdAt`；
即便补上，它的第二页锚是 `(bm25 rank, parts.rowid)`，与时间序不同构。拿错游标不会在返回体里变红，
只会重复或漏行（§25.5 的两类游标不互通）。

**为什么 `recent` 不需要 `mode` 围栏**

`mode` / `minChars` / `epoch` 描述的是"这条 bm25 页是怎么算出来的"，而 `/api/search` 的游标锚在
`(rank, parts.rowid)` 上：索引重建、`built_upto` 前进、fts5 与 LIKE 互换都会让旧游标失效，所以那条
路由必须带上索引代次的围栏（§25.5）。

`recent` 的锚是 `(messages.created_at, messages.id)`——**它是数据，不是索引**：

- 重建索引、回填、fts5↔LIKE 互换，时间键不变，旧锚仍有效；
- 两台机器各自的 `mode` 可以不同（一台 fts5、一台 like），合并只看时间、不看分数，
  `degraded` 只是逐台展示"这页走了慢路径"，命中集合在 `hasMore` 语义内仍然完整，**不影响合并正确性**；
- 因此 `epoch` / `builtUpto` 只做信息展示，**不参与**锚点校验。
  需要围栏的仍然是**顺序本身**：`order !== "recent"` 必须判 `unsupported`（见本节上方
  「老 daemon 降级」第 3 条），因为那等于应答方说"我忽略了你按时间的要求"。

**0.5 主机能不能贡献「最新消息」：不能**

1. 它没有这条路由：`/api/info` 无 `search.recent`，`/api/search/recent` 返回 404/405/501；
2. 它的 `/api/search` 命中项只有 `{sessionId, messageId, snippet, score}`，**没有 `createdAt`**；
3. bm25 首页是"相关度最高的一页"，**不是最新的一页**；当成最新会把两套顺序混成一列，
   用户看到的既不是时间也不是相关度；
4. 它没有时间锚，无法续页，合并层"恰好排除已发出行"的前提不成立。

结论：标 `unsupported`（**不是** `unavailable`、**不是** `error`），**不请求、不合并**，
UI 明确提示升级这台机器；同一游标内只判定一次，后续页只列状态、不再发请求。

**混合版本的端到端判据（可执行）**

一台 0.6 + 一台 0.5，一次联邦搜索必须同时满足：

1. `hosts[]`：0.5 那台 `status:"unsupported"`、`count:0`、`pageable:false`；
2. `unanswered[]` 带 `reason`，三种来源可区分：能力位缺失 `no_recent_capability` /
   路由 404 `not_found`（或服务端给的 `unsupported`）/ 200 但顺序不符 `order:<值>`（缺省键为 `order:missing`）；
3. `items[].hostIds` 只含 0.6 那台；
4. 顶层 `partial:true`——用户看到的是"部分结果"，不是"没有结果"；
5. `unanswered[].skipped` 说清"哪台、哪一段"：该台从未贡献锚点时 `from:null`（从最新起），
   本页 `cut` 为 `to`；**两台都不可用且一页都没展示过时 `{from:null,to:null}` = 全程缺失**
   （渲染成"这台机器整段缺失"，不得渲染成"这台没有命中"）；
6. 0.5 那台只被 `/api/info` 读一次：`supported:false` 时零请求、零 404；`supported:undefined`
   时最多一次探测；任何情况下都不请求它的 `/api/search`。

`/api/info` → host 标志的三值规则（SDK `searchRecentSupport(info)`，任何载荷都不抛）：

| `/api/info` 形状 | `supported` | 含义 |
| --- | --- | --- |
| `capabilities` 含 `search.recent` | `true` | 0.6 真库 daemon |
| 有其它 `search*` 位但无 `search.recent` | `false` | 0.6 的适配器 / stub：会说话但不服务这条路由 |
| 无 `search*` 位且**无** `search` 对象 | `false` | 0.5：路由不存在 |
| 无 `search*` 位但**有** `search` 对象 | `undefined` | 0.6 但无索引语料：路由在，答案应是 `partial:"unavailable"`，不要误判"该升级" |
| 没有可用的 `capabilities` | `undefined` | 不知道：探一次，404 定案 |

`supported:false` = 不发请求、直接 `unsupported`；`supported:undefined` = 照旧发一次请求，
由 `mapHostError`（404/405/501 → `unsupported`）定案。`pageable` 同规则取 `search.cursor` 位。

**升级顺序：先升 daemon，再升客户端**

- **daemon 先升**：旧客户端根本不调 `recent`，`/api/search` 一个字没变（§25.10 的基线不受影响）；
- **客户端先升**：0.6 主机正常贡献，0.5 主机被标 `unsupported`；若**两台都还是 0.5**，
  联邦页是 `items:[] + partial:true + 两台 unsupported + 全程缺失窗口`——是"已解释的不可用"，
  不是"没有结果"；单机路径（`/api/search`）仍在，UI 不应因联邦页为空就隐藏搜索框；
- 因此"两台都不可用"只会出现在"客户端先升 + 全组都是 0.5 + UI 只走联邦路径"这一种组合里，
  且是**有解释的**；发布建议仍是 daemon 先行、客户端同一窗口跟进。

### 25.10 2 字中文查询：CJK bigram 派生索引（T683）

`trigram` 对 2 字查询返回 **0 行**而不是「慢一点」（实测：`MATCH '"检索"'` 与
`MATCH '检索*'` 都是 0 行——分词器按 3 字切 token，2 字没有 token）。所以 0.5.0 起
这类查询走 `LIKE '%q%'` 全表扫描：真实库副本上 p50 **170–200 ms**，而且顺序是
「写入先后」，与相关度无关。T683 给**这一种形状**（两个 CJK 字）加了第二条派生索引，
其余查询一个字都没动。

#### 索引路径

| 对象 | 作用 |
| --- | --- |
| `search_bigram_fts`（FTS5，`tokenize='unicode61'`） | 正文不是原文，而是原文里**相邻 CJK-CJK 字对**（`今天我们来检索短查询` → `今天 天我 … 检索 索短 …`）。一个 2 字查询因此是**一个 token**，命中即「原文包含这个相邻对」，与 LIKE 的匹配集合**逐条相等** |
| `search_bigram_map(part_rowid)` | 「这个 part 已经被 worker 处理过」。对账的 ANTI JOIN 打在它上面：它是 index-only 小表，不依赖 FTS 影子表的读放大；没有 CJK 字对的行（纯英文正文）也要有这一行，否则每次对账都会重新入队 → 永久抖动 |
| `search_bigram_queue(part_rowid, enqueued_at)` | 写入侧 outbox。`parts` 的触发器**只入队**，同一 part 反复入队只留一行 |
| `search_index_meta(source='parts:bigram')` | 自己的一行：`built_upto`（最后一次全量入队时的 `MAX(parts.rowid)`）、`flavor`（判据版本）、`applied_seq`（worker 真的改过索引行的次数） |

**写入路径只入队。** 在 `parts` 触发器里同步生成 bigram 是设计的第一版：160 字的
part 0.16 ms，**8 KB 的 part 191 ms**（递归 CTE + `group_concat` + 一次长 FTS 写），
而 SQLite 只有一个写者——粘贴一段日志就把所有写入堵 191 ms。现在：

| 触发 | 动作 | 实测 |
| --- | --- | --- |
| `AFTER INSERT ON parts` | `INSERT … SELECT new.rowid WHERE NOT EXISTS(队列里已有这一行)` | 微秒级（见下方实测） |
| `AFTER UPDATE OF text, type` | 同上，且 `WHEN old.text IS NOT new.text OR old.type IS NOT new.type`：流式 upsert 每 token 重写同一个 part，值没变就不入队，否则空批次会让游标反复 restart | 同上 |
| `AFTER DELETE ON parts` | **同步**删 FTS 行 + map + 队列行（O(1)，不产生长事务） | 与原来同量级 |

> 触发器里用 `WHERE NOT EXISTS` 而**不是** `INSERT OR IGNORE`：**`AFTER UPDATE` 那一条**
> （流式重写在 `ON CONFLICT(id) DO UPDATE` 的 update 分支上触发）体内若写 `OR IGNORE`，
> SQLite 会用**外层语句**的冲突策略覆盖它，`OR IGNORE` 变成 ABORT —— 队列里那一行还在
> pending 时，同一条 part 第二次流式重写就 `UNIQUE constraint failed`。实测四分矩阵（同一
> 条 upsert 序列、只换触发器的写法）：insert 用 IGNORE + update 用 GUARD → 通过；insert 用
> GUARD + update 用 IGNORE → 必失败；两条都是 GUARD → 通过。所以守卫是「让重复不可能」，
> 不是「请求忽略重复」。（`test_insert_upsert_and_delete_keep_the_index_in_sync`
> 是它的回归测试：连续两次 upsert、中间不 drain。）

**worker**（`SqliteStore.run_bigram_indexer`；daemon 在 `_lifespan` 里起一个任务，
`finally` cancel）：每批 **≤ 200 行 / ≤ 4 000 字**，整批一个 `BEGIN IMMEDIATE`；
批内先读正文、与已索引的 body 比对，**相同就只清队列、只补 map**（不写 FTS、不推进
`applied_seq`）；一批里至少一条真变更才 `applied_seq + 1`（单调递增）。单批超过 8 ms
就把字符预算减半（500 字地板）。没有 worker 的进程（CLI / 测试）用
`await store.drain_bigram()`，语义与 worker 完全相同。

**对账**走集合差，不是行数（行数拿不到 rowid，还会被「缺一个 + 多一个」抵消）：正向
`parts` 有、`map` 与 `queue` 都没有 → 重新入队；反向 `map` 有、`parts` 已删或不再
可索引 → 删 map + FTS 行（真删了才推 `applied_seq`）。三处 predicate（入队 / worker /
正向对账）是**同一份** `type IN (…) AND text IS NOT NULL AND text <> ''`。对账**不进
`open()`**（副本实测冷 671 ms / 热 139 ms 的全表扫描）：worker 空闲轮（每 300 s 一次）
或手工 `await store.repair_bigram()`。

**体积**：bigram ≈ trigram × CJK 字占比（每「被索引的字符」成本几乎相同，见 §25.8 的
10.6 B/字符）。

#### `mode` 的边界（写死）

- `/api/info.mode` 的枚举**还是三个值**：`fts5` / `like` / `null`，`bigram`
  **永远不会**出现在这里。`mode` 回答「有没有索引」，不回答「哪张索引」；`/api/search`
  的 2 字 CJK 页 `degraded` 是 `false`，不会再出现 `short_query`。
- `mode: "bigram"` 只活在**游标**里（与 `fts5` / `like` 并列的第四个取值）。旧 daemon
  收到它走 `mode != mode` 分支 → `restarted: true` + `index_changed`，这正是
  「不认得就不接着用」。因此**不需要**升游标 `v`。
- 页的形状不变：排序键与游标键仍是 `(bm25 rank ASC, parts.rowid ASC)`，
  `ROW_NUMBER() PARTITION BY message_id` 在 keyset 过滤**之前**，`_page_search_rows`
  与游标编解码全部复用。候选行额外用 `p.text LIKE ? ESCAPE '\'` 复核一次：判据漂移造成
  的假阳性进不了页（假阴性靠差分测试与对账）。

#### 就绪门（宁可慢，不可少行）

```
bigram_ready = 索引已建 且 flavor 匹配 且 (SELECT COUNT(*) FROM search_bigram_queue) == 0
```

- **队列非空 → 2 字回落 LIKE**，`degraded: true` + `degradedReason: "short_query"`，
  与今天的语义一模一样。理由：队列里恰好是最新写入的行，而「搜我刚说的话」是最频繁的
  短查询；为了快一点而返回半份结果不可接受。
- 升级后第一次 `open()` 只做「建表 + 一次性全量入队」（25 264 行实测 **108.7–141 ms**，
  两次 run，页缓存热，含 DDL，只跑一次；口径见下方实测表），worker 在后台追平；这段时间
  2 字是 LIKE 而不是半份结果。
- `/api/info.search.minChars` 因此是**活数**：就绪 2，未就绪 3。客户端**不要**把
  `minChars` 当「2 字一定慢」的判据——就绪后 2 字是快的。

#### restart 语义

`epoch` 追加两段：`f"{flavor}:{built_upto}:{MAX(rowid)}:{SEARCH_BIGRAM_FLAVOR}:{applied_seq}"`。

- `applied_seq` 变（worker 真改过索引行）→ 旧游标 `index_changed` → 显式 restart。
  这和今天「写一行 part 就让 `MAX(rowid)` 变 → restart」是同一类契约，只是触发点从
  「写」挪到「建」。`MAX(rowid)` 在**入队**那一刻就变了，但索引还没变，所以不能只看它。
- 改判据（CJK 集合 / 字对规则）→ 换 `SEARCH_BIGRAM_FLAVOR` → 清表 + 重新全量入队 →
  老游标 restart。
- **不做**「只在 mode 切换时才失效」：`applied_seq` 变了就是 bm25 的分母/IDF 变了，
  不 restart 必然重演 T673 的跨页重复/漏行。
- 实测：没有后台写的正常历史翻页，restart 为 **0**；有一批被应用时必须 restart。
- 浮点边界照旧：锚点用 SQLite 返回的原始 double，Python → JSON → Python 逐位相等；
  wire 上的 `score` 是给人看的 6 位小数，**不能**当锚点。

#### 做不到 / 没做

- **不覆盖 3 字及以上**：仍走 trigram，索引组成与 bm25 参数一个字没动（identifier /
  phrase 的评测行应与 A 逐位相同）。多打一个字会换算法，两种分数不可比——可接受，因为
  2 字原来的排序是「写入先后」。
- **不覆盖 ASCII / 标点 / 中英混排的 2 字**：保持 LIKE。生成端与查询端用**同一个**
  CJK 判据（`SEARCH_CJK_RANGES`：CJK 统一表意 + Extension A + B–F + 兼容表意 + 假名 +
  半角假名 + 谚文 + 谚文字母）。漏一个块不会有任何报错，只会静默少行，所以差分测试是硬门。
- **`GET /api/search/recent` 本期不改**：聚合路径上的 2 字查询**仍然是 LIKE 慢路径**
  （`short_query`）。所以「搜索整体变快了」不成立，只有 `/api/search` 的 2 字 CJK 页快。
- **会话限槽（一页里同一会话只占一个槽）没有做**：那是召回的另一半，要游标携带已展示
  会话集合，另开卡（T684）。本卡只承诺**延迟**与**排序信号**，不承诺召回提升。
- **没有新增能力位**：故 §25.7 的能力位词汇表不变，理由写在那里。

#### 实测（真实库只读副本，2026-12-11）

环境：`~/.nini/workspaces/default/nini.db` 的 `.backup` 副本（2.41 GB、261 955 个 part，
其中 25 264 个可索引 `text` part），Python 3.12 + SQLite 3.53.1，macOS arm64。
所有数字都在**副本**上测；正式 daemon（4096 端口）未触碰。

| 项 | 值 |
| --- | --- |
| bigram FTS 字节 | **31.5 MB**（`search_bigram_map` 0.21 MB、队列 0.004 MB） |
| 占 trigram 的比例 | 21.8%（同一副本 trigram 144.8 MB） |
| 文件增长 | 2 412 → 2 454 MB（**+42 MB，+1.7%**）；设计阈值 +60 MB，未触及 |
| 被索引行 | 22 071（含 CJK 字对的 part）/ 25 264 已处理（map） |
| 一次性全量入队（= `open()` 总计，含 DDL） | 25 264 行 **108.7–141 ms**：两次 run 走同一条升级路径（同一副本、同一条语句、页缓存热），差异是当时的机器负载与缓存状态，未再单独隔离；冷缓存首次触盘时同语句 1.58 s。**引用这个数就用这个区间，不要只挑一端** |
| 全量追平（worker） | 25 264 行 / 3 890 批 / **5.7 s**（≈4 400 行/s） |
| worker 单批持锁 | p50 **0.65 ms** / p95 **1.78 ms** / p99 7.21 / max 22.79 ms（512 批，4 批 > 8 ms，全部是 `commit`；见下方分阶段表）。机器负载高时同代码量到 p50 1.05 / p95 3.04 / max 39.4 ms——**跑分随机器负载漂，所以判据是分阶段比例不是绝对值** |
| 单次 `parts` 写入（含 trigram + 入队） | p50 **108 µs** / p95 321 µs；同库去掉 bigram 触发器 p50 89 µs → **入队开销 ≈ 19 µs** |
| 8 KB part 写入 | p50 **0.47 ms** / p95 0.92 ms（同步建 bigram 时是 191 ms） |

单批耗时按**三个阶段**拆开（`lock wait` = `BEGIN IMMEDIATE` 等写锁；`statements` = 批内语句，
生成算在这里；`commit` = 提交，含 fsync 与本次提交要跑的 WAL checkpoint）：

| 跑批（真实副本，25 310 行 / 512 批） | p50 | p95 | p99 | max |
| --- | ---: | ---: | ---: | ---: |
| 整批 | 0.65 ms | 1.78 ms | 7.21 ms | 22.79 ms |
| `lock wait` | **0.023** | 0.03 | — | **0.10** |
| `statements` | **0.42** | 0.67 | — | **1.10** |
| `commit` | 0.20 | 1.24 | — | **22.47** |

**结论：超过 8 ms 的批次全部是 `commit` 主导**（22.47 / 12.13 / 11.06 / 9.36 ms 都在提交里，
同一批的语句只有 0.25–0.66 ms）；等锁与索引计算在 512 批里最大分别是 **0.10 ms** 和
**1.10 ms**。也就是说：**长尾是文件系统（WAL 落盘 / checkpoint），不是索引计算，也不是
part 太长**——判据只看上面的分阶段比例，别看批耗时绝对值。

> 试过并**回滚**：给 worker 连接加 `PRAGMA synchronous=NORMAL`（它只写派生表，掉一次提交
> 由对账重排即可）。实测长尾没变（仍是 21 ms），因为瓶颈是 checkpoint 的**写 I/O** 而不是
> commit 的 fsync。留着就是白降持久性，所以代码里只保留 `busy_timeout`，注释写明了原因。

**首次大写入**（升级后回填 25 k 行）会连续提交几百批，其中注定有几次撞上 WAL checkpoint：
**可能有一次几十 ms 的 `commit` 抖动，来源是 WAL 提交/checkpoint 的落盘 I/O（`wal_autocheckpoint`
默认每约 4 MB WAL 触发一次），不是索引计算**，也不阻塞用户写入超过那几十 ms。

### 25.10.1 日志里那条 `bigram batch held the write lock for …` 怎么读

它是唯一需要人看的运行时信号，三个数字直接指向三种不同的负责人：

| 日志里 `mostly` 后面是 | 含义 | 去查什么 |
| --- | --- | --- |
| `commit N ms` | 提交时磁盘慢（fsync / WAL checkpoint 落盘） | 磁盘 / 本机 I/O；不是索引 |
| `lock wait N ms` | `BEGIN IMMEDIATE` 等锁：另一连接正持写锁，**或**事件循环被阻塞（BEGIN 的 await 在飞时整个循环停了） | 同库的另一个写者（另一个进程/第二个 store 的 open 与回填），或同进程里阻塞事件循环的同步代码（`time.sleep`、大 `json.dumps`、阻塞文件 IO） |
| `statements N ms` | 批内语句（FTS 写 + 生成） | 行数/字符数、超大 part；负载高时 WAL 追加也会算在这里 |

判据是**同一批的三段比例**，不是绝对时间。实测两种形状（都是 60 条 8 字 fixture、真实 store
+ 后台 worker，唯一变量是「写 fixture 的那段代码做什么」）：

| 条件 | 批耗时 | wait | statements | commit |
| --- | ---: | ---: | ---: | ---: |
| 每次写后 `await asyncio.sleep(60ms)`（让出循环） | p50 1.94 / max 6.00 ms | 0.19–4.4 | 1.2–3.9 | 0.4–1.6 |
| 每次写后 `time.sleep(60ms)`（**阻塞**循环） | p50 65.9 / max 74.1 ms | **60.7–67.0** | 0.5–7.9 | 0.3–2.7 |
| 每次写后第二个 `SqliteStore.open()`（抢写锁） | p50 0.81 / max 0.96 ms | 0.03–0.05 | 0.6 | 0.1–0.3 |
| 同盘并发 1.5 GB `dd` | p50 1.6 / max 10.9 ms | 3.7–9.2 | 0.3–1.0 | 0.5–2.3 |

**没有任何 DDL 在锁内。** 三张表与三个触发器只在 `open()` 的 `_ensure_bigram_index()` 里建
（与 trigram 同一处），批内只有 `SELECT`/`INSERT`/`UPDATE`/`DELETE`，查询路径也不建表
（`_bigram_usable()` 只探一次队列）。所以「首次查询触发 `CREATE VIRTUAL TABLE`、落在锁路径上」
这条路径**不存在**；表若被外部删掉，批内语句抛 `OperationalError`，本进程标记 bigram 不可用
并回落 LIKE（回退三态见上文）。

读法：**一个 8 字 part 的索引计算是 µs 级**（上表 statements 全程 ≤ 8 ms，p50 0.42 ms/批），
所以任何「单条 8 字 part 占锁 60 ms」都只能是 wait 或 commit；`wait` 又被上面第二、三行区分开
——**60 ms 级的 wait 且 statements/commit 都是亚毫秒，就是事件循环被同步代码堵住了**（阻塞期间
事务还开着，写锁确实被占着），不是 SQLite、不是索引、也不是 budget 调小了就能好的事。

延迟（同一副本、同一批 57 条 2 字查询、每条 5 次取中位数）：

| 路径 | limit=5 p50 | p95 | limit=20 p50 | p95 |
| --- | ---: | ---: | ---: | ---: |
| LIKE（现状） | 167.2 ms | 222.4 ms | 155.1 ms | 201.4 ms |
| bigram（本卡） | **0.19 ms** | **0.32 ms** | **0.23 ms** | **0.41 ms** |

召回（focus 视图，53 条有 gold 的 2 字查询；官方 `--limit 5` 口径：前 5 行按消息去重、
再按会话去重）：

| 排序 | Recall@5 |
| --- | ---: |
| LIKE（现状） | **0.380** |
| bigram（bm25） | **0.395**（Δ +0.016，95% CI **[−0.074, +0.103]**，SD 0.321） |

**这就是全部能说的：没有可检出的变化。** 在这套标签上判 2pp 需要约 **990** 条查询（本集
n=53，CI 半宽约 ±9pp），所以「持平」与「小幅提升」不可区分；本卡**不**报告召回提升。
能写死的只有两条非统计结论：**延迟从 150–170 ms 降到 0.2–0.4 ms**，以及**命中集合与
LIKE 逐条相等**（57 条 2 字 + 7 条高频词 `测试`/`用户`/`问题`/`代码`/`文件`/`现在`/`可以`，
最大 df 5 311 条消息，全量命中集合比对 **0 条不一致**）。

差分门为什么必须是硬门：生成端与查询端只要差一个字符块（Extension A、假名、谚文），受影响的
2 字查询会**静默返回 0 行**——不报错、不降级、`degraded` 还是 `false`，只是少行。所以判据
只在 `SEARCH_CJK_RANGES` 一处定义，生成器（正则）与路由（码点判断）都从它派生，测试逐块
比对两侧。

#### 翻页与失效（实测）

- 24 条**完全相同正文**的 part（bm25 全平局）上，`limit ∈ {1, 2, 5}` 逐页拼接的结果与
  `limit=50` 单页**逐位相同**：24 条、无重复、无遗漏、顺序一致，且正常历史翻页 **0 restart**
  （`test_paging_over_bm25_ties_is_exact`）。
- bigram 游标喂给 3 字查询 → `restarted`；喂给「队列非空时的 LIKE 页」→ `restarted` +
  `index_changed`；反向同理（`test_a_bigram_cursor_is_bound_to_its_mode`、
  `test_a_bigram_cursor_is_not_resumed_by_a_like_page`）。
- worker 应用了一批 → `applied_seq` 变 → 旧游标 `index_changed`
  （`test_applied_seq_moves_the_epoch_and_restarts_the_cursor`）；换 `flavor` 重建 → 同样
  restart（`test_a_rebuild_moves_the_epoch`）。
- 就绪门：队列非空 → `degraded: true` + `short_query`，且**新写入的行在 LIKE 页里可见**
  （宁可慢不可少行）；队列清空的边界上，下一页 `restarted`
  （`test_the_ready_gate_falls_back_to_like_while_the_queue_is_dirty`）。

### 25.11 标题命中优先：三键排序 `(tier, bm25, rowid)`（T682）

`GET /api/search` 的 trigram 页现在按 **`tier, bm25, rowid`** 排序，而不是
`bm25, rowid`：

```sql
tier = CASE WHEN s.title LIKE ? ESCAPE '\' THEN 0 ELSE 1 END
```

`tier = 0` 表示**会话标题里出现了这个查询**。同一 tier 内仍按 bm25，bm25 打平再用
`parts.rowid`。一句话：**标题命中的会话整体排在「只在正文里命中」的会话之前**，不改变每个
tier 内部的相关性顺序，也不改变召回集合。

#### 为什么是「层级」而不是「加权/偏移」

「给标题命中加一点分」可以写成 `rank + k*tier`，也可以写成「tier 作为第一排序键」。这是**两个
不同的排序**，而只有后者被实测过（T679，180 条查询集、focus n=166）：`(tier, rank, rowid)` 让
MRR 提升 **+0.030**（95% 配对 bootstrap CI [+0.009, +0.057]），`k*tier` 从未测过。所以生产实现
照抄被测语义：`SEARCH_TITLE_TIER_SQL` 是**唯一**一处定义，语句由它拼出来
（`search_messages_sql()`），测试断言的是「这个常量出现在语句里」，而不是在测试里重抄一遍 CASE。
改这个定义就等于改被测语义，数字必须重跑。

真正的按列加权 `bm25(search_parts_fts, 0.0, 1.0)` 需要 FTS 表里有一个 `title` 列、重建索引、
换 epoch——本卡没做（那是另一张卡的规模），这里是不迁移索引的近似。

#### 只作用于 trigram 路径（`use_index` 为真）

| 路径 | 是否加 tier | 理由 |
| --- | --- | --- |
| trigram（查询 ≥ 3 字符且 `search_mode == "fts5"`） | **是** | 180 条集里 113 条走这条路径，B 的 +0.030 主要来自 identifier / phrase |
| CJK bigram（2 字中文，T683） | **否** | 2 字查询没有在 180 条集的可比口径上测过；T683 的命中集合与 LIKE 逐条相等是它的硬门，换序会破坏那条契约 |
| LIKE 降级（< 3 字符、无 fts5、索引坏了） | **否** | T683 文档明确这条页不动；B 在 short 上的数字是「B 也在 LIKE 页加 tier」测出来的，不能直接搬到只改索引路径的生产形态 |

`/api/search/recent`（T673/T681）**完全不受影响**：它的排序键是
`(messages.created_at DESC, messages.id ASC)`，SQL 不经过 tier，epoch 里也没有 ranker 标签。
测试 `test_recent_is_time_ordered_and_has_no_ranker_in_its_epoch` 钉住这一点。

#### 游标：从两键变三键

- 载荷从 `{query, mode, epoch, rank, rowid}` 变成
  `{query, mode, epoch, tier, rank, rowid}`，**`tier` 只在 trigram 页出现**：
  LIKE/bigram/内存页的游标字节与 T682 之前**完全一致**（没有 `tier` 键），它们也没加 tier。
- 续页条件变成
  `tier > ? OR (tier = ? AND (rank > ? OR (rank = ? AND rowid > ?)))`；把 tier 放在
  `rank` 之后再比较是**错的**（那等于没加，bm25 打平是例外不是常态）。
- **旧游标必须重启，不能静默错页**：一个只有 `(rank, rowid)` 的锚点在「三键全序」里没有位置
  （这一行属于哪个 tier？猜一个就会整段跳过另一个 tier）。所以：
  1. trigram 页的 epoch 追加 ranker 段：`<flavor>:<built_upto>:<MAX(rowid)>:ranker:v2-title`。
     旧 daemon 发的游标 epoch 没有这一段 → `restarted: true` + **`index_changed`**；
  2. 兜底再判一次：epoch 对得上但没有 `tier` 键（手改/拼接的载荷）→ 同样
     `restarted: true` + `index_changed`，回第一页。
  两个分支都不产生「读到一半变了」那种含糊理由。
- `tier` 必须是整数：`"0"`、`0.5`、`true` 都按 `cursor_unreadable` 处理（半懂的锚点就是静默
  漏行的来源）。
- **LIKE / bigram 的 epoch 逐字节不变**（`<flavor>:<built>:<top>` 与
  `<flavor>:<built>:<top>:cjk-bigram-v1:<applied_seq>`）。ranker 段只在 trigram 路径追加，
  否则 T683 的「换 flavor / 批次应用 → restart」测试会因为一个与它无关的改动全红。
- trigram 查询 **运行期回退 LIKE** 时同时重算 epoch（与 bigram 回退一致），本页发出的 LIKE 游标
  在下一页仍然连续。

#### 实测（T679 修好后的 180 条集、同一份只读副本、limit=5、每查询 1 次预热 + 5 次取中位数）

`B*` = 生产口径（tier 只在索引路径）；`B` = T679 测的两通道都加 tier，列出来只为对照。

focus 视图（n=166，主判据）：

| cfg | Recall@5 | Hit@5 | MRR | 零命中 | 会话序变化 | ΔRecall@5 vs A [95% CI] | ΔMRR vs A [95% CI] |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| A 现状 bm25 | 0.541 | 0.813 | 0.592 | 0 | — | — | — |
| **B\* 生产口径** | 0.544 | 0.831 | **0.616** | 0 | 6 | +0.003 [−0.004,+0.012] | **+0.024 [+0.006,+0.048]** |
| B 两通道（对照） | 0.547 | 0.837 | 0.622 | 0 | 8 | +0.006 [−0.002,+0.015] | +0.030 [+0.009,+0.057] |
| C 时间 tie-break（未采纳） | 0.512 | 0.771 | 0.570 | 0 | 48 | −0.029 [−0.059,−0.002] | −0.022 [−0.047,+0.002] |

- **MRR Δ 的 CI 下界 +0.006 > 0**：排得更靠前这件事在 166 条上可判别。
- **Recall@5 不显著变差**（CI 跨 0，且上界 +1.2pp）：召回没有付出代价。
- 6 条查询的会话顺序变了（B* 只动索引路径，所以比 B 的 8 条少 2 条：那 2 条是 short 查询，
  在 B 里被 tier 改过，在 B* 里没动）。

按 kind（focus，Recall@5 / Hit@5 / MRR）：

| kind | n | A | **B\*** | B（对照） |
| --- | ---: | --- | --- | --- |
| identifier | 56 | 0.549 / 0.875 / 0.641 | 0.555 / **0.911** / **0.686** | 同 B* |
| phrase | 54 | 0.702 / 0.815 / 0.650 | **0.705** / **0.833** / **0.678** | 同 B* |
| short | 56 | **0.377** / 0.750 / 0.487 | **0.377 / 0.750 / 0.487（逐位相同）** | 0.385 / 0.768 / 0.505 |

收益全部来自 identifier（MRR +0.045）与 phrase（+0.028）——正是「符号/短语常出现在标题里」的两类；
short 在 B* 下与 A 逐位相同，这既是设计意图，也是「short 的 B 数字来自 LIKE 路径、不能搬」的实证。

局限（与 T679 一起读）：绝对分数不能跨集比；单库单快照，bm25 的 IDF 与平均文档长度是全局量，
换库要重跑；2pp 级差异仍需 ~200 条（本表 B\* MRR 的 SD=0.143，判 2pp 约需 197 条）。

### 25.12 短查询按会话聚合：`limit` 数会话，不数消息（T684）

**一句话：比 trigram 下限（3 字符）短、且没有走 bigram 的查询，一页里同一会话最多出现一次；`limit` 的 K 是会话数。**

#### 为什么只改这一条路径

短查询（`len(q) < SEARCH_MIN_CHARS` = 3，且不是「2 个 CJK 字」）只能走 `LIKE '%q%'`
扫描，这条语句的排序是 **`parts.rowid DESC`** —— 写入先后，与相关度无关（§25.5 最后一条）。
后果是「一页 5 个槽」经常只覆盖 3 个多会话：实测 180 条集的 2 字样本上，top-5 命中里
平均只有 **3.51** 个不同会话，一个话多的会话能独占整页。T683 已经把「2 个 CJK 字」
移到了 bigram 索引上，本卡**不动任何索引路径**，只把这条扫描页的投影从「消息」换成「会话」：

| 路径 | 一页的 K 是什么 | 排序 | 本卡 |
| --- | --- | --- | --- |
| trigram（≥ 3 字符，`fts5`） | **消息**数，同一会话可占多个槽 | `(tier, bm25, rowid)` | 不变 |
| CJK bigram（2 个 CJK 字，T683） | **消息**数 | `(bm25, rowid)` | 不变 |
| LIKE 降级（< `minChars` 且不是 CJK 对） | **会话**数 | 每个会话最新命中 part 的 `rowid DESC` | **本卡** |

与 bm25 top-K 的差别要说清楚，别拿两边的分数比：

- 这里的「top-K」是 **K 个最近活跃的会话**（各自最新命中的写入顺序），不是「K 个最相关的
  消息/会话」——LIKE 扫描没有相关度，`score` 一律 `0.0`，页面上没有可比的排序信号；
- 索引路径上 K 数消息，同一会话可能出现多次（bm25 每消息取一行，但会话不去重）；这里
  一页里同一会话**最多一条**；
- 所以「召回」在这条路径上的含义是「K 个槽覆盖了几个不同的会话」，这是**确定性**指标
  （B 在 ≥K 个会话命中时恒为 K），不是「排序变好了」。

#### 聚合规则（写死）

1. 同一会话的多条命中只保留**最新**一条（`ROW_NUMBER() PARTITION BY session ORDER BY
   rowid DESC`），即该会话最新命中的那一条消息；同会话内部仍沿用现有消息序（没有第二条排序）。
2. 页面按「该会话最新命中 part 的 `parts.rowid`」**降序**排列，`hasMore` / 续页锚点都用它。
3. `limit` 的 K 是会话数：一条会话一个 item，形状与逐消息页**逐字节相同**
   （`sessionId` / `messageId` / `snippet` / `score`），只是「同一会话不再重复出现」。
4. 老客户端不需要改：它只会看到**更少的 item**（同一页从「3 个会话、其中一条重复 3 次」
   变成「5 个会话」），不会看到新字段、也不会看到形状变化。

#### 游标：投影名 + 规则代号 + 已展示会话集合

```
{"v":2,"query":"截屏","mode":"like-sessions","epoch":"text:275302:330101","rank":0.0,
 "rowid":249046,"agg":"sessions:v1",
 "seen":["3f1c…","a90b…"],"seenDrop":0}
```

- `mode` 是**投影名**（不是 `/api/info.mode` 的取值，那个仍是 `fts5`/`like`/`null`）。
  它与 `like` 不同是**有意的第二道锁**：旧 daemon 收到 `mode != mode` 会按 §25.5 回
  `restarted` + `index_changed`，而不是把「按会话的锚点」当成「消息的锚点」接着翻。
- `agg` 是**规则代号**（当前 `sessions:v1`）。聚合规则变（换代表行、换排序、换集合策略）
  就换这个字符串 → 旧游标一律 `restarted` + `index_changed`。**没有 `agg` 的同查询旧游标
  同样 restart**：它是 T684 之前按消息锚定的，续到会话页会静默跳过锚点之上的会话。
- `rowid` 是**本页最后一条被保留的行的 `parts.rowid`**（该会话最新命中），续页条件是
  `rowid < 锚点`（严格更旧），因此每条会话的最新命中只可能落在它该出现的那个位置。
- `seen` 是**已展示会话**的 64-bit 指纹（blake2b-64 hex，**不是** `hash()`——后者每进程加盐）。
  它是有界的：**上限 512**，FIFO 淘汰；淘汰会累加并在响应里报 `cursorDropped`
  （见下）。键集本身已经保证不重复，这个集合是卡面要求的第二道锁，也是「万一排序键换了」
  时仍然成立的那道。
- `epoch` 仍是 `<flavor>:<built_upto>:<MAX(parts.rowid)>`（与 LIKE 页逐字节同一个口径），
  语料变了旧游标就 `index_changed`。

`restart` 的四种情形，按判定顺序：

| 情形 | `restartReason` |
| --- | --- |
| 游标解不开/被截断/字段类型不对 | `cursor_unreadable`（§25 表） |
| `agg` 缺失（T684 之前的同查询游标）或不是当前代号 | `index_changed` |
| `query` 不是本查询 | `query_changed` |
| `mode` 不是 `like-sessions`（另一条路径的游标）或 `epoch` 变了 | `index_changed` |

聚合本身**不新增能力位**：客户端能据以行动的问句仍然是「这一页有几条」，而形状没变。
`/api/info` 的 `search` 对象与 §25.7 的词汇表一个字都不改。

#### 新增的响应字段：`cursorDropped`（可选）

`seen` 溢出 512 时，最早的条目被 FIFO 淘汰，响应多一个 `cursorDropped`：

```json
{ "items": [ … ], "hasMore": true, "cursor": "eyJhZ2ciOi…", "cursorDropped": 7 }
```

- 只在**真的淘汰过**并且这一页还带 `cursor` 时出现；普通页（和所有非聚合页）没有这个键，
  所以形状是**增量**的；
- 它的意思是「这个游标已经记不全所有展示过的会话了」。**分页仍然正确**——键集（`rowid`
  严格递减）才是排序的唯一依据，集合只是第二道锁；这个计数是给客户端/排障看的，不是
  错误。真要「集合永远完整」，只有降低页深或让游标变成服务端状态，两者都不值得。

#### 实测（180 条集里的 2 字样本，只读副本）

口径：`scripts/eval/search/queries.json` 的 2 字查询 **57 条**（其中带 focus 标签
**53 条**），`limit=5`；A = 现状逐消息页（top-5 = 5 条消息去重后的会话），B = 本节
的会话页。副本为 `~/.nini/.../nini.db` 的只读 `.backup`（2.41 GB，25 182 个可索引
part），A/B 在**同一轮**交替执行。

| 指标 | A 逐消息（现状） | B 按会话（T684） | Δ |
| --- | ---: | ---: | --- |
| Recall@5（focus） | **0.380** | **0.531** | +0.151 [95% bootstrap CI **+0.093, +0.220**] |
| top-5 不同会话数（**确定性**） | **3.51** | **4.74** | +1.23 |
| 语句 p50（两次 run） | 278.0 / 292.6 ms | 277.2 / 294.9 ms | 见下 |
| 整个服务页 p50（语句 + 2 个 epoch 探针 + 组装） | — | 278.8 / 296.1 ms | **1.00–1.01×** A 语句 p50 |

（两次 run 的 p95：A 325.1 / 353.8 ms，B 语句 319.6 / 373.3 ms，B 页 318.0 ms——
p95 在 load 12–27 的机器上抖动明显，所以判据取同轮 p50 比值。）

- **延迟没有变慢**：聚合发生在**同一条语句**里（第二个 `ROW_NUMBER()` 窗口跑在已经物化的
  匹配集上，不是第二次扫描），`LIMIT -1` 只是把「页大小」的决定权交给外层；服务页 p50 与
  A 语句 p50 的同轮比值是 **1.00–1.01×**（两次 run）。绝对毫秒随机器负载漂得厉害（同一份副本
  上 load 18 / 27 时本脚本分别给出 p50 ≈345 / 293 ms；load 80 时另一支跑同一语句的探针给出
  ≈507 ms），所以判据是同轮比值，不是毫秒绝对值。
- **Recall@5 的 +15pp 只能当方向**：**57 条样本判不出 2pp**——把 CI 半宽压到 2pp 需要
  **549 条** short 查询（本副本实测逐查询配对差值 SD=0.239；卡面引用的 ~1900 条对应更保守的
  SD≈0.44，`(1.96·0.44/0.02)²≈1858`）。两种口径下结论一致：**这个样本量判不出 2pp 的差别**。
  可作结论的是那行**确定性**指标：top-5 从 3.51 个会话变成 4.74 个（上限 5，差的 0.26 是
  「命中会话数本身不足 5 个」）。
- **跨页**（真实语料，`limit=5` 连续翻完，每页的游标来自上一页的编码游标）：`帮助` 6 页
  29 条 = 独立统计的 29 个会话，重复 0；`传入` 同样 6 页 29 条、重复 0；逐项断言「每个 item
  都是该会话**最新**命中的那条消息」。`scripts/eval_search_sessions.py` 可复跑。

#### 不做 / 已知边界

- **bigram 与 trigram 页不聚合**：2 个 CJK 字在索引就绪时走 bigram（T683），3 字以上走
  trigram，两者都按消息返回。**bigram 页的聚合是另一张卡**：它的 `bm25` 分数可比，聚合函数
  可以直接复用，但排序会从「每个会话最新一条」变成「每个会话最好的一条」，那是另一套实测。
  换句话说：**索引就绪时，2 字 CJK 查询看不到本节的行为**；本节覆盖的是 1 字查询、非 CJK 的
  2 字查询，以及 bigram 队列未清空（刚写完一句话）时的那段降级窗口。
- **不加 `total_estimated` 之类的字段**：第 1 页「item 变少」是两个原因叠加——K 从消息数变成
  会话数，以及命中会话本身不足 K 个。两者都由 `hasMore` + 游标表达，加一个估算总数会在
  「还有多少会话」上撒一个不可验证的谎（LIKE 扫描没有便宜的 COUNT），所以没加。
- **游标失效时老客户端看到的是 `restarted: true` + `reason`，不是报错**：HTTP 仍是 200，
  客户端按 §25 的既有约定清空已渲染的行、从第一页重画。
- 单库单快照：换库 / 换语料要重跑 `apps/nini-service/scripts/eval_search_sessions.py`。

---

## Skills API 与技能级权限（T1287/T1288，ADR-0004）

- **`GET /api/skills`** 响应向后兼容：`{items, count, generated_at}` 与旧的
  `name/description/source/path/triggers/stale` 字段不变；每个 item 新增 `permission`
  （`allow|ask|deny`，缺省 `ask`）。`source` 取值：`project`（项目 `.nini/skills`）、`nini`
  （`<NINI_HOME>/skills`）、远程目录 id。**不再扫描 `~/.config/opencode/skills`**，
  迁移方式：把目录复制到 `<NINI_HOME>/skills/<name>/SKILL.md` 或
  `<project>/.nini/skills/<name>/SKILL.md`。
- **envelope 观测字段（T1288 增量）**：
  - `stale: bool`（顶层，远程缓存离线时 true）、`unavailable_sources: [id…]`（失败且无缓存的远程）；
  - `sources: [{source, kind: "local"|"remote", count, stale, available}]`：本地 `project` / `nini`
    恒列出，随后每个远程目录；`available=false` 即无缓存失败；
  - `index: {tokens_est, max_tokens: 300, included: [name…], trimmed: [name…]}`：常驻 system prompt
    技能索引账本（`included ∪ trimmed` = 完整目录，互斥；`?q=` 只过滤 `items`，不影响 `index`）。
  ```json
  {
    "items": [{"name": "demo", "description": "…", "source": "project",
               "path": "/proj/.nini/skills/demo/SKILL.md", "triggers": [],
               "stale": false, "permission": "ask"}],
    "count": 1, "generated_at": "…GMT", "stale": false, "unavailable_sources": [],
    "sources": [{"source": "project", "kind": "local", "count": 1, "stale": false, "available": true}],
    "index": {"tokens_est": 12.5, "max_tokens": 300, "included": ["demo"], "trimmed": []}
  }
  ```
- **来源优先级**（同名 first-wins）：`project > nini > remote`。`project` 按 session cwd 的
  项目根解析、session 间隔离、下一轮生效（`PATCH /api/sessions/{id} {"cwd":…}` 后新 cwd 的项目技能
  生效）。
- **`@skill:<name>` 引导式**：`POST /api/sessions/{id}/prompt` 只校验名称/权限并注入短引导，
  不注入正文。引导是一条持久化的 `role: "synthetic"` 消息（`<system-update>` 块），落在用户
  消息之后、模型按 `user` 读取，不再改系统提示词（P0-2b，见 docs/PROMPT.md「Prefix stability」）。
  未知名称 → `400 {"code":"skill_not_found"}`；`permission: deny` →
  `400 {"code":"skill_denied"}`（均在消息落库前失败；core `SkillDenied` 映射到 400 已由
  service 错误处理器统一处理并在测试中钉住）。
- **`skill` 工具**：模型调用 `skill(name="…")` 按需加载正文（≤4096 bytes，截断附 `read offset=…`
  与未读章节地图）。技能级权限：`allow` 直通、`ask` 走权限审批
  （`permission.requested` 的 `tool:"skill"`，无人值守立即 `no_approval_channel` 拒绝）、
  `deny` 返回 `ToolResult{ok:false, code:"skill_denied"}`。
- **事件**（增量、旧客户端可忽略）：`skill.index.loaded` / `skill.body.loaded` / `skill.denied`。
- **只读豁免**：本回合引用/加载的本地 skill 基础目录在 `readable_roots` 内只读放行
  （`read`/`grep`/`glob` 不弹外部路径审批）；`write`/`edit`/`bash` 仍走审批，回合结束清除。
- **`GET /api/info.skills`**：同样的观测对象
  `{count, stale, unavailable_sources, sources, index, recent}`（`recent` = 最近经 `skill` 工具
  加载或 `@skill:` 引用过的技能名，最近优先）。
- **能力位**：`GET /api/info.capabilities` 在 live runtime 支持时含 `skills.project`
  （project/nini/remote registry 与按会话解析）与 `instructions.agents`（`instructions` 观测）。
  缺位旧 daemon 按「无 project 来源 / 无项目指令层」降级。
- **TUI/Web**：TUI `@` 面板排序已含 `project` 来源（project > nini > remote，T1288）；
  web / mobile picker 的 `project` 标注与排序不在 T1288 边界内（见任务报告跨模块缺口）。
- **接线状态**：core / protocol / 契约在 T1287，service 路由、错误码映射、`/api/info` 观测与
  CLI 工程工具链在 T1288 落地。

## 运行时 `AGENTS.md` 指令与 `/api/info.instructions`（T1286/T1288）

- 来源：全局 `<NINI_HOME>/AGENTS.md` + 项目根边界内到 session `cwd` 的各级 `AGENTS.md`
  （全局 → 最外层 → 最内层合并进 system prompt；规范见 [`docs/AGENTS.md`](./AGENTS.md)）。
- 预算：单文件 ≤8192 bytes（截断附原长度与路径），单会话总计 ≤24576 bytes；无 `AGENTS.md`
  的目录回退 `CLAUDE.md`；每回合重新解析、回合内字节稳定（`prefix cache` 友好）。
- 首轮的段落冻结进 system prompt（`session_instruction_state` / `instruction_blob`）；之后文件
  改动以持久化的 `role="synthetic"` `<system-update key="instructions">` 消息追加（不进 system、
  正文不上事件日志）；compaction 时重新冻结。详见 [`docs/AGENTS.md`](./AGENTS.md)。
- 显式 `system_prompt` 时默认不加载（`instructions=True/False` 可覆盖）。
- **`GET /api/info.instructions`** 恒为对象：`{"files": [{name, path, source, status, bytes}], "chars": N}`；
  `status ∈ loaded|truncated|skipped_missing|skipped_empty|skipped_not_file|skipped_unreadable|skipped_budget|skipped_outside`。
  **只返回元数据，不返回正文**（与 `/api/info.identity` 同口径）。
- 能力位 `instructions.agents`（core runtime 才有；stub/adapter 为 `{"files": [], "chars": 0}` 且无此位）。
- CLI：`nini agents init [--root DIR] [--force]` 生成模板（默认不覆盖），
  `nini agents validate [PATH] [--json]` 校验存在/普通文件/UTF-8/非空/≤8192 bytes。
