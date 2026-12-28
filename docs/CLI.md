# CLI 与各端能力矩阵

- 状态：现行（对应 ADR-0003「桌面端与 CLI 功能对等」）
- 日期：2026-12-15
- 依据：代码实测（`apps/nini-cli`、`apps/web`、`apps/mobile`、`apps/desktop`、`apps/nini-service`、`packages/nini-core`）

本文件登记每一项**能力**在各端是否存在可达路径。ADR-0003 的要求是「能力对等、交互不同」：
任何能力都必须有 CLI 可达路径与桌面端可达路径，不允许只存在于 GUI。

图例：

- ✅ 已实现，下面注明了入口。
- ⚠️ 部分实现，注明了缺什么。
- `TODO(N24)` 尚未实现，不是「规划中已交付」，不要当成已支持。

## 能力矩阵

| 能力 | CLI 命令 | 桌面入口（Tauri 2） | Web 控制台 | 移动端（RN） |
| --- | --- | --- | --- | --- |
| 会话 / 流式 | ✅ `nini ls` / `new` / `run` / `attach`；`run --json` 输出 NDJSON；需要服务时自动启动（`auto_start`，见下） | ✅ 会话列表 + 对话面板（内嵌 web） | ✅ `SessionList` + `ChatView`（WS 事件流） | ✅ `SessionsScreen` + `ChatScreen`（WS 事件流） |
| 全文搜索（`GET /api/search`） | ✅ `nini search "<关键词>" [--limit N] [--cursor C] [--json]`（服务端索引，**不**自动启动 daemon） | ✅ 内嵌 web 的「联网搜索全部」（与 Web 同一条路径） | ✅ `SessionLocalSearch`：本地子集 + 「联网搜索全部」走 `/api/search` | ⚠️ 仅本地搜索（`apps/mobile` 无 `/api/search` 调用） |
| 中途投递（`queue` / `steer` / `break`，契约 §36） | ✅ 运行中 `Enter` = 插话、`ctrl+x Enter` = 强制排队、`Esc`（有文本）= 打断、`↑`（空输入）取回待投递消息；芯片五态见下 | ✅ 内嵌 web 的 `Composer`：`Enter` 插话、`ctrl+Enter` 排队、`Stop`（有文本）打断、芯片切换 / 撤回 | ✅ `Composer`：`Enter` 插话、`ctrl+Enter` 排队、`Stop` 打断、`SteerChip` 切换 / 撤回 | ✅ 点发送（有草稿）插话、长按发送排队、`Stop`（有文本）打断、`SteerChip` 切换 / 撤回 |
| 审批 | ✅ `run` / `attach` 交互式 allow/deny，以及 `a`/`t`/`A` 三种批量授权（契约 §23）；`--yes` 全放行、`--no-input` 全拒绝 | ✅ `PermissionModal` + `notification` 横幅 | ✅ `PermissionModal`（`permission.requested` → 决策） | ✅ `PermissionBar` |
| 开放 Skill 工程 / AGENTS.md | ✅ `nini skill list/validate/new`（`init` 同义）、`nini agents init/validate`（本地工程工具链，不走 daemon/网络，见「开放 Skill 工程与 AGENTS.md」）；TUI `@` 面板按 project > nini > remote 排序 | ⚠️ 无专用 UI（skill 目录与 AGENTS.md 直接用编辑器/文件系统维护） | ✅ `@` 面板可列出/插入 `@skill:`，按 project > nini > remote 排序并展示来源徽标（T1290） | ✅ 可列表/输入 `@skill:`，按 project > nini > remote 排序并展示来源徽标（T1290） |
| 文件 | ⚠️ 无独立 `nini file` 子命令；会话内由 agent 的 `read`/`write`/`edit` 工具间接读写。`TODO(N24)` 文件浏览/编辑命令 | ✅ `FilePanel`（预览 / 编辑 / diff） | ✅ `FilePanel`：树、内容、`PUT` 保存、diff | ⚠️ `FilesScreen` 只读浏览；`TODO(N24)` 移动端编辑 |
| 终端（PTY） | `TODO(N24)` 无本地 PTY 子命令（`attach` 是对话，不是 shell） | ✅ `TerminalPanel`（直连 `/api/pty`；中继走桥接 WS 的 `pty.*`） | ✅ `TerminalPanel`：直连 `/api/pty` 或中继 WS `pty.*`（§18） | `TODO(N24)` 无终端页 |
| 工作区 | ✅ `nini workspace ls/new/use/rm/current`（profile）；`nini workspace list/add/remove`（daemon 可写项目根，R4）；`nini identity show/edit`；与桌面共用 `$NINI_HOME/workspaces/` | ✅ 托盘「工作区」（切换 / 新建）+ 身份编辑器；`src-tauri/src/workspace.rs`，同一布局 | ⚠️ 顶栏只显示工作区名；`TODO(N24)` 切换器 | `TODO(N24)` |
| 项目（`GET /api/projects`，契约 §37） | ⚠️ 无 `nini ls --project`；`nini --project <name\|id>` 是**全局选项**（改目标项目上下文：显示与 TUI 当前项目块，不是列表筛选）；TUI 侧边栏按 `cwd` 本地分组并显示项目标签，不读 `/api/projects` | ✅ 内嵌 web 的项目下拉（`data-testid="project-switcher"`，同 Web） | ✅ `SessionList` 的项目下拉（`projects.list` 缺位时整条不渲染） | ✅ `ProjectFilterSheet` + 会话列表按项目筛选 |
| MCP 连接器 | ✅ `nini mcp ls/add/rm/enable/disable/start/stop/restart/tools/logs/test/reload`（走 `/api/mcp/**`） | ✅ 托盘「连接器…」= 连接器市场：列表 / 启停重启 / 工具与日志 / 模板 + JSON 校验 / 只读工具自动放行；`src-tauri/src/connectors.rs` + `connectors_ui.html`，同一份 `mcp.json` | `TODO(N24)` | `TODO(N24)` |
| 模型 / Provider | ✅ `nini provider ls/import/add/rm/use`、`nini model ls/use`（本地 `$NINI_HOME/providers.json`，0600；导入只读 opencode / cc-switch） | ✅ 内嵌 Web 的 `ModelPicker`（`PUT /api/providers/default`，对新会话热切换） | ✅ `ModelPicker`（`PUT /api/providers/default`） | ✅ `ModelSheet`（同一接口） |
| ACP agent 接入 | ✅ `nini agent list/add/remove/doctor`（写 `[[runtime.agents]]`；preset `workbuddy` / `opencode`，或 `--id/--command` 自定义；`doctor` 校验命令与 daemon 目录）。OpenCode 默认走 `nini-opencode-http`（HTTP/SSE，与 opencode TUI 共享会话）；ACP bridge 面向 WorkBuddy / 自定义 ACP agent | ⚠️ 托盘无独立入口，桌面端读同一份 `config.toml` 的多 agent 目录 | `TODO(N24)` | `TODO(N24)` |
| 从 opencode 导入 | ✅ `nini import opencode [--dry-run\|--since\|--session\|--no-config\|--json]`（走 `/api/import/opencode`）；`nini doctor` 显示 opencode 库与上次导入时间 | ✅ 托盘「导入 opencode…」= 扫描 / 勾选 / 导入三步窗口；`src-tauri/src/import_window.rs` + `import_ui.html`，同一组 API | `TODO(N24)` | `TODO(N24)` |
| computer-use | ✅ `nini mcp add computer-use` | 待做（屏幕预览窗口） | ✅ 经 MCP | ✅ 经 MCP |
| 通知 | ⚠️ 无系统通知；脚本侧用退出码与 `--json` 判定结果 | ✅ `src-tauri/src/notify.rs`：`permission.requested` / `message.completed` 系统横幅 | ⚠️ 仅页面内 `Toasts`；`TODO(N24)` 浏览器通知 | `TODO(N24)` 无推送 |
| 自动化 | ✅ `run --json` / `--no-input` / `--yes`、退出码、管道、`nini doctor` | `TODO(N24)` ADR-0003 要求「复制等价 CLI 命令」，当前未实现 | `TODO(N24)` | `TODO(N24)` |
| 例程（`/api/routines`，见 [`ROUTINES.md`](ROUTINES.md)） | ✅ `nini routine ls` / `add` / `rm` / `run` / `runs` / `enable` / `disable`（`add` 必须带 `--yes`；`--json` 打印路由原始载荷；host-only，需要 daemon 的 `routines` 位） | `TODO(N24)` 无入口 | `TODO(N24)` | `TODO(N24)` |

