import { useContext, useMemo } from 'react';

import type { Palette } from './palettes';
import { ThemeContext, type ThemeContextValue } from './ThemeProvider';

/** Every themed component reads its tokens here. */
export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) {
    throw new Error('useTheme must be used inside <ThemeProvider>');
  }
  return value;
}

/**
 * Build a `StyleSheet` from the active palette.
 *
 * `factory` must be a module-level constant (`(colors) => StyleSheet.create(…)`)
 * so the memo key is just the palette identity — one StyleSheet per theme, not
 * one per render.
 */
export function useThemedStyles<T>(factory: (colors: Palette) => T): T {
  const { colors } = useTheme();
  return useMemo(() => factory(colors), [colors, factory]);
}
