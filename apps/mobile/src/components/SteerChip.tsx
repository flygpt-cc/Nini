/**
 * One mid-turn delivery chip (ADR-0007 §8), drawn under the user message that
 * opened the turn.
 *
 * Tap does nothing (the state is informational); long-press opens the actions
 * the state allows (撤回 / 改投为插话). A `pending` chip shows the spinner and
 * its seconds tick from `acceptedAt` — the screen re-renders once a second; the
 * chip itself never changes state on its own (§4.3: no local timeout).
 */

import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { steerChipDetail, steerChipLabel, steerChipTone } from '../composer/steer-chip';
import { chipActionable, chipPendingVisible, type SteerChip } from '../store/steers';
import { spacing, useTheme, useThemedStyles } from '../theme';

export interface SteerChipRowProps {
  chip: SteerChip;
  /** Epoch ms from the screen's one-second ticker (pending seconds). */
  now: number;
  /** Long-press: open the chip actions (withdraw / switch). Absent = inert. */
  onLongPress?(chip: SteerChip): void;
}

export function SteerChipRow({ chip, now, onLongPress }: SteerChipRowProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const tone = steerChipTone(chip);
  const waiting = chipPendingVisible(chip);
  const detail = steerChipDetail(chip);
  const label = steerChipLabel(chip, now);
  const actionable = onLongPress !== undefined && chipActionable(chip);
  const color =
    tone === 'waiting'
      ? colors.indigo
      : tone === 'queued'
        ? colors.warn
        : tone === 'failed'
          ? colors.error
          : tone === 'break'
            ? colors.warn
            : tone === 'discarded'
              ? colors.faint
              : colors.muted;
  return (
    <Pressable
      accessibilityRole={actionable ? 'button' : 'text'}
      accessibilityLabel={label}
      accessibilityHint={actionable ? `${chip.text}` : undefined}
      onLongPress={actionable ? () => onLongPress?.(chip) : undefined}
      delayLongPress={350}
      disabled={!actionable}
      testID={`steer-chip-${chip.messageId}`}
      style={({ pressed }) => [styles.wrap, pressed && actionable ? styles.pressed : null]}
    >
      <View style={styles.row}>
        {waiting ? <ActivityIndicator size="small" color={colors.indigo} /> : null}
        <Text style={[styles.label, { color }]} numberOfLines={1}>
          {waiting ? label.replace(/^▸ /, '') : label}
        </Text>
      </View>
      {detail ? (
        <Text style={[styles.detail, { color: colors.faint }]} numberOfLines={1}>
          {detail}
        </Text>
      ) : null}
    </Pressable>
  );
}

const makeStyles = () =>
  StyleSheet.create({
    wrap: {
      alignSelf: 'flex-end',
      maxWidth: '92%',
      gap: 1,
      paddingVertical: 2,
    },
    pressed: {
      opacity: 0.6,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    label: {
      flexShrink: 1,
      fontSize: 11,
      fontWeight: '600',
    },
    detail: {
      fontSize: 10,
    },
  });
