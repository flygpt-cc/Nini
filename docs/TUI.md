# Nini TUI — 键位与交互契约

> 交互设计参考 [opencode](https://github.com/sst/opencode)（MIT）：**动作 ID 与默认键位对齐 opencode**，
> 代码为本仓库自研实现（未复制 opencode 源码）。键位表即实现：`nini_cli/tui/keymap.py::ACTIONS`
> 是唯一的动作注册表，组件不判断原始键，只把 `action.id` 交给 `NiniTUIApp.dispatch()`。

- 代码：`apps/nini-cli/nini_cli/tui/{keymap,app,widgets,render,markdown,palette,store,client,status_line}.py`
- 测试：`apps/nini-cli/tests/test_tui_keymap.py`（34）+ `test_tui_app.py`（23）+ `test_tui_at_complete.py`（8）+ `test_tui_completion.py`（16）+ `test_tui_shell_output.py`（3）+ `test_session_path.py`（7，路径规则，见 §4.1.6）+ `test_tui_markdown.py`（29）+ `test_tui_theme.py`（21）+ `test_tui_performance.py`（20）+ `test_tui_lazy_load.py`（16）+ `test_tui_store.py`（12）+ `test_tui_chrome.py`（26）+ `test_tui_queue.py`（19）+ `test_tui_turn_status.py`（13）+ `test_tui_turn_animate.py`（49）+ `test_turn_status.py`（9）+ `test_pointer_targets.py`（9）+ `test_tui_splash.py`（32）+ `test_tui_selection.py`（10）+ `test_tui_pointer_state.py`（4）+ `test_tui_modal_dismiss.py`（4）+ `test_tui_projects.py`（11，`/project`，见 §4.2）（整套 `uv run pytest apps/nini-cli -q` → 962 passed，2026-12-07，上面只列主要用例文件）

- 截图：<http://127.0.0.1:8766/docs/nini/tui/tui-after.png>（视觉重做后）·
  <http://127.0.0.1:8766/docs/nini/tui/tui-before.png>（重做前）·
  <http://127.0.0.1:8766/docs/nini/tui/keymap.png>（命令面板）·
  <http://127.0.0.1:8766/docs/assets/theme/tui-dark.svg>（深色，2026-12-03）·
  <http://127.0.0.1:8766/docs/assets/theme/tui-light.svg>（浅色，同一会话）·
  <http://127.0.0.1:8766/docs/nini/tui/tui-lazy-empty.png>（启动空状态）·
  <http://127.0.0.1:8766/docs/nini/tui/tui-lazy-earlier.png>（滚到顶部「加载更早」）
- 运行态动画（§1.6.1，N97；回合级两态见 §1.6.2，N98）：<http://127.0.0.1:8766/docs/nini/tui/turn-anim-running-a.png>（运行中）·
  <http://127.0.0.1:8766/docs/nini/tui/turn-anim-running-b.png>（运行中 + 队列插队提示）·
  <http://127.0.0.1:8766/docs/nini/tui/turn-anim-completed.png>（完成态）·
  <http://127.0.0.1:8766/docs/nini/tui/turn-anim-running-a-light.png>（浅色，同一帧）·
  <http://127.0.0.1:8766/docs/nini/tui/turn-anim-real-running.png>（真 service，不定式进度条）·
  <http://127.0.0.1:8766/docs/nini/tui/turn-anim-real.png>（真 service，完成态）
- 进场与加载过渡（§1.7，N103）：<http://127.0.0.1:8766/docs/nini/tui/splash-mark.png>（mark + wordmark + 扫描线）·
  <http://127.0.0.1:8766/docs/nini/tui/splash-mark-only.png>（纯 mark 帧）·
  <http://127.0.0.1:8766/docs/nini/tui/splash-ui.png>（overlay 清除后的 UI）·
  <http://127.0.0.1:8766/docs/nini/tui/session-opening.png>（打开会话 loading）·
  <http://127.0.0.1:8766/docs/nini/tui/waiting-model.png>（等待首个 token，>8s）·
  时间线四帧（80×24，默认 1400 ms）：
  <http://127.0.0.1:8766/docs/nini/tui/splash-timeline-300.png>（mark 淡入完成）·
  <http://127.0.0.1:8766/docs/nini/tui/splash-timeline-650.png>（wordmark + 扫描起手）·
  <http://127.0.0.1:8766/docs/nini/tui/splash-timeline-1050.png>（hold）·
  <http://127.0.0.1:8766/docs/nini/tui/splash-timeline-1350.png>（溶解中）·
  浅色同名 `-light` 一组；三种尺寸
  `splash-mark-80x24.png` / `splash-mark-110x34.png` / `splash-mark-140x40.png`（同名 `-light`）

---

## 1. 结构

```
keymap.py     ACTIONS（action id → 默认键 → handler 名 → scope）+ Keymap（配置覆盖、解析、查询、display）
   │              ↑ 无 Textual import，可 headless 测试
app.py        NiniTUIApp：动态生成 Textual Binding、leader 状态机、dispatch() → handler
widgets.py    PromptArea / TranscriptView / *Dialog：只查 scope 键位表并发 action id
tui_main.py   nini（无子命令）入口 + --screenshot / palette 截图 harness
```

三处"按键"来源，互不重叠：

| scope | 谁在用 | 机制 |
| --- | --- | --- |
| `app` | 全局快捷键 | `App._bindings.bind()` 动态生成，`priority=True`，`check_action()` 在弹窗时关闭 |
| `prompt` | 输入框 | `PromptArea._on_key` 查 `keymap.lookup(key, scope="prompt")`（TextArea 自己消费按键，必须先查） |
| `messages` | 消息区滚动 | `TranscriptView.on_mount` 绑定；输入框为空时 PromptArea 也把滚动键转发过来 |
| `dialog` | 命令面板 / 会话列表 / 确认框 / 重命名 / 模型 / Agent | `KeymapDialog` 基类在 `on_mount` 按配置绑定，方向键与 `<leader>` 一样可改 |

### 1.1 视觉与 Markdown 渲染（2026-12-02 视觉重做）

渲染分三层，互不知道对方的实现：

```
render.py    一条消息 → 逻辑 Text 行 + 可点击卡片区间（纯函数）
markdown.py  按块切分 markdown，缓存已闭合块，只重渲染尾部未闭合块
palette.py   两套调色板（dark / light）+ rich Theme；渲染层与 CSS 都从这里取值
```

配色纪律：**没有装饰色**。深色是档案馆（纯黑底、冷白字），浅色是纸（暖白底、近黑字），
彩色只留两处：indigo（焦点/选中/当前项竖条）与绿（唯一一处「已连接」圆点）；
警告、错误都是低饱和。**没有 `dim` 样式**，所有颜色都是显式 hex（真彩色），
渲染层禁止依赖终端默认色——浅色终端下也不会出现「白底浅灰字」。

两套色板（`palette.py::DARK` / `LIGHT`，字段一一对应）：

| 角色 | 深色（现状） | 浅色（纸） | 说明 |
| --- | --- | --- | --- |
| 底 `INK` | `#000000` | `#F4F4F0` | 全屏背景、消息区、侧栏 |
| 面板 `PANEL` | `#0A0A0A` | `#FFFFFF` | 输入框、代码块、审批条 |
| 弹层 `OVERLAY` | `#12121A` | `#FFFFFF` | 命令面板 / 会话列表 / `@` 面板 |
| 分隔线 `RULE` | `#1A1A1A` | `#DCDCD6` | 消息头横线、边框 |
| 边线 `EDGE` | `#2A2A2A` | `#C6C6BE` | 代码块 / 工具卡左竖线、输入框底线 |
| 侧栏底 `SIDEBAR` | `#080808` | `#EFEFEA` | 会话台账：比页面底深/浅一档，不画分隔线 |
| 悬停底 `HOVER` | `#202020` | `#E2E2DB` | 鼠标悬停的行 / 卡片底（`SELECT` 仍留给“当前项”） |
| 滚动条 `SCROLL` | `#262626` | `#D8D8D2` | 1 列 thumb，静止态（hover `#4A4A4A` / `#9A9A9A`，拖动 `#8A8A8A` / `#5F5F5F`） |
| 正文 `TEXT` | `#E0E0E0`（15.9:1） | `#141414`（16.7:1） | ≥7:1 |
| 次级 `DIM` | `#8A8A8A`（6.1:1） | `#5F5F5F`（5.8:1） | ≥4.5:1 |
| 极弱 `FAINT` | `#5A5A5A` | `#6E6E6E`（4.6:1） | 元信息；浅色也过 4.5:1 |
| indigo `BRAND` | `#5B5BF5` | `#4B4BE0` | 焦点 / 选中 / 当前项竖条 |
| 成功 `OK` | `#3DDC97` | `#1F8A5F` | 只用于「已连接」圆点 |
| 警告 `WARN` | `#C9A227` | `#8A6A12`（4.6:1） | 低饱和 |
| 错误 `ERR` | `#C25B5B` | `#A33A3A`（5.9:1） | 低饱和 |
| 行内码底 `INLINE_BG` | `#141414` | `#E8E8E2` | 行内 `code` |
| 选中行 `SELECT` | `#1D1D33` | `#E4E4F5` | 侧栏当前项 |

对比度门槛由 `test_tui_theme.py` 断言：浅色正文 ≥7:1、次级/警告/错误/极弱 ≥4.5:1。

**背景是不透明契约**：`render.py::strip_background()` 在每条 Strip 出口补齐当前主题的 `bgcolor`
（默认取 `palette.INK`，代码块/选中/行内码已有的底色原样保留），空白行与滚动条列同样补齐。
原因是 Rich 对未设置底色的 run 给的是 `bgcolor=None`，而 Textual 不会为
`ScrollView.render_line` 的输出补画控件底色——浅色终端下这些格子会直接透出终端的白底
（曾在真实终端上出现「消息区白底黑字」）。

| 元素 | 呈现 |
| --- | --- |
| 消息头 | 用户行 `❯`（brand）+ 细横线 + 右侧时间——**不再印 `you` 标签**，引用前缀本身就是身份；助手 `▏nini`（冷灰小写）；系统行是 `· system`（无斜体、无时间） |
| 引用块（你） | 用户正文首行 `❯ `（brand，2 格），折行续行同为 2 格空栏——整段是一块引用，不是首行带 bullet 的列表；正文按 `终端宽 − 2` 折行，前缀算进宽度预算，不越界 |
| 正文（Nini） | 不缩进、不加前缀，占满宽度；assistant 文本按 Markdown 渲染（标题加粗不放大、列表带 bullet、行内代码 `#D6D6D6 on #141414`、引用 dim+左竖线、链接下划线） |
| 代码块 | `#0A0A0A` 底 + 1 格 `#2A2A2A` 左竖线，pygments 分词后映射成**单色**权重（关键字加粗、注释灰、字符串浅灰） |
| 流式 | 按空行/围栏切块缓存；只有最后一块未闭合块每次重渲染；未闭合围栏按纯文本显示，闭合后才有高亮 |
| reasoning | 挂在消息下方：收起 1 行 `▸ thinking`，点开 6 行预览（流式跟尾部），再点全文；展开态行数恒定，长行不折行（超出以 `… +N` 结尾） |
| 工具卡 | 左竖线 `│ ▸ bash · completed · 12ms` + 缩进；参数 dim / 输出前 3 行 + `… +N lines` / `│ ctrl+t 展开`（无外框、无闭合角） |
| 侧栏 | 宽 34；`SIDEBAR` 极浅底 + 1 列留白，**无右边框**；三段式（`当前项目` / `置顶` / `时间线`），分区标题 1 行、会话 2 行（标题省略号 + `相对时间 · 消息数`）、动作行 1 行；当前项 `SELECT` 底 + 1 列 indigo 竖条，键盘光标 / hover 行是 `HOVER` 底 + `▏`（见 §1.9） |
| 输入框 | 无四边框：提示符 `› ` + 1 条底线（静止 `EDGE`，聚焦 indigo `BRAND`）；无面板底色；**左右各 2 列留白、上方 1 行留白**，不贴终端边框 |
| 审批条 | 无方框：左侧 1 条 `WARN` 竖线 + 文本，底同页面 |
| 状态栏 / 页脚 | 无边框、纯 `DIM` 文字 |

侧栏、消息、工具卡的所有状态色都来自 `palette.py`；`app.tcss` 只负责表面（背景、边线、滚动条）。

### 1.2 主题：深色 / 浅色（2026-12-03）

```
palette.py    Palette(dataclass) × {DARK, LIGHT}；requested_theme() 定模式（auto/dark/light），resolve_theme() 把 auto 落成深/浅
app.py        App.theme = textual-dark / textual-light；get_theme_variable_defaults() 注入 $nini-*
app.tcss      DEFAULT_CSS 只写 $nini-ink / $nini-panel / …，不写死 hex
```

- **解析规则**（`palette.requested_theme` → `palette.resolve_theme`）：
  1. `NINI_THEME`（`auto` | `dark` | `light`）最高优先，覆盖配置（运行时用 `/theme` 可临时压过它，见 1.2 `/theme` 一节）；
  2. 否则读 `~/.nini/config.toml` 的 `[appearance].theme`；
  3. `auto` 看 `COLORFGBG`（格式 `fg;bg`，取**最后一个**字段）：`7` 或 `9–15` 视为浅底
     （`COLORFGBG="0;15"` → 浅色）；缺省、无法解析或 `0/8` → 深色；
  4. 非法值（`NINI_THEME=blue`、`theme = "neon"`、`theme = 42`）**不崩溃**：回落 `auto`，
     右上角 toast + 一条 `!` 系统消息说明原因。
- **两套都要切换**：`App.theme` 跟主题走（`textual-light` / `textual-dark`），
  保证 Input / OptionList / Screen 等 Textual 默认控件不下沉成另一套；我们自己的显式 hex
  通过 CSS 变量 `$nini-*`（`App.get_theme_variable_defaults()`）注入，**任何 `#000000`
  都不允许直接写在 `app.tcss` / `DEFAULT_CSS` 里**——那正是浅色下「黑底白字残留」的来源。
- **渲染层**：`render.py` / `markdown.py` / `widgets.py` 通过 `palette.TEXT` 这类模块属性取色
  （`palette.activate()` 后才生效，避免 `from … import TEXT` 在导入时快照成深色）；
  markdown 的块缓存 key 里带 palette 名，切主题不会复用旧颜色的行。
- 浅色下必须无黑底残留在 transcript（含空白行）、代码块、工具卡、状态栏、输入框、侧栏与弹层；
  `test_tui_theme.py` 逐 segment 断言背景为浅色，并断言 `app.theme == "textual-light"`。

截图：<http://127.0.0.1:8766/docs/assets/theme/tui-dark.svg> ·
<http://127.0.0.1:8766/docs/assets/theme/tui-light.svg>（同一会话、同一尺寸，只切 `NINI_THEME`）。

#### `/theme`：运行时切换（T419，2026-12-12）

```console
/theme          # 一行：当前主题（模式 + 实际生效的深/浅）+ 可用值
/theme dark     # 立即切深色、写回配置
/theme light    # 立即切浅色、写回配置
/theme auto     # 跟随终端（COLORFGBG）重新解析，提示里说明这次落地成了深色还是浅色
```

- **立即生效、不重启**：换 `palette.activate()` 后同步 `App.theme`（`textual-light` / `textual-dark`），
  再 `App.refresh_css()` 重编译样式表——`$nini-*` 的值来自 `get_theme_variable_defaults()`，
  每次重编译都会重新读当前调色板；随后 `_refresh_all(force=True, preserve_anchor=True)` 重绘
  直绘 Rich 的部件（transcript / 状态栏 / 侧栏 / 底栏提示 / 审批条），并丢弃 markdown 的
  `Console` 主题缓存。**不做 `recompose`**：transcript 内容、输入框草稿、滚动位置都原样保留
  （锚点按住，测试逐行断言可视区文本不变、`scroll_offset.y` 不变）。
- **写回配置**：`~/.nini/config.toml` 的 `[appearance] theme = "dark" | "light" | "auto"`
  （`config.set_appearance_theme()`）。与 `language` 同一套按行替换：其他键、注释、空行、
  顺序与 0600 权限原样保留，文件不存在则创建；被替换那一行的**行尾注释**会随该行一起被替换。
- **非法值**（`/theme violet`）→ 输入框上方一行红字「未知主题 `violet`：可用 dark / light / auto」，
  不切主题、不写配置。
- **写盘失败**（只读文件 / 路径是目录）→ 界面照样切换，红字提示「界面已切换，但未写入 `<path>`：…」，
  不回滚配色、不静默。
- **三者优先级**（易混淆，单列出来）：
  1. **显式 `/theme dark` / `/theme light`**：运行时压过 `NINI_THEME`（本次进程按你点的走）；
  2. **`/theme auto`**：按 `palette.resolve_theme(None)` 解析，即 `NINI_THEME`（若设置）否则
     `COLORFGBG`；**只在执行那一刻解析，不监听** tmux/ssh 中途换背景，需要重打一次 `/theme auto`；
  3. **`NINI_THEME`**：仍然决定**下次启动**——运行时切换写的是配置文件，环境变量比它优先，
     所以 `/theme` 的成功提示里会附「注意 `NINI_THEME=…`，下次启动仍以它为准」。
- 覆盖点：`tests/test_tui_theme_runtime.py`（切换 / 草稿 / 滚动 / `auto` 落地值 / 非法值 / 写盘失败 /
  补全候选）、`tests/test_config_theme_write.py`（注释与键序、创建节、0600、先校验后写盘）。

### 1.3 滚动、鼠标与「轻」（2026-12-03 性能修复）

用户反馈三条：**滚轮/翻页滚不动**、**鼠标状态怪**、**卡顿**。三个都是实现缺陷，不是观感偏好：

| 现象 | 真因 | 修法 |
| --- | --- | --- |
| 滚不动（滚轮 / PgUp / PgDn 都「没反应」） | `TranscriptView.render_line(y)` 收到的是**视口坐标**（Textual 已减掉 padding），却被当成绝对内容行去索引 block → 滚动条与 `scroll_offset` 在动，屏幕永远画第 0 行 | `render_line` 加 `scroll_offset.y`；新增 `_strip_at(内容行)` 给所有内部调用 |
| 往上滚了一下，下一段流式输出又弹回底部 | Textual 8 **没有 `Scroll` 消息**，`on_scroll()` 永远不会被调用 → `_follow` 恒为 True，每个 delta 的 `_measure()` 都 `scroll_end()` | `watch_scroll_y()` 直接用偏移判定 follow（`offset >= max_scroll_y`）；冷布局期间只允许「向上」清掉 follow |
| PgUp/PgDn 只有点过消息区才生效，点完还不能打字 | 滚动键绑在 `TranscriptView` 上（widget 级 binding），要先抢焦点；而点击抢焦点又吃掉了下一次击键 | `FOCUS_ON_CLICK = False`（transcript + 侧栏）；`pageup/pagedown` 改为 App 级 priority binding，输入框有焦点时也能滚 |
| 卡片点不准 / hover 到处闪 | 点击按 `event.y + scroll` 换算，漏了 `padding.top`；且没有 hover 概念 | 点击换算减 padding；hover 只作用于**可点击卡片**，用 `SELECT` 底色，且只有「进入/离开卡片」才重绘 |
| 打开 1000 条会话要 0.6s 才可输入 | 首帧把所有 block 都 `render` 一遍算高度（每块约 0.3ms） | 首帧只量**底部一屏**；其余由后台 worker 每批 24 块补量（`await asyncio.sleep(0)` 让出事件循环），量完按「距底部行数」保持阅读位置 |
| 流式输出吃 CPU | ① 事件泵每 40ms 轮询一次（空闲也在轮询）；② 每块 markdown 都新建 `MarkdownIt`（含 linkify 正则编译）；③ `rich.markdown` / `pygments` / `httpx` 在导入期就到场 | ① 事件驱动 + 16ms 合并窗；② 进程级共享 parser；③ 三者改懒导入；④ 每次 delta 只失效被触碰的 block，且保留它的 Strips（不再渲染两遍） |

**滚动契约**（`test_tui_performance.py` 断言）：

- `render_line(y)` = 视口第 `y` 行 = 内容第 `y + scroll_offset.y` 行；滚轮、PgUp/PgDn、
  `messages.*` 动作、`go_top/go_bottom` 共用同一条换算。
- `_follow` 是**位置**不是模式：只有「滚到底」才跟随；用户停在上面时，新消息、换宽、
  后台补量都不得改变阅读位置（按 `max_scroll_y - offset` 锚定）。
- 滚动条是 **1 列**（`scrollbar-size-vertical: 1`），无箭头、无轨道底色（thumb 画在 `INK`
  上），三种模式见 §1.5；溢出时才占列，且一旦占用就保持 `stable`，换行宽度不会在 72/71
  之间来回跳（`auto` 从「不溢出」跨到「溢出」时只发生一次 1 列变化，之后不再抖动）。

**「轻」的口径**（`apps/nini-cli/scripts/tui_bench.py`，真实 pty，3 次中位数，
110×34，1000 条消息，50 δ/s）：

| 指标 | 修复前 | 修复后 | 目标 |
| --- | --- | --- | --- |
| 启动 → 首帧 | 168 ms | **120 ms** | — |
| 启动 → 可输入 | 622 ms | **183 ms** | < 300 ms |
| 按键回显（1 字节 → 屏上出现） | 23.4 ms | **21.5 ms** | < 30 ms |
| 滚轮 → 重绘一帧 | 8.8 ms | **8.0 ms** | < 16 ms |
| 空闲 CPU（一个核的 %） | 1.11% | **0.66%** | ≈ 0 |
| 50 δ/s 流式 CPU / 帧率 | 35.8% / — | **25.9% / 33 fps** | 不卡 |

以上 6 个「修复后」数字取自同一次 `--runs 3`；同一台机器上重复跑，启动首帧/可输入落在
120–142 ms / 180–210 ms，基线 622 ms 与之不在一个量级，差值来自「首帧是否量完 1000 块」。

- 首帧之前基线要 622ms 是因为「先量完 1000 块再画」，与机器无关；
  修复后首帧与历史长度解耦（首帧只量 ~53 块）。
- 空闲时唯一的周期性工作是输入框光标闪烁（0.5s，2 次/秒，单格重绘）与 Textual
  每秒一次的 `Update`；事件泵已无轮询（`EventPump` 挂在 `asyncio.Event` 上）。
  纯 Textual 空 App 的地板是 0.07%。
- 回显 23.4→21.5ms 都在 30ms 门内且差异在噪声范围；这一项的瓶颈是终端逐帧 diff，不在 Python。

截图（stub service，同一会话的滚动中间态与卡片 hover 态）：

| 文件 | 说明 |
| --- | --- |
| <http://127.0.0.1:8766/docs/nini/tui/tui-scroll-mid.png> | 停在 turn 28–31（非底部），右侧滚动条 thumb 在中间 |
| <http://127.0.0.1:8766/docs/nini/tui/tui-scroll-card.png> | 工具卡展开 + hover（`SELECT` 底），页脚变 `ctrl+t 折叠` |
| <http://127.0.0.1:8766/docs/nini/tui/tui-scroll-card-light.png> | 同上，浅色主题（`NINI_THEME=light`）：纸底、hover 为 `#E4E4F5`、无黑底残留 |

复现命令：`uv run python apps/nini-cli/scripts/tui_bench.py --runs 3`
（`--json` 出机器可读的 `screenshots/tui-bench.json`；`--stream-rate 0` 关掉压力阶段）。
截图：`uv run python apps/nini-cli/scripts/tui_scroll_screenshot.py [zh|en] [suffix]`
（`NINI_THEME=light … zh -light` 出浅色版）。

### 1.3.1 安静边框与一条滚动条（2026-12-03 视觉收敛）

用户口径：**滚动条太丑、边框太多；轻、简、安静，像档案馆台账。** 原则是「能用留白和字重
解决的不用线；必须用线时 1px、不闭合」。

**滚动条**（`[appearance] scrollbar`，默认 `auto`；非法值回落 `auto` 并给 warning）：

| 值 | 行为 |
| --- | --- |
| `auto` | 1 列；内容不溢出时**完全不占位**，溢出时才占 1 列并保持 `stable`（跨越阈值只发生一次换行宽度变化，之后不抖动） |
| `thin` | 1 列；始终预留该列（零布局位移），无内容溢出时不画 thumb |
| `hidden` | 不画 thumb、不占列；滚轮 / PgUp / PgDn 仍可滚动 |

三种模式都：**宽度 1 列**（`scrollbar-size-vertical: 1`、横向 `0`）、无箭头按钮、无轨道底色
（`scrollbar-background: $nini-ink`，侧栏用 `$nini-sidebar`）；thumb 静止 `SCROLL`、hover
`SCROLL_HOVER`、拖动 `SCROLL_ACTIVE`（深/浅两套见 §1.1 色板）。实现：
`TranscriptView.set_scrollbar_mode()` + `_sync_scrollbar()`（用自身溢出账本而非 Textual
滞后的 `show_vertical_scrollbar` 推导列宽，wrap 与 thumb 永远同列）；CSS 类
`.has-overflow` / `.scrollbar-thin` / `.scrollbar-hidden` 在 `app.tcss`。

**边框清单**：

| 元素 | 现在是 |
| --- | --- |
| 输入框 | 无四边框；`› ` 提示符 + 底部 1 条细线（聚焦 indigo）；左右各留 2 列、上方留 1 行（见 §1.3.3.1） |
| 侧栏 | 无右边框；1 列留白 + `SIDEBAR` 极浅底 |
| 工具卡 | 无外框；左侧 1 列 `│` + 缩进 |
| 审批条 | 无方框；左侧 1 条 `WARN` 竖线 + 文本 |
| 状态栏 / 页脚 | 无边框，纯 `DIM` 文字 |
| 代码块 | 只留 `PANEL` 底（深色 `#0A0A0A`）+ 左竖线 |
| 弹窗 / 补全面板 | 只保留单细线（`border: solid`，不再 `tall`/双线/圆角堆叠） |
| 分隔 | 1 行 `─` 的 dim 版本（消息头），不闭合 |

输入框的实现要点：`PromptArea` 覆写 `gutter_width = 2` 并重画 `render_line`，让 `› ` 占住
TextArea 的 gutter（光标 / 点击 / 换行都对齐）；TextArea 自带主题会画面板底和灰色当前行，
因此注册 `nini-quiet` 主题：base = `TEXT on INK`、caret = `BRAND on INK`、无当前行底色。

截图（真实 `NiniTUIApp` export，深/浅 × 静态/滚动中 + 无框主界面）：

| 文件 | 说明 |
| --- | --- |
| `apps/nini-cli/screenshots/tui-main-quiet.png` | 深色主界面：无框输入框 + indigo 底线、审批条左竖线、侧栏无右边框、工具卡左竖线 |
| `apps/nini-cli/screenshots/tui-scroll-mid-quiet.png` | 深色：停在会话中部，右侧 1 列 thumb（无轨道、无箭头） |
| `apps/nini-cli/screenshots/tui-scroll-card-quiet.png` | 深色：工具卡 hover/展开，左竖线 + `SELECT` 底 |
| `apps/nini-cli/screenshots/tui-scroll-mid-quiet-light.png` | 浅色：纸底、`SIDEBAR #EFEFEA`、thumb `#D8D8D2` |
| `apps/nini-cli/screenshots/tui-scroll-card-quiet-light.png` | 浅色：同上 + 工具卡 hover |

复现：`NINI_THEME=dark uv run python apps/nini-cli/scripts/tui_scroll_screenshot.py zh -quiet` ·
`NINI_THEME=light … zh -quiet-light`；
`NINI_THEME=dark uv run python apps/nini-cli/scripts/tui_screenshot.py zh apps/nini-cli/screenshots/tui-main-quiet.svg`。
测试：`apps/nini-cli/tests/test_tui_chrome.py`（13 条：色板、1 列 / 三模式、无闭合框、
输入框底线聚焦变色、工具卡左竖线、深浅两套）。

### 1.3.2 焦点、鼠标指针与即时切换（2026-12-03）

用户口径：**鼠标状态还是不对，焦点图标没出现；会话点击切换有延时**。三条一起改：

**焦点始终可见**：状态栏在 workspace 后面显示 `项目：全部` / `项目：<项目名>`（`/project` 的当前筛选，
见 §4.2），再往后是 `▸ 输入 / 对话 / 会话 / 审批`（`▸` 是 `BRAND`，
文字 `DIM`），由 `on_descendant_focus/blur` 即时刷新；不再只靠输入框那条 1px 底线
（在小终端/暗色下几乎看不见）。`NiniTUIApp._focus_label()` 是唯一判定处。

**OSC 22 指针形状**（`nini_cli/tui/pointer.py`）：`PointerCursor` 只在「悬停种类」翻转时
写一次，三种形状：可点元素 `ESC ]22;pointer ESC \`（手型）、文本输入 `ESC ]22;text ESC \`
（I-beam）、只读正文/失焦 `ESC ]22;default ESC \`（箭头）；同一行内滑动零写入。写入
走 Textual driver（headless/redirect 自动变成 no-op），模态打开/关闭、应用失焦、退出都会
`reset()`。支持 iTerm2 3.5+ / Ghostty / kitty / foot / WezTerm / xterm 367+，不支持的终端
忽略该序列——所以视觉兜底永远同时存在：

| 可点元素 | 视觉兜底（pointer 之外的证据） |
| --- | --- |
| 会话行 | 整行 `HOVER` 底 + 左 1 列 `▏`（`BRAND`）；当前会话仍是 1 列 `BRAND` 竖条（不再被裁切） |
| 工具卡 / thinking 卡 | 卡片 `HOVER` 底 + 左侧 `│` 变 `BRAND` |
| 弹窗 / 命令面板 / 模型 / 会话面板 / `@` 补全的行 | 行高亮（OptionList）+ 状态栏 `↗ 点击选择` |
| 审批条 | 背景 `HOVER` + 左侧 `WARN` 竖线保持；状态栏 `↗ 点击聚焦，y/a/n 选择` |
| 纯文本 / 只读文件树 / 顶栏展示位 | 不设 pointer、不重绘、不发字节 |

**点击聚焦 + type-through**：点击对话区或侧栏会真的把焦点切过去（PgUp/PgDn、方向键可用），
状态栏同步变 `▸ 对话 / 会话`；但用户一按可打印字符（含空格），`TranscriptView` /
`SessionList` 的 `_on_key` 把字符交回 `app.type_through()`：输入框获得焦点且字符原样插入，
不丢字、不触发卡片的 space 折叠。

**会话切换「点了立刻有反应」**（`open_session`）：

1. 先同步把 `store.active_session` 指向被点的会话并 `_refresh_all()` → 侧栏高亮立刻移动；
2. 对话区立即渲染 `· 正在打开 <title>…`（`render_opening`），不显示上一个会话的内容；
3. 每次打开自增 `_switch_generation`；迟到的 snapshot 回来时 generation 不匹配就丢弃，
   快速连点 A→B 永远只应用 B；
4. HTTP 在事件循环的 worker 里 await，点击处理本身没有同步重活；
5. 数据到达后 `load_snapshot` + `go_bottom()`，loading 行被真实内容替换。

**实测**（真实 service，6200 条消息的会话，`apps/nini-cli/scripts/tui_click_latency.py`，
真 pty 里跑真实 `NiniTUIApp`，5 次）：

| 指标 | 5 次 | 中位数 | 目标 |
| --- | --- | --- | --- |
| 点击 → 侧栏高亮 | 1.82 / 1.92 / 2.17 / 2.46 / 2.61 ms | **2.17 ms** | < 16 ms ✅ |
| 点击 → 内容出现 | 40.96 / 41.38 / 43.61 / 47.74 / 57.01 ms | **43.61 ms** | — |

复现：`NINI_SERVICE_URL=http://127.0.0.1:4199 NINI_HOME=<home> uv run python apps/nini-cli/scripts/tui_click_latency.py --target ses_slow --runs 5`
（`--home` 指向已启动的 service 状态目录；脚本只在 pty 里驱动真实 TUI）。

