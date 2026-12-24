import type { EmbeddingProvider, HostStorage, SearchCapability, SearchDegradedReason, SearchHit, SearchQuery, SearchResult, StoragePort } from '../domain/ports';
import { advanceCursorDoc, clampCursorDoc, emptyCursorDoc } from '../domain/cursor';
import { applyLimit, matchesQuery } from '../domain/scan';
import { minCharsFor, normalizeSearchText, shouldUseIndex } from '../kernel/search-text';
import type {
  AccountScope,
  CursorDoc,
  HostId,
  Mutation,
  ScanQuery,
  SessionBodyAggregate,
  SessionBundle,
  SessionPageQuery,
  SessionPageResult,
  StoreName,
} from '../domain/types';
import {
  DEFAULT_SESSION_PAGE_LIMIT,
  docKey,
  emptyPartIdentityStats,
  HOST_SCOPED_STORES,
  KEY_PATHS,
  RAW_KEY_PATHS,
  STORAGE_KEY_STORES,
  STREAM_ID,
  isTombstone,
  keyOf,
  partIdentityKey,
  withoutIdentityKey,
} from '../domain/types';
import type { PartIdentityStats } from '../domain/types';
import { InvalidTimestampError, normalizeTimestamps } from '../kernel/timestamps';
// The slot allocator lives in `application/` (§7.2: `host-registry` is the only
// module that decides a slot). This is the single edge from the SQLite adapter
// to it, and it is deliberate: the alternative — a second copy of the allocator
// SQL here — is exactly the "two places each compute the number" failure D12
// measures. The arrow points one way (`application` → `infrastructure/sqlite`
// types only), so there is no cycle.
import { MAX_SLOTS, ensureHostSlot } from '../application/host-registry';
import type { HostSlotEvent } from '../application/host-registry';
import {
  DELETED_ROWS_RETENTION_MS,
  DELETED_ROWS_SEQ_LEAD,
  PURGE_BATCH_ROWS,
  PURGE_INTERVAL_MS,
  PURGE_MAX_BATCHES_PER_RUN,
  PURGE_STORES,
  deletePartVectors,
  purgeDeletedRows,
} from '../application/retention';
import type { PurgeCursor, PurgeStore } from '../application/retention';
import { sortMessages, sortParts } from './storage-memory';
import {
  DimensionMismatchError,
  NonFiniteVectorError,
  SEMANTIC_BACKFILL,
  SEMANTIC_META_KEYS,
  decodeVector,
  encodeVector,
  isFiniteVector,
  l2norm,
  meanAdd,
  meanRemove,
  meanUpdate,
  monthOf,
} from '../application/semantic-vectors';
import {
  SEMANTIC_TOP_SESSIONS,
  dotProduct,
  fuseRrf,
  matchOf,
  rankCandidates,
} from '../application/semantic-fusion';
import type { CosineCandidate } from '../application/semantic-fusion';
import type { SqlExecutor, SqlValue } from './sqlite/executor';
import { atomically } from './sqlite/executor';
import { SQLITE_SCHEMA_VERSION, ensureSchema } from './sqlite/migrate';
import { partSeqOf } from './sqlite/part-seq';
import { SEARCH_DDL, probeSearch } from './sqlite/search-ddl';
import type { SearchProbe } from './sqlite/search-ddl';
import { SearchIndexer } from './sqlite/search-indexer';
import type { SearchIndexClock, SearchIndexStats, SearchIndexerOptions } from './sqlite/search-indexer';
import { backgroundTimeout, foregroundTimeout } from './sqlite/unref-timer';
import {
  RECONCILE_DEFAULT_N,
  reconcileHost,
  sweepOrphanSlots,
} from './sqlite/search-reconcile';
import type { ReconcileHostResult, SweepOrphanSlotsResult } from './sqlite/search-reconcile';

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
 * matches ~10% of the table. That estimate was bad enough that, **once the
 * `ORDER BY` is part of the statement**, it preferred the old
 * `parts_host_message (host_id = ?)` index — read the whole partition in key
 * order, then sort — over the session range: measured on 120k rows, 402 ms
 * (partition scan) vs 0.5 ms (session range). `ANALYZE` flips the planner back,
 * which is not something a read path may depend on.
 *
 * **That index is gone** (T628, and `schema.sql` says why): no read path filters
 * `parts` by `message_id`, so it only ever offered the wrong plan and cost write
 * throughput. The pin stays anyway — it costs nothing, it keeps the plan from
 * drifting when a future index is added, and it is the one place that says which
 * index this read is supposed to use.
 *
 * `INDEXED BY` carries no semantics: it only names the index whose leading
 * columns the predicate has already pinned (`host_id = ? AND session_id = ?`),
 * so the engine can never read more rows than that range. It is applied for
 * `parts` alone — every other store's read has no `ORDER BY` and already picks
 * its host+session index — and only when a `session_id` equality was pushed.
 */
const PARTS_SESSION_INDEX = 'parts_host_session';

/** Message ids per `IN (…)` in `#sessionPage` (well inside SQLite's bind limit). */
const SESSION_PAGE_ID_CHUNK = 400;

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
/**
 * Sessions per dirty-mark statement (§8.2). Four binds per row, so 500 rows is
 * 2,000 parameters — the whole point is that the write path sends a **fixed**
 * number of statements per chunk, never one per session ("遍历会话各发一条" is
 * the failure mode: 500 sessions = 1,000 statements and a slow commit). With
 * ≤500 affected sessions a batch costs exactly **two** statements.
 */
const DIRTY_SESSIONS_PER_STATEMENT = 500;

/**
 * `meta` keys of the capability slice (§6.2 / §6.3 / §15). Deliberately literal
 * names shared with the ops gate; the booleans are the diagnostic ("FTS5 but no
 * trigram" reads differently from "no FTS5 at all"), the product decision is the
 * single `search_capability`.
 */
const SEARCH_META = {
  capability: 'search_capability',
  scope: 'search_scope',
  fts5: 'search_probe_fts5',
  trigram: 'search_probe_trigram',
  contentlessDelete: 'search_probe_contentless_delete',
  reason: 'search_probe_reason',
  probeError: 'search_probe_error',
  buildState: 'search_build_state',
  pausedReason: 'search_paused_reason',
} as const;

/** `[slotLo, slotHi)` used to fence a query to one host's rowid range (§7.4). */
const FTS_LOCAL_SPAN = 2 ** 40;

/** Cross-session page size when the caller does not say (kept inside 1..200). */
const SEARCH_DEFAULT_LIMIT = 20;

/**
 * The recall window a **hybrid** query ranks over (T639), independent of the
 * caller's page size.
 *
 * Pagination is `offset` into a ranking the adapter **recomputes** every page
 * (design A). That is only sound if the two input lists are the *same* list on
 * every page — so the keyword side and the semantic side are each asked for
 * `WINDOW` rows, never for `page limit` rows: a page-2 request that re-fetched
 * only 5 more keyword rows would fuse *different* ranks and the offset would
 * point into a different order. It equals `clampLimit`'s ceiling on purpose
 * (`200`): a single page can never want more than the window it pages through.
 */
const HYBRID_RECALL_WINDOW = 200;

/**
 * Chunk sizes for the two recall levels (T625 round 3).
 *
 * `session_vector` and `parts` are asked with one `IN` per chunk so the statement
 * never exceeds SQLite's variable limit (32766 default, but a build may be
 * 999); 200 sessions per statement keeps the `parts_host_session` index usable
 * as a multi-range seek, and 400 keys per `part_vectors` statement keeps the
 * primary-key `IN` a set of index seeks rather than a scan. Both are query
 * constants, not tuning knobs: any value in the same order of magnitude costs
 * the same and scatters differently.
 */
const SEMANTIC_SESSION_CHUNK = 200;
const SEMANTIC_KEY_CHUNK = 400;

/**
 * §11: the Web `onDemand` index budget. A **product constant**, not a
 * measurement: what is measured is `indexFootprint`, and this is the line it is
 * compared against. 64 MB is the design's ≈20–30 medium sessions.
 *
 * Exported (T651) because the browser's `SqliteStorage` is constructed by the
 * app shell (`localBoot.ts`), which must hand in the same number the search UI
 * prints — one constant, two readers, no second copy.
 */
export const SEARCH_INDEX_BUDGET_BYTES = 64 * 1024 * 1024;

/** Kept for the existing call sites inside this module. */
const ON_DEMAND_BUDGET_BYTES = SEARCH_INDEX_BUDGET_BYTES;

/**
 * T651: sessions per `IN (…)` in the budget-degraded scan. The ceiling stops a
 * handful of sessions in practice; 64 keeps the statement small even when a
 * caller's budget is `0` and every session is degraded.
 */
const DEGRADED_SESSION_CHUNK = 64;

/** `meta` key of the global data epoch (`needs_resync` predicate, §13.6). */
const DATA_EPOCH_META_KEY = 'data_epoch';

/** `meta` key the indexer bumps on every session commit (§12.2). */
const SEARCH_EPOCH_META_KEY = 'search_epoch';

/**
 * How many undrained tombstone hints are kept per host (T624). Same order as the
 * applier's dedupe table: a hint is a latency optimisation, and the oldest ones
 * are the most likely to be covered by the sweep already.
 */
const MAX_CASCADE_HINTS = 4096;

/**
 * Why a mutation was **parked** instead of persisted (T627).
 *
 *   - `invalid-timestamp` — a `*_at` field that `normalizeTimestamps` refuses
 *     (`kernel/timestamps`): the value cannot be a canonical instant;
 *   - `unserializable` — the document cannot become a JSON blob (BigInt /
 *     circular reference / function / symbol; the reject list of the design's
 *     value-fidelity rule — `Date/undefined/NaN/Map/Set/BigInt/function/symbol`).
 *
 * Neither is an infrastructure failure: the row simply is not writable, and the
 * **cursor still advances** past it (see `#commitEvents` — "skipping a row is not
 * skipping a watermark"). The next snapshot/resync repairs the local gap; the
 * row is never guessed at (same discipline as T624's no-guess cascade).
 */
export type WriteDropReason = 'invalid-timestamp' | 'unserializable';

/** One parked mutation, bounded in memory for diagnostics (never a data source). */
export interface WriteQuarantineSample {
  host: string;
  store: StoreName;
  /** The business key of the dropped entity, when it has one. */
  entity: string | null;
  reason: WriteDropReason;
  /** The offending field name, for `invalid-timestamp` only. */
  field: string | null;
  /** Fixed-format one-liner — the same text as `last_error` for this drop. */
  detail: string;
}

/**
 * The write-path parking counters (T627). **In memory only, with no DDL**: a
 * durable quarantine would need a queue that grows without bound, and this
 * schema just landed at v4 — a table now would be a v5 for a diagnostic. The
 * samples are bounded at 100 (same cap as the frame-level quarantine of §5.1).
 */
export interface WriteQuarantineStats {
  dropped_total: number;
  dropped_by_reason: Record<WriteDropReason, number>;
  samples: WriteQuarantineSample[];
  last_error: string | null;
}

/**
 * The strict-mode twin of a parking decision: with `strictWrite` on (or
 * `NINI_STRICT_WRITE=1`), a bad document fails the batch again, exactly the
 * pre-T627 behaviour. It exists so a test can prove the tolerance is load-bearing
 * ("turn parking back into a throw and the acceptance case goes red").
 */
export class UnserializableDocumentError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`unserializable document (${reason})`);
    this.name = 'UnserializableDocumentError';
    this.reason = reason;
  }
}

/** Bound on the in-memory parking samples (mirrors `event-apply`'s 100-ring). */
const MAX_WRITE_QUARANTINE_SAMPLES = 100;

/** The product switch of §6.2. `off` means "probe, but never create the table". */
export type SearchScope = 'full' | 'onDemand' | 'off';

/**
 * T651 — the index budget as the UI and the ops gate read it.
 *
 * `footprint_bytes` is measured with the same口径 the gate uses:
 *   - `injected` — the caller's `indexFootprint()` (the wasm/OPFS counter);
 *   - `file`     — `(page_count - freelist_count) * page_size`, the live file
 *                  size, which is an **upper bound** on `parts_fts` because the
 *                  index shares the file with the business tables.
 *
 * `budget_bytes` is `null` for a scope that has no byte ceiling (`full` / `off`).
 */
export interface SearchBudgetStats {
  scope: SearchScope;
  budget_bytes: number | null;
  footprint_bytes: number;
  measured_by: 'injected' | 'file';
  /** Sessions the ceiling stopped; the query side serves them by substring scan. */
  over_budget_sessions: number;
}

/** T651 — what the sidebar's non-blocking 「索引中」 indicator renders. */
export interface SearchProgress {
  capability: string;
  /** A rebuild is queued or running for this host (the 「索引中」 signal). */
  building: boolean;
  partial: boolean;
  indexedRows: number;
  totalRows: number;
  /** `indexedRows / totalRows`, integer 0–100. */
  percent: number;
  over_budget_sessions: number;
}

/**
 * Everything the indexer takes from the storage itself. A caller may override
 * the budget / scheduler knobs; it can never smuggle in another executor, gate
 * or clock source, because those are what make it *this* database's indexer.
 */
export type SearchIndexOptions = Omit<
  SearchIndexerOptions,
  'executor' | 'runExclusive' | 'writeDepth' | 'now'
>;

/**
 * The reconciler's scheduler and test seams (§10/§14.2).
 *
 * It is deliberately **not** a statement loop: an idle storage sends no SQL
 * between ticks. `intervalMs` is the full orphan-slot sweep period (10 min by
 * design); a tombstone left by an interrupted `deleteHost` is swept on the next
 * tick without waiting for it.
 */
export interface SearchReconcileOptions {
  /** Full D13 sweep period. Default 10 min (§14.2). */
  intervalMs?: number;
  /** Injectable time/timers, same shape as the indexer's. */
  clock?: SearchIndexClock;
  /** Rows per difference batch; default 500 (§10.3). */
  n?: number;
  /**
   * Test-only seam: called after `deleteHost`'s first phase has **committed**
   * (business rows gone, tombstone written). Throwing from it simulates the
   * process dying between phase 1 and the D13 sweep.
   */
  onDeleteHostStep?: (step: number) => void | Promise<void>;
}

/** The pull-based counters of §15 that this card makes movable. */
export interface SearchReconcileStats {
  search_fts_orphan_rows_deleted_total: number;
  search_fts_missing_rows_total: number;
  d3_skipped_building_total: number;
  search_page_shortfall_total: number;
  search_slot_orphan_sweeps_total: number;
  search_slot_reclaimed_total: number;
  search_orphan_slot_parts_total: number;
  search_slot_mismatch_total: number;
  search_reconcile_ms_last: number;
  search_reconcile_ms_p50: number;
  search_reconcile_paused_reason: string | null;
}

/**
 * Retention knobs of the purge executor (T624). Every one of them is a test
 * seam *and* a product knob; the defaults are the documented policy
 * (`application/retention.ts`): **7 days + an `applied_seq` lead of 4096**.
 *
 * `intervalMs` is how often the background segment runs; `0` disables the timer
 * (a test that calls `runPurge()` itself, or an entry that prefers its own OS
 * background window).
 */
export interface PurgeOptions {
  /** Wall-clock retention for tombstones **and** orphans. Default 7 days. */
  retentionMs?: number;
  /** Sequences the local stream must lead a row's `server_seq`. Default 4096. */
  seqLead?: number;
  /** Rows per statement; capped at 500. Default 500. */
  batchRows?: number;
  /** Statements per run (the rest waits for the next one). Default 8. */
  maxBatches?: number;
  /** Background period. Default 15 min; `0` = no timer. */
  intervalMs?: number;
}

/**
 * The pull-based deletion gauges (T624 §5, same shape as `searchIndexStats()`).
 *
 * `{store}` is a per-store map, because "which store still grows" is the only
 * actionable question: a `parts` backlog is a text/disk problem, a `favorites`
 * backlog is a cascade that is not draining.
 */
export interface PurgeStats {
  /** Cumulative rows physically deleted, per store. */
  deleted_rows_purged_total: Record<PurgeStore, number>;
  /** The subset deleted through the orphan path (absent parent, watermarks met). */
  orphan_rows_total: Record<PurgeStore, number>;
  /**
   * Backlog: how many units of work the last run left for the next one
   * (`openCycles + undrained cascade hints`). A number that keeps rising while
   * the reclaimer runs is "it is running but cannot keep up with new deletions".
   */
  purge_lag: number;
  /** `stream-lagging` (the seq gate is blocking) or `budget-exhausted`. */
  purge_paused_reason: string | null;
}

/** What one `runPurge()` did, aggregated over the hosts it visited. */
export interface PurgeRunResult {
  hosts: number;
  purged: Record<PurgeStore, number>;
  cascaded: Record<PurgeStore, number>;
  orphaned: Record<PurgeStore, number>;
  /**
   * Distinct sessions whose body cascade the `replicas` gate declined (ADR
   * §9.3), summed over the hosts visited — sessions, not rows. A `replicas`
   * transcript is the only copy, so the run keeps it on purpose; this is the
   * number that separates "kept a copy" from "found nothing to do".
   */
  skipped: number;
  indexRows: number;
  batches: number;
  lag: number;
  pausedReason: string | null;
}

/**
 * The semantic-search knobs (§14.13, T625 round 2).
 *
 * All three are **product-visible**, not implementation details:
 *
 *   - `enabled` is the user's "semantic search on" switch. Default `false`, and
 *     the package itself ships no provider — so the default build cannot make a
 *     network request even if it wanted to.
 *   - `provider` is injected by the App / Web layer. `null` (default) means the
 *     capability has no implementation and every embed call is a no-op.
 *   - `monthlyTokenBudget` is the monthly cost ceiling. `0` (default) means
 *     "off regardless of `enabled`" — a non-zero budget is required before the
 *     provider is ever called. Over budget the backfill pauses; vectors already
 *     written stay readable.
 */
export interface SemanticOptions {
  enabled?: boolean;
  provider?: EmbeddingProvider | null;
  monthlyTokenBudget?: number;
  /**
   * Level ① depth: how many sessions the recall keeps before reading their
   * parts (default `SEMANTIC_TOP_SESSIONS` = 20, §14.13 #5). It is a product
   * knob, not a constant to tune by accident: raising it widens recall and the
   * candidate set linearly, and it is the number that keeps level ② off a full
   * scan. Clamped to `[1, 1024]`; a non-integer falls back to the default.
   */
  topK?: number;
  /**
   * **Test seams. Not part of the product surface — production code must never
   * set this object.** (Underscored so it cannot be mistaken for a feature.)
   *
   * `scanAll` makes the second recall level read **every** vector row of the host
   * instead of only the Top-K sessions' rows — i.e. it turns the two-level recall
   * into the full scan the design forbids (measured: 41 ms → 438 ms at 200k rows
   * / 384 dims). It exists for one reason, the same reason `pushdown: false`
   * exists: an acceptance test has to be able to show the property going **red**
   * when the implementation is one line away from it. `scripts/
   * semantic-recall.test.mjs` asserts the normal path scans the Top-K sessions'
   * parts and this switch scans the whole host, so "it is not a full scan" is
   * measured, not asserted in a comment.
   */
  __test?: { scanAll?: boolean };
}

/**
 * Why semantic search is **not answering with vectors right now** (T625 round 4,
 * card ⑧). It is the same closed vocabulary as `SearchDegradedReason`, plus the
 * one state a query never sees: an explicitly **paused** background queue
 * (`paused:<reason>`), which does not degrade queries — they keep using every
 * vector already stored.
 *
 * The name is the card's (`semantic_disabled_reason`), even though the value can
 * be "budget"/"no-vectors" rather than literally "disabled": it is one gauge an
 * ops dashboard reads, and splitting it into two would be two numbers with the
 * same meaning.
 */
export type SemanticDisabledReason = SearchDegradedReason | `paused:${string}`;

/** The `stats.semantic` shape a UI / ops gate reads. */
export interface SemanticStats {
  /** Operational: the switch is on, a provider is present, and the budget > 0. */
  enabled: boolean;
  model: string | null;
  tokens_used: number;
  budget: number;
  /**
   * `disabled` (no switch/provider), `no-budget` (budget 0), `budget-exhausted`
   * (this month's ceiling reached, backfill paused), or `null` (running).
   */
  paused_reason: string | null;
  /** Vectors refused as non-finite / wrong dimension (never written to a BLOB). */
  rejected_total: number;
  /**
   * `semantic_index_lag` (card ⑧): `max(parts.rowid) − semantic_backfill_cursor`
   * — how many `parts` rows the background embedder has not walked yet, as a
   * row count. `0` when there are no parts. It is a watermark distance, not a
   * "missing vectors" count: rows with a vector inside the walked range are
   * already done, and rows re-queued by a merge are *behind* the cursor by
   * construction (the cursor is rewound to them).
   *
   * `semanticStats()` recomputes it from SQL (`max(parts.rowid)`); the
   * synchronous `stats.semantic` getter carries the value cached by the last
   * tick, so a caller that has never ticked reads `0` there instead of paying a
   * query on a property access.
   */
  semantic_index_lag: number;
  /** `embed_tokens_month` (card ⑧): tokens charged to the current calendar month. */
  embed_tokens_month: number;
  /**
   * `embed_failures_total` (card ⑧): provider throws **plus** bad vectors
   * (non-finite / wrong dimension). Cumulative for the instance's lifetime.
   */
  embed_failures_total: number;
  /** `semantic_disabled_reason` (card ⑧) — see `SemanticDisabledReason`. */
  semantic_disabled_reason: SemanticDisabledReason | null;
}

/**
 * What one `runSemanticBackfill()` call did (T625 round 4).
 *
 * `done` is "the queue reached the tail of `parts` in this call"; a bounded
 * `maxBatches` run that stopped early is `done: false` with the cursor moved,
 * which is exactly what a resumable queue should report.
 */
export interface SemanticBackfillResult {
  embedded: number;
  batches: number;
  done: boolean;
  /** The durable high-water mark after this call (`parts.rowid`). */
  cursor: number;
  paused_reason: string | null;
  /** Provider throws + bad vectors observed **by this call**. */
  failures: number;
}

/** The queue's synchronous gauge (`stats.semantic` / diagnostics). */
export interface SemanticBackfillState {
  cursor: number;
  paused: boolean;
  paused_reason: string | null;
  caught_up: boolean;
}

/** One part handed to the backfill: its key, the session it belongs to, its text. */
export interface SemanticEmbedItem {
  /** Raw business key (`part.id`) or the physical `<host>:<raw>` key. */
  key: string;
  sessionId: string;
  text: string;
}

/** What one `embedParts()` call did, and why it stopped (if it did). */
export interface SemanticEmbedResult {
  embedded: number;
  tokens: number;
  paused_reason: string | null;
}

/**
 * The query-side semantic counters (§15, T625 round 3).
 *
 * `scan_*` describe the **last** hybrid query (they are reset at its start); the
 * rest are cumulative for the lifetime of the instance. They are the evidence the
 * card asks for — "prove level ② does not touch the whole table" — as numbers a
 * test can assert and an ops gate can export, instead of a comment.
 *
 *   - `scan_sessions`     — `session_vector` rows read by level ① (the host's
 *                           sessions, or one when the query is session-scoped);
 *   - `scan_parts`        — `parts` rows read to resolve the Top-K sessions into
 *                           `storage_key`s (the join the card asks about: it is
 *                           the table `part_vectors` has no `session_id` for);
 *   - `scan_part_vectors` — `part_vectors` rows decoded and scored by level ②.
 *
 * `query_embeds` counts **provider calls** made by a query (not backfill), so a
 * product can see that hybrid costs one call per search, and `tokens_spent` is
 * the same number the monthly budget was charged.
 */
export interface SemanticQueryStats {
  query_embeds: number;
  tokens_spent: number;
  scan_sessions: number;
  scan_parts: number;
  scan_part_vectors: number;
  degraded_total: Record<SearchDegradedReason, number>;
  /**
   * Vector rows dropped because their `dim` is not the query's (§14.13 #4).
   * **Cumulative, and not a degradation by itself**: a handful of stale rows
   * under a half-finished re-embed is normal; `degraded_total['dim-mismatch']`
   * (i.e. *nothing* was comparable) is the state a UI must report.
   */
  skipped_dim_mismatch: number;
}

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
  /**
   * T627: make a bad document fail the batch again (the pre-tolerance
   * behaviour). Default `false` = **park** the offending mutation, record it in
   * `writeQuarantine()`, and still advance the cursor, so one poison frame can
   * never wedge the whole stream.
   *
   * Also settable with `NINI_STRICT_WRITE=1` (the option wins when both are
   * present). It exists only so a test can show the acceptance case going red
   * when parking is disabled — production never sets it.
   */
  strictWrite?: boolean;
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
  /**
   * The product switch of §6.2: `full` (index everything, mobile/desktop),
   * `onDemand` (only sessions a write or `requestIndex` touched — Web) or `off`
   * (probe, but never create `parts_fts` and never index). Default `full`;
   * `onDemand` differs only in that `open()` does not enumerate — the same
   * default as this card, where nothing enumerates unless `startSearchIndex()`
   * is called.
   */
  searchScope?: SearchScope;
  /**
   * The hard index budget of `onDemand` (§11, Web: **64 MB**). Ignored by the
   * `full` scope, whose limit is the disk threshold of §14 rather than a byte
   * count. Over budget the end degrades to `unsupported` (reason
   * `on-demand-budget-exceeded`) instead of quietly indexing past it.
   */
  onDemandBudgetBytes?: number;
  /**
   * How many bytes the index currently occupies. **Injectable** because the
   * honest answer needs the wasm/OPFS slice: today the default is
   * `(page_count - freelist_count) * page_size` — the whole file, which is an
   * *upper bound* on the index because `parts_fts` lives in the same file. A
   * caller that can measure the index itself (wasm) passes the true number;
   * a test passes an exact one so the budget gate is provable without pretending
   * a measurement that does not exist.
   */
  indexFootprint?: () => number | Promise<number>;
  /**
   * The indexer's budget / scheduler overrides (segment bytes and rows, debounce,
   * backoff, clock, event sink). The executor and the write gate are supplied by
   * this class — an indexer on a second connection would defeat the single-write
   * gate every other invariant rests on.
   */
  searchIndex?: SearchIndexOptions;
  /**
   * The reconciler's scheduler: full D13 sweep period, batch size, injected
   * clock, and the test seam for an interrupted `deleteHost`.
   */
  searchReconcile?: SearchReconcileOptions;
  /**
   * The deletion reclaimer's knobs (T624). Defaults: 7 days + `applied_seq`
   * lead 4096, 500 rows per statement, 8 statements per run, one run every
   * 15 minutes.
   */
  purge?: PurgeOptions;
  /**
   * Semantic search (§14.13, T625 round 2). Omitted ⇒ semantic is **off**:
   * no provider, no network, and the two vector tables stay empty.
   */
  semantic?: SemanticOptions;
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
  /**
   * The JSON text that will land in the `doc` column, serialized **once** by
   * `#prepareForCommit` on the event path and reused by `#rowValues` (T627).
   * `put()` never goes through the preparer, so it has none and `#rowValues`
   * falls back to an on-the-spot `JSON.stringify` — the pre-T627 behaviour.
   *
   * Critically this is the JSON of the object `#rowValues` actually stores:
   * for `parts` that is `withoutPartColumnFields(entry.doc)`, **not**
   * `entry.doc` (the merge fields live in columns). Caching `entry.doc` here
   * would make the stored `doc` disagree with the live write path.
   */
  docJson?: string;
}

