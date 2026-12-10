import type { HostStorage, StoragePort } from '../domain/ports';
import { advanceCursorDoc, clampCursorDoc, emptyCursorDoc } from '../domain/cursor';
import { applyLimit, matchesQuery } from '../domain/scan';
import type {
  AccountScope,
  CursorDoc,
  HostId,
  Mutation,
  ScanQuery,
  SessionBundle,
  StoreName,
} from '../domain/types';
import {
  docKey,
  emptyPartIdentityStats,
  HOST_SCOPED_STORES,
  KEY_PATHS,
  RAW_KEY_PATHS,
  STORAGE_KEY_STORES,
  STREAM_ID,
  keyOf,
  partIdentityKey,
  withoutIdentityKey,
} from '../domain/types';
import type { PartIdentityStats } from '../domain/types';
import { normalizeTimestamps } from '../kernel/timestamps';
// The slot allocator lives in `application/` (§7.2: `host-registry` is the only
// module that decides a slot). This is the single edge from the SQLite adapter
// to it, and it is deliberate: the alternative — a second copy of the allocator
// SQL here — is exactly the "two places each compute the number" failure D12
// measures. The arrow points one way (`application` → `infrastructure/sqlite`
// types only), so there is no cycle.
import { MAX_SLOTS, ensureHostSlot } from '../application/host-registry';
import type { HostSlotEvent } from '../application/host-registry';
import { sortMessages, sortParts } from './storage-memory';
import type { SqlExecutor, SqlValue } from './sqlite/executor';
import { atomically } from './sqlite/executor';
import { SQLITE_SCHEMA_VERSION, ensureSchema } from './sqlite/migrate';
import { partSeqOf } from './sqlite/part-seq';

type Doc = Record<string, unknown>;

/**
 * Rows per `INSERT` statement. The real cap is SQLite's variable limit, so the
 * chunk is `min(500, 30000 / columns)`: 500 × 14 columns = 7000 binds, well
 * inside the default 32766, and 5000 parts become 10 statements instead of
 * 5000 round trips (the difference between a rebuild that finishes and one that
 * does not — see the timing in the slice report).
 */
const MAX_ROWS_PER_STATEMENT = 500;
const MAX_PARAMS_PER_STATEMENT = 30_000;

/**
 * The `parts` fields that live in columns rather than in `doc`.
 *
 * The key columns are here for the same reason as the merge fields: a merge keeps
 * the *existing* row's `id`/`storage_key` (SQL simply does not write them), so a
 * document read back from `doc` would carry the loser's id. Columns are the
 * authority; `doc` keeps everything else (`type`, `rev`, `deleted`, …), so a
 * field this schema does not know about still survives a round trip.
 */
const PART_COLUMN_FIELDS = [
  'id',
  'storage_key',
  'host_id',
  'host_slot',
  'identity_key',
  'text',
  'state',
  'tool',
  'alias_ids',
] as const;

/** The subset a merge rewrites inside the UPSERT (the keys are never rewritten). */
const PART_READ_COLUMNS = 'doc, id, storage_key, host_id, identity_key, text, state, tool, alias_ids';

/**
 * Columns whose stored value is **not** a copy of the same-named document field,
 * and therefore must never become a SQL predicate.
 *
 * `#rowValues` writes every plain column as `sqlValue(doc[name])` — those are the
 * ones a `WHERE col = ?` may narrow, because the value SQL compares is exactly
 * the value the JS filter will compare. The columns below are written by the
 * write path instead:
 *
 *   - `part_seq` — `partSeqOf(message_id, id)`; not a document field at all, so
 *     the JS filter compares `undefined` and drops every row;
 *   - `host_slot` — the resolved slot (`SLOT_NONE` when the host is not
 *     indexable), written by the write path from the resolver's answer, never
 *     from the document (§5.1.1: the number has exactly one producer);
 *   - `identity_key` — `partIdentityKey`'s output; the unique column is `NULL`
 *     exactly where the document has no such field, so column and document
 *     disagree where the value is missing;
 *   - `text` / `state` / `tool` / `alias_ids` — the `parts` UPSERT **owns** these
 *     (longer text wins, `coalesce` keeps the old value, `alias_ids` is appended
 *     to), so the column holds the merge's result rather than the arriving
 *     document's field; `alias_ids` also changes shape (newline string vs array);
 *   - `doc` — the document itself, not a field of it.
 *
 * Pushing one of these down could return **fewer** rows than the JS filter. An
 * over-match would be harmless (`matchesQuery` still runs on every returned
 * row), an under-match would silently change the result.
 */
const DERIVED_COLUMNS: ReadonlySet<string> = new Set([
  'doc',
  'part_seq',
  'host_slot',
  'identity_key',
  'text',
  'state',
  'tool',
  'alias_ids',
]);

/**
 * `parts(host_id, session_id)` — the index a per-session transcript read exists
 * for, named explicitly because the planner cannot find it without statistics.
 *
 * `schema.sql` never runs `ANALYZE` and no executor pragma does (`pragmas.ts`),
 * so the planner falls back to its default estimate that `session_id = ?`
 * matches ~10% of the table. That estimate is bad enough that, **once the
 * `ORDER BY` is part of the statement**, it prefers `parts_host_message
 * (host_id = ?)` — read the whole partition in key order, then sort — over the
 * session range. Measured on 120k rows: 402 ms (partition scan) vs 0.5 ms
 * (session range), and `ANALYZE` flips the planner back, which is not something
 * a read path may depend on.
 *
 * `INDEXED BY` carries no semantics: it only names the index whose leading
 * columns the predicate has already pinned (`host_id = ? AND session_id = ?`),
 * so the engine can never read more rows than that range. It is applied for
 * `parts` alone — every other store's read has no `ORDER BY` and already picks
 * its host+session index — and only when a `session_id` equality was pushed.
 */
const PARTS_SESSION_INDEX = 'parts_host_session';

