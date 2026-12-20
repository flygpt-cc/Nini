//! Window creation, focus helpers, the desktop bootstrap script and drag/drop.
//!
//! Four kinds of windows exist:
//! * **host console** (`main`, `host-N`) — the web console for a project on this
//!   machine. Bootstrapped with the active workspace token; owns the daemon.
//! * **client console** (`client-1`) — the web console for a remote machine. It
//!   is bootstrapped with `?mode=client` and a *separate* localStorage record; it
//!   never sees the local token and never calls `service.start`.
//! * **start screen** (`start`) — embedded `start_ui.html`; picks a project or a
//!   remote. Shown when there is no recent project.
//! * `identity` / `connectors` / `import` — embedded operator pages served from
//!   the in-process `nini-shell://` protocol (a local origin for Tauri IPC).

use serde_json::{json, Value};
use tauri::webview::{PageLoadEvent, PageLoadPayload};
use tauri::{AppHandle, DragDropEvent, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;

use crate::copy::{self, tr};
use crate::lang::{self, Lang};
use crate::launch::{self, ClientRemote, WindowInfo, WindowMode};
use crate::state::AppState;

/// Scheme of the embedded operator pages (never `nini`, that is the deep link).
pub const SHELL_SCHEME: &str = "nini-shell";
pub const IDENTITY_LABEL: &str = "identity";
pub const CONNECTORS_LABEL: &str = "connectors";
pub const IMPORT_LABEL: &str = "import";
pub const SCREEN_LABEL: &str = "screen";
pub const START_LABEL: &str = "start";
/// One client window is reused; a new remote updates it (`docs/DESKTOP-MODES`).
pub const CLIENT_LABEL: &str = "client-1";
const IDENTITY_HTML: &[u8] = include_bytes!("identity_ui.html");
const CONNECTORS_HTML: &[u8] = include_bytes!("connectors_ui.html");
const IMPORT_HTML: &[u8] = include_bytes!("import_ui.html");
const SCREEN_HTML: &[u8] = include_bytes!("screen_ui.html");
const START_HTML: &[u8] = include_bytes!("start_ui.html");

/// Injected before any page script runs.
///
/// Host: seeds the local token so a first launch lands in the console, and marks
/// `mode: 'host'`.
/// Client: seeds **only** `nini.web.connection.client` (a host window keeps its
/// record under the plain key) and marks `mode: 'client'`. It never reads the
/// token file, the pid file or `NINI_HOME`.
pub fn init_script(
    app: &AppHandle,
    info: &WindowInfo,
    remote: Option<&ClientRemote>,
) -> String {
    // The console shares one web origin, so its language choice lives in
    // `localStorage`; this snippet unions it with the shell's record in both
    // directions (see `lang::web_sync_script`).
    let state = app.state::<AppState>();
    let sync = lang::web_sync_script(state.lang(), state.lang_source());
    let bootstrap = match info.mode {
        WindowMode::Client => client_init_script(info, remote),
        WindowMode::Host => host_init_script(app, info),
    };
    format!("{bootstrap}{sync}")
}

fn host_init_script(app: &AppHandle, info: &WindowInfo) -> String {
    let service = app.state::<AppState>().service();
    let workspace = app
        .state::<AppState>()
        .workspaces
        .active_name()
        .unwrap_or_default();
    host_bootstrap_script(
        info.project.as_deref(),
        service.port,
        service.token().as_deref(),
        &workspace,
    )
}

/// The host bootstrap (`window.__NINI_DESKTOP__` + the connection preseed).
///
/// Pure on purpose: the two branches that matter — "project selected, seed the
/// local token" and "no project yet, drop a stale local record and seed
/// nothing" — are asserted by unit tests, because a first launch must never
/// point an empty window at a daemon it does not own.
pub(crate) fn host_bootstrap_script(
    project: Option<&str>,
    port: u16,
    token: Option<&str>,
    workspace: &str,
) -> String {
    let port_text = port.to_string();
    // No project (first launch, inline picker): the console shows its project
    // empty state and the daemon is *not* started. `projectSelected` is what the
    // web reads; `project` stays an empty string so nothing renders a fake path.
    let selected = project.map(str::trim).filter(|value| !value.is_empty());
    let project_text = selected.unwrap_or("");
    let preseed = match (selected, token) {
        (Some(_), Some(token)) => format!(
            r#"try {{
  const KEY = '{host_key}';
  const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/;
  let existing = null;
  try {{ existing = JSON.parse(localStorage.getItem(KEY) || 'null'); }} catch (error) {{ existing = null; }}
  // Keep relay pairings and user-entered remote services; refresh our own
  // local record so a rotated token (or a new NINI_HOME) is picked up.
  const ours = !existing || (existing.mode === 'direct' && LOCAL.test(existing.baseUrl || ''));
  if (ours) {{
    localStorage.setItem(KEY, JSON.stringify({{ mode: 'direct', baseUrl: 'http://127.0.0.1:{port_text}', token: {token_json} }}));
  }}
}} catch (error) {{}}
"#,
            host_key = launch::HOST_STORAGE_KEY,
            token_json = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".to_string()),
        ),
        // A token from an earlier workspace must not point this window at a
        // daemon it no longer owns when there is no project yet.
        _ => format!(
            "try {{ const raw = localStorage.getItem('{host_key}'); const record = raw ? JSON.parse(raw) : null; if (record && record.mode === 'direct' && /^https?:\\/\\/(127\\.0\\.0\\.1|localhost)(:\\d+)?\\/?$/.test(record.baseUrl || '')) {{ localStorage.removeItem('{host_key}'); }} }} catch (error) {{}}\n",
            host_key = launch::HOST_STORAGE_KEY,
        ),
    };
    format!(
        "(function () {{\n\
         window.__NINI_DESKTOP__ = {{ shell: 'tauri', mode: 'host', port: {port_text}, workspace: {workspace_json}, project: {project_json}, projectSelected: {selected_flag} }};\n\
         {preseed}\
         }})();\n",
        workspace_json =
            serde_json::to_string(workspace).unwrap_or_else(|_| "\"\"".to_string()),
        project_json =
            serde_json::to_string(project_text).unwrap_or_else(|_| "\"\"".to_string()),
        selected_flag = selected.is_some(),
    )
}