export class SqliteStorage implements StoragePort {
  readonly #exec: SqlExecutor;
  #scope: AccountScope | null = null;
  #open = false;
  readonly #now: () => string;
  readonly #quotaBytes: number;
  readonly #autoMigrate: boolean;
  readonly #pushdown: boolean;
  /**
   * T627: when `true`, a bad document re-throws (pre-tolerance behaviour). The
   * default is `false` — park the mutation, keep the batch and the cursor.
   */
  readonly #strictWrite: boolean;
  /**
   * T627: in-memory write-path quarantine. Counters + a bounded sample ring +
   * one fixed-format `last_error`; exposed through `writeQuarantine()`.
   */
  readonly #writeQuarantine = {
    dropped_by_reason: { 'invalid-timestamp': 0, unserializable: 0 } as Record<
      WriteDropReason,
      number
    >,
    samples: [] as WriteQuarantineSample[],
    last_error: null as string | null,
  };
  readonly #maxSlots: number;
  readonly #onHostSlotEvent?: (event: HostSlotEvent) => void;
  readonly #onClose?: () => void | Promise<void>;
  readonly #searchScope: SearchScope;
  readonly #searchIndexOptions: SearchIndexOptions;
  readonly #searchReconcileOptions: SearchReconcileOptions;
  /** §11: `onDemand`'s hard budget (Web 64 MB); unused by `full` / `off`. */
  readonly #onDemandBudgetBytes: number;
  /** Injectable index-size estimate; `undefined` = whole-file upper bound. */
  readonly #indexFootprint?: () => number | Promise<number>;
  /**
   * `search_host_slot_exhausted_total` (§15, C15): how many hosts were written
   * with `SLOT_NONE` because the slot space was full. Counted here, next to the
   * write path that learns it, so an ops gate reads one number instead of
   * re-deriving "a host that is not indexable and has text".
   */
  #slotExhaustedTotal = 0;
  /** The probed capability; `'none'` until `open()` has decided (§6.2). */
  #capability: SearchCapability = 'none';
  /** Why it is `'none'` — a probe reason, `scope-off`, or a wiring failure. */
  #capabilityReason: string | undefined;
  /** The background indexer; `null` when FTS is unavailable or scope is `off`. */
  #indexer: SearchIndexer | null = null;
  /**
   * Writes queued or running behind `#exclusive` (§9.3). The indexer reads this
   * to decide "do not open a new segment while a write is waiting"; a segment
   * holds the gate for at most its own budget, so a write waits one segment.
   */
  #writeDepth = 0;
  /** Query-side counters (§15): shortfall pages and slot violations. */
  readonly #searchCounters = { page_shortfall_total: 0, slot_violation_total: 0 };
  /**
   * Reconciler counters (§15). Kept here, not in the indexer: the reconciler is
   * a storage-owned module and the gauge is one pull (`searchIndexStats()`).
   */
  readonly #reconcileCounters: Omit<
    SearchReconcileStats,
    'search_page_shortfall_total' | 'search_reconcile_ms_last' | 'search_reconcile_ms_p50' | 'search_reconcile_paused_reason'
  > = {
    search_fts_orphan_rows_deleted_total: 0,
    search_fts_missing_rows_total: 0,
    d3_skipped_building_total: 0,
    search_slot_orphan_sweeps_total: 0,
    search_slot_reclaimed_total: 0,
    search_orphan_slot_parts_total: 0,
    search_slot_mismatch_total: 0,
  };
  readonly #reconcileMs: number[] = [];
  #reconcileMsLast = 0;
  #reconcilePausedReason: string | null = null;
  readonly #reconcileClock: SearchIndexClock;
  readonly #reconcileIntervalMs: number;
  readonly #reconcileN: number;
  /** The one D13/periodic timer; `null` = nothing scheduled. */
  #reconcileTimer: unknown = null;
  #reconcileStopped = false;
  /**
   * `true` when the last D13 probe returned **no candidate slot** and nothing
   * has touched `hosts` / `search_slots` since (T624 §4). It is a memo, not a
   * cache of the database: every writer of those two tables goes through this
   * instance (`deleteHost`, `wipeScope`, `open`), and a single writer per
   * database is guaranteed by `application/tab-coordinator`. It only ever saves
   * the one candidate statement — never a sweep that still has candidates.
   */
  #sweepClean = false;
  /**
   * The purge executor's cursor per host (`rowid` keyset per store) and the
   * tombstone keys the writer recorded in memory (zero statements — the write
   * path may not grow, T631). Both are **pure accelerators**: the durable trace
   * of a deletion is the tombstone row, so losing either only delays a purge to
   * the next sweep cycle.
   */
  readonly #purgeCursor = new Map<string, PurgeCursor>();
  readonly #purgeCascades = new Map<string, { sessions: Set<string>; messages: Set<string> }>();
  readonly #purgeCounters = {
    deleted_rows_purged_total: zeroPurgeCounts(),
    orphan_rows_total: zeroPurgeCounts(),
    purge_lag: 0,
    purge_paused_reason: null as string | null,
  };
  readonly #purgeOptions: PurgeOptions;
  readonly #purgeIntervalMs: number;
  #purgeTimer: unknown = null;
  #purgeStopped = false;
  /** The injected semantic provider (null = semantic search has no implementation). */
  readonly #embedding: EmbeddingProvider | null;
  /** `enabled && provider != null`; budget is a separate gate (§14.13 #3). */
  readonly #semanticConfigured: boolean;
  /** Monthly token ceiling; `0` = off, default. */
  readonly #semanticBudget: number;
  /**
   * In-memory view of the monthly budget. The **durable** truth is two `meta`
   * rows (`SEMANTIC_META_KEYS`); this is the hot copy loaded at `open()` and
   * updated by the backfill, so `stats.semantic` is synchronous without a query.
   */
  readonly #semanticState = {
    month: '',
    tokensUsed: 0,
    /** The last provider call's token count — the projection used to refuse the next over-budget call. */
    lastTokens: 0,
    pausedReason: null as string | null,
    /** Vectors refused (non-finite / wrong length); never written to a BLOB. */
    rejected: 0,
    /**
     * Provider throws (network down, model unreachable) seen by the backfill or
     * a query. Counted where the throw happens, so `embed_failures_total` is
     * `failures + rejected` and cannot double count.
     */
    failures: 0,
    /**
     * The reason of the **last** degradation a `mode: 'hybrid'` query reported
     * (`disabled` / `budget` / `offline` / `no-vectors` / `dim-mismatch`), or
     * `null` after a successful fused page. It is what makes
     * `semantic_disabled_reason` agree with the page the UI last showed.
     */
    lastDegraded: null as SearchDegradedReason | null,
  };
  /**
   * The background embedder's state (T625 round 4, card ⑦).
   *
   * The cursor is the durable `meta` high-water mark; everything else here is
   * in-process scheduling. `running` deduplicates concurrent callers (a timer
   * tick and an explicit test call must not walk the same page twice).
   */
  readonly #semanticBackfill = {
    cursor: 0,
    paused: false,
    pauseReason: null as string | null,
    running: null as Promise<SemanticBackfillResult> | null,
    timer: null as unknown,
    stopped: false,
    caughtUp: false,
    /**
     * `false` until the host calls `startSemanticBackfill()`. A write nudges the
     * queue only once it has been started, which is what keeps the default
     * instance (and a test using the explicit tick) free of background timers:
     * "the user turned semantic search on" is a call a shell makes, not a side
     * effect of `open()`.
     */
    started: false,
    /** Cached watermark distance; `semanticStats()` recomputes it from SQL. */
    lag: 0,
  };
  /**
   * Query-side counters — see `SemanticQueryStats`. `scan_*` are per query (the
   * level costs of the last hybrid request); everything else accumulates.
   */
  readonly #semanticQuery: SemanticQueryStats = {
    query_embeds: 0,
    tokens_spent: 0,
    scan_sessions: 0,
    scan_parts: 0,
    scan_part_vectors: 0,
    degraded_total: { disabled: 0, budget: 0, offline: 0, 'no-vectors': 0, 'dim-mismatch': 0 },
    skipped_dim_mismatch: 0,
  };
  /**
   * `true` ⇒ level ② reads every vector row of the host instead of the Top-K
   * sessions'. Test seam only (`SemanticOptions.__test.scanAll`); production must
   * never set it.
   */
  readonly #semanticScanAll: boolean;
  /** Level ① depth (`SemanticOptions.topK`, default 20). */
  readonly #semanticTopK: number;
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
    this.#strictWrite = options.strictWrite ?? strictWriteFromEnv();
    this.#maxSlots = options.maxSlots ?? MAX_SLOTS;
    // The counter is the storage's own fact about itself (C15), so the wrapper is
    // installed even when the caller passes no sink — otherwise
    // `search_host_slot_exhausted_total` would read 0 in production, where nobody
    // subscribes, and the gauge would only ever be populated by tests.
    const onHostSlotEvent = options.onHostSlotEvent;
    this.#onHostSlotEvent = (event) => {
      if (event.type === 'host_slot_exhausted') this.#slotExhaustedTotal += 1;
      onHostSlotEvent?.(event);
    };
    this.#onClose = options.onClose;
    this.#searchScope = options.searchScope ?? 'full';
    this.#onDemandBudgetBytes = options.onDemandBudgetBytes ?? ON_DEMAND_BUDGET_BYTES;
    this.#indexFootprint = options.indexFootprint;
    this.#searchIndexOptions = options.searchIndex ?? {};
    this.#searchReconcileOptions = options.searchReconcile ?? {};
    // One clock drives both the reconciler and the purger, so `unref` is put
    // here once instead of at every scheduling site (T637): these are 10- and
    // 15-minute housekeeping timers waiting for "the next time nobody is
    // waiting on me" — background — and a caller that forgets `close()` must
    // not pin a CLI / test / script open. This clock has no foreground yield:
    // both `setTimeout` uses below are timer callbacks, never a step inside an
    // awaited call, so nothing here may be referenced. (The indexer is the one
    // place with both roles; its sleep is a separate method.) An injected clock
    // is untouched — see `./sqlite/unref-timer.ts` for the rule.
    this.#reconcileClock = this.#searchReconcileOptions.clock ?? {
      now: () => Date.now(),
      setTimeout: (run, ms) => backgroundTimeout(run, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
    };
    const interval = Math.floor(this.#searchReconcileOptions.intervalMs ?? 600_000);
    this.#reconcileIntervalMs = Number.isFinite(interval) && interval >= 0 ? interval : 600_000;
    const n = Math.floor(this.#searchReconcileOptions.n ?? RECONCILE_DEFAULT_N);
    this.#reconcileN = Number.isFinite(n) && n > 0 ? n : RECONCILE_DEFAULT_N;
    this.#purgeOptions = options.purge ?? {};
    const purgeInterval = Math.floor(this.#purgeOptions.intervalMs ?? PURGE_INTERVAL_MS);
    // `0` is "no timer" (a test drives `runPurge()`, or an entry hooks its own
    // OS background window); a negative/garbage value falls back to the default.
    this.#purgeIntervalMs =
      purgeInterval === 0
        ? 0
        : Number.isFinite(purgeInterval) && purgeInterval > 0
          ? purgeInterval
          : PURGE_INTERVAL_MS;
    const semantic = options.semantic ?? {};
    this.#embedding = semantic.provider ?? null;
    this.#semanticConfigured = (semantic.enabled ?? false) && this.#embedding !== null;
    const budget = Math.floor(semantic.monthlyTokenBudget ?? 0);
    this.#semanticBudget = Number.isFinite(budget) && budget > 0 ? budget : 0;
    // `__test` is deliberately underscored: nothing in the product may reach it.
    this.#semanticScanAll = semantic.__test?.scanAll === true;
    const topK = Math.floor(Number(semantic.topK ?? SEMANTIC_TOP_SESSIONS));
    this.#semanticTopK = Number.isFinite(topK) ? Math.min(1024, Math.max(1, topK)) : SEMANTIC_TOP_SESSIONS;
  }

  /**
   * Write-path identity accounting (§3.7.1): `parts` writes that had no
   * recomputable identity, and duplicates merged into the row that owned it.
   */
  get stats(): PartIdentityStats & { semantic: SemanticStats } {
    return { ...this.#identity, semantic: this.#semanticSnapshot() };
  }

  /**
   * Rows this database refused to persist **by design** (T627): an invalid
   * timestamp or an un-JSON-able document. They are parked, not failed — the
   * rest of the batch and the cursor still commit — so a single poison frame on
   * a reconnecting socket cannot wedge the stream for ever.
   *
   * This is **memory + counters only** (no DDL, no table): a durable quarantine
   * would be an unbounded queue, and the durable repair is the next
   * snapshot/resync, which will simply not contain the broken row. The counters
   * make the loss observable; the bounded sample ring says which entity it was.
   */
  writeQuarantine(): WriteQuarantineStats {
    return {
      dropped_total:
        this.#writeQuarantine.dropped_by_reason['invalid-timestamp'] +
        this.#writeQuarantine.dropped_by_reason.unserializable,
      dropped_by_reason: { ...this.#writeQuarantine.dropped_by_reason },
      samples: this.#writeQuarantine.samples.map((sample) => ({ ...sample })),
      last_error: this.#writeQuarantine.last_error,
    };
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
    this.#views.clear();
    // A fresh instance knows nothing about the previous one's D13/purge state:
    // the first tick must probe the database, not trust a memo.
    this.#sweepClean = false;
    this.#purgeCursor.clear();
    this.#purgeCascades.clear();
    const schema = await ensureSchema(this.#exec, { autoMigrate: this.#autoMigrate });
    // The order is a contract (§6.3): pragmas (executor) → schema → VACUUM (only
    // while `parts_fts` is absent/empty) → probe → create the FTS table. Every
    // step below is caught: a platform whose SQLite lacks FTS5 must start the
    // app and report "search unavailable", never fail `open()` (P0-1).
    await this.#applySearchCapabilities(schema.migrated);
    for (const store of Object.keys(KEY_PATHS) as StoreName[]) {
      const rows = await this.#exec.all<{ name: unknown; pk: unknown }>(`PRAGMA table_info(${store})`);
      this.#columns.set(
        store,
        rows.map((row) => ({ name: String(row.name), pk: Number(row.pk ?? 0) })),
      );
    }
    await this.#loadSemanticBudget();
    // A reopen re-arms the queue at the persisted high-water mark: the cursor
    // is durable, so a restart continues instead of re-embedding history.
    this.#semanticBackfill.stopped = false;
    this.#semanticBackfill.caughtUp = false;
    this.#semanticBackfill.started = false;
    this.#scope = { ...scope };
    this.#open = true;
    await this.#startSearchIndexer();
    await this.#startReconciler();
    this.#startPurger();
  }

  /** Storage-level capability (`'fts5'` / `'none'`), probed at `open()` (§6.2). */
  get searchCapability(): SearchCapability {
    return this.#capability;
  }

  /** The readable reason behind `'none'` (`undefined` when FTS is available). */
  get searchCapabilityReason(): string | undefined {
    return this.#capabilityReason;
  }

  /**
   * §8.2 step 3 / §8.3: mark the given sessions dirty **inside the caller's
   * transaction**.
   *
   * Two statements per `DIRTY_SESSIONS_PER_STATEMENT` chunk — `search_dirty` is
   * an UPSERT (`rev = rev + 1`, so N writes between two rebuilds collapse into
   * one row) and `search_sessions` is `DO NOTHING` (a rebuild must never be
   * knocked back to `pending` by a write it already incorporated). The session
   * list is deduplicated by the caller, so a 500-row single-session batch and a
   * one-row batch cost the same here.
   */
  async #markDirty(host: HostId, sessions: ReadonlySet<string>): Promise<void> {
    if (sessions.size === 0) return;
    const markedAt = this.#now();
    const list = [...sessions];
    for (let at = 0; at < list.length; at += DIRTY_SESSIONS_PER_STATEMENT) {
      const chunk = list.slice(at, at + DIRTY_SESSIONS_PER_STATEMENT);
      const tuple = '(?, ?, 1, ?)';
      const dirtyParams: SqlValue[] = [];
      const sessionParams: SqlValue[] = [];
      for (const session of chunk) {
        dirtyParams.push(String(host), session, markedAt);
        sessionParams.push(String(host), session);
      }
      await this.#exec.run(
        'INSERT INTO search_dirty (host_id, session_id, rev, marked_at) VALUES ' +
          `${chunk.map(() => tuple).join(', ')} ` +
          'ON CONFLICT(host_id, session_id) DO UPDATE SET rev = rev + 1, marked_at = excluded.marked_at',
        dirtyParams,
      );
      await this.#exec.run(
        'INSERT INTO search_sessions (host_id, session_id, status) VALUES ' +
          `${chunk.map(() => '(?, ?, \'pending\')').join(', ')} ` +
          'ON CONFLICT(host_id, session_id) DO NOTHING',
        sessionParams,
      );
    }
  }

  /**
   * §6.3 `applyCapabilities()`: probe, then create the FTS table — all in a
   * try/catch that **never** propagates.
   *
   * The failure taxonomy is the point: a probe that returns `'none'` is a
   * platform fact and is recorded in `meta`; an exception anywhere in this
   * method (VACUUM refused by a VFS, `meta` write rejected, `SEARCH_DDL` failing
   * on a build whose probe lied) downgrades to `'none'` with
   * `search_probe_error += 1`. Neither outcome is allowed to make `open()`
   * throw — that is the bug this slice exists to prevent.
   */
  async #applySearchCapabilities(migrated: boolean): Promise<void> {
    try {
      await this.#maybeVacuum(migrated);
      const probe = await probeSearch(this.#exec);
      const scopeAllows = this.#searchScope !== 'off';
      const usable = probe.capability === 'fts5' && scopeAllows;
      if (usable) await this.#exec.exec(SEARCH_DDL);
      this.#capability = usable ? 'fts5' : 'none';
      this.#capabilityReason = usable
        ? undefined
        : scopeAllows
          ? (probe.reason ?? 'fts5 unavailable')
          : 'scope-off';
      await this.#writeProbeMeta(probe, usable);
    } catch (error) {
      this.#capability = 'none';
      this.#capabilityReason = errorMessage(error);
      await this.#recordProbeError(this.#capabilityReason).catch(() => undefined);
    }
  }

  /**
   * §5.4 / §14.1: a whole-database `VACUUM` is only legal while `parts_fts` is
   * absent or empty (it moves rowids, and an FTS posting that points at a moved
   * rowid is silently wrong). It is therefore run **before** the probe creates
   * the table, and only when the database just rebuilt (or has free pages).
   */
  async #maybeVacuum(migrated: boolean): Promise<void> {
    // §5.4/§14.1: only the v3→v4 rebuild may VACUUM; in steady state the
    // reclaiming path is `PRAGMA incremental_vacuum`, never a full rewrite.
    if (!migrated) return;
    const fts = await this.#exec.get(
      "SELECT name FROM sqlite_master WHERE name = 'parts_fts'",
    );
    if (fts) {
      // A VACUUM with a non-empty FTS index would move the rowids the postings
      // point at (§14.1); only an absent/empty index is safe to rewrite.
      const any = await this.#exec.get('SELECT 1 AS one FROM parts_fts LIMIT 1');
      if (any) return;
    }
    await this.#exec.exec('VACUUM');
  }

  /** One multi-row `meta` UPSERT; never touches `search_epoch`. */
  async #writeProbeMeta(probe: SearchProbe, usable: boolean): Promise<void> {
    const rows: Array<[string, SqlValue]> = [
      [SEARCH_META.capability, usable ? 'fts5' : 'none'],
      [SEARCH_META.scope, this.#searchScope],
      [SEARCH_META.fts5, probe.fts5 ? 1 : 0],
      [SEARCH_META.trigram, probe.trigram ? 1 : 0],
      [SEARCH_META.contentlessDelete, probe.contentlessDelete ? 1 : 0],
      [SEARCH_META.reason, usable ? '' : (probe.reason ?? (this.#searchScope === 'off' ? 'scope-off' : ''))],
      [SEARCH_META.buildState, usable ? 'idle' : 'done'],
      // A pause is a property of *this* process; a reopen starts unpaused, so the
      // label must not keep describing a dead instance.
      [SEARCH_META.pausedReason, ''],
    ];
    await this.#exec.run(
      `INSERT INTO meta (key, value) VALUES ${rows.map(() => '(?, ?)').join(', ')} ` +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      rows.flatMap(([key, value]) => [key, value]),
    );
  }

  /** `search_probe_error += 1`: the probe itself threw (not "said no"). */
  async #recordProbeError(reason: string): Promise<void> {
    await this.#exec.run(
      'INSERT INTO meta (key, value) VALUES (?, 1) ' +
        'ON CONFLICT(key) DO UPDATE SET value = coalesce(value, 0) + 1',
      [SEARCH_META.probeError],
    );
    await this.#exec.run(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [SEARCH_META.capability, 'none'],
    );
    await this.#exec.run(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [SEARCH_META.reason, reason],
    );
  }

  /**
   * Build the indexer for an FTS-capable database and resume its queue.
   *
   * `open()` does **not** enumerate and does not read `parts` (§9.7). It only
   * resets a `building` session left by a crash (§9.1: the rebuild is
   * idempotent) and re-reads the dirty marks, so a write that committed just
   * before the crash is not lost. Both are small `search_*` reads; neither
   * touches `parts` or starts a build.
   */
  async #startSearchIndexer(): Promise<void> {
    if (this.#capability !== 'fts5' || this.#searchScope === 'off') return;
    const indexer = new SearchIndexer({
      ...this.#searchIndexOptions,
      executor: this.#exec,
      // A segment goes through the same single-writer gate as a write, but it
      // must **not** count as a write: the indexer would then see its own
      // segment in `writeDepth()` and never start.
      runExclusive: (run) => this.#exclusive(run, false),
      writeDepth: () => this.#writeDepth,
      now: this.#now,
      // T651: the on-demand ceiling is enforced by the indexer itself, at the
      // segment boundary. The `full` scope has no byte ceiling (§11).
      ...(this.#searchScope === 'onDemand'
        ? {
            budget: {
              bytes: this.#onDemandBudgetBytes,
              ...(this.#indexFootprint ? { footprint: this.#indexFootprint } : {}),
            },
          }
        : {}),
    });
    this.#indexer = indexer;
    try {
      // **Awaited, inside the gate.** Both statements are tiny, but a background
      // promise racing the caller's first write on the same connection is how a
      // nested `begin()` silently rolls back someone else's transaction (found by
      // `host-slot` going red while this ran detached).
      await this.#exclusive(async () => {
        await this.#exec.run(
          "UPDATE search_sessions SET status = 'pending', last_error = 'recovered-after-crash' " +
            "WHERE status = 'building'",
        );
      }, false);
      await indexer.resumeFromLedger();
    } catch (error) {
      // A stale/half-migrated database must not keep the app from starting.
      this.#capabilityReason = errorMessage(error);
    }
  }

  /**
   * D1–D13 for one host (`§10`). Public for tests and for the periodic tick.
   *
   * The whole pass runs as **one exclusive transaction**: a reconciler that
   * committed half a set difference would leave a cursor pointing into a state
   * nobody re-read. Writes queue behind it like any other background segment
   * (§9.3); the bulk of a pass is page reads, not deletes.
   */
  async runReconcile(host: HostId): Promise<ReconcileHostResult> {
    this.#assertOpen();
    const empty: ReconcileHostResult = {
      ran: false,
      skipped: this.#capability === 'fts5' ? null : 'no-fts5',
      skippedBuilding: false,
      slotMismatch: false,
      slotMismatchRows: 0,
      pausedReason: null,
      deleted: 0,
      missing: 0,
      pendingSessions: [],
      iterations: 0,
    };
    if (this.#capability !== 'fts5') return empty;
    const started = this.#reconcileClock.now();
    const outcome = await this.#exclusive(
      () =>
        reconcileHost(this.#exec, host, {
          N: this.#reconcileN,
          now: this.#now(),
        }),
      true,
    );
    const elapsed = Math.max(0, this.#reconcileClock.now() - started);
    this.#reconcileMsLast = elapsed;
    this.#reconcileMs.push(elapsed);
    if (this.#reconcileMs.length > 50) this.#reconcileMs.shift();
    this.#reconcileCounters.search_fts_orphan_rows_deleted_total += outcome.deleted;
    this.#reconcileCounters.search_fts_missing_rows_total += outcome.missing;
    if (outcome.skippedBuilding) this.#reconcileCounters.d3_skipped_building_total += 1;
    if (outcome.slotMismatch) {
      this.#reconcileCounters.search_slot_mismatch_total += outcome.slotMismatchRows;
      if (outcome.pausedReason !== null) this.#reconcilePausedReason = outcome.pausedReason;
    }
    // A rolled-back pass wakes nobody; a committed one wakes the rebuilds its
    // `search_dirty` rows describe (the timer only arms, never queries).
    if (outcome.pendingSessions.length > 0) {
      this.#indexer?.notify(host, outcome.pendingSessions);
    }
    return outcome;
  }

  /**
   * D13 over the whole slot space (`§14.2`), one transaction.
   *
   * **Cost (T624 §4).** The old shape walked `[0, maxSlots)` and sent one
   * `SELECT hosts` plus up to three counts per slot — 1024 slots meant ~4096
   * statements per tick, mostly about slots that had never held a row. It is now
   * **one** candidate probe (`sweepOrphanSlots`' union of the tombstoned hosts
   * and the allocator's orphan slots) and work only for the candidates it
   * returns. No statement touches `parts`, `parts_fts` or `search_docs` unless a
   * candidate slot actually has residue, and nothing scans 120k rows: the probe
   * is an index lookup on `hosts` plus a scan of `search_slots` (one row per
   * host, ≤1024).
   *
   * When that probe returns nothing, the memo `#sweepClean` skips even the probe
   * until something that can create a candidate (`deleteHost`, `wipeScope`,
   * `open`) happens. A steady-state database therefore sends **zero** statements
   * per tick, and the first tick after a restart sends exactly one.
   */
  async runReconcileSweep(): Promise<SweepOrphanSlotsResult> {
    this.#assertOpen();
    if (this.#capability !== 'fts5') {
      return { swept: 0, reclaimed: 0, orphanParts: 0, removedHosts: [], candidates: 0 };
    }
    if (this.#sweepClean) {
      return { swept: 0, reclaimed: 0, orphanParts: 0, removedHosts: [], candidates: 0 };
    }
    const result = await this.#exclusive(
      () => sweepOrphanSlots(this.#exec, { maxSlots: this.#maxSlots }),
      true,
    );
    this.#reconcileCounters.search_slot_orphan_sweeps_total += result.swept;
    this.#reconcileCounters.search_slot_reclaimed_total += result.reclaimed;
    this.#reconcileCounters.search_orphan_slot_parts_total += result.orphanParts;
    if (result.candidates === 0) this.#sweepClean = true;
    return result;
  }

  /**
   * Reconcile every live host once. Public so a mobile entry can hook it to an
   * OS background window; the periodic tick uses the same method.
   */
  async reconcileAllHosts(): Promise<number> {
    this.#assertOpen();
    if (this.#capability !== 'fts5') return 0;
    const rows = await this.#exclusive(
      () =>
        this.#exec.all<{ host_id: unknown }>(
          'SELECT host_id FROM hosts WHERE slot >= 0 AND deleting_at IS NULL',
        ),
      false,
    );
    let count = 0;
    for (const row of rows) {
      if (typeof row.host_id !== 'string') continue;
      await this.runReconcile(row.host_id as HostId);
      count += 1;
    }
    return count;
  }

  /** Arm the existing timer (one at a time). No SQL. */
  #scheduleReconcile(delay: number): void {
    if (this.#reconcileStopped || this.#capability !== 'fts5') return;
    if (this.#reconcileTimer !== null) {
      this.#reconcileClock.clearTimeout(this.#reconcileTimer);
      this.#reconcileTimer = null;
    }
    this.#reconcileTimer = this.#reconcileClock.setTimeout(() => {
      this.#reconcileTimer = null;
      void this.#reconcileTick().catch(() => undefined);
    }, Math.max(0, delay));
  }

  #stopReconciler(): void {
    this.#reconcileStopped = true;
    if (this.#reconcileTimer !== null) {
      this.#reconcileClock.clearTimeout(this.#reconcileTimer);
      this.#reconcileTimer = null;
    }
  }

  /**
   * Startup. A tombstone (`deleting_at NOT NULL`) means an interrupted
   * `deleteHost`: sweep on the next timer turn. Otherwise the first full D13
   * sweep waits one interval, so `open()` never scans `parts` (§16 #1).
   */
  async #startReconciler(): Promise<void> {
    if (this.#capability !== 'fts5' || this.#searchScope === 'off') return;
    this.#reconcileStopped = false;
    let tombstone = false;
    try {
      tombstone = await this.#exclusive(
        async () =>
          (await this.#exec.get(
            'SELECT 1 AS one FROM hosts WHERE deleting_at IS NOT NULL LIMIT 1',
          )) !== undefined,
        false,
      );
    } catch {
      // A half-migrated database must not keep the app from starting.
    }
    this.#scheduleReconcile(tombstone ? 0 : this.#reconcileIntervalMs);
  }

  async #reconcileTick(): Promise<void> {
    if (this.#reconcileStopped || !this.#open) return;
    try {
      await this.runReconcileSweep();
      await this.reconcileAllHosts();
    } finally {
      if (!this.#reconcileStopped) this.#scheduleReconcile(this.#reconcileIntervalMs);
    }
  }

  /* ------------------------------------------------------ deletion reclaimer */

  /**
   * Physically delete what a deletion event (or, failing that, an orphan whose
   * grace and watermarks have passed) made dead (T624).
   *
   * Runs as **its own segment** inside `#exclusive` — one transaction per host —
   * so it never interleaves with a business write, and it is safe to kill: the
   * eligibility of every row is a function of the row itself, so the next call
   * re-reads what is left. It never sends a statement on the write path: the
   * tombstone keys are recorded in memory (`#noteDeletion`), and the durable
   * trace is the tombstone row itself.
   *
   * Public so a mobile entry can hook it to an OS background window; the timer
   * below is the default driver.
   */
  async runPurge(host?: HostId, options: PurgeOptions = {}): Promise<PurgeRunResult> {
    this.#assertOpen();
    const targets: readonly HostId[] = host === undefined ? await this.hosts() : [host];
    const merged: PurgeRunResult = {
      hosts: 0,
      purged: zeroPurgeCounts(),
      cascaded: zeroPurgeCounts(),
      orphaned: zeroPurgeCounts(),
      skipped: 0,
      indexRows: 0,
      batches: 0,
      lag: 0,
      pausedReason: null,
    };
    const notify: Array<{ host: HostId; sessions: Set<string> }> = [];
    let paused: string | null = null;
    for (const target of targets) {
      const key = String(target);
      const outcome = await this.#exclusive(async () => {
        const cursor = await this.#exec.get<{ applied_seq: unknown; mode: unknown }>(
          'SELECT applied_seq, mode FROM stream_cursors WHERE storage_key = ?',
          [key],
        );
        const hints = this.#cascadesOf(target);
        const result = await purgeDeletedRows(this.#exec, {
          host: key,
          now: this.#now(),
          appliedSeq: asInteger(cursor?.applied_seq) ?? 0,
          mode: typeof cursor?.mode === 'string' ? cursor.mode : null,
          retentionMs: options.retentionMs ?? this.#purgeOptions.retentionMs ?? DELETED_ROWS_RETENTION_MS,
          seqLead: options.seqLead ?? this.#purgeOptions.seqLead ?? DELETED_ROWS_SEQ_LEAD,
          batchRows: options.batchRows ?? this.#purgeOptions.batchRows ?? PURGE_BATCH_ROWS,
          maxBatches: options.maxBatches ?? this.#purgeOptions.maxBatches ?? PURGE_MAX_BATCHES_PER_RUN,
          searchSide: this.#capability === 'fts5',
          ...(this.#purgeCursor.has(key) ? { cursor: this.#purgeCursor.get(key) } : {}),
          cascade: hints,
        });
        this.#purgeCursor.set(key, result.cursor);
        this.#rememberCascades(target, result.pendingCascade);
        const dirty = new Set(result.dirtySessions);
        // A purged part disappears from `parts` *and* from the ledger; the
        // session's `fts_rows` is now a stale count, so mark it dirty in this
        // same transaction (a failed mark must fail the purge — §8.2) and let
        // the indexer rebuild it once after the commit.
        if (dirty.size > 0) await this.#markDirty(target, dirty);
        return { result, dirty };
      });
      const { result, dirty } = outcome;
      merged.hosts += 1;
      for (const store of PURGE_STORES) {
        merged.purged[store] += result.purged[store];
        merged.cascaded[store] += result.cascaded[store];
        merged.orphaned[store] += result.orphaned[store];
        this.#purgeCounters.deleted_rows_purged_total[store] += result.purged[store];
        this.#purgeCounters.orphan_rows_total[store] += result.orphaned[store];
      }
      merged.indexRows += result.indexRows;
      merged.batches += result.batches;
      merged.lag += result.lag;
      merged.skipped += result.skipped;
      if (result.pausedReason === 'stream-lagging') paused = 'stream-lagging';
      else if (paused === null && result.pausedReason !== null) paused = result.pausedReason;
      if (dirty.size > 0) notify.push({ host: target, sessions: dirty });
    }
    merged.pausedReason = paused;
    this.#purgeCounters.purge_lag = merged.lag;
    this.#purgeCounters.purge_paused_reason = paused;
    // Outside the gate, same place as `#commitEvents`: the timer only arms.
    for (const entry of notify) this.#indexer?.notify(entry.host, entry.sessions);
    return merged;
  }

  /**
   * The pull-based gauges (T624 §5), same shape as `searchIndexStats()`: one
   * call, no polling, no timer.
   *
   * `purge_lag` is the concrete answer to "the reclaimer is running but cannot
   * keep up": it is what the last run left behind (open sweep cycles + undrained
   * cascade hints), so a value that stays above zero across runs means new
   * deletions are arriving faster than the budget drains them.
   */
  purgeStats(): PurgeStats {
    return {
      deleted_rows_purged_total: { ...this.#purgeCounters.deleted_rows_purged_total },
      orphan_rows_total: { ...this.#purgeCounters.orphan_rows_total },
      purge_lag: this.#purgeCounters.purge_lag,
      purge_paused_reason: this.#purgeCounters.purge_paused_reason,
    };
  }

  /** The tombstone keys this host's writer recorded since the last purge. */
  #cascadesOf(host: HostId): { sessions: string[]; messages: string[] } {
    const bucket = this.#purgeCascades.get(String(host));
    if (!bucket) return { sessions: [], messages: [] };
    return { sessions: [...bucket.sessions], messages: [...bucket.messages] };
  }

  /** Replace the bucket with the hints the run could not drain. */
  #rememberCascades(host: HostId, pending: { sessions: string[]; messages: string[] }): void {
    const key = String(host);
    if (pending.sessions.length === 0 && pending.messages.length === 0) {
      this.#purgeCascades.delete(key);
      return;
    }
    const bucket = this.#purgeCascades.get(key) ?? {
      sessions: new Set<string>(),
      messages: new Set<string>(),
    };
    bucket.sessions = new Set(pending.sessions);
    bucket.messages = new Set(pending.messages);
    this.#purgeCascades.set(key, bucket);
  }

  /**
   * Record a deletion event's key — **zero statements** (T631: the write path
   * may not grow). `store` must be `sessions` or `messages`, and the document
   * must be a tombstone, so only a real deletion event puts anything here.
   *
   * The bucket is a *latency* optimisation, never the authority: the tombstone
   * row is what the executor re-reads before it deletes a child (a rolled-back
   * transaction may have left a hint behind, and a hint is not a fact).
   */
  #noteDeletion(host: HostId, store: StoreName, doc: Doc): void {
    if (store !== 'sessions' && store !== 'messages') return;
    if (doc.deleted !== 1) return;
    const id = doc.id;
    if (typeof id !== 'string' || id === '') return;
    const key = String(host);
    const bucket =
      this.#purgeCascades.get(key) ?? { sessions: new Set<string>(), messages: new Set<string>() };
    const target = store === 'sessions' ? bucket.sessions : bucket.messages;
    target.add(id);
    // Bounded like the applier's dedupe table: dropping the *oldest* hint only
    // delays that cascade to the sweep arm, which reads the tombstone itself.
    if (target.size > MAX_CASCADE_HINTS) {
      const oldest = target.values().next().value;
      if (oldest !== undefined) target.delete(oldest);
    }
    this.#purgeCascades.set(key, bucket);
  }

  #startPurger(): void {
    this.#purgeStopped = false;
    if (this.#purgeIntervalMs <= 0) return;
    this.#schedulePurge(this.#purgeIntervalMs);
  }

  #schedulePurge(delay: number): void {
    if (this.#purgeStopped || this.#purgeIntervalMs <= 0) return;
    if (this.#purgeTimer !== null) {
      this.#reconcileClock.clearTimeout(this.#purgeTimer);
      this.#purgeTimer = null;
    }
    this.#purgeTimer = this.#reconcileClock.setTimeout(() => {
      this.#purgeTimer = null;
      void this.#purgeTick().catch(() => undefined);
    }, Math.max(0, delay));
  }

  #stopPurger(): void {
    this.#purgeStopped = true;
    if (this.#purgeTimer !== null) {
      this.#reconcileClock.clearTimeout(this.#purgeTimer);
      this.#purgeTimer = null;
    }
  }

  /** One background segment. A reclaimer never fails the app (§P0-1 spirit). */
  async #purgeTick(): Promise<void> {
    if (this.#purgeStopped || !this.#open) return;
    try {
      await this.runPurge();
    } catch {
      // A half-migrated / locked database must not keep the app from starting.
    } finally {
      if (!this.#purgeStopped) this.#schedulePurge(this.#purgeIntervalMs);
    }
  }

  /** Pause indexing (§9.3 rule 6 / §19 #19). No-op when FTS is unavailable. */
  pauseSearchIndex(reason: string): void {
    this.#indexer?.pause(reason);
    void this.#writeSearchMeta(SEARCH_META.pausedReason, reason)
      .then(() => this.#writeSearchMeta(SEARCH_META.buildState, 'paused'))
      .catch(() => undefined);
  }

  /** Resume; the in-process watermark continues the interrupted session. */
  resumeSearchIndex(): void {
    this.#indexer?.resume();
    void this.#writeSearchMeta(SEARCH_META.pausedReason, '').catch(() => undefined);
  }

  /**
   * One `meta` row, written **through the gate**: a bare `exec.run` can land
   * inside another caller's transaction on the same connection (the same defect
   * `#startSearchIndexer` documents).
   */
  async #writeSearchMeta(key: string, value: SqlValue): Promise<void> {
    await this.#exclusive(async () => {
      await this.#exec.run(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [key, value],
      );
    }, false);
  }

  /** §9.4: enumerate the whole workspace and drain in the background. */
  async startSearchIndex(): Promise<{ sessions: number; rows: number }> {
    this.#assertOpen();
    if (!this.#indexer) return { sessions: 0, rows: 0 };
    // §11 ②, "不后台补、不预热、不空闲扫历史": `onDemand` has exactly one
    // trigger (`requestIndex(session)`). Enumerating here would silently turn the
    // Web end into the `full` scope, which is the one thing the switch prevents.
    if (this.#searchScope === 'onDemand') return { sessions: 0, rows: 0 };
    return this.#indexer.start();
  }

  /** §15 gauges + the scheduler's counters (`search_index_lag{…}` etc.). */
  async searchIndexStats(): Promise<SearchIndexStats & SearchReconcileStats> {
    this.#assertOpen();
    const reconcile: SearchReconcileStats = {
      ...this.#reconcileCounters,
      search_page_shortfall_total: this.#searchCounters.page_shortfall_total,
      search_reconcile_ms_last: this.#reconcileMsLast,
      search_reconcile_ms_p50: median(this.#reconcileMs),
      search_reconcile_paused_reason: this.#reconcilePausedReason,
    };
    if (!this.#indexer) {
      return {
        search_index_lag_sessions: 0,
        search_index_lag_rows: 0,
        search_index_build_ms_last: 0,
        search_index_build_ms_p50: 0,
        search_index_builds_total: 0,
        search_index_failures_total: 0,
        search_index_segments_total: 0,
        search_index_queued_sessions: 0,
        search_index_paused_reason: null,
        search_hot_backoff_total: 0,
        search_index_budget_bytes: this.#searchScope === 'onDemand' ? this.#onDemandBudgetBytes : null,
        search_index_footprint_bytes: 0,
        search_index_over_budget_total: 0,
        ...reconcile,
      };
    }
    const stats = await this.#indexer.stats();
    return {
      ...stats,
      ...reconcile,
    };
  }

  /** Query-side counters (§15): page shortfalls and slot violations. */
  get searchQueryStats(): { page_shortfall_total: number; slot_violation_total: number } {
    return { ...this.#searchCounters };
  }

  /**
   * T651 — the budget, measured. `search_index_budget_bytes` et al. on
   * `searchIndexStats()` are the indexer's view; this one answers the two
   * questions a diagnostics page (and the card's test) asks: *how big is the
   * index, by which口径*, and *how many sessions did the ceiling stop*.
   */
  async searchBudgetStats(): Promise<SearchBudgetStats> {
    this.#assertOpen();
    let bytes: number;
    try {
      bytes = this.#indexFootprint ? await this.#indexFootprint() : await this.#fileBytes();
    } catch {
      // "Cannot measure" is not a number; report 0 rather than pretend a size.
      bytes = 0;
    }
    const over = await this.#exec.get<{ n: unknown }>(
      "SELECT count(*) AS n FROM search_sessions WHERE status = 'over_budget'",
    );
    return {
      scope: this.#searchScope,
      budget_bytes: this.#searchScope === 'onDemand' ? this.#onDemandBudgetBytes : null,
      footprint_bytes: Number.isFinite(bytes) ? Math.max(0, bytes) : 0,
      measured_by: this.#indexFootprint ? 'injected' : 'file',
      over_budget_sessions: Number(over?.n ?? 0),
    };
  }

  /**
   * T651 — 「索引中」 without a spinner: how far this host's index has got, and
   * how many of its sessions the ceiling moved to the scan path. One cheap
   * aggregate per call (`#indexProgress` is the C9 logic the search page already
   * uses) — the sidebar polls this while a session it opened is being indexed.
   */
  async searchProgress(host: HostId): Promise<SearchProgress> {
    this.#assertOpen();
    if (this.#capability !== 'fts5') {
      return {
        capability: this.#capability,
        building: false,
        partial: false,
        indexedRows: 0,
        totalRows: 0,
        percent: 0,
        over_budget_sessions: 0,
      };
    }
    const progress = await this.#indexProgress(host);
    const hostId = String(host);
    const building = await this.#exec.get(
      "SELECT 1 AS one FROM search_sessions WHERE host_id = ? " +
        "AND status IN ('pending', 'building', 'requested') LIMIT 1",
      [hostId],
    );
    const over = await this.#exec.get<{ n: unknown }>(
      "SELECT count(*) AS n FROM search_sessions WHERE host_id = ? AND status = 'over_budget'",
      [hostId],
    );
    return {
      capability: this.#capability,
      building: building !== undefined,
      partial: progress.partial,
      indexedRows: progress.indexedRows,
      totalRows: progress.totalRows,
      percent: progress.percent,
      over_budget_sessions: Number(over?.n ?? 0),
    };
  }

  /**
   * `search_host_slot_exhausted_total` (§15, C15): hosts written with
   * `SLOT_NONE` because the account's slot space was full. A silent downgrade
   * is the defect — the count is what makes it observable.
   */
  get searchSlotStats(): { search_host_slot_exhausted_total: number } {
    return { search_host_slot_exhausted_total: this.#slotExhaustedTotal };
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
      sessionPage: (sessionId: string, options?: SessionPageQuery) =>
        this.#sessionPage(host, sessionId, options),
      bodyStats: () => this.#bodyStats(host),
      searchCapability: this.#capability,
      minChars: (scope: 'session' | 'all') =>
        scope === 'session' ? 1 : minCharsFor('fts5'),
      search: (query: SearchQuery) => this.#search(host, query),
      requestIndex: (sessionId: string) => this.#requestIndex(host, sessionId),
    };
    // The write-path gauges are **not** part of `HostStorage` (the port is the
    // data contract). Attach them so a writer holding only the view (write-behind)
    // can read what it asked storage to persist — a duck-typed diagnostic, never
    // something a data caller reaches through the port.
    Object.assign(view, { writeQuarantine: () => this.writeQuarantine() });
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
  async deleteHost(host: HostId): Promise<{ deleted: number; searchCleanup?: 'pending' }> {
    this.#assertOpen();
    this.#indexer?.forgetHost(host);
    // A new tombstone is a new sweep candidate: the memo must not hide it.
    this.#sweepClean = false;
    this.#purgeCursor.delete(String(host));
    this.#purgeCascades.delete(String(host));
    const slotRow = await this.#exclusive(
      () => this.#exec.get<{ slot: unknown }>('SELECT slot FROM hosts WHERE host_id = ?', [String(host)]),
      false,
    );
    const slot = asInteger(slotRow?.slot);
    let deleted = 0;
    // Phase 1 (own transaction, §14.2 steps 0–1): stop rebuilding, write the
    // tombstone, and delete the business rows. Search rows are deliberately
    // **not** dropped here: D13 owns them, so a kill between the phases is
    // recoverable instead of leaving FTS postings nobody sweeps.
    await this.#exclusive(async () => {
      await this.#exec.run(
        "UPDATE search_sessions SET status = 'cancelled' WHERE host_id = ? AND status = 'building'",
        [String(host)],
      );
      await this.#exec.run(
        "UPDATE hosts SET deleting_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
          'WHERE host_id = ? AND deleting_at IS NULL',
        [String(host)],
      );
      for (const store of HOST_SCOPED_STORES) {
        deleted += await this.#exec.run(`DELETE FROM ${store} WHERE host_id = ?`, [String(host)]);
      }
      await this.#exec.run('DELETE FROM search_sessions WHERE host_id = ?', [String(host)]);
      await this.#exec.run('DELETE FROM search_dirty WHERE host_id = ?', [String(host)]);
      // §14.13: the vectors are derived from this host's text, so they go with
      // it. `session_vector` filters by `host_id`; `part_vectors` has none, so
      // it is the index-backed prefix range (`#deletePartVectorsForHost`). Left
      // out, a logout/delete would leave orphan vectors no reader can reach.
      deleted += await this.#exec.run('DELETE FROM session_vector WHERE host_id = ?', [String(host)]);
      deleted += await this.#deletePartVectorsForHost(host);
    });
    await this.#searchReconcileOptions.onDeleteHostStep?.(2);
    // Phase 2: D13 for this slot (idempotent). If it cannot finish (a raced
    // segment committed after phase 1), the tombstone stays and the periodic
    // sweep picks it up — the slot is **not** reissued in the meantime.
    let cleanup: 'pending' | undefined;
    if (slot !== null && slot >= 0) {
      const swept = await this.#exclusive(
        () => sweepOrphanSlots(this.#exec, { maxSlots: this.#maxSlots, slot }),
        true,
      );
      this.#reconcileCounters.search_slot_orphan_sweeps_total += swept.swept;
      this.#reconcileCounters.search_slot_reclaimed_total += swept.reclaimed;
      this.#reconcileCounters.search_orphan_slot_parts_total += swept.orphanParts;
      if (swept.removedHosts.length > 0) deleted += swept.removedHosts.length;
      else {
        const left = await this.#exclusive(
          () =>
            this.#exec.get(
              'SELECT 1 AS one FROM hosts WHERE host_id = ? AND deleting_at IS NOT NULL',
              [String(host)],
            ),
          false,
        );
        if (left !== undefined) cleanup = 'pending';
      }
    } else {
      deleted += await this.#exclusive(
        () => this.#exec.run('DELETE FROM hosts WHERE host_id = ?', [String(host)]),
        true,
      );
    }
    // The `hosts` row is gone, so the cached number is stale by construction:
    // the next write for this host must allocate again (§5.1.1 invalidation).
    this.#slots.delete(host);
    return cleanup === undefined ? { deleted } : { deleted, searchCleanup: cleanup };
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
    this.#indexer?.reset();
    await this.#exclusive(async () => {
      for (const store of HOST_SCOPED_STORES) await this.#exec.exec(`DELETE FROM ${store}`);
      await this.#exec.exec('DELETE FROM hosts');
      // §14.4: the search side is data too. A wipe that left postings behind
      // would keep the *text* of the wiped rows in `parts_fts` (the port would
      // drop them, but the bytes and the trigram postings would still exist),
      // and `search_docs`/`search_sessions` would describe rows that no longer
      // exist. `parts_fts` may not exist on a build without FTS5 — same
      // tolerance as `dropSearchTables()`.
      try {
        await this.#exec.exec('DELETE FROM parts_fts');
      } catch {
        // No FTS5 table on this build; the ordinary tables are still cleared.
      }
      for (const table of ['search_docs', 'search_sessions', 'search_dirty', 'search_slots']) {
        await this.#exec.exec(`DELETE FROM ${table}`);
      }
      // §14.13: the vector side is data too. A wipe that left these behind would
      // keep every part's embedding (and the session means derived from it) in a
      // freshly "logged-out" database — bytes no reader may see again.
      for (const table of ['part_vectors', 'session_vector']) {
        await this.#exec.exec(`DELETE FROM ${table}`);
      }
    });
    // Every `hosts` row is gone: no cached slot can be trusted any more.
    this.#slots.clear();
    this.#sweepClean = false;
    this.#purgeCursor.clear();
    this.#purgeCascades.clear();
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
    this.#views.clear();
    const indexer = this.#indexer;
    this.#indexer = null;
    this.#stopReconciler();
    this.#stopPurger();
    // The semantic backfill is a background segment loop: stop taking new
    // batches, then let the in-flight one commit (the same teardown rule the
    // indexer follows — a half segment is worse than a late one).
    this.#semanticBackfill.stopped = true;
    if (this.#semanticBackfill.timer !== null) {
      clearTimeout(this.#semanticBackfill.timer as ReturnType<typeof setTimeout> | undefined);
      this.#semanticBackfill.timer = null;
    }
    const backfill = this.#semanticBackfill.running;
    // An in-flight segment finishes (commits or rolls back); no new one starts.
    // That is the only safe teardown for an explicit transaction on a driver
    // whose statements are not cancellable (§9.3 rule 5).
    await indexer?.stop();
    await backfill?.catch(() => undefined);
    this.#capability = 'none';
    this.#capabilityReason = undefined;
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

  /* ------------------------------------------------------ semantic vectors */

  /**
   * Write (or overwrite) one part's vector and fold it into the session mean.
   *
   * `storageKey` may be the raw `part.id` (the view maps it) or the physical
   * `<host>:<raw>` key; both are accepted so a caller holding either need not
   * re-derive it.
   *
   * The session mean is maintained incrementally — the card's three formulas
   * (`application/semantic-vectors.ts`) — so this is **O(dim)**, never a rescan.
   * The caller must pass the session the part belongs to: `part_vectors` carries
   * no `session_id` column (the schema is frozen this round), so an update with a
   * *different* session id would move the mean of the wrong session. That is a
   * caller contract, not something this method can detect.
   *
   * A non-finite component is refused **and** counted; nothing reaches the BLOB.
   * A dimension change under the same `(storage_key, model)` throws
   * `DimensionMismatchError` — a new dimension is a new model, and the old
   * vectors must be backfilled (design §14.13 #4), never silently overwritten.
   */
  async setPartVector(
    host: HostId,
    storageKey: string,
    sessionId: string,
    model: string,
    vector: Float32Array | readonly number[],
  ): Promise<void> {
    this.#assertOpen();
    const arr = vector instanceof Float32Array ? vector : Float32Array.from(vector);
    if (!isFiniteVector(arr)) {
      this.#semanticState.rejected += 1;
      throw new NonFiniteVectorError();
    }
    await this.#exclusive(() => this.#setPartVectorRow(host, storageKey, sessionId, model, arr));
  }

  /**
   * Remove one part's vector and back it out of the session mean. Returns
   * `false` when there was no such row (nothing to do, not an error).
   *
   * This is the **single-row** API. It is not what `remove('parts')` uses —
   * that path reuses the batched `deletePartVectors` from `retention` (one
   * session SELECT + bounded cleanup, not one call per row). Neither the
   * **business writes** (`put('parts')` / `commitEvents`) touch vectors: T631's
   * statement counts are unchanged.
   */
  async removePartVector(
    host: HostId,
    storageKey: string,
    sessionId: string,
    model: string,
  ): Promise<boolean> {
    this.#assertOpen();
    const key = this.#vectorKey(host, storageKey);
    return this.#exclusive(() => this.#removePartVectorRow(host, key, sessionId, model));
  }

  /** One part's stored vector, or `undefined`. Filtered by `model`, never merged across models. */
  async getPartVector(
    host: HostId,
    storageKey: string,
    model: string,
  ): Promise<{ dim: number; vector: Float32Array; norm: number; updated_at: string | null } | undefined> {
    this.#assertOpen();
    const key = this.#vectorKey(host, storageKey);
    const row = await this.#exec.get<{ dim: unknown; vec: unknown; norm: unknown; updated_at: unknown }>(
      'SELECT dim, vec, norm, updated_at FROM part_vectors WHERE storage_key = ? AND model = ?',
      [key, model],
    );
    if (!row) return undefined;
    return {
      dim: asInteger(row.dim) ?? 0,
      vector: decodeVector(row.vec),
      norm: typeof row.norm === 'number' ? row.norm : Number(row.norm) || 0,
      updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
    };
  }

  /** One session's mean vector for one model, or `undefined`. */
  async getSessionVector(
    host: HostId,
    sessionId: string,
    model: string,
  ): Promise<
    | { dim: number; vector: Float32Array; norm: number; source_count: number; updated_at: string | null }
    | undefined
  > {
    this.#assertOpen();
    const row = await this.#exec.get<{
      dim: unknown;
      vec: unknown;
      norm: unknown;
      source_count: unknown;
      updated_at: unknown;
    }>(
      'SELECT dim, vec, norm, source_count, updated_at FROM session_vector ' +
        'WHERE host_id = ? AND session_id = ? AND model = ?',
      [String(host), sessionId, model],
    );
    if (!row) return undefined;
    return {
      dim: asInteger(row.dim) ?? 0,
      vector: decodeVector(row.vec),
      norm: typeof row.norm === 'number' ? row.norm : Number(row.norm) || 0,
      source_count: asInteger(row.source_count) ?? 0,
      updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
    };
  }

  /**
   * Backfill vectors for a batch of parts through the injected provider.
   *
   * This is the **only** method that calls the provider, and it is gated three
   * ways before a call is made: `enabled`, a non-null provider, and a non-zero
   * budget. With the default options it returns immediately and the provider is
   * never touched (a fake provider in a test counts 0).
   *
   * The budget is charged from the provider's own `tokens`, and a call is
   * **refused before** it would cross the ceiling using the previous call's cost
   * as the projection: with a 100-token budget and 30 tokens per call, calls 1–3
   * run (30/60/90) and the 4th is stopped (`90 + 30 > 100`). The projection is
   * in-memory, so a restart mid-month can allow one overshooting call — the
   * durable counter still refuses every call after that.
   *
   * A non-finite or wrong-length provider vector is counted and skipped; it never
   * reaches a BLOB and never fails the batch. A genuine dimension change for an
   * existing `(storage_key, model)` row still throws (the transaction rolls
   * back), because that is a model contract violation, not one bad vector.
   */
  async embedParts(host: HostId, items: readonly SemanticEmbedItem[]): Promise<SemanticEmbedResult> {
    this.#assertOpen();
    const provider = this.#embedding;
    if (!this.#semanticConfigured || provider === null) {
      return { embedded: 0, tokens: 0, paused_reason: 'disabled' };
    }
    if (this.#semanticBudget <= 0) {
      return { embedded: 0, tokens: 0, paused_reason: 'no-budget' };
    }
    this.#refreshSemanticMonth();
    if (items.length === 0) {
      return { embedded: 0, tokens: 0, paused_reason: this.#semanticState.pausedReason };
    }
    // Refuse before spending: the previous call's cost is the projection.
    if (this.#semanticState.tokensUsed + this.#semanticState.lastTokens > this.#semanticBudget) {
      this.#semanticState.pausedReason = 'budget-exhausted';
      return { embedded: 0, tokens: 0, paused_reason: 'budget-exhausted' };
    }
    let vectors: Float32Array[];
    let tokens: number;
    try {
      const result = await provider.embed(items.map((item) => item.text));
      vectors = result.vectors;
      tokens = result.tokens;
    } catch (error) {
      // Counted here, where the throw happens, so `embed_failures_total` is
      // `failures + rejected` for every caller (queue tick, explicit backfill,
      // a test) and never counts the same throw twice. The error still
      // propagates: `embedParts` is a batch primitive, and swallowing a provider
      // failure would hide it from the caller that owns the retry.
      this.#semanticState.failures += 1;
      this.#semanticState.lastDegraded = 'offline';
      throw error;
    }
    const reported = Number.isFinite(tokens) ? Math.max(0, Math.floor(tokens)) : 0;
    let embedded = 0;
    await this.#exclusive(async () => {
      for (let index = 0; index < items.length; index += 1) {
        const candidate = vectors[index];
        if (!candidate) {
          this.#semanticState.rejected += 1;
          continue;
        }
        const arr = candidate instanceof Float32Array ? candidate : Float32Array.from(candidate);
        if (arr.length !== provider.dim || !isFiniteVector(arr)) {
          this.#semanticState.rejected += 1;
          continue;
        }
        await this.#setPartVectorRow(host, items[index].key, items[index].sessionId, provider.model, arr);
        embedded += 1;
      }
      this.#semanticState.tokensUsed += reported;
      this.#semanticState.lastTokens = reported;
      this.#semanticState.pausedReason =
        this.#semanticState.tokensUsed >= this.#semanticBudget ? 'budget-exhausted' : null;
      await this.#persistSemanticBudget();
    });
    // A successful provider call means "not offline" any more; the gauge must
    // stop reporting a state the last call disproved.
    if (embedded > 0) this.#semanticState.lastDegraded = null;
    return { embedded, tokens: reported, paused_reason: this.#semanticState.pausedReason };
  }

  /**
   * The authoritative semantic snapshot: reads the two budget `meta` rows (so it
   * is correct across a restart), computes the backfill watermark distance from
   * SQL, and derives the four card-⑧ gauges.
   */
  async semanticStats(): Promise<SemanticStats> {
    this.#assertOpen();
    await this.#loadSemanticBudget();
    await this.#refreshSemanticLag();
    return this.#semanticSnapshot(this.#semanticBackfill.lag);
  }

  /* ---------------------------------------------- background backfill (card ⑦) */

  /**
   * Walk the `parts` table in rowid order, embedding only the rows that have no
   * vector for the current model (T625 round 4, design §14.13 #7).
   *
   * ## Shape (why it cannot be a `search-indexer` clone)
   *
   * The indexer rebuilds **sessions** from a dirty ledger; this queue is a
   * **high-water mark over `parts`** and needs no ledger at all:
   *
   *   - one page is `rowid > cursor`, ordered by rowid, `LIMIT 500` — an implicit
   *     primary-key range seek, not a table scan;
   *   - the "needs a vector" test is a `LEFT JOIN part_vectors … IS NULL` **inside
   *     that page window**, so a wide scan of already-embedded history never
   *     happens; skipping an already-vectorised row costs one PK probe;
   *   - after a page commits, the cursor advances and is persisted to `meta`
   *     (`SEMANTIC_META_KEYS.backfillCursor`). A crash between the vectors and
   *     the cursor is safe: the same rows simply re-appear as "missing", and the
   *     ones already written are skipped by the join.
   *
   * Rows **before** the cursor can only re-enter through a merge: the write path
   * deletes the stale vector and rewinds the cursor to that row (`#put` /
   * `#commitEvents` → `#invalidateMergedVectors`). New rows are always after the
   * cursor, so the next tick picks them up with no statement on the write path.
   *
   * ## Yield / pause rules (T637's judgement)
   *
   * Each page runs inside the storage's `#exclusive` gate (`countsAsWrite =
   * false`, the same choice the indexer makes, or a queue tick would see itself
   * as a queued write and never start). Between pages the loop yields with the
   * **foreground** timer: a caller awaiting `runSemanticBackfill()` is waiting on
   * that yield, so it must stay referenced.
   *
   * `maxBatches` bounds one call; a timer-driven tick uses
   * `SEMANTIC_BACKFILL.batchesPerTick`. Reaching the tail sets `done` and stops
   * the scheduler — an idle queue sends **zero** statements.
   */
  runSemanticBackfill(options?: { maxBatches?: number }): Promise<SemanticBackfillResult> {
    this.#assertOpen();
    const configured = this.#semanticConfigured;
    const provider = this.#embedding;
    if (!configured || provider === null) {
      return Promise.resolve({
        embedded: 0,
        batches: 0,
        done: true,
        cursor: this.#semanticBackfill.cursor,
        paused_reason: 'disabled',
        failures: 0,
      });
    }
    // A budget pause is lifted by the calendar, not by a user: if the month has
    // rolled over since the pause, the queue may run again. This is the "推进跨月
    // 后恢复且从 cursor 继续" path — no cursor reset happens anywhere.
    if (this.#semanticBackfill.paused && this.#semanticBackfill.pauseReason === 'budget') {
      if (this.#refreshSemanticMonth()) {
        this.#semanticBackfill.paused = false;
        this.#semanticBackfill.pauseReason = null;
      }
    }
    if (this.#semanticBackfill.paused) {
      return Promise.resolve({
        embedded: 0,
        batches: 0,
        done: false,
        cursor: this.#semanticBackfill.cursor,
        paused_reason: this.#semanticBackfill.pauseReason,
        failures: 0,
      });
    }
    if (this.#semanticBackfill.running !== null) return this.#semanticBackfill.running;
    const maxBatches = normalizeBatchCount(options?.maxBatches);
    const running = this.#semanticBackfillLoop(maxBatches).finally(() => {
      if (this.#semanticBackfill.running === running) this.#semanticBackfill.running = null;
    });
    this.#semanticBackfill.running = running;
    return running;
  }

  /**
   * `pauseSemanticIndex(reason)` — stop taking new batches (card ⑦).
   *
   * An in-flight batch finishes; the cursor and every stored vector are kept, so
   * `resumeSemanticIndex()` continues from the watermark. Queries are **not**
   * affected: a paused queue still has every vector written so far, and hybrid
   * search must keep using them (a paused *queue* is not a degraded *query*).
   */
  pauseSemanticIndex(reason: string): void {
    this.#semanticBackfill.paused = true;
    this.#semanticBackfill.pauseReason = reason;
    if (this.#semanticBackfill.timer !== null) {
      clearTimeout(this.#semanticBackfill.timer as ReturnType<typeof setTimeout> | undefined);
      this.#semanticBackfill.timer = null;
    }
  }

  /** Resume a paused queue at the persisted cursor (never from the beginning). */
  resumeSemanticIndex(): void {
    this.#semanticBackfill.paused = false;
    this.#semanticBackfill.pauseReason = null;
    if (this.#semanticConfigured && this.#semanticBackfill.started) {
      this.#scheduleSemanticBackfill(SEMANTIC_BACKFILL.nudgeMs);
    }
  }

  /** The queue's in-memory gauge (cursor / paused). One read, no SQL. */
  get semanticBackfillState(): SemanticBackfillState {
    return {
      cursor: this.#semanticBackfill.cursor,
      paused: this.#semanticBackfill.paused,
      paused_reason: this.#semanticBackfill.pauseReason,
      caught_up: this.#semanticBackfill.caughtUp,
    };
  }

  /** Start the timer-driven queue (hosts call this after `open()`; idempotent). */
  startSemanticBackfill(): void {
    if (!this.#semanticConfigured) return;
    this.#semanticBackfill.started = true;
    this.#scheduleSemanticBackfill(SEMANTIC_BACKFILL.nudgeMs);
  }

  /**
   * The query-side semantic counters (§15, T625 round 3): how many query
   * embeddings were paid for, what they cost, how much of the vector table the
   * two recall levels actually read, and how often hybrid degraded (per reason).
   *
   * Synchronous on purpose: it is a snapshot of in-process counters, and a
   * caller (a test, an ops gauge, `stats.semantic`'s neighbour) must be able to
   * read it immediately after a `search()`.
   */
  get semanticQueryStats(): SemanticQueryStats {
    return { ...this.#semanticQuery, degraded_total: { ...this.#semanticQuery.degraded_total } };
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
   * The physical `part_vectors.storage_key` for a caller key. A raw `part.id`
   * is prefixed with the host (the same `<host>:<raw>` shape `parts` uses); an
   * already-physical key is kept, so a caller holding a `storage_key` from a
   * `parts` row does not get a double prefix.
   */
  #vectorKey(host: HostId, storageKey: string): string {
    const prefix = `${host}:`;
    return storageKey.startsWith(prefix) ? storageKey : keyOf(host, storageKey);
  }

  /**
   * One read-modify-write of `part_vectors` + `session_vector` (inside the
   * caller's transaction). Mean arithmetic is float64 (`application/
   * semantic-vectors`); only `encodeVector` rounds to float32, once, per row.
   */
  async #setPartVectorRow(
    host: HostId,
    storageKey: string,
    sessionId: string,
    model: string,
    vector: Float32Array,
  ): Promise<void> {
    const key = this.#vectorKey(host, storageKey);
    const existing = await this.#exec.get<{ dim: unknown; vec: unknown }>(
      'SELECT dim, vec FROM part_vectors WHERE storage_key = ? AND model = ?',
      [key, model],
    );
    const sessionRow = await this.#exec.get<{ dim: unknown; vec: unknown; source_count: unknown }>(
      'SELECT dim, vec, source_count FROM session_vector WHERE host_id = ? AND session_id = ? AND model = ?',
      [String(host), sessionId, model],
    );
    let mean: Float64Array;
    let count: number;
    if (existing) {
      const storedDim = asInteger(existing.dim);
      if (storedDim === null || storedDim !== vector.length) {
        throw new DimensionMismatchError(storedDim ?? -1, vector.length);
      }
      const oldVector = decodeVector(existing.vec);
      if (sessionRow) {
        const sessionDim = asInteger(sessionRow.dim);
        if (sessionDim === null || sessionDim !== vector.length) {
          throw new DimensionMismatchError(sessionDim ?? -1, vector.length);
        }
        const n = Math.max(1, asInteger(sessionRow.source_count) ?? 1);
        mean = meanUpdate(decodeVector(sessionRow.vec), n, oldVector, vector);
        count = n;
      } else {
        // A part vector with no session mean is a partial state (every write
        // updates both in one transaction); re-seed the mean from this vector.
        mean = Float64Array.from(vector);
        count = 1;
      }
    } else if (sessionRow) {
      const sessionDim = asInteger(sessionRow.dim);
      if (sessionDim !== null && sessionDim !== vector.length) {
        throw new DimensionMismatchError(sessionDim, vector.length);
      }
      const n = Math.max(0, asInteger(sessionRow.source_count) ?? 0);
      mean = meanAdd(decodeVector(sessionRow.vec), n, vector);
      count = n + 1;
    } else {
      mean = Float64Array.from(vector);
      count = 1;
    }
    const now = this.#now();
    await this.#exec.run(
      'INSERT INTO part_vectors (storage_key, model, dim, vec, norm, updated_at) VALUES (?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(storage_key, model) DO UPDATE SET dim = excluded.dim, vec = excluded.vec, ' +
        'norm = excluded.norm, updated_at = excluded.updated_at',
      [key, model, vector.length, encodeVector(vector), l2norm(vector), now],
    );
    await this.#exec.run(
      'INSERT INTO session_vector (host_id, session_id, model, dim, vec, norm, source_count, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(host_id, session_id, model) DO UPDATE SET ' +
        'dim = excluded.dim, vec = excluded.vec, norm = excluded.norm, ' +
        'source_count = excluded.source_count, updated_at = excluded.updated_at',
      [String(host), sessionId, model, mean.length, encodeVector(mean), l2norm(mean), count, now],
    );
  }

  /** Delete one part vector and back it out of the session mean (idempotent). */
  async #removePartVectorRow(
    host: HostId,
    key: string,
    sessionId: string,
    model: string,
  ): Promise<boolean> {
    const existing = await this.#exec.get<{ dim: unknown; vec: unknown }>(
      'SELECT dim, vec FROM part_vectors WHERE storage_key = ? AND model = ?',
      [key, model],
    );
    if (!existing) return false;
    const removed = decodeVector(existing.vec);
    const sessionRow = await this.#exec.get<{ dim: unknown; vec: unknown; source_count: unknown }>(
      'SELECT dim, vec, source_count FROM session_vector WHERE host_id = ? AND session_id = ? AND model = ?',
      [String(host), sessionId, model],
    );
    if (sessionRow) {
      const sessionDim = asInteger(sessionRow.dim);
      if (sessionDim !== null && sessionDim !== removed.length) {
        throw new DimensionMismatchError(sessionDim, removed.length);
      }
      const n = Math.max(0, asInteger(sessionRow.source_count) ?? 0);
      const next = meanRemove(decodeVector(sessionRow.vec), n, removed);
      if (next === null) {
        await this.#exec.run(
          'DELETE FROM session_vector WHERE host_id = ? AND session_id = ? AND model = ?',
          [String(host), sessionId, model],
        );
      } else {
        await this.#exec.run(
          'INSERT INTO session_vector (host_id, session_id, model, dim, vec, norm, source_count, updated_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(host_id, session_id, model) DO UPDATE SET ' +
            'dim = excluded.dim, vec = excluded.vec, norm = excluded.norm, ' +
            'source_count = excluded.source_count, updated_at = excluded.updated_at',
          [String(host), sessionId, model, next.length, encodeVector(next), l2norm(next), n - 1, this.#now()],
        );
      }
    }
    await this.#exec.run('DELETE FROM part_vectors WHERE storage_key = ? AND model = ?', [key, model]);
    return true;
  }

  /**
   * Delete every `part_vectors` row of one host.
   *
   * `part_vectors` carries no `host_id` (only `storage_key = '<host>:<raw>'`),
   * so the choice is between `LIKE '<host>:%'` (a full table scan — measured
   * ~linear in table size) and a **prefix range** `storage_key >= '<host>:' AND
   * storage_key < '<host>;'`. The range uses the `(storage_key, model)` primary
   * key index as a range seek (EXPLAIN QUERY PLAN: `SEARCH … USING INDEX
   * sqlite_autoindex_part_vectors_1`), so it touches only this host's rows.
   * `';'` is the code point immediately after `':'`, which makes it the smallest
   * string greater than every `<host>:<anything>` and smaller than the next host
   * prefix. Verified in `scripts/semantic-vectors.test.mjs` (LIKE vs range cost).
   */
  #deletePartVectorsForHost(host: HostId): Promise<number> {
    return Promise.resolve(
      this.#exec.run('DELETE FROM part_vectors WHERE storage_key >= ? AND storage_key < ?', [
        `${host}:`,
        `${host};`,
      ]),
    );
  }

  /** The current month, rolling the in-memory counter over when it changed. */
  #refreshSemanticMonth(): boolean {
    const month = monthOf(this.#now());
    if (this.#semanticState.month === month) return false;
    this.#semanticState.month = month;
    this.#semanticState.tokensUsed = 0;
    this.#semanticState.lastTokens = 0;
    if (this.#semanticState.pausedReason === 'budget-exhausted') {
      this.#semanticState.pausedReason = null;
    }
    return true;
  }

  /** Load the budget rows (and the backfill cursor) into memory (semantic only). */
  async #loadSemanticBudget(): Promise<void> {
    this.#refreshSemanticMonth();
    if (!this.#semanticConfigured) return;
    const rows = await this.#exec.all<{ key: unknown; value: unknown }>(
      'SELECT key, value FROM meta WHERE key IN (?, ?, ?)',
      [SEMANTIC_META_KEYS.tokensUsed, SEMANTIC_META_KEYS.budgetMonth, SEMANTIC_META_KEYS.backfillCursor],
    );
    let storedMonth = '';
    let tokens = 0;
    for (const row of rows) {
      if (row.key === SEMANTIC_META_KEYS.tokensUsed) tokens = asInteger(row.value) ?? 0;
      else if (row.key === SEMANTIC_META_KEYS.budgetMonth) storedMonth = String(row.value);
      else if (row.key === SEMANTIC_META_KEYS.backfillCursor) {
        const cursor = asInteger(row.value);
        // A durable high-water mark, never a negative one.
        this.#semanticBackfill.cursor = cursor !== null && cursor > 0 ? cursor : 0;
      }
    }
    // A counter from a previous month is not this month's spend.
    this.#semanticState.tokensUsed =
      storedMonth !== '' && storedMonth === this.#semanticState.month ? Math.max(0, tokens) : 0;
  }

  /** Persist the backfill high-water mark (one `meta` upsert, semantic only). */
  async #persistSemanticCursor(): Promise<void> {
    await this.#exec.run(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [SEMANTIC_META_KEYS.backfillCursor, this.#semanticBackfill.cursor],
    );
  }

  /** `max(parts.rowid) − cursor`, clamped to `[0, ∞)`; `0` when there are no parts. */
  async #refreshSemanticLag(): Promise<number> {
    const row = await this.#exec.get<{ m: unknown }>('SELECT max(rowid) AS m FROM parts');
    const max = Number(row?.m ?? 0);
    const top = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
    this.#semanticBackfill.lag = Math.max(0, top - this.#semanticBackfill.cursor);
    return this.#semanticBackfill.lag;
  }

  /**
   * Rewind the high-water mark to `rowid − 1` because a merge changed that
   * part's text (and its vector was just deleted).
   *
   * Persisted **inside the caller's transaction**, so "the vector is gone" and
   * "the queue will look at this row again" commit together: a crash cannot
   * leave a row whose vector was deleted while the cursor already passed it.
   */
  async #rewindSemanticCursor(to: number): Promise<void> {
    const next = Math.max(0, Math.floor(to));
    if (next >= this.#semanticBackfill.cursor) return;
    // `lag = max(rowid) − cursor` and `max = cursor + lag`, so the cached gauge
    // can be kept honest without a query when the cursor moves.
    const max = this.#semanticBackfill.cursor + this.#semanticBackfill.lag;
    this.#semanticBackfill.cursor = next;
    this.#semanticBackfill.lag = Math.max(0, max - next);
    this.#semanticBackfill.caughtUp = false;
    await this.#persistSemanticCursor();
  }

  /** Advance the high-water mark to `rid` and persist it. Never moves backwards. */
  async #advanceSemanticCursor(rid: number): Promise<void> {
    const next = Math.floor(rid);
    if (!Number.isFinite(next) || next <= this.#semanticBackfill.cursor) return;
    this.#semanticBackfill.lag = Math.max(
      0,
      this.#semanticBackfill.cursor + this.#semanticBackfill.lag - next,
    );
    this.#semanticBackfill.cursor = next;
    await this.#exclusive(() => this.#persistSemanticCursor(), false);
  }

  /**
   * Prompt the queue without sending a statement (the write path's only hook).
   *
   * A timer is armed in memory; the SQL budget is untouched. This is why
   * `put('parts')` / `commitEvents` can tell the embedder "there is work" while
   * staying statement-identical to the pre-semantic path (T631's rule).
   */
  #notifySemanticBackfill(): void {
    if (!this.#semanticConfigured || !this.#semanticBackfill.started) return;
    if (this.#semanticBackfill.stopped) return;
    this.#semanticBackfill.caughtUp = false;
    this.#scheduleSemanticBackfill(SEMANTIC_BACKFILL.nudgeMs);
  }

  /** Arm the next background tick (one timer at a time; `unref`'d, T637). */
  #scheduleSemanticBackfill(delayMs: number): void {
    if (!this.#semanticBackfill.started) return;
    if (this.#semanticBackfill.stopped || this.#semanticBackfill.paused) return;
    if (this.#semanticBackfill.timer !== null) return;
    this.#semanticBackfill.timer = backgroundTimeout(() => {
      this.#semanticBackfill.timer = null;
      void this.runSemanticBackfill()
        .catch(() => undefined)
        .finally(() => {
          // Keep going while there is work; a caught-up queue arms nothing.
          if (!this.#semanticBackfill.caughtUp && !this.#semanticBackfill.paused) {
            this.#scheduleSemanticBackfill(SEMANTIC_BACKFILL.nudgeMs);
          }
        });
    }, Math.max(0, delayMs));
  }

  /**
   * One bounded walk of the queue. Batches are sequential; between them the
   * loop yields a macrotask so a queued write goes first.
   *
   * Failure policy, and why it is per-page rather than per-row:
   *
   *   - **provider throw** — counted (`failures`) and the loop stops **without
   *     advancing the cursor**: the rows are retried on the next tick, never
   *     skipped (a network blip must not lose a part forever);
   *   - **budget exhausted** — the queue pauses itself with reason `budget` and
   *     the cursor stays where it is, so the month rollover resumes at the same
   *     row instead of re-paying for the whole history;
   *   - **bad vector / dimension mismatch** — counted as a failure and the cursor
   *     moves past the page: one permanently malformed text must not wedge the
   *     queue (the same "skip the poisoned row" rule the write quarantine uses).
   */
  async #semanticBackfillLoop(maxBatches: number): Promise<SemanticBackfillResult> {
    const provider = this.#embedding;
    let embedded = 0;
    let batches = 0;
    let failures = 0;
    let done = false;
    if (provider === null) {
      return { embedded, batches, done: true, cursor: this.#semanticBackfill.cursor, paused_reason: 'disabled', failures };
    }
    while (batches < maxBatches) {
      if (this.#semanticBackfill.stopped) break;
      if (this.#semanticBackfill.paused) break;
      const page = await this.#exclusive(
        () =>
          this.#exec.all<{
            rid: unknown;
            host_id: unknown;
            storage_key: unknown;
            session_id: unknown;
            text: unknown;
          }>(
            'SELECT p.rowid AS rid, p.host_id, p.storage_key, p.session_id, p.text FROM parts p ' +
              'LEFT JOIN part_vectors v ON v.storage_key = p.storage_key AND v.model = ? ' +
              "WHERE p.rowid > ? AND p.text IS NOT NULL AND p.text <> '' " +
              'AND v.storage_key IS NULL ORDER BY p.rowid LIMIT ?',
            [provider.model, this.#semanticBackfill.cursor, SEMANTIC_BACKFILL.batchRows],
          ),
        false,
      );
      if (page.length === 0) {
        done = true;
        await this.#advanceSemanticCursorToEnd();
        break;
      }
      // Group by host **in rowid order**: the provider is called once per host
      // (vectors land in that host's session mean), and the cursor can only
      // move over a contiguous prefix of the page.
      const groups = groupBackfillPage(page);
      let pageStopped = false;
      for (const group of groups) {
        const result = await this.#embedBackfillGroup(group);
        embedded += result.embedded;
        failures += result.failures;
        if (result.stop !== null) {
          // Budget pause (or a provider failure): the cursor must not pass rows
          // that were not embedded, so this page's remaining groups wait too.
          pageStopped = true;
          if (result.stop === 'budget') {
            this.#semanticBackfill.paused = true;
            this.#semanticBackfill.pauseReason = 'budget';
          }
          break;
        }
        await this.#advanceSemanticCursor(group.maxRid);
        await this.#yieldToWrites();
      }
      batches += 1;
      if (pageStopped) break;
      if (page.length < SEMANTIC_BACKFILL.batchRows) {
        // The page was short: this is the tail. `max(rowid)` makes the lag gauge
        // honest even when the last rows carry no text (they cannot be embedded).
        done = true;
        await this.#advanceSemanticCursorToEnd();
        break;
      }
      await this.#yieldToWrites();
    }
    this.#semanticBackfill.caughtUp = done;
    if (done) await this.#refreshSemanticLag().catch(() => undefined);
    return {
      embedded,
      batches,
      done,
      cursor: this.#semanticBackfill.cursor,
      paused_reason: this.#semanticBackfill.paused ? (this.#semanticBackfill.pauseReason ?? 'paused') : null,
      failures,
    };
  }

  /** Embed one page's rows for one host; the only place the loop calls the provider. */
  async #embedBackfillGroup(group: BackfillGroup): Promise<{ embedded: number; failures: number; stop: 'budget' | 'offline' | null }> {
    const items: SemanticEmbedItem[] = group.rows.map((row) => ({
      key: row.storageKey,
      sessionId: row.sessionId,
      text: row.text,
    }));
    let result: SemanticEmbedResult;
    try {
      result = await this.embedParts(group.host, items);
    } catch (error) {
      // `embedParts` already counted the throw; a dimension mismatch on a stored
      // session mean is counted here. Either way the cursor does not move past
      // the page (an offline provider must be retried, not skipped).
      if (!(error instanceof Error) || error.name !== 'DimensionMismatchError') {
        return { embedded: 0, failures: 1, stop: 'offline' };
      }
      this.#semanticState.rejected += 1;
      return { embedded: 0, failures: 1, stop: null };
    }
    if (result.paused_reason === 'budget-exhausted') {
      return { embedded: result.embedded, failures: 0, stop: 'budget' };
    }
    if (result.paused_reason === 'disabled' || result.paused_reason === 'no-budget') {
      return { embedded: result.embedded, failures: 0, stop: 'budget' };
    }
    return { embedded: result.embedded, failures: 0, stop: null };
  }

  /** `max(parts.rowid)`, so a caught-up queue's lag is exactly `0`. */
  async #advanceSemanticCursorToEnd(): Promise<void> {
    const row = await this.#exclusive(
      () => this.#exec.get<{ m: unknown }>('SELECT max(rowid) AS m FROM parts'),
      false,
    );
    const max = Number(row?.m ?? 0);
    if (Number.isFinite(max) && max > 0) await this.#advanceSemanticCursor(max);
    this.#semanticBackfill.lag = 0;
  }

  /**
   * Yield one macrotask between batches. **Foreground** (T637): a caller
   * awaiting `runSemanticBackfill()` is waiting on this sleep.
   */
  #yieldToWrites(): Promise<void> {
    return new Promise((resolve) => {
      foregroundTimeout(resolve, 0);
    });
  }

  /**
   * The write path's merge detector (card ②, T625 round 4).
   *
   * A `parts` UPSERT can rewrite `text` in two ways, and both invalidate the
   * stored vector — its embedding describes the **old** text:
   *
   *   1. same `storage_key` — the incoming row wins verbatim (`text =
   *      excluded.text`);
   *   2. same `identity_key`, different `storage_key` — the longer text wins
   *      (`length(excluded.text) >= length(text)`).
   *
   * Both are decided **before** the UPSERT, by one page of `parts` reads for the
   * batch's keys and identities (`LEFT JOIN`-free: an `EXISTS` on
   * `part_vectors`), because after the write the old text is gone. For every
   * invalidated row the old vector(s) are deleted through `deletePartVectors`
   * (the retention helper — one implementation) and the cursor is rewound to
   * `rowid − 1`, inside the caller's transaction.
   *
   * **Cost gate.** The probe runs only when `semantic.enabled` + a provider are
   * configured (`#semanticConfigured`). The default instance — semantic off —
   * sends **exactly** the round-3 statements for `put` / `commitEvents`, which
   * `scripts/semantic-vectors.test.mjs` still asserts line by line. A semantic
   * user pays **one** extra SELECT per ≤500-row chunk, independent of vector
   * count; deletes and the cursor write happen only when a vectorised text
   * actually changed.
   *
   * No embedding happens here: the write path never makes a network call.
   */
  async #invalidateMergedVectors(
    host: HostId,
    entries: readonly Entry[],
  ): Promise<{ invalidated: number; rewound: boolean; needsWork: boolean }> {
    const outcome = { invalidated: 0, rewound: false, needsWork: false };
    if (!this.#semanticConfigured || entries.length === 0) return outcome;
    const rows: Array<{ key: string; sessionId: string | null }> = [];
    let rewindTo = Number.POSITIVE_INFINITY;
    for (let at = 0; at < entries.length; at += MAX_ROWS_PER_STATEMENT) {
      const chunk = entries.slice(at, at + MAX_ROWS_PER_STATEMENT);
      const keys = chunk.map((entry) => entry.key);
      const identities = chunk
        .map((entry) => entry.identity)
        .filter((identity): identity is string => typeof identity === 'string');
      const clauses = [`p.storage_key IN (${keys.map(() => '?').join(', ')})`];
      if (identities.length > 0) {
        clauses.push(`p.identity_key IN (${identities.map(() => '?').join(', ')})`);
      }
      const found = await this.#exec.all<{
        rid: unknown;
        storage_key: unknown;
        hk: unknown;
        session_id: unknown;
        text: unknown;
        has_vector: unknown;
      }>(
        'SELECT p.rowid AS rid, p.storage_key, hex(p.identity_key) AS hk, p.session_id, p.text, ' +
          'EXISTS (SELECT 1 FROM part_vectors v WHERE v.storage_key = p.storage_key) AS has_vector ' +
          `FROM parts p WHERE ${clauses.join(' OR ')}`,
        [...keys, ...identities],
      );
      const byKey = new Map(found.map((row) => [String(row.storage_key), row]));
      // `identity_key` is unique in `parts`, so a found row names its owner. The
      // key is decoded from hex rather than read as text (NUL truncation, see
      // `decodeIdentityHex`); the `IN (...)` predicate above is a plain compare.
      const byIdentity = new Map<string, (typeof found)[number]>();
      for (const row of found) {
        const identity = decodeIdentityHex(row.hk);
        if (identity !== null) byIdentity.set(identity, row);
      }
      const incomingText = (entry: Entry): string | null =>
        typeof entry.doc.text === 'string' ? entry.doc.text : null;
      for (const entry of chunk) {
        const existing = byKey.get(entry.key);
        if (existing !== undefined) {
          // Case 1: same storage_key, incoming text wins verbatim.
          const before = typeof existing.text === 'string' ? existing.text : null;
          if (before === incomingText(entry)) continue;
          outcome.needsWork = true;
          // The text changed, so the row must be embedded again **even when it
          // has no vector yet** (e.g. it was text-less when the cursor passed
          // it): rewind unconditionally, delete only what existed.
          rewindTo = Math.min(rewindTo, Number(existing.rid) || 0);
          if (asInteger(existing.has_vector) === 1) {
            rows.push({ key: entry.key, sessionId: sessionIdOf(existing) });
          }
          continue;
        }
        const identity = entry.identity;
        const owner = identity === null || identity === undefined ? undefined : byIdentity.get(identity);
        if (owner === undefined) {
          // Brand-new part: nothing to invalidate. Its rowid lands after the
          // cursor, so the queue finds it on the next tick without a rewind.
          outcome.needsWork = true;
          continue;
        }
        // Case 2: identity merge, the longer text wins. Only a strictly longer
        // incoming text changes the stored value (`>=` keeps the existing one).
        const before = typeof owner.text === 'string' ? owner.text : null;
        const after = incomingText(entry);
        if ((after?.length ?? 0) <= (before?.length ?? 0)) continue;
        outcome.needsWork = true;
        rewindTo = Math.min(rewindTo, Number(owner.rid) || 0);
        if (asInteger(owner.has_vector) === 1) {
          rows.push({ key: String(owner.storage_key), sessionId: sessionIdOf(owner) });
        }
      }
    }
    if (!Number.isFinite(rewindTo)) return outcome;
    // Delete the stale vectors first (they describe the old text), then rewind —
    // both inside the caller's transaction, so "vector gone" and "queue will
    // look at this row" commit together.
    if (rows.length > 0) await deletePartVectors(this.#exec, String(host), rows, this.#now());
    outcome.invalidated = rows.length;
    outcome.rewound = true;
    await this.#rewindSemanticCursor(rewindTo - 1);
    return outcome;
  }

  /** The `stats.semantic` view derived from the in-memory counter and `now`. */
  #semanticSnapshot(lag = this.#semanticBackfill.lag): SemanticStats {
    const month = monthOf(this.#now());
    const rolled = this.#semanticState.month !== month;
    const tokensUsed = rolled ? 0 : this.#semanticState.tokensUsed;
    const operational = this.#semanticConfigured && this.#semanticBudget > 0;
    let paused = this.#semanticState.pausedReason;
    if (!this.#semanticConfigured) paused = 'disabled';
    else if (this.#semanticBudget <= 0) paused = 'no-budget';
    else if (rolled) paused = null;
    else if (tokensUsed >= this.#semanticBudget) paused = 'budget-exhausted';
    return {
      enabled: operational,
      model: this.#embedding?.model ?? null,
      tokens_used: tokensUsed,
      budget: this.#semanticBudget,
      paused_reason: paused,
      rejected_total: this.#semanticState.rejected,
      semantic_index_lag: Math.max(0, lag),
      // The charged number *is* this month's spend; the card names it separately
      // so a dashboard reads one field instead of re-deriving the month.
      embed_tokens_month: tokensUsed,
      embed_failures_total: this.#semanticState.failures + this.#semanticState.rejected,
      semantic_disabled_reason: this.#semanticDisabledReason(paused),
    };
  }

  /**
   * `semantic_disabled_reason` (card ⑧): one gauge that agrees with what the UI
   * last showed.
   *
   * Order is "the most fundamental reason wins": a build with no switch cannot
   * become "budget" because a counter happened to be high, and a spent month is
   * not "paused:whatever" because the queue happened to be paused too.
   */
  #semanticDisabledReason(paused: string | null): SemanticDisabledReason | null {
    if (!this.#semanticConfigured) return 'disabled';
    if (this.#semanticBudget <= 0) return 'budget';
    if (paused === 'budget-exhausted') return 'budget';
    if (this.#semanticBackfill.paused) {
      const reason = this.#semanticBackfill.pauseReason;
      return reason === 'budget' ? 'budget' : `paused:${reason ?? 'paused'}`;
    }
    return this.#semanticState.lastDegraded;
  }

  /** Persist the in-memory budget (two `meta` rows, inside the caller's transaction). */
  async #persistSemanticBudget(): Promise<void> {
    const rows: Array<[string, SqlValue]> = [
      [SEMANTIC_META_KEYS.tokensUsed, this.#semanticState.tokensUsed],
      [SEMANTIC_META_KEYS.budgetMonth, this.#semanticState.month],
    ];
    await this.#exec.run(
      `INSERT INTO meta (key, value) VALUES ${rows.map(() => '(?, ?)').join(', ')} ` +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      rows.flatMap(([key, value]) => [key, value]),
    );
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
    // The `doc` column JSON. The event path already produced it in
    // `#prepareForCommit` (`entry.docJson`: one stringify, reused here); `put()`
    // has no cache and stringifies now, exactly as before. Either way the
    // serialized object is the same one: `parts` strips its column-owned fields.
    const docJson =
      entry.docJson ??
      JSON.stringify(store === 'parts' ? withoutPartColumnFields(entry.doc) : entry.doc);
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
      if (name === 'doc') return docJson;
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
   * Prepare one `commitEvents` mutation, classifying the *data* failures that
   * T627 tolerates instead of throwing.
   *
   * Only two kinds are parked, and both are "the row is unwritable", not "the
   * database is broken":
   *
   *   - `InvalidTimestampError` from `#stamp` (a `*_at` that cannot be a
   *     canonical instant);
   *   - a document `JSON.stringify` throws on (BigInt / circular structure).
   *
   * The serialization check is **the write itself, not a second walk** (T627
   * perf): `#rowValues` already stringifies this exact object for the `doc`
   * column, so we stringify it **once** here and hand the text down via
   * `entry.docJson`. The previous implementation pre-scanned every field with a
   * recursive visitor and then stringified again — a measured +11% p50 on the
   * 20-row `parts` batch, with nothing to show for it.
   *
   * Note what is *parked* vs merely *dropped*: `JSON.stringify` silently drops
   * `function` / `symbol` values and has always done so on every adapter; that is
   * pre-existing platform behaviour, not this card's target. This card parks the
   * documents that make `JSON.stringify` **throw** (BigInt / a cycle), because
   * those are what poisoned the transaction. Reporting function/symbol as an
   * error would need a separate explicit schema check, out of scope here.
   *
   * Anything else propagates: a programming error (missing key path, a broken
   * executor) must still fail the whole call, and a missing `doc` on a `put` is
   * caught by the caller as the structural error it is.
   */
  #prepareForCommit(
    host: HostId,
    store: StoreName,
    doc: Doc,
  ):
    | { entry: Entry; drop?: undefined; error?: undefined }
    | { entry?: undefined; drop: { reason: WriteDropReason; field: string | null; detail: string }; error: Error } {
    let entry: Entry;
    try {
      entry = store === 'parts' ? this.#preparePart(host, doc) : this.#prepareOne(host, store, doc);
    } catch (error) {
      if (error instanceof InvalidTimestampError) {
        // The message already names the field and the original value; reuse it
        // verbatim so the fixed `last_error` and the sample agree.
        return {
          drop: { reason: 'invalid-timestamp', field: error.field, detail: error.message },
          error,
        };
      }
      throw error;
    }
    try {
      // Serialize **exactly** the object `#rowValues` stores in the `doc` column.
      // For `parts` that is `withoutPartColumnFields(entry.doc)` — the column-
      // owned fields (`text`/`state`/`tool`/`alias_ids`/…) are dropped first —
      // not `entry.doc` itself. Same object shape as `#rowValues`, so the cache
      // cannot drift from the real write.
      entry.docJson = JSON.stringify(
        store === 'parts' ? withoutPartColumnFields(entry.doc) : entry.doc,
      );
    } catch (error) {
      const reason = serializationReason(error);
      const failure = new UnserializableDocumentError(reason);
      return {
        drop: { reason: 'unserializable', field: null, detail: failure.message },
        error: failure,
      };
    }
    return { entry };
  }

  /**
   * Record a parked mutation. Bounded (≤100 samples, oldest evicted) and
   * memory-only — see `writeQuarantine()`. `last_error` is a **fixed-format**
   * line, never `String(error)`, so an operator can grep it.
   */
  #recordDrop(
    host: HostId,
    store: StoreName,
    entity: string | null,
    drop: { reason: WriteDropReason; field: string | null },
  ): void {
    this.#writeQuarantine.dropped_by_reason[drop.reason] += 1;
    const detail =
      drop.reason === 'invalid-timestamp'
        ? `${drop.reason}: store=${store} key=${entity ?? '-'}${drop.field ? ` field=${drop.field}` : ''}`
        : `${drop.reason}: store=${store} key=${entity ?? '-'}`;
    this.#writeQuarantine.last_error = detail;
    this.#writeQuarantine.samples.push({
      host: String(host),
      store,
      entity,
      reason: drop.reason,
      field: drop.field,
      detail,
    });
    if (this.#writeQuarantine.samples.length > MAX_WRITE_QUARANTINE_SAMPLES) {
      this.#writeQuarantine.samples.shift();
    }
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
      // `hex(identity_key)`, not `identity_key`: the key contains NUL and the
      // binding truncates it on the way out (see `decodeIdentityHex`). The
      // predicate itself stays a plain comparison — SQL is the side that reads
      // the stored bytes, and it compares them correctly.
      const rows = await this.#exec.all<{ hk: unknown; storage_key: unknown }>(
        `SELECT hex(identity_key) AS hk, storage_key FROM parts WHERE identity_key IN (${chunk
          .map(() => '?')
          .join(', ')})`,
        chunk,
      );
      for (const row of rows) {
        const identity = decodeIdentityHex(row.hk);
        if (identity !== null) existing.set(identity, String(row.storage_key));
      }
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

  /**
   * `put` marks `parts` sessions dirty exactly like `commitEvents` does.
   *
   * The public write API has one semantic, not two: whatever path a caller uses
   * to write part text — the event batch or a direct `put('parts', …)` — the
   * indexer must be told, or "wrote the row but search never sees it" becomes a
   * silent divergence that only a D2/D5 reconciliation would eventually repair.
   * So the same `#markDirty` runs here, in the same transaction, and the caller
   * is notified after the commit just like `#commitEvents` does (T631).
   *
   * The price is bounded and only paid where it can matter: **+2 statements per
   * batch** (one deduplicated `search_dirty` UPSERT + one `search_sessions`
   * `DO NOTHING`), independent of the row count, and **zero** for every other
   * store or build (`capability !== 'fts5'` / `scope === 'off'`). Measured on
   * this slice, that is +17 µs / **+25 %** on a 64 µs single-row `put('parts')`
   * — the 1-row call is the worst case, because the two statements do not
   * amortise (T631; numbers in the workstation repository:
   * `docs/nini/search/t631-20261211/ab-summary.json`).
   */
  async #put<T extends Doc>(host: HostId, store: StoreName, docs: T[]): Promise<void> {
    this.#assertOpen();
    // Validate + stamp everything first: a bad document must fail the whole
    // call, never leave half a batch behind (IDB does the same).
    const entries =
      store === 'parts'
        ? docs.map((doc) => this.#preparePart(host, doc))
        : docs.map((doc) => this.#prepareOne(host, store, doc));
    if (entries.length === 0) return;
    // Same predicate as `#commitEvents`: without an FTS5 index there is nothing
    // to dirty, and a batch that carries no `session_id` cannot name a session.
    const markDirty =
      this.#capability === 'fts5' && this.#searchScope !== 'off' && store === 'parts';
    const dirtySessions = new Set<string>();
    if (markDirty) {
      for (const entry of entries) {
        const session = entry.doc.session_id;
        if (typeof session === 'string') dirtySessions.add(session);
      }
    }
    // Zero statements (T624): a deletion event's key is remembered in memory so
    // the reclaimer can cascade on the next run; the durable trace is the
    // tombstone row itself, which the executor re-reads before it deletes.
    if (store === 'sessions' || store === 'messages') {
      for (const entry of entries) this.#noteDeletion(host, store, entry.doc);
    }
    let backfillNeeded = false;
    await this.#exclusive(async () => {
      if (store === 'parts') await this.#accountIdentities(entries);
      // T625 round 4 (card ②): a merge may rewrite `text`, which makes the
      // stored vector describe the *old* text. The probe must run before the
      // UPSERT (after it the old text is gone). Gated by `#semanticConfigured`,
      // so the default instance sends exactly the round-3 statements here.
      if (store === 'parts') {
        const invalidation = await this.#invalidateMergedVectors(host, entries);
        backfillNeeded = invalidation.needsWork || invalidation.invalidated > 0;
      }
      await this.#write(store, host, entries);
      // Step 3, in the same transaction (a failed mark must fail the write —
      // §8.2); `#markDirty` is a no-op for an empty set.
      if (markDirty) await this.#markDirty(host, dirtySessions);
    });
    // Outside the gate, same place as `#commitEvents`: the timer only arms.
    if (markDirty && dirtySessions.size > 0) this.#indexer?.notify(host, dirtySessions);
    // Zero statements: the embedder is told "there is work" in memory only, so
    // the write path's SQL sequence is unchanged (the probe above is the one
    // statement a semantic build pays).
    if (backfillNeeded) this.#notifySemanticBackfill();
  }

  /**
   * `remove` marks `parts` sessions dirty exactly like `put` and `commitEvents`
   * (T635).
   *
   * Deleting the source row is not enough. The postings in `parts_fts` are a
   * *derived* copy of the text, so they do not disappear just because the row
   * they came from did: without a dirty mark the deleted body lingers in the
   * full-text file (a retention and disk problem, not merely a stale hit — the
   * read path joins the source row, so the old text is no longer *searchable*)
   * and the index and its ledger stay inconsistent until a D2/D3 reconciliation
   * happens to walk past them.
   *
   * Same shape as `#put`: learn the sessions **before** the rows are gone (one
   * batched lookup per ≤500 keys via the shared `#collectRemovedPartSessions`),
   * mark them dirty in the same transaction, and notify the indexer after the
   * commit. The overhead is bounded and only paid where it can matter: one
   * SELECT + two statements for a `parts` removal on an FTS5 build, and
   * **zero** for every other store / `capability !== 'fts5'` / `scope === 'off'`.
   */
  async #remove(host: HostId, store: StoreName, keys: string[]): Promise<void> {
    this.#assertOpen();
    if (keys.length === 0) return;
    // Same predicate as `#put` / `#commitEvents`: only `parts` feeds the index,
    // and without FTS5 (or with the scope off) there is nothing to dirty.
    const markDirty =
      this.#capability === 'fts5' && this.#searchScope !== 'off' && store === 'parts';
    const isParts = store === 'parts';
    const dirtySessions = new Set<string>();
    const sql = `DELETE FROM ${store} WHERE ${this.#primaryKey(store)} = ?`;
    await this.#exclusive(async () => {
      if (isParts) {
        // T635 + T625 round 3: removing a part must remove **both** derived
        // copies of its text — the FTS postings and its embeddings. This is the
        // same deletion `runPurge` performs, reusing `deletePartVectors` so
        // there is one implementation, not two.
        //
        // Cost (and why it does not grow with the key count):
        //   * no vectors: exactly **one** `SELECT 1 FROM part_vectors LIMIT 1`
        //     probe (one `get` per call). The session lookup below is skipped
        //     unless the FTS side already needs it.
        //   * vectors present: the same probe, plus one batched session SELECT
        //     (≤500 keys, shared with the FTS path), then `deletePartVectors`'s
        //     bounded statements (one `IN (≤500)` read, one batched upsert, one
        //     batched delete). All fixed per chunk, never per key.
        const vectorsPresent = await this.#partVectorsPresent();
        if (markDirty || vectorsPresent) {
          const mutations: Mutation[] = keys.map((key) => ({ store, key, op: 'delete' }));
          const byKey = vectorsPresent ? new Map<string, string>() : undefined;
          await this.#collectRemovedPartSessions(host, mutations, dirtySessions, byKey);
          if (vectorsPresent) {
            const rows = keys.map((key) => {
              const physical = this.#key(host, 'parts', key);
              return { key: physical, sessionId: byKey?.get(physical) ?? null };
            });
            await deletePartVectors(this.#exec, String(host), rows, this.#now());
          }
        }
      }
      for (const key of keys) await this.#exec.run(sql, [this.#key(host, store, key)]);
      // Step 3, in the same transaction: a failed mark must fail the write
      // (silently diverging the index is worse than a retry — §8.2).
      if (markDirty) await this.#markDirty(host, dirtySessions);
    });
    // Outside the gate, same place as `#put` / `#commitEvents`: the timer only arms.
    if (markDirty && dirtySessions.size > 0) this.#indexer?.notify(host, dirtySessions);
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
    // Sessions this batch makes stale. A `Set`, so "the same session 500 times"
    // is one dirty row and a fixed two statements (§8.2 step 3).
    const dirtySessions = new Set<string>();
    const markDirty = this.#capability === 'fts5' && this.#searchScope !== 'off';
    let backfillNeeded = false;
    await this.#exclusive(async () => {
      // §8.2 step 2: a removed part cannot be asked which session it belonged to
      // after it is gone, so ask first — one batched lookup per ≤500 keys, which
      // is also why this is not a query per removed row.
      if (markDirty) await this.#collectRemovedPartSessions(host, mutations, dirtySessions);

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
        if (store === 'parts') {
          await this.#accountIdentities(batch);
          // Card ② (T625 round 4): decide "text changed" before the UPSERT.
          const invalidation = await this.#invalidateMergedVectors(host, batch);
          if (invalidation.needsWork || invalidation.invalidated > 0) backfillNeeded = true;
        }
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

        // T627: a document that cannot be written is **parked**, not thrown —
        // the rest of the batch commits and (crucially) so does the cursor.
        // "Skipping a row is not skipping a watermark": the poisoned entity is
        // simply absent locally and the next snapshot/resync repairs it. In
        // strict mode (`NINI_STRICT_WRITE` / `strictWrite`) this re-throws and
        // the transaction rolls back, which is exactly the old pathology — that
        // is why it is a test-only switch, not the production default.
        const prepared = this.#prepareForCommit(host, mutation.store, doc);
        if (prepared.drop) {
          if (this.#strictWrite) throw prepared.error;
          this.#recordDrop(host, mutation.store, raw, prepared.drop);
          continue;
        }

        if (pendingStore !== mutation.store) {
          await flush();
          pendingStore = mutation.store;
        }
        // Only a mutation that will actually be written may mark its session
        // dirty or leave a tombstone hint: a parked row must not tell the
        // indexer to rebuild a session it never wrote (T627) and must not feed a
        // deletion that did not happen.
        if (markDirty && mutation.store === 'parts' && typeof doc.session_id === 'string') {
          dirtySessions.add(doc.session_id);
        }
        if (mutation.store === 'sessions' || mutation.store === 'messages') {
          this.#noteDeletion(host, mutation.store, doc);
        }
        pending.push(prepared.entry);
      }
      await flush();

      // Step 3, in the same transaction: a failed mark must fail the write
      // (silently diverging the index is worse than a retry — §8.2).
      if (markDirty) await this.#markDirty(host, dirtySessions);

      const current = await this.#cursorRow(host);
      await this.#storeCursor(host, advanceCursorDoc(current, upToSeq, this.#now()));
    });
    // Outside the gate: the timer only arms, it never touches the database.
    if (markDirty && dirtySessions.size > 0) this.#indexer?.notify(host, dirtySessions);
    // In-memory nudge only: the vector invalidation (if any) already committed
    // with the batch, and this sends no statement.
    if (backfillNeeded) this.#notifySemanticBackfill();
  }

  /**
   * The session ids behind a batch's `parts` removals, read **before** the
   * deletes. Bounded by `DIRTY_SESSIONS_PER_STATEMENT` keys per statement, so a
   * 500-row removal costs 1 SELECT, not 500.
   */
  async #collectRemovedPartSessions(
    host: HostId,
    mutations: Mutation[],
    into: Set<string>,
    byKey?: Map<string, string>,
  ): Promise<void> {
    const keys: string[] = [];
    for (const mutation of mutations) {
      if (mutation.op === 'put' || mutation.store !== 'parts') continue;
      if (mutation.key) keys.push(this.#key(host, 'parts', mutation.key));
    }
    for (let at = 0; at < keys.length; at += DIRTY_SESSIONS_PER_STATEMENT) {
      const chunk = keys.slice(at, at + DIRTY_SESSIONS_PER_STATEMENT);
      const rows = await this.#exec.all<{ session_id: unknown; storage_key: unknown }>(
        `SELECT storage_key, session_id FROM parts WHERE storage_key IN (${chunk
          .map(() => '?')
          .join(', ')})`,
        chunk,
      );
      for (const row of rows) {
        if (typeof row.session_id === 'string') {
          into.add(row.session_id);
          if (byKey !== undefined && typeof row.storage_key === 'string') {
            byKey.set(row.storage_key, row.session_id);
          }
        }
      }
    }
  }

  /**
   * One statement, capability-independent: does this database have **any** part
   * vector? A `remove('parts')` call uses it to decide whether the vector
   * cleanup (and the session lookup it needs) is worth doing. It is a `get`, so
   * it shows up once per call, never per key — and it runs on a build with no
   * FTS and with semantic switched off, because residual vectors must still be
   * cleanable.
   */
  async #partVectorsPresent(): Promise<boolean> {
    return (await this.#exec.get('SELECT 1 AS one FROM part_vectors LIMIT 1')) !== undefined;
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

  /**
   * `HostSearch.search` (§12, §13.1). Every "cannot serve this" case is a
   * discriminated result, never a throw (C2).
   *
   * Three answers, in this order:
   *
   *   1. no capability → `unsupported` with a reason (never a fake empty page);
   *   2. a 1–2 character query → `need_more_chars` cross-session, a session-`LIKE`
   *      when the caller scoped it to one session (§4);
   *   3. the trigram index, fenced to this host's rowid range.
   *
   * **`building` withholding** (this card chooses "partial + `shortfall`"):
   * a cross-session query returns the rows that are committed and flags
   * `shortfall:true` while any session of this host is being rebuilt — those rows
   * are mid-rewrite, so a silently complete-looking result would be the defect.
   * A query scoped to a session that is itself building returns an empty page
   * with the same flag ("整段扣留" for that one session), because its transcript
   * is not in the index yet.
   */
  async #search(host: HostId, query: SearchQuery): Promise<SearchResult> {
    this.#assertOpen();
    const gate = await this.#searchGate(host, query);
    if (!gate.ok) return gate.result;
    // The mode decides **after** the gates, so both modes answer "cannot serve" in
    // exactly the same words — a hybrid request on an unindexed host is not a
    // second, subtly different failure.
    if (query.mode === 'hybrid') return this.#searchHybrid(host, query, gate);
    return this.#searchKeyword(host, query, gate);
  }

  /**
   * The gates every mode shares, in the order `#search` documents (this is the
   * old `#search` body, lifted verbatim so the keyword path cannot drift).
   *
   * A discriminated `{ ok: false, result }` rather than a `SearchResult` with a
   * marker: the caller's `if (!gate.ok)` narrows to the payload, so the pages
   * below never have to re-check `status`.
   */
  async #searchGate(
    host: HostId,
    query: SearchQuery,
  ): Promise<
    | { ok: false; result: SearchResult }
    | { ok: true; text: string; limit: number; slot: number }
  > {
    if (this.#capability !== 'fts5') {
      return { ok: false, result: { status: 'unsupported', reason: this.#capabilityReason ?? 'fts5 unavailable' } };
    }
    // T651: the on-demand ceiling deliberately does **not** refuse the query any
    // more. A spent budget means "some sessions are not indexed", not "search is
    // unavailable": those sessions are served by the substring scan below, so
    // the answer stays a normal page (`degraded_scan: true`).
    const text = normalizeSearchText(query.text ?? '');
    const decision = shouldUseIndex(text, 'fts5');
    if (decision === 'unsupported') {
      return { ok: false, result: { status: 'unsupported', reason: 'empty query' } };
    }
    const limit = clampLimit(query.limit);
    const hostRow = await this.#exclusive(async () => {
      const row = await this.#exec.get<{ slot: unknown; doc: unknown; deleting_at: unknown }>(
        'SELECT slot, doc, deleting_at FROM hosts WHERE host_id = ?',
        [String(host)],
      );
      return row;
    }, false);
    if (hostRow?.deleting_at !== null && hostRow?.deleting_at !== undefined) {
      return { ok: false, result: { status: 'unsupported', reason: 'host-deleting' } };
    }
    if (hostIndexable(hostRow?.doc) === false) {
      return { ok: false, result: { status: 'unsupported', reason: 'host-not-indexed' } };
    }
    const slot = asInteger(hostRow?.slot);
    if (slot === null || slot < 0) {
      return { ok: false, result: { status: 'unsupported', reason: 'host-not-indexed' } };
    }
    return { ok: true, text, limit, slot };
  }

  /**
   * The pre-existing keyword route: index, or the one-session `LIKE` fallback.
   *
   * `limitOverride` exists only for the hybrid recall window (T639): a fused
   * page must rank the same `WINDOW` rows on every page, so it asks for a fixed
   * window rather than the caller's page size. Every other caller leaves it
   * `undefined` and gets `gate.limit`, i.e. exactly the old behaviour.
   */
  async #searchKeyword(
    host: HostId,
    query: SearchQuery,
    gate: { text: string; limit: number; slot: number },
    limitOverride?: number,
  ): Promise<SearchResult> {
    const decision = shouldUseIndex(gate.text, 'fts5');
    const limit = limitOverride ?? gate.limit;
    if (decision === 'within-session-only') {
      if (query.sessionId === undefined) {
        return { status: 'need_more_chars', minChars: minCharsFor('fts5') };
      }
      return this.#searchSessionLike(host, query.sessionId, gate.text, limit, query);
    }
    // T651: a session the byte ceiling stopped has no index rows for the text
    // beyond its last segment, so the ranked page alone would answer "not
    // found". Those sessions are scanned (LIKE) and their hits are appended,
    // deduplicated by part id — the first page keeps the service's bm25 order
    // and the scan only fills in what the index could not hold.
    const scanned =
      this.#searchScope === 'onDemand' ? await this.#overBudgetSessions(host) : [];
    const cursorGiven = query.cursor !== undefined && query.cursor !== '';
    // Page 1 only: the scan's order is not the bm25 cursor's order, so appending
    // it to a continuation page would repeat rows. A hybrid recall window is
    // also left alone — it must rank one fixed candidate set, not a scan.
    if (scanned.length === 0 || cursorGiven || limitOverride !== undefined) {
      return this.#searchIndex(host, gate.slot, gate.text, limit, query);
    }
    const page = await this.#searchIndex(host, gate.slot, gate.text, limit, query);
    if (page.status !== 'ok') return page;
    const extra = await this.#searchDegradedScan(host, gate.text, scanned, limit, query.sessionId);
    if (extra.items.length === 0) return { ...page, degraded_scan: true };
    const seen = new Set(page.items.map((hit) => hit.partId));
    const items = [...page.items];
    for (const hit of extra.items) {
      if (items.length >= limit) break;
      if (seen.has(hit.partId)) continue;
      items.push(hit);
    }
    return {
      ...page,
      items,
      degraded_scan: true,
      ...(extra.truncated ? { shortfall: true, reason: 'degraded-scan' } : {}),
    };
  }

  /** Sessions the on-demand ceiling stopped (they are served by the scan). */
  async #overBudgetSessions(host: HostId): Promise<string[]> {
    const rows = await this.#exec.all<{ session_id: unknown }>(
      "SELECT session_id FROM search_sessions WHERE host_id = ? AND status = 'over_budget'",
      [String(host)],
    );
    return rows.map((row) => String(row.session_id));
  }

  /**
   * The keyword-scan degrade (§11, T651): the same `LIKE` the one-session
   * fallback uses, over the sessions the ceiling stopped, ordered by the same
   * total order (`session_id, message_id, part_seq, id`) so a page is
   * deterministic. Not an error path: hitting `limit` only says the scan was
   * truncated (`shortfall`), which the caller must not read as "nothing else".
   */
  async #searchDegradedScan(
    host: HostId,
    text: string,
    sessions: readonly string[],
    limit: number,
    sessionId: string | undefined,
  ): Promise<{ items: SearchHit[]; truncated: boolean }> {
    const wanted = sessionId === undefined ? sessions : sessions.filter((id) => id === sessionId);
    if (wanted.length === 0) return { items: [], truncated: false };
    const items: SearchHit[] = [];
    let truncated = false;
    for (let at = 0; at < wanted.length && items.length < limit; at += DEGRADED_SESSION_CHUNK) {
      const chunk = wanted.slice(at, at + DEGRADED_SESSION_CHUNK);
      const holes = chunk.map(() => '?').join(', ');
      const room = limit - items.length;
      const rows = await this.#exec.all<Doc>(
        'SELECT * FROM parts WHERE host_id = ? AND session_id IN (' +
          holes +
          ") AND text IS NOT NULL AND text LIKE ? ESCAPE '\\' " +
          'ORDER BY session_id, message_id, part_seq IS NULL, coalesce(part_seq, -1), id LIMIT ?',
        [String(host), ...chunk, `%${escapeLike(text)}%`, room],
      );
      for (const row of rows) items.push(this.#hitFromPart(host, hydratePart(row)));
      if (rows.length === room) truncated = true;
    }
    return { items, truncated };
  }

  /**
   * `mode: 'hybrid'` — two-level vector recall fused with the keyword page by
   * RRF (§14.13 #5, T625 round 3), now **paginable** (T639).
   *
   * The order is the contract:
   *
   *   1. **degrade first, and delegate the cursor.** `#embedQuery` refuses a
   *      query embedding for each of the five states the card names, and a
   *      refused embedding means the keyword page is the answer. The probe runs
   *      **before** the cursor is interpreted, and the caller's cursor is passed
   *      through to the keyword path unchanged — so a consistently degraded
   *      hybrid sequence pages *exactly* like `search({ text })` (same items,
   *      same `v2.`/`v1.` cursor, same order), which is what makes "降级分页 ==
   *      关键词分页" a `deepEqual` and not a claim.
   *   2. **recompute the full ranking window, then slice it.** The ranking is a
   *      pure function of two lists (keyword top-`WINDOW` by bm25, semantic
   *      top-`WINDOW` by cosine). Each page re-reads both lists for the *same*
   *      fixed window and re-fuses them, then takes `fused[offset .. offset+limit)`.
   *      Recomputing is what makes the page cheap to represent (a tiny cursor)
   *      and exact: identical inputs ⇒ identical order (the cosine tie-break and
   *      the RRF tie-break are both code-unit key order, §14.13 #5).
   *   3. **the cursor is an offset into that ranking, guarded by its inputs.** A
   *      `v3.` cursor carries `{epoch, offset, queryHash, candidatesHash, limit,
   *      model}`. `candidatesHash` is a hash of the **exact two lists** that fed
   *      RRF — the one signal that covers every change RRF can see (a keyword
   *      rebuild *and* a vector backfill *and* a delete/merge that flips the
   *      lists) without a second epoch. Any mismatch restarts page 1 and says
   *      `index_changed` (or `cursor-unreadable` for a cursor of the other mode);
   *      RRF scores themselves are never written into a cursor — they are ranks
   *      of *this* query and are not comparable across pages.
   *   4. **the page is bounded and says so.** Level ① stops at `topK` (20), each
   *      side at `WINDOW` (200), so a fused result is a recall *window*; when it
   *      was cut (`reason: 'semantic-topk'`) or a side came back full/eaten, the
   *      result carries `shortfall: true`. An empty hybrid page is only empty
   *      because empty lists were fused — never because the window ran out
   *      silently.
   *
   * A 1–2 character cross-session query is `need_more_chars` here too: `minChars`
   * is the promise `search()` keeps (C3), and a hybrid mode that quietly served
   * shorter queries would make that promise false for one mode only.
   */
  async #searchHybrid(
    host: HostId,
    query: SearchQuery,
    gate: { text: string; limit: number; slot: number },
  ): Promise<SearchResult> {
    if (shouldUseIndex(gate.text, 'fts5') === 'within-session-only' && query.sessionId === undefined) {
      return { status: 'need_more_chars', minChars: minCharsFor('fts5') };
    }
    const cursorGiven = query.cursor !== undefined && query.cursor !== '';
    // The scan counters always describe *this* query, including a degraded one
    // that reads nothing (they must not keep the previous query's numbers).
    this.#semanticQuery.scan_sessions = 0;
    this.#semanticQuery.scan_parts = 0;
    this.#semanticQuery.scan_part_vectors = 0;

    // 1. Degrade first. A page that continues a degraded sequence carries a
    //    keyword cursor (`v2.`/`v1.`), and only the keyword path can honour it;
    //    running the probe before decoding the cursor is what keeps degraded
    //    paging byte-for-byte the keyword paging.
    const embed = await this.#embedQuery(host, gate.text);
    if (!embed.ok) {
      const keywordPage = await this.#searchKeyword(host, query, gate);
      return this.#hybridDegraded(keywordPage, embed.reason);
    }

    const model = this.#embedding?.model ?? '';
    const queryHash = hashQueryInput(gate.text, query.sessionId, model);

    // 2. Recompute the same ranking window on every page. Both sides are asked
    //    for the fixed window, never for the caller's page size, so the fused
    //    order is independent of which page is being built.
    const keywordWindow = await this.#searchKeyword(
      host,
      { ...query, cursor: undefined },
      gate,
      HYBRID_RECALL_WINDOW,
    );
    const recall = await this.#semanticPartHits(
      host,
      model,
      embed.vector,
      query.sessionId,
      HYBRID_RECALL_WINDOW,
    );
    // Second detection point for the same condition (§14.13 #4): vectors were
    // read, and **not one of them** could be ranked because the dimension is not
    // the query's. (`#embedQuery` already refuses this before spending a token
    // when the probe sees it; this catches a table the probe could not speak
    // for — e.g. part rows written at another dimension.) Either way the answer
    // carries `degraded: { reason: 'dim-mismatch' }`, and the cursor is the
    // keyword one (the caller may still be paging a keyword sequence).
    if (recall.ranked === 0 && recall.dimSkipped > 0) {
      const keywordPage = await this.#searchKeyword(host, query, gate);
      return this.#hybridDegraded(keywordPage, 'dim-mismatch');
    }

    const keywordHits = keywordWindow.status === 'ok' ? keywordWindow.items : [];
    const semanticHits = recall.hits;
    const keywordKeys = keywordHits.map((hit) => keyOf(host, hit.partId));
    const semanticKeys = semanticHits.map((hit) => hit.key);
    const fused = fuseRrf(keywordKeys, semanticKeys);

    // 3. Continue, or restart. `candidatesHash` is the exact-input guard; the
    //    epoch is the existing keyword signal (bm25 comparability, §12.2), kept
    //    so a keyword rebuild is reported even if it happened to leave the
    //    window identical. `queryHash` binds the cursor to its query text: a
    //    cursor for another query cannot index into this ranking.
    const epoch = await this.#searchEpoch();
    const candidatesHash = hashCandidateInputs(keywordKeys, semanticKeys);
    const decoded = decodeHybridCursor(query.cursor);
    let offset = 0;
    let restartReason: string | undefined;
    if (cursorGiven) {
      if (decoded === null) restartReason = 'cursor-unreadable';
      else if (decoded.queryHash !== queryHash) restartReason = 'cursor-unreadable';
      else if (
        decoded.epoch !== epoch ||
        decoded.model !== model ||
        decoded.candidatesHash !== candidatesHash ||
        decoded.offset > fused.length
      ) {
        restartReason = 'index_changed';
      } else offset = decoded.offset;
    }

    const keywordByKey = new Map(keywordKeys.map((key, index) => [key, keywordHits[index]]));
    const semanticByKey = new Map(semanticHits.map((hit) => [hit.key, hit]));
    const items: SearchHit[] = [];
    const end = Math.min(fused.length, offset + gate.limit);
    for (let index = offset; index < end; index += 1) {
      const entry = fused[index];
      const keywordHit = keywordByKey.get(entry.key);
      const semanticHit = semanticByKey.get(entry.key);
      const hit = keywordHit ?? semanticHit;
      if (hit === undefined) continue;
      items.push({
        host,
        sessionId: hit.sessionId,
        messageId: hit.messageId,
        partId: hit.partId,
        // In hybrid mode `score` is the **RRF** score, not bm25 — the page says
        // `fusion: 'rrf'` so a caller never compares the two by accident.
        score: entry.score,
        ...(typeof hit.snippet === 'string' ? { snippet: hit.snippet } : {}),
        match: matchOf(entry),
      });
    }

    // The next page starts where this one stopped **in the fused array** (not at
    // `items.length`: a fused entry with no renderable row is consumed but not
    // shown, so advancing by `items.length` would revisit it forever).
    const nextOffset = end;
    const next =
      nextOffset < fused.length
        ? encodeHybridCursor({ epoch, offset: nextOffset, limit: gate.limit, model, queryHash, candidatesHash })
        : undefined;

    // `shortfall` is the same field the keyword page uses for "this page is not
    // the whole answer": a fused page ranks a bounded window, so a window that
    // was cut must not read as "that is everything". Three independent reasons:
    // the semantic side stopped at the Top-K sessions / its depth, the keyword
    // side was eaten (`shortfall` from that page), or the keyword side returned
    // the whole window (there may be more matches beyond it).
    const keywordShort = keywordWindow.status === 'ok' && keywordWindow.shortfall === true;
    const keywordReason = keywordWindow.status === 'ok' ? keywordWindow.reason : undefined;
    const keywordTruncated = keywordHits.length >= HYBRID_RECALL_WINDOW;
    // A fused page means semantic search answered: the last degradation (if any)
    // is no longer the current state.
    this.#semanticState.lastDegraded = null;
    const shortfall = recall.truncated || keywordShort || keywordTruncated;
    const reason =
      restartReason ??
      (recall.truncated
        ? 'semantic-topk'
        : keywordShort
          ? keywordReason
          : keywordTruncated
            ? 'semantic-topk'
            : undefined);
    return this.#annotate(
      host,
      {
        status: 'ok',
        items,
        hybrid: true,
        fusion: 'rrf',
        ...(next === undefined ? {} : { cursor: next }),
        ...(restartReason === undefined ? {} : { restarted: true as const }),
        ...(shortfall ? { shortfall: true } : {}),
        ...(reason === undefined ? {} : { reason }),
      },
      false,
    );
  }

  /**
   * The one degraded-page constructor (§14.13 #5): the keyword page **itself**
   * plus exactly one annotation, so a degraded hybrid result is `deepEqual` to
   * `search({ text })` item by item — the property the acceptance tests assert,
   * and the reason this is a helper instead of three copies of the same spread.
   *
   * The caller's cursor is **not** rewritten (T639): a degraded sequence pages
   * with the keyword cursor it was given, so page N of a degraded hybrid query
   * is exactly page N of the keyword query plus `degraded.reason`.
   *
   * Nothing was fused, so `hybrid`/`fusion` stay absent: claiming them would make
   * a keyword page look like a two-retriever result.
   */
  #hybridDegraded(keywordPage: SearchResult, reason: SearchDegradedReason): SearchResult {
    this.#semanticQuery.degraded_total[reason] += 1;
    // Card ⑧: `semantic_disabled_reason` must agree with the page the UI just
    // rendered. Recorded here, the one constructor every degraded hybrid page
    // goes through, so a new degradation path cannot forget it.
    this.#semanticState.lastDegraded = reason;
    if (keywordPage.status !== 'ok') return keywordPage;
    return { ...keywordPage, degraded: { reason } };
  }

  /* ------------------------------------------------- hybrid recall (§14.13 #5) */

  /**
   * The query-side embedding, and the states that produce a **keyword answer
   * instead** (§14.13 #5, T625 round 3).
   *
   * Order, and why (it is the order the answer is *caused*, not the order the
   * card happens to list them):
   *
   *   1. `disabled` — no switch / no provider. Not one call, not one statement
   *      beyond the check: this is the package default and the one case that
   *      must stay free.
   *   2. `no-vectors` — a host-scoped probe on the `part_vectors` primary key
   *      (`storage_key >= '<host>:' AND < '<host>;'`, an index range, not a
   *      scan). Asked **before** the budget on purpose: an index with nothing to
   *      compare against would spend a token to learn that the answer is empty.
   *   3. `dim-mismatch` — the same probe already returned the stored dimension,
   *      and it is not `provider.dim`. It is asked **after** `no-vectors`
   *      (nothing stored ⇒ no dimension to disagree about) and **before**
   *      `budget` because it is a *configuration/state* fault, not a spend
   *      decision: reporting "budget" for a re-embed that was never completed
   *      sends the user to the wrong dial, and paying a token for a comparison
   *      that cannot happen is waste. The recall level re-checks the same
   *      condition on the rows it actually ranked (see `#semanticPartHits`), so
   *      a table that slipped past this probe still cannot degrade silently.
   *   4. `budget` — the month's ceiling is spent (or is `0`). Same refusal as
   *      the backfill, and the same durable counter, so a query cannot sneak
   *      past a ceiling the backfill respects.
   *   5. `offline` — the provider threw. **The error is swallowed here** and
   *      never reaches the caller (C2's spirit: search answers, it does not
   *      fail); a malformed vector (wrong dimension / non-finite) is treated as
   *      the same state and counted in `semanticStats().rejected_total`.
   *
   * The spend is persisted in the same `meta` rows the backfill uses, inside one
   * transaction, **before** the vector is used — a query's tokens are a real
   * cost, and the round-2 defect ("the projection lives in memory") is exactly
   * what a restart must not resurrect.
   */
  async #embedQuery(
    host: HostId,
    text: string,
  ): Promise<{ ok: true; vector: Float32Array } | { ok: false; reason: SearchDegradedReason }> {
    const provider = this.#embedding;
    if (!this.#semanticConfigured || provider === null) return { ok: false, reason: 'disabled' };
    // One primary-key range probe answers two questions at once: "is there a
    // vector to compare against at all" and "at which dimension". Both are asked
    // **before** a token is spent, and before the budget gate — see the note on
    // `storedDim` below for why that order is the honest one.
    const probe = await this.#exec.get<{ dim: unknown }>(
      'SELECT dim FROM part_vectors WHERE storage_key >= ? AND storage_key < ? AND model = ? LIMIT 1',
      [`${host}:`, `${host};`, provider.model],
    );
    if (probe === undefined) return { ok: false, reason: 'no-vectors' };
    // The stored dimension is the model's contract (§14.13 #4): every row under
    // one `model` is written at one `dim` (`setPartVector` refuses a change), so
    // one probe speaks for the table. A mismatch means **no** candidate could
    // ever be ranked — the query vector and every stored vector live in different
    // spaces — so calling the provider would spend a token to learn something
    // already known, and the answer would still be keywords. That is the
    // "semantic is on but every query is keywords" state this round must not hide.
    const storedDim = asInteger(probe.dim);
    if (storedDim !== null && storedDim !== provider.dim) {
      return { ok: false, reason: 'dim-mismatch' };
    }
    this.#refreshSemanticMonth();
    if (this.#semanticBudget <= 0) return { ok: false, reason: 'budget' };
    // Two gates, and the order matters:
    //   1. **strict** — the month's ceiling is already reached. A query must not
    //      spend past a ceiling, and unlike the backfill (whose projection is the
    //      previous call's cost, so a restart may allow one overshoot) there is no
    //      reason to allow a query to overshoot: it is one small call, and the
    //      durable counter is exact after a restart.
    //   2. **projection** — the last query's cost would cross it. Same rule as the
    //      backfill, so a 100-token budget with 30-token queries stops at 90.
    if (this.#semanticState.tokensUsed >= this.#semanticBudget) {
      this.#semanticState.pausedReason = 'budget-exhausted';
      return { ok: false, reason: 'budget' };
    }
    if (this.#semanticState.tokensUsed + this.#semanticState.lastTokens > this.#semanticBudget) {
      this.#semanticState.pausedReason = 'budget-exhausted';
      return { ok: false, reason: 'budget' };
    }
    let vectors: Float32Array[];
    let tokens: number;
    try {
      const result = await provider.embed([text]);
      vectors = result.vectors;
      tokens = result.tokens;
    } catch {
      // Counted as an embed failure (card ⑧) and reported as `offline` by the
      // caller — the error itself never reaches the search result (C2).
      this.#semanticState.failures += 1;
      return { ok: false, reason: 'offline' };
    }
    const reported = Number.isFinite(tokens) ? Math.max(0, Math.floor(tokens)) : 0;
    await this.#exclusive(async () => {
      this.#semanticState.tokensUsed += reported;
      this.#semanticState.lastTokens = reported;
      this.#semanticState.pausedReason =
        this.#semanticState.tokensUsed >= this.#semanticBudget ? 'budget-exhausted' : null;
      await this.#persistSemanticBudget();
    });
    this.#semanticQuery.query_embeds += 1;
    this.#semanticQuery.tokens_spent += reported;
    const candidate = vectors[0];
    if (candidate === undefined) {
      this.#semanticState.rejected += 1;
      return { ok: false, reason: 'offline' };
    }
    const vector = candidate instanceof Float32Array ? candidate : Float32Array.from(candidate);
    if (vector.length !== provider.dim || !isFiniteVector(vector)) {
      this.#semanticState.rejected += 1;
      return { ok: false, reason: 'offline' };
    }
    return { ok: true, vector };
  }

  /**
   * The two-level recall: sessions first, then only their parts.
   *
   * ```
   * ① session_vector  WHERE host_id = ? AND model = ?          → Top-K sessions
   * ② parts           WHERE host_id = ? AND session_id IN (…)  → their storage_keys
   * ③ part_vectors    WHERE storage_key IN (…) AND model = ?   → dot, cosine
   * ```
   *
   * The second level is the card's question. `part_vectors` carries no
   * `session_id` (the schema is frozen this round) and no index beyond
   * `(storage_key, model)`, so "a session's vectors" has to be resolved through
   * `parts` first — that join is the price of the frozen schema, and it is
   * **bounded**: step ② is an index range per Top-K session, step ③ is one
   * primary-key seek per key, and neither touches a row outside those sessions.
   * `semanticQueryStats` reports the three row counts so a test can prove it.
   *
   * Skipped, never ranked: a session whose `dim` differs from the query's, an
   * empty vector (`norm <= 0`), and — after hydration — a part that is gone or
   * tombstoned (the same "cannot render it" rule the keyword page applies to
   * orphans).
   */
  async #semanticPartHits(
    host: HostId,
    model: string,
    queryVector: Float32Array,
    sessionId: string | undefined,
    limit: number,
  ): Promise<SemanticRecall> {
    this.#semanticQuery.scan_sessions = 0;
    this.#semanticQuery.scan_parts = 0;
    this.#semanticQuery.scan_part_vectors = 0;
    const queryNorm = l2norm(queryVector);
    if (!(queryNorm > 0)) return emptyRecall();

    const columns = 'session_id, dim, vec, norm';
    const sessionRows =
      sessionId === undefined
        ? await this.#exec.all<{ session_id: unknown; dim: unknown; vec: unknown; norm: unknown }>(
            `SELECT ${columns} FROM session_vector WHERE host_id = ? AND model = ? AND source_count > 0`,
            [String(host), model],
          )
        : await this.#exec.all<{ session_id: unknown; dim: unknown; vec: unknown; norm: unknown }>(
            `SELECT ${columns} FROM session_vector ` +
              'WHERE host_id = ? AND model = ? AND session_id = ? AND source_count > 0',
            [String(host), model, sessionId],
          );
    this.#semanticQuery.scan_sessions = sessionRows.length;
    const sessionCandidates: CosineCandidate[] = [];
    let dimSkipped = 0;
    for (const row of sessionRows) {
      const vector = decodeVectorOrNull(row.vec);
      if (vector === null) continue;
      const dim = asInteger(row.dim) ?? -1;
      if (dim !== queryVector.length) {
        // The query lives in another vector space; this row can never be ranked.
        dimSkipped += 1;
        continue;
      }
      sessionCandidates.push({
        key: String(row.session_id),
        dim,
        dot: dotProduct(queryVector, vector),
        norm: toNumber(row.norm),
      });
    }
    const rankedSessions = rankCandidates(queryVector.length, queryNorm, sessionCandidates);
    const sessions = rankedSessions.slice(0, this.#semanticTopK).map((entry) => entry.key);
    const sessionsTruncated = rankedSessions.length > sessions.length;
    if (sessions.length === 0) {
      // Nothing rankable at level ①: `dimSkipped > 0` means the *only* reason is
      // a dimension disagreement, which the caller reports as a degradation.
      this.#semanticQuery.skipped_dim_mismatch += dimSkipped;
      return { ...emptyRecall(), dimSkipped, scanned: sessionRows.length };
    }

    const candidates = await this.#semanticCandidateVectors(host, sessions, model, queryVector);
    for (const candidate of candidates) {
      if (candidate.dim !== queryVector.length) dimSkipped += 1;
    }
    const ordered = rankCandidates(queryVector.length, queryNorm, candidates);
    this.#semanticQuery.skipped_dim_mismatch += dimSkipped;
    if (ordered.length === 0) {
      return {
        ...emptyRecall(),
        truncated: sessionsTruncated,
        dimSkipped,
        scanned: sessionRows.length + candidates.length,
      };
    }
    // Hydrate a little deeper than one page: a candidate whose `parts` row is
    // gone must not shorten the page (the same "keep paging, do not fake a hit"
    // rule the keyword path follows for orphans).
    const depth = Math.max(limit * 2, limit);
    const wanted = ordered.slice(0, depth);
    const rows = await this.#partsByStorageKey(wanted.map((entry) => entry.key));
    const byKey = new Map(rows.map((row) => [String(row.storage_key), row]));
    const hits: SemanticPartHit[] = [];
    for (const entry of wanted) {
      if (hits.length >= limit) break;
      const row = byKey.get(entry.key);
      if (row === undefined) continue;
      if (row.deleted === 1) continue;
      const text = typeof row.text === 'string' ? row.text : undefined;
      hits.push({
        key: entry.key,
        sessionId: String(row.session_id ?? ''),
        messageId: String(row.message_id ?? ''),
        partId: String(row.id ?? ''),
        ...(text === undefined ? {} : { snippet: text.slice(0, 160) }),
      });
    }
    // `truncated` is the honest answer to "is this the whole answer": the recall
    // stopped at a bound (the Top-K sessions, or the page depth), so a page that
    // looks complete is not. The caller turns it into `shortfall` — a hybrid page
    // has no cursor to continue with, so silence would read as "nothing else".
    return {
      hits,
      truncated: sessionsTruncated || ordered.length > wanted.length,
      ranked: ordered.length,
      dimSkipped,
      scanned: sessionRows.length + candidates.length,
    };
  }

  /**
   * Level ②: the vectors of the Top-K sessions, as cosine inputs.
   *
   * The normal path is `parts` (session → keys) then `part_vectors` (keys →
   * vectors). `semantic.__test.scanAll` (a test seam) replaces both with the one
   * statement that reads every vector row of the host — the shape the design
   * forbids, so an acceptance test can show the assertion going red instead of
   * trusting a comment.
   */
  async #semanticCandidateVectors(
    host: HostId,
    sessions: readonly string[],
    model: string,
    queryVector: Float32Array,
  ): Promise<CosineCandidate[]> {
    const candidates: CosineCandidate[] = [];
    const push = (row: { storage_key: unknown; dim: unknown; vec: unknown; norm: unknown }): void => {
      const vector = decodeVectorOrNull(row.vec);
      if (vector === null) return;
      candidates.push({
        key: String(row.storage_key),
        dim: asInteger(row.dim) ?? -1,
        dot: dotProduct(queryVector, vector),
        norm: toNumber(row.norm),
      });
    };

    if (this.#semanticScanAll) {
      const rows = await this.#exec.all<{
        storage_key: unknown;
        dim: unknown;
        vec: unknown;
        norm: unknown;
      }>(
        'SELECT storage_key, dim, vec, norm FROM part_vectors ' +
          'WHERE storage_key >= ? AND storage_key < ? AND model = ?',
        [`${host}:`, `${host};`, model],
      );
      this.#semanticQuery.scan_parts = 0;
      for (const row of rows) push(row);
      this.#semanticQuery.scan_part_vectors = rows.length;
      return candidates;
    }

    const keys: string[] = [];
    for (let at = 0; at < sessions.length; at += SEMANTIC_SESSION_CHUNK) {
      const chunk = sessions.slice(at, at + SEMANTIC_SESSION_CHUNK);
      const holes = chunk.map(() => '?').join(', ');
      const rows = await this.#exec.all<{ storage_key: unknown }>(
        `SELECT storage_key FROM parts WHERE host_id = ? AND session_id IN (${holes})`,
        [String(host), ...chunk],
      );
      for (const row of rows) keys.push(String(row.storage_key));
    }
    this.#semanticQuery.scan_parts = keys.length;

    for (let at = 0; at < keys.length; at += SEMANTIC_KEY_CHUNK) {
      const chunk = keys.slice(at, at + SEMANTIC_KEY_CHUNK);
      const holes = chunk.map(() => '?').join(', ');
      const rows = await this.#exec.all<{
        storage_key: unknown;
        dim: unknown;
        vec: unknown;
        norm: unknown;
      }>(
        'SELECT storage_key, dim, vec, norm FROM part_vectors ' +
          `WHERE storage_key IN (${holes}) AND model = ?`,
        [...chunk, model],
      );
      for (const row of rows) push(row);
    }
    this.#semanticQuery.scan_part_vectors = candidates.length;
    return candidates;
  }

  /**
   * §4: 1–2 characters inside one session, `LIKE '%…%'` over `parts.text`.
   *
   * Paginated too: a single CJK character matches *most* rows of a large
   * session, and this path used to answer `LIMIT n` with no cursor — page two
   * was unreachable, i.e. a silently truncated result set (the C8 defect in the
   * one shape the index cannot serve). The cursor is the keyset of the exact
   * `ORDER BY` tuple, so the page union is the whole set with no repeats.
   */
  async #searchSessionLike(
    host: HostId,
    sessionId: string,
    text: string,
    limit: number,
    query: SearchQuery,
  ): Promise<SearchResult> {
    const after = decodeSessionCursor(query.cursor);
    // Same distinction as the cross-session path: "no cursor" and "a cursor I
    // cannot read" must not look alike. A `v1`-era or corrupted session cursor
    // restarts page 1 **and says so** — otherwise the UI silently replays the
    // first page forever (`restarted` + `cursor-unreadable`).
    const cursorGiven = query.cursor !== undefined && query.cursor !== '';
    const unreadableCursor = cursorGiven && after === null;
    return this.#exclusive(async () => {
      if (await this.#sessionBuilding(host, sessionId)) {
        return this.#annotate(
          host,
          { status: 'ok', items: [], shortfall: true, reason: 'building' },
          false,
        );
      }
      const keyset =
        after === null
          ? ''
          : 'AND (message_id, part_seq IS NULL, coalesce(part_seq, -1), id) > (?, ?, ?, ?) ';
      const rows = await this.#exec.all<Doc>(
        'SELECT * FROM parts WHERE host_id = ? AND session_id = ? ' +
          "AND text IS NOT NULL AND text LIKE ? ESCAPE '\\' " +
          keyset +
          'ORDER BY message_id, part_seq IS NULL, coalesce(part_seq, -1), id LIMIT ?',
        [
          String(host),
          sessionId,
          `%${escapeLike(text)}%`,
          ...(after === null ? [] : [after.messageId, after.seqIsNull, after.seq, after.id]),
          limit,
        ],
      );
      const items = rows.map((row) => this.#hitFromPart(host, hydratePart(row)));
      const next =
        rows.length === limit ? encodeSessionCursor(rows[rows.length - 1]) : undefined;
      return this.#annotate(
        host,
        {
          status: 'ok',
          items,
          ...(next === undefined ? {} : { cursor: next }),
          ...(unreadableCursor
            ? { restarted: true, reason: 'cursor-unreadable' }
            : {}),
        },
        false,
      );
    }, false);
  }

  /**
   * The trigram index path (§7.4 / §12.1). Keyset pagination, no `OFFSET`: a
   * cursor is `{epoch, score, rowid}` and the next page is "strictly after it"
   * in the `(score, rowid)` order the first page was sorted by.
   *
   * Two things the shape must not lose (§12.1 / §12.2):
   *
   *   - **the epoch travels with the cursor.** `bm25()` is computed over the
   *     whole index, so a rebuild between page 1 and page 2 makes the old cursor
   *     point into a different ranking — continuing would skip or repeat rows.
   *     A stale epoch re-runs page 1 and says `restarted:true`
   *     (`reason:'index_changed'`), which is the only honest answer;
   *   - **a session filter is a filter, not a hint.** `query.sessionId` used to
   *     be consulted only for the `building` gate, so a ≥3-character query
   *     scoped to one session returned hits from *other* sessions of the host
   *     (C11). Rows of other sessions are skipped and paging continues.
   */
  async #searchIndex(
    host: HostId,
    slot: number,
    text: string,
    limit: number,
    query: SearchQuery,
  ): Promise<SearchResult> {
    const lo = slot * FTS_LOCAL_SPAN;
    const hi = lo + FTS_LOCAL_SPAN;
    const match = ftsMatchExpression(text);
    const decoded = decodeSearchCursor(query.cursor);
    // A cursor that is *present but unreadable* is not the same thing as no
    // cursor. Conflating them was the bug this card already fixed once (a float
    // `score` made every page restart silently); a client still holding the old
    // `v1.<score>.<rowid>` format would hit exactly the same wall — page 2 is
    // page 1 forever, with no signal. So the two cases are distinguished here and
    // the unreadable one is reported (`restarted:true, reason:'cursor-unreadable'`).
    const cursorGiven = query.cursor !== undefined && query.cursor !== '';
    const unreadableCursor = cursorGiven && decoded === null;
    const sessionId = query.sessionId;
    return this.#exclusive(async () => {
      // The epoch is read **inside** the same transaction as the page: reading it
      // outside would leave a window where a rebuild commits between the epoch
      // check and the query, i.e. exactly the stale-cursor case §12.2 forbids.
      const epoch = await this.#searchEpoch();
      const staleCursor = decoded !== null && decoded.epoch !== epoch;
      const restarted = staleCursor || unreadableCursor;
      const first = restarted ? null : decoded;
      // Per-session page: if that session is being rebuilt, withhold it.
      if (sessionId !== undefined && (await this.#sessionBuilding(host, sessionId))) {
        return this.#annotate(
          host,
          { status: 'ok', items: [], shortfall: true, reason: 'building' },
          true,
        );
      }

      // §12.4: a page window can be eaten by rows that cannot be rendered
      // (orphans, slot violations, a vanished part). Read the FTS hit list on
      // its own — joining `search_docs` here would silently hide orphans and
      // turn "the page was eaten" into a bare empty page (C14).
      const maxScan = limit * 3;
      const items: SearchHit[] = [];
      let cursor = first === null ? null : { score: first.score, rowid: first.rowid };
      let scanned = 0;
      let exhausted = false;
      let orphaned = 0;
      let slotsDropped = 0;
      let foreignSession = 0;
      let last: { score: number; rowid: number } | null = null;
      let pageShortfall = false;

      while (items.length < limit && scanned < maxScan) {
        const fetch = Math.min(limit, maxScan - scanned);
        const rows = cursor
          ? await this.#exec.all<{ fts_rowid: unknown; score: unknown }>(
              'SELECT fts_rowid, score FROM (' +
                'SELECT parts_fts.rowid AS fts_rowid, bm25(parts_fts) AS score FROM parts_fts ' +
                'WHERE parts_fts MATCH ? AND parts_fts.rowid >= ? AND parts_fts.rowid < ?' +
                ') WHERE score > ? OR (score = ? AND fts_rowid > ?) ' +
                'ORDER BY score, fts_rowid LIMIT ?',
              [match, lo, hi, cursor.score, cursor.score, cursor.rowid, fetch],
            )
          : await this.#exec.all<{ fts_rowid: unknown; score: unknown }>(
              'SELECT parts_fts.rowid AS fts_rowid, bm25(parts_fts) AS score ' +
                'FROM parts_fts WHERE parts_fts MATCH ? AND parts_fts.rowid >= ? AND parts_fts.rowid < ? ' +
                'ORDER BY score, parts_fts.rowid LIMIT ?',
              [match, lo, hi, fetch],
            );
        if (rows.length === 0) {
          exhausted = true;
          break;
        }
        scanned += rows.length;
        const rowids = rows
          .map((row) => Number(row.fts_rowid))
          .filter((n) => Number.isSafeInteger(n));
        const docs = await this.#searchDocs(rowids);
        // Second verification (§7.4): the ledger's slot must equal the query's.
        // A mismatch means the rowid and `search_docs.host_slot` were not computed
        // from the same `slot` (D12); drop the row and count it.
        const mismatch = docs.filter((doc) => doc.host_slot !== slot).length;
        this.#searchCounters.slot_violation_total += mismatch;
        slotsDropped += mismatch;
        const partRows = await this.#partsByStorageKey(
          docs.filter((doc) => doc.host_slot === slot).map((doc) => doc.storage_key),
        );
        const byKey = new Map(partRows.map((part) => [String(part.storage_key), part]));
        const byRowid = new Map(docs.map((doc) => [doc.fts_rowid, doc]));
        for (const row of rows) {
          const rowid = Number(row.fts_rowid);
          const doc = byRowid.get(rowid);
          const part = doc ? byKey.get(doc.storage_key) : undefined;
          // A rowid with no ledger row, or a ledger row whose part is gone, is
          // an orphan: the page window was eaten (§10.4). Count it and keep
          // paging; do not render a fake hit.
          if (!part) {
            orphaned += 1;
            continue;
          }
          const hitSession = String(part.session_id ?? doc?.session_id ?? '');
          // `sessionId` scopes the query, so another session's row is not a
          // shortfall and not an orphan — it is simply not in scope.
          if (sessionId !== undefined && hitSession !== sessionId) {
            foreignSession += 1;
            continue;
          }
          items.push({
            host,
            sessionId: hitSession,
            messageId: String(part.message_id ?? ''),
            partId: String(part.id ?? ''),
            score: Number(row.score),
            ...(typeof part.text === 'string' ? { snippet: snippetOf(part.text, text) } : {}),
          });
          if (items.length >= limit) break;
        }
        const lastRow = rows[rows.length - 1];
        last = { score: Number(lastRow.score), rowid: Number(lastRow.fts_rowid) };
        if (rows.length < fetch) {
          exhausted = true;
          break;
        }
        cursor = last;
      }

      // The loop can also stop because the 3×limit window ran out while rows
      // were being skipped: that page is short for a *stated* reason, so it is a
      // shortfall too — the caller must not read it as "results ended".
      const windowTruncated = !exhausted && items.length < limit;
      // `shortfall` is contractual (P1-4): it is the difference between "this
      // page was eaten" and "there is no such text" (C6). Only rows actually
      // dropped make a page short; an ordinary end-of-results page does not.
      if (items.length < limit && (orphaned > 0 || slotsDropped > 0 || windowTruncated)) {
        pageShortfall = true;
        this.#searchCounters.page_shortfall_total += 1;
      }
      // A cross-session page over a host with a `building` session is partial by
      // construction (that session's rows are being rewritten); say so.
      if (!pageShortfall && (await this.#hostHasBuilding(host))) {
        pageShortfall = true;
      }
      const next =
        !exhausted && items.length === limit && last
          ? encodeSearchCursor(epoch, last.score, last.rowid)
          : undefined;
      const reason = unreadableCursor
        ? 'cursor-unreadable'
        : staleCursor
          ? 'index_changed'
          : items.length === 0 && orphaned > 0
            ? 'all-hits-orphaned'
            : foreignSession > 0 && orphaned === 0 && slotsDropped === 0
              ? 'session-window-exhausted'
              : 'building-or-orphan';
      return this.#annotate(
        host,
        {
          status: 'ok',
          items,
          ...(pageShortfall ? { shortfall: true, reason } : {}),
          ...(next === undefined ? {} : { cursor: next }),
          ...(restarted ? { restarted: true, reason } : {}),
        },
        true,
      );
    }, false);
  }

  /**
   * Decorate one `ok` page with the two per-host facts the UI must never have to
   * infer (§12.4 — the three axes are independent):
   *
   *   - `historyComplete` (C16) on **every** `ok` result;
   *   - the build progress (`partial` / `indexedRows` / `totalRows` / `percent`,
   *     C9) on the cross-session path only — a one-session `LIKE` is not the
   *     index, so "the index is 40 % built" would describe a different query.
   */
  async #annotate(
    host: HostId,
    page: Extract<SearchResult, { status: 'ok' }>,
    withProgress: boolean,
  ): Promise<SearchResult> {
    const historyComplete = await this.#historyComplete(host);
    if (!withProgress) return { ...page, historyComplete };
    const progress = await this.#indexProgress(host);
    return { ...page, historyComplete, ...progress };
  }

  /**
   * C16 / §13.6: `hosts.data_epoch == meta.data_epoch`. A host behind by even one
   * epoch has history that was never resynced, so *every* `ok` page it answers
   * must say `false` — "index complete" (`partial:false`) does not imply
   * "history complete", and the two must never be collapsed into one field.
   *
   * A missing `meta.data_epoch` (a fresh v4 database) is 0, matching the
   * registry's `DEFAULT 0`: a brand-new host is complete until something bumps
   * the global epoch (migration / wipe).
   */
  async #historyComplete(host: HostId): Promise<boolean> {
    const row = await this.#exec.get<{ stale: unknown }>(
      'SELECT 1 AS stale FROM hosts, meta ' +
        'WHERE hosts.host_id = ? AND meta.key = ? ' +
        'AND coalesce(hosts.data_epoch, 0) < meta.value LIMIT 1',
      [String(host), DATA_EPOCH_META_KEY],
    );
    return row === undefined;
  }

  /**
   * C9 / §9.6: how much of this host's index exists. `partial:false` is only
   * claimed when every session is `indexed` — and in that state the ledger *is*
   * the row count, so a steady-state query pays one `count(*)` instead of
   * scanning `parts` (the first-build path, which must report real numbers, pays
   * two).
   */
  async #indexProgress(host: HostId): Promise<{
    partial: boolean;
    indexedRows: number;
    totalRows: number;
    percent: number;
  }> {
    const hostId = String(host);
    const indexedRows = Number(
      (await this.#exec.get('SELECT count(*) AS n FROM search_docs WHERE host_id = ?', [hostId]))
        ?.n ?? 0,
    );
    const unfinished = await this.#exec.get(
      "SELECT 1 AS one FROM search_sessions WHERE host_id = ? AND status <> 'indexed' LIMIT 1",
      [hostId],
    );
    if (unfinished === undefined) {
      // Steady state: one count is enough. The one exception is "no ledger row
      // at all", which is either a host with no text (complete) or a host whose
      // text was never indexed (partial) — the existence probe tells them apart
      // and costs an index seek, not a scan.
      const hasText =
        indexedRows > 0
          ? undefined
          : await this.#exec.get(
              "SELECT 1 AS one FROM parts WHERE host_id = ? AND text IS NOT NULL AND text <> '' LIMIT 1",
              [hostId],
            );
      if (hasText === undefined) {
        return { partial: false, indexedRows, totalRows: indexedRows, percent: 100 };
      }
    }
    const totalRows = Number(
      (
        await this.#exec.get(
          "SELECT count(*) AS n FROM parts WHERE host_id = ? AND text IS NOT NULL AND text <> ''",
          [hostId],
        )
      )?.n ?? 0,
    );
    const partial = indexedRows < totalRows;
    const percent =
      totalRows === 0 ? (partial ? 0 : 100) : clampPercent(Math.round((indexedRows * 100) / totalRows));
    return { partial, indexedRows, totalRows, percent };
  }

  /** `meta.search_epoch`, the bm25 comparability epoch (§12.2); absent ⇒ 0. */
  async #searchEpoch(): Promise<number> {
    const row = await this.#exec.get<{ value: unknown }>(
      'SELECT value FROM meta WHERE key = ?',
      [SEARCH_EPOCH_META_KEY],
    );
    const value = asInteger(row?.value);
    return value === null ? 0 : value;
  }

  /**
   * §8.3 / §11: mark **one** session as needing an index — the `onDemand`
   * trigger. It does not touch the text and does not count as a write (§8.3
   * table), so it inserts the ledger row as `requested` and hands the id to the
   * indexer. A `full` scope is a no-op ("everything is indexed anyway", §13.1).
   *
   * Over budget (**T651**) the session is marked `over_budget` instead of being
   * silently indexed past the ceiling: it is not built, and the query side
   * serves it with a substring scan. Search stays usable — it never turns into
   * `unsupported` just because the ceiling was reached.
   */
  async #requestIndex(host: HostId, sessionId: string): Promise<void> {
    this.#assertOpen();
    if (this.#capability !== 'fts5') return;
    if (this.#searchScope === 'full') return;
    const over = await this.#onDemandOverBudget();
    if (over !== null) {
      await this.#markOverBudget(host, sessionId, over);
      return;
    }
    await this.#exclusive(async () => {
      await this.#exec.run(
        'INSERT INTO search_sessions (host_id, session_id, status) VALUES (?, ?, ?) ' +
          "ON CONFLICT(host_id, session_id) DO UPDATE SET status = 'requested' " +
          "WHERE search_sessions.status IN ('pending', 'evicted', 'error', 'over_budget')",
        [String(host), sessionId, 'requested'],
      );
    }, false);
    this.#indexer?.notify(host, [sessionId]);
  }

  /** Record "this session will not be indexed" — the scan path owns it now. */
  async #markOverBudget(host: HostId, sessionId: string, reason: string): Promise<void> {
    await this.#exclusive(async () => {
      await this.#exec.run(
        'INSERT INTO search_sessions (host_id, session_id, status, last_error) VALUES (?, ?, ?, ?) ' +
          "ON CONFLICT(host_id, session_id) DO UPDATE SET status = 'over_budget', last_error = excluded.last_error",
        [String(host), sessionId, 'over_budget', reason],
      );
    }, false);
  }

  /**
   * §11 ③: the `onDemand` hard budget. `null` when the scope is not `onDemand`
   * or the estimate is inside it; otherwise a reason string the UI renders.
   *
   * The byte count comes from `indexFootprint` (injectable). Without one, the
   * upper bound `(page_count - freelist_count) * page_size` is the honest
   * number a storage can produce on its own — `parts_fts` shares the file, so
   * this never *under*-counts the index. A true per-index measurement needs the
   * wasm/OPFS executor (out of this slice; see the report).
   */
  async #onDemandOverBudget(): Promise<string | null> {
    if (this.#searchScope !== 'onDemand') return null;
    let bytes: number;
    try {
      bytes = this.#indexFootprint ? await this.#indexFootprint() : await this.#fileBytes();
    } catch {
      // A failed measurement must not disable search: "cannot measure" is not
      // "over budget".
      return null;
    }
    if (!Number.isFinite(bytes) || bytes <= this.#onDemandBudgetBytes) return null;
    return `on-demand-budget-exceeded:${Math.floor(bytes)}>${this.#onDemandBudgetBytes}`;
  }

  /** `(page_count - freelist_count) * page_size` — the file's live bytes. */
  async #fileBytes(): Promise<number> {
    const pages = Number((await this.#exec.get('PRAGMA page_count'))?.page_count ?? 0);
    const free = Number((await this.#exec.get('PRAGMA freelist_count'))?.freelist_count ?? 0);
    const size = Number((await this.#exec.get('PRAGMA page_size'))?.page_size ?? 0);
    return Math.max(0, pages - free) * size;
  }

  /** `search_docs` rows for a page of rowids (§7.4 "回查"). */
  async #searchDocs(rowids: readonly number[]): Promise<
    Array<{ fts_rowid: number; host_slot: number; storage_key: string; session_id: string }>
  > {
    if (rowids.length === 0) return [];
    const holes = rowids.map(() => '?').join(', ');
    const rows = await this.#exec.all<{
      fts_rowid: unknown;
      host_slot: unknown;
      storage_key: unknown;
      session_id: unknown;
    }>(
      'SELECT fts_rowid, host_slot, storage_key, session_id FROM search_docs ' +
        `WHERE fts_rowid IN (${holes})`,
      rowids,
    );
    return rows.map((row) => ({
      fts_rowid: Number(row.fts_rowid),
      host_slot: Number(row.host_slot),
      storage_key: String(row.storage_key),
      session_id: String(row.session_id),
    }));
  }

  /** The `parts` rows behind a page of `storage_key`s, keyed by the same. */
  async #partsByStorageKey(keys: readonly string[]): Promise<Doc[]> {
    const out: Doc[] = [];
    for (let at = 0; at < keys.length; at += DIRTY_SESSIONS_PER_STATEMENT) {
      const chunk = keys.slice(at, at + DIRTY_SESSIONS_PER_STATEMENT);
      if (chunk.length === 0) continue;
      const rows = await this.#exec.all<Doc>(
        `SELECT * FROM parts WHERE storage_key IN (${chunk.map(() => '?').join(', ')})`,
        chunk,
      );
      for (const row of rows) out.push(hydratePart(row));
    }
    return out;
  }

  async #sessionBuilding(host: HostId, sessionId: string): Promise<boolean> {
    const row = await this.#exec.get<{ n: unknown }>(
      "SELECT 1 AS n FROM search_sessions WHERE host_id = ? AND session_id = ? AND status = 'building'",
      [String(host), sessionId],
    );
    return row !== undefined;
  }

  async #hostHasBuilding(host: HostId): Promise<boolean> {
    const row = await this.#exec.get<{ n: unknown }>(
      "SELECT 1 AS n FROM search_sessions WHERE host_id = ? AND status = 'building' LIMIT 1",
      [String(host)],
    );
    return row !== undefined;
  }

  /** One hit from a full `parts` document (the `LIKE` path). */
  #hitFromPart(host: HostId, doc: Doc): SearchHit {
    return {
      host,
      sessionId: String(doc.session_id ?? ''),
      messageId: String(doc.message_id ?? ''),
      partId: String(doc.id ?? ''),
      ...(typeof doc.text === 'string' ? { snippet: doc.text.slice(0, 160) } : {}),
    };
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

  /**
   * P0 local-DB startup — the newest `limit` messages of one session and their
   * parts without materialising the whole session.
   *
   * Messages are read newest-first through `messages_host_session_created`
   * (the index already covers `(host_id, session_id, created_at, id)`) in
   * bounded `LIMIT` statements; a keyset cursor only moves when a batch was
   * entirely tombstones (rare, `message.deleted` is not emitted today). Parts
   * are one statement per 400 message ids, pinned to `parts_host_session` so
   * the session range bounds the scan and only the page's parts are hydrated.
   *
   * `has_more` is exact: the message read asks for `limit + 1` live rows.
   */
  async #sessionPage(
    host: HostId,
    sessionId: string,
    options?: SessionPageQuery,
  ): Promise<SessionPageResult> {
    this.#assertOpen();
    const limit = sessionPageLimit(options?.limit);
    const live: Doc[] = [];
    let hasMore = false;
    let cursor: { createdAt: string | null; id: string } | null = null;
    for (;;) {
      const fetchSize = Math.max(limit + 1 - live.length, 1);
      const clauses = ['host_id = ?', 'session_id = ?'];
      const params: SqlValue[] = [String(host), sessionId];
      if (cursor) {
        if (cursor.createdAt === null) {
          clauses.push('(created_at IS NULL AND id < ?)');
          params.push(cursor.id);
        } else {
          clauses.push('(created_at IS NULL OR created_at < ? OR (created_at = ? AND id < ?))');
          params.push(cursor.createdAt, cursor.createdAt, cursor.id);
        }
      }
      params.push(fetchSize);
      const rows = await this.#exec.all<Doc>(
        `SELECT doc, created_at, id FROM messages WHERE ${clauses.join(' AND ')} ` +
          'ORDER BY created_at DESC, id DESC LIMIT ?',
        params,
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        const doc = parseDoc(row.doc);
        if (isTombstone(doc)) continue;
        if (live.length >= limit) {
          hasMore = true;
          break;
        }
        live.push(doc);
      }
      if (hasMore) break;
      if (rows.length < fetchSize) break;
      const last = rows[rows.length - 1];
      const createdAt =
        last.created_at === null || last.created_at === undefined
          ? null
          : String(last.created_at);
      const id = last.id === null || last.id === undefined ? '' : String(last.id);
      if (cursor && cursor.createdAt === createdAt && cursor.id === id) break;
      cursor = { createdAt, id };
    }

    const messages = sortMessages(live);
    const messageIds = [
      ...new Set(
        messages
          .map((row) => (typeof row.id === 'string' ? row.id : ''))
          .filter((id) => id.length > 0),
      ),
    ];
    const parts: Doc[] = [];
    for (let at = 0; at < messageIds.length; at += SESSION_PAGE_ID_CHUNK) {
      const chunk = messageIds.slice(at, at + SESSION_PAGE_ID_CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = await this.#exec.all<Doc>(
        `SELECT ${PART_READ_COLUMNS} FROM parts INDEXED BY ${PARTS_SESSION_INDEX} ` +
          `WHERE host_id = ? AND session_id = ? AND message_id IN (${placeholders}) ` +
          'ORDER BY message_id, part_seq IS NULL, part_seq, id',
        [String(host), sessionId, ...chunk],
      );
      for (const row of rows) {
        const doc = hydratePart(row);
        if (!isTombstone(doc)) parts.push(doc);
      }
    }
    return { messages, parts: sortParts(parts), has_more: hasMore };
  }

  /**
   * P0 local-DB startup — per-session body aggregate in SQL (`GROUP BY` +
   * `SUM(length(CAST(... AS BLOB)))`), used by `LocalWebLayer.syncStats()` and
   * the eviction planner instead of serialising every row in JS.
   *
   * Tombstones are filtered with `json_extract(doc, '$.deleted')` (both
   * `messages` and `parts` keep `deleted` in `doc` — it is not a derived
   * column). The byte unit is the stored UTF-8 size of the document plus the
   * materialised part columns; non-SQL stores keep the JS `utf8Bytes` fallback.
   */
  async #bodyStats(host: HostId): Promise<SessionBodyAggregate[]> {
    this.#assertOpen();
    const hostId = String(host);
    const messageRows = await this.#exec.all<Doc>(
      `SELECT session_id,
              COUNT(*) AS n,
              COALESCE(SUM(length(CAST(doc AS BLOB))), 0) AS bytes,
              MAX(MAX(COALESCE(created_at, ''),
                      COALESCE(CAST(json_extract(doc, '$.updated_at') AS TEXT), ''))) AS newest_at
         FROM messages
        WHERE host_id = ? AND session_id IS NOT NULL
          AND COALESCE(json_extract(doc, '$.deleted'), 0) != 1
        GROUP BY session_id`,
      [hostId],
    );
    const partRows = await this.#exec.all<Doc>(
      `SELECT session_id,
              COUNT(*) AS n,
              COALESCE(SUM(
                length(CAST(doc AS BLOB))
                + COALESCE(length(CAST(id AS BLOB)), 0)
                + COALESCE(length(CAST(text AS BLOB)), 0)
                + COALESCE(length(CAST(state AS BLOB)), 0)
                + COALESCE(length(CAST(tool AS BLOB)), 0)
                + COALESCE(length(CAST(alias_ids AS BLOB)), 0)
              ), 0) AS bytes,
              MAX(MAX(COALESCE(CAST(json_extract(doc, '$.created_at') AS TEXT), ''),
                      COALESCE(CAST(json_extract(doc, '$.updated_at') AS TEXT), ''))) AS newest_at
         FROM parts
        WHERE host_id = ? AND session_id IS NOT NULL
          AND COALESCE(json_extract(doc, '$.deleted'), 0) != 1
        GROUP BY session_id`,
      [hostId],
    );

    const bySession = new Map<string, SessionBodyAggregate>();
    const merge = (row: Doc, kind: 'messages' | 'parts'): void => {
      const sessionId = typeof row.session_id === 'string' ? row.session_id : '';
      if (!sessionId) return;
      const current =
        bySession.get(sessionId) ??
        { session_id: sessionId, messages: 0, parts: 0, bytes: 0, newest_at: null };
      const count = Number(row.n ?? 0);
      if (kind === 'messages') current.messages += count;
      else current.parts += count;
      current.bytes += Number(row.bytes ?? 0);
      const newest = typeof row.newest_at === 'string' && row.newest_at ? row.newest_at : null;
      if (newest !== null && (current.newest_at === null || newest > current.newest_at)) {
        current.newest_at = newest;
      }
      bySession.set(sessionId, current);
    };
    for (const row of messageRows) merge(row, 'messages');
    for (const row of partRows) merge(row, 'parts');
    return [...bySession.values()];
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
  async #exclusive<T>(run: () => T | Promise<T>, countsAsWrite = true): Promise<T> {
    if (countsAsWrite) this.#writeDepth += 1;
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await atomically(this.#exec, async () => run());
    } finally {
      release();
      if (countsAsWrite) this.#writeDepth -= 1;
    }
  }

  #assertOpen(): void {
    if (!this.#open) throw new Error('SqliteStorage: storage is closed');
    if (!this.#scope) throw new Error('SqliteStorage: open(scope) was not called');
  }
}

