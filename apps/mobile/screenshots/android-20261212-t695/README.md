# T695 — Android 设备级本地库验收（证据包）

- 日期：2026-12-11
- 设备：AVD `Pixel_7_API_36_c`（Android 36 / API 36，x86_64）
- Release 包：`apps/mobile/android/app/build/outputs/apk/release/app-release.apk`
  94,735,873 B · `cc.flygpt.nini` · versionName 1.0.0 / versionCode 1
- Debug 包（额外取证）：`android/app/build/outputs/apk/debug/app-debug.apk`
  173,719,430 B · debuggable（`run-as` 可用）· 由 Metro 提供 JS
- 临时服务：`nini_service --home /tmp/t695/home --workspace /tmp/t695/ws --port 4296`
  （token 自设 32 字符），另有一个协议 stub `:4297`（同 `server_id`、snapshot 返回 404）
- 正式 `:4096` daemon **未触碰**：设备侧 `127.0.0.1:4096` 只是 `adb reverse` 到临时端口。

## 结论一览

| # | 验收项 | 结论 | 证据 |
| - | --- | --- | --- |
| 1 | 离线读（停 daemon → 杀 App → 重开） | **FAIL（字面场景）**；同进程离线读 PASS | `05-coldstart-offline-connect-screen.png`、`04-offline-body-same-process.png`、`11-main-body-from-local-snapshot404.png` |
| 2 | 本地写 + 重连回放（改名/置顶/删除） | **FAIL** | `06-rename-offline-sheet-connectexception.png`、`07-pin-offline-reverted-toast.png`、`08-android-menu-missing-delete.png`；仅“杀进程时未决 delete”可回放：`14/15` |
| 3 | 本地 FTS5 | **PASS（设备自检）**；Release 无搜索 UI | `logs/local-layer.log` 的 `[nini-local][selfcheck]` 行 |
| 4 | 重启保留（force-stop 后仍在） | **PASS** | `10-old-session-evicted-empty.png` + `11-main-body-from-local-snapshot404.png` + run-as 文件事实 |
| 5 | 保留期 / 容量帽生效 | **PASS** | `09-settings-3months-256mib.png` + `logs/local-layer.log` 的 `retention.sweep` 行 |

## 逐项说明

### 1. 离线读 — FAIL（字面场景）
- 已同步正文后，停掉临时 daemon + `adb reverse --remove-all`，`am force-stop`，重开：
  **进入 Connector 屏，没有任何会话列表**，logcat 也**没有** `[nini-local] open`。
- 原因：`StoreProvider.tsx` 只有在 `server.hello.server_id` 到达后才 `bootMobileLocal`
  （数据库名 `nini-client-<sha256(server_id:mobile)>`），而 `server_id` 没有持久化。
  离线冷启动 ⇒ 永远没有 hello ⇒ 加密库从不打开 ⇒ 本地读不可能发生。
- 同进程断网（不杀进程）时，会话与正文仍可读（`03/04`），但那是 reducer 内存态 +
  已打开的库，不满足“杀进程后重开”。
- 一旦 hello 存在、而正文接口不可用（stub 对 snapshot 返回 404），正文由本地库画出
  （`11`，无错误横幅），说明 **本地读路径本身可用**，卡点只在 boot 入口。

### 2. 本地写 + 重连回放 — FAIL
- 置顶：离线点击后出现 toast「Could not pin — the change was reverted」，行没有进置顶组（`07`）。
- 改名：离线保存返回 `fetch failed: java.net.ConnectException ... /127.0.0.1:4096`，
  sheet 不关闭、标题回滚（`06`）。
- 删除：Android `Alert` 最多 3 个按钮，action sheet 实际只渲染
  `CANCEL / PIN / RENAME`，第 4 个 `DELETE` 被系统丢弃（`08`）；
  在 `capabilities: []` 的 stub 上只剩 `CANCEL / DELETE`（`13`），证明是 4 按钮上限问题。
- 恢复 daemon 后，`/tmp/t695/daemon.log` 里**没有** PATCH / pin / DELETE 请求，
  服务端标题、`pinned_at` 不变 —— 没有发生 outbox 回放。
- 代码原因：`renameSession` / `setPinned` / `deleteSession` 在请求异常分支都执行
  `rejectLocalWrite` 并回滚 reducer；只有 `apiRef === null`（从未连接）时 delete 才把
  intent 留在本地。而本地库又只在 hello 之后才打开，两者不可能同时成立。
