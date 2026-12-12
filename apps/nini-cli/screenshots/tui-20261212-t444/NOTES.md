# T444 — 会话切换器：全部项目 + 范围提示 + 跨项目选中

日期 2026-12-12。代码：`apps/nini-cli/nini_cli/tui/app.py`（`_open_sessions` /
`_load_picker_page` / `_page_sessions(all_projects=)` / `_align_project_for`）、
`apps/nini-cli/nini_cli/tui/widgets.py`（`SessionsScreen` 范围行 + `initial_fetch`
+ `SessionChoice.cwd`）、`apps/nini-cli/nini_cli/i18n.py`（`tui.sessions.scope.*`）。

截图由真实 `NiniTUIApp` + Textual pilot 导出（`export_screenshot`）；SVG 是原始产物，
PNG 由 `qlmanage` 预览转换。

## 怎么复现

```bash
cd /Users/jerry/nini
uv run python apps/nini-cli/scripts/tui_picker_scope_screenshot.py
```

脚本用自带的项目感知协议替身（`GET /api/projects`、`GET /api/sessions?project=`、
`GET /api/sessions/{id}/snapshot`），不需要后端。窗口 110×34，语言 zh，主题 dark。
脚本内自带两条硬断言，截图前就会失败，不会产出「看起来对」的假图：

```python
assert fake.calls[-1]["project"] is None          # 切换器首页不含 project=
assert app.project_filter_id() == "0b12cd340000"  # 选中后项目上下文已对齐
```

## 每张图看什么

| 文件 | 场景 | 判据 |
| --- | --- | --- |
| `picker-all-projects.svg/.png` | 侧栏被 `/project nini-6a44f17c` 筛选时打开 `<leader>l` | ① 状态行是 `项目: nini-6a44f17c`（侧栏范围没变）；② 切换器标题行右侧是 `全部项目 · 侧栏仍按项目筛选: nini-6a44f17c`；③ 列表里同时出现 `nini` / `web` / `src` 三个项目的行（跨项目可见），按天分组（今天 / 昨天 / 2026-12-10） |
| `picker-picked-project.svg/.png` | 选中「web」项目的 `Web 队列与插队` 之后 | ④ 状态行变成 `项目: web-0b12cd34`、工作区 `/Users/example/web`；⑤ 侧栏「当前项目 /Users/example/web」下只剩 web 的会话且高亮新会话；⑥ 转写区是这个会话的真实内容（不是空转写），系统行依次是「已筛选项目：nini-6a44f17c」「已筛选项目：web-0b12cd34」 |

## 备注

* 图 ② 里 `systemsystem` 的重复标签是**既有**渲染问题（`render.py:471-479` 先
  `header.append(" system")` 再 `append(label)`，`label == "system"`），与 T444 无关，
  本轮按「最小改动」未动。
* 切换器的分页游标只属于「全部项目」这一个 scope：`_load_session_page`（侧栏，带
  `project=`）与 `_load_picker_page`（切换器，不带）互不调用，测试
  `test_picker_spans_every_project_when_one_is_filtered` 钉住了两条请求序列。
* 侧栏翻页不受影响：`store.sessions_cursor` / `sessions_has_more` 仍由过滤后的页维护，
  切换器占用的是另一条请求路径。
