/**
 * Host-side pairing console (contract §49) — pure, unit-tested.
 *
 * The other files in this directory are the **client address book** (machines a
 * phone has paired *to*). This one is the mirror image: the **codes this
 * machine hands out** and the roster that names them.
 *
 * Three rules from §49 are encoded here so the screen cannot re-derive them:
 *
 *   1. **Entry visibility (§49.5)** — the daemon must advertise
 *      `relay.pairings` **and** the caller must be `host` / `admin`. A `member`
 *      gets no tab at all (not a disabled button, not an empty list).
 *   2. **One addressing key** — a roster row is named by `pairing_id`, the
 *      stable uuid the `DELETE` / `PATCH` paths carry. The pair response also
 *      carries a digest of the code (base64url sha256); it is **never read
 *      here**, never a row key and never a state field (T866 removed it from
 *      the roster for exactly that reason — a 50-bit code's digest is a
 *      reversible encoding, i.e. a login).
 *   3. **A code is a full-access credential** — §49.1: it is the only place
 *      the plaintext appears, so this parser hands it back once and the screen
 *      shows it once; nothing persists it.
 *
 * Dependency-free (no React, no storage) so `scripts/pairing-admin.test.mjs`
 * can compile it with `tsc` and drive plain objects.
 */

/** `/api/info.capabilities` bit that says the §49 routes exist and are gated. */
export const RELAY_PAIRINGS_CAPABILITY = 'relay.pairings';

/** The settings tab this module gates. */
export const PAIRING_TAB_KEY = 'pairing';

/** T1301: sections that need super-admin rights (host or admin guest). */
export const SUPER_ADMIN_TAB_KEYS = ['import', 'identity'] as const;

export type ActorRole = 'host' | 'admin' | 'member';

/** A role string from `/api/info.actor_role`, or `null` when it is absent. */
export function normalizeActorRole(value: unknown): ActorRole | null {
  return value === 'host' || value === 'admin' || value === 'member' ? value : null;
}

/**
 * T1301 — super admin = the machine owner (`host`) or an `admin` guest. A
 * missing `actor_role` (old daemon / not answered yet) fails closed, matching
 * `canManagePairings`; the server answers `403 admin_required` for a member.
 */
export function isSuperAdminRole(actorRole: unknown): boolean {
  const role = normalizeActorRole(actorRole);
  return role === 'host' || role === 'admin';
}

/**
 * §49.5: render the pairing entry only when both halves hold.
 *
 * `capabilities` is the daemon's function bits (a `member` receives the same
 * list), so it answers "does this daemon have the routes"; `actorRole` answers
 * "may this caller use them". An old daemon (no bit) hides the entry: it would
 * answer 404/405 and its `rotate-key` never had the admin gate.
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

export interface SettingsTabAccess {
  canManagePairings: boolean;
  superAdmin: boolean;
}

/**
 * The tab strip minus tabs this caller may not see: `pairing` needs
 * `relay.pairings` + host/admin (T801), and `import` / `identity` need
 * super-admin rights (T1301). Hidden means the key disappears — never a
 * disabled chip.
 *
 * Kept generic so the screen passes its own literal list (its labels stay
 * where the other settings tests look for them) and a test can prove with a
 * fake list that the key disappears rather than turning into a disabled chip.
 */
export function visibleSettingsTabs<T extends { key: string }>(
  tabs: readonly T[],
  access: SettingsTabAccess,
): readonly T[] {
  const hidden = new Set<string>();
  if (!access.canManagePairings) hidden.add(PAIRING_TAB_KEY);
  if (!access.superAdmin) {
    for (const key of SUPER_ADMIN_TAB_KEYS) hidden.add(key);
  }
  if (hidden.size === 0) return tabs;
  return tabs.filter((tab) => !hidden.has(tab.key));
}

/** `uuid4().hex` — the only shape `DELETE` / `PATCH` accept (§49.2). */
const PAIRING_ID_PATTERN = /^[0-9a-f]{32}$/;

