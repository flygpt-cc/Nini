//! Local `nini-service` lifecycle: probe, start, stop, logs.
//!
//! The desktop app is only a shell — it never embeds the daemon. It reuses a
//! service that is already listening on `127.0.0.1:4096` (and proves it speaks
//! *our* token via `/api/info`), otherwise it shells out to
//! `nini serve --detach` (or `uv run nini serve --detach`).
//!
//! Everything is scoped to `NINI_HOME` (default `~/.nini`) so a test run can
//! point at a throwaway home without touching the user's real daemon.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::AppHandle;
use tauri_plugin_shell::ShellExt;

pub const DEFAULT_PORT: u16 = 4096;
/// Token auth is enforced by the service; `/health` stays open (contract §6).
const HEALTH_TIMEOUT: Duration = Duration::from_millis(800);

#[derive(Clone, Debug)]
pub struct ServiceManager {
    pub home: PathBuf,
    pub port: u16,
    pub workspace: PathBuf,
    pub repo_root: PathBuf,
}

#[derive(Clone, Debug)]
pub struct ServiceStatus {
    pub port: u16,
    /// Something answers `GET /health` with 200.
    pub running: bool,
    /// ... and it accepts our token (`GET /api/info` → 200).
    pub authorized: bool,
    /// A TCP connect succeeded but it is not a healthy nini-service.
    pub port_open: bool,
    /// pid from `$NINI_HOME/service.pid` when that process is alive.
    pub pid: Option<u32>,
}

impl ServiceStatus {
    /// `running` / `auth-mismatch` / `foreign` / `stopped`.
    pub fn state(&self) -> &'static str {
        if self.running && self.authorized {
            "running"
        } else if self.running {
            "auth-mismatch"
        } else if self.port_open {
            "foreign"
        } else {
            "stopped"
        }
    }

    pub fn summary(&self) -> String {
        match self.state() {
            "running" => format!("● 运行中 :{}", self.port),
            "auth-mismatch" => format!("◐ 运行中 :{}（token 不匹配）", self.port),
            "foreign" => format!("⚠ 端口 :{} 被其他进程占用", self.port),
            _ => format!("○ 未运行 :{}", self.port),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "state": self.state(),
            "summary": self.summary(),
            "port": self.port,
            "tokenMatches": self.authorized,
            "pid": self.pid,
        })
    }
}

#[derive(Clone, Debug)]
pub enum StartOutcome {
    Started,
    Reused,
}

impl StartOutcome {
    pub fn describe(&self) -> String {
        match self {
            StartOutcome::Started => "nini-service 已启动".to_string(),
            StartOutcome::Reused => "已复用运行中的 nini-service".to_string(),
        }
    }
}

impl ServiceManager {
    /// A manager for one explicit `NINI_HOME` (= one workspace directory).
    ///
    /// The desktop shell owns the root and picks the workspace
    /// (`crate::workspace`), so the home is never read from the environment here.
    pub fn at(home: impl Into<PathBuf>) -> Self {
        let home = home.into();
        let port = std::env::var("NINI_PORT")
            .ok()
            .and_then(|value| value.trim().parse::<u16>().ok())
            .unwrap_or(DEFAULT_PORT);
        // The daemon treats `~` as the agent workspace; the app has no cwd of
        // its own (a bundle launched from Finder starts at `/`).
        let workspace = std::env::var("NINI_WORKSPACE")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(|value| expand_home(&value))
            .unwrap_or_else(home_dir);
        let repo_root = std::env::var("NINI_REPO")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(|value| expand_home(&value))
            .unwrap_or_else(|| {
                // apps/desktop/src-tauri -> repo root (dev builds only; a
                // bundle falls back to the installed `nini` on PATH).
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .ancestors()
                    .nth(3)
                    .map(Path::to_path_buf)
                    .unwrap_or_else(home_dir)
            });
        Self {
            home,
            port,
            workspace,
            repo_root,
        }
    }

    pub fn token_path(&self) -> PathBuf {
        self.home.join("token")
    }

    pub fn pid_path(&self) -> PathBuf {
        self.home.join("service.pid")
    }

    pub fn log_path(&self) -> PathBuf {
        self.home.join("logs").join("service.log")
    }

    pub fn token(&self) -> Option<String> {
        let raw = std::fs::read_to_string(self.token_path()).ok()?;
        let token = raw.trim().to_string();
        if token.is_empty() {
            None
        } else {
            Some(token)
        }
    }

    pub fn live_pid(&self) -> Option<u32> {
        let raw = std::fs::read_to_string(self.pid_path()).ok()?;
        let pid = raw.trim().parse::<u32>().ok()?;
        if pid_alive(pid) {
            Some(pid)
        } else {
            let _ = std::fs::remove_file(self.pid_path());
            None
        }
    }

