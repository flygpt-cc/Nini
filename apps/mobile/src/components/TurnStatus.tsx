/**
 * The header's live-turn status: the two coarse states from
 * `transcript/turn-status.ts`, painted with the shared `RunningMark`.
 *
 *   模型输出中   ● ●  two dots, breathing 1.2 s, the second offset 300 ms
 *   回合进行中   ◌    one ring, turning once per second (linear)
 *
 * 12 pt / 600 in `indigoText` (the word) with 8 pt `indigo` marks and a 6 pt gap
 * — the user asked for a signal that is 「动效且醒目」 without becoming a second
 * title. A phase switch cross-fades over 150 ms (out → swap → in); with OS
 * reduce-motion on, the swap is instant and the dots / ring hold still — the
 * colour and the word still carry the state.
 */

import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, StyleSheet, Text } from 'react-native';

import { t } from '../i18n';
import {
  STREAMING_DOT_OFFSET_MS,
  TURN_STATUS_FONT_SIZE,
  TURN_STATUS_FONT_WEIGHT,
  TURN_STATUS_MARK_GAP,
  TURN_STATUS_MARK_SIZE,
  TURN_STATUS_TRANSITION_MS,
  turnStatusLabelKey,
  type TurnPhase,
} from '../transcript/turn-status';
import { useThemedStyles, type Palette } from '../theme';
import { RunningMark, useReduceMotion } from './RunningMark';

export interface TurnStatusProps {
  /** Never `idle`: idle keeps the existing session-status copy in the header. */
  phase: Exclude<TurnPhase, 'idle'>;
}

export function TurnStatus({ phase }: TurnStatusProps) {
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotion();
  // The painted phase lags one half-fade behind the prop, so a switch is
  // fade out → swap → fade in (150 ms total), never a hard cut.
  const [shown, setShown] = useState(phase);
  const opacity = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (shown === phase) return;
    if (reduceMotion) {
      setShown(phase);
      opacity.setValue(1);
      return;
    }
    const out = Animated.timing(opacity, {
      toValue: 0,
      duration: TURN_STATUS_TRANSITION_MS / 2,
      easing: Easing.out(Easing.quad),
      useNativeDriver: true,
    });
    out.start(({ finished }) => {
      if (!finished) return;
      setShown(phase);
      Animated.timing(opacity, {
        toValue: 1,
        duration: TURN_STATUS_TRANSITION_MS / 2,
        easing: Easing.in(Easing.quad),
        useNativeDriver: true,
      }).start();
    });
    return () => out.stop();
  }, [phase, shown, reduceMotion, opacity]);

  const label = t(turnStatusLabelKey(shown) ?? 'mobile.turn.running');

  return (
    <Animated.View
      testID="turn-status"
      accessibilityLiveRegion="polite"
      accessibilityLabel={label}
      style={[styles.row, { opacity }]}
    >
      {shown === 'streaming' ? (
        <>
          <RunningMark size={TURN_STATUS_MARK_SIZE} />
          <RunningMark size={TURN_STATUS_MARK_SIZE} delayMs={STREAMING_DOT_OFFSET_MS} />
        </>
      ) : (
        <RunningMark variant="ring" size={TURN_STATUS_MARK_SIZE} />
      )}
      <Text style={styles.label} numberOfLines={1}>
        {label}
      </Text>
    </Animated.View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      flexShrink: 1,
      gap: TURN_STATUS_MARK_GAP,
    },
    label: {
      fontSize: TURN_STATUS_FONT_SIZE,
      fontWeight: TURN_STATUS_FONT_WEIGHT,
      // `indigo` is fine for the 8 pt mark, short of 4.5:1 as 12 pt text.
      color: colors.indigoText,
    },
  });
