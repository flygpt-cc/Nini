import type { TimerPort } from './write-behind';
import { SYSTEM_TIMER } from './write-behind';
import { compareParts } from '../domain/query-model';

/**
 * shadow-compare (application layer, order 2) — §11.2, the falsifiable gate.
 *
 * Two engines (the existing store = `old`, the new data layer = `new`) are fed
 * the same events. This module answers exactly one question: *are they equal,
 * and is that equality strong enough to promote?*
 *
 * The rules are copied from §11.2 and are deliberately unforgiving:
 *
 *   1. **Silent windows only.** A window is sampled only when the last event was
 *      ≥ 500ms ago **and** write-behind has flushed. Sampling mid-event or
 *      before the flush compares a row the old store has not landed yet, so it
 *      is not evidence: the window is skipped and counted as `uncomparable`.
 *      The "≥ 500ms" is decided by **one** clock: the timeout armed when the
 *      last event arrived *is* the proof of silence, so the window it opens is
 *      never re-measured against a second clock (`T977`).
 *   2. **The unit is `(entity_id, field, sample_point)`** — e.g.
 *      `session:s1.title@w17`, `part:p3.text_sha256@w17`. Each window reports
 *      absolute `compared / mismatch / uncomparable` and
 *      `mismatch_ratio = mismatch / compared`.
 *   3. **`uncomparable` is a fail, never a pass.** Entity on one side only,
 *      missing field, type mismatch, decrypt failure, unhashable text, skipped
 *      sampling window — all `uncomparable`, all fatal; a skipped window never
 *      passes.
 *   4. **Promotion needs absolute zero, 20 times.** `N = 20` consecutive windows,
 *      each with `compared >= M = 1000`, `mismatch = 0`, `uncomparable = 0`,
 *      plus one restart-readback and one migration drill. Any window below the
 *      bar resets the streak. There is **no** "average mismatch < 0.1%" path.
 *   5. **Coverage is the §11.2 field list**, not "whatever happened to be
 *      loaded": sessions (id set, top-50 order, title/pinned_at/status/
 *      updated_at), messages (per-session id sequence, created_at/role/
 *      completed_seq), parts (id set, per-message order digest, SHA-256 of text,
 *      stable state hash), session_runtime (phase/turn_key), stream_cursors
 *      (applied/persisted).
 *   6. **Mismatches are recorded, never auto-adopted.** The evidence handed to
 *      the injected writer is desensitised: entity id + field + window plus
 *      *hashes* of each value — no transcript text ever leaves the gate.
 *
 * **`quietMs` is a production parameter (T983):** keep it ≥ 100ms. The quiet
 * timer and the wall clock can differ by up to ~1ms (scheduler granularity);
 * single-digit values are outside the supported range because that error makes
 * "flush before compare" unsafe. Tests may still pass small values explicitly
 * to exercise the timer paths.
 *
 * **Skip semantics (T981):** `not-quiet` / `flush-pending` / `read-failed` are
 * terminal for *that* window and never re-arm themselves. A skipped window
 * counts `uncomparable: 1`, `passed: false`, resets the streak to 0, and waits
 * for the next frame (`noteEvent()`) to open a new window. It is never promoted
 * to a pass and there is no bounded/unbounded self-retry; a quiet period with no
 * new frame has no new evidence, so a reset streak is the honest state.
 *
 * SHA-256 is implemented here (pure JS) rather than imported from a platform
 * crypto module, so the application layer keeps zero platform dependencies and
 * the digest is identical in Node, the browser and a Tauri WebView.
 */

/* ------------------------------------------------------------------ sha256 */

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

/** Hex SHA-256 of the UTF-8 bytes of `text`. */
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
 * Deterministic serialisation: sorted keys, `undefined` preserved (JSON would
 * silently drop it and turn two different shapes into the same string).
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

/* ---------------------------------------------------------------- snapshot */

export type ShadowRow = Record<string, unknown>;

/** One side's read model: the §11.2 coverage list, nothing else. */
export interface ShadowSnapshot {
  sessions?: readonly ShadowRow[];
  messages?: readonly ShadowRow[];
  parts?: readonly ShadowRow[];
  session_runtime?: readonly ShadowRow[];
  stream_cursors?: readonly ShadowRow[];
}

export type ShadowCollection = keyof ShadowSnapshot;

export const SHADOW_COLLECTIONS: readonly ShadowCollection[] = [
  'sessions',
  'messages',
  'parts',
  'session_runtime',
  'stream_cursors',
];

