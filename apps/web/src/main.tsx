import './lib/polyfills';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App';
import './index.css';
import { installExternalLinkHandler } from './lib/externalLinks';
import { setDev } from './lib/i18n';
import * as localTap from './lib/localTap';
import { initTheme } from './lib/theme';
import { useStore } from './store/useStore';

interface BootDiagWindow extends Window {
  __NINI_BOOTED__?: boolean;
  __NINI_DIAG__?: (stage: string, error?: unknown) => void;
  __NINI_DIAG_CLEAR__?: () => void;
}

const root = document.getElementById('root');
if (!root) {
  const error = new Error('Missing #root element');
  // T1341: route boot failures to the inline diagnostic panel (and the desktop
  // log) instead of leaving an unhandled white screen.
  (window as BootDiagWindow).__NINI_DIAG__?.('boot-missing-root', error);
  throw error;
}

// The inline script in index.html already set the first-paint theme; this only
// keeps <meta>, the desktop window chrome and the OS listener in sync.
initTheme();

// Route every external `<a href>` to the OS browser (or a new tab) instead of
// letting the Tauri webview navigate the whole app away. Idempotent.
installExternalLinkHandler();

// Dev-only copy warnings for missing keys (Vite owns `import.meta.env`; the
// i18n module stays free of it so node tests can import the same file).
setDev(import.meta.env.DEV);

// Dev-only handle so E2E drivers can assert store-level invariants (seq dedupe,
// snapshot hydration) without reaching into React internals.
//
// T730 adds the local read seam next to it: the `replicas` marker is produced by
// a store action that needs a database, and `?mock=1` never opens one (a demo
// has no account). A DEV-only seam lets the browser E2E install the same fake
// provider the node tests use, so the **real** reconcile → repaint → render path
// is what gets photographed — not a hand-written DOM.
if (import.meta.env.DEV) {
  (window as Window & { __nini?: { store: typeof useStore; localTap: typeof localTap } }).__nini =
    { store: useStore, localTap };
}

try {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
} catch (error) {
  (window as BootDiagWindow).__NINI_DIAG__?.('render', error);
  throw error;
}
// T1341: tell the inline bootstrap/watchdog that the app mounted, then remove
// the diagnostic overlay (it only exists to replace a silent white screen).
const bootWindow = window as BootDiagWindow;
bootWindow.__NINI_BOOTED__ = true;
bootWindow.__NINI_DIAG_CLEAR__?.();
