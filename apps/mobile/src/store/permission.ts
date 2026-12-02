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

import { t } from '../i18n';

/** `reason` → user-facing sentence. */
export function systemPermissionText(reason?: string): string {
  switch (reason) {
    case 'timeout':
      return t('mobile.permission.system.timeout');
    case 'client_lost':
      return t('mobile.permission.system.clientLost');
    case 'policy':
      return t('mobile.permission.system.policy');
    default:
      return t('mobile.permission.system.default');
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
 *   「已按「本回合」授权自动放行 bash ×12」
 *
 * `count` folds repeated approvals of the same tool in one turn: the phone must
 * not show the same sentence a dozen times.
 */
export function policyPermissionText(tool?: string, scope?: string, count = 1): string {
  const name = tool === '*' ? t('approval.toolAll') : tool || t('approval.toolFallback');
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
  const scopeName =
    scope === 'session'
      ? t('approval.scopeName.session')
      : scope === 'turn'
        ? tool === '*'
          ? t('approval.scopeName.all')
          : t('approval.scopeName.turn')
        : t('approval.scopeName.once');
  return t('approval.policyAuto', { scope: scopeName, tool: name, count: n });
}
