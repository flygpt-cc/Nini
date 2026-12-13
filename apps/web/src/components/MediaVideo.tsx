/**
 * 视频：`<video controls playsinline preload="metadata">` + 有封面才给 poster。
 *
 * 三条规矩：
 *
 *  - **绝不自动播放**：带声音的视频不会自己响（没有 `autoplay`，也没有用
 *    `muted` 去绕开浏览器的自动播放限制）；点一下才放。
 *  - `preload="metadata"`：只取容器头（时长 / 尺寸），不把整段视频拉下来；
 *    真正的拖动依赖 Range（见 `lib/media.ts#rangeSupportedFrom`）。
 *  - `playsinline`：iOS Safari 里在页面内播，而不是一上来就全屏。
 *
 * 全屏：原生控件本身就有全屏键（Safari / Chrome 都有），卡片再给一个显式按钮：
 * 标准 `requestFullscreen()` 优先，iOS Safari 只有 `webkitEnterFullscreen()`。
 * 两个都没有时按钮不拦路 —— 原生控件仍可全屏。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import { mediaErrorKey, type MediaArtifact } from '../lib/media';
import type { MediaOrigin } from '../lib/mediaRuntime';
import { useMediaSrc, usePinnedSrc } from '../lib/useMediaSrc';
import { MediaAuthHint } from './MediaAuthHint';

export interface MediaVideoViewProps {
  artifact: MediaArtifact;
  src: string;
  /** 封面 URL（有封面时才传）。 */
  poster?: string | null;
  videoRef?: React.Ref<HTMLVideoElement>;
  onFullscreen?(): void;
  onError?(): void;
  /** 一处可读的失败原因（`mediaErrorKey` 的结果）；`null` 时不出这一行。 */
  error?: string | null;
}

export function MediaVideoView({
  artifact,
  src,
  poster,
  videoRef,
  onFullscreen,
  onError,
  error,
}: MediaVideoViewProps) {
  return (
    <figure className="media-artifact media-video" data-media-kind="video">
      <video
        ref={videoRef}
        className="media-video-element"
        controls
        playsInline
        preload="metadata"
        src={src}
        poster={poster ?? undefined}
        onError={onError}
      />
      <figcaption className="media-video-foot">
        <span className="media-title" title={artifact.title}>
          {artifact.title}
        </span>
        <button
          type="button"
          className="btn media-control"
          data-fullscreen="1"
          aria-label={t('media.video.fullscreen')}
          onClick={onFullscreen}
        >
          {t('media.video.fullscreen')}
        </button>
      </figcaption>
      {error ? (
        <p className="media-error" role="alert">
          {error}
        </p>
      ) : null}
    </figure>
  );
}

export interface MediaVideoProps {
  artifact: MediaArtifact;
  origin: MediaOrigin;
}

export function MediaVideo({ artifact, origin }: MediaVideoProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { srcs, phase, refresh } = useMediaSrc(origin, artifact.path);
  const posterAnchor = artifact.poster ?? '';
  const { srcs: posterSrcs } = useMediaSrc(origin, posterAnchor);
  // 视频同理：URL 钉住，续签不打断正在播的那一段（§41.8）。
  const { src, release } = usePinnedSrc(srcs[artifact.path] ?? null);
  const poster = posterAnchor ? (posterSrcs[posterAnchor] ?? null) : null;
  const recoveries = useRef(0);
  const resume = useRef<{ at: number; play: boolean } | null>(null);

  useEffect(() => {
    const element = videoRef.current;
    const target = resume.current;
    if (!element || !src || !target) return;
    resume.current = null;
    element.currentTime = target.at;
    if (target.play) void element.play().catch(() => undefined);
  }, [src]);

  const recover = useCallback(() => {
    const element = videoRef.current;
    const at = element?.currentTime ?? 0;
    const play = element ? !element.paused : false;
    resume.current = { at, play };
    release();
    refresh();
  }, [release, refresh]);

  if (!src) {
    return <MediaAuthHint phase={phase} onRetry={refresh} />;
  }

  return (
    <MediaVideoView
      artifact={artifact}
      src={src}
      poster={poster}
      videoRef={videoRef}
      error={error}
      onError={() => {
        // 同 `<audio>`：第一次 error 当作 URL 可能过期，换一条新 URL 从当前秒数继续。
        if (recoveries.current === 0) {
          recoveries.current += 1;
          recover();
          return;
        }
        // `MediaError.code`: 3 = DECODE, 4 = SRC_NOT_SUPPORTED → 都读作「不能解码」；
        // 其余（网络 / 中止）只给一句「播放失败」，不编造原因。
        const code = videoRef.current?.error?.code ?? 0;
        setError(mediaErrorKey(code === 3 || code === 4 ? 'decode' : 'unknown'));
      }}
      onFullscreen={() => {
        const element = videoRef.current as
          | (HTMLVideoElement & { webkitEnterFullscreen?: () => void })
          | null;
        if (!element) return;
        if (typeof element.requestFullscreen === 'function') {
          void element.requestFullscreen().catch(() => {
            /* 用户手势之外被拒绝：原生控件里的全屏键仍然可用 */
          });
          return;
        }
        if (typeof element.webkitEnterFullscreen === 'function') element.webkitEnterFullscreen();
      }}
    />
  );
}
