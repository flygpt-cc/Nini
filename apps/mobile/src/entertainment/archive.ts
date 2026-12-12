/**
 * The local game archive — independent of the chat cache on purpose (§8.2).
 *
 * Games are not work: they must survive "clear the session cache". So they live
 * under their own keys (`nini.entertainment.*`), never in the `@nini/client-data`
 * store whose eviction is whole-session and age-based.
 *
 * Storage is injected (`KeyValueStorage`) so the node test drives a plain map
 * and the app passes `AsyncStorage` — the same seam the favourites cache uses.
 */

import type { GameSave } from './save';

export interface KeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface PlayedEntry {
  packId: string;
  title: string;
  plays: number;
  lastPlayedAt: string;
  lastOutcome: string | null;
}

export interface GameArchive {
  readSave(packId: string): Promise<GameSave | null>;
  writeSave(save: GameSave): Promise<void>;
  clearSave(packId: string): Promise<void>;
  readIndex(): Promise<PlayedEntry[]>;
  recordPlay(input: {
    packId: string;
    title: string;
    outcome: string | null;
    now?: string;
  }): Promise<PlayedEntry[]>;
}

export const SAVE_KEY_PREFIX = 'nini.entertainment.save.1.';
export const INDEX_KEY = 'nini.entertainment.index.1';
/** 「我玩过的」 stays small; it is a shortcut list, not a statistic. */
export const INDEX_LIMIT = 20;

export function saveKey(packId: string): string {
  return `${SAVE_KEY_PREFIX}${packId}`;
}

export function createGameArchive(
  storage: KeyValueStorage,
  now: () => string = () => new Date().toISOString(),
): GameArchive {
  const readIndex = async (): Promise<PlayedEntry[]> => {
    const raw = await storage.getItem(INDEX_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (row): row is PlayedEntry =>
          typeof row === 'object' && row !== null && typeof (row as PlayedEntry).packId === 'string',
      );
    } catch {
      return [];
    }
  };

  return {
    async readSave(packId) {
      const raw = await storage.getItem(saveKey(packId));
      if (!raw) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        return typeof parsed === 'object' && parsed !== null ? (parsed as GameSave) : null;
      } catch {
        return null;
      }
    },

    async writeSave(save) {
      await storage.setItem(saveKey(save.packId), JSON.stringify(save));
    },

    async clearSave(packId) {
      await storage.removeItem(saveKey(packId));
    },

    readIndex,

    async recordPlay({ packId, title, outcome, now: at }) {
      const stamp = at ?? now();
      const index = await readIndex();
      const existing = index.find((row) => row.packId === packId);
      const rest = index.filter((row) => row.packId !== packId);
      const next: PlayedEntry = {
        packId,
        title,
        plays: (existing?.plays ?? 0) + 1,
        lastPlayedAt: stamp,
        lastOutcome: outcome,
      };
      const rows = [next, ...rest].slice(0, INDEX_LIMIT);
      await storage.setItem(INDEX_KEY, JSON.stringify(rows));
      return rows;
    },
  };
}
