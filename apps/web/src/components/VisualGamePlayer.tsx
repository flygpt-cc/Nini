/**
 * Full-screen NGE Web player for `kind: 'visual'` cards (T1342).
 *
 * Renders the Godot Web export in an `<iframe>` and speaks
 * `nini.hostbridge/1` with it: receives `runtime.hello`, answers
 * `host.hello` + `host.launch { packId, mode: 'play' }`, tracks
 * `game.event`/`game.state`/`game.exit`, shows a 20 s timeout (with a readable
 * hint pointing at `scripts/build-web-runtime.sh` / `/games/nge/web/`) instead
 * of a silent white screen, and posts `host.stop` before unmounting.
 *
 * All pure logic (URL, trust check, validation, state machine) lives in
 * `../lib/entertainment/ngeWebPlayer.ts` and is unit-tested in Node; this file
 * only binds it to the DOM.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { visualOrientation, type VisualGameCard } from '../../../mobile/src/entertainment/visual';
import { t } from '../lib/i18n';
import {
  buildNgeWebUrl,
  createHostStop,
  initialNgePlayerState,
  isTrustedFrameMessage,
  ngePlayerPending,
  ngePlayerStatusKey,
  NGE_LOAD_TIMEOUT_MS,
  ngeWebBase,
  postTargetOrigin,
  reduceNgePlayer,
  resolveNgeWebOrigin,
  type NgePlayerAction,
  type NgePlayerState,
} from '../lib/entertainment/ngeWebPlayer';

export interface VisualGamePlayerProps {
  card: VisualGameCard;
  /** Web export base; defaults to `VITE_NGE_WEB_BASE` or `/games/nge/web/index.html`. */
  baseUrl?: string;
  onClose(): void;
  /** Test/diagnostic hook: called whenever the bridge state changes. */
  onStateChange?(state: NgePlayerState): void;
  /** Timeout for the first handshake / launch (default 20 s). */
  timeoutMs?: number;
}

const FALLBACK_ORIGIN = 'http://localhost';

