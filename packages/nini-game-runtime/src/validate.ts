/**
 * Pack validation — the safety boundary (§2.3, §3.2, §7.6, §11.1).
 *
 * A pack is *data*, so everything is checked up front and the whole pack is
 * rejected on the first bad construct (no "best effort"). Structural rules come
 * from the design's JSON Schema; semantic rules (scope, types, targets, size,
 * text safety) are added here because JSON Schema cannot express them.
 *
 * Deliberate implementation decisions (documented in README "设计差异"):
 *   - `set` may assign an array literal to a list var (§3.6 example 2 does
 *     `set votes []`, which the §3.2 schema's `set.value` type forbids);
 *   - `empty` takes no operand, although §3.2's `oneOf` requires one;
 *   - ask schemas are a *whitelist* subset — `pattern`/`anyOf`/`$ref` are not
 *     "unsupported", they are forbidden (regex = ReDoS surface);
 *   - platform guardrails beyond the doc: JSON depth ≤12, branch depth ≤3,
 *     one scene's worst-case op budget ≤16 (on_enter + turn + choices + …).
 */

import { checkAnswerSchema } from './answers';
import { canonicalJson, utf8ByteLength } from './canonical';
import {
  DSL,
  LIMITS,
  RUNTIME_VARS,
  type Ask,
  type Binding,
  type Choice,
  type Ending,
  type GamePack,
  type Op,
  type Outcome,
  type Phase,
  type Scene,
  type TallyAgg,
  type Timeout,
  type Turn,
  type VarDecl,
  type VarType,
} from './types';

export interface PackIssue {
  path: string;
  message: string;
}

export interface PackValidation {
  ok: boolean;
  issues: PackIssue[];
  pack?: GamePack;
}

export class PackError extends Error {
  readonly issues: PackIssue[];

  constructor(issues: PackIssue[]) {
    super(
      `invalid nini.game/1 pack: ${issues
        .slice(0, 8)
        .map((i) => `${i.path}: ${i.message}`)
        .join('; ')}`,
    );
    this.name = 'PackError';
    this.issues = issues;
  }
}

const TOP_KEYS = [
  'dsl',
  'id',
  'version',
  'class',
  'title',
  'tagline',
  'objective',
  'mood',
  'tags',
  'minutes',
  'difficulty',
  'locale',
  'requires_model',
  'estimate',
  'model_policy',
  'players',
  'vars',
  'start',
  'scenes',
  'endings',
  'outcomes',
  'save',
  'replay',
];

const VAR_KEYS = ['type', 'init', 'scope', 'min', 'max', 'max_chars', 'of', 'max_items', 'enum'];
const SCENE_KEYS = ['narration', 'on_enter', 'turn', 'choices', 'timeout', 'final'];
const TURN_KEYS = [
  'kind',
  'label',
  'placeholder',
  'max_chars',
  'bind_input',
  'handler',
  'phases',
  'choices',
  'then',
  'next',
];
const ASK_KEYS = ['actor', 'prompt', 'schema', 'bind', 'then', 'on_error'];
const PHASE_KEYS = ['id', 'actors', 'parallel', 'ask', 'after'];
const BINDING_KEYS = ['var', 'path', 'mode'];
const CHOICE_KEYS = ['id', 'label', 'match', 'when', 'ops'];
const TIMEOUT_KEYS = ['seconds', 'ops'];
const ENDING_KEYS = ['id', 'when'];
const OUTCOME_KEYS = ['title', 'text', 'tone'];
const PREDICATE_KEYS = ['left', 'op', 'right', 'right_var'];
const OFFER_KEYS = ['id', 'label', 'when'];
const DICE_KEYS = ['count', 'sides'];

const OP_KEYS: Record<string, string[]> = {
  set: ['op', 'var', 'value'],
  add: ['op', 'var', 'by'],
  sub: ['op', 'var', 'by'],
  toggle: ['op', 'var'],
  push: ['op', 'var', 'value'],
  pop: ['op', 'var', 'index'],
  tally: ['op', 'var', 'from', 'agg'],
  roll: ['op', 'var', 'dice', 'modifier'],
  goto: ['op', 'scene'],
  narrate: ['op', 'text'],
  reveal: ['op', 'from', 'to'],
  offer: ['op', 'option'],
  end: ['op', 'outcome', 'reason'],
  kill: ['op', 'var'],
  branch: ['op', 'if', 'then', 'else'],
};