/**
 * `hosts` columns the **registry** owns, not the document (§6.2, design §5.1).
 *
 * The generic upsert in `#upsertSql` would otherwise copy `NULL` over them on
 * every `put('hosts', [{ host_id }])` — that is the "re-registering a host
 * erased its slot" bug this slice closes (found by measurement, not by reading).
 */
const HOST_OWNED_COLUMNS: ReadonlySet<string> = new Set(['slot', 'data_epoch', 'deleting_at']);

/** One `WHERE` clause and the bind values it uses. */
interface SqlPredicate {
  where: string;
  params: SqlValue[];
  /**
   * Index the predicate already pins, for the cases where the planner cannot
   * see it (see `PARTS_SESSION_INDEX`). `undefined` = let the planner choose.
   */
  indexedBy?: string;
}

/**
 * `storage-sqlite` (infrastructure) — **one** implementation of `StoragePort`
 * for every platform whose local database is SQLite.
 *
 * The split this file exists to prove:
 *
 *   - **semantics here** — the 14 keyed stores vs the 3 `host_id` stores vs the
 *     5 account-wide ones, the `<host>:<raw>` key mapping, the `stream_cursors`
 *     exemption, the cursor rules, and the merge/ordering *rules*;
 *   - **driver nowhere here** — a platform supplies `SqlExecutor` (five methods,
 *     see `sqlite/executor.ts`) and inherits all 11 `HostStorage` methods.
 *
 * Where the rules live, deliberately:
 *
 *   - `storage_key`, `host_id`, `part_seq`, `identity_key` are **computed in JS
 *     and passed as bind parameters** (`keyOf`, `partIdentityKey`, `partSeqOf`).
 *     SQL never parses an id, so no `regexp()`/custom function is needed and the
 *     statement text is byte-identical on Node, Tauri, WASM and React Native.
 *   - the `parts` **merge** is one UPSERT (`#partsUpsertSql`): text keeps the
 *     longer value, `state`/`tool` take the newly arrived non-empty value,
 *     `alias_ids` grows by the absorbed id, and `id`/`storage_key` are simply
 *     **not in the SET list** — SQL, not the caller, guarantees "the first
 *     arrival keeps its id". Only core functions are used (`length`, `coalesce`,
 *     `instr`, `char`), so no JSON/regexp extension is required.
 *   - `parts` **order** is SQL too: `ORDER BY message_id, part_seq IS NULL,
 *     part_seq, id` (`sqlite/part-seq.ts` explains the NULL term).
 *   - a read **narrows in SQL only where the column is a copy of the doc field**
 *     (`#predicate` / `DERIVED_COLUMNS`). `scan({ equals: { session_id } })` is
 *     therefore an index range (`parts_host_session`) rather than the whole host
 *     partition, and `matchesQuery` still runs on every row that comes back, so
 *     the SQL predicate can only ever be a *superset* of the JS filter.
 *
 * Reads still re-sort with the shared `compareParts`, so a disagreement between
 * the SQL order and the domain comparator surfaces as a test failure instead of
 * a differently ordered transcript.
 */
export interface SqliteStorageOptions {
  /** The platform driver. Everything SQLite-specific is behind this. */
  executor: SqlExecutor;
  now?: () => string;
  /** Reported by `quota().quotaBytes`; 0 means "this platform has no quota". */
  quotaBytes?: number;
  /**
   * Run the v2 → v3 rebuild automatically when the database is still at v2.
   * Default `true` (a mobile app cannot ask the user to run SQL); `false` makes
   * `open()` throw with the name of the offline script instead.
   */
  autoMigrate?: boolean;
  /** Called by `close()`; the Node entry closes its driver here. */
  onClose?: () => void | Promise<void>;
  /**
   * Translate the `equals` keys that are **materialised columns** into SQL
   * (`AND <col> = ?`), so a per-session read is an index range instead of the
   * whole host partition. Default `true`.
   *
   * `false` keeps the pre-pushdown path ("read the partition, filter in JS").
   * It exists so a test can assert the two are indistinguishable — the results
   * must be identical, only the row count SQL returns differs
   * (`scripts/storage-sqlite-pushdown.test.mjs`).
   */
  pushdown?: boolean;
  /**
   * The account's slot space, `[0, maxSlots)`; default `MAX_SLOTS` (1024, §7.2).
   *
   * Exists so a test can fill the space (C15) without creating 1024 hosts. A
   * production caller never passes it: the number is a design constant, not a
   * per-database setting.
   */
  maxSlots?: number;
  /**
   * Observability for the slot allocator: fired when a host cannot be given a
   * slot and its rows are written with `SLOT_NONE` instead (§5.1.1 — a silent
   * downgrade is the defect, the downgrade itself is the correct behaviour).
   */
  onHostSlotEvent?: (event: HostSlotEvent) => void;
}

/** `<key>, host_id, doc, materialised columns` — as SQLite reports the table. */
interface ColumnMeta {
  name: string;
  pk: number;
}

/** One prepared write. `identity` is only set for `parts`. */
interface Entry {
  key: string;
  doc: Doc;
  identity?: string | null;
}

export class SqliteStorage implements StoragePort {
  readonly #exec: SqlExecutor;
  #scope: AccountScope | null = null;
  #open = false;
  readonly #now: () => string;
  readonly #quotaBytes: number;
  readonly #autoMigrate: boolean;
  readonly #pushdown: boolean;
  readonly #maxSlots: number;
  readonly #onHostSlotEvent?: (event: HostSlotEvent) => void;
  readonly #onClose?: () => void | Promise<void>;
  readonly #views = new Map<HostId, HostStorage>();
  readonly #identity = emptyPartIdentityStats();
  /**
   * `HostId → slot`, the resolver's cache (§5.1.1).
   *
   * This is what keeps the write path at **zero** extra statements: a host is
   * resolved once per process, and every later `put`/`commitEvents` for it sends
   * exactly the statements it sent before v4. Invalidated by `deleteHost`,
   * `wipeScope`, `open`/`close`, and refreshed by `noteHostSlot`.
   */
  readonly #slots = new Map<HostId, number>();
  /**
   * The slot `#rowValues` binds for `parts` — set by `#write` for the duration of
   * one batch, `null` everywhere else.
   *
   * `#rowValues` stays **synchronous** on purpose: it is called once per row
   * inside the parameter-assembly loop, and the resolver may have to allocate
   * (i.e. send SQL). Resolving once per `#write` and reading the answer here is
   * the shape §5.1.1 asks for; calling `#rowValues` with nothing resolved throws
   * instead of silently writing `-1` to an indexable host's rows.
   */
  #writeSlot: number | null = null;
  /** `PRAGMA table_info` per table, read once per `open()`. */
  readonly #columns = new Map<string, ColumnMeta[]>();
  /** Generated `INSERT … ON CONFLICT …` text per table (and per row count). */
  readonly #sql = new Map<string, string>();
  /** Serialises transactions: one open transaction per storage instance. */
  #tail: Promise<void> = Promise.resolve();

