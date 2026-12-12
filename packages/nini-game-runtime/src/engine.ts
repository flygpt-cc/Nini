/**
 * The engine: `startRun` / `step` / `snapshotState` / `restoreState`.
 *
 * Purity contract:
 *   - `step(pack, state, input, rng?)` never mutates `state` or `pack`, never
 *     reads a clock/global RNG and returns a fresh state;
 *   - the only randomness is `roll`, derived from `(seed, turn, counter)` with
 *     the counter kept in the returned state;
 *   - model calls happen *outside* the engine: the caller passes the already
 *     received answer inside `input` (see README "AgentPort 契约").
 *
 * Turn order is fixed by §3.3.1: `on_enter -> narration -> turn -> turn.then ->
 * endings`. A `goto` (max one per turn) enters the new scene immediately, so the
 * new scene's `on_enter`/narration run before endings are evaluated.
 */

import { validateAnswer } from './answers';
import { canonicalJson } from './canonical';
import { packHash } from './hash';
import {
  applyBindings,
  createOpContext,
  planBindings,
  renderNarration,
  runOps,
  type OpContext,
} from './ops';
import { evalPredicate } from './predicates';
import {
  DSL,
  LIMITS,
  type Ask,
  type AskOutcome,
  type ChoiceView,
  type GamePack,
  type GameState,
  type GameValue,
  type Phase,
  type PhaseView,
  type RngState,
  type RunOptions,
  type Scene,
  type SeatState,
  type StartResult,
  type StepInput,
  type StepResult,
  type Turn,
  type TurnRequest,
  type VarDecl,
  type Choice,
} from './types';
import { assertValidPack } from './validate';
import { projectView, visibleChoices } from './view';

function takeChars(text: string, limit: number): string {
  const chars = [...text];
  return chars.length <= limit ? text : chars.slice(0, limit).join('');
}

function cloneValue(value: GameValue): GameValue {
  return Array.isArray(value) ? value.slice() : value;
}

export function createState(pack: GamePack, options: RunOptions = {}): GameState {
  if (options.seed !== undefined && !Number.isInteger(options.seed)) {
    throw new Error('seed must be an integer');
  }
  const vars: Record<string, GameValue> = {};
  for (const name of Object.keys(pack.vars)) {
    vars[name] = cloneValue(pack.vars[name].init);
  }
  if (options.vars) {
    for (const name of Object.keys(options.vars)) {
      if (Object.prototype.hasOwnProperty.call(pack.vars, name)) {
        vars[name] = cloneValue(options.vars[name]);
      }
    }
  }
  const seats: Record<string, SeatState> = {};
  for (const seat of pack.players.seats ?? []) {
    seats[seat.id] = { alive: options.seats?.[seat.id] ?? true };
  }
  return {
    dsl: DSL,
    packId: pack.id,
    packVersion: pack.version,
    packHash: packHash(pack),
    scene: pack.start,
    turn: 0,
    vars,
    seats,
    rng: { seed: options.seed ?? 0, counter: 0 },
    offers: [],
    ended: false,
    outcome: null,
    reason: null,
  };
}

function cloneState(state: GameState): GameState {
  const vars: Record<string, GameValue> = {};
  for (const name of Object.keys(state.vars)) vars[name] = cloneValue(state.vars[name]);
  const seats: Record<string, SeatState> = {};
  for (const name of Object.keys(state.seats)) seats[name] = { alive: state.seats[name].alive };
  return {
    ...state,
    vars,
    seats,
    rng: { seed: state.rng.seed, counter: state.rng.counter },
    offers: state.offers.map((offer) => ({ ...offer })),
  };
}

function warn(ctx: OpContext, code: string, message: string): void {
  ctx.events.push({ type: 'warn', code, message });
}

