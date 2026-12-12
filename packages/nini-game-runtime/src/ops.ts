/**
 * The 15 atoms (§3.3) implemented over a mutable draft + an op context.
 *
 * Design rules enforced here (the pack validator already rejected the static
 * violations, this is the runtime second line):
 *   - a type mismatch is a no-op + `warn` event, never a throw;
 *   - numeric writes clamp to `[min, max]` and emit a `clamp` event;
 *   - list capacity is a no-op + warn, `pop` out of range is a silent no-op;
 *   - `goto` is allowed once per turn (duplicate = warn, no-op);
 *   - `kill` on an empty/dead/unknown seat is a no-op;
 *   - `end` stops the current op list immediately.
 */

import { evalPredicate } from './predicates';
import { rollDice } from './rng';
import { renderTemplate } from './template';
import {
  LIMITS,
  type Ask,
  type Binding,
  type ChoiceView,
  type GameEvent,
  type GamePack,
  type GameState,
  type GameValue,
  type ListElementType,
  type Op,
  type Predicate,
  type Scalar,
  type VarDecl,
} from './types';

export interface OpContext {
  pack: GamePack;
  state: GameState;
  /** 0-based index of the turn being played (used by the dice seed) */
  turn: number;
  narration: string[];
  events: GameEvent[];
  gotoUsed: boolean;
  gotoTarget: string | null;
  ended: boolean;
  outcome: string | null;
  reason: string | null;
  /** seat whose ask is running (for `{{my_name}}` etc.) */
  actor: string | null;
  lastInput: string | null;
  offerCount: number;
}

export function createOpContext(pack: GamePack, state: GameState, turn: number): OpContext {
  return {
    pack,
    state,
    turn,
    narration: [],
    events: [],
    gotoUsed: false,
    gotoTarget: null,
    ended: false,
    outcome: null,
    reason: null,
    actor: null,
    lastInput: null,
    offerCount: 0,
  };
}

function warn(ctx: OpContext, code: string, message: string): void {
  ctx.events.push({ type: 'warn', code, message });
}

function takeChars(text: string, limit: number): string {
  const chars = [...text];
  return chars.length <= limit ? text : chars.slice(0, limit).join('');
}

function seatOf(ctx: OpContext, seatId: string) {
  return (ctx.pack.players.seats ?? []).find((seat) => seat.id === seatId);
}

export function renderNarration(ctx: OpContext, text: string): string {
  const seats = ctx.pack.players.seats ?? [];
  const actor = ctx.actor ? seatOf(ctx, ctx.actor) : undefined;
  const aliveNames = seats
    .filter((seat) => ctx.state.seats[seat.id]?.alive)
    .map((seat) => seat.name ?? seat.id);
  const teammates = actor?.team
    ? seats
        .filter(
          (seat) =>
            seat.team === actor.team && seat.id !== actor.id && ctx.state.seats[seat.id]?.alive,
        )
        .map((seat) => seat.name ?? seat.id)
    : [];
  return renderTemplate(text, ctx.state.vars, {
    input: ctx.lastInput ?? '',
    my_name: actor?.name ?? actor?.id ?? '',
    my_role: actor?.role ?? '',
    teammates,
    alive_names: aliveNames,
  });
}

function clampInt(decl: VarDecl, value: number): { value: number; bound: 'min' | 'max' | null } {
  const min = decl.min ?? -1000000;
  const max = decl.max ?? 1000000;
  if (value < min) return { value: min, bound: 'min' };
  if (value > max) return { value: max, bound: 'max' };
  return { value, bound: null };
}

function writeInt(ctx: OpContext, name: string, value: number): void {
  const decl = ctx.pack.vars[name];
  if (!decl || decl.type !== 'int') {
    warn(ctx, 'type-mismatch', `"${name}" is not an int variable`);
    return;
  }
  const clamped = clampInt(decl, Math.trunc(value));
  ctx.state.vars[name] = clamped.value;
  if (clamped.bound) {
    ctx.events.push({
      type: 'clamp',
      var: name,
      fromValue: value,
      toValue: clamped.value,
      bound: clamped.bound,
    });
  }
}

