/**
 * C100-217 跳棋 / Checkers (8x8 draughts, single jumps, no long-jump chains).
 * Men move and capture one diagonal step forward; reaching the far row crowns
 * a king that moves both ways. A side with no legal move loses; 60 quiet plies
 * is a draw.
 */
import type {
  CreateOptions,
  Difficulty,
  GameMeta,
  GameSpec,
  GridCell,
  GridView,
  Mode,
  Outcome,
  StepResult,
} from '../../kernel/types.ts';
import { createRng } from '../../kernel/rng.ts';

export interface CkState {
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  board: number[];
  turn: 1 | 2;
  sel: number;
  winner: 0 | 1 | 2;
  draw: boolean;
  quiet: number;
  plies: number;
}

export type CkAction =
  | { kind: 'select'; index: number }
  | { kind: 'move'; from: number; to: number }
  | { kind: 'restart' };

export interface CkMove {
  from: number;
  to: number;
  /** Captured square, or -1 for a quiet step. */
  cap: number;
}

export const CK_SIZE = 8;
export const CK_CELLS = 64;
export const CK_QUIET_DRAW = 60;

export const CK_META: GameMeta = {
  id: 'checkers',
  slug: 'checkers',
  titleZh: '跳棋',
  titleEn: 'Checkers',
  family: 'board',
  tags: ['classic', 'board', 'strategy'],
  players: 2,
  modes: ['hotseat', 'vs-ai'],
  durationMin: 10,
  difficulty: 2,
  icon: 'checkers',
  version: 1,
};

const CK_DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
];

/** Piece codes: 1/2 = player 1 man/king, 3/4 = player 2 man/king. */
export function ckOwner(piece: number): 0 | 1 | 2 {
  if (piece === 0) return 0;
  return piece <= 2 ? 1 : 2;
}

export function ckKing(piece: number): boolean {
  return piece === 2 || piece === 4;
}

/** Every legal step/jump for `turn` on `board`. */
export function ckMoves(board: number[], turn: 1 | 2): CkMove[] {
  const out: CkMove[] = [];
  for (let from = 0; from < CK_CELLS; from += 1) {
    const p = board[from];
    if (ckOwner(p) !== turn) continue;
    const x = from % CK_SIZE;
    const y = (from - x) / CK_SIZE;
    const king = ckKing(p);
    for (const [dx, dy] of CK_DIRS) {
      if (!king && dy !== (turn === 1 ? -1 : 1)) continue;
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= CK_SIZE || ny >= CK_SIZE) continue;
      const to = ny * CK_SIZE + nx;
      if (board[to] === 0) {
        out.push({ from, to, cap: -1 });
        continue;
      }
      if (ckOwner(board[to]) === turn) continue;
      const lx = x + dx * 2;
      const ly = y + dy * 2;
      if (lx < 0 || ly < 0 || lx >= CK_SIZE || ly >= CK_SIZE) continue;
      const land = ly * CK_SIZE + lx;
      if (board[land] === 0) out.push({ from, to: land, cap: to });
    }
  }
  return out;
}

export function ckApply(board: number[], mv: CkMove): number[] {
  const next = board.slice();
  let p = next[mv.from];
  next[mv.from] = 0;
  if (mv.cap >= 0) next[mv.cap] = 0;
  const y = Math.floor(mv.to / CK_SIZE);
  if (p === 1 && y === 0) p = 2;
  if (p === 3 && y === CK_SIZE - 1) p = 4;
  next[mv.to] = p;
  return next;
}

export function ckCreate(seed: number, opts: CreateOptions): CkState {
  const board: number[] = Array(CK_CELLS).fill(0);
  for (let y = 0; y < 3; y += 1) {
    for (let x = 0; x < CK_SIZE; x += 1) {
      if ((x + y) % 2 === 1) board[y * CK_SIZE + x] = 3;
    }
  }
  for (let y = 5; y < CK_SIZE; y += 1) {
    for (let x = 0; x < CK_SIZE; x += 1) {
      if ((x + y) % 2 === 1) board[y * CK_SIZE + x] = 1;
    }
  }
  return {
    seed,
    mode: opts.mode,
    difficulty: opts.difficulty,
    board,
    turn: 1,
    sel: -1,
    winner: 0,
    draw: false,
    quiet: 0,
    plies: 0,
  };
}