/// Storage keys the client bootstrap shares with the web console.
/// `nini.desktop.lastClient` is the *prefill* copy of the connection record;
/// `autoConnect` says whether a page load may reconnect without the user.
pub const AUTO_CONNECT_KEY: &str = "nini.desktop.autoConnect";
pub const LAST_CLIENT_KEY: &str = "nini.desktop.lastClient";
pub const RESEED_KEY: &str = "nini.desktop.reseed";

fn client_init_script(info: &WindowInfo, remote: Option<&ClientRemote>) -> String {
    let machine = info.machine.clone().unwrap_or_default();
    let key = launch::CLIENT_STORAGE_KEY;
    let stored = remote.and_then(ClientRemote::storage_record);
    let is_relay = stored
        .as_ref()
        .and_then(|value| value.get("mode").and_then(|mode| mode.as_str()))
        == Some("relay");
    let record = stored
        .map(|value| serde_json::to_string(&value).unwrap_or_default());
    // A reload can follow `reseed_client` (a second remote lands on the open
    // window). Never treat that reload as "a blank window opened": keep what
    // `reseed_client` wrote — except a relay record, which the connect page must
    // handle itself (it is the only place that reads the daemon's machine id).
    let keep_reseed = format!(
        "if (localStorage.getItem('{reseed}') === '1') {{ localStorage.setItem('{reseed}', '0'); let raw = localStorage.getItem('{key}'); let relay = false; if (raw) {{ try {{ const parsed = JSON.parse(raw); relay = !!parsed && parsed.mode === 'relay'; }} catch (error) {{ relay = false; }} }} if (relay) {{ localStorage.setItem('{last}', raw); localStorage.setItem('{key}', 'null'); }} localStorage.setItem('{auto}', 'true'); return; }}",
        reseed = RESEED_KEY,
        auto = AUTO_CONNECT_KEY,
        last = LAST_CLIENT_KEY,
    );
    let seed = match (record, is_relay) {
        // A direct remote can reconnect from the shell-seeded record; the client
        // window is the identity (its URL came from the user).
        (Some(record), false) => format!(
            "try {{ {keep_reseed} localStorage.setItem('{key}', JSON.stringify({record})); localStorage.setItem('{auto}', 'true'); localStorage.setItem('{reseed}', '0'); }} catch (error) {{}}\n",
            auto = AUTO_CONNECT_KEY,
            reseed = RESEED_KEY,
        ),
        // A relay record is a **prefill**: the connect page connects it (it is
        // the only place that knows the daemon's `machine_id`, the pairing
        // dedupe key). `autoConnect=true` because the user explicitly picked it.
        (Some(record), true) => format!(
            "// The connect page connects this relay record itself; autoConnect=true (explicit pick).\n\
             try {{ {keep_reseed} localStorage.setItem('{last}', JSON.stringify({record})); localStorage.setItem('{key}', 'null'); localStorage.setItem('{auto}', 'true'); localStorage.setItem('{reseed}', '0'); }} catch (error) {{}}\n",
            auto = AUTO_CONNECT_KEY,
            reseed = RESEED_KEY,
            last = LAST_CLIENT_KEY,
        ),
        // A blank client window keeps the previous connection **for prefill**
        // but must never reconnect on its own: move the record to the prefill
        // key and leave `null` where the auto-connect path looks
        // (autoConnect=false — the connect page then asks the user).
        (None, _) => format!(
            "// autoConnect=false: keep the last record for prefill, never reconnect on its own.\n\
             try {{ {keep_reseed} const raw = localStorage.getItem('{key}'); let usable = false; if (raw) {{ try {{ const parsed = JSON.parse(raw); usable = !!parsed && typeof parsed === 'object'; }} catch (error) {{ usable = false; }} }} if (usable) {{ localStorage.setItem('{last}', raw); }} localStorage.setItem('{key}', 'null'); localStorage.setItem('{auto}', 'false'); localStorage.setItem('{reseed}', '0'); }} catch (error) {{}}\n",
            last = LAST_CLIENT_KEY,
            auto = AUTO_CONNECT_KEY,
            reseed = RESEED_KEY,
        ),
    };
    format!(
        "(function () {{\n\
         window.__NINI_DESKTOP__ = {{ shell: 'tauri', mode: 'client', machine: {machine_json} }};\n\
         {seed}\
         }})();\n",
        machine_json = serde_json::to_string(&machine).unwrap_or_else(|_| "\"\"".to_string()),
    )
}

/// Rebuild the storage record of a live client window, then reload it. Used when
/// a second `nini://pair` or a "connect to this remote" lands on the open window.
fn reseed_client(window: &WebviewWindow, info: &WindowInfo, remote: &ClientRemote) {
    let machine = serde_json::to_string(&info.machine.clone().unwrap_or_default())
        .unwrap_or_else(|_| "\"\"".to_string());
    let key = launch::CLIENT_STORAGE_KEY;
    let header = format!(
        "window.__NINI_DESKTOP__ = Object.assign({{}}, window.__NINI_DESKTOP__ || {{}}, {{ shell: 'tauri', mode: 'client', machine: {machine} }});\n\
         location.reload();"
    );
    let script = match remote.storage_record() {
        Some(record) => format!(
            "try {{ localStorage.setItem('{key}', JSON.stringify({})); localStorage.setItem('{auto}', 'true'); localStorage.setItem('{reseed}', '1'); }} catch (error) {{}}\n{header}",
            serde_json::to_string(&record).unwrap_or_default(),
            auto = AUTO_CONNECT_KEY,
            reseed = RESEED_KEY,
        ),
        // autoConnect=false: keep the last record for prefill, do not reconnect.
        None => format!(
            "// autoConnect=false: keep the last record, never reconnect on its own.\n\
             try {{ localStorage.setItem('{auto}', 'false'); localStorage.setItem('{reseed}', '0'); }} catch (error) {{}}\n{header}",
            auto = AUTO_CONNECT_KEY,
            reseed = RESEED_KEY,
        ),
    };
    if let Err(error) = window.eval(&script) {
        eprintln!("[nini-desktop] cannot reseed client window: {error}");
    }
}

/// T1341: a URL shape that is safe to log — scheme://host/path, with the query
/// reduced to `?…`. A query can carry a pairing code / token; it must never
/// reach the persistent desktop log.
pub(crate) fn describe_page_url(url: &url::Url) -> String {
    let host = url.host_str().unwrap_or("");
    let query = if url.query().is_some() { "?…" } else { "" };
    format!("{}://{}{}{}", url.scheme(), host, url.path(), query)
}

