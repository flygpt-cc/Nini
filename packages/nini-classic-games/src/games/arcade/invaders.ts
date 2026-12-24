/**
 * C100-223 太空侵略者 / Invaders — solo arcade defense against a marching
 * formation of aliens.
 *
 * Same pure-kernel real-time shape as pong and snake: the host emits
 * `{ kind: 'tick' }` on a fixed timer and the formation plus every bullet move
 * only on each `tickEvery`-th tick, so the rhythm is a pure function of the
 * tick count and never of wall-clock time. The only randomness is which column
 * fires, drawn from the state LCG — the same (seed, inputs) replays
 * byte-identically.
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

export type IvDir = 'left' | 'right';

/** An enemy shot: one cell, falling one row per step. */
export interface IvShot {
  x: number;
  y: number;
}

export interface IvState {
  seed: number;
  rng: number;
  cols: number;
  rows: number;
  /** Formation box: `fcols` columns wide, `frows` rows tall. */
  fcols: number;
  frows: number;
  /** Leftmost column and top row of the formation box. */
  fx: number;
  fy: number;
  /** `alive[r * fcols + c]`; a killed alien stays in the grid as `false`. */
  alive: boolean[];
  /** Marches right (+1) or left (-1); flipping at a wall drops one row. */
  dir: 1 | -1;
  shipX: number;
  shipY: number;
  lives: number;
  score: number;
  /** Player bullet; `bx = -1` means no round in flight. */
  bx: number;
  by: number;
  shots: IvShot[];
  ticks: number;
  steps: number;
  tickEvery: number;
  fireEvery: number;
  status: 'playing' | 'won' | 'over';
  difficulty: Difficulty;
}

export type IvAction =
  | { kind: 'move'; dir: IvDir }
  | { kind: 'fire' }
  | { kind: 'tick'; tick: number };

export const IV_META: GameMeta = {
  id: 'invaders',
  slug: 'invaders',
  titleZh: '太空侵略者',
  titleEn: 'Invaders',
  family: 'arcade',
  tags: ['classic', 'arcade', 'shooter'],
  players: 1,
  modes: ['solo'],
  durationMin: 3,
  difficulty: 2,
  icon: 'invaders',
  version: 1,
};

export const IV_COLS = 24;
export const IV_ROWS = 18;
export const IV_FCOLS = 8;
export const IV_FROWS = 4;
export const IV_LIVES = 3;
/** Ticks per formation/bullet step (the host ticks every 16 ms). */
export const IV_TICK_EVERY: Record<Difficulty, number> = { 1: 7, 2: 5, 3: 4 };
/** The formation fires once every `fireEvery` steps. */
export const IV_FIRE_EVERY: Record<Difficulty, number> = { 1: 6, 2: 4, 3: 3 };

export function ivNextRng(seed: number): number {
  return (Math.imul(seed, 1664525) + 1013904223) >>> 0;
}

export function ivCreate(seed: number, opts: CreateOptions): IvState {
  const cols = IV_COLS;
  const rows = IV_ROWS;
  const fcols = IV_FCOLS;
  const frows = IV_FROWS;
  const alive: boolean[] = [];
  for (let i = 0; i < fcols * frows; i += 1) alive.push(true);
  return {
    seed: seed >>> 0,
    rng: ivNextRng(seed >>> 0),
    cols,
    rows,
    fcols,
    frows,
    fx: (cols - fcols) >> 1,
    fy: 2,
    alive,
    dir: 1,
    shipX: cols >> 1,
    shipY: rows - 1,
    lives: IV_LIVES,
    score: 0,
    bx: -1,
    by: -1,
    shots: [],
    ticks: 0,
    steps: 0,
    tickEvery: IV_TICK_EVERY[opts.difficulty],
    fireEvery: IV_FIRE_EVERY[opts.difficulty],
    status: 'playing',
    difficulty: opts.difficulty,
  };
}

function invalid(state: IvState): StepResult<IvState> {
  return { state, events: [], invalid: true };
}

/** Index into `alive` of the live alien standing on (x, y), or -1. */
function alienAt(fx: number, fy: number, fcols: number, frows: number, alive: boolean[], x: number, y: number): number {
  const c = x - fx;
  const r = y - fy;
  if (c < 0 || c >= fcols || r < 0 || r >= frows) return -1;
  const i = r * fcols + c;
  return alive[i] ? i : -1;
}

