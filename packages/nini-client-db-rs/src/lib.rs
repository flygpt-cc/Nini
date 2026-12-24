//! `nini-client-db` — the Rust **executor** for the client-data SQLite store.
//!
//! ## What this crate is (and is not)
//!
//! Per ADR 0049 the semantics of the client-data store live in TypeScript and
//! SQL stays "dumb": every derived column (`storage_key`, `host_id`,
//! `part_seq`, `identity_key`) is computed by the JS adapter and passed in as a
//! parameter. This crate therefore **only binds parameters and executes SQL**.
//! It implements no merge rules, derives no keys, and would stay correct if the
//! schema gained a column tomorrow.
//!
//! ```no_run
//! use nini_client_db::Db;
//! use serde_json::json;
//!
//! let db = Db::open_in_memory().unwrap();
//! db.apply_schema().unwrap();
//! db.run(
//!     "INSERT INTO meta (key, value) VALUES (?1, ?2)",
//!     &[json!("k"), json!("v")],
//! )
//! .unwrap();
//! let rows = db.all("SELECT key, value FROM meta", &[]).unwrap();
//! assert_eq!(rows[0]["key"], json!("k"));
//! ```
//!
//! ## Encryption (T648)
//!
//! The store is **SQLCipher**, not plaintext SQLite: `rusqlite` is built with
//! `bundled-sqlcipher-vendored-openssl`, every open runs
//! `PRAGMA key = "x'<64 hex>'"` with a raw 32-byte key, and
//! [`Db::cipher_version`] returning empty is an error — there is no plaintext
//! fallback anywhere in this crate.
//!
//! The key is a `cc.flygpt.nini.client-data` / `db-key` item in the OS keystore
//! (macOS Keychain, Windows Credential Manager, Linux Secret Service — see
//! `src/key.rs`); a platform without a keystore binding, or a keystore that is
//! unavailable, fails to open rather than silently writing an unencrypted file.
//! A pre-T648 plaintext database is **not** migrated or deleted here: opening
//! it with a key yields [`Error::EncryptedStoreMismatch`] and leaves the file
//! untouched, so the UI can ask the user.
//!
//! ## Schema
//!
//! [`SCHEMA_SQL`] is `include_str!` of the file `build.rs` copied out of
//! `packages/nini-client-data/src/infrastructure/sqlite/schema.sql` — the same
//! file the Node adapter reads. Never a copy, never edited here.
//!
//! ## Concurrency
//!
//! The crate is **synchronous** (no async runtime). A [`Db`] owns one
//! `rusqlite::Connection` behind a `Mutex`, which is what the Tauri layer wants:
//! commands are sync `#[tauri::command]` functions that Tauri runs on its own
//! worker pool, so a blocking call never touches the UI thread. If a future
//! consumer needs async, wrap the same `Db` in `tokio::task::spawn_blocking`
//! (or a dedicated writer thread + channels) rather than adding an async SQLite
//! driver — SQLite serialises writers anyway, so the async driver buys nothing.

// Windows Credential Manager is a Win32 C API. Every `unsafe` call lives in the
// small `#[allow(unsafe_code)]` module in `src/key.rs`; the rest of the crate
// stays safe (`forbid` could not be relaxed for that one target).
#![deny(unsafe_code)]
#![warn(missing_docs)]

mod b64;
mod error;
mod key;
mod value;

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

pub use error::{Error, Result};
pub use value::{from_sql, to_sql, to_sql_params, BLOB_TAG};

/// The shared schema, embedded at build time (see `build.rs`).
pub const SCHEMA_SQL: &str = include_str!(concat!(env!("OUT_DIR"), "/schema.sql"));

// `GENERATED_SCHEMA_VERSION` is written into `OUT_DIR` by `build.rs`, which
// parses `packages/nini-client-data/src/kernel/schema-version.ts` — the one
// place the number lives. There is no literal here to drift: if that file stops
// matching the expected shape, the build fails instead of guessing.
include!(concat!(env!("OUT_DIR"), "/schema_version.rs"));

