//! 2. Parameter binding: null / integer / real / text / CJK / emoji / 1 MB text,
//!    plus the blob envelope and the documented integer-overflow error.

mod support;

use serde_json::{json, Value};

#[test]
fn binds_every_documented_json_type_and_reads_it_back() {
    let db = support::fresh();
    db.exec(
        "CREATE TABLE probe (label TEXT PRIMARY KEY, value, note TEXT);\
         CREATE TABLE probe_blob (label TEXT PRIMARY KEY, payload BLOB);",
    )
    .unwrap();

    let long_text = "x".repeat(1024 * 1024); // 1 MB of ASCII = 1 048 576 bytes
    let cases: Vec<(&str, Value)> = vec![
        ("null", Value::Null),
        ("int_zero", json!(0)),
        ("int_negative", json!(-9_007_199_254_740_991i64)), // JS safe-integer floor
        ("int_i64_max", json!(i64::MAX)),
        ("real", json!(2.5)),
        ("real_negative", json!(-0.125)),
        ("text_empty", json!("")),
        ("text_ascii", json!("storage_key:host0:oc_msg_1")),
        ("text_chinese", json!("你好，世界 — 本地镜像")),
        ("text_emoji", json!("🎉🧪👩‍💻 family 👨‍👩‍👧‍👦")),
        ("text_long_1mb", json!(long_text)),
    ];

    for (label, value) in &cases {
        db.run(
            "INSERT INTO probe (label, value, note) VALUES (?1, ?2, ?3)",
            &[json!(label), value.clone(), json!(label)],
        )
        .unwrap_or_else(|error| panic!("bind {label}: {error}"));
    }

    let rows = db
        .all("SELECT label, value, note, typeof(value) AS t FROM probe ORDER BY label", &[])
        .unwrap();
    assert_eq!(rows.len(), cases.len());

    let by_label = |label: &str| {
        rows.iter()
            .find(|row| row["label"] == json!(label))
            .unwrap_or_else(|| panic!("missing row {label}"))
            .clone()
    };

    assert_eq!(by_label("null")["value"], Value::Null);
    assert_eq!(by_label("null")["t"], json!("null"));

    assert_eq!(by_label("int_zero")["value"], json!(0));
    assert_eq!(by_label("int_zero")["t"], json!("integer"));
    assert_eq!(by_label("int_negative")["value"], json!(-9_007_199_254_740_991i64));
    assert_eq!(by_label("int_i64_max")["value"], json!(i64::MAX));

    assert_eq!(by_label("real")["value"], json!(2.5));
    assert_eq!(by_label("real")["t"], json!("real"));
    assert_eq!(by_label("real_negative")["value"], json!(-0.125));

    assert_eq!(by_label("text_empty")["value"], json!(""));
    assert_eq!(by_label("text_chinese")["value"], json!("你好，世界 — 本地镜像"));
    assert_eq!(by_label("text_emoji")["value"], json!("🎉🧪👩‍💻 family 👨‍👩‍👧‍👦"));

    // The 1 MB text round-trips byte-exactly (not truncated, not re-encoded).
    let long_row = by_label("text_long_1mb");
    assert_eq!(long_row["value"].as_str().unwrap().len(), 1024 * 1024);
    assert_eq!(long_row["value"], json!(long_text));
    // length() counts characters, length(CAST(x AS BLOB)) counts bytes.
    let lengths = db
        .all(
            "SELECT length(value) AS chars, length(CAST(value AS BLOB)) AS bytes \
             FROM probe WHERE label = 'text_long_1mb'",
            &[],
        )
        .unwrap();
    println!(
        "1 MB text: chars={} bytes={}",
        lengths[0]["chars"], lengths[0]["bytes"]
    );
    assert_eq!(lengths[0]["bytes"], json!(1024 * 1024));

    // UTF-8 (not UTF-16) is what reaches SQLite: 3 bytes per CJK char.
    let cjk = db
        .all(
            "SELECT length(value) AS chars, length(CAST(value AS BLOB)) AS bytes \
             FROM probe WHERE label = 'text_chinese'",
            &[],
        )
        .unwrap();
    println!("chinese text: chars={} bytes={}", cjk[0]["chars"], cjk[0]["bytes"]);
    assert_eq!(cjk[0]["chars"], json!("你好，世界 — 本地镜像".chars().count() as i64));
    assert_eq!(cjk[0]["bytes"], json!("你好，世界 — 本地镜像".len() as i64));

    println!("bound + read back {} typed values", cases.len());
}

#[test]
fn blob_uses_the_documented_base64_envelope() {
    let db = support::fresh();
    db.exec("CREATE TABLE probe_blob (label TEXT PRIMARY KEY, payload BLOB);")
        .unwrap();

    db.run(
        "INSERT INTO probe_blob (label, payload) VALUES (?1, ?2)",
        &[json!("b"), json!({ "$b64": "AAECAwQ=" })], // bytes 0x00..0x04
    )
    .unwrap();

    let row = db
        .all("SELECT payload, typeof(payload) AS t, length(payload) AS n FROM probe_blob", &[])
        .unwrap()
        .remove(0);
    assert_eq!(row["t"], json!("blob"));
    assert_eq!(row["n"], json!(5));
    assert_eq!(row["payload"], json!({ "$b64": "AAECAwQ=" }));
    println!("blob: typeof={} length={} json={}", row["t"], row["n"], row["payload"]);
}

#[test]
fn integer_above_i64_max_is_an_error_not_a_truncation() {
    let db = support::fresh();
    let error = db
        .run(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)",
            &[json!("k"), json!(u64::MAX)],
        )
        .unwrap_err();
    println!("u64::MAX parameter → {error}");
    assert!(error.to_string().contains("integer out of range"), "{error}");
    // Nothing was written.
    assert_eq!(db.all("SELECT COUNT(*) AS n FROM meta", &[]).unwrap()[0]["n"], json!(0));
}

#[test]
fn json_containers_are_rejected_rather_than_stringified() {
    let db = support::fresh();
    for bad in [json!([1, 2, 3]), json!({ "a": 1 })] {
        let error = db
            .run("INSERT INTO meta (key, value) VALUES (?1, ?2)", &[json!("k"), bad.clone()])
            .unwrap_err();
        println!("parameter {bad} → {error}");
        assert!(error.to_string().contains("unsupported parameter"), "{error}");
    }
}
