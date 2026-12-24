/**
 * C100-104 接龙 / Klondike solitaire — 52 cards, 7 tableau piles, 4 foundations.
 *
 * The stock draws one card, or three at difficulty 3; an empty stock recycles
 * the waste. A move takes either the top waste card, the top card of a
 * foundation, or a face-up descending alternating-colour run at the end of a
 * tableau pile. It lands on a tableau pile (rank-1, opposite colour; an empty
 * pile takes a king — a run of several cards may only go to a tableau pile)
 * or on a foundation (ace first, then the same suit in order). Exposing a
 * face-down tableau card flips it for free.
 */
import type {
  Action,
  CardDef,
  CreateOptions,
  Difficulty,
  GameEvent,
  GameMeta,
  GameSpec,
  Mode,
  Outcome,
  PileView,
  StepResult,
  View,
} from '../../kernel/types.ts';
import { createRng, shuffle } from '../../kernel/rng.ts';

export type KlZone = 'waste' | 'tableau' | 'foundation';

export interface KlRef {
  zone: KlZone;
  index: number;
}

/** A tableau card: `up` is false while it is still face-down. */
export interface KlCard {
  c: number;
  up: boolean;
}

export interface KlState {
  /** Face-down draw pile; the top card is the last element. */
  stock: number[];
  /** Face-up pile; the top card is the last element. */
  waste: number[];
  /** Four piles, one per suit, ascending from the ace. */
  foundations: number[][];
  tableau: KlCard[][];
  moves: number;
  won: boolean;
  mode: Mode;
  difficulty: Difficulty;
}

export interface KlAction extends Action {
  kind: 'draw' | 'move';
  from?: KlRef;
  to?: KlRef;
  count?: number;
}

export const KL_ORDER = 52;
export const KL_RANKS: readonly string[] = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
export const KL_SUITS: readonly string[] = ['♠', '♥', '♦', '♣'];

/** Rank 0 = ace … 12 = king. */
export const klRank = (c: number): number => c % 13;
/** Suit 0 = spades, 1 = hearts, 2 = diamonds, 3 = clubs. */
export const klSuit = (c: number): number => Math.floor(c / 13);
export const klIsRed = (c: number): boolean => {
  const s = klSuit(c);
  return s === 1 || s === 2;
};
export const klCardId = (c: number): string => `${klSuit(c)}-${klRank(c)}`;

export const KL_META: GameMeta = {
  id: 'klondike',
  slug: 'klondike',
  titleZh: '接龙',
  titleEn: 'Klondike Solitaire',
  family: 'cards',
  tags: ['classic', 'solitaire', 'cards'],
  players: 1,
  modes: ['solo'],
  durationMin: 10,
  difficulty: 2,
  icon: 'klondike-fan',
  version: 1,
};

/** How many cards one `draw` turns over (difficulty 3 turns three). */
export const klDrawCount = (difficulty: Difficulty): number => (difficulty === 3 ? 3 : 1);

function create(seed: number, opts: CreateOptions): KlState {
  const deck = shuffle(
    Array.from({ length: KL_ORDER }, (_, i) => i),
    createRng(seed >>> 0),
  );
  const tableau: KlCard[][] = [];
  let p = 0;
  for (let i = 0; i < 7; i += 1) {
    const pile: KlCard[] = [];
    for (let k = 0; k <= i; k += 1) {
      pile.push({ c: deck[p] ?? 0, up: k === i });
      p += 1;
    }
    tableau.push(pile);
  }
  return {
    stock: deck.slice(p),
    waste: [],
    foundations: [[], [], [], []],
    tableau,
    moves: 0,
    won: false,
    mode: opts.mode,
    difficulty: opts.difficulty,
  };
}

/** Number of movable cards at the end of a tableau pile (a valid colour run). */
export function klTableauRunLen(pile: readonly KlCard[]): number {
  let n = 0;
  for (let i = pile.length - 1; i >= 0; i -= 1) {
    const cur = pile[i];
    if (!cur || !cur.up) break;
    if (n === 0) {
      n = 1;
      continue;
    }
    const next = pile[i + 1];
    if (!next) break;
    if (klRank(cur.c) === klRank(next.c) + 1 && klIsRed(cur.c) !== klIsRed(next.c)) n += 1;
    else break;
  }
  return n;
}

