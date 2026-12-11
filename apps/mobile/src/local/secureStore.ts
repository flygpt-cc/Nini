/**
 * `expo-secure-store` as the `SecureKeyValueStore` the vault expects.
 *
 * Kept apart from `vault.ts` for one reason: the vault's logic (read → create →
 * read back, never overwrite) must be testable in plain node, and importing the
 * native module at the top of that file would make the test load a Turbomodule
 * it does not have.
 *
 * Two options are pinned here rather than left to the vault:
 *
 *   - `keychainService`: the item belongs to this app's local-data purpose, not
 *     the default service name;
 *   - `keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY`: unreadable before
 *     first unlock, and never restored onto another device. The local database
 *     is a cache; its key does not travel.
 */

import * as SecureStore from 'expo-secure-store';

import { DB_KEY_KEYCHAIN_SERVICE } from './key';
import { DB_KEY_STORE_OPTIONS, type SecureKeyValueStore } from './vault';

/** The real options, with the expo constant the pure module cannot name. */
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainService: DB_KEY_KEYCHAIN_SERVICE,
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

/** The vault's store, backed by the Keychain / Android Keystore. */
export function expoSecureStore(): SecureKeyValueStore {
  return {
    getItemAsync: (key, options) =>
      SecureStore.getItemAsync(key, { ...OPTIONS, ...(options as SecureStore.SecureStoreOptions) }),
    setItemAsync: (key, value, options) =>
      SecureStore.setItemAsync(key, value, {
        ...OPTIONS,
        ...(options as SecureStore.SecureStoreOptions),
      }),
    deleteItemAsync: (key, options) =>
      SecureStore.deleteItemAsync(key, {
        ...OPTIONS,
        ...(options as SecureStore.SecureStoreOptions),
      }),
  };
}

export { DB_KEY_STORE_OPTIONS };
