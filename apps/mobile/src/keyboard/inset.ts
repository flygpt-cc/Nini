/**
 * Keyboard inset math (pure, unit-tested).
 *
 * `KeyboardAvoidingView` in React Native computes its padding from its *own*
 * layout frame: `frame.y + frame.height - keyboardY`. That is only correct when
 * the view starts at window y = 0. Both screens here live below a connection
 * bar / header, so the computed overlap is short by exactly that header height
 * and the composer ends up under the keyboard (iOS 27 + Expo Go, 2026-12-02).
 *
 * We instead use the keyboard frame itself in screen coordinates:
 *
 *   overlap = windowHeight - (keyboard frame top)
 *
 * and require the keyboard to actually reach the bottom of the window. A
 * floating / undocked iPad keyboard (or a keyboard that is mid-animation)
 * leaves a gap below it: padding the whole screen for it would be wrong, so the
 * inset is 0 and the keyboard simply floats above the content.
 */

/** The subset of `KeyboardEvent.endCoordinates` we depend on. */
export interface KeyboardFrame {
  /** Top edge of the keyboard, in screen points. */
  screenY: number;
  /** Keyboard height, in screen points (0 when hidden). */
  height: number;
}

export interface KeyboardInsetOptions {
  frame: KeyboardFrame | null;
  /** Visible window height, in the same coordinate space as `frame.screenY`. */
  windowHeight: number;
  /**
   * Sub-pixel / rounding slack when deciding whether the keyboard touches the
   * bottom edge. Default 1pt.
   */
  tolerance?: number;
}

/**
 * Height the bottom of the window must be lifted by so nothing is covered.
 *
 * Returns 0 when the keyboard is hidden, off-screen, or floating above the
 * bottom edge. Every value is clamped to `[0, windowHeight]`.
 */
export function keyboardInset({
  frame,
  windowHeight,
  tolerance = 1,
}: KeyboardInsetOptions): number {
  if (frame == null) return 0;
  const { screenY, height } = frame;
  if (!Number.isFinite(screenY) || !Number.isFinite(height) || height <= 0) return 0;
  if (!Number.isFinite(windowHeight) || windowHeight <= 0) return 0;
  // Floating keyboard, split keyboard dragged away from the edge, or the
  // "keyboard is sliding off screen" frame of a hide animation.
  const bottom = screenY + height;
  if (bottom < windowHeight - Math.max(0, tolerance)) return 0;
  const overlap = windowHeight - screenY;
  if (overlap <= 0) return 0;
  return Math.round(Math.min(overlap, windowHeight));
}

/** True when the keyboard's bottom edge sits on the bottom edge of the window. */
export function isKeyboardDocked(
  frame: KeyboardFrame | null,
  windowHeight: number,
  tolerance = 1,
): boolean {
  if (frame == null || !(frame.height > 0)) return false;
  const slack = Math.max(0, tolerance);
  const bottom = frame.screenY + frame.height;
  return Math.abs(bottom - windowHeight) <= slack;
}
