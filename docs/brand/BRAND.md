# Nini Brand Guide

> **给 coding agent 的远程控制面。** 冷静、精准、可信 —— 不做玩具感。
> 一个 daemon 独占状态，CLI / Web / 手机只是同一份协议上的瘦客户端。
> 视觉上要传达的是「一台一直在线、值得托付的机器」，不是「一个可爱的 AI 玩具」。

本文是 logo / 色板 / 字 / 图标的唯一权威定义。所有位图都由 `docs/brand/render.sh`
从同目录的 SVG 生成，**不手改 PNG**：改视觉就改 SVG，然后重跑脚本。

```bash
bash docs/brand/render.sh          # 45 张 PNG + icon.icns + site.webmanifest，逐张校验尺寸
CHROME=/path/to/chrome bash docs/brand/render.sh   # 非标准 Chrome 路径时
```

最近一次运行：`RESULT: PASS — 45 png renders + icon.icns, all pixel sizes verified`（2026-12-02，Chrome 156 / macOS 26.6）。

脚本自带看门狗：一张图的 PNG 一旦落盘并稳定就立刻结束 Chrome（headless 常写完文件后不退出），
单张超过 24s 会被杀掉并用**干净的 profile** 重试（`SHOT_RETRIES`，默认 5 次）。
机器负载高时偶发 stall 属正常，日志里会打印 `WARN chrome stalled >24s: <file> (attempt N)`，
最终以 `RESULT: PASS` 与退出码为准。小尺寸图标（≤256）走「4× 渲染 + `sips -z` 下采样」，
既避开小窗口的不稳定，也让 16/32 的边缘更干净。

---

## 1. Logo

### 1.1 构成

Mark 由四个元素固定组成，缺一不可：

| 元素 | 含义 | 规格（512 画板） |
| --- | --- | --- |
| 两节点 | 两台机器 / 两端 | 104×104，圆角 32（上左）/ 26（下右） |
| 斜梁 | 两点之间的那条连接 | 40 宽，45°，圆头端点 |
| 轨道环 | 一直在线的轨道 | r=180，8 宽，底环 20% + 高亮弧 55% |
| mint 点 | 在线状态灯 | r=16，`#3DDC97` |

上左节点圆角比下右略大（32 / 26），斜梁 40 宽把 mint 点包成「轨道上的一盏灯」——
这是 2026-12 的一次小幅优化，目的是让连接读起来是**一条链路**而不是两个方块加一根棍子。
识别性不变：两节点 + 斜梁 + 轨道环 + mint 点。

### 1.2 文件

| 文件 | 用途 | 背景 |
| --- | --- | --- |
| `mark-dark.svg` | **深底首选**（产品 UI、社交图、README 深色） | 透明 |
| `mark-light.svg` | **浅底首选**（白底文档、浅色站点） | 透明 |
| `mark-mono-black.svg` | 单色黑：印刷、传真级、水印、单色 UI | 透明，mint 点为镂空 |
| `mark-mono-white.svg` | 单色白：深底单色场景 | 透明，mint 点为镂空 |
| `mark-maskable.svg` | Android adaptive / PWA maskable（满幅底 + 内容 66%） | 不透明 |
| `mark-foreground.svg` | Android adaptive 前景层（内容缩到 66% 安全区） | 透明 |
| `lockup-dark.svg` | 横版：mark + `nini` + 副标 | 透明 |
| `lockup-light.svg` | 横版（浅底） | 透明 |

`logo-mark.svg` / `logo-lockup-dark.svg` / `icon-1024.png` / `lockup-1200.png` 是 v0 历史资产，
几何为旧版（斜梁 34、圆角 30/30）。**新物料一律用上表文件**，不要再用 v0。

### 1.3 最小尺寸与留白

| 场景 | 最小尺寸 |
| --- | --- |
| mark 独立使用 | **24 px**（低于 24 轨道环与 mint 点糊成一团，改用 mono 版或直接省略 mark 只留字标） |
| 浏览器图标 | 16 px 起（轨道环会消失，两节点 + 斜梁仍可辨；这是可接受的降级） |
| lockup | **320 px 宽**（约 30 mm 印刷）；低于 320 去掉副标，只留 mark + `nini` |
| 应用图标 | 108 px 起的方形画板，内容按第 4 节换算 |

