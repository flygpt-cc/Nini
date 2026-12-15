/**
 * T830 — 「清空界面缓存」, and the **complete inventory** of what this app keeps
 * in the browser, with every key's class.
 *
 * T822 ② shipped the action with two stores and a paragraph of prose. The prose
 * was right, but it lived only in a comment: nothing stopped a later key from
 * being added to one list and not the other, and one of the two stores it swept
 * (`nini.web.favorites`) is **not a cache at all** on a daemon that does not own
 * the list (§38 `favorites` capability) — there it *is* the user's list.
 *
 * So the lists are data now, and every key is classified:
 *
 * Category               | Where                                    | Cleared?
 * -----------------------|------------------------------------------|---------
 * `nini.sessionSnapshot:*` | sessionStorage (per-tab)                | yes — cache
 * `nini.web.favorites`   | localStorage — only when the daemon has  | yes, **only** when
 *                        | the `favorites` bit                      | server-owned
 * `nini.consolelog.box`  | localStorage — console log float window  | yes — cache
 * `nini.web.gitBox`      | localStorage — git float window          | yes — cache
 * `nini.web.gitDiffBox`  | localStorage — diff window size          | yes — cache
 * everything in `PREFERENCE_KEYS` | localStorage / sessionStorage   | never
 * `nini.web.entertainment.*` | localStorage — game save data        | never (user data)
 * anything unknown       | —                                        | never
 *
 * The rule behind the split:
 *
 *   · **cache** = a copy the app can rebuild without the user (the list from
 *     `/api/sessions`, the favourites from `/api/favorites`, a float window's
 *     last position from the viewport). Losing it changes a *frame*, never data
 *     and never a choice;
 *   · **preference** = something the user picked (theme, language, project,
 *     agent filter, retention, cache cap, connection, the shell layout they
 *     dragged: right-panel width and the git ball). `nini.localCacheMb` is the
 *     awkward one — the *name* says cache, the meaning is a setting;
 *   · **user data** = transcripts (OPFS SQLite — not reachable from here),
 *     drafts, game saves, and the favourites list whenever the daemon has no
 *     `favorites` capability.
 *
 * What it deliberately does **not** touch, beyond the table:
 *
 *   · the local transcript database — OPFS `nini-opfs-sahpool` / `nini-client-<account>`
 *     in this app (the desktop shell's SQLite is in `apps/desktop`, one layer
 *     down): that is the cache the user *wants* offline;
 *   · the remote-host registry and its secret tables (`nini.web.hosts*`,
 *     `nini.web.hostSecrets`) — its own 「清空主机清单」 action owns them;
 *   · the favourites migration/backend markers (`…migrated` / `…remote`):
 *     clearing them would re-run a migration or make a click land in a store
 *     the daemon is about to overwrite. They are state, not cache.
 *
 * `?tab=…` is a URL query, not storage (`lib/bottom-tabs.ts` writes it back with
 * `replaceState`), and no scroll position is persisted anywhere — so neither
 * appears in a clear list. If one is ever persisted, it belongs in the cache
 * table and must come with a line here.
 */

import { favoritesBackend } from './favoritesApi';

/** The `sessionStorage` prefix used by `lib/sessionSnapshot.ts`. */
export const SNAPSHOT_KEY_PREFIX = 'nini.sessionSnapshot:';

/** The one `localStorage` key holding the offline favourites list. */
export const FAVORITES_CACHE_KEY = 'nini.web.favorites';

/** Console log float window: last position/size (`lib/consoleLog.ts`). */
export const CONSOLE_LOG_BOX_KEY = 'nini.consolelog.box';

/** Git float window: last position/size (`lib/gitPanel.ts`). */
export const GIT_BOX_KEY = 'nini.web.gitBox';

/** Diff window: last size (`components/GitDiffWindow.tsx`). */
export const GIT_DIFF_BOX_KEY = 'nini.web.gitDiffBox';

/** Float-window geometry: transient, reopened with a default from the viewport. */
export const FLOAT_WINDOW_CACHE_KEYS = [
  CONSOLE_LOG_BOX_KEY,
  GIT_BOX_KEY,
  GIT_DIFF_BOX_KEY,
] as const;

/**
 * `localStorage` keys the clear action may remove. `FAVORITES_CACHE_KEY` is in
 * the list only for the server-owned case — {@link classifyCacheKey} demotes it
 * to user data otherwise, so the sweep can never delete a local list.
 */
export const CACHE_LOCAL_KEYS = [FAVORITES_CACHE_KEY, ...FLOAT_WINDOW_CACHE_KEYS] as const;

/**
 * Every preference this app persists. A key here is **never** cleared; a test
 * pins that (and turns red if one is ever added to `CACHE_LOCAL_KEYS`).
 */
