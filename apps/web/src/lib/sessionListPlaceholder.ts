/**
 * What goes in the session list when it has no rows to draw — one decision,
 * one place (`components/SessionList.tsx` only maps it to markup).
 *
 * 用户原话（2026-12-11）：「首次进入要有加载状态，不要直接显示空列表状态」。
 * 所以「没有行」有三个完全不同的真相：
 *
 *   - `loading`      — 首屏请求还在飞（`firstPageInFlight`）。此时 `sessions`
 *                      天然是空的，画「还没有会话」是错的：用户可能有 75 个
 *                      会话，只是这一页还没回来；
 *   - `search-empty` — 已经加载完成，是搜索词把它们筛没了；
 *   - `filter-empty` — 已经加载完成，是项目 / Agent 过滤把它们筛没了；
 *   - `empty`        — 真的一个会话都没有（请求完成且确实 0 条）。
 *
 * 关键：**`loadingMoreSessions` 不能冒充首屏状态** —— 它只表示「上一页在拉
 * 更旧的一页」，首屏在飞时它是 `false`，用它做判断就会直接闪出空态。
 * 「没连上」也不是首屏在飞（没有请求），所以这里叫 `firstPageInFlight` 而不是
 * `loading`：调用方传 `!hydrated` **并且**「确实该有请求在飞」。
 *
 * `null` = 有行可画。
 */
export type SessionListPlaceholder = 'loading' | 'search-empty' | 'filter-empty' | 'empty' | null;

export function sessionListPlaceholder(input: {
  /** How many rows the timeline would draw (pinned + day groups). */
  rowCount: number;
  /** The first page of the current scope is still being read. */
  firstPageInFlight: boolean;
  /** The local search box has a non-blank query. */
  searching: boolean;
  /** A project / agent filter is on and the daemon can serve it. */
  filtersActive: boolean;
}): SessionListPlaceholder {
  if (input.rowCount > 0) return null;
  // The first page is still in flight: the list is empty because it has not
  // been read yet, not because the user has no sessions.
  if (input.firstPageInFlight) return 'loading';
  if (input.searching) return 'search-empty';
  if (input.filtersActive) return 'filter-empty';
  return 'empty';
}
