/**
 * `semantic-fusion` (application) — the **pure, SQL-free** half of hybrid
 * retrieval (design §14.13, T625 round 3).
 *
 * Two jobs and nothing else:
 *
 *   1. **ranking** — the cosine of a stored vector against a query vector, and
 *      the two rules the recall definition depends on (skip an empty vector;
 *      never compare two dimensions);
 *   2. **fusion** — Reciprocal Rank Fusion, `score(d) = Σ_i 1/(k + rank_i(d))`
 *      with `k = 60` (§14.13 #5).
 *
 * No executor, no SQL, no clock, no network, no platform global. The storage
 * adapter (`infrastructure/storage-sqlite.ts`) is the only caller: it reads the
 * BLOBs, this module turns them into an order, and the adapter turns the order
 * into `SearchHit`s.
 *
 * ## Why RRF and not a weighted score sum
 *
 * `bm25()` is negative and unbounded, cosine is in `[-1, 1]`: no fixed weight
 * can make the two comparable, and every attempt ends up tuned to one corpus.
 * RRF only uses each list's **rank**, so the two scores never have to be put on
 * the same axis, and a hit that is #1 in either list cannot be pushed out by a
 * mediocre-but-repeated hit (§14.13 #5, the reason the card names RRF).
 *
 * ## Why float64, and why the tie-break is the key
 *
 * The vectors are float32 on disk (half the bytes, enough precision for recall);
 * every dot product here accumulates in JS numbers (float64). Same rule as
 * `semantic-vectors`: one rounding, at the write, never in the arithmetic.
 *
 * "Same score" is a real case — two documents that each appear in one list at
 * the same rank have the *same* RRF score, and two documents that appear in both
 * lists at ranks `(1,2)` and `(2,1)` differ only in float summation order. So
 * the sort is `score` desc **then `key` asc**, with a tolerance that treats
 * `|Δ| <= 1e-12` as a tie, and the key comparison is code-unit order (`<` / `>`),
 * not `localeCompare` — a locale-aware comparison would order the same two keys
 * differently on Node, Hermes and the browser, and the card's "三端一致" would
 * be false on exactly the pages where it matters.
 */

import type { NumericVector } from './semantic-vectors';

/**
 * The RRF constant (§14.13 #5). `k = 60` is the value the literature uses and
 * the card pins; it makes rank 1 worth `1/61 ≈ 0.01639` and rank 60 exactly
 * half of that, which is why a single strong list cannot swamp a document that
 * both lists agree on.
 */
export const RRF_K = 60;

/**
 * How many sessions the first recall level keeps (§14.13 #5, the card's K=20).
 *
 * This is the number that keeps the second level off a full scan: 868 sessions ×
 * 384 dims ≈ 1.3 MB of session vectors is a cheap host scan, and 20 sessions'
 * parts is a bounded key set. Raising it widens recall and the candidate set
 * linearly; it is a product knob, not a constant to "tune" by accident.
 */
export const SEMANTIC_TOP_SESSIONS = 20;

/**
 * Two RRF sums that differ by less than this are **the same score** for ordering
 * purposes: they differ only in the order two identical reciprocals were added
 * (`1/61 + 1/62` vs `1/62 + 1/61`), which is float32-style noise in a float64
 * sum, never a real ranking difference.
 */
export const FUSION_EPSILON = 1e-12;

/** One candidate handed to `rankCandidates`: its key, its dim, and `dot(q, v)`. */
export interface CosineCandidate {
  /** Stable identity of the row — the `storage_key` for a part. */
  key: string;
  /** The stored dimension; a candidate of another dimension is skipped. */
  dim: number;
  /** `dot(query, stored)`, already accumulated in float64 by the caller. */
  dot: number;
  /** The stored L2 norm (`norm` column), so no square root is recomputed. */
  norm: number;
}

/** A ranked candidate: `rank` is 1-based, 1 = highest cosine. */
export interface RankedCandidate {
  key: string;
  /** The cosine itself (`dot / (|q| * |v|)`), the tie-breaker for equal dots. */
  score: number;
  rank: number;
}

/** One fused document: the reciprocal-rank sum and the rank it had per list. */
export interface FusedCandidate {
  key: string;
  /** `Σ 1/(k + rank)` over the lists the key appears in. */
  score: number;
  /** 1-based rank in the keyword list, or `null` when the keyword side missed it. */
  keywordRank: number | null;
  /** 1-based rank in the semantic list, or `null` when the semantic side missed it. */
  semanticRank: number | null;
}

/**
 * Dot product of two vectors, in float64.
 *
 * The length is the caller's contract: `rankCandidates` has already dropped the
 * candidates whose `dim` differs from the query's, so the loop can trust
 * `b.length === a.length` — but it still bounds itself by `a.length` and
 * ignores an over-long `b`, because a truncated read is a data defect and not a
 * reason to throw inside a search.
 */
