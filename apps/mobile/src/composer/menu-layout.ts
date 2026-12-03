/**
 * Composer menu geometry + keyboard avoidance (pure, unit-tested).
 *
 * The bug this replaces (2026-12-03, screenshot from the user): the `/` sheet
 * was a fixed `maxHeight: 264` block stacked above the composer. The chat pane
 * is a flex column whose bottom edge is lifted by the keyboard inset, so once
 * the header + a 264pt sheet + the composer exceeded that box, the *composer*
 * was the part pushed out — straight under the software keyboard (worse with a
 * Chinese 9-key keyboard, which is ~380pt tall including the candidate bar).
 *
 * So the sheet height is no longer a constant: it is whatever is left over
 *
 *   available = paneHeight - keyboardInset - topHeight - bottomHeight - safeArea
 *
 * clamped into `[MENU_MIN_HEIGHT, MENU_MAX_HEIGHT]`, and never allowed to take
 * space the composer needs (`min(clamp(...), available)`). Measurements come
 * from `onLayout` on the three bands of the screen (top chrome, composer block,
 * pane), so rotation / iPad Split View / a taller keyboard all recompute.
 *
 * The five-row cap and the 38pt row are layout constants, not styling choices:
 *
 *   caption 20 + 5 × 38 = 210 = MENU_MAX_HEIGHT
 *
 * Pure module: no React, no `react-native` import, so a node test can compile
 * and import exactly what `ChatScreen` / `ComposerMenu` use.
 */

/** Touch row height inside the sheet (spec range 36–40). */
export const MENU_ROW_HEIGHT = 38;

/** Rows visible before the sheet scrolls. */
export const MENU_ROWS_VISIBLE = 5;

/** The 10pt micro caption above the rows (`命令 · 继续输入筛选`). */
export const MENU_CAPTION_HEIGHT = 20;

/** Never shrink the sheet below this while there is room for it. */
export const MENU_MIN_HEIGHT = 120;

/** Caption + five rows. */
export const MENU_MAX_HEIGHT = MENU_CAPTION_HEIGHT + MENU_ROW_HEIGHT * MENU_ROWS_VISIBLE;

/** Gap between the sheet and the composer, so the panel reads as floating. */
export const MENU_GAP = 6;

/** Shorter than caption + one row is not worth painting: hide the sheet. */
export const MENU_USABLE_HEIGHT = MENU_CAPTION_HEIGHT + MENU_ROW_HEIGHT;

/**
 * Transcript rows that must stay visible when the keyboard is up. The composer
 * is the fixed bottom anchor; the chrome above it (approval cards, the relay
 * line) is allowed to scroll instead of pushing the input under the keyboard.
 */
export const MIN_TRANSCRIPT_HEIGHT = 72;

/** Widest the sheet may get, so it never spans a whole iPad. */
export const MENU_MAX_WIDTH = 520;

/** Side inset on a phone; the sheet lines up with the input field. */
export const MENU_GUTTER = 12;

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** `value` pulled into `[min, max]`; NaN → `min`. */
export function clamp(value: number, min: number, max: number): number {
  const v = finite(value);
  if (v <= min) return min;
  if (v >= max) return max;
  return v;
}

/**
 * Heights the sheet is allowed to occupy: the plain `clamp(120, available, 210)`
 * from the design. Monotonic, and NaN degrades to the floor rather than a NaN
 * style. On its own this still allows the sheet to cover the composer when the
 * pane is tiny — `sheetMaxHeight` is the variant the screen uses.
 */
export function menuMaxHeight(available: number): number {
  return clamp(available, MENU_MIN_HEIGHT, MENU_MAX_HEIGHT);
}

/**
 * The height the chat screen actually applies: the spec clamp, but never more
 * room than is left over, so "shrink the sheet first, never push the input
 * under the keyboard" holds even below the 120pt floor. `<= 0` → 0 (hide).
 */
export function sheetMaxHeight(available: number): number {
  const room = finite(available);
  if (room <= 0) return 0;
  return Math.min(menuMaxHeight(room), room);
}

/**
 * Width of the sheet for a pane width: the pane minus the 12pt gutter on each
 * side, capped at 520pt. 0 until the pane has been measured.
 */
export function menuWidth(paneWidth: number): number {
  const width = finite(paneWidth);
  if (width <= 0) return 0;
  return Math.min(MENU_MAX_WIDTH, Math.max(0, width - MENU_GUTTER * 2));
}

/**
 * Height the sheet needs for `rows` rows (caption + rows), capped at the
 * five-row maximum. Used to size the panel to its content instead of always
 * painting 210pt of empty space above one row.
 */
export function menuHeight(rows: number): number {
  const count = clamp(finite(rows), 0, MENU_ROWS_VISIBLE);
  return Math.round(MENU_CAPTION_HEIGHT + MENU_ROW_HEIGHT * count);
}

/**
 * The panel's `maxHeight` for a budget: whole rows only.
 *
 * A 147pt budget would otherwise clip the fourth row through its middle, which
 * reads as a rendering bug; snapped it becomes caption + 3 × 38 = 134 and the
 * clean edge reads as "the list scrolls". 0 = not worth rendering.
 */
