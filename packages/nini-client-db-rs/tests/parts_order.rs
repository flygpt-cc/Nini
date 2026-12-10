//! 3. `parts` ordering is decided by SQL, and `part_seq` is what makes it right:
//!    `oc_msg_x:2` must come before `oc_msg_x:10`, which plain text order gets
//!    backwards.

mod support;

use serde_json::json;

const ORDER_BY: &str = "ORDER BY message_id, part_seq IS NULL, part_seq, id";

fn insert_part(db: &nini_client_db::Db, id: &str, message_id: &str, part_seq: Option<i64>, host: &str) {
    let storage_key = format!("{host}:{id}");
    db.run(
        "INSERT INTO parts (storage_key, host_id, id, message_id, session_id, part_seq, identity_key, text, state, tool, alias_ids, doc)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL, NULL, ?9)",
        &[
            json!(storage_key),
            json!(host),
            json!(id),
            json!(message_id),
            json!("ses_1"),
            match part_seq {
                Some(seq) => json!(seq),
                None => serde_json::Value::Null,
            },
            json!(format!("{message_id}:text:{id}")),
            json!(format!("part {id}")),
            json!(format!("{{\"id\":\"{id}\"}}")),
        ],
    )
    .unwrap();
}

#[test]
fn parts_come_out_in_numeric_id_order_not_text_order() {
    let db = support::fresh();
    // Inserted out of order on purpose: the numbers are what must sort.
    insert_part(&db, "oc_msg_x:10", "oc_msg_x", Some(10), "host0");
    insert_part(&db, "oc_msg_x:2", "oc_msg_x", Some(2), "host0");
    // A part whose id is not `<message>:<n>` has part_seq NULL: it sorts last.
    insert_part(&db, "oc_msg_x_tool", "oc_msg_x", None, "host0");

    let ordered = db
        .all(
            &format!("SELECT id, part_seq FROM parts WHERE host_id = 'host0' AND message_id = 'oc_msg_x' {ORDER_BY}"),
            &[],
        )
        .unwrap();
    let ids: Vec<&str> = ordered.iter().map(|row| row["id"].as_str().unwrap()).collect();
    println!("SQL order: {ids:?}");
    assert_eq!(ids, vec!["oc_msg_x:2", "oc_msg_x:10", "oc_msg_x_tool"]);

    // What the "obvious" ORDER BY would have produced — the bug `part_seq`
    // exists to prevent.
    let naive = db
        .all(
            "SELECT id FROM parts WHERE host_id = 'host0' ORDER BY message_id, id",
            &[],
        )
        .unwrap();
    let naive_ids: Vec<&str> = naive.iter().map(|row| row["id"].as_str().unwrap()).collect();
    println!("plain text order: {naive_ids:?}");
    assert_eq!(naive_ids[0], "oc_msg_x:10", "text order really is wrong");
    assert_ne!(naive_ids, ids);
}

#[test]
fn part_seq_nulls_sort_after_numbered_parts_and_before_the_next_message() {
    let db = support::fresh();
    insert_part(&db, "oc_msg_b:1", "oc_msg_b", Some(1), "host0");
    insert_part(&db, "oc_msg_a:1", "oc_msg_a", Some(1), "host0");
    insert_part(&db, "oc_msg_a_extra", "oc_msg_a", None, "host0");

    let ids: Vec<String> = db
        .all(&format!("SELECT id FROM parts WHERE host_id = 'host0' {ORDER_BY}"), &[])
        .unwrap()
        .into_iter()
        .map(|row| row["id"].as_str().unwrap().to_string())
        .collect();
    println!("order with NULL part_seq: {ids:?}");
    assert_eq!(ids, vec!["oc_msg_a:1", "oc_msg_a_extra", "oc_msg_b:1"]);
}
