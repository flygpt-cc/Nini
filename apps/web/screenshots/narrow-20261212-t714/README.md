# T714 — 窄屏（≤900px）内容层与 App 对齐：会话列表 / 对话页 / 连接配对

日期：2026-12-12 · 视口：**390×844**（DSF 2，触屏模态 `hover: none`）+ **1280×900** 反证
参照物：App 的**源码**，不是截图 —— `apps/mobile/src/components/SessionRow.tsx`、
`components/MessageBubble.tsx`、`layout/bubble.ts`、`components/ToolCard.tsx`、
`screens/ConnectScreen.tsx`；输入区的唯一视觉事实源仍是 `docs/brand/COMPOSER.md`
（本轮**不碰** `Composer.tsx` / `.composer*`）。

复现：

```bash
node apps/web/scripts/capture-narrow-content.mjs          # 出图 + 70 条盒子断言
node apps/web/scripts/narrow-content-parity.test.mjs      # 源级契约（17 条，含 App 常量）
```

> 截图里 `⋯` 常显、时间是 mock 的相对时间，都来自真 build + 真 DOM 的 `getBoundingClientRect`；
> 数字由脚本打印，不是照着设计稿写的。

---

## 1. 会话列表

| 项目 | Web 实际（改动前 → 改动后） | App 实际 | 文档 | 结论 |
| --- | --- | --- | --- | --- |
| **行高** | 手机档 `min-height: 52px` / `padding-block: 9px`（标题 13px）→ **`min-height: 60px` / `padding-block: 10px`** | 60 = `padding 12` + 标题 18 + `row gap 4` + 元信息 14 + `padding 12`（`SessionRow.row` = `spacing.md`） | `docs/TUI.md` §侧栏：「会话 2 行（标题省略号 + 相对时间 · 消息数）」——只说两行，没给 px | **已对齐**（60 / 60） |
| **两行结构** | 标题 + `[状态点] 时间 项目名`（时间在左）→ 标题 + `[状态点] 项目名 ……… 时间`（时间靠右，`order: 1/2`，DOM 顺序不动） | 标题 + `cwd ……… 相对时间`（`meta { flex: 1 }` + `time`） | 同上（「标题 + 相对时间」） | **已对齐**（结构 + 时间靠右）；**字段内容不改**，见下 |
| 第二行字段 | `项目名`（`projectNameOf(cwd)`） | `cwd \|\| model \|\| '—'`（绝对路径） | — | **未改 + 原因**：两端字段语义不同（web 有项目名、App 只有 cwd），属于数据源差异；把 web 换成绝对路径会让 390 宽的第二行挤掉时间（见 §风险 5，这条其实**应该改 App**） |
| **消息数** | 无 | 无 | TUI 侧栏有「相对时间 · 消息数」 | **未改 + 原因**：`Session`（`apps/nini-service/nini_service/models.py:76`）没有 `message_count`；要加得逐会话再请求一次或改协议，跨端不属于本轮 |
| **当前项指示** | 2px indigo 竖条（**整行高**）+ `--bg-selected` 底 → 竖条 **上下各内缩 8px、1px 圆角**，底色不变 | `rail { top: 8, bottom: 8, width: 2, radius: 1 }` + `colors.selected` 底 + `lineStrong` 边 | 两端都是「竖条 + 底色」两层（T661 起） | **已对齐** |
| **空态文案语义** | 4 个分支：`loading` 骨架 / `search-empty` / `filter-empty` / `empty`（+ 离线时多一行 `session.local.unsynced`） | 2 套：`sessionEmptyCopy(writable)` —— 有连接「暂无会话 / 点右上角「+ 新建」创建一个」；未连接「等待连接 / 连接就绪后会拉取会话列表」 | ADR/文案无强制 | **部分对齐**：web 的分支更细（搜索空 / 过滤空分开），但**未连接时 web 的标题仍是「还没有会话」**，靠下面那行「离线：本地还没有可用的会话缓存」兜住。**未改 + 原因**：`session.empty` 是 i18n 共用 key，改标题会同时改宽屏，超出本轮「宽屏零变化」；已由 `narrow-content-parity` 第 17 条钉住分支 |
| **删除入口位置** | 行尾 `⋯`：`right: 4px`、44×44、垂直居中（`hover:none` 常显）→ **`right: 0`、44 宽、占满整行高**，菜单仍是 `role="menu"`（置顶 / 重命名 / 删除） | 行尾 `⋯`：`right/top/bottom: 0`、`width: 44`，动作表（置顶 / 取消置顶 / 删除）；`delayLongPress: 350` | — | **已对齐**（位置 + 尺寸 + 都是「一个入口 → 菜单」）；**菜单项多一项「重命名」**（web 有 `sessions.rename` 能力，App 的 rename 在长按/头部）—— 数据能力差异，保留 |
| 行容器 | 全幅行 + 粘性日期头（与桌面侧栏共用同一份行样式） | **卡片**：左右 16 外边距、radius 16、下行间距 8 | — | **未改 + 原因**：把窄屏行改成卡片要另起一套行样式（`.session-item` 同时被桌面侧栏与 768–1023 抽屉复用，子代理折叠行是独立 `<li>`），收益是观感、风险是两套容器打架；本轮按用户点名的五项（行高/两行/当前项/空态/删除）对齐 |

