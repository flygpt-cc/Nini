/**
 * 播客 / 配音：`<audio controls>` + 卡片自己的进度 / ±15s / 倍速。
 *
 * 为什么要自己再画一条进度条：原生控制条在部分浏览器里宽度不可控、和卡片
 * 的排版对不上；但**原生控件保留**（`controls`）——键盘、系统媒体键、画中画
 * 全靠它。
 *
 * 硬规矩：**拖动只认 `Accept-Ranges: bytes`**（见 `lib/media.ts#canSeek`）。
 * 服务端不支持时 `<input type="range">` 是 `disabled` 的，下面写清「该服务不
 * 支持拖动」——绝不在不能 seek 的字节流上画一条假的可拖进度条。`unknown`
 * （还没探测完）同样不可拖。
 *
 * 失败分四种（404 / 无 Range / 解码 / 未知），一句一个原因，不合并成「失败了」。
 */

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import {
  SEEK_STEP_SECONDS,
  canSeek,
  clampSeek,
  classifyMediaError,
  formatClock,
  mediaErrorKey,
  nextSpeed,
  seekBy,
  type MediaArtifact,
  type MediaErrorKind,
  type MediaRangeSupport,
} from '../lib/media';
import { probeArtifact, type MediaOrigin } from '../lib/mediaRuntime';
import { useMediaSrc, usePinnedSrc } from '../lib/useMediaSrc';
import { MediaAuthHint } from './MediaAuthHint';

export interface MediaAudioState {
  phase: 'idle' | 'loading' | 'ready' | 'playing' | 'paused' | 'ended' | 'error';
  /** 容器报出的真实时长（秒）；0 = 还不知道。 */
  duration: number;
  /** 播放头（秒），永远夹在 `[0, duration]`。 */
  position: number;
  speed: number;
  error: MediaErrorKind | null;
}

export function initialAudioState(): MediaAudioState {
  return { phase: 'idle', duration: 0, position: 0, speed: 1, error: null };
}

export type AudioAction =
  | { type: 'load' }
  | { type: 'loaded'; duration: number }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'tick'; position: number }
  | { type: 'seek'; position: number }
  | { type: 'speed' }
  | { type: 'ended' }
  | { type: 'fail'; error: MediaErrorKind };

export function audioReducer(state: MediaAudioState, action: AudioAction): MediaAudioState {
  switch (action.type) {
    case 'load':
      return { ...state, phase: 'loading', error: null };
    case 'loaded': {
      const duration =
        Number.isFinite(action.duration) && action.duration > 0 ? action.duration : 0;
      // `durationchange` 也可能在播放中到达：那不能把 playing 拖回 ready（播放键
      // 会在真的播着的时候显示成 ▶）。
      const phase = state.phase === 'playing' ? 'playing' : 'ready';
      return { ...state, phase, duration, position: clampSeek(state.position, duration) };
    }
    case 'play': {
      if (state.phase === 'error') return state;
      // 播完再按播放 = 从头放，而不是停在结尾的死按钮。
      const position = state.phase === 'ended' ? 0 : clampSeek(state.position, state.duration);
      return { ...state, phase: 'playing', position };
    }
    case 'pause':
      return state.phase === 'playing' ? { ...state, phase: 'paused' } : state;
    case 'tick':
      return { ...state, position: clampSeek(action.position, state.duration) };
    case 'seek':
      return { ...state, position: clampSeek(action.position, state.duration) };
    case 'speed':
      return { ...state, speed: nextSpeed(state.speed) };
    case 'ended':
      return { ...state, phase: 'ended', position: clampSeek(state.duration, state.duration) };
    case 'fail':
      return { ...state, phase: 'error', error: action.error };
    default:
      return state;
  }
}

export interface MediaAudioViewProps {
  artifact: MediaArtifact;
  src: string;
  range: MediaRangeSupport;
  state: MediaAudioState;
  audioRef?: React.Ref<HTMLAudioElement>;
  onSeek?(position: number): void;
  onStep?(delta: number): void;
  onSpeed?(): void;
  onToggle?(): void;
  onLoaded?(duration: number): void;
  onTimeUpdate?(position: number): void;
  onEnded?(): void;
  onError?(): void;
}

