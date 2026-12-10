import type {
  AccountScope,
  CursorDoc,
  HostId,
  Mutation,
  ScanQuery,
  SessionBundle,
  StoreName,
} from './types';
import type { SearchCapability } from '../kernel/search-text';

/**
 * `SearchCapability` lives in `kernel/search-text` (order −1) so both domain and
 * infrastructure can use it without an upward dependency; `ports` re-exports it
 * so callers keep a single `import ... from './ports'` for the port vocabulary.
 */
export type { SearchCapability };

/**
 * Search is an **optional** capability (§6.2, §13.1, ADR-0052). An
 * implementation that does not implement it simply omits `search` and
 * `searchCapability`; the view then behaves exactly as before. Nothing in the
 * required 10 host methods changes by one character — ADR-0049's "11 required
 * methods" already miscounted the `host` property, and search is not one of
 * them either.
 *
 * The result is a **discriminated union, not an exception**: "not supported"
 * and "need more characters" are normal answers a UI renders, never a thrown
 * error. That is what lets the same call site drive three very different
 * platforms (FTS5 desktop, trigram Web, linear CI) without try/catch branches.
 */
export interface SearchHit {
  host: HostId;
  sessionId: string;
  messageId: string;
  partId: string;
  /** Relevance, comparable only within one `search_epoch` (§12.2). */
  score?: number;
  /** A surrounding excerpt; the port never mutates the stored text. */
  snippet?: string;
}

export interface SearchQuery {
  text: string;
  limit?: number;
  /** Opaque page cursor from a prior `ok` result. */
  cursor?: string;
  /** When present, the query is scoped to one session (§4 "会话内 LIKE"). */
  sessionId?: string;
}

/**
 * `shortfall: true` means "the page window was eaten by orphans / `building`
 * rows, so there may be more real hits after this cursor" (§12.4). A bare
 * `{ status: 'ok', items: [] }` is reserved for "the string genuinely does not
 * exist" (contract C6); an empty page that merely ran out of a short window is
 * a `shortfall`, never a silent empty (§13.2 C14).
 */
export type SearchResult =
  | {
      status: 'ok';
      items: SearchHit[];
      shortfall?: boolean;
      reason?: string;
      cursor?: string;
    }
  | { status: 'need_more_chars'; minChars: number }
  | { status: 'unsupported'; reason: string };

/**
 * The one persistence port every platform implements (§6.1).
 *
 * Two shapes, one invariant:
 *
 *   - `StoragePort` is the **base**: only the database-level lifecycle
 *     (`open` / `close` / `wipeScope` / `quota`) plus `for(host)`.
 *   - `HostStorage` is a **view bound to one host**: every data method, with no
 *     `host` parameter to forget.
 *
 * A base port deliberately has no `get`/`put`/`scan`. "Which host's data?" is
 * therefore answered by construction — you cannot reach a row without first
 * naming a host, so a missing host is a type error rather than a silent read of
 * the wrong partition.
 *
 * The invariant this slice exists to prove: a batch of event-derived mutations
 * and `persisted_seq = upToSeq` are written **in one transaction** (I7). A crash
 * therefore leaves either both visible or neither — never "cursor ahead of the
 * data it claims to describe".
 */
export interface StoragePort {
  /** Open (and, on first use, create) the account-scoped database. */
  open(scope: AccountScope): Promise<void>;

  close(): Promise<void>;

  /** Purge every store for the open account (§6.6 step 3). */
  wipeScope(): Promise<void>;

  quota(): Promise<{ usageBytes: number; quotaBytes: number }>;

  /** The only data entry point: a view bound to `host`. Memoised per host. */
  for(host: HostId): HostStorage;

  /**
   * Every host that has a row in the account database's `hosts` registry, in
   * insertion order. A fresh scope returns `[]` (the registry is written when a
   * host first persists data — slice 3 owns that write, not this one).
   */
  hosts(): Promise<readonly HostId[]>;

  /**
   * Delete every row of one host partition in a single transaction: the 17
   * host-scoped stores by `host_id`, plus the `hosts` registry row itself.
   * `meta` / `keys` / `user_prefs` / `projects` are account-wide and survive —
   * deleting them would lock the account out of its own ciphertext (§6.6).
   */
  deleteHost(host: HostId): Promise<{ deleted: number }>;
}

/**
 * One host's slice of the open database.
 *
 * Schema v3 makes `host` real: the 14 `STORAGE_KEY_STORES` are keyed by
 * `<host>:<raw>` (`storage_key`) and carry `host_id`; the 3 diagnostic/outbox
 * stores keep their own key but carry `host_id`; `meta` / `keys` / `hosts` /
 * `user_prefs` / `projects` are account-wide and are passed through untouched.
 * Callers keep handing over **raw** business keys (`docKey`) and raw prefixes;
 * the view performs the mapping, so `application` never names `storage_key`.
 */
export interface HostStorage {
  readonly host: HostId;

  get<T = Record<string, unknown>>(store: StoreName, key: string): Promise<T | undefined>;

