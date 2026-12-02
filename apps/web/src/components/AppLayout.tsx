import clsx from 'clsx';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useStore } from '../store/useStore';
import { ChatView } from './ChatView';
import { FilePanel } from './FilePanel';
import { PermissionModal } from './PermissionModal';
import { SessionList } from './SessionList';
import { StatusPill } from './StatusPill';
import { TerminalPanel } from './TerminalPanel';
import { Toasts } from './Toasts';

type Panel = 'files' | 'terminal';

export function AppLayout() {
  const navigate = useNavigate();
  const status = useStore((state) => state.status);
  const statusDetail = useStore((state) => state.statusDetail);
  const server = useStore((state) => state.server);
  const lastSeq = useStore((state) => state.lastSeq);
  const mode = useStore((state) => state.mode);
  const connectionMode = useStore((state) => state.connectionMode);
  const relayMachine = useStore((state) => state.relayMachine);
  const disconnect = useStore((state) => state.disconnect);
  const [panel, setPanel] = useState<Panel | null>('files');

  const openPanel = (next: Panel) => setPanel((current) => (current === next ? null : next));
  const relayBroken =
    connectionMode === 'relay' && (status === 'error' || status === 'disconnected');

  return (
    <div className={clsx('shell', panel !== null && 'has-panel')}>
      <header className="topbar">
        <div className="brand">
          <span className="logo-mark sm">n</span>
          <span className="brand-name">Nini</span>
        </div>
        <div className="workspace" title={server?.workspace ?? '未连接'}>
          {server?.workspace ?? '—'}
        </div>
        <div className="topbar-right">
          {mode === 'mock' && (
            <span className="badge" title="内置假数据，不连接后端">
              mock
            </span>
          )}
          {connectionMode === 'relay' && (
            <span className="badge badge-relay" title="事件流与全部 REST 调用都经 relay 桥接">
              中继 · {relayMachine ?? '配对中'}
            </span>
          )}
          <StatusPill status={status} seq={lastSeq} detail={statusDetail} />
          <div className="seg">
            <button
              type="button"
              className={clsx('seg-btn', panel === 'files' && 'is-active')}
              onClick={() => openPanel('files')}
            >
              文件
            </button>
            <button
              type="button"
              className={clsx('seg-btn', panel === 'terminal' && 'is-active')}
              onClick={() => openPanel('terminal')}
            >
              终端
            </button>
          </div>
          <button
            type="button"
            className="btn small ghost"
            onClick={() => {
              disconnect();
              navigate('/connect', { replace: true });
            }}
          >
            断开
          </button>
        </div>
      </header>

      {relayBroken && (
        <div className="relay-alert" role="alert">
          <span>
            中继连接已断开{statusDetail ? `：${statusDetail}` : ''}
            。重试会自动重连；如果配对码已过期， 请回 service 侧重新 <code>nini pair</code>。
          </span>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              disconnect();
              navigate('/connect', { replace: true });
            }}
          >
            重新配对
          </button>
        </div>
      )}

      <div className="main">
        <aside className="sessions">
          <SessionList />
        </aside>
        <main className="chat-col">
          <ChatView />
        </main>
        {panel !== null && (
          <aside className="right-panel" aria-label="文件与终端">
            <div className="right-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={panel === 'files'}
                className={clsx('tab', panel === 'files' && 'is-active')}
                onClick={() => setPanel('files')}
              >
                文件
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={panel === 'terminal'}
                className={clsx('tab', panel === 'terminal' && 'is-active')}
                onClick={() => setPanel('terminal')}
              >
                终端
              </button>
              <span className="spacer" />
              <button
                type="button"
                className="icon-btn"
                title="收起面板"
                onClick={() => setPanel(null)}
              >
                ×
              </button>
            </div>
            <div className="right-body">
              <div className={clsx('pane', panel !== 'files' && 'is-hidden')}>
                <FilePanel />
              </div>
              <div className={clsx('pane', panel !== 'terminal' && 'is-hidden')}>
                <TerminalPanel />
              </div>
            </div>
          </aside>
        )}
      </div>

      <PermissionModal />
      <Toasts />
    </div>
  );
}
