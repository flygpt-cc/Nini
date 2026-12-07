//! Shared application state managed by Tauri.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::sync::Mutex;

use serde_json::Value;

use crate::lang::{Lang, Language, Source};
use crate::launch::{
    self, ClientRemote, ProcessMode, RecentStore, WindowInfo, WindowMode,
};
use crate::service::ServiceManager;
use crate::settings::Settings;
use crate::tray::TrayItems;
use crate::workspace::{WorkspaceManager, DEFAULT_WORKSPACE};

pub struct AppState {
    /// `host` (owns a daemon) or `client` (a console for another machine).
    process: ProcessMode,
    /// `<root>/workspaces/*` + the `active` pointer. Pure filesystem logic.
    pub workspaces: WorkspaceManager,
    /// Service manager for the **active** workspace. Replaced on every switch;
    /// `service()` hands out a clone so no guard is held across an `.await`.
    service: Mutex<ServiceManager>,
    pub settings: Mutex<Settings>,
    /// The shell's language (env → `desktop.json` → OS locale → zh). Guarded by a
    /// mutex because a switch rewrites `desktop.json` and every native surface.
    pub language: Mutex<Language>,
    /// Tray menu handles; filled once the tray exists so the 5 s poller can
    /// rewrite the status line and enable/disable service actions.
    pub items: Mutex<Option<TrayItems>>,
    /// Last `nini://pair` payload, replayed to a client window created afterwards.
    pub pending_pair: Mutex<Option<Value>>,
    pub window_seq: AtomicUsize,
    /// label → role (+ project / machine) for every console window.
    windows: Mutex<HashMap<String, WindowInfo>>,
    /// Projects and remotes, kept apart. Stored in the OS config dir, never in
    /// the service home, so a client launch can list remotes without reading
    /// `NINI_HOME`.
    recent: Mutex<RecentStore>,
    recent_path: PathBuf,
    /// The project the host side is serving (set by `boot_host` / `open_host_window`).
    /// `None` = a host window with no project yet: no daemon, tray says so.
    host_project: Mutex<Option<String>>,
}

impl AppState {
    pub fn new(process: ProcessMode) -> Self {
        let workspaces = WorkspaceManager::from_env();
        // A client-only launch must not create or migrate anything under
        // `NINI_HOME`; it only needs a `ServiceManager` value it will never use.
        let active = if process.is_client() {
            None
        } else {
            match workspaces.ensure_layout() {
                Ok(name) => Some(name),
                Err(error) => {
                    eprintln!(
                        "[nini-desktop] 工作区初始化失败，退回 {DEFAULT_WORKSPACE}: {error}"
                    );
                    Some(DEFAULT_WORKSPACE.to_string())
                }
            }
        };
        let home = active
            .as_deref()
            .map(|name| workspaces.dir(name))
            .unwrap_or_else(|| workspaces.root().join("workspaces").join(DEFAULT_WORKSPACE));
        let service = ServiceManager::at(home);
        // Settings are shell preferences stored next to the service home; a
        // client process uses defaults and never reads that file.
        let settings = if process.is_client() {
            Settings::default()
        } else {
            crate::settings::load(&Self::settings_path_for(&workspaces))
        };
        let recent_path = launch::default_recent_path();
        let recent = RecentStore::load(&recent_path);
        // Resolve the language before the tray exists: the menu is built from it.
        let language = Language::load(workspaces.root());
        Self {
            process,
            workspaces,
            service: Mutex::new(service),
            settings: Mutex::new(settings),
            language: Mutex::new(language),
            items: Mutex::new(None),
            pending_pair: Mutex::new(None),
            window_seq: AtomicUsize::new(1),
            windows: Mutex::new(HashMap::new()),
            recent: Mutex::new(recent),
            recent_path,
            host_project: Mutex::new(None),
        }
    }

    /// Shell preferences live at the root: they are not per workspace.
    fn settings_path_for(workspaces: &WorkspaceManager) -> PathBuf {
        workspaces.root().join("desktop-settings.json")
    }

