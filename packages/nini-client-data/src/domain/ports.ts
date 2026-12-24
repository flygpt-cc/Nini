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
  /**
   * Relevance. In keyword mode this is `bm25()` (comparable only within one
   * `search_epoch`, §12.2). In a fused hybrid page it is the **RRF score**
   * (§14.13 #5) — a different axis entirely: never compare the two, and never
   * page a hybrid result with a bm25 cursor.
   */
  score?: number;
  /** A surrounding excerpt; the port never mutates the stored text. */
  snippet?: string;
  /**
   * Which retriever(s) produced this hit (T625 round 3). Absent in keyword mode
   * — a keyword page keeps the exact shape it had before hybrid existed, which
   * is what lets a degraded hybrid page be `deepEqual` to a keyword page.
   */
  match?: 'keyword' | 'semantic' | 'both';
}

/**
 * Why a `mode: 'hybrid'` query was answered by keywords only (T625 round 3).
 *
 * These are the four states the card names, and they are **product-visible**
 * (an ops gate counts them, the UI says "keyword only"), so they are a closed
 * union rather than a free string:
 *
 *   - `disabled`   — `semantic.enabled === false`, or no provider was injected
 *                    (the package default: no network, no model);
 *   - `budget`     — the month's token ceiling is spent (or is `0`), so no
 *                    query embedding may be paid for;
 *   - `offline`    — the provider threw (network down, model unreachable): the
 *                    **error never reaches the caller**, the page is keywords;
 *   - `no-vectors` — this host has no stored part vector at all, so there is
 *                    nothing to fuse (and nothing worth spending a token on);
 *   - `dim-mismatch` — vectors exist but **not one of them could be compared**
 *                    with this query: the stored dimension is not the provider's
 *                    (a provider swapped under an unchanged `model` name, a
 *                    misconfigured endpoint, a half-finished re-embed under the
 *                    new model — §14.13 #4). It is a *degradation*, not an
 *                    empty result: the UI showing "semantic search is on" while
 *                    every query was answered by keywords only is exactly the
 *                    "让用户以为搜不到 = 没有" defect this round exists to stop.
 */
export type SearchDegradedReason =
  | 'disabled'
  | 'budget'
  | 'offline'
  | 'no-vectors'
  | 'dim-mismatch';

export interface SearchQuery {
  text: string;
  limit?: number;
  /** Opaque page cursor from a prior `ok` result. */
  cursor?: string;
  /** When present, the query is scoped to one session (§4 "会话内 LIKE"). */
  sessionId?: string;
  /**
   * Retrieval mode (T625 round 3). `'keyword'` — the default, and the entire
   * behaviour of every earlier slice — is the FTS5/`LIKE` ranking. `'hybrid'`
   * adds one recall pass over the stored vectors and fuses the two with RRF;
   * it is an **explicit opt-in** precisely because it is the only mode whose
   * result shape (`match`, `fusion`, `degraded`) and score units differ.
   */
  mode?: 'keyword' | 'hybrid';
}

