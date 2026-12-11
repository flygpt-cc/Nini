//! Automatic **plaintext → SQLCipher** migration of the client-data store (T675).
//!
//! ## Why this exists
//!
//! Before T648 the desktop store was a plaintext SQLite file. T648 made
//! `nini-client-db` SQLCipher-only and `Db::open` **refuses** a file it cannot
//! decrypt (`EncryptedStoreMismatch`) — correct (never guess, never overwrite),
//! but it left every upgraded desktop looking like its data was gone: the app
//! kept starting with an unavailable store. This module closes that gap without
//! asking the user anything: on the first launch after the upgrade the old file
//! is converted in place, and the user simply sees their sessions.
//!
//! ## What it will and will not touch
//!
//! Exactly one shape is migrated: **the file exists and its first sixteen bytes
//! are `SQLite format 3\0`** ([`PLAINTEXT_MAGIC`]). Anything else is left alone —
//! a store encrypted with a *different* key, a truncated or corrupt file, a
//! file that is not a database at all. Those keep T648's refusal semantics (the
//! app starts, `db_*` return the explicit error), because the alternative would
//! be silently overwriting data we cannot read.
//!
//! ## How the conversion runs
//!
//! The SQLCipher-documented path, no hand-written column mapping:
//!
//! ```sql
//! ATTACH DATABASE '<staging>/client-data.sqlite3' AS dst KEY "x'<keychain key>'";
//! SELECT sqlcipher_export('dst');
//! DETACH DATABASE dst;
//! ```
//!
//! Roles are swapped against the manual recipe because the key lives in the
//! keychain **inside** `nini-client-db` and is not re-exported: opening the
//! *destination* with [`Db::open`] (which loads the key itself) and attaching the
//! plaintext source with `KEY ''` (SQLCipher's "no encryption" marker) gets the
//! same `sqlcipher_export` copy without this crate ever holding the key or
//! falling back to plaintext. Everything in `sqlite_master` travels — tables,
//! indexes, the FTS5 virtual table and its shadow tables. `sqlcipher_export`
//! does **not** copy `PRAGMA user_version`, so the version is re-stamped here.
//!
//! ## WAL
//!
//! A pre-T648 store may have committed frames sitting in `client-data.sqlite3-wal`.
//! Opening/attaching the source reads them, which is why the counts compared
//! before and after the copy include WAL data. The `-wal`/`-shm` side files then
//! travel with the original into the backup name.
//!
//! ## Atomicity and idempotency
//!
//! 1. The whole copy is built in a **staging directory next to the store**
//!    (`./.client-data-migration-<stamp>/`) — same filesystem, so the final
//!    `rename` is atomic; `std::env::temp_dir()` would routinely be another
//!    device and a cross-device rename is a copy, not a swap.
//! 2. It is verified there (cipher, schema version, per-table row counts equal to
//!    the source) and only then marked `ready`.
//! 3. `rename(old → old.plaintext-<stamp>.bak)` then `rename(staging → old)`.
//!    The original is never deleted: it becomes the `.bak`, byte-for-byte.
//! 4. A crash between the two renames is repaired on the next launch by
//!    [`recover_interrupted`], which rolls the verified file forward.
//! 5. A second launch sees an encrypted store and does nothing; no second `.bak`
//!    is produced. If both an encrypted store and a plaintext `.bak` exist, the
//!    encrypted one wins and the log says so — the two are never merged.
//!
//! ## What is *not* migrated
//!
//! A store below schema v4 needs the **destructive** v2→v3 / v3→v4 rebuild
//! (`packages/nini-client-data/src/infrastructure/sqlite/migrate-v3-v4.sql`),
//! which is the JS adapter's job and cannot be done by an add-only `schema.sql`
//! pass. Such a file (and one from a *newer* build) is refused with a log line
//! and left untouched rather than half-converted.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use nini_client_db::{Db, SCHEMA_SQL, SCHEMA_VERSION};

use crate::db::FILE_NAME;

/// First sixteen bytes of every SQLite 3 database file.
pub const PLAINTEXT_MAGIC: [u8; 16] = *b"SQLite format 3\0";

/// Prefix of the staging directory created next to the store while a copy is
/// being built (and of the copy itself, should a crash leave one behind).
const STAGING_PREFIX: &str = ".client-data-migration-";

/// Infix of the never-deleted original: `client-data.sqlite3.plaintext-<stamp>.bak`.
const BACKUP_INFIX: &str = ".plaintext-";

/// File written into the staging directory once the copy has been verified.
/// Its presence is what lets [`recover_interrupted`] roll a half-finished swap
/// forward instead of trusting an unverified file.
const READY_MARKER: &str = "ready";

/// The three counts the migration log names. They are also the ones a user would
/// notice going missing, so they are compared before/after the copy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Counts {
    pub sessions: i64,
    pub messages: i64,
    pub parts: i64,
}

/// What [`prepare`] did. Returned (not just logged) so the tests can assert the
/// decision, and so `db::init` can decide whether to log anything further.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Not a plaintext SQLite file (or no file): nothing was read or written.
    NotPlaintext,
    /// A plaintext store was converted; `backup` is the untouched original.
    Migrated {
        backup: PathBuf,
        counts: Counts,
        source_version: i64,
    },
    /// The plaintext file had no schema at all: nothing to preserve, so it was
    /// moved aside (never deleted) and a fresh encrypted store will be created.
    EmptySchemaMoved { backup: PathBuf },
    /// An encrypted store and a plaintext backup both exist. They are not
    /// merged; the encrypted store is used as-is.
    Conflict { backup: PathBuf },
    /// Deliberately not migrated (version outside the supported range, corrupt
    /// file, keychain unavailable). The file was left exactly as it was.
    Refused { reason: String },
    /// A conversion was attempted and failed. The original file was left exactly
    /// as it was and the staging directory was removed.
    Failed { reason: String },
}

