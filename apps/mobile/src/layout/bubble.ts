/**
 * Message geometry — the one set of rules all three clients share.
 *
 *   |       | user                        | Nini                          |
 *   |-------|-----------------------------|-------------------------------|
 *   | align | right                       | left                          |
 *   | shell | filled bubble (surface+line)| **no container** — plain text |
 *   | width | 78% (phone: 88%)            | 92% of the content column     |
 *   | label | none                        | `Nini`                        |
 *
 * A bubble and a naked answer must not read as "two bubbles". The container is
 * the role distinction: the user's turn is a box you wrote into, the answer is
 * text sitting on the page (its tool cards / reasoning marker are the only
 * boxes in it, so they still read as "things Nini did").
 *
 * Pure module: no React, no `react-native`, so `scripts/role-layout.test.mjs`
 * compiles it with `tsc` and pins the ratios without a renderer.
 */

import { spacing } from '../theme/palettes';

import { layoutMode } from './breakpoints';

/** Nini's column: the answer always gets the same readable width. */
export const ASSISTANT_BUBBLE_WIDTH = 0.92;

/** A user turn on a wide pane (split / iPad): narrower, so the eye sees a quote. */
export const USER_BUBBLE_WIDTH = 0.78;

/** A phone has no room to waste — a short user turn would otherwise look tiny. */
export const USER_BUBBLE_WIDTH_NARROW = 0.88;

export type BubbleRole = 'user' | 'assistant';

/**
 * Share of the content column a turn may occupy.
 *
 * "Narrow" is the phone / single-column mode (`< 700pt`), the same breakpoint
 * that drives the iPad split (`layout/breakpoints.ts`) — never a device model.
 */
export function bubbleMaxWidth(role: BubbleRole, rowWidth: number): number {
  if (role === 'assistant') return ASSISTANT_BUBBLE_WIDTH;
  return layoutMode(rowWidth) === 'single' ? USER_BUBBLE_WIDTH_NARROW : USER_BUBBLE_WIDTH;
}

/**
 * Readable width for a bubble's markdown, in points.
 *
 * The row is a plain flex child of the message list, so its width is the pane
 * width — definite, unlike the bubble's own (content-sized) width. From it:
 * page gutters, the role's `maxWidth` ratio and, for the user only, the bubble's
 * own horizontal padding (Nini's answer has no container, so it keeps the full
 * column). `0` until the first layout pass; tables then fall back to the
 * screen width.
 */
export function bubbleFrameWidth(rowWidth: number, role: BubbleRole = 'assistant'): number {
  if (rowWidth <= 0) return 0;
  const content = rowWidth - spacing.lg * 2;
  const bubblePadding = role === 'user' ? spacing.md * 2 : 0;
  return Math.max(0, content * bubbleMaxWidth(role, rowWidth) - bubblePadding);
}
