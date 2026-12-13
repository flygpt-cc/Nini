/**
 * 作品详情（P4）—— 正文 / 素材 / 交付 三段。
 *
 * 「三段」而不是设计稿里的四段：**版本这一段 v1 没有** —— `@nini/creative` 的
 * `work.json` 契约里没有 `versions[]`（只有 title/form/outline/chapters），
 * 界面上画一个读不到数据的「版本」等于给自己造一个谎。等契约加了字段再加这一段。
 *
 * 三段各自的口径：
 *
 *   正文  章节列表来自 `work.json.chapters`（状态是真相），点一章才读正文
 *         （`files.content`，≤4 MiB）。读不到就写「这一章还没写」，不画半截。
 *   素材  封面来自 `meta.cover`，其余来自 `meta.media.artifacts[]`；每个格子交给
 *         `CreationMedia`（`files.raw` 缺席就降级成「文件名 + 大小 + 不支持预览」）。
 *   交付  真实用量 + 导出（逐文件 + manifest）+ 复制全文 + AI 标注。**没有金额。**
 */

import type { MetaDoc, WorkDoc } from '../lib/creation/works';
import { doneCountOf, formLabelKey, type WorkCard } from '../lib/creation/works';
import { formatFileSize, type MediaCapabilities } from '../lib/media';
import type { MediaOrigin } from '../lib/mediaRuntime';
import { useMediaSrcs } from '../lib/useMediaSrc';
import { t } from '../lib/i18n';
import { formatTokenCount } from '../lib/creation/works';
import { USAGE_MISSING_KEY, type CreationUsage } from '../lib/creation/usage';

import { CreationMedia } from './CreationMedia';

export const WORK_TABS = ['text', 'assets', 'deliver'] as const;
export type WorkTab = (typeof WORK_TABS)[number];

export interface WorkAsset {
  /** `meta.media.artifacts[].kind`；只用来决定「这是不是一张能画的图」。 */
  kind: string;
  path: string;
  bytes: number;
  title?: string;
}

export interface CreationWorkProps {
  card: WorkCard;
  work: WorkDoc;
  meta: MetaDoc | null;
  metaError: string | null;
  tab: WorkTab;
  /** 打开中的章节（未打开时 `null`）。 */
  chapter: { index: number; file: string; text: string | null; error: string | null } | null;
  assets: readonly WorkAsset[];
  caps: MediaCapabilities;
  origin: MediaOrigin | null;
  usage: CreationUsage | null;
  exportNote: string | null;
  exportBusy: boolean;
  onTab(tab: WorkTab): void;
  onBack(): void;
  onChapter(index: number, file: string): void;
  onContinue(): void;
  onExport(): void;
  onCopyAll(): void;
}

function chapterStateKey(status: string): string {
  if (status === 'done') return 'creation.chapter.done';
  if (status === 'writing') return 'creation.chapter.writing';
  if (status === 'failed') return 'creation.chapter.failed';
  return 'creation.chapter.planned';
}

