# Runtime Adapter：把任意 Personal Agent 接进 Nini

> 契约：`docs/protocol/contract-v1.md` §25。实现：`packages/nini-adapter`（Python SDK）、
> `apps/nini-service`（host 侧接入）、`examples/echo-agent`（最小可用示例）。

## 1. 为什么需要适配器

Nini 本身不生产智能：它负责会话、事件流、审批、文件、PTY、五端 UI 和 relay。
模型、工具、记忆属于 **agent**。适配器把这个边界固化成一条窄协议：

- **agent 实现 9 个必需方法**（§25；§32/§35 的置顶与改名是可选扩展方法）就能被 CLI / TUI / Web / 桌面 / 移动同时接管；
- agent 不需要懂 REST、WS、鉴权、E2E 加密、relay、配对码；
- Nini 不需要懂 agent 的内部实现（它是 Python/Node/Go 都行，只要能说话）。

一个进程一条管道，两个方向只有 JSON：

```
五端 ──REST/WS──> nini-service ──JSON-RPC(stdio|ws)──> 你的 agent
                     │ 事件总线（wire seq）
                     └ 文件 / diff / PTY / relay / 鉴权
```

## 2. 传输与握手

- 默认 **stdio**：换行分隔的 JSON-RPC 2.0，一行一帧。
- 可选 **WebSocket**：`ws://127.0.0.1:7788/adapter`，帧格式相同（一帧一条消息）。
- host 启动 agent 的方式来自 `~/.nini/config.toml`：

```toml
[runtime]
kind = "adapter"
command = ["my-agent", "--nini-adapter"]     # stdio
# 或
url = "ws://127.0.0.1:7788/adapter"          # socket
cwd = "/path/to/project"                     # 可选
env = { MY_AGENT_MODE = "nini" }             # 可选
handshake_timeout = 10.0
request_timeout = 60.0
restart = true

# §34 预算 / 检查点参数（可选，环境变量优先，非法值告警回退，不影响启动）
max_iterations = 32            # 检查点间隔（步）
max_auto_continues = 12        # 自动继续次数上限；0 = 到点即停
turn_budget_seconds = 1800     # 单回合墙钟预算（秒）
turn_budget_tokens = 400000    # 单回合 token 预算（input_non_cached + output）
auto_continue_on_budget = true # false = checkpoint 后停下等用户「继续」
turn_total_seconds = 7200      # 整条任务总墙钟上限（秒）
turn_total_tokens = 2000000    # 整条任务总 token 上限
```

环境变量优先（便于临时试验）：

| 变量 | 作用 |
|---|---|
| `NINI_RUNTIME=adapter` | 打开适配器模式（`stub` / 留空走其它运行时） |
| `NINI_ADAPTER_CMD="my-agent --nini-adapter"` | shlex 切分成 `command` |
| `NINI_ADAPTER_URL="ws://..."` | socket 传输 |
| `NINI_ADAPTER_TIMEOUT` / `NINI_ADAPTER_REQUEST_TIMEOUT` | 握手 / 单次请求预算（秒） |
| `NINI_MAX_ITERATIONS` / `NINI_MAX_AUTO_CONTINUES` / `NINI_TURN_BUDGET_SECONDS` / `NINI_TURN_BUDGET_TOKENS` / `NINI_AUTO_CONTINUE_ON_BUDGET` / `NINI_TURN_TOTAL_SECONDS` / `NINI_TURN_TOTAL_TOKENS` | §34 / T1383 预算参数，覆盖 `[runtime]` 同名键（优先级：环境变量 > `config.toml` > 默认值） |

握手（一次，成功后才算接入）：

```jsonc
// host → adapter
{"jsonrpc":"2.0","id":1,"method":"initialize",
 "params":{"protocol":1,"workspace":"/path","client":{"name":"nini","version":"0.1.0"}}}
// adapter → host
{"jsonrpc":"2.0","id":1,"result":{"name":"my-agent","version":"1.2.0",
 "capabilities":{"tools":true,"pty":false,"resume":true}}}
```

`capabilities.pty` 表示 **agent 自己有没有终端**：`false` 时 Nini 用自带的 PTY
（§25 职责边界表）；`true` 表示终端在 agent 侧，而协议 v1 没有 PTY 方法，
因此 Nini 对 PTY 相关请求返回 `501 pty_unsupported`，而不是另开一个无关的 shell。

