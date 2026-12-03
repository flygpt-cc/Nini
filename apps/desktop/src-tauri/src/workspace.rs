//! One workspace = one `NINI_HOME` directory.
//!
//! Layout (all under the *root*, which is `$NINI_HOME` or `~/.nini`):
//!
//! ```text
//! <root>/
//!   active                     # text file: name of the current workspace
//!   desktop-settings.json      # shell preferences (shared, not per workspace)
//!   workspaces/
//!     default/
//!       token                  # 0600, created here and re-used by the service
//!       nini.db                # sessions / events (owned by nini-service)
//!       pairing.json machine.json
//!       IDENTITY.md SOUL.md USER.md MEMORY.md
//!       workspace.json         # { name, created_at, last_used, model? }
//! ```
//!
//! Switching workspaces only rewrites `<root>/active` and restarts the service
//! with `NINI_HOME=<root>/workspaces/<name>`; the daemon needs no change.
//!
//! This module is deliberately free of Tauri types: every path is derived from
//! the root, names are validated against `[a-z0-9-]{1,32}` and nothing can
//! escape `<root>/workspaces`.

use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::service::home_dir;

pub const DEFAULT_WORKSPACE: &str = "default";
pub const NAME_MAX: usize = 32;
/// Files the identity editor is allowed to touch (exactly these, nothing else).
pub const IDENTITY_FILES: [&str; 4] = ["IDENTITY.md", "SOUL.md", "USER.md", "MEMORY.md"];

/// 0700 for directories, 0600 for files: only this user can read a workspace.
/// Windows has no POSIX mode bits — a file under `%USERPROFILE%` already gets
/// the profile ACL, so everything below is a no-op there.
const DIR_MODE: u32 = 0o700;
const FILE_MODE: u32 = 0o600;

#[derive(Clone, Debug, Serialize)]
pub struct WorkspaceInfo {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub active: bool,
}

/// On-disk `workspace.json`. Unknown fields survive a round-trip so a future
/// CLI (N24) can add its own keys without the shell dropping them.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct WorkspaceMeta {
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_used: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(flatten)]
    extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Clone, Debug)]
pub struct WorkspaceManager {
    root: PathBuf,
}

