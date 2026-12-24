import type { ApplierInit, FeedOutcome, WriteSink } from '../application/sync-engine';
import { SyncEngine } from '../application/sync-engine';
import { EventApplier } from '../application/event-apply';
import { WriteBehind, SYSTEM_TIMER, type TimerPort } from '../application/write-behind';
import type { QueryEngineOptions, QueryLoadOlderFn } from '../application/query-engine';
import { QueryEngine } from '../application/query-engine';
import type {
  AccountScope,
  HostId,
  Mutation,
  SessionBodyAggregate,
  SessionBundle,
  StoreName,
} from '../domain/types';
import { HOST0, STORE_NAMES, docKey, isTombstone } from '../domain/types';
export { DEFAULT_SESSION_PAGE_LIMIT } from '../domain/types';
import type { AgentClassMap } from '../domain/agent-class';
import { isNonCoreAgentRow } from '../domain/agent-class';
import type { HostStorage, StoragePort } from '../domain/ports';
import type { SearchBudgetStats, SearchProgress } from '../infrastructure/storage-sqlite';
import { IndexedDbStorage } from '../infrastructure/storage-indexeddb';
import type { OutboxEntry, OutboxKind, OutboxStatus } from '../application/outbox';
import { Outbox } from '../application/outbox';
import {
  planBodyEviction,
  planSummaryEviction,
  resolveSyncPolicy,
  summaryClockMs,
  syncRetentionCutoffMs,
  type EvictionReason,
  type SessionBodyStat,
  type SessionSummaryStat,
  type SyncPolicy,
  type SyncPolicyInput,
} from '../application/sync-policy';

/**
 * composition-local-web (interface layer, order 3) — the **local read** wiring.
 *
 * `composition/web.ts` is the shadow layer: it only ever opens
 * `nini-shadow-<accountKey>` and never touches the production database. This
 * file is the other half and its mirror image:
 *
 *   - it opens **`nini-client-<accountKey>`** (the name
 *     `infrastructure/storage-indexeddb` uses by default) and never opens the
 *     shadow name, so the two databases cannot pollute each other;
 *   - it wires the same production path as the shadow layer — `SyncEngine` →
 *     `EventApplier` → `WriteBehind` → storage, with `QueryEngine` as the
 *     in-memory read model — but **no** `Outbox`, **no** `WriteGateway`, **no**
 *     ops gate and no shadow comparison. A user intent is still written by the
 *     existing Web store through `@nini/sdk-ts`; this layer only materialises
 *     what the service already told us, so it cannot become a second writer.
 *
 * What the console is allowed to do with it:
 *
 *   `open()`        open the production database and hydrate the read model
 *   `feed(frame)`   project one decoded stream frame (same frames as the store)
 *   `readSessions()` list rows the local database knows (tombstones filtered)
 *   `readSession()` one session bundle, or `undefined` = 「本地没有，需同步」
 *   `writeSession()` back-fill a bundle the store just fetched from the service
 *   `writeSummaries()` T654: the list half — session rows only, never a body
 *   `touchSession()`  T654: retention clock (last local access)
 *   `syncStats()`     T654: how many conversations (bodies) the cache holds
 *   `evictBodies()`   T654: drop expired/oversized transcripts, whole sessions
 *   `enqueueWrite()` persist an optimistic row **and** its outbox intent, before
 *                   the caller sends it (slice 2 = local write path)
 *   `pendingWrites()` the replayable intents, in enqueue order
 *   `ackWrite()`    replace the temporary row with the server's row (one row)
 *   `rejectWrite()` roll the optimistic row back (no half-state survives)
 *   `settleWrite()` drop an optimistic row whose intent moved elsewhere (`202`)
 *   `replayPending()` resend pending intents in order after a reconnect
 *   `status`        the read-only counters (`off` until `open()`)
 *   `close()`       release the IndexedDB handle
 *
 * Five rules this file must keep true, and the reasons they are not cosmetic:
 *
 *   1. **One outbox, not a second queue format.** User intents go through the
 *      package's own `Outbox` (same store, same `client_request_id` key, same
 *      retry rules). The layer never invents a parallel journal: two journals
 *      would be two answers to 「这条发出去了没有」.
 *   2. **The optimistic row is local only.** A temporary id lives in
 *      `sessions`/`messages`/`parts` *until* the ack replaces it. The canonical
 *      service rows keep arriving through `feed()`; the ack only renames or
 *      removes the temporary row, so a message can never render twice.
 *   3. **`undefined` is not empty.** A session the database never saw must read
 *      as `undefined` so the caller falls back to the network. Returning
 *      `{ messages: [], parts: [] }` would render an empty conversation over a
 *      session that simply has not synced yet (the bug `offline-read.test.mjs`
 *      pins down for the shadow layer).
 *   4. **A lagging database is anchored forward.** The console attaches at
 *      `snapshot.last_seq`; this layer has no replay/rebuild callback, so a
 *      database behind that position would immediately see a gap it cannot
 *      close. `anchorSeq` moves the cursor *forward* to the attach position —
 *      a coverage marker, not a claim that the skipped range was ever seen
 *      (the store's back-fill is what repairs the sessions users open).
 *   5. **No transport here.** `replayPending(send)` takes the sender as a
 *      callback: this file orders and bookkeeps the intents, the caller owns
 *      the wire. That keeps `composition` free of `@nini/sdk-ts` and makes the
 *      replay path testable with a fake transport.
 */

export type LocalWebMode = 'off' | 'local';

export interface LocalWebStatus {
  mode: LocalWebMode;
  open: boolean;
  database_name: string;
  applied_seq: number;
  persisted_seq: number;
}

/**
 * A bundle the console hands back after a network read. Only the three
 * collections the read path renders are accepted: writing `queue_items`,
 * `permissions` or `outbox` rows from the store would be a second writer.
 */
export interface LocalSessionWrite {
  session?: Record<string, unknown> | null;
  messages?: ReadonlyArray<Record<string, unknown>>;
  parts?: ReadonlyArray<Record<string, unknown>>;
}

/* ------------------------------------------------------------- sync policy */

/**
 * What the cache currently holds (T654). `sessions` counts sessions with a
 * **body** (messages/parts) on disk, not session rows: a row back-filled by the
 * list is a summary and reads as 「需同步」 when opened offline.
 */
export interface LocalSyncStats {
  readonly policy: SyncPolicy;
  readonly sessions: number;
  readonly bytes: number;
  /** Per-session detail; the eviction planner's input (diagnostics too). */
  readonly bodies: SessionBodyStat[];
}

/* -------------------------------------------------------- local-DB startup */

/** Options for `readSession()` — the default page is the newest N messages. */
export interface LocalSessionReadOptions {
  /**
   * Max messages to return (the newest N, oldest→newest). Default
   * `DEFAULT_SESSION_PAGE_LIMIT` (100, aligned with Web `INITIAL_PAGE`).
   */
  limit?: number;
}

/** One session read: the bundle plus its paging state. */
export interface LocalSessionBundle extends SessionBundle {
  /** `true` when older messages exist outside the returned page. */
  has_more: boolean;
  /** The page size actually applied (after the default). */
  limit: number;
}

/* ------------------------------------------------------------------ search */

/**
 * T651 — one local search hit, as the console needs it.
 *
 * The `host` field the storage port carries is dropped on purpose: this layer is
 * bound to `HOST0` (`r1`), so a caller cannot address a second machine's rows
 * through it, and the sidebar has nothing to do with a host id it never chose.
 */
export interface LocalSearchHit {
  sessionId: string;
  messageId: string;
  partId: string;
  /** bm25 in keyword mode (comparable inside one `search_epoch` only). */
  score?: number;
  snippet?: string;
}

/**
 * The answer of `search()`. The discriminated union is the storage's own
 * (`SearchResult`), narrowed to this layer's one host — including its two
 * "not a page" answers, which are normal values a UI renders, never throws.
 */
export type LocalSearchPage =
  | {
      status: 'ok';
      items: LocalSearchHit[];
      cursor?: string;
      shortfall?: boolean;
      reason?: string;
      /** T651: hits from sessions the index budget moved to the scan path. */
      degraded_scan?: boolean;
    }
  | { status: 'need_more_chars'; minChars: number }
  | { status: 'unsupported'; reason: string };

/** T651 — the non-blocking 「索引中」 state (never a whole-screen spinner). */
export interface LocalSearchProgress {
  readonly capability: string;
  readonly building: boolean;
  readonly partial: boolean;
  readonly indexedRows: number;
  readonly totalRows: number;
  readonly percent: number;
  readonly over_budget_sessions: number;
}

/** T651 — the budget as diagnostics read it (see `SearchBudgetStats`). */
export interface LocalSearchBudget {
  readonly scope: string;
  readonly budget_bytes: number | null;
  readonly footprint_bytes: number;
  readonly measured_by: 'injected' | 'file';
  readonly over_budget_sessions: number;
}

/** One eviction pass. Every id in {@link evicted} is a **whole** session. */
export interface LocalEvictionReport {
  readonly policy: SyncPolicy;
  /**
   * Whole sessions the pass retired, bodies first (`planBodyEviction` order)
   * then empty agent summary rows (`planSummaryEviction` order). A consumer that
   * resets per-session state (the console's `historyLoaded`) can read this one
   * array: both kinds of victim are gone from the local database.
   */
  readonly evicted: string[];
  readonly reasons: Record<string, EvictionReason>;
  /** Body bytes freed. A retired summary row contributes `0` (it has no body). */
  readonly bytesFreed: number;
  readonly sessions: number;
  /**
   * T694 — the subset of {@link evicted} that came from the **second list**:
   * agent rows with no body, past `retentionMonths`, whose summary row (and
   * nothing else) was deleted. `reasons[id] === 'empty-agent-summary'`.
   */
  readonly summaries: string[];
  /** `true` when a session boundary was reached before the plan ran dry. */
  readonly interrupted: boolean;
}

