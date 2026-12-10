/**
 * The search reconciler (infrastructure, SQLite only — driver-neutral).
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §10.2 D3/D10/D11/D12/D13, §10.3 (set difference + slot matrix), §13.2 C17/C18,
 * §14.2 (`deleteHost` tombstone + orphan-slot sweep), §15 (metrics).
 *
 * ## The one rule this file exists for
 *
 * The FTS table and its ledger live in **two writes** (an FTS5 virtual table
 * takes part in transactions on node:sqlite, but the design refuses to rely on
 * it — §10.5). So the only honest recovery question is a *set* question:
 *
 *     deleted := rowids in parts_fts \ rowids in search_docs
 *     missing := rowids in search_docs \ rowids in parts_fts
 *
 * `reconcileDiff` answers it on two sorted page streams with the two-cursor
 * pseudocode from §10.3. The v4 implementation compared a **frontier** instead
 * of set membership and is wrong in both directions (FTS leading ⇒ every ledger
 * row looks missing ⇒ rebuild storm; ledger leading ⇒ nothing ever looks
 * missing ⇒ silent data loss). The regression test feeds the v4 shape through
 * the same fixtures and requires it to go red.
 *
 * Two details that are easy to get subtly wrong:
 *
 *   - **The two cursors always move together** (`pFts === pDocs === known`).
 *     `known` is `min(reachF, reachD)` — the last position *both* streams have
 *     covered. A batch of the leading stream may contain rows past `known`;
 *     they are deliberately not judged this round and are read again.
 *   - **The empty/empty exit normalises to `HI`** (§13.2 option (a)). Without
 *     it, "the last batch filled N exactly" stops the cursor on the last rowid
 *     and the C17 terminal assertion becomes flaky for a *correct* algorithm.
 *
 * `buildingRowids` are session-level exclusions (§10.3 precondition 4): a
 * session being rebuilt is not judged this round, but the cursor still advances
 * so the loop cannot deadlock; the next pass covers the skipped interval.
 *
 * ## Everything else
 *
 * D12 (five slot copies) runs **before** D3/D10, because a row with a wrong
 * `host_slot` would be an orphan in one slot and filtered out of the other.
 * D3 is untoleranced (C18): one extra FTS row triggers the difference, with no
 * epsilon. D13 sweeps slots that have rows but no live `hosts` row (or a
 * tombstone) — it is also `deleteHost`'s crash recovery.
 */

import type { HostId } from '../../domain/types';
import type { SqlExecutor, SqlValue } from './executor';

/** One slot's rowid span: `slot * 2**40 + local` (§7.3). */
export const RECONCILE_SLOT_SPAN = 2 ** 40;

/** Rows per batch when the caller has no page size (§10.3 pseudocode `N`). */
export const RECONCILE_DEFAULT_N = 500;

/** `exec()`-safe delete chunk (`IN (…)`, §9.1). */
export const RECONCILE_DELETE_CHUNK = 500;

/** The D12 "systemic defect" threshold: more than 0.1% of a host's rows. */
export const RECONCILE_SLOT_MISMATCH_RATIO = 0.001;

/* --------------------------------------------------------- pure difference */

export interface ReconcileDiffOptions {
  /** Inclusive lower bound; both cursors start here. */
  LO: number;
  /** Exclusive upper bound (`(slot + 1) * 2**40`). */
  HI: number;
  /** Batch size; `2` in the C17 fixtures forces many rounds. */
  N: number;
  /** Rowids of sessions being rebuilt: not judged, but still advanced over. */
  buildingRowids: readonly number[];
}

export interface ReconcileDiffResult {
  /** `fts \ ledger` in ascending order. */
  deleted: number[];
  /** `ledger \ fts` in ascending order. */
  missing: number[];
  /** Terminal cursor; `HI` when both streams were exhausted. */
  pFts: number;
  /** The ledger cursor — always the same number as `pFts` (§10.3). */
  pDocs: number;
  /** Loop rounds; bounded by the rows consumed (each round advances ≥1). */
  iterations: number;
}