截图（hover + focus，深/浅）：

| 文件 | 说明 |
| --- | --- |
| `apps/nini-cli/screenshots/tui-hover-quiet.png` | 深色：悬停第二个会话行（`HOVER` 底 + `▏`），状态栏 `▸ 输入` + `↗ 点击打开` |
| `apps/nini-cli/screenshots/tui-hover-quiet-light.png` | 浅色：同一状态，纸底 `HOVER #E2E2DB` |

### 1.3.3 输入区细节清单（2026-12-03）

用户口径：**「TUI 输入框需要能够有输入的鼠标光标」**。输入区的鼠标指针、caret、焦点、
边框与滚动条是一组不可回退的细节；后续任何改动都要逐条核对（`test_tui_queue.py`,
`test_tui_chrome.py` 是这些 invariant 的机器证据）：

| # | 细节 | 必须成立（invariant） | 证据 |
| --- | --- | --- | --- |
| 1 | 指针形状 · 输入框 | `PromptArea` 悬停 = `ESC ]22;text`（I-beam），**绝不是** `pointer` | `test_hovering_the_prompt_is_an_i_beam_written_once` |
| 2 | 指针形状 · 输入框（弹窗内） | 文件筛选 / 重命名 / 搜索 / 命令面板的 `Input` = `text`（`NiniTUIApp._pointer_target` 统一判定） | `test_panel_rows_make_the_pointer_a_hand…` + 下文表格 |
| 3 | 指针形状 · 可点元素 | 会话行、工具卡、面板行、审批条 = `pointer`（手型） | `test_hovering_a_session_row_stays_a_hand` |
| 4 | 指针形状 · 只读正文 | 对话正文 / 只读文件树 / 顶栏展示位 = `default`，不写字节、不重绘 | `test_plain_text_hover_does_not_write_or_repaint_neither` |
| 5 | 写入门槛 | 只在「悬停种类 + 形状」翻转时写一次；同一输入框内移动不重复写 | 同上 #1；`PointerCursor.set_shape` 去重 |
| 6 | 恢复 | 移出 / 失焦 / 打开模态 / 退出 → `default` | `test_opening_a_modal_or_leaving_restores_the_default_cursor` |
| 7 | caret · 存在 | 输入框获得焦点时有可见 caret；失焦立即消失 | `test_prompt_caret_is_a_brand_block_while_focused` |
| 8 | caret · 颜色 | `cursor_style = Style(color=INK, bgcolor=BRAND)`：深色下亮 indigo 块、浅色下深 indigo 块，两套主题都清晰 | `test_caret_style_contrasts_in_both_palettes[dark/light]` |
| 9 | caret · 节奏 | `cursor_blink = False`（档案馆风格：常亮细块，不刺眼，截图永远可见） | `PromptArea.__init__` |
| 10 | caret · 不被 gutter 覆盖 | `render_line` 只在左侧补 `› `（2 列），caret 画在内容列内，永不被 glyph 遮住 | 同上 #7（渲染 strip 中 caret 段存在） |
| 11 | 焦点指示 | 状态栏 `▸ 输入 / 对话 / 会话 / 审批` + 输入框底线 `BRAND`（失焦 `FAINT`） | `test_tui_chrome` 焦点用例 |
| 12 | 边框 | 输入框无四边框，只有 1 条底线（`border: none; border-bottom: solid`） | `test_tui_chrome` 无边框契约 |
| 13 | 滚动条 | 输入区/正文滚动条 **1 列** thumb，无箭头、无独立轨道 | `test_tui_chrome` 滚动条契约 |
| 14 | 外边距 | 输入框左右各 2 列、上方 1 行留白，永不贴终端边框；队列条缩进与它一致（见 §1.3.3.1） | `test_composer_keeps_two_columns_of_paper_on_each_side` · `test_queue_rows_sit_inside_the_composer_indent` |

指针分级（谁是 text / pointer / default）：

