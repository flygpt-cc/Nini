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
  type GitChange,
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

const CLOSE_MS = 150;

function viewport(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1280, height: 800 };
  return { width: window.innerWidth, height: window.innerHeight };
}

export function GitPanel() {
  useLang();
  const open = useStore((state) => state.gitPanelOpen);
  const status = useStore((state) => state.gitStatus);
  const diff = useStore((state) => state.gitDiff);
  const loading = useStore((state) => state.gitLoading);
  const busy = useStore((state) => state.gitBusy);
  const error = useStore((state) => state.gitError);
  const close = useStore((state) => state.closeGitPanel);
  const refresh = useStore((state) => state.refreshGit);
  const loadDiff = useStore((state) => state.loadGitDiff);
  const clearDiff = useStore((state) => state.clearGitDiff);
  const stage = useStore((state) => state.gitStage);
  const unstage = useStore((state) => state.gitUnstage);
  const discard = useStore((state) => state.gitDiscard);
  const checkout = useStore((state) => state.gitCheckout);
  const createBranch = useStore((state) => state.gitCreateBranch);
  const notify = useStore((state) => state.notify);

  const [tab, setTab] = useState<Tab>('changes');
  const [leaving, setLeaving] = useState(false);
  const [pendingBranch, setPendingBranch] = useState<string | null>(null);
  const [pendingDiscard, setPendingDiscard] = useState<GitChange | null>(null);
  const [newBranch, setNewBranch] = useState('');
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

  /** Close with the shrink animation, then unmount (the ball grows back). */
  const requestClose = () => {
    setLeaving(true);
    window.setTimeout(() => {
      setLeaving(false);
      clearDiff();
      setPendingBranch(null);
      setPendingDiscard(null);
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

  const runWrite = async (action: Promise<string | null>, success: string) => {
    const failure = await action;
    if (failure) notify(t('git.action.failed', { message: failure }), 'error');
    else notify(success, 'success');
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
        {status?.hasRemote && (
          <span className={clsx('git-sync', status.behind > 0 && 'is-behind')}>
            {t('git.sync.summary', { ahead: status.ahead, behind: status.behind })}
          </span>
        )}
        <button
          type="button"
          className="icon-btn git-refresh"
          onClick={() => void refresh()}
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
                    <li
                      key={`${group}:${change.path}`}
                      className={clsx(diff?.path === change.path && 'is-selected')}
                    >
                      <button
                        type="button"
                        className="git-change-open"
                        title={change.renameFrom ?? change.path}
                        data-testid="git-change"
                        onClick={() =>
                          void loadDiff(change.path, change.staged, change.untracked)
                        }
                      >
                        <span className="git-change-path">{change.path}</span>
                        <span className={clsx('git-badge', `is-${group}`)}>
                          {changeBadge(change)}
                        </span>
                      </button>
                      <span className="git-row-actions">
                        {change.staged ? (
                          <button
                            type="button"
                            className="git-mini"
                            title={t('git.action.unstage')}
                            disabled={busy}
                            onClick={() =>
                              void runWrite(unstage([change.path]), t('git.toast.unstaged'))
                            }
                          >
                            −
                          </button>
                        ) : (
                          !change.untracked && (
                            <button
                              type="button"
                              className="git-mini"
                              title={t('git.action.stage')}
                              disabled={busy}
                              onClick={() =>
                                void runWrite(stage([change.path]), t('git.toast.staged'))
                              }
                            >
                              ＋
                            </button>
                          )
                        )}
                        <button
                          type="button"
                          className="git-mini is-danger"
                          title={t('git.action.discard')}
                          disabled={busy}
                          onClick={() => setPendingDiscard(change)}
                        >
                          ↺
                        </button>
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

            {pendingBranch && (
              <div className="git-confirm" role="alert">
                <span>{t('git.branch.confirm', { name: pendingBranch })}</span>
                <button
                  type="button"
                  className="btn small primary"
                  disabled={busy}
                  onClick={() => {
                    const name = pendingBranch;
                    setPendingBranch(null);
                    void runWrite(checkout(name), t('git.toast.branchSwitched', { name }));
                  }}
                >
                  {t('git.action.confirm')}
                </button>
                <button type="button" className="btn small ghost" onClick={() => setPendingBranch(null)}>
                  {t('action.cancel')}
                </button>
              </div>
            )}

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
                      onClick={() => setPendingBranch(branch.name)}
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
        )}

        {pendingDiscard && (
          <div className="git-confirm is-danger" role="alert">
            <span>
              {pendingDiscard.untracked
                ? t('git.discard.confirmUntracked', { path: pendingDiscard.path })
                : t('git.discard.confirm', { path: pendingDiscard.path })}
            </span>
            <button
              type="button"
              className="btn small danger"
              disabled={busy}
              onClick={() => {
                const target = pendingDiscard;
                setPendingDiscard(null);
                void runWrite(
                  discard([target.path], target.untracked),
                  t('git.toast.discarded'),
                );
              }}
            >
              {t('git.action.discard')}
            </button>
            <button
              type="button"
              className="btn small ghost"
              onClick={() => setPendingDiscard(null)}
            >
              {t('action.cancel')}
            </button>
          </div>
        )}

        {diff && (
          <div className="git-diff" data-testid="git-diff">
            <div className="git-diff-head">
              <span>{diff.path}</span>
              {diff.staged && <span className="git-badge is-staged">{t('git.diff.staged')}</span>}
              {diff.untracked && (
                <span className="git-badge is-untracked">{t('git.diff.untracked')}</span>
              )}
              <button type="button" className="icon-btn" onClick={clearDiff} aria-label={t('action.close')}>
                ×
              </button>
            </div>
            <pre>{diff.diff || t('git.diff.empty')}</pre>
          </div>
        )}
      </div>

      <div className="git-resize" onPointerDown={beginResize} role="separator" aria-label={t('git.action.resize')} />
    </section>
  );
}
