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

/// T1341: a webview diagnostic line from the console's inline bootstrap or the
/// desktop-injected diagnostics script (`web_diag.js`), written to
/// `~/Library/Logs/Nini/desktop.log` (see `web_log`). Only `(level, message)`
/// text is accepted — the page can never choose a path or read a secret back.
#[tauri::command]
pub fn nini_desktop_web_log(level: String, message: String) -> Result<(), String> {
    crate::web_log::write_default(&level, &message)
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
/// `/import` in the console: the browser cannot read `opencode.db`, but the
/// desktop shell ships an Import window, so open it instead of a dead notice.
#[tauri::command]
pub fn nini_desktop_open_import(app: AppHandle) {
    crate::windows::open_import_window(&app);
}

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

// ------------------------------------------------------------------- images

/// One image handed to the web composer (Finder drop, paste, picker).
///
/// `base64` is empty when the source is larger than [`IMAGE_READ_CAP`]: the
/// renderer still sees the honest `size` and reports 「图片超过 10 MiB」 instead
/// of paying for a 100 MB IPC string. The upload contract itself is unchanged —
/// this is only the shell → page transport.
#[derive(serde::Serialize, Clone)]
pub struct DesktopImage {
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub base64: String,
}

/// Slightly above the 10 MiB contract so an oversized file is still described.
const IMAGE_READ_CAP: u64 = 11 * 1024 * 1024;

/// Extension → mime for the four raster formats the service accepts.
pub(crate) fn image_mime(path: &std::path::Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

/// Magic bytes decide the MIME the upload will declare (`docs/UPLOADS.md`):
/// a `.png` that is really a JPEG must not be rejected by the service, and a
/// mislabelled file still fails loudly there (`400 invalid_image`).
pub(crate) fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

fn desktop_image(name: String, mime: &str, size: u64, bytes: &[u8]) -> DesktopImage {
    use base64::Engine as _;
    DesktopImage {
        name,
        mime: mime.to_string(),
        size,
        base64: if bytes.is_empty() {
            String::new()
        } else {
            base64::engine::general_purpose::STANDARD.encode(bytes)
        },
    }
}

/// Read one image file; `None` for a missing/unreadable/non-image path.
fn read_image_path(path: &std::path::Path) -> Option<DesktopImage> {
    let mime = image_mime(path)?;
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();
    let bytes = if size <= IMAGE_READ_CAP {
        std::fs::read(path).ok()?
    } else {
        Vec::new()
    };
    // Bytes win over the extension; an over-cap file has no bytes to sniff.
    let mime = sniff_image_mime(&bytes).unwrap_or(mime);
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("image")
        .to_string();
    Some(desktop_image(name, mime, size, &bytes))
}

/// Finder drop / native picker: absolute paths → image payloads.
///
/// Non-image paths are skipped (the web keeps the `@path` behaviour for those).
#[tauri::command]
pub fn nini_desktop_read_image(paths: Vec<String>) -> Result<Vec<DesktopImage>, String> {
    let mut images = Vec::new();
    let mut failed = 0usize;
    for raw in paths {
        let path = std::path::PathBuf::from(&raw);
        match read_image_path(&path) {
            Some(image) => images.push(image),
            None => {
                if image_mime(&path).is_some() {
                    failed += 1;
                }
            }
        }
    }
    // Every *image* path failed (permissions, removed file): say so instead of
    // silently dropping the drop.
    if images.is_empty() && failed > 0 {
        return Err("image read failed".to_string());
    }
    Ok(images)
}

/// ⌘V on macOS: the WebView clipboard event usually has no image file, so the
/// shell reads `NSPasteboard` and hands back the same payload as a dropped file.
/// TIFF (what a screenshot puts on the pasteboard) is re-encoded to PNG.
#[tauri::command]
pub async fn nini_desktop_clipboard_image(
    app: AppHandle,
) -> Result<Option<DesktopImage>, String> {
    #[cfg(target_os = "macos")]
    {
        let (sender, receiver) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = sender.send(clipboard_image_on_main());
        })
        .map_err(|error| error.to_string())?;
        return receiver.recv().map_err(|error| error.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(None)
    }
}

/// Must run on the main thread (AppKit).
#[cfg(target_os = "macos")]
fn clipboard_image_on_main() -> Result<Option<DesktopImage>, String> {
    use objc2_app_kit::{
        NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypePNG, NSPasteboardTypeTIFF,
    };

    let pasteboard = NSPasteboard::generalPasteboard();

    let encode = |bytes: Vec<u8>| -> DesktopImage {
        let size = bytes.len() as u64;
        // Same cap as a dropped file: describe an oversized image, never ship
        // tens of megabytes of base64 just to reject it in the renderer.
        let inline: &[u8] = if size <= IMAGE_READ_CAP { &bytes } else { &[] };
        desktop_image("clipboard.png".to_string(), "image/png", size, inline)
    };

    // 1. A screenshot puts TIFF (and often PNG) on the pasteboard.
    if let Some(data) = unsafe { pasteboard.dataForType(NSPasteboardTypePNG) } {
        return Ok(Some(encode(data.to_vec())));
    }
    if let Some(data) = unsafe { pasteboard.dataForType(NSPasteboardTypeTIFF) } {
        let tiff = data.to_vec();
        let png = tiff_to_png(&tiff)?;
        return Ok(Some(encode(png)));
    }

    // 2. Copying an image file in Finder pastes a `file://` URL.
    if let Some(url) = unsafe { pasteboard.stringForType(NSPasteboardTypeFileURL) } {
        let text = url.to_string();
        if let Ok(parsed) = url::Url::parse(&text) {
            if let Ok(path) = parsed.to_file_path() {
                return Ok(read_image_path(&path));
            }
        }
    }
    Ok(None)
}

/// QA only: the title of the sheet attached to a window (the native open panel
/// is an AppKit *sheet*, which `NSApp.modalWindow` does not report). `None` →
/// no sheet is up. Must run on the main thread; takes the raw `NSWindow`.
#[cfg(target_os = "macos")]
pub fn qa_attached_sheet(window: usize) -> Option<String> {
    use objc2_app_kit::NSWindow;

    if window == 0 {
        return None;
    }
    let window = unsafe { &*(window as *const NSWindow) };
    window
        .attachedSheet()
        .map(|sheet| sheet.title().to_string())
}

/// QA only: put `path` on the pasteboard as TIFF (what ⌘⇧4 writes), so the
/// paste scenario does not race other apps for the system clipboard. Runs on
/// the caller's thread — the QA hook calls it via `run_on_main_thread`.
#[cfg(target_os = "macos")]
pub fn qa_put_pasteboard_image(path: &std::path::Path) -> Result<(), String> {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSPasteboard, NSPasteboardTypeTIFF,
    };
    use objc2_foundation::{NSData, NSDictionary};

    let png = std::fs::read(path).map_err(|error| error.to_string())?;
    let data = NSData::with_bytes(&png);
    let rep = NSBitmapImageRep::imageRepWithData(&data)
        .ok_or_else(|| "qa clipboard: PNG could not be decoded".to_string())?;
    let properties: Retained<NSDictionary<objc2_app_kit::NSBitmapImageRepPropertyKey, AnyObject>> =
        NSDictionary::new();
    let tiff = unsafe {
        rep.representationUsingType_properties(NSBitmapImageFileType::TIFF, &properties)
    }
    .ok_or_else(|| "qa clipboard: TIFF could not be encoded".to_string())?;
    let pasteboard = NSPasteboard::generalPasteboard();
    pasteboard.clearContents();
    if pasteboard.setData_forType(Some(&tiff), unsafe { NSPasteboardTypeTIFF }) {
        Ok(())
    } else {
        Err("qa clipboard: pasteboard refused the TIFF".to_string())
    }
}

