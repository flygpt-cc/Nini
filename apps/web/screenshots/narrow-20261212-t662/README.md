# T662 窄屏输入卡 × App 逐项对齐（2026-12-12）

范围：**只做输入区**（composer）。会话列表 / 对话页 / 连接配对不在本轮。

- 两端参照物：Web `apps/web/src/index.css` + `components/Composer.tsx`；
  App `apps/mobile/src/screens/ChatScreen.tsx` + `composer/{card-layout,row-layout}.ts`。
- 共同契约：`docs/brand/COMPOSER.md`。
- 源级守卫：`apps/web/scripts/composer-narrow-parity.test.mjs`（8 条，读 App 的
  `COMPOSER_*` 常量做交叉断言）。
- 浏览器实测 + 截图：`apps/web/scripts/capture-composer-narrow.mjs`
  （`npm run e2e:composer-narrow`，390×844 与 1280×900）。

## 一、三列对照表

「COMPOSER.md」一列写的是**改完后**的文档口径；判定列说明本轮动作。

| 项 | Web 窄屏实际（≤900px） | App 实际 | COMPOSER.md | 判定 |
| --- | --- | --- | --- | --- |
| 附加按钮位置 | `.composer-actions { display: contents }` + `.composer-attach { order: -1 }` ⇒ **输入左侧**，DOM 顺序不变 | 输入左侧 `＋`（`inputRow` 第一个子节点） | 「Image button：right of the send」→ 本轮窄屏改为左侧；**文档 § Layout 这一行未改**（用户只授权改 Send button 一行，见 §四 遗留） | **已对齐**（实现） |
| 附加按钮形态 | 28×28 幽灵按钮，只留 `+`（`▧` 与「图片」在窄屏 `display: none`），`border: 0` | 28×28（`COMPOSER_ATTACH_HEIGHT`），无底无边 | 未单列（属 Web 呈现） | **已对齐** |
| 附加按钮字号/字重 | 15px / 700 | 15 / `fontWeight:'700'` | — | **已对齐** |
| 附加按钮颜色 | `var(--text-muted)`（hover / focus 才亮） | `colors.indigoText`（静息品牌色） | — | **未改**：Web 有 hover/focus 两态，品牌色留给焦点；App 没有 hover，才用品牌色换可发现性。截图里 `+` 是弱化灰 |
| 附加按钮热区 | 44×44 = 28 + `::after inset:-8px` | 44 = 28 + `hitSlop` 8 | 「send and attach are ≥ 44 pt on phones」 | **已对齐** |
| 发送圆视觉 | **32×32**（`width/height/min-height: 32`，手机档不再放大） | 32（`COMPOSER_SEND_SIZE`），`borderRadius` 16 | 本轮把「`<768px` → 44×44」改成「视觉恒 32，44 是命中区」 | **已对齐** |
| 发送圆热区 | 44×44（`::after` 绝对 44 居中） | 44（`COMPOSER_SEND_HIT`，`hitSlop` 6） | 同一口径 | **已对齐** |
| 发送圆内的 `↵` | 16px（窄屏沿用手机档已上线值） | 17 / lineHeight 20 | 未单列 | **未改**：字体族不同（web mono vs RN 系统字体），逐像素追 1px 没有收益 |
| 右侧小号 glyph | 没有独立小号 glyph：`↵` 在圆内；`esc 中断` 只在运行中出现 | `↑`（优先级发送，28 宽）+ `↵`（圆内） | 「右侧小号 glyph」两端同位置 | **已对齐（位置/间距）**：Web 没有 priority-send 入口（Enter = 发送、Ctrl+Enter = 排队），因此没有 `↑`；可对齐的是**圆与输入框的间距 = 8px**，已量到 8.00 |
| 输入行间距 | `gap: 8px`（`＋↔输入` 8.00，`输入↔圆` 8.00） | `COMPOSER_ROW_GAP = 8` | 未单列 | **已对齐** |
| 输入行提示符 | `›` 在 ≤900px `display: none` | 无 `›` | — | **已对齐**（768–900 也一起隐藏，否则窄屏两档不一致） |
| 占位符 | `问点什么…` / `Ask anything…`（i18n） | 同一个 key：`问点什么…` / `Ask anything…` | `问点什么…`；`Ask anything…` | **已对齐**（中文没改成英文） |
| 上下文行位置 | 卡内底部，1px 分隔线左右各内缩 15px（1 边框 + 14 内边距） | 卡内底部，`COMPOSER_CONTEXT_DIVIDER_INSET = 14` | 「inside the card」 | **已对齐** |
| 上下文行间距 | 分隔线上方 10px（`--dock-gap`）、分隔线下方 6px | `COMPOSER_CONTEXT_GAP = 10` | 「10px under the input」 | **已对齐** |
| 上下文行 chip | 24 高 / 圆角 8 / 字号 12 / 间距 6（≤767px 放大到 44 高做触控） | 24 高 / 圆角 8 / 字号 12 / 间距 6；整行高 30 | 未逐项列 | **未改**：Web 手机档 chip 已是 44 高触控目标（≥ App 的 30），改小会降低可达性 |
| 上下文行数据 | `⑂ 分支 · 未记录 · 项目 · agent · 模型` | `⏳ Managed loop · 用户 · agent · 模型` | — | **未改**（按用户要求：各端数据语义各留各的，不跨端替换） |
| 卡片圆角 | 22px（`--dock-radius`） | 22（`COMPOSER_CARD_RADIUS`） | 22px | **已对齐** |
| 卡片边框 | 1px 四边（`--border`） | 1（`COMPOSER_CARD_BORDER`） | 1px 四边 | **已对齐** |
| 卡片内边距 | 14 / 14 / 10（`--dock-pad` / `--dock-pad-bottom`） | 14 / 14 / 10（`COMPOSER_CARD_PAD_*`） | 14px 14px 10px | **已对齐** |
| 卡片左右留白 | 12px（`width: calc(100% - 24px)`） | **14pt**（`COMPOSER_GUTTER_NARROW = 14`） | 表里写「`<768px` → 12px / compact → 12pt」 | **未改**：`apps/mobile` 本轮禁改；且这是 App 侧与文档的**既有**漂移（文档说 12、代码是 14），需要 App owner 或文档 owner 定一个数。见 §四 |