const PREDICATE_OPS = new Set([
  'eq',
  'ne',
  'lt',
  'lte',
  'gt',
  'gte',
  'in',
  'contains',
  'empty',
  'starts_with',
  'ends_with',
]);
const TALLY_AGGS = new Set(['sum', 'max', 'min', 'count', 'any', 'all', 'mode']);
const VAR_TYPES = new Set<VarType>(['int', 'bool', 'string', 'list', 'seat']);
const LIST_TYPES = new Set(['int', 'bool', 'string']);

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const SCENE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const SHORT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/;
const SEAT_ID_RE = /^[a-z][a-z0-9]{0,7}$/;
const BIND_PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,3}$/;
const UNSAFE_URL_RE = /(?:https?|ftp|file|data|javascript|vbscript|ws|wss):/i;
const ABS_PATH_RE = /(?:^|[\s"'(：:])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*/;
const TRAVERSAL_RE = /(?:^|[\s"'(])(?:\.\.[/\\])+/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      return true;
    }
  }
  return false;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function charLength(value: string): number {
  return [...value].length;
}

class Validator {
  readonly issues: PackIssue[] = [];

  add(path: string, message: string): void {
    if (this.issues.length < 200) this.issues.push({ path, message });
  }

  keys(obj: Record<string, unknown>, allowed: string[], path: string): void {
    const allowedSet = new Set(allowed);
    for (const key of Object.keys(obj)) {
      if (!allowedSet.has(key)) this.add(path ? `${path}.${key}` : key, 'unknown field');
    }
  }

  string(
    value: unknown,
    path: string,
    max: number,
    options: { min?: number; allowEmpty?: boolean } = {},
  ): value is string {
    if (typeof value !== 'string') {
      this.add(path, 'expected string');
      return false;
    }
    const min = options.min ?? 0;
    const length = charLength(value);
    if (length < min) {
      this.add(path, `too short (${length} < ${min})`);
      return false;
    }
    if (max >= 0 && length > max) {
      this.add(path, `too long (${length} > ${max})`);
      return false;
    }
    return true;
  }

  int(value: unknown, path: string, min: number, max: number): value is number {
    if (!isInt(value)) {
      this.add(path, 'expected integer');
      return false;
    }
    if (value < min || value > max) {
      this.add(path, `out of range (${value} not in [${min}, ${max}])`);
      return false;
    }
    return true;
  }
}

interface PackIndex {
  vars: Record<string, VarDecl>;
  seats: Map<string, Record<string, unknown>>;
  teams: Set<string>;
  scenes: Set<string>;
  outcomes: Set<string>;
}

function scanText(value: string, path: string, v: Validator): void {
  if (hasControlChar(value)) v.add(path, 'contains control characters');
  if (UNSAFE_URL_RE.test(value)) v.add(path, 'contains a URL scheme (no I/O in a pack)');
  if (value.startsWith('/') || value.startsWith('~') || ABS_PATH_RE.test(value)) {
    v.add(path, 'looks like an absolute path');
  }
  if (TRAVERSAL_RE.test(value)) v.add(path, 'contains a ../ traversal');
  if (value.includes('\\')) v.add(path, 'contains a path separator');
  if (/<script/i.test(value)) v.add(path, 'contains a script tag');
}

function walkStrings(value: unknown, path: string, v: Validator, depth: number): void {
  if (depth > LIMITS.jsonDepth) {
    v.add(path, `JSON nesting deeper than ${LIMITS.jsonDepth}`);
    return;
  }
  if (typeof value === 'string') {
    scanText(value, path, v);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkStrings(item, `${path}[${index}]`, v, depth + 1));
    return;
  }
  if (isObj(value)) {
    for (const key of Object.keys(value)) {
      walkStrings(value[key], path ? `${path}.${key}` : key, v, depth + 1);
    }
  }
}

function checkTemplate(
  text: string,
  path: string,
  vars: Record<string, VarDecl>,
  v: Validator,
): void {
  const runtime: readonly string[] = RUNTIME_VARS;
  let cursor = 0;
  for (;;) {
    const start = text.indexOf('{{', cursor);
    if (start === -1) break;
    const end = text.indexOf('}}', start + 2);
    if (end === -1) {
      v.add(path, 'unclosed "{{"');
      return;
    }
    const name = text.slice(start + 2, end);
    if (!NAME_RE.test(name)) {
      v.add(path, `"{{${name}}}" is not a plain variable name (no expressions)`);
    } else if (!Object.prototype.hasOwnProperty.call(vars, name) && !runtime.includes(name)) {
      v.add(path, `"{{${name}}}" is not a declared variable`);
    }
    cursor = end + 2;
  }
  if (text.includes('}}') && text.indexOf('{{') === -1) v.add(path, 'unmatched "}}"');
}

function checkOperandName(
  name: string,
  path: string,
  index: PackIndex,
  v: Validator,
): 'int' | 'bool' | 'string' | 'list' | 'seat' | 'missing' {
  if (typeof name !== 'string' || charLength(name) > 40) {
    v.add(path, 'expected an identifier (<=40 chars)');
    return 'missing';
  }
  if (name.startsWith('#alive:')) {
    const team = name.slice('#alive:'.length);
    if (team !== 'all' && !index.teams.has(team)) v.add(path, `unknown team "${team}" in ${name}`);
    return 'int';
  }
  if (!NAME_RE.test(name)) {
    v.add(path, `"${name}" is not a plain variable name`);
    return 'missing';
  }
  const decl = index.vars[name];
  if (!decl) {
    v.add(path, `undeclared variable "${name}"`);
    return 'missing';
  }
  return decl.type;
}

function checkPredicate(predicate: unknown, path: string, index: PackIndex, v: Validator): void {
  if (!isObj(predicate)) {
    v.add(path, 'predicate must be an object');
    return;
  }
  v.keys(predicate, PREDICATE_KEYS, path);
  if (typeof predicate.left !== 'string') {
    v.add(`${path}.left`, 'expected identifier');
    return;
  }
  const leftType = checkOperandName(predicate.left, `${path}.left`, index, v);

  const op = predicate.op as string;
  if (!PREDICATE_OPS.has(op)) {
    v.add(`${path}.op`, `unknown predicate "${String(predicate.op)}"`);
    return;
  }

  const hasRight = Object.prototype.hasOwnProperty.call(predicate, 'right');
  const hasRightVar = Object.prototype.hasOwnProperty.call(predicate, 'right_var');

  if (op === 'empty') {
    if (hasRight || hasRightVar) v.add(path, '`empty` takes no operand (remove right / right_var)');
    return;
  }
  if (hasRight === hasRightVar) {
    v.add(path, 'exactly one of `right` / `right_var` is required');
    return;
  }

  let rightType: string;
  if (hasRight) {
    const right = predicate.right;
    if (Array.isArray(right)) {
      if (right.length > 12) v.add(`${path}.right`, 'at most 12 literal values');
      if (!right.every((item) => ['string', 'number', 'boolean'].includes(typeof item))) {
        v.add(`${path}.right`, 'array elements must be scalars');
      }
      rightType = 'list';
    } else if (['string', 'number', 'boolean'].includes(typeof right)) {
      rightType =
        typeof right === 'number' ? 'int' : typeof right === 'boolean' ? 'bool' : typeof right;
    } else {
      v.add(`${path}.right`, 'right must be a scalar or an array of scalars');
      return;
    }
  } else {
    const rightVar = predicate.right_var;
    if (typeof rightVar !== 'string') {
      v.add(`${path}.right_var`, 'expected identifier');
      return;
    }
    rightType = checkOperandName(rightVar, `${path}.right_var`, index, v);
  }

  const normalizedLeft = leftType === 'seat' ? 'string' : leftType;
  const normalizedRight = rightType === 'seat' ? 'string' : rightType;

  if (['lt', 'lte', 'gt', 'gte'].includes(op)) {
    if (normalizedLeft !== 'int' || normalizedRight !== 'int') {
      v.add(path, `\`${op}\` needs two numeric operands (left=${leftType}, right=${rightType})`);
    }
  } else if (op === 'starts_with' || op === 'ends_with') {
    if (normalizedLeft !== 'string' || normalizedRight !== 'string') {
      v.add(path, `\`${op}\` needs two strings (left=${leftType}, right=${rightType})`);
    }
  } else if (op === 'contains') {
    if (normalizedLeft !== 'list' && normalizedLeft !== 'string') {
      v.add(path, `\`contains\` needs a list or string on the left (got ${leftType})`);
    }
  } else if (op === 'in') {
    if (normalizedLeft === 'list' && hasRight && Array.isArray(predicate.right)) {
      v.add(path, '`in` with a list left and array right is ambiguous; use `contains`');
    }
  } else if (op === 'eq' || op === 'ne') {
    const compatible =
      normalizedLeft === 'missing' ||
      normalizedRight === 'unknown' ||
      normalizedLeft === normalizedRight ||
      (normalizedLeft === 'int' && normalizedRight === 'int') ||
      (normalizedLeft === 'list' && normalizedRight === 'list');
    if (!compatible)
      v.add(path, `\`${op}\` compares incompatible types (${leftType} vs ${rightType})`);
  }
}

interface OpBudget {
  count: number;
  reported: boolean;
}

function checkOps(
  ops: unknown,
  path: string,
  index: PackIndex,
  v: Validator,
  depth: number,
  budget: OpBudget = { count: 0, reported: false },
): number {
  if (!Array.isArray(ops)) {
    v.add(path, 'expected an array of ops');
    return 0;
  }
  if (ops.length > LIMITS.opsPerTurn) {
    v.add(path, `ops array has ${ops.length} entries (max ${LIMITS.opsPerTurn})`);
  }
  ops.forEach((raw, position) => {
    budget.count += 1;
    if (budget.count > LIMITS.opsPerTurn && !budget.reported) {
      budget.reported = true;
      v.add(path, `ops flatten to more than ${LIMITS.opsPerTurn} per turn`);
    }
    checkOp(raw, `${path}[${position}]`, index, v, depth, budget);
  });
  return budget.count;
}

function checkOp(
  raw: unknown,
  path: string,
  index: PackIndex,
  v: Validator,
  depth: number,
  budget: OpBudget,
): void {
  if (!isObj(raw)) {
    v.add(path, 'op must be an object');
    return;
  }
  if (typeof raw.op !== 'string' || !Object.prototype.hasOwnProperty.call(OP_KEYS, raw.op)) {
    v.add(`${path}.op`, `unknown op "${String(raw.op)}"`);
    return;
  }
  const op = raw.op as Op['op'];
  v.keys(raw, OP_KEYS[op], path);

  const declOf = (name: unknown): VarDecl | null => {
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(index.vars, name)) {
      v.add(`${path}.var`, `undeclared variable "${String(name)}"`);
      return null;
    }
    if (depth > LIMITS.jsonDepth) {
      v.add(path, 'nesting too deep');
      return null;
    }
    return index.vars[name];
  };

  const checkLiteral = (value: unknown, decl: VarDecl, literalPath: string): void => {
    if (decl.type === 'list') {
      if (!Array.isArray(value)) {
        v.add(literalPath, 'list variables take an array (or use push / pop)');
        return;
      }
      if (value.length > (decl.max_items ?? 50)) {
        v.add(literalPath, `list is longer than max_items (${decl.max_items ?? 50})`);
      }
      for (const [i, item] of value.entries()) checkElement(item, decl, `${literalPath}[${i}]`);
      return;
    }
    if (Array.isArray(value)) {
      v.add(literalPath, 'only list variables accept an array literal');
      return;
    }
    checkElement(value, decl, literalPath);
  };

  const checkElement = (value: unknown, decl: VarDecl, literalPath: string): void => {
    if (decl.type === 'int') {
      if (!isInt(value)) {
        v.add(literalPath, 'expected integer');
      } else if (
        (decl.min !== undefined && (value as number) < decl.min) ||
        (decl.max !== undefined && (value as number) > decl.max)
      ) {
        v.add(literalPath, `value ${value} is outside [${decl.min ?? '-∞'}, ${decl.max ?? '+∞'}]`);
      }
      return;
    }
    if (decl.type === 'bool') {
      if (typeof value !== 'boolean') v.add(literalPath, 'expected boolean');
      return;
    }
    if (decl.type === 'string' || decl.type === 'seat') {
      if (typeof value !== 'string') {
        v.add(literalPath, 'expected string');
        return;
      }
      if (decl.type === 'seat') {
        if (value !== '' && !index.seats.has(value)) v.add(literalPath, `unknown seat "${value}"`);
        return;
      }
      const max = decl.max_chars ?? 500;
      if (charLength(value) > max) v.add(literalPath, `string is longer than max_chars (${max})`);
      if (decl.enum && value !== '' && !decl.enum.includes(value)) {
        v.add(literalPath, `"${value}" is not one of the declared enum values`);
      }
      return;
    }
    if (decl.type === 'list') {
      const elementType = decl.of ?? 'string';
      if (elementType === 'int' && !isInt(value)) v.add(literalPath, 'expected integer element');
      else if (elementType === 'bool' && typeof value !== 'boolean')
        v.add(literalPath, 'expected boolean element');
      else if (elementType === 'string') {
        if (typeof value !== 'string') v.add(literalPath, 'expected string element');
        else if (charLength(value) > 200)
          v.add(literalPath, 'list element is longer than 200 chars');
      }
    }
  };

  switch (op) {
    case 'set': {
      const decl = declOf(raw.var);
      if (!decl) return;
      if (raw.value === undefined) {
        v.add(`${path}.value`, 'missing value');
        return;
      }
      checkLiteral(raw.value, decl, `${path}.value`);
      return;
    }
    case 'add':
    case 'sub': {
      const decl = declOf(raw.var);
      if (decl && decl.type !== 'int')
        v.add(`${path}.var`, `\`${op}\` needs an int variable (got ${decl.type})`);
      v.int(raw.by, `${path}.by`, -1000, 1000);
      return;
    }
    case 'toggle': {
      const decl = declOf(raw.var);
      if (decl && decl.type !== 'bool')
        v.add(`${path}.var`, `\`toggle\` needs a bool variable (got ${decl.type})`);
      return;
    }
    case 'push': {
      const decl = declOf(raw.var);
      if (decl && decl.type !== 'list') {
        v.add(`${path}.var`, `\`push\` needs a list variable (got ${decl.type})`);
      }
      if (decl && decl.type === 'list' && raw.value !== undefined) {
        checkElement(raw.value, decl, `${path}.value`);
      }
      return;
    }
    case 'pop': {
      const decl = declOf(raw.var);
      if (decl && decl.type !== 'list')
        v.add(`${path}.var`, `\`pop\` needs a list variable (got ${decl.type})`);
      if (raw.index !== undefined) v.int(raw.index, `${path}.index`, -50, 49);
      return;
    }
    case 'tally': {
      const target = declOf(raw.var);
      const fromName = raw.from;
      const from = typeof fromName === 'string' ? index.vars[fromName] : undefined;
      if (!from) {
        v.add(`${path}.from`, `undeclared variable "${String(fromName)}"`);
        return;
      }
      if (from.type !== 'list' && from.type !== 'bool') {
        v.add(`${path}.from`, `\`tally\` needs a list or bool source (got ${from.type})`);
        return;
      }
      if (typeof raw.agg !== 'string' || !TALLY_AGGS.has(raw.agg)) {
        v.add(`${path}.agg`, `unknown aggregation "${String(raw.agg)}"`);
        return;
      }
      const agg = raw.agg as TallyAgg;
      if (!target) return;
      if (agg === 'sum' || agg === 'max' || agg === 'min') {
        if (target.type !== 'int') v.add(`${path}.var`, `\`tally(${agg})\` writes an int`);
        if (from.type === 'bool') v.add(`${path}.from`, `\`tally(${agg})\` needs a list of ints`);
        else if (from.of !== 'int') v.add(`${path}.from`, `\`tally(${agg})\` needs a list of ints`);
      } else if (agg === 'count') {
        if (target.type !== 'int') v.add(`${path}.var`, '`tally(count)` writes an int');
      } else if (agg === 'any' || agg === 'all') {
        if (target.type !== 'bool') v.add(`${path}.var`, `\`tally(${agg})\` writes a bool`);
        if (from.type === 'list' && from.of !== 'bool')
          v.add(`${path}.from`, `\`tally(${agg})\` needs bools`);
      } else if (agg === 'mode') {
        if (from.type === 'bool') {
          v.add(`${path}.from`, '`tally(mode)` needs a list');
          return;
        }
        const allowed: VarType[] =
          from.of === 'int' ? ['int'] : from.of === 'bool' ? ['bool'] : ['string', 'seat'];
        if (!allowed.includes(target.type)) {
          v.add(
            `${path}.var`,
            `\`tally(mode)\` over ${from.of ?? 'string'} writes ${allowed.join('/')} (got ${target.type})`,
          );
        }
      }
      return;
    }
    case 'roll': {
      const decl = declOf(raw.var);
      if (decl && decl.type !== 'int') v.add(`${path}.var`, '`roll` writes an int');
      if (!isObj(raw.dice)) {
        v.add(`${path}.dice`, 'expected an object');
        return;
      }
      v.keys(raw.dice, DICE_KEYS, `${path}.dice`);
      v.int(raw.dice.count, `${path}.dice.count`, 1, 10);
      v.int(raw.dice.sides, `${path}.dice.sides`, 2, 100);
      if (raw.modifier !== undefined) v.int(raw.modifier, `${path}.modifier`, -100, 100);
      return;
    }
    case 'goto': {
      if (typeof raw.scene !== 'string' || !index.scenes.has(raw.scene)) {
        v.add(`${path}.scene`, `unknown scene "${String(raw.scene)}"`);
      }
      return;
    }
    case 'narrate': {
      if (v.string(raw.text, `${path}.text`, LIMITS.narrateText)) {
        checkTemplate(raw.text, `${path}.text`, index.vars, v);
      }
      return;
    }
    case 'reveal': {
      const from = index.vars[String(raw.from)];
      const to = index.vars[String(raw.to)];
      if (!from) v.add(`${path}.from`, `undeclared variable "${String(raw.from)}"`);
      if (!to) v.add(`${path}.to`, `undeclared variable "${String(raw.to)}"`);
      if (from && to) {
        if (!(from.scope === 'host' || from.scope.startsWith('seat:'))) {
          v.add(`${path}.from`, 'reveal source must be host- or seat-scoped');
        }
        if (to.scope !== 'public') v.add(`${path}.to`, 'reveal target must be public');
        if (from === to) v.add(path, 'reveal source and target must differ');
        if (from.type !== to.type) v.add(path, `reveal type mismatch (${from.type} -> ${to.type})`);
      }
      return;
    }
    case 'offer': {
      if (!isObj(raw.option)) {
        v.add(`${path}.option`, 'expected an object');
        return;
      }
      v.keys(raw.option, OFFER_KEYS, `${path}.option`);
      if (typeof raw.option.id !== 'string' || !SHORT_ID_RE.test(raw.option.id)) {
        v.add(`${path}.option.id`, 'expected an id (letters/digits/_/-, <=20)');
      }
      v.string(raw.option.label, `${path}.option.label`, 40, { min: 1 });
      if (raw.option.when !== undefined)
        checkPredicate(raw.option.when, `${path}.option.when`, index, v);
      return;
    }
    case 'end': {
      if (typeof raw.outcome !== 'string' || !index.outcomes.has(raw.outcome)) {
        v.add(`${path}.outcome`, `undeclared outcome "${String(raw.outcome)}"`);
      }
      if (raw.reason !== undefined) v.string(raw.reason, `${path}.reason`, 200);
      return;
    }
    case 'kill': {
      const decl = declOf(raw.var);
      if (decl && decl.type !== 'seat') v.add(`${path}.var`, '`kill` needs a seat variable');
      return;
    }
    case 'branch': {
      checkPredicate(raw.if, `${path}.if`, index, v);
      if (depth + 1 > LIMITS.branchDepth) {
        v.add(path, `branch nesting deeper than ${LIMITS.branchDepth}`);
      }
      if (raw.then !== undefined) checkOps(raw.then, `${path}.then`, index, v, depth + 1, budget);
      if (raw.else !== undefined) checkOps(raw.else, `${path}.else`, index, v, depth + 1, budget);
      return;
    }
    default:
      return;
  }
}

