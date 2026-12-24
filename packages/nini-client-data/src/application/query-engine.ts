import type { HostStorage } from '../domain/ports';
import type {
  Mutation,
  SessionPageQuery,
  SessionPageResult,
  StoreName,
} from '../domain/types';
import {
  DEFAULT_SESSION_PAGE_LIMIT,
  docKey,
  isTombstone,
} from '../domain/types';
import type {
  OrderBy,
  PendingRow,
  QueryResult,
  QuerySpec,
  QueryStore,
  TranscriptResult,
} from '../domain/query-model';
import {
  QUERY_HYDRATE_STORES,
  QUERY_ON_DEMAND_STORES,
  assertLimit,
  compareByOrder,
  compareParts,
  compareTranscript,
  defaultComparator,
  defaultOrderBy,
  encodeCursor,
  encodePartsCursor,
  matchesWhere,
  partsRowsAfter,
  rowsAfter,
  specKey,
} from '../domain/query-model';
import type { OutboxEntry } from './outbox';
import { projectPendingRows } from './outbox';

/**
 * query-engine (application layer, order 2) — design §4.4 / §9.1.
 *
 * One job: answer `select` **synchronously** from an in-memory mirror and tell
 * subscribers when *their* slice changed. The mirror is fed by three writers,
 * all called by the composition root:
 *
 *   - `apply(mutations)`     the mutations an applied event produced (before
 *                            write-behind persists them — readers see the same
 *                            order the cursor claims);
 *   - `hydrate()`            one scan per **small** store after `storage.open()`
 *                            (`messages`/`parts` are read on demand through
 *                            `readSessionPage()` and only lately touched rows
 *                            stay in the mirror, bounded by `LARGE_MIRROR_LIMIT`);
 *   - `applyDocs/removeDocs` local writes (outbox rows) via a mirroring
 *                            HostStorage decorator in `composition/web`.
 *
 * Invariants this module owns:
 *
 *   - transcript order is canonical `(created_at, id)` (§4.4); `pending_writes`
 *     never enter that comparator — they are appended at the tail ordered by
 *     `local_key` (I8) and never paged;
 *   - `loadMore` reads the keyset cursor from `history.oldest_seq` / `before`
 *     and hands it to the injected `loadOlder`; a backfilled page is merged
 *     into the mirror and (optionally) persisted through the write sink, but it
 *     never moves the event cursor (§5.4 C);
 *   - search only ever looks at canonical rows. Pending writes are returned by
 *     `select({store:'pending_writes'})` / the transcript tail instead — they
 *     are **explicitly excluded** from search results (chosen policy, §4.4).
 */

export interface QueryPage {
  session_id: string;
  messages?: Array<Record<string, unknown>>;
  parts?: Array<Record<string, unknown>>;
  has_more?: boolean;
  oldest_seq?: number | null;
}

export type QueryLoadOlderFn = (
  sessionId: string,
  cursor?: string,
) => Promise<QueryPage | null | undefined>;

/** The narrow write-behind surface `loadMore` needs (structurally SyncEngine's). */
export interface QueryWriteSink {
  enqueueLocal(mutations: Mutation[]): void;
  flushNow(): Promise<unknown>;
}

export interface QueryEngineOptions {
  /** Needed for `hydrate()` and `loadMore`'s `history` read. */
  storage?: HostStorage;
  loadOlder?: QueryLoadOlderFn;
  writeSink?: QueryWriteSink;
  nowIso?: () => string;
  /** Notification batching clock. Default: `queueMicrotask`. */
  scheduler?: (flush: () => void) => void;
  /** Stores hydrated by `hydrate()`; defaults to §4.2's event-owned stores. */
  hydrateStores?: readonly StoreName[];
}

export interface SearchInput {
  session_id?: string;
  text: string;
  limit?: number;
}

export interface SearchHit {
  kind: 'message' | 'part';
  id: string;
  session_id: string | null;
  message_id: string | null;
  text: string;
  created_at: string | null;
}

export interface LoadMoreResult extends TranscriptResult {
  /** Rows merged into the mirror by this call. */
  loaded: number;
  /** Cursor actually handed to `loadOlder` (`history.oldest_seq` or `before`). */
  request_cursor: string | null;
}