export function isPairingId(value: unknown): value is string {
  return typeof value === 'string' && PAIRING_ID_PATTERN.test(value);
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

/** One roster row, named by `pairing_id` only (§49.2). */
export interface PairingCodeRow {
  /** The stable uuid every later action addresses. */
  pairingId: string;
  /** Host-typed name; the server defaults to 「访客」. */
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
  pairedClients: number;
  rows: PairingCodeRow[];
  /**
   * `capability.device_names === false` (§49.3.4): this machine never learns
   * which device used a code, so the UI must not invent a device name.
   */
  deviceNames: false;
}

function parseRow(value: unknown): PairingCodeRow | null {
  const row = record(value);
  if (!row) return null;
  const pairingId = row.pairing_id;
  // A row addressed by anything else cannot be revoked or renamed, so it is
  // dropped rather than rendered with a dead button. This is also the guard
  // that keeps a digest (if one ever appeared) out of the list.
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
 * T910 — live-code count from the same `GET /api/relay/pairings` response.
 *
 * The old page fired a second `GET /api/relay/status` only for this count.
 * The roster already carries every code with `expires_at` / `revoked_at`, so
 * "live" (unrevoked, unexpired) is derived here from the one response. A
 * missing record is 0, never `undefined` or a throw.
 */
export function liveCodeCount(
  roster: PairingRoster | null | undefined,
  now: number = Date.now(),
): number {
  if (!roster) return 0;
  let count = 0;
  for (const row of roster.rows) {
    if (row.revokedAt) continue;
    if (row.expiresAt) {
      const at = Date.parse(row.expiresAt);
      if (!Number.isNaN(at) && at <= now) continue;
    }
    count += 1;
  }
  return count;
}

/**
 * T910 — bounded re-poll while the relay is disconnected.
 *
 * When `connected === false` the page silently re-reads the roster at most
 * `PAIRING_RETRY_LIMIT` times (3 × 5 s), then stops and leaves the manual
 * 「刷新」 button. Never an unbounded poll; a connected relay or a disabled
 * relay does not schedule anything. Returns ms until the next read, or `null`.
 * Same rule as the web console (`pairingPollDelay`).
 */
export const PAIRING_RETRY_LIMIT = 3;
export const PAIRING_RETRY_DELAY_MS = 5000;
export function pairingPollDelay(
  roster: PairingRoster | null | undefined,
  retries: number,
): number | null {
  if (!roster || !roster.enabled || roster.connected) return null;
  if (!Number.isFinite(retries) || retries >= PAIRING_RETRY_LIMIT) return null;
  return PAIRING_RETRY_DELAY_MS;
}

/**
 * The one-time payload of `POST /api/relay/pair` (§49.1).
 *
 * The response also carries a digest of the code; it has no field here on
 * purpose. Callers keep this object in screen state only — showing the
 * plaintext once — and never persist it.
 */
export interface PairingCode {
  code: string;
  createdAt: string | null;
  expiresAt: string | null;
  relayUrl: string | null;
  machineId: string | null;
  singleUse: boolean;
}

export function parsePairCode(value: unknown): PairingCode | null {
  const body = record(value);
  const code = text(body?.code);
  if (!body || !code) return null;
  return {
    code,
    createdAt: text(body.created_at),
    expiresAt: text(body.expires_at),
    relayUrl: text(body.relay_url),
    machineId: text(body.machine_id),
    singleUse: bool(body.single_use),
  };
}

/** `POST /api/relay/rotate-key` → `{machine_key, rotated_at}` (§19). */
export interface RotateResult {
  rotatedAt: string | null;
}

/**
 * Read only the rotation timestamp. The response also carries the **new
 * machine key**; this parser deliberately does not return it (no screen, log
 * or storage ever sees it).
 */
export function parseRotateResult(value: unknown): RotateResult {
  const body = record(value);
  return { rotatedAt: text(body?.rotated_at) };
}

/** `POST /api/relay/pairings/revoke-all` → `{revoked: n, pairings: [...]}`. */
export function parseRevokedCount(value: unknown): number {
  const body = record(value);
  return num(body?.revoked);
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

/** One user-facing line per kind; the screen renders `t(key)` (T801). */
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
 * Classify a transport failure for the copy layer.
 *
 * - `admin_required` — 403 from `_require_pairing_admin` (§49.4). The normal
 *   path hides the tab, so this is the fallback for a role that changed after
 *   the page opened (a demotion takes effect on the next call).
 * - `relay_offline` / `relay_error` — 503 / 502 from `relay.py`.
 * - `conflict` — any 409 (e.g. the roster moved under us).
 * - `network` — status `0` / rpc drop: the app never reached the machine.
 */
/**
 * T909 — a pairing call answered `403 admin_required` while the page still
 * shows the role it read at connect time (`actor_role` is a snapshot).
 * The server is authoritative: ask the caller to re-read `/api/info` right now
 * and return `true`; any other failure returns `false` (no extra request).
 * Used by SettingsScreen's request wrapper so *every* pairing call (GET list,
 * POST pair, DELETE/PATCH/rotate) triggers the same refresh. Deliberately no
 * timer/polling.
 */
export function refreshActorRoleOnForbidden(error: unknown, refresh: () => void): boolean {
  if (pairingFailure(error) !== 'admin_required') return false;
  refresh();
  return true;
}

export function pairingFailure(error: unknown): PairingFailureKind {
  const recordError = record(error);
  // `null`, not `0`: a plain `Error` has no status, and `0` is the transport's
  // own "never reached the machine" marker.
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
