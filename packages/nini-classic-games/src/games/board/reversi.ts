/**
 * C100-103 黑白棋 / Reversi — 8×8 board, `b` (black) moves first.
 *
 * A move is legal only when it flips at least one stone in one of the eight
 * directions. When the side to move has no legal move it passes; two passes in
 * a row end the game and the larger pile wins (equal = draw). There is no
 * forbidden-move rule. `b` is the human in `vs-ai` mode; the AI is a
 * deterministic positional scorer (corners good, corner-adjacent squares bad).
 */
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
import { createRng } from '../../kernel/rng.ts';

export const REV_SIZE = 8;
export const REV_CELLS = REV_SIZE * REV_SIZE;

export type RevMark = 'b' | 'w';

export interface RevState {
  /** Row-major, `''` for an empty square. */
  cells: string[];
  turn: RevMark;
  /** Set once nobody can move any more; null while the game is still on. */
  winner: RevMark | null;
  done: boolean;
  /** Consecutive passes (1 = the other side just passed). */
  passes: number;
  /** Indices played, in order — the replay log. */
  moves: number[];
  mode: Mode;
  difficulty: Difficulty;
}

export interface RevAction extends Action {
  kind: 'place';
  index: number;
}

export const REV_META: GameMeta = {
  id: 'reversi',
  slug: 'reversi',
  titleZh: '黑白棋',
  titleEn: 'Reversi',
  family: 'board',
  tags: ['classic', 'turn-based', 'spatial'],
  players: 2,
  modes: ['solo', 'hotseat', 'vs-ai'],
  durationMin: 8,
  difficulty: 2,
  icon: 'rev-disc',
  version: 1,
};

const DIRS: readonly (readonly [number, number])[] = [
  [-1, -1], [0, -1], [1, -1],
  [-1, 0], [1, 0],
  [-1, 1], [0, 1], [1, 1],
];

export const revOther = (mark: RevMark): RevMark => (mark === 'b' ? 'w' : 'b');

/** The opening position: d5/e4 white, d4/e5 black (x = 3..4, y = 3..4). */
export function revInitial(): string[] {
  const cells = Array.from({ length: REV_CELLS }, () => '');
  cells[3 * REV_SIZE + 3] = 'w';
  cells[4 * REV_SIZE + 4] = 'w';
  cells[4 * REV_SIZE + 3] = 'b';
  cells[3 * REV_SIZE + 4] = 'b';
  return cells;
}

/** Indices `mark` would flip by playing `index` (empty when the move is illegal). */
export function revFlips(cells: readonly string[], index: number, mark: RevMark): number[] {
  if (!Number.isInteger(index) || index < 0 || index >= REV_CELLS) return [];
  if ((cells[index] ?? '') !== '') return [];
  const x0 = index % REV_SIZE;
  const y0 = Math.floor(index / REV_SIZE);
  const foe = revOther(mark);
  const out: number[] = [];
  for (const [dx, dy] of DIRS) {
    const line: number[] = [];
    let x = x0 + dx;
    let y = y0 + dy;
    while (x >= 0 && x < REV_SIZE && y >= 0 && y < REV_SIZE) {
      const v = cells[y * REV_SIZE + x] ?? '';
      if (v === foe) {
        line.push(y * REV_SIZE + x);
      } else {
        if (v === mark) for (const i of line) out.push(i);
        break;
      }
      x += dx;
      y += dy;
    }
  }
  return out;
}

export function revLegalMoves(cells: readonly string[], mark: RevMark): number[] {
  const out: number[] = [];
  for (let i = 0; i < REV_CELLS; i += 1) if (revFlips(cells, i, mark).length > 0) out.push(i);
  return out;
}

export function revCount(cells: readonly string[]): { b: number; w: number } {
  let b = 0;
  let w = 0;
  for (const v of cells) {
    if (v === 'b') b += 1;
    else if (v === 'w') w += 1;
  }
  return { b, w };
}

function playAt(state: RevState, index: number, mark: RevMark): RevState {
  const cells = [...state.cells];
  for (const i of revFlips(cells, index, mark)) cells[i] = mark;
  cells[index] = mark;
  const foe = revOther(mark);
  const foeMoves = revLegalMoves(cells, foe).length;
  const sameMoves = revLegalMoves(cells, mark).length;
  const done = foeMoves === 0 && sameMoves === 0;
  let turn: RevMark = mark === 'b' ? 'w' : 'b';
  let passes = 0;
  if (foeMoves === 0) {
    if (sameMoves > 0) {
      turn = mark;
      passes = 1;
    } else {
      passes = 2; // both sides stuck: the game is over
    }
  }
  const cnt = revCount(cells);
  const winner: RevMark | null = done ? (cnt.b > cnt.w ? 'b' : cnt.w > cnt.b ? 'w' : null) : null;
  return { ...state, cells, turn, winner, done, passes, moves: [...state.moves, index] };
}

function create(seed: number, opts: CreateOptions): RevState {
  void seed; // reversi has no hidden information: the seed is kept by the session
  const cells = revInitial();
  const first: RevMark = revLegalMoves(cells, 'b').length > 0 ? 'b' : 'w';
  return {
    cells,
    turn: first,
    winner: null,
    done: false,
    passes: 0,
    moves: [],
    mode: opts.mode,
    difficulty: opts.difficulty,
  };
}

/** Replay a move log into a state — used by tests and by the share card. */
export function revReplay(
  moves: readonly number[],
  opts: { mode?: Mode; difficulty?: Difficulty } = {},
): RevState {
  let state = create(0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 1 });
  for (const index of moves) {
    const step = reduce(state, { kind: 'place', index });
    if (step.invalid) break;
    state = step.state;
  }
  return state;
}

