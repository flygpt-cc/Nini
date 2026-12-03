//! Window creation, focus helpers, the desktop bootstrap script and drag/drop.
//!
//! Two kinds of windows exist:
//! * `main` / `win-N` — the web console (`frontendDist`), bootstrapped with the
//!   active workspace's token.
//! * `identity` — the workspace + identity editor. It is served from a tiny
//!   in-process custom protocol (`nini-shell://`) that returns one embedded HTML
//!   page; a custom scheme registered by the app counts as a *local* origin for
//!   Tauri's IPC, so the page can call the `nini_desktop_identity_*` commands
//!   without exposing the asset protocol or any filesystem path.

use serde_json::{json, Value};
use tauri::{AppHandle, DragDropEvent, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::state::AppState;

/// Scheme of the embedded identity page (never `nini`, that is the deep link).
pub const SHELL_SCHEME: &str = "nini-shell";
pub const IDENTITY_LABEL: &str = "identity";
pub const CONNECTORS_LABEL: &str = "connectors";
pub const IMPORT_LABEL: &str = "import";
const IDENTITY_HTML: &[u8] = include_bytes!("identity_ui.html");
const CONNECTORS_HTML: &[u8] = include_bytes!("connectors_ui.html");
const IMPORT_HTML: &[u8] = include_bytes!("import_ui.html");

/// Injected before any page script runs. Seeds the console's connection record
/// with the local token so a first launch lands in the console instead of the
/// connect form. Relay pairings and non-local service URLs are left untouched;
/// a previous local record is refreshed so token rotation / a workspace switch
/// does not strand the window on a 401.
pub fn init_script(app: &AppHandle) -> String {
    let service = app.state::<AppState>().service();
    let port_text = service.port.to_string();
    let preseed = match &service.token() {
        Some(token) => format!(
            r#"try {{
  const KEY = 'nini.web.connection';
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
            token_json = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".to_string()),
        ),
        None => String::new(),
    };
    format!(
        "(function () {{\n\
         window.__NINI_DESKTOP__ = {{ shell: 'tauri', port: {port_text}, workspace: {workspace_json} }};\n\
         {preseed}\
         }})();\n",
        workspace_json = serde_json::to_string(
            &app.state::<AppState>()
                .workspaces
                .active_name()
                .unwrap_or_default()
        )
        .unwrap_or_else(|_| "\"\"".to_string())
    )
}

pub fn create_window(app: &AppHandle, label: &str) -> tauri::Result<WebviewWindow> {
    let script = init_script(app);
    // A login-item launch goes straight to the tray; don't steal focus.
    let launch_hidden = std::env::args().any(|arg| arg == "--autostart");
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .title("Nini")
        .inner_size(1280.0, 860.0)
        .min_inner_size(960.0, 600.0)
        .center()
        .visible(!launch_hidden)
        // 主题交给页面：web 端解析出 light|dark 后通过 `set_theme` 通知窗口；
        // `None` 表示默认跟随系统，避免深色机器上启动瞬间闪一下。
        .theme(None)
        .initialization_script(&script)
        .on_page_load(|window, _payload| {
            // A deep link may have arrived before this page existed.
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
        })
        .build()?;

    let handler_window = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
            let files: Vec<String> = paths
                .iter()
                .map(|path| path.to_string_lossy().to_string())
                .collect();
            let _ = handler_window.emit("nini://files", json!({ "paths": files }));
        }
        WindowEvent::CloseRequested { api, .. } => {
            // Tray apps stay alive with no visible window: hide instead of quit.
            api.prevent_close();
            let _ = handler_window.hide();
        }
        _ => {}
    });

    Ok(window)
}

pub fn show_window(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    if let Err(error) = create_window(app, label) {
        eprintln!("[nini-desktop] cannot create window {label}: {error}");
    }
}

pub fn show_main(app: &AppHandle) {
    show_window(app, "main");
}

/// Used by notification handling: `true` when the user can already see a window.
pub fn any_window_focused(app: &AppHandle) -> bool {
    app.webview_windows()
        .values()
        .any(|window| window.is_focused().unwrap_or(false) && window.is_visible().unwrap_or(false))
}

/// Rewrite the stored connection to the active workspace's token and reload.
/// Returns an error only when the script cannot be evaluated.
pub fn inject_connection(app: &AppHandle, window: &WebviewWindow) -> Result<(), String> {
    let service = app.state::<AppState>().service();
    let Some(token) = service.token() else {
        return Err(format!(
            "缺少 {}（工作区服务还没启动过）",
            service.token_path().display()
        ));
    };
    let token_json = serde_json::to_string(&token).unwrap_or_else(|_| "\"\"".to_string());
    let script = format!(
        "try {{\n\
         localStorage.setItem('nini.web.connection', JSON.stringify({{ mode: 'direct', baseUrl: 'http://127.0.0.1:{port}', token: {token_json} }}));\n\
         location.reload();\n\
         }} catch (error) {{}}\n",
        port = service.port
    );
    window.eval(&script).map_err(|error| error.to_string())
}

/// After a workspace switch: every console window gets the new token.
/// The identity editor is skipped — reloading it would drop unsaved edits.
pub fn reconnect_all(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if label == IDENTITY_LABEL || label == CONNECTORS_LABEL || label == IMPORT_LABEL {
            continue;
        }
        if let Err(error) = inject_connection(app, &window) {
            eprintln!("[nini-desktop] cannot reconnect {label}: {error}");
        }
    }
}

