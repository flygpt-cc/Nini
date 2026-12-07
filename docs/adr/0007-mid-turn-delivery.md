# ADR-0007：中途投递（queue / steer / break）

- 状态：Accepted
- 日期：2026-12-07
- 关系：扩展 [ADR-0005](0005-workbuddy-acp-adapter-以-acp-为接入面的协议桥接.md) 的九方法映射（**不改 METHODS**）；消费 ADR-0019 的 1,400 压缩预算（**不改块上限**）
- 设计依据：`~/skill-workstation/docs/arch-design/design/20261205-nini-mid-turn-delivery.md` v1.5（下称"设计"），本 ADR 是其**阶段 0 实现前置门禁**
- 范围：只定契约与语义。阶段 1a–5 的代码形状、注入 wire 形状、break 退场守望见设计 §6 / §6.5 / §6.6

## 背景

现状 `POST /api/sessions/{id}/prompt` 只有两种结局：开新回合，或 202 排队（契约 §28）。
回合内想改主意（"先别跑测试，先改 README"）只能等回合并发，或 abort 后重发整段上下文。
转录是单一线性序列，同会话不能有两个并发回合（工具争用同一 cwd、压缩边界无法定义），
所以"插话"只能落在**既有回合的下一个模型调用边界**上。

| `delivery` | 行为 | 对当前回合 |
| --- | --- | --- |
| `queue` | 下一回合执行（现状，逐字节不变） | 无影响 |
| `steer` | 当前回合下一个边界注入，立即可见 | 模型下一步读到 |
| `break` | abort 当前回合，消息接管（必要时占队头） | 丢弃进行中的工具/子代理 |
| `auto`（缺省） | 按回合阶段判定：`tools`→steer，`streaming`→延迟判定，`awaiting-subagent`/`idle`→queue/开回合 | — |

`auto` 的判据是 agent 显式维护的**回合阶段**（设计 §4.2），不是流式期间不可判的"有没有工具在跑"。

## 决策

1. **契约只加不改。** 新增一个可选 body 字段、一组新事件、一个能力位、两个 `messages.data` 字段、一个常量取值。
   不动 §25 的 9 个 METHODS（`sessions.list/create/get/delete`、`messages.list`、`snapshot`、`prompt`、`abort`、
   `permissions.resolve`），不动 §28 的 `prompt.queued` / `prompt.dequeued` 语义，不改既有事件字段含义。
   `prompt` 仍是同一个 HTTP 动词与 adapter 方法，`delivery` 只是 body 里的可选键。

2. **steer 状态由单一迁移点维护。** `_settle_steers(session_id, outcome, **kw)` 是 `steer_state` 的**唯一**写入者；
   五态 `pending → inflight → consumed`，旁路 `→ queued → discarded`，`consumed` 与 `discarded` 不可回退。
   拆 `inflight` 是为消除"已插话 → 已转排队"的反转：「已进 wire」≠「provider 已确认」，
   `turn.steered` 只在首个 delta 或流正常 `Done` 之后发布（设计 §4.3 / §5.1）。

3. **steer 转 queue 时进入"优先段"，不复用 `prompt.queued`。** 队列固定为
   `[break 预落库项(≤1, index 0)] + [结算出的 steer(受理顺序)] + [既有队列项]`，布局先定稿再广播，
   位置只在定稿后数一次（设计 §4.3 规则 5）。§28.1 承诺 `prompt.queued` 的 `message_id` 出队前为 null，
   而 steer 受理即落库，塞进去必须改 §28——**不改**。

4. **break 不经过 `abort_with_cleared`。** 该路径开 `_aborting` 窗口并无条件吞掉 done-hook，
   202 的消息会躺在队列里没人 drain（确定性缺陷，非竞态）。break 自己开关 `_aborting`、
   用 `task.done()` 作退场信号、两个出口各自负责启动或入队（设计 §6.5）；
   卡死出口只补终态事件，**不改 `force_idle` 的 `SessionBusy` 安全语义**。

5. **上下文保护集从"最后一条 user"改为"回合开头 user + 本回合已消费 steer"。** 集合可不连续，
   按 `turn_key` / `steer_of` 归属；超预算时开头 user 必留、其余名额给最新 steer，被淘汰者计数上报（设计 §7.6）。

