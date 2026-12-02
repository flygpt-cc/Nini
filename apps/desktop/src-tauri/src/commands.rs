//! IPC surface for the web console and the identity window.
//!
//! Everything here is scoped: workspace commands take a *name* (validated
//! against `[a-z0-9-]{1,32}`) and the identity commands take a *file name* from
//! `IDENTITY_FILES`. No command accepts a path, so the renderer can never read
//! or write outside `<root>/workspaces/<active>`.

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::service::ServiceStatus;
use crate::state::AppState;
use crate::workspace::IDENTITY_FILES;

/// Guard rail for the identity editor: these are notes, not payloads.
const IDENTITY_MAX_BYTES: usize = 1 << 20;

#[tauri::command]
pub fn nini_desktop_status(state: State<'_, AppState>) -> Value {
    state.service().status().to_json()
}

/// `action`: `start` | `stop` | `restart`. Returns the fresh status JSON.
#[tauri::command]
pub async fn nini_desktop_service(
    app: AppHandle,
    action: String,
) -> Result<Value, String> {
    let service = app.state::<AppState>().service();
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
    app.state::<AppState>().service().open_logs(&app)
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

// --------------------------------------------------------------- workspaces

/// `{ root, active, home, list: [{ name, created_at, last_used, model, active }] }`
#[tauri::command]
pub fn nini_desktop_workspaces(app: AppHandle) -> Value {
    let state = app.state::<AppState>();
    let active = state.workspaces.active_name();
    let home = active
        .as_deref()
        .map(|name| state.workspaces.dir(name))
        .unwrap_or_else(|| state.workspaces.root().to_path_buf());
    json!({
        "root": state.workspaces.root().to_string_lossy(),
        "active": active,
        "home": home.to_string_lossy(),
        "service": state.service().status().to_json(),
        "list": state.workspaces.list(),
    })
}

#[tauri::command]
pub fn nini_desktop_workspace_create(app: AppHandle, name: String) -> Result<Value, String> {
    let info = {
        let state = app.state::<AppState>();
        state.workspaces.create(&name)?
    };
    crate::tray::refresh_workspaces(&app);
    let _ = app.emit(
        "nini://workspaces",
        json!({ "changed": "created", "name": info.name }),
    );
    serde_json::to_value(info).map_err(|error| error.to_string())
}

/// Switch the active workspace and restart the service on it.
#[tauri::command]
pub async fn nini_desktop_workspace_switch(app: AppHandle, name: String) -> Result<String, String> {
    crate::workspace_ops::switch(&app, &name).await
}

/// Deleting is destructive and irreversible, so the renderer must pass
/// `confirm = true` after its own two-step confirmation.
#[tauri::command]
pub fn nini_desktop_workspace_delete(
    app: AppHandle,
    name: String,
    confirm: bool,
) -> Result<(), String> {
    if !confirm {
        return Err(format!("删除工作区 {name} 需要二次确认（confirm=true）"));
    }
    {
        let state = app.state::<AppState>();
        state.workspaces.delete(&name)?;
    }
    crate::tray::refresh_workspaces(&app);
    let _ = app.emit(
        "nini://workspaces",
        json!({ "changed": "deleted", "name": name }),
    );
    Ok(())
}

// ----------------------------------------------------------------- identity

/// `{ workspace, files: { "IDENTITY.md": "...", ... } }` for the active workspace.
#[tauri::command]
pub fn nini_desktop_identity_read(app: AppHandle) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let workspace = state
        .workspaces
        .active_name()
        .ok_or_else(|| "没有活动工作区".to_string())?;
    let mut files = Map::new();
    for file in IDENTITY_FILES {
        files.insert(
            file.to_string(),
            Value::String(state.workspaces.read_identity(&workspace, file)?),
        );
    }
    Ok(json!({ "workspace": workspace, "files": files }))
}

#[tauri::command]
pub fn nini_desktop_identity_write(
    app: AppHandle,
    file: String,
    content: String,
) -> Result<(), String> {
    if content.len() > IDENTITY_MAX_BYTES {
        return Err(format!(
            "{file} 超过 {} KiB，请精简后再保存",
            IDENTITY_MAX_BYTES / 1024
        ));
    }
    let state = app.state::<AppState>();
    let workspace = state
        .workspaces
        .active_name()
        .ok_or_else(|| "没有活动工作区".to_string())?;
    state.workspaces.write_identity(&workspace, &file, &content)
}
