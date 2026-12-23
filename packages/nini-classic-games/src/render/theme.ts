/** Dark base + one accent per family. No external fonts, no remote colours. */

export interface Palette {
  bg: string;
  panel: string;
  panelAlt: string;
  text: string;
  textDim: string;
  accent: string;
  accentSoft: string;
  ok: string;
  warn: string;
  danger: string;
  gridLine: string;
  cell: string;
  pieceA: string;
  pieceB: string;
  card: string;
  cardBack: string;
}

export const BASE: Omit<Palette, 'accent' | 'accentSoft'> = {
  bg: '#10131a',
  panel: '#171b24',
  panelAlt: '#1f2430',
  text: '#e8ecf4',
  textDim: '#8b93a7',
  ok: '#4ade80',
  warn: '#fbbf24',
  danger: '#f87171',
  gridLine: '#2b3242',
  cell: '#1c2230',
  pieceA: '#60a5fa',
  pieceB: '#f472b6',
  card: '#f8fafc',
  cardBack: '#334155',
};

export const FAMILY_ACCENT: Readonly<Record<string, string>> = {
  board: '#60a5fa',
  cards: '#f472b6',
  puzzle: '#a78bfa',
  arcade: '#34d399',
  word: '#fbbf24',
  casual: '#fb923c',
};

export function themeFor(family: string): Palette {
  const accent = FAMILY_ACCENT[family] ?? '#60a5fa';
  return { ...BASE, accent, accentSoft: `${accent}33` };
}

/**
 * Resolve a spec-supplied colour: a palette key (`pieceA`, `accent`, …) picks
 * the theme colour, anything else is passed through as a CSS colour. This is
 * how a GameSpec stays theme-independent while render owns the palette.
 */
export function resolveColor(color: string | undefined, fallback: string, palette: Palette): string {
  if (!color) return fallback;
  if (Object.prototype.hasOwnProperty.call(palette, color)) {
    return palette[color as keyof Palette];
  }
  return color;
}
