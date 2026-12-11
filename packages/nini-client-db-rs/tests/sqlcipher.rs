//! T648 — the client-data store is encrypted, and stays that way.
//!
//! Three facts, each one a way a future change could quietly turn the store back
//! into plaintext:
//!
//!   1. a file written with a key **cannot be read without it** (a plain SQLite
//!      open fails), so "it is encrypted" is measured, not asserted;
//!   2. a **wrong** key is refused with [`nini_client_db::Error::EncryptedStoreMismatch`]
//!      and the file is left byte-for-byte where it was (no delete, no rewrite);
//!   3. the **right** key reads and writes, and `cipher_version()` is non-empty
//!      (SQLCipher is actually linked, not a plaintext `bundled` build with a
//!      `PRAGMA key` that silently no-ops).
//!
//! Plus the migration case: a **pre-T648 plaintext store** produces the same
//! mismatch error and is *not* deleted — the user decides, not startup code.
//!
//! No test touches the real Keychain: every case injects its key through
//! `Db::open_with_key`, which is exactly why that constructor exists.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use nini_client_db::{Db, Error};
use rusqlite::Connection;
use serde_json::json;

/// 32 bytes, hex. Any 64 hex characters are a valid raw key; these two are
/// obviously different so a mixed-up variable cannot pass.
const KEY_A: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const KEY_B: &str = "2222222222222222222222222222222222222222222222222222222222222222";

/// A temp database path that removes the file (and WAL sidecars) on drop.
struct TempDb {
    path: PathBuf,
}

impl TempDb {
    fn new(tag: &str) -> TempDb {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let stamp = NEXT.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "nini-sqlcipher-{}-{tag}-{nanos}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        TempDb {
            path: dir.join("client-data.sqlite3"),
        }
    }

    fn as_str(&self) -> &str {
        self.path.to_str().expect("temp path is utf-8")
    }

    fn cleanup(&self) {
        for suffix in ["", "-wal", "-shm"] {
            let mut candidate = self.path.clone().into_os_string();
            candidate.push(suffix);
            let _ = std::fs::remove_file(PathBuf::from(candidate));
        }
        if let Some(dir) = self.path.parent() {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        self.cleanup();
    }
}

/// A store written with `key`, holding one row, then closed.
fn seeded(path: &str, key: &str) {
    let db = Db::open_with_key(path, key).expect("open with key");
    db.apply_schema().expect("apply schema");
    db.run(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)",
        &[json!("k"), json!("v")],
    )
    .expect("insert");
}

#[test]
fn a_file_written_with_a_key_cannot_be_read_without_it() {
    let temp = TempDb::new("no-key");
    seeded(temp.as_str(), KEY_A);

    // A plain connection: no `PRAGMA key`, i.e. exactly what a pre-T648 build or
    // any other SQLite tool does. The header is encrypted, so the first read is
    // "file is not a database" rather than rows.
    let plain = Connection::open(temp.as_str()).expect("open the file");
    let result = plain.query_row("SELECT count(*) FROM sqlite_master", [], |row| {
        row.get::<_, i64>(0)
    });
    let error = result.expect_err("an encrypted file must not be readable without the key");
    println!("no-key read → {error}");
    assert!(
        error.to_string().to_lowercase().contains("not a database")
            || error.to_string().to_lowercase().contains("encrypted"),
        "unexpected error: {error}"
    );
}

#[test]
fn a_wrong_key_is_a_mismatch_and_leaves_the_file_alone() {
    let temp = TempDb::new("wrong-key");
    seeded(temp.as_str(), KEY_A);
    let before = std::fs::metadata(&temp.path).expect("metadata").len();
    assert!(before > 0, "the seed must have written the file");

    let error = match Db::open_with_key(temp.as_str(), KEY_B) {
        Ok(_) => panic!("wrong key must not open the file"),
        Err(error) => error,
    };
    println!("wrong key → {error}");
    assert!(
        matches!(error, Error::EncryptedStoreMismatch { .. }),
        "expected EncryptedStoreMismatch, got {error:?}"
    );

    // Untouched: same size, and the original key still reads the same row.
    let after = std::fs::metadata(&temp.path).expect("metadata").len();
    assert_eq!(before, after, "the failed open must not rewrite the file");
    let db = Db::open_with_key(temp.as_str(), KEY_A).expect("original key still works");
    let rows = db.all("SELECT value FROM meta WHERE key = ?1", &[json!("k")]).unwrap();
    assert_eq!(rows.len(), 1);
}

