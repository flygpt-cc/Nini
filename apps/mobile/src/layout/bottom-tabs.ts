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
