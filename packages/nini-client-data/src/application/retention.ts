/**
 * `retention` (application) — **deletion semantics, and the executor that makes
 * "deleted" mean "physically gone"** (T624).
 *
 * Before this module a tombstone was only a read filter (`isTombstone` in
 * `domain/scan.ts`): the row stayed in `parts` with its text, was still copied
 * into `parts_fts`, and every child row of a deleted session/message kept
 * pointing at a parent that no longer rendered. "Delete" grew the database.
 *
 * ## Scope: which tombstones this module physically removes
 *
 *   * `parts` — its **own** tombstone (`part.updated` with `deleted: 1`), after
 *     both watermarks. This is the row that carries text, so it is the one whose
 *     removal actually shrinks the database (and the trigram file, via
 *     `search_docs` + `parts_fts`).
 *   * the children of a tombstoned `sessions` / `messages` row — the event
 *     cascade above.
 *   * the `sessions` / `messages` tombstones themselves are **kept**. They carry
 *     no text (one row per deleted entity) and they are the only durable record
 *     that a deletion happened, which is what makes an out-of-order child
 *     arriving after the cascade still removable. Purging them would turn every
 *     late child into an "orphan" that needs the two watermarks to disappear.
 *
 * `message.deleted` does **not** delete the message's `parts`: a part is purged
 * by its own tombstone (the card's coverage table), and a `message_id` scan is
 * not indexed on purpose (`parts_host_message` was removed on measurement,
 * T628). If the server ever stops tombstoning parts individually, the cascade
 * list in this file is the one place to add them.
 *
 * ## The three rules this file exists for (do not relax any of them)
 *
 *   1. **A cascade is driven by a server deletion event, and by nothing else.**
 *      `session.deleted` / `message.deleted` arrive as a tombstone `put` in a
 *      `commitEvents` batch (`application/event-apply.ts`). The tombstone row is
 *      the durable trace, so the cascade may be applied later than the event
 *      (the writer only records the key in memory — the write path is not
 *      allowed one extra statement, T631), but it is applied **because an event
 *      said so**, never because a row looked up and found nothing.
 *
 *   2. **No guessing cascade.** A child row whose parent is *absent* is **not**
 *      evidence of a deletion. Sync is out of order: `part.updated` may arrive
 *      before `message.created`, a child before its parent, and that is a normal
 *      intermediate state. Deleting children on "parent missing" therefore
 *      turns normal sync into data loss. The fallback path (rule 3) is the only
 *      place where an absent parent can lead to a delete, and it only fires
 *      once **both** watermarks have passed.
 *
 *   3. **Without an event, only `orphan + grace period + watermark`.** A child
 *      whose parent row is absent is deleted only when
 *        (a) its `updated_at` is older than the retention period (time
 *            watermark), **and**
 *        (b) the local stream has moved at least `seqLead` sequences past the
 *            row (applied_seq watermark).
 *      Both, not either: see the comment on `DELETED_ROWS_RETENTION_MS`.
 *
 * ## The retention default, and why it is a pair of numbers
 *
 * `DELETED_ROWS_RETENTION_MS` = **7 days** and `DELETED_ROWS_SEQ_LEAD` =
 * **4096** (the dedupe table's default capacity). The reason they must be a
 * pair:
 *
 *   * Time alone is not enough. A device that was offline for three days comes
 *     back with tombstones whose timestamps are older than any short retention
 *     window, while its `applied_seq` has not moved at all. Those tombstones are
 *     exactly the deletions it has **not** reconciled yet; a time-only policy
 *     would drop them the moment the process reopens — the first thing it does
 *     after coming back online. The scan would then see a database with no
 *     record of the deletions and no way to tell "deleted" from "never seen".
 *   * Seven days is the longest realistic reconnect/replay window (a phone left
 *     in a drawer for a week), so nothing that a returning device could still
 *     need is dropped inside it.
 *   * 4096 is the size of the applier's dedupe table (`EventApplier`,
 *     `dedupeLimit`). Once the local stream has moved 4096 events past the row's
 *     own `server_seq`, a replay of that frame is either still in the dedupe
 *     table (first line of defence) or outside the server's replay window in
 *     practice, so the tombstone is no longer the only copy of "this was
 *     deleted".
 *
 * A row with `server_seq <= 0` is **purely local** — it never travelled on the
 * event stream, so no replay can resurrect it and the seq gate is vacuous.
 *
 * ## Cost: a bounded cursor, not a scan per tick
 *
 * There is no index on `doc.deleted` (schema.sql may not gain one: DDL is
 * frozen this slice), so finding tombstones is a scan of the host partition.
 * The executor therefore pages **by `rowid`** with a keyset cursor, at most
 * `batchRows` (500) rows and `maxBatches` batches per call, and keeps the cursor
 * in the caller (`PurgeCursor`) so a crash simply resumes from the store of the
 * last committed batch. A full cycle over a 120k-row host costs `120k/500 = 240`
 * batches spread over as many background runs — it is a reclaimer, not a
 * latency path. `parts` additionally prefilters with `doc LIKE '%"deleted":1%'`
 * so JS does not `JSON.parse` every row; the JSON check below stays
 * authoritative (a text that happens to contain that substring only costs a
 * parse).
 *
 * ## Interruptible, resumable, idempotent
 *
 * Every deletion is a pure function of the rows currently in the table:
 * `DELETE … WHERE storage_key IN (…)` on rows that were just read in the same
 * pass. Rerunning it after a kill re-reads whatever is left and deletes what is
 * still eligible — no row is deleted twice (it is gone) and no row is skipped
 * (it is still there). Nothing is journalled, so there is nothing to repair.
 */

