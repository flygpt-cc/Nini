//! Menu-bar presence: status line, service actions, workspace submenu, toggles
//! and extra windows.

use tauri::menu::{
    CheckMenuItem, Menu, MenuEvent, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu,
};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::GlobalShortcutExt;
use tauri_plugin_notification::NotificationExt;

use crate::copy::{self, tr};
use crate::lang::{self, Lang};
use crate::launch::ClientRemote;
use crate::pairings::PairingBook;
use crate::service::ServiceStatus;
use crate::state::AppState;
use crate::windows;

pub const SHORTCUT: &str = "CmdOrCtrl+Shift+N";
/// Dynamic workspace entries are `ws:<name>`; the two actions are fixed ids.
const WS_PREFIX: &str = "ws:";
const WS_NEW: &str = "ws-new";
const WS_EDIT: &str = "ws-edit-identity";
/// 「最近的远程」 entries are the pairing address book: `pairing:<pair_id>`.
const PAIRING_PREFIX: &str = "pairing:";
/// The tray lists at most this many pairings (the file keeps all of them).
pub const PAIRING_MENU_LIMIT: usize = 8;

#[derive(Clone)]
pub struct TrayItems {
    pub menu: Menu<Wry>,
    pub status: MenuItem<Wry>,
    pub start: MenuItem<Wry>,
    pub stop: MenuItem<Wry>,
    pub restart: MenuItem<Wry>,
    pub logs: MenuItem<Wry>,
    pub host_menu: Submenu<Wry>,
    pub workspace_menu: Submenu<Wry>,
    /// 「最近的远程」 — rebuilt whenever a connection is recorded.
    pub remote_menu: Submenu<Wry>,
    pub shortcut: CheckMenuItem<Wry>,
    pub autostart: CheckMenuItem<Wry>,
}

/// One row of 「最近的远程」, built without any native handle so the shape
/// (limit, label, empty placeholder) is unit-testable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteMenuRow {
    pub id: String,
    pub label: String,
    pub enabled: bool,
}

/// The rows the tray should show: the pairing address book, newest first, at
/// most `PAIRING_MENU_LIMIT`, or one disabled 「（无）」 when nothing is paired.
/// Labels are `machine · 已配对 / 已过期` and never contain the token.
pub fn pairing_menu_rows(
    lang: Lang,
    pairings: &[crate::pairings::Pairing],
    now: u64,
) -> Vec<RemoteMenuRow> {
    let rows: Vec<RemoteMenuRow> = pairings
        .iter()
        .take(PAIRING_MENU_LIMIT)
        .map(|entry| RemoteMenuRow {
            id: format!("{PAIRING_PREFIX}{}", entry.id),
            label: entry.label(lang, now),
            enabled: true,
        })
        .collect();
    if rows.is_empty() {
        return vec![RemoteMenuRow {
            id: format!("{PAIRING_PREFIX}-"),
            label: tr(lang, "tray.recentRemote.empty").to_string(),
            enabled: false,
        }];
    }
    rows
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let (menu, items) = build_menu(app)?;

    // macOS wants a monochrome template image (the system recolours it for light
    // / dark menu bars); Windows and Linux show the icon as-is, so they get the
    // colour logo — a black template glyph is invisible on a dark taskbar.
    #[cfg(target_os = "macos")]
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;
    #[cfg(not(target_os = "macos"))]
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))?;

    let builder = TrayIconBuilder::with_id("nini")
        .tooltip(tooltip_text(app))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(on_menu_event)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                windows::show_main(tray.app_handle());
            }
        });
    // `icon_templated` is the macOS switch (the system recolours the glyph);
    // elsewhere the icon is drawn verbatim, so the colour logo is used.
    #[cfg(target_os = "macos")]
    let builder = builder.icon_templated(icon);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.icon(icon);
    builder.build(app)?;

    store_items(app, items);

    let initial = if app.state::<AppState>().client_process() {
        None
    } else {
        Some(app.state::<AppState>().service().status())
    };
    if let Some(status) = initial {
        refresh(app, &status);
    } else {
        refresh_remote(app);
    }
    Ok(())
}

