//! Window roles, launch routing and the two recent-lists.
//!
//! Phase 1 of `docs/DESKTOP-MODES.md`: a window is either a **host** (it owns
//! the local daemon for a project) or a **client** (a console for an agent that
//! runs elsewhere). The role is fixed at creation; a client window must never
//! reach `service.start` and must never touch the service home (`NINI_HOME`).
//!
//! Everything here is pure: it takes a `RecentStore`, argv/env strings and
//! returns a [`LaunchTarget`]. The Tauri layer (`windows.rs`, `main.rs`) maps
//! that onto real windows, so the routing can be unit-tested without a GUI.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// File name of the shell's own recents (projects and machines kept apart).
pub const RECENT_FILE: &str = "desktop-recent.json";
const RECENT_LIMIT: usize = 8;
/// The client connection record lives under a different `localStorage` key than
/// the host one; both windows share one web origin, so a single key would leak
/// the host's local token into a client window.
pub const CLIENT_STORAGE_KEY: &str = "nini.web.connection.client";
pub const HOST_STORAGE_KEY: &str = "nini.web.connection";

/// A window's role. `host` owns a daemon, `client` only a socket.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WindowMode {
    #[default]
    Host,
    Client,
}

impl WindowMode {
    pub fn as_str(self) -> &'static str {
        match self {
            WindowMode::Host => "host",
            WindowMode::Client => "client",
        }
    }

}

/// Whether this *process* is allowed to own a daemon. A client-only launch skips
/// workspace layout creation and service probing entirely.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ProcessMode {
    #[default]
    Host,
    Client,
}

impl ProcessMode {
    pub fn from_env(value: Option<&str>) -> Self {
        match value.map(str::trim) {
            Some("client") => ProcessMode::Client,
            _ => ProcessMode::Host,
        }
    }

    pub fn is_client(self) -> bool {
        matches!(self, ProcessMode::Client)
    }
}

/// What a window shows. Kept in `AppState` so close handling and reconnects can
/// tell a host console from a remote console without asking the webview.
#[derive(Clone, Debug, Default)]
pub struct WindowInfo {
    pub mode: WindowMode,
    /// Host only: the project (git worktree root, fallback chosen dir).
    pub project: Option<String>,
    /// Client only: human label for the remote machine.
    pub machine: Option<String>,
}

impl WindowInfo {
    pub fn host(project: impl Into<String>) -> Self {
        Self {
            mode: WindowMode::Host,
            project: Some(project.into()),
            machine: None,
        }
    }

    pub fn client(machine: Option<String>) -> Self {
        Self {
            mode: WindowMode::Client,
            project: None,
            machine,
        }
    }
}

/// What a client window should connect to, from `nini://pair`, the start screen
/// or the tray. Empty = open the connect page blank.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ClientRemote {
    /// Direct base URL (`http://host:4096`).
    pub url: Option<String>,
    pub token: Option<String>,
    /// Relay pairing.
    pub relay: Option<String>,
    pub code: Option<String>,
    /// Optional display label; derived from URL/host when absent.
    pub machine: Option<String>,
}

impl ClientRemote {
    pub fn is_empty(&self) -> bool {
        self.url.as_deref().unwrap_or("").is_empty()
            && self.relay.as_deref().unwrap_or("").is_empty()
            && self.code.as_deref().unwrap_or("").is_empty()
            && self.token.as_deref().unwrap_or("").is_empty()
            && self.machine.as_deref().unwrap_or("").is_empty()
    }

