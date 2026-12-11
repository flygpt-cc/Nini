/**
 * T677 — the user's **local cache size cap** (how many MiB of transcript this
 * machine may keep).
 *
 * Same shape as `./retentionSetting`: the policy field itself belongs to the
 * package (`SyncPolicy.maxBytes`), which is resolved **once, when the database
 * opens**; this module owns the preference, its validation, and the "the next
 * purge uses the new number without a page reload" contract.
 *
 * ## The number line
 *
 *   - `256 .. ∞` MiB — the supported range. **Below 256 is rejected, not
 *     clamped**: `resolveSyncPolicy` deliberately stays permissive (the
 *     eviction tests force a sweep with `maxBytes: 1`), so the floor belongs to
 *     the layer that reads a number typed by a user. The reject carries
 *     `minimum` so the copy can name the floor.
 *   - **No upper bound.** A machine with a large disk may keep whatever it
 *     wants; a browser still hits the origin quota first, and diagnostics say
 *     so rather than pretending the ceiling was ours.
 *   - absent / non-numeric / `<= 0` — fall back to the product default
 *     (1024 MiB = 1 GiB) and say so (`fallback`), because a corrupt stored
 *     value must not silently disable eviction (`NaN` would) nor throw during
 *     boot.
 *
 * ## Storage
 *
 * `localStorage['nini.localCacheMb']`, a decimal integer string of MiB — same
 * `nini.*` family as theme, language and retention. A module-level mirror makes
 * the value work in the current page even when storage is unavailable (Safari
 * private mode, a node test), which is exactly the case where the settings page
 * must still take effect until reload.
 *
 * Nothing here imports the package: the constants below are pinned against
 * `SYNC_DEFAULT_MAX_BYTES` / `SYNC_MIN_MAX_BYTES` by
 * `scripts/cache-setting.test.mjs`, so the two numbers cannot drift silently.
 */

import type { RetentionStorage } from './retentionSetting';

/** `localStorage` key — same `nini.*` family as theme and language. */
export const CACHE_STORAGE_KEY = 'nini.localCacheMb';

/** Product default: 1024 MiB = 1 GiB (matches `SYNC_DEFAULT_MAX_BYTES`). */
export const CACHE_DEFAULT_MIB = 1024;

/** Hard floor: anything below 256 MiB is rejected (matches `SYNC_MIN_MAX_BYTES`). */
export const CACHE_MIN_MIB = 256;

/** One MiB in bytes (the package's unit for `maxBytes`). */
const MIB_BYTES = 1024 * 1024;

/**
 * Why a value did not survive parsing. `null` = the value was used as given.
 *   - `'empty'`   — nothing stored / an empty string: the default, no problem.
 *   - `'invalid'` — stored, but not a number (or `<= 0`): fell back to the
 *     default, and the settings row says so (a diagnostic, not an error).
 */
export type CacheFallback = null | 'empty' | 'invalid';

export type CacheParse =
  | { ok: true; mib: number; fallback: CacheFallback }
  | { ok: false; reason: 'below-min'; minimum: number };

/** What the store hands back from `setLocalCacheCap` (the settings page renders it). */
export type CacheSaveResult =
  | { ok: true; mib: number }
  | { ok: false; reason: 'below-min'; minimum: number };

/** The current page's value, so a storage-less browser still takes effect. */
let sessionValue: number | null = null;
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
 * settings page and the store action before anything is written), so the
 * package's permissive resolver is never the user-visible answer.
 *
 * Accepted spellings: `1024`, `'1024'`, `'1024 MiB'`, `'1024mb'`, `'1 GiB'`.
 * A bare number is MiB; `gb` / `gib` is converted (`1 GiB` → 1024 MiB). A
 * decimal is truncated (`1024.7` → 1024) so the stored value is an integer.
 */
export function parseCacheCap(raw: unknown): CacheParse {
  if (typeof raw === 'string') {
    const text = raw.trim().toLowerCase();
    if (text === '') return { ok: true, mib: CACHE_DEFAULT_MIB, fallback: 'empty' };
    return parseText(text);
  }

  if (typeof raw === 'number') return parseMib(raw);
  if (raw === null || raw === undefined) {
    return { ok: true, mib: CACHE_DEFAULT_MIB, fallback: 'empty' };
  }
  return invalidFallback();
}

