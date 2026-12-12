//! 1. Schema: table count **derived from `schema.sql` itself** (never a
//!    literal), index count == `CREATE INDEX` count in schema.sql, `apply_schema`
//!    is idempotent, `user_version == SCHEMA_VERSION`, and the embedded SQL is
//!    byte-identical to the shared file.
//!
//! Also pins the **ownership split** that the v3 schema settled on: the SQL file
//! contains no pragma, the executor owns the connection pragmas.
//!
//! `SCHEMA_VERSION` is derived at build time from
//! `packages/nini-client-data/src/kernel/schema-version.ts`; these tests compare
//! against the constant, never a hardcoded digit (that hardcoded 3 is exactly
//! how the Rust adapter drifted one version behind TypeScript).

mod support;

use nini_client_db::{Db, SCHEMA_SQL, SCHEMA_VERSION};
use std::path::PathBuf;

/// Fixed fixture key for file-backed cases: 32 bytes as 64 lowercase hex, the
/// same shape `tests/sqlcipher.rs` uses. Deliberately constant — "reopen the
/// same file" only means anything if both opens use the *same* key.
///
/// Why not `Db::open`? That constructor reads the key from the macOS Keychain
/// (`key::load_or_create_key()`). A CI runner has no persistent Keychain item,
/// so a second open in the same test would get a *different* key and fail with
/// `EncryptedStoreMismatch`; and on Windows `load_or_create_key()` returns
/// `KeyUnavailable` outright, so the test could never pass there at all. Tests
/// therefore inject the key through `Db::open_with_key` — the production
/// Keychain path is exercised by desktop startup, not by this crate's tests.
const TEST_KEY: &str = "3333333333333333333333333333333333333333333333333333333333333333";

/// The file `build.rs` reads. Read at **runtime** on purpose: if it changed
/// after the crate was built, this test reports it instead of hiding it.
fn shared_schema_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../nini-client-data/src/infrastructure/sqlite/schema.sql")
}

/// `CREATE INDEX` + `CREATE UNIQUE INDEX` *statement lines* in the embedded SQL.
///
/// Line-based, not substring-based: `schema.sql` documents the indexes it
/// deliberately does **not** have, and a prose comment containing
/// `CREATE UNIQUE INDEX …` must not be counted as one (it was, and that made
/// this assertion report 29 indexes for a database that has 28).
fn schema_index_statements(sql: &str) -> Vec<String> {
    sql.lines()
        .filter_map(|line| {
            let trimmed = line.trim_start();
            let rest = trimmed
                .strip_prefix("CREATE UNIQUE INDEX ")
                .or_else(|| trimmed.strip_prefix("CREATE INDEX "))?;
            let rest = rest.strip_prefix("IF NOT EXISTS ").unwrap_or(rest);
            Some(rest.split_whitespace().next().unwrap_or_default().to_string())
        })
        .collect()
}

/// The table names the shared file declares, in file order.
///
/// This is the "the count comes from schema.sql itself" judgement: the expected
/// table set is *parsed out of the authoritative artifact*, not written down in
/// this test. A schema that grows a table needs no test edit; one that loses a
/// table fails because `sqlite_master` and the file stop matching.
fn declared_tables(sql: &str) -> Vec<String> {
    const MARKER: &str = "CREATE TABLE IF NOT EXISTS ";
    sql.lines()
        .filter_map(|line| {
            let rest = line.trim_start().strip_prefix(MARKER)?;
            let name: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            Some(name)
        })
        .collect()
}

fn count_tables(db: &Db) -> i64 {
    db.all(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        &[],
    )
    .unwrap()[0]["n"]
        .as_i64()
        .unwrap()
}

fn pragma(db: &Db, sql: &str) -> serde_json::Value {
    db.all(sql, &[]).unwrap().remove(0).values().next().cloned().unwrap()
}