function ivAdvance(state: IvState): StepResult<IvState> {
  const events: GameEvent[] = [];
  const { cols, rows, fcols, frows, shipY } = state;
  let fx = state.fx;
  let fy = state.fy;
  let dir: 1 | -1 = state.dir;
  const alive = state.alive.slice();
  let score = state.score;
  let lives = state.lives;
  let bx = state.bx;
  let by = state.by;
  let shots = state.shots.map((s) => ({ x: s.x, y: s.y }));
  let rng = state.rng;
  let status = state.status;
  const steps = state.steps + 1;

  // 1. The formation marches one column sideways; at a wall it drops a row
  //    and reverses instead.
  const nx = fx + dir;
  if (nx >= 0 && nx + fcols <= cols) {
    fx = nx;
  } else {
    fy += 1;
    dir = dir === 1 ? -1 : 1;
    events.push({ kind: 'bounce', wall: 'side', fy });
  }
  events.push({ kind: 'step', fx, fy, dir });

  // 2. The player's round climbs one row, then resolves a hit.
  if (bx >= 0) {
    by -= 1;
    if (by < 0) {
      bx = -1;
      by = -1;
      events.push({ kind: 'miss' });
    } else {
      const hit = alienAt(fx, fy, fcols, frows, alive, bx, by);
      if (hit >= 0) {
        alive[hit] = false;
        const row = Math.floor(hit / fcols);
        // Top rows are worth more: 10 for the bottom row up to 40 for the top.
        const points = 10 * (frows - row);
        score += points;
        events.push({ kind: 'kill', x: bx, y: by, points, score });
        bx = -1;
        by = -1;
      }
    }
  }

  // 3. Enemy shots fall one row; reaching the ship costs a life, reaching the
  //    floor is a miss.
  const kept: IvShot[] = [];
  let hits = 0;
  for (const s of shots) {
    const y2 = s.y + 1;
    if (y2 >= rows) continue;
    if (y2 === shipY && s.x === state.shipX) {
      hits += 1;
      continue;
    }
    kept.push({ x: s.x, y: y2 });
  }
  shots = kept;
  if (hits > 0) {
    lives = Math.max(0, lives - hits);
    events.push({ kind: 'loseLife', lives });
  }

  // 4. Endings: clearing the sky wins; losing the last life or letting the
  //    formation land loses.
  let low = -1;
  let aliveN = 0;
  for (let i = 0; i < alive.length; i += 1) {
    if (!alive[i]) continue;
    aliveN += 1;
    low = Math.max(low, Math.floor(i / fcols));
  }
  if (aliveN === 0) {
    status = 'won';
    events.push({ kind: 'win', score });
  } else if (lives <= 0) {
    status = 'over';
    events.push({ kind: 'lose', score, reason: 'ship' });
  } else if (low >= 0 && fy + low >= shipY) {
    status = 'over';
    events.push({ kind: 'lose', score, reason: 'land' });
  }

  // 5. The formation fires: the lowest alien of a random live column.
  if (status === 'playing' && steps % state.fireEvery === 0) {
    const columns: number[] = [];
    for (let c = 0; c < fcols; c += 1) {
      for (let r = frows - 1; r >= 0; r -= 1) {
        if (alive[r * fcols + c]) {
          columns.push(r * fcols + c);
          break;
        }
      }
    }
    if (columns.length > 0) {
      rng = ivNextRng(rng);
      const pick = columns[rng % columns.length];
      const c = pick % fcols;
      const r = Math.floor(pick / fcols);
      shots.push({ x: fx + c, y: fy + r + 1 });
      events.push({ kind: 'enemyShoot', x: fx + c, y: fy + r + 1 });
    }
  }

  return {
    state: { ...state, fx, fy, dir, alive, score, lives, bx, by, shots, rng, status, steps },
    events,
  };
}

