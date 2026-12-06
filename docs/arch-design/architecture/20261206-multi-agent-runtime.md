# 多 Agent 并存架构（OpenCode / 豆包 / WorkBuddy）

- 状态：proposed · 配置层已实现（`packages/nini-adapter/nini_adapter/config.py`）
- 日期：2026-12-06
- 上游：ADR-0005（ACP 接入面）、ADR-0006（多 agent 决策）、`docs/protocol/contract-v1.md` §25
- 替代：本文件取代 `20261205-workbuddy-acp-adapter.md` 中「单一 workbuddy」的措辞；
  其九方法映射、双 transport 端口倒置、两套 seq 分离**全部保留**

## 1. 两种 agent，一个形状

```text
                    ┌──────────────── nini-service ────────────────┐
  五端 UI ──────────▶│  AgentRegistry（N 个 RemoteRuntime）          │
                    │   session.agent ──▶ 选一个 PinnedRuntime      │
                    └───────┬───────────────────────┬──────────────┘
                            │ §25 stdio/ws          │ §25 stdio/ws
                    ┌───────▼────────┐      ┌───────▼─────────────┐
                    │ ACP bridge     │      │ 自建 agent         │
                    │ §25 ⇄ ACP 翻译 │      │ §25 直接实现       │
                    │ opencode acp   │      │ Ark + 工具循环      │
                    │ codebuddy --acp│      │ (豆包)             │
                    └────────────────┘      └─────────────────────┘
```

host 只认 §25，不认 ACP，也不认 Ark。这决定了两条路径的归属：

| agent | 接入路径 | 理由 |
| --- | --- | --- |
| OpenCode | ACP 桥 | `opencode acp` 已存在且实测可用，翻译层薄 |
| WorkBuddy | ACP 桥 | ADR-0005 原方案，`codebuddy --acp` |
| 豆包 | **自建 §25 adapter** | 无 agent 进程；Ark 只给 Chat Completions，绕 ACP 只是多一层翻译 |
| Cursor | 未定 | 本机无 `cursor-agent`，协议面未证实，不预写 |

## 2. 分层

沿用 `infrastructure 0 < domain 1 < application 2 < interface 3`，只列新增/变更：

| 层 | 模块 | 职责 | 状态 |
| --- | --- | --- | --- |
| domain | `domain.agent-profile` | `AgentSpec`（id/name/transport/cwd/env/timeouts） | ✅ 已实现 |
| domain | `domain.agent-registry` | id → 运行中的 runtime；懒启动、引用计数、空闲回收 | ✅ 已实现（`nini_adapter/registry.py`） |
| application | `app.agent-router` | `session.agent` → registry 选路；未绑定的会话是 404，不回落到 default | ✅ 已实现（`nini_adapter/router.py`，adapter 侧） |
| application | `app.doubao-agent` | §25 九方法 + Ark 流式 + 工具调用 → 事件 | 待实现 |
| infrastructure | `infra.ark-transport` | Ark Chat Completions（OpenAI 兼容，SSE） | 待实现 |
| infrastructure | `infra.acp-stdio-transport` | ADR-0005 原设计 | 待实现 |

`domain.agent-profile` 已落地：`AgentSpec` 继承 `AdapterSpec`，`resolve_agents()` 返回全部 profile，
`default_agent()` 返回新会话默认项，`resolve_spec()` 保持旧语义（返回 default）——旧配置零改动。

## 3. 契约变更（additive，未落地）

```jsonc
// agents.list —— 新增
{"jsonrpc":"2.0","id":1,"method":"agents.list","params":{}}
{"jsonrpc":"2.0","id":1,"result":{"items":[
  {"id":"opencode","name":"OpenCode","transport":"stdio","default":true,"running":true},
  {"id":"doubao","name":"豆包","transport":"stdio","default":false,"running":false}
], "default":"opencode"}}

// sessions.create —— 增加可选 agent
{"method":"sessions.create","params":{"title":"…","cwd":"…","agent":"doubao"}}

// sessions.get / sessions.list —— 回 include agent
{"id":"s1","title":"…","agent":"doubao","…":true}
```

- 老 adapter 不实现 `agents.list` → host 视为单 agent，`agent` 一律回 `null`，行为不变。
- `sessions.create` 只发老字段给老 adapter（能力位 `agents.multi` 不在 `/api/info.capabilities` 就不发）。

## 4. 数据流：并存时的提问

```text
prompt(session=s1, text) ──▶ app.agent-router
                               ├─ 读 session.agent → "doubao"
                               ├─ registry.acquire("doubao")  # 未运行则拉起 + initialize
                               └─▶ RemoteRuntime.prompt(...)
                                      ▲
                                      │ adapter 事件（adapter seq）
                               SeqStore → service bus（wire seq）
                                      │
                              五端 UI ◀┘
```

两套 seq 仍按 ADR-0005 分离；agent 事件进 bus 前的指针帧例外见
`SEQ_SHARED_FRAMES`（`docs/ARCHITECTURE.md` §3.3）。

## 5. 实施顺序

1. ✅ 配置层多 profile（本轮）
2. ✅ `AgentRegistry` + 懒启动/回收（`tests/test_registry.py`）；`AgentRouter` + 会话绑定（`tests/test_router.py`）
3. `sessions` 加 `agent` 列（additive migration）+ 宿主侧接线 `AgentRouter` + `agents.list`
4. 契约落地（§25）+ `/api/info.capabilities` 增 `agents.multi`
5. 自建豆包 agent（Ark）；需要 `ARK_API_KEY` 才能真正验证
6. 前端 agent 选择器（Web + 手机）

## 6. 风险

| 风险 | 缓解 |
| --- | --- |
| 多进程常驻 | 懒启动 + 空闲回收；每个 profile 独立退避 |
| ACP 各厂商方法集差异 | profile 里加 `quirks`（如 `session/load: false`），映射层分支；不污染主链 |
| Ark 未验证真实调用 | 需 `ARK_API_KEY`；先跑一次 `/models` + 一次带工具的 completions |
| 会话绑到已删除的 agent | `sessions.get` 回 `agent` + `running:false`，UI 提示切换，不静默改绑 |
