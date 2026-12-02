//! IPC for the connector market window (desktop UI ⇄ `nini-service` MCP API).
//!
//! The window is served from `nini-shell://` (same local-origin trick as the
//! identity editor), so it cannot `fetch` the daemon directly without CORS and
//! mixed-origin surprises. Every operation is a thin command that forwards one
//! REST call and returns `{status, body}`; the page renders 4xx/5xx bodies
//! verbatim, which is what makes a rejected `mcp.json` readable to the user.

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::state::AppState;

/// One request to the active workspace's daemon.
async fn call(
    app: &AppHandle,
    method: &str,
    path: &str,
    body: Option<Value>,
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
        crate::http_util::request(
            port,
            &method_owned,
            &path_owned,
            token.as_deref(),
            payload.as_deref(),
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
        eprintln!("[nini-desktop] mcp {method} {path} → {status}: {body}");
    } else {
        eprintln!("[nini-desktop] mcp {method} {path} → {status}");
    }
    Ok((status, body))
}

fn envelope(status: u16, body: Value) -> Value {
    json!({ "status": status, "body": body })
}

fn encode(name: &str) -> String {
    // Server names are `[A-Za-z0-9._-]` (validated by the daemon), so this is
    // only a guard rail, not a general-purpose URL encoder.
    name.chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch.to_string()
            } else {
                format!("%{:02X}", ch as u32)
            }
        })
        .collect()
}

#[tauri::command]
pub async fn nini_desktop_mcp_config_read(app: AppHandle) -> Result<Value, String> {
    let (status, body) = call(&app, "GET", "/api/mcp/config", None).await?;
    Ok(envelope(status, body))
}

#[tauri::command]
pub async fn nini_desktop_mcp_config_write(app: AppHandle, raw: String) -> Result<Value, String> {
    let (status, body) = call(
        &app,
        "PUT",
        "/api/mcp/config",
        Some(json!({ "raw": raw })),
    )
    .await?;
    Ok(envelope(status, body))
}

#[tauri::command]
pub async fn nini_desktop_mcp_servers(app: AppHandle) -> Result<Value, String> {
    let (status, body) = call(&app, "GET", "/api/mcp/servers", None).await?;
    Ok(envelope(status, body))
}

/// `action`: `start` | `stop` | `restart`.
#[tauri::command]
pub async fn nini_desktop_mcp_action(
    app: AppHandle,
    name: String,
    action: String,
) -> Result<Value, String> {
    let allowed = ["start", "stop", "restart"];
    if !allowed.contains(&action.as_str()) {
        return Err(format!("unknown action: {action}"));
    }
    let path = format!("/api/mcp/servers/{}/{action}", encode(&name));
    let (status, body) = call(&app, "POST", &path, None).await?;
    Ok(envelope(status, body))
}

#[tauri::command]
pub async fn nini_desktop_mcp_reload(app: AppHandle) -> Result<Value, String> {
    let (status, body) = call(&app, "POST", "/api/mcp/reload", None).await?;
    Ok(envelope(status, body))
}

#[tauri::command]
pub async fn nini_desktop_mcp_tools(app: AppHandle, name: String) -> Result<Value, String> {
    let path = format!("/api/mcp/servers/{}/tools", encode(&name));
    let (status, body) = call(&app, "GET", &path, None).await?;
    Ok(envelope(status, body))
}

#[tauri::command]
pub async fn nini_desktop_mcp_logs(
    app: AppHandle,
    name: String,
    limit: Option<u32>,
) -> Result<Value, String> {
    let limit = limit.unwrap_or(50).clamp(1, 500);
    let path = format!("/api/mcp/servers/{}/logs?limit={limit}", encode(&name));
    let (status, body) = call(&app, "GET", &path, None).await?;
    Ok(envelope(status, body))
}

/// Persist the "auto approve" checkbox set for one server.
///
/// The daemon's config API takes the whole file, so this reads it, rewrites
/// **only** `mcpServers.<name>.autoApprove` and PUTs the result back. Keeping
/// the mutation here means the page never has to round-trip raw JSON and risk
/// dropping fields it does not understand.
#[tauri::command]
pub async fn nini_desktop_mcp_set_auto_approve(
    app: AppHandle,
    name: String,
    tools: Vec<String>,
) -> Result<Value, String> {
    let (status, body) = call(&app, "GET", "/api/mcp/config", None).await?;
    if status != 200 {
        return Ok(envelope(status, body));
    }
    let raw = body
        .get("raw")
        .and_then(Value::as_str)
        .unwrap_or("{}")
        .to_string();
    let mut root: Value = if raw.trim().is_empty() {
        json!({ "mcpServers": {} })
    } else {
        serde_json::from_str(&raw).map_err(|error| format!("现有配置不是合法 JSON：{error}"))?
    };
    let servers = root
        .get_mut("mcpServers")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| "现有配置没有 mcpServers 对象".to_string())?;
    let entry = servers
        .get_mut(&name)
        .and_then(Value::as_object_mut)
        .ok_or_else(|| format!("配置里找不到连接器 {name}"))?;
    entry.insert(
        "autoApprove".to_string(),
        Value::Array(tools.into_iter().map(Value::String).collect()),
    );
    let pretty = serde_json::to_string_pretty(&root).map_err(|error| error.to_string())?;
    let (status, body) = call(
        &app,
        "PUT",
        "/api/mcp/config",
        Some(json!({ "raw": pretty })),
    )
    .await?;
    Ok(envelope(status, body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_keeps_valid_names_and_escapes_others() {
        assert_eq!(encode("volcano-mem0"), "volcano-mem0");
        assert_eq!(encode("a.b_c-1"), "a.b_c-1");
        assert_eq!(encode("a b"), "a%20b");
        assert_eq!(encode("a/b"), "a%2Fb");
    }

    #[test]
    fn auto_approve_rewrites_only_the_selected_server() {
        let mut root: Value = serde_json::from_str(
            r#"{"mcpServers":{"a":{"command":"x","env":{"FOO":"bar"}},"b":{"command":"y"}}}"#,
        )
        .unwrap();
        {
            let servers = root.get_mut("mcpServers").unwrap().as_object_mut().unwrap();
            let entry = servers.get_mut("a").unwrap().as_object_mut().unwrap();
            entry.insert("autoApprove".into(), json!(["echo"]));
        }
        assert_eq!(root["mcpServers"]["a"]["autoApprove"], json!(["echo"]));
        assert_eq!(root["mcpServers"]["a"]["env"]["FOO"], "bar");
        assert!(root["mcpServers"]["b"].get("autoApprove").is_none());
    }
}
