# computer-use（macOS 屏幕与输入控制）

> 状态：可用（MCP server 形态）· 版本 0.1.0 · 代码 `apps/nini-computer-use/`
> 相关决策：[ADR-0003 桌面端与 CLI 功能对等](adr/0003-desktop-cli-parity.md)

## 1. 定位：为什么是一个 MCP server

ADR-0003 规定「computer-use 这类原生能力实现为 **MCP server / agent 工具**，而不是桌面端私有 API」。
因此本能力不挂在桌面端、也不挂在 service 里，而是一个独立的 stdio MCP server：

```
nini CLI ─┐
web 控制台 ─┼─► ~/.nini/mcp.json ─► [nini-computer-use (MCP, stdio)] ─► nini-cu (Swift) ─► macOS
桌面端     ─┘                         校验/权限/审计/策略              CGEvent / screencapture
远端会话   ─┘
```

好处是能力只有一份：CLI 会话、桌面会话、远程会话拿到的是同一批工具（`mcp__computer-use__*`），
桌面端只能做「体验增强」（预览窗口），不能做「唯一入口」。

| 层 | 文件 | 职责 |
| --- | --- | --- |
| MCP 传输 | `nini_computer_use/server.py` | 一行一个 JSON-RPC 2.0，`initialize` / `tools/list` / `tools/call`，错误码 |
| 工具与策略 | `nini_computer_use/tools.py` | 校验 → 权限 → 安全护栏 → helper → 审计 → MCP 结果 |
| 参数校验 | `nini_computer_use/validate.py` | 坐标/区域/文本/按键组合的类型与上下界，绝不静默转换 |
| 权限 | `nini_computer_use/permissions.py` | TCC 探测（辅助功能 / 屏幕录制），`permission_denied` + deeplink |
| 安全 | `nini_computer_use/safety.py` | 受保护 app 与禁止快捷键 |
| 审计 | `nini_computer_use/audit.py` | `audit.jsonl`（0600），每次调用一条 |
| 原生 helper | `native/main.swift` → `~/.nini/computer-use/bin/nini-cu` | 只有需要真机能力的事：CGEvent 注入、CGWindowList、`screencapture` |

Python 侧不依赖任何第三方包（标准库 + `swiftc`），与仓库其余部分保持一致的可审计性。

## 2. 工具清单

