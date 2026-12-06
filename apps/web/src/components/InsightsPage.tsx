import clsx from 'clsx';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';

import { isAbortError } from '../lib/api';
import { timeAgo } from '../lib/format';
import { t } from '../lib/i18n';
import {
  formatAvgRows,
  formatCompactCount,
  formatRatio,
  hasInsightsCapability,
  healthLevel,
  INSIGHT_RANGES,
  insightsPath,
  isInsightsEmpty,
  parseInsights,
  seriesToPoints,
  sortSessionsByNonCached,
  summarizeTriggers,
  TRIGGER_KEYS,
  type ContextHealth,
  type InsightRange,
  type InsightsData,
  type InsightsSession,
} from '../lib/insights';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

/** Fixed chart box; the SVG scales, the coordinate system does not. */
const CHART_WIDTH = 720;
const CHART_HEIGHT = 240;
const CHART_PADDING = 30;

type Phase = 'loading' | 'ready' | 'error' | 'unsupported';

function Chip({ tone, children }: { tone: string; children: ReactNode }) {
  return <span className={clsx('insights-tag', `is-${tone}`)}>{children}</span>;
}

/** Trigger badges for one session row: only what actually fired, in fixed order. */
function TriggerTags({ session }: { session: InsightsSession }) {
  const counts = session.triggers;
  const shown = TRIGGER_KEYS.filter((key) => (counts[key] ?? 0) > 0);
  if (shown.length === 0) return <span className="insights-tag-empty">—</span>;
  return (
    <span className="insights-tags">
      {shown.map((key) => (
        <Chip key={key} tone={key}>
          {t(`insights.trigger.${key}`)}
        </Chip>
      ))}
    </span>
  );
}

