/**
 * Shadow data layer — **the old read path** (`readOld`, slice 8).
 *
 * Slice 6 booted the shadow engine but handed it no `readOld`, so
 * `ShadowCompareGate` never produced a window: `compared / mismatch /
 * uncomparable` stayed at `0` forever and §11.2 was unverifiable. This module
 * is the missing half — the mapping from the **zustand store**
 * (`store/events.ts#DataState`, the console's existing read model) to the
 * `ShadowSnapshot` the gate compares against the new engine's shadow database.
 *
 * Two read models, one moment:
 *
 *   - `readNew` (owned by `@nini/client-data`) scans the shadow DB
 *     `nini-shadow-<accountKey>` — the new engine's projection.
 *   - `readOld` (this file) reads `DataState` — the store the console renders.
 *
 * The gate only means something if both sides are read **from the same event
 * position**. `readOld` therefore takes exactly **one synchronous capture** of
 * the state (see `captureShadowOldState`) and derives every collection from that
 * capture; it never awaits and never re-reads the store mid-mapping, so an event
 * landing between two collection reads cannot produce a half-old / half-new
 * snapshot. The composition root flushes write-behind before sampling, so the
 * shadow DB has landed the same frames the store has applied.
 *
 * The mapping is a **projection, never a repair**. Where the old store holds a
 * normalised view (defaults, enums) and the new engine holds the wire row, the
 * difference is left visible: that is precisely what the gate is for. Fields the
 * old store genuinely does not record are omitted rather than invented (see
 * `completed_seq` / `ordinal` notes below) — an omission surfaces as
 * `uncomparable`, which §11.2 counts as a fail, not as a pass.
 *
 * This file imports nothing (not even types): `apps/web/scripts/*.test.mjs`
 * loads it with a bare `tsc` emit and no bundler, the same way `shadowFrame.ts`
 * is loaded. `shadowBoot.ts` type-checks the hand-off to `@nini/client-data`.
 */

/* ------------------------------------------------------------------ sha256 */

/**
 * Hex SHA-256 of the UTF-8 bytes of `text` — a pure JS implementation, byte for
 * byte the same algorithm as `packages/nini-client-data/src/application/
 * shadow-compare.ts#sha256Hex`.
 *
 * It is duplicated (not imported) so this module stays loadable by plain
 * `node`; `shadow-readold.test.mjs` asserts equality with the package's digest
 * **and** with the NIST vectors, so a drift in either copy fails the build
 * rather than silently writing a second, different digest into the evidence.
 */
const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));

export function sha256Hex(text: string): string {
  const data = new TextEncoder().encode(text);
  const padded = new Uint8Array((((data.length + 8) >> 6) << 6) + 64);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bits = data.length * 8;
  view.setUint32(padded.length - 8, Math.floor(bits / 0x1_0000_0000), false);
  view.setUint32(padded.length - 4, bits >>> 0, false);

  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }

  return hash.map((word) => word.toString(16).padStart(8, '0')).join('');
}

/**
 * Deterministic serialisation — sorted keys, `undefined` preserved (JSON drops
 * it, which would make two different shapes hash the same).
 *
 * Same encoding as `shadow-compare.ts#stableSerialize`; the digest is what makes
 * a `parts.state` comparison *key order insensitive*, so an object rebuilt with
 * a different insertion order never reads as divergence.
 */
export function stableSerialize(value: unknown): string | null {
  try {
    return encode(value);
  } catch {
    return null;
  }
}

function encode(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'number')
    return Number.isFinite(value) ? `n:${value}` : `n:${String(value)}`;
  if (typeof value === 'string') return `s:${JSON.stringify(value)}`;
  if (typeof value === 'boolean') return `b:${value}`;
  if (typeof value === 'bigint') return `big:${value}`;
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new Error('stableSerialize: unsupported value');
  }
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${encode(record[key])}`).join(',')}}`;
}

/** `parts.text` digest (§11.2 `text_sha256`). */
export function textDigest(text: string): string {
  return sha256Hex(text);
}

/** `parts.state` digest (§11.2 `state_sha256`) — stable, key-order insensitive. */
export function stateDigest(state: unknown): string | null {
  const text = stableSerialize(state);
  return text === null ? null : sha256Hex(text);
}

/* ------------------------------------------------------------------ shapes */

