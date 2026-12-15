/**
 * 「重启服务」 — the daemon's remote restart (`POST /api/service/restart`) wired
 * into the console's diagnostics page.
 *
 * The request answers **202** and then the process it targeted goes away, so the
 * panel cannot treat the response as the outcome: it watches `GET /api/info`
 * (`lib/restart.ts#watchRestart`) and only then says 「已重启 · 版本 X」. A timeout
 * prints the exact SSH recovery command and never promises a silent comeback.
 *
 * Rendered only when `/api/info.capabilities` carries `service.restart`; an older
 * daemon sees no button and receives no request.
 */

import clsx from 'clsx';
import { useEffect, useReducer, useRef, useState } from 'react';

import { serviceErrorCopyFromError } from '../lib/errorCopy';
import { t } from '../lib/i18n';
import {
  INITIAL_RESTART_STATE,
  performRestart,
  recoveryCommand,
  restartNotice,
  restartPanelVisible,
  restartReducer,
  restartView,
  servicePort,
} from '../lib/restart';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

export function RestartPanel() {
  // Copy is read through `t()`, so a language switch must re-render the panel.
  useLang();
  const transport = useStore((state) => state.transport);
  const capabilities = useStore((state) => state.server?.capabilities);
  const actorRole = useStore((state) => state.server?.actor_role);
  // Direct mode knows the URL it dialled; relay mode does not, so the recovery
  // command falls back to `nini serve`'s default port.
  const baseUrl = useStore((state) => state.uploadBaseUrl);
  const supported = restartPanelVisible(capabilities, actorRole);
  const [state, dispatch] = useReducer(restartReducer, INITIAL_RESTART_STATE);
  const [lastError, setLastError] = useState<string | null>(null);
  /** From 「确认重启」 to the end of the watch: the button may not fire again. */
  const inFlight = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const port = servicePort(baseUrl);
  const view = restartView(state, port);
  const statusKey = view.statusKey;
  const statusParams = view.statusParams ?? undefined;

  // A previous failed restart is recorded on the daemon (`/api/info.restart`).
  // Read it once on entry; every successful poll below refreshes it, so the
  // warning disappears as soon as a restart actually lands.
  useEffect(() => {
    if (!supported || !transport) return;
    const controller = new AbortController();
    void transport.transport
      .request<unknown>('GET', '/api/info', undefined, { signal: controller.signal })
      .then((raw) => {
        if (!controller.signal.aborted) setLastError(restartNotice(raw).lastError);
      })
      .catch(() => {
        /* the panel works without the notice */
      });
    return () => controller.abort();
  }, [supported, transport]);

  // Leaving the page must stop the poll and settle the pending watch.
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  if (!supported || !transport) return null;

  const submit = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    dispatch({ type: 'submit' });
    try {
      const result = await performRestart({
        post: () =>
          transport.transport.request(
            'POST',
            '/api/service/restart',
            { wait: false },
            { signal: controller.signal },
          ),
        probe: async () => {
          // `/api/info` is cached for 5 s by the transport, which would let a
          // pre-restart answer pass for the recovered one. The watch must read
          // through: `cache: false` disables both the TTL cache and the merge.
          const raw = await transport.transport.request<unknown>('GET', '/api/info', undefined, {
            signal: controller.signal,
            cache: false,
          });
          setLastError(restartNotice(raw).lastError);
          return raw;
        },
        onPhase: (phase) => {
          if (phase === 'busy') dispatch({ type: 'busy' });
        },
        // T1235 — `restart_helper_failed` (and any known server code) shows its
        // localized sentence instead of the raw English detail behind a fixed
        // 「重启失败」 line. Unknown failures keep the old message path.
        describeError: (error) => {
          const message = error instanceof Error ? error.message : String(error);
          const copy = serviceErrorCopyFromError(error);
          return copy ? { message, copy: `${copy.title} · ${copy.body}` } : { message };
        },
        signal: controller.signal,
      });
      dispatch({ type: 'settled', result });
    } finally {
      inFlight.current = false;
      abortRef.current = null;
    }
  };

  return (
    <section className="restart-panel" data-testid="restart-panel" data-phase={state.phase}>
      <div className="restart-head">
        <div>
          <h2 className="insights-card-label">{t('restart.card.title')}</h2>
          <p className="insights-hint">{t('restart.card.hint')}</p>
        </div>
        <button
          type="button"
          className="btn small ghost"
          data-testid="restart-button"
          disabled={view.buttonDisabled}
          onClick={() => dispatch({ type: 'open' })}
        >
          {t('restart.action')}
        </button>
      </div>

      {view.confirmOpen && (
        <div
          className="restart-confirm"
          role="alertdialog"
          aria-label={t('restart.confirm.title')}
          data-testid="restart-confirm"
        >
          <p className="restart-confirm-title">{t('restart.confirm.title')}</p>
          <p className="insights-hint">{t('restart.confirm.body')}</p>
          <div className="restart-confirm-actions">
            <button
              type="button"
              className="btn small ghost"
              data-testid="restart-cancel"
              onClick={() => dispatch({ type: 'cancel' })}
            >
              {t('action.cancel')}
            </button>
            <button
              type="button"
              className="btn small"
              data-testid="restart-confirm-go"
              onClick={() => void submit()}
            >
              {t('restart.confirm.action')}
            </button>
          </div>
        </div>
      )}

      {statusKey && (
        <p
          className={clsx('restart-status', `is-${view.tone}`)}
          role="status"
          data-testid="restart-status"
        >
          {t(statusKey, statusParams)}
        </p>
      )}

      {!statusKey && view.statusText && (
        <p
          className={clsx('restart-status', `is-${view.tone}`)}
          role="status"
          data-testid="restart-status"
        >
          {view.statusText}
        </p>
      )}

      {state.phase === 'restarting' && (
        <p className="insights-hint" data-testid="restart-waiting-hint">
          {t('restart.state.restartingHint')}
        </p>
      )}

      {view.recoveryCommand && (
        <>
          <p className="insights-hint" data-testid="restart-timeout-hint">
            {t('restart.state.timeoutHint')}
          </p>
          <code className="restart-command" data-testid="restart-command">
            {view.recoveryCommand}
          </code>
        </>
      )}

      {lastError && (
        <div className="restart-last-error" role="alert" data-testid="restart-last-error">
          <p className="restart-last-error-title">{t('restart.lastError', { error: lastError })}</p>
          <p className="insights-hint">{t('restart.lastErrorHint')}</p>
          <code className="restart-command" data-testid="restart-last-error-command">
            {recoveryCommand(port)}
          </code>
        </div>
      )}
    </section>
  );
}
