/**
 * Public surface of the theme layer.
 *
 * `import { radius, spacing, mono, useTheme } from '../theme'` — the layout
 * constants never change with the theme, only `colors` does.
 */

export {
  darkColors,
  lightColors,
  paletteFor,
  parsePref,
  resolveTheme,
  togglePref,
  cyclePref,
  contrastRatio,
  relativeLuminance,
  DEFAULT_PREF,
  THEME_PREFS,
  mono,
  radius,
  spacing,
  type Palette,
  type ResolvedTheme,
  type ThemePref,
} from './palettes';

export { ThemeContext, ThemeProvider, THEME_STORAGE_KEY, type ThemeContextValue } from './ThemeProvider';
export { useTheme, useThemedStyles } from './useTheme';
