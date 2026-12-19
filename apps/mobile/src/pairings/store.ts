/**
 * Paired machines — the relay address book (pure, unit-tested).
 *
 * A pairing is one *machine* reached through one relay, persisted under
 * `nini.app.pairings` with the last used id under `nini.app.pairing.active`.
 * The list exists so a phone can reconnect to several computers without
 * typing a pairing code again: the relay mints a `clientToken` on the first
 * successful code route, and that token replaces re-typing the code. The token
 * does not expire, so neither does the record. The canonical code is still
 * stored next to it because §17 derives the E2E key from the code on every
 * handshake (web/desktop do the same).
 *
 * Identity rules (these are the bug fixes, not decoration):
 *
 *   - the dedupe key is **machineId + relayUrl** — never the relay host, never
 *     the display name;
 *   - `machineId` is immutable and comes from the daemon (`/api/info` →
 *     `relay.machine_id`); a record without one is dropped, because a fallback
 *     label (the relay domain) made every machine collide on the same row;
 *   - `machine` is only the display name, so renaming it never changes identity;
 *   - two machines behind the same relay are two rows; pairing the same machine
 *     again updates its token and timestamps in place.
 *
 * Old records that predate `machineId` are discarded on read (not migrated):
 * their `machine` label cannot be trusted to identify the machine.
 *
 * Dependency-free (no React, no AsyncStorage) so `scripts/pairings.test.mjs`
 * can compile it with `tsc` and drive it against a fake storage.
 */

export const PAIRINGS_STORAGE_KEY = 'nini.app.pairings';
export const ACTIVE_PAIRING_STORAGE_KEY = 'nini.app.pairing.active';

/** A pairing with an empty `expiresAt` never expires (the relay token has no TTL). */
export const NEVER_EXPIRES = '';

export interface Pairing {
  /** `pair_` + 8 lowercase hex chars. */
  id: string;
  /** Stable daemon identity; the only dedupe key together with `relayUrl`. */
  machineId: string;
  /** Display name: defaults to `machineId`, editable by the user. */
  machine: string;
  relayUrl: string;
  /**
   * Canonical pairing code. The relay token authenticates the route, but the
   * §17 E2E key is derived from the code on every handshake — so a token-only
   * record cannot decrypt. Stored like the web/desktop address book does and
   * never rendered or logged.
   */
  code: string;
  /** Reconnect credential (never rendered in full). */
  clientToken: string;
  pairedAt: string;
  /** `''` = never expires. A legacy 7-day date is still honoured if present. */
  expiresAt: string;
  lastUsedAt: string;
  /**
   * T961 — when the relay refused this row's `clientToken` (revoked / machine
   * key rotated), or `undefined` when the credential was never refused.
   *
   * The row keeps its history (name, machineId, relay, masked token) but is no
   * longer *presented*: the token is dead, so dialling it again can only fail
   * with `invalid token`. Both row surfaces route a tap to the "enter a new
   * code" form instead. Cleared by the next successful pairing (`upsertPairing`).
   *
   * Not to be confused with the relay roster's `revoked_at` (`pairings/admin.ts`):
   * that governs pairing *codes* on the machine, this is one phone's record.
   */
  tokenRevokedAt?: string;
}

export interface PairingState {
  /** `lastUsedAt DESC` (no pinned row). */
  pairings: Pairing[];
  /** Last used id, or `''` when the list is empty. */
  activeId: string;
  hydrated: boolean;
}

export interface UpsertPairingInput {
  machineId: string;
  /** Display name for a new row; ignored on update so a rename survives. */
  machine?: string;
  relayUrl: string;
  /** Canonical pairing code for the §17 handshake (kept on an empty update). */
  code?: string;
  clientToken: string;
  now: string;
  /** Explicit target from "pair again with a new code" (survives a rename). */
  pairingId?: string | null;
}

export interface TouchPairingInput {
  machineId: string;
  relayUrl: string;
  now: string;
  pairingId?: string | null;
}

/**
 * T961 — which row the relay just refused.
 *
 * The refused token is the sharpest key (one row per minted token); the
 * explicit `pairingId` covers "tapped this row, its token was dead"; the
 * machine identity is the fallback for a session that had already answered
 * `/api/info` before the refusal. A dial that matched none of them is a first
 * pairing (no row exists yet), which is not an error.
 */