## 二、截图与判据

`01–02` 是整屏（390×844 @2x），`03/05` 是卡片特写（裁切 @2x），`04` 是宽屏反证（1280×900 @2x）。

| 图 | 判据（脚本里逐条断言，全绿） |
| --- | --- |
| `01-narrow-390-light.png` | 浅色整屏：`＋` 在输入左侧、右侧 32 圆、下方上下文行都可见；占位符「问点什么…」；卡片 22 圆角 / 1px 四边 |
| `02-narrow-390-dark.png` | 同一条判据在深色下重跑（`--border` / 表面色换一套，几何不变） |
| `03-narrow-390-composer-light.png` | 卡片特写：`＋` 28×28 距卡左 15px；输入行距 8px；圆 32×32 距卡右 15px；分隔线内缩 15px；`›` 已隐藏 |
| `05-narrow-390-running-light.png` | 运行态（最易破版）：`↵` + `esc 中断` + `■` 同一行，`■` 视觉 32 / 热区 44，`esc 中断` 夹在两者之间且同一条中线，输入区仍 ≥120px、无横向溢出 |
| `04-wide-1280-light.png` | 反证宽屏没被误伤：`＋` 仍在输入**右侧**、`+ ▧ 图片` 胶囊与 `›` 提示符都在，圆 32×32 且**没有** `::after` 热区 |

实测数字（`capture-composer-narrow.mjs` 输出）：

```
390 light：＋ 28×28（hit 44px） · 输入 260px · 发送 32×32（hit 44px） · 行距 8/8
390 light running：发送 32 + 中断提示 50px + 停止 32×32 · 输入 162.19px
1280 light：＋ 左 739 / 输入右 729 · 发送 32×32（hit none）
composer narrow parity (390 / 1280): 32 passed, 0 failed, 32 total
```

## 三、复跑

```bash
cd apps/web
node scripts/composer-narrow-parity.test.mjs          # 源级契约（8 条）
npm run e2e:composer-narrow                           # 浏览器实测 + 重拍本目录截图
E2E_SKIP_BUILD=1 npm run e2e:composer-narrow          # 跳过 build
```

## 四、遗留 / 需要决策

1. **`docs/brand/COMPOSER.md` § Anatomy 的 Send / Attach 两行已同步**（2026-12-12 收尾）：
   Send 行改为「Web 视觉恒 32、44 是透明命中区；App 32 视觉 + 44 热区」；Attach 行改为
   「≥901px 在 send 右侧 32px ghost；≤900px 在输入左侧 28 视觉 + 44 热区；App 28/44」。
2. **卡片左右留白 Web 12px vs App 14pt**（文档写 12）：已在文档 § Layout 表下方加
   「已知漂移」标注 —— **只标注、不改数值**，等 App owner 定数。
3. 文档里仍有三处旧口径未改（超出授权，待 Owner 决定）：§ Layout 的 `Image button`
   一行、§ Deviations 里「phone breakpoint grows it to 44×44」与「Image button 32px」、
   § Accessibility 的「attach button 32px high」。详见本轮报告第 3 节。
