import { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, Platform, useWindowDimensions } from 'react-native';

import { keyboardInset, type KeyboardFrame } from './inset';

export interface KeyboardInset {
  /** Points the bottom of the screen is covered by a docked keyboard. */
  inset: number;
  /** True while a docked keyboard is up (`inset > 0`). */
  visible: boolean;
}

const HIDDEN: KeyboardInset = { inset: 0, visible: false };

/**
 * Keyboard overlap for a bottom-anchored layout, driven by real `Keyboard`
 * events instead of a guessed keyboard height.
 *
 * - iOS: `keyboardWillChangeFrame` fires for show, hide, undock (floating
 *   keyboard) and rotation, and carries the final frame, so the transition
 *   does not need a second event. `keyboardWillHide` is kept as a fallback for
 *   the rare case where the show event never fired.
 * - Android: `keyboardDidShow` / `keyboardDidHide`. The app declares
 *   `android.softwareKeyboardLayoutMode: "resize"` (app.json), so the window
 *   itself shrinks and this hook intentionally returns inset 0 — padding on
 *   top of an already-resized window would double-count.
 *
 * The inset is recomputed when the window size changes (rotation, iPad split
 * view) from the last frame we saw.
 */
export function useKeyboardInset(): KeyboardInset {
  const { height: windowHeight } = useWindowDimensions();
  const frameRef = useRef<KeyboardFrame | null>(null);
  const [state, setState] = useState<KeyboardInset>(HIDDEN);

  const commit = useCallback(
    (frame: KeyboardFrame | null) => {
      frameRef.current = frame;
      const inset = Platform.OS === 'android' ? 0 : keyboardInset({ frame, windowHeight });
      setState((previous) => (previous.inset === inset ? previous : { inset, visible: inset > 0 }));
    },
    [windowHeight],
  );

  useEffect(() => {
    if (Platform.OS === 'android') return;
    const subscriptions = [
      Keyboard.addListener('keyboardWillChangeFrame', (event) => commit(event.endCoordinates)),
      Keyboard.addListener('keyboardWillHide', () => commit(null)),
    ];
    return () => subscriptions.forEach((subscription) => subscription.remove());
  }, [commit]);

  // Rotation / resize while the keyboard is still up: recompute the last frame
  // against the new window height instead of waiting for another keyboard event.
  useEffect(() => {
    if (frameRef.current != null) commit(frameRef.current);
  }, [commit]);

  return state;
}
