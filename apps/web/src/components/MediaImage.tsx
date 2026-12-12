/**
 * 一张图片（或一格分镜）：`<img>` + 自己那一份失败状态。
 *
 * 两条规矩：
 *
 *  - 字节来自 `files.raw`（`/api/files/raw?path=…&token=…`），永远不是本地文件
 *    路径，也不是内联的 base64；
 *  - 失败只收在这一格里：`phase === 'error'` 画「重试」，**不画坏图**、也不让
 *    整页白屏。重试按钮会把这一格交回调用方（分镜的单格重试就是它）。
 *
 * 视图是纯的（`phase` 由调用方给），所以 `media-render.test.mjs` 能把两种状态
 * 都 SSR 出来。
 */

import { t } from '../lib/i18n';
import type { PanelPhase } from '../lib/media';

export interface MediaImageProps {
  src: string;
  alt: string;
  phase: PanelPhase;
  onRetry?(): void;
  onLoad?(): void;
  onError?(): void;
  className?: string;
}

export function MediaImage({
  src,
  alt,
  phase,
  onRetry,
  onLoad,
  onError,
  className,
}: MediaImageProps) {
  if (phase === 'error') {
    return (
      <div className={className ? `${className} is-failed` : 'media-image-failed'} data-media-phase="error">
        <span className="media-image-failed-text">{t('media.image.failed')}</span>
        <button type="button" className="btn media-image-retry" onClick={onRetry}>
          {t('media.image.retry')}
        </button>
      </div>
    );
  }
  return (
    <img
      className={className ?? 'media-image'}
      src={src}
      alt={alt}
      // 长对话里几十张图：不在视口内就不下载，解码放到主线程之外。
      loading="lazy"
      decoding="async"
      data-media-phase={phase}
      onLoad={onLoad}
      onError={onError}
    />
  );
}
