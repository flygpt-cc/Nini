/**
 * Registry of every classic game. `classic-catalog` reads `meta` from these
 * specs — never hand-maintain a separate game list.
 *
 * Games land here as they are implemented (C100-101..115 for M1). The cast to
 * `AnyGameSpec` is the one place type erasure is allowed: the catalog, session
 * and render APIs are generic over each spec's own state type.
 */
import type { AnyGameSpec } from '../kernel/types.ts';
import { ticTacToe } from './board/tic-tac-toe.ts';

export { ticTacToe } from './board/tic-tac-toe.ts';
export type { TttAction, TttMark, TttState } from './board/tic-tac-toe.ts';
export { TTT_CELLS, TTT_META, TTT_SIZE, tttEmptyCells, tttHitToAction, tttReplay, tttWinner } from './board/tic-tac-toe.ts';

export const GAMES: readonly AnyGameSpec[] = [ticTacToe as unknown as AnyGameSpec];
