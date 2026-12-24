/**
 * C100-110 推箱子 / Sokoban — push every crate onto a goal.
 *
 * The level data lives in this file (a wordbank of six hand-checked boards,
 * each with a precomputed move string in `SK_SOLUTIONS`, asserted by the spec
 * so a level can never land unsolvable). There is no randomness at all: a
 * `seed` only picks which board of the difficulty band you get.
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

export type SkDir = 'up' | 'down' | 'left' | 'right';

export interface SkHistoryEntry {
  /** Player index before the move. */
  player: number;
  /** Box index before the move, or `-1` when the walk did not push. */
  boxFrom: number;
  /** Box index after the move, or `-1` when the walk did not push. */
  boxTo: number;
}

export interface SkState {
  seed: number;
  /** Index into `SK_LEVELS`. */
  level: number;
  cols: number;
  rows: number;
  /** Row-major wall flags, length `cols * rows`. */
  walls: boolean[];
  /** Row-major goal flags, length `cols * rows`. */
  goals: boolean[];
  /** Sorted box indices. */
  boxes: number[];
  /** Player index. */
  player: number;
  moves: number;
  pushes: number;
  /** Undo log, one entry per committed move. */
  history: SkHistoryEntry[];
  status: 'playing' | 'won';
  difficulty: Difficulty;
}

export type SkAction = { kind: 'move'; dir: SkDir } | { kind: 'undo' } | { kind: 'reset' };

export const SK_META: GameMeta = {
  id: 'sokoban',
  slug: 'sokoban',
  titleZh: '推箱子',
  titleEn: 'Crate Push',
  family: 'puzzle',
  tags: ['classic', 'logic', 'levels'],
  players: 1,
  modes: ['solo'],
  durationMin: 5,
  difficulty: 2,
  icon: 'sokoban',
  version: 1,
};

export interface SkLevel {
  name: string;
  rows: readonly string[];
}

/**
 * Six boards, two per difficulty band. `#` wall, ` ` floor, `.` goal,
 * `$` crate, `@` player. Every one is solvable — see `SK_SOLUTIONS`.
 */
export const SK_LEVELS: readonly SkLevel[] = [
  {
    name: 'one-push',
    rows: ['######', '#    #', '# @$.#', '#    #', '######'],
  },
  {
    name: 'turn-up',
    rows: ['#######', '#  .  #', '#     #', '# $@  #', '#     #', '#######'],
  },
  {
    name: 'pair-row',
    rows: ['########', '#  ..  #', '#      #', '# $  $ #', '#   @  #', '#      #', '########'],
  },
  {
    name: 'split-pillar',
    rows: ['#########', '#   .   #', '#       #', '# $ # $ #', '#   @   #', '#   .   #', '#########'],
  },
  {
    name: 'triple-line',
    rows: ['##########', '# . . .  #', '#        #', '# $ $ $  #', '#   @    #', '#        #', '##########'],
  },
  {
    name: 'three-corners',
    rows: ['#########', '# .  .  #', '#       #', '# $ $ $ #', '#   @   #', '#       #', '#     . #', '#########'],
  },
];

/** Shortest move strings found by an offline BFS solver (see the spec). */
export const SK_SOLUTIONS: readonly string[] = [
  'R',
  'DLUULUR',
  'RUURULDDDLLLUULUR',
  'LLUULURRDRRRDDRDLL',
  'UUDDLLUUDDRRRRUU',
  'UDLLUURRDRURDDD',
];

/** Which board indices each difficulty draws from. */
export const SK_BANDS: Record<Difficulty, readonly number[]> = {
  1: [0, 1],
  2: [2, 3],
  3: [4, 5],
};

export const SK_DIRS: Record<SkDir, readonly [number, number]> = {
  up: [-1, 0],
  down: [1, 0],
  left: [0, -1],
  right: [0, 1],
};

export interface SkParsed {
  cols: number;
  rows: number;
  walls: boolean[];
  goals: boolean[];
  boxes: number[];
  player: number;
}

/** Parse ASCII level rows into row-major flags. Throws on a malformed board. */
export function skParse(rows: readonly string[]): SkParsed {
  const height = rows.length;
  const cols = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const total = cols * height;
  const walls: boolean[] = new Array(total).fill(false);
  const goals: boolean[] = new Array(total).fill(false);
  const boxes: number[] = [];
  let player = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const ch = rows[y][x] ?? '#';
      const i = y * cols + x;
      if (ch === '#') walls[i] = true;
      else if (ch === '.') goals[i] = true;
      else if (ch === '$') boxes.push(i);
      else if (ch === '*') {
        boxes.push(i);
        goals[i] = true;
      } else if (ch === '@') player = i;
      else if (ch === '+') {
        player = i;
        goals[i] = true;
      }
    }
  }
  if (player < 0) throw new Error('sokoban level has no player');
  boxes.sort((a, b) => a - b);
  return { cols, rows: height, walls, goals, boxes, player };
}