    /// `mac-mini`, the URL host, or `远程`.
    pub fn machine_label(&self) -> String {
        if let Some(machine) = self.machine.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            return machine.to_string();
        }
        if let Some(url) = self.url.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            if let Ok(parsed) = url::Url::parse(url) {
                if let Some(host) = parsed.host_str() {
                    return host.to_string();
                }
            }
            return url.to_string();
        }
        if self.relay.as_deref().map(str::trim).is_some_and(|v| !v.is_empty()) {
            return "中继".to_string();
        }
        "远程".to_string()
    }

    /// The `localStorage` record a client window should seed, if any.
    pub fn storage_record(&self) -> Option<serde_json::Value> {
        if let Some(relay) = self.relay.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            if let Some(code) = self.code.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                return Some(serde_json::json!({
                    "mode": "relay",
                    "relayUrl": relay,
                    "code": code,
                }));
            }
        }
        if let Some(url) = self.url.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            return Some(serde_json::json!({
                "mode": "direct",
                "baseUrl": url,
                "token": self.token.as_deref().unwrap_or(""),
            }));
        }
        None
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecentProject {
    pub path: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub opened_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecentMachine {
    pub machine: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub relay: String,
    #[serde(default)]
    pub opened_at: u64,
}

/// The two lists are stored in one file but never mixed.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RecentStore {
    #[serde(default)]
    pub projects: Vec<RecentProject>,
    #[serde(default)]
    pub machines: Vec<RecentMachine>,
}

impl RecentStore {
    pub fn load(path: &Path) -> Self {
        let Ok(raw) = std::fs::read_to_string(path) else {
            return Self::default();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    pub fn save(&self, path: &Path) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        match serde_json::to_string_pretty(self) {
            Ok(body) => {
                if let Err(error) = std::fs::write(path, body + "\n") {
                    eprintln!("[nini-desktop] cannot persist {}: {error}", path.display());
                }
            }
            Err(error) => eprintln!("[nini-desktop] cannot serialize recents: {error}"),
        }
    }

    pub fn record_project(&mut self, path: &str, name: &str, now: u64) {
        self.projects.retain(|entry| entry.path != path);
        self.projects.insert(
            0,
            RecentProject {
                path: path.to_string(),
                name: name.to_string(),
                opened_at: now,
            },
        );
        self.projects.truncate(RECENT_LIMIT);
    }

    pub fn record_machine(&mut self, machine: &str, url: &str, relay: &str, now: u64) {
        self.machines.retain(|entry| entry.machine != machine);
        self.machines.insert(
            0,
            RecentMachine {
                machine: machine.to_string(),
                url: url.to_string(),
                relay: relay.to_string(),
                opened_at: now,
            },
        );
        self.machines.truncate(RECENT_LIMIT);
    }

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "projects": self.projects,
            "machines": self.machines,
        })
    }
}

/// `desktop-recent.json` lives in the OS config dir, **not** under `NINI_HOME`:
/// a client-only launch must be able to list its remotes without reading the
/// service home. Falls back to the cwd so a stripped environment still works.
pub fn default_recent_path() -> PathBuf {
    let base = dirs::config_dir()
        .or_else(dirs::data_dir)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    base.join("Nini").join(RECENT_FILE)
}

// ------------------------------------------------------------------ registry

/// `<NINI_HOME>/projects.json` — the CLI's project registry (`nini_cli.projects`).
///
/// Read-only here: the desktop never writes the registry (the CLI owns the lock
/// and the port bookkeeping). We only borrow the "which projects has this
/// machine used, most recently first" answer so a first launch can host one
/// without asking the user to configure anything.
pub fn project_registry_path() -> PathBuf {
    let home = std::env::var_os("NINI_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| service_home());
    home.join("projects.json")
}

/// `~/.nini` with the same fallbacks as `service::home_dir`.
fn service_home() -> PathBuf {
    match dirs::home_dir().filter(|dir| !dir.as_os_str().is_empty()) {
        Some(dir) => dir.join(".nini"),
        None => PathBuf::from("."),
    }
}

/// One row of the CLI registry, reduced to what the launch needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegistryProject {
    pub name: String,
    pub path: String,
    /// RFC 3339; lexical order == chronological order for the format the CLI
    /// writes (UTC, fixed width).
    pub last_used: String,
}

