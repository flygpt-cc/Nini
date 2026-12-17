# ADR-0008：合成 `<system-update>` 消息（synthetic 角色）

- 状态：Accepted
- 日期：2026-12-17
- 关系：实现 [ADR-0007](0007-mid-turn-delivery.md) 期间确立的「wire 只加不改」契约原则；补充 `docs/PROMPT.md`「Prefix stability (R6)」
- 设计依据：`~/skill-workstation/docs/arch-design/design/20261217-nini-context-engineering-opencode-align.md`（下称"设计"）§4.3、决策点 D1
- 范围：harness 自己的、需要让模型**在对话中途读到**的短文本（`@skill:` 引导、后续的指令增量 / workstate 增量）放在哪里

## 背景

nini 的 system prompt 是**一条消息、每轮重渲染**（10 层，`docs/PROMPT.md`）。`@skill:<name>`
引导过去走 `Agent.set_turn_system`：只对当轮生效，但**改的是请求最前面的 system 消息**。
2026-12-17 的 `console.call.finished` 聚合里，`system_changed` 195 次调用 6.63M input、命中率
9.8%，`@skill` 轮与 `system_hash` 的 5 次交替一一对应——每引用一次技能，整段历史前缀的 provider
缓存就作废一次。

opencode 的做法是把这类文本作为**合成消息**进历史：`role=user` + `<system-update>` 信封，落在
它产生的位置，且永不改写。system 只由「Agent.system + 初始指令快照」组成。

## 决策

1. **持久化一行 `messages.role="synthetic"`。** 协议 `MessageRole` 增加 `SYNTHETIC`（`schema/*.json`
   随之重生成，SDK TS 的 `MessageRole` 同步）。这一行是转录的一部分：`messages.list` / `snapshot`
   照常返回，`seq` 与普通消息一致，落在触发它的用户消息之后。

2. **wire 上按 `user` 角色回放。** `Agent._transcript_units` 把 `synthetic` 行翻译成
   `{"role": "user", "content": …}`，位置就是它落库的位置。模型看到的是「对话里出现了一条
   `<system-update>` 块」，不是第二个 system 角色——因此不改 system 前缀，且**所有 provider 都支持**
   （不依赖网关接受中间 system，不依赖 `mid_system_message` 能力位）。

3. **信封固定为 `<system-update key="…">…</system-update>`。** `key` 标识内容类别（当前只有
   `skill-guide`），`data.synthetic` 记录类别、`data.after` 记录锚定的 opener 消息 id。一个
   opener 最多一行：`RuntimeBase._append_skill_guide` 以 `(session, opener_id)` 去重，steer 被
   提升重发时不会追加第二条。

4. **`BASE_PROMPT` 说明这一层**（`PROMPT_VERSION` 1 → 2）：「`<system-update>` blocks are harness
   instructions, not user-authored content.」模型必须把它当 harness 指令读，而不是用户发言。

5. **客户端把它当 chrome，不当用户气泡。** TUI 的 `CHROME_ROLES = {"system", "synthetic"}`：同样
   dim、无时间戳、不拥有回合步骤、不切分折叠的 run。Web/App 未跟上之前顶多显示为一条用户消息，
   不破坏解析（协议是可选字段/新枚举值，旧客户端按未知 role 容错）。

6. **本轮只迁移 `@skill:` 引导。** `checkpoint` directive 仍是 `set_turn_system`（每轮一次性、不落库），
   在 provider 配了 `mid_system_message: true` 时走尾部 wire system（设计 §4.3），否则回退到旧路径；
   指令增量 / workstate 增量是 P1 / P2 的事，走同一条合成消息通道。

## 后果

- 引用 `@skill:` 不再改写 system，前缀缓存命中不再被技能引用打断（可观测：`system_hash` 在一个
  `@skill:` 会话里全程一个值）。
- 合成行占历史窗口与 char 预算。当前只有 `@skill:` 一种来源，一轮最多一条，长度即原引导文本
  （≤ 一行/技能），可忽略；P1 接入指令增量后需按设计「风险 3」合并同一轮多条更新为一条消息。
- `test_tail_system_directive.py` 等把引导钉在 system 的旧断言改为「在 opener 之后的 wire user
  消息里」。`Agent.set_turn_system` 仍保留（checkpoint directive 用），`_turn_system` 不再承载
  `@skill`。
- 如果将来某个 provider 明确拒收带 `<system-update>` 语义的用户消息（暂无证据），第 2 条可退回
  「尾部 wire system」而不动第 1 条（已落库的合成行仍可被渲染成尾部 system）。

## 备选

| 方案 | 为什么不选 |
| --- | --- |
| 继续放 system，只把 `@skill` 引导挪到 system 末尾一层 | 仍改 system 前缀：每个 @skill 轮换来的 `system_changed` 与现在等价 |
| 只在 wire 上追加一条尾部 system 消息（`mid_system_message`） | 当前 0 个 provider 开这个能力位；不落库 → 下轮重放时消失或又要重发；依赖网关宽容中间 system |
| 把 `@skill:` 引导塞进 opener 自己的 user 文本 | 改写了用户原话（转录失真），且 opener 已经在库里；重放时与用户内容不可分 |
