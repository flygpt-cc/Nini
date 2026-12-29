import clsx from 'clsx';
import { useEffect, useRef, useState, type FormEvent } from 'react';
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
import {
  autoConnectEnabled,
  desktopInvoke,
  loadLastClientForm,
  loadPairings,
  markClientConnected,
  maskToken,
  recordPairing,
  removePairing,
  renamePairing,
  type Pairing,
} from '../lib/desktop';
import { connectErrorCopy } from '../lib/errorCopy';
import { t } from '../lib/i18n';
import { currentWindowMode } from '../lib/mode';
import { initialRelayUrl } from '../lib/relayDefaults';
import { useStore } from '../store/useStore';
import { BrandMark } from './BrandMark';

/** `/api/info` as the shell needs it: the daemon's stable relay machine id. */
interface ServerWithRelay {
  name?: string;
  relay?: { machine_id?: string } | null;
}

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

  // The shell may have neutralised the auto-connect record for a blank client
  // window (so reopening it does not silently reconnect); the last connection is
  // still available for prefill under `nini.desktop.lastClient`.
  const [initial] = useState(
    () => loadConnectionForm() ?? (isClient ? loadLastClientForm() : null),
  );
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
  // The relay pairing address book (client windows only) + its inline editor.
  const [pairings, setPairings] = useState<Pairing[]>([]);
  const [pairingNote, setPairingNote] = useState('');
  const [renameId, setRenameId] = useState('');
  const [renameValue, setRenameValue] = useState('');
  const codeField = useRef<HTMLInputElement | null>(null);

  const refreshPairings = async () => {
    setPairings(await loadPairings());
  };

  /** The daemon's immutable identity — the pairing dedupe key. */
  const pairingIdentity = (): { machineId: string; machine: string } => {
    const state = useStore.getState();
    const server = state.server as unknown as ServerWithRelay | undefined;
    const machineId = String(server?.relay?.machine_id ?? state.relayMachine ?? '').trim();
    const machine = String(server?.name ?? '').trim() || machineId;
    return { machineId, machine };
  };

  /**
   * Persist one successful relay connection in the address book. Requires the
   * daemon's `machine_id`; without it nothing is written (a relay host is not an
   * identity — that key made every machine behind one relay overwrite the rest).
   */
  const finishRelayConnection = async (fallback?: {
    machineId?: string;
    machine?: string;
    relayUrl?: string;
    clientToken?: string;
  }) => {
    const stored = loadConnectionForm();
    if (stored?.mode !== 'relay') return;
    const identity = pairingIdentity();
    const machineId = (fallback?.machineId || identity.machineId).trim();
    if (!machineId) {
      console.warn('[nini] relay connected without a machine id; pairing not recorded');
      return;
    }
    const machine = (fallback?.machine || identity.machine).trim() || machineId;
    const next = await recordPairing({
      machineId,
      machine,
      relayUrl: stored.relayUrl || fallback?.relayUrl || '',
      code: typeof stored.code === 'string' ? stored.code : '',
      clientToken: stored.clientToken || fallback?.clientToken || '',
    });
    if (next) setPairings(next);
  };

  useEffect(() => {
    if (!isClient) return;
    void refreshPairings();
  }, [isClient]);

  // A relay record is only a prefill (the shell never auto-connects it): this
  // page owns the connection because it is the only place that sees the
  // daemon's machine id. A record with a token or a code connects right away;
  // one with neither is an expired pairing and asks for a new code.
  const relayPrefill = initial?.mode === 'relay' ? initial : null;
  const needsNewCode =
    !!relayPrefill && !isRelayCode(relayPrefill.code ?? '') && !relayPrefill.clientToken;
  const canAutoConnect =
    !!relayPrefill && !needsNewCode && isClient && autoConnectEnabled();
  const autoTried = useRef(false);
  useEffect(() => {
    if (!canAutoConnect || !relayPrefill || autoTried.current) return;
    autoTried.current = true;
    const state = useStore.getState();
    if (state.status !== 'idle' || state.transport) return;
    setBusy('live');
    void (async () => {
      await connectLive({
        mode: 'relay',
        relayUrl: relayPrefill.relayUrl,
        code: relayPrefill.code ?? '',
        clientToken: relayPrefill.clientToken,
      });
      setBusy(null);
      if (useStore.getState().status === 'connected') {
        markClientConnected();
        await finishRelayConnection({
          relayUrl: relayPrefill.relayUrl,
          clientToken: relayPrefill.clientToken,
        });
      }
    })();
    // Runs once for the shell-seeded prefill.
  }, []);

  useEffect(() => {
    if (!isClient || !needsNewCode) return;
    setMode('relay');
    setPairingNote(t('pairing.expiredHint'));
    window.setTimeout(() => codeField.current?.focus(), 80);
  }, []);

  useEffect(() => {
    if (status === 'connected') navigate('/', { replace: true });
  }, [status, navigate]);

  /** 「最近」 one click: connect with the stored token (never a code). */
  const connectPairing = async (entry: Pairing) => {
    setMode('relay');
    setRelayUrl(entry.relayUrl);
    setCode('');
    setPairingNote('');
    // No usable credential (expired, or a record from before tokens were
    // stored): ask for a new code instead of pretending to connect.
    if (entry.expired || !entry.code) {
      setPairingNote(t('pairing.expiredHint'));
      window.setTimeout(() => codeField.current?.focus(), 0);
      return;
    }
    setBusy('live');
    await connectLive({
      mode: 'relay',
      relayUrl: entry.relayUrl,
      code: entry.code,
      clientToken: entry.clientToken,
    });
    setBusy(null);
    if (useStore.getState().status === 'connected') {
      markClientConnected();
      await finishRelayConnection({
        machineId: entry.machineId,
        machine: entry.machine,
        relayUrl: entry.relayUrl,
        clientToken: entry.clientToken,
      });
    }
  };

  /** 「用新配对码更新」: prefill this relay and let the user paste a code. */
  const updatePairing = (entry: Pairing) => {
    setMode('relay');
    setRelayUrl(entry.relayUrl);
    setCode('');
    setFormError('');
    setPairingNote(t('pairing.rekeyHint'));
    window.setTimeout(() => codeField.current?.focus(), 0);
  };

  const saveRename = async () => {
    if (!renameId) return;
    setPairings((await renamePairing(renameId, renameValue)) ?? pairings);
    setRenameId('');
    setRenameValue('');
  };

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
    // A connection made *inside* the client console never went through the
    // shell, so it has to report itself: otherwise the tray address book and the
    // next launch keep showing an older machine (or nothing at all).
    if (isClient && useStore.getState().status === 'connected') {
      markClientConnected();
      if (config.mode === 'relay') {
        await finishRelayConnection({ relayUrl: config.relayUrl });
      } else {
        void desktopInvoke('nini_desktop_record_remote', { remote: remoteArgs(config) });
      }
    }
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
          <BrandMark />
          <div>
            <h1>{isClient ? t('connect.clientTitle') : t('connect.title')}</h1>
            {/* Host mode: the positioning line (`docs/brand/POSITIONING-v2.md`)
                replaces the old "Nini does not host your sessions" subtitle —
                both said where the session lives, and two one-liners of the same
                claim on one card compete. Client mode keeps its own subtitle: it
                answers an operational question (this window starts no service),
                not the positioning one. */}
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
                  {t('connect.field.tokenHint')}{' '}
                  <code>cat ~/.nini/workspaces/default/token</code>
                </small>
              </label>
            </>
          ) : (
            <>
              {isClient && (
                <div className="remote-recent pairing-book">
                  <h3>{t('pairing.title')}</h3>
                  {pairings.length === 0 ? (
                    <p className="muted small">{t('pairing.empty')}</p>
                  ) : (
                    <ul>
                      {pairings.map((entry) => (
                        <li key={`${entry.machineId}|${entry.relayUrl}`}>
                          <div
                            style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}
                          >
                            <button
                              type="button"
                              className="remote-recent-item"
                              style={{ flex: 1, minWidth: 0 }}
                              disabled={busy !== null}
                              title={
                                entry.expired ? t('pairing.expiredHint') : t('pairing.connectHint')
                              }
                              onClick={() => void connectPairing(entry)}
                            >
                              <span className="remote-recent-machine">{entry.machine}</span>
                              <span className="remote-recent-target">
                                {maskToken(entry.clientToken)}
                              </span>
                              <span className="remote-recent-kind">
                                {entry.expired ? t('pairing.expired') : t('pairing.paired')}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="btn ghost small"
                              onClick={() => updatePairing(entry)}
                            >
                              {t('pairing.rekey')}
                            </button>
                            <button
                              type="button"
                              className="btn ghost small"
                              onClick={() => {
                                setRenameId(entry.id);
                                setRenameValue(entry.machine);
                              }}
                            >
                              {t('pairing.rename')}
                            </button>
                            <button
                              type="button"
                              className="btn ghost small"
                              onClick={() => {
                                void (async () => {
                                  const next = await removePairing(entry.id);
                                  if (next) setPairings(next);
                                })();
                              }}
                            >
                              {t('pairing.delete')}
                            </button>
                          </div>
                          {renameId === entry.id && (
                            <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                              <input
                                value={renameValue}
                                onChange={(event) => setRenameValue(event.target.value)}
                                placeholder={entry.machine}
                                style={{ flex: 1 }}
                                autoComplete="off"
                              />
                              <button
                                type="button"
                                className="btn small"
                                onClick={() => void saveRename()}
                              >
                                {t('pairing.renameSave')}
                              </button>
                              <button
                                type="button"
                                className="btn ghost small"
                                onClick={() => setRenameId('')}
                              >
                                {t('remote.cancel')}
                              </button>
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {pairingNote && <p className="muted small">{pairingNote}</p>}
                </div>
              )}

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
                  ref={codeField}
                  name="code"
                  value={code}
                  onChange={(event) => setCode(event.target.value.toUpperCase())}
                  onBlur={() => setCode((current) => formatRelayCode(current))}
                  placeholder="XXXXX-XXXXX"
                  inputMode="text"
                  // T714: 与 App 的配对码输入框同一套键盘行为 —— 文本键盘（不是数字，
                  // 码里有 `-`）、iOS 的 one-time-code 建议、首字母自动大写（码是
                  // 大写字母 + 数字），以及 11 字符上限（`XXXXX-XXXXX`）。粘贴同样
                  // 走这一步：`onChange` 先整体转大写，`onBlur` 再按 `formatRelayCode`
                  // 补出中间的 `-`，所以带不带连字符、全小写的粘贴都能用。
                  autoCapitalize="characters"
                  maxLength={11}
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