/* ------------------------------------------------------------------ helpers */

/** A fresh per-store counter map for the deletion gauges (T624 §5). */
function zeroPurgeCounts(): Record<PurgeStore, number> {
  return {
    parts: 0,
    messages: 0,
    favorites: 0,
    turns: 0,
    queue_items: 0,
    drafts: 0,
    read_cursors: 0,
    scroll_anchors: 0,
  };
}

/**
 * T627 strict-mode switch. Read through `globalThis` so this module stays free
 * of Node typings (`tsconfig` has `types: []`), and so a browser/Hermes build
 * simply sees `undefined` rather than a `ReferenceError`.
 */
function strictWriteFromEnv(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.NINI_STRICT_WRITE === '1';
}

/**
 * A stable tag for *why* `JSON.stringify` threw, for the query/diagnostics line.
 * We no longer walk the document ourselves (T627 perf): the thrown `TypeError`
 * already says it, and a stable `bigint` / `circular` tag is all the sample needs.
 * Anything unrecognized is `unserializable` — the batch is parked either way.
 */
function serializationReason(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/circular/i.test(message)) return 'circular';
  if (/bigint/i.test(message)) return 'bigint';
  return 'unserializable';
}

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
function jsonOrNull(value: unknown): string | null {  if (value === undefined || value === null || value === '') return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function parseDoc(value: unknown): Doc {
  return JSON.parse(String(value)) as Doc;
}

/** Validate the optional page limit the same way `QuerySpec.limit` is checked. */
function sessionPageLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_SESSION_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error('SessionPageQuery.limit must be a non-negative integer');
  }
  return limit;
}

