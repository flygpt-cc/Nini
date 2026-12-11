import clsx from 'clsx';
import { useMemo, useState, type ReactNode } from 'react';

import { timeAgo } from '../lib/format';
import { t } from '../lib/i18n';
import {
  alignMetric,
  alignSamples,
  axisLabelIndices,
  FLOW_RANGES,
  flowAxis,
  flowBandPath,
  flowCoverageView,
  flowGeometry,
  flowX,
  flowY,
  formatLatency,
  formatLatencyTick,
  formatRate,
  formatRateTick,
  formatTokens,
  insufficientDays,
  shortDay,
  type FlowDay,
  type FlowPhase,
  type MetricKey,
  type ModelFlowData,
} from './modelFlow';

/**
 * Model-flow board: three panels drawn as hand-written SVG (no chart library).
 *
 * Contract: `GET /api/insights/model` (docs/API.md §6.3, T690 §3.8). The three
 * blocks are:
 *
 *   1. `speed` — long replies (`output >= 500`), band p50–p90 plus a p75 line,
 *      tok/s, first token included;
 *   2. `gen` + `ttft` — generation after the first token, and the first-token
 *      latency in ms; both only exist once v10 recorded `first_token_ms`;
 *   3. `e2e` + `context` — every successful reply, and `usage.input`.
 *
 * Copy is load-bearing here: `e2e` is *every successful reply*, not only long
 * ones, and `context` is `input` which already contains cache hits. The panel
 * hints say exactly that, because the reference chart used different filters.
 *
 * What the drawing will not do (and the tests pin):
 *   - no point on a day with `n < 30` (`insufficient: true` → `null`);
 *   - no zero for a day without rows (the axis keeps the hole, the line breaks);
 *   - no percentile arithmetic in the browser (the server's `round((n-1)p/100)`
 *     is displayed as-is; this page must not grow a second algorithm).
 */

const CHART_WIDTH = 720;
const CHART_HEIGHT = 190;
const CHART_PADDING = 10;

type Tone = 'p50' | 'p75' | 'p90';

interface ChartSeries {
  key: string;
  tone: Tone;
  labelKey: string;
  values: Array<number | null>;
}

interface FlowChartProps {
  axis: ReadonlyArray<string>;
  series: ChartSeries[];
  formatValue: (value: number | null | undefined) => string;
  formatTick: (value: number) => string;
  band?: { upper: Array<number | null>; lower: Array<number | null> };
  testId: string;
  ariaLabel: string;
  /** Copy used when every slot is empty (no measured sample in the window). */
  emptyKey?: string;
  /** Sample count per axis day; shown in the readout so `n` travels with the block. */
  samples?: ReadonlyArray<number>;
}

