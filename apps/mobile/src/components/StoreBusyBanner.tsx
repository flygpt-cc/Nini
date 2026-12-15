/**
 * T1147 — the phone's notice for `503 store_busy` (contract §52).
 *
 * The SDK retries `store_busy` twice at `retry_after_ms` and reports each
 * attempt through the shared hooks; this banner never stays silent:
 *   · retrying → 「正在重试（第 1 次）」;
 *   · exhausted → readable copy + 「稍等 N 秒」 + 「重试」 button.
 */

import type { StoreBusyNoticeState } from '@nini/sdk-ts';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { storeBusyFailureText, storeBusyRetryingText } from '../lib/store-busy';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

export function StoreBusyBanner({ busy }: { busy: StoreBusyNoticeState | null }) {
  const styles = useThemedStyles(makeStyles);
  if (!busy) return null;
  if (busy.phase === 'retrying') {
    return (
      <View style={styles.wrap} testID="store-busy-retrying">
        <Text style={styles.text} accessibilityRole="text">
          {storeBusyRetryingText(busy)}
        </Text>
      </View>
    );
  }
  const retry = busy.retry;
  return (
    <View style={[styles.wrap, styles.failed]} testID="store-busy-failed">
      <Text style={[styles.text, styles.failedText]} accessibilityRole="text">
        {storeBusyFailureText(busy)}
      </Text>
      {retry ? (
        <Pressable
          onPress={() => {
            void retry();
          }}
          hitSlop={8}
          accessibilityRole="button"
          testID="store-busy-retry"
        >
          <Text style={styles.action}>{t('action.retry')}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginHorizontal: spacing.md,
      marginBottom: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    failed: {
      borderColor: colors.error,
    },
    text: {
      flex: 1,
      fontSize: 12,
      lineHeight: 17,
      fontWeight: '600',
      color: colors.text,
    },
    failedText: {
      color: colors.error,
    },
    action: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.indigoText,
    },
  });
