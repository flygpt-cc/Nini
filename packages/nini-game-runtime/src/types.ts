/**
 * Types and hard limits for `nini.game/1`.
 *
 * The design doc (§3.1, §3.2, §3.3, §7.6) is the source of truth for every
 * number in `LIMITS`. They live in one object so validation, docs and tests
 * cannot drift apart.
 */

export const DSL = 'nini.game/1';

/** Names the runtime itself injects — a pack may not declare them (§3.3.1). */
export const RUNTIME_VARS = ['input', 'my_name', 'my_role', 'teammates', 'alive_names'] as const;

export const LIMITS = {
  /** pack total size (canonical JSON, UTF-8 bytes) */
  packBytes: 256 * 1024,
  scenes: 200,
  vars: 40,
  /** flattened ops that may execute in one turn */
  opsPerTurn: 16,
  branchDepth: 3,
  /** generic JSON depth guard (defence in depth, not a DSL number) */
  jsonDepth: 20,
  players: 8,
  seats: 8,
  choices: 6,
  offersPerTurn: 6,
  endings: 12,
  outcomes: 12,
  tags: 6,
  phases: 6,
  bindings: 8,
  bindPathDepth: 4,
  schemaDepth: 8,
  schemaProperties: 20,
  narration: 1200,
  narrateText: 800,
  title: 30,
  tagline: 70,
  objective: 80,
  mood: 200,
  prompt: 4000,
  /** per-substitution cap while rendering `{{var}}` */
  renderedValue: 200,
  /** total rendered length for one `narrate` op */
  renderedNarration: 2000,
} as const;

export type ClassId = 'A' | 'B' | 'C' | 'D' | 'E';
export type VarType = 'int' | 'bool' | 'string' | 'list' | 'seat';
export type ListElementType = 'int' | 'bool' | 'string';
export type Scalar = number | boolean | string;
export type ListValue = Scalar[];
export type GameValue = Scalar | ListValue;

export type PredicateOp =
  | 'eq'
  | 'ne'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'in'
  | 'contains'
  | 'empty'
  | 'starts_with'
  | 'ends_with';

export type TallyAgg = 'sum' | 'max' | 'min' | 'count' | 'any' | 'all' | 'mode';

export type Scope = 'public' | 'host' | `seat:${string}`;

export interface VarDecl {
  type: VarType;
  init: GameValue;
  scope: string;
  min?: number;
  max?: number;
  max_chars?: number;
  of?: ListElementType;
  max_items?: number;
  enum?: string[];
}

export interface Predicate {
  left: string;
  op: PredicateOp;
  right?: Scalar | Scalar[];
  right_var?: string;
}

export type Op =
  | { op: 'set'; var: string; value: Scalar | Scalar[] }
  | { op: 'add'; var: string; by: number }
  | { op: 'sub'; var: string; by: number }
  | { op: 'toggle'; var: string }
  | { op: 'push'; var: string; value: Scalar }
  | { op: 'pop'; var: string; index?: number }
  | { op: 'tally'; var: string; from: string; agg: TallyAgg }
  | { op: 'roll'; var: string; dice: { count: number; sides: number }; modifier?: number }
  | { op: 'goto'; scene: string }
  | { op: 'narrate'; text: string }
  | { op: 'reveal'; from: string; to: string }
  | { op: 'offer'; option: { id: string; label: string; when?: Predicate } }
  | { op: 'end'; outcome: string; reason?: string }
  | { op: 'kill'; var: string }
  | { op: 'branch'; if: Predicate; then?: Op[]; else?: Op[] };

/** Only a whitelisted JSON-Schema subset may appear in `ask.schema`. */
export type AnswerSchema = Record<string, unknown>;

export interface Binding {
  var: string;
  path: string;
  mode?: 'set' | 'push';
}

export interface Ask {
  actor: 'host' | 'judge' | 'seat' | 'all';
  prompt: string;
  schema: AnswerSchema;
  bind?: Binding[];
  then?: Op[];
  on_error?: Op[];
}

export interface Phase {
  id: string;
  actors: string[];
  parallel?: boolean;
  ask: Ask;
  after?: Op[];
}

export interface Choice {
  id: string;
  label: string;
  match?: string[];
  when?: Predicate;
  ops?: Op[];
}

export interface Timeout {
  seconds: number;
  ops?: Op[];
}

export interface Turn {
  kind: 'choice' | 'text' | 'auto' | 'round';
  label?: string;
  placeholder?: string;
  max_chars?: number;
  bind_input?: string;
  handler?: { kind: 'literal' } | { kind: 'ask'; ask: Ask };
  phases?: Phase[];
  /** §3.6 example 2 declares choices inside the turn; §3.2 allows it on the scene. */
  choices?: Choice[];
  then?: Op[];
  next?: string;
}

export interface Scene {
  narration?: string;
  on_enter?: Op[];
  turn?: Turn;
  choices?: Choice[];
  timeout?: Timeout;
  final?: boolean;
}

export interface SeatDecl {
  id: string;
  name?: string;
  role?: string;
  team?: string;
}

export interface Outcome {
  title?: string;
  text?: string;
  tone?: 'win' | 'lose' | 'draw' | 'neutral';
}

