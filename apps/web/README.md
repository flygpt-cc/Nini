# @nini/web — Nini 控制台

Nini 的远端 Web 控制台：接 `nini-service` 的 REST + WS，读同一份事件流，浏览器里完成
会话管理、流式对话、工具调用、权限审批、文件读写/diff 与终端操作。

两种连接模式，业务代码无感知：

| 模式 | 适用                                            | 传输                                  |
| ---- | ----------------------------------------------- | ------------------------------------- |
| 直连 | 浏览器能直接访问 service（本机 / 同网段 / VPN） | REST + `/ws`（+ `/api/pty/{id}`）     |
| 中继 | service 在 NAT 后，只能主动外联                 | 一条 relay WS 桥，REST 自动降级为 RPC |

协议真源：`docs/nini/protocol/20261202-nini-contract-v1.md`（v1.2，含 §14 relay 接入与 §15 WS RPC）。
relay 帧格式见 `apps/nini-relay/README.md`。

## 快速开始

```bash
# 1) 起 service（另一个仓库/终端，默认 127.0.0.1:4096）
pnpm dev:service

# 2) 起控制台（Vite，5173）
pnpm -C apps/web dev

# 3) 浏览器打开
open http://localhost:5173/
```

### 直连模式

连接页「直连」页签填两项：

- **Service 地址**：`http://127.0.0.1:4096`；Vite dev 下也可留空走同源代理
  （`vite.config.ts` 已把 `/health`、`/api`、`/ws` 转发到 `127.0.0.1:4096`，含 WS upgrade）。
- **Token**：`cat ~/.nini/token` 的内容。

连接流程：先 `GET /health`，再 `GET /api/info`（校验协议版本），成功后存 `localStorage`
（key `nini.web.connection`），刷新页面会自动重连。

### 中继模式（service 在 NAT 后）

1. service 侧配置 relay 并启动（`~/.nini/machine.json` 的 `relay_url / machine_id / machine_key`，
   见 contract §14）；service 会主动 `wss://<relay>/v1/agent` 上线。
2. 在 service 所在机器执行 `nini pair`，拿到 **6 位配对码**（TTL 300s）。
3. 浏览器连接页切到「中继（NAT 穿透）」，填：
   - **Relay 地址**：relay 根地址，如 `wss://relay.example.com`（`http(s)` 会自动换成 `ws(s)`；
     粘 `.../v1/client` 也能识别）
   - **配对码**：`nini pair` 打印的 6 位数字
4. 点「通过中继连接」。成功后顶栏显示 **「中继 · <machine_id>」**，状态条与 seq 含义和直连一致。

配对码会失效，所以**不会**用它做页面刷新后的自动重连（relay 地址会留在表单里）；重新输入新码即可。
同一台机器可被多个客户端同时接入，一个码可多人用（V1 不做单次使用）。

### Mock 模式（无后端演示全部界面）

```bash
pnpm -C apps/web dev
open 'http://localhost:5173/?mock=1'
```

也可以用连接页的「进入 Mock 演示」按钮。Mock 是一个同接口的内存实现
（`src/lib/mock.ts`），提供：

- 两个预置会话 + 历史消息（含 markdown 与已完成的工具卡片）
- 发送任意消息 → 逐字流式回复（`part.delta`）+ 工具调用（`tool.call`/`tool.result`）
- 消息里出现 **删除 / 权限 / permission / delete / approve** → 弹权限弹窗，
  允许后继续流式输出「已按授权删除 …」
- 文件树、只读预览、编辑保存（`PUT` + `expected_hash`）、未提交 diff
- 可交互的假 shell（`help` / `ls` / `pwd` / `date` / `echo` / `clear`）

Mock 数据只在内存里，刷新页面即重置。

## 界面与用法

```
┌ 顶栏：工作区路径 · 连接状态 + lastSeq · 文件/终端开关 · 断开 ┐
│ 会话列表      │ 对话区                          │ 右侧面板     │
└──────────────┴────────────────────────────────┴─────────────┘
```

- **连接状态条**：`已连接 / 连接中 / 重连中 / 已断开 / 连接失败`，并显示已应用的最大
  `seq`。断线后按 1s→2s→4s→8s→30s 指数退避重连，携带 `?since=<lastSeq>` 补发，
  补发超限收到 `resync.required` 时用 snapshot 重建后按新 `last_seq` 重连。
  中继模式下顶栏额外显示「中继 · <machine>」；不可恢复的断开（码过期/机器离线）会显示
  红色提示条与「重新配对」按钮。
- **会话列表**：新建（可填标题）、切换、删除；状态点表示 `idle / running / error`。
- **对话区**：用户消息、assistant 流式文本（`part.delta` 增量拼接）、GFM markdown、
  工具卡片（等待/运行中/完成/失败，点开看输入输出与耗时）。运行中显示「停止」→ `POST /abort`。
  Enter 发送，Shift+Enter 换行。
