import { t } from './i18n';

/**
 * Approval scopes (contract §23) — the console-side rules for *what* the UI is
 * allowed to send to `POST /api/permissions/{id}`.
 *
 * The service rejects an unknown scope with 422, so the UI must never invent
 * one: every body goes through {@link buildPermissionBody}, which drops the
 * scope unless it is one of `once | turn | session` and only sends `tool` for
 * a scoped allow. Kept dependency-free so the keyboard map and the body
 * builder can be asserted by a plain node test
 * (`apps/web/scripts/permission-scope.test.mjs`).
 */

export type PermissionScope = 'once' | 'turn' | 'session';

/** Order the UI renders them in (contract §23): once → turn → session. */
export const PERMISSION_SCOPES: readonly PermissionScope[] = ['once', 'turn', 'session'];

export function isPermissionScope(value: unknown): value is PermissionScope {
  return value === 'once' || value === 'turn' || value === 'session';
}

/** `tool="*"` means "every tool this turn" (contract §23). */
export const ALL_TOOLS = '*';

export interface PermissionResolution {
  decision: 'allow' | 'deny';
  scope: PermissionScope;
  /** Only present for a scoped allow; `*` = every tool. */
  tool?: string;
}

/**
 * Body for `POST /api/permissions/{id}`.
 *
 * `by` is the console's client kind; `scope`/`tool` are omitted for a deny (a
 * deny grants nothing) and `scope` is omitted for `once` so the wire shape a v1
 * service sees stays `{decision, by}`.
 */
export function buildPermissionBody(
  decision: 'allow' | 'deny',
  scope: PermissionScope,
  tool?: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = { decision, by: 'web' };
  if (decision !== 'allow') return body;
  // Never emit an out-of-contract scope; fall back to the safest (`once`).
  const safe: PermissionScope = isPermissionScope(scope) ? scope : 'once';
  if (safe === 'once') return body;
  body.scope = safe;
  if (tool) body.tool = tool;
  return body;
}

/** What the modal / bar should do for a keyboard event. */
export type PermissionKeyAction = 'allow-once' | 'allow-turn' | 'allow-turn-all' | 'deny' | 'close';

/**
 * Keyboard map, aligned with the CLI's `y / a / t / A`:
 *
 *   y → allow this one           (scope=once)
 *   t → allow this tool, turn    (scope=turn, tool=<name>)
 *   A → allow every tool, turn   (scope=turn, tool="*")  — Shift+A
 *   n → deny
 *   Esc → close the sheet (nothing decided)
 *
 * `a` without Shift is deliberately *not* a shortcut: the destructive
 * "everything this turn" must be an explicit Shift+A, never a stray keystroke.
 */
export function permissionKeyAction(key: string, shiftKey = false): PermissionKeyAction | null {
  if (key === 'Escape') return 'close';
  if (key === 'y' || key === 'Y') return 'allow-once';
  if (key === 'n' || key === 'N') return 'deny';
  if (key === 't' || key === 'T') return 'allow-turn';
  if (key === 'A') return 'allow-turn-all';
  if ((key === 'a' || key === 'A') && shiftKey) return 'allow-turn-all';
  return null;
}

/** 「已按本轮授权放行 bash」 — the quiet inline record of a policy approval. */
export function policyNoticeText(tool: string | undefined, scope: PermissionScope): string {
  const name = policyToolName(tool);
  if (scope === 'session') return t('approval.policyNotice.session', { tool: name });
  if (scope === 'turn') return t('approval.policyNotice', { tool: name });
  return t('approval.policyNotice.once', { tool: name });
}

/** Human name for the tool a grant covers (`*` = every tool). */
export function policyToolName(tool: string | undefined): string {
  return tool === ALL_TOOLS ? t('approval.toolAll') : tool || t('approval.toolFallback');
}

/**
 * The name of the grant a policy approval was served from — shared wording for
 * web / mobile / CLI / TUI: 本回合 / 本会话 / 本轮全部 / 单次.
 */
export function policyScopeName(tool: string | undefined, scope: PermissionScope): string {
  if (scope === 'turn' && tool === ALL_TOOLS) return t('approval.scopeName.all');
  if (scope === 'session') return t('approval.scopeName.session');
  if (scope === 'turn') return t('approval.scopeName.turn');
  return t('approval.scopeName.once');
}

/**
 * 「已按「本会话」授权自动放行 bash ×12」 — the aggregated summary row.
 *
 * One row per `(turn, tool)`: a granted scope can serve a dozen tool calls in a
 * single turn, and one line per event is what filled the transcript.
 */
export function policySummaryText(
  tool: string | undefined,
  scope: PermissionScope,
  count: number,
): string {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
  return t('approval.policyAuto', {
    scope: policyScopeName(tool, scope),
    tool: policyToolName(tool),
    count: n,
  });
}

/** 「bash ×5」 — the short form shown when the gutter is too narrow for the sentence. */
export function policyShortText(tool: string | undefined, count: number): string {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
  return t('approval.policyShort', { tool: policyToolName(tool), count: n });
}

/** 「本回合第 N 个审批」 (N = 1 for the first request of a turn). */
export function turnApprovalLabel(count: number): string {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
  return t('approval.turnCount', { n });
}