| 区域 | 形状 | 实现处（N112 起统一分类） |
| --- | --- | --- |
| 输入框（`PromptArea`） | `text` | `NiniTUIApp._pointer_target` |
| 弹窗里的 `Input`（命令面板、历史搜索、重命名） | `text` | 同上 |
| 会话行 | `pointer` | 同上（`SessionList.row_at_screen`） |
| 工具卡 / thinking 卡 | `pointer` | 同上（`TranscriptView.card_at_screen`） |
| 审批条 | `pointer` | 同上 |
| 命令面板 / 会话面板 / 模型 / `@` 补全的行 | `pointer` | 同上（`OptionList`） |
| 对话正文、只读文件树、顶栏 | `default` | 同上（未命中任何可点元素） |

> 反面例子（禁止）：输入框设成 `pointer`。手型承诺「点一下会打开什么」，而点输入框
> 实际是放置 caret——这是错误语义，用户会以为是个链接/按钮。

**单点分类（N112 修复「鼠标状态又不对」）**：此前每个 widget 自己的
`on_mouse_move` / `on_leave` 各写一次 OSC 22，谁先谁后取决于 Textual 的
Enter/Leave 队列；从一个「自己没发过 enter」的区域（正文、padding）移出来时，
`_hover` 还是 `None` 直接 return，手型就粘住了。现在 `NiniTUIApp.on_mouse_move`
是**唯一**的形状来源：

```
鼠标移动 → screen.get_widget_at / event.widget
        → 向上走 ancestors，按类型判定 (kind, hint, shape)
        → hover_enter / hover_leave（PointerCursor 只在 (kind, shape) 翻转时写）
```

widget 自己的 `on_mouse_move` 只更新**视觉**（行/卡底色与 `hover_repaints`），
`on_leave` 只清视觉、不再写 OSC 22——两条路径不会再互相覆盖。弹窗开关
（`push_screen` / `pop_screen`）复位后，`call_after_refresh(_restore_pointer)`
会在指针没有移动的情况下按**当前位置**重新分类，关闭弹窗后立刻恢复
`text` / `pointer`，不会停在箭头。

### 1.3.3.1 输入区外边距：三端一致（2026-12-04，对齐 Web / App）

用户口径：**「输入框外面边界尽量留有 margin，各端设计都要这样设计，输入框需要整体设计，
保证功能性上一致」**。规范源头是 `docs/brand/COMPOSER.md`（Web/App 的 16px 外边距；
终端按列等价换算），三端只换外壳、不换结构：

| 项 | Web / App | TUI 等价 |
| --- | --- | --- |
| 外边距 · 左右 | 16px | 输入区左右各 **2 列**空白（`margin: 1 2 0 2`） |
| 外边距 · 上方 | 12px | 输入区上方 **1 行**空白（与转录区之间） |
| 卡片 | 圆角 + 1px 边框 | 保持无四边框：`› ` 提示符 + 1 条底线（不新加框） |
| 内边距 | 8 / 12px | gutter `› ` 占 2 列，对话行与队列行都从这里起 |
| 提示行 | 11px muted | 已有 `#hint`（muted），位置不变 |
| 队列条 | 同宽 8px | `QueuePanel` 与输入区同 x、同宽（`margin: 0 2; padding: 0 2`） |

**实测布局**（真实 `NiniTUIApp`，`app.prompt.region` / `#chat.region`）：

| 终端 | 侧栏 | #chat | 输入区 x / 宽 | 左空列 | 右空列 | 上方空行 | 输入区行数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 80×24 | 0–33 | 34–79（46 列） | 36 / 42 | 2 | 2 | 1 | 3（不换行） |
| 120×30 | 0–33 | 34–119（86 列） | 36 / 82 | 2 | 2 | 1 | 3（不换行） |

80 列下输入区仍有 42 列框宽（gutter 2 列 + 40 列文本），提示符与草稿都不折行；转录区
以下只有 6 行固定 chrome（空行 + 输入 3 行 + 回合状态 1 行 + 提示 1 行），比改动前多 1 行。

实现：`app.tcss` 与 `PromptArea.DEFAULT_CSS` 的 `margin: 1 2 0 2`（两边同值，避免只有
带 CSS_PATH 的 App 才生效）；`QueuePanel` 改成 `margin: 0 2; padding: 0 2`，于是队列行
与输入框同左边界、同右边界，且永远不比输入框宽。键位、焦点、caret、底线颜色都不动。

| 文件 | 说明 |
| --- | --- |
| `apps/nini-cli/screenshots/composer-margin-80x24.png` | 80×24：转录贴到底部，可见输入框上方 1 行留白与左右各 2 列 |
| `apps/nini-cli/screenshots/composer-margin-120x30.png` | 120×30：运行中 + 1 条队列行，队列缩进与输入文字对齐 |

复现：`uv run python apps/nini-cli/scripts/tui_composer_margin_screenshot.py zh`。
机器证据：`test_tui_chrome.py` 的 `test_composer_keeps_two_columns_of_paper_on_each_side`
（80×24 与 120×30 两个尺寸各查一遍左右留列、上方留行、行数与不换行）与
`test_queue_rows_sit_inside_the_composer_indent`（队列同 x / 同宽 / 紧贴空行）。

已知取舍：80 列下队列行只有 38 格可用（`⏳ 已排队 #N · ` 前缀约 15 格），40 字摘要仍可能
折成两行——这在本次改动前（44 格）就可能发生，本次未改队列文案与截断规则。

### 1.3.4 选择与复制（N112，对齐 Web 的「能选中、能复制」）

用户口径：**TUI 里拖选/复制不可靠**。选择走 Textual 的 Screen 选择层，但两个洞要补：

| 洞 | 现象 | 修法 |
| --- | --- | --- |
| `render_line` 不带内容偏移 | 拖选只能整块选（`get_widget_and_offset_at` 拿不到 offset），看起来「选了全部/选不中」 | `TranscriptView.render_line` 对每行 `apply_offsets(0, content_line)`；`get_selection` 用同一批渲染行的纯文本做 `selection.extract` |
| 拖选结束的 Click 还会折叠卡片 | 在工具卡上拖选，松手后卡片被 toggle，选区被刷掉 | `on_click` 里先看 `self.text_selection`：有选区直接 return（`SessionList` 同） |

配色：选择底 `Screen > .screen--selection` 用 `$nini-selection`（品牌 indigo 低透明：
深色 `#23234A`、浅色 `#D9D9F6`），**不是终端的默认蓝色**。只替换背景，选区里的语法色/
字重保留。`App.ALLOW_SELECT = True`、`TranscriptView.ALLOW_SELECT = True`。

复制路径（`nini_cli/tui/clipboard.py`）：

1. `App.copy_to_clipboard` → OSC 52（ssh 下唯一可用；terminal 不支持则静默忽略）；
2. 同一台机器上再交给 `pbcopy`（macOS）/ `wl-copy` / `xclip`，**这样本机 `pbpaste` 立刻能读到**；
   Textual headless driver（测试 / 截图）跳过这一步，避免每次跑测试都改写开发者的剪贴板。

| 手势 | 有选区 | 无选区 |
| --- | --- | --- |
| `ctrl+c` | 只复制，**不**清草稿 / 不中断 / 不退出 | 保持旧行为（清草稿 → 中断 → 退出） |
| `ctrl+shift+c` | 复制选区 | 复制最后一条回复 |
| `ctrl+y` / `<leader>y`（`messages.copy`） | 复制选区；无选区则复制指针所在块的正文（工具卡输出也行） | 无指针时复制最后一条回复 |
| `/copy` | 复制选区 | 复制最后一条回复 |

复制成功 toast `已复制 N 字`；两个通道都失败 → `复制失败：…`（error）。
`ctrl+c` 的拦截在 `NiniTUIApp.on_event`（key 尚未转发给 `PromptArea` 之前），因为
输入框会先把 `ctrl+c` 当 `prompt.clear` 消费掉。

测试：`test_tui_selection.py`（10 条：选区文本 / 两套主题的底色 / 跨卡片拖选不折叠 /
ctrl+c / ctrl+shift+c / 无选区旧行为 / leader y / `/copy` 两条 / 复制失败）。
截图：<http://127.0.0.1:8766/docs/nini/tui/tui-selection.png>。

### 1.3.5 点遮罩关闭弹窗（N112，对齐 Web）

所有 `KeymapDialog`（命令面板、会话切换、模型、队列、确认、重命名、Agents、Help、
文件、历史搜索）共用一条规则：

| 点击位置 | 行为 |
| --- | --- |
| 遮罩（`event.widget is self`，对话框盒之外） | `finish(None)` 关闭；`call_after_refresh` 把焦点交回 `prompt` |
| 对话框内容（盒子 / 行 / 输入） | 不关闭、不穿透到下层（ModalScreen 本来就独占事件） |
| `esc` | `dialog.close` → 同一个 `finish(None)` |
| 确认框点遮罩 | **取消**（`None` → `bool(None) = False`，`_delete_result` 直接返回，不发 DELETE） |

细节：

- 关闭后的焦点恢复集中在 `KeymapDialog.finish`，`_modal_open()` 仍为真（链式弹窗，
  例如会话面板选中「删除」后弹出的确认框）时不抢焦点；
- 内联 `/` `@` 补全面板不是 modal：`NiniTUIApp.on_mouse_down` 在点击落点不在
  `PromptArea` / `CompletionPanel` 内时收起它，并 `prompt.focus()`——**草稿不丢、caret 不丢**
  （`PromptArea.on_blur` 会先收起面板，所以 App 记住「是 blur 收起的」再补焦点）；
- 弹窗打开时 `push_screen` 会 `_clear_hover()` → 指针回到 `default`，关闭后
  `_restore_pointer()` 恢复。

测试：`test_tui_modal_dismiss.py`（4 条：10 种 modal × 遮罩 / 内容 / Esc / 焦点；
确认框遮罩不删除；打开弹窗指针复位；补全点外收起且不丢焦点）。

**真实 pty 证据**（`apps/nini-cli/scripts/tui_mouse_pty.py`，真 `NiniTUIApp` + 真 pty +
SGR 鼠标序列）：

```
  PASS  输入 → text
  PASS  正文 → default
  PASS  会话行 → pointer
  PASS  回到正文 → default（不再粘住手型）
  PASS  工具卡 → pointer  · @(38,11)
  PASS  OSC 22 只在翻转时写（text→default→pointer→default→pointer→default→text）
  PASS  pty 线上序列与内部状态一致  · 7 条
  PASS  拖选得到文本  · 'he transcript is virtualised: only the lines on screen are p'
  PASS  ctrl+c 没有退出/清空
  PASS  ctrl+c 没有清空选区
  PASS  pbpaste 与选区一致
  PASS  命令面板已打开
  PASS  点遮罩关闭     PASS  关闭后焦点回到输入     PASS  关闭后指针恢复 text
  18/18 checks passed
```

截图：<http://127.0.0.1:8766/docs/nini/tui/tui-modal-open.png>（面板打开）·
<http://127.0.0.1:8766/docs/nini/tui/tui-modal-closed.png>（点遮罩后关闭、`▸ 输入`）。
复现：`uv run python apps/nini-cli/scripts/tui_modal_screenshot.py`。

### 1.4 数据加载：列表 ≠ 内容（2026-12-03）

**键盘协议（iTerm2 + IME）**：`nini_cli/__init__.py` 在任何 `import textual` 之前设置
`os.environ.setdefault("TEXTUAL_DISABLE_KITTY_KEY", "1")`。Textual 8.2.8 默认开启 kitty
keyboard protocol；iTerm2 在 IME 提交候选词时会发带 associated-text 的 CSI-u（如
`ESC[13;;100:102:115:102u`），Textual 不解析，原始转义就进了输入框。禁用后 Alt+Enter
仍是 `ESC CR`（`input.submitPriority`），`shift+enter` / `ctrl+j` 仍是换行。用户可显式设
`TEXTUAL_DISABLE_KITTY_KEY=0` 重新开启（`setdefault` 不覆盖）。

### 1.4 数据加载：列表 ≠ 内容（2026-12-03）

用户口径：**启动只拉会话列表；进会话才拉该会话尾部；往上滚再按需加载；不能把所有会话的内容堆在内存里。**
实现把「内存里有什么」变成一条显式的时间线，而不是启动时的一次性快照。

```
 启动                     选中会话                      滚到顶部(<3 行)                超过上限
 ────                     ────────                      ───────────────                ────────
 info                     snapshot?limit=50             messages?before=oldest_seq     丢弃最旧一页
 sessions?limit=30   →    渲染尾部 + 滚到底       →      &limit=50 + 锚点保持      →    + 提示 + 停止翻页
       │                        │                              │
       ▼                        ▼                              ▼
 会话列表 + 欢迎态        该会话 1 页(≤50 条)              +1 页(≤50 条)              单会话 ≤500 条
 （0 条消息，0 次 snapshot）  （其它会话不预取）             （失败可点击重试）          LRU 只留 3 个会话
```

**请求预算**（`client.py::RequestCounter` 逐路由计数，`NiniClientAdapter.requests` 可查）：

| 时刻 | 请求 | 条数 |
| --- | --- | --- |
| 启动 → 可输入 | `GET /api/info` + `GET /api/sessions?limit=30` | **2**（0 次 snapshot、0 次 messages） |
| `/project` | `GET /api/projects` + `GET /api/sessions?limit=30&project=<id>` | 2（打开选择器只发 projects 一条；之后每次切换/清空各一条列表） |
| 打开一个会话（冷） | `GET /api/sessions/{id}/snapshot?limit=50` | 1 |
| 打开一个会话（热，在 LRU 里） | 0（直接用缓存） | 0 |
| 滚到顶部 | `GET /api/sessions/{id}/messages?limit=50&before=<oldest_seq>` | 1 / 页 |
| 每 50 条增量事件 | 0（WS，只对**已打开**的会话入账） | 0 |

**缓存与上限**（`store.py`）：

| 规则 | 值 | 说明 |
| --- | --- | --- |
| 会话页大小 | 50 条 | snapshot 与 `messages?before=` 同口径（服务端 `oldest_seq` 原样回传） |
| 单会话消息上限 | 500 条 | 超出丢弃**最旧**一页并提示；到上限后顶部行显示「已达 500 条上限」，不再发请求 |
| 保留转写的会话数 | 3（LRU） | 切回被释放的会话重新 `snapshot?limit=50`，不靠事件补历史 |
| 未打开会话的事件 | 丢弃 | 否则别的会话在后台把本进程内存越撑越大；打开时以快照为准 |
| 顶部行 | `↑ 上滚加载更早` / `加载更早…` / `加载更早失败 · 点击重试` / `已达 500 条上限` | 行本身可点击重试 |
| 底部计数 | `已加载 N 条 / 共 M 条`（M 未知 → `N+`） | 总数由 `oldest_seq` 推算（`N + oldest_seq − 1`，与服务端可服务窗口一致）；无游标的老服务显示 `N+` |

**锚点**：补页前记下视口顶部所在的 block 与块内行号，补页后按该 block 的新起始行回写 `scroll_offset`；
补页只发生在视口上方，因此「当前读的那几行」不动（`test_loading_earlier_keeps_the_reading_position` 直接比对
补页前后视口前三行文本相同）。

**真实 service 数字**（`/api/info` 同机服务，库内 703 会话 / 103,812 条消息；目标会话 6,202 条消息；
`uv run python apps/nini-cli/scripts/tui_lazy_bench.py --service http://127.0.0.1:4096
--token-file ~/.nini/workspaces/default/token --session <6,202 条的会话> --runs 3`，中位数，110×34）：

| 指标 | 修复前（eager：启动即拉整段会话） | 现在（lazy） |
| --- | --- | --- |
| 启动 → 可用 | 1445.3 ms | **168.1 ms** |
| 启动请求数 | 3（含 1 次 snapshot） | **2**（info + sessions） |
| 启动后已加载消息 | 1000（服务端窗口上限） | **0** |
| 启动后 RSS | 94.5 MB | **56.4 MB**（−38.1 MB） |

分阶段（同一次 lazy 运行）：

| 阶段 | 新增请求 | 已加载消息 | 缓存会话 | RSS |
| --- | --- | --- | --- | --- |
| 打开目标会话 | 1 次 snapshot | 50 | 1 | 61.4 MB |
| 连切 5 个会话 | 5 次 snapshot（目标会话命中缓存） | 150 | **3**（上限 3） | 63.5 MB |
| 上滚 1 页 | 1 次 messages | 100 | 3 | 64.7 MB |
| 连续上滚到上限 | —— | **500**（上限 500，0 条被释放） | 3 | 70.4 MB |

N72 的 pty 基准在 lazy 路径下复跑（`tui_bench.py --runs 3`，脚本改为「启动后按回车打开会话」）：
首帧 131.7 ms、启动到可输入 194.7 ms、滚动一帧 8.8 ms、空闲 CPU 0.69%、回显 28.7–29.8 ms（门 ≤30 ms，贴近门限）。

截图（stub 分页 double，104×30）：

| 文件 | 说明 |
| --- | --- |
| <http://127.0.0.1:8766/docs/nini/tui/tui-lazy-empty.png> | 启动：30 个会话在侧栏，主区是欢迎态（`按 enter 打开最近会话`），页脚无消息计数 —— 此时 0 条消息在内存 |
| <http://127.0.0.1:8766/docs/nini/tui/tui-lazy-earlier.png> | 同一会话滚到已加载窗口顶部：`↑ 上滚加载更早`，页脚 `已加载 100 条 / 共 240 条`，侧栏显示 `50 条` |

复现命令：

```console
$ uv run python apps/nini-cli/scripts/tui_lazy_bench.py \
    --service http://127.0.0.1:4096 --token-file ~/.nini/workspaces/default/token --runs 3
$ uv run python apps/nini-cli/scripts/tui_lazy_screenshot.py zh
```

覆盖点（`test_tui_lazy_load.py`，16 条）：启动只发 info+sessions（`list_calls == [30]`、`snapshot_calls == []`）、
启动主区是欢迎态而非第一个会话、回车打开最近会话、打开只发 1 次 `snapshot?limit=50` 且落在最新消息、
不预取其它会话、滚到顶部发 1 次 `messages?before=oldest_seq`、补页保持视口锚点、失败显示重试行且重试同游标、
历史取完顶部行消失、LRU 只留 3 个（切回重拉 1 次 snapshot）、单会话上限丢最旧一页并停止翻页（不再发请求）、
未打开会话的事件不入账、底部计数 `已加载 N 条 / 共 M 条` 与 `N+`、真实 `NiniClientAdapter` 的
`?limit=` / `?before=` 参数与请求计数。

