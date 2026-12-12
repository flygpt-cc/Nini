/**
 * 「N 个问题待回答」吸底条 —— 决策卡的重开入口。
 *
 * 决策卡是**内联**的（对话流里那个 tool 调用的位置），用户滚走之后就再也找
 * 不到它了。这条只做两件事：告诉用户还有几个问题在等，点一下把最早的卡片
 * 展开并滚进视野（`QuestionHost.focusQuestion`，与卡片自己共用一条实现）。
 *
 * 能力位缺席（老 daemon）时整条不渲染 —— 判据在
 * `store/questions.ts#questionDockView`，这里只负责把它画出来。
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { QUESTION_HIT_SIZE, questionDockView } from '../store/questions';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { useQuestionHost } from './QuestionHost';

export function QuestionDock() {
  const { state, capabilities } = useStore();
  const host = useQuestionHost();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const view = questionDockView({
    capabilities,
    sessionId: host?.sessionId ?? undefined,
    pending: state.questions,
  });
  if (!view) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${t('question.reopen', { n: view.count })} · ${t('question.reopen.hint')}`}
      onPress={() => host?.focusQuestion(view.headId)}
      style={({ pressed }) => [styles.bar, pressed ? styles.pressed : null]}
      testID="question-dock"
    >
      <View style={styles.badge}>
        <Text style={styles.glyph}>?</Text>
      </View>
      <View style={styles.labelWrap}>
        <Text style={styles.label} numberOfLines={1}>
          {t('question.reopen', { n: view.count })}
        </Text>
        <Text style={styles.hint} numberOfLines={1}>
          {t('question.reopen.hint')}
        </Text>
      </View>
      <Text style={[styles.arrow, { color: colors.primary }]}>↑</Text>
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    bar: {
      // 吸底条本身也是可点区域：≥44pt（`scripts/questions.test.mjs` 钉住）。
      minHeight: QUESTION_HIT_SIZE,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginHorizontal: spacing.md,
      marginBottom: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.primary,
      backgroundColor: colors.selected,
    },
    badge: {
      width: 24,
      height: 24,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 12,
      backgroundColor: colors.primary,
    },
    glyph: {
      fontSize: 13,
      fontWeight: '800',
      color: colors.onPrimary,
    },
    labelWrap: {
      flexShrink: 1,
      gap: 1,
    },
    label: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.text,
    },
    hint: {
      fontSize: 10,
      color: colors.faint,
    },
    arrow: {
      marginLeft: 'auto',
      fontSize: 14,
      fontWeight: '700',
    },
    pressed: {
      opacity: 0.75,
    },
  });
