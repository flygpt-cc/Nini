/**
 * T822 ② — 「清空网页缓存」, and **what it deliberately does not touch**.
 *
 * The settings page used to have no such action at all, so the only honest way
 * to add one is to name the caches this app actually owns:
 *
 *   1. the sidebar's last-known-row snapshot (`sessionStorage`
 *      `nini.sessionSnapshot:<scope>…` + the in-process tier) — see
 *      `lib/sessionSnapshot.ts`;
 *   2. the favourites offline cache (`localStorage['nini.web.favorites']`).
 *
 * It does **not** clear:
 *
 *   · the local transcript database — that is the cache the user *wants* offline
 *     (`本地保留期` / `本地容量` own its lifecycle, and a body comes back from the
 *     service anyway);
 *   · preferences (`nini.web.project` / `nini.web.agentFilter` / theme / language
 *     / retention / cache cap) — clearing a cache must not reset the user's
 *     settings;
 *   · the remote-host registry (its own `清空主机` action, with a confirm).
 *
 * So the copy under the button says exactly this. A cache clear that silently
 * forgot one of its own stores would be a lie, and one that wiped preferences
 * would be a surprise.
 */

/** The `sessionStorage` prefix used by `lib/sessionSnapshot.ts`. */
export const SNAPSHOT_KEY_PREFIX = 'nini.sessionSnapshot:';

/** The one `localStorage` key holding the offline favourites list. */
export const FAVORITES_CACHE_KEY = 'nini.web.favorites';

/** The narrow storage shape this module needs (a fake is three methods). */
export interface CacheStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  removeItem(key: string): void;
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
export function clearWebCaches(input: {
  session?: CacheStorage | null;
  local?: CacheStorage | null;
}): ClearCacheResult {
  const keys: string[] = [];
  const sweep = (storage: CacheStorage | null | undefined, matches: (key: string) => boolean) => {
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
      if (!matches(key)) continue;
      try {
        storage.removeItem(key);
        keys.push(key);
      } catch {
        /* one key refusing must not stop the sweep */
      }
    }
  };
  sweep(input.session, (key) => key.startsWith(SNAPSHOT_KEY_PREFIX));
  sweep(input.local, (key) => key === FAVORITES_CACHE_KEY);
  return { cleared: keys.length, keys };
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