function reduce(state: RevState, action: RevAction): StepResult<RevState> {
  const events: GameEvent[] = [];
  if (!action || action.kind !== 'place') return { state, events, invalid: true };
  if (state.done) return { state, events, invalid: true };
  const index = action.index;
  if (!Number.isInteger(index) || index < 0 || index >= REV_CELLS) return { state, events, invalid: true };
  const flips = revFlips(state.cells, index, state.turn);
  if (flips.length === 0) return { state, events, invalid: true };
  const next = playAt(state, index, state.turn);
  events.push({ kind: 'place', index, mark: state.turn, flips });
  if (next.passes === 1 && !next.done && next.turn === state.turn) events.push({ kind: 'pass', mark: revOther(state.turn) });
  if (next.done) events.push({ kind: 'end', winner: next.winner });
  return { state: next, events };
}

function outcome(state: RevState): Outcome | null {
  if (!state.done) return null;
  // Count the board rather than trusting `winner`: a share card or a spec may
  // hand us a finished state that was built without going through `reduce`.
  const cnt = revCount(state.cells);
  const winner: RevMark | null = cnt.b > cnt.w ? 'b' : cnt.w > cnt.b ? 'w' : null;
  const detail = `${cnt.b}-${cnt.w}`;
  if (winner === null) return { result: 'draw', score: 50, detail };
  if (state.mode === 'vs-ai') {
    return winner === 'b' ? { result: 'win', score: 100, detail } : { result: 'lose', score: 0, detail };
  }
  return { result: 'win', score: 100, detail };
}

function view(state: RevState): View {
  const legal = state.done ? [] : revLegalMoves(state.cells, state.turn);
  const cells: GridCell[] = [];
  for (let i = 0; i < REV_CELLS; i += 1) {
    const v = state.cells[i] ?? '';
    if (v === 'b') cells.push({ text: '●', color: 'pieceA', state: 'b' });
    else if (v === 'w') cells.push({ text: '○', color: 'pieceB', state: 'w' });
    else cells.push({ text: '', state: legal.includes(i) ? 'legal' : 'empty' });
  }
  const g: GridView = { kind: 'grid', cols: REV_SIZE, rows: REV_SIZE, cells, highlight: legal };
  return g;
}

// ------------------------------------------------------------------- the AI

/** Positional weights: corners are gold, the squares next to them are traps. */
const WEIGHT: readonly number[] = (() => {
  const w: number[] = [];
  for (let y = 0; y < REV_SIZE; y += 1) {
    for (let x = 0; x < REV_SIZE; x += 1) {
      const cx = Math.min(x, REV_SIZE - 1 - x);
      const cy = Math.min(y, REV_SIZE - 1 - y);
      if (cx === 0 && cy === 0) w.push(120);
      else if (cx === 0 || cy === 0) w.push(12);
      else if (cx === 1 && cy === 1) w.push(-30);
      else if (cx === 1 || cy === 1) w.push(-6);
      else w.push(0);
    }
  }
  return w;
})();

/** Heuristic value of playing `index` for `mark`: position + stones flipped. */
export function revPointValue(cells: readonly string[], index: number, mark: RevMark): number {
  return (WEIGHT[index] ?? 0) + revFlips(cells, index, mark).length * 2;
}

function ai(state: RevState, level: Difficulty, seed: number): RevAction | null {
  if (state.done || state.turn !== 'w') return null; // the human is `b`
  const legal = revLegalMoves(state.cells, 'w');
  if (legal.length === 0) return null;
  const rng = createRng((seed + state.moves.length * 2654435761) >>> 0);
  if (level === 1) return { kind: 'place', index: legal[rng.int(legal.length)] };
  const scored = legal.map((index) => ({ index, score: revPointValue(state.cells, index, 'w') }));
  scored.sort((a, c) => c.score - a.score || a.index - c.index);
  if (level === 2 && scored.length > 1 && rng.chance(0.25)) {
    return { kind: 'place', index: scored[1].index };
  }
  return { kind: 'place', index: scored[0].index };
}

function hint(state: RevState): RevAction | null {
  if (state.done) return null;
  const legal = revLegalMoves(state.cells, state.turn);
  if (legal.length === 0) return null;
  let best = legal[0];
  let bestScore = revPointValue(state.cells, best, state.turn);
  for (const index of legal.slice(1)) {
    const score = revPointValue(state.cells, index, state.turn);
    if (score > bestScore) {
      best = index;
      bestScore = score;
    }
  }
  return { kind: 'place', index: best };
}

export const reversi: GameSpec<RevState, RevAction> = {
  meta: REV_META,
  create,
  reduce,
  view,
  ai,
  hint,
  outcome,
};

/** Pointer hit (from `classic-render`'s hit test) → action. */
export function revHitToAction(hit: { kind: string; x?: number; y?: number; index?: number }): RevAction | null {
  let index = -1;
  if (hit.kind === 'grid' && typeof hit.x === 'number' && typeof hit.y === 'number') {
    if (Number.isInteger(hit.x) && Number.isInteger(hit.y) && hit.x >= 0 && hit.x < REV_SIZE && hit.y >= 0 && hit.y < REV_SIZE) {
      index = hit.y * REV_SIZE + hit.x;
    }
  } else if (hit.kind === 'cell' && typeof hit.index === 'number') {
    index = hit.index;
  }
  if (!Number.isInteger(index) || index < 0 || index >= REV_CELLS) return null;
  return { kind: 'place', index };
}