/** `parts` keeps its key + merge fields in columns, not in `doc`. */
function withoutPartColumnFields(doc: Doc): Doc {
  const copy = { ...doc };
  for (const field of PART_COLUMN_FIELDS) delete copy[field];
  return copy;
}

/**
 * `hex(identity_key)` → the key a JS caller can compare with.
 *
 * Exactly two sites need an identity as a **JS string** — the semantic probe and
 * `#accountIdentities` — and the column itself is the one thing `node:sqlite`
 * gets wrong: the key's separator is NUL, and the binding truncates a TEXT value
 * at the first NUL on the way back into JS (measured on node 22.x; the stored
 * bytes, `WHERE identity_key = ?` and the UNIQUE index are all correct). So those two
 * queries select `hex(...)` and decode here. Everywhere else the column stays
 * untouched — there, SQL is the side that compares, and it compares correctly.
 *
 * `TextDecoder` is the primary path. Hermes has none, and this file also runs on
 * Hermes through `expo-sqlite`, so the fallback is `decodeURIComponent` over a
 * `%XX` sequence: plain ECMAScript, and it decodes UTF-8 exactly like
 * `TextDecoder` (a `file` identity may carry a non-ASCII `state.path`). No
 * `Buffer` (browser/RN), no `atob`/`btoa` (this is bytes, not base64).
 *
 * `null`/empty in → `null` out: `hex(NULL)` is NULL, i.e. the row has no
 * identity, which is not the empty string.
 */
