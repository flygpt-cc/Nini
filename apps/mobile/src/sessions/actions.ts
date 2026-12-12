/**
 * The session action set — one list, every menu (T702).
 *
 * Android's `Alert` renders **exactly three** buttons: `Libraries/Alert/Alert.js`
 * does `buttons.slice(0, 3)` and the rest are dropped *silently*. The Android
 * menu used to be 取消 · 置顶 · 重命名 · 删除, so the moment `/api/info`
 * advertised both `sessions.pin` and `sessions.rename` — the normal case on a
 * current daemon, since a missing per-agent map also counts as "keep the entry"
 * — 删除 became the fourth button and vanished with no error anywhere.
 *
 * The fix is structural, not a reorder: the Android menu is now a scrollable
 * sheet (`components/SessionActionSheet.tsx`) rendered from this list, so the
 * number of actions no longer maps onto a fixed number of native buttons.
 * Whatever this function returns is on screen, however many rows that is.
 *
 * The invariants the sheet relies on:
 *
 *   1. 删除 is **unconditional**. It is not gated by `/api/info`, not by the
 *      per-agent map, not by anything that can fail to load: a capability bit
 *      the app cannot read may only ever *add* entries, never remove the one
 *      that gets a row back to the user;
 *   2. 置顶 / 取消置顶 needs the daemon bit *and* this row's agent bit
 *      (`sessions.pin`, ADR-0006), and the label flips on `pinned_at`;
 *   3. 重命名 needs the same pair (`sessions.rename`, contract §35);
 *   4. the list is returned whole — no `slice`, no length cap. The cancel row
 *      is chrome ({@link sessionMenuRows}), not an action, so an "N actions"
 *      menu is N+1 rows and the sheet scrolls.
 *
 * Pure on purpose (no React, no `react-native`): `scripts/session-actions.test.mjs`
 * compiles it with `tsc` and drives the matrix (capabilities on / off / unknown
 * / sub-session) plus the "no truncation" rule at the row layer.
 */

import { t } from '../i18n';
import { hasAgentCap, sessionAgent, type AgentCapsCatalogue } from './agentCaps';
import { pinActionFor } from './pin';

/** Every row the menu can offer besides 取消. */
export type SessionActionKind = 'pin' | 'unpin' | 'rename' | 'delete';

export interface SessionAction {
  kind: SessionActionKind;
  /** Already localized (`t(...)`), so the sheet never switches on `kind`. */
  label: string;
  /** Only 删除 is destructive; the sheet paints it in the error ink. */
  destructive: boolean;
  /** The sheet row id — also the `resource-id` `uiautomator dump` shows. */
  testID: string;
}

export interface SessionActionInput {
  /** The row: `pinned_at` picks pin vs. unpin, `agent` picks the cap map. */
  session: { pinned_at?: unknown; agent?: unknown };
  /** `/api/info.capabilities` advertises `sessions.pin`. */
  canPin: boolean;
  /** `/api/info.capabilities` advertises `sessions.rename`. */
  canRename: boolean;
  /** `GET /api/agents`; `null` / missing ⇒ unknown ⇒ keep the entry visible. */
  agents?: AgentCapsCatalogue | null;
}

/** 取消 — chrome, always the last row, never counted as an action. */
export const CANCEL_TEST_ID = 'session-action-cancel';

const ROW_TEST_ID = 'session-action-';

function row(kind: SessionActionKind): SessionAction {
  switch (kind) {
    case 'pin':
      return { kind, label: t('session.pin'), destructive: false, testID: `${ROW_TEST_ID}pin` };
    case 'unpin':
      return { kind, label: t('session.unpin'), destructive: false, testID: `${ROW_TEST_ID}unpin` };
    case 'rename':
      return { kind, label: t('session.rename'), destructive: false, testID: `${ROW_TEST_ID}rename` };
    case 'delete':
      return {
        kind,
        label: t('session.delete'),
        destructive: true,
        testID: `${ROW_TEST_ID}delete`,
      };
  }
}

/**
 * The menu for one row, in display order: [置顶|取消置顶] · [重命名] · 删除.
 *
 * 删除 is pushed unconditionally and last (see the file header, invariant 1).
 */
export function sessionActionsFor(input: SessionActionInput): SessionAction[] {
  const { session, canPin, canRename, agents } = input;
  const agent = sessionAgent(session);
  const actions: SessionAction[] = [];

  const pin = pinActionFor(session, canPin && hasAgentCap(agents, agent, 'sessions.pin'));
  if (pin) actions.push(row(pin));

  if (canRename && hasAgentCap(agents, agent, 'sessions.rename')) actions.push(row('rename'));

  actions.push(row('delete'));
  return actions;
}

/** A row the sheet paints: an action, or the trailing 取消. */
export interface SessionMenuRow {
  kind: SessionActionKind | 'cancel';
  label: string;
  destructive: boolean;
  testID: string;
}

/**
 * Map the actions onto rows, appending 取消.
 *
 * Deliberately a `map` and nothing else: an earlier Android bug was a *cap*
 * (`Alert`'s three buttons), so the one thing this may never do is shorten the
 * list. `length === actions.length + 1`, always.
 */
export function sessionMenuRows(actions: readonly SessionAction[]): SessionMenuRow[] {
  return [
    ...actions.map((action) => ({
      kind: action.kind as SessionMenuRow['kind'],
      label: action.label,
      destructive: action.destructive,
      testID: action.testID,
    })),
    {
      kind: 'cancel',
      label: t('action.cancel'),
      destructive: false,
      testID: CANCEL_TEST_ID,
    },
  ];
}

/** The 取消 row (already localized); exported for the sheet's footer. */
export function cancelRow(): SessionMenuRow {
  return sessionMenuRows([])[0];
}