export interface Ending {
  id: string;
  when: Predicate;
}

export interface GamePack {
  dsl: typeof DSL;
  id: string;
  version: number;
  class: ClassId;
  title: string;
  tagline?: string;
  objective?: string;
  mood?: string;
  tags?: string[];
  minutes?: number;
  difficulty?: 'easy' | 'normal' | 'hard';
  locale?: 'zh' | 'en';
  requires_model?: boolean;
  estimate?: { turns?: number; chars_per_call?: number };
  model_policy?: {
    calls_cap?: number;
    timeout_s?: number;
    max_retries?: number;
    concurrency?: number;
    on_error?: 'fallback' | 'stop';
  };
  players: { min: number; max: number; seats?: SeatDecl[] };
  vars: Record<string, VarDecl>;
  start: string;
  scenes: Record<string, Scene>;
  endings?: Ending[];
  outcomes?: Record<string, Outcome>;
  save?: { auto_every_turns?: number; max_points?: number };
  replay?: { mode: 'recorded' };
}

export interface SeatState {
  alive: boolean;
}

export interface RngState {
  seed: number;
  counter: number;
}

export interface GameState {
  dsl: typeof DSL;
  packId: string;
  packVersion: number;
  packHash: string;
  scene: string;
  /** number of turns already consumed (0 before the first step) */
  turn: number;
  vars: Record<string, GameValue>;
  seats: Record<string, SeatState>;
  rng: RngState;
  /** offers belonging to the *pending* turn; cleared when that turn is consumed */
  offers: ChoiceView[];
  ended: boolean;
  outcome: string | null;
  reason: string | null;
}

export interface ChoiceView {
  id: string;
  label: string;
  when?: Predicate;
}

export type Viewer =
  { kind: 'public' } | { kind: 'host' } | { kind: 'judge' } | { kind: 'seat'; id: string };

export interface SeatView {
  id: string;
  name?: string;
  role?: string;
  team?: string;
  alive: boolean;
}

export interface PhaseView {
  id: string;
  actors: string[];
  parallel: boolean;
}

export type TurnRequest =
  | { kind: 'choice'; label?: string; choices: ChoiceView[] }
  | { kind: 'text'; label?: string; placeholder?: string; max_chars: number }
  | { kind: 'auto'; label?: string }
  | { kind: 'round'; label?: string; phases: PhaseView[]; alive: string[] };

export type AskOutcome = { ok: true; data: unknown } | { ok: false; error?: string };

export type StepInput =
  | { kind: 'choice'; id: string }
  | { kind: 'text'; text: string; answer?: AskOutcome }
  | { kind: 'auto'; answer?: AskOutcome }
  | { kind: 'round'; answers?: Record<string, AskOutcome> }
  | { kind: 'timeout' };

export type GameEvent =
  | { type: 'op'; op: string }
  | { type: 'goto'; from: string; to: string }
  | { type: 'roll'; var: string; dice: number[]; modifier: number; value: number }
  | { type: 'clamp'; var: string; fromValue: number; toValue: number; bound: 'min' | 'max' }
  | { type: 'kill'; var: string; seat: string }
  | { type: 'reveal'; from: string; to: string }
  | { type: 'offer'; id: string }
  | { type: 'bind'; var: string; mode: 'set' | 'push' }
  | { type: 'end'; outcome: string; reason: string | null }
  | { type: 'ending'; id: string }
  | { type: 'warn'; code: string; message: string };

export interface GameView {
  dsl: typeof DSL;
  packId: string;
  packVersion: number;
  title: string;
  tagline?: string;
  objective?: string;
  scene: string;
  turn: number;
  viewer: Viewer;
  vars: Record<string, GameValue>;
  seats: SeatView[];
  alive: Record<string, number>;
  choices: ChoiceView[];
  turnKind: Turn['kind'] | null;
  ended: boolean;
  outcome: string | null;
}

export interface StepResult {
  ok: boolean;
  error: { code: string; message: string } | null;
  state: GameState;
  narration: string[];
  events: GameEvent[];
  finished: boolean;
  outcome: string | null;
  reason: string | null;
  pending: TurnRequest | null;
  view: GameView;
}

export interface StartResult {
  state: GameState;
  narration: string[];
  events: GameEvent[];
  finished: boolean;
  outcome: string | null;
  reason: string | null;
  pending: TurnRequest | null;
  view: GameView;
}

export interface RunOptions {
  seed?: number;
  seats?: Record<string, boolean>;
  vars?: Record<string, GameValue>;
}

export interface TurnRecord {
  idx: number;
  input: StepInput;
  narration: string[];
  events: GameEvent[];
  stateHash: string;
  prevHash: string;
  hash: string;
}

export interface RunLog {
  dsl: typeof DSL;
  packId: string;
  packVersion: number;
  packHash: string;
  seed: number;
  seats: Record<string, boolean>;
  vars?: Record<string, GameValue>;
  genesisHash: string;
  turns: TurnRecord[];
  finalStateHash: string;
}

export interface VerifyResult {
  ok: boolean;
  brokenAt: number | null;
  reason: string | null;
  finalStateHash?: string;
  state?: GameState;
}

export interface RunLogStart extends StartResult {
  log: RunLog;
}