export interface RevokePairingInput {
  /** Relay the refused dial pointed at — half of the row identity. */
  relayUrl: string;
  /** The token the relay refused, as last presented. */
  clientToken?: string;
  /** Row the dial was launched from (`ConnectOptions.pairingId`). */
  pairingId?: string | null;
  /** `relay.machine_id`, when `/api/info` answered before the refusal. */
  machineId?: string;
  now: string;
}

export type RevokePairingResult =
  | {
      ok: true;
      pairing: Pairing;
      pairings: Pairing[];
      /** `false` when the row was already marked — no write, no re-render. */
      changed: boolean;
    }
  | { ok: false; error: 'not-found' };

export type UpsertPairingResult =
  | { ok: true; pairing: Pairing; pairings: Pairing[] }
  | { ok: false; error: 'missing-machine-id' | 'missing-token' };

/**
 * Trailing-slash/case/suffix tolerant key for the relay half of the identity.
 *
 * T1333 — unlike the SDK dial, `relayUrl` can be persisted verbatim from the
 * pair response (`…/v1/agent`) or a reconnect token's dial (`…/v1/client`).
 * They are the same relay as the base URL, so the suffix is folded into the
 * base before keying (path prefixes are kept, `/v1/agentfoo` is not touched).
 */
export function relayKey(url: string): string {
  return cleanRelayUrl(url).toLowerCase();
}

export function pairingKey(pairing: Pick<Pairing, 'machineId' | 'relayUrl'>): string {
  return `${pairing.machineId}\u0000${relayKey(pairing.relayUrl)}`;
}

/** `pair_ab12cd34` — same shape as the web console uses. */
export function randomPairingId(): string {
  let suffix = '';
  while (suffix.length < 8) suffix += Math.floor(Math.random() * 16).toString(16);
  return `pair_${suffix.slice(0, 8)}`;
}

/** UTF-8 bytes without relying on `TextEncoder` (absent in some RN builds). */
function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return bytes;
}

/**
 * `pair_` + 8 hex chars, derived from `relayUrl + '\n' + machineId` with the
 * same FNV-1a 64→32 hash the desktop shell uses. The same daemon therefore
 * keeps one id on every client (future sync has a key), while two machines
 * behind one relay still get different ids.
 */
export function pairingIdFor(relayUrl: string, machineId: string): string {
  // FNV-1a 64-bit, low 32 bits only. Taking the low half of the 64-bit hash is
  // exact with 32-bit arithmetic: xor with a byte only touches the low 8 bits,
  // and `(a * b) mod 2^32` depends only on the low 32 bits of both operands.
  // Avoids BigInt, which keeps the same result on Hermes and in node.
  let hash = 0x84222325; // low 32 bits of the 64-bit offset basis
  for (const byte of utf8Bytes(`${relayUrl.trim()}\n${machineId.trim()}`)) {
    hash = Math.imul(hash ^ byte, 0x000001b3) >>> 0;
  }
  return `pair_${hash.toString(16).padStart(8, '0')}`;
}

/** `••••` + the last four characters; the full token never reaches the UI. */
export function maskClientToken(token: string): string {
  const value = (token ?? '').trim();
  if (!value) return '\u2022\u2022\u2022\u2022';
  return `\u2022\u2022\u2022\u2022${value.slice(-4)}`;
}

export function isPairingExpired(pairing: Pick<Pairing, 'expiresAt'>, nowMs = Date.now()): boolean {
  const raw = (pairing.expiresAt ?? '').trim();
  // Empty means "never expires": the relay mints non-expiring tokens, so a
  // paired phone/laptop should not be told to walk back for a new code.
  if (!raw) return false;
  const deadline = Date.parse(raw);
  // An unreadable *non-empty* expiry cannot be trusted: treat it as expired.
  if (!Number.isFinite(deadline)) return true;
  return deadline <= nowMs;
}

/**
 * T961 — the row's stored token was refused by the relay (revoked, or the
 * machine key rotated). Dialling it again can only fail, so the row is shown
 * as "needs a new code" and its tap goes to the code form instead.
 *
 * Distinct from `isPairingExpired`: that one is a local date the row carried,
 * this one is a fact the relay told us. A revoked row is never "current" in
 * the UI sense either — it may still be the active id, but its route is dead.
 */