/// Swap the whole menu for a freshly built one (every label goes through the
/// copy table, so a language switch is a rebuild). `TrayIcon::set_menu` is the
/// cheap path; if the platform refuses it, the icon is recreated from scratch.
pub fn rebuild(app: &AppHandle) {
    let (menu, items) = match build_menu(app) {
        Ok(built) => built,
        Err(error) => {
            eprintln!("[nini-desktop] cannot rebuild the tray menu: {error}");
            return;
        }
    };
    let mut swapped = false;
    if let Some(tray) = app.tray_by_id("nini") {
        if tray.set_menu(Some(menu.clone())).is_ok() {
            swapped = true;
        }
    }
    if swapped {
        store_items(app, items);
    } else {
        eprintln!("[nini-desktop] set_menu unavailable, recreating the tray");
        let _ = app.remove_tray_by_id("nini");
        store_items(app, items);
        if let Err(error) = create(app) {
            eprintln!("[nini-desktop] cannot recreate the tray: {error}");
            return;
        }
    }
    if let Some(tray) = app.tray_by_id("nini") {
        let _ = tray.set_tooltip(Some(tooltip_text(app)));
    }
    if app.state::<AppState>().client_process() {
        refresh_remote(app);
    } else {
        let status = app.state::<AppState>().service().status();
        refresh(app, &status);
    }
    if std::env::var("NINI_DESKTOP_DUMP_MENU").map(|value| value == "1").unwrap_or(false) {
        eprintln!("[nini-desktop] tray menu (rebuilt): {}", dump_menu(app));
    }
}

fn store_items(app: &AppHandle, items: TrayItems) {
    if let Ok(mut guard) = app.state::<AppState>().items.lock() {
        *guard = Some(items);
    }
}

