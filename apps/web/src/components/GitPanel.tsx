/**
 * Git floating panel (desktop first, 2026-12-09).
 *
 * 用户需求：检测到当前目录是 git 项目根目录时提供浮窗，内容是
 *
 * * 代码改动列表（暂存 / 未暂存 / 冲突 / 未跟踪分组，带状态字母），
 * * 本地分支列表（当前分支、上游、↑ahead / ↓behind），
 * * 当前分支与远程分支的版本差异（ahead/behind 两边的提交标题）。
 *
 * **懒加载**：
 * * 挂载时什么都不读；`openGitPanel()` 才发第一次 `GET /api/git/status`，
 * * 关闭后不轮询、不定时刷新；「刷新」是唯一的重读入口（切回标签页也会刷一次），
 * * 探测（是否是仓库根）由 `GitChip` 单独负责，和本窗口解耦。
 *
 * 交互沿用 `/consolelog` 的浮窗：标题栏拖动、右下角缩放、位置记在 localStorage。
 */

import clsx from 'clsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import { t } from '../lib/i18n';
import {
  branchTrackingLabel,
  changeBadge,
  clampGitBox,
  defaultGitBox,
  GIT_GROUP_ORDER,
  gitBranchLabel,
  groupChanges,
  loadGitBox,
  moveGitBox,
  resizeGitBox,
  saveGitBox,
  sortBranches,
  type GitBox,
  type GitChangeGroup,
} from '../lib/gitPanel';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

type Tab = 'changes' | 'branches';

const GROUP_LABEL: Record<GitChangeGroup, string> = {
  staged: 'git.group.staged',
  unstaged: 'git.group.unstaged',
  conflict: 'git.group.conflict',
  untracked: 'git.group.untracked',
};

function viewport(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1280, height: 800 };
  return { width: window.innerWidth, height: window.innerHeight };
}

