/**
 * C100-114 猜词 / Word Guess — guess a five-letter word in six tries; every
 * guess is scored green (right letter, right place), yellow (right letter,
 * wrong place) or grey (not in the word), with Wordle's duplicate-letter rule,
 * which is where most naive implementations go wrong.
 *
 * The answer comes from the shared `classic-wordbank` five-letter list,
 * picked by a state-carried LCG seeded from `seed` (never `Math.random`, never
 * `Date.now`), so `(seed, actions)` always reproduces the same state. The host
 * feeds `letter` / `backspace` / `submit` actions from the on-screen or
 * physical keyboard; pointer hits on the tile grid are not moves.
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
import { createRng } from '../../kernel/rng.ts';
import { FIVE_LETTER_ANSWERS, isFiveLetterWord } from '../../wordbank/five-letter.ts';

export const WG_META: GameMeta = {
  id: 'word-guess',
  slug: 'word-guess',
  titleZh: '猜词',
  titleEn: 'Word Guess',
  family: 'word',
  tags: ['classic', 'word', 'puzzle'],
  players: 1,
  modes: ['solo'],
  durationMin: 3,
  difficulty: 2,
  icon: 'word-guess',
  version: 1,
};

/** Word length and the number of allowed guesses. */
export const WG_LEN = 5;
export const WG_MAX_GUESSES = 6;

/** One scored letter: `ok` = green, `warn` = yellow, `absent` = grey. */
export type WgMark = 'ok' | 'warn' | 'absent';

export type WgAction =
  | { kind: 'letter'; letter: string }
  | { kind: 'backspace' }
  | { kind: 'submit' }
  | { kind: 'hint' }
  | { kind: 'restart' };

export interface WgState {
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  answer: string;
  /** Submitted guesses in order, lowercase. */
  guesses: string[];
  /** `marks[i]` is the feedback row for `guesses[i]`. */
  marks: WgMark[][];
  /** The word being typed, lowercase, `0..WG_LEN` characters. */
  current: string;
  status: 'playing' | 'won' | 'lost';
  /** Letters the hint button filled in (counted for the score). */
  hints: number;
}

/**
 * Wordle scoring for one guess against one answer.
 *
 * Greens claim their letter first; only then do the remaining letters consume
 * the *unmatched* answer positions left to right, so a second `e` in the guess
 * is grey when the answer has only one `e` — and yellow when the answer's `e`
 * sits elsewhere and no green already took it.
 */
export function wgFeedback(guess: string, answer: string): WgMark[] {
  const marks: WgMark[] = new Array(guess.length).fill('absent');
  const pool: Array<string | null> = answer.split('');
  for (let i = 0; i < guess.length; i += 1) {
    if (guess[i] === answer[i]) {
      marks[i] = 'ok';
      pool[i] = null;
    }
  }
  for (let i = 0; i < guess.length; i += 1) {
    if (marks[i] === 'ok') continue;
    const at = pool.indexOf(guess[i]);
    if (at >= 0) {
      marks[i] = 'warn';
      pool[at] = null;
    }
  }
  return marks;
}

export function wgCreate(seed: number, opts: Partial<CreateOptions> = {}): WgState {
  const rng = createRng(seed);
  const answer = FIVE_LETTER_ANSWERS[rng.int(FIVE_LETTER_ANSWERS.length)];
  return {
    seed,
    mode: opts.mode ?? 'solo',
    difficulty: opts.difficulty ?? 2,
    answer,
    guesses: [],
    marks: [],
    current: '',
    status: 'playing',
    hints: 0,
  };
}

const wgInvalid = (state: WgState): StepResult<WgState> => ({ state, events: [], invalid: true });

function wgSubmit(state: WgState): StepResult<WgState> {
  const word = state.current;
  if (word.length !== WG_LEN || !isFiveLetterWord(word)) return wgInvalid(state);
  const marks = wgFeedback(word, state.answer);
  const guesses = [...state.guesses, word];
  const rows = [...state.marks, marks];
  const won = marks.every((m) => m === 'ok');
  const lost = !won && guesses.length >= WG_MAX_GUESSES;
  const status = won ? 'won' : lost ? 'lost' : 'playing';
  const events: GameEvent[] = [{ kind: 'submit', word, marks: marks.join('') }];
  if (won) events.push({ kind: 'win', word, tries: guesses.length });
  if (lost) events.push({ kind: 'lose', word: state.answer });
  return { state: { ...state, guesses, marks: rows, current: '', status }, events };
}

