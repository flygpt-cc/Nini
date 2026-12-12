/**
 * T758 — the session list's **scope**, as one value: the `?project=` + `?agent=`
 * pair one `GET /api/sessions` page is filtered by.
 *
 * 用户反馈（原话）：「Web 窄屏的过滤操作时好时坏」/「选了但列表还是混着别的」。
 * 根因不在请求上（`listSessionsFor` 一直带着这两个参数），而在**本地回填**：
 * `fillSessionsFromLocal` 读的是整库（`readSessions()` 没有 where），网络首页
 * 又是 merge 而不是 replace，于是范围外的本地行一直留在列表里，什么时候出现
 * 取决于这台浏览器缓存过哪些会话。
 *
 * 所以「一行是否属于当前视图」必须只有一个答案，且与服务端的过滤同义：
 *
 *   - `?project=<id>` ⇒ `WHERE project_id = ?`（`apps/nini-service` 的
 *     `list_sessions_page`），一行没有 `project_id` 就不在这个视图里；
 *   - `?agent=<id>` ⇒ `routes._belongs_to_agent`：行上的 `agent` 必须等于它。
 *     单运行时 daemon 允许「行没有 agent 也算自己的」（runtime 自己的 id），
 *     但那种 daemon 没有 `/api/agents`，控制台的 agent 下拉根本不渲染
 *     （见 `sessionAgentFilter.agentFilterModel`），`scopedAgent` 恒为 `null`
 *     ⇒ 不会进入这里的分支。所以多 agent 视图里「没有 agent 行」就是不属于。
 *
 * 纯函数、无 store / 无网络，node 测试直接编译这一个文件。
 */

export interface SessionListScope {
  /** `?project=` value, or `null` for 全部项目. */
  project: string | null;
  /** `?agent=` value, or `null` for 所有 agent. */
  agent: string | null;
}

/** 全部项目 + 所有 agent — the unfiltered view, where every row is in scope. */
export const ALL_SESSIONS_SCOPE: SessionListScope = { project: null, agent: null };

/** No filter at all: the scope can neither exclude nor prune anything. */
export function isAllSessionsScope(scope: SessionListScope): boolean {
  return scope.project === null && scope.agent === null;
}

/**
 * The scope as one opaque key.
 *
 * Used exactly the way T727 uses `scopedAgent(get())`: captured **before** an
 * await, compared after it. A request or a local read that started under another
 * scope must not land in this one — with two filters that is a *pair* comparison,
 * not two independent ones (project A + agent B is a different scope from
 * project B + agent B, and both are different from A + C).
 */
export function scopeKeyOf(scope: SessionListScope): string {
  return `${scope.project ?? ''}\u0000${scope.agent ?? ''}`;
}

/**
 * A row as the scope rule sees it: a raw document (`Record<string, unknown>`, as
 * `readSessions()` returns) or a parsed `Session` (whose index signature makes it
 * assignable here). Only `project_id` and `agent` are read; a missing value never
 * matches a filter.
 *
 * Deliberately an index-signature type instead of `{ project_id?: unknown; … }`:
 * a target of only optional properties is a *weak type* in TypeScript, and a
 * `Session` has neither key declared, so the weak-type check would reject the
 * console's own row type at every call site.
 */
export type ScopeRow = Record<string, unknown>;

/** Does this row belong to *scope*? Missing values never match a filter. */
export function sessionInScope(row: ScopeRow | null | undefined, scope: SessionListScope): boolean {
  if (!row) return false;
  if (scope.project !== null && row.project_id !== scope.project) return false;
  if (scope.agent !== null && row.agent !== scope.agent) return false;
  return true;
}

export interface ScopedList<T> {
  sessions: Record<string, T>;
  sessionOrder: string[];
  pinnedIds: string[];
}

export interface PruneResult<T> extends ScopedList<T> {
  /** Ids whose row was dropped from `sessions` (never includes `retainRow`). */
  removed: string[];
}

/**
 * Drop every row outside *scope* — from the map, the order and the pin block.
 *
 * This is what "the page landed, so the scope is settled" means: a row of
 * another project / another agent is not an older row of this list, it is a
 * foreign row (a local back-fill, a leftover from the previous filter, an event
 * that inserted another agent's session). Keeping it until "the next filter
 * change" is the bug.
 *
 * `retainRow` is the open conversation's id: its **row** stays in the map so the
 * chat does not lose its header mid-read, but it is removed from `sessionOrder`
 * and `pinnedIds` — the list must not draw it. `reloadListForFilterChange` then
 * decides whether the conversation stays open at all.
 *
 * An unfiltered scope (`null` + `null`) prunes nothing, which is exactly the
 * pre-T758 behaviour for 全部项目 + 所有 agent.
 */
export function pruneListToScope<T extends ScopeRow>(
  list: ScopedList<T>,
  scope: SessionListScope,
  options: { retainRow?: string | null } = {},
): PruneResult<T> {
  if (isAllSessionsScope(scope)) return { ...list, removed: [] };
  const retainRow = options.retainRow ?? null;
  const outside = new Set<string>();
  for (const [id, row] of Object.entries(list.sessions)) {
    if (!sessionInScope(row, scope)) outside.add(id);
  }
  if (outside.size === 0) return { ...list, removed: [] };
  const sessions = { ...list.sessions };
  const removed: string[] = [];
  for (const id of outside) {
    if (id === retainRow) continue;
    delete sessions[id];
    removed.push(id);
  }
  return {
    sessions,
    sessionOrder: list.sessionOrder.filter((id) => sessions[id] && !outside.has(id)),
    pinnedIds: list.pinnedIds.filter((id) => sessions[id] && !outside.has(id)),
    removed,
  };
}
