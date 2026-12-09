/**
 * The git entry point: a `⑂ main ↑2 ↓1` chip in the context row.
 *
 * 用户要求（2026-12-09）：「检测到当前目录是 git 初始化的项目根目录」才提供这个
 * 浮窗；不是仓库根目录时**什么都不显示**（没有 chip、没有窗口），而不是显示一个
 * 点了会报错的按钮。
 *
 * 懒加载：这个组件只为「当前会话的 cwd」做一次很便宜的探测（`/api/git/probe`，
 * 一次 `rev-parse`），探测结果按目录缓存在 store 里；完整的改动/分支列表要等用户
 * 点开浮窗才读。
 */

import { useEffect } from 'react';

import { gitBranchLabel } from '../lib/gitPanel';
import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

export function GitChip() {
  useLang();
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  const probe = useStore((state) => state.gitProbe);
  const open = useStore((state) => state.gitPanelOpen);
  const status = useStore((state) => state.gitStatus);
  const probeGit = useStore((state) => state.probeGit);
  const openGitPanel = useStore((state) => state.openGitPanel);
  const closeGitPanel = useStore((state) => state.closeGitPanel);
  const sessionId = session?.id ?? '';

  // Only a session change re-probes; `status` is not touched here, so a closed
  // panel costs one cheap call and nothing else. The probe resolves the
  // session's own `cwd` on the daemon, so an unregistered project still works.
  useEffect(() => {
    void probeGit(sessionId || null);
  }, [probeGit, sessionId]);

  if (!probe?.isRoot) return null;
  const label = status ? gitBranchLabel(status) : probe.branch || probe.sha;
  return (
    <button
      type="button"
      className={open ? 'context-chip context-git is-open' : 'context-chip context-git'}
      data-testid="context-git"
      data-branch={probe.branch || undefined}
      title={t('git.chip.title', { root: probe.root })}
      aria-label={t('git.chip.title', { root: probe.root })}
      aria-expanded={open}
      onClick={() => (open ? closeGitPanel() : void openGitPanel())}
    >
      <span className="context-chip-text">⑂ {label}</span>
    </button>
  );
}
