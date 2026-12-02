//! Switching workspaces at runtime.
//!
//! A switch is: rewrite `<root>/active` → stop the daemon of the old workspace →
//! adopt `<root>/workspaces/<name>` as the service home → start → reconnect the
//! windows. Every step before "start succeeded" is rolled back, so a failed
//! switch always leaves the shell pointing at a workspace whose daemon runs.

use tauri::{AppHandle, Emitter, Manager};

use crate::service::ServiceManager;
use crate::state::AppState;
use crate::workspace::{validate_name, WorkspaceManager};

pub async fn switch(app: &AppHandle, name: &str) -> Result<String, String> {
    validate_name(name)?;
    let workspaces: WorkspaceManager = app.state::<AppState>().workspaces.clone();
    if !workspaces.exists(name) {
        return Err(format!("工作区 {name} 不存在"));
    }

    let previous_service = app.state::<AppState>().service();
    let previous_name = workspaces.active_name();
    if previous_name.as_deref() == Some(name) {
        // Still make sure the daemon is up: the menu item is also a "make this
        // workspace live" shortcut.
        if previous_service.status().state() != "running" {
            previous_service.start(app).await?;
            announce(app, name);
        }
        return Ok(format!("当前已是工作区 {name}"));
    }

    // 1. Move the pointer first. If the process dies here the next boot still
    //    lands on a valid workspace (the daemon is simply stopped).
    workspaces.set_active(name)?;

    // 2. Stop the old daemon while we still know its pid/log location.
    if let Err(error) = previous_service.stop(app).await {
        if let Some(old) = previous_name.clone() {
            let _ = workspaces.set_active(&old);
        }
        let port = previous_service.port;
        return Err(format!(
            "无法停止旧工作区的服务（端口 {port}），已回滚 active：{error}\n\
             排查：`lsof -nP -iTCP:{port} -sTCP:LISTEN` 找到占用进程；\
             若它是由别的终端 / 别的 NINI_HOME 启动的，先结束该进程再切换。"
        ));
    }

    // 3. Adopt the new home *before* starting so `token()`/`status()` read it.
    let next_service = ServiceManager::at(workspaces.dir(name));
    app.state::<AppState>().replace_service(next_service.clone());

    match next_service.start(app).await {
        Ok(outcome) => {
            workspaces.touch_last_used(name);
            announce(app, name);
            let status = next_service.status();
            eprintln!(
                "[nini-desktop] 切换到工作区 {name}（{}）",
                outcome.describe()
            );
            Ok(format!("已切换到工作区 {name}（{}）", status.summary()))
        }
        Err(error) => {
            // Roll back everything: pointer, state and (best effort) the daemon.
            if let Some(old) = previous_name.as_deref() {
                let _ = workspaces.set_active(old);
            }
            app.state::<AppState>().replace_service(previous_service.clone());
            let recovered = previous_service.start(app).await;
            announce(app, previous_name.as_deref().unwrap_or("default"));
            let hint = match recovered {
                Ok(_) => "已恢复旧工作区的服务".to_string(),
                Err(recover) => format!("旧工作区服务也未能恢复：{recover}"),
            };
            Err(format!(
                "切换到工作区 {name} 失败，已回滚 active 指针（{hint}）：{error}"
            ))
        }
    }
}

/// Rebuild the tray status/menus and tell the windows to reconnect.
fn announce(app: &AppHandle, name: &str) {
    let state = app.state::<AppState>();
    let service = state.service();
    let status = service.status();
    crate::tray::refresh(app, &status);
    crate::tray::refresh_workspaces(app);
    let _ = app.emit("nini://service", status.to_json());
    let _ = app.emit(
        "nini://workspace",
        serde_json::json!({ "name": name, "home": service.home.to_string_lossy() }),
    );
    // A new workspace means a new token: re-seed every window and reload it,
    // otherwise the console sits on a 401 from the previous token.
    crate::windows::reconnect_all(app);
}
