/**
 * C100-222 乒乓球 / Pong — solo against a deterministic right paddle.
 *
 * Real-time in the pure-kernel shape (same as snake): the host emits
 * `{ kind: 'tick' }` on a fixed timer and the ball only moves on every
 * `tickEvery`-th tick, so the rhythm is a pure function of the tick count and
 * never of wall-clock time. All randomness comes from the state LCG.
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

export type PgDir = 'up' | 'down';

export interface PgState {
  seed: number;
  rng: number;
  cols: number;
  rows: number;
  padLen: number;
  /** Ball cell. */
  bx: number;
  by: number;
  /** Ball heading, each component ±1. */
  bdx: number;
  bdy: number;
  /** Top row of the player's (left) paddle. */
  ly: number;
  /** Top row of the AI (right) paddle. */
  ry: number;
  /** Points: player (left) and AI (right). */
  sl: number;
  sr: number;
  ticks: number;
  moves: number;
  tickEvery: number;
  aiEvery: number;
  winScore: number;
  status: 'playing' | 'won' | 'over';
  difficulty: Difficulty;
}

export type PgAction =
  | { kind: 'move'; dir: PgDir }
  | { kind: 'tick'; tick: number };

export const PG_META: GameMeta = {
  id: 'pong',
  slug: 'pong',
  titleZh: '乒乓球',
  titleEn: 'Pong',
  family: 'arcade',
  tags: ['classic', 'arcade', 'reflex'],
  players: 1,
  modes: ['solo'],
  durationMin: 3,
  difficulty: 2,
  icon: 'pong',
  version: 1,
};

export const PG_COLS = 30;
export const PG_ROWS = 15;
export const PG_PAD_LEN = 4;
export const PG_WIN = 7;
/** Ticks per ball move (the host ticks every 16 ms). */
export const PG_TICK_EVERY: Record<Difficulty, number> = { 1: 7, 2: 6, 3: 5 };
/** The AI paddle moves once every `aiEvery` ball moves. */
export const PG_AI_EVERY: Record<Difficulty, number> = { 1: 3, 2: 2, 3: 1 };

export function pgNextRng(seed: number): number {
  return (Math.imul(seed, 1664525) + 1013904223) >>> 0;
}

function bounceDir(rng: number): { bdy: number; rng: number } {
  const next = pgNextRng(rng);
  return { bdy: next % 2 === 0 ? 1 : -1, rng: next };
}

export function pgCreate(seed: number, opts: CreateOptions): PgState {
  const row0 = bounceDir(seed >>> 0);
  const row1 = bounceDir(row0.rng);
  const cols = PG_COLS;
  const rows = PG_ROWS;
  const bdx = row0.bdy === 1 ? 1 : -1;
  return {
    seed: seed >>> 0,
    rng: row1.rng,
    cols,
    rows,
    padLen: PG_PAD_LEN,
    bx: cols >> 1,
    by: rows >> 1,
    bdx,
    bdy: row1.bdy,
    ly: (rows - PG_PAD_LEN) >> 1,
    ry: (rows - PG_PAD_LEN) >> 1,
    sl: 0,
    sr: 0,
    ticks: 0,
    moves: 0,
    tickEvery: PG_TICK_EVERY[opts.difficulty],
    aiEvery: PG_AI_EVERY[opts.difficulty],
    winScore: PG_WIN,
    status: 'playing',
    difficulty: opts.difficulty,
  };
}

function invalid(state: PgState): StepResult<PgState> {
  return { state, events: [], invalid: true };
}

function aiMove(state: PgState): number {
  const target = state.by - (state.padLen >> 1);
  const max = state.rows - state.padLen;
  if (state.ry < target) return Math.min(state.ry + 1, max);
  if (state.ry > target) return Math.max(state.ry - 1, 0);
  return state.ry;
}

function serve(state: PgState, bdx: number, rng: number): { bx: number; by: number; bdx: number; bdy: number; rng: number } {
  const rolled = bounceDir(rng);
  return { bx: state.cols >> 1, by: state.rows >> 1, bdx, bdy: rolled.bdy, rng: rolled.rng };
}

