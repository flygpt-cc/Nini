import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import type { PermissionDecision, PermissionRequest } from '../api/types';
import { colors, radius, spacing } from '../theme';

export interface PermissionBarProps {
  requests: PermissionRequest[];
  onResolve(requestId: string, decision: PermissionDecision): Promise<boolean>;
  /**
   * Bumped by the store when the app returns to the foreground with a pending
   * request. V1 has no push channel, so this pulse is the "notice" the user gets.
   */
  flash?: number;
}

/** Bottom sheet style confirmation bar for `permission.requested`. */
export function PermissionBar({ requests, onResolve, flash = 0 }: PermissionBarProps) {
  const [busy, setBusy] = useState<PermissionDecision | null>(null);
  const [hot, setHot] = useState(false);
  const request = requests[requests.length - 1];

  // Foreground resume with a pending request: 2s highlight, then settle back.
  useEffect(() => {
    if (!flash) return;
    setHot(true);
    const timer = setTimeout(() => setHot(false), 2000);
    return () => clearTimeout(timer);
  }, [flash]);

  if (!request) return null;

  const resolve = async (decision: PermissionDecision) => {
    setBusy(decision);
    try {
      await onResolve(request.id, decision);
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={[styles.wrap, hot ? styles.wrapHot : null]}>
      <View style={styles.headerRow}>
        <View style={styles.badge}>
          <Text style={styles.badgeText}>审批</Text>
        </View>
        <Text style={styles.tool} numberOfLines={1}>
          {request.tool}
        </Text>
        {requests.length > 1 ? <Text style={styles.count}>+{requests.length - 1}</Text> : null}
      </View>
      <Text style={styles.title} numberOfLines={3}>
        {request.title || '该操作需要你的确认'}
      </Text>
      <View style={styles.actions}>
        <Pressable
          onPress={() => resolve('deny')}
          disabled={busy !== null}
          style={({ pressed }) => [styles.button, styles.deny, pressed ? styles.pressed : null]}
        >
          {busy === 'deny' ? (
            <ActivityIndicator color={colors.error} />
          ) : (
            <Text style={styles.denyText}>拒绝</Text>
          )}
        </Pressable>
        <Pressable
          onPress={() => resolve('allow')}
          disabled={busy !== null}
          style={({ pressed }) => [styles.button, styles.allow, pressed ? styles.pressed : null]}
        >
          {busy === 'allow' ? (
            <ActivityIndicator color={colors.onPrimary} />
          ) : (
            <Text style={styles.allowText}>允许</Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapHot: {
    borderColor: colors.warn,
    borderWidth: 2,
  },
  wrap: {
    marginHorizontal: spacing.md,
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    gap: spacing.xs,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  badge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.sm,
    backgroundColor: colors.selected,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.warn,
  },
  tool: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: '600',
    color: colors.muted,
  },
  count: {
    marginLeft: 'auto',
    fontSize: 11,
    color: colors.faint,
  },
  title: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.text,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  button: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 9,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  deny: {
    borderColor: colors.error,
  },
  denyText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.error,
  },
  allow: {
    borderColor: colors.primary,
    backgroundColor: colors.primary,
  },
  allowText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.onPrimary,
  },
  pressed: {
    opacity: 0.75,
  },
});