function checkAsk(ask: unknown, path: string, index: PackIndex, v: Validator): number {
  if (!isObj(ask)) {
    v.add(path, 'expected an object');
    return 0;
  }
  v.keys(ask, ASK_KEYS, path);
  if (!['host', 'judge', 'seat', 'all'].includes(String(ask.actor))) {
    v.add(`${path}.actor`, 'actor must be host | judge | seat | all');
  }
  if (v.string(ask.prompt, `${path}.prompt`, LIMITS.prompt)) {
    checkTemplate(ask.prompt, `${path}.prompt`, index.vars, v);
  }
  if (ask.schema === undefined) {
    v.add(`${path}.schema`, 'missing schema');
  } else {
    for (const issue of checkAnswerSchema(ask.schema, `${path}.schema`))
      v.add(issue.path, issue.message);
  }

  if (ask.bind !== undefined) {
    if (!Array.isArray(ask.bind)) {
      v.add(`${path}.bind`, 'expected an array');
    } else if (ask.bind.length > LIMITS.bindings) {
      v.add(`${path}.bind`, `at most ${LIMITS.bindings} bindings`);
    } else {
      ask.bind.forEach((binding, i) => checkBinding(binding, `${path}.bind[${i}]`, index, v));
    }
  }

  let ops = 0;
  if (ask.then !== undefined) ops += checkOps(ask.then, `${path}.then`, index, v, 0);
  if (ask.on_error !== undefined) ops += checkOps(ask.on_error, `${path}.on_error`, index, v, 0);
  return ops;
}