/**
 * True set difference over two ascending rowid streams (§10.3).
 *
 * Both inputs must be ascending and inside `[LO, HI)`. The output arrays are
 * ascending and contain no duplicates (the inputs are rowids/primary keys).
 */
export function reconcileDiff(
  ftsRows: readonly number[],
  ledgerRows: readonly number[],
  opts: ReconcileDiffOptions,
): ReconcileDiffResult {
  const { LO, HI, N } = opts;
  const batch = Math.max(1, Math.floor(N));
  const building = new Set(opts.buildingRowids);
  const deleted: number[] = [];
  const missing: number[] = [];

  let pFts = LO;
  let iterations = 0;
  let fi = 0;
  let di = 0;
  let first = true;

  for (;;) {
    iterations += 1;
    // `LO` is the *inclusive* lower bound, while every later round starts just
    // after the covered cursor. A rowid of 0 is legal (`next_local` starts at
    // 0), so the first round's bound is `LO - 1`, not `LO`.
    const bound = first ? pFts - 1 : pFts;
    // Keyset positions: everything at or below the covered cursor was covered
    // by an earlier round (or is outside the slot).
    while (fi < ftsRows.length && ftsRows[fi] <= bound) fi += 1;
    while (di < ledgerRows.length && ledgerRows[di] <= bound) di += 1;
    const F = ftsRows.slice(fi, fi + batch);
    const D = ledgerRows.slice(di, di + batch);

    if (F.length === 0 && D.length === 0) {
      // §13.2 (a): "the rest of the interval has no rows on either stream" — so
      // it is fully covered. Do not leave the cursor on the last rowid.
      pFts = HI;
      break;
    }

    // How far each stream has *completely* covered: the batch was not full ⇒ it
    // is exhausted ⇒ `HI`; otherwise the last row it returned.
    const reachF = F.length < batch ? HI : F[F.length - 1];
    const reachD = D.length < batch ? HI : D[D.length - 1];
    const known = Math.min(reachF, reachD);
    if (known <= bound) {
      // Defensive only (a full batch always reaches past `p`): still normalise
      // to `HI` so the C17 terminal invariant holds on every exit.
      pFts = HI;
      break;
    }

    // The members of each batch that fall inside the covered interval and are
    // not excluded by a rebuild in progress.
    const fSet = new Set<number>();
    for (const rid of F) {
      if (rid > bound && rid <= known && !building.has(rid)) fSet.add(rid);
    }
    const dSet = new Set<number>();
    for (const rid of D) {
      if (rid > bound && rid <= known && !building.has(rid)) dSet.add(rid);
    }
    for (const rid of fSet) if (!dSet.has(rid)) deleted.push(rid);
    for (const rid of dSet) if (!fSet.has(rid)) missing.push(rid);

    pFts = known;
    first = false;
  }

  // The two cursors always move together (`pFts === pDocs === known`, see the
  // header), so the doc cursor is `pFts` rather than a second variable that
  // would only ever hold the same number. The result still reports both because
  // the terminal invariant (§13.2 C17) asserts on each one.
  return { deleted, missing, pFts, pDocs: pFts, iterations };
}

/* ------------------------------------------------------ host-level shape */

/** What `reconcileHost` did. Every field is observed by the metrics / test. */
export interface ReconcileHostResult {
  /** `false` when the host has no real slot or is already being deleted. */
  ran: boolean;
  /** Why it did not run (`SLOT_NONE`, no row, tombstone, …). */
  skipped: string | null;
  /** `true` when D3 was skipped because a session of this host is building. */
  skippedBuilding: boolean;
  /** `true` when D12 stopped the pass (`indexable=false` or pending rebuild). */
  slotMismatch: boolean;
  /** How many rows D12 found inconsistent (five-copy count, sampled ≤100 per copy). */
  slotMismatchRows: number;
  /** Set when the host was turned non-indexable (`search_reconcile_paused_reason`). */
  pausedReason: string | null;
  /** Rowids removed from `parts_fts`. */
  deleted: number;
  /** Ledger rowids that had no FTS row (D11). */
  missing: number;
  /** Sessions marked `pending` (D11 / D4 / D12) — notify the indexer after commit. */
  pendingSessions: string[];
  /** Rounds of the pure difference. */
  iterations: number;
}

