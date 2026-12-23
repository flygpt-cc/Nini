/**
 * 娱乐首页（T772，窄屏）—— 8 个内置包 + 「继续上一局」+「我玩过的」。
 *
 * 纯展示：数据全部由 `EntertainmentPane` 从本地存档与包投影里取，这里不做
 * 规则、不发请求、不读存储。连 `@nini/game-runtime` 都不直接 import —— 卡片
 * 的形状来自两端共用的 `catalog.ts`（`packCards()`），所以 Web 与 App 的八张卡
 * 永远是同八个包、同一句标题。
 *
 * 复制与 App 的差异只在表现层：RN 的 `Pressable/Text` → DOM 的
 * `button/p`，图标字符、间距、圆角交给 `index.css` 的 `.ent-*`。
 */

import { builtInPack } from '@nini/game-runtime/packs';

import {
  classLabelKey,
  fallbackReasonKey,
  usageTextKey,
  type DailyAvailability,
  type DailyRecord,
  type GameSave,
  type PackCard,
  type PlayedEntry,
  type ReplaySummary,
  type VisualGameCard,
} from '../lib/entertainment/shared';
import { getLang, t } from '../lib/i18n';

/** T899 — the offline footnote's pack list comes from the cards, never from copy. */
function offlinePackList(cards: readonly PackCard[]): string {
  const titles = cards.filter((card) => card.offline).map((card) => card.title);
  if (getLang() === 'zh') return titles.map((title) => `「${title}」`).join('');
  if (titles.length <= 1) return titles.join('');
  return `${titles.slice(0, -1).join(', ')} and ${titles[titles.length - 1]}`;
}

/** The pack's own outcome title, never the raw id (`clear`, `perfect` …). */
function outcomeTitle(row: PlayedEntry): string | null {
  if (!row.lastOutcome) return null;
  return builtInPack(row.packId)?.outcomes?.[row.lastOutcome]?.title ?? null;
}

/** Turn number out of the engine's own snapshot (display only). */
function turnOf(save: GameSave): string {
  try {
    const parsed = JSON.parse(save.state) as { turn?: unknown };
    return typeof parsed.turn === 'number' ? String(parsed.turn) : '0';
  } catch {
    return '0';
  }
}

export interface DailySectionState extends DailyAvailability {
  record: DailyRecord | null;
  busy?: boolean;
  estimate?: { calls: number; tokens: number };
}

export interface EntertainmentHomeProps {
  cards: readonly PackCard[];
  resumable: GameSave | null;
  played: readonly PlayedEntry[];
  notice: string | null;
  onPick(packId: string): void;
  onResume(save: GameSave): void;
  daily?: DailySectionState | null;
  replays?: readonly ReplaySummary[];
  onGenerateDaily?: () => void;
  onStartDaily?: () => void;
  onOpenReplay?: (id: string) => void;
  /** NGE `kind: 'visual'` cards (empty/absent on hosts without the runtime). */
  visualCards?: readonly VisualGameCard[];
  onPickVisual?: (card: VisualGameCard) => void;
  /** C100-010: open the 经典 100 game centre (offline, zero tokens). */
  onOpenClassic?: () => void;
}

function dailyUsageText(record: DailyRecord): string {
  const usage = record.usage;
  if (!usage) return t(usageTextKey(null));
  return t(usageTextKey(usage), {
    input: usage.input,
    output: usage.output,
    cached: usage.cached,
  });
}