export const PREFERENCE_KEYS = [
  'nini.theme',
  'nini.web.lang',
  'nini.web.project',
  'nini.web.agentFilter',
  'nini.web.showSystem',
  'nini.localRetention',
  // 「缓存容量」: the name says cache, the value is a setting (T677).
  'nini.localCacheMb',
  'nini.web.connection',
  'nini.web.connection.client',
  'nini.desktop.autoConnect',
  'nini.desktop.lastClient',
  // Shell layout the user dragged (persistent chrome, not a float window).
  'nini.web.rightWidth',
  'nini.web.gitFab.v2',
  // Operator switches, not user data.
  'nini.dataLayer',
  'nini.shadowDataLayer',
  'nini.shadowAccount',
  // Host registry + secrets (their own action owns them).
  'nini.web.hosts',
  'nini.web.hosts.bak',
  'nini.web.hosts.client',
  'nini.web.hosts.client.bak',
  'nini.web.hostSecrets',
  // §38 backend markers: state, not cache (see the module doc).
  'nini.web.favorites.migrated',
  'nini.web.favorites.remote',
] as const;

/**
 * Keys holding something the user made (or would lose). Game archives are the
 * only ones in `localStorage`; transcripts live in OPFS SQLite.
 */
export const USER_DATA_KEY_PREFIXES = ['nini.web.entertainment.'] as const;

export type CacheKeyClass = 'cache' | 'preference' | 'user-data' | 'unknown';

const listed = (keys: readonly string[], key: string): boolean => keys.includes(key);

/**
 * What a key is. Preference and user data win over the clear lists on purpose:
 * a key that ends up in both is kept, and the guard test says so out loud.
 *
 * `favoritesServerOwned` is the §38 answer (`/api/info` advertises `favorites`,
 * or the remembered `nini.web.favorites.remote` marker): only then is
 * `nini.web.favorites` a copy of the server's list.
 */
export function classifyCacheKey(
  key: string,
  options: { favoritesServerOwned?: boolean } = {},
): CacheKeyClass {
  if (listed(PREFERENCE_KEYS, key)) return 'preference';
  if (USER_DATA_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) return 'user-data';
  if (key === FAVORITES_CACHE_KEY) return options.favoritesServerOwned === true ? 'cache' : 'user-data';
  if (key.startsWith(SNAPSHOT_KEY_PREFIX)) return 'cache';
  if (listed(CACHE_LOCAL_KEYS, key)) return 'cache';
  return 'unknown';
}

/** The narrow storage shape this module needs (a fake is three methods). */
export interface CacheStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  removeItem(key: string): void;
}

export interface ClearCacheOptions {
  session?: CacheStorage | null;
  local?: CacheStorage | null;
  /** The daemon owns the favourites list ⇒ its local copy is a cache. */
  favoritesServerOwned?: boolean;
  /**
   * Drop the in-process snapshot tier. The storage sweep can only enumerate
   * keys through `CacheStorage`, while `sessionSnapshot`'s memory map has no
   * enumeration — the owner of that map clears it (`clearSessionSnapshot()`).
   */
  forgetSnapshot?: () => void;
}

export interface ClearCacheResult {
  /** How many stores were actually removed (0 ⇒ there was nothing to clear). */
  cleared: number;
  /** The keys that were removed, for the confirmation line. */
  keys: string[];
}

/**
 * Remove every cache key this app owns. Never throws: a storage that refuses
 * (`Safari` private mode, a quota error, a disabled store) is skipped and the
 * other one is still swept.
 */
export function clearWebCaches(input: ClearCacheOptions): ClearCacheResult {
  const favoritesServerOwned = input.favoritesServerOwned === true;
  const keys: string[] = [];
  const sweep = (storage: CacheStorage | null | undefined) => {
    if (!storage) return;
    let all: string[];
    try {
      all = [];
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (typeof key === 'string') all.push(key);
      }
    } catch {
      return;
    }
    for (const key of all) {
      if (classifyCacheKey(key, { favoritesServerOwned }) !== 'cache') continue;
      try {
        storage.removeItem(key);
        keys.push(key);
      } catch {
        /* one key refusing must not stop the sweep */
      }
    }
  };
  sweep(input.session);
  sweep(input.local);
  if (typeof input.forgetSnapshot === 'function') {
    try {
      input.forgetSnapshot();
    } catch {
      /* the storage tier is already gone; a memory map that refuses is a no-op */
    }
  }
  return { cleared: keys.length, keys };
}

/**
 * T841 — decide whether the daemon owns the favourites list **now**, by asking
 * `/api/info` at click time instead of trusting the cached `favoritesRemote`
 * marker.
 *
 * Fail-closed: a failed (offline / timeout) or malformed probe answers `false`,
 * so the local favourites list is kept. Keeping a rebuildable cache is always
 * cheaper than deleting data that might be the user's only list.
 */
export async function probeFavoritesServerOwned(probe: () => Promise<unknown>): Promise<boolean> {
  try {
    const info = await probe();
    if (!info || typeof info !== 'object') return false;
    const capabilities = (info as { capabilities?: unknown }).capabilities;
    return favoritesBackend(capabilities) === 'server';
  } catch {
    return false;
  }
}

/** The browser's two stores, or `null` where access throws (node, private mode). */
export function browserCaches(): { session: CacheStorage | null; local: CacheStorage | null } {
  if (typeof window === 'undefined') return { session: null, local: null };
  const pick = (read: () => Storage): CacheStorage | null => {
    try {
      return read();
    } catch {
      return null;
    }
  };
  return {
    session: pick(() => window.sessionStorage),
    local: pick(() => window.localStorage),
  };
}