import type { SqlExecutor } from '../infrastructure/sqlite/executor';
import { decodeVector, encodeVector, l2norm, meanRemove } from './semantic-vectors';

/** Wall-clock watermark of the deletion retention. See the header for why 7 days. */
export const DELETED_ROWS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * `applied_seq` watermark: the local stream must lead the row's `server_seq` by
 * this many events. 4096 is the applier's dedupe capacity — see the header.
 */
export const DELETED_ROWS_SEQ_LEAD = 4096;

/** Rows per statement (§T624: a purge batch deletes at most 500 rows). */
export const PURGE_BATCH_ROWS = 500;

/** Batches per background call; the rest waits for the next run. */
export const PURGE_MAX_BATCHES_PER_RUN = 8;

/** How often the background segment should run (storage wires this to a timer). */
export const PURGE_INTERVAL_MS = 15 * 60 * 1000;

/** The stores this module may physically delete rows from. */
export type PurgeStore =
  'parts' | 'favorites' | 'turns' | 'queue_items' | 'drafts' | 'read_cursors' | 'scroll_anchors';

/** The parent each child store is judged against (card T624's coverage list). */
interface ChildSpec {
  store: PurgeStore;
  parent: 'messages' | 'sessions';
  /**
   * The child column holding the parent's business key, or `null` when the
   * table has no such column (`scroll_anchors` keys on `anchor_key`; its
   * `session_id` lives in `doc`).
   */
  column: string | null;
}

/**
 * `favorites` and `turns` hang off a message; the rest hang off a session.
 * `parts` is deliberately **not** in this list: its tombstone is its own event
 * (`part.updated` with `deleted: 1`) and its cascade parent is a message, which
 * `#drainMessageCascade` handles.
 */
const CHILD_SPECS: readonly ChildSpec[] = [
  { store: 'favorites', parent: 'messages', column: 'message_id' },
  { store: 'turns', parent: 'messages', column: 'message_id' },
  { store: 'queue_items', parent: 'sessions', column: 'session_id' },
  { store: 'drafts', parent: 'sessions', column: 'session_id' },
  { store: 'read_cursors', parent: 'sessions', column: 'session_id' },
  { store: 'scroll_anchors', parent: 'sessions', column: null },
];

/** Session-children deleted **immediately** by `session.deleted` (event authority). */
const SESSION_CASCADE_STORES: readonly PurgeStore[] = [
  'queue_items',
  'drafts',
  'read_cursors',
  'scroll_anchors',
];

/** Message-children deleted **immediately** by `message.deleted` (event authority). */
const MESSAGE_CASCADE_STORES: readonly PurgeStore[] = ['favorites', 'turns'];

/** Every store the executor may delete from, in the order work is done. */
export const PURGE_STORES: readonly PurgeStore[] = [
  'parts',
  ...CHILD_SPECS.map((spec) => spec.store),
];

/** Per-store rowid keyset; `0` = "this store's cycle starts at the beginning". */
export type PurgeCursor = Partial<Record<PurgeStore, number>>;

/** Rows the writer saw become tombstones — drained first, no scan needed. */
export interface CascadeHints {
  sessions?: Iterable<string>;
  messages?: Iterable<string>;
}

export interface PurgeHostOptions {
  /** The host partition this run is about (purge is per host, like every read). */
  host: string;
  /** Wall clock (ISO). Injected by the caller, never read from the OS here. */
  now: string;
  /** `stream_cursors.applied_seq` of this host — the second watermark. */
  appliedSeq: number;
  /**
   * `stream_cursors.mode`. Not a gate (the per-row seq gate is), only the
   * observability reason: a non-`live` stream is why a purge may be unable to
   * retire rows even though the clock says it could.
   */
  mode?: string | null;
  retentionMs?: number;
  seqLead?: number;
  batchRows?: number;
  maxBatches?: number;
  cursor?: PurgeCursor;
  /** `true` when the search side exists: purged parts must leave `parts_fts`. */
  searchSide?: boolean;
  cascade?: CascadeHints;
}