    pub fn status(&self) -> ServiceStatus {
        let port_open = TcpStream::connect_timeout(
            &SocketAddr::from(([127, 0, 0, 1], self.port)),
            Duration::from_millis(400),
        )
        .is_ok();

        if !port_open {
            return ServiceStatus {
                port: self.port,
                running: false,
                authorized: false,
                port_open: false,
                pid: self.live_pid(),
            };
        }

        let running = http_get(self.port, "/health", None, HEALTH_TIMEOUT)
            .map(|(code, _)| code == 200)
            .unwrap_or(false);
        let authorized = if running {
            match self.token() {
                Some(token) => http_get(self.port, "/api/info", Some(&token), HEALTH_TIMEOUT)
                    .map(|(code, _)| code == 200)
                    .unwrap_or(false),
                None => false,
            }
        } else {
            false
        };

        ServiceStatus {
            port: self.port,
            running,
            authorized,
            port_open,
            pid: self.live_pid(),
        }
    }

    /// Reuse a healthy service, otherwise `nini serve --detach` and wait for it.
    pub async fn start(&self, app: &AppHandle) -> Result<StartOutcome, String> {
        let status = self.status();
        match status.state() {
            "running" => return Ok(StartOutcome::Reused),
            "auth-mismatch" => {
                return Err(format!(
                    "端口 {} 上已有 nini-service，但 {} 里的 token 不被它接受；\
                     可能用了另一个 NINI_HOME。未做任何改动。",
                    self.port,
                    self.token_path().display()
                ))
            }
            "foreign" => {
                return Err(format!(
                    "端口 {} 已被其他进程占用（/health 不是 nini-service）。未做任何改动。",
                    self.port
                ))
            }
            _ => {}
        }

        let (program, args) = self.launcher()?;
        let mut command = app
            .shell()
            .command(program.clone())
            .args(args)
            .env("NINI_HOME", self.home.to_string_lossy().to_string())
            .env("PATH", merged_path())
            .current_dir(self.workspace.clone());
        if let Some(parent) = self.log_path().parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        command = command.env("NINI_WORKSPACE", self.workspace.to_string_lossy().to_string());

        let output = command
            .output()
            .await
            .map_err(|error| format!("无法执行 {program}: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "{program} serve --detach 失败（{:?}）：\n{}",
                output.status.code(),
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }

        for _ in 0..100 {
            if self.status().state() == "running" {
                return Ok(StartOutcome::Started);
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        Err(format!(
            "nini-service 在 20s 内没有健康（端口 {}）。日志：{}",
            self.port,
            self.log_path().display()
        ))
    }

    /// Prefer `nini stop`; fall back to the pid file when the CLI has no such
    /// command (it does not today). Never kills a process we cannot identify.
    pub async fn stop(&self, app: &AppHandle) -> Result<String, String> {
        let status = self.status();
        if status.state() == "stopped" {
            return Ok(format!("nini-service 未运行（:{} 空闲）", self.port));
        }

        if let Ok((program, _)) = self.launcher() {
            let attempt = app
                .shell()
                .command(program.clone())
                .arg("stop")
                .env("NINI_HOME", self.home.to_string_lossy().to_string())
                .env("PATH", merged_path())
                .output()
                .await;
            if let Ok(output) = attempt {
                if output.status.success() && self.status().state() == "stopped" {
                    return Ok("已通过 `nini stop` 停止服务".to_string());
                }
            }
        }

        let Some(pid) = self.live_pid() else {
            return Err(format!(
                "端口 {} 上有服务，但没有可用的 {}；它不是由 `nini serve --detach` 启动的，未做处理。",
                self.port,
                self.pid_path().display()
            ));
        };

        // Polite attempt first: SIGTERM on Unix, `taskkill` without `/F` on
        // Windows. A windowless daemon usually ignores the latter, so the grace
        // period there is shorter — the forced pass follows immediately.
        terminate(pid, false);
        let grace = if cfg!(windows) { 15 } else { 50 };
        for _ in 0..grace {
            if !pid_alive(pid) {
                let _ = std::fs::remove_file(self.pid_path());
                return Ok(format!("已停止 nini-service（pid {pid}）"));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        terminate(pid, true);
        for _ in 0..20 {
            if !pid_alive(pid) {
                let _ = std::fs::remove_file(self.pid_path());
                return Ok(format!("已强制停止 nini-service（pid {pid}）"));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Err(format!("pid {pid} 在强制终止后仍然存活"))
    }

    pub fn open_logs(&self, app: &AppHandle) -> Result<(), String> {
        let path = self.log_path();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        if !path.exists() {
            let _ = std::fs::write(&path, "nini-service 还没有写过日志。\n");
        }
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_path(path.to_string_lossy().to_string(), None::<&str>)
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    /// (program, args) that starts a detached daemon.
    fn launcher(&self) -> Result<(String, Vec<String>), String> {
        let base: Vec<String> = vec![
            "serve".to_string(),
            "--detach".to_string(),
            "--port".to_string(),
            self.port.to_string(),
            "--workspace".to_string(),
            self.workspace.to_string_lossy().to_string(),
        ];

        if let Some(bin) = std::env::var("NINI_BIN").ok().filter(|p| !p.trim().is_empty()) {
            return Ok((bin, base));
        }
        for candidate in self.nini_candidates() {
            if is_executable(&candidate) {
                return Ok((candidate.to_string_lossy().to_string(), base));
            }
        }
        if let Some(uv) = which("uv") {
            let mut args = vec![
                "run".to_string(),
                "--project".to_string(),
                self.repo_root.to_string_lossy().to_string(),
                "nini".to_string(),
            ];
            args.extend(base);
            return Ok((uv, args));
        }
        // The candidate list differs per OS: a venv puts the entry point in
        // `Scripts\` on Windows and in `bin/` everywhere else.
        let venv_hint = if cfg!(windows) {
            r".venv\Scripts\nini.exe（含 nini.cmd）"
        } else {
            ".venv/bin/nini"
        };
        Err(format!(
            "找不到 nini 可执行文件（试过 PATH、{}/{venv_hint}、用户目录下的 .local/bin），也找不到 uv。\
             请先 `make dev` 或 `uv sync` 准备环境。",
            self.repo_root.display()
        ))
    }

    fn nini_candidates(&self) -> Vec<PathBuf> {
        let mut candidates = Vec::new();
        if let Some(found) = which("nini") {
            candidates.push(PathBuf::from(found));
        }
        // `uv sync` layout: `bin/nini` on Unix, `Scripts\nini.exe` on Windows.
        let venv = self.repo_root.join(".venv");
        #[cfg(unix)]
        {
            candidates.push(venv.join("bin").join("nini"));
            candidates.push(home_dir().join(".local/bin/nini"));
            candidates.push(PathBuf::from("/opt/homebrew/bin/nini"));
            candidates.push(PathBuf::from("/usr/local/bin/nini"));
        }
        #[cfg(windows)]
        {
            let scripts = venv.join("Scripts");
            candidates.push(scripts.join("nini.exe"));
            // Fallback for a console script that only exists as a shim.
            candidates.push(scripts.join("nini.cmd"));
            candidates.push(home_dir().join(".local").join("bin").join("nini.exe"));
            if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                candidates.push(
                    PathBuf::from(local)
                        .join("Microsoft")
                        .join("WinGet")
                        .join("Links")
                        .join("nini.exe"),
                );
            }
        }
        candidates
    }
}

/// Minimal HTTP/1.1 GET. The service closes the connection (`Connection: close`),
/// which keeps this dependency-free and fast enough for a 5 s health poll.
fn http_get(
    port: u16,
    path: &str,
    token: Option<&str>,
    timeout: Duration,
) -> std::io::Result<(u16, String)> {
    let mut stream = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(400),
    )?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;

    let auth = token
        .map(|value| format!("Authorization: Bearer {value}\r\n"))
        .unwrap_or_default();
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: application/json\r\n{auth}\r\n"
    );
    stream.write_all(request.as_bytes())?;

    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 4096];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                buffer.extend_from_slice(&chunk[..read]);
                if buffer.len() > 64 * 1024 {
                    break;
                }
            }
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock
                    || error.kind() == std::io::ErrorKind::TimedOut =>
            {
                break;
            }
            Err(error) => return Err(error),
        }
    }

    let text = String::from_utf8_lossy(&buffer).to_string();
    let status = text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "no HTTP status line"))?;
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, body)| body.to_string())
        .unwrap_or_default();
    Ok((status, body))
}