function writeString(ctx: OpContext, name: string, value: string): void {
  const decl = ctx.pack.vars[name];
  if (!decl) {
    warn(ctx, 'type-mismatch', `"${name}" is not declared`);
    return;
  }
  if (decl.type === 'seat') {
    if (value !== '' && !ctx.pack.players.seats?.some((seat) => seat.id === value)) {
      warn(ctx, 'seat-missing', `"${value}" is not a declared seat`);
      return;
    }
    ctx.state.vars[name] = value;
    return;
  }
  if (decl.type !== 'string') {
    warn(ctx, 'type-mismatch', `"${name}" is not a string variable`);
    return;
  }
  ctx.state.vars[name] = takeChars(value, decl.max_chars ?? 500);
}

function writeValue(ctx: OpContext, name: string, value: GameValue): void {
  const decl = ctx.pack.vars[name];
  if (!decl) {
    warn(ctx, 'type-mismatch', `"${name}" is not declared`);
    return;
  }
  if (decl.type === 'int') {
    if (typeof value === 'number') writeInt(ctx, name, value);
    else warn(ctx, 'type-mismatch', `"${name}" needs an int`);
    return;
  }
  if (decl.type === 'bool') {
    if (typeof value === 'boolean') ctx.state.vars[name] = value;
    else warn(ctx, 'type-mismatch', `"${name}" needs a bool`);
    return;
  }
  if (decl.type === 'string' || decl.type === 'seat') {
    if (typeof value === 'string') writeString(ctx, name, value);
    else warn(ctx, 'type-mismatch', `"${name}" needs a string`);
    return;
  }
  if (!Array.isArray(value)) {
    warn(ctx, 'type-mismatch', `"${name}" needs a list`);
    return;
  }
  ctx.state.vars[name] = value.slice(0, decl.max_items ?? 50);
}

function normalizeElement(decl: VarDecl, value: Scalar): Scalar {
  const of: ListElementType = decl.of ?? 'string';
  if (of === 'string' && typeof value === 'string') return takeChars(value, 200);
  return value;
}

function tallyMode(ctx: OpContext, values: Scalar[], target: VarDecl): Scalar | null {
  const counts = new Map<string, { value: Scalar; count: number }>();
  for (const value of values) {
    const key = `${typeof value}:${String(value)}`;
    const entry = counts.get(key);
    if (entry) entry.count += 1;
    else counts.set(key, { value, count: 1 });
  }
  if (counts.size === 0) return null;
  const seatOrder = new Map<string, number>();
  (ctx.pack.players.seats ?? []).forEach((seat, index) => seatOrder.set(seat.id, index));
  const allSeats =
    values.every((value) => typeof value === 'string' && seatOrder.has(value)) &&
    (target.type === 'seat' || target.type === 'string');

  const ranked = [...counts.values()].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (allSeats) {
      return (seatOrder.get(a.value as string) ?? 0) - (seatOrder.get(b.value as string) ?? 0);
    }
    if (typeof a.value === 'number' && typeof b.value === 'number') return a.value - b.value;
    const sa = String(a.value);
    const sb = String(b.value);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  });
  return ranked[0].value;
}