6. **压缩预算靠"两个数分离"闭合，不新增第 5 块。** 有 steer 的块把**给模型的 target**
   `summarize_target_tokens` 800 → **680**，渲染层再追加 ≤120 的 `[用户插话]` 子段；
   `summary_block_max_tokens` 仍 800、`compaction_checkpoint_max_tokens` 仍 1,400（`680+120+300+300`），
   渲染层确定性截断兜底，不依赖模型守规矩（设计 §7.1.1）。

## 契约变更清单

### 1) 请求：`delivery`

```http
POST /api/sessions/{id}/prompt
body: { text, attachments?, client_request_id?, delivery?: "auto"|"queue"|"steer"|"break", priority? }
```

缺省 `auto`。老服务端不认该键即忽略 → 行为等价于 `queue`/现状。

### 2) 响应：`delivered` 与 `kept_partial`

| 场景 | 码 | body |
| --- | --- | --- |
| steer 受理（结算靠事件） | 200 | `{"message_id":"msg_...","delivered":"steer","delivery_state":"accepted","turn_id":"msg_..."}` |
| steer 但受理时无存活回合（降级，不写 `steer_of`） | 200 | `{"message_id":"msg_...","delivered":"turn","turn_id":"msg_..."}` |
| queue（不变） | 202 | `{"queued":true,"queue_id":"q_...","position":2,"message_id":null}` |
| break 出口 A：旧回合已退场，新回合立即开 | 200 | `{"aborted":true,"message_id":"msg_...","queued_next":false,"cleared_queue":0,"kept_partial":true}` |
| break 出口 B：≤10 s 未退场，消息落库并占优先段 index 0 | 202 | `{"aborted":true,"queued_next":true,"message_id":"msg_...","turn_id":null,"kept_partial":true}` |

- `delivered` 只有 `steer` / `turn` 两值；break 用 `aborted` + `queued_next` 区分。
- `delivery_state` **只**出现在 `delivered:"steer"`，且只有 `accepted`——响应不谎报"已注入"。
- `delivered:"turn"` 不产生 `turn.steered` / `turn.steer_dropped`，与老客户端 `queue:false` 路径一致。
- 无活回合时 break 退化为普通开回合（`aborted:false`、`kept_partial:false`）。

### 3) 新事件

```json
turn.steered {"message_id":"msg_...","turn_id":"msg_...","step":7,"submitted_step":6,"requested_at":"...","at":"..."}
turn.steer_dropped {"message_id":"msg_...","turn_id":"msg_...","outcome":"queued|discarded",
                    "reason":"no_boundary|timeout|provider_rejected|aborted|failed|user","queue_id":"q_...","position":1}
turn.broken {"message_id":"msg_...","phase":"tools|streaming|awaiting-subagent",
             "kept_partial":true,"queued_next":false,"queue_id":null,"position":null}
turn.break_failed {"message_id":"msg_...","queue_id":"q_...","reason":"turn_stuck","retired_after_s":60}
```

- `turn.broken` 是 break 的**唯一受理事件**，两个出口都发；`position` 在 202 出口恒为 `1`。
- `turn.steered` 每 `message_id` 至多一次，`consumed` 之后不再发该消息的任何 `turn.steer_dropped`。
- `outcome` 区分"转排队仍会送达"与"未送达"，`position` 是 1-based 定稿位置（有 break 时首个 steer 为 2）。

### 4) 扩展既有事件与队列事件（加可选字段）

```json
turn.finished {"...": "...", "steers": 2, "steers_evicted": 1, "kept_partial": true}
queue.reordered {"items":["q_...","q_..."], "reason":"steer_promoted"}
```

`steers` = 本回合真正 `consumed` 的次数；`steers_evicted` = 被移出上下文的插话数；
`kept_partial` 只在 break 导致部分保留时出现。三者**缺失即旧字段集**，老客户端逐字节不变。
`queue.reordered` 复用 §28 既有事件与 `items` 字段，**只新增 `reason` 取值**（原值 `promote` 不变）。

### 5) `messages.data`（随 `message.updated` 广播，无需改协议）