**留白 X = mark 高度的 1/4**（例如 128 px 的 mark，四周至少留 32 px）。
lockup 的留白以 1.5X 计。任何文字、边框、图片都不得进入留白区。

### 1.4 禁忌

- ✗ 旋转、镜像、拉伸（mark 只允许等比缩放）
- ✗ 改色：节点不是任意紫，mint 点不能换成品牌色以外的颜色
- ✗ 给节点/斜梁加描边、内阴影、外发光、3D 倒角
- ✗ 把轨道环改成实心圆或加粗到与节点同权重
- ✗ 把 mint 点挪离斜梁中点，或放大到与节点抢视觉
- ✗ 在 `mark-dark` 上配浅灰底、在 `mark-light` 上配深底（对比度不够，见第 2 节）
- ✗ 在照片/杂乱背景上直接放透明版（先加 `#0B0B10` 底板或改用 maskable 满幅版）
- ✗ 把 `nini` 字标改成大写 `NINI`（可读性上大写像缩写，破坏「小写命令」的产品语气）
- ✗ 用 mono 版做需要辨认 mint 点的场景（mono 里那个点是镂空）

---

## 2. 色板与对比度

对比度按 WCAG 2.1 相对亮度公式实算：
`L = 0.2126R + 0.7152G + 0.0722B`（sRGB 先线性化），`(L1+0.05)/(L2+0.05)`。
下表的数字是脚本算出来的，不是目测：复算脚本见文末附录。

### 2.1 深色模式（主）

| Token | Hex | 用途 | 实测对比度 |
| --- | --- | --- | --- |
| `--bg` | `#0B0B10` | 页面底 | — |
| `--bg-raised` | `#12131B` | 卡片 / 输入框 | — |
| `--bg-raised-2` | `#151622` | 悬浮层 / 选中的卡片 | — |
| `--line` | `rgba(255,255,255,.08)` | 1px 分隔线 | — |
| `--text` | `#E8E9F0` | 正文 | **16.22:1** on bg ｜ 15.29:1 on raised |
| `--text-muted` | `#8C8FA3` | 次级文字、说明 | **6.15:1** on bg ｜ 5.79:1 on raised |
| `--text-faint` | `#6F7286` | 元信息、时间戳、脚注 | **4.14:1** on bg（≥14px 正文下限，不可再小） |
| `--indigo` | `#5B5BF5` | 主色：品牌、主按钮、选中态 | **3.98:1** on bg（仅限 ≥24px 或 ≥18.66px 粗体 / 图形） |
| `--indigo-soft` | `#9E9EFF` | 深底上的「紫色文字」（链接、运行中标签） | **8.22:1** on bg ｜ 7.06:1 on `#1B1C29` |
| `--mint` | `#3DDC97` | 强调 / 在线 / 成功 | **11.11:1** on bg ｜ 10.47:1 on raised |
| `--warn` | `#F0C674` | 需要用户处置（等待授权） | **12.19:1** on bg ｜ 11.49:1 on raised |

按钮反色：

| 组合 | 实测 |
| --- | --- |
| `#FFFFFF` on `#5B5BF5`（主按钮） | **4.93:1** ✅ AA 正文 |
| `#0B0B10` on `#3DDC97`（强调按钮） | **11.11:1** ✅ AAA |

> ⚠️ `#5B5BF5` 当作**正文文字**放在 `#0B0B10` 上只有 **3.98:1**，不达 AA 正文（4.5:1）。
> 需要「紫色文字」时用 `--indigo-soft #9E9EFF`（8.22:1）；`#5B5BF5` 只用于大面积色块、
> 图标、按钮底色、≥24px 的标题。

### 2.2 浅色模式

| Token | Hex | 用途 | 实测对比度（on `#FFFFFF`） |
| --- | --- | --- | --- |
| `--bg` | `#FFFFFF` | 页面底 | — |
| `--bg-soft` | `#F7F8FC` | 分区底 | — |
| `--text` | `#0B0B10` | 正文 | **19.63:1** |
| `--text-muted` | `#5F6377` | 次级文字 | **5.94:1** ✅ |
| `--indigo-strong` | `#4B4BE0` | 主色（浅底版，比品牌紫深一档） | **6.21:1** ✅ |
| `--mint-ink` | `#12A574` | 强调色（浅底版，可当图形/大号数字） | **3.15:1**（图形 ≥3:1 ✅，小字 ✗） |

