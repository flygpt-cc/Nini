/**
 * Local data layer — the thin interface the store talks to.
 *
 * Same reason `./shadowTap.ts` exists: `store/useStore.ts` must be able to reach
 * the local read path **without** pulling the data layer's types into every
 * script that type-checks the store (24 scripts in `apps/web/scripts` compile
 * `store/useStore.ts` with a minimal tsconfig that knows only `@nini/sdk-ts`).
 * This module therefore imports nothing and holds no layer state beyond the two
 * seams below.
 *
 * Three behaviours, no more:
 *
 *   1. **Local read is ON by default; only an explicit `'off'` costs nothing.**
 *      The switch (`localStorage['nini.dataLayer']`) is read once at module
 *      load. `'off'` (kill switch) and `'shadow'` (shadow layer only — the read
 *      path stays the old one) turn it off; unset, `'local'`, `'on'` and any
 *      other value keep it on. When it is off, `publishLocalFrame` and
 *      `localRead()` return immediately — no import, no database handle, no
 *      buffering, nothing that costs the console anything.
 *   2. **Arming happens at load, attaching happens at boot.** Frames that arrive
 *      between "connected" and the boot effect are *held*, not dropped: a
 *      dropped frame is a seq hole, and the layer cannot repair one without a
 *      rebuild callback (which this slice deliberately does not wire).
 *   3. **The read seam is injectable.** `./localBoot` installs the real provider
 *      (`readSessions` / `readSession` / `writeSession`); a test installs a fake
 *      one and drives the store without IndexedDB. `localRead()` returning
 *      `null` **is** the "no layer yet / degraded" signal — the store then keeps
 *      its old behaviour.
 *
 * Default-on does **not** mean default-crash: the boot opens the database only
 * after the console connected, and every step of it (import, open, feed)
 * degrades to the old read path with one `console.warn`. What this module owns
 * is only the switch and the seams; the failure handling lives in `./localBoot`.
 *
 * The provider is typed structurally (`unknown` document shapes) on purpose: the
 * conversion to the console's `Message`/`Part`/`Session` happens in the store,
 * through the same tolerant parsers the network path already uses.
 *
 * T648 — the seam is **store-agnostic**. `./localBoot` decides which
 * `StoragePort` backs it (`IndexedDbStorage` in a browser, `SqliteStorage` +
 * `./tauriSqlExecutor` in the desktop shell); nothing in this file knows, and
 * nothing here may branch on the platform. A second switch here would be a second
 * place for "desktop reads differently" to appear.
 */

/** `localStorage['nini.dataLayer']` — `off` / `shadow` are the only opt-outs. */
export const LOCAL_FLAG_KEY = 'nini.dataLayer';

/** Kill switch: the console keeps its pre-local behaviour, zero cost. */
export const LOCAL_FLAG_OFF = 'off';

/** Shadow layer only: the shadow boot still runs, the **read** path does not. */
export const LOCAL_FLAG_SHADOW = 'shadow';

/** The explicit value that also means "on" (documented for operators). */
export const LOCAL_FLAG_VALUE = 'local';

/** `localStorage`-like; narrow on purpose so a fake is one method. */
export interface LocalFlagStore {
  getItem(key: string): string | null;
}

/**
 * Is the local read path on?
 *
 * On by default. **Off only for the two explicit values**: `off` (kill switch)
 * and `shadow` (shadow-only debugging — reading from the shadow database would
 * be wrong, and reading locally is what the operator is trying to exclude).
 * Any other value (`local`, `on`, `1`, a typo) stays on, because the default
 * must not be flipped by a value nobody documented.
 *
 * A `localStorage` that throws (Safari private mode, disabled storage) or does
 * not exist (Node) is also **on**: the switch is not what makes IndexedDB
 * available, and `./localBoot` still degrades cleanly if it is not.
 */
export function localRequested(store: LocalFlagStore | null | undefined): boolean {
  if (!store) return true;
  try {
    const value = store.getItem(LOCAL_FLAG_KEY)?.trim().toLowerCase();
    return value !== LOCAL_FLAG_OFF && value !== LOCAL_FLAG_SHADOW;
  } catch {
    return true;
  }
}

/** What one local read returns (raw documents; the store parses them). */
export interface LocalBundleLike {
  session?: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
  parts: Array<Record<string, unknown>>;
  /**
   * P1 cold start — the local page is the newest N messages, `true` when older
   * messages exist outside this page (same meaning as `SessionPageResult.has_more`).
   * Optional so a fake / older layer keeps working (missing ⇒ `false`).
   */
  has_more?: boolean;
}

