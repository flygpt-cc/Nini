-- client-data · SQLite schema v3
-- =============================================================================
-- The single source of truth for the local database, shared by:
--
--   * the Node adapter   `storage-sqlite.ts`  (driven by a `SqlExecutor`)
--   * the Tauri adapter  next slice           (`include_str!(schema.sql)`)
--
-- It is a 1:1 translation of IndexedDB v3 (`storage-indexeddb.ts`: STORE_NAMES
-- + SCHEMA_INDEXES), plus eight SQLite-only host indexes. Table count 22,
-- index count 26 (18 from IndexedDB + 8 host indexes, see below).
--
-- Row shape
-- ---------
--   `<key> [PRIMARY KEY]  host_id  doc TEXT NOT NULL  <materialised columns>`
--
-- `doc` is the authoritative document (protocol fields + `host_id` +
-- `storage_key`); the typed columns beside it are **derived from `doc` at write
-- time** (`SqliteStorage#rowValues` fills each column from the document by name,
-- from the table's own column list). Adding a column here is therefore enough:
-- the writer picks it up with no TypeScript change. Columns that are *not* plain doc
-- fields are called out inline (`part_seq`, `identity_key`).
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
CREATE TABLE IF NOT EXISTS parts (
  storage_key  TEXT PRIMARY KEY,
  host_id      TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS parts_host_message ON parts(host_id, message_id);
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

-- `value` is INTEGER on purpose: `schema_version` is the number 3 on every
-- implementation (IndexedDB stores a number, and `=== 3` must hold). SQLite's
-- INTEGER affinity keeps non-numeric values (ops-gate writes `'shadow'`) intact
-- as TEXT, so this is a type hint for the version row, not a restriction.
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
CREATE TABLE IF NOT EXISTS hosts (
  host_id TEXT PRIMARY KEY,
  doc     TEXT NOT NULL
);
