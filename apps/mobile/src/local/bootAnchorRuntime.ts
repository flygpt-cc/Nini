/**
 * The boot anchor wired to AsyncStorage (T700).
 *
 * Kept out of `bootAnchor.ts` so the pure decision module can be compiled and
 * tested in a plain Node process (no native module). This file is the only
 * place the anchor touches device storage, and the key lives in the pure module.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  LOCAL_BOOT_ANCHOR_KEY,
  readBootAnchor,
  readBootAnchorTarget,
  writeBootAnchor,
  writeBootAnchorTarget,
  type BootAnchorStorage,
  type ConnectionTarget,
} from './bootAnchor';

export const bootAnchorStorage: BootAnchorStorage = {
  getItem: (key) => AsyncStorage.getItem(key),
  setItem: (key, value) => AsyncStorage.setItem(key, value),
};

/** Read the persisted anchor once at boot. Never throws. */
export function readLocalBootAnchor(): Promise<string | null> {
  return readBootAnchor(bootAnchorStorage);
}

/** Persist the anchor after a hello (and on a machine switch). Best-effort. */
export function writeLocalBootAnchor(serverId: string): Promise<void> {
  return writeBootAnchor(bootAnchorStorage, serverId);
}

/** T1298 — read the connection target the persisted anchor belongs to. */
export function readLocalBootAnchorTarget(): Promise<ConnectionTarget | null> {
  return readBootAnchorTarget(bootAnchorStorage);
}

/** T1298 — remember which connection target the anchor was recorded for. */
export function writeLocalBootAnchorTarget(target: ConnectionTarget): Promise<void> {
  return writeBootAnchorTarget(bootAnchorStorage, target);
}

export { LOCAL_BOOT_ANCHOR_KEY };
