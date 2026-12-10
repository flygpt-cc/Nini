//! Copy the shared `schema.sql` into `OUT_DIR` so the crate compiles it with
//! `include_str!` — **always the same file** the TypeScript adapter reads, never
//! a fork of it.
//!
//! `packages/nini-client-data/.../schema.sql` is the single source of truth
//! (ADR 0049). This crate never edits it and never keeps a copy in-tree: the
//! build script is the only bridge, and `cargo:rerun-if-changed` makes a schema
//! edit rebuild the crate.

use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let schema = manifest_dir.join("../nini-client-data/src/infrastructure/sqlite/schema.sql");

    println!("cargo:rerun-if-changed={}", schema.display());
    // `build.rs` itself decides what gets rebuilt; nothing else in the crate
    // changes the embedded SQL.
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

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    fs::write(out_dir.join("schema.sql"), &body).expect("write schema.sql into OUT_DIR");
}
