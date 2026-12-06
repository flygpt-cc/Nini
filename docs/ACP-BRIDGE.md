# ACP bridge：把 `opencode acp` 这类 agent 当内置 agent 驱动

> 契约：`docs/protocol/contract-v1.md` §25（Runtime Adapter）。
> 实现：`packages/nini-acp-bridge`（Python，stdlib only）。
> 上游：[Agent Client Protocol](https://agentclientprotocol.com)（ACP，`initialize` /
> `session/new` / `session/prompt` / `session/update` / `session/request_permission`）。

Nini 自己的协议是 §25 的 JSON-RPC 2.0（9 个方法）。`opencode acp` 说的是 ACP。
本桥接器是一个 **纯翻译层**：

```
五端 ──REST/WS──▶ nini-service ──§25 JSON-RPC──▶ nini-acp-bridge ──ACP stdio──▶ opencode acp
                     │ 事件总线（wire seq）              │
                     │                                   └ SeqStore：adapter seq 先落盘再发
                     └ 文件 / PTY / relay / 鉴权 / 审批策略
```

- 会话、消息、事件、审批全部回到 Nini；ACP agent 只负责推理和工具。
- 桥接器不实现 Nini 业务规则（队列、预算、置顶、改名），也不改协议事件枚举。
- 两个方向都是换行分隔的 JSON-RPC 2.0；桥接器的 stdout 只放 §25 帧，ACP 子进程的
  stdout 是私有管道，日志一律走 stderr。

## 1. 前置条件

1. 本机有可用的 ACP agent，例如 `opencode`（`opencode acp` 走 stdio）。
2. agent 已登录，或配置了无需额外认证的模型：
   ```bash
   opencode auth login
   opencode models | head            # 找一个 provider/model
   ```
3. 用 `--model`（或 `sessions.create.model`）显式选一个模型。ACP 的
   `session/set_config_option {configId:"model"}` 就是这一步；不选时 agent 可能报
   `-32000 Authentication required: provider authentication required`，桥接器会把它
   原样映射成 `adapter_failed`（502）+ 原文。

## 2. 配置

装好 workspace 后（`uv sync`）桥接器有 console script `nini-acp-bridge`，也可以
`uv run python -m nini_acp_bridge`。

**用 CLI 装出来的机器**（`curl .../install.sh | bash`、`pipx install nini`、
`uv tool install nini`）不需要额外操作：`nini-cli` 依赖 `nini-acp-bridge`，所以
`~/.nini/cli/bin/nini-acp-bridge` 一定被装上，下文的 `[[runtime.agents]]` 可以直接
写 `command = ["nini-acp-bridge", ...]`。PATH 里没有它时用绝对路径
`~/.nini/cli/bin/nini-acp-bridge`（`install.sh` 只把 `nini` 链接进 `~/.local/bin`）：

```bash
~/.nini/cli/bin/nini-acp-bridge --help      # 装好即可执行
```

```toml
# ~/.nini/config.toml
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "opencode"
name = "OpenCode"
command = [
  "nini-acp-bridge",
  "--acp-command", "opencode acp",
  "--model", "deepseek-mainland/deepseek-flash",
]
cwd = "/path/to/project"          # 新会话默认 cwd（也会成为 title）
```

- `--acp-command`：启动 ACP agent 的命令（默认 `opencode acp`，字符串会按 shell 规则切分）。
- `--model`：新会话默认模型，透传到 `session/set_config_option`。
- `--state-dir`：`seq.json` 与 `sessions.json`（本地会话索引）落盘目录（默认 `~/.nini/acp-bridge`）。
- `--request-timeout` / `--permission-timeout` / `--abort-timeout`：默认 30s / 120s / 10s。
- `--allow-fs`：是否向 agent 声明并服务 `fs/read_text_file` + `fs/write_text_file`
  （默认关闭；ACP agent 通常用自己的工具读写文件）。
- `--list-remote`：**调试开关，默认关闭**。打开后 `sessions.list` 会额外合并 ACP
  `session/list` 的结果 —— 那是 agent 的**全局历史**（例如本机所有 `opencode` CLI 会话，
  包括 Nini 从未创建过的），这些会话在 Nini 里没有 transcript，点开会是「还没有消息」。
  只在排查「Nini 列表 vs agent 历史」差异时临时使用。
- `--max-restarts` / `--restart-window`：默认 3 次 / 300s，超出后桥接器拒绝重启并报错。

不写 `[[runtime.agents]]` 时也可以临时用环境变量：

```bash
export NINI_RUNTIME=adapter
export NINI_ADAPTER_CMD='nini-acp-bridge --acp-command "opencode acp" --model deepseek-mainland/deepseek-flash'
```

## 3. 方法映射（§25 → ACP）

| §25 方法 | ACP 调用 | 说明 |
|---|---|---|
| `initialize` | `initialize {protocolVersion:1, clientCapabilities}` | 拉起并初始化 ACP 子进程；返回 `capabilities:{tools:true,pty:false,resume:<loadSession>}`，附带 `agent` / `auth_methods` / `health`。ACP 的 `authMethods` 不要求桥接器主动登录（`opencode-login` 只是提示）。 |
| `sessions.create` | `session/new {cwd, mcpServers:[]}`；再 `session/set_config_option {configId:"model", value}` | 会话 id **复用 ACP `sessionId`**；`title` 用参数或 cwd basename；`model` 缺省时读 `configOptions.currentValue`。 |
| `sessions.list` | 桥接器本地索引（`sessions.json`） | **只列通过 Nini 创建的会话**，按 `updated_at` 倒序；不合并 ACP `session/list`（那是 agent 的全局历史，会用「空消息」会话污染列表），仅 `--list-remote` 调试时合并。索引持久化在 `--state-dir`，重启后列表不丢（上限 500，按 `updated_at` 淘汰）。 |
| `sessions.get` | 本地索引，必要时刷新 `session/list` | 未知 → `-32010 session_not_found`。 |
| `sessions.delete` | `session/delete`（能力位存在时） | 删除后清本地索引并推 `session.deleted`；ACP 拒绝删除时仍删本地（幂等）。 |
| `messages.list` | 本地 transcript | 未知会话返回**空页**，不报 500；`before` 接受 1-based 序号或 message id。 |
| `snapshot` | 本地 transcript | 未知会话返回合成的空 `Session` + `messages:[]`，仍带 `last_seq`。 |
| `prompt` | `session/prompt {sessionId, prompt:[{type:"text",text}]}` | **立即返回 user message id**；ACP `session/update` 在后台逐条翻译成 §25 事件。 |
| `abort` | `session/cancel`（通知，不是请求） | 空闲时 `aborted:false` 且不发事件；运行中等待 ACP 回 `stopReason:"cancelled"`，超时则本地取消。 |
| `permissions.resolve` | 应答 `session/request_permission` | `allow/deny` + `scope` → `optionId`：`allow_once` / `allow_always`（`scope=session` 时优先）/ `reject_once`；超时 120s 自动拒绝并回 `{"outcome":{"outcome":"cancelled"}}`。 |

不实现的可选 §32/§35 扩展：`sessions.pin` / `sessions.rename` —— 桥接器不覆盖对应
hook，所以能力位不出现，调用返回 `-32601`，host 侧 UI 不会显示这些操作。

## 4. 事件映射（ACP `session/update` → §25 event）

ACP 通知形如 `session/update {sessionId, update:{sessionUpdate:…}}`（也兼容拍平形状）。
每帧先由桥接器 `SeqStore` 取号、落盘、再发给 host。

| ACP `sessionUpdate` | §25 事件 | 说明 |
|---|---|---|
| `agent_message_chunk` | `part.delta`（text part） | 首个 chunk 前先发 `message.created` + `part.updated`；`messageId` 复用。 |
| `agent_thought_chunk` | `part.delta`（reasoning part） | 用已有的 `reasoning` part 类型，**不发明新事件类型**。 |
| `tool_call` | `part.updated` + `tool.call` | `tool` 取 `title`/`kind`，`input` 取 `rawInput`；`status` 进 `part.state.status`。 |
| `tool_call_update` | `part.updated`；`completed`/`failed` 时再发 `tool.result` | `output` 取 `content`（文本块拼成字符串），带 `duration_ms`。 |
| `plan` | `part.updated`（text part 的 Markdown checklist） | ACP 没有对应 event，落成普通文本 part。 |
| `usage_update` | 忽略 | 用量以 `session/prompt` 返回的 `usage` 为准。 |
| `user_message_chunk` | 忽略 | 用户消息由桥接器在 `prompt` 时自己发。 |
| `available_commands_update` | 忽略 | v1 不展示命令面板。 |

`session/prompt` 返回后收尾（顺序固定）：

1. 每个 assistant 消息的最终 `part.updated`；
2. `message.completed {message_id, usage}`；
3. `session.updated`（`running → idle`）；
4. `turn.finished {message_id:<user message>, reason, duration_ms, steps}` —— **一轮的最后一帧**。

`stopReason` → `turn.finished.reason`：`end_turn → completed`，`cancelled/canceled → aborted`，
其余（`max_tokens` / `max_turn_requests` / `refusal` / 未知）→ `error`，并把原因写进 `error` 字段。

ACP 请求失败：`session/new` / `set_config_option` 这类同步调用直接映射成
`-32012 adapter_failed`，`error.data` 带 `acp_method` / `acp_code` / `acp_message`（以及
stderr 尾巴）；`session/prompt` 属于后台轮次，失败落成 `error` 事件 + `turn.finished(reason=error)`。

## 5. 权限（审批）

ACP agent 通过 **agent→client 请求** `session/request_permission` 要审批：

1. 桥接器分配 Nini request id（`perm_*`），推 `permission.requested`：
   `request={id, session, message_id, tool, title, payload:{toolCall, options}, scope_options:["once","turn","session"]}`；
2. 用户在任一端点允许/拒绝 → `permissions.resolve` 唤醒挂起的请求；
3. 桥接器按 `decision + scope` 选择 ACP `optionId`，回
   `{"outcome":{"outcome":"selected","optionId":…}}`，同时推 `permission.resolved`；
4. 120s 无应答 → 回 `cancelled`，推 `permission.resolved {decision:"deny", by:"system", reason:"timeout"}`。

重复决策幂等：已解决的 request 再 resolve 返回既存结果；请求已超时/桥接器重启则返回
`{ok:true, noop:true}`，不会把迟到的点击变成 404。

`fs/read_text_file` / `fs/write_text_file`：默认**不声明**（`clientCapabilities.fs.*=false`），
agent 不应调用；打开 `--allow-fs` 后才声明并实现，仍可被 ACP agent 按需调用。

## 6. 可靠性与序号

- **进程管理**：`AcpSupervisor` 拉起 `acp-command` 并完成 ACP `initialize`；子进程退出后
  指数退避重启（默认 0.25/0.5/1s，最多 3 次/300s），超预算则 `AcpUnavailable` 并停止重试。
  一次请求遇到进程退出会自动重启并重试一次。
- **序号**：桥接器事件 `seq` 由 `SeqStore` 持久化（原子写 JSON），**先落盘再发**；重启续号，
  崩溃最多重复一个号（host 按 seq 去重），绝不跳号。host 的 wire seq 由 service 总线另分配。
- **关闭**：`close stdin → 2s → terminate → 2s → kill`；stderr 保留最近 100 行，用于错误归因。

## 7. 已知限制（v1）

- **只做模型选择**：`configOptions` 里除 `model` 外的选项（effort、mode 等）不映射。
- **附件只透传**：`attachments` 在 Nini `Message` 里以 `file` part 展示，但不会作为 ACP
  `image/resource` 送给 agent；图片输入 v1 不支持。
- **ACP 未暴露的能力不做**：`fork` / `resume` / `close` 未接线（`resume` 能力位按
  `loadSession` 上报，但桥接器不主动 replay 历史）；`session/load` 不用于冷启动取历史。
- **transcript 在桥接器进程内**：`messages.list` / `snapshot` 只覆盖桥接器本进程见过的消息
  （LRU 500 会话，每会话最多 500 条）。桥接器重启后历史以 Nini host 已落库的事件为准；
  桥接器只补空快照，不向 ACP 回放。
- **会话索引持久化、transcript 不持久化**：`sessions.json` 只记元数据
  （`id/title/cwd/created_at/updated_at`），所以重启后 `sessions.list` 仍能列出 Nini 建过的会话，
  但 `messages.list` / `snapshot` 仍是空，直到该会话产生新消息。
- **URL / HTTP transport**：只有 stdio；ACP 的 HTTP/SSE 形式未实现。
- **不主动登录**：`authMethods` 非空也不会触发 OAuth；需要事先 `opencode auth login` 或
  选一个已配置好的模型。
- **单 host**：与 §25 适配器一致，一条 stdio 管道同一时间服务一个 host。
- **不缓存无界**：本地 transcript / 会话索引都有上限；超出后丢最旧的消息/会话。

## 8. 手工冒烟（真实 `opencode acp`，不进 CI）

```bash
cd <repo>
.venv/bin/python - <<'PY'
import asyncio, json
from nini_acp_bridge.transport import AcpTransport

async def main():
    t = AcpTransport(["opencode", "acp"], request_timeout=90)
    updates = []
    async def note(method, params):
        if method == "session/update":
            updates.append((params.get("update") or params).get("sessionUpdate"))
    t.on_notification = note
    await t.start()
    try:
        print(await t.request("initialize", {"protocolVersion": 1,
              "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}}))
        new = await t.request("session/new", {"cwd": ".", "mcpServers": []})
        sid = new["sessionId"]
        await t.request("session/set_config_option",
                        {"sessionId": sid, "configId": "model", "value": "deepseek-mainland/deepseek-flash"})
        res = await t.request("session/prompt",
                              {"sessionId": sid, "prompt": [{"type": "text", "text": "Say ok"}]})
        print("stopReason:", res.get("stopReason"), "| usage:", res.get("usage"))
        print("updates:", updates)
    finally:
        await t.close()

asyncio.run(main())
PY
```

2026-12-06 用 `opencode v2.2.5` 实测：

```
initialize.agentInfo = {"name": "OpenCode", "version": "2.2.5"}
session/new.sessionId = ses_db5f9e67affenfEksnQKKd4D3T
set_config_option.model = ['deepseek-mainland/deepseek-flash']
session/prompt.stopReason = end_turn
session/prompt.usage = {"inputTokens": 4262, "outputTokens": 2, "totalTokens": 20008, "cachedReadTokens": 15744}
session/update types = ['available_commands_update', 'agent_message_chunk', 'usage_update']
```

同一台机器上把 **桥接器本身** 当 §25 adapter 跑（`python -m nini_acp_bridge --model …`），
`initialize → sessions.create → prompt "Say ok"` 得到的 §25 事件序列：

```
session.created
message.created           # user
part.updated              # user text
session.updated           # running
turn.started
message.created           # assistant
part.updated              # text part
part.delta                # "ok"
part.updated              # final text part
message.completed         # usage
session.updated           # idle
turn.finished             # reason=completed, steps=1
```

## 9. 测试

```bash
.venv/bin/python -m pytest packages/nini-acp-bridge/tests -q
.venv/bin/python -m pytest packages/nini-adapter/tests -q
.venv/bin/ruff check . && .venv/bin/ruff format --check .
```

`tests/fake_agent.py` 是一个确定性的假 ACP agent（normal / cancel / permission / fail /
silent / exit 六种模式），覆盖：握手、`set_config_option` 断言、流式事件顺序与收尾、
abort、权限允许/拒绝/超时、ACP 错误映射（-32000 → `adapter_failed` 带原文）、transport
超时/进程退出、supervisor 崩溃重启与重启预算。测试不启动真实 `opencode`（CI 无登录态）。