function checkBinding(raw: unknown, path: string, index: PackIndex, v: Validator): void {
  if (!isObj(raw)) {
    v.add(path, 'binding must be an object');
    return;
  }
  v.keys(raw, BINDING_KEYS, path);
  const decl = typeof raw.var === 'string' ? index.vars[raw.var] : undefined;
  if (!decl) v.add(`${path}.var`, `undeclared variable "${String(raw.var)}"`);
  if (typeof raw.path !== 'string' || !BIND_PATH_RE.test(raw.path) || charLength(raw.path) > 40) {
    v.add(`${path}.path`, 'path must be dotted plain names (<=40 chars)');
  }
  if (raw.mode !== undefined && raw.mode !== 'set' && raw.mode !== 'push') {
    v.add(`${path}.mode`, 'mode must be set | push');
  }
  if (raw.mode === 'push' && decl && decl.type !== 'list') {
    v.add(`${path}.var`, 'push bindings need a list variable');
  }
}

function checkTurn(turn: unknown, path: string, index: PackIndex, v: Validator): number {
  if (!isObj(turn)) {
    v.add(path, 'turn must be an object');
    return 0;
  }
  v.keys(turn, TURN_KEYS, path);
  if (!['choice', 'text', 'auto', 'round'].includes(String(turn.kind))) {
    v.add(`${path}.kind`, 'kind must be choice | text | auto | round');
  }
  if (turn.label !== undefined) v.string(turn.label, `${path}.label`, 40);
  if (turn.placeholder !== undefined) v.string(turn.placeholder, `${path}.placeholder`, 60);
  if (turn.max_chars !== undefined) v.int(turn.max_chars, `${path}.max_chars`, 1, 500);
  if (turn.bind_input !== undefined) {
    const decl = typeof turn.bind_input === 'string' ? index.vars[turn.bind_input] : undefined;
    if (!decl) v.add(`${path}.bind_input`, `undeclared variable "${String(turn.bind_input)}"`);
    else if (decl.type !== 'string')
      v.add(`${path}.bind_input`, 'bind_input must target a string variable');
  }
  if (turn.next !== undefined && (typeof turn.next !== 'string' || !index.scenes.has(turn.next))) {
    v.add(`${path}.next`, `unknown scene "${String(turn.next)}"`);
  }

  let ops = 0;
  if (turn.handler !== undefined) {
    if (!isObj(turn.handler)) {
      v.add(`${path}.handler`, 'handler must be an object');
    } else if (turn.handler.kind === 'ask') {
      v.keys(turn.handler, ['kind', 'ask'], `${path}.handler`);
      ops += checkAsk(turn.handler.ask, `${path}.handler.ask`, index, v);
    } else if (turn.handler.kind === 'literal') {
      v.keys(turn.handler, ['kind'], `${path}.handler`);
    } else {
      v.add(`${path}.handler.kind`, 'handler.kind must be literal | ask');
    }
  }

  if (turn.phases !== undefined) {
    if (turn.kind !== 'round') v.add(`${path}.phases`, 'phases are only valid on a round turn');
    if (!Array.isArray(turn.phases)) {
      v.add(`${path}.phases`, 'expected an array');
    } else if (turn.phases.length > LIMITS.phases) {
      v.add(`${path}.phases`, `at most ${LIMITS.phases} phases`);
    } else {
      const seen = new Set<string>();
      turn.phases.forEach((phase, i) => {
        ops += checkPhase(phase, `${path}.phases[${i}]`, index, v, seen);
      });
    }
  } else if (turn.kind === 'round') {
    v.add(`${path}.phases`, 'a round turn needs at least one phase');
  }

  if (turn.then !== undefined) ops += checkOps(turn.then, `${path}.then`, index, v, 0);
  ops += checkChoices(turn.choices, `${path}.choices`, index, v);
  return ops;
}

