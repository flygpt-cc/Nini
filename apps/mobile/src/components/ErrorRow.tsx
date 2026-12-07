/**
 * One `error` block (design §2.2): a turn that died before producing prose
 * (`message.data.error`). The failure must stay visible **outside** any fold —
 * folding hides detail, never the outcome (§3.2) — so this is its own row with
 * the machine code, not a line inside the run above it.
 *
 * A failed turn has no parts at all, which is exactly why the old view dropped
 * it: nothing to render ⇒ no row ⇒ the page showed a tool tally with no ending
 * (the 2026-12-04 incident: 20 tool calls, 5m59s, `http_error`).
 */

import { StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import type { ErrorBlock } from '../transcript/blocks';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface ErrorRowProps {
  block: ErrorBlock;
}

export function ErrorRow({ block }: ErrorRowProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.row} testID="transcript-error-row">
      <Text style={[styles.icon, { color: colors.error }]}>✕</Text>
      <Text style={styles.label}>{t('mobile.error.turnFailed')}</Text>
      {block.code ? (
        <Text style={styles.code} numberOfLines={1}>
          {block.code}
        </Text>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginHorizontal: spacing.lg,
      marginBottom: spacing.md,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.error,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
    },
    icon: {
      fontSize: 12,
      fontWeight: '700',
    },
    label: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.error,
    },
    code: {
      flexShrink: 1,
      fontSize: 10,
      color: colors.muted,
      fontFamily: mono,
    },
  });
