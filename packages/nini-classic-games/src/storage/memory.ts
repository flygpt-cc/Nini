/**
 * classic-storage (infrastructure, adapter): MemoryStore — the reference
 * `StoragePort`. Used by tests and as the fallback when a real browser store is
 * unavailable (private mode / quota), so a storage failure never crashes a game.
 */
import type { StoragePort } from '../ports/types.ts';

export interface MemoryStore extends StoragePort {
  /** Raw JSON snapshot of every key (test/debug helper). */
  snapshot(): Record<string, string>;
}

export function createMemoryStore(initial: Record<string, unknown> = {}): MemoryStore {
  const data = new Map<string, string>();
  for (const [key, value] of Object.entries(initial)) {
    data.set(key, JSON.stringify(value));
  }
  return {
    load(key: string): unknown | null {
      const raw = data.get(key);
      if (raw === undefined) return null;
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return null;
      }
    },
    commit(key: string, value: unknown): void {
      data.set(key, JSON.stringify(value));
    },
    remove(key: string): void {
      data.delete(key);
    },
    keys(): string[] {
      return [...data.keys()].sort();
    },
    snapshot(): Record<string, string> {
      return Object.fromEntries([...data.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
    },
  };
}
