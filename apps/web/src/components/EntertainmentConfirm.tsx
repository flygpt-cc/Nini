/**
 * 成本确认（T772）—— 开跑前的硬门，和 App 同一口径（§7.1）。
 *
 * 只显示「预计调用次数 × 每次字数 → token 区间」和「本局调用上限」；**没有任何
 * 金额**：daemon 的 `GET /api/models` 不带价格字段，任何 ¥ 都是编的。模型缺失时
 * 直接说明这一局改用包内固定台词，而不是假装有 AI。
 */

import type { GamePack } from '@nini/game-runtime';

import { formatTokens, planCost, PRICE_NOTE_KEY } from '../lib/entertainment/shared';
import { t } from '../lib/i18n';

export interface EntertainmentConfirmProps {
  pack: GamePack;
  mode: 'nini' | 'local';
  onCancel(): void;
  onStart(): void;
}

export function EntertainmentConfirm({ pack, mode, onCancel, onStart }: EntertainmentConfirmProps) {
  const plan = planCost(pack);
  return (
    <div className="ent-page" data-testid="entertainment-confirm">
      <div className="ent-scroll">
        <div className="ent-sheet">
          <h2 className="ent-sheet-title">{t('entertainment.confirm.title', { title: pack.title })}</h2>
          <p className="ent-sheet-line">
            {t('entertainment.confirm.calls', { calls: plan.calls, chars: plan.charsPerCall })}
          </p>
          <p className="ent-sheet-line">
            {t('entertainment.confirm.tokens', {
              input: formatTokens(plan.inTokens),
              output: formatTokens(plan.outTokens),
            })}
          </p>
          <p className="ent-sheet-line">{t('entertainment.confirm.cap', { cap: plan.callsCap })}</p>
          <p className="ent-sheet-note">
            {plan.needsModel ? t(PRICE_NOTE_KEY) : t('entertainment.confirm.offline')}
          </p>
          {mode === 'local' && plan.needsModel ? (
            <p className="ent-sheet-note" data-testid="entertainment-confirm-local">
              {t('entertainment.run.local')}
            </p>
          ) : null}
          <div className="ent-sheet-actions">
            <button
              type="button"
              className="ent-btn ent-btn-secondary"
              data-testid="entertainment-cancel"
              onClick={onCancel}
            >
              {t('entertainment.confirm.cancel')}
            </button>
            <button
              type="button"
              className="ent-btn ent-btn-primary"
              data-testid="entertainment-start"
              onClick={onStart}
            >
              {t('entertainment.confirm.start')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