function executeTally(ctx: OpContext, op: Extract<Op, { op: 'tally' }>): void {
  const target = ctx.pack.vars[op.var];
  const source = ctx.state.vars[op.from];
  if (!target || source === undefined) {
    warn(ctx, 'tally-source', `missing variable for tally(${op.agg})`);
    return;
  }
  if (typeof source === 'boolean') {
    if (op.agg === 'count') writeInt(ctx, op.var, source ? 1 : 0);
    else if (op.agg === 'any' || op.agg === 'all') ctx.state.vars[op.var] = source;
    else warn(ctx, 'tally-source', `tally(${op.agg}) needs a list`);
    return;
  }
  if (!Array.isArray(source)) {
    warn(ctx, 'tally-source', `"${op.from}" is not a list`);
    return;
  }
  if (op.agg === 'count') {
    writeInt(ctx, op.var, source.length);
    return;
  }
  if (op.agg === 'any') {
    ctx.state.vars[op.var] = source.some((value) => value === true);
    return;
  }
  if (op.agg === 'all') {
    ctx.state.vars[op.var] = source.every((value) => value === true);
    return;
  }
  if (op.agg === 'mode') {
    const mode = tallyMode(ctx, source, target);
    if (mode === null) {
      warn(ctx, 'tally-empty', 'mode of an empty list is a no-op');
      return;
    }
    writeValue(ctx, op.var, mode);
    return;
  }

  const numbers = source.filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  );
  if (numbers.length !== source.length) {
    warn(ctx, 'tally-source', `tally(${op.agg}) skipped non-numeric elements`);
    return;
  }
  if (numbers.length === 0) {
    if (op.agg === 'sum') writeInt(ctx, op.var, 0);
    else warn(ctx, 'tally-empty', `${op.agg} of an empty list is a no-op`);
    return;
  }
  if (op.agg === 'sum')
    writeInt(
      ctx,
      op.var,
      numbers.reduce((sum, value) => sum + value, 0),
    );
  else if (op.agg === 'max') writeInt(ctx, op.var, Math.max(...numbers));
  else if (op.agg === 'min') writeInt(ctx, op.var, Math.min(...numbers));
}