  constructor(options: SqliteStorageOptions) {
    this.#exec = options.executor;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#quotaBytes = options.quotaBytes ?? 0;
    this.#autoMigrate = options.autoMigrate ?? true;
    this.#pushdown = options.pushdown ?? true;
    this.#maxSlots = options.maxSlots ?? MAX_SLOTS;
    this.#onHostSlotEvent = options.onHostSlotEvent;
    this.#onClose = options.onClose;
  }

  /**
   * Write-path identity accounting (§3.7.1): `parts` writes that had no
   * recomputable identity, and duplicates merged into the row that owned it.
   */
  get stats(): PartIdentityStats {
    return { ...this.#identity };
  }

  /** Exposed for diagnostics/tests: the driver this instance talks to. */
  get executor(): SqlExecutor {
    return this.#exec;
  }

  /** Exposed for diagnostics/tests: the open account's namespace. */
  get scope(): AccountScope | null {
    return this.#scope ? { ...this.#scope } : null;
  }

  async open(scope: AccountScope): Promise<void> {
    this.#columns.clear();
    this.#sql.clear();
    this.#slots.clear();
    await ensureSchema(this.#exec, { autoMigrate: this.#autoMigrate });
    for (const store of Object.keys(KEY_PATHS) as StoreName[]) {
      const rows = await this.#exec.all<{ name: unknown; pk: unknown }>(`PRAGMA table_info(${store})`);
      this.#columns.set(
        store,
        rows.map((row) => ({ name: String(row.name), pk: Number(row.pk ?? 0) })),
      );
    }
    this.#scope = { ...scope };
    this.#open = true;
  }

  /**
   * One view per host, created once and reused. The view keeps its host and
   * forwards it to every private operation, which is where the key mapping
   * happens — identical to `MemoryStorage` / `IndexedDbStorage`.
   */
  for(host: HostId): HostStorage {
    const existing = this.#views.get(host);
    if (existing) return existing;
    const view: HostStorage = {
      host,
      get: <T = Doc>(store: StoreName, key: string) => this.#get<T>(host, store, key),
      getMany: <T = Doc>(store: StoreName, keys: string[]) => this.#getMany<T>(host, store, keys),
      scan: <T = Doc>(store: StoreName, query?: ScanQuery) => this.#scan<T>(host, store, query),
      put: <T extends Doc>(store: StoreName, docs: T[]) => this.#put(host, store, docs),
      remove: (store: StoreName, keys: string[]) => this.#remove(host, store, keys),
      commitEvents: (mutations: Mutation[], upToSeq: number) =>
        this.#commitEvents(host, mutations, upToSeq),
      getCursor: () => this.#getCursor(host),
      setCursor: (patch: Partial<Omit<CursorDoc, 'stream_id'>>) => this.#setCursor(host, patch),
      loadSession: (sessionId: string) => this.#loadSession(host, sessionId),
      count: (store: StoreName, query?: ScanQuery) => this.#count(host, store, query),
    };
    this.#views.set(host, view);
    return view;
  }

  async hosts(): Promise<readonly HostId[]> {
    this.#assertOpen();
    const rows = await this.#exec.all<{ host_id: unknown }>('SELECT host_id FROM hosts');
    const hosts: HostId[] = [];
    for (const row of rows) {
      if (typeof row.host_id === 'string') hosts.push(row.host_id as HostId);
    }
    return hosts;
  }

  /**
   * One transaction over the 17 host-scoped tables plus the registry — the SQL
   * twin of the IndexedDB version, which has to queue deletes from `onsuccess`
   * handlers only because of IndexedDB's auto-commit.
   */
  async deleteHost(host: HostId): Promise<{ deleted: number }> {
    this.#assertOpen();
    let deleted = 0;
    await this.#exclusive(async () => {
      for (const store of HOST_SCOPED_STORES) {
        deleted += await this.#exec.run(`DELETE FROM ${store} WHERE host_id = ?`, [String(host)]);
      }
      deleted += await this.#exec.run('DELETE FROM hosts WHERE host_id = ?', [String(host)]);
    });
    // The `hosts` row is gone, so the cached number is stale by construction:
    // the next write for this host must allocate again (§5.1.1 invalidation).
    this.#slots.delete(host);
    return { deleted };
  }

  /**
   * §6.6 step 3: purge the account's **data**, keep its **identity**.
   *
   * `keys` and `meta` survive on purpose:
   *   - `keys` holds the non-extractable CryptoKeys; §6.6 makes "delete the key"
   *     step 2 and `wipeScope` step 3, so the caller decides when the ciphertext
   *     becomes undecryptable. Clearing it from the storage layer turns a
   *     caller-side ordering bug into permanent data loss — and the schema-v3
   *     upgrade itself refuses to rebuild `keys` for exactly that reason.
   *     (IndexedDB v3 clears all 22 stores here; see the slice report.)
   *   - `meta` keeps `schema_version`, so the next `open()` does not mistake a
   *     wiped v3 database for a v2 one and try to migrate it.
   */
  async wipeScope(): Promise<void> {
    this.#assertOpen();
    await this.#exclusive(async () => {
      for (const store of HOST_SCOPED_STORES) await this.#exec.exec(`DELETE FROM ${store}`);
      await this.#exec.exec('DELETE FROM hosts');
    });
    // Every `hosts` row is gone: no cached slot can be trusted any more.
    this.#slots.clear();
  }

  /**
   * `page_count * page_size` for the bytes in use. SQLite has no quota API —
   * `quotaBytes` is the fixed value the caller passed (0 = unknown), never a
   * guess dressed up as a measurement.
   */
  async quota(): Promise<{ usageBytes: number; quotaBytes: number }> {
    this.#assertOpen();
    const pages = Number((await this.#exec.get('PRAGMA page_count'))?.page_count ?? 0);
    const size = Number((await this.#exec.get('PRAGMA page_size'))?.page_size ?? 0);
    return { usageBytes: pages * size, quotaBytes: this.#quotaBytes };
  }

  async close(): Promise<void> {
    this.#open = false;
    this.#scope = null;
    this.#columns.clear();
    this.#sql.clear();
    this.#slots.clear();
    await this.#onClose?.();
  }

  /**
   * Refresh the resolver cache (§5.1.1): the wiring point for
   * `HostRegistry#register`'s `onSlot` callback.
   *
   * Deliberately **not** part of `StoragePort`: the port says what a store does,
   * and "here is a number another module computed" is not one of those things.
   * It exists so the registry stays the single allocator while the adapter keeps
   * a zero-query write path.
   */
  noteHostSlot(host: HostId, slot: number): void {
    this.#slots.set(host, slot);
  }

  /** The slot this storage currently believes `host` has (`undefined` = uncached). */
  slotOf(host: HostId): number | undefined {
    return this.#slots.get(host);
  }

  /* ------------------------------------------------------------- internals */

  /**
   * The one key mapping. `stream_cursors` is the single exemption: its
   * `storage_key` is the host itself (`'host0'`, no colon).
   */
  #key(host: HostId, store: StoreName, raw: string): string {
    if (!STORAGE_KEY_STORES.has(store)) return raw;
    if (store === 'stream_cursors') return String(host);
    return keyOf(host, raw);
  }

  /**
   * Add `host_id` (+ `storage_key` for keyed stores) to a row on the way in,
   * after canonicalizing every `*_at` field (`kernel/timestamps`).
   *
   * This is the shared write-entry point: `#prepareOne` and `#storeCursor` both
   * go through it, so `messages.created_at` (a TEXT column the
   * `messages_host_session_created` index is ordered by) and `doc.created_at`
   * are the same canonical string — SQL's order and `sortMessages`' can no
   * longer disagree.
   */
  #stamp(host: HostId, store: StoreName, raw: string, doc: Doc): Doc {
    const normalized = normalizeTimestamps(doc);
    if (!HOST_SCOPED_STORES.has(store)) return normalized;
    return {
      ...normalized,
      host_id: host,
      ...(STORAGE_KEY_STORES.has(store) ? { storage_key: this.#key(host, store, raw) } : {}),
    };
  }

  /** Does `doc` belong to this view's partition? Account-wide stores: yes. */
  #owns(host: HostId, store: StoreName, doc: Doc): boolean {
    if (!HOST_SCOPED_STORES.has(store)) return true;
    if (STORAGE_KEY_STORES.has(store)) {
      const raw = doc[RAW_KEY_PATHS[store]];
      const expected = this.#key(host, store, raw === undefined || raw === null ? '' : String(raw));
      return doc.storage_key === expected;
    }
    return doc.host_id === host;
  }

  /** A raw `prefix` becomes a physical one; account-wide stores are unchanged. */
  #query(host: HostId, store: StoreName, query?: ScanQuery): ScanQuery | undefined {
    if (!query || query.prefix === undefined) return query;
    return { ...query, prefix: this.#key(host, store, query.prefix) };
  }

  #tables(store: StoreName): ColumnMeta[] {
    const columns = this.#columns.get(store);
    if (!columns) throw new Error(`SqliteStorage: open(scope) was not called (no ${store})`);
    return columns;
  }

  /**
   * Every table carries the document in `doc` — except `meta`, which is the one
   * key/value table with real columns (`key`, `value`) and no JSON blob. A read
   * of `meta` reconstructs the document from those columns.
   */
  #hasDocColumn(store: StoreName): boolean {
    return this.#tables(store).some((column) => column.name === 'doc');
  }

  #primaryKey(store: StoreName): string {
    const column = this.#tables(store).find((entry) => entry.pk === 1);
    if (!column) throw new Error(`SqliteStorage: table ${store} has no primary key`);
    return column.name;
  }

  /**
   * `INSERT … VALUES (…), (…) ON CONFLICT(pk) DO UPDATE SET <every non-pk
   * column>` — one statement for up to 500 rows, derived from `PRAGMA
   * table_info`, so a column added to `schema.sql` needs no change here.
   *
   * `hosts` is the one table whose non-key columns are **not** all owned by the
   * document (§6.2): `slot` / `data_epoch` / `deleting_at` are allocator and
   * sync-engine state, while a plain `put('hosts', [{ host_id }])` builds its
   * bind values from the document and therefore carries `NULL` for them.
   * Writing `excluded.*` unconditionally would erase an assigned slot (and the
   * resync epoch, and a delete tombstone) every time somebody re-registered a
   * host the generic way — measured on HEAD before this changed. So for `hosts`
   * those three columns are `coalesce(excluded.x, x)`: a document can *set* them
   * but a missing value never means "reset".
   */
  #upsertSql(store: StoreName, rows: number): string {
    const cached = this.#sql.get(`${store}#${rows}`);
    if (cached) return cached;
    const names = this.#tables(store).map((entry) => entry.name);
    const pk = this.#primaryKey(store);
    const tuple = `(${names.map(() => '?').join(', ')})`;
    const owned = store === 'hosts' ? HOST_OWNED_COLUMNS : null;
    const updates = names
      .filter((name) => name !== pk)
      .map((name) =>
        owned?.has(name)
          ? `${name} = coalesce(excluded.${name}, ${name})`
          : `${name} = excluded.${name}`,
      )
      .join(', ');
    const sql =
      `INSERT INTO ${store} (${names.join(', ')}) ` +
      `VALUES ${Array.from({ length: rows }, () => tuple).join(', ')} ` +
      `ON CONFLICT(${pk}) DO UPDATE SET ${updates}`;
    this.#sql.set(`${store}#${rows}`, sql);
    return sql;
  }

  /**
   * The `parts` UPSERT — the SQL half of the identity merge (§3.7.1, ADR-0037).
   *
   * Two conflict targets, and the order *is* the semantics:
   *
   *   1. `storage_key` — the same `_id` writing again is an **update**: the
   *      incoming row wins verbatim (`text`/`state`/`tool`/`doc`), while `id`
   *      and `alias_ids` are left alone so the alias history of earlier merges
   *      survives (`keepAliasIds`' rule, expressed as "do not touch").
   *   2. `identity_key` — a *different* `_id` for the same logical part:
   *      `id` and `storage_key` are absent from the SET list, so the first
   *      arrival keeps its id because SQL never writes over it. `text` keeps the
   *      longer value (`coalesce` so a missing side counts as 0 rather than
   *      NULL), `state`/`tool` take the newly arrived non-empty value, and
   *      `alias_ids` grows by the absorbed id unless it is already there.
   *
   * `alias_ids` is newline-separated precisely so "append unless present" is
   * `instr`/`||` — no JSON extension, identical on every SQLite build.
   */
  #partsUpsertSql(rows: number): string {
    const cached = this.#sql.get(`parts#identity#${rows}`);
    if (cached) return cached;
    const names = this.#tables('parts').map((entry) => entry.name);
    const tuple = `(${names.map(() => '?').join(', ')})`;
    const sql =
      `INSERT INTO parts (${names.join(', ')}) ` +
      `VALUES ${Array.from({ length: rows }, () => tuple).join(', ')} ` +
      'ON CONFLICT(storage_key) DO UPDATE SET ' +
      'message_id = excluded.message_id, ' +
      'session_id = excluded.session_id, ' +
      'part_seq = excluded.part_seq, ' +
      'identity_key = excluded.identity_key, ' +
      'text = excluded.text, ' +
      'state = excluded.state, ' +
      'tool = excluded.tool, ' +
      'doc = excluded.doc ' +
      'ON CONFLICT(identity_key) DO UPDATE SET ' +
      'message_id = excluded.message_id, ' +
      'session_id = excluded.session_id, ' +
      'part_seq = excluded.part_seq, ' +
      'text = CASE WHEN coalesce(length(excluded.text), 0) >= coalesce(length(text), 0) ' +
      'THEN excluded.text ELSE text END, ' +
      'state = coalesce(excluded.state, state), ' +
      'tool = coalesce(excluded.tool, tool), ' +
      'alias_ids = CASE ' +
      "WHEN alias_ids IS NULL OR alias_ids = '' THEN excluded.id " +
      'WHEN instr(char(10) || alias_ids || char(10), char(10) || excluded.id || char(10)) > 0 ' +
      'THEN alias_ids ' +
      'ELSE alias_ids || char(10) || excluded.id END, ' +
      'doc = excluded.doc';
    this.#sql.set(`parts#identity#${rows}`, sql);
    return sql;
  }

  /**
   * One row's bind values: the document itself, the two physical key columns,
   * the computed columns, and every other column taken from the document by
   * name. `parts` strips the merge-owned fields out of `doc` — they live in
   * their columns, which is what the UPSERT updates.
   *
   * **Synchronous by contract** (§5.1.1): `host_slot` is read from `#writeSlot`,
   * which `#write` fills once per batch. Calling this with no slot resolved is a
   * programming error, and it throws rather than binding `NULL` — a `NOT NULL`
   * column would turn that into a failed *business* write.
   */
  #rowValues(store: StoreName, entry: Entry, host: HostId): SqlValue[] {
    const doc = store === 'parts' ? withoutPartColumnFields(entry.doc) : entry.doc;
    const computed =
      store === 'parts'
        ? {
            storage_key: entry.key,
            host_id: String(host),
            host_slot: this.#resolvedSlot(store),
            identity_key: entry.identity ?? null,
            part_seq: partSeqOf(entry.doc.message_id, entry.doc.id),
            text: typeof entry.doc.text === 'string' ? entry.doc.text : null,
            state: jsonOrNull(entry.doc.state),
            tool: jsonOrNull(entry.doc.tool),
            alias_ids: null,
          }
        : undefined;
    return this.#tables(store).map(({ name }) => {
      if (name === 'doc') return JSON.stringify(doc);
      if (computed && name in computed) return (computed as Record<string, SqlValue>)[name];
      if (name === 'storage_key' && STORAGE_KEY_STORES.has(store)) return entry.key;
      if (name === 'host_id' && HOST_SCOPED_STORES.has(store)) return String(host);
      return sqlValue(entry.doc[name]);
    });
  }

  /** The slot `#write` resolved for this batch; throws if it was not resolved. */
  #resolvedSlot(store: StoreName): number {
    if (this.#writeSlot === null) {
      throw new Error(
        `SqliteStorage: ${store} host_slot must be resolved before #rowValues ` +
          '(#write resolves it once per batch, design §5.1.1)',
      );
    }
    return this.#writeSlot;
  }

  /**
   * Resolve this host's slot, once, **inside the caller's transaction**.
   *
   * Cache hit → no statement at all (that is the whole point: the hot write path
   * is byte-identical to v3). Cache miss → one `SELECT hosts`, and only when the
   * row does not exist yet an allocation (`#exclusive` is already open, so the
   * allocator's statements join it — never a transaction opened from inside a
   * read, §5.1.1).
   */
  async #resolveSlot(host: HostId): Promise<number> {
    const cached = this.#slots.get(host);
    if (cached !== undefined) return cached;
    const { slot } = await ensureHostSlot(this.#exec, String(host), {
      maxSlots: this.#maxSlots,
      now: this.#now,
      ...(this.#onHostSlotEvent === undefined ? {} : { onEvent: this.#onHostSlotEvent }),
    });
    this.#slots.set(host, slot);
    return slot;
  }

  /**
   * Write `entries` in as few statements as the parameter limit allows.
   *
   * `parts` is the only store with a partition column, so the slot is resolved
   * **before** the batch and handed to `#rowValues` through `#writeSlot`: one
   * resolve per `#write`, zero per row (§5.1.1). Every other store keeps the
   * pre-v4 statement count exactly — `put('sessions', …)` never touches `hosts`.
   */
  async #write(store: StoreName, host: HostId, entries: Entry[]): Promise<void> {
    if (entries.length === 0) return;
    const columns = this.#tables(store).length;
    const chunkSize = Math.max(
      1,
      Math.min(MAX_ROWS_PER_STATEMENT, Math.floor(MAX_PARAMS_PER_STATEMENT / columns)),
    );
    if (store === 'parts') this.#writeSlot = await this.#resolveSlot(host);
    try {
      for (let at = 0; at < entries.length; at += chunkSize) {
        const chunk = entries.slice(at, at + chunkSize);
        const sql =
          store === 'parts'
            ? this.#partsUpsertSql(chunk.length)
            : this.#upsertSql(store, chunk.length);
        const params: SqlValue[] = [];
        for (const entry of chunk) params.push(...this.#rowValues(store, entry, host));
        await this.#exec.run(sql, params);
      }
    } finally {
      this.#writeSlot = null;
    }
  }

  /** Stamp + validate **before** the transaction opens (same order as IDB). */
  #prepareOne(host: HostId, store: StoreName, doc: Doc): Entry {
    const raw = docKey(store, doc);
    if (raw === undefined) {
      throw new Error(
        `SqliteStorage.put: ${store} document is missing key path "${RAW_KEY_PATHS[store]}"`,
      );
    }
    return { key: this.#key(host, store, raw), doc: this.#stamp(host, store, raw, doc) };
  }

  /** `parts` writes: materialise the identity, and account for merges. */
  #preparePart(host: HostId, doc: Doc): Entry {
    const entry = this.#prepareOne(host, 'parts', doc);
    const identity = partIdentityKey(host, entry.doc);
    return identity === null
      ? { ...entry, doc: withoutIdentityKey(entry.doc), identity: null }
      : { ...entry, identity };
  }

  /**
   * Identity accounting for a `parts` batch, **without** a query per row.
   *
   * One batched probe per 500 identities tells us which identities already
   * exist and which row owns each; walking the batch in order then reproduces
   * the memory implementation's staged-map rule exactly (including a duplicate
   * that only exists earlier in the *same* batch). The write itself never reads:
   * the UPSERT does the merge.
   */
  async #accountIdentities(entries: Entry[]): Promise<void> {
    const existing = new Map<string, string>();
    const wanted = new Set<string>();
    for (const entry of entries) {
      if (entry.identity) wanted.add(entry.identity);
    }
    const identities = [...wanted];
    for (let at = 0; at < identities.length; at += MAX_ROWS_PER_STATEMENT) {
      const chunk = identities.slice(at, at + MAX_ROWS_PER_STATEMENT);
      const rows = await this.#exec.all<{ identity_key: string; storage_key: string }>(
        `SELECT identity_key, storage_key FROM parts WHERE identity_key IN (${chunk
          .map(() => '?')
          .join(', ')})`,
        chunk,
      );
      for (const row of rows) existing.set(row.identity_key, row.storage_key);
    }
    for (const entry of entries) {
      if (entry.identity === undefined) continue;
      if (entry.identity === null) {
        this.#identity.part_identity_degraded_total += 1;
        continue;
      }
      const holder = existing.get(entry.identity);
      if (holder === undefined) existing.set(entry.identity, entry.key);
      else if (holder !== entry.key) this.#identity.part_identity_merged_total += 1;
    }
  }

  async #get<T = Doc>(host: HostId, store: StoreName, key: string): Promise<T | undefined> {
    this.#assertOpen();
    return this.#getOne<T>(store, this.#key(host, store, key));
  }

  async #getOne<T = Doc>(store: StoreName, physicalKey: string): Promise<T | undefined> {
    const pk = this.#primaryKey(store);
    if (!this.#hasDocColumn(store)) {
      const row = await this.#exec.get<Doc>(`SELECT * FROM ${store} WHERE ${pk} = ?`, [physicalKey]);
      return row ? ({ ...row } as T) : undefined;
    }
    const row = await this.#exec.get<Doc>(
      store === 'parts'
        ? `SELECT ${PART_READ_COLUMNS} FROM parts WHERE ${pk} = ?`
        : `SELECT doc FROM ${store} WHERE ${pk} = ?`,
      [physicalKey],
    );
    if (!row) return undefined;
    return (store === 'parts' ? hydratePart(row) : parseDoc(row.doc)) as T;
  }

  async #getMany<T = Doc>(
    host: HostId,
    store: StoreName,
    keys: string[],
  ): Promise<Array<T | undefined>> {
    this.#assertOpen();
    // Order and holes are the contract's: a missing key stays `undefined`.
    const rows: Array<T | undefined> = [];
    for (const key of keys) rows.push(await this.#getOne<T>(store, this.#key(host, store, key)));
    return rows;
  }

  /**
   * The `WHERE` clause of a read: the host partition, plus every `equals` key
   * that is a materialised copy of a document field.
   *
   * Why this is safe: `matchesQuery` still runs on every returned row, so a
   * predicate that is *weaker* than JS equality only costs a few extra rows.
   * The danger is the opposite (a SQL filter that drops a row JS would keep),
   * which is why only columns `#rowValues` copies by name qualify — see
   * `DERIVED_COLUMNS` — and why `null` never becomes a predicate (`col = NULL`
   * is never true, while `doc[field] === null` can be).
   */
  #predicate(store: StoreName, host: HostId, query?: ScanQuery): SqlPredicate {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    let indexedBy: string | undefined;
    if (HOST_SCOPED_STORES.has(store)) {
      clauses.push('host_id = ?');
      params.push(String(host));
    }
    for (const [field, value] of Object.entries(query?.equals ?? {})) {
      const bound = this.#pushable(store, field, value);
      if (bound === undefined) continue;
      clauses.push(`${field} = ?`);
      params.push(bound);
      if (store === 'parts' && field === 'session_id') indexedBy = PARTS_SESSION_INDEX;
    }
    return {
      where: clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '',
      params,
      ...(indexedBy === undefined ? {} : { indexedBy }),
    };
  }

  /** The bind value for `equals[field]`, or `undefined` when it stays in JS. */
  #pushable(
    store: StoreName,
    field: string,
    value: string | number | boolean | null,
  ): SqlValue | undefined {
    if (!this.#pushdown) return undefined;
    // `doc[field] === null` can be true; `col = NULL` never is. Keep it in JS.
    if (value === null) return undefined;
    // `field` comes from the caller, so it is only usable once the table itself
    // has confirmed it is a column (this also rules out injection).
    if (!this.#tables(store).some((column) => column.name === field)) return undefined;
    if (DERIVED_COLUMNS.has(field)) return undefined;
    // The partition predicate already pins `host_id` for host-scoped stores.
    if (field === 'host_id') return undefined;
    return typeof value === 'boolean' ? (value ? 1 : 0) : value;
  }

  /**
   * Read this host's partition (or the rows a pushed-down predicate selects),
   * then let the caller filter. `parts` is the one collection whose order is
   * decided **in SQL** — that is what `part_seq` exists for; the others are
   * order-insensitive at this layer and callers sort with the shared domain
   * comparators.
   *
   * There is deliberately **no** `LIMIT` here: the JS filter may still drop rows,
   * so truncating in SQL would change the result set. `applyLimit` runs last.
   */
  async #select(store: StoreName, ordered: boolean, predicate: SqlPredicate): Promise<Doc[]> {
    const order =
      ordered && store === 'parts'
        ? ' ORDER BY message_id, part_seq IS NULL, part_seq, id'
        : '';
    const columns = store === 'parts' ? PART_READ_COLUMNS : this.#hasDocColumn(store) ? 'doc' : '*';
    const index = predicate.indexedBy === undefined ? '' : ` INDEXED BY ${predicate.indexedBy}`;
    const rows = await this.#exec.all<Doc>(
      `SELECT ${columns} FROM ${store}${index}${predicate.where}${order}`,
      predicate.params,
    );
    return rows.map((row) => {
      if (store === 'parts') return hydratePart(row);
      if (!this.#hasDocColumn(store)) return { ...row };
      return parseDoc(row.doc);
    });
  }

  async #scan<T = Doc>(host: HostId, store: StoreName, query?: ScanQuery): Promise<T[]> {
    this.#assertOpen();
    const physical = this.#query(host, store, query);
    const keyPath = KEY_PATHS[store];
    const rows = (await this.#select(store, true, this.#predicate(store, host, physical))).filter(
      (doc) => this.#owns(host, store, doc) && matchesQuery(doc, keyPath, physical),
    );
    return applyLimit(rows, physical) as T[];
  }

  async #put<T extends Doc>(host: HostId, store: StoreName, docs: T[]): Promise<void> {
    this.#assertOpen();
    // Validate + stamp everything first: a bad document must fail the whole
    // call, never leave half a batch behind (IDB does the same).
    const entries =
      store === 'parts'
        ? docs.map((doc) => this.#preparePart(host, doc))
        : docs.map((doc) => this.#prepareOne(host, store, doc));
    if (entries.length === 0) return;
    await this.#exclusive(async () => {
      if (store === 'parts') await this.#accountIdentities(entries);
      await this.#write(store, host, entries);
    });
  }

  async #remove(host: HostId, store: StoreName, keys: string[]): Promise<void> {
    this.#assertOpen();
    if (keys.length === 0) return;
    const sql = `DELETE FROM ${store} WHERE ${this.#primaryKey(store)} = ?`;
    await this.#exclusive(async () => {
      for (const key of keys) await this.#exec.run(sql, [this.#key(host, store, key)]);
    });
  }

  /**
   * I7 in one transaction: every mutation and the cursor row.
   *
   * Mutations are applied **in order**, batched only while they stay
   * consecutive puts of the same store — a delete, or a switch of store, flushes
   * the batch first, so "update, delete, re-create" arrives in SQL in that order.
   */
  async #commitEvents(host: HostId, mutations: Mutation[], upToSeq: number): Promise<void> {
    this.#assertOpen();
    if (!Number.isInteger(upToSeq) || upToSeq < 0) {
      throw new Error('commitEvents: upToSeq must be a non-negative integer');
    }
    await this.#exclusive(async () => {
      let pendingStore: StoreName | null = null;
      let pending: Entry[] = [];
      const flush = async (): Promise<void> => {
        if (pendingStore === null || pending.length === 0) {
          pending = [];
          return;
        }
        const store = pendingStore;
        const batch = pending;
        pending = [];
        if (store === 'parts') await this.#accountIdentities(batch);
        await this.#write(store, host, batch);
      };

      for (const mutation of mutations) {
        if (mutation.op !== 'put') {
          await flush();
          await this.#exec.run(
            `DELETE FROM ${mutation.store} WHERE ${this.#primaryKey(mutation.store)} = ?`,
            [this.#key(host, mutation.store, mutation.key)],
          );
          continue;
        }
        if (!mutation.doc || typeof mutation.doc !== 'object') {
          throw new Error('commitEvents: put mutation without a document');
        }
        // `Mutation.key` is the raw business key; the view maps it on the way in.
        const doc = mutation.doc as Doc;
        const raw = mutation.key || docKey(mutation.store, doc);
        if (!raw) throw new Error(`commitEvents: key is required for ${mutation.store}`);
        if (pendingStore !== mutation.store) {
          await flush();
          pendingStore = mutation.store;
        }
        pending.push(
          mutation.store === 'parts'
            ? this.#preparePart(host, doc)
            : this.#prepareOne(host, mutation.store, doc),
        );
      }
      await flush();

      const current = await this.#cursorRow(host);
      await this.#storeCursor(host, advanceCursorDoc(current, upToSeq, this.#now()));
    });
  }

  /** Persist one cursor row **stamped**, so a scan can see `storage_key`. */
  async #storeCursor(host: HostId, cursor: CursorDoc): Promise<void> {
    const doc = this.#stamp(host, 'stream_cursors', STREAM_ID, cursor as unknown as Doc);
    await this.#write('stream_cursors', host, [
      { key: this.#key(host, 'stream_cursors', STREAM_ID), doc },
    ]);
  }

  /** The cursor row of one host, without the physical key columns. */
  async #cursorRow(host: HostId): Promise<CursorDoc | undefined> {
    const doc = await this.#getOne<Doc>('stream_cursors', this.#key(host, 'stream_cursors', STREAM_ID));
    if (!doc) return undefined;
    const cursor = { ...doc };
    delete cursor.storage_key;
    delete cursor.host_id;
    return cursor as unknown as CursorDoc;
  }

  async #getCursor(host: HostId): Promise<CursorDoc | undefined> {
    this.#assertOpen();
    return this.#cursorRow(host);
  }

  async #setCursor(host: HostId, patch: Partial<Omit<CursorDoc, 'stream_id'>>): Promise<CursorDoc> {
    this.#assertOpen();
    const now = this.#now();
    let cursor: CursorDoc | undefined;
    await this.#exclusive(async () => {
      const base = (await this.#cursorRow(host)) ?? emptyCursorDoc(now);
      cursor = clampCursorDoc({ ...base, ...patch, stream_id: STREAM_ID }, now);
      await this.#storeCursor(host, cursor);
    });
    return cursor as CursorDoc;
  }

  async #loadSession(host: HostId, sessionId: string): Promise<SessionBundle | undefined> {
    this.#assertOpen();
    const session = await this.#get<Doc>(host, 'sessions', sessionId);
    const messages = await this.#scan<Doc>(host, 'messages', { equals: { session_id: sessionId } });
    const parts = await this.#scan<Doc>(host, 'parts', { equals: { session_id: sessionId } });
    const runtime = await this.#get<Doc>(host, 'session_runtime', sessionId);
    const history = await this.#get<Doc>(host, 'history', sessionId);
    if (!session && messages.length === 0 && parts.length === 0) return undefined;
    return {
      ...(session ? { session } : {}),
      messages: sortMessages(messages),
      parts: sortParts(parts),
      ...(runtime ? { runtime } : {}),
      ...(history ? { history } : {}),
    };
  }

  async #count(host: HostId, store: StoreName, query?: ScanQuery): Promise<number> {
    this.#assertOpen();
    const physical = this.#query(host, store, query);
    const keyPath = KEY_PATHS[store];
    return (await this.#select(store, false, this.#predicate(store, host, physical))).filter(
      (doc) => this.#owns(host, store, doc) && matchesQuery(doc, keyPath, physical),
    ).length;
  }

  /**
   * One atomic section at a time — the serial gate in front of every write.
   *
   * It is a promise chain, so a second caller waits until the first has
   * committed or rolled back: no statement of one batch can land inside
   * another's transaction, and nothing depends on the driver being synchronous.
   * Inside, `atomically()` does the explicit `begin()` / `commit()` /
   * `rollback()` dance (never a driver callback: see `SqlExecutor`), with
   * `rollback()` in `finally` as the backstop — the executor promises that a
   * rollback with nothing open is a no-op.
   */
  async #exclusive<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await atomically(this.#exec, run);
    } finally {
      release();
    }
  }

  #assertOpen(): void {
    if (!this.#open) throw new Error('SqliteStorage: storage is closed');
    if (!this.#scope) throw new Error('SqliteStorage: open(scope) was not called');
  }
}

