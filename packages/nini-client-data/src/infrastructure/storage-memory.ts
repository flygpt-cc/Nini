import type {
  HostStorage,
  SearchCapability,
  SearchHit,
  SearchQuery,
  SearchResult,
  StoragePort,
} from '../domain/ports';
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
import {
  docKey,
  emptyPartIdentityStats,
  HOST_SCOPED_STORES,
  KEY_PATHS,
  RAW_KEY_PATHS,
  STORAGE_KEY_STORES,
  STORE_NAMES,
  keyOf,
  keepAliasIds,
  mergePartIdentity,
  partIdentityKey,
  withoutIdentityKey,
} from '../domain/types';
import type { PartIdentityStats } from '../domain/types';
import { SCHEMA_VERSION } from '../kernel/schema-version';
import { minCharsFor, normalizeSearchText } from '../kernel/search-text';
import { normalizeTimestamps } from '../kernel/timestamps';

type Doc = Record<string, unknown>;

/** The four stores a wipe and a v2 → v3 rebuild both preserve (§6.6). */
const RETAINED_STORES: ReadonlySet<StoreName> = new Set<StoreName>([
  'keys',
  'meta',
  'user_prefs',
  'projects',
]);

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
 * Data access is only reachable through `for(host)`. Schema v3 makes the host
 * binding real: the 14 `STORAGE_KEY_STORES` are keyed by `<host>:<raw>` and
 * carry `storage_key` + `host_id`; `outbox`/`user_actions`/`mismatches` keep
 * their key and carry `host_id`; `meta`/`keys`/`hosts`/`user_prefs`/`projects`
 * pass through untouched. The private methods keep the data operations off the
 * base port (`StoragePort` has no `get`), so a view is a real object forwarding
 * to its owner — never `Object.create(view)`, which would throw on the
 * `#private` fields.
 */
export class MemoryStorage implements StoragePort {
  /** Physical key (see `#key`) → document, per store. */
  readonly #data = new Map<StoreName, Map<string, Doc>>();
  readonly #views = new Map<HostId, HostStorage>();
  #scope: AccountScope | null = null;
  #closed = false;
  #now: () => string;
  #failCommitAfter?: number;
  #quotaBytes: number;
  readonly #identity = emptyPartIdentityStats();

  constructor(options: MemoryStorageOptions = {}) {
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#failCommitAfter = options.failCommitAfter;
    this.#quotaBytes = options.quotaBytes ?? 32 * 1024 * 1024;
  }

  /**
   * Write-path identity accounting (§3.7.1): how many `parts` writes had no
   * recomputable identity, and how many collided and were merged into the row
   * that already owned it.
   */
  get stats(): PartIdentityStats {
    return { ...this.#identity };
  }

  async open(scope: AccountScope): Promise<void> {
    this.#assertOpenable();
    this.#scope = { ...scope };
    // Mirror the schema contract: `meta.schema_version = SCHEMA_VERSION` exists
    // as soon as the scope is open, on every implementation — one number, read
    // from `kernel/schema-version.ts`, never a literal per adapter.
    this.#store('meta').set('schema_version', { key: 'schema_version', value: SCHEMA_VERSION });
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
      // §13.1: memory has no index at all, so it reports the honest capability
      // instead of hiding it — `linear` means "substring scan, any length".
      searchCapability: MEMORY_SEARCH_CAPABILITY,
      minChars: () => minCharsFor('linear'),
      search: (query: SearchQuery) => this.#search(host, query),
      // `full` equivalent: there is nothing to mark, every row is already
      // searchable by scanning. Present so a caller never has to branch.
      requestIndex: async () => undefined,
    };
    this.#views.set(host, view);
    return view;
  }

  async hosts(): Promise<readonly HostId[]> {
    this.#assertOpen();
    const rows = this.#store('hosts');
    const hosts: HostId[] = [];
    for (const row of rows.values()) {
      const id = row[RAW_KEY_PATHS.hosts];
      if (typeof id === 'string') hosts.push(id as HostId);
    }
    return hosts;
  }

