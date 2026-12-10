/**
 * Canonical client-data vocabulary (domain layer, order 1).
 *
 * Mirrors `docs/arch-design/architecture/20261210-client-data-architecture.md`
 * §4 (collections / BaseDoc) and §6.1–§6.3 (StoragePort + schemas). Nothing in
 * this file may import a platform API: the stores are opened by the
 * infrastructure implementations, not by the domain.
 */

/** Every persisted collection. Order matches the design's §4.2 table. */
export const STORE_NAMES = [
  'sessions',
  'messages',
  'parts',
  'session_runtime',
  'turns',
  'history',
  'permissions',
  'queue_items',
  'stream_cursors',
  'outbox',
  'user_prefs',
  'drafts',
  'read_cursors',
  'scroll_anchors',
  'favorites',
  'recent_sessions',
  'user_actions',
  'projects',
  'meta',
  /**
   * §11.2 divergence evidence (`entity_id / field / sample_point / digest16`),
   * written by the shadow gate's `writeMismatch` hook. Diagnostics only: no
   * renderer reads it and no cursor describes it.
   */
  'mismatches',
  // KeyStorePort backing store on Web/desktop; not a domain collection (§6.1).
  'keys',
  /**
   * Host registry (§6.2 v3): one row per host ever written to this account
   * database. `keyPath = host_id`; it carries no `account_id` namespace of its
   * own — the database name *is* the account (§6.2). Only `StoragePort.hosts()`
   * and `StoragePort.deleteHost()` read it.
   */
  'hosts',
] as const;

export type StoreName = (typeof STORE_NAMES)[number];

/**
 * Partitions whose primary key is host-scoped (`storage_key`) since schema v3.
 *
 * The other stores either have a naturally global key (`keys`, `meta`, `hosts`,
 * `user_prefs`, `projects`) or keep their own key and merely carry a `host_id`
 * column (`outbox`, `user_actions`, `mismatches`).
 */
export const STORAGE_KEY_STORES: ReadonlySet<StoreName> = new Set<StoreName>([
  'sessions',
  'messages',
  'parts',
  'session_runtime',
  'turns',
  'history',
  'permissions',
  'queue_items',
  'stream_cursors',
  'drafts',
  'read_cursors',
  'scroll_anchors',
  'favorites',
  'recent_sessions',
]);

/**
 * The 17 stores that belong to a host partition and therefore carry `host_id`.
 * `deleteHost` sweeps exactly this set; `meta` / `keys` / `hosts` / `user_prefs`
 * / `projects` are account-wide and deliberately untouched.
 */
export const HOST_SCOPED_STORES: ReadonlySet<StoreName> = new Set<StoreName>([
  ...STORAGE_KEY_STORES,
  'outbox',
  'user_actions',
  'mismatches',
]);

/**
 * Business key of each collection (§4.2) — **unchanged by partitioning**.
 *
 * `parts` still has `id`, `sessions` still has `id`: those are protocol fields
 * the renderer and the event applier address rows by. Since v3 the *physical*
 * key is `storage_key` (below); `docKey` keeps returning the business key so
 * `QueryEngine` mirrors never learn about hosts.
 */
export const RAW_KEY_PATHS: Readonly<Record<StoreName, string>> = {
  sessions: 'id',
  messages: 'id',
  parts: 'id',
  session_runtime: 'session_id',
  turns: 'message_id',
  history: 'session_id',
  permissions: 'id',
  queue_items: 'id',
  stream_cursors: 'stream_id',
  outbox: 'client_request_id',
  user_prefs: 'scope_key',
  drafts: 'session_id',
  read_cursors: 'session_id',
  scroll_anchors: 'anchor_key',
  favorites: 'message_id',
  recent_sessions: 'session_id',
  user_actions: 'id',
  projects: 'id',
  meta: 'key',
  mismatches: 'id',
  keys: 'key_id',
  hosts: 'host_id',
};

/**
 * Physical primary key of each collection (§6.2 v3). `put(docs)` materialises
 * this column; a document missing the *business* key is still a programming
 * error, never a silently random row.
 */
export const KEY_PATHS: Readonly<Record<StoreName, string>> = {
  sessions: 'storage_key',
  messages: 'storage_key',
  parts: 'storage_key',
  session_runtime: 'storage_key',
  turns: 'storage_key',
  history: 'storage_key',
  permissions: 'storage_key',
  queue_items: 'storage_key',
  stream_cursors: 'storage_key',
  outbox: 'client_request_id',
  user_prefs: 'scope_key',
  drafts: 'storage_key',
  read_cursors: 'storage_key',
  scroll_anchors: 'storage_key',
  favorites: 'storage_key',
  recent_sessions: 'storage_key',
  user_actions: 'id',
  projects: 'id',
  meta: 'key',
  mismatches: 'id',
  keys: 'key_id',
  hosts: 'host_id',
};

