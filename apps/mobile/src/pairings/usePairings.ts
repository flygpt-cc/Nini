import { useSyncExternalStore } from 'react';

import { getPairingState, subscribePairings } from './runtime';
import type { PairingState } from './store';

/** Re-render when the address book, the selection or hydration changes. */
export function usePairings(): PairingState {
  return useSyncExternalStore(subscribePairings, getPairingState, getPairingState);
}
