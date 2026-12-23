/**
 * 当前会话左下角悬浮的「进行中」收纳按钮（2026-12-07；T1376 改为左下角浮标）。
 *
 * 用户要求原话：
 *   「增加当前会话子代理 + 后台任务 进行中未结束的收纳图标，用来手动结束」
 *
 * 形态：`⇉ 2 · ▣ 1` 合成**一个**按钮，悬浮在会话左下角、输入框上方（与
 * opencode 左下角浮标同款），只有数字确实大于 0 时才出现（都为 0 不渲染）；
 * 出现 / 消失走 150 ms 淡入淡出（`RUNNING_PILL_FADE_MS`），关掉动效时立刻切换。
 *
 * 计数口径由 `src/sessions/running.ts` 决定（只数未结束项），本组件不数数。
 */

import { useEffect, useRef, useState } from 'react';
import { Animated, Pressable, StyleSheet, Text } from 'react-native';

import { t } from '../i18n';
import { RUNNING_PILL_FADE_MS } from '../sessions/running';
import { useThemedStyles, type Palette } from '../theme';
import { RunningMark, useReduceMotion } from './RunningMark';

export interface RunningPillProps {
  /** T1382：当前会话的回合正在运行（nini / opencode 同一套判定）。 */
  running: boolean;
  /** 未结束的子代理数（`running` / `streaming`）。 */
  subagents: number;
  /** 未结束的后台任务数（`running`）。 */
  jobs: number;
  /** 打开底部面板。 */
  onPress(): void;
}

export function RunningPill({ running, subagents, jobs, onPress }: RunningPillProps) {
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotion();
  // T1382: a live turn keeps the pill visible even with zero children / jobs;
  // the rule is identical for every engine (no per-engine branching).
  const visible = running || subagents + jobs > 0;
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
        accessibilityLabel={
          running
            ? subagents + jobs > 0
              ? t('running.pill.ariaRunning', { subagents, jobs })
              : t('running.pill.ariaTurn')
            : t('running.pill.aria', { subagents, jobs })
        }
        testID="running-pill"
        hitSlop={6}
        style={({ pressed }) => [styles.pill, pressed ? styles.pressed : null]}
      >
        {running ? (
          <Text style={styles.segment} testID="running-pill-turn">
            <RunningMark />
          </Text>
        ) : null}
        {running && (subagents > 0 || jobs > 0) ? <Text style={styles.dot}>·</Text> : null}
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
      gap: 4,
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: 999,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
      shadowColor: '#000000',
      shadowOpacity: 0.28,
      shadowRadius: 8,
      shadowOffset: { width: 0, height: 2 },
      elevation: 4,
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
