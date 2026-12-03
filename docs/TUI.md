# Nini TUI — 键位与交互契约

> 交互设计参考 [opencode](https://github.com/sst/opencode)（MIT）：**动作 ID 与默认键位对齐 opencode**，
> 代码为本仓库自研实现（未复制 opencode 源码）。键位表即实现：`nini_cli/tui/keymap.py::ACTIONS`
> 是唯一的动作注册表，组件不判断原始键，只把 `action.id` 交给 `NiniTUIApp.dispatch()`。

- 代码：`apps/nini-cli/nini_cli/tui/{keymap,app,widgets,render,markdown,palette,store,client}.py`
- 测试：`apps/nini-cli/tests/test_tui_keymap.py`（34）+ `test_tui_app.py`（23）+ `test_tui_at_complete.py`（8）+ `test_tui_completion.py`（16）+ `test_tui_shell_output.py`（3）+ `test_tui_markdown.py`（29）+ `test_tui_theme.py`（21）+ `test_tui_performance.py`（20）+ `test_tui_lazy_load.py`（16）+ `test_tui_store.py`（12）
- 截图：<http://127.0.0.1:8766/docs/nini/tui/tui-after.png>（视觉重做后）·
  <http://127.0.0.1:8766/docs/nini/tui/tui-before.png>（重做前）·
  <http://127.0.0.1:8766/docs/nini/tui/keymap.png>（命令面板）·
  <http://127.0.0.1:8766/docs/assets/theme/tui-dark.svg>（深色，2026-12-03）·
  <http://127.0.0.1:8766/docs/assets/theme/tui-light.svg>（浅色，同一会话）·
  <http://127.0.0.1:8766/docs/nini/tui/tui-lazy-empty.png>（启动空状态）·
  <http://127.0.0.1:8766/docs/nini/tui/tui-lazy-earlier.png>（滚到顶部「加载更早」）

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
| 边线 `EDGE` | `#2A2A2A` | `#C6C6BE` | 卡片角、代码块竖线 |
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
| 消息头 | `▏you` / `▏nini`（冷灰小写）+ 细横线 + 右侧时间；系统行是 `· system`（无斜体、无时间） |
| 正文 | 缩进 2 格；assistant 文本按 Markdown 渲染（标题加粗不放大、列表带 bullet、行内代码 `#D6D6D6 on #141414`、引用 dim+左竖线、链接下划线） |
| 代码块 | `#0A0A0A` 底 + 1 格 `#2A2A2A` 左竖线，pygments 分词后映射成**单色**权重（关键字加粗、注释灰、字符串浅灰） |
| 流式 | 按空行/围栏切块缓存；只有最后一块未闭合块每次重渲染；未闭合围栏按纯文本显示，闭合后才有高亮 |
| reasoning | 默认折叠 `▸ thinking (N lines)`；展开为缩进 4 格的灰斜体 |
| 工具卡 | `╭ ▸ bash · completed · 12ms` / 参数 dim / 输出前 3 行 + `… +N lines` / `╰ ctrl+t 展开` |
| 侧栏 | 宽 34；每项两行（标题省略号 + `相对时间 · 消息数`）；当前项 `#1D1D33` 底 + 2 格 indigo 竖条 |

侧栏、消息、工具卡的所有状态色都来自 `palette.py`；`app.tcss` 只负责表面（背景、边线、滚动条）。

### 1.2 主题：深色 / 浅色（2026-12-03）

```
palette.py    Palette(dataclass) × {DARK, LIGHT}；resolve_theme() 决定用哪套
app.py        App.theme = textual-dark / textual-light；get_theme_variable_defaults() 注入 $nini-*
app.tcss      DEFAULT_CSS 只写 $nini-ink / $nini-panel / …，不写死 hex
```

- **解析规则**（`palette.resolve_theme`）：
  1. `NINI_THEME`（`auto` | `dark` | `light`）最高优先，覆盖配置；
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
- 滚动条 gutter 恒留 2 格（`scrollbar-gutter: stable`）：否则会话一旦超过一屏，
  换行宽度会在 72/70 之间跳，最后两格（时间戳）被裁掉。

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

---

leader 用状态机而不是 Textual 序列绑定：按下 `ctrl+x` → 记录 deadline + `set_timer(timeout)`；
下一个 `Key` 事件在 `App.on_event()` 里**先于**输入框被拦截（`_consume_leader_key`）：
命中 `<leader>x` 就 dispatch，超时/再按一次 leader/未绑定组合都会取消并给出提示。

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
| `input.newline` | `shift+enter` / `ctrl+enter` / `alt+enter` / `ctrl+j` | 输入换行 | `_act_newline` | prompt |
| `prompt.clear` | `ctrl+c` | 清空草稿 | `_act_prompt_clear` | prompt |
| `prompt.editor` | `ctrl+x e` | 用 `$EDITOR` 编辑草稿并写回 | `_act_prompt_editor` | app |
| `prompt.history.previous` | `up` | 上一条输入历史 | `_act_prompt_history_previous` | prompt |
| `prompt.history.next` | `down` | 下一条输入历史 | `_act_prompt_history_next` | prompt |
| `terminal.toggle` | `ctrl+x t` | 切换终端面板（见差异清单：stub） | `_act_terminal_toggle` | app |
| `diff.open` | `ctrl+x d` | 查看改动 diff（见差异清单：stub） | `_act_diff_open` | app |
| `messages.copy` | `ctrl+x y` | 复制最后一条 assistant 文本到剪贴板 | `_act_messages_copy` | app |
| `messages.toggle_card` | `ctrl+t` | 展开 / 折叠最近一张卡片（nini 额外键） | `_act_toggle_card` | app |
| `messages.page_up` | `pageup` | 上翻一页 | `_act_page_up` | messages |
| `messages.page_down` | `pagedown` | 下翻一页 | `_act_page_down` | messages |
| `messages.half_page_up` | `ctrl+u` | 上翻半页 | `_act_half_page_up` | messages |
| `messages.half_page_down` | `ctrl+d` | 下翻半页 | `_act_half_page_down` | messages |
| `messages.top` | `ctrl+g` | 跳到顶部 | `_act_top` | messages |
| `messages.bottom` | `end` | 跳到底部 | `_act_bottom` | messages |
| `dialog.previous` | `up` / `ctrl+p` | 上一项 | 屏幕自身 `action_dialog_previous` | dialog |
| `dialog.next` | `down` / `ctrl+n` | 下一项 | 屏幕自身 `action_dialog_next` | dialog |
| `dialog.accept` | `enter` | 选中 | 屏幕自身 `action_dialog_accept` | dialog |
| `dialog.close` | `escape` | 关闭 | 屏幕自身 `action_dialog_close` | dialog |

**别名说明**：`command.palette.show` 额外保留 `ctrl+k`；`session.new` 保留 `ctrl+n`；
`session.sidebar.toggle` 保留 `ctrl+b`；`messages.toggle_card`（`ctrl+t`）是 nini 自有。
它们都写在同一个默认值字符串里，用户重绑该动作时别名一起消失（可预测）。

### 2.1 同一按键的多语义（按上下文消解，不是冲突）

| 键 | 输入框聚焦 | 消息区聚焦 | 弹窗聚焦 |
| --- | --- | --- | --- |
| `ctrl+c` | 有草稿清草稿 → 运行中中断 → 否则退出 | 同上 | 关闭弹窗（`KeymapDialog` 把 `app.exit` 的首个键绑到 `dialog_close`） |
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
# auto（默认，跟随终端）| dark | light；NINI_THEME 可临时覆盖
theme = "auto"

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
- 同时保留 `/new` `/sessions` `/files` `/mcp` `/model` `/import` `/quit` 斜杠命令。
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

`/new` `/sessions` `/model` `/files` `/clear` `/stop` `/help` `/mcp` `/import` `/terminal`（外加 `/quit`）。
命令名匹配 **前缀优先**（`/mo` → `/model`，不会被 `fuzzy` 误配到 `/import`）。

未知命令：草稿**原样保留**，输入框上方一行红字（`PromptNotice`，`$nini-err`），下次输入自动清除；
`enter` 不会把未知命令当消息发出去。

### 4.1.3 `@` 两类候选

- 「文件」：`GET /api/files/search`，与 web 端同规则；目录带「目录」标记，接受后插入 `@dir/` 继续下钻。
- 「Skills」：`GET /api/skills`（首次 `@` 时**懒加载**，启动预算仍是 `info` + `sessions` 两条请求）。
  查询同时命中两类时按「文件」「Skills」分组；只命中 Skills（如 `@sk`）时只显示 Skills 组。
  Skills 排序：名字前缀命中 → `.nini` 来源 → opencode 导入来源（所以 `@sk` 一定先出现自己的 `skill-*`）。

### 4.1.4 `!cmd` 与 `#note`

- `!cmd`：在该会话 cwd 的 **PTY** 里执行（`POST /api/pty` + `WS /api/pty/{id}`），输出作为一条系统消息进入主区，
  然后关闭这个一次性 PTY。没有打开会话时先打开最近会话（和直接发消息一致）。
  终端里的回显、ANSI、提示符会清掉；超过 20s 视为超时，返回已捕获的输出。
- `#note`：把 `#` 后的内容追加到 `<NINI_HOME>/MEMORY.md`（一行），并在主区回显「已记入记忆：<path>」。

### 4.1.5 Skills 注册表与 `@skill:` 注入

- 扫描（只读）：`<NINI_HOME>/skills/<name>/SKILL.md` 与 `~/.config/opencode/skills/<name>/SKILL.md`
  （`NINI_OPENCODE_SKILLS` 可覆盖导入源）。同名以 `.nini` 优先；`description` 取 frontmatter，缺失回落到首个非空行。
- `GET /api/skills` → `{items:[{name,description,source,path,triggers}],count,generated_at}`；`?q=` 过滤。
- prompt 里的 `@skill:<name>` 由 core 展开（文本中间也识别），作为**本轮 system 追加**：
  每个 skill 一个 `<skill name=… source=…>` 块，单条正文上限 **4KB**（超出截断并标注原始大小），
  回合结束即丢弃（不落库、不重放）。未知 skill → `400 {"code":"skill_not_found"}`，在写入消息之前失败。

截图（仓库内）：`apps/nini-cli/screenshots/inline-slash.png`（`/` 列表）·
`apps/nini-cli/screenshots/inline-at.png`（文件 + Skills 分组）·
`apps/nini-cli/screenshots/inline-unknown.png`（未知命令红字，草稿保留）。
生成：`uv run python apps/nini-cli/scripts/tui_inline_screenshot.py`。

真实 pty 验收：`uv run python apps/nini-cli/scripts/tui_completion_pty.py`（真终端 + 真 daemon，8 步全 PASS），
输出存档 `apps/nini-cli/screenshots/pty-completion.txt`。

---

## 5. 与 opencode 的差异清单

### 已对齐（做完了）

| 能力 | 说明 |
| --- | --- |
| action 表 + 可配置键位 | `[keybinds]` 覆盖 / 禁用，`[leader].timeout` |
| leader 状态机 | `ctrl+x` + 1500ms，超时、双击取消、未绑定提示 |
| 会话 | 新建 / 列表（可删，二次确认）/ 侧栏 / 中断 / 重命名 / 上下切换 / `<leader>1..9` 快切 |
| 输入 | enter 发送、四种换行、`ctrl+c` 清草稿、`$EDITOR` 往返写回、↑↓ 历史、`/` `@` 内联补全、`!cmd`、`#note`、`ctrl+r` 历史搜索 |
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
    --session oc_ses_fixture0000000000000000001 --runs 3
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
- SVG：`/Users/example/example-workspace/docs/nini/tui/keymap.svg`

---

## 7. 语言与文案

TUI 与 CLI 共用 `nini_cli/i18n.py::t(key, **params)`（`CATALOG` 235 条，37 条沿用
`docs/brand/COPY.md` 的 key）。
语言解析：`NINI_LANG=zh|en` → `LC_ALL` / `LC_MESSAGES` / `LANG`（`zh*` 中文，其余英文）→ 默认英文。
换语言不需要改任何配置，重启 `nini` 即可：

```console
$ NINI_LANG=en nini      # 英文界面
$ NINI_LANG=zh nini      # 中文界面
```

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

服务端错误事件带 `code` 时（`unauthorized` / `relay_offline` / `invalid_code` / `rate_limited` /
`max_iterations` / `context_truncated` / …），消息流里显示对应标题（`error.*.title`）而不是裸 code；
裸 code 仍保留在 `nini run --json` 的结构化输出里（TUI 不改协议）。

**截图**（同一份 stub 会话，104×30，审批条挂起态）：

| 文件 | 说明 |
| --- | --- |
| [`assets/i18n/tui-en.png`](assets/i18n/tui-en.png) | `NINI_LANG=en`：`Connected` / `sessions` / `Message Nini… (/ for commands)` / `! Approval needed` / `` `y` allow · `a` allow this session · `n` deny `` |
| [`assets/i18n/tui-zh.png`](assets/i18n/tui-zh.png) | `NINI_LANG=zh`：`已连接` / `会话` / `给 Nini 发消息…（/ 打开命令）` / `! 需要审批` / `` `y` 允许 · `a` 本会话允许 · `n` 拒绝 `` |

生成方式：`uv run python apps/nini-cli/scripts/tui_screenshot.py <zh|en> <out.svg>` 导出
`app.export_screenshot()`，再由浏览器把 SVG 栅格化。脚本会按 `rich.cells.cell_len` 重排每个
`<text>` 的 `x`：Rich 的 SVG 导出用 `len()` 量宽度，CJK 会被压进一格并与后一个 run 重叠，
重排后与真实终端一致（布局本身没有改动）。

**保持终端宽度**：侧栏固定宽度、状态栏单行、底栏 `truncate(overflow="ellipsis")` 都不变；
英文串比中文长，`tui.hint.keys` 之类会被底栏按既有逻辑省略，不会换行顶开布局。

**没接的（仍是中英并排或中文）**：命令面板条目（`新建会话 / New session` 这种双语写法是既有约定）、
弹窗标题（`重命名会话 / Rename`、`模型 / Models`、`文件 / Files`）、`keymap.py::ACTIONS` 里的 44 条
动作描述（快捷键面板/面板搜索直接显示它们）。这些是 `docs/brand/COPY.md` 之外的自有文案，
批量改成 key 会同时改变命令面板搜索的命中词，留到下批处理。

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
