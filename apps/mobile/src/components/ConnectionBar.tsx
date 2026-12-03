/**
 * One-row top bar.
 *
 * Phone (< 700pt): `● Online   [model chip]   ⋯` — 50pt, nothing else. The
 * transport badge, the `nini-service · http://…` subtitle and the appearance
 * button used to share this row and made it unreadable on a 390pt screen; they
 * now live in the `⋯` details sheet (`DetailsSheet`) and the ⌘K palette.
 *
 * iPad (>= 700pt): the same row at 52pt, with the transport badge, the server
 * name and the 44pt appearance button back in the row. The model chip and `⋯`
 * are never dropped — if space runs out the server subtitle truncates first.
 */

import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import type { ConnectionPhase } from '../api/types';
import { t } from '../i18n';
import { topBarLayout } from '../layout/topbar';
import { connectionLabelKey, shortModelLabel, transportLabel as transportText } from '../layout/details';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { themeGlyph } from './ThemeMenu';

function statusColor(phase: ConnectionPhase, colors: Palette): string {
  switch (phase) {
    case 'connecting':
    case 'reconnecting':
      return colors.warn;
    case 'online':
      return colors.mint;
    case 'offline':
      return colors.faint;
    case 'error':
      return colors.error;
    default:
      return colors.faint;
  }
}

export interface ConnectionBarProps {
  phase: ConnectionPhase;
  serverName?: string | null;
  /** What the app dialled: `http://host:port` or `wss://relay · code …`. */
  configLabel?: string;
  /** v1.2 §15: direct = HTTP, relay = WS RPC (same write surface). */
  transport?: 'direct' | 'relay' | 'mock' | null;
  /** Model a new session would use (from `/api/info`). */
  model?: string | null;
  modelSource?: string;
  onPressModel?: () => void;
  /** iPad-only 44pt appearance button; ignored on phones (`layout.showTheme`). */
  onPressTheme?: () => void;
  /** Opens the `⋯` details sheet (connection, workspace, appearance). */
  onPressMenu?: () => void;
  /** Tapping the status cluster opens the same sheet. */
  onPress?: () => void;
}

export function ConnectionBar({
  phase,
  serverName,
  configLabel,
  transport,
  model,
  modelSource,
  onPressModel,
  onPressTheme,
  onPressMenu,
  onPress,
}: ConnectionBarProps) {
  const { colors, pref, resolved } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { width } = useWindowDimensions();
  const layout = topBarLayout(width);

  const label = t(connectionLabelKey(phase));
  const subtitle = [serverName, configLabel].filter(Boolean).join(' · ');
  // `—` means "no transport to name" (idle before the first handshake).
  const badge = transportText(transport);
  const transportLabel = badge === '—' ? null : badge;
  const shortModel = model ? shortModelLabel(model) : t('mobile.modelChip.none');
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
    <View style={[styles.wrap, { height: layout.height }]}>
      <Pressable
        onPress={onPress}
        disabled={!onPress}
        testID="connection-status"
        accessibilityRole="button"
        accessibilityLabel={
          layout.showTransport && transportLabel ? `${label} · ${transportLabel}` : label
        }
        accessibilityHint={t('mobile.details.title')}
        style={({ pressed }) => [styles.status, pressed && onPress ? styles.pressed : null]}
      >
        <View style={[styles.dot, { backgroundColor: statusColor(phase, colors) }]} />
        <Text style={styles.label} numberOfLines={1}>
          {label}
        </Text>
        {layout.showTransport && transportLabel ? (
          <Text style={styles.transport} numberOfLines={1}>
            {transportLabel}
          </Text>
        ) : null}
        {layout.showServer && subtitle ? (
          <Text style={styles.subtitle} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </Pressable>

      <View style={styles.spacer} />

      {onPressModel ? (
        <Pressable
          onPress={onPressModel}
          hitSlop={8}
          testID="model-chip"
          accessibilityRole="button"
          accessibilityLabel={t('model.currentAria', { model: model ?? t('model.none') })}
          style={({ pressed }) => [
            styles.modelChip,
            { maxWidth: layout.chipMaxWidth },
            pressed && styles.modelChipPressed,
          ]}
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

      {onPressTheme && layout.showTheme ? (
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

      {onPressMenu ? (
        <Pressable
          onPress={onPressMenu}
          testID="topbar-menu"
          accessibilityRole="button"
          accessibilityLabel={t('mobile.topbar.menuAria')}
          accessibilityHint={t('mobile.details.subtitle')}
          style={({ pressed }) => [styles.menu, pressed && styles.menuPressed]}
        >
          <Text style={styles.menuGlyph}>⋯</Text>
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
      paddingHorizontal: 16,
      backgroundColor: colors.surface,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    /** The whole left cluster is one 44pt-tall tap target. */
    status: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minHeight: 44,
      flexShrink: 1,
      minWidth: 0,
    },
    pressed: {
      opacity: 0.6,
    },
    dot: {
      width: 7,
      height: 7,
      borderRadius: radius.pill,
    },
    label: {
      flexShrink: 0,
      fontSize: 12,
      fontWeight: '700',
      color: colors.text,
    },
    transport: {
      flexShrink: 0,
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
      minWidth: 0,
      fontSize: 11,
      color: colors.muted,
    },
    spacer: {
      flex: 1,
      minWidth: spacing.sm,
    },
    modelChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      minHeight: 32,
      paddingHorizontal: 8,
      paddingVertical: 6,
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
      minWidth: 0,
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
      marginLeft: spacing.sm,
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
    menu: {
      width: 44,
      height: 44,
      marginLeft: spacing.sm,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.elevated,
    },
    menuPressed: {
      backgroundColor: colors.selected,
    },
    menuGlyph: {
      fontSize: 18,
      lineHeight: 20,
      color: colors.text,
    },
  });