| 工具 | 参数 | 权限 | 只读 | 说明 |
| --- | --- | --- | --- | --- |
| `screenshot` | `display?=0`, `region?={x,y,w,h}`, 或 `window?`（id 来自 `list_windows`） | 屏幕录制 | ✅ | 返回 MCP `image/png`（base64），每次写 `~/.nini/computer-use/shots/<stamp>-<rand>.png` 并刷新 `last.png` 指针；超过 5 MiB 自动降采样（`downscaled:true`）。`window` 与 `display`/`region` 互斥 |
| `list_windows` | — | 屏幕录制（标题） | ✅ | 可见窗口：id / app / title / bounds / pid，前台 app 排第一 |
| `mouse_move` | `x`, `y` | 辅助功能 | — | 绝对屏幕坐标（point），返回实际落点 |
| `click` | `x`, `y` **或** `ref`（来自 `read_ui`）, `button?=left\|right` | 辅助功能 | ❌ | 单击；`ref` 自动取元素中心；受保护 app 拒绝 |
| `double_click` | `x`, `y` **或** `ref`, `button?` | 辅助功能 | ❌ | 双击（`clickState=2`） |
| `drag` | `from{x,y}`, `to{x,y}`, `button?`, `duration_ms?=250` | 辅助功能 | ❌ | 按下 → 插值移动 → 抬起 |
| `type_text` | `text`（≤4000 字符） | 辅助功能 | ❌ | 纯 ASCII 走 unicode 键盘事件；含中文等走「剪贴板 + Cmd+V」并还原文本剪贴板 |
| `key` | `combo`（`cmd+shift+4` / `enter` / `esc`） | 辅助功能 | ❌ | 修饰键：`cmd` `ctrl` `alt/option` `shift` `fn` |
| `scroll` | `dx?`, `dy?` | 辅助功能 | ❌ | 像素单位滚动，`dy>0` 内容上移；请求串行处理，慢调用会排队 |
| `read_ui` | `app?` 或 `pid?`（默认前台 app）, `max_nodes?=200`, `max_depth?=8`, `include_offscreen?` | 辅助功能 | ✅ | AX 树扁平列表：每节点 `ref`（`<pid>:<path>`）/ role / title / value / bounds / actions / enabled |
| `ax_action` | `ref`, `action?=press\|confirm\|show_menu\|cancel\|raise\|focus` | 辅助功能 | ❌ | 对 `read_ui` 的 `ref` 执行 AX 动作；受保护 app 拒绝 |
| `window_action` | `action=focus\|minimize\|restore`, `window?`（id）或 `app?` | 辅助功能 | ❌ | 单个窗口置前 / 最小化 / 恢复；受保护 app 拒绝 |
| `ocr` | `display?=0` 或 `window?`, `region?`, `languages?=["zh-Hans","en-US"]` | 屏幕录制 | ✅ | macOS Vision OCR：每行 `text` / `confidence` / `bounds`（屏幕 point），上限 60s |
| `clipboard_get` | — | — | ✅ | 通用剪贴板文本（最多 100000 字符，超出标 `truncated`）+ `types` / `has_image` |
| `clipboard_set` | `text`（≤100000 字符） | — | ❌ | 覆盖剪贴板文本（非文本内容被清空） |
| `wait` | `for?=sleep\|frontmost\|window\|element`, `ms?`, `app?`, `text?`, `role?`, `timeout_ms?=5000`, `interval_ms?=200` | 视条件（frontmost 无需权限，window 需屏幕录制，element 需辅助功能） | ✅ | 轮询到条件满足或超时；返回 `satisfied` / `attempts` / `waited_ms`，**超时不算错误**（模型自行决定重试或放弃） |
| `act` | `steps=[{tool, args?}]`（≤20 步） | 各步各自校验 | ❌ | 一次请求里顺序执行多步（如 click → type_text → key）；遇错即停，结果带 `failed:{index,tool,error}`；`act` 自身与 `screenshot` 不可入列 |

共 **17 个**工具（原始需求把 `click` / `double_click` 记作一条，实际拆成两个名字，便于模型直选）。
其中 P1-5 新增 8 个：`read_ui` `ax_action` `window_action` `ocr` `clipboard_get` `clipboard_set` `wait` `act`，
并给 `screenshot` 加了 `window`、给 `click` / `double_click` 加了 `ref` 寻址。
每个工具都带 `annotations`（`readOnlyHint` / `destructiveHint`），连接器市场据此给「只读工具自动放行」。

结果形状：

- 成功：`content`（`text` 为 JSON 摘要；`screenshot` 额外带 `image`）+ `structuredContent` + `isError:false`
- 运行时失败（权限 / 危险目标 / helper 故障）：`isError:true`，`structuredContent.error = {code, message, hint?, deeplinks?, data?}`
- 参数错误：JSON-RPC `-32602`，`error.data.code = "bad_arguments"`（模型可以带着提示重试）

## 3. 启用

### 3.1 `~/.nini/mcp.json`

```json
{"mcpServers":{"computer-use":{"command":"uv","args":["run","nini-computer-use"]}}}
```

在仓库内 `uv sync` 一次即可（`nini-computer-use` 已是 uv workspace 成员，`uv run nini-computer-use` 就是入口）。

> ⚠️ `uv run` 需要一个「当前目录在项目内」的上下文。多数 MCP 宿主（含 nini-service）以自身 cwd 启动子进程，
> 若宿主的 cwd 不在仓库里，上面这条会 `Failed to spawn`。两种稳妥写法（均已实测）：
>
> ```json
> {"mcpServers":{"computer-use":{
>   "command":"uv","args":["run","nini-computer-use"],"cwd":"/path/to/nini"}}}
> ```
>
> 或者直接用仓库虚拟环境里的入口：`{"command":"/path/to/nini/.venv/bin/nini-computer-use"}`。

### 3.2 用 CLI 注册（与连接器市场写入同一份文件）