export interface ReconcileHostOptions {
  N?: number;
  now?: string;
  /**
   * Called for every batch *inside the caller's transaction* to page by page:
   * `runReconcile` passes batches so writes are not blocked by one long
   * transaction; the asset hook passes the whole host in one transaction.
   */
  onBatch?: (result: ReconcileDiffResult) => void;
}

/**
 * D12 → D4 → D3 → D10/D11 for one host, inside the caller's transaction.
 *
 * The caller (`SqliteStorage#exclusive`) owns begin/commit. Pending sessions are
 * marked dirty here; notifying the indexer happens after commit (the caller
 * does it) so a rolled-back pass cannot wake a rebuild of rows it never fixed.
 */
export async function reconcileHost(
  exec: SqlExecutor,
  host: HostId | string,
  options: ReconcileHostOptions = {},
): Promise<ReconcileHostResult> {
  const hostId = String(host);
  const N = Math.max(1, Math.floor(options.N ?? RECONCILE_DEFAULT_N));
  const now = options.now ?? new Date().toISOString();
  const pending = new Set<string>();
  const result: ReconcileHostResult = {
    ran: false,
    skipped: null,
    skippedBuilding: false,
    slotMismatch: false,
    slotMismatchRows: 0,
    pausedReason: null,
    deleted: 0,
    missing: 0,
    pendingSessions: [],
    iterations: 0,
  };

  const hostRow = await exec.get<{ slot: unknown; deleting_at: unknown; doc: unknown }>(
    'SELECT slot, deleting_at, doc FROM hosts WHERE host_id = ?',
    [hostId],
  );
  const slot = asInteger(hostRow?.slot);
  if (!hostRow) {
    result.skipped = 'no-host';
    return result;
  }
  if (hostRow.deleting_at !== null && hostRow.deleting_at !== undefined) {
    result.skipped = 'deleting';
    return result;
  }
  if (slot === null || slot < 0) {
    // §10.3: reconcile only runs for a host that actually writes FTS rows.
    result.skipped = 'slot-none';
    return result;
  }
  result.ran = true;
  const lo = slot * RECONCILE_SLOT_SPAN;
  const hi = (slot + 1) * RECONCILE_SLOT_SPAN;

  /* ---------------------------------------------------------- D12 first */
  const mismatchSessions = new Set<string>();
  let mismatchRows = 0;
  let registrationDefect = false;

  // D12-a: the registry and the allocator must carry the same number. A
  // disagreement is a registration-chain defect, not something to "pick one
  // side" of (picking wrong deletes valid rows).
  const allocator = await exec.get<{ slot: unknown }>(
    'SELECT slot FROM search_slots WHERE host_id = ?',
    [hostId],
  );
  if (allocator !== undefined && asInteger(allocator.slot) !== slot) registrationDefect = true;

  // D12-b: parts written against the wrong partition key (includes the
  // `host_slot = -1` D8 case for an indexable host).
  const partMismatch = await exec.all<{ session_id: unknown }>(
    'SELECT session_id FROM parts WHERE host_id = ? AND host_slot <> ? LIMIT 100',
    [hostId, slot],
  );
  for (const row of partMismatch) {
    if (typeof row.session_id === 'string') mismatchSessions.add(row.session_id);
  }
  mismatchRows += partMismatch.length;

  // D12-c: the ledger column disagrees with the host's slot.
  const docColumnMismatch = await exec.all<{ fts_rowid: unknown; session_id: unknown }>(
    'SELECT fts_rowid, session_id FROM search_docs WHERE host_id = ? AND host_slot <> ? LIMIT 100',
    [hostId, slot],
  );
  for (const row of docColumnMismatch) {
    if (typeof row.session_id === 'string') mismatchSessions.add(row.session_id);
  }

  // D12-d: the ledger column disagrees with the slot encoded in the rowid.
  // The `CHECK (fts_rowid >= 0)` is what keeps SQL truncation and JS `floor`
  // identical (negative values would make them disagree, §10.3).
  const rowidMismatch = await exec.all<{ fts_rowid: unknown; session_id: unknown }>(
    'SELECT fts_rowid, session_id FROM search_docs WHERE host_id = ? AND host_slot <> ' +
      '(fts_rowid - fts_rowid % 1099511627776) / 1099511627776 LIMIT 100',
    [hostId],
  );
  for (const row of rowidMismatch) {
    if (typeof row.session_id === 'string') mismatchSessions.add(row.session_id);
  }
  // c and d overlap (a wrong column usually disagrees with both); count the
  // affected *rows* once, not once per check.
  const mismatchedRowids = new Set<number>();
  for (const row of docColumnMismatch) mismatchedRowids.add(Number(row.fts_rowid));
  for (const row of rowidMismatch) mismatchedRowids.add(Number(row.fts_rowid));
  mismatchRows += mismatchedRowids.size;

  if (registrationDefect || mismatchRows > 0) {
    result.slotMismatch = true;
    result.slotMismatchRows = mismatchRows + (registrationDefect ? 1 : 0);
    const docsTotal = await count(
      exec,
      'SELECT count(*) AS n FROM search_docs WHERE host_id = ?',
      [hostId],
    );
    const partsTotal = await count(
      exec,
      "SELECT count(*) AS n FROM parts WHERE host_id = ? AND text IS NOT NULL AND text <> ''",
      [hostId],
    );
    const total = Math.max(1, docsTotal > 0 ? docsTotal : partsTotal);
    const systemic = registrationDefect || mismatchRows > total * RECONCILE_SLOT_MISMATCH_RATIO;
    if (systemic) {
      // > 0.1%: a single-source violation; rebuilding would just reproduce it.
      await setHostIndexable(exec, hostId, false);
      result.pausedReason = 'slot-mismatch';
    } else {
      for (const session of mismatchSessions) pending.add(session);
      await markSessionsPending(exec, hostId, pending, now);
    }
    result.pendingSessions = [...pending];
    return result;
  }

  /* --------------------------------------------- building gate (C18) */
  const buildingCount = await count(
    exec,
    "SELECT count(*) AS n FROM search_sessions WHERE host_id = ? AND status = 'building'",
    [hostId],
  );
  if (buildingCount > 0) {
    // A rebuild in progress legitimately moves the counts; judging it would
    // count a transient as a defect (C18 says the counter, not an error).
    result.skippedBuilding = true;
    return result;
  }

  /* ------------------------------------------------------- D4 (ledger) */
  // `search_sessions.fts_rows` is the ledger's memory of what it wrote. If it
  // disagrees with `search_docs`, a ledger row was lost (the "ledger ⊃ FTS / FTS
  // ⊃ ledger" case that the count-only trigger would otherwise misread as a
  // pure orphan). Rebuilding those sessions restores the lost rows.
  const drift = await exec.all<{ session_id: unknown; fts_rows: unknown; n: unknown }>(
    'SELECT s.session_id AS session_id, s.fts_rows AS fts_rows, count(d.fts_rowid) AS n ' +
      'FROM search_sessions s LEFT JOIN search_docs d ' +
      'ON d.host_id = s.host_id AND d.session_id = s.session_id ' +
      'WHERE s.host_id = ? GROUP BY s.session_id HAVING s.fts_rows <> count(d.fts_rowid)',
    [hostId],
  );
  for (const row of drift) {
    if (typeof row.session_id !== 'string') continue;
    pending.add(row.session_id);
    const want = Number(row.fts_rows ?? 0);
    const have = Number(row.n ?? 0);
    if (want > have) result.missing += want - have;
  }
  if (pending.size > 0) {
    await markSessionsPending(exec, hostId, pending, now);
  }

  /* ------------------------------------------------------------ D3 */
  const ftsCount = await count(
    exec,
    'SELECT count(*) AS n FROM parts_fts WHERE rowid >= ? AND rowid < ?',
    [lo, hi],
  );
  const docsCount = await count(
    exec,
    'SELECT count(*) AS n FROM search_docs WHERE host_slot = ?',
    [slot],
  );
  if (ftsCount === docsCount && result.missing === 0) {
    // In sync (the common case): no work. No tolerance parameter exists here —
    // equality is equality; the branch is "nothing to do", not "small enough".
    result.pendingSessions = [...pending];
    return result;
  }

  /* ------------------------------------------------- D10 / D11 streams */
  const buildingRowids = (
    await exec.all<{ fts_rowid: unknown }>(
      'SELECT d.fts_rowid AS fts_rowid FROM search_docs d ' +
        'JOIN search_sessions s ON s.host_id = d.host_id AND s.session_id = d.session_id ' +
        "WHERE d.host_id = ? AND s.status = 'building'",
      [hostId],
    )
  )
    .map((row) => Number(row.fts_rowid))
    .filter((n) => Number.isSafeInteger(n));

  let p = lo - 1;
  for (;;) {
    const ftsRows = (
      await exec.all<{ rid: unknown }>(
        'SELECT rowid AS rid FROM parts_fts WHERE rowid > ? AND rowid < ? ORDER BY rowid LIMIT ?',
        [p, hi, N],
      )
    )
      .map((row) => Number(row.rid))
      .filter((n) => Number.isSafeInteger(n));
    const ledgerRows = (
      await exec.all<{ rid: unknown }>(
        'SELECT fts_rowid AS rid FROM search_docs WHERE host_slot = ? AND fts_rowid > ? ' +
          'AND fts_rowid < ? ORDER BY fts_rowid LIMIT ?',
        [slot, p, hi, N],
      )
    )
      .map((row) => Number(row.rid))
      .filter((n) => Number.isSafeInteger(n));
    if (ftsRows.length === 0 && ledgerRows.length === 0) break;

    const diff = reconcileDiff(ftsRows, ledgerRows, {
      LO: p,
      HI: hi,
      N,
      buildingRowids,
    });
    result.iterations += diff.iterations;
    options.onBatch?.(diff);

    if (diff.deleted.length > 0) {
      await deleteOrphans(exec, diff.deleted);
      result.deleted += diff.deleted.length;
    }
    if (diff.missing.length > 0) {
      const sessions = await sessionsForRowids(exec, diff.missing);
      for (const session of sessions) pending.add(session);
      result.missing += diff.missing.length;
      if (sessions.size > 0) await markSessionsPending(exec, hostId, sessions, now);
    }

    if (diff.pFts <= p) break;
    p = diff.pFts;
  }

  result.pendingSessions = [...pending];
  return result;
}