/**
 * The `DataState` slices this mapper reads (structural mirror of
 * `store/events.ts#DataState`).
 *
 * Mirrored instead of imported for the same reason as `ShadowFrame` in
 * `shadowFrame.ts`: this file must load under a bare `node` with no store, no
 * React and no bundler. `App.tsx` passes `() => useStore.getState()` and `tsc`
 * checks the compatibility there, so the copy cannot drift silently.
 *
 * Every slice is optional and every field is `unknown`: a legacy state (or a
 * test double) is tolerated, and nothing is coerced into a shape the store does
 * not actually hold.
 */
export type ShadowOldSession = {
  id?: unknown;
  title?: unknown;
  pinned_at?: unknown;
  status?: unknown;
  updated_at?: unknown;
};

export type ShadowOldMessage = {
  id?: unknown;
  session?: unknown;
  session_id?: unknown;
  role?: unknown;
  created_at?: unknown;
};

export type ShadowOldPart = {
  id?: unknown;
  message_id?: unknown;
  type?: unknown;
  text?: unknown;
  state?: unknown;
};

export interface ShadowOldState {
  /** The store's attached stream position (`DataState.lastSeq`). */
  lastSeq: number;
  sessions?: Record<string, ShadowOldSession>;
  /** Timeline ids, newest first (`DataState.sessionOrder`). */
  sessionOrder?: readonly string[];
  /** The pin block, `pinned_at DESC` (`DataState.pinnedIds`, §32). */
  pinnedIds?: readonly string[];
  /** Per-session message id sequence (`DataState.messages`). */
  messages?: Record<string, readonly string[]>;
  messageById?: Record<string, ShadowOldMessage>;
  /** Per-message part id sequence (`DataState.parts`). */
  parts?: Record<string, readonly string[]>;
  partById?: Record<string, ShadowOldPart>;
  /** Coarse turn phase per session (`DataState.turnPhase`). */
  turnPhase?: Record<string, string>;
  /** Turn key per session — the opening user message id (`DataState.turnKey`). */
  turnKey?: Record<string, string>;
}

/** One snapshot row; the gate reads fields by name (§11.2 field list). */
export type ShadowOldRow = Record<string, unknown>;

export type ShadowOldSnapshot = {
  sessions?: ReadonlyArray<ShadowOldRow>;
  messages?: ReadonlyArray<ShadowOldRow>;
  parts?: ReadonlyArray<ShadowOldRow>;
  session_runtime?: ReadonlyArray<ShadowOldRow>;
  stream_cursors?: ReadonlyArray<ShadowOldRow>;
};

/** The single synchronous capture every collection is derived from. */
export interface ShadowOldCapture {
  lastSeq: number;
  sessions: Record<string, ShadowOldSession>;
  sessionOrder: readonly string[];
  pinnedIds: readonly string[];
  messages: Record<string, readonly string[]>;
  messageById: Record<string, ShadowOldMessage>;
  parts: Record<string, readonly string[]>;
  partById: Record<string, ShadowOldPart>;
  turnPhase: Record<string, string>;
  turnKey: Record<string, string>;
}

/**
 * Read every slice **once**, synchronously, into locals.
 *
 * This is the consistency mechanism: the gate awaits `readNew` (an IndexedDB
 * scan) and `readOld` in the same `Promise.all`, so a mapper that read
 * `state.sessions` after an `await` could observe two different store versions.
 * Here nothing awaits and each property is touched exactly once, so the whole
 * snapshot is one instant of the store even if an event lands mid-mapping.
 */
export function captureShadowOldState(state: ShadowOldState): ShadowOldCapture {
  return {
    lastSeq:
      typeof state.lastSeq === 'number' && Number.isFinite(state.lastSeq) ? state.lastSeq : 0,
    sessions: state.sessions ?? {},
    sessionOrder: state.sessionOrder ?? [],
    pinnedIds: state.pinnedIds ?? [],
    messages: state.messages ?? {},
    messageById: state.messageById ?? {},
    parts: state.parts ?? {},
    partById: state.partById ?? {},
    turnPhase: state.turnPhase ?? {},
    turnKey: state.turnKey ?? {},
  };
}

/* ----------------------------------------------------------------- mapping */