const IDENTITY_HEX_DECODER = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

function decodeIdentityHex(hex: unknown): string | null {
  if (typeof hex !== 'string' || hex.length === 0) return null;
  const bytes = new Uint8Array(hex.length >> 1);
  for (let at = 0; at < bytes.length; at += 1) {
    bytes[at] = Number.parseInt(hex.slice(at * 2, at * 2 + 2), 16);
  }
  if (IDENTITY_HEX_DECODER !== null) return IDENTITY_HEX_DECODER.decode(bytes);
  let escaped = '';
  for (const byte of bytes) escaped += `%${byte.toString(16).padStart(2, '0')}`;
  try {
    return decodeURIComponent(escaped);
  } catch {
    return null;
  }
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
  if (row.text !== null && row.text !== undefined) doc.text = row.text;
  if (row.state !== null && row.state !== undefined) doc.state = JSON.parse(String(row.state));
  if (row.tool !== null && row.tool !== undefined) doc.tool = JSON.parse(String(row.tool));
  if (typeof row.alias_ids === 'string' && row.alias_ids !== '') {
    doc.alias_ids = row.alias_ids.split('\n').filter((id) => id !== '');
  }
  // `identity_key` is **recomputed, never read back**. Its separator is NUL and
  // the `node:sqlite` binding truncates a TEXT value at the first NUL when it
  // turns it back into a JS string (measured on node 22.x — the stored bytes, a
  // `WHERE identity_key = ?` and the UNIQUE index are all correct). Reading
  // `row.identity_key` handed every row of a host the same `h:<host>` prefix,
  // which made `scan`/`get` return a corrupted document and made
  // `#accountIdentities` see "no holder" for a key it had just written.
  //
  // It must run **after** `text` / `state` / `tool`: a `tool` key is
  // `c:<call_id>` and a `file` key falls back to `state.path` / `state.name`, so
  // the identity belongs to the *merged* document, not to `doc`. `null` writes
  // nothing — the sparse rule (the field is absent, never `''`).
  const identity =
    typeof doc.host_id === 'string' ? partIdentityKey(doc.host_id as HostId, doc) : null;
  if (identity !== null) doc.identity_key = identity;
  return doc;
}

