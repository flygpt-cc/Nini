import type { HostStorage, SearchQuery, SearchResult, StoragePort } from '../domain/ports';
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
  STORE_NAMES,
  STREAM_ID,
  keyOf,
  keepAliasIds,
  mergePartIdentity,
  partIdentityKey,
  withoutIdentityKey,
} from '../domain/types';
import type { PartIdentityStats } from '../domain/types';
import { SCHEMA_VERSION } from '../kernel/schema-version';
import { normalizeTimestamps } from '../kernel/timestamps';
import { sortMessages, sortParts } from './storage-memory';

type Doc = Record<string, unknown>;

/**
 * Schema v4: every host partition is physical (`storage_key`), the `hosts`
 * registry, the `identity_key` index on `parts` — and, since v4, the eight
 * host-prefixed read indexes the SQLite schema already had (`session_runtime`,
 * `history`, `drafts`, `read_cursors`, `scroll_anchors`, `favorites`,
 * `recent_sessions`, `user_actions`). Both ends now carry the same 25 indexes.
 *
 * v2 → v3 is a **rebuilt** schema, not an in-place one: the 17 host-scoped
 * stores change their key path, so they are deleted and recreated (an empty v3
 * database is the migration contract). The four account-wide stores — `keys`,
 * `meta`, `user_prefs`, `projects` — are never touched: deleting `keys` would
 * make the existing ciphertext undecryptable.
 *
 * v3 → v4 is **additive only** and keeps every row — see `upgradeSchema()` for
 * why the two ladders look nothing alike.
 */
export const DB_VERSION = SCHEMA_VERSION;

/**
 * The Web end's capability until the wasm executor lands (§11 table): IndexedDB
 * has no FTS5, so cross-session search is honestly `none`.
 *
 * Both the value and the reason are constants (not literals at the view) for
 * one reason: the contract asserts `capability() ∈ {fts5, linear, none}` **and**
 * that a `none` answer carries a non-empty, distinguishable reason (C2) — a
 * typo must not silently turn into a `linear` claim.
 */
const WEB_SEARCH_CAPABILITY = 'none' as const;
const WEB_SEARCH_REASON =
  'indexeddb: no fts5 in this build (Web runs the none branch until the wasm executor, design §11)';

/** The four stores an upgrade must preserve byte-for-byte. */
const RETAINED_STORES: readonly StoreName[] = ['keys', 'meta', 'user_prefs', 'projects'];

/** The 17 stores rebuilt at v3 (14 keyed + outbox/user_actions/mismatches). */
const REBUILT_STORES: readonly StoreName[] = STORE_NAMES.filter(
  (store) => store !== 'hosts' && !RETAINED_STORES.includes(store),
);

/** One `createIndex` argument; exported through `@nini/client-data/indexeddb`. */
export interface IndexSpec {
  name: string;
  keyPath: string | string[];
  /**
   * `sparse` is a Blink/Gecko extension missing from `lib.dom`'s
   * `IDBIndexParameters`, so it is declared here and narrowed at the call site.
   */
  options?: { unique?: boolean; sparse?: boolean; multiEntry?: boolean };
}

/**
 * Index set from §6.2 (v3) plus the eight v4 additions (§5.4).
 *
 * Every index that helps a read is prefixed with `host_id`, so one host's
 * windows never scan another host's rows. 25 in total: 24 host-prefixed across
 * the 17 host-scoped stores + `parts.identity_key`. (`parts.host_message` is the
 * one that used to be here and should not be: it had no reader — see the note on
 * `parts` below and the matching note in SQLite's `schema.sql`.)
 *
 * `parts.identity_key` is deliberately **not** here: it is unique + sparse and
 * is created in the upgrade only after asserting the store is empty (see
 * `upgradeSchema`). The old ordinal index on `parts` is gone — `ordinal` is not
 * a protocol field, so the index could only ever describe a phantom.
 */
