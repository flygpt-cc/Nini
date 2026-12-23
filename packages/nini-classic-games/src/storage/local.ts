/**
 * classic-storage (adapter): `LocalStorageStore` — wraps the Web Storage API
 * (`window.localStorage` in the web shell, or a fake in tests).
 *
 * Failures (private mode, quota exceeded) are swallowed: a full disk must not
 * kill a running game. `available()` reports whether writes actually landed.
 */
import type { StoragePort } from '../ports/types.ts';

/** The subset of the Web Storage API this adapter needs. */
export interface SyncStorageBackend {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

export interface LocalStorageAdapter extends StoragePort {
  available(): boolean;
}

export function createLocalStorageAdapter(backend: SyncStorageBackend): LocalStorageAdapter {
  let ok = true;
  return {
    load(key: string): unknown | null {
      try {
        const raw = backend.getItem(key);
        if (raw === null) return null;
        return JSON.parse(raw) as unknown;
      } catch {
        return null;
      }
    },
    commit(key: string, value: unknown): void {
      try {
        backend.setItem(key, JSON.stringify(value));
      } catch {
        ok = false;
      }
    },
    remove(key: string): void {
      try {
        backend.removeItem(key);
      } catch {
        ok = false;
      }
    },
    keys(): string[] {
      const out: string[] = [];
      try {
        for (let i = 0; i < backend.length; i += 1) {
          const k = backend.key(i);
          if (k !== null) out.push(k);
        }
      } catch {
        ok = false;
      }
      return out.sort();
    },
    available(): boolean {
      return ok;
    },
  };
}
