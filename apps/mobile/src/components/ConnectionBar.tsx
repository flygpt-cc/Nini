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
import {
  composeMachineChip,
  topBarLayout,
  TOPBAR_CONTROL_SIZE,
} from '../layout/topbar';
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
  /** Display name of the paired machine currently connected (relay only). */
  machineName?: string | null;
  /** Tapping `中继 · <machine>` opens the details sheet at its address book. */
  onPressAddressBook?: () => void;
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
  machineName,
  onPressAddressBook,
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
  // The machine this phone is on right now, so it is never ambiguous after an
  // auto-reconnect. Relay names the machine (falls back to the server name when
  // the address book has no row yet); direct has no machine, just "直连".
  const currentMachineName =
    (machineName ?? '').trim() || (serverName ?? '').trim() || t('mobile.topbar.machine.unknown');
  const machineText =
    transport === 'relay'
      ? t('mobile.topbar.machine.relay', { machine: currentMachineName })
      : transport === 'direct'
        ? t('mobile.topbar.machine.direct')
        : null;
  // Keep the `中继 ·` prefix intact and truncate only the machine name, so
  // "Relay · MacBook Air" reads "Relay · MacB…Air", not "Relay…ook Air".
  const machineDisplay = (() => {
    if (!machineText) return null;
    if (!layout.showMachine || layout.machineChars <= 0) return machineText;
    if (transport === 'relay') {
      const prefix = t('mobile.topbar.machine.relayPrefix');
      return composeMachineChip(prefix, currentMachineName, layout.machineChars);
    }
    return machineText;
  })();
  const onPressStatus = onPressAddressBook ?? onPress;
  // Cool-white stroke on dark, ink stroke on light: a neutral chip, never the
  // indigo accent (focus/selected) or mint (connected dot).
  const machineBorderColor =
    resolved === 'dark' ? 'rgba(224,224,224,0.32)' : 'rgba(20,20,20,0.22)';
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
        onPress={onPressStatus}
        disabled={!onPressStatus}
        testID="connection-status"
        accessibilityRole="button"
        accessibilityLabel={
          layout.showTransport && transportLabel ? `${label} · ${transportLabel}` : label
        }
        accessibilityHint={t(
          onPressAddressBook ? 'mobile.addressbook.title' : 'mobile.details.title',
        )}
        style={({ pressed }) => [styles.status, pressed && onPressStatus ? styles.pressed : null]}
      >
        <View style={[styles.dot, { backgroundColor: statusColor(phase, colors) }]} />
        <Text style={styles.label} numberOfLines={1}>
          {label}
        </Text>
      </Pressable>

      {layout.showMachine && machineDisplay && onPressAddressBook ? (
        <Pressable
          onPress={onPressAddressBook}
          testID="topbar-machine"
          accessibilityRole="button"
          accessibilityLabel={t('mobile.topbar.machine.aria', { label: machineText ?? '' })}
          accessibilityHint={t('mobile.addressbook.title')}
          style={({ pressed }) => [
            styles.machineButton,
            { maxWidth: layout.machineMaxWidth, borderColor: machineBorderColor },
            pressed ? styles.pressed : null,
          ]}
        >
          <Text style={styles.machineText} numberOfLines={1} ellipsizeMode="middle">
            {machineDisplay}
          </Text>
        </Pressable>
      ) : null}

      {layout.showTransport && transportLabel ? (
        <Text style={styles.transport} numberOfLines={1}>
          {transportLabel}
        </Text>
      ) : null}
      {layout.showServer && subtitle ? (
        <Text style={[styles.subtitle, { maxWidth: layout.serverMaxWidth }]} numberOfLines={1}>
          {subtitle}
        </Text>
      ) : null}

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
            <Text style={styles.modelDemo} numberOfLines={1}>
              {t('model.demoTag')}
            </Text>
          ) : null}
          <Text style={styles.modelCaret} numberOfLines={1}>
            ▾
          </Text>
        </Pressable>
      ) : null}

      {onPressTheme && layout.showTheme ? (
        <Pressable
          onPress={onPressTheme}
          hitSlop={7}
          testID="theme-button"
          accessibilityRole="button"
          accessibilityLabel={themeAria}
          accessibilityHint={t('mobile.theme.button')}
          style={({ pressed }) => [styles.themeButton, pressed && styles.themeButtonPressed]}
        >
          <Text style={styles.themeGlyph} numberOfLines={1}>
            {themeGlyph(pref)}
          </Text>
        </Pressable>
      ) : null}

      {onPressMenu ? (
        <Pressable
          onPress={onPressMenu}
          hitSlop={7}
          testID="topbar-menu"
          accessibilityRole="button"
          accessibilityLabel={t('mobile.topbar.menuAria')}
          accessibilityHint={t('mobile.details.subtitle')}
          style={({ pressed }) => [styles.menu, pressed && styles.menuPressed]}
        >
          <Text style={styles.menuGlyph} numberOfLines={1}>
            ⋯
          </Text>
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
      marginLeft: spacing.sm,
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
      marginLeft: spacing.sm,
      fontSize: 11,
      color: colors.muted,
    },
    machineButton: {
      flexShrink: 1,
      minWidth: 0,
      height: TOPBAR_CONTROL_SIZE,
      marginLeft: 8,
      paddingHorizontal: 8,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      backgroundColor: 'transparent',
    },
    machineText: {
      flexShrink: 1,
      minWidth: 0,
      fontSize: 11,
      fontWeight: '600',
      color: colors.text,
    },
    spacer: {
      flex: 1,
      minWidth: spacing.sm,
    },
    modelChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      height: TOPBAR_CONTROL_SIZE,
      paddingHorizontal: 8,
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
    /** 30pt painted box; `hitSlop` keeps the 44pt touch target. */
    themeButton: {
      width: TOPBAR_CONTROL_SIZE,
      height: TOPBAR_CONTROL_SIZE,
      marginLeft: spacing.sm,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.sm,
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
      width: TOPBAR_CONTROL_SIZE,
      height: TOPBAR_CONTROL_SIZE,
      marginLeft: spacing.sm,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.sm,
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