export interface PurgeHostResult {
  /** Rows physically deleted, per store (tombstones + orphans + cascades). */
  purged: Record<PurgeStore, number>;
  /** The subset deleted because an event named their parent. */
  cascaded: Record<PurgeStore, number>;
  /** The subset deleted through the orphan path (absent parent, both watermarks). */
  orphaned: Record<PurgeStore, number>;
  /** `parts_fts` + `search_docs` rows removed alongside the purged parts. */
  indexRows: number;
  /** Sessions whose ledger now disagrees and must be rebuilt (dirty + notify). */
  dirtySessions: string[];
  /** Where the next run of this host continues (per store). */
  cursor: PurgeCursor;
  /** Cascade hints that could not be drained inside this run's budget. */
  pendingCascade: { sessions: string[]; messages: string[] };
  /** Stores whose cycle did not finish this run (1 batch short ⇒ still true). */
  openCycles: number;
  /** `pendingCascade` size + `openCycles`: the "cannot keep up" gauge. */
  lag: number;
  /** Batches actually spent this run. */
  batches: number;
  pausedReason: string | null;
}

type Doc = Record<string, unknown>;

const zeroCounts = (): Record<PurgeStore, number> => ({
  parts: 0,
  favorites: 0,
  turns: 0,
  queue_items: 0,
  drafts: 0,
  read_cursors: 0,
  scroll_anchors: 0,
});

/**
 * Purge one host partition, inside the caller's transaction.
 *
 * The caller (`SqliteStorage#runPurge`) owns `begin()/commit()`: this function
 * only issues statements, exactly like `reconcileHost` / `sweepOrphanSlots`.
 * Order matters:
 *
 *   1. **cascades** (event authority) — a tombstoned session/message deletes
 *      its children now, with no time gate: the event is the truth;
 *   2. **`parts` tombstones** — retention + seq gate, and the index rows go
 *      with them;
 *   3. **child sweeps** — for each child store, a bounded keyset pass decides
 *      per row: parent tombstoned ⇒ cascade, parent absent ⇒ orphan (both
 *      watermarks), parent live ⇒ keep.
 */
export async function purgeDeletedRows(
  exec: SqlExecutor,
  options: PurgeHostOptions,
): Promise<PurgeHostResult> {
  const host = String(options.host);
  const nowMs = Date.parse(options.now);
  const retentionMs = Math.max(0, options.retentionMs ?? DELETED_ROWS_RETENTION_MS);
  const seqLead = Math.max(0, Math.floor(options.seqLead ?? DELETED_ROWS_SEQ_LEAD));
  const batchRows = clampBatch(options.batchRows ?? PURGE_BATCH_ROWS);
  const appliedSeq = Number.isFinite(options.appliedSeq) ? Math.max(0, options.appliedSeq) : 0;
  let budget = Math.max(0, Math.floor(options.maxBatches ?? PURGE_MAX_BATCHES_PER_RUN));
  const searchSide = options.searchSide === true;
  const cursor: PurgeCursor = { ...(options.cursor ?? {}) };

  const purged = zeroCounts();
  const cascaded = zeroCounts();
  const orphaned = zeroCounts();
  const dirtySessions = new Set<string>();
  let indexRows = 0;
  let batches = 0;
  let openCycles = 0;
  // One probe per run, not per batch: a database whose semantic search was never
  // used pays a single `LIMIT 1` and then the purge path is unchanged. When the
  // table does have rows, the cleanup below is batch-bounded like everything else.
  const vectorsPresent = (await exec.get('SELECT 1 AS one FROM part_vectors LIMIT 1')) !== undefined;

  const rate = {
    nowMs,
    retentionMs,
    seqLead,
    appliedSeq,
  };

  /* ---------------------------------------------- 1. event-driven cascades */
  // A hint is a latency optimisation, not a fact: the transaction that wrote the
  // tombstone may have rolled back, and a session may have been re-created. So
  // every hint is re-verified against the row it names **before** a child is
  // deleted — the enduring rule is "a cascade is a tombstone row's doing".
  const sessionHints = await filterTombstoned(
    exec,
    'sessions',
    host,
    [...(options.cascade?.sessions ?? [])],
    batchRows,
  );
  const messageHints = [...(options.cascade?.messages ?? [])];
  const pendingSessions: string[] = [];
  const pendingMessages: string[] = [];

  for (const sessionId of sessionHints) {
    if (budget <= 0) {
      pendingSessions.push(sessionId);
      continue;
    }
    for (const store of SESSION_CASCADE_STORES) {
      if (budget <= 0) break;
      const spent = await deleteSessionChildren(exec, host, store, sessionId, batchRows, () => {
        if (budget <= 0) return false;
        budget -= 1;
        batches += 1;
        return true;
      });
      purged[store] += spent;
      cascaded[store] += spent;
    }
    if (budget <= 0) pendingSessions.push(sessionId);
  }

  for (const messageId of messageHints) {
    if (budget <= 0) {
      pendingMessages.push(messageId);
      continue;
    }
    const message = await readMessageParent(exec, host, messageId);
    if (message === null || !message.tombstone) continue; // not a deletion event: no cascade
    for (const store of MESSAGE_CASCADE_STORES) {
      if (budget <= 0) break;
      const spent = await deleteMessageChildren(exec, host, store, messageId, batchRows, () => {
        if (budget <= 0) return false;
        budget -= 1;
        batches += 1;
        return true;
      });
      purged[store] += spent;
      cascaded[store] += spent;
    }
    if (budget <= 0) pendingMessages.push(messageId);
  }

  /* --------------------------------------------- 2. `parts` tombstones */
  {
    const outcome = await sweepParts(exec, host, {
      cursor: cursor.parts ?? 0,
      batchRows,
      searchSide,
      vectorsPresent,
      now: options.now,
      rate,
      budgetLeft: () => budget,
      spend: () => {
        budget -= 1;
        batches += 1;
      },
      onDeleted: (n, index) => {
        purged.parts += n;
        indexRows += index;
      },
      dirtySessions,
    });
    cursor.parts = outcome.cursor;
    if (!outcome.complete) openCycles += 1;
  }

  /* ---------------------------------------------- 3. child sweeps */
  for (const spec of CHILD_SPECS) {
    const outcome = await sweepChildren(exec, host, spec, {
      cursor: cursor[spec.store] ?? 0,
      batchRows,
      rate,
      budgetLeft: () => budget,
      spend: () => {
        budget -= 1;
        batches += 1;
      },
      onDeleted: (kind, n) => {
        purged[spec.store] += n;
        if (kind === 'cascade') cascaded[spec.store] += n;
        else orphaned[spec.store] += n;
      },
    });
    cursor[spec.store] = outcome.cursor;
    if (!outcome.complete) openCycles += 1;
  }

  const lag = pendingSessions.length + pendingMessages.length + openCycles;
  const pausedReason =
    options.mode !== undefined && options.mode !== null && options.mode !== 'live'
      ? 'stream-lagging'
      : lag > 0
        ? 'budget-exhausted'
        : null;

  return {
    purged,
    cascaded,
    orphaned,
    indexRows,
    dirtySessions: [...dirtySessions],
    cursor,
    pendingCascade: { sessions: pendingSessions, messages: pendingMessages },
    openCycles,
    lag,
    batches,
    pausedReason,
  };
}