export function skLevelFor(difficulty: Difficulty, seed: number): number {
  const band = SK_BANDS[difficulty];
  return band[Math.abs(Math.trunc(seed)) % band.length];
}

export function skFromLevel(level: number, seed: number, difficulty: Difficulty): SkState {
  const idx = ((level % SK_LEVELS.length) + SK_LEVELS.length) % SK_LEVELS.length;
  const p = skParse(SK_LEVELS[idx].rows);
  return {
    seed,
    level: idx,
    cols: p.cols,
    rows: p.rows,
    walls: p.walls,
    goals: p.goals,
    boxes: p.boxes,
    player: p.player,
    moves: 0,
    pushes: 0,
    history: [],
    status: 'playing',
    difficulty,
  };
}

export function skCreate(seed: number, opts: CreateOptions): SkState {
  return skFromLevel(skLevelFor(opts.difficulty, seed), seed, opts.difficulty);
}

/** `true` when every crate sits on a goal. */
export function skSolved(state: SkState): boolean {
  return state.boxes.every((b) => state.goals[b]);
}

export function skOnGoal(state: SkState): number {
  return state.boxes.filter((b) => state.goals[b]).length;
}

function skIndex(dx: number, dy: number, state: SkState, x: number, y: number): number {
  const nx = x + dx;
  const ny = y + dy;
  if (nx < 0 || ny < 0 || nx >= state.cols || ny >= state.rows) return -1;
  return ny * state.cols + nx;
}

export function skReduce(state: SkState, action: SkAction): StepResult<SkState> {
  if (action.kind === 'reset') {
    if (state.history.length === 0 && state.status === 'playing') {
      return { state, events: [], invalid: true };
    }
    return { state: skFromLevel(state.level, state.seed, state.difficulty), events: [{ kind: 'reset' }] };
  }
  if (action.kind === 'undo') {
    if (state.history.length === 0) return { state, events: [], invalid: true };
    const entry = state.history[state.history.length - 1];
    const boxes = [...state.boxes];
    let pushes = state.pushes;
    if (entry.boxFrom >= 0) {
      const at = boxes.indexOf(entry.boxTo);
      if (at >= 0) boxes[at] = entry.boxFrom;
      boxes.sort((a, b) => a - b);
      pushes -= 1;
    }
    return {
      state: {
        ...state,
        boxes,
        player: entry.player,
        moves: state.moves - 1,
        pushes,
        history: state.history.slice(0, -1),
        status: 'playing',
      },
      events: [{ kind: 'undo' }],
    };
  }
  const dir = action.dir;
  const delta = SK_DIRS[dir];
  if (!delta) return { state, events: [], invalid: true };
  if (state.status === 'won') return { state, events: [], invalid: true };
  const px = state.player % state.cols;
  const py = (state.player - px) / state.cols;
  const next = skIndex(delta[1], delta[0], state, px, py);
  if (next < 0 || state.walls[next]) return { state, events: [], invalid: true };
  const at = state.boxes.indexOf(next);
  if (at < 0) {
    return {
      state: {
        ...state,
        player: next,
        moves: state.moves + 1,
        history: [...state.history, { player: state.player, boxFrom: -1, boxTo: -1 }],
      },
      events: [{ kind: 'move', dir }],
    };
  }
  const nx = next % state.cols;
  const ny = (next - nx) / state.cols;
  const beyond = skIndex(delta[1], delta[0], state, nx, ny);
  if (beyond < 0 || state.walls[beyond] || state.boxes.includes(beyond)) {
    return { state, events: [], invalid: true };
  }
  const boxes = [...state.boxes];
  boxes[at] = beyond;
  boxes.sort((a, b) => a - b);
  const moved: SkState = {
    ...state,
    boxes,
    player: next,
    moves: state.moves + 1,
    pushes: state.pushes + 1,
    history: [...state.history, { player: state.player, boxFrom: next, boxTo: beyond }],
    status: 'playing',
  };
  const won = skSolved(moved);
  const final = won ? { ...moved, status: 'won' as const } : moved;
  const events: GameEvent[] = [{ kind: 'push', dir }];
  if (won) events.push({ kind: 'win', moves: final.moves, pushes: final.pushes });
  return { state: final, events };
}

export const SK_DIR_ORDER: readonly SkDir[] = ['up', 'down', 'left', 'right'];

