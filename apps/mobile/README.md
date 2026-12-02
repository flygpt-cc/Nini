# Nini Mobile（Expo / React Native）

Nini 的移动端远端控制台：连上 `nini-service`（直连或经 `nini-relay` 配对），看会话、看实时流、批权限、只读浏览文件。

- Expo SDK 58 · React Native 0.88 · React 19 · TypeScript
- 无路由依赖（手写屏幕切换），无 SDK 依赖（`packages/nini-sdk-ts` 目前只有骨架，见 `src/api/client.ts` 头部 `TODO(N8)`）

## 目录结构

```
apps/mobile
├── App.tsx                     # 屏幕切换 + 连接条（connect / sessions / chat / files）
└── src
    ├── api
    │   ├── types.ts            # 契约 v1 + v1.1 的协议类型（手抄，TODO(N8) 换 SDK）
    │   ├── client.ts           # REST 客户端（fetch），错误统一 NiniHttpError
    │   ├── ws.ts               # WS 客户端：since 重放、指数退避、relay 桥接帧、心跳看门狗
    │   ├── base64.ts           # relay payload 的 UTF-8 ↔ base64（Hermes 无 atob/btoa）
    │   └── config.ts           # 连接配置的 AsyncStorage 持久化
    ├── store
    │   ├── reducer.ts          # 事件 → 状态（按 seq 幂等）、snapshot 合并
    │   ├── selectors.ts        # 排序 / 取数 / 时间格式化
    │   └── StoreProvider.tsx   # 客户端 + socket + reducer 的唯一入口，screens 只依赖它
    ├── components              # ConnectionBar / MessageBubble / ToolCard / PermissionBar / ErrorBanner
    └── screens                 # ConnectScreen / SessionsScreen / ChatScreen / FilesScreen
```

## 启动

前置：`nini-service` 已启动，`~/.nini/token` 可读（`token` 就是文件内容）。

### 1) 模拟器（推荐，最快的冒烟方式）

```bash
pnpm -C apps/mobile start            # Metro，默认 8081
# 另开一个终端，把 Expo Go 指向 Metro：
xcrun simctl openurl booted 'exp://127.0.0.1:8081'
```

> `pnpm -C apps/mobile start -- --ios` 依赖 `osascript` 去激活 Simulator.app；在无 Automation 权限的
> 终端里会报 `System Events ... non-zero code: 1`。用上面的 `simctl openurl` 可以绕过，效果一致。
> 首次需要装 Expo Go：`curl` 不到时先手动装一次 `Expo Go.app`，或用 `expo start --ios` 让它自动下载
> （下载成功后即使随后崩溃，Expo Go 已装上）。

### 2) 直连 service

连接页选「直连 service」：

| 字段 | 值 |
|---|---|
| Service 地址 | 模拟器：`http://127.0.0.1:4096`；真机：`http://<Mac 局域网 IP>:4096`（service 需 `--host 0.0.0.0`） |
| Token | `cat ~/.nini/token` |

点「连接」→ 顶部条变「在线 · <机器名>」即成功。配置写入 AsyncStorage，下次启动自动重连。

### 3) 经 relay 配对

1. 电脑上 `nini pair` 拿到 6 位码（300s 有效）。
2. 连接页切到「relay 配对」：
   - Relay 地址：`wss://<relay 域名>`（本地调试可 `ws://127.0.0.1:PORT`）
   - 配对码：6 位数字
3. 成功后顶部条显示「在线 · <机器名> · 已路由到机器」。

**relay 模式的功能边界**：契约 v1 §6 只定义 WS 桥接帧，**没有**在 relay 上定义 REST。
因此 relay 模式下只能读事件流（会话、消息、工具、审批请求都能看到），
发送消息 / 停止回合 / 审批 / 文件浏览会提示「需要直连 service」。要等 relay 补上请求通道（或 ADR）才可放开。

## 协议适配（契约 v1 + v1.1）

| 契约 | 实现位置 |
|---|---|
| 事件信封 + 单调 `seq` | `src/api/types.ts`、`src/store/reducer.ts` |
| WS `?since=` 重放 / 断线重连 | `src/api/ws.ts`（`seqRef` 由 provider 与 reducer 同步推进） |
| `resync.required` → snapshot 重建 | `StoreProvider`（`epoch` 自增，打开中的会话重新拉 snapshot） |
| `GET /api/sessions/{id}/snapshot` 冷启动 | `StoreProvider.openSession()`，`last_seq` 直接作为 WS 游标 |
| 列表 `{ items: [...] }` | `client.ts` 的 `unwrapItems`（裸数组仍兼容） |
| `Session.cwd/model: string \| null` | `client.ts#normalizeSession`，UI 用 `—` 兜底 |
| `Message.parts` 仅 REST 携带 | `normalizeMessage` / `reducer.mergeMessages`（WS 消息不会覆盖已有 parts） |
| `part.delta` 流式增量 | `reducer.appendDelta`，重放去重靠 seq |
| `tool.call` / `tool.result` | `reducer.withToolState` + `components/ToolCard.tsx` |
| `permission.requested` / `resolved` | `components/PermissionBar.tsx` → `POST /api/permissions/{id}` |
| `v > 1` 拒写 | reducer 置 `protocolTooNew`，聊天页与文件页显示升级提示 |

幂等要点：同一事件流重放两次，文本不会重复（seq 门禁）；`part.updated` 是整块替换；
`message.completed` / `heartbeat` / `pty.*` / `file.changed` 不改变渲染状态。

## 已知限制 / 待办

| 项 | 说明 |
|---|---|
| `@nini/sdk-ts` | 目前只有 `PROTOCOL_VERSION` 与空 `NiniClient`，且未 link 到 node_modules；N8 落地后把 `client.ts`/`ws.ts` 换成 SDK |
| relay 上的 REST | 契约 v1 §6 未定义，relay 模式目前只读（见上） |
| Android 明文 HTTP | 需 `usesCleartextTraffic`（expo-build-properties 插件 + 重新 prebuild）；iOS 已通过 `ios.infoPlist.NSAllowsLocalNetworking` 放开本地明文 |
| 真机 | 未做真机验证，仅 iOS 27.2 模拟器（iPhone 18 Pro）冒烟 |
| 未实现 | 附件上传、PTY 终端、文件编辑（只读即可）、多会话并行流（同一时刻只订阅全局事件流） |

## 本地验证

```bash
pnpm -C apps/mobile exec tsc --noEmit
pnpm -C apps/mobile exec expo export --platform ios --output-dir /tmp/nini-mobile-export
```

两者都应为 0 退出码；export 产物是 Hermes 字节码 + metadata。
