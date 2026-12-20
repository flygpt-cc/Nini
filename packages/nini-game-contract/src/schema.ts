/**
 * `configSchema` — the only keys a remote config / local override may touch.
 *
 * Design §6.2: remote config changes declared keys (numbers / level rotation /
 * theme / switches / announcements), never logic. A value outside the declared
 * type or range is skipped with a warning, not coerced.
 */

import { CONFIG_KEY_PATTERN, PACK_LIMITS } from './limits';
import { issue, isPlainObject, type Issue } from './result';

export const CONFIG_KEY_TYPES = ['int', 'float', 'bool', 'string', 'enum'] as const;
export type ConfigKeyType = (typeof CONFIG_KEY_TYPES)[number];

export interface ConfigKeyDecl {
  type: ConfigKeyType;
  min?: number;
  max?: number;
  maxLength?: number;
  enum?: string[];
  default?: unknown;
}

export type ConfigSchema = Record<string, ConfigKeyDecl>;

export function isValidConfigKey(key: string): boolean {
  return key.length > 0 && key.length <= 64 && CONFIG_KEY_PATTERN.test(key);
}

/** Returns `null` when valid, otherwise a human-readable reason. */
export function configValueError(decl: ConfigKeyDecl, value: unknown): string | null {
  switch (decl.type) {
    case 'int': {
      if (typeof value !== 'number' || !Number.isInteger(value)) return 'expected integer';
      if (decl.min !== undefined && value < decl.min) return `below min ${decl.min}`;
      if (decl.max !== undefined && value > decl.max) return `above max ${decl.max}`;
      return null;
    }
    case 'float': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'expected finite number';
      if (decl.min !== undefined && value < decl.min) return `below min ${decl.min}`;
      if (decl.max !== undefined && value > decl.max) return `above max ${decl.max}`;
      return null;
    }
    case 'bool':
      return typeof value === 'boolean' ? null : 'expected boolean';
    case 'string': {
      if (typeof value !== 'string') return 'expected string';
      const limit = decl.maxLength ?? 512;
      if (value.length > limit) return `string longer than ${limit}`;
      return null;
    }
    case 'enum': {
      if (typeof value !== 'string') return 'expected string enum value';
      return (decl.enum ?? []).includes(value) ? null : 'not in enum';
    }
    default:
      return 'unknown schema type';
  }
}

export function validateConfigSchema(schema: unknown): { ok: boolean; issues: Issue[]; value?: ConfigSchema } {
  const issues: Issue[] = [];
  if (!isPlainObject(schema)) {
    return { ok: false, issues: [issue('configSchema', 'must be an object')] };
  }
  const entries = Object.entries(schema);
  if (entries.length > PACK_LIMITS.maxConfigKeys) {
    issues.push(
      issue(
        'configSchema',
        `declares ${entries.length} keys, limit is ${PACK_LIMITS.maxConfigKeys}`,
        'too_many_keys',
      ),
    );
  }
  const cleaned: ConfigSchema = {};
  for (const [key, raw] of entries) {
    const path = `configSchema.${key}`;
    if (!isValidConfigKey(key)) {
      issues.push(issue(path, 'invalid config key', 'bad_key'));
      continue;
    }
    if (!isPlainObject(raw)) {
      issues.push(issue(path, 'declaration must be an object'));
      continue;
    }
    const decl = raw as Record<string, unknown>;
    if (!CONFIG_KEY_TYPES.includes(decl.type as ConfigKeyType)) {
      issues.push(issue(`${path}.type`, `type must be one of ${CONFIG_KEY_TYPES.join('|')}`));
      continue;
    }
    const normalized: ConfigKeyDecl = { type: decl.type as ConfigKeyType };
    for (const bound of ['min', 'max'] as const) {
      if (decl[bound] !== undefined) {
        if (typeof decl[bound] !== 'number' || !Number.isFinite(decl[bound])) {
          issues.push(issue(`${path}.${bound}`, 'must be a finite number'));
        } else {
          normalized[bound] = decl[bound] as number;
        }
      }
    }
    if (
      normalized.min !== undefined &&
      normalized.max !== undefined &&
      normalized.min > normalized.max
    ) {
      issues.push(issue(path, 'min is greater than max'));
    }
    if (decl.maxLength !== undefined) {
      if (typeof decl.maxLength !== 'number' || !Number.isInteger(decl.maxLength) || decl.maxLength < 1) {
        issues.push(issue(`${path}.maxLength`, 'must be a positive integer'));
      } else {
        normalized.maxLength = decl.maxLength;
      }
    }
    if (normalized.type === 'enum') {
      if (!Array.isArray(decl.enum) || decl.enum.length === 0 || decl.enum.length > 64) {
        issues.push(issue(`${path}.enum`, 'enum needs 1–64 string values'));
      } else if (!decl.enum.every((item) => typeof item === 'string' && item.length <= 64)) {
        issues.push(issue(`${path}.enum`, 'enum values must be strings (≤64 chars)'));
      } else {
        normalized.enum = decl.enum as string[];
      }
    }
    if (decl.default !== undefined) {
      const error = configValueError(normalized, decl.default);
      if (error) issues.push(issue(`${path}.default`, `invalid default: ${error}`));
      else normalized.default = decl.default;
    }
    cleaned[key] = normalized;
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, issues: [], value: cleaned };
}

export function validateConfigDefaults(
  schema: ConfigSchema,
  defaults: unknown,
): { ok: boolean; issues: Issue[]; value: Record<string, unknown> } {
  const issues: Issue[] = [];
  const values: Record<string, unknown> = {};
  if (defaults === undefined) return { ok: true, issues: [], value: values };
  if (!isPlainObject(defaults)) {
    return { ok: false, issues: [issue('configDefaults', 'must be an object')], value: {} };
  }
  for (const [key, value] of Object.entries(defaults)) {
    const decl = schema[key];
    if (!decl) {
      issues.push(issue(`configDefaults.${key}`, 'key is not declared in configSchema', 'unknown_key'));
      continue;
    }
    const error = configValueError(decl, value);
    if (error) {
      issues.push(issue(`configDefaults.${key}`, error, 'invalid_value'));
      continue;
    }
    values[key] = value;
  }
  return { ok: issues.length === 0, issues, value: values };
}
