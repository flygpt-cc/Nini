import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useSearchParams } from 'react-router-dom';

import { AppLayout } from './components/AppLayout';
import { BrandMark } from './components/BrandMark';
import { ConnectPage } from './components/ConnectPage';
import { HostSetup } from './components/HostSetup';
import { connectionScope, loadConnection } from './lib/api';
import { toAgentClasses } from './lib/agentClasses';
import { consoleBasename } from './lib/consoleBase';
import { desktopBoot } from './lib/desktop';
import { t } from './lib/i18n';
import { confirmLocalBoot, earlyLocalBoot } from './lib/localColdStart';
// T677: `syncPolicyInput` assembles retention + cache cap in one parse. The
// local alias keeps the historical call-site name (pinned by the retention
// regression); the value is the same function object.
import { syncPolicyInput as retentionPolicyInput } from './lib/retentionSetting';
import { startShadow } from './lib/shadowBoot';
import { useLang } from './lib/useLang';
import { useStore } from './store/useStore';

function Connecting({ label }: { label: string }) {
  // T656 — the last whole-screen spinner in the console. The boot gate has no
  // data source yet (the local database's name needs `server_id`, i.e. this very
  // request), so there is nothing truthful to fill it with; a light skeleton
  // beats a blocking spinner and matches the rest of the console's first paint.
  return (
    <div className="connect">
      <div className="connect-card centered boot-skeleton" role="status" aria-label={label}>
        <BrandMark />
        <div className="boot-skeleton-lines" aria-hidden="true">
          <span className="file-skeleton-row" />
          <span className="file-skeleton-row is-short" />
        </div>
        <p className="muted" data-testid="boot-label">
          {label}
        </p>
      </div>
    </div>
  );
}

/** Boots the connection (mock or saved live config) and guards the console route. */
function Shell({ view }: { view: 'chat' | 'insights' | 'settings' | 'search' }) {
  const [params] = useSearchParams();
  // `?mock=1` must work with the plain query string (what users type), not only
  // with router-owned search params, so check both.
  const mock =
    params.get('mock') === '1' || new URLSearchParams(window.location.search).get('mock') === '1';
  const [config] = useState(() => loadConnection());
  const status = useStore((state) => state.status);
  const transport = useStore((state) => state.transport);
  const booted = useStore((state) => state.booted);
  // P1 offline read-only: a failed bootstrap with cached local rows keeps the
  // console (local list/body) mounted instead of returning to the connect form.
  const offline = useStore((state) => state.offline);
  /**
   * T731 — 「正在切换到 <host>」：显式切连接期间控制台整屏是 boot 骨架，文案必须说明
   * 这是用户刚才点的那一下（而不是掉线重连）。`null` 时保持原来的冷启动/恢复文案。
   */
  const switchTarget = useStore((state) => state.switchTarget);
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
    else if (config) {
      // P1 cold start: with a cached `server_id` for this connection scope the
      // local database opens **before** `/api/info` is sent, so its import /
      // wasm boot overlays the network round trip instead of following it. No
      // cache / kill switch `off` → `earlyLocalBoot` is a synchronous no-op and
      // the layer starts after `/api/info` like before.
      void earlyLocalBoot({
        scope: connectionScope(config),
        syncPolicy: retentionPolicyInput(),
        agentClasses: () => toAgentClasses(useStore.getState().agents),
      });
      void connectLive(config);
    }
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

  // 本地读数据层（片 1）：**默认开启**，显式 `localStorage['nini.dataLayer'] =
  // 'off'` 才关闭（`'shadow'` 只跑影子、读仍走旧路径）。与影子层同构：连接成功
  // 拿到 server_id 之后启动一次，动态 import + 开 `nini-client-<accountKey>`；
  // 任何一步失败都只 console.warn 一次并降级回网络读，绝不影响渲染与请求。
  // `lastSeq` 作为锚点：本地库落后于接入位置时前进到该位置（覆盖率标记）。
  useEffect(() => {
    if (mock || status !== 'connected') return;
    const state = useStore.getState();
    void confirmLocalBoot({
      scope: state.scope ?? (config ? connectionScope(config) : ''),
      serverId: state.server?.server_id ?? null,
      anchorSeq: state.lastSeq,
      // T655/T677: the user's local retention **and cache size cap** ride into
      // the policy the database opens with (the only moment the layer reads
      // it) — one parse for both. A later change is applied by
      // `pruneLocalBodies` / `setLocalRetention` / `setLocalCacheCap` — no
      // reload.
      syncPolicy: retentionPolicyInput(),
      // T729: the rebuild's "which rows belong to an agent" directory. A
      // getter, so a catalogue that only arrives after this boot is still
      // read at rebuild time (and an unknown one makes the package refuse the
      // rebuild instead of tombstoning an offline agent's sessions).
      agentClasses: () => toAgentClasses(useStore.getState().agents),
    }).then((result) => {
      if (!result || result.status !== 'running') return;
      // T656: the list painted before the database opened (memory snapshot /
      // skeleton). Reconcile with the database now — merge local rows by
      // `updated_at`, then re-save the snapshot. Local read only, no request.
      void useStore.getState().reconcileLocalSessions();
      // T654: the first list page predates the database, so it is written now
      // (summary only, no request); then the cache counters and one eviction
      // pass (retention + size) run without blocking paint.
      void useStore.getState().primeLocalSummaries();
      void useStore.getState().refreshLocalSync();
      void useStore.getState().pruneLocalBodies();
    });
  }, [mock, status]);

  if (needsProject) return <HostSetup />;

  // A failed *bootstrap* (no transport) goes back to the connect form. A live
  // session that dies later (relay fatal) keeps the console and shows the
  // in-app relay banner instead of throwing the conversation away.
  if (status === 'error' && !transport && !offline) return <ConnectPage />;
  if (status === 'disconnected') return <Navigate to="/connect" replace />;
  if (!mock && !config) return <Navigate to="/connect" replace />;
  // `connecting` only deserves the boot screen on a cold start. A reconnect or
  // a snapshot rebuild after the first connect must keep the console mounted —
  // tearing it down would remount the terminal PTY and refetch every panel on
  // each rebuild.
  if (!offline && (!transport || status === 'idle' || (status === 'connecting' && !booted))) {
    return (
      <Connecting
        label={
          switchTarget
            ? t('app.switching', { host: switchTarget })
            : mock
              ? t('app.connecting.mock')
              : t('app.connecting.restore')
        }
      />
    );
  }
  return <AppLayout view={view} />;
}

export default function App() {
  // Language is resolved once (`navigator.language`, `?lang=`, stored choice);
  // subscribing here re-renders the whole console if it is switched at runtime.
  useLang();
  // Production serves the landing page at `/` and the console under `/console`;
  // desktop (`index.html?mode=host`) and the local dev server stay at `/`.
  return (
    <BrowserRouter basename={consoleBasename(window.location.pathname)}>
      <Routes>
        <Route path="/connect" element={<ConnectPage />} />
        <Route path="/insights" element={<Shell view="insights" />} />
        {/* T658 — Settings is a page: deep-linkable, and the browser's back
            button leaves it exactly like any other route in the console. */}
        <Route path="/settings" element={<Shell view="settings" />} />
        {/* T681-C — 多 host 合并搜索页：非 chat 视图，窄屏天然没有顶栏/底栏（T661）。 */}
        <Route path="/search" element={<Shell view="search" />} />
        <Route path="/" element={<Shell view="chat" />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
