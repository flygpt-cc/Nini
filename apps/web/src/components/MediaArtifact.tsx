/**
 * 一条产物 → 对应的渲染器，或者一句诚实的降级。
 *
 * 能力位的门只在这里：`previewBlockReason` 决定能不能挂播放器。没有 `files.raw`
 * （老 daemon）时卡片只列 文件名 + 大小 + 原因 —— 不挂 `<img>`、不挂播放器、
 * 不转圈；有位置但没有字节通道（中继 / 演示限制）说的是另一句原因，两者不混。
 *
 * 视图只吃 props（`caps` / `origin`），读 store 的那一层在
 * `MediaArtifactPart.tsx`，所以这里能被 SSR 测试直接渲染。
 */

import { useReducer } from 'react';

import { t } from '../lib/i18n';
import {
  formatFileSize,
  initialPanels,
  mediaAlt,
  panelsReducer,
  previewBlockCopyKey,
  previewBlockReason,
  type MediaArtifact as MediaArtifactValue,
  type MediaCapabilities,
} from '../lib/media';
import type { MediaOrigin } from '../lib/mediaRuntime';
import { useMediaSrc } from '../lib/useMediaSrc';
import { MediaAudio } from './MediaAudio';
import { MediaAuthHint } from './MediaAuthHint';
import { MediaImage } from './MediaImage';
import { MediaStoryboard } from './MediaStoryboard';
import { MediaVideo } from './MediaVideo';

export interface MediaArtifactProps {
  artifact: MediaArtifactValue;
  caps: MediaCapabilities;
  origin: MediaOrigin | null;
}

/** 一张单独的图（封面 / 单格）：自己一格 reducer，失败了只重试这一张。 */
function MediaSingleImage({
  artifact,
  origin,
}: {
  artifact: MediaArtifactValue;
  origin: MediaOrigin;
}) {
  const [state, dispatch] = useReducer(panelsReducer, 1, initialPanels);
  const { srcs, phase, refresh } = useMediaSrc(origin, artifact.path);
  const src = srcs[artifact.path] ?? null;
  if (!src) return <MediaAuthHint phase={phase} onRetry={refresh} />;
  return (
    <figure className="media-artifact" data-media-kind={artifact.kind}>
      <MediaImage
        src={src}
        alt={mediaAlt(artifact)}
        phase={state[0]?.phase ?? 'idle'}
        onLoad={() => dispatch({ type: 'loaded', index: 0 })}
        onError={() => dispatch({ type: 'failed', index: 0 })}
        onRetry={() => dispatch({ type: 'retry', index: 0 })}
      />
      <figcaption className="media-title">{artifact.title}</figcaption>
    </figure>
  );
}

export function MediaArtifact({ artifact, caps, origin }: MediaArtifactProps) {
  const reason = previewBlockReason(caps, artifact, origin !== null);
  if (reason) {
    return (
      <div className="media-blocked" data-media-blocked={reason} role="group">
        <span className="media-blocked-title">{t(previewBlockCopyKey(reason))}</span>
        <span className="media-blocked-meta">
          {artifact.title} · {formatFileSize(artifact.size)}
        </span>
        <span className="media-blocked-body">
          {reason === 'service' ? t('media.preview.serviceHint') : null}
          {reason === 'no_route' ? t('media.preview.noRoute') : null}
        </span>
      </div>
    );
  }
  if (!origin) return null;
  if (artifact.kind === 'audio') return <MediaAudio artifact={artifact} origin={origin} />;
  if (artifact.kind === 'video') return <MediaVideo artifact={artifact} origin={origin} />;
  if (artifact.kind === 'storyboard' && artifact.panels && artifact.panels.length > 0) {
    return <MediaStoryboard artifact={{ ...artifact, panels: artifact.panels }} origin={origin} />;
  }
  return <MediaSingleImage artifact={artifact} origin={origin} />;
}