/** Compared fields per collection (§11.2 "比较字段"). */
export const SHADOW_FIELDS = {
  sessions: ['title', 'pinned_at', 'status', 'updated_at'],
  messages: ['created_at', 'role', 'completed_seq'],
  parts: ['text_sha256', 'state_sha256'],
  session_runtime: ['phase', 'turn_key'],
  stream_cursors: ['applied_seq', 'persisted_seq'],
} as const satisfies Record<ShadowCollection, readonly string[]>;

/** Why a sample cannot be compared: every one of these fails the window check. */
export type UncomparableReason =
  | 'entity-missing'
  | 'field-missing'
  | 'type-mismatch'
  | 'decrypt-failed'
  | 'hash-missing'
  | 'unserialisable'
  | 'flush-pending'
  | 'not-quiet';

/** Marker a reader may place in a field it could not decrypt / read. */
export interface Unavailable {
  __unavailable: UncomparableReason;
}

export function unavailable(reason: UncomparableReason): Unavailable {
  return { __unavailable: reason };
}

function unavailableReason(value: unknown): UncomparableReason | null {
  if (!value || typeof value !== 'object') return null;
  const reason = (value as { __unavailable?: unknown }).__unavailable;
  return typeof reason === 'string' ? (reason as UncomparableReason) : null;
}

/* ----------------------------------------------------------------- windows */

export interface ShadowWindowContext {
  window_index: number;
  /** `w1`, `w2`, … — appended to every unit as `@wN` (§11.2). */
  sample_point: string;
}

export type ShadowSkipReason = 'not-quiet' | 'flush-pending' | 'read-failed';

export interface ShadowWindowMetric {
  window_index: number;
  sample_point: string;
  quiet_ms: number;
  flushed: boolean;
  skipped: ShadowSkipReason | null;
  compared: number;
  mismatch: number;
  uncomparable: number;
  mismatch_ratio: number;
  /** `skipped === null && mismatch === 0 && uncomparable === 0 && compared >= M`. */
  passed: boolean;
}

/** Desensitised divergence evidence; safe to write to disk / ship to a bucket. */
export interface MismatchEvidence {
  entity_id: string;
  field: string;
  sample_point: string;
  left_kind: string;
  right_kind: string;
  /** SHA-256 prefix of the stable serialisation; `∅` for missing. */
  left_digest: string;
  right_digest: string;
}

export type MismatchWriter = (evidence: MismatchEvidence) => void | Promise<void>;

/** In-memory writer for tests; production wires an IndexedDB / file writer. */
export function memoryMismatchWriter(): {
  write: MismatchWriter;
  samples: MismatchEvidence[];
} {
  const samples: MismatchEvidence[] = [];
  return {
    samples,
    write: (evidence) => {
      samples.push(evidence);
    },
  };
}

/* ------------------------------------------------------------- candidate set */

interface Candidate {
  entity_id: string;
  field: string;
  left: unknown;
  right: unknown;
}

type SampleVerdict =
  { kind: 'compared'; equal: boolean } | { kind: 'uncomparable'; reason: UncomparableReason };

const EMPTY: ShadowSnapshot = {};

function rowsOf(snapshot: ShadowSnapshot, collection: ShadowCollection): readonly ShadowRow[] {
  return snapshot[collection] ?? EMPTY[collection] ?? [];
}

