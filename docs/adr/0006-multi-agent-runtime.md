# ADR-0006：多 Agent 并存（ACP 外部 agent + 自建豆包 agent）

- 状态：accepted（配置层 + adapter 侧路由已实现；宿主接线待实现）
- 日期：2026-12-06
- 关系：扩展 [ADR-0005](0005-workbuddy-acp-adapter-以-acp-为接入面的协议桥接.md)，不推翻其九方法映射与端口倒置

## 背景

用户要求同一个 Nini 里**并存**驱动三家：OpenCode、豆包、WorkBuddy（Cursor 暂缓，本机无 `cursor-agent`）。
实测：

| 事实 | 证据 |
| --- | --- |
| OpenCode 说 ACP | `opencode acp` 的 `initialize` → `protocolVersion:1`、`loadSession:true`、`sessionCapabilities{list,close,delete,fork,resume}`；`session/list` 返回真实会话 |
| 豆包**只**是模型 API | `POST https://ark.cn-beijing.volces.com/api/v3/chat/completions` → `401 AuthenticationError`（端点存在，需 key）；无 `doubao`/`trae` CLI |
| 守护进程只能跑一个 adapter | `apps/nini-service/nini_service/runtime.py` 单次 `_adapter()`；`AdapterSpec` 只有一组 `command`/`url` |
| 会话行不记 agent | `store.py` `sessions(id,title,cwd,model,status,...)` |

## 决策

1. **并存 = 一个守护进程持有 N 个 agent，会话绑定 agent id**，不是改配置重启。
2. **两条接入路径，对 host 完全同构**：
   - 外部 agent（OpenCode、WorkBuddy）说 ACP → ACP 桥（§25 ⇄ ACP 翻译）；
   - 豆包无 agent 进程 → **不绕 ACP**，直接用 `nini_adapter.AdapterServer` 实现 §25 九方法，
     内部跑 Ark Chat Completions + 工具调用。少一层翻译，少一类 bug。
3. **配置**：`[[runtime.agents]]` 多 profile，`[runtime] default` 指定新会话默认 agent；
   无 `[[runtime.agents]]` 时旧的单 `[runtime]` 视为 id=`default` 的一个 profile（零破坏）。
4. **会话事实源仍在 Nini**：`session.agent` 落库，重启按 id 重连，不靠「谁是 default」猜。
5. **Cursor 暂不做**：等有 `cursor-agent` 二进制且确认协议面再评估，不预写代码。

## 后果

- 加一个 agent = 一段配置（外部）或一个 `AgentEngine` 实现（自建），不触碰主链。
- §25 契约需 additive 变更：`sessions.create` 收 `agent?`、`sessions.get` 回 `agent`、新增 `agents.list`。
- 前端需要 agent 选择器（Web 的 `ModelPicker` 旁、手机端 `ModelSheet` 旁）。
- 风险：多进程常驻内存与端口；用懒启动 + 空闲回收兜住。