export interface QueryEngineStats {
  documents: number;
  subscriptions: number;
  cache_entries: number;
  notifications: number;
}

type Doc = Record<string, unknown>;
type Comparator = (a: Doc, b: Doc) => number;

const CACHE_LIMIT = 256;

/** Default transcript page size, re-exported for callers of the engine. */
export { DEFAULT_SESSION_PAGE_LIMIT };

/**
 * Upper bound on the mirror of a large store (`messages` / `parts`).
 *
 * Those two tables are no longer hydrated (`QUERY_HYDRATE_STORES`); the mirror
 * only holds rows produced by live events / local writes / `prefetchFrame`, so
 * it needs a ceiling to stay flat over a long session. Oldest keys are dropped
 * (Map insertion order) and the read model versions are bumped so a cached
 * `select` snapshot can never describe evicted rows.
 */
const LARGE_MIRROR_LIMIT = 4096;

export interface QuerySessionPage extends SessionPageResult {
  session_id: string;
  limit: number;
}

export class QueryEngine {
  readonly #storage?: HostStorage;
  readonly #loadOlder?: QueryLoadOlderFn;
  readonly #writeSink?: QueryWriteSink;
  readonly #nowIso: () => string;
  readonly #scheduler: (flush: () => void) => void;
  readonly #hydrateStores: readonly StoreName[];

