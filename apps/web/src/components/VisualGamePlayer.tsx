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
 * T1351: the game fills the whole viewport (`position: fixed; inset: 0`, black
 * stage) and the header is a translucent floating bar over the top edge with
 * 退出 (close) and 分享 (share the standalone H5 link: system share sheet when
 * `navigator.share` exists, otherwise copy the link with a visible toast).
 *
 * T1352: the bar is pinned to the very top edge (no safe-area offset), hides
 * itself after 3 s or on the first touch/pointer/key inside the game iframe,
 * and is brought back by a transparent top-centre hotspot
 * (`nge-player-bar-reveal`). Error / exited states keep the bar visible.
 *
 * T1355: only `phase === 'running'` starts the 5 s auto-hide timer (the old
 * 3 s timer expired while the 31 MB wasm was still loading, so 退出 / 分享 were
 * gone before the game appeared); `hideBar` is a no-op outside `running`; the
 * reveal handle is a visible 48×22 pill with three dots placed below the safe
 * area so it is neither invisible nor under the notch / Dynamic Island.
 *
 * All pure logic (URL, share URL, trust check, validation, state machine) lives
 * in `../lib/entertainment/ngeWebPlayer.ts` and is unit-tested in Node; this
 * file only binds it to the DOM.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { VisualGameCard } from '../../../mobile/src/entertainment/visual';
