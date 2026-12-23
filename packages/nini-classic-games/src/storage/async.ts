/**
 * classic-storage (adapter): `AsyncStorageStore` — React Native's AsyncStorage
 * is async, but `StoragePort` is synchronous. The shell hydrates the classic
 * namespace once at startup into memory (`hydrateAsyncStorageStore`), reads are
 * then synchronous, and every write is pushed through to AsyncStorage in the
 * background (write-through, ordered, errors swallowed).
 */
import { STORAGE_PREFIX } from '../ports/types.ts';
import type { StoragePort } from '../ports/types.ts';

export interface AsyncStorageBackend {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

export interface AsyncHydratedStore extends StoragePort {
  /** Resolves once every queued background write has been issued. */
  flush(): Promise<void>;
  /** Number of writes still in flight (0 when idle). */
  pending(): number;
}

export async function hydrateAsyncStorageStore(backend: AsyncStorageBackend): Promise<AsyncHydratedStore> {
  const data = new Map<string, unknown>();
  const pending: Promise<void>[] = [];
  let keys: string[] = [];
  try {
    keys = [...(await backend.getAllKeys())];
  } catch {
    keys = [];
  }
  for (const key of keys) {
    if (!key.startsWith(STORAGE_PREFIX)) continue;
    try {
      const raw = await backend.getItem(key);
      if (raw !== null) data.set(key, JSON.parse(raw) as unknown);
    } catch {
      /* corrupt or unreadable entry: treat as absent */
    }
  }

  const enqueue = (run: () => Promise<void>): void => {
    const p = run().catch(() => undefined);
    pending.push(p);
    void p.then(() => {
      const i = pending.indexOf(p);
      if (i >= 0) pending.splice(i, 1);
    });
  };

  return {
    load(key: string): unknown | null {
      return data.has(key) ? (data.get(key) as unknown) : null;
    },
    commit(key: string, value: unknown): void {
      data.set(key, value);
      const raw = JSON.stringify(value);
      enqueue(() => backend.setItem(key, raw));
    },
    remove(key: string): void {
      data.delete(key);
      enqueue(() => backend.removeItem(key));
    },
    keys(): string[] {
      return [...data.keys()].sort();
    },
    flush(): Promise<void> {
      return Promise.all(pending).then(() => undefined);
    },
    pending(): number {
      return pending.length;
    },
  };
}
