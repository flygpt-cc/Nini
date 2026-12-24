# @nini/web — Nini 控制台

Nini 的远端 Web 控制台：接 `nini-service` 的 REST + WS，读同一份事件流，浏览器里完成
会话管理、流式对话、工具调用、权限审批、文件读写/diff 与终端操作。

> 线上路径（T1345）：`https://nini.flygpt.cc/` 是官网落地页（`public/home.html`），
> 控制台挂在 `https://nini.flygpt.cc/console`。`BrowserRouter` 按 pathname 自动选择
> `basename="/console"`；桌面 Tauri（`index.html?mode=host`）与本地 Vite dev / E2E 仍在 `/`。
> 构建产物 `dist/home.html` 与 `dist/index.html` 一起部署。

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

## 娱乐页的 NGE 视觉游戏（T1342）

窄屏娱乐页里 `kind: 'visual'` 的卡（`com.nini.demo.blocks`、`com.nini.demo.vr-screen`、`com.nini.game.copper-bay` 横屏；`com.nini.game.zhaoyun-rescue` 竖版铺满全屏，T1354）点开后会打开全屏
的 `VisualGamePlayer`，用同源 iframe 加载 Godot Web 运行时并走 `nini.hostbridge/1` 握手：

- iframe 地址：`VITE_NGE_WEB_BASE`（构建时注入，默认 `/games/nge/web/index.html`），实际请求
  `<base>?pack=<packId>&mode=play&bridge=web&origin=<页面 origin>`；
- 握手：iframe `runtime.hello` → `host.hello` → `host.launch { packId, mode: 'play' }`；处理
  `game.event`/`game.state`/`game.exit`/`runtime.pong`，20 秒未完成握手或运行时 404 显示错误 + 重试；
- 关闭按钮发 `host.stop` 并卸载 iframe；错误提示会指向 `scripts/build-web-runtime.sh` 与 `/games/nge/web/`。

```bash
# 1) 构建 Web 运行时（Godot 4 + Web 导出模板；输出 apps/nini-game-runtime/build/web）
apps/nini-game-runtime/scripts/build-web-runtime.sh

# 2) 本地联调（二选一）
#    a. 同源：把构建产物放到 web 控制台静态根下 /games/nge/web/（Vite dev 可直接用下面这条）
pnpm -C apps/web dev
#    另一个终端把 build/web 挂到 5173 的 /games/nge/web/ 也可用：
#    在 vite 代理/静态服务器里映射，或直接构建后用任意静态服务器把 dist + /games/nge/web/ 放在同一 origin
pnpm -C apps/web build
#    b. 跨源调试：VITE_NGE_WEB_BASE=http://127.0.0.1:8080/games/nge/web/index.html pnpm -C apps/web build
#       （iframe URL 自动带 ?origin=<控制台 origin>，运行时据此校验/回发）

# 3) 部署（生产同源 /opt/nini/web/games/nge/web/；主控/发布执行）
scripts/deploy-nge-web.sh [--dry-run]
scripts/deploy-nge-web.sh --rollback
```

测试：`node apps/web/scripts/nge-web-player.test.mjs`（URL/信任校验/状态机/i18n/组件渲染），
真实浏览器取证见 `apps/web/scripts/capture-nge-web.mjs`（需要已导出的 Web 运行时 + Chrome）。

## 界面与用法

```
┌ 顶栏：身份/角色 · 连接状态 + lastSeq · 模型 · 主题 · 语言 · 断开 ┐
│ 会话列表      │ 对话区（标题行右侧：文件/终端）  │ 右侧面板     │
└──────────────┴────────────────────────────────┴─────────────┘
```

- **文件 / 终端**：属于**当前会话**的侧栏工具，入口在对话区标题行右侧的 `文件 | 终端`
  分片中（有会话才出现）。打开的是同一个右侧面板；再点同一分片收起，点另一个切换。
  窄屏同一位置，点开是底部 sheet。全局顶栏与 `⋯` 菜单都不再有这两项。

