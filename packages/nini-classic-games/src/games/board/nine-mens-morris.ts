/**
 * C100-218 成三棋 / Nine Men's Morris — place 9 stones, slide along the lines
 * (fly when only 3 remain), complete a mill of three to remove an enemy stone.
 * A mill is always allowed to be "closed"; the removed stone may not be in a
 * mill unless every enemy stone is. 60 quiet plies without a capture draw.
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

export interface NmmState {
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  points: number[];
  turn: 1 | 2;
  placed1: number;
  placed2: number;
  pendingRemove: boolean;
  sel: number;
  winner: 0 | 1 | 2;
  draw: boolean;
  quiet: number;
  plies: number;
}

export type NmmAction =
  | { kind: 'place'; index: number }
  | { kind: 'move'; from: number; to: number }
  | { kind: 'remove'; index: number }
  | { kind: 'select'; index: number }
  | { kind: 'restart' };

export const NMM_META: GameMeta = {
  id: 'nine-mens-morris',
  slug: 'nine-mens-morris',
  titleZh: '成三棋',
  titleEn: "Nine Men's Morris",
  family: 'board',
  tags: ['classic', 'board', 'strategy'],
  players: 2,
  modes: ['hotseat', 'vs-ai'],
  durationMin: 8,
  difficulty: 2,
  icon: 'nine-mens-morris',
  version: 1,
};

export const NMM_POINTS_COUNT = 24;
export const NMM_GRID = 7;
export const NMM_QUIET_DRAW = 60;

/** The 24 point coordinates on the 7x7 view grid, in point-index order. */
export const NMM_POINTS: readonly (readonly [number, number])[] = [
  [0, 0], [3, 0], [6, 0],
  [1, 1], [3, 1], [5, 1],
  [2, 2], [3, 2], [4, 2],
  [0, 3], [1, 3], [2, 3], [4, 3], [5, 3], [6, 3],
  [2, 4], [3, 4], [4, 4],
  [1, 5], [3, 5], [5, 5],
  [0, 6], [3, 6], [6, 6],
];

export const NMM_MILLS: readonly (readonly [number, number, number])[] = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8], [9, 10, 11],
  [12, 13, 14], [15, 16, 17], [18, 19, 20], [21, 22, 23],
  [0, 9, 21], [3, 10, 18], [6, 11, 15], [1, 4, 7],
  [16, 19, 22], [8, 12, 17], [5, 13, 20], [2, 14, 23],
];

/** Point → adjacent points on the line graph (derived from the mills). */
export const NMM_ADJ: readonly (readonly number[])[] = (() => {
  const sets: Array<Set<number>> = Array.from({ length: NMM_POINTS_COUNT }, () => new Set<number>());
  for (const [a, b, c] of NMM_MILLS) {
    sets[a].add(b); sets[b].add(a);
    sets[b].add(c); sets[c].add(b);
  }
  return sets.map((s) => [...s].sort((x, y) => x - y));
})();

/** grid index (y*7+x) → point index, or -1 for empty canvas. */
export const NMM_GRID_POINTS: readonly number[] = (() => {
  const arr: number[] = Array(NMM_GRID * NMM_GRID).fill(-1);
  NMM_POINTS.forEach(([x, y], i) => {
    arr[y * NMM_GRID + x] = i;
  });
  return arr;
})();

export function nmmOther(player: 1 | 2): 1 | 2 {
  return player === 1 ? 2 : 1;
}

export function nmmCount(points: number[], player: 1 | 2): number {
  return points.filter((p) => p === player).length;
}

/** True when `index` is occupied and its whole line belongs to the same side. */
export function nmmInMill(points: number[], index: number): boolean {
  const p = points[index];
  if (p === 0) return false;
  return NMM_MILLS.some((m) => m.includes(index) && m.every((i) => points[i] === p));
}

/** How many empty points would complete a mill for `player` right now. */
export function nmmThreats(points: number[], player: 1 | 2): number {
  let n = 0;
  for (const m of NMM_MILLS) {
    let own = 0;
    let empty = 0;
    for (const i of m) {
      if (points[i] === player) own += 1;
      else if (points[i] === 0) empty += 1;
    }
    if (own === 2 && empty === 1) n += 1;
  }
  return n;
}

export function nmmCreate(seed: number, opts: CreateOptions): NmmState {
  return {
    seed,
    mode: opts.mode,
    difficulty: opts.difficulty,
    points: Array(NMM_POINTS_COUNT).fill(0),
    turn: 1,
    placed1: 0,
    placed2: 0,
    pendingRemove: false,
    sel: -1,
    winner: 0,
    draw: false,
    quiet: 0,
    plies: 0,
  };
}

