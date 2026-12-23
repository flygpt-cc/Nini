import { createRng } from '../kernel/rng.ts';
import type { Difficulty } from '../kernel/types.ts';
import { greedyMove } from './greedy.ts';
import { minimaxSearch } from './minimax.ts';
import { AI_LEVELS } from './types.ts';
import type { MiniGame } from './types.ts';

export type ChooseUsed = 'none' | 'random' | 'greedy' | 'search';

export interface ChooseResult<M> {
  move: M | null;
  used: ChooseUsed;
  nodes: number;
  elapsedMs: number;
}

/**
 * Pick a move for AI level 1..3: easy sometimes blunders (jitter), normal and
 * hard run the alpha-beta search within the level's time budget (<= 300 ms).
 */
export function chooseMove<S, M>(
  game: MiniGame<S, M>,
  state: S,
  level: Difficulty,
  seed = 1,
  now?: () => number,
): ChooseResult<M> {
  const moves = game.moves(state);
  if (moves.length === 0) return { move: null, used: 'none', nodes: 0, elapsedMs: 0 };
  const cfg = AI_LEVELS[level] ?? AI_LEVELS[1];
  const rng = createRng(seed >>> 0);
  if (cfg.jitter > 0 && rng.chance(cfg.jitter)) {
    return { move: moves[rng.int(moves.length)], used: 'random', nodes: 0, elapsedMs: 0 };
  }
  if (cfg.maxDepth <= 1) {
    return { move: greedyMove(game, state), used: 'greedy', nodes: 0, elapsedMs: 0 };
  }
  const r = minimaxSearch(game, state, { maxDepth: cfg.maxDepth, timeBudgetMs: cfg.timeBudgetMs, now });
  return { move: r.move, used: 'search', nodes: r.nodes, elapsedMs: r.elapsedMs };
}