const SCHEMA_INDEXES: Partial<Record<StoreName, readonly IndexSpec[]>> = {
  sessions: [
    { name: 'host_updated', keyPath: ['host_id', 'updated_at'] },
    { name: 'host_pinned', keyPath: ['host_id', 'pinned_at'] },
    { name: 'host_agent_updated', keyPath: ['host_id', 'agent_id', 'updated_at'] },
    { name: 'host_parent', keyPath: ['host_id', 'parent_id'] },
    { name: 'host_status', keyPath: ['host_id', 'status'] },
  ],
  messages: [
    { name: 'host_session_created', keyPath: ['host_id', 'session_id', 'created_at', 'id'] },
    { name: 'host_session_seq', keyPath: ['host_id', 'session_id', 'seq'] },
  ],
  parts: [
    // `host_message` (`['host_id', 'message_id']`) is deliberately **absent**, on
    // both ends: no read path filters `parts` by `message_id`, the transcript
    // read is a `session_id` range (`host_session`), and the index cost 7.7% of
    // hot-cache append throughput (measured; see the note in SQLite's
    // `schema.sql`, T628). Do not add it back because the other stores look
    // symmetric — this one has no reader.
    { name: 'host_session', keyPath: ['host_id', 'session_id'] },
  ],
  turns: [{ name: 'host_session_started', keyPath: ['host_id', 'session_id', 'started_at'] }],
  permissions: [
    { name: 'host_session_status', keyPath: ['host_id', 'session_id', 'status'] },
    { name: 'host_expires', keyPath: ['host_id', 'expires_at'] },
  ],
  queue_items: [{ name: 'host_session_position', keyPath: ['host_id', 'session_id', 'position'] }],
  outbox: [
    { name: 'host_status_retry', keyPath: ['host_id', 'status', 'next_retry_at'] },
    { name: 'host_session', keyPath: ['host_id', 'session_id'] },
  ],
  mismatches: [
    { name: 'host_store_entity', keyPath: ['host_id', 'store', 'entity_id'] },
    { name: 'host_created', keyPath: ['host_id', 'created_at'] },
  ],
  /**
   * The eight v4 additions (design §5.4 / §14.11). SQLite has had these since
   * v3 (`schema.sql`); IndexedDB did not, so the two ends disagreed on how many
   * indexes a host read could use. They are added in place, no data lost.
   *
   * `keyPath` mirrors the SQLite column list one-for-one, so the
   * `storage-sqlite` parity test can compare column lists and a typo on either
   * side goes red.
   */
  session_runtime: [{ name: 'host_session', keyPath: ['host_id', 'session_id'] }],
  history: [{ name: 'host_session', keyPath: ['host_id', 'session_id'] }],
  drafts: [{ name: 'host_session', keyPath: ['host_id', 'session_id'] }],
  read_cursors: [{ name: 'host_session', keyPath: ['host_id', 'session_id'] }],
  scroll_anchors: [{ name: 'host_anchor', keyPath: ['host_id', 'anchor_key'] }],
  favorites: [{ name: 'host_session_created', keyPath: ['host_id', 'session_id', 'created_at'] }],
  recent_sessions: [{ name: 'host_opened', keyPath: ['host_id', 'opened_at'] }],
  user_actions: [{ name: 'host_kind_created', keyPath: ['host_id', 'kind', 'created_at'] }],
};

export interface IndexedDbStorageOptions {
  /** Injectable for tests (`fake-indexeddb` or the local double). */
  factory?: IDBFactory;
  /** Defaults to `nini-client-<accountKey>` (§6.2). */
  databaseName?: string;
  now?: () => string;
}

