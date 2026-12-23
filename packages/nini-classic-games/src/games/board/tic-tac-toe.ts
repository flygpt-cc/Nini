/**
 * C100-101 井字棋 / Tic-Tac-Toe — the reference `GameSpec` for classic-100.
 *
 * Pure data + pure functions: `cells` is a flat 9-string array inside a state
 * that survives a JSON round-trip, so save / undo / replay / daily seeds work
 * with zero extra machinery. The human plays `x` and always moves first.
 *
 * `place` is the only player action; in `vs-ai` mode the shell asks `spec.ai`
 * for the `o` reply and applies it through the same `reduce`.
 */
import { chooseMove } from '../../ai/choose.ts';
import type { MiniGame } from '../../ai/types.ts';
import type {
  Action,
  CreateOptions,
  Difficulty,
  GameEvent,
  GameMeta,
  GameSpec,
  Mode,
  Outcome,
  StepResult,
  View,
} from '../../kernel/types.ts';

export const TTT_SIZE = 3;
export const TTT_CELLS = TTT_SIZE * TTT_SIZE;

export type TttMark = 'x' | 'o';

export interface TttState {
  /** Row-major, `''` for an empty cell. */
  cells: string[];
  turn: TttMark;
  winner: TttMark | null;
  /** Indices of the winning line (null until someone wins). */
  winLine: number[] | null;
  /** Indices played, in order — the replay log. */
  moves: number[];
  mode: Mode;
  difficulty: Difficulty;
}

export interface TttAction extends Action {
  kind: 'place';
  index: number;
}

export const TTT_META: GameMeta = {
  id: 'tic-tac-toe',
  slug: 'tic-tac-toe',
  titleZh: '井字棋',
  titleEn: 'Tic-Tac-Toe',
  family: 'board',
  tags: ['classic', 'quick', 'turn-based'],
  players: 2,
  modes: ['solo', 'hotseat', 'vs-ai'],
  durationMin: 2,
  difficulty: 1,
  icon: 'ttt-grid',
  version: 1,
};

const LINES: readonly (readonly [number, number, number])[] = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

function lineThrough(cells: readonly string[], mark: string): number[] | null {
  for (const [a, b, c] of LINES) {
    if (cells[a] === mark && cells[b] === mark && cells[c] === mark) return [a, b, c];
  }
  return null;
}

function isFull(cells: readonly string[]): boolean {
  return cells.every((v) => v !== '');
}

/** The mark that owns a completed line in `cells`, or null. */
export function tttWinner(cells: readonly string[]): { mark: TttMark; line: number[] } | null {
  for (const mark of ['x', 'o'] as const) {
    const line = lineThrough(cells, mark);
    if (line) return { mark, line };
  }
  return null;
}

export function tttEmptyCells(cells: readonly string[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < TTT_CELLS; i += 1) if ((cells[i] ?? '') === '') out.push(i);
  return out;
}

function placeAt(state: TttState, index: number, mark: TttMark): TttState {
  const cells = [...state.cells];
  cells[index] = mark;
  const won = tttWinner(cells);
  return {
    ...state,
    cells,
    turn: mark === 'x' ? 'o' : 'x',
    winner: won ? won.mark : null,
    winLine: won ? won.line : null,
    moves: [...state.moves, index],
  };
}

function create(seed: number, opts: CreateOptions): TttState {
  // No randomness in tic-tac-toe; `seed` is kept by the session, not the state.
  void seed;
  return {
    cells: Array.from({ length: TTT_CELLS }, () => ''),
    turn: 'x',
    winner: null,
    winLine: null,
    moves: [],
    mode: opts.mode,
    difficulty: opts.difficulty,
  };
}

/** Replay a move log into a state — used by tests and by the share card. */
export function tttReplay(
  moves: readonly number[],
  opts: { mode?: Mode; difficulty?: Difficulty } = {},
): TttState {
  let state = create(0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 1 });
  for (const index of moves) {
    const step = reduce(state, { kind: 'place', index });
    if (step.invalid) break;
    state = step.state;
  }
  return state;
}

function reduce(state: TttState, action: TttAction): StepResult<TttState> {
  const events: GameEvent[] = [];
  if (!action || action.kind !== 'place') return { state, events, invalid: true };
  if (state.winner !== null || isFull(state.cells)) return { state, events, invalid: true };
  const index = action.index;
  if (!Number.isInteger(index) || index < 0 || index >= TTT_CELLS) return { state, events, invalid: true };
  if (state.cells[index] !== '') return { state, events, invalid: true };
  const next = placeAt(state, index, state.turn);
  events.push({ kind: 'place', index, mark: state.turn });
  if (next.winner) events.push({ kind: 'win', mark: next.winner, line: next.winLine });
  else if (isFull(next.cells)) events.push({ kind: 'draw' });
  return { state: next, events };
}

