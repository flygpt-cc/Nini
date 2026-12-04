# Evaluation session fixture

`fixtures/eval/sessions.json` 是 Nini 运行时评测用的**会话抽样清单**。它只保存
`ses_*` id 与聚合计数，**不包含任何 prompt、回复、标题、文件路径或错误文本**，
因此可以随仓库提交。

- 来源：`~/.local/share/opencode/opencode.db`，只读（SQLite `mode=ro`）
- 生成脚本：`scripts/eval/sample_sessions.py`（stdlib，无需安装依赖）
- 采样日：见 JSON 的 `sampled_at`
- 规模：7 层 × 4 = **28 个唯一会话**（`selection.per_stratum` 可调）
- 另有 `fixtures/eval/holdout-sessions.json`：同一规则生成、与 dev 互斥并冻结的
  holdout，只在阶段验收跑一次，详见下文「holdout 与 dev 的关系」。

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
uv run python scripts/eval/sample_sessions.py --per-stratum 4

# 看单层候选数 / 无需写文件
uv run python scripts/eval/sample_sessions.py --out /tmp/sessions.json --per-stratum 4
```

一条 SQL 复核总量（只读）：

```bash
sqlite3 -readonly ~/.local/share/opencode/opencode.db \
  "select count(*) sessions, sum(parent_id is not null) subagents,
          sum(tokens_input), sum(tokens_output), sum(tokens_reasoning), sum(tokens_cache_read)
   from session_v2;"
```

## holdout 与 dev 的关系

两个 fixture 由同一个脚本、同一套分层规则、同一个数据库生成，但**互斥**：

| | dev | holdout |
| --- | --- | --- |
| 文件 | `fixtures/eval/sessions.json` | `fixtures/eval/holdout-sessions.json` |
| 用途 | 开发期调参、日常回归 | 阶段验收**只跑一次** |
| 生成 | 不带 `--exclude` | `--exclude fixtures/eval/sessions.json` |
| 顶层 `role` | 无（保持原有 schema） | `"holdout"` |
| 可变 | 否；要改就显式重生成并复核 diff | 否；`sealed.frozen: true` |

**互斥**：生成 holdout 时 dev 的 28 个 id 会被整个从候选池里剔除（不是选完再筛），
所以 `sealed.overlap` 恒为 `0`；脚本写完前再断言一次交集，非 0 直接拒绝落盘。
分位（p25/p50/p90）仍按整库现算，两份 fixture 用的是同一条分层规则，只是候选池更小。

**冻结**：

- `sealed.sha256` = `sha256("\n".join(sorted(ids)))`，即**排序后的 id 列表用换行连接**
  （无尾随换行），只覆盖 id 集合，不覆盖计数与 `sampled_at`。
- `sealed.dev_set_sha256` = 生成当时 dev 文件的整文件 sha256，用来锁定"这份 holdout
  排除的是哪一版 dev"。
- `--assert-holdout-sealed` 会校验：目标文件已存在且完整 → **拒绝重写**（退出码 0，
  不写盘）；`sealed.frozen` 不为真、`sealed.sha256` 与 id 列表不符、`sealed.overlap`
  与实际交集不符、或与 dev 有交集 → 退出码 1。
- 只有显式 `--force` 才允许覆盖已存在的 holdout，且覆盖前**仍然先跑一遍校验**，
  被篡改的文件不会被静默重生成。

**怎么校验**（不需要数据库也能验密封态）：

```bash
# 已验证过就什么都不做：打印 "sealed and intact"，退出码 0
uv run python scripts/eval/sample_sessions.py --out fixtures/eval/holdout-sessions.json \
  --exclude fixtures/eval/sessions.json --assert-holdout-sealed

# 回放 holdout（只在阶段验收，聚合值输出）
uv run python scripts/eval/replay_context.py --sessions fixtures/eval/holdout-sessions.json --limit 3

# 脚本自带的行为自检（合成 fixture，不碰真库、不写仓库）
uv run python scripts/eval/sample_sessions.py --selftest
```

**为什么开发期不看**：holdout 的价值来自"没见过"。只要在开发期读过它的统计、
按它的表现调过一次参数，它就会退化成第二份 dev，阶段对比的 `control vs treatment`
也就不再有意义。所以约定：holdout 只在阶段验收跑一次，结果随报告存档；日常开发一律
用 dev。分位是活库现算的，所以重跑 holdout 得到的是"当前数据库"下的等价分层，
**不要**为了对齐 dev 记录的分位去改 seed 或硬编码分位——互斥与冻结只约束 id 集合
（例如本次 dev 记录 `p90=255`，holdout 生成时活库已增长为 `p90=252` 对应区间，
两份文件的 id 仍然零交集）。

## 隐私

- 脚本只执行 `SELECT`，连接串固定 `mode=ro`，不会创建/修改/删除数据库文件。
- 输出**只含 id 与整数计数**；不读也不写 `data` 字段中的文本到 fixture。
- `model` 只保留 `id`（如 `deepseek-v4-pro`），丢弃 provider/variant。
- 评测回放（`scripts/eval/replay_context.py`）同样只在内存中解析消息，终端只打印
  聚合值；不要把带对话内容的中间结果重定向进仓库。