/** One multi-series line chart: grid, optional percentile band, ticks, readout. */
function FlowChart({
  axis,
  series,
  formatValue,
  formatTick,
  band,
  testId,
  ariaLabel,
  emptyKey = 'insights.flow.noPoints',
  samples,
}: FlowChartProps) {
  const [hover, setHover] = useState<number | null>(null);
  const geometry = useMemo(
    () =>
      flowGeometry(
        axis,
        series.map((entry) => ({ key: entry.key, values: entry.values })),
        CHART_WIDTH,
        CHART_HEIGHT,
        CHART_PADDING,
      ),
    [axis, series],
  );
  const drawable = geometry.series.some((entry) => entry.points.length > 0);
  const lastIndex = axis.length - 1;
  const activeIndex = Math.min(hover ?? lastIndex, lastIndex);
  const activeDay = axis[activeIndex] ?? '';
  const bandPath = band
    ? flowBandPath(axis, band.upper, band.lower, {
        width: CHART_WIDTH,
        height: CHART_HEIGHT,
        padding: CHART_PADDING,
        domain: geometry.domain,
      })
    : '';
  const labelIndices = axisLabelIndices(axis.length);
  const activeSamples = samples?.[activeIndex] ?? 0;
  const valueAt = (entry: ChartSeries, index: number): number | null => {
    const value = entry.values[index];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };

  return (
    <div className="insights-flow-chart" data-testid={testId}>
      <p className="insights-flow-readout" data-testid={`${testId}-readout`}>
        {activeDay
          ? [
              shortDay(activeDay),
              ...series.map(
                (entry) =>
                  `${t(entry.labelKey)} ${formatValue(valueAt(entry, activeIndex))}`,
              ),
              ...(activeSamples > 0 ? [t('insights.flow.samples', { n: activeSamples })] : []),
            ].join(' · ')
          : t('insights.flow.noPoints')}
      </p>
      {!drawable ? (
        // Empty grid is not drawn at all: an empty frame reads as "zero line".
        <p className="insights-flow-empty" data-testid={`${testId}-empty`}>
          {t(emptyKey)}
        </p>
      ) : (
        <div className="insights-flow-chart-body">
          <div className="insights-flow-yaxis" aria-hidden="true">
            <span style={{ top: `${(CHART_PADDING / CHART_HEIGHT) * 100}%` }}>
              {formatTick(geometry.domain.max)}
            </span>
            <span style={{ top: '50%' }}>{formatTick((geometry.domain.min + geometry.domain.max) / 2)}</span>
            <span style={{ top: `${100 - (CHART_PADDING / CHART_HEIGHT) * 100}%` }}>
              {formatTick(geometry.domain.min)}
            </span>
          </div>
          <div className="insights-flow-plot">
            <svg
              className="insights-flow-svg"
              viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
              role="img"
              aria-label={ariaLabel}
            >
              {[geometry.domain.max, (geometry.domain.min + geometry.domain.max) / 2, geometry.domain.min].map(
                (value, index) => (
                  <line
                    key={`grid-${index}`}
                    className="insights-grid-line"
                    x1={CHART_PADDING}
                    x2={CHART_WIDTH - CHART_PADDING}
                    y1={flowY(value, geometry.domain, CHART_HEIGHT, CHART_PADDING)}
                    y2={flowY(value, geometry.domain, CHART_HEIGHT, CHART_PADDING)}
                  />
                ),
              )}
              {bandPath ? <path className="insights-flow-band" d={bandPath} /> : null}
              {geometry.series.map((entry) => {
                const tone = series.find((item) => item.key === entry.key)?.tone ?? 'p50';
                return (
                  <path
                    key={`line-${entry.key}`}
                    className={clsx('insights-flow-line', `is-${tone}`)}
                    d={entry.path}
                  />
                );
              })}
              {geometry.series.map((entry) => {
                const tone = series.find((item) => item.key === entry.key)?.tone ?? 'p50';
                return entry.points.map((point) => (
                  // A point exists only for a measured day (`metricValue` returned a
                  // number): a thin sample or an absent day has no <g> at all.
                  <g
                    key={`dot-${entry.key}-${point.index}`}
                    className={clsx('insights-flow-point', point.index === activeIndex && 'is-active')}
                    data-testid={`${testId}-point`}
                    data-day={axis[point.index]}
                    data-series={entry.key}
                  >
                    <title>
                      {`${axis[point.index]} · ${t(series.find((item) => item.key === entry.key)?.labelKey ?? '')} ${formatValue(point.value)}`}
                    </title>
                    <path
                      className={clsx('insights-flow-tick', `is-${tone}`)}
                      d={`M${point.x} ${point.y - 4} L${point.x} ${point.y + 4}`}
                    />
                  </g>
                ));
              })}
              {axis.map((day, index) => {
                const origin = flowX(index, axis.length, CHART_WIDTH, CHART_PADDING);
                const step =
                  axis.length <= 1
                    ? CHART_WIDTH
                    : flowX(1, axis.length, CHART_WIDTH, CHART_PADDING) -
                      flowX(0, axis.length, CHART_WIDTH, CHART_PADDING);
                const width = Math.max(4, step);
                const x = Math.min(
                  Math.max(0, origin - width / 2),
                  Math.max(0, CHART_WIDTH - width),
                );
                return (
                  <rect
                    key={`hit-${day}`}
                    className="insights-flow-hit"
                    data-testid={`${testId}-hit`}
                    x={x}
                    y={0}
                    width={width}
                    height={CHART_HEIGHT}
                    data-day={day}
                    onPointerEnter={() => setHover(index)}
                    onPointerLeave={() => setHover(null)}
                  >
                    <title>{day}</title>
                  </rect>
                );
              })}
            </svg>
            <div className="insights-flow-xaxis" aria-hidden="true">
              {labelIndices.map((index) => {
                const day = axis[index];
                if (!day) return null;
                return (
                  <span
                    key={`label-${day}`}
                    className={clsx(
                      'insights-flow-xlabel',
                      index === 0 && 'is-first',
                      index === axis.length - 1 && 'is-last',
                    )}
                    style={{ left: `${(flowX(index, axis.length, CHART_WIDTH, CHART_PADDING) / CHART_WIDTH) * 100}%` }}
                  >
                    {shortDay(day)}
                  </span>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface FlowTableProps {
  axis: ReadonlyArray<string>;
  days: ReadonlyArray<FlowDay>;
  metric: 'speed' | 'gen' | 'ttft' | 'e2e' | 'context';
  columns: Array<{ key: MetricKey; labelKey: string }>;
  formatValue: (value: number | null | undefined) => string;
  testId: string;
}

/**
 * The numbers under the chart: one row per axis day. Three states per row, and
 * they are deliberately different strings — `无记录` (no row at all),
 * `样本不足（n=12）` (rows, too thin) and a real value. Never `0`.
 */
function FlowTable({ axis, days, metric, columns, formatValue, testId }: FlowTableProps) {
  const byDay = useMemo(() => new Map(days.map((day) => [day.day, day])), [days]);
  return (
    <div className="insights-flow-table-wrap">
      <table className="insights-flow-table" data-testid={testId}>
        <thead>
          <tr>
            <th scope="col">{t('insights.flow.table.day')}</th>
            {columns.map((column) => (
              <th scope="col" className="is-num" key={column.key}>
                {t(column.labelKey)}
              </th>
            ))}
            <th scope="col" className="is-num">
              {t('insights.flow.table.n')}
            </th>
            <th scope="col">{t('insights.flow.table.status')}</th>
          </tr>
        </thead>
        <tbody>
          {axis.map((day) => {
            const row = byDay.get(day);
            if (!row) {
              return (
                <tr key={day} data-day={day} data-state="absent">
                  <td className="is-mono">{day}</td>
                  {columns.map((column) => (
                    <td className="is-num" key={column.key}>
                      —
                    </td>
                  ))}
                  <td className="is-num">—</td>
                  <td className="is-muted">{t('insights.flow.noRecord')}</td>
                </tr>
              );
            }
            const block = row[metric];
            if (block.insufficient) {
              return (
                <tr key={day} data-day={day} data-state="insufficient">
                  <td className="is-mono">{day}</td>
                  {columns.map((column) => (
                    <td className="is-num" key={column.key}>
                      —
                    </td>
                  ))}
                  <td className="is-num">{block.n}</td>
                  <td className="is-warn" data-testid={`${testId}-insufficient`}>
                    {t('insights.flow.insufficientN', { n: block.n })}
                  </td>
                </tr>
              );
            }
            return (
              <tr key={day} data-day={day} data-state="measured">
                <td className="is-mono">{day}</td>
                {columns.map((column) => (
                  <td className="is-num" key={column.key}>
                    {formatValue(block[column.key])}
                  </td>
                ))}
                <td className="is-num">{block.n}</td>
                <td />
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function FlowPanel({
  titleKey,
  hintKey,
  testId,
  children,
}: {
  titleKey: string;
  hintKey: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <section className="insights-card insights-flow-panel" data-testid={testId}>
      <div className="insights-card-head">
        <div>
          <h2 className="insights-card-label">{t(titleKey)}</h2>
          <p className="insights-hint">{t(hintKey)}</p>
        </div>
      </div>
      {children}
    </section>
  );
}

/** "N days were too thin to plot" — shown only when at least one day had rows. */
function ThinNote({ days, metric, testId }: { days: ReadonlyArray<FlowDay>; metric: 'speed' | 'gen' | 'ttft' | 'e2e' | 'context'; testId: string }) {
  const thin = insufficientDays(days, metric);
  if (thin <= 0) return null;
  return (
    <p className="insights-flow-note" data-testid={testId}>
      {t('insights.flow.insufficientNote', { n: thin })}
    </p>
  );
}

function CoverageBlock({ data }: { data: ModelFlowData }) {
  const view = flowCoverageView(data);
  return (
    <div className="insights-flow-coverage" data-testid="insights-flow-coverage">
      <p className="insights-flow-coverage-line" data-testid="insights-flow-coverage-from">
        {t('insights.flow.coverage.from', {
          from: view.fromDay || '—',
          days: view.daysWithRecords,
        })}
      </p>
      <p className="insights-flow-coverage-line">
        {t('insights.flow.coverage.window', {
          from: view.windowFromDay || '—',
          to: view.toDay || '—',
          n: data.window_days,
        })}
      </p>
      {view.instrumentedDay ? (
        <p className="insights-flow-coverage-line" data-testid="insights-flow-instrumented">
          {t('insights.flow.coverage.instrumented', { from: view.instrumentedDay })}
        </p>
      ) : (
        <p className="insights-flow-coverage-line is-warn" data-testid="insights-flow-instrumented-null">
          {t('insights.flow.coverage.notInstrumented')}
        </p>
      )}
      {view.truncated && (
        <p className="insights-flow-coverage-line is-warn" data-testid="insights-flow-truncated">
          {t('insights.flow.coverage.truncated', { n: view.truncatedSessions })}
        </p>
      )}
      <p className="insights-flow-coverage-line is-muted">{t('insights.flow.coverage.gaps')}</p>
      <p className="insights-flow-coverage-line is-muted">{t('insights.flow.coverage.percentile')}</p>
      {data.generated_at ? (
        <p className="insights-flow-coverage-line is-muted">
          {t('insights.flow.coverage.at', { time: timeAgo(data.generated_at) })}
        </p>
      ) : null}
    </div>
  );
}

export interface ModelFlowBlockProps {
  phase: FlowPhase;
  data: ModelFlowData | null;
  range: number;
  onRangeChange: (days: number) => void;
  onRetry: () => void;
}

/**
 * The whole block: capability-gated by the caller (`phase='unsupported'` renders
 * nothing at all), with its own loading / error / empty states so a daemon that
 * does not implement `/api/insights/model` cannot break the context board.
 */
export function ModelFlowBlock({
  phase,
  data,
  range,
  onRangeChange,
  onRetry,
}: ModelFlowBlockProps) {
  if (phase === 'unsupported') return null;
  const title =
    data?.provider && phase === 'ready'
      ? `${t('insights.flow.title')} · ${t('insights.flow.providers', { provider: data.provider })}`
      : t('insights.flow.title');

  return (
    <section className="insights-flow" data-testid="insights-flow" data-phase={phase}>
      <header className="insights-flow-head">
        <div className="insights-flow-head-copy">
          <p className="insights-eyebrow">{t('insights.flow.eyebrow')}</p>
          <h2 className="insights-flow-title" data-testid="insights-flow-title">
            {title}
          </h2>
          <p className="insights-hint">{t('insights.flow.subtitle')}</p>
        </div>
        <div
          className="insights-range"
          role="group"
          aria-label={t('insights.flow.rangeAria')}
          data-testid="insights-flow-range"
        >
          {FLOW_RANGES.map((days) => (
            <button
              key={days}
              type="button"
              className={clsx('insights-range-btn', range === days && 'is-active')}
              aria-pressed={range === days}
              data-testid={`insights-flow-range-${days}`}
              onClick={() => onRangeChange(days)}
            >
              {t('insights.rangeOption', { n: days })}
            </button>
          ))}
        </div>
      </header>

      {phase === 'loading' && (
        <div className="insights-skeleton" role="status" aria-label={t('insights.flow.loading')} data-testid="insights-flow-loading">
          {['a', 'b', 'c'].map((row, index) => (
            <span
              key={row}
              className={clsx('file-skeleton-row', index === 1 && 'is-short')}
              aria-hidden="true"
            />
          ))}
        </div>
      )}

      {phase === 'error' && (
        // Fixed copy only: the transport error for an old daemon reads
        // `NOT_FOUND /api/insights/model`, which is not user-facing material.
        <div className="insights-state is-error" role="alert" data-testid="insights-flow-error">
          <p className="insights-state-title">{t('insights.flow.error.title')}</p>
          <p className="insights-hint">{t('insights.flow.error.body')}</p>
          <button type="button" className="btn small ghost" data-testid="insights-flow-retry" onClick={onRetry}>
            {t('action.retry')}
          </button>
        </div>
      )}

      {phase === 'ready' && data && data.days.length === 0 && (
        <div className="insights-state" data-testid="insights-flow-empty">
          <p className="insights-state-title">{t('insights.flow.empty.title')}</p>
          <p className="insights-hint">{t('insights.flow.empty.body')}</p>
          {data.provider ? (
            <p className="insights-hint">{t('insights.flow.providers', { provider: data.provider })}</p>
          ) : null}
        </div>
      )}

      {phase === 'ready' && data && data.days.length > 0 && <FlowBody data={data} />}
    </section>
  );
}

function FlowBody({ data }: { data: ModelFlowData }) {
  const axis = useMemo(() => flowAxis(data.days), [data.days]);
  const speed50 = useMemo(() => alignMetric(axis, data.days, 'speed', 'p50'), [axis, data.days]);
  const speed75 = useMemo(() => alignMetric(axis, data.days, 'speed', 'p75'), [axis, data.days]);
  const speed90 = useMemo(() => alignMetric(axis, data.days, 'speed', 'p90'), [axis, data.days]);
  const gen50 = useMemo(() => alignMetric(axis, data.days, 'gen', 'p50'), [axis, data.days]);
  const ttft50 = useMemo(() => alignMetric(axis, data.days, 'ttft', 'p50'), [axis, data.days]);
  const ttft90 = useMemo(() => alignMetric(axis, data.days, 'ttft', 'p90'), [axis, data.days]);
  const e2e50 = useMemo(() => alignMetric(axis, data.days, 'e2e', 'p50'), [axis, data.days]);
  const e2e90 = useMemo(() => alignMetric(axis, data.days, 'e2e', 'p90'), [axis, data.days]);
  const ctx50 = useMemo(() => alignMetric(axis, data.days, 'context', 'p50'), [axis, data.days]);
  const ctx90 = useMemo(() => alignMetric(axis, data.days, 'context', 'p90'), [axis, data.days]);
  const samples = useMemo(
    () => ({
      speed: alignSamples(axis, data.days, 'speed'),
      gen: alignSamples(axis, data.days, 'gen'),
      ttft: alignSamples(axis, data.days, 'ttft'),
      e2e: alignSamples(axis, data.days, 'e2e'),
      context: alignSamples(axis, data.days, 'context'),
    }),
    [axis, data.days],
  );
  const instrumented = Boolean(flowCoverageView(data).instrumentedDay);

  return (
    <>
      <CoverageBlock data={data} />

      <FlowPanel
        titleKey="insights.flow.speed.title"
        hintKey="insights.flow.speed.hint"
        testId="insights-flow-speed"
      >
        <FlowChart
          axis={axis}
          series={[
            { key: 'p50', tone: 'p50', labelKey: 'insights.flow.p50', values: speed50 },
            { key: 'p75', tone: 'p75', labelKey: 'insights.flow.p75', values: speed75 },
            { key: 'p90', tone: 'p90', labelKey: 'insights.flow.p90', values: speed90 },
          ]}
          band={{ upper: speed90, lower: speed50 }}
          formatValue={formatRate}
          formatTick={formatRateTick}
          testId="insights-flow-speed-chart"
          ariaLabel={t('insights.flow.speed.title')}
          samples={samples.speed}
        />
        <ThinNote days={data.days} metric="speed" testId="insights-flow-speed-thin" />
        <FlowTable
          axis={axis}
          days={data.days}
          metric="speed"
          columns={[
            { key: 'p50', labelKey: 'insights.flow.p50' },
            { key: 'p75', labelKey: 'insights.flow.p75' },
            { key: 'p90', labelKey: 'insights.flow.p90' },
          ]}
          formatValue={formatRate}
          testId="insights-flow-speed-table"
        />
      </FlowPanel>

      <FlowPanel
        titleKey="insights.flow.gen.title"
        hintKey="insights.flow.gen.hint"
        testId="insights-flow-gen"
      >
        <div className="insights-flow-pair">
          <div className="insights-flow-sub" data-testid="insights-flow-gen-block">
            <h3 className="insights-flow-sub-title">{t('insights.flow.genBlock.title')}</h3>
            <p className="insights-hint">{t('insights.flow.genBlock.hint')}</p>
            <FlowChart
              axis={axis}
              series={[{ key: 'p50', tone: 'p50', labelKey: 'insights.flow.p50', values: gen50 }]}
              formatValue={formatRate}
              formatTick={formatRateTick}
              testId="insights-flow-gen-chart"
              ariaLabel={t('insights.flow.genBlock.title')}
              samples={samples.gen}
              emptyKey={
                instrumented ? 'insights.flow.noPoints' : 'insights.flow.notInstrumentedShort'
              }
            />
            <ThinNote days={data.days} metric="gen" testId="insights-flow-gen-thin" />
          </div>
          <div className="insights-flow-sub" data-testid="insights-flow-ttft-block">
            <h3 className="insights-flow-sub-title">{t('insights.flow.ttftBlock.title')}</h3>
            <p className="insights-hint">{t('insights.flow.ttftBlock.hint')}</p>
            <FlowChart
              axis={axis}
              series={[
                { key: 'p50', tone: 'p50', labelKey: 'insights.flow.p50', values: ttft50 },
                { key: 'p90', tone: 'p90', labelKey: 'insights.flow.p90', values: ttft90 },
              ]}
              formatValue={formatLatency}
              formatTick={formatLatencyTick}
              testId="insights-flow-ttft-chart"
              ariaLabel={t('insights.flow.ttftBlock.title')}
              samples={samples.ttft}
              emptyKey={
                instrumented ? 'insights.flow.noPoints' : 'insights.flow.notInstrumentedShort'
              }
            />
            <ThinNote days={data.days} metric="ttft" testId="insights-flow-ttft-thin" />
            <FlowTable
              axis={axis}
              days={data.days}
              metric="ttft"
              columns={[
                { key: 'p50', labelKey: 'insights.flow.p50' },
                { key: 'p90', labelKey: 'insights.flow.p90' },
              ]}
              formatValue={formatLatency}
              testId="insights-flow-ttft-table"
            />
          </div>
        </div>
      </FlowPanel>

      <FlowPanel
        titleKey="insights.flow.e2e.title"
        hintKey="insights.flow.e2e.hint"
        testId="insights-flow-e2e"
      >
        <p className="insights-flow-note" data-testid="insights-flow-e2e-scope">
          {t('insights.flow.e2e.scope')}
        </p>
        <div className="insights-flow-pair">
          <div className="insights-flow-sub" data-testid="insights-flow-e2e-block">
            <h3 className="insights-flow-sub-title">{t('insights.flow.e2eBlock.title')}</h3>
            <p className="insights-hint">{t('insights.flow.e2eBlock.hint')}</p>
            <FlowChart
              axis={axis}
              series={[
                { key: 'p50', tone: 'p50', labelKey: 'insights.flow.p50', values: e2e50 },
                { key: 'p90', tone: 'p90', labelKey: 'insights.flow.p90', values: e2e90 },
              ]}
              formatValue={formatRate}
              formatTick={formatRateTick}
              testId="insights-flow-e2e-chart"
              ariaLabel={t('insights.flow.e2eBlock.title')}
              samples={samples.e2e}
            />
            <ThinNote days={data.days} metric="e2e" testId="insights-flow-e2e-thin" />
            <FlowTable
              axis={axis}
              days={data.days}
              metric="e2e"
              columns={[
                { key: 'p50', labelKey: 'insights.flow.p50' },
                { key: 'p90', labelKey: 'insights.flow.p90' },
              ]}
              formatValue={formatRate}
              testId="insights-flow-e2e-table"
            />
          </div>
          <div className="insights-flow-sub" data-testid="insights-flow-context-block">
            <h3 className="insights-flow-sub-title">{t('insights.flow.contextBlock.title')}</h3>
            <p className="insights-hint">{t('insights.flow.contextBlock.hint')}</p>
            <FlowChart
              axis={axis}
              series={[
                { key: 'p50', tone: 'p50', labelKey: 'insights.flow.p50', values: ctx50 },
                { key: 'p90', tone: 'p90', labelKey: 'insights.flow.p90', values: ctx90 },
              ]}
              formatValue={formatTokens}
              formatTick={formatTokens}
              testId="insights-flow-context-chart"
              ariaLabel={t('insights.flow.contextBlock.title')}
              samples={samples.context}
            />
            <ThinNote days={data.days} metric="context" testId="insights-flow-context-thin" />
            <FlowTable
              axis={axis}
              days={data.days}
              metric="context"
              columns={[
                { key: 'p50', labelKey: 'insights.flow.p50' },
                { key: 'p90', labelKey: 'insights.flow.p90' },
              ]}
              formatValue={formatTokens}
              testId="insights-flow-context-table"
            />
          </div>
        </div>
      </FlowPanel>
    </>
  );
}
