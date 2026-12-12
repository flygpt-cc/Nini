/**
 * T818 — 「新建会话」入口的唯一能力位判定。
 *
 * 用户要求（原话）：「新建入口：显示条件用 `sessions.create`（不是 `sessions.list`）」。
 * 这条规则只回答一个问题 —— 现在能不能建会话 —— 所以它只有一处实现，侧栏的
 * `+`、「＋ 新建会话」空态、空会话页的启动行和 `/new` 命令都读它。
 *
 * 兼容（不能把老 daemon 的入口一起关掉）：
 *
 *   1. 能力位里有 `sessions.create` → 允许（新 daemon 的有效策略快照）；
 *   2. 能力位里有 `info.read` 但没有 `sessions.create` → **deny**。`info.read`
 *      是 §43 策略快照的哨兵（它对任何人都 allow，T812 起的策略快照必然带它），
 *      所以「有快照、却没有 create」只能是访客被拒；
 *   3. 其余（老 daemon 的功能位列表、能力位还没读到）→ 允许。老 daemon 没有
 *      `sessions.create` 这个概念，按旧行为让它照常建会话；真正的拒绝由服务端
 *      403 兜底，客户端绝不凭「字段缺失」把宿主自己的入口藏起来。
 *
 * `sessions.list` 与它无关：能看列表不等于能建会话。这条注释就是那次
 * 「用错能力位」的回归钉子。
 *
 * Pure + dependency-free so the node tests can import it directly.
 */

/** `/api/info.capabilities` entry that grants 「新建会话」. */
export const SESSION_CREATE_CAPABILITY = 'sessions.create';

/**
 * §43 policy-snapshot sentinel: always `allow`, so its presence proves the
 * capabilities array is an **effective policy snapshot** rather than the old
 * feature list (which never carried `info.read`).
 */
export const POLICY_SNAPSHOT_CAPABILITY = 'info.read';

/** Does this daemon publish an effective §43 policy snapshot? */
export function hasPolicySnapshot(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(POLICY_SNAPSHOT_CAPABILITY);
}

/**
 * May this client create a session? See the compatibility list in the header.
 *
 * `false` is a hard UI answer: the entries are **not rendered** (no button that
 * only reveals a 403 after a click). The store re-checks it before `POST`, so a
 * stale command path cannot leak a request either.
 */
export function canCreateSession(capabilities: unknown): boolean {
  if (!Array.isArray(capabilities)) return true;
  if (capabilities.includes(SESSION_CREATE_CAPABILITY)) return true;
  return !hasPolicySnapshot(capabilities);
}