export function dotProduct(a: NumericVector, b: NumericVector): number {
  const length = Math.min(a.length, b.length);
  let sum = 0;
  for (let index = 0; index < length; index += 1) sum += a[index] * b[index];
  return sum;
}

/**
 * Cosine from a dot and two stored norms (§14.13: the stored mean is **not**
 * pre-normalized, so this divide is where normalization happens).
 *
 * An empty vector has `norm = 0`; dividing by it is `NaN`, which would then
 * poison every comparison. Such a candidate is not a match at all, so it scores
 * `0` — and `rankCandidates` drops it before ranking, which is the real guard.
 */
export function cosineOf(dot: number, normA: number, normB: number): number {
  if (!Number.isFinite(dot) || !Number.isFinite(normA) || !Number.isFinite(normB)) return 0;
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (normA * normB);
}

/**
 * Cosine ranking, best first, ranks 1-based.
 *
 * Skips — before ranking, so they cannot occupy a rank:
 *
 *   - a candidate whose `dim` differs from the query's (§14.13 #4: a different
 *     dimension is a different model, and the two are never compared);
 *   - an empty vector (`norm <= 0`) or a non-finite `dot`/`norm`;
 *   - a `NaN` cosine.
 *
 * **The sort key is the cosine, never the raw dot.** `cos = dot / (|q|·|v|)`, so
 * a dot is only monotone in cosine at a *fixed* `|v|` — sorting by dot ranks a
 * long vector that points slightly off above a short one that points exactly at
 * the query. (Measured in this round: with random session means, sorting by dot
 * put a cosine-0.98 session above the cosine-1.0 one.) One divide per candidate
 * buys correctness; `norm` is stored so no square root is recomputed.
 *
 * Equal cosines are ordered by `key` ascending (code-unit), which is what makes
 * the result independent of insertion order and identical on all three ends.
 */
export function rankCandidates(
  queryDim: number,
  queryNorm: number,
  candidates: readonly CosineCandidate[],
): RankedCandidate[] {
  const scored: Array<{ key: string; score: number }> = [];
  for (const candidate of candidates) {
    if (candidate.dim !== queryDim) continue;
    if (!Number.isFinite(candidate.norm) || candidate.norm <= 0) continue;
    if (!Number.isFinite(candidate.dot)) continue;
    const score = cosineOf(candidate.dot, candidate.norm, queryNorm);
    if (!Number.isFinite(score)) continue;
    scored.push({ key: candidate.key, score });
  }
  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return compareKeys(a.key, b.key);
  });
  return scored.map((entry, index) => ({
    key: entry.key,
    score: entry.score,
    rank: index + 1,
  }));
}

/** Code-unit compare: identical on Node, Hermes and the browser (no locale). */
export function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** `1 / (k + rank)`; the one formula RRF is made of. */
export function reciprocalRank(rank: number, k: number = RRF_K): number {
  if (!Number.isFinite(rank) || rank < 1) return 0;
  return 1 / (k + rank);
}

/**
 * Reciprocal Rank Fusion of two ranked key lists.
 *
 * Both inputs are **best-first and duplicate-free** (the caller's ranking owns
 * that invariant); a rank is the 1-based index. The output is the union, sorted
 * by `score` desc and `key` asc on a tie, so the result is a total order that
 * does not depend on which list a document was inserted from.
 *
 * The accumulation order is fixed (keyword first, then semantic) so one document
 * always sums its reciprocals in the same order; `FUSION_EPSILON` then absorbs
 * the case where two *different* documents reach the same total by adding the
 * same two numbers in the opposite order.
 */
export function fuseRrf(
  keyword: readonly string[],
  semantic: readonly string[],
  k: number = RRF_K,
): FusedCandidate[] {
  const fused = new Map<string, FusedCandidate>();
  const add = (keys: readonly string[], side: 'keyword' | 'semantic'): void => {
    keys.forEach((key, index) => {
      const rank = index + 1;
      const entry = fused.get(key) ?? { key, score: 0, keywordRank: null, semanticRank: null };
      entry.score += reciprocalRank(rank, k);
      if (side === 'keyword') entry.keywordRank = rank;
      else entry.semanticRank = rank;
      fused.set(key, entry);
    });
  };
  add(keyword, 'keyword');
  add(semantic, 'semantic');
  return [...fused.values()].sort((a, b) => {
    if (Math.abs(a.score - b.score) > FUSION_EPSILON) return b.score - a.score;
    return compareKeys(a.key, b.key);
  });
}

/**
 * Which side(s) produced a fused document — the `match` field of a hit.
 *
 * `both` is not decoration: it is the one value that says "the two retrievers
 * agree", which is the signal a UI (or a later reranker) actually wants.
 */
export function matchOf(
  entry: Pick<FusedCandidate, 'keywordRank' | 'semanticRank'>,
): 'keyword' | 'semantic' | 'both' {
  if (entry.keywordRank !== null && entry.semanticRank !== null) return 'both';
  return entry.semanticRank !== null ? 'semantic' : 'keyword';
}
