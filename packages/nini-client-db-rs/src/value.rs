//! JSON ⇄ SQLite value mapping.
//!
//! The transport is JSON (Tauri IPC), so the ABI of this crate is
//! `serde_json::Value` in and out. Nothing here knows about client-data
//! semantics: a `storage_key` is just a string, `part_seq` just an integer.
//!
//! ## Parameters (`serde_json::Value` → `rusqlite::types::Value`)
//!
//! | JSON                     | SQLite  | note |
//! | ------------------------ | ------- | ---- |
//! | `null`                   | `NULL`  | |
//! | `true` / `false`         | `1` / `0` | SQLite has no boolean |
//! | integer in `i64`         | `INTEGER` | |
//! | integer > `i64::MAX`     | **error** | `Error::IntegerOutOfRange` — never truncated |
//! | float                    | `REAL`  | |
//! | string                   | `TEXT`  | UTF-8 (CJK / emoji / 1 MB all fine) |
//! | `{"$b64": "<base64>"}`   | `BLOB`  | the only object that maps to a value |
//! | any other array/object   | **error** | `Error::UnsupportedParameter` |
//!
//! ## Rows (`rusqlite::types::ValueRef` → `serde_json::Value`)
//!
//! | SQLite    | JSON |
//! | --------- | ---- |
//! | `NULL`    | `null` |
//! | `INTEGER` | number (`i64`) |
//! | `REAL`    | number (`f64`); `NaN`/`±Inf` become `null` (JSON cannot carry them) |
//! | `TEXT`    | string (invalid UTF-8 is replaced lossily — SQLite does not validate) |
//! | `BLOB`    | `{"$b64": "<base64>"}` — tagged so a blob is never mistaken for text |
//!
//! The `{"$b64": …}` envelope is the one place this crate "decides" a format;
//! it is documented in the crate README and mirrored by the JS adapter.

use serde_json::{Map, Number, Value};
use rusqlite::types::{Value as SqlValue, ValueRef};

use crate::b64;
use crate::error::{Error, Result};

/// Tag of the blob envelope, both on input and output.
pub const BLOB_TAG: &str = "$b64";

/// Convert one JSON parameter into a SQLite value.
pub fn to_sql(value: &Value) -> Result<SqlValue> {
    Ok(match value {
        Value::Null => SqlValue::Null,
        Value::Bool(flag) => SqlValue::Integer(i64::from(*flag)),
        Value::Number(number) => to_sql_number(number)?,
        Value::String(text) => SqlValue::Text(text.clone()),
        Value::Object(map) => {
            // Only the blob envelope is accepted; everything else is a caller bug.
            if map.len() == 1 {
                if let Some(Value::String(encoded)) = map.get(BLOB_TAG) {
                    return match b64::decode(encoded) {
                        Some(bytes) => Ok(SqlValue::Blob(bytes)),
                        None => Err(Error::UnsupportedParameter(format!(
                            "{{\"{BLOB_TAG}\": …}} is not valid base64"
                        ))),
                    };
                }
            }
            return Err(Error::UnsupportedParameter(format!(
                "object with keys {} (only {{\"{BLOB_TAG}\": \"<base64>\"}} is a value)",
                map.keys().cloned().collect::<Vec<_>>().join(", ")
            )));
        }
        Value::Array(_) => return Err(Error::UnsupportedParameter("JSON array".to_string())),
    })
}

fn to_sql_number(number: &Number) -> Result<SqlValue> {
    if let Some(int) = number.as_i64() {
        return Ok(SqlValue::Integer(int));
    }
    if let Some(uint) = number.as_u64() {
        // Fits u64 but not i64: SQLite INTEGER is signed 64-bit. Truncating
        // would silently rewrite an id, so this is a hard error.
        return Err(Error::IntegerOutOfRange(uint.to_string()));
    }
    match number.as_f64() {
        Some(float) => Ok(SqlValue::Real(float)),
        None => Err(Error::UnsupportedParameter(number.to_string())),
    }
}

/// Convert a whole parameter slice up front (so a bad parameter fails before
/// SQLite sees a partially bound statement).
pub fn to_sql_params(params: &[Value]) -> Result<Vec<SqlValue>> {
    params.iter().map(to_sql).collect()
}

/// Convert one result value into JSON.
pub fn from_sql(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(int) => Value::Number(Number::from(int)),
        ValueRef::Real(float) => Number::from_f64(float)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => {
            let mut map = Map::new();
            map.insert(BLOB_TAG.to_string(), Value::String(b64::encode(bytes)));
            Value::Object(map)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{from_sql, to_sql};
    use rusqlite::types::{Value as SqlValue, ValueRef};
    use serde_json::{json, Value};

    #[test]
    fn parameters_map_as_documented() {
        assert_eq!(to_sql(&Value::Null).unwrap(), SqlValue::Null);
        assert_eq!(to_sql(&json!(true)).unwrap(), SqlValue::Integer(1));
        assert_eq!(to_sql(&json!(-7)).unwrap(), SqlValue::Integer(-7));
        assert_eq!(to_sql(&json!(1.5)).unwrap(), SqlValue::Real(1.5));
        assert_eq!(
            to_sql(&json!("héllo 🎉")).unwrap(),
            SqlValue::Text("héllo 🎉".into())
        );
        assert_eq!(
            to_sql(&json!({ "$b64": "Zm9v" })).unwrap(),
            SqlValue::Blob(b"foo".to_vec())
        );
    }

    #[test]
    fn integer_above_i64_is_an_error_not_a_truncation() {
        let too_big = json!(u64::MAX);
        let error = to_sql(&too_big).unwrap_err();
        assert!(
            matches!(error, crate::Error::IntegerOutOfRange(_)),
            "unexpected: {error}"
        );
    }

    #[test]
    fn other_objects_and_arrays_are_rejected() {
        assert!(matches!(
            to_sql(&json!({ "a": 1 })).unwrap_err(),
            crate::Error::UnsupportedParameter(_)
        ));
        assert!(matches!(
            to_sql(&json!([1, 2])).unwrap_err(),
            crate::Error::UnsupportedParameter(_)
        ));
        assert!(matches!(
            to_sql(&json!({ "$b64": "not base64!" })).unwrap_err(),
            crate::Error::UnsupportedParameter(_)
        ));
    }

    #[test]
    fn rows_map_as_documented() {
        assert_eq!(from_sql(ValueRef::Null), Value::Null);
        assert_eq!(from_sql(ValueRef::Integer(42)), json!(42));
        assert_eq!(from_sql(ValueRef::Real(0.5)), json!(0.5));
        assert_eq!(from_sql(ValueRef::Text(b"hi")), json!("hi"));
        assert_eq!(from_sql(ValueRef::Blob(b"foo")), json!({ "$b64": "Zm9v" }));
        // NaN has no JSON representation; it degrades to null rather than a lie.
        assert_eq!(from_sql(ValueRef::Real(f64::NAN)), Value::Null);
    }
}