export function CreationWork({
  card,
  work,
  meta,
  metaError,
  tab,
  chapter,
  assets,
  caps,
  origin,
  usage,
  exportNote,
  exportBusy,
  onTab,
  onBack,
  onChapter,
  onContinue,
  onExport,
  onCopyAll,
}: CreationWorkProps) {
  const done = doneCountOf(work.chapters);
  // §41.8：素材的字节 URL 在打开「素材」这一段时先签（同一目录只签一次）。
  const assetPaths = assets.map((asset) => asset.path);
  const { srcs, phase, refresh } = useMediaSrcs(origin, assetPaths);
  return (
    <div className="cr-page" data-testid="creation-work">
      <header className="cr-head">
        <button type="button" className="cr-back" data-testid="creation-work-back" onClick={onBack}>
          ‹ {t('creation.work.back')}
        </button>
        <h2 className="cr-head-title" data-testid="creation-work-title">
          {card.title}
        </h2>
      </header>

      <div className="cr-scroll">
        <p className="cr-work-meta" data-testid="creation-work-meta">
          {t(formLabelKey(work.form))}
          {' · '}
          {t('creation.work.chapterCount', { total: work.chapters.length })}
          {' · '}
          {t('creation.work.doneCount', { done })}
        </p>

        <div className="cr-tabs" role="tablist" aria-label={t('creation.work.tabs')}>
          {WORK_TABS.map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={tab === item}
              className={tab === item ? 'cr-tab is-active' : 'cr-tab'}
              data-testid={`creation-tab-${item}`}
              onClick={() => onTab(item)}
            >
              {t(`creation.work.tab.${item}`)}
            </button>
          ))}
        </div>

        {metaError ? (
          <p className="cr-error" role="status" data-testid="creation-meta-error">
            {t('creation.work.metaError', { reason: metaError })}
          </p>
        ) : null}

        {tab === 'text' ? (
          <section data-testid="creation-text">
            {work.chapters.length === 0 ? (
              <p className="cr-footnote">{t('creation.work.noChapters')}</p>
            ) : (
              <ul className="cr-chapters">
                {work.chapters.map((row) => (
                  <li key={row.index} className="cr-chapter">
                    <button
                      type="button"
                      className="cr-chapter-main"
                      data-testid={`creation-chapter-${row.index}`}
                      onClick={() => onChapter(row.index, row.file)}
                    >
                      <span className="cr-chapter-title">
                        {t('creation.chapter.label', { index: row.index })}
                      </span>
                      <span className="cr-chapter-state">{t(chapterStateKey(row.status))}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {chapter ? (
              <article className="cr-preview" data-testid="creation-preview">
                <h3 className="cr-preview-title">
                  {t('creation.chapter.label', { index: chapter.index })}
                  <span className="cr-preview-file">{chapter.file}</span>
                </h3>
                {chapter.text !== null ? (
                  <pre className="cr-preview-body">{chapter.text}</pre>
                ) : (
                  <p className="cr-footnote" data-testid="creation-preview-empty">
                    {chapter.error ?? t('creation.work.chapterMissing')}
                  </p>
                )}
              </article>
            ) : null}
          </section>
        ) : null}

        {tab === 'assets' ? (
          <section data-testid="creation-assets">
            {assets.length === 0 ? (
              <p className="cr-footnote" data-testid="creation-assets-empty">
                {t('creation.work.noAssets')}
              </p>
            ) : (
              <ul className="cr-assets">
                {assets.map((asset, position) => (
                  <li key={`${asset.path}-${position}`} className="cr-asset">
                    {asset.kind === 'image' ||
                    asset.kind === 'cover' ||
                    asset.kind === 'panel' ? (
                      <CreationMedia
                        artifact={{
                          kind: 'image',
                          path: asset.path,
                          size: asset.bytes,
                          title: asset.title ?? (asset.path.split('/').pop() ?? asset.path),
                        }}
                        caps={caps}
                        src={srcs[asset.path] ?? null}
                        hasRoute={origin !== null}
                        onReauthorize={refresh}
                        authPhase={phase}
                      />
                    ) : (
                      <div className="cr-media-fallback" data-testid="creation-media-fallback">
                        <span className="cr-media-name">{asset.path.split('/').pop()}</span>
                        <span className="cr-media-size">{formatFileSize(asset.bytes)}</span>
                        <span className="cr-media-reason">{t('creation.work.assetNotImage')}</span>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}

        {tab === 'deliver' ? (
          <section data-testid="creation-deliver">
            <section className="cr-cost" data-testid="creation-work-usage">
              <span className="cr-cost-label">{t('creation.run.usage')}</span>
              {usage ? (
                <>
                  <span className="cr-cost-value">
                    {t('creation.run.usageCalls', { calls: usage.calls })}
                  </span>
                  <span className="cr-cost-value">
                    {t('creation.run.usageTokens', {
                      input: formatTokenCount(usage.input),
                      output: formatTokenCount(usage.output),
                    })}
                  </span>
                </>
              ) : (
                <span className="cr-cost-value" data-testid="creation-usage-missing">
                  {t(USAGE_MISSING_KEY)}
                </span>
              )}
              <span className="cr-cost-note">{t('creation.run.noMoney')}</span>
            </section>

            <p className="cr-footnote">{t('creation.work.aiLabel')}</p>

            <div className="cr-actions">
              <button
                type="button"
                className="cr-btn cr-btn-primary"
                data-testid="creation-export"
                disabled={exportBusy}
                onClick={onExport}
              >
                {exportBusy ? t('creation.work.exporting') : t('creation.work.export')}
              </button>
              <button
                type="button"
                className="cr-btn cr-btn-secondary"
                data-testid="creation-copy-all"
                onClick={onCopyAll}
              >
                {t('creation.work.copyAll')}
              </button>
            </div>
            <p className="cr-footnote">{t('creation.work.exportNote')}</p>
            {exportNote ? (
              <p className="cr-notice" role="status" data-testid="creation-export-note">
                {exportNote}
              </p>
            ) : null}
            {meta ? (
              <p className="cr-footnote">
                {t('creation.work.metaUpdated', { at: meta.updated_at })}
              </p>
            ) : null}
          </section>
        ) : null}
      </div>

      <footer className="cr-foot">
        <button
          type="button"
          className="cr-btn cr-btn-primary cr-btn-wide"
          data-testid="creation-work-continue"
          onClick={onContinue}
        >
          {card.nextChapter
            ? t('creation.work.continueChapter', { chapter: card.nextChapter })
            : card.chaptersTotal === 0
              ? t('creation.work.startOutline')
              : t('creation.work.allDone')}
        </button>
      </footer>
    </div>
  );
}
