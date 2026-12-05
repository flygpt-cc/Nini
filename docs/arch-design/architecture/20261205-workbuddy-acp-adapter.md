# WorkBuddy ACP Adapter 架构设计

- 状态：accepted（2026-12-05 主 agent 确认）
- 日期：2026-12-05
- 上游：用户 C 方案（WorkBuddy 作为完整 agent）；`docs/protocol/contract-v1.md` §25；`packages/nini-adapter`
- 分层模型：`~/.config/opencode/skills/arch-design/references/layering.md`（infrastructure 0 < domain 1 < application 2 < interface 3）

---

## 1. 目标与范围

### 1.1 一句话目标

给 Nini 增加一个 **WorkBuddy ACP 桥接适配器**：以 `packages/nini-adapter` 的 `AdapterServer`
为骨架，把 §25 的 9 个 JSON-RPC 方法翻译成 WorkBuddy `codebuddy` 进程的 **ACP（Agent Client Protocol）**，
使 Nini 五端 UI 能像驱动内置 agent 一样驱动 WorkBuddy agent，而会话、消息、事件、审批全部落回 Nini。

### 1.2 范围

| 维度 | 范围内 | 范围外（v1） |
| --- | --- | --- |
| 接入面 | ACP stdio（主）+ `--serve` HTTP/SSE（备） | `--print` 流式批量模式（v1 之后评估） |
| 会话/消息 | 9 方法全量映射；text/thinking/tool 三类 part | pin（§32）/ rename（§35）；富媒体/图片 part |
| 权限 | `permissions.resolve` ↔ ACP 权限应答/steer | WorkBuddy 内部授权语义重建 |
| 身份 | `authenticate mode=auto` 复用桌面登录态 | 独立登录/OAuth |
| 会话返回 | Nini host 为事实源；bridge 只转发 | 双向同步、冲突合并 |
| 模型 | WorkBuddy 官方模型 + `custom-local:*` 透传 | 模型动态发现/下发表 |

---

## 2. 需求与约束

见 `../requirements/20261205-workbuddy-acp-adapter-requirements.md`。五条硬约束摘要：

1. bridge 只做协议翻译，Nini 业务规则留 host；
2. 两套序号（ACP seq / Nini wire seq）分离；
3. ACP transport 为端口，stdio 与 HTTP 双实现可切换；
4. 不复制会话，Nini 是唯一事实源；
5. 首个交付必须含真实 `codebuddy --acp` 协议验证 spike。

---

## 3. 分层结构

沿用四层：`infrastructure 0 < domain 1 < application 2 < interface 3`。依赖方向只向下；
infra 通过 `implements` 字段实现 domain 端口，不产生向上 `dependsOn` 边（与 skill-mechanism 先例一致）。

| 层 | 模块 | 职责 |
| --- | --- | --- |
| domain | `domain.nini-adapter-contract` | §25 wire 契约（复用 `nini_adapter.protocol` / `nini_protocol`），冻结 |
| domain | `domain.acp-contract` | ACP JSON-RPC 方法与 payload 模式（v1 冻结） |
| domain | `domain.ports.acp-transport` | ACP 传输端口：`call(method,params)` + 通知订阅 |
| domain | `domain.ports.seq-store` | adapter 事件序号持久化端口 |
| domain | `domain.ports.process-supervisor` | WorkBuddy 子进程生命周期端口 |
| domain | `domain.mapping` | Session/Message/Part/事件 双向映射纯函数 |
| domain | `domain.capabilities` | ACP `agentCapabilities` → Nini 能力位投影 |
| application | `app.workbuddy-session` | 9 方法编排：create/get/list/delete/snapshot/prompt/abort |
| application | `app.event-pump` | ACP `session/update` 通知 → Nini `event`（喂 SeqStore） |
| application | `app.permission-relay` | `permissions.resolve` ↔ ACP 权限应答/steer |
| interface | `interface.acp-bridge-main` | CLI 入口：装配依赖，跑 `AdapterServer.run_stdio()` |
| infrastructure | `infra.acp-stdio-transport` | 拉起 `codebuddy --acp`，NDJSON 帧、请求/响应关联 |
| infrastructure | `infra.acp-http-transport` | `codebuddy --serve` + SSE，实现同一端口 |
| infrastructure | `infra.workbuddy-supervisor` | 启动/重启/退避/健康检查 |
| infrastructure | `infra.seq-store` | 复用 `nini_adapter.seq.SeqStore` 落盘 |