export function EntertainmentHome({
  cards,
  resumable,
  played,
  notice,
  onPick,
  onResume,
  daily = null,
  replays = [],
  onGenerateDaily,
  onStartDaily,
  onOpenReplay,
  visualCards = [],
  onPickVisual,
  onOpenClassic,
}: EntertainmentHomeProps) {
  return (
    <div className="ent-page" data-testid="entertainment-home">
      <div className="ent-scroll">
        <h2 className="ent-title">{t('entertainment.home.title')}</h2>
        <p className="ent-subtitle">{t('entertainment.home.subtitle')}</p>

        {daily ? (
          <section className="ent-daily" data-testid="entertainment-daily">
            <h3 className="ent-section">{t('entertainment.daily.title')}</h3>
            <p className="ent-subtitle">{t('entertainment.daily.subtitle')}</p>
            {!daily.available ? (
              <p className="ent-notice" data-testid="entertainment-daily-unavailable" role="status">
                {t(daily.reasonKey ?? 'entertainment.daily.unavailable.offline')}
              </p>
            ) : daily.record ? (
              <div className="ent-daily-ready" data-testid="entertainment-daily-ready">
                <p className="ent-daily-title">{daily.record.pack.title}</p>
                <p className="ent-daily-source">
                  {daily.record.source === 'builtin'
                    ? t('entertainment.daily.source.builtin', {
                        reason: t(fallbackReasonKey(daily.record.fallbackReason ?? 'agent_failed')),
                      })
                    : t('entertainment.daily.source.agent')}
                </p>
                <p className="ent-daily-usage" data-testid="entertainment-daily-usage">
                  {t('entertainment.daily.usage', { usage: dailyUsageText(daily.record) })}
                </p>
                <button
                  type="button"
                  className="ent-card"
                  data-testid="entertainment-daily-start"
                  onClick={() => onStartDaily?.()}
                >
                  {t('entertainment.daily.start')}
                </button>
              </div>
            ) : (
              <div className="ent-daily-generate">
                <p className="ent-sheet-line" data-testid="entertainment-daily-estimate">
                  {t('entertainment.daily.estimate', {
                    calls: daily.estimate?.calls ?? 1,
                    tokens: daily.estimate?.tokens ?? 0,
                  })}
                </p>
                <button
                  type="button"
                  className="ent-card"
                  data-testid="entertainment-daily-generate"
                  disabled={daily.busy === true}
                  onClick={() => onGenerateDaily?.()}
                >
                  {daily.busy
                    ? t('entertainment.daily.generating')
                    : t('entertainment.daily.generate')}
                </button>
              </div>
            )}
          </section>
        ) : null}

        {resumable ? (
          <button
            type="button"
            className="ent-continue"
            data-testid="entertainment-continue"
            onClick={() => onResume(resumable)}
          >
            <span className="ent-continue-label">{t('entertainment.home.continue')}</span>
            <span className="ent-continue-meta">
              {t('entertainment.home.continueHint', {
                title: resumable.title,
                turn: turnOf(resumable),
              })}
            </span>
          </button>
        ) : null}

        {notice ? (
          <p className="ent-notice" role="status">
            {notice}
          </p>
        ) : null}

        {onOpenClassic ? (
          <section className="ent-classic" data-testid="entertainment-classic-section">
            <h3 className="ent-section">{t('classic.home.title')}</h3>
            <button
              type="button"
              className="ent-card"
              data-testid="entertainment-classic"
              onClick={() => onOpenClassic()}
            >
              <span className="ent-card-title">{t('classic.home.title')}</span>
              <span className="ent-card-line">{t('classic.home.subtitle')}</span>
            </button>
          </section>
        ) : null}

        <h3 className="ent-section">{t('entertainment.home.packs')}</h3>
        <ul className="ent-cards">
          {cards.map((card) => (
            <li key={card.id} className="ent-card-item">
              <button
                type="button"
                className="ent-card"
                data-testid={`entertainment-card-${card.id}`}
                onClick={() => onPick(card.id)}
              >
                <span className="ent-card-head">
                  <span className="ent-card-title">{card.title}</span>
                  <span className="ent-chip">{t(classLabelKey(card.klass))}</span>
                </span>
                <span className="ent-card-line">{card.oneLiner}</span>
                <span className="ent-card-meta">
                  {card.calls === 0
                    ? t('entertainment.card.noCalls')
                    : t('entertainment.card.calls', { calls: card.calls })}
                  {' · '}
                  {t('entertainment.card.minutes', { minutes: card.minutes })}
                </span>
              </button>
            </li>
          ))}
        </ul>

        {visualCards.length > 0 ? (
          <>
            <h3 className="ent-section">{t('entertainment.home.visual')}</h3>
            <ul className="ent-cards" data-testid="entertainment-visual-list">
              {visualCards.map((card) => (
                <li key={card.id} className="ent-card-item">
                  <button
                    type="button"
                    className="ent-card"
                    data-testid={`entertainment-visual-${card.packId}`}
                    onClick={() => onPickVisual?.(card)}
                  >
                    <span className="ent-card-head">
                      <span className="ent-card-title">{card.title}</span>
                      <span className="ent-chip">{card.gameFormat}</span>
                    </span>
                    <span className="ent-card-line">{card.oneLiner}</span>
                    <span className="ent-card-meta">{card.platforms.join(' · ')}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : null}

        <h3 className="ent-section">{t('entertainment.home.played')}</h3>
        {played.length === 0 ? (
          <p className="ent-empty" data-testid="entertainment-played-empty">
            {t('entertainment.home.playedEmpty')}
          </p>
        ) : (
          <ul className="ent-played" data-testid="entertainment-played">
            {played.map((row) => (
              <li key={row.packId} className="ent-played-row">
                <span className="ent-played-text">
                  {t('entertainment.home.playedRow', { title: row.title, plays: row.plays })}
                </span>
                {outcomeTitle(row) ? (
                  <span className="ent-played-outcome">{outcomeTitle(row)}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        <h3 className="ent-section">{t('entertainment.replay.title')}</h3>
        {replays.length === 0 ? (
          <p className="ent-empty" data-testid="entertainment-replays-empty">
            {t('entertainment.replay.empty')}
          </p>
        ) : (
          <ul className="ent-played" data-testid="entertainment-replays">
            {replays.map((row) => (
              <li key={row.id} className="ent-played-row">
                <button
                  type="button"
                  className="ent-card"
                  data-testid={`entertainment-replay-${row.id}`}
                  onClick={() => onOpenReplay?.(row.id)}
                >
                  <span className="ent-played-text">
                    {row.title} · {row.turns}
                  </span>
                  {row.outcomeTitle ? (
                    <span className="ent-played-outcome">{row.outcomeTitle}</span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        )}

        <p className="ent-footnote">
          {t('entertainment.home.offlineNote', { packs: offlinePackList(cards) })}
        </p>
      </div>
    </div>
  );
}
