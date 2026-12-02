import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App';
import './index.css';
import { useStore } from './store/useStore';

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing #root element');
}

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
