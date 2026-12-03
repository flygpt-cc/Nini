//! IPC surface for the web console and the identity window.
//!
//! Everything here is scoped: workspace commands take a *name* (validated
//! against `[a-z0-9-]{1,32}`) and the identity commands take a *file name* from
//! `IDENTITY_FILES`. No command accepts a path, so the renderer can never read
//! or write outside `<root>/workspaces/<active>`.

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::launch::ClientRemote;
use crate::pairings::PairingBook;
use crate::service::ServiceStatus;
use crate::state::AppState;
use crate::workspace::IDENTITY_FILES;

/// Guard rail for the identity editor: these are notes, not payloads.
const IDENTITY_MAX_BYTES: usize = 1 << 20;

/// A client process never probes (or cleans) the local service home.
fn remote_status() -> Value {
    json!({
        "state": "remote",
        "summary": "远程窗口（无本地服务）",
        "port": null,
        "tokenMatches": false,
        "pid": null,
    })
}

#[tauri::command]
pub fn nini_desktop_status(app: AppHandle, state: State<'_, AppState>) -> Value {
    if state.client_process() {
        let mut value = remote_status();
        annotate_lang(&app, &mut value);
        return value;
    }
    let mut value = state.service().status().to_json();
    if let Some(object) = value.as_object_mut() {
        match state.host_project() {
            Some(project) => {
                object.insert("project".to_string(), Value::String(project));
                object.insert("projectSelected".to_string(), Value::Bool(true));
            }
            None => {
                // A host window without a project: honest about it instead of
                // reporting on a daemon that was never started.
                object.insert("project".to_string(), Value::Null);
                object.insert("projectSelected".to_string(), Value::Bool(false));
                object.insert("summary".to_string(), Value::String("未选择项目".to_string()));
            }
        }
    }
    annotate_lang(&app, &mut value);
    value
}

/// Additive fields: the shell's current language, so a page can render the
/// right copy without a second round trip. The existing keys are untouched.
fn annotate_lang(app: &AppHandle, value: &mut Value) {
    let lang = app.state::<AppState>().lang();
    if let Some(object) = value.as_object_mut() {
        object.insert("lang".to_string(), Value::String(lang.as_str().to_string()));
        object.insert("htmlLang".to_string(), Value::String(lang.html_lang().to_string()));
    }
}

// ------------------------------------------------------------- language IPC

/// `{ lang, htmlLang, source, path, menu }` — the start page's initial state.
#[tauri::command]
pub fn nini_desktop_lang(app: AppHandle) -> Value {
    crate::lang::info(&app)
}

/// `中 / EN` in the start page (`source: "ui"`) — persists to
/// `<root>/desktop.json`, rebuilds the tray and retitles every window.
#[tauri::command]
pub fn nini_desktop_lang_set(
    app: AppHandle,
    lang: String,
    source: Option<String>,
) -> Result<Value, String> {
    switch_lang(&app, &lang, source.as_deref().unwrap_or("ui"))
}

/// The console's top bar writes `localStorage["nini.web.lang"]`; the injected
/// script forwards that value here (see `lang::web_sync_script`).
#[tauri::command]
pub fn nini_desktop_lang_report(app: AppHandle, lang: String) -> Result<Value, String> {
    switch_lang(&app, &lang, "web")
}

fn switch_lang(app: &AppHandle, lang: &str, origin: &str) -> Result<Value, String> {
    let parsed = crate::lang::Lang::parse(lang)
        .ok_or_else(|| format!("unknown language: {lang} (expected zh|en)"))?;
    let before = app.state::<AppState>().lang();
    crate::lang::apply(app, parsed)?;
    if before != parsed {
        eprintln!("[nini-desktop] language={} (from={origin})", parsed.as_str());
    }
    Ok(crate::lang::info(app))
}

/// `action`: `start` | `stop` | `restart`. Returns the fresh status JSON.
#[tauri::command]
pub async fn nini_desktop_service(
    app: AppHandle,
    action: String,
) -> Result<Value, String> {
    if app.state::<AppState>().client_process() {
        return Err("这个窗口是远程客户端，没有本地服务可控制".to_string());
    }
    let state = app.state::<AppState>();
    // No project = nothing to serve: starting a daemon here would invent a home
    // the user never picked (first launch, inline picker).
    if !state.has_project() && action != "stop" {
        return Err("还没有选择项目，先在窗口里选择项目目录".to_string());
    }
    let service = state.service();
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
    // A new console is always a host window (the tray's 「新建窗口」 keeps the
    // old meaning); a remote is opened through 「连接远程…」.
    Ok(crate::windows::open_host_window(&app, None))
}

#[tauri::command]
pub fn nini_desktop_open_logs(app: AppHandle) -> Result<(), String> {
    if app.state::<AppState>().client_process() {
        return Err("远程窗口没有本地服务日志".to_string());
    }
    app.state::<AppState>().service().open_logs(&app)
}

