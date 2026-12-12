# ACP bridge：把 `opencode acp` 这类 agent 当内置 agent 驱动

> 契约：`docs/protocol/contract-v1.md` §25（Runtime Adapter）。
> 实现：`packages/nini-acp-bridge`（Python；stdio 用 stdlib，HTTP 用 `httpx`）。
> 上游：[Agent Client Protocol](https://agentclientprotocol.com)（ACP，`initialize` /
> `session/new` / `session/prompt` / `session/update` / `session/request_permission`）。

Nini 自己的协议是 §25 的 JSON-RPC 2.0（9 个方法）。`opencode acp` 说的是 ACP。
本桥接器是一个 **纯翻译层**：

```
五端 ──REST/WS──▶ nini-service ──§25 JSON-RPC──▶ nini-acp-bridge ──ACP stdio / HTTP──▶ opencode acp / WorkBuddy
                     │ 事件总线（wire seq）              │
                     │                                   └ SeqStore：adapter seq 先落盘再发
                     └ 文件 / PTY / relay / 鉴权 / 审批策略
```

- 会话、消息、事件、审批全部回到 Nini；ACP agent 只负责推理和工具。
- 桥接器不实现 Nini 业务规则（队列、预算、权限策略）；置顶/改名是**桥接器本地元数据**
  （`sessions.json`，agent 不感知），换模型是 ACP 的 `session/set_config_option`。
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

- `--acp-command`：启动 ACP agent 的命令（字符串会按 shell 规则切分）。**必填**，与
  `--acp-http` 二选一；不再有隐式默认值（两个都没给时 `argparse` 报用法错误）。
- `--acp-http URL` / `--acp-connect PATH` / `--acp-header 'K: V'`：走 HTTP/SSE，见 §2.1。
- `--model`：新会话默认模型，透传到 `session/set_config_option`。
- `--state-dir`：`seq.json` 与 `sessions.json`（置顶 / 改名 / 模型等 **UI 元数据**）的落盘目录
  （默认 `~/.nini/acp-bridge`）。**transcript 不落盘**：消息只存在进程内缓存里，见 §3.2。
- `--request-timeout` / `--permission-timeout` / `--abort-timeout`：默认 30s / 120s / 10s。
- `--acp-auth <methodId>`：`initialize` 之后立刻用这个 `authMethods[].id` 调 ACP
  `authenticate`（WorkBuddy 用 `internal`）。**默认不调用** —— 不传时行为与老版本
  （`opencode acp`）逐字节一致。
- `--acp-auth-timeout`：等待 `authenticate` 的秒数，默认 **1800**。浏览器登录可能要
  几十分钟，所以它和 `--request-timeout` 分开；它**不会**拖住 `initialize`（登录在后台
  跑，见 §2.2）。
- `--allow-fs`：是否向 agent 声明并服务 `fs/read_text_file` + `fs/write_text_file`
  （默认关闭；ACP agent 通常用自己的工具读写文件）。
<<<<<<< HEAD
- `--list-remote`：**调试开关，默认关闭**。打开后 `sessions.list` 会额外合并 ACP
  `session/list` 的结果 —— 那是 agent 的**全局历史**（例如本机所有 `opencode` CLI 会话，
  包括 Nini 从未创建过的），这些会话在 Nini 里没有 transcript，点开会是「还没有消息」。
  只在排查「Nini 列表 vs agent 历史」差异时临时使用。
- `--session-db PATH`：**给「历史索引在本地 sqlite、但 ACP 不提供 `session/list`」的 agent**
  （WorkBuddy：`~/.workbuddy/workbuddy.db`）。桥接器只读地读那张 `sessions` 表，把行当成
  `session/list` 行合并，于是 `sessions.remote` / `sessions.adopt` 可用，续聊仍走
  `session/load`。表结构、只读与容错承诺见 §3.5。默认关闭。
=======
- `--list-remote`：**已废弃，保留兼容**。`sessions.list` 现在默认就合并 ACP
  `session/list`（agent 是会话的唯一事实来源），这个开关不再改变任何行为。
>>>>>>> feat/agent-no-local-store
- `--max-restarts` / `--restart-window`：默认 3 次 / 300s，超出后桥接器拒绝重启并报错。

不写 `[[runtime.agents]]` 时也可以临时用环境变量：

```bash
export NINI_RUNTIME=adapter
export NINI_ADAPTER_CMD='nini-acp-bridge --acp-command "opencode acp" --model deepseek-mainland/deepseek-flash'
```

### 2.1 HTTP 传输（streamable HTTP / WorkBuddy）

有些 ACP agent 不是子进程，而是把同一套 JSON-RPC 跑在 HTTP 上。典型是 **WorkBuddy
（CodeBuddy CLI）**：CLI 以 `--acp --serve --acp-transport streamable-http` 启动后，
每个 JSON-RPC 消息都是一次 POST，响应是一条 SSE 流：

```text
POST /api/v1/acp/connect                    （一次性握手）
  → 200 {"connectionId":"...","sessionToken":"..."}

POST /api/v1/acp                            （每个 request / notification 一次）
  headers: content-type: application/json
           accept: application/json, text/event-stream   ← 缺了会 406
           x-codebuddy-request: 1
           acp-connection-id: <connectionId>
           authorization: Bearer <sessionToken>
  → 200 text/event-stream
     :ok
     event: message
     data: {"jsonrpc":"2.0","id":1,"result":{...}}
```

桥接器用 `--acp-http` 而不是 `--acp-command`（两者互斥）：

```toml
# ~/.nini/config.toml
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "workbuddy"
name = "WorkBuddy"
command = [
  "nini-acp-bridge",
  "--acp-http", "http://127.0.0.1:7789",
  "--acp-connect", "/api/v1/acp/connect",
  "--acp-header", "x-codebuddy-request: 1",
  "--name", "WorkBuddy",
  # WorkBuddy 通常自带模型；需要指定时照常透传
  # "--model", "<provider/model>",
]
cwd = "/path/to/project"
```

先按 WorkBuddy 的方式把它的 ACP 服务拉起来（路径以本机安装为准）：

```bash
node "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs" \
  --acp --serve --acp-transport streamable-http \
  --port 7789 --host 127.0.0.1 --auth none
```

参数语义：

- `--acp-http URL`：ACP 服务基地址；桥接器向 `URL + /api/v1/acp`（固定路径）发 POST。
- `--acp-connect PATH`：**可选**。给定时先 POST `URL + PATH` 一次，读 `connectionId` /
  `sessionToken`，之后每个请求自动带 `acp-connection-id` 与 `authorization: Bearer …`。
  服务端不要求握手时省略即可（只发 `--acp-header`）。
- `--acp-header 'K: V'`：**可重复**，按第一个 `:` 切分，名字大小写不敏感；用于
  `x-codebuddy-request: 1` 这类固定头。`accept` 默认就是
  `application/json, text/event-stream`，不要覆盖掉 `text/event-stream`（否则服务端 406）。
- `--request-timeout`：单次 POST 的总预算（连接 + 读完 SSE），默认 30s。长回合建议放大。

行为对照 stdio：

| 方面 | stdio | HTTP |
|---|---|---|
| 启动 | spawn 子进程 | 只建 `httpx.AsyncClient`；`start()` = 可选 connect + `initialize` |
| 关闭 | close stdin → terminate → kill | 只 `aclose()` 客户端，不杀任何进程 |
| 响应 | NDJSON 一行一个帧 | JSON body 或 SSE `event: message` + 多行 `data:`（忽略 `:ok`、支持 `[DONE]`） |
| 通知 | reader 循环分发 | 当前 POST 的 SSE 流里边读边分发，同样交给 `on_notification` |
| 错误 | JSON-RPC error / 进程退出 / 超时 | JSON-RPC error / **非 2xx 带响应体原文** / `AcpTimeout` |

**安全警告：`--auth none` 等于「本机任何进程都能驱动这个 agent 并执行工具」**。只在
`127.0.0.1` 上监听，不要把 `--port` 暴露到局域网/公网；多用户机器上建议改用 WorkBuddy
自己的鉴权方式，或至少用防火墙限制来源。桥接器不做额外认证。

**登录一次**：CodeBuddy CLI 需要先在终端完成一次 `/login`（或等价的登录流程），否则
`session/new` / 第一个 `session/prompt` 会返回认证错误（`-32000 Authentication
required: provider authentication required`），桥接器原样映射成 `adapter_failed` 502 +
原文。桥接器与 stdio 路径一样**不主动登录**（要主动登录用 §2.2 的 `--acp-auth`）。

### 2.2 WorkBuddy / CodeBuddy Code

WorkBuddy 是 CodeBuddy Code 的一种**产品配置**：同一份二进制，只要进程环境里带上 WorkBuddy
的 `product.json`，它就指向 `www.workbuddy.cn`、只认 WorkBuddy 的 authMethods。用本仓库的
wrapper 拉起它（脚本只读文件 + export + `exec`，**不做登录、不发网络请求**）：

```bash
scripts/workbuddy-cli.sh --acp      # == ACC_PRODUCT_CONFIG_V3="$(cat .../cli/product.json)" codebuddy --acp
```

`scripts/workbuddy-cli.sh` 的查找顺序（可用环境变量覆盖）：

| 项 | 顺序 |
|---|---|
| `product.json` | `$WORKBUDDY_PRODUCT_JSON` → `/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/product.json` |
| `codebuddy` | `$WORKBUDDY_CLI` → `PATH` 里的 `codebuddy` → `WorkBuddy.app/.../cli/bin/codebuddy` |
| `WorkBuddy.app` | `$WORKBUDDY_APP`（默认 `/Applications/WorkBuddy.app`） |

找不到 `product.json`（或文件里没有 `productName`）时脚本打印原因并 `exit 1`，**不会**退化成
「悄悄按普通 CodeBuddy 启动」——那种失败看起来才像 WorkBuddy 的登录 bug。

完整配置：

```toml
[[runtime.agents]]
id = "workbuddy"
name = "WorkBuddy"
command = ["/Users/<you>/.nini/cli/bin/nini-acp-bridge",
           "--acp-command", "/path/to/scripts/workbuddy-cli.sh --acp",
           "--acp-auth", "internal",
           "--acp-auth-timeout", "1800"]
cwd = "/Users/<you>/nini"
handshake_timeout = 60
request_timeout = 180
```

握手与登录的真实时序（2026-12-07 实测 `codebuddy` 2.190.0 native + WorkBuddy 产品配置，
见 §8.2）：

```text
initialize   → {"protocolVersion":1, "agentCapabilities":{...},
                "authMethods":[{"id":"iOA"},{"id":"external"},
                               {"id":"internal"},{"id":"selfhosted"}]}
authenticate {methodId:"internal"} →
   (a) 直接 result {"_meta":{"codebuddy.ai/userinfo":{...}}}      # 本机已有可用会话
   (b) 先 notification "_codebuddy.ai/authUrl"
       {"authUrl":"https://www.workbuddy.cn/login?...","provider":"external"}
       然后阻塞到浏览器登录完成（可能几十分钟）
session/new  → sessionId + configOptions（未 authenticate 时实测这里就会 -32000）
session/prompt → 正常返回文本（已 authenticate）
```

桥接器的三件事：

- **`--acp-auth` 必须在 `authMethods` 里**。不在就抛 `auth_required`（错误里带
  `method` 与 `available` 列表），不会静默跳过 —— 静默跳过只会在第一个 prompt 变成一句
  莫名其妙的 `Authentication required`。
- **登录 URL 会转给宿主**：任何 notification 的 params 里出现 `authUrl`（WorkBuddy 用
  `_codebuddy.ai/authUrl`，别的 agent 可能用 `auth/*`）→ 推一个事件，并同时把同一行打到
  stderr（headless 部署只能从日志里看到它）：

  ```json
  {"type":"adapter.auth_required","session":null,
   "data":{"method":"_codebuddy.ai/authUrl","url":"https://www.workbuddy.cn/login?...",
           "provider":"external","auth_method":"internal"}}
  ```

  之后桥接器**继续等** `authenticate` 的响应（预算 = `--acp-auth-timeout`），不重启 agent：
  重启就丢登录态。
- **`initialize` 不等登录**（这是硬要求，不是优化）：`authenticate` 可能要等人去浏览器，
  而宿主的 `handshake_timeout` 是 60s —— 如果 `initialize` 跟着等，agent 直接「起不来」，
  用户连那个登录链接都看不到。所以登录跑在**后台 task** 里：`initialize` 只做
  `supervisor.ensure()` + 记 `auth_methods` + 启动 task，然后立刻返回。同一份实现在真实
  `codebuddy` 2.190.0（未登录、登录永久阻塞）上实测：修复前 `initialize` 25s 内无响应
  （会被 60s 握手超时判死），修复后 **1.00s** 返回；`authUrl` 事件在 1.25s 到达。
  唯一会在 `initialize` 里当场失败的是**配置错误**：`--acp-auth` 指定的 id 不在
  `authMethods` 里。
- **登录失败不会让桥接器崩**：后台 task 捕获失败，记 `log.warning` 并保存原因；失败只体现
  在下一回合（prompt）上，抛 `auth_required`（带 methodId + 可用 id + 已收到的 authUrl）。
- **登录态是进程级的**：ACP 没有持久令牌文件，凭据活在那一个进程里。所以桥接器把
  「已认证」记成 `(supervisor.generation, methodId)` —— `generation` 每成功 spawn 一次
  `+1`（`AcpSupervisor._spawn_locked`）。**agent 崩溃/重启后 generation 变了 → 后台自动
  重新 `authenticate`**；同一进程内不会重复调，也不会因为登录已经失败就每个 RPC 都重试
  （`_auth_failed_generation`：只有 generation 变化、或真的收到 auth 拒绝才再试）。因此
  daemon 重启后的第一个回合可能需要重新登录一次，UI 会收到 `adapter.auth_required`（带 URL）。
- **`Authentication required` 自动补登录一次**：任何 ACP 调用失败且 message 含
  `Authentication required`（或 `data.category=="auth"`）且配了 `--acp-auth`，桥接器先
  等后台登录（上限 120s，内部参数 `auth_retry_wait`）：等到了就重试原请求**一次**；等超时
  就把登录链接报上去，**后台 task 继续等**（用户登完，下一回合直接可用）；登录明确失败才
  抛 `auth_required`。不无限重试。

**限制：工具调用目前不可用（未定位）**。见 §7 最后一条与 §8.2。


### 2.3 OpenCode 默认走 HTTP/SSE（`nini-opencode-http`）

OpenCode 的**默认**接入方式不是本桥接器，而是 opencode 自己的 HTTP/SSE API：
`nini-opencode-http`（同包 console script；2026-12-12 用户决定把它设为 OpenCode 默认）。原因：`opencode acp`
会拉起一个私有 `serve --stdio` 子进程，它有**自己的事件总线**——opencode TUI 里发起的一轮
对话永远到不了 Nini，反之亦然。HTTP adapter 连的是 TUI/桌面端共用的单例
`opencode serve --service`，两边共享同一个会话库和同一条 `GET /api/event`：

```
Nini ──POST /api/session/:id/prompt──▶ opencode service ◀── TUI
     ◀──────── /api/event (SSE) ───────┘
```

| 项 | 说明 |
|---|---|
| 协议形态 | stdio 上仍是 §25 JSON-RPC 2.0（和桥接器一致，daemon 无感）；对 opencode 走 HTTP + SSE |
| 发现方式 | `$XDG_STATE_HOME/opencode/service.json`（默认 `~/.local/state/opencode/service.json`，含 `{url, pid, password}`）；**不自己起服务**，拿不到就直接报错 |
| 鉴权 | HTTP Basic `opencode:<password>` |
| `--model` | `provider/id`，拆成 `{"providerID", "id"}`，只作为 `sessions.create` **没指定 model** 时的默认值；Nini 没有该适配器的模型切换入口 |
| 与 ACP 的区别 | 无 ACP 翻译层、无子进程、无 `--acp-command`；反向方向（TUI → Nini）靠 sqlite 镜像低频跟随，`sessions.delete` 也只删 Nini 侧记录 |

```toml
[[runtime.agents]]
id = "opencode"
name = "OpenCode"
command = ["nini-opencode-http", "--workspace", "/path/to/project",
           "--model", "deepseek-mainland/deepseek-flash"]
cwd = "/path/to/project"
```

`nini agent add opencode --preset opencode [--model a/b]` 与桌面 API 的预设生成的就是
这一形态。本桥接器（`nini-acp-bridge`）保留给 WorkBuddy（§2.2）和自定义 ACP agent
（`nini agent add --command "<agent> --acp"`）。

## 3. 方法映射（§25 → ACP）

| §25 方法 | ACP 调用 | 说明 |
|---|---|---|
| `initialize` | `initialize {protocolVersion:1, clientCapabilities}` | 拉起并初始化 ACP 子进程；返回 `capabilities:{tools:true, pty:false, resume:<loadSession>, turn.events:true, sessions.rename:true, sessions.pin:true, sessions.model:<agent 有 model 配置项>, sessions.remote:<list∧load>, sessions.adopt:<list∧load>}`，附带 `agent` / `auth_methods` / `health`。ACP 的 `authMethods` 不要求桥接器主动登录（`opencode-login` 只是提示）；只有显式给了 `--acp-auth` 才会在**后台**启动 ACP `authenticate`（握手不等登录，§2.2）。 |
| `sessions.create` | `session/new {cwd, mcpServers:[]}`；再 `session/set_config_option {configId:"model", value}` | 会话 id **复用 ACP `sessionId`**；`title` 用参数或 cwd basename；`model` 缺省时读 `configOptions.currentValue`。 |
| `sessions.list` | ACP `session/list` + 本进程新建 + `sessions.json` 的 UI 元数据 | **agent 的会话直接出现在列表里，不需要先 adopt**。按 `updated_at desc, id desc` 分页：`limit`（默认 50，上限 500）+ `before` 游标，返回 `items` / `pinned` / `has_more` / `next_before`。字段以 agent 行为准；`sessions.json` 只覆盖置顶、用户改名（title override）与 model。agent 不再列出、也不是本进程创建的本地行会被**过滤掉**。 |
| `sessions.get` | 本地索引，必要时刷新 `session/list` | 未知 → `-32010 session_not_found`。 |
| `sessions.delete` | **无 ACP 调用** | 只删 Nini 侧记录：写一条本地**墓碑**（`sessions.json` 的 `hidden`）+ 丢掉内存缓存，并推 `session.deleted`。**绝不调用 ACP `session/delete`**——会话是 agent 自己的历史，Nini 侧删除不能把它销毁（ADR-0005）；墓碑让它从 `sessions.list` 消失，之后仍可从 `sessions.remote` 重新 adopt（会自动解除墓碑）。 |
| `sessions.rename` | **无 ACP 调用**（§35） | 改标题。**标题是桥接器本地元数据**（`sessions.json` 的 `title`），agent 侧不感知；只改 `title`，`updated_at`/`pinned_at`/`status` 逐字节不变，真正变化时才推一条 `session.updated`。 |
| `sessions.pin` / `sessions.pinned` | **无 ACP 调用**（§32） | 置顶/取消置顶 + `pinned` 块。**pin 存在 bridge 的 `sessions.json`（`pinned_at`），agent 本身不知道**；首次 pin 的时间胜出（幂等），`pinned_at DESC, updated_at DESC, id DESC`，最多 50 条；`sessions.list` 的 `items` 不含这 50 条。 |
| `sessions.model` | `session/set_config_option {sessionId, configId:"model", value}`（§35.5） | 换已有会话的模型。返回的 `configOptions` 经 `mapping.current_model()` 得到**实际生效**的 model 写回本地行；agent 没有 model 配置项时**不声明**该能力位、调用回 `-32601`（host 侧 `501 model_switch_unsupported`），绝不伪造成功。 |
| `sessions.remote` | `session/list` | **可选扩展**。列 agent 自己的会话（`session/list` 去掉 `sessions.json` 里的 id，**再去掉子代理会话**——见 §3.3），按 `updated_at desc, id desc` 用与 `sessions.list` 相同的游标分页。`cwd` 参数按 workspace 过滤（`realpath` 前缀，无 `cwd` 字段的行不返回）；`include_subagents:true`（默认 false）是调试开关，把子代理会话放回来。仅当 agent 同时声明 `session/list` 与 `loadSession` 时才在握手能力里出现；行形状 `{id,title,cwd,created_at,updated_at,messages?}`。 |
| `sessions.adopt` | `session/list`（校验 id） | **可选扩展**。把 agent 的一个 id 写进 `sessions.json`（`adopted:true`）成为 Nini 会话，id 原样复用；已在索引里 → `already:true` 幂等返回，不重建。见 §3.3。 |
| `messages.list` | **进程内缓存**（首次读时 `session/load`） | 分页：`limit` 默认 200、上限 1000，`before` 接受 1-based 序号或 message id；返回 `items` / `has_more` / `oldest_seq` + 附加的 `history` 标记。未知会话返回**空页**，不报 500。 |
| `snapshot` | **进程内缓存**（首次读时 `session/load`） | 返回会话元数据 + **最新** `limit` 条（默认 200、上限 1000）；未知会话返回合成的空 `Session`，仍带 `last_seq`。 |
| `prompt` | `session/prompt {sessionId, prompt:[{type:"text",text}]}` | **立即返回 user message id**；ACP `session/update` 在后台逐条翻译成 §25 事件。 |
| `abort` | `session/cancel`（通知，不是请求） | 空闲时 `aborted:false` 且不发事件；运行中等待 ACP 回 `stopReason:"cancelled"`，超时则本地取消。 |
| `permissions.resolve` | 应答 `session/request_permission` | `allow/deny` + `scope` → `optionId`：`allow_once` / `allow_always`（`scope=session` 时优先）/ `reject_once`；超时 120s 自动拒绝并回 `{"outcome":{"outcome":"cancelled"}}`。 |

不实现的可选能力仍保持诚实：`sessions.subagents`（ACP 没有子代理）、`prompt.steer` / `delivery`
（桥接器不支持回合中插话）与 `turn.checkpoint` —— 能力位不出现，调用回对应的 501/409
（`subagents_unsupported` / `delivery_unsupported`），不会把它们假装成已支持。

### 3.4 本地会话能力：rename / pin（agent 不感知）

ACP 规范里没有「改标题」和「置顶」，这两件事完全落在桥接器的 `sessions.json`：

- `sessions.rename {id,title}` → 写 `title`（1..200，去首尾空白），返回新 `Session`；
  agent 侧 `session/list` 里的标题保持不变。
- `sessions.pin {id,pinned}` → 写/清 `pinned_at`；`sessions.pinned {limit?}` 与
  `sessions.list.pinned` 返回置顶块（新的在前，最多 50）。
- 两者都**幂等**且**只动自己的字段**：`updated_at` 不变（不会重排列表/让游标失效），
  删除会话时 pin 随行消失。
- 重启后仍在：`sessions.json` 原子落盘（见 §1 的 `--state-dir`）。
- 换模型（`sessions.model`）是唯一真的打到 ACP 的写操作（`session/set_config_option`）；
  opencode 的 `initialize` 不报模型目录，所以桥接器在握手时用一次哨兵
  `session/set_config_option` 探测该方法是否存在：`-32601` = 不支持 → 不声明；
  其它回答（opencode 回 `-32602 session not found`）= 支持 → 声明 `sessions.model`。
  探测不创建、不修改任何会话。

`initialize` 返回的能力位（`capabilities`）因此是：

| 位 | 取值 | 说明 |
|---|---|---|
| `tools` / `pty:false` / `resume` | 固定 / 固定 / `loadSession` | 同前 |
| `turn.events` | `true` | 桥接器自己发 `turn.started` / `turn.finished`（§29），与 agent 无关 |
| `sessions.rename` / `sessions.pin` | `true` | 本地元数据（见上），无条件可用 |
| `sessions.model` | 探测结果 | 只有 agent 真的有 `model` 配置项才 `true` |
| `sessions.remote` / `sessions.adopt` | `(session/list ∨ --session-db) ∧ loadSession` | 同前；列表来源可以是 ACP `session/list` 或本地 sqlite 索引（§3.5） |
| `sessions.subagents` / `turn.checkpoint` | 不出现 | ACP 无子代理；桥接器不发 checkpoint |

`events.replay` 不是 adapter 能力位：桥接器的每条事件都带持久化的 adapter `seq`，
host 的事件总线据此提供 `?since=` 重放（§9 completeness），所以 `/api/info` 的
`events.replay` 与 agent 无关、始终保持。

### 3.1 会话列表分页

`GET` 侧沿用契约 §27 的 page 形状（这里是 §25 `sessions.list` 的结果）：

```json
{"items": [...], "pinned": [], "has_more": true, "next_before": "<opaque>"}
```

- `pinned` 是最多 50 条置顶会话（`pinned_at DESC, updated_at DESC, id DESC`），**不参与
  分页**：`items` 已排除这 50 条（与 core 的 §32 行为一致），因此同一条不会在两端各出现一次。
- 排序是 `updated_at desc, id desc`，所以游标必须同时携带**时间戳和 id**（同一毫秒
  的两条否则会漏或重）。`next_before` 是 `base64url("<updated_at>|<id>")`，与
  `GET /api/sessions` 的编码一致，**客户端必须当成不透明字符串**回传。
- `before` 也接受裸 session id（从该行之后继续）和裸 ISO 时间戳（老客户端的
  `?before=<updated_at>`，同毫秒的行会被跳过而不是重复）。
- 无法识别的 `before` 记一条 warning 并按第一页返回，不报错。

### 3.2 历史按需加载（`session/load`）与内存缓存

ACP 没有「给我整段 transcript」的调用：`session/load` 会把历史**逐条重放**成
`session/update` 通知。**agent 是会话的唯一事实来源**，桥接器不再保留任何 transcript
副本，所以：

1. 第一次读某会话（`messages.list` / `snapshot`）且本进程缓存里没有该会话的消息时，
   若 agent 声明 `loadSession`，调用一次 `session/load {sessionId, cwd, mcpServers:[]}`；
2. 重放期间**不**发 §25 事件（host 通过 `messages.list` / `snapshot` 读，双发会重复渲染），
   而是把每一帧映射成 message / part 写进**进程内缓存**（`TranscriptCache`）；
3. 同会话并发打开只会有一次 load（按 session 的锁），第二次直接读缓存；
4. 之后所有读都走缓存的 keyset 分页：`limit` 默认 200、**上限 1000**，
   `before` 接受 1-based 序号或 message id，只物化这一页；
5. 读结果多带一个 `history` 标记（additive）：

   | 值 | 含义 |
   |---|---|
   | `loaded` | 历史来自 `session/load` 重放（已进缓存；同一进程再读直接命中） |
   | `local` | 本桥接器已有该会话的消息（自己建的会话 / 已经参与过的轮次） |
   | `unsupported` | agent 没声明 `loadSession`：空页 + 该标记，不报 500 |
   | `unknown` | 该 id 既不在本地索引里，也不在 agent 的 `session/list` 里 |
   | `failed` | load 尝试失败（超时 / 进程退出等），空页 + 该标记 |

**不落盘**。缓存上限：**200 个会话（LRU，最久未用的先淘汰）**、每会话 **2000 条消息**、
每会话 **4000 个 part**；超限从最旧的丢，不报错。进程退出即丢。

后果是**重启后第一次打开要回放**：同一个 `--state-dir` 起一个新桥接器，缓存是空的，
第一次 `snapshot` / `messages.list` 会重新 `session/load`（耗时随历史长度线性增长，
实测 3382 条约 1.2s）；再往后同一进程内直接命中缓存。这是「agent 是唯一事实来源」的
直接代价，换来的是没有可能过期、也不会有两份互相打架的 transcript。

重放写入走一个**暂存缓冲**（`TranscriptCache.writer()`）：只有 `session/load` 成功返回
后才整体并入缓存，失败（超时 / 进程退出 / `-32602`）直接丢弃，不会留下半截历史。

老版本的 `<state-dir>/transcripts.db` **不再创建、也不再读取**。升级时留在原地的文件
不会被迁移或删除（不擅自清理用户数据），可以直接忽略。

### 3.3 agent 自己的历史：`sessions.remote` / `sessions.adopt`

`sessions.list` 现在直接包含 agent 自己的会话（agent 是事实来源），所以
`sessions.remote` 不再是「看到它们」的唯一入口，而是保留为**浏览 / 导入**这扇门
（host 用它区分「还没导入」）：

| 方法 | 参数 | 返回 | 语义 |
|---|---|---|---|
| `sessions.remote` | `{limit?,before?,cwd?,scope?,include_subagents?}` | `{items,has_more,next_before}` | `session/list` 减去 `sessions.json` 里的一切（Nini 创建的 + 已 adopt 的）**再减去子代理会话**，`updated_at desc, id desc`，游标与 `sessions.list` 同一套；`scope` 默认 `workspace`（按 `cwd`/桥接器 workspace 过滤），`scope=all` **不做任何目录过滤**；`include_subagents` 默认 `false`，置 `true` 才把子代理会话放回来 |
| `sessions.adopt` | `{id,title?,cwd?}` | `{session,already}` | 把某个 ACP `sessionId` 写进 `sessions.json`（`"adopted": true`），返回 Nini `Session`；id 原样复用 |

能力位：只有 agent 同时声明 ACP `session/list`（**或**给了可读的 `--session-db`，见 §3.5）
和 `loadSession` 时，握手才带 `sessions.remote` / `sessions.adopt`（少了列表来源没法浏览，
少了 load 导入后读不出历史）。否则这两个调用返回 `-32601`，host 的
`/api/info.capabilities` 也不会出现 `agents.history`。

行形状：`{id, title, cwd, created_at, updated_at, messages?}`；`messages` 是 ACP 行里
给了（数字）才原样带出，没有就不出现这个键。

**按 workspace 过滤（默认）**：`scope=workspace`（默认）下比较的是 `realpath` 前缀 ——
行的 cwd 等于 `cwd` 或在其下才返回（macOS 上 `/tmp` 与 `/private/tmp` 视为同一处）；
**没有 `cwd` 字段的行一律不返回**，不会拿桥接器自身的 workspace 去猜。`cwd` 没给时用
桥接器自己的 `--cwd`（workspace）当根；workspace 也没配时不过滤。

`scope=all` 是**唯一**的「不要过滤」表达：`scope_root` 直接为 `None`，`cwd` 被忽略。
之所以要单独一个参数，是因为「没传 cwd」和「明确不限范围」在同一个 `None` 上无法区分——
早先只把 `cwd=None` 当信号，host 传 `?scope=all` 时桥接器读成「没传」，又退回 workspace，
于是 `scope=all` 与默认页完全一样。`scope` 取其它值（或非字符串）→ `-32602`，不静默回退。

agent 的历史是整个机器范围的（例如本机全部 `opencode` 会话），所以默认仍然挡在 workspace
里；host 的 `GET /api/agents/{id}/sessions` 默认传 `scope=workspace` + daemon workspace，
只有显式 `?scope=all` 才真正放开。

**子代理会话默认隐藏**：`opencode` 的全局 `session/list` 把「用户派出去的子任务」也列成
普通会话——本机实测 100 行里有 84 行是子代理（只有 16 行是用户自己开的对话），每行带
`_meta: {"opencode/child-session": {id, parentID, title}}`。这些不是用户开的会话，混在
「agent 的历史」里会把真正的会话挤到第 2 页，所以 `sessions.remote` **默认跳过**它们，
判据（任一命中即视为子代理，故意放宽，防止键名一变就全部漏回来）：

1. `_meta` 里有 `child-session` 或以 `/child-session` 结尾的键（例如 `opencode/child-session`）；
2. 行本身或 `_meta` 里有非空的 `parentID` / `parentId` / `parent_id` / `parent`；
3. `_meta` 里有其他名字含 `parent`、且值非空的键（结构变了、含义没变时的兜底）。

`_meta` 里没有 parent 形态的键（如 `{"foo": 1}`、`{"opencode/model": …}`）的行**照常返回**；
顶层的空父引用（`parentId: ""` / `null`）也不算子代理。开关是**显式**的：
`sessions.remote {include_subagents: true}`（非布尔值 → `-32602`）——排障时能看到全量，
默认行为不变。

过滤只作用于 `sessions.remote` 这一条浏览路径：`sessions.list`（agent 全量列表）与
`sessions.adopt`（按 id 导入，用户已经知道这个 id）**都不过滤**，子代理的 id 依然可以
被 adopt 后正常读历史。

host 侧对应 `GET /api/agents/{id}/sessions`：`scope` 与 `include_subagents` 都按原样往下传
（默认 `scope=workspace`、`include_subagents=false`），排障时加 `?scope=all` /
`?include_subagents=true`。daemon 只把参数转发给**声明接受它**的 runtime（`sessions.remote`
的钩子带同名形参才会传，adapter 代理与 router 也是同一套白名单），旧 agent 拿不到该参数时
仍按自己的默认值回答，不会 500 —— 但也就意味着**旧桥接器上的 `?scope=all` 仍等价于
workspace**（它没有 `scope` 概念），升级桥接器后才会真正放开。

去重只有一条判据 —— **`sessions.json`**：

- 已在索引里（Nini 创建过的、或之前 adopt 过的）→ `already: true`，返回原会话，不重建；
- 不在 `session/list` 里的 id → `-32010 session_not_found`，**不**凭空造一个空会话。

adopt 之后它就是普通 Nini 会话：

1. 出现在 `sessions.list`（它本来就在 agent 的列表里；adopt 之后 `sessions.json` 还记下
   它「已导入」以及置顶 / 改名 / model 这些 UI 元数据，重启后仍在）；
2. 第一次 `messages.list` / `snapshot` 走 §3.2 的冷加载：`session/load` 重放一次、
   进内存缓存，之后按缓存分页；**不**把它塞进「本进程创建」集合
   （那个集合的含义是「没有冷历史可加载」）；
3. 每轮结束 `_finish_turn` 会重写这行，但 `adopted: true` 不会被抹掉；
4. agent 那边删掉它之后，Nini 行仍在，历史读回 `unknown` / 空页 —— 是否
   `sessions.delete` 交给用户；**Nini 侧删除只删自己的记录，不会调用 ACP
   `session/delete`**，所以 agent 的原生历史保持不变（删完还能在 `sessions.remote`
   里重新看到并再次导入）。

### 3.5 `--session-db`：agent 不提供 `session/list`，但索引在 sqlite 里

WorkBuddy（CodeBuddy CLI）是一个反例：它 `initialize` 只报 `loadSession:true`、
**不报 `sessionCapabilities.list`** → `session/list` 直接回 `-32601 Method not found`，
于是老版本桥接器算出 `sessions.remote = false`，host 的
`GET /api/agents/workbuddy/sessions` 只能给 `501 agent_history_unsupported`。可是它把
会话索引放在本地 sqlite（`~/.workbuddy/workbuddy.db`），`session/load` 认 id。
换句话说：**缺的只是「有哪些 id」，不是「能不能读」**。

`--session-db PATH` 补的就是这一块。启动时探测一次（文件存在 + `SELECT id` 成功），
结果存成 `session_db_ok`；`_list_supported()` 变成「ACP 广告 list **或** `session_db_ok`」，
其余判定不动：

```text
sessions.remote = sessions.adopt = (ACP 广告 session/list ∨ session_db_ok) ∧ loadSession
```

期望的表结构（只读这几列，缺列不会崩，只是那几列为空）：

```sql
sessions(id, cwd, title, custom_title, status, created_at, updated_at, deleted_at)
```

- `deleted_at`：`NULL` 与**负数**都算「未删除」（WorkBuddy 新记录写 `NULL`、旧记录写 `-1`，
  两组都是真实会话）；只有 `>= 0` 的真实时间戳是删除。过滤条件是固定 SQL：
  `WHERE deleted_at IS NULL OR deleted_at < 0`。
- `created_at` / `updated_at`：**epoch 毫秒整数**，桥接器转成 ISO-8601 UTC 输出。
- 标题：`coalesce(nullif(custom_title, ''), title)`。
- `cwd`：常为空串（WorkBuddy 的 cloud 会话就是 `''`），空则用桥接器 `--cwd`（workspace）
  兜底 —— 否则默认的 `scope=workspace` 会把它们全过滤掉。
- `status`：agent 自己的状态词（`completed` / `Pending` …）**不透传**，只有
  `error` 映射成 Nini 的 `error`，其它一律 `idle`（一条陈旧 `running` 不能让死会话看着还活着）。

合并与分页：sqlite 行被重新拼成 `session/list` 行的形状，再与真正的 ACP 行做**并集**——
同一个 id 两边都有时 **ACP 字段优先**，sqlite 只补 ACP 缺的字段；排序 / 游标 / `limit`
沿用 `sessions.remote` 现成实现，所以混排分页不重复、不丢行。`sessions.list` 不受影响
（仍然只列 Nini 自己的会话）。

两条承诺：

1. **只读**：连接串是 `file:…?mode=ro`，桥接器只 `SELECT`，永不修改 agent 的索引；
   SQL 是模块常量，请求里的字符串一律不进 SQL。
2. **失败只降级**：文件不存在 / 没有 `sessions` 表 → 探测失败，能力位 `false`、一次
   `warning`、`sessions.remote` 照旧返回 `-32601`；启动后文件被删 / 被锁 → 该次列表返回
   **空页** + 一次 `warning`，**不会**让 `sessions.list` / `sessions.remote` 报 500。

续聊不需要新代码：`sessions.adopt` 本来就走 `session/load`，列表里的 id 直接可用。

> 实测注意（2026-12-08，本机 WorkBuddy）：
>
> * **列表/导入不需要登录**：`--session-db` 的 sqlite 列表与 `sessions.adopt` 全程不碰
>   ACP 登录，也不应该为了验证列表去传 `--acp-auth` —— 传了会让 CLI 拉起一次登录流程，
>   给账号发「本次登录请求来自 CodeBuddy CLI」的通知（本机已踩过）。
> * 未登录时 `session/load` 回 `-32000 Authentication required`（与 §8.2 一致），
>   `messages.list` 因此是 `history:"failed"` + 空页，**不是** 404、也不是桥接器判定错误；
>   不传 `--acp-auth` 时 CLI 不会自己发起登录（实测：无 `[AuthenticationManager] Start login`、
>   无 `authUrl` 通知）。
> * cloud 传输的会话（本机 25 行里 24 行）即使在已登录的 CLI 上也没有本地 transcript，
>   `session/load` 会成功返回但不重放任何 `session/update` —— 列表/导入照常可用，
>   只是「点开没有消息」。这是 WorkBuddy 的数据位置问题，不是桥接器的能力判定问题。
> * 重放路径本身用 `opencode` 实测过（同一段 `session/load` 代码）：一次 load 收到
>   315 条 `session/update`（`user_message_chunk` / `agent_message_chunk` / `tool_call` /
>   `tool_call_update`）。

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

- **进程管理（stdio）**：`AcpSupervisor` 拉起 `acp-command` 并完成 ACP `initialize`；
  子进程退出后指数退避重启（默认 0.25/0.5/1s，最多 3 次/300s），超预算则 `AcpUnavailable`
  并停止重试。一次请求遇到进程退出会自动重启并重试一次。
- **HTTP 传输**：没有子进程；`start()` 只做（可选）connect + `initialize`，`close()` 只关
  httpx 客户端。连接失败映射成 `AcpProcessExited`，仍走上面的有界重启（重连 + 重新
  `initialize`）；HTTP 非 2xx / JSON-RPC error 不触发重启。
- **序号**：桥接器事件 `seq` 由 `SeqStore` 持久化（原子写 JSON），**先落盘再发**；重启续号，
  崩溃最多重复一个号（host 按 seq 去重），绝不跳号。host 的 wire seq 由 service 总线另分配。
- **关闭**：`close stdin → 2s → terminate → 2s → kill`；stderr 保留最近 100 行，用于错误归因。

## 7. 已知限制（v1）

- **只做模型选择**：`configOptions` 里除 `model` 外的选项（effort、mode 等）不映射。
  `sessions.model` 是否声明由握手时的探测结果决定（见 §3.4）；agent 没有 model 配置项时
  换模型是 `-32601` → host `501 model_switch_unsupported`，不会静默改默认模型。
- **rename / pin 是桥接器本地元数据**：存在 `sessions.json`，agent 本身不知道、也读不到；
  换一个桥接器实例/换一台机器就没有这些元数据（会话本身仍在 agent 那边）。
- **附件只透传**：`attachments` 在 Nini `Message` 里以 `file` part 展示，但不会作为 ACP
  `image/resource` 送给 agent；图片输入 v1 不支持。
- **ACP 未暴露的能力不做**：`fork` / `resume` / `close` 未接线（`resume` 能力位按
  `loadSession` 上报，但桥接器不主动 replay 历史）；`session/load` 不用于冷启动取历史。
- **transcript 只存在内存里**：`messages.list` / `snapshot` 读进程内缓存（200 会话 LRU、
  每会话 2000 条消息 / 4000 个 part，见 §3.2），**不落盘**。同一进程内第二次读直接命中；
  桥接器重启后第一次打开要重新 `session/load`（冷加载耗时随历史长度线性增长，
  3 400 条约 1.2 秒），期间该会话的读取会被串行化。
- **`sessions.json` 只记 UI 元数据**：置顶、用户改名（title override）与最近一次生效的
  model；`cwd` / `status` / `updated_at` 不再写入，也不再作为权威（从 agent 行读）。
- **URL / HTTP transport**：已支持 streamable HTTP（`--acp-http`，JSON/SSE）。限制：每个
  JSON-RPC 消息独占一次 POST，**没有长连接多路复用**；SSE 流断开后不自动续传（下一次
  调用重新建流）；agent→client 请求（权限/fs）通过向同一端点再 POST 一个响应帧来回答，
  只有服务端允许「流未结束时接受第二个 POST」时才生效；WorkBuddy 的权限流尚未实测。
- **不主动登录（除非显式要求）**：`authMethods` 非空本身不触发任何登录；需要主动登录时
  才加 `--acp-auth <methodId>`（§2.2），否则按老行为要求事先 `opencode auth login` 或选一个
  已配置好的模型。
- **WorkBuddy 的工具调用会挂住（未定位，2026-12-07）**：对 WorkBuddy 发「跑 `echo
  NINI-WB-OK`」这类会用工具的 prompt，能看到若干 `session_info_update`，然后**既没有
  `tool_call` 也没有权限请求**，prompt 一直不返回（§8.2 是能复现/不能复现的分界）。
  桥接器**没有**为此改协议：不知道它到底在等什么之前，猜着补 `clientCapabilities` 只会把
  真实原因埋掉。排障入口已经留好：未知 notification / 未知 client request 会以
  `log.debug` 各记一次（`--verbose` 打开），用来回答「它到底发了什么我们没认」。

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

### 8.1 HTTP 冒烟（WorkBuddy，2026-12-06 实测）

WorkBuddy CLI 未登录时（`--auth none` 只关 HTTP 鉴权，不代表 CodeBuddy 账号已登录）：

```text
initialize.agentCapabilities = {"promptCapabilities":{"image":true,"embeddedContext":true},
  "mcpCapabilities":{"http":true,"sse":true},"loadSession":true,...}
initialize.authMethods       = iOA / external / internal / selfhosted
session/new.sessionId        = 01a24b77-6fee-7a7f-a072-1c077631f2ef
session/new.configOptions    = mode=default（另有模式选择）
session/prompt.stopReason    = refusal
session/prompt._meta["codebuddy.ai/errorMessage"] =
  {"code":-32000,"message":"Authentication required",
   "data":{"details":"Authentication required. Please use /login command to sign in to your account"}}
```

经桥接器（`--acp-http`）跑同一路径，§25 事件：

```text
message.created           # user
part.updated              # user text
session.updated           # running
turn.started
session.updated           # idle
turn.finished             # reason=error, error="ACP stopReason=refusal"
```

说明：

- `--auth none` 只关掉 **WorkBuddy HTTP 服务自身**的鉴权；CodeBuddy 账号仍需在 CLI 里
  `/login` 一次。未登录时 `session/new` 仍可能成功，但第一个 `session/prompt` 会以
  `stopReason:"refusal"` 结束，详细原因在结果的 `_meta["codebuddy.ai/errorMessage"]` 里
  （桥接器的 `turn.finished.error` 只带 `ACP stopReason=refusal`，完整原文见这里）。
- 同一个 WorkBuddy 进程在出现一次 refusal 后，后续 `session/new` 也可能直接返回
  `-32000 Authentication required`，重启 WorkBuddy 服务可恢复 —— 这是 WorkBuddy 侧状态，
  不是桥接器缓存。
- `initialize` 结果里没有 `agentInfo`（桥接器的 `initialize.agent` 因此是 `{}`），
  Nini 侧显示的 agent 名称用 `--name` 指定。

### 8.2 stdio 冒烟 + 登录 + 工具调用排查（2026-12-07，`codebuddy` 2.190.0 native）

环境：macOS，`/Applications/WorkBuddy.app` 带 `cli/product.json`
（`productName=WorkBuddy`、`endpoint=https://www.workbuddy.cn`），
`~/.local/bin/codebuddy` → native 2.190.0；**本机未完成 WorkBuddy 登录**。
探针：`AcpTransport` 直接说 ACP（不经过桥接器），`clientCapabilities.terminal=false`、
`fs=false`，每步 40–90s 预算。

```text
initialize  → authMethods = ["iOA","external","internal","selfhosted"]
              agentCapabilities = {"promptCapabilities":{"image":true,"embeddedContext":true},
                "mcpCapabilities":{"http":true,"sse":true},"loadSession":true,
                "delegateToolsSupport":true,"multitaskSupport":true,
                "mainAgentSupport":false,"toolModeSupport":false,"codeModeSupport":false,
                "metaPromptSupport":true}
authenticate {methodId:"internal"}
   → 0.9s 后 notification "_codebuddy.ai/authUrl"
     {"authUrl":"https://www.workbuddy.cn/login?platform=workbuddy&state=<uuid>&version=2.190.0",
      "provider":"external"}          ← 注意 provider 是 external，不是请求里的 internal
   → 之后一直阻塞（40s 内没有 result）：等人在浏览器里登录
session/new（同一进程、authenticate 还在等）→ -32000 "Authentication required"
session/new（全新进程、不做 authenticate）  → -32000 {"category":"auth"}
```

能确定的：

- authUrl 通知就在 `params.authUrl` 顶层（不是嵌套层），`provider` 字段**不等于**请求的
  `methodId`（请求 internal，回 external），所以两个都要透出。
- 这个版本/状态下 **`session/new` 也需要登录**（用户报告里 session/new 能成功、只有 prompt
  报错；两种都见过 —— 所以桥接器在 `session/new` 上也走「auth 错误 → 补登录 → 重试一次」）。
- 登录 URL 是**一次性 state**（每进程新 UUID），重启后旧的 URL 无效。

**没看到的（所以「工具调用挂住」仍未定位）**：本机没有登录态，`authenticate` 只能停在
「等浏览器」，prompt 根本跑不到模型回合，因此**无法**复现工具调用那一段；探针里
`tool_call` 0 条、`session/request_permission` 0 条（因为连 prompt 都没发出去）。
能拿到的旁证只有 CLI 自己的声明：

```text
--permission-mode <mode>   choices: acceptEdits, bypassPermissions, default, plan, dontAsk, auto
--agent                    "Headless tool use must be pre-authorized (for example with -y)"
agentCapabilities.toolModeSupport = false
```

也就是说 WorkBuddy 很可能要求「工具使用提前授权」（`--permission-mode` / `-y`），而我们
不知道它在 ACP 模式下是**改走 `session/request_permission`（该冒出来却没冒）**，还是**干脆
在客户端能力不足（`terminal:false`/`fs:false`）时卡在内部等待**。两者对应的修法完全不同，
所以在协议上**不做猜测性修改**；下一步应当先在一台**已登录**的机器上带 `--verbose` 跑同一
条 prompt，看 stderr 的 `unhandled ACP notification/request` 诊断行里有没有东西。

复现命令（只读，不登录）：

```bash
scripts/workbuddy-cli.sh --acp        # 然后按 §8 的探针脚本 initialize → session/new
```

### 8.3 `initialize` 不被登录阻塞（A/B 实测，2026-12-07）

同一台机器、同一个 `scripts/workbuddy-cli.sh --acp`（真实 `codebuddy` 2.190.0，**未登录**，
`authenticate internal` 会永久阻塞等浏览器），`--acp-auth internal --acp-auth-timeout 600`，
从写入 `initialize` 帧到收到 result 的墙钟时间：

```text
修复前（1d0ef14，`authenticate` 在 `_ensure_agent` 里被 await）：
  initialize  25s 内无响应  → 宿主持有 handshake_timeout=60 时会被判「握手失败」，agent 起不来
  1.05s 时 authUrl 事件已经发出（但宿主永远收不到 initialize 的回包）

修复后（fix/acp-auth-nonblocking，登录在后台 task）：
  initialize  1.00s 返回（含 auth_methods，health.ready=true）
  1.24s  stderr: ACP agent requires a browser login: https://www.workbuddy.cn/login?...&state=<uuid>
  1.25s  event adapter.auth_required {url, provider:"external", auth_method:"internal"}
  之后 bridge 正常服务其它方法；浏览器登完，下一回合直接可用（不重启 agent）

假 agent 方向（`--auth-url --auth-block`，登录永不返回）：
  initialize  0.15s 返回
```

`initialize` 里唯一仍会当场失败的登录相关情况是**配置错误**：`--acp-auth` 的 id 不在
`authMethods` 里（此时立刻 `auth_required`，并列出可用 id）。

## 9. 测试

```bash
.venv/bin/python -m pytest packages/nini-acp-bridge/tests -q
.venv/bin/python -m pytest packages/nini-adapter/tests -q
.venv/bin/ruff check . && .venv/bin/ruff format --check .
```

`tests/fake_agent.py` 是一个确定性的假 ACP agent（normal / cancel / permission / fail /
silent / exit 六种模式，另加 `--own-sessions N` 伪造 agent 自有历史、`--history N`
伪造一个 N 条消息的历史会话、`--no-load` 模拟不支持 `loadSession`、`--advertise-auth` /
`--require-auth` / `--auth-url` / `--auth-block` / `--auth-fail` / `--reject-prompts N` /
`--record-calls` 复刻 WorkBuddy 的登录行为），覆盖：
握手、`set_config_option` 断言、流式事件顺序与收尾、abort、权限允许/拒绝/超时、
ACP 错误映射（-32000 → `adapter_failed` 带原文）、transport 超时/进程退出、
supervisor 崩溃重启与重启预算；以及：
`sessions.list` 含 agent 全部会话 / 游标分页、损坏 `sessions.json` 回退空索引（只丢 UI 元数据）；
500 条历史只 `session/load` 一次、`limit`/`before` 翻页、`snapshot` 最新一页、
重启后不重载、`--no-load` 返回空页 + `history:"unsupported"`。

`tests/test_acp_auth.py` 专门钉 WorkBuddy 的登录契约（`--acp-auth` 默认不调用 / 顺序
`initialize → authenticate → session/new` / 方法不存在时不发 authenticate 而是
`auth_required` 且列出可用 id / authenticate 报错只体现在下一回合 / `authUrl` 通知转成
`adapter.auth_required` 事件 + stderr 行 / `Authentication required` 只自动补登录并重试一次 /
未知通知只记一行日志 / 进程重启后重新 authenticate / **`initialize` 不被阻塞登录拖住**
（永不返回的登录：2s 内返回且含 `auth_methods`、随后仍收到 authUrl 事件、shutdown 取消
后台 task）/ 后台登录成功后 prompt 正常 / 后台登录失败 → prompt 报 `auth_required` 且
`authenticate` ≤2 次）。

`tests/test_session_caps.py` 覆盖 §32/§35/§35.5 的本地能力：换模型真的发
`session/set_config_option{configId:"model"}` 并回写实际生效值；agent 没有 model 配置项时
不声明 `sessions.model` 且调用回 `-32601`；pin 新的在前、上限 50、重启仍在、删除会话后消失；
rename 持久化且不动 `updated_at`；以及逐条断言握手能力位矩阵（含 `turn.events`、
不出现的 `sessions.subagents` / `turn.checkpoint`）。`--no-model-config` 是给假 agent 的新开关。


HTTP 传输用 `tests/test_http_transport.py` 里 stdlib `http.server` + 线程起的假 ACP
服务（`/api/v1/acp/connect` + `/api/v1/acp`，SSE 按 chunk 分片写），断言：
connect 只调用一次、后续每个请求都带 `acp-connection-id` + Bearer、`initialize` /
`session/new` / `session/prompt` 走通、`session/update` 通知进到 bridge、
406/500/超时错误映射、并发请求 id 不串、以及 bridge 端到端
（`initialize → sessions.create → prompt → turn.finished`）。`tests/test_http_cli.py`
覆盖 `--acp-command` / `--acp-http` 互斥、缺省用法错误、`--acp-header` 解析。
测试不启动真实 `opencode` / WorkBuddy（CI 无登录态）。

## 10. 真实 `session/load` 的行为（2026-12-06 实测 `opencode v2.2.5`）

探测脚本：`initialize → session/list → session/load {sessionId, cwd}`（**cwd 必须与
该会话的 cwd 一致**，否则 `-32602 does not belong to cwd`）。

```
agentCapabilities.loadSession = true
session/list                  → 100 行 {"sessionId","cwd","title","updatedAt"}
session/load 结果              → {"configOptions": [...]}     # 和 session/new 同形，无 history 字段
session/load 期间的通知        → 168 条 session/update 在 result 之前到达；
                                 1 条 available_commands_update 在 result 之后（尾部噪声）
重放种类                       → user_message_chunk / agent_message_chunk / agent_thought_chunk /
                                 tool_call / tool_call_update / available_commands_update
顺序                           → 严格按时间线：user → assistant → tool_call → tool_call_update → …
耗时                           → 168 帧 ≈ 0.66s（本地 session，164 帧工具调用）
```

结论：历史**只**通过 `session/update` 重放，result 里没有 history；重放在 result 之前
基本完成（尾部可能跟一条 `available_commands_update`，与历史无关）。所以桥接器以
**`session/load` 的 result 作为「重放结束」标记**，重放期间收到的帧直接落库，
对 result 之后迟到的历史帧不补偿（opencode 实测只迟到一条可忽略的 commands 通知）。

同一台机器上通过桥接器实测「首次打开 → 翻页 → 重启再打开」（旧版把 transcript 落进
`transcripts.db`；现在只进内存，同样的「首次打开」耗时就是下面的 session/load 列）：

```
 会话（本机 opencode 历史）        消息数   首次打开（session/load + 落库）   库大小
 隔离 ACP 自有会话                   74           461 ms                  ~0.5 MB/8 会话合计
 Nini 远程控制三端架构             3382          1214 ms
 更新最新代码                      1207           487 ms
 一键发布脚本 / 其它小会话           2–98         11–34 ms
合计 4897 条消息 → 旧版落盘约 30.5 MB（≈6.5 KB/条，大头是工具输出原文）
旧版重启后：1 ms 读出同一页，session/load 调用次数 = 0
新版重启后：缓存已丢，第一次打开重新 session/load；同一进程内再读才是 0 次
```