/* -------------------------------------------------------- D13 sweep */

export interface SweepOrphanSlotsOptions {
  /** `[0, maxSlots)`; production is `MAX_SLOTS` (1024). */
  maxSlots: number;
  /** Sweep one slot only (the `deleteHost` fast path). */
  slot?: number;
}

export interface SweepOrphanSlotsResult {
  /** Slots that had any residue and were cleaned. */
  swept: number;
  /** Tombstoned hosts fully cleaned this pass. */
  reclaimed: number;
  /** Dead slots whose `parts` business rows outlived the index (warn only). */
  orphanParts: number;
  /** Host rows dropped because all three counts reached zero. */
  removedHosts: string[];
  /**
   * How many candidate slots/rows the probe returned (T624 §4). `0` is the
   * "nothing to do" answer a caller may memoise — the probe is one statement and
   * the only one a clean database sends.
   */
  candidates: number;
}

/**
 * The D13 candidate probe — **one statement for the whole slot space** (T624 §4).
 *
 * What a sweep can possibly have to do:
 *
 *   * a tombstoned host (`deleting_at` set) — `deleteHost` phase 1 committed and
 *     its slot may still own FTS/ledger/`parts` rows, plus the `hosts` row
 *     itself;
 *   * an **orphan slot** — the allocator (`search_slots`) knows a slot whose
 *     `hosts` row is gone or tombstoned. `search_slots` is written in the *same
 *     transaction* as the FTS rows and `search_docs` rows (`search-indexer`'s
 *     `write`), so it is a superset of both: a slot with index rows and no
 *     allocator row is not a state this package can produce. That is what lets
 *     the probe skip `SELECT DISTINCT host_slot FROM search_docs` and
 *     `SELECT DISTINCT rowid/2**40 FROM parts_fts` — on 120k rows those are
 *     full scans of the ledger and of the FTS b-tree, per tick, and both would
 *     be answering a question `search_slots` already answered.
 *
 * The old shape walked `[0, maxSlots)` and sent one `SELECT hosts` + up to three
 * counts **per slot**: 1024 slots ≈ 4096 statements per tick, nearly all about
 * numbers that never held a row. This is two tiny reads (the registry, and the
 * allocator's one-row-per-host table) that SQLite runs as one statement.
 *
 * `NOT EXISTS (… deleting_at IS NULL)` keeps live hosts out: their index and
 * business rows are D3/D10's business, not a sweep's.
 */