function followGotos(ctx: OpContext): void {
  let guard = 0;
  while (ctx.gotoTarget && !ctx.ended) {
    const target = ctx.gotoTarget;
    ctx.gotoTarget = null;
    const from = ctx.state.scene;
    ctx.events.push({ type: 'goto', from, to: target });
    ctx.state.scene = target;
    ctx.state.offers = [];
    const scene = ctx.pack.scenes[target];
    if (!scene) {
      warn(ctx, 'goto-missing', `unknown scene "${target}"`);
      ctx.ended = true;
      ctx.state.ended = true;
      ctx.state.reason = 'unknown-scene';
      return;
    }
    if (scene.on_enter) runOps(scene.on_enter, ctx);
    if (ctx.ended) return;
    if (scene.narration) ctx.narration.push(renderNarration(ctx, scene.narration));
    guard += 1;
    if (guard > 4) {
      warn(ctx, 'goto-depth', 'scene chain did not settle');
      ctx.ended = true;
      ctx.state.ended = true;
      ctx.state.reason = 'goto-depth';
      return;
    }
  }
}

function enterScene(ctx: OpContext, sceneId: string): void {
  ctx.state.scene = sceneId;
  ctx.state.offers = [];
  const scene = ctx.pack.scenes[sceneId];
  if (!scene) {
    warn(ctx, 'scene-missing', `unknown scene "${sceneId}"`);
    ctx.ended = true;
    ctx.state.ended = true;
    ctx.state.reason = 'unknown-scene';
    return;
  }
  if (scene.on_enter) runOps(scene.on_enter, ctx);
  if (ctx.ended) return;
  if (ctx.gotoTarget) {
    followGotos(ctx);
    return;
  }
  if (scene.narration) ctx.narration.push(renderNarration(ctx, scene.narration));
}

function evaluateEndings(ctx: OpContext): void {
  for (const ending of ctx.pack.endings ?? []) {
    if (!evalPredicate(ending.when, ctx)) continue;
    ctx.ended = true;
    ctx.state.ended = true;
    ctx.outcome = ending.id;
    ctx.state.outcome = ending.id;
    ctx.events.push({ type: 'ending', id: ending.id });
    return;
  }
}

function pendingFor(
  pack: GamePack,
  state: GameState,
): { pending: TurnRequest | null; reason: string | null } {
  const scene = pack.scenes[state.scene];
  if (!scene) return { pending: null, reason: 'unknown-scene' };
  if (scene.final) return { pending: null, reason: 'final-scene' };
  const turn = scene.turn;
  if (!turn) return { pending: null, reason: 'no-turn' };

  if (turn.kind === 'choice') {
    const choices = visibleChoices(pack, state);
    if (choices.length === 0) return { pending: null, reason: 'no-choices' };
    return { pending: { kind: 'choice', label: turn.label, choices }, reason: null };
  }
  if (turn.kind === 'text') {
    return {
      pending: {
        kind: 'text',
        label: turn.label,
        placeholder: turn.placeholder,
        max_chars: turn.max_chars ?? 500,
      },
      reason: null,
    };
  }
  if (turn.kind === 'auto') return { pending: { kind: 'auto', label: turn.label }, reason: null };

  const phases: PhaseView[] = [];
  const alive = Object.keys(state.seats).filter((id) => state.seats[id].alive);
  for (const phase of turn.phases ?? []) {
    const actors = phase.actors.filter((id) => state.seats[id]?.alive);
    if (actors.length === 0) continue;
    phases.push({ id: phase.id, actors, parallel: phase.parallel ?? false });
  }
  if (phases.length === 0) return { pending: null, reason: 'no-actors' };
  return { pending: { kind: 'round', label: turn.label, phases, alive }, reason: null };
}

function publicView(pack: GamePack, state: GameState) {
  return projectView(pack, state, { kind: 'public' });
}

function failure(pack: GamePack, state: GameState, code: string, message: string): StepResult {
  const pending = state.ended ? null : pendingFor(pack, state);
  return {
    ok: false,
    error: { code, message },
    state,
    narration: [],
    events: [],
    finished: state.ended,
    outcome: state.outcome,
    reason: state.reason,
    pending: pending ? pending.pending : null,
    view: publicView(pack, state),
  };
}

function handleAsk(ctx: OpContext, ask: Ask, answer: AskOutcome | undefined): void {
  if (!answer || answer.ok !== true) {
    ctx.events.push({ type: 'warn', code: 'ask-failed', message: 'no usable answer' });
    if (ask.on_error) runOps(ask.on_error, ctx);
    return;
  }
  const validated = validateAnswer(ask.schema, answer.data);
  if (!validated.ok) {
    ctx.events.push({ type: 'warn', code: 'ask-failed', message: validated.error });
    if (ask.on_error) runOps(ask.on_error, ctx);
    return;
  }
  const planned = planBindings(ctx.pack, ctx.state, ask, validated.value);
  if (!planned.ok) {
    ctx.events.push({ type: 'warn', code: 'bind-failed', message: planned.error });
    if (ask.on_error) runOps(ask.on_error, ctx);
    return;
  }
  applyBindings(ctx, planned.plans);
  if (ask.then) runOps(ask.then, ctx);
}

