# Evaluation session fixture

`fixtures/eval/sessions.json` 是 Nini 运行时评测用的**会话抽样清单**。它只保存
`ses_*` id 与聚合计数，**不包含任何 prompt、回复、标题、文件路径或错误文本**，
因此可以随仓库提交。

- 来源：`~/.local/share/opencode/opencode.db`，只读（SQLite `mode=ro`）
- 生成脚本：`scripts/eval/sample_sessions.py`（stdlib，无需安装依赖）
- 采样日：见 JSON 的 `sampled_at`
- 规模：7 层 × 4 = **28 个唯一会话**（`selection.per_stratum` 可调）

## 分层规则

消息数分位在运行时从数据库现算，不写死：

| 层 | 选择规则 | 本次分位 / 范围 |
| --- | --- | --- |
| `tiny` | 消息数 ≤ p25，取**最小**的 4 个 | ≤ 38 条；实测 3–4 条 |
| `small` | p25 < 消息数 ≤ p50，层内确定性抽样 | 39–83 条；实测 43–81 |
| `medium` | p50 < 消息数 ≤ p90，层内确定性抽样 | 84–255 条；实测 84–169 |
| `large` | 消息数 > p90，取**最大**的 4 个 | > 255 条；实测 3,610–7,880 |
| `subagent-heavy` | 直接子会话数（fanout）降序 | fanout 最高 4 个 |
| `tool-heavy` | `tool parts / messages` 降序，最少 20 条消息 | 密度最高 4 个 |
| `reasoning-heavy` | `reasoning / (output + reasoning)` 降序，最少 20 条消息 | 占比最高 4 个 |

层内「确定性抽样」= 按 `sha1(seed + session_id)` 排序，不依赖随机数，所以同一
数据库重复运行得到同一批会话。跨层优先选未出现过的会话，只有在候选不足时才复用；
`picked_for` 记录该会话被哪些层选中（本次 28 个全部不重复）。

每个条目字段：

```json
{"id": "ses_…", "parent_id": null, "messages": 123, "parts": 456,
 "tool_calls": 78, "input": 12345, "output": 2345, "reasoning": 345,
 "cache_read": 999999, "agent": "build", "model": "deepseek-v4-pro",
 "picked_for": ["tool-heavy"]}
```

- `parts` = assistant 消息的 content 块数 + 非 assistant 消息各 1 块。
  当前 opencode 版本 `session_part` 表为空，part 内嵌在 `session_message.data.content`。
- `tool_calls` = assistant content 中 `type == "tool"` 的块数。
- `input / output / reasoning / cache_read` 为该会话 assistant 消息的**消息级求和**
  （不用 `session_v2` 汇总列，后者会滞后 3–4%）。

## 复现

```bash
# 重新生成 fixture（只读 opencode.db）
python3 scripts/eval/sample_sessions.py --per-stratum 4

# 看单层候选数 / 无需写文件
python3 scripts/eval/sample_sessions.py --out /tmp/sessions.json --per-stratum 4
```

一条 SQL 复核总量（只读）：

```bash
sqlite3 -readonly ~/.local/share/opencode/opencode.db \
  "select count(*) sessions, sum(parent_id is not null) subagents,
          sum(tokens_input), sum(tokens_output), sum(tokens_reasoning), sum(tokens_cache_read)
   from session_v2;"
```

## 隐私

- 脚本只执行 `SELECT`，连接串固定 `mode=ro`，不会创建/修改/删除数据库文件。
- 输出**只含 id 与整数计数**；不读也不写 `data` 字段中的文本到 fixture。
- `model` 只保留 `id`（如 `deepseek-v4-pro`），丢弃 provider/variant。
- 评测回放（`scripts/eval/replay_context.py`）同样只在内存中解析消息，终端只打印
  聚合值；不要把带对话内容的中间结果重定向进仓库。