**能力位来自「方法签名里显式写了这个关键字」（T1026）**：`nini_adapter.signature` 区分
`can_pass`（安全传递：具名参数或 `**kwargs`）与 `will_handle`（承诺处理：仅具名参数）。
`prompt.delivery` / `prompt.author` 以及 `delivery` / `queue` / `priority` 的转发用
`will_handle`：一个 `**kwargs` 收下但忽略的 sink 不会被当作「支持 steer / 队列 / 作者」，
丢掉的 kwarg 会留下 `note_drop` 告警（`has_dropped` 可断言）。

**不支持的扩展能力一律 `501 <名字>_unsupported`，永远不是 500**（§32/§35/§35.5/§36）。
host 侧 `RemoteRuntime` / `AgentRouter` 在调用前用 `getattr` 探测可选 hook：没声明就把
方法藏起来，调用方拿到 typed 错误；`rename` 曾经因为路由器无条件调用而变成
`AttributeError` → HTTP 500，现在由 `RenameUnsupported`（`501 rename_unsupported`）兜底。

host 侧可选 hook 清单（`PATCH /api/sessions/{id}` 会走到的那几个，调之前先 `getattr` 探测）：

| hook | 谁实现 | 不支持时 |
|---|---|---|
| `rename_session(id, title)` | 声明了 `sessions.rename` 的 agent + core | `501 rename_unsupported` |
| `set_session_model(id, ref)` | 声明了 `sessions.model` 的 agent + core | `501 model_switch_unsupported` |
| `update_session(id, **fields)` | **仅 core**（`SqliteRuntime`，R2 的 `{title?,cwd?}` 合并更新）；ACP 代理自己管 workspace | 带 `cwd` → `501 cwd_unsupported`（`CwdUnsupported`）；只改 title → 退回上面的 `rename_session`，不误伤 §35 |

## 3. 方法表（§25 的 9 个必需方法 + 可选扩展）

| 方法 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `sessions.list` | `{limit?}` | `{items:[Session]}` | 按 `updated_at` 倒序 |
| `sessions.create` | `{title?,cwd?,model?}` | `Session` | `title` 缺省 `"New session"` |
| `sessions.get` | `{id}` | `Session` | 不存在 → `-32010` |
| `sessions.delete` | `{id}` | `{ok:true}` | 幂等 |
| `messages.list` | `{session,limit?,before?}` | `{items,has_more,oldest_seq,truncated?}` | 一条消息带 `parts`；游标见下 |
| `snapshot` | `{session,limit?}` | `{session,messages,last_seq}` | 冷启动一次拿全 |
| `prompt` | `{session,text,client_request_id?,attachments?}` | `{message_id}` | **立即返回**，内容走事件 |
| `abort` | `{session}` | `{ok:true,aborted:bool}` | 空闲时 `aborted:false`，不发事件 |
| `permissions.resolve` | `{request_id,decision,scope?,tool?,by?}` | `{ok:true,...}` | 重复决策回显既有结果 |

**`sessions.list` 的 `has_more` 与 owner 对账（T1062）**：

- stock `AdapterServer._rpc_sessions_list` 返回 `{items, pinned}`，**不带 `has_more`**。
  对账只认显式 `has_more: false`（`_page_complete`），所以 stock adapter 上 host 的
  `RemoteRuntime._reconcile_owners` 是**惰性的**（不会误删）。
- adapter 若声称 `has_more: false` 就必须是完整列表。host 对连续 2 次缺席的 owner id
  会先 `sessions.get` 确认：还能取到行 → **不清记录**并记结构化事件
  `remote.owner_reconcile_disproved`（list 不诚实）；`-32010 session_not_found` → 才清，
  并记 `remote.owner_reconcile_cleared`（`agent` / `count` / `session_ids`）；其他错误 →
  保守保留。这样第三方 adapter 持续谎报 `has_more:false` 也清不掉活人的记录。
- 需要参与对账的 adapter 请诚实返回 `has_more`（还有下一页时为 `true`，并给 `next_before`）。

**消息分页与 `truncated`（T1231）**：

- `messages.list` 的 `before` 是 adapter 签的游标；`has_more` 表示该页之前还有更旧的行；
  `oldest_seq` 是页内最旧一条的游标（没有行时为 `null`）。
- 缓存/窗口裁掉了更旧的行时，adapter **必须**带 `"truncated": true`（例如 ACP 桥接器
  2000 条缓存上限丢头后 `messages.list` 会带这个字段），host 会把它原样带进
  `/api/sessions/{id}/messages` 的 `truncated`；**不得**把被裁剪的页说成完整历史。
- 握手能力位 `messages.paging: true` 表示该 adapter 的 `messages.list` 真正实现了
  `before` 游标并诚实报告 `has_more` / `oldest_seq` / `truncated`（ACP 桥接器与
  opencode-http 适配器已声明）。只有声明了这个位的 adapter，host 才会走
  `RemoteRuntime.history_page` 直接按它的游标翻页；未声明的 adapter 走 host 本地窗口
  并标 `truncated: true`，不会拿一个短页冒充全量。
