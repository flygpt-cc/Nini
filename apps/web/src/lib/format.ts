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
 * One-line argument summary for a tool card header (≤ `limit` characters).
 * Empty-ish arguments return `''` so the header does not render a blank line.
 */
export function toolArgSummary(value: unknown, limit = 80): string {
  if (value === undefined || value === null) return '';
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const preferred = ['command', 'cmd', 'path', 'file', 'pattern', 'query', 'url']
      .map((key) => record[key])
      .find((item) => typeof item === 'string' || typeof item === 'number');
    if (preferred !== undefined) {
      text = String(preferred);
    } else {
      try {
        text = JSON.stringify(value);
      } catch {
        text = String(value);
      }
    }
  } else {
    text = String(value);
  }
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
