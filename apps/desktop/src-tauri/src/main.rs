//! Nini desktop shell (Tauri 2).
//!
//! A native macOS window around the web console plus the OS glue the browser
//! cannot offer: local service lifecycle, tray, notifications, global shortcut,
//! autostart, `nini://` deep links, extra windows, drag/drop and single instance.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod connectors;
mod copy;
mod db;
mod db_migrate;
mod http_util;
mod import_window;
mod lang;
mod launch;
mod nge;
mod notify;
mod pairings;
mod screen;
mod service;
mod settings;
mod snapshot;
mod state;
mod tray;
mod web_diag;
mod web_log;
mod windows;
mod workspace;
mod workspace_ops;

use std::time::Duration;

use serde_json::json;

use tauri::{AppHandle, Emitter, Manager};
#[cfg(target_os = "macos")]
use tauri::RunEvent;
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_global_shortcut::ShortcutState;

use crate::state::AppState;

fn main() {
    let builder = tauri::Builder::default()
        // Single instance must be the first plugin so a second launch never
        // initialises a second tray/webview.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // A pairing/project URL opens the matching window; a plain second
            // launch focuses the console or the start screen.
            if windows::handle_args(app, argv) == 0 {
                windows::show_main(app);
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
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
        // The workspace + identity editor is one embedded HTML page served from
        // a custom scheme; Tauri treats app-registered schemes as a local origin,
        // so its `nini_desktop_identity_*` IPC works without exposing any path.
        .register_uri_scheme_protocol(windows::SHELL_SCHEME, |_ctx, request| {
            windows::serve_shell(request.uri().path())
        })
        .invoke_handler(tauri::generate_handler![
            commands::nini_desktop_status,
            commands::nini_desktop_lang,
            commands::nini_desktop_lang_set,
            commands::nini_desktop_lang_report,
            commands::nini_desktop_service,
            commands::nini_desktop_new_window,
            commands::nini_desktop_open_logs,
            commands::nini_desktop_web_log,
            commands::nini_desktop_mode,
            commands::nini_desktop_recent,
            commands::nini_desktop_pick_project,
            commands::nini_desktop_open_project,
            commands::nini_desktop_connect_remote,
            commands::nini_desktop_open_client,
            commands::nini_desktop_open_import,
            commands::nini_desktop_record_remote,
            commands::nini_desktop_pairings,
            commands::nini_desktop_pairing_record,
            commands::nini_desktop_pairing_rename,
            commands::nini_desktop_pairing_remove,
            commands::nini_desktop_select_project,
            commands::nini_desktop_show_host,
            commands::nini_desktop_client_window,
            commands::nini_desktop_focus_client,
            commands::nini_desktop_snapshot,
            commands::nini_desktop_read_image,
            screen::nini_desktop_screen_state,
            screen::nini_desktop_screen_image,
            commands::nini_desktop_clipboard_image,
            commands::nini_desktop_workspaces,
            commands::nini_desktop_workspace_create,
            commands::nini_desktop_workspace_switch,
            commands::nini_desktop_workspace_delete,
            commands::nini_desktop_identity_read,
            commands::nini_desktop_identity_write,
            connectors::nini_desktop_mcp_config_read,
            connectors::nini_desktop_mcp_config_write,
            connectors::nini_desktop_mcp_servers,
            connectors::nini_desktop_mcp_action,
            connectors::nini_desktop_mcp_reload,
            connectors::nini_desktop_mcp_tools,
            connectors::nini_desktop_mcp_logs,
            connectors::nini_desktop_mcp_set_auto_approve,
            import_window::nini_desktop_import_scan,
            import_window::nini_desktop_import_start,
            import_window::nini_desktop_import_status,
            // Client-data store (ADR 0049): an executor, not an ORM. Semantics
            // (storage_key / host_id / part_seq / identity_key) are computed in
            // the web layer and arrive as parameters.
            db::db_exec,
            db::db_all,
            db::db_run,
            db::db_batch,
            db::db_schema_version,
            db::db_cipher,
            nge::nini_desktop_nge_status,
            nge::nini_desktop_nge_launch,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let env_mode = std::env::var("NINI_DESKTOP_MODE").ok();
            let argv: Vec<String> = std::env::args().skip(1).collect();
            // A `nini://pair` launch is a client-only process: no workspace
            // layout, no token, no daemon.
            let process_mode = launch::process_mode_for(env_mode.as_deref(), &argv);
            app.manage(AppState::new(process_mode));

            // Client-data store: open + `apply_schema` exactly once per launch.
            // Both host and client processes need it — a client console mirrors
            // the remote host's rows just like a local host view does.
            db::init(&handle);

            // Log the resolved workspace layout: this is the first thing to look
            // at when a switch "did not take".
            {
                let state = handle.state::<AppState>();
                if state.client_process() {
                    eprintln!("[nini-desktop] client process (NINI_DESKTOP_MODE=client): no local service");
                } else {
                    let active = state
                        .workspaces
                        .active_name()
                        .unwrap_or_else(|| "(none)".to_string());
                    eprintln!(
                        "[nini-desktop] workspaces root={} active={} ({} 个)",
                        state.workspaces.root().display(),
                        active,
                        state.workspaces.list().len()
                    );
                }
            }

            // Tray first: it is the only UI while the daemon starts.
            tray::create(&handle)?;
            if std::env::var("NINI_DESKTOP_DUMP_MENU").map(|value| value == "1").unwrap_or(false) {
                eprintln!("[nini-desktop] tray menu: {}", tray::dump_menu(&handle));
            }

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

            // Deep links: `nini://pair?...` opens/updates a **client** window;
            // `nini://project?path=...` opens a host window for that project.
            let deep_link_handle = handle.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    if let Some(action) = launch::classify_arg(url.as_str()) {
                        match action {
                            launch::LaunchAction::Pair(remote) => {
                                windows::dispatch_pair(&deep_link_handle, remote)
                            }
                            launch::LaunchAction::Project(path) => {
                                windows::open_host_window(&deep_link_handle, Some(path));
                            }
                        }
                    }
                }
            });

            // Decide where this launch lands. A `nini://` argv entry is routed
            // first; only when no argument was handled do we apply the default.
            let handled = windows::handle_args(&handle, argv.clone());
            if handled == 0 {
                let force_host = launch::force_host_from_env(
                    env_mode.as_deref(),
                    std::env::var("NINI_WORKSPACE").ok().as_deref(),
                );
                let recent = handle.state::<AppState>().recent_snapshot();
                let registry =
                    launch::read_project_registry(&launch::project_registry_path());
                let target = launch::resolve_launch(
                    env_mode.as_deref(),
                    &recent,
                    &registry,
                    std::env::var("NINI_WORKSPACE").ok().as_deref(),
                    &[],
                    force_host,
                );
                // QA: prove the start screen even when a recent project exists
                // (the normal launch goes straight to that project's host).
                let target = if std::env::var("NINI_DESKTOP_FORCE_START")
                    .map(|value| value == "1")
                    .unwrap_or(false)
                {
                    launch::LaunchTarget::Start
                } else if std::env::var("NINI_DESKTOP_FORCE_EMPTY_HOST")
                    .map(|value| value == "1")
                    .unwrap_or(false)
                {
                    // QA: first-install host window (no project) even on a
                    // machine that does have recents/registry entries.
                    launch::LaunchTarget::HostEmpty
                } else {
                    target
                };
                match target {
                    launch::LaunchTarget::Client => {
                        // Pure remote console: no daemon, no workspace layout.
                        windows::open_client_window(&handle, None);
                    }
                    launch::LaunchTarget::Host(project) => {
                        windows::boot_host(&handle, project);
                    }
                    launch::LaunchTarget::HostEmpty => {
                        // A fresh install lands **in a host window**, not in a
                        // configuration wizard: pick a project once natively,
                        // and if that is cancelled the window's inline picker
                        // takes over (no daemon in either case until chosen).
                        windows::open_empty_host_window(&handle);
                        // Never pop a folder picker on a login item: the tray
                        // and the (hidden) window are enough until the user acts.
                        let autostart = std::env::args().any(|arg| arg == "--autostart");
                        if std::env::var("NINI_DESKTOP_NO_PICKER")
                            .map(|value| value == "1")
                            .unwrap_or(false)
                            || autostart
                        {
                            let reason = if autostart {
                                "--autostart"
                            } else {
                                "NINI_DESKTOP_NO_PICKER=1"
                            };
                            eprintln!("[nini-desktop] first launch: picker skipped ({reason})");
                        } else {
                            windows::prompt_first_project(&handle);
                        }
                    }
                    launch::LaunchTarget::Start => {
                        // Fallback only (NINI_DESKTOP_FORCE_START=1).
                        windows::open_start_window(&handle);
                    }
                }
            }

            // Restore the client console that was open when the app last quit.
            // It is recreated blank (the shell prefills the last connection)
            // because a stored record cannot authenticate on its own.
            {
                let state = handle.state::<AppState>();
                if !state.client_process()
                    && state.settings_snapshot().last_client_open
                    && handle.get_webview_window(windows::CLIENT_LABEL).is_none()
                {
                    eprintln!("[nini-desktop] restoring the client console from the last session");
                    windows::open_client_window(&handle, None);
                }
            }

            // Verification hook: `NINI_DESKTOP_SNAPSHOT=/tmp/x.png` writes a PNG
            // of the window's web content (used by QA; see README). Wait until
            // boot has created the window and the page has painted.
            if let Ok(path) = std::env::var("NINI_DESKTOP_SNAPSHOT") {
                spawn_snapshot(handle.clone(), "main", path, 4);
            }

            // Upload QA hook (Finder drop / ⌘V paste / 「+ 图片」):
            //   NINI_DESKTOP_QA_UPLOAD=paste|drop|button
            //   NINI_DESKTOP_QA_UPLOAD_PATH=<png>        (drop)
            //   NINI_DESKTOP_QA_UPLOAD_SNAPSHOT=<dir>    (writes <step>-chip.png / <step>-chat.png)
            //   NINI_DESKTOP_QA_UPLOAD_SEND=1            (click send once a chip is ready)
            // It drives the same handlers a user does; the keyboard/picker itself
            // stays manual (macOS TCC does not let a headless agent send keys).
            if let Ok(step) = std::env::var("NINI_DESKTOP_QA_UPLOAD") {
                spawn_upload_qa(handle.clone(), step);
            }

            // `NINI_DESKTOP_OPEN_IDENTITY=1` opens the workspace/identity editor
            // at launch (the tray cannot be clicked by a headless check), and
            // `NINI_DESKTOP_SNAPSHOT_IDENTITY=/tmp/y.png` captures it.
            if std::env::var("NINI_DESKTOP_OPEN_IDENTITY").map(|value| value == "1").unwrap_or(false)
            {
                let identity_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    windows::open_identity_window(&identity_handle, None);
                });
            }
            if let Ok(path) = std::env::var("NINI_DESKTOP_SNAPSHOT_IDENTITY") {
                spawn_snapshot(handle.clone(), windows::IDENTITY_LABEL, path, 8);
            }

            // Connector market: `NINI_DESKTOP_OPEN_CONNECTORS=1` opens the window
            // at launch (tray clicks are not scriptable), and
            // `NINI_DESKTOP_SNAPSHOT_CONNECTORS=<png>` captures it.
            if std::env::var("NINI_DESKTOP_OPEN_CONNECTORS")
                .map(|value| value == "1")
                .unwrap_or(false)
            {
                let connectors_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    windows::open_connectors_window(&connectors_handle);
                });
            }
            if let Ok(path) = std::env::var("NINI_DESKTOP_SNAPSHOT_CONNECTORS") {
                spawn_snapshot(handle.clone(), windows::CONNECTORS_LABEL, path, 9);
            }
            // Scripted click-through of the connector window: real page handlers
            // (stop → invalid config save), so the IPC + UI error path is
            // exercised end-to-end. Observable afterwards: the daemon reports
            // `fake` as stopped and mcp.json is byte-identical.
            if std::env::var("NINI_DESKTOP_QA_CONNECTORS")
                .map(|value| value == "1")
                .unwrap_or(false)
            {
                let qa_connectors = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    let Some(window) = qa_connectors.get_webview_window(windows::CONNECTORS_LABEL)
                    else {
                        eprintln!("[nini-desktop][qa] connector window missing");
                        return;
                    };
                    // Invalid config first (screen shows the daemon's 422 body),
                    // then stop the server so both code paths are hit in one run.
                    let script = r#"(async () => {
                        const editor = document.getElementById('editor');
                        if (editor) editor.value = '{oops';
                        const save = document.getElementById('config-save');
                        if (save) save.click();
                        await new Promise((r) => setTimeout(r, 1500));
                        const stop = document.getElementById('stop-btn');
                        if (stop) stop.click();
                    })();"#;
                    if let Err(error) = window.eval(script) {
                        eprintln!("[nini-desktop][qa] connector eval failed: {error}");
                    } else {
                        eprintln!("[nini-desktop][qa] connector script fired (invalid save + stop)");
                    }
                });
            }

            // opencode import: `NINI_DESKTOP_OPEN_IMPORT=1` opens the window at
            // launch (tray clicks are not scriptable), `NINI_DESKTOP_SNAPSHOT_IMPORT`
            // captures it after the scan, and `NINI_DESKTOP_QA_IMPORT=1` clicks
            // through scan → select → import → import again (idempotency).
            if std::env::var("NINI_DESKTOP_OPEN_IMPORT")
                .map(|value| value == "1")
                .unwrap_or(false)
            {
                let import_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    windows::open_import_window(&import_handle);
                });
            }
            if let Ok(path) = std::env::var("NINI_DESKTOP_SNAPSHOT_IMPORT") {
                spawn_snapshot(handle.clone(), windows::IMPORT_LABEL, path, 6);
            }
            if std::env::var("NINI_DESKTOP_QA_IMPORT")
                .map(|value| value == "1")
                .unwrap_or(false)
            {
                let qa_import = handle.clone();
                tauri::async_runtime::spawn(async move {
                    qa_import_scenario(qa_import).await;
                });
            }

            // T365 screen preview: `NINI_DESKTOP_OPEN_SCREEN=1` opens the window
            // at launch (tray clicks are not scriptable), and
            // `NINI_DESKTOP_SNAPSHOT_SCREEN=<png>` captures it.
            if std::env::var("NINI_DESKTOP_OPEN_SCREEN")
                .map(|value| value == "1")
                .unwrap_or(false)
            {
                let screen_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    windows::open_screen_window(&screen_handle);
                });
            }
            if let Ok(path) = std::env::var("NINI_DESKTOP_SNAPSHOT_SCREEN") {
                spawn_snapshot(handle.clone(), windows::SCREEN_LABEL, path, 8);
            }

            // Event stream → notifications (reconnects every 5 s). A client
            // process has no local daemon and must not read the token file.
            if !handle.state::<AppState>().client_process() {
                tauri::async_runtime::spawn(notify::run(handle.clone()));
            }

            // QA hooks (never needed for normal use):
            //   NINI_DESKTOP_SWITCH_TO=<name>   switch once after boot
            //   NINI_DESKTOP_QA=1               scripted create → switch → switch back → delete
            //   NINI_DESKTOP_EXIT_AFTER_SECS=n  quit after n seconds (scripted runs)
            let qa_handle = handle.clone();
            let qa_is_host = !handle.state::<AppState>().client_process();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(5)).await;
                if qa_is_host {
                    if std::env::var("NINI_DESKTOP_QA").map(|value| value == "1").unwrap_or(false) {
                        qa_scenario(&qa_handle).await;
                    } else if let Ok(name) = std::env::var("NINI_DESKTOP_SWITCH_TO") {
                        match workspace_ops::switch(&qa_handle, &name).await {
                            Ok(message) => eprintln!("[nini-desktop] switch ok: {message}"),
                            Err(error) => eprintln!("[nini-desktop] switch failed: {error}"),
                        }
                    }
                }
                if let Ok(secs) = std::env::var("NINI_DESKTOP_EXIT_AFTER_SECS") {
                    if let Ok(secs) = secs.trim().parse::<u64>() {
                        tokio::time::sleep(Duration::from_secs(secs)).await;
                        eprintln!("[nini-desktop] exiting (NINI_DESKTOP_EXIT_AFTER_SECS={secs})");
                        qa_handle.exit(0);
                    }
                }
            });

            // Health probe every 5 s drives the tray and `nini://service`.
            // A client process has nothing to probe.
            if !handle.state::<AppState>().client_process() {
                let poll_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    let mut last_state = String::new();
                    loop {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        let service = poll_handle.state::<AppState>().service();
                        let status = service.status();
                        tray::refresh(&poll_handle, &status);
                        let current = status.state().to_string();
                        if current != last_state {
                            last_state = current;
                            let _ = poll_handle.emit("nini://service", status.to_json());
                        }
                    }
                });
            }

            // Mode QA hooks: capture the start screen / client window, and open
            // a client window on demand (`NINI_DESKTOP_OPEN_CLIENT=1`).
            if let Ok(path) = std::env::var("NINI_DESKTOP_SNAPSHOT_START") {
                spawn_snapshot(handle.clone(), windows::START_LABEL, path, 3);
            }
            if let Ok(path) = std::env::var("NINI_DESKTOP_SNAPSHOT_CLIENT") {
                spawn_snapshot(handle.clone(), windows::CLIENT_LABEL, path, 5);
            }
            // Language QA: click the start page's own `中 / EN` button, so the
            // page → IPC → desktop.json path is exercised for real, and
            // optionally snapshot the result.
            if let Ok(target) = std::env::var("NINI_DESKTOP_LANG_QA") {
                spawn_lang_qa(
                    handle.clone(),
                    target,
                    std::env::var("NINI_DESKTOP_SNAPSHOT_START_LANG").ok(),
                );
            }
            // Language QA: eval an arbitrary script in one console window (the
            // web → native direction is only reachable from a real page).
            // `NINI_DESKTOP_EVAL="localStorage.setItem('nini.web.lang','en')"`.
            if let Ok(script) = std::env::var("NINI_DESKTOP_EVAL") {
                let label = std::env::var("NINI_DESKTOP_EVAL_LABEL")
                    .unwrap_or_else(|_| "main".to_string());
                let delay = std::env::var("NINI_DESKTOP_EVAL_DELAY")
                    .ok()
                    .and_then(|value| value.trim().parse::<u64>().ok())
                    .unwrap_or(6);
                let eval_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(delay)).await;
                    match eval_handle.get_webview_window(&label) {
                        Some(window) => match window.eval(&script) {
                            Ok(()) => eprintln!("[nini-desktop][qa] eval in {label} ok"),
                            Err(error) => eprintln!("[nini-desktop][qa] eval failed: {error}"),
                        },
                        None => eprintln!("[nini-desktop][qa] eval: window {label} missing"),
                    }
                });
            }
            // Language QA: switch without any UI (`NINI_DESKTOP_LANG_SET=en`),
            // so retitling / menu rebuild can be observed in one log.
            if let Ok(target) = std::env::var("NINI_DESKTOP_LANG_SET") {
                let set_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    // Drive the same handler a tray click reaches.
                    match crate::lang::Lang::parse(&target) {
                        Some(crate::lang::Lang::Zh) => {
                            crate::tray::activate(&set_handle, "lang-zh")
                        }
                        Some(crate::lang::Lang::En) => {
                            crate::tray::activate(&set_handle, "lang-en")
                        }
                        None => eprintln!("[nini-desktop][qa] NINI_DESKTOP_LANG_SET={target:?} ignored"),
                    }
                });
            }
            // Language QA: show the About panel at launch (it cannot be reached
            // by script otherwise) so the copy can be captured.
            if std::env::var("NINI_DESKTOP_SHOW_ABOUT")
                .map(|value| value == "1")
                .unwrap_or(false)
            {
                let about_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(4)).await;
                    tray::show_about(&about_handle);
                });
            }

            if std::env::var("NINI_DESKTOP_DUMP_URLS")
                .map(|value| value == "1")
                .unwrap_or(false)
            {
                let urls_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(4)).await;
                    for (label, window) in urls_handle.webview_windows() {
                        if let Ok(url) = window.url() {
                            let title = window.title().unwrap_or_default();
                            eprintln!("[nini-desktop][qa] window {label} url={url} title={title}");
                        }
                    }
                });
            }
            if std::env::var("NINI_DESKTOP_OPEN_CLIENT")
                .map(|value| value == "1")
                .unwrap_or(false)
            {
                let client_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    let delay = std::env::var("NINI_DESKTOP_OPEN_CLIENT_DELAY")
                        .ok()
                        .and_then(|value| value.trim().parse::<u64>().ok())
                        .unwrap_or(2);
                    tokio::time::sleep(Duration::from_secs(delay)).await;
                    let remote = launch::ClientRemote {
                        url: std::env::var("NINI_DESKTOP_CLIENT_URL").ok(),
                        token: std::env::var("NINI_DESKTOP_CLIENT_TOKEN").ok(),
                        relay: std::env::var("NINI_DESKTOP_CLIENT_RELAY").ok(),
                        code: std::env::var("NINI_DESKTOP_CLIENT_CODE").ok(),
                        client_token: std::env::var("NINI_DESKTOP_CLIENT_TOKEN_CREDENTIAL").ok(),
                        machine: std::env::var("NINI_DESKTOP_CLIENT_MACHINE").ok(),
                    };
                    let remote = if remote.is_empty() { None } else { Some(remote) };
                    windows::open_client_window(&client_handle, remote);
                });
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Nini desktop app");

    builder.run(|handle, event| {
        // Clicking the dock icon (or activating from Notification Center) with
        // no visible window brings the console back. `Reopen` only exists on
        // macOS; on Windows a second launch arrives through the single-instance
        // plugin instead (see `main`).
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = event {
            windows::show_main(handle);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (handle, event);
    });
}

