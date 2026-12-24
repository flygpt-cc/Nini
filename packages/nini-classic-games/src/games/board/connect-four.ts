/**
 * C100-216 四子连珠 / Connect Four — drop a stone into a column; first to line
 * up four in any direction wins. Hotseat or vs-ai (win/block scan + centre
 * first). Everything is a pure function of (seed, actions).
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

export interface C4State {
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  cells: number[];
  turn: 1 | 2;
  moves: number[];
  winner: 0 | 1 | 2;
  draw: boolean;
}

export type C4Action = { kind: 'drop'; col: number } | { kind: 'restart' };

export const C4_COLS = 7;
export const C4_ROWS = 6;
export const C4_CELLS = C4_COLS * C4_ROWS;
export const C4_COL_ORDER: readonly number[] = [3, 2, 4, 1, 5, 0, 6];

export const C4_META: GameMeta = {
  id: 'connect-four',
  slug: 'connect-four',
  titleZh: '四子连珠',
  titleEn: 'Connect Four',
  family: 'board',
  tags: ['classic', 'board', 'strategy'],
  players: 2,
  modes: ['hotseat', 'vs-ai'],
  durationMin: 5,
  difficulty: 1,
  icon: 'connect-four',
  version: 1,
};

const C4_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
];

/** Lowest empty cell in `col`, or -1 when the column is full. */
export function c4Landing(cells: number[], col: number): number {
  for (let y = C4_ROWS - 1; y >= 0; y -= 1) {
    const i = y * C4_COLS + col;
    if (cells[i] === 0) return i;
  }
  return -1;
}

/** True when the stone at `index` sits in a run of four or more. */
export function c4Wins(cells: number[], index: number): boolean {
  const p = cells[index];
  if (p === 0) return false;
  const x = index % C4_COLS;
  const y = (index - x) / C4_COLS;
  for (const [dx, dy] of C4_DIRS) {
    let n = 1;
    for (const sgn of [1, -1]) {
      let cx = x + dx * sgn;
      let cy = y + dy * sgn;
      while (cx >= 0 && cy >= 0 && cx < C4_COLS && cy < C4_ROWS && cells[cy * C4_COLS + cx] === p) {
        n += 1;
        cx += dx * sgn;
        cy += dy * sgn;
      }
    }
    if (n >= 4) return true;
  }
  return false;
}

export function c4Create(seed: number, opts: CreateOptions): C4State {
  return {
    seed,
    mode: opts.mode,
    difficulty: opts.difficulty,
    cells: Array(C4_CELLS).fill(0),
    turn: 1,
    moves: [],
    winner: 0,
    draw: false,
  };
}

export function c4Reduce(state: C4State, action: C4Action): StepResult<C4State> {
  const invalid: StepResult<C4State> = { state, events: [], invalid: true };
  if (action.kind === 'restart') {
    return { state: c4Create(state.seed, state), events: [{ kind: 'restart' }] };
  }
  if (action.kind !== 'drop' || state.winner !== 0 || state.draw) return invalid;
  const { col } = action;
  if (!Number.isInteger(col) || col < 0 || col >= C4_COLS) return invalid;
  const index = c4Landing(state.cells, col);
  if (index < 0) return invalid;
  const cells = state.cells.slice();
  cells[index] = state.turn;
  const moves = [...state.moves, col];
  const won = c4Wins(cells, index);
  const winner = won ? state.turn : 0;
  const draw = !won && moves.length === C4_CELLS;
  const turn = state.turn === 1 ? 2 : 1;
  const events = won
    ? [{ kind: 'win', player: state.turn, line: index }]
    : draw
      ? [{ kind: 'draw' }]
      : [{ kind: 'drop', col, player: state.turn }];
  return { state: { ...state, cells, moves, winner, draw, turn }, events };
}

export function c4Ai(state: C4State, level: Difficulty, seed: number): C4Action | null {
  if (state.winner !== 0 || state.draw) return null;
  const cols = C4_COL_ORDER.filter((c) => c4Landing(state.cells, c) >= 0);
  if (cols.length === 0) return null;
  const me = state.turn;
  const other: 1 | 2 = me === 1 ? 2 : 1;
  for (const c of cols) {
    const idx = c4Landing(state.cells, c);
    const cells = state.cells.slice();
    cells[idx] = me;
    if (c4Wins(cells, idx)) return { kind: 'drop', col: c };
  }
  for (const c of cols) {
    const idx = c4Landing(state.cells, c);
    const cells = state.cells.slice();
    cells[idx] = other;
    if (c4Wins(cells, idx)) return { kind: 'drop', col: c };
  }
  if (level === 1) {
    const rng = createRng((seed ^ (state.moves.length * 2654435761)) >>> 0);
    return { kind: 'drop', col: cols[rng.int(cols.length)] };
  }
  return { kind: 'drop', col: cols[0] };
}

export function c4View(state: C4State): GridView {
  const cells: GridCell[] = state.cells.map((v) => {
    if (v === 0) return { text: '' };
    return { text: '●', color: v === 1 ? 'pieceA' : 'pieceB', state: v === 1 ? 'p1' : 'p2' };
  });
  return { kind: 'grid', cols: C4_COLS, rows: C4_ROWS, cells };
}

export function c4Outcome(state: C4State): Outcome | null {
  if (state.winner !== 0) {
    return {
      result: state.winner === 1 ? 'win' : 'lose',
      score: state.winner === 1 ? 100 : 0,
      detail: 'four-in-a-row',
    };
  }
  if (state.draw) return { result: 'draw', score: 0 };
  return null;
}

export function c4Replay(actions: C4Action[], opts: CreateOptions & { seed: number }): C4State {
  let s = c4Create(opts.seed, opts);
  for (const a of actions) s = c4Reduce(s, a).state;
  return s;
}

export function c4HitToAction(hit: { kind: string; x?: number; y?: number; index?: number }): C4Action | null {
  let col = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') col = hit.index % C4_COLS;
  else if (hit.kind === 'board' && typeof hit.x === 'number') col = hit.x;
  if (!Number.isInteger(col) || col < 0 || col >= C4_COLS) return null;
  return { kind: 'drop', col };
}

export const connectFour: GameSpec<C4State, C4Action> = {
  meta: C4_META,
  create: c4Create,
  reduce: c4Reduce,
  view: c4View,
  ai: c4Ai,
  hint: (state) => c4Ai(state, 2, state.seed),
  outcome: c4Outcome,
};
