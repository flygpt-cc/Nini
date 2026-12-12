/**
 * 新建作品（P2）—— 形态 / 一句话想法 / 篇幅 / 估算 / 开始。
 *
 * 三条硬规矩：
 *
 *   1. **形态只列契约里存在的四种**（`WORK_FORMS`：小说 / 漫画分镜 / 播客脚本 /
 *      模板包）。图片、视频、音乐成片要本机 generator，v1 的窄屏不在这里假装能出：
 *      它们以一行说明出现，按 `media.generate` 能力位说实话（缺席 = 「本机未配置
 *      ＊ 生成器」，在场 = 「生成入口在本机工具里，这一页只产出文本稿」）；
 *   2. 估算只报 token（`estimateWork()`，锚点来自实测中位/p90），**不出现金额**；
 *   3. 「开始创作」是唯一的写操作入口 —— 按下去才建目录、写三份契约文件、发第一个
 *      turn。没有连上 daemon 时按钮置灰并说明原因，不是点了没反应。
 */

import { t } from '../lib/i18n';
import { WORK_FORMS, type WorkForm } from '../lib/creation/works';
import {
  estimateWork,
  formatTokenCount,
  unitsOfLength,
  WORK_LENGTHS,
  type WorkLength,
} from '../lib/creation/works';

export interface CreationDraft {
  title: string;
  form: WorkForm;
  length: WorkLength;
  /** 一句话想法（brief）。可以为空 —— 大纲 turn 会先问。 */
  brief: string;
}

export interface CreationNewProps {
  draft: CreationDraft;
  /** daemon 有 `media.generate`：图片/音频这类形态能不能由本机 generator 出。 */
  mediaReady: boolean;
  /** 有连接 + workspace 才允许写盘。 */
  canStart: boolean;
  /** 为什么不能开始（`canStart === false` 时显示）。 */
  blockedReason: string | null;
  busy: boolean;
  error: string | null;
  onChange(patch: Partial<CreationDraft>): void;
  onCancel(): void;
  onStart(): void;
}

export function CreationNew({
  draft,
  mediaReady,
  canStart,
  blockedReason,
  busy,
  error,
  onChange,
  onCancel,
  onStart,
}: CreationNewProps) {
  const units = unitsOfLength(draft.length);
  const estimate = estimateWork(units);

  return (
    <div className="cr-page" data-testid="creation-new">
      <header className="cr-head">
        <button type="button" className="cr-back" data-testid="creation-new-cancel" onClick={onCancel}>
          ‹ {t('creation.new.cancel')}
        </button>
        <h2 className="cr-head-title">{t('creation.new.title')}</h2>
      </header>

      <div className="cr-scroll">
        <h3 className="cr-section">{t('creation.new.form')}</h3>
        <div className="cr-forms" role="radiogroup" aria-label={t('creation.new.form')}>
          {WORK_FORMS.map((form) => (
            <button
              key={form}
              type="button"
              role="radio"
              aria-checked={draft.form === form}
              className={draft.form === form ? 'cr-form is-active' : 'cr-form'}
              data-testid={`creation-form-${form}`}
              onClick={() => onChange({ form })}
            >
              {t(`creation.form.${form}`)}
            </button>
          ))}
        </div>
        <p className="cr-note" data-testid="creation-media-note">
          {mediaReady ? t('creation.new.mediaReady') : t('creation.new.mediaMissing')}
        </p>

        <label className="cr-field">
          <span className="cr-label">{t('creation.new.idea')}</span>
          <textarea
            className="cr-input cr-textarea"
            data-testid="creation-input-idea"
            rows={3}
            value={draft.brief}
            placeholder={t('creation.new.ideaPlaceholder')}
            onChange={(event) => onChange({ brief: event.target.value })}
          />
        </label>

        <label className="cr-field">
          <span className="cr-label">{t('creation.new.titleLabel')}</span>
          <input
            className="cr-input"
            data-testid="creation-input-title"
            value={draft.title}
            placeholder={t('creation.new.titlePlaceholder')}
            onChange={(event) => onChange({ title: event.target.value })}
          />
        </label>

        <h3 className="cr-section">{t('creation.new.length')}</h3>
        <div className="cr-lengths" role="radiogroup" aria-label={t('creation.new.length')}>
          {WORK_LENGTHS.map((length) => (
            <button
              key={length}
              type="button"
              role="radio"
              aria-checked={draft.length === length}
              className={draft.length === length ? 'cr-length is-active' : 'cr-length'}
              data-testid={`creation-length-${length}`}
              onClick={() => onChange({ length })}
            >
              {t(`creation.length.${length}`, { units: unitsOfLength(length) })}
            </button>
          ))}
        </div>

        <div className="cr-estimate" data-testid="creation-estimate">
          <p className="cr-estimate-line">
            {t('creation.new.estimateCalls', { calls: estimate.calls })}
          </p>
          <p className="cr-estimate-line">
            {t('creation.new.estimateTokens', {
              inLow: formatTokenCount(estimate.tokensInLow),
              inHigh: formatTokenCount(estimate.tokensInHigh),
              outLow: formatTokenCount(estimate.tokensOutLow),
              outHigh: formatTokenCount(estimate.tokensOutHigh),
            })}
          </p>
          <p className="cr-estimate-note">{t('creation.new.estimateNote')}</p>
        </div>

        {error ? (
          <p className="cr-error" role="alert" data-testid="creation-error">
            {error}
          </p>
        ) : null}

        {!canStart && blockedReason ? (
          <p className="cr-error" role="status" data-testid="creation-blocked">
            {blockedReason}
          </p>
        ) : null}
      </div>

      <footer className="cr-foot">
        <button
          type="button"
          className="cr-btn cr-btn-primary cr-btn-wide"
          data-testid="creation-start"
          disabled={!canStart || busy}
          onClick={onStart}
        >
          {busy ? t('creation.new.starting') : t('creation.new.start')}
        </button>
      </footer>
    </div>
  );
}