  getMany<T = Record<string, unknown>>(
    store: StoreName,
    keys: string[],
  ): Promise<Array<T | undefined>>;

  scan<T = Record<string, unknown>>(store: StoreName, query?: ScanQuery): Promise<T[]>;

  /**
   * `keys` are **business** keys (`docKey`): the view maps them to `storage_key`
   * before touching the store, so a raw key is what every caller always passes.
   */
  put<T extends Record<string, unknown>>(store: StoreName, docs: T[]): Promise<void>;

  remove(store: StoreName, keys: string[]): Promise<void>;

  /**
   * Atomically write every mutation of the batch **and** the global cursor at
   * `persisted_seq = upToSeq` (§6.1, §6.4 P0-2).
   */
  commitEvents(mutations: Mutation[], upToSeq: number): Promise<void>;

  getCursor(): Promise<CursorDoc | undefined>;

  /**
   * Non-event cursor writes only (rebuild start/finish, mode changes). Event
   * data must go through `commitEvents`, never through `setCursor` + `put`.
   */
  setCursor(patch: Partial<Omit<CursorDoc, 'stream_id'>>): Promise<CursorDoc>;

  /** Session row + transcript, tombstones filtered (§9.4 step 2). */
  loadSession(sessionId: string): Promise<SessionBundle | undefined>;

  count(store: StoreName, query?: ScanQuery): Promise<number>;

  /**
   * The capability this implementation actually probed (§6.2). **Optional**:
   * an implementation that never sets it is declaring `'none'` — there is no
   * default object to construct and no method to stub. Callers read
   * `view.searchCapability ?? 'none'`.
   *
   * Storage-level, not per-host: a host whose slot was exhausted still reports
   * the storage's capability — its own `search()` returns
   * `{ status: 'unsupported', reason: 'host-not-indexed' }` instead (§13.1).
   */
  readonly searchCapability?: SearchCapability;

  /**
   * Optional cross-session search. Absent ⇒ capability is `'none'`; a caller
   * must branch on `searchCapability` first, never call blindly. When present,
   * every "cannot serve this" case is a discriminated `SearchResult`, never a
   * throw (§13.2 C2).
   */
  search?(query: SearchQuery): Promise<SearchResult>;
}

/**
 * Transport port (§3.2) — the event-stream seam.
 *
 * `sync-engine` consumes decoded frames; it never knows whether they came from a
 * WebSocket, a test harness or an in-process daemon. Implementations:
 *
 *   - `transport-websocket`   (infrastructure, production Web/desktop)
 *   - `transport-controllable` (infrastructure, tests: loss / delay / reorder /
 *     disconnect / corrupt / `resync.required`)
 *
 * The frame vocabulary itself lives in `domain/events`; this port only moves
 * opaque decoded frames plus the three control signals a client cannot infer
 * from the data (`state`, `resync`, dropped frames).
 */
export type TransportState = 'idle' | 'connecting' | 'live' | 'offline' | 'closed';

export interface ResyncSignal {
  since: number;
  latest: number;
}

export interface TransportHandlers {
  /** One decoded frame. May be malformed; the applier quarantines it (§5.1). */
  onFrame(frame: unknown): void;
  onState?(state: TransportState): void;
  /**
   * `resync.required { since, latest }` (§5.4 B). It is a *global rebuild*
   * signal, never a per-session patch, so it is surfaced separately from the
   * frame stream and routed to `SyncEngine.resync()`.
   */
  onResync?(signal: ResyncSignal): void;
  /** A frame was dropped before decode (offline / oversize / simulated loss). */
  onDrop?(info: { reason: string; bytes?: number }): void;
}

export interface TransportPort {
  readonly state: TransportState;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  subscribe(handlers: TransportHandlers): () => void;
}

/**
 * Cross-tab leadership lease (§11.3) — a faithful subset of `Web Locks`.
 *
 * `request()` mirrors Web Locks' `request(name, cb)`: `onGranted` runs once
 * the exclusive lock is held (immediately when free, later when another tab
 * holds it), and the lock stays held until the tab calls the `release` it was
 * given. A tab that never got granted is a follower — there is no separate
 * "try" path, which is exactly how Web Locks queues waiters.
 *
 * `null` (environment has no Web Locks, e.g. SSR / old WebView) means the
 * coordinator degrades to a single writer = itself (§11.3).
 */
export interface LeaderLockPort {
  request(lockName: string, onGranted: (release: () => void) => void): void;
}

/**
 * `BroadcastChannel('nini-db')` seam (§6.2, §11.3).
 *
 * Messages are structured-cloned by the real implementation, so callers only
 * ever receive plain objects. The coordinator owns role/command/ack/invalidate/
 * purge/kill-switch traffic; the gateway and the ops gate never touch
 * `BroadcastChannel` directly.
 */
export interface ChannelPort {
  post(message: unknown): void;
  subscribe(handler: (message: unknown) => void): () => void;
  close(): void;
}
