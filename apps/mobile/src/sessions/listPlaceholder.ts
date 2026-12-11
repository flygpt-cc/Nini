/**
 * What the session list draws when it has no rows — one decision, one place
 * (`components/SessionList.tsx` only maps it to markup).
 *
 * 用户原话（2026-12-11）：「首次进入要有加载状态，不要直接显示空列表状态」。
 * 手机端原来的 `ListEmptyComponent` 无条件画 `emptyTitle / emptyBody`，首屏请求
 * 还在飞时 `state.sessions` 天然是空的，于是「正在拉第一页」看起来就是
 * 「你还没有任何会话」。
 *
 *   - `loading`      — 首屏请求还在飞（`firstPageInFlight`）；
 *   - `search-empty` — 已加载完成，是搜索词筛没了；
 *   - `empty`        — 已加载完成且确实 0 条（含「未连接」的等待文案）。
 *
 * 注意：`loadingMore`（footer 的「正在加载更多」）**不是**首屏状态，它只说明
 * 「更旧的一页在拉」；拿它判断首屏就会直接闪出空态。同理，手机在未连接时根本
 * 没有请求在飞，那时不该转圈 —— 所以入参是 `firstPageInFlight`，不是 `loading`。
 */
export type SessionListPlaceholder = 'loading' | 'search-empty' | 'empty' | null;

export function sessionListPlaceholder(input: {
  /** Rows the timeline would draw (pinned + day groups). */
  rowCount: number;
  /** The first page of the current scope is still being read. */
  firstPageInFlight: boolean;
  /** The local search box has a non-blank query. */
  searching: boolean;
}): SessionListPlaceholder {
  if (input.rowCount > 0) return null;
  if (input.firstPageInFlight) return 'loading';
  if (input.searching) return 'search-empty';
  return 'empty';
}