- **部分 PASS（机制存在）**：用 stub 把 `DELETE` 挂起 120s，点删除后立刻 `force-stop`，
  重启连回真 daemon，boot 时 `replayPendingDeletes` 发出
  `DELETE /api/sessions/ses_t695del → 200`，服务端随后 404（`14/15` + log）。
  即“tap 与应答之间被杀”的持久化是有效的，但“请求失败即回滚”让普通离线写无法进入这条路径。

### 3. 本地 FTS5 — PASS（设备自检）
- Release 包没有搜索 UI（`SessionList` 只有标题过滤，`searchLocal` 未接到界面），
  因此用 **debug 包 + Metro bundle** 打开编译期开关
  `EXPO_PUBLIC_NINI_LOCAL_SELFCHECK=boot` 在真机执行 `src/local/selfCheck.ts`：
  - `cipherVersion: 4.17.0 community`（真 SQLCipher）
  - `schemaVersion: 5`、`searchCapability: "fts5"`
  - `readBackMessages: 1`、`searchStatus: "ok"`、`hits: 1`（查询「登录流程」）
  - `no-key`: `refusedBeforeOpen: true`、`openCalls: 0`
  - `done ok: true`
- 自检库为独立诊断库（`nini-client-edc9c262a830f24d`），走同一 `bootMobileLocal`
  与 `MOBILE_SEGMENT`（80KB/48 行）预算。

### 4. 重启保留 — PASS
- Debug + `run-as` 文件事实：`files/SQLite/nini-client-b22641cc6f4f8513`
  在打开会话后从 376,832 B 增长到 385,024 B（mtime 更新），`force-stop` 后文件仍在。
- 行为证据：force-stop 后把设备 4096 指到 stub（`/api/sessions/{id}/snapshot` 恒 404），
  重开 App → 打开主会话，**正文仍完整由本地库渲染且无错误横幅**（`11`，同一结论在
  debug 包上复现）。说明不是内存态。
- 与 #1 的区别：#4 需要一次 hello 才能打开库；#1 的字面场景没有 hello。

### 5. 保留期 / 容量帽 — PASS
- Settings → 本地保留期 3 个月（下限），本地容量 256 MiB（下限），杀 App 重开后仍为
  3 / 256（`09`）。
- `retention.sweep` 的 policy 随设置变化：
  - 默认：`{retentionMonths:6, maxBytes:1073741824}`
  - 改 3 个月：`{retentionMonths:3}`，`sessions:1`、`reasons:{"ses_t695old":"retention"}`、
    `bytesFreed:1115`（构造：服务端把该会话 `created_at/updated_at` 设为 2024-06-01，
    重新打开一次写进本地库，再改保留期触发淘汰）
  - 保存 256 MiB：`{maxBytes:268435456}`
- 淘汰后现象：重启 + 离线打开旧会话显示「Waiting for the connection…」（`10`，
  本地无正文），同一时刻主会话仍可读（`11`）—— 证明按会话整段淘汰，且只淘汰过期的。

## 已知 UI/健壮性问题（未修，按要求只记录）
1. 离线冷启动无法使用本地库（#1）。
2. 离线改名/置顶/删除全部回滚，没有 outbox 回放（#2）。
3. Android action sheet 第 4 个按钮（DELETE）被静默丢弃（`08`）。
4. 断网横幅显示原始对象：`SOCKET` / `[object Object]`（`03/04`）。
5. 正文接口失败时横幅显示原始码与路径：`NOT_FOUND /api/sessions/<id>/messages`（`14`）。

## 取证限制
- Release 包 `not debuggable`，`run-as` 被拒；`adb backup` 在 Android 16 上需要屏幕确认且
  产出 0 字节。文件级证据改用 **debug 包 + run-as**，并在报告中说明与 Release 的差异。
- 真机本地库为 SQLCipher 加密，无法在宿主侧读表；对外只有“行为 + 本地层日志 + 文件头”三类证据。
- 设备已恢复：卸载 debug、重装 Release、`pm clear` 清数据、IME 恢复、`adb reverse` 清空。

## 文件
- `00`…`15`：截图（720×1600，adb exec-out screencap）
- `logs/local-layer.log`：`[nini-local]` / `retention.sweep` / selfcheck / daemon 回放 grep 原文
