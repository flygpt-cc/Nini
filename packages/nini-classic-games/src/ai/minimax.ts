import { hashState } from '../kernel/hash.ts';
import type { MiniGame, SearchOptions, SearchResult } from './types.ts';

interface TTEntry {
  depth: number;
  score: number;
  flag: 'exact' | 'lower' | 'upper';
}

/**
 * Negamax alpha-beta with iterative deepening and a transposition table.
 *
 * `moves` are tried in the order the game returns them; a game that wants good
 * pruning should return promising moves first. The search aborts on the time
 * budget and returns the best move from the last *completed* depth.
 */
export function minimaxSearch<S, M>(
  game: MiniGame<S, M>,
  rootState: S,
  opts: SearchOptions,
): SearchResult<M> {
  const now = opts.now ?? (() => Date.now());
  const budget = opts.timeBudgetMs ?? 300;
  const started = now();
  const table = new Map<string, TTEntry>();
  let nodes = 0;
  let aborted = false;
  let bestMove: M | null = null;
  let bestScore = 0;
  let completedDepth = 0;

  const overBudget = (): boolean => {
    if ((nodes & 255) !== 0) return false;
    if (now() - started <= budget) return false;
    aborted = true;
    return true;
  };

  // `ply` = plies since the root; `depth` = plies still allowed in this iteration.
  const search = (state: S, depth: number, ply: number, alpha: number, beta: number): number => {
    nodes += 1;
    if (overBudget()) return 0;
    const moves = game.moves(state);
    if (depth <= 0 || moves.length === 0 || game.terminal(state)) return game.evaluate(state, ply);
    const key = hashState(state);
    const hit = table.get(key);
    if (hit && hit.depth >= depth) {
      if (hit.flag === 'exact') return hit.score;
      if (hit.flag === 'lower' && hit.score > alpha) alpha = hit.score;
      else if (hit.flag === 'upper' && hit.score < beta) beta = hit.score;
      if (alpha >= beta) return hit.score;
    }
    const alphaStart = alpha;
    let best = -Infinity;
    for (const move of moves) {
      const score = -search(game.apply(state, move), depth - 1, ply + 1, -beta, -alpha);
      if (aborted) return 0;
      if (score > best) best = score;
      if (best > alpha) alpha = best;
      if (alpha >= beta) break;
    }
    const flag: TTEntry['flag'] = best <= alphaStart ? 'upper' : best >= beta ? 'lower' : 'exact';
    table.set(key, { depth, score: best, flag });
    return best;
  };

  const rootMoves = game.moves(rootState);
  if (rootMoves.length === 0 || game.terminal(rootState)) {
    const s = game.evaluate(rootState, 0);
    return { move: null, score: s === 0 ? 0 : s, depth: 0, nodes, elapsedMs: now() - started, aborted: false };
  }

  for (let depth = 1; depth <= opts.maxDepth; depth += 1) {
    let alpha = -Infinity;
    let iterBest: M | null = null;
    let iterScore = -Infinity;
    for (const move of rootMoves) {
      const score = -search(game.apply(rootState, move), depth - 1, 1, -Infinity, -alpha);
      if (aborted) break;
      if (iterBest === null || score > iterScore) {
        iterBest = move;
        iterScore = score;
      }
      if (score > alpha) alpha = score;
    }
    if (aborted) break;
    bestMove = iterBest;
    bestScore = iterScore === 0 ? 0 : iterScore; // never leak -0
    completedDepth = depth;
  }

  return {
    move: bestMove,
    score: bestScore,
    depth: completedDepth,
    nodes,
    elapsedMs: now() - started,
    aborted,
  };
}
