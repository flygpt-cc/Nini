# nini-client-db

Thin, synchronous **executor** for the client-data SQLite store. Not an ORM.

Part of ADR 0049: the semantics of the store live in TypeScript, and SQL stays
"dumb". Every derived column — `storage_key`, `host_id`, `part_seq`,
`identity_key` — is computed by the JS adapter and arrives as a **parameter**.
This crate binds parameters, runs SQL, and maps rows back to JSON.

## Toolchain

`rust-version = "1.89"` — set by `rusqlite` 0.43, which declares
`rust-version = "1.89.0"`. Check it with `cargo metadata | jq` or
`cargo tree -i rusqlite`; do not lower it to match the desktop crate.

The pragmas (`journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=5000`,
`foreign_keys=ON`) are applied by `Db::open`, **not** by `schema.sql`: the file
is shared with the browser/WASM executor, whose `opfs-sahpool` VFS cannot do
WAL. Each executor owns its connection settings.

## Encryption

The store is **SQLCipher**, not plaintext SQLite. `rusqlite` is built with
`bundled-sqlcipher-vendored-openssl` (mutually exclusive with `bundled`), so the
amalgamation and OpenSSL are compiled in — no system libsqlite3, no libcrypto
drift, and FTS5 is still enabled (the storage layer's search capability).

Every open does, in order:

1. `PRAGMA key = "x'<64 hex>'"` — a raw 32-byte key, no KDF, no passphrase;
2. `PRAGMA cipher_version` — empty (or zero rows) ⇒ `Error::CipherUnavailable`,
   because a build without SQLCipher would otherwise "succeed" and write plaintext;
3. the first real read (`PRAGMA user_version`) — on a **non-empty** file this is
   where a legacy plaintext store or a different key surfaces as
   `Error::EncryptedStoreMismatch`. The file is left untouched: migration is a
   separate, user-visible step, never a startup guess.

| what | value |
| --- | --- |
| key | 32 random bytes (`getrandom`), 64 lowercase hex |
| macOS | Keychain generic password, service `cc.flygpt.nini.client-data`, account `db-key` (created on first launch) |
| Windows | Credential Manager generic credential (`CRED_TYPE_GENERIC`, `CRED_PERSIST_LOCAL_MACHINE`): `TargetName` `cc.flygpt.nini.client-data`, `UserName` `db-key` |
| Linux | Secret Service (`org.freedesktop.secrets`) item in the default collection: attributes `service=cc.flygpt.nini.client-data`, `account=db-key`, label `nini client-data db-key`, content type `text/plain` (DH-encrypted session) |
| other | `Error::KeyUnavailable`, no plaintext fallback |
| missing/unavailable keystore | `Error::KeyUnavailable` (Windows API error, locked collection, no D-Bus session, 15 s timeout) |
| tests | `Db::open_with_key` / `Db::open_in_memory()` — a fresh key per in-memory database, so no test touches the OS keystore |

`Db::open` is the production entry point (OS keystore); `Db::open_with_key` is the
injection point for tests and migration tools.

## Schema

`schema.sql` is not in this crate. `build.rs` copies
[`packages/nini-client-data/src/infrastructure/sqlite/schema.sql`](../../nini-client-data/src/infrastructure/sqlite/schema.sql)
into `$OUT_DIR` and the crate embeds it with
`include_str!(concat!(env!("OUT_DIR"), "/schema.sql"))`, with
`cargo:rerun-if-changed` on the original file. One source of truth, no copies.

Two consequences:

* editing the schema rebuilds this crate automatically;
* `tests/schema.rs` re-reads the file **at runtime** and fails if the embedded
  copy is stale.

> **Publishing TODO.** A path `../nini-client-data/…` does not exist on
> crates.io. Before publishing, vendor `schema.sql` into the crate
> (`include = [..., "schema.sql"]`) and read it from `CARGO_MANIFEST_DIR` with
> the `OUT_DIR` path as a fallback. Deliberately **not** done yet — a second copy
> in the tree would drift from the source of truth with nobody noticing.

## API

```rust
let db = Db::open("/path/client-data.sqlite3")?; // keychain key + dirs + pragmas (SQLCipher)
db.apply_schema()?;                              // idempotent, user_version = SCHEMA_VERSION
db.exec("PRAGMA optimize")?;                     // statements without params
let rows = db.all("SELECT * FROM parts WHERE host_id = ?1", &[json!("host0")])?;
let changed = db.run("DELETE FROM parts WHERE host_id = ?1", &[json!("host0")])?;
let total = db.batch(&[(sql, params), (sql, params)])?; // one transaction
println!("{}", db.cipher_version()?);            // e.g. "4.20.0 community"
```

`apply_schema` creates the schema only on a file at `user_version = 0` or at
`SCHEMA_VERSION`+. That constant is **generated at build time** by `build.rs`
from `packages/nini-client-data/src/kernel/schema-version.ts` (and cross-checked
against the `SQLite schema v<n>` header of `schema.sql`); the crate holds no
literal of its own, so it cannot fall a version behind the TypeScript adapters
again. A file at an **older non-zero** version (v2) is refused with
`Error::MigrationRequired`: the v2→v3 rebuild (17 tables dropped and recreated)
is the JS adapter's job, and `CREATE … IF NOT EXISTS` cannot do it.

Pragmas applied on open: `journal_mode=WAL`, `synchronous=NORMAL`,
`busy_timeout=5000`, `foreign_keys=ON`.

## Value mapping

| JSON parameter | SQLite |
| --- | --- |
| `null` | `NULL` |
| `true` / `false` | `1` / `0` |
| integer in `i64` | `INTEGER` |
| integer > `i64::MAX` | **error** (`Error::IntegerOutOfRange`), never truncated |
| float | `REAL` |
| string | `TEXT` (UTF-8; CJK, emoji and 1 MB values are covered by tests) |
| `{"$b64": "<base64>"}` | `BLOB` |
| other arrays / objects | **error** (`Error::UnsupportedParameter`) |

| SQLite column | JSON |
| --- | --- |
| `NULL` | `null` |
| `INTEGER` | number (`i64`) |
| `REAL` | number (`f64`); `NaN`/`±Inf` → `null` |
| `TEXT` | string (invalid UTF-8 replaced lossily) |
| `BLOB` | `{"$b64": "<base64>"}` — tagged, so it is never mistaken for text |

## Tests

```sh
cargo test                                  # 41 tests, ~20 s (the IPC cost test dominates)
cargo test -- --nocapture --test-threads=1  # prints the measured numbers
```

On a debug build `cargo test` runs in seconds; every timing test prints
`Instant`-based p50/p95 in both profiles (see the slice report).
