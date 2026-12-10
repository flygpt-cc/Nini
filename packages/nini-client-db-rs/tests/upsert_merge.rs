//! 4. `identity_key` UPSERT merge: writing the same identity twice yields one
//!    row, `storage_key`/`id` stay from the first write, `text` keeps the longer
//!    value. This is the SQL shape the JS adapter is expected to send — the rule
//!    is expressed in SQL so it behaves identically on every executor.
//!
//! The test builds the statement it verifies; the crate itself has no opinion
//! about the rule beyond "this SQL runs".

mod support;

use nini_client_db::Db;
use serde_json::json;

/// Mirrors `SqliteStorage#upsertPartsSql` and `mergePartIdentity`
/// (`domain/types.ts`): merge columns are text / state / tool / alias_ids;
/// `storage_key`, `id`, `host_id`, `doc` are never overwritten.
///
/// Two details copied from the JS rule on purpose:
///   * `>=` — on equal length the **incoming** text wins (JS: `incoming >= existing`);
///   * `NULLIF(x,'')` — an empty `state`/`tool` never erases a real value.
const UPSERT: &str = "
INSERT INTO parts (storage_key, host_id, id, message_id, session_id, part_seq, identity_key, text, state, tool, alias_ids, doc)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
ON CONFLICT(identity_key) DO UPDATE SET
  text = CASE
    WHEN length(COALESCE(excluded.text, '')) >= length(COALESCE(parts.text, ''))
      THEN excluded.text
    ELSE parts.text
  END,
  state = COALESCE(NULLIF(excluded.state, ''), parts.state),
  tool  = COALESCE(NULLIF(excluded.tool, ''), parts.tool),
  alias_ids = CASE
    WHEN excluded.alias_ids IS NULL OR excluded.alias_ids = '' THEN parts.alias_ids
    WHEN parts.alias_ids IS NULL OR parts.alias_ids = '' THEN excluded.alias_ids
    WHEN instr(parts.alias_ids || char(10), excluded.alias_ids || char(10)) > 0 THEN parts.alias_ids
    ELSE parts.alias_ids || char(10) || excluded.alias_ids
  END
";

fn upsert(
    db: &Db,
    storage_key: &str,
    id: &str,
    identity_key: &str,
    text: &str,
    state: &str,
    alias_ids: Option<&str>,
) {
    db.run(
        UPSERT,
        &[
            json!(storage_key),
            json!("host0"),
            json!(id),
            json!("oc_msg_1"),
            json!("ses_1"),
            json!(1),
            json!(identity_key),
            json!(text),
            json!(state),
            json!(null),
            match alias_ids {
                Some(value) => json!(value),
                None => serde_json::Value::Null,
            },
            json!(format!("{{\"id\":\"{id}\"}}")),
        ],
    )
    .unwrap();
}

#[test]
fn same_identity_key_merges_into_one_row() {
    let db = support::fresh();
    upsert(&db, "host0:oc_part_1", "oc_part_1", "h:host0\u{0}m:oc_msg_1\u{0}t:text", "hello", "complete", Some("oc_part_1"));
    upsert(&db, "host0:oc_part_9", "oc_part_9", "h:host0\u{0}m:oc_msg_1\u{0}t:text", "hello world", "streaming", Some("oc_part_9"));

    let rows = db.all("SELECT * FROM parts", &[]).unwrap();
    println!("rows after two writes with one identity_key: {}", rows.len());
    assert_eq!(rows.len(), 1, "identity_key is unique — one row");

    let row = &rows[0];
    // First write wins for the identity columns …
    assert_eq!(row["storage_key"], json!("host0:oc_part_1"));
    assert_eq!(row["id"], json!("oc_part_1"));
    assert_eq!(row["part_seq"], json!(1));
    // … and the merge columns take the update.
    assert_eq!(row["text"], json!("hello world"), "text keeps the longer value");
    assert_eq!(row["state"], json!("streaming"));
    // `doc` is authoritative for everything else and is not overwritten.
    assert_eq!(row["doc"], json!("{\"id\":\"oc_part_1\"}"));
    println!(
        "merged row: storage_key={} text={} state={}",
        row["storage_key"], row["text"], row["state"]
    );
}

