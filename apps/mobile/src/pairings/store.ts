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

export type UpsertPairingResult =
  | { ok: true; pairing: Pairing; pairings: Pairing[] }
  | { ok: false; error: 'missing-machine-id' | 'missing-token' };

/** Trailing-slash/case tolerant key for the relay half of the identity. */
export function relayKey(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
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
  return url.trim().replace(/\/+$/, '');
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
    const updated: Pairing = {
      ...current,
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
  // with a different identity falls back to a random unused id.
  let id = pairingIdFor(input.relayUrl, machineId);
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
    typeof record.lastUsedAt === 'string'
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

export interface PairingStore {
  getState(): PairingState;
  subscribe(listener: () => void): () => void;
  hydrate(): Promise<PairingState>;
  remember(input: RememberPairingInput): UpsertPairingResult;
  touch(input: TouchPairingStoreInput): PairingState;
  rename(id: string, name: string): PairingState;
  remove(id: string): PairingState;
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

    rename(id, name) {
      return commit(renamePairing(state.pairings, id, name), state.activeId);
    },

    remove(id) {
      const pairings = removePairing(state.pairings, id);
      const activeId = state.activeId === id ? (pairings[0]?.id ?? '') : state.activeId;
      return commit(pairings, activeId);
    },

    setActive(id) {
      if (!state.pairings.some((pairing) => pairing.id === id)) return state;
      return commit(state.pairings, id);
    },
  };
}