/** A raw (pre-v3) key was handed to `parseKey`: it carries no host prefix. */
export class LegacyKeyError extends Error {
  constructor(key: string) {
    super(`storage key "${key}" has no "<host>:<raw>" prefix (legacy v2 key)`);
    this.name = 'LegacyKeyError';
  }
}

/**
 * The one key mapping of the host partition: `<host>:<raw>`.
 *
 * `stream_cursors` is the single exemption and does **not** use this helper —
 * its `storage_key` is the host itself (`'host0'`, no colon), because the
 * cursor is one row per host rather than one row per business key. See the
 * storage implementations' `#key` for the exemption.
 */
export function keyOf(host: HostId, raw: string): string {
  return `${host}:${raw}`;
}

/**
 * Inverse of {@link keyOf}. Only the **first** `:` splits host from raw: a
 * business key is allowed to contain colons (`part:<message>:<seq>`).
 */
export function parseKey(key: string): { host: HostId; raw: string } {
  const at = key.indexOf(':');
  if (at <= 0) throw new LegacyKeyError(key);
  return { host: key.slice(0, at) as HostId, raw: key.slice(at + 1) };
}

/** `stream_cursors` has exactly one row in v1: the global cursor (§5.2). */
export const STREAM_ID = 'global';

/**
 * The host whose storage partition a read or write belongs to.
 *
 * Branded so a plain `string` can never be passed where a host is expected —
 * "which host's data is this?" must be answered at the call site, not defaulted.
 * r1 has a single shadow host (`HOST0`); schema v3 writes it into every row's
 * `storage_key` / `host_id`, so the binding is real. The brand lives in the
 * domain layer, not in `application`, so the port can name it without inverting
 * the layering.
 */
export type HostId = string & { readonly __host: unique symbol };

/** The one host r1 knows about. */
export const HOST0 = 'host0' as HostId;

/** Account namespace for one opened database (§6.2, §6.6). */
export interface AccountScope {
  server_id: string;
  user_id: string;
  /** `sha256(server_id + ':' + user_id).slice(0, 16)` — the DB name suffix. */
  account_key: string;
}

/** Shared record envelope (§4.1). */
export interface BaseDoc {
  /** Primary key. For composite keys the design stores `${a}|${b}`. */
  id: string;
  /** Account namespace, a second line of defence against cross-account leaks. */
  account_id: string;
  /** Local write counter, monotonic per document (query invalidation). */
  rev: number;
  /** Global `seq` that produced this version; 0 for purely local rows. */
  server_seq: number;
  /** Soft-delete tombstone. */
  deleted: 0 | 1;
  /** ISO timestamp of the write (see `baseDoc` for the server-vs-local rule). */
  updated_at: string;
}

/** One write inside a `commitEvents` batch (§6.1). */
export interface Mutation {
  store: StoreName;
  key: string;
  op: 'put' | 'delete';
  doc?: unknown;
}

/**
 * Only indexable predicates are exposed (§6.1). `equals` filters on document
 * fields, `prefix` on the store's primary key, `limit` caps the result.
 */
export interface ScanQuery {
  equals?: Readonly<Record<string, string | number | boolean | null>>;
  prefix?: string;
  limit?: number;
  /** Tombstones are filtered out by default (§4.1). */
  includeDeleted?: boolean;
}

export type CursorMode = 'live' | 'recovering' | 'rebuilding';

/** `stream_cursors.global` (§5.2, §6.3). */
export interface CursorDoc {
  stream_id: typeof STREAM_ID;
  applied_seq: number;
  persisted_seq: number;
  rebuild_epoch: number;
  mode: CursorMode;
  server_id: string | null;
  gap_from: number | null;
  gap_to: number | null;
  updated_at: string;
}

/** What a transcript view needs for one session (§5.4 C / §9.4). */
export interface SessionBundle {
  session?: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
  parts: Array<Record<string, unknown>>;
  runtime?: Record<string, unknown>;
  history?: Record<string, unknown>;
}

/**
 * `put(docs)` needs the **business** key of a document; `undefined` means
 * "no key path". Host partitioning is invisible here on purpose: callers keep
 * addressing rows by the protocol key, and the storage layer derives
 * `storage_key` from it.
 */
export function docKey(store: StoreName, doc: unknown): string | undefined {
  if (!doc || typeof doc !== 'object') return undefined;
  const value = (doc as Record<string, unknown>)[RAW_KEY_PATHS[store]];
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return undefined;
}

export function isTombstone(doc: unknown): boolean {
  return !!doc && typeof doc === 'object' && (doc as Record<string, unknown>).deleted === 1;
}