/**
 * Metadata row holding the last local access per session. It is `meta`, i.e.
 * account-wide and untouched by the event applier, so a streamed `session.updated`
 * cannot wipe an access stamp (which is exactly what a stamp inside the session
 * row would suffer).
 */
const BODY_TOUCH_META_KEY = 'local.sync.body_touch';

interface BodyTouchDoc {
  key: typeof BODY_TOUCH_META_KEY;
  v: 1;
  /** `sessionId → ISO` */
  sessions: Record<string, string>;
}

/* ------------------------------------------------------------------ writes */

/**
 * The intents this layer may persist. Each maps 1:1 to an outbox kind; `pin`
 * carries `{pinned:false}` for an unpin, and `delete` is the destructive one
 * (tombstone first, never a physical delete).
 */
export const LOCAL_WRITE_KINDS = ['prompt', 'rename', 'pin', 'delete'] as const;
export type LocalWriteKind = (typeof LOCAL_WRITE_KINDS)[number];

/** One optimistic document the layer materialises before the send. */
export interface LocalWriteRow {
  store: StoreName;
  doc: Record<string, unknown>;
}

/** The metadata the outbox entry carries (kept inside `payload.$local`). */
export const LOCAL_WRITE_META_KEY = '$local';

export interface LocalWriteInput {
  kind: LocalWriteKind;
  /**
   * Temporary id: the message id for `prompt`, the session id for
   * `rename` / `pin` / `delete`. This is what `ackWrite`/`rejectWrite` accept.
   */
  local_id: string;
  session_id?: string | null;
  /** Idempotency key. Required for prompts (F2), generated for the rest. */
  client_request_id?: string;
  /** The intent as the transport needs it (`text`, `title`, `pinned`, …). */
  payload?: Record<string, unknown>;
  /** Optimistic rows written **before** the caller sends (the local-first half). */
  rows?: ReadonlyArray<LocalWriteRow>;
  /** Canonical row before the intent (rollback target for session writes). */
  base?: Record<string, unknown> | null;
}

export interface LocalWriteHandle {
  client_request_id: string;
  local_id: string;
  kind: LocalWriteKind;
  status: OutboxStatus;
  /** True when the same `client_request_id` was already queued (rows untouched). */
  deduped: boolean;
}

export interface LocalPendingWrite {
  client_request_id: string;
  local_id: string;
  kind: LocalWriteKind;
  session_id: string | null;
  status: OutboxStatus;
  /** Intent payload without the layer's bookkeeping. */
  payload: Record<string, unknown>;
  attempts: number;
  /** Enqueue order (persisted, so a reload replays the same sequence). */
  local_seq: number;
  created_at: string;
  server_message_id: string | null;
}

/** What the sender reports back to `replayPending`. */
export type LocalReplayOutcome = 'handled' | 'retry' | LocalAckInput;

export interface LocalAckInput {
  /** Authoritative rows to write in place of the optimistic ones. */
  rows?: ReadonlyArray<LocalWriteRow>;
  /** The id the temporary id becomes (a message id, a session id). */
  server_id?: string | null;
  /**
   * Stream-driven ack (`session.created` / `session.updated`): only settle an
   * intent that is actually pending. Without it a frame that merely reports a
   * session would re-write the row on every event.
   */
  only_if_pending?: boolean;
}

export interface LocalAckResult {
  local_id: string;
  /** `null` when the ack named no id (a delete has none to rename). */
  server_id: string | null;
  /** True when no optimistic row was waiting (a replayed ack is a no-op). */
  deduped: boolean;
}

export interface LocalRejectResult {
  local_id: string;
  /** True when the previous canonical row was restored (rename/pin/delete). */
  restored: boolean;
}

export interface LocalReplayReport {
  replayed: number;
  acked: number;
  failed: number;
  remaining: number;
}

export interface LocalWebLayerOptions {
  scope: AccountScope;
  /** Account id stamped on projected rows; defaults to `scope.account_key`. */
  accountId?: string;
  /**
   * Storage factory, injected for tests. Receives **this layer's own** name
   * (`nini-client-<accountKey>`), never the shadow one.
   */
  storage?: (databaseName: string) => StoragePort;
  timer?: TimerPort;
  nowIso?: () => string;
  now?: () => number;
  loadOlder?: QueryLoadOlderFn;
  /**
   * T729 (§9.3): the agent directory for the rebuild's session sweep. Asked
   * once per rebuild; `null`/absent means "unknown", and a rebuild is then
   * refused (no tombstone authority without it). Built by the web layer from
   * `/api/agents` — this package never holds a catalogue of its own.
   */
  agentClasses?: () => AgentClassMap | null;
  /** Notification batching clock (default `queueMicrotask`). */
  scheduler?: QueryEngineOptions['scheduler'];
  /**
   * Console attach position (`store.lastSeq`). The cursor of a database that is
   * *behind* this position is advanced to it: this layer has no replay/rebuild
   * callback, so coverage honestly starts where the console opened.
   */
  anchorSeq?: number;
  /**
   * T654 — what is synced and what is evicted. Omitted ⇒ the product default
   * (`open-only`, 1 prefetch page, 6 months, 1 GiB). T655 reads the user's
   * setting and passes it here; nothing else needs a second default.
   */
  policy?: SyncPolicyInput | null;
}

export interface LocalWebLayer {
  readonly databaseName: string;
  readonly opened: boolean;
  /** Read-only counters; `mode: 'off'` until `open()` (and after `close()`). */
  readonly status: LocalWebStatus;
  /** T654: the resolved sync/eviction policy this layer runs. */
  readonly syncPolicy: SyncPolicy;
  open(): Promise<LocalWebStatus>;
  close(): Promise<void>;
  feed(frame: unknown): Promise<FeedOutcome | 'skipped'>;
  /** Every non-tombstone session row, `updated_at desc` (pinned comes from the caller). */
  readSessions(): Promise<ReadonlyArray<Record<string, unknown>>>;
  /**
   * One bundle, or `undefined` when the local database has nothing for it.
   *
   * P0 local-DB startup: reads the newest `limit` (default 100) messages of the
   * session plus their parts from storage on demand (`sessionPage` pushdown on
   * SQLite, session-scoped scan fallback elsewhere) instead of returning the
   * whole transcript from an in-memory mirror. `has_more` reports whether older
   * messages exist outside the page.
   */
  readSession(sessionId: string, options?: LocalSessionReadOptions): Promise<LocalSessionBundle | undefined>;
  /** Back-fill a network read into the local database. Returns the rows written. */
  writeSession(bundle: LocalSessionWrite): Promise<number>;
  /**
   * T654 list half: write **summaries only** (the `sessions` rows of one page).
   * No messages/parts are created, so a list refresh can never pull a body, and
   * a row written here reads as 「需同步」 until the user opens it.
   */
  writeSummaries(rows: ReadonlyArray<Record<string, unknown>>): Promise<number>;
  /**
   * T727 — the **only** writer of `local_state: 'replicas'` (ADR §v2.1-2).
   *
   * The console calls it exactly once per complete `(host0, agent)` scope round
   * trip, with the ids that round trip did **not** list. I1 is enforced here
   * (§v2.1-4): a row with no transcript stays `live` — `replicas` is for a copy
   * whose whole value is its body. Returns how many rows actually moved.
   */
  markReplicas(
    updates: ReadonlyArray<{ id: string; last_seen_at: string }>,
  ): Promise<number>;
  /**
   * T654 retention stamp: remember that this session was opened locally. The
   * stamp lives in `meta` (account-wide), so no event frame can erase it. A
   * failed write is advisory — the cache still works, one pass may just age it
   * by its server `updated_at`.
   */
  touchSession(sessionId: string, at?: string): Promise<void>;
  /** What the cache holds: synced-session count, bytes, per-session detail. */
  syncStats(): Promise<LocalSyncStats>;
  /**
   * T651 — search over the **synced subset**, never the whole history.
   *
   * The storage answers from its FTS5 index when the platform probed `fts5`, and
   * from a substring scan otherwise; sessions the on-demand index budget stopped
   * are served by that scan and marked `degraded_scan`. A host whose capability
   * is `none` answers `unsupported` — the caller must never read that as
   * 「没有匹配」.
   */
  search(query: { text: string; limit?: number; cursor?: string; sessionId?: string }): Promise<LocalSearchPage>;
  /**
   * T651 — the only index trigger this layer exposes (`onDemand`, §11): index
   * **this** session. Fire-and-forget by design; the build runs in background
   * segments and never blocks the caller.
   */
  requestIndex(sessionId: string): Promise<void>;
  /** T651 — `'fts5'` when the store probed it, `'none'` otherwise, `null` before `open()`. */
  readonly searchCapability: string | null;
  /** T651 — 「索引中 N%」 (cheap aggregate; `null` when the store has no SQLite). */
  searchProgress(): Promise<LocalSearchProgress | null>;
  /** T651 — budget + measured footprint (`null` when the store has no SQLite). */
  searchBudget(): Promise<LocalSearchBudget | null>;
  /**
   * T654 eviction: drop **whole** transcripts (messages, then parts) that are
   * past `retentionMonths` or above `maxBytes`.
   *
   * T728 (`local_state`, ADR §9.2 / §v2.1-4): the pass is state-aware. A
   * `replicas` row is the only copy of a session the authority stopped listing,
   * so the age rule skips it and the size rule evicts it last; and when one is
   * evicted, its summary row goes with the body (I2). A `live` row keeps its
   * summary, so the list still renders and reopening refills the body from the
   * service.
   *
   * T694 (ADR §v2.1-4, the other half): one pass also runs the **second list**
   * — `planSummaryEviction` — over rows that have **no body at all**. Those are
   * invisible to the body plan (it only receives sessions with `bytes > 0`), so
   * without this list a session listed once and never opened stays in
   * `sessions` forever and the table grows with every new session. An empty
   * agent row older than `retentionMonths` is deleted (`reason:
   * 'empty-agent-summary'`); a row **with** a body is never this list's, so the
   * only-copy case can never be retired by it.
   *
   * Reentrant (concurrent calls share one run) and interruptible (checked at
   * each session boundary); a session is never left half-deleted in a way that
   * renders (messages go first — see `removeSessionBody`).
   */
  evictBodies(options?: {
    signal?: AbortSignal;
    /** Clock override for tests (`Date.now` by default, via `options.now`). */
    nowMs?: number;
    /**
     * T655 — the retention to use **for this pass only**. The policy is fixed
     * at `open()` (one number cannot be re-read mid-transaction), so a settings
     * change would otherwise need a database restart. A partial input is
     * merged over the boot policy (a caller changing retention must not reset
     * `maxBytes` to the package default). `null`/absent ⇒ the boot policy.
     */
    policy?: SyncPolicyInput | null;
  }): Promise<LocalEvictionReport>;
  /**
   * Persist one optimistic intent: its rows first, then the outbox entry, so a
   * crash between the two leaves the row without a send (harmless) rather than
   * a send nobody can reconcile. Re-enqueueing the same `client_request_id`
   * returns the stored entry and **does not** rewrite the rows (no second row).
   */
  enqueueWrite(input: LocalWriteInput): Promise<LocalWriteHandle>;
  /** Replayable intents (`pending` / `inflight`), in enqueue order. */
  pendingWrites(): Promise<LocalPendingWrite[]>;
  /** Replace the temporary rows with the server's (one message, one id). */
  ackWrite(localId: string, ack?: LocalAckInput): Promise<LocalAckResult>;
  /** Drop the optimistic rows and restore the pre-intent row, if any. */
  rejectWrite(localId: string, reason?: unknown): Promise<LocalRejectResult>;
  /** Drop the optimistic rows whose intent moved elsewhere (a `202` queue). */
  settleWrite(localId: string): Promise<boolean>;
  /**
   * Resend every pending intent, in `local_seq` order. The sender owns the wire
   * and answers per command: `'handled'` (it settled the intent itself),
   * `'retry'` (leave it pending for the next reconnect) or an ack to apply.
   */
  replayPending(
    send: (command: LocalPendingWrite) => Promise<LocalReplayOutcome>,
  ): Promise<LocalReplayReport>;
}