/// Serve the embedded identity page. Only `/` and `/identity.html` exist; there
/// is no filesystem mapping at all, so no path traversal is possible.
pub fn serve_shell(path: &str) -> tauri::http::Response<Vec<u8>> {
    let body: Vec<u8> = match path {
        "" | "/" | "/identity.html" | "/index.html" => IDENTITY_HTML.to_vec(),
        "/connectors.html" | "/connectors" => CONNECTORS_HTML.to_vec(),
        "/import.html" | "/import" => IMPORT_HTML.to_vec(),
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
///
/// `focus` is passed through as `?focus=new` so the page can put the cursor in
/// the "new workspace" field when opened from the tray's 「新建工作区…」 item.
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
        // The workspace list may have changed while the window was hidden.
        let _ = window.emit("nini://workspace", Value::Null);
        return;
    }

    let parsed = match url::Url::parse(&url) {
        Ok(parsed) => parsed,
        Err(error) => {
            crate::tray::notify_error(app, "无法打开编辑窗口", &error.to_string());
            return;
        }
    };
    let result = WebviewWindowBuilder::new(app, IDENTITY_LABEL, WebviewUrl::CustomProtocol(parsed))
        .title("Nini — 工作区与身份")
        .inner_size(820.0, 700.0)
        .min_inner_size(560.0, 460.0)
        .center()
        .theme(Some(tauri::Theme::Dark))
        .build();
    if let Err(error) = result {
        crate::tray::notify_error(app, "无法打开编辑窗口", &error.to_string());
    }
}

/// Open (or focus) the connector market window.
///
/// Same local-origin mechanism as the identity editor: the page is embedded in
/// the binary and served from `nini-shell://`, so its `nini_desktop_mcp_*` IPC
/// works without exposing any filesystem path.
pub fn open_connectors_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(CONNECTORS_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
        // Let the page re-read the live servers (the service may have restarted
        // on another workspace while the window was hidden).
        let _ = window.emit("nini://connectors-refresh", Value::Null);
        return;
    }
    let url = format!("{SHELL_SCHEME}://localhost/connectors.html");
    let parsed = match url::Url::parse(&url) {
        Ok(parsed) => parsed,
        Err(error) => {
            crate::tray::notify_error(app, "无法打开连接器窗口", &error.to_string());
            return;
        }
    };
    let result = WebviewWindowBuilder::new(app, CONNECTORS_LABEL, WebviewUrl::CustomProtocol(parsed))
        .title("Nini — 连接器")
        .inner_size(960.0, 720.0)
        .min_inner_size(720.0, 520.0)
        .center()
        .theme(Some(tauri::Theme::Dark))
        .build();
    if let Err(error) = result {
        crate::tray::notify_error(app, "无法打开连接器窗口", &error.to_string());
    }
}

/// Open (or focus) the opencode import window.
///
/// Third `nini-shell://` page: scan → pick sessions → import → report, all
/// through `nini_desktop_import_*`, which forwards to `/api/import/opencode`.
/// The desktop never reads `opencode.db` itself, so the CLI and this window
/// always agree on what was imported.
pub fn open_import_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(IMPORT_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
        // The service may have restarted on another workspace while hidden.
        let _ = window.emit("nini://import-refresh", Value::Null);
        return;
    }
    let url = format!("{SHELL_SCHEME}://localhost/import.html");
    let parsed = match url::Url::parse(&url) {
        Ok(parsed) => parsed,
        Err(error) => {
            crate::tray::notify_error(app, "无法打开导入窗口", &error.to_string());
            return;
        }
    };
    let result = WebviewWindowBuilder::new(app, IMPORT_LABEL, WebviewUrl::CustomProtocol(parsed))
        .title("Nini — 导入 opencode")
        .inner_size(900.0, 760.0)
        .min_inner_size(680.0, 560.0)
        .center()
        .theme(Some(tauri::Theme::Dark))
        .build();
    if let Err(error) = result {
        crate::tray::notify_error(app, "无法打开导入窗口", &error.to_string());
    }
}

/// `nini://pair?code=XXXXXX&relay=wss://...` → event payload.
pub fn parse_pair_url(raw: &str) -> Option<Value> {
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "nini" {
        return None;
    }
    if url.host_str()? != "pair" {
        return None;
    }
    let mut code: Option<String> = None;
    let mut relay: Option<String> = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "code" => code = Some(value.into_owned()),
            "relay" => relay = Some(value.into_owned()),
            _ => {}
        }
    }
    Some(json!({ "url": raw, "code": code, "relay": relay }))
}

/// Focus the main window, remember the payload for late windows and dispatch it
/// twice (immediately + after the page settles) since the console has no
/// listener during its first paint.
pub fn dispatch_pair(app: &AppHandle, payload: Value) {
    eprintln!("[nini-desktop] deep link → {}", payload);
    if let Ok(mut guard) = app.state::<AppState>().pending_pair.lock() {
        *guard = Some(payload.clone());
    }
    show_main(app);
    let _ = app.emit("nini://pair", payload.clone());

    let delayed = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let _ = delayed.emit("nini://pair", payload);
    });
}

/// Handle `nini://` arguments (second launch and CLI-style opens).
///
/// A protocol launch on Windows hands the URL to the exe as a plain argv entry,
/// and shells quote it inconsistently (`"nini://..."`, `--nini://...`), so every
/// argument is normalised before parsing; anything that is still not a `nini://`
/// URL is ignored.
pub fn handle_args(app: &AppHandle, args: impl IntoIterator<Item = String>) {
    for raw in args {
        let trimmed = raw.trim().trim_matches('"').trim_matches('\'');
        let candidate = trimmed.strip_prefix("--").unwrap_or(trimmed);
        if let Some(payload) = parse_pair_url(candidate) {
            dispatch_pair(app, payload);
        }
    }
}
