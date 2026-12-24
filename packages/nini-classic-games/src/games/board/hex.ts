/**
 * C100-221 六角棋 / Hex — 7x7 rhombus board. Player 1 (top) connects top to
 * bottom, player 2 (left) connects left to right; the first connection wins.
 * Neighbours are the six hex directions; the AI prefers stones that join its
 * own chain, block the opponent and sit near the centre.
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

export const HEX_SIZE = 7;
export const HEX_CELLS = HEX_SIZE * HEX_SIZE;

export interface HexState {
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  cells: number[];
  turn: 1 | 2;
  winner: 0 | 1 | 2;
  draw: boolean;
  moves: number;
}

export type HexAction = { kind: 'place'; index: number } | { kind: 'restart' };

export const HEX_META: GameMeta = {
  id: 'hex',
  slug: 'hex',
  titleZh: '六角棋',
  titleEn: 'Hex',
  family: 'board',
  tags: ['classic', 'board', 'strategy'],
  players: 2,
  modes: ['hotseat', 'vs-ai'],
  durationMin: 5,
  difficulty: 2,
  icon: 'hex',
  version: 1,
};

const HEX_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, -1],
  [-1, 1],
];

export function hexNeighbors(index: number): number[] {
  const x = index % HEX_SIZE;
  const y = (index - x) / HEX_SIZE;
  const out: number[] = [];
  for (const [dx, dy] of HEX_DIRS) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx >= 0 && ny >= 0 && nx < HEX_SIZE && ny < HEX_SIZE) out.push(ny * HEX_SIZE + nx);
  }
  return out;
}

/** True when `player` already connects their two opposite edges. */
export function hexWins(cells: number[], player: 1 | 2): boolean {
  const stack: number[] = [];
  const start = player === 1 ? 0 : 1;
  for (let i = 0; i < HEX_SIZE; i += 1) {
    const idx = start === 0 ? i : i * HEX_SIZE;
    if (cells[idx] === player) {
      stack.push(idx);
      if (player === 2 && idx % HEX_SIZE === HEX_SIZE - 1) return true;
    }
  }
  const seen = new Set<number>(stack);
  while (stack.length > 0) {
    const cur = stack.pop() as number;
    const x = cur % HEX_SIZE;
    const y = (cur - x) / HEX_SIZE;
    if (player === 1 && y === HEX_SIZE - 1) return true;
    if (player === 2 && x === HEX_SIZE - 1) return true;
    for (const n of hexNeighbors(cur)) {
      if (!seen.has(n) && cells[n] === player) {
        seen.add(n);
        stack.push(n);
      }
    }
  }
  return false;
}

export function hexCreate(seed: number, opts: CreateOptions): HexState {
  return {
    seed,
    mode: opts.mode,
    difficulty: opts.difficulty,
    cells: Array(HEX_CELLS).fill(0),
    turn: 1,
    winner: 0,
    draw: false,
    moves: 0,
  };
}

export function hexReduce(state: HexState, action: HexAction): StepResult<HexState> {
  const invalid: StepResult<HexState> = { state, events: [], invalid: true };
  if (action.kind === 'restart') return { state: hexCreate(state.seed, state), events: [{ kind: 'restart' }] };
  if (action.kind !== 'place' || state.winner !== 0 || state.draw) return invalid;
  const index = action.index;
  if (!Number.isInteger(index) || index < 0 || index >= HEX_CELLS || state.cells[index] !== 0) return invalid;
  const cells = state.cells.slice();
  cells[index] = state.turn;
  const moves = state.moves + 1;
  const won = hexWins(cells, state.turn);
  const draw = !won && moves === HEX_CELLS;
  return {
    state: {
      ...state,
      cells,
      moves,
      winner: won ? state.turn : 0,
      draw,
      turn: state.turn === 1 ? 2 : 1,
    },
    events: won ? [{ kind: 'win', player: state.turn }] : draw ? [{ kind: 'draw' }] : [{ kind: 'place', index }],
  };
}

export function hexAi(state: HexState, level: Difficulty, seed: number): HexAction | null {
  if (state.winner !== 0 || state.draw) return null;
  const empties: number[] = [];
  for (let i = 0; i < HEX_CELLS; i += 1) if (state.cells[i] === 0) empties.push(i);
  if (empties.length === 0) return null;
  const rng = createRng((seed ^ (state.moves * 2654435761 + state.turn)) >>> 0);
  if (level === 1) return { kind: 'place', index: empties[rng.int(empties.length)] };
  const me = state.turn;
  const opp = me === 1 ? 2 : 1;
  let best = empties[0];
  let bestScore = -Infinity;
  for (const i of empties) {
    let score = rng.next() * 0.5;
    const cells = state.cells.slice();
    cells[i] = me;
    if (hexWins(cells, me)) score = 1000;
    else {
      for (const n of hexNeighbors(i)) if (state.cells[n] === me) score += 2;
      const x = i % HEX_SIZE;
      const y = (i - x) / HEX_SIZE;
      score -= (Math.abs(x - (HEX_SIZE - 1) / 2) + Math.abs(y - (HEX_SIZE - 1) / 2)) * 0.2;
      for (const n of hexNeighbors(i)) if (state.cells[n] === opp) score += 0.6;
      cells[i] = opp;
      if (hexWins(cells, opp)) score += 500;
    }
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return { kind: 'place', index: best };
}

export function hexView(state: HexState): GridView {
  const cells: GridCell[] = state.cells.map((v) => {
    if (v === 0) return { text: '' };
    return { text: '●', color: v === 1 ? 'pieceA' : 'pieceB', state: v === 1 ? 'p1' : 'p2' };
  });
  return { kind: 'grid', cols: HEX_SIZE, rows: HEX_SIZE, cells };
}

export function hexOutcome(state: HexState): Outcome | null {
  if (state.winner !== 0) {
    return {
      result: state.winner === 1 ? 'win' : 'lose',
      score: state.winner === 1 ? 100 : 0,
      detail: 'connect',
    };
  }
  if (state.draw) return { result: 'draw', score: 0 };
  return null;
}

export function hexReplay(actions: HexAction[], opts: CreateOptions & { seed: number }): HexState {
  let s = hexCreate(opts.seed, opts);
  for (const a of actions) s = hexReduce(s, a).state;
  return s;
}

export function hexHitToAction(hit: { kind: string; x?: number; y?: number; index?: number }): HexAction | null {
  let index = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') index = hit.index;
  else if (hit.kind === 'board' && typeof hit.x === 'number' && typeof hit.y === 'number') {
    if (hit.x >= 0 && hit.y >= 0 && hit.x < HEX_SIZE && hit.y < HEX_SIZE) index = hit.y * HEX_SIZE + hit.x;
  }
  if (!Number.isInteger(index) || index < 0 || index >= HEX_CELLS) return null;
  return { kind: 'place', index };
}

export const hex: GameSpec<HexState, HexAction> = {
  meta: HEX_META,
  create: hexCreate,
  reduce: hexReduce,
  view: hexView,
  ai: hexAi,
  hint: (state) => hexAi(state, 2, state.seed),
  outcome: hexOutcome,
};
