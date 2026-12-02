/**
 * "Who decided this permission" wording (contract §21).
 *
 * Before §21 a timeout was published as `by="cli"`, so the console claimed the
 * local CLI had denied a request the user never saw. Timeouts now arrive as
 * `{decision:"deny", by:"system", reason:"timeout"}` and must read as
 * 「系统超时拒绝」 — never as a human/client approval.
 *
 * Kept dependency-free so the semantics can be asserted by a plain node test
 * (`apps/web/scripts/permission-label.test.mjs`) as well as through the UI e2e.
 */

export type Verdict = 'allow' | 'deny';

/** Short label for the deciding party (used in toasts / records). */
export function decidedByLabel(by: string | undefined): string {
  const value = (by ?? '').trim();
  switch (value) {
    case 'web':
      return 'web';
    case 'mobile':
      return 'mobile';
    case 'cli':
      return 'cli';
    case 'system':
      return '系统';
    default:
      return value || '未知审批方';
  }
}

/** Full verdict phrase: 「系统超时拒绝」 / 「web 允许」 / 「mobile 拒绝」. */
export function permissionVerdict(by: string | undefined, decision: Verdict, reason?: string): string {
  if (by === 'system') {
    if (reason === 'timeout') return '系统超时拒绝';
    if (reason === 'client_lost') return '系统拒绝（客户端已断开）';
    if (reason === 'policy') return '系统拒绝（策略）';
    return decision === 'allow' ? '系统允许' : '系统拒绝';
  }
  return `${decidedByLabel(by)} ${decision === 'allow' ? '允许' : '拒绝'}`;
}

/** One-line record text, e.g. `权限「删除 tmp」系统超时拒绝`. */
export function permissionRecordText(
  title: string,
  by: string | undefined,
  decision: Verdict,
  reason?: string,
): string {
  const name = title || '该操作';
  return `权限「${name}」${permissionVerdict(by, decision, reason)}`;
}
