/**
 * C100-108 数独 / Sudoku — fill a 9×9 grid so every row, column and 3×3 box
 * holds 1..9 once. The puzzle is generated from `seed` (dig holes out of a
 * full grid while the solution stays unique), so `create` is a pure function
 * of `(seed, difficulty)` and a saved game replays exactly.
 */
import type {
  CreateOptions,
  Difficulty,
  GameEvent,
  GameMeta,
  GameSpec,
  Outcome,
  StepResult,
  View,
} from '../../kernel/types.ts';
import { createRng } from '../../kernel/rng.ts';

export interface SudokuState {
  seed: number;
  difficulty: Difficulty;
  /** 81 cells, row-major; `0` is empty. */
  given: number[];
  /** The one full solution the puzzle was cut from. */
  solution: number[];
  /** Player's current digits (starts as a copy of `given`). */
  grid: number[];
  /** Cells the player filled with a value that is not in the solution. */
  wrong: number[];
  mistakes: number;
  hints: number;
  selected: number;
  elapsedTicks: number;
  status: 'playing' | 'won' | 'lost';
}

export type SudokuAction =
  | { kind: 'select'; index: number }
  | { kind: 'place'; index: number; value: number }
  | { kind: 'hint' }
  | { kind: 'tick'; tick: number };

export const SU_META: GameMeta = {
  id: 'sudoku',
  slug: 'sudoku',
  titleZh: '数独',
  titleEn: 'Sudoku',
  family: 'puzzle',
  tags: ['classic', 'numbers', 'logic', 'deep'],
  players: 1,
  modes: ['solo'],
  durationMin: 12,
  difficulty: 3,
  icon: 'sudoku',
  version: 1,
};

export const SU_N = 9;
export const SU_CELLS = 81;
export const SU_BOX = 3;
export const SU_MAX_MISTAKES = 3;

/** How many cells are dug out per difficulty (holes in the puzzle). */
export function suHoles(difficulty: Difficulty): number {
  return difficulty === 1 ? 36 : difficulty === 2 ? 46 : 54;
}

function rowOf(i: number): number {
  return Math.floor(i / SU_N);
}

function colOf(i: number): number {
  return i % SU_N;
}

function boxOf(i: number): number {
  return Math.floor(rowOf(i) / SU_BOX) * SU_BOX + Math.floor(colOf(i) / SU_BOX);
}

/** Peers of cell `i`: same row, column or box (never `i` itself). */
export function suPeers(i: number): number[] {
  const out: number[] = [];
  for (let j = 0; j < SU_CELLS; j += 1) {
    if (j === i) continue;
    if (rowOf(j) === rowOf(i) || colOf(j) === colOf(i) || boxOf(j) === boxOf(i)) out.push(j);
  }
  return out;
}

const PEERS: readonly number[][] = Array.from({ length: SU_CELLS }, (_v, i) => suPeers(i));

/** True when `cells` is a complete, conflict-free 9×9 grid. */
export function suValidGrid(cells: readonly number[]): boolean {
  if (cells.length !== SU_CELLS) return false;
  for (let i = 0; i < SU_CELLS; i += 1) {
    if (!(cells[i] >= 1 && cells[i] <= SU_N)) return false;
    for (const j of PEERS[i]) if (cells[j] === cells[i]) return false;
  }
  return true;
}

/**
 * Count solutions of `cells` up to `cap` (exclusive search stops at `cap`),
 * using bitmask candidates + fewest-candidates-first. `cap = 2` answers
 * "is the solution unique?".
 */
export function suCountSolutions(cells: readonly number[], cap = 2): number {
  const grid = [...cells];
  const rowMask = new Array<number>(SU_N).fill(0);
  const colMask = new Array<number>(SU_N).fill(0);
  const boxMask = new Array<number>(SU_N).fill(0);
  for (let i = 0; i < SU_CELLS; i += 1) {
    const v = grid[i];
    if (v === 0) continue;
    const bit = 1 << (v - 1);
    if ((rowMask[rowOf(i)] & bit) || (colMask[colOf(i)] & bit) || (boxMask[boxOf(i)] & bit)) return 0;
    rowMask[rowOf(i)] |= bit;
    colMask[colOf(i)] |= bit;
    boxMask[boxOf(i)] |= bit;
  }
  let found = 0;

  const search = (): boolean => {
    let best = -1;
    let bestMask = 0;
    let bestCount = 10;
    for (let i = 0; i < SU_CELLS; i += 1) {
      if (grid[i] !== 0) continue;
      const used = rowMask[rowOf(i)] | colMask[colOf(i)] | boxMask[boxOf(i)];
      const free = (~used) & 0x1ff;
      let count = 0;
      for (let m = free; m; m &= m - 1) count += 1;
      if (count === 0) return false;
      if (count < bestCount) {
        bestCount = count;
        best = i;
        bestMask = free;
        if (count === 1) break;
      }
    }
    if (best === -1) {
      found += 1;
      return found >= cap;
    }
    const r = rowOf(best);
    const c = colOf(best);
    const b = boxOf(best);
    for (let m = bestMask; m; m &= m - 1) {
      const bit = m & -m;
      const v = Math.round(Math.log2(bit)) + 1;
      grid[best] = v;
      rowMask[r] |= bit;
      colMask[c] |= bit;
      boxMask[b] |= bit;
      const stop = search();
      grid[best] = 0;
      rowMask[r] &= ~bit;
      colMask[c] &= ~bit;
      boxMask[b] &= ~bit;
      if (stop) return true;
    }
    return false;
  };

  search();
  return found;
}