/// Is `pid` a live process we could signal?
///
/// Unix: `kill -0` (its "No such process" goes to stderr, which is the normal
/// "not alive" answer here, not something the user should see).
/// Windows: `tasklist` in CSV mode prints one quoted row per match and a
/// (localized) `INFO:` line when nothing matches, so the leading quote is the
/// language-independent "still alive" test.
#[cfg(unix)]
fn pid_alive(pid: u32) -> bool {
    Command::new("kill")
        .arg("-0")
        .arg(pid.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(windows)]
fn pid_alive(pid: u32) -> bool {
    let output = Command::new("tasklist")
        .arg("/FI")
        .arg(format!("PID eq {pid}"))
        .arg("/NH")
        .arg("/FO")
        .arg("CSV")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    match output {
        Ok(output) if output.status.success() => output.stdout.starts_with(b"\""),
        _ => false,
    }
}

/// Ask `pid` to stop; `force` escalates to an unconditional kill.
#[cfg(unix)]
fn terminate(pid: u32, force: bool) {
    let signal = if force { "KILL" } else { "TERM" };
    let _ = Command::new("kill")
        .arg(format!("-{signal}"))
        .arg(pid.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// Windows has no signals: `taskkill /T` walks the process tree (the daemon may
/// run under a `uv` parent, and an orphaned child would keep holding the port),
/// and `/F` is the only way to end a windowless console process.
#[cfg(windows)]
fn terminate(pid: u32, force: bool) {
    let mut command = Command::new("taskkill");
    command.arg("/PID").arg(pid.to_string()).arg("/T");
    if force {
        command.arg("/F");
    }
    let _ = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// The user's home directory: `dirs` asks the platform (the Win32 profile known
/// folder on Windows, `$HOME` on Unix), so no separator or env var is hard-coded.
pub fn home_dir() -> PathBuf {
    if let Some(dir) = dirs::home_dir() {
        if !dir.as_os_str().is_empty() {
            return dir;
        }
    }
    // Fallback for a stripped environment (CI, a service account).
    let raw = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    match raw.filter(|value| !value.is_empty()) {
        Some(value) => PathBuf::from(value),
        None if cfg!(windows) => PathBuf::from(r"C:\"),
        None => PathBuf::from("/"),
    }
}

fn expand_home(value: &str) -> PathBuf {
    if value == "~" {
        return home_dir();
    }
    // `~\...` appears when a Windows shell expands the tilde itself.
    if let Some(rest) = value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        return home_dir().join(rest);
    }
    PathBuf::from(value)
}

/// Executable test: the `+x` bit matters on Unix only; on Windows a regular file
/// with a known extension is what `CreateProcess` will accept.
#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_file() && meta.permissions().mode() & 0o111 != 0,
        Err(_) => false,
    }
}

#[cfg(windows)]
fn is_executable(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|meta| meta.is_file())
        .unwrap_or(false)
}

/// Directories a Finder / Explorer launch misses but that hold the tools the
/// daemon needs (`cargo`, Homebrew, `uv`, pipx-style shims).
fn extra_bin_dirs() -> Vec<PathBuf> {
    #[cfg(unix)]
    {
        vec![
            home_dir().join(".cargo/bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            PathBuf::from("/usr/sbin"),
            PathBuf::from("/sbin"),
        ]
    }
    #[cfg(windows)]
    {
        let mut dirs = vec![
            home_dir().join(".cargo").join("bin"),
            home_dir().join(".local").join("bin"),
        ];
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            dirs.push(
                PathBuf::from(local)
                    .join("Microsoft")
                    .join("WinGet")
                    .join("Links"),
            );
        }
        dirs
    }
}

/// GUI apps launched from Finder inherit launchd's minimal PATH, which misses
/// `/opt/homebrew/bin` and `~/.cargo/bin`; the daemon needs both. Explorer on
/// Windows hands out a normal PATH, but the merged list is harmless there and
/// keeps `uv` / `cargo` reachable when the app is started from a shortcut.
pub fn merged_path() -> String {
    let mut parts: Vec<PathBuf> = extra_bin_dirs();
    if let Some(existing) = std::env::var_os("PATH") {
        for part in std::env::split_paths(&existing) {
            if part.as_os_str().is_empty() || parts.iter().any(|dir| dir == &part) {
                continue;
            }
            parts.push(part);
        }
    }
    // `join_paths` uses `;` on Windows and `:` everywhere else.
    std::env::join_paths(&parts)
        .map(|joined| joined.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// File names to try for `program` in one directory. Windows resolves through
/// `PATHEXT`; `CreateProcess` does not, so `.exe` / `.cmd` / `.bat` are explicit.
fn program_names(program: &str) -> Vec<String> {
    #[cfg(unix)]
    {
        vec![program.to_string()]
    }
    #[cfg(windows)]
    {
        let mut names = vec![format!("{program}.exe")];
        names.push(format!("{program}.cmd"));
        names.push(format!("{program}.bat"));
        names.push(program.to_string());
        names
    }
}

fn which(program: &str) -> Option<String> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    // `which` also looks at the merged dirs even when launched from Finder.
    dirs.extend(extra_bin_dirs());
    for dir in dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for name in program_names(program) {
            let candidate = dir.join(name);
            if is_executable(&candidate) {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }
    None
}