/* ------------------------------------------------------------------ helpers */

/** A value the driver can bind. `undefined` is a bug, never a NULL. */
function sqlValue(value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return value;
  // A column derived from a nested object must still hold something readable;
  // the document itself keeps the original value.
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

/** JSON text for an object column, `null` for "absent" (incl. the empty string). */
function jsonOrNull(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function parseDoc(value: unknown): Doc {
  return JSON.parse(String(value)) as Doc;
}

/** `parts` keeps its key + merge fields in columns, not in `doc`. */
function withoutPartColumnFields(doc: Doc): Doc {
  const copy = { ...doc };
  for (const field of PART_COLUMN_FIELDS) delete copy[field];
  return copy;
}

/**
 * Rebuild a `parts` document: `doc` holds everything the schema does not own,
 * the columns hold exactly the fields a merge can change.
 */
function hydratePart(row: Doc): Doc {
  const doc = parseDoc(row.doc);
  for (const field of ['id', 'storage_key', 'host_id'] as const) {
    if (row[field] !== null && row[field] !== undefined) doc[field] = row[field];
  }
  if (row.identity_key !== null && row.identity_key !== undefined) {
    doc.identity_key = row.identity_key;
  }
  if (row.text !== null && row.text !== undefined) doc.text = row.text;
  if (row.state !== null && row.state !== undefined) doc.state = JSON.parse(String(row.state));
  if (row.tool !== null && row.tool !== undefined) doc.tool = JSON.parse(String(row.tool));
  if (typeof row.alias_ids === 'string' && row.alias_ids !== '') {
    doc.alias_ids = row.alias_ids.split('\n').filter((id) => id !== '');
  }
  return doc;
}

/** Re-exported so a caller can assert the version it is talking to. */
export { SQLITE_SCHEMA_VERSION };
