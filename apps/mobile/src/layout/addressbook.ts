/**
 * The `⋯` details sheet's address book, as data (pure, unit-tested).
 *
 * The connect screen has always listed paired machines, but once a handshake
 * succeeds the app jumps straight to a session and the connect screen never
 * appears again — so a phone had no way back to the address book. This module
 * is the reachable-anywhere version:
 *
 *   - `addressBookRows`  turns the pairing store into the rows the sheet paints
 *                        (machine, `••••` + last four, current / expired);
 *   - `planPairingSwitch` is the state machine behind tapping a row:
 *                        revoked / expired → prompt for a new code, current →
 *                        no-op, otherwise disconnect → connect → land back in
 *                        the session. Written as data so a node test can assert
 *                        the step order without rendering native code.
 *
 * Tokens stay masked here exactly like `PairingList`; the full token and the
 * pairing code never enter this module's output (and never a log line).
 */

import {
  isPairingExpired,
  isPairingRevoked,
  maskClientToken,
  type Pairing,
} from '../pairings/store';

export interface AddressBookRow {
  id: string;
  /** Display name only — identity is `machineId`. */
  machine: string;
  /** `••••` + the last four characters; never the full token. */
  token: string;
  relayUrl: string;
  /** The machine this device is on right now (only one can be current). */
  current: boolean;
  expired: boolean;
  /**
   * T961 — the relay refused the row's token, so it needs a new code. The row
   * stays in the list (its name is the only reminder of which machine it is).
   */
  revoked: boolean;
}

export interface AddressBookModel {
  empty: boolean;
  rows: AddressBookRow[];
}

/**
 * Rows in store order (`lastUsedAt DESC`). `currentId` is resolved by the caller
 * (`''` when the live transport is direct / demo, so no row is falsely ticked).
 */
export function addressBookRows(
  pairings: readonly Pairing[],
  currentId: string,
  now: number = Date.now(),
): AddressBookRow[] {
  return pairings.map((pairing) => ({
    id: pairing.id,
    machine: pairing.machine,
    token: maskClientToken(pairing.clientToken),
    relayUrl: pairing.relayUrl,
    current: pairing.id === currentId,
    // A revoked row is never "usable", so it is not painted as expired either:
    // the two reasons are different and the copy differs.
    expired: isPairingExpired(pairing, now) && !isPairingRevoked(pairing),
    revoked: isPairingRevoked(pairing),
  }));
}

export function addressBookModel(
  pairings: readonly Pairing[],
  currentId: string,
  now: number = Date.now(),
): AddressBookModel {
  return { empty: pairings.length === 0, rows: addressBookRows(pairings, currentId, now) };
}

/** The ordered side effects a successful switch performs. */
export type PairingSwitchStep = 'disconnect' | 'connect' | 'session';

/** The canonical order: drop the old route, open the new one, stay in the chat. */
export const PAIRING_SWITCH_STEPS: readonly PairingSwitchStep[] = [
  'disconnect',
  'connect',
  'session',
];

export type PairingSwitchBlocker = 'current' | 'expired' | 'revoked' | 'missing-code';

export interface PairingSwitchConfig {
  mode: 'relay';
  relayUrl: string;
  code: string;
  clientToken: string;
}

export interface PairingSwitchPlan {
  /** Set when the tap must not dial; the caller shows a hint instead. */
  blocked?: PairingSwitchBlocker;
  /** Confirm before acting: a machine switch drops the live connection. */
  needsConfirm: boolean;
  /** A turn is running, so the confirm copy must warn it will be interrupted. */
  warnRunning: boolean;
  /** Ordered steps; empty when blocked. */
  steps: PairingSwitchStep[];
  /** Arguments for `connect()` when this is a real switch. */
  config?: PairingSwitchConfig;
  pairingId?: string;
}

export interface PairingSwitchInput {
  pairing: Pairing;
  /** Id of the machine currently connected (`''` when none is ticked). */
  currentId: string;
  /** Any session is running — the switch will break that turn. */
  running: boolean;
  now?: number;
}

/**
 * Decide what a row tap does. Pure: no store, no native, no network.
 *
 * `revoked`, `expired` and `current` are blockers — the UI turns them into an
 * "enter a new code" prompt / a no-op. Everything else is a confirm + the
 * fixed disconnect → connect → session sequence.
 *
 * T961: `revoked` is checked **before** `current`. A dead route can still be
 * the active id, and "tapping the current row does nothing" would hide the one
 * way out — the previous behaviour for a revoked token.
 */
export function planPairingSwitch(input: PairingSwitchInput): PairingSwitchPlan {
  const { pairing, currentId, running } = input;
  const now = input.now ?? Date.now();

  if (isPairingRevoked(pairing)) {
    return { blocked: 'revoked', needsConfirm: false, warnRunning: false, steps: [] };
  }
  if (pairing.id === currentId) {
    return { blocked: 'current', needsConfirm: false, warnRunning: false, steps: [] };
  }
  if (isPairingExpired(pairing, now)) {
    return { blocked: 'expired', needsConfirm: false, warnRunning: false, steps: [] };
  }
  // A token authenticates the route, but §17 derives the E2E key from the
  // code: a record that lost its code cannot decrypt and must ask again.
  if (!pairing.code || !pairing.code.trim()) {
    return { blocked: 'missing-code', needsConfirm: false, warnRunning: false, steps: [] };
  }

  return {
    needsConfirm: true,
    warnRunning: running,
    steps: [...PAIRING_SWITCH_STEPS],
    config: {
      mode: 'relay',
      relayUrl: pairing.relayUrl,
      code: pairing.code,
      clientToken: pairing.clientToken,
    },
    pairingId: pairing.id,
  };
}
