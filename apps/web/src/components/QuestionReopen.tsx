/**
 * 「N 个问题待回答」重开入口的**展示**部分（不读 store，SSR 可断言）。
 *
 * 卡片是内联的，用户滚走后就看不见了；这一行是唯一的回头路。计数永远按
 * **待答队列**算（`1` 也显示），点了把最早的卡片展开并滚进视野。
 */

import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';

export function QuestionReopenEntry({
  count,
  onExpand,
}: {
  count: number;
  onExpand: () => void;
}) {
  useLang();
  return (
    <button
      type="button"
      className="question-reopen"
      data-question-reopen={count}
      aria-label={t('question.reopen', { n: count })}
      onClick={onExpand}
    >
      <span className="question-reopen-glyph" aria-hidden="true">
        ?
      </span>
      <span className="question-reopen-text">{t('question.reopen', { n: count })}</span>
      <span className="question-reopen-hint">{t('question.reopen.hint')}</span>
    </button>
  );
}