/** Can `c` be stacked on a tableau pile whose current top card is `onto`? */
export function klCanStack(c: number, onto: number | undefined): boolean {
  if (onto === undefined) return klRank(c) === 12;
  return klRank(onto) === klRank(c) + 1 && klIsRed(onto) !== klIsRed(c);
}

/** Can `c` go onto this foundation pile? */
export function klCanFound(c: number, pile: readonly number[]): boolean {
  const top = pile[pile.length - 1];
  if (top === undefined) return klRank(c) === 0;
  return klSuit(top) === klSuit(c) && klRank(c) === klRank(top) + 1;
}

/** Every legal action, most useful first — `hint` is simply the first one. */
export function klCandidates(state: KlState): KlAction[] {
  if (state.won) return [];
  const out: KlAction[] = [];
  const wasteTop = state.waste[state.waste.length - 1];
  if (wasteTop !== undefined) {
    for (let f = 0; f < 4; f += 1) {
      if (klCanFound(wasteTop, state.foundations[f] ?? [])) {
        out.push({ kind: 'move', from: { zone: 'waste', index: 0 }, to: { zone: 'foundation', index: f }, count: 1 });
      }
    }
  }
  for (let i = 0; i < 7; i += 1) {
    const pile = state.tableau[i] ?? [];
    const card = pile[pile.length - 1];
    if (!card || !card.up) continue;
    for (let f = 0; f < 4; f += 1) {
      if (klCanFound(card.c, state.foundations[f] ?? [])) {
        out.push({ kind: 'move', from: { zone: 'tableau', index: i }, to: { zone: 'foundation', index: f }, count: 1 });
      }
    }
  }
  // Tableau → tableau, with the moves that uncover a face-down card first.
  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 0; i < 7; i += 1) {
      const pile = state.tableau[i] ?? [];
      const run = klTableauRunLen(pile);
      if (run === 0) continue;
      const head = pile[pile.length - run]?.c;
      if (head === undefined) continue;
      const exposed = pile.length - run > 0 && pile[pile.length - run - 1]?.up === false;
      if ((pass === 0) !== exposed) continue;
      for (let j = 0; j < 7; j += 1) {
        if (j === i) continue;
        const dest = state.tableau[j] ?? [];
        if (!klCanStack(head, dest[dest.length - 1]?.c)) continue;
        out.push({ kind: 'move', from: { zone: 'tableau', index: i }, to: { zone: 'tableau', index: j }, count: run });
      }
    }
  }
  // Waste → tableau, then the empty stock recycle, then a plain draw.
  if (wasteTop !== undefined) {
    for (let j = 0; j < 7; j += 1) {
      const dest = state.tableau[j] ?? [];
      if (klCanStack(wasteTop, dest[dest.length - 1]?.c)) {
        out.push({ kind: 'move', from: { zone: 'waste', index: 0 }, to: { zone: 'tableau', index: j }, count: 1 });
      }
    }
  }
  if (state.stock.length > 0 || state.waste.length > 0) out.push({ kind: 'draw' });
  return out;
}

function cloneState(state: KlState): KlState {
  return {
    stock: [...state.stock],
    waste: [...state.waste],
    foundations: state.foundations.map((p) => [...p]),
    tableau: state.tableau.map((p) => p.map((card) => ({ c: card.c, up: card.up }))),
    moves: state.moves,
    won: state.won,
    mode: state.mode,
    difficulty: state.difficulty,
  };
}

