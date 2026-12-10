//! 5. `deleteHost` isolation: deleting host0 leaves host1's rows (and its
//!    stream cursor) untouched — every index is host-prefixed for exactly this.

mod support;

use serde_json::json;

fn seed(db: &nini_client_db::Db, host: &str) {
    // 100 messages …
    let stmts: Vec<(String, Vec<serde_json::Value>)> = (0..100)
        .map(|index| {
            (
                "INSERT INTO messages (storage_key, host_id, id, session_id, created_at, seq, doc)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
                    .to_string(),
                vec![
                    json!(format!("{host}:m{index}")),
                    json!(host),
                    json!(format!("m{index}")),
                    json!("ses_1"),
                    json!(format!("2026-12-10T00:{:02}:00Z", index % 60)),
                    json!(index),
                    json!(format!("{{\"id\":\"m{index}\"}}")),
                ],
            )
        })
        .collect();
    db.batch(&stmts).unwrap();

    // … and one stream cursor whose storage_key is the host itself.
    db.run(
        "INSERT INTO stream_cursors (storage_key, host_id, stream_id, applied_seq, persisted_seq, rebuild_epoch, mode, server_id, gap_from, gap_to, updated_at, doc)
         VALUES (?1, ?1, 'main', 42, 42, 0, 'live', ?2, NULL, NULL, '2026-12-10T00:00:00Z', ?3)",
        &[json!(host), json!(format!("server-{host}")), json!(format!("{{\"applied_seq\":42,\"host\":\"{host}\"}}"))],
    )
    .unwrap();
}

fn count_messages(db: &nini_client_db::Db, host: &str) -> i64 {
    db.all(
        "SELECT COUNT(*) AS n FROM messages WHERE host_id = ?1",
        &[json!(host)],
    )
    .unwrap()[0]["n"]
        .as_i64()
        .unwrap()
}

fn cursor_doc(db: &nini_client_db::Db, host: &str) -> String {
    db.all(
        "SELECT doc FROM stream_cursors WHERE storage_key = ?1",
        &[json!(host)],
    )
    .unwrap()[0]["doc"]
        .as_str()
        .unwrap()
        .to_string()
}

#[test]
fn deleting_one_host_leaves_the_other_untouched() {
    let db = support::fresh();
    seed(&db, "host0");
    seed(&db, "host1");

    assert_eq!(count_messages(&db, "host0"), 100);
    assert_eq!(count_messages(&db, "host1"), 100);
    let host1_cursor_before = cursor_doc(&db, "host1");
    let host1_latest_before = db
        .all(
            "SELECT id FROM messages WHERE host_id = 'host1' ORDER BY created_at DESC, id DESC LIMIT 1",
            &[],
        )
        .unwrap()
        .remove(0)["id"]
        .clone();

    // What the JS `deleteHost` sends: one DELETE per host-scoped table.
    let deleted = db.batch(&[
        ("DELETE FROM messages WHERE host_id = ?1".to_string(), vec![json!("host0")]),
        ("DELETE FROM parts WHERE host_id = ?1".to_string(), vec![json!("host0")]),
        (
            "DELETE FROM stream_cursors WHERE storage_key = ?1".to_string(),
            vec![json!("host0")],
        ),
    ])
    .unwrap();
    println!("deleteHost(host0) removed {deleted} rows");

    assert_eq!(count_messages(&db, "host0"), 0, "host0 is gone");
    assert_eq!(count_messages(&db, "host1"), 100, "host1 keeps every row");
    assert_eq!(cursor_doc(&db, "host1"), host1_cursor_before, "host1 cursor unchanged");
    let host1_latest_after = db
        .all(
            "SELECT id FROM messages WHERE host_id = 'host1' ORDER BY created_at DESC, id DESC LIMIT 1",
            &[],
        )
        .unwrap()
        .remove(0)["id"]
        .clone();
    assert_eq!(host1_latest_after, host1_latest_before, "host1 cursor row unchanged");
    println!(
        "host1: {} rows, cursor doc={}, latest={}",
        count_messages(&db, "host1"),
        host1_cursor_before,
        host1_latest_before
    );
}

#[test]
fn host_scoped_reads_only_scan_their_host() {
    let db = support::fresh();
    seed(&db, "host0");
    seed(&db, "host1");

    // Both hosts have `m0`; a host-scoped query must return exactly one row.
    let rows = db
        .all(
            "SELECT storage_key FROM messages WHERE host_id = ?1 AND id = ?2",
            &[json!("host1"), json!("m0")],
        )
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["storage_key"], json!("host1:m0"));

    // The query plan uses the host-prefixed index rather than a full scan.
    let plan = db
        .all(
            "EXPLAIN QUERY PLAN SELECT * FROM messages WHERE host_id = 'host1' AND session_id = 'ses_1' ORDER BY created_at DESC",
            &[],
        )
        .unwrap();
    let plan_text = plan
        .iter()
        .map(|row| row["detail"].as_str().unwrap_or_default())
        .collect::<Vec<_>>()
        .join(" | ");
    println!("query plan: {plan_text}");
    assert!(
        plan_text.contains("messages_host_session_created"),
        "expected the host-prefixed index: {plan_text}"
    );
}
