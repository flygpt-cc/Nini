/**
 * C100-112 方块下落 / Falling Blocks — seven shapes fall, rotate and complete
 * rows on a 10×20 well.
 *
 * The kernel owns only geometry and scoring: the host calls `{ kind: 'tick' }`
 * on a timer (`state.tickMs` is the current target interval) for gravity, and
 * the player sends `move` / `rotate` / `soft` / `hard`. The seven-bag queue is
 * drawn from a state-carried LCG, so `(seed, actions)` always reproduce the
 * same board — never `Math.random`, never `Date.now`.
 */
import type {
  CreateOptions,
  Difficulty,
  GameEvent,
  GameMeta,
  GameSpec,
  GridCell,
  GridView,
  Outcome,
  StepResult,
  View,
} from '../../kernel/types.ts';

export type TfShape = 'I' | 'O' | 'T' | 'S' | 'Z' | 'J' | 'L';

export interface TfPiece {
  shape: TfShape;
  /** 0..3, clockwise quarter-turns from the spawn orientation. */
  rot: number;
  /** Top-left of the piece's bounding box, in board cells. */
  x: number;
  y: number;
}

export interface TfState {
  seed: number;
  cols: number;
  rows: number;
  /** Row-major; `''` for empty, else the letter of the shape that locked there. */
  board: string[];
  /** The falling piece, or `null` once the game is over. */
  piece: TfPiece | null;
  /** Upcoming shapes; `bag[0]` is the next piece. Never empty while playing. */
  bag: TfShape[];
  /** Deterministic PRNG state (LCG) for the seven-bag queue. */
  rng: number;
  /** Current gravity interval in milliseconds. */
  tickMs: number;
  ticks: number;
  /** Pieces locked so far. */
  pieces: number;
  lines: number;
  score: number;
  level: number;
  status: 'playing' | 'over';
  difficulty: Difficulty;
  mode: CreateOptions['mode'];
}

export type TfAction =
  | { kind: 'move'; dx: -1 | 1 }
  | { kind: 'rotate'; dir: 1 | -1 }
  | { kind: 'soft' }
  | { kind: 'hard' }
  | { kind: 'tick'; tick: number }
  | { kind: 'restart' };

export const TF_META: GameMeta = {
  id: 'tile-fall',
  slug: 'tile-fall',
  titleZh: '方块下落',
  titleEn: 'Falling Blocks',
  family: 'arcade',
  tags: ['classic', 'arcade', 'puzzle'],
  players: 1,
  modes: ['solo'],
  durationMin: 4,
  difficulty: 2,
  icon: 'tile-fall',
  version: 1,
};

export const TF_COLS = 10;
export const TF_ROWS = 20;
export const TF_SHAPES: readonly TfShape[] = ['I', 'O', 'T', 'S', 'Z', 'J', 'L'];

/** Bounding-box side for each shape (4 for I, 2 for O, 3 otherwise). */
export const TF_BOX: Record<TfShape, number> = { I: 4, O: 2, T: 3, S: 3, Z: 3, J: 3, L: 3 };

/** Spawn orientation, as `[x, y]` cells inside the bounding box. */
export const TF_BASE: Record<TfShape, ReadonlyArray<readonly [number, number]>> = {
  I: [[0, 1], [1, 1], [2, 1], [3, 1]],
  O: [[0, 0], [1, 0], [0, 1], [1, 1]],
  T: [[1, 0], [0, 1], [1, 1], [2, 1]],
  S: [[1, 0], [2, 0], [0, 1], [1, 1]],
  Z: [[0, 0], [1, 0], [1, 1], [2, 1]],
  J: [[0, 0], [0, 1], [1, 1], [2, 1]],
  L: [[2, 0], [0, 1], [1, 1], [2, 1]],
};

