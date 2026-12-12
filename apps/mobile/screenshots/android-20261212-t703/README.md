# T703 — error banner readability (Android evidence)

- Date: 2026-12-12
- Device: AVD `sdk_gphone64_arm64` (emulator-5554, Android 16 / API 36, arm64)
- Build: debug APK from `android/app/build/outputs/apk/debug/app-debug.apk`
  - sha256 `49a3dcdd7bdea953b2c1e179fd9c4640992e8243530795c1d59b669b51964c18`
  - JS comes from Metro (`adb reverse tcp:8081`), so the screenshots run the
    working tree of this change, not the APK's bundled JS.
- Service: isolated `nini serve --port 4299` (`NINI_HOME=/tmp/t703/home`,
  workspace `/tmp/t703/ws`), reached from the device through
  `adb reverse tcp:4096 tcp:4299` while the app dials `http://127.0.0.1:4096`.
  The live `:4096` daemon was not touched.
- Failure shown: the temp service was killed, so the next request/socket attempt
  fails with `network_error` — the case that used to paint `[object Object]`
  (the WebSocket error event) or a bare `NOT_FOUND /api/…` body.

## Shots

| File | State | Language | Banner |
| --- | --- | --- | --- |
| `01-banner-folded-en.png` | folded | en | `Connection failed · Details` |
| `02-banner-expanded-en.png` | expanded | en | `code: network_error` + `NiniApiError: fetch failed: …` + Retryable / Copy |
| `03-banner-folded-zh.png` | folded | zh | `连接失败 · 详情` |
| `04-banner-expanded-zh.png` | expanded | zh | `code: network_error` + `NiniApiError: fetch failed: …` + 可重试 / 复制 |

Folded state shows only the readable family sentence (plus the Details toggle,
the action/dismiss controls); the raw code / status / path / message appear only
after expanding, where they are selectable and copyable.

## Notes

- The session-gone family (`会话不存在` / `Session not found`) is exercised by
  `scripts/error-banner.test.mjs`; the device run above reproduces the
  connection family end to end.
- The emulator was returned to the release build afterwards.