/** The production database name (§6.2) — the shadow name is *not* accepted here. */
export function localDatabaseName(scope: AccountScope): string {
  if (!scope.account_key) throw new Error('composition-local-web: scope.account_key is required');
  return `nini-client-${scope.account_key}`;
}

/** Collections `writeSession` may materialise. Anything else is refused. */
const WRITE_STORES: ReadonlySet<StoreName> = new Set<StoreName>(['sessions', 'messages', 'parts']);

export function createLocalWebLayer(options: LocalWebLayerOptions): LocalWebLayer {
  const databaseName = localDatabaseName(options.scope);
  const accountId = options.accountId ?? options.scope.account_key;
  const timer = options.timer ?? SYSTEM_TIMER;
  const nowIso = options.nowIso ?? (() => new Date().toISOString());
  const now = options.now ?? (() => timer.now());
  const anchorSeq = toSeq(options.anchorSeq ?? 0);

  let mode: LocalWebMode = 'off';
  let storage: StoragePort | null = null;
  let query: QueryEngine | null = null;
  let sync: SyncEngine | null = null;
  let writeBehind: WriteBehind | null = null;
  let outbox: Outbox | null = null;
  /** temp id → server id, for the lifetime of this layer handle. */
  const localToServer = new Map<string, string>();
  /* ------------------------------------------------------- T654 sync policy */
  const syncPolicy: SyncPolicy = resolveSyncPolicy(options.policy);
  /**
   * T694 — the agent directory (the same getter T729's rebuild gate reads).
   * Asked once per eviction pass: `null`/absent means "unknown", and the second
   * list then deletes **nothing** (a core row and an agent row are
   * indistinguishable without it — see `planSummaryEviction`).
   */
  const readAgentClasses = options.agentClasses;
  /**
   * `sessionId → last local access (epoch ms)`. Hydrated from `meta` at open and
   * persisted on touch, so retention survives a reload. Kept in memory because
   * `syncStats` runs on every list render path.
   */
  let bodyTouches = new Map<string, number>();
  /** One eviction at a time: a second call joins the running pass. */
  let evictionRun: Promise<LocalEvictionReport> | null = null;
  /**
   * `syncStats()` is asked on every session open (the UI counter). It reads the
   * storage's SQL aggregate when available (JS scan fallback otherwise), so the
   * answer is cached and dropped by the engine's store versions (a body/session
   * mutation) or a `touchSession()` — never by every feed frame.
   */
  let statsCache: LocalSyncStats | null = null;
  /** Invalidation key (`QueryEngine.versionOf` + touch counter) of `statsCache`. */
  let statsCacheVersion: string | null = null;
  /** Bumped by `touchSession()` — a touch changes `touchedAt`, not the rows. */
  let touchesRevision = 0;
  /** `close()` asked a running eviction to stop at its next session boundary. */
  let closing = false;

  const status = (): LocalWebStatus => ({
    mode,
    open: storage !== null,
    database_name: databaseName,
    applied_seq: sync?.applier?.cursor.applied_seq ?? 0,
    persisted_seq: sync?.applier?.cursor.persisted_seq ?? 0,
  });

  async function open(): Promise<LocalWebStatus> {
    if (storage !== null) return status();
    closing = false;

    const opened = options.storage
      ? options.storage(databaseName)
      : new IndexedDbStorage({ databaseName });
    await opened.open(options.scope);
    storage = opened;
    // r1: one host. Reads/writes and the applier all go through this view, so a
    // row can never land in another machine's partition.
    const host = opened.for(HOST0);

    try {
      // Coverage starts where the console attaches, not at 0 — otherwise the
      // first live frame (seq = last_seq + 1) would look like a `last_seq`-wide
      // gap, and this layer has no replay/rebuild callback (the store owns every
      // repair). A database that is *behind* the attach position is skipped
      // forward too: the console was closed between the two, there is no stream
      // history to replay, and its back-fill fills the sessions the user opens.
      // This is a coverage marker, never a claim that the skipped range was seen.
      if (anchorSeq > 0) {
        const cursor = await host.getCursor();
        const persisted = cursor?.persisted_seq ?? 0;
        if (persisted < anchorSeq) {
          await host.setCursor({
            applied_seq: anchorSeq,
            persisted_seq: anchorSeq,
            server_id: options.scope.server_id,
            mode: 'live',
          });
        }
      }

      writeBehind = new WriteBehind({
        storage: host,
        timer,
        onPersisted: (seq) => {
          sync?.applier?.markPersisted(seq);
        },
      });

      const engine = new QueryEngine({
        storage: host,
        loadOlder: options.loadOlder,
        writeSink: writeBehind,
        nowIso,
        scheduler: options.scheduler,
      });
      query = engine;
      await engine.hydrate();
      bodyTouches = await readBodyTouches(host);

      // Slice 2: the *only* journal of user intents. Same store, same key, same
      // retry rules as the shadow layer (`composition/web.ts`) — a second queue
      // format would be a second answer to 「发出去了没有」.
      outbox = new Outbox({ storage: host, accountId, now });

      const createApplier = (init: ApplierInit): EventApplier =>
        new EventApplier({
          ...init,
          host: host.host,
          accountId,
          now: nowIso,
          resolveDoc: (store: StoreName, key: string) => engine.get(store, key),
        });

      const sink: WriteSink = {
        enqueue: (mutations: Mutation[], seq: number) => {
          engine.apply(mutations);
          writeBehind?.enqueue(mutations, seq);
        },
        enqueueLocal: (mutations: Mutation[]) => {
          engine.apply(mutations);
          writeBehind?.enqueueLocal(mutations);
        },
        advance: (seq: number) => writeBehind?.advance(seq),
        flushNow: () => writeBehind?.flushNow() ?? Promise.resolve({ kind: 'idle' }),
      };

      sync = new SyncEngine({
        accountId,
        store: host,
        sink,
        createApplier,
        loadOlder: options.loadOlder,
        agentClasses: options.agentClasses,
        nowIso,
        now,
      });
      await sync.start();
      writeBehind.start();
      mode = 'local';
    } catch (error) {
      writeBehind?.stop();
      writeBehind = null;
      sync = null;
      query = null;
      outbox = null;
      localToServer.clear();
      bodyTouches = new Map();
      evictionRun = null;
      statsCache = null;
      statsCacheVersion = null;
      storage = null;
      mode = 'off';
      await opened.close().catch(() => undefined);
      throw error;
    }

    return status();
  }

  async function close(): Promise<void> {
    // Let a running eviction reach a session boundary before the storage view
    // goes away: a removed message batch is durable, and the next pass (or the
    // next open) sweeps whatever is left. Closing under it would be the one way
    // to interrupt a session mid-removal.
    closing = true;
    if (evictionRun) await evictionRun.catch(() => undefined);
    closing = false;
    writeBehind?.stop();
    writeBehind = null;
    sync = null;
    query = null;
    outbox = null;
    localToServer.clear();
    bodyTouches = new Map();
    statsCache = null;
    statsCacheVersion = null;
    mode = 'off';
    const opened = storage;
    storage = null;
    if (opened) await opened.close();
  }

  async function feed(frame: unknown): Promise<FeedOutcome | 'skipped'> {
    if (mode !== 'local' || !sync) return 'skipped';
    // `EventApplier.resolveDoc` is synchronous and `messages`/`parts` are not
    // hydrated: preload the one doc a delta/completion frame resolves by key so
    // it still merges into the persisted row. Best-effort.
    if (query) await query.prefetchFrame(frame).catch(() => undefined);
    const outcome = await sync.feed(frame);
    // The stats cache is invalidated by the engine's store versions (see
    // `syncStats`), so a frame that never touches `messages`/`parts`/`sessions`
    // — a health beat, a runtime tick — does not clear it.
    return outcome;
  }

  async function readSessions(): Promise<ReadonlyArray<Record<string, unknown>>> {
    const engine = query;
    if (!engine) return [];
    // The engine keeps the canonical order (`updated_at desc, id`); the pinned
    // block is the console's rule and stays with the caller's pin helpers.
    const page = engine.select<Record<string, unknown>>({ store: 'sessions' });
    return page.items.filter((row) => !isTombstone(row));
  }

  async function readSession(
    sessionId: string,
    options?: LocalSessionReadOptions,
  ): Promise<LocalSessionBundle | undefined> {
    const engine = query;
    if (!engine) return undefined;
    if (!sessionId) return undefined;
    const session = engine.get('sessions', sessionId);
    if (session && isTombstone(session)) return undefined;
    const page = await engine.readSessionPage(sessionId, {
      ...(options?.limit === undefined ? {} : { limit: options.limit }),
    });
    // Same contract as `HostStorage.loadSession`: nothing at all is `undefined`
    // (需同步), while a session row with zero messages is a real empty session.
    if (!session && page.messages.length === 0 && page.parts.length === 0) return undefined;
    return {
      ...(session ? { session } : {}),
      messages: page.messages,
      parts: page.parts,
      has_more: page.has_more,
      limit: page.limit,
    };
  }

  /* ------------------------------------------------------- T651 local search */

  /** The storage-bound, one-host view. `null` before `open()` / after `close()`. */
  function hostView(): ReturnType<StoragePort['for']> | null {
    const opened = storage;
    return opened ? opened.for(HOST0) : null;
  }

  /**
   * The search diagnostics that only a SQLite store has. Read structurally (the
   * same way `localBoot` reads `searchCapability`): an IndexedDB store has none
   * of them, and inventing a number would be worse than `null`.
   */
  type SearchDiagnostics = {
    searchProgress(host: HostId): Promise<SearchProgress>;
    searchBudgetStats(): Promise<SearchBudgetStats>;
  };

  async function search(query: {
    text: string;
    limit?: number;
    cursor?: string;
    sessionId?: string;
  }): Promise<LocalSearchPage> {
    const view = hostView();
    // `none`-capability stores (IndexedDB) have no `search` at all. That is an
    // answer the UI renders ("本平台没有索引"), never a thrown error.
    if (!view || typeof view.search !== 'function') {
      return { status: 'unsupported', reason: 'no-local-search' };
    }
    const result = await view.search({
      text: query.text,
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.sessionId === undefined ? {} : { sessionId: query.sessionId }),
    });
    if (result.status !== 'ok') return result;
    return {
      status: 'ok',
      items: result.items.map((hit) => ({
        sessionId: hit.sessionId,
        messageId: hit.messageId,
        partId: hit.partId,
        ...(hit.score === undefined ? {} : { score: hit.score }),
        ...(hit.snippet === undefined ? {} : { snippet: hit.snippet }),
      })),
      ...(typeof result.cursor === 'string' ? { cursor: result.cursor } : {}),
      ...(result.shortfall === true ? { shortfall: true } : {}),
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      ...(result.degraded_scan === true ? { degraded_scan: true } : {}),
    };
  }

  /** `requestIndex(session)` — the on-demand trigger. Never awaits a build. */
  async function requestIndex(sessionId: string): Promise<void> {
    const view = hostView();
    if (!view || typeof view.requestIndex !== 'function') return;
    await view.requestIndex(sessionId);
  }

  async function searchProgress(): Promise<LocalSearchProgress | null> {
    const opened = storage;
    if (!opened) return null;
    const diagnostics = opened as unknown as Partial<SearchDiagnostics>;
    if (typeof diagnostics.searchProgress !== 'function') return null;
    const progress = await diagnostics.searchProgress(HOST0);
    return {
      capability: progress.capability,
      building: progress.building,
      partial: progress.partial,
      indexedRows: progress.indexedRows,
      totalRows: progress.totalRows,
      percent: progress.percent,
      over_budget_sessions: progress.over_budget_sessions,
    };
  }

  async function searchBudget(): Promise<LocalSearchBudget | null> {
    const opened = storage;
    if (!opened) return null;
    const diagnostics = opened as unknown as Partial<SearchDiagnostics>;
    if (typeof diagnostics.searchBudgetStats !== 'function') return null;
    const budget = await diagnostics.searchBudgetStats();
    return {
      scope: budget.scope,
      budget_bytes: budget.budget_bytes,
      footprint_bytes: budget.footprint_bytes,
      measured_by: budget.measured_by,
      over_budget_sessions: budget.over_budget_sessions,
    };
  }

  async function writeSession(bundle: LocalSessionWrite): Promise<number> {
    const opened = storage;
    const engine = query;
    if (!opened || !engine) throw new Error('composition-local-web: open() before writeSession');
    const view = opened.for(HOST0);
    const batches: Array<{ store: StoreName; rows: Record<string, unknown>[] }> = [];

    // T727 (§8.4): opening a session is seeing it — the row it back-fills is
    // live, and saying so is what lets a `replicas` row it replaces come back.
    const session = bundle.session
      ? [{ ...bundle.session, local_state: 'live', last_seen_at: nowIso() }]
      : [];
    const messages = [...(bundle.messages ?? [])];
    const parts = [...(bundle.parts ?? [])];
    if (session.length > 0) batches.push({ store: 'sessions', rows: session });
    if (messages.length > 0) batches.push({ store: 'messages', rows: messages });
    if (parts.length > 0) batches.push({ store: 'parts', rows: parts });

    let written = 0;
    for (const batch of batches) {
      if (!WRITE_STORES.has(batch.store)) continue;
      await view.put(batch.store, batch.rows);
      // Keep the read model in step with the back-fill: a `readSession()` right
      // after a network hydrate must see the rows it just wrote, without waiting
      // for a reopen.
      engine.applyDocs(batch.store, batch.rows);
      written += batch.rows.length;
    }
    // T654: a body that just landed is also an access — that is the retention
    // clock for a session the user opened. Best-effort: a failed stamp write
    // must not fail the back-fill (the transcript is already durable).
    if (messages.length > 0 || parts.length > 0) {
      statsCache = null;
      const sessionId = sessionIdOf(bundle, messages, parts);
      if (sessionId) await touchSession(sessionId).catch(() => undefined);
    }
    return written;
  }

  /* --------------------------------------------------------- T654: policy */

  /**
   * Summary-only write for one list page. The rows are the console's `Session`
   * documents (keyed by `id`); no messages/parts are created, and an older page
   * cannot roll back a newer local title (`updated_at` is the guard, the same
   * one `fillSessionsFromLocal` applies in the other direction).
   *
   * T727 (§8.4): the guard keeps the **content** from going backwards; it must
   * not also freeze the **status**. A listed row is live — including when the
   * server's `updated_at` did not move at all (a title-only edit elsewhere, a
   * reconnect, an agent that came back online with identical rows). So the
   * stamp is merged on top in both branches, and `put` receives the whole row:
   * a status-only `put` would replace the document and wipe `title`/`agent`.
   * The row is fetched with `engine.get` and re-put as `{...existing, ...stamp}`
   * so the *older* content survives while the status flips.
   */
  async function writeSummaries(rows: ReadonlyArray<Record<string, unknown>>): Promise<number> {
    const opened = storage;
    const engine = query;
    if (!opened || !engine) return 0;
    const view = opened.for(HOST0);
    const stamp = { local_state: 'live', last_seen_at: nowIso() };
    const docs: Record<string, unknown>[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const id = typeof row.id === 'string' ? row.id : '';
      if (!id) continue;
      const existing = engine.get('sessions', id);
      const next = typeof row.updated_at === 'string' ? row.updated_at : '';
      const current = typeof existing?.updated_at === 'string' ? existing.updated_at : '';
      if (existing && current >= next) {
        docs.push({ ...existing, ...stamp });
      } else {
        docs.push({ ...row, ...stamp });
      }
    }
    if (docs.length === 0) return 0;
    await view.put('sessions', docs);
    engine.applyDocs('sessions', docs);
    return docs.length;
  }

  /**
   * T727 (§v2.1-2) — the **only** writer of `local_state: 'replicas'`.
   *
   * The caller (the console's `reconcileScopeCompletion`) has already proved
   * that one `(host0, agent)` scope round trip was complete and that these ids
   * were not in it. What is left is the invariant (§v2.1-4 I1):
   *
   *     replicas ⇒ has_body
   *
   * so a namesake row with **no transcript** is left alone — it is a normal
   * `live` summary-only row, and marking it a copy would create the third state
   * the ADR deleted (`replicas` + `bytes === 0`,永久豁免时间淘汰).
   *
   * Like `writeSummaries`, the write is the whole row (`{...existing, ...stamp}`):
   * `put` replaces the document, so a status-only payload would drop the title.
   */
  async function markReplicas(
    updates: ReadonlyArray<{ id: string; last_seen_at: string }>,
  ): Promise<number> {
    const opened = storage;
    const engine = query;
    if (!opened || !engine) return 0;
    const view = opened.for(HOST0);
    const withBody = new Set((await bodyStats()).map((stat) => stat.sessionId));
    const docs: Record<string, unknown>[] = [];
    for (const update of updates) {
      const id = typeof update?.id === 'string' ? update.id : '';
      if (!id || !withBody.has(id)) continue; // I1: never a bodyless replicas row
      const existing = engine.get('sessions', id);
      if (!existing || isTombstone(existing)) continue;
      docs.push({ ...existing, local_state: 'replicas', last_seen_at: update.last_seen_at });
    }
    if (docs.length === 0) return 0;
    await view.put('sessions', docs);
    engine.applyDocs('sessions', docs);
    return docs.length;
  }

  async function touchSession(sessionId: string, at?: string): Promise<void> {
    const opened = storage;
    if (!opened || !sessionId) return;
    const parsed = at ? Date.parse(at) : Number.NaN;
    const stamp = Number.isFinite(parsed) ? parsed : now();
    if (!Number.isFinite(stamp)) return;
    if ((bodyTouches.get(sessionId) ?? 0) >= stamp) return;
    bodyTouches.set(sessionId, stamp);
    touchesRevision += 1;
    statsCache = null;
    // Advisory: a write failure only means the next pass ages this session by
    // its `updated_at` instead of the access time.
    await persistBodyTouches(opened.for(HOST0)).catch(() => undefined);
  }

  /**
   * The cache's contents, per session.
   *
   * SQLite answers through the optional `HostStorage.bodyStats()` aggregate
   * (`GROUP BY` + `SUM(length(...))`, no row hydration, no `JSON.stringify`);
   * IndexedDB / memory keep the JS fallback over the two `scan`s. The session
   * row's own `updated_at` and `local_state` are then merged in, exactly as
   * before — a session that was renamed/moved recently is newer than its
   * transcript.
   */
  async function bodyStats(): Promise<SessionBodyStat[]> {
    const engine = query;
    const opened = storage;
    if (!engine || !opened) return [];
    // Rows an event just applied may still sit in write-behind's 200ms batch;
    // the old in-memory stats saw them immediately, and the storage aggregate
    // must too. A no-op when the queue is empty.
    if (writeBehind) await writeBehind.flushNow().catch(() => undefined);
    const view = opened.for(HOST0);
    const bySession = new Map<string, SessionBodyStat>();
    const ensure = (sessionId: string): SessionBodyStat => {
      const existing = bySession.get(sessionId);
      if (existing) return existing;
      const created: SessionBodyStat = {
        sessionId,
        bytes: 0,
        messages: 0,
        parts: 0,
        touchedAt: bodyTouches.get(sessionId) ?? 0,
      };
      bySession.set(sessionId, created);
      return created;
    };

    let aggregates: SessionBodyAggregate[] | null = null;
    if (typeof view.bodyStats === 'function') {
      try {
        aggregates = await view.bodyStats();
      } catch {
        // A build without the SQL function (or a broken aggregate) falls back to
        // the same JS scan the other stores use — stats must never fail a list.
        aggregates = null;
      }
    }
    if (aggregates !== null) {
      for (const agg of aggregates) {
        if (!agg || typeof agg.session_id !== 'string' || !agg.session_id) continue;
        const stat = ensure(agg.session_id);
        stat.messages += Math.max(0, Number(agg.messages) || 0);
        stat.parts += Math.max(0, Number(agg.parts) || 0);
        stat.bytes += Math.max(0, Number(agg.bytes) || 0);
        if (typeof agg.newest_at === 'string') {
          const ms = Date.parse(agg.newest_at);
          if (Number.isFinite(ms)) stat.touchedAt = Math.max(stat.touchedAt, ms);
        }
      }
    } else {
      const [messages, parts] = await Promise.all([
        view.scan<Record<string, unknown>>('messages'),
        view.scan<Record<string, unknown>>('parts'),
      ]);
      for (const row of messages) {
        if (isTombstone(row)) continue;
        const sessionId = sessionIdOfRow(row);
        if (!sessionId) continue;
        const stat = ensure(sessionId);
        stat.messages += 1;
        stat.bytes += utf8Bytes(row);
        stat.touchedAt = Math.max(stat.touchedAt, rowStamp(row));
      }
      for (const row of parts) {
        if (isTombstone(row)) continue;
        const sessionId = sessionIdOfRow(row);
        if (!sessionId) continue;
        const stat = ensure(sessionId);
        stat.parts += 1;
        stat.bytes += utf8Bytes(row);
        stat.touchedAt = Math.max(stat.touchedAt, rowStamp(row));
      }
    }

    // A session that was renamed/moved recently is newer than its transcript:
    // counting the row's `updated_at` keeps a conversation the user is using
    // from aging out.
    for (const stat of bySession.values()) {
      const session = engine.get('sessions', stat.sessionId);
      if (session) {
        stat.touchedAt = Math.max(stat.touchedAt, rowStamp(session));
        // T728 (ADR §9.2): the planner has to know whether this body is a cache
        // entry or the only copy left. A row written before T727 carries no
        // field — that is a cache entry, so `live` is the honest default.
        stat.localState = session.local_state === 'replicas' ? 'replicas' : 'live';
      }
    }
    return [...bySession.values()].filter((stat) => stat.bytes > 0);
  }

  /**
   * T694 — the **second list's** input: every stored `sessions` row, plus the one
   * fact the row cannot carry itself (does a transcript exist for it?).
   *
   * `withBody` is the set `bodyStats()` just produced. Anything else — a row the
   * list wrote and nobody ever opened — has no body by definition, which is
   * precisely the cohort that used to have no eviction path at all. The row is
   * handed over whole so the pure plan can apply the same predicates the rest of
   * the package uses (`isNonCoreAgentRow`, `isTombstone`) instead of a second,
   * drifting copy of them here.
   */
  function summaryStats(withBody: ReadonlySet<string>): SessionSummaryStat[] {
    const engine = query;
    if (!engine) return [];
    const stats: SessionSummaryStat[] = [];
    for (const doc of engine.select<Record<string, unknown>>({ store: 'sessions' }).items) {
      const sessionId = typeof doc.id === 'string' ? doc.id : '';
      if (!sessionId) continue;
      stats.push({ sessionId, doc, hasBody: withBody.has(sessionId) });
    }
    return stats;
  }

  /** Cache key: the three stores `bodyStats()` reads + access-stamp changes. */
  function bodyStatsVersion(engine: QueryEngine): string {
    return (
      `${engine.versionOf('sessions')}:${engine.versionOf('messages')}:` +
      `${engine.versionOf('parts')}:${touchesRevision}`
    );
  }

  async function syncStats(): Promise<LocalSyncStats> {
    const engine = query;
    if (!engine) {
      return { policy: syncPolicy, sessions: 0, bytes: 0, bodies: [] };
    }
    const version = bodyStatsVersion(engine);
    if (statsCache && statsCacheVersion === version) return statsCache;
    const bodies = await bodyStats();
    statsCache = {
      policy: syncPolicy,
      sessions: bodies.length,
      bytes: bodies.reduce((sum, stat) => sum + stat.bytes, 0),
      bodies,
    };
    statsCacheVersion = version;
    return statsCache;
  }

  function evictBodies(options: {
    signal?: AbortSignal;
    nowMs?: number;
    policy?: SyncPolicyInput | null;
  } = {}): Promise<LocalEvictionReport> {
    // Reentrant: two callers (boot + a settings change) share one pass, so a
    // session cannot be selected by two plans and deleted twice.
    if (evictionRun) return evictionRun;
    const run = runEviction(options);
    evictionRun = run;
    return run.finally(() => {
      if (evictionRun === run) evictionRun = null;
    });
  }

  async function runEviction(options: {
    signal?: AbortSignal;
    nowMs?: number;
    policy?: SyncPolicyInput | null;
  }): Promise<LocalEvictionReport> {
    // T655: the effective policy for this pass — the boot policy with the
    // caller's fields laid over it. Undefined fields are dropped so a partial
    // override (`{ retentionMonths: 12 }`) keeps the layer's `maxBytes`.
    const effectivePolicy: SyncPolicy =
      options.policy == null
        ? syncPolicy
        : resolveSyncPolicy({ ...syncPolicy, ...definedOnly(options.policy) });
    const empty: LocalEvictionReport = {
      policy: effectivePolicy,
      evicted: [],
      reasons: {},
      bytesFreed: 0,
      sessions: 0,
      summaries: [],
      interrupted: false,
    };
    const opened = storage;
    const engine = query;
    if (!opened || !engine) return empty;
    const view = opened.for(HOST0);
    const stats = await bodyStats();
    const nowMs = typeof options.nowMs === 'number' ? options.nowMs : now();
    const plan = planBodyEviction(stats, effectivePolicy, nowMs);
    const statsById = new Map(stats.map((stat) => [stat.sessionId, stat]));
    const reasons: Record<string, EvictionReason> = {};
    const evicted: string[] = [];
    let bytesFreed = 0;
    let interrupted = false;

    for (const sessionId of plan.evict) {
      // Checked at a **session boundary**, the only point where stopping is
      // safe: every completed session is whole, and every skipped one is intact.
      if (options.signal?.aborted || closing || storage !== opened) {
        interrupted = true;
        break;
      }
      const stat = statsById.get(sessionId);
      // The plan is a snapshot taken at the start of the pass; the state that
      // decides *what kind of deletion* this is must be the durable one. Re-read
      // it here (one keyed read per evicted session, at a session boundary) so a
      // concurrent tab's `markReplicas` between plan and delete cannot leave a
      // `replicas` ghost, and a row that flipped back to `live` is not deleted as
      // a copy. A tombstone is the durable "this was deleted" record (§9.3): a
      // body may go, the row may not — physical deletion stays the sweep's job.
      const current = await view.get<Record<string, unknown>>('sessions', sessionId);
      const replica = current?.local_state === 'replicas' && !isTombstone(current);
      if (replica) {
        // T728 (I2): a replica is retired **with** its summary row — see
        // `evictReplica`. A `live` row keeps its summary so the list still
        // renders and reopening refills the body.
        await evictReplica(view, engine, sessionId);
      } else {
        await removeSessionBody(view, engine, sessionId);
      }
      evicted.push(sessionId);
      if (plan.reasons[sessionId]) reasons[sessionId] = plan.reasons[sessionId];
      bytesFreed += stat?.bytes ?? 0;
      if (bodyTouches.delete(sessionId)) {
        await persistBodyTouches(view).catch(() => undefined);
      }
      // Yield to the event loop between sessions: a long pass must not block a
      // render, and this is what makes the interruption above reachable.
      await Promise.resolve();
    }

    /* ------------------------- T694: the second list (empty agent summaries) */
    // Runs **after** the body pass and with the body pass's victims excluded, so
    // the two orders can never fight over one session: a row with a body is
    // decided by T728 (age/`replicas`/capacity) alone, even when that decision
    // was "delete the body, keep the row". Without the exclusion, a `live` row
    // whose body just went would look bodyless to this list and its summary —
    // the row the list still renders — would be deleted in the same pass.
    const summaries: string[] = [];
    const bodyEvicted = new Set(evicted);
    const classes = readAgentClasses?.() ?? null;
    const summaryPlan = planSummaryEviction(
      summaryStats(new Set(stats.map((stat) => stat.sessionId))),
      classes,
      effectivePolicy,
      nowMs,
    );
    const cutoff = syncRetentionCutoffMs(effectivePolicy, nowMs);

    for (const sessionId of summaryPlan.evict) {
      if (options.signal?.aborted || closing || storage !== opened) {
        interrupted = true;
        break;
      }
      if (bodyEvicted.has(sessionId)) continue; // T728 owns it this pass
      // Same discipline as the body pass: the plan is a snapshot, the decision is
      // taken on the durable row. Four things can have changed under it — a list
      // refresh stamped the row again (it is young now), another tab tombstoned
      // it (retention's, not ours), the directory arrived/gone (agent vs core),
      // or a body landed (the user opened it in another tab: T728's row now).
      const current = await view.get<Record<string, unknown>>('sessions', sessionId);
      if (!current || isTombstone(current)) continue;
      if (!isNonCoreAgentRow(current, classes)) continue;
      const clock = summaryClockMs(current);
      if (clock.ms === null || (cutoff !== null && clock.ms >= cutoff)) continue;
      if (await hasStoredBody(view, engine, sessionId)) continue;

      await retireEmptySummary(view, engine, sessionId);
      evicted.push(sessionId);
      summaries.push(sessionId);
      reasons[sessionId] = 'empty-agent-summary';
      if (bodyTouches.delete(sessionId)) {
        await persistBodyTouches(view).catch(() => undefined);
      }
      await Promise.resolve();
    }

    statsCache = null;
    return {
      policy: effectivePolicy,
      evicted,
      reasons,
      bytesFreed,
      sessions: evicted.length,
      summaries,
      interrupted,
    };
  }

  function sessionIdOf(
    bundle: LocalSessionWrite,
    messages: ReadonlyArray<Record<string, unknown>>,
    parts: ReadonlyArray<Record<string, unknown>>,
  ): string {
    const fromSession = bundle.session && typeof bundle.session.id === 'string' ? bundle.session.id : '';
    if (fromSession) return fromSession;
    for (const row of messages) {
      const id = sessionIdOfRow(row);
      if (id) return id;
    }
    for (const row of parts) {
      const id = sessionIdOfRow(row);
      if (id) return id;
    }
    return '';
  }

  /** One account-wide `meta` row: the whole stamp map, not one row per session. */
  async function persistBodyTouches(view: HostStorage): Promise<void> {
    const sessions: Record<string, string> = {};
    for (const [sessionId, ms] of bodyTouches) {
      sessions[sessionId] = new Date(ms).toISOString();
    }
    await view.put('meta', [{ key: BODY_TOUCH_META_KEY, v: 1, sessions } satisfies BodyTouchDoc]);
  }

  /* ------------------------------------------------------------ write path */

  async function enqueueWrite(input: LocalWriteInput): Promise<LocalWriteHandle> {
    const opened = storage;
    const engine = query;
    const box = outbox;
    if (!opened || !engine || !box) {
      throw new Error('composition-local-web: open() before enqueueWrite');
    }
    const kind = input.kind;
    if (!(LOCAL_WRITE_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`composition-local-web: "${String(kind)}" is not a local write kind`);
    }
    if (!input.local_id) throw new Error('composition-local-web: local_id is required');

    const view = opened.for(HOST0);
    const key = input.client_request_id ?? newLocalRequestId();
    const rows = normaliseRows(input.rows);
    const refs = refsOf(rows);
    const existing = await box.get(key);
    if (existing && existing.status !== 'failed') {
      // Same key twice: the first call owns the rows. Rewriting them here is
      // exactly how a retry becomes a second row — F2's local half.
      return { client_request_id: key, local_id: input.local_id, kind, status: existing.status, deduped: true };
    }

    // Keep the enqueue order across reloads: the sequence lives in the payload,
    // not in `client_request_id` (a prompt key is a random UUID).
    const seq = existing ? entryMeta(existing).seq : await nextLocalSeq(box);
    const payload = {
      ...(input.payload ?? {}),
      [LOCAL_WRITE_META_KEY]: { local_id: input.local_id, rows: refs, seq },
    };
    let wrote: RowRef[] = [];
    try {
      if (rows.length > 0) {
        await writeLocalRows(view, engine, rows);
        wrote = refs;
      }
      if (existing) {
        // A retry replays the original key: pending again, attempts + 1, same
        // entry — the service answers with the same message id (24h window).
        await box.retry(key);
      }
      const entry = await box.enqueue({
        kind: kind as OutboxKind,
        payload,
        session_id: input.session_id ?? null,
        client_request_id: key,
        base: input.base ?? null,
      });
      return {
        client_request_id: entry.client_request_id,
        local_id: input.local_id,
        kind,
        status: entry.status,
        deduped: existing !== undefined,
      };
    } catch (error) {
      if (wrote.length > 0) await removeLocalRows(view, engine, wrote).catch(() => undefined);
      throw error;
    }
  }

  async function pendingWrites(): Promise<LocalPendingWrite[]> {
    const box = outbox;
    if (!box) return [];
    const entries = (await box.list()).filter(
      (row) => row.status === 'pending' || row.status === 'inflight',
    );
    const pending: LocalPendingWrite[] = [];
    for (const entry of entries) {
      if (!(LOCAL_WRITE_KINDS as readonly string[]).includes(entry.kind)) continue;
      const meta = entryMeta(entry);
      pending.push({
        client_request_id: entry.client_request_id,
        local_id: meta.local_id,
        kind: entry.kind as LocalWriteKind,
        session_id: entry.session_id,
        status: entry.status,
        payload: publicPayload(entry.payload),
        attempts: entry.attempts,
        local_seq: meta.seq,
        created_at: entry.created_at,
        server_message_id: entry.server_message_id,
      });
    }
    // Enqueue order, not key order: a reconnect must resend the same sequence.
    return pending.sort(
      (a, b) =>
        a.local_seq - b.local_seq ||
        compare(a.created_at, b.created_at) ||
        compare(a.client_request_id, b.client_request_id),
    );
  }

  /** Settle exactly this entry: the replay path must not touch its siblings. */
  async function ackEntry(
    view: HostStorage,
    engine: QueryEngine,
    box: Outbox,
    entry: OutboxEntry,
    ack: LocalAckInput,
  ): Promise<void> {
    // The optimistic row goes away first: the server's row (when given) is
    // written under its own key, so one message can never render twice.
    await removeLocalRows(view, engine, entryMeta(entry).rows);
    const rows = normaliseRows(ack.rows);
    if (rows.length > 0) await writeLocalRows(view, engine, rows);

    if (entry.kind === 'prompt' && ack.server_id) {
      // `confirm` records the receipt (and removes the entry when the canonical
      // message already landed); the explicit remove makes sure no `confirmed`
      // projection lingers in a layer that never projects one.
      await box.confirm(entry.client_request_id, ack.server_id).catch(() => undefined);
      await removeEntry(view, entry.client_request_id);
    } else {
      // Session writes have no canonical conversation row to reconcile by id.
      await removeEntry(view, entry.client_request_id);
    }
  }

  async function ackWrite(localId: string, ack: LocalAckInput = {}): Promise<LocalAckResult> {
    const opened = storage;
    const engine = query;
    const box = outbox;
    if (!opened || !engine || !box) throw new Error('composition-local-web: open() before ackWrite');
    const view = opened.for(HOST0);
    const entries = (await box.list()).filter((row) => entryMeta(row).local_id === localId);
    const entry = newest(entries);
    const previous = localToServer.get(localId) ?? null;

    if (entry) {
      // A newer intent for the same temporary id supersedes the older ones
      // (rename→rename, pin→pin): the ack is the authoritative end state.
      for (const other of entries) {
        if (other !== entry) await removeEntry(view, other.client_request_id);
      }
      await ackEntry(view, engine, box, entry, ack);
    } else if (!ack.only_if_pending && normaliseRows(ack.rows).length > 0) {
      // Defensive replayed ack (a reload lost the entry): the row is keyed by
      // the server id, so writing it again is still exactly one row.
      await writeLocalRows(view, engine, normaliseRows(ack.rows));
    }

    const serverId = ack.server_id ?? previous;
    if (serverId) localToServer.set(localId, serverId);
    return { local_id: localId, server_id: serverId, deduped: entry === undefined };
  }

  /** Roll exactly this entry back (used by `rejectWrite` and the replay loop). */
  async function rejectEntry(
    view: HostStorage,
    engine: QueryEngine,
    box: Outbox,
    entry: OutboxEntry,
    reason: unknown,
  ): Promise<boolean> {
    await removeLocalRows(view, engine, entryMeta(entry).rows);
    let restored = false;
    if (entry.base && entry.kind !== 'prompt') {
      // Rename / pin / delete: the row before the intent is the rollback target.
      await writeLocalRows(view, engine, [{ store: 'sessions', doc: entry.base }]);
      restored = true;
    }
    if (entry.status === 'confirmed') await removeEntry(view, entry.client_request_id);
    else {
      await box.fail(entry.client_request_id, reason ?? 'rejected').catch(async () => {
        await removeEntry(view, entry.client_request_id);
      });
    }
    return restored;
  }

  async function rejectWrite(localId: string, reason?: unknown): Promise<LocalRejectResult> {
    const opened = storage;
    const engine = query;
    const box = outbox;
    if (!opened || !engine || !box) {
      throw new Error('composition-local-web: open() before rejectWrite');
    }
    const view = opened.for(HOST0);
    const entries = (await box.list()).filter((row) => entryMeta(row).local_id === localId);
    const entry = newest(entries);
    if (!entry) return { local_id: localId, restored: false };

    for (const other of entries) {
      if (other !== entry) await removeEntry(view, other.client_request_id);
    }
    const restored = await rejectEntry(view, engine, box, entry, reason);
    return { local_id: localId, restored };
  }

  async function settleWrite(localId: string): Promise<boolean> {
    const opened = storage;
    const engine = query;
    const box = outbox;
    if (!opened || !engine || !box) {
      throw new Error('composition-local-web: open() before settleWrite');
    }
    const view = opened.for(HOST0);
    const entries = (await box.list()).filter((row) => entryMeta(row).local_id === localId);
    const entry = newest(entries);
    if (!entry) return false;
    await removeLocalRows(view, engine, entryMeta(entry).rows);
    for (const row of entries) await removeEntry(view, row.client_request_id);
    return true;
  }

  async function replayPending(
    send: (command: LocalPendingWrite) => Promise<LocalReplayOutcome>,
  ): Promise<LocalReplayReport> {
    const opened = storage;
    const box = outbox;
    if (!opened || !box) throw new Error('composition-local-web: open() before replayPending');
    const view = opened.for(HOST0);
    let replayed = 0;
    let acked = 0;
    let failed = 0;

    for (const command of await pendingWrites()) {
      const entry = await box.get(command.client_request_id);
      if (!entry || (entry.status !== 'pending' && entry.status !== 'inflight')) continue;
      await box.markInflight(command.client_request_id);
      replayed += 1;
      try {
        const outcome = await send(command);
        if (outcome === 'retry') {
          // Still offline / the caller lost its transport: leave the intent
          // pending for the next reconnect instead of failing it.
          await resetPending(view, entry);
          continue;
        }
        if (outcome === 'handled') {
          // The sender owns this intent's settle/ack (the store reuses its own
          // send path for prompts).
          acked += 1;
          continue;
        }
        // Ack **this** entry, not every intent that shares its session id:
        // two pending renames under one session must settle one at a time.
        const engine = query;
        if (engine) await ackEntry(view, engine, box, entry, outcome);
        acked += 1;
      } catch (error) {
        // An answered refusal is a real failure: the optimistic row must go
        // away, and the entry stops being replayed.
        const engine = query;
        if (engine) await rejectEntry(view, engine, box, entry, error).catch(() => false);
        failed += 1;
      }
    }

    return { replayed, acked, failed, remaining: (await pendingWrites()).length };
  }

  return {
    get databaseName() {
      return databaseName;
    },
    get opened() {
      return storage !== null;
    },
    get status() {
      return status();
    },
    get syncPolicy() {
      return syncPolicy;
    },
    open,
    close,
    feed,
    readSessions,
    readSession,
    writeSession,
    writeSummaries,
    markReplicas,
    touchSession,
    syncStats,
    search,
    requestIndex,
    get searchCapability() {
      const view = storage ? storage.for(HOST0) : null;
      return view?.searchCapability ?? null;
    },
    searchProgress,
    searchBudget,
    evictBodies,
    enqueueWrite,
    pendingWrites,
    ackWrite,
    rejectWrite,
    settleWrite,
    replayPending,
  };
}

