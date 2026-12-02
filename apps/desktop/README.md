# Nini desktop (macOS, Tauri 2)

Native shell around `apps/web`. Product docs live in the root `README.md`
(“桌面端（macOS，Tauri 2）”); this file is the operator/QA checklist.

## Build & run

```bash
make desktop-dev      # tauri dev, loads http://localhost:5173
make desktop-build    # pnpm -C apps/web build + tauri build --debug
open apps/desktop/src-tauri/target/debug/bundle/macos/Nini.app
```

Isolated run (never touches the real `~/.nini` or a foreign service):

```bash
NINI_HOME=/tmp/nini-desktop-try NINI_PORT=4096 NINI_WORKSPACE=/Users/example/nini \
  open -n apps/desktop/src-tauri/target/debug/bundle/macos/Nini.app \
  --env NINI_HOME=/tmp/nini-desktop-try --env NINI_PORT=4096
```

Environment knobs: `NINI_HOME`, `NINI_PORT`, `NINI_WORKSPACE`, `NINI_BIN`
(explicit `nini` binary), `NINI_REPO` (for the `uv run` fallback),
`NINI_DESKTOP_SNAPSHOT` (write a PNG of the main webview at launch).

## Automated evidence

| Check | Command |
| --- | --- |
| Type-check | `export PATH="$HOME/.cargo/bin:$PATH"; cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml` |
| Window renders console | `NINI_HOME=/tmp/nini-desktop-try NINI_WORKSPACE=<repo> NINI_DESKTOP_SNAPSHOT=/tmp/nini.png <Nini.app>/Contents/MacOS/nini-desktop` then read `/tmp/nini.png` and the log lines (`nini-service 已启动` / `reused the running nini-service`, `notification stream connected`, `global shortcut … registered`) |
| Single instance | start the app, then run the same binary again: second process exits 0 in <1 s and `pgrep -f Nini.app/Contents/MacOS/nini-desktop` still shows one |
| Deep link | with the app running: `open "nini://pair?code=123456&relay=wss%3A%2F%2Frelay.example"` → log `deep link → {"code":"123456",…}`, window focused |
| Snapshot IPC | `nini_desktop_snapshot { path }` command (`src/commands.rs`) |

`NINI_DESKTOP_SNAPSHOT` uses `WKWebView.takeSnapshot` in-process, so it works
without the Screen Recording TCC permission that blocks `screencapture` for
terminal-launched agents.

## Manual checklist (needs a real GUI session)

1. **Tray** — menu-bar `N` icon: `● 运行中 :4096` / `○ 未运行 :4096`, 启动/停止/重启
   enable states follow the 5 s probe; `打开日志` opens `$NINI_HOME/logs/service.log`.
2. **Notifications** — with the window hidden, ask the agent to use a tool
   (`permission.requested`) → banner “Nini 需要你审批 / 工具：…” ; let a turn
   finish while unfocused → “回合完成”. Code: `src/notify.rs`.
3. **Global shortcut** — `⌘⇧N` from another app focuses/creates the window; toggle
   “全局快捷键” in the tray, restart, and verify the choice persisted in
   `$NINI_HOME/desktop-settings.json`.
4. **Autostart** — tick “开机自启”, check
   `~/Library/LaunchAgents/app.nini.desktop.plist` exists; log out/in (or
   `launchctl print gui/$UID | grep nini`) and confirm the app starts into the
   tray (window hidden because of `--autostart`).
5. **Multi-window / drag-drop** — tray “新建窗口” opens `win-N` sharing the same
   service; drag files onto a window and listen for the `nini://files` event
   (payload `{ paths: [...] }`).
6. **Deep link event** — attach a listener for `nini://pair` in the webview console
   (`window.__TAURI__.event.listen`) and confirm `{ code, relay, url }`.

## Known gaps

- Unsigned/unnotarised: first launch needs right-click → Open or
  `xattr -dr com.apple.quarantine Nini.app`.
- Notification click has no per-notification callback in
  `tauri-plugin-notification`; clicking activates the app and `RunEvent::Reopen`
  focuses the window.
- The window's title bar is native (dark appearance); in-process snapshots only
  capture the web content, not the macOS chrome.
