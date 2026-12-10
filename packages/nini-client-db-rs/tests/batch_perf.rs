//! 6. Batch write cost on the `parts` table (the widest write path, 12 columns):
//!    500 rows in one `batch()` (20 runs → p50/p95), then 5000 rows in 10 batches
//!    — the number that is compared with the Node adapter in the slice report.
//!
//! Timings are printed for **both** profiles; run
//! `cargo test --test batch_perf -- --nocapture --test-threads=1` (debug) and
//! `cargo test --release --test batch_perf -- --nocapture --test-threads=1`.

mod support;

use std::time::Instant;

use serde_json::json;

/// The widest INSERT in the schema: 12 parameters per row.
const INSERT: &str = "INSERT INTO parts \
     (storage_key, host_id, id, message_id, session_id, part_seq, identity_key, text, state, tool, alias_ids, doc) \
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)";

fn row(batch: &str, index: usize) -> (String, Vec<serde_json::Value>) {
    let id = format!("prt_{batch}_{index:04}");
    let text = format!("The assistant says something useful, part {index}.");
    // `doc` is a TEXT column: the document is serialised by the caller (the JS
    // adapter does the same), never passed as an object parameter.
    let doc = json!({
        "id": id,
        "type": "text",
        "text": text,
        "host_id": "host0",
        "storage_key": format!("host0:{id}")
    });
    (
        INSERT.to_string(),
        vec![
            json!(format!("host0:{id}")),                    // storage_key
            json!("host0"),                                  // host_id
            json!(id),                                       // id
            json!("oc_msg_1"),                               // message_id
            json!("ses_01J8Z0000000000000000000"),           // session_id
            json!(index as i64),                             // part_seq
            json!(format!("oc_msg_1:text:{batch}:{index}")), // identity_key
            json!(text),                                     // text
            json!("complete"),                               // state
            serde_json::Value::Null,                         // tool
            serde_json::Value::Null,                         // alias_ids
            json!(doc.to_string()), // doc (TEXT)
        ],
    )
}

fn batch_of(batch: &str, rows: usize) -> Vec<(String, Vec<serde_json::Value>)> {
    (0..rows).map(|index| row(batch, index)).collect()
}

#[test]
fn five_hundred_parts_in_one_transaction() {
    let db = support::fresh();
    // Warm up: page cache and the statement cache.
    for warmup in 0..3 {
        db.batch(&batch_of(&format!("warm{warmup}"), 500)).unwrap();
    }

    let mut samples = Vec::with_capacity(20);
    for run in 0..20 {
        let statements = batch_of(&format!("bench500_{run}"), 500);
        let started = Instant::now();
        let changed = db.batch(&statements).unwrap();
        let elapsed = started.elapsed();
        assert_eq!(changed, 500);
        samples.push(elapsed.as_secs_f64() * 1e3);
    }

    let p50 = support::percentile(&mut samples.clone(), 50.0);
    let p95 = support::percentile(&mut samples.clone(), 95.0);
    let min = samples.iter().cloned().fold(f64::INFINITY, f64::min);
    let max = samples.iter().cloned().fold(0.0f64, f64::max);
    println!(
        "parts 500-row batch x20: p50={p50:.3} ms p95={p95:.3} ms min={min:.3} ms max={max:.3} ms \
         (p50 per row = {:.1} µs)",
        p50 * 1000.0 / 500.0
    );
    assert!(p50 < 500.0, "a 500-row batch should not take half a second: {p50} ms");
}

#[test]
fn five_thousand_parts_in_ten_batches() {
    // The comparison number: the Node adapter writes the same 5000 parts in
    // 77–99 ms (slice 1). Same table, same 12-column rows, same 10 × 500 shape.
    let db = support::fresh();
    // Build the 5000 parameter sets *before* timing: this measures the writes,
    // not `serde_json::json!` in an unoptimised build. (In the app the JSON
    // arrives from the webview; its cost is measured by tests/ipc_cost.rs.)
    let construction = Instant::now();
    let batches: Vec<Vec<(String, Vec<serde_json::Value>)>> = (0..10)
        .map(|batch| batch_of(&format!("bench5000_{batch}"), 500))
        .collect();
    println!(
        "5000 param sets built in {:.1} ms (excluded from the write timings)",
        construction.elapsed().as_secs_f64() * 1e3
    );

    let started = Instant::now();
    let mut per_batch = Vec::with_capacity(10);
    for statements in &batches {
        let batch_started = Instant::now();
        assert_eq!(db.batch(&statements).unwrap(), 500);
        per_batch.push(batch_started.elapsed().as_secs_f64() * 1e3);
    }
    let total = started.elapsed();
    let p50 = support::percentile(&mut per_batch.clone(), 50.0);
    let p95 = support::percentile(&mut per_batch.clone(), 95.0);
    let count = db.all("SELECT COUNT(*) AS n FROM parts", &[]).unwrap()[0]["n"].clone();
    assert_eq!(count, json!(5000));

    let total_ms = total.as_secs_f64() * 1e3;
    let throughput = 5000.0 / total.as_secs_f64();
    println!(
        "parts 5000 rows / 10 batches: total={total_ms:.1} ms p50-batch={p50:.3} ms \
         p95-batch={p95:.3} ms throughput={throughput:.0} rows/s"
    );
    println!(
        "  vs Node adapter 77–99 ms → {:.2}x / {:.2}x (this crate vs node)",
        77.0 / total_ms,
        99.0 / total_ms
    );
}

#[test]
fn one_row_at_a_time_is_measured_for_comparison() {
    // The reason `batch()` exists: same 500 rows, one transaction per row.
    let db = support::fresh();
    let statements = batch_of("single", 500);
    let started = Instant::now();
    for (sql, params) in &statements {
        db.run(sql, params).unwrap();
    }
    let elapsed = started.elapsed().as_secs_f64() * 1e3;
    println!("parts 500 rows, one autocommit transaction each: {elapsed:.1} ms");
}
