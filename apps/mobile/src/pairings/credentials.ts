/**
 * T971 / T972 — connection credential decisions (pure, unit-tested).
 *
 * Two questions this module answers without React or AsyncStorage:
 *
 *   1. **What survives a refused token?** (`planAfterInvalidToken`)
 *      `relay` close 4405 / `invalid_token` means the `client_token` is dead.
 *      The store must stop holding it in memory *and* stop persisting the
 *      connection record — a code-only record can make the next cold start dial
 *      a code that can never work again.
 *
 *   2. **What does a cold start dial?** (`planBootConnection`)
 *      The address book is the authoritative credential store (the paired row
 *      carries the newest `clientToken` + `code` that worked), so boot uses the
 *      matching row's credentials instead of a possibly older persisted copy,
 *      and never dials a row the relay already refused.
 *
 * ## Contract note — why a code-only record is dropped rather than judged
 *
 * The client **cannot tell** whether a stored pairing `code` is a single-use
 * code the relay already consumed when it minted the refused `client_token`:
 *
 *   - the relay's `route` frame carries only `{t, machine, ch, client_token}`;
 *   - `/api/info` carries `relay.{machine_id, connected, paired_clients}` and
 *     no `single_use` bit;
 *   - there is deliberately no "is this code still live" endpoint (that would
 *     be a probing oracle — see `pairings/manual-entry.ts` / `nini_relay`).
 *
 * So a 4405 leaves no honest way to keep the old record. `planAfterInvalidToken`
 * therefore returns `persisted: null` (the caller clears storage) and a
 * token-less in-memory config (never `null`: App.tsx redirects to the connect
 * screen whenever `config === null`, which must not fire from a cleanup).
 * A cold start then has nothing to dial and lands on the connect screen, where
 * the revoked address-book row offers 「输入配对码」 for a fresh code.
 *
 * Timing residual (T972 item 2, accepted): if a refusal arrives before
 * `/api/info` returned `relay.machine_id` and the address-book row still holds
 * an older token (`register_client_token` does not revoke old tokens),
 * `revokePairing` cannot match the row and returns `not-found` on the first
 * refusal. The row is stamped on the next attempt (self-healing, one extra
 * failure); the boot plan above removes the common stale-token redial without
 * adding any new state.
 */

import { isPairingRevoked, relayKey, type Pairing } from './store';

/** Structural copy of `ConnectionConfig` (no AsyncStorage import here). */
export type CredentialConfig =
  | { mode: 'direct'; baseUrl: string; token: string }
  | { mode: 'relay'; relayUrl: string; code: string; clientToken?: string }
  | { mode: 'demo' };

export interface InvalidTokenPlan<T extends CredentialConfig = CredentialConfig> {
  /**
   * The in-memory config after `onInvalidToken`: same shape with the dead
   * `clientToken` removed. Never `null`, so the `config === null` navigation
   * effect in App.tsx does not misfire.
   */
  memory: T;
  /** What remains persisted: nothing (see the contract note above). */
  persisted: null;
}

/** T971 — sync the in-memory/persisted cleanup of a refused relay token. */
export function planAfterInvalidToken<T extends CredentialConfig>(
  config: T,
): InvalidTokenPlan<T> {
  if (config.mode !== 'relay') return { memory: config, persisted: null };
  const { clientToken: _dead, ...rest } = config;
  return { memory: rest as T, persisted: null };
}

export type BootConnectionPlan =
  | { kind: 'none' }
  | { kind: 'dial'; config: CredentialConfig }
  /** The persisted record belongs to a row the relay already refused: do not dial. */
  | { kind: 'skip'; reason: 'revoked-row' };

/**
 * T971 + T972 — which stored connection a cold start may dial.
 *
 * Rules, in order:
 *   - nothing stored → nothing to dial;
 *   - direct → unchanged (no address book identity);
 *   - relay → find the address-book row for this connection (same relay and
 *     matching `clientToken` or `code`, else the active row on that relay):
 *       - **revoked row** → `skip` (the relay refused that credential; the
 *         stored code may be a spent single-use code — going to the connect
 *         screen is the honest outcome, not a 4404 loop);
 *       - **usable row** → dial with the row's `clientToken` + `code` (the
 *         address book wins over a stale persisted credential; no new state);
 *       - no matching row → keep the persisted config (first-run/legacy path).
 */
export function planBootConnection(
  stored: CredentialConfig | null,
  pairings: readonly Pairing[],
  activeId: string,
): BootConnectionPlan {
  if (!stored) return { kind: 'none' };
  if (stored.mode !== 'relay') return { kind: 'dial', config: stored };

  const relay = relayKey(stored.relayUrl);
  const token = (stored.clientToken ?? '').trim();
  const code = (stored.code ?? '').trim();

  const byCredential = pairings.find((pairing) => {
    if (relayKey(pairing.relayUrl) !== relay) return false;
    if (token && pairing.clientToken.trim() === token) return true;
    return Boolean(code && pairing.code.trim() === code);
  });
  const active =
    pairings.find(
      (pairing) => pairing.id === activeId && relayKey(pairing.relayUrl) === relay,
    ) ?? null;
  const row = byCredential ?? active;
  if (!row) return { kind: 'dial', config: stored };
  if (isPairingRevoked(row)) return { kind: 'skip', reason: 'revoked-row' };

  const rowToken = row.clientToken.trim();
  const rowCode = row.code.trim();
  const config: CredentialConfig = {
    mode: 'relay',
    relayUrl: row.relayUrl || stored.relayUrl,
    code: rowCode || stored.code,
  };
  const nextToken = rowToken || token;
  if (nextToken) config.clientToken = nextToken;
  return { kind: 'dial', config };
}