/**
 * `DataState` → `ShadowSnapshot`, the §11.2 coverage list.
 *
 * | `ShadowSnapshot` | `DataState` (zustand store) | compared fields |
 * | --- | --- | --- |
 * | `sessions` | `sessions` (+ `pinnedIds`, `sessionOrder` for the block order) | `title`, `pinned_at`, `status`, `updated_at`, `id_set`, `list_order_top50` |
 * | `messages` | `messageById` (+ `messages[session]` order) | `created_at`, `role`, `completed_seq`, `message_id_seq` |
 * | `parts` | `partById` (+ `parts[message_id]` order → `ordinal`) | `ordinal`, `text_sha256`, `state_sha256`, `id_set` |
 * | `session_runtime` | `turnPhase`, `turnKey` | `phase`, `turn_key` |
 * | `stream_cursors` | `lastSeq` | `applied_seq`, `persisted_seq` |
 *
 * Notes that are decisions, not omissions:
 *
 *   - **sessions are not truncated here.** The gate's `topSessionOrder()` sorts
 *     the rows itself (`pinned_at DESC, updated_at DESC, id`) and slices the
 *     first 50 for `list_order_top50`; `id_set` must see *every* row or a store
 *     that dropped one would look equal by truncation. The order produced here
 *     matches §4.4 (pin block, then timeline) so a human reading a row dump sees
 *     the same order the UI does.
 *   - **`completed_seq` is not invented.** `DataState` does not record it
 *     (`message.completed` only flips `status`), so the field is omitted; the
 *     gate reports `uncomparable(field-missing)` for exactly those messages.
 *     That is a real gap in the old read model and the gate is supposed to say
 *     so — inventing a number here would hide it.
 *   - **`ordinal` is derived from `parts[message_id]` order.** `DataState` keeps
 *     the wire part object without `ordinal` (`parsePart` drops it), and the
 *     array order *is* the ordinal the transcript renders. A part with no place
 *     in any order gets no `ordinal` (→ `uncomparable`), never a guessed 0.
 *   - **`text` / `state` are passed raw.** The gate hashes them itself
 *     (`shadow-compare.ts#hashText` / `#hashStable`), so both sides are hashed
 *     by one implementation. `text_sha256` / `state_sha256` are filled in as
 *     well for a human reading a row dump; they are **not** the compared values
 *     and are never read by the gate.
 *   - **the old store has one cursor.** `lastSeq` is both `applied_seq` and
 *     `persisted_seq`: the store *is* its read model (no write-behind), and the
 *     gate flushes the new engine before sampling, so the two should agree. A
 *     disagreement is real (a resync re-anchored one side), not an artefact.
 */
export function shadowOldSnapshot(state: ShadowOldState): ShadowOldSnapshot {
  const capture = captureShadowOldState(state);
  return {
    sessions: sessionRows(capture),
    messages: messageRows(capture),
    parts: partRows(capture),
    session_runtime: runtimeRows(capture),
    stream_cursors: cursorRows(capture),
  };
}

/**
 * The reader the composition root gets: **one** call to `readState()` per
 * sample, then a pure mapping. `readState` is the store's `getState`; it is
 * called exactly once so a store write between two collections cannot split the
 * snapshot (proved by the injected "change it halfway" state in the test).
 */
export function createShadowReadOld(readState: () => ShadowOldState): () => ShadowOldSnapshot {
  return () => shadowOldSnapshot(readState());
}