/** View colour per shape (plain hex, so the view stays theme-independent). */
export const TF_COLORS: Record<TfShape, string> = {
  I: '#22d3ee',
  O: '#facc15',
  T: '#c084fc',
  S: '#4ade80',
  Z: '#f87171',
  J: '#60a5fa',
  L: '#fb923c',
};

/** Score for clearing 0..4 rows at once, before the level multiplier. */
export const TF_LINE_SCORES: readonly number[] = [0, 100, 300, 500, 800];
export const TF_LINES_PER_LEVEL = 10;
export const TF_MAX_LEVEL = 15;
export const TF_HARD_DROP_SCORE = 2;
export const TF_SOFT_DROP_SCORE = 1;
export const TF_BASE_TICK_MS: Record<Difficulty, number> = { 1: 800, 2: 600, 3: 420 };
export const TF_STEP_MS = 40;
export const TF_MIN_TICK_MS = 120;
/** Horizontal wall-kick attempts for a rotation, in order. */
export const TF_KICKS: readonly number[] = [0, -1, 1, -2, 2];

/** Rotate a cell list one quarter-turn clockwise inside a `box`×`box` square. */
function tfRotateOnce(
  cells: ReadonlyArray<readonly [number, number]>,
  box: number,
): Array<readonly [number, number]> {
  return cells.map(([x, y]) => [box - 1 - y, x] as const);
}

/** All four rotations of every shape, derived once at module load. */
export const TF_ROTS: Record<TfShape, ReadonlyArray<ReadonlyArray<readonly [number, number]>>> = (() => {
  const out = {} as Record<TfShape, ReadonlyArray<ReadonlyArray<readonly [number, number]>>>;
  for (const shape of TF_SHAPES) {
    const box = TF_BOX[shape];
    const rots: Array<ReadonlyArray<readonly [number, number]>> = [TF_BASE[shape]];
    for (let r = 1; r < 4; r += 1) rots.push(tfRotateOnce(rots[r - 1], box));
    out[shape] = rots;
  }
  return out;
})();

/** One LCG step — the only source of randomness in this game. */
export function tfNextRng(seed: number): number {
  return (Math.imul(seed, 1664525) + 1013904223) >>> 0;
}

/** One shuffled seven-bag drawn from the LCG. */
export function tfDrawBag(rng: number): { bag: TfShape[]; rng: number } {
  const bag = [...TF_SHAPES];
  let r = rng;
  for (let i = bag.length - 1; i > 0; i -= 1) {
    r = tfNextRng(r);
    const j = r % (i + 1);
    const tmp = bag[i];
    bag[i] = bag[j];
    bag[j] = tmp;
  }
  return { bag, rng: r };
}

/** Target gravity interval for a difficulty and level. */
export function tfTickMs(difficulty: Difficulty, level: number): number {
  return Math.max(TF_MIN_TICK_MS, TF_BASE_TICK_MS[difficulty] - (level - 1) * TF_STEP_MS);
}

/** The four cells a piece covers, in board coordinates. */
export function tfPieceCells(piece: TfPiece): Array<{ x: number; y: number }> {
  const cells = TF_ROTS[piece.shape][((piece.rot % 4) + 4) % 4];
  return cells.map(([dx, dy]) => ({ x: piece.x + dx, y: piece.y + dy }));
}

/** True when every cell of the piece is on the board and empty. */
export function tfFits(cols: number, rows: number, board: readonly string[], piece: TfPiece): boolean {
  for (const c of tfPieceCells(piece)) {
    if (c.x < 0 || c.x >= cols || c.y < 0 || c.y >= rows) return false;
    if (board[c.y * cols + c.x] !== '') return false;
  }
  return true;
}

/** Spawn position for a shape: horizontally centred, top row of its box. */
export function tfSpawnPiece(cols: number, shape: TfShape): TfPiece {
  return { shape, rot: 0, x: Math.floor((cols - TF_BOX[shape]) / 2), y: 0 };
}

