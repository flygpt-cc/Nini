/**
 * The derived-asset indexer (infrastructure, SQLite only — driver-neutral).
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §7.3 (rowid allocation), §8 (write-behind), §9 (segmented rebuild / yielding /
 * pause), §15 (metrics), ADR-0052. Implementation lessons from T618.
 *
 * ## Why a "derived asset", not "the FTS indexer"
 *
 * Requirement §14.13 asks for an abstraction that survives the next asset. Every
 * searchable artefact is a *derived* thing: it is rebuildable from `parts`, it
 * has an extraction query, a batch budget, a watermark inside one rebuild, and a
 * reconciliation hook. So the shape is named once here:
 *
 *     { name, batchBytes, batchRows, extract, clear, write, reconcile? }
 *
 * `FTS_ASSET` is asset **#1**. A future embedding asset plugs into the same
 * interface (its `write` targets a different table, its `extract` may select
 * different columns) and the scheduler — debounce, backoff, yielding, pause,
 * crash recovery — is written once, against this interface, not against FTS.
 * The scheduler never sees a `parts_fts` statement; it only calls the asset.
 *
 * ## The scheduling rules, and where each one lives
 *
 *   - **≤1 rebuild per session at a time**: the queue is a `Map` keyed by
 *     `host\0session`, so a second write to the same session merges into the
 *     same entry and only bumps the debounce deadline.
 *   - **3 s debounce** (`#eligibleAt`): a session is not picked until
 *     `search_dirty.marked_at` is at least `debounceMs` old — "still being
 *     written" is read from the database, not tracked in JS, so a crash cannot
 *     lose it.
 *   - **30 s backoff**: a session rebuilt `hotThreshold` (3) times inside
 *     `hotWindowMs` (60 s) waits `backoffMs` (30 s) before the next rebuild
 *     (`search_hot_backoff_total`). Without it a streaming session is rebuilt
 *     every 3 s forever.
 *   - **Yield to the write queue** (`#depth() > 0` → sleep one macrotask): no
 *     segment starts while a write is queued, so a write waits at most the one
 *     segment that is already running. The indexer never *preempts* a segment.
 *   - **One transaction per segment**: each segment (extract + insert + rowid
 *     advance) runs inside the storage's `#exclusive` gate. A crash between two
 *     segments therefore leaves no half segment; the partial session is rebuilt
 *     from scratch on reopen (design §9.1 — the rowid number does not advance
 *     for a rolled-back segment).
 *   - **Pause is row-level, crash is session-level**: pausing keeps the
 *     in-process watermark (`#watermarks`) and `status='building'`, so resuming
 *     continues after the last committed `storage_key` instead of restarting.
 *     A crash cannot keep that in-memory watermark, so `open()` resets
 *     `building` → `pending` and the rebuild is idempotent (clear, then insert).
 *     Both are design §9.1/§9.6; this file states which is which rather than
 *     pretending they are the same.
 *   - **Idle means idle**: when the queue empties the timer is cleared and the
 *     loop exits. Nothing polls — there is no `setInterval` anywhere, so an idle
 *     indexer sends **zero** statements (asserted by the test).
 *
 * ## Rowid = slot * 2**40 + local, one producer
 *
 * `search_slots.next_local` is the local counter, advanced **in the same
 * transaction** as the FTS insert and the `search_docs` row (§7.3). The slot
 * half is read once per rebuild from `hosts.slot` and written into both
 * `search_docs.host_slot` and the rowid; if `search_slots.slot` ever disagrees,
 * the rebuild is abandoned (`search_slot_mismatch_total`) rather than writing a
 * row whose two halves disagree (D12).
 */

import type { HostId } from '../../domain/types';
import { normalizeSearchText } from '../../kernel/search-text';
import type { SqlExecutor, SqlValue } from './executor';
import { reconcileHost } from './search-reconcile';
import { backgroundTimeout, foregroundTimeout } from './unref-timer';

/* ---------------------------------------------------------------- constants */

/**
 * Local half of the rowid (§7.3). **Not** `2 ** 40` written as `1 << 40`: JS
 * `<<` is a 32-bit operation, which is exactly the E4 defect the design calls
 * out. `slot * LOCAL_BITS` is a float multiply that stays inside
 * `Number.MAX_SAFE_INTEGER` for `slot < 1024`.
 */
export const FTS_LOCAL_BITS = 2 ** 40;

/** One rebuild's segment budget — desktop (`S = 150 KB`, `r ≈ 96`, §9.2). */
export const DESKTOP_SEGMENT = { batchBytes: 150 * 1024, batchRows: 96 } as const;

/** Mobile budget (`S = 80 KB`, `r ≈ 48`, §9.2 — SQLCipher / weak CPU). */
export const MOBILE_SEGMENT = { batchBytes: 80 * 1024, batchRows: 48 } as const;

/** The scheduler's time constants (§9.5). Injectable so tests do not sleep. */
export const SEARCH_INDEX_DEFAULTS = {
  /** §9.5: a dirty session is rebuilt once it has been quiet this long. */
  debounceMs: 3_000,
  /** §9.5: 60 s window for "hot session" detection. */
  hotWindowMs: 60_000,
  /** §9.5: the 4th rebuild inside the window waits 30 s instead of 3 s. */
  hotThreshold: 3,
  backoffMs: 30_000,
  /** §9.3: one macrotask between segments (0 = `setTimeout(…, 0)`). */
  yieldMs: 0,
  /** §9.3 rule 4: after 3 segments with a non-empty write queue, sleep 250 ms. */
  contendedSleepMs: 250,
  foughtSegmentsBeforeSleep: 3,
} as const;

/** Rows per `DELETE` / `IN (…)` chunk (§9.1 step 3: 500 ≈ 20 ms measured). */
const DELETE_CHUNK = 500;

/** Rows per FTS / `search_docs` INSERT; 8 binds per row, far below 32766. */
const INSERT_CHUNK = 200;

/* ------------------------------------------------------------------- shape */

/** One source row as `parts` hands it to an asset. */
export interface AssetSourceRow {
  storage_key: string;
  text: string;
  /** `length(CAST(text AS BLOB))` — bytes, not characters (CJK is 3 B each). */
  bytes: number;
}

