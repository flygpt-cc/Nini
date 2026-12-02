//! IPC for the "导入 opencode" window (desktop UI ⇄ `nini-service` import API).
//!
//! The window is served from `nini-shell://` like the connector market, so it
//! cannot reach the daemon directly; every operation is one thin command that
//! forwards a single REST call and returns `{status, body}` for the page to
//! render. The desktop **never** opens `~/.local/share/opencode/opencode.db`:
//! the mapping from opencode to Nini lives in `nini-service` only, which is what
//! keeps the CLI and this window from drifting apart.

use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::state::AppState;

pub const IMPORT_PATH: &str = "/api/import/opencode";
pub const STATUS_PATH: &str = "/api/import/opencode/status";

/// A full import is documented at "655 sessions / 100k messages < 60 s"; the
/// blocking read timeout is generous so a big library is not cut off.
const IMPORT_TIMEOUT: Duration = Duration::from_secs(900);
const STATUS_TIMEOUT: Duration = Duration::from_secs(10);

/// Routes a pre-import service answers with: "no such surface".
pub fn is_unsupported(status: u16) -> bool {
    matches!(status, 404 | 405 | 501)
}

/// Body of the scan (`dry_run: true`) request.
pub fn scan_body(since: Option<&str>, include_config: bool) -> Value {
    let mut body = json!({ "dry_run": true, "include_config": include_config });
    if let Some(value) = since.filter(|text| !text.trim().is_empty()) {
        body["since"] = json!(value.trim());
    }
    body
}

/// Body of the real import. Empty selections are omitted, never sent as `[]`:
/// an empty `session_ids` would read as "import nothing".
pub fn import_body(since: Option<&str>, include_config: bool, session_ids: Option<&[String]>) -> Value {
    let mut body = json!({ "dry_run": false, "include_config": include_config });
    if let Some(value) = since.filter(|text| !text.trim().is_empty()) {
        body["since"] = json!(value.trim());
    }
    if let Some(ids) = session_ids.filter(|list| !list.is_empty()) {
        body["session_ids"] = json!(ids);
    }
    body
}

async fn call(
    app: &AppHandle,
    method: &str,
    path: &str,
    body: Option<Value>,
    read_timeout: Duration,
) -> Result<(u16, Value), String> {
    let service = app.state::<AppState>().service();
    let (port, token) = (service.port, service.token());
    let payload = match body {
        Some(value) => Some(serde_json::to_string(&value).map_err(|error| error.to_string())?),
        None => None,
    };
    let method_owned = method.to_string();
    let path_owned = path.to_string();

    let (status, text) = tokio::task::spawn_blocking(move || {
        crate::http_util::request_with_timeout(
            port,
            &method_owned,
            &path_owned,
            token.as_deref(),
            payload.as_deref(),
            read_timeout,
        )
    })
    .await
    .map_err(|error| format!("请求被中断：{error}"))?
    .map_err(|error| format!("无法连接 nini-service：{error}"))?;

    let body = if text.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    };
    if !(200..300).contains(&status) {
        eprintln!("[nini-desktop] import {method} {path} → {status}: {body}");
    } else {
        eprintln!("[nini-desktop] import {method} {path} → {status}");
    }
    Ok((status, body))
}

fn envelope(status: u16, body: Value) -> Value {
    json!({ "status": status, "body": body, "unsupported": is_unsupported(status) })
}

/// Step 1: scan only — counts, the session list, and what config would change.
#[tauri::command]
pub async fn nini_desktop_import_scan(
    app: AppHandle,
    since: Option<String>,
    include_config: Option<bool>,
) -> Result<Value, String> {
    let body = scan_body(since.as_deref(), include_config.unwrap_or(true));
    let (status, payload) = call(&app, "POST", IMPORT_PATH, Some(body), IMPORT_TIMEOUT).await?;
    Ok(envelope(status, payload))
}

/// Step 3: the real import for the selected sessions (already idempotent).
#[tauri::command]
pub async fn nini_desktop_import_start(
    app: AppHandle,
    since: Option<String>,
    include_config: Option<bool>,
    session_ids: Option<Vec<String>>,
) -> Result<Value, String> {
    let ids = session_ids.unwrap_or_default();
    let ids = ids
        .into_iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect::<Vec<_>>();
    let body = import_body(
        since.as_deref(),
        include_config.unwrap_or(true),
        Some(ids.as_slice()),
    );
    let (status, payload) = call(&app, "POST", IMPORT_PATH, Some(body), IMPORT_TIMEOUT).await?;
    Ok(envelope(status, payload))
}

/// Live counts for the progress bar (the import POST itself streams nothing).
#[tauri::command]
pub async fn nini_desktop_import_status(app: AppHandle) -> Result<Value, String> {
    let (status, payload) = call(&app, "GET", STATUS_PATH, None, STATUS_TIMEOUT).await?;
    Ok(envelope(status, payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_body_sets_dry_run_and_omits_an_empty_since() {
        assert_eq!(
            scan_body(None, true),
            json!({ "dry_run": true, "include_config": true })
        );
        assert_eq!(
            scan_body(Some(" 2026-11-01 "), false),
            json!({ "dry_run": true, "include_config": false, "since": "2026-11-01" })
        );
        // Whitespace-only is the same as absent, not an empty `since` filter.
        assert_eq!(
            scan_body(Some("   "), true),
            json!({ "dry_run": true, "include_config": true })
        );
    }

    #[test]
    fn import_body_omits_an_empty_selection() {
        assert_eq!(
            import_body(None, true, Some(&[])),
            json!({ "dry_run": false, "include_config": true })
        );
        let ids = vec!["ses_a".to_string(), "ses_b".to_string()];
        assert_eq!(
            import_body(Some("2026-12-01"), false, Some(ids.as_slice())),
            json!({
                "dry_run": false,
                "include_config": false,
                "since": "2026-12-01",
                "session_ids": ["ses_a", "ses_b"],
            })
        );
    }

    #[test]
    fn unsupported_statuses_are_the_ones_that_mean_upgrade() {
        assert!(is_unsupported(404));
        assert!(is_unsupported(405));
        assert!(is_unsupported(501));
        assert!(!is_unsupported(200));
        assert!(!is_unsupported(422));
    }

    #[test]
    fn request_paths_match_the_frozen_contract() {
        assert_eq!(IMPORT_PATH, "/api/import/opencode");
        assert_eq!(STATUS_PATH, "/api/import/opencode/status");
    }
}
