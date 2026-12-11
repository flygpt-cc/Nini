# T706 R2 — 手机在 **relay** 下登记项目（`canAddProject` 只看 `workspaces` 位）

- 日期：2026-12-12
- 设备：AVD `sdk_gphone64_arm64`（emulator-5554，Android 16 / API 36，720×1600）
- 包：`cc.flygpt.nini` **Release**，`apps/mobile/android/app/build/outputs/apk/release/app-release.apk`
  - sha256 `6531d6c941a3687206f450df729170aa87e02b4492d6efbcc4c2a49307f0c66d`
  - 最终 UI 代码编译（含 `ChatScreen` 的 deps 清理）。`logs/bundle-strings.log` 是 Hermes 字符串表证据：
    新 key `mobile.projects.add.unsupported` 中英各 1 条、旧 `localOnly` 文案仍在、`REMOTE_MODES` 0 次
- 通道：**relay**（Details 里 `Transport · Relay · WS RPC`），不是直连 —— 这正是本任务要证明的场景
- 临时服务（两个进程都只在本机；正式 `:4096` daemon 未触碰）：
  ```bash
  # 1) relay
  uv run python -m nini_relay --host 127.0.0.1 --port 47163 --text-logs
  # 2) daemon：接在 relay 上（E2E 默认开），临时 home / workspace
  NINI_RELAY_URL=ws://127.0.0.1:47163 NINI_MACHINE_ID=t706r2-mac \
    uv run python -m nini_service --host 127.0.0.1 --port 49163 \
    --home /tmp/t706-r2/home --workspace /tmp/t706-r2/ws --no-watch
  # 3) 配对码（10 位）
  curl -s -X POST -H "Authorization: Bearer $(cat /tmp/t706-r2/home/token)" \
       -H 'content-type: application/json' -d '{}' http://127.0.0.1:49163/api/relay/pair
  # 4) 设备侧只把 **relay 端口** 反代过来；daemon 的 49163 不反代
  adb reverse tcp:47163 tcp:47163      # adb reverse --list 只有这一条
  ```

## 为什么是「真的走了 RPC」

1. 设备只反代了 relay 端口（`adb reverse --list` → `tcp:47163`），daemon 的 `49163` 设备根本连不到；
   App 在 relay 模式下没有可用的 HTTP base URL，所有 REST 都走 `transport.request` → WS `rpc` 帧。
2. 整个会话 daemon 日志里 **`POST /api/workspaces` 的 HTTP 访问行 = 0**（`logs/daemon-relay-session.log`），
   而 `GET /api/workspaces` 我自己 curl 的那两次**有**访问行 —— 访问日志是开的，所以「没有 POST 行」是有意义的。
3. 三条 root 都是按截图时刻落库的（`logs/workspaces-and-projects-after.json`）：
   `19:49:23Z` / `19:53:36Z` / `19:54:03Z` ↔ 截图 3:49 / 3:53 / 3:54。

## 场景与证据

| # | 动作 | 截图 | 同屏可见 |
| - | - | - | - |
| 00 | relay 下打开「项目筛选」面板 | `00-relay-filter-sheet-add-entry.png` | 顶部 `Online · Relay`；面板里两个已登记项目 + 最后一行 **`+ New project…`**（T706 R1 之前这里在 relay 下是空的） |
| 01 | 点它 → 填 `/private/tmp/t706-r2/proj3` | `01-relay-add-project-form.png` | 路径输入框 + `Add project`；提示语仍是「Must be an existing directory on the machine running the daemon」 |
| 02 | 提交 | `02-relay-project-added.png` | 顶部 chip 由 `All projects` 变成 **`proj3-979d41b9`**（登记成功后自动重读 `GET /api/projects` 并选中新行） |
| 03 | 再开面板 | `03-relay-sheet-new-project-row.png` | 新行 `proj3-979d41b9 /private/tmp/t706-r2/proj3` 在内，三条都在，`+ New project…` 仍可点 |
| 04 | 输入 `/` 再提交 | `04-relay-too-broad-refused.png` | 服务端 `422 path_too_broad` 的原文 **`/ is too broad; register a concrete project directory instead`** 逐字展示，面板不关 —— 说明请求真的到了 daemon 的路径策略（relay 也能拿到 4xx） |
| 05 | 顶栏 machine → Details | `05-relay-transport-ws-rpc.png` | `Transport · Relay · WS RPC`、`Server nini-service`、`Address ws://127.0.0.1:47163`、`Relay status Online` |

## 踩到的前置（记一笔，省下次的时间）

- 第一次用 `NINI_RUNTIME=stub` 起 daemon：`/api/info.capabilities` **没有 `projects.list`**，于是
  `projectFilterVisible=false`，项目 chip 根本不存在 —— 面板打不开，不是客户端 bug。
  换成默认运行时（`nini_core`）后 capabilities 出现 `projects.list`，chip 与面板出现。
  这也说明本次改动没有绕过 `projects.list` 这道更外面的门禁。

## 设备侧未单独截图的两条

1. **`registerProjectRoot`（移动会话时的「先登记再重试」）**：要经过「选项目 → 确认 → PATCH 403 → 登记 → 重试」，
   需要一条真实会话与真实的 `root_not_allowed`，本轮用临时 daemon 没造（会污染同一个 harness 的时序）。
   已由 `scripts/context-bar.test.mjs` 用例 12（relay + 能力位 → 先 POST 再 PATCH）与 12b（无能力位 → 不登记）锁住。
2. **老 daemon（无 `workspaces` 位）**：临时 daemon 是新版，没法同时表现「老 daemon」；
   由 `project-add.test.mjs`（无位 → false）与 `context-bar.test.mjs` 12b 覆盖。