- **进行中子代理 / 后台任务**：会话头部（回合状态旁）出现 `⇉ N ▣ M` 收纳按钮，
  只统计**未结束**的子代理（`running` / `streaming`）与后台任务（`running`）；
  两半都为 0 时按钮不渲染。点开是侧边面板（`子代理 (N)` / `后台任务 (M)`）：
  子代理行点开是只读 transcript 模态（`snapshot?limit=50`，可加载更早，Esc 关闭），
  「结束」要二次确认（`POST /api/sessions/{child}/abort`，会丢掉它做到一半的东西）；
  后台任务「结束」一次点击即可（`DELETE /api/shell/jobs/{id}`，可重跑）。
  面板打开期间每 2s 刷新，关闭即停。需要 `sessions.subagents` / `shell.background` 能力位。

- **主题入口（外观）**：顶栏状态点**左边**的描边按钮。≥1024px 显示图标 + 当前状态文字
  （`跟随系统` / `浅色` / `深色`），<1024px 收成 44px 图标按钮；点一次按
  `system → light → dark → system` 走一格，tooltip 同时说明当前状态与下一次切换。
  次要路径：输入框里打 `/主题`（或 `/theme`、`/外观`）在命令面板选中 `/theme`，
  会打开同一个「外观」三选一菜单（跟随系统 / 浅色 / 深色）。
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

### 模型提供商（应用内配置）

顶栏模型下拉底部有「+ 添加模型提供商」，打开 640px 的 **Provider 设置对话框**（深/浅主题
都只消费 token，沿用档案馆配色）。模型下拉本身的搜索 / 键盘 / 切换行为不变。

| 步骤     | 内容                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------ |
| 管理列表 | 已有 provider 的名称、id、Base URL、模型数、默认/启停/密钥徽标；可 编辑 / 删除 / 设为默认 / 启停 |
| 选择     | 7 个预设卡片（OpenAI / DeepSeek / 智谱 GLM / 硅基流动 / OpenRouter / Jojo / Ollama）+「自定义端点」 |
| 填写     | 名称、Base URL、API Key（密码框 + 显示/隐藏）、模型清单、`refresh_models` 开关                   |

- **预设**来自 `GET /api/providers/presets`，只带 `base_url` 与建议模型；点卡片即把名称、
  端点和建议模型填进表单，**不含任何 key**。
- **校验**（`src/lib/providerSetup.ts`，有 node 单测）：
  - 名称必填；Base URL 必须是完整 `http(s)`、有 host、不能带 query/fragment（与
    `normalize_base_url` 一致），尾斜杠保存前去掉；
  - 需要 key 的预设（Ollama 之外）在新建时必填；编辑时留空表示「保留已存 key」；
  - 模型清单为空且没有勾选「从端点自动拉取模型」→ 阻止保存并就地提示。
- **测试连接**调 `POST /api/providers/{id}/test`。契约 §26 的这个端点只接受**已保存**的 id，
  所以未保存的表单会用 `probeProvider` 临时建一个 `nini-probe-*` 行、测完立即删除，真实目录
  不受影响。结果只显示「连接正常 · 42 ms · 2 个模型」或按错误码映射的可读原因
  （超时 / 401 / 403 / 404 / 429 / 5xx / 连不上 / 返回格式不对），**不显示原始 message**。
- **保存**：新建走 `POST /api/providers`，编辑走 `PATCH /api/providers/{id}`；勾选自动拉取时
  service 会在保存时请求 `{base_url}/models`（编辑行在保存后再补一次探测），失败不阻止保存。
- **管理**：设为默认走 `PUT /api/providers/default`（顶栏模型名立即变化）；启停走
  `PATCH {enabled}`；删除必须二次确认，删掉默认 provider 后 toast 提示已回退「演示模型」
  （或环境变量模型）。列表只显示 `已配置 / 未配置`，响应里永远没有 key。
- **密钥边界**：key 只存在于表单的密码输入框；提交后组件不再回显，也**不写 localStorage**。
  持久化只发生在 service 的 `~/.nini/providers.json`（0600）。