/**
 * Guard rail for the one thing a caller can get wrong from the outside: a
 * collection that is not part of the read path. Exported so the smoke test can
 * assert the allow-list instead of trusting the comment above.
 */
export function isLocalWritableStore(store: StoreName): boolean {
  return WRITE_STORES.has(store) && (STORE_NAMES as readonly string[]).includes(store);
}

function toSeq(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

/* ------------------------------------------------------------ write helpers */

/** A stored row, addressed by the business key (`docKey`). */
interface RowRef {
  store: StoreName;
  key: string;
}

interface EntryMeta {
  local_id: string;
  rows: RowRef[];
  seq: number;
}

/**
 * The bookkeeping sitting in `payload.$local`. It is deliberately *inside* the
 * payload the outbox already persists: no schema change, one journal.
 */
function entryMeta(entry: OutboxEntry): EntryMeta {
  const payload = entry.payload;
  const raw =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)[LOCAL_WRITE_META_KEY]
      : undefined;
  const meta = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const localId = typeof meta.local_id === 'string' ? meta.local_id : '';
  const seq = typeof meta.seq === 'number' && Number.isFinite(meta.seq) ? meta.seq : 0;
  const rows: RowRef[] = [];
  if (Array.isArray(meta.rows)) {
    for (const item of meta.rows) {
      if (!item || typeof item !== 'object') continue;
      const store = (item as Record<string, unknown>).store;
      const key = (item as Record<string, unknown>).key;
      if (typeof store === 'string' && STORE_NAMES.includes(store as StoreName)) {
        if (typeof key === 'string' && key) rows.push({ store: store as StoreName, key });
      }
    }
  }
  return { local_id: localId, rows, seq };
}

