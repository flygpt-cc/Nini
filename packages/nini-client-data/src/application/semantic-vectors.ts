/**
 * `semantic-vectors` (application) — the **pure, SQL-free** half of the vector
 * side of semantic search (design §14.13, T625 round 2).
 *
 * Everything here is arithmetic and encoding: no executor, no SQL, no platform
 * global, no network. The SQL that reads/writes `part_vectors` / `session_vector`
 * lives in `infrastructure/storage-sqlite.ts`, and the `EmbeddingProvider` seam
 * that actually calls a model lives in `domain/ports.ts`. Keeping the mean math
 * here is what lets the storage adapter stay "semantics + SQL" without a second
 * copy of the formulas every platform would have to re-derive.
 *
 * ## Why float64 accumulation, float32 storage
 *
 * `schema.sql` stores `vec` as little-endian **float32** (a shape every end can
 * read with a plain `DataView`). That is the right on-disk format — half the
 * bytes of float64, and a recall pass only needs float32 precision — but it is
 * the wrong accumulator. Rounding every intermediate mean to float32 on each
 * increment drifts: the error has nowhere to go and compounds with every
 * add/update/remove. So every formula below runs on **JS numbers (float64)**:
 * the stored float32 mean is read back as an exact float64 value, the arithmetic
 * is float64, and the result is rounded to float32 **once**, at the write. The
 * comment on each function repeats this because it is the one rule that is easy
 * to "optimise" back into a bug.
 *
 * ## Normalization (§14.13) — the stored mean is deliberately **not** normalized
 *
 * The design text calls the session vector a "归一化均值". This module stores the
 * **plain** mean and the L2 norm in a separate `norm` column. That is not a
 * deviation from the recall definition: cosine similarity is
 *
 *     cos(a, b) = dot(a, b) / (|a| * |b|)
 *
 * so normalizing at write time and dividing at query time are mathematically
 * identical — the only difference is one divide per candidate, and storing
 * `norm` makes that divide a multiplication by a known reciprocal.
 *
 * The plain mean is also what makes the three incremental updates linear. A
 * normalized mean could not be backed out by `meanRemove` (`(m̂·n − v)/(n−1)`
 * is not the mean of the remaining vectors once `m̂` has been divided by its
 * norm); every add/remove would have to re-normalize from scratch, which is
 * exactly the "rescan the whole session" cost the design avoids.
 *
 * **Do not normalize at rest now.** If the product later requires it, the change
 * is one line in the write path (`encodeVector(mean)` → divide by `l2norm`)
 * plus storing `norm = 1`; the recall definition does not change. That change
 * must wait until round 3's recall formula is pinned, so the two sides cannot
 * disagree about which vector they are comparing.
 */

/**
 * The `meta` keys the monthly budget lives under (no table, per the card: the
 * estimate is two account-wide rows). `value` is `INTEGER` in `schema.sql`;
 * SQLite's INTEGER affinity keeps the `YYYY-MM` string intact as TEXT — the same
 * tolerance `ops-gate` relies on for `'shadow'`.
 */
export const SEMANTIC_META_KEYS = {
  tokensUsed: 'semantic_tokens_used',
  budgetMonth: 'semantic_budget_month',
  /**
   * The backfill's **parts rowid high-water mark** (T625 round 4). One integer,
   * no table: `semantic_backfill_cursor` is how many `parts` rows the background
   * embedder has already walked, so a restart continues where it stopped
   * instead of re-scanning (and re-paying for) the whole history.
   *
   * It is a *high-water mark*, not a "everything before this has a vector"
   * promise: a merge that rewrites a part's text deletes that part's vector and
   * rewinds this number to the row's rowid − 1, so the row re-enters the queue
   * (design §14.13 #2/#7). New rows always have a larger rowid, so they are
   * picked up on the next tick without any write-path statement.
   */
  backfillCursor: 'semantic_backfill_cursor',
} as const;

/**
 * The background embedder's defaults (T625 round 4, design §14.13 #7).
 *
 * The shapes are the card's, not tuning knobs: **≤500 parts per batch** (the
 * same 500-row bound the indexer uses for one segment, and the row count the
 * acceptance test measures), and a bounded number of batches per tick so one
 * call cannot monopolise the writer. Between batches the loop yields a
 * macrotask (foreground timer, T637) so a queued write goes first.
 */
export const SEMANTIC_BACKFILL = {
  /** Parts per batch: one SELECT page, one provider call, one cursor write. */
  batchRows: 500,
  /** Batches per scheduled tick; a catch-up simply takes more ticks. */
  batchesPerTick: 8,
  /** Delay before the next tick after the write path nudges the queue. */
  nudgeMs: 50,
} as const;

/** Bytes per stored float32 component. */
export const VECTOR_COMPONENT_BYTES = 4;

/** A vector the provider or a caller handed us: any array-like of numbers. */
export type NumericVector = ArrayLike<number>;

/**
 * The billing month of an ISO-8601 instant, as `YYYY-MM`.
 *
 * Deliberately **not** `new Date(iso).toISOString()`: `toISOString` is UTC, and
 * the budget is a product-visible calendar month the caller may want in its own
 * zone. Reading the intended `YYYY-MM` straight off the string keeps `now` the
 * single injected source of truth (the storage's `now` already returns the
 * caller's local instant) instead of silently converting it to UTC. A value that
 * is not a `YYYY-MM` prefix falls back to a UTC parse, then to the empty string
 * (which can never equal a real month, so the counter simply never matches).
 */
