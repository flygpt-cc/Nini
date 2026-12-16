/**
 * "Who decided this permission" wording (contract §21).
 *
 * Before §21 a timeout was published as `by="cli"`, so the console claimed the
 * local CLI had denied a request the user never saw. Timeouts now arrive as
 * `{decision:"deny", by:"system", reason:"timeout"}` and must read as
 * 「系统超时拒绝」 — never as a human/client approval.
 *
 * Kept dependency-free (only `./i18n`, which is itself dependency-free) so the
 * semantics can be asserted by a plain node test
 * (`apps/web/scripts/permission-label.test.mjs`) as well as through the UI e2e.
 */

import { t } from './i18n';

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
    case 'external':
      // T1242: a reply made in an external TUI/desktop — a person, not the system.
      return t('permission.by.external');
    case 'system':
      return t('permission.by.system');
    default:
      return value || t('error.unknown');
  }
}

/**
 * Display name for the tool an approval is about.
 *
 * `external_path` is a *pseudo-tool* (contract §21.1): the service asks it before
 * a tool leaves the workspace. It is sent on the wire under that name — the
 * scope grants use it too — but showing the raw identifier made the dialog read
 * 「本会话对 external_path 允许」, which explains nothing. Only the *label* is
 * translated; `scope` grants keep sending the raw value.
 */
export function permissionToolLabel(tool: string | undefined): string {
  const value = (tool ?? '').trim();
  if (value === 'external_path') return t('permission.tool.externalPath');
  return value || 'tool';
}

/** Full verdict phrase: 「系统超时拒绝」 / 「web 允许」 / 「mobile 拒绝」. */
export function permissionVerdict(
  by: string | undefined,
  decision: Verdict,
  reason?: string,
): string {
  if (by === 'system') {
    if (reason === 'timeout') return t('approval.timeout');
    if (reason === 'client_lost') return t('permission.system.clientLost');
    if (reason === 'policy') return t('permission.system.policy');
    if (reason === 'no_approval_channel') return t('permission.system.noChannel');
    // T950: a restart sweeps pending approvals to `deny/system`; without this
    // branch the user only saw the generic 「系统拒绝」 and could not tell why.
    if (reason === 'restart') return t('permission.system.restart');
    return decision === 'allow' ? t('permission.system.allow') : t('permission.system.deny');
  }
  return t(decision === 'allow' ? 'permission.verdict.allow' : 'permission.verdict.deny', {
    by: decidedByLabel(by),
  });
}

/** One-line record text, e.g. `权限「删除 tmp」系统超时拒绝`. */
export function permissionRecordText(
  title: string,
  by: string | undefined,
  decision: Verdict,
  reason?: string,
): string {
  return t('permission.record', {
    name: title || t('permission.nameFallback'),
    verdict: permissionVerdict(by, decision, reason),
  });
}

/**
 * T1029: a host approval releases the *next* attempt (there is no waiter for
 * the refused call), so the resolved event carries `retry: true`. The local
 * wording is identical to the service's `message` / `message_en`.
 */
export function retryApprovalText(): string {
  return t('permission.retry');
}

/**
 * T1143: is this connection a paired visitor? Same rule as the echo notice
 * (T1284): `member` / `admin` are guests, and a pre-`actor_role` relay
 * connection is one too; the host is not.
 */
export function isGuestConnection(
  actorRole: unknown,
  connectionMode?: string | null,
  effectiveSource?: unknown,
): boolean {
  // T1304: a host-level paired guest (`nini pair --host`) keeps actor_role
  // "admin" but has `effective.source = "host"`, so it is the host.
  if (effectiveSource === 'host') return false;
  if (actorRole === 'member' || actorRole === 'admin') return true;
  const roleKnown = actorRole !== undefined && actorRole !== null;
  return !roleKnown && connectionMode === 'relay';
}