## 逐项说明

### 自动启动（auto-start）

- 默认开启。需要服务的命令（`run` / `attach` / `ls` / `new` / `pair` / `import opencode`）以及直接运行
  `nini`（TUI）在发首个请求前先探测一次：`GET /health`（1 s 超时）→ `GET /api/info`（校验 token）。
  - 健康且 token 有效 → 复用，不输出额外行；
  - 端口上有 nini-service 但 token 被拒（401） → 明确报错并给排障，**不会**再起第二个 daemon；
  - 端口被非 nini 进程占用 → 报「已被其他进程占用」，不做任何改动；
  - 没有服务 → 自动执行 `nini serve --detach`（与手动命令同一条路径：同样的 pid 文件、日志与
    `--workspace` 语义），最多等 15 s 变健康。成功时向 **stderr** 打一行
    `· 已启动 nini-service（pid 1234，http://127.0.0.1:4096）`；非 TTY 也打（便于 CI 排查），
    `--json` 的 stdout 只有 JSON，不被这行污染。
- 并发：启动前对 `$NINI_HOME/service.lock` 取排他 `flock`，拿到锁后重新探测，所以三个命令同时冷启动
  只会起一个 daemon。
- **不做**自动启动：`status` / `doctor` / `serve` / `token` —— 它们在服务没起时也必须能用。
- 关闭方式（任一即可，三者等价）：
  - 配置：`~/.nini/config.toml` 写 `auto_start = false`
  - 单条命令：`nini ls --no-auto-start`（`run` / `attach` / `new` / `pair` / `import opencode` 同样支持）
  - 环境变量：`NINI_NO_AUTO_START=1 nini ls`
  关闭后命令不探测也不启动，按原来的连接错误退出 `1`，并提示 `nini serve --detach`。
- 启动失败会打印三步排障：端口占用（`lsof -i :<port>`）、token 不匹配（`nini token`）、日志路径
  （`<NINI_HOME>/logs/service.log`）。
- 边界：只对 `http://127.0.0.1` / `http://localhost` 生效 —— 远端 `service_url` 不会在本地起服务；
  自动启动的 `--workspace` 是当前目录（与手动 `nini serve --detach` 相同）；工作区模式下
  `NINI_HOME` 指向当前工作区目录（与 `nini workspace use --restart` 一致），不会写到根目录。

### 固定端口（`[service]`）

- `~/.nini/config.toml` 可以钉死这台机器的 daemon 地址：

  ```toml
  [service]
  port = 4096
  host = "127.0.0.1"
  ```

- 优先级：命令行 `--port` / `--host` > `[service]` > `service.json` 里活着的记录 > 内置默认 4096。
- `nini serve --detach`、`nini restart` 的兜底、以及 `service_url` 的默认值都读同一份配置，所以
  「重启后端口变了」不会再发生；`nini status` 显示的 `endpoint` 也以它为准。
- 端口非法（非整数 / 越界 / 字符串）只在 `nini status` 里给一条 warning，回退 4096，不阻断任何命令。

### 重启与升级（restart / upgrade）

- `nini serve --detach` 成功后额外写 `<NINI_HOME>/service.json`（0600，临时文件 + `os.replace` 原子写）：
  `pid` / `host` / `port` / `workspace` / `argv` / `started_at` / `version`。`nini restart` 靠它复现参数。
- `nini restart [--port N] [--workspace PATH] [--timeout 10] [--json]`：读 `service.pid` +
  `service.json` → 记录旧版本（`/api/info.version`）→ `SIGTERM`，超过 `--timeout` 再 `SIGKILL` →
  确认端口释放 → 用同一 host/port/workspace 与当前 `NINI_HOME` 跑 `nini serve --detach` →
  健康检查 → 打印「旧版本 → 新版本」、pid、URL。
  - 老安装没有 `service.json`：从 `ps -o command= -p <pid>` 解析 `--host/--port/--workspace`；
    解析失败则回退 `127.0.0.1:4096` + 当前目录，并明确提示这是一次回退。
  - 进程原本没在跑：清理残留记录后直接启动，并说明「原本没在跑」。
  - 端口被别的进程占用 / 新进程启动失败 / 健康检查超时：非零退出 + 明确文案，并给出**恢复命令**
    （此时旧进程已停止，服务不可用）。
  - `--json`：stdout 一行 JSON（`ok` / `pid` / `host` / `port` / `workspace` / `url` / `old_version` /
    `new_version`），诊断行走 stderr。
- `nini upgrade [--check] [--source PATH] [--no-restart] [--json]`：
  - 安装方式探测：`--source` > `NINI_SOURCE` > 源码布局（`~/.nini/cli` venv 配 `~/.nini/src/Nini`
    检出，跑其 `scripts/install-cli.sh`）> 打包安装（`<运行 nini 的解释器> -m pip install --upgrade
    nini-cli`）。**始终使用运行 `nini` 的那个解释器**（`sys.executable`）。
  - `--check` 只读：PyPI JSON 的版本 vs 本地；任何网络错误都非零退出，且不安装、不重启。
  - 升级后默认 `restart`（服务没在跑则跳过并提示）；`--no-restart` 只升级。
- 远程重启（手机 / 桌面经 relay 也能触发）：`POST /api/service/restart`（与 `/api/*` 相同的 Bearer
  token）→ `202 {"restarting":true,"pid":…,"version":…,"wait":false}`；窗口内重复请求 →
  `409 restart_in_progress`；`/api/info.capabilities` 含 `service.restart`，
  `/api/info.restart` 给 `{requested_at,last_error}`（都没有时省略）。服务端派生一个脱离当前进程的
  助手（`nini restart --helper --wait-for-pid <pid>`）：等旧 pid 消失、端口释放后重新
  `nini serve --detach`，步骤写入 `<NINI_HOME>/logs/restart.log`，失败重试一次后把
  `last_restart_error` 落进 `service.json`。

### 会话 / 流式

- CLI：`nini run "<prompt>"` 单轮流式；`nini attach [session]` 进入交互式会话。`--json` 把事件流按
  NDJSON 逐行输出，便于管道处理。首次使用不需要先跑 `nini serve`（见上方「自动启动」）。
- 三端同一条 WS 事件流，事件带单调 `seq`，断线用 `since=seq` 重放。
- 桌面端不重写协议，直接内嵌 `apps/web` 的控制台。

### 全文搜索（`nini search`）

端点：`GET /api/search?q=&limit=[&cursor=]`（`apps/nini-service/nini_service/search_api.py`）。
daemon 手里是完整历史（`nini.db`），所以「搜索全部会话正文」必须问它，而不是问只加载了局部索引的
Web 控制台。路由只收 `q` / `limit` / `cursor`，没有 `db` / `root` / `path`，因此一次搜索**不能**
指向别的 home、别的 OS 账号或别的机器。

响应（camelCase，Web / SDK / CLI 共用）：

```json
{
  "items": [{"sessionId": "ses_…", "messageId": "msg_…", "snippet": "…deploy the gateway…", "score": 0.87}],
  "hasMore": true,
  "degraded": false,
  "cursor": "eyJ2IjoxLCJ…",
  "restarted": true,
  "restartReason": "cursor_unreadable",
  "degradedReason": "like_scan"
}
```

`items` / `hasMore` / `degraded` 是**必有**字段；其余是**增量可选**字段，客户端读到就用、
读不到不许当成错误：`cursor` 缺失 = 这台 daemon 不支持翻页，`cursor: null` = 已到最后一页，
`restarted` 只在库/游标被重置时出现（此时把它当「从第一页重新渲染」，不是失败），
`degraded: true` 表示没有全文索引、结果来自有界扫描（因此 `hasMore: false` 不等于「没有更多」）。

```bash
nini search "部署网关"                 # 人读：SESSION / SCORE / SNIPPET；空结果有明确文案
nini search "deploy" --limit 50        # 页大小（默认 20）
nini search "deploy" --cursor eyJ2…    # 上一页返回的 cursor，翻下一页
nini search "deploy" --json            # 端点原始 payload，逐字段不改名、不丢字段
```

