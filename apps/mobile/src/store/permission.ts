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

/**
 * Display name for the tool an approval is about.
 *
 * `external_path` is a *pseudo-tool* (contract §21.1): the service asks it before
 * a tool leaves the workspace. The wire keeps that identifier (scope grants send
 * it back verbatim), but the bar showed 「本会话对 external_path 允许」, which
 * explains nothing to a person reading it. Only the label is translated.
 */
export function permissionToolLabel(tool?: string): string {
  const value = (tool ?? '').trim();
  if (value === 'external_path') return t('mobile.permission.tool.externalPath');
  return value || 'tool';
}

/** `reason` → user-facing sentence. */
export function systemPermissionText(reason?: string): string {
  switch (reason) {
    case 'timeout':
      return t('mobile.permission.system.timeout');
    case 'client_lost':
      return t('mobile.permission.system.clientLost');
    case 'policy':
      return t('mobile.permission.system.policy');
    case 'no_approval_channel':
      return t('mobile.permission.system.noChannel');
    case 'restart':
      // T950: a boot sweep closed a pending approval; say why it vanished.
      return t('mobile.permission.system.restart');
    default:
      return t('mobile.permission.system.default');
  }
}

/** True when the decision came from the system rather than a client. */
export function isSystemDecision(by?: string): boolean {
  return by === 'system';
}

/** T1242: true when a person replied in an external TUI/desktop, not a Nini client. */
export function isExternalDecision(by?: string): boolean {
  return by === 'external';
}

/** T1242: wording for an external-TUI reply (allow/deny), distinct from system. */
export function externalPermissionText(decision?: string): string {
  return decision === 'allow'
    ? t('mobile.permission.external.allow')
    : t('mobile.permission.external.deny');
}

/**
 * T1029: a host approval releases the *next* attempt (there is no waiter for
 * the refused call), so the resolved event carries `retry: true`. The wording
 * matches the service's `message` / `message_en`.
 */
export function retryPermissionText(): string {
  return t('mobile.permission.retry');
}

/**
 * T1143: is this connection a paired visitor? `member` / `admin` are guests; a
 * pre-`actor_role` relay connection is one too; the host is not.
 */
export function isGuestConnection(
  actorRole: unknown,
  transport?: string | null,
  effectiveSource?: unknown,
): boolean {
  // T1304: a host-level paired guest (`nini pair --host`) keeps actor_role
  // "admin" but has `effective.source = "host"`, so it is the host.
  if (effectiveSource === 'host') return false;
  if (actorRole === 'member' || actorRole === 'admin') return true;
  const roleKnown = actorRole !== undefined && actorRole !== null && actorRole !== '';
  return !roleKnown && transport === 'relay';
}

/**
 * T1143: a guest cannot settle a host-only ask — the bar shows a waiting state
 * instead of action buttons that could only answer 403.
 */
export function waitsForHost(
  hostOnly: unknown,
  actorRole: unknown,
  transport?: string | null,
  effectiveSource?: unknown,
): boolean {
  return hostOnly === true && isGuestConnection(actorRole, transport, effectiveSource);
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
