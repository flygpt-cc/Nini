/**
 * C100-219 点格棋 / Dots and Boxes — 5x5 dots, 4x4 boxes. Completing a box
 * scores it and keeps the turn. The 9x9 view grid interleaves dots (`·`),
 * horizontal edges (`─`), vertical edges (`│`) and box owners (`●`/`○`).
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

export const DB_DOTS = 5;
export const DB_BOXES = 4;
export const DB_GRID = 9;
export const DB_EDGES = 40;

export interface DbState {
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  /** Horizontal edges: rows 5 x cols 4, index y * 4 + x. */
  h: boolean[];
  /** Vertical edges: rows 4 x cols 5, index y * 5 + x. */
  v: boolean[];
  /** Box owners (0 empty, 1 player 1, 2 player 2), index by * 4 + bx. */
  boxes: number[];
  turn: 1 | 2;
  p1: number;
  p2: number;
  done: boolean;
  winner: 0 | 1 | 2;
}

export interface DbEdge {
  orient: 'h' | 'v';
  x: number;
  y: number;
}

export type DbAction = { kind: 'edge'; orient: 'h' | 'v'; x: number; y: number } | { kind: 'restart' };

export const DB_META: GameMeta = {
  id: 'dots-and-boxes',
  slug: 'dots-and-boxes',
  titleZh: '点格棋',
  titleEn: 'Dots and Boxes',
  family: 'board',
  tags: ['classic', 'board', 'strategy'],
  players: 2,
  modes: ['hotseat', 'vs-ai'],
  durationMin: 5,
  difficulty: 1,
  icon: 'dots-and-boxes',
  version: 1,
};

/** True when `box` (index into `boxes`) has all four edges drawn. */
export function dbBoxClosed(h: boolean[], v: boolean[], box: number): boolean {
  const by = Math.floor(box / DB_BOXES);
  const bx = box % DB_BOXES;
  return (
    h[by * DB_BOXES + bx] === true
    && h[(by + 1) * DB_BOXES + bx] === true
    && v[by * DB_DOTS + bx] === true
    && v[by * DB_DOTS + bx + 1] === true
  );
}

/** Boxes that would be completed by drawing edge `e` (0, 1 or 2 of them). */
export function dbCompleteBy(state: DbState, e: DbEdge): number[] {
  const h = state.h.slice();
  const v = state.v.slice();
  if (e.orient === 'h') h[e.y * DB_BOXES + e.x] = true;
  else v[e.y * DB_DOTS + e.x] = true;
  const out: number[] = [];
  for (let box = 0; box < DB_BOXES * DB_BOXES; box += 1) {
    if (state.boxes[box] === 0 && dbBoxClosed(h, v, box)) out.push(box);
  }
  return out;
}

/** Every undrawn edge, row-major. */
export function dbLegal(state: DbState): DbEdge[] {
  const out: DbEdge[] = [];
  for (let y = 0; y < DB_DOTS; y += 1) {
    for (let x = 0; x < DB_BOXES; x += 1) {
      if (!state.h[y * DB_BOXES + x]) out.push({ orient: 'h', x, y });
    }
  }
  for (let y = 0; y < DB_BOXES; y += 1) {
    for (let x = 0; x < DB_DOTS; x += 1) {
      if (!state.v[y * DB_DOTS + x]) out.push({ orient: 'v', x, y });
    }
  }
  return out;
}

export function dbEdgesDrawn(state: DbState): number {
  return state.h.filter(Boolean).length + state.v.filter(Boolean).length;
}

export function dbCreate(seed: number, opts: CreateOptions): DbState {
  return {
    seed,
    mode: opts.mode,
    difficulty: opts.difficulty,
    h: Array(DB_DOTS * DB_BOXES).fill(false),
    v: Array(DB_BOXES * DB_DOTS).fill(false),
    boxes: Array(DB_BOXES * DB_BOXES).fill(0),
    turn: 1,
    p1: 0,
    p2: 0,
    done: false,
    winner: 0,
  };
}

