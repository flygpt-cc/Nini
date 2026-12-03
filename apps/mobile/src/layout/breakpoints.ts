/**
 * iPad layout breakpoints (pure, unit-tested).
 *
 * The split layout is chosen from the **window width**, never from a device
 * model: an iPad Pro 13" in portrait (1024pt), an iPad in landscape (1366pt),
 * an iPadOS 26 resizable window at 1/3 and an iPad split-view pane all take the
 * same code path. Below `SPLIT_MIN_WIDTH` the app keeps the single-column
 * phone layout that shipped before this change.
 *
 *   700 ───────────────────────────────────────────►
 *   0 ────────── 699 │ 700 … 1366 (and wider)
 *   single column    │ sidebar 300–320pt + chat
 *
 * `sidebarWidth` is clamped rather than proportional-only so the sidebar keeps
 * a readable row (title + status + time) at exactly 700pt, and never grows
 * past 320pt on an external display.
 */

/** Window width at which the two-column layout starts (inclusive). */
export const SPLIT_MIN_WIDTH = 700;

/** Narrowest sidebar: still fits a 2-line session row at 700pt windows. */
export const SIDEBAR_MIN_WIDTH = 300;

/** Widest sidebar: beyond this it stops being a rail and becomes a page. */
export const SIDEBAR_MAX_WIDTH = 320;

/** Collapsed rail on iPad (icons only). */
export const SIDEBAR_COLLAPSED_WIDTH = 56;

/** Preferred share of the window before clamping into [min, max]. */
const SIDEBAR_RATIO = 0.26;

export type LayoutMode = 'single' | 'split';

export interface Layout {
  mode: LayoutMode;
  /** Sidebar width in points; 0 in single mode. */
  sidebarWidth: number;
  /** True when the user collapsed the sidebar (only meaningful in split mode). */
  collapsed: boolean;
  /** True when the sidebar should be rendered. */
  showSidebar: boolean;
}

function finiteWidth(width: number): number {
  return Number.isFinite(width) && width > 0 ? width : 0;
}

/** `width >= 700` → two columns, anything narrower → single column. */
export function layoutMode(width: number): LayoutMode {
  return finiteWidth(width) >= SPLIT_MIN_WIDTH ? 'split' : 'single';
}

/**
 * Sidebar width for a given window. Collapsed always wins; otherwise the
 * preferred 26% share is clamped to [300, 320].
 */
export function sidebarWidth(width: number, collapsed = false): number {
  const w = finiteWidth(width);
  if (w < SPLIT_MIN_WIDTH) return 0;
  if (collapsed) return Math.min(SIDEBAR_COLLAPSED_WIDTH, w);
  const preferred = Math.round(w * SIDEBAR_RATIO);
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, preferred));
}

/** Everything the shell needs from one window width + the collapse preference. */
export function resolveLayout(width: number, collapsed = false): Layout {
  const mode = layoutMode(width);
  const showSidebar = mode === 'split';
  return {
    mode,
    sidebarWidth: showSidebar ? sidebarWidth(width, collapsed) : 0,
    collapsed: showSidebar && collapsed,
    showSidebar,
  };
}

/**
 * Width left for the conversation pane once the sidebar takes its share.
 * Exported so tests can pin "no horizontal overflow at 700pt".
 */
export function contentWidth(width: number, collapsed = false): number {
  return Math.max(0, finiteWidth(width) - sidebarWidth(width, collapsed));
}
