import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useSearchParams } from 'react-router-dom';

import { AppLayout } from './components/AppLayout';
import { ConnectPage } from './components/ConnectPage';
import { HostSetup } from './components/HostSetup';
import { loadConnection } from './lib/api';
import { desktopBoot } from './lib/desktop';
import { t } from './lib/i18n';
import { useLang } from './lib/useLang';
import { useStore } from './store/useStore';

function Connecting({ label }: { label: string }) {
  return (
    <div className="connect">
      <div className="connect-card centered">
        <span className="spinner" aria-hidden="true" />
        <p className="muted">{label}</p>
      </div>
    </div>
  );
}

/** Boots the connection (mock or saved live config) and guards the console route. */
function Shell({ view }: { view: 'chat' | 'insights' }) {
  const [params] = useSearchParams();
  // `?mock=1` must work with the plain query string (what users type), not only
  // with router-owned search params, so check both.
  const mock =
    params.get('mock') === '1' || new URLSearchParams(window.location.search).get('mock') === '1';
  const [config] = useState(() => loadConnection());
  const status = useStore((state) => state.status);
  const transport = useStore((state) => state.transport);
  const booted = useStore((state) => state.booted);
  const connectLive = useStore((state) => state.connectLive);
  const connectMock = useStore((state) => state.connectMock);

  // A host window with no project yet: the inline picker, *not* the connect
  // form. The shell seeds `projectSelected: false` and starts no daemon until a
  // project is chosen (`docs/DESKTOP-MODES.md`).
  const boot = desktopBoot();
  const needsProject =
    boot?.shell === 'tauri' && boot.mode === 'host' && boot.projectSelected === false;

  useEffect(() => {
    // Read live store state (not the render closure): StrictMode runs effects
    // twice back-to-back, before a re-render would refresh `status`/`transport`.
    // No project → no connection attempt, not even a stale saved one.
    if (needsProject) return;
    const current = useStore.getState();
    if (current.status !== 'idle' || current.transport) return;
    if (mock) void connectMock();
    else if (config) void connectLive(config);
  }, [needsProject, mock, config, status, transport, connectLive, connectMock]);

  if (needsProject) return <HostSetup />;

  // A failed *bootstrap* (no transport) goes back to the connect form. A live
  // session that dies later (relay fatal) keeps the console and shows the
  // in-app relay banner instead of throwing the conversation away.
  if (status === 'error' && !transport) return <ConnectPage />;
  if (status === 'disconnected') return <Navigate to="/connect" replace />;
  if (!mock && !config) return <Navigate to="/connect" replace />;
  // `connecting` only deserves the boot screen on a cold start. A reconnect or
  // a snapshot rebuild after the first connect must keep the console mounted —
  // tearing it down would remount the terminal PTY and refetch every panel on
  // each rebuild.
  if (!transport || status === 'idle' || (status === 'connecting' && !booted)) {
    return <Connecting label={mock ? t('app.connecting.mock') : t('app.connecting.restore')} />;
  }
  return <AppLayout view={view} />;
}

export default function App() {
  // Language is resolved once (`navigator.language`, `?lang=`, stored choice);
  // subscribing here re-renders the whole console if it is switched at runtime.
  useLang();
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/connect" element={<ConnectPage />} />
        <Route path="/insights" element={<Shell view="insights" />} />
        <Route path="/" element={<Shell view="chat" />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
