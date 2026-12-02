//! Shared application state managed by Tauri.

use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::sync::Mutex;

use serde_json::Value;

use crate::service::ServiceManager;
use crate::settings::Settings;
use crate::tray::TrayItems;

pub struct AppState {
    pub service: ServiceManager,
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
        let service = ServiceManager::new();
        let settings = crate::settings::load(&Self::settings_path_for(&service.home));
        Self {
            service,
            settings: Mutex::new(settings),
            items: Mutex::new(None),
            pending_pair: Mutex::new(None),
            window_seq: AtomicUsize::new(1),
        }
    }

    fn settings_path_for(home: &std::path::Path) -> PathBuf {
        home.join("desktop-settings.json")
    }

    pub fn settings_path(&self) -> PathBuf {
        Self::settings_path_for(&self.service.home)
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
