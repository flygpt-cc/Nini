/**
 * C100-106 24 点 / Twenty-Four — combine four numbers with + - × ÷ to reach 24.
 *
 * Values are exact rationals (`[num, den]`) so `8 ÷ (3 − 8 ÷ 3)` style
 * solutions never suffer float drift. Each `combine` merges two values into
 * one; when a single value is left, 24 wins and anything else loses.
 *
 * The deal is always solvable: `create` samples the seeded RNG until the
 * solver finds a solution (difficulty 3 additionally requires a fractional
 * intermediate, i.e. it is *not* solvable with whole-number division only).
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

export type Rat = [number, number];
export type Op = '+' | '-' | '*' | '/';

export interface T24State {
  /** The four dealt numbers (1..13). */
  cards: number[];
  /** Current values; `combine` merges two and shrinks this list. */
  values: Rat[];
  /** Human-readable expressions, one per current value. */
  exprs: string[];
  moves: number;
  /** `null` while playing; set once a single value remains. */
  won: boolean | null;
  mode: Mode;
  difficulty: Difficulty;
}

export interface T24Action extends Action {
  kind: 'combine';
  a: number;
  b: number;
  op: Op;
}

export const T24_META: GameMeta = {
  id: 'twenty-four',
  slug: 'twenty-four',
  titleZh: '24 点',
  titleEn: 'Twenty-Four',
  family: 'cards',
  tags: ['classic', 'math', 'quick'],
  players: 1,
  modes: ['solo'],
  durationMin: 3,
  difficulty: 2,
  icon: 'twenty-four',
  version: 1,
};

export const T24_OPS: readonly Op[] = ['+', '-', '*', '/'];

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y > 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

/** Normalise a rational (sign on the denominator fixed, common factors removed). */
export function rat(n: number, d: number): Rat {
  if (d === 0) throw new RangeError('divide by zero');
  const sign = d < 0 ? -1 : 1;
  const g = gcd(n, d);
  return [(sign * n) / g, (Math.abs(d) / g)];
}

/** Apply `op` to two rationals; `null` for division by zero. */
export function ratOp(a: Rat, b: Rat, op: Op): Rat | null {
  switch (op) {
    case '+':
      return rat(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
    case '-':
      return rat(a[0] * b[1] - b[0] * a[1], a[1] * b[1]);
    case '*':
      return rat(a[0] * b[0], a[1] * b[1]);
    case '/':
      if (b[0] === 0) return null;
      return rat(a[0] * b[1], a[1] * b[0]);
    default:
      return null;
  }
}

export function ratText(a: Rat): string {
  return a[1] === 1 ? String(a[0]) : `${a[0]}/${a[1]}`;
}

export function ratIs24(a: Rat): boolean {
  return a[0] === 24 * a[1];
}

/**
 * Can these values reach 24? `intOnly` restricts division to exact integer
 * results — used to tell "easy" deals from deals that need a fraction.
 */
export function canMake24(values: readonly Rat[], intOnly = false): boolean {
  if (values.length === 1) return ratIs24(values[0]);
  for (let i = 0; i < values.length; i += 1) {
    for (let j = i + 1; j < values.length; j += 1) {
      const rest = values.filter((_, k) => k !== i && k !== j);
      for (const op of T24_OPS) {
        const pairs: Array<[Rat, Rat]> = op === '+' || op === '*' ? [[values[i], values[j]]] : [[values[i], values[j]], [values[j], values[i]]];
        for (const [x, y] of pairs) {
          const r = ratOp(x, y, op);
          if (r === null) continue;
          if (intOnly && op === '/' && r[1] !== 1) continue;
          if (canMake24([...rest, r], intOnly)) return true;
        }
      }
    }
  }
  return false;
}

/** A deal: `diff 1` → 1..9, `diff 2` → 1..13, `diff 3` → needs a fraction. */
export function dealNumbers(seed: number, difficulty: Difficulty): number[] {
  const rng = createRng((seed ^ 0x24) >>> 0);
  const hi = difficulty === 1 ? 9 : 13;
  const needFraction = difficulty === 3;
  for (let attempt = 0; attempt < 4000; attempt += 1) {
    const nums = [rng.range(1, hi), rng.range(1, hi), rng.range(1, hi), rng.range(1, hi)];
    const rats = nums.map((n): Rat => [n, 1]);
    if (!canMake24(rats)) continue;
    if (needFraction && canMake24(rats, true)) continue;
    return nums;
  }
  return [6, 6, 6, 6];
}

function create(seed: number, opts: CreateOptions): T24State {
  const cards = dealNumbers(seed, opts.difficulty);
  return {
    cards,
    values: cards.map((n): Rat => [n, 1]),
    exprs: cards.map((n) => String(n)),
    moves: 0,
    won: null,
    mode: opts.mode,
    difficulty: opts.difficulty,
  };
}

function reduce(state: T24State, action: T24Action): StepResult<T24State> {
  const events: GameEvent[] = [];
  if (!action || action.kind !== 'combine') return { state, events, invalid: true };
  if (state.won !== null) return { state, events, invalid: true };
  const { a, b, op } = action;
  const n = state.values.length;
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || a >= n || b >= n || a === b) {
    return { state, events, invalid: true };
  }
  if (!T24_OPS.includes(op)) return { state, events, invalid: true };
  const value = ratOp(state.values[a], state.values[b], op);
  if (value === null) return { state, events, invalid: true };

  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const values = state.values.filter((_, k) => k !== hi);
  const exprs = state.exprs.filter((_, k) => k !== hi);
  values[lo] = value;
  exprs[lo] = `(${state.exprs[a]}${op === '*' ? '×' : op === '/' ? '÷' : op}${state.exprs[b]})`;
  const next: T24State = { ...state, values, exprs, moves: state.moves + 1 };
  events.push({ kind: 'combine', op, value: ratText(value) });
  if (values.length === 1) {
    next.won = ratIs24(values[0]);
    events.push({ kind: next.won ? 'win' : 'lose', value: ratText(values[0]) });
  }
  return { state: next, events };
}

