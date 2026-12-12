/**
 * The 11 predicates (§3.3) plus the two runtime-derived operands (§3.3.1):
 *   `#alive:<team>` / `#alive:all`
 * and `right_var` (compare two variables instead of a literal, §4.3).
 *
 * Evaluation is total: a type mismatch or missing identifier returns `false`
 * instead of throwing, so a bad pack can never crash a running game. The pack
 * validator rejects those shapes up front; this is the second line of defence.
 */

import type { GamePack, GameState, GameValue, Predicate } from './types';

export interface EvalEnv {
  pack: GamePack;
  state: GameState;
}

export interface Operand {
  found: boolean;
  value: GameValue | undefined;
  /** declared type, when it can be derived (`#alive:` is always int) */
  type: 'int' | 'bool' | 'string' | 'list' | 'seat' | 'literal' | 'unknown';
}

export function aliveCount(pack: GamePack, state: GameState, team: string): number {
  if (team === 'all') {
    return Object.values(state.seats).filter((seat) => seat.alive).length;
  }
  const ids = (pack.players.seats ?? [])
    .filter((seat) => seat.team === team)
    .map((seat) => seat.id);
  return ids.filter((id) => state.seats[id]?.alive).length;
}

export function resolveOperand(name: string, env: EvalEnv): Operand {
  if (typeof name !== 'string') return { found: false, value: undefined, type: 'unknown' };
  if (name.startsWith('#alive:')) {
    return {
      found: true,
      value: aliveCount(env.pack, env.state, name.slice('#alive:'.length)),
      type: 'int',
    };
  }
  if (Object.prototype.hasOwnProperty.call(env.state.vars, name)) {
    const decl = env.pack.vars[name];
    return { found: true, value: env.state.vars[name], type: decl?.type ?? 'unknown' };
  }
  return { found: false, value: undefined, type: 'unknown' };
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function asNumber(value: GameValue | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function scalarEquals(a: unknown, b: unknown): boolean {
  if (isScalar(a) && isScalar(b)) {
    if (typeof a === 'number' && typeof b === 'number') return a === b;
    return a === b;
  }
  return false;
}

export function evalPredicate(predicate: Predicate, env: EvalEnv): boolean {
  if (!predicate || typeof predicate !== 'object') return false;
  const left = resolveOperand(predicate.left, env);
  if (!left.found) return false;

  if (predicate.op === 'empty') {
    const value = left.value;
    if (value === undefined || value === null) return true;
    if (typeof value === 'string') return value.length === 0;
    if (Array.isArray(value)) return value.length === 0;
    return false;
  }

  let right: Operand;
  if (predicate.right_var !== undefined) {
    right = resolveOperand(predicate.right_var, env);
  } else {
    const literal = predicate.right;
    right = {
      found: literal !== undefined,
      value: literal as GameValue | undefined,
      type: Array.isArray(literal) ? 'list' : 'literal',
    };
  }
  if (!right.found) return false;

  switch (predicate.op) {
    case 'eq':
      return scalarEquals(left.value, right.value);
    case 'ne':
      return !scalarEquals(left.value, right.value);
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      const a = asNumber(left.value);
      const b = asNumber(right.value);
      if (a === null || b === null) return false;
      if (predicate.op === 'lt') return a < b;
      if (predicate.op === 'lte') return a <= b;
      if (predicate.op === 'gt') return a > b;
      return a >= b;
    }
    case 'in': {
      if (Array.isArray(right.value)) {
        return right.value.some((item) => scalarEquals(left.value, item));
      }
      if (Array.isArray(left.value)) {
        return left.value.some((item) => scalarEquals(item, right.value));
      }
      if (typeof right.value === 'string' && typeof left.value === 'string') {
        return right.value.includes(left.value);
      }
      return false;
    }
    case 'contains': {
      if (Array.isArray(left.value)) {
        return left.value.some((item) => scalarEquals(item, right.value));
      }
      if (typeof left.value === 'string' && typeof right.value === 'string') {
        return left.value.includes(right.value);
      }
      return false;
    }
    case 'starts_with':
      return typeof left.value === 'string' && typeof right.value === 'string'
        ? left.value.startsWith(right.value)
        : false;
    case 'ends_with':
      return typeof left.value === 'string' && typeof right.value === 'string'
        ? left.value.endsWith(right.value)
        : false;
    default:
      return false;
  }
}
