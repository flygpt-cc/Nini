/**
 * `/consolelog` — the draggable developer window (2026-12-08).
 *
 * A card per model call: time / model / turn tail, the usage line with the
 * **prompt-cache hit-rate badge**, the prefix-break explanation, a request
 * summary and the response text. The card is filled in two ways:
 *
 * * history: `GET …/console-log` pages (sqlite, survives a restart) seeded into
 *   the store, oldest pages appended by 「加载更早」;
 * * live: `console.call.started` / `part.delta` / `console.call.finished`
 *   reduce into the same `call_id`, so the current turn is watched as it streams.
 *
 * The response text is **not** part of a console record: it is joined from the
 * transcript (`GET …/snapshot`) by `turn`, so conversation content is read from
 * `messages`/`parts` and never duplicated into the call log.
 *
 * The header is draggable (pointerdown/move/up, clamped to the viewport); the
 * bottom-right corner resizes. Both are remembered in localStorage.
 */

import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import {
  CONSOLE_LOG_EVENT,
  CONSOLE_LOG_LIMIT,
  CONSOLE_LOG_TEXT_LIMIT,
  type ConsoleLogBox,
  type ConsoleReason,
  clampConsoleLogBox,
  defaultConsoleLogBox,
  fetchConsoleLogPage,
  fetchTranscriptTurns,
  formatCacheHit,
  formatCallDateTime,
  formatRate,
  formatTokens,
  isConsoleLogUnsupported,
  loadConsoleLogBox,
  moveConsoleLogBox,
  resizeConsoleLogBox,
  saveConsoleLogBox,
  scrollAfterPrepend,
  shortHash,
  shortTurn,
  REASON_FILTERS,
  consoleSummary,
  filterCalls,
  reconnectRefetch,
  shouldFollowScroll,
} from '../lib/consoleLog';
import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

const AUTO_REFRESH_MS = 2000;

function viewport(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1280, height: 800 };
  return { width: window.innerWidth, height: window.innerHeight };
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The reason → copy key used by the summary and the filter dropdown. */
const REASON_LABEL: Record<ConsoleReason, string> = {
  first_call: 'consoleLog.reason.first',
  none: 'consoleLog.reason.none',
  system_changed: 'consoleLog.reason.system',
  tools_changed: 'consoleLog.reason.tools',
  history_trimmed: 'consoleLog.reason.history',
  message_inserted: 'consoleLog.reason.inserted',
  model_changed: 'consoleLog.reason.model',
  provider_changed: 'consoleLog.reason.provider',
  provider_cache_miss: 'consoleLog.reason.cacheMiss',
};