/// `PRAGMA user_version` written by [`Db::apply_schema`] — the same number the
/// TypeScript adapters stamp, derived at build time (see `build.rs`).
pub const SCHEMA_VERSION: i64 = GENERATED_SCHEMA_VERSION;

/// One result row: column name → JSON value.
pub type Row = serde_json::Map<String, Value>;

/// One statement of a [`Db::batch`]: SQL text plus its positional parameters.
pub type Statement = (String, Vec<Value>);

/// A single synchronous SQLite connection with the store's pragmas applied.
pub struct Db {
    conn: Mutex<Connection>,
}

impl Db {
    /// Open (creating) the encrypted database at `path`, making parent
    /// directories and applying the store pragmas. Does **not** apply the schema
    /// — call [`Db::apply_schema`] once at startup.
    ///
    /// The key is the OS-keystore item owned by [`mod@key`]
    /// (`cc.flygpt.nini.client-data` / `db-key`: macOS Keychain, Windows
    /// Credential Manager, Linux Secret Service): created on first launch, read
    /// on every later one. When the keystore is missing/unavailable (or the
    /// target is unsupported) this returns [`Error::KeyUnavailable`] — it never
    /// falls back to plaintext.
    ///
    /// Fails with [`Error::EncryptedStoreMismatch`] when the file exists but is
    /// not decryptable with that key (a pre-T648 plaintext store, or a keychain
    /// item that was replaced). The file is **left exactly as it is**.
    pub fn open(path: &str) -> Result<Db> {
        let key_hex = key::load_or_create_key()?;
        Db::open_with_key(path, &key_hex)
    }

    /// Open (creating) the encrypted database at `path` with an **explicit** key.
    ///
    /// This is the injection point: tests, a migration tool, and a shell that
    /// already holds the key. Production desktop startup uses [`Db::open`].
    pub fn open_with_key(path: &str, key_hex: &str) -> Result<Db> {
        let key_hex = key::validate_hex_key(key_hex)?;
        if let Some(parent) = Path::new(path).parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        // Recorded before the file is opened: a SQLite file can only be non-empty
        // because something wrote a header, and that is exactly the case where a
        // failed read means "wrong key / plaintext" rather than "fresh file".
        let existing_bytes = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
        let conn = Connection::open(path)?;
        let db = Db {
            conn: Mutex::new(conn),
        };
        db.install_key(key_hex)?;
        db.verify_cipher()?;
        db.verify_readable(path, existing_bytes)?;
        db.apply_pragmas()?;
        Ok(db)
    }

    /// An in-memory database — tests, and a throwaway mirror while a real path
    /// is unavailable. Encrypted with a fresh random key (never plaintext, even
    /// in memory: a code path that only works unencrypted is a code path that
    /// will run unencrypted in production).
    pub fn open_in_memory() -> Result<Db> {
        let key_hex = key::random_hex_key()?;
        Db::open_in_memory_with_key(&key_hex)
    }

    /// In-memory database with an explicit key (tests that need two connections
    /// to the same key, or an exact key).
    pub fn open_in_memory_with_key(key_hex: &str) -> Result<Db> {
        let key_hex = key::validate_hex_key(key_hex)?;
        let conn = Connection::open_in_memory()?;
        let db = Db {
            conn: Mutex::new(conn),
        };
        db.install_key(key_hex)?;
        db.verify_cipher()?;
        db.verify_readable(":memory:", 0)?;
        // Pragmas are applied too (`journal_mode=WAL` is accepted and stays
        // `memory`, which is what SQLite reports for `:memory:`).
        db.apply_pragmas()?;
        Ok(db)
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn.lock().map_err(|_| Error::Poisoned)
    }

    /// `PRAGMA key` with the raw-key form (`x'<64 hex>'`), so SQLCipher uses the
    /// bytes directly instead of running a KDF over a passphrase.
    ///
    /// A `PRAGMA` cannot be parameterised, hence the [`key::validate_hex_key`]
    /// shape check before the string is built.
    fn install_key(&self, key_hex: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute_batch(&format!("PRAGMA key = \"x'{key_hex}'\";"))?;
        Ok(())
    }

