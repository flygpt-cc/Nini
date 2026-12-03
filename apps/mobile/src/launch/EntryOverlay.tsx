/**
 * Nini cold-start overlay.
 *
 * Sits *above* the live bundle (LangGate and the store hydrate underneath), so
 * the native launch screen hands off to the same mark on the same ground with
 * no flash. Every number comes from `timeline.ts`, which mirrors
 * `docs/brand/MOTION.md`.
 *
 * Rules honoured here:
 *  - mark 92% → 100% / 0 → 1 opacity (160 ms), wordmark at 120 ms, one indigo
 *    scan line at 280 ms, dissolve at 600 ms;
 *  - a tap anywhere skips to the UI (≤ 150 ms fade);
 *  - `AccessibilityInfo.isReduceMotionEnabled()` drops scale + sweep and keeps
 *    one 120 ms fade in and one 120 ms fade out;
 *  - `EXPO_PUBLIC_NINI_SPLASH=0` or a `?splash=0` launch URL disables it;
 *  - input is only captured while the overlay plays; afterwards it unmounts.
 *
 * Pure RN `Animated`, no third-party animation dependency.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Image,
  Linking,
  Pressable,
  StyleSheet,
  View,
  type LayoutChangeEvent,
} from 'react-native';

import { useTheme } from '../theme';

import {
  ENTRY_TIMELINE,
  LAUNCH_PALETTE,
  REDUCED_FADE_MS,
  REDUCED_HOLD_MS,
  SKIP_FADE_MS,
  groundColor,
  splashDisabled,
} from './timeline';

// Brand marks copied from docs/brand/png (transparent PNGs). The dark-ground
// variant keeps the ring readable on #000000; the light variant is the same
// mark recoloured for the paper ground. Metro needs `require` for assets; the
// lint rule that prefers imports does not apply to them.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const MARK_DARK = require('../../assets/mark-dark.png') as number;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const MARK_LIGHT = require('../../assets/mark-light.png') as number;

/** Fixed sweep track; the wordmark is measured inside it so the line stops at the text edge. */
const WORDMARK_BOX_WIDTH = 176;

type Phase = 'checking' | 'playing' | 'done';