export function MediaAudioView({
  artifact,
  src,
  range,
  state,
  audioRef,
  onSeek,
  onStep,
  onSpeed,
  onToggle,
  onLoaded,
  onTimeUpdate,
  onEnded,
  onError,
}: MediaAudioViewProps) {
  const seekable = canSeek({
    duration: state.duration,
    range,
    ready: state.phase !== 'idle' && state.phase !== 'loading' && state.phase !== 'error',
  });
  const progress = state.duration > 0 ? (state.position / state.duration) * 100 : 0;
  return (
    <figure className="media-artifact media-audio" data-media-kind="audio" data-audio-phase={state.phase}>
      <div className="media-audio-head">
        <span className="media-title" title={artifact.title}>
          {artifact.title}
        </span>
        <span className="media-clock">
          {formatClock(state.position)} /{' '}
          {state.duration > 0 ? formatClock(state.duration) : t('media.audio.noDuration')}
        </span>
      </div>
      <audio
        ref={audioRef}
        className="media-audio-element"
        controls
        preload="metadata"
        src={src}
        onLoadedMetadata={(event) => onLoaded?.(event.currentTarget.duration)}
        onDurationChange={(event) => onLoaded?.(event.currentTarget.duration)}
        onTimeUpdate={(event) => onTimeUpdate?.(event.currentTarget.currentTime)}
        onEnded={() => onEnded?.()}
        onError={() => onError?.()}
      />
      <input
        type="range"
        className="media-seek"
        data-media-seek={seekable ? 'enabled' : 'disabled'}
        aria-label={t('media.audio.seek')}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, Math.round(state.duration))}
        aria-valuenow={Math.round(state.position)}
        min={0}
        max={Math.max(0, state.duration)}
        step={0.1}
        value={state.position}
        disabled={!seekable}
        // 不能拖时进度仍然是真的（读进度），只是拖不动。
        style={{ ['--media-progress' as string]: `${Math.max(0, Math.min(100, progress))}%` }}
        onChange={(event) => {
          if (!seekable) return;
          onSeek?.(Number(event.currentTarget.value));
        }}
      />
      <div className="media-controls">
        <button
          type="button"
          className="btn media-control"
          data-seek-step={-SEEK_STEP_SECONDS}
          aria-label={t('media.audio.back')}
          disabled={!seekable}
          onClick={() => onStep?.(-SEEK_STEP_SECONDS)}
        >
          −{SEEK_STEP_SECONDS}
        </button>
        <button
          type="button"
          className="btn media-control media-play"
          data-play={state.phase}
          aria-label={t(state.phase === 'playing' ? 'media.audio.pause' : 'media.audio.play')}
          onClick={() => onToggle?.()}
        >
          {state.phase === 'playing' ? '❚❚' : '▶'}
        </button>
        <button
          type="button"
          className="btn media-control"
          data-seek-step={SEEK_STEP_SECONDS}
          aria-label={t('media.audio.forward')}
          disabled={!seekable}
          onClick={() => onStep?.(SEEK_STEP_SECONDS)}
        >
          +{SEEK_STEP_SECONDS}
        </button>
        <button
          type="button"
          className="btn media-control media-speed"
          data-speed={state.speed}
          aria-label={t('media.audio.speed', { rate: state.speed })}
          onClick={() => onSpeed?.()}
        >
          {state.speed}×
        </button>
      </div>
      {state.error ? (
        <p className="media-error" role="alert">
          {t(mediaErrorKey(state.error))}
        </p>
      ) : null}
      {!state.error && state.phase === 'loading' ? (
        <p className="media-hint">{t('media.audio.loading')}</p>
      ) : null}
      {!state.error && state.phase === 'ended' ? (
        <p className="media-hint">{t('media.audio.ended')}</p>
      ) : null}
      {!state.error && range === 'unknown' ? (
        <p className="media-hint" data-range="unknown">
          {t('media.audio.rangeUnknown')}
        </p>
      ) : null}
      {!state.error && range === 'unsupported' ? (
        <p className="media-hint" data-range="unsupported">
          {t('media.audio.rangeUnsupported')}
        </p>
      ) : null}
    </figure>
  );
}

export interface MediaAudioProps {
  artifact: MediaArtifact;
  origin: MediaOrigin;
}

