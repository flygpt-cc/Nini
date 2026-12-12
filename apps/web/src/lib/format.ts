/** Small presentational helpers shared by the views. */

import { t } from './i18n';

export function timeAgo(iso: string): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return '';
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return t('time.justNow');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t('time.minutes', { n: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('time.hours', { n: hours });
  const days = Math.round(hours / 24);
  if (days < 30) return t('time.days', { n: days });
  return new Date(timestamp).toLocaleDateString();
}

/**
 * Local 24h clock for a timeline row (`10:32`). Kept manual instead of
 * `toLocaleTimeString` so the format never depends on the browser locale
 * (a `zh` console on an `en` machine still shows `10:32`, not `10:32 AM`).
 */
export function formatClock(iso: string): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return '';
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function prettyJSON(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Keys that make a readable one-line summary, most useful first. The order is
 * deliberate: a `bash` input carries both `command` and `description`, and the
 * command is what the user scans for; a `task`/`subagent` input has no command,
 * so its `description` (the delegated job) is the line that answers "what is
 * this call doing?".
 *
 * `questions` is not a scalar: the recursive lookup reaches into the first
 * question object, so a `question` tool reads 「要不要…」 instead of a JSON blob.
 */
const SUMMARY_KEYS = [
  'command',
  'cmd',
  'path',
  'file_path',
  'filePath',
  'file',
  'target',
  'pattern',
  'query',
  'url',
  'description',
  'question',
  'header',
  'label',
  'title',
  'name',
  'agent',
  'id',
  'prompt',
  'text',
  'code',
  'questions',
];

/**
 * Reduce an argument value to its most human-readable piece. Objects are read
 * through {@link SUMMARY_KEYS}; arrays through their first non-empty item. Only
 * the top level may fall back to a compact `key: value · key: value`, so a
 * nested object cannot smuggle a long JSON blob into the header.
 */
function summarizeValue(value: unknown, depth: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = summarizeValue(item, depth + 1).trim();
      if (text) return text;
    }
    return '';
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of SUMMARY_KEYS) {
      const text = summarizeValue(record[key], depth + 1).trim();
      if (text) return text;
    }
    if (depth > 0) return '';
    // Unknown shape (an MCP tool's own arguments): a couple of scalars beat a
    // `{"a":1,"b":2}` dump, which is what the header used to show.
    const pairs: string[] = [];
    for (const [key, item] of Object.entries(record)) {
      if (typeof item === 'string' && item.trim()) pairs.push(`${key}: ${item.trim()}`);
      else if (typeof item === 'number' || typeof item === 'boolean') pairs.push(`${key}: ${item}`);
      if (pairs.length >= 3) break;
    }
    return pairs.join(' · ');
  }
  return String(value);
}

/**
 * One-line argument summary for a tool card header (≤ `limit` characters).
 * Empty-ish arguments return `''` so the header does not render a blank line.
 * Long strings / multi-line arguments collapse to one truncated line; a JSON
 * blob is never the fallback when any readable value exists.
 */
export function toolArgSummary(value: unknown, limit = 80): string {
  if (value === undefined || value === null) return '';
  const text = summarizeValue(value, 0);
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat || flat === '{}' || flat === '[]') return '';
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** `1000000` → `1M`, `384000` → `384K`; missing/zero → `—`. */
export function formatTokens(value?: number | null): string {
  if (!value || value <= 0) return '—';
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}
