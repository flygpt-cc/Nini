/**
 * Deterministic randomness.
 *
 * The design (§2.3, §3.3) allows exactly one random source: `roll`, seeded from
 * the run seed + turn. We make the whole thing a pure function of
 * `(seed, turn, counter)` instead of a mutable PRNG object, so:
 *   - the same seed + same inputs reproduce the same dice forever;
 *   - the counter lives in `GameState.rng`, i.e. inside the save snapshot;
 *   - replay never needs to re-seed or remember hidden generator state.
 */

import { sha256Bytes } from './sha256';

export function randomUint32(seed: number, turn: number, counter: number): number {
  const chunk = new Uint8Array(16);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, seed >>> 0, false);
  view.setUint32(4, turn >>> 0, false);
  view.setUint32(8, counter >>> 0, false);
  view.setUint32(12, 0x9e3779b9, false);
  const digest = sha256Bytes(chunk);
  return ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
}

export interface DiceRoll {
  dice: number[];
  total: number;
  counter: number;
}

export function rollDice(
  seed: number,
  turn: number,
  counter: number,
  count: number,
  sides: number,
): DiceRoll {
  const dice: number[] = [];
  let total = 0;
  let at = counter;
  for (let i = 0; i < count; i += 1) {
    const value = 1 + (randomUint32(seed, turn, at) % sides);
    dice.push(value);
    total += value;
    at += 1;
  }
  return { dice, total, counter: at };
}
