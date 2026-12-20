/**
 * External link handling for the desktop webview.
 *
 * In a plain browser an `<a href="https://…">` opens a new tab and the SPA is
 * untouched. Inside the Tauri webview there are no tabs: the click would either
 * navigate the whole app to the remote page or (for `target="_blank"`) do
 * nothing at all. This module intercepts external anchors once, at the document
 * capture phase, and hands the URL to the OS instead:
 *
 *   - desktop  → `window.__TAURI__.opener.openUrl` (the opener plugin);
 *   - browser  → `window.open(url, '_blank', 'noopener,noreferrer')`.
 *
 * In-app routes (react-router `<Link>`), `#hash`, `javascript:` and `file:` are
 * left alone so SPA navigation keeps working exactly as before. Markdown links,
 * auth URLs and doc links are all ordinary `http(s)`/`mailto:` anchors, so they
 * flow through the same path.
 */

/** Protocols that belong to "some other app", never an in-webview route. */
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/** Minimal slice of the Tauri opener plugin exposed by `withGlobalTauri`. */
interface OpenerBridge {
  openUrl?(url: string): Promise<unknown>;
}

type TauriWithOpener = { __TAURI__?: { opener?: OpenerBridge } };

function currentOrigin(): string | null {
  try {
    if (typeof window !== 'undefined' && window.location?.origin) {
      return window.location.origin;
    }
  } catch {
    /* opaque origin / sandbox — fall through */
  }
  return null;
}

function tauriOpener(): OpenerBridge | null {
  if (typeof window === 'undefined') return null;
  const bag = (window as unknown as TauriWithOpener).__TAURI__;
  return bag?.opener ?? null;
}

/**
 * True only for `http:`, `https:` and `mailto:` links that leave the app.
 *
 * Explicitly *not* external: relative routes (`/sessions/1`), fragment links
 * (`#top`), `javascript:` handlers and local `file:` paths. An absolute URL on
 * the current origin is also treated as internal so a same-app link never gets
 * bounced out to the browser.
 */
export function isExternalHref(href: string | null | undefined): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    // Relative path, bare fragment, or garbage → an in-app location.
    return false;
  }

  if (!EXTERNAL_PROTOCOLS.has(url.protocol)) return false;
  if (url.protocol === 'mailto:') return true;

  const origin = currentOrigin();
  if (origin && url.origin === origin) return false;
  return true;
}

function browserOpen(url: string): void {
  if (typeof window === 'undefined' || typeof window.open !== 'function') return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * True inside the Tauri desktop webview, where there are no tabs and a link
 * has to be handed to the OS browser through the opener bridge.
 */
export function hasSystemOpener(): boolean {
  return typeof tauriOpener()?.openUrl === 'function';
}

/**
 * Open `url` in the system browser (desktop) or a new tab (browser).
 *
 * The opener call is best-effort: a denied capability or a missing plugin is
 * logged, never thrown, so a broken link cannot break the click handler.
 */
export function openExternal(url: string | null | undefined): void {
  const target = url?.trim();
  if (!target) return;

  const opener = tauriOpener();
  if (opener?.openUrl) {
    try {
      const pending = opener.openUrl(target);
      if (pending && typeof pending.then === 'function') {
        void pending.catch((error) => {
          console.warn('[externalLinks] failed to open in system browser:', target, error);
        });
      }
    } catch (error) {
      console.warn('[externalLinks] failed to open in system browser:', target, error);
    }
    return;
  }

  browserOpen(target);
}

/** Documents that already carry the handler; keeps install idempotent. */
const installed = new WeakSet<object>();

function anchorFromEvent(event: Event): HTMLAnchorElement | null {
  const target = event.target as Element | null;
  if (!target || typeof target.closest !== 'function') return null;
  return target.closest('a[href]');
}

/**
 * Attach the capture-phase `click` / `auxclick` handler to `doc`.
 *
 * Idempotent per document: calling it again (e.g. StrictMode double-invoke or a
 * second bootstrap) is a no-op. `doc` and `open` are injectable for tests; the
 * app always calls it with no arguments.
 */
export function installExternalLinkHandler(
  doc: Document | null = typeof document !== 'undefined' ? document : null,
  open: (url: string) => void = openExternal,
): void {
  if (!doc || installed.has(doc)) return;
  installed.add(doc);

  const handler = (event: Event): void => {
    const anchor = anchorFromEvent(event);
    if (!anchor) return;
    const href = anchor.getAttribute('href');
    if (!isExternalHref(href)) return;

    event.preventDefault();
    event.stopPropagation();
    open((href as string).trim());
  };

  doc.addEventListener('click', handler, true);
  doc.addEventListener('auxclick', handler, true);
}