export function monthOf(iso: string): string {
  const text = String(iso);
  const direct = /^(\d{4})-(\d{2})/.exec(text);
  if (direct) return `${direct[1]}-${direct[2]}`;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** `true` when every component is a finite number (NaN / ±Infinity rejected). */
export function isFiniteVector(vec: NumericVector): boolean {
  for (let index = 0; index < vec.length; index += 1) {
    if (!Number.isFinite(vec[index])) return false;
  }
  return true;
}

/** L2 norm of a vector, computed in float64 (never `Math.hypot` per pair). */
export function l2norm(vec: NumericVector): number {
  let sum = 0;
  for (let index = 0; index < vec.length; index += 1) {
    const component = vec[index];
    sum += component * component;
  }
  return Math.sqrt(sum);
}

/** Little-endian float32 bytes — the one shape every end reads back. */
export function encodeVector(vec: NumericVector): Uint8Array {
  const bytes = new Uint8Array(vec.length * VECTOR_COMPONENT_BYTES);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < vec.length; index += 1) {
    view.setFloat32(index * VECTOR_COMPONENT_BYTES, vec[index], true);
  }
  return bytes;
}

/**
 * Decode a stored `vec` BLOB back to float32.
 *
 * The driver returns a `Uint8Array` (Node, browser wasm, RN adapters all coerce
 * a BLOB to one); an
 * `ArrayBuffer` or a plain number array is accepted too so a test double or a
 * future adapter cannot force a second copy of this function.
 */
export function decodeVector(value: unknown): Float32Array {
  const bytes =
    value instanceof Uint8Array
      ? value
      : value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : Array.isArray(value)
          ? Uint8Array.from(value)
          : null;
  if (bytes === null) {
    throw new Error('semantic: vec column is not a BLOB');
  }
  const count = Math.floor(bytes.byteLength / VECTOR_COMPONENT_BYTES);
  const out = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < count; index += 1) {
    out[index] = view.getFloat32(index * VECTOR_COMPONENT_BYTES, true);
  }
  return out;
}

/** Copy any vector into a float64 accumulator without touching float32 rounding. */
function toFloat64(vec: NumericVector): Float64Array {
  const out = new Float64Array(vec.length);
  for (let index = 0; index < vec.length; index += 1) out[index] = vec[index];
  return out;
}

/** Throw unless all vectors are the same length; the dimension is part of the key. */
function assertSameDim(reference: NumericVector, other: NumericVector): void {
  if (reference.length !== other.length) {
    throw new DimensionMismatchError(reference.length, other.length);
  }
}

/**
 * New session mean after **adding** one part:
 *
 *     mean' = (mean * n + v) / (n + 1)
 *
 * `n = 0` / a missing mean is the first part: the mean is simply `v`.
 * Float64 accumulation, one float32 rounding at the caller's write.
 */
export function meanAdd(
  mean: NumericVector | null,
  count: number,
  added: NumericVector,
): Float64Array {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (mean === null || n === 0) return toFloat64(added);
  assertSameDim(mean, added);
  const out = new Float64Array(added.length);
  for (let index = 0; index < added.length; index += 1) {
    out[index] = (mean[index] * n + added[index]) / (n + 1);
  }
  return out;
}

/**
 * New session mean after **replacing** one part's vector (`n` parts before and
 * after, since the part did not change count):
 *
 *     mean' = (mean * n - old + new) / n
 */
export function meanUpdate(
  mean: NumericVector,
  count: number,
  oldVector: NumericVector,
  newVector: NumericVector,
): Float64Array {
  const n = Math.max(1, Number.isFinite(count) ? Math.floor(count) : 1);
  assertSameDim(mean, oldVector);
  assertSameDim(mean, newVector);
  const out = new Float64Array(mean.length);
  for (let index = 0; index < mean.length; index += 1) {
    out[index] = (mean[index] * n - oldVector[index] + newVector[index]) / n;
  }
  return out;
}

/**
 * New session mean after **removing** one part (or `null` when it was the last
 * one, so the caller deletes the `session_vector` row):
 *
 *     mean' = (mean * n - old) / (n - 1)
 */
export function meanRemove(
  mean: NumericVector,
  count: number,
  removed: NumericVector,
): Float64Array | null {
  const n = Math.max(0, Number.isFinite(count) ? Math.floor(count) : 0);
  if (n <= 1) return null;
  assertSameDim(mean, removed);
  const out = new Float64Array(mean.length);
  for (let index = 0; index < mean.length; index += 1) {
    out[index] = (mean[index] * n - removed[index]) / (n - 1);
  }
  return out;
}

/** A vector component that is not finite was refused (and counted by storage). */
export class NonFiniteVectorError extends Error {
  constructor() {
    super('semantic: vector contains a non-finite component (NaN / ±Infinity)');
    this.name = 'NonFiniteVectorError';
  }
}

/**
 * The dimension of an existing row differs from the incoming vector.
 *
 * This is **not** a silent overwrite: the `(storage_key, model)` pair means one
 * dimension per model, so a different dimension is a different model contract
 * and the old vectors must be backfilled under the new one (design §14.13 #4).
 */
export class DimensionMismatchError extends Error {
  readonly storedDim: number;
  readonly incomingDim: number;

  constructor(storedDim: number, incomingDim: number) {
    super(
      `semantic: vector dim mismatch: stored ${storedDim}, incoming ${incomingDim} — ` +
        're-embed every part under the new model (design §14.13 #4); ' +
        'a different dimension is a new model, never an in-place overwrite',
    );
    this.name = 'DimensionMismatchError';
    this.storedDim = storedDim;
    this.incomingDim = incomingDim;
  }
}