/// Build the menu in the current language. Kept separate from `create` so the
/// same construction path serves the first tray and every language switch.
fn build_menu(app: &AppHandle) -> tauri::Result<(Menu<Wry>, TrayItems)> {
    let lang = app.state::<AppState>().lang();
    let open = MenuItem::with_id(app, "open", tr(lang, "tray.open"), true, None::<&str>)?;
    let open_project =
        MenuItem::with_id(app, "open-project", tr(lang, "tray.openProject"), true, None::<&str>)?;
    let connect_remote = MenuItem::with_id(
        app,
        "connect-remote",
        tr(lang, "tray.connectRemote"),
        true,
        None::<&str>,
    )?;
    // The line text is rewritten by `refresh` with the live status; the first
    // paint must not be empty, so it starts on the same placeholder as before.
    let status = MenuItem::with_id(
        app,
        "status",
        copy::text(lang, "status.stopped", &[("port", "4096")]),
        false,
        None::<&str>,
    )?;
    let start = MenuItem::with_id(app, "start", tr(lang, "tray.startService"), true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", tr(lang, "tray.stopService"), false, None::<&str>)?;
    let restart =
        MenuItem::with_id(app, "restart", tr(lang, "tray.restartService"), false, None::<&str>)?;
    let logs = MenuItem::with_id(app, "logs", tr(lang, "tray.openLogs"), true, None::<&str>)?;
    let connectors =
        MenuItem::with_id(app, "connectors", tr(lang, "tray.connectors"), true, None::<&str>)?;
    let import_opencode = MenuItem::with_id(
        app,
        "import-opencode",
        tr(lang, "tray.importOpencode"),
        true,
        None::<&str>,
    )?;
    let screen_preview = MenuItem::with_id(
        app,
        "screen-preview",
        tr(lang, "tray.screen"),
        true,
        None::<&str>,
    )?;
    let new_window =
        MenuItem::with_id(app, "new-window", tr(lang, "tray.newWindow"), true, None::<&str>)?;
    let connect_local = MenuItem::with_id(
        app,
        "connect-local",
        tr(lang, "tray.connectLocal"),
        true,
        None::<&str>,
    )?;
    let about = MenuItem::with_id(app, "about", tr(lang, "tray.about"), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", tr(lang, "tray.quit"), true, None::<&str>)?;

    // Service controls only make sense for a host; they live in a dedicated
    // submenu so a client-only session never grows a "start local service" item
    // at the top level.
    let host_menu = Submenu::with_id(app, "host-service", tr(lang, "tray.hostService"), true)?;
    for item in [&status, &start, &stop, &restart, &logs] {
        host_menu.append(item)?;
    }

    // The submenu is rebuilt in place on every workspace change, so its handle
    // must survive into `TrayItems`.
    let workspace_menu = Submenu::with_id(app, "workspace", tr(lang, "tray.workspaces"), true)?;
    fill_workspace_menu(app, &workspace_menu)?;

    // 「最近的远程」: the last connected machines, straight from
    // `desktop-recent.json` (loaded at startup), so a restart still lists them.
    let remote_menu = Submenu::with_id(app, "recent-remote", tr(lang, "tray.recentRemote"), true)?;
    fill_remote_menu(app, &remote_menu)?;

    // 语言 / Language: the native entry point for the same switch the web top
    // bar offers. Checked item = the active language.
    let language_menu = Submenu::with_id(app, "language", tr(lang, "tray.language"), true)?;
    let language_zh = CheckMenuItem::with_id(
        app,
        "lang-zh",
        tr(lang, "tray.language.zh"),
        true,
        lang == Lang::Zh,
        None::<&str>,
    )?;
    let language_en = CheckMenuItem::with_id(
        app,
        "lang-en",
        tr(lang, "tray.language.en"),
        true,
        lang == Lang::En,
        None::<&str>,
    )?;
    language_menu.append(&language_zh)?;
    language_menu.append(&language_en)?;

    let settings = app.state::<AppState>().settings_snapshot();
    let shortcut = CheckMenuItem::with_id(
        app,
        "shortcut",
        copy::text(lang, "tray.shortcut", &[("shortcut", SHORTCUT)]),
        true,
        settings.global_shortcut,
        None::<&str>,
    )?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        tr(lang, "tray.autostart"),
        true,
        autostart_enabled(app).unwrap_or(settings.autostart),
        None::<&str>,
    )?;

    let menu = Menu::with_items(
        app,
        &[
            &open,
            &open_project,
            &connect_remote,
            &remote_menu,
            &new_window,
            &PredefinedMenuItem::separator(app)?,
            &host_menu,
            &connectors,
            &screen_preview,
            &import_opencode,
            &PredefinedMenuItem::separator(app)?,
            &workspace_menu,
            &connect_local,
            &PredefinedMenuItem::separator(app)?,
            &language_menu,
            &shortcut,
            &autostart,
            &PredefinedMenuItem::separator(app)?,
            &about,
            &quit,
        ],
    )?;

    Ok((
        menu.clone(),
        TrayItems {
            menu,
            status,
            start,
            stop,
            restart,
            logs,
            host_menu,
            workspace_menu,
            remote_menu,
            shortcut,
            autostart,
        },
    ))
}

/// Tooltip for the tray icon: `Nini` until a status is known.
fn tooltip_text(app: &AppHandle) -> String {
    let lang = app.state::<AppState>().lang();
    if app.state::<AppState>().client_process() || !app.state::<AppState>().has_project() {
        return tr(lang, "tooltip.noProject").to_string();
    }
    copy::text(
        lang,
        "tooltip.status",
        &[("summary", &status_text(lang, &app.state::<AppState>().service().status()))],
    )
}

/// `● 运行中 :4096` / `● Running :4096`, from the live status. `ServiceStatus`'s
/// own `summary()` stays Chinese because it is also handed to the webview.
fn status_text(lang: Lang, status: &ServiceStatus) -> String {
    let port = status.port.to_string();
    let key = match status.state() {
        "running" => "status.running",
        "auth-mismatch" => "status.authMismatch",
        "foreign" => "status.foreign",
        _ => "status.stopped",
    };
    copy::text(lang, key, &[("port", &port)])
}


/// Rebuild the children of the workspace submenu: one check item per workspace
/// (checked = active), then `新建…` and `编辑身份…`.
pub fn fill_workspace_menu(app: &AppHandle, submenu: &Submenu<Wry>) -> tauri::Result<()> {
    for item in submenu.items()? {
        let _ = submenu.remove(&item);
    }
    let state = app.state::<AppState>();
    let lang = state.lang();
    for info in state.workspaces.list() {
        let label = if info.active {
            format!("✓ {}", info.name)
        } else {
            format!("   {}", info.name)
        };
        let item = CheckMenuItem::with_id(
            app,
            format!("{WS_PREFIX}{}", info.name),
            label,
            true,
            info.active,
            None::<&str>,
        )?;
        submenu.append(&item)?;
    }
    submenu.append(&PredefinedMenuItem::separator(app)?)?;
    submenu.append(&MenuItem::with_id(
        app,
        WS_NEW,
        tr(lang, "tray.wsNew"),
        true,
        None::<&str>,
    )?)?;
    submenu.append(&MenuItem::with_id(
        app,
        WS_EDIT,
        tr(lang, "tray.wsEdit"),
        true,
        None::<&str>,
    )?)?;
    Ok(())
}

/// Rebuild the submenu after a create/delete/switch.
pub fn refresh_workspaces(app: &AppHandle) {
    let submenu = app
        .state::<AppState>()
        .items
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|items| items.workspace_menu.clone()));
    if let Some(submenu) = submenu {
        if let Err(error) = fill_workspace_menu(app, &submenu) {
            eprintln!("[nini-desktop] cannot refresh workspace menu: {error}");
        }
    }
}

