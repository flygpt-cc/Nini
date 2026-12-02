//! Window creation, focus helpers, the desktop bootstrap script and drag/drop.

use serde_json::{json, Value};
use tauri::{AppHandle, DragDropEvent, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::state::AppState;

/// Injected before any page script runs. Seeds the console's connection record
/// with the local token so a first launch lands in the console instead of the
/// connect form. Relay pairings and non-local service URLs are left untouched;
/// a previous local record is refreshed so token rotation / a new `NINI_HOME`
/// does not strand the window on a 401.
pub fn init_script(app: &AppHandle) -> String {
    let state = app.state::<AppState>();
    let port = state.service.port;
    let token = state.service.token();
    let port_text = port.to_string();
    let preseed = match &token {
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
         window.__NINI_DESKTOP__ = {{ shell: 'tauri', port: {port_text} }};\n\
         {preseed}\
         }})();\n"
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
        .theme(Some(tauri::Theme::Dark))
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
pub fn handle_args(app: &AppHandle, args: impl IntoIterator<Item = String>) {
    for arg in args {
        if let Some(payload) = parse_pair_url(&arg) {
            dispatch_pair(app, payload);
        }
    }
}
