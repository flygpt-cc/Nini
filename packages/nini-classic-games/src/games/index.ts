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
import { gomoku } from './board/gomoku.ts';
import { reversi } from './board/reversi.ts';
import { klondike } from './cards/klondike.ts';
import { memory } from './cards/memory.ts';
import { twentyFour } from './cards/twenty-four.ts';

export { ticTacToe } from './board/tic-tac-toe.ts';
export type { TttAction, TttMark, TttState } from './board/tic-tac-toe.ts';
export { TTT_CELLS, TTT_META, TTT_SIZE, tttEmptyCells, tttHitToAction, tttReplay, tttWinner } from './board/tic-tac-toe.ts';

export { gomoku } from './board/gomoku.ts';
export type { GmAction, GmMark, GmState } from './board/gomoku.ts';
export {
  GM_CELLS,
  GM_META,
  GM_SIZE,
  GM_WIN,
  gmBestMove,
  gmEmptyCells,
  gmFinished,
  gmHitToAction,
  gmInGrid,
  gmOther,
  gmPointValue,
  gmReplay,
  gmRun,
} from './board/gomoku.ts';

export { reversi } from './board/reversi.ts';
export type { RevAction, RevMark, RevState } from './board/reversi.ts';
export {
  REV_CELLS,
  REV_META,
  REV_SIZE,
  revCount,
  revFlips,
  revHitToAction,
  revInitial,
  revLegalMoves,
  revOther,
  revReplay,
} from './board/reversi.ts';

export { klondike } from './cards/klondike.ts';
export type { KlAction, KlCard, KlRef, KlState, KlZone } from './cards/klondike.ts';
export {
  KL_META,
  KL_ORDER,
  KL_RANKS,
  KL_SUITS,
  klCanFound,
  klCanStack,
  klCandidates,
  klDrawCount,
  klIsRed,
  klRank,
  klReplay,
  klSuit,
  klTableauRunLen,
} from './cards/klondike.ts';

export { memory } from './cards/memory.ts';
export { twentyFour } from './cards/twenty-four.ts';
export type { Op, Rat, T24Action, T24State } from './cards/twenty-four.ts';
export {
  T24_META,
  T24_OPS,
  canMake24,
  dealNumbers,
  rat,
  ratIs24,
  ratOp,
  ratText,
  t24Hint,
  t24Replay,
} from './cards/twenty-four.ts';
export type { MemAction, MemState } from './cards/memory.ts';
export {
  MEM_META,
  MEM_SHAPES,
  MEM_SYMBOLS,
  memCols,
  memReplay,
  memRows,
} from './cards/memory.ts';

export const GAMES: readonly AnyGameSpec[] = [
  ticTacToe as unknown as AnyGameSpec,
  gomoku as unknown as AnyGameSpec,
  reversi as unknown as AnyGameSpec,
  klondike as unknown as AnyGameSpec,
  memory as unknown as AnyGameSpec,
  twentyFour as unknown as AnyGameSpec,
];
