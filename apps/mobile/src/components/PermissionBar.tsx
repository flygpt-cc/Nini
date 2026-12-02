import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import type { PermissionDecision, PermissionRequest } from '../api/types';
import { colors, radius, spacing } from '../theme';

export interface PermissionBarProps {
  requests: PermissionRequest[];
  onResolve(requestId: string, decision: PermissionDecision): Promise<boolean>;
}

/** Bottom sheet style confirmation bar for `permission.requested`. */
export function PermissionBar({ requests, onResolve }: PermissionBarProps) {
  const [busy, setBusy] = useState<PermissionDecision | null>(null);
  const request = requests[requests.length - 1];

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
    <View style={styles.wrap}>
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
            <ActivityIndicator color={colors.danger} />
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
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.allowText}>允许</Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    marginHorizontal: spacing.md,
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.lg,
    backgroundColor: colors.bgElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.warn,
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
    backgroundColor: 'rgba(245, 158, 11, 0.16)',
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
    color: colors.textMuted,
  },
  count: {
    marginLeft: 'auto',
    fontSize: 11,
    color: colors.textFaint,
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
    borderColor: colors.danger,
    backgroundColor: 'rgba(239, 68, 68, 0.10)',
  },
  denyText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.danger,
  },
  allow: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  allowText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#fff',
  },
  pressed: {
    opacity: 0.75,
  },
});