/// T1341: record every page load of a shell window in the persistent log (and
/// stderr). A load failure is visible as either a missing `page loaded` line
/// after `page load started` or as an error line reported by the injected
/// diagnostics script (`web_diag.js` → `nini_desktop_web_log`).
fn log_page_load(window: &WebviewWindow, payload: &PageLoadPayload<'_>) {
    let label = window.label();
    let url = describe_page_url(payload.url());
    let line = match payload.event() {
        PageLoadEvent::Started => {
            format!("[nini-desktop] page load started window={label} url={url}")
        }
        PageLoadEvent::Finished => {
            format!("[nini-desktop] page loaded window={label} url={url}")
        }
    };
    eprintln!("{line}");
    let _ = crate::web_log::append_to(&crate::web_log::log_path(), "info", &line);
}

/// What a remote looks like in a log line — no token, no pairing code.
fn describe_remote(remote: &ClientRemote) -> String {
    format!(
        "url={:?} relay={:?} machine={:?} (credential redacted)",
        remote.url,
        remote.relay,
        remote.machine
    )
}

/// Mask `"clientToken":"…"` / `"token":"…"` / `"code":"…"` values in a script
/// before it is logged. A small scanner (no regex dependency) that never copies
/// the secret into the output.
pub(crate) fn redact_secrets(script: &str) -> String {
    let mut out = String::with_capacity(script.len());
    let mut rest = script;
    loop {
        let next = [
            "\"clientToken\":\"",
            "\"token\":\"",
            "\"code\":\"",
            "clientToken: \"",
            "token: \"",
        ]
        .iter()
        .filter_map(|needle| rest.find(needle).map(|index| (index, *needle)))
        .min_by_key(|(index, _)| *index);
        let Some((index, needle)) = next else {
            out.push_str(rest);
            return out;
        };
        out.push_str(&rest[..index + needle.len()]);
        let tail = &rest[index + needle.len()..];
        // Only a quoted string value is redacted; the closing quote ends it.
        if let Some(end) = tail.find('"') {
            out.push('•');
            rest = &tail[end..];
        } else {
            rest = tail;
        }
    }
}

fn window_title(info: &WindowInfo, lang: Lang) -> String {
    match info.mode {
        WindowMode::Host => {
            let name = info
                .project
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .and_then(|path| std::path::Path::new(path).file_name())
                .map(|name| name.to_string_lossy().to_string())
                .filter(|name| !name.is_empty());
            // A host window without a project says so, instead of claiming
            // "主机 · workspace" for a daemon that is not running.
            match name {
                Some(name) => copy::text(lang, "title.hostProject", &[("name", &name)]),
                None => tr(lang, "title.host").to_string(),
            }
        }
        WindowMode::Client => match info.machine.clone().filter(|value| !value.is_empty()) {
            Some(machine) => copy::text(lang, "title.clientMachine", &[("machine", &machine)]),
            None => tr(lang, "title.client").to_string(),
        },
    }
}

/// Rewrite every window title in the active language (called on a switch).
///
/// The console windows are titled by the shell (the page's own `document.title`
/// never reaches the OS window), the embedded pages each have a fixed title.
pub fn retitle_all(app: &AppHandle) {
    let lang = app.state::<AppState>().lang();
    let state = app.state::<AppState>();
    for label in state
        .labels_with_mode(WindowMode::Host)
        .into_iter()
        .chain(state.labels_with_mode(WindowMode::Client))
    {
        if let Some(info) = state.window_info(&label) {
            if let Some(window) = app.get_webview_window(&label) {
                let title = window_title(&info, lang);
                eprintln!("[nini-desktop] retitle {label} → {title}");
                let _ = window.set_title(&title);
            }
        }
    }
    for (label, key) in [
        (START_LABEL, "title.start"),
        (IDENTITY_LABEL, "title.identity"),
        (CONNECTORS_LABEL, "title.connectors"),
        (IMPORT_LABEL, "title.import"),
        (SCREEN_LABEL, "title.screen"),
    ] {
        if let Some(window) = app.get_webview_window(label) {
            eprintln!("[nini-desktop] retitle {label} → {}", tr(lang, key));
            let _ = window.set_title(tr(lang, key));
        }
    }
}

/// Create (or focus) a host console window. `main` is the first one; later ones
/// are `host-N`. Two host windows on the same project share one daemon.
pub fn open_host_window(app: &AppHandle, project: Option<std::path::PathBuf>) -> String {
    let requested = project.clone();
    let project = project.unwrap_or_else(|| app.state::<AppState>().service().workspace);
    eprintln!(
        "[nini-desktop] open_host_window requested={:?} → {}",
        requested.as_deref().map(|path| path.display().to_string()),
        project.display()
    );
    // N119 owns the project registry; for now we only make the title honest.
    let project = if project.is_dir() {
        launch::worktree_root(&project)
    } else {
        project
    };
    let project_text = project.to_string_lossy().to_string();

    // Focus an existing host window for the same project.
    for label in app.state::<AppState>().labels_with_mode(WindowMode::Host) {
        if let Some(info) = app.state::<AppState>().window_info(&label) {
            if info.project.as_deref() == Some(project_text.as_str()) {
                focus_window(app, &label);
                close_start(app);
                return label;
            }
        }
    }

    let label = if app.get_webview_window("main").is_none() {
        "main".to_string()
    } else {
        let seq = app
            .state::<AppState>()
            .window_seq
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        format!("host-{seq}")
    };
    let info = WindowInfo::host(project_text.clone());
    app.state::<AppState>()
        .set_host_project(Some(&project_text));
    match create_console_window(app, &label, info, None) {
        Ok(_) => {
            let name = launch::project_label(&project);
            app.state::<AppState>().record_project(&project_text, &name);
            answer_host_boot(app);
            close_start(app);
            label
        }
        Err(error) => {
            eprintln!("[nini-desktop] cannot create host window {label}: {error}");
            crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openHostWindow"), &error.to_string());
            String::new()
        }
    }
}