function rowKey(row: ShadowRow): string | null {
  const id = row.id ?? row.session_id ?? row.stream_id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

function byId(rows: readonly ShadowRow[]): Map<string, ShadowRow> {
  const map = new Map<string, ShadowRow>();
  for (const row of rows) {
    const key = rowKey(row);
    if (key !== null) map.set(key, row);
  }
  return map;
}

function compareText(a: unknown, b: unknown): number {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * Every `(entity_id, field)` unit the two snapshots *should* agree on. Fields of
 * an entity present on only one side are emitted with `undefined` on that side,
 * so they surface as `uncomparable(entity-missing)` instead of silently
 * disappearing from the denominator.
 */
export function candidateSamples(
  left: ShadowSnapshot,
  right: ShadowSnapshot,
  hash: (text: string) => string = sha256Hex,
): Candidate[] {
  const out: Candidate[] = [];

  /* sessions ------------------------------------------------------------- */
  const leftSessions = byId(rowsOf(left, 'sessions'));
  const rightSessions = byId(rowsOf(right, 'sessions'));
  out.push({
    entity_id: 'sessions:*',
    field: 'id_set',
    left: [...leftSessions.keys()].sort(),
    right: [...rightSessions.keys()].sort(),
  });
  out.push({
    entity_id: 'sessions:*',
    field: 'list_order_top50',
    left: topSessionOrder([...leftSessions.values()]),
    right: topSessionOrder([...rightSessions.values()]),
  });
  for (const id of unionKeys(leftSessions, rightSessions)) {
    const lrow = leftSessions.get(id);
    const rrow = rightSessions.get(id);
    for (const field of SHADOW_FIELDS.sessions) {
      out.push({
        entity_id: `session:${id}`,
        field,
        left: lrow ? lrow[field] : undefined,
        right: rrow ? rrow[field] : undefined,
      });
    }
  }

  /* messages ------------------------------------------------------------- */
  const leftMessages = byId(rowsOf(left, 'messages'));
  const rightMessages = byId(rowsOf(right, 'messages'));
  const sessions = new Set<string>();
  for (const row of [...leftMessages.values(), ...rightMessages.values()]) {
    const session = typeof row.session_id === 'string' ? row.session_id : '(none)';
    sessions.add(session);
  }
  for (const session of [...sessions].sort()) {
    out.push({
      entity_id: `session:${session}`,
      field: 'message_id_seq',
      left: messageSequence([...leftMessages.values()], session),
      right: messageSequence([...rightMessages.values()], session),
    });
  }
  for (const id of unionKeys(leftMessages, rightMessages)) {
    const lrow = leftMessages.get(id);
    const rrow = rightMessages.get(id);
    for (const field of SHADOW_FIELDS.messages) {
      out.push({
        entity_id: `message:${id}`,
        field,
        left: lrow ? lrow[field] : undefined,
        right: rrow ? rrow[field] : undefined,
      });
    }
  }

  /* parts ---------------------------------------------------------------- */
  const leftParts = byId(rowsOf(left, 'parts'));
  const rightParts = byId(rowsOf(right, 'parts'));
  out.push({
    entity_id: 'parts:*',
    field: 'id_set',
    left: [...leftParts.keys()].sort(),
    right: [...rightParts.keys()].sort(),
  });
  // Order is a unit of its own. Comparing parts field by field can never see a
  // swap: two rows with the same text in the wrong order are "equal" on every
  // field. One digest per message closes that blind spot.
  const leftOrder = partsByMessage(rowsOf(left, 'parts'));
  const rightOrder = partsByMessage(rowsOf(right, 'parts'));
  for (const messageId of [...new Set([...leftOrder.keys(), ...rightOrder.keys()])].sort()) {
    const leftRows = leftOrder.get(messageId);
    const rightRows = rightOrder.get(messageId);
    out.push({
      entity_id: `parts:${messageId}`,
      field: 'part_order',
      left: leftRows ? partOrderDigest(leftRows, hash) : undefined,
      right: rightRows ? partOrderDigest(rightRows, hash) : undefined,
    });
  }
  for (const id of unionKeys(leftParts, rightParts)) {
    const lrow = leftParts.get(id);
    const rrow = rightParts.get(id);
    out.push({
      entity_id: `part:${id}`,
      field: 'text_sha256',
      left: lrow ? hashText(lrow.text, hash) : undefined,
      right: rrow ? hashText(rrow.text, hash) : undefined,
    });
    out.push({
      entity_id: `part:${id}`,
      field: 'state_sha256',
      left: lrow ? hashStable(lrow.state, hash) : undefined,
      right: rrow ? hashStable(rrow.state, hash) : undefined,
    });
  }

  /* session_runtime ------------------------------------------------------ */
  const leftRuntime = byId(rowsOf(left, 'session_runtime'));
  const rightRuntime = byId(rowsOf(right, 'session_runtime'));
  for (const id of unionKeys(leftRuntime, rightRuntime)) {
    const lrow = leftRuntime.get(id);
    const rrow = rightRuntime.get(id);
    for (const field of SHADOW_FIELDS.session_runtime) {
      out.push({
        entity_id: `session_runtime:${id}`,
        field,
        left: lrow ? lrow[field] : undefined,
        right: rrow ? rrow[field] : undefined,
      });
    }
  }

  /* stream_cursors -------------------------------------------------------- */
  const leftCursors = byId(rowsOf(left, 'stream_cursors'));
  const rightCursors = byId(rowsOf(right, 'stream_cursors'));
  for (const id of unionKeys(leftCursors, rightCursors)) {
    const lrow = leftCursors.get(id);
    const rrow = rightCursors.get(id);
    for (const field of SHADOW_FIELDS.stream_cursors) {
      out.push({
        entity_id: `cursor:${id}`,
        field,
        left: lrow ? lrow[field] : undefined,
        right: rrow ? rrow[field] : undefined,
      });
    }
  }

  return out;
}

function unionKeys(a: Map<string, ShadowRow>, b: Map<string, ShadowRow>): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].sort();
}