  readonly #mirror = new Map<StoreName, Map<string, Doc>>();
  readonly #versions = new Map<string, number>();
  readonly #cache = new Map<string, { version: string; result: unknown }>();
  readonly #subs = new Set<{
    spec: QuerySpec;
    cb: () => void;
    signature: string;
  }>();

  #scheduled = false;
  #notifications = 0;

  constructor(options: QueryEngineOptions = {}) {
    this.#storage = options.storage;
    this.#loadOlder = options.loadOlder;
    this.#writeSink = options.writeSink;
    this.#nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.#scheduler =
      options.scheduler ?? ((flush) => queueMicrotask(flush));
    this.#hydrateStores = options.hydrateStores ?? QUERY_HYDRATE_STORES;
  }

  get stats(): QueryEngineStats {
    let documents = 0;
    for (const map of this.#mirror.values()) documents += map.size;
    return {
      documents,
      subscriptions: this.#subs.size,
      cache_entries: this.#cache.size,
      notifications: this.#notifications,
    };
  }

  /**
   * Monotonic version of one store's mirror. `LocalWebLayer` uses it as the
   * invalidation key of `syncStats()` so a health frame (or any frame whose
   * mutations never touch `messages`/`parts`/`sessions`) does not force a
   * re-aggregation.
   */
  versionOf(store: StoreName): number {
    return this.#versions.get(`store:${store}`) ?? 0;
  }

  /* ------------------------------------------------------------- mirror I/O */

  /** Synchronous read for `EventApplier.resolveDoc` and internal projections. */
  get(store: QueryStore, key: string): Doc | undefined {
    if (store === 'transcript' || store === 'pending_writes') return undefined;
    return this.#store(store).get(key);
  }

  /**
   * Load every hydrated store into the mirror (one scan each, §9.4 step 1).
   *
   * Default stores are the small ones (`QUERY_HYDRATE_STORES`): `messages` and
   * `parts` are read on demand (`readSessionPage` / `sessionPage`) and only
   * recently touched rows are mirrored (bounded by `LARGE_MIRROR_LIMIT`).
   */
  async hydrate(): Promise<void> {
    if (!this.#storage) throw new Error('query-engine: hydrate() requires a storage port');
    for (const store of this.#hydrateStores) {
      const rows = await this.#storage.scan<Doc>(store);
      const map = new Map<string, Doc>();
      for (const row of rows) {
        const key = docKey(store, row);
        if (key !== undefined) map.set(key, row);
      }
      this.#mirror.set(store, map);
      this.#bumpStore(store);
      for (const row of rows) this.#bumpDoc(store, row);
    }
  }

  /**
   * Preload the docs a frame's projection resolves by key (`message.completed`,
   * `message.deleted`, `part.delta`) from storage into the bounded mirror.
   *
   * `EventApplier.resolveDoc` is synchronous, and `messages`/`parts` are not
   * hydrated, so without this a streamed delta arriving after a restart would
   * merge into `undefined` and overwrite the persisted text. Best-effort: a
   * storage read failure is left to the normal feed path.
   */
  async prefetchFrame(frame: unknown): Promise<void> {
    const storage = this.#storage;
    if (!storage) return;
    for (const ref of frameResolvedDocs(frame)) {
      if (this.#store(ref.store).has(ref.key)) continue;
      const doc = await storage.get<Doc>(ref.store, ref.key).catch(() => undefined);
      if (!doc) continue;
      const key = docKey(ref.store, doc) ?? ref.key;
      const map = this.#store(ref.store);
      map.set(key, doc);
      this.#bumpDoc(ref.store, doc);
      this.#bumpStore(ref.store);
      this.#pruneLargeStore(ref.store);
    }
  }

  /**
   * The newest `limit` (default 100) messages of one session and their parts,
   * oldest→newest, tombstones filtered — read from storage on demand.
   *
   * Storage rows are merged with the engine's bounded mirror so a row an event
   * just applied (still pending write-behind) overrides the persisted copy,
   * and a tombstone mirrored by `apply()` hides the row. `has_more` is true
   * when older messages exist outside the page (`storagePage.has_more` or
   * extra rows the mirror contributed).
   */
  async readSessionPage(
    sessionId: string,
    options: SessionPageQuery = {},
  ): Promise<QuerySessionPage> {
    const limit = normalisePageLimit(options.limit);
    const storagePage = await this.#storageSessionPage(sessionId, limit);

    const messages = new Map<string, Doc>();
    for (const row of storagePage.messages) {
      const id = text(row.id);
      if (id !== null) messages.set(id, row);
    }
    for (const doc of this.#store('messages').values()) {
      if (doc.session_id !== sessionId) continue;
      const id = text(doc.id);
      if (id === null) continue;
      if (isTombstone(doc)) messages.delete(id);
      else messages.set(id, doc);
    }
    const visible = [...messages.values()].sort(compareTranscript);
    const pageMessages = limit === 0 ? [] : visible.slice(-limit);
    const hasMore = storagePage.has_more || visible.length > pageMessages.length;

    const selectedIds = new Set<string>();
    for (const row of pageMessages) {
      const id = text(row.id);
      if (id !== null) selectedIds.add(id);
    }
    const parts = new Map<string, Doc>();
    for (const row of storagePage.parts) {
      if (isTombstone(row)) continue;
      const messageId = text(row.message_id);
      if (messageId === null || !selectedIds.has(messageId)) continue;
      const id = text(row.id);
      if (id !== null) parts.set(id, row);
    }
    for (const doc of this.#store('parts').values()) {
      if (doc.session_id !== sessionId) continue;
      const messageId = text(doc.message_id);
      if (messageId === null || !selectedIds.has(messageId)) continue;
      const id = text(doc.id);
      if (id === null) continue;
      if (isTombstone(doc)) parts.delete(id);
      else parts.set(id, doc);
    }
    const pageParts = [...parts.values()].sort(compareParts).filter((row) => !isTombstone(row));
    return {
      session_id: sessionId,
      messages: pageMessages.filter((row) => !isTombstone(row)),
      parts: pageParts,
      has_more: hasMore,
      limit,
    };
  }

  async #storageSessionPage(
    sessionId: string,
    limit: number,
  ): Promise<{ messages: Doc[]; parts: Doc[]; has_more: boolean }> {
    const storage = this.#storage;
    if (!storage) return { messages: [], parts: [], has_more: false };
    if (typeof storage.sessionPage === 'function') {
      const page = await storage.sessionPage(sessionId, { limit });
      return {
        messages: [...(page.messages ?? [])],
        parts: [...(page.parts ?? [])],
        has_more: page.has_more === true,
      };
    }
    const allMessages = (
      await storage.scan<Doc>('messages', { equals: { session_id: sessionId } })
    )
      .filter((row) => !isTombstone(row))
      .sort(compareTranscript);
    const hasMore = allMessages.length > limit;
    const pageMessages = limit === 0 ? [] : allMessages.slice(-limit);
    const ids = new Set<string>();
    for (const row of pageMessages) {
      const id = text(row.id);
      if (id !== null) ids.add(id);
    }
    let pageParts: Doc[] = [];
    if (ids.size > 0) {
      pageParts = (
        await storage.scan<Doc>('parts', { equals: { session_id: sessionId } })
      )
        .filter((row) => !isTombstone(row))
        .filter((row) => {
          const messageId = text(row.message_id);
          return messageId !== null && ids.has(messageId);
        })
        .sort(compareParts);
    }
    return { messages: pageMessages, parts: pageParts, has_more: hasMore };
  }

  /** Apply the mutations an event produced, in batch (§5.5). */
  apply(mutations: readonly Mutation[]): void {
    if (mutations.length === 0) return;
    for (const mutation of mutations) {
      const map = this.#store(mutation.store);
      const previous = map.get(mutation.key);
      if (mutation.op === 'put') {
        if (!mutation.doc || typeof mutation.doc !== 'object') {
          throw new Error(`query-engine: put mutation for ${mutation.store} carries no document`);
        }
        const doc = mutation.doc as Doc;
        map.set(mutation.key, doc);
        this.#bumpDoc(mutation.store, doc);
        this.#pruneLargeStore(mutation.store);
      } else {
        map.delete(mutation.key);
        this.#bumpDoc(mutation.store, previous);
      }
      this.#bumpStore(mutation.store);
    }
    this.#scheduleNotify();
  }

  /** Mirror a direct (non-event) storage write, e.g. an outbox row. */
  applyDocs(store: StoreName, docs: readonly Doc[]): void {
    if (docs.length === 0) return;
    const map = this.#store(store);
    for (const doc of docs) {
      const key = docKey(store, doc);
      if (key === undefined) continue;
      map.set(key, doc);
      this.#bumpDoc(store, doc);
    }
    this.#pruneLargeStore(store);
    this.#bumpStore(store);
    this.#scheduleNotify();
  }

  /** Mirror a direct (non-event) storage delete. */
  removeDocs(store: StoreName, keys: readonly string[]): void {
    if (keys.length === 0) return;
    const map = this.#store(store);
    let touched = false;
    for (const key of keys) {
      const previous = map.get(key);
      if (previous === undefined) continue;
      map.delete(key);
      this.#bumpDoc(store, previous);
      touched = true;
    }
    if (touched) {
      this.#bumpStore(store);
      this.#scheduleNotify();
    }
  }

  /** Account switch / logout: nothing survives (§6.6). */
  clear(): void {
    this.#mirror.clear();
    this.#versions.clear();
    this.#cache.clear();
    for (const sub of this.#subs) sub.signature = this.#signature(sub.spec);
  }

  /* ---------------------------------------------------------------- queries */

  select<T = Doc>(spec: QuerySpec): QueryResult<T> | TranscriptResult<T> {
    assertLimit(spec.limit);
    const key = specKey(spec);
    const version = this.#signature(spec);
    const cached = this.#cache.get(key);
    if (cached && cached.version === version) {
      return cached.result as QueryResult<T> | TranscriptResult<T>;
    }
    const result =
      spec.store === 'transcript'
        ? this.#selectTranscript(spec, version)
        : this.#selectRows(spec, version);
    this.#remember(key, version, result);
    return result as QueryResult<T> | TranscriptResult<T>;
  }

  /**
   * Notify on the next flush when the spec's version changed. Multiple bumps in
   * one tick coalesce into one call; unaffected specs are never notified (§9.1).
   */
  subscribe<T = Doc>(spec: QuerySpec, cb: (result: QueryResult<T> | TranscriptResult<T>) => void): () => void {
    assertLimit(spec.limit);
    const entry = { spec, signature: this.#signature(spec), cb: () => {
      cb(this.select<T>(spec));
    } };
    this.#subs.add(entry);
    return () => {
      this.#subs.delete(entry);
    };
  }

  /** Run any pending batched notifications now (tests, teardown). */
  flushNotifications(): void {
    this.#scheduled = false;
    for (const sub of this.#subs) {
      const next = this.#signature(sub.spec);
      if (next === sub.signature) continue;
      sub.signature = next;
      this.#notifications += 1;
      sub.cb();
    }
  }

  /**
   * §5.4 C: grow history depth. Cursor = `options.before` ?? `history.oldest_seq`.
   * The page is merged into the mirror; when a write sink is wired the same
   * rows are persisted as *local* writes (never advancing the event cursor).
   */
  async loadMore(sessionId: string, options: { before?: string; limit?: number } = {}): Promise<LoadMoreResult> {
    if (!this.#loadOlder) {
      throw new Error('query-engine: loadMore() requires a loadOlder callback');
    }
    assertLimit(options.limit);
    const history = this.get('history', sessionId);
    const oldestSeq = typeof history?.oldest_seq === 'number' ? history.oldest_seq : null;
    const cursor = options.before ?? (oldestSeq === null ? null : String(oldestSeq));
    const page = await this.#loadOlder(sessionId, cursor ?? undefined);

    const mutations: Mutation[] = [];
    if (page) {
      const now = this.#nowIso();
      for (const row of page.messages ?? []) {
        const id = text(row.id);
        if (!id) continue;
        mutations.push(
          putDoc('messages', id, row, now, {
            session_id: text(row.session_id) ?? sessionId,
          }),
        );
      }
      for (const row of page.parts ?? []) {
        const id = text(row.id);
        if (!id) continue;
        mutations.push(
          putDoc('parts', id, row, now, {
            session_id: text(row.session_id) ?? sessionId,
          }),
        );
      }
      const historyPatch: Doc = { session_id: sessionId };
      if (page.oldest_seq !== undefined && page.oldest_seq !== null) {
        historyPatch.oldest_seq = page.oldest_seq;
      }
      historyPatch.has_more = page.has_more ? 1 : 0;
      mutations.push(putDoc('history', sessionId, historyPatch, now, {}));
    }

    if (mutations.length > 0) {
      this.apply(mutations);
      if (this.#writeSink) {
        this.#writeSink.enqueueLocal(mutations);
        await this.#writeSink.flushNow();
      }
    }

    const result = this.select<Doc>({
      store: 'transcript',
      where: { session_id: sessionId },
      limit: options.limit ?? 50,
    }) as TranscriptResult<Doc>;
    return { ...result, loaded: mutations.length, request_cursor: cursor };
  }

  /**
   * Canonical-only search (§4.4) over the mirrored rows. A pending prompt is
   * deliberately **not** returned here — the UI lists `pending_writes` above the
   * results, unsorted into them. This is the hardcoded half of the "single list
   * or explicit exclusion" choice.
   *
   * `messages`/`parts` are no longer hydrated, so this only sees rows that are
   * in the bounded mirror; the production local search is
   * `LocalWebLayer.search` → storage FTS/scan.
   */
  search(input: SearchInput): QueryResult<SearchHit> {
    assertLimit(input.limit);
    const needle = input.text.trim().toLowerCase();
    const hits: SearchHit[] = [];
    if (needle) {
      for (const doc of this.#store('messages').values()) {
        if (input.session_id && doc.session_id !== input.session_id) continue;
        const textValue = typeof doc.text === 'string' ? doc.text : null;
        if (textValue && textValue.toLowerCase().includes(needle)) {
          hits.push(hit('message', doc, textValue));
        }
      }
      for (const doc of this.#store('parts').values()) {
        if (input.session_id && doc.session_id !== input.session_id) continue;
        const textValue = typeof doc.text === 'string' ? doc.text : null;
        if (textValue && textValue.toLowerCase().includes(needle)) {
          hits.push(hit('part', doc, textValue));
        }
      }
    }
    hits.sort(
      (a, b) =>
        compareStrings(a.created_at, b.created_at) ||
        compareStrings(a.id, b.id) ||
        compareStrings(a.kind, b.kind),
    );
    const total = hits.length;
    const items = input.limit === undefined ? hits : hits.slice(0, input.limit);
    return {
      store: 'transcript',
      items,
      total,
      has_more: items.length < total,
      cursor: null,
      version: this.#signature({ store: 'transcript', where: input.session_id ? { session_id: input.session_id } : undefined }),
    };
  }

  /* ---------------------------------------------------------------- internal */

  #selectTranscript(spec: QuerySpec, version: string): TranscriptResult<Doc> {
    const sessionId = spec.where?.session_id;
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error("query-engine: transcript query needs where.session_id");
    }
    const orderBy = defaultOrderBy('transcript');
    const canonical = [...this.#store('messages').values()]
      .filter((doc) => matchesWhere(doc, spec.where))
      .sort(compareTranscript);
    const total = canonical.length;
    const range = spec.before ? rowsAfter(canonical, spec.before, orderBy) : canonical;
    const page = spec.limit === undefined ? range : range.slice(0, spec.limit);
    const pending = projectPendingRows(this.#outboxRows(), sessionId) as unknown as PendingRow[];
    const last = page[page.length - 1];
    const history = this.get('history', sessionId);
    return {
      store: 'transcript',
      items: [...page, ...(pending as unknown as Doc[])],
      total,
      has_more: page.length < range.length,
      cursor: last ? encodeCursor(last.created_at, last.id) : null,
      version,
      canonical_count: page.length,
      pending_count: pending.length,
      pending,
      oldest_seq: typeof history?.oldest_seq === 'number' ? history.oldest_seq : null,
    };
  }

  #selectRows(spec: QuerySpec, version: string): QueryResult<Doc> {
    // `parts` is the one store whose order is a comparator, not a field: the
    // protocol has no `ordinal`, and `compareParts` sorts `oc_msg_x:2` before
    // `oc_msg_x:10` where a plain id string compare gets it backwards.
    const partsOrder = spec.store === 'parts' && spec.orderBy === undefined;
    const orderBy: OrderBy = spec.orderBy ?? defaultOrderBy(spec.store);
    const comparator: Comparator = spec.orderBy
      ? (a, b) => compareByOrder(a, b, spec.orderBy as OrderBy)
      : defaultComparator(spec.store);
    const rows = [...this.#storeFor(spec.store).values()]
      .filter((doc) => matchesWhere(doc, spec.where))
      .sort(comparator);
    const total = rows.length;
    const range = spec.before
      ? partsOrder
        ? partsRowsAfter(rows, spec.before)
        : rowsAfter(rows, spec.before, orderBy)
      : rows;
    const items = spec.limit === undefined ? range : range.slice(0, spec.limit);
    const last = items[items.length - 1];
    return {
      store: spec.store,
      items,
      total,
      has_more: items.length < range.length,
      // `parts` pages on the pair its comparator orders by, everything else on
      // `[sortValue, id]`.
      cursor: last
        ? partsOrder
          ? encodePartsCursor(last)
          : encodeCursor(last[orderBy.field], last.id)
        : null,
      version,
    };
  }

  #storeFor(store: QueryStore): Map<string, Doc> {
    if (store === 'pending_writes') {
      const rows = projectPendingRows(this.#outboxRows()) as unknown as PendingRow[];
      const map = new Map<string, Doc>();
      for (const row of rows) map.set(row.local_key, row as unknown as Doc);
      return map;
    }
    if (store === 'transcript') {
      throw new Error('query-engine: transcript is answered by #selectTranscript');
    }
    return this.#store(store);
  }

  #outboxRows(): OutboxEntry[] {
    return [...this.#store('outbox').values()] as unknown as OutboxEntry[];
  }

  #store(store: StoreName): Map<string, Doc> {
    let map = this.#mirror.get(store);
    if (!map) {
      map = new Map();
      this.#mirror.set(store, map);
    }
    return map;
  }

  #bumpStore(store: StoreName): void {
    this.#bumpKey(`store:${store}`);
    if (store === 'outbox') this.#bumpKey('pending');
  }

  /** Keep an on-demand store's mirror bounded (`messages` / `parts`). */
  #pruneLargeStore(store: StoreName): void {
    if (!QUERY_ON_DEMAND_STORES.includes(store)) return;
    const map = this.#mirror.get(store);
    if (!map || map.size <= LARGE_MIRROR_LIMIT) return;
    let excess = map.size - LARGE_MIRROR_LIMIT;
    for (const [key, doc] of map) {
      map.delete(key);
      this.#bumpDoc(store, doc);
      excess -= 1;
      if (excess <= 0) break;
    }
  }

  #bumpDoc(store: StoreName, doc: Doc | undefined): void {
    if (!doc) return;
    const sessionId = text(doc.session_id);
    if (sessionId) {
      this.#bumpKey(`session:${sessionId}`);
      if (store === 'messages') this.#bumpKey(`transcript:${sessionId}`);
      if (store === 'history') this.#bumpKey(`transcript:${sessionId}`);
    }
    if (store === 'outbox') {
      if (sessionId) this.#bumpKey(`pending:${sessionId}`);
      else this.#bumpKey('pending');
    }
    if (store === 'parts') {
      const messageId = text(doc.message_id);
      if (messageId) this.#bumpKey(`parts:${messageId}`);
    }
  }

  #bumpKey(key: string): void {
    this.#versions.set(key, (this.#versions.get(key) ?? 0) + 1);
  }

  #signature(spec: QuerySpec): string {
    const keys: string[] = [];
    const sessionId =
      typeof spec.where?.session_id === 'string' ? spec.where.session_id : undefined;
    if (spec.store === 'transcript') {
      keys.push('store:messages', 'store:outbox', 'pending', 'store:history');
      if (sessionId) keys.push(`transcript:${sessionId}`, `pending:${sessionId}`, `session:${sessionId}`);
    } else if (spec.store === 'pending_writes') {
      keys.push('store:outbox', 'pending');
      if (sessionId) keys.push(`pending:${sessionId}`);
    } else {
      keys.push(`store:${spec.store}`);
    }
    return keys.map((key) => `${key}=${this.#versions.get(key) ?? 0}`).join('|');
  }

  #remember(key: string, version: string, result: unknown): void {
    this.#cache.set(key, { version, result });
    if (this.#cache.size > CACHE_LIMIT) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
  }

  #scheduleNotify(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    this.#scheduler(() => this.flushNotifications());
  }
}

