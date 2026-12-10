-- client-data · SQLite schema v5
-- =============================================================================
-- The single source of truth for the local database, shared by:
--
--   * the Node adapter   `storage-sqlite.ts`  (driven by a `SqlExecutor`)
--   * the Tauri adapter  next slice           (`include_str!(schema.sql)`)
--
-- For the 22 business stores it is a 1:1 translation of IndexedDB v3
-- (`storage-indexeddb.ts`: STORE_NAMES + SCHEMA_INDEXES), plus eight
-- SQLite-only host indexes. v4 adds the search side: two partition columns and
-- four `search_*` tables (design §5, ADR-0052). v5 adds the two vector tables
-- (`part_vectors`, `session_vector`, §14.13) and no index.
--
-- Table count 28, index count 28 — the index set is unchanged from v4 (v5 adds
-- two index-less tables). The 28 indexes are the 25 read indexes both ends
-- share + `hosts_slot` (partial UNIQUE) + the two `search_docs` indexes
-- (`host_session`, `storage_key` UNIQUE).
--
-- `parts_fts` is deliberately **not** in this file: it is
-- `CREATE VIRTUAL TABLE … USING fts5(…, tokenize='trigram')`, which only exists
-- on a build compiled with FTS5 + trigram. Creating it here would make
-- `open()` fail on a build without the module; it is created by
-- `applyCapabilities()` after the probe instead (§5.3, P0-1).
--
-- **Invariant — every statement in this file is repeatable (§5.0).**
-- `applySchema()` runs this whole file on every `open()` and doubles as the
-- "heal a half-created database" path, so only `CREATE … IF NOT EXISTS` is
-- allowed here. `ALTER TABLE`, `DROP`, `UPDATE` and any data backfill belong to
-- the migration steps (`migrate-v2-v3.sql`, `migrate-v3-v4.sql`): one
-- non-idempotent line here makes the **second** `open()` throw, which is the
-- "the app does not start" failure v4 was reviewed on three times. It is also
-- why v3 → v4 is a wipe-rebuild instead of `ALTER TABLE … ADD COLUMN` (§5.4).
--
-- Row shape
-- ---------
--   `<key> [PRIMARY KEY]  host_id  doc TEXT NOT NULL  <materialised columns>`
--
-- **The columns are the authority; `doc` is the safety net** (T624, gap G). A
-- field that has a column is owned by the write path and by the table's UPSERT:
-- the column is what SQL filters and orders by, what a read returns, and what a
-- merge rewrites. `doc` is written for every row and read back as the *base* of
-- the document — it exists to keep the fields this schema does not know about (a
-- protocol field added later, `deleted`, `rev`, a nested `state`), so a schema
-- one revision behind does not silently drop data. On read the columns
-- **overwrite** the `doc` fields of the same name (`hydratePart` in
-- `storage-sqlite.ts`), never the reverse.
--
-- They are therefore **not two equal copies of the truth**. If a column and
-- `doc` disagree, the column is right and the code that wrote `doc` is the bug;
-- do not "reconcile" them by preferring the document, and do not add a
-- column-less store as a second authority. `doc` is a container for the
-- unknown, not a competing record.
--
-- Adding a column here is enough for the writer: `#rowValues` fills every column
-- from the document by name, from the table's own column list. Columns that are
-- *not* plain doc fields are called out inline (`part_seq`, `identity_key`,
-- `host_slot`, `alias_ids`).
--
-- Key mapping (identical to IndexedDB):
--   14 STORAGE_KEY_STORES  storage_key = '<host>:<raw>'  (stream_cursors: '<host>')
--   3  outbox/user_actions/mismatches   own primary key + host_id
--   5  keys/meta/user_prefs/projects/hosts   account-wide, no host
--
-- Index names are `<store>_<IndexedDB index name>` (SQLite index names are
-- global), with the **same column list** as the IndexedDB keyPath — every one
-- of them is host-prefixed so one host's window never scans another's rows.
--
-- The eight `<store>_host_*` indexes below are the exception: IndexedDB v3 has
-- no equivalent (it scans the store), so they are SQLite-only. They exist
-- because every host-scoped read and every `deleteHost` sweep is
-- `… WHERE host_id = ?` (`storage-sqlite.ts:231` / `:563`), and the trailing
-- columns are the store's documented key / order axis (`domain/types.ts`
-- RAW_KEY_PATHS, `query-model.ts` default order) — the prefix a SQL filter
-- pushdown will use. Today the planner uses the `host_id` prefix; the rest of
-- the key costs one more entry per write and nothing to the host query. All of
-- them are `IF NOT EXISTS`, like every statement here: `applySchema()` re-runs
-- this whole file on every open.
-- =============================================================================