- `AdapterServer` 的 `message_cursor_trusted = True` 类属性会让握手自动带
  `messages.paging`；只在对 `before` 有真实实现时设置它。

**`sessions.birth_time` 与 `created_at` 语义（T1061）**：

- `created_at` 的语义是 per-agent 的：core 的库行、opencode 的 `time.created` 是真出生
  时刻；ACP `session/list` 只有 `updatedAt` 时 `mapping.session_from_acp` 会用它兜底，
  这种值是**派生**的（每轮会变）。
- 真出生时刻的 agent 不需要声明；派生 `created_at` 的 adapter **必须**在握手声明
  `sessions.birth_time: false`（ACP 桥接器已声明）。host 对这类 agent 关闭 T1040 的
  出生时间戳比较（避免跨机时钟差 >60s 把访客自己的会话判成“被回收的旧 id”），
  create 路径的回收检测与 owner 对账仍然生效；未声明的 adapter 保持严格比较。

**可选扩展方法**（不属于 `protocol.METHODS` 的必需集合，只在
`server._HANDLERS` 里可派发；agent 覆盖了对应 hook 才在握手能力里声明，否则调用返回
`-32601 method_not_found`，且能力位不出现）：

| 方法 | 参数 | 返回 | 能力位 | 说明 |
|---|---|---|---|---|
| `sessions.pin` | `{id,pinned?}` | `{ok,session}` | `sessions.pin`（§32） | 覆盖 `set_pin` 才声明 |
| `sessions.rename` | `{id,title}` | `{session}` | `sessions.rename`（§35） | 覆盖 `rename_session` 才声明；只改 title，`updated_at` 不动 |
| `sessions.model` | `{id,model}` | `{session}` | `sessions.model`（§35.5） | 覆盖 `set_session_model` 才声明；只换后续回合的模型，时间戳/状态不动；不支持时 501 `model_switch_unsupported` |
| `sessions.remote` | `{limit?,before?,cwd?,scope?,include_subagents?}` | `{items,has_more,next_before}` | `sessions.remote` | 覆盖 `remote_sessions` 才声明；列 agent **自己**的会话（不是 Nini 创建的）。`scope` 默认 `workspace`（按 `cwd`/workspace 过滤），`scope=all` 不做任何目录过滤；`include_subagents` 默认 `false`（ACP 桥接器据此隐藏子代理会话） |
| `sessions.adopt` | `{id,title?,cwd?}` | `{session,already}` | `sessions.adopt` | 覆盖 `adopt_session` 才声明；把 agent 的一个会话登记成 Nini 会话（幂等） |
| `agents.list` | `{}` | `{items,default}` | `agents.multi`（ADR-0006） | 覆盖 `agents_list` 才声明；单 agent 适配器不实现 |

**agent history（`sessions.remote` / `sessions.adopt`）** 针对「agent 自己本来就有一份
历史」（例如本机所有 `opencode` CLI 会话、某个聊天 App 的历史线程）。它是可选的：
不覆盖 hook 就返回 `-32601`、能力位不出现、host 的 `/api/info.capabilities` 也不会有
`agents.history`。

- `remote_sessions(limit=50, *, before=None, cwd=None, scope="workspace", include_subagents=False)`
  返回 `{"items": [{"id","title","cwd","updated_at","messages"?}], "has_more", "next_before"}`：
  `messages` 是条数，agent 知道才给；`before` 是 agent 自己签的游标，host 只原样回传。
  - `scope` 决定**要不要按目录过滤**：`"workspace"`（默认）只返回自己的 cwd 等于 `cwd`
    或在其下的行（`realpath` 前缀，没有 cwd 的行不返回），要**在分页之前**过滤；`cwd`
    没给就用该适配器自己的 workspace。`"all"` 表示**完全不做目录过滤**。
  - **`cwd=None` 不等于「不过滤」**：没传参数就是没传，把它当 opt-out 会让调用方
    意外拿到整台机器的历史。要「全部」只有一条路 —— `scope="all"`。两者同时给出时
    `scope="all"` 胜出。
  - `include_subagents`（默认 `false`）是 ACP 桥接器的调试开关：opencode 的全局
    `session/list` 里大部分是用户派出去的子代理会话，默认隐藏。普通适配器不声明该参数
    就永远看不到这个键。
  - 不声明某个新参数的 hook 仍能工作：base 类只在 hook **形参里有** `cwd` / `scope` /
    `include_subagents` 时才转发（`_param_names` 白名单），否则按老方式调用，并在这一页上
    兜底过滤 —— 但那一页可能偏短（被丢掉的行本来也不在范围内）。`scope` 非
    `"workspace"` / `"all"` → `-32602`，绝不静默回退到默认值。