---

## 2. 对话页

| 项目 | Web 实际（改动前 → 改动后） | App 实际 | `docs/brand/COMPOSER.md` | 结论 |
| --- | --- | --- | --- | --- |
| **消息块间距** | `.msg { margin-bottom: 14px }` → **12px** | `row { marginBottom: spacing.md }` = 12 | 「Gap to transcript 12px」（说的是输入卡到正文，行间没写） | **已对齐** |
| **消息区留白** | `.chat-scroll` 左右 24 → **16**（上 18 → 16，下仍是底栏高度 + 12） | `row { paddingHorizontal: spacing.lg }` = 16 | 输入卡左右 16（同一套边距语言） | **已对齐** |
| **用户气泡宽度** | `max-width: 78%` → **88%** | `bubbleMaxWidth('user', 单列)` = **0.88**（`USER_BUBBLE_WIDTH_NARROW`） | 「user message：filled bubble，≤78%」——那是**宽屏**的 78% | **已对齐**（单列 88% / 宽屏 78% 不变） |
| **用户气泡内边距 / 圆角** | `9px 13px` / 12 → **`8px 12px` / 16（右上 8）** | `paddingHorizontal: 12, paddingVertical: 8`、`radius.lg` 16 + 右上 `radius.sm` 8 | 「12px radius，≤78%」（宽屏） | **已对齐** |
| **角色标签** | 12px / 600（只有助理侧 `Nini`）→ **11px / 700** | `role { fontSize: 11, fontWeight: '700' }`，只有助理侧有 | 「assistant message 是裸文本」（三端同一套） | **已对齐** |
| 头部到正文 | `.msg-head { margin-bottom: 5px }` → **8px** | `bubble { gap: spacing.sm }` = 8 | — | **已对齐** |
| **工具卡折叠态** | `useState(status === 'error' \|\| status === 'denied')` —— **失败/拒绝默认展开**，其余折叠 | `useState(false)` —— **一律折叠** | — | **未改 + 原因**：失败自动展开是桌面既有行为，用户靠它一眼看到失败原因；改成「窄屏一律折叠」要让 `ToolCard` 感知断点（JS 分支），把失败原因藏起来，收益为负。已在源级测试里把「这里有差异」钉住，见 `narrow-content-parity` 第 10 条 |
| **工具卡标题行** | `▸ ⚙ name summary time [状态胶囊] duration`：头部 `7·10`、名字 12.5、摘要 11、时间 11、圆角 8、状态是**描边胶囊** → 头部 **`8·12`**、名字 **13**、摘要/时间 **10**、圆角 **12**、状态改成 **11/600 纯文字着色（无底无边）** | 头部 `paddingVertical 8 / paddingHorizontal 12`；`tool` 13、`summary` 10、`time` 10、`status` 11/600（无胶囊）、`radius.md` 12；状态前一个字形、右侧 `›` | — | **已对齐**（所有数值）；**图标语言保留**：web `▸` 在左 + `⚙`，App 状态字形在左 + `›` 在右 —— 同一信息的两种画法 |
| **滚动到底行为** | 已贴底才算跟随（`shouldStick(distance < 32)`）；新消息到达时贴底就跟随、上滑只加未读徽标；`distance > 240` 出「回到底部」圆钮 | `shouldFollow(offset, 48)`；`offset > 320` 出跳转按钮；上滑时 `atBottomRef=false` 冻结视口 | — | **语义已对齐**（浏览器实测：贴底时新消息跟随、上滑 600px 后发消息视口不动 + 未读点出现）；**阈值未改 + 原因**：web 的 32 / 240 是桌面与窄屏共用的常量，改成 48 / 320 会同时改宽屏；这是手感值不是契约 |
| **只读子会话提示位置** | **没有这个页面**：web 的子代理是 `SubagentSheet` 浮窗 + `RunningTasks` 的 `running-transcript-readonly` 提示 | 会话头部 breadcrumb（`父标题 › 标签`）+ 「只读」徽标；输入卡在只读时禁用 | COMPOSER「Read-only state」（只讲输入卡） | **未改 + 原因**：不是样式差异，是 web 根本没有「只读子会话视图」；要做得先加页面（属于功能，不属于对齐） |

