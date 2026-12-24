/**
 * C100-109 扫雷 / Minesweeper — reveal every safe cell without hitting a mine.
 *
 * The mine field is laid out lazily on the first reveal (seeded by `state.seed`)
 * so the very first click is always safe, and the layout stays a pure function
 * of the state through `msLayout(seed, cols, rows, mines, safeIndex)`.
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

export interface MsState {
  seed: number;
  cols: number;
  rows: number;
  mineCount: number;
  /** Adjacent-mine counts per cell; `-1` marks a mine. Empty until placed. */
  adj: number[];
  revealed: boolean[];
  flagged: boolean[];
  placed: boolean;
  /** Index of the mine that ended the game, or `-1`. */
  exploded: number;
  status: 'playing' | 'won' | 'lost';
  moves: number;
  difficulty: Difficulty;
}

export type MsAction =
  | { kind: 'reveal'; index: number }
  | { kind: 'flag'; index: number };

export const MS_META: GameMeta = {
  id: 'minesweeper',
  slug: 'minesweeper',
  titleZh: '扫雷',
  titleEn: 'Minesweeper',
  family: 'puzzle',
  tags: ['classic', 'logic', 'quick'],
  players: 1,
  modes: ['solo'],
  durationMin: 5,
  difficulty: 2,
  icon: 'minesweeper',
  version: 1,
};

/** cols, rows, mines per difficulty. */
export const MS_SHAPES: Readonly<Record<Difficulty, readonly [number, number, number]>> = {
  1: [9, 9, 10],
  2: [12, 12, 22],
  3: [16, 16, 40],
};

export function msIndex(state: { cols: number }, x: number, y: number): number {
  return y * state.cols + x;
}

export function msNeighbors(cols: number, rows: number, index: number): number[] {
  const x = index % cols;
  const y = Math.floor(index / cols);
  const out: number[] = [];
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
      out.push(ny * cols + nx);
    }
  }
  return out;
}

/** Deterministic mine layout: `-1` for a mine, otherwise the adjacent count. */
export function msLayout(seed: number, cols: number, rows: number, mines: number, safeIndex: number): number[] {
  const rng = createRng((seed ^ 0x5a17) >>> 0);
  const total = cols * rows;
  const pool: number[] = [];
  for (let i = 0; i < total; i += 1) if (i !== safeIndex) pool.push(i);
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = rng.int(i + 1);
    const t = pool[i];
    pool[i] = pool[j];
    pool[j] = t;
  }
  const isMine = new Array<boolean>(total).fill(false);
  for (let i = 0; i < Math.min(mines, pool.length); i += 1) isMine[pool[i]] = true;
  const adj = new Array<number>(total).fill(0);
  for (let i = 0; i < total; i += 1) {
    if (isMine[i]) {
      adj[i] = -1;
      continue;
    }
    let n = 0;
    for (const k of msNeighbors(cols, rows, i)) if (isMine[k]) n += 1;
    adj[i] = n;
  }
  return adj;
}

function create(seed: number, opts: CreateOptions): MsState {
  const [cols, rows, mineCount] = MS_SHAPES[opts.difficulty];
  const total = cols * rows;
  return {
    seed,
    cols,
    rows,
    mineCount,
    adj: [],
    revealed: new Array<boolean>(total).fill(false),
    flagged: new Array<boolean>(total).fill(false),
    placed: false,
    exploded: -1,
    status: 'playing',
    moves: 0,
    difficulty: opts.difficulty,
  };
}

