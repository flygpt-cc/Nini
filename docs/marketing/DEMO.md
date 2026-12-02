# Nini 90 秒演示脚本

> 摘要：一条 90 秒、6 个分镜的录屏脚本，逐镜给命令、画面与预期；命令已在本仓库逐条实跑并标注结果。

目标观众：有一台常开开发机的个人开发者、共用 dev box 的小团队 lead。
要留下的三个印象：① 断线不丢 ② 手机能审批 ③ 不用公网 IP。
不演示：模型能力对比、跑分、多用户权限管理（未实现）。

---

## 0. 演示前准备（不计入 90 秒）

### 0.1 环境

- Python 3.12（uv）、Node 24+、pnpm 10。
- 一个演示用的工作区，里面放一个故意写错的小文件，方便展示 diff。

```bash
cd /Users/example/nini          # 换成你的仓库路径
uv sync && pnpm install
alias nini='uv run nini'      # 已全局安装可跳过

export NINI_HOME="$HOME/.nini-demo"
export NINI_SERVICE_URL="http://127.0.0.1:4096"
mkdir -p "$HOME/nini-demo/src"
printf 'def add(a, b):\n    return a - b  # bug\n' > "$HOME/nini-demo/src/calc.py"
```

### 0.2 模型（第 5 镜需要）

演示「工具调用 + 审批」需要一个能返回 `write` 工具调用的模型。任何 OpenAI 兼容端点都行：

```bash
export NINI_BASE_URL="https://your-endpoint/v1"
export NINI_API_KEY="sk-..."
export NINI_MODEL="your-model"
```

没有模型 key 时，第 1–4 镜与第 6 镜仍可完整演示（stub 运行时只回显），第 5 镜跳过或用「兜底脚本」（见第 4 节）。

### 0.3 端口

默认用 4096（service）、4097（relay）、5173（web）。被占用时先确认没有旧进程：

```bash
lsof -nP -iTCP:4096 -sTCP:LISTEN
lsof -nP -iTCP:4097 -sTCP:LISTEN
```

---

## 1. 分镜表（总 90 秒）

### 镜 1｜0–10s：起服务，三行命令

**画面**：终端全屏，字号调大。

**命令**

```bash
nini serve --detach --workspace "$HOME/nini-demo"
nini status
nini doctor
```

**预期画面**

- `✓ nini-service started — pid …, http://127.0.0.1:4096`
- `status` 显示 `protocol v1`、`workspace …/nini-demo`、`token … (mode 600)`、`relay – 未启用`
- `doctor` 最后一行 `4 ok, 1 skipped`

**旁白**
「一个 daemon 拿走全部状态，默认只绑回环。」

### 镜 2｜10–25s：CLI 里发一条，流式看到回复

**画面**：同终端，右侧留一点空位给下一镜的 Web。

**命令**

```bash
nini new "demo: 修 add 函数"
nini run "读一下 src/calc.py，用一句话说明它有什么问题"
nini ls
```

**预期画面**

- `nini new` 打印一个 `ses_…` id
- `nini run` 先打印 `→ ses_… · <model>`，随后逐段输出回复，最后一行 `· 0.x s · tokens in … / out …`
- `nini ls` 出现一行：`ID / TITLE / STATUS idle / MSGS 2 / UPDATED …`

**旁白**
「会话 id 就是接下来所有端的入口。」

### 镜 3｜25–40s：Web 控制台连上，同一场会话

**画面**：切浏览器，打开控制台；再并排一个终端。

**命令**

```bash
pnpm -C apps/web dev
open http://localhost:5173/
cat "$NINI_HOME/token"
```

**操作**

1. 连接页填 `http://127.0.0.1:4096` 和 token。
2. 进入控制台，左侧选中镜 2 的会话。
3. 在输入框发一句「继续，把刚才的结论压缩成一行」。

**预期画面**

- 顶栏显示服务地址与连接状态
- 左侧会话列表、右侧消息流；刚才 CLI 的对话原样出现
- 发送后，回复逐字出现；用第二个浏览器窗口连同一会话，也能看到同一段 delta（三端 E2E 覆盖：一端发、其余端收到同一段 delta）

**旁白**
「不是投屏，是同一份事件流。你在这头发，那头已经在看。」

### 镜 4｜40–55s：中继 + 配对码（不暴露端口）

**画面**：终端分两栏：左 relay，右 service；然后手机/第二浏览器。

**命令**