/// Parse the CLI registry. A broken or missing file is an empty list — a first
/// launch must never fail because of it.
pub fn read_project_registry(path: &Path) -> Vec<RegistryProject> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
        eprintln!("[nini-desktop] ignoring unreadable {}", path.display());
        return Vec::new();
    };
    let Some(map) = value.as_object() else {
        return Vec::new();
    };
    let mut projects: Vec<RegistryProject> = map
        .iter()
        .filter_map(|(key, entry)| {
            let object = entry.as_object()?;
            let path = object
                .get("path")
                .and_then(|value| value.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| key.as_str())
                .to_string();
            let name = object
                .get("name")
                .and_then(|value| value.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| project_label(Path::new(&path)));
            let last_used = object
                .get("last_used")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            Some(RegistryProject {
                name,
                path,
                last_used,
            })
        })
        .collect();
    // Most recent first; ties keep a stable order so the choice is repeatable.
    projects.sort_by(|left, right| {
        right
            .last_used
            .cmp(&left.last_used)
            .then_with(|| left.path.cmp(&right.path))
    });
    projects
}

/// A path may be auto-hosted only when it can plausibly *be* a project.
///
/// `"/"` and the home directory are never that: a recent recorded from a CLI
/// started in `~` (or a stale QA launch with cwd `/`) must not make a fresh
/// launch silently start a daemon on the whole filesystem/home. Picking either
/// one explicitly in the folder dialog is still allowed.
fn is_plausible_project(path: &Path) -> bool {
    if !path.is_dir() {
        return false;
    }
    if path == Path::new("/") {
        return false;
    }
    match dirs::home_dir() {
        Some(home) if path == home => false,
        _ => true,
    }
}

/// The project a fresh launch should host, most specific source first:
/// `NINI_WORKSPACE` → the shell's own recents → the CLI registry. Only paths
/// that still exist (and are plausible projects) count.
pub fn default_project(recent: &RecentStore, registry: &[RegistryProject]) -> Option<PathBuf> {
    if let Some(first) = recent
        .projects
        .iter()
        .map(|entry| PathBuf::from(&entry.path))
        .find(|path| is_plausible_project(path))
    {
        return Some(first);
    }
    registry
        .iter()
        .map(|entry| PathBuf::from(&entry.path))
        .find(|path| is_plausible_project(path))
}

/// Extract a project path from `nini://project?path=...`.
pub fn parse_project_url(raw: &str) -> Option<PathBuf> {
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "nini" || url.host_str()? != "project" {
        return None;
    }
    for (key, value) in url.query_pairs() {
        if key == "path" {
            let value = value.trim().to_string();
            if !value.is_empty() {
                return Some(PathBuf::from(value));
            }
        }
    }
    None
}

/// `nini://pair?code=...&relay=...` (or `?url=...&token=...`) → remote payload.
pub fn parse_pair_url(raw: &str) -> Option<ClientRemote> {
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "nini" || url.host_str()? != "pair" {
        return None;
    }
    let mut remote = ClientRemote::default();
    for (key, value) in url.query_pairs() {
        let value = value.trim().to_string();
        if value.is_empty() {
            continue;
        }
        match key.as_ref() {
            "code" => remote.code = Some(value),
            "relay" => remote.relay = Some(value),
            "url" => remote.url = Some(value),
            "token" => remote.token = Some(value),
            "machine" => remote.machine = Some(value),
            _ => {}
        }
    }
    Some(remote)
}

/// What a `nini://` argument asks the shell to do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LaunchAction {
    /// Open/update the client window.
    Pair(ClientRemote),
    /// Open a host window for that project.
    Project(PathBuf),
}

/// Normalise a protocol-launch argument (Windows/shells quote inconsistently)
/// and classify it. Anything that is not a `nini://` URL returns `None`.
pub fn classify_arg(raw: &str) -> Option<LaunchAction> {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'');
    let candidate = trimmed.strip_prefix("--").unwrap_or(trimmed);
    if let Some(remote) = parse_pair_url(candidate) {
        return Some(LaunchAction::Pair(remote));
    }
    parse_project_url(candidate).map(LaunchAction::Project)
}

