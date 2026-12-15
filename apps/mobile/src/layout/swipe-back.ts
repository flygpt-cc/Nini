/**
 * Edge-swipe-back rules — pure, dependency-free, unit-tested by
 * `scripts/swipe-back.test.mjs`.
 *
 * The component (`src/components/SwipeBack.tsx`) owns the animation; this file
 * owns the *decisions* so the thresholds can be pinned without a simulator:
 *
 *   - the gesture only starts within {@link EDGE_WIDTH} of the left edge;
 *   - it must be horizontal (`|dx| > |dy| * 1.5`) and already moving right
 *     (`dx > 8`), so a vertical scroll or a tap never gets captured;
 *   - release is "go back" when `dx > 70` or `vx > 0.4`;
 *   - the content follows the finger up to 30% of the screen, then dampens.
 */

/** How far from the left edge a swipe may start (iOS back-gesture width). */
export const EDGE_WIDTH = 24;

/** Minimum horizontal travel before the parent may capture the gesture. */
export const START_DX = 8;

/** Horizontal must beat vertical by this ratio. */
export const HORIZONTAL_RATIO = 1.5;

/** Release thresholds: distance (pt) or velocity (pt/ms). */
export const BACK_DX = 70;
export const BACK_VX = 0.4;

/** Fraction of the screen width the content may follow 1:1. */
export const FREE_TRAVEL_RATIO = 0.3;

/** How much of the overflow past {@link FREE_TRAVEL_RATIO} actually moves. */
export const DAMPING = 0.35;

/**
 * Should the screen capture this move as a back gesture?
 *
 * `enabled` is explicit so a caller that mounts the wrapper without an action
 * (the connect screen) provably never starts a gesture.
 */
export function shouldStartSwipe(
  x0: number,
  dx: number,
  dy: number,
  enabled = true,
): boolean {
  if (!enabled) return false;
  if (!Number.isFinite(x0) || x0 > EDGE_WIDTH) return false;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
  if (dx <= START_DX) return false;
  return Math.abs(dx) > Math.abs(dy) * HORIZONTAL_RATIO;
}

/**
 * T782 a) — did `onBack()` actually navigate?
 *
 * The shell's `goBack` returns `false` when the screen has no previous page
 * (`backKind === 'none'`). `true` and the legacy `void` both mean the caller
 * handled it — `void` stays accepted so a test/embedded caller that does not
 * read the result is not silently treated as a failure.
 */
export function backOutcomeHandled(result: boolean | void): boolean {
  return result !== false;
}

/** Does this release commit the back navigation? */
export function isBackRelease(dx: number, vx: number): boolean {
  if (!Number.isFinite(dx) || !Number.isFinite(vx)) return false;
  return dx > BACK_DX || vx > BACK_VX;
}

/**
 * Follow distance for a finger at `dx`.
 *
 * Up to 30% of `width` the content tracks 1:1 (the familiar iOS feel); past
 * that the remaining distance is multiplied by {@link DAMPING}, so dragging to
 * the far edge never reveals a blank screen.
 */
export function resistOffset(dx: number, width: number): number {
  if (!Number.isFinite(dx) || dx <= 0) return 0;
  const free = Math.max(0, width) * FREE_TRAVEL_RATIO;
  if (dx <= free) return dx;
  return free + (dx - free) * DAMPING;
}