### 1.5 发送队列（contract §28，2026-12-03）

用户口径：**回合运行中再发消息，TUI 只显示 `发送失败：HTTP 409 session_busy`**。现在忙时
Enter 自动带 `queue:true`，不再把 409 当错误：

```
空闲 Enter ──► POST /prompt {text}            ──► 200: 正常开回合
忙时 Enter ──► POST /prompt {text, queue:true}
                  ├─ 202 {queued,queue_id,position,message_id:null}
                  │     → 清空输入，出现队列行 `⏳ 已排队 #N · <前 40 字>`（不伪造 user 消息）
                  ├─ 429 {code:"queue_full"} → 输入框保留草稿 + 「队列已满（10 条）」
                  └─ 409 （旧 service 忽略 queue）→ 可读「上一回合仍在运行（Ns）· 按 Esc 中止」

Alt+Enter ──► POST /prompt {text, priority:true}
                  ├─ 忙：202 position=1（插到队首，原有行顺延）
                  └─ 空闲：等同普通发送（200）
```

状态（`TuiStore.queues`，按会话）：

| 来源 | 处理 |
| --- | --- |
| 202 回执 / `prompt.queued` | 按 `queue_id` 幂等插入到 `position` **槽位**并重新编号（priority=1 即队首）（`Change.queue_changed`） |
| `prompt.dequeued` | 删除对应行；真正的 `message.created` 随后照常渲染 |
| `queue.cleared` | 清空（带 `items` 时只删这些 id），`DELETE /queue` 也一样 |
| `queue.reordered` | `{items}` / `{queue_ids}` / `{queue_id,position}` 三种拼写都接受，刷新面板与 `队列 N` |
| 重新连上 / 打开会话 | 调一次 `GET /sessions/{id}/queue` 恢复；失败静默（404 也不崩） |
| abort 响应 `cleared:[{queue_id,text}]` | 每条 cleared 显示为系统行；**只有 1 条**时恢复到输入框，Enter 可直接重发 |

UI：

* 队列行是独立的 `QueuePanel`（审批条与输入框之间，不是 transcript 消息）；
* 底部状态栏 N>0 时显示 `队列 N`（workspace 截到 40 字符，避免把计数挤出屏幕）；
* `Ctrl+X q`（leader q）或 `/queue` 打开 `QueueScreen`：按执行顺序列出 `#N + 前 40 字`，
  `j/k` 或 ↑↓ 选择，`p` 调 `POST .../queue/{id}/promote` 移到队首，`d` 调
  `DELETE .../queue/{id}`，`Esc` 关闭；空队列显示「队列为空」；
* 忙时输入框仍可继续输入、继续排队（最多 10 条）；输入框下方 hint 带 `alt+enter 插队`。

> 键位变更：`alt+enter` 从「换行」改为「插队发送」（换行仍是 `shift+enter` / `ctrl+enter` /
> `ctrl+j`）；`ctrl+x q` 从「退出」改为「打开队列」（退出仍是 `ctrl+c` / `ctrl+d`）。

测试：`test_tui_queue.py`（19）+ `test_tui_store.py` 的队列归约用例；`test_tui_app.py::FakeClient`
提供 `prompt_queued` / `prompt_priority` / `queue_list` / `queue_promote` / `queue_remove` /
abort `cleared` 协议双；`scripts/tui_queue_real.py` 是真实 service 的 E2E（发第二条→排队→
自动出队→abort 恢复草稿）。

### 1.6 回合状态与实时计时（N95，2026-12-03）

用户口径：**连续几次 bash 后 assistant 空消息，会话静止；TUI 只有 `bash · running`，
看起来没有回应就结束了**。新增一条**独立于 transcript** 的回合状态行（输入框下方、
hint 上方，固定 1 行）：

```
运行中（回合级两态，互斥，同一格替换，不新增行）：
  ⠋ 回合进行中                    ← turn.started 之后、没有文本在流
  ⠃ 模型输出中                    ← 首个 part.delta 之后、该 message.completed 之前
结束：    ✓ 完成 · 18.4s · 5 步
          ■ 已停止
          ! 失败: <短原因>
          ! 模型空响应                     ← reason=empty
          ! 达到 32 轮上限                 ← reason=max_iterations
```

状态来源：`turn.started` → running；`part.delta` → streaming（该消息 `message.completed`
或同一步的 `tool.call` 结束它，回到 running）；`turn.finished{reason,duration_ms,steps,error}`
→ 对应终态。旧 service 没有 turn 事件时，用 `message.created(user)` 起步、`message.completed`
（含 `aborted` / `error` / `max_iterations`）推断结束，不会卡在 `回合进行中`。

**没有「第 N 步」**（N98）：单步进行状态由工具卡自己的秒表表达，状态行只说回合级的
「在跑」或「在输出」。`turn_steps` 仍照常累加（进度条与 `完成 · N 步` 用），只是不再是
用户可见的「第 N 步」文案；插话 chip 同样去掉步号（`已插话 · 已读到`）。

计时纪律：

* **运行中**才有 10 fps（100 ms）间隔定时器：每次只 `update()` 状态行那一行；运行中的
  工具卡按**整秒**节流（`refresh_content` 只失效 running 的卡片块），不改 transcript 布局。
* **结束后**停掉间隔定时器；只留一个一次性保持定时器（完成 2 s / 其余 8 s），到点把状态行
  转 `FAINT`（保留一行 dim，不永久高亮）。
* **空闲**（无回合）**零循环定时器**，保持 N72 的 idle CPU 目标。

工具卡：运行中显示 `⠹ bash · 12s` + 最后一行输出（每秒刷新该卡），结束后
`bash · completed · 1.2s`（<1s 仍显示 `12ms`）。

#### 1.6.1 运行态要有生命感（N97，2026-12-03 用户要求）

用户对比 opencode 的状态行：`Build · DeepSeek V4.1 Flash deepseek-mainland · high` +
动态进度条 + `esc interrupt`，认为 Nini 现在的静态 `●` 「很没有交互性」。运行态必须
一眼看出「在动、在做什么、怎么打断」。实现：`tui/status_line.py`（纯函数，无 Textual
import，帧号是入参，可用假时钟断言）+ `widgets.py::TurnStatus`（只负责 `update()` 这一行）。

```
运行中（1 行，10 fps 只重绘这一行；150 列终端）：
  ⠋ 回合进行中   ▰▰▱▱▱▱   Build · DeepSeek V4.1 Flash · deepseek-mainland   esc 中断 · ctrl+x q 队列
  ⠃ 模型输出中   ▰▰▰▱▱▱   Build · DeepSeek V4.1 Flash   esc 中断 · ctrl+x q 队列 · alt+enter 插队
完成（✓ 保持 2s，再淡出）：
  ✓ 完成 · 18.4s · 5 步
```

版面：左侧是**正在做什么**（glyph + 阶段文案，永远最先保留），右侧是**右对齐的尾巴**
（进度条 → 模型标签 → 键位提示）。窄了按固定顺序降级，绝不换行（`text-wrap: nowrap`，
高度固定 1 行，行宽按 `content_size` 计算，从不借 padding 的 2 格）：

1. 提示降级：`esc 中断 · ctrl+x q 队列 · alt+enter 插队` → 去 `插队` → 去 `队列` → 只留 `esc 中断`
2. 模型标签：先砍 provider（`Build · <model>`）→ 再截断 model 名（18 格 + `…`）→ 整个丢弃
3. 进度条：最后才丢；再不行就只留被裁剪的阶段文案

规则：

- **spinner**：两态共用一个 10 fps tick，但节奏不同——`running` 用
  `motion.FRAMES`（`⠋⠙⠹⠸⠼⠴⠦⠧`，125 ms/帧，由 100 ms tick 采样）；`streaming` 用
  两帧 braille 双点 `⠃ ⇄ ⠘`（300 ms/帧）。两者都是 1 格宽，切换时同格替换、不重排、不闪烁。
  只 `update()` 状态行，不触发 transcript 重排。空闲/结束后零循环定时器；同一 100 ms
  桶内的重复 tick 直接跳过（`TurnStatus.renders` 不减）。
- **醒目**：两态都是 brand 墨色 + bold（`status_line.live_ink()`），是整行最响的元素；
  非 TTY / `TERM=dumb` 退化为静态 `●`，不写任何动画字符。
- **进度条**：6 格 `▰▱`，填充格用 indigo、空格用 `FAINT`。工具轮次预算**已知**时
  （`server.hello` / `GET /api/info` 的 `max_iterations`，否则 `NINI_MAX_ITERATIONS`，
  也是 daemon 自己读的那个变量）按 `steps/max_iterations` 填充（有步数至少 1 格，
  满格 = 真的用尽）；**未知**时做不定式推进：2 格窗口每 3 帧右移一格并环绕。
  **不做假百分比**——不知道预算就永远不定式。
- **模型信息**：`Build · <model> · <provider>`。`<model>` 取会话的 `provider/model` ref，
  名字优先用 `~/.nini/providers.json` 的 display name（`DeepSeek V4.1 Flash`），没有就用
  id；没有 effort 字段就不编 `high`。provider 在收窄时**先被截断**。
- **可交互提示**：运行中固定 `esc 中断`；队列非空时加 `alt+enter 插队`；`ctrl+x q` 打开队列。
  三个键都从 `Keymap` 查（`session.interrupt` / `input.submitPriority` / `queue.open`），
  改键后提示跟着变，`escape` 显示为 `esc`。
- **工具卡**：运行中 `⠹ bash · 12s`（spinner 按卡片自身的秒数推进，1 Hz 刷新）+ 最后一行
  输出；完成后 `bash · completed · 1.2s`。
- **输出清理**（`render.clean_line` / `clean_lines`）：去 CSI 颜色、OSC 标题/超链接、
  其余 C0 控制字符；`\r` 按终端语义处理——**同一行后写的覆盖先写的**（`10%\r100%` →
  `100%`，行尾孤立的 `\r` 不擦除），`\r\n` 当换行；tab 展开成 4 空格；逐行 rstrip。
  输出行**单行截断**（不折行，`…` 结尾），命令最多 2 行、超出 `…`，绝不横向溢出/错位。
- **完成反馈**：`✓` 用 OK 色保持 2 s 再转 `FAINT`；`■ 已停止` / `! 达到 N 轮上限` 用 WARN，
  `! 失败` / `! 模型空响应` 用 ERR，8 s 后同样淡出。
- 测试：`test_tui_turn_animate.py`（49）——spinner 帧序列、进度填充与不定式、10 fps 定时器
  只在运行中存在、idle 零定时器/零重绘、提示随队列变化且随改键变化、完成 2 s → FAINT、
  崩溃/空/上限文案与颜色、ANSI/OSC/CR/控制字符清理、命令 2 行截断、各宽度（24…140）不溢出、
  12 s 后只有该卡重测（`blocks_measured +1`）。
- 截图（150×36，真实 app + 协议替身，深色 + 浅色各一组）：
  `turn-anim-running-a` / `turn-anim-running-b`（不同 spinner 帧与进度：3/8 → 4/8）、
  `turn-anim-completed`，浅色为同名 `-light`。
- 真跑（`scripts/tui_turn_animate_real.py`，live `nini-service` + 真 WS §29 事件）：
  13/13 项通过——spinner 在 0.75 s 内走过 7 个不同帧、`生成中 · Ns` 的整秒 0→3 自动递增、
  因为该 daemon 不广播 `max_iterations`、env 也没设，进度条走**不定式**（`max_iterations=None`）、
  `✓ 完成 · 4.4s · 1 步` 后 10 fps 定时器停止、只剩一个保持定时器；截图
  `turn-anim-real-running`（运行中）与 `turn-anim-real`（完成）。
- CPU：`scripts/tui_bench.py` idle 0.06%（门槛 1.0%，无回合零定时器）；运行中 10 fps
  约 3.5%（单核，进程内测量，仅回合存活期间）。

旧 service 没有 turn 事件时仍走 §1.6 的推断路径，动画不会卡在 spinner（`message.completed`
→ 终态 → 停表）。

#### 1.6.2 回合级两态：回合进行中 / 模型输出中（N98，2026-12-07）

用户口径：**「不需要单步的进行状态、要有回合进行中的状态、模型对话流进行中的状态，明确
的状态标识动效且醒目」**。原来的状态行把「第 N 步」「调用 bash · 12s」当成主文案——那是
单步细节，而且每跑一次工具就重排一次语义。现在状态行只说两件互斥的事（同一格替换）：

| 状态 | 判据 | 文案 | 动效 |
| --- | --- | --- | --- |
| `streaming` | 当前回合有消息在流式（`part.delta` 之后、该消息 `message.completed` 之前；同一步的 `tool.call` 也结束它） | `⠃ 模型输出中` | 双 braille 点交替 `⠃ ⇄ ⠘`，2 帧 × 300 ms |
| `running` | `turn.started` 之后、`turn.finished` 之前，且不在 streaming | `⠋ 回合进行中` | 单字符旋转 `⠋⠙⠹⠸⠼⠴⠦⠧`，125 ms/帧 |
| 其它 | idle / completed / aborted / error / empty / max_iterations / checkpoint_exhausted | 沿用 §1.6 的终态文案 | 无 |

要点：

- **位置不变**：仍是 `widgets.py::TurnStatus` 那一行（不新增行）；`StatusBar` 是顶部
  Nini/workspace 那行，不动。
- **两态互斥**由 store 保证：`turn_streaming` 只在 `part.delta` 置位，`message.completed`
  （该消息）/ `tool.call` / `turn.finished` 清位；`turn_phase()` 返回
  `streaming | running | ""`，状态行没有「两态同时出现」的中间态。
- **帧推进复用既有 tick**：`app._tick_turn`（10 fps）是唯一定时器，纯函数
  `status_line.turn_mark(phase, elapsed_ms=...)` 从中取帧；不新起 timer。
- **醒目**：glyph 与文案都是 brand 墨色 + bold（`status_line.live_ink()`）。
- **降级**：非 TTY / `TERM=dumb` → 静态 `●`（两个状态同一个 mark），不写控制字符。
- **与工具卡的关系**：工具卡仍是各自秒表 `⠹ bash · 12s`（1 Hz 刷新）；状态行不再重复
  工具名/秒数/步号。
- 测试：`test_turn_status.py`（9）——无步号、running 旋转帧、首个 delta 切 streaming 与
  双点交替、`turn.finished` 回 idle、两态互斥（`message.completed` 只结束流不结束回合）、
  非 TTY 静态 `●`（含 `TERM=dumb`）、工具卡无步号、steer chip 无步号、brand + bold。

#### 1.6.3 检查点与「哪个预算」的提示（N112，2026-12-04）

用户口径：截图里显示 **「本回合已自动继续 0 次（共 18 步），达到上限」**，但生产事件是
`{"reason":"checkpoint_exhausted","steps":18,"iterations":32,"duration_ms":44028}`——
18 步、0 次自动继续、44 秒。既不是步数上限也不是自动继续上限，**是 token 预算**；
旧文案把原因全说错了。两处修正：

1. **口径**：`turn_budget_tokens` 只计 `input_non_cached + output`
   （`input_tokens - cached_tokens`，下限 0）。`output` 即提供方的
   `completion_tokens`，已含 reasoning token，不能重复加。缓存命中的 prompt token
   便宜一个数量级，算进预算会让 400k 提前几个数量级耗尽（契约 §34 rule 5）。
2. **文案**：引擎写进转录的 notice 与状态行都按 `turn.finished.budget_hit` 分三路：

```
token 预算（attempt == 0）：本回合共 18 步，达到 token 预算（402,113/400,000）。
                            发送「继续」会重置预算，或把任务拆小。
时间预算（attempt == 0）：  本回合共 22 步，达到单回合时间预算（30 分钟）。发送「继续」会重置预算，或把任务拆小。
步数上限（attempt > 0）：    本回合已自动继续 3 次（共 96 步），达到上限。发送「继续」可以接着做，或把任务拆小。
```

- `attempt == 0` 时**不出现**「已自动继续 0 次」，直接说步数/预算。
- 状态行同步：`⏸ 达到 token 预算后暂停 · token 预算用完 · enter 继续`（时间预算同理，
  步数保留 `已连续自动继续 N 次后暂停 · 已达自动继续上限`；`N=0` 时改为
  `到达步数检查点后暂停 · 已到检查点`）。老 service 不发 `budget_hit` → 回到步数文案。

测试：`test_tui_turn_status.py`（13，含 fake clock 12s、各 reason 文案、无 idle timer、
旧 service 推断）；截图：`turn-running.png` / `turn-empty.png` / `turn-completed.png`
（N95）与上面 N97 的六张。

---

leader 用状态机而不是 Textual 序列绑定：按下 `ctrl+x` → 记录 deadline + `set_timer(timeout)`；
下一个 `Key` 事件在 `App.on_event()` 里**先于**输入框被拦截（`_consume_leader_key`）：
命中 `<leader>x` 就 dispatch，超时/再按一次 leader/未绑定组合都会取消并给出提示。

### 1.7 进场与加载过渡（N103，2026-12-03）

用户口径：**TUI 启动没有 Nini 特有的标志/动画，运行加载也没有过渡，产品缺少辨识度。**
实现严格遵守 `docs/brand/MOTION.md`：一个 mark、三种尺度；进场**默认 1400 ms**
（`[appearance] splash_ms` / `NINI_SPLASH_MS`，0–5000，`0` = 关闭）且任意键可跳过；
只有真实计数才用确定进度条。

> 2026-12-04 修订：原口径是「≤600 ms」。用户反馈 **「CLI 过渡动画时间太短，要给用户看到 logo 时间」**，
> 于是默认时长放宽到 1.4 s。放宽不增加任何首屏延迟：overlay 仍与 service probe / snapshot
> **并行**，输入在动画下面始终可用（首个键直接跳过并把该键送进输入框），动画结束不早于
> 也不晚于自己的 1400 ms 预算；mark 完整不透明 300→1250 ms（**950 ms**，≥700 ms 下限）。