/** Pop the next shape from the bag (refilling a seven-bag as needed) and spawn it. */
export function tfSpawn(state: TfState): TfState {
  let bag = state.bag;
  let rng = state.rng;
  if (bag.length === 0) {
    const drawn = tfDrawBag(rng);
    bag = drawn.bag;
    rng = drawn.rng;
  }
  const shape = bag[0];
  let rest = bag.slice(1);
  if (rest.length === 0) {
    const drawn = tfDrawBag(rng);
    rest = drawn.bag;
    rng = drawn.rng;
  }
  const piece = tfSpawnPiece(state.cols, shape);
  if (!tfFits(state.cols, state.rows, state.board, piece)) {
    return { ...state, bag: rest, rng, piece: null, status: 'over' };
  }
  return { ...state, bag: rest, rng, piece };
}

export function tfCreate(seed: number, opts: CreateOptions): TfState {
  const base: TfState = {
    seed,
    cols: TF_COLS,
    rows: TF_ROWS,
    board: Array.from({ length: TF_COLS * TF_ROWS }, () => ''),
    piece: null,
    bag: [],
    rng: (Math.abs(Math.trunc(seed)) % 4294967296) >>> 0,
    tickMs: tfTickMs(opts.difficulty, 1),
    ticks: 0,
    pieces: 0,
    lines: 0,
    score: 0,
    level: 1,
    status: 'playing',
    difficulty: opts.difficulty,
    mode: opts.mode,
  };
  return tfSpawn(base);
}

/** Lock the falling piece, clear full rows, spawn the next shape. */
export function tfLock(state: TfState): { state: TfState; events: GameEvent[] } {
  const piece = state.piece;
  if (!piece) return { state, events: [] };
  const { cols, rows } = state;
  const board = [...state.board];
  for (const c of tfPieceCells(piece)) board[c.y * cols + c.x] = piece.shape;
  const kept: string[] = [];
  const clearedRows: number[] = [];
  for (let y = 0; y < rows; y += 1) {
    const row = board.slice(y * cols, (y + 1) * cols);
    if (row.every((ch) => ch !== '')) clearedRows.push(y);
    else kept.push(...row);
  }
  const cleared = clearedRows.length;
  const fresh = Array.from({ length: cols * cleared }, () => '');
  const nextBoard = [...fresh, ...kept];
  const lines = state.lines + cleared;
  const level = Math.min(TF_MAX_LEVEL, 1 + Math.floor(lines / TF_LINES_PER_LEVEL));
  const gain = TF_LINE_SCORES[cleared] * state.level;
  const next: TfState = {
    ...state,
    board: nextBoard,
    piece: null,
    lines,
    score: state.score + gain,
    level,
    tickMs: tfTickMs(state.difficulty, level),
    pieces: state.pieces + 1,
  };
  const events: GameEvent[] = [{ kind: 'lock', shape: piece.shape, cleared, gain }];
  if (cleared > 0) events.push({ kind: 'clear', rows: clearedRows, score: gain });
  const spawned = tfSpawn(next);
  if (spawned.status === 'over') events.push({ kind: 'over' });
  return { state: spawned, events };
}

const tfInvalid = (state: TfState): StepResult<TfState> => ({ state, events: [], invalid: true });

