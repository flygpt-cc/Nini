# T700 — 离线冷启动打开本地库（设备证据）

- 日期：2026-12-11
- 设备：AVD `sdk_gphone64_arm64`（emulator-5554，Android 16 / API 36）
- 包：`cc.flygpt.nini` **Release**（`apps/mobile/android/app/build/outputs/apk/release/app-release.apk`，本任务重新构建，`createBundleReleaseJsAndAssets` 已跑）
- 临时服务：`uv run python -m nini_service --home /tmp/t700/home --workspace /tmp/t700/ws --port 4296`
  - home 从 `/tmp/t695/home` 复制，含 2 个会话与正文；`server_id = de31f25af018423192ba07a0d978d37a`
  - 设备 `127.0.0.1:4096` 通过 `adb reverse tcp:4096 tcp:4296` 指向临时端口
  - **正式 `:4096` daemon（pid 84473）全程未触碰**
- 验证完已恢复：`svc wifi enable`、`svc data enable`、`adb reverse --remove-all`、临时 daemon 停止、`pm clear`。

## 场景与证据

| 步骤 | 动作 | 证据 |
| - | - | - |
| 首次安装（无锚点） | `pm clear` → 在线首启 → 输 token → Connect | `00-first-install-connect.png`（空态）、`01-first-install-online-list.png`（在线列表）；logcat `[nini-local] open` 出现在 hello 之后 |
| 在线打开并写入本地 | 点开「T695 本地库验收会话」等 snapshot 落库 | `02-online-open-session-body.png`；daemon `GET /snapshot 200` |
| 冷启动离线 | `am force-stop` → 停 daemon + `adb reverse --remove-all` + `svc wifi/data disable` → 重开 | `03-coldstart-offline-list.png`（**会话列表来自本地库**）、`04-coldstart-offline-body.png`（**打开有正文**，发送框显示 `You can send once connected`） |

## 关键 logcat（冷启动离线，重开后）

```
12-11 21:47:22.785 11933 11951 I ReactNativeJS: '[nini-local] open', { database: 'nini-client-b22641cc6f4f8513', ...
12-11 21:47:22.792 ... I ReactNativeJS: '[nini-local] retention.sweep', {...,"sessions":0,...}
```

- 整个重开过程 `adb reverse --list` 为空、wifi/data 已关，仍出现 `[nini-local] open` ⇒ 锚点路径在没有 hello 的情况下打开了加密库。
- 库名 `nini-client-b22641cc6f4f8513` 与 T695 用同一 `server_id` 算出的库名一致（公式未变）。

完整 logcat：`logs/coldstart-offline-logcat.log`。