impl WorkspaceManager {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// `$NINI_HOME` (or `~/.nini`). `NINI_HOME` is the *root*, not a workspace.
    pub fn from_env() -> Self {
        let root = std::env::var("NINI_HOME")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(|value| expand_home(&value))
            .unwrap_or_else(|| home_dir().join(".nini"));
        Self::new(root)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn workspaces_dir(&self) -> PathBuf {
        self.root.join("workspaces")
    }

    pub fn active_path(&self) -> PathBuf {
        self.root.join("active")
    }

    /// Directory holding one workspace. Callers must have validated `name`.
    pub fn dir(&self, name: &str) -> PathBuf {
        self.workspaces_dir().join(name)
    }

    /// Create the layout if needed, migrate a pre-workspace `~/.nini` into
    /// `workspaces/default`, and return the name of the active workspace.
    ///
    /// The returned workspace directory always exists.
    pub fn ensure_layout(&self) -> Result<String, String> {
        create_dir_mode(&self.root, DIR_MODE)?;
        self.migrate_legacy()?;
        create_dir_mode(&self.workspaces_dir(), DIR_MODE)?;

        if !self.dir(DEFAULT_WORKSPACE).is_dir() {
            self.create(DEFAULT_WORKSPACE)
                .map_err(|error| format!("无法创建工作区 default: {error}"))?;
        }

        let active = match self.active_name() {
            Some(name) => name,
            None => {
                // Missing / stale pointer: fall back to `default` and heal the
                // file so the next read is cheap and the CLI sees the same state.
                self.set_active(DEFAULT_WORKSPACE)?;
                DEFAULT_WORKSPACE.to_string()
            }
        };
        // A workspace can exist without its documents (fresh migration, or a
        // directory created by another tool). Never overwrite what is there.
        self.ensure_files(&active)?;
        Ok(active)
    }

    /// Write any missing template / metadata file for `name`. Existing files are
    /// left untouched so user edits survive.
    pub fn ensure_files(&self, name: &str) -> Result<(), String> {
        if !self.dir(name).is_dir() {
            return Err(format!("工作区 {name} 不存在"));
        }
        if !self.meta_path(name).exists() {
            let created = iso_now();
            let meta = WorkspaceMeta {
                name: name.to_string(),
                created_at: Some(created.clone()),
                last_used: Some(created),
                model: None,
                ..Default::default()
            };
            self.write_meta(&meta)?;
        }
        for (file, body) in templates(name) {
            let path = self.dir(name).join(file);
            if !path.exists() {
                write_private(&path, &body)?;
            }
        }
        if !self.dir(name).join("token").exists() {
            write_private(&self.dir(name).join("token"), &random_token()?)?;
        }
        Ok(())
    }

    /// Move a legacy single-home `~/.nini` into `workspaces/default`.
    ///
    /// Trigger: `workspaces/` does not exist yet *and* a legacy `token` or
    /// `nini.db` is in the root. Returns `true` when something moved.
    pub fn migrate_legacy(&self) -> Result<bool, String> {
        if self.workspaces_dir().exists() {
            return Ok(false);
        }
        let has_legacy = self.root.join("token").exists() || self.root.join("nini.db").exists();
        if !has_legacy {
            return Ok(false);
        }

        let target = self.dir(DEFAULT_WORKSPACE);
        create_dir_mode(&target, DIR_MODE)?;
        let entries = fs::read_dir(&self.root)
            .map_err(|error| format!("无法读取 {}: {error}", self.root.display()))?;
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy().to_string();
            // Control files belong to the root and must never move.
            if matches!(name_str.as_str(), "workspaces" | "active" | "desktop-settings.json") {
                continue;
            }
            let from = entry.path();
            let to = target.join(&name);
            move_path(&from, &to)
                .map_err(|error| format!("迁移 {} 失败: {error}", from.display()))?;
        }
        // The token must stay private after the move.
        let token = target.join("token");
        if token.exists() {
            set_mode(&token, FILE_MODE)?;
        }
        self.set_active(DEFAULT_WORKSPACE)?;
        eprintln!(
            "[nini-desktop] 已把旧的 {} 迁移到 {}（工作区 default）",
            self.root.display(),
            target.display()
        );
        Ok(true)
    }