/// Replace 「最近的远程」 with the current pairing address book.
pub fn fill_remote_menu(app: &AppHandle, submenu: &Submenu<Wry>) -> tauri::Result<()> {
    for item in submenu.items()? {
        let _ = submenu.remove(&item);
    }
    let state = app.state::<AppState>();
    let book = PairingBook::load(&state.language_path());
    let rows = pairing_menu_rows(state.lang(), &book.pairings, crate::launch::now_secs());
    for row in rows {
        submenu.append(&MenuItem::with_id(app, row.id, row.label, row.enabled, None::<&str>)?)?;
    }
    Ok(())
}

/// Called after a connection is recorded so the tray lists it immediately.
pub fn refresh_remotes(app: &AppHandle) {
    let submenu = app
        .state::<AppState>()
        .items
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|items| items.remote_menu.clone()));
    if let Some(submenu) = submenu {
        if let Err(error) = fill_remote_menu(app, &submenu) {
            eprintln!("[nini-desktop] cannot refresh recent remotes: {error}");
        }
    }
}

/// Rewrite the status line and enable only the actions that make sense.
pub fn refresh(app: &AppHandle, status: &ServiceStatus) {
    let items = app
        .state::<AppState>()
        .items
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    let Some(items) = items else { return };
    let lang = app.state::<AppState>().lang();

    if app.state::<AppState>().client_process() {
        refresh_remote_items(app, &items);
        return;
    }

    // No project yet (first launch, inline picker): there is no daemon to name,
    // so say exactly that instead of a port that belongs to a workspace.
    if !app.state::<AppState>().has_project() {
        let _ = items.status.set_text(tr(lang, "status.noProject"));
        let _ = items.start.set_enabled(false);
        let _ = items.stop.set_enabled(false);
        let _ = items.restart.set_enabled(false);
        let _ = items.logs.set_enabled(false);
        if let Some(tray) = app.tray_by_id("nini") {
            let _ = tray.set_tooltip(Some(tr(lang, "tooltip.noProject")));
        }
        return;
    }
    let _ = items.logs.set_enabled(true);

    let summary = status_text(lang, status);
    let _ = items.status.set_text(summary.clone());
    let running = status.state() == "running";
    let _ = items.start.set_enabled(!running);
    let _ = items.stop.set_enabled(running);
    let _ = items.restart.set_enabled(running);

    if let Some(tray) = app.tray_by_id("nini") {
        let _ = tray.set_tooltip(Some(copy::text(
            lang,
            "tooltip.status",
            &[("summary", &summary)],
        )));
    }
}