/** Re-exported so a caller can assert the version it is talking to. */
export { SQLITE_SCHEMA_VERSION };

/* ----------------------------------------------------------- search helpers */

/**
 * One semantic hit, before RRF turns it into a `SearchHit`.
 *
 * `key` is the part's physical `storage_key` — the fusion key — so a document
 * found by both retrievers collides on exactly one identity and `match` can be
 * `'both'` (a part id alone would do it too, but the keyword side's key is the
 * same string, so nothing has to be re-derived).
 */
interface SemanticPartHit {
  key: string;
  sessionId: string;
  messageId: string;
  partId: string;
  snippet?: string;
}

/**
 * What one two-level recall pass did — the numbers the caller needs to tell
 * "nothing was similar" apart from "nothing could be compared".
 *
 * `ranked === 0 && dimSkipped > 0` is the one combination that is a
 * **degradation**: vectors exist, none of them is in this query's vector space,
 * so the page is keywords only and must say `dim-mismatch` rather than look like
 * a normal hybrid miss (§14.13 #4 / the card's round-3 follow-up).
 */
interface SemanticRecall {
  hits: SemanticPartHit[];
  /** The recall stopped at a bound (Top-K sessions or the page depth). */
  truncated: boolean;
  /** Candidates that actually entered the ranking (dim + norm + finite). */
  ranked: number;
  /** Candidates dropped because their dimension is not the query's. */
  dimSkipped: number;
  /** Vector rows read (session + part) — the work, for diagnostics. */
  scanned: number;
}