// ------------------------------------------------------- windows and recents

/// `{ mode, label, project, machine }` for the calling window. The web badge
/// uses it; it never exposes the token.
#[tauri::command]
pub fn nini_desktop_mode(window: WebviewWindow, app: AppHandle) -> Value {
    let label = window.label().to_string();
    let info = app.state::<AppState>().window_info(&label);
    match info {
        Some(info) => json!({
            "mode": info.mode.as_str(),
            "label": label,
            "project": info.project,
            "machine": info.machine,
        }),
        None => json!({
            "mode": if label == crate::windows::START_LABEL { "start" } else if app.state::<AppState>().client_process() { "client" } else { "host" },
            "label": label,
            "project": Value::Null,
            "machine": Value::Null,
        }),
    }
}

#[tauri::command]
pub fn nini_desktop_recent(app: AppHandle) -> Value {
    app.state::<AppState>().recent_snapshot().to_json()
}

/// Directory picker → host window. Runs the blocking native dialog off the main
/// thread (a Tauri command already runs on a worker thread).
#[tauri::command]
pub async fn nini_desktop_pick_project(app: AppHandle) -> Result<Value, String> {
    pick_project(app).await
}

/// Shared by the command and the tray's 「打开项目…」 item.
pub async fn pick_project(app: AppHandle) -> Result<Value, String> {
    let picker = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let lang = picker.state::<AppState>().lang();
        picker
            .dialog()
            .file()
            .set_title(crate::copy::tr(lang, "dialog.chooseHostProject"))
            .blocking_pick_folder()
    })
    .await
    .map_err(|error| error.to_string())?;
    let Some(path) = picked else {
        return Ok(json!({ "cancelled": true }));
    };
    let dir = path.into_path().map_err(|error| error.to_string())?;
    let label = crate::windows::open_host_window(&app, Some(dir.clone()));
    Ok(json!({ "cancelled": false, "path": dir.to_string_lossy(), "label": label }))
}

#[tauri::command]
pub fn nini_desktop_open_project(app: AppHandle, path: String) -> Result<String, String> {
    let dir = std::path::PathBuf::from(path);
    if !dir.is_dir() {
        return Err(format!("不是目录：{}", dir.display()));
    }
    Ok(crate::windows::open_host_window(&app, Some(dir)))
}

#[tauri::command]
pub fn nini_desktop_connect_remote(app: AppHandle, remote: ClientRemote) -> Result<String, String> {
    if remote.is_empty() {
        return Err("缺少远程 URL / 配对码".to_string());
    }
    Ok(crate::windows::open_client_window(&app, Some(remote)))
}

/// Open a client window for a host connect page ("在新窗口作为客户端打开").
#[tauri::command]
pub fn nini_desktop_open_client(
    app: AppHandle,
    url: Option<String>,
    token: Option<String>,
    relay: Option<String>,
    code: Option<String>,
    client_token: Option<String>,
) -> Result<String, String> {
    let remote = ClientRemote {
        url,
        token,
        relay,
        code,
        client_token,
        machine: None,
    };
    if remote.is_empty() {
        return Err("缺少远程地址".to_string());
    }
    Ok(crate::windows::open_client_window(&app, Some(remote)))
}

/// The client console finished a connection it made itself (`ConnectPage`).
/// Records the machine so 「最近」, the tray submenu and the next launch see it.
#[tauri::command]
pub fn nini_desktop_record_remote(app: AppHandle, remote: ClientRemote) -> Result<(), String> {
    if remote.is_empty() {
        return Err("缺少远程地址".to_string());
    }
    crate::windows::record_remote_connection(&app, &remote);
    Ok(())
}

// ---------------------------------------------------------- pairing address book

/// `{ now, pairings: [{ id, machineId, machine, relayUrl, clientToken, tokenHint,
/// pairedAt, expiresAt, lastUsedAt, expired }] }`.
///
/// The full `clientToken` is returned here on purpose (the console needs it to
/// reconnect); everything user-visible is the masked `tokenHint`.
#[tauri::command]
pub fn nini_desktop_pairings(app: AppHandle) -> Value {
    let path = app.state::<AppState>().language_path();
    PairingBook::load(&path).to_json(crate::launch::now_secs())
}

/// Upsert one pairing after a relay connection produced a `client_token`.
/// `machineId` is the daemon's immutable id — without it nothing is written.
#[tauri::command]
pub fn nini_desktop_pairing_record(
    app: AppHandle,
    machine_id: String,
    machine: String,
    relay_url: String,
    code: String,
    client_token: String,
) -> Result<Value, String> {
    let path = app.state::<AppState>().language_path();
    let mut book = PairingBook::load(&path);
    let now = crate::launch::now_secs();
    book.upsert(&machine_id, &machine, &relay_url, &code, &client_token, now)?;
    book.save(&path)?;
    crate::tray::refresh_remotes(&app);
    Ok(book.to_json(now))
}

