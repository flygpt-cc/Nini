//! 7. Parameter ceiling: what `SQLITE_MAX_VARIABLE_NUMBER` this build has, and
//!    therefore how many 14-column rows fit in one statement.

mod support;

use nini_client_db::SCHEMA_SQL;
use serde_json::json;

/// Column names `schema.sql` declares for `table`, in order.
///
/// Parsed from the embedded (build-time copied) SQL, so a column added or
/// renamed in the TypeScript-owned file is what the test compares against —
/// the test itself carries no column list.
fn declared_columns(table: &str) -> Vec<String> {
    let marker = format!("CREATE TABLE IF NOT EXISTS {table} (");
    let start = SCHEMA_SQL
        .find(&marker)
        .unwrap_or_else(|| panic!("schema.sql does not declare table `{table}`"))
        + marker.len();
    let body = &SCHEMA_SQL[start..];
    let end = body
        .find("\n);")
        .unwrap_or_else(|| panic!("schema.sql has no closing `);` for table `{table}`"));
    body[..end]
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            line.split_whitespace()
                .next()
                .unwrap()
                .trim_end_matches(',')
                .to_string()
        })
        .collect()
}

fn compile_options(db: &nini_client_db::Db) -> Vec<String> {
    db.all("PRAGMA compile_options", &[])
        .unwrap()
        .into_iter()
        .map(|row| {
            row.values()
                .next()
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_string()
        })
        .collect()
}

fn version(db: &nini_client_db::Db) -> String {
    db.all("SELECT sqlite_version() AS v", &[]).unwrap()[0]["v"]
        .as_str()
        .unwrap()
        .to_string()
}

/// How many `?` parameters a single statement can actually bind.
///
/// Probed with a one-column multi-row INSERT — the shape a batch write uses.
/// (A `SELECT ?1, …, ?N` probe would hit `MAX_COLUMN = 2000` first and report a
/// false ceiling: that is what the first version of this test did.)
fn probe(db: &nini_client_db::Db, count: usize) -> Result<(), String> {
    let placeholders: Vec<String> = (1..=count).map(|index| format!("(?{index})")).collect();
    let sql = format!("INSERT INTO probe_params (v) VALUES {}", placeholders.join(", "));
    let params: Vec<serde_json::Value> = (0..count).map(|index| json!(index as i64)).collect();
    let result = db
        .run(&sql, &params)
        .map(|_| ())
        // rusqlite echoes the whole offending statement; keep the first 160 chars.
        .map_err(|error| {
            let text = error.to_string();
            text.chars().take(160).collect::<String>()
        });
    let _ = db.exec("DELETE FROM probe_params");
    result
}

#[test]
fn reports_the_parameter_ceiling() {
    let db = support::fresh();
    println!("sqlite_version = {}", version(&db));
    db.exec("CREATE TABLE probe_params (v);").unwrap();

    let options = compile_options(&db);
    let variable_limit = options
        .iter()
        .find(|option| option.starts_with("MAX_VARIABLE_NUMBER="))
        .and_then(|option| option.split('=').nth(1))
        .and_then(|value| value.parse::<usize>().ok());
    let sql_length = options
        .iter()
        .find(|option| option.starts_with("MAX_SQL_LENGTH="))
        .and_then(|option| option.split('=').nth(1))
        .and_then(|value| value.parse::<usize>().ok());
    println!("compile_options: MAX_VARIABLE_NUMBER={variable_limit:?} MAX_SQL_LENGTH={sql_length:?}");
    for option in &options {
        if option.starts_with("MAX_") || option.starts_with("THREADSAFE") || option.starts_with("ENABLE_") {
            println!("  {option}");
        }
    }

    // Empirical check — the pragma is the compile-time default and the engine
    // may have been lowered at runtime (`sqlite3_limit`).
    let mut highest_ok = 0usize;
    let mut first_failure: Option<(usize, String)> = None;
    for count in [999usize, 1_000, 32_766, 32_767, 65_535, 65_536] {
        match probe(&db, count) {
            Ok(()) => {
                println!("  bind {count:>6} parameters: ok");
                highest_ok = highest_ok.max(count);
            }
            Err(error) => {
                println!("  bind {count:>6} parameters: FAILED ({error})");
                first_failure = Some((count, error));
            }
        }
    }

    let effective = variable_limit.unwrap_or(highest_ok);
    let rows_14_columns = effective / 14;
    println!(
        "effective max parameters = {effective} → {rows_14_columns} rows x 14 columns per statement \
         (highest verified bind = {highest_ok})"
    );
    if let Some((count, error)) = first_failure {
        println!("first rejected count: {count} ({error})");
    }

    assert!(effective >= 999, "SQLite always allows at least 999 parameters");
    assert!(
        highest_ok >= 32_766,
        "runtime allowed only {highest_ok} parameters, the compile option says {}",
        variable_limit.unwrap_or(0)
    );
    // A 500-row batch is far below the ceiling.
    assert!(rows_14_columns >= 500);
    // And a 500-row parts UPSERT (12 params/row = 6000) fits comfortably.
    assert!(effective >= 6_000, "500-row parts UPSERT needs 6000 parameters");
}

#[test]
fn one_statement_can_bind_a_whole_500_row_multi_insert() {
    // Proves the conclusion of the probe on a real table: 500 rows × 2 columns
    // in a single prepared statement.
    let db = support::fresh();
    let rows = 500usize;
    let mut sql = String::from("INSERT INTO meta (key, value) VALUES ");
    let mut params = Vec::with_capacity(rows * 2);
    for index in 0..rows {
        if index > 0 {
            sql.push(',');
        }
        sql.push_str(&format!("(?{}, ?{})", index * 2 + 1, index * 2 + 2));
        params.push(json!(format!("k{index}")));
        params.push(json!(index as i64));
    }
    let changed = db.run(&sql, &params).unwrap();
    assert_eq!(changed, rows as u64);
    println!("single statement, {} parameters, changed {changed} rows", params.len());
}

#[test]
fn widest_schema_insert_row_matches_the_schema_file() {
    // The shape behind the 14-column budget in `storage-sqlite.ts`
    // (`chunk = min(500, 30000 / columns)`; 500 × 14 = 7000 binds). Both sides
    // are derived: the expected columns are read out of `schema.sql`, the actual
    // ones out of the created database — no literal 12/13 that can drift again.
    let db = support::fresh();
    let columns: Vec<String> = db
        .all("SELECT name FROM pragma_table_info('parts')", &[])
        .unwrap()
        .into_iter()
        .map(|row| row["name"].as_str().unwrap().to_string())
        .collect();
    let declared = declared_columns("parts");
    println!(
        "parts columns ({} in db): {columns:?}\nparts columns ({} in schema.sql): {declared:?}",
        columns.len(),
        declared.len()
    );
    assert_eq!(
        columns, declared,
        "`parts` in the database must be exactly the columns schema.sql declares"
    );

    // The JS writer's per-row column budget. `parts` may grow, but not past it.
    const COLUMN_BUDGET: usize = 14;
    assert!(
        columns.len() <= COLUMN_BUDGET,
        "parts has {} columns, past the {COLUMN_BUDGET}-column batch budget the JS writer uses",
        columns.len()
    );
}
