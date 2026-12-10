/**
 * Timestamps — the one place a `*_at` value becomes a comparable string
 * (kernel layer, order −1, zero imports).
 *
 * Design: `docs/arch-design/architecture/20261210-client-data-architecture.md`
 * §4.4 (transcript order is `(created_at, id)`) and §13.4 (module placement).
 *
 * Why this module exists at all
 * ----------------------------
 * `sortMessages` orders with `compareStrings(a.created_at, b.created_at)`, and
 * every index that serves a transcript (`messages_host_session_created`) is
 * ordered by the same `created_at` **as text**. That is only correct when the
 * text is a canonical form in which *lexical order equals instant order*. The
 * storage layer never had a rule saying so, which made three ordinary inputs
 * sort silently wrong (measured on HEAD `65a840a`):
 *
 *   | written                          | first char | result                    |
 *   | -------------------------------- | ---------- | ------------------------- |
 *   | `"2026-01-01T00:00:00.000Z"`     | `2`        | correct                   |
 *   | `1700000000000` (epoch number)   | `1`        | **always first**          |
 *   | `"2026-01-01 08:00:00"` (no Z)   | `2`        | **8 h early, no warning** |
 *
 * None of those throws or logs. This module removes the ambiguity: every
 * recognized value becomes `Date#toISOString()` — UTC, milliseconds, `Z` — so
 * `a < b` on the string *is* `a_time < b_time`. Anything it cannot normalize is
 * reported (never returned verbatim as if it were fine), and the write path
 * rejects it (`normalizeTimestamps`), so an unrecognized value can never become
 * a sort key.
 *
 * Why `kernel/` and not `domain/`: the three adapters that call this live in
 * `infrastructure/` (order 0); a helper in `domain/` (order 1) would make
 * infrastructure depend **upward**, the layering violation §13.4 forbids.
 * `kernel/` is order −1 with no imports, readable from domain, application and
 * infrastructure alike, and by `scripts/contract.mjs`.
 *
 * Everything here is pure: no I/O, no platform branch, no clock. The same
 * function runs on Node, Hermes and the browser, and the same input yields the
 * same string on every machine (a no-zone string is interpreted as UTC — see
 * `ISO_LOCAL` below — instead of the host's local zone, so the answer cannot
 * change with `TZ`).
 */

/** Where a normalized value came from — diagnostics, never ordering. */
export type TimestampSource = 'date' | 'epoch-ms' | 'epoch-seconds' | 'iso';

/** Why a value could not be normalized. */
export type TimestampRejection = 'empty' | 'not-a-timestamp';

/**
 * The outcome of `normalizeTimestamp`.
 *
 * A discriminated union on purpose (§4.4): a "failure" value is **not** the
 * input dressed up as a timestamp. A caller must look at `ok` before it may
 * compare, store or sort.
 */
export type TimestampNormalization =
  | { readonly ok: true; readonly value: string; readonly source: TimestampSource }
  | { readonly ok: false; readonly reason: TimestampRejection; readonly input: unknown };

/**
 * `YYYY-MM-DD`, optionally `T`/space + `HH:MM[:SS[.fff…]]`, optionally a zone
 * (`Z` / `±HH:MM` / `±HHMM`). Deliberately strict: `Date.parse` also accepts
 * things like `"1"` (→ 2001) and `"March 5"` (→ the current year), which is
 * exactly the silent-guess behaviour that must not be a storage contract.
 */
const ISO_8601 =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?(Z|z|[+-]\d{2}:?\d{2})?$/;

/** Exactly 13 digits: epoch milliseconds. */
const EPOCH_MS_DIGITS = 13;
/** Exactly 10 digits: epoch seconds. */
const EPOCH_SECONDS_DIGITS = 10;