function checkPhase(
  raw: unknown,
  path: string,
  index: PackIndex,
  v: Validator,
  seen: Set<string>,
): number {
  if (!isObj(raw)) {
    v.add(path, 'phase must be an object');
    return 0;
  }
  v.keys(raw, PHASE_KEYS, path);
  if (typeof raw.id !== 'string' || !SHORT_ID_RE.test(raw.id)) {
    v.add(`${path}.id`, 'expected an id (<=20)');
  } else if (seen.has(raw.id)) {
    v.add(`${path}.id`, `duplicate phase id "${raw.id}"`);
  } else {
    seen.add(raw.id);
  }
  if (!Array.isArray(raw.actors) || raw.actors.length === 0 || raw.actors.length > LIMITS.seats) {
    v.add(`${path}.actors`, `actors must list 1..${LIMITS.seats} seats`);
  } else {
    const local = new Set<string>();
    for (const actor of raw.actors) {
      if (typeof actor !== 'string' || !index.seats.has(actor)) {
        v.add(`${path}.actors`, `unknown seat "${String(actor)}"`);
      } else if (local.has(actor)) {
        v.add(`${path}.actors`, `duplicate actor "${actor}"`);
      } else {
        local.add(actor);
      }
    }
  }
  if (raw.parallel !== undefined && typeof raw.parallel !== 'boolean') {
    v.add(`${path}.parallel`, 'expected boolean');
  }
  let ops = 0;
  if (raw.ask === undefined) v.add(`${path}.ask`, 'missing ask');
  else ops += checkAsk(raw.ask, `${path}.ask`, index, v);
  if (raw.after !== undefined) ops += checkOps(raw.after, `${path}.after`, index, v, 0);
  return ops;
}

function checkChoices(choices: unknown, path: string, index: PackIndex, v: Validator): number {
  if (choices === undefined) return 0;
  if (!Array.isArray(choices)) {
    v.add(path, 'expected an array');
    return 0;
  }
  if (choices.length > LIMITS.choices) v.add(path, `at most ${LIMITS.choices} choices`);
  const seen = new Set<string>();
  let ops = 0;
  choices.forEach((choice: unknown, i) => {
    const at = `${path}[${i}]`;
    if (!isObj(choice)) {
      v.add(at, 'choice must be an object');
      return;
    }
    v.keys(choice, CHOICE_KEYS, at);
    if (typeof choice.id !== 'string' || !SHORT_ID_RE.test(choice.id)) {
      v.add(`${at}.id`, 'expected an id (<=20)');
    } else if (seen.has(choice.id)) {
      v.add(`${at}.id`, `duplicate choice id "${choice.id}"`);
    } else {
      seen.add(choice.id);
    }
    v.string(choice.label, `${at}.label`, 40, { min: 1 });
    if (choice.match !== undefined) {
      if (!Array.isArray(choice.match) || choice.match.length > 6) {
        v.add(`${at}.match`, 'match must be an array of at most 6 strings');
      } else if (!choice.match.every((m) => typeof m === 'string' && charLength(m) <= 30)) {
        v.add(`${at}.match`, 'match entries must be strings of at most 30 chars');
      }
    }
    if (choice.when !== undefined) checkPredicate(choice.when, `${at}.when`, index, v);
    if (choice.ops !== undefined) ops += checkOps(choice.ops, `${at}.ops`, index, v, 0);
  });
  return ops;
}