| 参数 | 语义 |
| --- | --- |
| `query` | 关键词；`nini search ""` 是**用法错误**（本地 exit 2，不发请求；服务端对空 `q` 也是 `400 invalid_query`） |
| `-n, --limit` | 页大小。与服务端同一套钳制：省略 → 20，`0` / 负数 → 1，超过 50 → 50（CLI 先钳好再发，输出里的数字就是实际服务的数字） |
| `--cursor` | 上一页的 `cursor`；**只在给了才发**，老 daemon 不会收到它不认识的参数 |
| `--json` | 原样打印端点的 payload（包括 `cursor: null`、`restarted`、`degradedReason`、以及以后新增的字段）；故障时 stdout 保持为空，提示走 stderr |

退出码：

- `0` —— 请求成功。**空结果是成功**（有一行明确文案），不是失败；
- `1` —— 没连上 daemon / token 被拒（401）/ HTTP 错误（提示可操作的一行 + `hint:`，
  不打印 traceback）；
- `2` —— 用法错误（空关键词）。

**不做自动启动**：搜索是只读查询，为了查一条历史顺手拉起 daemon 是意外副作用（`nini status`
同样不启动）。daemon 没起时给一行「怎么起」的提示并非零退出；需要自动启动的命令见上方
「自动启动」。

SDK（`packages/nini-sdk-ts`）：

```ts
const client = NiniClient.direct({ baseUrl, token });
let page = await client.search('deploy gateway', { limit: 25 });
while (page.hasMore && page.cursor) {
  page = await client.search('deploy gateway', { limit: 25, cursor: page.cursor });
}
// page.items: {sessionId, messageId, snippet, score}[]
```

`search(q, opts?: {limit?, cursor?})` → `SearchResult`：四个命中字段是必填，`cursor` /
`restarted` / `restartReason` / `degradedReason` 是可选（服务端没上就不出现在返回对象里，
`'cursor' in page` 因此能区分「不能翻页」与「最后一页」）。空关键词在 SDK 层就抛
`NiniApiError(400, 'invalid_query')`，不花一次往返。

### 中途投递（steer / queue / break）

回合运行中想改主意，不必等回合结束再发（契约 §36，实现见 `docs/API.md` §18）：

| 键位 | 语义 | 发给服务端 |
| --- | --- | --- |
| `Enter`（运行中） | 插话：与当前回合的下一步一起被模型读到 | `{"delivery":"steer"}` |
| `ctrl+x Enter` | 强制排队：即使回合在跑也排到回合结束后 | `{"delivery":"queue"}` |
| `Esc`（输入框有文本） | 打断当前回合，让这条消息接管队列 | `{"delivery":"break"}` |
| `Esc`（输入框为空） | 维持旧行为：中止当前回合（abort） | `POST /abort` |
| `↑`（输入框为空） | 取回最近一条仍待投递的插话，可编辑后改投 queue/steer | 本地操作 |

- 只有 `/api/info.capabilities` 含 `prompt.steer` 时上述新键位才生效；缺位时 `Enter` 仍按旧逻辑
  排队、`ctrl+x Enter` 与 `↑` 不拦截、`Esc` 仍是 abort，键位与行为逐字节不变。
- 服务端用 `NINI_STEER=off` 关闭 steer：此时**不宣告** `prompt.steer`，客户端自动退回上面的旧键位。
- `abort` 清空队列；`break` 不清队列，只是让新消息在旧回合退场后接管——两者不是一回事。

**芯片文案**（与设计 §8 逐字一致；客户端只渲染服务端报的 `steer_state`，`turn.steered` 表示
"真被读到"，不本地推断超时）：

| 状态 | 文案 |
| --- | --- |
| `pending` / `inflight` | `▸ 已受理 · 等待投递点 (12s)`；`tools` 阶段追加 ` · 第 N 步完成后读到`（`inflight` 复用这一行，不新增视觉状态） |
| `consumed` | `▸ 已插话 · 第 N 步读到` |
| `queued` | `▸ 已转排队 · 第 N 位` |
| `discarded` | `▸ 未送达 · 已撤回` |
| break 出口 A（旧回合已退场） | `▸ 已打断 · 保留已完成的工作` |
| break 出口 B（回合未退场，落队头） | `▸ 已打断 · 回合退场后立即发送（第 N 位）` |
| break 卡死（60 s 未退场） | `▸ 打断失败 · <reason>（消息没有发送，请重试）` |

`turn.finished.steers_evicted > 0` 时，回合收尾追加一行 `N 条插话已滑出上下文`。


### 审批

- 触发：`permission.requested`；决策：任一端发 `allow` / `deny`，落 `permission.resolved{decision, by}`。
- `by ∈ cli | web | mobile | system | policy`；超时是
  `{"decision":"deny","by":"system","reason":"timeout"}`；`policy` 是作用域表自动放行（§23）。
- CLI 的两条非交互路径：`--yes`（全部放行）、`--no-input`（全部拒绝，供 CI）。

**批量授权（契约 §23）**：`run` / `attach` 的提示一次给全五种答案，**大小写敏感**：

| 按键 | 语义 | 发给服务端 |
| --- | --- | --- |
| `y` | 只批这一次 | `{"decision":"allow"}`（`scope` 缺省即 `once`） |
| `a` | 本会话内，这个工具不再问 | `{"decision":"allow","scope":"session"}` |
| `t` | 本回合内，这个工具不再问 | `{"decision":"allow","scope":"turn"}` |
| `A` | **本回合内所有工具**不再问 | `{"decision":"allow","scope":"turn","tool":"*"}` |
| `N` / `n` / 其它 | 拒绝 | `{"decision":"deny"}` |

- 作用域由**服务端**记住，所以 web / 手机看到的是同一套规则；命中作用域表后不再发
  `permission.requested`，只回一条 `permission.resolved{by:"policy", scope, tool}`，
  CLI 在回合结束时按（工具, 作用域）折叠成一行提示，不再逐条刷屏。
- `a` 同时在本地记住该工具：旧服务端忽略 `scope` 时，本次命令里也不会再问。
- `t` / `A` 的作用域随回合结束失效（idle / abort）；`a` 随会话删除或服务重启失效。
- `--yes` 依旧是「全部放行、只批一次」（`scope:"once"`），与上面五种按键互不影响。

**轮次上限**：`max_iterations` 默认 32（`NINI_MAX_ITERATIONS` 覆盖；也可写 `~/.nini/config.toml`
的 `[runtime] max_iterations`）。`nini status` 的 `turn` 行同时显示检查点步数、自动继续次数、
token / 时间预算、总上限（`turn_total_*`，按 `steps / max_auto_continues / budget / total /
auto` 顺序）与自动继续开关（`auto_continue_on_budget`，来自 `/api/info`；老服务无该字段时
省略）。跑满后 CLI 打印
「本回合已跑满 N 个工具轮次，继续发送一条消息即可续跑」，`nini run` 正常退出（不当作崩溃），
完整语义见 `docs/API.md` §17.2。

### 文件

- 服务端 API：`GET /api/files/tree`、`GET|PUT /api/files/content`、`GET /api/files/diff`；
  写入用 `expected_hash` 乐观锁（409 冲突），路径 `resolve()` 后限制在根内（越界 403）。
  R2.1 起都可带 `?root=<abs path>`（默认 workspace）：相对路径按该根解析，根必须在
  `workspace ∪ projects.path` 内，否则 `403 root_not_allowed`（见 `docs/API.md` §15.4）。
- Web / 桌面：`FilePanel` 三态（预览 / 编辑 / Diff），编辑走 `PUT`。
- CLI：目前只能通过 agent 工具操作文件，**没有** `nini file` 这类直接命令 → `TODO(N24)`。
- 移动端：`FilesScreen` 只读浏览 → 编辑 `TODO(N24)`。

### 终端（PTY）

- 服务端：`POST /api/pty` 建会话；控制帧 `pty.open` / `pty.input` / `pty.resize` / `pty.close`，
  输出以 `pty.data` / `pty.exit` 回到事件流（契约 §18）。
- 中继模式同样可用：`pty.*` 控制帧走同一条桥接 WS，输出走 `pty.data` / `pty.exit`（契约 §18）。
- CLI 目前没有 shell 子命令 → `TODO(N24)`。

### 工作区

- 一个工作区 = 一个 `NINI_HOME` 目录，布局由 `apps/desktop/src-tauri/src/workspace.rs` 定义，
  CLI 与桌面读写同一份文件，不另存一套状态：

  ```text
  $NINI_HOME/                     # 根：~/.nini（或 $NINI_HOME 环境变量）
  ├── active                      # 0600，一行工作区名
  └── workspaces/                 # 0700
      └── <name>/                 # 0700
          token (0600)  nini.db  workspace.json
          IDENTITY.md  SOUL.md  USER.md  MEMORY.md
  ```