- `adopt_session(session_id, *, title=None, cwd=None)` 返回 `(session, already)`：
  **id 复用 agent 自己的 id**，`already=True` 表示这个 id 早就是 Nini 会话（重复导入幂等，
  不要新建）。去重判据只有一个 —— agent 自己的存储；host 不建表。
- 导入后它就是普通 Nini 会话：出现在 `sessions.list`，`messages.list` 按 §25 正常读
  （ACP 桥接器会在首次读时 `session/load`）。agent 侧把它删掉后，Nini 侧的行仍在，
  只是历史读回空（`history: unknown` / 空页），由用户决定是否 `DELETE`。
- **删除只删 Nini 侧记录**：`sessions.delete` 不会调用 agent 的任何删除方法，
  adopt 的会话在 Nini 侧被删除**不影响 agent 原生历史**（ADR-0005）。宿主需要
  「真删 agent 历史」时应由用户在 agent 自己那边操作。

`Session` / `Message` / `Part` 直接复用 `nini_protocol` 的模型：适配器不会和
契约漂移。`by`（`cli|web|mobile`）和 `attachments` 是 host 侧的附加字段，
agent 可以忽略；`client_request_id` 用于「重试不重复建消息」。

错误（JSON-RPC `error`）：

| code | 名字 | 场景 |
|---|---|---|
| `-32601` | `method_not_found` | 方法不存在 |
| `-32602` | `invalid_params` | 缺字段 / 类型错 / 非法枚举 |
| `-32010` | `session_not_found` | 会话不存在（host 映射成 404） |
| `-32011` | `session_busy` | 同一会话已有一轮在跑（host 映射成 409） |
| `-32012` | `adapter_failed` | agent 内部异常（host 映射成 502） |

host 侧对应（契约 §25「错误到 HTTP 状态码」）：适配器未启动 / 重启窗口 / 管道断开 /
无法启动 → `503 adapter_unavailable`（客户端**保留**会话并重试）；`-32010` →
`KeyError` → `404 not_found`（会话不存在，客户端可移除）；`session_missing` 是独立的
`409 session_missing`，不是 404。多 agent 路由的列表对不可用 agent 跳过该 agent（200 +
其余行），单 adapter 的列表才直接 503。

## 4. 事件与映射

agent 主动推送，`seq` **由 agent 持久化**：

```jsonc
{"jsonrpc":"2.0","method":"event",
 "params":{"seq":42,"type":"part.delta","session":"s1",
           "data":{"message_id":"m1","part_id":"p1","delta":"hi"}}}
```

- 事件类型沿用契约 §2 的 19 个，`data` 形状也沿用（`part.delta` 带
  `message_id/part_id/delta`，`permission.requested` 带 `request`，等）。
- `seq` 在发送**之前**落盘（`SeqStore`：原子写 JSON），重启续号；崩溃最多重复
  一个号（host 按 `seq` 去重），绝不跳号。
- host 收到事件后放进 **service 事件总线**，由总线分配 wire `seq`。两套序号互不
  影响：adapter `seq` 是 agent 自己的游标，wire `seq` 是客户端 `?since=` 重放的
  游标。

事件 → 五端的效果：

| adapter 事件 | 五端表现 |
|---|---|
| `message.created` / `part.updated` / `part.delta` | 气泡出现 + 打字机流式 |
| `tool.call` / `tool.result` | 工具卡片（含状态/耗时） |
| `permission.requested` | 审批弹窗 / CLI 的 y/N |
| `permission.resolved` | 弹窗关闭，回显 `by`+`scope` |
| `message.completed` | 一轮结束（`usage` 显示 token） |
| `session.updated` | 标题/状态/模型变化，`running→idle` 停止转圈 |
| `session.deleted` | 列表移除 |
| `error` | 错误提示 |

### 4.1 审批弹窗属于谁（契约 §25，T1109）

`permission.requested` 的 `request` 可以带一个 **`author`**（与消息作者同形：
`{kind: "host"|"guest"|"unknown", id?, label?}`），表示**是哪个身份开启了这一轮**
——也就是 daemon 在 `prompt` 上递给你的那个 `author`。请原样回写，不要自己判断：

- 回了 `host` → 这条弹窗属于主机，拿到 `permissions.approve` 的访客可以替主机批；
- 回了 `guest` → 属于该访客自己的回合，只有主机能批（访客请求会被
  `403 host_only_approval` 拒绝，弹窗保持 pending）；