**进场（冷启动 overlay）**：`widgets.py::SplashScreen`（Textual Screen）+
`tui/splash.py`（纯帧函数）+ `tui/mark_art.py`（生成数据）。

| 时间（默认 1400 ms） | 帧 |
| --- | --- |
| 0–300 ms | mark 淡入（颜色向 ink 混合，等价 0→1 透明度） |
| 250–650 ms | 下方 wordmark `n i n i` 淡入（终端字体 bold + 1 空格字距，不做缩放）；与 mark 尾部重叠 50 ms |
| 650–1050 ms | 一条 indigo 竖线（1 列）自左向右扫过 wordmark 一次 |
| 1050–1250 ms | 保持（mark + wordmark 全亮，**mark 完整可见共 950 ms**） |
| 1250–1400 ms | 整体淡出并移除 overlay；总时长 = 溶解结束 = 1400 ms |

**可配置**：`[appearance] splash_ms = 1400`（`~/.nini/config.toml`，0–5000），
`NINI_SPLASH_MS` 环境变量优先；`0` 等价 `NINI_SPLASH=0`（不推 overlay）；非法值
（非整数 / 越界）回退默认 1400（越界夹到 0 或 5000）并各给一条 warning，沿用
`[appearance]` 的宽容读取风格；`splash_ms = 800` 时各阶段按 `800/1400` 等比缩放，
顺序不变。`NINI_REDUCED_MOTION=1` 时只有 **200 ms** 单次淡入淡出，无扫描、无循环。

**mark 生成与终端降级**：`scripts/gen_mark.py` 用 stdlib PNG 解码器读
`docs/brand/png/mark-{dark,light}-512.png`（先裁掉透明留白，让图形占满 28 列），
盒式降采样到 **28×28 像素 = 28 列 ×14 行 half-block `▀`（fg/bg）**，alpha 先合成到
主题 ink（终端没有 alpha）。mark 源裁切 368×368（1.000），渲染 28 列 ×28 px =
**1.000**，不拉伸。源图裁切由脚本打印：wordmark 源 251×121（**2.074:1**）；
之前的 28 列 ×12 px（2.333）纵向压缩约 13%，这正是「失真」的来源。现在 wordmark
不再采样：直接用终端字体 **`n i n i` bold + 1 空格**，无栅格缩放，所以不可能被拉伸。
加载行仍用小号 12×8 像素（12 列 ×4 行，同样裁掉留白）。mark（14 行）+ 空行 +
wordmark（1 行）+ 扫描条（1 行 indigo 竖线 `▏`，窗口外保留空行）= **17 行**，在 80×24 / 110×34 / 140×40 都居中且不溢出
（见三尺寸截图）。
生成结果写进 `tui/mark_art.py`，并记录 mark 与 lockup 两个源文件的 sha256，
`test_tui_splash.py` 校验 sha——品牌资产换了却没重跑生成器会直接失败。
`COLORTERM` 不是 truecolor / `NO_COLOR` / 16 色终端回退 **5 行 Unicode 块**（indigo 块 +
mint `•` 点缀，加载行为 3 行小版），不依赖 24 位色、不输出乱码。

**开关与输入**：`NINI_SPLASH=0`（`false/off/no`）与 `splash_ms = 0` 始终优先；`run_tui(screenshot=…)`
显式 `splash=False`；测试环境（`PYTEST_CURRENT_TEST` / `pytest` 已导入）默认关闭，
需要证据的测试显式传 `splash=True`。overlay **在 bootstrap 之外并行**，不增加可输入时间
（`wait_bootstrap` / 首屏可用都不等动画）；
任意键跳过并把该键原样送进输入框（`_on_key` type-through），点击同样跳过；结束后
`pop_screen` + `prompt.focus()`，无残留、无闪烁。

**加载过渡**：`render_loading()`（`render.py`）复用同一套 mark/pulse：

| 场景 | 文案 | 动画 |
| --- | --- | --- |
| 打开/切换会话（冷） | `正在打开 <title>…` | 小 mark pulse（0.45→1→0.45，1.2 s）+ 1.4 s indigo sweep；侧栏高亮先动，generation 防迟到（N92） |
| 加载更早历史 | `加载更早…` | 同款 pulse + sweep；失败仍是「点击重试」行 |
| 已发送、首个 token 未到 | `等待模型…` | 同款 pulse + sweep；**>8 s** 追加 `仍在等待…`（不是无声卡住） |
| 真实计数（如导入 685 条） | 既有确定进度 | 仍用确定进度条，不编百分比 |

动画只在上述状态存在时开 **10 fps** 定时器（`_motion_timer`，只失效 loading block，
不重排 transcript）；空闲/进场结束后零定时器。

**测试**：`test_tui_splash.py`（32）——默认 1400 ms 时间线与相位边界（1399 在屏 / 1400 消失）、
`phase_bounds(800)` 等比缩放后顺序单调、mark 完整不透明 ≥700 ms、淡入淡出单调、扫描列单调一次、
pulse 与 sweep 环绕、truecolor/16 色两种 mark、80×24/110×34/140×40 与窄宽度
16/24/40/80 不溢出、源资产 sha、`NINI_SPLASH=0`/`splash_ms=0`/pytest/screenshot 开关、
`NINI_SPLASH_MS` > `[appearance] splash_ms` > 1400 的优先级与 `9999 → 5000` / 非法值回退 1400 + warning、
配置 800 ms 真的在 800 消失、首键跳过且不丢字（5000 ms 下仍 <200 ms 进 UI）、点击跳过、
overlay 与 bootstrap 并行（`wait_bootstrap` 不等动画、动画下面的输入可用）、
打开会话 loading + 迟到响应、加载更早 sweep、等待首个 token 在 8 s 后加字、reduced motion（200 ms 单次淡入淡出）。
边界由测试直接驱动 `SplashScreen.advance(total-1/total)`
（`splash_manual=True` 不启动真实 interval），打开会话用事件闸门 +
手动 `_tick_motion`，不依赖真实 sleep，重载机器上也不再抖动。
**真跑 pty**（`scripts/tui_splash_pty.py`，真实 Textual app + 真伪终端）：
命中 mark 0.307 s → wordmark+扫描线 0.958 s → 正常 UI 1.696 s，**进场在屏 1388.9 ms**
（6/6 通过，断言改成「≈1400 ms 且不超过」，不再允许旧的 600 ms 口径）；
skip 组在 splash 出现后 0.10 s 输入 `h`/`i`，两键都在 composer 里、UI 正常出现；
原始字节流存 `screenshots/splash-pty-{entry,skip}.log`，时间存 `splash-pty.json`。
**截图**：`scripts/tui_splash_frames.py dark|light` → 80×24 / 110×34 / 140×40 三尺寸的
纯 mark（300 ms）与 mark+wordmark+扫描线（800 ms），加 UI 帧，深/浅各一套；canonical
`splash-mark.png` 取 110×34 的 mark+wordmark+扫描线帧。新时间线的四个节拍另有 80×24 单帧：
`screenshots/splash-timeline-{300,650,1050,1350}.png`（mark 刚淡入完成 / wordmark+扫描起手 /
hold / 溶解中）。
**CPU**：`tui_bench.py` idle 0.06 %（门槛 1 %，空闲零定时器）；bench 自身显式
`splash=False`，因为进场有独立的 pty 计时，且它从不阻塞输入。

### 1.8 会话选择器：完整时间线（2026-12-03）

用户口径：**`<leader>l` 的「会话列表」不是时间线的所有会话**——截图里是一行行
`○ N93 Web 队列与插队  oc_ses_dc5 · idle` 的扁平列表，没有时间、没有分组、没有置顶，
而且只有 30 条（`SESSION_LIST_LIMIT`，启动拉完就不再拉）。Web / App 早就是「按时间排的
完整列表」，TUI 必须对齐。

**数据**：启动仍只要一页（`GET /api/sessions?limit=30`），但改成走契约 §27 的分页响应，
把 `items` 与 §32 的 `pinned[]` 一起并入 store（服务端把置顶行**排除在 items 之外**，
不并进来会在侧栏凭空少掉置顶会话），并记下游标 `next_before` / `has_more`
（`TuiStore.sessions_cursor` / `sessions_has_more`）。没有游标能力的老服务（测试 double）
自动退回 `list_sessions(limit=30)`，面板只是没有「加载更早」行。

**面板结构**（`widgets.py::SessionsScreen` + `tui/session_timeline.py`，后者是纯逻辑）：

```
┌ 切换会话 ─────────────────────────────────────────────┐
│ 搜索标题 / 项目 / id                                  │ ← `/` 聚焦，输入即过滤（只过滤已加载行）
│  置顶 ───────────────────────────────────────────     │ ← 不可选的分组标题行
│  ● 21:19  TUI 会话列表改成时间线 · 001      nini-web  │ ← 状态点 · HH:MM · 标题 · 项目名
│  ● 21:25  Web 队列与插队 · 000              nini      │
│  今天 ───────────────────────────────────────────     │
│  · 21:11  N93 置顶与日分组 · 002            testwow   │
│  昨天 ───────────────────────────────────────────     │
│  …                                                    │
│  2026-12-01 ──────────────────────────────────────    │
│  加载更早…                                            │ ← 可选；选中/滚到底触发下一页
│ 62 个会话 · 继续下滚加载更早                            │ ← 已加载计数
│ enter 打开 · / 搜索 · ctrl+d 删除 · esc 关闭            │
└───────────────────────────────────────────────────────┘
```

| 规则 | 值 / 行为 | 说明 |
| --- | --- | --- |
| 排序 | 置顶（`pinned_at` 倒序）在前，其余 `updated_at` 倒序，`id` 破同毫秒 | 与 Web `SessionList` / `sessionGroups` 同序（`store._sort_sessions` 同口径） |
| 分组 | `置顶` / `今天` / `昨天` / 本地 `YYYY-MM-DD` / `—`（时间戳坏） | 用**本地日历日**，分组由已加载行生成，空日不出现；语言切换时重算（`_relocalize` → `SessionsScreen.relocalize`） |
| 行内容 | `状态点 HH:MM 标题  项目名` | 项目名 = `cwd` 的 basename（`SessionData.project`），同标题前缀的会话靠它区分；不再显示截断 id |
| 分页 | 打开面板**不发请求**（用启动页 + 游标），每页 30，`?before=<next_before>` | 游标是服务端下发的不透明串，客户端不重建 |
| 触发 | 选中「加载更早…」/ 方向键落到该行 / 滚到底（`TimelineOptionList.NearBottom`） | 加载中有占位行，失败是「加载失败：… · enter 重试」行（同一游标重试） |
| 搜索 | 标题 / 项目名 / id 子串，大小写不敏感，只在**已加载**行里 | 底部「搜索更早的会话…」从当前游标继续翻页直到命中/到底 |
| 搜索上限 | 每个关键词最多再走 **10 页**（`MAX_SEARCH_PAGES`），到顶显示「只搜索了最近 10 页…」 | 700+ 会话的机器不会被一次搜索全量拉下来 |
| 删除 | `ctrl+d` → 确认框（默认「否」）→ 原地删除该行，游标与高亮/滚动位置都不重置 | 搜索框有焦点时 `ctrl+d` 不删（避免误删看不到的行） |
| 空态 | 0 条：`还没有会话`；过滤 0 条：`没有匹配的会话` | |
| 首屏性能 | 只渲染已加载页（30 行 + 分组标题 + 分页行，~5 ms） | 实测：30 与 700 会话的「打开面板」耗时都在 104–172 ms（headless Textual 的 screen push 本身，与档案无关），列表绘制 4.8 / 5.3 ms；把 700 行一次性塞进 OptionList 要 110 ms，所以只画已加载页。`test_first_frame_paints_only_the_loaded_page_not_the_archive` 钉住 `option_count ≤ 40` 与 < 250 ms |

**与 Web / App 的一致性点**：排序（置顶→时间倒序）、分组（置顶 / 今天 / 昨天 / 日期）、
行信息（时间 + 标题 + 项目 + 状态点）、分页（30/页、`has_more` + 不透明游标）、
「搜索只过滤已加载、要继续得往下翻」、删除二次确认。差异只有呈现层：TUI 用终端行。

### 1.9 侧栏三段式 / 搜索 / 置顶 / 重命名（2026-12-04）

侧栏（不是 `<leader>l` 的完整选择器）比 Web / App 落后三件：没有置顶、没有搜索、
平铺列表。这次把侧栏改成三段，并把「置顶 / 搜索 / 重命名」补到与另外两端同级。

```
▍ 当前项目
  ~/nini
  ● 修 sidebar 三段式            2m
  · 上下文预算修复               2h
  · 工具卡折叠与展开             2d
  ＋ 还有 2 个
  ＋ 在此路径新建会话
★ 置顶
  ★ relay 断线排查               4h
时间线
  今天
   · nini 远程控制三端架构       5h
  昨天
   · Fav-boundary-1.3 克隆       昨天
```

| 规则 | 行为 | 说明 |
| --- | --- | --- |
| 当前项目 | `cwd` 等于项目根或位于其下（含子目录）的全部已加载会话，`updated_at` 倒序；前 3 条后折叠 `＋ 还有 N 个`，可展开 / 收起；底部固定 `＋ 在此路径新建会话` | 根取 `NiniTUIApp._sidebar_root()`：`/project` 选中项目时用该项目的根（TUI 内选择优先），否则用 `workspace_root`（启动解析的项目根），**不跟随当前打开的会话**；根为空时整段隐藏（`session_timeline.build_sidebar_sections`） |
| 置顶 | `pinned_at DESC`，全部展示；空则整段不渲染 | 置顶写入走 `client.set_pin(id, pinned=)`（`NiniClientAdapter` 直接走契约 §32 的 `POST/DELETE /api/sessions/{id}/pin`，Python SDK 还没有 typed 方法），`info.capabilities` 的 `sessions.pin` **且**客户端有该方法时才有入口；乐观更新（失败回滚 + toast） |
| 时间线 | 其余会话，分组 `今天 / 昨天 / 本周 / 更早` | 复用 `session_timeline.local_day_key` 的本地日历口径；「本周」从周一算，只覆盖昨天之前 |
| 互斥 | 一个会话只出现一次：`当前项目 > 置顶 > 时间线` | 数据层 `store.session_order` 保持契约 §32 顺序不变，分组只在渲染层做 |
| 行高 | 分区标题 1–2 行、会话 2 行、动作 1 行 | `SessionList` 预计算 `_starts` 偏移表，`render_line` / `_row_at` / `row_at_screen` 都用它定位（不再 `divmod(y, 2)`） |
| 键盘 | `↑` / `↓` 在会话行间移动并跳过标题行，`Enter` 打开，`Home` / `End` 到首尾；光标行有 `HOVER` 底 + `▏` | 面板聚焦时 `End` 被 App 级 priority binding 截获，`dispatch` 里改成移动行光标 |
| 鼠标 | 点标题行无动作；点会话行切换；点 `＋ 还有 N 个` 展开；点 `＋ 在此路径新建会话` 走 `session.new`；点置顶动作行切换置顶 | 标题行 `row_at_screen` 返回 `None`：指针保持箭头，点击不切换 |
| 搜索 | `ctrl+f` 打开过滤输入（过滤**已加载**行，标题 / 项目 / id），状态栏显示 `搜索「…」· N 个 · esc 清空`；`has_more` 时底部提示 `＋ 还有更早的没加载`（点它打开完整选择器继续翻页）；`esc` 清空 | 过滤不改游标、不发请求 |
| 重命名 | `ctrl+r` → 输入框 → `client.update_session(id, title=)`；成功用返回的 session 更新 store；失败回滚标题并 toast | 客户端没有 `update_session`（老服务 / double）时只 toast「当前服务端不支持重命名」，**不改内存**（不再假成功） |
| i18n | `tui.sidebar.{current,pinned,timeline,week,earlier,more,less,newHere,search,searchStatus,searchOlder,pin,unpin}`、`tui.renameUnsupported` / `tui.renameFailed` | 中英两栏；日分组复用 `tui.sessions.group.{today,yesterday}` |

证据：`apps/nini-cli/tests/test_tui_sidebar.py`（三段顺序 / 互斥 / 折叠 / 键盘 / 点击 /
置顶能力位与回滚 / 搜索 / 重命名），`apps/nini-cli/scripts/tui_sidebar_snapshot.py` 打印
120×40 的纯文本快照（`uv run python apps/nini-cli/scripts/tui_sidebar_snapshot.py zh|en`）。

**截图**（stub 分页 double，320 会话：2 置顶 + 今天 + 昨天 + 更早，104×32）：

| 文件 | 说明 |
| --- | --- |
| <http://127.0.0.1:8766/docs/nini/tui/sessions-full.png> | `<leader>l`：置顶 + 今天 + 昨天，行内是时间/标题/项目名，底部 `62 个会话 · 继续下滚加载更早` |
| <http://127.0.0.1:8766/docs/nini/tui/sessions-search.png> | 输入 `nini-web`：只剩项目名匹配的行，分组标题跟着重算（今天 / 昨天 / 2026-12-01 / 2026-11-30） |
| <http://127.0.0.1:8766/docs/nini/tui/sessions-full-en.png> | 英文：Pinned / Today / Yesterday |
| <http://127.0.0.1:8766/docs/nini/tui/sessions-search-en.png> | 英文搜索 |

复现：`uv run python apps/nini-cli/scripts/tui_sessions_screenshot.py zh` / `… en -en`。

---

## 2. 键位表（默认值 = opencode 默认值）

`<leader>` 默认 `ctrl+x`，超时 1500 ms。下表由 `ACTIONS` 直接生成，`处理函数` 列是
`NiniTUIApp` 上的真实方法名（自查：键位表与实现逐条对应，无表外隐藏键）。