```bash
nini mcp add computer-use --command uv --args="run,nini-computer-use"
nini mcp test computer-use          # start → tools/list → stop，打印耗时
nini mcp tools computer-use         # 应列出 17 个工具
```

### 3.3 自检

```bash
uv run nini-computer-use --doctor   # 人类可读：helper 路径、两项权限、deeplink
uv run nini-computer-use --info     # 机器可读 JSON：权限、工具、最近 5 条审计
```

`--doctor` 在缺权限时退出码为 1，可直接进脚本。

### 3.4 环境变量

| 变量 | 作用 |
| --- | --- |
| `NINI_HOME` | 状态根（默认 `~/.nini`），测试与多实例隔离用 |
| `NINI_CU_DIR` | 只覆盖 `computer-use` 状态目录 |
| `NINI_CU_HELPER` | 指定 helper 可执行文件（测试用假 helper；设了就不编译） |
| `NINI_CU_SWIFT_SRC` / `NINI_CU_SWIFTC` | 指定 Swift 源码 / 编译器 |
| `NINI_CU_SKIP_PERMISSION_PRECHECK=1` | 把权限探测降级为提示，让 OS 自己决定（见 §5.4） |
| `NINI_CU_ALLOW_PROTECTED_APPS=1` | 关闭受保护 app 拦截（默认不设） |

## 4. 权限申请（人工一次性）

本能力**只检测，不请求**权限：任何自动弹窗都会让 MCP server 在后台卡住，且用户常常看不到。
缺权限时 `tools/list` 照常返回（发现工具免费），`tools/call` 返回结构化 `permission_denied` 并带 deeplink。

### 4.1 辅助功能（Accessibility）——点击/输入必需

1. 运行 `uv run nini-computer-use --doctor`，复制输出的 deeplink：
   `x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`
2. 系统设置 → 隐私与安全性 → **辅助功能** → 打开托管本进程的 app 的开关
   （Terminal / iTerm2 / Nini 桌面端；**不是** `nini-cu` 自己）。
3. 完全退出并重开那个 app（TCC 在启动时判定，热更新不生效）。
4. 再次 `--doctor`，应显示 `Accessibility ... granted`。

### 4.2 屏幕录制（Screen Recording）——截图与窗口标题必需

1. deeplink：`x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture`
2. 系统设置 → 隐私与安全性 → **屏幕录制** → 打开同一个宿主 app。
3. 退出并重开宿主 app。
4. `--doctor` 显示 `Screen Recording ... granted`，再跑
   `uv run python apps/nini-computer-use/scripts/smoke.py` 验证真截图。

### 4.3 没有截图？这里如实说明

本能力**不能**在缺少屏幕录制权限的机器上截系统设置的图（包括它自己的权限页——这是个死循环）。
`docs/assets/computer-use/` 下应放两张人工截图（辅助功能面板、屏幕录制面板），
由第一次在有权限的机器上运行的同事补：`--doctor` 打印的 deeplink 打开后直接截图即可。
在此之前，本文档用命令行输出作为等价证据（见 §7）。

## 5. 安全模型

### 5.1 三层控制

| 层 | 机制 | 位置 |
| --- | --- | --- |
| 审批 | 每个工具默认需要用户批准（core 侧 `permission.py` 默认策略，本 server 不额外放行） | nini-core |
| 策略 | 受保护 app 拒绝 + 禁止快捷键 + 参数上下界 | `safety.py` / `validate.py` |
| 追溯 | 每次调用一条 NDJSON：时间、工具、参数摘要、ok/error、耗时 | `audit.py` |

### 5.2 受保护 app（默认拒绝前台动作）

`type_text` / `key` / `click` / `double_click` / `drag` / `scroll` 在落到下列之一时返回
`dangerous_target`，且**不会**调用 helper：

- `Keychain Access`（`com.apple.keychainaccess`）
- `System Settings` / `System Preferences`（`com.apple.systempreferences`）
- `SecurityAgent`