function TriggerBars({ data }: { data: InsightsData }) {
  const summary = useMemo(() => summarizeTriggers(data.triggers), [data.triggers]);
  return (
    <ul className="insights-bars" data-testid="insights-trigger-bars">
      {summary.rows.map((row) => (
        <li className="insights-bar-row" key={row.key} data-trigger={row.key}>
          <span className="insights-bar-name">{t(`insights.trigger.${row.key}`)}</span>
          <span className="insights-bar-track" aria-hidden="true">
            <span
              className={clsx('insights-bar-fill', `is-${row.key}`)}
              style={{ width: `${row.ratio * 100}%` }}
            />
          </span>
          <span className="insights-bar-pct">{formatRatio(row.ratio)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Context-health counters (contract: top-level `context_health`).
 *
 * Rendered only when the service sends the block; an older daemon yields
 * `null` and the section is hidden rather than shown as four zeros. A lost
 * history floor is the only warn: it means the prefix keeps invalidating.
 */
function ContextHealthBlock({ health }: { health: ContextHealth }) {
  const level = healthLevel(health);
  const warn = level === 'warn';
  const metrics: Array<{ key: string; label: string; hint: string; value: string }> = [
    {
      key: 'window-moved',
      label: t('insights.health.windowMoved'),
      hint: t('insights.health.windowMovedHint'),
      value: String(health.window_moved_steps),
    },
    {
      key: 'floor-lost',
      label: t('insights.health.floorLost'),
      hint: t('insights.health.floorLostHint'),
      value: String(health.floor_lost_steps),
    },
    {
      key: 'refetched',
      label: t('insights.health.refetched'),
      hint: t('insights.health.refetchedHint'),
      value: String(health.refetched_steps),
    },
    {
      key: 'avg-rows',
      label: t('insights.health.avgRows'),
      hint: t('insights.health.avgRowsHint'),
      value: formatAvgRows(health.avg_rows_fetched),
    },
  ];
  return (
    <section className="insights-health" data-testid="insights-health" data-level={level}>
      <div className="insights-card-head">
        <div>
          <h2 className="insights-card-label">{t('insights.health.title')}</h2>
          <p className="insights-hint">{t('insights.health.hint')}</p>
        </div>
        <p
          className={clsx('insights-health-pill', warn ? 'is-warn' : 'is-ok')}
          data-testid={warn ? 'insights-health-warn' : 'insights-health-ok'}
        >
          {t(warn ? 'insights.health.warn.title' : 'insights.health.ok.title')}
        </p>
      </div>
      <div className="insights-health-metrics">
        {metrics.map((metric) => (
          <div
            className={clsx(
              'insights-health-metric',
              metric.key === 'floor-lost' && warn && 'is-warn',
            )}
            key={metric.key}
            data-testid={`insights-health-${metric.key}`}
          >
            <span className="insights-card-label">{metric.label}</span>
            <span className="insights-value">{metric.value}</span>
            <span className="insights-hint">{metric.hint}</span>
          </div>
        ))}
      </div>
      <p
        className={clsx('insights-health-note', warn ? 'is-warn' : 'is-ok')}
        role={warn ? 'status' : undefined}
        data-testid="insights-health-note"
      >
        {warn
          ? t('insights.health.warn.body', { n: health.floor_lost_steps })
          : t('insights.health.ok.body')}
      </p>
    </section>
  );
}

function DailyChart({ data }: { data: InsightsData }) {
  const [hover, setHover] = useState<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const geometry = useMemo(
    () => seriesToPoints(data.series, CHART_WIDTH, CHART_HEIGHT, CHART_PADDING),
    [data.series],
  );
  const activeIndex = selected ?? hover ?? data.series.length - 1;
  const active = data.series[activeIndex];
  const grid = [0, 0.5, 1];

  return (
    <section className="insights-card insights-chart-card" data-testid="insights-chart">
      <div className="insights-card-head">
        <div>
          <h2 className="insights-card-label">{t('insights.chart.title')}</h2>
          <p className="insights-hint">{t('insights.chart.hint')}</p>
        </div>
        {active && (
          <p className="insights-chart-readout" data-testid="insights-chart-readout">
            {t('insights.chart.point', {
              date: active.date,
              ratio: formatRatio(active.cached_ratio),
              steps: active.steps,
              tokens: formatCompactCount(active.non_cached),
            })}
          </p>
        )}
      </div>
      {data.series.length === 0 ? (
        <p className="insights-chart-empty">{t('insights.chart.empty')}</p>
      ) : (
        <svg
          className="insights-chart-svg"
          viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
          role="img"
          aria-label={t('insights.chart.title')}
        >
          {grid.map((ratio) => {
            const y = CHART_PADDING + (1 - ratio) * (CHART_HEIGHT - CHART_PADDING * 2);
            return (
              <g key={ratio}>
                <line
                  className="insights-grid-line"
                  x1={CHART_PADDING}
                  x2={CHART_WIDTH - CHART_PADDING}
                  y1={y}
                  y2={y}
                />
                <text className="insights-axis" x={4} y={y + 3}>
                  {formatRatio(ratio, 0)}
                </text>
              </g>
            );
          })}
          <path className="insights-line" d={geometry.path} />
          {geometry.points.map((point, index) => {
            const source = data.series[index];
            if (!source) return null;
            const label = t('insights.chart.point', {
              date: source.date,
              ratio: formatRatio(source.cached_ratio),
              steps: source.steps,
              tokens: formatCompactCount(source.non_cached),
            });
            return (
              <g
                key={source.date}
                className={clsx('insights-point', index === activeIndex && 'is-active')}
                tabIndex={0}
                role="button"
                aria-label={label}
                onPointerEnter={() => setHover(index)}
                onPointerLeave={() => setHover(null)}
                onFocus={() => setHover(index)}
                onBlur={() => setHover(null)}
                onClick={() => setSelected((current) => (current === index ? null : index))}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setSelected((current) => (current === index ? null : index));
                  }
                }}
              >
                <title>{label}</title>
                <circle className="insights-point-hit" cx={point.x} cy={point.y} r={14} />
                <circle className="insights-point-dot" cx={point.x} cy={point.y} r={4} />
              </g>
            );
          })}
          {geometry.points.map((point, index) => {
            const show =
              index === 0 ||
              index === geometry.points.length - 1 ||
              (geometry.points.length > 4 && index === Math.floor(geometry.points.length / 2));
            if (!show) return null;
            return (
              <text
                className="insights-axis"
                key={`label-${point.date}`}
                x={point.x}
                y={CHART_HEIGHT - 6}
                textAnchor={
                  index === 0 ? 'start' : index === geometry.points.length - 1 ? 'end' : 'middle'
                }
              >
                {point.date}
              </text>
            );
          })}
        </svg>
      )}
    </section>
  );
}

export function InsightsPage() {
  // Copy is read through `t()`, so a language switch must re-render the page.
  useLang();
  const navigate = useNavigate();
  const transport = useStore((state) => state.transport);
  const capabilities = useStore((state) => state.server?.capabilities);
  const selectSession = useStore((state) => state.selectSession);
  const mode = useStore((state) => state.mode);
  const supported = hasInsightsCapability(capabilities);
  // `?mock=1` is how the console boots without a daemon; internal navigation
  // must carry it or the guarded shell falls back to /connect.
  const homePath = mode === 'mock' ? '/?mock=1' : '/';

  const [range, setRange] = useState<InsightRange>(7);
  const [reload, setReload] = useState(0);
  const [phase, setPhase] = useState<Phase>(supported ? 'loading' : 'unsupported');
  const [data, setData] = useState<InsightsData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!supported) {
      setPhase('unsupported');
      setData(null);
      return;
    }
    if (!transport) {
      setPhase('loading');
      return;
    }
    const controller = new AbortController();
    setPhase('loading');
    setError(null);
    void (async () => {
      try {
        const raw = await transport.transport.request<unknown>(
          'GET',
          insightsPath(range),
          undefined,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setData(parseInsights(raw));
        setPhase('ready');
      } catch (cause) {
        if (controller.signal.aborted || isAbortError(cause)) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(message);
        setPhase('error');
      }
    })();
    return () => controller.abort();
  }, [supported, transport, range, reload]);

  const openSession = async (session: InsightsSession) => {
    try {
      await selectSession(session.id);
    } finally {
      navigate(homePath);
    }
  };

  const empty = phase === 'ready' && data !== null && isInsightsEmpty(data);
  const sessions = useMemo(() => (data ? sortSessionsByNonCached(data.sessions) : []), [data]);

  return (
    <div className="insights-page" data-testid="insights-page">
      <header className="insights-head">
        <div className="insights-head-copy">
          <p className="insights-eyebrow">{t('insights.eyebrow')}</p>
          <h1 className="insights-title">{t('insights.title')}</h1>
          <p className="insights-subtitle">{t('insights.subtitle')}</p>
        </div>
        <div className="insights-head-actions">
          <div className="insights-range" role="group" aria-label={t('insights.rangeAria')}>
            {INSIGHT_RANGES.map((days) => (
              <button
                key={days}
                type="button"
                className={clsx('insights-range-btn', range === days && 'is-active')}
                aria-pressed={range === days}
                data-testid={`insights-range-${days}`}
                onClick={() => setRange(days)}
              >
                {t('insights.rangeOption', { n: days })}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn small ghost"
            data-testid="insights-back"
            onClick={() => navigate(homePath)}
          >
            ← {t('insights.back')}
          </button>
        </div>
      </header>

      {phase === 'loading' && (
        <div className="insights-state" role="status" data-testid="insights-loading">
          <span className="spinner" aria-hidden="true" />
          <p>{t('insights.state.loading')}</p>
        </div>
      )}

      {phase === 'unsupported' && (
        <div className="insights-state" data-testid="insights-unsupported">
          <p className="insights-state-title">{t('insights.state.unsupported.title')}</p>
          <p className="insights-hint">{t('insights.state.unsupported.body')}</p>
        </div>
      )}

      {phase === 'error' && (
        <div className="insights-state is-error" role="alert" data-testid="insights-error">
          <p className="insights-state-title">{t('insights.state.error')}</p>
          {error && <p className="insights-hint insights-error-detail">{error}</p>}
          <button
            type="button"
            className="btn small ghost"
            data-testid="insights-retry"
            onClick={() => setReload((value) => value + 1)}
          >
            {t('action.retry')}
          </button>
        </div>
      )}

      {empty && data && (
        <div className="insights-state" data-testid="insights-empty">
          <p className="insights-state-title">{t('insights.empty.title')}</p>
          <p className="insights-hint">{t('insights.empty.body')}</p>
        </div>
      )}

      {phase === 'ready' && data && !empty && (
        <>
          <p className="insights-generated" data-testid="insights-generated">
            {t('insights.generated', {
              time: data.generated_at ? timeAgo(data.generated_at) : '—',
              n: data.window_days || range,
            })}
          </p>

          <div className="insights-grid">
            <section className="insights-card" data-testid="insights-card-hit">
              <h2 className="insights-card-label">{t('insights.card.hitRate')}</h2>
              <p className="insights-value">{formatRatio(data.cached_ratio.weighted)}</p>
              <p className="insights-hint">
                {t('insights.card.hitRateHint', {
                  p50: formatRatio(data.cached_ratio.p50),
                  p90: formatRatio(data.cached_ratio.p90),
                })}
              </p>
            </section>

            <section className="insights-card" data-testid="insights-card-noncached">
              <h2 className="insights-card-label">{t('insights.card.nonCached')}</h2>
              <p className="insights-value">{formatCompactCount(data.non_cached_tokens.total)}</p>
              <p className="insights-hint">
                {t('insights.card.nonCachedHint', {
                  value: formatCompactCount(data.non_cached_tokens.per_turn_p50),
                })}
              </p>
            </section>

            <section className="insights-card" data-testid="insights-card-sample">
              <h2 className="insights-card-label">{t('insights.card.sample')}</h2>
              <p className="insights-value">
                {data.steps.measured}
                <span className="insights-value-sep"> / </span>
                {data.steps.total}
              </p>
              <p className="insights-hint">
                {t('insights.card.sampleHint', {
                  measured: data.steps.measured,
                  total: data.steps.total,
                })}
              </p>
            </section>

            <section
              className="insights-card insights-card-triggers"
              data-testid="insights-card-triggers"
            >
              <h2 className="insights-card-label">{t('insights.card.triggers')}</h2>
              <TriggerBars data={data} />
            </section>
          </div>

          {data.context_health && <ContextHealthBlock health={data.context_health} />}

          <DailyChart data={data} />

          <section className="insights-card insights-table-card" data-testid="insights-table">
            <div className="insights-card-head">
              <div>
                <h2 className="insights-card-label">{t('insights.table.title')}</h2>
                <p className="insights-hint">{t('insights.table.hint')}</p>
              </div>
            </div>
            {sessions.length === 0 ? (
              <p className="insights-hint">{t('insights.table.empty')}</p>
            ) : (
              <div className="insights-table-scroll">
                <table className="insights-table">
                  <thead>
                    <tr>
                      <th scope="col">{t('insights.table.session')}</th>
                      <th scope="col" className="is-num">
                        {t('insights.table.steps')}
                      </th>
                      <th scope="col" className="is-num">
                        {t('insights.table.hitRate')}
                      </th>
                      <th scope="col" className="is-num">
                        {t('insights.table.nonCached')}
                      </th>
                      <th scope="col">{t('insights.table.triggers')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((session) => (
                      <tr
                        key={session.id}
                        className="insights-session-row"
                        data-testid={`insights-session-${session.id}`}
                        tabIndex={0}
                        role="link"
                        aria-label={t('insights.openSession', { title: session.title })}
                        onClick={() => void openSession(session)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            void openSession(session);
                          }
                        }}
                      >
                        <td className="insights-session-title" title={session.title}>
                          {session.title}
                        </td>
                        <td className="is-num">{session.steps}</td>
                        <td className="is-num">{formatRatio(session.cached_ratio)}</td>
                        <td className="is-num">{formatCompactCount(session.non_cached)}</td>
                        <td>
                          <TriggerTags session={session} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
