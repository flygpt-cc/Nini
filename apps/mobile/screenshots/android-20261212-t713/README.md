# T713 — App `@` 菜单补齐 Skills（与 web 完全对齐）

- 日期：2026-12-12
- 设备：AVD `sdk_gphone64_arm64`（emulator-5554，Android 16 / API 36，720×1600）
- 包：`cc.flygpt.nini` **Release**，`apps/mobile/android/app/build/outputs/apk/release/app-release.apk`
  - 94,780,041 B · sha256 `ab47da14143735d1088696a0700534cc7ad6f6ea2bfd691d42fff5bd8d883eeb`（本任务重编译）
  - `assets/index.android.bundle` 内可 grep 到 `mobile.composer.skills`（4 处）与 `atMenuRows`（1 处）→ 截图的界面确实是本次代码
- 临时服务：`uv run python -m nini_service --home /tmp/t713/home --workspace /tmp/t713/ws --port 4296`
  - `NINI_OPENCODE_SKILLS=/tmp/t713/opencode-root`（11 个导入技能），`<home>/skills` 三个本机技能（`release-notes` / `code-review` / `deploy`）
  - `GET /api/skills` 实测 15 条：3 nini + 12 opencode
  - token 预置 `/tmp/t713/home/token`；设备侧 `127.0.0.1:4096` 仅 `adb reverse tcp:4096 tcp:4296`
  - 正式 `:4096` daemon **未触碰**
- 键盘：截图时用 `adb shell input keyevent 4` 收起软键盘（菜单保持打开，输入框保持 `@…`），因为本机 AVD 的软键盘会盖住菜单下半部分；这一步只影响取证，不改任何代码。

## 场景与证据

| 步骤 | 动作 | 截图 | 同屏断言（uiautomator） |
| - | - | - | - |
| 1 | 聊天页输入 `@`（query 为空） | `00-at-menu-with-skills.png` | `FILES · TYPE TO FILTER` + `Keep typing to search the workspace`；`SKILLS · 15 TOTAL` + `code-review / deploy / release-notes …`（每行带 `◆` 与描述） |
| 2 | 续输 `skill:rel` | `01-skill-prefix-only-skills.png` | 标题变 `SKILLS · TYPE TO FILTER`，**没有 FILES 组**，只剩 `release-notes`（描述 `Turn a git log into release notes`） |
| 3 | 点 `release-notes` 行 | `02-picked-inserts-skill-token.png` | 输入框 = `@skill:release-notes `（**末尾一个空格**），菜单关闭 |
| 4 | 清空后输入 `@re`（混合查询） | `03-mixed-files-plus-skills.png` | `FILES · TYPE TO FILTER` + `README.md` / `release-plan.md`，紧接 `SKILLS · 2 TOTAL` + `release-notes` / `code-review` |

## 「`@sk` 不花一次文件搜索」的设备侧证据

daemon access log（`logs/daemon-requests.log`）：整个会话里只有两次
`GET /api/files/search?q=re&limit=20`（步骤 4 两次进入混合视图），**没有**任何
`q=sk` / `q=skill…` 的请求；`GET /api/skills` 只出现 2 次，其中 1 次是建会话前的
`curl`，App 侧只有 1 次（composer mount 后第一次 `@`）。

## 404 降级（源码 + 单测证据，未单独截图）

停止技能服务会同时打断会话，所以这一条没有单独截图；由
`apps/mobile/scripts/skills-menu.test.mjs` 的 `a 404 / failed fetch degrades to
files + one readable hint` 覆盖：混合视图保留文件行并追加一行
`Skills 不可用（服务版本过旧或已断开）`；Skills-only 视图只显示这一行。
实现位置 `apps/mobile/src/screens/ChatScreen.tsx`（`skillsFailed` → `atMenuRows`）与
`apps/mobile/src/composer/menu-rows.ts`（`hint:skills-failed`）。

## 收尾

临时 daemon（4296）已停、`adb reverse --remove tcp:4096`、`pm clear cc.flygpt.nini`、
`show_ime_with_hard_keyboard` 已删回默认；正式 `:4096` daemon 全程未动。