function outcome(state: TttState): Outcome | null {
  if (state.winner === null) {
    return isFull(state.cells) ? { result: 'draw', score: 50 } : null;
  }
  if (state.mode === 'vs-ai') {
    // The human is `x`.
    return state.winner === 'x'
      ? { result: 'win', score: 100, detail: state.winLine?.join(',') }
      : { result: 'lose', score: 0, detail: state.winLine?.join(',') };
  }
  return { result: 'win', score: 100, detail: state.winner };
}

function view(state: TttState): View {
  const pieces = [];
  for (let i = 0; i < TTT_CELLS; i += 1) {
    const v = state.cells[i];
    if (v === '') continue;
    pieces.push({
      x: i % TTT_SIZE,
      y: Math.floor(i / TTT_SIZE),
      // Palette keys, never raw colours: the renderer resolves them per theme.
      color: v === 'x' ? 'pieceA' : 'pieceB',
      text: v === 'x' ? 'X' : 'O',
    });
  }
  const highlights = (state.winLine ?? []).map((i) => ({
    x: i % TTT_SIZE,
    y: Math.floor(i / TTT_SIZE),
  }));
  const last = state.moves.length > 0 ? state.moves[state.moves.length - 1] : null;
  return {
    kind: 'board',
    cols: TTT_SIZE,
    rows: TTT_SIZE,
    pieces,
    highlights,
    lastMove: last === null ? null : { x: last % TTT_SIZE, y: Math.floor(last / TTT_SIZE) },
  };
}

// ------------------------------------------------------------------- the AI

/**
 * Negamax view of the position: `mover` is the side to move, and the score is
 * from that side's perspective so the shared search works unchanged.
 */
interface TttNode {
  cells: string[];
  mover: TttMark;
}

const TTT_MINIGAME: MiniGame<TttNode, number> = {
  moves: (node) => {
    if (tttWinner(node.cells) || isFull(node.cells)) return [];
    return tttEmptyCells(node.cells);
  },
  apply: (node, index) => {
    const cells = [...node.cells];
    cells[index] = node.mover;
    return { cells, mover: node.mover === 'x' ? 'o' : 'x' };
  },
  terminal: (node) => tttWinner(node.cells) !== null || isFull(node.cells),
  evaluate: (node, ply) => {
    const won = tttWinner(node.cells);
    if (won) return won.mark === node.mover ? 100 - ply : -100 + ply;
    return 0;
  },
};

function ai(state: TttState, level: Difficulty, seed: number): TttAction | null {
  if (state.winner !== null || isFull(state.cells)) return null;
  if (state.turn !== 'o') return null; // the human is `x` and the shell decides when `x` moves
  const node: TttNode = { cells: [...state.cells], mover: state.turn };
  const pick = chooseMove(TTT_MINIGAME, node, level, seed);
  return pick.move === null ? null : { kind: 'place', index: pick.move };
}

function hint(state: TttState): TttAction | null {
  if (state.winner !== null || isFull(state.cells)) return null;
  const node: TttNode = { cells: [...state.cells], mover: state.turn };
  const pick = chooseMove(TTT_MINIGAME, node, 3, 1);
  return pick.move === null ? null : { kind: 'place', index: pick.move };
}

export const ticTacToe: GameSpec<TttState, TttAction> = {
  meta: TTT_META,
  create,
  reduce,
  view,
  ai,
  hint,
  outcome,
};

/**
 * Pointer hit (from `classic-render`'s hit test) → action. Structural on
 * purpose: games live in the domain layer and must not import render types.
 */
export function tttHitToAction(hit: { kind: string; x?: number; y?: number; index?: number }): TttAction | null {
  let index = -1;
  if (hit.kind === 'board' && typeof hit.x === 'number' && typeof hit.y === 'number') {
    const inGrid = Number.isInteger(hit.x) && Number.isInteger(hit.y)
      && hit.x >= 0 && hit.x < TTT_SIZE && hit.y >= 0 && hit.y < TTT_SIZE;
    if (inGrid) index = hit.y * TTT_SIZE + hit.x;
  } else if (hit.kind === 'cell' && typeof hit.index === 'number') {
    index = hit.index;
  }
  if (!Number.isInteger(index) || index < 0 || index >= TTT_CELLS) return null;
  return { kind: 'place', index };
}
