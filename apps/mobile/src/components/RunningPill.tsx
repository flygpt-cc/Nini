/**
 * 会话头部状态区右侧的「进行中」收纳按钮（2026-12-07）。
 *
 * 用户要求原话：
 *   「增加当前会话子代理 + 后台任务 进行中未结束的收纳图标，用来手动结束」
 *
 * 形态：`⇉ 2 · ▣ 1` 合成**一个**按钮，紧邻 `<TurnStatus />`，只有数字确实
 * 大于 0 时才出现（都为 0 不渲染）；出现 / 消失走 150 ms 淡入淡出
 * （`RUNNING_PILL_FADE_MS`），关掉动效时立刻切换。
 *
 * 计数口径由 `src/sessions/running.ts` 决定（只数未结束项），本组件不数数。
 */

import { useEffect, useRef, useState } from 'react';
import { Animated, Pressable, StyleSheet, Text } from 'react-native';

import { t } from '../i18n';
import { RUNNING_PILL_FADE_MS } from '../sessions/running';
import { radius, useThemedStyles, type Palette } from '../theme';
import { useReduceMotion } from './RunningMark';

export interface RunningPillProps {
  /** 未结束的子代理数（`running` / `streaming`）。 */
  subagents: number;
  /** 未结束的后台任务数（`running`）。 */
  jobs: number;
  /** 打开底部面板。 */
  onPress(): void;
}

export function RunningPill({ subagents, jobs, onPress }: RunningPillProps) {
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotion();
  const visible = subagents + jobs > 0;
  // `mounted` outlives `visible` by one fade so the pill can animate out.
  const [mounted, setMounted] = useState(visible);
  const opacity = useRef(new Animated.Value(visible ? 1 : 0)).current;

  useEffect(() => {
    if (visible) setMounted(true);
    if (reduceMotion) {
      opacity.setValue(visible ? 1 : 0);
      if (!visible) setMounted(false);
      return;
    }
    const animation = Animated.timing(opacity, {
      toValue: visible ? 1 : 0,
      duration: RUNNING_PILL_FADE_MS,
      useNativeDriver: true,
    });
    animation.start(({ finished }) => {
      if (finished && !visible) setMounted(false);
    });
    return () => animation.stop();
  }, [visible, reduceMotion, opacity]);

  if (!mounted) return null;

  return (
    <Animated.View style={{ opacity }}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={t('running.pill.aria', { subagents, jobs })}
        testID="running-pill"
        hitSlop={6}
        style={({ pressed }) => [styles.pill, pressed ? styles.pressed : null]}
      >
        {subagents > 0 ? (
          <Text style={styles.segment}>
            <Text style={styles.glyph}>⇉</Text>
            {subagents}
          </Text>
        ) : null}
        {subagents > 0 && jobs > 0 ? <Text style={styles.dot}>·</Text> : null}
        {jobs > 0 ? (
          <Text style={styles.segment}>
            <Text style={styles.glyph}>▣</Text>
            {jobs}
          </Text>
        ) : null}
      </Pressable>
    </Animated.View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    pill: {
      flexShrink: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
      paddingHorizontal: 5,
      paddingVertical: 2,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
    },
    pressed: {
      opacity: 0.6,
    },
    segment: {
      fontSize: 10,
      fontWeight: '700',
      color: colors.muted,
    },
    glyph: {
      fontSize: 10,
      fontWeight: '700',
      color: colors.indigo,
    },
    dot: {
      fontSize: 9,
      color: colors.faint,
    },
  });