/// If no daemon is running (first window from the start screen), start it and
/// hand the token to every host console. Called right after a host window opens.
/// A no-op once the service is running, so `boot_host` keeps its ordering.
pub fn answer_host_boot(app: &AppHandle) {
    if app.state::<AppState>().client_process() {
        return;
    }
    if !app.state::<AppState>().has_project() {
        eprintln!("[nini-desktop] answer_host_boot skipped: no project selected");
        return;
    }
    if app.state::<AppState>().service().status().state() == "running" {
        return;
    }
    eprintln!("[nini-desktop] answer_host_boot: starting the daemon for the host window");
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let service = handle.state::<AppState>().service();
        match service.start(&handle).await {
            Ok(outcome) => eprintln!("[nini-desktop] {}", outcome.describe()),
            Err(error) => {
                eprintln!("[nini-desktop] cannot start nini-service: {error}");
                let lang = handle.state::<AppState>().lang();
                crate::tray::notify_error(&handle, tr(lang, "error.startService"), &error);
            }
        }
        let status = service.status();
        crate::tray::refresh(&handle, &status);
        let _ = handle.emit("nini://service", status.to_json());
        for label in handle.state::<AppState>().labels_with_mode(WindowMode::Host) {
            if let Some(window) = handle.get_webview_window(&label) {
                if let Err(error) = inject_connection(&handle, &window) {
                    eprintln!("[nini-desktop] cannot connect {label} after start: {error}");
                }
            }
        }
    });
}

/// Open a **host window without a project** — the first-launch empty state.
///
/// No daemon, no token, no name: the window exists so the user can pick a
/// project inline (「选择项目目录…」) instead of meeting a configuration wizard.
pub fn open_empty_host_window(app: &AppHandle) -> String {
    let label = if app.get_webview_window("main").is_none() {
        "main".to_string()
    } else {
        let seq = app
            .state::<AppState>()
            .window_seq
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        format!("host-{seq}")
    };
    let info = WindowInfo {
        mode: WindowMode::Host,
        project: None,
        machine: None,
    };
    match create_console_window(app, &label, info, None) {
        Ok(_) => {
            close_start(app);
            eprintln!("[nini-desktop] host window {label} (no project yet)");
            label
        }
        Err(error) => {
            eprintln!("[nini-desktop] cannot create host window {label}: {error}");
            crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openWindow"), &error.to_string());
            String::new()
        }
    }
}

/// Start/reuse the daemon for `project`, then host it in a window.
///
/// The daemon comes first so the webview's injected connection points at a
/// healthy service on first paint. Any empty host window (the inline picker) is
/// replaced, so "choose project" does not leave a duplicate window behind.
pub fn boot_host(app: &AppHandle, project: std::path::PathBuf) {
    if app.state::<AppState>().client_process() {
        let lang = app.state::<AppState>().lang();
        crate::tray::notify_error(app, tr(lang, "error.openHostProject"), tr(lang, "error.clientNoLocal"));
        return;
    }
    let project = if project.is_dir() {
        launch::worktree_root(&project)
    } else {
        project
    };
    app.state::<AppState>()
        .set_host_project(Some(&project.to_string_lossy()));
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let service = handle.state::<AppState>().service();
        match service.status().state() {
            "running" => eprintln!("[nini-desktop] reused the running nini-service"),
            "stopped" => match service.start(&handle).await {
                Ok(outcome) => eprintln!("[nini-desktop] {}", outcome.describe()),
                Err(error) => {
                    eprintln!("[nini-desktop] cannot start nini-service: {error}");
                    let lang = handle.state::<AppState>().lang();
                crate::tray::notify_error(&handle, tr(lang, "error.startService"), &error);
                }
            },
            other => {
                let message = format!("{}（{}）", service.status().summary(), other);
                eprintln!("[nini-desktop] {message}");
                let lang = handle.state::<AppState>().lang();
                crate::tray::notify_error(&handle, tr(lang, "error.serviceUnavailable"), &message);
            }
        }
        let status = service.status();
        crate::tray::refresh(&handle, &status);
        let _ = handle.emit("nini://service", status.to_json());

        let target = project.clone();
        let window_handle = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            drop_empty_host_windows(&window_handle);
            open_host_window(&window_handle, Some(target));
        });
    });
}

/// Destroy host windows that have no project (the placeholder). Called right
/// before a real host window replaces them.
fn drop_empty_host_windows(app: &AppHandle) {
    for label in app.state::<AppState>().labels_with_mode(WindowMode::Host) {
        let empty = app
            .state::<AppState>()
            .window_info(&label)
            .is_some_and(|info| info.project.as_deref().filter(|v| !v.is_empty()).is_none());
        if !empty {
            continue;
        }
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.destroy();
        }
        app.state::<AppState>().unregister_window(&label);
    }
}

/// Ask the OS once for a project directory (first launch). Picking one hosts it;
/// cancelling leaves the empty host window in place.
pub fn prompt_first_project(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // Let the window paint first: on macOS the sheet must have a parent.
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
        eprintln!("[nini-desktop] first launch: showing the folder picker");
        let picker = handle.clone();
        let picked = tauri::async_runtime::spawn_blocking(move || {
            let lang = picker.state::<AppState>().lang();
            picker
                .dialog()
                .file()
                .set_title(tr(lang, "dialog.chooseProject"))
                .blocking_pick_folder()
        })
        .await
        .ok()
        .flatten();
        match picked.and_then(|path| path.into_path().ok()) {
            Some(dir) => {
                eprintln!("[nini-desktop] first launch picked {}", dir.display());
                boot_host(&handle, dir);
            }
            None => eprintln!("[nini-desktop] first launch: no project picked (inline picker)"),
        }
    });
}

/// Focus the host console, or open one (project from recents/registry, else the
/// inline picker). Used by the client window's 「本机」 segment and the dock icon.
pub fn focus_or_open_host(app: &AppHandle) -> String {
    if let Some(label) = app
        .state::<AppState>()
        .labels_with_mode(WindowMode::Host)
        .into_iter()
        .next()
    {
        focus_window(app, &label);
        return label;
    }
    if app.state::<AppState>().client_process() {
        // A client-only process has no daemon to host: bring its own console
        // back (or the start page) instead of pretending a host window exists.
        if let Some(label) = app
            .state::<AppState>()
            .labels_with_mode(WindowMode::Client)
            .into_iter()
            .next()
        {
            focus_window(app, &label);
            return label;
        }
        return open_start_window(app);
    }
    let recent = app.state::<AppState>().recent_snapshot();
    let registry = launch::read_project_registry(&launch::project_registry_path());
    match launch::default_project(&recent, &registry) {
        Some(project) => {
            boot_host(app, project);
            String::from("main")
        }
        None => open_empty_host_window(app),
    }
}

/// Tray 「连接远程…」: configure the remote inside the host window when there is
/// one, otherwise open the client console on its connect page.
pub fn open_remote_entry(app: &AppHandle) {
    let host = app
        .state::<AppState>()
        .labels_with_mode(WindowMode::Host)
        .into_iter()
        .find(|label| app.get_webview_window(label).is_some());
    match host {
        Some(label) => {
            focus_window(app, &label);
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.emit("nini://remote-entry", json!({ "source": "tray" }));
            }
        }
        None => {
            open_client_window(app, None);
        }
    }
}