/* ---------------------------------------------------------------- internals */

interface RetentionRate {
  nowMs: number;
  retentionMs: number;
  seqLead: number;
  appliedSeq: number;
}

/** The doc's `updated_at` parsed, or `null` when absent/unreadable. */
function ageOf(doc: Doc): number | null {
  const at = Date.parse(String(doc.updated_at ?? ''));
  return Number.isFinite(at) ? at : null;
}

/**
 * The **dual watermark**, as one predicate. Both halves are required; the
 * header explains why time alone loses a returning device's deletions.
 */
function watermarksPassed(doc: Doc, rate: RetentionRate): boolean {
  const at = ageOf(doc);
  // An unreadable age is "cannot prove it is old enough" ⇒ keep.
  if (at === null) return false;
  if (at > rate.nowMs - rate.retentionMs) return false;
  const seq =
    typeof doc.server_seq === 'number' && Number.isFinite(doc.server_seq) ? doc.server_seq : 0;
  // `server_seq <= 0` = a purely local row: no stream frame can replay it.
  if (seq <= 0) return true;
  return rate.appliedSeq - seq >= rate.seqLead;
}

/** `true` for a row whose own document says it is a tombstone. */
function isTombstone(doc: Doc): boolean {
  return doc.deleted === 1;
}

/**
 * The `parts` arm: every row of this host whose document is a tombstone and
 * whose two watermarks have passed. Paged by `rowid`, one statement per batch,
 * and the batch deletes at most `batchRows` rows.
 */
