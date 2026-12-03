/**
 * Entry (cold-start) motion spec — the numbers from `docs/brand/MOTION.md`.
 *
 * Kept as a pure module (no React, no `react-native`) so `scripts/launch.test.mjs`
 * can compile it with the workspace `tsc` and assert that the code and the brand
 * document agree. `EntryOverlay.tsx` is the only consumer.
 */

/** Cold-start timeline in milliseconds, relative to the overlay becoming visible. */
export const ENTRY_TIMELINE = {
  /** mark tile: 0 → 160 ms, 92% → 100% scale, 0 → 1 opacity. */
  markStart: 0,
  markDuration: 160,
  /** wordmark `n i n i` fades in under the mark: 120 → 280 ms. */
  wordmarkStart: 120,
  wordmarkDuration: 160,
  /** one indigo scan line sweeps the wordmark once: 280 → 460 ms. */
  scanStart: 280,
  scanDuration: 180,
  /** hold: 460 ms until the dissolve starts. */
  holdStart: 460,
  /** overlay dissolves: 600 → 720 ms. */
  dissolveStart: 600,
  dissolveDuration: 120,
} as const;

/** End of the entry: 600 ms dissolve start + 120 ms dissolve. */
export const ENTRY_TOTAL_MS = ENTRY_TIMELINE.dissolveStart + ENTRY_TIMELINE.dissolveDuration;

/** Reduced motion: one opacity fade in, a short hold, one fade out. No scale, no sweep. */
export const REDUCED_FADE_MS = 120;
export const REDUCED_HOLD_MS = 360;
export const REDUCED_TOTAL_MS = REDUCED_FADE_MS * 2 + REDUCED_HOLD_MS;

/** A tap anywhere skips: the overlay is gone within this budget. */
export const SKIP_FADE_MS = 150;

/**
 * One mark, three scales; indigo only for the sweep, mint only for the dot in
 * the mark asset itself. Ground and wordmark colour follow the theme, the two
 * accents never do.
 */
export const LAUNCH_PALETTE = {
  darkGround: '#000000',
  lightGround: '#F4F4F0',
  indigo: '#5B5BF5',
  mint: '#3DDC97',
} as const;

export type ResolvedThemeName = 'dark' | 'light';

/** Ground behind the mark; matches the native splash (`SplashBackground`). */
export function groundColor(resolved: ResolvedThemeName): string {
  return resolved === 'light' ? LAUNCH_PALETTE.lightGround : LAUNCH_PALETTE.darkGround;
}

export interface EntryStep {
  key: 'mark' | 'wordmark' | 'scan' | 'hold' | 'dissolve' | 'fadeIn' | 'reducedHold' | 'fadeOut';
  start: number;
  duration: number;
}

/**
 * The animation plan, derived from the timeline above.
 *
 * Normal: mark (0), wordmark (120), scan (280), hold (460), dissolve (600).
 * Reduced motion collapses all of that into fade in / hold / fade out.
 */
export function entryPlan(reduced: boolean): EntryStep[] {
  if (reduced) {
    return [
      { key: 'fadeIn', start: 0, duration: REDUCED_FADE_MS },
      { key: 'reducedHold', start: REDUCED_FADE_MS, duration: REDUCED_HOLD_MS },
      {
        key: 'fadeOut',
        start: REDUCED_FADE_MS + REDUCED_HOLD_MS,
        duration: REDUCED_FADE_MS,
      },
    ];
  }
  return [
    { key: 'mark', start: ENTRY_TIMELINE.markStart, duration: ENTRY_TIMELINE.markDuration },
    {
      key: 'wordmark',
      start: ENTRY_TIMELINE.wordmarkStart,
      duration: ENTRY_TIMELINE.wordmarkDuration,
    },
    { key: 'scan', start: ENTRY_TIMELINE.scanStart, duration: ENTRY_TIMELINE.scanDuration },
    {
      key: 'hold',
      start: ENTRY_TIMELINE.holdStart,
      duration: ENTRY_TIMELINE.dissolveStart - ENTRY_TIMELINE.holdStart,
    },
    {
      key: 'dissolve',
      start: ENTRY_TIMELINE.dissolveStart,
      duration: ENTRY_TIMELINE.dissolveDuration,
    },
  ];
}

/**
 * Raw value of the `splash` query parameter in a launch URL, or `null` when the
 * URL has none. Deliberately hand-rolled: `URL`/`URLSearchParams` are not
 * guaranteed on Hermes, and the only caller needs one key.
 */
export function splashParam(url: string | null | undefined): string | null {
  if (!url) return null;
  const queryStart = url.indexOf('?');
  if (queryStart === -1) return null;
  const hashStart = url.indexOf('#', queryStart);
  const query = url.slice(queryStart + 1, hashStart === -1 ? undefined : hashStart);
  for (const pair of query.split('&')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    const key = eq === -1 ? pair : pair.slice(0, eq);
    if (key !== 'splash') continue;
    if (eq === -1) return '';
    try {
      return decodeURIComponent(pair.slice(eq + 1));
    } catch {
      return pair.slice(eq + 1);
    }
  }
  return null;
}

/** `?splash=0` on a deep link disables the entry overlay. */
export function splashDisabledByUrl(url: string | null | undefined): boolean {
  return splashParam(url) === '0';
}

/**
 * Master switch: `EXPO_PUBLIC_NINI_SPLASH=0` at bundle time, or `?splash=0` on
 * the launch URL. Anything else (unset, `1`, junk) keeps the overlay on.
 */
export function splashDisabled(
  envValue: string | null | undefined,
  initialUrl: string | null | undefined,
): boolean {
  return envValue === '0' || splashDisabledByUrl(initialUrl);
}