/** The intent payload without the layer's own bookkeeping. */
function publicPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return {};
  const copy = { ...(payload as Record<string, unknown>) };
  delete copy[LOCAL_WRITE_META_KEY];
  return copy;
}

/** Refuse anything outside the three optimistic collections (`sessions/messages/parts`). */
function normaliseRows(rows: ReadonlyArray<LocalWriteRow> | undefined): LocalWriteRow[] {
  const list: LocalWriteRow[] = [];
  for (const row of rows ?? []) {
    if (!row || !row.doc) continue;
    if (!WRITE_STORES.has(row.store)) {
      throw new Error(`composition-local-web: "${row.store}" cannot hold an optimistic row`);
    }
    if (docKey(row.store, row.doc) === undefined) {
      throw new Error(`composition-local-web: a "${row.store}" row without a key cannot be renamed`);
    }
    list.push({ store: row.store, doc: row.doc });
  }
  return list;
}

function refsOf(rows: ReadonlyArray<LocalWriteRow>): RowRef[] {
  const refs: RowRef[] = [];
  for (const row of rows) {
    const key = docKey(row.store, row.doc);
    if (key !== undefined) refs.push({ store: row.store, key });
  }
  return refs;
}

async function writeLocalRows(
  view: HostStorage,
  engine: QueryEngine,
  rows: ReadonlyArray<LocalWriteRow>,
): Promise<void> {
  const groups = new Map<StoreName, Record<string, unknown>[]>();
  for (const row of rows) {
    const group = groups.get(row.store) ?? [];
    group.push(row.doc);
    groups.set(row.store, group);
  }
  for (const [store, docs] of groups) {
    await view.put(store, docs);
    // Mirror immediately: `readSession()` right after the optimistic write must
    // see it, exactly like the back-fill path.
    engine.applyDocs(store, docs);
  }
}