const CANDIDATE_SQL =
  'SELECT h.host_id AS host_id, h.slot AS slot, 1 AS deleting ' +
  'FROM hosts h WHERE h.deleting_at IS NOT NULL ' +
  'UNION ' +
  'SELECT NULL AS host_id, s.slot AS slot, 0 AS deleting ' +
  'FROM search_slots s WHERE s.slot >= 0 AND NOT EXISTS (' +
  '  SELECT 1 FROM hosts h WHERE h.slot = s.slot AND h.deleting_at IS NULL' +
  ')';

/**
 * D13: sweep slots that have index rows but no live `hosts` row (§14.2).
 *
 * Runs unconditionally inside the caller's transaction. It is idempotent and is
 * also `deleteHost`'s crash recovery: a tombstone (`deleting_at NOT NULL`) is
 * the entry point after an interrupted delete. Business `parts` are deleted
 * **only** for a tombstoned host — an index sweep must never be a data-loss
 * path.
 */
export async function sweepOrphanSlots(
  exec: SqlExecutor,
  options: SweepOrphanSlotsOptions,
): Promise<SweepOrphanSlotsResult> {
  const result: SweepOrphanSlotsResult = {
    swept: 0,
    reclaimed: 0,
    orphanParts: 0,
    removedHosts: [],
    candidates: 0,
  };
  if (options.slot !== undefined) {
    // The `deleteHost` fast path: one known slot, no probe.
    const slot = Math.max(0, Math.floor(options.slot));
    result.candidates = 1;
    const host = await exec.get<{ host_id: unknown; deleting_at: unknown }>(
      'SELECT host_id, deleting_at FROM hosts WHERE slot = ? AND slot >= 0',
      [slot],
    );
    const hostId = typeof host?.host_id === 'string' ? host.host_id : null;
    const deleting = host !== undefined && host.deleting_at !== null && host.deleting_at !== undefined;
    if (hostId !== null && !deleting) return result;
    await sweepSlot(exec, slot, { hostId, deleting }, result);
    return result;
  }

  const rows = await exec.all<{ host_id: unknown; slot: unknown; deleting: unknown }>(CANDIDATE_SQL);
  result.candidates = rows.length;
  // Merge the two arms by slot: a tombstoned host is also an orphan slot, and
  // sweeping it twice would only repeat the same deletes.
  const bySlot = new Map<number, { hostId: string | null; deleting: boolean }>();
  const slotless: string[] = [];
  for (const row of rows) {
    const hostId = typeof row.host_id === 'string' ? row.host_id : null;
    const deleting = Number(row.deleting) === 1;
    const slot = asInteger(row.slot);
    if (slot === null || slot < 0) {
      // A tombstoned host that never got a slot: no index range to sweep, and
      // `deleteHost`'s phase 1 is atomic, so dropping the row finishes it.
      if (hostId !== null) slotless.push(hostId);
      continue;
    }
    const merged = bySlot.get(slot);
    bySlot.set(slot, {
      hostId: merged?.hostId ?? hostId,
      deleting: (merged?.deleting ?? false) || deleting,
    });
  }
  for (const hostId of slotless) await removeSlotlessHost(exec, hostId, result);
  for (const [slot, entry] of [...bySlot].sort((a, b) => a[0] - b[0])) {
    await sweepSlot(exec, slot, entry, result);
  }
  return result;
}