- 命令（纯文件系统，不要求 service 在跑）：

  ```bash
  nini workspace ls                 # * 标出当前工作区
  nini workspace new work-notes     # [a-z0-9-]{1,32}，建目录/token/模板，不自动切换
  nini workspace use work-notes     # 写 active；service 在跑时提示需重启
  nini workspace use work-notes --restart   # 停旧守护进程，用 NINI_HOME=<新目录> 重启
  nini workspace current            # 只打印名字，便于脚本取值
  nini workspace rm old [--yes]     # 拒绝当前与最后一个，默认交互确认
  nini identity show [FILE]         # 省略 FILE 打印四件套
  nini identity edit SOUL           # 用 $VISUAL / $EDITOR 编辑，落盘后强制 0600
  ```

- 可写**项目根**（另一个概念，走 service 的 `/api/workspaces`）：

  ```bash
  nini workspace list               # 根 + last_used；* = daemon workspace，› = 当前目录所在根
  nini workspace add [PATH]         # 登记（幂等，默认当前目录），等价 POST /api/workspaces
  nini workspace remove PATH [--force]   # 还有会话用着它时默认拒绝并列出前 5 条；
                                         # --force 只取消登记，不删会话、不改 cwd
  ```

- 路径安全：名字先按 `[a-z0-9-]{1,32}` 校验，再 `resolve()` 后断言仍在
  `<root>/workspaces` 下；`../escape`、`a/b` 这类名字在触碰文件系统前就被拒绝（exit 2）。
- 迁移：`workspaces/` 不存在且根目录还有旧 `token` / `nini.db` 时，`nini workspace ls`
  会把这些文件移进 `workspaces/default` 并写 `active`（与桌面首次启动同一规则）。
  根目录 `service.pid` 指向存活进程时跳过迁移，避免把正在使用的 token 从守护进程脚下移走。
- 切换工作区不改 service 代码：`--restart` 只是用新的 `NINI_HOME` 重新执行 `nini serve`。
  非工作区模式下 `NINI_HOME/token` 仍然有效；工作区模式下 `nini` 会回退读当前工作区的 `token`。
- token / doctor：工作区模式下 `nini token` 的展示与 `--rotate`、`nini doctor` 的 token 检查都落在
  `<root>/workspaces/<active>/token`；根目录 `token` 只在没有 active 工作区时作为 legacy 回退。

### 项目（project → many sessions）

一个项目可以有多个会话（契约 §37）。**CLI 目前没有"按项目列出会话"的命令**，项目视图在
Web 与移动端；CLI 侧能做的只有「告诉这一条命令我看的是哪个项目」。

- **全局选项 `nini --project <name|id>`**（写在子命令之前，如 `nini --project work-notes status`）：
  只改这条命令的**项目上下文**——显示用的 `project · /abs/root`、以及 TUI 的「当前项目」块
  归属——**不切换连接**（还是一个 endpoint、一个 token）。取值先查 registry
  （`~/.nini/projects.json`），查不到再只读查 DB 的 `projects` 行；接受路径 / 完整 id /
  完整 name / 唯一前缀，多个前缀命中时按"找不到"处理并报 `unknown project`（不猜）：

  ```bash
  nini --project 9f2c1ab34d5e status     # project 行显示为该项目的 `name · /abs/root`
  nini --project work-notes              # 打开 TUI，状态栏与「当前项目」块用该项目
  ```

- **`--project` 不是列表筛选**：它不改变 `nini ls` 的输出内容，也不改 `nini new` 的 `cwd`
  （`new` 用当前目录，除非显式 `--cwd`）。别把它当「只看这个项目」用。

- **`nini ls` 没有 `--project`**，也不显示项目列（列固定是 `ID / TITLE / STATUS / MSGS /
  UPDATED`，选项只有 `--limit` 与 `--no-auto-start`）。想按项目筛会话，用 Web 或移动端的
  项目切换器；CLI 里能拿到的项目信息只有 `nini status` 的 `project · /abs/path` 那一行。
  服务端侧的筛选入口是 `GET /api/sessions?project=<id|绝对路径>`（契约 §37.2，未知 id 是
  `404 project_not_found`），CLI 目前没有调用它。

- **TUI 侧边栏按 `cwd` 在本地分组，不查 `/api/projects`**：`cwd` 在项目根下的会话进
  "当前项目"块，其余按置顶 / 时间线排。行上的项目标签是 `cwd` 的 basename，不是
  `projects.name`。所以它是「同一批已加载会话的另一种排法」，不是服务端的项目过滤。

- 没实现的能力别去试：`nini ls --project` 会被 Typer 当作未知选项拒绝（exit 2），不是静默
  忽略。

### 存量会话的项目回填（v5 迁移）

`projects` 表与 `sessions.project_id` / `sessions.path` 是 v5 一起加的，**没有单独的
`projects_backfill` 命令或模块**。归档发生在两个地方：会话创建 / 改 `cwd` 时在线归档；
以及 v5 迁移时对 `--source` 指定的**旧目录**做一次项目推断（按 `cwd` 往上找最近的 `.git`
根，找不到再退回该源的 registry 路径）。已经躺在合并后数据库里、`project_id` 仍为 NULL 的
行，当前没有任何回填入口——它们在全量列表里在，但在任何项目视图里都不在。

迁移脚本是 `scripts/migrate_v5.py`，**默认 dry-run 且严格只读**：

```bash
# 只读预演：开每个库都是 mode=ro，不建/不删任何文件；计划可落 JSON 供比对
python scripts/migrate_v5.py --dry-run
python scripts/migrate_v5.py --dry-run --json /tmp/plan.json

# 真跑：必须显式 --yes，且目标库不能落在 ~/.nini 下（安全门，防止改写真实状态）
python scripts/migrate_v5.py --apply --yes --target /tmp/merged/nini.db
```

- 其它参数：`--home`（默认 `$NINI_HOME` 或 `~/.nini`）、`--source <db>`（可重复，默认在
  home 下自动发现）、`--backup-dir`、`--duplicate-limit`。
- 拒绝条件：任一相关状态目录还有守护进程在跑（pid / lock / `/health`）、
  `migration.json` 已存在且目标库非空（拒绝二次合并）。
- 退出码：`0` 成功、`2` 用法/安全门拒绝、`3` 有守护进程在跑、`4` 迁移错误
  （已迁移 / schema 不支持等）。

### 中继（relay）

- **默认连官方中继 `wss://relay.flygpt.cc`**：什么都不配也能 `nini pair` 取码；
  `nini status` 的 `relay` 行、`/api/relay/status`、`/api/info.relay` 都会带
  `wss://relay.flygpt.cc/v1/agent (default)` 这样的 URL 与来源（`default|env|file|off`）。
- 关闭：service 侧 `NINI_RELAY_URL=off` / `NINI_RELAY_ENABLED=0`，或 `machine.json`
  里 `enabled: false` / `relay_url: null`；CLI 侧 `NINI_RELAY_URL=off` 只影响
  `nini pair` 的 legacy 回退与展示。
- 自托管：`NINI_RELAY_URL=wss://your-relay`（或 `machine.json.relay_url`），env 优先。
- 最小命令行入口（写 daemon 的 `machine.json`——工作区模式下是当前工作区的 home；service 重启后生效）：

  ```bash
  nini config show                          # 服务端视角的中继（URL + default/env/file/off）
  nini config set relay.url wss://my.relay  # 自托管
  nini config set relay.url off             # 关闭（relay_url = null）
  nini config set relay.url default         # 回到官方内置默认（删除 relay_url）
  ```

- 默认值只存在于代码里，`nini config set relay.url default` 会**删除** `machine.json`
  里的 `relay_url` 而不是把官方地址钉死，官方域名变更时不需要迁移。

### 本地保留期（local_retention）

- 客户端设置，写 `~/.nini/config.toml` 顶层（与 `theme` 同级）；也可用
  `NINI_LOCAL_RETENTION` 覆盖（env 优先）。取值 `permanent` 或 3..N 个月，**默认 6**。
- `< 3` 直接拒绝并给下限文案（`nini config set local_retention 2` 退出码 2，不写文件），
  **不会静默抬到 3**；`permanent` 只关时间规则，体积/数量上限仍生效。
