/**
 * The model-answer schema: a closed, JSON-Schema *subset*.
 *
 * §2.3 promises that a model can only return "a value to be written into a
 * declared variable". To keep that promise the schema itself is data with a
 * whitelist of keywords: no `pattern` / `format` / `$ref` / `anyOf` (regexes and
 * composition are how ReDoS and type confusion get in), no extra properties.
 * `validateAnswer` returns a sanitized value containing only declared keys.
 */

import { LIMITS, type AnswerSchema } from './types';

const ALLOWED_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'enum',
  'const',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'items',
  'description',
  'title',
]);

const ALLOWED_TYPES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean']);

const FORBIDDEN_KEYWORDS = new Set([
  'pattern',
  'patternProperties',
  'format',
  '$ref',
  '$defs',
  'definitions',
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'dependentRequired',
  'unevaluatedProperties',
  'propertyNames',
  'contains',
  'contentEncoding',
  'contentMediaType',
  'examples',
  'default',
  'multipleOf',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'uniqueItems',
  'minProperties',
  'maxProperties',
]);

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function charLength(value: string): number {
  return [...value].length;
}

/** Structural whitelist check for a pack's `ask.schema`. Returns issues. */
export function checkAnswerSchema(
  schema: unknown,
  path: string,
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];

  const visit = (node: unknown, at: string, depth: number): void => {
    if (depth > LIMITS.schemaDepth) {
      issues.push({ path: at, message: `schema nests deeper than ${LIMITS.schemaDepth}` });
      return;
    }
    if (!isPlainObject(node)) {
      issues.push({ path: at, message: 'schema node must be an object' });
      return;
    }
    for (const key of Object.keys(node)) {
      if (FORBIDDEN_KEYWORDS.has(key)) {
        issues.push({
          path: `${at}.${key}`,
          message: `"${key}" is not allowed in an answer schema (no regex/composition)`,
        });
      } else if (!ALLOWED_KEYWORDS.has(key)) {
        issues.push({ path: `${at}.${key}`, message: `unknown schema keyword "${key}"` });
      }
    }
    if (
      node.type !== undefined &&
      (typeof node.type !== 'string' || !ALLOWED_TYPES.has(node.type))
    ) {
      issues.push({ path: `${at}.type`, message: `unsupported type ${JSON.stringify(node.type)}` });
    }
    if (node.additionalProperties !== undefined && node.additionalProperties !== false) {
      issues.push({
        path: `${at}.additionalProperties`,
        message: 'additionalProperties must be false',
      });
    }
    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || node.required.length > LIMITS.schemaProperties) {
        issues.push({
          path: `${at}.required`,
          message: 'required must be an array of at most 20 names',
        });
      } else {
        for (const name of node.required) {
          if (typeof name !== 'string' || UNSAFE_KEYS.has(name)) {
            issues.push({
              path: `${at}.required`,
              message: `unsafe required name ${JSON.stringify(name)}`,
            });
          }
        }
      }
    }
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.length > 24) {
        issues.push({ path: `${at}.enum`, message: 'enum must contain 1..24 values' });
      } else if (
        !node.enum.every(
          (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
        )
      ) {
        issues.push({ path: `${at}.enum`, message: 'enum values must be scalars' });
      }
    }
    for (const numeric of [
      'minLength',
      'maxLength',
      'minimum',
      'maximum',
      'minItems',
      'maxItems',
    ]) {
      if (node[numeric] !== undefined && !Number.isFinite(node[numeric])) {
        issues.push({ path: `${at}.${numeric}`, message: `${numeric} must be a finite number` });
      }
    }
    if (node.properties !== undefined) {
      if (!isPlainObject(node.properties)) {
        issues.push({ path: `${at}.properties`, message: 'properties must be an object' });
      } else {
        const keys = Object.keys(node.properties);
        if (keys.length > LIMITS.schemaProperties) {
          issues.push({
            path: `${at}.properties`,
            message: `at most ${LIMITS.schemaProperties} properties`,
          });
        }
        for (const key of keys) {
          if (UNSAFE_KEYS.has(key) || !/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(key)) {
            issues.push({
              path: `${at}.properties`,
              message: `unsafe property name ${JSON.stringify(key)}`,
            });
            continue;
          }
          visit(node.properties[key], `${at}.properties.${key}`, depth + 1);
        }
      }
    }
    if (node.items !== undefined) visit(node.items, `${at}.items`, depth + 1);
  };

  visit(schema, path, 0);
  return issues;
}