/// Open the encrypted destination. Production uses [`Db::open`] (keychain);
/// tests inject a fixed key so they never touch the real keychain item.
type OpenDestination<'a> = &'a dyn Fn(&Path) -> Result<Db, String>;

/// Copy the plaintext `source` into the already-open (empty, encrypted) `db`.
/// Injected so a test can make the copy fail at exactly the right moment.
type Export<'a> = &'a dyn Fn(&Db, &Path) -> Result<(), String>;

/// Migrate `path` (the client-data store) if — and only if — it is an old
/// plaintext SQLite file. Never fails the launch: every bad outcome is logged and
/// returned, and the caller carries on to open whatever is (or is not) there.
pub fn prepare(path: &Path) -> Outcome {
    prepare_with(
        path,
        &|destination| {
            Db::open(&destination.to_string_lossy()).map_err(|error| error.to_string())
        },
        &export_into,
    )
}

/// [`prepare`] with the two side effects injected.
fn prepare_with(path: &Path, open_destination: OpenDestination<'_>, export: Export<'_>) -> Outcome {
    recover_interrupted(path);

    if !path.exists() {
        return Outcome::NotPlaintext;
    }
    // Exactly one shape is migrated (see the module docs).
    if !is_plaintext(path) {
        if let Some(backup) = find_backup(path) {
            if file_len(path) > 0 {
                return Outcome::Conflict { backup };
            }
        }
        return Outcome::NotPlaintext;
    }

    let facts = match inspect_plaintext(path) {
        Ok(facts) => facts,
        Err(reason) => {
            return Outcome::Failed {
                reason: format!("cannot read the plaintext store: {reason}"),
            }
        }
    };
    if facts.tables.is_empty() {
        return move_aside_empty(path);
    }
    if facts.version > SCHEMA_VERSION {
        return Outcome::Refused {
            reason: format!(
                "store is schema v{} but this build speaks v{SCHEMA_VERSION}; refusing to \
                 downgrade",
                facts.version
            ),
        };
    }
    if facts.version < MIN_MIGRATABLE_VERSION {
        return Outcome::Refused {
            reason: format!(
                "store is schema v{}; converting it needs the offline v2→v3 / v3→v4 rebuild",
                facts.version
            ),
        };
    }

    convert(path, &facts, open_destination, export)
}

/// Oldest schema whose upgrade is additive (v4 → v5 only adds the two vector
/// tables). Anything below this needs the destructive rebuild — see module docs.
const MIN_MIGRATABLE_VERSION: i64 = 4;

/// Build the encrypted copy in staging, verify it, then swap it in.
fn convert(path: &Path, facts: &Facts, open_destination: OpenDestination<'_>, export: Export<'_>) -> Outcome {
    let stamp = timestamp();
    let staging = path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!("{STAGING_PREFIX}{stamp}"));
    // A stale directory under an identical name is impossible (the stamp has
    // second resolution and `recover_interrupted` already swept old ones), but a
    // `remove_dir_all` is cheap insurance against a leftover file.
    let _ = fs::remove_dir_all(&staging);
    if let Err(error) = fs::create_dir_all(&staging) {
        return Outcome::Failed {
            reason: format!("cannot create {}: {error}", staging.display()),
        };
    }

    let destination = staging.join(FILE_NAME);
    let built = build_copy(&destination, path, facts, open_destination, export);
    match built {
        Ok(()) => {}
        Err(reason) => {
            let _ = fs::remove_dir_all(&staging);
            return Outcome::Failed { reason };
        }
    }

    // Verified: mark it, then move the original aside and swap the copy in.
    if let Err(error) = fs::write(staging.join(READY_MARKER), b"1") {
        let _ = fs::remove_dir_all(&staging);
        return Outcome::Failed {
            reason: format!("cannot mark the staged copy as ready: {error}"),
        };
    }

    let backup = match unique_backup_path(path, &stamp) {
        Ok(backup) => backup,
        Err(reason) => {
            let _ = fs::remove_dir_all(&staging);
            return Outcome::Failed { reason };
        }
    };

    if let Err(error) = fs::rename(path, &backup) {
        let _ = fs::remove_dir_all(&staging);
        return Outcome::Failed {
            reason: format!(
                "cannot move the plaintext store to {}: {error}",
                backup.display()
            ),
        };
    }
    // The side files belong to the original; they must keep following it so the
    // backup stays a readable database.
    for suffix in ["-wal", "-shm"] {
        let from = side_file(path, suffix);
        if from.exists() {
            let to = side_file(&backup, suffix);
            let _ = fs::rename(&from, &to);
        }
    }

    if let Err(error) = fs::rename(&destination, path) {
        // Roll the original back so the next launch sees the same plaintext file
        // and can retry, instead of an empty directory.
        let _ = fs::rename(&backup, path);
        let _ = fs::remove_dir_all(&staging);
        return Outcome::Failed {
            reason: format!("cannot move the encrypted copy into place: {error}"),
        };
    }

    let _ = fs::remove_dir_all(&staging);
    Outcome::Migrated {
        backup,
        counts: facts.counts,
        source_version: facts.version,
    }
}

