/**
 * The diff preview: its own floating window, opened from the git action menu.
 *
 * 用户要求（2026-12-09）：「弹窗点击后操作应该是悬浮操作入口，不用在弹窗中展开」
 * —— 所以 diff 不在 git 面板里撑开，而是单独一层浮窗：可拖动、可关闭，位置与
 * 大小记在 localStorage；关闭只清掉 diff，不影响 git 面板本身。
 */

import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import { classifyDiff } from '../lib/diffLines';
import { t } from '../lib/i18n';
import { clampGitBox, defaultGitBox, loadGitBox, moveGitBox, resizeGitBox, saveGitBox, type GitBox } from '../lib/gitPanel';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

const DIFF_BOX_KEY = 'nini.web.gitDiffBox';

function viewport(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1280, height: 800 };
  return { width: window.innerWidth, height: window.innerHeight };
}

export function GitDiffWindow() {
  useLang();
  const diff = useStore((state) => state.gitDiff);
  const clear = useStore((state) => state.clearGitDiff);
  const [box, setBox] = useState<GitBox>(() => {
    const saved = typeof window === 'undefined' ? null : loadGitBox(window.localStorage, DIFF_BOX_KEY);
    return clampGitBox(saved ?? defaultGitBox(viewport()), viewport());
  });
  const dragRef = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const resizeRef = useRef<{ pointer: number; x: number; y: number } | null>(null);

  useEffect(() => {
    if (!diff || typeof window === 'undefined') return;
    // Keep a remembered diff window on screen after a layout change.
    setBox((current) => clampGitBox(current, viewport()));
  }, [diff]);

  if (!diff) return null;

  const lines = classifyDiff(diff.diff);

  const beginDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('button')) return;
    event.preventDefault();
    dragRef.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
    const move = (moveEvent: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.pointer !== moveEvent.pointerId) return;
      const dx = moveEvent.clientX - drag.x;
      const dy = moveEvent.clientY - drag.y;
      dragRef.current = { pointer: moveEvent.pointerId, x: moveEvent.clientX, y: moveEvent.clientY };
      setBox((current) => clampGitBox(moveGitBox(current, dx, dy), viewport()));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (!dragRef.current) return;
      dragRef.current = null;
      setBox((current) => {
        saveGitBox(window.localStorage, current, DIFF_BOX_KEY);
        return current;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    resizeRef.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
    const move = (moveEvent: PointerEvent) => {
      const grab = resizeRef.current;
      if (!grab || grab.pointer !== moveEvent.pointerId) return;
      const dx = moveEvent.clientX - grab.x;
      const dy = moveEvent.clientY - grab.y;
      resizeRef.current = { pointer: moveEvent.pointerId, x: moveEvent.clientX, y: moveEvent.clientY };
      setBox((current) => clampGitBox(resizeGitBox(current, dx, dy), viewport()));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (!resizeRef.current) return;
      resizeRef.current = null;
      setBox((current) => {
        saveGitBox(window.localStorage, current, DIFF_BOX_KEY);
        return current;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  return (
    <section
      className="git-panel git-diff-window"
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
      data-testid="git-diff-window"
      aria-label={t('git.diff.title')}
    >
      <header className="git-head" onPointerDown={beginDrag}>
        <span className="git-head-title">± {diff.path}</span>
        {diff.staged && <span className="git-badge is-staged">{t('git.diff.staged')}</span>}
        {diff.untracked && <span className="git-badge is-untracked">{t('git.diff.untracked')}</span>}
        <button
          type="button"
          className="icon-btn git-close"
          onClick={clear}
          aria-label={t('action.close')}
          data-testid="git-diff-close"
        >
          ×
        </button>
      </header>
      {lines.length > 0 ? (
        // 按行渲染：每行一个 `div.diff-line`，整行底色由 CSS 铺满。外层保留
        // `git-diff-body` 以复用现有滚动 / 背景 / 拖拽尺寸逻辑。
        <div className="git-diff-body diff-lines" data-testid="git-diff-lines">
          {lines.map((line, index) => (
            <div key={index} className={`diff-line is-${line.kind}`}>
              {line.text || ' '}
            </div>
          ))}
        </div>
      ) : (
        <p className="git-diff-empty muted small">{t('git.diff.empty')}</p>
      )}
      <div className="git-resize" onPointerDown={beginResize} role="separator" aria-label={t('git.action.resize')} />
    </section>
  );
}