- **不回**（或回 `unknown`）→ daemon 无法判断是谁发起的，一律按主机处理：
  访客批不了，主机照常能批。这是老 adapter 的安全默认值 —— 以前这里漏判成
  「谁都能批」，拿着 `permissions.approve` 的访客可以给自己 prompt 触发的
  `write`/`bash` 签字，工具就在主机上真的执行了。

`author` 是可选的：不带这个字段的 adapter **不会被拒绝**，只是它的弹窗一律
按主机处理（主机在网页/手机/CLI 上照常批）。`capability: prompt.author` 声明
了「我收得到 `prompt.author`」，能不能把这条身份写到自己的审批行上，由 agent
自己决定（它的账本是它自己的，daemon 看不到）。

**`permission.requested` 是访客可见的（T1144）**：`request.tool` 会被 daemon 原样
引用进 `403 host_only_approval` 的 `capability`，`payload.toolCall` 会被广播给会话内
所有客户端（包括共享 echo 区里的其他访客）。所以：

- 不要回显主机绝对路径：`tool` / `title` / `payload.toolCall` 里的路径必须是
  **workspace 相对路径**（workspace 外只留 basename）；
- **不要**把上游工具的 `rawInput` / `input` / `diff` / `content` / `command` /
  `output` 原文放进 `payload`；只发元数据（`toolCallId` / `kind` / `status`）+
  结构化摘要（例如 `touches src/main.py; writes 3 lines; runs a command`）；
- 完整原文留在 agent/主机侧，主机审批界面若需要完整信息，由 service 侧按 host-only
  通道提供（不在广播的 `permission.requested` 里）。

### 4.2 adapter 拓扑下的 `question.requested`（T1138 / T1326 / T1361）

- **能力与 RPC（T1361）**：adapter 通过能力位 `questions` 声明决策卡支持，并实现
  `list_questions` / `resolve_question` 两个可选 hook（`AdapterServer` 只在**两者都
  被重写**时自动在握手声明 `questions: true`；缺一个就保持隐藏）。对应的可选 RPC
  是 `questions.list`（`{session?}` → `{items: [Request…]}`）与
  `questions.resolve`（`{request_id, answers, by?, reason?}` → 结果行）。
  `nini_adapter.remote.RemoteRuntime` 只在 live 握手声明了 `questions` 时才暴露
  `list_questions` / `question_row` / `resolve_question` 三个公开 hook，否则
  `getattr(..., None)` 仍是 `None`（不会给客户端一个只会 501 的卡 UI）。
- **OpenCode HTTP adapter 是第一个正式实现**：`packages/nini-acp-bridge/nini_acp_bridge/opencode_http.py`
  把 opencode 2.4.5 的 `question` 工具 forms（SSE `form.created` / `form.replied` /
  `form.cancelled`，HTTP `/api/session/{sid}/form*`）映射为 Nini 决策卡：先发合成的
  assistant tool part（`tool === "question"` + `call_id`）再发 `question.requested`，
  回答时按原 form 字段类型回写（`type:"string"` 发标量字符串，`type:"multiselect"`
  发字符串数组；值回映射到原始 option `value`）。
- **`author` 契约（T1361）**：adapter 上报 `question.requested` 时必须在
  `QuestionRequest.author` 上回显发起该回合的 `prompt.author`（与 §4.1 的
  `PermissionRequest.author` 同形、同一 `_turn_author` FIFO 来源）；不知道作者时
  **省略**这个键（不要伪造 `{"kind": "unknown"}`）。`QuestionRequest.author` 是可选的
  仅归因字段：不上线给客户端（service 在 `GET /api/questions` 与 `question.requested`
  事件广播边界都会剥掉，总线副本保留），缺省时线格式与
  pre-T1361 逐字节一致。
- **没有 `author` → 主机专属、fail-closed**：`RemoteRuntime.question_row` 把
  `question.requested` 上宣告的 `author` 原样记住（缺席保持 `None`），
  `attributed` 仅当作者存在且不是 `unknown` 才为 `true`；没有归因时 daemon 的
  `questions.author` 判定按 §40.4.1 走 host-only / fail-closed（访客答不了，主机
  照常能答），不会把缺信息当主机或当访客。
- **core / router 行为不变（T1326）**：`AgentRouter` 仍只做会话归属路由，把
  `list_questions` / `question_row` / `resolve_question` 与
  `question.requested` / `question.resolved` 透传给拥有该卡的内置 core 或能回答的
  adapter profile；`transport = "core"` + ACP 的多 agent 配置继续正确上报
  `/api/info` 的 `questions` 能力位。