/** The bundle the store hands back after a network read (back-fill only). */
export interface LocalWriteBundle {
  session?: Record<string, unknown> | null;
  messages?: ReadonlyArray<Record<string, unknown>>;
  parts?: ReadonlyArray<Record<string, unknown>>;
}

/**
 * The read seam. `null` from the registry means "flag off or degraded".
 *
 * Every method may throw: the store wraps its calls (one `console.warn`, then
 * the old behaviour). That is stated here so no caller assumes these are safe.
 */
export interface LocalReadProvider {
  readSessions(): Promise<ReadonlyArray<Record<string, unknown>>>;
  /**
   * P1 cold start: `options.limit` asks for a bounded page (the package's
   * `readSession(id, { limit })`, default 100 = Web `INITIAL_PAGE`). Optional so
   * a fake / older layer keeps its two-argument-free shape.
   */
  readSession(
    sessionId: string,
    options?: { limit?: number },
  ): Promise<LocalBundleLike | undefined>;
  writeSession(bundle: LocalWriteBundle): Promise<unknown>;
  /**
   * T654 — list-page summaries only (no transcript). Optional so a fake /
   * older layer keeps working: the store then simply does not back-fill the
   * list, and behaviour is the pre-T654 one.
   */
  writeSummaries?(rows: ReadonlyArray<Record<string, unknown>>): Promise<unknown>;
  /**
   * T727 — the **one** writer of `local_state: 'replicas'` (ADR §v2.1-2): the
   * ids a *complete* `(host0, agent)` round trip did not list. Optional so a
   * fake / older layer keeps working — without it nothing is ever marked a copy,
   * which is the conservative direction (an over-stale `live`, never a wrongly
   * demoted row). The layer itself refuses bodyless rows (§v2.1-4 I1).
   */
  markReplicas?(updates: ReadonlyArray<{ id: string; last_seen_at: string }>): Promise<unknown>;
  /** T654 — last local access stamp (retention clock). */
  touchSession?(sessionId: string, at?: string): Promise<unknown>;
  /** T654 — what the cache holds (`sessions` = sessions with a body). */
  syncStats?(): Promise<LocalSyncStatsLike>;
  /** T654 — evict expired/oversized transcripts (whole sessions). */
  evictBodies?(options?: {
    signal?: AbortSignal;
    nowMs?: number;
    /** T655 — retention for this pass only (the open DB keeps its boot policy). */
    policy?: LocalEvictionPolicyLike | null;
  }): Promise<LocalEvictionLike>;
  /**
   * T651 — search the **synced subset** through the local index (FTS5) or the
   * substring scan. Optional so a test fake / older layer keeps working: the
   * store then simply offers no local search box (it never fakes an empty page).
   */
  search?(query: {
    text: string;
    limit?: number;
    cursor?: string;
    sessionId?: string;
  }): Promise<LocalSearchPageLike>;
  /** T651 — index **this** session (the on-demand trigger). Never awaited for a build. */
  requestIndex?(sessionId: string): Promise<unknown>;
  /** T651 — the probed capability (`'fts5'` / `'linear'` / `'none'`). */
  readonly searchCapability?: string | null;
  /** T651 — non-blocking 「索引中」 state. */
  searchProgress?(): Promise<LocalSearchProgressLike | null>;
  /** T651 — budget + measured footprint. */
  searchBudget?(): Promise<LocalSearchBudgetLike | null>;
  /** The policy the layer runs (diagnostics / settings read-back). */
  readonly syncPolicy?: LocalSyncPolicyLike;
  /** Diagnostics only (`database_name` is asserted by the node test). */
  readonly status?: {
    open?: boolean;
    database_name?: string;
    /** P1 cold start — the layer's durable stream cursor (stream `since`). */
    persisted_seq?: number;
  };
}

/** The subset of the package's `LocalSyncStats` the console reads. */
export interface LocalSyncStatsLike {
  sessions: number;
  bytes: number;
  policy?: LocalSyncPolicyLike;
}

/** The subset of the package's `SyncPolicy` the console echoes/asserts. */
export interface LocalSyncPolicyLike {
  scope?: string;
  prefetchPages?: number;
  retentionMonths?: number | 'permanent';
  maxBytes?: number;
}