/** Every legal action for the side to move (empty when the game is over). */
export function nmmLegal(s: NmmState): NmmAction[] {
  if (s.winner !== 0 || s.draw) return [];
  const me = s.turn;
  const opp = nmmOther(me);
  const out: NmmAction[] = [];
  if (s.pendingRemove) {
    const owned: number[] = [];
    for (let i = 0; i < NMM_POINTS_COUNT; i += 1) if (s.points[i] === opp) owned.push(i);
    const free = owned.filter((i) => !nmmInMill(s.points, i));
    for (const i of free.length > 0 ? free : owned) out.push({ kind: 'remove', index: i });
    return out;
  }
  const placed = me === 1 ? s.placed1 : s.placed2;
  if (placed < 9) {
    for (let i = 0; i < NMM_POINTS_COUNT; i += 1) if (s.points[i] === 0) out.push({ kind: 'place', index: i });
    return out;
  }
  const mine: number[] = [];
  for (let i = 0; i < NMM_POINTS_COUNT; i += 1) if (s.points[i] === me) mine.push(i);
  const fly = mine.length === 3;
  for (const from of mine) {
    for (let to = 0; to < NMM_POINTS_COUNT; to += 1) {
      if (s.points[to] !== 0) continue;
      if (!fly && !NMM_ADJ[from].includes(to)) continue;
      out.push({ kind: 'move', from, to });
    }
  }
  return out;
}

export function nmmReduce(state: NmmState, action: NmmAction): StepResult<NmmState> {
  const invalid: StepResult<NmmState> = { state, events: [], invalid: true };
  if (action.kind === 'restart') return { state: nmmCreate(state.seed, state), events: [{ kind: 'restart' }] };
  if (state.winner !== 0 || state.draw) return invalid;
  const me = state.turn;
  const opp = nmmOther(me);
  const placed = me === 1 ? state.placed1 : state.placed2;
  const inRange = (i: number) => Number.isInteger(i) && i >= 0 && i < NMM_POINTS_COUNT;

  if (action.kind === 'select') {
    if (state.pendingRemove || !inRange(action.index) || state.points[action.index] !== me) return invalid;
    return { state: { ...state, sel: state.sel === action.index ? -1 : action.index }, events: [{ kind: 'select', index: action.index }] };
  }

  if (action.kind === 'place') {
    const i = action.index;
    if (state.pendingRemove || placed >= 9 || !inRange(i) || state.points[i] !== 0) return invalid;
    const points = state.points.slice();
    points[i] = me;
    const placed1 = state.placed1 + (me === 1 ? 1 : 0);
    const placed2 = state.placed2 + (me === 2 ? 1 : 0);
    const mill = nmmInMill(points, i);
    const next: NmmState = {
      ...state,
      points,
      placed1,
      placed2,
      sel: -1,
      plies: state.plies + 1,
      quiet: state.quiet + 1,
      pendingRemove: mill,
      turn: mill ? me : opp,
    };
    if (mill) return { state: next, events: [{ kind: 'mill', index: i, player: me }] };
    if (nmmLegal(next).length === 0) return { state: { ...next, winner: me }, events: [{ kind: 'win', player: me }] };
    return { state: next, events: [{ kind: 'place', index: i, player: me }] };
  }

  if (action.kind === 'move') {
    const { from, to } = action;
    if (state.pendingRemove || placed < 9) return invalid;
    if (!inRange(from) || !inRange(to) || state.points[from] !== me || state.points[to] !== 0) return invalid;
    const mine = nmmCount(state.points, me);
    if (mine > 3 && !NMM_ADJ[from].includes(to)) return invalid;
    const points = state.points.slice();
    points[from] = 0;
    points[to] = me;
    const mill = nmmInMill(points, to);
    const quiet = state.quiet + 1;
    const next: NmmState = {
      ...state,
      points,
      sel: -1,
      plies: state.plies + 1,
      quiet,
      pendingRemove: mill,
      turn: mill ? me : opp,
    };
    if (mill) return { state: next, events: [{ kind: 'mill', index: to, player: me }] };
    if (nmmCount(points, opp) < 3 || nmmLegal(next).length === 0) {
      return { state: { ...next, winner: me }, events: [{ kind: 'win', player: me }] };
    }
    if (quiet >= NMM_QUIET_DRAW) return { state: { ...next, draw: true }, events: [{ kind: 'draw' }] };
    return { state: next, events: [{ kind: 'move', from, to, player: me }] };
  }

  if (action.kind === 'remove') {
    const i = action.index;
    if (!state.pendingRemove || !inRange(i) || state.points[i] !== opp) return invalid;
    const owned: number[] = [];
    for (let k = 0; k < NMM_POINTS_COUNT; k += 1) if (state.points[k] === opp) owned.push(k);
    const free = owned.filter((k) => !nmmInMill(state.points, k));
    if (free.length > 0 && !free.includes(i)) return invalid;
    const points = state.points.slice();
    points[i] = 0;
    const next: NmmState = {
      ...state,
      points,
      pendingRemove: false,
      sel: -1,
      quiet: 0,
      plies: state.plies + 1,
      turn: opp,
    };
    if (nmmCount(points, opp) < 3 || nmmLegal(next).length === 0) {
      return { state: { ...next, winner: me }, events: [{ kind: 'remove', index: i }, { kind: 'win', player: me }] };
    }
    return { state: next, events: [{ kind: 'remove', index: i, player: me }] };
  }

  return invalid;
}

