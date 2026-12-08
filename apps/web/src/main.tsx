import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App';
import './index.css';
import { installExternalLinkHandler } from './lib/externalLinks';
import { setDev } from './lib/i18n';
import { initTheme } from './lib/theme';
import { useStore } from './store/useStore';

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing #root element');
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
if (import.meta.env.DEV) {
  (window as Window & { __nini?: { store: typeof useStore } }).__nini = { store: useStore };
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