/**
 * A derived, rebuildable asset.
 *
 * Every method runs **inside the caller's transaction** (the storage's
 * `#exclusive` gate); none of them opens one. That is the same contract
 * `host-registry` follows, for the same reason: the transaction is the storage's
 * property, and an asset that opened its own could interleave with a write.
 */
export interface DerivedAsset {
  /** Asset identity, e.g. `'fts'`. Used in metrics and future asset selection. */
  readonly name: string;
  /** Bytes per segment when the caller has no override. */
  readonly batchBytes: number;
  /** Rows per segment when the caller has no override (hard cap 200). */
  readonly batchRows: number;
  /**
   * One keyset page of source rows for a session, starting after `after`
   * (`''` = from the beginning). Ordered by `storage_key` so a page boundary is
   * a watermark, never an `OFFSET` (the session may be written while it builds).
   */
  extract(
    exec: SqlExecutor,
    host: HostId,
    sessionId: string,
    after: string,
    rows: number,
    maxBytes: number,
  ): Promise<AssetSourceRow[]>;
  /**
   * Delete at most `limit` of this session's asset rows. Returns `remaining`
   * so the scheduler can yield between delete batches (a 5,904-row session is
   * 12 batches, each a separate transaction — §9.1 step 3).
   */
  clear(
    exec: SqlExecutor,
    host: HostId,
    sessionId: string,
    limit: number,
  ): Promise<{ deleted: number; remaining: boolean }>;
  /**
   * Write one segment and advance the asset's own bookkeeping in the same
   * transaction: the caller has already opened it.
   */
  write(
    exec: SqlExecutor,
    host: HostId,
    sessionId: string,
    slot: number,
    rows: readonly AssetSourceRow[],
    context: { now: string; rev: number },
  ): Promise<void>;
  /**
   * Reconciliation hook (D10 orphans / D11 missing / D12 slots). Not installed
   * in this card: the reconciler is its own slice, and a silent half-hook here
   * would be worse than an absent one. Present so the interface is honest about
   * what an asset is expected to eventually provide.
   */
  reconcile?(exec: SqlExecutor, host: HostId): Promise<void>;
}

/* ------------------------------------------------------------------ clock */

/**
 * The time operations the scheduler needs. Injectable so a test can run a
 * 30 s backoff in microseconds, and so the mobile entry can drive the same loop
 * from a `BGProcessingTask` without this file knowing about it.
 *
 * `setTimeout` is the **background** timer (`T637`): it arms the debounce /
 * backoff, i.e. "look again in N ms, nobody is waiting on me". The default
 * implementation unrefs it so a forgotten `stop()` cannot pin a process open.
 *
 * `sleepTimeout` is the **foreground** yield, and it is optional only for
 * compatibility with clocks written before this split: a caller doing
 * `await drain()` is waiting on that sleep, so it must stay referenced (the
 * default implementation does not unref it). When a clock omits it, `#sleep`
 * falls back to that clock's own `setTimeout` — which is exactly what an
 * injected fake timer wants (its handles are the caller's, and the fake's
 * `setTimeout` is the only way it knows how to advance time).
 */
export interface SearchIndexClock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  sleepTimeout?(run: () => void, ms: number): unknown;
}

/**
 * Real time (`Date.now`), used by every production caller.
 *
 * The two timer roles are different (T637) and are given different lifetimes:
 *
 *   - the debounce/backoff (`setTimeout`) is background housekeeping and is
 *     `unref`'d: a caller that forgets `stop()` must not pin a CLI open;
 *   - the segment yield (`sleepTimeout`) is part of the work a caller is
 *     `await`ing, so it stays referenced — see `./unref-timer.ts` for the rule.
 *
 * An injected clock keeps its own handles and is not unref'd by us.
 */
export const SYSTEM_SEARCH_INDEX_CLOCK: SearchIndexClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => backgroundTimeout(run, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
  sleepTimeout: (run, ms) => foregroundTimeout(run, ms),
};

/* ------------------------------------------------------------- FTS asset */

/** Thrown when `search_slots.slot` disagrees with the slot used for the rowid. */
export class SearchSlotMismatchError extends Error {
  constructor(host: string, expected: number, actual: number) {
    super(`search-indexer: ${host} search_slots.slot=${actual} but hosts.slot=${expected}`);
    this.name = 'SearchSlotMismatchError';
  }
}

/**
 * Asset #1: the trigram FTS index (`parts_fts` + `search_docs` + `search_slots`).
 *
 * The text is normalized on the way in with the same kernel function the query
 * side uses, so "full-width == half-width" and "zero-width stripped" hold on
 * both sides by construction. The *stored* `parts.text` is untouched — the
 * asset stores no copy of its own body (contentless FTS), only postings.
 */
