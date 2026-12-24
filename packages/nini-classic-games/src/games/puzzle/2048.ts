/**
 * C100-107 2048 — slide and merge equal tiles until one reaches 2048.
 *
 * All randomness (the tile spawned after each move) is derived from
 * `state.seed` and the number of spawns so far, so the state stays a pure,
 * JSON-serialisable value and replay is exact.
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

export type SlideDir = 'left' | 'right' | 'up' | 'down';

export interface G2State {
  seed: number;
  size: number;
  /** Row-major tiles; `0` means empty. */
  cells: number[];
  score: number;
  moves: number;
  /** How many tiles have been spawned — feeds the deterministic RNG. */
  spawns: number;
  /** Index of the tile spawned by the last move, or `-1`. */
  lastSpawn: number;
  status: 'playing' | 'won' | 'lost';
  difficulty: Difficulty;
}

export type G2Action = { kind: 'slide'; dir: SlideDir };

export const G2_META: GameMeta = {
  id: '2048',
  slug: '2048',
  titleZh: '2048',
  titleEn: '2048',
  family: 'puzzle',
  tags: ['classic', 'numbers', 'quick'],
  players: 1,
  modes: ['solo'],
  durationMin: 6,
  difficulty: 2,
  icon: '2048',
  version: 1,
};

export const G2_TARGET = 2048;
export const G2_DIRS: readonly SlideDir[] = ['left', 'right', 'up', 'down'];

export function g2Size(difficulty: Difficulty): number {
  return difficulty === 3 ? 5 : 4;
}

/** Compress + merge one line toward index 0. Returns the new line and the gained score. */
export function g2MergeLine(line: readonly number[]): { line: number[]; score: number } {
  const packed = line.filter((v) => v !== 0);
  const out: number[] = [];
  let score = 0;
  for (let i = 0; i < packed.length; i += 1) {
    if (i + 1 < packed.length && packed[i] === packed[i + 1]) {
      const merged = packed[i] * 2;
      out.push(merged);
      score += merged;
      i += 1;
    } else {
      out.push(packed[i]);
    }
  }
  while (out.length < line.length) out.push(0);
  return { line: out, score };
}

/** Extract line `k` in reading order for `dir` (so a merge always goes to index 0). */
function readLine(cells: readonly number[], size: number, dir: SlideDir, k: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < size; i += 1) {
    if (dir === 'left') out.push(cells[k * size + i]);
    else if (dir === 'right') out.push(cells[k * size + (size - 1 - i)]);
    else if (dir === 'up') out.push(cells[i * size + k]);
    else out.push(cells[(size - 1 - i) * size + k]);
  }
  return out;
}

function writeLine(cells: number[], size: number, dir: SlideDir, k: number, line: readonly number[]): void {
  for (let i = 0; i < size; i += 1) {
    if (dir === 'left') cells[k * size + i] = line[i];
    else if (dir === 'right') cells[k * size + (size - 1 - i)] = line[i];
    else if (dir === 'up') cells[i * size + k] = line[i];
    else cells[(size - 1 - i) * size + k] = line[i];
  }
}

/** Slide every line toward `dir`; returns the new board and gained score. */
export function g2Slide(cells: readonly number[], size: number, dir: SlideDir): { cells: number[]; score: number; moved: boolean } {
  const next = [...cells];
  let score = 0;
  for (let k = 0; k < size; k += 1) {
    const res = g2MergeLine(readLine(cells, size, dir, k));
    writeLine(next, size, dir, k, res.line);
    score += res.score;
  }
  const moved = next.some((v, i) => v !== cells[i]);
  return { cells: next, score, moved };
}

function g2SpawnRng(seed: number, spawnIndex: number) {
  return createRng((seed ^ Math.imul(spawnIndex + 1, 0x9e3779b1)) >>> 0);
}

/** Open a fresh tile at a random empty index: 90% a 2, 10% a 4. */
export function g2Spawn(
  seed: number,
  spawnIndex: number,
  cells: number[],
): { index: number; cells: number[] } {
  const empty: number[] = [];
  for (let i = 0; i < cells.length; i += 1) if (cells[i] === 0) empty.push(i);
  if (empty.length === 0) return { index: -1, cells };
  const rng = g2SpawnRng(seed, spawnIndex);
  const index = empty[rng.int(empty.length)];
  const value = rng.int(10) === 0 ? 4 : 2;
  const out = [...cells];
  out[index] = value;
  return { index, cells: out };
}

