# T701 — 离线 rename / pin / delete 本地先赢 + 重连按序回放（设备证据）

- 日期：2026-12-12
- 设备：AVD `sdk_gphone64_arm64`（emulator-5554，Android 16 / API 36）
- 包：`cc.flygpt.nini` **Release**，`apps/mobile/android/app/build/outputs/apk/release/app-release.apk`（**94,772,949 B**，sha256 `919a9ba2e85706cf6d1621ff2e8dbdcbb758389ae7b3a27916110060db9211b9`，本任务重编译；`assets/index.android.bundle` 里可 grep 到 `rearmWrites` / `mobile.local.rejected.rename`）
- 临时服务：`uv run python -m nini_service --home /tmp/t701/home --workspace /tmp/t700/ws --port 4296`
  - home 从 `/tmp/t700/home` 复制，`server_id = de31f25af018423192ba07a0d978d37a`（与 T695/T700 同一个本地库 `nini-client-b22641cc6f4f8513`），另插入一行 `ses_t701del` 作删除靶
  - 设备 `127.0.0.1:4096` 只是 `adb reverse tcp:4096 tcp:4296`
  - **正式 `:4096` daemon（pid 84473）全程未触碰**
- 删除这一步为什么会走 stub：Android `Alert` 最多 3 个按钮，真 daemon 广告 `sessions.pin` / `sessions.rename` 后 sheet 是 `CANCEL/PIN/RENAME/DELETE`，第 4 个被系统丢掉（T702，不在本卡）。用一个 **同 `server_id`、`capabilities: []`** 的 stub（`:4297`）让 sheet 变成 `CANCEL + DELETE SESSION`，就能在真机上走到离线删除；回放仍打回**真 daemon**（同一个本地库、同一条队列表）。

## 场景与证据

| 步骤 | 动作 | 证据 |
| - | - | - |
| 在线基线 | 安装新包 → 输 token → Connect | `00-online-list-before.png` |
| 断网 | `pkill` 临时 daemon（reverse 保留，失败形态 = `unexpected end of stream`，与 T695 的 `ConnectException` 同类） | `01-offline-list.png`（Reconnecting） |
| 离线改名 | ⋯ → RENAME → 输入 `T701-offline-rename` → Save | `02-rename-offline-sheet-typed.png`、`03-rename-offline-applied.png`（**行标题立刻变了、sheet 关闭、无 toast**） |
| 离线置顶 | ⋯ → PIN | `04-pin-offline-applied.png`（**行立刻进置顶组 ★ Pinned，无 toast**） |
| 恢复网络 | 重启临时 daemon → 传输层自动重连 | `05-reconnected-list-synced.png`；daemon 日志 `PATCH … 200` → `POST …/pin … 200`（**顺序与操作顺序一致**） |
| 离线删除 | 切到 `capabilities: []` stub（`:4297`）→ 杀掉 stub + `adb reverse --remove-all` → ⋯ → DELETE SESSION → 确认 | `06-delete-offline-confirm.png`、`07-delete-offline-applied.png`（**行立刻消失、无 alert**） |
| 恢复网络 | reverse 指回 `:4296` + 重启临时 daemon | `08-delete-replayed-server-agrees.png`；daemon 日志 `DELETE /api/sessions/ses_t701del 200` |

## 三个操作的前后值（`GET /api/sessions/<id>`）

| 操作 | 之前 | 之后 |
| - | - | - |
| rename `ses_001a2651f0bc8f117eb43` | `title="T695 本地库验收会话"` | `title="T701-offline-rename"`（`updated_at` 未变：`2026-12-11T12:42:05.000Z`） |
| pin 同一条 | `pinned_at=null` | `pinned_at="2026-12-11T14:18:48.270Z"`（列表里进 `pinned[]`） |
| delete `ses_t701del` | `GET → 200`（行存在） | `GET → 404`；`DELETE → 200` |

## 关键 logcat（设备侧）

```
12-11 22:18:07.327 … W ReactNativeJS: '[nini-local] an intent did not land; it stays queued',
    { [NiniApiError: fetch failed: java.io.IOException: unexpected end of stream on http://127.0.0.1:4096/...] }   (rename)
12-11 22:18:23.964 … W ReactNativeJS: '[nini-local] an intent did not land; it stays queued', …                    (scheduled retry)
12-11 22:18:23.975 … W ReactNativeJS: '[nini-local] an intent did not land; it stays queued', …                    (pin)
12-11 22:19:52.261 … W ReactNativeJS: '[nini-local] an intent did not land; it stays queued',
    { [NiniApiError: fetch failed: java.net.ConnectException: Failed to connect to /127.0.0.1:4096] }              (delete)
```

即：改名 / 置顶 / 删除的网络失败都只进 outbox（`stays queued`），**没有** `rejectLocalWrite`、没有
「Could not rename — the change was reverted」toast、行不回滚。

## 取证限制与已恢复

- 屏幕查询只证明「界面立刻变、没有回滚 toast」（`uiautomator dump` 里 grep 不到 `reverted` / `Could not …`）。
- 本地库是 SQLCipher 加密的，宿主侧读不了表；队列的可观察证据 = outbox 行为（单测）+ 回放请求打在 daemon 日志上。
- 收尾：临时 daemon（4296）已停、stub（4297）已停、`adb reverse --remove-all`、`pm clear cc.flygpt.nini`、正式 `:4096` daemon 未动。
