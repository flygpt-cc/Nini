/**
 * Git floating panel (desktop first, 2026-12-09).
 *
 * 用户需求：浮球点开 → 展开成浮窗（带动画），关闭 → 收回浮球；面板里给
 *
 * * 代码改动列表（暂存 / 未暂存 / 冲突 / 未跟踪），点条目看 diff，
 *   并支持 暂存 / 取消暂存 / 丢弃（未跟踪则是删除）；
 * * 本地分支列表（当前分支、上游、↑↓），点分支可切换，也可以新建分支；
 * * 当前分支与远程分支的版本差异（ahead/behind 两侧的提交）。
 *
 * **懒加载**：挂载不读；打开时读一次 status；diff 只在点某一行时读；
 * 关闭后没有任何定时器。
 */

import clsx from 'clsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import { GitActionMenu } from './GitActionMenu';
import { t } from '../lib/i18n';
import {
  branchTrackingLabel,
  changeBadge,
  clampGitBox,
  commitFileBadge,
  defaultGitBox,
  GIT_GROUP_ORDER,
  gitBranchLabel,
  gitErrorKey,
  formatGitTime,
  groupChanges,
  loadGitBox,
  moveGitBox,
  resizeGitBox,
  saveGitBox,
  sortBranches,
  sortWorktrees,
  type GitBox,
  type GitChange,
  type GitChangeGroup,
  type GitWorktree,
} from '../lib/gitPanel';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

type Tab = 'changes' | 'branches' | 'history' | 'worktrees';

const GROUP_LABEL: Record<GitChangeGroup, string> = {
  staged: 'git.group.staged',
  unstaged: 'git.group.unstaged',
  conflict: 'git.group.conflict',
  untracked: 'git.group.untracked',
};

const CLOSE_MS = 150;

function viewport(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1280, height: 800 };
  return { width: window.innerWidth, height: window.innerHeight };
}