/** One message's parts, grouped **in the order the side actually yielded them**. */
function partsByMessage(rows: readonly ShadowRow[]): Map<string, ShadowRow[]> {
  const byMessage = new Map<string, ShadowRow[]>();
  for (const row of rows) {
    const messageId = typeof row.message_id === 'string' ? row.message_id : '';
    const list = byMessage.get(messageId);
    if (list) list.push(row);
    else byMessage.set(messageId, [row]);
  }
  return byMessage;
}

/**
 * Digest of one message's part order.
 *
 * `observed` is the side's own sequence and is deliberately **not** re-sorted:
 * sorting it with `compareParts` would reproduce the very blind spot this unit
 * exists to remove — a store that renders `oc_msg_x:10` before `oc_msg_x:2`
 * would normalise to the same digest as a correct one. `canonical` is the
 * `compareParts` order of the same rows, so a side whose ids describe a
 * different sequence (`prt_*` vs `oc_*`) is caught even when the render order
 * happens to look the same.
 */
function partOrderDigest(rows: readonly ShadowRow[], hash: (text: string) => string): string {
  const observed = rows.map((row) => String(row.id ?? ''));
  const canonical = [...rows].sort(compareParts).map((row) => String(row.id ?? ''));
  return hash(JSON.stringify({ canonical, observed }));
}

/** §4.4: pinned block (`pinned_at desc, id`), then `updated_at desc, id`. */
function topSessionOrder(rows: readonly ShadowRow[]): string[] {
  const sorted = [...rows].sort((a, b) => {
    const ap = a.pinned_at ?? null;
    const bp = b.pinned_at ?? null;
    if (ap !== bp) {
      if (ap === null) return 1;
      if (bp === null) return -1;
      return compareText(bp, ap);
    }
    const byUpdate = compareText(b.updated_at, a.updated_at);
    return byUpdate !== 0 ? byUpdate : compareText(a.id, b.id);
  });
  return sorted.slice(0, 50).map((row) => String(row.id));
}

function messageSequence(rows: readonly ShadowRow[], session: string): string[] {
  return rows
    .filter((row) => (typeof row.session_id === 'string' ? row.session_id : '(none)') === session)
    .sort((a, b) => compareText(a.created_at, b.created_at) || compareText(a.id, b.id))
    .map((row) => String(row.id));
}

function hashText(value: unknown, hash: (text: string) => string): unknown {
  const reason = unavailableReason(value);
  if (reason) return value;
  if (typeof value !== 'string') return unavailable('hash-missing');
  return hash(value);
}

function hashStable(value: unknown, hash: (text: string) => string): unknown {
  const reason = unavailableReason(value);
  if (reason) return value;
  if (value === undefined) return undefined;
  const text = stableSerialize(value);
  if (text === null) return unavailable('unserialisable');
  return hash(text);
}

/* -------------------------------------------------------------- comparison */

function compareValue(left: unknown, right: unknown): SampleVerdict {
  const leftUnavailable = unavailableReason(left);
  if (leftUnavailable) return { kind: 'uncomparable', reason: leftUnavailable };
  const rightUnavailable = unavailableReason(right);
  if (rightUnavailable) return { kind: 'uncomparable', reason: rightUnavailable };

  if (left === undefined && right === undefined) return { kind: 'compared', equal: true };
  if (left === undefined || right === undefined) {
    return { kind: 'uncomparable', reason: 'field-missing' };
  }
  if (typeof left !== typeof right) return { kind: 'uncomparable', reason: 'type-mismatch' };
  if (left === null || right === null) return { kind: 'compared', equal: left === right };
  if (typeof left !== 'object') return { kind: 'compared', equal: Object.is(left, right) };

  const leftText = stableSerialize(left);
  const rightText = stableSerialize(right);
  if (leftText === null || rightText === null) {
    return { kind: 'uncomparable', reason: 'unserialisable' };
  }
  return { kind: 'compared', equal: leftText === rightText };
}

