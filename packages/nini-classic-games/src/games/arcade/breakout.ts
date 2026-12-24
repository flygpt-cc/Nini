/**
 * C100-113 打砖块 / Brick Buster — a paddle slides along the floor, a ball
 * bounces off walls, bricks and the paddle, and each level is cleared brick by
 * brick over three layouts.
 *
 * The kernel owns only geometry and scoring: the host calls `{ kind: 'tick' }`
 * on a timer (`state.tickMs` is the current interval) to advance the ball, and
 * the player sends `steer` / `serve`. Every value is stored on the state — the
 * only randomness is the initial horizontal ball direction, drawn from
 * `createRng(seed)` — so `(seed, actions)` always rebuilds the same board.
 */
import type {
  CreateOptions,
  Difficulty,
  GameEvent,
  GameMeta,
  GameSpec,
  GridCell,
  Outcome,
  StepResult,
  View,
} from '../../kernel/types.ts';
import { createRng } from '../../kernel/rng.ts';

export interface BrBall {
  x: number;
  y: number;
  dx: -1 | 1;
  dy: -1 | 1;
}

export interface BrState {
  seed: number;
  cols: number;
  rows: number;
  /** Row-major; `''` for empty, else the brick's remaining hit points `'1' | '2'`. */
  bricks: string[];
  /** Left column of the paddle. */
  paddleX: number;
  paddleW: number;
  /** The ball; while `ready` it rests on top of the paddle until served. */
  ball: BrBall;
  /** `true` between a miss (or level start) and the next `serve`. */
  ready: boolean;
  score: number;
  lives: number;
  level: number;
  bricksLeft: number;
  /** Current clock interval in milliseconds. */
  tickMs: number;
  ticks: number;
  status: 'playing' | 'over' | 'won';
  difficulty: Difficulty;
  mode: CreateOptions['mode'];
}

export type BrAction =
  | { kind: 'steer'; dir: -1 | 1 }
  | { kind: 'serve' }
  | { kind: 'tick'; tick: number }
  | { kind: 'restart' };

export const BR_META: GameMeta = {
  id: 'breakout',
  slug: 'breakout',
  titleZh: '打砖块',
  titleEn: 'Brick Buster',
  family: 'arcade',
  tags: ['classic', 'arcade', 'reflex'],
  players: 1,
  modes: ['solo'],
  durationMin: 4,
  difficulty: 2,
  icon: 'breakout',
  version: 1,
};

export const BR_COLS = 12;
export const BR_ROWS = 18;
export const BR_PADDLE_W = 3;
export const BR_LIVES = 3;
/** Bricks start one row below the ceiling, one column in from each wall. */
export const BR_BRICK_X0 = 1;
export const BR_BRICK_Y0 = 1;
export const BR_BRICK_W = 10;

/**
 * Level layouts, top row first. Each row is `BR_BRICK_W` characters wide:
 * `1` = one hit, `2` = two hits. Level `n` reads `BR_LAYOUTS[n - 1]`.
 */
export const BR_LAYOUTS: readonly (readonly string[])[] = [
  ['1111111111', '1111111111', '1111111111', '1111111111'],
  ['2222222222', '2222222222', '1111111111', '1111111111'],
  ['2121212121', '1111111111', '2121212121', '1111111111', '1111111111'],
];

/**
 * Points per hit, keyed by the hit points the brick had before the hit: a
 * 2-brick pays 30 to crack and then 10 to finish (40 in all).
 */
export const BR_BRICK_SCORES: Readonly<Record<string, number>> = { '1': 10, '2': 30 };

/** Gravity-clock interval per difficulty, before the per-level speed-up. */
export const BR_BASE_TICK_MS: Readonly<Record<Difficulty, number>> = { 1: 320, 2: 260, 3: 200 };
export const BR_LEVEL_STEP_MS = 20;
export const BR_MIN_TICK_MS = 120;

/** Brick colours by band, as raw hex so the view never depends on theme keys. */
export const BR_COLORS: readonly string[] = ['#f4c95d', '#e9724c', '#7bc96f', '#5aa9e6', '#c86bfa'];
export const BR_PADDLE_COLOR = '#e6eefc';
export const BR_BALL_COLOR = '#ffffff';