#[test]
fn the_right_key_reads_writes_and_reports_a_real_sqlcipher_build() {
    let temp = TempDb::new("right-key");
    let db = Db::open_with_key(temp.as_str(), KEY_A).expect("open with key");
    db.apply_schema().expect("apply schema");

    let cipher = db.cipher_version().expect("cipher_version must be present");
    println!("cipher_version → {cipher}");
    assert!(!cipher.trim().is_empty(), "cipher_version must not be blank");

    db.run(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)",
        &[json!("hello"), json!("世界")],
    )
    .expect("insert");
    let rows = db
        .all("SELECT value FROM meta WHERE key = ?1", &[json!("hello")])
        .expect("select");
    assert_eq!(rows[0]["value"], json!("世界"));

    // At rest: the first 16 bytes are SQLCipher's encrypted header, never the
    // plaintext magic — this is the whole point of T648, measured on the file.
    let header = std::fs::read(&temp.path).expect("read header");
    assert!(header.len() >= 16, "the database file must have been written");
    assert_ne!(
        &header[..16],
        b"SQLite format 3\0",
        "the client-data database is still plaintext SQLite"
    );
    drop(db);

    // Reopen with the same key: the data is still there, still encrypted.
    let again = Db::open_with_key(temp.as_str(), KEY_A).expect("reopen");
    assert_eq!(again.schema_version().unwrap(), nini_client_db::SCHEMA_VERSION);
    let rows = again.all("SELECT value FROM meta", &[]).unwrap();
    assert_eq!(rows.len(), 1);
    assert!(!again.cipher_version().unwrap().trim().is_empty());
}

#[test]
fn a_legacy_plaintext_store_is_reported_and_not_deleted() {
    let temp = TempDb::new("legacy");
    // A pre-T648 store: plain SQLite, no key.
    {
        let plain = Connection::open(temp.as_str()).expect("create plaintext file");
        plain
            .execute_batch("CREATE TABLE legacy (id INTEGER PRIMARY KEY, body TEXT);")
            .expect("plaintext schema");
        plain
            .execute("INSERT INTO legacy (body) VALUES ('from before T648')", [])
            .expect("plaintext row");
    }

    let error = match Db::open_with_key(temp.as_str(), KEY_A) {
        Ok(_) => panic!("a plaintext store must not open with a key"),
        Err(error) => error,
    };
    println!("legacy plaintext → {error}");
    assert!(matches!(error, Error::EncryptedStoreMismatch { .. }));

    // Still there, still readable as plaintext: automatic migration is a later
    // card, and a startup path must never destroy the user's only copy.
    assert!(temp.path.exists(), "the legacy file must not be deleted");
    let plain = Connection::open(temp.as_str()).expect("legacy file still opens");
    let body: String = plain
        .query_row("SELECT body FROM legacy", [], |row| row.get(0))
        .expect("legacy row still there");
    assert_eq!(body, "from before T648");
}

#[test]
fn malformed_keys_are_refused_before_any_sql() {
    let temp = TempDb::new("bad-key");
    for bad in ["", "abc", &"zz".repeat(32)] {
        let error = match Db::open_with_key(temp.as_str(), bad) {
            Ok(_) => panic!("{bad:?} must not open"),
            Err(error) => error,
        };
        assert!(
            matches!(error, Error::InvalidKey(_)),
            "{bad:?} → unexpected {error:?}"
        );
    }
    assert!(
        !temp.path.exists(),
        "a malformed key must not even create the file"
    );
}

#[test]
fn the_encrypted_build_still_has_fts5() {
    // T648 swaps the SQLite build; the storage layer probes `parts_fts` at open()
    // and degrades to `searchCapability: none` if FTS5 is missing, so a silent
    // loss of FTS5 would not fail anything loudly — this test makes it loud.
    let db = Db::open_in_memory().expect("open in memory");
    db.exec("CREATE VIRTUAL TABLE probe USING fts5(body);")
        .expect("the SQLCipher build must still compile FTS5 in");
}
