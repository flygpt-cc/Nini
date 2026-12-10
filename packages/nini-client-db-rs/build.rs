//! Bridge between this crate and the two files TypeScript owns:
//!
//! 1. `packages/nini-client-data/.../schema.sql` is copied into `OUT_DIR` so the
//!    crate compiles it with `include_str!` — **always the same file** the
//!    TypeScript adapter reads, never a fork of it (ADR 0049). This crate never
//!    edits it and never keeps a copy in-tree.
//! 2. `packages/nini-client-data/src/kernel/schema-version.ts` is parsed for the
//!    single `export const SCHEMA_VERSION = <n>;` line, and the number is emitted
//!    as `GENERATED_SCHEMA_VERSION` into `OUT_DIR/schema_version.rs`.
//!
//! # Why the version is derived instead of written here
//!
//! It used to be `pub const SCHEMA_VERSION: i64 = 3;` in `src/lib.rs` while the
//! TypeScript constant had already moved to 4. `build.rs` embedded the *v4*
//! `schema.sql`, then `apply_schema` stamped `PRAGMA user_version = 3` on the
//! fresh database — so the JS migration ladder (`oldVersion < 4`) treated a
//! brand-new v4 database as an old one and ran a rebuild over it. That is a
//! data-loss path, not a cosmetic mismatch.
//!
//! Deriving the number at build time makes the drift impossible to ship: a
//! `schema-version.ts` shape the parser does not understand is a **build
//! failure**, not a quiet fallback to some default.

use std::env;
use std::fs;
use std::path::PathBuf;

/// The declaration this crate knows how to read. Anything else is a build error.
const VERSION_DECL: &str = "export const SCHEMA_VERSION";

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let schema = manifest_dir.join("../nini-client-data/src/infrastructure/sqlite/schema.sql");
    let version_ts = manifest_dir.join("../nini-client-data/src/kernel/schema-version.ts");

    println!("cargo:rerun-if-changed={}", schema.display());
    println!("cargo:rerun-if-changed={}", version_ts.display());
    // `build.rs` itself decides what gets rebuilt; nothing else in the crate
    // changes the embedded SQL or the generated version.
    println!("cargo:rerun-if-changed=build.rs");

    let body = fs::read_to_string(&schema).unwrap_or_else(|error| {
        panic!(
            "nini-client-db: cannot read the shared schema at {} ({error}).\n\
             This crate depends on packages/nini-client-data being present; \
             see Cargo.toml [package.metadata.nini] for the vendoring TODO.",
            schema.display()
        )
    });

    // Cheap staleness guard: an empty schema would silently produce a database
    // with no tables, which is worse than a build failure.
    if !body.contains("CREATE TABLE") {
        panic!(
            "nini-client-db: {} has no CREATE TABLE — refusing to embed it",
            schema.display()
        );
    }

    let version_source = fs::read_to_string(&version_ts).unwrap_or_else(|error| {
        panic!(
            "nini-client-db: cannot read the shared schema version at {} ({error}).\n\
             The version is a single source of truth in TypeScript; this crate \
             derives its constant from it and has no fallback.",
            version_ts.display()
        )
    });
    let version = extract_schema_version(&version_source, &version_ts);

    // Second anchor, also TypeScript-owned: the header of `schema.sql` names the
    // DDL's own version. The number and the DDL have to move together — a bump
    // of `schema-version.ts` alone would make this crate stamp a version whose
    // schema it does not actually have, which is the same class of bug
    // (migration ladder sees a lie) that the hardcoded 3 caused.
    let schema_version = extract_embedded_schema_version(&body, &schema);
    if schema_version != version {
        panic!(
            "nini-client-db: schema version drift.\n  {} says {version}\n  {} declares v{schema_version}\n\
             These two TypeScript-owned files must be bumped in the same commit. Refusing to \
             generate a schema version the embedded DDL disagrees with.",
            version_ts.display(),
            schema.display()
        );
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    fs::write(out_dir.join("schema.sql"), &body).expect("write schema.sql into OUT_DIR");
    fs::write(
        out_dir.join("schema_version.rs"),
        format!(
            "/// Derived at build time from `packages/nini-client-data/src/kernel/schema-version.ts`\n\
             /// by `build.rs` — do not edit, and do not add a second copy of this number.\n\
             pub const GENERATED_SCHEMA_VERSION: i64 = {version};\n"
        ),
    )
    .expect("write schema_version.rs into OUT_DIR");
}