function executeOp(ctx: OpContext, op: Op): void {
  switch (op.op) {
    case 'set':
      writeValue(ctx, op.var, Array.isArray(op.value) ? op.value.slice() : op.value);
      return;
    case 'add':
    case 'sub': {
      const current = ctx.state.vars[op.var];
      if (typeof current !== 'number') {
        warn(ctx, 'type-mismatch', `"${op.var}" is not an int variable`);
        return;
      }
      writeInt(ctx, op.var, op.op === 'add' ? current + op.by : current - op.by);
      return;
    }
    case 'toggle': {
      const current = ctx.state.vars[op.var];
      if (typeof current !== 'boolean') {
        warn(ctx, 'type-mismatch', `"${op.var}" is not a bool variable`);
        return;
      }
      ctx.state.vars[op.var] = !current;
      return;
    }
    case 'push': {
      const decl = ctx.pack.vars[op.var];
      const current = ctx.state.vars[op.var];
      if (!decl || decl.type !== 'list' || !Array.isArray(current)) {
        warn(ctx, 'type-mismatch', `"${op.var}" is not a list`);
        return;
      }
      if (current.length >= (decl.max_items ?? 50)) {
        warn(ctx, 'list-full', `"${op.var}" already has ${current.length} items`);
        return;
      }
      current.push(normalizeElement(decl, op.value));
      return;
    }
    case 'pop': {
      const current = ctx.state.vars[op.var];
      if (!Array.isArray(current)) {
        warn(ctx, 'type-mismatch', `"${op.var}" is not a list`);
        return;
      }
      if (current.length === 0) return;
      const index =
        op.index === undefined
          ? current.length - 1
          : op.index < 0
            ? current.length + op.index
            : op.index;
      if (index < 0 || index >= current.length) {
        warn(ctx, 'list-index', `pop index ${String(op.index)} is out of range`);
        return;
      }
      current.splice(index, 1);
      return;
    }
    case 'tally':
      executeTally(ctx, op);
      return;
    case 'roll': {
      const roll = rollDice(
        ctx.state.rng.seed,
        ctx.turn,
        ctx.state.rng.counter,
        op.dice.count,
        op.dice.sides,
      );
      ctx.state.rng = { seed: ctx.state.rng.seed, counter: roll.counter };
      const modifier = op.modifier ?? 0;
      writeInt(ctx, op.var, roll.total + modifier);
      ctx.events.push({
        type: 'roll',
        var: op.var,
        dice: roll.dice,
        modifier,
        value: roll.total + modifier,
      });
      return;
    }
    case 'goto': {
      if (ctx.gotoUsed) {
        warn(ctx, 'goto-budget', 'only one goto per turn is allowed');
        return;
      }
      if (!ctx.pack.scenes[op.scene]) {
        warn(ctx, 'goto-missing', `unknown scene "${op.scene}"`);
        return;
      }
      ctx.gotoUsed = true;
      ctx.gotoTarget = op.scene;
      return;
    }
    case 'narrate':
      ctx.narration.push(renderNarration(ctx, op.text));
      return;
    case 'reveal': {
      const source = ctx.state.vars[op.from];
      if (source === undefined) {
        warn(ctx, 'reveal-source', `"${op.from}" is not set`);
        return;
      }
      const copy: GameValue = Array.isArray(source) ? source.slice() : source;
      writeValue(ctx, op.to, copy);
      ctx.events.push({ type: 'reveal', from: op.from, to: op.to });
      return;
    }
    case 'offer': {
      if (
        ctx.offerCount >= LIMITS.offersPerTurn ||
        ctx.state.offers.length >= LIMITS.offersPerTurn
      ) {
        warn(ctx, 'offer-full', `at most ${LIMITS.offersPerTurn} offers per turn`);
        return;
      }
      const view: ChoiceView = { id: op.option.id, label: op.option.label };
      if (op.option.when) view.when = op.option.when;
      ctx.state.offers.push(view);
      ctx.offerCount += 1;
      ctx.events.push({ type: 'offer', id: op.option.id });
      return;
    }
    case 'end': {
      ctx.ended = true;
      ctx.state.ended = true;
      ctx.outcome = op.outcome;
      ctx.state.outcome = op.outcome;
      ctx.reason = op.reason ?? null;
      ctx.state.reason = ctx.reason;
      ctx.events.push({ type: 'end', outcome: op.outcome, reason: op.reason ?? null });
      return;
    }
    case 'kill': {
      const seatId = ctx.state.vars[op.var];
      if (typeof seatId !== 'string' || seatId === '') return;
      const seat = ctx.state.seats[seatId];
      if (!seat) {
        warn(ctx, 'seat-missing', `"${seatId}" is not a seat`);
        return;
      }
      if (!seat.alive) return;
      seat.alive = false;
      ctx.events.push({ type: 'kill', var: op.var, seat: seatId });
      return;
    }
    case 'branch': {
      const branch: Predicate = op.if;
      const arm = evalPredicate(branch, ctx) ? op.then : op.else;
      if (arm) runOps(arm, ctx);
      return;
    }
  }
}

export function runOps(ops: Op[], ctx: OpContext): void {
  for (const op of ops) {
    if (ctx.ended) return;
    executeOp(ctx, op);
  }
}

/* ------------------------------------------------------------------ */
/* Model answers -> declared variables                                  */
/* ------------------------------------------------------------------ */

export interface BindingPlan {
  var: string;
  mode: 'set' | 'push';
  value: GameValue;
}

export type BindingResult = { ok: true; plans: BindingPlan[] } | { ok: false; error: string };

