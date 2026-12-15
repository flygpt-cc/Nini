/**
 * Edge-swipe-back wrapper — built on React Native's own `PanResponder` +
 * `Animated` (no gesture-handler / reanimated / react-navigation dependency).
 *
 * Only a gesture that *starts at the left edge* claims the responder; every
 * other touch (vertical scroll, tap, horizontal scroll inside a code block,
 * caret drag in the composer) falls through to the child. See
 * `src/layout/swipe-back.ts` for the exact thresholds (also unit-tested).
 *
 * T782 b) — the shell keeps a **single-page stack**, so no dual-page rendering
 * is done here: sliding the current page reveals the plain backdrop, not the
 * previous screen. Rendering two pages would keep the previous screen mounted
 * (its lifecycle, effects and subscriptions run while hidden) and changes the
 * navigation semantics T760 pinned; the decision is deliberate — single-page
 * stays, with the plain backdrop accepted.
 */

import { useCallback, useMemo, useRef, type ReactNode } from 'react';
import { Animated, PanResponder, StyleSheet, View } from 'react-native';

import {
  backOutcomeHandled,
  isBackRelease,
  resistOffset,
  shouldStartSwipe,
} from '../layout/swipe-back';

export interface SwipeBackProps {
  children: ReactNode;
  /** `false` = no handlers at all (connect screen / whatever has no previous page). */
  enabled?: boolean;
  /**
   * Called after the content has slid off-screen. Returns `false` when the
   * screen had nowhere to go (T782 a); `true` / `void` means handled.
   */
  onBack(): boolean | void;
  testID?: string;
}

export function SwipeBack({
  children,
  enabled = true,
  onBack,
  testID = 'swipe-back',
}: SwipeBackProps) {
  const translateX = useRef(new Animated.Value(0)).current;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  // A screen-width read without `useWindowDimensions` would be static; the
  // responder re-creates when the width changes (rotation / Split View).
  const screenWidth = useRef(0);

  // T1000: stable callback so the PanResponder memo can list it without
  // re-registering the handlers on every render (translateX is a stable ref).
  const springBack = useCallback(() => {
    Animated.spring(translateX, {
      toValue: 0,
      damping: 22,
      stiffness: 240,
      mass: 0.8,
      useNativeDriver: true,
    }).start();
  }, [translateX]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        // Capture only at the edge; otherwise the child keeps the gesture.
        onMoveShouldSetPanResponderCapture: (_, gesture) =>
          shouldStartSwipe(gesture.x0, gesture.dx, gesture.dy, enabled),
        onMoveShouldSetPanResponder: (_, gesture) =>
          shouldStartSwipe(gesture.x0, gesture.dx, gesture.dy, enabled),
        onPanResponderTerminationRequest: () => false,
        onPanResponderMove: (_, gesture) => {
          translateX.setValue(resistOffset(gesture.dx, screenWidth.current));
        },
        onPanResponderRelease: (_, gesture) => {
          if (!isBackRelease(gesture.dx, gesture.vx)) {
            springBack();
            return;
          }
          Animated.timing(translateX, {
            toValue: Math.max(screenWidth.current, 320),
            duration: 160,
            useNativeDriver: true,
          }).start(({ finished }) => {
            if (!finished) {
              translateX.setValue(0);
              return;
            }
            const handled = backOutcomeHandled(onBackRef.current());
            if (!handled) {
              // T782 a) — the page did not change: slide back visibly and leave
              // a grep-able diagnostic instead of snapping away silently.
              springBack();
              console.warn('[SwipeBack] onBack returned false — navigation did not happen');
              return;
            }
            translateX.setValue(0);
          });
        },
        onPanResponderTerminate: springBack,
      }),
    // `enabled` changes must re-register (or drop) the handlers; `springBack`
    // is a useCallback keyed on the stable `translateX`.
    [enabled, springBack, translateX],
  );

  const backdropOpacity = translateX.interpolate({
    inputRange: [0, 240],
    outputRange: [0, 0.16],
    extrapolate: 'clamp',
  });

  return (
    <View
      style={styles.wrap}
      testID={testID}
      accessible={false}
      onLayout={(event) => {
        screenWidth.current = event.nativeEvent.layout.width;
      }}
    >
      <Animated.View
        style={[styles.content, { transform: [{ translateX }] }]}
        {...(enabled ? panResponder.panHandlers : {})}
      >
        {children}
      </Animated.View>
      {enabled ? (
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, styles.scrim, { opacity: backdropOpacity }]}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flex: 1,
  },
  content: {
    flex: 1,
  },
  scrim: {
    backgroundColor: '#000000',
  },
});