#[test]
fn embedded_schema_matches_the_shared_file() {
    let path = shared_schema_path();
    let on_disk = std::fs::read_to_string(&path).expect("read shared schema at runtime");
    println!(
        "schema.sql on disk: {} lines, {} bytes, {} CREATE TABLE, {} index statements",
        on_disk.lines().count(),
        on_disk.len(),
        declared_tables(&on_disk).len(),
        schema_index_statements(&on_disk).len()
    );
    println!(
        "schema.sql embedded : {} lines, {} bytes, {} CREATE TABLE, {} index statements",
        SCHEMA_SQL.lines().count(),
        SCHEMA_SQL.len(),
        declared_tables(SCHEMA_SQL).len(),
        schema_index_statements(SCHEMA_SQL).len()
    );
    assert_eq!(
        SCHEMA_SQL, on_disk,
        "embedded schema is stale: rebuild after editing {}",
        path.display()
    );
}

#[test]
fn tables_and_indexes_match_the_schema_file() {
    let db = support::fresh();

    let tables = count_tables(&db);
    let declared = declared_tables(SCHEMA_SQL);
    println!(
        "tables: {tables} (schema.sql declares {}: {:?})",
        declared.len(),
        declared
    );
    // The expected count is *parsed from schema.sql*. The only literal is a
    // floor so a truncated/emptied file cannot pass by matching an empty db.
    assert!(
        declared.len() >= 26,
        "schema.sql declares only {} tables; v4 has at least 26",
        declared.len()
    );
    assert_eq!(
        tables as usize,
        declared.len(),
        "database tables must be exactly the ones schema.sql declares"
    );

    // Set equality in both directions: no declared table missing, no extra table
    // in the database that the file does not own.
    let names: Vec<String> = db
        .all(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            &[],
        )
        .unwrap()
        .into_iter()
        .map(|row| row["name"].as_str().unwrap().to_string())
        .collect();
    for table in &declared {
        assert!(
            names.iter().any(|name| name == table),
            "declared table `{table}` is missing after apply_schema"
        );
    }
    for name in &names {
        assert!(
            declared.iter().any(|table| table == name),
            "table `{name}` exists in the database but is not declared in schema.sql"
        );
    }
    // Key tables the search contract depends on, asserted independently of count.
    for table in ["parts", "search_docs", "hosts"] {
        assert!(
            names.iter().any(|name| name == table),
            "missing key table {table}"
        );
    }
    println!("all {} declared table names present", declared.len());

    let index_names: Vec<String> = db
        .all(
            "SELECT name FROM sqlite_master \
             WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            &[],
        )
        .unwrap()
        .into_iter()
        .map(|row| row["name"].as_str().unwrap().to_string())
        .collect();
    let declared_indexes = schema_index_statements(SCHEMA_SQL);
    println!(
        "explicit indexes: {} (schema.sql declares {})",
        index_names.len(),
        declared_indexes.len()
    );
    // Set equality against the names the file declares: no drift in either
    // direction, and no literal count to move when an index is added/removed.
    for name in &declared_indexes {
        assert!(
            index_names.iter().any(|actual| actual == name),
            "index `{name}` declared in schema.sql is missing after apply_schema"
        );
    }
    for name in &index_names {
        assert!(
            declared_indexes.iter().any(|declared| declared == name),
            "index `{name}` exists in the database but is not declared in schema.sql"
        );
    }
}

#[test]
fn apply_schema_is_idempotent_and_stamps_the_schema_version() {
    let db = Db::open_in_memory().unwrap();
    assert_eq!(db.schema_version().unwrap(), 0, "fresh db is 0");

    db.apply_schema().unwrap();
    assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
    // `SCHEMA_VERSION` is generated from schema-version.ts by build.rs; the v4
    // search tables are the reason the Rust side must never be a version behind.
    assert!(declared_tables(SCHEMA_SQL).contains(&"search_docs".to_string()));

    let declared = declared_tables(SCHEMA_SQL).len() as i64;

    // Three calls: the second and third go through the user_version gate …
    db.apply_schema().unwrap();
    db.apply_schema().unwrap();
    assert_eq!(count_tables(&db), declared, "re-apply must not create duplicates");
    assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);

    // … and the DDL itself is idempotent too (`IF NOT EXISTS` everywhere), which
    // is what makes a re-apply safe even when `user_version` was lost.
    db.exec(SCHEMA_SQL).unwrap();
    db.exec(SCHEMA_SQL).unwrap();
    assert_eq!(count_tables(&db), declared);
    assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
    println!(
        "apply_schema x3 + raw DDL x2: still {declared} tables, user_version={SCHEMA_VERSION}"
    );
}