export function GitPanel() {
  useLang();
  const open = useStore((state) => state.gitPanelOpen);
  const status = useStore((state) => state.gitStatus);
  const loading = useStore((state) => state.gitLoading);
  const busy = useStore((state) => state.gitBusy);
  const error = useStore((state) => state.gitError);
  const close = useStore((state) => state.closeGitPanel);
  const refresh = useStore((state) => state.refreshGit);
  const fetchRemote = useStore((state) => state.gitFetch);
  const loadDiff = useStore((state) => state.loadGitDiff);
  const clearDiff = useStore((state) => state.clearGitDiff);
  const stage = useStore((state) => state.gitStage);
  const unstage = useStore((state) => state.gitUnstage);
  const discard = useStore((state) => state.gitDiscard);
  const checkout = useStore((state) => state.gitCheckout);
  const createBranch = useStore((state) => state.gitCreateBranch);
  const notify = useStore((state) => state.notify);
  const gitLog = useStore((state) => state.gitLog);
  const gitLogLoading = useStore((state) => state.gitLogLoading);
  const gitLogLoaded = useStore((state) => state.gitLogLoaded);
  const gitLogError = useStore((state) => state.gitLogError);
  const loadGitLog = useStore((state) => state.loadGitLog);
  const loadGitCommit = useStore((state) => state.loadGitCommit);
  const gitWorktrees = useStore((state) => state.gitWorktrees);
  const gitWorktreesLoading = useStore((state) => state.gitWorktreesLoading);
  const gitWorktreesError = useStore((state) => state.gitWorktreesError);
  const loadGitWorktrees = useStore((state) => state.loadGitWorktrees);
  const gitCreateWorktree = useStore((state) => state.gitCreateWorktree);
  const gitRemoveWorktree = useStore((state) => state.gitRemoveWorktree);

  const [tab, setTab] = useState<Tab>('changes');
  const [leaving, setLeaving] = useState(false);
  // The floating action entry a row opens (anchor = viewport coordinates).
  const [menu, setMenu] = useState<
    | { kind: 'change'; change: GitChange; x: number; y: number }
    | { kind: 'branch'; branch: string; x: number; y: number }
    | { kind: 'discard'; change: GitChange; x: number; y: number }
    | null
  >(null);
  const [newBranch, setNewBranch] = useState('');
  const [newWorktree, setNewWorktree] = useState('');
  const [newWorktreeBase, setNewWorktreeBase] = useState('');
  // The worktree whose removal git refused as dirty: the row asks once more
  // and repeats with `force` (no `window.confirm`, which cannot be styled).
  const [dirtyRemove, setDirtyRemove] = useState<string | null>(null);
  const [box, setBox] = useState<GitBox>(() => {
    const saved = typeof window === 'undefined' ? null : loadGitBox(window.localStorage);
    return clampGitBox(saved ?? defaultGitBox(viewport()), viewport());
  });
  const dragRef = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const resizeRef = useRef<{ pointer: number; x: number; y: number } | null>(null);

  // One read per opening: the panel never polls.
  useEffect(() => {
    if (!open) return;
    setLeaving(false);
    void refresh();
  }, [open, refresh]);

  // Switching to a session in another repository must not show the previous
  // repo's rows.
  const probeRoot = useStore((state) => state.gitProbe?.root ?? '');
  useEffect(() => {
    if (!open || !probeRoot) return;
    if (status?.root && status.root !== probeRoot) void refresh();
  }, [open, probeRoot, status?.root, refresh]);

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

  // History is lazy too: only the history tab reads `/api/git/log`; closing the
  // panel sends nothing (no timers). A cleared `gitLogLoaded` (repo or branch
  // switch) re-triggers the read for the new target; a loaded list is not
  // re-read just because the component re-rendered.
  useEffect(() => {
    if (!open || tab !== 'history') return;
    void loadGitLog();
  }, [open, tab, status?.root, gitLogLoaded, loadGitLog]);

  // Worktrees are lazy as well: only the worktree tab reads
  // `/api/git/worktrees`. A repo switch drops the list (`gitHistoryCleared`),
  // which is what re-triggers the read for the new repository.
  useEffect(() => {
    if (!open || tab !== 'worktrees' || gitWorktrees !== null) return;
    void loadGitWorktrees();
  }, [open, tab, status?.root, gitWorktrees, loadGitWorktrees]);

  /** Close with the shrink animation, then unmount (the ball grows back). */
  const requestClose = () => {
    setLeaving(true);
    window.setTimeout(() => {
      setLeaving(false);
      clearDiff();
      setMenu(null);
      close();
    }, CLOSE_MS);
  };

  /**
   * Dragging uses window listeners instead of `setPointerCapture`: WKWebView
   * drops pointermove once the pointer leaves the header while the capture is
   * held, which made the window stick.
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
      dragRef.current = {
        pointer: moveEvent.pointerId,
        x: moveEvent.clientX,
        y: moveEvent.clientY,
      };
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
      resizeRef.current = {
        pointer: moveEvent.pointerId,
        x: moveEvent.clientX,
        y: moveEvent.clientY,
      };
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

  const runWrite = async (action: Promise<string | null>, success: string) => {
    const failure = await action;
    if (failure) notify(t('git.action.failed', { message: failure }), 'error');
    else notify(success, 'success');
  };

  const removeWorktree = async (item: GitWorktree, force: boolean) => {
    const result = await gitRemoveWorktree(item.path, force);
    if (result.ok) {
      setDirtyRemove(null);
      notify(t('git.worktree.removed', { path: item.path }), 'success');
      return;
    }
    // 409 `worktree_dirty`: ask once more on the row itself, then force.
    if (!force && result.code === 'worktree_dirty') {
      setDirtyRemove(item.path);
      return;
    }
    notify(
      t('git.worktree.removeFailed', { message: result.message ?? result.code ?? '' }),
      'error',
    );
  };

  if (!open) return null;

  return (
    <section
      className={clsx('git-panel', leaving ? 'is-leaving' : 'is-entering')}
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
      data-testid="git-panel"
      aria-label={t('git.panel.title')}
    >
      <header className="git-head" onPointerDown={beginDrag}>
        <span className="git-head-title">⑂ {gitBranchLabel(status) || t('git.panel.title')}</span>
        {status?.isWorktree && (
          <span className="git-worktree-tag" data-testid="git-head-worktree">
            {t('git.worktree.badge')}
          </span>
        )}
        {status?.hasRemote && (
          <span className={clsx('git-sync', status.behind > 0 && 'is-behind')}>
            {t('git.sync.summary', { ahead: status.ahead, behind: status.behind })}
          </span>
        )}
        <button
          type="button"
          className="icon-btn git-fetch"
          onClick={() => {
            void fetchRemote().then((failure) => {
              if (failure) notify(t('git.action.failed', { message: failure }), 'error');
            });
          }}
          disabled={loading || busy}
          aria-label={t('git.action.fetch')}
          title={t('git.action.fetch')}
          data-testid="git-fetch"
        >
          ⇣
        </button>
        <button
          type="button"
          className="icon-btn git-refresh"
          onClick={() => {
            void refresh();
            if (tab === 'history') void loadGitLog(true);
            if (tab === 'worktrees') void loadGitWorktrees(true);
          }}
          disabled={loading || busy}
          aria-label={t('git.action.refresh')}
          title={t('git.action.refresh')}
          data-testid="git-refresh"
        >
          ⟳
        </button>
        <button
          type="button"
          className="icon-btn git-close"
          onClick={requestClose}
          aria-label={t('action.close')}
          data-testid="git-close"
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
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          className={clsx('git-tab', tab === 'history' && 'is-active')}
          onClick={() => setTab('history')}
          data-testid="git-tab-history"
        >
          {t('git.tab.history')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'worktrees'}
          className={clsx('git-tab', tab === 'worktrees' && 'is-active')}
          onClick={() => setTab('worktrees')}
          data-testid="git-tab-worktrees"
        >
          {t('git.tab.worktrees', { n: gitWorktrees?.items.length ?? 0 })}
        </button>
      </div>

      <div className="git-body">
        {loading && !status ? (
          <p className="git-muted">{t('git.loading')}</p>
        ) : error ? (
          <p className="git-error">{t('git.error', { message: error })}</p>
        ) : !status ? null : status.error ? (
          <p className="git-error" data-testid="git-status-error">
            {t(gitErrorKey(status.error))}
          </p>
        ) : tab === 'changes' ? (
          total === 0 ? (
            <p className="git-muted">{t('git.empty.changes')}</p>
          ) : (
            GIT_GROUP_ORDER.filter((group) => buckets[group].length > 0).map((group) => (
              <div className="git-group" key={group} data-group={group}>
                <h4>{t(GROUP_LABEL[group], { n: buckets[group].length })}</h4>
                <ul>
                  {buckets[group].map((change) => (
                    <li key={`${group}:${change.path}`}>
                      <button
                        type="button"
                        className="git-change-open"
                        title={change.renameFrom ?? change.path}
                        data-testid="git-change"
                        onClick={(event) =>
                          setMenu({
                            kind: 'change',
                            change,
                            x: event.clientX,
                            y: event.clientY,
                          })
                        }
                      >
                        <span className="git-change-path">{change.path}</span>
                        <span className={clsx('git-badge', `is-${group}`)}>
                          {changeBadge(change)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )
        ) : tab === 'history' ? (
          gitLogLoading && gitLog.length === 0 ? (
            <p className="git-muted">{t('git.history.loading')}</p>
          ) : gitLogError ? (
            <p className="git-error" data-testid="git-history-error">
              {t('git.history.error', { message: gitLogError })}
            </p>
          ) : gitLog.length === 0 ? (
            <p className="git-muted" data-testid="git-history-empty">
              {t('git.empty.history')}
            </p>
          ) : (
            <ul className="git-log" data-testid="git-history-list">
              {gitLog.map((entry) => (
                <li key={entry.sha}>
                  <button
                    type="button"
                    className="git-log-open"
                    data-testid="git-log-entry"
                    data-sha={entry.sha}
                    title={entry.subject}
                    onClick={() => void loadGitCommit(entry.sha)}
                  >
                    <span className="git-log-top">
                      <span className="git-log-subject">{entry.subject}</span>
                      <code className="git-log-sha">{entry.shortSha}</code>
                    </span>
                    <span className="git-log-meta">
                      <span className="git-log-author" data-testid="git-log-author">
                        {entry.author}
                      </span>
                      <span className="git-log-time" data-testid="git-log-time">
                        {formatGitTime(entry.date)}
                      </span>
                      <span className="git-log-stat">
                        {t('git.history.filesCount', { n: entry.fileCount })} ·{' '}
                        <span className="git-log-add">+{entry.additions}</span>{' '}
                        <span className="git-log-del">-{entry.deletions}</span>
                      </span>
                    </span>
                    {entry.files.length > 0 && (
                      <span className="git-log-files">
                        {entry.files.slice(0, 4).map((file) => (
                          <span className="git-log-file" key={file.path}>
                            <span className="git-badge">{commitFileBadge(file)}</span>
                            {file.path}
                          </span>
                        ))}
                        {entry.files.length > 4 && (
                          <span className="git-muted small">
                            {t('git.history.moreFiles', { n: entry.files.length - 4 })}
                          </span>
                        )}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : tab === 'branches' ? (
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

            <div className="git-branch-new">
              <input
                value={newBranch}
                onChange={(event) => setNewBranch(event.target.value)}
                placeholder={t('git.branch.newPlaceholder')}
                spellCheck={false}
                aria-label={t('git.branch.new')}
                data-testid="git-branch-new"
              />
              <button
                type="button"
                className="btn small ghost"
                disabled={busy || !newBranch.trim()}
                onClick={() => {
                  const name = newBranch.trim();
                  void runWrite(createBranch(name), t('git.toast.branchCreated', { name })).then(
                    () => setNewBranch(''),
                  );
                }}
              >
                {t('git.branch.create')}
              </button>
            </div>

            {branches.length === 0 ? (
              <p className="git-muted">{t('git.empty.branches')}</p>
            ) : (
              <ul className="git-branches">
                {branches.map((branch) => (
                  <li key={branch.name} className={clsx(branch.current && 'is-current')}>
                    <button
                      type="button"
                      className="git-branch-open"
                      data-testid="git-branch"
                      title={branch.current ? t('git.branch.current') : t('git.branch.switch')}
                      disabled={branch.current || busy}
                      onClick={(event) =>
                        setMenu({
                          kind: 'branch',
                          branch: branch.name,
                          x: event.clientX,
                          y: event.clientY,
                        })
                      }
                    >
                      <span className="git-branch-name">{branch.name}</span>
                      {branch.current && (
                        <span className="git-branch-tag">{t('git.branch.current')}</span>
                      )}
                      <span className="git-branch-track">{branchTrackingLabel(branch)}</span>
                      <code className="git-branch-sha">{branch.sha}</code>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : gitWorktreesError ? (
          <p className="git-error" data-testid="git-worktree-error">
            {t('git.worktree.error', { message: gitWorktreesError })}
          </p>
        ) : gitWorktreesLoading && !gitWorktrees ? (
          <p className="git-muted">{t('git.worktree.loading')}</p>
        ) : (
          <>
            <div className="git-branch-new git-worktree-new">
              <input
                value={newWorktree}
                onChange={(event) => setNewWorktree(event.target.value)}
                placeholder={t('git.worktree.branchPlaceholder')}
                spellCheck={false}
                aria-label={t('git.worktree.branchPlaceholder')}
                data-testid="git-worktree-branch"
              />
              <input
                value={newWorktreeBase}
                onChange={(event) => setNewWorktreeBase(event.target.value)}
                placeholder={t('git.worktree.basePlaceholder')}
                spellCheck={false}
                aria-label={t('git.worktree.basePlaceholder')}
                data-testid="git-worktree-base"
              />
              <button
                type="button"
                className="btn small ghost"
                disabled={busy || !newWorktree.trim()}
                data-testid="git-worktree-create"
                onClick={() => {
                  const branch = newWorktree.trim();
                  void gitCreateWorktree(branch, newWorktreeBase.trim()).then((failure) => {
                    if (failure) notify(t('git.action.failed', { message: failure }), 'error');
                    else {
                      setNewWorktree('');
                      setNewWorktreeBase('');
                      notify(t('git.worktree.created', { path: branch }), 'success');
                    }
                  });
                }}
              >
                {t('git.worktree.create')}
              </button>
            </div>

            {(gitWorktrees?.items.length ?? 0) === 0 ? (
              <p className="git-muted">{t('git.worktree.empty')}</p>
            ) : (
              <ul className="git-worktrees" data-testid="git-worktree-list">
                {sortWorktrees(gitWorktrees?.items ?? []).map((item) => (
                  <li
                    key={item.path}
                    className={clsx('git-worktree', item.isCurrent && 'is-current')}
                    data-testid="git-worktree"
                    data-path={item.path}
                  >
                    <span className="git-worktree-top">
                      <span className="git-worktree-name">{item.name}</span>
                      {item.isMain && (
                        <span className="git-worktree-tag">{t('git.worktree.main')}</span>
                      )}
                      {item.isCurrent && (
                        <span className="git-worktree-tag">{t('git.worktree.current')}</span>
                      )}
                      {item.managed && (
                        <span className="git-worktree-tag">{t('git.worktree.managed')}</span>
                      )}
                      <code className="git-branch-sha">{item.head}</code>
                    </span>
                    <span className="git-worktree-meta">
                      <span className="git-worktree-branch">
                        {item.branch || (item.detached ? `@${item.head}` : '—')}
                      </span>
                      <span className="git-worktree-path" title={item.path}>
                        {item.path}
                      </span>
                    </span>
                    {!item.isMain &&
                      !item.isCurrent &&
                      (dirtyRemove === item.path ? (
                        <span className="git-worktree-confirm" data-testid="git-worktree-confirm">
                          {t('git.worktree.removeConfirm')}
                          <button
                            type="button"
                            className="btn small ghost"
                            data-testid="git-worktree-remove-confirm"
                            disabled={busy}
                            onClick={() => void removeWorktree(item, true)}
                          >
                            {t('git.worktree.removeForce')}
                          </button>
                          <button
                            type="button"
                            className="btn small ghost"
                            data-testid="git-worktree-remove-cancel"
                            onClick={() => setDirtyRemove(null)}
                          >
                            {t('git.worktree.cancel')}
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn small ghost"
                          data-testid="git-worktree-remove"
                          disabled={busy}
                          onClick={() => void removeWorktree(item, false)}
                        >
                          {t('git.worktree.remove')}
                        </button>
                      ))}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      {menu && menu.kind === 'change' && (
        <GitActionMenu
          x={menu.x}
          y={menu.y}
          title={menu.change.path}
          onClose={() => setMenu(null)}
          items={[
            {
              label: t('git.action.viewDiff'),
              testId: 'git-menu-diff',
              onSelect: () =>
                void loadDiff(menu.change.path, menu.change.staged, menu.change.untracked),
            },
            ...(menu.change.staged
              ? [
                  {
                    label: t('git.action.unstage'),
                    testId: 'git-menu-unstage',
                    onSelect: () =>
                      void runWrite(unstage([menu.change.path]), t('git.toast.unstaged')),
                  },
                ]
              : menu.change.untracked
                ? []
                : [
                    {
                      label: t('git.action.stage'),
                      testId: 'git-menu-stage',
                      onSelect: () =>
                        void runWrite(stage([menu.change.path]), t('git.toast.staged')),
                    },
                  ]),
            {
              label: t('git.action.discard'),
              danger: true,
              testId: 'git-menu-discard',
              onSelect: () =>
                setMenu({ kind: 'discard', change: menu.change, x: menu.x, y: menu.y }),
            },
          ]}
        />
      )}

      {menu && menu.kind === 'branch' && (
        <GitActionMenu
          x={menu.x}
          y={menu.y}
          title={menu.branch}
          onClose={() => setMenu(null)}
          items={[
            {
              label: t('git.branch.switch'),
              testId: 'git-menu-checkout',
              onSelect: () =>
                void runWrite(
                  checkout(menu.branch),
                  t('git.toast.branchSwitched', { name: menu.branch }),
                ),
            },
          ]}
        />
      )}

      {menu && menu.kind === 'discard' && (
        <GitActionMenu
          x={menu.x}
          y={menu.y}
          title={
            menu.change.untracked
              ? t('git.discard.confirmUntracked', { path: menu.change.path })
              : t('git.discard.confirm', { path: menu.change.path })
          }
          onClose={() => setMenu(null)}
          items={[
            {
              label: t('git.action.discard'),
              danger: true,
              testId: 'git-menu-discard-confirm',
              onSelect: () =>
                void runWrite(
                  discard([menu.change.path], menu.change.untracked),
                  t('git.toast.discarded'),
                ),
            },
          ]}
        />
      )}

      <div
        className="git-resize"
        onPointerDown={beginResize}
        role="separator"
        aria-label={t('git.action.resize')}
      />
    </section>
  );
}