/// Remember a successful remote connection and tell every native surface.
///
/// Called by `open_client_window` (host sheet / deep link / tray) **and** by the
/// client console itself (`nini_desktop_record_remote`) after a connect made
/// inside the window — otherwise that path never reached `desktop-recent.json`
/// and 「最近」 / the tray kept showing nothing.
pub fn record_remote_connection(app: &AppHandle, remote: &ClientRemote) {
    app.state::<AppState>().record_client(remote);
    let machine = remote.machine_label();
    if let Some(window) = app.get_webview_window(CLIENT_LABEL) {
        let info = WindowInfo::client(Some(machine.clone()));
        app.state::<AppState>().register_window(CLIENT_LABEL, info.clone());
        let lang = app.state::<AppState>().lang();
        let _ = window.set_title(&window_title(&info, lang));
    }
    app.state::<AppState>().set_last_client_open(true);
    crate::tray::refresh_remotes(app);
}

/// Open/update the client console window. `remote = None` keeps the connect page
/// blank (tray 「连接远程…」); `Some` seeds that remote and records it.
pub fn open_client_window(app: &AppHandle, remote: Option<ClientRemote>) -> String {
    if let Some(window) = app.get_webview_window(CLIENT_LABEL) {
        focus_window(app, CLIENT_LABEL);
        if let Some(remote) = remote {
            let machine = remote.machine_label();
            let info = WindowInfo::client(Some(machine));
            app.state::<AppState>().register_window(CLIENT_LABEL, info.clone());
            reseed_client(&window, &info, &remote);
            record_remote_connection(app, &remote);
        }
        close_start(app);
        return CLIENT_LABEL.to_string();
    }

    let machine = remote.as_ref().map(ClientRemote::machine_label);
    let info = WindowInfo::client(machine);
    match create_console_window(app, CLIENT_LABEL, info, remote.as_ref()) {
        Ok(_) => {
            if let Some(remote) = &remote {
                record_remote_connection(app, remote);
            }
            close_start(app);
            CLIENT_LABEL.to_string()
        }
        Err(error) => {
            eprintln!("[nini-desktop] cannot create client window: {error}");
            crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openClient"), &error.to_string());
            String::new()
        }
    }
}

/// Show the embedded start screen (no recent project / first launch).
pub fn open_start_window(app: &AppHandle) -> String {
    if let Some(window) = app.get_webview_window(START_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
        return START_LABEL.to_string();
    }
    let url = format!("{SHELL_SCHEME}://localhost/start.html");
    let parsed = match url::Url::parse(&url) {
        Ok(parsed) => parsed,
        Err(error) => {
            crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openStart"), &error.to_string());
            return String::new();
        }
    };
    let result = WebviewWindowBuilder::new(app, START_LABEL, WebviewUrl::CustomProtocol(parsed))
        .title(tr(app.state::<AppState>().lang(), "title.start"))
        .inner_size(760.0, 620.0)
        .min_inner_size(560.0, 460.0)
        .center()
        .theme(None)
        .initialization_script(crate::web_diag::script())
        .on_page_load(|window, payload| log_page_load(&window, &payload))
        .build();
    match result {
        Ok(window) => {
            let handle = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // Tray app: hide instead of quitting.
                    api.prevent_close();
                    let _ = handle.hide();
                }
            });
            START_LABEL.to_string()
        }
        Err(error) => {
            crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openStart"), &error.to_string());
            String::new()
        }
    }
}

fn close_start(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(START_LABEL) {
        let _ = window.destroy();
    }
}

/// Focus an existing client console, if one is open. Used by the host window's
/// 「远程」 machine switcher (the row `↗ <machine>（已打开）`) so switching back
/// to an already-open remote never re-seeds or reloads it.
pub fn focus_client_window(app: &AppHandle) -> Option<String> {
    let label = app
        .state::<AppState>()
        .labels_with_mode(WindowMode::Client)
        .into_iter()
        .find(|label| app.get_webview_window(label).is_some())?;
    focus_window(app, &label);
    Some(label)
}

fn focus_window(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn create_console_window(
    app: &AppHandle,
    label: &str,
    info: WindowInfo,
    remote: Option<&ClientRemote>,
) -> tauri::Result<WebviewWindow> {
    let script = init_script(app, &info, remote);
    let lang = app.state::<AppState>().lang();
    if std::env::var("NINI_DESKTOP_DUMP_SCRIPTS").map(|value| value == "1").unwrap_or(false) {
        // The bootstrap contains the connection record (a token / clientToken):
        // never print a credential, even under a QA env var.
        eprintln!(
            "[nini-desktop] window {label} mode={:?} remote={}\n{}",
            info.mode,
            remote.map(describe_remote).unwrap_or_else(|| "none".to_string()),
            redact_secrets(&script)
        );
    }
    let launch_hidden = std::env::args().any(|arg| arg == "--autostart");
    let url = format!("index.html?mode={}", info.mode.as_str());
    let mode = info.mode;
    let window_label = label.to_string();
    app.state::<AppState>().register_window(label, info.clone());

    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(url.into()))
        .title(window_title(&info, lang))
        .inner_size(1280.0, 860.0)
        .min_inner_size(960.0, 600.0)
        .center()
        .visible(!launch_hidden)
        // 主题交给页面：web 端解析出 light|dark 后通过 `set_theme` 通知窗口；
        // `None` 表示默认跟随系统，避免深色机器上启动瞬间闪一下。
        .theme(None)
        .initialization_script(crate::web_diag::script())
        .initialization_script(&script)
        .on_page_load(|window, payload| {
            log_page_load(&window, &payload);
            // Only a client window replays a deep link; a host window must never
            // pick up a remote pairing.
            if window.label() != CLIENT_LABEL {
                return;
            }
            if let Some(payload) = window
                .app_handle()
                .state::<AppState>()
                .pending_pair
                .lock()
                .ok()
                .and_then(|guard| guard.clone())
            {
                let _ = window.emit("nini://pair", payload);
            }
        });
    let window = match builder.build() {
        Ok(window) => window,
        Err(error) => {
            app.state::<AppState>().unregister_window(label);
            return Err(error);
        }
    };

    let handler_window = window.clone();
    let handler_app = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
            let files: Vec<String> = paths
                .iter()
                .map(|path| path.to_string_lossy().to_string())
                .collect();
            let _ = handler_window.emit("nini://files", json!({ "paths": files }));
        }
        WindowEvent::CloseRequested { api, .. } => match mode {
            // Client: closing only drops the socket. Let the window go.
            WindowMode::Client => {
                handler_app.state::<AppState>().unregister_window(&window_label);
                handler_app.state::<AppState>().set_last_client_open(false);
            }
            WindowMode::Host => {
                let others = handler_app
                    .state::<AppState>()
                    .host_window_count()
                    .saturating_sub(1);
                match host_close_action(others) {
                    // Another host window keeps the daemon alive; just close.
                    HostClose::Close => {
                        handler_app.state::<AppState>().unregister_window(&window_label);
                    }
                    // Last host window: hide the shell, keep the app (and the
                    // detached daemon) running. Never prompt.
                    HostClose::Hide => {
                        api.prevent_close();
                        let _ = handler_window.hide();
                        hint_hidden_to_tray(&handler_app);
                    }
                }
            }
        },
        WindowEvent::Destroyed => {
            // The user opening/closing the client window is tracked by
            // `CloseRequested` only: a window destroyed while the app is quitting
            // must keep `last_client_open` so the next launch restores it.
            handler_app.state::<AppState>().unregister_window(&window_label);
        }
        _ => {}
    });

    Ok(window)
}