/** One slot: three counts, then the index side, then (tombstoned only) business rows. */
async function sweepSlot(
  exec: SqlExecutor,
  slot: number,
  entry: { hostId: string | null; deleting: boolean },
  result: SweepOrphanSlotsResult,
): Promise<void> {
  const { hostId, deleting } = entry;
  const lo = slot * RECONCILE_SLOT_SPAN;
  const hi = (slot + 1) * RECONCILE_SLOT_SPAN;
  const f = await count(
    exec,
    'SELECT count(*) AS n FROM parts_fts WHERE rowid >= ? AND rowid < ?',
    [lo, hi],
  );
  const d = await count(exec, 'SELECT count(*) AS n FROM search_docs WHERE host_slot = ?', [slot]);
  const p = await count(exec, 'SELECT count(*) AS n FROM parts WHERE host_slot = ?', [slot]);

  if (f + d + p === 0) {
    if (hostId !== null) {
      await dropHostRows(exec, hostId, slot);
      result.removedHosts.push(hostId);
      result.reclaimed += 1;
      return;
    }
    // An allocator row nobody owns and nothing behind it: drop the row, or the
    // probe would return the same empty candidate on every tick (§4: a clean
    // sweep has to converge to "no candidates", not to "the same 0-row slot").
    await exec.run('DELETE FROM search_slots WHERE slot = ?', [slot]);
    result.swept += 1;
    return;
  }

  // The index side is ours to delete unconditionally.
  await exec.exec(`DELETE FROM parts_fts WHERE rowid >= ${lo} AND rowid < ${hi}`);
  await exec.run('DELETE FROM search_docs WHERE host_slot = ?', [slot]);
  await exec.run('DELETE FROM search_slots WHERE slot = ?', [slot]);
  result.swept += 1;

  if (deleting && hostId !== null) {
    // Only a host that is already being deleted may lose business rows. The
    // predicate is `host_id`, not `host_slot`: a host that wrote before it was
    // given a slot has rows at `SLOT_NONE` (-1), and those are residue too.
    await exec.run('DELETE FROM parts WHERE host_id = ?', [hostId]);
    await dropHostRows(exec, hostId, slot);
    result.removedHosts.push(hostId);
    result.reclaimed += 1;
  } else if (p > 0) {
    // Index with no owner but business rows survive: alert, never delete.
    result.orphanParts += 1;
  }
}

