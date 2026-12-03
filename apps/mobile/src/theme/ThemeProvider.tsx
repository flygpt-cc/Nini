/**
 * Theme runtime: one provider for the whole app.
 *
 * The preference (`system | light | dark`) is persisted under
 * `nini.theme.mobile`; the *resolved* theme is what actually gets painted. A
 * switch is a plain state update, so it re-renders in place — no restart, no
 * reconnect, and the socket/list state above it is untouched.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  createContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useColorScheme } from 'react-native';

import {
  DEFAULT_PREF,
  paletteFor,
  parsePref,
  resolveTheme,
  togglePref,
  type Palette,
  type ResolvedTheme,
  type ThemePref,
} from './palettes';

/** AsyncStorage key. Versioned only if the *shape* changes, not the value. */
export const THEME_STORAGE_KEY = 'nini.theme.mobile';

export interface ThemeContextValue {
  /** Tokens for the resolved theme; stable identity per palette. */
  colors: Palette;
  /** The user's choice, including `system`. */
  pref: ThemePref;
  /** What is painted right now. */
  resolved: ResolvedTheme;
  /** Pick an explicit preference (persisted). */
  setPref(pref: ThemePref): void;
  /** Flip to the opposite of what is on screen (persisted). */
  toggle(): void;
}

export const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const system = useColorScheme();
  const [pref, setPrefState] = useState<ThemePref>(DEFAULT_PREF);
  const hydrated = useRef(false);

  // Restore before the first paint settles; until then `system` is the default,
  // which is also the most likely stored value.
  useEffect(() => {
    let alive = true;
    void AsyncStorage.getItem(THEME_STORAGE_KEY)
      .then((raw) => {
        if (!alive) return;
        hydrated.current = true;
        setPrefState(parsePref(raw));
      })
      .catch(() => {
        hydrated.current = true;
      });
    return () => {
      alive = false;
    };
  }, []);

  const setPref = useCallback((next: ThemePref) => {
    setPrefState(next);
    // Persist only after the stored value has been read, so the first launch
    // cannot overwrite yesterday's choice with the default.
    if (!hydrated.current) hydrated.current = true;
    void AsyncStorage.setItem(THEME_STORAGE_KEY, next).catch(() => undefined);
  }, []);

  const resolved = resolveTheme(pref, system);

  const toggle = useCallback(() => {
    setPref(togglePref(pref, system));
  }, [pref, setPref, system]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      colors: paletteFor(resolved),
      pref,
      resolved,
      setPref,
      toggle,
    }),
    [pref, resolved, setPref, toggle],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
