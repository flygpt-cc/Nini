/**
 * Favorites over the wire (contract §38, T711) — the daemon owns the list.
 *
 * Until §38 a favorite lived only in `localStorage` (`nini.web.favorites`), so
 * two clients of the same daemon held two unrelated lists. The list now lives
 * on the daemon (`GET/POST/DELETE /api/favorites`) and is pushed live as
 * `favorites.changed`. This module is the **whole** wire/policy half:
 *
 *   1. **One decision point.** {@link favoritesBackend} is the only place that
 *      looks at the capability bit. Nothing in a component ever asks "is this a
 *      new daemon?" — the store calls this once per `/api/info`.
 *   2. **Old daemon ⇒ old behaviour.** Without the bit (404 routes) the list
 *      stays in `localStorage`, byte-identical to the pre-§38 client. Not one
 *      request is sent (a migration POST to a daemon that has no route would
 *      only earn a 404).
 *   3. **Migration is idempotent twice over.** `id` is the idempotency key on
 *      the server, and a local marker (`nini.web.favorites.migrated`) stops the
 *      second run from sending anything at all. A failed run leaves the marker
 *      unset, keeps the union of server + local rows on screen (nothing
 *      disappears) and retries on the next connect.
 *   4. **Events are deltas.** `added` for an id we do not hold ⇒ one full read
 *      (we need the text); `removed` ⇒ filter; `cleared` ⇒ empty;
 *      a `count` that disagrees with the local length ⇒ one full read. Never a
 *      full read per event.
 *
 * Dependency-light on purpose (only `favorites.ts` + `i18n.ts`, both
 * node-loadable) so the node tests compile it directly; SDK types are not
 * imported — transport errors are read structurally (`status` / `code`), the
 * same trick `errorCopy.ts` uses.
 */

import { FAVORITES_LIMIT, parseFavoriteTurn, type FavoriteTurn } from './favorites';
import { t } from './i18n';

/** `/api/info.capabilities` entry that advertises the four §38 routes. */
export const FAVORITES_CAPABILITY = 'favorites';

/** Set once the local list has been POSTed; afterwards the cache is read-only. */
export const FAVORITES_MIGRATED_KEY = 'nini.web.favorites.migrated';

/**
 * 「这个浏览器连过带 favorites 的守护进程」。
 *
 * Seeded at boot so a favorite clicked during the first `connecting` tick is
 * **refused** (readable error) instead of silently landing in a `localStorage`
 * list that the next `/api/favorites` read would overwrite. Cleared when
 * `/api/info` says the bit is gone (a daemon downgrade) — the client then goes
 * back to the local list, exactly like a pre-§38 service.
 */
export const FAVORITES_REMOTE_KEY = 'nini.web.favorites.remote';

export type FavoritesBackend = 'server' | 'local';

/**
 * The single judgement: the capability bit decides, nothing else does.
 *
 * `capabilities` is `GET /api/info.capabilities` (or `state.server`); `null` /
 * a non-array / a list without the bit all mean "an older daemon".
 */
export function favoritesBackend(capabilities: unknown): FavoritesBackend {
  return Array.isArray(capabilities) && capabilities.includes(FAVORITES_CAPABILITY)
    ? 'server'
    : 'local';
}

/** Convenience predicate for call sites that read better as a boolean. */
export function hasFavoritesCapability(capabilities: unknown): boolean {
  return favoritesBackend(capabilities) === 'server';
}

/* ---------------------------------------------------------------- storage */

type Readable = Pick<Storage, 'getItem'> | null | undefined;
type Writable = Pick<Storage, 'setItem' | 'removeItem'> | null | undefined;

function flag(storage: Readable, key: string): boolean {
  if (!storage) return false;
  try {
    const value = storage.getItem(key);
    return value === '1' || value === 'true';
  } catch {
    return false;
  }
}

function setFlag(storage: Writable, key: string, on: boolean): void {
  if (!storage) return;
  try {
    if (on) storage.setItem(key, '1');
    else storage.removeItem?.(key);
  } catch {
    /* a full quota must not break the click */
  }
}

/** Has the old local list already been moved to a `favorites`-capable daemon? */
export function readFavoritesMigrated(storage: Readable): boolean {
  return flag(storage, FAVORITES_MIGRATED_KEY);
}

/** Mark the migration as done (only after **every** row was accepted). */
export function markFavoritesMigrated(storage: Writable): void {
  setFlag(storage, FAVORITES_MIGRATED_KEY, true);
}

/** Has this browser ever talked to a daemon that owns the list? */
export function readFavoritesRemote(storage: Readable): boolean {
  return flag(storage, FAVORITES_REMOTE_KEY);
}

/** Remember (or forget, on a daemon downgrade) that the list is server-side. */
export function writeFavoritesRemote(storage: Writable, on: boolean): void {
  setFlag(storage, FAVORITES_REMOTE_KEY, on);
}

/* ---------------------------------------------------------------- parsing */

