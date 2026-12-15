import { useEffect, useState } from 'react';
import { isAbortError } from '../lib/api';
import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import {
  USAGE_DIMENSIONS,
  USAGE_RANGES,
  cellValue,
  dimensionLabelKey,
  formatTokenCount,
  hasUnattributed,
  hasUsageStatsCapability,
  parseUsageStats,
  usageStatsPath,
  type UsageDimension,
  type UsageRange,
  type UsageStatsData,
} from '../lib/usageStats';
import { useStore } from '../store/useStore';

type Phase = 'loading' | 'ready' | 'error' | 'unsupported';

const COUNTER_COLUMNS = [
  'input',
  'output',
  'cached',
  'reasoning',
  'total',
  'calls',
  'sessions',
] as const;

/**
 * T823 — token usage panel (contract §55).
 *
 * Four dimensions (project / agent / code / user) with a 7 / 30 / 90 day
 * range, an explicit `unattributed` bucket and a per-row token table. Only
 * token counts are rendered — never a monetary field or estimate. An older daemon
 * that does not advertise `usage.stats` renders the "not supported" line
 * instead of firing a request that would 404.
 */
export function UsageStatsPanel() {
  useLang();
  const transport = useStore((state) => state.transport);
  const capabilities = useStore((state) => state.server?.capabilities);
  const supported = hasUsageStatsCapability(capabilities);

  const [dimension, setDimension] = useState<UsageDimension>('project');
  const [days, setDays] = useState<UsageRange>(7);
  const [reload, setReload] = useState(0);
  const [phase, setPhase] = useState<Phase>(supported ? 'loading' : 'unsupported');
  const [data, setData] = useState<UsageStatsData | null>(null);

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
    void (async () => {
      try {
        const raw = await transport.transport.request<unknown>(
          'GET',
          usageStatsPath({ dimensions: [dimension], days }),
          undefined,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setData(parseUsageStats(raw));
        setPhase('ready');
      } catch (cause) {
        if (controller.signal.aborted || isAbortError(cause)) return;
        setPhase('error');
      }
    })();
    return () => controller.abort();
  }, [supported, transport, dimension, days, reload]);

  const label = (value: string) =>
    value === 'unattributed' ? t('settings.usage.unattributed') : value;

  return (
    <div className="usage-panel" data-testid="settings-usage">
      <div className="usage-head">
        <div>
          <div className="settings-row-label">{t('settings.usage.title')}</div>
          <div className="muted small">{t('settings.usage.subtitle')}</div>
        </div>
        <button
          type="button"
          className="btn small ghost"
          data-testid="usage-refresh"
          disabled={!supported}
          onClick={() => setReload((value) => value + 1)}
        >
          {t('settings.usage.refresh')}
        </button>
      </div>

      <div className="usage-controls">
        <div className="usage-chips" role="tablist" aria-label={t('settings.usage.title')}>
          {USAGE_DIMENSIONS.map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={dimension === item}
              className={dimension === item ? 'usage-chip is-current' : 'usage-chip'}
              data-testid={`usage-dimension-${item}`}
              onClick={() => setDimension(item)}
            >
              {t(dimensionLabelKey(item))}
            </button>
          ))}
        </div>
        <div className="usage-chips" role="group" aria-label={t('settings.usage.range')}>
          {USAGE_RANGES.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={days === value}
              className={days === value ? 'usage-chip is-current' : 'usage-chip'}
              data-testid={`usage-range-${value}`}
              onClick={() => setDays(value)}
            >
              {t('settings.usage.rangeDays', { n: value })}
            </button>
          ))}
        </div>
      </div>

      {phase === 'unsupported' && (
        <p className="muted small usage-note" data-testid="usage-unsupported">
          {t('settings.usage.unsupported')}
        </p>
      )}
      {phase === 'loading' && (
        <p className="muted small usage-note" data-testid="usage-loading">
          {t('settings.usage.loading')}
        </p>
      )}
      {phase === 'error' && (
        <p className="settings-inline-note is-error" data-testid="usage-error">
          {t('settings.usage.error')}
        </p>
      )}

      {phase === 'ready' && data && (
        <>
          {data.rows.length === 0 ? (
            <p className="muted small usage-note" data-testid="usage-empty">
              {t('settings.usage.empty')}
            </p>
          ) : (
            <div className="usage-table-wrap" data-testid="usage-table-wrap">
              <table className="usage-table" data-testid="usage-table">
                <thead>
                  <tr>
                    <th>{t(dimensionLabelKey(dimension))}</th>
                    {COUNTER_COLUMNS.map((column) => (
                      <th key={column} className="usage-num">
                        {t(`settings.usage.col.${column}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((row) => (
                    <tr key={row.id}>
                      <td className="usage-key">
                        {label(cellValue(row, dimension) ?? 'unattributed')}
                      </td>
                      {COUNTER_COLUMNS.map((column) => (
                        <td key={column} className="usage-num">
                          {formatTokenCount(row[column])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {hasUnattributed(data) && (
            <p className="muted small usage-note" data-testid="usage-unattributed-note">
              {t('settings.usage.unattributedHint', {
                tokens: formatTokenCount(data.coverage.unattributed_tokens),
                calls: formatTokenCount(data.coverage.unattributed_calls),
              })}
            </p>
          )}
          {data.coverage.from && (
            <p className="muted small usage-note" data-testid="usage-coverage-from">
              {t('settings.usage.credibleFrom', { from: data.coverage.from })}
            </p>
          )}
        </>
      )}
    </div>
  );
}