function pgAdvance(state: PgState): StepResult<PgState> {
  const events: GameEvent[] = [];
  const { cols, rows, padLen } = state;
  const { ly } = state;
  let { bx, by, bdx, bdy, ry, sl, sr, rng } = state;
  let status = state.status;
  let moves = state.moves;

  if (moves % state.aiEvery === 0) ry = aiMove({ ...state, ry });

  let nbx = bx + bdx;
  let nby = by + bdy;
  if (nby < 0) {
    nby = 0;
    bdy = -bdy;
    events.push({ kind: 'bounce', wall: 'top' });
  } else if (nby >= rows) {
    nby = rows - 1;
    bdy = -bdy;
    events.push({ kind: 'bounce', wall: 'bottom' });
  }

  if (nbx <= 0) {
    if (nby >= ly && nby < ly + padLen) {
      bdx = 1;
      nbx = 1;
      events.push({ kind: 'hit', side: 'L' });
    } else {
      sr += 1;
      events.push({ kind: 'score', side: 'R', sl, sr });
      const served = serve(state, 1, rng);
      ({ bx, by, bdx, bdy, rng } = served);
      nbx = bx;
      nby = by;
      if (sr >= state.winScore) {
        status = 'over';
        events.push({ kind: 'lose', sl, sr });
      }
    }
  } else if (nbx >= cols - 1) {
    if (nby >= ry && nby < ry + padLen) {
      bdx = -1;
      nbx = cols - 2;
      events.push({ kind: 'hit', side: 'R' });
    } else {
      sl += 1;
      events.push({ kind: 'score', side: 'L', sl, sr });
      const served = serve(state, -1, rng);
      ({ bx, by, bdx, bdy, rng } = served);
      nbx = bx;
      nby = by;
      if (sl >= state.winScore) {
        status = 'won';
        events.push({ kind: 'win', sl, sr });
      }
    }
  }
  moves += 1;
  return {
    state: { ...state, bx: nbx, by: nby, bdx, bdy, ly, ry, sl, sr, rng, moves, status },
    events,
  };
}

export function pgReduce(state: PgState, action: PgAction, _ctx?: unknown): StepResult<PgState> {
  if (state.status !== 'playing') return invalid(state);
  if (action.kind === 'move') {
    const dy = action.dir === 'up' ? -1 : action.dir === 'down' ? 1 : 0;
    if (dy === 0) return invalid(state);
    const ly = state.ly + dy;
    if (ly < 0 || ly > state.rows - state.padLen) return invalid(state);
    return { state: { ...state, ly }, events: [{ kind: 'move', ly }] };
  }
  if (action.kind === 'tick') {
    const ticks = state.ticks + 1;
    if (ticks % state.tickEvery !== 0) return { state: { ...state, ticks }, events: [] };
    const advanced = pgAdvance({ ...state, ticks });
    return { state: advanced.state, events: advanced.events };
  }
  return invalid(state);
}

export function pgOutcome(state: PgState): Outcome | null {
  const detail = `${state.sl}-${state.sr}`;
  if (state.status === 'won') return { result: 'win', score: state.sl, detail };
  if (state.status === 'over') return { result: 'lose', score: state.sl, detail };
  return null;
}

export function pgView(state: PgState): View {
  const cells: GridCell[] = [];
  for (let i = 0; i < state.cols * state.rows; i += 1) {
    const x = i % state.cols;
    const y = (i - x) / state.cols;
    if (x === 0 && y >= state.ly && y < state.ly + state.padLen) {
      cells.push({ text: '|', color: 'pieceA', state: 'paddle' });
    } else if (x === state.cols - 1 && y >= state.ry && y < state.ry + state.padLen) {
      cells.push({ text: '|', color: 'pieceB', state: 'paddle' });
    } else if (x === state.bx && y === state.by) {
      cells.push({ text: 'o', color: 'accent', state: 'ball', selected: true });
    } else {
      cells.push({});
    }
  }
  return { kind: 'grid', cols: state.cols, rows: state.rows, cells, cursor: { x: state.bx, y: state.by } };
}

export function pgHint(state: PgState): PgAction | null {
  if (state.status !== 'playing') return null;
  const center = state.ly + (state.padLen >> 1);
  const last = state.rows - state.padLen;
  if (state.by < center && state.ly > 0) return { kind: 'move', dir: 'up' };
  if (state.by > center && state.ly < last) return { kind: 'move', dir: 'down' };
  return { kind: 'tick', tick: state.ticks };
}

export function pgHitToAction(
  hit: { kind: string; x?: number; y?: number; index?: number },
  state: PgState,
): PgAction | null {
  if (state.status !== 'playing') return null;
  let row = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') {
    row = Math.floor(hit.index / state.cols);
  } else if (hit.kind === 'board' && typeof hit.y === 'number') {
    row = hit.y;
  }
  if (!Number.isInteger(row) || row < 0 || row >= state.rows) return null;
  const center = state.ly + (state.padLen >> 1);
  if (row < center) return { kind: 'move', dir: 'up' };
  if (row > center) return { kind: 'move', dir: 'down' };
  return null;
}

export function pgReplay(
  log: readonly PgAction[],
  opts: { seed: number; mode?: CreateOptions['mode']; difficulty?: Difficulty },
): PgState {
  let state = pgCreate(opts.seed, {
    mode: opts.mode ?? 'solo',
    difficulty: opts.difficulty ?? 2,
  });
  for (const action of log) state = pgReduce(state, action).state;
  return state;
}

export const pong: GameSpec<PgState, PgAction> = {
  meta: PG_META,
  create: pgCreate,
  reduce: pgReduce,
  view: pgView,
  hint: pgHint,
  outcome: pgOutcome,
};