async function sweepParts(
  exec: SqlExecutor,
  host: string,
  context: {
    cursor: number;
    batchRows: number;
    searchSide: boolean;
    /** `true` when the database has any part vector at all (checked once per run). */
    vectorsPresent: boolean;
    now: string;
    rate: RetentionRate;
    budgetLeft: () => number;
    spend: () => void;
    onDeleted: (rows: number, indexRows: number) => void;
    dirtySessions: Set<string>;
  },
): Promise<{ cursor: number; complete: boolean }> {
  let cursor = context.cursor;
  for (;;) {
    if (context.budgetLeft() <= 0) return { cursor, complete: false };
    // The `LIKE` is only a prefilter (there is no index on `doc.deleted`): it
    // keeps `JSON.parse` off the rows that cannot be tombstones, and the JSON
    // check below is what decides. A text that contains the substring costs one
    // parse and is then kept.
    const rows = await exec.all<{
      rid: unknown;
      storage_key: unknown;
      session_id: unknown;
      doc: unknown;
    }>(
      'SELECT rowid AS rid, storage_key, session_id, doc FROM parts ' +
        'WHERE host_id = ? AND rowid > ? AND doc LIKE \'%"deleted":1%\' ' +
        'ORDER BY rowid LIMIT ?',
      [host, cursor, context.batchRows],
    );
    if (rows.length === 0) return { cursor: 0, complete: true };
    context.spend();
    // The cursor advances by the **statement's** rows, not by the eligible ones:
    // a row whose document cannot be parsed must not stall the sweep forever.
    cursor = safeMax(cursor, ...rows.map((row) => Number(row.rid)));
    const eligible: Array<{ key: string; sessionId: string | null }> = [];
    for (const row of rows) {
      const doc = parseDoc(row.doc);
      if (doc === null || !isTombstone(doc) || !watermarksPassed(doc, context.rate)) continue;
      eligible.push({
        key: String(row.storage_key),
        sessionId: typeof row.session_id === 'string' ? row.session_id : null,
      });
    }
    if (eligible.length > 0) {
      const index = await deletePartsRows(
        exec,
        host,
        context.searchSide,
        eligible,
        context.vectorsPresent,
        context.now,
      );
      for (const row of eligible)
        if (row.sessionId !== null) context.dirtySessions.add(row.sessionId);
      context.onDeleted(eligible.length, index);
    }
    if (rows.length < context.batchRows) return { cursor: 0, complete: true };
  }
}

/**
 * One child store: read a batch by `rowid`, resolve its parents **in one
 * statement**, decide in JS, delete the eligible subset in one statement.
 *
 * `cascade` = the parent exists and is a tombstone (an event said so) ⇒ delete
 * now. `orphan` = the parent row is absent **and** both watermarks passed ⇒
 * delete. A live parent ⇒ keep. This is the only place where an absent parent
 * can delete anything, and it is exactly the fallback rule 3 of the header.
 */
async function sweepChildren(
  exec: SqlExecutor,
  host: string,
  spec: ChildSpec,
  context: {
    cursor: number;
    batchRows: number;
    rate: RetentionRate;
    budgetLeft: () => number;
    spend: () => void;
    onDeleted: (kind: 'cascade' | 'orphan', rows: number) => void;
  },
): Promise<{ cursor: number; complete: boolean }> {
  let cursor = context.cursor;
  const parentTable = spec.parent;
  for (;;) {
    if (context.budgetLeft() <= 0) return { cursor, complete: false };
    const columns =
      spec.column === null
        ? 'rowid AS rid, storage_key, doc'
        : `rowid AS rid, storage_key, ${spec.column} AS parent_key, doc`;
    const rows = await exec.all<{
      rid: unknown;
      storage_key: unknown;
      parent_key?: unknown;
      doc: unknown;
    }>(
      `SELECT ${columns} FROM ${spec.store} WHERE host_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`,
      [host, cursor, context.batchRows],
    );
    if (rows.length === 0) return { cursor: 0, complete: true };

    // The cursor advances by the statement's rows (see `sweepParts`).
    cursor = safeMax(cursor, ...rows.map((row) => Number(row.rid)));
    context.spend();
    const usable: Array<{ key: string; parentKey: string | null; doc: Doc }> = [];
    for (const row of rows) {
      const doc = parseDoc(row.doc);
      if (doc === null) continue;
      const parentKey =
        spec.column === null
          ? typeof doc.session_id === 'string'
            ? doc.session_id
            : null
          : typeof row.parent_key === 'string'
            ? row.parent_key
            : null;
      usable.push({ key: String(row.storage_key), parentKey, doc });
    }

    // One statement resolves every parent of the batch (they are `<host>:<id>`
    // keys, addressed by primary key).
    const parentKeys = [
      ...new Set(usable.map((row) => row.parentKey).filter((k): k is string => k !== null)),
    ];
    const parents = new Map<string, Doc | null>();
    if (parentKeys.length > 0) {
      const physical = parentKeys.map((key) => `${host}:${key}`);
      const rowsOfParent = await exec.all<{ storage_key: unknown; doc: unknown }>(
        `SELECT storage_key, doc FROM ${parentTable} ` +
          `WHERE storage_key IN (${physical.map(() => '?').join(', ')})`,
        physical,
      );
      for (const row of rowsOfParent) parents.set(String(row.storage_key), parseDoc(row.doc));
    }

    const eligible: Array<{ key: string; kind: 'cascade' | 'orphan' }> = [];
    for (const row of usable) {
      if (row.parentKey === null) continue; // no reference → nothing to judge
      const physical = `${host}:${row.parentKey}`;
      if (parents.has(physical)) {
        const parent = parents.get(physical) as Doc | null;
        if (parent !== null && isTombstone(parent))
          eligible.push({ key: row.key, kind: 'cascade' });
        continue; // a live parent: keep
      }
      // Parent row absent. Only the fallback rule may delete, and only with
      // both watermarks passed — an out-of-order child is normal sync.
      if (watermarksPassed(row.doc, context.rate)) eligible.push({ key: row.key, kind: 'orphan' });
    }

    if (eligible.length > 0) {
      const keys = eligible.map((row) => row.key);
      await exec.run(
        `DELETE FROM ${spec.store} WHERE storage_key IN (${keys.map(() => '?').join(', ')})`,
        keys,
      );
      for (const row of eligible) context.onDeleted(row.kind, 1);
    }
    if (rows.length < context.batchRows) return { cursor: 0, complete: true };
  }
}