- **权限弹窗**：收到 `permission.requested` 立即弹出，展示工具名、标题、`payload`；
  允许/拒绝后按钮锁定，`permission.resolved` 到达时用 toast 显示「已由 cli/web/mobile 允许/拒绝」。
- **文件面板**：树形懒加载浏览；点文件打开只读预览；「编辑」保存时带 `expected_hash`，
  409 冲突会提示重新加载；「Diff」读 `/api/files/diff` 并按 unified diff 着色渲染。
  中继模式下超过 2 MiB 的文件不再渲染，提示「文件过大，请用 CLI 查看」。
- **终端面板**：`POST /api/pty` 建 PTY，`/api/pty/{id}` WS 双向；xterm.js + FitAddon，
  面板尺寸变化自动 `resize`，断线显示遮罩与「重新连接」。PTY 需要独立 WS，**中继模式不可用**，
  面板会直接显示原因（请用直连或 CLI）。

## 协议实现要点

- **冷启动**（v1.1）：先 `GET /api/sessions/{id}/snapshot` 拿
  `{session, messages(带 parts), last_seq}` 渲染历史，再用 `?since=last_seq` 接 WS；
  老服务没有 snapshot 时回退到 `/messages`。
- **列表包络**：`/api/sessions` 解析 `{items:[...]}`，同时兼容 v1 的裸数组。
- **幂等**：store 记录 `lastSeq`，`seq <= lastSeq` 的事件直接丢弃，重放/双连接不会重复渲染。
  未识别事件类型一律忽略，不崩。
- **类型对齐 v1.1**：`Session.cwd/model: string | null`；`Message.role` 只有
  `user|assistant|system`；`Usage` 字段全可选；`PermissionRequest.message_id` 可为 null；
  `part.delta` 与笔误 `message.part.delta` 都接受。

### Transport 抽象

业务代码（store、各面板）只依赖 `Transport` 接口，不知道当前是哪种模式：

```
src/lib/
  transport.ts   Transport / HttpError / 连接配置与 localStorage / base64 编解码 / 体积上限常量
  http.ts        HttpTransport（REST + /ws + /api/pty）+ NiniSocket
  relay.ts       RelayTransport + RelayChannel（桥接帧、RPC、resume、心跳、重连）
  api.ts         桶文件 + createTransport(config, hooks)
```

`createTransport` 按 `config.mode` 选实现；`Transport.dispose?()` 在断开时释放 socket/定时器。

### 中继模式实现细节

- **帧**：`wss://<relay>/v1/client?code=<6位>`；收 `{"t":"route","machine","ch"}` 视为就绪，
  `{"t":"frame","ch","payload":base64}` 解出业务 JSON；发出去统一包成
  `{"t":"frame","ch","payload":btoa(utf8)}`（浏览器内置 `btoa` + `TextEncoder`，无新依赖）。
- **RPC 降级**（contract §15）：中继模式下所有 REST 调用变成
  `{"type":"rpc","id","method","path","body"}`，按 `id` 等 `{"type":"rpc.result","id","status","body"}`；
  30s 超时；非 2xx 抛出与 HTTP 完全同形的 `HttpError(status, message, body)`，所以 `FilePanel`
  的 409 冲突处理等逻辑不用改。
  `/health` 在 `/api/` 之外（RPC 只允许 `/api/*`），中继模式的健康检查用 `GET /api/info` 代替。
- **resume（100ms 约定）**：service 收到 relay `open` 后默认 `since=0` 全量补发；客户端在
  `route` 到达后**同步**发 `{"type":"resume","since":<lastSeq>}`（本地单跳，远小于 100ms），
  service 改为只发 `> since` 的增量。**首次连接没有本地 lastSeq，不发 resume**，走全量补发。
  老 service 若不认识该帧会回 `error(unsupported, …resume…)`，客户端静默忽略并退化到全量重放
  （`seq` 去重保证不重复渲染）。
- **心跳与重连**：业务层 ping 25s（relay 对机器 60s 无流量就踢，ping 同时保活与探活）；
  65s 没有任何入站帧则主动断开重连；断线按 1s→2s→4s→8s→16s→30s 退避，重连后同样带 `since`。
- **体积上限**：relay 单帧 8 MiB（RPC body 超限直接 413，不把 relay 打断）；文件读取另设
  **2 MiB** 上限，超过时不渲染，面板提示「文件过大，请用 CLI 查看」。
- **错误映射**：`invalid_code`（码错/过期）、`machine_offline`（service 没上线）、
  `machine_replaced`、`rate_limited` 视为不可恢复 → 状态条「连接失败」+ 顶栏红色提示条
  「中继连接已断开：<原因>」+「重新配对」按钮；其余（`bad_channel` 等）自动重连。
