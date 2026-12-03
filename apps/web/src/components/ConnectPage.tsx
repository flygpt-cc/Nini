import clsx from 'clsx';
import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';

import {
  DEFAULT_BASE_URL,
  DEFAULT_RELAY_HOST,
  formatRelayCode,
  isRelayCode,
  loadConnectionForm,
  normalizeRelayCode,
  type ConnectionConfig,
  type ConnectionMode,
} from '../lib/api';
import { desktopInvoke } from '../lib/desktop';
import { connectErrorCopy } from '../lib/errorCopy';
import { t } from '../lib/i18n';
import { currentWindowMode } from '../lib/mode';
import { initialRelayUrl } from '../lib/relayDefaults';
import { useStore } from '../store/useStore';

function isLocalEndpoint(config: ConnectionConfig): boolean {
  if (config.mode !== 'direct') return false;
  try {
    const url = new URL(config.baseUrl);
    return (
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost') &&
      (url.pathname === '' || url.pathname === '/')
    );
  } catch {
    return false;
  }
}

export function ConnectPage() {
  const navigate = useNavigate();
  const windowMode = currentWindowMode();
  const isClient = windowMode === 'client';
  const isHostDesktop = windowMode === 'host';
  const status = useStore((state) => state.status);
  const error = useStore((state) => state.error);
  const errorCode = useStore((state) => state.errorCode);
  const connectLive = useStore((state) => state.connectLive);
  const connectMock = useStore((state) => state.connectMock);

  const [initial] = useState(() => loadConnectionForm());
  const [mode, setMode] = useState<ConnectionMode>(initial?.mode ?? 'direct');
  const [baseUrl, setBaseUrl] = useState(
    initial?.mode === 'direct' ? initial.baseUrl : DEFAULT_BASE_URL,
  );
  const [token, setToken] = useState(initial?.mode === 'direct' ? initial.token : '');
  // History wins; the shared default is only seeded when there is none. Editing
  // the field (including clearing it) is local state — nothing re-seeds it.
  const [relayUrl, setRelayUrl] = useState(
    initialRelayUrl(initial?.mode === 'relay' ? initial.relayUrl : null),
  );
  const [code, setCode] = useState(initial?.mode === 'relay' ? initial.code : '');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState<'live' | 'mock' | null>(null);
  // A host window must never silently point itself at a remote machine: the URL
  // is held here until the user picks "new client window" or "stop & switch".
  const [remoteChoice, setRemoteChoice] = useState<ConnectionConfig | null>(null);
  const [choiceNote, setChoiceNote] = useState('');

  useEffect(() => {
    if (status === 'connected') navigate('/', { replace: true });
  }, [status, navigate]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const config: ConnectionConfig =
      mode === 'relay'
        ? { mode: 'relay', relayUrl: relayUrl.trim(), code: normalizeRelayCode(code) }
        : { mode: 'direct', baseUrl: baseUrl.trim(), token: token.trim() };
    if (config.mode === 'relay') {
      if (!config.relayUrl) {
        setFormError(t('connect.error.relayUrlRequired'));
        return;
      }
      if (!isRelayCode(config.code)) {
        setFormError(t('error.invalidCode.body'));
        return;
      }
    }
    setFormError('');
    // Host window + a remote target → ask, do not switch silently.
    if (isHostDesktop && !isLocalEndpoint(config)) {
      setChoiceNote('');
      setRemoteChoice(config);
      return;
    }
    setBusy('live');
    await connectLive(config);
    setBusy(null);
  };

  const remoteArgs = (config: ConnectionConfig) =>
    config.mode === 'relay'
      ? { relay: config.relayUrl, code: config.code }
      : { url: config.baseUrl, token: config.token };

  /** "在新窗口作为客户端打开": hand the remote to the shell's client window. */
  const openAsClientWindow = async (config: ConnectionConfig) => {
    const label = await desktopInvoke<string>('nini_desktop_open_client', remoteArgs(config));
    if (label === null) {
      // Plain browser: there is no window role, so connect in place.
      setRemoteChoice(null);
      setBusy('live');
      await connectLive(config);
      setBusy(null);
      navigate('/', { replace: true });
      return;
    }
    setRemoteChoice(null);
    setChoiceNote(t('connect.choice.opened'));
  };

  /** "停止本机并切换": confirm, stop the local daemon, then open the client. */
  const stopAndOpenClient = async (config: ConnectionConfig) => {
    if (!window.confirm(t('connect.choice.stopConfirm'))) return;
    await desktopInvoke('nini_desktop_service', { action: 'stop' });
    await openAsClientWindow(config);
  };

  const enterMock = async () => {
    setBusy('mock');
    await connectMock();
    setBusy(null);
    navigate('/?mock=1', { replace: true });
  };

  const copy = error ? connectErrorCopy(error, errorCode) : null;
  // The store's synthetic invalid-token message *is* the body copy, so it must
  // not be repeated as a diagnostic line.
  const rawDetail = error && copy && error !== copy.body ? error : '';

  return (
    <div className="connect">
      <div className="connect-card">
        <div className="connect-brand">
          <span className="logo-mark">n</span>
          <div>
            <h1>{isClient ? t('connect.clientTitle') : t('connect.title')}</h1>
            <p className="muted">{isClient ? t('connect.clientSubtitle') : t('connect.subtitle')}</p>
          </div>
        </div>

        <div className="mode-switch" role="tablist" aria-label={t('connect.mode')}>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'direct'}
            className={clsx('mode-btn', mode === 'direct' && 'is-active')}
            onClick={() => {
              setMode('direct');
              setFormError('');
            }}
          >
            {t('connect.mode.direct')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'relay'}
            className={clsx('mode-btn', mode === 'relay' && 'is-active')}
            onClick={() => {
              setMode('relay');
              setFormError('');
            }}
          >
            {t('connect.mode.relay')}
          </button>
        </div>

        <form onSubmit={submit} className="connect-form">
          {mode === 'direct' ? (
            <>
              <label className="field">
                <span>{t('connect.field.baseUrl')}</span>
                <input
                  name="baseUrl"
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  placeholder={DEFAULT_BASE_URL}
                  spellCheck={false}
                  autoComplete="off"
                />
                <small>{t('connect.field.baseUrlHint')}</small>
              </label>

              <label className="field">
                <span>{t('connect.field.token')}</span>
                <input
                  name="token"
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                  placeholder={t('connect.field.tokenPlaceholder')}
                  type="password"
                  spellCheck={false}
                  autoComplete="off"
                />
                <small>
                  {t('connect.field.tokenHint')} <code>cat ~/.nini/token</code>
                </small>
              </label>
            </>
          ) : (
            <>
              <label className="field">
                <span>{t('connect.field.relayUrl')}</span>
                <input
                  name="relayUrl"
                  value={relayUrl}
                  onChange={(event) => setRelayUrl(event.target.value)}
                  placeholder={DEFAULT_RELAY_HOST}
                  spellCheck={false}
                  autoComplete="off"
                />
                <small>{t('connect.field.relayUrlHint')}</small>
              </label>

              <label className="field">
                <span>{t('connect.field.code')}</span>
                <input
                  name="code"
                  value={code}
                  onChange={(event) => setCode(event.target.value.toUpperCase())}
                  onBlur={() => setCode((current) => formatRelayCode(current))}
                  placeholder="XXXXX-XXXXX"
                  inputMode="text"
                  autoComplete="one-time-code"
                  spellCheck={false}
                />
                <small>
                  {t('connect.field.codeHint.before')}
                  <code>nini pair</code>
                  {t('connect.field.codeHint.after')}
                </small>
              </label>
            </>
          )}

          <button type="submit" className="btn primary block" disabled={busy !== null}>
            {busy === 'live'
              ? t('connect.submit.busy')
              : mode === 'relay'
                ? t('connect.submit.relay')
                : t('connect.submit')}
          </button>
        </form>

        {formError && (
          <p className="connect-error" role="alert">
            {formError}
          </p>
        )}
        {!formError && copy && (
          <p className="connect-error" role="alert">
            {copy.title}：{copy.body}
            {rawDetail ? (
              <>
                <br />
                <span className="muted small">{rawDetail}</span>
              </>
            ) : null}
          </p>
        )}
        {status === 'connecting' && (
          <p className="muted">
            {mode === 'relay' ? t('connect.status.relay') : t('connect.status.direct')}
          </p>
        )}

        {remoteChoice && (
          <div className="connect-choice" role="alertdialog" aria-label={t('connect.choice.title')}>
            <strong>{t('connect.choice.title')}</strong>
            <p className="muted small">{t('connect.choice.body')}</p>
            <button
              type="button"
              className="btn primary block"
              onClick={() => void openAsClientWindow(remoteChoice)}
            >
              {t('connect.choice.newWindow')}
            </button>
            <button
              type="button"
              className="btn block"
              onClick={() => void stopAndOpenClient(remoteChoice)}
            >
              {t('connect.choice.stopSwitch')}
            </button>
            <button type="button" className="btn ghost block" onClick={() => setRemoteChoice(null)}>
              {t('connect.choice.cancel')}
            </button>
          </div>
        )}
        {choiceNote && <p className="muted small">{choiceNote}</p>}

        {!isClient && (
          <>
            <div className="connect-divider">
              <span>{t('connect.or')}</span>
            </div>

            <button
              type="button"
              className="btn block"
              disabled={busy !== null}
              onClick={() => void enterMock()}
            >
              {busy === 'mock' ? t('connect.mock.busy') : t('connect.mock.enter')}
            </button>
            <p className="muted small">{t('onboard.mock.hint')}</p>
          </>
        )}
      </div>
    </div>
  );
}
