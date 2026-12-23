/**
 * Deterministic PRNG for classic games: mulberry32 seeded from a 32-bit int.
 * Pure within the kernel layer — no `Math.random`.
 */

export interface Rng {
  /** Next float in [0, 1). */
  next(): number;
  /** Next integer in [0, maxExclusive). */
  int(maxExclusive: number): number;
  /** Inclusive integer range [min, max]. */
  range(min: number, max: number): number;
  /** True with probability p (0..1). */
  chance(p: number): boolean;
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(maxExclusive: number): number {
      if (!(maxExclusive > 0)) throw new RangeError('rng.int: maxExclusive must be > 0');
      return Math.floor(next() * maxExclusive);
    },
    range(min: number, max: number): number {
      if (max < min) throw new RangeError('rng.range: max must be >= min');
      return min + Math.floor(next() * (max - min + 1));
    },
    chance(p: number): boolean {
      return next() < p;
    },
  };
}

/** Fisher–Yates shuffle into a new array (the input is not mutated). */
export function shuffle<T>(items: readonly T[], rng: Rng): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = rng.int(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