/** Clock interval for a `(difficulty, level)` pair; never below `BR_MIN_TICK_MS`. */
export function brTickMs(difficulty: Difficulty, level: number): number {
  const base = BR_BASE_TICK_MS[difficulty] ?? BR_BASE_TICK_MS[2];
  const lv = Math.max(1, Math.floor(level));
  return Math.max(BR_MIN_TICK_MS, base - BR_LEVEL_STEP_MS * (lv - 1));
}

/** The brick grid for `level` (1-based; clamped to the last layout). */
export function brLoadBricks(level: number, cols = BR_COLS, rows = BR_ROWS): string[] {
  const layout = BR_LAYOUTS[Math.min(Math.max(1, level), BR_LAYOUTS.length) - 1];
  const bricks = new Array<string>(cols * rows).fill('');
  for (let r = 0; r < layout.length; r += 1) {
    const y = BR_BRICK_Y0 + r;
    if (y >= rows) break;
    for (let c = 0; c < BR_BRICK_W; c += 1) {
      const x = BR_BRICK_X0 + c;
      if (x >= cols) break;
      bricks[y * cols + x] = layout[r][c];
    }
  }
  return bricks;
}

/** How many bricks are still standing in a brick grid. */
export function brCountBricks(bricks: readonly string[]): number {
  let n = 0;
  for (const b of bricks) if (b !== '') n += 1;
  return n;
}

/** Park the ball on top of the paddle, keeping its horizontal direction. */
export function brAttach(
  paddleX: number,
  paddleW: number,
  rows: number,
  dx: -1 | 1,
): BrBall {
  return { x: paddleX + Math.floor((paddleW - 1) / 2), y: rows - 2, dx, dy: -1 };
}