export function GitPanel() {
  useLang();
  const open = useStore((state) => state.gitPanelOpen);
  const status = useStore((state) => state.gitStatus);
  const loading = useStore((state) => state.gitLoading);
  const error = useStore((state) => state.gitError);
  const close = useStore((state) => state.closeGitPanel);
  const refresh = useStore((state) => state.refreshGit);

  const [tab, setTab] = useState<Tab>('changes');
  const [box, setBox] = useState<GitBox>(() => {
    const saved = typeof window === 'undefined' ? null : loadGitBox(window.localStorage);
    return clampGitBox(saved ?? defaultGitBox(viewport()), viewport());
  });
  const dragRef = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const resizeRef = useRef<{ pointer: number; x: number; y: number } | null>(null);

  // One read per opening: the panel never polls.
  useEffect(() => {
    if (!open) return;
    void refresh();
  }, [open, refresh]);

  // Switching to a session in another repository must not show the previous
  // repo's rows: compare the root and re-read once (still no timer).
  const probeRoot = useStore((state) => state.gitProbe?.root ?? '');
  useEffect(() => {
    if (!open || !probeRoot) return;
    if (status?.root && status.root !== probeRoot) void refresh();
  }, [open, probeRoot, status?.root, refresh]);

  // Coming back to the tab re-reads once (the repo may have changed while away),
  // still without a timer.
  useEffect(() => {
    if (!open) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [open, refresh]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setBox((current) => clampGitBox(current, viewport()));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  /**
   * Dragging uses window listeners instead of `setPointerCapture`.
   *
   * WKWebView (the desktop shell) drops pointermove events once the pointer
   * leaves the header while the capture is held, which made the window stick —
   * 「拖动不动」. A window-level move/up pair keeps tracking outside the header and
   * needs no capture at all.
   */
  const beginDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    // The header also holds ⟳ and ×; a press there is a click, not a drag.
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
        if (typeof window !== 'undefined') saveGitBox(window.localStorage, current);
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
        if (typeof window !== 'undefined') saveGitBox(window.localStorage, current);
        return current;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const buckets = useMemo(() => groupChanges(status?.changes ?? []), [status]);
  const branches = useMemo(() => sortBranches(status?.branches ?? []), [status]);
  const total = status?.changes.length ?? 0;

  if (!open) return null;

  return (
    <section
      className="git-panel"
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
      data-testid="git-panel"
      aria-label={t('git.panel.title')}
    >
      <header className="git-head" onPointerDown={beginDrag}>
        <span className="git-head-title">⑂ {gitBranchLabel(status) || t('git.panel.title')}</span>
        {status?.hasRemote && (
          <span className={clsx('git-sync', status.behind > 0 && 'is-behind')}>
            {t('git.sync.summary', { ahead: status.ahead, behind: status.behind })}
          </span>
        )}
        <button
          type="button"
          className="icon-btn git-refresh"
          onClick={() => void refresh()}
          disabled={loading}
          aria-label={t('git.action.refresh')}
          title={t('git.action.refresh')}
          data-testid="git-refresh"
        >
          ⟳
        </button>
        <button
          type="button"
          className="icon-btn git-close"
          onClick={close}
          aria-label={t('action.close')}
        >
          ×
        </button>
      </header>

      <div className="git-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'changes'}
          className={clsx('git-tab', tab === 'changes' && 'is-active')}
          onClick={() => setTab('changes')}
        >
          {t('git.tab.changes', { n: total })}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'branches'}
          className={clsx('git-tab', tab === 'branches' && 'is-active')}
          onClick={() => setTab('branches')}
        >
          {t('git.tab.branches', { n: branches.length })}
        </button>
      </div>

      <div className="git-body">
        {loading && !status ? (
          <p className="git-muted">{t('git.loading')}</p>
        ) : error ? (
          <p className="git-error">{t('git.error', { message: error })}</p>
        ) : !status ? null : tab === 'changes' ? (
          total === 0 ? (
            <p className="git-muted">{t('git.empty.changes')}</p>
          ) : (
            GIT_GROUP_ORDER.filter((group) => buckets[group].length > 0).map((group) => (
              <div className="git-group" key={group} data-group={group}>
                <h4>{t(GROUP_LABEL[group], { n: buckets[group].length })}</h4>
                <ul>
                  {buckets[group].map((change) => (
                    <li key={`${group}:${change.path}`} title={change.renameFrom ?? change.path}>
                      <span className="git-change-path">{change.path}</span>
                      <span className={clsx('git-badge', `is-${group}`)}>
                        {changeBadge(change)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )
        ) : (
          <>
            {/* 与远程的差异排在分支列表**上面**：分支可能有上百个，版本差异是
                打开这一页最先要看的东西，不能埋在列表底部。 */}
            {status.upstream ? (
              <div className="git-divergence" data-testid="git-divergence">
                <h4>{t('git.divergence.title', { upstream: status.upstream })}</h4>
                <div className="git-divergence-cols">
                  <div>
                    <span className="git-divergence-label">
                      {t('git.divergence.ahead', { n: status.ahead })}
                    </span>
                    {status.aheadCommits.length === 0 ? (
                      <p className="git-muted small">{t('git.divergence.none')}</p>
                    ) : (
                      <ul>
                        {status.aheadCommits.map((commit) => (
                          <li key={commit.sha}>
                            <code>{commit.sha}</code> {commit.subject}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <div>
                    <span className="git-divergence-label">
                      {t('git.divergence.behind', { n: status.behind })}
                    </span>
                    {status.behindCommits.length === 0 ? (
                      <p className="git-muted small">{t('git.divergence.none')}</p>
                    ) : (
                      <ul>
                        {status.behindCommits.map((commit) => (
                          <li key={commit.sha}>
                            <code>{commit.sha}</code> {commit.subject}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <p className="git-muted">{t('git.noUpstream')}</p>
            )}
            {branches.length === 0 ? (
              <p className="git-muted">{t('git.empty.branches')}</p>
            ) : (
              <ul className="git-branches">
                {branches.map((branch) => (
                  <li key={branch.name} className={clsx(branch.current && 'is-current')}>
                    <span className="git-branch-name">{branch.name}</span>
                    {branch.current && (
                      <span className="git-branch-tag">{t('git.branch.current')}</span>
                    )}
                    <span className="git-branch-track">{branchTrackingLabel(branch)}</span>
                    <code className="git-branch-sha">{branch.sha}</code>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

      </div>

      <div
        className="git-resize"
        onPointerDown={beginResize}
        role="separator"
        aria-label={t('git.action.resize')}
      />
    </section>
  );
}