/** Fill an empty grid completely with a valid solution using `rng`. */
export function suFillSolution(rng: { next(): number; int(n: number): number }): number[] {
  const grid = new Array<number>(SU_CELLS).fill(0);
  const rowMask = new Array<number>(SU_N).fill(0);
  const colMask = new Array<number>(SU_N).fill(0);
  const boxMask = new Array<number>(SU_N).fill(0);

  const fill = (pos: number): boolean => {
    if (pos === SU_CELLS) return true;
    const r = rowOf(pos);
    const c = colOf(pos);
    const b = boxOf(pos);
    const used = rowMask[r] | colMask[c] | boxMask[b];
    const order: number[] = [];
    for (let v = 1; v <= SU_N; v += 1) if (!(used & (1 << (v - 1)))) order.push(v);
    while (order.length > 0) {
      const pick = rng.int(order.length);
      const v = order.splice(pick, 1)[0];
      const bit = 1 << (v - 1);
      grid[pos] = v;
      rowMask[r] |= bit;
      colMask[c] |= bit;
      boxMask[b] |= bit;
      if (fill(pos + 1)) return true;
      grid[pos] = 0;
      rowMask[r] &= ~bit;
      colMask[c] &= ~bit;
      boxMask[b] &= ~bit;
    }
    return false;
  };

  fill(0);
  return grid;
}