/**
 * `shortfall: true` means "the page window was eaten by orphans / `building`
 * rows, so there may be more real hits after this cursor" (§12.4). A bare
 * `{ status: 'ok', items: [] }` is reserved for "the string genuinely does not
 * exist" (contract C6); an empty page that merely ran out of a short window is
 * a `shortfall`, never a silent empty (§13.2 C14).
 *
 * The three "may be less than you think" axes are **not** interchangeable
 * (§12.4) and each has its own field:
 *
 *   - `shortfall` — *this page* was eaten by rows that cannot be rendered;
 *   - `partial`   — the *index* is still being built (§9.6: `indexedRows` /
 *                   `totalRows` / `percent` say how far);
 *   - `historyComplete` — the *host's history* is only half resynced: its
 *                   `hosts.data_epoch` is behind `meta.data_epoch` (C16). Every
 *                   `ok` result of a stale host must say `false`.
 *
 * `restarted: true` means "the cursor you handed me could not be used, so this
 * page is the **first** page again" — the caller must discard any rows it has
 * already rendered for this query and start over. There are **two** reasons, and
 * they are not interchangeable (`reason` says which):
 *
 *   - `index_changed` — the cursor was valid but its `search_epoch` is stale: the
 *     index was rebuilt and bm25 is only comparable inside one epoch (§12.2);
 *   - `cursor-unreadable` — the cursor could not be decoded at all (an older
 *     format after an upgrade, a corrupted/truncated value). This is **not** the
 *     same as "no cursor": an empty/absent cursor is a normal first page and must
 *     leave `restarted` undefined. Collapsing the two is what made every page
 *     silently replay page 1 in the `v1.<score>.<rowid>` era.
 *
 * So `restarted` is a superset of "the index changed": always branch on the flag
 * to reset paging state, and on `reason` only if the UI wants to explain why.
 */