```json
{"steer_of":"msg_<turn 的 user message id>", "step": 7,
 "steer_state":"pending|inflight|consumed|queued|discarded"}
```

| `steer_state` | 含义 | 对外文案 |
| --- | --- | --- |
| `pending` | 已受理，等边界 | `已受理 · 等待投递点` |
| `inflight` | 已进本次请求，等 provider 确认 | 同 `pending`（不暴露第五种文案） |
| `consumed` | 已注入且 provider 已确认 | `已插话 · 第 N 步读到` |
| `queued` | 转下一回合 | `已转排队 · 回合结束后发送（第 k 位）` |
| `discarded` | 未送达不补发 | `未送达 · 已撤回` |

`pending`/`queued`/`discarded` 的 steer 行**不进**本轮 wire；只有 `inflight`/`consumed` 可见。
未知值按 `consumed` 读回（保守：宁可让历史插话可见，也不静默吞掉）。

### 6) 能力位与常量

- `/api/info.capabilities` 增加 `prompt.steer`（布尔）。缺该位 → 客户端隐藏 steer、退回 queue；
  adapter 握手不声明 → 服务端走 `delivered:"turn"`/queue 降级路径。
- `summarize_target_tokens`：无 steer 的块 800（不变）；**有 steer 的块 680**（本 ADR 唯一的常量变更，
  属 S1 W1.3 接口；`summary_block_max_tokens=800`、`summary_steer_tokens=120` 是渲染层常量）。
- 运行时（非契约）：`steer_boundary_timeout_s=90`；`NINI_STEER=off` 使服务端恒按 `queue` 处理。

## 只加不改：兼容承诺

| 面 | 承诺 |
| --- | --- |
| §25 METHODS | 仍为 9 个，顺序不变；`prompt` 仍是 `delivery` 的载体，不新增方法 |
| §28 `prompt.queued` / `prompt.dequeued` | 字段语义不动；steer 入队走 `turn.steer_dropped` + `queue.reordered` |
| 既有事件字段 + 数据 | 不改含义/必填性；`messages.data` 是 JSON 列，无 schema 升级、无迁移脚本 |
| 老客户端 + 回退 | 忽略未知事件即回到旧行为；不传 `delivery` 输出逐字节一致（§10）；客户端删入口或服务端 `NINI_STEER=off` 均单点回退 |

## 未采纳的替代方案

1. **同会话并行回合**（第二条执行流接管插话）。否决：转录交错、工具争用同一 cwd、
   压缩与检查点边界无法定义，等于把"一个回合"改成"两个回合互相踩"。
2. **break 走 `abort_with_cleared`，新回合交给 done-hook 启动**（v1.2 写法）。否决：
   `abort(wait=True)` 越成功，done 回调越必然落在 `_aborting` 窗口里被丢弃，202 的消息必死在队列。
3. **steer 转排队复用 `prompt.queued`**。否决：§28.1 承诺"出队前 `message_id` 为 null"，
   而 steer 受理即落库；复用就得改 §28，把"只加不改"变成破坏性变更。
4. **在发起 provider 请求前就发布 `turn.steered`**（v1.2）。否决：T0/T1 均 400 走 T2 时，
   同一条消息会先"已插话"再"已转排队"；故引入 `inflight` 并把宣布推迟到 provider 确认。
5. **默认总是 steer**（不做 `auto`）。否决：纯文本收尾阶段插话会打断正在生成的回复，且无下一个边界。

## 后果

- 正面：回合内可改主意，"改主意"与"排队"在 UI 上可区分（`outcome` + 五态）；契约纯增量，
  adapter 生态与老客户端零改动；break 不丢消息有三条可验收不变量（落库先行、index 0、卡死只补事件）。
- 负面：新事件多，客户端须按状态机渲染而非"有没有 message"；`inflight` 与 `pending` 同文案，
  "已受理"到"已读到"之间没有中间反馈（有意为之，避免二次跳变）。
- 未决但不阻塞：`assistant_boundary` 合成文本可能被少数模型复述（需真实网关 A/B，失败回退 T2 `queue_only`）；
  `_steer_wire_caps` 仅进程内（>0.5% 请求量再落库）；`steer_of` 被写脏时保护集退化为单索引（有单测）。

