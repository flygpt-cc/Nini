import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { ConnectionPhase } from '../api/types';
import { colors, radius, spacing } from '../theme';

const META: Record<ConnectionPhase, { label: string; color: string }> = {
  idle: { label: '未连接', color: colors.textFaint },
  connecting: { label: '连接中', color: colors.warn },
  online: { label: '在线', color: colors.online },
  reconnecting: { label: '重连中', color: colors.warn },
  offline: { label: '离线', color: colors.textFaint },
  error: { label: '连接失败', color: colors.danger },
};

export interface ConnectionBarProps {
  phase: ConnectionPhase;
  detail?: string;
  serverName?: string | null;
  configLabel?: string;
  /** v1.2 §15: direct = HTTP, relay = WS RPC (same write surface). */
  transport?: 'direct' | 'relay' | 'mock' | null;
  onPress?: () => void;
}

export function ConnectionBar({
  phase,
  detail,
  serverName,
  configLabel,
  transport,
  onPress,
}: ConnectionBarProps) {
  const meta = META[phase];
  const subtitle = [serverName, configLabel].filter(Boolean).join(' · ');
  const transportLabel =
    transport === 'relay'
      ? 'relay · WS RPC'
      : transport === 'direct'
        ? '直连 · HTTP'
        : transport === 'mock'
          ? 'demo · no service'
          : null;
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      style={({ pressed }) => [styles.wrap, pressed && onPress ? styles.pressed : null]}
    >
      <View style={[styles.dot, { backgroundColor: meta.color }]} />
      <View style={styles.texts}>
        <View style={styles.line}>
          <Text style={[styles.label, { color: meta.color }]}>{meta.label}</Text>
          {transportLabel ? <Text style={styles.transport}>{transportLabel}</Text> : null}
          {subtitle ? (
            <Text style={styles.subtitle} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        {detail ? (
          <Text style={styles.detail} numberOfLines={1}>
            {detail}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    backgroundColor: colors.bgElevated,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  pressed: {
    backgroundColor: colors.cardPressed,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: radius.pill,
  },
  texts: {
    flex: 1,
    gap: 2,
  },
  line: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.sm,
  },
  label: {
    fontSize: 12,
    fontWeight: '700',
  },
  transport: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 5,
    overflow: 'hidden',
    fontSize: 9,
    fontWeight: '700',
    color: colors.textMuted,
    backgroundColor: colors.codeBg,
  },
  subtitle: {
    flexShrink: 1,
    fontSize: 11,
    color: colors.textMuted,
  },
  detail: {
    fontSize: 11,
    color: colors.textFaint,
  },
});