> 浅底上直接用 `#8C8FA3` 只有 **3.19:1**，不要拿它当浅底正文。浅底次级文字用 `#5F6377`。
> 浅底上直接用 `#3DDC97` 几乎不可读（1.5:1 级），只允许做装饰色块。

### 2.3 语义色

`ok = #3DDC97` / `warn = #F0C674` / `err = #FF6B6B`（文案级，需配 `#0B0B10` 底）。
状态不靠颜色单独表达：始终配一个词（`running` / `needs approval` / `done`），避免色盲不可读。

### 2.4 与 Web 控制台的关系（2026-12-02 已统一）

`apps/web` 已按本文色板实现：`src/index.css` 的 `:root` 是唯一的颜色入口，
旧变量名（`--accent` / `--panel` / `--muted` …）保留为品牌 token 的别名，类名与结构未动。
token → 值的完整对应见附录 A；对比度自检脚本 `apps/web/scripts/check-brand-contrast.mjs`
直接读 `:root` 复算，改色后跑一次即可。

---

## 3. 字体

**目标字体：Inter**（400 / 500 / 600 / 700）。等宽用 **JetBrains Mono**（或 SF Mono）。
两者都没装时按下面的系统栈回落，行为必须一致：

```css
--sans: Inter, -apple-system, 'SF Pro Text', 'PingFang SC', 'Helvetica Neue', Arial, sans-serif;
--display: Inter, -apple-system, 'SF Pro Display', 'PingFang SC', 'Helvetica Neue', Arial, sans-serif;
--mono: 'JetBrains Mono', 'SF Mono', ui-monospace, Menlo, Consolas, monospace;
```

字重只用 **400 / 500 / 600 / 700**。不要 300（深底发虚）、不要 800/900（吆喝感，与「冷静」冲突）。

### 3.1 字号阶梯

| 角色 | size / line-height | weight | tracking | 场景 |
| --- | --- | --- | --- | --- |
| Display | 56 / 64 | 700 | −0.02em | 商店截图、OG 主标题 |
| H1 | 40 / 48 | 700 | −0.02em | 落地页首屏 |
| H2 | 28 / 36 | 600 | −0.01em | 区块标题 |
| H3 | 20 / 28 | 600 | 0 | 卡片标题、会话名 |
| Body | 15 / 24 | 400 | 0 | 正文 |
| Body-strong | 15 / 24 | 600 | 0 | 强调句、按钮 |
| Small | 13 / 20 | 400 | 0 | 辅助说明 |
| Micro | 11 / 16 | 500 | 0.01em | 角标、时间戳 |
| Label（mono） | 12 / 16 | 500 | 0.06em | `SESSIONS · 3` 这类结构化小标题，**全大写** |
| Code（mono） | 13 / 20 | 400 | 0 | 终端、diff、路径、seq |

中英混排：中文 ≥ 15px 时行高不低于 1.6；标题里中英混排不加粗英文单词（`agent` 与中文同字重），
数字与单位之间留 1 个半角空格（`4m 12s`、`8.4s`）。

---

## 4. 图标

### 4.1 规格表

| 平台 | 文件 | 尺寸 | 说明 |
| --- | --- | --- | --- |
| iOS | `icons/ios/AppIcon-1024.png` | 1024² | **不要圆角**，系统裁切；不透明 |
| Android legacy | `icons/android/ic_launcher-512.png` | 512² | 自带 112 圆角底板 |
| Android adaptive 前景 | `ic_launcher_foreground-432.png` | 432² | 透明，内容缩到 66% 安全区 |
| Android adaptive 背景 | `ic_launcher_background-432.png` | 432² | 满幅渐变，无图形 |
| Android maskable | `ic_launcher_masking-432.png` | 432² | 满幅 + 内容 66%，给不认 adaptive 的启动器 |
| macOS | `icons/macos/icon.icns` + `icon-{16,32,64,128,256,512,1024}.png` | 1024² 画板 | 824 pt 圆角板 + 投影，系统不再裁切 |
| Web | `favicon-32.png` `apple-touch-icon-180.png` `icon-192.png` `icon-512.png` `icon-maskable-512.png` `site.webmanifest` | — | apple-touch 不透明（iOS 忽略 alpha） |

### 4.2 安全区怎么算

