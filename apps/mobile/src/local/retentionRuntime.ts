/**
 * T665 — the AsyncStorage-backed half of the local retention setting.
 *
 * `retention.ts` is deliberately **pure** (no React Native import): the node
 * test compiles and runs it directly, and a storage adapter does not belong in
 * a module whose whole job is deciding numbers. This file is the one adapter:
 * boot and (phase 2) the settings screen both read/write the preference here,
 * so there is exactly one storage key and one place that knows it is
 * AsyncStorage.
 *
 * A storage failure is never thrown at the caller (`retention.ts` absorbs it):
 * an unreadable preference means 「no choice made」, which is the package
 * default — not a screen that fails to render.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  MOBILE_RETENTION_STORAGE_KEY,
  readCacheCapSetting,
  readRetentionSetting,
  saveCacheCapSetting,
  saveRetentionSetting,
  type CacheCapParse,
  type RetentionSettingParse,
  type RetentionSettingStorage,
} from './retention';

/** The one AsyncStorage adapter (exported so boot can inject a fake in tests). */
export const mobileRetentionStorage: RetentionSettingStorage = {
  getItem: (key: string) => AsyncStorage.getItem(key),
  setItem: (key: string, value: string) => AsyncStorage.setItem(key, value),
};

/** The preference in force on this device (`configured: false` = default 6). */
export function readMobileRetentionSetting(): ReturnType<typeof readRetentionSetting> {
  return readRetentionSetting(mobileRetentionStorage);
}

/** Validate **and** persist; a rejected value writes nothing. */
export function saveMobileRetentionSetting(raw: unknown): Promise<RetentionSettingParse> {
  return saveRetentionSetting(raw, mobileRetentionStorage);
}

/* ------------------------------------------------------ T677: cache cap */

/**
 * The body cap in force (`configured: false` = the 1 GiB default). Read and
 * write go through the **same** AsyncStorage adapter as the retention setting,
 * so there is still exactly one place that knows the store is AsyncStorage.
 */
export function readMobileCacheCap(): ReturnType<typeof readCacheCapSetting> {
  return readCacheCapSetting(mobileRetentionStorage);
}

/** Validate **and** persist the cap; a rejected value writes nothing. */
export function saveMobileCacheCap(raw: unknown): Promise<CacheCapParse> {
  return saveCacheCapSetting(raw, mobileRetentionStorage);
}

export {
  MOBILE_CACHE_CAP_STORAGE_KEY,
  MOBILE_CACHE_CAP_DEFAULT_MIB,
  MOBILE_CACHE_CAP_MIN_MIB,
  BYTES_PER_MIB,
  parseCacheCapSetting,
} from './retention';

export { MOBILE_RETENTION_STORAGE_KEY };
