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

Environment knobs: `NINI_HOME` (the **workspace root**, not a workspace), `NINI_PORT`,
`NINI_WORKSPACE`, `NINI_BIN` (explicit `nini` binary), `NINI_REPO` (for the `uv run`
fallback), `NINI_LANG=zh|en` (force the shell language, see
[Language](#language--en)), `NINI_DESKTOP_SNAPSHOT` (write a PNG of the main webview at launch),
`NINI_DESKTOP_LOG_FILE` (override the webview diagnostic log path, default
`~/Library/Logs/Nini/desktop.log` — see
[Webview diagnostics](#webview-diagnostics-and-old-macos-compatibility-t1341)),
`NINI_DESKTOP_OPEN_IDENTITY=1` / `NINI_DESKTOP_SNAPSHOT_IDENTITY=<png>` (open /
capture the workspace+identity editor), `NINI_DESKTOP_OPEN_CONNECTORS=1` /
`NINI_DESKTOP_SNAPSHOT_CONNECTORS=<png>` (open / capture the connector market) and
the scripted QA hooks listed under [Workspaces](#workspaces) / [Connectors](#connectors).

## Window roles (host / client)

Phase 1 of `docs/DESKTOP-MODES.md`. A window's role is fixed when it is created;
there is no in-place "switch this window to remote".

| | Host window | Client window |
| --- | --- | --- |
| Label | `main`, `host-N` | `client-1` |
| Title / badge | `Nini — 主机 · <project>` (en: `Nini — Host · <project>`) | `Nini — 远程 · <machine>` (en: `Nini — Client · <machine>`) |
| Console URL | `index.html?mode=host` | `index.html?mode=client` |
| Daemon | start / adopt / control | **never** calls `service.start`, never reads `NINI_HOME` |
| localStorage | `nini.web.connection` | `nini.web.connection.client` (kept apart so the local token never leaks) |
| Close | last host window **hides to the tray** — no prompt, the daemon keeps running | just closes the socket |

- **Launch** — no recent project → embedded **start screen** (`start.html`, served
  from `nini-shell://`): `打开本机项目…`, `连接远程…`, and the two recent lists.
  A remembered project → host window. `NINI_DESKTOP_MODE=client` or a
  `nini://pair` argv entry → a client-only process (no workspace layout at all).
- **Recents** — `desktop-recent.json` lives in the OS config dir
  (`~/Library/Application Support/Nini/` on macOS), *not* under `NINI_HOME`, so a
  client launch can list remotes without touching the service home. Projects and
  machines have separate lists.
- **Deep links** — `nini://pair?code=…&relay=…` opens/updates the client window
  with a preseeded pairing; `nini://project?path=…` opens a host window. The host
  window never consumes a pairing.
- **Tray** — `打开项目…` / `连接远程…` at the top, service actions in the
  **本机服务** submenu (disabled in a client-only process).
- **Web badge** — the console's top bar shows `本机 · <project>` or
  `远程 · <machine>`; clicking opens a small connection-details sheet. A host
  connect page pointed at a remote URL offers
  「在新窗口作为客户端打开」/「停止本机并切换（二次确认）」 instead of switching
  silently.
- **Not here yet (N119)** — the project registry: each host window is still
  labelled with the chosen project but shares the active workspace daemon/port.

QA hooks for this layer:

| Env | Effect |
| --- | --- |
| `NINI_DESKTOP_MODE=client` | client-only process: no workspace layout, no daemon |
| `NINI_DESKTOP_FORCE_HOST=1` | keep the old "always a console" launch (QA) |
| `NINI_DESKTOP_OPEN_CLIENT=1` | open a client window 2 s after boot |
| `NINI_DESKTOP_OPEN_CLIENT_DELAY=<n>` | seconds before that client window |
| `NINI_DESKTOP_FORCE_START=1` | show the start screen even with a recent project |
| `NINI_DESKTOP_CLIENT_URL/TOKEN/RELAY/CODE/MACHINE` | remote to preseed |
| `NINI_DESKTOP_SNAPSHOT_START=<png>` / `…_CLIENT=<png>` | capture the start / client window |
| `NINI_DESKTOP_DUMP_URLS=1` | log every window's URL + title once |
| `NINI_DESKTOP_DUMP_MENU=1` | log the live tray menu (also after every language switch) |
| `NINI_DESKTOP_LANG_QA=zh\|en` | click the start page's own `中 / EN` button |
| `NINI_DESKTOP_SNAPSHOT_START_LANG=<png>` | snapshot the start page after that click |
| `NINI_DESKTOP_LANG_SET=zh\|en` | switch the language 5 s after boot (no UI) |
| `NINI_DESKTOP_SHOW_ABOUT=1` | open the About panel at launch |
| `NINI_DESKTOP_EVAL=<js>` / `…_EVAL_LABEL` / `…_EVAL_DELAY` | eval a script in one console window |

## Screen preview (T365)

Tray → **屏幕预览…** / **Screen preview…** opens a read-only window showing
`~/.nini/computer-use/last.png` (what `nini-computer-use` last captured). It
never accepts a path, never uploads and only polls the local file's metadata
every second via `nini_desktop_screen_state` / `nini_desktop_screen_image`;
**暂停 / Pause** stops polling and **继续 / Resume** restarts it. QA hooks:
`NINI_DESKTOP_OPEN_SCREEN=1` opens the window at launch and
`NINI_DESKTOP_SNAPSHOT_SCREEN=<png>` captures it. Contract check:
`node apps/desktop/scripts/screen-preview.test.mjs`.

## NGE v3 host (T1338)

Two IPC commands connect the desktop shell to the Godot NGE runtime:

- `nini_desktop_nge_status` — reads `<nge root>/state.json` (the shared
  `InstallManager` state) and reports installed packs + whether the runtime
  binary exists. Root: `$NINI_NGE_HOME` → `$NINI_HOME/nge` → `~/.nini/nge`;
  runtime binary: `$NINI_NGE_RUNTIME` → `<root>/runtime/nini-game-runtime(.exe)`.
- `nini_desktop_nge_launch { packId, mode?, roomCode? }` — validates the request
  with the `nini.hostbridge/1` `host.launch` rules (packId pattern, `play|room|spectate`,
  6-digit roomCode; the renderer never passes a path), resolves the pack's active
  payload from the install state (rejecting `..` escapes), and spawns the runtime
  with `--pack <payload> --mode <mode> --bridge stdio` (plus `--room <code>`).
  Without the runtime binary it returns an explicit「NGE 运行时未安装」error.

Contract check: `node apps/desktop/scripts/nge-host.test.mjs`.

## Language (中 / EN)

The native surfaces (tray menu, window titles, dialogs, notifications, the About
panel) and the embedded start page follow one language, resolved in this order:

1. `NINI_LANG=zh|en` — explicit override (QA, screenshots, "always English");
2. the last choice, stored as `lang` in **`<NINI_HOME>/desktop.json`**
   (`~/.nini/desktop.json` on a stock install) — left untouched by the workspace
   migration, because the shell owns the root, not a workspace;
3. the OS locale (`LC_ALL` / `LC_MESSAGES` / `LANG` / `LANGUAGE`, then `NSLocale`
   on macOS): `en*` → English, anything else → Chinese;
4. Chinese.

Where the switch lives:

- **Tray → 语言 / Language** (`中文`, `English`) — rebuilds the whole menu through
  `TrayIcon::set_menu`, retitles every open window and broadcasts `nini://lang`.
- **Start page → top-right `中 / EN`** — swaps every string in place (including
  placeholders and `<html lang>`), then persists through
  `nini_desktop_lang_set { lang, source: "ui" }`.
- **Console top bar → `中 / EN`** — the console writes
  `localStorage["nini.web.lang"]`. Every console window gets an injected script
  (`lang::web_sync_script`) that wraps `Storage.prototype.setItem` and reports the
  new value to the shell (`nini_desktop_lang_report`), so the tray and titles
  follow the web toggle live. It also seeds `localStorage` from the shell on a
  first run / when `NINI_LANG` is set, and mirrors a tray switch back into
  `localStorage`, so the **next** console load (and every new window) starts in
  the same language. A live console is never force-reloaded mid-turn: a tray
  switch while a console is open only changes the record + its next render.

Boundary: `?lang=` in the console URL wins for that page load but is not written
back, so a one-off `?lang=zh` does not flip the shell (by design — it is a
per-page preview knob, not a preference).

Evidence / checks:

```bash
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml     # copy table + resolution
node apps/desktop/scripts/check-start-ui-i18n.mjs               # EN page has no CJK
```

Screenshots: `apps/desktop/screenshots/20261203-desktop-i18n-start-{zh,en}.png`.
The tray menu and the About panel cannot be screenshotted from a non-GUI shell
(`screencapture` needs Screen Recording permission); `NINI_DESKTOP_DUMP_MENU=1`
and `NINI_DESKTOP_SHOW_ABOUT=1` print the exact live strings instead.

## Workspaces

## Workspaces

One workspace = one `NINI_HOME` directory. Switching a workspace therefore only
rewrites a pointer file and restarts the daemon with a different `NINI_HOME`; the
service itself needs no change.

```text
$NINI_HOME/                        # root: ~/.nini (or $NINI_HOME)
├── active                         # 0600, text: name of the current workspace
├── desktop-settings.json          # shell prefs (shared by all workspaces)
└── workspaces/
    ├── default/                   # created on first launch
    │   ├── token                  # 0600 — pre-seeded by the shell, reused by the service
    │   ├── nini.db                # sessions / events (owned by nini-service)
    │   ├── nini.db-wal · nini.db-shm · server_id · machine.json
    │   ├── service.pid · logs/service.log
    │   ├── IDENTITY.md            # 名字 / role
    │   ├── SOUL.md                # 语气与边界 / tone & boundaries
    │   ├── USER.md                # 用户偏好 / user preferences
    │   ├── MEMORY.md              # 长期结论 / long-lived conclusions
    │   └── workspace.json         # { name, created_at, last_used, model? }
    └── work-notes/                # any other workspace, same layout
```

- **Permissions** — `workspaces/` and every workspace directory are `0700`; the
  `token`, `active`, the four markdown files and `workspace.json` are `0600`.
  (`nini.db` / `logs/` are written by the service and keep their own modes; the
  enclosing `0700` directory is what keeps them private.)
- **Names** — `[a-z0-9-]{1,32}` only. A name is validated before it is used as a
  path, so `../escape` or a path separator can never reach the filesystem.
- **Migration** — on first launch, if `workspaces/` does not exist yet and the
  root still has a legacy `token` or `nini.db`, everything in the root except
  `active` / `workspaces/` / `desktop-settings.json` is moved into
  `workspaces/default` (token keeps `0600`) and `active` is written. Missing
  documents are filled in; existing files are never overwritten.
- **Delete** — the tray/editor UI asks twice and the IPC command also requires
  `confirm: true`. The active workspace and the last remaining one are refused.
- **Switch** — `active` is rewritten first, then the old daemon is stopped, the
  new home is adopted and started. If the start fails the pointer, the in-memory
  service and (best effort) the old daemon are rolled back, so a failed switch
  never leaves the shell pointing at a workspace with no service.

Tray → **工作区**: one check item per workspace (✓ = active; clicking switches),
plus **新建工作区…** and **编辑身份…**. The actions land in
`src-tauri/src/workspace.rs` (pure filesystem logic, unit-tested),
`src-tauri/src/workspace_ops.rs` (switch + rollback) and `src-tauri/src/tray.rs`.

The **编辑身份…** window (`src-tauri/src/identity_ui.html`, served from the
`nini-shell://` custom protocol, label `identity`) is a second Tauri window: it
lists the workspaces (create / switch / two-step delete) and edits the four
markdown files in `<textarea>`s. Saving calls
`nini_desktop_identity_write(file, content)` — it takes a **file name from a fixed
whitelist** and never a path, so the renderer cannot write anywhere else.

### CLI (pending — N24)

The shell owns these files; the CLI must not invent a second layout:

| Operation | Reads / writes |
| --- | --- |
| current workspace | read `$NINI_HOME/active` (one name + `\n`) |
| list workspaces | `ls $NINI_HOME/workspaces/` — name + `workspace.json` per dir |
| create | `mkdir -m 700 $NINI_HOME/workspaces/<name>` + `token` (64 hex, 0600) + `workspace.json` + the four templates |
| switch | write `active`, then restart the daemon with `NINI_HOME=$NINI_HOME/workspaces/<name>` |
| delete | refuse `active` and the last workspace, otherwise `rm -rf` the dir |
| identity | `IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md` inside the workspace dir |

Suggested surface (not implemented here): `nini workspace ls|use|new|rm` and
`nini identity show|edit`. Whatever N24 picks, `NINI_HOME` stays the **root** and
each workspace is its own `NINI_HOME` for the daemon.

### QA hooks

| Env | Effect |
| --- | --- |
| `NINI_DESKTOP_DUMP_MENU=1` | log the live tray menu (submenus inline) once at boot |
| `NINI_DESKTOP_OPEN_IDENTITY=1` | open the workspace/identity window at launch |
| `NINI_DESKTOP_SNAPSHOT_IDENTITY=<png>` | PNG of the identity window |
| `NINI_DESKTOP_SWITCH_TO=<name>` | switch once, 5 s after boot, and log the result |
| `NINI_DESKTOP_QA=1` | scripted lifecycle: list → create → switch → save via the editor UI → switch back → delete |
| `NINI_DESKTOP_QA_KEEP=1` | keep the workspace the QA script created |
| `NINI_DESKTOP_EXIT_AFTER_SECS=<n>` | quit after n seconds (scripted runs) |

```bash
T=/tmp/nini-ws-try
mkdir -p $T && printf 'legacy-token\n' > $T/token && chmod 600 $T/token
NINI_HOME=$T NINI_PORT=45917 NINI_WORKSPACE=$PWD \
NINI_DESKTOP_QA=1 NINI_DESKTOP_DUMP_MENU=1 NINI_DESKTOP_EXIT_AFTER_SECS=40 \
  apps/desktop/src-tauri/target/debug/bundle/macos/Nini.app/Contents/MacOS/nini-desktop
# expect: 迁移 … → workspaces/default, tray menu shows “工作区 > [✓ default / …]”,
#         switch ok, save through editor ok, switch back ok
```

## Connectors (MCP)

Tray → **连接器…** opens `connectors_ui.html` (label `connectors`, also served
from `nini-shell://localhost/connectors.html` by `windows.rs::serve_shell`).

- The window is a pure REST client of the daemon: every action goes through
  `src-tauri/src/connectors.rs`, which forwards one authenticated call to
  `/api/mcp/**` (`http_util.rs` is a dependency-free loopback HTTP client).
  There is no second copy of connector state on the desktop side.
- Frame per server: name, state dot (`running` / `starting` / `error` /
  `stopped` / `disabled`), tool count, error text, start/stop/restart, and a
  collapsible log view (`GET .../logs?limit=50`).
- Add/edit: a JSON editor with templates (Mem0 / filesystem / fetch / github).
  “校验并保存” calls `PUT /api/mcp/config`; a 422 `{code,message,warnings}` is
  rendered verbatim and the file on disk is untouched.
- Read-only tools (`readOnlyHint`) get a checkbox; “保存自动放行” rewrites **only**
  `mcpServers.<name>.autoApprove` (read raw → merge → PUT) so unknown fields are
  preserved.
- The config lives in `$NINI_HOME/mcp.json` (the **active workspace** directory,
  `0600`) — the same file `nini mcp` edits. `NINI_MCP_CONFIG` overrides the path.

### QA hooks

| Env | Effect |
| --- | --- |
| `NINI_DESKTOP_OPEN_CONNECTORS=1` | open the connector window 3 s after boot |
| `NINI_DESKTOP_SNAPSHOT_CONNECTORS=<png>` | PNG of the connector window |
| `NINI_DESKTOP_QA_CONNECTORS=1` | click-through: save invalid JSON (422 path) then stop the first server |

```bash
T=/tmp/nini-connectors-try
mkdir -p $T/workspaces/default
printf 'token\n' > $T/workspaces/default/token && chmod 600 $T/workspaces/default/token
NINI_HOME=$T NINI_PORT=45918 NINI_WORKSPACE=$PWD \
NINI_DESKTOP_OPEN_CONNECTORS=1 NINI_DESKTOP_SNAPSHOT_CONNECTORS=/tmp/connectors.png \
NINI_DESKTOP_QA_CONNECTORS=1 NINI_DESKTOP_EXIT_AFTER_SECS=34 \
  apps/desktop/src-tauri/target/debug/bundle/macos/Nini.app/Contents/MacOS/nini-desktop
# expect: log `mcp PUT /api/mcp/config → 422`, `mcp POST …/stop → 200`,
#         PNG shows the server list, the 422 message and the stopped state;
#         $T/workspaces/default/mcp.json keeps its checksum (invalid save rejected)
```

## Import opencode

Tray → **导入 opencode…** opens `import_ui.html` (label `import`, served from
`nini-shell://localhost/import.html` by `windows.rs::serve_shell`).

Three steps, one service API:

1. **扫描** — `nini_desktop_import_scan` → `POST /api/import/opencode {dry_run:true}`
   renders the counts (sessions / messages / scanned), the MCP connectors that
   would be imported, the remote ones that cannot be (Nini V1 only speaks stdio)
   and the model whose API key is **never** copied from `auth.json`.
2. **勾选会话** — one row per session (title / path / updated / message count),
   all checked by default, "全选" toggle and a project-path filter. The list comes
   from the scan response's `sessions[]`; when a service does not return one the
   window says so and imports everything (no per-session selection).
3. **导入** — `nini_desktop_import_start` (ids + `since` + `include_config`), an
   indeterminate bar while the POST runs and a 1 s poll of
   `nini_desktop_import_status` printing `已处理 N 个会话 · M 条消息`. The report
   shows 新增/更新/跳过/耗时 plus warnings, and **再导入一次** re-runs the same
   selection: the second run must show 0 新增 (that is the idempotency check).

The window never reads `~/.local/share/opencode/opencode.db` — parsing lives in
`nini-service` only, so the tray window and `nini import opencode` cannot drift.

Failures are rendered from the response body: a daemon without the routes
(404/405/501) surfaces as 「service 版本不支持导入，请升级」, a 4xx/5xx shows the
daemon's `message`/`detail` verbatim.

### QA hooks

| Env | Effect |
| --- | --- |
| `NINI_DESKTOP_OPEN_IMPORT=1` | open the import window 3 s after boot |
| `NINI_DESKTOP_SNAPSHOT_IMPORT=<png>` | PNG of the window after the scan |
| `NINI_DESKTOP_QA_IMPORT=1` | click-through: 扫描 → 下一步 → 下一步 → 开始导入 → 再导入一次 |
| `NINI_DESKTOP_QA_IMPORT_WAIT=<n>` | seconds to wait after each import POST (default 20; raise it for a real 100k-message library) |
| `NINI_DESKTOP_SNAPSHOT_IMPORT_DIR=<dir>` | write `<dir>/<step>.png` after every step (scan / next-pick / to-import / import / again) |
| `NINI_DESKTOP_SNAPSHOT_IMPORT_DONE=<png>` | PNG after the whole scenario |

```bash
# `python3 fake_import_service.py <port> <token> <log>` implements the frozen
# import routes (used here so the click-through is deterministic).
T=/tmp/nini-import-try
mkdir -p $T/workspaces/default $T/shots
printf 'tok\n' > $T/workspaces/default/token && chmod 600 $T/workspaces/default/token
NINI_HOME=$T NINI_PORT=45931 NINI_WORKSPACE=$PWD \
NINI_DESKTOP_OPEN_IMPORT=1 NINI_DESKTOP_QA_IMPORT=1 NINI_DESKTOP_QA_IMPORT_WAIT=7 \
NINI_DESKTOP_SNAPSHOT_IMPORT_DIR=$T/shots NINI_DESKTOP_EXIT_AFTER_SECS=45 \
  apps/desktop/src-tauri/target/debug/bundle/macos/Nini.app/Contents/MacOS/nini-desktop
# expect: log `import POST /api/import/opencode → 200` twice + `status → 200` polls,
#         shots/scan.png (counts + skipped MCP + model hint), shots/next-pick.png
#         (session list), shots/import.png (+5 新增), shots/again.png (0 新增, 幂等);
#         the fake service log shows run=1 first=True then run=2 first=False
```

## Automated evidence

| Check | Command |
| --- | --- |
| Type-check | `export PATH="$HOME/.cargo/bin:$PATH"; cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml` |
| Window renders console | `NINI_HOME=/tmp/nini-desktop-try NINI_WORKSPACE=<repo> NINI_DESKTOP_SNAPSHOT=/tmp/nini.png <Nini.app>/Contents/MacOS/nini-desktop` then read `/tmp/nini.png` and the log lines (`nini-service 已启动` / `reused the running nini-service`, `notification stream connected`, `global shortcut … registered`) |
| Single instance | start the app, then run the same binary again: second process exits 0 in <1 s and `pgrep -f Nini.app/Contents/MacOS/nini-desktop` still shows one |
| Deep link | with the app running: `open "nini://pair?code=123456&relay=wss%3A%2F%2Frelay.example"` → log `deep link → {"code":"123456",…}`, window focused |
| Snapshot IPC | `nini_desktop_snapshot { path }` command (`src/commands.rs`) |
| Workspace unit tests | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` — 9 tests in `src/workspace.rs`: layout/permissions, duplicate name, invalid names (incl. `../escape`), switch + stale pointer, delete (last / active), legacy migration, gap-filling, identity whitelist, ISO time |
| Tray workspace menu | `NINI_DESKTOP_DUMP_MENU=1 …` → log `工作区 > [✓ default / --- / 新建工作区… / 编辑身份…]` |
| Migration + switch E2E | `NINI_DESKTOP_QA=1 NINI_DESKTOP_QA_KEEP=1 NINI_DESKTOP_EXIT_AFTER_SECS=45 …` → log `迁移 …`, `switch ok`, `save through editor ok`, `switch back ok`; then `ls -l $NINI_HOME/workspaces/<name>` shows `0700` dirs and `0600` files |
| Identity window | `NINI_DESKTOP_OPEN_IDENTITY=1 NINI_DESKTOP_SNAPSHOT_IDENTITY=/tmp/identity.png …` → PNG shows the workspace list, the four tabs and the file path |
| Connector window | `NINI_DESKTOP_OPEN_CONNECTORS=1 NINI_DESKTOP_SNAPSHOT_CONNECTORS=/tmp/connectors.png …` → PNG lists servers with state dots/tools/errors, tool checkboxes, logs and the `mcp.json` editor |
| Connector IPC (422 / stop) | `NINI_DESKTOP_QA_CONNECTORS=1 …` → log `mcp PUT /api/mcp/config → 422 …` + `mcp POST …/stop → 200`; `md5 mcp.json` unchanged and the daemon reports `state=stopped` |
| Connector Rust tests | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` — 11 tests, incl. `connectors::tests` (name encoding, autoApprove merge) |
| Import window | `NINI_DESKTOP_OPEN_IMPORT=1 NINI_DESKTOP_QA_IMPORT=1 NINI_DESKTOP_SNAPSHOT_IMPORT_DIR=<dir> …` → PNGs for 扫描 / 勾选 / 首次报告 / 再导入；daemon log shows `run=1 first=True`, then `run=2 first=False` |
| Import Rust tests | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` — 15 tests, incl. `import_window::tests` (scan/import bodies, empty selection omitted, unsupported statuses) |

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
7. **Workspaces** — tray → 工作区: `✓` marks the active one; click another name →
   the service restarts on the new home (status line flashes `○` → `●`, the console
   reconnects with the new token, no 401). 「新建工作区…」 opens the editor with the
   cursor in the name field; 「编辑身份…」 opens it as-is. In the editor, edit a
   markdown file and press ⌘S — the “已保存 … · HH:MM:SS” line appears and
   `$NINI_HOME/workspaces/<active>/IDENTITY.md` changes on disk. Deleting needs
   two clicks and is refused for the active / last workspace.

## Webview diagnostics and old macOS compatibility (T1341)

Intel Macs still on an older macOS ship an older WKWebView. A web console built
for Vite 8's default `baseline-widely-available` target (`safari16.4`) would fail
to parse there and leave a silent white screen, so:

- **Build target** — `apps/web/vite.config.ts` pins `build.target` and
  `build.cssTarget` to Safari 14 / ES2020 (`['es2020','safari14','ios14',
  'chrome87','firefox78','edge88']`). Runtime APIs Safari 14 lacks (`Array.at`,
  `findLast`, `toSorted`/`toReversed`/`with`, `Object.hasOwn`, `replaceAll`,
  `crypto.randomUUID`, `structuredClone`, `Promise.withResolvers`) are installed
  feature-detected by `apps/web/src/lib/polyfills.ts`, imported first in
  `main.tsx`.
- **remark-gfm lookbehind** — `mdast-util-gfm-autolink-literal`'s transform uses
  regex lookbehind (Safari 16.4+). `apps/web/src/lib/remarkGfmCompat.ts` strips
  that transform (micromark's GFM tokenizer still renders autolinks); the
  `Markdown` component uses the compat plugin.
- **Diagnostic panel** — `apps/web/index.html` starts with an **ES5-only** inline
  bootstrap. If the bundle fails, throws or does not mount within 8 seconds, the
  window shows a readable「Nini 启动失败」panel (stage, error, UA, time, log path)
  instead of a blank page. `main.tsx` sets `window.__NINI_BOOTED__ = true` and
  removes the panel once React has rendered.
- **Desktop log** — `nini_desktop_web_log { level, message }` writes to
  **`~/Library/Logs/Nini/desktop.log`** (macOS; other platforms use the local
  data dir under `Nini/logs`). Lines look like
  `2026-12-20T10:00:00Z [error] [window.error] …`, are capped at 8 KB with
  control characters stripped, and rotate to `desktop.log.1` at 1 MB.
  `NINI_DESKTOP_LOG_FILE=<path>` overrides the file (tests / isolated QA). The
  shell also logs `[nini-desktop] page loaded window=<label> url=<url>` on every
  page load (query string is replaced by `?…`, so no token/pairing code is
  written).
- **Injection** — every shell window (console, start, identity, connectors,
  import, screen) gets `apps/desktop/src-tauri/src/web_diag.js` as an
  `initialization_script` before page scripts. It catches early `error` /
  `unhandledrejection`, shows the same diagnostic panel if the page has none, and
  reports through `nini_desktop_web_log`; it is ES5 syntax and must stay so
  (`apps/web/scripts/boot-diag.test.mjs` parses it with a real AST).

Check the built bundle after `pnpm -C apps/web build`:

```bash
node apps/web/scripts/check-legacy-bundle.mjs     # no Safari 16.4+ syntax; prints chunk sizes
node apps/web/scripts/boot-diag.test.mjs          # ES5 inline scripts, polyfills, compat, dvh fallbacks
```

## Known gaps

- Unsigned/unnotarised: first launch needs right-click → Open or
  `xattr -dr com.apple.quarantine Nini.app`.
- Notification click has no per-notification callback in
  `tauri-plugin-notification`; clicking activates the app and `RunEvent::Reopen`
  focuses the window.
- The window's title bar is native (dark appearance); in-process snapshots only
  capture the web content, not the macOS chrome.
- A daemon started **outside** the shell (a `nini serve` in a terminal) has no
  `service.pid` in the workspace, so switching workspaces refuses to kill it and
  instead prints how to find the pid (`lsof -nP -iTCP:<port> -sTCP:LISTEN`). Only
  processes this app started are ever stopped.
- The tray menu cannot be clicked by a headless check; `NINI_DESKTOP_DUMP_MENU=1`
  proves the menu's contents and `NINI_DESKTOP_SWITCH_TO=<name>` exercises the
  same `workspace_ops::switch` path the menu item calls.