- TUI 的 transcript 只在内存里（落盘 body 归 daemon），所以该值作用于 TUI 的内存缓存：
  超过保留期的会话在下一次打开/激活（下一次 purge）时释放，重开时从服务重新拉取。

  ```bash
  nini config show                            # retention 行：当前值 + 来源（default/file/env）
  nini config set local_retention 12          # 12 个月
  nini config set local_retention permanent   # permanent（体积上限仍生效）
  nini config set local_retention 2           # 拒绝：低于下限
  ```

### MCP 连接器

- 分层：`nini-core` 的 `McpManager` 管进程与工具注册表；`nini-service` 的
  `nini_service/mcp_api.py` 把它暴露成 `/api/mcp/**` 并拥有 `~/.nini/mcp.json`（0600）；
  CLI 只是 REST 客户端，不自己拉进程、不自己写配置文件。
- 契约（v1.4，已冻结）：

  | 方法 | 路径 | 说明 |
  | --- | --- | --- |
  | `GET` | `/api/mcp/config` | `{path, raw, warnings}` |
  | `PUT` | `/api/mcp/config` | body `{raw}`：校验 → 写 0600 → reload |
  | `GET` | `/api/mcp/servers` | `{items:[{name,state,error,tool_count,pid,restarts}]}` |
  | `POST` | `/api/mcp/servers/{name}/start\|stop\|restart` | `{ok,state}` |
  | `POST` | `/api/mcp/reload` | `{ok,items}` |
  | `GET` | `/api/mcp/servers/{name}/tools` | `{items:[{name,remote_name,description}]}` |
  | `GET` | `/api/mcp/servers/{name}/logs?limit=` | `{lines:[]}`（服务端上限 500） |

- 命令（服务必须已启动；`add/rm/enable/disable` 是「读 raw → 合并 → PUT」）：

  ```bash
  nini mcp ls
  nini mcp add echo --command /usr/bin/python3 --args=/srv/mcp_echo.py \
      --env MCP_LOG=debug
  nini mcp start|stop|restart echo
  nini mcp tools echo
  nini mcp logs echo --limit 50 [-f]
  nini mcp test echo                    # start → tools → stop，打印耗时
  nini mcp disable|enable echo
  nini mcp rm echo
  nini mcp reload
  ```

- 失败语义：service 没有这些路由（404/405/501）→ 提示「service 版本不支持 MCP，请升级」
  并 exit 2；`/servers/{name}` 返回 `code=mcp_server_not_found` → exit 1；连不上 service →
  exit 1 并提示 `nini serve --detach`。配置文件不是合法 JSON 时 `add/rm` 会拒绝改写并报错，
  避免用 CLI 覆盖掉手写注释/语法错误。
- 桌面连接器入口（`apps/desktop/src-tauri/src/connectors.rs` + `connectors_ui.html`）走同一组 `/api/mcp`
  路由与同一个 `mcp.json`：托盘「连接器…」打开独立窗口，列表带状态点/工具数/错误摘要/启停重启/日志，
  配置页支持常用模板与 `PUT` 校验（422 的 `message`/`warnings` 原样展示），只读工具勾选写回
  `autoApprove`。两端共用同一份文件，互不另存状态；本文件 CLI 侧命令已实测，桌面侧由桌面任务登记。

### 从 opencode 导入

- 分层：**解析只在 service 侧**（`nini-service` 打开 `~/.local/share/opencode/opencode.db` 只读），
  CLI 与桌面窗口都是 `/api/import/opencode` 的薄客户端，谁也不自己读 SQLite —— 两条路径永远
  得到相同的映射结果（映射表见 `docs/IMPORT_OPENCODE.md`）。
- 契约（已冻结，见 `docs/IMPORT_OPENCODE.md` §5）：

  | 方法 | 路径 | 说明 |
  | --- | --- | --- |
  | `POST` | `/api/import/opencode` | body `{dry_run?, since?, session_ids?, include_config?}` → 报告 |
  | `GET` | `/api/import/opencode/status` | `{last_run_at, cursor, counts:{sessions,messages}}` |

- 命令：

  ```bash
  nini import opencode --dry-run                  # 只扫描：会话/消息/连接器数、跳过的 remote MCP、需手动配置的模型
  nini import opencode                            # 全量导入（幂等：重跑只更新，不新增）
  nini import opencode --since 2026-11-01         # 只导入该日期之后的会话
  nini import opencode --session ses_xxx -s ses_yyy   # 只导入指定会话（可重复）
  nini import opencode --no-config                # 只导会话，不动 mcp/model
  nini import opencode --json                     # 结构化报告（进度改走 stderr）
  ```

- 进度：导入是一个长 POST，客户端每 2 秒（TTY）／5 秒（管道）轮询 `/status` 打印
  `已处理 N 个会话 · M 条消息`；`--json` 时进度写 stderr，stdout 只有一份 JSON。
  `NINI_IMPORT_PROGRESS_INTERVAL=<秒>` 可覆盖节奏（QA 用）。
- 报告：导入/更新/跳过/耗时表格 + 跳过的会话（id + 原因）+ 配置部分（已导入的 MCP、
  跳过的 remote MCP、默认模型建议与「key 需自己配」提示）。退出码：`0` 成功（含跳过项）、
  `1` 服务报错/连不上、`2` 参数错误或 **service 没有该路由（404/405/501 → 「service 版本不支持
  导入，请升级」）**。
- 幂等验收：同一条命令跑第二次应输出 `没有新增：上次导入的内容已经在库里（幂等）`。
- `nini doctor` 增加一行 `opencode import`：`~/.local/share/opencode/opencode.db` 是否存在、
  上次导入时间与会话/消息数（`NINI_OPENCODE_DB` 可指向别的库）；这一行只读、永远不判失败。
- 桌面入口（`apps/desktop/src-tauri/src/import_window.rs` + `import_ui.html`）：托盘
  「导入 opencode…」打开独立窗口，扫描 → 勾选（默认全选、可按项目路径过滤）→ 导入（进度条 +
  实时计数）→ 报告，报告页有「再导入一次」用于现场验证幂等。窗口不读 opencode 库，
  只调 `nini_desktop_import_scan|start|status` 转发到同一组路由。

### 模型 / Provider

- 目录文件：`~/.nini/providers.json`（`0600`，`NINI_HOME` 可改根目录）；结构见 `docs/PROVIDERS.md` §3。
  解析优先级 **`NINI_BASE_URL` / `NINI_API_KEY` / `NINI_MODEL` > providers.json > echo 演示模型**，
  `nini provider ls` 在检测到环境变量时打印「环境变量优先」警告。
- CLI（本地文件操作，不要求 service 在跑）：
  ```bash
  nini provider ls [--json]                       # 名称/ID/模型数/baseURL/key/来源/默认
  nini provider import opencode [--store-key] [--config PATH] [--json]
  nini provider import ccswitch [--store-key] [--db PATH] [--json]
  nini provider add <id> --base-url URL --model ID [--model ID2] \
      [--name NAME] [--api-key-env VAR] [--store-key --api-key KEY]
  nini provider rm <id>
  nini provider use <provider/model>              # 写 default
  nini model ls [provider] [--json]
  nini model use <provider/model>                 # 与 provider use 等价
  ```
- 导入只读源文件：opencode.json 是纯读；cc-switch 的 sqlite 以 `mode=ro` 打开（实测导入前后 sha256 不变）。
  以 provider id 为键 upsert，第二次导入固定输出 `0 新增 / N 更新`。
- 密钥：默认**不落盘**，导入时生成 `api_key_env` 建议名（`NINI_<ID>_KEY`）并写 warning；
  只有 `--store-key` 才写明文（0600）并警告。任何输出都只显示前 4 位 + `…`
  （`provider ls` / import 报告 / `--json` 全部脱敏）。
- 未配置任何 provider 时 `provider ls` 明确提示 `未配置真实模型，nini 当前使用 echo 演示模型`。
- Web / 移动端的模型选择器走 `PUT /api/providers/default`：写入 `providers.json` 并热切换 runtime，
  **对新会话生效**（`apps/web/src/components/ModelPicker.tsx`、`apps/mobile/src/components/ModelSheet.tsx`）；
  桌面端内嵌 Web，复用同一入口。CLI `nini model use` 只写文件，会提示重启 daemon。

### ACP agent 接入（`nini agent`）