/// Create the encrypted copy at `destination` and prove it matches the source.
///
/// Two connections on purpose: `sqlcipher_export` leaves the exporting
/// connection's schema cache stale for the virtual table it just created
/// (`no such table: parts_fts` on the same connection, verified), so the
/// upgrade + verification run on a fresh handle — which is also what the app
/// will do.
fn build_copy(
    destination: &Path,
    source: &Path,
    facts: &Facts,
    open_destination: OpenDestination<'_>,
    export: Export<'_>,
) -> Result<(), String> {
    {
        let db = open_destination(destination)?;
        export(&db, source)?;
    }

    let db = open_destination(destination)?;
    // v4 → v5 is add-only (`kernel/schema-version.ts`): running the shared schema
    // again creates the two vector tables and touches no row. `stamp_version`
    // mirrors the TypeScript `stampVersion()`: `meta.schema_version` is the
    // runtime contract, `PRAGMA user_version` is what a bare shell reads.
    db.exec(SCHEMA_SQL).map_err(|error| {
        format!("cannot apply the v{SCHEMA_VERSION} schema to the copy: {error}")
    })?;
    stamp_version(&db)?;

    let after = counts_of(&db, "main")?;
    if after != facts.counts {
        return Err(format!(
            "row counts differ after the copy: source {} / copy {}",
            describe(facts.counts),
            describe(after)
        ));
    }
    for (table, expected) in &facts.rows {
        // `meta` is verified by content below: the additive upgrade writes the
        // `schema_version` stamp into it, so its row count is allowed to grow by
        // exactly that one row.
        if table == "meta" {
            continue;
        }
        let actual = row_count(&db, "main", table)?;
        if actual != *expected {
            return Err(format!(
                "table `{table}` has {actual} rows in the copy but {expected} in the source"
            ));
        }
    }
    verify_meta(&db, facts)?;
    let cipher = db
        .cipher_version()
        .map_err(|error| format!("the copy is not SQLCipher: {error}"))?;
    if cipher.trim().is_empty() {
        return Err("the copy reports an empty PRAGMA cipher_version".to_string());
    }
    let version = db.schema_version().map_err(|error| {
        format!("cannot read PRAGMA user_version of the copy: {error}")
    })?;
    if version != SCHEMA_VERSION {
        return Err(format!(
            "the copy is at schema v{version}, expected v{SCHEMA_VERSION}"
        ));
    }

    // Leave a single self-contained file behind: the destination was opened in
    // WAL mode (the executor's policy), so everything the copy wrote may still be
    // in `-wal`. `journal_mode = DELETE` folds the WAL back into the database and
    // removes it; the app re-enables WAL when it opens the file for real.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;")
        .map_err(|error| format!("cannot fold the copy's WAL back into the file: {error}"))?;
    let version = db.schema_version().unwrap_or(-1);
    drop(db);
    if version != SCHEMA_VERSION {
        return Err(format!("lost the schema stamp while closing the copy (v{version})"));
    }
    if side_file(destination, "-wal").exists() || side_file(destination, "-shm").exists() {
        return Err("the copy still has -wal/-shm side files; refusing to move it into place"
            .to_string());
    }
    Ok(())
}

/// The SQLCipher-documented copy: attach the plaintext source with an empty key
/// (its "no encryption" marker) and export it into the keyed main database.
fn export_into(db: &Db, source: &Path) -> Result<(), String> {
    let attach = format!(
        "ATTACH DATABASE {} AS src KEY '';",
        sql_string(&source.to_string_lossy())
    );
    db.exec(&attach)
        .map_err(|error| format!("cannot attach the plaintext store: {error}"))?;
    let exported = db.exec("SELECT sqlcipher_export('main', 'src');");
    // Detach first: the connection belongs to the caller and must not be left
    // holding a handle on the file we are about to rename.
    let detached = db.exec("DETACH DATABASE src;");
    exported.map_err(|error| format!("sqlcipher_export failed: {error}"))?;
    detached.map_err(|error| format!("cannot detach the plaintext store: {error}"))?;
    Ok(())
}

/// The copy must carry every `meta` key with the same value, except
/// `schema_version`, which the additive upgrade is allowed — and required — to
/// move to [`SCHEMA_VERSION`]. Compared by content rather than by row count so a
/// lost `data_epoch`/`search_capability` row cannot hide behind the new stamp.
fn verify_meta(db: &Db, facts: &Facts) -> Result<(), String> {
    let copy: Vec<(String, serde_json::Value)> = db
        .all("SELECT key, value FROM meta", &[])
        .map_err(|error| format!("reading the copy's meta: {error}"))?
        .into_iter()
        .filter_map(|row| {
            let key = row.get("key")?.as_str()?.to_string();
            Some((key, row.get("value").cloned().unwrap_or(serde_json::Value::Null)))
        })
        .collect();
    for (key, value) in &facts.meta {
        let found = copy.iter().find(|(name, _)| name == key);
        if key == "schema_version" {
            let number = found.and_then(|(_, value)| value.as_i64());
            if number != Some(SCHEMA_VERSION) {
                return Err(format!(
                    "the copy's meta.schema_version is {number:?}, expected {SCHEMA_VERSION}"
                ));
            }
            continue;
        }
        match found {
            Some((_, copy_value)) if copy_value == value => {}
            Some((_, copy_value)) => {
                return Err(format!(
                    "meta.{key} changed in the copy: {value} → {copy_value}"
                ))
            }
            None => return Err(format!("meta.{key} is missing from the copy")),
        }
    }
    // The only row the copy may add is the stamp itself.
    if copy.len() > facts.meta.len() + 1 {
        return Err(format!(
            "the copy's meta has {} rows, the source {} — more than the version stamp",
            copy.len(),
            facts.meta.len()
        ));
    }
    Ok(())
}

/// Mirror of `stampVersion()` in `sqlite/migrate.ts`.
fn stamp_version(db: &Db) -> Result<(), String> {    db.exec(&format!(
        "INSERT INTO meta (key, value) VALUES ('schema_version', {SCHEMA_VERSION}) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value; \
         PRAGMA user_version = {SCHEMA_VERSION};"
    ))
    .map_err(|error| format!("cannot stamp schema v{SCHEMA_VERSION} on the copy: {error}"))
}

