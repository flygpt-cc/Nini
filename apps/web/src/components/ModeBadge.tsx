import { useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { loadConnectionForm } from '../lib/api';
import { desktopBoot, isDesktop } from '../lib/desktop';
import { t } from '../lib/i18n';
import { currentWindowMode, modeBadgeLabel, projectBasename } from '../lib/mode';
import { useStore } from '../store/useStore';

function maskToken(token: string): string {
  if (!token) return '—';
  if (token.length <= 8) return '••••';
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

/**
 * Top-bar role badge: `本机 · <project>` / `远程 · <machine>`.
 *
 * Small and dim on purpose (it is a hint, not an action); clicking opens the
 * connection details sheet. Host-only controls (service start/stop) are *not*
 * here — the desktop owns them through the tray/host window. The host sheet
 * does carry one quiet action, 「连接远程…」: a window never switches role in
 * place, so it opens the client window next to this one.
 */
export function ModeBadge({ onConnectRemote }: { onConnectRemote?: () => void } = {}) {
  const navigate = useNavigate();
  const mode = currentWindowMode();
  const server = useStore((state) => state.server);
  const relayMachine = useStore((state) => state.relayMachine);
  const connectionMode = useStore((state) => state.connectionMode);
  const status = useStore((state) => state.status);
  const disconnect = useStore((state) => state.disconnect);
  const [open, setOpen] = useState(false);

  if (!mode) return null;

  const boot = desktopBoot();
  const form = loadConnectionForm();
  // Prefer an absolute path: the shell may seed a display label ("本机") in
  // `project`, while `/api/info.workspace` is the real directory.
  const candidates = [boot?.project, server?.workspace, boot?.workspace];
  const project =
    candidates.find((value): value is string => typeof value === 'string' && value.startsWith('/')) ||
    candidates.find((value): value is string => typeof value === 'string' && value.length > 0) ||
    '';
  const remoteHost =
    form?.mode === 'direct'
      ? (() => {
          try {
            return new URL(form.baseUrl).host;
          } catch {
            return form.baseUrl;
          }
        })()
      : '';
  const machine =
    boot?.machine || relayMachine || remoteHost || (connectionMode === 'relay' ? t('mode.relay') : '');
  const label =
    mode === 'host'
      ? modeBadgeLabel('host', projectBasename(project))
      : modeBadgeLabel('client', machine);

  const close = () => setOpen(false);

  // The badge keeps one quiet shortcut to the remote sheet. The *primary* entry
  // is the `本机 | 远程` switch; this only saves a click for people who already
  // opened the details.
  const showRemoteEntry = mode === 'host' && isDesktop() && Boolean(onConnectRemote);
  const connectRemote = () => {
    close();
    onConnectRemote?.();
  };

  return (
    <div className="mode-badge-wrap" data-window-mode={mode}>
      <button
        type="button"
        id="mode-badge"
        className="mode-badge"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t('mode.details')}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="mode-badge-dot" aria-hidden="true" />
        {label}
      </button>
      {open && (
        <>
          <button className="mode-details-scrim" aria-label={t('mode.close')} onClick={close} />
          <div className="mode-details" role="dialog" aria-label={t('mode.details')}>
            <div className="mode-details-head">
              <strong>{mode === 'host' ? t('mode.hostWindow') : t('mode.clientWindow')}</strong>
              <button type="button" className="icon-btn" onClick={close} aria-label={t('mode.close')}>
                ×
              </button>
            </div>
            {mode === 'host' ? (
              <>
                <dl>
                  <dt>{t('mode.project')}</dt>
                  <dd>{project || '—'}</dd>
                  <dt>{t('mode.port')}</dt>
                  <dd>{boot?.port ?? '—'}</dd>
                  <dt>{t('mode.token')}</dt>
                  <dd>{form?.mode === 'direct' ? maskToken(form.token) : '—'}</dd>
                  <dt>{t('mode.relay')}</dt>
                  <dd>{connectionMode === 'relay' ? t('mode.relayOn') : t('mode.relayOff')}</dd>
                </dl>
                <p className="mode-hint">
                  {t('mode.terminalHint')}{' '}
                  <code>nini --project {projectBasename(project) || '<id>'}</code>
                </p>
                {showRemoteEntry && (
                  <div className="mode-remote">
                    <button
                      type="button"
                      id="mode-connect-remote"
                      className="mode-remote-btn"
                      onClick={connectRemote}
                    >
                      {t('mode.connectRemote')}
                    </button>
                    <p className="mode-remote-hint">{t('mode.connectRemoteHint')}</p>
                  </div>
                )}
              </>
            ) : (
              <>
                <dl>
                  <dt>{t('mode.connectedTo')}</dt>
                  <dd>
                    {form?.mode === 'direct'
                      ? form.baseUrl
                      : form?.mode === 'relay'
                        ? form.relayUrl
                        : '—'}
                  </dd>
                  <dt>{t('mode.machine')}</dt>
                  <dd>{machine || '—'}</dd>
                  <dt>{t('mode.status')}</dt>
                  <dd>{t(`status.connection.${status}`)}</dd>
                </dl>
                <button
                  type="button"
                  className="btn small block"
                  onClick={() => {
                    disconnect();
                    navigate('/connect?mode=client', { replace: true });
                  }}
                >
                  {t('mode.disconnect')}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