export function sheetPanelMaxHeight(budget: number): number {
  const available = finite(budget);
  if (available < MENU_USABLE_HEIGHT) return 0;
  const rows = clamp(
    Math.floor((available - MENU_CAPTION_HEIGHT) / MENU_ROW_HEIGHT),
    1,
    MENU_ROWS_VISIBLE,
  );
  return Math.min(MENU_CAPTION_HEIGHT + MENU_ROW_HEIGHT * rows, Math.floor(available));
}

export interface ComposerStackInput {
  /**
   * Height of the box the composer lives in, in the same units as
   * `keyboardInset` — i.e. the chat pane, which is the window minus the shell
   * chrome above it. Measured with `onLayout`, never assumed.
   */
  paneHeight: number;
  /** Keyboard overlap from `useKeyboardInset` (0 when hidden / floating). */
  keyboardInset: number;
  /** Measured header + error/notice banners above the list. */
  topHeight: number;
  /**
   * Measured composer block: permission bar + relay hint + notice + input row
   * (its padding already includes the home-indicator inset).
   */
  bottomHeight: number;
  /** Extra chrome the caller wants reserved; 0 for the chat screen. */
  safeArea?: number;
  /** Rows the open sheet is about to show (0 = no sheet). */
  rows?: number;
}

export interface ComposerStack {
  /** Space left for the sheet, in points (may be negative). */
  available: number;
  /** `maxHeight` to hand to the sheet (0 = hide it). */
  menuMaxHeight: number;
  /** True when the sheet is worth rendering at this size. */
  showSheet: boolean;
  /** Sheet height incl. the 6pt gap; 0 when no sheet is shown. */
  sheetHeight: number;
  /** Bottom edge of the composer in pane coordinates = where the keyboard starts. */
  keyboardTop: number;
  /** Composer bottom after any overflow (== `keyboardTop` when it fits). */
  composerBottom: number;
  /** False when fixed chrome + sheet still overflow the box. */
  fits: boolean;
}

/**
 * Full stack solve for one frame.
 *
 * `composerBottom <= keyboardTop` is the invariant the acceptance test pins:
 * with the sheet height clamped to what is left over, the composer can never be
 * pushed under the keyboard, on a 393×852 phone with a 380pt keyboard just as
 * on a 375×667 one.
 */
export function composerLayout({
  paneHeight,
  keyboardInset,
  topHeight,
  bottomHeight,
  safeArea = 0,
  rows = 0,
}: ComposerStackInput): ComposerStack {
  const height = Math.max(0, finite(paneHeight));
  const inset = clamp(keyboardInset, 0, height);
  const top = Math.max(0, finite(topHeight));
  const bottom = Math.max(0, finite(bottomHeight));
  const reserved = Math.max(0, finite(safeArea));

  const available = height - inset - top - bottom - reserved;
  // The 6pt gap between sheet and composer comes out of the same budget.
  const room = available - MENU_GAP;
  const maxHeight = sheetMaxHeight(room);
  const showSheet = rows > 0 && maxHeight >= MENU_USABLE_HEIGHT;
  const sheetHeight = showSheet
    ? Math.min(menuHeight(rows), sheetPanelMaxHeight(maxHeight)) + MENU_GAP
    : 0;

  const box = height - inset;
  const stacked = top + sheetHeight + bottom;
  const overflow = Math.max(0, stacked - box);
  return {
    available,
    menuMaxHeight: maxHeight,
    showSheet,
    sheetHeight,
    keyboardTop: box,
    composerBottom: box + overflow,
    fits: overflow <= 0.5,
  };
}

export interface BottomChromeInput {
  /** Measured chat pane height (see `ComposerStackInput.paneHeight`). */
  paneHeight: number;
  keyboardInset: number;
  /** Measured header + banner band. */
  topHeight: number;
  /** Measured composer height only (the fixed anchor). */
  composerHeight: number;
  /** Rows of transcript to keep visible. */
  minTranscript?: number;
  /**
   * Chrome outside this scroll box that still eats the same budget — the §28
   * queue strip (0 when the queue is empty).
   */
  reserved?: number;
}

/**
 * Height budget for the scrollable chrome above the composer — approval cards,
 * the relay line, the command notice.
 *
 * A pending `write` approval is ~470pt tall (scope picker + explanation). On a
 * 375×667 phone with a 260pt keyboard that, plus header and composer, exceeds
 * the whole pane — the composer used to be pushed off screen entirely. The
 * composer is the fixed anchor, so the chrome scrolls instead.
 *
 * `null` = nothing measured yet, so the caller must not cap anything.
 */
export function chromeMaxHeight({
  paneHeight,
  keyboardInset,
  topHeight,
  composerHeight,
  minTranscript = MIN_TRANSCRIPT_HEIGHT,
  reserved = 0,
}: BottomChromeInput): number | null {
  const height = finite(paneHeight);
  const composer = finite(composerHeight);
  if (height <= 0 || composer <= 0) return null;
  const inset = clamp(keyboardInset, 0, height);
  const room =
    height - inset - Math.max(0, finite(topHeight)) - composer - Math.max(0, finite(reserved));
  return Math.max(0, room - Math.max(0, finite(minTranscript)));
}