    /// Prove the linked SQLite really is SQLCipher.
    ///
    /// `PRAGMA cipher_version` returns zero rows on a plain SQLite build, and an
    /// empty/blank string on a broken one. Either way the store must not open:
    /// a "successful" open of a plaintext file is the exact failure T648 exists
    /// to prevent.
    fn verify_cipher(&self) -> Result<()> {
        let conn = self.lock()?;
        let version: Option<String> = conn
            .query_row("PRAGMA cipher_version", [], |row| row.get(0))
            .optional()?;
        match version {
            Some(text) if !text.trim().is_empty() => Ok(()),
            _ => Err(Error::CipherUnavailable),
        }
    }

    /// Force the first real read: setting a key does not touch the file header,
    /// so this is what tells a fresh database apart from a file the key cannot
    /// decrypt (`SQLITE_NOTADB`, primary code 26).
    ///
    /// Only a **non-empty** file can be reported as [`Error::EncryptedStoreMismatch`];
    /// on a fresh file the same SQLite error is the real error and is returned.
    fn verify_readable(&self, path: &str, existing_bytes: u64) -> Result<()> {
        let conn = self.lock()?;
        match conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0)) {
            Ok(_) => Ok(()),
            Err(error) if existing_bytes > 0 && is_not_a_database(&error) => {
                Err(Error::EncryptedStoreMismatch {
                    path: path.to_string(),
                    detail: error.to_string(),
                })
            }
            Err(error) => Err(error.into()),
        }
    }

    /// The SQLCipher library version this build linked (e.g. `"4.20.0 community"`).
    ///
    /// Exposed through the desktop `db_cipher` command so the web layer can
    /// self-check at boot; empty means "not SQLCipher", which `Db::open*` already
    /// refuses — this is for the *already open* store and for diagnostics.
    pub fn cipher_version(&self) -> Result<String> {
        let conn = self.lock()?;
        let version: Option<String> = conn
            .query_row("PRAGMA cipher_version", [], |row| row.get(0))
            .optional()?;
        match version {
            Some(text) if !text.trim().is_empty() => Ok(text),
            _ => Err(Error::CipherUnavailable),
        }
    }

    /// Apply the connection pragmas.
    ///
    /// **These are the desktop executor's policy, not part of the schema.**
    /// `schema.sql` deliberately contains no `PRAGMA` statement: the browser
    /// VFS (`opfs-sahpool`) cannot do WAL, so a pragma in the shared artefact
    /// would be a platform branch in the one file every platform reads. Each
    /// executor owns its own settings — this one is a file-backed desktop store,
    /// where WAL is the right call. WASM / React Native will differ, and that is
    /// fine.
    ///
    /// `journal_mode = WAL` is a no-op that reports `memory` on `:memory:`
    /// databases; every other pragma is advisory there.
    fn apply_pragmas(&self) -> Result<()> {
        let conn = self.lock()?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;\
             PRAGMA synchronous = NORMAL;\
             PRAGMA busy_timeout = 5000;\
             PRAGMA foreign_keys = ON;",
        )?;
        Ok(())
    }

    /// Create every table/index of the shared schema and stamp
    /// `PRAGMA user_version = ` [`SCHEMA_VERSION`] (derived from the TypeScript
    /// constant at build time).
    ///
    /// Idempotent twice over: the schema file only uses `CREATE TABLE IF NOT
    /// EXISTS` / `CREATE INDEX IF NOT EXISTS`, and a database already at
    /// [`SCHEMA_VERSION`] is skipped entirely. The cheap version check comes
    /// first so a normal launch does not pay for 40 DDL statements.
    ///
    /// A database at an **older non-zero** version is rejected with
    /// [`Error::MigrationRequired`]: the v2→v3 rebuild drops and recreates 17
    /// tables, which is the JS adapter's job. `IF NOT EXISTS` would leave the v2
    /// layout in place while we stamped the current version — a silent
    /// data-shape mismatch.
    pub fn apply_schema(&self) -> Result<()> {
        let conn = self.lock()?;
        self.apply_schema_locked(&conn)
    }

    fn apply_schema_locked(&self, conn: &Connection) -> Result<()> {
        let current: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if current >= SCHEMA_VERSION {
            return Ok(());
        }
        if current > 0 {
            return Err(Error::MigrationRequired {
                found: current,
                expected: SCHEMA_VERSION,
            });
        }
        conn.execute_batch(SCHEMA_SQL)?;
        // `execute_batch` cannot bind parameters, and a PRAGMA cannot be bound
        // anyway; SCHEMA_VERSION is a compile-time constant integer.
        conn.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION};"))?;
        Ok(())
    }

    /// Current `PRAGMA user_version` (0 on a fresh file).
    pub fn schema_version(&self) -> Result<i64> {
        let conn = self.lock()?;
        Ok(conn.query_row("PRAGMA user_version", [], |row| row.get(0))?)
    }

    /// Run one or more statements with no parameters (`execute_batch`): the
    /// migration / DDL escape hatch. Returns `()` because SQLite gives no
    /// per-statement change count here.
    pub fn exec(&self, sql: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute_batch(sql)?;
        Ok(())
    }

    /// Run one query and return every row as `column → JSON`.
    ///
    /// Duplicate column names (`SELECT a.id, b.id`) collapse to the last value —
    /// callers must alias, exactly as with any map-shaped row.
    pub fn all(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>> {
        let sql_params = to_sql_params(params)?;
        let conn = self.lock()?;
        let mut statement = conn.prepare(sql)?;
        let columns: Vec<String> = statement
            .column_names()
            .into_iter()
            .map(str::to_string)
            .collect();
        let mut rows = statement.query(rusqlite::params_from_iter(sql_params))?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let mut map = Row::with_capacity(columns.len());
            for (index, name) in columns.iter().enumerate() {
                map.insert(name.clone(), from_sql(row.get_ref(index)?));
            }
            out.push(map);
        }
        Ok(out)
    }

    /// Execute one statement with parameters; returns the number of changed
    /// rows (`sqlite3_changes`), as `0` for a statement that changes nothing.
    pub fn run(&self, sql: &str, params: &[Value]) -> Result<u64> {
        let sql_params = to_sql_params(params)?;
        let conn = self.lock()?;
        let mut statement = conn.prepare(sql)?;
        let changed = statement.execute(rusqlite::params_from_iter(sql_params))?;
        Ok(changed as u64)
    }

    /// Execute `(sql, params)` pairs in **one transaction**, in order; returns
    /// the total number of changed rows. Any error rolls the whole batch back.
    ///
    /// This is the write path a mirror replay uses: one fsync per batch instead
    /// of one per row.
    pub fn batch(&self, statements: &[Statement]) -> Result<u64> {
        let mut conn = self.lock()?;
        // Parameters are converted up front: a bad parameter aborts before the
        // transaction opens (no half-applied batch).
        let prepared: Vec<(&str, Vec<rusqlite::types::Value>)> = statements
            .iter()
            .map(|(sql, params)| Ok((sql.as_str(), to_sql_params(params)?)))
            .collect::<Result<_>>()?;
        let tx = conn.transaction()?;
        let mut changed = 0u64;
        for (sql, params) in &prepared {
            // `prepare_cached` keeps the compiled statement for a repeated SQL
            // string: a 500-row insert batch compiles its SQL once.
            let mut statement = tx.prepare_cached(sql)?;
            changed += statement.execute(rusqlite::params_from_iter(params.iter()))? as u64;
        }
        tx.commit()?;
        Ok(changed)
    }
}