- 守卫：`packages/nini-acp-bridge/tests/test_t1138_adapter_questions_contract.py` 断言
  `QuestionRequest.author` 可选/省略/进 schema，`RemoteRuntime` 的 question hooks 仅在
  `questions` 能力声明时可见；adapter/bridge agent 源码里只有 `opencode_http.py`
  允许发射 `question.requested`，且该文件必须从 `_turn_author` 取 `author`（T1326 起
  仍排除 host 侧 `router.py` 的透传）。

## 5. 职责边界

| 能力 | nini-service | adapter |
|---|---|---|
| REST / WS / 鉴权 / relay / E2E 加密 | ✅ | ❌ |
| 文件读写 / diff / PTY | ✅（`pty=false` 时自带） | 可选 |
| 会话、推理、工具、记忆 | ❌ | ✅ |
| 审批策略执行 | 转发作用域（`once/turn/session`） | 执行 |
| 事件 wire `seq` / 重放 / 快照 | ✅ | 只提供 adapter `seq` |

agent 崩了怎么办：host 指数退避重连（默认 0.25/0.5/1/2/5s，之后一直 5s），
重连成功后重新 `sessions.list` 对齐，并把"崩溃时还在 `running` 的会话"补一条
`session.updated(idle)`，避免客户端永远转圈。

启动失败怎么办：`create_runtime` 先做一次真实握手探测。探测失败 → **回退 stub
并明确报错**（`ERROR` 日志 + `/api/info.runtime_error`），绝不假装 agent 在线。

## 6. 为你的 agent 写适配（约 50 行）

```python
import asyncio
from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session


class MyAgent(AdapterServer):
    capabilities = {"tools": True, "pty": False, "resume": True}

    async def list_sessions(self, limit=50):
        return await self.store.recent(limit)  # list[Session]

    async def create_session(self, *, title=None, cwd=None, model=None):
        return await self.store.create(title or "New session", cwd, model)

    async def get_session(self, session_id):
        found = await self.store.get(session_id)
        if found is None:
            raise self.not_found(session_id)  # -> -32010
        return found

    async def delete_session(self, session_id):
        await self.store.delete(session_id)

    async def list_messages(self, session_id, *, limit=200, before=None):
        # 返回 list[Message] 或 {"items","has_more","oldest_seq"} 都行
        return await self.store.messages(session_id, limit=limit, before=before)

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        message = Message(id=self.new_id("msg"), session=session_id, role="user")
        message.parts = [Part(id=self.new_id("prt"), message_id=message.id, type="text", text=text)]
        await self.emit(
            "message.created",
            session_id,
            {"message": message.model_dump(mode="json", exclude={"parts"})},
        )
        asyncio.create_task(self.run_turn(session_id, message))  # 后台跑一轮
        return message.id  # 立刻返回

    async def abort(self, session_id):
        task = self.turns.pop(session_id, None)
        if task is None:
            return False
        task.cancel()
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        self.decisions[request_id] = decision
        await self.emit(
            "permission.resolved",
            self.sessions_of[request_id],
            {
                "request_id": request_id,
                "decision": decision,
                "by": by or "cli",
                "scope": scope,
                "tool": tool,
            },
        )
        return {"ok": True, "decision": decision, "by": by or "cli"}

    async def run_turn(self, session_id, user_message):
        # ... 调模型，逐个 self.emit("part.delta", ...) ...
        # 需要审批时：emit("permission.requested", {"request": {...}})，等 decision
        await self.emit(
            "message.completed",
            session_id,
            {"message_id": assistant_id, "usage": {"output_tokens": 12}},
        )


asyncio.run(MyAgent(name="my-agent", version="1.0.0", seq_path="~/.my-agent/seq.json").run_stdio())
```

要点（踩过就知道）：

1. **stdout 只能放帧**。日志一律写 stderr，否则一行日志就能毒死整条管道。
2. **`prompt` 立刻返回 `message_id`**，输出全部走事件；阻塞会拖住整个 host。
3. 每个 `seq` 单调递增且重启续号；`SeqStore` 已经做好，直接传 `seq_path`。
4. `parts` 在历史读（`messages.list` / `snapshot`）里必须有：客户端冷启动只靠它。
5. 审批要落成 `permission.resolved` 事件，并把 `by`/`scope` 回显，多端才一致。
6. `session_not_found` / `session_busy` / 其它异常会被自动映射成 `-32010/-32011/-32012`。

## 7. 运行示例（echo-agent）