/** 把 `<audio>` 元素接到状态机上：探测一次 Range，剩下全听 DOM 事件。 */
export function MediaAudio({ artifact, origin }: MediaAudioProps) {
  const { srcs, phase, refresh } = useMediaSrc(origin, artifact.path);
  // §41.8：URL 一旦挂上就钉住 —— 续签不换 URL，长播不会被「重新加载」打断。
  const { src, release } = usePinnedSrc(srcs[artifact.path] ?? null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [range, setRange] = useState<MediaRangeSupport>('unknown');
  const [state, dispatch] = useReducer(audioReducer, undefined, initialAudioState);
  const probed = useRef(false);
  const recoveries = useRef(0);
  /** 换 URL 之后要把播放头放回去（第几秒 / 原来在不在播）。 */
  const resume = useRef<{ at: number; play: boolean } | null>(null);

  useEffect(() => {
    dispatch({ type: 'load' });
  }, []);

  useEffect(() => {
    const element = audioRef.current;
    const target = resume.current;
    if (!element || !src || !target) return;
    resume.current = null;
    element.currentTime = target.at;
    if (target.play) void element.play().catch(() => undefined);
  }, [src]);

  const recover = useCallback(() => {
    const element = audioRef.current;
    const at = element?.currentTime ?? 0;
    const play = element ? !element.paused : false;
    resume.current = { at, play };
    release(); // 换成最新的 URL
    refresh(); // 若旧的已经死了，就再签一个
  }, [release, refresh]);

  useEffect(() => {
    if (probed.current || !src) return;
    probed.current = true;
    let live = true;
    void probeArtifact(origin, artifact.path, src).then((probe) => {
      if (!live) return;
      setRange(probe.range);
      if (probe.status === 404 || probe.status === 410) {
        dispatch({ type: 'fail', error: 'not_found' });
      }
    });
    return () => {
      live = false;
    };
  }, [origin, artifact.path, src]);

  const seekable = canSeek({
    duration: state.duration,
    range,
    ready: state.phase !== 'idle' && state.phase !== 'loading' && state.phase !== 'error',
  });

  const seek = useCallback(
    (position: number) => {
      const element = audioRef.current;
      if (!element || !seekable) return;
      const target = clampSeek(position, state.duration);
      element.currentTime = target;
      dispatch({ type: 'seek', position: target });
    },
    [seekable, state.duration],
  );

  if (!src) {
    return <MediaAuthHint phase={phase} onRetry={refresh} />;
  }

  return (
    <MediaAudioView
      artifact={artifact}
      src={src}
      range={range}
      state={state}
      audioRef={audioRef}
      onLoaded={(duration) => dispatch({ type: 'loaded', duration })}
      onTimeUpdate={(position) => dispatch({ type: 'tick', position })}
      onEnded={() => dispatch({ type: 'ended' })}
      onError={() => {
        const element = audioRef.current;
        // 第一次 `<audio>` error 先当作「URL 可能过期了」：换一个刚签的 URL 从
        // 当前秒数继续（§41.8 续期）。再来一次才是真的解码 / 读不到。
        if (recoveries.current === 0) {
          recoveries.current += 1;
          recover();
          return;
        }
        const code = element?.error?.code ?? 0;
        dispatch({
          type: 'fail',
          error: classifyMediaError({
            status: code === 4 ? 404 : 0,
            range,
            message: element?.error?.message ?? '',
          }),
        });
      }}
      onSeek={(position) => seek(position)}
      onStep={(delta) => seek(seekBy(state.position, delta, state.duration))}
      onSpeed={() => {
        const next = nextSpeed(state.speed);
        const element = audioRef.current;
        if (element) element.playbackRate = next;
        dispatch({ type: 'speed' });
      }}
      onToggle={() => {
        const element = audioRef.current;
        if (!element) return;
        if (!element.paused) {
          element.pause();
          dispatch({ type: 'pause' });
          return;
        }
        if (state.phase === 'ended') element.currentTime = 0;
        void element.play().catch(() => {
          dispatch({ type: 'fail', error: classifyMediaError({ message: 'play_rejected' }) });
        });
        dispatch({ type: 'play' });
      }}
    />
  );
}