function handleRound(ctx: OpContext, turn: Turn, answers: Record<string, AskOutcome>): void {
  for (const phase of turn.phases ?? []) {
    if (ctx.ended) return;
    const actors = phase.actors.filter((id) => ctx.state.seats[id]?.alive);
    if (actors.length === 0) continue;
    if (phase.ask.actor === 'host' || phase.ask.actor === 'judge') {
      handleAsk(ctx, phase.ask, answers[phase.ask.actor]);
    } else {
      for (const actor of actors) {
        if (ctx.ended) return;
        ctx.actor = actor;
        handleAsk(ctx, phase.ask, answers[actor]);
      }
      ctx.actor = null;
    }
    if (ctx.ended) return;
    if (phase.after) runOps(phase.after, ctx);
  }
}

export function startRun(input: unknown, options: RunOptions = {}): StartResult {
  const pack = assertValidPack(input);
  const state = createState(pack, options);
  const ctx = createOpContext(pack, state, 0);
  enterScene(ctx, pack.start);

  let pending: TurnRequest | null = null;
  let pendingReason: string | null = null;
  if (!ctx.ended) {
    const next = pendingFor(pack, state);
    pending = next.pending;
    pendingReason = next.reason;
  }
  if (!state.ended && pending === null) {
    state.ended = true;
    state.reason = pendingReason;
  }
  return {
    state,
    narration: ctx.narration,
    events: ctx.events,
    finished: state.ended,
    outcome: state.outcome,
    reason: state.reason,
    pending,
    view: publicView(pack, state),
  };
}

