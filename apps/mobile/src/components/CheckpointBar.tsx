import { Pressable, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { checkpointExhaustedText, type CheckpointExhausted } from '../store/checkpoints';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

/**
 * Contract §34: the bar above the composer when a turn stopped at the
 * automatic-continuation cap.
 *
 * It is a *offer*, not an automatic action: the turn paused on purpose and the
 * service is waiting for a human. Tapping 继续 sends the same context back as a
 * normal prompt (`继续`), so nothing is queued, forked or replayed behind the
 * user's back. A new user message (or a new turn) clears the state, which makes
 * this bar disappear on its own.
 *
 * Contract §34 (`0.3.1`): the bar is rendered for `attempt == 0` too — a token
 * or time budget can stop the turn before any auto-continue, and the old
 * 「已连续自动继续 0 次」 copy was exactly the reported defect. The sentence now
 * names the budget that fired (see `checkpointExhaustedText`).
 *
 * Renders nothing when there is no pause record, so an older service never
 * reserves a gap.
 */
export interface CheckpointBarProps {
  /** The `turn.finished` pause record (`checkpoints` = attempt, `steps`, budget). */
  exhausted: CheckpointExhausted | null;
  onContinue(): void;
  disabled?: boolean;
}

export function CheckpointBar({ exhausted, onContinue, disabled = false }: CheckpointBarProps) {
  const styles = useThemedStyles(makeStyles);
  if (!exhausted) return null;
  return (
    <View style={styles.bar} testID="checkpoint-exhausted">
      <Text style={styles.icon} accessibilityElementsHidden>
        ⏸
      </Text>
      <Text style={styles.text} numberOfLines={2}>
        {checkpointExhaustedText(exhausted)}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('mobile.checkpoint.continueAria')}
        testID="checkpoint-continue"
        hitSlop={8}
        disabled={disabled}
        onPress={onContinue}
        style={({ pressed }) => [
          styles.action,
          pressed ? styles.pressed : null,
          disabled ? styles.disabled : null,
        ]}
      >
        <Text style={styles.actionText}>{t('mobile.checkpoint.continue')}</Text>
      </Pressable>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    bar: {
      marginHorizontal: spacing.md,
      // 8pt above the floating card: the chrome stack and the card stay one
      // group, not two touching blocks.
      marginBottom: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.warn,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    icon: {
      fontSize: 12,
      lineHeight: 16,
      color: colors.warn,
    },
    text: {
      flex: 1,
      fontSize: 12,
      lineHeight: 16,
      color: colors.text,
    },
    action: {
      paddingHorizontal: spacing.sm + 2,
      paddingVertical: 4,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    pressed: {
      backgroundColor: colors.selected,
    },
    disabled: {
      opacity: 0.5,
    },
    actionText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.indigoText,
    },
  });