/**
 * Normalize one value into the canonical timestamp string.
 *
 * Accepted:
 *   - `Date` (a `Date` from another realm is caught by `Object#toString`, and a
 *     `Date` carrying `NaN` is rejected);
 *   - epoch **milliseconds** as a number or a 13-digit string;
 *   - epoch **seconds** as a number or a 10-digit string;
 *   - ISO-8601 / SQL date-time: `2026-12-10`, `2026-12-10T00:00:00`,
 *     `2026-12-10 00:00:00`, `…T00:00:00.000Z`, `…T00:00:00+08:00`, `…T00:00Z`.
 *     A value with **no** zone is read as UTC (`ISO_LOCAL`), never as the
 *     host's local zone: the output must not depend on the machine.
 *
 * Rejected (`ok: false`) — never coerced to "now", never echoed back:
 *   - `''`, whitespace-only (`'empty'`);
 *   - `0`-length/other-digit epochs (`'123'`, `'1'`), `NaN`, `Infinity`,
 *     booleans, arrays, objects, malformed or impossible calendar dates such as
 *     `2026-02-30` (`'not-a-timestamp'`).
 */
export function normalizeTimestamp(input: unknown): TimestampNormalization {
  const invalid: TimestampNormalization = { ok: false, reason: 'not-a-timestamp', input };

  if (input instanceof Date) {
    const time = input.getTime();
    if (!Number.isFinite(time)) return invalid;
    return { ok: true, value: input.toISOString(), source: 'date' };
  }

  if (typeof input === 'number') {
    return normalizeEpoch(input, invalid);
  }

  if (typeof input === 'string') {
    const text = input.trim();
    if (text === '') return { ok: false, reason: 'empty', input };

    // A number of the wrong length must not fall through to `Date.parse`, which
    // reads `'1'` as a year and `'1234567890123.5'` as a date. Only the two
    // documented lengths are epochs; every other digit run is nothing.
    if (/^\d+$/.test(text)) {
      if (text.length === EPOCH_MS_DIGITS || text.length === EPOCH_SECONDS_DIGITS) {
        return normalizeEpoch(Number(text), invalid);
      }
      return invalid;
    }

    const match = ISO_8601.exec(text);
    if (!match) return invalid;
    return normalizeIso(match) ?? invalid;
  }

  return invalid;
}

/**
 * Is `field` a timestamp field?
 *
 * The rule is the suffix, not an allowlist: the contract is "every `*_at`
 * column holds a canonical instant", and an allowlist is the kind of list that
 * goes stale the first time a store gains a field (the search side already has
 * `indexed_at` / `marked_at`; turns have `started_at`; the outbox has
 * `next_retry_at`). `_at` itself (length 3) is not a field name.
 */
export function isTimestampField(field: string): boolean {
  return field.length > '_at'.length && field.endsWith('_at');
}

/**
 * Thrown by `normalizeTimestamps` for a value that cannot be canonicalized.
 *
 * It carries the field, the offending **original** value and the reason, so an
 * operator can tell the producer which document wrote it — a bare
 * "invalid timestamp" would not.
 */
export class InvalidTimestampError extends Error {
  /** The document field, e.g. `created_at`. */
  readonly field: string;
  /** The value exactly as it arrived (never a partial guess). */
  readonly value: unknown;
  /** `'empty'` or `'not-a-timestamp'`. */
  readonly reason: TimestampRejection;

  constructor(field: string, value: unknown, reason: TimestampRejection) {
    super(`invalid timestamp in field "${field}": ${describe(value)} (${reason})`);
    this.name = 'InvalidTimestampError';
    this.field = field;
    this.value = value;
    this.reason = reason;
  }
}

/**
 * Canonicalize every `*_at` field of a document **before it is written**.
 *
 * This is the single write-entry policy for all three adapters: each one calls
 * it from its own `#stamp`, which is already the one place a document is
 * prepared (host columns, storage key, copy-on-write clone). The logic lives
 * here, not three times over, so memory / IndexedDB / SQLite cannot drift.
 *
 * Policy — **reject** (T623, option a). A value that is present and cannot be
 * normalized throws `InvalidTimestampError`; the batch fails as a whole, which
 * is already this package's contract ("validate + stamp everything first: a bad
 * document must fail the whole call", `storage-sqlite.#put` / `#commitEvents`,
 * and IndexedDB's `#prepareOne`). The alternatives were rejected deliberately:
 *
 *   - **park** (a `mismatches` row + skip) silently loses a message that a user
 *     wrote, and turns one bad producer into permanent per-row data loss;
 *   - **NULL the sort field** keeps the row, but then the invalid value still
 *     exists "somewhere" and every future reader must remember the NULL rule —
 *     a convention, not an invariant. And an empty string still sorts before
 *     every real instant, which is exactly the silent misordering this card
 *     removes.
 *
 * Rejecting makes the invariant absolute: **if a row exists, its sort column is
 * canonical**, so `created_at` can never again be a guess. `null` / `undefined`
 * are *absent*, not invalid (an optional `next_retry_at` / `pinned_at` /
 * `finished_at` is legitimate) and are passed through untouched — absence has
 * no instant to order by, and no store's ordering reads such a field as a sort
 * key while it is absent.
 *
 * Returns the input object itself when nothing changed (the hot path), or a
 * shallow copy with only the changed `*_at` fields replaced.
 */