/// What closing a host window does. Closing the **last** host window must never
/// touch the service: `nini serve --detach` owns its own lifetime, and the
/// window is only the shell in front of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HostClose {
    /// Other host windows remain: drop this window for real.
    Close,
    /// Last host window: hide it and stay in the tray.
    Hide,
}

/// `remaining_host_windows` is how many other host windows are still open.
fn host_close_action(remaining_host_windows: usize) -> HostClose {
    if remaining_host_windows == 0 {
        HostClose::Hide
    } else {
        HostClose::Close
    }
}

/// Once (ever) tell the user the app is still there and the service is untouched.
fn hint_hidden_to_tray(app: &AppHandle) {
    if !app.state::<AppState>().claim_tray_hint() {
        return;
    }
    let lang = app.state::<AppState>().lang();
    let title = tr(lang, "notify.hiddenToTray.title");
    let body = tr(lang, "notify.hiddenToTray.body");
    // Also printed: the banner cannot be screenshotted headlessly and is silent
    // when notifications are switched off, so QA reads the exact strings here.
    eprintln!("[nini-desktop][hiddenToTray] title={title:?} body={body:?}");
    let _ = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show();
}

/// Focus the first host window, or open one (project from recents/registry).
pub fn show_main(app: &AppHandle) {
    // A client console that was open when the app last quit comes back first:
    // that is the window the user was last working in. `nini_desktop_show_host`
    // (the client's 「本机」 button) keeps using `focus_or_open_host` below.
    let state = app.state::<AppState>();
    if state.settings_snapshot().last_client_open {
        if let Some(label) = state
            .labels_with_mode(WindowMode::Client)
            .into_iter()
            .next()
        {
            focus_window(app, &label);
            return;
        }
        if !state.client_process() && !state.recent_snapshot().machines.is_empty() {
            // Recreate it blank: the last connection is prefilled by the shell,
            // but a stored record cannot authenticate by itself (the token /
            // pairing code may have rotated), so do not auto-connect.
            open_client_window(app, None);
            return;
        }
    }
    focus_or_open_host(app);
}

/// Used by notification handling: `true` when the user can already see a window.
pub fn any_window_focused(app: &AppHandle) -> bool {
    app.webview_windows()
        .values()
        .any(|window| window.is_focused().unwrap_or(false) && window.is_visible().unwrap_or(false))
}

/// Rewrite the stored connection to the active workspace's token and reload.
/// Host-only: a client window must never receive the local token.
pub fn inject_connection(app: &AppHandle, window: &WebviewWindow) -> Result<(), String> {
    if window.label() == CLIENT_LABEL {
        return Ok(());
    }
    let service = app.state::<AppState>().service();
    let Some(token) = service.token() else {
        let lang = app.state::<AppState>().lang();
        return Err(copy::text(
            lang,
            "error.injectMissingToken",
            &[("path", &service.token_path().display().to_string())],
        ));
    };
    let token_json = serde_json::to_string(&token).unwrap_or_else(|_| "\"\"".to_string());
    let script = format!(
        "try {{\n\
         localStorage.setItem('{key}', JSON.stringify({{ mode: 'direct', baseUrl: 'http://127.0.0.1:{port}', token: {token_json} }}));\n\
         location.reload();\n\
         }} catch (error) {{}}\n",
        key = launch::HOST_STORAGE_KEY,
        port = service.port
    );
    window.eval(&script).map_err(|error| error.to_string())
}

/// After a workspace switch: every **host** console window gets the new token.
/// Client windows, the identity editor and the embedded operator pages are
/// skipped (reloading a client would point it at the local daemon).
pub fn reconnect_all(app: &AppHandle) {
    for label in app.state::<AppState>().labels_with_mode(WindowMode::Host) {
        if label == IDENTITY_LABEL || label == CONNECTORS_LABEL || label == IMPORT_LABEL || label == SCREEN_LABEL {
            continue;
        }
        let Some(window) = app.get_webview_window(&label) else {
            continue;
        };
        if let Err(error) = inject_connection(app, &window) {
            eprintln!("[nini-desktop] cannot reconnect {label}: {error}");
        }
    }
}