export function isPairingRevoked(pairing: Pick<Pairing, 'tokenRevokedAt'>): boolean {
  const raw = pairing.tokenRevokedAt;
  // An unreadable stamp is treated as revoked: the row is already broken and
  // "enter a new code" is the way out either way.
  return typeof raw === 'string' && raw.trim().length > 0;
}

export function sortPairings(pairings: readonly Pairing[]): Pairing[] {
  return [...pairings].sort((a, b) => {
    const byUse = dateOf(b.lastUsedAt) - dateOf(a.lastUsedAt);
    if (byUse !== 0) return byUse;
    const byPaired = dateOf(b.pairedAt) - dateOf(a.pairedAt);
    if (byPaired !== 0) return byPaired;
    return a.id.localeCompare(b.id);
  });
}

function dateOf(iso: string): number {
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : 0;
}

function expiresFrom(_now: string): string {
  // Pairings no longer expire: the relay's reconnect token has no TTL, so the
  // address-book row stays valid until the user removes it.
  return NEVER_EXPIRES;
}

function cleanRelayUrl(url: string): string {
  // T1333: `/v1/agent` (the daemon's pair response) and `/v1/client` are the
  // same relay as the base URL — normalize so old and new rows share one key.
  return url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1\/(?:agent|client)$/i, '')
    .replace(/\/+$/, '');
}

/**
 * Insert or update one pairing.
 *
 * Match order: the explicit `pairingId` (from "pair again with a new code"),
 * then `machineId + relayUrl`. There is deliberately **no** fallback to the
 * machine label or the relay host — that is what merged unrelated machines.
 */
export function upsertPairing(
  pairings: readonly Pairing[],
  input: UpsertPairingInput,
  newId: () => string = randomPairingId,
): UpsertPairingResult {
  const machineId = (input.machineId ?? '').trim();
  const clientToken = (input.clientToken ?? '').trim();
  const code = (input.code ?? '').trim();
  if (!machineId) return { ok: false, error: 'missing-machine-id' };
  if (!clientToken) return { ok: false, error: 'missing-token' };

  const relayUrl = cleanRelayUrl(input.relayUrl);
  const key = pairingKey({ machineId, relayUrl });

  let index = -1;
  if (input.pairingId) {
    const target = pairings.findIndex((pairing) => pairing.id === input.pairingId);
    // A rename-safe explicit target still has to be the *same machine*: a code
    // that routes to another machine must never overwrite this row.
    if (target >= 0 && pairings[target].machineId === machineId) index = target;
  }
  if (index < 0) {
    index = pairings.findIndex((pairing) => pairingKey(pairing) === key);
  }

  if (index >= 0) {
    const current = pairings[index];
    // T961: a fresh code + token is a working credential again, so the
    // revocation stamp must not survive the re-pair. Destructured out instead
    // of spreading `...current` so the key disappears (not `undefined`).
    const { tokenRevokedAt: _revokedAt, ...base } = current;
    const updated: Pairing = {
      ...base,
      machineId,
      relayUrl,
      // A fresh code replaces the old one; an empty one keeps what worked.
      code: code || current.code,
      clientToken,
      // `pairedAt` is the first pairing instant (desktop keeps it too); a new
      // token refreshes expiry and last use, not the original pair time.
      pairedAt: current.pairedAt,
      expiresAt: expiresFrom(input.now),
      lastUsedAt: input.now,
    };
    const next = pairings.map((pairing, at) => (at === index ? updated : pairing));
    return { ok: true, pairing: updated, pairings: next };
  }

  const used = new Set(pairings.map((pairing) => pairing.id));
  // Deterministic id first (matches the desktop shell); only a hash collision
  // with a different identity falls back to a random unused id. Use the
  // normalized relay URL so a `/v1/agent` input hashes like the base URL.
  let id = pairingIdFor(relayUrl, machineId);
  for (let attempt = 0; used.has(id) && attempt < 20; attempt += 1) id = newId();

  const pairing: Pairing = {
    id,
    machineId,
    machine: (input.machine ?? '').trim() || machineId,
    relayUrl,
    code,
    clientToken,
    pairedAt: input.now,
    expiresAt: expiresFrom(input.now),
    lastUsedAt: input.now,
  };
  return { ok: true, pairing, pairings: [...pairings, pairing] };
}