async function removeLocalRows(
  view: HostStorage,
  engine: QueryEngine,
  refs: ReadonlyArray<RowRef>,
): Promise<void> {
  const groups = new Map<StoreName, string[]>();
  for (const ref of refs) {
    const group = groups.get(ref.store) ?? [];
    group.push(ref.key);
    groups.set(ref.store, group);
  }
  for (const [store, keys] of groups) {
    await view.remove(store, keys);
    engine.removeDocs(store, keys);
  }
}

async function removeEntry(view: HostStorage, clientRequestId: string): Promise<void> {
  await view.remove('outbox', [clientRequestId]);
}

async function resetPending(view: HostStorage, entry: OutboxEntry): Promise<void> {
  await view.put('outbox', [{ ...entry, status: 'pending' }]);
}

async function nextLocalSeq(box: Outbox): Promise<number> {
  let max = 0;
  for (const entry of await box.list()) {
    max = Math.max(max, entryMeta(entry).seq);
  }
  return max + 1;
}

/** Newest intent for a temporary id (a superseding rename/pin wins). */
function newest(entries: ReadonlyArray<OutboxEntry>): OutboxEntry | undefined {
  let best: OutboxEntry | undefined;
  for (const entry of entries) {
    if (!best) {
      best = entry;
      continue;
    }
    const a = entryMeta(entry);
    const b = entryMeta(best);
    if (
      a.seq > b.seq ||
      (a.seq === b.seq &&
        (compare(entry.created_at, best.created_at) > 0 ||
          (entry.created_at === best.created_at &&
            compare(entry.client_request_id, best.client_request_id) > 0)))
    ) {
      best = entry;
    }
  }
  return best;
}