// ----------------------------------------------------------------- inspection

/// What the plaintext store holds, read through a throwaway connection.
struct Facts {
    /// Effective schema version (`meta.schema_version`, else `user_version`, else
    /// the shape — the same precedence as `ensureSchema()`).
    version: i64,
    /// Every user table, with the row count of each. `tables.is_empty()` means
    /// there is no schema at all.
    rows: Vec<(String, i64)>,
    tables: Vec<String>,
    counts: Counts,
    /// `meta` contents, so the copy can be held to "same keys and values, except
    /// the `schema_version` stamp" instead of "same row count" (`meta` is the one
    /// table the additive v4 → v5 pass deliberately writes to).
    meta: Vec<(String, serde_json::Value)>,
}

/// Read version, table list and row counts without touching the file's bytes.
///
/// The probe database is in-memory and encrypted with a random key — the crate
/// never provides a plaintext connection — and the store is attached read/write
/// with `KEY ''` for this read only.
fn inspect_plaintext(source: &Path) -> Result<Facts, String> {
    let db = Db::open_in_memory().map_err(|error| format!("in-memory probe: {error}"))?;
    db.exec(&format!(
        "ATTACH DATABASE {} AS src KEY '';",
        sql_string(&source.to_string_lossy())
    ))
    .map_err(|error| format!("attach: {error}"))?;

    let tables = db
        .all(
            "SELECT name FROM src.sqlite_master \
             WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            &[],
        )
        .map_err(|error| format!("listing tables: {error}"))?
        .into_iter()
        .filter_map(|row| row.get("name").and_then(|value| value.as_str()).map(str::to_string))
        .collect::<Vec<String>>();

    let version = source_version(&db)?;
    let mut rows = Vec::with_capacity(tables.len());
    for table in &tables {
        rows.push((table.clone(), row_count(&db, "src", table)?));
    }
    let meta = if tables.iter().any(|table| table == "meta") {
        db.all("SELECT key, value FROM src.meta", &[])
            .map_err(|error| format!("reading meta rows: {error}"))?
            .into_iter()
            .filter_map(|row| {
                let key = row.get("key")?.as_str()?.to_string();
                Some((key, row.get("value").cloned().unwrap_or(serde_json::Value::Null)))
            })
            .collect()
    } else {
        Vec::new()
    };
    let counts = Counts {
        sessions: count_of(&rows, "sessions"),
        messages: count_of(&rows, "messages"),
        parts: count_of(&rows, "parts"),
    };
    let _ = db.exec("DETACH DATABASE src;");
    Ok(Facts {
        version,
        rows,
        tables,
        counts,
        meta,
    })
}

/// `meta.schema_version`, else `PRAGMA user_version`, else the shape of the DDL —
/// the precedence `ensureSchema()` uses, so an unstamped v3 file is not mistaken
/// for a fresh one.
fn source_version(db: &Db) -> Result<i64, String> {
    if table_exists(db, "src", "meta")? {
        if let Some(value) = db
            .all("SELECT value FROM src.meta WHERE key = 'schema_version'", &[])
            .map_err(|error| format!("reading meta.schema_version: {error}"))?
            .first()
            .and_then(|row| row.get("value"))
            .and_then(json_i64)
        {
            return Ok(value);
        }
    }
    let user_version = pragma_i64(db, "src.user_version")?.unwrap_or(0);
    if user_version > 0 {
        return Ok(user_version);
    }
    // Unstamped: recognise the old shapes the way `detectUnstampedVersion()` does.
    if !table_exists(db, "src", "sessions")? {
        return Ok(SCHEMA_VERSION);
    }
    let sessions = table_sql(db, "src", "sessions")?.unwrap_or_default();
    if !sessions.contains("storage_key") {
        return Ok(2);
    }
    if let Some(hosts) = table_sql(db, "src", "hosts")? {
        if !hosts.contains("slot") {
            return Ok(3);
        }
    }
    Ok(SCHEMA_VERSION)
}

// -------------------------------------------------------------------- swapping

/// A crash between `rename(old → .bak)` and `rename(staging → old)` leaves no
/// store and one verified copy in staging. Finish the job instead of letting the
/// app create an empty database over the top of it.
fn recover_interrupted(path: &Path) {
    let Some(parent) = path.parent() else {
        return;
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    let mut staging: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|entry| {
            entry.is_dir()
                && entry
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with(STAGING_PREFIX))
        })
        .collect();
    staging.sort();
    for directory in staging {
        let staged = directory.join(FILE_NAME);
        let ready = directory.join(READY_MARKER).exists();
        if ready && staged.exists() && !path.exists() && fs::rename(&staged, path).is_ok() {
            eprintln!(
                "[nini-desktop] client-data: finished an interrupted migration \
                 (rolled the verified copy into {})",
                path.display()
            );
        }
        let _ = fs::remove_dir_all(&directory);
    }
}

/// No schema means nothing to preserve: keep the file (as a `.bak`) and let the
/// normal open create a fresh encrypted store.
fn move_aside_empty(path: &Path) -> Outcome {
    let stamp = timestamp();
    let backup = match unique_backup_path(path, &stamp) {
        Ok(backup) => backup,
        Err(reason) => return Outcome::Failed { reason },
    };
    if let Err(error) = fs::rename(path, &backup) {
        return Outcome::Failed {
            reason: format!(
                "cannot move the empty plaintext store to {}: {error}",
                backup.display()
            ),
        };
    }
    for suffix in ["-wal", "-shm"] {
        let from = side_file(path, suffix);
        if from.exists() {
            let _ = fs::rename(&from, side_file(&backup, suffix));
        }
    }
    Outcome::EmptySchemaMoved { backup }
}

