/**
 * The live reasoning pane, pinned above the composer (design §6.3, second pass).
 *
 * 用户反馈（2026-12-07）：「还是上下闪动，不如固定距离输入框的保留安全距离，
 * 这个区域高度内展示推理内容，平滑的切换每步推理内容」。
 *
 * 上一版推理块仍然在会话流里：每段 delta / 每一步都会改变列表内容 → 重排 → 闪动。
 * 这一版把正文整体搬出列表，会话流里只留一行常量高度的标记；本组件是那块
 * **固定高度区域**：
 *
 *   - 外高只有两档：0（回合没跑 / 当前步骤没推理）与 `REASONING_PANE_HEIGHT`，
 *     变化由 `Animated` 在 150ms 内一次性过渡，绝不跟随 token；
 *   - 内部只画当前步骤文本的末尾若干行（`tailLines`），内容变长只在内部滚动，
 *     不改变外高；底部渐隐代替生硬的裁切；
 *   - 步骤切换（`part.id` 变化）时交叉淡入：旧内容 200ms 淡出 → 换文本 → 淡入；
 *     `reduceMotion` 时直接替换。
 *
 * 外层几何由纯模块 `transcript/reasoning-pane.ts` 提供，node 测试直接断言那个
 * 模块（「高度与文本长度无关」是纯函数性质，不依赖渲染）。
 */

import { useEffect, useRef, useState } from 'react';
import { Animated, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ScrollViewInstance } from 'react-native';

import { t } from '../i18n';
import { reasoningMarkerLabel } from '../transcript/reasoning';
import {
  REASONING_PANE_FADE_MS,
  REASONING_PANE_KEEP_LINES,
  REASONING_PANE_LINE_HEIGHT,
  REASONING_PANE_TRANSITION_MS,
  paneHeight,
  tailLines,
} from '../transcript/reasoning-pane';
import { spacing, useThemedStyles, type Palette } from '../theme';

export interface ReasoningPaneProps {
  /** Text of the step being streamed (empty when there is none). */
  text: string;
  /** 1-based step within the turn; 0 when unknown. */
  step: number;
  /** The session's turn is running (the pane only occupies space then). */
  running: boolean;
  /** OS "reduce motion": snap the height and skip the cross-fade. */
  reduceMotion?: boolean;
}

export function ReasoningPane({ text, step, running, reduceMotion = false }: ReasoningPaneProps) {
  const styles = useThemedStyles(makeStyles);
  // Outer height: one of two values, never a function of the text.
  const target = paneHeight(running, text.trim().length > 0);
  const height = useRef(new Animated.Value(target)).current;
  const opacity = useRef(new Animated.Value(1)).current;
  const [shown, setShown] = useState(() => tailLines(text, REASONING_PANE_KEEP_LINES));
  const stepRef = useRef(step);
  const scrollRef = useRef<ScrollViewInstance>(null);

  // One-shot height change: a turn starting / ending, never a streamed delta.
  useEffect(() => {
    if (reduceMotion) {
      height.setValue(target);
      return;
    }
    Animated.timing(height, {
      toValue: target,
      duration: REASONING_PANE_TRANSITION_MS,
      useNativeDriver: false,
    }).start();
  }, [target, reduceMotion, height]);

  // Tokens inside one step replace the text directly; a new step cross-fades.
  useEffect(() => {
    const next = tailLines(text, REASONING_PANE_KEEP_LINES);
    if (stepRef.current === step) {
      setShown((previous) => (previous === next ? previous : next));
      return;
    }
    stepRef.current = step;
    if (reduceMotion) {
      setShown(next);
      return;
    }
    Animated.timing(opacity, {
      toValue: 0,
      duration: REASONING_PANE_FADE_MS,
      useNativeDriver: true,
    }).start(() => {
      setShown(next);
      Animated.timing(opacity, {
        toValue: 1,
        duration: REASONING_PANE_FADE_MS,
        useNativeDriver: true,
      }).start();
    });
  }, [text, step, reduceMotion, opacity]);

  const label = reasoningMarkerLabel({
    word: t('model.reasoning'),
    step,
    template: t('mobile.reasoning.step'),
  });

  return (
    <Animated.View
      testID="reasoning-pane"
      pointerEvents={target > 0 ? 'auto' : 'none'}
      // The animated height is the *only* thing that moves; the body inside is
      // clipped and scrolls, so no child can push this box taller.
      style={[styles.pane, { height }]}
    >
      <Animated.View style={[styles.inner, { opacity }]}>
        <Text style={styles.head} numberOfLines={1}>
          ▸ {label}
        </Text>
        <ScrollView
          ref={scrollRef}
          style={styles.body}
          contentContainerStyle={styles.bodyContent}
          onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: false })}
          accessibilityLabel={t('model.reasoning')}
        >
          <Text style={styles.text} selectable>
            {shown}
          </Text>
        </ScrollView>
      </Animated.View>
      {/* Bottom fade: the last line dissolves instead of being cut mid-glyph. */}
      <View pointerEvents="none" style={styles.fade}>
        <View style={[styles.fadeBand, { opacity: 0.6 }]} />
        <View style={[styles.fadeBand, { opacity: 0.9 }]} />
      </View>
    </Animated.View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    pane: {
      overflow: 'hidden',
      backgroundColor: colors.surface,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
      paddingHorizontal: spacing.lg,
      // `REASONING_PANE_HEIGHT` is applied by the animated `height` above; the
      // padding lives inside it, never outside.
      paddingTop: spacing.xs,
    },
    // Flex (not a frozen height): during the 150ms grow the child shrinks with
    // the clip instead of overflowing the animated box.
    inner: {
      flex: 1,
    },
    head: {
      fontSize: 10,
      lineHeight: 12,
      letterSpacing: 0.5,
      textTransform: 'uppercase',
      color: colors.faint,
    },
    body: {
      flex: 1,
      marginTop: 2,
    },
    bodyContent: {
      justifyContent: 'flex-end',
    },
    text: {
      fontSize: 12,
      lineHeight: REASONING_PANE_LINE_HEIGHT,
      color: colors.muted,
      fontStyle: 'italic',
    },
    fade: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      height: 16,
    },
    fadeBand: {
      flex: 1,
      backgroundColor: colors.surface,
    },
  });