Android adaptive 的可见区是 108dp 画板的中心 72dp（66%）。mark 的外接尺寸是画板的 70%
（轨道环 r=180 / 256），所以要把整体缩 `0.66 × 512 / 360 = 0.9387` 才落进 66% ——
`mark-foreground.svg` 与 `mark-maskable.svg` 里就是这个 scale(0.9387)。

macOS 用 1024 画板里 824 的圆角板（inset 100，圆角 185），mark 内容占板的 70%（scale 1.6）。

### 4.3 Web 引用

`render.sh` 会把 Web 需要的静态资源镜像到 `apps/web/public/brand/`：

```json
{ "name": "Nini", "short_name": "Nini", "display": "standalone",
  "background_color": "#0B0B10", "theme_color": "#0B0B10" }
```

接入时在 `apps/web/index.html` 加（**本任务不改组件与逻辑**，这里只给片段）：

```html
<link rel="icon" href="/brand/favicon-32.png" sizes="32x32" />
<link rel="apple-touch-icon" href="/brand/apple-touch-icon-180.png" />
<link rel="manifest" href="/brand/site.webmanifest" />
<meta name="theme-color" content="#0B0B10" />
<meta property="og:image" content="/brand/og-image-1200x630.png" />
```

---

## 5. 圆角、间距、描边

- **间距 4 px 栅格**：4 / 8 / 12 / 16 / 20 / 24 / 32 / 40 / 48 / 64。组件内边距用 8/12/16。
- **圆角阶梯**：4（角标、chip）· 6（小输入）· 8（按钮、小卡片）· 10（卡片）· 14（面板、终端窗）· 999（药丸、头像）。
- **描边优先于阴影**：深色界面用 `1px rgba(255,255,255,.08)` 表达层级；阴影只给真正悬浮的层
  （下拉、模态、商店截图里的设备框）。
- 阴影样式：`0 24px 48px rgba(0,0,0,.55)`；设备框用 `0 50px 110px rgba(0,0,0,.65)` + `0 0 0 1px rgba(255,255,255,.10)`。
- 焦点环：`0 0 0 2px #0B0B10, 0 0 0 4px #5B5BF5`（深底）/ `#4B4BE0`（浅底）——不要用默认 outline。
  实现是 `box-shadow: var(--ring)`：内圈那 2px **不是**写死的页面底，而是 `--ring-gap`
  （默认 `var(--bg)`），因为顶栏 / 侧栏 / 选中行的底色各不相同；在那种表面上就地覆盖
  `--ring-gap`，否则深色下会描出一圈比背景更黑的缝。

---

## 6. 深浅模式

| 角色 | 深色（默认） | 浅色 |
| --- | --- | --- |
| 页面底 | `#0B0B10` | `#FFFFFF` |
| 分区底 | `#12131B` | `#F7F8FC` |
| 正文 | `#E8E9F0` | `#0B0B10` |
| 次级 | `#8C8FA3` | `#5F6377` |
| 主色 | `#5B5BF5` | `#4B4BE0` |
| 强调 | `#3DDC97` | `#12A574` |
| logo | `mark-dark.svg` | `mark-light.svg` |

- 产品默认深色（编码工具的常识预期），浅色是「文档 / 落地页」侧的镜像，不是产品默认。
- 两套必须**成对出现**：任一物料进了浅色，正文/次级/主色全部换列，不允许混搭
  （最典型的错：浅底用 `#8C8FA3` = 3.19:1）。
- 深浅切换不得改变 logo 的几何，只换文件。

---

## 7. 商店截图与社交图

### 7.1 模板

`store/screens/` 下三个自包含 HTML，全部 CSS 绘制（无外链图片），假数据都来自同一个故事线
（relay 重连 + 等待授权 + 三端一致），换真实截图时只替换 `.screen` 内部。

| 模板 | 设计画板 | 输出 | 渲染 |
| --- | --- | --- | --- |
| `phone.html` | 430×932 | `store/out/phone-1290x2796.png` | 1290×2796（App Store 6.7"） |
| `tablet.html` | 1024×1366 | `store/out/tablet-2048x2732.png` | 2048×2732（iPad 12.9"） |
| `desktop.html` | 1440×900 | `store/out/desktop-2880x1800.png` | 2880×1800（Mac App Store） |

模板用 `transform: scale(min(innerWidth/设计宽, innerHeight/设计高))` 自适应，
所以同一份 HTML 既能出 1x 预览也能出 2x 上架图。

### 7.2 文案规则

