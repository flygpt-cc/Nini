/**
 * Nini design tokens — "body-modification archive" shell.
 *
 * Pure black ground, near-black surfaces, cold white text, and *zero* accent
 * colour. Indigo exists only for focus / selection / links; mint exists only
 * for the "connected" status dot. Everything else is border + whitespace.
 */

export const colors = {
  /** app ground */
  bg: '#000000',
  /** cards, bubbles, tool cards, bars */
  surface: '#0A0A0A',
  /** header bars / composer that sit above the ground */
  elevated: '#101010',
  /** pressed & selected rows, active segment */
  selected: '#161616',
  /** hairline dividers */
  line: '#1A1A1A',
  /** emphasis borders (approval card, demo card, user bubble) */
  lineStrong: '#2A2A2A',

  /** body copy */
  text: '#E0E0E0',
  /** secondary copy */
  muted: '#8A8A8A',
  /** tertiary copy: meta, timestamps, hints */
  faint: '#5A5A5A',

  /** ONLY: focus border, selected-item rail */
  indigo: '#5B5BF5',
  /**
   * Link label on near-black. Same indigo hue, lifted just enough to clear
   * 4.5:1 (5.6:1 on surface) — `indigo` alone lands at 4.0:1 as text.
   */
  indigoText: '#7575FF',
  /** ONLY: "connected" status dot */
  mint: '#3DDC97',

  error: '#C25B5B',
  warn: '#C9A227',

  /** solid primary action: cold white ground, black label */
  primary: '#E0E0E0',
  onPrimary: '#000000',

  /** code blocks / raw payloads */
  codeBg: '#0A0A0A',
  /** inline code & small chips */
  inlineCodeBg: '#141414',
} as const;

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