export function normalizeTimestamps<T extends Record<string, unknown>>(doc: T): T {
  let next: Record<string, unknown> | undefined;
  for (const field of Object.keys(doc)) {
    if (!isTimestampField(field)) continue;
    const value = doc[field];
    if (value === null || value === undefined) continue;
    const result = normalizeTimestamp(value);
    if (!result.ok) throw new InvalidTimestampError(field, value, result.reason);
    if (result.value !== value) {
      next ??= { ...doc };
      next[field] = result.value;
    }
  }
  return (next ?? doc) as T;
}

/* ------------------------------------------------------------------ internals */

/** `Date.parse`-free epoch handling: the digit count *is* the unit (§4.4). */
function normalizeEpoch(value: number, invalid: TimestampNormalization): TimestampNormalization {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) return invalid;
  const digits = String(value).length;
  if (digits === EPOCH_MS_DIGITS) {
    const date = new Date(value);
    return Number.isFinite(date.getTime())
      ? { ok: true, value: date.toISOString(), source: 'epoch-ms' }
      : invalid;
  }
  if (digits === EPOCH_SECONDS_DIGITS) {
    const date = new Date(value * 1000);
    return Number.isFinite(date.getTime())
      ? { ok: true, value: date.toISOString(), source: 'epoch-seconds' }
      : invalid;
  }
  return invalid;
}

/**
 * Calendar-accurate ISO parsing. `Date.UTC` silently rolls `2026-02-30` into
 * March, so the components are read back and compared — an impossible date is
 * rejected rather than stored as a different one.
 *
 * Zone handling:
 *   - `Z`/`z` → offset 0;
 *   - `±HH:MM` / `±HHMM` → subtract the offset from the wall-clock instant;
 *   - none → the wall-clock is **already UTC** (`ISO_LOCAL`). This is the same
 *     choice `Date.parse` makes for a date-only string, applied consistently to
 *     date+time so the result never depends on the host's `TZ`.
 */
function normalizeIso(
  match: RegExpExecArray,
): { ok: true; value: string; source: TimestampSource } | null {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 0;
  const minute = hasTime ? Number(match[5]) : 0;
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const fraction = match[7];
  const millis = fraction === undefined ? 0 : Number(fraction.padEnd(3, '0').slice(0, 3));
  const zone = match[8];

  // A zone on a date with no time (`2026-12-01Z`) is not ISO-8601; reject it
  // rather than invent which midnight it means.
  if (!hasTime && zone !== undefined) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const wall = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const probe = new Date(wall);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute ||
    probe.getUTCSeconds() !== second ||
    probe.getUTCMilliseconds() !== millis
  ) {
    return null;
  }

  let offsetMinutes = 0;
  if (zone !== undefined && zone !== 'Z' && zone !== 'z') {
    const sign = zone.startsWith('-') ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    const zoneHour = Number(digits.slice(0, 2));
    const zoneMinute = Number(digits.slice(2));
    if (zoneHour > 23 || zoneMinute > 59) return null;
    offsetMinutes = sign * (zoneHour * 60 + zoneMinute);
  }

  const instant = wall - offsetMinutes * 60_000;
  const date = new Date(instant);
  if (!Number.isFinite(date.getTime())) return null;
  return { ok: true, value: date.toISOString(), source: 'iso' };
}

/** A value's display form for an error message; never throws itself. */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}