export function tfReduce(state: TfState, action: TfAction): StepResult<TfState> {
  if (action.kind === 'restart') {
    return {
      state: tfCreate(state.seed, { mode: state.mode, difficulty: state.difficulty }),
      events: [{ kind: 'restart' }],
    };
  }
  if (state.status !== 'playing' || !state.piece) return tfInvalid(state);
  const piece = state.piece;
  switch (action.kind) {
    case 'move': {
      const dx = action.dx;
      if (dx !== -1 && dx !== 1) return tfInvalid(state);
      const moved = { ...piece, x: piece.x + dx };
      if (!tfFits(state.cols, state.rows, state.board, moved)) return tfInvalid(state);
      return { state: { ...state, piece: moved }, events: [{ kind: 'move', dx }] };
    }
    case 'rotate': {
      const dir = action.dir === 1 ? 1 : action.dir === -1 ? -1 : 0;
      if (dir === 0) return tfInvalid(state);
      const rot = (piece.rot + (dir === 1 ? 1 : 3)) % 4;
      for (const kick of TF_KICKS) {
        const cand = { ...piece, rot, x: piece.x + kick };
        if (tfFits(state.cols, state.rows, state.board, cand)) {
          return { state: { ...state, piece: cand }, events: [{ kind: 'rotate', dir, kick }] };
        }
      }
      return tfInvalid(state);
    }
    case 'soft': {
      const down = { ...piece, y: piece.y + 1 };
      if (tfFits(state.cols, state.rows, state.board, down)) {
        return { state: { ...state, piece: down, score: state.score + TF_SOFT_DROP_SCORE }, events: [{ kind: 'soft' }] };
      }
      return tfLock(state);
    }
    case 'tick': {
      if (typeof action.tick !== 'number' || !Number.isFinite(action.tick)) return tfInvalid(state);
      const ticks = state.ticks + 1;
      const down = { ...piece, y: piece.y + 1 };
      if (tfFits(state.cols, state.rows, state.board, down)) {
        return { state: { ...state, piece: down, ticks }, events: [{ kind: 'tick', tick: ticks }] };
      }
      return tfLock({ ...state, ticks });
    }
    case 'hard': {
      let dy = 0;
      while (tfFits(state.cols, state.rows, state.board, { ...piece, y: piece.y + dy + 1 })) dy += 1;
      const dropped = { ...piece, y: piece.y + dy };
      const bonus = dy * TF_HARD_DROP_SCORE;
      return tfLock({ ...state, piece: dropped, score: state.score + bonus });
    }
    default:
      return tfInvalid(state);
  }
}

/** Board after hard-dropping + locking the current piece, without spawning. */
export function tfLandBoard(state: TfState): { board: string[]; cleared: number } | null {
  const piece = state.piece;
  if (!piece) return null;
  let dy = 0;
  while (tfFits(state.cols, state.rows, state.board, { ...piece, y: piece.y + dy + 1 })) dy += 1;
  const landed = { ...piece, y: piece.y + dy };
  const { cols, rows } = state;
  const board = [...state.board];
  for (const c of tfPieceCells(landed)) board[c.y * cols + c.x] = piece.shape;
  const kept: string[] = [];
  let cleared = 0;
  for (let y = 0; y < rows; y += 1) {
    const row = board.slice(y * cols, (y + 1) * cols);
    if (row.every((ch) => ch !== '')) cleared += 1;
    else kept.push(...row);
  }
  return { board: [...Array.from({ length: cols * cleared }, () => ''), ...kept], cleared };
}

/** Rough stack quality: 2 per filled row of height, 8 per buried hole. */
export function tfRoughness(board: readonly string[], cols: number, rows: number): number {
  let height = 0;
  let holes = 0;
  for (let x = 0; x < cols; x += 1) {
    let top = rows;
    for (let y = 0; y < rows; y += 1) {
      if (board[y * cols + x] !== '') {
        top = y;
        break;
      }
    }
    height += rows - top;
    for (let y = top + 1; y < rows; y += 1) {
      if (board[y * cols + x] === '') holes += 1;
    }
  }
  return height * 2 + holes * 8;
}

/** The hint candidates, in tie-break order. */
export const TF_HINT_ACTIONS: readonly TfAction[] = [
  { kind: 'rotate', dir: 1 },
  { kind: 'move', dx: -1 },
  { kind: 'move', dx: 1 },
  { kind: 'hard' },
];