/** Apply one walk/push to a bare `(player, boxes)` pair. `null` when blocked. */
export function skAdvance(
  player: number,
  boxes: readonly number[],
  dir: SkDir,
  state: SkState,
): { player: number; boxes: number[] } | null {
  const delta = SK_DIRS[dir];
  const px = player % state.cols;
  const py = (player - px) / state.cols;
  const next = skIndex(delta[1], delta[0], state, px, py);
  if (next < 0 || state.walls[next]) return null;
  const at = boxes.indexOf(next);
  if (at < 0) return { player: next, boxes: [...boxes] };
  const nx = next % state.cols;
  const ny = (next - nx) / state.cols;
  const beyond = skIndex(delta[1], delta[0], state, nx, ny);
  if (beyond < 0 || state.walls[beyond] || boxes.includes(beyond)) return null;
  const out = [...boxes];
  out[at] = beyond;
  out.sort((a, b) => a - b);
  return { player: next, boxes: out };
}

/** Breadth-first hint: the first move of a shortest solution from here. */
export function skHint(state: SkState, limit = 60000): SkAction | null {
  if (state.status === 'won' || skSolved(state)) return null;
  const keyOf = (player: number, boxes: readonly number[]): string => `${player}|${boxes.join(',')}`;
  const seen = new Set<string>([keyOf(state.player, state.boxes)]);
  let frontier: Array<{ player: number; boxes: number[]; first: SkDir | null }> = [
    { player: state.player, boxes: state.boxes, first: null },
  ];
  while (frontier.length > 0) {
    const nextFrontier: typeof frontier = [];
    for (const node of frontier) {
      for (const dir of SK_DIR_ORDER) {
        const res = skAdvance(node.player, node.boxes, dir, state);
        if (res === null) continue;
        const k = keyOf(res.player, res.boxes);
        if (seen.has(k)) continue;
        seen.add(k);
        if (seen.size > limit) return null;
        const first = node.first ?? dir;
        if (res.boxes.every((b) => state.goals[b])) return { kind: 'move', dir: first };
        nextFrontier.push({ player: res.player, boxes: res.boxes, first });
      }
    }
    frontier = nextFrontier;
  }
  return null;
}

export function skView(state: SkState): View {
  const cells = [];
  const boxes = new Set(state.boxes);
  for (let i = 0; i < state.cols * state.rows; i += 1) {
    const goal = state.goals[i];
    if (state.walls[i]) {
      cells.push({ text: '#', state: 'wall', color: 'wall' });
    } else if (i === state.player) {
      cells.push({ text: goal ? '+' : '@', state: 'player', color: 'player', selected: true });
    } else if (boxes.has(i)) {
      cells.push({
        text: goal ? '*' : '$',
        state: goal ? 'box-done' : 'box',
        color: goal ? 'good' : 'box',
      });
    } else if (goal) {
      cells.push({ text: '.', state: 'goal', color: 'goal' });
    } else {
      cells.push({ text: ' ', state: 'floor' });
    }
  }
  return { kind: 'grid', cols: state.cols, rows: state.rows, cells };
}

/**
 * Pointer hit → action. A tap on a cell walks the player one step that way,
 * judged from the cell the player stands on (dominant axis wins). Taps on the
 * player's own cell, outside the grid, or on HUD/text hits are not moves.
 */
export function skHitToAction(
  hit: { kind: string; x?: number; y?: number; index?: number },
  state: SkState,
): SkAction | null {
  const total = state.cols * state.rows;
  let index = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') {
    index = hit.index;
  } else if (hit.kind === 'board' && typeof hit.x === 'number' && typeof hit.y === 'number') {
    const { x, y } = hit;
    if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < state.cols && y >= 0 && y < state.rows) {
      index = y * state.cols + x;
    }
  }
  if (!Number.isInteger(index) || index < 0 || index >= total) return null;
  if (index === state.player) return null;
  const dx = (index % state.cols) - (state.player % state.cols);
  const dy = Math.floor(index / state.cols) - Math.floor(state.player / state.cols);
  if (dx === 0 && dy === 0) return null;
  const dir: SkDir = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up';
  return { kind: 'move', dir };
}

export function skReplay(
  log: readonly SkAction[],
  opts: CreateOptions & { seed: number; level?: number },
): SkState {
  let state = opts.level === undefined
    ? skCreate(opts.seed, opts)
    : skFromLevel(opts.level, opts.seed, opts.difficulty);
  for (const action of log) state = skReduce(state, action).state;
  return state;
}

export function skOutcome(state: SkState): Outcome | null {
  if (state.status !== 'won') return null;
  const score = Math.max(0, 1000 - state.moves * 5 - state.pushes * 10);
  return { result: 'win', score, detail: `${state.moves} 步 / ${state.pushes} 推` };
}

export const sokoban: GameSpec<SkState, SkAction> = {
  meta: SK_META,
  create: skCreate,
  reduce: (state, action) => skReduce(state, action),
  view: skView,
  hint: (state) => skHint(state),
  outcome: (state) => skOutcome(state),
};
