//! Shared application state managed by Tauri.

use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::sync::Mutex;

use serde_json::Value;

use crate::service::ServiceManager;
use crate::settings::Settings;
use crate::tray::TrayItems;
use crate::workspace::{WorkspaceManager, DEFAULT_WORKSPACE};

pub struct AppState {
    /// `<root>/workspaces/*` + the `active` pointer. Pure filesystem logic.
    pub workspaces: WorkspaceManager,
    /// Service manager for the **active** workspace. Replaced on every switch;
    /// `service()` hands out a clone so no guard is held across an `.await`.
    service: Mutex<ServiceManager>,
    pub settings: Mutex<Settings>,
    /// Tray menu handles; filled once the tray exists so the 5 s poller can
    /// rewrite the status line and enable/disable service actions.
    pub items: Mutex<Option<TrayItems>>,
    /// Last `nini://pair` payload, replayed to a window created afterwards.
    pub pending_pair: Mutex<Option<Value>>,
    pub window_seq: AtomicUsize,
}

impl AppState {
    pub fn new() -> Self {
        let workspaces = WorkspaceManager::from_env();
        let active = match workspaces.ensure_layout() {
            Ok(name) => name,
            Err(error) => {
                eprintln!("[nini-desktop] 工作区初始化失败，退回 {DEFAULT_WORKSPACE}: {error}");
                DEFAULT_WORKSPACE.to_string()
            }
        };
        let service = ServiceManager::at(workspaces.dir(&active));
        let settings = crate::settings::load(&Self::settings_path_for(&workspaces));
        Self {
            workspaces,
            service: Mutex::new(service),
            settings: Mutex::new(settings),
            items: Mutex::new(None),
            pending_pair: Mutex::new(None),
            window_seq: AtomicUsize::new(1),
        }
    }

    /// Shell preferences live at the root: they are not per workspace.
    fn settings_path_for(workspaces: &WorkspaceManager) -> PathBuf {
        workspaces.root().join("desktop-settings.json")
    }

    /// Clone of the manager for the active workspace (safe across `.await`).
    pub fn service(&self) -> ServiceManager {
        self.service
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_else(|poisoned| poisoned.into_inner().clone())
    }

    /// Point every later `service()` call at another workspace.
    pub fn replace_service(&self, next: ServiceManager) {
        match self.service.lock() {
            Ok(mut guard) => *guard = next,
            Err(poisoned) => *poisoned.into_inner() = next,
        }
    }

    pub fn settings_path(&self) -> PathBuf {
        Self::settings_path_for(&self.workspaces)
    }

    pub fn settings_snapshot(&self) -> Settings {
        self.settings
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    pub fn update_settings(&self, next: Settings) {
        if let Ok(mut guard) = self.settings.lock() {
            *guard = next.clone();
        }
        crate::settings::save(&self.settings_path(), &next);
    }
}
