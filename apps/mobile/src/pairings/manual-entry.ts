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
 * T953: the *shape* of that write is decided by `planAddressBookWrite` below —
 * read it there, not here.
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
 * T953 — what a successful connect owes the address book.
 *
 * The screen used to decide this with `plan.recordsPairing && memoToken`, i.e.
 * a second copy of "did this dial carry a token?". That rule lived only inside
 * a React component, so no node test could reach it, and `planConnect` changing
 * its mind later would leave the machine out of the book with nothing failing.
 * The dial is the only source of truth, so the decision reads the dial:
 *
 *   - **token dial** (`ct=`): the relay mints nothing on this route (it only
 *     mints on a *code* route), so `StoreProvider.syncPairing` — which records
 *     a row only for a token its own dial received — sees `issuedToken = null`
 *     and merely `touch`es. The caller must therefore write the row itself,
 *     with the token the *probe* was given. Missing that write used to be
 *     unrecoverable for a `single_use` code: the code is spent, so re-pairing
 *     is the only other way in.
 *   - **code dial** (`h=`): this dial gets a fresh `client_token` from the
 *     route, so `syncPairing` records the row on its own — the caller must not
 *     write a second, possibly different, token.
 *
 * `machineId` is the only key worth writing (`pairings/store.ts` rejects a row
 * without one), so an empty identity is reported instead of silently skipped:
 * the caller owes the user a line they can act on, because "connected now" and
 * "gone tomorrow" is the worst outcome this module knows about.
 *
 * T963: what the relay did on this dial is an **observed fact** now — the
 * `issuedToken` returned by `connect()`. A code dial with no minted token is
 * the explicit `none` branch ("no row, code not spent"), not a silent `store`.
 */
export type AddressBookWrite =
  | {
      kind: 'remember';
      /** The row to write; shaped like `PairingStore.remember` input. */
      pairingId: string | null;
      machineId: string;
      machine: string;
      relayUrl: string;
      code: string;
      clientToken: string;
      reason: 'token-dial';
    }
  /**
   * T963 — a code dial whose route **did** carry a freshly minted token (the
   * observed `issuedToken` from `connect()`, not an assumption about the relay).
   * The store's own `syncPairing` records the row with that token.
   */
  | { kind: 'store'; reason: 'code-dial'; issuedToken: string }
  /** Connected, but no row can be written: the user must be told. */
  | { kind: 'unavailable'; reason: 'missing-machine-id' }
  /**
   * T963 — a code dial whose relay minted **no** token (§22-less relay). There
   * is nothing to record (a row needs a token), and the code was not consumed
   * as a one-use credential: re-typing it is the reconnect path.
   */
  | { kind: 'none'; reason: 'no-token-minted' };

export function planAddressBookWrite(input: {
  dial: RelayDial;
  /** `relay.machine_id` from the confirm card (`peerFromInfo`). */
  machineId: string;
  /** Rename-safe target when the user tapped "pair again with a new code". */
  pairingId?: string | null;
  /**
   * T963 — the fact `connect()` returned for **this** dial: the relay's
   * `client_token` if its route minted one, else `null`. On a code dial the
   * relay is the only place that knows; a client may not infer it.
   */
  issuedToken?: string | null;
}): AddressBookWrite {
  const token = (input.dial.clientToken ?? '').trim();
  // A token dial (`?ct=`): the relay mints nothing on this route, so the caller
  // owes the row, with the token the dial carried.
  if (!token) {
    const minted = (input.issuedToken ?? '').trim();
    if (!minted) return { kind: 'none', reason: 'no-token-minted' };
    return { kind: 'store', reason: 'code-dial', issuedToken: minted };
  }
  const machineId = (input.machineId ?? '').trim();
  if (!machineId) return { kind: 'unavailable', reason: 'missing-machine-id' };
  return {
    kind: 'remember',
    pairingId: input.pairingId ?? null,
    machineId,
    machine: machineId,
    relayUrl: input.dial.relayUrl,
    // The **typed** code, spent or not: §17 derives the E2E key from it on
    // every handshake, so a row without it cannot decrypt even though its
    // token still authenticates (`connectSaved` refuses such a row for exactly
    // that reason). It is never *presented* again — see `planSavedReconnect`.
    code: input.dial.code,
    clientToken: token,
    reason: 'token-dial',
  };
}

/** What tapping a saved row dials — or why it cannot. */
export type SavedReconnect =
  | { kind: 'dial'; dial: RelayDial }
  /** No code: the token routes, but §17 cannot seal. Ask for a fresh code. */
  | { kind: 'blocked'; reason: 'missing-code' }
  /**
   * T961 — the relay already refused this row's token. Dialling it again is a
   * guaranteed `invalid token`, so the row is a "get a new code" affordance
   * instead of a reconnect.
   */
  | { kind: 'blocked'; reason: 'revoked' };

