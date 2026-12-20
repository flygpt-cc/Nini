//! T1341 — persistent log for errors reported by the webview.
//!
//! An Intel Mac on an older macOS could open the console window to a silent
//! white screen with nothing to inspect. The web page's inline bootstrap and
//! the desktop-injected diagnostics script report errors through
//! `nini_desktop_web_log`, and the shell writes them to
//! `~/Library/Logs/Nini/desktop.log` (macOS) together with page-load lines.
//!
//! One line per entry: `<UTC timestamp> [<level>] <message>`. Messages are
//! bounded to 8 KB, CR/LF/control characters are stripped (a broken page must
//! not be able to forge a second line or fill the disk), and the file rotates
//! to `desktop.log.1` once it reaches 1 MB. `NINI_DESKTOP_LOG_FILE` overrides
//! the path for tests and isolated QA runs.
//!
//! The command intentionally takes only `(level, message)` text — no secret,
//! token, or arbitrary path can be passed by the renderer.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Environment override for the log file (tests / isolated QA).
pub const LOG_PATH_ENV: &str = "NINI_DESKTOP_LOG_FILE";
/// Maximum bytes kept from one message (after sanitising).
pub const MAX_MESSAGE_BYTES: usize = 8 * 1024;
/// Rotate when the log reaches this size.
pub const MAX_LOG_BYTES: u64 = 1024 * 1024;

/// Serialises rotate + append across concurrent webview invocations.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Default directory for the desktop log.
///
/// macOS uses the standard user log directory (`~/Library/Logs/Nini`), which
/// Console.app / Finder's 「前往文件夹」 can open without hidden files. Other
/// platforms use the per-user local data directory, falling back to `~/.nini`.
pub fn log_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir().filter(|dir| !dir.as_os_str().is_empty()) {
            return home.join("Library").join("Logs").join("Nini");
        }
    }
    if let Some(data) = dirs::data_local_dir().filter(|dir| !dir.as_os_str().is_empty()) {
        return data.join("Nini").join("logs");
    }
    dirs::home_dir()
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|home| home.join(".nini").join("logs"))
        .unwrap_or_else(|| PathBuf::from(".nini").join("logs"))
}

/// The active desktop log path (`NINI_DESKTOP_LOG_FILE` wins when non-empty).
pub fn log_path() -> PathBuf {
    if let Some(value) = std::env::var_os(LOG_PATH_ENV) {
        if !value.is_empty() {
            return PathBuf::from(value);
        }
    }
    log_dir().join("desktop.log")
}

/// Fold any caller level into the five lines we write. Unknown values become
/// `info`, so a page cannot inject brackets/newlines through the level text.
pub fn normalize_level(level: &str) -> &'static str {
    match level.trim().to_ascii_lowercase().as_str() {
        "trace" | "verbose" => "trace",
        "debug" => "debug",
        "warn" | "warning" => "warn",
        "error" | "err" | "fatal" => "error",
        _ => "info",
    }
}

/// One line of safe message text: CR/control chars removed, newlines flattened
/// to spaces, at most `MAX_MESSAGE_BYTES` bytes (UTF-8 boundary respected).
pub fn sanitize_message(message: &str) -> String {
    let marker = '…';
    let limit = MAX_MESSAGE_BYTES.saturating_sub(marker.len_utf8());
    let mut out = String::with_capacity(message.len().min(limit));
    let mut truncated = false;
    for ch in message.chars() {
        let mapped = match ch {
            '\r' => None,
            '\n' | '\t' => Some(' '),
            c if c.is_control() => None,
            c => Some(c),
        };
        if let Some(ch) = mapped {
            if out.len() + ch.len_utf8() > limit {
                truncated = true;
                break;
            }
            out.push(ch);
        }
    }
    if truncated {
        out.push(marker);
    }
    out
}