function kindOf(value: unknown): string {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (unavailableReason(value)) return 'unavailable';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function digestOf(value: unknown, hash: (text: string) => string): string {
  if (value === undefined) return '∅';
  const text = stableSerialize(value);
  if (text === null) return '∅';
  return hash(text).slice(0, 16);
}

function mismatchEvidence(
  candidate: Candidate,
  samplePoint: string,
  hash: (text: string) => string,
): MismatchEvidence {
  return {
    entity_id: candidate.entity_id,
    field: candidate.field,
    sample_point: samplePoint,
    left_kind: kindOf(candidate.left),
    right_kind: kindOf(candidate.right),
    left_digest: digestOf(candidate.left, hash),
    right_digest: digestOf(candidate.right, hash),
  };
}

/* ------------------------------------------------------------------- gate */

export const SHADOW_GATE_DEFAULTS = {
  quietMs: 500,
  /** M: absolute compared units a window needs to be admissible. */
  minCompared: 1000,
  /** N: consecutive admissible windows required to promote. */
  requiredWindows: 20,
  /** §11.1 P0: 72h soak, 0 lost / 0 duplicate / 0 persisted regression. */
  soakHours: 72,
} as const;

export interface ShadowSoakEvidence {
  hours: number;
  lost_events: number;
  duplicate_applies: number;
  persisted_regressions: number;
}

/** The two out-of-band proofs §11.2 demands before promotion. */
export interface PromotionEvidence {
  restart_readback: boolean;
  migration_drill: boolean;
  soak?: ShadowSoakEvidence;
}

export type PromotionVerdict = 'promotable' | 'continue' | 'rollback';

export interface PromotionDecision {
  verdict: PromotionVerdict;
  /** Trailing consecutive admissible windows. */
  streak: number;
  required_windows: number;
  min_compared: number;
  windows: number;
  last_window: ShadowWindowMetric | null;
  reasons: string[];
  soak: 'ok' | 'missing' | 'failed';
}

export interface PromotionOptions {
  requiredWindows?: number;
  minCompared?: number;
  soakHours?: number;
}

/**
 * Pure verdict over recorded windows + out-of-band evidence.
 *
 *   - `rollback` — any retained window observed a real mismatch. Divergence is
 *     never averaged away: fix it, `reset()` the gate, recount from window 1.
 *   - `continue` — no divergence, but the streak / M / restart / migration /
 *     soak bar is not met yet.
 *   - `promotable` — N consecutive windows, every one `compared >= M`,
 *     `mismatch = 0`, `uncomparable = 0`, **and** restart-readback **and**
 *     migration drill passed (and soak, when supplied).
 */
export function promotionVerdict(
  windows: readonly ShadowWindowMetric[],
  evidence: PromotionEvidence,
  options: PromotionOptions = {},
): PromotionDecision {
  const requiredWindows = options.requiredWindows ?? SHADOW_GATE_DEFAULTS.requiredWindows;
  const minCompared = options.minCompared ?? SHADOW_GATE_DEFAULTS.minCompared;
  const soakHours = options.soakHours ?? SHADOW_GATE_DEFAULTS.soakHours;

  let streak = 0;
  for (let index = windows.length - 1; index >= 0; index -= 1) {
    if (isAdmissible(windows[index], minCompared)) streak += 1;
    else break;
  }

  const lastWindow = windows.length > 0 ? windows[windows.length - 1] : null;
  const reasons: string[] = [];
  const base = {
    streak,
    required_windows: requiredWindows,
    min_compared: minCompared,
    windows: windows.length,
    last_window: lastWindow,
    reasons,
    soak: soakVerdict(evidence, soakHours),
  };

  const offender = windows.find((entry) => entry.mismatch > 0);
  if (offender) {
    reasons.push(
      `window ${offender.window_index}: mismatch=${offender.mismatch} — 真实不一致，先修复再从窗口 1 重新计数`,
    );
    return { ...base, verdict: 'rollback' };
  }

  if (!lastWindow) {
    reasons.push('还没有任何静默窗口：未采集证据');
  } else if (lastWindow.skipped) {
    reasons.push(
      `window ${lastWindow.window_index} 被跳过（${lastWindow.skipped}），计 uncomparable，不算 pass`,
    );
  } else if (lastWindow.uncomparable > 0) {
    reasons.push(
      `window ${lastWindow.window_index}: uncomparable=${lastWindow.uncomparable}（一律计 fail）`,
    );
  } else if (lastWindow.compared < minCompared) {
    reasons.push(
      `window ${lastWindow.window_index}: compared=${lastWindow.compared} < M=${minCompared}`,
    );
  }
  if (streak < requiredWindows) reasons.push(`连续合格窗口 ${streak}/${requiredWindows}`);
  if (!evidence.restart_readback) reasons.push('缺少 1 次「关闭 → 重开 → 读回」验证');
  if (!evidence.migration_drill) reasons.push('缺少 1 次迁移演练');

  const soak = base.soak;
  if (soak === 'failed')
    reasons.push(`${soakHours}h soak 未达标（丢事件 / 重复应用 / persisted_seq 回退）`);

  const promotable =
    streak >= requiredWindows &&
    evidence.restart_readback &&
    evidence.migration_drill &&
    soak !== 'failed';
  return { ...base, verdict: promotable ? 'promotable' : 'continue' };
}

function isAdmissible(metric: ShadowWindowMetric, minCompared: number): boolean {
  return (
    metric.skipped === null &&
    metric.mismatch === 0 &&
    metric.uncomparable === 0 &&
    metric.compared >= minCompared
  );
}

function soakVerdict(evidence: PromotionEvidence, soakHours: number): 'ok' | 'missing' | 'failed' {
  const soak = evidence.soak;
  if (!soak) return 'missing';
  const ok =
    soak.lost_events === 0 &&
    soak.duplicate_applies === 0 &&
    soak.persisted_regressions === 0 &&
    soak.hours >= soakHours;
  return ok ? 'ok' : 'failed';
}

/* --------------------------------------------------------------- sampler */

export interface ShadowCompareOptions {
  /** New engine's read model (or the shadow DB, after a reopen). */
  readNew: (context: ShadowWindowContext) => ShadowSnapshot | Promise<ShadowSnapshot>;
  /** Existing store's read model. */
  readOld: (context: ShadowWindowContext) => ShadowSnapshot | Promise<ShadowSnapshot>;
  /**
   * Quiet period before a window opens. **Production parameter: keep ≥ 100ms.**
   * The timer clock and the wall clock can differ by up to ~1ms (scheduler
   * granularity); at single-digit ms that truncation becomes a large relative
   * error and the "flush before compare" premise is no longer safe. Tests may
   * pass small values explicitly to exercise timer paths (T983).
   */
  quietMs?: number;
  timer?: TimerPort;
  /** `false` while write-behind still holds mutations. */
  isFlushed?: () => boolean;
  /** Called to drain write-behind before sampling. */
  flush?: () => Promise<unknown> | unknown;
  minCompared?: number;
  requiredWindows?: number;
  /** Override the digest (e.g. a native SubtleCrypto digest). Default SHA-256. */
  hash?: (text: string) => string;
  writeMismatch?: MismatchWriter;
  onWindow?: (metric: ShadowWindowMetric) => void;
  now?: () => number;
}

export interface ShadowCompareSummary {
  windows: number;
  compared: number;
  mismatch: number;
  uncomparable: number;
  passed: number;
  streak: number;
  verdict: PromotionVerdict;
}

export class ShadowCompareGate {
  readonly #options: ShadowCompareOptions;
  readonly #quietMs: number;
  readonly #minCompared: number;
  readonly #requiredWindows: number;
  readonly #timer: TimerPort;
  readonly #now: () => number;
  readonly #hash: (text: string) => string;

  readonly #windows: ShadowWindowMetric[] = [];
  #evidence: PromotionEvidence = { restart_readback: false, migration_drill: false };
  #streak = 0;
  #running = false;
  #inflight: Promise<ShadowWindowMetric> | null = null;
  #quietHandle: unknown = null;
  #lastEventAt = Number.NEGATIVE_INFINITY;

  constructor(options: ShadowCompareOptions) {
    this.#options = options;
    this.#quietMs = options.quietMs ?? SHADOW_GATE_DEFAULTS.quietMs;
    this.#minCompared = options.minCompared ?? SHADOW_GATE_DEFAULTS.minCompared;
    this.#requiredWindows = options.requiredWindows ?? SHADOW_GATE_DEFAULTS.requiredWindows;
    this.#timer = options.timer ?? SYSTEM_TIMER;
    this.#now = options.now ?? (() => Date.now());
    this.#hash = options.hash ?? sha256Hex;
  }

  get running(): boolean {
    return this.#running;
  }

  get windows(): readonly ShadowWindowMetric[] {
    return this.#windows;
  }

  get streak(): number {
    return this.#streak;
  }

  get quietMs(): number {
    return this.#quietMs;
  }

  get minCompared(): number {
    return this.#minCompared;
  }

  start(): void {
    this.#running = true;
  }

  stop(): void {
    this.#running = false;
    this.#clearQuietTimer();
  }

  /** Arm a quiet window; called for every applied frame (business or shared). */
  noteEvent(): void {
    this.#lastEventAt = this.#now();
    if (!this.#running) return;
    this.#clearQuietTimer();
    // Background (`T638`): "sampling is allowed once the stream has been silent
    // for `quietMs`" is a promise to look later, not a step inside a caller's
    // `await` — `noteEvent()` is synchronous and `drain()` awaits only the
    // in-flight window, never this timer. It inherits `write-behind`'s default
    // clock (`SYSTEM_TIMER`), which is `unref`'d; an injected `timer` is the
    // caller's clock and is never unref'd. `sampleWindow()` is the foreground
    // path for a caller that wants a window *now*.
    this.#quietHandle = this.#timer.setTimeout(() => {
      this.#quietHandle = null;
      if (!this.#running) return;
      // `true`: this timeout *is* the measured silence (see `#sample()`).
      void this.#sampleWindow(true);
    }, this.#quietMs);
  }

  /**
   * Sample now. Returns the (possibly skipped) sampling window; calling this
   * mid-stream does **not** lie: it produces a skipped window that fails.
   *
   * Boundary (T983): this foreground entry clears any armed quiet timer first,
   * and joins an already in-flight window through `#inflight` instead of
   * starting a second one. So a concurrent manual call can swallow the window
   * the timer would have opened (it either cancels the armed timer or receives
   * the same in-flight metric — possibly `not-quiet`). That is **not a
   * production defect**: the production loop only calls `noteEvent()` →
   * timer-opened sample, and never `sampleWindow()`, which exists for tests and
   * explicit foreground sampling. A skipped window remains `passed: false` /
   * `uncomparable: 1` and waits for the next frame; it is never converted to a
   * pass.
   */
  async sampleWindow(): Promise<ShadowWindowMetric> {
    return this.#sampleWindow(false);
  }

  /**
   * `fromQuietTimer` is only ever `true` from the timeout armed in
   * `noteEvent()`: that firing is the silence proof itself, not a hint to be
   * re-checked against a second clock (T977).
   */
  async #sampleWindow(fromQuietTimer: boolean): Promise<ShadowWindowMetric> {
    this.#clearQuietTimer();
    if (this.#inflight) return this.#inflight;
    const run = this.#sample(fromQuietTimer);
    this.#inflight = run;
    try {
      return await run;
    } finally {
      this.#inflight = null;
    }
  }

  /** Wait for the armed window (tests / graceful shutdown). */
  async drain(): Promise<void> {
    if (this.#inflight) await this.#inflight;
  }

  /** §11.2: after a fix, recount from window 1 (evidence is retained). */
  reset(): void {
    this.#windows.length = 0;
    this.#streak = 0;
  }

  recordRestartReadback(passed: boolean): void {
    this.#evidence = { ...this.#evidence, restart_readback: passed };
  }

  recordMigrationDrill(passed: boolean): void {
    this.#evidence = { ...this.#evidence, migration_drill: passed };
  }

  recordSoak(soak: ShadowSoakEvidence): void {
    this.#evidence = { ...this.#evidence, soak };
  }

  get evidence(): PromotionEvidence {
    return { ...this.#evidence };
  }

  verdict(): PromotionDecision {
    return promotionVerdict(this.#windows, this.#evidence, {
      requiredWindows: this.#requiredWindows,
      minCompared: this.#minCompared,
    });
  }

  summary(): ShadowCompareSummary {
    let compared = 0;
    let mismatch = 0;
    let uncomparable = 0;
    let passed = 0;
    for (const metric of this.#windows) {
      compared += metric.compared;
      mismatch += metric.mismatch;
      uncomparable += metric.uncomparable;
      if (metric.passed) passed += 1;
    }
    return {
      windows: this.#windows.length,
      compared,
      mismatch,
      uncomparable,
      passed,
      streak: this.#streak,
      verdict: this.verdict().verdict,
    };
  }

  /**
   * The single ingest point for a window (§11.2 "window → recordWindow").
   *
   * `#sample()` calls this for every window it produces, and the composition
   * root forwards the same metric object to `OpsGate.recordWindow()`, so the
   * gate and the ops exit can never count two different things. Public because
   * a caller that already holds a window (a reopen-readback check, a test)
   * must feed it through the same counters instead of keeping its own.
   */
  recordWindow(metric: ShadowWindowMetric): ShadowWindowMetric {
    this.#windows.push(metric);
    this.#streak = metric.passed ? this.#streak + 1 : 0;
    this.#options.onWindow?.(metric);
    return metric;
  }

  /* -------------------------------------------------------------- private */

  async #sample(fromQuietTimer: boolean): Promise<ShadowWindowMetric> {
    const windowIndex = this.#windows.length + 1;
    const context: ShadowWindowContext = {
      window_index: windowIndex,
      sample_point: `w${windowIndex}`,
    };
    // T977: one clock per measurement. `#now()` is the wall clock (production
    // passes `Date.now()`, i.e. two millisecond-truncated readings), while the
    // timeout above waits on the scheduler's **monotonic** clock, and it fires
    // once *that* clock's truncated reading reaches `armed + quietMs` — up to a
    // millisecond before the wall clock has advanced `quietMs`. Re-measuring a
    // window that really waited reads back `quietMs - 1`, so a clean window is
    // dropped as `not-quiet`, counted `uncomparable` (§11.2: a fail, and it
    // resets the 20-window streak), and nothing re-arms it until the next frame.
    // Measured on the unfixed gate: 21.7% of 500 ms windows (60 runs) and 15.8%
    // of 20 ms windows (400 runs).
    //
    // When the timeout opened this window, its firing **is** the evidence of
    // silence: one clock ran from the last event to this sample, so nothing is
    // re-measured across two of them. (The scheduler dispatches on its own
    // truncated reading of that clock, so the elapsed time is the requested
    // delay within ~±1ms — bounded, and harmless at 500ms, unlike a window lost
    // for good.) `sampleWindow()` keeps the wall-clock predicate — it did not
    // wait for a timeout, so nothing else has established the silence.
    const quiet = fromQuietTimer || this.#now() - this.#lastEventAt >= this.#quietMs;

    let flushed = this.#options.isFlushed ? this.#options.isFlushed() : true;
    if (!flushed && this.#options.flush) {
      await this.#options.flush();
      flushed = this.#options.isFlushed ? this.#options.isFlushed() : true;
    }

    // T981: a skip is terminal for this window — never self-retry and never
    // convert to a pass; only the next frame's `noteEvent()` re-arms the timer.
    if (!quiet) return this.recordWindow(this.#skipped(context, flushed, 'not-quiet'));
    if (!flushed) return this.recordWindow(this.#skipped(context, flushed, 'flush-pending'));

    let next: ShadowSnapshot;
    let old: ShadowSnapshot;
    try {
      [next, old] = await Promise.all([
        this.#options.readNew(context),
        this.#options.readOld(context),
      ]);
    } catch {
      return this.recordWindow(this.#skipped(context, flushed, 'read-failed'));
    }

    const candidates = candidateSamples(next, old, this.#hash);
    let compared = 0;
    let mismatch = 0;
    let uncomparable = 0;
    const evidence: MismatchEvidence[] = [];

    for (const candidate of candidates) {
      const verdict = compareValue(candidate.left, candidate.right);
      if (verdict.kind === 'compared') {
        compared += 1;
        if (!verdict.equal) {
          mismatch += 1;
          evidence.push(mismatchEvidence(candidate, context.sample_point, this.#hash));
        }
      } else {
        uncomparable += 1;
      }
    }

    const metric: ShadowWindowMetric = {
      window_index: windowIndex,
      sample_point: context.sample_point,
      quiet_ms: this.#quietMs,
      flushed,
      skipped: null,
      compared,
      mismatch,
      uncomparable,
      mismatch_ratio: compared === 0 ? 0 : mismatch / compared,
      passed: mismatch === 0 && uncomparable === 0 && compared >= this.#minCompared,
    };

    if (evidence.length > 0 && this.#options.writeMismatch) {
      for (const sample of evidence) await this.#options.writeMismatch(sample);
    }
    return this.recordWindow(metric);
  }

  #skipped(
    context: ShadowWindowContext,
    flushed: boolean,
    reason: ShadowSkipReason,
  ): ShadowWindowMetric {
    // The window itself is uncomparable: count one marker so it can never be
    // mistaken for "0 compared, 0 mismatch → fine".
    return {
      window_index: context.window_index,
      sample_point: context.sample_point,
      quiet_ms: this.#quietMs,
      flushed,
      skipped: reason,
      compared: 0,
      mismatch: 0,
      uncomparable: 1,
      mismatch_ratio: 0,
      passed: false,
    };
  }

  #clearQuietTimer(): void {
    if (this.#quietHandle === null) return;
    this.#timer.clearTimeout(this.#quietHandle);
    this.#quietHandle = null;
  }
}
