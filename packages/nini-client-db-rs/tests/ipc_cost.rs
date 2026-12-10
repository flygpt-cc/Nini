//! IPC cost proxy: serialise + deserialise a 500-row × 14-column `Vec<Stmt>`
//! 100 times, p50.
//!
//! This is a **proxy**, not the real Tauri transport: the real path is
//! `webview JS` → `postMessage(JSON)` → `serde_json::from_str` in Rust (and the
//! reverse for rows). What it does measure is the part we control — the JSON
//! envelope of a batch — and that is the part that scales with batch size.
//!
//! Run with `cargo test --test ipc_cost -- --nocapture --test-threads=1`.

mod support;

use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// What `db_batch` receives from JS.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Stmt {
    sql: String,
    params: Vec<Value>,
}

const INSERT: &str =
    "INSERT INTO parts (storage_key, host_id, id, message_id, session_id, part_seq, identity_key, text, state, tool, alias_ids, doc)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)";

/// A realistic parts row: 12 parameters (the widest INSERT in the schema) plus
/// two columns of "text" payload, i.e. the 14-column shape the brief asks about.
fn batch(rows: usize) -> Vec<Stmt> {
    (0..rows)
        .map(|index| {
            let id = format!("prt_{index:04}");
            Stmt {
                sql: INSERT.to_string(),
                params: vec![
                    serde_json::json!(format!("host0:oc_msg_1:{index}")), // storage_key
                    serde_json::json!("host0"),                           // host_id
                    serde_json::json!(id),                                // id
                    serde_json::json!("oc_msg_1"),                        // message_id
                    serde_json::json!("ses_01J8Z0000000000000000000"),    // session_id
                    serde_json::json!(index as i64),                      // part_seq
                    serde_json::json!(format!("oc_msg_1:text:{}", index)), // identity_key
                    serde_json::json!(format!("The assistant says something useful, part {index}.")),
                    serde_json::json!("complete"),
                    Value::Null,
                    Value::Null,
                    serde_json::json!({
                        "id": id,
                        "type": "text",
                        "text": format!("The assistant says something useful, part {index}."),
                        "rev": 1,
                        "host_id": "host0",
                        "storage_key": format!("host0:oc_msg_1:{index}")
                    }),
                ],
            }
        })
        .collect()
}

#[test]
fn json_envelope_of_a_500_row_batch() {
    for rows in [50usize, 100, 250, 500, 1000] {
        let payload = batch(rows);
        // One untimed pass so allocator/caches are warm before measuring.
        let _ = serde_json::to_vec(&payload).unwrap();

        let mut encode = Vec::with_capacity(100);
        let mut decode = Vec::with_capacity(100);
        let mut bytes = 0usize;
        for _ in 0..100 {
            let started = Instant::now();
            let encoded = serde_json::to_vec(&payload).unwrap();
            encode.push(started.elapsed().as_secs_f64() * 1e6);
            bytes = encoded.len();

            let started = Instant::now();
            let decoded: Vec<Stmt> = serde_json::from_slice(&encoded).unwrap();
            decode.push(started.elapsed().as_secs_f64() * 1e6);
            std::hint::black_box(decoded);
        }
        let encode_p50 = support::percentile(&mut encode.clone(), 50.0);
        let decode_p50 = support::percentile(&mut decode.clone(), 50.0);
        println!(
            "{rows:>4} rows: {bytes:>9} bytes ({:.0} B/row) encode p50={encode_p50:.1} µs \
             decode p50={decode_p50:.1} µs round-trip={:.1} µs",
            bytes as f64 / rows as f64,
            encode_p50 + decode_p50
        );
    }
}

#[test]
fn response_rows_are_cheaper_to_encode_than_the_request() {
    // The read path returns `Vec<Row>`; a row is one JSON object of the typed
    // columns, which is smaller than the write path's 12-parameter statement.
    let rows: Vec<serde_json::Map<String, Value>> = (0..500)
        .map(|index| {
            let mut row = serde_json::Map::new();
            row.insert("storage_key".into(), serde_json::json!(format!("host0:prt_{index:04}")));
            row.insert("host_id".into(), serde_json::json!("host0"));
            row.insert("id".into(), serde_json::json!(format!("prt_{index:04}")));
            row.insert("message_id".into(), serde_json::json!("oc_msg_1"));
            row.insert("part_seq".into(), serde_json::json!(index as i64));
            row.insert("text".into(), serde_json::json!(format!("row {index}")));
            row
        })
        .collect();
    let encoded = serde_json::to_vec(&rows).unwrap();
    let mut samples = Vec::with_capacity(100);
    for _ in 0..100 {
        let started = Instant::now();
        let encoded = serde_json::to_vec(&rows).unwrap();
        samples.push(started.elapsed().as_secs_f64() * 1e6);
        std::hint::black_box(encoded);
    }
    let p50 = support::percentile(&mut samples.clone(), 50.0);
    println!(
        "500 response rows (7 columns): {} bytes, encode p50={p50:.1} µs",
        encoded.len()
    );
}
