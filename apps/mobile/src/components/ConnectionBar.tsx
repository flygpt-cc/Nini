import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { ConnectionPhase } from '../api/types';
import { t } from '../i18n';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { themeGlyph } from './ThemeMenu';

function metaFor(phase: ConnectionPhase, colors: Palette): { labelKey: string; color: string } {
  switch (phase) {
    case 'connecting':
      return { labelKey: 'status.connection.connecting', color: colors.warn };
    case 'online':
      return { labelKey: 'status.connection.online', color: colors.mint };
    case 'reconnecting':
      return { labelKey: 'status.connection.reconnecting', color: colors.warn };
    case 'offline':
      return { labelKey: 'status.connection.offline', color: colors.faint };
    case 'error':
      return { labelKey: 'status.connection.error', color: colors.error };
    default:
      return { labelKey: 'status.connection.idle', color: colors.faint };
  }
}

export interface ConnectionBarProps {
  phase: ConnectionPhase;
  detail?: string;
  serverName?: string | null;
  configLabel?: string;
  /** v1.2 §15: direct = HTTP, relay = WS RPC (same write surface). */
  transport?: 'direct' | 'relay' | 'mock' | null;
  /** Model a new session would use (from `/api/info`). */
  model?: string | null;
  modelSource?: string;
  onPressModel?: () => void;
  /** Opens the appearance panel (44×44 button, right of the model chip). */
  onPressTheme?: () => void;
  onPress?: () => void;
}

export function ConnectionBar({
  phase,
  detail,
  serverName,
  configLabel,
  transport,
  model,
  modelSource,
  onPressModel,
  onPressTheme,
  onPress,
}: ConnectionBarProps) {
  const { colors, pref, resolved } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const meta = metaFor(phase, colors);
  const label = t(meta.labelKey);
  const subtitle = [serverName, configLabel].filter(Boolean).join(' · ');
  const transportLabel =
    transport === 'relay'
      ? t('status.transport.relay')
      : transport === 'direct'
        ? t('status.transport.direct')
        : transport === 'mock'
          ? t('mobile.transport.demo')
          : null;
  const shortModel = model ? (model.split('/').pop() ?? model) : t('mobile.modelChip.none');
  const themeAria = t('mobile.theme.buttonAria', {
    pref: t(
      pref === 'light'
        ? 'mobile.theme.light'
        : pref === 'dark'
          ? 'mobile.theme.dark'
          : 'mobile.theme.system',
    ),
    resolved: t(resolved === 'light' ? 'mobile.theme.light' : 'mobile.theme.dark'),
  });

  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      style={({ pressed }) => [styles.wrap, pressed && onPress ? styles.pressed : null]}
    >
      <View style={[styles.dot, { backgroundColor: meta.color }]} />
      <View style={styles.texts}>
        <View style={styles.line}>
          <Text style={styles.label}>{label}</Text>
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
      {onPressModel ? (
        <Pressable
          onPress={onPressModel}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={t('model.currentAria', { model: model ?? t('model.none') })}
          style={({ pressed }) => [styles.modelChip, pressed && styles.modelChipPressed]}
        >
          <Text style={styles.modelName} numberOfLines={1}>
            {shortModel}
          </Text>
          {modelSource === 'echo' ? (
            <Text style={styles.modelDemo}>{t('model.demoTag')}</Text>
          ) : null}
          <Text style={styles.modelCaret}>▾</Text>
        </Pressable>
      ) : null}
      {onPressTheme ? (
        <Pressable
          onPress={onPressTheme}
          testID="theme-button"
          accessibilityRole="button"
          accessibilityLabel={themeAria}
          accessibilityHint={t('mobile.theme.button')}
          style={({ pressed }) => [styles.themeButton, pressed && styles.themeButtonPressed]}
        >
          <Text style={styles.themeGlyph}>{themeGlyph(pref)}</Text>
        </Pressable>
      ) : null}
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      backgroundColor: colors.surface,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    pressed: {
      backgroundColor: colors.selected,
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
      color: colors.text,
    },
    transport: {
      paddingHorizontal: 5,
      paddingVertical: 1,
      borderRadius: 5,
      overflow: 'hidden',
      fontSize: 9,
      fontWeight: '700',
      color: colors.muted,
      backgroundColor: colors.inlineCodeBg,
    },
    subtitle: {
      flexShrink: 1,
      fontSize: 11,
      color: colors.muted,
    },
    detail: {
      fontSize: 11,
      color: colors.faint,
    },
    modelChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      maxWidth: 128,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.elevated,
    },
    modelChipPressed: {
      backgroundColor: colors.selected,
    },
    modelName: {
      flexShrink: 1,
      fontFamily: mono,
      fontSize: 11,
      color: colors.text,
    },
    modelDemo: {
      fontSize: 9,
      paddingHorizontal: 4,
      paddingVertical: 1,
      borderRadius: radius.pill,
      overflow: 'hidden',
      color: colors.faint,
      backgroundColor: colors.inlineCodeBg,
    },
    modelCaret: {
      fontSize: 9,
      color: colors.faint,
    },
    /** Exactly 44×44 — the platform minimum touch target, not a hitSlop fudge. */
    themeButton: {
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.elevated,
    },
    themeButtonPressed: {
      backgroundColor: colors.selected,
    },
    themeGlyph: {
      fontSize: 17,
      lineHeight: 20,
      color: colors.text,
    },
  });