import { t } from '../lib/i18n';
import {
  buildNgeShareUrl,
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
  // Shareable standalone H5 link (no bridge / origin query, absolute URL).
  const shareUrl = useMemo(() => {
    try {
      return buildNgeShareUrl(resolvedBase, {
        packId: card.packId,
        mode: 'play',
        pageOrigin,
      });
    } catch {
      return '';
    }
  }, [card.packId, pageOrigin, resolvedBase]);

  const [attempt, setAttempt] = useState(0);
  const [shareNote, setShareNote] = useState<{
    kind: 'copied' | 'failed';
    text: string;
  } | null>(null);
  const shareNoteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [state, setState] = useState<NgePlayerState>(() => initialNgePlayerState(card.packId));
  const stateRef = useRef(state);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  // T1352: auto-hide floating bar + reveal handle.
  // T1355: only hide while the game is actually running; loading/paused/error
  // keep the bar visible, error/exited also force it back on.
  const [barVisible, setBarVisible] = useState(true);
  const frameBarCleanup = useRef<(() => void) | null>(null);
  const hideBar = useCallback(() => {
    if (stateRef.current.phase !== 'running') return;
    setBarVisible(false);
  }, []);
  const showBar = useCallback(() => setBarVisible(true), []);

  // Auto-hide after 5 s while the game is actually running; loading and
  // error / exited keep the bar visible so 退出 / 重试 are always reachable.
  useEffect(() => {
    if (!barVisible || state.phase !== 'running') return undefined;
    const timer = setTimeout(() => setBarVisible(false), 5000);
    return () => clearTimeout(timer);
  }, [barVisible, state.phase]);

  useEffect(() => {
    if (state.phase === 'error' || state.phase === 'exited') setBarVisible(true);
  }, [state.phase]);

  // The game iframe is same-origin in production (`/games/nge/web/`), so its
  // pointer/touch/key events can hide the bar too. Cross-origin frames throw
  // on `contentDocument`; we ignore them and rely on the body overlay/host.
  const detachFrameBarHide = useCallback(() => {
    frameBarCleanup.current?.();
    frameBarCleanup.current = null;
  }, []);

  const attachFrameBarHide = useCallback(() => {
    detachFrameBarHide();
    const frame = iframeRef.current;
    if (!frame) return;
    try {
      const doc = frame.contentDocument;
      if (!doc) return;
      const onInteract = () => hideBar();
      doc.addEventListener('pointerdown', onInteract, true);
      doc.addEventListener('touchstart', onInteract, true);
      doc.addEventListener('keydown', onInteract, true);
      frameBarCleanup.current = () => {
        try {
          doc.removeEventListener('pointerdown', onInteract, true);
          doc.removeEventListener('touchstart', onInteract, true);
          doc.removeEventListener('keydown', onInteract, true);
        } catch {
          // Frame torn down / navigated before cleanup.
        }
      };
    } catch {
      // Cross-origin frame: host-level pointerdown still hides the bar.
    }
  }, [detachFrameBarHide, hideBar]);

  useEffect(() => detachFrameBarHide, [detachFrameBarHide]);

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
    setBarVisible(true);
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
    setBarVisible(true);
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

  const clearShareNoteTimer = useCallback(() => {
    if (shareNoteTimer.current) {
      clearTimeout(shareNoteTimer.current);
      shareNoteTimer.current = null;
    }
  }, []);

  useEffect(() => clearShareNoteTimer, [clearShareNoteTimer]);

  const showShareNote = useCallback(
    (kind: 'copied' | 'failed', text: string) => {
      clearShareNoteTimer();
      setShareNote({ kind, text });
      // The copied toast disappears on its own; a failure stays until the next
      // attempt so the manual-copy URL cannot vanish before the user reads it.
      if (kind === 'copied') {
        shareNoteTimer.current = setTimeout(() => setShareNote(null), 2600);
      }
    },
    [clearShareNoteTimer],
  );

  // Share the H5 link: system share sheet when available (AbortError = user
  // cancelled, stay silent), otherwise copy it and show a toast; if copying is
  // unavailable/fails, show the link itself so it can still be copied by hand.
  const share = useCallback(() => {
    if (!shareUrl) return;
    void (async () => {
      const nav = typeof navigator !== 'undefined' ? navigator : undefined;
      if (nav && typeof nav.share === 'function') {
        try {
          await nav.share({ title: card.title, text: card.title, url: shareUrl });
          return;
        } catch (error) {
          const name =
            error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined;
          if (name === 'AbortError') return;
        }
      }
      try {
        if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
          await nav.clipboard.writeText(shareUrl);
          showShareNote('copied', t('entertainment.visual.shareCopied'));
          return;
        }
      } catch {
        // fall through to the visible failure note carrying the link
      }
      showShareNote('failed', t('entertainment.visual.shareFailed'));
    })();
  }, [card.title, shareUrl, showShareNote]);

  const statusKey = ngePlayerStatusKey(state);
  const statusText = t(statusKey, { reason: state.errorDetail ?? 'unknown' });
  const isError = state.phase === 'error';
  const pending = ngePlayerPending(state);
  const hint = t('entertainment.visual.error.hint');
  const frameTitle = t('entertainment.visual.frameTitle', { title: card.title });

  return (
    <div
      className="nge-player"
      data-testid="nge-player"
      data-phase={state.phase}
      data-pack={card.packId}
      data-orientation="landscape"
      role="dialog"
      aria-modal="true"
      aria-label={frameTitle}
    >
      {barVisible ? (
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
              className="nge-player-btn nge-player-share"
              data-testid="nge-player-share"
              onClick={share}
              disabled={!shareUrl}
            >
              {t('entertainment.visual.share')}
            </button>
            <button
              type="button"
              className="nge-player-btn nge-player-close"
              data-testid="nge-player-close"
              onClick={close}
            >
              {t('entertainment.visual.exit')}
            </button>
          </div>
        </header>
      ) : (
        <button
          type="button"
          className="nge-player-bar-reveal"
          data-testid="nge-player-bar-reveal"
          aria-label={t('entertainment.visual.showControls')}
          onClick={showBar}
        >
          {/* T1355: visible pill handle (three dots) instead of an invisible
              hotspot that sat under the notch / Dynamic Island. */}
          <span className="nge-player-bar-reveal-pill" aria-hidden="true">
            <span className="nge-player-bar-reveal-dot" />
            <span className="nge-player-bar-reveal-dot" />
            <span className="nge-player-bar-reveal-dot" />
          </span>
        </button>
      )}
      {shareNote ? (
        <div className="nge-player-share-note" data-testid="nge-player-share-note" role="status">
          <span>{shareNote.text}</span>
          {shareNote.kind === 'failed' ? (
            <code className="nge-player-share-url" data-testid="nge-player-share-url">
              {shareUrl}
            </code>
          ) : null}
        </div>
      ) : null}
      {/* T1377: every NGE game is landscape — portrait phones see a clear hint. */}
      <p className="nge-player-rotate-hint" role="status">
        {t('entertainment.visual.rotateHint')}
      </p>
      <div className="nge-player-body" onPointerDown={hideBar}>
        {frameUrl ? (
          <iframe
            key={attempt}
            ref={iframeRef}
            className="nge-player-frame"
            data-testid="nge-player-frame"
            data-orientation="landscape"
            title={frameTitle}
            src={frameUrl}
            sandbox="allow-scripts allow-same-origin"
            allow="fullscreen; autoplay"
            onLoad={attachFrameBarHide}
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
