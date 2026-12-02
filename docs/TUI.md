# Nini TUI — 键位与交互契约

> 交互设计参考 [opencode](https://github.com/sst/opencode)（MIT）：**动作 ID 与默认键位对齐 opencode**，
> 代码为本仓库自研实现（未复制 opencode 源码）。键位表即实现：`nini_cli/tui/keymap.py::ACTIONS`
> 是唯一的动作注册表，组件不判断原始键，只把 `action.id` 交给 `NiniTUIApp.dispatch()`。

- 代码：`apps/nini-cli/nini_cli/tui/{keymap,app,widgets,tui_main}.py`
- 测试：`apps/nini-cli/tests/test_tui_keymap.py`（34 条 pilot 用例）+ `test_tui_app.py`（23 条）
- 截图：<http://127.0.0.1:8766/docs/nini/tui/keymap.png>（真实 service + 命令面板打开状态）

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

- `ctrl+p`（别名 `ctrl+k`）/ 输入 `/` 打开；模糊过滤 ID + 描述 + 键位。
- **列出全部 action（含未绑定项）**，每行显示 `keymap.display(action.id)` 解析后的键位——leader 展开成
  `ctrl+x n`；未绑定的显示 `(未绑定)`。选中后走同一个 `dispatch()`，与快捷键完全等价。
- 同时保留 `/new` `/sessions` `/files` `/mcp` `/model` `/import` `/quit` 斜杠命令。
- 弹窗键位：`up/ctrl+p`、`down/ctrl+n`、`enter`、`escape`，全部来自 `keymap` 的 `dialog` scope。

---

## 5. 与 opencode 的差异清单

### 已对齐（做完了）

| 能力 | 说明 |
| --- | --- |
| action 表 + 可配置键位 | `[keybinds]` 覆盖 / 禁用，`[leader].timeout` |
| leader 状态机 | `ctrl+x` + 1500ms，超时、双击取消、未绑定提示 |
| 会话 | 新建 / 列表（可删，二次确认）/ 侧栏 / 中断 / 重命名 / 上下切换 / `<leader>1..9` 快切 |
| 输入 | enter 发送、四种换行、`ctrl+c` 清草稿、`$EDITOR` 往返写回、↑↓ 历史 |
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
| 重命名落库 | 服务端无 PATCH；`ctrl+r` 只改本地显示并在消息里说明 |
| 消息编辑 / 重新生成 / 删除 | 未实现 |
| 剪贴板图片 / 附件粘贴 | 未实现 |

---

## 6. 验证记录

```console
$ uv run pytest apps/nini-cli/tests/test_tui_keymap.py -q
34 passed
$ uv run pytest apps/nini-cli/tests/test_tui_app.py apps/nini-cli/tests/test_tui_store.py -q
35 passed
$ uv run ruff check apps/nini-cli
All checks passed!
```

全量 `uv run pytest apps/nini-cli -q` 在本机有 15 条 `test_provider_cmd.py` 失败：它们受当前用户
`~/.nini/providers.json`（并行 providers 任务刚生成）影响；用干净 HOME 复跑为
`275 passed`（仅 1 条 `test_import_cmd` 用例依赖真实 opencode 历史目录，同样与本改动无关）。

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
