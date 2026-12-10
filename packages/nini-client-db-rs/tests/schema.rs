//! 1. Schema: 22 tables, index count == `CREATE INDEX` count in schema.sql,
//!    `apply_schema` is idempotent, `user_version == 3`, and the embedded SQL is
//!    byte-identical to the shared file.
//!
//! Also pins the **ownership split** that the v3 schema settled on: the SQL file
//! contains no pragma, the executor owns the connection pragmas.

mod support;

use nini_client_db::{Db, SCHEMA_SQL, SCHEMA_VERSION};
use std::path::PathBuf;

/// The file `build.rs` reads. Read at **runtime** on purpose: if it changed
/// after the crate was built, this test reports it instead of hiding it.
fn shared_schema_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../nini-client-data/src/infrastructure/sqlite/schema.sql")
}

/// `CREATE INDEX` + `CREATE UNIQUE INDEX` in the embedded SQL.
fn schema_index_statements() -> usize {
    SCHEMA_SQL.matches("CREATE INDEX").count() + SCHEMA_SQL.matches("CREATE UNIQUE INDEX").count()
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
        on_disk.matches("CREATE TABLE").count(),
        on_disk.matches("CREATE INDEX").count() + on_disk.matches("CREATE UNIQUE INDEX").count()
    );
    println!(
        "schema.sql embedded : {} lines, {} bytes, {} CREATE TABLE, {} index statements",
        SCHEMA_SQL.lines().count(),
        SCHEMA_SQL.len(),
        SCHEMA_SQL.matches("CREATE TABLE").count(),
        schema_index_statements()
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
    let expected_tables = SCHEMA_SQL.matches("CREATE TABLE").count() as i64;
    println!("tables: {tables} (schema.sql {expected_tables})");
    assert_eq!(tables, 22, "the shared schema is 22 tables");
    assert_eq!(tables, expected_tables);

    let indexes: i64 = db
        .all(
            "SELECT COUNT(*) AS n FROM sqlite_master \
             WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
            &[],
        )
        .unwrap()[0]["n"]
        .as_i64()
        .unwrap();
    let expected_indexes = schema_index_statements() as i64;
    println!("explicit indexes: {indexes} (schema.sql {expected_indexes})");
    assert_eq!(indexes, expected_indexes);

    let names: Vec<String> = db
        .all(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            &[],
        )
        .unwrap()
        .into_iter()
        .map(|row| row["name"].as_str().unwrap().to_string())
        .collect();
    for table in [
        "sessions", "messages", "parts", "session_runtime", "turns", "history", "permissions",
        "queue_items", "stream_cursors", "drafts", "read_cursors", "scroll_anchors", "favorites",
        "recent_sessions", "outbox", "user_actions", "mismatches", "keys", "meta", "user_prefs",
        "projects", "hosts",
    ] {
        assert!(names.iter().any(|name| name == table), "missing table {table}");
    }
    println!("all 22 expected table names present");
}

#[test]
fn apply_schema_is_idempotent_and_stamps_version_3() {
    let db = Db::open_in_memory().unwrap();
    assert_eq!(db.schema_version().unwrap(), 0, "fresh db is 0");

    db.apply_schema().unwrap();
    assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
    assert_eq!(SCHEMA_VERSION, 3);

    // Three calls: the second and third go through the user_version gate …
    db.apply_schema().unwrap();
    db.apply_schema().unwrap();
    assert_eq!(count_tables(&db), 22, "re-apply must not create duplicates");
    assert_eq!(db.schema_version().unwrap(), 3);

    // … and the DDL itself is idempotent too (`IF NOT EXISTS` everywhere), which
    // is what makes a re-apply safe even when `user_version` was lost.
    db.exec(SCHEMA_SQL).unwrap();
    db.exec(SCHEMA_SQL).unwrap();
    assert_eq!(count_tables(&db), 22);
    assert_eq!(db.schema_version().unwrap(), 3);
    println!("apply_schema x3 + raw DDL x2: still 22 tables, user_version=3");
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

    // Behaviour is what matters: `Db::open` + `apply_schema` alone must produce
    // a WAL file database, with no pragma coming from the schema.
    let dir = std::env::temp_dir().join(format!("nini-pragma-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join("client-data.sqlite3");
    let path_text = path.to_str().unwrap().to_string();
    {
        let db = Db::open(&path_text).unwrap();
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
        let db = Db::open(&path_text).unwrap();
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
        let db = Db::open(&path_text).unwrap();
        // Parent directories were created by `open`, user_version survived.
        assert_eq!(db.schema_version().unwrap(), 3);
        let rows = db.all("SELECT value FROM meta WHERE key = 'probe'", &[]).unwrap();
        assert_eq!(rows[0]["value"], serde_json::json!("shadow"));
        println!(
            "file db reopened: 22 tables? {}, user_version={}, value={}",
            count_tables(&db) == 22,
            db.schema_version().unwrap(),
            rows[0]["value"]
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}
