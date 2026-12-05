# WorkBuddy ACP Adapter 架构复核（arch-reviewer）

- 日期：2026-12-05
- 评审对象：`docs/arch-design/architecture/20261205-workbuddy-acp-adapter.md` + `assets/20261205-workbuddy-acp-adapter.manifest.json`
- 评审清单：`~/.config/opencode/skills/arch-design/references/layering.md`
- 机器校验：manifest 解析、依赖目标存在、拓扑无环、无向上依赖、implements 方向、app→infra 直接边（证据见文末）
- 评审方式：只读；本轮环境无 subagent，本报告由主控代落盘

---

## 1. 逐项评审结论表

| 检查项 | 结论 | 定位 |
| --- | --- | --- |
| 清单完整 | PASS | manifest 15 模块，project/layers/modules 齐全 |
| 依赖目标存在 | PASS | 0 悬空引用 |
| 无环 | PASS | 拓扑排序 15/15 |
| 依赖方向 | PASS | 0 向上依赖 |
| application→infra | PASS | 0 直接依赖边 |
| 端口闭合 | PASS | `acp-transport` 由 stdio/http 双实现；`process-supervisor`/`seq-store` 各有实现 |
| interface 不含业务规则 | PASS | `interface.acp-bridge-main` 只做装配 + 启动 AdapterServer |
| domain 纯函数 | PASS | contract/mapping/capabilities 无框架依赖 |
| infrastructure 实现上层端口 | PASS | 4 个 infra 模块均 `implements` domain 端口 |
| 每个关键决策有 ADR | PASS | ACP 接入面/协议翻译/双 transport/删除语义 全部入 ADR-0005 |
| 依赖图语义真实 | PASS | interface 只依赖 app 用例 + domain 端口；app 经端口倒置访问 infra |
| 命名一致 | PASS | `domain.*` / `app.*` / `infra.*` / `interface.*` 口径统一 |

---

## 2. 问题清单（按严重度排序）

### P0

无。

### P1

无。

### P2

**P2-1 · ACP payload 尚未以真实报文冻结**

- 定位：设计文档 §5.2/§5.3；`domain.acp-contract`。
- 事实：`codebuddy --acp` 的方法名（`session/new|load|prompt|update|cancel` 等）已在
  bundle 字符串中确认，但 `session/update` 与 `session/prompt` 的 payload 字段、流式
  part 结构尚未抓到真实报文；当前映射假设（text/thinking/tool 三类 part）可能在
  spike 后修正。
- 风险：实现期若先写映射再抓包，会返工。
- 修法：落地顺序第 1 步已把 spike 放在最前；要求在 `domain.acp-contract` 冻结前，
  真实报文是唯一事实源，映射函数保持独立可单测。

**P2-2 · 独立 headless 子进程的登录态/额度链路未验证**

- 定位：设计文档 §7 风险表。
- 事实：`codebuddy --acp` 由 bridge 独立拉起，不走 WorkBuddy 桌面进程；`authenticate
  mode=auto` 是否能在 headless 环境复用桌面登录态、credits 额度是否可用，本轮探测
 未完成（lite build 在 initialize 后退出，未观察到鉴权结果）。
- 风险：若登录态不共享，v1 主路径失败，需退到 `--serve` 或走桌面进程 IPC。
- 修法：spike 增加「登录态 + 额度」专项验证，作为阶段 1 门禁的硬出口之一。

**P2-3 · WorkBuddy 会话删除语义未闭环**

- 定位：设计文档 §7 风险表。
- 事实：v1 取「删除仅指 Nini 侧会话记录，WorkBuddy 侧保留」；但 ACP 是否存在
  删除/清理方法、WorkBuddy 侧堆积是否需 `codebuddy rm` 外部清理，未定义。
- 风险：长期使用 WorkBuddy 侧 `projects/*.jsonl` 无界增长。
- 修法：ADR-0005 明确 v1 语义；v2 再评估 ACP 删除或外部清理命令。

**P2-4 · `session/load` 的会话历史返回形状未确认**

- 定位：设计文档 §5.3。
- 事实：`messages.list` 依赖 ACP `session/load` 返回完整历史；但「历史返回是增量
  transcript 还是压缩摘要」未确认，映射函数需兼容两种形状。
- 风险：打开历史会话时 part 还原不完整。
- 修法：`domain.mapping` 把「消息列表」与「增量 update 流」两条来源分开建模，
  spike 验证 `session/load` 返回形状后再冻结。

---

## 3. 评审结论

- **结论：通过（pass）**。无 P0、无 P1，4 项 P2 全部为「协议面未抓包确认」的
  实施前置项，不改变架构门禁；落地顺序已把 spike 置于首位。
- 机器层（分层合规）全绿：15 模块、0 悬空依赖、无环、0 向上依赖、0 app→infra 直接边。
- 建议 arch-designer 在进入实现前吸收 P2-1 ~ P2-4。

## 4. 机器校验证据

```text
模块数 15
错误 无
```

校验项：依赖目标存在 / 无向上依赖 / 依赖图无环 / implements 目标存在且方向正确 /
application→infrastructure 直接边为 0。
