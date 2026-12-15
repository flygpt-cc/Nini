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
