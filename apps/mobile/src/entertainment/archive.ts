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
import { parseReplayEntry, replaySummary, type ReplayEntry, type ReplaySummary } from './replay';
import type { DailyRecord } from './daily';
import type { GamePack } from '@nini/game-runtime';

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
  readReplay(id: string): Promise<ReplayEntry | null>;
  writeReplay(entry: ReplayEntry): Promise<void>;
  listReplays(): Promise<ReplaySummary[]>;
  readDaily(date: string): Promise<DailyRecord | null>;
  writeDaily(record: DailyRecord): Promise<void>;
  cachePack(pack: GamePack): Promise<void>;
  readCachedPack(packId: string): Promise<GamePack | null>;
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
export const REPLAY_KEY_PREFIX = 'nini.entertainment.replay.1.';
export const REPLAY_INDEX_KEY = 'nini.entertainment.replay.index.1';
const DAILY_STORAGE_PREFIX = 'nini.entertainment.daily.1.';
export const PACK_KEY_PREFIX = 'nini.entertainment.pack.1.';
export const REPLAY_LIMIT = 20;
/** 「我玩过的」 stays small; it is a shortcut list, not a statistic. */
export const INDEX_LIMIT = 20;

export function saveKey(packId: string): string {
  return `${SAVE_KEY_PREFIX}${packId}`;
}

export function replayKey(id: string): string {
  return `${REPLAY_KEY_PREFIX}${id}`;
}

export function createGameArchive(
  storage: KeyValueStorage,
  now: () => string = () => new Date().toISOString(),
): GameArchive {
  const readReplayIndex = async (): Promise<ReplaySummary[]> => {
    const raw = await storage.getItem(REPLAY_INDEX_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (row): row is ReplaySummary =>
          typeof row === 'object' && row !== null && typeof (row as ReplaySummary).id === 'string',
      );
    } catch {
      return [];
    }
  };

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

    async readReplay(id) {
      const raw = await storage.getItem(replayKey(id));
      return raw ? parseReplayEntry(raw) : null;
    },

    async writeReplay(entry) {
      await storage.setItem(replayKey(entry.id), JSON.stringify(entry));
      const existing = await readReplayIndex();
      const rows = [
        replaySummary(entry),
        ...existing.filter((row) => row.id !== entry.id),
      ].slice(0, REPLAY_LIMIT);
      await storage.setItem(REPLAY_INDEX_KEY, JSON.stringify(rows));
    },

    async listReplays() {
      return readReplayIndex();
    },

    async readDaily(date) {
      const raw = await storage.getItem(`${DAILY_STORAGE_PREFIX}${date}`);
      if (!raw) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        return typeof parsed === 'object' && parsed !== null ? (parsed as DailyRecord) : null;
      } catch {
        return null;
      }
    },

    async writeDaily(record) {
      await storage.setItem(`${DAILY_STORAGE_PREFIX}${record.date}`, JSON.stringify(record));
    },

    async cachePack(pack) {
      await storage.setItem(`${PACK_KEY_PREFIX}${pack.id}`, JSON.stringify(pack));
    },

    async readCachedPack(packId) {
      const raw = await storage.getItem(`${PACK_KEY_PREFIX}${packId}`);
      if (!raw) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null) return null;
        const candidate = parsed as Partial<GamePack>;
        return typeof candidate.id === 'string' && candidate.scenes ? (candidate as GamePack) : null;
      } catch {
        return null;
      }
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