/** Refresh `lastUsedAt` (and nothing else) for an already-known machine. */
export function touchPairing(pairings: readonly Pairing[], input: TouchPairingInput): Pairing[] {
  const key = pairingKey({ machineId: input.machineId, relayUrl: input.relayUrl });
  let index = -1;
  if (input.pairingId) {
    const target = pairings.findIndex((pairing) => pairing.id === input.pairingId);
    if (target >= 0 && pairings[target].machineId === input.machineId) index = target;
  }
  if (index < 0) {
    index = pairings.findIndex((pairing) => pairingKey(pairing) === key);
  }
  if (index < 0) return [...pairings];
  return pairings.map((pairing, at) =>
    at === index ? { ...pairing, lastUsedAt: input.now } : pairing,
  );
}

export function renamePairing(pairings: readonly Pairing[], id: string, name: string): Pairing[] {
  const next = name.trim();
  return pairings.map((pairing) =>
    pairing.id === id ? { ...pairing, machine: next || pairing.machineId } : pairing,
  );
}

export function removePairing(pairings: readonly Pairing[], id: string): Pairing[] {
  return pairings.filter((pairing) => pairing.id !== id);
}

export function countRevokedPairings(pairings: readonly Pairing[]): number {
  return pairings.filter((pairing) => isPairingRevoked(pairing)).length;
}

/**
 * T972 — 「一键清理失效行」: remove only rows stamped `tokenRevokedAt`.
 *
 * Expired rows (`expiresAt` in the past) are deliberately **kept**: their
 * credential may still work, and the card only authorises removing rows the
 * relay actually refused. Returns the real number removed so the UI never
 * prints a hardcoded 0.
 */
export function removeRevokedPairings(pairings: readonly Pairing[]): {
  pairings: Pairing[];
  removed: number;
} {
  const kept = pairings.filter((pairing) => !isPairingRevoked(pairing));
  return { pairings: kept, removed: pairings.length - kept.length };
}

/**
 * T961 — the relay refused this row's token: stamp it, keep everything else.
 *
 * Why a stamp and not a delete: the row is the user's own record (a renamed
 * machine, its relay, its machine id). The credential is dead, but the only
 * way back is a **new code from that machine**, which the user has to fetch —
 * deleting the row first would leave them with no reminder of which machine
 * they are missing. Why not leave it dialable: the token is refused
 * permanently, so every tap would fail with `invalid token` and no way out.
 *
 * Match order (first hit wins): explicit `pairingId` → refused `clientToken`
 * on that relay → `machineId` + relay. Nothing matched means the dial was a
 * first pairing that never made a row, which is not an error.
 *
 * Timing residual (T972, accepted): a refusal that arrives *before* `/api/info`
 * answered `relay.machine_id` and whose refused token differs from the row's
 * older token (the relay does not revoke old tokens on re-register) matches
 * nothing on the first attempt and returns `not-found`; the next attempt —
 * once the machine identity is known — stamps it. Self-healing with one extra
 * failure; boot now prefers the address-book token (`credentials.ts`) so the
 * stale persisted credential is not re-dialled in the meantime.
 */
export function revokePairing(
  pairings: readonly Pairing[],
  input: RevokePairingInput,
): RevokePairingResult {
  const relay = relayKey(input.relayUrl ?? '');
  const token = (input.clientToken ?? '').trim();
  const machineId = (input.machineId ?? '').trim();

  let index = -1;
  if (input.pairingId) index = pairings.findIndex((pairing) => pairing.id === input.pairingId);
  if (index < 0 && token) {
    index = pairings.findIndex(
      (pairing) => relayKey(pairing.relayUrl) === relay && pairing.clientToken.trim() === token,
    );
  }
  if (index < 0 && machineId) {
    const key = `${machineId}\u0000${relay}`;
    index = pairings.findIndex((pairing) => pairingKey(pairing) === key);
  }
  if (index < 0) return { ok: false, error: 'not-found' };

  const current = pairings[index];
  // Already stamped: no write, no re-render (a retry storm must not churn the
  // list, and the first refusal is the interesting timestamp).
  if (isPairingRevoked(current))
    return { ok: true, pairing: current, pairings: [...pairings], changed: false };

  const revoked: Pairing = { ...current, tokenRevokedAt: input.now };
  return {
    ok: true,
    pairing: revoked,
    pairings: pairings.map((pairing, at) => (at === index ? revoked : pairing)),
    changed: true,
  };
}

