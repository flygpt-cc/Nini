/**
 * Relay address book on the connect screen.
 *
 * One row per paired **machine** (same machine + same relay = one row; two
 * machines behind one relay = two rows). Tapping a row reconnects with the
 * stored code + `clientToken` — no typing. Expired rows stay visible, carry an
 * "Expired" chip and, when tapped, ask for a new code instead of connecting.
 * T961 adds the same treatment for a **revoked** row (the relay refused its
 * token): a "Needs code" chip and a one-line reason, so the row cannot look
 * usable while its credential is dead.
 *
 * Tokens are never rendered in full: the row and the manage sheet show
 * `••••` + the last four characters only.
 */

import { Pressable, StyleSheet, Text, View } from 'react-native';

import { formatRelative, formatStamp } from '../format/time';
import { t } from '../i18n';
import {
  isPairingExpired,
  isPairingRevoked,
  maskClientToken,
  type Pairing,
} from '../pairings/store';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface PairingListProps {
  pairings: Pairing[];
  activeId: string;
  /** While a connection is being opened the rows cannot switch machines. */
  disabled?: boolean;
  /**
   * Paint the "Paired machines" caption. The details sheet supplies its own
   * group heading, so it turns this off to avoid a doubled label.
   */
  showLabel?: boolean;
  /** Empty-state hint override: the sheet has no code form beneath it. */
  emptyHint?: string;
  onSelect(pairing: Pairing): void;
  onManage(pairing: Pairing): void;
  /**
   * T972 — 「一键清理失效行」. Passed only by surfaces that can confirm the
   * action; the button renders only when at least one revoked row exists.
   */
  onClearRevoked?(): void;
}

