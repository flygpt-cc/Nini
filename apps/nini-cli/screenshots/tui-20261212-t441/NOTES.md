# T441 — 输入区突出（品牌卡片 + `↵` 发送徽标）

日期 2026-12-12。代码：`apps/nini-cli/nini_cli/tui/widgets.py`（`PromptArea`）、
`apps/nini-cli/nini_cli/tui/app.tcss`。截图由真实 `NiniTUIApp` + Textual pilot
导出（`export_screenshot`）；SVG 是原始产物，PNG 由 `qlmanage` 预览转换。

## 怎么复现

```bash
cd /Users/jerry/nini
uv run python apps/nini-cli/scripts/tui_input_emphasis_screenshot.py
```

脚本用 `tests/test_tui_app.py` 的 `FakeClient`（协议替身，不需要后端），
窗口 110×32，语言 zh。

## 每张图看什么

| 文件 | 场景 | 对应判据 |
| --- | --- | --- |
| `input-focus-dark.svg/.png` | 深色、聚焦、有草稿 | ① 浮起卡片（`$nini-overlay` 底 + 四边 `round` 边框，两列页面留白）；② 聚焦态：四边 `$nini-brand`；③ 有字 → `↵` 徽标亮（brand 底 + ink 字） |
| `input-focus-light.svg/.png` | 浅色，同上 | ④ 深浅两套主题都正确（全部来自 palette token） |
| `input-empty-dark.svg/.png` | 深色、聚焦、空稿（placeholder） | ③ 空稿 → `↵` 徽标弱态（`$nini-faint` 字 + `$nini-overlay` 底） |

## 取到的 token 解析值（脚本打印 + SVG fill 双重取证）

深色（`NINI_THEME=dark`）：

```
聚焦、有字  border      = ('round', Color(90, 162, 255))     # $nini-brand #5AA2FF（四边）
            background  = #12121A                            # $nini-overlay
            badge       = #000000 on #5aa2ff                 # $nini-ink on $nini-brand
                          SVG: rect #5aa2ff (24.4px = 2 格) + text fill #000000
            region      = 72×3（1 行草稿 + 上下两条边框）
空稿（聚焦）badge       = #9a9a9a on #12121a                 # $nini-faint on $nini-overlay
                          SVG: rect #12121a + text fill #9a9a9a
```

浅色（`NINI_THEME=light`）：

```
聚焦、有字  border      = ('round', Color(75, 75, 224))      # $nini-brand #4B4BE0
            background  = #FFFFFF                            # $nini-overlay
            badge       = #F4F4F0 on #4b4be0                # $nini-ink on $nini-brand
```

其余状态（由测试钉住，未截图）：失焦 `.edge` `$nini-edge`（深色 #2A2A2A / 浅色
#C6C6BE）；运行 `.running` 四边 brand（即使失焦）；离线 `.offline` 四边
`$nini-faint`（优先于 focus 与 running），徽标回到弱态；运行时徽标字形为 `■`、
底色 `$nini-warn`。

## 与 T441 原 expect 的偏差（用户已拍板，按品牌文档执行）

T441 任务卡建于 2026-12-03，早于 `docs/brand/COMPOSER.md` 的 2026-12-08 冻结
（commit `4e849c44`）。品牌文档明确：

> "one floating card … a `round` border on all four sides"、
> "no left rail since 2026-12-08"、"no separate top rule"、
> "the border itself is the state signal"。

因此：

* **原 expect ①「左侧一条 brand 竖 rail（$nini-brand）」——取消**：2026-12-08
  品牌评审删掉了 rail，改由四边边框 + 抬起底色做分层；本卡再画 rail 会与
  `test_tui_chrome.py` / `test_tui_theme.py` 的既有断言（"never a left rail
  column"）和品牌文档直接冲突。
* **原 expect ①「顶部一条 hairline」——取消**：同一冻结明确 "no separate top
  rule"；顶边就是 `round` 边框本身。
* 保留并发扬的：**抬起底色**（`$nini-overlay`，原样不动）与 **聚焦可区分**
  （`edge → brand`，且不靠光标：四边一起变色；`.running` 失焦仍亮，`.offline`
  优先变 faint）。
* 真正的新增是 **`↵` 发送徽标**（COMPOSER.md 的 "Send button: `↵` 2-cell
  badge" 与 States 表），四态都按文档实现。

## 附带修的一个真实缺口（不是改设计）

`PromptArea` 是 1 行视口的 ScrollView：草稿溢出时 Textual 会在右侧预留 2 格
滚动条槽。修徽标时实测这会把首行右端的徽标裁掉（草稿多行时 SVG 里徽标
整个消失），并把主题的滚动条色块画进卡片。因此给卡片加了

```css
scrollbar-size-vertical: 0;
scrollbar-size-horizontal: 0;
```

滚动仍然可用（光标跟随、滚轮），只是不再为 1 行视口画一条没有信息量的滚动条。
HEAD 的外观不受影响（HEAD 无徽标，被裁掉的只是空白格）。

## 已知边界 / 降级

* `↵`（U+21B5）与 `■`（U+25A0）依赖终端字体：缺字形时该格可能显示豆腐块，
  但状态仍可读——空稿是 plate 底 + faint 字，有字是整块 brand 填充。
* 内容宽 < 24 格时徽标整块消失（不 reserve、不绘制），把三格还给草稿，避免
  「一行一个字」。
* 无动画：终端没有过渡，focus / running / offline 只是一组静态颜色。