function dbEdgeLegal(state: DbState, e: DbEdge): boolean {
  if (!Number.isInteger(e.x) || !Number.isInteger(e.y)) return false;
  if (e.orient === 'h') {
    if (e.x < 0 || e.x >= DB_BOXES || e.y < 0 || e.y >= DB_DOTS) return false;
    return !state.h[e.y * DB_BOXES + e.x];
  }
  if (e.orient === 'v') {
    if (e.x < 0 || e.x >= DB_DOTS || e.y < 0 || e.y >= DB_BOXES) return false;
    return !state.v[e.y * DB_DOTS + e.x];
  }
  return false;
}

export function dbReduce(state: DbState, action: DbAction): StepResult<DbState> {
  const invalid: StepResult<DbState> = { state, events: [], invalid: true };
  if (action.kind === 'restart') return { state: dbCreate(state.seed, state), events: [{ kind: 'restart' }] };
  if (action.kind !== 'edge' || state.done) return invalid;
  const e: DbEdge = { orient: action.orient, x: action.x, y: action.y };
  if (!dbEdgeLegal(state, e)) return invalid;
  const h = state.h.slice();
  const v = state.v.slice();
  if (e.orient === 'h') h[e.y * DB_BOXES + e.x] = true;
  else v[e.y * DB_DOTS + e.x] = true;
  const boxes = state.boxes.slice();
  let claimed = 0;
  for (let box = 0; box < DB_BOXES * DB_BOXES; box += 1) {
    if (boxes[box] === 0 && dbBoxClosed(h, v, box)) {
      boxes[box] = state.turn;
      claimed += 1;
    }
  }
  const p1 = boxes.filter((b) => b === 1).length;
  const p2 = boxes.filter((b) => b === 2).length;
  const drawn = h.filter(Boolean).length + v.filter(Boolean).length;
  const done = drawn === DB_EDGES;
  const winner: 0 | 1 | 2 = done ? (p1 > p2 ? 1 : p2 > p1 ? 2 : 0) : 0;
  const events = claimed > 0
    ? [{ kind: 'claim', count: claimed, player: state.turn }]
    : [{ kind: 'edge', orient: e.orient, x: e.x, y: e.y }];
  return {
    state: {
      ...state,
      h,
      v,
      boxes,
      p1,
      p2,
      done,
      winner,
      turn: claimed > 0 ? state.turn : state.turn === 1 ? 2 : 1,
    },
    events,
  };
}

export function dbAi(state: DbState, level: Difficulty, seed: number): DbAction | null {
  if (state.done) return null;
  const legal = dbLegal(state);
  if (legal.length === 0) return null;
  const rng = createRng((seed ^ (dbEdgesDrawn(state) * 2654435761 + state.turn)) >>> 0);
  if (level === 1) {
    const e = legal[rng.int(legal.length)];
    return { kind: 'edge', orient: e.orient, x: e.x, y: e.y };
  }
  const other = state.turn === 1 ? 2 : 1;
  let best = legal[0];
  let bestScore = -Infinity;
  for (const e of legal) {
    const gain = dbCompleteBy(state, e).length;
    let score = rng.next() * 0.5;
    if (gain > 0) {
      score += 10 * gain;
    } else {
      // How many boxes would the opponent be able to take in one move?
      const probe = dbReduce(state, { kind: 'edge', orient: e.orient, x: e.x, y: e.y }).state;
      let worst = 0;
      for (const o of dbLegal(probe)) {
        if (probe.turn === other) worst = Math.max(worst, dbCompleteBy(probe, o).length);
      }
      score -= worst * 4;
    }
    if (score > bestScore) {
      bestScore = score;
      best = e;
    }
  }
  return { kind: 'edge', orient: best.orient, x: best.x, y: best.y };
}

