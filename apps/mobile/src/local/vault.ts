/**
 * The database key's home: a Keychain-backed secure store.
 *
 * Three rules, each one a failure mode this file exists to prevent:
 *
 *   1. **Never regenerate over an existing item without saying so.** A stored
 *      value that is not 64 hex characters is `invalid-stored-key`, not "make a
 *      new one": a new key over old ciphertext looks exactly like a corrupted
 *      database and would silently discard the cache.
 *   2. **Never write the key anywhere else.** No AsyncStorage entry, no file,
 *      no log. The only device copy is the Keychain item; opening fails closed
 *      when the store itself is unavailable.
 *   3. **Read-then-write, never write-then-read.** The item is created only when
 *      it was absent, and read back afterwards: a store that silently drops the
 *      write must fail here, not on the next launch when the file it created can
 *      no longer be opened.
 *
 * This module is **pure** (no expo import): the real adapter is
 * `./secureStore.ts`, and a node test drives every branch — including "the store
 * throws" — with a four-line fake.
 */

import {
  DB_KEY_SECURE_STORE_KEY,
  DbKeyError,
  assertDbKeyHex,
  generateDbKeyHex,
  type RandomBytes,
} from './key';

/** The calls this module needs; narrow on purpose so a fake is trivial. */
export interface SecureKeyValueStore {
  getItemAsync(key: string, options?: Record<string, unknown>): Promise<string | null>;
  setItemAsync(key: string, value: string, options?: Record<string, unknown>): Promise<void>;
  deleteItemAsync?(key: string, options?: Record<string, unknown>): Promise<void>;
}

/**
 * Options shared by every call (passed through to `expo-secure-store`).
 *
 * `keychainService` keeps this item out of the default service name other app
 * secrets may use; `keychainAccessible` is `WHEN_UNLOCKED_THIS_DEVICE_ONLY`, so
 * the key is unreadable before first unlock and never travels in a backup. The
 * value is a plain object here (not the expo constant) to keep this file free of
 * the native module — `secureStore.ts` fills in the constant.
 */
export const DB_KEY_STORE_OPTIONS: Record<string, unknown> = {
  keychainService: 'cc.flygpt.nini.localdata',
};

export interface DbKeyState {
  /** 64 lowercase hex characters (32 raw bytes). Never logged. */
  keyHex: string;
  /** `true` when this call generated and stored it (first launch). */
  created: boolean;
}

/**
 * Read the key, or generate and store one on first launch.
 */
export async function loadOrCreateDbKey(
  store: SecureKeyValueStore,
  random?: RandomBytes,
): Promise<DbKeyState> {
  let existing: string | null;
  try {
    existing = await store.getItemAsync(DB_KEY_SECURE_STORE_KEY, DB_KEY_STORE_OPTIONS);
  } catch (error) {
    throw new DbKeyError(
      'secure-store-unavailable',
      'the secure store could not be read; refusing to open the local database without its key',
      error,
    );
  }
  if (existing !== null && existing !== undefined) {
    return { keyHex: assertDbKeyHex(existing), created: false };
  }
  const keyHex = generateDbKeyHex(random);
  try {
    await store.setItemAsync(DB_KEY_SECURE_STORE_KEY, keyHex, DB_KEY_STORE_OPTIONS);
  } catch (error) {
    throw new DbKeyError(
      'secure-store-unavailable',
      'the secure store could not persist the database key; refusing to open an unencrypted database',
      error,
    );
  }
  // Read back: a store that silently drops the write would leave every later
  // launch unable to open the file we are about to create.
  let written: string | null;
  try {
    written = await store.getItemAsync(DB_KEY_SECURE_STORE_KEY, DB_KEY_STORE_OPTIONS);
  } catch (error) {
    throw new DbKeyError(
      'secure-store-unavailable',
      'the secure store could not be read back after writing the key',
      error,
    );
  }
  return { keyHex: assertDbKeyHex(written), created: true };
}

/** Explicit removal (account wipe / "delete local data"). Not used by rotation. */
export async function clearDbKey(store: SecureKeyValueStore): Promise<void> {
  if (!store.deleteItemAsync) return;
  await store.deleteItemAsync(DB_KEY_SECURE_STORE_KEY, DB_KEY_STORE_OPTIONS);
}