/** Delete one message's children (cascade), in batches. */
async function deleteMessageChildren(
  exec: SqlExecutor,
  host: string,
  store: PurgeStore,
  messageId: string,
  batchRows: number,
  spend: () => boolean,
): Promise<number> {
  let total = 0;
  for (;;) {
    if (!spend()) return total;
    const changes = await exec.run(
      `DELETE FROM ${store} WHERE rowid IN (` +
        `SELECT rowid FROM ${store} WHERE host_id = ? AND message_id = ? LIMIT ?)`,
      [host, messageId, batchRows],
    );
    total += Number(changes ?? 0);
    if (Number(changes ?? 0) < batchRows) return total;
  }
}

/**
 * Delete one session's children (cascade), in batches.
 *
 * `scroll_anchors` has no `session_id` column (its key is `anchor_key`, the
 * session lives in `doc`), so its predicate is a `LIKE` over the document with
 * an escaped literal. That can only ever **under**-match (a JSON escape in the
 * id), which keeps the row for the sweep's exact JSON check — never delete the
 * wrong anchor.
 */
async function deleteSessionChildren(
  exec: SqlExecutor,
  host: string,
  store: PurgeStore,
  sessionId: string,
  batchRows: number,
  spend: () => boolean,
): Promise<number> {
  let total = 0;
  for (;;) {
    if (!spend()) return total;
    const changes =
      store === 'scroll_anchors'
        ? await exec.run(
            'DELETE FROM scroll_anchors WHERE rowid IN (' +
              "SELECT rowid FROM scroll_anchors WHERE host_id = ? AND doc LIKE ? ESCAPE '\\' LIMIT ?)",
            [host, likeJsonStringField('session_id', sessionId), batchRows],
          )
        : await exec.run(
            `DELETE FROM ${store} WHERE rowid IN (` +
              `SELECT rowid FROM ${store} WHERE host_id = ? AND session_id = ? LIMIT ?)`,
            [host, sessionId, batchRows],
          );
    total += Number(changes ?? 0);
    if (Number(changes ?? 0) < batchRows) return total;
  }
}

/** The message row a cascade hint needs (`session_id` narrows the `parts` scan). */
async function readMessageParent(
  exec: SqlExecutor,
  host: string,
  messageId: string,
): Promise<{ sessionId: string | null; tombstone: boolean } | null> {
  const row = await exec.get<{ session_id: unknown; doc: unknown }>(
    'SELECT session_id, doc FROM messages WHERE storage_key = ?',
    [`${host}:${messageId}`],
  );
  if (row === undefined) return null;
  const doc = parseDoc(row.doc);
  return {
    sessionId: typeof row.session_id === 'string' ? row.session_id : null,
    tombstone: doc !== null && isTombstone(doc),
  };
}

/**
 * Which of the hinted ids still name a tombstone row of `table`.
 *
 * Batched by 500 keys, and addressed by the primary key (`<host>:<id>`) so a
 * hint never turns into a partition scan. Anything not found, or found alive, is
 * dropped: a rolled-back writer or a later un-delete must not cascade.
 */
async function filterTombstoned(
  exec: SqlExecutor,
  table: 'sessions' | 'messages',
  host: string,
  ids: string[],
  batchRows: number,
): Promise<string[]> {
  if (ids.length === 0) return [];
  const keep: string[] = [];
  for (let at = 0; at < ids.length; at += batchRows) {
    const chunk = ids.slice(at, at + batchRows);
    const physical = chunk.map((id) => `${host}:${id}`);
    const rows = await exec.all<{ storage_key: unknown; doc: unknown }>(
      `SELECT storage_key, doc FROM ${table} ` +
        `WHERE storage_key IN (${physical.map(() => '?').join(', ')})`,
      physical,
    );
    for (const row of rows) {
      const doc = parseDoc(row.doc);
      if (doc === null || !isTombstone(doc)) continue;
      const key = String(row.storage_key);
      keep.push(key.slice(host.length + 1));
    }
  }
  return keep;
}