/// `client-data.sqlite3.plaintext-<stamp>.bak`, never colliding with an earlier
/// one (the original is never overwritten, let alone deleted).
fn unique_backup_path(path: &Path, stamp: &str) -> Result<PathBuf, String> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let base = format!("{FILE_NAME}{BACKUP_INFIX}{stamp}.bak");
    let mut candidate = parent.join(base);
    let mut attempt = 2;
    while candidate.exists() {
        candidate = parent.join(format!("{FILE_NAME}{BACKUP_INFIX}{stamp}-{attempt}.bak"));
        attempt += 1;
        if attempt > 100 {
            return Err("cannot find a free name for the plaintext backup".to_string());
        }
    }
    Ok(candidate)
}

/// The most recent plaintext backup next to `path`, if any.
fn find_backup(path: &Path) -> Option<PathBuf> {
    let parent = path.parent()?;
    let prefix = format!("{FILE_NAME}{BACKUP_INFIX}");
    fs::read_dir(parent)
        .ok()?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|entry| {
            entry
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".bak"))
        })
        .max()
}

// --------------------------------------------------------------------- helpers

fn is_plaintext(path: &Path) -> bool {
    let mut head = [0u8; 16];
    match fs::File::open(path).and_then(|mut file| file.read_exact(&mut head)) {
        Ok(()) => head == PLAINTEXT_MAGIC,
        Err(_) => false,
    }
}

