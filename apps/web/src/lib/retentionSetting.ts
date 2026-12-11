/**
 * T655 — the user's **local retention** setting (how long a transcript body may
 * stay on this machine).
 *
 * The policy itself lives in the package (`SyncPolicy.retentionMonths`), and
 * T654 resolves it **once, when the database opens**. This module owns the
 * other half: the preference, its three-layer validation, and the "next purge
 * uses the new number without a page reload" contract.
 *
 * T677 added the sibling **cache size cap** (`./cacheSetting`). The boot and
 * every eviction pass now read both through {@link syncPolicyInput} — one
 * assembly, so the two numbers cannot drift into separate code paths.
 *
 * ## The number line
 *
 *   - `'permanent'` — never evict a body by age. The size cap still applies:
 *     permanent retention that ignored the disk is a full disk.
 *   - `3 .. N` months — the supported range. **Below 3 is rejected, not
 *     clamped**: `resolveSyncPolicy` has a floor of 3 as a package-internal
 *     backstop, but silently turning "1 month" into "3 months" would be the UI
 *     lying about what the user asked for. The reject carries `minimum` so the
 *     copy can name the floor.
 *   - absent / non-numeric / `<= 0` — fall back to the product default (6) and
 *     say so (`fallback`), because a corrupt stored value must not silently
 *     disable eviction (`NaN` would) nor throw during boot.
 *
 * ## Storage
 *
 * `localStorage['nini.localRetention']`, following the existing convention
 * (`nini.theme`, `nini.web.lang`). A module-level mirror makes the value work
 * in the current page even when storage is unavailable (Safari private mode, a
 * node test), which is exactly the case where the settings dialog must still
 * take effect until reload.
 *
 * Nothing here imports the package: the console resolves nothing at runtime.
 */

import { cacheCapBytes, noteCacheFallback, readCacheCap } from './cacheSetting';

/** Months, or `'permanent'` — the same shape the package's `SyncRetention` has. */
export type RetentionValue = number | 'permanent';

/** `localStorage` key — same `nini.*` family as theme and language. */
export const RETENTION_STORAGE_KEY = 'nini.localRetention';

/** The "never evict by age" value. */
export const RETENTION_PERMANENT = 'permanent' as const;

/** Product default: six months (matches `SYNC_DEFAULT_RETENTION_MONTHS`). */
export const RETENTION_DEFAULT_MONTHS = 6;

/** Hard floor: anything below three months is rejected (T655 product call). */
export const RETENTION_MIN_MONTHS = 3;

/**
 * Why a value did not survive parsing. `null` = the value was used as given.
 *   - `'empty'`   — nothing stored / an empty string: the default, no problem.
 *   - `'invalid'` — stored, but not a number (or `<= 0`): fell back to the
 *     default, and the dialog says so (a diagnostic, not an error).
 */
export type RetentionFallback = null | 'empty' | 'invalid';

export type RetentionParse =
  | { ok: true; retention: RetentionValue; fallback: RetentionFallback }
  | { ok: false; reason: 'below-min'; minimum: number };

/** The two `localStorage` methods this module uses (a test fake is one object). */
export interface RetentionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The current page's value, so a storage-less browser still takes effect. */
let sessionValue: RetentionValue | null = null;
let warnedInvalid = false;

function storageOrNull(explicit?: RetentionStorage | null): RetentionStorage | null {
  if (explicit !== undefined) return explicit;
  try {
    return (globalThis as { localStorage?: RetentionStorage }).localStorage ?? null;
  } catch {
    // Access itself can throw (disabled storage) — a preference is optional.
    return null;
  }
}

/**
 * Parse one candidate value. **The reject lives here** (and is called by the
 * dialog and the store action before anything is written), so the package's
 * 3-month clamp is never the user-visible answer.
 */
export function parseRetention(raw: unknown): RetentionParse {
  if (raw === RETENTION_PERMANENT) return { ok: true, retention: 'permanent', fallback: null };

  if (typeof raw === 'string') {
    const text = raw.trim().toLowerCase();
    if (text === '') return { ok: true, retention: RETENTION_DEFAULT_MONTHS, fallback: 'empty' };
    if (text === RETENTION_PERMANENT) return { ok: true, retention: 'permanent', fallback: null };
    const numeric = Number(text);
    if (!Number.isFinite(numeric)) return invalidFallback();
    return parseMonths(numeric);
  }

  if (typeof raw === 'number') return parseMonths(raw);
  if (raw === null || raw === undefined) {
    return { ok: true, retention: RETENTION_DEFAULT_MONTHS, fallback: 'empty' };
  }
  return invalidFallback();
}

function parseMonths(value: number): RetentionParse {
  // `<= 0` is "no value" (a cleared number input), not "keep nothing": the
  // default is the documented answer, and it is announced.
  if (!Number.isFinite(value) || value <= 0) return invalidFallback();
  const months = Math.trunc(value);
  if (months < RETENTION_MIN_MONTHS) {
    return { ok: false, reason: 'below-min', minimum: RETENTION_MIN_MONTHS };
  }
  return { ok: true, retention: months, fallback: null };
}

