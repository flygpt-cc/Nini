/**
 * C100-010 — classic web shell host logic.
 *
 * The shell-neutral half (URL construction, `classic.hostbridge/1` message
 * handling, progress projections) moved to `@nini/classic-games/shell/host.ts`
 * in C100-011 so the RN WebView host imports the very same code; this file
 * keeps the browser-only pieces and re-exports the rest, so the existing web
 * imports (`../lib/classic/host`) keep working unchanged.
 *
 * The host is the **only writer** of `nini.classic.*` on the web: a save from
 * the iframe is committed through `StoragePort`, a finish through
 * `commitFinish` (idempotent on `idempotencyKey`), and the SPA itself never
 * writes storage. Protocol: `packages/nini-classic-games/src/ports/hostbridge.ts`.
 */
import {
  createLocalStorageAdapter,
  createMemoryStore,
  type StoragePort,
  type SyncStorageBackend,
} from '@nini/classic-games';

export * from '@nini/classic-games';

// ------------------------------------------------------------------ web storage

/**
 * The browser backend (`window.localStorage`), or `null` when it is missing or
 * blocked (SSR, private mode). Never throws.
 */
export function browserClassicBackend(): SyncStorageBackend | null {
  try {
    const candidate = (globalThis as { localStorage?: SyncStorageBackend }).localStorage;
    if (!candidate) return null;
    // Touch it once: Safari throws on the first write in private mode, and a
    // broken storage is better replaced by memory than failing at finish time.
    const probe = '__nini_classic_probe__';
    candidate.setItem(probe, '1');
    candidate.removeItem(probe);
    return candidate;
  } catch {
    return null;
  }
}

/** The web store: localStorage when usable, an in-memory store otherwise. */
export function createClassicStore(backend: SyncStorageBackend | null = browserClassicBackend()): StoragePort {
  return backend ? createLocalStorageAdapter(backend) : createMemoryStore();
}

/**
 * The slice of an NGE visual card the game centre renders. Declared here (not
 * imported from `apps/mobile`) so the classic components stay free of the
 * mobile entertainment tree, which is scheduled for removal in C100-012; a
 * real `VisualGameCard` is assignable to it.
 */
export interface ClassicVisualCard {
  id: string;
  packId: string;
  title: string;
  gameFormat: string;
}
