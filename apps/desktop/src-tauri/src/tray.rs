//! Menu-bar presence: status line, service actions, toggles and extra windows.

use tauri::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_global_shortcut::GlobalShortcutExt;
use tauri_plugin_notification::NotificationExt;

use crate::service::ServiceStatus;
use crate::state::AppState;
use crate::windows;

pub const SHORTCUT: &str = "CmdOrCtrl+Shift+N";

#[derive(Clone)]
pub struct TrayItems {
    pub status: MenuItem<Wry>,
    pub start: MenuItem<Wry>,
    pub stop: MenuItem<Wry>,
    pub restart: MenuItem<Wry>,
    pub shortcut: CheckMenuItem<Wry>,
    pub autostart: CheckMenuItem<Wry>,
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开窗口", true, None::<&str>)?;
    let status = MenuItem::with_id(app, "status", "○ 未运行 :4096", false, None::<&str>)?;
    let start = MenuItem::with_id(app, "start", "启动服务", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "停止服务", false, None::<&str>)?;
    let restart = MenuItem::with_id(app, "restart", "重启服务", false, None::<&str>)?;
    let logs = MenuItem::with_id(app, "logs", "打开日志", true, None::<&str>)?;
    let new_window = MenuItem::with_id(app, "new-window", "新建窗口", true, None::<&str>)?;
    let connect_local =
        MenuItem::with_id(app, "connect-local", "重置并连接本地服务", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Nini", true, None::<&str>)?;

    let settings = app.state::<AppState>().settings_snapshot();
    let shortcut = CheckMenuItem::with_id(
        app,
        "shortcut",
        format!("全局快捷键 {SHORTCUT}"),
        true,
        settings.global_shortcut,
        None::<&str>,
    )?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "开机自启",
        true,
        autostart_enabled(app).unwrap_or(settings.autostart),
        None::<&str>,
    )?;

    let menu = Menu::with_items(
        app,
        &[
            &open,
            &status,
            &PredefinedMenuItem::separator(app)?,
            &start,
            &stop,
            &restart,
            &logs,
            &PredefinedMenuItem::separator(app)?,
            &new_window,
            &connect_local,
            &PredefinedMenuItem::separator(app)?,
            &shortcut,
            &autostart,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;

    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;
    TrayIconBuilder::with_id("nini")
        .icon_templated(icon)
        .tooltip("Nini")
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
        })
        .build(app)?;

    if let Ok(mut guard) = app.state::<AppState>().items.lock() {
        *guard = Some(TrayItems {
            status,
            start,
            stop,
            restart,
            shortcut,
            autostart,
        });
    }

    let initial = app.state::<AppState>().service.status();
    refresh(app, &initial);
    Ok(())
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

    let _ = items.status.set_text(status.summary());
    let running = status.state() == "running";
    let _ = items.start.set_enabled(!running);
    let _ = items.stop.set_enabled(running);
    let _ = items.restart.set_enabled(running);

    if let Some(tray) = app.tray_by_id("nini") {
        let _ = tray.set_tooltip(Some(format!("Nini — {}", status.summary())));
    }
}

fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        "open" => windows::show_main(app),
        "new-window" => new_window(app),
        "start" => run_service_action(app, "start"),
        "stop" => run_service_action(app, "stop"),
        "restart" => run_service_action(app, "restart"),
        "logs" => {
            let service = app.state::<AppState>().service.clone();
            if let Err(error) = service.open_logs(app) {
                notify_error(app, "打开日志失败", &error);
            }
        }
        "shortcut" => toggle_shortcut(app),
        "autostart" => toggle_autostart(app),
        "connect-local" => connect_local(app),
        "quit" => app.exit(0),
        _ => {}
    }
}

fn new_window(app: &AppHandle) {
    let state = app.state::<AppState>();
    let seq = state
        .window_seq
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let label = format!("win-{seq}");
    if let Err(error) = windows::create_window(app, &label) {
        notify_error(app, "新建窗口失败", &error.to_string());
    }
}

fn run_service_action(app: &AppHandle, action: &'static str) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let service = handle.state::<AppState>().service.clone();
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
                notify_error(&handle, "服务操作失败", &error);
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
            notify_error(app, "无法注册全局快捷键", &error);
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
        Err(error) => notify_error(app, "切换开机自启失败", &error.to_string()),
    }
}

/// Point the main window's stored connection at the local service and reload.
fn connect_local(app: &AppHandle) {
    let service = app.state::<AppState>().service.clone();
    let Some(token) = service.token() else {
        notify_error(
            app,
            "无法连接本地服务",
            "缺少 ~/.nini/token。先启动服务（托盘 → 启动服务）。",
        );
        return;
    };
    windows::show_main(app);
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let token_json = serde_json::to_string(&token).unwrap_or_else(|_| "\"\"".to_string());
    let script = format!(
        "try {{\n\
         localStorage.setItem('nini.web.connection', JSON.stringify({{ mode: 'direct', baseUrl: 'http://127.0.0.1:{port}', token: {token_json} }}));\n\
         location.reload();\n\
         }} catch (error) {{}}\n",
        port = service.port
    );
    if let Err(error) = window.eval(&script) {
        notify_error(app, "注入本地连接失败", &error.to_string());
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
