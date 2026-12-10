import type { HostStorage, StoragePort } from '../domain/ports';
import { compareParts } from '../domain/query-model';
import { clampCursorDoc, emptyCursorDoc, advanceCursorDoc } from '../domain/cursor';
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
import { docKey, KEY_PATHS, STORE_NAMES } from '../domain/types';

type Doc = Record<string, unknown>;

export interface MemoryStorageOptions {
  now?: () => string;
  /**
   * Test-only crash injection: the Nth individual write inside `commitEvents`
   * fails. Because the batch is staged and swapped in one step, the failure
   * must leave **neither** the data nor the cursor visible — that is the
   * in-memory counterpart of an aborted IndexedDB transaction.
   */
  failCommitAfter?: number;
  quotaBytes?: number;
}

/**
 * `storage-memory` (infrastructure): reference implementation used by unit
 * tests and SSR. It exists to make the transactional contract executable:
 * `commitEvents` stages every mutation on copy-on-write maps and only swaps
 * them in once the cursor row is ready.
 *
 * Data access is only reachable through `for(host)`. r1 (`slice 0`) views
 * remember their `host` but **ignore it in every key**, so all hosts share the
 * same rows; slice 2 threads `storage_key` through `#get`/`#put`/… and the
 * binding becomes real. The private methods keep the data operations off the
 * base port (`StoragePort` has no `get`), so a view is a real object forwarding
 * to its owner — never `Object.create(view)`, which would throw on the
 * `#private` fields.
 */
export class MemoryStorage implements StoragePort {
  readonly #data = new Map<StoreName, Map<string, Doc>>();
  readonly #views = new Map<HostId, HostStorage>();
  #cursor: CursorDoc | null = null;
  #scope: AccountScope | null = null;
  #closed = false;
  #now: () => string;
  #failCommitAfter?: number;
  #quotaBytes: number;

  constructor(options: MemoryStorageOptions = {}) {
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#failCommitAfter = options.failCommitAfter;
    this.#quotaBytes = options.quotaBytes ?? 32 * 1024 * 1024;
  }

  async open(scope: AccountScope): Promise<void> {
    this.#assertOpenable();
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
    return this.#store(store).get(key) as T | undefined;
  }

