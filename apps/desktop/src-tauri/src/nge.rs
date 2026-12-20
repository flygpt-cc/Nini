//! NGE v3 desktop host glue (T1338, design §3.1 / §6.3 `ui.desktop-host`).
//!
//! The desktop shell only adds the three things the design asks of a host —
//! **catalogue status**, **launch**, and the **container** for the Godot
//! runtime — never engine logic:
//!
//!   * `nini_desktop_nge_status` reads the install state written by the shared
//!     `InstallManager` (`<nge root>/state.json`, layout
//!     `packs/<id>/<version>/<hash>.json`) and reports whether the runtime
//!     binary is present;
//!   * `nini_desktop_nge_launch` validates a `host.launch` request
//!     (`packId` / `mode` / `roomCode`, the same rules as `nini.hostbridge/1`)
//!     and spawns the runtime with `--pack <payload> --mode <mode> --bridge stdio`;
//!   * the WebView never hands over a path: `packId` is pattern-validated and
//!     resolved through the install state, so the renderer cannot read or
//!     execute arbitrary files.
//!
//! When the runtime binary is not installed the launch fails with an explicit
//! message instead of pretending the game started (honest placeholder contract).

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{json, Value};

/// Same pack-id rule as `packages/nini-game-contract/src/limits.ts`.
const PACK_ID_MAX: usize = 64;
const MODES: [&str; 3] = ["play", "room", "spectate"];

/// `NGE_HOME` overrides `<NINI_HOME>/nge`; the default is `~/.nini/nge`.
pub fn nge_root_from(
    nge_home: Option<&str>,
    nini_home: Option<&str>,
    home: Option<&Path>,
) -> PathBuf {
    if let Some(dir) = nge_home.filter(|value| !value.trim().is_empty()) {
        return PathBuf::from(dir.trim());
    }
    if let Some(root) = nini_home.filter(|value| !value.trim().is_empty()) {
        return PathBuf::from(root.trim()).join("nge");
    }
    home.unwrap_or_else(|| Path::new(".")).join(".nini").join("nge")
}

pub fn nge_root() -> PathBuf {
    let nge_home = std::env::var("NINI_NGE_HOME").ok();
    let nini_home = std::env::var("NINI_HOME").ok();
    let home = dirs::home_dir();
    nge_root_from(nge_home.as_deref(), nini_home.as_deref(), home.as_deref())
}

/// Where the Godot runtime binary lives: `NINI_NGE_RUNTIME` wins, else
/// `<nge root>/runtime/nini-game-runtime(.exe)`.
pub fn runtime_binary_from(root: &Path, override_path: Option<&str>) -> PathBuf {
    if let Some(path) = override_path.filter(|value| !value.trim().is_empty()) {
        return PathBuf::from(path.trim());
    }
    let name = if cfg!(windows) {
        "nini-game-runtime.exe"
    } else {
        "nini-game-runtime"
    };
    root.join("runtime").join(name)
}

pub fn runtime_binary() -> PathBuf {
    let override_path = std::env::var("NINI_NGE_RUNTIME").ok();
    runtime_binary_from(&nge_root(), override_path.as_deref())
}

fn valid_pack_id(pack_id: &str) -> bool {
    let mut chars = pack_id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if pack_id.len() > PACK_ID_MAX || !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '.' | '_' | '-'))
}

