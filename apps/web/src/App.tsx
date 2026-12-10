import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useSearchParams } from 'react-router-dom';

import { AppLayout } from './components/AppLayout';
import { ConnectPage } from './components/ConnectPage';
import { HostSetup } from './components/HostSetup';
import { loadConnection } from './lib/api';
import { desktopBoot } from './lib/desktop';
import { t } from './lib/i18n';
import { startShadow } from './lib/shadowBoot';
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

  // §11.1 P0 影子数据层（片 6）：连接成功、拿到 server_id 之后启动一次。
  // 开关是 `localStorage['nini.shadowDataLayer'] === 'on'`，默认关闭（关闭时这里
  // 只是一次同步判断：不开库、不 import 包、不订阅）。`lastSeq` 是快照水位，
  // 新影子库从该位置开始覆盖，不伪造历史。`startShadow` 幂等（重连 / StrictMode
  // 双调用复用同一个层），内部全 catch，失败只 console.warn，绝不影响渲染与请求。
  //
  // 片 8：`readOldState` 是**旧读路径** —— 每次采样同步取一次 store 快照，与影子库
  // （`readNew`，扫 `nini-shadow-<accountKey>`）在同一事件位置对比。不传它时
  // `compared` 恒为 0，§11.2 的窗口永远不会产生。
  useEffect(() => {
    // `?mock=1` is the scripted demo (no daemon, no account): there is nothing
    // to shadow, and booting it would only warn about a missing server_id.
    if (mock || status !== 'connected') return;
    const state = useStore.getState();
    void startShadow({
      serverId: state.server?.server_id ?? null,
      anchorSeq: state.lastSeq,
      readOldState: () => useStore.getState(),
    });
  }, [mock, status]);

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
