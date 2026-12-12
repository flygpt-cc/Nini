# Transcript fixtures — 三端共用契约

> **改这里等于改契约。** 这七份 JSON 是 Web（含桌面）、手机（Android/iOS）、TUI
> 三份 `group()` 实现的**唯一真相源**：同一 fixture → 同一块序列 + 同一状态 token 集。
> 任何一端改分组规则，必须先改这里的期望值，再让三端测试同时变绿。

对应设计：`docs/arch-design/design/20261207-nini-transcript-alignment.md`（v1.2，
块模型 §2 / 折叠 §3 / 状态词表 §4 / tail 块 §5 / 一致性 §6 / 实现状态 §11）。

## 文件

| 文件                       | 样例 | 覆盖                                                      |
| -------------------------- | ---- | --------------------------------------------------------- |
| `normal-tools.json`        | A    | user + 连续 tool-only → 一个 `run`，正文消息              |
| `failed-turn.json`         | B    | 工具段里 1 条失败 + 末尾 `error` 块（无正文的 `data.error`）|
| `subagent-background.json` | C    | `run` 进行中 + tail `subagent` → `background`             |
| `reasoning-only.json`      | D    | 只有 reasoning 的 `run`（`calls==0`：不折叠、不显示 `⚙`） |
| `prose-and-error.json`     | E    | 有正文 + `data.error` → `message(+code)`，**不是** `error` 块 |
| `steer-breaks-run.json`    | F    | steer 行不占块，但把前后工具切成 **两个 `run`**            |
| `approved-tool.json`       | G    | tool 带 `state.approved` → **不进 `summary`**（live 计数）  |

## Schema（`nini/transcript-fixture@1`）

自包含，语言中立（TS 与 pytest 都能读）。顶层字段：

```jsonc
{
  "$schema": "nini/transcript-fixture@1",
  "name": "…",
  "options": { "showSystem": false },
  // 持久查询的会话级输入（组装的 subagents/jobs 参数来源）
  "session": {
    "subagent_summary": null,              // = GET /api/sessions/{id} 同名字段
    "capabilities": []                     // 'shell.background' 缺失 ⇒ 无 background 块
  },
  // 与 protocol schema 的 Message/Part 同形；parts 内嵌在 messages 里
  "messages": [ /* { id, session, role, created_at, status, data, parts[] } */ ],
  // 每条事件都带 message_id 作为锚点；缺失 ⇒ anchor = "tail"
  "events": [ { "type": "turn.finished", "message_id": "m4", "data": { … } } ],
  "jobs": [ /* GET /api/shell/jobs */ ],
  "expect": { "blocks": [ … ], "states": [ … ] }
}
```

## 投影（比较口径，不看文案/像素）

`group(messages, { events, subagents, jobs, showSystem, hasOlder })` 的返回值先投影，
再与 `expect.blocks` 做 deepEqual。字段按块类型：

| 块           | 投影字段                                                                   |
| ------------ | -------------------------------------------------------------------------- |
| `message`    | `{ kind, id, role, collapsed:false, code?, notice?, inline? }`             |
| `run`        | `{ kind, ids, partIds, role:'assistant', summary, durationMs, collapsed }` |
| `error`      | `{ kind, id, role, code }`                                                 |
| `system`     | `{ kind, id, role:'system' }`                                              |
| `subagent`   | `{ kind, role:'system', total, running, descendants }`                     |
| `background` | `{ kind, role:'system', total, running }`                                  |

- **`run.summary` 由 `block.partIds` 拼 fixture 的 parts 后调 `summarizeRun(parts)` 派生**，
  再经 `summarySegments(...)` 变成有序 `{key,n}` 数组（i18n 键 + 参数）。这样同时测了
  `partIds` 与摘要函数，而不是从 messages 直算。
- `ids` 与 `partIds` **两者都要断言**：`ids` = 折进 run 的消息，`partIds` = 展开后按序
  渲染的 part。
- `durationMs` 比较**原始毫秒值**；格式化字符串只在渲染层用，不进投影。
- `collapsed`：`run` 在 `calls>0` 时为 `true`，`calls==0`（纯 reasoning）为 `false`；
  `message` 恒 `false`。
- `code`：`error` 块的错误码；**有正文的失败回合**（E）挂在 `message` 块上，正文照画
  ——只有**没有正文**的回合才变成 `error` 块。
- `notice`：`message.data.notice`（`empty | tools_only | max_iterations`），缺省不出现。

`states` 是 **allOf**（必须出现的 token 子集，不是穷举），由投影 + `parts` 机械推导：
`error` 块→`failed`；`message.code`→`failed`；`summary` 含 `chat.tools.failed`→`failed`、
`chat.tools.denied`→`denied`、`chat.tools.active`→`running`；`message.status==='streaming'`→`running`；
`notice==='empty'`→`empty_response`；`inline.failed>0`→`failed`；`subagent.running>0`→`subagent_running`；
`background.running>0`→`background_running`；tool part 的 `state.status`→`done/waiting/denied/failed`。

## steer 行（ADR-0007）

`role=user` 且 `data.steer_of`（插话）或 `data.steer_state`（break 接管）的行**不产出任何块**
——芯片挂在它所属的父消息上（手机 `chipsForParent`、Web `steerIds`）。但它**断开 `run`**：
前后两段工具是两个 `run`，不是一个（fixture F 断言）。三端 `group()` 的 entry 都带 `steer`。

## 为什么 event 的 `message_id` 在顶层

`events` 是「已锚定 `message_id` 的事件投影」，不是原始 `EventEnvelope`（原始把
`message_id` 放在 `data` 里）。分组函数只读 `type / message_id / data`，缺 `message_id`
的标记挂 `anchor = "tail"`。

> **现状（2026-12-12）**：三端 `group()` 都接受 `events` 但**都不读它**，标记行未实现
> （设计 §8-5 / §11.2）。所以 A–G 七份 fixture 都不带 marker 事件。

## `approved`（第二轮复审 decision 3 / 2026-12-12 收口）

`approved` 是**展开态单条工具行上的标记**（`ToolState.approved`，once/turn/session），
**不单独成块**，也**不进 `summary`**（live-only，reload 就没了，不能进确定性投影）。
`· N 次批准` 由**渲染层**在摘要行末自行追加（TUI `render_run` 的 `marked`、Web
`tool-run-approved`、手机 `ToolRunRow` 的 `tool-run-approved-*`）；fixture G 断言
`summary` 里没有它、而 `summarizeRun(parts).approved == 1` 仍可读。

> **冷启动降级（已知、显式接受）**：服务端只有 `POST /api/permissions/{id}`，没有权限
> 历史读通道，所以 `approved` 只活在当前会话内存里，reload 后消失。不要为此新增接口。
> 与之相对，`denied` 会落到 tool part 的 `state.status='denied'`（持久数据）。

## 改 fixture 的步骤

1. 先改这里的 `expect.blocks` / `expect.states`（契约先行）；
2. 让 Web（`apps/web/scripts/transcript-contract.test.mjs`）、手机、TUI 三端测试同时变绿；
3. 三端投影 deepEqual 全部通过才合并——**单端绿不算绿**。