export function ConsoleLogWindow() {
  // Re-render on a language flip (module-level `t()` reads the live language).
  useLang();
  const sessionId = useStore((state) => state.activeSessionId);
  const transport = useStore((state) => state.transport);
  const status = useStore((state) => state.status);
  const live = useStore((state) => state.consoleLog);
  const startConsoleLive = useStore((state) => state.startConsoleLive);
  const stopConsoleLive = useStore((state) => state.stopConsoleLive);
  const seedConsoleLog = useStore((state) => state.seedConsoleLog);

  const [open, setOpen] = useState(false);
  const [box, setBox] = useState<ConsoleLogBox | null>(null);
  const [auto, setAuto] = useState(false);
  const [filter, setFilter] = useState<ConsoleReason | 'all'>('all');
  const [hasMore, setHasMore] = useState(false);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [transcript, setTranscript] = useState<Record<string, string>>({});
  const [transcriptLoaded, setTranscriptLoaded] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(() => Date.now());

  const boxRef = useRef<ConsoleLogBox | null>(null);
  boxRef.current = box;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const pendingScrollRef = useRef<{ height: number; top: number } | null>(null);
  const statusRef = useRef(status);
  const seq = useRef(0);

  // The composer dispatches this on `/consolelog` (also from the `/` palette).
  useEffect(() => {
    const toggle = () => setOpen((current) => !current);
    window.addEventListener(CONSOLE_LOG_EVENT, toggle);
    return () => window.removeEventListener(CONSOLE_LOG_EVENT, toggle);
  }, []);

  // On open: follow live frames, restore the placement, and seed from the API.
  useEffect(() => {
    if (!open) {
      stopConsoleLive();
      return undefined;
    }
    startConsoleLive();
    const saved = loadConsoleLogBox(storage());
    setBox(clampConsoleLogBox(saved ?? defaultConsoleLogBox(viewport()), viewport()));
    return () => stopConsoleLive();
  }, [open, startConsoleLive, stopConsoleLive]);

  const loadPage = useCallback(
    async (before: string | null, replace: boolean) => {
      if (!sessionId || !transport) return;
      const ticket = ++seq.current;
      setLoading(true);
      try {
        const page = await fetchConsoleLogPage(transport, sessionId, CONSOLE_LOG_LIMIT, before);
        if (seq.current !== ticket) return;
        const wanted = replace ? page.items : page.items;
        seedConsoleLog(wanted, sessionId);
        setHasMore(page.hasMore);
        setNextBefore(page.nextBefore);
        setFailed(false);
        setUnsupported(false);
        try {
          const turns = await fetchTranscriptTurns(transport, sessionId);
          if (seq.current === ticket) {
            setTranscript(turns);
            setTranscriptLoaded(true);
          }
        } catch {
          if (seq.current === ticket) setTranscriptLoaded(true);
        }
      } catch (error) {
        if (seq.current !== ticket) return;
        setFailed(!isConsoleLogUnsupported(error));
        setUnsupported(isConsoleLogUnsupported(error));
      } finally {
        if (seq.current === ticket) setLoading(false);
      }
    },
    [sessionId, transport, seedConsoleLog],
  );

  /** Reload the newest page (+ transcript). Also the reconnect path. */
  const reload = useCallback(async () => {
    setHasMore(false);
    setNextBefore(null);
    await loadPage(null, true);
  }, [loadPage]);

  // Opening / switching conversation: history first, then follow increments.
  useEffect(() => {
    if (!open) return;
    setFilter('all');
    void reload();
  }, [open, sessionId, reload]);

  // Reconnect (relay / transport rebuild): pull history again so calls made
  // while we were offline are not lost. `seedConsoleLog` dedupes by call_id.
  useEffect(() => {
    const previous = statusRef.current;
    statusRef.current = status;
    if (open && reconnectRefetch(previous, status)) void reload();
  }, [status, open, reload]);

  // Optional polling (the live events already update the newest card).
  useEffect(() => {
    if (!open || !auto) return undefined;
    const timer = window.setInterval(() => void loadPage(null, true), AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [open, auto, loadPage]);

  const calls = useMemo(() => (live ? filterCalls(live, filter) : []), [live, filter]);
  const summary = useMemo(
    () => consoleSummary(live ?? { calls: {}, order: [] }),
    [live],
  );
  const running = calls.some((call) => call.status === 'running');
  const doneCount = calls.filter((call) => call.status !== 'running').length;

  // The response text is joined from the transcript by `turn`. A call that just
  // finished adds a message, so re-read the snapshot then (the console log
  // itself never carries the text).
  useEffect(() => {
    if (!open || !sessionId || !transport) return undefined;
    let alive = true;
    void fetchTranscriptTurns(transport, sessionId)
      .then((turns) => {
        if (alive) {
          setTranscript(turns);
          setTranscriptLoaded(true);
        }
      })
      .catch(() => {
        if (alive) setTranscriptLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [open, sessionId, transport, doneCount]);

  // Elapsed time on running cards: re-render once a second, not on every delta.
  useEffect(() => {
    if (!open || !running) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, running]);

  // New calls are inserted at the top, so "follow" means staying at the top
  // (where the running card is), not jumping to the bottom. Scrolling away
  // pins the view (`stickRef = false`) until the user returns to the top.
  const firstId = calls[0]?.id;
  const newestLive = live?.calls[live.order[0]]?.live ?? '';
  useEffect(() => {
    const element = bodyRef.current;
    if (!element || !stickRef.current) return;
    element.scrollTop = 0;
  }, [firstId]);
  // The stream tail inside the running card follows its own growth.
  useEffect(() => {
    if (!stickRef.current) return;
    const stream = bodyRef.current?.querySelector<HTMLElement>('[data-testid="console-log-live"]');
    if (stream) stream.scrollTop = stream.scrollHeight;
  }, [newestLive]);

  const onScroll = () => {
    const element = bodyRef.current;
    if (!element) return;
    stickRef.current = shouldFollowScroll({
      scrollTop: element.scrollTop,
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
    });
  };

  /** Load one older page; keep the viewport on the rows the user was reading. */
  const loadOlder = async () => {
    const element = bodyRef.current;
    if (element) {
      pendingScrollRef.current = { height: element.scrollHeight, top: element.scrollTop };
    }
    await loadPage(nextBefore, false);
  };

  // Restore scroll after an older page is spliced in above the viewport.
  useEffect(() => {
    const pending = pendingScrollRef.current;
    const element = bodyRef.current;
    if (!pending || !element) return;
    element.scrollTop = scrollAfterPrepend(pending, element.scrollHeight);
    pendingScrollRef.current = null;
  }, [calls.length]);

  const beginPointerGesture =
    (mode: 'move' | 'resize') => (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const origin = boxRef.current ?? defaultConsoleLogBox(viewport());
      const start = { x: event.clientX, y: event.clientY };
      const onMove = (move: PointerEvent) => {
        const next =
          mode === 'move'
            ? moveConsoleLogBox(origin, start, { x: move.clientX, y: move.clientY }, viewport())
            : resizeConsoleLogBox(origin, start, { x: move.clientX, y: move.clientY }, viewport());
        setBox(next);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        if (boxRef.current) saveConsoleLogBox(storage(), boxRef.current);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    };

  if (!open) return null;
  const rect = box ?? defaultConsoleLogBox(viewport());
  const summaryReason = summary.topReason;

  return (
    <section
      className="console-log-window"
      role="dialog"
      aria-label={t('consoleLog.title')}
      data-testid="console-log-window"
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
    >
      <header
        className="console-log-head"
        data-testid="console-log-head"
        title={t('consoleLog.drag')}
        onPointerDown={beginPointerGesture('move')}
      >
        <span className="console-log-title">
          {t('consoleLog.title')}
          <span className="console-log-count">{summary.total}</span>
        </span>
        <div
          className="console-log-tools"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button type="button" className="console-log-btn" onClick={() => void reload()}>
            {t('consoleLog.refresh')}
          </button>
          <label className="console-log-auto">
            <input type="checkbox" checked={auto} onChange={(event) => setAuto(event.target.checked)} />
            {t('consoleLog.auto')}
          </label>
          <button
            type="button"
            className="console-log-btn"
            onClick={() => setOpen(false)}
            aria-label={t('action.close')}
          >
            ×
          </button>
        </div>
      </header>

      <div className="console-log-summary" data-testid="console-log-summary">
        <span className="console-log-summary-line">
          {summary.total === 0
            ? t('consoleLog.summary.empty')
            : t('consoleLog.summary.hit', { rate: formatRate(summary.hitRate) })}
          {summary.total > 0 && ` · ${t('consoleLog.summary.recent', { rate: formatRate(summary.recent5) })}`}
        </span>
        <span className="console-log-summary-line">
          {summaryReason
            ? t('consoleLog.summary.reason', {
                reason: t(REASON_LABEL[summaryReason.reason]),
                n: summaryReason.count,
              })
            : t('consoleLog.summary.stable')}
        </span>
        <span className="console-log-summary-line">
          {t('consoleLog.summary.total', { n: summary.total, low: summary.low })}
        </span>
        <select
          className="console-log-filter"
          value={filter}
          onChange={(event) => setFilter(event.target.value as ConsoleReason | 'all')}
          aria-label={t('consoleLog.filter')}
        >
          {REASON_FILTERS.map((reason) => (
            <option key={reason} value={reason}>
              {reason === 'all' ? t('consoleLog.filter.all') : t(REASON_LABEL[reason])}
            </option>
          ))}
        </select>
      </div>

      <div className="console-log-body" data-testid="console-log-body" ref={bodyRef} onScroll={onScroll}>
        {unsupported && <p className="console-log-empty">{t('consoleLog.unsupported')}</p>}
        {failed && <p className="console-log-empty">{t('consoleLog.failed')}</p>}
        {!unsupported && !failed && calls.length === 0 && (
          <p className="console-log-empty">
            {loading ? t('consoleLog.loading') : t('consoleLog.empty')}
          </p>
        )}
        {calls.map((item, index) => {
          const hit = formatCacheHit(item.cache_hit_rate);
          const text = transcript[item.turn];
          const preview = text
            ? expanded[item.id]
              ? text
              : text.slice(0, CONSOLE_LOG_TEXT_LIMIT)
            : '';
          const previousCall = calls[index + 1];
          const previous = previousCall?.prefix;
          const reason = item.prefix?.reason ?? 'none';
          const diverged =
            reason !== 'none' && reason !== 'first_call' ? item.prefix ?? null : null;
          return (
            <article key={item.id} className="console-log-card" data-testid="console-log-card">
              <div className="console-log-card-head">
                <time className="console-log-time" dateTime={item.at}>
                  {formatCallDateTime(item.at)}
                </time>
                <code className="console-log-model">{item.model || '—'}</code>
                <span className="console-log-turn">#{shortTurn(item.turn)}</span>
                <span className="console-log-turn">
                  {item.status === 'running'
                    ? `${Math.max(
                        0,
                        Math.round(
                          (now - new Date(item.started_at ?? item.at).getTime()) / 1000,
                        ),
                      )}s`
                    : `${item.duration_ms}ms`}
                </span>
                {item.source && <span className="console-log-src">{item.source}</span>}
              </div>
              <div className="console-log-usage">
                <span className="console-log-usage-text">
                  {t('consoleLog.usage.in')} {formatTokens(item.usage.input)} ·{' '}
                  {t('consoleLog.usage.out')} {formatTokens(item.usage.output)} ·{' '}
                  {t('consoleLog.usage.cached')} {formatTokens(item.usage.cached)}
                </span>
                <span
                  className={clsx('console-log-rate', `is-${hit.tone}`)}
                  data-testid="console-log-rate"
                  data-tone={hit.tone}
                  title={t('consoleLog.cacheHit', { pct: hit.text })}
                >
                  {hit.text}
                </span>
              </div>
              <div className="console-log-meta">
                {t('consoleLog.messages', { n: item.request.messages })} ·{' '}
                {t('consoleLog.chars', { n: formatTokens(item.request.chars) })} ·{' '}
                {t('consoleLog.tools', { n: item.request.tools })}
              </div>
              {diverged && (
                <div className="console-log-diverged" data-testid="console-log-diverged">
                  {t('consoleLog.diverged', {
                    at: (diverged.diverged_at ?? 0) + 1,
                    reason: t(REASON_LABEL[reason]),
                  })}
                  {(reason === 'system_changed' || reason === 'tools_changed') && (
                    <span className="console-log-hash">
                      {' '}
                      {shortHash(
                        reason === 'system_changed'
                          ? previous?.system_hash
                          : previous?.tools_hash,
                      )}{' '}
                      →{' '}
                      {shortHash(
                        reason === 'system_changed'
                          ? diverged.system_hash
                          : diverged.tools_hash,
                      )}
                    </span>
                  )}
                  {reason === 'model_changed' && (
                    <span className="console-log-hash">
                      {' '}
                      {t('consoleLog.diverged.model', {
                        from: previousCall?.model || '—',
                        to: item.model || '—',
                      })}
                    </span>
                  )}
                </div>
              )}
              <div className="console-log-meta">
                {t('consoleLog.textChars', { n: formatTokens(item.response.text_chars) })} ·{' '}
                {t('consoleLog.toolCalls', { n: item.response.tool_calls })}
              </div>
              {item.status === 'running' ? (
                <pre className="console-log-preview" data-testid="console-log-live">
                  {item.live || t('consoleLog.generating')}
                </pre>
              ) : text ? (
                <>
                  <pre className="console-log-preview">{preview}</pre>
                  {text.length > CONSOLE_LOG_TEXT_LIMIT && (
                    <button
                      type="button"
                      className="console-log-more"
                      onClick={() =>
                        setExpanded((current) => ({ ...current, [item.id]: !current[item.id] }))
                      }
                    >
                      {expanded[item.id] ? t('consoleLog.collapse') : t('consoleLog.expand')}
                    </button>
                  )}
                </>
              ) : (
                transcriptLoaded && (
                  <p className="console-log-gone" data-testid="console-log-gone">
                    {t('consoleLog.textGone')}
                  </p>
                )
              )}
              {item.error && (
                <div className="console-log-error">{t('consoleLog.error', { code: item.error })}</div>
              )}
            </article>
          );
        })}
        {hasMore && (
          <button
            type="button"
            className="console-log-more"
            data-testid="console-log-load-older"
            onClick={() => void loadOlder()}
            disabled={loading}
          >
            {t('consoleLog.loadOlder')}
          </button>
        )}
      </div>

      <span
        className="console-log-resize"
        data-testid="console-log-resize"
        aria-hidden="true"
        onPointerDown={beginPointerGesture('resize')}
      />
    </section>
  );
}
