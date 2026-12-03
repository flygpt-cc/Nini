import { useEffect, useRef, useState, type FormEvent } from 'react';

import { DEFAULT_RELAY_HOST, DEFAULT_RELAY_URL } from '../lib/api';
import {
  checkRemoteDraft,
  draftFromRecent,
  formatRelayCode,
  isRelayCode,
  remoteFromRecent,
  submitRemote,
  type RemoteDraft,
} from '../lib/desktopMode';
import { loadDesktopRecent, type DesktopRecent, type RecentMachine } from '../lib/desktopProjects';
import { t } from '../lib/i18n';
import { useStore } from '../store/useStore';

const EMPTY_DRAFT: RemoteDraft = {
  tab: 'direct',
  baseUrl: '',
  token: '',
  // Same default as the connect page; switching to the relay tab shows it, and a
  // typed/cleared value is never overwritten afterwards.
  relayUrl: DEFAULT_RELAY_URL,
  code: '',
};

const ERROR_COPY: Record<'direct-url' | 'relay-url' | 'code', string> = {
  'direct-url': 'remote.error.directUrl',
  'relay-url': 'remote.error.relayUrl',
  code: 'remote.error.code',
};

/**
 * 「远程」配置 sheet — opened from the `本机 | 远程` switch (and the tray, via
 * `nini://remote-entry`). It overlays the host window and never touches this
 * window's project, token or daemon: 「在远程窗口打开」 hands the remote to the
 * shell, which creates/focuses `client-1`.
 */