```bash
# 1. 直接用管道看一眼
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocol":1}}' \
  | uv run python -m echo_agent --nini-adapter --state-dir /tmp/echo

# 2. 让 service 接管它
export NINI_HOME=/tmp/nini-adapter-e2e/home
export NINI_RUNTIME=adapter
export NINI_ADAPTER_CMD="uv run python -m echo_agent --nini-adapter --state-dir /tmp/echo"
uv run nini serve --detach --port 46817
uv run nini ls                       # → Ship checklist / Morning notes
uv run nini run --session ses_echo_1 "whats in memory" --yes
curl -s -H "Authorization: Bearer $(cat $NINI_HOME/token)" localhost:46817/api/info
```

echo-agent 刻意保留了真实 agent 的特征：`MEMORY.md` 记忆文件、两条预置会话、
流式输出、一次真正会写盘的 `remember` 工具调用（**每次都请求审批**），以及 abort。

## 8. 已知限制

- **没有 PTY / 文件的适配方法**：协议 v1 只有 9 个必需方法（§35 只加了一个可选的改名扩展）。agent 的终端不能被
  代理，文件由 Nini 侧服务（agent 用自己进程里的文件系统不受影响）。
- **事件没有重放接口**：agent `seq` 只用于去重；断线重连后 host 用
  `snapshot` + 总线重放补齐，所以 agent 必须能稳定提供 `snapshot`。
- **附件只透传**：`attachments` 没有在契约里定形状，agent 需要自己理解。
- **探测会多起一次进程**：`create_runtime` 用真实握手确认可用后再正式 `start()`，
  冷启动因此多一次 agent 启动（换来"坏适配器必须大声失败"而不是静默 503）。
- **单 host**：一条 WS 连接同一时间只服务一个 host（adapter 侧 `_attach` 后写）。
- **echo-agent 的会话历史只在内存里**：适配器架构本身不要求持久化历史（重启后
  host 会重新 `sessions.list` 对齐），示例为了保持 ~200 行只持久化了 `MEMORY.md`
  与 `seq.json`；真实 agent 应把消息落库，否则重启后历史为空。
- **`pty=false` vs 501**：契约 §25 表格写的是"host 自行提供"，任务描述写成
  "pty=false 返回 501"。实现按**契约**：`pty=false` 用 Nini 自带 PTY；
  `pty=true`（agent 自有终端，无法代理）才返回 `501 pty_unsupported`。
  若产品确认要反过来，只改 `apps/nini-service/nini_service/runtime.py::pty_manager_for`。
- **会话 id 复用残余（T1063）**：在 Nini **之外**创建的会话复用一个列表里已有的 id 时，
  运行期无法识别（唯一真判别是历史内容，旧空会话与新空会话不可区分）。opencode 的 id
  格式实际不复用；通用 ACP agent 没有这个保证。当前上限 = T1040 三道防线（birth stamp
  受限应用 / 完整列表对账 / create 路径检测）。推荐的契约级修复是要求 ACP 行给出**稳定
  `createdAt`（不派生自 `updatedAt`）**，备选是能力位自述与 incarnation 标记；详见契约
  §25「会话 id 复用」。
- **同一时刻只允许一条拓扑在线（T1087）**：`RemoteRuntime` 构造时一次性 seed `_owners`、
  `SessionMetaCache.get()` 不回盘——写合并不丢（T1038），但两读者各持内存 map 会答错
  （文件里有 owner 行，另一个拓扑实例却 404）。同一 `NINI_HOME` 只允许一个 daemon 进程，
  切换拓扑（单 adapter ↔ router）必须重启；诊断与验收命令见契约 §25「会话元数据」。

## 9. 测试

```bash
uv run pytest packages/nini-adapter -q            # 协议 / 服务端 / 远程代理
uv run pytest apps/nini-service/tests/test_adapter_runtime.py -q
```

覆盖：握手、9 方法、事件转发、adapter/wire 两套 seq、崩溃重启与重新对齐、
请求超时、非法参数、`session_busy`、启动失败降级、PTY 归属、relay 接管。

## 10. 多 agent：一个 daemon，多个 agent（ADR-0006）

一个 `[runtime]` 只描述一个 agent，所以旧 daemon 只跑一个。现在可以在同一份
`config.toml` 里声明多个 profile，由 `AgentRegistry` 懒启动、空闲回收，
`AgentRouter` 按 **会话绑定** 选路：

