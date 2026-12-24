/**
 * C100-115 石头剪刀布 / Rock Paper Scissors — first to two wins takes the
 * match; a drawn round is replayed and does not count.
 *
 * The AI is a state-carried LCG (never `Math.random`, never `Date.now`): low
 * difficulty plays uniformly at random, higher difficulty reads the player's
 * recent trend (the move they repeat most) and counters it more and more
 * often. Tapping one of the three choice cells is the only pointer move, so
 * `(seed, actions)` reproduces the whole match.
 */
import type {
  CreateOptions,
  Difficulty,
  GameEvent,
  GameMeta,
  GameSpec,
  GridCell,
  GridView,
  Mode,
  Outcome,
  StepResult,
  View,
} from '../../kernel/types.ts';

export const RPS_META: GameMeta = {
  id: 'rock-paper-scissors',
  slug: 'rock-paper-scissors',
  titleZh: '石头剪刀布',
  titleEn: 'Rock Paper Scissors',
  family: 'casual',
  tags: ['classic', 'casual', 'quick'],
  players: 1,
  modes: ['solo'],
  durationMin: 2,
  difficulty: 1,
  icon: 'rock-paper-scissors',
  version: 1,
};

export type RpsMove = 'rock' | 'paper' | 'scissors';
/** `win`/`lose` are from the player's point of view. */
export type RpsResult = 'win' | 'lose' | 'draw';

export const RPS_MOVES: readonly RpsMove[] = ['rock', 'paper', 'scissors'];
export const RPS_LABELS: Readonly<Record<RpsMove, string>> = { rock: '石', paper: '布', scissors: '剪' };
export const RPS_LABEL_ZH: Readonly<Record<RpsMove, string>> = { rock: '石头', paper: '布', scissors: '剪刀' };

/** Wins needed to take the match, and the most deciding rounds it can last. */
export const RPS_TARGET = 2;
export const RPS_MAX_ROUNDS = 3;
/** Safety cap on total plays (draws are replayed); far above any real match. */
export const RPS_MAX_PLAYS = 12;

export type RpsAction = { kind: 'play'; move: RpsMove } | { kind: 'restart' };

export interface RpsRound {
  me: RpsMove;
  ai: RpsMove;
  result: RpsResult;
}

export interface RpsState {
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  /** LCG state; advances once per play. */
  rng: number;
  rounds: RpsRound[];
  wins: number;
  loses: number;
  draws: number;
  status: 'playing' | 'won' | 'lost';
}

/** The advanced 32-bit LCG state used for the AI's draw. */
export function rpsNextRng(seed: number): number {
  return (Math.imul(seed, 1664525) + 1013904223) >>> 0;
}

/** What beats `m`: rock → paper, paper → scissors, scissors → rock. */
export function rpsCounter(m: RpsMove): RpsMove {
  if (m === 'rock') return 'paper';
  if (m === 'paper') return 'scissors';
  return 'rock';
}

/** Round result from `me`'s point of view. */
export function rpsJudge(me: RpsMove, ai: RpsMove): RpsResult {
  if (me === ai) return 'draw';
  return rpsCounter(ai) === me ? 'win' : 'lose';
}

export function rpsCreate(seed: number, opts: Partial<CreateOptions> = {}): RpsState {
  return {
    seed,
    mode: opts.mode ?? 'solo',
    difficulty: opts.difficulty ?? 1,
    rng: seed >>> 0,
    rounds: [],
    wins: 0,
    loses: 0,
    draws: 0,
    status: 'playing',
  };
}

/**
 * The player's trend: the move they have played most often, or `null` on a
 * tie (including the very first round). Ties fall back to a random move.
 */
export function rpsTrend(rounds: readonly RpsRound[]): RpsMove | null {
  if (rounds.length === 0) return null;
  const counts: Record<RpsMove, number> = { rock: 0, paper: 0, scissors: 0 };
  for (const r of rounds) counts[r.me] += 1;
  let best: RpsMove | null = null;
  let bestN = 0;
  let tied = false;
  for (const m of RPS_MOVES) {
    if (counts[m] > bestN) {
      best = m;
      bestN = counts[m];
      tied = false;
    } else if (counts[m] === bestN && counts[m] > 0) {
      tied = true;
    }
  }
  return tied ? null : best;
}

/**
 * The AI's move for this play, plus the rng after it. Difficulty sets the
 * counter rate: 1 = never (pure random), 2 = half the time, 3 = 3 in 4.
 */
export function rpsAiPick(state: RpsState): { move: RpsMove; rng: number } {
  const r1 = rpsNextRng(state.rng);
  const r2 = rpsNextRng(r1);
  const random = RPS_MOVES[r2 % 3];
  const trend = rpsTrend(state.rounds);
  const gate = state.difficulty === 3 ? 4 : state.difficulty === 2 ? 2 : 0;
  if (trend !== null && gate > 0 && r1 % gate !== 0) {
    return { move: rpsCounter(trend), rng: r2 };
  }
  return { move: random, rng: r2 };
}