const emptyRecall = (): SemanticRecall => ({
  hits: [],
  truncated: false,
  ranked: 0,
  dimSkipped: 0,
  scanned: 0,
});

/* ------------------------------------------------ semantic backfill helpers */

/** One host's contiguous slice of a backfill page (T625 round 4). */
interface BackfillGroup {
  host: HostId;
  rows: Array<{ storageKey: string; sessionId: string; text: string }>;
  /** The largest `parts.rowid` in the group — where the cursor may advance to. */
  maxRid: number;
}

/**
 * Split a page into per-host groups **in rowid order**.
 *
 * `storage_key` is `<host>:<raw>`, but the host is read from `parts.host_id`
 * rather than parsed back out of the key: a host id is opaque, and splitting a
 * string on `:` is exactly the kind of assumption the key format is allowed to
 * change. Grouping matters because the session mean is `(host_id, session_id,
 * model)`; one provider call may cover several hosts, one mean write may not.
 */
function groupBackfillPage(
  page: ReadonlyArray<{
    rid: unknown;
    host_id: unknown;
    storage_key: unknown;
    session_id: unknown;
    text: unknown;
  }>,
): BackfillGroup[] {
  const groups: BackfillGroup[] = [];
  let current: BackfillGroup | null = null;
  for (const row of page) {
    const rid = Number(row.rid);
    const host = String(row.host_id);
    const text = typeof row.text === 'string' ? row.text : '';
    if (text === '') continue;
    if (current === null || current.host !== host) {
      current = { host: host as HostId, rows: [], maxRid: Number.isFinite(rid) ? rid : 0 };
      groups.push(current);
    }
    current.rows.push({
      storageKey: String(row.storage_key),
      sessionId: String(row.session_id ?? ''),
      text,
    });
    if (Number.isFinite(rid) && rid > current.maxRid) current.maxRid = rid;
  }
  return groups;
}