/* ------------------------------------------------------------ T651: search */

/** One hit of `LocalWebLayer.search()`, as the store renders it. */
export interface LocalSearchHitLike {
  sessionId: string;
  messageId: string;
  partId: string;
  score?: number;
  snippet?: string;
}

/**
 * The layer's answer. Same discriminated shape the storage port uses: "too
 * short" and "this platform has no index" are values, not exceptions.
 */
export type LocalSearchPageLike =
  | {
      status: 'ok';
      items: LocalSearchHitLike[];
      cursor?: string;
      shortfall?: boolean;
      reason?: string;
      /** T651: some hits came from the budget-degraded substring scan. */
      degraded_scan?: boolean;
    }
  | { status: 'need_more_chars'; minChars: number }
  | { status: 'unsupported'; reason: string };

/** 「索引中 N%」 — read while a session's index builds; never blocks a paint. */
export interface LocalSearchProgressLike {
  capability: string;
  building: boolean;
  partial: boolean;
  indexedRows: number;
  totalRows: number;
  percent: number;
  over_budget_sessions: number;
}

/** The budget + its口径, for diagnostics. */
export interface LocalSearchBudgetLike {
  scope: string;
  budget_bytes: number | null;
  footprint_bytes: number;
  measured_by: 'injected' | 'file';
  over_budget_sessions: number;
}

/** What one eviction pass removed (whole sessions only). */
export interface LocalEvictionLike {
  evicted: string[];
  bytesFreed?: number;
  interrupted?: boolean;
}

/**
 * T655/T677 — the retention and size cap to use for one eviction pass. The
 * policy is fixed when the database opens, so a settings change reaches the
 * next purge through this override instead of a restart. Partial: fields left
 * out keep the layer's value (the console sets `retentionMonths` and
 * `maxBytes`, each only when the user has an explicit choice stored).
 */
export interface LocalEvictionPolicyLike {
  retentionMonths?: number | 'permanent';
  maxBytes?: number;
}

/* ------------------------------------------------------------- write seam */

/** One optimistic document written before the send. */
export interface LocalWriteRowLike {
  store: string;
  doc: Record<string, unknown>;
}

/** A user intent the layer must persist before the caller sends it. */
export interface LocalWriteCommandLike {
  kind: 'prompt' | 'rename' | 'pin' | 'delete';
  local_id: string;
  session_id?: string | null;
  client_request_id?: string;
  payload?: Record<string, unknown>;
  rows?: ReadonlyArray<LocalWriteRowLike>;
  base?: Record<string, unknown> | null;
}

/** The server's answer for a temporary id. */
export interface LocalWriteAckLike {
  rows?: ReadonlyArray<LocalWriteRowLike>;
  server_id?: string | null;
  /** Stream-driven ack: settle only when an intent is actually pending. */
  only_if_pending?: boolean;
}

/** A pending intent, as the replay path sees it. */
export interface LocalPendingWriteLike {
  client_request_id: string;
  local_id: string;
  kind: 'prompt' | 'rename' | 'pin' | 'delete';
  session_id: string | null;
  status: string;
  payload: Record<string, unknown>;
  attempts: number;
  local_seq: number;
  created_at: string;
  server_message_id: string | null;
}

/** What the sender answers per replayed command. */
export type LocalReplayOutcomeLike = 'handled' | 'retry' | LocalWriteAckLike;

/**
 * The write seam. `null` means the local database is off or degraded and the
 * store must behave exactly like the pre-local build (pure network).
 */
export interface LocalWriteProvider {
  enqueueWrite(command: LocalWriteCommandLike): Promise<unknown>;
  pendingWrites(): Promise<LocalPendingWriteLike[]>;
  ackWrite(localId: string, ack?: LocalWriteAckLike): Promise<unknown>;
  rejectWrite(localId: string, reason?: unknown): Promise<unknown>;
  settleWrite(localId: string): Promise<unknown>;
  replayPending(
    send: (command: LocalPendingWriteLike) => Promise<LocalReplayOutcomeLike>,
  ): Promise<unknown>;
}

export type LocalFrameSink = (event: unknown) => void;

/** Frames held while the boot is importing / opening IndexedDB. */
const HOLD_LIMIT = 500;

/** Read once, at module load (the switch is documented as load-time). */
const armed = localRequested(defaultStore());

let sink: LocalFrameSink | null = null;
let provider: LocalReadProvider | null = null;
let writer: LocalWriteProvider | null = null;
let held: unknown[] = [];
let forwarded = 0;
let dropped = 0;
let enabled = armed;