/// Scripted click-through of the opencode import window: scan → 下一步 → 开始导入
/// → 再导入一次, driven through the page's own buttons (not a private code path).
///
/// The window cannot report back to Rust, so the observable evidence is the
/// daemon's request log (one scan + two imports, the second with `0` new rows)
/// plus the two snapshots (after the scan / after the second import).
async fn qa_import_scenario(app: AppHandle) {
    let wait_secs = std::env::var("NINI_DESKTOP_QA_IMPORT_WAIT")
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(20);
    for _ in 0..60 {
        if app.get_webview_window(windows::IMPORT_LABEL).is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let Some(window) = app.get_webview_window(windows::IMPORT_LABEL) else {
        eprintln!("[nini-desktop][qa] import window missing");
        return;
    };
    tokio::time::sleep(Duration::from_secs(2)).await;

    let steps: [(&str, &str, u64); 5] = [
        ("scan", "document.getElementById('scan-btn')?.click()", 4),
        ("next-pick", "document.getElementById('next-pick')?.click()", 2),
        ("to-import", "document.getElementById('to-import')?.click()", 2),
        ("import", "document.getElementById('import-btn')?.click()", wait_secs),
        ("again", "document.getElementById('again-btn')?.click()", wait_secs),
    ];
    // Per-step evidence: with `NINI_DESKTOP_SNAPSHOT_IMPORT_DIR=<dir>` every
    // step writes `<dir>/<step>.png`, so each screen is captured where it belongs
    // instead of relying on a fixed delay landing on the right panel.
    let shot_dir = std::env::var("NINI_DESKTOP_SNAPSHOT_IMPORT_DIR").ok();
    for (label, script, wait) in steps {
        match window.eval(script) {
            Ok(()) => eprintln!("[nini-desktop][qa] import step `{label}` fired"),
            Err(error) => {
                eprintln!("[nini-desktop][qa] import step `{label}` eval failed: {error}");
                return;
            }
        }
        tokio::time::sleep(Duration::from_secs(wait)).await;
        if let Some(dir) = &shot_dir {
            let path = std::path::Path::new(dir).join(format!("{label}.png"));
            match snapshot::capture(&window, &path) {
                Ok(()) => eprintln!("[nini-desktop][qa] import step `{label}` snapshot → {}", path.display()),
                Err(error) => eprintln!("[nini-desktop][qa] import snapshot failed: {error}"),
            }
        }
    }

    if let Ok(path) = std::env::var("NINI_DESKTOP_SNAPSHOT_IMPORT_DONE") {
        if let Err(error) = snapshot::capture(&window, std::path::Path::new(&path)) {
            eprintln!("[nini-desktop][qa] import snapshot failed: {error}");
        } else {
            eprintln!("[nini-desktop][qa] import snapshot → {path}");
        }
    }
    eprintln!("[nini-desktop][qa] import scenario done");
}

/// `NINI_DESKTOP_LANG_QA=zh|en`: click the start page's language button (the
/// same handler a user triggers), then snapshot when asked.
fn spawn_lang_qa(handle: AppHandle, lang: String, path: Option<String>) {
    tauri::async_runtime::spawn(async move {
        for _ in 0..60 {
            if handle.get_webview_window(windows::START_LABEL).is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        let Some(window) = handle.get_webview_window(windows::START_LABEL) else {
            eprintln!("[nini-desktop][qa] start window missing for NINI_DESKTOP_LANG_QA");
            return;
        };
        let script = format!(
            "document.querySelector('[data-lang-choice=\"{lang}\"]')?.click();"
        );
        match window.eval(&script) {
            Ok(()) => eprintln!("[nini-desktop][qa] clicked the start page's {lang} button"),
            Err(error) => {
                eprintln!("[nini-desktop][qa] language click failed: {error}");
                return;
            }
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        if let Some(path) = path {
            match snapshot::capture(&window, std::path::Path::new(&path)) {
                Ok(()) => eprintln!("[nini-desktop][qa] language snapshot → {path}"),
                Err(error) => eprintln!("[nini-desktop][qa] language snapshot failed: {error}"),
            }
        }
    });
}

/// Upload QA: create a session, then trigger one upload path in the real
/// window and snapshot the composer chip + the sent message.
///
/// `paste` dispatches the same `paste` event the WebView fires on ⌘V (with no
/// `clipboardData`, so the shell's `NSPasteboard` fallback runs); `drop` emits
/// the exact `nini://files` payload the `DragDropEvent::Drop` handler emits.
fn spawn_upload_qa(handle: AppHandle, step: String) {
    tauri::async_runtime::spawn(async move {
        for _ in 0..80 {
            if handle.get_webview_window("main").is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
        let Some(window) = handle.get_webview_window("main") else {
            eprintln!("[nini-desktop][qa] upload: main window missing");
            return;
        };

        // The composer is disabled without an active session. The sidebar's
        // 「新建会话」 opens a title field; confirm it with 「创建」 (empty title is
        // valid) so the turn can actually be sent.
        let _ = window.eval(
            "(() => { const b=[...document.querySelectorAll('button')].find((x) => { \
               const l=(x.getAttribute('aria-label')||'').toLowerCase(); \
               return l.includes('新建会话') || l.includes('new session'); }); \
               if (b) b.click(); })();",
        );
        tokio::time::sleep(Duration::from_secs(1)).await;
        let _ = window.eval(
            "(() => { const b=[...document.querySelectorAll('button')].find((x) => \
               (x.textContent||'').trim() === '创建' || (x.textContent||'').trim() === 'Create'); \
               if (b) b.click(); })();",
        );
        tokio::time::sleep(Duration::from_secs(2)).await;

        match step.as_str() {
            "paste" => {
                // A real ⌘⇧4 screenshot puts TIFF on the pasteboard. Prime it
                // ourselves (the system clipboard is shared with other apps) and
                // then fire the same event the WebView fires on ⌘V.
                #[cfg(target_os = "macos")]
                if let Ok(source) = std::env::var("NINI_DESKTOP_QA_UPLOAD_CLIPBOARD") {
                    let path = std::path::PathBuf::from(source);
                    let (sender, receiver) = std::sync::mpsc::channel();
                    let app = window.app_handle().clone();
                    let _ = app.run_on_main_thread(move || {
                        let _ = sender.send(commands::qa_put_pasteboard_image(&path));
                    });
                    match receiver.recv() {
                        Ok(Ok(())) => eprintln!("[nini-desktop][qa] upload: pasteboard primed (TIFF)"),
                        Ok(Err(error)) => eprintln!("[nini-desktop][qa] upload: pasteboard failed: {error}"),
                        Err(error) => eprintln!("[nini-desktop][qa] upload: pasteboard channel: {error}"),
                    }
                }
                let _ = window.eval("window.dispatchEvent(new ClipboardEvent('paste'));");
                eprintln!("[nini-desktop][qa] upload: dispatched paste");
            }
            "drop" => match std::env::var("NINI_DESKTOP_QA_UPLOAD_PATH") {
                Ok(path) => {
                    let _ = window.emit("nini://files", json!({ "paths": [path] }));
                    eprintln!("[nini-desktop][qa] upload: emitted nini://files");
                }
                Err(_) => eprintln!("[nini-desktop][qa] upload: drop needs NINI_DESKTOP_QA_UPLOAD_PATH"),
            },
            "button" => {
                let _ = window.eval("document.querySelector('[data-composer-image-pick]')?.click();");
                eprintln!("[nini-desktop][qa] upload: clicked the image picker");
                tokio::time::sleep(Duration::from_secs(2)).await;
                // The picker is an AppKit modal sheet, not a Tauri window: ask
                // the app itself instead of guessing from a screenshot.
                #[cfg(target_os = "macos")]
                {
                    let raw = window.ns_window().map(|ptr| ptr as usize).unwrap_or(0);
                    let (sender, receiver) = std::sync::mpsc::channel();
                    let app = window.app_handle().clone();
                    let _ = app.run_on_main_thread(move || {
                        let _ = sender.send(commands::qa_attached_sheet(raw));
                    });
                    match receiver.recv() {
                        Ok(Some(title)) => {
                            eprintln!("[nini-desktop][qa] upload: modal sheet open ({title})")
                        }
                        Ok(None) => eprintln!("[nini-desktop][qa] upload: no modal sheet"),
                        Err(error) => eprintln!("[nini-desktop][qa] upload: modal channel {error}"),
                    }
                }
            }
            other => eprintln!("[nini-desktop][qa] upload: unknown step {other}"),
        }

        tokio::time::sleep(Duration::from_secs(3)).await;
        if let Ok(dir) = std::env::var("NINI_DESKTOP_QA_UPLOAD_SNAPSHOT") {
            let chip = std::path::Path::new(&dir).join(format!("{step}-chip.png"));
            if let Err(error) = snapshot::capture(&window, &chip) {
                eprintln!("[nini-desktop][qa] upload: chip snapshot failed: {error}");
            } else {
                eprintln!("[nini-desktop][qa] upload: chip snapshot → {}", chip.display());
            }
        }

        if step != "button"
            && std::env::var("NINI_DESKTOP_QA_UPLOAD_SEND").map(|v| v == "1").unwrap_or(false)
        {
            // The service still rejects an empty prompt text (HTTP 422), so the
            // scripted send types a short caption through the real React input.
            let _ = window.eval(
                "(() => { const ta=document.querySelector('[data-composer-input]'); if (!ta) return; \
                   const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set; \
                   setter.call(ta, '看看这张图'); \
                   ta.dispatchEvent(new Event('input', { bubbles: true })); })();",
            );
            tokio::time::sleep(Duration::from_millis(400)).await;
            let _ = window.eval("document.querySelector('[data-composer-send]')?.click();");
            tokio::time::sleep(Duration::from_secs(3)).await;
            // The demo provider echoes the whole prompt (base64 included), so the
            // transcript is long: put the sent image in the middle of the frame.
            let _ = window.eval(
                "(() => { const img=document.querySelector('[data-message-image]'); \
                   if (img) img.scrollIntoView({ block: 'center' }); })();",
            );
            tokio::time::sleep(Duration::from_millis(700)).await;
            if let Ok(dir) = std::env::var("NINI_DESKTOP_QA_UPLOAD_SNAPSHOT") {
                let chat = std::path::Path::new(&dir).join(format!("{step}-chat.png"));
                if let Err(error) = snapshot::capture(&window, &chat) {
                    eprintln!("[nini-desktop][qa] upload: chat snapshot failed: {error}");
                } else {
                    eprintln!("[nini-desktop][qa] upload: chat snapshot → {}", chat.display());
                }
            }
        }
        eprintln!("[nini-desktop][qa] upload scenario done");
    });
}

/// Wait for `label` to exist, let the page paint, then snapshot it twice (a

/// single pass can land mid-navigation and write a blank frame).
fn spawn_snapshot(handle: AppHandle, label: &'static str, path: String, settle_secs: u64) {
    tauri::async_runtime::spawn(async move {
        for _ in 0..60 {
            if handle.get_webview_window(label).is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        tokio::time::sleep(Duration::from_secs(settle_secs)).await;
        for pass in 0..2 {
            if pass > 0 {
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
            if let Some(window) = handle.get_webview_window(label) {
                if let Err(error) = snapshot::capture(&window, std::path::Path::new(&path)) {
                    eprintln!("[nini-desktop] snapshot {label} failed: {error}");
                }
            }
        }
        eprintln!("[nini-desktop] snapshot {label} → {path}");
    });
}

/// Scripted end-to-end check of the workspace lifecycle, driven through the
/// same functions the tray uses (not a separate code path):
/// list → create → switch → switch back → delete → list.
///
/// Only meaningful against a throwaway `NINI_HOME` / `NINI_PORT`.
async fn qa_scenario(app: &AppHandle) {
    use crate::workspace::WorkspaceManager;

    let workspaces: WorkspaceManager = app.state::<AppState>().workspaces.clone();
    let tag = format!("e2e-{}", crate::workspace::now_secs() % 100_000);
    let label = |list: Vec<crate::workspace::WorkspaceInfo>| {
        list.iter()
            .map(|info| format!("{}{}", if info.active { "*" } else { "" }, info.name))
            .collect::<Vec<_>>()
            .join(", ")
    };
    eprintln!("[nini-desktop][qa] 1. workspaces = [{}]", label(workspaces.list()));

    match workspaces.create(&tag) {
        Ok(info) => eprintln!("[nini-desktop][qa] 2. created {tag} at {}", workspaces.dir(&info.name).display()),
        Err(error) => {
            eprintln!("[nini-desktop][qa] 2. create {tag} failed: {error}");
            return;
        }
    }
    eprintln!("[nini-desktop][qa] 3. list = [{}]", label(workspaces.list()));

    match workspace_ops::switch(app, &tag).await {
        Ok(message) => eprintln!("[nini-desktop][qa] 4. switch ok: {message}"),
        Err(error) => eprintln!("[nini-desktop][qa] 4. switch failed: {error}"),
    }

    // 4b. Click the identity editor's own Save button in the live webview, so the
    // HTML → IPC → disk path is exercised for real (not just the command).
    qa_save_through_editor(app, &tag).await;
    let service = app.state::<AppState>().service();
    eprintln!(
        "[nini-desktop][qa] 5. active={:?} service_home={} state={}",
        workspaces.active_name(),
        service.home.display(),
        service.status().state()
    );

    match workspace_ops::switch(app, "default").await {
        Ok(message) => eprintln!("[nini-desktop][qa] 6. switch back ok: {message}"),
        Err(error) => eprintln!("[nini-desktop][qa] 6. switch back failed: {error}"),
    }

    if std::env::var("NINI_DESKTOP_QA_KEEP").map(|value| value == "1").unwrap_or(false) {
        eprintln!("[nini-desktop][qa] 7. keeping {tag} (NINI_DESKTOP_QA_KEEP=1)");
    } else {
        match workspaces.delete(&tag) {
            Ok(()) => eprintln!("[nini-desktop][qa] 7. deleted {tag}"),
            Err(error) => eprintln!("[nini-desktop][qa] 7. delete {tag} failed: {error}"),
        }
    }
    let service = app.state::<AppState>().service();
    eprintln!(
        "[nini-desktop][qa] 8. final active={:?} list=[{}] service_home={} state={}",
        workspaces.active_name(),
        label(workspaces.list()),
        service.home.display(),
        service.status().state()
    );
}

/// Drive the identity editor like a user would: type into the `<textarea>`,
/// dispatch `input`, click 保存, then read the file back from disk.
///
/// Retried because `eval` on a freshly created WKWebView can land before the
/// page has parsed its DOM (the marker is then absent and we just try again).
async fn qa_save_through_editor(app: &AppHandle, tag: &str) {
    let Some(window) = app.get_webview_window(crate::windows::IDENTITY_LABEL) else {
        eprintln!("[nini-desktop][qa] 4b. identity window not open, skipping save check");
        return;
    };
    let marker = format!("qa-marker-{tag}");
    let script = format!(
        "(() => {{
           const textarea = document.getElementById('editor');
           const save = document.getElementById('save');
           if (!textarea || !save) return;
           if (!textarea.value.includes('{marker}')) {{
             textarea.value = textarea.value + '\\n<!-- {marker} -->\\n';
             textarea.dispatchEvent(new Event('input'));
           }}
           save.click();
         }})()"
    );
    let workspaces = app.state::<AppState>().workspaces.clone();
    for attempt in 1..=6 {
        if let Err(error) = window.eval(&script) {
            eprintln!("[nini-desktop][qa] 4b. eval failed: {error}");
            return;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        let Some(active) = workspaces.active_name() else {
            return;
        };
        match workspaces.read_identity(&active, "IDENTITY.md") {
            Ok(body) if body.contains(&marker) => {
                eprintln!(
                    "[nini-desktop][qa] 4b. save through editor ok（第 {attempt} 次尝试，{active}/IDENTITY.md 含标记，{} 字节）",
                    body.len()
                );
                return;
            }
            Ok(_) => continue,
            Err(error) => {
                eprintln!("[nini-desktop][qa] 4b. read back failed: {error}");
                return;
            }
        }
    }
    eprintln!("[nini-desktop][qa] 4b. save through editor FAILED: 标记未落盘（6 次尝试）");
}