  async #getMany<T = Doc>(store: StoreName, keys: string[]): Promise<Array<T | undefined>> {
    const map = this.#store(store);
    return keys.map((key) => map.get(key) as T | undefined);
  }

  async #scan<T = Doc>(store: StoreName, query?: ScanQuery): Promise<T[]> {
    const keyPath = KEY_PATHS[store];
    const map = this.#store(store);
    const rows: T[] = [];
    for (const doc of map.values()) {
      if (matchesQuery(doc, keyPath, query)) rows.push(doc as T);
    }
    return applyLimit(rows, query);
  }

  async #put<T extends Doc>(store: StoreName, docs: T[]): Promise<void> {
    const map = this.#store(store);
    for (const doc of docs) {
      const key = docKey(store, doc);
      if (key === undefined) {
        throw new Error(`MemoryStorage.put: ${store} document is missing key path "${KEY_PATHS[store]}"`);
      }
      map.set(key, clone(doc));
    }
  }

  async #remove(store: StoreName, keys: string[]): Promise<void> {
    const map = this.#store(store);
    for (const key of keys) map.delete(key);
  }

  /**
   * I7: one atomic step. Every mutation is staged, the cursor row is appended to
   * the same stage, and only then are the touched stores replaced. A throw while
   * staging leaves the live maps untouched, so a crash cannot persist data
   * without its `persisted_seq` (or vice versa).
   */
  async #commitEvents(mutations: Mutation[], upToSeq: number): Promise<void> {
    this.#assertOpen();
    if (!Number.isInteger(upToSeq) || upToSeq < 0) {
      throw new Error('commitEvents: upToSeq must be a non-negative integer');
    }
    const staged = new Map<StoreName, Map<string, Doc>>();
    const stage = (store: StoreName): Map<string, Doc> => {
      const existing = staged.get(store);
      if (existing) return existing;
      const copy = new Map(this.#store(store));
      staged.set(store, copy);
      return copy;
    };

    let writes = 0;
    for (const mutation of mutations) {
      if (this.#failCommitAfter !== undefined && writes >= this.#failCommitAfter) {
        // One-shot, like a real crash: the next attempt (after restart) works.
        this.#failCommitAfter = undefined;
        throw new Error('MemoryStorage: injected crash inside commitEvents');
      }
      writes += 1;
      const map = stage(mutation.store);
      if (mutation.op === 'put') {
        const doc = mutation.doc as Doc | undefined;
        if (!doc || typeof doc !== 'object') {
          throw new Error('commitEvents: put mutation without a document');
        }
        const key = mutation.key || docKey(mutation.store, doc);
        if (!key) {
          throw new Error(`commitEvents: key is required for ${mutation.store}`);
        }
        map.set(key, clone(doc));
      } else {
        map.delete(mutation.key);
      }
    }

    const stagedCursor = advanceCursorDoc(this.#cursor ?? undefined, upToSeq, this.#now());
    stage('stream_cursors').set(stagedCursor.stream_id, stagedCursor as unknown as Doc);

    for (const [store, docs] of staged) this.#data.set(store, docs);
    this.#cursor = stagedCursor;
  }

  async #getCursor(): Promise<CursorDoc | undefined> {
    this.#assertOpen();
    return this.#cursor ? { ...this.#cursor } : undefined;
  }

  async #setCursor(patch: Partial<Omit<CursorDoc, 'stream_id'>>): Promise<CursorDoc> {
    this.#assertOpen();
    const now = this.#now();
    const base = this.#cursor ?? emptyCursorDoc(now);
    const next = clampCursorDoc({ ...base, ...patch, stream_id: base.stream_id }, now);
    this.#cursor = next;
    this.#store('stream_cursors').set(next.stream_id, next as unknown as Doc);
    return { ...next };
  }

  async #loadSession(sessionId: string): Promise<SessionBundle | undefined> {
    this.#assertOpen();
    const session = await this.#get('sessions', sessionId);
    const messages = await this.#scan('messages', { equals: { session_id: sessionId } });
    const parts = await this.#scan('parts', { equals: { session_id: sessionId } });
    const runtime = await this.#get('session_runtime', sessionId);
    const history = await this.#get('history', sessionId);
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
    const keyPath = KEY_PATHS[store];
    let total = 0;
    for (const doc of this.#store(store).values()) {
      if (matchesQuery(doc, keyPath, query)) total += 1;
    }
    return total;
  }

  async quota(): Promise<{ usageBytes: number; quotaBytes: number }> {
    let usageBytes = 0;
    for (const map of this.#data.values()) {
      for (const doc of map.values()) usageBytes += estimateBytes(doc);
    }
    return { usageBytes, quotaBytes: this.#quotaBytes };
  }

  /** Purge every store for the open account (§6.6 step 3). Stays usable. */
  async wipeScope(): Promise<void> {
    this.#assertOpen();
    this.#data.clear();
    this.#cursor = null;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#scope = null;
    this.#data.clear();
    this.#cursor = null;
  }

  #store(store: StoreName): Map<string, Doc> {
    this.#assertOpen();
    if (!STORE_NAMES.includes(store)) throw new Error(`MemoryStorage: unknown store "${store}"`);
    let map = this.#data.get(store);
    if (!map) {
      map = new Map();
      this.#data.set(store, map);
    }
    return map;
  }

  #assertOpenable(): void {
    if (this.#closed) throw new Error('MemoryStorage: storage is closed');
  }

  #assertOpen(): void {
    this.#assertOpenable();
    if (!this.#scope) throw new Error('MemoryStorage: open(scope) was not called');
  }
}

/* ------------------------------------------------------------------ helpers */

/** Code-unit comparison: the transcript order must not depend on the locale. */
function compareStrings(a: unknown, b: unknown): number {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** §4.4: transcript order is `(created_at, id)` — never insertion order. */
export function sortMessages(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return [...rows].sort(
    (a, b) => compareStrings(a.created_at, b.created_at) || compareStrings(a.id, b.id),
  );
}

/**
 * §4.4: parts are ordered by `(message_id, part seq, id)` for stable rendering.
 * Delegates to the single domain comparator — this used to be a second copy of
 * the same expression, and two copies had already drifted from the protocol.
 */
export function sortParts(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return [...rows].sort(compareParts);
}

function clone<T>(value: T): T {
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : (JSON.parse(JSON.stringify(value)) as T);
}

function estimateBytes(doc: Doc): number {
  try {
    return JSON.stringify(doc).length;
  } catch {
    return 0;
  }
}