function applyDraw(state: KlState): { state: KlState; cards: number[] } {
  const next = cloneState(state);
  const cards: number[] = [];
  if (next.stock.length === 0) {
    // Recycle: the waste pile is turned over so the oldest card is drawn first.
    next.stock = next.waste.reverse();
    next.waste = [];
  } else {
    const n = Math.min(klDrawCount(state.difficulty), next.stock.length);
    for (let i = 0; i < n; i += 1) {
      const c = next.stock.pop();
      if (c === undefined) break;
      next.waste.push(c);
      cards.push(c);
    }
  }
  next.moves += 1;
  return { state: next, cards };
}

const klIsWon = (state: KlState): boolean => state.foundations.every((p) => p.length === 13);

function applyMove(state: KlState, action: KlAction, events: GameEvent[]): StepResult<KlState> {
  const from = action.from;
  const to = action.to;
  if (!from || !to || typeof from !== 'object' || typeof to !== 'object') return { state, events, invalid: true };
  const count = action.count ?? 1;
  if (!Number.isInteger(count) || count < 1) return { state, events, invalid: true };
  if (to.zone !== 'tableau' && to.zone !== 'foundation') return { state, events, invalid: true };
  if (from.zone === 'waste' && from.index !== 0) return { state, events, invalid: true };
  if (from.zone === 'tableau' && !(Number.isInteger(from.index) && from.index >= 0 && from.index < 7)) return { state, events, invalid: true };
  if (from.zone === 'foundation' && !(Number.isInteger(from.index) && from.index >= 0 && from.index < 4)) return { state, events, invalid: true };
  if (to.zone === 'tableau' && !(Number.isInteger(to.index) && to.index >= 0 && to.index < 7)) return { state, events, invalid: true };
  if (to.zone === 'foundation' && !(Number.isInteger(to.index) && to.index >= 0 && to.index < 4)) return { state, events, invalid: true };
  if (to.zone === 'foundation' && count !== 1) return { state, events, invalid: true };
  if (from.zone === 'tableau' && to.zone === 'tableau' && from.index === to.index) return { state, events, invalid: true };
  if (from.zone === 'foundation' && to.zone === 'foundation') return { state, events, invalid: true };

  const next = cloneState(state);
  let moved: number[] = [];
  if (from.zone === 'waste') {
    const c = next.waste.pop();
    if (c === undefined) return { state, events, invalid: true };
    moved = [c];
  } else if (from.zone === 'foundation') {
    const pile = next.foundations[from.index] ?? [];
    const c = pile.pop();
    if (c === undefined) return { state, events, invalid: true };
    moved = [c];
  } else {
    const pile = next.tableau[from.index] ?? [];
    const run = klTableauRunLen(pile);
    if (count > run) return { state, events, invalid: true };
    const taken = pile.splice(pile.length - count, count);
    moved = taken.map((card) => card.c);
    const exposed = pile[pile.length - 1];
    if (exposed && !exposed.up) {
      exposed.up = true;
      events.push({ kind: 'flip', zone: 'tableau', index: from.index });
    }
  }

  const head = moved[0];
  if (head === undefined) return { state, events, invalid: true };
  if (to.zone === 'foundation') {
    const pile = next.foundations[to.index] ?? [];
    if (!klCanFound(head, pile)) return { state, events, invalid: true };
    pile.push(head);
  } else {
    const pile = next.tableau[to.index] ?? [];
    if (!klCanStack(head, pile[pile.length - 1]?.c)) return { state, events, invalid: true };
    for (const c of moved) pile.push({ c, up: true });
  }
  next.moves += 1;
  events.push({ kind: 'move', from, to, cards: moved });
  if (!next.won && klIsWon(next)) {
    next.won = true;
    events.push({ kind: 'win' });
  }
  return { state: next, events };
}

function reduce(state: KlState, action: KlAction): StepResult<KlState> {
  const events: GameEvent[] = [];
  if (!action || typeof action !== 'object') return { state, events, invalid: true };
  if (state.won) return { state, events, invalid: true };
  if (action.kind === 'draw') {
    if (state.stock.length === 0 && state.waste.length === 0) return { state, events, invalid: true };
    const { state: next, cards } = applyDraw(state);
    events.push(cards.length > 0 ? { kind: 'draw', cards } : { kind: 'recycle' });
    return { state: next, events };
  }
  if (action.kind === 'move') {
    const res = applyMove(state, action, events);
    return res.invalid ? { state, events: [], invalid: true } : res;
  }
  return { state, events, invalid: true };
}

