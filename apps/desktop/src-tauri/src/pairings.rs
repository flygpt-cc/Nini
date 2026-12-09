//! The relay pairing address book — "multiple remotes, one pairing each".
//!
//! Stored in `<NINI_HOME>/desktop.json` next to `lang` (see `lang::DESKTOP_FILE`
//! and `lang::write_lang`, which preserves unknown keys). The file is the one the
//! user asked for: `~/.nini/desktop.json`, owner-only (0600).
//!
//! A pairing is the **non-expiring `client_token`** the relay mints on the first
//! route (`packages/nini-sdk-ts` §22), so a remembered remote reconnects without
//! a new pairing code. That token is a credential: it is read/written here and
//! returned to the web console, but it must never be logged or shown in a menu
//! label — [`Pairing::token_hint`] is the only display form (`••••1234`).
//!
//! Everything here is pure except [`PairingBook::load`] / [`PairingBook::save`],
//! so upsert / expiry / ordering are unit-testable without a GUI.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// `desktop.json` — shared with the `lang` key (`lang::DESKTOP_FILE`).
pub const PAIRING_FILE: &str = "desktop.json";
pub const PAIRINGS_KEY: &str = "pairings";

/// One remembered relay pairing. Field names are the wire contract (`camelCase`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    pub id: String,
    /// Immutable dedupe key (the daemon's `relay.machine_id`). Two machines on
    /// the same relay **must** stay two rows; the relay host is never a key.
    pub machine_id: String,
    /// Changeable display name (`server.name`, else the machine id).
    pub machine: String,
    pub relay_url: String,
    /// The pairing code this token was issued for. §17 derives the E2E key from
    /// it, so a `?ct=` reconnect still needs it; kept (0600) so 「最近」 can
    /// reconnect without asking the user to type it again. Never displayed.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub code: String,
    /// §22 credential. A credential — never log it, never render it whole.
    pub client_token: String,
    pub paired_at: String,
    /// `''` = never expires (the current relay token has no TTL).
    pub expires_at: String,
    pub last_used_at: String,
}

impl Pairing {
    /// `••••1234` for the UI; anything shorter than 8 chars is fully hidden.
    pub fn token_hint(&self) -> String {
        let token = self.client_token.trim();
        if token.chars().count() < 8 {
            return "••••".to_string();
        }
        let tail: String = token
            .chars()
            .rev()
            .take(4)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        format!("••••{tail}")
    }

    /// True when `expiresAt` is at/before `now`. An empty `expiresAt` means the
    /// pairing never expires (the relay mints non-expiring tokens); an unparsable
    /// *non-empty* date counts as expired (we cannot prove it is valid).
    pub fn expired_at(&self, now: u64) -> bool {
        if self.expires_at.trim().is_empty() {
            return false;
        }
        match parse_iso_secs(&self.expires_at) {
            Some(expires) => expires <= now,
            None => true,
        }
    }

    /// Menu / list label: `machine · 已配对` — never includes the token.
    pub fn label(&self, lang: crate::lang::Lang, now: u64) -> String {
        let state = if self.expired_at(now) {
            crate::copy::tr(lang, "tray.recentRemote.expired")
        } else {
            crate::copy::tr(lang, "tray.recentRemote.paired")
        };
        format!("{} · {}", self.machine, state)
    }