/**
 * `storage-indexeddb` (infrastructure, Web / desktop).
 *
 * The transactional guarantee lives in `commitEvents`: every mutation and the
 * cursor row share **one** `readwrite` transaction. IndexedDB aborts the whole
 * transaction on any failed request, so a crash mid-batch commits nothing —
 * the `persisted_seq` can never describe data that did not land (I7).
 *
 * Data access is only reachable through `for(host)`. Schema v3 made the binding
 * real: the 14 `STORAGE_KEY_STORES` are keyed by `<host>:<raw>` and carry
 * `storage_key` + `host_id`; `outbox`/`user_actions`/`mismatches` keep their key
 * and carry `host_id`; `meta`/`keys`/`hosts`/`user_prefs`/`projects` pass
 * through untouched. Schema v4 then only added indexes (no key path, no row
 * touched). Views are memoised per host and forward explicitly to those private
 * methods (never `Object.create(view)`: the `#private` fields would throw).
 */
export class IndexedDbStorage implements StoragePort {
  #factory: IDBFactory;
  #databaseName: string | null;
  #db: IDBDatabase | null = null;
  #scope: AccountScope | null = null;
  #now: () => string;
  readonly #views = new Map<HostId, HostStorage>();
  readonly #identity = emptyPartIdentityStats();