/**
 * Drop a tombstoned host that never had a slot.
 *
 * `deleteHost` deletes the row directly when `slot IS NULL`, so reaching this
 * path means phase 1 committed and the second half did not. Phase 1 is one
 * transaction (business rows + tombstone), so the business side is already gone;
 * the statements below are idempotent clean-up, and they make "three counts
 * zero ⇒ the `hosts` row goes" true for this shape too.
 */
async function removeSlotlessHost(
  exec: SqlExecutor,
  hostId: string,
  result: SweepOrphanSlotsResult,
): Promise<void> {
  await exec.run('DELETE FROM parts WHERE host_id = ?', [hostId]);
  await dropHostRows(exec, hostId, null);
  result.removedHosts.push(hostId);
  result.reclaimed += 1;
}

/**
 * The last step of every reclaimed host: the search ledgers, the allocator row
 * and the registry row. All three are idempotent, so a crash between any two of
 * them is repaired by the next sweep — which is why `deleteHost` may leave a
 * tombstone and why the tombstone is what the probe looks for.
 */
async function dropHostRows(
  exec: SqlExecutor,
  hostId: string,
  slot: number | null,
): Promise<void> {
  await exec.run('DELETE FROM search_sessions WHERE host_id = ?', [hostId]);
  await exec.run('DELETE FROM search_dirty WHERE host_id = ?', [hostId]);
  if (slot !== null) await exec.run('DELETE FROM search_slots WHERE slot = ?', [slot]);
  await exec.run('DELETE FROM hosts WHERE host_id = ? AND deleting_at IS NOT NULL', [hostId]);
}

/* ------------------------------------------------------------- helpers */