键盘工具（`type_text` / `key`）问的是**当前前台 app**；坐标工具（`click` / `double_click` / `drag` /
`scroll`）问的是**命中点下面的窗口**（helper `window_at`，`CGWindowListCopyWindowInfo` 自前向后
取第一个包含该点的窗口），因为一个藏在 Terminal 后面的系统设置窗口依然点得到。`drag` 的起点与
终点各查一次，`scroll` 查鼠标指针所在窗口；窗口列表读不到时回退到前台 app。

理由：能往系统设置里打字，就能给自己开权限；能往钥匙串里打字，就能读走密码。
`key` 保留逃生口（`cmd+tab`、`cmd+q`、`cmd+h`、`esc` 等），否则 agent 会被困在它不该碰的窗口里出不来。
这是**启发式**（按窗口 / 前台 app 的 app 名与 bundle id 判断），不是沙箱：改了名的同款 UI 会漏过。

### 5.3 审计日志

`~/.nini/computer-use/audit.jsonl`，目录 0700、文件 0600：

```json
{"ts":"2026-12-02T18:04:11.412Z","tool":"type_text","args":{"text":{"text":"你好…","chars":1200,"truncated":true}},"ok":true,"duration_ms":41}
```

- `text` 只留 200 字预览 + 真实长度，不把整段粘贴内容抄进日志；
- 成功、参数错误、权限拒绝、危险目标都会记录；
- 写日志失败只降级到 stderr，绝不让调用失败。

### 5.4 本地性

- 截图只写本地 `~/.nini/computer-use/shots/`（+ `last.png` 指针），**不上传任何远端**；MCP 结果里的 base64 只回到调用方（本机或用户自己的会话）；
- 不联网、不读环境里的密钥、不新增 brew 包；
- `NINI_CU_SKIP_PERMISSION_PRECHECK=1` 只跳过「预检」，OS 该丢的事件照样丢——它不是提权开关；
- 第一次运行会把 Swift 源码编译到 `~/.nini/computer-use/bin/nini-cu`（0755，约 70s），源码在仓库里，可自行审计。

## 6. 已知限制

| 限制 | 说明 / 绕法 |
| --- | --- |
| 锁屏 / 登录窗 | 屏幕锁定时 `screencapture` 返回 `could not create image from display`，CGEvent 被丢弃；先解锁 |
| TCC 归因 | 权限判给「宿主 app」（终端/Nini），不是 `nini-cu`；`--doctor` 的 `MISSING` 可能是宿主没授权 |
| Retina | 坐标是 **point**，截图是 **pixel**：2x 屏上 1000×700 point 的截图是 2000×1400。按 `structuredContent.scale` 换算 |
| 多显示器 | 副屏可能位于主屏左/上方，坐标为负；本实现允许 ±100000 的坐标。`display` 索引对应 `screencapture -D` |
| 剪贴板粘贴 | 中文走 `Cmd+V`，会临时占用文本剪贴板并在之后还原；剪贴板里原本是**图片**时无法还原（会被清空） |
| 输入法 | `type_text` 的 unicode 事件不经过输入法，中文建议走粘贴（本实现已自动选择） |
| 单条消息上限 | PNG base64 上限 5 MiB（core 客户端行缓冲 8 MiB）。5K 全屏可能超限 → 传 `region` |
| 首次调用延迟 | 首次需 `swiftc -O` 编译（本机实测 68s）；server 启动时后台预编译，通常赶在第一次调用前完成 |
| 权限探测误报 | 见 §5.4，必要时用 `NINI_CU_SKIP_PERMISSION_PRECHECK=1` 让 OS 决定 |
| 平台 | 仅 macOS。Linux（含 Wayland，输入注入模型完全不同）与 Windows 未实现 |
| 能力缺口 | 无 AX 设值（只能对元素做 press 等动作，不能在文本域里直接写值）、无按 `ref` 拖拽、无录屏、无双指手势（pinch/rotate）；OCR/AX 树/窗口聚焦最小化/剪贴板已由 `ocr` `read_ui` `window_action` `clipboard_get` `clipboard_set` 覆盖 |
| 安全边界 | 受保护 app 检查是启发式；`NINI_CU_ALLOW_PROTECTED_APPS=1` 可关闭 |

