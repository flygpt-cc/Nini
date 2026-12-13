/**
 * 分镜：竖排、逐格懒加载、单格失败只影响那一格。
 *
 * 两个承诺，都由 `lib/media.ts#panelsReducer / panelLoadPlan` 决定：
 *
 *  1. **懒**：只有进入视口（含上下各一格的预取）的格才去要字节，
 *     `IntersectionObserver` 是唯一触发器；`<img loading="lazy">` 是第二道保险。
 *  2. **隔离**：每格各有自己的 phase。第 2 格 404 只让第 2 格显示「重试」，
 *     其余格与整段对话的像素都不受影响；重试是显式的，坏 URL 不会自己转圈。
 *
 * 视口不可用（老浏览器 / 测试环境没有 IntersectionObserver）时**全部加载**：
 * 少一次懒加载，总比整块分镜一片空白好。
 */

import { useEffect, useMemo, useReducer, useRef } from 'react';

import { t } from '../lib/i18n';
import {
  initialPanels,
  panelAlt,
  panelLoadPlan,
  panelsReducer,
  type MediaArtifact,
  type MediaPanel,
  type PanelsState,
} from '../lib/media';
import type { MediaOrigin } from '../lib/mediaRuntime';
import { useMediaSrcs } from '../lib/useMediaSrc';
import { MediaAuthHint } from './MediaAuthHint';
import { MediaImage } from './MediaImage';

export interface MediaStoryboardViewProps {
  artifact: MediaArtifact & { panels: MediaPanel[] };
  origin: MediaOrigin | null;
  /** 已签好的每格 URL（`useMediaSrcs` 算的）；`null` 的格画占位。 */
  srcs?: Record<string, string | null>;
  /** 全都没有 URL 时的一句话（`pending` / `reauthorize`）。 */
  authPhase?: 'pending' | 'ready' | 'reauthorize';
  onReauthorize?(): void;
  state: PanelsState;
  onRetry(index: number): void;
  onLoad?(index: number): void;
  onFail?(index: number): void;
  /** 每一格的 `<li>` 交给观察器用（视图本身不碰 DOM API）。 */
  cellRef?(index: number, element: HTMLLIElement | null): void;
}

export function MediaStoryboardView({
  artifact,
  srcs,
  authPhase = 'pending',
  onReauthorize,
  state,
  onRetry,
  onLoad,
  onFail,
  cellRef,
}: MediaStoryboardViewProps) {
  const panels = artifact.panels;
  const ready = panels.some((panel) => Boolean(srcs?.[panel.path]));
  return (
    <figure className="media-artifact media-storyboard-frame" data-media-kind="storyboard">
      <figcaption className="media-storyboard-head">
        <span className="media-title">{artifact.title || t('media.storyboard.title')}</span>
        <span className="media-count">{panels.length}</span>
      </figcaption>
      {/* 一格的 URL 都还没签出来时，只写一句人话（准备中 / 需要重新授权）。 */}
      {!ready && authPhase !== 'ready' ? (
        <MediaAuthHint phase={authPhase} onRetry={onReauthorize} />
      ) : null}
      <ol className="media-storyboard" data-storyboard="1">
        {panels.map((panel, index) => {
          const view = state[index] ?? { phase: 'idle' as const, attempts: 0 };
          const src = srcs?.[panel.path] ?? null;
          return (
            <li
              key={panel.id}
              className="media-panel"
              data-panel-phase={view.phase}
              data-panel-index={index}
              ref={(element) => cellRef?.(index, element)}
            >
              <div className="media-panel-caption">
                <span className="media-panel-index">{t('media.panel.altPlain', { index: index + 1 })}</span>
                {panel.caption ? <span className="media-panel-line">{panel.caption}</span> : null}
              </div>
              {view.phase === 'idle' || !src ? (
                <div className="media-panel-placeholder" aria-hidden="true" />
              ) : (
                <MediaImage
                  src={src}
                  alt={panelAlt(panel, index)}
                  phase={view.phase}
                  className="media-image media-panel-image"
                  onLoad={() => onLoad?.(index)}
                  onError={() => onFail?.(index)}
                  onRetry={() => onRetry(index)}
                />
              )}
            </li>
          );
        })}
      </ol>
    </figure>
  );
}

export interface MediaStoryboardProps {
  artifact: MediaArtifact & { panels: MediaPanel[] };
  origin: MediaOrigin;
}

export function MediaStoryboard({ artifact, origin }: MediaStoryboardProps) {
  const panels = artifact.panels;
  const [state, dispatch] = useReducer(panelsReducer, panels.length, initialPanels);
  const stateRef = useRef<PanelsState>(state);
  stateRef.current = state;
  const cells = useRef(new Map<number, HTMLLIElement>());
  const panelPaths = useMemo(() => panels.map((panel) => panel.path), [panels]);
  // §41.8：每格的 URL 由同一张授权表给出（同一目录只签一次）。
  const { srcs, phase, refresh } = useMediaSrcs(origin, panelPaths);

  // 产物描述可能后到：长度一变就把状态数组对齐（否则新格子永远停在 idle）。
  useEffect(() => {
    dispatch({ type: 'sync', count: panels.length });
  }, [panels.length]);

  useEffect(() => {
    if (typeof IntersectionObserver !== 'function') {
      // 没有观察器就退回「全部加载」——宁可多下一张图，也不留一片空白。
      for (let index = 0; index < panels.length; index += 1) {
        dispatch({ type: 'load', index });
      }
      return;
    }
    const elementIndex = new Map<Element, number>();
    for (const [index, element] of cells.current) elementIndex.set(element, index);
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .map((entry) => elementIndex.get(entry.target))
          .filter((index): index is number => typeof index === 'number');
        if (visible.length === 0) return;
        // 只请求窗口内还没加载的格；错的那一格要等用户点重试。
        for (const index of panelLoadPlan(stateRef.current, visible)) {
          dispatch({ type: 'load', index });
        }
      },
      // 提前一屏开始取，滚到那一格时图已经在了。
      { rootMargin: '320px 0px', threshold: 0.01 },
    );
    for (const element of elementIndex.keys()) observer.observe(element);
    return () => observer.disconnect();
  }, [panels.length]);

  return (
    <MediaStoryboardView
      artifact={artifact}
      origin={origin}
      srcs={srcs}
      authPhase={phase}
      onReauthorize={refresh}
      state={state}
      cellRef={(index, element) => {
        if (element) {
          cells.current.set(index, element);
          return;
        }
        cells.current.delete(index);
      }}
      onLoad={(index) => dispatch({ type: 'loaded', index })}
      onFail={(index) => dispatch({ type: 'failed', index })}
      onRetry={(index) => dispatch({ type: 'retry', index })}
    />
  );
}
