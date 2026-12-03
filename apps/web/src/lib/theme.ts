/**
 * Theme resolution for the console (dark archive ⇄ light paper).
 *
 * Priority (single source of truth for both the first paint and runtime):
 *
 *   1. `localStorage['nini.theme']` — `light | dark | system` (user choice);
 *   2. the OS `prefers-color-scheme` (when the choice is `system`, or absent);
 *   3. `dark` (the brand's canonical face).
 *
 * `index.html` carries a tiny inline copy of steps 1–2 so `<html data-theme>`
 * is correct *before* the first paint (no white flash on a dark machine). This
 * module is the runtime half: it persists the choice, keeps `<meta
 * name="theme-color">` and `color-scheme` in sync, tells the desktop shell to
 * repaint its window chrome, notifies xterm, and re-applies when the OS theme
 * changes while the user is on `system`.
 *
 * No React here so non-React modules (and node tests) can import it.
 */

import { setWindowTheme } from './desktop';

export type ThemePref = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'nini.theme';
/** Fired on `window` after `<html data-theme>` changed. Detail: `{theme, pref}`. */
export const THEME_EVENT = 'nini:theme';

const DARK_QUERY = '(prefers-color-scheme: dark)';
const META_COLOR: Record<ResolvedTheme, string> = {
  dark: '#000000',
  light: '#f4f4f0',
};

type Listener = () => void;
const listeners = new Set<Listener>();

/** MediaQueryList subscription, installed once by `initTheme()`. */
let stopMedia: (() => void) | null = null;
let initialized = false;

function dom(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function isPref(value: unknown): value is ThemePref {
  return value === 'light' || value === 'dark' || value === 'system';
}

/** What the OS currently prefers. Unknown/SSR falls back to the dark archive. */
export function systemTheme(): ResolvedTheme {
  if (!dom() || typeof window.matchMedia !== 'function') return 'dark';
  return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light';
}

/** Stored preference; an absent/invalid value means "follow the system". */
export function readPref(): ThemePref {
  if (!dom()) return 'system';
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (isPref(stored)) return stored;
  } catch {
    /* private mode / disabled storage — fall through to system */
  }
  return 'system';
}

export function resolveTheme(pref: ThemePref = readPref()): ResolvedTheme {
  return pref === 'system' ? systemTheme() : pref;
}

function writePref(pref: ThemePref): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    /* the current page still switches; only persistence is lost */
  }
}

/** `#abc` → `#aabbcc`；浏览器可能把 `#000000` 归一成 `#000`。 */
function canonicalHex(value: string): string | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (!match) return null;
  const body = match[1].length === 3 ? [...match[1]].map((c) => c + c).join('') : match[1];
  return `#${body.toLowerCase()}`;
}

function syncMeta(theme: ResolvedTheme): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) return;
  // 优先用 CSS token（改色只改一处），样式还没就绪时退回内置值。
  const token = getComputedStyle(document.documentElement).getPropertyValue('--bg');
  meta.content = canonicalHex(token) ?? META_COLOR[theme];
}

/**
 * Apply a preference: persist it (unless asked not to), set `data-theme` on
 * `<html>` immediately, and notify everything that paints outside CSS (desktop
 * window chrome, xterm, screenshot drivers).
 *
 * Returns the resolved theme so callers can branch without re-reading the DOM.
 */
export function applyTheme(pref: ThemePref, options: { persist?: boolean } = {}): ResolvedTheme {
  const theme = resolveTheme(pref);
  if (!dom()) return theme;
  if (options.persist !== false) writePref(pref);
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
  syncMeta(theme);
  // Tauri: the native title bar is drawn by the OS, not by our CSS.
  setWindowTheme(theme);
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: { theme, pref } }));
  for (const listener of listeners) listener();
  return theme;
}

/** Next value in the three-state cycle: system → light → dark → system. */
export function cyclePref(pref: ThemePref): ThemePref {
  if (pref === 'system') return 'light';
  if (pref === 'light') return 'dark';
  return 'system';
}

export function getThemePref(): ThemePref {
  return readPref();
}

/** Snapshot for `useSyncExternalStore` — the preference string is enough. */
export function getThemeSnapshot(): ThemePref {
  return readPref();
}

export function subscribeTheme(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Subscribe to *resolved* theme changes, including OS flips while on `system`.
 * Used by xterm, which parses its own colours and cannot read CSS variables.
 */
export function onThemeChange(listener: (theme: ResolvedTheme) => void): () => void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ theme?: ResolvedTheme }>).detail;
    listener(detail?.theme ?? resolveTheme());
  };
  window.addEventListener(THEME_EVENT, handler);
  return () => window.removeEventListener(THEME_EVENT, handler);
}

/**
 * Install the OS listener and re-apply the current preference (idempotent).
 * Called once from `main.tsx`; the inline script in `index.html` already set the
 * first-paint attribute, this only makes the rest of the app agree with it.
 */
export function initTheme(): void {
  if (!dom()) return;
  applyTheme(readPref(), { persist: false });
  if (initialized) return;
  initialized = true;
  if (typeof window.matchMedia !== 'function') return;
  const mql = window.matchMedia(DARK_QUERY);
  const onSystemChange = () => {
    // Only `system` follows the OS; an explicit choice wins over it.
    if (readPref() === 'system') applyTheme('system', { persist: false });
  };
  mql.addEventListener('change', onSystemChange);
  stopMedia = () => mql.removeEventListener('change', onSystemChange);
}

/** Tests / HMR cleanup; not used by the app itself. */
export function disposeTheme(): void {
  stopMedia?.();
  stopMedia = null;
  initialized = false;
  listeners.clear();
}
