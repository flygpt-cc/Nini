import type { MiniGame } from './types.ts';

/**
 * One-ply lookahead: pick the move whose resulting position scores best for
 * the mover (the child's score is negated, since `evaluate` is from the
 * perspective of the player to move there; the child sits at ply 1).
 */
export function greedyMove<S, M>(game: MiniGame<S, M>, state: S): M | null {
  const moves = game.moves(state);
  if (moves.length === 0) return null;
  let best: M | null = null;
  let bestScore = -Infinity;
  for (const move of moves) {
    const score = -game.evaluate(game.apply(state, move), 1);
    if (score > bestScore) {
      bestScore = score;
      best = move;
    }
  }
  return best;
}
