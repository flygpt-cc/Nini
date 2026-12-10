/**
 * The git entry point: a `⑂ main ↑2 ↓1` chip in the context row.
 *
 * 用户要求（2026-12-09）：「检测到当前目录是 git 初始化的项目根目录」才提供这个
 * 浮窗；不是仓库根目录时**什么都不显示**（没有 chip、没有窗口），而不是显示一个
 * 点了会报错的按钮。
 *
 * 懒加载：只为「当前会话的 cwd」读一次很便宜的探测结果（`/api/git/probe`，一次
 * `rev-parse`），探测结果按「连接 + 会话」缓存在 store 里；完整的改动/分支列表要
 * 等用户点开浮窗才读。
 *
 * **这里不再触发探测**（2026-12-10 修复）：这个组件只挂在 `Composer` 里，而浮球
 * 在 `AppLayout` 上无条件存在 —— 把全局探测挂在它身上，等于「谁先挂载谁负责」，
 * 没有 Composer 的界面（insights 页、会话首帧）就永远不探测，从而没有浮球。
 * 探测的唯一触发点是 `AppLayout` 的一个 effect。
 */

import { gitBranchLabel } from '../lib/gitPanel';
import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

export function GitChip() {
  useLang();
  const probe = useStore((state) => state.gitProbe);
  const open = useStore((state) => state.gitPanelOpen);
  const status = useStore((state) => state.gitStatus);
  const openGitPanel = useStore((state) => state.openGitPanel);
  const closeGitPanel = useStore((state) => state.closeGitPanel);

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