/**
 * Delete `parts` rows **and** their derived side: index rows (ledger + FTS
 * postings) and, when the database has any, the part/session vectors.
 *
 * The FTS delete goes through `exec()` with validated integers, never `run()`:
 * the contentless-delete path measured in `search-reconcile.deleteOrphans`
 * throws through the parameterised write method. Leaving the postings behind
 * would mean "deleted" still occupies the trigram file — the exact leak this
 * module exists to close.
 *
 * The vector side is the same leak in another table: a vector is computed from
 * the part's text, so deleting the text while keeping the vector is a delete
 * that did not shrink anything. It is cleaned here through `deletePartVectors`
 * — the **same routine** the public `remove('parts')` reuses — inside the
 * caller's transaction, and it runs for every model present: the semantic switch
 * may have been turned off after vectors were written, so "no provider
 * configured" must not be read as "no vectors to clean".
 */
async function deletePartsRows(
  exec: SqlExecutor,
  host: string,
  searchSide: boolean,
  rows: ReadonlyArray<{ key: string; sessionId: string | null }>,
  vectorsPresent: boolean,
  now: string,
): Promise<number> {
  let indexRows = 0;
  if (rows.length === 0) return 0;
  const keys = rows.map((row) => row.key);
  if (vectorsPresent) await deletePartVectors(exec, host, rows, now);
  if (searchSide) {
    const docs = await exec.all<{ fts_rowid: unknown }>(
      `SELECT fts_rowid FROM search_docs WHERE storage_key IN (${keys.map(() => '?').join(', ')})`,
      [...keys],
    );
    const rowids = docs
      .map((row) => Number(row.fts_rowid))
      .filter((rid) => Number.isSafeInteger(rid) && rid >= 0);
    if (rowids.length > 0) {
      await exec.exec(`DELETE FROM parts_fts WHERE rowid IN (${rowids.join(', ')})`);
      await exec.run(
        `DELETE FROM search_docs WHERE fts_rowid IN (${rowids.map(() => '?').join(', ')})`,
        rowids,
      );
      indexRows = rowids.length;
    }
  }
  await exec.run(`DELETE FROM parts WHERE storage_key IN (${keys.map(() => '?').join(', ')})`, [
    ...keys,
  ]);
  return indexRows;
}

/**
 * Physically drop the vectors of parts that are being purged and back the
 * removed vectors out of every `(session, model)` mean they belonged to.
 *
 * Exported because the **public** `remove('parts')` path reuses the exact same
 * routine (T635: "delete the row, delete its derived data"), so there is one
 * implementation of the deletion, not two. The caller supplies the part keys
 * and the session each one belonged to (read before the row is gone; the
 * `part_vectors` table has no `session_id` of its own).
 *
 * Why a sum-free `meanRemove` chain and not a session rescan: the part rows are
 * about to be gone, and `part_vectors` carries no `session_id`, so the only
 * place the removed vectors and their session can still be joined is the
 * already-read eligibility list. Each session's mean is corrected **in memory**
 * (float64, `meanRemove` per removed vector) and written once.
 *
 * Cost is bounded, not per-row: one `SELECT … IN (≤500 keys)`, one
 * `SELECT … session_id IN (≤500)` per model, one batch upsert of the corrected
 * means, and one `DELETE … IN (≤500 keys)` that drops **all** models of the
 * purged parts. A session that lost its last part has its row deleted (a
 * `source_count = 0` zero vector is never kept).
 */
