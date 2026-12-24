/**
 * C100-111 贪吃蛇 / Snake — eat, grow, never bite yourself or the wall.
 *
 * A real-time game in a pure-kernel shape: the host calls `{ kind: 'tick' }`
 * on a timer (`SN_TICK_MS[difficulty]` is the target interval), and `tick`
 * advances the snake one cell. Everything else — food placement, score,
 * game over — is derived from `seed` and the tick count, never from
 * `Math.random` or `Date.now`.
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

export type SnDir = 'up' | 'down' | 'left' | 'right';

export interface SnState {
  seed: number;
  cols: number;
  rows: number;
  /** Body indices, head first. */
  snake: number[];
  /** Heading applied on the next tick. */
  dir: SnDir;
  /** Queued turns (max 2), consumed one per tick. */
  queue: SnDir[];
  /** Food index, or `-1` when the board is full. */
  food: number;
  /** Deterministic PRNG state (LCG) used for food placement. */
  rng: number;
  /** Target timer interval in milliseconds for this difficulty. */
  tickMs: number;
  /** Ticks committed so far. */
  ticks: number;
  eaten: number;
  score: number;
  status: 'playing' | 'over' | 'won';
  difficulty: Difficulty;
}

export type SnAction =
  | { kind: 'dir'; dir: SnDir }
  | { kind: 'tick'; tick: number }
  | { kind: 'restart' };

export const SN_META: GameMeta = {
  id: 'snake',
  slug: 'snake',
  titleZh: '贪吃蛇',
  titleEn: 'Snake',
  family: 'arcade',
  tags: ['classic', 'arcade', 'reflex'],
  players: 1,
  modes: ['solo'],
  durationMin: 3,
  difficulty: 2,
  icon: 'snake',
  version: 1,
};

export const SN_COLS = 15;
export const SN_ROWS = 15;
export const SN_START_LEN = 3;
/** Points per food, times a small difficulty bonus. */
export const SN_FOOD_SCORE = 10;

export const SN_TICK_MS: Record<Difficulty, number> = { 1: 200, 2: 140, 3: 100 };

export const SN_DIRS: Record<SnDir, readonly [number, number]> = {
  up: [-1, 0],
  down: [1, 0],
  left: [0, -1],
  right: [0, 1],
};

export const SN_OPPOSITE: Record<SnDir, SnDir> = {
  up: 'down',
  down: 'up',
  left: 'right',
  right: 'left',
};

export const SN_DIR_ORDER: readonly SnDir[] = ['up', 'down', 'left', 'right'];

/** One LCG step — the only source of randomness in this game. */
export function snNextRng(seed: number): number {
  return (Math.imul(seed, 1664525) + 1013904223) >>> 0;
}

/** Cell index one step from `index` in `dir`, or `-1` when it leaves the board. */
export function snStep(index: number, dir: SnDir, cols: number, rows: number): number {
  const delta = SN_DIRS[dir];
  const x = index % cols;
  const y = (index - x) / cols;
  const nx = x + delta[1];
  const ny = y + delta[0];
  if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) return -1;
  return ny * cols + nx;
}

/** Every cell the snake does not occupy, in row-major order. */
export function snFreeCells(state: SnState): number[] {
  const taken = new Set(state.snake);
  const free: number[] = [];
  for (let i = 0; i < state.cols * state.rows; i += 1) {
    if (!taken.has(i)) free.push(i);
  }
  return free;
}

/** Place food on a free cell using the state's PRNG; `-1` when the board is full. */
export function snPlaceFood(state: SnState): { food: number; rng: number } {
  const free = snFreeCells(state);
  if (free.length === 0) return { food: -1, rng: state.rng };
  const rng = snNextRng(state.rng);
  return { food: free[rng % free.length], rng };
}

