/**
 * Web 的娱乐存档寻址 —— 逻辑复用 T771 的 `archive.ts`，只换存储与命名空间。
 *
 * 两条规则：
 *
 *   1. **命名空间隔离**：App 用 `nini.entertainment.*`，Web 用
 *      `nini.web.entertainment.*`。同一个浏览器里既开 App（WebView / 桌面壳）
 *      又开 Web 控制台时，两边的存档互不覆盖。实现方式是给 `createGameArchive`
 *      注入一个加前缀的 `KeyValueStorage` —— 存档格式仍然是同一份。
 *   2. **版本 / hash 不符 = 存档版本过旧**：`loadSave` 会把「packHash 变了」
 *      归成 `corrupt`，但对玩家来说它和 `packVersion` 变了是同一件事：这份旧档
 *      接不上现在的包。所以在进 `restoreState` 之前先比一次版本与 hash，读成
 *      `stale-version`，页面说「存档版本过旧」并删档。
 *
 * 存储读写全部包在 try/catch 里：私密模式、配额满、坏值都只让这一局读不出来，
 * 不能把娱乐 tab 带崩。
 */

import { packHash, type GamePack } from '@nini/game-runtime';

import {
  createGameArchive,
  loadSave,
  SAVE_MESSAGE_KEYS,
  type GameArchive,
  type KeyValueStorage,
  type SaveResult,
} from './shared';

/** Every key this client writes starts here. App's own prefix is different. */
export const WEB_ARCHIVE_PREFIX = 'nini.web.';

/** The browser subset we need (injectable, so the node test drives a Map). */
export interface LocalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const NO_STORAGE: LocalStorageLike = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

/** `window.localStorage`, or a no-op when it is unavailable (SSR / blocked). */
export function browserStorage(): LocalStorageLike {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    /* Blocked storage (private mode) behaves like an empty one. */
  }
  return NO_STORAGE;
}

/**
 * App writes `nini.entertainment.*`; Web nests the same names one level deeper:
 * `nini.web.entertainment.*`. The rewrite is mechanical so a future archive key
 * automatically lands in the web namespace instead of colliding with the app's.
 */
export function webKey(key: string): string {
  return key.startsWith('nini.') ? `${WEB_ARCHIVE_PREFIX}${key.slice('nini.'.length)}` : `${WEB_ARCHIVE_PREFIX}${key}`;
}

/** Prefix every key, and never let a storage failure escape. */
export function prefixedStorage(storage: LocalStorageLike): KeyValueStorage {
  const keyOf = webKey;
  return {
    async getItem(key) {
      try {
        return storage.getItem(keyOf(key));
      } catch {
        return null;
      }
    },
    async setItem(key, value) {
      try {
        storage.setItem(keyOf(key), value);
      } catch {
        /* quota / private mode: the run goes on, it just cannot be resumed */
      }
    },
    async removeItem(key) {
      try {
        storage.removeItem(keyOf(key));
      } catch {
        /* same */
      }
    },
  };
}

/** The web archive: same save format, `nini.web.entertainment.*` keys. */
export function createWebArchive(storage: LocalStorageLike = browserStorage()): GameArchive {
  return createGameArchive(prefixedStorage(storage));
}

/** Parse just enough to compare identity; never throws. */
function asRecord(raw: unknown): Record<string, unknown> | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * `loadSave` plus the one web-specific reading: a save whose `packVersion` or
 * `packHash` no longer matches the shipped pack is **old**, not corrupt.
 */
export function loadWebSave(raw: unknown, pack: GamePack): SaveResult {
  const record = asRecord(raw);
  if (record && record.packId === pack.id) {
    const stale =
      record.packVersion !== pack.version ||
      record.packHash !== packHash(pack);
    if (stale) {
      return {
        ok: false,
        reason: 'stale-version',
        messageKey: SAVE_MESSAGE_KEYS['stale-version'],
      };
    }
  }
  return loadSave(raw, pack);
}
