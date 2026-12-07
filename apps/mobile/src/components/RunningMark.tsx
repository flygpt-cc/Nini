/**
 * The one "this is happening right now" mark (design §4 `running` → brand).
 *
 * The phone used to say "running" in static grey text — the same weight as
 * "done", so a live turn was only readable by reading every row. This component
 * is the single owner of that state: one `●` that breathes (opacity 0.45 → 1 →
 * 0.45, 1.2 s per loop — `docs/brand/MOTION.md`, the same cadence as the
 * composer rail in `src/composer/state.ts`), painted in the palette's `indigo`.
 *
 * Every running surface on the phone renders *this* mark and nothing bespoke:
 *
 *   - `ToolRunRow`        `N 进行中` inside a folded run's summary line
 *   - `SubagentRow`       `⇉ N 个子代理 · M 运行中` when `running > 0`
 *   - `BackgroundRow`     `▣ N 个后台任务 · M 运行中` when `running > 0`
 *   - `ChatScreen`        the running turn's Stop slot in the header
 *   - `SteerChipRow`      a `pending` / `inflight` steer chip
 *
 * Motion is decoration, never information (§4): with OS "reduce motion" on, the
 * dot stops dead at 70% opacity (`docs/brand/MOTION.md` reduced-motion rule) and
 * the *colour* still carries the state. Nothing loops under reduced motion.
 *
 * Pure RN `Animated` — no third-party animation dependency.
 */

import { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Easing,
  StyleSheet,
  type StyleProp,
  type TextStyle,
} from 'react-native';

import { REDUCED_MOTION_RAIL_OPACITY } from '../composer/state';
import { useTheme, type Palette } from '../theme';

/** One half of the breath; two halves make the 1.2 s loop (`MOTION.md`). */
export const RUNNING_BREATH_MS = 600;

/** Trough of the breath (`MOTION.md`: opacity 0.45 → 1 → 0.45). */
export const RUNNING_BREATH_TROUGH = 0.45;

/**
 * OS "reduce motion", read once and then followed live (the setting can change
 * while the app is open — `reduceMotionChanged`). Rejects are treated as "no
 * preference"; a device that cannot answer must not lose the state colour.
 */
export function useReduceMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((value) => {
        if (alive) setReduced(Boolean(value));
      })
      .catch(() => undefined);
    const subscription = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      (value: boolean) => setReduced(Boolean(value)),
    );
    return () => {
      alive = false;
      subscription.remove();
    };
  }, []);
  return reduced;
}

/** The glyph itself; also what the tests look for. */
export const RUNNING_GLYPH = '●';

export interface RunningMarkProps {
  /** Per-surface nudges (e.g. a smaller dot inside the 12 pt summary line). */
  style?: StyleProp<TextStyle>;
  /** Palette override. Defaults to `indigo`; text emphasis uses `indigoText`. */
  color?: string;
  /** Hidden from screen readers (the label next to it already says 运行中). */
  decorative?: boolean;
}

export function RunningMark({ style, color, decorative = true }: RunningMarkProps) {
  const { colors } = useTheme();
  const reduceMotion = useReduceMotion();
  const opacity = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    opacity.stopAnimation();
    if (reduceMotion) {
      // Freeze, do not flash: the colour still says "running".
      opacity.setValue(REDUCED_MOTION_RAIL_OPACITY);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          toValue: RUNNING_BREATH_TROUGH,
          duration: RUNNING_BREATH_MS,
          easing: Easing.inOut(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: RUNNING_BREATH_MS,
          easing: Easing.inOut(Easing.quad),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [reduceMotion, opacity]);

  return (
    <Animated.Text
      accessibilityElementsHidden={decorative}
      importantForAccessibility={decorative ? 'no-hide-descendants' : 'auto'}
      style={[styles.dot, { color: color ?? colors.indigo, opacity }, style]}
    >
      {RUNNING_GLYPH}
    </Animated.Text>
  );
}

/**
 * Colour for the *word* next to a running mark. `indigo` is 4.0:1 on `surface`
 * (fine as a dot, short of 4.5:1 as 11–12 pt text); `indigoText` is the same
 * hue lifted past 4.5:1 in both palettes. Same accent, legible ink.
 */
export function runningTextColor(colors: Palette): string {
  return colors.indigoText;
}

const styles = StyleSheet.create({
  dot: {
    fontSize: 9,
    lineHeight: 12,
    fontWeight: '700',
  },
});