function hint(state: KlState): KlAction | null {
  const list = klCandidates(state);
  return list[0] ?? null;
}

function outcome(state: KlState): Outcome | null {
  if (!state.won) return null;
  return { result: 'win', score: Math.max(0, 1000 - state.moves), detail: `${state.moves} moves` };
}

const klCardDef = (c: number, up: boolean): CardDef => ({
  id: `c${c}`,
  rank: KL_RANKS[klRank(c)],
  suit: KL_SUITS[klSuit(c)],
  faceUp: up,
});

function view(state: KlState): View {
  const piles: PileView[] = [
    { id: 'stock', slot: 'stock', cards: state.stock.map((c) => klCardDef(c, false)) },
    { id: 'waste', slot: 'waste', cards: state.waste.map((c) => klCardDef(c, true)) },
  ];
  for (let f = 0; f < 4; f += 1) {
    piles.push({ id: `foundation-${f}`, slot: 'foundation', x: f, y: 0, cards: (state.foundations[f] ?? []).map((c) => klCardDef(c, true)) });
  }
  for (let i = 0; i < 7; i += 1) {
    piles.push({ id: `tableau-${i}`, slot: 'tableau', x: i, y: 1, cards: (state.tableau[i] ?? []).map((card) => klCardDef(card.c, card.up)) });
  }
  return { kind: 'cards', piles };
}

export const klondike: GameSpec<KlState, KlAction> = {
  meta: KL_META,
  create,
  reduce,
  view,
  hint,
  outcome,
};

/** Replay a log of actions on a fresh deal (used by the spec's round-trip). */
/**
 * Pointer hit → action. The cards view emits `{ kind: 'card', pile, id }` with
 * piles laid out as stock(0), waste(1), foundations(2..5), tableau(6..12).
 *
 *  - stock: draw (and recycle once the stock is empty);
 *  - waste: tap-to-move to a foundation if the top card fits, else to the first
 *    tableau pile that takes it, else draw/recycle;
 *  - tableau: tap-to-move the movable run to a foundation first, then to the
 *    first legal tableau pile (this is `klCandidates` order, so it agrees with
 *    `hint`);
 *  - foundations and non-card hits are not actions.
 */
export function klHitToAction(
  hit: { kind: string; pile?: number; id?: string },
  state: KlState,
): KlAction | null {
  if (state.won || hit.kind !== 'card' || typeof hit.pile !== 'number') return null;
  if (!Number.isInteger(hit.pile)) return null;
  if (hit.pile === 0) return { kind: 'draw' };
  const cands = klCandidates(state).filter((a) => a.kind === 'move');
  if (hit.pile === 1) {
    const fromWaste = cands.filter((a) => a.from?.zone === 'waste');
    const toFound = fromWaste.find((a) => a.to?.zone === 'foundation');
    if (toFound) return toFound;
    return fromWaste.find((a) => a.to?.zone === 'tableau') ?? { kind: 'draw' };
  }
  if (hit.pile >= 6 && hit.pile <= 12) {
    const index = hit.pile - 6;
    const fromPile = cands.filter((a) => a.from?.zone === 'tableau' && a.from.index === index);
    const toFound = fromPile.find((a) => a.to?.zone === 'foundation');
    if (toFound) return toFound;
    return fromPile.find((a) => a.to?.zone === 'tableau') ?? null;
  }
  return null;
}

export function klReplay(moves: readonly KlAction[], opts: Partial<CreateOptions> & { seed?: number } = {}): KlState {
  let state = create(opts.seed ?? 0, { mode: opts.mode ?? 'solo', difficulty: opts.difficulty ?? 1 });
  for (const action of moves) {
    const step = reduce(state, action);
    if (step.invalid) break;
    state = step.state;
  }
  return state;
}
