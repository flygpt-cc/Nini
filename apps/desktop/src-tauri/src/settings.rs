//! User-facing desktop preferences, persisted next to the service home.
//!
//! Only two switches exist today (global shortcut, autostart). Autostart is
//! owned by the OS (a LaunchAgent managed by `tauri-plugin-autostart`); this
//! file mirrors it so the tray checkbox still reflects the last decision if the
//! plugin cannot answer (e.g. a sandboxed dev build).

use std::path::Path;

use serde::{Deserialize, Serialize};

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub global_shortcut: bool,
    pub autostart: bool,
    /// True when the client console window was open the last time the app was
    /// running. Lets a restart / Dock click bring the remote window back.
    pub last_client_open: bool,
    /// True once the "hidden to the tray, the service keeps running" hint has
    /// been shown. Kept in the settings file so it is once *ever*, not once per
    /// launch.
    pub tray_hint_shown: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            global_shortcut: default_true(),
            autostart: false,
            last_client_open: false,
            tray_hint_shown: false,
        }
    }
}

pub fn load(path: &Path) -> Settings {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Settings::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save(path: &Path, settings: &Settings) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    match serde_json::to_string_pretty(settings) {
        Ok(body) => {
            if let Err(error) = std::fs::write(path, body + "\n") {
                eprintln!("[nini-desktop] cannot persist {}: {error}", path.display());
            }
        }
        Err(error) => eprintln!("[nini-desktop] cannot serialize settings: {error}"),
    }
}
