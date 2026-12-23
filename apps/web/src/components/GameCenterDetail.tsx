/**
 * C100-010 — 经典 100 游戏详情（纯展示）：族 / 人数 / 时长 / 难度 / 离线，
 * 以及这一款的最高分、游玩次数、存档状态。开始 / 继续按钮把决定交回
 * `GameCenterPane`（它去决定 seed、模式与 resume 信封）。
 */
import type { CatalogEntry } from '@nini/classic-games';

import type { GameCardStatus } from '../lib/classic/host';
import { t } from '../lib/i18n';

export interface GameCenterDetailProps {
  entry: CatalogEntry;
  status: GameCardStatus;
  onBack(): void;
  onStart(entry: CatalogEntry): void;
}

export function GameCenterDetail({ entry, status, onBack, onStart }: GameCenterDetailProps) {
  const hasRecord = status.plays > 0;
  return (
    <div className="ent-page gc-page" data-testid="gamecenter-detail" data-game={entry.id}>
      <div className="ent-scroll">
        <button
          type="button"
          className="gc-back"
          data-testid="classic-detail-back"
          onClick={onBack}
        >
          {t('classic.detail.back')}
        </button>

        <h2 className="ent-title">{entry.titleZh}</h2>
        <p className="ent-subtitle">{entry.titleEn}</p>

        <dl className="gc-facts" data-testid="classic-detail-facts">
          <div className="gc-fact">
            <dt>{t(`classic.family.${entry.family}`)}</dt>
            <dd>
              {t('classic.detail.players', { n: entry.players })} ·{' '}
              {t('classic.detail.minutes', { minutes: entry.durationMin })}
            </dd>
          </div>
          <div className="gc-fact">
            <dt>{t('classic.detail.difficulty', { level: entry.difficulty })}</dt>
            <dd>{t('classic.detail.offline')}</dd>
          </div>
          <div className="gc-fact">
            <dt>{t('classic.detail.plays', { plays: status.plays })}</dt>
            <dd>
              {hasRecord
                ? t('classic.detail.best', { best: status.best })
                : t('classic.detail.noRecord')}
            </dd>
          </div>
        </dl>

        {entry.tags.length > 0 ? (
          <ul className="gc-tags">
            {entry.tags.map((tag) => (
              <li key={tag} className="gc-tag">
                {tag}
              </li>
            ))}
          </ul>
        ) : null}

        <button
          type="button"
          className="gc-start"
          data-testid="classic-start"
          data-resume={status.hasSave ? 'true' : 'false'}
          onClick={() => onStart(entry)}
        >
          {status.hasSave ? t('classic.detail.resume') : t('classic.detail.start')}
        </button>
      </div>
    </div>
  );
}
