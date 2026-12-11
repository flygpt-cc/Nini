# Nini Mobile（Expo / React Native）

Nini 的移动端远端控制台：连上 `nini-service`（直连或经 `nini-relay` 配对），看会话、看实时流、发消息、批权限、只读浏览文件。

> 契约 v1.2 §15 起，relay 模式**可写**：所有 REST 调用自动降级为同一条 WS 上的 `rpc` 帧，
> 业务层（screens / store）与直连模式完全共用一套方法。

- Expo SDK 58 · React Native 0.88 · React 19 · TypeScript
- 无路由依赖（手写屏幕切换）；尚未接 `@nini/sdk-ts`（SDK 已有直连 `NiniClient`，但 relay 桥接/RPC 还没并进去，见 `src/api/client.ts` 头部 `TODO(N8)`）

## 在手机上安装（OTA，不用连 USB）

脚本会把 Release 包签名打包成 `.ipa`、传到服务器并刷新固定入口，手机在任何网络下
打开链接即可安装（不需要 Mac 在旁边，也不需要手机连着电脑）：

```bash
./scripts/ios-ota.sh --device <UDID>      # 无参数时自动选第一台连着的 iPhone
```

- 固定入口：<https://nini.flygpt.cc/ios.html>（页面显示版本 / 构建号 / commit / 构建时间 / 有效期）
- 版本号只来自 `app.json` 的 `expo.version` 与 `Info.plist` 的 `CFBundleVersion`，统一由
  `scripts/release.sh` bump；本脚本只读不写。
- 每次上传落到 `/dl/ios/<version>-<日期>-<短 sha>/`，重名自动 `-r2`、`-r3`，不覆盖旧包。
- 免费个人开发者账号的 profile **7 天过期**：过期前重跑脚本，入口 URL 不变。
- 首次安装后如提示「未受信任的开发者」：设置 → 通用 → VPN与设备管理 → 信任
  `jerryxu521@gmail.com`。
- `--dry-run` 只打包不上传；`--skip-build` 复用 `ios/build-release`；`--no-pointer` 只上传不切入口。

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
    │                           # Markdown（assistant 文本，自写小解析器，无重型依赖）
    ├── markdown                # parse.ts：标题 / 列表 / 代码块 / GFM 表格 / 行内样式 / 链接（纯函数，可 node 单测）
    ├── terminal                # ansi.ts（ANSI/\r/\b → 纯文本）/ input.ts（行提交）/ size.ts（cols×rows）
    └── screens                 # ConnectScreen / SessionsScreen / ChatScreen / FilesScreen / TerminalScreen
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

| 字段         | 值                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------- |
| Service 地址 | 模拟器：`http://127.0.0.1:4096`；真机：`http://<Mac 局域网 IP>:4096`（service 需 `--host 0.0.0.0`） |
| Token        | `cat ~/.nini/token`                                                                                 |

点「连接」→ 顶部条变「在线 · <机器名>」即成功。配置写入 AsyncStorage，下次启动自动重连。

### 3) 经 relay 配对

1. 电脑上 `nini pair` 拿到 10 位 Crockford 码（如 `7K3QF-M9XZ2`，300s 有效）。
2. 连接页切到「relay 配对」：
   - Relay 地址：`wss://<relay 域名>`（本地调试可 `ws://127.0.0.1:PORT`）
   - 配对码：10 位 Crockford（`XXXXX-XXXXX`）
3. 成功后顶部条显示「在线 · relay · WS RPC · <机器名> · 已路由到机器 · WS RPC 可写」。

**relay 模式的能力（契约 v1.2 §15）**：读到 `route` 帧后拿到 `ch`，之后所有 REST 调用
（会话列表 / 新建 / 删除、snapshot、消息、发消息、停止、审批、文件树 / 文件内容）都变成
同一条 WS 上的 `rpc` 帧，与事件流共存；服务端按 id 回 `rpc.result`，客户端按 id 匹配。

```
client → service  {"type":"rpc","id":"<uuid>","method":"POST","path":"/api/sessions/ses_1/prompt","body":{"text":"hi"}}
service → client  {"type":"rpc.result","id":"<uuid>","status":200,"body":{"message_id":"..."}}
```

- 30s 无响应 → 超时（`rpc_timeout`），错误条带「可重试」标记；
- 连接/通道断开 → 所有未完成请求立刻 reject（`rpc_disconnected`），不会挂到超时；
- `path` 必须 `/api/` 开头，`/api/pty` 被客户端拒绝（PTY 仍走独立 WS），body 上限 8 MiB；
- 先于 `route` 发出的调用会得到 `rpc_offline`（可重试），UI 以 `phase === 'online'` 作为写入门禁。

