/**
 * classic-kernel — pure types for the 100 classic games.
 *
 * No DOM, no network, no `Date.now`, no `Math.random`. Everything here is a
 * plain data type or a pure function: the same (seed, inputs) must always
 * produce byte-identical state (asserted by `scripts/kernel.test.mjs`).
 */

export type Family = 'board' | 'cards' | 'puzzle' | 'arcade' | 'word' | 'casual';
export type Mode = 'solo' | 'hotseat' | 'vs-ai';
export type Difficulty = 1 | 2 | 3;

export interface GameMeta {
  /** Stable id, e.g. `gomoku`. Never reused across versions. */
  id: string;
  /** URL slug used by `/game/<slug>.html` and `?game=<id>`; unique. */
  slug: string;
  titleZh: string;
  /** English display name — must avoid trademarked names (Tetris, Pac-Man, UNO…). */
  titleEn: string;
  family: Family;
  tags: string[];
  players: 1 | 2;
  modes: Mode[];
  /** Typical single-game duration in minutes. */
  durationMin: number;
  /** How hard it is to *learn* (not the AI level). */
  difficulty: Difficulty;
  /** Icon key drawn by the renderer; never a remote URL. */
  icon: string;
  /** Rules version. A save with a different version is stale and dropped. */
  version: number;
}

export interface CreateOptions {
  mode: Mode;
  difficulty: Difficulty;
}

export interface ReduceContext {
  /** Monotonic tick number for real-time games (undefined for turn-based). */
  tick?: number;
}

/** Every game action is a tagged object; `tick` is the real-time clock action. */
export interface Action {
  kind: string;
  [key: string]: unknown;
}

export interface TickAction extends Action {
  kind: 'tick';
  tick: number;
}

export interface GameEvent {
  kind: string;
  [key: string]: unknown;
}

export interface Outcome {
  result: 'win' | 'lose' | 'draw';
  /** 0 when the game has no score; must be a finite integer for hashing. */
  score?: number;
  detail?: string;
}

export interface StepResult<S> {
  state: S;
  events: GameEvent[];
  /** `true` when the action was illegal; the state must be unchanged. */
  invalid?: boolean;
}

// --------------------------------------------------------------------- views

export interface GridCell {
  text?: string;
  /** Palette key (theme colour), never a raw CSS colour from a remote source. */
  color?: string;
  hidden?: boolean;
  selected?: boolean;
  flagged?: boolean;
  /** Free-form state tag the game can interpret (e.g. `mine`, `wall`). */
  state?: string;
}

export interface GridView {
  kind: 'grid';
  cols: number;
  rows: number;
  cells: GridCell[];
  cursor?: { x: number; y: number };
  /** Optional per-cell emphasis, e.g. a wrong guess. */
  highlight?: number[];
}

export interface BoardPiece {
  x: number;
  y: number;
  color: string;
  text?: string;
}

export interface BoardView {
  kind: 'board';
  cols: number;
  rows: number;
  pieces: BoardPiece[];
  /** Legal-move hints or last-move markers. */
  highlights?: Array<{ x: number; y: number }>;
  lastMove?: { x: number; y: number } | null;
}

export interface CardDef {
  id: string;
  rank?: string;
  suit?: string;
  faceUp?: boolean;
  selected?: boolean;
}

export interface PileView {
  id: string;
  cards: CardDef[];
  /** Where the pile sits on the table. */
  slot: 'stock' | 'waste' | 'hand' | 'tableau' | 'foundation' | 'discard';
  x?: number;
  y?: number;
}

export interface CardsView {
  kind: 'cards';
  piles: PileView[];
}

export interface Sprite {
  id: string;
  shape: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color?: string;
  text?: string;
  rotation?: number;
}

export interface FreeView {
  kind: 'free';
  width: number;
  height: number;
  sprites: Sprite[];
}

export interface TextView {
  kind: 'text';
  lines: Array<{ text: string; state?: string }>;
  /** Which on-screen keyboard the HUD should show (touch devices have none). */
  keyboard?: 'letters' | 'digits' | 'none';
  cursor?: number;
}

export type View = GridView | BoardView | CardsView | FreeView | TextView;

// --------------------------------------------------------------------- specs

/**
 * A classic game: data + pure functions. `S` must be JSON-serialisable so that
 * saving, undo, replay and daily challenges all work with zero extra machinery.
 */
export interface GameSpec<S, A extends Action = Action> {
  meta: GameMeta;
  create(seed: number, opts: CreateOptions): S;
  reduce(state: S, action: A, ctx: ReduceContext): StepResult<S>;
  view(state: S): View;
  /** Optional AI move — returns null when the player is to move or none exists. */
  ai?(state: S, level: Difficulty, seed: number): A | null;
  hint?(state: S): A | null;
  /** Optional: outcome may also be encoded in `view`, but this is canonical. */
  outcome?(state: S): Outcome | null;
}

/** A `GameSpec` after a JSON round-trip keeps its behaviour — asserted per game. */
export type AnyGameSpec = GameSpec<unknown, Action>;