## 7. 测试与验收证据

```bash
uv run pytest apps/nini-computer-use -q      # 171 passed
uv run ruff check apps/nini-computer-use     # All checks passed
uv run python apps/nini-computer-use/scripts/smoke.py        # 真机
uv run python apps/nini-computer-use/scripts/agent_probe.py  # 用 core 的真实 MCP 客户端
```

测试策略：除 `scripts/smoke.py` 外，所有测试都用 `tests/fake_helper.py`（同样的 argv/JSON/退出码契约），
**不会**真的点击或输入到任何窗口；`conftest.py` 把 `NINI_HOME` 指向临时目录，不污染 `~/.nini`。

本机（已锁屏、两项权限均未授予）实测：

```
[PASS] build helper — {'path': '/Users/example/.nini/computer-use/bin/nini-cu', 'bytes': 147272, 'mode': '0o755'}
[PASS] permissions — {'accessibility': False, 'screen_recording': False}
[PASS] position — {'ok': True, 'x': 2169, 'y': 1161}
[PASS] frontmost — {'app': 'loginwindow', 'bundle': 'com.apple.loginwindow'}
[SKIP] screenshot — Screen Recording not granted for this host
[SKIP] mouse_move — Accessibility not granted for this host
[SKIP] key esc — Accessibility not granted for this host
[SKIP] list_windows — Screen Recording not granted for this host
```

授权后的成功路径由 `scripts/smoke.py` 覆盖（截图尺寸、移动后读回并复位、`esc` 空操作），
以及测试里用真实 PNG 走完整 `image/png` 链路（`tests/test_cu_tools.py`、`tests/test_cu_client_integration.py`）。

## 8. 排障

| 现象 | 先看 | 常见原因 |
| --- | --- | --- |
| `permission_denied` | `--doctor` | 宿主 app 未授权 / 授权后没重启宿主 |
| `helper_unavailable` | `--info` 的 `helper` 字段 | 没有 Xcode Command Line Tools（`xcode-select --install`），或 `NINI_CU_HELPER` 指向不存在的文件 |
| 截图是黑的 / `capture_failed` | `frontmost` | 锁屏、显示器休眠、被 MDM 限制 |
| `dangerous_target` | 审计日志 `code` | 前台是钥匙串/系统设置；先切走窗口（`cmd+tab`） |
| 模型说没看到工具 | `nini mcp tools computer-use` | `mcp.json` 没生效，或 service 没 reload（`nini mcp reload`） |
| 审计日志为空 | `--info` 的 `audit_path` | `NINI_HOME` 指到了别处 |

## 9. 桌面端接入现状

- **已完成**：能力以 MCP server 提供，桌面端连接器市场与 `nini mcp` 读同一份 `~/.nini/mcp.json`，
  因此桌面会话已经能用这批工具（`mcp__computer-use__*`），无需改 service。
- **已完成（T365）**：`apps/desktop` 的「屏幕预览」窗口（托盘 → 屏幕预览…，或
  `NINI_DESKTOP_OPEN_SCREEN=1`；`NINI_DESKTOP_SNAPSHOT_SCREEN=<png>` 可截图取证）。
  页面 `src-tauri/src/screen_ui.html` 经 `nini-shell://localhost/screen.html` 加载，
  只调用两个只读 IPC：`nini_desktop_screen_state`（stat `~/.nini/computer-use/last.png`：
  exists/bytes/modified_ms）与 `nini_desktop_screen_image`（限 32 MiB、校验 PNG 签名后
  返回 base64）；不接收路径、不上传、不推流。每秒轮询，**暂停**按钮 `clearInterval`
  停止轮询、继续恢复；数据源仍是本地 `last.png`（可用 `NINI_CU_DIR` / `NINI_HOME` 覆盖）。
  静态契约测试：`node apps/desktop/scripts/screen-preview.test.mjs`。

### 后续（建议的下一步）

1. 补 `docs/CLI.md` 的能力矩阵里 `computer-use` 一行的桌面态说明（已由本项完成代码侧）。
2. 补 `docs/assets/computer-use/` 的两张权限页面截图（需有权限的机器）。
