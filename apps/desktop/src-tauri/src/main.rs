//! Nini desktop shell (Tauri 2).
//!
//! A native macOS window around the web console plus the OS glue the browser
//! cannot offer: local service lifecycle, tray, notifications, global shortcut,
//! autostart, `nini://` deep links, extra windows, drag/drop and single instance.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod notify;
mod service;
mod settings;
mod snapshot;
mod state;
mod tray;
mod windows;

use std::time::Duration;

use tauri::{Emitter, Manager, RunEvent};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_global_shortcut::ShortcutState;

use crate::state::AppState;

fn main() {
    let builder = tauri::Builder::default()
        // Single instance must be the first plugin so a second launch never
        // initialises a second tray/webview.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            windows::show_main(app);
            windows::handle_args(app, argv);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        windows::show_main(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            commands::nini_desktop_status,
            commands::nini_desktop_service,
            commands::nini_desktop_new_window,
            commands::nini_desktop_open_logs,
            commands::nini_desktop_snapshot,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            app.manage(AppState::new());

            // Tray first: it is the only UI while the daemon starts.
            tray::create(&handle)?;

            let settings = handle.state::<AppState>().settings_snapshot();
            if settings.global_shortcut {
                match tray::apply_shortcut(&handle, true) {
                    Ok(()) => eprintln!(
                        "[nini-desktop] global shortcut {} registered",
                        tray::SHORTCUT
                    ),
                    Err(error) => eprintln!("[nini-desktop] global shortcut unavailable: {error}"),
                }
            }

            // Deep links: `nini://pair?code=...&relay=...`
            let deep_link_handle = handle.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    if let Some(payload) = windows::parse_pair_url(url.as_str()) {
                        windows::dispatch_pair(&deep_link_handle, payload);
                    }
                }
            });

            windows::handle_args(&handle, std::env::args().skip(1));

            // Verification hook: `NINI_DESKTOP_SNAPSHOT=/tmp/x.png` writes a PNG
            // of the window's web content (used by QA; see README). Wait until
            // boot has created the window and the page has painted.
            if let Ok(path) = std::env::var("NINI_DESKTOP_SNAPSHOT") {
                let snap_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    for _ in 0..60 {
                        if snap_handle.get_webview_window("main").is_some() {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    }
                    tokio::time::sleep(Duration::from_secs(4)).await;
                    // Two passes: the first can land during a navigation
                    // (connect → console), the second overwrites a blank frame.
                    for pass in 0..2 {
                        if pass > 0 {
                            tokio::time::sleep(Duration::from_secs(3)).await;
                        }
                        if let Some(window) = snap_handle.get_webview_window("main") {
                            if let Err(error) =
                                snapshot::capture(&window, std::path::Path::new(&path))
                            {
                                eprintln!("[nini-desktop] snapshot failed: {error}");
                            }
                        }
                    }
                });
            }

            // Event stream → notifications (reconnects every 5 s).
            tauri::async_runtime::spawn(notify::run(handle.clone()));

            // Reuse a running service (or start one) **before** the window
            // exists: the injected connection record must point at a healthy
            // daemon, otherwise the console paints "连接失败" on first launch.
            let boot_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                let service = boot_handle.state::<AppState>().service.clone();
                match service.status().state() {
                    "running" => eprintln!("[nini-desktop] reused the running nini-service"),
                    "stopped" => match service.start(&boot_handle).await {
                        Ok(outcome) => eprintln!("[nini-desktop] {}", outcome.describe()),
                        Err(error) => {
                            eprintln!("[nini-desktop] cannot start nini-service: {error}");
                            tray::notify_error(&boot_handle, "无法启动 nini-service", &error);
                        }
                    },
                    other => {
                        let message = format!("{}（{}）", service.status().summary(), other);
                        eprintln!("[nini-desktop] {message}");
                        tray::notify_error(&boot_handle, "本地服务不可用", &message);
                    }
                }
                let status = service.status();
                tray::refresh(&boot_handle, &status);
                let _ = boot_handle.emit("nini://service", status.to_json());

                // 1280x860, min 960x600, dark title bar; hidden for login launches.
                let window_handle = boot_handle.clone();
                let _ = boot_handle.run_on_main_thread(move || {
                    if window_handle.get_webview_window("main").is_none() {
                        if let Err(error) = windows::create_window(&window_handle, "main") {
                            eprintln!("[nini-desktop] cannot create main window: {error}");
                        }
                    }
                });
            });

            // Health probe every 5 s drives the tray and `nini://service`.
            let poll_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                let mut last_state = String::new();
                loop {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    let service = poll_handle.state::<AppState>().service.clone();
                    let status = service.status();
                    tray::refresh(&poll_handle, &status);
                    let current = status.state().to_string();
                    if current != last_state {
                        last_state = current;
                        let _ = poll_handle.emit("nini://service", status.to_json());
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Nini desktop app");

    builder.run(|handle, event| {
        // Clicking the dock icon (or activating from Notification Center) with
        // no visible window brings the console back.
        if let RunEvent::Reopen { .. } = event {
            windows::show_main(handle);
        }
    });
}
