/**
 * classic-session — the one-game lifecycle, as pure computation.
 *
 * `start / resume / act / tick / pause / undo / finish`. It never touches a
 * store and never imports `classic-storage` (asserted by
 * `scripts/session.test.mjs`): the shell reads `SaveEnvelope` / `FinishResult`
 * out of it and is the one writer.
 */
import { finishKey, hashState, jsonClone } from './kernel/hash.ts';
import { INITIAL_TICKER, advanceTicker } from './kernel/ticker.ts';
import type { Ticker } from './kernel/ticker.ts';
import type {
  Action,
  Difficulty,
  GameEvent,
  GameSpec,
  Mode,
  Outcome,
  StepResult,
  View,
} from './kernel/types.ts';
import type { FinishResult, Progress, SaveEnvelope, StatsDelta } from './ports/types.ts';

/** How many undo snapshots a session keeps (older ones are dropped). */
export const MAX_UNDO = 20;

export interface Session<S> {
  gameId: string;
  /** `GameMeta.version` at start time. */
  version: number;
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  state: S;
  /** Counted actions applied so far (ticks excluded) — part of the finish key. */
  moveCount: number;
  startedAt: number;
  paused: boolean;
  finished: boolean;
  ticker: Ticker;
  /** Undo snapshots, oldest first (bounded by MAX_UNDO). */
  undo: S[];
  /** `hashState(state)` — cheap replay/snapshot check. */
  hash: string;
}

export interface StartOptions {
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  now: number;
}

function withHash<S>(session: Session<S>, state: S): Session<S> {
  return { ...session, state, hash: hashState(state) };
}

export function startSession<S, A extends Action>(spec: GameSpec<S, A>, opts: StartOptions): Session<S> {
  const state = spec.create(opts.seed, { mode: opts.mode, difficulty: opts.difficulty });
  const session: Session<S> = {
    gameId: spec.meta.id,
    version: spec.meta.version,
    seed: opts.seed,
    mode: opts.mode,
    difficulty: opts.difficulty,
    state,
    moveCount: 0,
    startedAt: opts.now,
    paused: false,
    finished: spec.outcome?.(state) != null,
    ticker: INITIAL_TICKER,
    undo: [],
    hash: hashState(state),
  };
  return session;
}

export interface ActResult<S> {
  session: Session<S>;
  events: GameEvent[];
  invalid: boolean;
}

/**
 * Apply one player action. Illegal actions (`invalid: true`) leave the session
 * untouched, and actions after the game finished are ignored.
 */
export function actSession<S, A extends Action>(
  spec: GameSpec<S, A>,
  session: Session<S>,
  action: A,
  ctx: { tick?: number } = {},
): ActResult<S> {
  if (session.finished) return { session, events: [], invalid: true };
  const step: StepResult<S> = spec.reduce(session.state, action, ctx);
  if (step.invalid) return { session, events: step.events ?? [], invalid: true };
  const undo = [...session.undo, session.state].slice(-MAX_UNDO);
  const next = withHash(
    {
      ...session,
      moveCount: session.moveCount + 1,
      undo,
      finished: spec.outcome?.(step.state) != null,
    },
    step.state,
  );
  return { session: next, events: step.events ?? [], invalid: false };
}

export interface TickResult<S> {
  session: Session<S>;
  /** Tick numbers emitted by this call, in order. */
  ticks: number[];
  events: GameEvent[];
}

/**
 * Advance a real-time game by `deltaMs`: the fixed-step ticker emits whole
 * `stepMs` ticks, each applied as `{kind: 'tick', tick}`. A paused or finished
 * session ignores time entirely.
 */
export function tickSession<S, A extends Action>(
  spec: GameSpec<S, A>,
  session: Session<S>,
  deltaMs: number,
  stepMs: number,
): TickResult<S> {
  if (session.paused || session.finished) return { session, ticks: [], events: [] };
  const advanced = advanceTicker(session.ticker, deltaMs, stepMs);
  if (advanced.ticks.length === 0) {
    return { session: { ...session, ticker: advanced.ticker }, ticks: [], events: [] };
  }
  let current: Session<S> = { ...session, ticker: advanced.ticker };
  const events: GameEvent[] = [];
  for (const tick of advanced.ticks) {
    if (current.finished) break;
    const step = spec.reduce(current.state, { kind: 'tick', tick } as unknown as A, { tick });
    if (step.invalid) continue;
    current = withHash(
      { ...current, finished: spec.outcome?.(step.state) != null },
      step.state,
    );
    events.push(...(step.events ?? []));
  }
  return { session: current, ticks: advanced.ticks, events };
}

export function pauseSession<S>(session: Session<S>): Session<S> {
  return session.paused || session.finished ? session : { ...session, paused: true };
}

export function resumeSession<S>(session: Session<S>): Session<S> {
  return session.paused && !session.finished ? { ...session, paused: false } : session;
}

/** Undo the last counted action (no-op when the stack is empty or finished). */
export function undoSession<S>(session: Session<S>): Session<S> {
  if (session.finished || session.undo.length === 0) return session;
  const undo = session.undo.slice(0, -1);
  const state = session.undo[session.undo.length - 1];
  return withHash({ ...session, undo, moveCount: Math.max(0, session.moveCount - 1) }, state);
}

export function sessionView<S, A extends Action>(spec: GameSpec<S, A>, session: Session<S>): View {
  return spec.view(session.state);
}

export function sessionOutcome<S, A extends Action>(
  spec: GameSpec<S, A>,
  session: Session<S>,
): Outcome | null {
  return spec.outcome ? spec.outcome(session.state) : null;
}