- **PTY 不支持**：终端要求独立 WS，中继模式下建 PTY 直接返回 501，面板显示原因。
- **状态展示**：顶栏徽标「中继 · <machine>」；中继断开时连接页/提示条都会给出原因。

## SDK 状态

`@nini/sdk-ts` 已经是一个可用的**直连**客户端（`NiniClient`：REST + `/ws` + 重连 + 事件
异步迭代），但它没有 relay 桥接/RPC 能力，而控制台必须两种模式共用一套 `Transport`。
所以 REST/WS/relay 客户端仍写在 `src/lib/{transport,http,relay}.ts`（`transport.ts` 头部保留
`TODO(N8)`）。

收敛路径：把 `RelayChannel`（桥接帧 + RPC 降级 + resume）挪进 SDK，让 `NiniClient` 支持
`{mode: 'direct' | 'relay'}`，再把 `http.ts` / `relay.ts` 换成对 SDK 的薄适配层；
`Transport` 接口与 `src/lib/mock.ts` 不需要改。

## 目录

```
src/
  App.tsx                 路由（/connect、/），连接引导与守卫
  components/
    ConnectPage.tsx       连接页（直连 / 中继页签 + 地址/配对码 + mock 入口）
    AppLayout.tsx         顶栏 / 会话列表 / 对话区 / 右侧面板 / 中继断开提示条
    SessionList.tsx       会话列表
    ChatView.tsx          消息流、part 渲染、自动吸底
    Markdown.tsx          GFM 渲染
    ToolCard.tsx          工具调用卡片
    Composer.tsx          输入框 + 发送/停止
    PermissionModal.tsx   权限审批弹窗
    FilePanel.tsx         文件树 / 编辑器 / diff 视图
    TerminalPanel.tsx     xterm + FitAddon + pty
    StatusPill.tsx        连接状态与 lastSeq
    Toasts.tsx            提示
  lib/
    transport.ts          Transport 接口 + HttpError + 连接配置/存储 + 体积常量（TODO(N8) 换 SDK）
    http.ts               直连实现：fetch REST + /ws + /api/pty
    relay.ts              中继实现：桥接帧、RPC 降级、resume、心跳重连
    api.ts                桶文件 + createTransport
    mock.ts               ?mock=1 的假 service
    parse.ts              契约 payload 的容错解析
    types.ts              协议类型 mirror（1:1 契约 v1.1）
    format.ts             时间/JSON 小工具
    diff.d.ts             diff@7 的本地类型垫片（无 @types/diff）
  store/
    events.ts             事件 reducer（幂等、按 id upsert）+ 历史合并
    useStore.ts           单一 zustand store 与全部动作（模式无感知）
scripts/
  e2e-relay-web.mjs       真 relay + 假 service + CDP：配对→RPC→权限→resume 重连→离线提示
  e2e-direct-web.mjs      直连（REST+WS 假 service）与 mock 回归
  e2e-real-service.mjs    真 service（直连 + 经 relay）+ 真写工具/权限/文件/PTY
  lib/e2e-harness.mjs     静态服务 / Chrome CDP / 断言脚手架
```

## 开发与验收

```bash
pnpm -C apps/web build            # tsc --noEmit && vite build
pnpm -C apps/web exec eslint src  # 0 error
pnpm -C apps/web dev              # http://localhost:5173

# e2e（无头 Chrome + CDP，需要本机 Chrome；E2E_SKIP_BUILD=1 可复用 dist）
node apps/web/scripts/e2e-relay-web.mjs    # 真实 nini-relay + 假 service + RPC/resume
node apps/web/scripts/e2e-direct-web.mjs   # 直连 REST/WS 回归 + mock 回归
node apps/web/scripts/e2e-real-service.mjs # 真 service：直连 + 中继各跑一遍（make e2e-web）
```

`e2e-real-service.mjs` 会起真实的 `nini_service`（`nini_core` runtime + sqlite），只把**模型**
换成本地 OpenAI 兼容 SSE（确定性回合），因此 `write` 工具、审批、文件读写、PTY 全部是生产
代码路径；中继段再起真实 `nini_relay`，控制台的 REST 调用全部降级为 RPC。

`e2e-relay-web.mjs` 会自己 `uv run nini-relay` 起一个随机端口的真 relay（约 10s 冷启动），
假 service 只实现 WS 桥上的服务协议、**没有任何 HTTP 端口**，所以跑通即证明控制台走的是 RPC。
两个脚本都会打印 `PASS/FAIL` 计数，退出码非 0 即失败。

已知取舍：`diff` 依赖无类型、无 `@types/diff`（锁文件冻结），用 `src/lib/diff.d.ts`
声明所用两个函数；代码高亮未引入重型高亮库，靠 CSS 呈现。