export function step(
  pack: GamePack,
  state: GameState,
  input: StepInput,
  rng?: RngState,
): StepResult {
  if (state.ended) return failure(pack, state, 'run-ended', 'this run has already finished');
  const scene = pack.scenes[state.scene];
  if (!scene) return failure(pack, state, 'unknown-scene', `unknown scene "${state.scene}"`);
  const turn = scene.turn;
  if (!turn) return failure(pack, state, 'no-turn', 'the current scene has no turn');
  if (!input || typeof input !== 'object' || typeof input.kind !== 'string') {
    return failure(pack, state, 'input-kind', 'input must be {kind: ...}');
  }

  let choiceOps: Choice['ops'];
  if (input.kind === 'choice') {
    const visible = visibleChoices(pack, state);
    if (!visible.some((choice) => choice.id === input.id)) {
      return failure(pack, state, 'unknown-choice', `"${input.id}" is not an available choice`);
    }
    choiceOps = [...(scene.choices ?? []), ...(scene.turn?.choices ?? [])].find(
      (choice) => choice.id === input.id,
    )?.ops;
  } else if (input.kind === 'text') {
    if (turn.kind !== 'text')
      return failure(pack, state, 'input-kind', `scene wants a ${turn.kind} input`);
  } else if (input.kind === 'auto') {
    if (turn.kind !== 'auto')
      return failure(pack, state, 'input-kind', `scene wants a ${turn.kind} input`);
  } else if (input.kind === 'round') {
    if (turn.kind !== 'round')
      return failure(pack, state, 'input-kind', `scene wants a ${turn.kind} input`);
  } else if (input.kind === 'timeout') {
    if (!scene.timeout)
      return failure(pack, state, 'no-timeout', 'this scene has no timeout block');
  } else {
    return failure(
      pack,
      state,
      'input-kind',
      `unknown input kind "${String((input as { kind?: unknown }).kind)}"`,
    );
  }

  const draft = cloneState(state);
  if (rng) draft.rng = { seed: rng.seed, counter: rng.counter };
  draft.offers = [];
  const ctx = createOpContext(pack, draft, state.turn);
  let skipThen = false;

  if (input.kind === 'choice') {
    if (choiceOps) runOps(choiceOps, ctx);
  } else if (input.kind === 'text') {
    const text = takeChars(typeof input.text === 'string' ? input.text : '', turn.max_chars ?? 500);
    ctx.lastInput = text;
    if (turn.bind_input) {
      const decl = pack.vars[turn.bind_input];
      if (decl && decl.type === 'string') {
        draft.vars[turn.bind_input] = takeChars(
          text,
          Math.min(decl.max_chars ?? 500, turn.max_chars ?? 500),
        );
      }
    }
    const visible = new Set(visibleChoices(pack, draft).map((choice) => choice.id));
    const trimmed = text.trim().toLowerCase();
    const matched = [...(scene.choices ?? []), ...(scene.turn?.choices ?? [])].find(
      (choice) =>
        visible.has(choice.id) &&
        (choice.match ?? []).some((entry) => entry.trim().toLowerCase() === trimmed),
    );
    if (matched) runOps(matched.ops ?? [], ctx);
    else if (turn.handler?.kind === 'ask') handleAsk(ctx, turn.handler.ask, input.answer);
  } else if (input.kind === 'auto') {
    if (turn.handler?.kind === 'ask') handleAsk(ctx, turn.handler.ask, input.answer);
  } else if (input.kind === 'round') {
    const answers =
      input.answers && typeof input.answers === 'object' && !Array.isArray(input.answers)
        ? input.answers
        : {};
    handleRound(ctx, turn, answers);
  } else if (input.kind === 'timeout') {
    runOps(scene.timeout?.ops ?? [], ctx);
    skipThen = true;
  }

  if (!ctx.ended && !skipThen && turn.then) runOps(turn.then, ctx);
  if (!ctx.ended && ctx.gotoTarget) {
    followGotos(ctx);
  } else if (!ctx.ended && !skipThen && turn.next !== undefined) {
    ctx.gotoUsed = true;
    ctx.gotoTarget = turn.next;
    followGotos(ctx);
  }
  if (!ctx.ended) evaluateEndings(ctx);

  draft.turn += 1;
  let pending: TurnRequest | null = null;
  let pendingReason: string | null = null;
  if (!ctx.ended) {
    const next = pendingFor(pack, draft);
    pending = next.pending;
    pendingReason = next.reason;
  }
  if (!draft.ended && pending === null) {
    draft.ended = true;
    draft.reason = pendingReason;
  }

  return {
    ok: true,
    error: null,
    state: draft,
    narration: ctx.narration,
    events: ctx.events,
    finished: draft.ended,
    outcome: draft.outcome,
    reason: draft.reason,
    pending,
    view: publicView(pack, draft),
  };
}

/* ------------------------------------------------------------------ */
/* Snapshot / restore                                                  */
/* ------------------------------------------------------------------ */

export function snapshotState(state: GameState): string {
  return canonicalJson(state);
}

function valueFits(decl: VarDecl, value: unknown): string | null {
  if (decl.type === 'int') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return 'expected integer';
    const min = decl.min ?? -1000000;
    const max = decl.max ?? 1000000;
    if (value < min || value > max) return `outside [${min}, ${max}]`;
    return null;
  }
  if (decl.type === 'bool') return typeof value === 'boolean' ? null : 'expected boolean';
  if (decl.type === 'string') {
    if (typeof value !== 'string') return 'expected string';
    if ([...value].length > (decl.max_chars ?? 500)) return 'longer than max_chars';
    if (decl.enum && value !== '' && !decl.enum.includes(value)) return 'not in enum';
    return null;
  }
  if (decl.type === 'seat') {
    if (typeof value !== 'string') return 'expected seat id';
    return null;
  }
  if (!Array.isArray(value)) return 'expected list';
  if (value.length > (decl.max_items ?? 50)) return 'longer than max_items';
  const of = decl.of ?? 'string';
  for (const item of value) {
    if (of === 'int' && !Number.isInteger(item)) return 'non-integer element';
    if (of === 'bool' && typeof item !== 'boolean') return 'non-boolean element';
    if (of === 'string' && typeof item !== 'string') return 'non-string element';
  }
  return null;
}

