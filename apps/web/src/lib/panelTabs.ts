/**
 * 「文件 / 终端」 是**当前会话**的侧栏工具，不是全局动作。
 *
 * 用户反馈（2026-12-03）：这两个按钮出现在全局顶栏里，既拥挤又不属于顶部导航。
 * 现在它们只出现在 `ChatView` 的标题行右侧：有会话才有，点开的是同一个
 * `panel` 状态、同一套 `/files`、`/terminal` 路由，同一个懒加载终端。
 *
 * 纯函数模块：`ChatView` 只负责把列表渲染成按钮，`AppLayout` 持有状态，
 * 这样「有没有会话」与「同按钮再点一次关闭」都能在没有浏览器的情况下断言。
 */

export type PanelKind = 'files' | 'terminal';

export interface PanelTab {
  kind: PanelKind;
  /** i18n key — the label is read through `t()` at render time. */
  labelKey: string;
}

/**
 * No session → no file/terminal context: the empty console renders no tabs
 * at all (there is nothing for them to act on).
 */
export function panelTabs(hasSession: boolean): PanelTab[] {
  if (!hasSession) return [];
  return [
    { kind: 'files', labelKey: 'files.title' },
    { kind: 'terminal', labelKey: 'terminal.title' },
  ];
}

/**
 * One toggle rule shared by every entry point (session-head tabs today, the
 * composer's `/files` / `/terminal` commands and the old top-bar buttons):
 * clicking the open tab closes the panel, any other tab switches to it.
 */
export function togglePanel(current: PanelKind | null, next: PanelKind): PanelKind | null {
  return current === next ? null : next;
}
