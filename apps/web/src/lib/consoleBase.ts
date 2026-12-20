/**
 * Router base for the console SPA (T1345).
 *
 * Production serves the marketing landing page at `/` and the console under
 * `/console` (`deploy/server/Caddyfile` falls back `/console` and `/console/*`
 * to `index.html`). BrowserRouter therefore needs `basename="/console"` there.
 * The desktop Tauri shell loads `index.html?mode=host|client` and the local
 * Vite dev server / browser E2E suite load the bundle at `/` or `/index.html`;
 * in both cases the base must stay empty so desktop keeps working unchanged.
 *
 * Pure module (no DOM) so node tests can import it directly.
 */

export const CONSOLE_BASE = '/console';

/**
 * The BrowserRouter `basename` for a browser `pathname`.
 *
 * Only the exact `/console` path or paths under `/console/` select the base —
 * `/`, `/index.html`, `/connect`, `/consolefoo` all stay at the root.
 */
export function consoleBasename(pathname: string): string {
  if (pathname === CONSOLE_BASE || pathname.startsWith(`${CONSOLE_BASE}/`)) {
    return CONSOLE_BASE;
  }
  return '';
}