```bash
node apps/web/scripts/provider-setup.test.mjs   # 校验 / 错误码映射 / 删除确认（纯函数）
node apps/web/scripts/e2e-provider-setup.mjs    # 真 service + 本地 stub：预设 / 自定义 / 删除默认
# 截图：screenshots/provider-presets.png / provider-form.png / provider-test-ok.png / provider-manage.png
```

### 响应式（同一套代码，390 → 1440）

断点只在 `src/index.css` 的 media query + `AppLayout.tsx` 的两个 `matchMedia`
（`(max-width: 767px)` / `(max-width: 1023.98px)`）里，不引 UI 库，品牌色与 token 不变。

| 视口       | 布局                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ≥1024px    | 现有三栏（258px 会话栏 + 主区 + 400px 面板）；≤1080px 时 210/340 不变                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 768–1023px | 主区一栏 + 会话抽屉；右侧面板折叠为从右滑出的浮层（不挤占主区）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ≤767px     | 单列：顶栏固定为 `[☰ 会话] [当前会话标题] [主题] [● 连接]`（44px 触控目标，主题为纯图标、标题可截断；文件/终端不在顶栏）；会话列表是从左滑出的抽屉（遮罩 + 44px 关闭按钮 + 选中后自动关）；文件 / 终端由**对话区标题行右侧的分片**打开底部面板（bottom sheet，`position: fixed` 覆盖层，28px 拖拽把手 + 32×4 胶囊、16px 顶部圆角、`max-height: min(75dvh, 100dvh - safe-area-top - 16px)`），打开面板时消息流高度与输入框位置都不变；输入框贴底并吃 `env(safe-area-inset-bottom)`；输入框上方只允许权限审批卡片，不放任何文件/终端入口；权限审批是停在输入框上方的底部卡片；触控目标 ≥44px；正文 15px、代码 12.5px；长代码块内部横向滚动，整页不横向溢出 |

`--composer-h` 由 `Composer` 用 `ResizeObserver` 写到 `document.documentElement`，
权限卡片据此精确停在输入框上沿，而不是猜一个固定高度（文件/终端面板是覆盖层，不依赖它）。
动效（抽屉 240ms 开 / 200ms 关，面板 240ms 进 / 200ms 出）在
`prefers-reduced-motion: reduce` 下全部关闭。

回归命令与截图：

```bash
node apps/web/scripts/e2e-responsive.mjs   # 390/430/768/1024/1440，mock 模式
E2E_VIEWPORTS=390,1440 node apps/web/scripts/e2e-responsive.mjs   # 内存紧时的有界验收
E2E_VIEWPORTS=390,1440 E2E_VIEWPORTS_SHOTS=430,768 node ...       # 额外只出 430/768 的图
# 截图：apps/web/screenshots/responsive-<width>.png（手机另有 -drawer / -sheet / -permission）
```

### 文案与 i18n

界面文案统一走 `src/lib/i18n.ts` 的 `t(key, params?)`，没有引入任何依赖：

- **key 真源**：`docs/brand/COPY.md` 的 150 条（zh / en 成对）按原 key 名原样落进 `MESSAGES`；
  表格没覆盖的界面骨架（字段名、面板提示、状态词、时间）追加在文件末尾，仍用 `t()` 取，
  所以「哪里显示什么字」只有一处。
- **语言**：默认中文。`navigator.language` 以 `en` 开头 → 英文；`?lang=en|zh` 与
  `localStorage['nini.web.lang']` 可覆盖（截图 / 手动切换用）。运行时切换走 `setLang()`，
  `App.tsx` 用 `useLang()` 订阅后整棵树重渲染。
- **占位符**：数字与专有名词一律参数化，`t('approval.eyebrow', { n: 3 })`、
  `t('empty.models.search', { query })`，不拼字符串。