/// `SQLITE_NOTADB` (primary code 26): SQLCipher's answer for a file the key does
/// not decrypt, and SQLite's for a file that is not a database at all.
fn is_not_a_database(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(code, _) if code.code == rusqlite::ErrorCode::NotADatabase
    )
}

#[cfg(test)]
mod tests {
    use super::{Db, SCHEMA_SQL, SCHEMA_VERSION};
    use serde_json::json;

    #[test]
    fn embedded_schema_is_the_shared_file() {
        // Included straight from the authoritative path (not from `OUT_DIR`) so
        // this compares the *shipped* bytes against the TypeScript-owned file.
        // This is the anchor that makes every table count below derived, not
        // asserted from memory: `SCHEMA_SQL` cannot be anything but this file.
        const SHARED_SCHEMA: &str =
            include_str!("../../nini-client-data/src/infrastructure/sqlite/schema.sql");
        assert_eq!(
            SCHEMA_SQL, SHARED_SCHEMA,
            "the embedded schema must be byte-identical to the shared file"
        );

        // A floor, not the source of truth: it catches a truncated/emptied file.
        // The real count is whatever the file declares — see tests/schema.rs,
        // which derives the table names from `SCHEMA_SQL` and compares them with
        // `sqlite_master` as a set.
        let declared = SCHEMA_SQL.matches("CREATE TABLE").count();
        assert!(
            declared >= 26,
            "shared schema declares only {declared} tables; expected at least 26 \
             (the search tables were added in v4 — a smaller number means the \
             embedded copy lost tables)"
        );
        for table in ["parts", "search_docs", "hosts"] {
            assert!(
                SCHEMA_SQL.contains(&format!("CREATE TABLE IF NOT EXISTS {table}")),
                "shared schema is missing the key table `{table}`"
            );
        }
    }

