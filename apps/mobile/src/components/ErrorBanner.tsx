import { Pressable, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface ErrorBannerProps {
  message: string;
  code?: string;
  /** v1.2 §15: timeouts / dropped links are safe-ish to retry — say so. */
  retryable?: boolean;
  /** Optional action (`409 session_busy` → 中止): label + handler. */
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
}

export function ErrorBanner({
  message,
  code,
  retryable,
  actionLabel,
  onAction,
  onDismiss,
}: ErrorBannerProps) {
  const styles = useThemedStyles(makeStyles);
  if (!message) return null;
  return (
    <View style={styles.wrap}>
      <View style={styles.texts}>
        <View style={styles.metaRow}>
          {code ? <Text style={styles.code}>{code}</Text> : null}
          {retryable ? <Text style={styles.retry}>{t('mobile.retryable')}</Text> : null}
        </View>
        <Text style={styles.message} numberOfLines={4}>
          {message}
        </Text>
      </View>
      {actionLabel && onAction ? (
        <Pressable
          onPress={onAction}
          hitSlop={8}
          style={({ pressed }) => (pressed ? styles.pressed : null)}
        >
          <Text style={styles.action}>{actionLabel}</Text>
        </Pressable>
      ) : null}
      {onDismiss ? (
        <Pressable
          onPress={onDismiss}
          hitSlop={8}
          style={({ pressed }) => (pressed ? styles.pressed : null)}
        >
          <Text style={styles.close}>✕</Text>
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
    borderColor: colors.error,
  },
  texts: {
    flex: 1,
    gap: 2,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  code: {
    fontSize: 10,
    fontWeight: '700',
    textTransform: 'uppercase',
    color: colors.error,
  },
  retry: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6,
    overflow: 'hidden',
    fontSize: 10,
    fontWeight: '700',
    color: colors.warn,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.warn,
  },
  message: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.text,
  },
  close: {
    fontSize: 14,
    color: colors.muted,
  },
  action: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.error,
  },
  pressed: {
    opacity: 0.6,
  },
  });