/* ------------------------------------------------------------------ helpers */

function putDoc(
  store: StoreName,
  key: string,
  row: Doc,
  now: string,
  overrides: Doc,
): Mutation {
  const seq = toSeq(row.seq ?? row.server_seq ?? 0);
  return {
    store,
    key,
    op: 'put',
    doc: {
      ...row,
      ...overrides,
      id: key,
      rev: seq,
      server_seq: seq,
      deleted: typeof row.deleted === 'number' ? row.deleted : 0,
      updated_at: text(row.updated_at) ?? now,
    },
  };
}

function hit(kind: 'message' | 'part', doc: Doc, textValue: string): SearchHit {
  return {
    kind,
    id: String(doc.id ?? ''),
    session_id: text(doc.session_id),
    message_id: text(doc.message_id),
    text: textValue,
    created_at: text(doc.created_at),
  };
}

function compareStrings(a: string | null, b: string | null): number {
  const left = a ?? '';
  const right = b ?? '';
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function toSeq(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function normalisePageLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_SESSION_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error('SessionPageQuery.limit must be a non-negative integer');
  }
  return limit;
}

/**
 * The `(store, key)` docs a frame's projection looks up through
 * `EventApplier.resolveDoc` — the same rules as `projectEvent` in
 * `application/event-apply.ts` (`message.completed` / `message.deleted` read
 * `messages`, `part.delta` / `message.part.delta` read `parts`).
 */
function frameResolvedDocs(frame: unknown): Array<{ store: 'messages' | 'parts'; key: string }> {
  if (!frame || typeof frame !== 'object') return [];
  const raw = frame as Record<string, unknown>;
  const type = typeof raw.type === 'string' ? raw.type : '';
  const data =
    raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
      ? (raw.data as Record<string, unknown>)
      : {};
  if (type === 'message.completed' || type === 'message.deleted') {
    const message =
      data.message && typeof data.message === 'object'
        ? (data.message as Record<string, unknown>)
        : undefined;
    const id = text(data.message_id) ?? text(message?.id);
    return id === null ? [] : [{ store: 'messages', key: id }];
  }
  if (type === 'part.delta' || type === 'message.part.delta') {
    const id = text(data.part_id);
    return id === null ? [] : [{ store: 'parts', key: id }];
  }
  return [];
}