/// A client-only process has no daemon: disable the whole host service group.
pub fn refresh_remote(app: &AppHandle) {
    let items = app
        .state::<AppState>()
        .items
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    if let Some(items) = items {
        refresh_remote_items(app, &items);
    }
}

fn refresh_remote_items(app: &AppHandle, items: &TrayItems) {
    let lang = app.state::<AppState>().lang();
    let _ = items.status.set_text(tr(lang, "status.remote"));
    let _ = items.start.set_enabled(false);
    let _ = items.stop.set_enabled(false);
    let _ = items.restart.set_enabled(false);
    let _ = items.host_menu.set_enabled(false);
}

/// Flat text rendering of the live tray menu, for logs and QA
/// (`NINI_DESKTOP_DUMP_MENU=1`). Submenus are inlined as `title > [child, ...]`
/// so "the workspace submenu exists and has the right entries" is checkable
/// without clicking anything.
pub fn dump_menu(app: &AppHandle) -> String {
    let items = app
        .state::<AppState>()
        .items
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    let Some(items) = items else {
        return String::from("(tray not ready)");
    };
    let mut parts: Vec<String> = Vec::new();
    let Ok(entries) = items.menu.items() else {
        return String::from("(unreadable menu)");
    };
    for entry in entries {
        match entry {
            MenuItemKind::Submenu(submenu) => {
                let children = submenu
                    .items()
                    .map(|list| {
                        list.iter()
                            .filter_map(|child| match child {
                                MenuItemKind::Check(check) => check.text().ok(),
                                MenuItemKind::MenuItem(item) => item.text().ok(),
                                MenuItemKind::Predefined(_) => Some(String::from("---")),
                                _ => None,
                            })
                            .collect::<Vec<_>>()
                            .join(" / ")
                    })
                    .unwrap_or_default();
                parts.push(format!(
                    "{} > [{}]",
                    submenu.text().unwrap_or_default(),
                    children
                ));
            }
            MenuItemKind::Check(check) => parts.push(check.text().unwrap_or_default()),
            MenuItemKind::MenuItem(item) => parts.push(item.text().unwrap_or_default()),
            MenuItemKind::Predefined(_) => parts.push(String::from("---")),
            _ => {}
        }
    }
    parts.join(" | ")
}

fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    activate(app, event.id().as_ref());
}

