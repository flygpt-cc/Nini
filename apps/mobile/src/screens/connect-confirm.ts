/**
 * "Which machine does this code open?" — the confirm step before connecting.
 *
 * A pairing code is not a matching token, it is **full access to that
 * workspace**: `docs/adr/0002-relay-security.md` §4 — "Whoever holds a valid
 * pairing code (or a `client_token`) can attach as a client". The old form
 * connected on submit without ever naming the machine, so the one moment where
 * a user could notice they pasted the wrong code did not exist.
 *
 * The machine identity only exists on the far side of the bridge (`/api/info`
 * → `relay.machine_id`); the relay has no "who is this code for" endpoint.
 * So the confirm step needs one cheap probe connection, kept here as a pure
 * module so the field-extraction rules and the copy rules are pinned by the
 * node tests (`scripts/connect-confirm.test.mjs`) without a renderer.
 *
 * The probe spends one use of a `single_use` code, but the real dial does not
 * present it again. `POST /api/relay/pair` mints multi-use codes by default
 * (`apps/nini-service/nini_service/routes.py`, `PairIn.single_use = False` —
 * "one code onboards CLI + web + mobile") and the legacy v1.2 `/v1/pairing`
 * path (and A's QR card) mints `single_use=True`. On the same route that
 * consumes a one-use code the relay also mints the §22 `client_token`
 * (`route.client_token`, T940); the real connection dials with `?ct=<token>`
 * instead of the code, so the code is presented exactly once and the connect
 * step succeeds. A relay old enough to mint no token leaves the dial falling
 * back to the code (which for `single_use` is already spent).
 * `ConnectScreen` keeps `mobile.confirm.codeBurned` for a refused credential
 * on the confirm dial (dead token / expired code), not for the normal
 * one-use path.
 */

/** What the confirm step knows about the far side. */
export interface Peer {
  /** `/api/info` `name` — human label ("nini-service" when never renamed). */
  name: string;
  /** `relay.machine_id` — immutable identity, the address-book key. */
  machineId: string;
  /** `/api/info` `workspace` — the directory this code actually opens. */
  workspace: string;
  /** `/api/info` `version` — for the "old daemon" hint. */
  version: string;
}

/**
 * Why a probe could not produce a confirmable peer. Exactly the problems the
 * screen has distinct copy for — the relay rejects an unknown and an expired
 * code identically, so there is no `expired`.
 */
export type PeerProblem = 'bad-code' | 'relay-offline' | 'no-identity' | 'unknown';

const EMPTY_PEER: Peer = { name: '', machineId: '', workspace: '', version: '' };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Read a `Peer` out of an `/api/info` payload.
 *
 * Returns `null` without a `relay.machine_id`: an older daemon cannot be
 * addressed in the address book either (`pairings/store.ts` discards records
 * without one), and keying by the relay host is the bug that merged unrelated
 * machines. `name` falls back to the machine id, `workspace` stays empty
 * rather than inventing a path.
 */
export function peerFromInfo(info: unknown): Peer | null {
  const root = asRecord(info);
  const relay = asRecord(root.relay);
  const machineId = text(relay.machine_id);
  if (!machineId) return null;
  const name = text(root.name);
  return {
    ...EMPTY_PEER,
    name: name || machineId,
    machineId,
    workspace: text(root.workspace),
    version: text(root.version),
  };
}

/**
 * Classify a probe failure into copy the confirm screen can show.
 *
 * `400`/`401`/`403` are the wrong-or-expired-code family: the relay rejects an
 * unknown code the same way it rejects an expired one, and telling the user
 * "expired" when it is merely mistyped (or the other way round) is a lie either
 * way — both cases have the same fix, so they share one message.
 */
export function peerProblemFromError(error: unknown): PeerProblem {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const status = /\((\d{3})\)|\b(400|401|403|404|502|503)\b/.exec(message);
  const code = status ? Number(status[1] ?? status[2]) : 0;
  if (code === 400 || code === 401 || code === 403 || code === 404) return 'bad-code';
  if (code === 502 || code === 503) return 'relay-offline';
  if (/relay_offline|relay is off|ECONNREFUSED|socket hang up|network/i.test(message)) {
    return 'relay-offline';
  }
  return 'unknown';
}

/**
 * The line the user reads first: the machine's name.
 *
 * Never empty — a `null` peer means the caller should not be on this screen, so
 * the fallback only keeps the render total.
 */
export function peerHeading(peer: Peer | null): string {
  const name = text(peer?.name);
  if (name) return name;
  const id = text(peer?.machineId);
  return id || '';
}

/**
 * Second line: what the code opens. `workspace` is the concrete answer to
 * "which folder am I about to hand over", so it is shown verbatim (monospace,
 * tail-truncated by the view), never prettified into a basename — two projects
 * with the same folder name are exactly the confusion this step exists for.
 */
export function peerScope(peer: Peer | null): string {
  return text(peer?.workspace) || text(peer?.machineId);
}

/**
 * True when this machine is already in the address book, keyed the same way the
 * store keys it (`machineId` + relay). Used to soften the copy from "you are
 * about to grant access" to "reconnecting to a machine you already trust", and
 * to prefill the display name the user chose.
 */
export function isKnownMachine(
  peer: Peer | null,
  known: ReadonlyArray<{ machineId: string }>,
): boolean {
  const id = text(peer?.machineId);
  if (!id) return false;
  return known.some((row) => text(row.machineId) === id);
}

/**
 * The display name to offer when saving the row: the user's own label for an
 * already-known machine, otherwise the daemon's name. Never the relay host.
 */
export function peerDisplayName(peer: Peer, savedName?: string | null): string {
  const saved = text(savedName);
  if (saved) return saved;
  return peerHeading(peer);
}