export const FTS_ASSET: DerivedAsset = {
  name: 'fts',
  batchBytes: DESKTOP_SEGMENT.batchBytes,
  batchRows: DESKTOP_SEGMENT.batchRows,

  async extract(exec, host, sessionId, after, rows, maxBytes) {
    const limit = Math.max(1, Math.min(rows, 200));
    const result = await exec.all<{ storage_key: unknown; text: unknown; bytes: unknown }>(
      'SELECT storage_key, text, length(CAST(text AS BLOB)) AS bytes FROM parts ' +
        'WHERE host_id = ? AND session_id = ? AND storage_key > ? ' +
        "AND text IS NOT NULL AND text <> '' ORDER BY storage_key LIMIT ?",
      [String(host), sessionId, after, limit],
    );
    const page: AssetSourceRow[] = [];
    let bytes = 0;
    for (const row of result) {
      const text = String(row.text);
      const size = Number(row.bytes ?? 0);
      // Always take the first row even if it alone exceeds the budget: a
      // segment smaller than one row would never finish.
      if (page.length > 0 && bytes + size > maxBytes) break;
      page.push({ storage_key: String(row.storage_key), text, bytes: size });
      bytes += size;
    }
    return page;
  },

  async clear(exec, host, sessionId, limit) {
    const rows = await exec.all<{ fts_rowid: unknown }>(
      'SELECT fts_rowid FROM search_docs WHERE host_id = ? AND session_id = ? LIMIT ?',
      [String(host), sessionId, Math.max(1, Math.min(limit, DELETE_CHUNK))],
    );
    const rowids = rows.map((row) => Number(row.fts_rowid)).filter((n) => Number.isSafeInteger(n));
    if (rowids.length > 0) {
      const holes = rowids.map(() => '?').join(', ');
      // `contentless_delete=1` is what makes this legal (§5.3); a plain
      // contentless table rejects DELETE outright.
      await exec.run(`DELETE FROM parts_fts WHERE rowid IN (${holes})`, rowids);
      await exec.run(`DELETE FROM search_docs WHERE fts_rowid IN (${holes})`, rowids);
    }
    // Counters are rebuilt from zero, so a partial clear cannot leave the
    // ledger claiming rows that were just deleted.
    await exec.run(
      "UPDATE search_sessions SET fts_rows = 0, source_parts = 0 WHERE host_id = ? AND session_id = ?",
      [String(host), sessionId],
    );
    const left = await exec.get<{ n: unknown }>(
      'SELECT count(*) AS n FROM search_docs WHERE host_id = ? AND session_id = ?',
      [String(host), sessionId],
    );
    return { deleted: rowids.length, remaining: Number(left?.n ?? 0) > 0 };
  },

  async write(exec, host, sessionId, slot, rows, context) {
    if (rows.length === 0) return;
    // Read (and, on the first write of a host, create) the local counter inside
    // the segment transaction: a rolled-back segment must not consume numbers.
    const existing = await exec.get<{ slot: unknown; next_local: unknown }>(
      'SELECT slot, next_local FROM search_slots WHERE host_id = ?',
      [String(host)],
    );
    if (!existing) {
      await exec.run('INSERT INTO search_slots (host_id, slot, next_local) VALUES (?, ?, 0)', [
        String(host),
        slot,
      ]);
    }
    const slotNow = Number((existing ? existing.slot : slot) ?? slot);
    if (slotNow !== slot) throw new SearchSlotMismatchError(String(host), slot, slotNow);
    const base = Number((existing ? existing.next_local : 0) ?? 0);
    if (!Number.isSafeInteger(base) || base < 0) {
      throw new Error(`search-indexer: ${host} search_slots.next_local is not a safe integer`);
    }
    const indexedAt = context.now;

    // Rowid high half from the one slot variable, local half from next_local.
    // `deriveFtsRowId` is the only place the two are combined.
    for (let at = 0; at < rows.length; at += INSERT_CHUNK) {
      const chunk = rows.slice(at, at + INSERT_CHUNK);
      const valueTuple = chunk.map(() => '(?, ?)').join(', ');
      const ftsParams: SqlValue[] = [];
      for (let i = 0; i < chunk.length; i += 1) {
        ftsParams.push(deriveFtsRowId(slot, base + at + i), normalizeSearchText(chunk[i].text));
      }
      await exec.run(`INSERT INTO parts_fts (rowid, text) VALUES ${valueTuple}`, ftsParams);

      const docTuple = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
      const docParams: SqlValue[] = [];
      for (let i = 0; i < chunk.length; i += 1) {
        const source = chunk[i];
        docParams.push(
          deriveFtsRowId(slot, base + at + i),
          slot,
          String(host),
          sessionId,
          source.storage_key,
          indexedAt,
          context.rev,
        );
      }
      await exec.run(
        'INSERT INTO search_docs (fts_rowid, host_slot, host_id, session_id, storage_key, indexed_at, build_rev) ' +
          `VALUES ${docTuple}`,
        docParams,
      );
    }

    await exec.run('UPDATE search_slots SET next_local = next_local + ? WHERE host_id = ?', [
      rows.length,
      String(host),
    ]);
    await exec.run(
      'UPDATE search_sessions SET fts_rows = fts_rows + ?, source_parts = source_parts + ? ' +
        'WHERE host_id = ? AND session_id = ?',
      [rows.length, rows.length, String(host), sessionId],
    );
  },

  /**
   * D1–D13 for one host, inside the caller's transaction (§10/§14.2).
   *
   * Host-level SQL lives in `search-reconcile`; this hook is what makes the
   * asset honest about the contract it advertises in `DerivedAsset`. The
   * storage's `runReconcile()` is the paged/yielding driver; calling the hook
   * directly (an asset-aware scheduler) is the one-transaction form.
   */
  async reconcile(exec, host) {
    await reconcileHost(exec, host);
  },
};

/** The only place the two halves of a search rowid are combined (§7.3, D12). */
export function deriveFtsRowId(slot: number, local: number): number {
  if (!Number.isInteger(slot) || slot < 0) {
    throw new Error(`search-indexer: host slot must be a non-negative integer, got ${slot}`);
  }
  if (!Number.isSafeInteger(local) || local < 0) {
    throw new Error(`search-indexer: local rowid must be a safe integer, got ${local}`);
  }
  const rowid = slot * FTS_LOCAL_BITS + local;
  if (!Number.isSafeInteger(rowid)) {
    throw new Error(`search-indexer: rowid ${rowid} is outside the safe integer range`);
  }
  return rowid;
}

/* ---------------------------------------------------------------- options */

/** One scheduler event; the observability seam (§15, "pause/resume 方法或事件"). */
export type SearchIndexEvent =
  | { type: 'segment'; host_id: string; session_id: string; rows: number; after: string }
  | {
      type: 'session_indexed';
      host_id: string;
      session_id: string;
      rows: number;
      build_ms: number;
    }
  | {
      type: 'session_failed';
      host_id: string;
      session_id: string;
      error: string;
      attempts: number;
    }
  | { type: 'session_skipped'; host_id: string; session_id: string; reason: string }
  /**
   * T651: the on-demand budget stopped this session **before** the next segment
   * was written. `rows` are the fully committed rows it keeps; the search path
   * serves the rest of that session with a substring scan.
   */
  | {
      type: 'session_over_budget';
      host_id: string;
      session_id: string;
      bytes: number;
      budget_bytes: number;
      rows: number;
    }
  | { type: 'paused'; reason: string }
  | { type: 'resumed' }
  | { type: 'idle' };

/**
 * T651 — the on-demand index budget (design §11, Web: **64 MB**).
 *
 * The check runs at **segment boundaries only**: a page that would push the
 * index past `bytes` is not written at all (no half segment), the session is
 * marked `over_budget` in the ledger and its leftovers are served by the search
 * path's substring scan. `footprint` is injectable for the same reason the
 * storage's `indexFootprint` is: the honest per-index number needs a byte
 * counter the driver may not expose, and a test must be able to cross the
 * ceiling without writing 64 MB.
 */