---

## 3. 连接配对（`/connect`）

> 这一段渲染在 `.shell` **之外**，所以只能靠断点门控（仍然是：≥901 一条都不匹配）。

| 项目 | Web 实际（改动前 → 改动后） | App 实际 | 结论 |
| --- | --- | --- | --- |
| **两个 tab 的顺序与标签** | `直连` / `中继（NAT 穿透）`（`role="tablist"`，`aria-selected`） | `直连` / `中继（NAT 穿透）`（`segment` + `segmentActive`） | **已对齐**（顺序与文案同一份） |
| **直连 tab 字段顺序** | `Service 地址`（+ 提示）→ `Token`（+ `cat ~/.nini/token`）→ 「连接」 | `connect.field.baseUrl` → `connect.field.token` → hint | **已对齐**（两端 i18n 的 zh 值逐字相同，浏览器实测 `['Service 地址','Token']`） |
| **relay tab 字段顺序** | 最近配对（仅客户端窗口）→ `Relay 地址` → `配对码` | `PairingList` → `Relay 地址` → `配对码`（+ `mobile.pairings.manualTitle`） | **已对齐**（浏览器实测 `['Relay 地址','配对码']`） |
| **字段标签样式** | `.field` 12px muted → **`<label>` 内 `<span>`：11px / 700 / uppercase / 字距 0.6 / `--text-faint`** | `label { fontSize: 11, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.6, colors.faint }` | **已对齐**；样式只落在 `<span>` 上（`text-transform`/`letter-spacing` 会被 input 继承，否则 URL 会被显示成大写、配对码被加字距） |
| 卡片容器 | `padding: 18px 16px`（≤767）/ `22px 24px`（768–900）、radius 14 → **16 / 16** | `card { padding: spacing.lg, borderRadius: radius.lg }` = 16 / 16 | **已对齐** |
| **输入框** | 13px、约 35 高、radius 8 → **≥44 高（实测 48.8）、16px、radius 12、内边距 11·12** | 14pt、`paddingVertical 11`、radius 12、`paddingHorizontal 12` | **已对齐 + 一处有意偏差**：字号取 **16**（App 是 14）。iOS Safari 对 <16px 的输入框会**放大整页**，等于把配对页布局顶掉；App 是原生输入没有这个问题 —— 这一处不为「看起来一致」牺牲可用性，写在测试注释里 |
| **配对码输入框：键盘与粘贴** | `inputMode="text"` + `autoComplete="one-time-code"` + `onChange` 转大写 + `onBlur` 用 `formatRelayCode` 补 `-`；**新增 `autoCapitalize="characters"` + `maxLength={11}`** | `autoCapitalize="characters"` + `maxLength={11}` + 转大写 + `onBlur` 补 `-`；`keyboardShouldPersistTaps="handled"` | **已对齐**。文本键盘（码里有 `-`，不能用数字键盘）；`one-time-code` 让 iOS 直接把短信/剪切板里的码填进来；大写发生在 `onChange`，所以**粘贴**全小写、带不带连字符都能用，`onBlur` 再规整成 `XXXXX-XXXXX` |
| 配对码视觉 | 13 普通体 → **mono / 18 / 字距 2** | `codeInput { fontFamily: mono, fontSize: 18, letterSpacing: 2 }` | **已对齐** |
| **错误文案语义** | 表单级：`connect.error.relayUrlRequired` / `error.invalidCode.body`；服务端错误经 `connectErrorCopy(error, code)`（连不上 / 未授权 / relay 断开各一条），原始信息只作小字补充 | `peerProblemFromError` → `bad-code` / `relay-offline` / `no-identity` / `unknown`，各有 copy | **语义已对齐**（两端都是「连不上 / 码不对 / relay 断开」三族分开，不甩 HTTP 码）；分类手段不同（web 按 HTTP code 映射，App 靠一次 probe 分类），保留 |
| tab / 主按钮触控 | `≤767` 有全局 `.btn{min-height:44}`，**768–900 没有** → 补 `.mode-btn` 与 `.connect-card .btn` 的 44 | segment `paddingVertical 8`（约 34pt，靠整格 + 卡片留白）；主按钮 `paddingVertical 13` | **已对齐触控底线**（web 侧 44 是移动端硬指标） |

---

## 截图与每图判据

