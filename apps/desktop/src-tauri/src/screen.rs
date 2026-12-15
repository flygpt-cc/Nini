//! Screen preview window data source (T365).
//!
//! `nini-computer-use` writes the most recent screenshot to
//! `~/.nini/computer-use/last.png` (or `$NINI_CU_DIR/last.png`). The desktop
//! shell only **reads that one fixed local file** for the preview window; it
//! never accepts a path from the renderer and never uploads or pushes the
//! image anywhere. The page polls the state command and stops polling when the
//! user presses 暂停 / Resume (see `screen_ui.html`).

use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde_json::{json, Value};

/// Hard cap on the image handed to the WebView over IPC. A 5K full-screen PNG
/// is a few MB; anything larger is refused with an honest error instead of
/// freezing the shell with a giant base64 string.
pub const SCREEN_IMAGE_CAP: u64 = 32 * 1024 * 1024;

/// Resolve the `last.png` path from the environment without touching the disk.
pub fn last_png_path_from(cu_dir: Option<&str>, nini_home: Option<&str>, home: Option<&Path>) -> PathBuf {
    if let Some(dir) = cu_dir.filter(|value| !value.trim().is_empty()) {
        return PathBuf::from(dir).join("last.png");
    }
    if let Some(root) = nini_home.filter(|value| !value.trim().is_empty()) {
        return PathBuf::from(root).join("computer-use").join("last.png");
    }
    home.unwrap_or_else(|| Path::new("."))
        .join(".nini")
        .join("computer-use")
        .join("last.png")
}

pub fn last_png_path() -> PathBuf {
    let cu_dir = std::env::var("NINI_CU_DIR").ok();
    let nini_home = std::env::var("NINI_HOME").ok();
    let home = dirs::home_dir();
    last_png_path_from(cu_dir.as_deref(), nini_home.as_deref(), home.as_deref())
}

/// `{ exists, path, bytes, modified_ms }` — only metadata, never bytes.
pub fn state_of(path: &Path) -> Value {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => {
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|delta| delta.as_millis() as u64);
            json!({
                "exists": true,
                "path": path.to_string_lossy(),
                "bytes": meta.len(),
                "modified_ms": modified_ms,
            })
        }
        _ => json!({
            "exists": false,
            "path": path.to_string_lossy(),
            "bytes": 0,
            "modified_ms": null,
        }),
    }
}

/// Read `last.png` and return `{ base64, bytes, modified_ms, mime }`.
/// `Ok(None)` means "no screenshot yet" — the page shows the empty state.
pub fn image_payload(path: &Path) -> Result<Option<Value>, String> {
    let meta = match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => meta,
        _ => return Ok(None),
    };
    if meta.len() > SCREEN_IMAGE_CAP {
        return Err(format!(
            "last.png is {} bytes (over the {} byte preview cap)",
            meta.len(),
            SCREEN_IMAGE_CAP
        ));
    }
    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    if !bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Err("last.png is not a PNG (bad signature)".to_string());
    }
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|delta| delta.as_millis() as u64);
    Ok(Some(json!({
        "mime": "image/png",
        "base64": base64::engine::general_purpose::STANDARD.encode(&bytes),
        "bytes": bytes.len(),
        "modified_ms": modified_ms,
    })))
}

#[tauri::command]
pub fn nini_desktop_screen_state() -> Value {
    state_of(&last_png_path())
}

#[tauri::command]
pub fn nini_desktop_screen_image() -> Result<Option<Value>, String> {
    image_payload(&last_png_path())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("nini-screen-{}-{name}", std::process::id()))
    }

    #[test]
    fn path_resolution_prefers_cu_dir_then_nini_home_then_home() {
        let home = Path::new("/Users/example");
        assert_eq!(
            last_png_path_from(Some("/tmp/cu"), Some("/tmp/nini"), Some(home)),
            PathBuf::from("/tmp/cu/last.png")
        );
        assert_eq!(
            last_png_path_from(None, Some("/tmp/nini"), Some(home)),
            PathBuf::from("/tmp/nini/computer-use/last.png")
        );
        assert_eq!(
            last_png_path_from(Some("  "), None, Some(home)),
            PathBuf::from("/Users/example/.nini/computer-use/last.png")
        );
    }

    #[test]
    fn missing_file_reports_exists_false_and_no_image() {
        let path = tmp("missing.png");
        let _ = std::fs::remove_file(&path);
        let state = state_of(&path);
        assert_eq!(state["exists"], false);
        assert_eq!(state["bytes"], 0);
        assert!(state["modified_ms"].is_null());
        assert_eq!(image_payload(&path).unwrap(), None);
    }

    #[test]
    fn real_png_is_reported_with_size_and_base64() {
        let path = tmp("ok.png");
        let png = b"\x89PNG\r\n\x1a\npreview-bytes";
        std::fs::write(&path, png).unwrap();
        let state = state_of(&path);
        assert_eq!(state["exists"], true);
        assert_eq!(state["bytes"], png.len() as u64);
        assert!(state["modified_ms"].as_u64().is_some());
        let payload = image_payload(&path).unwrap().unwrap();
        assert_eq!(payload["mime"], "image/png");
        assert_eq!(payload["bytes"], png.len() as u64);
        assert_eq!(
            payload["base64"],
            base64::engine::general_purpose::STANDARD.encode(png)
        );
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn a_non_png_file_is_refused_instead_of_rendering_garbage() {
        let path = tmp("not.png");
        std::fs::write(&path, b"hello").unwrap();
        let error = image_payload(&path).unwrap_err();
        assert!(error.contains("not a PNG"), "{error}");
        std::fs::remove_file(&path).ok();
    }
}
