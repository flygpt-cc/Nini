/**
 * P1 cold start — remember which `server_id` a connection scope last reached.
 *
 * Why this exists: the local database name is `nini-client-<accountKey>` where
 * `accountKey = sha256('<server_id>:web').slice(0, 16)`, so the layer cannot
 * open until `/api/info` answered `server_id`. That forced every cold start to
 * wait for the network round trip before the local database could even begin
 * hydrating. Persisting the *server id* (never a token) next to the connection
 * scope lets the next cold start open the same database in parallel with
 * `/api/info`; if `/api/info` later names a different server (a switched host),
 * the boot stops the layer and reopens it with the real id.
 *
 * Storage rules:
 *
 *   - One `localStorage` record (`nini.local.serverId.v1`) holding
 *     `{ v: 1, entries: { [scope]: serverId } }`; the scope is the store's
 *     connection scope (`direct:<baseUrl>` / `relay:<relayUrl>`), so two hosts
 *     (or a direct daemon and a relay) never share an entry and clearing one
 *     connection forgets only its own entry;
 *   - **only** the scope string and the server id are written — no token, no
 *     pairing code, no config;
 *   - every read/write is best-effort: a missing/throwing `localStorage`
 *     (Safari private mode, Node) or a malformed record answers `null` and is
 *     silent — the boot then simply waits for `/api/info` like before.
 *
 * Zero imports on purpose: `store/useStore.ts` uses this module, and the store
 * tests compile it with a minimal tsconfig that resolves only the workspace
 * packages.
 */

export const SERVER_ID_STORAGE_KEY = 'nini.local.serverId.v1';

/** The minimal `localStorage` surface this module needs. */
export interface ServerIdStore {
  getItem(key: string): string | null;
  setItem?(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** Bound the map so a console that tried many hosts does not grow forever. */
const MAX_SCOPES = 8;
/** A server id is a short opaque identifier; reject anything absurd. */
const MAX_ID_LENGTH = 128;

interface StoredRecord {
  v: 1;
  entries: Record<string, string>;
}

function cleanId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) return null;
  return trimmed;
}

function cleanScope(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return null;
  return trimmed;
}

function resolveStore(store: ServerIdStore | null | undefined): ServerIdStore | null {
  if (store !== undefined) return store;
  // `typeof window` first: Node exposes a `localStorage` getter that warns (and
  // returns undefined) unless the process was started with `--localstorage-file`.
  if (typeof window === 'undefined') return null;
  try {
    const env = globalThis as {
      window?: { localStorage?: ServerIdStore };
      localStorage?: ServerIdStore;
    };
    return env.window?.localStorage ?? env.localStorage ?? null;
  } catch {
    return null;
  }
}

function readRecord(store: ServerIdStore | null | undefined): StoredRecord | null {
  if (!store) return null;
  try {
    const raw = store.getItem(SERVER_ID_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as { v?: unknown; entries?: unknown };
    if (record.v !== 1) return null;
    if (!record.entries || typeof record.entries !== 'object' || Array.isArray(record.entries)) {
      return null;
    }
    const entries: Record<string, string> = {};
    for (const [scope, value] of Object.entries(record.entries as Record<string, unknown>)) {
      const cleanScopeValue = cleanScope(scope);
      const cleanIdValue = cleanId(value);
      if (cleanScopeValue && cleanIdValue) entries[cleanScopeValue] = cleanIdValue;
    }
    return { v: 1, entries };
  } catch {
    return null;
  }
}

function writeRecord(store: ServerIdStore | null | undefined, record: StoredRecord): void {
  const target = resolveStore(store);
  if (!target || typeof target.setItem !== 'function') return;
  try {
    target.setItem(SERVER_ID_STORAGE_KEY, JSON.stringify(record));
  } catch {
    /* storage disabled / full — the next boot simply waits for /api/info */
  }
}

/** The server id remembered for this connection scope, or `null`. */
export function readCachedServerId(
  scope: string,
  store?: ServerIdStore | null,
): string | null {
  const key = cleanScope(scope);
  if (!key) return null;
  const record = readRecord(resolveStore(store));
  if (!record) return null;
  return record.entries[key] ?? null;
}

/** Remember the `server_id` confirmed by `/api/info` for this scope. */
export function rememberServerId(
  scope: string,
  serverId: string | null | undefined,
  store?: ServerIdStore | null,
): void {
  const key = cleanScope(scope);
  const value = cleanId(serverId);
  if (!key || !value) return;
  const target = resolveStore(store);
  const record = readRecord(target) ?? { v: 1, entries: {} };
  const entries = { ...record.entries, [key]: value };
  // Drop the oldest scopes first (object key insertion order): one console that
  // tried a dozen hosts keeps a bounded record.
  const keys = Object.keys(entries);
  if (keys.length > MAX_SCOPES) {
    for (const stale of keys.slice(0, keys.length - MAX_SCOPES)) delete entries[stale];
  }
  writeRecord(store, { v: 1, entries });
}

/** Forget one connection's cached server id (clearing that connection only). */
export function forgetServerId(scope: string, store?: ServerIdStore | null): void {
  const key = cleanScope(scope);
  if (!key) return;
  const target = resolveStore(store);
  const record = readRecord(target);
  if (!record || !(key in record.entries)) return;
  const entries = { ...record.entries };
  delete entries[key];
  if (Object.keys(entries).length === 0) {
    if (target && typeof target.removeItem === 'function') {
      try {
        target.removeItem(SERVER_ID_STORAGE_KEY);
      } catch {
        /* ignore */
      }
    }
    return;
  }
  writeRecord(target, { v: 1, entries });
}