export function pairingById(
  pairings: readonly Pairing[],
  id: string | null | undefined,
): Pairing | null {
  if (!id) return null;
  return pairings.find((pairing) => pairing.id === id) ?? null;
}

/* ---------------------------------------------------------------- storage */

function isPairing(value: unknown): value is Pairing {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  // `machineId` is mandatory: older rows without it cannot be trusted.
  return (
    typeof record.id === 'string' &&
    record.id.length > 0 &&
    typeof record.machineId === 'string' &&
    record.machineId.trim().length > 0 &&
    typeof record.machine === 'string' &&
    typeof record.relayUrl === 'string' &&
    record.relayUrl.trim().length > 0 &&
    typeof record.code === 'string' &&
    typeof record.clientToken === 'string' &&
    typeof record.pairedAt === 'string' &&
    typeof record.expiresAt === 'string' &&
    typeof record.lastUsedAt === 'string' &&
    // T961: optional. A row written before this field existed is still valid —
    // dropping it would delete the user's address book on upgrade.
    (record.tokenRevokedAt === undefined || typeof record.tokenRevokedAt === 'string')
  );
}

/**
 * Corrupt JSON / old shape / duplicate ids → `null` or a cleaned list.
 * Old records without `machineId` are silently dropped on purpose.
 */
export function parsePairings(raw: unknown): Pairing[] | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;

  const seenIds = new Set<string>();
  const byKey = new Map<string, Pairing>();
  for (const item of parsed) {
    if (!isPairing(item) || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    const pairing: Pairing = {
      id: item.id,
      machineId: item.machineId.trim(),
      machine: item.machine,
      relayUrl: cleanRelayUrl(item.relayUrl),
      code: item.code,
      clientToken: item.clientToken,
      pairedAt: item.pairedAt,
      expiresAt: item.expiresAt,
      lastUsedAt: item.lastUsedAt,
      // T961: absent when never revoked — the key stays out of the object so a
      // re-hydrated row deep-equals the row that was written.
      ...(typeof item.tokenRevokedAt === 'string' && item.tokenRevokedAt.trim()
        ? { tokenRevokedAt: item.tokenRevokedAt }
        : {}),
    };
    const key = pairingKey(pairing);
    const previous = byKey.get(key);
    if (!previous || dateOf(pairing.lastUsedAt) >= dateOf(previous.lastUsedAt)) {
      byKey.set(key, pairing);
    }
  }
  return [...byKey.values()];
}

export function serializePairings(pairings: readonly Pairing[]): string {
  return JSON.stringify(
    pairings.map(
      ({
        id,
        machineId,
        machine,
        relayUrl,
        code,
        clientToken,
        pairedAt,
        expiresAt,
        lastUsedAt,
        tokenRevokedAt,
      }) => ({
        id,
        machineId,
        machine,
        relayUrl,
        code,
        clientToken,
        pairedAt,
        expiresAt,
        lastUsedAt,
        // `JSON.stringify` drops `undefined`, so an un-revoked row keeps the
        // exact key set it always had (the schema test pins that).
        tokenRevokedAt,
      }),
    ),
  );
}

/* ------------------------------------------------------------------ store */

export interface PairingStoreDeps {
  readPairings(): Promise<string | null>;
  readActive(): Promise<string | null>;
  writePairings(value: string): Promise<void> | void;
  writeActive(value: string): Promise<void> | void;
  now(): string;
  newId(): string;
}

export type RememberPairingInput = Omit<UpsertPairingInput, 'now'>;
export type TouchPairingStoreInput = Omit<TouchPairingInput, 'now'>;
/** T961 — the same stamping decision, with the clock supplied by the store. */
export type RevokePairingStoreInput = Omit<RevokePairingInput, 'now'>;

export interface PairingStore {
  getState(): PairingState;
  subscribe(listener: () => void): () => void;
  hydrate(): Promise<PairingState>;
  remember(input: RememberPairingInput): UpsertPairingResult;
  touch(input: TouchPairingStoreInput): PairingState;
  /** T961 — mark the row the relay just refused as "needs a new code". */
  revoke(input: RevokePairingStoreInput): RevokePairingResult;
  rename(id: string, name: string): PairingState;
  remove(id: string): PairingState;
  /** T972 — delete every revoked row; returns the real count removed. */
  clearRevoked(): number;
  setActive(id: string): PairingState;
}