export function dbView(state: DbState): GridView {
  const cells: GridCell[] = [];
  for (let gy = 0; gy < DB_GRID; gy += 1) {
    for (let gx = 0; gx < DB_GRID; gx += 1) {
      if (gy % 2 === 0 && gx % 2 === 0) {
        cells.push({ text: '·', color: 'textDim', state: 'dot' });
      } else if (gy % 2 === 0) {
        const on = state.h[(gy / 2) * DB_BOXES + (gx - 1) / 2];
        cells.push({ text: on ? '─' : '', color: 'accent', state: 'h' });
      } else if (gx % 2 === 0) {
        const on = state.v[((gy - 1) / 2) * DB_DOTS + gx / 2];
        cells.push({ text: on ? '│' : '', color: 'accent', state: 'v' });
      } else {
        const box = ((gy - 1) / 2) * DB_BOXES + (gx - 1) / 2;
        const owner = state.boxes[box];
        cells.push({
          text: owner === 0 ? '' : '●',
          ...(owner === 1 ? { color: 'pieceA' } : owner === 2 ? { color: 'pieceB' } : {}),
          state: 'box',
        });
      }
    }
  }
  return { kind: 'grid', cols: DB_GRID, rows: DB_GRID, cells };
}

export function dbOutcome(state: DbState): Outcome | null {
  if (!state.done) return null;
  if (state.p1 === state.p2) return { result: 'draw', score: state.p1 * 10 };
  return {
    result: state.p1 > state.p2 ? 'win' : 'lose',
    score: state.p1 * 10,
    detail: `${state.p1}-${state.p2}`,
  };
}

export function dbReplay(actions: DbAction[], opts: CreateOptions & { seed: number }): DbState {
  let s = dbCreate(opts.seed, opts);
  for (const a of actions) s = dbReduce(s, a).state;
  return s;
}

/** Grid cell index (9x9) → the edge or box it refers to. */
export function dbHitToAction(
  hit: { kind: string; x?: number; y?: number; index?: number },
  state?: DbState,
): DbAction | null {
  let gx = -1;
  let gy = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') {
    if (hit.index >= 0 && hit.index < DB_GRID * DB_GRID) {
      gx = hit.index % DB_GRID;
      gy = Math.floor(hit.index / DB_GRID);
    }
  } else if (hit.kind === 'board' && typeof hit.x === 'number' && typeof hit.y === 'number') {
    if (hit.x >= 0 && hit.y >= 0 && hit.x < DB_GRID && hit.y < DB_GRID) {
      gx = hit.x;
      gy = hit.y;
    }
  }
  if (gx < 0 || gy < 0) return null;
  if (gy % 2 === 0 && gx % 2 === 1) return { kind: 'edge', orient: 'h', x: (gx - 1) / 2, y: gy / 2 };
  if (gx % 2 === 0 && gy % 2 === 1) return { kind: 'edge', orient: 'v', x: gx / 2, y: (gy - 1) / 2 };
  if (gx % 2 === 1 && gy % 2 === 1 && state) {
    const bx = (gx - 1) / 2;
    const by = (gy - 1) / 2;
    const candidates: DbEdge[] = [
      { orient: 'h', x: bx, y: by },
      { orient: 'h', x: bx, y: by + 1 },
      { orient: 'v', x: bx, y: by },
      { orient: 'v', x: bx + 1, y: by },
    ];
    for (const e of candidates) {
      if (dbEdgeLegal(state, e)) return { kind: 'edge', orient: e.orient, x: e.x, y: e.y };
    }
  }
  return null;
}

export const dotsAndBoxes: GameSpec<DbState, DbAction> = {
  meta: DB_META,
  create: dbCreate,
  reduce: dbReduce,
  view: dbView,
  ai: dbAi,
  hint: (state) => dbAi(state, 2, state.seed),
  outcome: dbOutcome,
};
