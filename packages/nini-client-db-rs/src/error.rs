//! Errors returned by [`crate::Db`].
//!
//! One enum, no `Box<dyn Error>`: the Tauri layer flattens it with `Display`
//! (`Result<T, String>` on the command surface) and tests match on the variants
//! they care about (integer overflow, unsupported parameter type).

use std::fmt;

/// Everything `nini-client-db` can fail with.
#[derive(Debug)]
pub enum Error {
    /// SQLite returned an error (syntax, constraint, busy, …).
    Sqlite(rusqlite::Error),
    /// A `TEXT`/`doc` value that is not valid UTF-8 (SQLite does not enforce it).
    /// Reported instead of silently replacing bytes when it happens on input.
    Utf8(std::str::Utf8Error),
    /// A parameter was a JSON integer that does not fit SQLite's `i64`.
    /// Returned instead of truncating: an id that silently changes value is the
    /// worst possible failure for a local mirror.
    IntegerOutOfRange(String),
    /// A parameter had no SQLite counterpart (JSON array / object that is not
    /// the `{"$b64": "…"}` blob envelope).
    UnsupportedParameter(String),
    /// The file is at an older, **non-zero** `user_version`. The shared DDL is
    /// all `CREATE … IF NOT EXISTS`, so applying it to a v2 file would leave the
    /// v2 layout in place; the v2→v3 rebuild (17 tables dropped and recreated)
    /// lives in the JS adapter and must run first. Refusing here is the honest
    /// answer — stamping 3 would make the JS side skip its migration.
    MigrationRequired {
        /// `user_version` found in the file.
        found: i64,
        /// `user_version` this crate applies once it owns the migration.
        expected: i64,
    },
    /// The mutex around the `Connection` was poisoned by a panicking caller.
    Poisoned,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Sqlite(error) => write!(f, "sqlite: {error}"),
            Error::Utf8(error) => write!(f, "utf8: {error}"),
            Error::IntegerOutOfRange(text) => {
                write!(f, "integer out of range for SQLite INTEGER (i64): {text}")
            }
            Error::MigrationRequired { found, expected } => write!(
                f,
                "database is at user_version {found}, this build expects {expected}; \
                 run the client-data JS migration first (Rust only applies the DDL)"
            ),
            Error::UnsupportedParameter(text) => write!(f, "unsupported parameter: {text}"),
            Error::Poisoned => f.write_str("connection mutex poisoned"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Error::Sqlite(error) => Some(error),
            Error::Utf8(error) => Some(error),
            _ => None,
        }
    }
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Error::Sqlite(error)
    }
}

impl From<std::str::Utf8Error> for Error {
    fn from(error: std::str::Utf8Error) -> Self {
        Error::Utf8(error)
    }
}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Error::Sqlite(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
            Some(error.to_string()),
        ))
    }
}

/// Crate-local result alias.
pub type Result<T> = std::result::Result<T, Error>;
