import clsx from 'clsx';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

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

/** Menu order: the follow-system default first, then the two explicit choices. */
const OPTIONS: ThemePref[] = ['system', 'light', 'dark'];

/**
 * Top-bar theme control.
 *
 * - The button is always visible: ≥1024px it is an outlined button with the
 *   glyph plus the current label (`跟随系统` / `浅色` / `深色`); below that it
 *   shrinks to the 44px icon-only touch target used on tablet and phone.
 * - Clicking still cycles `system → light → dark → system` (unchanged priority
 *   in `lib/theme.ts`); the tooltip names both the current state and the next.
 * - The caret button next to it opens the three-way radio menu, so the three
 *   states have a discoverable UI entry, not only a cycle. `nini:open-appearance`
 *   (composer `/theme`) also opens it while this control is already mounted.
 */
export function ThemeToggle() {
  const pref = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot);
  const [menuOpen, setMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const label = t(LABEL_KEY[pref]);
  const next = cyclePref(pref);
  const hint = t('theme.toggle', { mode: label, next: t(LABEL_KEY[next]) });

  // The composer's `/theme` command opens the appearance menu. The button's own
  // click keeps the one-step cycle, so the two paths never fight.
  useEffect(() => {
    const onOpen = () => setMenuOpen(true);
    window.addEventListener('nini:open-appearance', onOpen);
    return () => window.removeEventListener('nini:open-appearance', onOpen);
  }, []);

  // The command palette is keyboard-first: move focus into the open menu so
  // ↑/↓-less Tab/Enter do not strand the user in the composer.
  useEffect(() => {
    if (!menuOpen) return;
    const frame = window.requestAnimationFrame(() => {
      const current = menuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"][aria-checked="true"]',
      );
      (
        current ?? menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')
      )?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
        (triggerRef.current ?? toggleRef.current)?.focus();
      }
    };
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
    };
  }, [menuOpen]);

  return (
    <div className="theme-picker" ref={rootRef}>
      <button
        ref={toggleRef}
        type="button"
        className="theme-toggle"
        data-theme-pref={pref}
        aria-label={hint}
        title={hint}
        onClick={() => {
          setMenuOpen(false);
          applyTheme(cyclePref(pref));
        }}
      >
        <span className="theme-toggle-glyph" aria-hidden="true">
          {GLYPH[pref]}
        </span>
        <span className="theme-toggle-label">{label}</span>
      </button>
      {/* T1115 — the three-state menu used to be reachable only through the
          `/theme` event, so a user could never discover it. A visible caret next
          to the cycle button opens the menu (role=menu, three radio options). */}
      <button
        ref={triggerRef}
        type="button"
        className="theme-menu-trigger"
        data-theme-menu-trigger="1"
        aria-label={t('appearance.menu')}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title={t('appearance.menu')}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <span aria-hidden="true">▾</span>
      </button>

      {menuOpen && (
        <div className="theme-menu" ref={menuRef} role="menu" aria-label={t('appearance.title')}>
          <div className="theme-menu-head">
            <span>{t('appearance.title')}</span>
            <span className="theme-menu-current">{t('theme.current', { mode: label })}</span>
          </div>
          {OPTIONS.map((option) => {
            const active = option === pref;
            return (
              <button
                key={option}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                data-theme-choice={option}
                className={clsx('theme-menu-item', active && 'is-active')}
                onClick={() => {
                  applyTheme(option);
                  setMenuOpen(false);
                  toggleRef.current?.focus();
                }}
              >
                <span className="theme-menu-check" aria-hidden="true">
                  {active ? '✓' : ''}
                </span>
                <span>{t(LABEL_KEY[option])}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
