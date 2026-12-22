/**
 * Commit detail window (T1366): its own floating window, opened from the git
 * history tab.
 *
 * 用户需求：「git 支持查看历史log 标明时间、作者、标题、改动内容」—— 历史列表
 * 只展示摘要，点某条提交后在独立浮窗看完整的改动文件列表与 unified diff（与
 * `GitDiffWindow` 同一套可拖动 / 可缩放 / 记住位置的行为），不在浮窗里撑开。
 * 复用 `classifyDiff` 与 `.diff-line` 行级配色；关掉只清 commit，不影响 git 面板。
 */

import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import { classifyDiff } from '../lib/diffLines';
import { t } from '../lib/i18n';
import {
  clampGitBox,
  commitFileBadge,
  defaultGitBox,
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

export function GitCommitWindow() {
  useLang();
  const commit = useStore((state) => state.gitCommit);
  const loading = useStore((state) => state.gitCommitLoading);
  const error = useStore((state) => state.gitCommitError);
  const clear = useStore((state) => state.clearGitCommit);
  const [box, setBox] = useState<GitBox>(() => {
    const saved =
      typeof window === 'undefined' ? null : loadGitBox(window.localStorage, COMMIT_BOX_KEY);
    return clampGitBox(saved ?? defaultGitBox(viewport()), viewport());
  });
  const dragRef = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const resizeRef = useRef<{ pointer: number; x: number; y: number } | null>(null);

  useEffect(() => {
    if ((!commit && !loading && !error) || typeof window === 'undefined') return;
    // Keep a remembered commit window on screen after a layout change.
    setBox((current) => clampGitBox(current, viewport()));
  }, [commit, loading, error]);

  if (!commit && !loading && !error) return null;

  const lines = commit ? classifyDiff(commit.diff) : [];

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
          {lines.length > 0 ? (
            <div className="git-diff-body diff-lines" data-testid="git-commit-diff-lines">
              {lines.map((line, index) => (
                <div key={index} className={`diff-line is-${line.kind}`}>
                  {line.text || ' '}
                </div>
              ))}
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