export type SearchResult =
  | {
      status: 'ok';
      items: SearchHit[];
      shortfall?: boolean;
      reason?: string;
      /**
       * The opaque continuation token. Absent means "there is no next page".
       *
       * Both modes are paginable (T639) but their cursors are **not
       * interchangeable**: a keyword page's cursor is `v2.…` / `v1.…` (bm25 or
       * the one-session `LIKE` keyset), a fused hybrid page's is `v3.…`
       * (`{epoch, offset, queryHash, candidatesHash, limit, model}`). Handing one
       * mode the other's cursor is a restart, never a silent replay. `null` is
       * kept in the type only for older writers; this adapter always omits the
       * field instead of emitting `null` (keyword and hybrid alike, so a degraded
       * hybrid page is `deepEqual` to the keyword page it came from).
       */
      cursor?: string | null;
      /** §9.6 / C9: index still building for this host. */
      partial?: boolean;
      /** Rows in `search_docs` for the host (C9). */
      indexedRows?: number;
      /** Indexable `parts` rows of the host (C9). */
      totalRows?: number;
      /** `indexedRows / totalRows`, integer 0–100 (C9). */
      percent?: number;
      /** C16: `hosts.data_epoch == meta.data_epoch`. `false` ⇒ history gap. */
      historyComplete?: boolean;
      /**
       * The cursor was unusable, so this is page 1 again. `reason` distinguishes
       * `index_changed` (epoch moved) from `cursor-unreadable` (could not decode);
       * an absent/empty cursor must leave this undefined.
       */
      restarted?: boolean;
      /**
       * `mode: 'hybrid'` and the two lists were actually fused. Absent on a
       * degraded page: nothing was fused there, and claiming it would be a lie.
       *
       * A fused page is a **recall window**: the vector recall stops at the
       * Top-K sessions and each side is capped at `HYBRID_RECALL_WINDOW`, so a
       * page that *looks* complete may still be bounded (`shortfall`,
       * `reason: 'semantic-topk'`). Paging through the window is exact
       * (`v3.` cursor, offset into a deterministically recomputed fusion); the
       * bound is what stops before "all of it".
       */
      hybrid?: boolean;
      /**
       * The fusion function, when `hybrid` is set. RRF (`k = 60`) is the only
       * one, and it is named in the result because `score` is in **its** units.
       */
      fusion?: 'rrf';
      /**
       * Hybrid fell back to keywords (§14.13 #5). The page is then *exactly* a
       * keyword page — same `items`, same order, same cursor semantics — plus
       * this one field, so a caller can say "仅关键词匹配" without re-querying.
       */
      degraded?: { reason: SearchDegradedReason };
      /**
       * T651 — this page also served sessions the index budget stopped, via the
       * substring (`LIKE`) scan. Their hits are **appended** after the ranked
       * page (deduplicated by part id), because bm25 and a scan order are not
       * comparable. Absent on a host with no `over_budget` session.
       */
      degraded_scan?: boolean;
      /**
       * @deprecated (T639) A fused hybrid page now carries its own `v3.` cursor,
       * so it no longer emits this. Kept in the type so a caller written against
       * the round-3 contract still compiles; the adapter never sets it.
       */
      cursorUnsupported?: true;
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
   *
   * **`put('parts', …)` marks the batch's sessions dirty, exactly like
   * `commitEvents`** (T631): a SQLite build with an FTS5 index notifies the
   * indexer after the commit and pays **+2 statements per batch** (a
   * deduplicated `search_dirty` UPSERT + one `search_sessions` `DO NOTHING`,
   * independent of row count). Every other store, and every build without a
   * usable index (`capability !== 'fts5'` or `searchScope === 'off'`), pays
   * nothing. So there is no "write path that is not indexed": whichever way a
   * caller writes part text, `search()` will see it.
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
   * P0 local-DB startup — optional transcript pushdown: the newest `limit`
   * messages of one session and their parts, tombstones filtered. Absent =>
   * the caller falls back to session-scoped `scan`s (correct on every store,
   * just less efficient). SQLite answers it with bounded indexed statements.
   */
  sessionPage?(sessionId: string, options?: SessionPageQuery): Promise<SessionPageResult>;

  /**
   * P0 local-DB startup — optional per-session body aggregate (`syncStats` /
   * eviction). Absent => the caller scans `messages`/`parts` and serialises
   * rows in JS (the IndexedDB/memory fallback). SQLite answers it with `GROUP
   * BY` / `SUM(length(...))`, never materialising the rows.
   */
  bodyStats?(): Promise<SessionBodyAggregate[]>;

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

  /**
   * §13.1 `minChars(scope)`: the shortest query this implementation promises to
   * serve, **per scope**. `all` is the cross-session index (`fts5` = 3, the
   * trigram size; `linear` = 1) and `session` is the one-session fallback
   * (`LIKE`, 1 on every indexed implementation). Optional for the same reason
   * `search` is: a `none` implementation has no minimum to promise.
   *
   * A caller uses this to size the search box's "keep typing" hint, so the
   * number must match what `search()` actually does — the contract asserts the
   * two agree (C3), which is why it is reported rather than hard-coded in the UI.
   */
  minChars?(scope: 'session' | 'all'): number;

  /**
   * §8.3 `requestIndex(session)` — the **Web `onDemand`** trigger: mark one
   * session as needing an index without touching its text. A `full`-scope
   * implementation (desktop/mobile) is a no-op: everything is indexed anyway.
   *
   * It exists so "open a session → index that session" needs no second port: the
   * UI calls this on open and `search()` otherwise never enumerates history
   * (§11 "按需四条": no background fill, no prewarm, no idle sweep).
   */
  requestIndex?(sessionId: string): Promise<void>;
}

/**
 * The semantic-search seam (§14.13, T625 round 2).
 *
 * A **semantic** port, not an SQL one: it takes text and returns vectors, and
 * says nothing about where the model lives. The package therefore ships **no
 * vendor SDK and makes no HTTP request of its own** — the implementation is
 * injected by the caller (App / Web / tests). With no provider (the default,
 * `null`) `enabled` is false and not one call is ever made, which is what keeps
 * the default build network-free.
 *
 * `model` + `dim` are part of the identity: vectors are stored per
 * `(storage_key, model)` and the dimension is recorded with the bytes, so a
 * model switch is a new column of data rather than an overwrite (design
 * §14.13 #4). `tokens` is the provider's own accounting, returned so the
 * caller-side budget (a product-visible monthly limit) is charged from the same
 * number the model reports, never a local guess.
 */
export interface EmbeddingProvider {
  readonly model: string;
  readonly dim: number;
  embed(texts: string[]): Promise<{ vectors: Float32Array[]; tokens: number }>;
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
