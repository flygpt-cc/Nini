/**
 * C100-102 五子棋 / Gomoku — 15×15 board; a run of five or more stones wins.
 *
 * No forbidden moves (禁手): the win check is one `gmRun` scan in four
 * directions. `b` (black) is the human in `vs-ai` mode and moves first. The AI
 * is a deterministic line-potential greedy scorer: it takes an immediate win
 * and blocks an opponent four before anything else.
 */
import { createRng } from '../../kernel/rng.ts';
import type {
  Action,
  CreateOptions,
  Difficulty,
  GameEvent,
  GameMeta,
  GameSpec,
  GridCell,
  GridView,
  Mode,
  Outcome,
  StepResult,
  View,
} from '../../kernel/types.ts';

export const GM_SIZE = 15;
export const GM_CELLS = GM_SIZE * GM_SIZE;
export const GM_WIN = 5;

export type GmMark = 'b' | 'w';

export interface GmState {
  /** Row-major, `''` for an empty cell. */
  cells: string[];
  turn: GmMark;
  winner: GmMark | null;
  /** Indices of the winning run (null until someone wins). */
  winLine: number[] | null;
  /** Indices played, in order — the replay log. */
  moves: number[];
  mode: Mode;
  difficulty: Difficulty;
}

export interface GmAction extends Action {
  kind: 'place';
  x: number;
  y: number;
}

export const GM_META: GameMeta = {
  id: 'gomoku',
  slug: 'gomoku',
  titleZh: '五子棋',
  titleEn: 'Gomoku',
  family: 'board',
  tags: ['classic', 'strategy', 'turn-based'],
  players: 2,
  modes: ['solo', 'hotseat', 'vs-ai'],
  durationMin: 6,
  difficulty: 2,
  icon: 'gm-grid',
  version: 1,
};

const DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
];

const MARK_AT: Record<string, string> = { b: '●', w: '○' };

export const gmOther = (mark: GmMark): GmMark => (mark === 'b' ? 'w' : 'b');

export const gmInGrid = (x: number, y: number): boolean =>
  Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < GM_SIZE && y < GM_SIZE;

function at(cells: readonly string[], x: number, y: number): string {
  return gmInGrid(x, y) ? (cells[y * GM_SIZE + x] ?? '') : '';
}

/**
 * The full run through (x, y) in direction (dx, dy) if it holds `GM_WIN` or
 * more stones of `mark`, else null. `(x, y)` itself must already hold `mark`.
 */
export function gmRun(
  cells: readonly string[],
  x: number,
  y: number,
  mark: string,
): number[] | null {
  if (at(cells, x, y) !== mark) return null;
  for (const [dx, dy] of DIRS) {
    const line: number[] = [y * GM_SIZE + x];
    for (let s = -1; s <= 1; s += 2) {
      let cx = x + dx * s;
      let cy = y + dy * s;
      while (at(cells, cx, cy) === mark) {
        line.push(cy * GM_SIZE + cx);
        cx += dx * s;
        cy += dy * s;
      }
    }
    if (line.length >= GM_WIN) return line.sort((a, b) => a - b);
  }
  return null;
}

export const gmEmptyCells = (cells: readonly string[]): number[] => {
  const out: number[] = [];
  for (let i = 0; i < GM_CELLS; i += 1) if ((cells[i] ?? '') === '') out.push(i);
  return out;
};

export const gmFinished = (s: GmState): boolean => s.winner !== null || gmEmptyCells(s.cells).length === 0;

function placeAt(state: GmState, index: number, mark: GmMark): GmState {
  const cells = [...state.cells];
  cells[index] = mark;
  const x = index % GM_SIZE;
  const y = Math.floor(index / GM_SIZE);
  const line = gmRun(cells, x, y, mark);
  return {
    ...state,
    cells,
    turn: gmOther(mark),
    winner: line ? mark : null,
    winLine: line,
    moves: [...state.moves, index],
  };
}

function create(seed: number, opts: CreateOptions): GmState {
  void seed; // no randomness: the opening position is always the empty board
  return {
    cells: Array.from({ length: GM_CELLS }, () => ''),
    turn: 'b',
    winner: null,
    winLine: null,
    moves: [],
    mode: opts.mode,
    difficulty: opts.difficulty,
  };
}

/** Replay a move log (cell indices) — used by tests and by the share card. */
export function gmReplay(
  moves: readonly number[],
  opts: { mode?: Mode; difficulty?: Difficulty } = {},
): GmState {
  let state = create(0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 1 });
  for (const index of moves) {
    const step = reduce(state, { kind: 'place', x: index % GM_SIZE, y: Math.floor(index / GM_SIZE) });
    if (step.invalid) break;
    state = step.state;
  }
  return state;
}

function reduce(state: GmState, action: GmAction): StepResult<GmState> {
  const events: GameEvent[] = [];
  if (!action || action.kind !== 'place') return { state, events, invalid: true };
  if (gmFinished(state)) return { state, events, invalid: true };
  const { x, y } = action;
  if (!gmInGrid(x, y)) return { state, events, invalid: true };
  const index = y * GM_SIZE + x;
  if (state.cells[index] !== '') return { state, events, invalid: true };
  const next = placeAt(state, index, state.turn);
  events.push({ kind: 'place', index, mark: state.turn });
  if (next.winner) events.push({ kind: 'win', mark: next.winner, line: next.winLine });
  return { state: next, events };
}