fn valid_room_code(code: &str) -> bool {
    code.len() == 6 && code.chars().all(|ch| ch.is_ascii_digit())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchRequest {
    pub pack_id: String,
    pub mode: String,
    pub room_code: Option<String>,
}

/// Validate the host→runtime launch fields (`nini.hostbridge/1` `host.launch`).
pub fn validate_launch(
    pack_id: &str,
    mode: Option<&str>,
    room_code: Option<&str>,
) -> Result<LaunchRequest, String> {
    if !valid_pack_id(pack_id) {
        return Err(format!("invalid packId: {pack_id:?}"));
    }
    let mode = mode.unwrap_or("play");
    if !MODES.contains(&mode) {
        return Err(format!("invalid mode: {mode:?} (expected play|room|spectate)"));
    }
    let room_code = room_code.map(str::trim).filter(|value| !value.is_empty());
    if let Some(code) = room_code {
        if !valid_room_code(code) {
            return Err(format!("invalid roomCode: {code:?} (expected 6 digits)"));
        }
    }
    if mode == "room" && room_code.is_none() {
        return Err("room mode needs a 6-digit roomCode".to_string());
    }
    Ok(LaunchRequest {
        pack_id: pack_id.to_string(),
        mode: mode.to_string(),
        room_code: room_code.map(str::to_string),
    })
}

/// CLI arguments for the runtime process (the runtime reads the bridge on stdio).
pub fn launch_args(pack_path: &Path, request: &LaunchRequest) -> Vec<String> {
    let mut args = vec![
        "--pack".to_string(),
        pack_path.to_string_lossy().into_owned(),
        "--mode".to_string(),
        request.mode.clone(),
        "--bridge".to_string(),
        "stdio".to_string(),
    ];
    if let Some(code) = &request.room_code {
        args.push("--room".to_string());
        args.push(code.clone());
    }
    args
}

/// Read the shared install state, returning a sorted, path-free summary.
/// `present = false` when the file does not exist yet (nothing installed).
pub fn install_summary(root: &Path) -> Value {
    let state_path = root.join("state.json");
    let raw = match std::fs::read_to_string(&state_path) {
        Ok(text) => text,
        Err(_) => {
            return json!({
                "present": false,
                "statePath": state_path.to_string_lossy(),
                "packs": [],
            })
        }
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(error) => {
            return json!({
                "present": true,
                "statePath": state_path.to_string_lossy(),
                "error": format!("state.json is not valid JSON: {error}"),
                "packs": [],
            })
        }
    };
    let mut packs = Vec::new();
    if let Some(map) = parsed.get("packs").and_then(Value::as_object) {
        let mut ids: Vec<&String> = map.keys().collect();
        ids.sort();
        for id in ids {
            let slot = &map[id];
            let versions: Vec<Value> = slot
                .get("versions")
                .and_then(Value::as_object)
                .map(|versions| {
                    let mut keys: Vec<&String> = versions.keys().collect();
                    keys.sort();
                    keys.into_iter()
                        .map(|key| {
                            let record = &versions[key];
                            json!({
                                "version": record.get("version").cloned().unwrap_or(Value::Null),
                                "hash": record.get("hash").cloned().unwrap_or(Value::Null),
                                "sizeBytes": record.get("sizeBytes").cloned().unwrap_or(Value::Null),
                                "lastUsedAt": record.get("lastUsedAt").cloned().unwrap_or(Value::Null),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            packs.push(json!({
                "packId": id,
                "active": slot.get("active").cloned().unwrap_or(Value::Null),
                "previous": slot.get("previous").cloned().unwrap_or(Value::Null),
                "lastKnownGood": slot.get("lastKnownGood").cloned().unwrap_or(Value::Null),
                "pending": slot.get("pending").cloned().unwrap_or(Value::Null),
                "crashCount": slot.get("crashCount").cloned().unwrap_or(json!(0)),
                "versions": versions,
            }));
        }
    }
    json!({
        "present": true,
        "statePath": state_path.to_string_lossy(),
        "packs": packs,
    })
}

/// Resolve the active payload path for `pack_id` from the install state.
/// Returns `None` when the pack is not installed or the record is incomplete.
pub fn active_payload_path(root: &Path, pack_id: &str) -> Option<PathBuf> {
    if !valid_pack_id(pack_id) {
        return None;
    }
    let raw = std::fs::read_to_string(root.join("state.json")).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let slot = parsed.get("packs")?.get(pack_id)?;
    let active = slot.get("active")?.as_str()?;
    let record = slot.get("versions")?.get(active)?;
    let payload = record.get("payloadPath")?.as_str()?;
    // The install state is ours; still refuse a payload path that escapes the
    // install root (defence in depth against a corrupted/tampered state.json).
    let relative = Path::new(payload);
    if relative.is_absolute()
        || relative
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return None;
    }
    Some(root.join(relative))
}

fn runtime_status(root: &Path) -> Value {
    let path = runtime_binary_from(root, std::env::var("NINI_NGE_RUNTIME").ok().as_deref());
    let available = path.is_file();
    json!({
        "path": path.to_string_lossy(),
        "available": available,
    })
}

/// `{ root, runtime: { path, available }, install: { present, statePath, packs } }`.
#[tauri::command]
pub fn nini_desktop_nge_status() -> Value {
    let root = nge_root();
    json!({
        "root": root.to_string_lossy(),
        "runtime": runtime_status(&root),
        "install": install_summary(&root),
    })
}

/// Validate + spawn the runtime for an installed pack. Fails with an explicit
/// message when the runtime binary or the pack payload is missing.
#[tauri::command]
pub fn nini_desktop_nge_launch(
    pack_id: String,
    mode: Option<String>,
    room_code: Option<String>,
) -> Result<Value, String> {
    let request = validate_launch(&pack_id, mode.as_deref(), room_code.as_deref())?;
    let root = nge_root();
    let payload = active_payload_path(&root, &request.pack_id)
        .ok_or_else(|| format!("pack {} is not installed under {}", request.pack_id, root.display()))?;
    if !payload.is_file() {
        return Err(format!("pack payload missing: {}", payload.display()));
    }
    let runtime = runtime_binary();
    if !runtime.is_file() {
        return Err(format!(
            "NGE 运行时未安装（{} 不存在）：请先安装 Godot 桌面运行时或设置 NINI_NGE_RUNTIME",
            runtime.display()
        ));
    }
    let args = launch_args(&payload, &request);
    let mut command = Command::new(&runtime);
    command
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    let child = command
        .spawn()
        .map_err(|error| format!("failed to start NGE runtime: {error}"))?;
    Ok(json!({
        "pid": child.id(),
        "packId": request.pack_id,
        "mode": request.mode,
        "roomCode": request.room_code,
        "payloadPath": payload.to_string_lossy(),
        "runtime": runtime.to_string_lossy(),
        "args": args,
        "bridge": {
            "protocol": "nini.hostbridge/1",
            "transport": "stdio",
        },
    }))
}

/// The first `host.hello` frame the desktop host writes to the runtime's stdin.
/// Kept for the stdio bridge wiring; the byte shape is pinned by a unit test.
#[allow(dead_code)]
pub fn host_hello_line() -> String {
    json!({
        "t": "host.hello",
        "protocol": "nini.hostbridge/1",
        "host": "desktop",
        "platform": "desktop",
        "capabilities": 0b111111,
        "appVersion": env!("CARGO_PKG_VERSION"),
    })
    .to_string()
}

/// Read at most one line from a child stdout without blocking forever — the
/// launch smoke helper used by tests (and available for a diagnostic command).
#[allow(dead_code)]
pub fn read_line_lossy<R: Read>(mut reader: R) -> String {
    let mut buf = [0u8; 512];
    let mut out = Vec::new();
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                out.extend_from_slice(&buf[..n]);
                if let Some(position) = out.iter().position(|byte| *byte == b'\n') {
                    out.truncate(position);
                    break;
                }
                if out.len() >= buf.len() {
                    break;
                }
            }
        }
    }
    String::from_utf8_lossy(&out).trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("nini-nge-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_state(root: &Path, body: &Value) {
        std::fs::write(root.join("state.json"), body.to_string()).unwrap();
    }

    #[test]
    fn root_and_runtime_resolution_follow_the_documented_precedence() {
        let home = Path::new("/Users/example");
        assert_eq!(
            nge_root_from(Some("/tmp/nge"), Some("/tmp/nini"), Some(home)),
            PathBuf::from("/tmp/nge")
        );
        assert_eq!(
            nge_root_from(None, Some("/tmp/nini"), Some(home)),
            PathBuf::from("/tmp/nini/nge")
        );
        assert_eq!(
            nge_root_from(Some("  "), None, Some(home)),
            PathBuf::from("/Users/example/.nini/nge")
        );

        let root = Path::new("/tmp/nge");
        assert_eq!(
            runtime_binary_from(root, Some("/opt/nge/runtime")),
            PathBuf::from("/opt/nge/runtime")
        );
        assert_eq!(
            runtime_binary_from(root, Some("  ")),
            root.join("runtime").join(if cfg!(windows) {
                "nini-game-runtime.exe"
            } else {
                "nini-game-runtime"
            })
        );
    }

    #[test]
    fn launch_validation_matches_hostbridge_rules() {
        let ok = validate_launch("com.nini.demo.blocks", None, None).unwrap();
        assert_eq!(ok.mode, "play");
        assert_eq!(ok.room_code, None);

        let room = validate_launch("com.nini.demo.blocks", Some("room"), Some("123456")).unwrap();
        assert_eq!(room.mode, "room");
        assert_eq!(room.room_code.as_deref(), Some("123456"));

        let spectate =
            validate_launch("com.nini.demo.blocks", Some("spectate"), Some(" 123456 ")).unwrap();
        assert_eq!(spectate.room_code.as_deref(), Some("123456"));

        for (pack_id, mode, code) in [
            ("", None, None),
            ("Bad Id", None, None),
            ("-leading", None, None),
            ("com.nini.demo.blocks", Some("turbo"), None),
            ("com.nini.demo.blocks", Some("room"), None),
            ("com.nini.demo.blocks", Some("room"), Some("12")),
            ("com.nini.demo.blocks", Some("room"), Some("12345a")),
            ("com.nini.demo.blocks", Some("play"), Some("12345")),
        ] {
            assert!(
                validate_launch(pack_id, mode, code).is_err(),
                "expected rejection for {pack_id:?} {mode:?} {code:?}"
            );
        }
        let long = "a".repeat(PACK_ID_MAX + 1);
        assert!(validate_launch(&long, None, None).is_err());
    }

    #[test]
    fn launch_args_carry_pack_mode_bridge_and_optional_room() {
        let payload = Path::new("/tmp/nge/packs/com.nini.demo.blocks/1.0.0/abc.json");
        let play = validate_launch("com.nini.demo.blocks", Some("play"), None).unwrap();
        assert_eq!(
            launch_args(payload, &play),
            vec![
                "--pack",
                "/tmp/nge/packs/com.nini.demo.blocks/1.0.0/abc.json",
                "--mode",
                "play",
                "--bridge",
                "stdio",
            ]
        );
        let room = validate_launch("com.nini.demo.blocks", Some("room"), Some("654321")).unwrap();
        let args = launch_args(payload, &room);
        assert!(args.ends_with(&["--room".to_string(), "654321".to_string()]));
    }

    #[test]
    fn install_summary_is_sorted_present_or_honest_about_missing_state() {
        let root = tmp("summary");
        let empty = install_summary(&root);
        assert_eq!(empty["present"], false);
        assert_eq!(empty["packs"].as_array().unwrap().len(), 0);
        assert!(empty["statePath"]
            .as_str()
            .unwrap()
            .ends_with("state.json"));

        write_state(
            &root,
            &json!({
                "schema": "nge.install-state/1",
                "packs": {
                    "com.nini.z": { "active": "1.0.0", "crashCount": 0, "versions": {} },
                    "com.nini.a": {
                        "active": "1.0.0",
                        "previous": "0.9.0",
                        "lastKnownGood": "1.0.0",
                        "crashCount": 1,
                        "versions": {
                            "1.0.0/payload": {
                                "version": "1.0.0",
                                "hash": "payload",
                                "sizeBytes": 100,
                                "payloadPath": "packs/com.nini.a/1.0.0/payload.json"
                            }
                        }
                    }
                }
            }),
        );
        let summary = install_summary(&root);
        assert_eq!(summary["present"], true);
        let packs = summary["packs"].as_array().unwrap();
        assert_eq!(packs.len(), 2);
        assert_eq!(packs[0]["packId"], "com.nini.a");
        assert_eq!(packs[0]["active"], "1.0.0");
        assert_eq!(packs[0]["previous"], "0.9.0");
        assert_eq!(packs[0]["crashCount"], 1);
        assert_eq!(packs[0]["versions"][0]["sizeBytes"], 100);
        assert_eq!(packs[1]["packId"], "com.nini.z");

        std::fs::write(root.join("state.json"), "{not json").unwrap();
        let bad = install_summary(&root);
        assert_eq!(bad["present"], true);
        assert!(bad["error"].as_str().unwrap().contains("not valid JSON"));
    }

    #[test]
    fn active_payload_path_resolves_and_refuses_escapes() {
        let root = tmp("payload");
        let payload = root.join("packs/com.nini.demo/1.0.0/abc.json");
        std::fs::create_dir_all(payload.parent().unwrap()).unwrap();
        std::fs::write(&payload, "{}").unwrap();
        write_state(
            &root,
            &json!({
                "schema": "nge.install-state/1",
                "packs": {
                    "com.nini.demo": {
                        "active": "1.0.0/abc",
                        "versions": {
                            "1.0.0/abc": {
                                "version": "1.0.0",
                                "hash": "abc",
                                "payloadPath": "packs/com.nini.demo/1.0.0/abc.json"
                            }
                        }
                    }
                }
            }),
        );
        assert_eq!(active_payload_path(&root, "com.nini.demo"), Some(payload));
        assert_eq!(active_payload_path(&root, "com.nini.other"), None);
        assert_eq!(active_payload_path(&root, "../etc"), None);

        // A tampered state pointing outside the root is refused.
        write_state(
            &root,
            &json!({
                "schema": "nge.install-state/1",
                "packs": {
                    "com.nini.demo": {
                        "active": "1.0.0/abc",
                        "versions": {
                            "1.0.0/abc": {
                                "version": "1.0.0",
                                "hash": "abc",
                                "payloadPath": "../../outside.json"
                            }
                        }
                    }
                }
            }),
        );
        assert_eq!(active_payload_path(&root, "com.nini.demo"), None);
    }

    #[test]
    fn host_hello_line_matches_the_bridge_protocol() {
        let line = host_hello_line();
        let parsed: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(parsed["t"], "host.hello");
        assert_eq!(parsed["protocol"], "nini.hostbridge/1");
        assert_eq!(parsed["host"], "desktop");
        assert_eq!(parsed["platform"], "desktop");
        assert_eq!(parsed["capabilities"], 0b111111);
        assert_eq!(parsed["appVersion"], env!("CARGO_PKG_VERSION"));
        assert!(!line.contains('\n'));
    }

    #[test]
    fn read_line_lossy_stops_at_newline_and_handles_eof() {
        assert_eq!(read_line_lossy(&b"{\"t\":1}\nsecond\n"[..]), "{\"t\":1}");
        assert_eq!(read_line_lossy(&b"no newline"[..]), "no newline");
        assert_eq!(read_line_lossy(&b""[..]), "");
    }
}
