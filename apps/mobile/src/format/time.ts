/**
 * Date / number formatting for the mobile UI (pure, unit-tested).
 *
 * Everything here follows the **UI language**, not the device locale: a Chinese
 * console on an English phone still prints `2026年12月3日`, and an English one on
 * a Chinese phone prints `Dec 3, 2026`. That is the point of an in-app language
 * switch — timestamps belong to the copy, not to the phone.
 *
 * Kept out of `store/selectors.ts` so the node tests can compile it without the
 * protocol types (`@nini/sdk-ts`).
 */

import { getLocale, t } from '../i18n';

/** `en-US` / `zh-CN`, driven by the active language. */
function locale(): string {
  return getLocale();
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Locale-aware integer formatting (`1,234`); plain `String` if Intl is missing. */
export function formatNumber(value: number): string {
  try {
    return new Intl.NumberFormat(locale()).format(value);
  } catch {
    return String(value);
  }
}

/** `2026-12-03` → `2026年12月3日` / `Dec 3, 2026`; a non-key is returned as-is. */
export function formatDayKey(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  try {
    return new Intl.DateTimeFormat(locale(), {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(date);
  } catch {
    return day;
  }
}

/** "14:07" for today (24h, locale-neutral), a localised date otherwise. */
export function formatStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === now.toDateString()) return clock;
  try {
    return new Intl.DateTimeFormat(locale(), {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${clock}`;
  }
}

/**
 * Timeline stamp: relative for anything recent (「刚刚」/「1 分钟前」 vs
 * `just now` / `1 min ago`), the 24h clock for the rest of today, then the
 * locale date — the language is applied on every render because the caller
 * re-renders on `useLang()`.
 */
export function formatRelative(iso: string, now: number = Date.now()): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return '';
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) return t('time.justNow');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('time.minutes', { n: formatNumber(minutes) });
  const sameDay = new Date(timestamp).toDateString() === new Date(now).toDateString();
  if (sameDay) return formatStamp(iso);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('time.hours', { n: formatNumber(hours) });
  const days = Math.floor(hours / 24);
  if (days < 30) return t('time.days', { n: formatNumber(days) });
  return formatStamp(iso);
}

/**
 * "How long ago" for a one-off timestamp such as the import status: 刚刚 /
 * N 分钟前 / N 小时前 / N 天前, then a local date once it is more than a week
 * old. Unlike `formatRelative` there is no 24h-clock shortcut — `14:07` says
 * *when*, not *how long ago* — and the day window is a week, matching the
 * copy「上次导入 2 小时前」(QA 2026-12-10, P3: this panel used to print the raw
 * `2026-12-04T14:25:23.993499+00:00`).
 *
 * A missing or unparseable value returns `—`; it never throws and never
 * renders `Invalid Date`.
 */
export function formatElapsed(iso: string | null | undefined, now: number = Date.now()): string {
  const timestamp = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(timestamp)) return '—';
  // A clock skew (event in the future) reads as "just now", never as "-3 分钟前".
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) return t('time.justNow');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('time.minutes', { n: formatNumber(minutes) });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('time.hours', { n: formatNumber(hours) });
  const days = Math.floor(hours / 24);
  if (days <= 7) return t('time.days', { n: formatNumber(days) });
  try {
    return new Intl.DateTimeFormat(locale(), {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(new Date(timestamp));
  } catch {
    const date = new Date(timestamp);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
}