/** Hint for the player (undefined when the game has no hint strategy). */
export function sessionHint<S, A extends Action>(spec: GameSpec<S, A>, session: Session<S>): A | null {
  if (session.finished || !spec.hint) return null;
  return spec.hint(session.state);
}

/** The AI's move in a `vs-ai` session (null in every other mode). */
export function sessionAiMove<S, A extends Action>(
  spec: GameSpec<S, A>,
  session: Session<S>,
  seed = 1,
): A | null {
  if (session.mode !== 'vs-ai' || session.finished || !spec.ai) return null;
  return spec.ai(session.state, session.difficulty, seed);
}

export interface FinishOptions {
  /** Wall clock for `finishedAt` (display/storage only — never hashed into state). */
  now: number;
  /** Local date `YYYY-MM-DD` used for the daily challenge bookkeeping. */
  today?: string;
  /** Read-only progress snapshot used to decide which achievements are new. */
  progress?: Progress;
  /** The 3 game ids of today's daily challenge, when one is active. */
  dailyGames?: readonly string[];
  /** Force a clear for games that clear without `outcome.result === 'win'`. */
  cleared?: boolean;
}

export interface FinishOutcome<S> {
  session: Session<S>;
  /** `null` while the game is still running (or the game has no outcome). */
  result: FinishResult | null;
}


/**
 * End the game: build the `FinishResult` (with its idempotency key and the
 * `StatsDelta` of new achievements / daily progress). Pure — the shell hands
 * the result to `commitFinish`, which is where dedupe actually happens.
 */
export function finishSession<S, A extends Action>(
  spec: GameSpec<S, A>,
  session: Session<S>,
  opts: FinishOptions,
): FinishOutcome<S> {
  const outcome = sessionOutcome(spec, session);
  if (!outcome || !session.finished) return { session, result: null };
  const cleared = opts.cleared === true || outcome.result === 'win';
  const stats: StatsDelta = { cleared, achievements: [], dailyDate: opts.today };
  const prev = opts.progress;
  const games = prev?.games ?? {};
  const owned = new Set(prev?.achievements ?? []);
  const achievements = stats.achievements as string[];
  const award = (id: string): void => {
    if (owned.has(id) || achievements.includes(id)) return;
    achievements.push(id);
  };
  const priorPlays = Object.values(games).reduce((n, r) => n + (r?.plays ?? 0), 0);
  const priorGames = Object.keys(games).filter((id) => (games[id]?.plays ?? 0) > 0);
  const priorCleared = games[session.gameId]?.cleared === true;
  if (priorPlays === 0) award('first-play');
  if (cleared && !priorCleared) award('first-clear');
  if (priorPlays < 10 && priorPlays + 1 >= 10) award('ten-plays');
  const distinct = new Set([...priorGames, session.gameId]);
  if (priorGames.length < 5 && distinct.size >= 5) award('five-games');
  if (opts.dailyGames && opts.dailyGames.length > 0 && opts.today) {
    const sameDay = prev && prev.daily.date === opts.today ? prev.daily.completed : [];
    const done = new Set([...sameDay, session.gameId]);
    if (opts.dailyGames.every((id) => done.has(id))) award('daily-three');
  }
  const result: FinishResult = {
    gameId: session.gameId,
    outcome,
    moveCount: session.moveCount,
    seed: session.seed,
    mode: session.mode,
    difficulty: session.difficulty,
    idempotencyKey: finishKey({
      gameId: session.gameId,
      seed: session.seed,
      moveCount: session.moveCount,
      outcome: outcome.result,
    }),
    finishedAt: opts.now,
    stats,
  };
  return { session, result };
}

/** Serialise the session as a `SaveEnvelope` (the shell commits it under `KEYS.save`). */
export function saveSession<S>(session: Session<S>, now: number): SaveEnvelope {
  return {
    gameId: session.gameId,
    version: session.version,
    seed: session.seed,
    mode: session.mode,
    difficulty: session.difficulty,
    state: jsonClone(session.state),
    moveCount: session.moveCount,
    ticker: { ...session.ticker },
    savedAt: now,
  };
}

/**
 * Rebuild a session from a save. Returns `null` when the envelope belongs to
 * another game, a stale rules version, or a game that already finished — the
 * shell then drops the save instead of resuming a corrupt state.
 */
export function restoreSession<S, A extends Action>(
  spec: GameSpec<S, A>,
  envelope: SaveEnvelope,
  now: number,
): Session<S> | null {
  if (!envelope || envelope.gameId !== spec.meta.id) return null;
  if (envelope.version !== spec.meta.version) return null;
  if (envelope.mode !== 'solo' && envelope.mode !== 'hotseat' && envelope.mode !== 'vs-ai') return null;
  if (envelope.difficulty !== 1 && envelope.difficulty !== 2 && envelope.difficulty !== 3) return null;
  if (!Number.isInteger(envelope.seed) || !Number.isInteger(envelope.moveCount) || envelope.moveCount < 0) {
    return null;
  }
  const state = jsonClone(envelope.state) as S;
  if (state === null || state === undefined) return null;
  const ticker = envelope.ticker
    ? { accMs: Math.max(0, Math.floor(envelope.ticker.accMs)) || 0, tick: Math.max(0, Math.floor(envelope.ticker.tick)) || 0 }
    : { ...INITIAL_TICKER };
  const session: Session<S> = {
    gameId: spec.meta.id,
    version: spec.meta.version,
    seed: envelope.seed,
    mode: envelope.mode,
    difficulty: envelope.difficulty,
    state,
    moveCount: envelope.moveCount,
    startedAt: envelope.savedAt || now,
    paused: false,
    finished: spec.outcome?.(state) != null,
    ticker,
    undo: [],
    hash: hashState(state),
  };
  return session.finished ? null : session;
}