/// Serve the embedded operator pages. Only exact paths exist; there is no
/// filesystem mapping at all, so no path traversal is possible.
pub fn serve_shell(path: &str) -> tauri::http::Response<Vec<u8>> {
    let body: Vec<u8> = match path {
        "" | "/" | "/identity.html" | "/index.html" => IDENTITY_HTML.to_vec(),
        "/connectors.html" | "/connectors" => CONNECTORS_HTML.to_vec(),
        "/import.html" | "/import" => IMPORT_HTML.to_vec(),
        "/screen.html" | "/screen" => SCREEN_HTML.to_vec(),
        "/start.html" | "/start" => START_HTML.to_vec(),
        other => format!("not found: {other}\n").into_bytes(),
    };
    let status = if body.starts_with(b"not found") {
        404
    } else {
        200
    };
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Cache-Control", "no-store")
        .body(body)
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

/// Open (or focus) the workspace + identity editor window.
pub fn open_identity_window(app: &AppHandle, focus: Option<&str>) {
    let url = match focus {
        Some(anchor) => format!("{SHELL_SCHEME}://localhost/identity.html?focus={anchor}"),
        None => format!("{SHELL_SCHEME}://localhost/identity.html"),
    };
    if let Some(window) = app.get_webview_window(IDENTITY_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
        if let Some(anchor) = focus {
            let _ = window.emit("nini://identity-focus", json!({ "anchor": anchor }));
        }
        let _ = window.emit("nini://workspace", Value::Null);
        return;
    }

    let parsed = match url::Url::parse(&url) {
        Ok(parsed) => parsed,
        Err(error) => {
            crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openIdentity"), &error.to_string());
            return;
        }
    };
    let result = WebviewWindowBuilder::new(app, IDENTITY_LABEL, WebviewUrl::CustomProtocol(parsed))
        .title(tr(app.state::<AppState>().lang(), "title.identity"))
        .inner_size(820.0, 700.0)
        .min_inner_size(560.0, 460.0)
        .center()
        .theme(Some(tauri::Theme::Dark))
        .initialization_script(crate::web_diag::script())
        .on_page_load(|window, payload| log_page_load(&window, &payload))
        .build();
    if let Err(error) = result {
        crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openIdentity"), &error.to_string());
    }
}

/// Open (or focus) the connector market window.
pub fn open_connectors_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(CONNECTORS_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.emit("nini://connectors-refresh", Value::Null);
        return;
    }
    let url = format!("{SHELL_SCHEME}://localhost/connectors.html");
    let parsed = match url::Url::parse(&url) {
        Ok(parsed) => parsed,
        Err(error) => {
            crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openConnectors"), &error.to_string());
            return;
        }
    };
    let result = WebviewWindowBuilder::new(app, CONNECTORS_LABEL, WebviewUrl::CustomProtocol(parsed))
        .title(tr(app.state::<AppState>().lang(), "title.connectors"))
        .inner_size(960.0, 720.0)
        .min_inner_size(720.0, 520.0)
        .center()
        .theme(Some(tauri::Theme::Dark))
        .initialization_script(crate::web_diag::script())
        .on_page_load(|window, payload| log_page_load(&window, &payload))
        .build();
    if let Err(error) = result {
        crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openConnectors"), &error.to_string());
    }
}

/// Open (or focus) the computer-use screen preview window (T365).
///
/// Reads only `~/.nini/computer-use/last.png` via `screen.rs`; the window never
/// receives a path and the page's 暂停 button stops its polling timer.
pub fn open_screen_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(SCREEN_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.emit("nini://screen-refresh", Value::Null);
        return;
    }
    let url = format!("{SHELL_SCHEME}://localhost/screen.html");
    let parsed = match url::Url::parse(&url) {
        Ok(parsed) => parsed,
        Err(error) => {
            crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openScreen"), &error.to_string());
            return;
        }
    };
    let result = WebviewWindowBuilder::new(app, SCREEN_LABEL, WebviewUrl::CustomProtocol(parsed))
        .title(tr(app.state::<AppState>().lang(), "title.screen"))
        .inner_size(980.0, 720.0)
        .min_inner_size(640.0, 480.0)
        .center()
        .theme(Some(tauri::Theme::Dark))
        .initialization_script(crate::web_diag::script())
        .on_page_load(|window, payload| log_page_load(&window, &payload))
        .build();
    if let Err(error) = result {
        crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openScreen"), &error.to_string());
    }
}

/// Open (or focus) the opencode import window.
pub fn open_import_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(IMPORT_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.emit("nini://import-refresh", Value::Null);
        return;
    }
    let url = format!("{SHELL_SCHEME}://localhost/import.html");
    let parsed = match url::Url::parse(&url) {
        Ok(parsed) => parsed,
        Err(error) => {
            crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openImport"), &error.to_string());
            return;
        }
    };
    let result = WebviewWindowBuilder::new(app, IMPORT_LABEL, WebviewUrl::CustomProtocol(parsed))
        .title(tr(app.state::<AppState>().lang(), "title.import"))
        .inner_size(900.0, 760.0)
        .min_inner_size(680.0, 560.0)
        .center()
        .theme(Some(tauri::Theme::Dark))
        .initialization_script(crate::web_diag::script())
        .on_page_load(|window, payload| log_page_load(&window, &payload))
        .build();
    if let Err(error) = result {
        crate::tray::notify_error(app, tr(app.state::<AppState>().lang(), "error.openImport"), &error.to_string());
    }
}

/// `nini://pair...` deep link → open/update the client window.
pub fn dispatch_pair(app: &AppHandle, remote: ClientRemote) {
    eprintln!("[nini-desktop] deep link pair → machine={}", remote.machine_label());
    if let Ok(mut guard) = app.state::<AppState>().pending_pair.lock() {
        *guard = serde_json::to_value(&remote).ok();
    }
    open_client_window(app, Some(remote));
}

