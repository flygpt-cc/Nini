/**
 * Manage one paired machine.
 *
 * Three actions, all scoped to the selected address-book row:
 *
 *   1. rename — only the display name changes (`machineId` stays the key);
 *   2. pair again with a new code — closes the sheet and hands the row back to
 *      the connect screen, which prefills the relay + focuses the code field
 *      and tells the store to update this record's token instead of adding one;
 *   3. delete — native confirmation, then the row is removed.
 *
 * The token is shown masked (`••••` + last four) just like the list row.
 */

import { useEffect, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { formatStamp } from '../format/time';
import { t } from '../i18n';
import {
  isPairingExpired,
  isPairingRevoked,
  maskClientToken,
  type Pairing,
} from '../pairings/store';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface PairingSheetProps {
  visible: boolean;
  pairing: Pairing | null;
  onClose(): void;
  /** Only the display name; identity is `machineId`. */
  onRename(name: string): void;
  /** Close the sheet and let the connect screen ask for a fresh code. */
  onUpdateCode(pairing: Pairing): void;
  onDelete(): void;
}

const SHEET_MAX_WIDTH = 520;

export function PairingSheet({
  visible,
  pairing,
  onClose,
  onRename,
  onUpdateCode,
  onDelete,
}: PairingSheetProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const [name, setName] = useState('');
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setName(pairing?.machine ?? '');
    setFocused(false);
  }, [visible, pairing?.id, pairing?.machine]);

  const revoked = pairing ? isPairingRevoked(pairing) : false;
  const expired = pairing ? !revoked && isPairingExpired(pairing) : false;

  const confirmDelete = () => {
    if (!pairing) return;
    Alert.alert(
      t('mobile.pairings.deleteTitle'),
      t('mobile.pairings.deleteMessage', { name: pairing.machine }),
      [
        { text: t('action.cancel'), style: 'cancel' },
        {
          text: t('mobile.pairings.deleteConfirm'),
          style: 'destructive',
          onPress: () => {
            onDelete();
            onClose();
          },
        },
      ],
    );
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.overlay}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityLabel={t('action.close')}
        />
        <View
          style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, spacing.lg) }]}
          accessibilityViewIsModal
        >
          <View style={styles.grab} />
          <View style={styles.head}>
            <View style={styles.headTexts}>
              <Text style={styles.title}>{t('mobile.pairings.manageTitle')}</Text>
              <Text style={styles.subtitle} numberOfLines={1}>
                {pairing?.machine ?? ''}
              </Text>
            </View>
            <Pressable
              onPress={onClose}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel={t('action.close')}
              style={({ pressed }) => [styles.closeButton, pressed ? styles.pressed : null]}
            >
              <Text style={styles.closeGlyph}>×</Text>
            </Pressable>
          </View>

          {pairing ? (
            <View style={styles.facts}>
              <Text style={styles.fact} numberOfLines={1} ellipsizeMode="middle">
                {t('mobile.pairings.machineId', { id: pairing.machineId })}
              </Text>
              <Text style={[styles.fact, expired || revoked ? styles.warnText : null]}>
                {t('mobile.pairings.token', {
                  token: maskClientToken(pairing.clientToken),
                })}
                {' · '}
                {revoked
                  ? t('mobile.pairings.revokedChip')
                  : expired
                    ? t('mobile.pairings.expired')
                    : pairing.expiresAt
                      ? t('mobile.pairings.validUntil', { time: formatStamp(pairing.expiresAt) })
                      : t('mobile.pairings.neverExpires')}
              </Text>
              {/* T961 — say *why* this row cannot reconnect, right next to the
                  "pair again with a new code" button that fixes it. */}
              {revoked ? (
                <Text testID="pairing-revoked-note" style={styles.warnText}>
                  {t('mobile.pairings.revokedHint')}
                </Text>
              ) : null}
              <Text style={styles.relay} numberOfLines={1} ellipsizeMode="middle">
                {pairing.relayUrl}
              </Text>
            </View>
          ) : null}

          <View style={styles.divider} />

          <Text style={styles.label}>{t('mobile.pairings.nameLabel')}</Text>
          <View style={styles.nameRow}>
            <TextInput
              testID="pairing-name-input"
              value={name}
              onChangeText={setName}
              placeholder={t('mobile.pairings.namePlaceholder')}
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoCorrect={false}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              style={[styles.input, focused ? styles.inputFocused : null]}
            />
            <Pressable
              testID="pairing-rename-save"
              onPress={() => {
                if (pairing) onRename(name);
                onClose();
              }}
              accessibilityRole="button"
              style={({ pressed }) => [styles.smallButton, pressed ? styles.pressed : null]}
            >
              <Text style={styles.smallButtonText}>{t('mobile.pairings.saveName')}</Text>
            </Pressable>
          </View>

          <Pressable
            testID="pairing-update-code"
            onPress={() => {
              if (!pairing) return;
              onUpdateCode(pairing);
              onClose();
            }}
            accessibilityRole="button"
            style={({ pressed }) => [styles.updateButton, pressed ? styles.pressed : null]}
          >
            <Text style={styles.updateText}>{t('mobile.pairings.updateCode')}</Text>
          </Pressable>
          <Text style={styles.updateHint}>{t('mobile.pairings.updateHint')}</Text>

          <Pressable
            testID="pairing-delete"
            onPress={confirmDelete}
            accessibilityRole="button"
            style={({ pressed }) => [styles.deleteButton, pressed ? styles.pressed : null]}
          >
            <Text style={styles.deleteText}>{t('mobile.pairings.delete')}</Text>
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    overlay: {
      flex: 1,
      justifyContent: 'flex-end',
      alignItems: 'center',
      backgroundColor: 'rgba(0,0,0,0.55)',
    },
    sheet: {
      width: '100%',
      maxWidth: SHEET_MAX_WIDTH,
      gap: 6,
      backgroundColor: colors.elevated,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      paddingHorizontal: spacing.lg,
    },
    grab: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      marginTop: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: colors.lineStrong,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingTop: spacing.sm,
    },
    headTexts: {
      flex: 1,
      gap: 1,
    },
    title: {
      fontSize: 16,
      fontWeight: '700',
      color: colors.text,
    },
    subtitle: {
      fontSize: 11,
      color: colors.faint,
    },
    closeButton: {
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
    },
    closeGlyph: {
      fontSize: 17,
      lineHeight: 20,
      color: colors.muted,
    },
    pressed: {
      opacity: 0.6,
    },
    facts: {
      gap: 2,
      paddingVertical: spacing.xs,
    },
    fact: {
      fontSize: 11,
      color: colors.muted,
    },
    warnText: {
      color: colors.warn,
    },
    relay: {
      fontSize: 10,
      color: colors.faint,
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.line,
      marginVertical: spacing.xs,
    },
    label: {
      fontSize: 11,
      fontWeight: '700',
      textTransform: 'uppercase',
      letterSpacing: 0.6,
      color: colors.faint,
    },
    nameRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    input: {
      flex: 1,
      minWidth: 0,
      paddingHorizontal: spacing.md,
      paddingVertical: 11,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.inlineCodeBg,
      color: colors.text,
      fontSize: 14,
    },
    inputFocused: {
      borderColor: colors.indigo,
    },
    smallButton: {
      minHeight: 44,
      paddingHorizontal: spacing.md,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    smallButtonText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.text,
    },
    updateButton: {
      minHeight: 44,
      marginTop: spacing.sm,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
    },
    updateText: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.indigoText,
    },
    updateHint: {
      fontSize: 11,
      lineHeight: 16,
      color: colors.faint,
    },
    deleteButton: {
      minHeight: 44,
      marginTop: spacing.xs,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
    },
    deleteText: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.error,
    },
  });