/** §4.4 order: pin block first, then the timeline, then anything unseen. */
function orderedSessionIds(capture: ShadowOldCapture): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (id: unknown): void => {
    if (typeof id !== 'string' || id === '' || seen.has(id)) return;
    if (!Object.prototype.hasOwnProperty.call(capture.sessions, id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const id of capture.pinnedIds) push(id);
  for (const id of capture.sessionOrder) push(id);
  // Defence: a row the two order arrays lost is still part of the id set.
  for (const id of Object.keys(capture.sessions).sort()) push(id);
  return out;
}

function sessionRows(capture: ShadowOldCapture): ShadowOldRow[] {
  return orderedSessionIds(capture).map((id) => {
    const session = capture.sessions[id] ?? {};
    return {
      id,
      title: session.title,
      pinned_at: session.pinned_at,
      status: session.status,
      updated_at: session.updated_at,
    };
  });
}

/**
 * `messages` rows: one per known message, in the store's own sequence.
 *
 * `session_id` is what the gate groups `message_id_seq` by (the new engine's row
 * carries it as `session_id` too). `completed_seq` is deliberately absent — see
 * the mapping note on `shadowOldSnapshot`.
 */
function messageRows(capture: ShadowOldCapture): ShadowOldRow[] {
  const rows: ShadowOldRow[] = [];
  const emitted = new Set<string>();
  const push = (id: string, session: string): void => {
    if (id === '' || emitted.has(id)) return;
    emitted.add(id);
    const message = capture.messageById[id] ?? {};
    const sessionId =
      typeof message.session === 'string' && message.session !== ''
        ? message.session
        : typeof message.session_id === 'string' && message.session_id !== ''
          ? message.session_id
          : session;
    rows.push({
      id,
      session_id: sessionId,
      created_at: message.created_at,
      role: message.role,
    });
  };

  // The order arrays first: that is the sequence the transcript renders, and an
  // id listed but no longer in `messageById` must still keep its place so a
  // dropped row shows up as `uncomparable`, not as a silently shorter sequence.
  for (const [sessionId, ids] of Object.entries(capture.messages)) {
    for (const id of ids) push(id, sessionId);
  }
  for (const id of Object.keys(capture.messageById)) push(id, '');
  return rows;
}

/**
 * `parts` rows: the §11.2 fields plus the raw `text` / `state` the gate hashes.
 *
 * `ordinal` comes from the position inside `parts[message_id]` — the store's
 * render order, which is the only ordinal it holds (the wire's `ordinal` is
 * dropped by `parsePart`).
 */
function partRows(capture: ShadowOldCapture): ShadowOldRow[] {
  const ordinalOf = new Map<string, number>();
  for (const ids of Object.values(capture.parts)) {
    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index];
      if (typeof id === 'string' && id !== '' && !ordinalOf.has(id)) ordinalOf.set(id, index);
    }
  }

  const rows: ShadowOldRow[] = [];
  const emitted = new Set<string>();
  const push = (id: string, messageId: string): void => {
    if (id === '' || emitted.has(id)) return;
    emitted.add(id);
    const part = capture.partById[id] ?? {};
    const ownMessageId =
      typeof part.message_id === 'string' && part.message_id !== '' ? part.message_id : messageId;
    const text = part.text;
    const row: ShadowOldRow = {
      id,
      message_id: ownMessageId,
      // Raw values: the gate hashes both sides with its own implementation.
      text,
      state: part.state,
    };
    const ordinal = ordinalOf.get(id);
    if (ordinal !== undefined) row.ordinal = ordinal;
    // Diagnostics only (never compared); see `shadowOldSnapshot`'s note.
    if (typeof text === 'string') row.text_sha256 = textDigest(text);
    const digest = part.state === undefined ? null : stateDigest(part.state);
    if (digest !== null) row.state_sha256 = digest;
    rows.push(row);
  };

  for (const [messageId, ids] of Object.entries(capture.parts)) {
    for (const id of ids) push(id, messageId);
  }
  for (const id of Object.keys(capture.partById)) push(id, '');
  return rows;
}

/**
 * `session_runtime` rows from `turnPhase` / `turnKey`.
 *
 * Kept as the store holds them. The two vocabularies differ on purpose and the
 * gate is right to report it: the store says `thinking | tools | generating`
 * where the engine says `running`, and it never clears `turnKey` after a turn
 * (the engine stores `turn_key: null`). Those show up as `mismatch` /
 * `uncomparable` — a model gap for a later slice, never something to paper over
 * by translating one vocabulary into the other at read time.
 */
function runtimeRows(capture: ShadowOldCapture): ShadowOldRow[] {
  const ids = new Set<string>([...Object.keys(capture.turnPhase), ...Object.keys(capture.turnKey)]);
  const rows: ShadowOldRow[] = [];
  for (const id of [...ids].sort()) {
    const row: ShadowOldRow = { session_id: id };
    if (Object.prototype.hasOwnProperty.call(capture.turnPhase, id)) {
      row.phase = capture.turnPhase[id];
    }
    if (Object.prototype.hasOwnProperty.call(capture.turnKey, id)) {
      row.turn_key = capture.turnKey[id];
    }
    rows.push(row);
  }
  return rows;
}

/** One cursor row: the store's attached position (§5.2 `stream_cursors.global`). */
function cursorRows(capture: ShadowOldCapture): ShadowOldRow[] {
  return [{ stream_id: 'global', applied_seq: capture.lastSeq, persisted_seq: capture.lastSeq }];
}