function readPath(data: unknown, path: string): unknown {
  let current: unknown = data;
  for (const segment of path.split('.')) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function coerceForVar(
  pack: GamePack,
  state: GameState,
  decl: VarDecl,
  raw: unknown,
): { value: GameValue } | string {
  if (decl.type === 'int') {
    if (typeof raw !== 'number' || !Number.isInteger(raw)) return 'expected an integer';
    const clamped = clampInt(decl, raw);
    return { value: clamped.value };
  }
  if (decl.type === 'bool') {
    if (typeof raw !== 'boolean') return 'expected a boolean';
    return { value: raw };
  }
  if (decl.type === 'string') {
    if (typeof raw !== 'string') return 'expected a string';
    if (decl.enum && raw !== '' && !decl.enum.includes(raw))
      return `"${raw}" is not one of ${decl.enum.join(', ')}`;
    return { value: takeChars(raw, decl.max_chars ?? 500) };
  }
  if (decl.type === 'seat') {
    if (typeof raw !== 'string' || raw === '') return 'expected a seat id';
    if (!pack.players.seats?.some((seat) => seat.id === raw))
      return `"${raw}" is not a declared seat`;
    if (!state.seats[raw]?.alive) return `seat "${raw}" is not alive`;
    return { value: raw };
  }
  if (!Array.isArray(raw)) return 'expected an array';
  const of = decl.of ?? 'string';
  if (raw.length > (decl.max_items ?? 50)) return 'array is longer than max_items';
  for (const item of raw) {
    if (of === 'int' && !Number.isInteger(item)) return 'expected integer elements';
    if (of === 'bool' && typeof item !== 'boolean') return 'expected boolean elements';
    if (of === 'string' && typeof item !== 'string') return 'expected string elements';
  }
  return { value: raw.slice() as GameValue };
}

function coerceElement(
  decl: VarDecl,
  raw: unknown,
): { ok: true; value: Scalar } | { ok: false; error: string } {
  const of = decl.of ?? 'string';
  if (of === 'int') {
    if (typeof raw !== 'number' || !Number.isInteger(raw))
      return { ok: false, error: 'expected an integer' };
    return { ok: true, value: raw };
  }
  if (of === 'bool') {
    if (typeof raw !== 'boolean') return { ok: false, error: 'expected a boolean' };
    return { ok: true, value: raw };
  }
  if (typeof raw !== 'string') return { ok: false, error: 'expected a string' };
  return { ok: true, value: takeChars(raw, 200) };
}

export function planBindings(
  pack: GamePack,
  state: GameState,
  ask: Ask,
  data: unknown,
): BindingResult {
  const plans: BindingPlan[] = [];
  for (const binding of ask.bind ?? []) {
    const decl = pack.vars[binding.var];
    if (!decl) return { ok: false, error: `undeclared variable "${binding.var}"` };
    const raw = readPath(data, binding.path);
    if (raw === undefined) return { ok: false, error: `answer has no "${binding.path}"` };
    if ((binding.mode ?? 'set') === 'push') {
      if (decl.type !== 'list') return { ok: false, error: `"${binding.var}" is not a list` };
      const element = coerceElement(decl, raw);
      if (!element.ok) return { ok: false, error: `${binding.var}: ${element.error}` };
      plans.push({ var: binding.var, mode: 'push', value: element.value });
      continue;
    }
    const coerced = coerceForVar(pack, state, decl, raw);
    if (typeof coerced === 'string') return { ok: false, error: `${binding.var}: ${coerced}` };
    plans.push({ var: binding.var, mode: 'set', value: coerced.value });
  }
  return { ok: true, plans };
}

export function applyBindings(ctx: OpContext, plans: BindingPlan[]): void {
  for (const plan of plans) {
    const decl = ctx.pack.vars[plan.var];
    if (!decl) continue;
    if (plan.mode === 'push') {
      const current = ctx.state.vars[plan.var];
      if (!Array.isArray(current)) {
        warn(ctx, 'type-mismatch', `"${plan.var}" is not a list`);
        continue;
      }
      if (current.length >= (decl.max_items ?? 50)) {
        warn(ctx, 'list-full', `"${plan.var}" is full, answer dropped`);
        continue;
      }
      current.push(plan.value as Scalar);
      ctx.events.push({ type: 'bind', var: plan.var, mode: 'push' });
      continue;
    }
    writeValue(ctx, plan.var, plan.value);
    ctx.events.push({ type: 'bind', var: plan.var, mode: 'set' });
  }
}

export type { Binding };