| 图 | 判据（脚本断言，`capture-narrow-content.mjs` 全部 PASS） |
| --- | --- |
| `01-narrow-390-list-light.png` | 390 整屏；行高 60、标题 15/600、元信息 11 + 时间 10（右对齐）、行距 4、内容左 12/右 56、当前项竖条 2px（上下 8）、行尾 `⋯` 44×60 贴右且触屏常显 |
| `02-narrow-390-list-dark.png` | 同上（深色）；当前项竖条 + `--bg-selected` 底色两层都在 |
| `03-narrow-390-chat-light.png` | 390 整屏对话：留白 16、间距 12、气泡 88%/16（右上 8）、角色 11/700、工具卡 12、贴底跟随 |
| `04-narrow-390-chat-dark.png` | 同上（深色） |
| `05-narrow-390-row-light.png` | 单行特写 2×：竖条内缩 8px、标题/元信息两行、`⋯` 与时间不重叠（时间右边缘 334 = 390 − 12 − 44） |
| `06-narrow-390-transcript-light.png` | 正文特写 2×：用户气泡 8·12 / 圆角 16（右上 8）、助理侧无容器、`Nini` 11/700、工具卡头部 8·12 + 状态纯文字 |
| `07-narrow-390-tool-card-light.png` | 工具卡特写 2×：圆角 12、名字 13、摘要 10、`完成 14ms` 为 11/600 无色块无描边 |
| `08-narrow-390-connect-light.png` | 直连 tab：卡片 16/16、标签 11·700 大写、输入 16px/48.8 高、`['Service 地址','Token']` |
| `09-narrow-390-connect-dark.png` | 同上（深色） |
| `10-narrow-390-connect-card-light.png` | 卡片特写 2×：四个字段的标签/输入框/提示三件套的纵向节奏 |
| `11-narrow-390-connect-relay-light.png` | relay tab：`['Relay 地址','配对码']`、配对码 mono 18 字距 2、11 字符上限 |
| `12-narrow-390-connect-fields-light.png` | 字段特写 2×：`RELAY 地址` / `配对码` 的标签样式与输入框圆角 12 |
| `13-wide-1280-counter-proof.png` | **反证**：1280 下会话行 51.6 高（min-height 48）、标题 13/400、时间在左、留白 24、气泡 78%/12、工具卡 8 + 描边胶囊 —— 窄屏规则一条都没外泄 |
| `14-wide-1280-connect.png` | **反证**：1280 配对页仍是 `22px 24px` 内边距 / 圆角 14 / 输入 13px |

`capture-narrow-content.mjs` 退出码 0，`70 passed / 0 failed`（含 390 深/浅两轮 × 列表 9 条 + 对话 12 条 + 配对 10 条、1280 反证 8 条）。

## 风险与已知差异

1. **宽屏是否被误伤**：不会 —— 所有规则都在 `@media (max-width: 900px)` 里且带 `.shell[data-narrow]`（`/connect` 除外，它没有 `.shell` 祖先）。三重证据：1280 反证图 + `narrow-shell.e2e.mjs`（901 / 1024 / 1440 的盒子逐项相等，`60 passed / 0 failed`）+ `narrow-content-parity` 第 15 条（块外不存在这批选择器、桌面 base 规则原样）。
2. **触控热区**：会话行 60、行尾 `⋯` 44×60、配对页输入框 48.8、tab 44、主按钮 ≥44 —— 都达标。**工具卡头部约 35px**（padding 8 + 13 字）：与 App 同档，本轮按「对齐 App」保留，没有单独放大；如果要上 44，两端应一起改。
3. **一行两处「刻意不追 App」**：连接页输入框字号 16（iOS 防缩放，App 14）；空态标题在离线时仍是「还没有会话」（i18n 与宽屏共用）。
4. **App 侧其实该改的（本轮不改）**：
   - App 会话行第二行是**绝对路径** `cwd`，390 宽下长路径会把相对时间挤掉；web 用项目名。建议 App 改成 basename/项目名（`SessionRow.meta`）。
   - App 的工具卡头同样不足 44（`hitSlop` 未给头部），属于 App 侧触控问题。
   - App 的 `配对码（10 位）` 标签比 web 的 `配对码` 多一个长度提示；要么两端都带上长度，要么都去掉（文案卡）。
5. **顺手修的一条老断言**：`narrow-shell.e2e.mjs` 里两处 T711 遗留的过时断言（顶栏槽位少了 `favorites`、⋯ 菜单还写着「收藏」）。产品行为在 HEAD 的 `narrow-shell.test.mjs` 里早已按 T711 钉住，这里只是把 e2e 追上实现，不是放宽门禁。
