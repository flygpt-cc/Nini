//! Small IPC surface for the web console (optional; the shell works without it).

use tauri::{AppHandle, Manager, State};

use crate::service::ServiceStatus;
use crate::state::AppState;

#[tauri::command]
pub fn nini_desktop_status(state: State<'_, AppState>) -> serde_json::Value {
    state.service.status().to_json()
}

/// `action`: `start` | `stop` | `restart`. Returns the fresh status JSON.
#[tauri::command]
pub async fn nini_desktop_service(
    app: AppHandle,
    action: String,
) -> Result<serde_json::Value, String> {
    let service = app.state::<AppState>().service.clone();
    match action.as_str() {
        "start" => {
            service.start(&app).await?;
        }
        "stop" => {
            service.stop(&app).await?;
        }
        "restart" => {
            let _ = service.stop(&app).await;
            service.start(&app).await?;
        }
        other => return Err(format!("unknown action: {other}")),
    }
    let status: ServiceStatus = service.status();
    crate::tray::refresh(&app, &status);
    Ok(status.to_json())
}

#[tauri::command]
pub fn nini_desktop_new_window(app: AppHandle) -> Result<String, String> {
    let state = app.state::<AppState>();
    let seq = state
        .window_seq
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let label = format!("win-{seq}");
    crate::windows::create_window(&app, &label).map_err(|error| error.to_string())?;
    Ok(label)
}

#[tauri::command]
pub fn nini_desktop_open_logs(app: AppHandle) -> Result<(), String> {
    app.state::<AppState>().service.open_logs(&app)
}

/// Write a PNG of the main window's web content. No TCC permission required
/// because the render happens in-process (`WKWebView.takeSnapshot`).
#[tauri::command]
pub fn nini_desktop_snapshot(app: AppHandle, path: String) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window is gone".to_string())?;
    crate::snapshot::capture(&window, std::path::Path::new(&path))
}