**replay 握手（service 约定）**：relay 通道打开（`route`）后，service 默认 `since=0` 全量补发。
客户端在同一 tick 内（远小于 100ms）发 `{"type":"resume","since":<lastSeq>}`；service 收到后只发增量，
超时 100ms 则按全量模式处理。**首次连接**（本地 `lastSeq = 0`，例如 App 冷启动）不发 `resume`，直接吃全量。
本地游标只在进程内保存（`seqRef`），进程重启后即视为首次连接。

边界：RPC 只替代 REST，不替代事件流；写成功与否仍以事件（`message.created` 等）为准。

## 协议适配（契约 v1 + v1.1）

| 契约                                     | 实现位置                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| v1.2 §15 WS RPC                          | `src/api/rpc.ts`（`RpcClient` + `RelayTransport`）、`ws.ts#sendServiceFrame`     |
| Transport 缝（HTTP / relay）             | `client.ts#ApiTransport` / `HttpTransport`；`StoreProvider.connect()` 按模式选择 |
| 事件信封 + 单调 `seq`                    | `src/api/types.ts`、`src/store/reducer.ts`                                       |
| WS `?since=` 重放 / 断线重连             | `src/api/ws.ts`（`seqRef` 由 provider 与 reducer 同步推进）                      |
| `resync.required` → snapshot 重建        | `StoreProvider`（`epoch` 自增，打开中的会话重新拉 snapshot）                     |
| `GET /api/sessions/{id}/snapshot` 冷启动 | `StoreProvider.openSession()`，`last_seq` 直接作为 WS 游标                       |
| 列表 `{ items: [...] }`                  | `client.ts` 的 `unwrapItems`（裸数组仍兼容）                                     |
| `Session.cwd/model: string \| null`      | `client.ts#normalizeSession`，UI 用 `—` 兜底                                     |
| `Message.parts` 仅 REST 携带             | `normalizeMessage` / `reducer.mergeMessages`（WS 消息不会覆盖已有 parts）        |
| `part.delta` 流式增量                    | `reducer.appendDelta`，重放去重靠 seq                                            |
| `tool.call` / `tool.result`              | `reducer.withToolState` + `components/ToolCard.tsx`                              |
| `permission.requested` / `resolved`      | `components/PermissionBar.tsx` → `POST /api/permissions/{id}`                    |
| `v > 1` 拒写                             | reducer 置 `protocolTooNew`，聊天页与文件页显示升级提示                          |

幂等要点：同一事件流重放两次，文本不会重复（seq 门禁）；`part.updated` 是整块替换；
`message.completed` / `heartbeat` / `pty.*` / `file.changed` 不改变渲染状态。

## iPad 布局（按窗口宽度，不按机型）

`App.tsx` 用 `useWindowDimensions()` 取窗口宽度，交给纯函数 `src/layout/breakpoints.ts` 判定：

| 窗口宽度   | 布局                   | 侧栏                                                          |
| ---------- | ---------------------- | ------------------------------------------------------------- |
| `< 700pt`  | 单列（原来的手机布局） | 无                                                            |
| `>= 700pt` | 两栏：会话栏 + 会话    | 300–320pt（700pt 时 300，宽屏封顶 320），可收起为 56pt 图标栏 |

- 断点只看宽度：iPad 竖屏 1024/834、横屏 1366、iPadOS 26 的窗口化（1/3 ≈ 375pt）走同一套代码。
- 宽度变化（旋转、拖拽窗口）只重渲染：`ChatScreen` 在两栏/单列里位于同一个树位置，不改 `key`，
  所以 FlatList 不重建、滚动位置不丢；`StoreProvider` 在 Shell 之上，socket 不会重连。
- 会话行抽到 `components/SessionRow.tsx`（`onHoverIn` 悬停、选中态有 indigo 竖条），
  列表抽到 `components/SessionList.tsx`，手机列表与 iPad 侧栏共用。
- 命令面板 `components/CommandPalette.tsx`：`⌘K` 或侧栏/工具栏的 chip 打开，输入即筛选，
  回车执行第一项、`Esc` 关闭。
- 键盘：`src/keyboard/useKeyboardInset.ts` 已在横屏/分屏下按窗口高度重算，输入框不会被键盘压住。

### 硬件快捷键的实现程度（重要）