/** Mark the given sessions `pending` and dirty, in the caller's transaction. */
export async function markSessionsPending(
  exec: SqlExecutor,
  host: HostId | string,
  sessions: Iterable<string>,
  now: string,
): Promise<void> {
  const list = [...sessions];
  if (list.length === 0) return;
  const hostId = String(host);
  for (let at = 0; at < list.length; at += RECONCILE_DELETE_CHUNK) {
    const chunk = list.slice(at, at + RECONCILE_DELETE_CHUNK);
    const tuples = chunk.map(() => '(?, ?, 1, ?)').join(', ');
    const params: SqlValue[] = [];
    for (const session of chunk) params.push(hostId, session, now);
    await exec.run(
      'INSERT INTO search_dirty (host_id, session_id, rev, marked_at) VALUES ' +
        `${tuples} ON CONFLICT(host_id, session_id) DO UPDATE SET ` +
        'rev = rev + 1, marked_at = excluded.marked_at',
      params,
    );
    const sessionTuples = chunk.map(() => '(?, ?, \'pending\')').join(', ');
    const sessionParams: SqlValue[] = [];
    for (const session of chunk) sessionParams.push(hostId, session);
    await exec.run(
      `INSERT INTO search_sessions (host_id, session_id, status) VALUES ${sessionTuples} ` +
        "ON CONFLICT(host_id, session_id) DO UPDATE SET status = 'pending'",
      sessionParams,
    );
  }
}

/** Delete the given rowids from FTS **and** the ledger, FTS first (§10.3 ④). */
export async function deleteOrphans(exec: SqlExecutor, rowids: readonly number[]): Promise<void> {
  for (let at = 0; at < rowids.length; at += RECONCILE_DELETE_CHUNK) {
    const chunk = rowids.slice(at, at + RECONCILE_DELETE_CHUNK);
    if (chunk.length === 0) continue;
    for (const rid of chunk) {
      if (!Number.isSafeInteger(rid) || rid < 0) {
        throw new Error(`search-reconcile: refusing to delete non-rowid ${rid}`);
      }
    }
    const list = chunk.join(', ');
    // `exec()`, never `run()`: the design measured the contentless-delete path
    // throwing/rolling back oddly through the parameterised write method.
    await exec.exec(`DELETE FROM parts_fts WHERE rowid IN (${list})`);
    await exec.exec(`DELETE FROM search_docs WHERE fts_rowid IN (${list})`);
  }
}

/** The sessions that own a set of ledger rowids (D11's rowid → session map). */
export async function sessionsForRowids(
  exec: SqlExecutor,
  rowids: readonly number[],
): Promise<Set<string>> {
  const sessions = new Set<string>();
  for (let at = 0; at < rowids.length; at += RECONCILE_DELETE_CHUNK) {
    const chunk = rowids.slice(at, at + RECONCILE_DELETE_CHUNK);
    if (chunk.length === 0) continue;
    const rows = await exec.all<{ session_id: unknown }>(
      `SELECT session_id FROM search_docs WHERE fts_rowid IN (${chunk.map(() => '?').join(', ')})`,
      chunk,
    );
    for (const row of rows) if (typeof row.session_id === 'string') sessions.add(row.session_id);
  }
  return sessions;
}

/** `hosts.doc.indexable = false` — D12's systemic verdict (§10.3). */
async function setHostIndexable(exec: SqlExecutor, hostId: string, indexable: boolean): Promise<void> {
  const row = await exec.get<{ doc: unknown }>('SELECT doc FROM hosts WHERE host_id = ?', [hostId]);
  // No initialiser: both the `try` and the `catch` assign before the read.
  let doc: Record<string, unknown>;
  try {
    doc = row?.doc ? (JSON.parse(String(row.doc)) as Record<string, unknown>) : {};
  } catch {
    doc = {};
  }
  doc.indexable = indexable;
  await exec.run('UPDATE hosts SET doc = ? WHERE host_id = ?', [JSON.stringify(doc), hostId]);
}

async function count(exec: SqlExecutor, sql: string, params: readonly SqlValue[]): Promise<number> {
  const row = await exec.get<{ n: unknown }>(sql, params);
  return Number(row?.n ?? 0);
}

/** An integer column, or `null` (`NULL` = never assigned). */
function asInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return null;
}