/**
 * T953 — the reconnect dial for an address-book row.
 *
 * A single-use code is stored *after* the relay spent it. That is safe because
 * the two credentials answer different questions and `relayClientUrl`
 * (`packages/nini-sdk-ts/src/relay-transport.ts` — "A token always wins over a
 * code", covered by the SDK test `§16/§22: codes are canonicalised`) builds
 * `?ct=<token>` and **drops the code** from the URL whenever a token exists.
 * The relay never sees the spent code, so it cannot refuse it:
 * `nini_relay/app.py` resolves `?ct=` against the token table and does not
 * touch the code registry at all.
 *
 * The code still has to be on the dial object: §17's KDF uses it on every
 * handshake (`relay-transport.ts` `new E2ESession(this.code)`), and the daemon
 * keeps the digest of every code it ever minted for this machine
 * (`nini-service/nini_service/relay.py::remember_code`), so a `?ct=` reconnect
 * derives the same key after a restart.
 *
 * That is why the token path writes `code: <typed>` rather than `code: null`:
 * nulling it would turn a working row into `blocked: missing-code` below.
 */
export function planSavedReconnect(input: {
  relayUrl: string;
  code: string;
  clientToken?: string | null;
  /**
   * `Pairing.tokenRevokedAt`, passed as the raw stamp rather than a boolean so
   * a caller cannot forget a second flag. Mirror of `store.isPairingRevoked`
   * (this module deliberately imports nothing).
   */
  tokenRevokedAt?: string;
}): SavedReconnect {
  // T961 — the refusal is final for this token: check it before the code, so a
  // revoked row is never dialled (the code alone would spend a dead code and
  // fail as `invalid_code` instead of explaining what happened).
  if (typeof input.tokenRevokedAt === 'string' && input.tokenRevokedAt.trim()) {
    return { kind: 'blocked', reason: 'revoked' };
  }
  const code = (input.code ?? '').trim();
  if (!code) return { kind: 'blocked', reason: 'missing-code' };
  const relayUrl = relayKey(input.relayUrl);
  const token = (input.clientToken ?? '').trim();
  const dial: RelayDial = { mode: 'relay', relayUrl, code };
  if (token) dial.clientToken = token;
  return { kind: 'dial', dial };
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

/**
 * T962 — what to do when the **confirm dial** fails after the probe spent the
 * code.
 *
 * `T953`'s self-report: the probe spent a `single_use` code, then a network
 * blip on the confirm dial cleared the memo and the card, so the user had to
 * ask the computer for a new code even though the probe's §22 `client_token`
 * was still perfectly valid. The token — not the code — is what the confirm
 * dial presents (`planConnect`), so retrying that same dial costs nothing:
 *
 *   - **`bad-code`** (the relay refused the credential: 400/401/403/404) is the
 *     only final failure. Drop the memo and the card and show the actionable
 *     `codeBurned` copy — asking the user to mint a fresh code on the machine.
 *     No retry loop: without a memo the next submit probes again, and the copy
 *     itself tells them the old code is spent.
 *   - **anything else** (`relay-offline`, `unknown`, a transport error) is a
 *     transient failure. Keep both the memo and the confirm card, and let the
 *     same "连接" button retry the **same token dial** (`retryWith: 'token'`).
 *     A dial that never had a token (an old relay that minted none) retries
 *     with the code, because that is the only credential it has.
 *
 * The proof that a retry cannot spend a one-use code twice lives in
 * `scripts/pairing-scan.test.mjs`: `codeDials([probe, retry…]) === 1`.
 */
export type ConfirmProblem = 'bad-code' | 'relay-offline' | 'no-identity' | 'unknown';

export type ConfirmFailurePlan =
  | {
      kind: 'new-code';
      dropMemo: true;
      keepCard: false;
      copyKey: 'mobile.confirm.codeBurned';
      retryWith: null;
    }
  | {
      kind: 'retry';
      dropMemo: false;
      keepCard: true;
      copyKey: 'mobile.confirm.retryable';
      retryWith: 'token' | 'code';
    };

export function planConfirmFailure(input: {
  problem: ConfirmProblem;
  dial: RelayDial;
}): ConfirmFailurePlan {
  if (input.problem === 'bad-code') {
    return {
      kind: 'new-code',
      dropMemo: true,
      keepCard: false,
      copyKey: 'mobile.confirm.codeBurned',
      retryWith: null,
    };
  }
  const hasToken = (input.dial.clientToken ?? '').trim() !== '';
  return {
    kind: 'retry',
    dropMemo: false,
    keepCard: true,
    copyKey: 'mobile.confirm.retryable',
    retryWith: hasToken ? 'token' : 'code',
  };
}