export function nmmView(state: NmmState): GridView {
  const placing = state.placed1 < 9 || state.placed2 < 9;
  const cells: GridCell[] = NMM_GRID_POINTS.map((p) => {
    if (p < 0) return { text: '', hidden: true };
    const v = state.points[p];
    const cell: GridCell = { text: v === 1 ? '●' : v === 2 ? '○' : placing ? '·' : '', state: 'point' };
    if (v !== 0) cell.color = v === 1 ? 'pieceA' : 'pieceB';
    if (p === state.sel) cell.selected = true;
    if (state.pendingRemove && v === (state.turn === 1 ? 2 : 1)) cell.flagged = true;
    return cell;
  });
  return { kind: 'grid', cols: NMM_GRID, rows: NMM_GRID, cells };
}

export function nmmOutcome(state: NmmState): Outcome | null {
  if (state.winner !== 0) return { result: state.winner === 1 ? 'win' : 'lose', score: state.winner === 1 ? 100 : 0, detail: `player-${state.winner}` };
  if (state.draw) return { result: 'draw', score: 0 };
  return null;
}

export function nmmReplay(actions: NmmAction[], opts: CreateOptions & { seed: number }): NmmState {
  let s = nmmCreate(opts.seed, opts);
  for (const a of actions) s = nmmReduce(s, a).state;
  return s;
}

export function nmmAi(state: NmmState, level: Difficulty, seed: number): NmmAction | null {
  const legal = nmmLegal(state);
  if (legal.length === 0) return null;
  const rng = createRng((seed ^ Math.imul(state.plies + 1, 2654435761) ^ state.turn) >>> 0);
  if (level === 1) return legal[rng.int(legal.length)];
  const me = state.turn;
  const opp = nmmOther(me);
  let best: NmmAction = legal[0];
  let bestScore = -Infinity;
  for (const a of legal) {
    let score = rng.next() * 0.5;
    if (a.kind === 'remove') {
      score += 20;
      if (nmmThreats(state.points, opp) > 0) score += 3;
    } else if (a.kind === 'place' || a.kind === 'move') {
      const points = state.points.slice();
      let at: number;
      if (a.kind === 'place') {
        points[a.index] = me;
        at = a.index;
      } else {
        points[a.from] = 0;
        points[a.to] = me;
        at = a.to;
      }
      if (nmmInMill(points, at)) score += 12;
      else {
        score -= nmmThreats(points, opp) * 5;
        score += nmmThreats(points, me) * 2;
        score += NMM_ADJ[at].filter((n) => points[n] === me).length * 0.8;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = a;
    }
  }
  return best;
}

export function nmmHitToAction(
  hit: { kind: string; x?: number; y?: number; index?: number },
  state?: NmmState,
): NmmAction | null {
  let grid = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') grid = hit.index;
  else if (hit.kind === 'board' && typeof hit.x === 'number' && typeof hit.y === 'number') {
    if (hit.x >= 0 && hit.y >= 0 && hit.x < NMM_GRID && hit.y < NMM_GRID) grid = hit.y * NMM_GRID + hit.x;
  }
  if (!Number.isInteger(grid) || grid < 0 || grid >= NMM_GRID * NMM_GRID) return null;
  const p = NMM_GRID_POINTS[grid];
  if (p < 0) return null;
  if (!state) return { kind: 'place', index: p };
  if (state.pendingRemove) return { kind: 'remove', index: p };
  const placed = state.turn === 1 ? state.placed1 : state.placed2;
  if (placed < 9) return { kind: 'place', index: p };
  if (state.points[p] === state.turn) return { kind: 'select', index: p };
  if (state.sel >= 0 && state.points[p] === 0) return { kind: 'move', from: state.sel, to: p };
  return null;
}

export const nineMensMorris: GameSpec<NmmState, NmmAction> = {
  meta: NMM_META,
  create: nmmCreate,
  reduce: nmmReduce,
  view: nmmView,
  ai: nmmAi,
  hint: (state) => nmmAi(state, 2, state.seed),
  outcome: nmmOutcome,
};