export function brCreate(seed: number, opts: CreateOptions): BrState {
  const rng = createRng(seed);
  const dx: -1 | 1 = rng.int(2) === 0 ? -1 : 1;
  const cols = BR_COLS;
  const rows = BR_ROWS;
  const paddleW = BR_PADDLE_W;
  const paddleX = Math.floor((cols - paddleW) / 2);
  const bricks = brLoadBricks(1, cols, rows);
  const difficulty = opts.difficulty;
  return {
    seed,
    cols,
    rows,
    bricks,
    paddleX,
    paddleW,
    ball: brAttach(paddleX, paddleW, rows, dx),
    ready: true,
    score: 0,
    lives: BR_LIVES,
    level: 1,
    bricksLeft: brCountBricks(bricks),
    tickMs: brTickMs(difficulty, 1),
    ticks: 0,
    status: 'playing',
    difficulty,
    mode: opts.mode,
  };
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export function brReduce(state: BrState, action: BrAction): StepResult<BrState> {
  if (action.kind === 'restart') {
    return {
      state: brCreate(state.seed, { mode: state.mode, difficulty: state.difficulty }),
      events: [{ kind: 'restart' }],
    };
  }
  if (state.status !== 'playing') return { state, events: [], invalid: true };

  if (action.kind === 'steer') {
    if (action.dir !== -1 && action.dir !== 1) return { state, events: [], invalid: true };
    const maxX = state.cols - state.paddleW;
    const paddleX = clamp(state.paddleX + action.dir, 0, maxX);
    if (paddleX === state.paddleX) return { state, events: [], invalid: true };
    const ball = state.ready
      ? brAttach(paddleX, state.paddleW, state.rows, state.ball.dx)
      : state.ball;
    return { state: { ...state, paddleX, ball }, events: [{ kind: 'steer', x: paddleX }] };
  }

  if (action.kind === 'serve') {
    if (!state.ready) return { state, events: [], invalid: true };
    return {
      state: { ...state, ready: false, ball: { ...state.ball, dy: -1 } },
      events: [{ kind: 'serve' }],
    };
  }

  if (action.kind !== 'tick') return { state, events: [], invalid: true };

  // ---------------------------------------------------------------- the tick
  const ticks = state.ticks + 1;
  if (state.ready) {
    // The clock moves on; the ball waits for the serve.
    return { state: { ...state, ticks }, events: [] };
  }

  const { cols, rows, paddleX, paddleW } = state;
  const events: GameEvent[] = [];
  let bricks = state.bricks;
  let bricksLeft: number = state.bricksLeft;
  let score: number = state.score;
  let lives: number = state.lives;
  let level: number = state.level;
  let status: BrState['status'] = state.status;
  let tickMs: number = state.tickMs;
  let ready: boolean = state.ready;

  const { x, y } = state.ball;
  let dx: -1 | 1 = state.ball.dx;
  let dy: -1 | 1 = state.ball.dy;

  // One diagonal step, then resolve walls from the inside out.
  let nx = x + dx;
  let ny = y + dy;
  if (nx < 0) {
    nx = 0;
    dx = 1;
    events.push({ kind: 'wall', side: 'left' });
  } else if (nx >= cols) {
    nx = cols - 1;
    dx = -1;
    events.push({ kind: 'wall', side: 'right' });
  }
  if (ny < 0) {
    ny = 0;
    dy = 1;
    events.push({ kind: 'wall', side: 'top' });
  }

  if (ny >= rows - 1) {
    // The floor row is the paddle's row: a hit bounces, anything else misses.
    if (nx >= paddleX && nx < paddleX + paddleW) {
      const center = paddleX + Math.floor((paddleW - 1) / 2);
      const off = nx - center;
      if (off < 0) dx = -1;
      else if (off > 0) dx = 1;
      ny = rows - 2;
      dy = -1;
      events.push({ kind: 'paddle', off });
    } else {
      lives -= 1;
      events.push({ kind: 'miss', lives });
      if (lives <= 0) {
        status = 'over';
        ny = rows - 1;
        events.push({ kind: 'over' });
      } else {
        ready = true;
        const parked = brAttach(paddleX, paddleW, rows, dx);
        nx = parked.x;
        ny = parked.y;
        dy = -1;
      }
    }
  } else {
    // Bricks live above the paddle row; the ball bounces back without entering.
    const bi = ny * cols + nx;
    const brick = bricks[bi];
    if (brick !== '') {
      const hitX = nx;
      const hitY = ny;
      const hp = (Number(brick) || 1) - 1;
      const points = BR_BRICK_SCORES[brick] ?? 10;
      dy = dy === 1 ? -1 : 1;
      ny = y;
      bricks = [...bricks];
      score += points;
      if (hp <= 0) {
        bricks[bi] = '';
        bricksLeft -= 1;
        events.push({ kind: 'brick', x: hitX, y: hitY, points });
        if (bricksLeft <= 0) {
          if (level < BR_LAYOUTS.length) {
            level += 1;
            bricks = brLoadBricks(level, cols, rows);
            bricksLeft = brCountBricks(bricks);
            tickMs = brTickMs(state.difficulty, level);
            ready = true;
            const parked = brAttach(paddleX, paddleW, rows, dx);
            nx = parked.x;
            ny = parked.y;
            dy = -1;
            events.push({ kind: 'level', level });
          } else {
            status = 'won';
            events.push({ kind: 'win' });
          }
        }
      } else {
        bricks[bi] = String(hp);
        events.push({ kind: 'crack', x: hitX, y: hitY, points });
      }
    }
  }

  const ball: BrBall = { x: nx, y: ny, dx, dy };
  const next: BrState = {
    ...state,
    bricks,
    ball,
    ready,
    score,
    lives,
    level,
    bricksLeft,
    tickMs,
    ticks,
    status,
  };
  return { state: next, events };
}

/**
 * Where the ball would reach the paddle row if nothing blocked it. Walls
 * bounce with a one-step hold (`x + dx` clamps at 0 / `cols - 1` before the
 * direction flips), so the horizontal walk is a triangle wave of period
 * `2 * cols` over `0..cols-1`: `fold(x + steps)` for a right-moving ball and
 * its mirror image for a left-moving one.
 */
export function brLandingX(state: BrState): number {
  const { cols, rows, ball } = state;
  if (ball.dy < 0) return ball.x;
  const steps = rows - 1 - ball.y;
  if (steps <= 0) return ball.x;
  const span = cols - 1;
  if (span <= 0) return 0;
  const period = 2 * (span + 1);
  const fold = (q: number): number => {
    const m = ((q % period) + period) % period;
    return m <= span ? m : period - 1 - m;
  };
  return ball.dx === 1 ? fold(ball.x + steps) : span - fold(span - ball.x + steps);
}

export function brHint(state: BrState): BrAction | null {
  if (state.status !== 'playing') return null;
  if (state.ready) return { kind: 'serve' };
  const target = brLandingX(state);
  const maxX = state.cols - state.paddleW;
  // Anywhere inside the paddle's span is already a save: just let the ball come.
  if (target >= state.paddleX && target < state.paddleX + state.paddleW) {
    return { kind: 'tick', tick: state.ticks };
  }
  if (target > state.paddleX && state.paddleX < maxX) return { kind: 'steer', dir: 1 };
  if (target < state.paddleX && state.paddleX > 0) return { kind: 'steer', dir: -1 };
  return { kind: 'tick', tick: state.ticks };
}

export function brOutcome(state: BrState): Outcome | null {
  if (state.status === 'won') {
    return { result: 'win', score: state.score, detail: `cleared ${BR_LAYOUTS.length} levels` };
  }
  if (state.status === 'over') {
    return { result: 'lose', score: state.score, detail: `down on level ${state.level}` };
  }
  return null;
}

export function brView(state: BrState): View {
  const { cols, rows, bricks, paddleX, paddleW, ball } = state;
  const cells: GridCell[] = [];
  for (let i = 0; i < cols * rows; i += 1) {
    const brick = bricks[i];
    if (brick !== '') {
      const band = (Math.floor(i / cols) - BR_BRICK_Y0) % BR_COLORS.length;
      cells.push({
        text: brick === '2' ? '=' : '#',
        state: brick === '2' ? 'brick-hard' : 'brick',
        color: BR_COLORS[band],
      });
    } else cells.push({ text: ' ', state: 'empty' });
  }
  const row = rows - 1;
  for (let i = 0; i < paddleW; i += 1) {
    const idx = row * cols + paddleX + i;
    if (idx >= 0 && idx < cells.length) {
      cells[idx] = { text: '=', state: 'paddle', color: BR_PADDLE_COLOR };
    }
  }
  cells[ball.y * cols + ball.x] = {
    text: 'o',
    state: 'ball',
    color: BR_BALL_COLOR,
    selected: true,
  };
  return { kind: 'grid', cols, rows, cells, cursor: { x: ball.x, y: ball.y } };
}

/**
 * Pointer hit → action. While the ball is resting, any tap serves it; once it
 * is in play, a tap steers the paddle one step towards the tapped cell (the
 * host's tick loop does the rest). Non-grid hits are not actions.
 */
export function brHitToAction(
  hit: { kind: string; x?: number; y?: number; index?: number },
  state: BrState,
): BrAction | null {
  if (state.status !== 'playing') return null;
  if (state.ready) return { kind: 'serve' };
  let tx = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number' && Number.isInteger(hit.index)) {
    tx = hit.index % state.cols;
  } else if (hit.kind === 'board' && typeof hit.x === 'number' && Number.isInteger(hit.x)) {
    tx = hit.x;
  }
  if (tx < 0 || tx >= state.cols) return null;
  const center = state.paddleX + state.paddleW / 2;
  const dx = tx + 0.5 - center;
  if (Math.abs(dx) < 0.5) return null;
  return { kind: 'steer', dir: dx > 0 ? 1 : -1 };
}

export function brReplay(
  log: readonly BrAction[],
  opts: { seed: number; mode?: CreateOptions['mode']; difficulty?: Difficulty },
): BrState {
  let state = brCreate(opts.seed, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 2 });
  for (const action of log) state = brReduce(state, action).state;
  return state;
}

export const breakout: GameSpec<BrState, BrAction> = {
  meta: BR_META,
  create: brCreate,
  reduce: (state, action) => brReduce(state, action),
  view: (state) => brView(state),
  hint: (state) => brHint(state),
  outcome: (state) => brOutcome(state),
};