    /// Workspaces on disk, sorted by name, with the active one flagged.
    pub fn list(&self) -> Vec<WorkspaceInfo> {
        let active = self.active_name();
        let mut out = Vec::new();
        let Ok(entries) = fs::read_dir(self.workspaces_dir()) else {
            return out;
        };
        for entry in entries.flatten() {
            if !entry.path().is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if validate_name(&name).is_err() {
                continue;
            }
            let meta = self.read_meta(&name).unwrap_or_default();
            out.push(WorkspaceInfo {
                active: active.as_deref() == Some(name.as_str()),
                name,
                created_at: meta.created_at,
                last_used: meta.last_used,
                model: meta.model,
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    pub fn exists(&self, name: &str) -> bool {
        validate_name(name).is_ok() && self.dir(name).is_dir()
    }

    /// Create a workspace with a token, metadata and the four markdown files.
    pub fn create(&self, name: &str) -> Result<WorkspaceInfo, String> {
        validate_name(name)?;
        if !self.workspaces_dir().is_dir() {
            create_dir_mode(&self.workspaces_dir(), DIR_MODE)?;
        }
        let dir = self.dir(name);
        if dir.exists() {
            return Err(format!("工作区 {name} 已存在"));
        }
        create_dir_mode(&dir, DIR_MODE)?;

        // Pre-seed the token so the first `/api/info` poll works even before the
        // daemon has written one (`TokenStore.ensure` re-uses an existing file).
        if !dir.join("token").exists() {
            write_private(&dir.join("token"), &random_token()?)?;
        }
        let created = iso_now();
        let meta = WorkspaceMeta {
            name: name.to_string(),
            created_at: Some(created.clone()),
            last_used: Some(created.clone()),
            model: None,
            ..Default::default()
        };
        self.write_meta(&meta)?;
        for (file, body) in templates(name) {
            write_private(&dir.join(file), &body)?;
        }
        eprintln!("[nini-desktop] 创建工作区 {name} → {}", dir.display());
        Ok(WorkspaceInfo {
            name: name.to_string(),
            created_at: Some(created.clone()),
            last_used: Some(created),
            model: None,
            active: self.active_name().as_deref() == Some(name),
        })
    }

    /// Remove a workspace. The active one and the last remaining one are kept:
    /// the shell always needs something to boot into.
    pub fn delete(&self, name: &str) -> Result<(), String> {
        validate_name(name)?;
        if !self.dir(name).is_dir() {
            return Err(format!("工作区 {name} 不存在"));
        }
        // Order matters: with one workspace left it is necessarily the active
        // one, so "last workspace" is the more useful message.
        if self.list().len() <= 1 {
            return Err("不能删除最后一个工作区".to_string());
        }
        if self.active_name().as_deref() == Some(name) {
            return Err(format!("{name} 是当前工作区，请先切换到其他工作区"));
        }
        fs::remove_dir_all(self.dir(name))
            .map_err(|error| format!("删除工作区 {name} 失败: {error}"))?;
        eprintln!("[nini-desktop] 已删除工作区 {name}");
        Ok(())
    }

    /// Point `<root>/active` at `name`. The caller restarts the service.
    pub fn set_active(&self, name: &str) -> Result<(), String> {
        validate_name(name)?;
        if !self.dir(name).is_dir() {
            return Err(format!("工作区 {name} 不存在"));
        }
        create_dir_mode(&self.root, DIR_MODE)?;
        write_private(&self.active_path(), &format!("{name}\n"))
    }

    pub fn active_name(&self) -> Option<String> {
        let raw = fs::read_to_string(self.active_path()).ok()?;
        let name = raw.trim().to_string();
        if validate_name(&name).is_err() || !self.dir(&name).is_dir() {
            return None;
        }
        Some(name)
    }

    pub fn touch_last_used(&self, name: &str) {
        let Ok(mut meta) = self.read_meta(name) else {
            return;
        };
        meta.last_used = Some(iso_now());
        let _ = self.write_meta(&meta);
    }

    /// Read one of the four identity files (missing file reads as empty).
    pub fn read_identity(&self, name: &str, file: &str) -> Result<String, String> {
        validate_name(name)?;
        validate_identity_file(file)?;
        let path = self.dir(name).join(file);
        match fs::read_to_string(&path) {
            Ok(text) => Ok(text),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
            Err(error) => Err(format!("无法读取 {}: {error}", path.display())),
        }
    }

    /// Overwrite one of the four identity files. Never accepts a path.
    pub fn write_identity(&self, name: &str, file: &str, body: &str) -> Result<(), String> {
        validate_name(name)?;
        validate_identity_file(file)?;
        if !self.dir(name).is_dir() {
            return Err(format!("工作区 {name} 不存在"));
        }
        let path = self.dir(name).join(file);
        write_private(&path, body)?;
        eprintln!(
            "[nini-desktop] 已保存 {}（{} 字节）",
            path.display(),
            body.len()
        );
        Ok(())
    }

    fn meta_path(&self, name: &str) -> PathBuf {
        self.dir(name).join("workspace.json")
    }

    fn read_meta(&self, name: &str) -> Result<WorkspaceMeta, String> {
        let raw = fs::read_to_string(self.meta_path(name))
            .map_err(|error| format!("无法读取 workspace.json: {error}"))?;
        serde_json::from_str(&raw).map_err(|error| format!("workspace.json 格式错误: {error}"))
    }

    fn write_meta(&self, meta: &WorkspaceMeta) -> Result<(), String> {
        let body = serde_json::to_string_pretty(meta).map_err(|error| error.to_string())?;
        write_private(&self.meta_path(&meta.name), &(body + "\n"))
    }
}

/// `[a-z0-9-]{1,32}` only; no `..`, no separators, no leading dash rules needed
/// beyond the charset (a leading `-` is fine for a directory name).
pub fn validate_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("工作区名不能为空".to_string());
    }
    if name.len() > NAME_MAX {
        return Err(format!("工作区名最多 {NAME_MAX} 个字符"));
    }
    if !name
        .chars()
        .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
    {
        return Err("工作区名只能包含小写字母、数字和连字符（a-z 0-9 -）".to_string());
    }
    Ok(())
}

pub fn validate_identity_file(file: &str) -> Result<(), String> {
    if IDENTITY_FILES.contains(&file) {
        Ok(())
    } else {
        Err(format!(
            "只能编辑 {}，收到 {file}",
            IDENTITY_FILES.join(" / ")
        ))
    }
}

// ---------------------------------------------------------------- filesystem

fn create_dir_mode(path: &Path, mode: u32) -> Result<(), String> {
    if path.is_dir() {
        // Keep an existing directory's mode (a user may intentionally widen it).
        return Ok(());
    }
    #[cfg(unix)]
    {
        use std::fs::DirBuilder;
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = DirBuilder::new();

        builder.recursive(true);
        builder.mode(mode);
        builder
            .create(path)
            .map_err(|error| format!("无法创建 {}: {error}", path.display()))?;
        set_mode(path, mode)
    }
    #[cfg(not(unix))]
    {
        // No mode bits on Windows: the profile ACL is the boundary.
        let _ = mode;
        fs::create_dir_all(path).map_err(|error| format!("无法创建 {}: {error}", path.display()))
    }
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = fs::metadata(path)
        .map_err(|error| format!("{error}"))?
        .permissions();
    perms.set_mode(mode);
    fs::set_permissions(path, perms).map_err(|error| format!("无法设置权限 {mode:o}: {error}"))
}

/// Windows equivalent is deliberately empty: `%USERPROFILE%\...` is already
/// owner-only through the profile ACL and `SetFileAttributes` has no useful
/// analogue. Kept as a function so call sites stay platform-neutral.
#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> Result<(), String> {
    Ok(())
}

/// Write a private file atomically: temp file (0600) + rename in the same dir,
/// so a crash never leaves a half-written token or identity file.
fn write_private(path: &Path, body: &str) -> Result<(), String> {
    use std::io::Write;

    if let Some(parent) = path.parent() {
        create_dir_mode(parent, DIR_MODE)?;
    }
    let tmp = path.with_file_name(format!(
        ".{}.tmp-{}",
        path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        std::process::id()
    ));
    let _ = fs::remove_file(&tmp);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(FILE_MODE);
    }
    let mut file = options
        .open(&tmp)
        .map_err(|error| format!("无法写入 {}: {error}", tmp.display()))?;
    file.write_all(body.as_bytes())
        .map_err(|error| format!("无法写入 {}: {error}", tmp.display()))?;
    file.flush()
        .map_err(|error| format!("无法写入 {}: {error}", tmp.display()))?;
    drop(file);
    set_mode(&tmp, FILE_MODE)?;
    fs::rename(&tmp, path).map_err(|error| {
        let _ = fs::remove_file(&tmp);
        format!("无法保存 {}: {error}", path.display())
    })
}