/// `YYYY-MM-DDTHH:MM:SSZ` for a `SystemTime` (no chrono dependency).
pub fn utc_timestamp(now: SystemTime) -> String {
    let secs = now
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0) as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Howard Hinnant's `civil_from_days`: days since 1970-01-01 → (year, month, day).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = if month <= 2 { y + 1 } else { y };
    (year, month, day)
}

/// The exact line that gets appended (including the trailing newline).
pub fn format_line(level: &str, message: &str, now: SystemTime) -> String {
    format!(
        "{} [{}] {}\n",
        utc_timestamp(now),
        normalize_level(level),
        sanitize_message(message)
    )
}

/// `desktop.log` → `desktop.log.1`.
pub fn rotated_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".1");
    PathBuf::from(name)
}

/// Append one entry to the default log path (`NINI_DESKTOP_LOG_FILE` aware).
pub fn write_default(level: &str, message: &str) -> Result<(), String> {
    append_to(&log_path(), level, message)
}

/// Append one entry, creating parent directories and rotating if needed.
pub fn append_to(path: &Path, level: &str, message: &str) -> Result<(), String> {
    append_to_at(path, level, message, SystemTime::now())
}

pub fn append_to_at(
    path: &Path,
    level: &str,
    message: &str,
    now: SystemTime,
) -> Result<(), String> {
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|_| "desktop log lock poisoned".to_string())?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("create log dir {}: {error}", parent.display()))?;
        }
    }
    rotate_if_needed(path)?;
    let line = format_line(level, message, now);
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("open log {}: {error}", path.display()))?;
    file.write_all(line.as_bytes())
        .map_err(|error| format!("write log {}: {error}", path.display()))?;
    Ok(())
}

