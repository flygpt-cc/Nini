/**
 * T800 — the host-side pairing console, pure and dependency-free.
 *
 * Two different things used to hide behind the word 「配对」 in this console:
 *
 *   1. the **client address book** — machines *this* window has paired to
 *      (`MachineSwitcher` / `RemoteSheet`, T688). It is now labelled
 *      「远程机器」 and stays exactly as it was;
 *   2. the **guest roster** — codes *this* machine hands out, and who is
 *      currently connected to it (contract §49). That is this module.
 *
 * The card's rules, encoded here so the screen cannot re-derive them:
 *
 *   - **Capability gate (§49.5)** — `relay.pairings` in `/api/info.capabilities`
 *     **and** `actor_role ∈ {host, admin}`. An old daemon has no bit and gets
 *     **no block at all** (its `pair`/`rotate-key` never had the admin gate).
 *   - **No digest, ever** — a pairing code is 50 bits (`AB12C-DE34F`), so its
 *     sha256 is a reversible encoding, i.e. a password (§44.3 / T866). The
 *     parsers here **whitelist** fields: even if a peer sends `id`, `code_id`
 *     or `code_sha256`, they never reach screen state. `POST /api/relay/pair`
 *     is the only response that carries the plaintext, and the parse keeps
 *     **only** `code` and `expiresAt` from it.
 *   - **Length is not assumed** — the daemon mints 10 Crockford Base32 chars
 *     (`XXXXX-XXXXX`), the legacy relay can mint 6 digits, and the roster may
 *     hold codes that never expire (`expires_at: null`). Display follows the
 *     value: `formatPairingCode` groups 5+5 only when it really is ten.
 *   - **Revocation semantics (T875)** — revoking writes `revoked_at`: an
 *     already-open channel keeps working, but the next handshake (including a
 *     `?ct=` reconnect after a drop) is refused. The copy in `i18n.ts` says
 *     exactly that; this module only decides *which* copy.
 *
 * Dependency-free (no React, no storage, no clock) so `scripts/pairing-admin.test.mjs`
 * can compile it with `tsc` and drive plain objects.
 */

/** `/api/info.capabilities` bit that says the §49 routes exist and are gated. */
export const RELAY_PAIRINGS_CAPABILITY = 'relay.pairings';

export type ActorRole = 'host' | 'admin' | 'member';

/** A role string from `/api/info.actor_role`, or `null` when absent/unknown. */
export function normalizeActorRole(value: unknown): ActorRole | null {
  return value === 'host' || value === 'admin' || value === 'member' ? value : null;
}

/**
 * §49.5: render the pairing block only when both halves hold.
 *
 * `capabilities` come from `/api/info` (the same list for every caller), so it
 * answers "does this daemon have the routes"; `actorRole` answers "may this
 * caller use them". A `member` sees no block — not a disabled button, not an
 * empty list.
 */
export function canManagePairings(
  capabilities: readonly string[] | null | undefined,
  actorRole: unknown,
): boolean {
  if (!Array.isArray(capabilities) || !capabilities.includes(RELAY_PAIRINGS_CAPABILITY)) {
    return false;
  }
  const role = normalizeActorRole(actorRole);
  return role === 'host' || role === 'admin';
}

/** One roster row, named by `pairing_id` only (§49.2 — no digest alias). */
export interface PairingCodeRow {
  /** The stable uuid every later action (`DELETE`) addresses. */
  pairingId: string;
  /** Host-typed name; empty when the host never named it. */
  label: string;
  createdAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  userId: string | null;
  userName: string | null;
}

