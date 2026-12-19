/**
 * Detail-page back wrapper — one place for the two back gestures of a page
 * outside the chat pane (娱乐 confirm / run / replay, 创作 new / work / run).
 *
 * The chat pane already wires its own stack in `App.tsx` (`SwipeBack` on iOS +
 * `BackHandler` on Android, both onto `goBack`). Those screens live in a
 * separate `screen` union, so the table there (`layout/detail-back.ts`) does
 * not know about entertainment / creation flows. Rather than a second table,
 * each flow hands `DetailBack` the exact callback its own header button uses:
 *
 *   iOS      left-edge swipe → `SwipeBack` (same component / thresholds)
 *   Android  hardware key + system back gesture → `BackHandler`, returns true
 *   disabled inactive pane / list page → plain children, no listener, no swipe
 *
 * `onBack` is kept in a ref, so neither the PanResponder nor the BackHandler
 * registration churns on every render (the listeners only depend on `enabled`).
 * No gesture-handler / reanimated dependency — `SwipeBack` is already built on
 * `PanResponder` + `Animated`.
 */

import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { BackHandler, Platform } from 'react-native';

import { SwipeBack } from './SwipeBack';

export interface DetailBackProps {
  children: ReactNode;
  /** `false` = hidden / inactive pane or the pane's list page: no handlers at all. */
  enabled?: boolean;
  /** Must do exactly what the page's own back button does. */
  onBack(): boolean | void;
  testID?: string;
}

export function DetailBack({ children, enabled = true, onBack, testID }: DetailBackProps) {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  const handleBack = useCallback((): boolean | void => onBackRef.current(), []);

  // Android hardware back + system back gesture: same callback, reported as
  // handled. iOS has its own edge gesture (and BackHandler would double-fire),
  // so it never registers here.
  useEffect(() => {
    if (!enabled || Platform.OS === 'ios') return undefined;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      handleBack();
      return true;
    });
    return () => subscription.remove();
  }, [enabled, handleBack]);

  if (!enabled) return <>{children}</>;
  if (Platform.OS !== 'ios') return <>{children}</>;
  return (
    <SwipeBack onBack={handleBack} enabled testID={testID}>
      {children}
    </SwipeBack>
  );
}
