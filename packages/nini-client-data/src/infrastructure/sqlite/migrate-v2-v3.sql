-- client-data · SQLite v2 → v3, offline (rebuild, not in place)
-- ---------------------------------------------------------------------------
-- GENERATED from schema.sql — edit schema.sql and re-run
--   node packages/nini-client-data/scripts/emit-sql-assets.mjs
--
-- Behaviour matches the IndexedDB v3 upgrade exactly: every host-scoped
-- store is dropped and recreated (v3 changes their key path, so there is no
-- in-place conversion), while the four account-wide stores stay untouched.
-- `keys` must survive: deleting it would make the existing ciphertext
-- undecryptable. Run against a stopped database; it is idempotent.
--
-- No pragma is set here: `journal_mode` etc. belong to the driver that opens
-- the file (a browser VFS may not support WAL at all). The runtime path runs
-- these same statements through `SqlExecutor.begin()/commit()`.
-- ---------------------------------------------------------------------------

BEGIN IMMEDIATE;

-- 0. `meta` survives the rebuild, so its v2 column affinity (TEXT) would
--    turn the numeric schema_version into the string '3'. SQLite cannot alter
--    a column type, so rebuild the (tiny) table around the same rows. This
--    keeps `meta.schema_version === 3` true on a migrated file, exactly as on
--    a fresh one.
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta_v3 (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
DELETE FROM meta_v3;
INSERT INTO meta_v3 (key, value) SELECT key, value FROM meta;
DROP TABLE meta;
ALTER TABLE meta_v3 RENAME TO meta;

-- 1. drop the 17 rebuilt stores (v2 key path is the raw business key)
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS parts;
DROP TABLE IF EXISTS session_runtime;
DROP TABLE IF EXISTS turns;
DROP TABLE IF EXISTS history;
DROP TABLE IF EXISTS permissions;
DROP TABLE IF EXISTS queue_items;
DROP TABLE IF EXISTS stream_cursors;
DROP TABLE IF EXISTS drafts;
DROP TABLE IF EXISTS read_cursors;
DROP TABLE IF EXISTS scroll_anchors;
DROP TABLE IF EXISTS favorites;
DROP TABLE IF EXISTS recent_sessions;
DROP TABLE IF EXISTS outbox;
DROP TABLE IF EXISTS user_actions;
DROP TABLE IF EXISTS mismatches;

-- 2. recreate them at v3 (identical DDL to schema.sql — asserted by tests)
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

-- 3. stamp the version. `meta` is the runtime contract (IndexedDB writes the
--    same key, as the number 3); `user_version` is the one a bare sqlite3
--    shell can see without knowing the meta table.
INSERT INTO meta (key, value) VALUES ('schema_version', 3)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value;
PRAGMA user_version = 3;

COMMIT;