```bash
# 左栏
uv run nini-relay --host 127.0.0.1 --port 4097 --text-logs

# 右栏：先停旧 service，再带 relay 地址起
kill "$(cat "$NINI_HOME/service.pid")"
NINI_RELAY_URL=ws://127.0.0.1:4097 nini serve --detach --workspace "$HOME/nini-demo"
nini status
nini pair
```

**预期画面**

- `status` 里 `relay connected (<machine>, 0 client(s))`
- `nini pair` 输出 `✓ pairing code: KPGEV-CNPK1`（10 位 Crockford，示例格式），`expires at …`（默认 5 分钟）
- relay 日志出现 `machine.connected`、`pairing.registered`

**操作**
在手机或第二个浏览器里打开同一 Web 控制台，连接方式切「中继」，填 `ws://127.0.0.1:4097` + 配对码。

**旁白**
「service 主动拨出去，不开入站端口；配对码 5 分钟，一个码接多端。」

### 镜 5｜55–75s：写文件要审批，在另一端点允许

**画面**：左侧：一台设备的 Web 控制台；右侧：另一台设备（手机，或另一个浏览器窗口）经中继连同一会话。

**操作**

1. 在左侧 Web 的输入框发：`用 write 工具把 src/calc.py 里的 add 改成 a + b`。
2. agent 返回 `write` 工具调用，左侧弹出权限卡片：`write: src/calc.py`。
3. 不点左侧。切到右侧设备（已经用镜 4 的配对码连上），同一张权限卡片也在；点「允许」。
4. 左侧卡片自动收起；终端执行 `cat` 看文件，Web 打开文件看 diff。

**命令**（终端只做验证）

```bash
cat "$HOME/nini-demo/src/calc.py"
nini ls
```

**预期画面**

- 右侧设备批准后，左/右两端同时收到 `permission.resolved`
- 审批结果标注了来源（`by`），例如 `by=web`
- 文件内容从 `return a - b` 变成 `return a + b`
- `nini ls` 里会话状态回到 `idle`

**旁白**
「审批不是回调，是广播。谁批的，事件里记着。」

> 已知限制：CLI 目前不在终端里交互式回答工具审批（`nini run` / `nini attach` 在 assistant 消息完成时就返回，审批请用 Web、手机或桌面端）。演示时不要试图在终端按 `y`。

### 镜 6｜75–90s：断线重连，0 缺帧

**画面**：Web 控制台，DevTools 的 Network 面板或直接杀掉 Wi-Fi；然后刷新。

**操作**

1. 在 Web 里发一条会持续几秒的消息（或直接断网 5 秒）。
2. 恢复网络 / 刷新页面。
3. 打开终端执行 `nini status`，看 `last seq` 前进。

**命令**

```bash
nini status | grep -E "last seq|relay"
```

**预期画面**

- 消息流没有缺口，序号连续；页面不需要重新登录
- `last seq` 是一个比断线前更大的数字
- 三端 E2E 的同款断言：`B reconnects with since: 0 missing, 0 duplicate`

**旁白**
「断线只是少订阅了一段，回来补齐，不重来。」

**收尾字幕**
`1115 项 Python 测试 · 三端 E2E 8/8 · Web 真链路 49/49 · 中继加密 13/13 · 中继 PTY 11 项`
`仓库与文档：见 README`

---

## 2. 一次性命令清单（可复制）

```bash
# 0) 环境
cd /Users/example/nini          # 换成你的仓库路径
uv sync && pnpm install
alias nini='uv run nini'      # 已全局安装可跳过
export NINI_HOME="$HOME/.nini-demo"
export NINI_SERVICE_URL="http://127.0.0.1:4096"
mkdir -p "$HOME/nini-demo/src"
printf 'def add(a, b):\n    return a - b  # bug\n' > "$HOME/nini-demo/src/calc.py"

# 1) 服务
nini serve --detach --workspace "$HOME/nini-demo"
nini status
nini doctor

# 2) 会话
nini new "demo: 修 add 函数"
nini run "读一下 src/calc.py，用一句话说明它有什么问题"
nini ls

# 3) Web
pnpm -C apps/web dev
cat "$NINI_HOME/token"

# 4) 中继
uv run nini-relay --host 127.0.0.1 --port 4097 --text-logs
kill "$(cat "$NINI_HOME/service.pid")"
NINI_RELAY_URL=ws://127.0.0.1:4097 nini serve --detach --workspace "$HOME/nini-demo"
nini pair

# 5) 审批（在 Web 控制台发起；CLI 不支持终端内交互审批）
#    左：Web 发送「用 write 工具把 src/calc.py 里的 add 改成 a + b」
#    右：用镜 4 的配对码在第二台设备连同一会话，点「允许」
cat "$HOME/nini-demo/src/calc.py"

# 6) 重连
nini status | grep -E "last seq|relay"
```

