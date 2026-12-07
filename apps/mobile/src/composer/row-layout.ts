/**
 * Composer row geometry (pure, unit-tested).
 *
 * One row, no standing label/hint line (2026-12-07): the card is a 3px left
 * rail, `[＋] [input…] [↑] [↵]`, then the context row below it. The controls
 * that used to live in the label row (attach, priority send) moved *into* the
 * input row, so the card loses one 20pt line and the input keeps its floor.
 *
 * Width budget at 390pt (iPhone 18 Pro, phone gutter 14):
 *
 *   390
 *   − 14 × 2   outer gutter
 *   − 14 × 2   card padding
 *   − 28 + 8   attach `＋`
 *   − 28 + 8   priority `↑`
 *   − 32       send circle
 *   = 230pt for the input            (well above the 120pt floor)
 *
 * At 1194pt landscape the card is capped at 720pt and centred inside the chat
 * pane (`composerFrame` in `./card-layout`), so the input gets 720 − 28 − 104 =
 * 588pt and the card never spans the whole iPad.
 */

import {
  COMPOSER_ATTACH_HEIGHT,
  COMPOSER_CARD_PAD_H,
  COMPOSER_SEND_SIZE,
  composerCardWidth,
  composerGutter,
} from './card-layout';

/**
 * Left padding clears the 3px rail. Same 14pt as the right side: the spec's
 * `14pt` inline padding is measured from the border, and the rail sits in it.
 */
export const COMPOSER_PAD_LEFT = COMPOSER_CARD_PAD_H;

/** Right padding of the card. */
export const COMPOSER_PAD_RIGHT = COMPOSER_CARD_PAD_H;

export { COMPOSER_SEND_SIZE };

/** The rail is 3px wide, inset 8pt from the card's top and bottom. */
export const COMPOSER_RAIL_WIDTH = 3;
export const COMPOSER_RAIL_INSET_Y = 8;

/** The `＋` image affordance that leads the input row (hitSlop makes it 44). */
export const COMPOSER_ATTACH_WIDTH = COMPOSER_ATTACH_HEIGHT;

/** The `↑` priority-send affordance next to send (hitSlop makes it 44). */
export const COMPOSER_PRIORITY_WIDTH = 28;

/** Gap between the editable line and the send square. */
export const COMPOSER_ROW_GAP = 8;

/** A composer narrower than this stops being usable: clamp the input, not the row. */
export const COMPOSER_INPUT_MIN_WIDTH = 120;

export interface ComposerRowLayout {
  /** Window width the row was solved for. */
  width: number;
  /** Width of the card itself (window minus the two outer gutters / 720 cap). */
  cardWidth: number;
  /** Inner width available to the row's children. */
  contentWidth: number;
  /** Chrome that is not the input (attach + priority + send + their gaps). */
  fixedWidth: number;
  /** What is left for the TextInput. */
  inputWidth: number;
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
    COMPOSER_ATTACH_WIDTH +
    COMPOSER_ROW_GAP +
    COMPOSER_PRIORITY_WIDTH +
    COMPOSER_ROW_GAP +
    COMPOSER_SEND_SIZE;
  const inputWidth = Math.max(0, contentWidth - fixedWidth);
  return {
    width,
    cardWidth,
    contentWidth,
    fixedWidth,
    inputWidth,
    fits: inputWidth >= COMPOSER_INPUT_MIN_WIDTH,
  };
}

/** Exported for tests / callers that need the phone-vs-tablet gutter class. */
export { composerGutter, composerCardWidth };