export function RemoteSheet({
  open,
  onClose,
  prefill = null,
}: {
  open: boolean;
  onClose: () => void;
  /** An expired/legacy pairing: open on the relay tab with its URL filled. */
  prefill?: { relayUrl?: string; machine?: string } | null;
}) {
  const notify = useStore((state) => state.notify);
  const [draft, setDraft] = useState<RemoteDraft>(EMPTY_DRAFT);
  const [error, setError] = useState<'' | 'direct-url' | 'relay-url' | 'code'>('');
  const [busy, setBusy] = useState(false);
  const [recent, setRecent] = useState<DesktopRecent>({ projects: [], machines: [] });
  const firstField = useRef<HTMLInputElement | null>(null);
  const prefillRelay = prefill?.relayUrl ?? '';
  const prefillMachine = prefill?.machine ?? '';

  // Fresh recents every time the sheet opens; a stale list would hide a machine
  // connected to from another window a minute ago.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void loadDesktopRecent().then((next) => {
      if (alive) setRecent(next);
    });
    return () => {
      alive = false;
    };
  }, [open]);

  // Esc closes; the scrim click is the other way out. Reset on close so the
  // next open starts clean instead of replaying the previous error.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) {
      setDraft(EMPTY_DRAFT);
      setError('');
      setBusy(false);
      return;
    }
    // An expired pairing lands on the relay tab with its URL prefilled: the
    // only honest action left is a fresh code. Everything else starts clean.
    setDraft(prefillRelay ? { ...EMPTY_DRAFT, tab: 'relay', relayUrl: prefillRelay } : EMPTY_DRAFT);
    setError('');
    const timer = window.setTimeout(() => firstField.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [open, prefillRelay, prefillMachine]);

  if (!open) return null;

  const update = (patch: Partial<RemoteDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setError('');
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const check = checkRemoteDraft(draft);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setBusy(true);
    const result = await submitRemote(check.remote);
    setBusy(false);
    if (result.ok) {
      // The client window takes focus — that *is* the feedback.
      onClose();
      return;
    }
    const detail = result.message.trim();
    notify(
      detail ? `${t('mode.connectRemoteFailed')}${detail}` : t('mode.connectRemoteFailed').trim(),
      'error',
    );
  };

  /** 「最近」 one click: open/refocus the client window with that record. */
  const connectRecent = async (entry: RecentMachine) => {
    const target = remoteFromRecent(entry);
    // A relay code is short lived: without a valid one the only honest action is
    // to prefill the form so it can be pasted again.
    if (target.relay && !isRelayCode(target.code ?? '')) {
      setDraft(draftFromRecent(entry));
      setError('code');
      window.setTimeout(() => firstField.current?.focus(), 0);
      return;
    }
    setBusy(true);
    const result = await submitRemote(target);
    setBusy(false);
    if (result.ok) {
      onClose();
      return;
    }
    const detail = result.message.trim();
    notify(
      detail ? `${t('mode.connectRemoteFailed')}${detail}` : t('mode.connectRemoteFailed').trim(),
      'error',
    );
  };

  return (
    <>
      <button className="remote-sheet-scrim" aria-label={t('remote.cancel')} onClick={onClose} />
      <div
        className="remote-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={t('remote.title')}
        data-tab={draft.tab}
      >
        <div className="remote-sheet-head">
          <div>
            <h2>{t('remote.title')}</h2>
            <p className="muted small">{t('mode.connectRemoteHint')}</p>
            {prefillRelay && (
              <p className="muted small remote-prefill">
                {prefillMachine ? `${prefillMachine} · ` : ''}
                {t('machines.expiredHint')}
              </p>
            )}
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label={t('remote.cancel')}
          >
            ×
          </button>
        </div>

        <div className="mode-switch" role="tablist" aria-label={t('remote.title')}>
          <button
            type="button"
            role="tab"
            id="remote-tab-direct"
            aria-selected={draft.tab === 'direct'}
            className={draft.tab === 'direct' ? 'mode-btn is-active' : 'mode-btn'}
            onClick={() => update({ tab: 'direct' })}
          >
            {t('remote.tab.direct')}
          </button>
          <button
            type="button"
            role="tab"
            id="remote-tab-relay"
            aria-selected={draft.tab === 'relay'}
            className={draft.tab === 'relay' ? 'mode-btn is-active' : 'mode-btn'}
            onClick={() => update({ tab: 'relay' })}
          >
            {t('remote.tab.relay')}
          </button>
        </div>

        <form className="remote-form" onSubmit={submit}>
          {draft.tab === 'direct' ? (
            <>
              <label className="field">
                <span>{t('remote.field.baseUrl')}</span>
                <input
                  ref={firstField}
                  name="remoteBaseUrl"
                  value={draft.baseUrl}
                  onChange={(event) => update({ baseUrl: event.target.value })}
                  placeholder="http://mac-mini.local:4096"
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
              <label className="field">
                <span>{t('remote.field.token')}</span>
                <input
                  name="remoteToken"
                  value={draft.token}
                  onChange={(event) => update({ token: event.target.value })}
                  placeholder={t('remote.field.tokenHint')}
                  type="password"
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
            </>
          ) : (
            <>
              <label className="field">
                <span>{t('remote.field.relayUrl')}</span>
                <input
                  ref={firstField}
                  name="remoteRelayUrl"
                  value={draft.relayUrl}
                  onChange={(event) => update({ relayUrl: event.target.value })}
                  placeholder={DEFAULT_RELAY_HOST}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
              <label className="field">
                <span>{t('remote.field.code')}</span>
                <input
                  name="remoteCode"
                  value={draft.code}
                  onChange={(event) => update({ code: event.target.value.toUpperCase() })}
                  onBlur={() => update({ code: formatRelayCode(draft.code) })}
                  placeholder="XXXXX-XXXXX"
                  autoComplete="one-time-code"
                  spellCheck={false}
                />
                <small>{t('remote.field.codeHint')}</small>
              </label>
            </>
          )}

          {error && (
            <p className="connect-error" role="alert">
              {t(ERROR_COPY[error])}
            </p>
          )}

          <div className="remote-sheet-actions">
            <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
              {t('remote.cancel')}
            </button>
            <button type="submit" className="btn primary" disabled={busy}>
              {t('remote.submit')}
            </button>
          </div>
        </form>

        <div className="remote-recent">
          <h3>{t('remote.recent')}</h3>
          {recent.machines.length === 0 ? (
            <p className="muted small">{t('remote.recentEmpty')}</p>
          ) : (
            <ul>
              {recent.machines.map((machine) => (
                <li key={machine.machine}>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <button
                      type="button"
                      className="remote-recent-item"
                      title={t('remote.recent.fill')}
                      style={{ flex: 1, minWidth: 0 }}
                      onClick={() => {
                        const next = draftFromRecent({
                          url: machine.url,
                          relay: machine.relay,
                          code: machine.code,
                          token: machine.token,
                        });
                        setDraft(next);
                        setError('');
                        window.setTimeout(() => firstField.current?.focus(), 0);
                      }}
                    >
                      <span className="remote-recent-machine">{machine.machine}</span>
                      <span className="remote-recent-target">
                        {machine.relay || machine.url || '—'}
                      </span>
                      <span className="remote-recent-kind">
                        {machine.relay ? t('remote.tab.relay') : t('remote.tab.direct')}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn small"
                      disabled={busy}
                      title={t('remote.recent.connectHint')}
                      onClick={() => void connectRecent(machine)}
                    >
                      {t('remote.recent.connect')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </>
  );
}
