/**
 * 作品里的一个媒体位（封面 / 分镜表 / 音频）。
 *
 * 三条规矩，全部来自 §41.5 与 `lib/media.ts`，这一层不发明新的降级：
 *
 *   1. 能预览 → `<img src>`，字节只走 `GET /api/files/raw?path=…&token=…`
 *      （`mediaUrl()` 拼，路径不安全就根本拼不出来；凭证是短命的 `mt=`，不是 bearer）；
 *   2. `files.raw` 缺席（老 daemon） → **文件名 + 大小 + 「此服务不支持预览」**，
 *      不画坏图、不反复重试、不报错；
 *   3. 中继连接没有字节通道（`origin === null`）→ 同上，理由换成「这个连接没有字节通道」。
 *
 * 组件是纯的（`src` 由调用方算好），所以 `creation.test.mjs` 能把「能预览」与
 * 「不能预览」两种状态都 SSR 出来对文案。
 */

import { t } from '../lib/i18n';
import {
  formatFileSize,
  mediaAlt,
  previewBlockCopyKey,
  previewBlockReason,
  safeMediaPath,
  type MediaArtifact,
  type MediaCapabilities,
} from '../lib/media';
import { MediaAuthHint } from './MediaAuthHint';

export interface CreationMediaProps {
  /** 与消息里同一个产物形状，字段少一点也行（kind/path/size 必填）。 */
  artifact: Pick<MediaArtifact, 'kind' | 'path' | 'size'> & Partial<Pick<MediaArtifact, 'title' | 'alt'>>;
  /** `/api/info.capabilities` 换算出来的两位（`mediaCaps()`）。 */
  caps: MediaCapabilities;
  /** 已算好的字节地址（`useMediaSrcs(origin, paths)`）；`null` = 还没有可用令牌。 */
  src: string | null;
  /** 字节通道存不存在（中继没有）。 */
  hasRoute?: boolean;
  /** 签不出媒体令牌时的重试（§41.8「此文件需要重新授权」）。 */
  onReauthorize?(): void;
  /** 令牌的状态（`useMediaSrcs` 的 phase）；缺省按 `pending` 说「准备中」。 */
  authPhase?: 'pending' | 'ready' | 'reauthorize';
}

export function CreationMedia({
  artifact,
  caps,
  src,
  hasRoute = true,
  onReauthorize,
  authPhase = 'pending',
}: CreationMediaProps) {
  const safe = safeMediaPath(artifact.path);
  const blocked = previewBlockReason(caps, artifact, hasRoute && src !== null);
  const fileName = safe ? (safe.split('/').pop() ?? safe) : artifact.path;

  if (blocked !== null) {
    // 降级：只写「文件是什么」，不写「打不开」三次。
    return (
      <div className="cr-media-fallback" data-testid="creation-media-fallback">
        <span className="cr-media-name" title={artifact.path}>
          {fileName}
        </span>
        {/* 尺寸未知（`meta.cover` 只有路径，没有字节数）时不写 `0 B`：那是假数字。 */}
        {artifact.size > 0 ? (
          <span className="cr-media-size">{formatFileSize(artifact.size)}</span>
        ) : null}
        {/* 能力位在、只是令牌还没签出来：说「准备中 / 需要重新授权」，不是「不支持预览」。 */}
        {caps.canPreview && hasRoute ? (
          <MediaAuthHint
            phase={authPhase}
            onRetry={onReauthorize}
            className="cr-media-reason"
          />
        ) : (
          <span className="cr-media-reason">{t(previewBlockCopyKey(blocked))}</span>
        )}
      </div>
    );
  }

  return (
    <div className="cr-media" data-testid="creation-media">
      <img
        className="cr-media-img"
        src={src ?? ''}
        alt={mediaAlt({
          kind: artifact.kind,
          title: artifact.title ?? fileName,
          alt: artifact.alt ?? '',
        })}
        loading="lazy"
        decoding="async"
      />
      <span className="cr-media-caption">
        {artifact.size > 0 ? `${fileName} · ${formatFileSize(artifact.size)}` : fileName}
      </span>
    </div>
  );
}
