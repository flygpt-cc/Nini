/**
 * 创作首页 —— 我的作品（T775，窄屏）。
 *
 * 纯展示：卡片来自 `lib/creation/works.ts#parseWorkCard`（`work.json` 是真相），
 * 这里不发请求、不读存储。四件事必须在 390px 里说清：
 *
 *   · 这是什么作品（形态）、写到第几章（进度）、花了多少 token（真实数）、
 *     什么时候更新的；
 *   · 段控（全部 / 进行中 / 已发布）—— **每段都有计数**，否则「已发布」看起来
 *     像不存在；
 *   · 一行一个「继续」，直接进「进行中」页；
 *   · 空态不是一块白：◇ + 「还没有作品」+ 一句它自己会往下走 + 主按钮。
 */

import { t } from '../lib/i18n';
import {
  chapterProgress,
  filterWorkCards,
  formLabelKey,
  formatTokenCount,
  segmentCounts,
  WORK_SEGMENTS,
  type WorkCard,
  type WorkSegment,
} from '../lib/creation/works';

export interface CreationHomeProps {
  /** 全部作品（段控的计数要用全量）。 */
  cards: readonly WorkCard[];
  segment: WorkSegment;
  notice: string | null;
  onSegment(segment: WorkSegment): void;
  onOpen(slug: string): void;
  onContinue(slug: string): void;
  onNew(): void;
}

function segmentKey(segment: WorkSegment): string {
  return `creation.segment.${segment}`;
}

/** `8/12 22:14` —— 没有 i18n 的 relative-time 表，只给「月/日 时:分」。 */
function updatedLabel(value: string): string | null {
  if (!value) return null;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = new Date(at);
  return `${date.getMonth() + 1}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function CreationHome({
  cards,
  segment,
  notice,
  onSegment,
  onOpen,
  onContinue,
  onNew,
}: CreationHomeProps) {
  // 「读不到」在空态里也必须说出来，否则一个网络故障会被读成「没有作品」。
  const noticeBlock = notice ? (
    <p className="cr-notice" role="status" data-testid="creation-notice">
      {notice}
    </p>
  ) : null;

  if (cards.length === 0) {
    return (
      <div className="cr-page" data-testid="creation-home">
        <div className="cr-scroll">
          {noticeBlock}
          <section className="cr-empty" data-testid="creation-empty">
            <span className="cr-empty-glyph" aria-hidden="true">
              ◇
            </span>
            <h2 className="cr-empty-title">{t('creation.home.emptyTitle')}</h2>
            <p className="cr-empty-body">{t('creation.home.emptyBody')}</p>
            <button
              type="button"
              className="cr-btn cr-btn-primary"
              data-testid="creation-new"
              onClick={onNew}
            >
              {t('creation.home.emptyAction')}
            </button>
          </section>
        </div>
      </div>
    );
  }

  const counts = segmentCounts(cards);
  const visible = filterWorkCards(cards, segment);

  return (
    <div className="cr-page" data-testid="creation-home">
      <div className="cr-scroll">
        <h2 className="cr-title">{t('creation.home.title')}</h2>

        <div className="cr-segments" role="tablist" aria-label={t('creation.segment.aria')}>
          {WORK_SEGMENTS.map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={segment === item}
              className={segment === item ? 'cr-segment is-active' : 'cr-segment'}
              data-testid={`creation-segment-${item}`}
              onClick={() => onSegment(item)}
            >
              {t(segmentKey(item))}
              <span className="cr-segment-count">{counts[item]}</span>
            </button>
          ))}
        </div>

        {noticeBlock}

        {visible.length === 0 ? (
          <p className="cr-footnote" data-testid="creation-segment-empty">
            {t('creation.home.segmentEmpty')}
          </p>
        ) : (
          <ul className="cr-list">
            {visible.map((card) => {
              const progress = chapterProgress(card);
              const updated = updatedLabel(card.updatedAt);
              return (
                <li key={card.slug} className="cr-row">
                  <button
                    type="button"
                    className="cr-row-main"
                    data-testid={`creation-work-${card.slug}`}
                    onClick={() => onOpen(card.slug)}
                  >
                    <span className="cr-row-title">{card.title}</span>
                    <span className="cr-row-meta">
                      {t(formLabelKey(card.form))}
                      {progress
                        ? ` · ${t('creation.home.progress', { done: progress.done, total: progress.total })}`
                        : ` · ${t('creation.home.noChapters')}`}
                    </span>
                    <span className="cr-row-meta">
                      {card.tokens > 0
                        ? t('creation.home.tokens', { tokens: formatTokenCount(card.tokens) })
                        : t('creation.usage.missing')}
                      {updated ? ` · ${updated}` : ''}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="cr-btn cr-btn-secondary cr-row-action"
                    data-testid={`creation-continue-${card.slug}`}
                    onClick={() => onContinue(card.slug)}
                  >
                    {card.done ? t('creation.home.open') : t('creation.home.continue')}
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <p className="cr-footnote">{t('creation.home.footnote')}</p>
      </div>

      <button
        type="button"
        className="cr-fab"
        aria-label={t('creation.home.new')}
        data-testid="creation-new"
        onClick={onNew}
      >
        ＋
      </button>
    </div>
  );
}