const rpsInvalid = (state: RpsState): StepResult<RpsState> => ({ state, events: [], invalid: true });

export function rpsReduce(state: RpsState, action: RpsAction): StepResult<RpsState> {
  if (action.kind === 'restart') {
    return {
      state: rpsCreate(state.seed, { mode: state.mode, difficulty: state.difficulty }),
      events: [{ kind: 'restart' }],
    };
  }
  if (state.status !== 'playing') return rpsInvalid(state);
  const me = action.move;
  if (!RPS_MOVES.includes(me)) return rpsInvalid(state);
  if (state.rounds.length >= RPS_MAX_PLAYS) return rpsInvalid(state);
  const picked = rpsAiPick(state);
  const result = rpsJudge(me, picked.move);
  const round: RpsRound = { me, ai: picked.move, result };
  const wins = state.wins + (result === 'win' ? 1 : 0);
  const loses = state.loses + (result === 'lose' ? 1 : 0);
  const draws = state.draws + (result === 'draw' ? 1 : 0);
  const status = wins >= RPS_TARGET ? 'won' : loses >= RPS_TARGET ? 'lost' : 'playing';
  const events: GameEvent[] = [{ kind: 'round', me, ai: picked.move, result }];
  if (status === 'won') events.push({ kind: 'win', wins, loses });
  if (status === 'lost') events.push({ kind: 'lose', wins, loses });
  return {
    state: { ...state, rng: picked.rng, rounds: [...state.rounds, round], wins, loses, draws, status },
    events,
  };
}

export function rpsOutcome(state: RpsState): Outcome | null {
  if (state.status === 'playing') return null;
  const decided = state.wins + state.loses;
  if (state.status === 'won') {
    return { result: 'win', score: Math.max(60, 300 - decided * 40 - state.draws * 10), detail: `${state.wins}:${state.loses}` };
  }
  return { result: 'lose', score: 0, detail: `${state.wins}:${state.loses}` };
}

/** Row 0 is the three choices; rows 1.. show each played round. */
export function rpsView(state: RpsState): View {
  const rows = 1 + Math.max(RPS_MAX_ROUNDS, state.rounds.length);
  const cells: GridCell[] = [];
  for (let c = 0; c < 3; c += 1) {
    cells.push({ text: RPS_LABELS[RPS_MOVES[c]], state: 'choice', color: 'accent' });
  }
  const last = state.rounds[state.rounds.length - 1];
  for (let r = 1; r < rows; r += 1) {
    const round = state.rounds[r - 1];
    if (!round) {
      cells.push({ text: '', state: 'empty' }, { text: '', state: 'empty' }, { text: '', state: 'empty' });
      continue;
    }
    const chosen = last === round ? 'selected' : 'played';
    const resultText = round.result === 'win' ? '胜' : round.result === 'lose' ? '负' : '平';
    const color = round.result === 'win' ? 'ok' : round.result === 'lose' ? 'danger' : 'textDim';
    cells.push(
      { text: RPS_LABELS[round.me], state: chosen },
      { text: RPS_LABELS[round.ai], state: 'ai' },
      { text: resultText, state: round.result, color },
    );
  }
  const view: GridView = { kind: 'grid', cols: 3, rows, cells };
  if (state.status === 'playing') view.cursor = { x: 1, y: 0 };
  return view;
}

/** Pointer hit → a `play` action: only the three choice cells (row 0) count. */
export function rpsHitToAction(hit: { kind: string; index?: number; x?: number; y?: number }): RpsAction | null {
  if (hit.kind !== 'cell') return null;
  const index = typeof hit.index === 'number' ? hit.index : (hit.y ?? -1) * 3 + (hit.x ?? -1);
  if (!Number.isInteger(index) || index < 0 || index >= 3) return null;
  return { kind: 'play', move: RPS_MOVES[index] };
}

/** Replay a log of actions into a state — used by tests and by the share card. */
export function rpsReplay(
  actions: readonly RpsAction[],
  opts: Partial<CreateOptions> & { seed?: number } = {},
): RpsState {
  let state = rpsCreate(opts.seed ?? 0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 1 });
  for (const act of actions) {
    const step = rpsReduce(state, act);
    if (step.invalid) continue;
    state = step.state;
  }
  return state;
}

export const rockPaperScissors: GameSpec<RpsState, RpsAction> = {
  meta: RPS_META,
  create: (seed, opts) => rpsCreate(seed, opts),
  reduce: (state, action) => rpsReduce(state, action),
  view: rpsView,
  outcome: (state) => rpsOutcome(state),
};