/** True when the switch was on at load. */
export function localTapArmed(): boolean {
  return armed;
}

/** The store's only call into the local layer's frame path. Never throws. */
export function publishLocalFrame(event: unknown): void {
  if (sink) {
    forwarded += 1;
    sink(event);
    return;
  }
  if (!enabled) return;
  if (held.length >= HOLD_LIMIT) {
    held.shift();
    dropped += 1;
    return;
  }
  held.push(event);
}

/** Install the layer's sink and drain whatever was held. Called by the boot. */
export function attachLocalSink(next: LocalFrameSink): void {
  sink = next;
  enabled = true;
  const queued = held;
  held = [];
  for (const event of queued) {
    forwarded += 1;
    next(event);
  }
}

/** Silence the frame path and release the held frames (boot failed / stopped). */
export function detachLocalTap(): void {
  sink = null;
  writer = null;
  enabled = false;
  held = [];
}

/** The read seam: `null` whenever the local layer is off or degraded. */
export function localRead(): LocalReadProvider | null {
  return provider;
}

/** Install (or, with `null`, remove) the read seam. */
export function setLocalReadProvider(next: LocalReadProvider | null): void {
  provider = next;
}

/* -------------------------------------------- P1 cold start: boot control */

/**
 * The boot control seam (`./localColdStart` registers it at module load).
 *
 * It exists for the same reason the read/write seams do: `store/useStore.ts`
 * must be able to *wait for* an early local boot, reconcile a cached server id
 * with the real `/api/info` answer and align the local cursor — without
 * importing `./localBoot` (whose type-only `@nini/client-data` imports the
 * minimal store test tsconfigs cannot resolve). `null` (a store-only test, or
 * a build that never loaded the cold-start module) means every hook is a no-op
 * and the store keeps the pre-P1 behaviour.
 */
export interface LocalIdentitySync {
  /** True when the cached `server_id` differed from `/api/info` and the layer was reopened. */
  switched: boolean;
  /** The server id the stopped (cached) layer was opened for; `null` when unknown. */
  previousServerId: string | null;
}

export interface LocalBootControl {
  /** The early boot (or an identity re-sync) currently in flight, if any. */
  pending(): Promise<unknown> | null;
  /**
   * Align a running layer with the confirmed `/api/info` `server_id`.
   * Resolves with the switch report when a cached layer for another server was
   * closed and reopened; `undefined` (or `{switched:false}`) when the ids match
   * or nothing was running. Never deletes the old local cache.
   */
  syncIdentity(serverId: string): Promise<LocalIdentitySync | undefined | void>;
  /** Move a running layer's cursor forward to the console's attach seq. */
  alignCursor(seq: number): Promise<void>;
}

let bootControl: LocalBootControl | null = null;

/** Install (or, with `null`, remove) the cold-start control seam. */
export function setLocalBootControl(next: LocalBootControl | null): void {
  bootControl = next;
}

/** The cold-start control seam, `null` when no cold-start module is loaded. */
export function localBootControl(): LocalBootControl | null {
  return bootControl;
}

/** The write seam: `null` whenever the local layer is off or degraded. */
export function localWrite(): LocalWriteProvider | null {
  return writer;
}

/** Install (or, with `null`, remove) the write seam. */
export function setLocalWriteProvider(next: LocalWriteProvider | null): void {
  writer = next;
}

/** Diagnostics (covered by `scripts/local-read.test.mjs`). */
export function localTapStats(): {
  armed: boolean;
  attached: boolean;
  hasProvider: boolean;
  hasWriter: boolean;
  held: number;
  forwarded: number;
  dropped: number;
} {
  return {
    armed,
    attached: sink !== null,
    hasProvider: provider !== null,
    hasWriter: writer !== null,
    held: held.length,
    forwarded,
    dropped,
  };
}

/** Test seam: forget the load-time arm so one process can prove both states. */
export function armLocalTapForTest(on: boolean): void {
  enabled = on;
}

function defaultStore(): LocalFlagStore | null {
  // `typeof window` first: Node exposes a `localStorage` getter that warns (and
  // returns undefined) unless the process was started with `--localstorage-file`.
  if (typeof window === 'undefined') return null;
  try {
    return (globalThis as { localStorage?: LocalFlagStore }).localStorage ?? null;
  } catch {
    return null;
  }
}
