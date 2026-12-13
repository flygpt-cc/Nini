/**
 * T940 — the *typed* pairing code, as a decision: probe, confirm, then dial.
 *
 * Why this module exists: the confirm step (`connect-confirm.ts`) needs one
 * cheap probe dial to learn *which machine* a code opens, because the machine
 * identity only exists on the far side of the bridge (`/api/info` →
 * `relay.machine_id`). That probe dial presents the pairing code — and a code
 * minted `single_use: true` (A's QR card, `present.ts`; the legacy v1.2
 * `/v1/pairing` path) is **spent by the relay on the first successful route**
 * (`nini_relay/registry.py` `consume_code`, `app.py` `/v1/client`). The dial
 * that followed then presented the same, now dead, code and failed as
 * `invalid_code` — the failure `mobile.confirm.codeBurned` exists to explain.
 *
 * The fix is *not* "skip the probe when the code is single-use": a client that
 * typed a code has no way to learn that bit before dialling. The relay's route
 * frame carries `{machine, ch, client_token}` and `/api/info` carries
 * `relay.{machine_id, connected, paired_clients, …}` — neither reports
 * `single_use`, and there is deliberately no "what is this code" endpoint
 * (it would be a probing oracle). So the probe cannot be avoided, but it does
 * not have to be *wasted*: the same route that spends a one-use code also
 * mints the §22 `client_token`, and a dial that presents `ct=<token>` consumes
 * nothing. The confirm dial therefore reuses the probe's token:
 *
 *   - a `single_use` code is presented **once** (by the probe) → the real
 *     connection succeeds instead of being refused;
 *   - a multi-use code behaves exactly as before (one code dial, one token
 *     dial), and the confirm card is still shown — this module has no notion
 *     of `single_use`, so the confirm step cannot be skipped by a flag;
 *   - a relay old enough to mint no token leaves `clientToken` empty and the
 *     dial falls back to the code, which is today's behaviour.
 *
 * Dependency-free (no React, no storage, no `connect-confirm`) so
 * `scripts/pairing-scan.test.mjs` compiles this file alone and drives the
 * decision with plain objects — see the fake relay there, which spends a code
 * on first use exactly like `consume_code`.
 */

/** A relay dial, in the shape `useStore().connect` takes for relay mode. */
export interface RelayDial {
  mode: 'relay';
  relayUrl: string;
  /**
   * Always present: the §17 E2E key is derived from it, so a token-only dial
   * could not be sealed. It is only *presented* when there is no token.
   */
  code: string;
  /** §22 reconnect credential; when set, the relay sees `ct=` and no code. */
  clientToken?: string;
}

/** What a successful probe leaves behind, keyed by the pair it proved. */
export interface ProbeMemo {
  relayUrl: string;
  code: string;
  /** `route.client_token` from the probe. Empty when the relay minted none. */
  clientToken: string;
}

/** What to do before showing the confirm card. */
export type BeforeProbe =
  /** No usable memo: one probe dial, then the card, then the confirm dial. */
  | { kind: 'probe'; dial: RelayDial }
  /** The same relay+code was already probed: show the card again, dial nothing. */
  | { kind: 'reuse'; memo: ProbeMemo };

/** Canonical relay URL for keying: the screen trims what it passes to `connect`. */
function relayKey(value: string): string {
  return (value ?? '').trim();
}

/**
 * The memo, if it belongs to *this* relay+code.
 *
 * A mismatch is not an error: the user edited the code (or the relay) and the
 * card must be rebuilt from a fresh probe, or it would name a machine the new
 * code does not open.
 */
export function usableMemo(
  memo: ProbeMemo | null | undefined,
  relayUrl: string,
  code: string,
): ProbeMemo | null {
  if (!memo) return null;
  if (!memo.clientToken) return null;
  if (relayKey(memo.relayUrl) !== relayKey(relayUrl)) return null;
  if ((memo.code ?? '') !== (code ?? '')) return null;
  return memo;
}

/**
 * First step of a typed entry: probe once, or reuse the memo from a probe the
 * user already paid for (they tapped "Back" on the card).
 *
 * `reuse` exists because a `single_use` code is *already spent* by the first
 * probe: re-probing on "try again" would turn a working card into "code
 * invalid", which is the same trap one layer up.
 */
export function planBeforeProbe(input: {
  relayUrl: string;
  code: string;
  memo?: ProbeMemo | null;
}): BeforeProbe {
  const relayUrl = relayKey(input.relayUrl);
  const code = input.code ?? '';
  const memo = usableMemo(input.memo, relayUrl, code);
  if (memo) return { kind: 'reuse', memo };
  return { kind: 'probe', dial: { mode: 'relay', relayUrl, code } };
}

/**
 * The dial that actually connects, taken from the confirm card.
 *
 * `afterConfirm` is not a flag to branch on — it is the one thing that must
 * stay true: this dial only ever runs once the user has accepted the card
 * that names the machine and its workspace (ADR-0002 §4 — a code is full
 * access). Nothing here can preempt that step, for any kind of code.
 *
 * `recordsPairing` says the caller owes the address book a write: the relay
 * mints a `client_token` only on a route that presented a **code**, so a token
 * dial hands the store nothing to remember (`StoreProvider.syncPairing` records
 * a row only for a token its own dial received). Without that write the machine
 * would vanish from the address book after a typed connect — and for a
 * `single_use` code, which cannot be typed twice, that row is the only way back.
 */
export function planConnect(input: {
  relayUrl: string;
  code: string;
  clientToken?: string | null;
}): { dial: RelayDial; afterConfirm: true; recordsPairing: boolean } {
  const relayUrl = relayKey(input.relayUrl);
  const code = input.code ?? '';
  const token = (input.clientToken ?? '').trim();
  const dial: RelayDial = { mode: 'relay', relayUrl, code };
  if (token) dial.clientToken = token;
  return { dial, afterConfirm: true, recordsPairing: token !== '' };
}

/**
 * How many of these dials **present the pairing code**.
 *
 * This is the number that matters: each one can spend a `single_use` code
 * (`consume_code`), so the whole entry must stay at one. Before T940 the probe
 * and the confirm dial both carried the code — two.
 */
export function codeDials(dials: ReadonlyArray<RelayDial>): number {
  return dials.filter((dial) => !(dial.clientToken ?? '').trim()).length;
}

/** How many dials present the §22 token instead (the ones that spend nothing). */
export function tokenDials(dials: ReadonlyArray<RelayDial>): number {
  return dials.filter((dial) => (dial.clientToken ?? '').trim() !== '').length;
}