export function PairingList({
  pairings,
  activeId,
  disabled = false,
  showLabel = true,
  emptyHint,
  onSelect,
  onManage,
  onClearRevoked,
}: PairingListProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const now = Date.now();
  const revokedCount = pairings.filter((pairing) => isPairingRevoked(pairing)).length;

  return (
    <View style={styles.block}>
      {showLabel ? <Text style={styles.label}>{t('mobile.pairings.title')}</Text> : null}

      {pairings.length === 0 ? (
        <View style={styles.empty} testID="pairings-empty">
          <Text style={styles.emptyTitle}>{t('mobile.pairings.empty')}</Text>
          <Text style={styles.emptyHint}>{emptyHint ?? t('mobile.pairings.emptyHint')}</Text>
        </View>
      ) : null}

      {pairings.map((pairing) => {
        // T961: revoked wins over expired — different cause, different copy.
        // A revoked row can still be the active id (the route just died), but
        // it is not the machine we are on: no tick, no "Current" chip.
        const revoked = isPairingRevoked(pairing);
        const expired = !revoked && isPairingExpired(pairing, now);
        const active = pairing.id === activeId && !revoked;
        return (
          <Pressable
            key={pairing.id}
            testID={`pairing-row-${pairing.id}`}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityState={{ selected: active, disabled }}
            accessibilityLabel={pairing.machine}
            accessibilityHint={
              revoked
                ? t('mobile.pairings.revokedMessage', { name: pairing.machine })
                : expired
                  ? t('mobile.pairings.expiredMessage', { name: pairing.machine })
                  : t('mobile.pairings.lastUsed', {
                      time: formatRelative(pairing.lastUsedAt, now),
                    })
            }
            onPress={() => onSelect(pairing)}
            style={({ pressed }) => [
              styles.row,
              active ? styles.rowActive : null,
              disabled ? styles.rowDisabled : null,
              pressed ? styles.rowPressed : null,
            ]}
          >
            <View style={styles.rowText}>
              <View style={styles.titleLine}>
                {active && !expired && !revoked ? (
                  <Text
                    testID={`pairing-current-${pairing.id}`}
                    accessibilityElementsHidden
                    importantForAccessibility="no"
                    style={styles.currentCheck}
                  >
                    ✓
                  </Text>
                ) : null}
                <Text style={styles.machine} numberOfLines={1}>
                  {pairing.machine}
                </Text>
                {revoked ? (
                  <Text testID={`pairing-revoked-${pairing.id}`} style={styles.revokedChip}>
                    {t('mobile.pairings.revokedChip')}
                  </Text>
                ) : expired ? (
                  <Text style={styles.expiredChip}>{t('mobile.pairings.expired')}</Text>
                ) : active ? (
                  <Text style={styles.currentChip}>{t('mobile.pairings.current')}</Text>
                ) : null}
              </View>
              <Text style={styles.meta} numberOfLines={1}>
                {maskClientToken(pairing.clientToken)}
                {' · '}
                {revoked
                  ? t('mobile.pairings.revokedHint')
                  : expired
                    ? t('mobile.pairings.validUntil', { time: formatStamp(pairing.expiresAt) })
                    : t('mobile.pairings.lastUsed', {
                        time: formatRelative(pairing.lastUsedAt, now),
                      })}
              </Text>
              <Text style={styles.relay} numberOfLines={1} ellipsizeMode="middle">
                {pairing.relayUrl}
              </Text>
            </View>

            <Pressable
              testID={`pairing-manage-${pairing.id}`}
              disabled={disabled}
              onPress={() => onManage(pairing)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.pairings.manage')}
              style={({ pressed }) => [styles.manageButton, pressed ? styles.pressed : null]}
            >
              <Text style={[styles.manageGlyph, { color: colors.muted }]}>⋯</Text>
            </Pressable>
          </Pressable>
        );
      })}

      {revokedCount > 0 && onClearRevoked ? (
        <Pressable
          testID="pairings-clear-revoked"
          disabled={disabled}
          onPress={onClearRevoked}
          accessibilityRole="button"
          accessibilityLabel={t('mobile.addressbook.clearRevoked', { n: revokedCount })}
          style={({ pressed }) => [
            styles.clearRevoked,
            disabled ? styles.rowDisabled : null,
            pressed ? styles.pressed : null,
          ]}
        >
          <Text style={styles.clearRevokedText}>
            {t('mobile.addressbook.clearRevoked', { n: revokedCount })}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    block: {
      gap: 6,
    },
    label: {
      fontSize: 11,
      fontWeight: '700',
      textTransform: 'uppercase',
      letterSpacing: 0.6,
      color: colors.faint,
    },
    empty: {
      gap: 3,
      padding: spacing.md,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.surface,
    },
    emptyTitle: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.muted,
    },
    emptyHint: {
      fontSize: 11,
      lineHeight: 16,
      color: colors.faint,
    },
    row: {
      minHeight: 60,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: 8,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: colors.surface,
      borderLeftWidth: 2,
      borderLeftColor: 'transparent',
    },
    rowActive: {
      backgroundColor: colors.selected,
      borderLeftColor: colors.indigo,
    },
    rowPressed: {
      opacity: 0.7,
    },
    rowDisabled: {
      opacity: 0.55,
    },
    rowText: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    titleLine: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    machine: {
      flexShrink: 1,
      fontSize: 14,
      fontWeight: '600',
      color: colors.text,
    },
    currentCheck: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.indigoText,
    },
    currentChip: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: radius.sm,
      overflow: 'hidden',
      backgroundColor: colors.inlineCodeBg,
      fontSize: 9,
      fontWeight: '700',
      letterSpacing: 0.4,
      color: colors.muted,
    },
    revokedChip: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: radius.sm,
      overflow: 'hidden',
      backgroundColor: colors.inlineCodeBg,
      fontSize: 9,
      fontWeight: '700',
      letterSpacing: 0.4,
      color: colors.error,
    },
    expiredChip: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: radius.sm,
      overflow: 'hidden',
      backgroundColor: colors.inlineCodeBg,
      fontSize: 9,
      fontWeight: '700',
      letterSpacing: 0.4,
      color: colors.warn,
    },
    meta: {
      fontSize: 11,
      color: colors.muted,
    },
    relay: {
      fontSize: 10,
      color: colors.faint,
    },
    manageButton: {
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.sm,
    },
    manageGlyph: {
      fontSize: 18,
      lineHeight: 20,
    },
    clearRevoked: {
      minHeight: 40,
      marginTop: 2,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
    },
    clearRevokedText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.error,
    },
    pressed: {
      opacity: 0.6,
    },
  });
