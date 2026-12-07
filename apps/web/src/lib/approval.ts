/**
 * §4 `approved` token (second-round review, decision 3).
 *
 * A **human** approval leaves a trace on the tool part it authorised, so a
 * `denied` (a tool state) and an `allow` (previously nothing) are symmetric.
 * The mark lives on `ToolState.approved` and is rendered:
 *
 *   1. as a badge on the expanded single tool row (`已批准 · 本轮`), and
 *   2. as a secondary run-summary segment (`· 1 次批准`), never a block.
 *
 * Cold start degrades on purpose: the service only exposes
 * `POST /api/permissions/{id}` with no history read route, so the mark is
 * in-memory for the current session and disappears after reload (§4.2). No new
 * interface is added for it — do not "fix" this by inventing one.
 */

import type { PermissionScope } from './types';

/** Token name of this state (closed vocabulary, §4). */
export const APPROVED_TOKEN = 'approved';

/** Icon shared by the three surfaces (§4: single glyph per state). */
export const APPROVED_ICON = '✓';

/** Scope → copy key. `once` is the safe fallback for an unknown/absent scope. */
const KEY_BY_SCOPE: Record<PermissionScope, string> = {
  once: 'chat.approved.once',
  turn: 'chat.approved.turn',
  session: 'chat.approved.session',
};

/** `once|turn|session` → i18n key; `undefined` → `null` (nothing to draw). */
export function approvalLabelKey(scope: PermissionScope | undefined | null): string | null {
  if (!scope) return null;
  return KEY_BY_SCOPE[scope] ?? KEY_BY_SCOPE.once;
}