export function snCreate(seed: number, opts: CreateOptions): SnState {
  const cols = SN_COLS;
  const rows = SN_ROWS;
  const cx = Math.floor(cols / 2);
  const cy = Math.floor(rows / 2);
  const head = cy * cols + cx;
  const snake: number[] = [];
  for (let i = 0; i < SN_START_LEN; i += 1) snake.push(head - i);
  const base: SnState = {
    seed,
    cols,
    rows,
    snake,
    dir: 'right',
    queue: [],
    food: -1,
    rng: (Math.abs(Math.trunc(seed)) % 4294967296) >>> 0,
    tickMs: SN_TICK_MS[opts.difficulty],
    ticks: 0,
    eaten: 0,
    score: 0,
    status: 'playing',
    difficulty: opts.difficulty,
  };
  const placed = snPlaceFood(base);
  return { ...base, food: placed.food, rng: placed.rng };
}

/** The direction the next tick will use (last queued turn, else the heading). */
export function snHeading(state: SnState): SnDir {
  return state.queue.length > 0 ? state.queue[state.queue.length - 1] : state.dir;
}

/** Directions that are legal to queue right now (no no-op, no 180° turn). */
export function snLegalTurns(state: SnState): SnDir[] {
  const heading = snHeading(state);
  return SN_DIR_ORDER.filter((d) => d !== heading && d !== SN_OPPOSITE[heading]);
}

/** Directions whose next tick does not immediately hit a wall or the body. */
export function snSafeTurns(state: SnState): SnDir[] {
  return snLegalTurns(state).filter((d) => {
    const next = snStep(state.snake[0], d, state.cols, state.rows);
    if (next < 0) return false;
    const tail = state.snake[state.snake.length - 1];
    return next === state.food || !state.snake.includes(next) || (next === tail && next !== state.food);
  });
}

export function snReduce(state: SnState, action: SnAction): StepResult<SnState> {
  if (action.kind === 'restart') {
    return { state: snCreate(state.seed, { mode: 'solo', difficulty: state.difficulty }), events: [{ kind: 'restart' }] };
  }
  if (action.kind === 'dir') {
    if (state.status !== 'playing') return { state, events: [], invalid: true };
    const dir = action.dir;
    if (!SN_DIRS[dir]) return { state, events: [], invalid: true };
    const heading = snHeading(state);
    if (dir === heading || dir === SN_OPPOSITE[heading]) return { state, events: [], invalid: true };
    if (state.queue.length >= 2) return { state, events: [], invalid: true };
    return { state: { ...state, queue: [...state.queue, dir] }, events: [{ kind: 'turn', dir }] };
  }
  if (action.kind !== 'tick') return { state, events: [], invalid: true };
  if (state.status !== 'playing') return { state, events: [], invalid: true };

  const dir = state.queue.length > 0 ? state.queue[0] : state.dir;
  const queue = state.queue.length > 0 ? state.queue.slice(1) : state.queue;
  const head = state.snake[0];
  const next = snStep(head, dir, state.cols, state.rows);
  const events: GameEvent[] = [];

  if (next < 0) {
    return {
      state: { ...state, dir, queue, ticks: state.ticks + 1, status: 'over' },
      events: [{ kind: 'crash', reason: 'wall' }],
    };
  }
  const willEat = next === state.food;
  const tail = state.snake[state.snake.length - 1];
  const bodyHit = state.snake.includes(next) && !(next === tail && !willEat);
  if (bodyHit) {
    return {
      state: { ...state, dir, queue, ticks: state.ticks + 1, status: 'over' },
      events: [{ kind: 'crash', reason: 'self' }],
    };
  }

  const grown = willEat ? [...state.snake] : state.snake.slice(0, -1);
  const snake = [next, ...grown];
  let nextState: SnState = {
    ...state,
    snake,
    dir,
    queue,
    ticks: state.ticks + 1,
    eaten: state.eaten + (willEat ? 1 : 0),
    score: state.score + (willEat ? SN_FOOD_SCORE * state.difficulty : 0),
  };
  if (willEat) {
    const placed = snPlaceFood(nextState);
    nextState = { ...nextState, food: placed.food, rng: placed.rng };
    events.push({ kind: 'eat', at: next, eaten: nextState.eaten });
    if (placed.food < 0) {
      nextState = { ...nextState, status: 'won' };
      events.push({ kind: 'win', score: nextState.score });
    }
  }
  return { state: nextState, events };
}