function checkScene(raw: unknown, sceneId: string, index: PackIndex, v: Validator): void {
  const path = `scenes.${sceneId}`;
  if (!isObj(raw)) {
    v.add(path, 'scene must be an object');
    return;
  }
  v.keys(raw, SCENE_KEYS, path);
  if (
    raw.narration !== undefined &&
    v.string(raw.narration, `${path}.narration`, LIMITS.narration)
  ) {
    checkTemplate(raw.narration, `${path}.narration`, index.vars, v);
  }
  let ops = 0;
  if (raw.on_enter !== undefined) ops += checkOps(raw.on_enter, `${path}.on_enter`, index, v, 0);
  if (raw.turn !== undefined) ops += checkTurn(raw.turn, `${path}.turn`, index, v);
  ops += checkChoices(raw.choices, `${path}.choices`, index, v);
  const combined = new Set<string>();
  const turnChoices = isObj(raw.turn) ? raw.turn.choices : undefined;
  for (const list of [raw.choices, turnChoices]) {
    if (!Array.isArray(list)) continue;
    for (const choice of list) {
      if (!isObj(choice) || typeof choice.id !== 'string') continue;
      if (combined.has(choice.id)) {
        v.add(`${path}.choices`, `duplicate choice id "${choice.id}" (scene + turn)`);
      }
      combined.add(choice.id);
    }
  }
  if (raw.timeout !== undefined) {
    if (!isObj(raw.timeout)) {
      v.add(`${path}.timeout`, 'timeout must be an object');
    } else {
      v.keys(raw.timeout, TIMEOUT_KEYS, `${path}.timeout`);
      v.int(raw.timeout.seconds, `${path}.timeout.seconds`, 10, 600);
      if (raw.timeout.ops !== undefined) {
        ops += checkOps(raw.timeout.ops, `${path}.timeout.ops`, index, v, 0);
      }
    }
  }
  if (raw.final !== undefined && typeof raw.final !== 'boolean') {
    v.add(`${path}.final`, 'expected boolean');
  }
  if (ops > LIMITS.opsPerTurn) {
    v.add(path, `worst-case ops for one turn in this scene is ${ops} (max ${LIMITS.opsPerTurn})`);
  }
}

function parseVars(
  raw: unknown,
  v: Validator,
  seats: Map<string, Record<string, unknown>>,
): Record<string, VarDecl> {
  const vars: Record<string, VarDecl> = {};
  if (!isObj(raw)) {
    v.add('vars', 'expected an object');
    return vars;
  }
  const names = Object.keys(raw);
  if (names.length > LIMITS.vars)
    v.add('vars', `at most ${LIMITS.vars} variables (got ${names.length})`);
  for (const name of names) {
    const path = `vars.${name}`;
    if (!NAME_RE.test(name)) {
      v.add(path, 'variable names must match [A-Za-z][A-Za-z0-9_]{0,39}');
      continue;
    }
    if ((RUNTIME_VARS as readonly string[]).includes(name) || name.startsWith('#')) {
      v.add(path, 'name is reserved by the runtime (§3.3.1)');
      continue;
    }
    const decl = raw[name];
    if (!isObj(decl)) {
      v.add(path, 'declaration must be an object');
      continue;
    }
    v.keys(decl, VAR_KEYS, path);
    const type = decl.type;
    if (typeof type !== 'string' || !VAR_TYPES.has(type as VarType)) {
      v.add(`${path}.type`, 'type must be int | bool | string | list | seat');
      continue;
    }
    if (typeof decl.scope !== 'string') {
      v.add(`${path}.scope`, 'scope must be public | host | seat:<id>');
      continue;
    }
    if (decl.scope !== 'public' && decl.scope !== 'host') {
      const seatId = decl.scope.startsWith('seat:') ? decl.scope.slice(5) : '';
      if (!seatId || !seats.has(seatId)) {
        v.add(`${path}.scope`, `unknown seat scope "${decl.scope}"`);
      }
    }
    if (decl.min !== undefined) v.int(decl.min, `${path}.min`, -1000000, 1000000);
    if (decl.max !== undefined) v.int(decl.max, `${path}.max`, -1000000, 1000000);
    if (isInt(decl.min) && isInt(decl.max) && decl.min > decl.max) {
      v.add(path, 'min must be <= max');
    }
    if (decl.max_chars !== undefined) v.int(decl.max_chars, `${path}.max_chars`, 1, 500);
    if (decl.max_items !== undefined) v.int(decl.max_items, `${path}.max_items`, 1, 50);
    if (decl.of !== undefined && (typeof decl.of !== 'string' || !LIST_TYPES.has(decl.of))) {
      v.add(`${path}.of`, 'of must be int | bool | string');
    }
    if (decl.enum !== undefined) {
      if (!Array.isArray(decl.enum) || decl.enum.length > 12) {
        v.add(`${path}.enum`, 'enum must be an array of at most 12 strings');
      } else if (!decl.enum.every((item) => typeof item === 'string' && charLength(item) <= 40)) {
        v.add(`${path}.enum`, 'enum entries must be strings of at most 40 chars');
      }
    }

    if (type === 'int') {
      if (decl.of !== undefined) v.add(`${path}.of`, 'only list variables use `of`');
      if (decl.max_chars !== undefined)
        v.add(`${path}.max_chars`, 'only string variables use `max_chars`');
      if (!isInt(decl.init)) {
        v.add(`${path}.init`, 'int variable needs an integer init');
      } else {
        const min = isInt(decl.min) ? decl.min : -1000000;
        const max = isInt(decl.max) ? decl.max : 1000000;
        if (decl.init < min || decl.init > max)
          v.add(`${path}.init`, `init ${decl.init} is outside [${min}, ${max}]`);
      }
      if (decl.enum !== undefined) v.add(`${path}.enum`, 'enum is only valid on string variables');
    } else if (type === 'bool') {
      if (typeof decl.init !== 'boolean')
        v.add(`${path}.init`, 'bool variable needs a boolean init');
      if (
        decl.min !== undefined ||
        decl.max !== undefined ||
        decl.max_chars !== undefined ||
        decl.of !== undefined
      ) {
        v.add(path, 'bool variables take no numeric/string bounds');
      }
      if (decl.enum !== undefined) v.add(`${path}.enum`, 'enum is only valid on string variables');
    } else if (type === 'string') {
      if (typeof decl.init !== 'string') {
        v.add(`${path}.init`, 'string variable needs a string init');
      } else {
        const max = isInt(decl.max_chars) ? decl.max_chars : 500;
        if (charLength(decl.init) > max)
          v.add(`${path}.init`, `init is longer than max_chars (${max})`);
        if (Array.isArray(decl.enum) && decl.init !== '' && !decl.enum.includes(decl.init)) {
          v.add(`${path}.init`, `init "${decl.init}" is not one of the enum values`);
        }
      }
      if (decl.min !== undefined || decl.max !== undefined)
        v.add(path, 'string variables take no min/max');
      if (decl.of !== undefined || decl.max_items !== undefined)
        v.add(path, 'only list variables use of/max_items');
    } else if (type === 'list') {
      if (!Array.isArray(decl.init)) {
        v.add(`${path}.init`, 'list variable needs an array init');
      } else {
        const of = typeof decl.of === 'string' ? decl.of : 'string';
        const maxItems = isInt(decl.max_items) ? decl.max_items : 50;
        if (decl.init.length > maxItems)
          v.add(`${path}.init`, `init has more than max_items (${maxItems}) items`);
        decl.init.forEach((item, i) => {
          const at = `${path}.init[${i}]`;
          if (of === 'int' && !isInt(item)) v.add(at, 'expected integer element');
          else if (of === 'bool' && typeof item !== 'boolean')
            v.add(at, 'expected boolean element');
          else if (of === 'string') {
            if (typeof item !== 'string') v.add(at, 'expected string element');
            else if (charLength(item) > 200) v.add(at, 'list element is longer than 200 chars');
          }
        });
        if (decl.init.length > 50) v.add(`${path}.init`, 'list init may not exceed 50 items');
      }
      if (decl.min !== undefined || decl.max !== undefined)
        v.add(path, 'list variables take no min/max');
      if (decl.max_chars !== undefined) v.add(path, 'list variables take no max_chars');
      if (decl.enum !== undefined) v.add(`${path}.enum`, 'enum is only valid on string variables');
    } else if (type === 'seat') {
      if (typeof decl.init !== 'string') {
        v.add(`${path}.init`, 'seat variable needs a seat id string (or "")');
      } else if (decl.init !== '' && !seats.has(decl.init)) {
        v.add(`${path}.init`, `unknown seat "${decl.init}"`);
      }
      if (
        decl.min !== undefined ||
        decl.max !== undefined ||
        decl.max_chars !== undefined ||
        decl.of !== undefined
      ) {
        v.add(path, 'seat variables take no bounds');
      }
      if (decl.enum !== undefined) v.add(`${path}.enum`, 'enum is only valid on string variables');
    }

    vars[name] = decl as unknown as VarDecl;
  }
  return vars;
}