export function ivReduce(state: IvState, action: IvAction, _ctx?: unknown): StepResult<IvState> {
  if (state.status !== 'playing') return invalid(state);
  if (action.kind === 'move') {
    const dx = action.dir === 'left' ? -1 : action.dir === 'right' ? 1 : 0;
    if (dx === 0) return invalid(state);
    const shipX = state.shipX + dx;
    if (shipX < 0 || shipX >= state.cols) return invalid(state);
    return { state: { ...state, shipX }, events: [{ kind: 'move', shipX }] };
  }
  if (action.kind === 'fire') {
    if (state.bx >= 0) return invalid(state);
    const by = state.shipY - 1;
    return { state: { ...state, bx: state.shipX, by }, events: [{ kind: 'shoot', x: state.shipX, y: by }] };
  }
  if (action.kind === 'tick') {
    const ticks = state.ticks + 1;
    if (ticks % state.tickEvery !== 0) return { state: { ...state, ticks }, events: [] };
    const advanced = ivAdvance({ ...state, ticks });
    return { state: advanced.state, events: advanced.events };
  }
  return invalid(state);
}

export function ivOutcome(state: IvState): Outcome | null {
  if (state.status === 'won') return { result: 'win', score: state.score };
  if (state.status === 'over') return { result: 'lose', score: state.score, detail: `lives-${state.lives}` };
  return null;
}

export function ivView(state: IvState): View {
  const cells: GridCell[] = [];
  for (let i = 0; i < state.cols * state.rows; i += 1) cells.push({});
  for (let r = 0; r < state.frows; r += 1) {
    for (let c = 0; c < state.fcols; c += 1) {
      if (!state.alive[r * state.fcols + c]) continue;
      const x = state.fx + c;
      const y = state.fy + r;
      if (x < 0 || x >= state.cols || y < 0 || y >= state.rows) continue;
      cells[y * state.cols + x] = { text: 'M', color: 'pieceB', state: 'alien' };
    }
  }
  for (const s of state.shots) {
    if (s.x < 0 || s.x >= state.cols || s.y < 0 || s.y >= state.rows) continue;
    cells[s.y * state.cols + s.x] = { text: '!', color: 'danger', state: 'shot' };
  }
  if (state.bx >= 0 && state.by >= 0 && state.bx < state.cols && state.by < state.rows) {
    cells[state.by * state.cols + state.bx] = { text: '|', color: 'accent', state: 'bullet', selected: true };
  }
  cells[state.shipY * state.cols + state.shipX] = { text: '^', color: 'pieceA', state: 'ship' };
  return { kind: 'grid', cols: state.cols, rows: state.rows, cells, cursor: { x: state.shipX, y: state.shipY } };
}

export function ivHint(state: IvState): IvAction | null {
  if (state.status !== 'playing') return null;
  if (state.bx < 0) return { kind: 'fire' };
  // Slide under the live alien nearest the round's column.
  let target = -1;
  let best = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < state.alive.length; i += 1) {
    if (!state.alive[i]) continue;
    const x = state.fx + (i % state.fcols);
    const d = Math.abs(x - state.bx);
    if (d < best) {
      best = d;
      target = x;
    }
  }
  if (target < 0) return { kind: 'tick', tick: state.ticks };
  if (state.shipX < target) return { kind: 'move', dir: 'right' };
  if (state.shipX > target) return { kind: 'move', dir: 'left' };
  return { kind: 'tick', tick: state.ticks };
}

export function ivHitToAction(
  hit: { kind: string; x?: number; y?: number; index?: number },
  state: IvState,
): IvAction | null {
  if (state.status !== 'playing') return null;
  let x = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') {
    const i = hit.index;
    if (Number.isInteger(i) && i >= 0 && i < state.cols * state.rows) x = i % state.cols;
  } else if (hit.kind === 'board' && typeof hit.x === 'number') {
    if (Number.isInteger(hit.x) && hit.x >= 0 && hit.x < state.cols) x = hit.x;
  }
  if (x < 0) return null;
  if (x === state.shipX) return state.bx < 0 ? { kind: 'fire' } : null;
  return { kind: 'move', dir: x < state.shipX ? 'left' : 'right' };
}

export function ivReplay(
  log: readonly IvAction[],
  opts: { seed: number; mode?: CreateOptions['mode']; difficulty?: Difficulty },
): IvState {
  let state = ivCreate(opts.seed, {
    mode: opts.mode ?? 'solo',
    difficulty: opts.difficulty ?? 2,
  });
  for (const action of log) state = ivReduce(state, action).state;
  return state;
}

export const invaders: GameSpec<IvState, IvAction> = {
  meta: IV_META,
  create: ivCreate,
  reduce: ivReduce,
  view: ivView,
  hint: ivHint,
  outcome: ivOutcome,
};