/** A `parts` row's `session_id`, or `null` for the (invalid) key-only row. */
function sessionIdOf(row: { session_id: unknown }): string | null {
  return typeof row.session_id === 'string' ? row.session_id : null;
}

/** `maxBatches` as a positive integer; a bad value falls back to one batch. */
function normalizeBatchCount(value: number | undefined): number {
  const n = value === undefined ? SEMANTIC_BACKFILL.batchesPerTick : Math.floor(value);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(n, 10_000);
}

/** `decodeVector` that answers `null` for a malformed BLOB instead of throwing. */
function decodeVectorOrNull(value: unknown): Float32Array | null {
  try {
    return decodeVector(value);
  } catch {
    return null;
  }
}

/** A `REAL` column as a finite number; anything else is `0` (an empty vector). */
function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** `limit` inside `[1, 200]`; a bad value is a caller bug, not a crash. */
function clampLimit(value: number | undefined): number {
  if (value === undefined) return SEARCH_DEFAULT_LIMIT;
  const n = Math.floor(value);
  if (!Number.isFinite(n) || n <= 0) return SEARCH_DEFAULT_LIMIT;
  return Math.min(n, 200);
}

/** A percentage as an integer inside `[0, 100]` (C9). */
function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/** A column that is an integer, or `null` (`NULL` = "never assigned"). */
function asInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return null;
}

/**
 * `hosts.doc.indexable`: `false` only when D12 explicitly wrote it. Anything
 * else (missing document, older row without the field) means "indexable" —
 * a host is only stopped by a positive verdict, never by an absent flag.
 */
function hostIndexable(doc: unknown): boolean | undefined {
  if (typeof doc !== 'string') return undefined;
  try {
    const parsed = JSON.parse(doc) as { indexable?: unknown };
    return typeof parsed.indexable === 'boolean' ? parsed.indexable : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One FTS5 `MATCH` expression from a normalized query.
 *
 * FTS5 has no substring operator; the **trigram tokenizer** turns a quoted
 * phrase into trigrams, so `"登录流"` is a substring search (§4). The query is
 * therefore always handed over as a quoted phrase, with each token quoted
 * separately for the implicit-AND case and the trailing `*` of a prefix query
 * dropped (a prefix star cannot live inside a phrase, and the trigram index
 * already matches the prefix as a substring).
 */
function ftsMatchExpression(text: string): string {
  const quote = (piece: string): string => `"${piece.replaceAll('"', '""')}"`;
  const trimmed = text.endsWith('*') ? text.slice(0, -1).trim() : text;
  const tokens = trimmed.split(' ').filter((token) => token !== '');
  if (tokens.length === 0) return '""';
  return tokens.map(quote).join(' ');
}

/** `%`, `_` and `\` are literal in a `LIKE … ESCAPE '\'` pattern. */
function escapeLike(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/** A short excerpt centred on the first occurrence, capped at 160 chars. */
function snippetOf(text: string, needle: string): string {
  if (text.length <= 160) return text;
  const at = needle === '' ? -1 : text.indexOf(needle);
  const start = at <= 0 ? 0 : Math.max(0, at - 40);
  return text.slice(start, start + 160);
}

/**
 * A page cursor: the last row's `{epoch, score, rowid}`, prefixed so it stays
 * opaque to the UI (§12.1) and platform-free (no `Buffer`, no `btoa` — this file
 * runs on Node, Hermes and the browser). An unparsable cursor is ignored (the
 * page restarts) rather than thrown: a cursor outlives a rebuild, and a stale one
 * must not break search.
 *
 * `epoch` is `meta.search_epoch` (§12.2): bm25 is computed over the whole index,
 * so a rebuild invalidates the ranking a cursor points into. A page-2 query with
 * an old epoch must **restart**, not continue — continuing silently drops or
 * repeats rows, which is the one error a paging test cannot see.
 */
function encodeSearchCursor(epoch: number, score: number, rowid: number): string {
  // `encodeURIComponent(JSON.stringify(...))`, not `.`-joined: bm25 returns a
  // *float* (`-1.4e-6`), so a dot-separated cursor split into more parts than the
  // codec expected and every second page silently restarted from page 1 — the
  // defect C8 caught the moment the contract paginated a real index.
  return `v2.${encodeURIComponent(JSON.stringify([epoch, score, rowid]))}`;
}

/**
 * `null` = no cursor. A cursor written in an older format (`v1.<score>.<rowid>`,
 * before the epoch existed) is dropped rather than trusted: cursors live for one
 * UI paging session, so "unparsable ⇒ restart the page" is the safe answer, and
 * a pre-epoch cursor cannot be checked against the epoch rule anyway.
 */
function decodeSearchCursor(
  cursor: string | undefined,
): { epoch: number | null; score: number; rowid: number } | null {
  if (cursor === undefined || cursor === '') return null;
  if (!cursor.startsWith('v2.')) return null;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor.slice('v2.'.length)));
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [epoch, score, rowid] = parsed;
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch)) return null;
    if (typeof score !== 'number' || !Number.isFinite(score)) return null;
    if (typeof rowid !== 'number' || !Number.isSafeInteger(rowid)) return null;
    return { epoch, score, rowid };
  } catch {
    return null;
  }
}

/**
 * The session-`LIKE` cursor: the last row's `(message_id, part_seq IS NULL,
 * part_seq, id)` — the exact tuple its `ORDER BY` sorts by, so page two is
 * "strictly after" it with no repeats (§12.1 keyset). JSON + `encodeURIComponent`
 * keeps it opaque and platform-free; an id with dots/newlines cannot corrupt it.
 */
function encodeSessionCursor(doc: Doc): string {
  const tuple = [
    String(doc.message_id ?? ''),
    asInteger(doc.part_seq) === null ? 1 : 0,
    asInteger(doc.part_seq) ?? -1,
    String(doc.id ?? ''),
  ];
  return `v1.${encodeURIComponent(JSON.stringify(tuple))}`;
}

function decodeSessionCursor(
  cursor: string | undefined,
): { messageId: string; seqIsNull: number; seq: number; id: string } | null {
  if (cursor === undefined || cursor === '') return null;
  const dot = cursor.indexOf('.');
  if (dot === -1 || cursor.slice(0, dot) !== 'v1') return null;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor.slice(dot + 1)));
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [messageId, seqIsNull, seq, id] = parsed;
    if (typeof messageId !== 'string' || typeof id !== 'string') return null;
    if (seqIsNull !== 0 && seqIsNull !== 1) return null;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) return null;
    return { messageId, seqIsNull, seq, id };
  } catch {
    return null;
  }
}

/**
 * A **hybrid** page cursor (T639): `{epoch, offset, limit, model, queryHash,
 * candidatesHash}`, prefixed `v3.` so it is opaque to the UI and can never be
 * mistaken for a keyword cursor (`v2.`/`v1.`).
 *
 * Design A: the cursor is an **offset** into a ranking the adapter recomputes on
 * every page, guarded by a hash of the exact two lists that produced it. The
 * size is therefore **independent of the candidate count** — `offset`/`limit`/
 * `epoch` are small integers, `model` is one string, and the two hashes are
 * fixed-width hex. RRF scores are **never** written: they are ranks of *this*
 * query and are not comparable across pages (§14.13 #5).
 */
function encodeHybridCursor(input: {
  epoch: number;
  offset: number;
  limit: number;
  model: string;
  queryHash: string;
  candidatesHash: string;
}): string {
  const tuple = [input.epoch, input.offset, input.limit, input.model, input.queryHash, input.candidatesHash];
  // `encodeURIComponent(JSON.stringify(...))` for the same reason the keyword
  // codec uses it: a model name or hash can carry characters a `.`-join or a raw
  // JSON string would let a value smuggle a delimiter through.
  return `v3.${encodeURIComponent(JSON.stringify(tuple))}`;
}

/** `null` = absent, a keyword cursor, or an unreadable `v3` payload. */
function decodeHybridCursor(cursor: string | undefined): {
  epoch: number;
  offset: number;
  limit: number;
  model: string;
  queryHash: string;
  candidatesHash: string;
} | null {
  if (cursor === undefined || cursor === '') return null;
  if (!cursor.startsWith('v3.')) return null;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor.slice('v3.'.length)));
    if (!Array.isArray(parsed) || parsed.length !== 6) return null;
    const [epoch, offset, limit, model, queryHash, candidatesHash] = parsed;
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch)) return null;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return null;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) return null;
    if (typeof model !== 'string') return null;
    if (typeof queryHash !== 'string' || typeof candidatesHash !== 'string') return null;
    return { epoch, offset, limit, model, queryHash, candidatesHash };
  } catch {
    return null;
  }
}

/**
 * FNV-1a, 32-bit, in the integer domain — the same value on Node, Hermes and the
 * browser (no `BigInt`, no `crypto`, no locale). Two different seeds side by side
 * give a 64-bit-ish digest, which is far more than enough to catch "the candidate
 * lists changed between pages"; a collision would only ever cause a stale page,
 * never a wrong one, and the probability is astronomically below a network
 * glitch.
 */
function fnv1a(text: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 16 hex chars (two 32-bit FNV-1a accumulators), fixed length. */
function hexDigest(text: string): string {
  const low = fnv1a(text, 0x811c9dc5);
  const high = fnv1a(text, 0x9e3779b9);
  return low.toString(16).padStart(8, '0') + high.toString(16).padStart(8, '0');
}

/**
 * The query a hybrid cursor is bound to: the normalized text, the session scope
 * and the model. A cursor handed to *another* query cannot index into this
 * ranking, so it is refused (restart) rather than misapplied. `page limit` is
 * deliberately **not** part of it — the offset is absolute, so a caller may grow
 * or shrink its page size mid-scroll.
 */
function hashQueryInput(text: string, sessionId: string | undefined, model: string): string {
  return hexDigest(`q\u0000${text}\u0000${sessionId ?? ''}\u0000${model}`);
}

/**
 * The exact two lists that fed RRF — keyword keys in bm25 order, then semantic
 * keys in cosine order. This is the **one** fingerprint that covers every change
 * a hybrid ranking can see: a keyword rebuild, a vector backfill, a delete or a
 * merge that flips either list. `search_epoch` only speaks for the keyword side
 * (§12.2), so this hash is what closes the semantic gap the card names.
 */
function hashCandidateInputs(keywordKeys: readonly string[], semanticKeys: readonly string[]): string {
  return hexDigest(`k\u0000${keywordKeys.join('\u0001')}\u0002s\u0000${semanticKeys.join('\u0001')}`);
}

/** A message from anything that was thrown, safe to store/log. */
function errorMessage(error: unknown): string {
  try {
    if (error instanceof Error && error.message) return error.message;
    return String(error);
  } catch {
    return 'unknown error';
  }
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}
