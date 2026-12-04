/**
 * Composer row geometry (pure, unit-tested).
 *
 * `docs/brand/COMPOSER.md` gives the app a surface card with a 3px left rail,
 * a label row above the editable line, and one 32×32 send square (44pt touch
 * target via `hitSlop`). The label row sits *inside* the measured composer band,
 * so `ChatScreen`'s existing `onLayout` budget (and `composerLayout` /
 * `queueLayout` keyboard avoidance) already accounts for it — this module pins
 * the numbers that guarantee it.
 *
 * Width budget at 390pt (iPhone 18 Pro, phone gutter 12):
 *
 *   390
 *   − 12 × 2   outer gutter
 *   − 12 × 2   card padding
 *   − 12 + 6   `›` prompt glyph + gap
 *   − 32       send square
 *   = 284pt for the input            (well above the 120pt floor)
 *
 * At 1194pt landscape the card is capped at 720pt and centred inside the chat
 * pane (`composerFrame` in `./card-layout`), so the input gets 720 − 24 − 18 −
 * 32 = 646pt and the card never spans the whole iPad.
 *
 * Below `COMPOSER_FULL_HINT_MIN_WIDTH` the label row's right hint collapses to
 * a bare `⏎`, so a 390pt phone never wraps or clips the row.
 */

import {
  COMPOSER_CARD_PAD_H,
  COMPOSER_LABEL_HEIGHT,
  COMPOSER_SEND_SIZE,
  composerCardWidth,
  composerGutter,
} from './card-layout';

/**
 * Left padding clears the 3px rail. Same 12pt as the right side: the spec's
 * `8pt 12pt` card padding is measured from the border, and the rail sits in it.
 */
export const COMPOSER_PAD_LEFT = COMPOSER_CARD_PAD_H;

/** Right padding of the card. */
export const COMPOSER_PAD_RIGHT = COMPOSER_CARD_PAD_H;

export { COMPOSER_LABEL_HEIGHT, COMPOSER_SEND_SIZE };

/** The rail is 3px wide, inset 8pt from the card's top and bottom. */
export const COMPOSER_RAIL_WIDTH = 3;
export const COMPOSER_RAIL_INSET_Y = 8;

/** Decorative `›` before the editable line. */
export const COMPOSER_PROMPT_WIDTH = 12;
/** Gap between `›` and the TextInput. */
export const COMPOSER_PROMPT_GAP = 6;

/** The `↑` priority-send affordance in the label row (hitSlop makes it 44). */
export const COMPOSER_PRIORITY_WIDTH = 28;

/** Gap between the editable line and the send square. */
export const COMPOSER_ROW_GAP = 8;

/** A composer narrower than this stops being usable: clamp the input, not the row. */
export const COMPOSER_INPUT_MIN_WIDTH = 120;

/** At/above this window width the hint reads `⏎ 发送`; below it, `⏎`. */
export const COMPOSER_FULL_HINT_MIN_WIDTH = 420;

export interface ComposerRowLayout {
  /** Window width the row was solved for. */
  width: number;
  /** Width of the card itself (window minus the two outer gutters / 720 cap). */
  cardWidth: number;
  /** Inner width available to the row's children. */
  contentWidth: number;
  /** Chrome that is not the input (prompt + gaps + send). */
  fixedWidth: number;
  /** What is left for the TextInput. */
  inputWidth: number;
  /** `⏎` only on phones; `⏎ 发送` on wider screens. */
  compactHint: boolean;
  /** True when the input still gets its 120pt floor (no overflow). */
  fits: boolean;
}

function finiteWidth(width: number): number {
  return Number.isFinite(width) && width > 0 ? width : 0;
}

/** Solve the one-row composer for a window width. Monotonic and NaN-safe. */
export function composerRowLayout(windowWidth: number): ComposerRowLayout {
  const width = finiteWidth(windowWidth);
  // Phone: pane − 2 × 12; tablet: the same minus the 720pt cap.
  const cardWidth = composerCardWidth(width, width);
  const contentWidth = Math.max(0, cardWidth - COMPOSER_PAD_LEFT - COMPOSER_PAD_RIGHT);
  const fixedWidth =
    COMPOSER_PROMPT_WIDTH + COMPOSER_PROMPT_GAP + COMPOSER_ROW_GAP + COMPOSER_SEND_SIZE;
  const inputWidth = Math.max(0, contentWidth - fixedWidth);
  return {
    width,
    cardWidth,
    contentWidth,
    fixedWidth,
    inputWidth,
    compactHint: width < COMPOSER_FULL_HINT_MIN_WIDTH,
    fits: inputWidth >= COMPOSER_INPUT_MIN_WIDTH,
  };
}

/** Exported for tests / callers that need the phone-vs-tablet gutter class. */
export { composerGutter, composerCardWidth };