function invalidFallback(): RetentionParse {
  return { ok: true, retention: RETENTION_DEFAULT_MONTHS, fallback: 'invalid' };
}

/** Canonical storage text: `'permanent'` or the month count as digits. */
export function encodeRetention(value: RetentionValue): string {
  return value === 'permanent' ? RETENTION_PERMANENT : String(value);
}

/**
 * The value in force for this page: the session mirror, then storage, then the
 * default. Never throws and never returns an invalid number — a corrupt stored
 * value is reported through `fallback` instead of being used.
 *
 * `configured` says whether the user actually chose something. It matters to
 * the purge: with no choice made, the layer's own (boot-injected) policy is
 * authoritative; an override is only applied once there is a setting to apply.
 */
export function readRetention(explicit?: RetentionStorage | null): {
  retention: RetentionValue;
  fallback: RetentionFallback;
  configured: boolean;
} {
  if (sessionValue !== null) {
    return { retention: sessionValue, fallback: null, configured: true };
  }

  let stored: string | null = null;
  try {
    stored = storageOrNull(explicit)?.getItem(RETENTION_STORAGE_KEY) ?? null;
  } catch {
    stored = null;
  }
  if (stored === null) {
    return { retention: RETENTION_DEFAULT_MONTHS, fallback: null, configured: false };
  }

  const parsed = parseRetention(stored);
  if (!parsed.ok) {
    // A stored value below the floor (written by an older build, or edited by
    // hand) is not a request the user just made: do not invent `3` (a number
    // they never chose) — use the default and report it as invalid so the
    // dialog can show the floor copy.
    return { retention: RETENTION_DEFAULT_MONTHS, fallback: 'invalid', configured: true };
  }
  return {
    retention: parsed.retention,
    fallback: parsed.fallback === 'invalid' ? 'invalid' : null,
    configured: true,
  };
}

/**
 * Validate **and** persist. A rejected value writes nothing (the dialog shows
 * the floor copy and leaves the previous setting in force).
 */
export function saveRetention(raw: unknown, explicit?: RetentionStorage | null): RetentionParse {
  const parsed = parseRetention(raw);
  if (!parsed.ok) return parsed;
  sessionValue = parsed.retention;
  try {
    storageOrNull(explicit)?.setItem(RETENTION_STORAGE_KEY, encodeRetention(parsed.retention));
  } catch {
    // Storage unavailable: the mirror above keeps this page correct; only the
    // preference does not survive a reload.
  }
  return parsed;
}

/** What the store hands back from `setLocalRetention` (the dialog renders it). */
export type RetentionSaveResult =
  | { ok: true; retention: RetentionValue }
  | { ok: false; reason: 'below-min'; minimum: number };

/**
 * One-time diagnostic for a stored value that had to be replaced. The dialog
 * also renders `fallback === 'invalid'` (the user can fix it there), so this is
 * the console half.
 */
export function noteRetentionFallback(fallback: RetentionFallback): void {
  if (fallback !== 'invalid' || warnedInvalid) return;
  warnedInvalid = true;
  console.warn(
    `[local retention] stored ${RETENTION_STORAGE_KEY} was invalid; using ${RETENTION_DEFAULT_MONTHS} months`,
  );
}

/**
 * The policy input the console hands to the layer. **One assembly for both
 * settings** (T655 retention + T677 cache cap): each value is read exactly
 * once, and a field is only present when the user actually chose something —
 * an unset field keeps the package's documented default.
 *
 * The boot injects this into `LocalBootDeps.syncPolicy`; every eviction pass
 * calls it again for the values in force *now*. Sharing this function is what
 * keeps "open the database" and "change a setting" from growing two slightly
 * different policies.
 */
export interface SyncPolicySettingsInput {
  retentionMonths?: RetentionValue;
  maxBytes?: number;
}

/** Injectable readers (tests count calls; the defaults are the real ones). */
export interface SyncPolicyReaders {
  readRetention?: typeof readRetention;
  readCacheCap?: typeof readCacheCap;
}

export function syncPolicyInput(
  readers: SyncPolicyReaders = {},
  storage?: RetentionStorage | null,
): SyncPolicySettingsInput {
  const readRetentionValue = readers.readRetention ?? readRetention;
  const readCacheValue = readers.readCacheCap ?? readCacheCap;

  const retentionSetting = readRetentionValue(storage);
  noteRetentionFallback(retentionSetting.fallback);
  const cacheSetting = readCacheValue(storage);
  noteCacheFallback(cacheSetting.fallback);

  const input: SyncPolicySettingsInput = {};
  if (retentionSetting.configured) input.retentionMonths = retentionSetting.retention;
  if (cacheSetting.configured) input.maxBytes = cacheCapBytes(cacheSetting.mib);
  return input;
}

/**
 * Historical name of {@link syncPolicyInput} (the boot call site and the
 * retention regression keep this spelling). Same function object, so the two
 * entry points can never disagree.
 */
export const retentionPolicyInput = syncPolicyInput;

/** Tests only: forget the session mirror and the one-time warning. */
export function resetRetentionForTests(): void {
  sessionValue = null;
  warnedInvalid = false;
}