/// Pull `<n>` out of exactly one `export const SCHEMA_VERSION = <n>;` line.
///
/// Strict on purpose (this is the guard against drift, so it must not guess):
/// * a line that starts the declaration but does not parse is a hard error — a
///   refactor of `schema-version.ts` must be noticed, not skipped;
/// * zero matches and two-or-more matches are both hard errors — "which one is
///   the version" is not a question a build script may answer by picking one.
fn extract_schema_version(source: &str, path: &std::path::Path) -> i64 {
    let mut values: Vec<i64> = Vec::new();
    let mut malformed: Vec<String> = Vec::new();

    for (index, raw) in source.lines().enumerate() {
        let line = raw.trim();
        let Some(tail) = line.strip_prefix(VERSION_DECL) else {
            continue;
        };
        match parse_declaration_tail(tail) {
            Some(value) => values.push(value),
            None => malformed.push(format!("  line {}: `{}`", index + 1, line)),
        }
    }

    if !malformed.is_empty() {
        panic!(
            "nini-client-db: {} changed shape; expected exactly one `export const \
             SCHEMA_VERSION = <n>;` but found {} declaration(s) that do not parse:\n{}\n\
             Fix the TypeScript declaration or update `extract_schema_version` in \
             packages/nini-client-db-rs/build.rs — there is deliberately no fallback.",
            path.display(),
            malformed.len(),
            malformed.join("\n")
        );
    }

    match values.len() {
        1 => values[0],
        0 => panic!(
            "nini-client-db: {} changed shape; expected exactly one `export const \
             SCHEMA_VERSION = <n>;` and found none. The Rust adapter derives its \
             schema version from that line (single source of truth), so there is \
             nothing to fall back to.",
            path.display()
        ),
        count => panic!(
            "nini-client-db: {} declares `export const SCHEMA_VERSION` {count} times \
             ({values:?}); expected exactly one. A build script must not pick a winner.",
            path.display()
        ),
    }
}

/// `= 4;` (whitespace tolerant on both sides) → `Some(4)`.
fn parse_declaration_tail(tail: &str) -> Option<i64> {
    let tail = tail.trim_start().strip_prefix('=')?;
    let tail = tail.trim_start();
    let digits_len = tail.bytes().take_while(u8::is_ascii_digit).count();
    if digits_len == 0 {
        return None;
    }
    let (digits, rest) = tail.split_at(digits_len);
    if !rest.trim_start().starts_with(';') {
        return None;
    }
    digits.parse().ok()
}

/// Pull `<n>` out of the single `-- client-data · SQLite schema v<n>` header line
/// of `schema.sql`.
///
/// Same strictness rule as [`extract_schema_version`]: one marker, or the build
/// stops. The header is prose the file's owners maintain; if it is reworded the
/// parser must be updated deliberately rather than silently skipping the check.
fn extract_embedded_schema_version(body: &str, path: &std::path::Path) -> i64 {
    const MARKER: &str = "SQLite schema v";
    let mut values: Vec<i64> = Vec::new();
    for (index, raw) in body.lines().enumerate() {
        let line = raw.trim();
        // Only a SQL comment line can carry it; DDL must not be able to fake it.
        if !line.starts_with("--") {
            continue;
        }
        let Some(at) = line.find(MARKER) else {
            continue;
        };
        let tail = &line[at + MARKER.len()..];
        let digits_len = tail.bytes().take_while(u8::is_ascii_digit).count();
        if digits_len == 0 {
            panic!(
                "nini-client-db: {} changed shape; expected the header line \
                 `-- client-data · SQLite schema v<n>` but line {} is `{line}`.",
                path.display(),
                index + 1
            );
        }
        values.push(tail[..digits_len].parse::<i64>().expect("ascii digits parse"));
    }
    match values.len() {
        1 => values[0],
        count => panic!(
            "nini-client-db: {} declares a schema version {count} times (found {values:?}); \
             expected exactly one `SQLite schema v<n>` header line.",
            path.display()
        ),
    }
}
