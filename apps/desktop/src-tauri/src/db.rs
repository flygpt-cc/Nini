//! Client-data SQLite command surface (`db_*`).
//!
//! This is the thin Tauri binding of `nini-client-db` — an **executor**, not an
//! ORM (ADR 0049). The web layer computes `storage_key` / `host_id` /
//! `part_seq` / `identity_key` and sends plain SQL + parameters; nothing here
//! knows what a part or a session is.
//!
//! ## The file is encrypted (T648)
//!
//! `nini-client-db` is built against **SQLCipher**
//! (`bundled-sqlcipher-vendored-openssl`): `Db::open` sets
//! `PRAGMA key = "x'<64 hex>'"` from a raw 32-byte key and refuses to continue if
//! `PRAGMA cipher_version` is empty. There is no plaintext mode.
//!
//! The key is the OS-keystore item `cc.flygpt.nini.client-data` / `db-key`
//! (macOS Keychain, Windows Credential Manager, Linux Secret Service; created on
//! first launch). A pre-T648 **plaintext** store — or a keystore item
//! that was deleted/replaced — makes `Db::open` fail with
//! `EncryptedStoreMismatch`. A keystore item that was replaced keeps that
//! behaviour (the file is left untouched), but the pre-T648 plaintext file is
//! **converted in place** before this module opens it: see [`crate::db_migrate`].
//! The conversion runs once, only for a file whose header is a SQLite 3 header,
//! and keeps the original as `client-data.sqlite3.plaintext-<stamp>.bak`; every
//! other unreadable file still reaches the UI as the explicit error (the failure
//! is kept in `DbState` so every command returns it, and the app still starts).
//!
//! ## Where the file lives
//!
//! `app_data_dir()/client-data.sqlite3` — e.g.
//! `~/Library/Application Support/app.nini.desktop/client-data.sqlite3`.
//!
//! It is **not** `nini.db`: that file lives under `$NINI_HOME/workspaces/<name>/`
//! and is owned by the `nini-service` daemon (sessions/events). The client-data
//! store is a client-side mirror keyed by `host_id`, so one file serves every
//! paired host and deleting a host is a `DELETE … WHERE host_id = ?`, never a
//! file operation.
//!
//! Workspace caveat: `meta` / `user_prefs` / `projects` / `hosts` are
//! account-wide, so two workspaces would share them. If workspaces ever mean
//! "different accounts", move the file to
//! `app_data_dir()/workspaces/<active>/client-data.sqlite3`; the commands do not
//! change. See the slice report for the recommendation.
//!
//! ## Threading
//!
//! Every command is `#[tauri::command(async)]`: Tauri runs it on its own worker
//! pool instead of the UI thread, so a 500-row batch cannot stall a frame. The
//! `Db` itself serialises access with a mutex — SQLite has one writer anyway.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use nini_client_db::Db;

/// File name inside the app data directory.
pub const FILE_NAME: &str = "client-data.sqlite3";

/// One statement of `db_batch` — the same shape as `nini_client_db::Statement`,
/// kept as its own type so the wire format (and its docs) live on this side.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stmt {
    /// SQL with positional parameters (`?1`, `?2`, …).
    pub sql: String,
    /// Parameters in order; a missing field means "no parameters".
    #[serde(default)]
    pub params: Vec<Value>,
}

/// Managed state: the connection, or the reason it could not be opened.
///
/// The failure is **kept** rather than panicking at startup: a broken mirror
/// must not take the whole desktop app down, and every `db_*` command then
/// returns the same explicit error instead of a mysterious IPC failure.
pub struct DbState {
    db: Result<Db, String>,
    #[allow(dead_code)] // read by `database_path` (diagnostics)
    path: PathBuf,
}

impl DbState {
    fn guard(&self) -> Result<&Db, String> {
        self.db
            .as_ref()
            .map_err(|error| format!("client-data database unavailable: {error}"))
    }
}

