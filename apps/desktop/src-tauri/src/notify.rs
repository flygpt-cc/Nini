//! Background bridge from the service event stream to macOS notifications.
//!
//! The web console owns its own `/ws` connection; this one exists only so the
//! shell can notify the user while the window is hidden or unfocused. It
//! reconnects every 5 s, skips the service's replay backlog on first connect
//! (`since` larger than any seq) and remembers the last seq so a reconnect
//! does not lose fresh events.

use std::collections::VecDeque;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

use crate::copy;
use crate::state::AppState;

const RECONNECT: Duration = Duration::from_secs(5);
/// Higher than any plausible service seq: replay returns an empty list.
const SKIP_REPLAY: u64 = u32::MAX as u64;

pub async fn run(app: AppHandle) {
    let mut since = SKIP_REPLAY;
    let mut recent_permissions: VecDeque<String> = VecDeque::new();
    let mut last_error: Option<String> = None;

    loop {
        let service = app.state::<AppState>().service();
        let Some(token) = service.token() else {
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        };
        let url = format!("ws://127.0.0.1:{}/ws?since={}", service.port, since);
        // T1244: bearer in the Authorization header, never in the URL query.
        let request = match notification_request(&url, &token) {
            Ok(request) => request,
            Err(error) => {
                eprintln!("[nini-desktop] notification stream bad token header: {error}");
                tokio::time::sleep(RECONNECT).await;
                continue;
            }
        };

        match connect_async(request).await {
            Ok((mut socket, _response)) => {
                eprintln!("[nini-desktop] notification stream connected");
                last_error = None;
                while let Some(frame) = socket.next().await {
                    let Ok(frame) = frame else { break };
                    let text = match frame {
                        tokio_tungstenite::tungstenite::Message::Text(text) => text.to_string(),
                        tokio_tungstenite::tungstenite::Message::Binary(bytes) => {
                            String::from_utf8_lossy(&bytes).to_string()
                        }
                        _ => continue,
                    };
                    let Ok(event) = serde_json::from_str::<Value>(&text) else {
                        continue;
                    };
                    if let Some(seq) = event.get("seq").and_then(Value::as_u64) {
                        since = since.max(seq);
                    }
                    handle_event(&app, &event, &mut recent_permissions);
                }
                eprintln!("[nini-desktop] notification stream closed; reconnecting");
            }
            Err(error) => {
                // A stopped service fails every 5 s; log the transition only.
                let message = error.to_string();
                if last_error.as_deref() != Some(message.as_str()) {
                    eprintln!("[nini-desktop] notification stream unavailable: {message}");
                    last_error = Some(message);
                }
            }
        }

        tokio::time::sleep(RECONNECT).await;
    }
}

/// Build the `/ws` upgrade request with the bearer in the Authorization header
/// (T1244) — a URL query token leaks into logs/proxies and is no longer used.
fn notification_request(
    url: &str,
    token: &str,
) -> Result<tokio_tungstenite::tungstenite::http::Request<()>, String> {
    let mut request = url.into_client_request().map_err(|e| e.to_string())?;
    let value = HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|e| format!("invalid bearer token: {e}"))?;
    request.headers_mut().insert("authorization", value);
    Ok(request)
}

fn handle_event(app: &AppHandle, event: &Value, recent: &mut VecDeque<String>) {
    let kind = event.get("type").and_then(Value::as_str).unwrap_or_default();
    let data = event.get("data").cloned().unwrap_or(Value::Null);

    match kind {
        "permission.requested" => {
            let request = data.get("request").cloned().unwrap_or(Value::Null);
            let tool = request
                .get("tool")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let request_id = request
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if !request_id.is_empty() {
                if recent.iter().any(|seen| seen == &request_id) {
                    return;
                }
                recent.push_back(request_id);
                while recent.len() > 64 {
                    recent.pop_front();
                }
            }
            let lang = app.state::<AppState>().lang();
            notify(
                app,
                copy::tr(lang, "notify.approval.title"),
                &copy::text(lang, "notify.approval.body", &[("tool", tool)]),
                "permission",
            );
        }
        "message.completed" => {
            // A completed turn the user can already see needs no banner.
            if crate::windows::any_window_focused(app) {
                return;
            }
            let lang = app.state::<AppState>().lang();
            notify(
                app,
                copy::tr(lang, "notify.turn.title"),
                copy::tr(lang, "notify.turn.body"),
                "turn",
            );
        }
        _ => {}
    }
}

fn notify(app: &AppHandle, title: &str, body: &str, tag: &str) {
    if let Err(error) = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show()
    {
        eprintln!("[nini-desktop] notification ({tag}) failed: {error}");
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_request_carries_bearer_in_header_not_query() {
        let request = notification_request("ws://127.0.0.1:4096/ws?since=7", "secret-token")
            .expect("request builds");
        let uri = request.uri().to_string();
        assert_eq!(uri, "ws://127.0.0.1:4096/ws?since=7");
        assert!(!uri.contains("token="));
        assert_eq!(
            request
                .headers()
                .get("authorization")
                .and_then(|value| value.to_str().ok()),
            Some("Bearer secret-token")
        );
    }
}