| action id | 默认键 | 说明 | 处理函数 | scope |
| --- | --- | --- | --- | --- |
| `app.exit` | `ctrl+c` / `ctrl+d` / `ctrl+x q` | 退出 Nini | `_act_app_exit` | app |
| `command.palette.show` | `ctrl+p` / `ctrl+k` | 命令面板 | `_act_command_palette` | app |
| `help.show` | `?` | 快捷键帮助 | `_act_help` | app |
| `session.new` | `ctrl+x n` / `ctrl+n` | 新建会话 | `_act_session_new` | app |
| `session.list` | `ctrl+x l` | 会话列表 | `_act_session_list` | app |
| `session.sidebar.toggle` | `ctrl+x b` / `ctrl+b` | 显示 / 隐藏侧栏 | `_act_sidebar_toggle` | app |
| `session.sidebar.search` | `ctrl+f` | 过滤侧栏已加载的会话（`esc` 清空） | `_act_sidebar_search` | app |
| `project.picker` | `ctrl+x p` | 选择项目 / 切换当前项目 | `_act_project_picker` | app |
| `session.pin.toggle` | `ctrl+x s` | 置顶 / 取消置顶当前会话（需 `sessions.pin`） | `_act_session_pin` | app |
| `session.interrupt` | `escape` | 中断当前回合 / 关闭弹窗 | `_act_session_interrupt` | app |
| `session.rename` | `ctrl+r` | 重命名当前会话 | `_act_session_rename` | app |
| `session.delete` | `ctrl+d` | 删除会话（二次确认） | `_act_session_delete` | dialog |
| `session.tab.next` | `alt+down` | 下一个会话 | `_act_session_next` | app |
| `session.tab.previous` | `alt+up` | 上一个会话 | `_act_session_previous` | app |
| `session.quick_switch.1` | `ctrl+x 1` | 切换到第 1 个会话 | `_act_session_quick_switch` | app |
| `session.quick_switch.2` | `ctrl+x 2` | 切换到第 2 个会话 | `_act_session_quick_switch` | app |
| `session.quick_switch.3` | `ctrl+x 3` | 切换到第 3 个会话 | `_act_session_quick_switch` | app |
| `session.quick_switch.4` | `ctrl+x 4` | 切换到第 4 个会话 | `_act_session_quick_switch` | app |
| `session.quick_switch.5` | `ctrl+x 5` | 切换到第 5 个会话 | `_act_session_quick_switch` | app |
| `session.quick_switch.6` | `ctrl+x 6` | 切换到第 6 个会话 | `_act_session_quick_switch` | app |
| `session.quick_switch.7` | `ctrl+x 7` | 切换到第 7 个会话 | `_act_session_quick_switch` | app |
| `session.quick_switch.8` | `ctrl+x 8` | 切换到第 8 个会话 | `_act_session_quick_switch` | app |
| `session.quick_switch.9` | `ctrl+x 9` | 切换到第 9 个会话 | `_act_session_quick_switch` | app |
| `model.list` | `ctrl+x m` | 模型列表 | `_act_model_list` | app |
| `model.cycle_recent` | `f2` | 循环最近使用的模型 | `_act_model_cycle` | app |
| `agent.list` | `ctrl+x a` | Agent 列表 | `_act_agent_list` | app |
| `agent.cycle` | `shift+tab` | 切换 Agent | `_act_agent_cycle` | app |
| `input.submit` | `enter` | 发送消息 | `_act_submit` | prompt |
| `input.submitPriority` | `alt+enter` | 插队发送（忙时排到队首） | `_act_submit_priority` | prompt |
| `prompt.history.search` | `ctrl+r` | 搜索输入历史 | `_act_history_search` | prompt |
| `queue.open` | `ctrl+x q` | 打开发送队列 | `_act_queue_open` | app |
| `files.open` | `ctrl+x f` | 打开文件列表 | `_act_files_open` | app |
| `import.open` | `ctrl+x i` | 导入 opencode 历史 | `_act_import_open` | app |
| `input.newline` | `shift+enter` / `ctrl+enter` / `alt+enter` / `ctrl+j` | 输入换行 | `_act_newline` | prompt |
| `prompt.clear` | `ctrl+c` | 清空草稿 | `_act_prompt_clear` | prompt |
| `prompt.editor` | `ctrl+x e` | 用 `$EDITOR` 编辑草稿并写回 | `_act_prompt_editor` | app |
| `prompt.history.previous` | `up` | 上一条输入历史 | `_act_prompt_history_previous` | prompt |
| `prompt.history.next` | `down` | 下一条输入历史 | `_act_prompt_history_next` | prompt |
| `shell.kill` | `ctrl+x k` | 终止最近启动的后台 `!cmd`（见 §4.1.4） | `_act_shell_kill` | app |
| `terminal.toggle` | `ctrl+x t` | 切换终端面板（见差异清单：stub） | `_act_terminal_toggle` | app |
| `diff.open` | `ctrl+x d` | 查看改动 diff（见差异清单：stub） | `_act_diff_open` | app |
| `messages.copy` | `ctrl+x y` / `ctrl+y` | 复制选区；无选区则复制指针所在块正文，再退回最后一条 assistant 文本 | `_act_messages_copy` | app |
| `messages.toggle_card` | `ctrl+t` | 展开 / 折叠最近一张卡片（nini 额外键） | `_act_toggle_card` | app |
| `messages.page_up` | `pageup` | 上翻一页 | `_act_page_up` | messages |
| `messages.page_down` | `pagedown` | 下翻一页 | `_act_page_down` | messages |
| `messages.half_page_up` | `ctrl+u` | 上翻半页 | `_act_half_page_up` | messages |
| `messages.half_page_down` | `ctrl+d` | 下翻半页 | `_act_half_page_down` | messages |
| `messages.top` | `ctrl+g` | 跳到顶部 | `_act_top` | messages |
| `messages.bottom` | `end` | 跳到底部 | `_act_bottom` | messages |
| `dialog.previous` | `up` / `ctrl+p` | 上一项 | `action_dialog_previous` | dialog |
| `dialog.next` | `down` / `ctrl+n` | 下一项 | `action_dialog_next` | dialog |
| `dialog.accept` | `enter` | 选中 | `action_dialog_accept` | dialog |
| `dialog.close` | `escape` | 关闭 | `action_dialog_close` | dialog |

**别名说明**：`command.palette.show` 额外保留 `ctrl+k`；`session.new` 保留 `ctrl+n`；
`session.sidebar.toggle` 保留 `ctrl+b`；`messages.toggle_card`（`ctrl+t`）是 nini 自有。
它们都写在同一个默认值字符串里，用户重绑该动作时别名一起消失（可预测）。

### 2.1 同一按键的多语义（按上下文消解，不是冲突）

| 键 | 输入框聚焦 | 消息区聚焦 | 弹窗聚焦 |
| --- | --- | --- | --- |
| `ctrl+c` | **有选区：只复制**（不清草稿/不中断/不退出）；否则 清草稿 → 运行中中断 → 退出 | 有选区复制，否则同上 | 有选区复制；否则关闭弹窗（`KeymapDialog` 把 `app.exit` 的首个键绑到 `dialog_close`） |
| `ctrl+d` | `app.exit` | `messages.half_page_down` | `session.delete`（会话列表内，二次确认） |
| `ctrl+u` | 空输入框时为半页上滚，有草稿时是 TextArea 的删至行首 | 半页上滚 | — |
| `escape` | 运行中中断，否则聚焦输入框 | 同左 | 关闭弹窗 |
| `up` / `down` | 空输入框：历史；有草稿：光标移动；历史浏览中继续走历史 | — | 选项上下 |

滚动键的落地位置：`pageup/pagedown/ctrl+g/end` 在输入框为空时也可直接滚动（有草稿时留给编辑器）；
`ctrl+u` / `ctrl+d` 的半页滚动在消息区聚焦（`tab`）或 `ctrl+d` 空闲退出语义之外生效。

---

## 3. 配置

`~/.nini/config.toml`（`NINI_HOME` 可改目录）：

```toml
[appearance]
# auto（默认，跟随终端）| dark | light；NINI_THEME 可临时覆盖，TUI 里 `/theme dark|light|auto` 可运行时切换并写回这里
theme = "auto"
# auto（默认，跟随 NINI_LANG / locale）| zh | en；TUI 里 `/lang`、CLI 的 `--lang` 可直接切换
language = "auto"

[keybinds]
# leader 键本身（默认 ctrl+x）；写 false / "none" 表示禁用所有 <leader> 组合
leader = "ctrl+x"

# 动作 ID → 键位。字符串、逗号分隔多键、TOML 数组都行
"command.palette.show" = "ctrl+p"
"session.new" = "<leader>n"
"model.list" = ["ctrl+m", "f3"]

# 禁用某个动作：false 或 "none"（等价）
"terminal.toggle" = false

[leader]
# 毫秒；合法范围 50–60000，越界回落 1500
timeout = 1500
```

解析规则（`keymap.parse_key_value`）：

| 写法 | 结果 |
| --- | --- |
| `"ctrl+p"` | `("ctrl+p",)` |
| `"ctrl+p, ctrl+k"` | `("ctrl+p", "ctrl+k")` |
| `["ctrl+m", "f3"]` | `("ctrl+m", "f3")` |
| `false` / `"none"` / `"off"` / `""` / `["none"]` | 禁用（无绑定） |
| `<Leader>N` | 归一化为 `<leader>n`（大小写、`return/enter`、`pgup/pageup`、`esc/escape` 都做别名） |

非法配置**不崩溃**：单条非法（未知键名、未知动作 ID、`leader=true`、`timeout="soon"`）只影响那一项，
回落默认值并生成可读 warning；整个 TOML 解析失败则整体回落默认键位。warning 在启动时：
写入系统消息（`! 键位配置：…`）+ 右上角 toast，`app.keymap_warnings` 可读。

---

## 4. 命令面板

- `ctrl+p`（别名 `ctrl+k`）打开；模糊过滤 ID + 描述 + 键位。输入 `/` 现在打开的是**内联**补全（见 4.1），不是这个弹窗。
- **列出全部 action（含未绑定项）**，每行显示 `keymap.display(action.id)` 解析后的键位——leader 展开成
  `ctrl+x n`；未绑定的显示 `(未绑定)`。选中后走同一个 `dispatch()`，与快捷键完全等价。
- 同时保留 `/new` `/sessions` `/project` `/files` `/mcp` `/model` `/import` `/theme` `/lang` `/quit` 斜杠命令。
- 弹窗键位：`up/ctrl+p`、`down/ctrl+n`、`enter`、`escape`，全部来自 `keymap` 的 `dialog` scope。

---

## 4.1 指令式输入：内联补全、`!`、`#`（2026-12-03）

输入框是**指令式**的：触发符把候选贴在输入框上方，**不弹模态窗、不抢焦点**，草稿继续在输入框里改。

### 4.1.1 状态机

```
                    ┌── 文本以 "/" 开头且首个空行前无空格 ──► command 模式（COMMANDS 过滤）
prompt.changed ─────┤
                    ├── 光标前是活 token "@word" ──────────► at 模式（文件 + Skills）
                    └── 其它 ──────────────────────────────► 收起

command 模式：up/down 移动 · tab 补全 "/name " · enter 立即执行 · esc 收起
at 模式：     up/down 移动 · tab/enter 插入 @path(空格) / @dir/(保持打开) / @skill:name(空格) · esc 收起
```

- 触发只在 `PromptArea` 有焦点时计算；`/` 只在首行开头、`@` 只在其前是行首或空白时算数（`jerry@example.com` 不触发）。
- 关闭条件：插入文件/技能后带空格 → token 结束；查询被删到触发符之前；`esc`；执行；点击别处/失焦。
- **组字期间不弹**：`PromptArea.set_composing(True)`（或宿主设 `app.ime_composing=True`）时变更回调直接返回；
  终端通常把已上屏的组字当成普通按键，宿主能看见组字状态时由它置位（测试里模拟）。
- 命令面板（`ctrl+p`）仍保留，用于浏览/配置；内联列表最多 **8 行**（含分组标题行）。

### 4.1.2 `/` 命令（回车立即执行）

`/new` `/sessions` `/project` `/model` `/files` `/copy` `/clear` `/stop` `/help` `/mcp` `/import` `/terminal` `/theme` `/lang`（外加 `/quit`、`/queue`）。
`/copy` 复制当前选区；没有选区时复制最后一条回复（与 `<leader>y`、`ctrl+shift+c` 同一实现）。
`/theme` 立即重绘并写回 `[appearance].theme`；无参数打印当前主题与可用值（`dark` / `light` / `auto`），
`/theme auto` 会说明本次按终端解析成了深色还是浅色（见 §1.2 `/theme`）。
命令名匹配 **前缀优先**（`/mo` → `/model`，不会被 `fuzzy` 误配到 `/import`；`/the` → `/theme`）。

未知命令：草稿**原样保留**，输入框上方一行红字（`PromptNotice`，`$nini-err`），下次输入自动清除；
`enter` 不会把未知命令当消息发出去。

#### `/loop` 托管模式

`/loop <goal>` 起一次托管 run：**先显示风险确认，输入 `yes` 才发 `POST /api/sessions/{id}/loop`**
（body `{goal, acknowledged: true}`）。托管期间该会话**所有工具自动放行、没有确认框**，可能删除
工作区外文件，请确认后再输入 `yes`；输入其它任何内容即取消，且该文本照常按普通消息处理。

| 命令 | 语义 |
| --- | --- |
| `/loop <goal>` | 起 run（同会话已有 `running` 时先 `/loop status`） |
| `/loop status` | 阶段 / 第几轮 / 已花 / 最近原因 / 验收（面板） |
| `/loop pause` / `resume` / `done` | `PATCH …/loop {action}` |
| `/loop stop` | 二次确认（再输入 `yes`）后 `DELETE …/loop`，恰好一次 |
| `/loop audit [N]` | `GET …/loop/audit?last=N`，最近 N 条自动放行记录 |
| `/loop budget` | 预留：预算只允许上调一次 |

运行态：`TurnStatus` 行首前缀 chip `⏳ 托管 3/30 · 0→1`；宽度小于 `72` 列时折成 `⏳ 3/30`
（`loop_ui.NARROW_WIDTH`）。转录中每轮一条分隔线（`第 3 轮 · 0→1 · 12s`），**不加用户气泡**；
`loop.finished` 后用 `已收工 · 7/7` / `已停 · …` 收尾。**Esc 在 loop 活跃时 = 暂停**，并提示
`已暂停 · /loop resume 继续 · /loop stop 结束`。

老 daemon（`/api/info.capabilities` 无 `loop` 位）：**不显示入口**；输入 `/loop <goal>` 时提示
「daemon 不支持托管，已按普通消息发送」，并把 goal 原样作为普通 prompt 发出（诚实降级，不假装）。

### 4.1.3 `@` 两类候选

- 「文件」：`GET /api/files/search?root=<session.cwd>`，与 web 端同规则；目录带「目录」标记，接受后插入 `@dir/` 继续下钻。
  根取当前会话的 cwd（见 §4.1.6），不是 `nini` 启动目录；查询结果里的相对路径因此相对**项目**解析。
- 「Skills」：`GET /api/skills`（首次 `@` 时**懒加载**，启动预算仍是 `info` + `sessions` 两条请求）。
  查询同时命中两类时按「文件」「Skills」分组；只命中 Skills（如 `@sk`）时只显示 Skills 组。
  Skills 排序：名字前缀命中 → 本地来源（`project` / `nini`）→ `remote` 来源（所以 `@sk` 一定先出现自己的 `skill-*`）。

### 4.1.4 `!cmd` 与 `#note`

- `!cmd`：在该会话 cwd 里执行，输出作为**一条系统消息**进入主区。两种路径按 daemon 能力自动选择
  （`supports(client, "start_shell_job")`，即服务端有 `shell.background`）：
  - **后台任务（新 daemon）**：`POST /api/shell/jobs` 只等「启动」就返回，提示符立刻可用——
    `!npm run dev` 不会把界面冻住。输出随后以 `shell.output` 事件流进**同一块**并原地改写
    （只保留最新 8000 字符，见 `SHELL_TAIL_CHARS`），`shell.exited` 在下方冻结尾行：
    退出码 / 已终止 / 超时被终止 / 退出码未知 / 被信号 N 终止。
    尾行只说它**确实知道**的事：daemon 没带 `exit_code`（丢帧、旧版本、中间代理吃掉字段）时
    显示「已结束 · 退出码未知」，**不**回落到 `退出码 0`——那会把「不知道」读成「成功」；
    进程被信号杀掉时 `proc.wait()` 返回负数，显示「已结束 · 被信号 9 终止」而不是无意义的 `-9`。
    首块输出到达前块体显示「（等待输出…）」，不是空块。
    生命周期：`shell.started`（重连重放时复用同一块，不复制）→ 若干 `shell.output` → `shell.exited`。
    只有本客户端启动的 job 帧会被接收；无会话打开时降级为欢迎页的一行提示。
    已结束的块在侧表里只保留最近 8 个（`SHELL_JOB_HISTORY`），转录里的块本身不删。
  - **阻塞路径（旧 daemon，无 job 路由）**：`POST /api/pty` + `WS /api/pty/{id}` 执行完再返回，
    终端回显、ANSI、提示符清掉，超过 20s 视为超时并返回已捕获的输出。
  - 两条路径的 403 `root_not_allowed` 共用 R4.2 规则：显示可执行的 hint，
    **绝不**自动改写会话 cwd。旧 daemon 回退路径见 `test_tui_shell_background.py` 的
    `test_older_daemon_still_gets_the_blocking_round_trip`。
- **终止**：`<leader>k`（默认 `ctrl+x k`）停掉**最近启动**的正在运行的后台 job
  （`kill_shell_job` → `DELETE /api/shell/jobs/{id}`）。按两次停掉最近两个；没有运行中的 job 时
  提示「没有正在运行的后台命令」。停止后块体就地冻结尾行「已结束 · 已终止」——即使 daemon 的
  `shell.exited` 帧丢失（socket 已断），转录也不会一直停在「运行中」的样子。
  只做「最近一个」而不做选择器：常见场景就是一个跑飞的 `!npm run dev`，多一层选择比问题本身更烦。
  终止成功后额外在主区落一行「已终止后台命令：`<命令>`」——被停的那块往往早已滚出视口，
  只改它的尾行等于没有反馈，按键看起来像没生效。