- **缺失回退**：当前语言缺值 → 回退中文；整个 key 不存在 → 返回 key 本身，并在 dev
  （`setDev(import.meta.env.DEV)`，`main.tsx` 里钉的）打一次 `console.warn`。
- **模块边界**：`i18n.ts` 只用 `globalThis`，不碰 React / Vite 专有 API，所以 node 的
  type stripping 测试能直接 import（`scripts/i18n.test.mjs`）。`permission.ts`、`errorCopy.ts`
  这类被测试直接引用的模块依赖它时，测试用 `scripts/lib/compile-ts.mjs` 先 `tsc` 到临时目录。

```bash
node apps/web/scripts/i18n.test.mjs          # 缺失 key / 插值 / zh↔en 切换
node apps/web/scripts/error-copy.test.mjs    # 401 / invalid_code / relay / 409 忙回合 / 模型不支持图片
node apps/web/scripts/capture-i18n-shots.mjs # 空状态 + 审批弹窗截图（真 service + mock）
```

审批弹窗、空状态、顶栏 / 状态条、文件与终端面板、连接页错误都用 COPY 的 key；连接失败的
分类在 `src/lib/errorCopy.ts`（原始报错仍以小字保留，便于排查）。e2e 的 Chrome 以
`--lang=zh-CN` 启动（`scripts/lib/e2e-harness.mjs`），断言不随机器语言漂移。

### 配色（2026-12-02 品牌更新：纯黑 + 冷白，零点缀色）

| token                                      | 值                                | 用途                         |
| ------------------------------------------ | --------------------------------- | ---------------------------- |
| `--bg`                                     | `#000000`                         | 页面底                       |
| `--bg-raised` / `--bg-raised-2`            | `#0A0A0A` / `#101010`             | 面板卡片 / 悬浮层            |
| `--bg-selected`                            | `#161616`                         | 选中行                       |
| `--line` / `--line-strong`                 | `#1A1A1A` / `#2A2A2A`             | 分隔线 / 强边框              |
| `--text` / `--text-muted` / `--text-faint` | `#E0E0E0` / `#8A8A8A` / `#5A5A5A` | 正文 / 次级 / 极弱元信息     |
| `--code-bg` / `--bg-sunken`                | `#141414` / `#0A0A0A`             | 行内码 / 代码块与终端        |
| `--indigo` / `--indigo-soft`               | `#5B5BF5` / `#6666FF`             | 焦点环 + 选中竖条 / 链接文本 |
| `--mint`                                   | `#3DDC97`                         | **仅**「已连接」状态点       |
| `--warn` / `--err`                         | `#C9A227` / `#C25B5B`             | 警告 / 错误文字              |

按钮以描边/纯文字为主，主按钮是冷白底黑字；工具卡、权限弹窗、会话选中态只靠边框、
留白与字重区分，没有彩色填充。对比度门槛由 `scripts/check-brand-contrast.mjs`
（正文 ≥7:1、次级 ≥4.5:1、图形 ≥3:1，深/浅两套各 28 组）守住。

### 主题（2026-12-03：深色「档案馆」 / 浅色「纸」）

两套 token 都在 `src/index.css`：`:root` 是深色（默认，深色观感一格未动），
`:root[data-theme='light']` 是浅色。**组件只消费变量**，不写字面色值——要改色只改 token。