/// One menu activation, by id. Split out of the event handler so QA can drive
/// the real click path (`NINI_DESKTOP_LANG_SET` → the 语言 item) without a
/// pointer, and so every id stays in one match.
pub fn activate(app: &AppHandle, id: &str) {
    let id = id.to_string();
    let lang = app.state::<AppState>().lang();
    if let Some(name) = id.strip_prefix(WS_PREFIX) {
        let name = name.to_string();
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            match crate::workspace_ops::switch(&handle, &name).await {
                Ok(message) => eprintln!("[nini-desktop] {message}"),
                Err(error) => notify_error(&handle, tr(lang, "error.switchWorkspace"), &error),
            }
        });
        return;
    }
    if let Some(pairing_id) = id.strip_prefix(PAIRING_PREFIX) {
        let pairing_id = pairing_id.to_string();
        let state = app.state::<AppState>();
        let path = state.language_path();
        let mut book = PairingBook::load(&path);
        let Some(pairing) = book.find(&pairing_id).cloned() else {
            eprintln!("[nini-desktop] tray pairing {pairing_id} is gone");
            return;
        };
        let now = crate::launch::now_secs();
        let expired = pairing.expired_at(now);
        eprintln!(
            "[nini-desktop] tray pairing → {} ({})",
            pairing.machine,
            if expired { "expired" } else { "paired" }
        );
        // An expired pairing opens the relay prefilled and asks for a new code
        // (it is never deleted automatically). A live one connects with the
        // stored token — no pairing code.
        // The §17 E2E key comes from the pairing code, so a reconnect needs the
        // stored code as well as the token (the user never types it again).
        let usable = !expired && !pairing.code.trim().is_empty() && !pairing.client_token.trim().is_empty();
        let remote = ClientRemote {
            relay: Some(pairing.relay_url.clone()),
            machine: Some(pairing.machine.clone()),
            code: if usable { Some(pairing.code.clone()) } else { None },
            client_token: if usable { Some(pairing.client_token.clone()) } else { None },
            ..Default::default()
        };
        windows::open_client_window(app, Some(remote));
        if !expired {
            book.mark_used(&pairing_id, now);
            let _ = book.save(&path);
            refresh_remotes(app);
        }
        return;
    }
    match id.as_str() {
        "open" => windows::show_main(app),
        "open-project" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = crate::commands::pick_project(handle.clone()).await {
                    notify_error(&handle, tr(lang, "error.openProject"), &error);
                }
            });
        }
        "connect-remote" => {
            // With a host window: configure the remote in its sheet. Without
            // one: the client console, which is its own connect page.
            windows::open_remote_entry(app);
        }
        "new-window" => new_window(app),
        "start" => run_service_action(app, "start"),
        "stop" => run_service_action(app, "stop"),
        "restart" => run_service_action(app, "restart"),
        "logs" => {
            let service = app.state::<AppState>().service();
            if let Err(error) = service.open_logs(app) {
                notify_error(app, tr(lang, "error.openLogs"), &error.to_string());
            }
        }
        WS_NEW => windows::open_identity_window(app, Some("new")),
        WS_EDIT => windows::open_identity_window(app, None),
        "connectors" => windows::open_connectors_window(app),
        "import-opencode" => windows::open_import_window(app),
        "screen-preview" => windows::open_screen_window(app),
        "shortcut" => toggle_shortcut(app),
        "autostart" => toggle_autostart(app),
        "lang-zh" => apply_lang(app, Lang::Zh),
        "lang-en" => apply_lang(app, Lang::En),
        "about" => show_about(app),
        "connect-local" => connect_local(app),
        "quit" => app.exit(0),
        _ => {}
    }
}

/// Tray 语言 item → the shared switch (persist + rebuild + retitle + broadcast).
fn apply_lang(app: &AppHandle, lang: Lang) {
    if let Err(error) = lang::apply(app, lang) {
        let current = app.state::<AppState>().lang();
        notify_error(app, tr(current, "error.saveLang"), &error);
    }
}

/// Tray 关于 / About: the native About panel, in the shell's language, with the
/// brand name left untranslated. (`Info.plist`'s `CFBundleName` stays `Nini`.)
pub fn show_about(app: &AppHandle) {
    let lang = app.state::<AppState>().lang();
    let version = app.package_info().version.to_string();
    let body = copy::text(lang, "about.body", &[("version", &version)]);
    // Also printed: the About panel cannot be screenshotted headlessly (no
    // screen-recording permission), so QA reads the exact strings here.
    eprintln!(
        "[nini-desktop][about] title={:?} body={:?}",
        tr(lang, "about.title"),
        body
    );
    app.dialog()
        .message(body)
        .title(tr(lang, "about.title"))
        .kind(tauri_plugin_dialog::MessageDialogKind::Info)
        .buttons(tauri_plugin_dialog::MessageDialogButtons::Ok)
        .show(|_| {});
}

fn new_window(app: &AppHandle) {
    // A second window belongs to the project already being hosted; with no
    // project yet, focus the picker window instead of opening a workspace one.
    match app.state::<AppState>().host_project() {
        Some(project) => {
            windows::open_host_window(app, Some(std::path::PathBuf::from(project)));
        }
        None => windows::show_main(app),
    }
}