- 主标题 ≤ 12 个汉字（截图在商店里显示宽度只有 ~150pt，超了会被缩到不可读）
- 一句话说「拿到什么能力」，不说形容词：`口袋里的 agent 控制台` ✅ / `极致的开发体验` ✗
- 主标题里只高亮**一个**词（用主色），多了等于没强调
- 每张截图只讲一件事；三张分别讲：手机接管 · 平板 review/批权限 · 桌面全量状态
- 底部不放大段法务/版权，最多一行 mono 元信息

### 7.3 社交图

| 文件 | 尺寸 | 用途 |
| --- | --- | --- |
| `social/out/github-social-1280x640.png` | 1280×640 | GitHub Repo → Settings → Social preview |
| `social/out/og-image-1200x630.png` | 1200×630 | `og:image` / 分享卡片 |

两张都在右上留一个淡的轨道环，不放会失效的界面小字 —— GitHub 实际显示宽度约 640px，
任何小于 20px 的字在小卡里都读不出来；所以两张图只有：品牌行、一句主标题、一句副标、三枚规格 chip。

---

## 8. 待人工决策（品牌项）

| # | 事项 | 现状 | 需要谁定 |
| --- | --- | --- | --- |
| D1 | Web 控制台主题与品牌色板不一致 | ✅ 2026-12-02 已统一：`apps/web/src/index.css` 全量换成品牌 token（见附录 A），`--bg: #0B0B10` / `--accent: #5B5BF5` | 已完成 |
| D2 | 是否把 `nini` 字标轮廓化 | 现在 lockup 用 `<text>` + Inter，未装 Inter 的机器上会回落 SF/Helvetica，字宽有 ~2% 差异 | 品牌负责人：是否接受（要绝对一致就转 path） |
| D3 | 是否引入第二个强调色 | 现在只有 indigo + mint，错误/警告借用 `#FF6B6B` / `#F0C674` | 品牌负责人：错误色是否算正式 token |
| D4 | iOS 图标是否需要 1024 之外的 dark/tinted 变体 | iOS 18 起支持 dark / tinted 图标 | iOS 侧：要不要各出一套 |
| D5 | 域名与 `start_url` | `site.webmanifest` 里用相对路径，未绑定正式域名 | 运维 + 产品 |
| D6 | 印刷用色 | 只有屏幕色（`#5B5BF5` 等），没有 CMYK/Pantone 对应 | 市场：是否要做印刷物料 |

---

## 9. 资产清单（`docs/brand/`）

```
mark-dark.svg  mark-light.svg  mark-mono-black.svg  mark-mono-white.svg
mark-maskable.svg  mark-foreground.svg  icon-square.svg  icon-rounded.svg
icon-macos.svg  icon-background.svg  lockup-dark.svg  lockup-light.svg
render.sh  BRAND.md
png/            mark-{dark,light,mono-black,mono-white,maskable}-512.png + 4 张 preview + 4 张 lockup
icons/ios/      AppIcon-1024.png
icons/android/  ic_launcher-512 / ic_launcher_foreground-432 / ic_launcher_background-432 / ic_launcher_masking-432
icons/macos/    icon.icns + icon-16/32/64/128/256/512/1024.png
icons/web/      favicon-32 / apple-touch-icon-180 / icon-192 / icon-512 / icon-maskable-512 / site.webmanifest
social/out/     github-social-1280x640.png / og-image-1200x630.png
store/screens/  phone.html / tablet.html / desktop.html
store/out/      phone-1290x2796.png / tablet-2048x2732.png / desktop-2880x1800.png
```

镜像到 `apps/web/public/brand/`（只放静态资源，不改 `apps/web` 源码）：
7 个 SVG + 6 个 Web 图标/manifest + 2 张社交图。

---

## 附录 A：Web 实现映射

`apps/web/src/index.css` 的 `:root` 是控制台唯一颜色入口。改色请同时更新本表，
并跑 `node apps/web/scripts/check-brand-contrast.mjs`（直接解析 `:root`，退出码 0 才算过）。

