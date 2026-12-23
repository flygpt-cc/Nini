/**
 * C100-010 — 经典 100 游戏中心首页（纯展示）。
 *
 * 数据全部由 `GameCenterPane` 从本地存储与目录投影里取：进度环（x/100）、
 * 搜索、今日挑战（3）、继续上一局、6 族横滑、视觉专区（NGE 卡）、经典 100
 * 网格（未玩 / 有存档 / 已通关 / 最高分）、我玩过的、成就。这里不发请求、
 * 不写存储、不复制规则。
 */
import type { CatalogEntry, Progress } from '@nini/classic-games';

import type {
  ClassicVisualCard,
  DailyChallenge,
  FamilySection,
  GameCardStatus,
  ProgressRing,
  ResumeTarget,
} from '../lib/classic/host';
import { t } from '../lib/i18n';

export interface GameCenterHomeProps {
  progress: Progress;
  ring: ProgressRing;
  resume: ResumeTarget | null;
  daily: DailyChallenge;
  sections: readonly FamilySection[];
  /** The whole catalog (play-row titles / filters are independent of search). */
  catalog: readonly CatalogEntry[];
  /** The search-filtered catalog (never the unfiltered one). */
  filtered: readonly CatalogEntry[];
  statuses: Readonly<Record<string, GameCardStatus>>;
  query: string;
  onQuery(query: string): void;
  onPick(entry: CatalogEntry): void;
  onResume(): void;
  visualCards: readonly ClassicVisualCard[];
  onPickVisual(card: ClassicVisualCard): void;
  /** Back to the entertainment home (absent when the centre is the whole tab). */
  onBack?: () => void;
}

function badgeText(status: GameCardStatus): string {
  switch (status.state) {
    case 'saved':
      return t('classic.card.saved');
    case 'cleared':
      return t('classic.card.cleared');
    case 'played':
      return status.best > 0
        ? t('classic.card.best', { best: status.best })
        : t('classic.card.plays', { plays: status.plays });
    default:
      return t('classic.card.new');
  }
}

function GameCard({
  entry,
  status,
  onPick,
  testId,
}: {
  entry: CatalogEntry;
  status: GameCardStatus | undefined;
  onPick(entry: CatalogEntry): void;
  testId: string;
}) {
  return (
    <li className="gc-card-item">
      <button
        type="button"
        className="gc-card"
        data-testid={testId}
        data-state={status?.state ?? 'new'}
        onClick={() => onPick(entry)}
      >
        <span className="gc-card-icon" aria-hidden="true">
          {entry.titleZh.slice(0, 1)}
        </span>
        <span className="gc-card-title">{entry.titleZh}</span>
        <span className="gc-card-meta">
          {t(`classic.family.${entry.family}`)} · {t('classic.detail.players', { n: entry.players })}
        </span>
        {status ? <span className="gc-card-badge">{badgeText(status)}</span> : null}
      </button>
    </li>
  );
}