/// Open (and migrate) the store, then register it as managed state.
///
/// Called once from `main`'s `setup`. Never fails the launch: errors are logged
/// and surfaced through the commands.
pub fn init(app: &AppHandle) {
    let path = resolve_path(app);
    let path_text = path.to_string_lossy().into_owned();

    // T675: a pre-T648 plaintext store is converted to SQLCipher here, before
    // anything tries to open it with the key (which would refuse it). Every
    // outcome is logged; a refusal or a failure leaves the file alone and the
    // open below reports it exactly as before.
    report(&crate::db_migrate::prepare(&path), &path);

    let inner = Db::open(&path_text)
        .and_then(|db| {
            db.apply_schema()?;
            Ok(db)
        })
        .map_err(|error| error.to_string());

    match &inner {
        Ok(db) => match db.schema_version() {
            Ok(version) => match db.cipher_version() {
                Ok(cipher) => eprintln!(
                    "[nini-desktop] client-data db {} (schema v{version}, SQLCipher {cipher})",
                    path.display()
                ),
                Err(error) => eprintln!(
                    "[nini-desktop] client-data db {} (schema v{version}, cipher unreadable: {error})",
                    path.display()
                ),
            },
            Err(error) => eprintln!(
                "[nini-desktop] client-data db {} (schema version unreadable: {error})",
                path.display()
            ),
        },
        Err(error) => eprintln!(
            "[nini-desktop] client-data db unavailable at {}: {error} (db_* commands will fail)",
            path.display()
        ),
    }

    app.manage(DbState { db: inner, path });
}

/// Log what [`crate::db_migrate::prepare`] decided (T675).
///
/// The success line is the one operators grep for:
/// `client-data migrated: sessions=N messages=M parts=P → encrypted (schema v5)`.
/// Every other outcome says why the file was left alone, so a support log is
/// enough to tell "old plaintext store" from "different key" from "no store".
fn report(outcome: &crate::db_migrate::Outcome, path: &Path) {
    for line in migration_log(outcome, path) {
        eprintln!("{line}");
    }
}

/// The lines [`report`] prints. Split out so the wording is unit-tested — a
/// success line nobody can grep for is not a log.
fn migration_log(outcome: &crate::db_migrate::Outcome, path: &Path) -> Vec<String> {
    use crate::db_migrate::Outcome;
    match outcome {
        Outcome::NotPlaintext => Vec::new(),
        Outcome::Migrated {
            backup, counts, ..
        } => vec![
            format!(
                "[nini-desktop] client-data migrated: sessions={} messages={} parts={} \
                 → encrypted (schema v{})",
                counts.sessions,
                counts.messages,
                counts.parts,
                nini_client_db::SCHEMA_VERSION,
            ),
            format!(
                "[nini-desktop] client-data plaintext backup kept at {}",
                backup.display()
            ),
        ],
        Outcome::EmptySchemaMoved { backup } => vec![format!(
            "[nini-desktop] client-data: {} has no schema; kept as {} and starting a fresh \
             encrypted store",
            path.display(),
            backup.display()
        )],
        Outcome::Conflict { backup } => vec![format!(
            "[nini-desktop] client-data: detected two data sets (encrypted store + plaintext \
             backup {}), skipping migration; using the encrypted store",
            backup.display()
        )],
        Outcome::Refused { reason } => vec![format!(
            "[nini-desktop] client-data migration skipped: {reason} ({} left untouched)",
            path.display()
        )],
        Outcome::Failed { reason } => vec![format!(
            "[nini-desktop] client-data migration failed: {reason} ({} left untouched)",
            path.display()
        )],
    }
}

fn resolve_path(app: &AppHandle) -> PathBuf {
    match app.path().app_data_dir() {
        Ok(dir) => dir.join(FILE_NAME),
        Err(error) => {
            eprintln!("[nini-desktop] app data dir unavailable ({error}); using temp dir");
            std::env::temp_dir().join(FILE_NAME)
        }
    }
}

/// Flatten the crate error for IPC: the JS side gets one readable string.
fn flatten(error: nini_client_db::Error) -> String {
    error.to_string()
}

/// Run one or more statements without parameters (DDL, `PRAGMA`, maintenance).
#[tauri::command(async)]
pub fn db_exec(sql: String, state: State<'_, DbState>) -> Result<(), String> {
    state.guard()?.exec(&sql).map_err(flatten)
}

/// Run one query and return every row as `{ column: value }`.
#[tauri::command(async)]
pub fn db_all(
    sql: String,
    params: Vec<Value>,
    state: State<'_, DbState>,
) -> Result<Vec<Value>, String> {
    let rows = state.guard()?.all(&sql, &params).map_err(flatten)?;
    Ok(rows.into_iter().map(Value::Object).collect())
}

/// Run one statement with parameters; returns the changed-row count.
#[tauri::command(async)]
pub fn db_run(sql: String, params: Vec<Value>, state: State<'_, DbState>) -> Result<u64, String> {
    state.guard()?.run(&sql, &params).map_err(flatten)
}