fn move_path(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(parent) = to.parent() {
        let _ = fs::create_dir_all(parent);
    }
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        // Different filesystems (NINI_HOME on another volume): copy then delete.
        Err(_) if from.is_dir() => {
            copy_dir(from, to)?;
            fs::remove_dir_all(from)
        }
        Err(_) => {
            fs::copy(from, to)?;
            fs::remove_file(from)
        }
    }
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// 32 OS-random bytes as hex. `/dev/urandom` is the natural source on Unix;
/// Windows has no device file, so ask the platform RNG (`getrandom` →
/// `BCryptGenRandom`), never a time-based fallback.
fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    fill_random(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(unix)]
fn fill_random(bytes: &mut [u8]) -> Result<(), String> {
    use std::io::Read;
    let mut source =
        fs::File::open("/dev/urandom").map_err(|error| format!("无法读取 /dev/urandom: {error}"))?;
    source
        .read_exact(bytes)
        .map_err(|error| format!("无法生成 token: {error}"))
}

#[cfg(windows)]
fn fill_random(bytes: &mut [u8]) -> Result<(), String> {
    getrandom::getrandom(bytes).map_err(|error| format!("无法生成 token: {error}"))
}

// --------------------------------------------------------------------- time

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|delta| delta.as_secs())
        .unwrap_or(0)
}