| token                             | 深色（档案馆）        | 浅色（纸）               | 用途                     |
| --------------------------------- | --------------------- | ------------------------ | ------------------------ |
| `--bg`                            | `#000000`             | `#F4F4F0`                | 页面底（暖白纸）         |
| `--bg-raised` / `--bg-raised-2`   | `#0A0A0A` / `#101010` | `#FFFFFF` / `#FAFAF8`    | 面板卡片 / 悬浮层        |
| `--bg-selected`                   | `#161616`             | `#EAEAE4`                | 选中行 / 激活分片        |
| `--bg-sunken` / `--code-bg`       | `#0A0A0A` / `#141414` | `#FFFFFF` / `#EEEEE8`    | 代码块与终端 / 行内码    |
| `--line` / `--line-strong`        | `#1A1A1A` / `#2A2A2A` | `#DCDCD6` / `#C4C4BC`    | 分隔线 / 强边框          |
| `--text` / `--text-muted`         | `#E0E0E0` / `#8A8A8A` | `#141414` / `#5F5F5F`    | 正文 / 次级              |
| `--text-faint`                    | `#5A5A5A`             | `#8A8A8A`                | 极弱元信息（≥3:1）       |
| `--indigo` / `--indigo-soft`      | `#5B5BF5` / `#6666FF` | `#4B4BE0`                | 焦点环 + 选中竖条 / 链接 |
| `--ok`（mint）                    | `#3DDC97`             | `#1F8A5F`                | **仅**「已连接」状态点   |
| `--warn` / `--err`                | `#C9A227` / `#C25B5B` | `#856610` / `#A33A3A`    | 警告 / 错误文字          |
| `--code-line` / `--code-rule`     | `var(--line)` / `1px` | `#E6E6E0` / `3px`        | 代码块左边线             |
| `--diff-add-bg` / `--diff-del-bg` | `#161616` / `#0A0A0A` | `#EDF4EF` / `#F7ECEC`    | diff 增 / 删行底         |
| `--shadow-*`                      | `rgb(0 0 0 / 40–65%)` | `rgb(60 56 46 / 10–16%)` | 浮层 / 弹窗 / 抽屉投影   |

浅色不是反相：正文是 `#141414` 而不是纯黑，纸底是暖白 `#F4F4F0` 而不是纯白，
投影是「纸叠起来」的轻阴影。两处按对比度门禁做了 1–2 个色阶的微调：
`--text-faint` `#8C8C8C → #8A8A8A`（纸底 2.97 → 3.13:1）、
`--warn` `#8A6A12 → #856610`（纸底 4.47 → 4.88:1）。

**解析优先级**（`src/lib/theme.ts`，`index.html` 内联脚本是它的首屏副本）：

1. `localStorage['nini.theme']` = `light | dark | system`（用户选择）；
2. 系统 `prefers-color-scheme`（选择为 `system` 或没有选择时）；
3. `dark`（品牌基准）。

**入口与切换**：顶栏**状态点左边**的描边按钮（`components/ThemeToggle.tsx`）。

| 宽度    | 形态                                                                  |
| ------- | --------------------------------------------------------------------- |
| ≥1024px | 图标 + 当前状态文字（`跟随系统` / `浅色` / `深色`），带边框，像个按钮 |
| <1024px | 44px 纯图标按钮（平板 / 手机触控目标），文字标签隐藏                  |

点按钮走一格 `system → light → dark → system`，tooltip 同时写明当前状态和下一次；
`<html data-theme>` 立即生效并写回 localStorage。次要路径：输入框打 `/主题`（也支持
`/theme`、`/外观`、`/浅色`、`/深色`）在命令面板选中 `/theme`，打开「外观」三选一菜单。
`<meta name="theme-color">`、`color-scheme`、xterm 的 canvas 颜色和 Tauri 窗口
标题栏（`lib/desktop.ts` 的 `setWindowTheme`）都跟着变。

**无闪烁**：`index.html` 在 `<head>` 里内联一段极简脚本，先按上面三步写好
`data-theme` 再加载样式与 bundle，所以深色机器刷新不会闪白底
（`scripts/e2e-theme.mjs` 会校验内联脚本在 module 之前、且首屏 data-theme 已是系统偏好）。

**测试与截图**：

```bash
node apps/web/scripts/e2e-theme.mjs             # 三态循环 / 入口可见性 / 命令面板搜主题 / 刷新保持 / 系统深色默认
node apps/web/scripts/capture-theme-shots.mjs   # theme-{dark,light}-{session,approval}.png
node apps/web/scripts/capture-theme-entry.mjs   # theme-entry-1360[-light]/390.png + 命令面板 / 外观菜单（深/浅）
```