- 配置落点与 daemon 的解析顺序一致：`--config <path>` > `$NINI_HOME/workspaces/$(cat $NINI_HOME/active)/config.toml`（存在时）> `$NINI_HOME/config.toml`。
  读取/写入都走共享模块 `packages/nini-adapter/nini_adapter/agents_config.py`（桌面端 API 调同一组函数，CLI 只负责参数、展示与退出码）。
  写入方式为「文本追加一个 `[[runtime.agents]]` 块 + `tomllib` 校验」，**不重排整个文件**，注释与顺序原样保留；
  写前备份 `config.toml.bak-<ts>`，写入用 tmp + `os.replace` 原子替换。`[runtime]` 缺失时自动补 `kind = "adapter"` 与 `default`。
- 命令：

  ```bash
  nini agent list [--config PATH] [--json]
  nini agent add workbuddy [--cwd DIR] [--force] [--restart] [--json]
  nini agent add opencode [--model provider/model] [--cwd DIR] [--force] [--restart] [--json]
  nini agent add --id X --name Y --command "my-agent --acp" [--acp-auth METHOD] [--cwd DIR] [--model M]
  nini agent remove <id> [--config PATH] [--json]
  nini agent doctor [<id>] [--config PATH] [--json]
  ```

- `workbuddy` 预设：从 `WORKBUDDY_APP`（默认 `/Applications/WorkBuddy.app`）找
  `Contents/Resources/app.asar.unpacked/cli/product.json`，把 `workbuddy-cli.sh` wrapper 复制到
  **`$NINI_HOME/bin/workbuddy-cli.sh`**（`0755`，`WORKBUDDY_PRODUCT_JSON` 的默认值写成实际路径）。
  不能放 `$NINI_HOME/cli/bin`：那是 `scripts/install-cli.sh` 每次升级都会重建/清空的目录。
  写出的块固定带 `--acp-auth internal --acp-auth-timeout 1800`（WorkBuddy 的浏览器登录可能要等到 30 分钟）。
- `opencode` 预设：要求 `opencode` 在 `PATH` 上（否则 `missing_binary`，附安装链接）；`--model` 可选项透传为 `--model <M>`。
- 两个预设的 `command[0]` 都是 `nini-acp-bridge`（`shutil.which` 优先，其次 `sys.executable` 同目录），
  agent 本体放在 `--acp-command "<...>"` 里。
- **core 是主引擎**：全新配置（文件不存在或没有 `[runtime]`）会自动写入
  `[[runtime.agents]] id = "nini" transport = "core"` 并令 `default = "nini"`；
  已有配置的 `default` 一律不动。只有「没有 core 且 `default` 指向不存在的 id」时，
  才把 `default` 落到新加的 ACP agent 上。`nini agent list` 把 core 行排在第一位并标注「主引擎」，
  `--json` 的 core 行带 `"core": true`；`nini agent add --id nini` 会被拒绝（`core_agent_reserved`）。
- `add` 默认不重启，只打印「下一步：`nini restart`」；`--restart` 直接调用现有 `restart_service`。
  id 已存在时默认 `agent_exists`（exit 1），`--force` 只替换该块。退出码：`0` 成功、`1` 运行期失败
  （`workbuddy_not_found` / `missing_binary` / `agent_exists` / `config_read_only`…）、`2` 用法错误。
- `doctor`：逐 agent 检查 `command[0]`、`--acp-command` 第一段是否可执行，配置能否解析；
  daemon 在跑时再查 `GET /api/agents` 是否列出该 id（不在就提示「未重启 / 启动失败」）。
  全 OK = 0，有失败 = 1；daemon 未运行时只提示、不判失败。

### 开放 Skill 工程与 AGENTS.md（T1287 / T1288）

**来源与格式（ADR-0004 §53）**

- 来源优先级（同名 first-wins）：`project`（`<项目根>/.nini/skills/<name>/SKILL.md`）>
  `nini`（`<NINI_HOME>/skills/<name>/SKILL.md`）> `remote`（http(s) `manifest.json` 目录）。
  **不再扫描 `~/.config/opencode/skills`**（`NINI_OPENCODE_SKILLS` 忽略）：把旧目录复制到
  `NINI_HOME/skills` 或项目 `.nini/skills` 即可。
- `SKILL.md` frontmatter：`name` / `description` / `triggers` / 可选
  `permission: allow|ask|deny`（缺省 `ask`；运行时遇到非法值按安全缺省 `ask` 并记 WARNING；
  `nini skill validate` 则把非法值当错误）。正文经 `skill` 工具按需加载，单条上限 4096 bytes；
  常驻 system prompt 的技能索引 ≤300 tokens（超限按 LRU 裁剪）。
- `@skill:<name>` 是**引导式**：只注入「调用 `skill(name=…)`」的短引导，不注入正文；
  未知 → `400 skill_not_found`，`permission: deny` → `400 skill_denied`。

**`nini skill` 工程命令（本地执行，不连 daemon、不联网、不改用户配置）**

| 命令 | 行为 | 退出码 |
| --- | --- | --- |
| `nini skill list [--project DIR] [--json]` | 列出项目 `.nini/skills`（`source=project`）与全局 `<NINI_HOME>/skills`（`source=nini`），输出 `name/source/permission/description/path`；`--json` 输出 `{items,count,project,home}` | `0` |
| `nini skill validate [PATH...] [--json]` | 校验 SKILL.md：frontmatter 存在且 `name`（安全字符集）/`description` 必填、`permission` 只能取 `allow`/`ask`/`deny`、正文 ≤4096 bytes、扫描范围内同名冲突（`duplicate_name`）、路径安全（符号链接/目录逃出扫描根 → `path_unsafe`）。`PATH` 可为 `SKILL.md`、单个 skill 目录或 skills 根目录；省略时校验项目 `.nini/skills`（不存在则 `<NINI_HOME>/skills`）。`--json` 输出 `{ok, skills, errors}` | 有 finding → `1`；缺路径/无可校验 → `1` |
| `nini skill new <name>` / `nini skill init <name>` | 在 `<root>/.nini/skills/<name>/SKILL.md` 写脚手架（`--root` 默认当前目录；`--description`、`--permission` 默认 `ask`；`--force` 才覆盖）。默认**不覆盖已有文件**（`skill_exists`） | 成功 `0`；已存在 `1`；非法 name/permission `2` |

**`nini agents` 工程命令（AGENTS.md 模板 / 校验，最小可行）**

| 命令 | 行为 | 退出码 |
| --- | --- | --- |
| `nini agents init [--root DIR] [--force]` | 在 `<root>/AGENTS.md`（默认当前目录）写模板；默认不覆盖已有文件（`agents_exists`） | 成功 `0`；已存在 `1` |
| `nini agents validate [PATH] [--json]` | 校验 AGENTS.md：存在（`agents_missing`）、普通文件（`not_a_file`）、UTF-8（`not_utf8`）、非空（`agents_empty`）、单文件 ≤8192 bytes（`agents_too_large`）、符号链接不逃出所在目录（`path_unsafe`） | 有 finding → `1` |

`AGENTS.md` 运行时行为：全局 `<NINI_HOME>/AGENTS.md` + 项目根边界内到 session `cwd` 的各级文件，
按「全局 → 最外层 → 最内层」合并进 system prompt；单文件 8192 bytes / 单会话 24576 bytes 预算；
首轮快照冻结进 system prompt，后续改动以 `<system-update key="instructions">` 合成消息追加；
详见 [`docs/AGENTS.md`](./AGENTS.md) 与契约 §55。

### computer-use

- 已实现为独立 MCP server：`apps/nini-computer-use`（9 个工具：`screenshot`、`list_windows`、
  `mouse_move`、`click`、`double_click`、`drag`、`type_text`、`key`、`scroll`），
  Python 负责协议/校验/权限/审计，Swift helper（`swiftc` 编译）负责 CGEvent 注入与截图。
- 启用（CLI 与桌面共用 `~/.nini/mcp.json`）：
  ```bash
  nini mcp add computer-use --command uv --args="run,nini-computer-use"
  nini mcp tools computer-use
  ```
  或在 `~/.nini/mcp.json` 写 `{"command":"uv","args":["run","nini-computer-use"],"cwd":"/path/to/nini"}`。
- 需要 macOS「辅助功能」与「屏幕录制」权限；未授权时工具返回 `permission_denied` 与系统设置 deeplink。
- 桌面端「屏幕预览」窗口尚未实现（`docs/COMPUTER_USE.md` §9 有方案）。