    /// True when this whole process is a remote console (no daemon allowed).
    pub fn client_process(&self) -> bool {
        self.process.is_client()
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

    // ------------------------------------------------------------- language

    /// The active language, for every native surface (`zh` / `en`).
    pub fn lang(&self) -> Lang {
        self.language
            .lock()
            .map(|guard| guard.get())
            .unwrap_or(Lang::Zh)
    }

    pub fn lang_source(&self) -> Source {
        self.language
            .lock()
            .map(|guard| guard.source())
            .unwrap_or(Source::Default)
    }

    /// `<root>/desktop.json` — the record the start page and the console both
    /// write (`lang`).
    pub fn language_path(&self) -> PathBuf {
        self.language
            .lock()
            .map(|guard| guard.path().to_path_buf())
            .unwrap_or_else(|_| self.workspaces.root().join(crate::lang::DESKTOP_FILE))
    }

    // ------------------------------------------------------------- windows

    pub fn register_window(&self, label: &str, info: WindowInfo) {
        if let Ok(mut guard) = self.windows.lock() {
            guard.insert(label.to_string(), info);
        }
    }

    pub fn unregister_window(&self, label: &str) {
        if let Ok(mut guard) = self.windows.lock() {
            guard.remove(label);
        }
    }

    pub fn window_info(&self, label: &str) -> Option<WindowInfo> {
        self.windows
            .lock()
            .ok()
            .and_then(|guard| guard.get(label).cloned())
    }

    /// Labels of open windows with `mode`, in registration order (stable enough
    /// for "is this the last host window?" and for focusing the first console).
    pub fn labels_with_mode(&self, mode: WindowMode) -> Vec<String> {
        let Ok(guard) = self.windows.lock() else {
            return Vec::new();
        };
        let mut labels: Vec<String> = guard
            .iter()
            .filter(|(_, info)| info.mode == mode)
            .map(|(label, _)| label.clone())
            .collect();
        labels.sort();
        labels
    }

    pub fn host_window_count(&self) -> usize {
        self.labels_with_mode(WindowMode::Host).len()
    }

    // ---------------------------------------------------------- host project

    /// Record the project the host side is serving. Only ever set to `Some` in
    /// normal use; the empty host window simply never sets it.
    pub fn set_host_project(&self, project: Option<&str>) {
        let value = project
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        if let Ok(mut guard) = self.host_project.lock() {
            if value.is_some() || guard.is_none() {
                *guard = value;
            }
        }
    }

    pub fn host_project(&self) -> Option<String> {
        self.host_project
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }

    /// `false` → the tray shows 「未选择项目」 and the service controls are off.
    pub fn has_project(&self) -> bool {
        self.host_project().is_some()
    }

    // -------------------------------------------------------------- recents

    pub fn recent_snapshot(&self) -> RecentStore {
        self.recent
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    pub fn record_project(&self, path: &str, name: &str) {
        if let Ok(mut guard) = self.recent.lock() {
            guard.record_project(path, name, launch::now_secs());
            guard.save(&self.recent_path);
        }
    }

    pub fn record_machine(&self, entry: launch::RecentMachine) {
        if let Ok(mut guard) = self.recent.lock() {
            guard.record_machine(entry);
            guard.save(&self.recent_path);
        }
    }

    /// Remember one remote connection: every path (host sheet, client connect
    /// page, deep link, tray) ends here so the tray and 「最近」 agree.
    pub fn record_client(&self, remote: &ClientRemote) {
        // A relay remote has **no machine identity yet**: the only thing known
        // here is the relay URL, and using its host as a key made every machine
        // behind one relay overwrite the others. Relay history lives in the
        // pairing address book (`pairings.rs`), written by the client window
        // once it has the daemon's `machine_id`.
        if remote
            .relay
            .as_deref()
            .map(str::trim)
            .is_some_and(|value| !value.is_empty())
        {
            return;
        }
        self.record_machine(remote.to_recent(launch::now_secs()));
    }

    /// Mirror "a client window is open" into the shell settings so the next
    /// launch / Dock click can bring it back. A client-only process never
    /// writes settings (it must not create a workspace layout).
    pub fn set_last_client_open(&self, open: bool) {
        if self.client_process() {
            return;
        }
        let mut settings = self.settings_snapshot();
        if settings.last_client_open == open {
            return;
        }
        settings.last_client_open = open;
        self.update_settings(settings);
    }

    /// `true` the first time it is called (and only then): the caller shows the
    /// one-off "Nini keeps running in the background" hint and this records that
    /// it happened, so later launches stay quiet.
    pub fn claim_tray_hint(&self) -> bool {
        if self.client_process() {
            return false;
        }
        let mut settings = self.settings_snapshot();
        if settings.tray_hint_shown {
            return false;
        }
        settings.tray_hint_shown = true;
        self.update_settings(settings);
        true
    }
}
