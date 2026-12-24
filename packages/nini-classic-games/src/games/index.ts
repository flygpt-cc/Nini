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
import { minesweeper } from './puzzle/minesweeper.ts';
import { g2048 } from './puzzle/2048.ts';
import { sudoku } from './puzzle/sudoku.ts';
import { sokoban } from './puzzle/sokoban.ts';
import { snake } from './arcade/snake.ts';
import { tileFall } from './arcade/tile-fall.ts';
import { breakout } from './arcade/breakout.ts';
import { wordGuess } from './word/word-guess.ts';
import { rockPaperScissors } from './casual/rock-paper-scissors.ts';
import { connectFour } from './board/connect-four.ts';
import { checkers } from './board/checkers.ts';
import { nineMensMorris } from './board/nine-mens-morris.ts';
import { dotsAndBoxes } from './board/dots-and-boxes.ts';
import { nim } from './board/nim.ts';
import { hex } from './board/hex.ts';
import { pong } from './arcade/pong.ts';
import { invaders } from './arcade/invaders.ts';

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
  klHitToAction,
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
  t24HitToAction,
  t24Replay,
} from './cards/twenty-four.ts';
export type { MemAction, MemState } from './cards/memory.ts';
export {
  MEM_META,
  MEM_SHAPES,
  MEM_SYMBOLS,
  memCols,
  memHitToAction,
  memReplay,
  memRows,
} from './cards/memory.ts';

export { minesweeper } from './puzzle/minesweeper.ts';
export type { MsAction, MsState } from './puzzle/minesweeper.ts';
export { MS_META, MS_SHAPES, msHitToAction, msIndex, msLayout, msNeighbors, msReplay } from './puzzle/minesweeper.ts';

export { g2048 } from './puzzle/2048.ts';
export type { G2Action, G2State, SlideDir } from './puzzle/2048.ts';
export {
  G2_DIRS,
  G2_META,
  G2_TARGET,
  g2CanMove,
  g2HasTarget,
  g2HitToAction,
  g2Hint,
  g2MergeLine,
  g2Replay,
  g2Size,
  g2Slide,
  g2Spawn,
} from './puzzle/2048.ts';

export { sudoku } from './puzzle/sudoku.ts';
export type { SudokuAction, SudokuState } from './puzzle/sudoku.ts';
export {
  SU_BOX,
  SU_CELLS,
  SU_MAX_MISTAKES,
  SU_META,
  SU_N,
  suCountSolutions,
  suDig,
  suEmptyCells,
  suFillSolution,
  suHitToAction,
  suHoles,
  suPeers,
  suReplay,
  suValidGrid,
} from './puzzle/sudoku.ts';

export { sokoban } from './puzzle/sokoban.ts';
export type { SkAction, SkDir, SkHistoryEntry, SkLevel, SkParsed, SkState } from './puzzle/sokoban.ts';
export {
  SK_BANDS,
  SK_DIRS,
  SK_DIR_ORDER,
  SK_LEVELS,
  SK_META,
  SK_SOLUTIONS,
  skAdvance,
  skFromLevel,
  skHitToAction,
  skHint,
  skLevelFor,
  skOnGoal,
  skParse,
  skReplay,
  skSolved,
  skView,
} from './puzzle/sokoban.ts';

export { snake } from './arcade/snake.ts';
export type { SnAction, SnDir, SnState } from './arcade/snake.ts';
export {
  SN_COLS,
  SN_DIRS,
  SN_DIR_ORDER,
  SN_FOOD_SCORE,
  SN_META,
  SN_OPPOSITE,
  SN_ROWS,
  SN_START_LEN,
  SN_TICK_MS,
  snCreate,
  snFreeCells,
  snHeading,
  snHint,
  snHitToAction,
  snLegalTurns,
  snNextRng,
  snOutcome,
  snPlaceFood,
  snReduce,
  snReplay,
  snSafeTurns,
  snStep,
  snView,
} from './arcade/snake.ts';

export {
  tileFall,
  TF_META,
  TF_BASE,
  TF_BASE_TICK_MS,
  TF_BOX,
  TF_COLORS,
  TF_COLS,
  TF_HARD_DROP_SCORE,
  TF_HINT_ACTIONS,
  TF_KICKS,
  TF_LINES_PER_LEVEL,
  TF_LINE_SCORES,
  TF_MAX_LEVEL,
  TF_MIN_TICK_MS,
  TF_ROTS,
  TF_ROWS,
  TF_SHAPES,
  TF_SOFT_DROP_SCORE,
  TF_STEP_MS,
  tfCreate,
  tfDrawBag,
  tfFits,
  tfHint,
  tfHitToAction,
  tfLandBoard,
  tfLock,
  tfNextRng,
  tfOutcome,
  tfPieceCells,
  tfReduce,
  tfReplay,
  tfRoughness,
  tfSpawnPiece,
  tfSpawn,
  tfTickMs,
  tfView,
} from './arcade/tile-fall.ts';