function parseText(text: string): CacheParse {
  // A number with an optional unit suffix. Anything else (`abc`, `3x`) is a
  // corrupt value, not a zero — it falls back and is announced as such.
  const match = /^(-?(?:\d+\.?\d*|\.\d+))\s*([a-z]*)$/.exec(text);
  if (!match) return invalidFallback();
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return invalidFallback();
  const unit = match[2];
  if (unit === '' || unit === 'm' || unit === 'mb' || unit === 'mib') return parseMib(value);
  // `'1 GiB'` is the one other unit people type; convert so it is not a
  // mysterious fallback when the hint says "1 GiB".
  if (unit === 'g' || unit === 'gb' || unit === 'gib') return parseMib(value * 1024);
  return invalidFallback();
}

function parseMib(value: number): CacheParse {
  // `<= 0` is "no value" (a cleared number input), not "keep nothing": the
  // default is the documented answer, and it is announced.
  if (!Number.isFinite(value) || value <= 0) return invalidFallback();
  const mib = Math.trunc(value);
  if (mib < CACHE_MIN_MIB) {
    return { ok: false, reason: 'below-min', minimum: CACHE_MIN_MIB };
  }
  // No upper bound: a large disk may keep whatever the user asks for.
  return { ok: true, mib, fallback: null };
}

function invalidFallback(): CacheParse {
  return { ok: true, mib: CACHE_DEFAULT_MIB, fallback: 'invalid' };
}

/** Canonical storage text: the MiB count as digits. */
export function encodeCacheCap(mib: number): string {
  return String(mib);
}

/** MiB → the package's `maxBytes` unit. */
export function cacheCapBytes(mib: number): number {
  return mib * MIB_BYTES;
}

/**
 * The value in force for this page: the session mirror, then storage, then the
 * default. Never throws and never returns an invalid number — a corrupt stored
 * value is reported through `fallback` instead of being used.
 *
 * `configured` says whether the user actually chose something. With no choice
 * made the layer's own (boot-injected) policy is authoritative; an override is
 * only applied once there is a setting to apply.
 */
export function readCacheCap(explicit?: RetentionStorage | null): {
  mib: number;
  fallback: CacheFallback;
  configured: boolean;
} {
  if (sessionValue !== null) {
    return { mib: sessionValue, fallback: null, configured: true };
  }

  let stored: string | null = null;
  try {
    stored = storageOrNull(explicit)?.getItem(CACHE_STORAGE_KEY) ?? null;
  } catch {
    stored = null;
  }
  if (stored === null) {
    return { mib: CACHE_DEFAULT_MIB, fallback: null, configured: false };
  }

  const parsed = parseCacheCap(stored);
  if (!parsed.ok) {
    // A stored value below the floor (written by an older build, or edited by
    // hand) is not a request the user just made: do not invent `256` (a number
    // they never chose) — use the default and report it as invalid so the row
    // can show the floor copy.
    return { mib: CACHE_DEFAULT_MIB, fallback: 'invalid', configured: true };
  }
  return {
    mib: parsed.mib,
    fallback: parsed.fallback === 'invalid' ? 'invalid' : null,
    configured: true,
  };
}

/**
 * Validate **and** persist. A rejected value writes nothing (the settings row
 * shows the floor copy and leaves the previous setting in force).
 */
export function saveCacheCap(raw: unknown, explicit?: RetentionStorage | null): CacheParse {
  const parsed = parseCacheCap(raw);
  if (!parsed.ok) return parsed;
  sessionValue = parsed.mib;
  try {
    storageOrNull(explicit)?.setItem(CACHE_STORAGE_KEY, encodeCacheCap(parsed.mib));
  } catch {
    // Storage unavailable: the mirror above keeps this page correct; only the
    // preference does not survive a reload.
  }
  return parsed;
}

/**
 * One-time diagnostic for a stored value that had to be replaced. The settings
 * row also renders `fallback === 'invalid'` (the user can fix it there), so this
 * is the console half.
 */
export function noteCacheFallback(fallback: CacheFallback): void {
  if (fallback !== 'invalid' || warnedInvalid) return;
  warnedInvalid = true;
  console.warn(
    `[local cache] stored ${CACHE_STORAGE_KEY} was invalid; using ${CACHE_DEFAULT_MIB} MiB`,
  );
}

/** Tests only: forget the session mirror and the one-time warning. */
export function resetCacheForTests(): void {
  sessionValue = null;
  warnedInvalid = false;
}