fn file_len(path: &Path) -> u64 {
    fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

/// `client-data.sqlite3-wal`, SQLite's own naming (suffix appended to the file).
fn side_file(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// A SQL string literal: single quotes doubled.
fn sql_string(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// A SQL identifier: double quotes doubled.
fn sql_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn table_exists(db: &Db, schema: &str, table: &str) -> Result<bool, String> {
    let sql = format!(
        "SELECT count(*) AS n FROM {schema}.sqlite_master WHERE type = 'table' AND name = ?1"
    );
    let rows = db
        .all(&sql, &[serde_json::json!(table)])
        .map_err(|error| format!("checking for table `{table}`: {error}"))?;
    Ok(rows
        .first()
        .and_then(|row| row.get("n"))
        .and_then(json_i64)
        .unwrap_or(0)
        > 0)
}

fn table_sql(db: &Db, schema: &str, table: &str) -> Result<Option<String>, String> {
    let sql = format!("SELECT sql FROM {schema}.sqlite_master WHERE type = 'table' AND name = ?1");
    let rows = db
        .all(&sql, &[serde_json::json!(table)])
        .map_err(|error| format!("reading the DDL of `{table}`: {error}"))?;
    Ok(rows
        .first()
        .and_then(|row| row.get("sql"))
        .and_then(|value| value.as_str())
        .map(str::to_string))
}

fn row_count(db: &Db, schema: &str, table: &str) -> Result<i64, String> {
    let sql = format!("SELECT count(*) AS n FROM {schema}.{}", sql_ident(table));
    let rows = db
        .all(&sql, &[])
        .map_err(|error| format!("counting `{table}`: {error}"))?;
    Ok(rows
        .first()
        .and_then(|row| row.get("n"))
        .and_then(json_i64)
        .unwrap_or(0))
}

fn counts_of(db: &Db, schema: &str) -> Result<Counts, String> {
    Ok(Counts {
        sessions: row_count(db, schema, "sessions")?,
        messages: row_count(db, schema, "messages")?,
        parts: row_count(db, schema, "parts")?,
    })
}

fn count_of(rows: &[(String, i64)], table: &str) -> i64 {
    rows.iter()
        .find(|(name, _)| name == table)
        .map(|(_, count)| *count)
        .unwrap_or(0)
}

fn pragma_i64(db: &Db, pragma: &str) -> Result<Option<i64>, String> {
    let rows = db
        .all(&format!("PRAGMA {pragma}"), &[])
        .map_err(|error| format!("PRAGMA {pragma}: {error}"))?;
    Ok(rows
        .first()
        .and_then(|row| row.values().next())
        .and_then(json_i64))
}

fn json_i64(value: &serde_json::Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_f64().map(|number| number as i64))
        .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
}

fn describe(counts: Counts) -> String {
    format!(
        "sessions={} messages={} parts={}",
        counts.sessions, counts.messages, counts.parts
    )
}

/// `20261211-172342` — the shape of the backup names the field evidence uses.
fn timestamp() -> String {
    let iso = crate::workspace::iso_from_secs(crate::workspace::now_secs());
    let digits: String = iso.chars().filter(char::is_ascii_digit).collect();
    if digits.len() >= 14 {
        format!("{}-{}", &digits[..8], &digits[8..14])
    } else {
        format!("{}", crate::workspace::now_secs())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        is_plaintext, prepare_with, Counts, Outcome, BACKUP_INFIX, PLAINTEXT_MAGIC,
        STAGING_PREFIX,
    };
    use crate::db::FILE_NAME;
    use nini_client_db::{Db, SCHEMA_SQL, SCHEMA_VERSION};
    use rusqlite::Connection;
    use std::path::{Path, PathBuf};

    /// Fixed key so the tests never touch the real keychain item.
    fn key() -> String {
        "ab".repeat(32)
    }

    fn test_key() -> String {
        key()
    }

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nini-t675-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    fn open_copy(destination: &Path) -> Result<Db, String> {
        Db::open_with_key(&destination.to_string_lossy(), &test_key())
            .map_err(|error| error.to_string())
    }

    /// A plaintext store in the shape the pre-T648 build left behind: the v4
    /// schema (v5 is the same DDL minus the two vector tables — see
    /// `kernel/schema-version.ts`), stamped both ways, with rows.
    fn v4_plaintext(path: &Path, sessions: i64, messages: i64, parts: i64) {
        let conn = Connection::open(path).expect("open plaintext fixture");
        conn.execute_batch(SCHEMA_SQL).expect("v5 ddl");
        conn.execute_batch(
            "DROP TABLE part_vectors;\
             DROP TABLE session_vector;",
        )
        .expect("strip the v5 tables");
        // A real store also carries the FTS5 side table (`applyCapabilities()`
        // creates it), which is the one object type a naive table copy loses.
        // `sqlcipher_export` must carry it too, shadow tables and all.
        conn.execute_batch(
            "CREATE VIRTUAL TABLE IF NOT EXISTS parts_fts \
             USING fts5(text, content='', contentless_delete=1, tokenize='trigram');",
        )
        .expect("fts ddl");
        for index in 0..sessions {
            conn.execute(
                "INSERT INTO sessions (storage_key, host_id, id, updated_at, doc) \
                 VALUES (?1, 'host', ?2, '2026-12-11T00:00:00Z', '{}')",
                rusqlite::params![format!("host:s{index}"), format!("s{index}")],
            )
            .expect("insert session");
        }
        for index in 0..messages {
            conn.execute(
                "INSERT INTO messages (storage_key, host_id, id, session_id, created_at, seq, doc) \
                 VALUES (?1, 'host', ?2, 's0', '2026-12-11T00:00:00Z', ?3, '{}')",
                rusqlite::params![format!("host:m{index}"), format!("m{index}"), index],
            )
            .expect("insert message");
        }
        for index in 0..parts {
            conn.execute(
                "INSERT INTO parts (storage_key, host_id, host_slot, id, message_id, session_id, doc) \
                 VALUES (?1, 'host', -1, ?2, 'm0', 's0', '{}')",
                rusqlite::params![format!("host:p{index}"), format!("p{index}")],
            )
            .expect("insert part");
            conn.execute(
                "INSERT INTO parts_fts (rowid, text) VALUES (?1, ?2)",
                rusqlite::params![index + 1, format!("hello part {index}")],
            )
            .expect("index part");
        }
        conn.execute_batch(
            "INSERT INTO meta (key, value) VALUES ('schema_version', 4);\
             PRAGMA user_version = 4;",
        )
        .expect("stamp v4");
        conn.close().expect("close fixture");
    }

    fn backups(dir: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(dir)
            .expect("read dir")
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with(&format!("{FILE_NAME}{BACKUP_INFIX}")))
            })
            .collect()
    }

    fn staging_dirs(dir: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(dir)
            .expect("read dir")
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with(STAGING_PREFIX))
            })
            .collect()
    }

    fn counts(db: &Db) -> Counts {
        let count = |table: &str| -> i64 {
            db.all(&format!("SELECT count(*) AS n FROM {table}"), &[])
                .expect("count")
                .first()
                .and_then(|row| row.get("n"))
                .and_then(|value| value.as_i64())
                .expect("count value")
        };
        Counts {
            sessions: count("sessions"),
            messages: count("messages"),
            parts: count("parts"),
        }
    }

    #[test]
    fn a_v4_plaintext_store_is_converted_with_every_row_and_the_v5_tables() {
        let dir = scratch("convert");
        let store = dir.join(FILE_NAME);
        v4_plaintext(&store, 2, 3, 4);
        let original = std::fs::read(&store).expect("read original");

        let outcome = prepare_with(&store, &open_copy, &super::export_into);
        let expected = Counts {
            sessions: 2,
            messages: 3,
            parts: 4,
        };
        match &outcome {
            Outcome::Migrated {
                backup,
                counts,
                source_version,
            } => {
                assert_eq!(*counts, expected);
                assert_eq!(*source_version, 4);
                assert_eq!(
                    std::fs::read(backup).expect("read backup"),
                    original,
                    "the original must survive byte-for-byte as the .bak"
                );
            }
            other => panic!("expected a migration, got {other:?}"),
        }

        // The store itself is now an encrypted SQLite file.
        assert!(!is_plaintext(&store), "the store must no longer be plaintext");
        let head = std::fs::read(&store).expect("read store");
        assert_ne!(&head[..16], &PLAINTEXT_MAGIC);

        let db = open_copy(&store).expect("open the converted store");
        assert!(
            !db.cipher_version().expect("cipher version").trim().is_empty(),
            "the converted store must be SQLCipher"
        );
        assert_eq!(db.schema_version().expect("schema version"), SCHEMA_VERSION);
        assert_eq!(counts(&db), expected, "every row must have travelled");
        // The FTS5 index is derived but must survive the copy, or search would
        // silently return nothing until a full rebuild.
        let matched = db
            .all(
                "SELECT rowid FROM parts_fts WHERE parts_fts MATCH 'hello' ORDER BY rowid",
                &[],
            )
            .expect("the migrated FTS index must be searchable");
        assert_eq!(matched.len(), 4, "all four indexed parts must be found");
        // v4 → v5 is add-only: the two vector tables are the new part.
        for table in ["part_vectors", "session_vector"] {
            let found = db
                .all(
                    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    &[serde_json::json!(table)],
                )
                .expect("lookup");
            assert_eq!(
                found.first().and_then(|row| row.get("n")).and_then(|v| v.as_i64()),
                Some(1),
                "{table} must exist after the v4 → v5 upgrade"
            );
        }

        assert_eq!(backups(&dir).len(), 1, "exactly one .bak");
        assert!(staging_dirs(&dir).is_empty(), "no staging leftovers");
    }

    #[test]
    fn a_second_launch_does_not_migrate_again_and_makes_no_second_backup() {
        let dir = scratch("idempotent");
        let store = dir.join(FILE_NAME);
        v4_plaintext(&store, 1, 1, 1);
        assert!(matches!(
            prepare_with(&store, &open_copy, &super::export_into),
            Outcome::Migrated { .. }
        ));

        let after_first = std::fs::read(&store).expect("read store");
        let backup = backups(&dir);
        assert_eq!(backup.len(), 1);

        let second = prepare_with(&store, &open_copy, &super::export_into);
        match second {
            Outcome::Conflict { backup: seen } => assert_eq!(seen, backup[0]),
            other => panic!("second launch should report the two-data-sets state, got {other:?}"),
        }
        assert_eq!(backups(&dir).len(), 1, "no second backup");
        assert_eq!(
            std::fs::read(&store).expect("read store"),
            after_first,
            "the encrypted store must not be touched on the second launch"
        );
        let db = open_copy(&store).expect("open");
        assert_eq!(counts(&db).parts, 1);
    }

    #[test]
    fn a_store_encrypted_with_another_key_is_refused_and_left_untouched() {
        let dir = scratch("other-key");
        let store = dir.join(FILE_NAME);
        let other = "cd".repeat(32);
        {
            let db = Db::open_with_key(&store.to_string_lossy(), &other).expect("open with the other key");
            db.apply_schema().expect("schema");
            db.run(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)",
                &[serde_json::json!("k"), serde_json::json!("v")],
            )
            .expect("write");
        }
        let before = std::fs::read(&store).expect("read before");

        let outcome = prepare_with(&store, &open_copy, &super::export_into);
        assert_eq!(outcome, Outcome::NotPlaintext);
        assert_eq!(
            std::fs::read(&store).expect("read after"),
            before,
            "a store we cannot decrypt must not be rewritten"
        );
        assert!(backups(&dir).is_empty());
        assert!(staging_dirs(&dir).is_empty());
    }

    #[test]
    fn a_failed_export_leaves_the_original_and_no_half_built_copy() {
        let dir = scratch("export-fails");
        let store = dir.join(FILE_NAME);
        v4_plaintext(&store, 1, 0, 0);
        let before = std::fs::read(&store).expect("read before");

        let outcome = prepare_with(&store, &open_copy, &|_db: &Db, _source: &Path| {
            Err("simulated export failure".to_string())
        });
        match outcome {
            Outcome::Failed { reason } => assert!(reason.contains("simulated export failure")),
            other => panic!("expected a failure, got {other:?}"),
        }
        assert_eq!(
            std::fs::read(&store).expect("read after"),
            before,
            "the original store must be untouched"
        );
        assert!(backups(&dir).is_empty(), "no .bak for a failed migration");
        assert!(staging_dirs(&dir).is_empty(), "no half-built copy left behind");
    }

    #[test]
    fn a_plaintext_file_without_any_schema_is_kept_as_a_backup() {
        let dir = scratch("empty");
        let store = dir.join(FILE_NAME);
        {
            // Setting the version writes page 1, so the file really does carry the
            // SQLite header while having no tables at all.
            let conn = Connection::open(&store).expect("open");
            conn.execute_batch("PRAGMA user_version = 4;").expect("stamp");
            conn.close().expect("close");
        }
        assert!(is_plaintext(&store));

        match prepare_with(&store, &open_copy, &super::export_into) {
            Outcome::EmptySchemaMoved { backup } => {
                assert!(backup.exists(), "the empty file must be kept");
                assert!(!store.exists(), "the store path is freed for a fresh database");
            }
            other => panic!("expected the empty-schema path, got {other:?}"),
        }
        assert!(backups(&dir).len() == 1);
    }

    #[test]
    fn committed_wal_frames_are_migrated() {
        let dir = scratch("wal");
        let origin_dir = dir.join("origin");
        std::fs::create_dir_all(&origin_dir).expect("origin dir");
        let origin = origin_dir.join(FILE_NAME);

        // Build a plaintext store whose rows only exist in the WAL: checkpointing
        // is disabled and the three files are copied out while it is still live.
        {
            let conn = Connection::open(&origin).expect("open origin");
            conn.execute_batch(SCHEMA_SQL).expect("v5 ddl");
            conn.execute_batch(
                "DROP TABLE part_vectors;\
                 DROP TABLE session_vector;\
                 INSERT INTO meta (key, value) VALUES ('schema_version', 4);\
                 PRAGMA user_version = 4;\
                 PRAGMA journal_mode = WAL;\
                 PRAGMA wal_autocheckpoint = 0;",
            )
            .expect("prepare origin");
            for index in 0..3 {
                conn.execute(
                    "INSERT INTO parts (storage_key, host_id, host_slot, doc) \
                     VALUES (?1, 'host', -1, '{}')",
                    rusqlite::params![format!("host:p{index}")],
                )
                .expect("insert");
            }

            let store = dir.join(FILE_NAME);
            for suffix in ["", "-wal", "-shm"] {
                let from = format!("{}{suffix}", origin.display());
                let to = format!("{}{suffix}", store.display());
                std::fs::copy(&from, &to).unwrap_or_else(|error| {
                    panic!("copy {from} -> {to}: {error}")
                });
            }
            // The rows are in the WAL, not in the main file.
            let wal = format!("{}-wal", store.display());
            assert!(
                std::fs::metadata(&wal).expect("wal exists").len() > 0,
                "the fixture must keep its rows in the WAL"
            );

            let outcome = prepare_with(&store, &open_copy, &super::export_into);
            match outcome {
                Outcome::Migrated { counts, .. } => {
                    assert_eq!(counts.parts, 3, "WAL rows must be counted before the copy");
                }
                other => panic!("expected a migration, got {other:?}"),
            }
            let db = open_copy(&store).expect("open");
            assert_eq!(counts(&db).parts, 3, "WAL rows must reach the encrypted copy");
            conn.close().expect("close origin");
        }
    }

    #[test]
    fn an_interrupted_swap_is_finished_on_the_next_launch() {
        let dir = scratch("crash-window");
        let store = dir.join(FILE_NAME);
        v4_plaintext(&store, 1, 2, 3);
        assert!(matches!(
            prepare_with(&store, &open_copy, &super::export_into),
            Outcome::Migrated { .. }
        ));

        // Reproduce the only window where there is no store at `path`: the
        // original has already been renamed to `.bak`, the verified copy is still
        // in staging. A crash here must not make the app start empty.
        let staging = dir.join(format!("{STAGING_PREFIX}19990101-000000"));
        std::fs::create_dir_all(&staging).expect("staging");
        std::fs::rename(&store, staging.join(FILE_NAME)).expect("stage the copy");
        std::fs::write(staging.join("ready"), b"1").expect("ready marker");
        assert!(!store.exists());

        let outcome = prepare_with(&store, &open_copy, &super::export_into);
        assert!(
            matches!(outcome, Outcome::Conflict { .. }),
            "after rolling forward the store is encrypted (and the .bak still exists): {outcome:?}"
        );
        assert!(store.exists(), "the verified copy must be rolled into place");
        assert!(!is_plaintext(&store));
        assert!(staging_dirs(&dir).is_empty(), "the staging directory is cleaned up");
        assert_eq!(backups(&dir).len(), 1);
        let db = open_copy(&store).expect("open");
        assert_eq!(
            counts(&db),
            Counts {
                sessions: 1,
                messages: 2,
                parts: 3
            }
        );
    }

    #[test]
    fn a_corrupt_file_with_a_plaintext_header_is_refused() {
        let dir = scratch("corrupt");
        let store = dir.join(FILE_NAME);
        let mut bytes = PLAINTEXT_MAGIC.to_vec();
        bytes.extend(std::iter::repeat_n(7u8, 4096));
        std::fs::write(&store, &bytes).expect("write");

        match prepare_with(&store, &open_copy, &super::export_into) {
            Outcome::Failed { reason } => {
                assert!(reason.contains("plaintext store"), "reason: {reason}");
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
        assert_eq!(std::fs::read(&store).expect("read"), bytes);
        assert!(backups(&dir).is_empty());
        assert!(staging_dirs(&dir).is_empty());
    }

    /// Acceptance against a **real** pre-T648 store. Run with
    /// `NINI_T675_LEGACY_DB=<copy of the old client-data.sqlite3>`; the test copies
    /// its input into a scratch directory first, so the original is never touched.
    #[test]
    #[ignore = "acceptance: point NINI_T675_LEGACY_DB at a copy of the real legacy store"]
    fn acceptance_real_legacy_store() {
        let Ok(source) = std::env::var("NINI_T675_LEGACY_DB") else {
            panic!("set NINI_T675_LEGACY_DB to the file to migrate");
        };
        let source = PathBuf::from(source);
        let dir = scratch("acceptance");
        let store = dir.join(FILE_NAME);
        std::fs::copy(&source, &store).expect("copy the legacy store");
        for suffix in ["-wal", "-shm"] {
            let from = format!("{}{suffix}", source.display());
            if std::path::Path::new(&from).exists() {
                std::fs::copy(&from, format!("{}{suffix}", store.display())).expect("copy side file");
            }
        }

        let facts = super::inspect_plaintext(&store).expect("inspect the legacy store");
        println!(
            "source: schema v{} · sessions={} messages={} parts={} · {} tables · {} rows total",
            facts.version,
            facts.counts.sessions,
            facts.counts.messages,
            facts.counts.parts,
            facts.tables.len(),
            facts.rows.iter().map(|(_, count)| *count).sum::<i64>(),
        );

        match prepare_with(&store, &open_copy, &super::export_into) {
            Outcome::Migrated {
                counts: migrated,
                backup,
                source_version,
            } => {
                println!(
                    "migrated: schema v{source_version} → v{SCHEMA_VERSION} · \
                     sessions={} messages={} parts={} · backup {}",
                    migrated.sessions,
                    migrated.messages,
                    migrated.parts,
                    backup.display()
                );
                assert_eq!(migrated, facts.counts);
                let db = open_copy(&store).expect("open");
                assert_eq!(counts(&db), facts.counts, "row counts must match the source");
                println!(
                    "copy: sessions={} messages={} parts={} · schema v{} · cipher {:?}",
                    counts(&db).sessions,
                    counts(&db).messages,
                    counts(&db).parts,
                    db.schema_version().expect("schema version"),
                    db.cipher_version().expect("cipher"),
                );                for (table, expected) in &facts.rows {
                    if table == "meta" {
                        // The additive upgrade writes the version stamp here.
                        continue;
                    }
                    let actual = db
                        .all(
                            &format!("SELECT count(*) AS n FROM \"{table}\""),
                            &[],
                        )
                        .expect("count")
                        .first()
                        .and_then(|row| row.get("n"))
                        .and_then(|value| value.as_i64())
                        .unwrap_or(-1);
                    assert_eq!(actual, *expected, "table {table}");
                }
                assert_eq!(
                    db.all("SELECT value FROM meta WHERE key = 'schema_version'", &[])
                        .expect("meta")
                        .first()
                        .and_then(|row| row.get("value"))
                        .and_then(|value| value.as_i64()),
                    Some(SCHEMA_VERSION)
                );
                let head = std::fs::read(&store).expect("read store");
                println!("first 16 bytes of the new store: {:02x?}", &head[..16]);
                assert_ne!(&head[..16], &PLAINTEXT_MAGIC);
                println!("cipher: {:?}", db.cipher_version());
                println!("integrity: {:?}", db.all("PRAGMA integrity_check", &[]));
            }
            other => panic!("expected a migration, got {other:?}"),
        }
    }
}