    /// The `nini_desktop_pairings` row (the web needs `clientToken` to connect).
    pub fn to_json(&self, now: u64) -> Value {
        serde_json::json!({
            "id": self.id,
            "machineId": self.machine_id,
            "machine": self.machine,
            "relayUrl": self.relay_url,
            "clientToken": self.client_token,
            "code": self.code,
            "tokenHint": self.token_hint(),
            "pairedAt": self.paired_at,
            "expiresAt": self.expires_at,
            "lastUsedAt": self.last_used_at,
            "expired": self.expired_at(now),
        })
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PairingBook {
    #[serde(default)]
    pub pairings: Vec<Pairing>,
}

impl PairingBook {
    /// Read `desktop.json` and take `pairings`. A broken file is empty; ordering
    /// is normalised (`lastUsedAt` newest first, one row per id).
    pub fn load(path: &Path) -> Self {
        let Ok(raw) = std::fs::read_to_string(path) else {
            return Self::default();
        };
        let Ok(value) = serde_json::from_str::<Value>(&raw) else {
            return Self::default();
        };
        let pairings: Vec<Pairing> = value
            .get(PAIRINGS_KEY)
            .cloned()
            .and_then(|rows| serde_json::from_value(rows).ok())
            .unwrap_or_default();
        let mut book = PairingBook { pairings };
        book.normalise();
        book
    }

    /// Merge `pairings` into `desktop.json`, preserving `lang` (and anything
    /// else already in the file). Writes owner-only (0600).
    pub fn save(&self, path: &Path) -> Result<(), String> {
        let mut map: Map<String, Value> = std::fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        let rows = serde_json::to_value(&self.pairings)
            .map_err(|error| format!("无法序列化配对记录：{error}"))?;
        map.insert(PAIRINGS_KEY.to_string(), rows);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("无法创建 {}：{error}", parent.display()))?;
        }
        let body = serde_json::to_string_pretty(&Value::Object(map))
            .map_err(|error| format!("无法序列化 {}：{error}", path.display()))?;
        std::fs::write(path, body + "\n")
            .map_err(|error| format!("无法写入 {}：{error}", path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    /// `lastUsedAt` descending (fixed-width UTC ISO sorts lexically), then id.
    fn normalise(&mut self) {
        self.pairings
            .sort_by(|left, right| right.last_used_at.cmp(&left.last_used_at).then_with(|| left.id.cmp(&right.id)));
        let mut seen = std::collections::HashSet::new();
        self.pairings.retain(|entry| seen.insert(entry.id.clone()));
    }

    pub fn find(&self, id: &str) -> Option<&Pairing> {
        self.pairings.iter().find(|entry| entry.id == id)
    }

    /// Insert or refresh one pairing.
    ///
    /// Dedupe key: **`machineId + relayUrl`**. `machine` is only a display name,
    /// so the same daemon re-pairing updates the token / `lastUsedAt` of its one
    /// row, while two different machines behind one relay stay two rows. A
    /// missing machine id is refused: without it we cannot tell machines apart.
    pub fn upsert(
        &mut self,
        machine_id: &str,
        machine: &str,
        relay_url: &str,
        code: &str,
        client_token: &str,
        now: u64,
    ) -> Result<Pairing, String> {
        let machine_id = machine_id.trim();
        if machine_id.is_empty() {
            return Err("没有机器标识（machineId），不记录这条配对".to_string());
        }
        let relay = relay_url.trim();
        if relay.is_empty() {
            return Err("没有 relay 地址，不记录这条配对".to_string());
        }
        let token = client_token.trim();
        let code = code.trim();
        let label = machine.trim();
        let existing = self
            .pairings
            .iter()
            .position(|entry| entry.machine_id == machine_id && entry.relay_url.trim() == relay);
        let now_text = iso_secs(now);
        // Pairings do not expire: the relay's reconnect token has no TTL, so the
        // row stays valid until the user removes it.
        let expires = String::new();
        let pairing = match existing {
            Some(index) => {
                let entry = &mut self.pairings[index];
                if !token.is_empty() {
                    entry.client_token = token.to_string();
                }
                if !code.is_empty() {
                    entry.code = code.to_string();
                }
                // A rename sticks: the daemon's name must not undo the user's.
                if entry.machine.trim().is_empty() && !label.is_empty() {
                    entry.machine = label.to_string();
                }
                entry.last_used_at = now_text;
                entry.expires_at = expires;
                entry.clone()
            }
            None => {
                let entry = Pairing {
                    id: pairing_id(relay, machine_id),
                    machine_id: machine_id.to_string(),
                    machine: if label.is_empty() {
                        machine_id.to_string()
                    } else {
                        label.to_string()
                    },
                    relay_url: relay.to_string(),
                    code: code.to_string(),
                    client_token: token.to_string(),
                    paired_at: now_text.clone(),
                    expires_at: expires,
                    last_used_at: now_text,
                };
                self.pairings.push(entry.clone());
                entry
            }
        };
        self.normalise();
        Ok(pairing)
    }

    /// Remember that a pairing just worked (does not touch token or expiry).
    pub fn mark_used(&mut self, id: &str, now: u64) {
        if let Some(entry) = self.pairings.iter_mut().find(|entry| entry.id == id) {
            entry.last_used_at = iso_secs(now);
        }
        self.normalise();
    }

    /// Rename (keeps the id and the credential).
    pub fn rename(&mut self, id: &str, machine: &str) -> Result<(), String> {
        let machine = machine.trim();
        if machine.is_empty() {
            return Err("名称不能为空".to_string());
        }
        let Some(entry) = self.pairings.iter_mut().find(|entry| entry.id == id) else {
            return Err(format!("没有这条配对：{id}"));
        };
        entry.machine = machine.to_string();
        Ok(())
    }

    /// Explicit user action only (native confirm happens in the command).
    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        let before = self.pairings.len();
        self.pairings.retain(|entry| entry.id != id);
        if self.pairings.len() == before {
            return Err(format!("没有这条配对：{id}"));
        }
        Ok(())
    }

    /// `{ now, pairings: [...] }` for `nini_desktop_pairings`.
    pub fn to_json(&self, now: u64) -> Value {
        serde_json::json!({
            "now": now,
            "pairings": self.pairings.iter().map(|entry| entry.to_json(now)).collect::<Vec<_>>(),
        })
    }
}

/// `pair_` + 8 hex chars, derived from `relayUrl + machineId` so the same
/// daemon keeps one id across restarts (no RNG, no dependency), while two
/// machines behind the same relay get different ids.
pub fn pairing_id(relay_url: &str, machine_id: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in relay_url.trim().bytes().chain(std::iter::once(b'\n')).chain(machine_id.trim().bytes()) {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("pair_{:08x}", (hash & 0xffff_ffff) as u32)
}

// --------------------------------------------------------------------- time

/// `2026-12-03T12:00:00Z` (UTC), fixed width so string ordering is chronological.
pub fn iso_secs(secs: u64) -> String {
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

/// Parse the format above (also tolerates a `+00:00` offset). `None` on junk.
pub fn parse_iso_secs(text: &str) -> Option<u64> {
    let text = text.trim();
    let body = text.strip_suffix('Z').or_else(|| text.strip_suffix("+00:00"))?;
    let (date, time) = body.split_once('T')?;
    let mut date_parts = date.split('-');
    let year: i64 = date_parts.next()?.parse().ok()?;
    let month: i64 = date_parts.next()?.parse().ok()?;
    let day: i64 = date_parts.next()?.parse().ok()?;
    let mut time_parts = time.split(':');
    let hour: u64 = time_parts.next()?.parse().ok()?;
    let minute: u64 = time_parts.next()?.parse().ok()?;
    let second: u64 = time_parts.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 59
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    if days < 0 {
        return None;
    }
    Some(days as u64 * 86_400 + hour * 3600 + minute * 60 + second)
}

// Howard Hinnant's civil <-> days algorithms (days since 1970-01-01).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lang::Lang;

    fn book() -> PairingBook {
        PairingBook::default()
    }

    #[test]
    fn time_round_trips() {
        for secs in [0, 1, 1_700_000_000, 1_796_301_988] {
            let text = iso_secs(secs);
            assert_eq!(parse_iso_secs(&text), Some(secs), "{text}");
        }
        assert_eq!(iso_secs(0), "1970-01-01T00:00:00Z");
        assert_eq!(parse_iso_secs("2026-12-03T12:00:00Z"), Some(1_796_299_200));
        assert_eq!(parse_iso_secs("2026-12-03T12:00:00+00:00"), Some(1_796_299_200));
        assert_eq!(parse_iso_secs("not a date"), None);
        assert_eq!(parse_iso_secs("2026-13-40T99:00:00Z"), None);
    }

    #[test]
    fn ids_are_stable_and_follow_the_pair_prefix_rule() {
        let id = pairing_id("wss://relay.example", "mac-mini-abc123");
        assert_eq!(id, pairing_id("wss://relay.example", "mac-mini-abc123"));
        assert!(id.starts_with("pair_"));
        assert_eq!(id.len(), "pair_".len() + 8);
        assert!(id["pair_".len()..].chars().all(|ch| ch.is_ascii_hexdigit()));
        // Two machines behind one relay must not collide.
        assert_ne!(id, pairing_id("wss://relay.example", "mac-mini-def456"));
        assert_ne!(id, pairing_id("wss://other.example", "mac-mini-abc123"));
    }

    #[test]
    fn upsert_updates_the_same_machine_instead_of_appending() {
        let mut book = book();
        let first = book
            .upsert("mac-1", "mac-mini", "wss://relay.example", "ABCDE-FGHJK", "token-one", 1_000)
            .unwrap();
        assert_eq!(book.pairings.len(), 1);
        assert_eq!(first.expires_at, "", "a pairing never expires now");

        let second = book
            .upsert("mac-1", "Mac Mini Home", "wss://relay.example", "", "token-two", 2_000)
            .unwrap();
        assert_eq!(book.pairings.len(), 1, "same machineId+relay updates");
        assert_eq!(second.id, first.id);
        assert_eq!(second.client_token, "token-two");
        assert_eq!(second.code, "ABCDE-FGHJK", "the code is kept for the E2E key");
        assert_eq!(second.machine, "mac-mini", "a re-pair does not undo a rename");
        assert_eq!(second.paired_at, iso_secs(1_000), "pairedAt keeps the first pairing");
        assert_eq!(second.last_used_at, iso_secs(2_000));
        assert_eq!(second.expires_at, "");
    }

    #[test]
    fn two_machines_behind_one_relay_are_two_rows() {
        let mut book = book();
        book.upsert("mac-1", "mac-mini", "wss://relay.example", "ABCDE-FGHJK", "token-one", 1_000)
            .unwrap();
        book.upsert("mac-2", "studio", "wss://relay.example", "ZZZZZ-YYYYY", "token-two", 2_000)
            .unwrap();
        assert_eq!(book.pairings.len(), 2, "different machineId → separate rows");
        let machines: Vec<&str> = book.pairings.iter().map(|p| p.machine.as_str()).collect();
        assert_eq!(machines, ["studio", "mac-mini"], "last used first");
        // Re-pairing one of them only touches that row.
        book.upsert("mac-1", "mac-mini", "wss://relay.example", "", "token-three", 3_000)
            .unwrap();
        assert_eq!(book.pairings.len(), 2);
        let mac1 = book.find(&pairing_id("wss://relay.example", "mac-1")).unwrap();
        assert_eq!(mac1.client_token, "token-three");
        let mac2 = book.find(&pairing_id("wss://relay.example", "mac-2")).unwrap();
        assert_eq!(mac2.client_token, "token-two", "the other machine is untouched");
    }

    #[test]
    fn a_pairing_without_a_machine_id_is_refused() {
        let mut book = book();
        assert!(book
            .upsert("  ", "relay.flygpt.cc", "wss://relay.flygpt.cc", "code", "tok", 1)
            .is_err());
        assert!(book
            .upsert("mac-1", "n", "  ", "code", "tok", 1)
            .is_err());
        assert!(book.pairings.is_empty(), "no key → no row");
    }

    #[test]
    fn ordering_is_last_used_desc() {
        let mut book = book();
        book.upsert("id-a", "a", "wss://r", "CODEA", "ta", 100).unwrap();
        book.upsert("id-b", "b", "wss://r", "CODEB", "tb", 300).unwrap();
        book.upsert("id-c", "c", "wss://r", "CODEC", "tc", 200).unwrap();
        let names: Vec<&str> = book.pairings.iter().map(|p| p.machine.as_str()).collect();
        assert_eq!(names, ["b", "c", "a"]);
        book.mark_used(&pairing_id("wss://r", "id-a"), 400);
        let names: Vec<&str> = book.pairings.iter().map(|p| p.machine.as_str()).collect();
        assert_eq!(names, ["a", "b", "c"]);
    }

    #[test]
    fn legacy_dates_expire_inclusively_but_empty_means_never() {
        let mut entry = Pairing {
            id: "pair_00000001".into(),
            machine_id: "mac-1".into(),
            machine: "mac-mini".into(),
            relay_url: "wss://r".into(),
            code: "CODE1".into(),
            client_token: "tok".into(),
            paired_at: iso_secs(1_000),
            expires_at: iso_secs(1_060),
            last_used_at: iso_secs(1_000),
        };
        let expires = parse_iso_secs(&entry.expires_at).unwrap();
        assert!(!entry.expired_at(expires - 1));
        assert!(entry.expired_at(expires));
        assert!(entry.expired_at(expires + 1));
        entry.expires_at = "garbage".into();
        assert!(entry.expired_at(1), "an unreadable date is not silently trusted");
        assert_eq!(entry.label(Lang::Zh, 1), "mac-mini · 已过期");

        // A fresh pairing is stored with no expiry at all and stays "paired"
        // for the whole u64 clock range.
        let mut book = book();
        let fresh = book
            .upsert("mac-1", "mac-mini", "wss://r", "CODE1", "tok2", 2_000)
            .unwrap();
        assert_eq!(fresh.expires_at, "");
        assert!(!fresh.expired_at(u64::MAX));
        assert_eq!(fresh.label(Lang::Zh, u64::MAX), "mac-mini · 已配对");
        assert_eq!(fresh.label(Lang::En, u64::MAX), "mac-mini · Paired");
    }

    #[test]
    fn the_label_and_hint_never_leak_the_token() {
        let mut book = book();
        let entry = book
            .upsert("mac-1", "mac-mini", "wss://relay.example", "SECRET-CODE-9", "super-secret-token-1234", 1_000)
            .unwrap();
        let hint = entry.token_hint();
        assert_eq!(hint, "••••1234");
        assert!(!hint.contains("super"));
        for lang in [Lang::Zh, Lang::En] {
            let label = entry.label(lang, 1_001);
            assert!(!label.contains("super-secret-token"), "{label}");
            assert!(!label.contains("1234"), "only the hint may show the tail: {label}");
            assert!(!label.contains("SECRET-CODE"), "the pairing code is a credential too: {label}");
        }
        // The JSON row is the one place the credential is allowed (the web needs
        // it to connect); everything else stays masked.
        let json = entry.to_json(1_001);
        assert_eq!(json["clientToken"], "super-secret-token-1234");
        assert_eq!(json["code"], "SECRET-CODE-9");
        assert_eq!(json["tokenHint"], "••••1234");
    }

    #[test]
    fn rename_and_remove_are_explicit_and_checked() {
        let mut book = book();
        let entry = book.upsert("mac-1", "mac-mini", "wss://r", "CODE1", "tok", 1_000).unwrap();
        assert!(book.rename(&entry.id, "   ").is_err());
        assert!(book.rename("pair_00000000", "x").is_err());
        book.rename(&entry.id, "Home Mini").unwrap();
        assert_eq!(book.find(&entry.id).unwrap().machine, "Home Mini");
        assert!(book.remove("pair_00000000").is_err());
        book.remove(&entry.id).unwrap();
        assert!(book.pairings.is_empty());
    }

    #[test]
    fn the_file_round_trips_and_preserves_lang() {
        let dir = std::env::temp_dir().join(format!("nini-pairings-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(PAIRING_FILE);
        std::fs::write(&path, r#"{"lang":"en","theme":"dark"}"#).unwrap();

        let mut book = book();
        book.upsert("mac-1", "mac-mini", "wss://r", "CODE1", "tok-1234", 1_000)
            .unwrap();
        book.save(&path).unwrap();

        let value: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(value["lang"], "en", "the language key survives");
        assert_eq!(value["theme"], "dark");
        assert_eq!(value["pairings"][0]["machine"], "mac-mini");
        assert_eq!(value["pairings"][0]["machineId"], "mac-1");
        assert_eq!(value["pairings"][0]["relayUrl"], "wss://r");
        assert_eq!(value["pairings"][0]["clientToken"], "tok-1234");
        assert_eq!(value["pairings"][0]["code"], "CODE1");
        assert_eq!(value["pairings"][0]["pairedAt"], iso_secs(1_000));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "the file holds a credential");
        }

        let loaded = PairingBook::load(&path);
        assert_eq!(loaded.pairings.len(), 1);
        assert_eq!(loaded.pairings[0].client_token, "tok-1234");
        assert_eq!(loaded.to_json(1_001)["pairings"][0]["expired"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
