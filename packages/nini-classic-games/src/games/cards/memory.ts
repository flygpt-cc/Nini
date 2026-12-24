/**
 * C100-105 记忆翻牌 / Memory Match — pair up hidden cards.
 *
 * Difficulty picks the board: 1 → 3×4 (6 pairs), 2 → 4×4 (8 pairs), 3 → 5×4
 * (10 pairs). The deck is a seeded shuffle of a fixed symbol pool, so the
 * same seed always deals the same board. A mismatch stays visible for the
 * player to see and is turned back over on the next flip — one action, one
 * pure step, no timers.
 */
import type {
  Action,
  CreateOptions,
  Difficulty,
  GameEvent,
  GameMeta,
  GameSpec,
  Mode,
  Outcome,
  StepResult,
  View,
} from '../../kernel/types.ts';
import { createRng } from '../../kernel/rng.ts';

export const MEM_SYMBOLS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'] as const;

export interface MemState {
  /** Row-major symbol per card. */
  cards: string[];
  /** Face-up right now (a mismatch stays up until the next flip). */
  faceUp: boolean[];
  matched: boolean[];
  /** Indices flipped in the current attempt (0..2). */
  flipped: number[];
  cols: number;
  rows: number;
  pairsLeft: number;
  moves: number;
  mode: Mode;
  difficulty: Difficulty;
}

export interface MemAction extends Action {
  kind: 'flip';
  index: number;
}

export const MEM_META: GameMeta = {
  id: 'memory',
  slug: 'memory',
  titleZh: '记忆翻牌',
  titleEn: 'Memory Match',
  family: 'cards',
  tags: ['classic', 'memory', 'solo'],
  players: 1,
  modes: ['solo'],
  durationMin: 3,
  difficulty: 1,
  icon: 'memory-cards',
  version: 1,
};

/** Board shape per difficulty level: `[cols, rows]`. */
export const MEM_SHAPES: Readonly<Record<Difficulty, readonly [number, number]>> = {
  1: [4, 3],
  2: [4, 4],
  3: [4, 5],
};

export function memCols(difficulty: Difficulty): number {
  return MEM_SHAPES[difficulty][0];
}

export function memRows(difficulty: Difficulty): number {
  return MEM_SHAPES[difficulty][1];
}

function create(seed: number, opts: CreateOptions): MemState {
  const [cols, rows] = MEM_SHAPES[opts.difficulty] ?? MEM_SHAPES[1];
  const pairs = (cols * rows) / 2;
  const deck: string[] = [];
  for (let i = 0; i < pairs; i += 1) {
    deck.push(MEM_SYMBOLS[i % MEM_SYMBOLS.length]);
    deck.push(MEM_SYMBOLS[i % MEM_SYMBOLS.length]);
  }
  const rng = createRng((seed ^ (opts.difficulty * 7919)) >>> 0);
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = rng.int(i + 1);
    const tmp = deck[i];
    deck[i] = deck[j];
    deck[j] = tmp;
  }
  return {
    cards: deck,
    faceUp: deck.map(() => false),
    matched: deck.map(() => false),
    flipped: [],
    cols,
    rows,
    pairsLeft: pairs,
    moves: 0,
    mode: opts.mode,
    difficulty: opts.difficulty,
  };
}

function reduce(state: MemState, action: MemAction): StepResult<MemState> {
  const events: GameEvent[] = [];
  if (!action || action.kind !== 'flip') return { state, events, invalid: true };
  const index = action.index;
  const n = state.cards.length;
  if (!Number.isInteger(index) || index < 0 || index >= n) return { state, events, invalid: true };
  if (state.matched[index] || state.faceUp[index]) return { state, events, invalid: true };
  if (state.pairsLeft === 0) return { state, events, invalid: true };

  // Turn the previous mismatch back over as part of this flip.
  const faceUp = [...state.faceUp];
  let flipped = [...state.flipped];
  if (flipped.length >= 2) {
    for (const i of flipped) faceUp[i] = false;
    flipped = [];
  }
  faceUp[index] = true;
  flipped.push(index);
  const next: MemState = { ...state, faceUp, flipped };

  if (flipped.length === 2) {
    const [a, b] = flipped;
    const matched = [...state.matched];
    next.moves = state.moves + 1;
    if (state.cards[a] === state.cards[b]) {
      matched[a] = true;
      matched[b] = true;
      faceUp[a] = false;
      faceUp[b] = false;
      next.flipped = [];
      next.matched = matched;
      next.pairsLeft = state.pairsLeft - 1;
      events.push({ kind: 'match', cards: [a, b], symbol: state.cards[a] });
      if (next.pairsLeft === 0) events.push({ kind: 'win', moves: next.moves });
    } else {
      events.push({ kind: 'miss', cards: [a, b] });
    }
  }
  return { state: next, events };
}

function outcome(state: MemState): Outcome | null {
  if (state.pairsLeft > 0) return null;
  const score = Math.max(0, 1000 - state.moves * 10);
  return { result: 'win', score, detail: `${state.moves} moves` };
}

function view(state: MemState): View {
  const cells = state.cards.map((sym, i) => {
    const open = state.faceUp[i] || state.matched[i];
    return {
      text: open ? sym : '',
      hidden: !open,
      state: state.matched[i] ? 'matched' : state.faceUp[i] ? 'open' : 'down',
    };
  });
  return { kind: 'grid', cols: state.cols, rows: state.rows, cells };
}

/** Replay a flip log into a state — used by tests and by the share card. */
/**
 * Pointer hit → action. A tap on a card flips it; `reduce` itself rejects
 * already-matched / already face-up cards, so the mapping needs no state.
 */
export function memHitToAction(hit: { kind: string; index?: number }): MemAction | null {
  if (hit.kind === 'cell' && typeof hit.index === 'number' && Number.isInteger(hit.index) && hit.index >= 0) {
    return { kind: 'flip', index: hit.index };
  }
  return null;
}

export function memReplay(
  moves: readonly number[],
  opts: { mode?: Mode; difficulty?: Difficulty; seed?: number } = {},
): MemState {
  let state = create(opts.seed ?? 0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 2 });
  for (const index of moves) {
    const step = reduce(state, { kind: 'flip', index });
    if (step.invalid) break;
    state = step.state;
  }
  return state;
}

export const memory: GameSpec<MemState, MemAction> = {
  meta: MEM_META,
  create,
  reduce,
  view,
  outcome,
};