  constructor(options: IndexedDbStorageOptions = {}) {
    const factory = options.factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    if (!factory) throw new Error('IndexedDbStorage: no IndexedDB implementation available');
    this.#factory = factory;
    this.#databaseName = options.databaseName ?? null;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Write-path identity accounting (§3.7.1): `parts` writes that had no
   * recomputable identity, and duplicates merged into the row that owned it.
   */
  get stats(): PartIdentityStats {
    return { ...this.#identity };
  }

  async open(scope: AccountScope): Promise<void> {
    const name = this.#databaseName ?? `nini-client-${scope.account_key}`;
    this.#db = await openDatabase(this.#factory, name, DB_VERSION);
    this.#databaseName = name;
    this.#scope = { ...scope };
  }

  /**
   * One view per host, created once and reused. The view keeps its host and
   * forwards it to every private operation, which is where the key mapping
   * happens.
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
      // §13.1 / §11: today's Web has **no** index — IndexedDB cannot host FTS5,
      // and the wasm executor (`./sqlite/wasm`, ADR-0051) has not landed. Saying
      // so is the contract (C2): a `none` end still offers `search`, and it
      // answers `unsupported` with a reason the UI can render. It never returns
      // an empty success (that would read as "no matches") and never throws.
      searchCapability: WEB_SEARCH_CAPABILITY,
      search: async (_query: SearchQuery): Promise<SearchResult> => ({
        status: 'unsupported',
        reason: WEB_SEARCH_REASON,
      }),
    };
    this.#views.set(host, view);
    return view;
  }

  async hosts(): Promise<readonly HostId[]> {
    const db = this.#requireDb();
    const tx = db.transaction(['hosts'], 'readonly');
    const done = transactionDone(tx);
    const rows = (await requestResult<Doc[]>(tx.objectStore('hosts').getAll())) ?? [];
    await done;
    const hosts: HostId[] = [];
    for (const row of rows) {
      const id = row[RAW_KEY_PATHS.hosts];
      if (typeof id === 'string') hosts.push(id as HostId);
    }
    return hosts;
  }

  /**
   * One `readwrite` transaction over the 17 host-scoped stores plus the
   * registry. The row lists are read first and the deletes are issued from the
   * `onsuccess` handlers: an `await` between read and write would let the
   * transaction auto-commit (same pattern as the cursor in `commitEvents`).
   */
  async deleteHost(host: HostId): Promise<{ deleted: number }> {
    const db = this.#requireDb();
    const stores = [...HOST_SCOPED_STORES, 'hosts'];
    const tx = db.transaction(stores, 'readwrite');
    const done = transactionDone(tx);
    let deleted = 0;
    try {
      const registry = tx.objectStore('hosts');
      const registered = registry.get(String(host));
      registered.onsuccess = () => {
        if (registered.result === undefined) return;
        registry.delete(String(host));
        deleted += 1;
      };
      for (const store of HOST_SCOPED_STORES) {
        const objectStore = tx.objectStore(store);
        const all = objectStore.getAll();
        all.onsuccess = () => {
          const keyPath = KEY_PATHS[store];
          for (const row of (all.result as Doc[] | undefined) ?? []) {
            if (row.host_id !== host) continue;
            objectStore.delete(row[keyPath] as IDBValidKey);
            deleted += 1;
          }
        };
      }
    } catch (error) {
      abortQuietly(tx);
      await done.catch(() => undefined);
      throw error;
    }
    await done;
    return { deleted };
  }

  /* ------------------------------------------------------------- internals */

  /**
   * The one key mapping. `stream_cursors` is the single exemption: its
   * `storage_key` is the host itself (`'host0'`, no colon) — one cursor row per
   * host, not one row per business key — so `keyOf` is deliberately skipped and
   * `getCursor`/`setCursor` never parse a prefixed key.
   */
  #key(host: HostId, store: StoreName, raw: string): string {
    if (!STORAGE_KEY_STORES.has(store)) return raw;
    if (store === 'stream_cursors') return String(host);
    return keyOf(host, raw);
  }

  /**
   * Add `host_id` (+ `storage_key` for keyed stores) to a row on the way in,
   * after canonicalizing every `*_at` field (`kernel/timestamps`). `#prepareOne`
   * and the cursor writes both come through here, so the value IndexedDB stores
   * is the same canonical string the memory and SQLite adapters store.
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

  async #get<T = Doc>(host: HostId, store: StoreName, key: string): Promise<T | undefined> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readonly');
    const done = transactionDone(tx);
    const result =
      (await requestResult<T | undefined>(tx.objectStore(store).get(this.#key(host, store, key)))) ??
      undefined;
    await done;
    return result;
  }

  async #getMany<T = Doc>(
    host: HostId,
    store: StoreName,
    keys: string[],
  ): Promise<Array<T | undefined>> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readonly');
    // The completion listener must be attached before the requests settle, or
    // a fast transaction could finish before anyone is listening.
    const done = transactionDone(tx);
    const objectStore = tx.objectStore(store);
    const rows = await Promise.all(
      keys.map((key) => requestResult<T | undefined>(objectStore.get(this.#key(host, store, key)))),
    );
    await done;
    return rows;
  }

  async #scan<T = Doc>(host: HostId, store: StoreName, query?: ScanQuery): Promise<T[]> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readonly');
    const done = transactionDone(tx);
    const rows = (await requestResult<Doc[]>(tx.objectStore(store).getAll())) ?? [];
    await done;
    const physical = this.#query(host, store, query);
    const keyPath = KEY_PATHS[store];
    const filtered = rows.filter(
      (doc) => this.#owns(host, store, doc) && matchesQuery(doc, keyPath, physical),
    ) as T[];
    return applyLimit(filtered, physical);
  }

  async #put<T extends Doc>(host: HostId, store: StoreName, docs: T[]): Promise<void> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readwrite');
    const done = transactionDone(tx);
    try {
      const objectStore = tx.objectStore(store);
      if (store === 'parts') {
        this.#writeParts(host, objectStore, this.#prepare(host, store, docs));
      } else {
        for (const doc of docs) objectStore.put(this.#prepareOne(host, store, doc).doc);
      }
    } catch (error) {
      abortQuietly(tx);
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  /**
   * Stamp + validate **synchronously**, before anything is queued: a throw from
   * a request callback would not abort the batch, so a document without its key
   * path must fail here.
   */
  #prepare(host: HostId, store: StoreName, docs: readonly Doc[]): Array<{ key: string; doc: Doc }> {
    return docs.map((doc) => this.#prepareOne(host, store, doc));
  }

  #prepareOne(host: HostId, store: StoreName, doc: Doc): { key: string; doc: Doc } {
    const raw = docKey(store, doc);
    if (raw === undefined) {
      throw new Error(
        `IndexedDbStorage.put: ${store} document is missing key path "${RAW_KEY_PATHS[store]}"`,
      );
    }
    return { key: this.#key(host, store, raw), doc: this.#stamp(host, store, raw, doc) };
  }

  /**
   * `parts` writes are not blind `put`s any more: `identity_key` is UNIQUE, and
   * a duplicate must be **merged** into the row that already owns the identity
   * (§3.7.1, A-I13) rather than throw at the caller or insert a second row.
   *
   * The identity lookup has to happen inside the same transaction, and an
   * `await` between read and write would let it auto-commit — so the documents
   * are chained through `onsuccess` callbacks: look up, decide, write, next.
   */
  #writeParts(
    host: HostId,
    objectStore: IDBObjectStore,
    entries: ReadonlyArray<{ key: string; doc: Doc }>,
  ): void {
    const index = objectStore.index('identity_key');
    const queue = [...entries];
    const step = (): void => {
      const entry = queue.shift();
      if (!entry) return;
      const identity = partIdentityKey(host, entry.doc);
      if (identity === null) {
        // No identity: the row stays unique by its `_id` only, so two tool calls
        // without a `call_id` remain two rows. The key is **absent** (sparse).
        this.#identity.part_identity_degraded_total += 1;
        objectStore.put(withoutIdentityKey(entry.doc));
        step();
        return;
      }
      const lookup = index.get(identity) as IDBRequest<Doc | undefined>;
      lookup.onsuccess = () => {
        const holder = lookup.result;
        const keyed = { ...entry.doc, identity_key: identity };
        if (holder === undefined) {
          objectStore.put(keyed);
        } else if (holder[KEY_PATHS.parts] === entry.key) {
          // Same `_id`: an update. The incoming fields win, but the alias
          // history collected by earlier merges must not be dropped.
          objectStore.put(keepAliasIds(keyed, holder));
        } else {
          this.#identity.part_identity_merged_total += 1;
          objectStore.put(mergePartIdentity(holder, keyed, identity));
        }
        step();
      };
    };
    step();
  }

