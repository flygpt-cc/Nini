import type { HostStorage, StoragePort } from '../domain/ports';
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
import { docKey, KEY_PATHS, STORE_NAMES, STREAM_ID } from '../domain/types';
import { sortMessages, sortParts } from './storage-memory';

type Doc = Record<string, unknown>;

/**
 * v2 added the `mismatches` evidence store (§11.2). The upgrade path only ever
 * creates stores that are missing, so a v1 database is upgraded in place and a
 * fresh profile is created complete.
 */
export const DB_VERSION = 2;

/** Index set from §6.2. Keys are `[a, b]` for compound indexes. */
const SCHEMA_INDEXES: Partial<Record<StoreName, Array<{ name: string; keyPath: string | string[] }>>> = {
  sessions: [
    { name: 'updated_at', keyPath: 'updated_at' },
    { name: 'pinned_at', keyPath: 'pinned_at' },
    { name: 'parent_id', keyPath: 'parent_id' },
    { name: 'status', keyPath: 'status' },
  ],
  messages: [
    { name: 'session_created', keyPath: ['session_id', 'created_at', 'id'] },
    { name: 'session_seq', keyPath: ['session_id', 'seq'] },
  ],
  parts: [
    { name: 'message_ordinal', keyPath: ['message_id', 'ordinal'] },
    { name: 'session_id', keyPath: 'session_id' },
  ],
  turns: [{ name: 'session_started', keyPath: ['session_id', 'started_at'] }],
  permissions: [
    { name: 'session_status', keyPath: ['session_id', 'status'] },
    { name: 'expires_at', keyPath: 'expires_at' },
  ],
  queue_items: [{ name: 'session_position', keyPath: ['session_id', 'position'] }],
  stream_cursors: [{ name: 'mode', keyPath: 'mode' }],
  outbox: [
    { name: 'status_retry', keyPath: ['status', 'next_retry_at'] },
    { name: 'session_id', keyPath: 'session_id' },
  ],
  user_prefs: [{ name: 'updated_at', keyPath: 'updated_at' }],
  drafts: [{ name: 'updated_at', keyPath: 'updated_at' }],
  read_cursors: [{ name: 'updated_at', keyPath: 'updated_at' }],
  scroll_anchors: [{ name: 'updated_at', keyPath: 'updated_at' }],
  favorites: [
    { name: 'session_id', keyPath: 'session_id' },
    { name: 'created_at', keyPath: 'created_at' },
  ],
  recent_sessions: [{ name: 'opened_at', keyPath: 'opened_at' }],
  user_actions: [
    { name: 'kind_created', keyPath: ['kind', 'created_at'] },
    { name: 'synced', keyPath: 'synced' },
  ],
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
 * Data access is only reachable through `for(host)`. r1 (`slice 0`) views
 * remember their `host` but **ignore it in every key**, so all hosts share the
 * same rows; slice 2 threads `storage_key` through the private operations and
 * the binding becomes real. Views are memoised per host and forward explicitly
 * to those private methods (never `Object.create(view)`: the `#private` fields
 * would throw).
 */
export class IndexedDbStorage implements StoragePort {
  #factory: IDBFactory;
  #databaseName: string | null;
  #db: IDBDatabase | null = null;
  #scope: AccountScope | null = null;
  #now: () => string;
  readonly #views = new Map<HostId, HostStorage>();

  constructor(options: IndexedDbStorageOptions = {}) {
    const factory = options.factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    if (!factory) throw new Error('IndexedDbStorage: no IndexedDB implementation available');
    this.#factory = factory;
    this.#databaseName = options.databaseName ?? null;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async open(scope: AccountScope): Promise<void> {
    const name = this.#databaseName ?? `nini-client-${scope.account_key}`;
    this.#db = await openDatabase(this.#factory, name, DB_VERSION);
    this.#databaseName = name;
    this.#scope = { ...scope };
  }

  /**
   * One view per host, created once and reused. `host` is stored on the view and
   * deliberately **not used** in any key computation in r1.
   */
  for(host: HostId): HostStorage {
    const existing = this.#views.get(host);
    if (existing) return existing;
    const view: HostStorage = {
      host,
      get: <T = Doc>(store: StoreName, key: string) => this.#get<T>(store, key),
      getMany: <T = Doc>(store: StoreName, keys: string[]) => this.#getMany<T>(store, keys),
      scan: <T = Doc>(store: StoreName, query?: ScanQuery) => this.#scan<T>(store, query),
      put: <T extends Doc>(store: StoreName, docs: T[]) => this.#put(store, docs),
      remove: (store: StoreName, keys: string[]) => this.#remove(store, keys),
      commitEvents: (mutations: Mutation[], upToSeq: number) =>
        this.#commitEvents(mutations, upToSeq),
      getCursor: () => this.#getCursor(),
      setCursor: (patch: Partial<Omit<CursorDoc, 'stream_id'>>) => this.#setCursor(patch),
      loadSession: (sessionId: string) => this.#loadSession(sessionId),
      count: (store: StoreName, query?: ScanQuery) => this.#count(store, query),
    };
    this.#views.set(host, view);
    return view;
  }

  async #get<T = Doc>(store: StoreName, key: string): Promise<T | undefined> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readonly');
    const done = transactionDone(tx);
    const result = (await requestResult<T | undefined>(tx.objectStore(store).get(key))) ?? undefined;
    await done;
    return result;
  }

  async #getMany<T = Doc>(store: StoreName, keys: string[]): Promise<Array<T | undefined>> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readonly');
    // The completion listener must be attached before the requests settle, or
    // a fast transaction could finish before anyone is listening.
    const done = transactionDone(tx);
    const objectStore = tx.objectStore(store);
    const rows = await Promise.all(keys.map((key) => requestResult<T | undefined>(objectStore.get(key))));
    await done;
    return rows;
  }

  async #scan<T = Doc>(store: StoreName, query?: ScanQuery): Promise<T[]> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readonly');
    const done = transactionDone(tx);
    const rows = (await requestResult<Doc[]>(tx.objectStore(store).getAll())) ?? [];
    await done;
    const keyPath = KEY_PATHS[store];
    const filtered = rows.filter((doc) => matchesQuery(doc, keyPath, query)) as T[];
    return applyLimit(filtered, query);
  }

  async #put<T extends Doc>(store: StoreName, docs: T[]): Promise<void> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readwrite');
    const done = transactionDone(tx);
    try {
      const objectStore = tx.objectStore(store);
      for (const doc of docs) {
        if (docKey(store, doc) === undefined) {
          throw new Error(`IndexedDbStorage.put: ${store} document is missing key path "${KEY_PATHS[store]}"`);
        }
        objectStore.put(doc);
      }
    } catch (error) {
      abortQuietly(tx);
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  async #remove(store: StoreName, keys: string[]): Promise<void> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readwrite');
    const done = transactionDone(tx);
    try {
      const objectStore = tx.objectStore(store);
      for (const key of keys) objectStore.delete(key);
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
  async #commitEvents(mutations: Mutation[], upToSeq: number): Promise<void> {
    if (!Number.isInteger(upToSeq) || upToSeq < 0) {
      throw new Error('commitEvents: upToSeq must be a non-negative integer');
    }
    const db = this.#requireDb();
    const stores = new Set<StoreName>(['stream_cursors']);
    for (const mutation of mutations) stores.add(mutation.store);

    const tx = db.transaction([...stores], 'readwrite');
    const done = transactionDone(tx);
    try {
      for (const mutation of mutations) {
        const objectStore = tx.objectStore(mutation.store);
        if (mutation.op === 'put') {
          if (!mutation.doc || typeof mutation.doc !== 'object') {
            throw new Error('commitEvents: put mutation without a document');
          }
          objectStore.put(mutation.doc as Doc);
        } else {
          objectStore.delete(mutation.key);
        }
      }
      const cursorStore = tx.objectStore('stream_cursors');
      const current = cursorStore.get(STREAM_ID);
      current.onsuccess = () => {
        const previous = current.result as CursorDoc | undefined;
        cursorStore.put(advanceCursorDoc(previous, upToSeq, this.#now()));
      };
    } catch (error) {
      abortQuietly(tx);
      await done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  async #getCursor(): Promise<CursorDoc | undefined> {
    return (await this.#get<CursorDoc>('stream_cursors', STREAM_ID)) ?? undefined;
  }

  async #setCursor(patch: Partial<Omit<CursorDoc, 'stream_id'>>): Promise<CursorDoc> {
    const now = this.#now();
    const current = (await this.#getCursor()) ?? emptyCursorDoc(now);
    const next = clampCursorDoc({ ...current, ...patch, stream_id: STREAM_ID }, now);
    await this.#put('stream_cursors', [next as unknown as Doc]);
    return next;
  }

  async #loadSession(sessionId: string): Promise<SessionBundle | undefined> {
    const [session, messages, parts, runtime, history] = await Promise.all([
      this.#get('sessions', sessionId),
      this.#scan('messages', { equals: { session_id: sessionId } }),
      this.#scan('parts', { equals: { session_id: sessionId } }),
      this.#get('session_runtime', sessionId),
      this.#get('history', sessionId),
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

  async #count(store: StoreName, query?: ScanQuery): Promise<number> {
    const db = this.#requireDb();
    const tx = db.transaction([store], 'readonly');
    const done = transactionDone(tx);
    const rows = (await requestResult<Doc[]>(tx.objectStore(store).getAll())) ?? [];
    await done;
    const keyPath = KEY_PATHS[store];
    return rows.filter((doc) => matchesQuery(doc, keyPath, query)).length;
  }

  async quota(): Promise<{ usageBytes: number; quotaBytes: number }> {
    const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    if (storage?.estimate) {
      const estimate = await storage.estimate();
      return { usageBytes: estimate.usage ?? 0, quotaBytes: estimate.quota ?? 0 };
    }
    return { usageBytes: 0, quotaBytes: 0 };
  }

  /** §6.6 step 3: clear every store in one transaction. */
  async wipeScope(): Promise<void> {
    const db = this.#requireDb();
    const tx = db.transaction([...STORE_NAMES], 'readwrite');
    const done = transactionDone(tx);
    for (const store of STORE_NAMES) tx.objectStore(store).clear();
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
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const store of STORE_NAMES) {
        const objectStore = db.objectStoreNames.contains(store)
          ? request.transaction!.objectStore(store)
          : db.createObjectStore(store, { keyPath: KEY_PATHS[store] });
        for (const index of SCHEMA_INDEXES[store] ?? []) {
          if (!objectStore.indexNames.contains(index.name)) {
            objectStore.createIndex(index.name, index.keyPath as string | string[]);
          }
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error(`could not open IndexedDB "${name}"`));
    request.onblocked = () => reject(new Error(`IndexedDB "${name}" is blocked by another tab`));
  });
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
