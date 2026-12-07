/**
 * Theme tokens — dark ("body-modification archive") and light ("paper archive").
 *
 * Both palettes expose the *same* keys so every component can be written once
 * against `Palette` and re-render on switch. The archive rules do not change
 * with the theme:
 *
 *   indigo  → focus border / selected rail / link label, nothing else
 *   mint    → the "connected" status dot, nothing else
 *   primary → solid action ground (white in dark, near-black in light)
 *
 * Pure module: no React, no `react-native` import, so the node tests compile it
 * directly with `tsc`.
 */

export interface Palette {
  /** app ground */
  bg: string;
  /** cards, bubbles, tool cards, bars */
  surface: string;
  /** header bars / composer that sit above the ground */
  elevated: string;
  /** pressed & selected rows, active segment */
  selected: string;
  /** hairline dividers */
  line: string;
  /** emphasis borders (approval card, demo card, user bubble) */
  lineStrong: string;

  /** body copy */
  text: string;
  /** secondary copy */
  muted: string;
  /** tertiary copy: meta, timestamps, hints */
  faint: string;

  /** ONLY: focus border, selected-item rail */
  indigo: string;
  /** Link label; lifted so it clears 4.5:1 as text on the ground. */
  indigoText: string;
  /** ONLY: "connected" status dot */
  mint: string;

  error: string;
  warn: string;
  /** §4 `denied`: a refusal is not a failure — softer ink than `error`. */
  errorMuted: string;
  /** §4 `approved`: a live-only trace, never alarm-coloured. */
  successMuted: string;

  /** solid primary action ground */
  primary: string;
  onPrimary: string;

  /** code blocks / raw payloads */
  codeBg: string;
  /** inline code & small chips */
  inlineCodeBg: string;
}

/**
 * Dark — pure black ground, near-black surfaces, cold white text, zero accent.
 * Unchanged from the pre-theme build, so the default look is byte-identical.
 */
export const darkColors: Palette = {
  bg: '#000000',
  surface: '#0A0A0A',
  elevated: '#101010',
  selected: '#161616',
  line: '#1A1A1A',
  lineStrong: '#2A2A2A',

  text: '#E0E0E0',
  muted: '#8A8A8A',
  faint: '#5A5A5A',

  indigo: '#5B5BF5',
  // Same hue as `indigo`, lifted to 5.7:1 on `surface` (4.0:1 alone).
  indigoText: '#7575FF',
  mint: '#3DDC97',

  error: '#C25B5B',
  warn: '#C9A227',
  errorMuted: '#8E6363',
  successMuted: '#4C8A6F',

  primary: '#E0E0E0',
  onPrimary: '#000000',

  codeBg: '#0A0A0A',
  inlineCodeBg: '#141414',
};

/**
 * Light — paper archive. Warm off-white ground, white cards, 16.7:1 body copy.
 * Contrast (relative luminance, WCAG 2.1): body 16.7:1 on `bg` / 18.4:1 on
 * `surface`; secondary (`muted`) 5.8:1 / 6.4:1. Measured in
 * `scripts/theme.test.mjs`, which fails the build if a token regresses.
 */
export const lightColors: Palette = {
  bg: '#F4F4F0',
  surface: '#FFFFFF',
  elevated: '#FFFFFF',
  selected: '#EFEFE9',
  line: '#D8D8D2',
  lineStrong: '#C4C4BC',

  text: '#141414',
  muted: '#5F5F5F',
  faint: '#7A7A74',

  indigo: '#4B4BE0',
  indigoText: '#3F3FCF',
  mint: '#12A150',

  error: '#A33B3B',
  warn: '#8A6D00',
  errorMuted: '#8C6666',
  successMuted: '#2E7A57',

  primary: '#141414',
  onPrimary: '#FFFFFF',

  codeBg: '#EFEFE9',
  inlineCodeBg: '#E7E7E0',
};

/** What the user picked. `system` follows the OS appearance. */
export type ThemePref = 'system' | 'light' | 'dark';

/** What is actually painted. */
export type ResolvedTheme = 'light' | 'dark';

export const THEME_PREFS: readonly ThemePref[] = ['system', 'light', 'dark'] as const;

export const DEFAULT_PREF: ThemePref = 'system';

/** Anything we do not recognise (legacy value, corrupt storage) falls back. */
export function parsePref(value: unknown): ThemePref {
  return value === 'light' || value === 'dark' || value === 'system' ? value : DEFAULT_PREF;
}

/** `system` → whatever `useColorScheme()` said; an unknown system value → dark. */
export function resolveTheme(
  pref: ThemePref,
  system: ResolvedTheme | null | undefined,
): ResolvedTheme {
  if (pref === 'light' || pref === 'dark') return pref;
  return system === 'light' ? 'light' : 'dark';
}

export function paletteFor(resolved: ResolvedTheme): Palette {
  return resolved === 'light' ? lightColors : darkColors;
}

/**
 * One press of the header button: land on the *opposite* of what is on screen,
 * as an explicit choice (leaving `system` is intentional — otherwise the button
 * would look broken to a user on a system that keeps returning the same value).
 */
export function togglePref(pref: ThemePref, system: ResolvedTheme | null | undefined): ThemePref {
  return resolveTheme(pref, system) === 'dark' ? 'light' : 'dark';
}

/** Settings-panel cycle: system → light → dark → system. */
export function cyclePref(pref: ThemePref): ThemePref {
  if (pref === 'system') return 'light';
  if (pref === 'light') return 'dark';
  return 'system';
}

// ---------------------------------------------------------------------------
// Contrast (WCAG 2.1) — used by the test and by `docs` figures.
// ---------------------------------------------------------------------------

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** `#RRGGBB` (or `#RGB`) → relative luminance 0..1. Throws on a bad token. */
export function relativeLuminance(hex: string): number {
  const body = hex.startsWith('#') ? hex.slice(1) : hex;
  const full =
    body.length === 3
      ? body
          .split('')
          .map((c) => c + c)
          .join('')
      : body;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) throw new Error(`invalid hex colour: ${hex}`);
  const r = channel(parseInt(full.slice(0, 2), 16));
  const g = channel(parseInt(full.slice(2, 4), 16));
  const b = channel(parseInt(full.slice(4, 6), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two opaque colours (1..21). */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

export const radius = {
  sm: 8,
  md: 12,
  lg: 16,
  pill: 999,
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
} as const;

export const mono = 'Menlo';