/// Where a fresh launch should land.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LaunchTarget {
    /// Fallback only (`NINI_DESKTOP_FORCE_START=1`): the embedded start page.
    Start,
    /// Open a host window for this project (daemon start/reuse allowed).
    Host(PathBuf),
    /// First launch with nothing remembered: a host window **without** a project
    /// (inline picker). No daemon until a project is chosen.
    HostEmpty,
    /// Client-only process: never touch the service home.
    Client,
}

#[cfg_attr(not(test), allow(dead_code))]
impl LaunchTarget {
    pub fn mode(&self) -> WindowMode {
        match self {
            LaunchTarget::Host(_) | LaunchTarget::HostEmpty => WindowMode::Host,
            LaunchTarget::Start => WindowMode::Host,
            LaunchTarget::Client => WindowMode::Client,
        }
    }

    /// The whole safety property: a client launch never starts a daemon, and a
    /// host window without a project has nothing to serve.
    pub fn starts_service(&self) -> bool {
        matches!(self, LaunchTarget::Host(_))
    }

    pub fn is_empty_host(&self) -> bool {
        matches!(self, LaunchTarget::HostEmpty)
    }
}

/// Decide the launch target from the environment, argv and the project sources.
///
/// Order (mirrors `docs/DESKTOP-MODES.md`):
/// 1. `NINI_DESKTOP_MODE=client` → client-only process;
/// 2. a `nini://pair` / `nini://project` argument wins;
/// 3. `NINI_DESKTOP_MODE=host`, or a QA hook → host;
/// 4. `NINI_WORKSPACE`;
/// 5. the shell's most recent project (that still exists);
/// 6. the CLI registry's most recently used project;
/// 7. otherwise a host window with no project (the inline picker).
///
/// The start screen is **not** part of a real launch any more: a fresh install
/// lands in a host window (`docs/DESKTOP-MODES.md`).
pub fn resolve_launch(
    env_mode: Option<&str>,
    recent: &RecentStore,
    registry: &[RegistryProject],
    workspace: Option<&str>,
    args: &[String],
    force_host: bool,
) -> LaunchTarget {
    if ProcessMode::from_env(env_mode).is_client() {
        return LaunchTarget::Client;
    }
    for raw in args {
        match classify_arg(raw) {
            Some(LaunchAction::Pair(_)) => return LaunchTarget::Client,
            Some(LaunchAction::Project(path)) => return LaunchTarget::Host(path),
            None => {}
        }
    }
    if force_host || env_mode.map(str::trim) == Some("host") {
        return LaunchTarget::Host(project_hint(recent, workspace));
    }
    if let Some(path) = workspace.map(str::trim).filter(|value| !value.is_empty()) {
        return LaunchTarget::Host(PathBuf::from(path));
    }
    match default_project(recent, registry) {
        Some(path) => LaunchTarget::Host(path),
        None => LaunchTarget::HostEmpty,
    }
}

/// Whether this **process** should be client-only. A `nini://pair` launch never
/// needs the service home; a `nini://project` launch does.
pub fn process_mode_for(env_mode: Option<&str>, args: &[String]) -> ProcessMode {
    if ProcessMode::from_env(env_mode).is_client() {
        return ProcessMode::Client;
    }
    let mut paired = false;
    for raw in args {
        match classify_arg(raw) {
            Some(LaunchAction::Project(_)) => return ProcessMode::Host,
            Some(LaunchAction::Pair(_)) => paired = true,
            None => {}
        }
    }
    if paired {
        ProcessMode::Client
    } else {
        ProcessMode::Host
    }
}