```toml
[runtime]
kind = "adapter"
default = "nini"              # 新会话默认绑到谁；必须出现在下面的 profile 里

[[runtime.agents]]
id = "nini"                   # 稳定 id，会话行记住它
name = "Nini"                 # 展示名（core profile 必填，用于选择器）
transport = "core"            # 内置 runtime：不启动进程、不开 socket

[[runtime.agents]]
id = "opencode"               # 稳定 id，会话行记住它
name = "OpenCode"             # 展示名，缺省等于 id
command = ["opencode", "acp"]

[[runtime.agents]]
id = "doubao"
command = ["nini-agent-doubao"]
```

- **`transport = "core"`** 把 daemon 自己的 `SqliteRuntime` 作为一个 profile 接进
  registry（`apps/nini-service/nini_service/core_agent.py`）：没有 `command`/`url`，
  必须有 `id` 与 `name`，最多一个；与 `command`/`url` 互斥，且不受
  `NINI_ADAPTER_CMD`/`NINI_ADAPTER_URL` 覆盖影响。选择器因此能同时列出「Nini」与外部
  agent。`nini-adapter` 不反向依赖 `nini-core`，包一层鸭子类型即可。
- **旧会话自动归位**：切到多 agent 后，没有 `agent` 绑定的历史会话在第一次读/写时
  绑定到 core profile 并写入 `agents.json`（`session.agent` 随之盖成 core 的 id）；
  只有配置了 core profile 才这样做，否则未知会话仍是 404。
- **一个 profile** → 仍是原来的单 `RemoteRuntime` 路径，行为逐字节不变，`/api/info`
  不出现 `agents`、不声明 `agents.multi`。单独的 `[runtime] transport = "core"`
  直接使用内置 runtime，等价于未配置 `[[agents]]` 的 core 模式。
- **多个 profile** → `AgentRouter`；`GET /api/info` 增加 `agents` 块
  （`{items, default}`），`capabilities` 含 `agents.multi` 与 `agents.items`
  （后者表示条目可直接作为新会话的 `agent` 选择）。
- 绑定落在两处：`sessions.agent`（core store schema v8，adapter 的会话行由 router
  盖上）与 `<home>/agents.json`（router 的路由表）。重启后按绑定重新拉起，不会
  悄悄回落到 default。
- **睡着的 agent 仍会被列出**：`GET /api/sessions` 只问「正在运行」的 agent（列个表
  不冷启动进程），其余会话用 last-known 行兜底——行来自内存，daemon 重启后来自
  `<home>/agent_sessions.json`（与 `agents.json` 同目录，原子写、`0600`；非置顶宿主行
  上限 500，置顶与访客归属行永不淘汰，因此文件预期 ≤ 5000 行，超过记 `WARNING`
  `session_cache.row_ceiling`，不淘汰任何 owner 行）。该文件**只存 UI 元数据**
  （`id/agent/pinned_at/title_override/model/owner_code_id/owner_since`），不存任何消息
  内容；删会话时同步删行，文件损坏则忽略并记 warning。首次真正访问缓存行
  （`sessions.get` / `prompt` /
  `messages.list` …）时才按绑定 warm 对应 agent 并转发。缓存与 `agents.json` 不一致
  时：**绑定优先**；只有「缓存有行、绑定缺失」才用行里记录的 `agent`（当初由该 agent
  认领时盖上的路由事实）恢复绑定，配置里已不存在的 agent 不会被凭空恢复（行照样列出，
  调用仍是 404）。
- `POST /api/sessions {"agent": "doubao"}` 只传给支持 `agent` 的运行时；未知 id →
  `422 unknown_agent`。不传 `agent` → router 用 `default`。
- 读路径：`GET /api/sessions*`、`GET /api/sessions/{id}`、`snapshot` 回 `session.agent`
  （只有数据库有值才带，老数据不带）；事件在总线信封上多一个 `agent`，客户端不用二次查表。
- **拓扑前提（T1087）**：同一 `NINI_HOME` 同一时刻只允许一条拓扑在线（一个 daemon /
  一套 runtime wiring）。`_owners` 只在构造时 seed 一次、`SessionMetaCache.get()` 不回盘，
  所以切换拓扑（单 adapter ↔ 多 profile router）**必须重启进程**；两个读者同时在线时
  A 写的 owner 行在 B 的内存 map 里看不到，访客会得到 404 而文件里有行。可判定检查与
  诊断步骤见契约 §25「会话元数据：写合并不等于读最新」。
- `GET /api/agents` 返回 `registry.describe()`；单 agent daemon 没有目录，回
  `404 agents_unsupported`。

多 agent 适配器（一个进程内部再分多个 agent）可覆盖 `agents_list()` 钩子并返回
`{items, default}`；host 侧 `RemoteRuntime` 只有看到 `agents.multi` 能力位才暴露
`agents()`，否则视为单 agent（调用 `agents.list` 是 `-32601`）。