export function validatePack(input: unknown): PackValidation {
  const v = new Validator();
  if (!isObj(input)) {
    return { ok: false, issues: [{ path: 'pack', message: 'pack must be an object' }] };
  }
  v.keys(input, TOP_KEYS, '');

  if (input.dsl !== DSL) v.add('dsl', `must be "${DSL}"`);
  if (typeof input.id !== 'string' || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(input.id)) {
    v.add('id', 'must match ^[a-z0-9][a-z0-9-]{2,63}$');
  }
  v.int(input.version, 'version', 1, 999);
  if (!['A', 'B', 'C', 'D', 'E'].includes(String(input.class)))
    v.add('class', 'must be A | B | C | D | E');
  v.string(input.title, 'title', LIMITS.title, { min: 1 });
  if (input.tagline !== undefined) v.string(input.tagline, 'tagline', LIMITS.tagline);
  if (input.objective !== undefined) v.string(input.objective, 'objective', LIMITS.objective);
  if (input.mood !== undefined) v.string(input.mood, 'mood', LIMITS.mood);
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > LIMITS.tags) {
      v.add('tags', `tags must be an array of at most ${LIMITS.tags}`);
    } else if (!input.tags.every((tag) => typeof tag === 'string' && charLength(tag) <= 10)) {
      v.add('tags', 'each tag must be a string of at most 10 chars');
    }
  }
  if (input.minutes !== undefined) v.int(input.minutes, 'minutes', 1, 120);
  if (
    input.difficulty !== undefined &&
    !['easy', 'normal', 'hard'].includes(String(input.difficulty))
  ) {
    v.add('difficulty', 'must be easy | normal | hard');
  }
  if (input.locale !== undefined && !['zh', 'en'].includes(String(input.locale))) {
    v.add('locale', 'must be zh | en');
  }
  if (input.requires_model !== undefined && typeof input.requires_model !== 'boolean') {
    v.add('requires_model', 'expected boolean');
  }

  if (input.estimate !== undefined) {
    if (!isObj(input.estimate)) v.add('estimate', 'expected an object');
    else {
      v.keys(input.estimate, ['turns', 'chars_per_call'], 'estimate');
      if (input.estimate.turns !== undefined) v.int(input.estimate.turns, 'estimate.turns', 1, 200);
      if (input.estimate.chars_per_call !== undefined) {
        v.int(input.estimate.chars_per_call, 'estimate.chars_per_call', 200, 8000);
      }
    }
  }
  if (input.model_policy !== undefined) {
    if (!isObj(input.model_policy)) v.add('model_policy', 'expected an object');
    else {
      v.keys(
        input.model_policy,
        ['calls_cap', 'timeout_s', 'max_retries', 'concurrency', 'on_error'],
        'model_policy',
      );
      const policy = input.model_policy;
      if (policy.calls_cap !== undefined) v.int(policy.calls_cap, 'model_policy.calls_cap', 1, 200);
      if (policy.timeout_s !== undefined)
        v.int(policy.timeout_s, 'model_policy.timeout_s', 10, 180);
      if (policy.max_retries !== undefined)
        v.int(policy.max_retries, 'model_policy.max_retries', 0, 2);
      if (policy.concurrency !== undefined)
        v.int(policy.concurrency, 'model_policy.concurrency', 1, 6);
      if (
        policy.on_error !== undefined &&
        !['fallback', 'stop'].includes(String(policy.on_error))
      ) {
        v.add('model_policy.on_error', 'must be fallback | stop');
      }
    }
  }

  const seats = new Map<string, Record<string, unknown>>();
  const teams = new Set<string>();
  if (!isObj(input.players)) {
    v.add('players', 'expected an object');
  } else {
    const players = input.players;
    v.keys(players, ['min', 'max', 'seats'], 'players');
    v.int(players.min, 'players.min', 1, LIMITS.players);
    v.int(players.max, 'players.max', 1, LIMITS.players);
    if (isInt(players.min) && isInt(players.max) && players.min > players.max) {
      v.add('players', 'min must be <= max');
    }
    if (players.seats !== undefined) {
      if (!Array.isArray(players.seats) || players.seats.length > LIMITS.seats) {
        v.add('players.seats', `seats must be an array of at most ${LIMITS.seats}`);
      } else {
        players.seats.forEach((seat: unknown, i) => {
          const at = `players.seats[${i}]`;
          if (!isObj(seat)) {
            v.add(at, 'seat must be an object');
            return;
          }
          v.keys(seat, ['id', 'name', 'role', 'team'], at);
          if (typeof seat.id !== 'string' || !SEAT_ID_RE.test(seat.id)) {
            v.add(`${at}.id`, 'seat id must match ^[a-z][a-z0-9]{0,7}$');
            return;
          }
          if (seats.has(seat.id)) {
            v.add(`${at}.id`, `duplicate seat id "${seat.id}"`);
            return;
          }
          for (const textKey of ['name', 'role', 'team']) {
            if (seat[textKey] !== undefined) v.string(seat[textKey], `${at}.${textKey}`, 20);
          }
          seats.set(seat.id, seat);
          if (typeof seat.team === 'string') teams.add(seat.team);
        });
      }
    } else if (isInt(players.max) && players.max > 1) {
      v.add('players.seats', 'multi-player packs must declare seats');
    }
  }

  const vars = parseVars(input.vars, v, seats);

  if (!isObj(input.scenes)) {
    v.add('scenes', 'expected an object');
  } else {
    const sceneIds = Object.keys(input.scenes);
    if (sceneIds.length === 0) v.add('scenes', 'at least one scene is required');
    if (sceneIds.length > LIMITS.scenes) v.add('scenes', `at most ${LIMITS.scenes} scenes`);
    for (const id of sceneIds) {
      if (!SCENE_ID_RE.test(id))
        v.add(`scenes.${id}`, 'scene id must match [A-Za-z0-9][A-Za-z0-9_-]{0,39}');
    }
    if (
      typeof input.start !== 'string' ||
      !Object.prototype.hasOwnProperty.call(input.scenes, input.start)
    ) {
      v.add('start', `unknown start scene "${String(input.start)}"`);
    }
  }

  const outcomeIds = new Set<string>();
  if (input.outcomes !== undefined) {
    if (!isObj(input.outcomes)) {
      v.add('outcomes', 'expected an object');
    } else {
      const ids = Object.keys(input.outcomes);
      if (ids.length > LIMITS.outcomes) v.add('outcomes', `at most ${LIMITS.outcomes} outcomes`);
      for (const id of ids) {
        const at = `outcomes.${id}`;
        if (!SHORT_ID_RE.test(id)) {
          v.add(at, 'outcome id must be <=20 chars');
          continue;
        }
        outcomeIds.add(id);
        const outcome = input.outcomes[id];
        if (!isObj(outcome)) {
          v.add(at, 'outcome must be an object');
          continue;
        }
        v.keys(outcome, OUTCOME_KEYS, at);
        if (outcome.title !== undefined) v.string(outcome.title, `${at}.title`, 40);
        if (outcome.text !== undefined) v.string(outcome.text, `${at}.text`, 600);
        if (
          outcome.tone !== undefined &&
          !['win', 'lose', 'draw', 'neutral'].includes(String(outcome.tone))
        ) {
          v.add(`${at}.tone`, 'must be win | lose | draw | neutral');
        }
      }
    }
  }

  const index: PackIndex = {
    vars,
    seats,
    teams,
    scenes: isObj(input.scenes) ? new Set(Object.keys(input.scenes)) : new Set(),
    outcomes: outcomeIds,
  };

  if (isObj(input.scenes)) {
    for (const id of Object.keys(input.scenes)) checkScene(input.scenes[id], id, index, v);
  }

  if (input.endings !== undefined) {
    if (!Array.isArray(input.endings)) {
      v.add('endings', 'expected an array');
    } else {
      if (input.endings.length > LIMITS.endings)
        v.add('endings', `at most ${LIMITS.endings} endings`);
      const seen = new Set<string>();
      input.endings.forEach((ending: unknown, i) => {
        const at = `endings[${i}]`;
        if (!isObj(ending)) {
          v.add(at, 'ending must be an object');
          return;
        }
        v.keys(ending, ENDING_KEYS, at);
        if (typeof ending.id !== 'string' || !SHORT_ID_RE.test(ending.id)) {
          v.add(`${at}.id`, 'expected an id (<=20)');
        } else if (seen.has(ending.id)) {
          v.add(`${at}.id`, `duplicate ending id "${ending.id}"`);
        } else {
          seen.add(ending.id);
        }
        checkPredicate(ending.when, `${at}.when`, index, v);
      });
    }
  }

  if (input.save !== undefined) {
    if (!isObj(input.save)) v.add('save', 'expected an object');
    else {
      v.keys(input.save, ['auto_every_turns', 'max_points'], 'save');
      if (input.save.auto_every_turns !== undefined)
        v.int(input.save.auto_every_turns, 'save.auto_every_turns', 1, 20);
      if (input.save.max_points !== undefined)
        v.int(input.save.max_points, 'save.max_points', 1, 20);
    }
  }
  if (input.replay !== undefined) {
    if (!isObj(input.replay)) v.add('replay', 'expected an object');
    else {
      v.keys(input.replay, ['mode'], 'replay');
      if (input.replay.mode !== 'recorded') v.add('replay.mode', 'must be "recorded"');
    }
  }

  walkStrings(input, '', v, 0);

  try {
    const bytes = utf8ByteLength(canonicalJson(input));
    if (bytes > LIMITS.packBytes) {
      v.add('pack', `pack is ${bytes} bytes (max ${LIMITS.packBytes} = 256 KiB)`);
    }
  } catch (error) {
    v.add('pack', `pack is not canonical JSON: ${String(error)}`);
  }

  if (v.issues.length > 0) return { ok: false, issues: v.issues };
  return { ok: true, issues: [], pack: input as unknown as GamePack };
}

export function assertValidPack(input: unknown): GamePack {
  const result = validatePack(input);
  if (!result.ok || !result.pack) throw new PackError(result.issues);
  return result.pack;
}

// Keep the type imports referenced by generated docs / future editors.
export type { Ask, Binding, Choice, Ending, Outcome, Phase, Scene, Timeout, Turn, VarType };