#[test]
fn shorter_text_never_replaces_longer_text() {
    let db = support::fresh();
    upsert(&db, "host0:a", "a", "h:host0\u{0}m:oc_msg_1\u{0}t:text", "the longer value", "complete", None);
    upsert(&db, "host0:b", "b", "h:host0\u{0}m:oc_msg_1\u{0}t:text", "short", "complete", None);
    let row = db.all("SELECT text FROM parts", &[]).unwrap().remove(0);
    println!("text after a shorter re-write: {}", row["text"]);
    assert_eq!(row["text"], json!("the longer value"));
}

#[test]
fn empty_strings_never_erase_real_values() {
    // A REST snapshot with an empty body must not blank a streamed row.
    let db = support::fresh();
    upsert(&db, "host0:a", "a", "h:host0\u{0}m:oc_msg_1\u{0}t:text", "the real text", "complete", None);
    upsert(&db, "host0:b", "b", "h:host0\u{0}m:oc_msg_1\u{0}t:text", "", "", None);
    let row = db.all("SELECT text, state FROM parts", &[]).unwrap().remove(0);
    println!("after an empty update: text={:?} state={:?}", row["text"], row["state"]);
    assert_eq!(row["text"], json!("the real text"));
    assert_eq!(row["state"], json!("complete"));
}

#[test]
fn alias_ids_accumulate_without_duplicates() {
    let db = support::fresh();
    upsert(&db, "host0:a", "a", "h:host0\u{0}m:oc_msg_1\u{0}t:text", "x", "complete", Some("a"));
    upsert(&db, "host0:b", "b", "h:host0\u{0}m:oc_msg_1\u{0}t:text", "x", "complete", Some("b"));
    upsert(&db, "host0:b", "b", "h:host0\u{0}m:oc_msg_1\u{0}t:text", "x", "complete", Some("b")); // replay
    let row = db.all("SELECT alias_ids FROM parts", &[]).unwrap().remove(0);
    println!("alias_ids after a, b, b: {:?}", row["alias_ids"]);
    assert_eq!(row["alias_ids"], json!("a\nb"), "replay must not duplicate");
}

#[test]
fn null_identity_key_never_collides() {
    // Sparse-unique semantics: a part with no recomputable identity is simply
    // not indexed, so two such parts coexist (IndexedDB `sparse: true`).
    let db = support::fresh();
    for key in ["host0:p1", "host0:p2"] {
        db.run(
            "INSERT INTO parts (storage_key, host_id, id, message_id, session_id, part_seq, identity_key, text, state, tool, alias_ids, doc)
             VALUES (?1, 'host0', ?2, 'oc_msg_1', 'ses_1', NULL, NULL, 't', NULL, NULL, NULL, '{}')",
            &[json!(key), json!(key)],
        )
        .unwrap();
    }
    let count = db.all("SELECT COUNT(*) AS n FROM parts", &[]).unwrap()[0]["n"].clone();
    println!("two NULL identity_key rows: count={count}");
    assert_eq!(count, json!(2));
}

#[test]
fn unique_identity_is_enforced_by_the_index() {
    let db = support::fresh();
    db.run(
        "INSERT INTO parts (storage_key, host_id, id, message_id, session_id, part_seq, identity_key, text, state, tool, alias_ids, doc)
         VALUES ('host0:a', 'host0', 'a', 'm', 's', 1, 'dup', 'x', NULL, NULL, NULL, '{}')",
        &[],
    )
    .unwrap();
    let error = db
        .run(
            "INSERT INTO parts (storage_key, host_id, id, message_id, session_id, part_seq, identity_key, text, state, tool, alias_ids, doc)
             VALUES ('host0:b', 'host0', 'b', 'm', 's', 1, 'dup', 'x', NULL, NULL, NULL, '{}')",
            &[],
        )
        .unwrap_err();
    println!("plain INSERT with a duplicate identity_key → {error}");
    assert!(error.to_string().to_lowercase().contains("unique"), "{error}");
}
