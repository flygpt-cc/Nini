import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, radius, spacing } from '../theme';

export interface DemoBannerProps {
  onExit(): void;
}

/**
 * The one place the UI knows it is in the scripted demo. Everything below it
 * (sessions, chat, approvals, files) is the real component tree fed by
 * `DemoTransport`, which is the point of the demo.
 */
export function DemoBanner({ onExit }: DemoBannerProps) {
  return (
    <View style={styles.wrap}>
      <View style={styles.badge}>
        <Text style={styles.badgeText}>DEMO</Text>
      </View>
      <View style={styles.texts}>
        <Text style={styles.title}>Demo · no service</Text>
        <Text style={styles.subtitle}>Scripted walkthrough · no network, no account</Text>
      </View>
      <Pressable
        onPress={onExit}
        hitSlop={8}
        style={({ pressed }) => [styles.exit, pressed ? styles.pressed : null]}
      >
        <Text style={styles.exitText}>Exit demo</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: 'rgba(99, 102, 241, 0.14)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.accent,
  },
  badge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.sm,
    backgroundColor: colors.accent,
  },
  badgeText: {
    fontSize: 9,
    fontWeight: '800',
    letterSpacing: 0.6,
    color: '#fff',
  },
  texts: {
    flex: 1,
    gap: 1,
  },
  title: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.text,
  },
  subtitle: {
    fontSize: 10,
    color: colors.textMuted,
  },
  exit: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  exitText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textMuted,
  },
  pressed: {
    opacity: 0.65,
  },
});