export function VisualGamePlayer({
  card,
  baseUrl,
  onClose,
  onStateChange,
  timeoutMs = NGE_LOAD_TIMEOUT_MS,
}: VisualGamePlayerProps) {
  const resolvedBase = useMemo(() => ngeWebBase(baseUrl), [baseUrl]);
  const pageOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : FALLBACK_ORIGIN;
  const expectedOrigin = useMemo(
    () => resolveNgeWebOrigin(resolvedBase, pageOrigin),
    [resolvedBase, pageOrigin],
  );
  const targetOrigin = useMemo(() => postTargetOrigin(expectedOrigin), [expectedOrigin]);
  const frameUrl = useMemo(() => {
    try {
      return buildNgeWebUrl(resolvedBase, {
        packId: card.packId,
        mode: 'play',
        parentOrigin: pageOrigin,
      });
    } catch {
      return '';
    }
  }, [card.packId, pageOrigin, resolvedBase]);

  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<NgePlayerState>(() => initialNgePlayerState(card.packId));
  const stateRef = useRef(state);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const apply = useCallback(
    (action: NgePlayerAction) => {
      const current = stateRef.current;
      const { state: next, effects } = reduceNgePlayer(current, action);
      if (next === current) return;
      stateRef.current = next;
      setState(next);
      const target = iframeRef.current?.contentWindow;
      if (target) {
        for (const effect of effects) {
          try {
            target.postMessage(effect, targetOrigin);
          } catch {
            // A frame torn down mid-handshake cannot receive the message; the
            // timeout/close path surfaces it instead of throwing inside event.
          }
        }
      }
    },
    [targetOrigin],
  );

  // Reset when the card changes (a different visual game reuses the modal).
  useEffect(() => {
    const fresh = initialNgePlayerState(card.packId);
    stateRef.current = fresh;
    setState(fresh);
    setAttempt((value) => value + 1);
  }, [card.packId]);

  useEffect(() => {
    onStateChange?.(state);
  }, [onStateChange, state]);

  // Handshake / protocol messages from the iframe. Only events whose source is
  // this iframe's contentWindow and whose origin is the expected runtime origin
  // are considered; the payload is validated after that.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (
        !isTrustedFrameMessage(event, {
          expectedOrigin,
          frameWindow: frame?.contentWindow ?? null,
        })
      ) {
        return;
      }
      apply({ kind: 'message', data: event.data, trusted: true });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [apply, attempt, expectedOrigin]);

  // One timeout per attempt (mount / retry): covers wasm download, no runtime
  // files at all, and a runtime that never answers the handshake.
  useEffect(() => {
    const timer = setTimeout(() => apply({ kind: 'timeout' }), timeoutMs);
    return () => clearTimeout(timer);
  }, [apply, attempt, timeoutMs]);

  // Same-origin preflight: a missing export (404) becomes a readable error
  // immediately instead of waiting for the timeout. Cross-origin dev hosts skip
  // this (CORS) and rely on iframe error + timeout.
  useEffect(() => {
    if (!frameUrl || typeof fetch !== 'function' || expectedOrigin !== pageOrigin) return undefined;
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(frameUrl, { method: 'GET', cache: 'no-store' });
        if (!cancelled && !response.ok) {
          apply({ kind: 'error', errorKind: 'load', detail: `HTTP ${response.status}` });
        }
      } catch {
        if (!cancelled) apply({ kind: 'error', errorKind: 'load', detail: 'network error' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apply, attempt, expectedOrigin, frameUrl, pageOrigin]);

  const retry = useCallback(() => {
    const fresh = initialNgePlayerState(card.packId);
    stateRef.current = fresh;
    setState(fresh);
    setAttempt((value) => value + 1);
  }, [card.packId]);

  const close = useCallback(() => {
    const target = iframeRef.current?.contentWindow;
    if (target) {
      try {
        target.postMessage(createHostStop(), targetOrigin);
      } catch {
        // Closing must always unmount the player.
      }
    }
    onClose();
  }, [onClose, targetOrigin]);

  const orientation = visualOrientation(card);
  const statusKey = ngePlayerStatusKey(state);
  const statusText = t(statusKey, { reason: state.errorDetail ?? 'unknown' });
  const isError = state.phase === 'error';
  const pending = ngePlayerPending(state);
  const hint = t('entertainment.visual.error.hint');
  const frameTitle = t('entertainment.visual.frameTitle', { title: card.title });

  return (
    <div
      className={orientation === 'portrait' ? 'nge-player nge-player--portrait' : 'nge-player'}
      data-testid="nge-player"
      data-phase={state.phase}
      data-pack={card.packId}
      data-orientation={orientation}
      role="dialog"
      aria-modal="true"
      aria-label={frameTitle}
    >
      <header className="nge-player-head">
        <div className="nge-player-titles">
          <span className="nge-player-title">{card.title}</span>
          <span className="nge-player-status" data-testid="nge-player-status" role="status">
            {statusText}
          </span>
        </div>
        <div className="nge-player-actions">
          {isError || state.phase === 'exited' ? (
            <button
              type="button"
              className="nge-player-btn"
              data-testid="nge-player-retry"
              onClick={retry}
            >
              {t('entertainment.visual.retry')}
            </button>
          ) : null}
          <button
            type="button"
            className="nge-player-btn nge-player-close"
            data-testid="nge-player-close"
            onClick={close}
          >
            {t('entertainment.visual.close')}
          </button>
        </div>
      </header>
      <div className="nge-player-body">
        {frameUrl ? (
          <iframe
            key={attempt}
            ref={iframeRef}
            className="nge-player-frame"
            data-testid="nge-player-frame"
            data-orientation={orientation}
            title={frameTitle}
            src={frameUrl}
            sandbox="allow-scripts allow-same-origin"
            allow="fullscreen; autoplay"
            onError={() => apply({ kind: 'error', errorKind: 'load', detail: 'iframe error' })}
          />
        ) : null}
        {pending ? (
          <div className="nge-player-loading" data-testid="nge-player-loading">
            <span className="nge-player-spinner" aria-hidden="true" />
            <span>{t('entertainment.visual.loading')}</span>
          </div>
        ) : null}
        {isError ? (
          <div className="nge-player-error" data-testid="nge-player-error" role="alert">
            <p className="nge-player-error-title">{t('entertainment.visual.error.title')}</p>
            <p className="nge-player-error-text" data-testid="nge-player-error-text">
              {statusText}
            </p>
            <p className="nge-player-error-hint" data-testid="nge-player-error-hint">
              {hint}
            </p>
            <button
              type="button"
              className="nge-player-btn"
              data-testid="nge-player-retry-inline"
              onClick={retry}
            >
              {t('entertainment.visual.retry')}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
