import clsx from 'clsx';
import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';

import {
  DEFAULT_BASE_URL,
  DEFAULT_RELAY_URL,
  formatRelayCode,
  isRelayCode,
  loadConnectionForm,
  normalizeRelayCode,
  type ConnectionConfig,
  type ConnectionMode,
} from '../lib/api';
import { connectErrorCopy } from '../lib/errorCopy';
import { t } from '../lib/i18n';
import { useStore } from '../store/useStore';

export function ConnectPage() {
  const navigate = useNavigate();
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
  const [relayUrl, setRelayUrl] = useState(
    initial?.mode === 'relay' ? initial.relayUrl : DEFAULT_RELAY_URL,
  );
  const [code, setCode] = useState(initial?.mode === 'relay' ? initial.code : '');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState<'live' | 'mock' | null>(null);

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
    setBusy('live');
    await connectLive(config);
    setBusy(null);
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
            <h1>{t('connect.title')}</h1>
            <p className="muted">{t('connect.subtitle')}</p>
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
                  placeholder="wss://relay.example.com"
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
      </div>
    </div>
  );
}
