/**
 * Bottom tab bar — the three permanent destinations of the phone shell.
 *
 *   对话 (chat)          the existing screen stack: session list ↔ conversation
 *   娱乐 (entertainment) skeleton only: an empty state, no data, no requests
 *   创作 (creation)      skeleton only: an empty state, no data, no requests
 *
 * Pure module: no React, no `react-native` import, so the node test compiles it
 * directly with `tsc` (same seam as `layout/topbar.ts` / `layout/breakpoints.ts`).
 *
 * The **one** rule this file owns is "hidden, never unmounted": the panes are
 * all rendered once and the inactive ones only lose layout (`display: none`).
 * Unmounting instead would reset the session list's scroll offset and drop the
 * open conversation every time the user visits 娱乐 and comes back — the user
 * asked for the opposite (2026-12-11: 切换 tab 不能丢状态).
 */

export type TabId = 'chat' | 'entertainment' | 'creation';

/**
 * Every screen the phone shell can stand on.
 *
 * Owned here — not in `App.tsx` — so the app chrome rule below and the shell's
 * `Screen` union have **one** source of string literals: the shell derives its
 * union from this type (`App.tsx`'s `ScreenPayloads` map is keyed by it), so adding
 * a screen is a compile error everywhere the chrome decision is made.
 *
 *   sessions   the session list — the 对话 tab's root (a list page)
 *   chat       one conversation (a detail page)
 *   files /    tools of the open session (detail pages)
 *   terminal
 *   share      share preview — what a recipient sees after POST /api/share
 *              (a detail page of the chat stack)
 *   settings   the full-screen settings page (a detail page)
 *   connect    pairing / connect — no shell at all, no tabs to switch
 */
export type ScreenName =
  | 'connect'
  | 'sessions'
  | 'chat'
  | 'files'
  | 'media'
  | 'terminal'
  | 'share'
  | 'settings';

export interface TabSpec {
  id: TabId;
  /** i18n key — byte-identical to the console's key of the same name. */
  labelKey: string;
  /** Monochrome glyph: the app has no icon font or image pipeline. */
  glyph: string;
  /** iOS accessibilityIdentifier / Android view tag (RN `testID`). */
  testID: string;
}

/** Display order, left to right. */
export const TABS: readonly TabSpec[] = [
  { id: 'chat', labelKey: 'tabs.chat', glyph: '◎', testID: 'bottom-tab-chat' },
  { id: 'entertainment', labelKey: 'tabs.entertainment', glyph: '◆', testID: 'bottom-tab-entertainment' },
  { id: 'creation', labelKey: 'tabs.creation', glyph: '◇', testID: 'bottom-tab-creation' },
];

/** 对话 is the landing tab: the app's only working surface in this version. */
export const DEFAULT_TAB: TabId = 'chat';

/** `testID` of the bar itself (one per shell). */
export const TABS_TEST_ID = 'bottom-tabs';

export function isTabId(value: unknown): value is TabId {
  return value === 'chat' || value === 'entertainment' || value === 'creation';
}

/** The spec for a tab id, or `undefined` for a corrupt persisted value. */
export function tabById(id: TabId): TabSpec | undefined {
  return TABS.find((tab) => tab.id === id);
}

/**
 * `display` for one pane. Inactive panes keep their whole subtree mounted and
 * only drop out of layout, so returning to 对话 finds the same list instance
 * (rows, selection and scroll offset intact).
 */
export function paneDisplay(active: boolean): 'flex' | 'none' {
  return active ? 'flex' : 'none';
}

/** Exactly one pane is in front at a time — the selected tab's. */
export function visiblePanes(active: TabId): Record<TabId, boolean> {
  return {
    chat: active === 'chat',
    entertainment: active === 'entertainment',
    creation: active === 'creation',
  };
}

/**
 * Does the shell draw its app chrome — the top `ConnectionBar` and the bottom
 * three-tab bar — for this screen?
 *
 * The user's rule (2026-12-11 + T1332): the chrome belongs **only to the three
 * list pages** (对话 tab 的会话列表 · 娱乐首页 · 创作首页). Walking into any
 * detail page hands the whole screen to that page: no top bar, no bottom bar.
 * The detail page already owns the way back (its own header `onBack`, plus the
 * edge swipe / Android back key via `DetailBack`), so nothing is orphaned —
 * and because this is a pure function of `(tab, screen, paneDetail)`, coming
 * back to the list brings the chrome back on its own; there is no "chrome
 * hidden" flag to remember to reset.
 *
 * T1332 closed two gaps in the first version of the rule:
 *
 *   - **iPad / wide windows (`splitView`)**: the sidebar may stay, but the top
 *     bar and bottom tabs must not render on a detail page there either. The
 *     old `if (splitView) return true` kept the bars on every screen.
 *   - **娱乐 / 创作**: these tabs are no longer "skeletons with no navigation".
 *     Their home screens are list pages; their internal flows (entertainment
 *     confirm / run / replay, creation new / work / run) are detail pages. The
 *     caller passes `paneDetail = true` when the active pane is in such a flow.
 *
 * `paneDetail` only means something for the active entertainment / creation
 * pane; the 对话 tab ignores it (chat's own screen stack says `sessions` vs
 * detail). The caller passes the *active* pane's flag, so a hidden pane's stale
 * internal flow can never affect the visible tab.
 */
export function showsAppChrome(active: TabId, screen: ScreenName, paneDetail = false): boolean {
  // The connect screen predates the tab shell and has neither bar.
  if (screen === 'connect') return false;
  // 对话: the bars exist on the list, and only on the list (all widths).
  if (active === 'chat') return screen === 'sessions';
  // 娱乐 / 创作: home (list) keeps the bars, an internal detail flow hides them.
  return !paneDetail;
}