/** Pick the legal action whose hard-drop landing is best; tick is the fallback. */
export function tfHint(state: TfState): TfAction | null {
  if (state.status !== 'playing' || !state.piece) return null;
  let best: TfAction | null = null;
  let bestScore = -Infinity;
  for (const action of TF_HINT_ACTIONS) {
    // `hard` locks immediately, so judge it by the landing of the current piece
    // rather than by tfReduce's post-lock state.
    let probe = state;
    if (action.kind !== 'hard') {
      const step = tfReduce(state, action);
      if (step.invalid) continue;
      probe = step.state;
    }
    const landed = tfLandBoard(probe);
    if (!landed) continue;
    const score = landed.cleared * 100 - tfRoughness(landed.board, state.cols, state.rows);
    if (score > bestScore) {
      bestScore = score;
      best = action;
    }
  }
  return best ?? { kind: 'tick', tick: state.ticks };
}

export function tfOutcome(state: TfState): Outcome | null {
  if (state.status !== 'over') return null;
  return {
    result: 'lose',
    score: state.score,
    detail: `消 ${state.lines} 行 · ${state.pieces} 块 · 等级 ${state.level}`,
  };
}

export function tfView(state: TfState): View {
  const { cols, rows, board } = state;
  const active = new Map<number, TfShape>();
  if (state.piece) {
    for (const c of tfPieceCells(state.piece)) active.set(c.y * cols + c.x, state.piece.shape);
  }
  const cells: GridCell[] = [];
  for (let i = 0; i < cols * rows; i += 1) {
    const live = active.get(i);
    const locked = board[i];
    if (live) cells.push({ text: live, state: 'piece', color: TF_COLORS[live], selected: true });
    else if (locked !== '') {
      cells.push({ text: locked, state: 'locked', color: TF_COLORS[locked as TfShape] });
    } else cells.push({ text: ' ', state: 'empty' });
  }
  const view: GridView = { kind: 'grid', cols, rows, cells };
  if (state.piece) view.cursor = { x: state.piece.x, y: state.piece.y };
  return view;
}

/**
 * Pointer hit → action, relative to the falling piece. A tap to the side slides
 * the piece one column that way, a tap well below it hard-drops, a tap above it
 * rotates clockwise, and anything else is a soft drop. Keyboard (DAS/ARR) is the
 * primary control; this only makes the board playable by touch.
 */
export function tfHitToAction(
  hit: { kind: string; x?: number; y?: number; index?: number },
  state: TfState,
): TfAction | null {
  if (state.status !== 'playing' || !state.piece) return null;
  let tx = -1;
  let ty = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number' && Number.isInteger(hit.index)) {
    tx = hit.index % state.cols;
    ty = Math.floor(hit.index / state.cols);
  } else if (hit.kind === 'board' && typeof hit.x === 'number' && typeof hit.y === 'number') {
    if (Number.isInteger(hit.x) && Number.isInteger(hit.y)) {
      tx = hit.x;
      ty = hit.y;
    }
  }
  if (tx < 0 || tx >= state.cols || ty < 0 || ty >= state.rows) return null;
  const piece = state.piece;
  const box = TF_BOX[piece.shape];
  const dx = tx + 0.5 - (piece.x + box / 2);
  const dy = ty + 0.5 - (piece.y + box / 2);
  if (dy >= 2) return { kind: 'hard' };
  if (Math.abs(dx) > Math.abs(dy)) return { kind: 'move', dx: dx > 0 ? 1 : -1 };
  if (dy > 0) return { kind: 'soft' };
  return { kind: 'rotate', dir: 1 };
}

export function tfReplay(
  log: readonly TfAction[],
  opts: { seed: number; mode?: CreateOptions['mode']; difficulty?: Difficulty },
): TfState {
  let state = tfCreate(opts.seed, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 2 });
  for (const action of log) state = tfReduce(state, action).state;
  return state;
}

export const tileFall: GameSpec<TfState, TfAction> = {
  meta: TF_META,
  create: tfCreate,
  reduce: (state, action) => tfReduce(state, action),
  view: tfView,
  hint: (state) => tfHint(state),
  outcome: (state) => tfOutcome(state),
};