## 实现阶段与验收门禁（阶段划分同设计 §13）

| 阶段 | 内容 | 验收门禁（设计 §10 对应项） |
| --- | --- | --- |
| **0（本 ADR）** | 冻结契约：`delivery`、四个新事件字段集、`prompt.steer`、五态 `steer_state`、`delivered:"turn"`、`kept_partial`、`queue.reordered{steer_promoted}`、常量 680 | 本文件 Accepted 且与设计 v1.5 §4/§5/§7.1.1/§13 逐条对齐；评审无 P0/P1 |
| 1a | core/agent：阶段状态机（含 `task` 特判）、`_settle_steers` 单点迁移、`steer_state` 过滤、90 s 超时、`turn.steered` 发布时机 | §10「工具阶段投递延迟」「纯文本阶段不误投」「超时可降级」「`turn.steered` 不反转 / 在 delta 之后」「idle 上的 steer 不悬空」 |
| 1b | core/context：`TranscriptUnit` 归属字段、优先级保护集、`steers_evicted`、图片跟随、§7.6 七条单测 | §10「保护窗口不丢任务」「保护集超预算不丢开头 user」；无 steer 回合输出逐字节一致 |
| 1c | runtime：`_break_turn` + 退场守望 + `_break_stuck`、优先段布局、`delivered:"turn"` 降级 | §10「break 202 不丢消息」「break 202 的队列顺序」「break 卡死有出口」（含 `force_idle` 仍 409） |
| 2 | service + 契约：状态码分派、能力位、`_accepts_delivery` 探测 | curl 即可验证四种 `delivery` 的响应形状与事件序列；老客户端回归全绿 |
| 2b | 网关联调：DeepSeek / 智谱 / OpenRouter 三条 shape 探测 | §10「role 形状可用」：3 家各 1 次成功注入 + T1/T2 降级单测 |
| 3 | TUI：键位、芯片、改投/撤回、滑出上下文提示 | 四类可见状态可见且可改投（组件测试 + 手动） |
| 4 | Web + App 同上 | 同上，四端一致 |
| 5 | 文档 + 埋点（`submitted_step`、`position`、`steer_timeout_rate`、`steer_evict_rate`） | 埋点可查、`steer_used_rate` 分子只数 `turn.steered` |

合入约束：1b 可独立合入（不依赖 steer 开关，普通会话回归必须不变）；
1c 可与 1a 并行，但**必须与 1a 的 `current_turn_task` 一起合入**，否则 break 拿不到退场信号；
1a+2 完成后服务端语义即可用一条 curl 验证，客户端随后跟进。

## 勘误（2026-12-07，实现完成后回填）

四处在实现时落定、与本 ADR 原文不同的细节。**以本节为准**；原文不改，保留决策当时的表述。

| # | ADR 原文 | 实现（以此为准） | 出处 |
| --- | --- | --- | --- |
| 1 | `turn.finished` 带 `kept_partial` | **不带**。`kept_partial` 只出现在 break 响应体与 `turn.broken` 上，`turn.finished` 明确 `del kept_partial` | `packages/nini-core/nini_core/agent.py` 的 `_publish_turn_finished` |
| 2 | `turn.finished` 的 `steers` / `steers_evicted` 缺失即旧字段集 | **恒存在**（无插话时为 `0`），客户端按可选读仍然安全 | 同上 |
| 3 | `turn.steer_dropped.reason` 含 `provider_rejected` | **没有该取值**。实现只会发 `no_boundary` / `timeout` / `aborted` / `failed` / `user` | `agent.py` 的 `_settle_steers` 及其调用点 |
| 4 | `delivery` 非空时 `queue` 与 `priority` 都被忽略 | **`queue` 布尔被忽略，`priority` 在 `delivery:"queue"` 时仍生效**（排队到队头） | `packages/nini-core/nini_core/runtime.py` 的 `prompt()` 分派段 |

对外影响：#1/#3 是客户端不能依赖的字段与取值，#2/#4 是行为细节。
公开协议已按实现写入 `docs/protocol/contract-v1.md` §36。