/// Run `stmts` in one transaction; returns the total changed-row count.
#[tauri::command(async)]
pub fn db_batch(stmts: Vec<Stmt>, state: State<'_, DbState>) -> Result<u64, String> {
    // Convert by reference so the JS payload is not copied a second time.
    let statements: Vec<(String, Vec<Value>)> = stmts
        .into_iter()
        .map(|stmt| (stmt.sql, stmt.params))
        .collect();
    state.guard()?.batch(&statements).map_err(flatten)
}

/// `PRAGMA user_version` of the store file: `nini_client_db::SCHEMA_VERSION`
/// (currently 4) once `apply_schema` has run, `0` on a fresh file.
///
/// The number is **not** written here on purpose — the crate derives it at build
/// time from `packages/nini-client-data/src/kernel/schema-version.ts` (the one
/// place it lives, shared with the TypeScript adapters), so this doc names the
/// constant instead of repeating a digit that can drift.
#[tauri::command(async)]
pub fn db_schema_version(state: State<'_, DbState>) -> Result<i64, String> {
    state.guard()?.schema_version().map_err(flatten)
}

/// `PRAGMA cipher_version` of the open store, e.g. `"4.20.0 community"`.
///
/// Exposed so the web layer can self-check at boot (T648): a blank value means
/// this build is not SQLCipher, and the local layer must not run over it. The
/// command is also how the UI learns *why* the store is unavailable — when the
/// open failed with `EncryptedStoreMismatch` (legacy plaintext file, or a
/// keychain item that changed), `guard()` returns that error here verbatim.
#[tauri::command(async)]
pub fn db_cipher(state: State<'_, DbState>) -> Result<String, String> {
    state.guard()?.cipher_version().map_err(flatten)
}

/// Where the database file is (diagnostics + unit tests; no command exposes it).
#[allow(dead_code)]
pub fn database_path(state: &DbState) -> &Path {
    &state.path
}

#[cfg(test)]
mod tests {
    use super::{database_path, Stmt};

    #[test]
    fn stmt_accepts_a_missing_params_field() {
        let stmt: Stmt = serde_json::from_str(r#"{"sql":"SELECT 1"}"#).unwrap();
        assert!(stmt.params.is_empty());
        let stmt: Stmt =
            serde_json::from_str(r#"{"sql":"SELECT ?1","params":[1]}"#).unwrap();
        assert_eq!(stmt.params.len(), 1);
    }

    #[test]
    fn wire_format_round_trips() {
        let stmt = Stmt {
            sql: "INSERT INTO meta (key, value) VALUES (?1, ?2)".to_string(),
            params: vec![serde_json::json!("k"), serde_json::json!("v")],
        };
        let text = serde_json::to_string(&stmt).unwrap();
        assert_eq!(
            text,
            r#"{"sql":"INSERT INTO meta (key, value) VALUES (?1, ?2)","params":["k","v"]}"#
        );
        let back: Stmt = serde_json::from_str(&text).unwrap();
        assert_eq!(back.sql, stmt.sql);
        assert_eq!(back.params, stmt.params);
    }

    #[test]
    fn database_path_is_the_state_path() {
        let state = super::DbState {
            db: Err("test".to_string()),
            path: std::path::PathBuf::from("/tmp/x/client-data.sqlite3"),
        };
        assert_eq!(database_path(&state).to_string_lossy(), "/tmp/x/client-data.sqlite3");
        assert!(state.guard().is_err());
    }

    /// T675: the success line is a contract with whoever reads a support log.
    #[test]
    fn the_migration_log_names_the_counts_and_the_schema_version() {
        use crate::db_migrate::{Counts, Outcome};

        let lines = super::migration_log(
            &Outcome::Migrated {
                backup: std::path::PathBuf::from("/tmp/client-data.sqlite3.plaintext-20261211-172342.bak"),
                counts: Counts {
                    sessions: 2,
                    messages: 3,
                    parts: 4,
                },
                source_version: 4,
            },
            std::path::Path::new("/tmp/client-data.sqlite3"),
        );
        assert_eq!(
            lines[0],
            "[nini-desktop] client-data migrated: sessions=2 messages=3 parts=4 → encrypted \
             (schema v5)"
        );
        assert!(lines[1].contains("plaintext backup kept at"));
        assert!(lines[1].ends_with(".bak"));

        let failure = super::migration_log(
            &Outcome::Failed {
                reason: "simulated".to_string(),
            },
            std::path::Path::new("/tmp/client-data.sqlite3"),
        );
        assert_eq!(failure.len(), 1);
        assert!(failure[0].contains("migration failed: simulated"));
        assert!(failure[0].contains("left untouched"));

        // Nothing to say about a store that was never ours to touch.
        assert!(super::migration_log(&Outcome::NotPlaintext, std::path::Path::new("/x")).is_empty());
    }
}
