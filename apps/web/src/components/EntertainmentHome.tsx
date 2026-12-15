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
  type GameSave,
  type PackCard,
  type PlayedEntry,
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

export interface EntertainmentHomeProps {
  cards: readonly PackCard[];
  resumable: GameSave | null;
  played: readonly PlayedEntry[];
  notice: string | null;
  onPick(packId: string): void;
  onResume(save: GameSave): void;
}

export function EntertainmentHome({
  cards,
  resumable,
  played,
  notice,
  onPick,
  onResume,
}: EntertainmentHomeProps) {
  return (
    <div className="ent-page" data-testid="entertainment-home">
      <div className="ent-scroll">
        <h2 className="ent-title">{t('entertainment.home.title')}</h2>
        <p className="ent-subtitle">{t('entertainment.home.subtitle')}</p>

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

        <p className="ent-footnote">
          {t('entertainment.home.offlineNote', { packs: offlinePackList(cards) })}
        </p>
      </div>
    </div>
  );
}