/// Handle `nini://` arguments (second launch and CLI-style opens). Returns the
/// number of URLs that were routed.
pub fn handle_args(app: &AppHandle, args: impl IntoIterator<Item = String>) -> usize {
    let mut handled = 0;
    for raw in args {
        match launch::classify_arg(&raw) {
            Some(launch::LaunchAction::Pair(remote)) => {
                dispatch_pair(app, remote);
                handled += 1;
            }
            Some(launch::LaunchAction::Project(path)) => {
                open_host_window(app, Some(path));
                handled += 1;
            }
            None => {}
        }
    }
    handled
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_host_window_says_it_has_no_project() {
        let script = host_bootstrap_script(None, 4096, Some("tok"), "default");
        assert!(
            script.contains("projectSelected: false"),
            "the web must know there is no project: {script}"
        );
        assert!(script.contains("project: \"\""), "no fake project path: {script}");
        assert!(
            !script.contains("localStorage.setItem('nini.web.connection'"),
            "an empty window must not seed a connection: {script}"
        );
        assert!(
            script.contains("localStorage.removeItem('nini.web.connection')"),
            "a stale local record is dropped: {script}"
        );
    }

    #[test]
    fn a_host_window_with_a_project_seeds_the_local_token() {
        let script = host_bootstrap_script(Some("/Users/example/nini"), 4096, Some("tok"), "default");
        assert!(script.contains("projectSelected: true"));
        assert!(script.contains("project: \"/Users/example/nini\""));
        assert!(
            script.contains("const KEY = 'nini.web.connection'"),
            "the preseed writes the host record: {script}"
        );
        assert!(script.contains("token: \"tok\""));
        assert!(script.contains("http://127.0.0.1:4096"));
        // A host bootstrap never carries a remote payload.
        assert!(!script.contains("nini.web.connection.client"));
    }

    #[test]
    fn a_blank_project_string_is_treated_as_no_project() {
        let script = host_bootstrap_script(Some("   "), 4096, None, "default");
        assert!(script.contains("projectSelected: false"));
        assert!(script.contains("project: \"\""));
    }

    #[test]
    fn closing_the_last_host_window_only_hides_it() {
        // No dialog, no service.stop: the last window hides to the tray and the
        // detached daemon keeps running.
        assert_eq!(host_close_action(0), HostClose::Hide);
    }

    #[test]
    fn closing_one_of_several_host_windows_really_closes_it() {
        assert_eq!(host_close_action(1), HostClose::Close);
        assert_eq!(host_close_action(5), HostClose::Close);
    }

    #[test]
    fn window_titles_follow_the_language() {
        let host = WindowInfo::host("/Users/example/nini");
        assert_eq!(window_title(&host, Lang::Zh), "Nini — 主机 · nini");
        assert_eq!(window_title(&host, Lang::En), "Nini — Host · nini");

        let empty = WindowInfo {
            mode: WindowMode::Host,
            project: None,
            machine: None,
        };
        assert_eq!(window_title(&empty, Lang::Zh), "Nini — 主机");
        assert_eq!(window_title(&empty, Lang::En), "Nini — Host");

        let client = WindowInfo::client(Some("mac-mini".to_string()));
        assert_eq!(window_title(&client, Lang::Zh), "Nini — 远程 · mac-mini");
        assert_eq!(window_title(&client, Lang::En), "Nini — Client · mac-mini");

        let blank_client = WindowInfo::client(None);
        assert_eq!(window_title(&blank_client, Lang::Zh), "Nini — 远程");
        assert_eq!(window_title(&blank_client, Lang::En), "Nini — Client");
    }

    #[test]
    fn a_host_window_title_never_says_client() {
        // The role is fixed at creation; the title must not drift with language.
        let host = WindowInfo::host("/tmp/project");
        for lang in [Lang::Zh, Lang::En] {
            let title = window_title(&host, lang);
            assert!(title.contains("主机") || title.contains("Host"), "{title}");
            assert!(!title.contains("远程") && !title.contains("Client"), "{title}");
        }
    }

    #[test]
    fn a_blank_client_window_keeps_history_but_never_auto_connects() {
        let info = WindowInfo::client(None);
        let script = client_init_script(&info, None);
        assert!(
            !script.contains("removeItem"),
            "the old record must survive for prefill: {script}"
        );
        assert!(
            script.contains("autoConnect=false"),
            "the script documents/records that it will not reconnect: {script}"
        );
        assert!(script.contains(AUTO_CONNECT_KEY), "{script}");
        assert!(script.contains(LAST_CLIENT_KEY), "the prefill copy is written: {script}");
        assert!(
            script.contains("localStorage.setItem('nini.web.connection.client', 'null')"),
            "the auto-connect path must find nothing: {script}"
        );
    }

    #[test]
    fn a_seeded_client_window_writes_the_record_and_may_reconnect() {
        let remote = ClientRemote {
            url: Some("http://mac-mini.local:4096".into()),
            token: Some("tok".into()),
            ..Default::default()
        };
        let info = WindowInfo::client(Some("mac-mini.local".into()));
        let script = client_init_script(&info, Some(&remote));
        assert!(script.contains("nini.web.connection.client"), "{script}");
        assert!(script.contains("mac-mini.local"), "{script}");
        assert!(
            script.contains("localStorage.setItem('nini.web.connection.client', JSON.stringify("),
            "a picked direct remote is seeded, not neutralised: {script}"
        );
        assert!(script.contains(AUTO_CONNECT_KEY), "{script}");
        // A reload caused by `reseed_client` (another remote) must win.
        assert!(script.contains(RESEED_KEY), "{script}");
        assert!(!script.contains("removeItem"), "{script}");
    }

    #[test]
    fn a_relay_record_is_only_a_prefill() {
        let remote = ClientRemote {
            relay: Some("wss://relay.example".into()),
            code: Some("ABCDE-FGHJK".into()),
            ..Default::default()
        };
        let info = WindowInfo::client(Some("relay.example".into()));
        let script = client_init_script(&info, Some(&remote));
        // The pairing address book needs the daemon's machine id, which only the
        // connect page can read, so the shell must not auto-connect a relay.
        assert!(!script.contains("removeItem"), "{script}");
        assert!(
            script.contains("localStorage.setItem('nini.desktop.lastClient', JSON.stringify("),
            "the relay record is the prefill copy: {script}"
        );
        assert!(
            script.contains("localStorage.setItem('nini.web.connection.client', 'null')"),
            "the auto-connect path stays empty: {script}"
        );
    }

    #[test]
    fn a_page_url_log_line_never_carries_a_query_or_token() {
        let plain = url::Url::parse("nini-shell://localhost/start.html").unwrap();
        assert_eq!(describe_page_url(&plain), "nini-shell://localhost/start.html");
        let with_query =
            url::Url::parse("nini-shell://localhost/identity.html?focus=secret&token=abc").unwrap();
        let shown = describe_page_url(&with_query);
        assert_eq!(shown, "nini-shell://localhost/identity.html?…");
        assert!(!shown.contains("secret"));
        assert!(!shown.contains("token"));
        assert!(!shown.contains("abc"));
    }

    #[test]
    fn script_dumps_never_contain_a_credential() {
        let remote = ClientRemote {
            relay: Some("wss://relay.example".into()),
            client_token: Some("super-secret-token-1234".into()),
            ..Default::default()
        };
        let script = client_init_script(&WindowInfo::client(None), Some(&remote));
        assert!(script.contains("super-secret-token-1234"), "precondition");
        let shown = redact_secrets(&script);
        assert!(!shown.contains("super-secret-token"), "{shown}");
        assert!(shown.contains("clientToken"), "the field name may stay: {shown}");
        // The host preseed shape (`token: "…"`) is redacted too.
        let host = host_bootstrap_script(Some("/tmp/p"), 4096, Some("host-token"), "default");
        assert!(!redact_secrets(&host).contains("host-token"));
        // The describe line never includes a credential.
        assert!(!describe_remote(&remote).contains("super-secret"));
    }
}