/// QA / scripted launches that must keep the old "always a console" behaviour
/// (snapshots, workspace scenarios) and can never fall through to the start
/// screen. A real first launch has none of these set.
pub fn force_host_from_env(env_mode: Option<&str>, workspace: Option<&str>) -> bool {
    if env_mode.map(str::trim) == Some("host") {
        return true;
    }
    if workspace.map(str::trim).is_some_and(|value| !value.is_empty()) {
        return true;
    }
    const HOOKS: [&str; 8] = [
        "NINI_DESKTOP_FORCE_HOST",
        "NINI_DESKTOP_QA",
        "NINI_DESKTOP_SWITCH_TO",
        "NINI_DESKTOP_SNAPSHOT",
        "NINI_DESKTOP_OPEN_IDENTITY",
        "NINI_DESKTOP_OPEN_CONNECTORS",
        "NINI_DESKTOP_OPEN_IMPORT",
        "NINI_DESKTOP_QA_IMPORT",
    ];
    HOOKS.iter().any(|name| {
        std::env::var(name)
            .map(|value| !value.trim().is_empty() && value.trim() != "0")
            .unwrap_or(false)
    })
}

/// Project used for a host window's title / `__NINI_DESKTOP__.project`.
fn project_hint(recent: &RecentStore, workspace: Option<&str>) -> PathBuf {
    if let Some(path) = workspace.map(str::trim).filter(|value| !value.is_empty()) {
        return PathBuf::from(path);
    }
    if let Some(first) = recent.projects.first() {
        return PathBuf::from(&first.path);
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// Display name for a project path (the last component).
pub fn project_label(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .filter(|name| !name.is_empty())
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .and_then(|dir| dir.file_name().map(|name| name.to_string_lossy().to_string()))
        })
        .unwrap_or_else(|| "project".to_string())
}

/// Resolve a directory to the git worktree root when possible, else the dir
/// itself. N119 owns the registry; this only makes the title/recents honest.
pub fn worktree_root(dir: &Path) -> PathBuf {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .arg("rev-parse")
        .arg("--show-toplevel")
        .output();
    match output {
        Ok(output) if output.status.success() => {
            let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if text.is_empty() {
                dir.to_path_buf()
            } else {
                PathBuf::from(text)
            }
        }
        _ => dir.to_path_buf(),
    }
}

pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn client_process_never_starts_a_service() {
        let target = resolve_launch(Some("client"), &RecentStore::default(), &[], None, &[], false);
        assert_eq!(target, LaunchTarget::Client);
        assert!(!target.starts_service(), "client launch must not start a daemon");
        assert_eq!(target.mode(), WindowMode::Client);
    }

    #[test]
    fn host_launch_starts_the_service() {
        let target = resolve_launch(Some("host"), &RecentStore::default(), &[], None, &[], true);
        assert!(matches!(target, LaunchTarget::Host(_)));
        assert!(target.starts_service());
        assert_eq!(target.mode(), WindowMode::Host);
    }

    #[test]
    fn a_fresh_install_lands_in_an_empty_host_window() {
        let target = resolve_launch(None, &RecentStore::default(), &[], None, &[], false);
        assert_eq!(target, LaunchTarget::HostEmpty);
        assert!(!target.starts_service(), "no project → no daemon");
        assert_eq!(target.mode(), WindowMode::Host, "still a host window");
        assert!(target.is_empty_host());
    }

    #[test]
    fn a_remembered_project_opens_host() {
        let dir = std::env::temp_dir().join(format!("nini-recent-host-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.to_string_lossy().to_string();
        let mut recent = RecentStore::default();
        recent.record_project(&path, "proj", 1);
        let target = resolve_launch(None, &recent, &[], None, &[], false);
        assert_eq!(target, LaunchTarget::Host(dir.clone()));
        assert!(target.starts_service());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recents_that_no_longer_exist_leave_the_inline_picker() {
        let mut recent = RecentStore::default();
        recent.record_project("/definitely/not/here", "gone", 9);
        let target = resolve_launch(None, &recent, &[], None, &[], false);
        assert_eq!(target, LaunchTarget::HostEmpty);
        assert!(!target.starts_service());
    }

    #[test]
    fn the_cli_registry_hosts_the_last_used_project() {
        let dir = std::env::temp_dir().join(format!("nini-reg-host-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.to_string_lossy().to_string();
        let registry = vec![RegistryProject {
            name: "demo".into(),
            path: path.clone(),
            last_used: "2026-12-03T10:00:00+00:00".into(),
        }];
        let target = resolve_launch(None, &RecentStore::default(), &registry, None, &[], false);
        assert_eq!(target, LaunchTarget::Host(PathBuf::from(&path)));
        assert!(target.starts_service());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleted_recents_fall_through_to_the_registry() {
        let mut recent = RecentStore::default();
        recent.record_project("/definitely/not/here", "gone", 9);
        let dir = std::env::temp_dir().join(format!("nini-reg-fall-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let registry = vec![RegistryProject {
            name: "here".into(),
            path: dir.to_string_lossy().to_string(),
            last_used: "2026-12-01T00:00:00+00:00".into(),
        }];
        let target = resolve_launch(None, &recent, &registry, None, &[], false);
        assert_eq!(target, LaunchTarget::Host(dir.clone()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn workspace_env_wins_over_every_remembered_project() {
        let mut recent = RecentStore::default();
        recent.record_project("/Users/example/nini", "nini", 9);
        let target = resolve_launch(None, &recent, &[], Some("/tmp/demo"), &[], false);
        assert_eq!(target, LaunchTarget::Host(PathBuf::from("/tmp/demo")));
    }

    #[test]
    fn root_or_home_is_never_auto_hosted() {
        let mut recent = RecentStore::default();
        recent.record_project("/", "root", 9);
        if let Some(home) = dirs::home_dir() {
            recent.record_project(&home.to_string_lossy(), "home", 8);
        }
        let target = resolve_launch(None, &recent, &[], None, &[], false);
        assert_eq!(
            target,
            LaunchTarget::HostEmpty,
            "a polluted recent must not host / or ~"
        );
        // An explicitly chosen path is still honoured (NINI_WORKSPACE).
        let target = resolve_launch(None, &recent, &[], Some("/tmp/demo"), &[], false);
        assert_eq!(target, LaunchTarget::Host(PathBuf::from("/tmp/demo")));
    }

    #[test]
    fn registry_parsing_sorts_by_last_used_and_ignores_junk() {
        let dir = std::env::temp_dir().join(format!("nini-reg-parse-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("projects.json");
        std::fs::write(
            &path,
            r#"{
              "/a": { "name": "a", "path": "/a", "last_used": "2026-11-01T00:00:00+00:00" },
              "/b": { "name": "b", "path": "/b", "last_used": "2026-12-02T00:00:00+00:00" },
              "/c": "not an object",
              "/d": { "last_used": "2026-10-01T00:00:00+00:00" }
            }"#,
        )
        .unwrap();
        let registry = read_project_registry(&path);
        assert_eq!(registry.len(), 3, "the string entry is ignored");
        assert_eq!(registry[0].path, "/b");
        assert_eq!(registry[1].path, "/a");
        // A row without `path`/`name` falls back to the map key and its basename.
        assert_eq!(registry[2].path, "/d");
        assert_eq!(registry[2].name, "d");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_broken_registry_is_just_empty() {
        let dir = std::env::temp_dir().join(format!("nini-reg-broken-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("projects.json");
        std::fs::write(&path, "{not json").unwrap();
        assert!(read_project_registry(&path).is_empty());
        assert!(read_project_registry(&dir.join("missing.json")).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pair_arg_routes_to_client_not_host() {
        let parsed = args(&["nini://pair?code=ABCDE-FGHJK&relay=wss%3A%2F%2Frelay.example"]);
        let target = resolve_launch(None, &RecentStore::default(), &[], None, &parsed, true);
        assert_eq!(target, LaunchTarget::Client);
        assert!(!target.starts_service());
    }

    #[test]
    fn project_arg_routes_to_host() {
        let parsed = args(&["nini://project?path=%2Ftmp%2Fdemo"]);
        let target = resolve_launch(None, &RecentStore::default(), &[], None, &parsed, false);
        assert_eq!(target, LaunchTarget::Host(PathBuf::from("/tmp/demo")));
        assert!(target.starts_service());
    }

    #[test]
    fn pair_launch_makes_the_process_client_only() {
        let pair = args(&["nini://pair?code=ABCDE-FGHJK&relay=wss%3A%2F%2Fr.example"]);
        assert_eq!(process_mode_for(None, &pair), ProcessMode::Client);
        // A project URL still needs the service home.
        let project = args(&["nini://project?path=%2Ftmp%2Fdemo"]);
        assert_eq!(process_mode_for(None, &project), ProcessMode::Host);
        assert_eq!(process_mode_for(Some("client"), &[]), ProcessMode::Client);
        assert_eq!(process_mode_for(None, &[]), ProcessMode::Host);
    }

    #[test]
    fn classify_pair_payload_decodes_fields() {
        let action = classify_arg(r#""nini://pair?code=ABCDE-FGHJK&relay=wss://r.example&machine=mac-mini""#)
            .expect("pair url");
        match action {
            LaunchAction::Pair(remote) => {
                assert_eq!(remote.code.as_deref(), Some("ABCDE-FGHJK"));
                assert_eq!(remote.relay.as_deref(), Some("wss://r.example"));
                assert_eq!(remote.machine_label(), "mac-mini");
            }
            _ => panic!("expected a pair action"),
        }
    }

    #[test]
    fn foreign_arguments_are_ignored() {
        assert!(classify_arg("--autostart").is_none());
        assert!(classify_arg("https://example.com").is_none());
        assert!(classify_arg("nini://pair").is_some());
    }

    #[test]
    fn client_remote_labels_and_storage() {
        let direct = ClientRemote {
            url: Some("http://mac-mini.local:4096".into()),
            token: Some("abc".into()),
            ..Default::default()
        };
        assert_eq!(direct.machine_label(), "mac-mini.local");
        let record = direct.storage_record().unwrap();
        assert_eq!(record["mode"], "direct");
        assert_eq!(record["baseUrl"], "http://mac-mini.local:4096");

        let relay = ClientRemote {
            relay: Some("wss://relay.example".into()),
            code: Some("ABCDEFGHJK".into()),
            ..Default::default()
        };
        assert_eq!(relay.machine_label(), "中继");
        assert_eq!(relay.storage_record().unwrap()["mode"], "relay");
        assert!(ClientRemote::default().storage_record().is_none());
    }

    #[test]
    fn recents_are_stored_per_kind_and_deduped() {
        let mut store = RecentStore::default();
        store.record_project("/a", "a", 1);
        store.record_project("/b", "b", 2);
        store.record_project("/a", "a", 3);
        assert_eq!(store.projects.len(), 2);
        assert_eq!(store.projects[0].path, "/a");
        assert_eq!(store.projects[1].path, "/b");

        store.record_machine("mac-mini", "http://mini:4096", "", 4);
        store.record_machine("mac-mini", "http://mini:4096", "", 5);
        assert_eq!(store.machines.len(), 1);
        // The two lists never bleed into each other.
        assert_eq!(store.projects.len(), 2);
    }

    #[test]
    fn recents_round_trip_through_disk() {
        let dir = std::env::temp_dir().join(format!("nini-recent-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join(RECENT_FILE);
        let mut store = RecentStore::default();
        store.record_project("/Users/example/nini", "nini", 7);
        store.record_machine("mac-mini", "http://mini:4096", "wss://r", 8);
        store.save(&path);
        let loaded = RecentStore::load(&path);
        assert_eq!(loaded.projects.len(), 1);
        assert_eq!(loaded.projects[0].name, "nini");
        assert_eq!(loaded.machines[0].machine, "mac-mini");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