- `#note`：把 `#` 后的内容追加到 `<NINI_HOME>/MEMORY.md`（一行），并在主区回显「已记入记忆：<path>」。

### 4.1.5 Skills 注册表与渐进披露（T1287，ADR-0004）

- 来源分层（first-wins，同名不合并正文）：**`project` > `nini` > `remote`**
  - `project`：`<项目根>/.nini/skills/<name>/SKILL.md`。项目根按 session cwd 解析（`RootSet.root_for`，
    默认 workspace），**session 间隔离**；`PATCH cwd` 与新增/修改的 SKILL.md 在**下一轮**生效（无 watcher）。
  - `nini`：`<NINI_HOME>/skills/<name>/SKILL.md`。
  - `remote`：`NINI_SKILL_REMOTES` 的 http(s) 目录（`manifest.json` + TTL 300s + 离线缓存，`stale` 标记）。
  - **旧 `~/.config/opencode/skills` 不再扫描**（`NINI_OPENCODE_SKILLS` 也不再读取）。需要迁移的话把目录复制到
    `~/.nini/skills/<name>/SKILL.md` 或项目 `.nini/skills/<name>/SKILL.md` 即可；不迁移不报错，只是不出现。
- `SKILL.md` frontmatter：`name` / `description` / `triggers` / 可选 `permission: allow|ask|deny`（缺省 `ask`；
  非法值按安全缺省 `ask` 并记 WARNING）。损坏文件（非 UTF-8 / 读不了）跳过，不 500。
- `GET /api/skills` → `{items:[{name,description,source,path,triggers,stale,permission}],count,generated_at,stale,unavailable_sources,sources,index}`；
  `?q=` 过滤；旧字段全部保留（envelope 新增 `sources` / `index` 观测与 `stale`/`unavailable_sources`，见契约 §53.6）；
  TUI `@` 面板按 `project > nini > remote` 排序（T1288）。
- **常驻索引**（≤300 tokens，按 `tokens_est_hi` 计）：每轮把可见技能的
  `name [source/permission]: description (triggers: …)` 放进 system prompt；超限按**最近使用（LRU）**
  裁剪（最近通过 `skill` 工具加载或 `@skill:` 引用过的优先保留，冷启动按名字顺序稳定打底），
  输出顺序始终按名字排序；被裁掉的条目用 `[已裁剪] N 个：…` 说明。
- **`skill` 工具**（参数 `name`，schema ≤400 字符）：按需加载正文，单条正文上限 **4KB**（超出截断；
  注记给出原始大小、`SKILL.md` 绝对路径、**截断处的 0-based 行号**（可直接作 `read` 的 `offset` 续读），
  以及尚未注入的 `##` 章节名 @行号（超过 8 个时末条写作「…另有 N 个」）；本地 skill 输出带
  `<skill name=… source=… dir=…>`，`dir` 是基础目录（正文里的 `scripts/…`、`bin/…`、`$SKILL/…`
  都相对它解析）；远端 skill 只带 `name`/`source`，不带 `dir`）。
  权限：`allow` 直通（无审批）、`ask` 走现有 `PermissionManager`（`tool:"skill"`，复用 session/turn scope；
  无人值守会话立即 `no_approval_channel` 拒绝，不空等）、`deny` 返回结构化错误
  `ToolResult{ok:false, code:"skill_denied"}`（不弹审批、不读正文）。
- **`@skill:<name>` 是引导式**：请求进入时只校验名称/权限并注入一条短引导
  `如需加载其正文，请调用 skill(name="<name>")`，**不注入正文**；未知 → 400 `skill_not_found`，
  `permission: deny` → 400 `skill_denied`（都在写入消息之前失败）。正文只从 `skill` 工具进入，
  权限没有第二条绕过路径。
- **只读放行**（契约 §21.1）：本回合引用/加载的本地 skill 基础目录进 `readable_roots`，
  `read`/`grep`/`glob` 落在其内不走 `external_path` 审批；`write`/`edit`/`bash` 仍照常请求授权；
  范围按路径分量判断（`skills/deploy` 不覆盖 `skills/deploy-secrets`），随回合结束清除，不留给下一轮。
- **事件**：`skill.index.loaded`（`names/sources/count/tokens_est/max_tokens/trimmed`）、
  `skill.body.loaded`（`name/source/permission/bytes/tokens_est/truncated`）、
  `skill.denied`（`name/reason/source?/permission?`）。旧客户端按未知事件忽略即可。

截图（仓库内）：`apps/nini-cli/screenshots/inline-slash.png`（`/` 列表）·
`apps/nini-cli/screenshots/inline-at.png`（文件 + Skills 分组）·
`apps/nini-cli/screenshots/inline-unknown.png`（未知命令红字，草稿保留）。
生成：`uv run python apps/nini-cli/scripts/tui_inline_screenshot.py`。

真实 pty 验收：`uv run python apps/nini-cli/scripts/tui_completion_pty.py`（真终端 + 真 daemon，8 步全 PASS），
输出存档 `apps/nini-cli/screenshots/pty-completion.txt`。

### 4.1.6 文件与终端路径：一律取会话 cwd（2026-12-07）

**规则**：`!cmd`（阻塞与后台）、它背后的 PTY、`@` 补全、`/files` 的起始目录都取
`session.cwd`——会话绑定的项目路径；没有会话或会话没有 `cwd` 时退回 workspace
（`/project` 根的路径 → 启动解析的项目根 → daemon `info.workspace`）。两者都为空时
传 `None`，由 daemon 用自己的 workspace，**不**用 CLI 进程的 `os.getcwd()` 顶替。

| 入口 | 实际根 | 实现 |
| --- | --- | --- |
| `!cmd`（阻塞，旧 daemon） | `run_shell(command, cwd=session.cwd)` → `POST /api/pty {cwd}` | `app._run_shell` |
| `!cmd`（后台，新 daemon） | `start_shell_job(command, cwd=session.cwd, session=<id>)` | `app._start_shell_job` |
| PTY（`run_shell` 内部） | 同上 cwd，一次性 `$SHELL -i` | `client.NiniClientAdapter.run_shell` |
| `@` 补全 | `GET /api/files/search?root=<session.cwd>` | `client.files_search(root=…)` |
| `/files [path]` | `GET /api/files/tree?root=<session.cwd>&path=…` | `client.files_tree(root=…)` |

- **切换会话**：新的 shell / 补全 / 列目录立刻用新会话的 cwd；**已在跑**的后台 job
  保持启动时的目录（用户的工作现场）。job 的 `cwd` / 项目根在启动时冻结进
  `ShellJobView`，之后只读它渲染头部，所以切到别的项目也不会把旧 job 写成新路径。
- **输出头显示实际目录**：`终端 · $ <cmd> · 在 <label>`（后台为 `… · 后台运行 · 在 <label>`）。
  `label` 相对项目根：根上显示项目名（`nini-ws`），子目录显示相对路径（`src/api`），
  项目根之外显示绝对路径——两块的头部因此不可能看起来在同一个目录却实际不是。
  `/files` 的标题同样把相对参数拼到根上（`/tmp/ws/src`），不再只写 `.`。
- **授权不变**：越界仍是 daemon 的 `403 root_not_allowed`（R1/R4），TUI 只显示 hint，
  绝不静默改写到父目录。
- 测试：`apps/nini-cli/tests/test_session_path.py`（7 条：阻塞 / 后台 / PTY / `@` / 无会话 /
  切换会话 / 头部标签）。

---

## 4.2 `/project`：项目 → 多个会话（2026-12-07）

服务端（main 已合）提供 `GET /api/projects`（能力位 `projects.list`；行含
`id / path / name / remote / last_used / sessions`，`id = sha256(realpath)[:12]`，
`sessions` 只数根会话，顺序 `last_used DESC`、没用的排最后）与
`GET /api/sessions?project=<id|路径>`（`items` 与 `pinned` 都过滤；未知 id → `404 project_not_found`）。
TUI 侧把它做成一个斜杠命令：

| 用法 | 行为 |
| --- | --- |
| `/project` | 打开选择器：`全部项目` + 各项目 `name (sessions)`，**顺序即服务端顺序**（不再发明第二套排序） |
| `/project <name\|id\|路径>` | 直接切换；名称 / id 前缀需唯一，命中不到给一行提示 |
| `/project all` | 清空筛选，回到机器级列表（`项目：全部`） |

- **选中后**：`page_sessions(limit=30, project=<id>)` 重新拉第一页（游标清零）；侧栏「当前项目」
  的根（`_sidebar_root()`）与新会话默认 cwd（`_default_cwd()`）都用该项目，新建前也会把该根
  注册给 daemon。
- **翻页必须带 `project`**：服务端的 `next_before` 是在筛选**内**签发的游标；选择器下滚 /
  「搜索更早」若不带它，就会从项目游标切回机器级列表，把两个作用域拼在一起（页码对得上、
  内容却串项目）。所以 `_page_sessions()` 把 `project` 同时加到第一页和 `before=` 续页上。
- **状态行**：workspace 之后显示 `项目：全部` 或 `项目：nini-6a44f17c`（后者 `BRAND`，一眼看出
  自己在一个项目视图里）；切换时另落一行「已筛选项目：…」/「已显示全部项目的会话」。
- **能力位缺失**（无 `projects.list`）：`/project` 只在输入框上方给一行「该服务不支持项目筛选」，
  **不弹选择器、不发请求**（与置顶同一规则：旧 daemon 不留入口）。
- **404 `project_not_found`**（项目被删 / 移出根列表）：自动退回全部项目并提示一次
  「项目已不存在，已退回全部项目」；同一进程内不重复刷屏，重新选一个项目后才重新计数。

与 `nini --project` 的分工（两者互不覆盖）：

| | `nini --project <name\|id>`（CLI） | TUI `/project` |
| --- | --- | --- |
| 作用 | 启动时解析项目上下文：状态栏 `name · /abs/root`、默认项目根 | 运行中按项目筛选会话列表（发服务端 `?project=`） |
| 生效范围 | 进程级默认值 | 仅当前 TUI 进程内，`/project all` 清除 |
| 优先级 | 兜底 | **TUI 内选择优先**：设了筛选，侧栏根与新会话 cwd 用被选项目；清除后回到 CLI 默认 |

测试：`apps/nini-cli/tests/test_tui_projects.py`（11 条：选择器渲染 / 直接切换 / `all` /
能力位缺失零请求 / 404 只提示一次 / 每页带 project / 中英状态行 / 与 CLI `--project` 的优先级）。

---

## 5. 与 opencode 的差异清单

### 已对齐（做完了）

| 能力 | 说明 |
| --- | --- |
| action 表 + 可配置键位 | `[keybinds]` 覆盖 / 禁用，`[leader].timeout` |
| leader 状态机 | `ctrl+x` + 1500ms，超时、双击取消、未绑定提示 |
| 会话 | 新建 / 列表（可删，二次确认）/ 侧栏 / 中断 / 重命名 / 上下切换 / `<leader>1..9` 快切 |
| 输入 | enter 发送、四种换行、`ctrl+c` 清草稿（有选区时只复制）、`$EDITOR` 往返写回、↑↓ 历史、`/` `@` 内联补全、`!cmd`、`#note`、`ctrl+r` 历史搜索、`/copy` |
| 模型 / Agent | `ctrl+x m` 列表、`f2` 循环、`ctrl+x a` 列表、`shift+tab` |
| 视图 | 命令面板、帮助（列出全部动作及键位）、复制最后回复、滚动 6 键 |
| 对话框 | 上下（含 `ctrl+p/ctrl+n`）、回车、esc；模糊过滤；键位提示 |

### 没做（明确 stub 或降级）

| opencode 能力 | nini 现状 |
| --- | --- |
| diff viewer | `diff.open` / `ctrl+x d` 只给 toast；没有 diff 视图 |
| 内嵌 terminal panel | `terminal.toggle` / `ctrl+x t` 只给 toast |
| queued prompts（生成中排队发送） | 不支持；生成中 `enter` 不发 |
| which-key 面板 | 不做；`?` 帮助页替代（静态全表） |
| session fork / share / timeline | 未实现 |
| 多 agent、agent 切换真正生效 | nini 只有 `default` 一个 agent；`agent.cycle` 给出提示 |
| 现有会话切模型 | 服务端无该 API；`model.list` 选择只影响**新建**会话（`create_session(model=…)`） |
| 重命名落库 | 服务端无 PATCH；`ctrl+r` 在有历史后是**历史搜索**，无历史时仍是重命名（只改本地显示并在消息里说明） |
| 消息编辑 / 重新生成 / 删除 | 未实现 |
| 剪贴板图片 / 附件粘贴 | 未实现 |

## 6. 验证记录

视觉重做（`task-nini-n47-tui-markdown-2381ea`）后：

```console
$ uv run pytest apps/nini-cli -q
305 passed in 36.1s
$ uv run ruff check apps/nini-cli
All checks passed!
$ uv run pytest apps/nini-cli/tests/test_tui_keymap.py -q
34 passed
$ uv run pytest apps/nini-cli/tests/test_tui_app.py apps/nini-cli/tests/test_tui_store.py -q
35 passed
$ uv run pytest apps/nini-cli/tests/test_tui_markdown.py -q
29 passed
```

主题（`task-nini-n69c-tui-f502d8`，2026-12-03）：

```console
$ uv run pytest apps/nini-cli -q
382 passed in 47.6s
$ uv run ruff check apps/nini-cli
All checks passed!
$ uv run pytest apps/nini-cli/tests/test_tui_theme.py -q
21 passed
```

滚动 / 鼠标 / 性能（`task-nini-n72-tui-a103ed`，2026-12-03）：

```console
$ uv run pytest apps/nini-cli -q
402 passed in 53.2s
$ uv run ruff check apps/nini-cli
All checks passed!
$ uv run pytest apps/nini-cli/tests/test_tui_performance.py -q
20 passed
$ uv run python apps/nini-cli/scripts/tui_bench.py --runs 3
  startup: first paint         120.36 ms
  startup: ready to type       182.88 ms   启动到可输入 target ≤300ms: PASS
  key echo                      21.54 ms   按键回显 target ≤30ms: PASS
  scroll: wheel → frame          8.02 ms   滚动每帧 target ≤16ms: PASS
  idle CPU                       0.66 %   空闲 CPU target ≤1%: PASS
  stream CPU (50 δ/s)           25.85 %
  stream frames (50 δ/s)        32.90 fps
  scroll offsets           6473 → 6461 (wheel) → 6433 (pgup) → 6461 (pgdn) → 6473 (bottom)
  verdict: OK
```

数据加载生命周期（`task-nini-n74-tui-015ea1`，2026-12-03）：

```console
$ uv run pytest apps/nini-cli -q
418 passed in 57.0s
$ uv run ruff check apps/nini-cli
All checks passed!
$ uv run pytest apps/nini-cli/tests/test_tui_lazy_load.py -q
16 passed
$ uv run python apps/nini-cli/scripts/tui_lazy_bench.py \
    --service http://127.0.0.1:4096 --token-file ~/.nini/workspaces/default/token \
    --session oc_ses_fixture0000000000000000004 --runs 3
指标                          修复前（eager）  现在（lazy）
----------------------------------------------------
启动 → 可用（ms）                 1445.3       168.1
启动请求数                       3.0         2.0
其中 snapshot                 1.0         None
启动后 RSS（MB）                 94.5        56.4
启动后已加载消息                    1000.0      0.0
（分阶段与截图见 §1.4）
```

N72 pty 基准在 lazy 路径下复跑（`tui_bench.py --runs 3 --json`）：首帧 131.7 ms、可输入 194.7 ms、
滚动一帧 8.8 ms、空闲 CPU 0.69%、回显 28.7–29.8 ms（门 ≤30 ms）、流式 CPU 26.7% / 34.8 fps，`verdict: OK`；
`scroll offsets 298 → 286 (wheel) → 258 (pgup) → 286 (pgdn) → 298 (bottom)` 说明轮子/翻页/回底都仍然正确。

覆盖点（`test_tui_performance.py`，20 条）：`render_line` 跟随滚动偏移（滚动前后视口内容必须不同）、
滚轮上滚后**不会被下一段 delta 弹回底部**、`follow` 在回底后恢复、输入框有焦点时 PgUp/PgDn 仍可滚、
浅色主题下滚动与底色、冷布局首帧只量一屏（`first_frame_blocks < 100`）且 `wait_layout()` 后补齐、
一次 delta 只量 1 块、纯重绘不重新解析 markdown、点击卡片既展开又**不抢输入焦点**（含 padding 换算）、
hover 只在卡片上且同卡内移动零重绘、hover 底色为 `SELECT`、事件泵把 60 帧合并成 ≤6 次、
空闲泵 200ms 内 CPU < 20ms、启动/回显预算（宽松阈值，真实 pty 数字见上表）、
共享 parser 与 stock `rich.markdown` 输出一致、markdown 缓存命中返回同一对象、窗口缩放时保持测完且不掉到底。

覆盖点（`test_tui_theme.py`）：`NINI_THEME` 覆盖配置、`auto` 读 `COLORFGBG`（`0;15` → 浅色）、
非法值回落 auto + warning、`[appearance].theme` 解析与坏值降级、浅色对比度门槛、
浅色 transcript 无黑底残留、深→浅切换不复用旧缓存、`App.theme` 与状态栏/输入框/transcript 实际背景。

覆盖点（`test_tui_markdown.py`）：标题/列表/行内码/引用/链接/粗斜体渲染、代码块竖线与 `#0A0A0A` 底、
未闭合围栏、流式只重渲染尾部块（`MarkdownRenderer.blocks_rendered` 计数）、侧栏省略与当前项底色、
reasoning 折叠行数、工具卡参数与折叠提示、1000 条消息 < 2s 且仍虚拟化、
system 提示既无 `dim` 也不低于 4.5:1（含 `#5A5A5A` 被排除的正反例）、
显式 `NINI_THEME=dark` 时，浅色终端（`COLORFGBG=0;15`）下 transcript/侧栏每条 Strip 仍带显式 `#000000` 底色。

