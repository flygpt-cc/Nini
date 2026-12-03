/**
 * Pairing runtime: the address book wired to AsyncStorage.
 *
 * One module-level store (like `src/lang/`); React subscribes through
 * `usePairings.ts`. The store is hydrated before the boot auto-connect in
 * `StoreProvider`, because a successful relay route may touch `lastUsedAt`
 * immediately and must not overwrite the persisted list with an empty one.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  ACTIVE_PAIRING_STORAGE_KEY,
  createPairingStore,
  PAIRINGS_STORAGE_KEY,
  randomPairingId,
  type PairingStore,
} from './store';

export { ACTIVE_PAIRING_STORAGE_KEY, PAIRINGS_STORAGE_KEY, PAIRING_TTL_MS } from './store';
export type {
  Pairing,
  PairingState,
  RememberPairingInput,
  TouchPairingStoreInput,
  UpsertPairingInput,
  UpsertPairingResult,
} from './store';

const store: PairingStore = createPairingStore({
  readPairings: () => AsyncStorage.getItem(PAIRINGS_STORAGE_KEY),
  readActive: () => AsyncStorage.getItem(ACTIVE_PAIRING_STORAGE_KEY),
  writePairings: (value) => AsyncStorage.setItem(PAIRINGS_STORAGE_KEY, value),
  writeActive: (value) => AsyncStorage.setItem(ACTIVE_PAIRING_STORAGE_KEY, value),
  now: () => new Date().toISOString(),
  newId: randomPairingId,
});

/** Read both keys once. Never rejects. */
export function hydratePairings() {
  return store.hydrate();
}

export function getPairingState() {
  return store.getState();
}

export function subscribePairings(listener: () => void): () => void {
  return store.subscribe(listener);
}

/**
 * Called by `StoreProvider` only after `/api/info` returned a real
 * `relay.machine_id`. The store itself also rejects an empty machineId.
 */
export function rememberPairing(input: Parameters<PairingStore['remember']>[0]) {
  return store.remember(input);
}

/** Route frames refresh `lastUsedAt`; no token is minted on reconnects. */
export function touchPairing(input: Parameters<PairingStore['touch']>[0]) {
  return store.touch(input);
}

export function renamePairing(id: string, name: string) {
  return store.rename(id, name);
}

export function removePairing(id: string) {
  return store.remove(id);
}

export function setActivePairing(id: string) {
  return store.setActive(id);
}