function reduce(state: MsState, action: MsAction): StepResult<MsState> {
  const events: GameEvent[] = [];
  if (!action || (action.kind !== 'reveal' && action.kind !== 'flag')) return { state, events, invalid: true };
  if (state.status !== 'playing') return { state, events, invalid: true };
  const total = state.cols * state.rows;
  const index = action.index;
  if (!Number.isInteger(index) || index < 0 || index >= total) return { state, events, invalid: true };

  const revealed = [...state.revealed];
  const flagged = [...state.flagged];

  if (action.kind === 'flag') {
    if (revealed[index]) return { state, events, invalid: true };
    flagged[index] = !flagged[index];
    events.push({ kind: flagged[index] ? 'flag' : 'unflag', index });
    return { state: { ...state, flagged, moves: state.moves + 1 }, events };
  }

  if (revealed[index] || flagged[index]) return { state, events, invalid: true };
  let adj = state.adj;
  if (!state.placed) adj = msLayout(state.seed, state.cols, state.rows, state.mineCount, index);

  if (adj[index] === -1) {
    revealed[index] = true;
    events.push({ kind: 'boom', index });
    const lost: MsState = {
      ...state,
      adj,
      revealed,
      flagged,
      placed: true,
      exploded: index,
      status: 'lost',
      moves: state.moves + 1,
    };
    events.push({ kind: 'lose', index });
    return { state: lost, events };
  }

  // Flood fill from `index` across zero cells.
  const stack = [index];
  let opened = 0;
  while (stack.length > 0) {
    const cur = stack.pop() as number;
    if (revealed[cur] || flagged[cur]) continue;
    revealed[cur] = true;
    opened += 1;
    if (adj[cur] !== 0) continue;
    for (const k of msNeighbors(state.cols, state.rows, cur)) {
      if (!revealed[k] && !flagged[k]) stack.push(k);
    }
  }
  events.push({ kind: 'reveal', index, opened });

  let safeLeft = 0;
  for (let i = 0; i < total; i += 1) if (adj[i] !== -1 && !revealed[i]) safeLeft += 1;
  const next: MsState = {
    ...state,
    adj,
    revealed,
    flagged,
    placed: true,
    moves: state.moves + 1,
    status: safeLeft === 0 ? 'won' : 'playing',
  };
  if (next.status === 'won') events.push({ kind: 'win' });
  return { state: next, events };
}

function outcome(state: MsState): Outcome | null {
  if (state.status === 'won') return { result: 'win', score: Math.max(50, 500 - state.moves * 4), detail: 'cleared' };
  if (state.status === 'lost') return { result: 'lose', score: 0, detail: `mine at ${state.exploded}` };
  return null;
}

function view(state: MsState): View {
  const cells = [];
  for (let i = 0; i < state.cols * state.rows; i += 1) {
    if (state.flagged[i]) {
      cells.push({ text: '⚑', state: 'flag', flagged: true, hidden: true });
    } else if (!state.revealed[i]) {
      cells.push({ text: '', state: 'hidden', hidden: true });
    } else if (state.adj[i] === -1) {
      cells.push({ text: '✱', state: 'mine', hidden: false, color: state.exploded === i ? 'danger' : undefined });
    } else {
      cells.push({ text: state.adj[i] === 0 ? '' : String(state.adj[i]), state: 'open', hidden: false });
    }
  }
  return { kind: 'grid', cols: state.cols, rows: state.rows, cells };
}

/** Pointer hit → action. Cell hits reveal; `text`/HUD hits are not mine moves. */
export function msHitToAction(hit: { kind: string; x?: number; y?: number; index?: number }): MsAction | null {
  if (hit.kind === 'cell' && typeof hit.index === 'number') return { kind: 'reveal', index: hit.index };
  return null;
}

/** Safe deterministic hint: the lowest-index hidden cell that is not flagged. */
export function msHint(state: MsState): MsAction | null {
  if (state.status !== 'playing') return null;
  for (let i = 0; i < state.flagged.length; i += 1) {
    if (!state.flagged[i] && !state.revealed[i]) {
      if (state.placed && state.adj[i] === -1) continue;
      return { kind: 'reveal', index: i };
    }
  }
  return null;
}

export function msReplay(
  actions: readonly MsAction[],
  opts: Partial<CreateOptions> & { seed?: number } = {},
): MsState {
  let state = create(opts.seed ?? 0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 2 });
  for (const act of actions) {
    const step = reduce(state, act);
    if (step.invalid) break;
    state = step.state;
  }
  return state;
}

export const minesweeper: GameSpec<MsState, MsAction> = {
  meta: MS_META,
  create,
  reduce,
  view,
  hint: msHint,
  outcome,
};