export interface FavoritesList {
  items: FavoriteTurn[];
  total: number;
}

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * `GET /api/favorites` → rows sorted `savedAt` DESC (the server already does;
 * we sort again so a round that dropped rows to the cap stays newest-first).
 * Accepts the documented `{items, total}` envelope and a bare array; `total`
 * falls back to the parsed length when the field is missing or nonsensical.
 */
export function parseFavoritesList(raw: unknown): FavoritesList {
  const envelope = rec(raw);
  const source = Array.isArray(raw)
    ? raw
    : Array.isArray(envelope.items)
      ? (envelope.items as unknown[])
      : [];
  const items = source
    .map(parseFavoriteTurn)
    .filter((item): item is FavoriteTurn => item !== null)
    .sort(bySavedAtDesc);
  const total = Number(envelope.total);
  return {
    items,
    total: Number.isFinite(total) && total >= 0 ? Math.trunc(total) : items.length,
  };
}

/** Newest first; same millisecond falls back to the id (contract §38.2). */
export function bySavedAtDesc(a: FavoriteTurn, b: FavoriteTurn): number {
  if (a.savedAt !== b.savedAt) return a.savedAt < b.savedAt ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** The POST body: everything but `savedAt` (the daemon writes that one). */
export function favoriteRequestBody(turn: FavoriteTurn): Record<string, unknown> {
  return {
    id: turn.id,
    sessionId: turn.sessionId,
    sessionTitle: turn.sessionTitle,
    role: turn.role,
    text: turn.text,
    model: turn.model,
    at: turn.at,
  };
}

/**
 * Display while the migration is still unfinished: the server row wins for a
 * shared id (its `savedAt` and text are the ones other clients see), local-only
 * rows are kept so a failed POST never makes a favorite vanish from the UI.
 * Capped like the daemon, newest first.
 */
export function mergeFavorites(
  server: readonly FavoriteTurn[],
  local: readonly FavoriteTurn[],
  limit: number = FAVORITES_LIMIT,
): FavoriteTurn[] {
  const byId = new Map<string, FavoriteTurn>();
  for (const item of local) byId.set(item.id, item);
  for (const item of server) byId.set(item.id, item);
  return [...byId.values()].sort(bySavedAtDesc).slice(0, Math.max(0, limit));
}

/* ------------------------------------------------------------------- port */

/** The four §38 calls, in the client's shape. `favorites.ts` stays pure. */
export interface FavoritesPort {
  list(): Promise<FavoritesList>;
  create(turn: FavoriteTurn): Promise<{
    created: boolean;
    total: number;
    /** The stored row, when the daemon echoed it (server-written `savedAt`). */
    favorite?: FavoriteTurn | null;
  }>;
  remove(id: string): Promise<{ removed: boolean; total: number }>;
  clear(): Promise<{ removed: number }>;
}

function finiteCount(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : fallback;
}

/** One POST answer → `{created, total, favorite}`; odd fields read as "no change". */
export function parseFavoriteCreated(raw: unknown): {
  created: boolean;
  total: number;
  /** The stored row (server-written `savedAt`); `null` if the daemon omitted it. */
  favorite: FavoriteTurn | null;
} {
  const data = rec(raw);
  return {
    created: data.created === true,
    total: finiteCount(data.total, -1),
    favorite: parseFavoriteTurn(data.favorite),
  };
}

/** One DELETE answer → `{removed, total}` (absent id = 200 + `removed:false`). */
export function parseFavoriteRemoved(raw: unknown): { removed: boolean; total: number } {
  const data = rec(raw);
  return { removed: data.removed === true, total: finiteCount(data.total, -1) };
}

/* -------------------------------------------------------------- migration */

export interface FavoritesMigrationResult {
  /** Every local row is now on the daemon (or was already there). */
  ok: boolean;
  /** Rows this run actually created. */
  posted: number;
  /** Rows the daemon already had (`created:false` — the idempotency path). */
  skipped: number;
  /** Rows left behind by the first failure. */
  failed: number;
  error?: unknown;
}

/**
 * POST every local row by id. Stops at the **first** failure: the daemon's
 * idempotency makes the whole run repeatable, so a retry only re-sends rows
 * that are still missing (a repeat POST is a no-op with `created:false`).
 */
export async function migrateLocalFavorites(
  port: Pick<FavoritesPort, 'create'>,
  items: readonly FavoriteTurn[],
): Promise<FavoritesMigrationResult> {
  let posted = 0;
  let skipped = 0;
  for (const item of items) {
    try {
      const result = await port.create(item);
      if (result.created) posted += 1;
      else skipped += 1;
    } catch (error) {
      return {
        ok: false,
        posted,
        skipped,
        failed: items.length - posted - skipped,
        error,
      };
    }
  }
  return { ok: true, posted, skipped, failed: 0 };
}

export interface FavoritesBootstrapResult extends FavoritesMigrationResult {
  /** `true` ⇒ the local list is a read-only cache from now on. */
  migrated: boolean;
}

/**
 * First contact with a `favorites`-capable daemon: move the local list up.
 *
 * The marker is the fast path — a second call sends **zero** requests. A run
 * that already has nothing to move also sets the marker (nothing can appear in
 * the cache afterwards without a click, and a click posts directly). A failure
 * leaves the marker unset so the next connect retries; the caller keeps showing
 * the union until then.
 */
export async function runFavoritesMigration(
  storage: Writable & Readable,
  port: Pick<FavoritesPort, 'create'>,
  local: readonly FavoriteTurn[],
): Promise<FavoritesBootstrapResult> {
  if (readFavoritesMigrated(storage)) {
    return { migrated: true, ok: true, posted: 0, skipped: 0, failed: 0 };
  }
  if (local.length === 0) {
    markFavoritesMigrated(storage);
    return { migrated: true, ok: true, posted: 0, skipped: 0, failed: 0 };
  }
  const result = await migrateLocalFavorites(port, local);
  if (result.ok) markFavoritesMigrated(storage);
  return { ...result, migrated: result.ok };
}

/* ----------------------------------------------------------------- events */

export type FavoritesAction = 'added' | 'removed' | 'cleared';

export interface FavoritesEvent {
  action: FavoritesAction;
  /** Message id for `added` / `removed`; `null` for `cleared`. */
  id: string | null;
  /** Total **after** the change; `-1` when the frame omitted it. */
  count: number;
}

/**
 * `favorites.changed.data` → event; `null` for an unknown action (a newer
 * daemon may add one — ignore it rather than guess) or a missing action.
 */
export function parseFavoritesEvent(data: unknown): FavoritesEvent | null {
  const record = rec(data);
  const action = record.action;
  if (action !== 'added' && action !== 'removed' && action !== 'cleared') return null;
  const id = typeof record.id === 'string' && record.id ? record.id : null;
  return { action, id, count: finiteCount(record.count, -1) };
}

export interface FavoritesEventPlan {
  /** The local mutation to apply. */
  kind: 'none' | 'remove' | 'clear';
  /** Id to filter out for `remove`. */
  id?: string;
  /** One full `GET /api/favorites` is owed (missing text, or `count` drift). */
  refetch: boolean;
}

/**
 * What one event means for the current list. Pure, so the store's handler is a
 * three-line fold:
 *
 * | frame | plan |
 * |---|---|
 * | `added` with an id we hold | none; refetch only if `count` disagrees |
 * | `added` with an unknown id | none; **refetch** (we need the text) |
 * | `removed` | filter that id; refetch only if `count` disagrees |
 * | `cleared` | clear |
 * | unknown action / no frame | none |
 */
export function planFavoritesEvent(
  event: FavoritesEvent | null,
  items: readonly FavoriteTurn[],
): FavoritesEventPlan {
  if (!event) return { kind: 'none', refetch: false };
  if (event.action === 'cleared') return { kind: 'clear', refetch: false };
  if (event.action === 'removed') {
    // No id: the frame cannot tell us which row went, so read the list.
    if (!event.id) return { kind: 'none', refetch: true };
    const next = items.filter((item) => item.id !== event.id);
    return {
      kind: 'remove',
      id: event.id,
      refetch: event.count >= 0 && next.length !== event.count,
    };
  }
  const known = event.id !== null && items.some((item) => item.id === event.id);
  if (!known) return { kind: 'none', refetch: true };
  return { kind: 'none', refetch: event.count >= 0 && items.length !== event.count };
}

/** Fold one plan over the list (the store's apply step, kept pure for tests). */
export function applyFavoritesPlan(
  items: readonly FavoriteTurn[],
  plan: FavoritesEventPlan,
): FavoriteTurn[] {
  if (plan.kind === 'clear') return [];
  if (plan.kind === 'remove' && plan.id) return items.filter((item) => item.id !== plan.id);
  return items as FavoriteTurn[];
}

/* ------------------------------------------------------------------ copy */

/**
 * Readable copy for a **write** that failed. The daemon answers
 * `422 favorite_too_large` for an oversized turn and `422 unprocessable` for an
 * empty one — both are things the user can see and act on, so they get their
 * own line instead of `收藏失败：…（HTTP 422）`.
 */
export function favoriteWriteFailureCopy(error: unknown): string {
  const status = Number((error as { status?: unknown } | null)?.status);
  const code = (error as { code?: unknown } | null)?.code;
  if (status === 401) return t('favorites.unauthorized');
  if (code === 'favorite_too_large') return t('favorites.tooLarge');
  if (status === 422) return t('favorites.rejected');
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  return t('favorites.writeFailed', { message });
}

/** Read failure copy; the list on screen is the local cache in that case. */
export function favoriteReadFailureCopy(error: unknown): string {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  return t('favorites.readFailed', { message });
}

/**
 * Contract §38.6: the 200-row cap is a hard limit and the daemon evicts the
 * oldest row **silently**. The client warns *before* that write — i.e. when a
 * new favorite is about to be created while the list is already full.
 */
export function favoriteLimitHintDue(
  items: readonly FavoriteTurn[],
  limit: number = FAVORITES_LIMIT,
): boolean {
  return items.length >= limit;
}