  async #remove(host: HostId, store: StoreName, keys: string[]): Promise<void> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readwrite');
    const done = transactionDone(tx);
    try {
      const objectStore = tx.objectStore(store);
      for (const key of keys) objectStore.delete(this.#key(host, store, key));
    } catch (error) {
      abortQuietly(tx);
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  /**
   * I7 in one transaction. The cursor read is queued as a request and the write
   * is issued from its `onsuccess` handler, which is the only way to read-then-
   * write inside a live IndexedDB transaction (an `await` between the two lets
   * the transaction auto-commit).
   */
  async #commitEvents(host: HostId, mutations: Mutation[], upToSeq: number): Promise<void> {
    if (!Number.isInteger(upToSeq) || upToSeq < 0) {
      throw new Error('commitEvents: upToSeq must be a non-negative integer');
    }
    const db = this.#requireDb();
    const stores = new Set<StoreName>(['stream_cursors']);
    for (const mutation of mutations) stores.add(mutation.store);

    const tx = db.transaction([...stores], 'readwrite');
    const done = transactionDone(tx);
    try {
      // Validate + stamp synchronously: a throw from a request callback would
      // not abort the batch, so a malformed mutation must fail right here.
      const parts: Array<{ key: string; doc: Doc }> = [];
      const others: Array<{ store: StoreName; op: 'put'; key: string; doc: Doc } | { store: StoreName; op: 'delete'; key: string }> = [];
      for (const mutation of mutations) {
        if (mutation.op !== 'put') {
          others.push({
            store: mutation.store,
            op: 'delete',
            key: this.#key(host, mutation.store, mutation.key),
          });
          continue;
        }
        if (!mutation.doc || typeof mutation.doc !== 'object') {
          throw new Error('commitEvents: put mutation without a document');
        }
        // `Mutation.key` is the raw business key; the view maps it on the way in.
        const doc = mutation.doc as Doc;
        const raw = mutation.key || docKey(mutation.store, doc);
        if (!raw) throw new Error(`commitEvents: key is required for ${mutation.store}`);
        const entry = {
          key: this.#key(host, mutation.store, raw),
          doc: this.#stamp(host, mutation.store, raw, doc),
        };
        if (mutation.store === 'parts') parts.push(entry);
        else others.push({ store: mutation.store, op: 'put', ...entry });
      }

      for (const entry of others) {
        if (entry.op === 'put') tx.objectStore(entry.store).put(entry.doc);
        else tx.objectStore(entry.store).delete(entry.key);
      }
      // Events are the main `parts` producer, so the identity is materialised (and
      // duplicates merged) on this path too — not only in `#put`.
      if (parts.length > 0) this.#writeParts(host, tx.objectStore('parts'), parts);

      const cursorStore = tx.objectStore('stream_cursors');
      const current = cursorStore.get(this.#key(host, 'stream_cursors', STREAM_ID));
      current.onsuccess = () => {
        const previous = current.result as CursorDoc | undefined;
        const next = advanceCursorDoc(previous, upToSeq, this.#now());
        cursorStore.put(
          this.#stamp(host, 'stream_cursors', STREAM_ID, next as unknown as Doc),
        );
      };
    } catch (error) {
      abortQuietly(tx);
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  async #getCursor(host: HostId): Promise<CursorDoc | undefined> {
    const doc = await this.#get<Doc>(host, 'stream_cursors', STREAM_ID);
    if (!doc) return undefined;
    const cursor = { ...doc };
    delete cursor.storage_key;
    delete cursor.host_id;
    return cursor as unknown as CursorDoc;
  }

  async #setCursor(host: HostId, patch: Partial<Omit<CursorDoc, 'stream_id'>>): Promise<CursorDoc> {
    const now = this.#now();
    const current = (await this.#getCursor(host)) ?? emptyCursorDoc(now);
    const next = clampCursorDoc({ ...current, ...patch, stream_id: STREAM_ID }, now);
    await this.#put(host, 'stream_cursors', [next as unknown as Doc]);
    return next;
  }

  async #loadSession(host: HostId, sessionId: string): Promise<SessionBundle | undefined> {
    const [session, messages, parts, runtime, history] = await Promise.all([
      this.#get(host, 'sessions', sessionId),
      this.#scan(host, 'messages', { equals: { session_id: sessionId } }),
      this.#scan(host, 'parts', { equals: { session_id: sessionId } }),
      this.#get(host, 'session_runtime', sessionId),
      this.#get(host, 'history', sessionId),
    ]);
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
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readonly');
    const done = transactionDone(tx);
    const rows = (await requestResult<Doc[]>(tx.objectStore(store).getAll())) ?? [];
    await done;
    const physical = this.#query(host, store, query);
    const keyPath = KEY_PATHS[store];
    return rows.filter(
      (doc) => this.#owns(host, store, doc) && matchesQuery(doc, keyPath, physical),
    ).length;
  }

  async quota(): Promise<{ usageBytes: number; quotaBytes: number }> {
    const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    if (storage?.estimate) {
      const estimate = await storage.estimate();
      return { usageBytes: estimate.usage ?? 0, quotaBytes: estimate.quota ?? 0 };
    }
    return { usageBytes: 0, quotaBytes: 0 };
  }

  /**
   * §6.6 step 3: purge the account's **data**, keep its **identity** — the same
   * contract `MemoryStorage` and `SqliteStorage` implement, and the one the v3
   * upgrade already assumes (`RETAINED_STORES` is never rebuilt).
   *
   * This used to clear all 22 stores, `keys` included. That looked harmless in
   * IndexedDB (nothing re-read a key afterwards) but it is a different port from
   * the other two implementations, and deleting `keys` makes the existing
   * ciphertext undecryptable — §6.6 orders key deletion as step 2, *before* the
   * wipe, so the caller decides. `meta` is kept for the same reason the upgrade
   * keeps it: `schema_version` must not reset to "absent" after a wipe.
   */
  async wipeScope(): Promise<void> {
    const db = this.#requireDb();
    const stores: StoreName[] = [...HOST_SCOPED_STORES, 'hosts'];
    const tx = db.transaction(stores, 'readwrite');
    const done = transactionDone(tx);
    for (const store of stores) tx.objectStore(store).clear();
    await done;
  }

  async close(): Promise<void> {
    this.#db?.close();
    this.#db = null;
    this.#scope = null;
  }

  #requireDb(): IDBDatabase {
    if (!this.#db) throw new Error('IndexedDbStorage: open(scope) was not called');
    return this.#db;
  }

  /** Exposed for diagnostics/tests: the open account's namespace. */
  get scope(): AccountScope | null {
    return this.#scope ? { ...this.#scope } : null;
  }
}

/* ------------------------------------------------------------------ idb glue */

function openDatabase(factory: IDBFactory, name: string, version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, version);
    let upgradeError: Error | null = null;
    request.onupgradeneeded = (event) => {
      // `oldVersion` selects the rung: 0 = fresh, 2, 3. Real IndexedDB always
      // supplies it, and so does `scripts/fake-indexeddb.mjs`; the `?? 0` is for
      // a minimal double that omits it, where "fresh" is the only safe reading
      // (every create path below is guarded by `contains()`).
      const oldVersion = (event as IDBVersionChangeEvent).oldVersion ?? 0;
      try {
        upgradeSchema(request.result, request.transaction!, oldVersion, (error) => {
          upgradeError = error;
        });
      } catch (error) {
        upgradeError = error instanceof Error ? error : new Error(String(error));
        try {
          request.transaction?.abort();
        } catch {
          // Already aborting; the captured error is the one worth reporting.
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(upgradeError ?? request.error ?? new Error(`could not open IndexedDB "${name}"`));
    request.onblocked = () => reject(new Error(`IndexedDB "${name}" is blocked by another tab`));
  });
}

/**
 * Bring an opened database to `DB_VERSION`, one rung at a time. `oldVersion` is
 * the version the file is at now, so a v2 file and a v3 file take different
 * paths — and both end at the shared `DB_VERSION` (v5 as of this build).
 *
 * **v2 → v3 (rebuild, data lost by design).** The 17 host-scoped stores change
 * their key path, and a key path cannot be changed in place, so:
 *   1. create the four account-wide stores only when the database is new;
 *   2. delete the 17 rebuilt stores if they exist (the v2 → v3 wipe);
 *   3. recreate them with the v3 key path and their host-prefixed indexes;
 *   4. create the `hosts` registry;
 *   5. materialise `parts.identity_key` (unique + sparse) — only onto an empty
 *      store, verified by `count()`, never assumed;
 *   6. (always, on every rung) stamp `meta.schema_version = DB_VERSION`.
 *
 * Step 1 is an addition to the frozen order: a *brand-new* database also needs
 * the retained stores, and skipping them would make `keys`/`meta` unreachable.
 *
 * **v3 → v4 (indexes only, every row kept).** This is deliberately the opposite
 * of SQLite's v3 → v4, which *wipes* the 18 host tables and says so in
 * `schema.sql`: SQLite has to add columns (`parts.host_slot`, `hosts.slot`,
 * `hosts.data_epoch`, `hosts.deleting_at`), and `ALTER TABLE … ADD COLUMN` is
 * neither idempotent nor expressible as `CREATE … IF NOT EXISTS`. IndexedDB has
 * no DDL problem to solve here — a store's `keyPath` is unchanged, and
 * `createIndex` is exactly the operation that adds an index to an existing store
 * without touching a single row. Wiping here would destroy user data to gain
 * nothing, so it does not. The added set is `SCHEMA_INDEXES` minus what the store
 * already has, so the same declaration serves both rungs.
 *
 * **v4 → v5 (no-op for IndexedDB, every row kept).** v5 adds only the two vector
 * tables (`part_vectors`, `session_vector`) to **SQLite**; IndexedDB has no
 * vector store (the Web end's recall runs over SQLite when it exists and is
 * honestly `none` until then). So there is no rung to run here — a v4 file just
 * climbs to `DB_VERSION` and re-stamps `meta.schema_version`, keeping every row.
 *
 * Both rebuild rungs run as `if (oldVersion < n)` in ascending order, never
 * `else if`: that is what makes a v2 file climb the whole chain (v2 → v3 → v4 →
 * v5) in one `versionchange` transaction, and it is idempotent for a fresh
 * database whose stores were created with the full index set already.
 *
 * The stamp always runs, on every rung: `meta.schema_version = DB_VERSION`.
 */
function upgradeSchema(
  db: IDBDatabase,
  tx: IDBTransaction,
  oldVersion: number,
  fail: (error: Error) => void,
): void {
  if (oldVersion < 3) {
    for (const store of RETAINED_STORES) {
      if (!db.objectStoreNames.contains(store)) {
        db.createObjectStore(store, { keyPath: KEY_PATHS[store] });
      }
    }

    for (const store of REBUILT_STORES) {
      if (db.objectStoreNames.contains(store)) db.deleteObjectStore(store);
    }

    for (const store of REBUILT_STORES) {
      const objectStore = db.createObjectStore(store, { keyPath: KEY_PATHS[store] });
      for (const index of SCHEMA_INDEXES[store] ?? []) {
        objectStore.createIndex(index.name, index.keyPath, index.options as IDBIndexParameters);
      }
    }

    if (!db.objectStoreNames.contains('hosts')) {
      db.createObjectStore('hosts', { keyPath: 'host_id' });
    }

    // `identity_key` is UNIQUE, so it may only be created on an empty store. v3
    // wipes `parts`, so this always holds — but assert it rather than assume it:
    // a non-empty store means the upgrade path is wrong and must fail loudly.
    const parts = tx.objectStore('parts');
    const count = parts.count();
    count.onsuccess = () => {
      if (count.result !== 0) {
        fail(
          new Error(
            `IndexedDB v3: refusing to create unique index parts.identity_key over ${count.result} rows`,
          ),
        );
        try {
          tx.abort();
        } catch {
          // Already aborting; `openDatabase` rejects with the captured error.
        }
        return;
      }
      parts.createIndex('identity_key', 'identity_key', {
        unique: true,
        sparse: true,
      } as IDBIndexParameters);
    };
  }

  if (oldVersion < 4) ensureIndexes(db, tx);

  tx.objectStore('meta').put({ key: 'schema_version', value: DB_VERSION });
}

/**
 * Add every index in `SCHEMA_INDEXES` that a store does not already have.
 *
 * `indexNames.contains` is what makes this the v3 → v4 *in-place* upgrade and
 * also a no-op on a store the rung above just created: the index set is declared
 * once, and this pass reconciles reality with it instead of a second literal
 * list. It never deletes an index — dropping one is a migration decision, not
 * something a "top up what is missing" pass may do behind the schema's back.
 *
 * (`parts.host_message` is that case now: removed from the declaration in T628,
 * so a **new** database never gets it; an existing file keeps it until a
 * rebuild, and it is write-only either way — no read path filters `parts` by
 * `message_id`.)
 */
function ensureIndexes(db: IDBDatabase, tx: IDBTransaction): void {
  for (const [store, specs] of Object.entries(SCHEMA_INDEXES) as [
    StoreName,
    readonly IndexSpec[],
  ][]) {
    if (!db.objectStoreNames.contains(store)) continue;
    const objectStore = tx.objectStore(store);
    for (const index of specs) {
      if (objectStore.indexNames.contains(index.name)) continue;
      objectStore.createIndex(index.name, index.keyPath, index.options as IDBIndexParameters);
    }
  }
}

function requestResult<T>(request: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

function abortQuietly(tx: IDBTransaction): void {
  try {
    tx.abort();
  } catch {
    // Already finished/aborted; the original error is the one worth reporting.
  }
}