### 通知

- 桌面端：`src-tauri/src/notify.rs` 用 tokio-tungstenite 直连 `/ws?token=…`，
  `permission.requested` → 「Nini 需要你审批：<tool>」，`message.completed` 且窗口不在前台 → 「回合完成」。
- Web：只有页内 toast，没有 Web Notifications → `TODO(N24)`。
- 移动端：无本地/远程推送 → `TODO(N24)`。
- CLI：不弹系统通知，靠退出码与 `--json` 供脚本判断。

### 自动化

- CLI：`--json`（NDJSON）、`--no-input`、`--yes`、非零退出码、管道、`nini doctor` 诊断。
- 桌面端：ADR-0003 要求把当前操作「翻译」成可复制的 CLI 命令，当前未实现 → `TODO(N24)`。
- Web / 移动端：无脚本化出口 → `TODO(N24)`。

### 例程（`nini routine`）

服务端契约见 [`ROUTINES.md`](ROUTINES.md)：一条例程 = `{name, schedule, prompt}`，daemon 的 tick 循环
到点**新建会话**、把 prompt 当普通回合跑一遍，并把这次触发记进 run ledger。

```console
$ nini routine ls                                     # 名称 / 计划 / 下次触发 / 上次错误
$ nini routine add 日报 "0 8 * * *" "汇总昨天的提交" --yes   # 首次创建必须 --yes（一次确认）
$ nini routine runs rtn_… [--limit 20] [--json]       # run ledger，最新在前（通知出口）
$ nini routine run rtn_…                              # 立刻触发一次（与 tick 走同一条路）
$ nini routine disable rtn_… / enable rtn_…           # 只停用不删除
$ nini routine rm rtn_…
```

- 权限：host-only（没有 `ROUTE_RULES` 条目 = 访客 deny），这是本机主人对自己模型额度的长期指令。
- `add` 不带 `--yes` 直接退 `2`，**不发请求**；`--yes` 就是那次「之后沿用全放行」的确认。
- 退出码：`0` 成功、`1` 没 daemon / HTTP 错误 / 这次触发没起来、`2` 用法错误。
- `--json` 打印路由载荷原文；脚本侧判结果看退出码 + `runs --json`。
- 别的端没有入口（v1）：`/api/info` 的 `routines` 位不在就不该画入口（§21.8）。

## 语言与文案（i18n）

CLI 的终端文案统一走 `nini_cli/i18n.py::t(key, **params)`，文案真源是
[`docs/brand/COPY.md`](brand/COPY.md)（150 条，key 唯一、zh / en 成对）。

**语言解析顺序**（`i18n.resolve()`，从高到低）：

1. 本次进程的运行时覆盖：`nini --lang zh|en …`（TUI 内是 `/lang zh|en`）；
2. `NINI_LANG=zh|en`（也接受 `zh-CN` / `en_US` 这类带地区后缀的值）；
3. `~/.nini/config.toml` 的 `[appearance] language`（`zh` / `en` / `auto`；`auto` = 不下判断）；
4. `LC_ALL` → `LC_MESSAGES` → `LANG`：`zh*` 取中文，其他已设置的值取英文；
5. 都没设 → 英文（`LANG=C.UTF-8`、`ja_JP` 这类一律英文）。

```console
$ LANG=en_US.UTF-8 nini --help        # 英文
$ NINI_LANG=zh nini --help            # 中文（覆盖 LANG / LC_ALL 与配置文件）
$ nini --lang en status               # 本次进程英文：优先级最高，且不写配置
$ nini --lang zh doctor               # 本次进程中文
```

**配置里固定语言**（TUI 与 CLI 都生效，`$NINI_HOME` 可改目录）：

```toml
[appearance]
# auto（默认，跟随 NINI_LANG / locale）| zh | en
language = "zh"
```

写入由 `config.set_appearance_language()` 完成（TUI 的 `/lang` 用它）：**按行替换** `language`
这一行，其他键、注释与顺序原样保留，文件不存在则创建；唯一会被覆盖的是 `language` 行自己的行尾注释。

`nini status` / `nini doctor` 会打印当前语言与来源，便于排查「为什么界面是英文」：

```console
$ nini --lang en status
...
language        en (--lang)          # 或 zh (NINI_LANG) / zh (config) / en (LC_ALL) / en (default)
```

`--lang` 只作用于本次进程（`ctx.call_on_close` 会清掉覆盖值），校验失败时是 Typer 的参数错误
（退出码 2，`--lang expects zh or en, got fr`），不会静默回落。

**回退规则**：

- 当前语言缺这条 key → 回退英文并打 `UserWarning`（`i18n: key ... has no zh text; using en`）；
- 两种语言都没有 → 直接把 key 打出来并告警（便于在 UI 里一眼看到缺口，而不是空白）；
- 占位符缺失 / 拼错 → 原样返回模板并告警，不会抛异常打断命令。

**覆盖范围**（`apps/nini-cli/nini_cli/i18n.py`，`CATALOG` 共 554 key，其中 37 条直接沿用 `COPY.md`）：

| 位置 | key 前缀 / 举例 |
| --- | --- |
| `nini --help` 与各命令描述 | `cli.help.*`（`root` / `serve` / `status` / `ls` / … / `model`），`cli.help.version` |
| 连接失败 | `error.connect.title` / `error.connect.body`（`ui.unreachable()`，所有命令共用） |
| 401 | `error.unauthorized.title` / `error.unauthorized.body`（`status` / `doctor`） |
| relay 离线 | `error.relayOffline.title` / `error.relayOffline.body`（`pair` / `doctor`） |
| 配对码 | `error.invalidCode.*`、`cli.pair.*`（`pairing code` / 有效期 / machine / relay / 提示） |
| 工具轮次用尽 | `error.maxIterations.title` / `error.maxIterations.body`（`run` / `attach` 的 `max_iterations`） |
| 上下文截断 | `error.contextTruncated.*`（`nini status` 的 `context` 行，来自 `/api/info` 的 `context`） |
| 自动启动 | `cli.service.*`（已启动 / 不认 token / 端口被占 / 只能本机 / 锁超时 / 启动失败）、`cli.hint.*` |
| `nini serve` | `cli.serve.*`（端口占用 / 公网绑定告警 / 启动中 / 未就绪 / 已启动） |
| `nini restart` / `nini upgrade` | `cli.restart.*`（旧参数恢复 / 停止 / SIGKILL / 端口占用 / 启动失败 / 恢复命令）、`cli.upgrade.*`（版本对比 / 网络错误 / 安装 / 跳过重启） |
| `nini doctor` | `cli.doctor.*`（各检查项 detail 与汇总）、`cli.table.check` / `cli.table.detail` |
| `nini import opencode` | `import.progress`、`import.done.title`、`cli.import.*`（表头、行标签、跳过、MCP、模型 key 提示、`--opt*` 选项说明） |
| 审批提示 | `cli.permission.*`（`[y]允许 [a]本会话… [t]本轮… [A]本轮全部 [N]拒绝`、超时、中断、无法识别的回答） |
| 其他 | `cli.sessions.empty`、`cli.provider.echoNotice`、`cli.mcp.unsupported`、`cli.attach.header`、`cli.turn.*` |
| 语言本身 | `cli.help.lang`（`--lang` 的选项说明）、`cli.lang.invalid`、`cli.status.language` / `cli.doctor.language`（语言来源那一行）；TUI 侧是 `tui.lang.*`、`tui.cmd.*`、`tui.group.*`、`tui.action.*` |

新增的语言相关测试：`apps/nini-cli/tests/test_i18n_runtime.py`（`/lang` 运行时切换、配置写入与保留、
`--lang` 全局选项、五级优先级、`status` / `doctor` 的来源行）。

**已知边界**：Typer 的各命令 help 文本在**导入时**注册，`--lang` 通过
`startup.apply_startup_language()` 在注册前读取 `argv`（因此 `nini --lang en --help` 是英文），
但 `[appearance] language` 是在回调里应用的，所以**只改配置文件时 `--help` 正文仍是环境语言**，
命令的实际输出（`status` / `doctor` / 报错行）会跟随配置。要在 `--help` 里也生效，用
`nini --lang zh --help` 或 `NINI_LANG=zh`。