| Token（`apps/web`） | 值 | 用途 | 旧变量名（保留为别名） |
| --- | --- | --- | --- |
| `--bg` | `#0B0B10` | 页面底、输入框底 | `--bg` |
| `--bg-raised` | `#12131B` | 顶栏 / 侧栏 / 卡片 / 弹窗 | `--bg-soft` `--panel` |
| `--bg-raised-2` | `#151622` | 悬浮层、按钮底、code chip | `--panel-2` |
| `--bg-selected` | `#1B1C29` | 选中会话、激活分片 | — |
| `--bg-sunken` | `#08080D` | 代码块 / 终端底 | — |
| `--line` | `rgb(255 255 255 / 8%)` | 1px 分隔线 | `--border` |
| `--line-strong` | `rgb(255 255 255 / 16%)` | 输入框 / 弹窗描边 | `--border-strong` |
| `--text` | `#E8E9F0` | 正文 | `--text` |
| `--text-muted` | `#8C8FA3` | 次级文字 | `--muted` |
| `--text-faint` | `#6F7286` | 空闲状态点（图形，不做文字） | — |
| `--indigo` | `#5B5BF5` | 主按钮底、logo、运行点、焦点环、激活下划线 | `--accent` `--accent-dim` |
| `--indigo-soft` | `#9E9EFF` | 链接、assistant 角色名、relay 徽标文字 | `--accent-text` `--link` |
| `--mint` | `#3DDC97` | 成功 / 完成 / 已连接 / user 角色名 | `--ok` |
| `--warn` | `#F0C674` | 等待授权 / 重连中 | `--warn` |
| `--err` | `#FF6B6B` | 错误 / 断开 / 危险操作 | `--err` |
| `--run` | `var(--indigo)` | 运行中（会话点、工具 chip） | — |
| `--ok-soft` / `--ok-line` | `rgb(61 220 151 / 14%)` · `/ 34%` | 成功底色 / 描边 | — |
| `--warn-soft` / `--warn-line` | `rgb(240 198 116 / 12%)` · `/ 34%` | 警告底色 / 描边 | — |
| `--err-soft` / `--err-line` | `rgb(255 107 107 / 12%)` · `/ 34%` | 错误底色 / 描边 | — |
| `--indigo-soft-bg` / `--indigo-line` | `rgb(91 91 245 / 14%)` · `/ 45%` | 运行中 / 选中 / relay 底色与描边 | — |
| `--focus-ring` | `rgb(91 91 245 / 26%)` | 输入框焦点外环 | — |
| `--ring` | `0 0 0 2px var(--ring-gap), 0 0 0 4px var(--indigo)` | 按钮焦点环（§5 双圈） | — |
| `--ring-gap` | `var(--bg)`（默认） | 焦点环内圈 = 控件所在表面底色 | — |

- 语义只有四套：成功 mint、警告 amber、错误 `#FF6B6B`、运行中 indigo；底色都由同色相低透明度合成，
  不引入新色值。
- 终端（xterm）在 `TerminalPanel.tsx` 里写死 `background #0B0B10` / `foreground #E8E9F0` /
  `cursor #5B5BF5`（xterm 自己解析颜色，读不到 CSS 变量）。
- 控制台只有深色模式（`color-scheme: dark`，产品默认）；§2.2 的浅色 token 目前只服务文档与落地页，
  未接入 `apps/web`。将来做浅色需成对替换正文 / 次级 / 主色，并补一节本表。

---

## 附录：对比度复算

```bash
/usr/bin/python3 - <<'PY'
def lin(c):
    c /= 255
    return c/12.92 if c <= 0.03928 else ((c+0.055)/1.055)**2.4
def L(h):
    h = h.lstrip('#'); r, g, b = (int(h[i:i+2], 16) for i in (0, 2, 4))
    return 0.2126*lin(r) + 0.7152*lin(g) + 0.0722*lin(b)
def cr(a, b):
    la, lb = L(a), L(b); hi, lo = max(la, lb), min(la, lb)
    return (hi+0.05)/(lo+0.05)
for a, b in [("#E8E9F0","#0B0B10"), ("#8C8FA3","#0B0B10"), ("#5B5BF5","#0B0B10"),
             ("#9E9EFF","#0B0B10"), ("#3DDC97","#0B0B10"), ("#FFFFFF","#5B5BF5"),
             ("#4B4BE0","#FFFFFF"), ("#5F6377","#FFFFFF")]:
    print(f"{a} on {b}: {cr(a,b):.2f}:1")
PY
```

尺寸复核：`sips -g pixelWidth -g pixelHeight <png>`，`render.sh` 内已逐张断言，
任何尺寸不符会直接使脚本以退出码 1 结束。
