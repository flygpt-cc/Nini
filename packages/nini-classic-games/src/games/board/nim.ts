/**
 * C100-220 尼姆取子 / Nim — three piles (3, 4, 5); take any positive number of
 * stones from one pile; whoever takes the last stone wins. The AI plays the
 * optimal nim-sum reply from level 2 up.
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

export const NIM_PILES: readonly number[] = [3, 4, 5];
export const NIM_COLS = 5;

export interface NimState {
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  piles: number[];
  turn: 1 | 2;
  winner: 0 | 1 | 2;
  moves: number;
}

export type NimAction = { kind: 'take'; pile: number; count: number } | { kind: 'restart' };

export const NIM_META: GameMeta = {
  id: 'nim',
  slug: 'nim',
  titleZh: '尼姆取子',
  titleEn: 'Nim',
  family: 'board',
  tags: ['classic', 'board', 'math'],
  players: 2,
  modes: ['hotseat', 'vs-ai'],
  durationMin: 2,
  difficulty: 1,
  icon: 'nim',
  version: 1,
};

export function nimTotal(piles: number[]): number {
  return piles.reduce((n, p) => n + p, 0);
}

/** Every legal `take` action for the current pile sizes. */
export function nimLegal(piles: number[]): NimAction[] {
  const out: NimAction[] = [];
  piles.forEach((size, pile) => {
    for (let count = 1; count <= size; count += 1) out.push({ kind: 'take', pile, count });
  });
  return out;
}

export function nimCreate(seed: number, opts: CreateOptions): NimState {
  return {
    seed,
    mode: opts.mode,
    difficulty: opts.difficulty,
    piles: [...NIM_PILES],
    turn: 1,
    winner: 0,
    moves: 0,
  };
}

export function nimReduce(state: NimState, action: NimAction): StepResult<NimState> {
  const invalid: StepResult<NimState> = { state, events: [], invalid: true };
  if (action.kind === 'restart') {
    return { state: nimCreate(state.seed, state), events: [{ kind: 'restart' }] };
  }
  if (action.kind !== 'take' || state.winner !== 0) return invalid;
  const { pile, count } = action;
  if (!Number.isInteger(pile) || pile < 0 || pile >= state.piles.length) return invalid;
  if (!Number.isInteger(count) || count < 1 || count > state.piles[pile]) return invalid;
  const piles = state.piles.slice();
  piles[pile] -= count;
  const total = nimTotal(piles);
  const winner = total === 0 ? state.turn : 0;
  const events = winner ? [{ kind: 'win', player: winner }] : [{ kind: 'take', pile, count }];
  return {
    state: {
      ...state,
      piles,
      winner,
      moves: state.moves + 1,
      turn: state.turn === 1 ? 2 : 1,
    },
    events,
  };
}

export function nimView(state: NimState): GridView {
  const cells: GridCell[] = [];
  for (const size of state.piles) {
    for (let c = 0; c < NIM_COLS; c += 1) {
      cells.push(c < size ? { text: '●', color: 'pieceA' } : { text: '', state: 'empty' });
    }
  }
  return { kind: 'grid', cols: NIM_COLS, rows: state.piles.length, cells };
}

export function nimOutcome(state: NimState): Outcome | null {
  if (state.winner === 0) return null;
  const win = state.winner === 1;
  return { result: win ? 'win' : 'lose', score: win ? 100 : 0, detail: `player-${state.winner}` };
}

export function nimReplay(
  actions: NimAction[],
  opts: CreateOptions & { seed: number },
): NimState {
  let s = nimCreate(opts.seed, opts);
  for (const a of actions) s = nimReduce(s, a).state;
  return s;
}

export function nimHitToAction(
  hit: { kind: string; x?: number; y?: number; index?: number },
  state?: NimState,
): NimAction | null {
  let index = -1;
  if (hit.kind === 'cell' && typeof hit.index === 'number') index = hit.index;
  else if (
    hit.kind === 'board'
    && typeof hit.x === 'number'
    && typeof hit.y === 'number'
    && hit.x >= 0
    && hit.y >= 0
    && hit.x < NIM_COLS
    && hit.y < NIM_PILES.length
  ) {
    index = hit.y * NIM_COLS + hit.x;
  }
  if (!Number.isInteger(index) || index < 0) return null;
  const pile = Math.floor(index / NIM_COLS);
  const col = index % NIM_COLS;
  const size = state ? state.piles[pile] : NIM_PILES[pile];
  if (pile >= NIM_PILES.length || size <= col) return null;
  const count = state ? size - col : 1;
  return { kind: 'take', pile, count };
}

/** Optimal nim move: make the xor of the piles zero, or the first legal move. */
export function nimXorMove(piles: number[]): NimAction | null {
  const xor = piles.reduce((n, p) => n ^ p, 0);
  if (xor !== 0) {
    for (let pile = 0; pile < piles.length; pile += 1) {
      const target = piles[pile] ^ xor;
      if (target < piles[pile]) return { kind: 'take', pile, count: piles[pile] - target };
    }
  }
  for (let pile = 0; pile < piles.length; pile += 1) {
    if (piles[pile] > 0) return { kind: 'take', pile, count: 1 };
  }
  return null;
}

export function nimAi(state: NimState, level: Difficulty, seed: number): NimAction | null {
  if (state.winner !== 0) return null;
  const legal = nimLegal(state.piles);
  if (legal.length === 0) return null;
  const rng = createRng((seed ^ (state.moves * 2654435761 + state.turn)) >>> 0);
  if (level === 1) return legal[rng.int(legal.length)];
  return nimXorMove(state.piles) ?? legal[rng.int(legal.length)];
}

export const nim: GameSpec<NimState, NimAction> = {
  meta: NIM_META,
  create: nimCreate,
  reduce: nimReduce,
  view: nimView,
  ai: nimAi,
  hint: (state) => nimAi(state, 2, state.seed),
  outcome: nimOutcome,
};
