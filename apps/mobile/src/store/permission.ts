/**
 * Wording for decisions the *service* makes on its own (contract §21).
 *
 * Before §21 a timeout was published as `by="cli"`, which looked like an
 * approval by the local CLI. It now arrives as
 * `{decision:"deny", by:"system", reason:"timeout"}` and the app must tell the
 * user the truth: nobody approved it, the system timed out.
 *
 * Dependency-free so it can be asserted by a plain node test
 * (`apps/mobile/scripts/permission-timeout.test.mjs`).
 */

/** `reason` → user-facing sentence. */
export function systemPermissionText(reason?: string): string {
  switch (reason) {
    case 'timeout':
      return '系统超时，已自动拒绝该操作';
    case 'client_lost':
      return '审批端已断开，系统已拒绝该操作';
    case 'policy':
      return '策略不允许，系统已拒绝该操作';
    default:
      return '系统已处理该审批';
  }
}

/** True when the decision came from the system rather than a client. */
export function isSystemDecision(by?: string): boolean {
  return by === 'system';
}

/**
 * Contract §23: the service served an approval from the scope table the user
 * already granted this turn/session. It is *not* a rejection and needs no tap —
 * the phone just shows a one-line notice instead of the approval bar.
 *
 *   「已按本轮授权放行 bash」 / 「已按本会话授权放行 bash」
 */
export function policyPermissionText(tool?: string, scope?: string): string {
  const name = tool === '*' ? '全部工具' : tool || '该操作';
  if (scope === 'session') return `已按本会话授权放行 ${name}`;
  if (scope === 'turn') return `已按本轮授权放行 ${name}`;
  return `已按授权放行 ${name}`;
}