-- NOTE — this file is pure DDL. Journal/synchronous/busy-timeout are connection
-- settings owned by each executor (`sqlite/pragmas.ts`): the VFS the WASM build
-- gets (`opfs-sahpool`) does not support WAL, so such a line here would be a
-- platform branch in the one artefact every platform shares. The only statement
-- of that family left anywhere in the SQL is the `user_version` stamp, which is
-- a stored value and lives in the migration.

-- ---------------------------------------------------------------- partitions

CREATE TABLE IF NOT EXISTS sessions (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  id          TEXT,
  updated_at  TEXT,
  pinned_at   TEXT,
  agent_id    TEXT,
  parent_id   TEXT,
  status      TEXT,
  doc         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_host_updated       ON sessions(host_id, updated_at);
CREATE INDEX IF NOT EXISTS sessions_host_pinned        ON sessions(host_id, pinned_at);
CREATE INDEX IF NOT EXISTS sessions_host_agent_updated ON sessions(host_id, agent_id, updated_at);
CREATE INDEX IF NOT EXISTS sessions_host_parent        ON sessions(host_id, parent_id);
CREATE INDEX IF NOT EXISTS sessions_host_status        ON sessions(host_id, status);

CREATE TABLE IF NOT EXISTS messages (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  id          TEXT,
  session_id  TEXT,
  created_at  TEXT,
  seq         INTEGER,
  doc         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_host_session_created ON messages(host_id, session_id, created_at, id);
CREATE INDEX IF NOT EXISTS messages_host_session_seq     ON messages(host_id, session_id, seq);

-- `part_seq` is the numeric suffix of an imported part id (`<message_id>:<n>`)
-- materialised at write time, NULL when the id is not of that shape. It exists
-- because `compareParts`' middle term ("the seq inside the id") is not
-- expressible in SQL: `ORDER BY message_id, part_seq IS NULL, part_seq, id`
-- puts `oc_msg_x:2` before `oc_msg_x:10`, which plain text order gets backwards.
--
-- `identity_key` is UNIQUE. SQLite treats every NULL as distinct inside a
-- unique index, which is exactly IndexedDB's `{ unique: true, sparse: true }`:
-- a part without a recomputable identity (`tool` without `call_id`, unknown
-- type) is simply not indexed and never collides. Never write `''` — that would
-- collide, and `withoutIdentityKey()` (domain/types) is what guarantees it.
--
-- `text` / `state` / `tool` / `alias_ids` are the four fields a merge can
-- change, so they are columns rather than document-only fields: the merge runs
-- as one UPSERT (see `SqliteStorage#upsertPartsSql`), and a rule that lives in
-- SQL is the same rule on Node, Tauri, WASM and React Native. On read they are
-- authoritative — `doc` keeps everything else (`type`, `rev`, `deleted`, …) so
-- a field this schema does not know about is never lost.
--
-- `alias_ids` is a newline-separated list of the ids a merge absorbed — a
-- separator instead of JSON, because appending one id in SQL must not depend on
-- a JSON extension. The reader turns it back into the `alias_ids` array.
--
-- `host_slot` (v4, §5.1): the FTS partition key, so a host's search window is a
-- rowid range and never a cross-host scan. **`NOT NULL` since the resolver
-- landed** (design §5.1.1 P2-4, and the order matters):
--
--   1. the slot *resolver* landed first (`application/host-registry`): a miss
--      allocates inside the same transaction and `#write` resolves the number
--      **once per batch** into `#writeSlot`, which `#rowValues` (still
--      synchronous) binds;
--   2. **then** this column became `NOT NULL` — the reverse order makes
--      `commitEvents` hard-fail on the very first host, because a bind of `NULL`
--      violates the constraint and the *business* write is what fails.
--
-- So "no slot" is not `NULL` here, it is `SLOT_NONE = -1` (explicitly "this host
-- is not indexable"): a message that exists but cannot be searched beats a
-- message that was never stored (§5.1.1). `DEFAULT -1` is the belt to that
-- braces — no write path in `storage-sqlite.ts` omits the column (`#rowValues`
-- throws instead), but a hand-written statement cannot trip `NOT NULL` either.
--
-- D8 follow-up (next card): with the resolver in place the defect predicate
-- narrows from `host_slot IS NULL OR host_slot = -1` to **`host_slot = -1` and
-- the host is indexable**, because `NULL` can no longer occur. Do not narrow D8
-- before this column is `NOT NULL`.
CREATE TABLE IF NOT EXISTS parts (
  storage_key  TEXT PRIMARY KEY,
  host_id      TEXT NOT NULL,
  host_slot    INTEGER NOT NULL DEFAULT -1,
  id           TEXT,
  message_id   TEXT,
  session_id   TEXT,
  part_seq     INTEGER,
  identity_key TEXT,
  text         TEXT,
  state        TEXT,
  tool         TEXT,
  alias_ids    TEXT,
  doc          TEXT NOT NULL
);
-- `parts` carries exactly two indexes, and the one it deliberately does **not**
-- carry is `parts_host_message` — `(host_id, message_id)`:
--
--   * **No read path filters `parts` by `message_id`.** The transcript read is
--     `scan('parts', { equals: { session_id } })` with `ORDER BY message_id, …`,
--     and it already pins the index it uses — `INDEXED BY parts_host_session`
--     (`PARTS_SESSION_INDEX` in `storage-sqlite.ts`). Left to the planner, the
--     `(host_id, message_id)` index once won that query and read the whole host
--     partition, then sorted: 402 ms vs 0.5 ms on 120k rows.
--   * So its only observable effect was **inviting the wrong plan**; everything
--     else was pure write cost. Measured (same harness, same data set, 3 runs,
--     min — in the workstation repository, not here:
--     `docs/nini/search/t618-20261210/index-toggles.json`): dropping it moved
--     the seed by −3.3% and the hot-cache append by **−7.7%** (write throughput
--     +7.7%).
--
-- Do **not** re-add it because it "looks like a custom index somebody forgot":
-- it is not forgotten, it was removed on measurement (T628). An index has to
-- earn its write cost with a read path.
CREATE INDEX IF NOT EXISTS parts_host_session ON parts(host_id, session_id);
CREATE UNIQUE INDEX IF NOT EXISTS parts_identity_key ON parts(identity_key);

CREATE TABLE IF NOT EXISTS session_runtime (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  session_id  TEXT,
  phase       TEXT,
  doc         TEXT NOT NULL
);
-- Read: `scan('session_runtime')` (composition/web.ts:638, shadow snapshot).
-- Key: `session_id` (RAW_KEY_PATHS), so the same index serves a session lookup.
CREATE INDEX IF NOT EXISTS session_runtime_host_session ON session_runtime(host_id, session_id);

CREATE TABLE IF NOT EXISTS turns (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  message_id  TEXT,
  session_id  TEXT,
  started_at  TEXT,
  doc         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS turns_host_session_started ON turns(host_id, session_id, started_at);

CREATE TABLE IF NOT EXISTS history (
  storage_key  TEXT PRIMARY KEY,
  host_id      TEXT NOT NULL,
  session_id   TEXT,
  snapshot_seq INTEGER,
  doc          TEXT NOT NULL
);
-- Read: `scan('history', { equals: { session_id } })` (sync-engine.ts:318).
CREATE INDEX IF NOT EXISTS history_host_session ON history(host_id, session_id);

CREATE TABLE IF NOT EXISTS permissions (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  id          TEXT,
  session_id  TEXT,
  status      TEXT,
  expires_at  TEXT,
  doc         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS permissions_host_session_status ON permissions(host_id, session_id, status);
CREATE INDEX IF NOT EXISTS permissions_host_expires        ON permissions(host_id, expires_at);

CREATE TABLE IF NOT EXISTS queue_items (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  id          TEXT,
  session_id  TEXT,
  position    INTEGER,
  doc         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS queue_items_host_session_position ON queue_items(host_id, session_id, position);

-- The one exemption from `keyOf`: `storage_key` is the host itself (one cursor
-- row per host), so there is no colon to parse.
CREATE TABLE IF NOT EXISTS stream_cursors (
  storage_key   TEXT PRIMARY KEY,
  host_id       TEXT NOT NULL,
  stream_id     TEXT,
  applied_seq   INTEGER,
  persisted_seq INTEGER,
  rebuild_epoch INTEGER,
  mode          TEXT,
  server_id     TEXT,
  gap_from      INTEGER,
  gap_to        INTEGER,
  updated_at    TEXT,
  doc           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS drafts (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  session_id  TEXT,
  updated_at  TEXT,
  doc         TEXT NOT NULL
);
-- Host sweep today (no read call site yet); `session_id` is RAW_KEY_PATHS.
CREATE INDEX IF NOT EXISTS drafts_host_session ON drafts(host_id, session_id);

CREATE TABLE IF NOT EXISTS read_cursors (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  session_id  TEXT,
  updated_at  TEXT,
  doc         TEXT NOT NULL
);
-- Host sweep today (no read call site yet); `session_id` is RAW_KEY_PATHS.
CREATE INDEX IF NOT EXISTS read_cursors_host_session ON read_cursors(host_id, session_id);

CREATE TABLE IF NOT EXISTS scroll_anchors (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  anchor_key  TEXT,
  updated_at  TEXT,
  doc         TEXT NOT NULL
);
-- Host sweep today (no read call site yet); `anchor_key` is RAW_KEY_PATHS.
CREATE INDEX IF NOT EXISTS scroll_anchors_host_anchor ON scroll_anchors(host_id, anchor_key);

CREATE TABLE IF NOT EXISTS favorites (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  message_id  TEXT,
  session_id  TEXT,
  created_at  TEXT,
  doc         TEXT NOT NULL
);
-- A favourite is fetched by `storage_key` (PK); its list shape is the one the
-- transcript already uses — per session, newest first (`messages_host_session_created`).
CREATE INDEX IF NOT EXISTS favorites_host_session_created ON favorites(host_id, session_id, created_at);

CREATE TABLE IF NOT EXISTS recent_sessions (
  storage_key TEXT PRIMARY KEY,
  host_id     TEXT NOT NULL,
  session_id  TEXT,
  opened_at   TEXT,
  doc         TEXT NOT NULL
);
-- The only order this store has: "recent" = `opened_at` desc.
CREATE INDEX IF NOT EXISTS recent_sessions_host_opened ON recent_sessions(host_id, opened_at);

-- ------------------------------------------------- keyed + host_id (3 stores)

CREATE TABLE IF NOT EXISTS outbox (
  client_request_id TEXT PRIMARY KEY,
  host_id           TEXT NOT NULL,
  status            TEXT,
  next_retry_at     TEXT,
  session_id        TEXT,
  doc               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_host_status_retry ON outbox(host_id, status, next_retry_at);
CREATE INDEX IF NOT EXISTS outbox_host_session      ON outbox(host_id, session_id);

CREATE TABLE IF NOT EXISTS user_actions (
  id         TEXT PRIMARY KEY,
  host_id    TEXT NOT NULL,
  kind       TEXT,
  created_at TEXT,
  doc        TEXT NOT NULL
);
-- `id` is the PK, so the read axis is the same as `mismatches`: filter by kind,
-- page by `created_at` (`domain/query-model.ts` default order).
CREATE INDEX IF NOT EXISTS user_actions_host_kind_created ON user_actions(host_id, kind, created_at);

CREATE TABLE IF NOT EXISTS mismatches (
  id         TEXT PRIMARY KEY,
  host_id    TEXT NOT NULL,
  store      TEXT,
  entity_id  TEXT,
  created_at TEXT,
  doc        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS mismatches_host_store_entity ON mismatches(host_id, store, entity_id);
CREATE INDEX IF NOT EXISTS mismatches_host_created      ON mismatches(host_id, created_at);

-- -------------------------------------------------- account-wide (4 + registry)

-- Never rebuilt by a schema migration and never cleared by `deleteHost`:
-- deleting `keys` would make the existing ciphertext undecryptable (§6.6).
CREATE TABLE IF NOT EXISTS keys (
  key_id TEXT PRIMARY KEY,
  doc    TEXT NOT NULL
);

-- `value` is INTEGER on purpose: `schema_version` is a **number** on every
-- implementation (IndexedDB stores a number, and a strict `===` against the
-- shared `SCHEMA_VERSION` must hold). SQLite's INTEGER affinity keeps
-- non-numeric values (ops-gate writes `'shadow'`) intact as TEXT, so this is a
-- type hint for the version row, not a restriction.
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_prefs (
  scope_key  TEXT PRIMARY KEY,
  updated_at TEXT,
  doc        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id         TEXT PRIMARY KEY,
  updated_at TEXT,
  doc        TEXT NOT NULL
);

-- Host registry (§6.2 v3): one row per host ever written to this account DB.
--
-- v4 adds the three columns the search partition needs (§5.1). `slot` stays
-- **NULLable while `parts.host_slot` is `NOT NULL`**, and that asymmetry is
-- deliberate (§5.1.1):
--
--   * `hosts.slot` is written by the generic account-wide upsert whenever a
--     caller does `put('hosts', [{ host_id }])` (the storage contract does), and
--     that bind is `NULL` for a column the document does not carry — a `NOT
--     NULL` here would make that write fail in a slice that is not about hosts.
--   * The two values mean different things and both are needed:
--       NULL = "no slot has ever been assigned" (the resolver allocates then),
--       -1   = `SLOT_NONE` = "registered, and not indexable" (space full).
--     Collapsing them would make a full slot space indistinguishable from an
--     unregistered host and re-allocate on every write.
--   * The allocator owns the column: `#upsertSql` writes `slot`/`data_epoch`/
--     `deleting_at` as `coalesce(excluded.x, x)` for this table, so a plain
--     `put('hosts', …)` can no longer erase an assigned slot (it did; that is
--     the bug `scripts/host-slot.test.mjs` pins).
--
--   slot        real slot ∈ [0, 1024) once assigned. `-1` = SLOT_NONE (this
--               host is not indexable); NULL = "no slot written yet", which the
--               resolver treats as unassigned. `hosts_slot` below only
--               constrains real slots, so any number of `-1`/NULL rows coexist.
--   data_epoch  `needs_resync(host) := hosts.data_epoch < meta.data_epoch`
--               (§13.6). A derived predicate, not a boolean key, so the same
--               carrier both sets and clears it. NULL reads as 0.
--   deleting_at non-NULL = `deleteHost` started and has not finished sweeping;
--               the D13 tombstone that keeps the slot from being reissued.
--
-- `hosts` is part of the v3 → v4 wipe, and this is why: a v3 file already has
-- this table *without* a `slot` column, so `CREATE UNIQUE INDEX … ON hosts(slot)`
-- would throw on it — inside `applySchema()`'s single transaction, on every
-- `open()`. `ALTER TABLE` is not an option (§5.0). The v3 shape is one command
-- away:
--
--   git show 90564fa:packages/nini-client-data/src/infrastructure/sqlite/schema.sql
--
--     -- Host registry (§6.2 v3): one row per host ever written to this account DB.
--     hosts(host_id TEXT PRIMARY KEY, doc TEXT NOT NULL)
--
-- no `slot`, no `data_epoch`, no index on the table at all. That is the P0:
-- keeping `hosts` in the retained set would leave that table in place and the
-- partial unique index below would fail on every open.
CREATE TABLE IF NOT EXISTS hosts (
  host_id     TEXT PRIMARY KEY,
  slot        INTEGER,
  data_epoch  INTEGER,
  deleting_at TEXT,
  doc         TEXT NOT NULL
);
-- Partial UNIQUE: only real slots are constrained; `SLOT_NONE` (-1) and NULL are
-- excluded, so many non-indexable hosts may exist. Without `WHERE slot >= 0`
-- the second unindexable host would collide with the first.
CREATE UNIQUE INDEX IF NOT EXISTS hosts_slot ON hosts(slot) WHERE slot >= 0;

-- ------------------------------------------------------- search side (v4, §5.2)
--
-- Four **plain** tables. The one virtual table of the search design
-- (`parts_fts`) is created by `applyCapabilities()` after the FTS5 probe, never
-- here (§5.3) — see the header.
--
-- The split is the whole crash story of §10: `search_sessions` is the per-session
-- ledger (what the indexer believes), `search_dirty` is the write-behind mark
-- (what the writer knows but the indexer may not), `search_docs` is the rowid
-- map (the only place a partitioned `fts_rowid` can be joined back to a
-- `storage_key`), `search_slots` is the per-host rowid allocator. Because the
-- FTS write and the `search_docs` insert are **not** in one transaction (an FTS5
-- table cannot take part), the differences between them are what D3/D10/D11
-- measure — the ledger is not a cache of the FTS table, it is the other half of
-- a two-phase write.
--
-- `search_docs.fts_rowid >= 0` is not decoration: `slot * 2**40 + local` is
-- computed with `Math.floor` in JS and truncation in SQL, and a negative rowid
-- would make the two disagree (D12's whole point is that the partition key is
-- computed once, in one place).
--
-- `search_sessions.attempts` counts consecutive failures / D9 resets; `>= 3`
-- turns the session into `status='error'` so a hot session cannot be reset to
-- `building` forever (P2-1).
CREATE TABLE IF NOT EXISTS search_sessions (
  host_id      TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  status       TEXT NOT NULL,          -- pending|requested|building|indexed|evicted|error
  indexed_rev  INTEGER NOT NULL DEFAULT 0,
  fts_rows     INTEGER NOT NULL DEFAULT 0,
  source_parts INTEGER NOT NULL DEFAULT 0,
  source_hash  TEXT,
  generation   INTEGER NOT NULL DEFAULT 0,
  indexed_at   TEXT,
  last_error   TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (host_id, session_id)
);

CREATE TABLE IF NOT EXISTS search_dirty (
  host_id    TEXT NOT NULL,
  session_id TEXT NOT NULL,
  rev        INTEGER NOT NULL,
  marked_at  TEXT NOT NULL,
  PRIMARY KEY (host_id, session_id)
);

CREATE TABLE IF NOT EXISTS search_docs (
  fts_rowid   INTEGER PRIMARY KEY CHECK (fts_rowid >= 0),
  host_slot   INTEGER NOT NULL CHECK (host_slot >= -1),
  host_id     TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  indexed_at  TEXT,
  build_rev   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS search_docs_host_session ON search_docs(host_id, session_id);
-- One part may own at most one rowid: the unique key is what turns a double
-- index of the same row into a constraint error instead of a silent duplicate.
CREATE UNIQUE INDEX IF NOT EXISTS search_docs_storage_key ON search_docs(storage_key);

CREATE TABLE IF NOT EXISTS search_slots (
  host_id    TEXT PRIMARY KEY,
  slot       INTEGER NOT NULL,
  next_local INTEGER NOT NULL DEFAULT 0
);

-- --------------------------------------------------- vectors (v5, §14.13)
--
-- The semantic-search side: one embedding per `parts` row and one per session.
-- Both are **derived, rebuildable** data — always recomputable from the text of
-- a `parts` row — so a wipe of a host's history may drop them alongside it, and
-- they appear in the v3 → v4 rebuild's drop list for exactly that reason.
--
-- `model` is part of the PRIMARY KEY, never an updated-in-place column: a
-- re-embed with a different model is a **new row**, so the old vector stays
-- until the new model has backfilled every part (§14.13 #4). Overwriting would
-- make a half-finished model switch silently lose recall for every row it had
-- not reached yet.
--
-- `vec` is a BLOB of little-endian float32 — a shape every end can read and
-- write with a plain DataView (Node, the Rust adapter, the browser wasm build).
-- `dim` is stored rather than inferred from `length(vec) / 4`, and `norm` is
-- stored rather than recomputed so a recall pass is a dot product plus one
-- divide instead of a per-query square root over the whole vector.
--
-- `part_vectors.storage_key` is the row's `<host>:<raw>` key (the same shape
-- `parts.storage_key` uses), so a session's parts are `… WHERE storage_key IN`.
--
-- `session_vector.source_count` is the number of part vectors averaged into
-- `vec`. An incremental mean update needs it (`mean' = (mean*n + v)/(n+1)`);
-- without it the only way to move the mean is a full rescan of the session.
--
-- No indexes, on purpose: recall reads the session vectors by host (a small
-- table, a host scan) and a session's part vectors by `storage_key` (the PK's
-- leading column). An index has to earn its write cost with a read path — the
-- rule T628 applied to `parts` — and neither of these has a path yet.
CREATE TABLE IF NOT EXISTS part_vectors (
  storage_key TEXT NOT NULL,
  model       TEXT NOT NULL,
  dim         INTEGER NOT NULL,
  vec         BLOB NOT NULL,
  norm        REAL NOT NULL,
  updated_at  TEXT,
  PRIMARY KEY (storage_key, model)
);

CREATE TABLE IF NOT EXISTS session_vector (
  host_id      TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  model        TEXT NOT NULL,
  dim          INTEGER NOT NULL,
  vec          BLOB NOT NULL,
  norm         REAL NOT NULL,
  source_count INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT,
  PRIMARY KEY (host_id, session_id, model)
);
