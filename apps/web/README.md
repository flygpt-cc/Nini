# @nini/web — Nini 控制台

Nini 的远端 Web 控制台：接 `nini-service` 的 REST + WS，读同一份事件流，浏览器里完成
会话管理、流式对话、工具调用、权限审批、文件读写/diff 与终端操作。

协议真源：`docs/nini/protocol/20261202-nini-contract-v1.md`（v1.1，含 snapshot 与 `{items}` 包络）。

## 快速开始

```bash
# 1) 起 service（另一个仓库/终端，默认 127.0.0.1:4096）
pnpm dev:service

# 2) 起控制台（Vite，5173）
pnpm -C apps/web dev

# 3) 浏览器打开
open http://localhost:5173/
```

连接页填两项：

- **Service 地址**：`http://127.0.0.1:4096`；Vite dev 下也可留空走同源代理
  （`vite.config.ts` 已把 `/health`、`/api`、`/ws` 转发到 `127.0.0.1:4096`，含 WS upgrade）。
- **Token**：`cat ~/.nini/token` 的内容。

连接流程：先 `GET /health`，再 `GET /api/info`（校验协议版本），成功后存 `localStorage`
（key `nini.web.connection`），刷新页面会自动重连。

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
- **会话列表**：新建（可填标题）、切换、删除；状态点表示 `idle / running / error`。
- **对话区**：用户消息、assistant 流式文本（`part.delta` 增量拼接）、GFM markdown、
  工具卡片（等待/运行中/完成/失败，点开看输入输出与耗时）。运行中显示「停止」→ `POST /abort`。
  Enter 发送，Shift+Enter 换行。
- **权限弹窗**：收到 `permission.requested` 立即弹出，展示工具名、标题、`payload`；
  允许/拒绝后按钮锁定，`permission.resolved` 到达时用 toast 显示「已由 cli/web/mobile 允许/拒绝」。
- **文件面板**：树形懒加载浏览；点文件打开只读预览；「编辑」保存时带 `expected_hash`，
  409 冲突会提示重新加载；「Diff」读 `/api/files/diff` 并按 unified diff 着色渲染。
- **终端面板**：`POST /api/pty` 建 PTY，`/api/pty/{id}` WS 双向；xterm.js + FitAddon，
  面板尺寸变化自动 `resize`，断线显示遮罩与「重新连接」。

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

## SDK 状态

`@nini/sdk-ts` 目前只有 `NiniClient` 骨架（无传输实现），所以 REST/WS 客户端暂时写在
`src/lib/api.ts`，文件头标记 `TODO(N8): swap to @nini/sdk-ts`。`Transport` 接口刻意与
预期 SDK 表面一致，后续替换只改这一个文件（`src/lib/mock.ts` 实现同一接口）。

## 目录

```
src/
  App.tsx                 路由（/connect、/），连接引导与守卫
  components/
    ConnectPage.tsx       连接页（地址 + token + mock 入口）
    AppLayout.tsx         顶栏 / 会话列表 / 对话区 / 右侧面板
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
    api.ts                Transport 接口 + fetch/WS 实现（TODO(N8)）
    mock.ts               ?mock=1 的假 service
    parse.ts              契约 payload 的容错解析
    types.ts              协议类型 mirror（1:1 契约 v1.1）
    format.ts             时间/JSON 小工具
    diff.d.ts             diff@7 的本地类型垫片（无 @types/diff）
  store/
    events.ts             事件 reducer（幂等、按 id upsert）+ 历史合并
    useStore.ts           单一 zustand store 与全部动作
```

## 开发与验收

```bash
pnpm -C apps/web build            # tsc --noEmit && vite build
pnpm -C apps/web exec eslint src  # 0 error
pnpm -C apps/web dev              # http://localhost:5173
```

已知取舍：`diff` 依赖无类型、无 `@types/diff`（锁文件冻结），用 `src/lib/diff.d.ts`
声明所用两个函数；代码高亮未引入重型高亮库，靠 CSS 呈现。