fn rotate_if_needed(path: &Path) -> Result<(), String> {
    let Ok(metadata) = fs::metadata(path) else {
        return Ok(());
    };
    if metadata.len() < MAX_LOG_BYTES {
        return Ok(());
    }
    let rotated = rotated_path(path);
    match fs::remove_file(&rotated) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "remove rotated log {}: {error}",
                rotated.display()
            ))
        }
    }
    fs::rename(path, &rotated).map_err(|error| {
        format!(
            "rotate log {} → {}: {error}",
            path.display(),
            rotated.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nini-weblog-{}-{}-{}",
            tag,
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn levels_are_normalised_to_five_safe_labels() {
        assert_eq!(normalize_level("ERROR"), "error");
        assert_eq!(normalize_level(" err "), "error");
        assert_eq!(normalize_level("fatal"), "error");
        assert_eq!(normalize_level("warning"), "warn");
        assert_eq!(normalize_level("WARN"), "warn");
        assert_eq!(normalize_level("debug"), "debug");
        assert_eq!(normalize_level("verbose"), "trace");
        assert_eq!(normalize_level("info"), "info");
        assert_eq!(normalize_level(""), "info");
        assert_eq!(normalize_level("error]\n[forged"), "info");
        assert_eq!(normalize_level("{}"), "info");
    }

    #[test]
    fn messages_lose_control_characters_and_keep_utf8_boundaries() {
        let cleaned = sanitize_message("line1\r\nline2\u{0000}\u{0007}\tend");
        assert_eq!(cleaned, "line1 line2 end");
        assert!(!cleaned.contains('\n'));
        assert!(!cleaned.contains('\r'));
        assert!(!cleaned.contains('\u{0007}'));

        let long = "汉".repeat(MAX_MESSAGE_BYTES); // 3 bytes per char
        let bounded = sanitize_message(&long);
        assert!(bounded.len() <= MAX_MESSAGE_BYTES, "{}", bounded.len());
        assert!(bounded.ends_with('…'));
        assert!(std::str::from_utf8(bounded.as_bytes()).is_ok());

        let ascii = "a".repeat(MAX_MESSAGE_BYTES * 2);
        let bounded_ascii = sanitize_message(&ascii);
        assert_eq!(bounded_ascii.len(), MAX_MESSAGE_BYTES);
        assert!(bounded_ascii.ends_with('…'));

        // Short messages are untouched (apart from flattened control chars).
        assert_eq!(sanitize_message("hello"), "hello");
    }

    #[test]
    fn timestamps_are_utc_iso8601() {
        assert_eq!(utc_timestamp(UNIX_EPOCH), "1970-01-01T00:00:00Z");
        assert_eq!(
            utc_timestamp(UNIX_EPOCH + Duration::from_secs(1_700_000_000)),
            "2023-11-14T22:13:20Z"
        );
        assert_eq!(
            utc_timestamp(UNIX_EPOCH + Duration::from_secs(951_782_400)),
            "2000-02-29T00:00:00Z"
        );
        assert_eq!(
            utc_timestamp(UNIX_EPOCH + Duration::from_secs(1_767_225_600)),
            "2026-01-01T00:00:00Z"
        );
    }

    #[test]
    fn a_line_has_timestamp_level_and_message() {
        let line = format_line(
            "warning",
            "boot failed\r\nsecond",
            UNIX_EPOCH + Duration::from_secs(1_700_000_000),
        );
        assert_eq!(
            line,
            "2023-11-14T22:13:20Z [warn] boot failed second\n"
        );
    }

    #[test]
    fn appends_create_directories_and_append_lines() {
        let dir = temp_dir("append");
        let path = dir.join("nested").join("desktop.log");
        let now = UNIX_EPOCH + Duration::from_secs(10);
        append_to_at(&path, "error", "first", now).unwrap();
        append_to_at(&path, "info", "second", now).unwrap();
        let body = fs::read_to_string(&path).unwrap();
        assert_eq!(
            body,
            "1970-01-01T00:00:10Z [error] first\n1970-01-01T00:00:10Z [info] second\n"
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_log_rotates_once_it_reaches_one_megabyte() {
        let dir = temp_dir("rotate");
        let path = dir.join("desktop.log");
        let big = "x".repeat(MAX_LOG_BYTES as usize - 1);
        fs::write(&path, format!("{big}\n")).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().len(), MAX_LOG_BYTES);

        append_to_at(
            &path,
            "error",
            "after rotation",
            UNIX_EPOCH + Duration::from_secs(5),
        )
        .unwrap();

        let rotated = rotated_path(&path);
        assert!(rotated.exists(), "old log moved to desktop.log.1");
        assert_eq!(fs::metadata(&rotated).unwrap().len(), MAX_LOG_BYTES);
        let current = fs::read_to_string(&path).unwrap();
        assert_eq!(current, "1970-01-01T00:00:05Z [error] after rotation\n");

        // A second rotation replaces the previous `.1` instead of failing.
        fs::write(&path, format!("{big}\n")).unwrap();
        append_to_at(
            &path,
            "info",
            "second rotation",
            UNIX_EPOCH + Duration::from_secs(6),
        )
        .unwrap();
        assert_eq!(fs::metadata(&rotated).unwrap().len(), MAX_LOG_BYTES);
        assert!(fs::read_to_string(&path).unwrap().contains("second rotation"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_env_var_overrides_the_log_path() {
        let dir = temp_dir("env");
        let path = dir.join("custom.log");
        let previous = std::env::var_os(LOG_PATH_ENV);
        std::env::set_var(LOG_PATH_ENV, &path);
        let resolved = log_path();
        write_default("info", "through env").unwrap();
        match previous {
            Some(value) => std::env::set_var(LOG_PATH_ENV, value),
            None => std::env::remove_var(LOG_PATH_ENV),
        }
        assert_eq!(resolved, path);
        assert!(fs::read_to_string(&path).unwrap().contains("through env"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_default_path_is_under_library_logs_on_macos() {
        #[cfg(target_os = "macos")]
        {
            let path = log_path();
            if std::env::var_os(LOG_PATH_ENV).is_none() {
                let shown = path.to_string_lossy();
                assert!(shown.ends_with("Library/Logs/Nini/desktop.log"), "{shown}");
            }
            let dir = log_dir();
            assert!(dir.to_string_lossy().ends_with("Library/Logs/Nini"));
        }
    }
}