截图（stub service，同一份会话内容，112×44）：

| 文件 | 说明 |
| --- | --- |
| <http://127.0.0.1:8766/docs/nini/tui/tui-before.png> | HEAD（`44b01a2`）渲染：markdown 原样显示、品牌色、侧栏换行裁切 |
| <http://127.0.0.1:8766/docs/nini/tui/tui-after.png> | 重做后：单色档案馆排版 + markdown |
| <http://127.0.0.1:8766/docs/nini/tui/tui-archive.png> | 同版本、reasoning 与工具卡展开态 |
| <http://127.0.0.1:8766/docs/nini/tui/tui-light-terminal.png> | 浅色终端模拟（`COLORFGBG=0;15`，画布白色）：显式深色主题下应用自身仍全黑，未透出一格终端底色 |
| <http://127.0.0.1:8766/docs/assets/theme/tui-dark.svg> | 主题：深色（`NINI_THEME=dark`，104×30） |
| <http://127.0.0.1:8766/docs/assets/theme/tui-light.svg> | 主题：浅色（`NINI_THEME=light`，同一会话同一尺寸） |

SVG 同名文件在同目录；生成方式为 `app.export_screenshot()` + 自写栅格化脚本（CJK 宽字符按 2 格推进，
Rich 的 SVG 导出按等宽拉丁字宽度排字，中文会重叠，因此 PNG 不走 SVG 转码）。

截图（真实 service，`NINI_RUNTIME=stub` echo 回复，命令面板打开）：

```console
$ NINI_HOME=<tmp> uv run python -m nini_service --home <tmp> --workspace <ws> --port 4200
$ NINI_HOME=<tmp> .venv/bin/python -c "from nini_cli.tui_main import run_tui; run_tui(
      service_url='http://127.0.0.1:4200',
      screenshot='<dir>/keymap.svg', prompt='命令面板统一用 ctrl+p',
      palette=True, hold=0.8, size=(120,36))"
```

- PNG：<http://127.0.0.1:8766/docs/nini/tui/keymap.png>
- SVG：`~/work/example/docs/nini/tui/keymap.svg`

进场与加载过渡（`task-nini-n103-tui-db5d39`，2026-12-03）：

```console
$ uv run pytest apps/nini-cli -q
631 passed
$ uv run ruff check apps/nini-cli
All checks passed!
$ uv run python apps/nini-cli/scripts/tui_splash_pty.py
6/6 checks passed · entry 127245 B · skip 63028 B
  # mark 279 ms · wordmark 279 ms · UI 873 ms · 进场在屏 594.5 ms；skip 组 h/i 不丢
$ uv run python apps/nini-cli/scripts/tui_splash_frames.py dark
$ uv run python apps/nini-cli/scripts/tui_splash_frames.py light
$ uv run python apps/nini-cli/scripts/tui_bench.py --runs 1
  idle CPU 0.05 %   空闲 CPU target ≤1%: PASS
```

进场时长放宽到默认 1.4 s（2026-12-04，用户反馈「CLI 过渡动画时间太短，要给用户看到 logo 时间」）：

```console
$ uv run pytest apps/nini-cli -q
720 passed
$ uv run ruff check apps/nini-cli
All checks passed!
$ uv run python apps/nini-cli/scripts/tui_splash_pty.py
PASS  mark reaches the terminal                       0.307
PASS  wordmark + scan bar reach the terminal          0.958
PASS  normal UI follows the entry                     1.696
PASS  entry is on screen for ~1400 ms (never longer)  1388.887
PASS  typed key survives the skip                     1
PASS  skip reaches the UI too                         0.422
6/6 checks passed · entry 380953 B · skip 98212 B
$ uv run python apps/nini-cli/scripts/tui_splash_frames.py dark
  # 80×24 四帧：screenshots/splash-timeline-{300,650,1050,1350}.png
```

（`tui_bench.py` 的 startup 数字在共享机器 load 很高时会波动；本轮只把 idle CPU 当门槛，
进场时长由上面的 pty 脚本单独计时。）

TUI / CLI 运行时语言切换（`task-nini-n127-tui-cli-lang-16fdb5`，2026-12-03）：

```console
$ uv run pytest apps/nini-cli -q
665 passed, 3 warnings in 361.43s (0:06:01)      # 基线 650 + 新增 15（tests/test_i18n_runtime.py）
$ uv run ruff check apps/nini-cli
All checks passed!
$ uv run python apps/nini-cli/scripts/tui_lang_screenshot.py
wrote apps/nini-cli/screenshots/lang-tui-zh.{svg,png}
wrote apps/nini-cli/screenshots/lang-tui-en.{svg,png}
```

- 新增用例覆盖：`/lang zh|en|auto` 的界面重绘（状态栏 / 输入占位 / 侧栏标题 / 空态 / 命令说明 /
  快捷键浮层）、`/lang fr` 报错且不改配置、写配置保留 `theme` / `scrollbar` / 注释与 0600 权限、
  五级优先级（`--lang` > `NINI_LANG` > `config` > `LC_ALL` > 默认）、`--lang` 的 CLI 输出与
  `status` / `doctor` 的来源行。
- 3 条 warning 都是既有的 `coroutine 'NiniTUIApp._load_queue' was never awaited`（GC 时机随机落点，
  与本次改动无关）。
- 两个负载敏感用例（`test_leader_timeout_expires…`、`test_thousand_messages_stay_virtualised…`）
  在本轮全量里通过，未单独重跑。

会话选择器 = 完整时间线（2026-12-03）：

```console
$ uv run pytest apps/nini-cli -q
690 passed in 198.62s (0:03:18)      # 基线 665 + 新增 25（tests/test_tui_sessions.py）
$ uv run pytest apps/nini-cli/tests/test_tui_sessions.py -q
25 passed
$ uv run ruff check apps/nini-cli
All checks passed!
$ uv run python apps/nini-cli/scripts/tui_sessions_screenshot.py zh
wrote apps/nini-cli/screenshots/sessions-full.{svg,png}
wrote apps/nini-cli/screenshots/sessions-search.{svg,png}
$ uv run python apps/nini-cli/scripts/tui_sessions_screenshot.py en -en
wrote apps/nini-cli/screenshots/sessions-full-en.{svg,png}
wrote apps/nini-cli/screenshots/sessions-search-en.{svg,png}
```

共享机器 load 50–300 时，中间几轮全量偶发过既有 transcript / 计时用例
（`test_scrolling_to_the_top_loads_one_older_page`、`test_a_failed_page_shows_a_retry_row_and_retry_succeeds`、
`test_leader_timeout_expires_and_the_next_key_goes_to_the_prompt`），单跑全过；
上表是 load 回落后的一次全量，全绿。

覆盖点（`test_tui_sessions.py`，25 条）：置顶优先 + `updated_at` 倒序（含 store 排序）、
日分组标题（今天/昨天/更早，固定 `now`）与切语言重算、分组标题不可选且方向键跳过、
分页（首屏 30 → 60 → 65 到底不再请求、打开面板不重拉第一页、`/` 聚焦搜索、
方向键落到「加载更早」触发一页、滚到底触发一页且过期报告不重复翻页）、
越界与重复页去重、删除保留游标、搜索（标题/项目/id）、「搜索更早」翻页直到命中、
10 页上限后显示上限行、删除原地移除（游标与高亮不变）、空态、失败原因 + 重试行、
首帧只画已加载页（`option_count ≤ 40` 且 `_refresh_list` < 250 ms）、
服务端 `pinned[]` 启动即并入（置顶排在侧栏与面板首位）、没有游标能力的
老服务（无 `page_sessions`）打开面板但不出「加载更早」行、真实
`NiniClientAdapter.page_sessions` 发出 `?limit=30&before=<cursor>` 并带回 `pinned` / `next_before`
且只计 1 次 `sessions` 请求。

输入区外边距：三端一致（2026-12-04）：

```console
$ uv run pytest apps/nini-cli -q
728 passed, 1 warning in 287.48s      # 基线 726 + 新增 2（test_tui_chrome.py）
$ uv run pytest apps/nini-cli/tests/test_tui_chrome.py apps/nini-cli/tests/test_tui_queue.py \
    apps/nini-cli/tests/test_tui_completion.py -q
63 passed in 45.96s
$ uv run ruff check apps/nini-cli
All checks passed!
$ uv run ruff format --check apps/nini-cli
119 files already formatted
$ uv run python apps/nini-cli/scripts/tui_composer_margin_screenshot.py zh
wrote apps/nini-cli/screenshots/composer-margin-80x24.{svg,png}
wrote apps/nini-cli/screenshots/composer-margin-120x30.{svg,png}
```

- 新增 2 条：`test_composer_keeps_two_columns_of_paper_on_each_side`（80×24 / 120×30 两个尺寸：
  左右各 2 列、上方 1 行、框宽 = chat − 4、行数仍 3、转录区以下 6 行）、
  `test_queue_rows_sit_inside_the_composer_indent`（队列与输入同 x / 同右边界）。
- 中途几轮全量（同时有 web/app 构建，load 130–800）出现过既有**负载敏感计时用例**的偶发失败
  （`test_startup_and_echo_stay_within_budget`、`test_leader_timeout_expires…`、
  `test_a_key_skips_the_entry_within_200ms…`、`test_scrolling_to_the_top_loads_one_older_page`、
  `test_a_failed_page_shows_a_retry_row_and_retry_succeeds`、`test_thousand_messages_stay_virtualised…`），
  每轮集合不同、单跑或按文件跑全过；上表是全绿的那一轮。

---

## 7. 语言与文案

TUI 与 CLI 共用 `nini_cli/i18n.py::t(key, **params)`（`CATALOG` 426 条，37 条沿用
`docs/brand/COPY.md` 的 key）。

**语言解析顺序**（`i18n.resolve()`，从高到低）：

1. **运行时覆盖**：TUI 里的 `/lang zh|en`，或 CLI 的 `--lang zh|en`（只对本次进程有效）；
2. `NINI_LANG=zh|en`（也接受 `zh-CN` / `en_US` 这类带地区后缀的值）；
3. `~/.nini/config.toml` 的 `[appearance] language`（`zh` / `en`；`auto` = 不下判断）；
4. `LC_ALL` → `LC_MESSAGES` → `LANG`：`zh*` 取中文，其他已设置的值取英文；
5. 都没设 → 英文（`LANG=C.UTF-8`、`ja_JP` 这类一律英文）。

配置文件只在启动时读一次（`config.load_config()` → `startup.apply_config_language()`），
`t()` 里不碰文件系统，所以切换语言不会给每次重绘加 IO。

### 7.1 `/lang`：运行时切换（N127，2026-12-03）

```console
/lang          # 显示当前语言与来源（例如 zh (config)）+ 用法
/lang zh       # 立即切中文并重绘
/lang en       # switch to English, repaint immediately
/lang auto     # 回到「跟随环境」：NINI_LANG / locale → 默认 en
```

- **立即生效**：`i18n.set_language()` 只改内存里的覆盖值，随后 `_relocalize()` 重画三类「一次成文」
  的部件——输入框占位、侧栏标题、审批条；transcript 用 `refresh_content(force=True)` 丢弃行缓存重建；
  其余（状态栏、底栏提示、回合状态、命令面板/帮助浮层——后两者每次打开都是新实例）本来就在渲染时调 `t()`，
  不需要额外处理。不存在 `lru_cache` / 模块级常量缓存旧文案（`COMMANDS`、`ACTIONS` 的说明改成了
  key，读取时解析）。
- **写回配置**：`~/.nini/config.toml` 的 `[appearance] language = "zh" | "en" | "auto"`
  （`config.set_appearance_language()`）。写入是**按行替换**：只改 `language` 这一行，
  其他键、注释、空行与顺序原样保留；文件不存在则创建（`$NINI_HOME` 可改目录）。
  该行原有的行尾注释会随这一行一起被替换掉。
- **非法值**（`/lang fr`）→ 输入框上方一行红字「未知语言 `fr`：可用 zh / en / auto」，
  不改配置、不崩、不回退语言。
- 写盘失败（权限 / 只读目录）→ 界面照样切换，红字提示「界面已切换，但写入 <path> 失败：…」。

### 7.2 CLI 的全局 `--lang`

```console
$ nini --lang en status        # 本次进程英文（不写配置）
$ nini --lang zh doctor        # 本次进程中文
```

`--lang` 是 Typer 全局选项（`nini_cli.app::_lang_callback`），优先级最高、只作用于本次进程，
`ctx.call_on_close` 在命令结束时把覆盖值清掉，所以一个 `CliRunner` 进程里连续调用不会互相污染。
它在 `nini_cli/app.py` 导入命令模块**之前**就被读一遍（`startup.apply_startup_language()`），
因此 `nini --lang en --help` 的 `--help` 正文也是英文。
`nini status` / `nini doctor` 会打印当前语言与来源：`zh (NINI_LANG)`、`en (config)`、`en (--lang)`。

**TUI 内已接入的文案**：

| 位置 | key |
| --- | --- |
| 状态栏连接态 | `status.connection.{connected,connecting,reconnecting,disconnected,error}`；未连接且无详情时附 `tui.status.disconnected` |
| 侧栏标题 / 行元信息 / 客户端数 | `tui.sidebar.title`、`tui.session.count`、`tui.clients`、`tui.clients.remote`、`tui.newSession` |
| 输入框占位 | `tui.prompt.placeholder` |
| 审批条 | `tui.approval.title`、`tui.approval.hint`、`approval.scope.once/turn/session.label`、`approval.deny.label`（绑定 `y` / `t` / `a` / `n`，`t` 发 `scope="turn"`，服务端按契约 §23 记住） |
| 空状态 | `tui.empty.transcript`（会话无消息时渲染为 transcript 里的一行淡色文字，不新增面板） |
| 错误行 / 系统消息 | `tui.sendFailed`、`tui.newFailed`、`tui.openFailed`、`tui.deleteFailed`、`tui.approveFailed`、`tui.abortFailed`、`tui.rebuildFailed`、`tui.filesFailed`、`tui.stopped`、`tui.unknownError`、`tui.protocolTooNew` |
| 工具卡 / 时间列 | `tui.card.collapse` / `expand` / `expandCount`、`tui.time.now` / `yesterday` |
| 底栏提示 | `tui.hint.generating`、`tui.hint.keys` |
| 弹窗与命令 | `tui.help.title` / `tui.help.heading`、`tui.key.unbound`、`tui.leader.*`、`tui.mcpNotice`、`tui.modelNotice`、`tui.importNotice`、`tui.commandNotImplemented`、`tui.unknownCommand*` |
| 斜杠命令说明（补全 / 命令面板） | `tui.cmd.{new,sessions,model,queue,files,terminal,mcp,import,stop,copy,clear,theme,lang,help,quit}` |
| 快捷键帮助（分组 + 44 条动作） | `tui.group.{app,session,model,input,view,dialog}`、`tui.action.<action id>` |
| 语言切换 | `tui.lang.{usage,switched,auto,unsaved,invalid}`、`cli.help.lang`、`cli.lang.invalid` |
| 主题切换 | `tui.theme.{usage,switched,auto,unsaved,invalid,envNote}`、`tui.theme.mode.{dark,light,auto}` |

服务端错误事件带 `code` 时（`unauthorized` / `relay_offline` / `invalid_code` / `rate_limited` /
`max_iterations` / `context_truncated` / …），消息流里显示对应标题（`error.*.title`）而不是裸 code；
裸 code 仍保留在 `nini run --json` 的结构化输出里（TUI 不改协议）。

**截图**（同一份 stub 会话、同一个待审批请求，104×30，只有语言不同）：

| 文件 | 说明 |
| --- | --- |
| `apps/nini-cli/screenshots/lang-tui-zh.svg` / `.png` | 中文：`审批` / `会话` / `昨天 · 2 条` / `已连接` / `! 需要审批` / `` `y` 允许 · `a` 本会话允许 · `n` 拒绝 `` / `给 Nini 发消息…（/ 打开命令）` / `已加载 2 条 / 共 2 条` |
| `apps/nini-cli/screenshots/lang-tui-en.svg` / `.png` | 英文：`approval` / `sessions` / `yesterday · 2 msgs` / `Connected` / `! Approval needed` / `` `y` allow · `a` allow this session · `n` deny `` / `Message Nini… (/ for commands)` / `2 loaded / 2 total` |

生成：`uv run python apps/nini-cli/scripts/tui_lang_screenshot.py`（一个 app 实例，拍完中文后切英文再拍，
两份 still 只差语言）。启动期的中英对照仍在 `docs/assets/i18n/tui-{zh,en}.png`
（`scripts/tui_screenshot.py <zh|en> <out.svg>`，`NINI_LANG` 决定语言）。

**保持终端宽度**：侧栏固定宽度、状态栏单行、底栏 `truncate(overflow="ellipsis")` 都不变；
英文串比中文长，`tui.hint.keys` 之类会被底栏按既有逻辑省略，不会换行顶开布局。

**仍未接的**：弹窗标题（`重命名会话 / Rename`、`模型 / Models`、`文件 / Files`、`Agent / Agents`）
与命令面板的空查询占位（`输入动作或命令…`）仍是中英并排写法——它们是 `docs/brand/COPY.md`
之外的自有文案，改 key 会同时改变面板搜索的命中词，留到下批处理。
（N127 之后命令说明与 44 条动作描述已经是 `t()` 驱动的，会随 `/lang` 一起变。）

内联补全 / Skills（`task-nini-n75-tui-e4045f`，2026-12-03）：

```console
$ uv run pytest apps/nini-cli packages/nini-core apps/nini-service -q
946 passed in 119.1s
$ uv run ruff check apps/nini-cli packages/nini-core apps/nini-service
All checks passed!
$ uv run python apps/nini-cli/scripts/tui_completion_pty.py
PASS  /mo shows inline command list
PASS  /mo + Tab + Enter opens the model panel
PASS  @sk shows Skills only
PASS  Enter inserts @skill:name
PASS  @src lists workspace files
PASS  !echo hi prints in the main pane
PASS  #note appends MEMORY.md
PASS  /wild is a red line and keeps the draft
{"steps": 8, "failed": 0}
```
