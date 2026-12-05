# 阶段 0 · 需求澄清：WorkBuddy ACP Adapter（C 方案）

> 输入来源：用户「C 方案 设计一下 @arch-design」；前序勘察确认了 WorkBuddy 本地存储
> （`~/.workbuddy/*.db`、`projects/*.jsonl`、`models.json`、`mcp.json`）、
> `codebuddy` CLI 的 ACP/HTTP/流式三种进程面、以及 Nini Runtime Adapter 协议（`docs/protocol/contract-v1.md` §25、
> `packages/nini-adapter`）。
> 目标：不是改 WorkBuddy，也不是把模型配进 Nini provider，而是把 **WorkBuddy 当作一个完整 agent**
> （模型 + 工具 + 记忆），通过 Nini Runtime Adapter 接入，会话/事件/审批/relay 全部回到 Nini。

## 1. 一句话目标

设计一个 **WorkBuddy ACP 桥接适配器**：agent 侧实现 §25 的 9 个方法，把 Nini 的
JSON-RPC 2.0 适配器协议翻译成 WorkBuddy `codebuddy` 的 **Agent Client Protocol（ACP）**；
Nini 五端 UI 看到的是标准 Session/Message/Part 与事件流，真正干活的是 WorkBuddy agent。

## 2. 边界

| 维度 | 范围内 | 范围外（v1） |
| --- | --- | --- |
| 接入面 | ACP stdio（主）+ `--serve` HTTP/SSE（备） | `--print` 流式批量模式作为 v1 退路之一，不进核心 |
| 会话 | create/get/list/delete/snapshot/prompt/abort 全量映射 | pin（§32）/ rename（§35）可选扩展 |
| 消息 | text / thinking / tool 三类 part 映射 | ACP 未暴露的富媒体附件、image part（v2） |
| 权限 | Nini `permissions.resolve` ↔ ACP 权限/steer 转发 | WorkBuddy 内部细粒度授权语义重建 |
| 身份 | 复用 WorkBuddy 桌面端已登录态（`authenticate mode=auto`） | 独立登录 UI、OAuth 流（v2） |
| 会话返回 | Nini host 全程落库；bridge 不造副本 | 双向增量同步、冲突合并（v2） |
| 模型 | WorkBuddy 官方云模型 + `custom-local:*` 均透传 | 模型列表动态下发（v1 由 ACP 能力面给什么用什么） |

## 3. 功能需求

1. **握手**：Nini `initialize` → ACP `initialize` + `authenticate(mode=auto)`；返回
   `capabilities:{tools:true, pty:false, resume:true}`，并把 ACP 的 `agentCapabilities`
   投影为 Nini 能力位。
2. **会话列表**：`sessions.list` → ACP `session/load`（或桥接器 LRU 会话索引），映射为 Nini `Session[]`。
3. **建会话**：`sessions.create{title?,cwd?,model?}` → ACP `session/new`，返回 Nini `Session`。
4. **读/删会话**：`sessions.get` / `sessions.delete` → ACP `session/load` / 会话删除。
5. **消息列表**：`messages.list` → ACP 会话历史，映射为 Nini `Message[]`（每消息多 part）。
6. **快照**：`snapshot` = session + messages + last_seq 一次组装（复用 AdapterServer 默认能力）。
7. **提问**：`prompt{session,text,client_request_id}` → ACP `session/prompt`；ACP `session/update`
   通知流 → Nini `part.delta` / `tool` / `turn.finished` 事件，seq 由桥接器 `SeqStore` 单调递增。
8. **中止**：`abort` → ACP `session/cancel`。
9. **审批**：`permissions.resolve{decision,scope}` → ACP 权限应答 / `session/steer`。
10. **会话返回**：桥接器是纯转发层，Nini host（`RemoteRuntime`）本身就是会话事实源；
    WorkBuddy 侧是否持久化由启动参数决定（默认保留，支持 `--resume` 重连续传）。

## 4. 非功能需求

| 属性 | 要求 |
| --- | --- |
| 延迟 | 首 token 额外开销 < 5ms/事件；prompt 请求 → ACP 发出 < 50ms |
| 可靠 | 子进程崩溃指数退避重启；重启后用 ACP `session/load` 恢复；seq 持久化续号 |
| 有界 | 不缓存无界 transcript；事件边收边发；LRU 索引只存摘要 |
| 安全 | 不落盘 WorkBuddy 明文 key；复用桌面登录态；权限决定只经 Nini 审批通道 |
| 可测 | ACP transport 走端口抽象；映射为纯函数；fake ACP 端到端测试 |
| 可观测 | bridge 侧结构化日志；Nini 事件流完整承载所有 ACP update |

## 5. 硬约束（不可协商）

1. 桥接器 **只做协议翻译**，Nini 业务规则（审批、队列、预算、置顶）一律留在 host。
2. 两套序号互不影响：ACP 侧 seq 与 Nini host wire seq 分离（§25）；桥接器只维护 adapter seq。
3. ACP 未经验证的 lite build 行为不阻断设计：transport 是端口，stdio 与 HTTP 两个实现可切换。
4. 不复制会话：Nini 是唯一事实源；WorkBuddy 持久化仅用于崩溃续传，不参与列表合成。
5. 首个可交付必须包含 **协议验证 spike**（真实 `codebuddy --acp` 握手/一问一答）。

## 6. 关键假设（待用户确认）

| # | 假设 | 状态 |
| --- | --- | --- |
| A1 | C 方案 = WorkBuddy 作为完整 agent，经 Runtime Adapter 接入 | 已确认（用户点名 C 方案） |
| A2 | 主接入面为 `codebuddy --acp`（ACP stdio） | 勘察确认方法名存在；真实握手待 spike |
| A3 | 复用 WorkBuddy 桌面端已登录态，v1 不做独立登录 | 待确认 |
| A4 | 目标模型 = WorkBuddy 官方云模型 + `custom-local:*`，均透传 | 待确认 |
| A5 | lite build `--acp` 探测未响应 → 允许 `--serve` HTTP/SSE 作为备选实现 | 待确认 |
| D1 | WorkBuddy 侧默认保留会话持久化（支持 resume），不用 `--no-session-persistence` | 待确认 |
| D2 | v1 不实现 §32 pin / §35 rename，能力位不声明 | 建议采纳 |
| D3 | 富媒体/图片 part 与 teammates 子代理排入 v2 | 建议采纳 |

## 7. 成功判据

- `codebuddy --acp` 真实进程完成 initialize→authenticate→session/new→session/prompt→update→EOF 全链 spike。
- 桥接器通过 §25 九方法一致性检查；`RemoteRuntime` 五端可以开新会话、提问、看到流式 part 与工具调用。
- `messages.list` 能把 WorkBuddy 一轮回复还原为 Nini `Message`（text/thinking/tool 三类 part）。
- `abort` 与 `permissions.resolve` 端到端闭环；进程 kill 后自动重启并 `session/load` 续传。
- 无明文 key 落盘；无 Nini 业务规则泄漏进桥接器。