/** Dig `holes` cells out of a full solution, keeping the solution unique. */
export function suDig(solution: readonly number[], holes: number, seed: number): number[] {
  const puzzle = [...solution];
  const rng = createRng((seed ^ 0x5bd1e995) >>> 0);
  const order = Array.from({ length: SU_CELLS }, (_v, i) => i);
  for (let i = SU_CELLS - 1; i > 0; i -= 1) {
    const j = rng.int(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  let dug = 0;
  for (const i of order) {
    if (dug >= holes) break;
    const keep = puzzle[i];
    puzzle[i] = 0;
    if (suCountSolutions(puzzle, 2) === 1) dug += 1;
    else puzzle[i] = keep;
  }
  return puzzle;
}

export function suCreate(seed: number, opts: Partial<CreateOptions> = {}): SudokuState {
  const difficulty: Difficulty = opts.difficulty ?? 2;
  const rng = createRng(seed >>> 0);
  const solution = suFillSolution(rng);
  const given = suDig(solution, suHoles(difficulty), seed);
  return {
    seed,
    difficulty,
    given,
    solution,
    grid: [...given],
    wrong: [],
    mistakes: 0,
    hints: 0,
    selected: -1,
    elapsedTicks: 0,
    status: 'playing',
  };
}

function suIsSolved(grid: readonly number[], solution: readonly number[]): boolean {
  for (let i = 0; i < SU_CELLS; i += 1) if (grid[i] !== solution[i]) return false;
  return true;
}

/** Empty cells in row-major order. */
export function suEmptyCells(grid: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < SU_CELLS; i += 1) if (grid[i] === 0) out.push(i);
  return out;
}

function suReduce(state: SudokuState, action: SudokuAction): StepResult<SudokuState> {
  const events: GameEvent[] = [];
  if (!action || typeof action.kind !== 'string') return { state, events, invalid: true };

  if (action.kind === 'tick') {
    if (state.status !== 'playing') return { state, events, invalid: true };
    if (!Number.isFinite(action.tick)) return { state, events, invalid: true };
    return { state: { ...state, elapsedTicks: state.elapsedTicks + 1 }, events };
  }
  if (state.status !== 'playing') return { state, events, invalid: true };

  if (action.kind === 'select') {
    if (!Number.isInteger(action.index) || action.index < 0 || action.index >= SU_CELLS) {
      return { state, events, invalid: true };
    }
    return { state: { ...state, selected: action.index }, events };
  }

  if (action.kind === 'hint') {
    const empties = suEmptyCells(state.grid).filter((i) => state.grid[i] !== state.solution[i]);
    if (empties.length === 0) return { state, events, invalid: true };
    const index = state.selected >= 0 && state.grid[state.selected] !== state.solution[state.selected]
      ? state.selected
      : empties[0];
    const value = state.solution[index];
    const grid = [...state.grid];
    grid[index] = value;
    const wrong = state.wrong.filter((i) => i !== index);
    const next: SudokuState = { ...state, grid, wrong, hints: state.hints + 1, selected: index };
    events.push({ kind: 'hint', index, value });
    if (suIsSolved(grid, state.solution)) {
      next.status = 'won';
      events.push({ kind: 'win' });
    }
    return { state: next, events };
  }

  if (action.kind === 'place') {
    const { index, value } = action;
    if (!Number.isInteger(index) || index < 0 || index >= SU_CELLS) return { state, events, invalid: true };
    if (!Number.isInteger(value) || value < 0 || value > SU_N) return { state, events, invalid: true };
    if (state.given[index] !== 0) return { state, events, invalid: true };
    if (state.grid[index] === value) return { state, events, invalid: true };
    const grid = [...state.grid];
    grid[index] = value;
    let wrong = state.wrong.filter((i) => i !== index);
    let mistakes = state.mistakes;
    const next: SudokuState = { ...state, grid, selected: index };
    if (value !== 0 && value !== state.solution[index]) {
      wrong = [...wrong, index];
      mistakes += 1;
      events.push({ kind: 'mistake', index, value });
    } else if (value !== 0) {
      events.push({ kind: 'place', index, value });
    } else {
      events.push({ kind: 'erase', index });
    }
    next.wrong = wrong;
    next.mistakes = mistakes;
    if (mistakes >= SU_MAX_MISTAKES) {
      next.status = 'lost';
      events.push({ kind: 'lose' });
    } else if (suIsSolved(grid, state.solution)) {
      next.status = 'won';
      events.push({ kind: 'win' });
    }
    return { state: next, events };
  }

  return { state, events, invalid: true };
}

function suOutcome(state: SudokuState): Outcome | null {
  if (state.status === 'won') {
    return { result: 'win', score: Math.max(0, 1000 - state.mistakes * 100 - state.hints * 50), detail: `mistakes ${state.mistakes}` };
  }
  if (state.status === 'lost') return { result: 'lose', score: 0, detail: 'three mistakes' };
  return null;
}

function suView(state: SudokuState): View {
  const cells = state.grid.map((v, i) => {
    const isWrong = state.wrong.includes(i);
    const tag = state.given[i] !== 0 ? 'given' : v === 0 ? 'empty' : isWrong ? 'wrong' : 'user';
    return {
      text: v === 0 ? '' : String(v),
      state: tag,
      selected: i === state.selected,
      hidden: false,
      ...(isWrong ? { color: 'danger' } : {}),
    };
  });
  const view: View = { kind: 'grid', cols: SU_N, rows: SU_N, cells };
  if (state.selected >= 0) view.cursor = { x: colOf(state.selected), y: rowOf(state.selected) };
  return view;
}

/** Hint = fill the selected (or first) unsolved cell with its solution digit. */
export function suHint(state: SudokuState): SudokuAction | null {
  if (state.status !== 'playing') return null;
  const empties = suEmptyCells(state.grid).filter((i) => state.grid[i] !== state.solution[i]);
  if (empties.length === 0) return null;
  return { kind: 'hint' };
}

/** Pointer hit → select the cell (tapping a given cell is a no-op). */
export function suHitToAction(hit: { kind: string; index?: number; x?: number; y?: number }): SudokuAction | null {
  if (hit.kind !== 'cell') return null;
  const index = typeof hit.index === 'number' ? hit.index : (hit.y ?? -1) * SU_N + (hit.x ?? -1);
  if (!Number.isInteger(index) || index < 0 || index >= SU_CELLS) return null;
  return { kind: 'select', index };
}

export function suReplay(
  actions: readonly SudokuAction[],
  opts: Partial<CreateOptions> & { seed?: number } = {},
): SudokuState {
  let state = suCreate(opts.seed ?? 0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 2 });
  for (const act of actions) {
    const step = suReduce(state, act);
    if (step.invalid) break;
    state = step.state;
  }
  return state;
}

export const sudoku: GameSpec<SudokuState, SudokuAction> = {
  meta: SU_META,
  create: suCreate,
  reduce: suReduce,
  view: suView,
  hint: suHint,
  outcome: suOutcome,
};