export async function deletePartVectors(
  exec: SqlExecutor,
  host: string,
  rows: ReadonlyArray<{ key: string; sessionId: string | null }>,
  now: string,
): Promise<void> {
  const keys = rows.map((row) => row.key);
  const sessionByKey = new Map<string, string>();
  for (const row of rows) {
    if (row.sessionId !== null) sessionByKey.set(row.key, row.sessionId);
  }

  const vectorRows: Array<{ storage_key: string; model: string; vec: unknown }> = [];
  for (let at = 0; at < keys.length; at += PURGE_BATCH_ROWS) {
    const chunk = keys.slice(at, at + PURGE_BATCH_ROWS);
    const found = await exec.all<{ storage_key: unknown; model: unknown; vec: unknown }>(
      `SELECT storage_key, model, vec FROM part_vectors WHERE storage_key IN (${chunk
        .map(() => '?')
        .join(', ')})`,
      chunk,
    );
    for (const row of found) {
      if (typeof row.storage_key !== 'string' || typeof row.model !== 'string') continue;
      vectorRows.push({ storage_key: row.storage_key, model: row.model, vec: row.vec });
    }
  }
  if (vectorRows.length === 0) return;

  // model → session → the vectors removed from that session's mean.
  const byModel = new Map<string, Map<string, Float32Array[]>>();
  for (const row of vectorRows) {
    const session = sessionByKey.get(row.storage_key);
    if (session === undefined) continue;
    let bySession = byModel.get(row.model);
    if (bySession === undefined) {
      bySession = new Map();
      byModel.set(row.model, bySession);
    }
    const list = bySession.get(session);
    const vector = decodeVector(row.vec);
    if (list === undefined) bySession.set(session, [vector]);
    else list.push(vector);
  }

  const upserts: Array<{ model: string; session: string; count: number; mean: ArrayLike<number> }> =
    [];
  const deletes = new Map<string, string[]>();
  for (const [model, bySession] of byModel) {
    const sessions = [...bySession.keys()];
    for (let at = 0; at < sessions.length; at += PURGE_BATCH_ROWS) {
      const chunk = sessions.slice(at, at + PURGE_BATCH_ROWS);
      const rowsBySession = await exec.all<{
        session_id: unknown;
        vec: unknown;
        source_count: unknown;
      }>(
        'SELECT session_id, vec, source_count FROM session_vector ' +
          `WHERE host_id = ? AND model = ? AND session_id IN (${chunk.map(() => '?').join(', ')})`,
        [host, model, ...chunk],
      );
      const current = new Map<string, { vec: unknown; source_count: unknown }>();
      for (const row of rowsBySession) {
        if (typeof row.session_id === 'string') {
          current.set(row.session_id, { vec: row.vec, source_count: row.source_count });
        }
      }
      for (const session of chunk) {
        const existing = current.get(session);
        if (existing === undefined) continue; // no mean recorded: just drop the part vector
        const removed = bySession.get(session) ?? [];
        // float64 the whole way; `meanRemove` returns null when n reaches 0.
        let mean: ArrayLike<number> | null = decodeVector(existing.vec);
        let count = Number.isFinite(Number(existing.source_count))
          ? Math.max(0, Math.floor(Number(existing.source_count)))
          : 0;
        for (const old of removed) {
          if (mean === null) break;
          mean = meanRemove(mean, count, old);
          count -= 1;
        }
        if (mean === null || count <= 0) {
          const list = deletes.get(model);
          if (list === undefined) deletes.set(model, [session]);
          else list.push(session);
        } else {
          upserts.push({ model, session, count, mean });
        }
      }
    }
  }

  // One multi-row upsert for every corrected mean (bounded like a purge batch).
  for (let at = 0; at < upserts.length; at += PURGE_BATCH_ROWS) {
    const chunk = upserts.slice(at, at + PURGE_BATCH_ROWS);
    const params: Array<string | number | Uint8Array> = [];
    for (const update of chunk) {
      params.push(
        host,
        update.session,
        update.model,
        update.mean.length,
        encodeVector(update.mean),
        l2norm(update.mean),
        update.count,
        now,
      );
    }
    await exec.run(
      'INSERT INTO session_vector (host_id, session_id, model, dim, vec, norm, source_count, updated_at) ' +
        `VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')} ` +
        'ON CONFLICT(host_id, session_id, model) DO UPDATE SET ' +
        'dim = excluded.dim, vec = excluded.vec, norm = excluded.norm, ' +
        'source_count = excluded.source_count',
      params,
    );
  }
  // A session that lost its last part has no mean left to keep.
  for (const [model, sessions] of deletes) {
    for (let at = 0; at < sessions.length; at += PURGE_BATCH_ROWS) {
      const chunk = sessions.slice(at, at + PURGE_BATCH_ROWS);
      await exec.run(
        'DELETE FROM session_vector WHERE host_id = ? AND model = ? ' +
          `AND session_id IN (${chunk.map(() => '?').join(', ')})`,
        [host, model, ...chunk],
      );
    }
  }
  // Every model's vector for a purged part is now unreachable: drop the rows.
  for (let at = 0; at < keys.length; at += PURGE_BATCH_ROWS) {
    const chunk = keys.slice(at, at + PURGE_BATCH_ROWS);
    await exec.run(
      `DELETE FROM part_vectors WHERE storage_key IN (${chunk.map(() => '?').join(', ')})`,
      chunk,
    );
  }
}

function clampBatch(value: number): number {
  const rows = Math.floor(value);
  if (!Number.isFinite(rows) || rows <= 0) return PURGE_BATCH_ROWS;
  return Math.min(rows, PURGE_BATCH_ROWS);
}

function parseDoc(value: unknown): Doc | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' ? (parsed as Doc) : null;
  } catch {
    return null;
  }
}

/**
 * `%"field":"value"%`, escaped for `LIKE … ESCAPE '\'`.
 *
 * Used only for a table without the column (`scroll_anchors.session_id` lives in
 * `doc`), and it can only ever **under**-match — a JSON escape inside the value
 * (a quote, a backslash) makes the pattern disagree with the stored text and the
 * row is kept for the exact JSON check in the sweep, never deleted by a
 * coincidence. The wildcards `%`/`_` are escaped so an id cannot widen its own
 * match.
 */
function likeJsonStringField(field: string, value: string): string {
  const encoded = JSON.stringify(value);
  const content = encoded.slice(1, -1); // drop the surrounding quotes
  const escaped = content.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
  return `%"${field}":"${escaped}"%`;
}

function safeMax(current: number, ...values: number[]): number {
  let max = current;
  for (const value of values) if (Number.isSafeInteger(value) && value > max) max = value;
  return max;
}