    #[test]
    fn version_is_stamped_and_schema_is_idempotent() {
        let db = Db::open_in_memory().unwrap();
        assert_eq!(db.schema_version().unwrap(), 0);
        db.apply_schema().unwrap();
        assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
        // Second call: version gate.
        db.apply_schema().unwrap();
        // And the DDL itself is idempotent, independent of the gate.
        db.exec(SCHEMA_SQL).unwrap();
        db.exec(SCHEMA_SQL).unwrap();
        assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
    }

    #[test]
    fn run_all_batch_round_trip() {
        let db = Db::open_in_memory().unwrap();
        db.apply_schema().unwrap();
        let changed = db
            .run(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)",
                &[json!("k"), json!("v")],
            )
            .unwrap();
        assert_eq!(changed, 1);
        let rows = db.all("SELECT key, value FROM meta", &[]).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["key"], json!("k"));

        let total = db
            .batch(&[
                ("INSERT INTO meta (key, value) VALUES (?1, ?2)".to_string(), vec![json!("a"), json!("1")]),
                ("INSERT INTO meta (key, value) VALUES (?1, ?2)".to_string(), vec![json!("b"), json!("2")]),
            ])
            .unwrap();
        assert_eq!(total, 2);
    }

    #[test]
    fn older_non_zero_version_is_refused_not_silently_stamped() {
        let db = Db::open_in_memory().unwrap();
        db.exec("PRAGMA user_version = 2;").unwrap();
        let error = db.apply_schema().unwrap_err();
        println!("apply_schema on a v2 file → {error}");
        assert!(matches!(
            error,
            super::Error::MigrationRequired {
                found: 2,
                expected: SCHEMA_VERSION
            }
        ));
        // Still 2: the JS adapter must run the rebuild before this crate touches it.
        assert_eq!(db.schema_version().unwrap(), 2);
    }

    #[test]
    fn batch_rolls_back_on_error() {
        let db = Db::open_in_memory().unwrap();
        db.apply_schema().unwrap();
        let error = db.batch(&[
            (
                "INSERT INTO meta (key, value) VALUES (?1, ?2)".to_string(),
                vec![json!("x"), json!("1")],
            ),
            ("INSERT INTO nope (key) VALUES (?1)".to_string(), vec![json!("y")]),
        ]);
        assert!(error.is_err());
        let rows = db.all("SELECT key FROM meta", &[]).unwrap();
        assert!(rows.is_empty(), "the first insert must have rolled back");
    }
}