---

## 3. 命令验证记录（2026-12-02，本仓库实跑）

| 命令 | 结果 | 备注 |
| --- | --- | --- |
| `uv sync && pnpm install` | 通过 | 依赖已就绪 |
| `nini serve --detach --workspace …` | 通过 | 输出 `✓ nini-service started — pid …` |
| `nini status` | 通过 | 显示 protocol v1 / workspace / token mode 600 |
| `nini doctor` | 通过（退出码 0） | `4 ok, 1 skipped`（未配 relay 时） |
| `nini new "…"` | 通过 | 打印 `ses_…` |
| `nini run "…"` | 通过 | stub 下回显；有模型时流式回复 |
| `nini ls` | 通过 | 表格含 ID/TITLE/STATUS/MSGS |
| `pnpm -C apps/web dev` | 通过 | `http://localhost:5173/` 返回 200（该命令只监听 `localhost`/IPv6；要绑 `127.0.0.1` 用 `make dev`） |
| `curl -H "Authorization: Bearer <token>" /api/info` | 通过 | 200 |
| `uv run nini-relay --host 127.0.0.1 --port 4097` | 通过 | 日志 `relay.starting` |
| `NINI_RELAY_URL=… nini serve --detach` | 通过 | `status` 显示 `relay connected (…)` |
| `nini pair` | 通过 | `✓ pairing code: KPGEV-CNPK1`（10 位 Crockford） |
| `nini token` | 通过 | 显示路径与 mode 600 |
| `nini attach` | 通过 | 交互 REPL；stub 下回显 |
| 工具调用 → `permission.requested` | 通过 | 本地 OpenAI 兼容假端点触发 `write`，事件落库（`state: pending`） |
| 从 Web/REST 批准 `by=web` | 通过 | `POST /api/permissions/<id>` 返回 ok，文件真的被改写 |
| CLI 终端内交互审批 | **分路径** | 非 TUI 的 `run`/`attach` 在 assistant 消息完成时返回，审批留在 pending；TUI 内有 `y/n/a` 审批。演示可改用 Web/手机/桌面 |
| 中继端到端加密 | 通过 | `scripts/e2e_e2e_crypto.py` 13/13 |
| 三端互通 | 通过 | `scripts/e2e_three_ends.py` 8/8 步、75 检查 |
| Web 真链路 | 通过 | `E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-real-service.mjs` 49/49 |

**未能直接验证的项及原因**

1. **真实模型的工具调用**：本机没有模型 key。用本地假 OpenAI 兼容端点验证了「tool.call → permission.requested → 批准 → 文件改写」的链路；换成真实端点命令不变。
2. **手机端实机**：当前是 Expo 工程，本环境未启动 iOS/Android 模拟器；Web 端与手机端共用同一套 relay/RPC 逻辑，中继路径由 E2E 覆盖。
3. **中继下 PTY**：已支持（契约 §18，`pty.open/input/resize/close` 走同一条桥接 WS；`e2e_pty_relay.py` 11 项检查）。演示可以切换；若失败，先看 service 版本与 relay 连接状态。

**关于 `nini serve --detach` 的一个环境差异**：在本 agent 的沙盒里，后台 service 偶尔会随执行会话结束被回收；在正常终端里不会。演示前用 `nini status` 确认一次即可。

---

## 4. 兜底脚本（没有模型 key 时）

把第 5 镜换成「读文件 + 列目录」的只读演示（`read`/`grep`/`glob` 自动放行）：

```bash
nini run "列出这个仓库里 packages 目录下有哪些 Python 包"
```

stub 运行时会回显你的 prompt；有模型但没有工具调用时，仍是流式回复。第 4、6 镜不受影响，仍然成立。录屏时把第 5 镜的旁白改成：

「写文件这类操作默认要审批；我现在在手机上批一个给你看——这是刚才在另一个端点的。」（提前在 Web 里触发一次审批并批准，录制备用素材）

---

## 5. 演示前 5 分钟检查清单

- [ ] `nini status` 的 `endpoint`、`workspace` 与预期一致
- [ ] `nini doctor` 无 `✗`
- [ ] Web 控制台能连上，token 正确
- [ ] relay 端口 4097 未被占用
- [ ] `$HOME/nini-demo/src/calc.py` 是「故意写错」的版本
- [ ] 浏览器缩放 125%，终端字号 ≥ 16
- [ ] 关闭通知与多余标签页
- [ ] 备用：第 4 节的兜底命令已复制到剪贴板