#[test]
fn schema_has_no_duplicate_or_missing_if_not_exists() {
    // The contract: every CREATE in the shared file is guarded, which is what
    // lets the Rust side re-apply the file without a migration framework.
    let creates: Vec<&str> = SCHEMA_SQL
        .lines()
        .filter(|line| line.trim_start().starts_with("CREATE "))
        .collect();
    let unguarded: Vec<&&str> = creates
        .iter()
        .filter(|line| !line.contains("IF NOT EXISTS"))
        .collect();
    println!("{} CREATE statements, {} unguarded", creates.len(), unguarded.len());
    assert!(unguarded.is_empty(), "unguarded DDL: {unguarded:?}");
}

#[test]
fn pragmas_belong_to_the_executor_not_to_the_schema_file() {
    // The v3 schema has no pragma at all (browser `opfs-sahpool` cannot do WAL).
    // If this ever comes back, `apply_schema` would start depending on the file
    // for behaviour it must own — so the absence is asserted, not assumed.
    let pragma_lines: Vec<&str> = SCHEMA_SQL
        .lines()
        .filter(|line| {
            let trimmed = line.trim_start().to_ascii_uppercase();
            trimmed.starts_with("PRAGMA")
        })
        .collect();
    println!(
        "schema.sql pragma statements: {} (expected 0)",
        pragma_lines.len()
    );
    assert!(
        pragma_lines.is_empty(),
        "schema.sql must not carry pragmas, found: {pragma_lines:?}"
    );

    // Behaviour is what matters: opening a file db + `apply_schema` alone must
    // produce a WAL file database, with no pragma coming from the schema. The
    // key is injected (see `TEST_KEY`) so this runs identically on every platform.
    let dir = std::env::temp_dir().join(format!("nini-pragma-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join("client-data.sqlite3");
    let path_text = path.to_str().unwrap().to_string();
    {
        let db = Db::open_with_key(&path_text, TEST_KEY).unwrap();
        db.apply_schema().unwrap();
        let journal = pragma(&db, "PRAGMA journal_mode");
        let synchronous = pragma(&db, "PRAGMA synchronous");
        let busy_timeout = pragma(&db, "PRAGMA busy_timeout");
        let foreign_keys = pragma(&db, "PRAGMA foreign_keys");
        println!(
            "file db: journal_mode={journal} synchronous={synchronous} \
             busy_timeout={busy_timeout} foreign_keys={foreign_keys}"
        );
        assert_eq!(journal, serde_json::json!("wal"), "file db must be WAL");
        assert_eq!(synchronous, serde_json::json!(1), "synchronous=NORMAL is 1");
        assert_eq!(busy_timeout, serde_json::json!(5000));
        assert_eq!(foreign_keys, serde_json::json!(1));
    }

    // `:memory:` cannot use WAL — SQLite reports `memory` and that is correct,
    // not a failure. The test asserts the difference so nobody "fixes" it.
    let memory = Db::open_in_memory().unwrap();
    memory.apply_schema().unwrap();
    let journal = pragma(&memory, "PRAGMA journal_mode");
    println!("memory db: journal_mode={journal}");
    assert_eq!(journal, serde_json::json!("memory"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn file_backed_database_persists_across_opens() {
    let dir = std::env::temp_dir().join(format!("nini-client-db-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join("nested").join("client-data.sqlite3");
    let path_text = path.to_str().unwrap().to_string();

    {
        let db = Db::open_with_key(&path_text, TEST_KEY).unwrap();
        db.apply_schema().unwrap();
        db.run(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)",
            // `meta.value` is INTEGER affinity: a numeric-looking string would be
            // converted to a number, so persistence is probed with a keyword.
            &[serde_json::json!("probe"), serde_json::json!("shadow")],
        )
        .unwrap();
    }
    {
        let db = Db::open_with_key(&path_text, TEST_KEY).unwrap();
        // Parent directories were created by `open_with_key`, user_version survived.
        assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
        let rows = db.all("SELECT value FROM meta WHERE key = 'probe'", &[]).unwrap();
        assert_eq!(rows[0]["value"], serde_json::json!("shadow"));
        println!(
            "file db reopened: tables={}, user_version={}, value={}",
            count_tables(&db),
            db.schema_version().unwrap(),
            rows[0]["value"]
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}
