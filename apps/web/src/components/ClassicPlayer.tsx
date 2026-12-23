/**
 * C100-010 — 经典 100 对局页：`<iframe src="/games/classic/index.html?...">` +
 * `classic.hostbridge/1`。
 *
 * 宿主（本组件）是 `nini.classic.*` 的**唯一写者**：iframe 只报 `hello` /
 * `save` / `finish` / `exit`，落库都走 `handleClassicGameMessage`（origin 白名单
 * + schema 校验，fail-closed，见 `lib/classic/host.ts`）。SPA 自己不写存储，
 * 所以断网 / 无宿主时它照样能玩，只是这一局不落进度。
 *
 * 恢复上一局：iframe URL 带的是起始参数；有存档时在收到第一次 `hello` 后补发
 * 一条 `classic.launch`（带 `resume` 信封），只发一次（否则会循环重开）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  CatalogEntry,
  FinishResult,
  HostCommandName,
  Progress,
  SaveEnvelope,
  StoragePort,
} from '@nini/classic-games';

import {
  buildClassicUrl,
  buildHostCommand,
  buildLaunchMessage,
  classicBase,
  handleClassicGameMessage,
} from '../lib/classic/host';
import { t } from '../lib/i18n';

export interface ClassicPlayerProps {
  /** The catalog entry being played (its id is the `gameId` the SPA boots with). */
  entry: CatalogEntry;
  /** The stored save to resume, or null for a fresh game. */
  resume: SaveEnvelope | null;
  /** Local `YYYY-MM-DD`; a finish counts towards today's challenge. */
  today: string;
  /** The host-owned store (`nini.classic.*`). */
  store: StoragePort;
  /** Back to the game centre. */
  onExit(): void;
  /** Called after a finish was committed (progress document is already stored). */
  onProgress?(progress: Progress): void;
  /**
   * The SPA base (`VITE_CLASSIC_GAMES_BASE` / `/games/classic/index.html`).
   * The container passes `classicBase(import.meta.env.VITE_CLASSIC_GAMES_BASE)`;
   * keeping the env read out of this component lets the Node test compile it.
   */
  base?: string;
}

const FALLBACK_ORIGIN = 'http://localhost';

export function ClassicPlayer({
  entry,
  resume,
  today,
  store,
  onExit,
  onProgress,
  base,
}: ClassicPlayerProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const launchedRef = useRef(false);
  const [ready, setReady] = useState(false);
  const [result, setResult] = useState<FinishResult | null>(null);

  const pageOrigin =
    typeof window !== 'undefined' && window.location?.origin ? window.location.origin : FALLBACK_ORIGIN;
  const resolvedBase = useMemo(() => classicBase(base), [base]);
  const params = useMemo(
    () => ({
      gameId: entry.id,
      // A resumed game keeps the seed it was started with; a new one gets a
      // fresh seed per mount so the same opening never repeats.
      seed: resume ? resume.seed : Date.now() >>> 0,
      mode: resume ? resume.mode : ('vs-ai' as const),
      difficulty: resume ? resume.difficulty : (2 as const),
    }),
    [entry.id, resume],
  );
  const frameUrl = useMemo(() => buildClassicUrl(resolvedBase, params), [resolvedBase, params]);

  const send = useCallback(
    (command: HostCommandName) => {
      const target = iframeRef.current?.contentWindow;
      if (!target) return;
      try {
        target.postMessage(buildHostCommand(command), pageOrigin);
      } catch {
        /* the host channel is best-effort; the game itself keeps running */
      }
    },
    [pageOrigin],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const effect = handleClassicGameMessage(event.data, event.origin, [pageOrigin], {
        store,
        today,
        gameId: entry.id,
      });
      if (effect.kind === 'hello') {
        setReady(true);
        if (resume && !launchedRef.current) {
          launchedRef.current = true;
          try {
            frame.contentWindow?.postMessage(buildLaunchMessage(params, resume), pageOrigin);
          } catch {
            /* the fresh game from the URL params still plays */
          }
        }
      } else if (effect.kind === 'finish') {
        setResult(effect.result);
        onProgress?.(effect.progress);
      } else if (effect.kind === 'exit') {
        onExit();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [entry.id, onExit, onProgress, pageOrigin, params, resume, store, today]);

  const verdict = result
    ? result.outcome.result === 'win'
      ? t('classic.result.win')
      : result.outcome.result === 'lose'
        ? t('classic.result.lose')
        : t('classic.result.draw')
    : '';

  return (
    <div
      className="classic-player"
      data-testid="classic-player"
      data-game={entry.id}
      data-ready={ready ? 'true' : 'false'}
    >
      <header className="classic-player-bar">
        <button
          type="button"
          className="classic-player-btn"
          data-testid="classic-player-back"
          onClick={onExit}
        >
          {t('classic.player.back')}
        </button>
        <span className="classic-player-title">{entry.titleZh}</span>
        <span className="classic-player-actions">
          <button
            type="button"
            className="classic-player-btn"
            data-testid="classic-player-undo"
            onClick={() => send('undo')}
          >
            {t('classic.player.undo')}
          </button>
          <button
            type="button"
            className="classic-player-btn"
            data-testid="classic-player-restart"
            onClick={() => {
              setResult(null);
              send('restart');
            }}
          >
            {t('classic.player.restart')}
          </button>
        </span>
      </header>
      {result ? (
        <p className="classic-player-result" data-testid="classic-player-result">
          {verdict} · {t('classic.result.saved')}
        </p>
      ) : null}
      <iframe
        ref={iframeRef}
        className="classic-player-frame"
        data-testid="classic-player-frame"
        title={t('classic.player.frameTitle', { title: entry.titleZh })}
        src={frameUrl}
        sandbox="allow-scripts allow-same-origin"
        allow="fullscreen; autoplay"
        onError={() => setReady(false)}
      />
    </div>
  );
}