export function g2CanMove(cells: readonly number[], size: number): boolean {
  for (let i = 0; i < cells.length; i += 1) if (cells[i] === 0) return true;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const v = cells[y * size + x];
      if (x + 1 < size && cells[y * size + x + 1] === v) return true;
      if (y + 1 < size && cells[(y + 1) * size + x] === v) return true;
    }
  }
  return false;
}

function create(seed: number, opts: Partial<CreateOptions> = {}): G2State {
  const difficulty: Difficulty = opts.difficulty ?? 2;
  const size = g2Size(difficulty);
  const cells = new Array<number>(size * size).fill(0);
  let spawns = 0;
  let lastSpawn = -1;
  for (let i = 0; i < 2; i += 1) {
    const res = g2Spawn(seed, spawns, cells);
    cells.splice(0, cells.length, ...res.cells);
    lastSpawn = res.index;
    spawns += 1;
  }
  return {
    seed,
    size,
    cells,
    score: 0,
    moves: 0,
    spawns,
    lastSpawn,
    status: 'playing',
    difficulty,
  };
}

/** True when some tile reached the target (or bigger). */
export function g2HasTarget(cells: readonly number[], target = G2_TARGET): boolean {
  for (const v of cells) if (v >= target) return true;
  return false;
}

function reduce(state: G2State, action: G2Action): StepResult<G2State> {
  const events: GameEvent[] = [];
  if (!action || action.kind !== 'slide') return { state, events, invalid: true };
  if (state.status !== 'playing') return { state, events, invalid: true };
  if (!G2_DIRS.includes(action.dir)) return { state, events, invalid: true };

  const slid = g2Slide(state.cells, state.size, action.dir);
  if (!slid.moved) return { state, events, invalid: true };

  const spawned = g2Spawn(state.seed, state.spawns, slid.cells);
  const cells = spawned.cells;
  const next: G2State = {
    ...state,
    cells,
    score: state.score + slid.score,
    moves: state.moves + 1,
    spawns: state.spawns + 1,
    lastSpawn: spawned.index,
    status: 'playing',
  };
  if (g2HasTarget(cells)) {
    next.status = 'won';
    events.push({ kind: 'win' });
  } else if (!g2CanMove(cells, state.size)) {
    next.status = 'lost';
    events.push({ kind: 'lose' });
  }
  events.unshift({ kind: 'slide', dir: action.dir, score: slid.score, spawn: spawned.index });
  return { state: next, events };
}

function outcome(state: G2State): Outcome | null {
  if (state.status === 'won') return { result: 'win', score: state.score + 1000, detail: '2048' };
  if (state.status === 'lost') return { result: 'lose', score: state.score, detail: 'no moves' };
  return null;
}

function view(state: G2State): View {
  const cells = state.cells.map((v, i) => ({
    text: v === 0 ? '' : String(v),
    state: v === 0 ? 'empty' : 'tile',
    hidden: false,
    selected: i === state.lastSpawn,
    ...(v >= G2_TARGET ? { color: 'success' } : v >= 128 ? { color: 'accent' } : {}),
  }));
  return { kind: 'grid', cols: state.size, rows: state.size, cells };
}

/** Deterministic hint: the first direction (in G2_DIRS order) that changes the board. */
export function g2Hint(state: G2State): G2Action | null {
  if (state.status !== 'playing') return null;
  for (const dir of G2_DIRS) {
    if (g2Slide(state.cells, state.size, dir).moved) return { kind: 'slide', dir };
  }
  return null;
}

/** 2048 is keyboard-driven: pointer hits are never a slide. */
export function g2HitToAction(_hit: { kind: string; index?: number }): G2Action | null {
  return null;
}

export function g2Replay(
  actions: readonly G2Action[],
  opts: Partial<CreateOptions> & { seed?: number } = {},
): G2State {
  let state = create(opts.seed ?? 0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 2 });
  for (const act of actions) {
    const step = reduce(state, act);
    if (step.invalid) break;
    state = step.state;
  }
  return state;
}

export const g2048: GameSpec<G2State, G2Action> = {
  meta: G2_META,
  create,
  reduce,
  view,
  hint: g2Hint,
  outcome,
};
