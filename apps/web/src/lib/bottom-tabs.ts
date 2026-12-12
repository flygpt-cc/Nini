/**
 * Bottom tab bar — the console's three destinations on a narrow window.
 *
 *   对话 (chat)          the console as it is today: sessions · conversation · panel
 *   娱乐 (entertainment) the 8 built-in games: home / cost sheet / run (T772)
 *   创作 (creation)      skeleton only: an empty state, no data, no requests
 *
 * Pure module: no React, no DOM, so the node test imports it directly.
 *
 * **Desktop is untouched.** The bar only exists below `NARROW_QUERY`; above it
 * `effectiveTab()` reports 对话 no matter what was tapped earlier, so a window
 * widened back to ≥901px never renders the entertainment page or the empty pane
 * and keeps the three-column layout byte-identical to the pre-change console.
 */

export type TabId = 'chat' | 'entertainment' | 'creation';

export interface TabSpec {
  id: TabId;
  /** i18n key — the same name the mobile app uses. */
  labelKey: string;
  /** Monochrome glyph: the console has no icon asset pipeline. */
  glyph: string;
  /** `data-testid` of the tab button. */
  testID: string;
}

/** Display order, left to right (same as the phone). */
export const TABS: readonly TabSpec[] = [
  { id: 'chat', labelKey: 'tabs.chat', glyph: '◎', testID: 'bottom-tab-chat' },
  {
    id: 'entertainment',
    labelKey: 'tabs.entertainment',
    glyph: '◆',
    testID: 'bottom-tab-entertainment',
  },
  { id: 'creation', labelKey: 'tabs.creation', glyph: '◇', testID: 'bottom-tab-creation' },
];

/** 对话 is the landing tab — the only working surface in this version. */
export const DEFAULT_TAB: TabId = 'chat';

/**
 * The narrow breakpoint, in the **same** units as the stylesheet's
 * `@media (max-width: 900px)` block: one number, two consumers (CSS draws the
 * bar, this decides whether a pane may stand in front of the console).
 */
export const NARROW_QUERY = '(max-width: 900px)';

export function isTabId(value: unknown): value is TabId {
  return value === 'chat' || value === 'entertainment' || value === 'creation';
}

/**
 * `?tab=…` deep link (T772). A valid tab id wins; **anything else falls back to
 * the first tab (对话)** — an old link, a typo and no query at all behave the
 * same. Read once on mount, never consulted again (switching stays local state).
 */
export function tabFromQuery(search: string): TabId {
  const value = new URLSearchParams(search).get('tab');
  return isTabId(value) ? value : DEFAULT_TAB;
}

/**
 * The URL to write back when the user switches tabs (`replaceState`, no history
 * entry). 对话 is the default, so it drops the parameter instead of spelling it.
 * Returns only path + query + hash, which is what `replaceState` wants.
 */
export function tabQueryUrl(href: string, tab: TabId): string {
  const url = new URL(href);
  if (tab === DEFAULT_TAB) url.searchParams.delete('tab');
  else url.searchParams.set('tab', tab);
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The tab actually in front: wide windows are pinned to 对话. */
export function effectiveTab(tab: TabId, narrow: boolean): TabId {
  return narrow ? tab : DEFAULT_TAB;
}

export interface BlankPane {
  id: Exclude<TabId, 'chat'>;
  /** Tab label key, for the panel's accessible name. */
  labelKey: string;
  glyph: string;
  titleKey: string;
  bodyKey: string;
}

/**
 * The empty pane that stands in front of the console (or `null` for 对话).
 * Only ever non-null on a narrow window — that is the zero-change guarantee.
 *
 * **娱乐 is no longer a skeleton** (T772): it renders the real home/run pages
 * (`EntertainmentPane`), so it has no blank pane. 创作 is still the skeleton.
 */
export function blankPane(active: TabId): BlankPane | null {
  if (active !== 'creation') return null;
  const spec = TABS.find((tab) => tab.id === active);
  if (!spec) return null;
  return {
    id: 'creation',
    labelKey: spec.labelKey,
    glyph: spec.glyph,
    titleKey: 'creation.empty.title',
    bodyKey: 'creation.empty.body',
  };
}