function outcome(state: T24State): Outcome | null {
  if (state.won === null) return null;
  if (state.won) return { result: 'win', score: Math.max(100, 400 - state.moves * 20), detail: state.exprs[0] };
  return { result: 'lose', score: 0, detail: ratText(state.values[0]) };
}

function view(state: T24State): View {
  const lines = state.values.map((v, i) => ({
    text: `${state.exprs[i]} = ${ratText(v)}`,
    state: ratIs24(v) && state.values.length === 1 ? 'win' : 'value',
  }));
  lines.push({
    text: state.won === null ? 'pick two values and an operator to make 24' : state.won ? '24! solved' : 'not 24 — try again',
    state: 'prompt',
  });
  return { kind: 'text', lines, keyboard: 'digits' };
}

/** Replay a combine log into a state — used by tests and by the share card. */
/** 24 点 is keyboard-driven (digits): pointer hits are never a combine. */
export function t24HitToAction(_hit: { kind: string; index?: number }): T24Action | null {
  return null;
}

export function t24Replay(
  steps: readonly { a: number; b: number; op: Op }[],
  opts: { mode?: Mode; difficulty?: Difficulty; seed?: number } = {},
): T24State {
  let state = create(opts.seed ?? 0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 2 });
  for (const st of steps) {
    const step = reduce(state, { kind: 'combine', a: st.a, b: st.b, op: st.op });
    if (step.invalid) break;
    state = step.state;
  }
  return state;
}

/** A legal move for the hint button: first pair/op that keeps 24 reachable. */
export function t24Hint(state: T24State): T24Action | null {
  if (state.won !== null) return null;
  const n = state.values.length;
  for (let a = 0; a < n; a += 1) {
    for (let b = 0; b < n; b += 1) {
      if (a === b) continue;
      for (const op of T24_OPS) {
        const r = ratOp(state.values[a], state.values[b], op);
        if (r === null) continue;
        const rest = state.values.filter((_, k) => k !== a && k !== b);
        if (canMake24([...rest, r])) return { kind: 'combine', a, b, op };
      }
    }
  }
  return null;
}

export const twentyFour: GameSpec<T24State, T24Action> = {
  meta: T24_META,
  create,
  reduce,
  view,
  hint: t24Hint,
  outcome,
};