fn run_service_action(app: &AppHandle, action: &'static str) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let service = handle.state::<AppState>().service();
        let result = match action {
            "start" => service.start(&handle).await.map(|outcome| outcome.describe()),
            "stop" => service.stop(&handle).await,
            "restart" => match service.stop(&handle).await {
                Ok(_) => service.start(&handle).await.map(|outcome| outcome.describe()),
                Err(error) => Err(error),
            },
            _ => Ok(String::new()),
        };
        match result {
            Ok(message) => eprintln!("[nini-desktop] {message}"),
            Err(error) => {
                eprintln!("[nini-desktop] service {action} failed: {error}");
                let lang = handle.state::<AppState>().lang();
                notify_error(&handle, tr(lang, "error.serviceAction"), &error);
            }
        }
        let status = service.status();
        refresh(&handle, &status);
        let _ = handle.emit("nini://service", status.to_json());
    });
}

pub fn apply_shortcut(app: &AppHandle, enable: bool) -> Result<(), String> {
    let shortcuts = app.global_shortcut();
    // Re-registering a live accelerator fails on macOS, so always clear first.
    let _ = shortcuts.unregister(SHORTCUT);
    if enable {
        shortcuts.register(SHORTCUT).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn toggle_shortcut(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut settings = state.settings_snapshot();
    let enable = !settings.global_shortcut;
    match apply_shortcut(app, enable) {
        Ok(()) => {
            settings.global_shortcut = enable;
            state.update_settings(settings);
            set_shortcut_check(app, enable);
            eprintln!(
                "[nini-desktop] global shortcut {}",
                if enable { "enabled" } else { "disabled" }
            );
        }
        Err(error) => {
            set_shortcut_check(app, !enable);
            notify_error(app, tr(app.state::<AppState>().lang(), "error.shortcut"), &error);
        }
    }
}

fn set_shortcut_check(app: &AppHandle, checked: bool) {
    if let Ok(guard) = app.state::<AppState>().items.lock() {
        if let Some(items) = guard.as_ref() {
            let _ = items.shortcut.set_checked(checked);
        }
    }
}

fn autostart_enabled(app: &AppHandle) -> Option<bool> {
    app.autolaunch().is_enabled().ok()
}

fn toggle_autostart(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut settings = state.settings_snapshot();
    let enable = !autostart_enabled(app).unwrap_or(settings.autostart);
    let manager = app.autolaunch();
    let result = if enable {
        manager.enable()
    } else {
        manager.disable()
    };
    match result {
        Ok(()) => {
            settings.autostart = enable;
            state.update_settings(settings);
            if let Ok(guard) = state.items.lock() {
                if let Some(items) = guard.as_ref() {
                    let _ = items.autostart.set_checked(enable);
                }
            }
        }
        Err(error) => notify_error(
            app,
            tr(app.state::<AppState>().lang(), "error.autostart"),
            &error.to_string(),
        ),
    }
}

/// Point the first host window's stored connection at the local service.
fn connect_local(app: &AppHandle) {
    let lang = app.state::<AppState>().lang();
    if app.state::<AppState>().client_process() {
        notify_error(
            app,
            tr(lang, "error.connectLocal"),
            tr(lang, "error.clientNoLocal"),
        );
        return;
    }
    if !app.state::<AppState>().has_project() {
        notify_error(app, tr(lang, "error.connectLocal"), tr(lang, "error.noProject"));
        windows::show_main(app);
        return;
    }
    let service = app.state::<AppState>().service();
    if service.token().is_none() {
        notify_error(
            app,
            tr(lang, "error.connectLocal"),
            &copy::text(
                lang,
                "error.missingToken",
                &[("path", &service.token_path().display().to_string())],
            ),
        );
        return;
    }
    windows::show_main(app);
    if let Some(label) = app
        .state::<AppState>()
        .labels_with_mode(crate::launch::WindowMode::Host)
        .into_iter()
        .next()
    {
        if let Some(window) = app.get_webview_window(&label) {
            if let Err(error) = windows::inject_connection(app, &window) {
                notify_error(app, tr(lang, "error.injectLocal"), &error);
            }
        }
    }
}

pub fn notify_error(app: &AppHandle, title: &str, body: &str) {
    eprintln!("[nini-desktop] {title}: {body}");
    let _ = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pairings::{iso_secs, Pairing};

    fn pairing(machine_id: &str, machine: &str, relay: &str, now: u64) -> Pairing {
        Pairing {
            id: crate::pairings::pairing_id(relay, machine_id),
            machine_id: machine_id.into(),
            machine: machine.into(),
            relay_url: relay.into(),
            code: format!("CODE-{machine_id}"),
            client_token: format!("token-{machine_id}-1234"),
            paired_at: iso_secs(now),
            expires_at: String::new(), // pairings never expire now
            last_used_at: iso_secs(now),
        }
    }

    #[test]
    fn no_pairings_shows_one_disabled_placeholder() {
        for lang in [Lang::Zh, Lang::En] {
            let rows = pairing_menu_rows(lang, &[], 1_000);
            assert_eq!(rows.len(), 1, "{lang:?}");
            assert!(!rows[0].enabled, "the empty row is disabled: {rows:?}");
            assert_eq!(rows[0].label, tr(lang, "tray.recentRemote.empty"));
            assert_eq!(rows[0].id, "pairing:-");
        }
    }

    #[test]
    fn one_pairing_is_one_enabled_row_with_its_state() {
        let rows = pairing_menu_rows(Lang::Zh, &[pairing("mac-1", "mac-mini", "wss://r", 1_000)], 1_001);
        assert_eq!(rows.len(), 1);
        assert!(rows[0].enabled);
        assert_eq!(rows[0].id, format!("pairing:{}", crate::pairings::pairing_id("wss://r", "mac-1")));
        assert_eq!(rows[0].label, "mac-mini · 已配对");
        assert!(!rows[0].label.contains("token"), "never leak the token: {rows:?}");

        // A legacy record that carried a date still labels itself Expired once
        // that date passed; current records have no date and never do.
        let mut legacy = pairing("mac-1", "mac-mini", "wss://r", 1_000);
        legacy.expires_at = iso_secs(1_060);
        let expired = pairing_menu_rows(Lang::En, &[legacy], 1_061);
        assert_eq!(expired[0].label, "mac-mini · Expired");
    }

    #[test]
    fn eight_pairings_fit_and_a_ninth_is_truncated() {
        let eight: Vec<Pairing> = (0..8)
            .map(|index| pairing(&format!("m{index}"), &format!("machine-{index}"), "wss://r", 1_000 + index as u64))
            .collect();
        let rows = pairing_menu_rows(Lang::Zh, &eight, 2_000);
        assert_eq!(rows.len(), 8);
        assert!(rows.iter().all(|row| row.enabled));
        assert_eq!(rows[0].label, "machine-0 · 已配对", "input order is kept");

        let nine: Vec<Pairing> = (0..9)
            .map(|index| pairing(&format!("m{index}"), &format!("machine-{index}"), "wss://r", 1_000 + index as u64))
            .collect();
        let rows = pairing_menu_rows(Lang::Zh, &nine, 2_000);
        assert_eq!(rows.len(), PAIRING_MENU_LIMIT, "the tray caps at eight");
        assert_eq!(rows[7].label, "machine-7 · 已配对", "the ninth is dropped");
    }

    #[test]
    fn two_machines_on_one_relay_are_two_rows() {
        let rows = pairing_menu_rows(
            Lang::Zh,
            &[
                pairing("mac-1", "mac-mini-home", "wss://relay.example", 3_000),
                pairing("mac-2", "studio", "wss://relay.example", 2_000),
            ],
            3_001,
        );
        assert_eq!(rows.len(), 2);
        assert_ne!(rows[0].id, rows[1].id);
        assert_eq!(rows[0].label, "mac-mini-home · 已配对");
        assert_eq!(rows[1].label, "studio · 已配对");
    }
}