export function wgReduce(state: WgState, action: WgAction): StepResult<WgState> {
  if (action.kind === 'restart') {
    return {
      state: wgCreate(state.seed, { mode: state.mode, difficulty: state.difficulty }),
      events: [{ kind: 'restart' }],
    };
  }
  if (state.status !== 'playing') return wgInvalid(state);
  switch (action.kind) {
    case 'letter': {
      const letter = String(action.letter ?? '').toLowerCase();
      if (!/^[a-z]$/.test(letter) || state.current.length >= WG_LEN) return wgInvalid(state);
      return { state: { ...state, current: state.current + letter }, events: [{ kind: 'letter', letter }] };
    }
    case 'backspace': {
      if (state.current.length === 0) return wgInvalid(state);
      const next = state.current.slice(0, -1);
      return { state: { ...state, current: next }, events: [{ kind: 'backspace' }] };
    }
    case 'submit':
      return wgSubmit(state);
    case 'hint': {
      if (state.current.length >= WG_LEN) return wgInvalid(state);
      const letter = state.answer[state.current.length];
      return {
        state: { ...state, current: state.current + letter, hints: state.hints + 1 },
        events: [{ kind: 'hint', letter }],
      };
    }
    default:
      return wgInvalid(state);
  }
}

/** Best-known mark per letter across the submitted rows (greens win). */
export function wgKeyStates(state: WgState): Record<string, WgMark> {
  const rank: Record<WgMark, number> = { absent: 1, warn: 2, ok: 3 };
  const out: Record<string, WgMark> = {};
  state.guesses.forEach((word, r) => {
    for (let i = 0; i < word.length; i += 1) {
      const mark = state.marks[r][i];
      const letter = word[i];
      if (!out[letter] || rank[mark] > rank[out[letter]]) out[letter] = mark;
    }
  });
  return out;
}

export function wgOutcome(state: WgState): Outcome | null {
  if (state.status === 'playing') return null;
  if (state.status === 'won') {
    const score = Math.max(100, 700 - state.guesses.length * 100 - state.hints * 30);
    return { result: 'win', score, detail: `${state.guesses.length}/${WG_MAX_GUESSES} 次猜中` };
  }
  return { result: 'lose', score: 0, detail: `答案是 ${state.answer}` };
}

export function wgView(state: WgState): View {
  const cells: GridCell[] = [];
  for (let r = 0; r < WG_MAX_GUESSES; r += 1) {
    for (let c = 0; c < WG_LEN; c += 1) {
      const guess = state.guesses[r];
      if (guess !== undefined) {
        const mark = state.marks[r][c];
        const color = mark === 'ok' ? 'ok' : mark === 'warn' ? 'warn' : 'textDim';
        cells.push({ text: guess[c].toUpperCase(), state: mark, color });
      } else if (r === state.guesses.length) {
        const ch = state.current[c];
        cells.push({ text: ch ? ch.toUpperCase() : '', state: ch ? 'draft' : 'empty' });
      } else {
        cells.push({ text: '', state: 'empty' });
      }
    }
  }
  const view: GridView = { kind: 'grid', cols: WG_LEN, rows: WG_MAX_GUESSES, cells };
  if (state.status !== 'playing') {
    view.cursor = { x: WG_LEN - 1, y: Math.min(state.guesses.length, WG_MAX_GUESSES) - 1 };
  } else if (state.current.length > 0) {
    view.cursor = { x: state.current.length - 1, y: state.guesses.length };
  }
  return view;
}

/** Hint: fill the next empty slot with the answer's letter there. */
export function wgHint(state: WgState): WgAction | null {
  if (state.status !== 'playing' || state.current.length >= WG_LEN) return null;
  return { kind: 'hint' };
}

/** Pointer hits are never moves: the word is typed, like 2048 slides. */
export function wgHitToAction(_hit: { kind: string; index?: number; x?: number; y?: number }): WgAction | null {
  return null;
}

/** Replay a log of actions into a state — used by tests and by the share card. */
export function wgReplay(
  actions: readonly WgAction[],
  opts: Partial<CreateOptions> & { seed?: number } = {},
): WgState {
  let state = wgCreate(opts.seed ?? 0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 2 });
  for (const act of actions) {
    const step = wgReduce(state, act);
    if (step.invalid) continue;
    state = step.state;
  }
  return state;
}

export const wordGuess: GameSpec<WgState, WgAction> = {
  meta: WG_META,
  create: (seed, opts) => wgCreate(seed, opts),
  reduce: (state, action) => wgReduce(state, action),
  view: wgView,
  hint: (state) => wgHint(state),
  outcome: (state) => wgOutcome(state),
};