export function ckReduce(state: CkState, action: CkAction): StepResult<CkState> {
  const invalid: StepResult<CkState> = { state, events: [], invalid: true };
  if (action.kind === 'restart') {
    return { state: ckCreate(state.seed, state), events: [{ kind: 'restart' }] };
  }
  if (state.winner !== 0 || state.draw) return invalid;
  if (action.kind === 'select') {
    const i = action.index;
    if (!Number.isInteger(i) || i < 0 || i >= CK_CELLS || ckOwner(state.board[i]) !== state.turn) {
      return invalid;
    }
    return { state: { ...state, sel: state.sel === i ? -1 : i }, events: [{ kind: 'select', index: i }] };
  }
  if (action.kind !== 'move') return invalid;
  const mv = ckMoves(state.board, state.turn).find((m) => m.from === action.from && m.to === action.to);
  if (!mv) return invalid;
  const board = ckApply(state.board, mv);
  const other: 1 | 2 = state.turn === 1 ? 2 : 1;
  const oppMoves = ckMoves(board, other);
  const won = oppMoves.length === 0;
  const quiet = mv.cap >= 0 ? 0 : state.quiet + 1;
  const draw = !won && quiet >= CK_QUIET_DRAW;
  const events = won
    ? [{ kind: 'win', player: state.turn }]
    : mv.cap >= 0
      ? [{ kind: 'capture', at: mv.cap }]
      : [{ kind: 'move', from: mv.from, to: mv.to }];
  return {
    state: {
      ...state,
      board,
      sel: -1,
      winner: won ? state.turn : 0,
      draw,
      quiet,
      plies: state.plies + 1,
      turn: won ? state.turn : other,
    },
    events,
  };
}

export function ckAi(state: CkState, level: Difficulty, seed: number): CkAction | null {
  if (state.winner !== 0 || state.draw) return null;
  const moves = ckMoves(state.board, state.turn);
  if (moves.length === 0) return null;
  const rng = createRng((seed ^ (state.plies * 2654435761) ^ state.turn) >>> 0);
  if (level === 1) {
    const m = moves[rng.int(moves.length)];
    return { kind: 'move', from: m.from, to: m.to };
  }
  const other: 1 | 2 = state.turn === 1 ? 2 : 1;
  let best = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < moves.length; i += 1) {
    const m = moves[i];
    const board = ckApply(state.board, m);
    let score = rng.next();
    if (m.cap >= 0) score += 4;
    const y = Math.floor(m.to / CK_SIZE);
    const p = state.board[m.from];
    if ((p === 1 && y === 0) || (p === 3 && y === CK_SIZE - 1)) score += 5;
    const replies = ckMoves(board, other);
    if (replies.length === 0) score += 100;
    if (replies.some((r) => r.cap === m.to)) score -= 3;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return { kind: 'move', from: moves[best].from, to: moves[best].to };
}

export function ckView(state: CkState): GridView {
  const cells: GridCell[] = [];
  for (let i = 0; i < CK_CELLS; i += 1) {
    const x = i % CK_SIZE;
    const y = (i - x) / CK_SIZE;
    if ((x + y) % 2 === 0) {
      cells.push({ text: '', state: 'light' });
      continue;
    }
    const p = state.board[i];
    const cell: GridCell = { text: p === 0 ? '' : ckKing(p) ? '♛' : '●', state: 'dark' };
    if (p !== 0) {
      cell.color = ckOwner(p) === 1 ? 'pieceA' : 'pieceB';
      cell.selected = i === state.sel;
    }
    cells.push(cell);
  }
  return { kind: 'grid', cols: CK_SIZE, rows: CK_SIZE, cells };
}

export function ckOutcome(state: CkState): Outcome | null {
  if (state.winner !== 0) {
    return { result: state.winner === 1 ? 'win' : 'lose', score: state.winner === 1 ? 100 : 0 };
  }
  if (state.draw) return { result: 'draw', score: 0 };
  return null;
}

export function ckReplay(actions: CkAction[], opts: CreateOptions & { seed: number }): CkState {
  let s = ckCreate(opts.seed, opts);
  for (const a of actions) s = ckReduce(s, a).state;
  return s;
}

export function ckHitToAction(
  hit: { kind: string; x?: number; y?: number; index?: number },
  state?: CkState,
): CkAction | null {
  let index = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') index = hit.index;
  else if (hit.kind === 'board' && typeof hit.x === 'number' && typeof hit.y === 'number') {
    if (hit.x >= 0 && hit.y >= 0 && hit.x < CK_SIZE && hit.y < CK_SIZE) index = hit.y * CK_SIZE + hit.x;
  }
  if (!Number.isInteger(index) || index < 0 || index >= CK_CELLS) return null;
  if (state && state.sel >= 0) {
    if (ckOwner(state.board[index]) === state.turn) return { kind: 'select', index };
    return { kind: 'move', from: state.sel, to: index };
  }
  return { kind: 'select', index };
}

export const checkers: GameSpec<CkState, CkAction> = {
  meta: CK_META,
  create: ckCreate,
  reduce: ckReduce,
  view: ckView,
  ai: ckAi,
  hint: (state) => ckAi(state, 2, state.seed),
  outcome: ckOutcome,
};