function outcome(state: GmState): Outcome | null {
  if (state.winner === null) {
    return gmEmptyCells(state.cells).length === 0 ? { result: 'draw', score: 50 } : null;
  }
  if (state.mode === 'vs-ai') {
    // The human is `b`.
    return state.winner === 'b'
      ? { result: 'win', score: 100, detail: state.winLine?.join(',') }
      : { result: 'lose', score: 0, detail: state.winLine?.join(',') };
  }
  return { result: 'win', score: 100, detail: state.winner };
}

function view(state: GmState): View {
  const cells: GridCell[] = [];
  const win = new Set(state.winLine ?? []);
  for (let i = 0; i < GM_CELLS; i += 1) {
    const mark = state.cells[i] ?? '';
    const cell: GridCell = { text: MARK_AT[mark] ?? '' };
    if (mark !== '') cell.color = mark === 'b' ? 'pieceA' : 'pieceB';
    if (win.has(i)) cell.selected = true;
    if (mark === '') cell.state = 'empty';
    cells.push(cell);
  }
  const last = state.moves.length > 0 ? state.moves[state.moves.length - 1] : null;
  const grid: GridView = {
    kind: 'grid',
    cols: GM_SIZE,
    rows: GM_SIZE,
    cells,
    highlight: state.winLine ?? [],
  };
  if (last !== null) grid.cursor = { x: last % GM_SIZE, y: Math.floor(last / GM_SIZE) };
  return grid;
}

// ------------------------------------------------------------------- the AI

/** Line value of a run of `len` stones for the side that owns it. */
const RUN_VALUE: readonly number[] = [0, 1, 12, 140, 1600, 200000];

/** Value of putting `mark` on the empty cell (x, y): the sum of four lines. */
export function gmPointValue(cells: readonly string[], x: number, y: number, mark: string): number {
  let total = 0;
  for (const [dx, dy] of DIRS) {
    let len = 1;
    let open = 0;
    for (let s = -1; s <= 1; s += 2) {
      let cx = x + dx * s;
      let cy = y + dy * s;
      while (at(cells, cx, cy) === mark) {
        len += 1;
        cx += dx * s;
        cy += dy * s;
      }
      if (at(cells, cx, cy) === '') open += 1;
    }
    const v = RUN_VALUE[Math.min(len, GM_WIN)] ?? 0;
    total += open === 0 ? 0 : open === 1 ? v : v * 2;
  }
  return total;
}

/** Best empty cell for `mark` under a greedy offence+defence score. */
export function gmBestMove(
  cells: readonly string[],
  mark: string,
  level: Difficulty,
  seed: number,
): number | null {
  const empties = gmEmptyCells(cells);
  if (empties.length === 0) return null;
  const foe = gmOther(mark as GmMark);
  const scored = empties.map((index) => {
    const x = index % GM_SIZE;
    const y = Math.floor(index / GM_SIZE);
    const mine = gmPointValue(cells, x, y, mark);
    const theirs = gmPointValue(cells, x, y, foe);
    // A win now beats everything; blocking a win is the next priority.
    const score = mine * 1.05 + theirs;
    return { index, score };
  });
  scored.sort((p, q) => q.score - p.score || p.index - q.index);
  if (level === 1) {
    const rng = createRng(seed);
    const top = scored.slice(0, Math.min(3, scored.length));
    return top[rng.int(top.length)].index;
  }
  return scored[0].index;
}

function ai(state: GmState, level: Difficulty, seed: number): GmAction | null {
  if (gmFinished(state)) return null;
  if (state.turn !== 'w') return null; // the human is `b`
  const index = gmBestMove(state.cells, state.turn, level, seed);
  return index === null ? null : { kind: 'place', x: index % GM_SIZE, y: Math.floor(index / GM_SIZE) };
}

function hint(state: GmState): GmAction | null {
  if (gmFinished(state)) return null;
  const index = gmBestMove(state.cells, state.turn, 3, 1);
  return index === null ? null : { kind: 'place', x: index % GM_SIZE, y: Math.floor(index / GM_SIZE) };
}

export const gomoku: GameSpec<GmState, GmAction> = {
  meta: GM_META,
  create,
  reduce,
  view,
  ai,
  hint,
  outcome,
};

/** Pointer hit (structural, from `classic-render`) → action. */
export function gmHitToAction(hit: { kind: string; x?: number; y?: number; index?: number }): GmAction | null {
  let index = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') index = hit.index;
  else if (hit.kind === 'grid' && typeof hit.x === 'number' && typeof hit.y === 'number') {
    // Both coordinates must be in the grid: x = GM_SIZE must not wrap onto row 1.
    if (gmInGrid(hit.x, hit.y)) index = hit.y * GM_SIZE + hit.x;
  }
  if (!Number.isInteger(index) || index < 0 || index >= GM_CELLS) return null;
  return { kind: 'place', x: index % GM_SIZE, y: Math.floor(index / GM_SIZE) };
}