function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/* ------------------------------------------------- T654: body helpers */

/** The session a stored row belongs to (`session_id` first, then `session`). */
function sessionIdOfRow(row: Record<string, unknown>): string {
  const id = row.session_id ?? row.session;
  return typeof id === 'string' ? id : '';
}

/** The newest timestamp a row itself carries, in epoch ms (`0` when none). */
function rowStamp(row: Record<string, unknown>): number {
  let newest = 0;
  for (const key of ['created_at', 'updated_at'] as const) {
    const value = row[key];
    if (typeof value !== 'string') continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > newest) newest = ms;
  }
  return newest;
}

/** One encoder for the whole module (constructed per row would be wasteful). */
const UTF8_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

/** UTF-8 length of one serialised row — the cache's size unit (see stats). */
function utf8Bytes(row: Record<string, unknown>): number {
  let json: string;
  try {
    json = JSON.stringify(row) ?? '';
  } catch {
    // A cyclic document cannot be produced by this layer, but a size estimate
    // must never throw on the eviction path.
    json = '';
  }
  return UTF8_ENCODER ? UTF8_ENCODER.encode(json).length : json.length;
}

/**
 * Drop one session's cached transcript — **messages first, then parts**.
 *
 * The order is the whole point: if the process dies between the two calls, the
 * session row is still there and its messages are gone, which `readSession`
 * reports as 「需同步」 (a miss) and the console refills. The other order would
 * leave messages whose parts vanished and render a transcript with holes — the
 * half-deleted state this task forbids. The leftover parts are harmless (the
 * read path drops parts that name no loaded message) and the next eviction pass
 * sweeps them because they still carry `session_id`.
 *
 * Tombstones are kept: they are the durable "this was deleted" record the
 * retention sweep needs (see `application/retention.ts`), and they carry no
 * text, so keeping them does not grow the cache.
 */