export interface SearchIndexBudget {
  /** Ceiling in bytes. `<= 0` disables indexing (every session is over it). */
  bytes: number;
  /** Live index bytes; omitted ⇒ the file's live bytes (an upper bound). */
  footprint?: () => number | Promise<number>;
}

export interface SearchIndexerOptions {
  /** The one executor the storage talks to. Never a second connection. */
  executor: SqlExecutor;
  /**
   * The storage's `#exclusive` gate. Every statement below runs inside it,
   * which is what keeps an index segment out of a write transaction (and a
   * write out of a segment).
   */
  runExclusive: <T>(run: () => T | Promise<T>) => Promise<T>;
  /** How many writes are queued/active (the yielding signal, §9.3 rule 1). */
  writeDepth?: () => number;
  now?: () => string;
  clock?: SearchIndexClock;
  /** Segment overrides; defaults to the FTS asset's desktop budget. */
  segmentBytes?: number;
  segmentRows?: number;
  debounceMs?: number;
  hotWindowMs?: number;
  hotThreshold?: number;
  backoffMs?: number;
  yieldMs?: number;
  /** Asset list; `[FTS_ASSET]` today, one entry per derived artefact later. */
  assets?: readonly DerivedAsset[];
  /**
   * T651: stop building at a segment boundary once the index footprint crosses
   * this ceiling. Omitted ⇒ no byte ceiling (the `full` scope's limit is the
   * disk threshold, not a byte count).
   */
  budget?: SearchIndexBudget;
  onEvent?: (event: SearchIndexEvent) => void;
}

/** What the gauge reports (§15). Pull-based: no polling timer, no extra writes. */
export interface SearchIndexStats {
  /** `search_index_lag{sessions}` — sessions with a dirty mark. */
  search_index_lag_sessions: number;
  /** `search_index_lag{rows}` — indexable `parts` rows behind the ledger. */
  search_index_lag_rows: number;
  /** `search_index_build_ms` — the last completed rebuild. */
  search_index_build_ms_last: number;
  /** Median of the last (≤50) rebuilds, for the histogram's mean-shaped gist. */
  search_index_build_ms_p50: number;
  search_index_builds_total: number;
  search_index_failures_total: number;
  search_index_segments_total: number;
  search_index_queued_sessions: number;
  search_index_paused_reason: string | null;
  search_hot_backoff_total: number;
  search_slot_mismatch_total: number;
  /**
   * T651 budget diagnostics: `null` = no byte ceiling configured; `footprint`
   * is the last measurement (0 until the first segment boundary was checked).
   */
  search_index_budget_bytes: number | null;
  search_index_footprint_bytes: number;
  /** Sessions stopped by the ceiling (each one is served by the scan path). */
  search_index_over_budget_total: number;
  /**
   * Reserved for the reconciler (D11). Wired into the gauge but **always 0 in
   * this slice**: the D1–D13 reconciler is its own card, and a counter that
   * cannot move yet must not read as "the reconciliation passed".
   */
  search_fts_missing_rows_total: number;
}

/* --------------------------------------------------------------- scheduler */

interface PendingSession {
  host: string;
  session: string;
  /**
   * Wall-clock instant this session may be rebuilt. Written from the database's
   * `marked_at` when the queue is rebuilt from the ledger, and from "now + the
   * rule that applies" when a write notifies. Kept in memory because a timer
   * needs a number, not a query per tick; the database stays the authority for
   * *whether* the session is dirty.
   */
  readyAt: number;
}

/**
 * The background scheduling loop. Owned by `SqliteStorage` (created on `open()`
 * when the capability is `fts5`), stopped by `close()`.
 *
 * Not exported as a port: §13.5 puts the indexer inside infrastructure because
 * every one of its methods *is* SQL, and a port would leak batch sizes and
 * rowid shapes. The storage exposes `pauseSearchIndex` / `resumeSearchIndex` /
 * `startSearchIndex` / `searchIndexStats` instead.
 */
export class SearchIndexer {
  readonly #exec: SqlExecutor;
  readonly #run: <T>(run: () => T | Promise<T>) => Promise<T>;
  readonly #depth: () => number;
  readonly #nowIso: () => string;
  readonly #clock: SearchIndexClock;
  readonly #assets: readonly DerivedAsset[];
  readonly #onEvent?: (event: SearchIndexEvent) => void;
  readonly #segmentBytes: number;
  readonly #segmentRows: number;
  /** T651: byte ceiling (`null` = none) and how to measure the footprint. */
  readonly #budgetBytes: number | null;
  readonly #footprint: (() => number | Promise<number>) | undefined;
  readonly #debounceMs: number;
  readonly #hotWindowMs: number;
  readonly #hotThreshold: number;
  readonly #backoffMs: number;
  readonly #yieldMs: number;

  readonly #pending = new Map<string, PendingSession>();
  /** `storage_key` of the last committed segment per session (pause/resume). */
  readonly #watermarks = new Map<string, string>();
  /** Build instants per session, for the hot-session backoff. */
  readonly #buildTimes = new Map<string, number[]>();
  readonly #recentBuildMs: number[] = [];

  #timer: unknown = null;
  /** When the current timer fires (`Date.now` scale). `0` = no timer. */
  #timerAt = 0;
  #loop: Promise<void> | null = null;
  #stopped = false;
  #paused = false;
  #pauseReason: string | null = null;
  #builds = 0;
  #failures = 0;
  #segments = 0;
  #hotBackoffs = 0;
  #slotMismatches = 0;
  #missingRows = 0;
  #lastBuildMs = 0;
  /** T651 budget counters (see `SearchIndexStats`). */
  #budgetFootprint = 0;
  #overBudget = 0;

