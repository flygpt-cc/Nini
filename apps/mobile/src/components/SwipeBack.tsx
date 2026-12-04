/**
 * Edge-swipe-back wrapper — built on React Native's own `PanResponder` +
 * `Animated` (no gesture-handler / reanimated / react-navigation dependency).
 *
 * Only a gesture that *starts at the left edge* claims the responder; every
 * other touch (vertical scroll, tap, horizontal scroll inside a code block,
 * caret drag in the composer) falls through to the child. See
 * `src/layout/swipe-back.ts` for the exact thresholds (also unit-tested).
 */

import { useMemo, useRef, type ReactNode } from 'react';
import { Animated, PanResponder, StyleSheet, View } from 'react-native';

import { t } from '../i18n';
import {
  isBackRelease,
  resistOffset,
  shouldStartSwipe,
} from '../layout/swipe-back';

export interface SwipeBackProps {
  children: ReactNode;
  /** `false` = no handlers at all (connect screen / whatever has no previous page). */
  enabled?: boolean;
  /** Called after the content has slid off-screen. */
  onBack(): void;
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

  const springBack = () => {
    Animated.spring(translateX, {
      toValue: 0,
      damping: 22,
      stiffness: 240,
      mass: 0.8,
      useNativeDriver: true,
    }).start();
  };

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
            translateX.setValue(0);
            if (finished) onBackRef.current();
          });
        },
        onPanResponderTerminate: springBack,
      }),
    // `enabled` changes must re-register (or drop) the handlers.
    [enabled, translateX],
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
      accessibilityLabel={enabled ? t('subagents.back') : undefined}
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