| 快捷键        | 状态                                                  |
| ------------- | ----------------------------------------------------- |
| `⌘K` 命令面板 | 面板与映射已实现；iPad 上**按键本身需要原生桥**，见下 |
| `⌘N` 新建会话 | 同上（侧栏 `+ New` 可点）                             |
| `⌘⏎` 发送     | 同上（Send 可点）                                     |
| `Esc` 停止    | 同上（Stop 可点）                                     |

RN 0.88 的 iOS Fabric **不派发** `View.onKeyDown`（`ViewPropTypes` 里只有类型），
`TextInput.onKeyPress` 只给 `{text, eventCount}`、没有修饰键，所以 `⌘` 组合在 JS 层拿不到。
`src/shortcuts/keys.ts` 把按键映射做成纯函数（有单测），`useHardwareShortcuts` 在 web 上绑 DOM
`keydown`，并为将来的原生模块留了 `globalThis.NiniKeyCommands` 订阅接口；iOS 真机/模拟器上
该 hook 返回 `supported: false`，界面靠可点的 chip / 按钮保证四个动作都能完成。

### 未做

- 拖拽文件到输入框插入 `@path`：RN 0.88 iOS 没有 `onDrop`/拖放 API 封装，需要原生
  `UIDropInteraction`；现有的 `@` 补全（输入 `@` 搜索文件）可继续用。
- 真机：只在 iOS 27.2 模拟器验证（iPad Pro 13"/11"、iPhone 18 Pro），见
  `docs/store/assets/ipad/README.md`。

## 已知限制 / 待办

| 项                | 说明                                                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `@nini/sdk-ts`    | SDK 已是可用的直连客户端，但 relay 桥接/RPC 尚未并入；移动端保留自带 `client.ts`/`ws.ts`（`TODO(N8)`），等 SDK 支持 relay 后统一         |
| relay 上的 REST   | 已由 v1.2 §15 的 WS RPC 覆盖；service 侧需实现 `type: "rpc"` 的派发（本仓库另一模块）                                                    |
| 文件预览上限      | relay 单帧上限 8 MiB，但移动端预览仍限制 **1 MiB**（`FILE_PREVIEW_MAX_BYTES`）；超出提示「文件过大，请用 CLI 查看」，不进入预览          |
| Android 明文 HTTP | 需 `usesCleartextTraffic`（expo-build-properties 插件 + 重新 prebuild）；iOS 已通过 `ios.infoPlist.NSAllowsLocalNetworking` 放开本地明文 |
| 真机              | 未做真机验证，仅 iOS 27.2 模拟器（iPhone 18 Pro）冒烟                                                                                    |
| 未实现            | 附件上传、文件编辑（只读即可）、多会话并行流（同一时刻只订阅全局事件流）                                                                  |

## Demo 模式（App Review 用，Guideline 2.1）

连接页最下方「Try the demo →」进入一个**完全离线**的脚本化演示：预置会话、逐字流式回复、
`write` 工具卡片（pending → completed）、由你点「允许/拒绝」的审批、一条 system 超时拒绝（契约
v1.3 §21），以及一个内存假文件树和文件预览。顶部固定显示「DEMO · Demo · no service」，
「Exit demo」回到连接页。

- 实现：`src/demo/timeline.ts`（脚本数据）+ `src/demo/DemoTransport.ts`（实现 SDK 的
  `Transport` 接口，`kind: 'mock'`）。`StoreProvider.connect({mode:'demo'})` 用
  `NiniClient.fromTransport` 接入，屏幕层没有任何 demo 分支。
- demo 配置不落盘（`loadConfig` 拒绝 `mode:'demo'`），重启不会意外进入演示。
- 验证：`node apps/mobile/scripts/demo-mode.test.mjs`（汇编真实 SDK + demo 源码，用假时钟走完
  时间轴，断言四类事件，并把 `fetch` / `WebSocket` 换成抛错桩后断言调用数为 0）。
- 审核员操作说明与截图：`docs/store/demo-mode.md`、`docs/store/assets/demo-mode/`。

## 文案与 i18n

界面文案统一走 `src/i18n.ts` 的 `t(key, params?)`，与 Web 端同一份接口、同一套 key：

- **key 真源**：`docs/brand/COPY.md` 的 150 条（zh / en 成对）原样落在 `MESSAGES` 里；表格没
  覆盖的界面骨架（字段名、状态词、面板提示）追加在文件末尾，同样用 `t()` 取。