  constructor(options: SearchIndexerOptions) {
    this.#exec = options.executor;
    this.#run = options.runExclusive;
    this.#depth = options.writeDepth ?? (() => 0);
    this.#nowIso = options.now ?? (() => new Date().toISOString());
    this.#clock = options.clock ?? SYSTEM_SEARCH_INDEX_CLOCK;
    this.#assets = options.assets ?? [FTS_ASSET];
    const fts = this.#assets[0] ?? FTS_ASSET;
    this.#segmentBytes = normalizePositive(options.segmentBytes, fts.batchBytes);
    this.#segmentRows = normalizePositive(options.segmentRows, fts.batchRows, 200);
    // `0` is a legal ceiling ("index nothing, scan everything"): the card's test
    // seam. A negative / NaN value is a caller bug and falls back to "no budget"
    // rather than silently disabling search.
    const budget = options.budget;
    this.#budgetBytes =
      budget === undefined
        ? null
        : Number.isFinite(budget.bytes) && budget.bytes >= 0
          ? Math.floor(budget.bytes)
          : null;
    this.#footprint = budget?.footprint;
    this.#debounceMs = normalizeNonNegative(options.debounceMs, SEARCH_INDEX_DEFAULTS.debounceMs);
    this.#hotWindowMs = normalizePositive(options.hotWindowMs, SEARCH_INDEX_DEFAULTS.hotWindowMs);
    this.#hotThreshold = normalizePositive(options.hotThreshold, SEARCH_INDEX_DEFAULTS.hotThreshold);
    this.#backoffMs = normalizeNonNegative(options.backoffMs, SEARCH_INDEX_DEFAULTS.backoffMs);
    this.#yieldMs = normalizeNonNegative(options.yieldMs, SEARCH_INDEX_DEFAULTS.yieldMs);
    this.#onEvent = options.onEvent;
  }

  /** Queued sessions (in-memory; a reopen re-reads the dirty marks). */
  get queued(): number {
    return this.#pending.size;
  }

  get paused(): boolean {
    return this.#paused;
  }

  get pausedReason(): string | null {
    return this.#pauseReason;
  }