export interface PairingRoster {
  enabled: boolean;
  connected: boolean;
  relayUrl: string | null;
  machineId: string | null;
  /** Currently open channels (`paired_clients`). */
  pairedClients: number;
  rows: PairingCodeRow[];
  /**
   * `capability.device_names === false` (§49.3.4): this machine never learns
   * which device a code was used by, so the UI must not invent a name.
   */
  deviceNames: false;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function bool(value: unknown): boolean {
  return value === true;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** `uuid4().hex` — the only shape `DELETE` accepts (§49.2). */
const PAIRING_ID_PATTERN = /^[0-9a-f]{32}$/;

export function isPairingId(value: unknown): value is string {
  return typeof value === 'string' && PAIRING_ID_PATTERN.test(value);
}

function parseRow(value: unknown): PairingCodeRow | null {
  const row = record(value);
  if (!row) return null;
  const pairingId = row.pairing_id;
  // A row addressed by anything else cannot be revoked, so it is dropped
  // instead of rendered with a dead button. This is also the guard that keeps
  // a digest (if one ever appeared) out of the list.
  if (!isPairingId(pairingId)) return null;
  return {
    pairingId,
    label: text(row.label) ?? '',
    createdAt: text(row.created_at),
    expiresAt: text(row.expires_at),
    revokedAt: text(row.revoked_at),
    userId: text(row.user_id),
    userName: text(row.user_name),
  };
}

/** `GET /api/relay/pairings` (§49.2). A relay that is off still answers 200. */
export function parseRoster(value: unknown): PairingRoster {
  const body = record(value);
  const rows = Array.isArray(body?.pairings) ? (body?.pairings as unknown[]) : [];
  return {
    enabled: bool(body?.enabled),
    connected: bool(body?.connected),
    relayUrl: text(body?.relay_url),
    machineId: text(body?.machine_id),
    pairedClients: num(body?.paired_clients),
    rows: rows.map(parseRow).filter((row): row is PairingCodeRow => row !== null),
    deviceNames: false,
  };
}

/**
 * T910 — bounded re-poll while the relay is disconnected.
 *
 * When `connected === false` the page silently re-reads the roster at most
 * `PAIRING_RETRY_LIMIT` times (3 × 5 s), then stops and leaves the manual
 * 「刷新」 button. Never an unbounded poll; a connected relay or a disabled
 * relay does not schedule anything. Returns ms until the next read, or `null`.
 */
export const PAIRING_RETRY_LIMIT = 3;
export const PAIRING_RETRY_DELAY_MS = 5000;
export function pairingPollDelay(
  roster: PairingRoster | null,
  retries: number,
): number | null {
  if (!roster || !roster.enabled || roster.connected) return null;
  if (!Number.isFinite(retries) || retries >= PAIRING_RETRY_LIMIT) return null;
  return PAIRING_RETRY_DELAY_MS;
}

/**
 * The one-time payload of `POST /api/relay/pair` (§49.1).
 *
 * The peer's response also carries the code's **digest** (`id`, by contract,
 * because the plaintext is right next to it). This type has no field for it on
 * purpose: the parser whitelists `code` + `expires_at` and everything else —
 * `id`, `code_id`, `code_sha256`, a future alias — is dropped before it can
 * reach state, a log line or storage.
 */
export interface GeneratedPairingCode {
  /** Plaintext, shown once. 10 Crockford chars (legacy: 6 digits). */
  code: string;
  /** `null` = the daemon reports no expiry. */
  expiresAt: string | null;
}

export function parseGeneratedCode(value: unknown): GeneratedPairingCode | null {
  const body = record(value);
  const code = text(body?.code);
  if (!body || !code) return null;
  return { code, expiresAt: text(body?.expires_at) };
}

/**
 * `POST /api/relay/pairings/revoke-all` → `{revoked: n, pairings: [...]}`.
 *
 * T1015 — parse only the count the App also shows (`已撤销 n 张码`); the
 * response's `pairings` rows are re-read through `GET /api/relay/pairings`
 * instead of being trusted from this ack. A missing/malformed count is 0.
 */
export function parseRevokedCount(value: unknown): number {
  const body = record(value);
  return num(body?.revoked);
}

/**
 * The TTL choices the card asks for. `null` means "no `ttl` in the request":
 * the relay applies its own **default** (300 s) capped by its ceiling (3600 s)
 * — not “forever” (T1014). The local roster does not record the relay's expiry
 * (`PairingStore` ttl=None), so the copy qualifies every local stamp as
 * “本机记录，实际由中继决定” instead of promising a lifetime.
 */
export type PairingTtl = '10m' | '1h' | 'forever';

export const PAIRING_TTL_CHOICES: readonly {
  key: PairingTtl;
  /** Seconds sent as `ttl`, or `null` to omit the field. */
  seconds: number | null;
  labelKey: string;
}[] = [
  { key: '10m', seconds: 600, labelKey: 'settings.pairing.ttl.10m' },
  { key: '1h', seconds: 3600, labelKey: 'settings.pairing.ttl.1h' },
  { key: 'forever', seconds: null, labelKey: 'settings.pairing.ttl.forever' },
];

/**
 * `POST /api/relay/pair` body: `{ttl?, single_use}` and nothing else — plus
 * `host: true` when the local machine owner asks for a host-level code (T1331).
 *
 * T1331: the settings console used to always send the member body, so a code
 * minted from 「生成配对码」 produced a `role="member"` guest whose effective
 * policy has no `projects.select` (T818 hides the project filter / list for
 * phone guests) — 「连接看不到项目列表」. A host-level code (`role="host"`,
 * T1303) carries `projects.list` + `projects.select`, and the daemon only
 * accepts `host: true` from the real local host: a host-level guest answers
 * `actor_role: "admin"` and is refused with 403 `guest_forbidden`. That is why
 * `host` is an explicit third argument and must never be derived from
 * `effective.source`; the default (`false`) is byte-identical to the old body.
 */
export function pairingRequestBody(
  ttl: PairingTtl,
  singleUse: boolean,
  host = false,
): { ttl?: number; single_use: boolean; host?: true } {
  const choice = PAIRING_TTL_CHOICES.find((item) => item.key === ttl);
  const seconds = choice?.seconds ?? null;
  const body =
    seconds === null ? { single_use: singleUse } : { ttl: seconds, single_use: singleUse };
  return host ? { ...body, host: true } : body;
}

/** Crockford Base32 minus the letters never emitted (I, L, O, U). */
const CROCKFORD_10 = /^[0-9A-HJKMNP-TV-Z]{10}$/;
/** The v1.2 relay's own shape (6 digits) — accepted, never assumed. */
const LEGACY_6 = /^[0-9]{6}$/;

/**
 * `I`/`L` → `1`, `O` → `0`, dashes and whitespace dropped, uppercase.
 *
 * A verbatim mirror of `nini_relay.pairing.normalize_pairing_code` and the
 * App's `pairings/link.ts` (the three cannot import each other).
 */
export function canonicalPairingCode(value: string): string {
  return value
    .replace(/[\s-]+/g, '')
    .toUpperCase()
    .replace(/I/g, '1')
    .replace(/L/g, '1')
    .replace(/O/g, '0');
}

/**
 * `XXXXX-XXXXX` for humans **when the value is really ten Crockford chars**;
 * anything else (the legacy 6-digit code, a future length) is shown verbatim.
 * Never pads, never truncates, never hardcodes a length into the value.
 */
export function formatPairingCode(value: string): string {
  const canonical = canonicalPairingCode(value);
  if (CROCKFORD_10.test(canonical)) return `${canonical.slice(0, 5)}-${canonical.slice(5)}`;
  return canonical;
}

/** True for the canonical 10-char code **or** the legacy 6-digit one. */
export function isPairingCode(value: string): boolean {
  const canonical = canonicalPairingCode(value);
  return CROCKFORD_10.test(canonical) || LEGACY_6.test(canonical);
}

/** `YYYY-MM-DD HH:mm` in the viewer's timezone; unparseable values verbatim. */
export function formatStamp(value: string | null): string | null {
  if (!value) return null;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}`
  );
}

/** Which of the three (§49.5 / §49.2) states the block is in. */
export type PairingAdminMode = 'hidden' | 'loading' | 'disabled' | 'ready';

export function pairingAdminMode(
  visible: boolean,
  roster: PairingRoster | null,
): PairingAdminMode {
  if (!visible) return 'hidden';
  if (!roster) return 'loading';
  return roster.enabled ? 'ready' : 'disabled';
}

export type PairingFailureKind =
  | 'admin_required'
  | 'host_only_approval'
  | 'store_busy'
  | 'name_taken'
  | 'code_taken'
  | 'relay_offline'
  | 'relay_error'
  | 'conflict'
  | 'network'
  | 'unknown';

/** One user-facing line per kind; the component renders `t(key)`. */
export const PAIRING_FAILURE_COPY: Record<PairingFailureKind, string> = {
  admin_required: 'settings.pairing.needAdmin',
  host_only_approval: 'settings.pairing.hostOnlyApproval',
  store_busy: 'settings.pairing.storeBusy',
  name_taken: 'settings.pairing.nameTaken',
  code_taken: 'settings.pairing.codeTaken',
  relay_offline: 'settings.pairing.relayOffline',
  relay_error: 'settings.pairing.relayError',
  conflict: 'settings.pairing.conflict',
  network: 'settings.pairing.network',
  unknown: 'settings.pairing.unknown',
};

/**
 * Classify a transport failure (§49.4 / §19).
 *
 * `admin_required` is the fallback for a demotion that landed after the block
 * was painted (the gate is re-read on every call, so the next call is 403).
 */
export function pairingFailureKind(error: unknown): PairingFailureKind {
  const recordError = record(error);
  const status = typeof recordError?.status === 'number' ? recordError.status : null;
  const code = text(recordError?.code) ?? '';
  // T1226: a known code wins over the bare status. `503 store_busy` is the
  // local store being busy (nothing was written), not 「中继离线」; the two
  // 409s name which object is already taken.
  if (code === 'host_only_approval') return 'host_only_approval';
  if (code === 'store_busy') return 'store_busy';
  if (code === 'name_taken') return 'name_taken';
  if (code === 'code_taken') return 'code_taken';
  if (status === 403 || code === 'admin_required') return 'admin_required';
  if (status === 503 || code === 'relay_offline') return 'relay_offline';
  if (status === 502 || code === 'relay_error') return 'relay_error';
  if (status === 409 || code === 'conflict') return 'conflict';
  if (
    status === 0 ||
    code === 'network_error' ||
    code === 'rpc_offline' ||
    code === 'rpc_disconnected' ||
    code === 'rpc_timeout'
  ) {
    return 'network';
  }
  return 'unknown';
}
