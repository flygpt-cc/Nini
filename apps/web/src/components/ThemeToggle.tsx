import { useSyncExternalStore } from 'react';

import { t } from '../lib/i18n';
import {
  applyTheme,
  cyclePref,
  getThemeSnapshot,
  type ThemePref,
  subscribeTheme,
} from '../lib/theme';

/** 三态循环：自动 → 浅色 → 深色 → 自动（点击一次走一格）。 */
const GLYPH: Record<ThemePref, string> = {
  system: '◐',
  light: '☀',
  dark: '☾',
};

const LABEL_KEY: Record<ThemePref, string> = {
  system: 'theme.system',
  light: 'theme.light',
  dark: 'theme.dark',
};

/**
 * Top-bar theme switch. It only changes theme state (no layout / no routing), so
 * it is safe to place next to the status pill on every breakpoint; on phones the
 * shared `.icon-btn` rule grows it to the 44px touch target.
 */
export function ThemeToggle() {
  const pref = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot);
  const label = t(LABEL_KEY[pref]);

  return (
    <button
      type="button"
      className="icon-btn theme-toggle"
      data-theme-pref={pref}
      aria-label={t('theme.toggle', { mode: label })}
      title={t('theme.toggle', { mode: label })}
      onClick={() => applyTheme(cyclePref(pref))}
    >
      <span aria-hidden="true">{GLYPH[pref]}</span>
    </button>
  );
}
