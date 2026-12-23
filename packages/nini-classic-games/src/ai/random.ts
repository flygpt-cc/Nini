import { createRng } from '../kernel/rng.ts';
import type { MiniGame } from './types.ts';

/** Uniform random legal move (deterministic for a given seed). */
export function randomMove<S, M>(game: MiniGame<S, M>, state: S, seed: number): M | null {
  const moves = game.moves(state);
  if (moves.length === 0) return null;
  return moves[createRng(seed).int(moves.length)];
}