---

## 4. 模块与依赖

见 `assets/20261205-workbuddy-acp-adapter.manifest.json`。依赖图语义：

```text
interface.acp-bridge-main
 ├─ app.workbuddy-session ── domain.{nini-adapter-contract, acp-contract, mapping, capabilities,
 │                            ports.acp-transport, ports.process-supervisor}
 ├─ app.event-pump ───────── domain.{nini-adapter-contract, acp-contract, mapping, ports.seq-store}
 └─ app.permission-relay ─── domain.{acp-contract, mapping}

infra.acp-stdio-transport  ─implements→ domain.ports.acp-transport
infra.acp-http-transport   ─implements→ domain.ports.acp-transport
infra.workbuddy-supervisor ─implements→ domain.ports.process-supervisor
infra.seq-store            ─implements→ domain.ports.seq-store
```

- 0 向上依赖；无环；`app.* → infra.*` 为 0 直接边（经 domain 端口倒置）。
- 端口多实现合法（`acp-transport` 1 端口 2 实现），实现期校验按「至少一个实现」判定。

---

## 5. 关键数据流

### 5.1 握手与启动

```text
nini-service ──initialize──▶ interface.acp-bridge-main
                                │ 装配 infra.workbuddy-supervisor 拉起 codebuddy --acp
                                │ 经 infra.acp-stdio-transport 发送 ACP initialize
                                │ 再 authenticate(mode=auto)
                                ▼
nini-service ◀──result{capabilities:{tools:true,pty:false,resume:true}}── 由 domain.capabilities 投影
```

### 5.2 提问与流式事件

```text
nini-service ──prompt──▶ app.workbuddy-session ──ACP session/prompt──▶ codebuddy
                              ▲                                            │
                              │        ACP session/update 通知流           │
                              │◀───────────────────────────────────────────┘
                              │  app.event-pump 逐条映射为 Nini event：
                              │    text delta→part.delta；tool call→tool；end→turn.finished
                              │  经 infra.seq-store 取号，AdapterServer.emit 推送
nini-service ◀────────event{seq:42, type:"part.delta", ...}──────────────┘
```

### 5.3 会话取回（回答用户核心诉求「把会话返回到我」）

```text
messages.list ──▶ ACP session/load ──▶ domain.mapping ──▶ Nini Message[]
                                                  ├─ assistant text  → part.text
                                                  ├─ thinking        → part.thinking
                                                  └─ tool_use/result → part.tool
```

Nini host（`RemoteRuntime`）在每轮提问中已把事件落库，因此会话天然在 Nini；`messages.list`
是「打开历史会话」的只读取回路径，不做增量合并。

---

## 6. 关键决策（ADR 索引）

| ADR | 决策 | 状态 |
| --- | --- | --- |
| 0005 | 用 ACP 作为 WorkBuddy 接入面；bridge 只做协议翻译；双 transport 端口倒置 | accepted |

---

## 7. 风险与未决问题

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| lite build `--acp` 独立进程未响应 initialize（实测退出） | 高 | 交付前先做协议验证 spike；失败则切 `--serve` HTTP/SSE transport，架构已预留 |
| ACP 未公开 payload 细节，`session/update` 字段可能与映射假设不符 | 中 | `domain.acp-contract` 冻结前以真实报文为唯一事实源，映射函数可独立单测 |
| WorkBuddy 登录态/credits 在 headless 子进程不可用 | 中 | `authenticate mode=auto` 复用桌面登录；spike 验证额度与鉴权链路 |
| 官方云模型走私有 API，额度与限流不可控 | 中 | 模型透传不改协议；限流退避由 supervisor 统一处理 |
| ACP 侧会话删除语义不明 | 低 | v1 以「删除仅指 Nini 侧会话记录，WorkBuddy 侧保留」为语义，写入 ADR |

---

## 8. 落地顺序（建议）

1. **Spike**：真实 `codebuddy --acp` 握手 + 一问一答 + 权限应答，产出 ACP 报文基线。
2. `domain.acp-contract` + `domain.mapping` + 单测（fake ACP 报文）。
3. `infra.acp-stdio-transport` + `infra.workbuddy-supervisor`，打通启动/重启。
4. `app.workbuddy-session` 九方法 + `app.event-pump` + `app.permission-relay`。
5. `interface.acp-bridge-main` 接入 `AdapterServer`，用 `RemoteRuntime` 做端到端验收。
6. 可选：`infra.acp-http-transport` 备选实现。