  async deleteHost(host: HostId): Promise<{ deleted: number }> {
    this.#assertOpen();
    let deleted = 0;
    for (const store of HOST_SCOPED_STORES) {
      const map = this.#store(store);
      const doomed: string[] = [];
      for (const [key, doc] of map) {
        if (doc.host_id === host) doomed.push(key);
      }
      for (const key of doomed) {
        map.delete(key);
        deleted += 1;
      }
    }
    if (this.#store('hosts').delete(String(host))) deleted += 1;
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
   * after canonicalizing every `*_at` field (`kernel/timestamps`). Same order
   * and same function on all three adapters: the clone happens first so the
   * caller's object is never mutated, then the timestamps, then the keys.
   */
  #stamp(host: HostId, store: StoreName, raw: string, doc: Doc): Doc {
    const normalized = normalizeTimestamps(clone(doc));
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
    return this.#store(store).get(this.#key(host, store, key)) as T | undefined;
  }

  async #getMany<T = Doc>(host: HostId, store: StoreName, keys: string[]): Promise<Array<T | undefined>> {
    const map = this.#store(store);
    return keys.map((key) => map.get(this.#key(host, store, key)) as T | undefined);
  }

  async #scan<T = Doc>(host: HostId, store: StoreName, query?: ScanQuery): Promise<T[]> {
    const physical = this.#query(host, store, query);
    const keyPath = KEY_PATHS[store];
    const map = this.#store(store);
    const rows: T[] = [];
    for (const doc of map.values()) {
      if (!this.#owns(host, store, doc)) continue;
      if (matchesQuery(doc, keyPath, physical)) rows.push(doc as T);
    }
    return applyLimit(rows, physical);
  }

  async #put<T extends Doc>(host: HostId, store: StoreName, docs: T[]): Promise<void> {
    const map = this.#store(store);
    // Prepare **every** document before any row becomes visible: `#stamp`
    // canonicalizes timestamps and throws on a value it cannot place, so a bad
    // document fails the whole call instead of leaving the earlier rows behind
    // (the SQLite and IndexedDB adapters validate first for the same reason).
    // `parts` placement still runs in order below — it reads the map it writes.
    const prepared = docs.map((doc) => {
      const raw = docKey(store, doc);
      if (raw === undefined) {
        throw new Error(
          `MemoryStorage.put: ${store} document is missing key path "${RAW_KEY_PATHS[store]}"`,
        );
      }
      return { raw, doc: this.#stamp(host, store, raw, doc) };
    });
    for (const { raw, doc } of prepared) {
      if (store !== 'parts') {
        map.set(this.#key(host, store, raw), doc);
        continue;
      }
      const placed = this.#placePart(host, map, doc);
      map.set(placed.key, placed.doc);
    }
  }

  /**
   * Materialise `identity_key` for one `parts` row and, when the identity is
   * already taken, **merge** instead of writing a second row (§3.7.1, A-I13).
   *
   * The identity is `null` for a tool part without a `call_id` (or an unknown
   * type): such a row gets no key at all, so it never collides, never merges
   * and never disappears — it is counted in `stats.part_identity_degraded_total`
   * instead.
   */
  #placePart(host: HostId, map: Map<string, Doc>, doc: Doc): { key: string; doc: Doc } {
    const key = this.#key(host, 'parts', String(doc.id));
    const identity = partIdentityKey(host, doc);
    if (identity === null) {
      this.#identity.part_identity_degraded_total += 1;
      return { key, doc: withoutIdentityKey(doc) };
    }
    const holder = this.#findPart(host, map, identity);
    if (holder === undefined) {
      return { key, doc: { ...doc, identity_key: identity } };
    }
    if (String(holder[KEY_PATHS.parts]) === key) {
      // Same `_id`: an update, so the incoming fields win — but the alias
      // history collected by earlier merges must not be dropped.
      return { key, doc: keepAliasIds({ ...doc, identity_key: identity }, holder) };
    }
    this.#identity.part_identity_merged_total += 1;
    const merged = mergePartIdentity(holder, { ...doc, identity_key: identity }, identity);
    return { key: String(merged[KEY_PATHS.parts]), doc: merged };
  }

  /** The row of this host that already owns `identity` (at most one). */
  #findPart(host: HostId, map: Map<string, Doc>, identity: string): Doc | undefined {
    for (const doc of map.values()) {
      if (doc.identity_key !== identity) continue;
      if (this.#owns(host, 'parts', doc)) return doc;
    }
    return undefined;
  }

  async #remove(host: HostId, store: StoreName, keys: string[]): Promise<void> {
    const map = this.#store(store);
    for (const key of keys) map.delete(this.#key(host, store, key));
  }

  /**
   * I7: one atomic step. Every mutation is staged, the cursor row is appended to
   * the same stage, and only then are the touched stores replaced. A throw while
   * staging leaves the live maps untouched, so a crash cannot persist data
   * without its `persisted_seq` (or vice versa).
   */
  async #commitEvents(host: HostId, mutations: Mutation[], upToSeq: number): Promise<void> {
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
        // `Mutation.key` is the raw business key; the view maps it on the way in.
        const raw = mutation.key || docKey(mutation.store, doc);
        if (!raw) {
          throw new Error(`commitEvents: key is required for ${mutation.store}`);
        }
        const stamped = this.#stamp(host, mutation.store, raw, doc);
        // Events are the main `parts` producer, so the identity is materialised
        // (and duplicates merged) on this path too — not only in `put`.
        if (mutation.store === 'parts') {
          const placed = this.#placePart(host, map, stamped);
          map.set(placed.key, placed.doc);
          continue;
        }
        map.set(this.#key(host, mutation.store, raw), stamped);
      } else {
        map.delete(this.#key(host, mutation.store, mutation.key));
      }
    }

    const stagedCursor = advanceCursorDoc(this.#cursorRow(host), upToSeq, this.#now());
    stage('stream_cursors').set(
      this.#key(host, 'stream_cursors', stagedCursor.stream_id),
      this.#stamp(host, 'stream_cursors', stagedCursor.stream_id, stagedCursor as unknown as Doc),
    );

    for (const [store, docs] of staged) this.#data.set(store, docs);
  }

  async #getCursor(host: HostId): Promise<CursorDoc | undefined> {
    this.#assertOpen();
    return this.#cursorRow(host);
  }

  async #setCursor(host: HostId, patch: Partial<Omit<CursorDoc, 'stream_id'>>): Promise<CursorDoc> {
    this.#assertOpen();
    const now = this.#now();
    const base = this.#cursorRow(host) ?? emptyCursorDoc(now);
    const next = clampCursorDoc({ ...base, ...patch, stream_id: base.stream_id }, now);
    this.#store('stream_cursors').set(
      this.#key(host, 'stream_cursors', next.stream_id),
      this.#stamp(host, 'stream_cursors', next.stream_id, next as unknown as Doc),
    );
    return next;
  }

  /** The cursor row of one host, without the physical key columns. */
  #cursorRow(host: HostId): CursorDoc | undefined {
    const doc = this.#store('stream_cursors').get(
      this.#key(host, 'stream_cursors', 'global'),
    );
    if (!doc) return undefined;
    const cursor = { ...doc };
    delete cursor.storage_key;
    delete cursor.host_id;
    return cursor as unknown as CursorDoc;
  }

  async #loadSession(host: HostId, sessionId: string): Promise<SessionBundle | undefined> {
    this.#assertOpen();
    const session = await this.#get(host, 'sessions', sessionId);
    const messages = await this.#scan(host, 'messages', { equals: { session_id: sessionId } });
    const parts = await this.#scan(host, 'parts', { equals: { session_id: sessionId } });
    const runtime = await this.#get(host, 'session_runtime', sessionId);
    const history = await this.#get(host, 'history', sessionId);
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
    const physical = this.#query(host, store, query);
    const keyPath = KEY_PATHS[store];
    let total = 0;
    for (const doc of this.#store(store).values()) {
      if (!this.#owns(host, store, doc)) continue;
      if (matchesQuery(doc, keyPath, physical)) total += 1;
    }
    return total;
  }

  /**
   * `capability() === 'linear'` (§13.1, C1): a real substring scan over this
   * host's `parts`. No index, no text column of its own — the *only* thing this
   * end promises is that the answer is the same answer the FTS5 end gives for
   * the shapes the contract pins (host- and session-scoped, absent string,
   * pagination, 1-character session query).
   *
   * Deliberately **not** a copy of the SQLite shape: there is no `score`
   * comparable across pages in a scan, so the order is `partId` (stable, which
   * is what §12.1's cursor needs) and the score is the occurrence count. The
   * contract never asserts a number, only that a hit has one (C13).
   */
  async #search(host: HostId, query: SearchQuery): Promise<SearchResult> {
    this.#assertOpen();
    const text = normalizeSearchText(query.text ?? '');
    const min = minCharsFor('linear');
    // C4: a query shorter than the minimum is *named*, never an empty success.
    if (Array.from(text).length < min) return { status: 'need_more_chars', minChars: min };

    const limit = clampSearchLimit(query.limit);
    const cursor = decodeLinearCursor(query.cursor);
    const rows: SearchHit[] = [];
    for (const doc of this.#store('parts').values()) {
      if (!this.#owns(host, 'parts', doc)) continue;
      if (query.sessionId !== undefined && doc.session_id !== query.sessionId) continue;
      if (typeof doc.text !== 'string' || doc.text === '') continue;
      const haystack = normalizeSearchText(doc.text);
      const score = occurrences(haystack, text);
      if (score === 0) continue;
      rows.push({
        host,
        sessionId: String(doc.session_id ?? ''),
        messageId: String(doc.message_id ?? ''),
        partId: String(doc.id ?? ''),
        score,
        snippet: doc.text.slice(0, SNIPPET_CHARS),
      });
    }
    // Deterministic across two identical calls on the same snapshot (C8).
    rows.sort((a, b) => (a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0));
    const start = cursor === null ? 0 : rows.findIndex((hit) => hit.partId > cursor);
    const from = start === -1 ? rows.length : start;
    const page = rows.slice(from, from + limit);
    const next =
      page.length > 0 && from + page.length < rows.length
        ? encodeLinearCursor(page[page.length - 1])
        : undefined;
    return {
      status: 'ok',
      items: page,
      ...(next === undefined ? {} : { cursor: next }),
      historyComplete: true,
    };
  }

  async quota(): Promise<{ usageBytes: number; quotaBytes: number }> {
    let usageBytes = 0;
    for (const map of this.#data.values()) {
      for (const doc of map.values()) usageBytes += estimateBytes(doc);
    }
    return { usageBytes, quotaBytes: this.#quotaBytes };
  }

  /**
   * Purge the account's **data**, keep its **identity** (§6.6 step 3): the 17
   * host-scoped stores, the host registry and the account's own data go; the
   * four account-wide stores stay. Deleting `keys` would make the existing
   * ciphertext undecryptable, and dropping `meta` would lose `schema_version`.
   */
  async wipeScope(): Promise<void> {
    this.#assertOpen();
    for (const store of STORE_NAMES) {
      if (!RETAINED_STORES.has(store)) this.#data.delete(store);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#scope = null;
    this.#data.clear();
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

/**
 * §4.4: transcript order is `(created_at, id)` — never insertion order.
 *
 * This is a plain code-unit comparison, and that is only a *time* comparison
 * because the write path guarantees `created_at` is canonical
 * (`kernel/timestamps`: `Date#toISOString()`, so lexical order == instant
 * order). Do not relax that precondition here: a value that was never
 * normalized is rejected on write, so reading it back as the sort key is the
 * one way this function could lie again.
 */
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

/* ---------------------------------------------------------- search (linear) */

/**
 * The storage-level capability of the in-memory adapter (§13.1). A single
 * constant, not a string literal at the call site: the contract reads it back
 * through the port, and a typo would otherwise read as a *different* capability
 * instead of failing.
 */
const MEMORY_SEARCH_CAPABILITY: SearchCapability = 'linear';

/** Same excerpt cap as the SQLite adapter (the two must not disagree). */
const SNIPPET_CHARS = 160;

/** `limit` inside `[1, 200]`, default 20 — identical to the SQLite adapter. */
function clampSearchLimit(value: number | undefined): number {
  if (value === undefined) return 20;
  const n = Math.floor(value);
  if (!Number.isFinite(n) || n <= 0) return 20;
  return Math.min(n, 200);
}

/** How many times `needle` occurs in `haystack` (non-overlapping). */
function occurrences(haystack: string, needle: string): number {
  if (needle === '') return 0;
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

/**
 * A page cursor: the last hit's `partId`, so the next page is "strictly after
 * it" in the same `partId` order. Opaque to the UI and platform-free (no
 * `Buffer`, no `btoa`) — `encodeURIComponent` is the only encoding used, so an
 * id containing `.` or a newline cannot corrupt the cursor.
 */
function encodeLinearCursor(hit: SearchHit): string {
  return `v1.${encodeURIComponent(hit.partId)}`;
}

function decodeLinearCursor(cursor: string | undefined): string | null {
  if (cursor === undefined || cursor === '') return null;
  const dot = cursor.indexOf('.');
  if (dot === -1 || cursor.slice(0, dot) !== 'v1') return null;
  try {
    return decodeURIComponent(cursor.slice(dot + 1));
  } catch {
    return null;
  }
}