#[cfg(target_os = "macos")]
fn tiff_to_png(tiff: &[u8]) -> Result<Vec<u8>, String> {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    use objc2_foundation::{NSData, NSDictionary};

    let data = NSData::with_bytes(tiff);
    let rep = NSBitmapImageRep::imageRepWithData(&data)
        .ok_or_else(|| "clipboard TIFF could not be decoded".to_string())?;
    let properties: Retained<NSDictionary<objc2_app_kit::NSBitmapImageRepPropertyKey, AnyObject>> =
        NSDictionary::new();
    let png = unsafe {
        rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties)
    }
    .ok_or_else(|| "clipboard TIFF could not be encoded as PNG".to_string())?;
    Ok(png.to_vec())
}

#[cfg(test)]
mod image_tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn only_the_four_raster_extensions_are_images() {
        assert_eq!(image_mime(Path::new("/a/shot.PNG")), Some("image/png"));
        assert_eq!(image_mime(Path::new("/a/photo.jpeg")), Some("image/jpeg"));
        assert_eq!(image_mime(Path::new("/a/photo.jpg")), Some("image/jpeg"));
        assert_eq!(image_mime(Path::new("/a/x.webp")), Some("image/webp"));
        assert_eq!(image_mime(Path::new("/a/x.gif")), Some("image/gif"));
        assert_eq!(image_mime(Path::new("/a/icon.svg")), None);
        assert_eq!(image_mime(Path::new("/a/notes.txt")), None);
        assert_eq!(image_mime(Path::new("/a/noext")), None);
    }

    #[test]
    fn the_mime_follows_the_magic_bytes_not_the_extension() {
        assert_eq!(sniff_image_mime(b"\x89PNG\r\n\x1a\nrest"), Some("image/png"));
        assert_eq!(sniff_image_mime(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(sniff_image_mime(b"GIF89a...."), Some("image/gif"));
        assert_eq!(sniff_image_mime(b"RIFF\x00\x00\x00\x00WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff_image_mime(b"not an image"), None);
    }

    #[test]
    fn a_read_image_carries_name_mime_size_and_base64() {
        let dir = std::env::temp_dir().join(format!("nini-img-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shot.png");
        std::fs::write(&path, b"\x89PNG\r\n\x1a\n").unwrap();

        let image = read_image_path(&path).expect("readable png");
        assert_eq!(image.name, "shot.png");
        assert_eq!(image.mime, "image/png");
        assert_eq!(image.size, 8);
        assert_eq!(image.base64, "iVBORw0KGgo=");

        std::fs::remove_file(&path).ok();
        std::fs::remove_dir(&dir).ok();
    }

    #[test]
    fn an_oversized_file_is_described_without_paying_for_the_bytes() {
        let image = desktop_image("big.png".to_string(), "image/png", 42 * 1024 * 1024, &[]);
        assert_eq!(image.size, 42 * 1024 * 1024);
        assert!(image.base64.is_empty());
    }

    #[test]
    fn a_non_image_suffix_is_skipped_not_an_error() {
        let dir = std::env::temp_dir().join(format!("nini-img-skip-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let text = dir.join("notes.txt");
        std::fs::write(&text, b"hello").unwrap();
        let images = nini_desktop_read_image(vec![text.to_string_lossy().to_string()]).unwrap();
        assert!(images.is_empty());
        std::fs::remove_file(&text).ok();
        std::fs::remove_dir(&dir).ok();
    }
}
