import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, radius, spacing } from '../theme';

export interface ErrorBannerProps {
  message: string;
  code?: string;
  onDismiss?: () => void;
}

export function ErrorBanner({ message, code, onDismiss }: ErrorBannerProps) {
  if (!message) return null;
  return (
    <View style={styles.wrap}>
      <View style={styles.texts}>
        {code ? <Text style={styles.code}>{code}</Text> : null}
        <Text style={styles.message} numberOfLines={4}>
          {message}
        </Text>
      </View>
      {onDismiss ? (
        <Pressable onPress={onDismiss} hitSlop={8} style={({ pressed }) => (pressed ? styles.pressed : null)}>
          <Text style={styles.close}>✕</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: 'rgba(239, 68, 68, 0.12)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.danger,
  },
  texts: {
    flex: 1,
    gap: 2,
  },
  code: {
    fontSize: 10,
    fontWeight: '700',
    textTransform: 'uppercase',
    color: colors.danger,
  },
  message: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.text,
  },
  close: {
    fontSize: 14,
    color: colors.textMuted,
  },
  pressed: {
    opacity: 0.6,
  },
});