- **语言**：默认跟随系统——设备语言是英文（`Intl` 解析出的 locale 以 `en` 开头）就显示英文，
  其余一律中文。`setLang('zh' | 'en')` 可运行时切换，`NINI_UI_LANG=zh|en` 供 node 测试固定语言。
  只有 React Native 运行时（`navigator.product === 'ReactNative'`）才读设备语言，所以 node 里
  默认是中文，措辞类单测不会随机器语言漂移。
- **占位符**：数字与工具名参数化，`t('notify.permission.multi', { count })`、
  `t('approval.scope.session.sub', { tool })`，不拼字符串。
- **缺失回退**：当前语言缺值 → 回退中文；整个 key 不存在 → 返回 key 本身并（dev 下）打一次
  `console.warn`。
- **边界**：`i18n.ts` 没有任何 import，node 的 type stripping 可直接跑 `scripts/i18n.test.mjs`；
  `store/permission.ts`、`reducer.ts` 这类被测试引用的模块，测试会先用 `tsc` 编到临时目录。

```bash
node apps/mobile/scripts/i18n.test.mjs   # 缺失 key / 插值 / zh↔en 切换
# 英文空状态截图：apps/mobile/screenshots/i18n-sessions-empty-en.png（模拟器系统语言 en_US）
```

演示脚本（`src/demo/timeline.ts`）里的假对话内容属于内容数据，不翻译、不纳入 i18n；
`src/api/network-policy.ts` 的明文 http 校验提示也保留中文（该文件被 node 测试直接 import，
不能引入扩展名依赖）。

## 本地验证

```bash
pnpm -C apps/mobile exec tsc --noEmit
pnpm -C apps/mobile exec expo export --platform ios --output-dir /tmp/nini-mobile-export
node apps/mobile/scripts/relay-rpc.test.mjs     # 假 relay + 假 RPC service
```

三者都应为 0 退出码；export 产物是 Hermes 字节码 + metadata。
`relay-rpc.test.mjs` 会用工作区 `tsc` 把 `src/api/*.ts` 编到临时目录，再起一个假 relay（`route` / base64 `frame`）
与假 service（回 `rpc.result`），验证：id 匹配、3 并发不串、超时抛可重试错误、断线后未完成请求全部 reject、
`rpc.result` 不会喂进事件 reducer、`/api/pty` 被拒，以及 relay `resume` 握手（首次连接不发、有游标时 100ms 内发出）。

## iOS UI 测试（XCUITest）

`apps/mobile/ios/` 是 `expo prebuild` 的生成物且被 git 忽略，所以 UI 测试 target
不能手改进 pbxproj。它由 `plugins/withUITestTarget.js` 在 prebuild 时自动重建，
实现只有一份：`scripts/lib/uitest-target.cjs`。

- **全新 clone 的重放路径**：`npx expo prebuild --platform ios`（自动重建 target）→
  `cd ios && pod install` → `pnpm -C apps/mobile uitest`。
- **自动（推荐）**：`app.json` 的 `plugins` 已包含 `./plugins/withUITestTarget`，
  `npx expo prebuild --platform ios` 会自动创建 `NiniUITests` target、Swift 源文件
  引用和共享 `Nini` scheme 的 TestAction；随后的 `pod install` 不会破坏它。
- **手动补一次**（已有 `ios/`、不想重新 prebuild）：`pnpm -C apps/mobile native:uitest`。
  可重复执行，已存在 target 时只复用不重复添加。
- 用例源文件在 `uitests/NiniUITests.swift`（会被复制到 `ios/NiniUITests/`）：

  1. `testColdStartShowsSessionList`：冷启动进入会话列表，断言 `session-list`
     容器与首条 `session-row-*` 存在；
  2. `testOpenFirstSessionShowsComposer`：点击首条会话，断言 `composer-input`
     存在。

  失败时通过 `XCTAttachment` 附带截图与完整元素树。
- **跑测试**：`pnpm -C apps/mobile uitest`（默认 Release + 当前已启动的模拟器；
  Debug 构建不打包 JS，必须有 Metro）。指定模拟器/真机：

  ```bash
  NINI_UITEST_DEST='platform=iOS Simulator,id=<UDID>' pnpm -C apps/mobile uitest
  NINI_UITEST_DEST='id=00008130-0001153E2110001C' NINI_UITEST_CONFIGURATION=Debug \
    pnpm -C apps/mobile uitest DEVELOPMENT_TEAM=ALM7BYL3WW CODE_SIGN_STYLE=Automatic -allowProvisioningUpdates
  ```

  截图与元素树从 `.xcresult` 导出到 `screenshots/xcuitest/<时间戳>/attachments/`。