无头 Chrome 的 `prefers-color-scheme` 是浅色，所以脚本要截某一套时先写
`localStorage['nini.theme'] = 'dark'` 再 reload（`capture-brand-shots.mjs` 固定深色基准）。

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

## 影子数据层（§11.1 P0，默认关闭）

新数据层（`@nini/client-data`）在影子期**只观察、不渲染、不在请求路径上**：它消费与旧 store
**同一批**事件帧，写自己的库 `nini-shadow-<accountKey>`，并把对比结果挂到
`window.__niniShadow`。开关是 `localStorage['nini.shadowDataLayer'] === 'on'`（必须精确
`on`，改完刷新页面）：

```js
localStorage['nini.shadowDataLayer'] = 'on';
location.reload(); // 开
localStorage.removeItem('nini.shadowDataLayer'); // 关
```

两侧读路径必须**同源同刻**，这是门禁（§11.2）成立的前提：

| 读路径                    | 代码                                        | 读的是什么                                                             |
| ------------------------- | ------------------------------------------- | ---------------------------------------------------------------------- |
| `readOld`（**旧**读路径） | `src/lib/shadowReadOld.ts`                  | zustand store（`store/events.ts#DataState`）——控制台正在渲染的那份状态 |
| `readNew`（**新**引擎）   | `@nini/client-data` 的 `readShadowSnapshot` | 影子库 `nini-shadow-<accountKey>` 的扫描结果                           |

- `readOld` 每次采样**同步读一次** store（`useStore.getState()` 只调一次，五个集合全部从这一份
  快照派生），所以采样期间即使有事件落地也不会出现「半新半旧」的快照；新引擎侧在采样前
  会先 `flushNow()`，两侧落在同一个事件位置。
- 缺 `readOld` 时门禁不会产生窗口（`compared` 恒为 0）——这表示「还没测」，不是「全等」。
- `window.__niniShadow` 的 `window_index / compared / mismatch / uncomparable / verdict` 是
  §12 的度量口径。`verdict` 只在**连续 20 个**静默窗口全部满足「`compared ≥ 1000`、`mismatch = 0`、
  `uncomparable = 0`」、并完成重开读回与迁移演练之后才可能变成 `promotable`；任何一条真实
  不一致立刻是 `rollback`，不会被平均掉。
- 页面关闭（`pagehide`）时 `stopShadow()` 会先摘掉 tap、再 flush 写回、最后关库，所以最后
  ≤200ms 的写回不会丢。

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
    ChatView.tsx          消息流、part 渲染、自动吸底、会话头部「文件/终端」分片
    Markdown.tsx          GFM 渲染
    ToolCard.tsx          工具调用卡片
    Composer.tsx          输入框 + 发送/停止
    PermissionModal.tsx   权限审批弹窗
    ProviderDialog.tsx    模型提供商：预设 / 表单 / 管理（契约 §26）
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
    providerSetup.ts      provider 表单校验 / 错误码文案 / 删除确认（纯函数）
    types.ts              协议类型 mirror（1:1 契约 v1.1）
    format.ts             时间/JSON 小工具
    i18n.ts               文案表（COPY.md 的 key）+ t() / 语言解析（无依赖）
    theme.ts              双主题解析/持久化 + data-theme / meta / 桌面窗口同步（无 React）
    useLang.ts            React 订阅：切换语言后重渲染整棵树
    errorCopy.ts          连接失败 / 409 忙回合 / 模型不支持图片 → error.* 文案
    panelTabs.ts          会话头部分片：有会话才有、同一 toggle 规则（纯函数）
    shadowFrame.ts        影子数据层：开关 / 帧白名单 / window.__niniShadow 指标表（无依赖）
    shadowTap.ts          store 的唯一接触点：publishShadowFrame（无依赖）
    shadowReadOld.ts      §11.2 旧读路径：DataState → ShadowSnapshot（含纯 SHA-256 / 稳定序列化）
    shadowBoot.ts         影子层装配：动态 import 包、锚定水位、逐帧 feed、pagehide 收尾
    diff.d.ts             diff@7 的本地类型垫片（无 @types/diff）
  store/
    events.ts             事件 reducer（幂等、按 id upsert）+ 历史合并
    useStore.ts           单一 zustand store 与全部动作（模式无感知）