export type AnswerValidation = { ok: true; value: unknown } | { ok: false; error: string };

/** Validate a model answer against a pack schema and sanitize it. */
export function validateAnswer(schema: AnswerSchema, data: unknown): AnswerValidation {
  const structure = checkAnswerSchema(schema, 'schema');
  if (structure.length > 0) return { ok: false, error: structure[0].message };

  const visit = (node: Record<string, unknown>, value: unknown): AnswerValidation => {
    if (node.const !== undefined && value !== node.const) {
      return { ok: false, error: 'value does not match const' };
    }
    if (Array.isArray(node.enum)) {
      const hit = node.enum.some((item) => item === value);
      if (!hit) return { ok: false, error: `value is not one of ${JSON.stringify(node.enum)}` };
    }

    const type = node.type;
    if (type === 'object') {
      if (!isPlainObject(value)) return { ok: false, error: 'expected object' };
      const properties = isPlainObject(node.properties) ? node.properties : {};
      const required = Array.isArray(node.required) ? (node.required as string[]) : [];
      for (const name of required) {
        if (!Object.prototype.hasOwnProperty.call(value, name)) {
          return { ok: false, error: `missing required field "${name}"` };
        }
      }
      if (node.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!Object.prototype.hasOwnProperty.call(properties, key)) {
            return { ok: false, error: `unexpected field "${key}"` };
          }
        }
      }
      const clean: Record<string, unknown> = {};
      for (const key of Object.keys(properties)) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        const nested = visit(properties[key] as Record<string, unknown>, value[key]);
        if (!nested.ok) return { ok: false, error: `${key}: ${nested.error}` };
        clean[key] = nested.value;
      }
      return { ok: true, value: clean };
    }

    if (type === 'array') {
      if (!Array.isArray(value)) return { ok: false, error: 'expected array' };
      if (typeof node.maxItems === 'number' && value.length > node.maxItems) {
        return { ok: false, error: `array is longer than ${node.maxItems}` };
      }
      if (typeof node.minItems === 'number' && value.length < node.minItems) {
        return { ok: false, error: `array is shorter than ${node.minItems}` };
      }
      const items = isPlainObject(node.items) ? node.items : null;
      if (!items) return { ok: true, value: [...value] };
      const clean: unknown[] = [];
      for (const item of value) {
        const nested = visit(items, item);
        if (!nested.ok) return { ok: false, error: nested.error };
        clean.push(nested.value);
      }
      return { ok: true, value: clean };
    }

    if (type === 'string' || node.type === undefined) {
      if (typeof value !== 'string') return { ok: false, error: 'expected string' };
      if (typeof node.maxLength === 'number' && charLength(value) > node.maxLength) {
        return { ok: false, error: `string is longer than ${node.maxLength}` };
      }
      if (typeof node.minLength === 'number' && charLength(value) < node.minLength) {
        return { ok: false, error: `string is shorter than ${node.minLength}` };
      }
      return { ok: true, value };
    }

    if (type === 'integer') {
      if (!Number.isInteger(value)) return { ok: false, error: 'expected integer' };
      return checkRange(node, value as number);
    }

    if (type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value))
        return { ok: false, error: 'expected number' };
      return checkRange(node, value);
    }

    if (type === 'boolean') {
      if (typeof value !== 'boolean') return { ok: false, error: 'expected boolean' };
      return { ok: true, value };
    }

    return { ok: false, error: `unhandled schema type ${JSON.stringify(type)}` };
  };

  const checkRange = (node: Record<string, unknown>, value: number): AnswerValidation => {
    if (typeof node.minimum === 'number' && value < node.minimum) {
      return { ok: false, error: `value is below minimum ${node.minimum}` };
    }
    if (typeof node.maximum === 'number' && value > node.maximum) {
      return { ok: false, error: `value is above maximum ${node.maximum}` };
    }
    return { ok: true, value };
  };

  return visit(schema as Record<string, unknown>, data);
}