async function removeSessionBody(
  view: HostStorage,
  engine: QueryEngine,
  sessionId: string,
): Promise<void> {
  const messageKeys = await sessionBodyKeys(view, engine, 'messages', sessionId);
  if (messageKeys.length > 0) {
    await view.remove('messages', messageKeys);
    engine.removeDocs('messages', messageKeys);
  }
  const partKeys = await sessionBodyKeys(view, engine, 'parts', sessionId);
  if (partKeys.length > 0) {
    await view.remove('parts', partKeys);
    engine.removeDocs('parts', partKeys);
  }
}

/**
 * The non-tombstone keys of one session's body, from storage **and** the
 * engine's bounded mirror (an event row not flushed by write-behind yet is only
 * in the mirror). Storage tombstones are excluded by `scan` (`includeDeleted`
 * defaults to false), matching the old in-memory filter.
 */
async function sessionBodyKeys(
  view: HostStorage,
  engine: QueryEngine,
  store: 'messages' | 'parts',
  sessionId: string,
): Promise<string[]> {
  const keys = new Set<string>();
  const stored = await view.scan<Record<string, unknown>>(store, {
    equals: { session_id: sessionId },
  });
  for (const row of stored) {
    if (isTombstone(row)) continue;
    if (typeof row.id === 'string' && row.id) keys.add(row.id);
  }
  const mirrored = engine
    .select<Record<string, unknown>>({ store, where: { session_id: sessionId } })
    .items;
  for (const row of mirrored) {
    if (isTombstone(row)) continue;
    if (typeof row.id === 'string' && row.id) keys.add(row.id);
  }
  return [...keys];
}

/**
 * T728 (ADR §v2.1-4, invariant **I2**) — evicting a `replicas` body must also
 * retire the row that claims to be one.
 *
 * `removeSessionBody` deliberately never touches `sessions`: a `live` row is a
 * summary the list renders, and reopening it refills the body from the service.
 * A `replicas` row is different — its **whole value is the body** (ADR §8.1),
 * so `local_state:'replicas'` + `bytes === 0` would be the third state §8.1
 * deleted: a row that opens onto nothing, and, because the age rule exempts
 * `replicas`, one that is also permanently exempt from time eviction and
 * invisible to every later pass (the planner only receives sessions with
 * `bytes > 0`). So the summary goes with the body.
 *
 * Why the row first: this is the one durable invariant, and only one of the two
 * orders keeps it at *every* crash point. Row-then-body can be interrupted to
 * 「body without a summary」 — invisible in the list, still counted by
 * `bodyStats()` (it walks `messages`/`parts`, not `sessions`) and therefore
 * swept by the next pass as an ordinary body. Body-then-row can be interrupted
 * to the ghost this invariant forbids, which no pass can ever see again.
 *
 * The ADR's optional branch (downgrade to `live` instead of deleting when the
 * agent is online and a *complete* scope round trip still lists the session) is
 * **not** wired here: the layer receives neither `agentState` nor the round
 * trip's `seen` set — `reconcileScopeCompletion` lives in the console and
 * consumes `seen` immediately (T727). Taking that branch would mean inventing a
 * new channel for it, which ADR §v2.1-4 defers until the completion criterion
 * settles. Deleting the row keeps I2 true either way.
 */
async function evictReplica(
  view: HostStorage,
  engine: QueryEngine,
  sessionId: string,
): Promise<void> {
  await view.remove('sessions', [sessionId]);
  engine.removeDocs('sessions', [sessionId]);
  await removeSessionBody(view, engine, sessionId);
}

/** Does this session still have a (non-tombstone) message or part anywhere? */
async function hasStoredBody(
  view: HostStorage,
  engine: QueryEngine,
  sessionId: string,
): Promise<boolean> {
  for (const store of ['messages', 'parts'] as const) {
    const mirrored = engine
      .select<Record<string, unknown>>({ store, where: { session_id: sessionId } })
      .items.some((row) => !isTombstone(row));
    if (mirrored) return true;
    const stored = await view.count(store, { equals: { session_id: sessionId } });
    if (stored > 0) return true;
  }
  return false;
}

/**
 * T694 (ADR §v2.1-4, "bodyless agent rows") — retire one **empty** summary row.
 *
 * This is the mirror image of {@link evictReplica}, and the order is deliberately
 * reversed: there the body was the value and the row went with it; here there is
 * no body, and the row is the only thing to delete. Any transcript is removed
 * **first** anyway (normally a no-op — the plan only nominates rows with
 * `hasBody === false`), because the one unacceptable end state is a body whose
 * summary row is gone: it is invisible to `readSessions`, yet `bodyStats()` still
 * counts it, so it would sit there forever as an unreachable fragment.
 *
 * Then the whole-session assertion: after this function, that session must have
 * **no** `sessions` / `messages` / `parts` document left anywhere. `hasBody` was
 * false at plan time and again at delete time, `removeSessionBody` and `remove`
 * are exact, and the read model is this thread's — so a leftover row is a bug in
 * this code, not a race, and it must be loud rather than become the next ghost.
 */
async function retireEmptySummary(
  view: HostStorage,
  engine: QueryEngine,
  sessionId: string,
): Promise<void> {
  await removeSessionBody(view, engine, sessionId);
  await view.remove('sessions', [sessionId]);
  engine.removeDocs('sessions', [sessionId]);
  const left =
    (engine.get('sessions', sessionId) ? 1 : 0) +
    ((await hasStoredBody(view, engine, sessionId)) ? 1 : 0);
  if (left > 0) {
    throw new Error(
      `composition-local-web: ${sessionId} still has ${left} document(s) after its summary was retired`,
    );
  }
}

/** Load the persisted access stamps. A broken/missing row reads as empty. */
async function readBodyTouches(host: HostStorage): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  try {
    const doc = await host.get<Record<string, unknown>>('meta', BODY_TOUCH_META_KEY);
    const sessions = doc && typeof doc === 'object' ? doc.sessions : undefined;
    if (!sessions || typeof sessions !== 'object') return result;
    for (const [sessionId, value] of Object.entries(sessions as Record<string, unknown>)) {
      if (typeof value !== 'string') continue;
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) result.set(sessionId, ms);
    }
  } catch {
    // A missing/corrupt stamp row is a cache-quality problem, not a read failure.
  }
  return result;
}

/** A request key for the non-prompt intents (prompts always supply their own). */
function newLocalRequestId(): string {
  const crypto = globalThis.crypto as { randomUUID?: () => string } | undefined;
  const value = crypto?.randomUUID?.();
  if (value) return value;
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Drop keys whose value is `undefined`, so a partial override merged over a
 * resolved policy cannot silently reset the other fields to package defaults
 * (T655: `{ retentionMonths: 12 }` must keep the layer's own `maxBytes`).
 */
function definedOnly<T extends object>(input: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}
