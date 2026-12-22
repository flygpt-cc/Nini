/**
 * Commit detail window (T1366): its own floating window, opened from the git
 * history tab.
 *
 * 用户需求：「git 支持查看历史log 标明时间、作者、标题、改动内容」—— 历史列表
 * 只展示摘要，点某条提交后在独立浮窗看完整的改动文件列表与改动内容（与
 * `GitDiffWindow` 同一套可拖动 / 可缩放 / 记住位置的行为），不在浮窗里撑开。
 * T1367：「提交详情采用左右两两对比」—— 用 `splitDiff` 把 unified diff 渲染成
 * 旧 / 新两列 side-by-side（`GitDiffWindow` 仍保留单列 unified）。单元格复用
 * `.diff-line` 行级配色；关掉只清 commit，不影响 git 面板。
 */

import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import { splitDiff, type SplitDiffSide } from '../lib/diffSplit';
import { t } from '../lib/i18n';
import {
  clampGitBox,
  commitFileBadge,
  formatGitTime,
  loadGitBox,
  moveGitBox,
  resizeGitBox,
  saveGitBox,
  type GitBox,
} from '../lib/gitPanel';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

const COMMIT_BOX_KEY = 'nini.web.gitCommitBox';

function viewport(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1280, height: 800 };
  return { width: window.innerWidth, height: window.innerHeight };
}

/**
 * T1367: the commit window shows two columns side-by-side, so its default box is
 * wider than `defaultGitBox` (which stays 420px for the single-column git panel
 * and diff window). It still shrinks with the viewport and is clamped below.
 */
function defaultCommitBox(vp: { width: number; height: number }): GitBox {
  const width = Math.min(860, Math.max(420, vp.width - 48));
  const height = Math.min(640, Math.max(260, Math.round(vp.height * 0.7)));
  return {
    x: Math.max(12, vp.width - width - 24),
    y: Math.max(12, vp.height - height - 100),
    width,
    height,
  };
}

/** One side of a change row: line-number gutter + cell reusing `.diff-line`. */
function SplitCell({ side, sideName }: { side: SplitDiffSide; sideName: 'left' | 'right' }) {
  return (
    <div
      className={`git-split-cell diff-line is-${side.kind}`}
      data-testid="git-split-cell"
      data-side={sideName}
      data-kind={side.kind}
      data-line={side.line ?? ''}
    >
      <span className="git-split-num" aria-hidden="true">
        {side.line ?? ''}
      </span>
      <span className="git-split-text">{side.text || ' '}</span>
    </div>
  );
}

export function GitCommitWindow() {
  useLang();
  const commit = useStore((state) => state.gitCommit);
  const loading = useStore((state) => state.gitCommitLoading);
  const error = useStore((state) => state.gitCommitError);
  const clear = useStore((state) => state.clearGitCommit);
  const [box, setBox] = useState<GitBox>(() => {
    const saved =
      typeof window === 'undefined' ? null : loadGitBox(window.localStorage, COMMIT_BOX_KEY);
    return clampGitBox(saved ?? defaultCommitBox(viewport()), viewport());
  });
  const dragRef = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const resizeRef = useRef<{ pointer: number; x: number; y: number } | null>(null);

  useEffect(() => {
    if ((!commit && !loading && !error) || typeof window === 'undefined') return;
    // Keep a remembered commit window on screen after a layout change.
    setBox((current) => clampGitBox(current, viewport()));
  }, [commit, loading, error]);

  if (!commit && !loading && !error) return null;

  const rows = commit ? splitDiff(commit.diff) : [];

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
        saveGitBox(window.localStorage, current, COMMIT_BOX_KEY);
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
        saveGitBox(window.localStorage, current, COMMIT_BOX_KEY);
        return current;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  return (
    <section
      className="git-panel git-diff-window git-commit-window"
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
      data-testid="git-commit-window"
      aria-label={t('git.commit.title')}
    >
      <header className="git-head" onPointerDown={beginDrag}>
        <span className="git-head-title">
          {commit ? `${t('git.commit.title')} ${commit.shortSha}` : t('git.commit.title')}
        </span>
        <button
          type="button"
          className="icon-btn git-close"
          onClick={clear}
          aria-label={t('action.close')}
          data-testid="git-commit-close"
        >
          ×
        </button>
      </header>
      {loading && !commit ? (
        <p className="git-muted git-commit-message" data-testid="git-commit-loading">
          {t('git.commit.loading')}
        </p>
      ) : error && !commit ? (
        <p className="git-error git-commit-message" data-testid="git-commit-error">
          {t('git.commit.error', { message: error })}
        </p>
      ) : commit ? (
        <div className="git-commit-body" data-testid="git-commit-body">
          <div className="git-commit-subject">{commit.subject}</div>
          <div className="git-commit-meta">
            <span>
              {t('git.history.author')}: {commit.author}
              {commit.authorEmail ? ` <${commit.authorEmail}>` : ''}
            </span>
            <span>{t('git.history.time')}: {formatGitTime(commit.date)}</span>
            <code className="git-commit-sha">{commit.sha}</code>
          </div>
          <div className="git-commit-stats">
            {t('git.history.filesCount', { n: commit.fileCount })} ·{' '}
            <span className="git-log-add">+{commit.additions}</span>{' '}
            <span className="git-log-del">-{commit.deletions}</span>
          </div>
          <h4>{t('git.commit.files')}</h4>
          {commit.files.length === 0 ? (
            <p className="git-muted small">{t('git.commit.noFiles')}</p>
          ) : (
            <ul className="git-commit-files" data-testid="git-commit-files">
              {commit.files.map((file) => (
                <li className="git-commit-file" key={`${file.oldPath ?? ''}:${file.path}`}>
                  <span className="git-badge">{commitFileBadge(file)}</span>
                  <span
                    className="git-commit-file-path"
                    title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                  >
                    {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                  </span>
                  <span className="git-commit-file-stat">
                    {file.additions === null || file.deletions === null
                      ? t('git.commit.binary')
                      : `+${file.additions} -${file.deletions}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <h4>{t('git.commit.diff')}</h4>
          {commit.truncated && (
            <p className="git-muted small" data-testid="git-commit-truncated">
              {t('git.commit.truncated')}
            </p>
          )}
          {rows.length > 0 ? (
            <div
              className="git-diff-body diff-lines git-split-diff"
              data-testid="git-commit-diff-lines"
              data-layout="side-by-side"
            >
              <div className="git-split-head" data-testid="git-split-head">
                <span className="git-split-side-label">{t('git.commit.old')}</span>
                <span className="git-split-side-label">{t('git.commit.new')}</span>
              </div>
              {rows.map((row, index) =>
                row.kind === 'change' ? (
                  <div
                    key={index}
                    className="git-split-row"
                    data-testid="git-split-row"
                    data-kind="change"
                  >
                    <SplitCell side={row.left} sideName="left" />
                    <SplitCell side={row.right} sideName="right" />
                  </div>
                ) : (
                  <div
                    key={index}
                    className={`git-split-row is-full diff-line is-${row.kind}`}
                    data-testid="git-split-row"
                    data-kind={row.kind}
                    data-side="full"
                  >
                    <span className="git-split-full">{row.text || ' '}</span>
                  </div>
                ),
              )}
            </div>
          ) : (
            <p className="git-muted small" data-testid="git-commit-diff-empty">
              {t('git.commit.diffEmpty')}
            </p>
          )}
        </div>
      ) : null}
      <div
        className="git-resize"
        onPointerDown={beginResize}
        role="separator"
        aria-label={t('git.action.resize')}
      />
    </section>
  );
}
