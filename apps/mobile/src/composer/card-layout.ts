/**
 * Composer card frame (pure, unit-tested) — the cross-client spacing contract.
 *
 * `docs/brand/COMPOSER.md` pins the anatomy; this module pins the *outer*
 * geometry that the three clients share, so the input never touches a screen
 * edge:
 *
 *   |← 16 →|┌──────────── card ────────────┐|← 16 →|     (window ≥ 768)
 *          │ 输入            Enter 发送      │
 *          │ ›  问点什么…                  [↵]│
 *          └──────────────────────────────┘
 *                 ↑ max(16, safeBottom + 8)      (12 on a phone)
 *
 * Numbers (spec, 2026-12-04):
 *
 *   gutter        16pt, or 12pt when the window is narrower than 768pt
 *   bottom        max(12pt, safeAreaBottom + 8pt) on a phone;
 *                 max(16pt, safeAreaBottom + 8pt) on a tablet
 *   card width    pane − 2 × gutter, capped at 720pt and centred (tablet)
 *   queue strip   same width as the card, 8pt above it
 *
 * Keyboard-up is *not* a second inset: `ChatScreen` lifts the whole pane by the
 * measured keyboard overlap and the card only keeps its plain 12/16pt floor, so
 * the two paddings never add up into a fat gap (and never collapse to zero).
 * A floating iPad keyboard reports a 0pt overlap on purpose — the card stays at
 * the bottom edge and the floating keyboard sits over the transcript.
 *
 * Pure module: no React, no `react-native` import, so a node test can compile
 * and import exactly what `ChatScreen` / `QueueBar` use.
 */

/** Widest the card may get: an iPad landscape keeps two 16pt+ margins around it. */
export const COMPOSER_MAX_CARD_WIDTH = 720;

/** At/above this window width the card uses the tablet gutter and width cap. */
export const COMPOSER_WIDE_MIN_WIDTH = 768;

/** Outer margin on a tablet / wide window. */
export const COMPOSER_GUTTER_WIDE = 16;

/** Outer margin on a phone (< 768pt). */
export const COMPOSER_GUTTER_NARROW = 12;

/** Minimum bottom margin on a tablet. */
export const COMPOSER_BOTTOM_MIN_WIDE = 16;

/** Minimum bottom margin on a phone. */
export const COMPOSER_BOTTOM_MIN_NARROW = 12;

/** Breathing room added to the home-indicator inset. */
export const COMPOSER_BOTTOM_SAFE_EXTRA = 8;

/** Card surface: radius and the 1px hairline. */
export const COMPOSER_CARD_RADIUS = 10;
export const COMPOSER_CARD_BORDER = 1;

/** Card padding: 8pt vertical, 12pt horizontal. */
export const COMPOSER_CARD_PAD_V = 8;
export const COMPOSER_CARD_PAD_H = 12;

/** Gap between the transcript and the bottom band (the card or queue strip). */
export const COMPOSER_TRANSCRIPT_GAP = 12;

/** Gap between the queue strip and the card below it. */
export const COMPOSER_QUEUE_GAP = 8;

/** `输入` / hint line: 11pt muted, 18pt tall. */
export const COMPOSER_LABEL_SIZE = 11;
export const COMPOSER_LABEL_HEIGHT = 18;

/** Send square: 32×32 drawn, 44pt touch target via hitSlop 6. */
export const COMPOSER_SEND_SIZE = 32;
export const COMPOSER_SEND_HIT = 44;
export const COMPOSER_SEND_HIT_SLOP = (COMPOSER_SEND_HIT - COMPOSER_SEND_SIZE) / 2;

/** Image button: 28pt tall ghost, 44pt touch target via hitSlop 8. */
export const COMPOSER_ATTACH_HEIGHT = 28;
export const COMPOSER_ATTACH_HIT = 44;
export const COMPOSER_ATTACH_HIT_SLOP = (COMPOSER_ATTACH_HIT - COMPOSER_ATTACH_HEIGHT) / 2;

/** Attachment chip: 56pt tall, 8pt radius, 8pt apart. */
export const COMPOSER_CHIP_SIZE = 56;
export const COMPOSER_CHIP_RADIUS = 8;
export const COMPOSER_CHIP_GAP = 8;

/** The editable line grows from 1 to 8 lines before it scrolls. */
export const COMPOSER_INPUT_LINE_HEIGHT = 20;
export const COMPOSER_INPUT_MAX_LINES = 8;
export const COMPOSER_INPUT_PAD_V = 11;