  /**
   * A write path just committed dirty marks. Never called from inside a
   * transaction: the timer only fires on a later macrotask, but keeping the
   * call outside the gate makes that obvious.
   */
  notify(host: HostId | string, sessions: Iterable<string>): void {
    if (this.#stopped) return;
    const readyAt = this.#clock.now() + this.#debounceMs;
    let added = false;
    for (const session of sessions) {
      const key = pendingKey(host, session);
      const existing = this.#pending.get(key);
      if (existing) existing.readyAt = readyAt;
      else this.#pending.set(key, { host: String(host), session, readyAt });
      added = true;
    }
    if (added) this.#schedule(this.#debounceMs);
  }

  /**
   * Enumerate every session that has indexable text and queue it (design §9.4,
   * the "工作集枚举" fix). Idempotent: `DO NOTHING` keeps an `indexed` session
   * indexed and a `building` one building. This is the **only** place that
   * reads `parts` in bulk, and it is called by `startSearchIndex()`, never by
   * `open()`.
   */
  async enumerateAll(): Promise<{ sessions: number; rows: number }> {
    if (this.#stopped) return { sessions: 0, rows: 0 };
    return this.#run(async () => {
      await this.#exec.run(
        'INSERT INTO search_sessions (host_id, session_id, status, source_parts) ' +
          "SELECT host_id, session_id, 'pending', count(*) FROM parts " +
          "WHERE text IS NOT NULL AND text <> '' GROUP BY host_id, session_id " +
          'ON CONFLICT(host_id, session_id) DO NOTHING',
      );
      const counted = await this.#exec.get<{ sessions: unknown; rows: unknown }>(
        "SELECT count(*) AS sessions, coalesce(sum(source_parts), 0) AS rows FROM search_sessions " +
          "WHERE status IN ('pending', 'building', 'indexed')",
      );
      const rows = await this.#exec.all<{ host_id: unknown; session_id: unknown }>(
        "SELECT host_id, session_id FROM search_sessions WHERE status IN ('pending', 'building')",
      );
      for (const row of rows) {
        this.#pending.set(pendingKey(String(row.host_id), String(row.session_id)), {
          host: String(row.host_id),
          session: String(row.session_id),
          readyAt: 0,
        });
      }
      return {
        sessions: Number(counted?.sessions ?? 0),
        rows: Number(counted?.rows ?? 0),
      };
    });
  }

  /** Resume the queue from the persisted dirty marks (called once by `open()`). */
  async resumeFromLedger(): Promise<void> {
    if (this.#stopped) return;
    const rows = await this.#run(() =>
      this.#exec.all<{ host_id: unknown; session_id: unknown; marked_at: unknown }>(
        'SELECT host_id, session_id, marked_at FROM search_dirty',
      ),
    );
    const now = this.#clock.now();
    for (const row of rows) {
      const markedAt = Date.parse(String(row.marked_at ?? ''));
      const readyAt = Number.isFinite(markedAt) ? markedAt + this.#debounceMs : now;
      this.#pending.set(pendingKey(String(row.host_id), String(row.session_id)), {
        host: String(row.host_id),
        session: String(row.session_id),
        readyAt: Math.min(readyAt, now + this.#debounceMs),
      });
    }
    if (this.#pending.size > 0) this.#schedule(this.#debounceMs);
  }

  /** `startSearchIndex()`: enumerate and drain now (full-build platforms). */
  async start(): Promise<{ sessions: number; rows: number }> {
    const enumerated = await this.enumerateAll();
    this.#schedule(0);
    return enumerated;
  }

  /** Stop taking new segments; an in-flight segment finishes (commits/rolls back). */
  pause(reason: string): void {
    if (this.#paused) return;
    this.#paused = true;
    this.#pauseReason = reason;
    this.#clearTimer();
    this.#onEvent?.({ type: 'paused', reason });
  }

  /** Resume: the queue and the in-process watermarks were never discarded. */
  resume(): void {
    if (!this.#paused) return;
    this.#paused = false;
    this.#pauseReason = null;
    this.#onEvent?.({ type: 'resumed' });
    if (this.#pending.size > 0) this.#schedule(0);
  }

  /** Force the queue now (tests and `resume`); returns when this drain ends. */
  drain(): Promise<void> {
    this.#schedule(0);
    return this.#ensureLoop();
  }

  /** `close()`: no new segments, no timers left behind. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#clearTimer();
    const running = this.#loop;
    if (running) await running.catch(() => undefined);
  }

  /** `deleteHost`: never rebuild a host again from an in-memory mark. */
  forgetHost(host: HostId | string): void {
    const prefix = `${String(host)}\u0000`;
    for (const key of [...this.#pending.keys()]) {
      if (key.startsWith(prefix)) this.#pending.delete(key);
    }
    for (const key of [...this.#watermarks.keys()]) {
      if (key.startsWith(prefix)) this.#watermarks.delete(key);
    }
  }

  /** `wipeScope`: every host's queue is gone. */
  reset(): void {
    this.#clearTimer();
    this.#pending.clear();
    this.#watermarks.clear();
    this.#buildTimes.clear();
  }

  /** §15 gauges. One query per call; no cached poll, no timer. */
  async stats(): Promise<SearchIndexStats> {
    let lagSessions = 0;
    let lagRows = 0;
    try {
      const row = await this.#run(() =>
        this.#exec.get<{ sessions: unknown; rows: unknown }>(
          'SELECT count(*) AS sessions, coalesce(sum(n), 0) AS rows FROM (' +
            'SELECT d.host_id, d.session_id, ' +
            '(SELECT count(*) FROM parts p WHERE p.host_id = d.host_id ' +
            'AND p.session_id = d.session_id AND p.text IS NOT NULL AND p.text <> \'\') AS n ' +
            'FROM search_dirty d)',
        ),
      );
      lagSessions = Number(row?.sessions ?? 0);
      lagRows = Number(row?.rows ?? 0);
    } catch {
      // A closed storage must not make the gauge throw; it reports zeros.
    }
    return {
      search_index_lag_sessions: lagSessions,
      search_index_lag_rows: lagRows,
      search_index_build_ms_last: this.#lastBuildMs,
      search_index_build_ms_p50: median(this.#recentBuildMs),
      search_index_builds_total: this.#builds,
      search_index_failures_total: this.#failures,
      search_index_segments_total: this.#segments,
      search_index_queued_sessions: this.#pending.size,
      search_index_paused_reason: this.#pauseReason,
      search_hot_backoff_total: this.#hotBackoffs,
      search_slot_mismatch_total: this.#slotMismatches,
      search_fts_missing_rows_total: this.#missingRows,
      search_index_budget_bytes: this.#budgetBytes,
      search_index_footprint_bytes: this.#budgetFootprint,
      search_index_over_budget_total: this.#overBudget,
    };
  }

  /* ------------------------------------------------------------- internals */

  #schedule(delay: number): void {
    if (this.#stopped || this.#paused) return;
    // Background role (T637): `setTimeout`, not `sleepTimeout` — this only arms
    // "look again later"; nobody is awaiting it.
    const at = this.#clock.now() + Math.max(0, delay);
    // Keep the earliest deadline: a new write to session B must not push a
    // ready session A back by another whole debounce period.
    if (this.#timer !== null && this.#timerAt <= at) return;
    this.#clearTimer();
    this.#timerAt = at;
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = null;
      this.#timerAt = 0;
      void this.#ensureLoop().catch(() => undefined);
    }, Math.max(0, delay));
  }

  #clearTimer(): void {
    if (this.#timer === null) return;
    this.#clock.clearTimeout(this.#timer);
    this.#timer = null;
    this.#timerAt = 0;
  }

  #ensureLoop(): Promise<void> {
    if (this.#loop) return this.#loop;
    const running = this.#runLoop().finally(() => {
      if (this.#loop === running) this.#loop = null;
    });
    this.#loop = running;
    return running;
  }

  async #runLoop(): Promise<void> {
    while (!this.#paused && !this.#stopped) {
      const next = this.#next();
      if (!next) break;
      // §9.3 rule 1: never start a segment while a write is queued. Sleeping
      // one macrotask gives the write gate its turn; the loop then re-checks.
      if (this.#depth() > 0) {
        await this.#sleep(Math.max(1, this.#yieldMs));
        continue;
      }
      await this.#buildSession(next);
      await this.#sleep(this.#yieldMs);
    }
    if (this.#pending.size === 0 && !this.#paused && !this.#stopped) {
      this.#onEvent?.({ type: 'idle' });
    }
  }

  /**
   * The next runnable session, or `null` after arming a timer for the earliest
   * one that is not runnable *yet* (debounce / hot backoff).
   */
  #next(): PendingSession | null {
    const now = this.#clock.now();
    let earliest = Number.POSITIVE_INFINITY;
    let chosen: PendingSession | null = null;
    for (const entry of this.#pending.values()) {
      const readyAt = this.#readyAt(entry);
      if (readyAt <= now) {
        chosen = entry;
        break;
      }
      if (readyAt < earliest) earliest = readyAt;
    }
    if (!chosen && earliest !== Number.POSITIVE_INFINITY) {
      this.#schedule(earliest - now);
    }
    return chosen;
  }

  /** When `entry` may next be rebuilt: max(debounce deadline, hot backoff). */
  #readyAt(entry: PendingSession): number {
    const key = pendingKey(entry.host, entry.session);
    const times = this.#buildTimes.get(key) ?? [];
    const now = this.#clock.now();
    const recent = times.filter((at) => now - at < this.#hotWindowMs);
    if (recent.length >= this.#hotThreshold) {
      return Math.max(entry.readyAt, recent[recent.length - 1] + this.#backoffMs);
    }
    return entry.readyAt;
  }

  async #buildSession(entry: PendingSession): Promise<void> {
    const key = pendingKey(entry.host, entry.session);
    const started = this.#clock.now();
    try {
      const header = await this.#run(async () => {
        const dirty = await this.#exec.get<{ rev: unknown; marked_at: unknown }>(
          'SELECT rev, marked_at FROM search_dirty WHERE host_id = ? AND session_id = ?',
          [entry.host, entry.session],
        );
        const host = await this.#exec.get<{ slot: unknown; doc: unknown }>(
          'SELECT slot, doc FROM hosts WHERE host_id = ?',
          [entry.host],
        );
        const session = await this.#exec.get<{ status: unknown }>(
          'SELECT status FROM search_sessions WHERE host_id = ? AND session_id = ?',
          [entry.host, entry.session],
        );
        return {
          rev: Number(dirty?.rev ?? 0),
          markedAt: dirty?.marked_at === undefined ? 0 : Date.parse(String(dirty.marked_at)),
          slot: asSlot(host?.slot),
          indexable: hostIndexable(host?.doc),
          status: session?.status === undefined ? null : String(session.status),
        };
      });

      // Debounce is checked again here (the queue may have waited on the gate
      // while another session's segment ran). `Number.isFinite` guards a missing
      // / unparsable mark: no mark means "ready".
      if (
        Number.isFinite(header.markedAt) &&
        header.markedAt > 0 &&
        this.#clock.now() - header.markedAt < this.#debounceMs
      ) {
        entry.readyAt = header.markedAt + this.#debounceMs;
        this.#schedule(this.#debounceMs);
        return;
      }

      if (header.slot === null || header.slot < 0) {
        await this.#skip(entry, 'host-not-indexed');
        return;
      }
      // D12's systemic verdict: the host is stopped until it is repaired. A
      // rebuild would reproduce the same wrong partition key, so skip it.
      if (header.indexable === false) {
        await this.#skip(entry, 'host-not-indexed');
        return;
      }

      // Row-level resume only when *this process* was paused mid-session:
      // `building` + a watermark. A crash cannot have the watermark (new
      // process), so it lands in the clear-and-restart path.
      const asset = this.#assets[0] ?? FTS_ASSET;
      const resuming = header.status === 'building' && this.#watermarks.has(key);
      if (!resuming) {
        this.#watermarks.delete(key);
        await this.#run(() =>
          this.#exec.run(
            "INSERT INTO search_sessions (host_id, session_id, status, last_error) VALUES (?, ?, 'building', NULL) " +
              'ON CONFLICT(host_id, session_id) DO UPDATE SET status = \'building\', last_error = NULL',
            [entry.host, entry.session],
          ),
        );
        await this.#clearSession(entry);
      }

      let after = this.#watermarks.get(key) ?? '';
      for (;;) {
        if (this.#paused || this.#stopped) {
          // Leave `status='building'` and the watermark: the next resume
          // continues after the last committed `storage_key`.
          return;
        }
        if (this.#depth() > 0) {
          await this.#sleep(Math.max(1, this.#yieldMs));
          continue;
        }
        // T651: the byte ceiling is checked **between** segments, never inside
        // one. A segment is therefore either committed whole or not written at
        // all — "停在段边界" is this line, not a rollback of a half segment.
        const over = await this.#overBudgetEvidence();
        if (over !== null) {
          await this.#stopOverBudget(entry, over);
          return;
        }
        const page = await this.#run(() =>
          asset.extract(this.#exec, entry.host as HostId, entry.session, after, this.#segmentRows, this.#segmentBytes),
        );
        if (page.length === 0) break;
        await this.#run(() =>
          asset.write(this.#exec, entry.host as HostId, entry.session, header.slot as number, page, {
            now: this.#nowIso(),
            rev: header.rev,
          }),
        );
        after = page[page.length - 1].storage_key;
        this.#watermarks.set(key, after);
        this.#segments += 1;
        this.#onEvent?.({
          type: 'segment',
          host_id: entry.host,
          session_id: entry.session,
          rows: page.length,
          after,
        });
        await this.#sleep(this.#yieldMs);
      }

      const stillDirty = await this.#run(async () => {
        const current = await this.#exec.get<{ rev: unknown }>(
          'SELECT rev FROM search_dirty WHERE host_id = ? AND session_id = ?',
          [entry.host, entry.session],
        );
        const dirty = current !== undefined && Number(current.rev) !== header.rev;
        const buildMs = this.#clock.now() - started;
        await this.#exec.run(
          "UPDATE search_sessions SET status = ?, indexed_rev = ?, indexed_at = ?, " +
            'attempts = 0, last_error = NULL, generation = generation + 1 ' +
            'WHERE host_id = ? AND session_id = ?',
          [dirty ? 'pending' : 'indexed', header.rev, this.#nowIso(), entry.host, entry.session],
        );
        if (!dirty) {
          // The write that would bump the rev is in the same transaction as its
          // dirty UPSERT, so an unchanged rev really means "nothing new".
          await this.#exec.run(
            'DELETE FROM search_dirty WHERE host_id = ? AND session_id = ? AND rev = ?',
            [entry.host, entry.session, header.rev],
          );
        }
        // §12.2: bm25 is only comparable within one epoch; every rebuild bumps it.
        await this.#exec.run(
          "INSERT INTO meta (key, value) VALUES ('search_epoch', 1) " +
            'ON CONFLICT(key) DO UPDATE SET value = coalesce(value, 0) + 1',
        );
        return { dirty, buildMs };
      });

      this.#builds += 1;
      this.#lastBuildMs = stillDirty.buildMs;
      this.#recentBuildMs.push(stillDirty.buildMs);
      if (this.#recentBuildMs.length > 50) this.#recentBuildMs.shift();
      this.#watermarks.delete(key);
      const rows = Number(
        (
          await this.#run(() =>
            this.#exec.get<{ n: unknown }>(
              'SELECT count(*) AS n FROM search_docs WHERE host_id = ? AND session_id = ?',
              [entry.host, entry.session],
            ),
          )
        )?.n ?? 0,
      );
      this.#onEvent?.({
        type: 'session_indexed',
        host_id: entry.host,
        session_id: entry.session,
        rows,
        build_ms: stillDirty.buildMs,
      });
      if (stillDirty.dirty) this.#requeue(entry);
      else this.#pending.delete(key);
    } catch (error) {
      this.#failures += 1;
      const message = errorText(error);
      let attempts = 1;
      try {
        attempts = await this.#run(async () => {
          const row = await this.#exec.get<{ attempts: unknown }>(
            'SELECT attempts FROM search_sessions WHERE host_id = ? AND session_id = ?',
            [entry.host, entry.session],
          );
          const next = Number(row?.attempts ?? 0) + 1;
          await this.#exec.run(
            'UPDATE search_sessions SET status = ?, attempts = ?, last_error = ? ' +
              'WHERE host_id = ? AND session_id = ?',
            [next >= 3 ? 'error' : 'pending', next, message, entry.host, entry.session],
          );
          return next;
        });
      } catch {
        // The storage may be closed; the failure is still reported below.
      }
      if (error instanceof SearchSlotMismatchError) this.#slotMismatches += 1;
      this.#onEvent?.({
        type: 'session_failed',
        host_id: entry.host,
        session_id: entry.session,
        error: message,
        attempts,
      });
      // A failed session has half-committed segments until the next rebuild
      // clears them; the watermark must go so the retry starts from the top.
      this.#watermarks.delete(key);
      if (attempts >= 3) this.#pending.delete(key);
      else this.#requeue(entry);
    }
  }

  /**
   * T651 — the budget measurement, or `null` when there is no ceiling or the
   * measurement failed ("cannot measure" is never "over budget": that would
   * turn a diagnostics gap into a disabled index).
   */
  async #overBudgetEvidence(): Promise<{ bytes: number } | null> {
    if (this.#budgetBytes === null) return null;
    let bytes: number;
    try {
      bytes = this.#footprint ? await this.#footprint() : await this.#fileBytes();
    } catch {
      return null;
    }
    if (!Number.isFinite(bytes)) return null;
    this.#budgetFootprint = bytes;
    return bytes > this.#budgetBytes ? { bytes } : null;
  }

  /** `(page_count - freelist_count) * page_size` — same口径 as the storage's. */
  async #fileBytes(): Promise<number> {
    const pages = Number((await this.#exec.get('PRAGMA page_count'))?.page_count ?? 0);
    const free = Number((await this.#exec.get('PRAGMA freelist_count'))?.freelist_count ?? 0);
    const size = Number((await this.#exec.get('PRAGMA page_size'))?.page_size ?? 0);
    return Math.max(0, pages - free) * size;
  }

  /**
   * The session stays at the last **committed** segment (no half row), is marked
   * `over_budget` so the query side routes it to the substring scan, and leaves
   * the queue. Its `search_dirty` mark goes too: there is nothing left to build
   * until the budget changes, and a dirty mark would rebuild it forever.
   */
  async #stopOverBudget(entry: PendingSession, evidence: { bytes: number }): Promise<void> {
    const key = pendingKey(entry.host, entry.session);
    const rows = await this.#run(async () => {
      await this.#exec.run(
        "UPDATE search_sessions SET status = 'over_budget', last_error = ? " +
          'WHERE host_id = ? AND session_id = ?',
        [`over-budget:${Math.floor(evidence.bytes)}>${this.#budgetBytes ?? 0}`, entry.host, entry.session],
      );
      await this.#exec.run('DELETE FROM search_dirty WHERE host_id = ? AND session_id = ?', [
        entry.host,
        entry.session,
      ]);
      return Number(
        (
          await this.#exec.get<{ n: unknown }>(
            'SELECT count(*) AS n FROM search_docs WHERE host_id = ? AND session_id = ?',
            [entry.host, entry.session],
          )
        )?.n ?? 0,
      );
    });
    this.#watermarks.delete(key);
    this.#pending.delete(key);
    this.#overBudget += 1;
    this.#onEvent?.({
      type: 'session_over_budget',
      host_id: entry.host,
      session_id: entry.session,
      bytes: evidence.bytes,
      budget_bytes: this.#budgetBytes ?? 0,
      rows,
    });
  }

  /** Delete the session's asset rows in bounded batches, yielding between. */
  async #clearSession(entry: PendingSession): Promise<void> {
    const asset = this.#assets[0] ?? FTS_ASSET;
    for (;;) {
      if (this.#paused || this.#stopped) return;
      if (this.#depth() > 0) {
        await this.#sleep(Math.max(1, this.#yieldMs));
        continue;
      }
      const chunk = await this.#run(() =>
        asset.clear(this.#exec, entry.host as HostId, entry.session, DELETE_CHUNK),
      );
      if (!chunk.remaining) return;
      await this.#sleep(this.#yieldMs);
    }
  }

  async #skip(entry: PendingSession, reason: string): Promise<void> {
    await this.#run(async () => {
      await this.#exec.run(
        "UPDATE search_sessions SET status = 'evicted', last_error = ? WHERE host_id = ? AND session_id = ?",
        [reason, entry.host, entry.session],
      );
      await this.#exec.run(
        'DELETE FROM search_dirty WHERE host_id = ? AND session_id = ?',
        [entry.host, entry.session],
      );
    });
    this.#pending.delete(pendingKey(entry.host, entry.session));
    this.#onEvent?.({
      type: 'session_skipped',
      host_id: entry.host,
      session_id: entry.session,
      reason,
    });
  }

  /** Keep the session queued and apply the hot-session backoff on the next tick. */
  #requeue(entry: PendingSession): void {
    const key = pendingKey(entry.host, entry.session);
    const now = this.#clock.now();
    const times = (this.#buildTimes.get(key) ?? []).filter((at) => now - at < this.#hotWindowMs);
    times.push(now);
    this.#buildTimes.set(key, times);
    if (times.length > this.#hotThreshold) this.#hotBackoffs += 1;
    entry.readyAt = now + this.#debounceMs;
    this.#pending.set(key, entry);
    this.#schedule(this.#debounceMs);
  }

  /**
   * Yield one macrotask between segments. **Foreground** (`T637`): the caller
   * may be `await`ing `drain()`, so this timer must keep the process alive —
   * unref'ing it lets Node drop the loop mid-build and leave that await
   * unsettled with no error.
   *
   * Uses the clock's `sleepTimeout` when it has one (the default clock does).
   * A clock written before the split only has `setTimeout`; falling back to it
   * is what lets an injected fake timer keep controlling time.
   */
  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const clock = this.#clock;
      if (clock.sleepTimeout) clock.sleepTimeout(resolve, ms);
      else clock.setTimeout(resolve, ms);
    });
  }
}

/* ----------------------------------------------------------------- helpers */

/** `host\0session`: `\0` cannot appear in either id, so the key is unique. */
function pendingKey(host: HostId | string, session: string): string {
  return `${String(host)}\u0000${session}`;
}

/** `null` unless the column holds an integer (`NULL` = no slot row). */
function asSlot(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return null;
}

/** `hosts.doc.indexable`, read the same way the search path reads it. */
function hostIndexable(doc: unknown): boolean | undefined {
  if (typeof doc !== 'string') return undefined;
  try {
    const parsed = JSON.parse(doc) as { indexable?: unknown };
    return typeof parsed.indexable === 'boolean' ? parsed.indexable : undefined;
  } catch {
    return undefined;
  }
}

function normalizePositive(value: number | undefined, fallback: number, cap = Number.MAX_SAFE_INTEGER): number {
  const n = value === undefined ? fallback : Math.floor(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, cap);
}

function normalizeNonNegative(value: number | undefined, fallback: number): number {
  const n = value === undefined ? fallback : Math.floor(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function errorText(error: unknown): string {
  try {
    if (error instanceof Error && error.message) return error.message;
    return String(error);
  } catch {
    return 'unknown error';
  }
}
