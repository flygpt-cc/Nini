# ADR-0010 证据：尾部 system 指令 vs system 改写（DeepSeek 实测）

对应代码：`packages/nini-core/nini_core/agent.py` 的 `_tail_directive_message` /
`_effective_system`，能力位 `supports.mid_system_message`
（`packages/nini-core/nini_core/providers.py`）。

结论先说：

1. 网关接受**尾部 system 消息**（`[system, user, assistant(tool_calls), tool, …, system]`
   返回 200），且把最后这条当 system 对待（实测模型只回 `4` 而非整句解释）；
2. 尾部 system 命中率 **97.7%**，system 改写命中率 **0%**（同一前缀、同一模型、跑两遍）；
3. 该收益只对「已实测通过」的网关开启（`supports.mid_system_message: true`），
   未验证时仍走 system 第 3 段（`null`/缺省 = 不支持）。

## 1. 测法与口径

- 网关与模型取自本机 `~/.nini/providers.json` 的 `deepseek-mainland`（不写死 URL/key）。
- 每次请求都读响应里的 `usage`，两种计数器都记录（该网关不同模型报的字段不同）：
  - DeepSeek 风格：`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
  - OpenAI 风格：`prompt_tokens_details.cached_tokens`
- 命中率 = `hit / prompt_tokens`。
- 同一轮测两条路径，**共享同一个预热请求**，所以差异只能来自 directive 的位置：

| 步骤 | 请求 |
| --- | --- |
| warm | `[system(base), …历史]` —— 建缓存 |
| B 尾部 | `[system(base), …历史, user, **system(directive)**]` |
| A 改写 | `[**system(base+directive)**, …历史, user]`（ADR 之前的做法） |
| 对照 | 同一组前缀换个 nonce 再跑一遍，排除"缓存还没建好"的偏差 |

脚本：[`probe.py`](probe.py)（工具轮形状，headline 数据）。聊天形状的对照数据由
同一脚本的简化版得到，数字见下表。

## 2. 数据集 A：工具轮形状（`deepseek-flash-v4-1-261017`，4.8k prompt）

真实回合的线格式：system + 用户问题 + 两轮 assistant(tool_calls)/tool 结果 +
尾部 user「Continue.」。跑两遍（`r1` / `r2` 用不同 nonce，避免复用上一轮的缓存）：

| 步骤 | prompt | hit | miss | 命中率 |
| --- | --- | --- | --- | --- |
| r1 warm | 4791 | 0 | 4791 | 0.0% |
| r1 **B 尾部 system** | 4849 | 4736 | 113 | **97.7%** |
| r1 **A system 改写** | 4848 | 0 | 4848 | **0.0%** |
| r2 warm | 4791 | 0 | 4791 | 0.0% |
| r2 **B 尾部 system** | 4849 | 4736 | 113 | **97.7%** |
| r2 **A system 改写** | 4848 | 0 | 4848 | **0.0%** |

原始 usage（r1，逐字）：

```json
{"prompt_tokens": 4791, "prompt_tokens_details": {"cached_tokens": 0}}
{"prompt_tokens": 4849, "prompt_tokens_details": {"cached_tokens": 4736}}
{"prompt_tokens": 4848, "prompt_tokens_details": {"cached_tokens": 0}}
```

差异 = 整段历史（≈4.7k tokens）：改写 system 让历史全部重算，尾部 system 只让
「新增的行 + 指令本身」付 miss（113 tokens）。

## 3. 数据集 B：聊天形状 + 长历史（`deepseek-flash`，12k prompt）

同一测法，历史换成 ~10.5k tokens 的长文本、模型换成默认别名：

| 步骤 | prompt | hit | miss | 命中率 |
| --- | --- | --- | --- | --- |
| warm（无指令） | 11962 | 1408 | 10554 | 11.8% |
| **A system 改写**（continue→wrapup） | 12028 | 1408 | 10620 | **11.7%** |
| **B 尾部 system** | 12029 | 11776 | 253 | **97.9%** |

（warm 的 1408 命中来自同一 system 前缀的上一轮请求；B 的 11776 = system + 整段历史。）
这一组同时说明**指令内容变化**（continue → wrapup）在两条路径下的代价：
尾部路径只重算尾部，system 路径整段重算。

## 4. 多条 system 是否被接受、是否被当 system

```
POST /chat/completions
[{"role":"system","content":"You are a test assistant."},
 {"role":"user","content":"What is 2+2?"},
 {"role":"system","content":"Engine notice: reply with only the digit."}]
→ 200, content="4"
```

- 尾部 system 放在 user 之后、assistant 之后、tool 结果之后都返回 200（三种位置都试过）；
- 模型确实服从最后那条 system（只回 `4`，解释性文字进 `reasoning_content`），
  不是被当成 user 内容。

## 5. 实测中发现的既有问题（与本 ADR 无关，但影响"能不能默认开"）

同一网关的默认别名 `deepseek-flash` 在**工具轮**上会 400：

```
{"role":"assistant","content":"","tool_calls":[…]}      ← 不带 reasoning_content
+ {"role":"tool","tool_call_id":"c1","content":"hello"}
→ 400 "The `reasoning_content` in the thinking mode must be passed back to the API."
```

同一个请求换 `deepseek-flash-v4-1-261017` / `deepseek-v4-pro-ga-260813` /
`deepseek-v4-1-flash-260910` 都是 200。也就是说：这个网关的 `deepseek-flash`
别名走了 thinking 模式且要求回传 `reasoning_content`，而
`nini_core` 的 transcript 不带 `reasoning_content`，所以**这条别名上的工具轮今天就会
400**——与 directive 的位置无关，是另一处待修问题。

因此不建议仅凭本次测量就把 `supports.mid_system_message` 默认置 `true`：

- 能力位描述的是"网关接受尾部 system"，本次已验证；但默认开启会让**所有**用户
  （包括走这条坏别名的）切换注入路径，出问题时更难归因；
- ADR-0010 已经定了"未验证当不支持"的保守默认，本次测量支持保持该默认，
  由每个网关实测后逐个置 `true`（见 `docs/PROVIDERS.md` §3）。

## 6. 复现

```bash
# 需要 ~/.nini/providers.json 里有 deepseek-mainland（网关 + key）
cd <repo> && uv run python docs/evidence/adr0010/probe.py
```

脚本不打印 key；`usage` 原样输出，方便对照本页数字。