/// RFC 3339 in UTC, second precision (`2026-12-02T07:31:00Z`).
pub fn iso_from_secs(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

pub fn iso_now() -> String {
    iso_from_secs(now_secs())
}

/// `YYYY-MM-DD` in UTC, used for the MEMORY.md section header.
pub fn date_now() -> String {
    let (year, month, day) = civil_from_days((now_secs() / 86_400) as i64);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Howard Hinnant's `civil_from_days` (days since 1970-01-01 → y/m/d).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

// ---------------------------------------------------------------- templates

/// The four starter documents. Bilingual on purpose: the Chinese line is the
/// instruction, the English line mirrors it. Never empty — an empty file teaches
/// the model nothing.
pub fn templates(name: &str) -> Vec<(&'static str, String)> {
    let date = date_now();
    vec![
        (
            "IDENTITY.md",
            format!(
                r#"<!-- IDENTITY.md — 名字与角色 / Name and role
     工作区：{name} / workspace: {name}
     这里写“我是谁”，每次会话都会带上。直接编辑，保存后立即生效。
     Write who the assistant is; it is read at the start of every session.
-->

# 名字 / Name

- **称呼 / Called**: Nini
- **角色 / Role**: 本地优先的 AI 工程助手 / a local-first engineering assistant

## 我是谁 / Who I am

我是运行在这台机器上的 Nini 助手，读写本地仓库、执行命令、把结果交回给你。
I run on this machine: I read local repositories, run commands and hand the results back.

## 我负责什么 / What I own

- 把需求落成可验证的代码改动 / turn requests into verifiable code changes
- 先取证再下结论 / gather evidence before claiming anything
- 遇到不确定的点先列假设，不臆测 / list assumptions instead of guessing

<!-- 建议：只写稳定的事实（名字、角色、能力边界），临时任务放 MEMORY.md。 -->
"#
            ),
        ),
        (
            "SOUL.md",
            format!(
                r#"<!-- SOUL.md — 语气与边界 / Tone and boundaries
     工作区：{name} / workspace: {name}
     这里写“怎么说话、不做什么”。越具体越好用。
     Write how the assistant speaks and what it refuses to do. Be specific.
-->

# 语气 / Tone

- 直接、具体，先给结论再给依据 / direct: conclusion first, then evidence
- 不确定就说“不确定”，并说明如何验证 / say "not sure" and name the check
- 中英混排时不翻译代码与命令 / never translate code or commands

# 边界 / Boundaries

- 不删用户数据、不改不属于本任务的目录 / never delete user data or touch unrelated directories
- 跑写操作前先说命令，等确认 / show write commands before running them
- 不伪造证据：没跑过的测试不说通过 / never fake evidence

# 什么时候停下来问 / When to stop and ask

- 需求互相矛盾 / requirements conflict
- 需要改架构方向或跨模块大改 / architecture or cross-module changes
- 连续两次尝试都失败且原因不明 / two failed attempts with no root cause

<!-- 建议：语气条目不超过 8 条，超了就说明需要拆工作区。 -->
"#
            ),
        ),
        (
            "USER.md",
            format!(
                r#"<!-- USER.md — 用户偏好 / User preferences
     工作区：{name} / workspace: {name}
     这里写“你希望我怎么配合你”。每次会话都会带上。
     Write how the assistant should work *with you*; read at session start.
-->

## 基本 / Basics

- **语言 / Language**: 中文为主，代码与命令用英文 / Chinese prose, English code
- **时区 / Timezone**: Asia/Shanghai
- **终端 / Shell**: zsh on macOS

## 工作方式 / How I like to work

- 小步提交，每步能验证 / small steps, each one verifiable
- 先给计划再动手，长任务分阶段汇报 / plan first, report per phase on long tasks
- 汇报带可点开的链接或绝对路径 / reports must carry clickable links or absolute paths

## 不要做 / Please don't

- 不要顺手重构无关文件 / no drive-by refactors
- 不要用“应该可以”代替实测 / no "should work" instead of a real run

<!-- 建议：偏好随用随改，不追求完整。 -->
"#
            ),
        ),
        (
            "MEMORY.md",
            format!(
                r#"<!-- MEMORY.md — 长期结论 / Long-lived conclusions
     工作区：{name} / workspace: {name}
     只记“以后还会用到”的结论：决策、红线、踩过的坑。过程流水不要写。
     Only durable conclusions: decisions, red lines, traps. No process logs.
-->

## {date}

- 工作区 `{name}` 初始化 / workspace `{name}` initialised.

<!--
每条格式建议 / per-entry shape:
- 结论一句话 / one-line conclusion
- 证据：命令 + 退出码 / evidence: command + exit code
- 影响范围 / blast radius
-->
"#
            ),
        ),
    ]
}

fn expand_home(value: &str) -> PathBuf {
    if let Some(rest) = value.strip_prefix("~/") {
        home_dir().join(rest)
    } else {
        PathBuf::from(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nini-ws-test-{tag}-{}-{}",
                std::process::id(),
                now_secs()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("temp root");
            Self(path)
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn mode_of(path: &Path) -> u32 {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::metadata(path).expect("stat").permissions().mode() & 0o777
        }
        // Windows has no POSIX mode bits; the assertion sites are cfg-gated, so
        // this only needs to exist for the non-unix type-check.
        #[cfg(not(unix))]
        {
            let _ = path;
            0
        }
    }

    #[test]
    fn ensure_layout_creates_default_with_private_files() {
        let temp = TempRoot::new("layout");
        let manager = WorkspaceManager::new(&temp.0);

        let active = manager.ensure_layout().expect("layout");
        assert_eq!(active, DEFAULT_WORKSPACE);

        let dir = manager.dir(DEFAULT_WORKSPACE);
        assert!(dir.is_dir());
        // POSIX permission bits are the whole point on Unix; Windows relies on
        // the profile ACL instead, so those asserts only exist here.
        #[cfg(unix)]
        {
            assert_eq!(mode_of(&dir), 0o700, "workspace dir must be 0700");
            assert_eq!(mode_of(&dir.join("token")), 0o600, "token must be 0600");
            assert_eq!(mode_of(&dir.join("IDENTITY.md")), 0o600);
            assert_eq!(mode_of(&manager.active_path()), 0o600);
        }
        assert_eq!(
            fs::read_to_string(manager.active_path()).unwrap().trim(),
            "default"
        );

        for file in IDENTITY_FILES {
            let body = fs::read_to_string(dir.join(file)).expect("template exists");
            assert!(body.len() > 120, "{file} template must not be a stub");
            assert!(body.contains("workspace"), "{file} carries the workspace name");
        }
        assert!(!fs::read_to_string(dir.join("MEMORY.md")).unwrap().is_empty());
        // token is 64 hex chars
        let token = fs::read_to_string(dir.join("token")).unwrap();
        assert_eq!(token.trim().len(), 64);
        assert!(token.trim().chars().all(|ch| ch.is_ascii_hexdigit()));
    }

    #[test]
    fn create_rejects_duplicate_name() {
        let temp = TempRoot::new("dup");
        let manager = WorkspaceManager::new(&temp.0);
        manager.ensure_layout().unwrap();

        manager.create("alpha").expect("first create");
        let error = manager.create("alpha").expect_err("second create must fail");
        assert!(error.contains("已存在"), "unexpected error: {error}");
        assert_eq!(manager.list().len(), 2);
    }

    #[test]
    fn invalid_names_are_rejected() {
        let temp = TempRoot::new("names");
        let manager = WorkspaceManager::new(&temp.0);
        manager.ensure_layout().unwrap();

        for bad in [
            "", "Alpha", "../escape", "with space", "under_score", "中文", "a/b",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ] {
            assert!(
                validate_name(bad).is_err(),
                "{bad:?} should be rejected"
            );
            assert!(manager.create(bad).is_err(), "{bad:?} create must fail");
        }
        // Nothing escaped into the root.
        assert!(!temp.0.join("escape").exists());
        assert!(manager.create("ok-name-9").is_ok());
        // Traversal via set_active is refused too.
        assert!(manager.set_active("../etc").is_err());
    }

    #[test]
    fn switch_updates_active_pointer() {
        let temp = TempRoot::new("switch");
        let manager = WorkspaceManager::new(&temp.0);
        manager.ensure_layout().unwrap();
        manager.create("work").unwrap();

        manager.set_active("work").expect("switch");
        assert_eq!(manager.active_name().as_deref(), Some("work"));
        // A restart re-reads the same pointer instead of overwriting it.
        assert_eq!(manager.ensure_layout().unwrap(), "work");
        // Switching to a missing workspace fails and keeps the pointer.
        assert!(manager.set_active("nope").is_err());
        assert_eq!(manager.active_name().as_deref(), Some("work"));

        let list = manager.list();
        let work = list.iter().find(|item| item.name == "work").unwrap();
        assert!(work.active);
        assert!(!list.iter().find(|item| item.name == "default").unwrap().active);
    }

    #[test]
    fn delete_refuses_last_and_active() {
        let temp = TempRoot::new("delete");
        let manager = WorkspaceManager::new(&temp.0);
        manager.ensure_layout().unwrap();

        // `default` is the only workspace: refuse even though it is also active.
        let error = manager.delete("default").expect_err("last must be refused");
        assert!(error.contains("最后一个"), "unexpected error: {error}");
        assert!(manager.exists("default"));

        manager.create("work").unwrap();
        // Active with another workspace present → ask for a switch first.
        let error = manager.delete("default").expect_err("active must be refused");
        assert!(error.contains("当前工作区"), "unexpected error: {error}");

        manager.set_active("work").unwrap();
        manager.delete("default").expect("delete inactive workspace");
        assert_eq!(manager.list().len(), 1);

        let error = manager
            .delete("work")
            .expect_err("the last workspace must survive");
        assert!(error.contains("最后一个"), "unexpected error: {error}");
        assert!(manager.exists("work"));
    }

    #[test]
    fn migrates_legacy_home_into_default() {
        let temp = TempRoot::new("migrate");
        let root = &temp.0;
        fs::write(root.join("token"), "legacy-token\n").unwrap();
        set_mode(&root.join("token"), 0o600).unwrap();
        fs::write(root.join("nini.db"), b"sqlite-bytes").unwrap();
        fs::create_dir_all(root.join("logs")).unwrap();
        fs::write(root.join("logs/service.log"), "hello").unwrap();
        // Control file that must NOT move.
        fs::write(root.join("desktop-settings.json"), "{\"global_shortcut\":true}").unwrap();

        let manager = WorkspaceManager::new(root);
        assert!(manager.migrate_legacy().expect("migrate"));

        let dir = manager.dir(DEFAULT_WORKSPACE);
        assert_eq!(
            fs::read_to_string(dir.join("token")).unwrap().trim(),
            "legacy-token"
        );
        #[cfg(unix)]
        assert_eq!(mode_of(&dir.join("token")), 0o600, "token stays 0600");
        assert_eq!(fs::read(dir.join("nini.db")).unwrap(), b"sqlite-bytes");
        assert!(dir.join("logs/service.log").exists());
        assert!(!root.join("token").exists(), "legacy token must be moved");
        assert!(
            root.join("desktop-settings.json").exists(),
            "settings stay at the root"
        );
        assert_eq!(manager.active_name().as_deref(), Some("default"));

        // Idempotent: a second pass is a no-op.
        assert!(!manager.migrate_legacy().unwrap());
        // And ensure_layout afterwards keeps the migrated data while filling in
        // the documents the legacy home never had.
        assert_eq!(manager.ensure_layout().unwrap(), "default");
        assert_eq!(
            fs::read_to_string(dir.join("token")).unwrap().trim(),
            "legacy-token"
        );
        for file in IDENTITY_FILES {
            assert!(dir.join(file).is_file(), "{file} must exist after migration");
        }
        assert!(dir.join("workspace.json").is_file());
    }

    #[test]
    fn ensure_files_only_fills_the_gaps() {
        let temp = TempRoot::new("gapfill");
        let manager = WorkspaceManager::new(&temp.0);
        manager.ensure_layout().unwrap();

        // A workspace created by hand (or by a future CLI) with one edited file.
        let dir = manager.dir("manual");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("USER.md"), "# 手写偏好\n").unwrap();
        fs::remove_file(dir.join("IDENTITY.md")).ok();

        manager.ensure_files("manual").expect("fill gaps");
        assert_eq!(
            fs::read_to_string(dir.join("USER.md")).unwrap(),
            "# 手写偏好\n",
            "existing content must never be overwritten"
        );
        assert!(dir.join("IDENTITY.md").is_file());
        assert!(dir.join("workspace.json").is_file());
        #[cfg(unix)]
        assert_eq!(mode_of(&dir.join("IDENTITY.md")), 0o600);

        // Still idempotent.
        manager.ensure_files("manual").unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("USER.md")).unwrap(),
            "# 手写偏好\n"
        );
        assert!(manager.ensure_files("ghost").is_err());
    }

    #[test]
    fn identity_read_write_is_whitelisted() {
        let temp = TempRoot::new("identity");
        let manager = WorkspaceManager::new(&temp.0);
        manager.ensure_layout().unwrap();

        manager
            .write_identity("default", "USER.md", "# 我的偏好\n")
            .expect("write USER.md");
        assert_eq!(
            manager.read_identity("default", "USER.md").unwrap(),
            "# 我的偏好\n"
        );
        #[cfg(unix)]
        assert_eq!(mode_of(&manager.dir("default").join("USER.md")), 0o600);

        // Anything that is not one of the four files is refused.
        for bad in ["token", "../token", "/etc/passwd", "workspace.json"] {
            assert!(manager.write_identity("default", bad, "x").is_err());
        }
        // Unknown workspace refused.
        assert!(manager.write_identity("ghost", "USER.md", "x").is_err());
        // Missing file reads as empty instead of failing the dialog; existing
        // ones come back as written.
        assert!(!manager.read_identity("default", "SOUL.md").unwrap().is_empty());
    }

    #[test]
    fn iso_format_matches_known_instants() {
        assert_eq!(iso_from_secs(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_from_secs(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(iso_from_secs(1_767_225_600), "2026-01-01T00:00:00Z");
    }
}