export function restoreState(packInput: unknown, snapshot: string): GameState {
  const pack = assertValidPack(packInput);
  let raw: unknown;
  try {
    raw = JSON.parse(snapshot);
  } catch {
    throw new Error('snapshot is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error('snapshot must be an object');
  const record = raw as Record<string, unknown>;
  if (record.dsl !== DSL) throw new Error('snapshot has a different dsl');
  if (
    record.packId !== pack.id ||
    record.packVersion !== pack.version ||
    record.packHash !== packHash(pack)
  ) {
    throw new Error('snapshot belongs to a different pack (pack hash mismatch)');
  }
  if (typeof record.scene !== 'string' || !pack.scenes[record.scene]) {
    throw new Error(`snapshot scene "${String(record.scene)}" is not in the pack`);
  }
  if (!Number.isInteger(record.turn) || (record.turn as number) < 0)
    throw new Error('snapshot turn must be a non-negative integer');
  if (!record.rng || typeof record.rng !== 'object') throw new Error('snapshot rng is missing');
  const rng = record.rng as Record<string, unknown>;
  if (!Number.isInteger(rng.seed)) throw new Error('snapshot rng.seed must be an integer');
  if (!Number.isInteger(rng.counter) || (rng.counter as number) < 0)
    throw new Error('snapshot rng.counter must be a non-negative integer');
  if (typeof record.ended !== 'boolean') throw new Error('snapshot ended must be boolean');
  if (record.outcome !== null && typeof record.outcome !== 'string')
    throw new Error('snapshot outcome must be string or null');
  if (record.reason !== null && typeof record.reason !== 'string')
    throw new Error('snapshot reason must be string or null');

  const vars: Record<string, GameValue> = {};
  const rawVars = record.vars;
  if (typeof rawVars !== 'object' || rawVars === null || Array.isArray(rawVars))
    throw new Error('snapshot vars must be an object');
  for (const name of Object.keys(pack.vars)) {
    if (!Object.prototype.hasOwnProperty.call(rawVars, name))
      throw new Error(`snapshot is missing var "${name}"`);
    const value = (rawVars as Record<string, unknown>)[name];
    const problem = valueFits(pack.vars[name], value);
    if (problem) throw new Error(`snapshot var "${name}": ${problem}`);
    vars[name] = cloneValue(value as GameValue);
  }
  const seats: Record<string, SeatState> = {};
  const rawSeats = record.seats;
  if (typeof rawSeats !== 'object' || rawSeats === null || Array.isArray(rawSeats))
    throw new Error('snapshot seats must be an object');
  for (const seat of pack.players.seats ?? []) {
    const entry = (rawSeats as Record<string, unknown>)[seat.id];
    if (entry === undefined) {
      seats[seat.id] = { alive: true };
      continue;
    }
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof (entry as { alive?: unknown }).alive !== 'boolean'
    ) {
      throw new Error(`snapshot seat "${seat.id}" must be {alive: boolean}`);
    }
    seats[seat.id] = { alive: (entry as { alive: boolean }).alive };
  }

  const offers: ChoiceView[] = [];
  if (record.offers !== undefined) {
    if (!Array.isArray(record.offers) || record.offers.length > LIMITS.offersPerTurn) {
      throw new Error('snapshot offers must be an array of at most 6');
    }
    for (const offer of record.offers) {
      if (typeof offer !== 'object' || offer === null)
        throw new Error('snapshot offer must be an object');
      const entry = offer as Record<string, unknown>;
      if (typeof entry.id !== 'string' || typeof entry.label !== 'string') {
        throw new Error('snapshot offer needs id/label strings');
      }
      const view: ChoiceView = { id: entry.id, label: entry.label };
      if (entry.when !== undefined) {
        const when = entry.when as Record<string, unknown>;
        if (
          typeof when !== 'object' ||
          when === null ||
          typeof when.left !== 'string' ||
          typeof when.op !== 'string'
        ) {
          throw new Error('snapshot offer has an invalid `when` predicate');
        }
        view.when = entry.when as ChoiceView['when'];
      }
      offers.push(view);
    }
  }

  return {
    dsl: DSL,
    packId: pack.id,
    packVersion: pack.version,
    packHash: packHash(pack),
    scene: record.scene as string,
    turn: record.turn as number,
    vars,
    seats,
    rng: { seed: rng.seed as number, counter: rng.counter as number },
    offers,
    ended: record.ended as boolean,
    outcome: (record.outcome ?? null) as string | null,
    reason: (record.reason ?? null) as string | null,
  };
}

export type { Phase, Scene };