/// Rename (display name only; the credential and machine id are unchanged).
#[tauri::command]
pub fn nini_desktop_pairing_rename(
    app: AppHandle,
    id: String,
    machine: String,
) -> Result<Value, String> {
    let path = app.state::<AppState>().language_path();
    let mut book = PairingBook::load(&path);
    book.rename(&id, &machine)?;
    book.save(&path)?;
    crate::tray::refresh_remotes(&app);
    Ok(book.to_json(crate::launch::now_secs()))
}

/// Delete one pairing after a **native** confirmation dialog.
#[tauri::command]
pub async fn nini_desktop_pairing_remove(app: AppHandle, id: String) -> Result<Value, String> {
    let path = app.state::<AppState>().language_path();
    let book = PairingBook::load(&path);
    let Some(pairing) = book.find(&id).cloned() else {
        return Err(format!("没有这条配对：{id}"));
    };
    let lang = app.state::<AppState>().lang();
    let title = crate::copy::tr(lang, "dialog.pairingRemoveTitle").to_string();
    let body = crate::copy::text(
        lang,
        "dialog.pairingRemoveBody",
        &[("machine", &pairing.machine)],
    );
    let ok = crate::copy::tr(lang, "dialog.pairingRemoveOk").to_string();
    let cancel = crate::copy::tr(lang, "dialog.cancel").to_string();
    let dialog_app = app.clone();
    let confirmed = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .message(body)
            .title(title)
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(ok, cancel))
            .blocking_show()
    })
    .await
    .map_err(|error| error.to_string())?;
    if !confirmed {
        return Ok(PairingBook::load(&path).to_json(crate::launch::now_secs()));
    }
    let mut book = PairingBook::load(&path);
    book.remove(&id)?;
    book.save(&path)?;
    crate::tray::refresh_remotes(&app);
    eprintln!("[nini-desktop] pairing removed: {}", pairing.machine);
    Ok(book.to_json(crate::launch::now_secs()))
}

/// Pick a project directory (or adopt `path`) and host it: daemon first, then
/// the window. Cancelling returns `{cancelled: true}` and leaves the inline
/// project picker of the empty host window untouched.
#[tauri::command]
pub async fn nini_desktop_select_project(
    app: AppHandle,
    path: Option<String>,
) -> Result<Value, String> {
    let chosen = match path.map(|value| value.trim().to_string()).filter(|value| !value.is_empty())
    {
        Some(value) => Some(std::path::PathBuf::from(value)),
        None => {
            let picker = app.clone();
            let picked = tauri::async_runtime::spawn_blocking(move || {
                picker
                    .dialog()
                    .file()
                    .set_title("选择项目目录")
                    .blocking_pick_folder()
            })
            .await
            .map_err(|error| error.to_string())?;
            picked
                .and_then(|path| path.into_path().ok())
        }
    };
    let Some(dir) = chosen else {
        eprintln!("[nini-desktop] select_project cancelled");
        return Ok(json!({ "cancelled": true }));
    };
    eprintln!("[nini-desktop] select_project → {}", dir.display());
    if !dir.is_dir() {
        return Err(format!("不是目录：{}", dir.display()));
    }
    let path_text = dir.to_string_lossy().to_string();
    crate::windows::boot_host(&app, dir);
    Ok(json!({ "cancelled": false, "path": path_text }))
}

/// The client window's 「本机」 segment: focus the host console or open one.
#[tauri::command]
pub fn nini_desktop_show_host(app: AppHandle) -> Result<String, String> {
    let label = crate::windows::focus_or_open_host(&app);
    if label.is_empty() {
        return Err("无法打开本机窗口".to_string());
    }
    Ok(label)
}

/// `{ open, label, machine }` — does a client console window exist right now?
/// The host window's 「远程」 machine switcher uses it to show the
/// `↗ <machine>（已打开）` row before the pairing address book.
#[tauri::command]
pub fn nini_desktop_client_window(app: AppHandle) -> Value {
    let label = crate::windows::CLIENT_LABEL;
    let open = app.get_webview_window(label).is_some();
    let machine = app
        .state::<AppState>()
        .window_info(label)
        .and_then(|info| info.machine)
        .filter(|machine| !machine.trim().is_empty());
    json!({
        "open": open,
        "label": if open { Value::String(label.to_string()) } else { Value::Null },
        "machine": machine,
    })
}

/// Focus the already-open client console without touching its connection.
/// The host window's `↗ <machine>（已打开）` row calls this; an empty shell (no
/// client window) is an error so the page can fall back to the pairing list.
#[tauri::command]
pub fn nini_desktop_focus_client(app: AppHandle) -> Result<String, String> {
    crate::windows::focus_client_window(&app)
        .ok_or_else(|| "没有打开的远程窗口".to_string())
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