**排版约束**：`nini --help` 在 `COLUMNS=80` 下两种语言都不超过 80 列（实测 en 最长 74 格、zh 77 格），
`nini import opencode --help` 的选项表也 ≤80；`test_i18n.py::test_help_fits_eighty_columns` /
`test_subcommand_option_table_fits_eighty_columns` 用 `subprocess` + `COLUMNS=80` 把这条钉住。

**不改行为**：语言只影响渲染出的文字，退出码、`--json` 结构与字段、`nini serve` 的
`already running` 标记（`service_boot` 靠它判断「不是本次启动」）都保持原样。

**新增一条文案**：

1. 先改 `docs/brand/COPY.md`（key / zh / en）；
2. 在 `i18n.py` 的 `CATALOG` 里加 `("key", (zh, en))`，占位符两侧必须一致
   （`test_every_key_is_paired_and_keeps_its_placeholders` 会拦）；
3. 代码里写 `t("key", n=...)`，不要再硬编码长句。

测试里断言文案时用 `t(...)` 而不是字面量：`apps/nini-cli/tests/conftest.py` 把整套用例的语言钉成
`NINI_LANG=zh`（既有断言都是中文），切换语言的行为由 `tests/test_i18n.py` 单独覆盖。

## 启动与延迟导入

`nini` 的每次调用都从 `nini_cli.app:run` 开始。这个入口只导入 `nini_cli`（版本号）和 `sys`，
因此 `nini --version` 在**导入 Typer、`nini_core`、`nini_client` 之前**就回答完并退出。

### 谁在什么时候被导入

| 路径 | 导入的东西 | 实测（本机，中位数） |
| --- | --- | --- |
| `nini --version` | 解释器 + `nini_cli/__init__` | **≈12.6 ms**（解释器本身 11.8 ms） |
| `nini --help` | 再加 `typer` + `rich` + `i18n` 目录 | ≈41 ms |
| `nini status` | 再加该命令模块（`nini_client` / `httpx` / `nini_protocol`） | ≈0.31 s（服务在线） |
| `nini <任一命令>` | 只导入**这一个**命令的模块 | 其它命令不导入 |
| `nini`（无子命令，TTY） | `service_boot` → `tui_main` → `textual` | 只有 TUI 这条路付 TUI 的钱 |

命令表在 `nini_cli/cli.py::_COMMANDS`：每一行是
`(名字, 模块, 属性, help 的 i18n key, 是否子命令组)`，**顺序就是 `nini --help` 的顺序**。
`nini_cli/lazy.py` 给每个命令装一个 `LazyCommand` 占位符（带名字与已本地化的一行说明），
click 在 `resolve_command()` —— 「用户点了这个名字」和「为它建 Context」之间唯一的钩子 —— 里
调 `LazyCommand.resolve()`，真正 `import` 该模块并换成真命令。由此有两条不变量：

- `nini --help` 的名字、顺序、说明都来自占位符，**不导入任何命令模块**；
- 解析过的命令会替换占位符（同一次调用里不重复导入）。

占位符是 `TyperGroup` 的子类，通过 `typer.Typer(cls=...)` 挂上去 —— `typer.testing.CliRunner`
和 `Typer.__call__` 都会自己调 `typer.main.get_command(app)`，所以占位符必须在 Typer 构建出的
group 里，而不是事后再改一个 group 实例。

`nini_cli.app` 还提供 `_is_tty()`（TUI 分支用）和模块级 `__getattr__`：`from nini_cli.app import app`
（测试与嵌入方）取到的是真正的 Typer 应用，但**只有真的用到 `app` 时**才导入它。

### `status` 的等待时间

`nini status` 的三个探测互相独立，用 `asyncio.gather` **并行**跑：

| 探测 | 端点 |
| --- | --- |
| 服务健康 | `GET /health` |
| 服务信息 + `last seq` | `GET /api/info`（成功后接着 `GET /api/sessions?limit=1` + `GET /api/sessions/<id>/snapshot`） |
| 中继 | `GET /api/relay/status`（走 `relay_api`，自带连接） |

每个探测有 `PROBE_TIMEOUT = 1.5 s` 的硬上限（`nini_cli/commands/status.py`），超时按「连不上」
渲染（`auth ✗ 1.5 秒内没有响应`），不再累积 30 s 的默认超时。离线时总耗时上限因此是
**一个探测上限 + 令牌解析**，实测：端口拒绝 ≈0.24 s，黑洞地址 ≈2.7 s（含下面那条令牌解析的
≈1.0 s），都 < 5 s。输出内容与顺序不变（`service` / `endpoint` / … / `语言`）。

**已知残余成本**：`client_for()` 里的令牌解析（`projects.host_token()`）在存在两个候选 token 且
给了 URL 时会做一次 TCP 探测（`_host_answers`，0.2 s）加一次带 token 的 `/api/info`（0.5 s）；
主机黑洞时这一步自成 ≈1.0 s。这条不在 `status` 的探测里、对所有命令都生效，改它会动 token 选择
语义，故本次不碰。

### 慢调用的一行反馈

某个子命令开始执行 0.4 s 后仍未结束时，`nini_cli/progress.py` 往 **stderr** 写一行
`正在连接…`（`cli.progress.connecting`）：

- 只写 stderr，stdout 一个字节都不动 —— `--json` 与管道不受影响；
- `--json` 调用、stderr 不是终端（重定向 / CI）、`NINI_NO_PROGRESS=1` 时不打；
- 定时器是 daemon 线程，命令结束时由 `ctx.call_on_close` 取消，所以快命令永远看不到它。

### 排查慢启动

```bash
# 1) 谁被导入了、各花多少
PYTHONPROFILEIMPORTTIME=1 nini --version
python -X importtime -m nini_cli --version

# 2) --version 的健康判据：输出里不应出现 typer / nini_core / nini_client
python -X importtime -m nini_cli --version 2>&1 | grep -E "nini_core|nini_client|typer"

# 3) 冷启动（模拟刚装完、还没有 __pycache__）
PYTHONPYCACHEPREFIX=$(mktemp -d) nini --version
```

`apps/nini-cli/tests/test_lazy_startup.py` 把这条钉住：`--version` 的 `sys.modules` 里没有
`typer` / `nini_core` / `nini_client` / `textual`，`--help` 仍按顺序列出全部命令，`status`
的三个探测并行、离线受上限约束。

### 实测（本机，7 次中位数；冷启动 = 每次全新的 `PYTHONPYCACHEPREFIX`）

| 命令 | 优化前（热） | 优化后（热） | 优化前（冷） | 优化后（冷） |
| --- | --- | --- | --- | --- |
| `nini --version` | 185.3 ms | **12.6 ms** | 816.8 ms | **17.3 ms** |
| `nini --help` | 174.8 ms | **41.3 ms** | 885.2 ms | **217.3 ms** |
| `nini status`（在线） | 308.9 ms | 307.6 ms | 1028.6 ms | 989.2 ms |

### 不能再优化的部分

- **解释器本身 ≈11.8 ms**（`python -c pass`，同一台机器同一时刻）。`--version` 已经贴在这个地板上。
- **`--help` 的 41 ms** 里几乎全是 `typer`（≈30 ms）+ `rich.console` 的导入。要让 `--help` 也
  到 12 ms，就得自己写一遍 click 的帮助渲染，不值得。
- **`status` 的 ~0.30 s**：导入 `nini_client`/`httpx`/`rich` ≈100 ms、配置与项目解析 ≈19 ms、
  首条 HTTP 连接 ≈23 ms、relay 探针另开连接 ≈20 ms、`/api/info` 与快照 ≈4 ms、渲染 ≈60 ms。
  探测已并行，串行化收益为零；剩下的都是「要连服务」的固有成本。
- **冷启动的 `status` ≈0.99 s** 主要是 typer / httpx / pydantic 从源码编译字节码，与 `nini` 自己的
  代码无关；装完之后这份成本只付一次（`__pycache__` 落地）。

## 维护约定

- 新增 CLI 子命令或桌面入口时，必须先更新本矩阵对应单元格，再进评审（ADR-0003 的验收项）。
- 新增（或改名）子命令时，同一个 PR 里要在 `nini_cli/cli.py::_COMMANDS` 加/改一行：`--help`
  的顺序、说明与懒加载都从这张表来，漏了它就既不出现在帮助里也调不到（`test_lazy_startup.py`
  按 `EXPECTED_COMMANDS` 把顺序钉住）。
- 只有实际能跑通的路径才标 ✅；部分可用标 ⚠️ 并写清缺口；未实现一律 `TODO(...)`，不写「即将支持」。
