/**
 * 进行中（P3）—— 一个 turn 的现场：在写什么、花了多少、要不要停。
 *
 * 这一页的全部文案都有出处（设计文档 §5.4），三句必须逐字出现：
 *
 *   「已停止 · 本次已消耗 N tokens · 已生成的章节保留」
 *   —— **不写**「已取消，未产生费用」。abort 退不回已经花掉的 token，
 *      也撤销不掉 agent 已经写进文件的半成品（那正是「可续」的基础）。
 *
 *   「未获取到用量」
 *   —— `console-log` 拿不到（老 daemon / 没调用 / 中继）时的**唯一**说法；
 *      不按字数估算，不显示金额（`/api/models` 没有价格字段，任何货币符号都是编的）。
 *
 *   「继续下一章」
 *   —— 一次点击 = 一次 prompt = 一章（`turn.ts` 的硬闸在这一层之下）。
 *
 * 页面不自己发请求，也不读时钟：状态由容器给的 `phase` / `usage` / `error`。
 */

import { t } from '../lib/i18n';
import { formatTokenCount } from '../lib/creation/works';
import type { CreationTurnKind, CreationTurnPhase } from '../lib/creation/turn';
import { USAGE_MISSING_KEY, type CreationUsage } from '../lib/creation/usage';

export interface CreationRunProps {
  title: string;
  kind: CreationTurnKind;
  /** 章节 turn 的章号；大纲 turn 为 `null`。 */
  chapter: number | null;
  chaptersDone: number;
  chaptersTotal: number;
  phase: CreationTurnPhase;
  usage: CreationUsage | null;
  /** `meta.tokens.total`（作品累计）；没有 meta 就是 0。 */
  spentTokens: number;
  error: string | null;
  onStop(): void;
  onNext(): void;
  onClose(): void;
}

function stateKey(phase: CreationTurnPhase): string {
  if (phase === 'submitting') return 'creation.run.stateSubmitting';
  if (phase === 'running') return 'creation.run.stateRunning';
  if (phase === 'stopping') return 'creation.run.stateStopping';
  if (phase === 'stopped') return 'creation.run.stateStopped';
  if (phase === 'done') return 'creation.run.stateDone';
  if (phase === 'failed') return 'creation.run.stateFailed';
  return 'creation.run.stateIdle';
}

export function CreationRun({
  title,
  kind,
  chapter,
  chaptersDone,
  chaptersTotal,
  phase,
  usage,
  spentTokens,
  error,
  onStop,
  onNext,
  onClose,
}: CreationRunProps) {
  const running = phase === 'submitting' || phase === 'running' || phase === 'stopping';
  const stopped = phase === 'stopped';
  const heading =
    kind === 'outline'
      ? t('creation.run.outlineHeading', { title })
      : t('creation.run.chapterHeading', { title, chapter: chapter ?? 0 });
  // 「本次已消耗 N tokens」用真实用量；拿不到就只说「已停止」，绝不写一个 0 当消耗。
  const spentLine = usage
    ? t('creation.run.stoppedSpent', { tokens: formatTokenCount(usage.total) })
    : t('creation.run.stoppedUnknown');

  return (
    <div className="cr-page" data-testid="creation-run">
      <header className="cr-head">
        <button type="button" className="cr-back" data-testid="creation-run-close" onClick={onClose}>
          ‹ {t('creation.run.back')}
        </button>
        <h2 className="cr-head-title">{t('creation.run.title')}</h2>
      </header>

      <div className="cr-scroll">
        <h3 className="cr-run-heading" data-testid="creation-run-heading">
          {heading}
        </h3>

        <p className="cr-run-progress">
          {t('creation.run.progress', {
            done: chaptersDone,
            total: chaptersTotal > 0 ? chaptersTotal : 0,
          })}
        </p>

        <p className="cr-run-state" data-testid="creation-run-state" data-phase={phase}>
          {t(stateKey(phase))}
        </p>

        <section className="cr-cost" data-testid="creation-run-usage">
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
          <span className="cr-cost-note">
            {spentTokens > 0
              ? t('creation.run.spentTotal', { tokens: formatTokenCount(spentTokens) })
              : t('creation.run.spentUnknown')}
          </span>
          <span className="cr-cost-note">{t('creation.run.noMoney')}</span>
        </section>

        {error ? (
          <p className="cr-error" role="alert" data-testid="creation-run-error">
            {error}
          </p>
        ) : null}

        {stopped ? (
          <p className="cr-stopped" role="status" data-testid="creation-stopped">
            {t('creation.run.stopped', { after: spentLine })}
          </p>
        ) : null}
      </div>

      <footer className="cr-foot cr-foot-row">
        <button
          type="button"
          className="cr-btn cr-btn-secondary"
          data-testid="creation-run-stop"
          disabled={!running}
          onClick={onStop}
        >
          {t('creation.run.stop')}
        </button>
        <button
          type="button"
          className="cr-btn cr-btn-primary"
          data-testid="creation-run-next"
          disabled={running}
          onClick={onNext}
        >
          {kind === 'outline' ? t('creation.run.startFirst') : t('creation.run.next')}
        </button>
      </footer>
    </div>
  );
}