/** `maxHeight` of the multiline input: 8 lines + its own vertical padding. */
export const COMPOSER_INPUT_MAX_HEIGHT =
  COMPOSER_INPUT_LINE_HEIGHT * COMPOSER_INPUT_MAX_LINES + COMPOSER_INPUT_PAD_V * 2;

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** True when the layout uses the tablet/desktop gutter (≥ 768pt). */
export function composerWide(windowWidth: number): boolean {
  return finite(windowWidth) >= COMPOSER_WIDE_MIN_WIDTH;
}

/** Outer horizontal margin: 16pt wide, 12pt narrow. NaN → phone. */
export function composerGutter(windowWidth: number): number {
  return composerWide(windowWidth) ? COMPOSER_GUTTER_WIDE : COMPOSER_GUTTER_NARROW;
}

export interface ComposerBottomMarginInput {
  windowWidth: number;
  /** `useSafeAreaInsets().bottom` (34 on a notched phone, 20 on an iPad). */
  safeAreaBottom: number;
  /** True while a docked keyboard lifts the pane (floating iPad → false). */
  keyboardVisible: boolean;
}

/**
 * Outer bottom margin.
 *
 * Hidden keyboard: `max(gutterMin, safeAreaBottom + 8)` — the card clears the
 * home indicator instead of sitting on it.
 * Keyboard visible: the plain 12/16pt floor only; the keyboard already covers
 * the home-indicator band, so adding it again would be a dead gap.
 */
export function composerBottomMargin({
  windowWidth,
  safeAreaBottom,
  keyboardVisible,
}: ComposerBottomMarginInput): number {
  const wide = composerWide(windowWidth);
  const floor = wide ? COMPOSER_BOTTOM_MIN_WIDE : COMPOSER_BOTTOM_MIN_NARROW;
  if (keyboardVisible) return floor;
  return Math.max(floor, Math.max(0, finite(safeAreaBottom)) + COMPOSER_BOTTOM_SAFE_EXTRA);
}

/**
 * Card width for a pane: pane − 2 × gutter, capped at 720pt on a wide window.
 * 0 until the pane has been measured (the caller falls back to the window).
 *
 * The cap is a *tablet* rule: on a phone the two gutters are the whole story,
 * so a 767pt pane is still exactly 12pt from each edge.
 */
export function composerCardWidth(paneWidth: number, windowWidth: number): number {
  const pane = Math.max(0, finite(paneWidth));
  if (pane <= 0) return 0;
  const gutter = composerGutter(windowWidth);
  const usable = Math.max(0, pane - gutter * 2);
  return composerWide(windowWidth) ? Math.min(COMPOSER_MAX_CARD_WIDTH, usable) : usable;
}

export interface ComposerFrameInput {
  /** Width of the column the composer lives in (chat pane after the sidebar). */
  paneWidth: number;
  /** Window width — decides phone vs tablet gutter, never the device model. */
  windowWidth: number;
  safeAreaBottom: number;
  keyboardVisible: boolean;
}

export interface ComposerFrame {
  /** True for the tablet/desktop gutter class. */
  wide: boolean;
  /** Left/right margin the centred card leaves on each side (≥ 16 on wide). */
  gutter: number;
  /** `marginBottom` for the card (and the bottom of the queue strip stack). */
  bottom: number;
  /** Width of the card / queue strip. */
  cardWidth: number;
  /** Space on each side of the card once the 720pt cap is applied. */
  sideSpace: number;
  /** True when the 720pt cap is what limits the width. */
  capped: boolean;
}

/**
 * One frame of the composer card: gutter, bottom margin and card width.
 *
 * Rotation / Split View / a sidebar collapse all change `paneWidth` (or
 * `windowWidth`), so the caller recomputes instead of caching a stale value.
 */
export function composerFrame({
  paneWidth,
  windowWidth,
  safeAreaBottom,
  keyboardVisible,
}: ComposerFrameInput): ComposerFrame {
  const pane = Math.max(0, finite(paneWidth) > 0 ? finite(paneWidth) : finite(windowWidth));
  const wide = composerWide(windowWidth);
  const gutter = composerGutter(windowWidth);
  const bottom = composerBottomMargin({ windowWidth, safeAreaBottom, keyboardVisible });
  const usable = Math.max(0, pane - gutter * 2);
  const cardWidth = composerWide(windowWidth) ? Math.min(COMPOSER_MAX_CARD_WIDTH, usable) : usable;
  const sideSpace = Math.max(0, (pane - cardWidth) / 2);
  return {
    wide,
    gutter,
    bottom,
    cardWidth,
    sideSpace,
    capped: wide && cardWidth >= COMPOSER_MAX_CARD_WIDTH - 0.5,
  };
}