export function GameCenterHome({
  progress,
  ring,
  resume,
  daily,
  sections,
  catalog,
  filtered,
  statuses,
  query,
  onQuery,
  onPick,
  onResume,
  visualCards,
  onPickVisual,
  onBack,
}: GameCenterHomeProps) {
  const pct = ring.total > 0 ? Math.round((ring.cleared / ring.total) * 100) : 0;
  const playedRows = Object.entries(progress.games)
    .filter(([, record]) => record.plays > 0)
    .sort((a, b) => b[1].lastPlayedAt - a[1].lastPlayedAt)
    .map(([id, record]) => ({ id, record }));
  const titleOf = (id: string): string => catalog.find((e) => e.id === id)?.titleZh ?? id;
  const searching = query.trim().length > 0;

  return (
    <div className="ent-page gc-page" data-testid="gamecenter-home">
      <div className="ent-scroll">
        <header className="gc-header">
          {onBack ? (
            <button
              type="button"
              className="gc-back"
              data-testid="gamecenter-back"
              onClick={onBack}
            >
              {t('classic.detail.back')}
            </button>
          ) : null}
          <h2 className="ent-title">{t('classic.home.title')}</h2>
          <p className="ent-subtitle">{t('classic.home.subtitle')}</p>
        </header>

        <section className="gc-ring" data-testid="classic-ring">
          <div className="gc-ring-dial" aria-hidden="true">
            <span
              className="gc-ring-fill"
              style={{ background: `conic-gradient(var(--gc-accent, #6aa9ff) ${pct}%, var(--border, #2a2f3a) 0)` }}
            />
            <span className="gc-ring-hole" />
          </div>
          <div className="gc-ring-text">
            <span className="gc-ring-count" data-testid="classic-ring-label">
              {t('classic.ring.label', { cleared: ring.cleared, total: ring.total })}
            </span>
            <span className="gc-ring-sub">
              {t('classic.ring.played', { played: ring.played, live: ring.live })}
            </span>
          </div>
        </section>

        <input
          className="gc-search"
          data-testid="classic-search"
          type="search"
          value={query}
          placeholder={t('classic.search.placeholder')}
          aria-label={t('classic.search.placeholder')}
          onChange={(event) => onQuery(event.target.value)}
        />

        <section data-testid="classic-daily">
          <h3 className="ent-section">
            {t('classic.daily.title')} · {t('classic.daily.progress', { done: daily.done, total: daily.entries.length })}
          </h3>
          <ul className="gc-row">
            {daily.entries.map((entry) => (
              <GameCard
                key={entry.id}
                entry={entry}
                status={statuses[entry.id]}
                onPick={onPick}
                testId={`classic-daily-${entry.id}`}
              />
            ))}
          </ul>
        </section>

        <section data-testid="classic-resume">
          <h3 className="ent-section">{t('classic.resume.title')}</h3>
          {resume ? (
            <button
              type="button"
              className="gc-resume"
              data-testid="classic-resume-button"
              data-game={resume.entry.id}
              onClick={onResume}
            >
              {t('classic.resume.button', { title: resume.entry.titleZh })}
            </button>
          ) : (
            <p className="ent-empty" data-testid="classic-resume-empty">
              {t('classic.resume.empty')}
            </p>
          )}
        </section>

        {sections.map((section) => (
          <section key={section.family} data-testid={`classic-family-${section.family}`}>
            <h3 className="ent-section">{t(`classic.family.${section.family}`)}</h3>
            <ul className="gc-row">
              {section.entries.map((entry) => (
                <GameCard
                  key={entry.id}
                  entry={entry}
                  status={statuses[entry.id]}
                  onPick={onPick}
                  testId={`classic-family-card-${entry.id}`}
                />
              ))}
            </ul>
          </section>
        ))}

        {visualCards.length > 0 ? (
          <section data-testid="classic-visual">
            <h3 className="ent-section">{t('classic.visual.title')}</h3>
            <ul className="gc-row">
              {visualCards.map((card) => (
                <li key={card.id} className="gc-card-item">
                  <button
                    type="button"
                    className="gc-card"
                    data-testid={`classic-visual-${card.packId}`}
                    onClick={() => onPickVisual(card)}
                  >
                    <span className="gc-card-icon" aria-hidden="true">
                      {card.title.slice(0, 1)}
                    </span>
                    <span className="gc-card-title">{card.title}</span>
                    <span className="gc-card-meta">{card.gameFormat}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section data-testid="classic-grid-section">
          <h3 className="ent-section">{t('classic.grid.title')}</h3>
          {filtered.length === 0 ? (
            <p className="ent-empty" data-testid="classic-grid-empty">
              {searching ? t('classic.search.empty') : t('classic.grid.empty')}
            </p>
          ) : (
            <ul className="gc-grid" data-testid="classic-grid">
              {filtered.map((entry) => (
                <GameCard
                  key={entry.id}
                  entry={entry}
                  status={statuses[entry.id]}
                  onPick={onPick}
                  testId={`classic-card-${entry.id}`}
                />
              ))}
            </ul>
          )}
        </section>

        <section data-testid="classic-played">
          <h3 className="ent-section">{t('classic.played.title')}</h3>
          {playedRows.length === 0 ? (
            <p className="ent-empty" data-testid="classic-played-empty">
              {t('classic.played.empty')}
            </p>
          ) : (
            <ul className="gc-played">
              {playedRows.map(({ id, record }) => (
                <li key={id} className="gc-played-row">
                  {t('classic.played.row', { title: titleOf(id), plays: record.plays })}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section data-testid="classic-achievements">
          <h3 className="ent-section">{t('classic.achievements.title')}</h3>
          {progress.achievements.length === 0 ? (
            <p className="ent-empty" data-testid="classic-achievements-empty">
              {t('classic.achievements.empty')}
            </p>
          ) : (
            <ul className="gc-achievements">
              {progress.achievements.map((achievement) => (
                <li key={achievement} className="gc-achievement">
                  {achievement}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