function safeRead(read: () => Promise<string | null>): Promise<string | null> {
  try {
    return Promise.resolve(read()).catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

export function createPairingStore(deps: PairingStoreDeps): PairingStore {
  let state: PairingState = { pairings: [], activeId: '', hydrated: false };
  let hydrating: Promise<PairingState> | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const write = (operation: () => Promise<void> | void) => {
    try {
      void Promise.resolve(operation()).catch(() => undefined);
    } catch {
      // Storage is best-effort; the in-memory list still works.
    }
  };

  const persist = () => {
    write(() => deps.writePairings(serializePairings(state.pairings)));
    write(() => deps.writeActive(state.activeId));
  };

  const commit = (pairings: readonly Pairing[], activeId: string) => {
    state = { pairings: sortPairings(pairings), activeId, hydrated: state.hydrated };
    persist();
    emit();
    return state;
  };

  return {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    hydrate() {
      if (hydrating) return hydrating;
      hydrating = (async () => {
        const [rawPairings, rawActive] = await Promise.all([
          safeRead(deps.readPairings),
          safeRead(deps.readActive),
        ]);
        // `parsePairings` drops the legacy rows that used a relay label as key.
        const pairings = sortPairings(parsePairings(rawPairings) ?? []);
        const activeId =
          typeof rawActive === 'string' && pairings.some((pairing) => pairing.id === rawActive)
            ? rawActive
            : (pairings[0]?.id ?? '');
        state = { pairings, activeId, hydrated: true };
        // Writing back also clears discarded legacy records from storage.
        persist();
        emit();
        return state;
      })();
      return hydrating;
    },

    remember(input) {
      const result = upsertPairing(state.pairings, { ...input, now: deps.now() }, deps.newId);
      if (result.ok) commit(result.pairings, result.pairing.id);
      return result;
    },

    touch(input) {
      const key = pairingKey({ machineId: input.machineId, relayUrl: input.relayUrl });
      const target = state.pairings.find((pairing) => {
        if (input.pairingId) {
          return pairing.id === input.pairingId && pairing.machineId === input.machineId;
        }
        return pairingKey(pairing) === key;
      });
      // Unknown machine (or an explicit id that belongs to another machine):
      // do not write anything, not even an empty list.
      if (!target) {
        const byKey = state.pairings.find((pairing) => pairingKey(pairing) === key);
        if (!byKey) return state;
        return commit(touchPairing(state.pairings, { ...input, now: deps.now() }), byKey.id);
      }
      const next = touchPairing(state.pairings, { ...input, now: deps.now() });
      return commit(next, target.id);
    },

    revoke(input) {
      const result = revokePairing(state.pairings, { ...input, now: deps.now() });
      if (!result.ok) return result;
      // A second refusal of the same row writes nothing: the first stamp is
      // the one that matters, and a retry loop must not re-render the list.
      if (!result.changed) return result;
      // The active row keeps the active id: the user is still looking at this
      // machine (its route just died) and the way out starts from this row.
      commit(result.pairings, state.activeId);
      return result;
    },

    rename(id, name) {
      return commit(renamePairing(state.pairings, id, name), state.activeId);
    },

    remove(id) {
      const pairings = removePairing(state.pairings, id);
      const activeId = state.activeId === id ? (pairings[0]?.id ?? '') : state.activeId;
      return commit(pairings, activeId);
    },

    clearRevoked() {
      const result = removeRevokedPairings(state.pairings);
      if (result.removed === 0) return 0;
      // Keep the active row when it survived; otherwise move to the first
      // remaining row (or '' when the list is empty) so no dangling id persists.
      const activeId = result.pairings.some((pairing) => pairing.id === state.activeId)
        ? state.activeId
        : (result.pairings[0]?.id ?? '');
      commit(result.pairings, activeId);
      return result.removed;
    },

    setActive(id) {
      if (!state.pairings.some((pairing) => pairing.id === id)) return state;
      return commit(state.pairings, id);
    },
  };
}