export type { TfAction, TfPiece, TfShape, TfState } from './arcade/tile-fall.ts';

export { breakout } from './arcade/breakout.ts';
export type { BrAction, BrBall, BrState } from './arcade/breakout.ts';
export {
  BR_BALL_COLOR,
  BR_BASE_TICK_MS,
  BR_BRICK_SCORES,
  BR_BRICK_W,
  BR_BRICK_X0,
  BR_BRICK_Y0,
  BR_COLORS,
  BR_COLS,
  BR_LAYOUTS,
  BR_LEVEL_STEP_MS,
  BR_LIVES,
  BR_META,
  BR_MIN_TICK_MS,
  BR_PADDLE_COLOR,
  BR_PADDLE_W,
  BR_ROWS,
  brAttach,
  brCountBricks,
  brCreate,
  brHint,
  brHitToAction,
  brLandingX,
  brLoadBricks,
  brOutcome,
  brReduce,
  brReplay,
  brTickMs,
  brView,
} from './arcade/breakout.ts';

export type { WgAction, WgMark, WgState } from './word/word-guess.ts';
export {
  WG_LEN,
  WG_MAX_GUESSES,
  WG_META,
  wordGuess,
  wgCreate,
  wgFeedback,
  wgHitToAction,
  wgHint,
  wgKeyStates,
  wgOutcome,
  wgReduce,
  wgReplay,
  wgView,
} from './word/word-guess.ts';

export type { RpsAction, RpsMove, RpsResult, RpsRound, RpsState } from './casual/rock-paper-scissors.ts';
export {
  RPS_LABELS,
  RPS_LABEL_ZH,
  RPS_MAX_PLAYS,
  RPS_MAX_ROUNDS,
  RPS_META,
  RPS_MOVES,
  RPS_TARGET,
  rockPaperScissors,
  rpsAiPick,
  rpsCounter,
  rpsCreate,
  rpsHitToAction,
  rpsJudge,
  rpsNextRng,
  rpsOutcome,
  rpsReduce,
  rpsReplay,
  rpsTrend,
  rpsView,
} from './casual/rock-paper-scissors.ts';

export * from './board/connect-four.ts';
export * from './board/checkers.ts';
export { pong } from './arcade/pong.ts';
export type { PgAction, PgDir, PgState } from './arcade/pong.ts';
export {
  PG_AI_EVERY,
  PG_COLS,
  PG_META,
  PG_PAD_LEN,
  PG_ROWS,
  PG_TICK_EVERY,
  PG_WIN,
  pgCreate,
  pgHint,
  pgHitToAction,
  pgNextRng,
  pgOutcome,
  pgReduce,
  pgReplay,
  pgView,
} from './arcade/pong.ts';

export * from './board/nine-mens-morris.ts';
export * from './board/dots-and-boxes.ts';
export * from './board/nim.ts';
export * from './board/hex.ts';
export * from './arcade/invaders.ts';

export const GAMES: readonly AnyGameSpec[] = [
  ticTacToe as unknown as AnyGameSpec,
  gomoku as unknown as AnyGameSpec,
  reversi as unknown as AnyGameSpec,
  klondike as unknown as AnyGameSpec,
  memory as unknown as AnyGameSpec,
  twentyFour as unknown as AnyGameSpec,
  minesweeper as unknown as AnyGameSpec,
  g2048 as unknown as AnyGameSpec,
  sudoku as unknown as AnyGameSpec,
  sokoban as unknown as AnyGameSpec,
  snake as unknown as AnyGameSpec,
  tileFall as unknown as AnyGameSpec,
  breakout as unknown as AnyGameSpec,
  wordGuess as unknown as AnyGameSpec,
  rockPaperScissors as unknown as AnyGameSpec,
  connectFour as unknown as AnyGameSpec,
  checkers as unknown as AnyGameSpec,
  nineMensMorris as unknown as AnyGameSpec,
  dotsAndBoxes as unknown as AnyGameSpec,
  nim as unknown as AnyGameSpec,
  hex as unknown as AnyGameSpec,
  pong as unknown as AnyGameSpec,
  invaders as unknown as AnyGameSpec,
];
