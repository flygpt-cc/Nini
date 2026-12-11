# T440 项目选择器截图（2026-12-12）

## 复现

```bash
cd /Users/jerry/nini
uv run python apps/nini-cli/scripts/tui_projects_selector_screenshot.py
```

脚本用 Textual pilot 驱动真实 `NiniTUIApp`，协议替身按 `GET /api/projects` +
`GET /api/sessions` 的形状返回（4 个项目 / 5 条会话）。弹窗走的是与两个入口
完全相同的代码路径 `await app._run_project_command("")`：

- 键盘：`Ctrl+X` 后按 `p`（leader 组合键，与 `/project` 同一函数）；
- 命令：提示符输入 `/project` 回车。

> 键位说明：T440 起 `ctrl+x p` 是项目选择器，`ctrl+x s` 是置顶 / 取消置顶
> （`session.pin.toggle`），侧栏行内的 `p` 键仍可置顶。`docs/TUI.md` 键位表已同步。

三张图由脚本一次生成（SVG + PNG），文件都在本目录。

## 图片与判据对照

| 文件 | 主题 | 对应判据 |
| --- | --- | --- |
| `projects-picker-dark.png` / `.svg` | 深色（`NINI_THEME=dark`） | 判据 1（选择器打开）、判据 2（`nini (12)` / `nini-web (4)` / `testwow (7)` / `fresh (0)`，名称 + 条目数）、判据 5（深色 token） |
| `projects-picker-light.png` / `.svg` | 浅色（`NINI_THEME=light`） | 判据 5（同一弹窗换纸面色：`$nini-overlay` = `#FFFFFF`、`$nini-ink` = `#F4F4F0`、`$nini-brand` = `#4B4BE0`，未硬编码颜色） |
| `projects-empty-dark.png` / `.svg` | 深色，项目列表为空 | 判据 4（`还没有项目 · 最近使用：workstation · testwow · nini-web`，不是空白面板；「最近」来自已加载会话的 `cwd` basename，与侧栏 badge 同口径） |

`projects-picker-light.png` 里的蓝紫色边框 / 标题来自 `$nini-brand`（light 调色板
`#4B4BE0`），列表底是 `$nini-overlay`（`#FFFFFF`）；深色对应 `#5AA2FF` / `#12121A`。
两张图的 fill 统计可直接核对：

```bash
grep -o 'fill="#[0-9a-f]*"' apps/nini-cli/screenshots/tui-20261212-t440/projects-picker-dark.svg  | sort | uniq -c | sort -rn | head
grep -o 'fill="#[0-9a-f]*"' apps/nini-cli/screenshots/tui-20261212-t440/projects-picker-light.svg | sort | uniq -c | sort -rn | head
```

## 自动测试对应

`apps/nini-cli/tests/test_tui_project_picker.py`（10 条）逐条覆盖：

- 两个入口：`test_ctrl_x_p_opens_the_project_picker` / `test_slash_project_opens_the_same_picker`
- 名称 + 具体条目数：`test_every_row_shows_the_name_and_the_service_count`（断言 `(3)` / `(1)`）
- `Enter` 切换且下一页带 `project=`：`test_enter_switches_the_project_and_scopes_the_next_page`
- 空项目引导：`test_no_projects_shows_the_recent_projects_hint` 等 3 条
- 深浅主题：`test_picker_paints_with_the_active_palette[dark|light]`
