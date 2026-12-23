/**
 * classic-ai — search utilities shared by every game with an AI opponent.
 *
 * A game exposes an abstract `MiniGame`: legal moves, apply, a terminal test
 * and an `evaluate` that scores from the perspective of the player to move
 * (negamax convention: higher is better for the player whose turn it is).
 */
import type { Difficulty } from '../kernel/types.ts';

export interface MiniGame<S, M> {
  /** Legal moves for the player to move in `state` ([] when the game is over). */
  moves(state: S): readonly M[];
  apply(state: S, move: M): S;
  /**
   * Negamax convention: score for the player to move (higher is better).
   * `ply` is the distance from the search root (0 at the root position): a
   * game returns `WIN - ply` for a win so the search prefers the *faster* win,
   * and `-WIN + ply` for a loss so it prefers the slower one.
   */
  evaluate(state: S, ply: number): number;
  /** True when the game is over — must agree with `moves()` being empty. */
  terminal(state: S): boolean;
}

export interface SearchOptions {
  maxDepth: number;
  /** Soft budget in milliseconds; the search aborts and returns the last completed depth. */
  timeBudgetMs?: number;
  /** Injectable clock (tests use a fake one). Defaults to Date.now. */
  now?: () => number;
}

export interface SearchResult<M> {
  move: M | null;
  score: number;
  /** Depth of the last *completed* iteration. */
  depth: number;
  nodes: number;
  elapsedMs: number;
  /** True when the time budget cut the search short. */
  aborted: boolean;
}

export interface AiLevel {
  name: string;
  /** Iterative-deepening cap. */
  maxDepth: number;
  /** Soft time budget for the whole move — also keeps the UI responsive. */
  timeBudgetMs: number;
  /** Random blunder rate for the easy levels (0 = perfect play). */
  jitter: number;
}

export const AI_LEVELS: Readonly<Record<Difficulty, AiLevel>> = {
  1: { name: 'easy', maxDepth: 1, timeBudgetMs: 40, jitter: 0.35 },
  2: { name: 'normal', maxDepth: 3, timeBudgetMs: 120, jitter: 0.1 },
  3: { name: 'hard', maxDepth: 8, timeBudgetMs: 300, jitter: 0 },
};

export const MAX_MOVE_BUDGET_MS = 300;
