/**
 * 「媒体字节还没准备好」的两句话。
 *
 * §41.8 的媒体令牌是**打开前**签的，所以第一帧一定可能没有 URL：
 *
 *   pending     正在签 → 一句「正在准备媒体…」，**不是**坏图、不是转圈盖住整页；
 *   reauthorize 签不出来（令牌/登录过期） → 「此文件需要重新授权」+ 一个重试按钮。
 *
 * 这一层不读 store、不签令牌：只把 `useMediaSrcs` 的 phase 画成人话，所以
 * `media-render.test.mjs` 能 SSR 两种状态。
 */

import { t } from '../lib/i18n';
import type { MediaAuthPhase } from '../lib/mediaToken';

export interface MediaAuthHintProps {
  phase: MediaAuthPhase;
  onRetry?(): void;
  className?: string;
}

export function MediaAuthHint({ phase, onRetry, className }: MediaAuthHintProps) {
  if (phase !== 'reauthorize') {
    return (
      <p className={className ?? 'media-hint'} data-media-auth="pending">
        {t('media.auth.pending')}
      </p>
    );
  }
  return (
    <div className={className ?? 'media-hint'} data-media-auth="reauthorize" role="group">
      <span className="media-auth-text">{t('media.auth.reauthorize')}</span>
      <button type="button" className="btn" onClick={onRetry}>
        {t('media.auth.retry')}
      </button>
    </div>
  );
}
