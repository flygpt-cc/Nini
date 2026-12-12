/**
 * Pure `{{var}}` substitution (§2.3: "prompt 模板只做固定占位符替换").
 *
 * There is no condition, loop, function call or expression — the scanner only
 * accepts a plain identifier. Every substituted value is stringified and
 * truncated, and the whole result is capped, so a 500-char variable can never
 * blow up a narration or prompt.
 */

import { LIMITS, type GameValue } from './types';

function takeChars(text: string, limit: number): string {
  const chars = [...text];
  return chars.length <= limit ? text : chars.slice(0, limit).join('');
}

function stringifyScalar(value: string | number | boolean): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export function stringifyValue(value: GameValue | undefined): string {
  if (value === undefined) return '';
  if (Array.isArray(value)) return value.map(stringifyScalar).join(',');
  return stringifyScalar(value);
}

export type TemplateExtras = Record<string, string | string[] | undefined>;

export function renderTemplate(
  text: string,
  vars: Record<string, GameValue>,
  extras: TemplateExtras = {},
): string {
  let out = '';
  let cursor = 0;
  for (;;) {
    const start = text.indexOf('{{', cursor);
    if (start === -1) {
      out += text.slice(cursor);
      break;
    }
    const end = text.indexOf('}}', start + 2);
    if (end === -1) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, start);
    const name = text.slice(start + 2, end);
    let value = '';
    if (Object.prototype.hasOwnProperty.call(extras, name)) {
      const extra = extras[name];
      value = Array.isArray(extra) ? extra.join(',') : (extra ?? '');
    } else if (Object.prototype.hasOwnProperty.call(vars, name)) {
      value = stringifyValue(vars[name]);
    }
    out += takeChars(value, LIMITS.renderedValue);
    cursor = end + 2;
  }
  return takeChars(out, LIMITS.renderedNarration);
}