export function snView(state: SnState): View {
  const cells = [];
  const head = state.snake[0];
  const body = new Set(state.snake.slice(1));
  for (let i = 0; i < state.cols * state.rows; i += 1) {
    if (i === head) cells.push({ text: '@', state: 'head', color: 'player', selected: true });
    else if (body.has(i)) cells.push({ text: 'o', state: 'body', color: 'snake' });
    else if (i === state.food) cells.push({ text: '*', state: 'food', color: 'food' });
    else cells.push({ text: ' ', state: 'floor' });
  }
  return {
    kind: 'grid',
    cols: state.cols,
    rows: state.rows,
    cells,
    cursor: { x: head % state.cols, y: Math.floor(head / state.cols) },
  };
}

/** Follow the heading while it is safe; otherwise take the safest legal turn. */
export function snHint(state: SnState): SnAction | null {
  if (state.status !== 'playing') return null;
  const heading = state.queue.length > 0 ? state.queue[0] : state.dir;
  const straight = snStep(state.snake[0], heading, state.cols, state.rows);
  const tail = state.snake[state.snake.length - 1];
  const straightSafe =
    straight >= 0
    && (straight === state.food || !state.snake.includes(straight) || (straight === tail && straight !== state.food));
  if (straightSafe) return { kind: 'tick', tick: state.ticks };
  const safe = snSafeTurns(state);
  if (safe.length === 0) return null;
  return { kind: 'dir', dir: safe[0] };
}

export function snOutcome(state: SnState): Outcome | null {
  if (state.status === 'over') {
    return { result: 'lose', score: state.score, detail: `吃到 ${state.eaten} 个 · ${state.ticks} ticks` };
  }
  if (state.status === 'won') {
    return { result: 'win', score: state.score, detail: `满盘 ${state.eaten} 个` };
  }
  return null;
}

/**
 * Pointer hit → action. A tap on the grid turns the snake towards that cell,
 * judged from the head's cell (dominant axis wins). Taps that would reverse or
 * repeat the current heading, the head's own cell, and non-grid hits are not moves.
 */
export function snHitToAction(
  hit: { kind: string; x?: number; y?: number; index?: number },
  state: SnState,
): SnAction | null {
  if (state.status !== 'playing') return null;
  let index = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') {
    index = hit.index;
  } else if (hit.kind === 'board' && typeof hit.x === 'number' && typeof hit.y === 'number') {
    const { x, y } = hit;
    if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < state.cols && y >= 0 && y < state.rows) {
      index = y * state.cols + x;
    }
  }
  if (!Number.isInteger(index) || index < 0 || index >= state.cols * state.rows) return null;
  const head = state.snake[0] ?? -1;
  if (head < 0 || index === head) return null;
  const dx = (index % state.cols) - (head % state.cols);
  const dy = Math.floor(index / state.cols) - Math.floor(head / state.cols);
  const dir: SnDir = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up';
  const heading = snHeading(state);
  if (dir === heading || dir === SN_OPPOSITE[heading]) return null;
  return { kind: 'dir', dir };
}

export function snReplay(
  log: readonly SnAction[],
  opts: { seed: number; mode?: CreateOptions['mode']; difficulty?: Difficulty },
): SnState {
  let state = snCreate(opts.seed, {
    mode: opts.mode ?? 'solo',
    difficulty: opts.difficulty ?? 2,
  });
  for (const action of log) state = snReduce(state, action).state;
  return state;
}

export const snake: GameSpec<SnState, SnAction> = {
  meta: SN_META,
  create: snCreate,
  reduce: (state, action) => snReduce(state, action),
  view: snView,
  hint: (state) => snHint(state),
  outcome: (state) => snOutcome(state),
};
