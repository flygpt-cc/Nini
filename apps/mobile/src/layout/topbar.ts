/**
 * Top bar geometry (pure, unit-tested).
 *
 * One row on every width. What changes at `SPLIT_MIN_WIDTH` is only *what may
 * be shown*, never the row count:
 *
 *   phone  (< 700)  dot + Online · model chip · ⋯           (50pt)
 *   iPad  (>= 700)  dot + Online · Direct · HTTP · server … chip · ⋯   (52pt)
 *
 * The phone drops the transport badge, the `nini-service · http://…` subtitle
 * and the 44pt appearance button; those all move into the `⋯` details sheet.
 * The model chip is clamped so `padding + dot + status + chip + menu` can never
 * exceed the window — at 320pt (SE) the chip loses characters, never the row.
 */

import { SPLIT_MIN_WIDTH } from './breakpoints';

/** Phone row height; inside the 48–52pt band the brief asks for. */
export const TOPBAR_COMPACT_HEIGHT = 50;

/** iPad row height — one notch taller to seat the transport badge + server. */
export const TOPBAR_REGULAR_HEIGHT = 52;

/** Left/right inset of the bar. */
export const TOPBAR_PADDING_X = 16;

/** Exactly 44×44 — the platform minimum touch target, not a hitSlop fudge. */
export const TOPBAR_MENU_SIZE = 44;

/** Connection dot diameter. */
export const TOPBAR_DOT_SIZE = 7;

/** Gap between the dot and the status word. */
export const TOPBAR_DOT_GAP = 6;

/** Widest the status word may get ("Reconnecting" at 12pt/700). */
export const TOPBAR_STATUS_MAX = 92;

/** Gap between the left cluster and the model chip. */
export const TOPBAR_CLUSTER_GAP = 12;

/** Gap between the model chip and the `⋯` button. */
export const TOPBAR_CHIP_GAP = 8;

/** The chip never shrinks below this — shorter than this it stops naming a model. */
export const TOPBAR_CHIP_MIN = 96;

/** The chip never grows past this on a phone; on iPad it stays tidy too. */
export const TOPBAR_CHIP_MAX = 180;

export interface TopBarLayout {
  /** True below 700pt: transport badge + server subtitle + theme button are gone. */
  compact: boolean;
  /** Row height in points (50 phone / 52 iPad). */
  height: number;
  /** Transport badge (`Direct · HTTP` / `Relay · WS RPC`). iPad only. */
  showTransport: boolean;
  /** `serverName · baseUrl` subtitle. iPad only. */
  showServer: boolean;
  /**
   * The appearance glyph. Phones drop it (the `⋯` sheet owns appearance);
   * iPad keeps it next to the chip, where there is room for chip + theme + ⋯.
   */
  showTheme: boolean;
  /** Model chip width cap for this window width. */
  chipMaxWidth: number;
  /** Width the fixed chrome claims (padding, dot, status, gaps, menu). */
  fixedWidth: number;
  /** `fixedWidth + chipMaxWidth` — must stay <= window width to avoid overflow. */
  usedWidth: number;
}

function finiteWidth(width: number): number {
  return Number.isFinite(width) && width > 0 ? width : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Everything the top bar needs from one window width.
 *
 * `usedWidth <= width` holds for every width >= 320 (the narrowest phone in
 * service); narrower than that the chip is at its 96pt floor and the row
 * still fits because the status word is allowed to truncate first.
 */
export function topBarLayout(width: number): TopBarLayout {
  const w = finiteWidth(width);
  const compact = w < SPLIT_MIN_WIDTH;
  const fixedWidth =
    TOPBAR_PADDING_X * 2 +
    TOPBAR_DOT_SIZE +
    TOPBAR_DOT_GAP +
    TOPBAR_STATUS_MAX +
    TOPBAR_CLUSTER_GAP +
    TOPBAR_CHIP_GAP +
    TOPBAR_MENU_SIZE;
  const chipMaxWidth = clamp(w - fixedWidth, TOPBAR_CHIP_MIN, TOPBAR_CHIP_MAX);
  return {
    compact,
    height: compact ? TOPBAR_COMPACT_HEIGHT : TOPBAR_REGULAR_HEIGHT,
    showTransport: !compact,
    showServer: !compact,
    showTheme: !compact,
    chipMaxWidth,
    fixedWidth,
    usedWidth: fixedWidth + chipMaxWidth,
  };
}