scripts/
  e2e-relay-web.mjs       真 relay + 假 service + CDP：配对→RPC→权限→resume 重连→离线提示
  e2e-direct-web.mjs      直连（REST+WS 假 service）与 mock 回归
  e2e-real-service.mjs    真 service（直连 + 经 relay）+ 真写工具/权限/文件/PTY
  e2e-responsive.mjs      390/430/768/1024/1440 五视口响应式回归（零横向溢出 + 抽屉/底部面板/权限卡片）
  e2e-theme.mjs           三态切换 / 入口可见性（≥1024 文字、<1024 图标）/ 命令面板搜主题 / 刷新保持 / 首屏无闪烁
  capture-theme-shots.mjs 深色 + 浅色 × 会话页 / 审批弹窗截图
  capture-theme-entry.mjs 主题入口（1360 文字 / 390 图标）+ 命令面板与外观菜单截图
  panel-tabs.test.mjs     文件/终端入口：会话头部渲染、无会话不渲染、同一 toggle
  check-topbar-layout.mjs 48px 顶栏 / 三断点 / ⋯ 菜单 5 项 / 空态不渲染分片（CDP）
  capture-panel-tabs.mjs  会话头部分片截图（1280/1100/390，文件 + 终端各一张）
  i18n.test.mjs           缺失 key 回退 / 参数插值 / zh↔en 切换
  error-copy.test.mjs     连接失败分类（401 / invalid_code / invalid_token / relay 离线）
  capture-i18n-shots.mjs  空状态（真 service）+ 审批弹窗（mock）截图
  lib/e2e-harness.mjs     静态服务 / Chrome CDP / 断言脚手架
  lib/compile-ts.mjs      把 TS 入口 tsc 到临时目录，供 node 测试 import
```

## 开发与验收

```bash
pnpm -C apps/web build            # tsc --noEmit && vite build
pnpm -C apps/web exec eslint src  # 0 error
pnpm -C apps/web dev              # http://localhost:5173

# e2e（无头 Chrome + CDP，需要本机 Chrome；E2E_SKIP_BUILD=1 可复用 dist）
node apps/web/scripts/e2e-theme.mjs        # 双主题：三态 / 入口可见性 / 命令面板 / 持久化
node apps/web/scripts/e2e-relay-web.mjs    # 真实 nini-relay + 假 service + RPC/resume
node apps/web/scripts/e2e-direct-web.mjs   # 直连 REST/WS 回归 + mock 回归
node apps/web/scripts/e2e-real-service.mjs # 真 service：直连 + 中继各跑一遍（make e2e-web）
node apps/web/scripts/e2e-responsive.mjs   # 五视口响应式回归（mock，无需后端）
node apps/web/scripts/e2e-provider-setup.mjs # 真 service + 本地 stub：provider 预设/自定义/删除
```

`e2e-real-service.mjs` 会起真实的 `nini_service`（`nini_core` runtime + sqlite），只把**模型**
换成本地 OpenAI 兼容 SSE（确定性回合），因此 `write` 工具、审批、文件读写、PTY 全部是生产
代码路径；中继段再起真实 `nini_relay`，控制台的 REST 调用全部降级为 RPC。

`e2e-relay-web.mjs` 会自己 `uv run nini-relay` 起一个随机端口的真 relay（约 10s 冷启动），
假 service 只实现 WS 桥上的服务协议、**没有任何 HTTP 端口**，所以跑通即证明控制台走的是 RPC。
两个脚本都会打印 `PASS/FAIL` 计数，退出码非 0 即失败。

已知取舍：`diff` 依赖无类型、无 `@types/diff`（锁文件冻结），用 `src/lib/diff.d.ts`
声明所用两个函数；代码高亮未引入重型高亮库，靠 CSS 呈现。