export function EntryOverlay() {
  const { colors, resolved } = useTheme();
  const [phase, setPhase] = useState<Phase>('checking');
  const [reduced, setReduced] = useState(false);
  const [wordWidth, setWordWidth] = useState(0);

  const fade = useRef(new Animated.Value(1)).current;
  const markOpacity = useRef(new Animated.Value(0)).current;
  const markScale = useRef(new Animated.Value(0.92)).current;
  const wordOpacity = useRef(new Animated.Value(0)).current;
  const scanX = useRef(new Animated.Value(0)).current;
  const scanOpacity = useRef(new Animated.Value(0)).current;

  const animation = useRef<Animated.CompositeAnimation | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      animation.current?.stop();
    };
  }, []);

  // Resolve the master switch and the motion preference once, before painting
  // anything but the native-splash ground. `Linking.getInitialURL()` rejects on
  // platforms without a launch URL — treated as "no query", never as disabled.
  useEffect(() => {
    let alive = true;
    void Promise.all([
      Linking.getInitialURL().catch(() => null),
      AccessibilityInfo.isReduceMotionEnabled().catch(() => false),
    ]).then(([url, reduceMotion]) => {
      if (!alive) return;
      if (splashDisabled(process.env.EXPO_PUBLIC_NINI_SPLASH, url)) {
        setPhase('done');
        return;
      }
      setReduced(Boolean(reduceMotion));
      setPhase('playing');
    });
    return () => {
      alive = false;
    };
  }, []);

  const finish = useCallback(() => {
    if (mounted.current) setPhase('done');
  }, []);

  const skip = useCallback(() => {
    if (phase !== 'playing') return;
    animation.current?.stop();
    Animated.timing(fade, {
      toValue: 0,
      duration: SKIP_FADE_MS,
      easing: Easing.in(Easing.quad),
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) finish();
    });
  }, [phase, fade, finish]);

  // Reduced motion has no wordmark layout dependency; the normal timeline waits
  // one frame for `onLayout` so the sweep ends exactly at the wordmark's edge.
  const ready = reduced || wordWidth > 0;

  useEffect(() => {
    if (phase !== 'playing' || !ready) return;

    fade.setValue(1);
    scanX.setValue(0);
    scanOpacity.setValue(0);

    let anim: Animated.CompositeAnimation;
    if (reduced) {
      markOpacity.setValue(1);
      markScale.setValue(1);
      wordOpacity.setValue(1);
      // Reduced motion still enters: one 120 ms opacity fade, then one out.
      fade.setValue(0);
      anim = Animated.sequence([
        Animated.timing(fade, {
          toValue: 1,
          duration: REDUCED_FADE_MS,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.delay(REDUCED_HOLD_MS),
        Animated.timing(fade, {
          toValue: 0,
          duration: REDUCED_FADE_MS,
          easing: Easing.in(Easing.quad),
          useNativeDriver: true,
        }),
      ]);
    } else {
      markOpacity.setValue(0);
      markScale.setValue(0.92);
      wordOpacity.setValue(0);
      anim = Animated.parallel([
        Animated.timing(markOpacity, {
          toValue: 1,
          duration: ENTRY_TIMELINE.markDuration,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.timing(markScale, {
          toValue: 1,
          duration: ENTRY_TIMELINE.markDuration,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.sequence([
          Animated.delay(ENTRY_TIMELINE.wordmarkStart),
          Animated.timing(wordOpacity, {
            toValue: 1,
            duration: ENTRY_TIMELINE.wordmarkDuration,
            easing: Easing.out(Easing.quad),
            useNativeDriver: true,
          }),
        ]),
        Animated.sequence([
          Animated.delay(ENTRY_TIMELINE.scanStart),
          Animated.timing(scanOpacity, { toValue: 1, duration: 1, useNativeDriver: true }),
          Animated.timing(scanX, {
            toValue: wordWidth,
            duration: ENTRY_TIMELINE.scanDuration,
            easing: Easing.linear,
            useNativeDriver: true,
          }),
          Animated.timing(scanOpacity, { toValue: 0, duration: 1, useNativeDriver: true }),
        ]),
        Animated.sequence([
          Animated.delay(ENTRY_TIMELINE.dissolveStart),
          Animated.timing(fade, {
            toValue: 0,
            duration: ENTRY_TIMELINE.dissolveDuration,
            easing: Easing.in(Easing.quad),
            useNativeDriver: true,
          }),
        ]),
      ]);
    }

    animation.current = anim;
    anim.start(({ finished }) => {
      if (finished) finish();
    });
    return () => {
      anim.stop();
    };
  }, [
    phase,
    ready,
    reduced,
    wordWidth,
    fade,
    markOpacity,
    markScale,
    wordOpacity,
    scanX,
    scanOpacity,
    finish,
  ]);

  const onWordLayout = useCallback((event: LayoutChangeEvent) => {
    const width = Math.round(event.nativeEvent.layout.width);
    if (width > 0) setWordWidth((current) => (current === width ? current : width));
  }, []);

  // `onLayout` is reliable on iOS/Android, but never let a missed layout keep
  // the overlay on screen: fall back to the nominal wordmark width.
  useEffect(() => {
    if (phase !== 'playing' || reduced || wordWidth > 0) return;
    const timer = setTimeout(() => setWordWidth((current) => current || 164), 250);
    return () => clearTimeout(timer);
  }, [phase, reduced, wordWidth]);

  const ground = groundColor(resolved);

  if (phase === 'done') return null;

  if (phase === 'checking') {
    // Same ground as the native launch screen while the URL/motion preference
    // is read; no content, so a disabled overlay never flashes.
    return (
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: ground }]} />
    );
  }

  return (
    <Animated.View
      pointerEvents="auto"
      style={[StyleSheet.absoluteFill, styles.layer, { backgroundColor: ground, opacity: fade }]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Skip intro"
        onPress={skip}
        style={styles.fill}
      >
        <View style={styles.content}>
          <View style={styles.markBox}>
            {/*
              The opacity/scale live on a plain View that wraps the Image: the
              theme can hydrate from `system` to `light` while the mark fades in,
              and swapping the Image source on a native-driven Animated.Image can
              detach its layer animation (mark stuck at opacity 0).
            */}
            <Animated.View
              style={[styles.mark, { opacity: markOpacity, transform: [{ scale: markScale }] }]}
            >
              <Image
                accessible={false}
                resizeMode="contain"
                source={resolved === 'light' ? MARK_LIGHT : MARK_DARK}
                style={styles.markImage}
              />
            </Animated.View>
            <View style={styles.wordmarkBox}>
              <Animated.Text
                onLayout={onWordLayout}
                style={[styles.wordmark, { color: colors.text, opacity: wordOpacity }]}
              >
                n i n i
              </Animated.Text>
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.scanLine,
                  {
                    backgroundColor: LAUNCH_PALETTE.indigo,
                    opacity: scanOpacity,
                    left: Math.max(0, (WORDMARK_BOX_WIDTH - wordWidth) / 2),
                    transform: [{ translateX: scanX }],
                  },
                ]}
              />
            </View>
          </View>
        </View>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  layer: {
    zIndex: 1000,
    elevation: 1000,
  },
  fill: {
    flex: 1,
  },
  content: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  markBox: {
    width: 128,
    height: 128,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mark: {
    width: 128,
    height: 128,
  },
  markImage: {
    width: 128,
    height: 128,
  },
  // Absolute so the wordmark hangs below the mark instead of pushing it up:
  // the mark must stay dead-centre to hand off from the native launch screen.
  wordmarkBox: {
    position: 'absolute',
    top: 152,
    width: WORDMARK_BOX_WIDTH,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  wordmark: {
    fontSize: 34,
    fontWeight: '500',
    letterSpacing: 10,
    lineHeight: 48,
    textAlign: 'center',
  },
  scanLine: {
    position: 'absolute',
    top: 2,
    bottom: 2,
    width: 2,
    borderRadius: 1,
  },
});
