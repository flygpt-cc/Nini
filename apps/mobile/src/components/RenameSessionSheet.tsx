/**
 * Rename one session (contract §35).
 *
 * A bottom sheet with one text field, the native chrome the app already uses
 * for `PairingSheet` (`Modal` + `KeyboardAvoidingView` + safe-area padding), so
 * the phone, the iPad and Android all get the same behaviour without
 * `Alert.prompt` (iOS-only) and without a platform fork.
 *
 * What must hold:
 *   - the field is pre-filled with the current title and focused with its text
 *     selected, so typing replaces it;
 *   - 保存 stays **disabled** while the value trims to an empty title (§35: a
 *     title is 1..200 characters after `strip()`), which is what makes "空标题
 *     ／不可提交" a property of the UI and not just of the store;
 *   - a failure is rendered in place (the store already rolled the row back, so
 *     the old title is what the list shows).
 */

import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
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

import type { Session } from '../api/types';
import { t } from '../i18n';
import { canSubmitSessionTitle, normalizeSessionTitle } from '../sessions/rename';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface RenameSessionSheetProps {
  /** The row being renamed; `null` closes the sheet. */
  session: Session | null;
  saving: boolean;
  error: string | null;
  onCancel(): void;
  /** Receives the normalized title (never blank). */
  onSubmit(title: string): void;
}

/** Widest the sheet gets on an iPad; on a phone it is the full window width. */
const SHEET_MAX_WIDTH = 520;

export function RenameSessionSheet({
  session,
  saving,
  error,
  onCancel,
  onSubmit,
}: RenameSessionSheetProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const [value, setValue] = useState('');
  const [focused, setFocused] = useState(false);

  const sessionId = session?.id;
  const sessionTitle = session?.title;

  // Prefill from the row each time it opens (never while the user types).
  // T1000: depend on the two scalars instead of `session` — the object identity
  // changes on list refreshes while the user is typing, and re-running on that
  // would overwrite the draft. The previous `[session?.id, session?.title]`
  // already had this narrow intent; reading only the scalars inside keeps it
  // without a suppression comment.
  useEffect(() => {
    if (sessionId === undefined && sessionTitle === undefined) return;
    setValue(sessionTitle ?? '');
    setFocused(false);
  }, [sessionId, sessionTitle]);

  const canSave = canSubmitSessionTitle(value) && !saving;
  const submit = () => {
    if (!canSave) return;
    const clean = normalizeSessionTitle(value);
    if (clean === null) return;
    onSubmit(clean);
  };

  return (
    <Modal
      visible={session !== null}
      transparent
      animationType="fade"
      onRequestClose={saving ? undefined : onCancel}
    >
      <KeyboardAvoidingView
        style={styles.overlay}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={saving ? undefined : onCancel}
          accessibilityLabel={t('action.cancel')}
        />
        <View
          style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, spacing.lg) }]}
          accessibilityViewIsModal
        >
          <View style={styles.grab} />
          <View style={styles.head}>
            <View style={styles.headTexts}>
              <Text style={styles.title}>{t('session.renameTitle')}</Text>
              <Text style={styles.subtitle} numberOfLines={1}>
                {session?.title || session?.id || ''}
              </Text>
            </View>
            <Pressable
              onPress={onCancel}
              disabled={saving}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel={t('action.cancel')}
              style={({ pressed }) => [styles.closeButton, pressed ? styles.pressed : null]}
            >
              <Text style={styles.closeGlyph}>×</Text>
            </Pressable>
          </View>

          <Text style={styles.label}>{t('session.renameLabel')}</Text>
          <TextInput
            testID="session-rename-input"
            value={value}
            onChangeText={setValue}
            placeholder={t('session.renamePlaceholder')}
            placeholderTextColor={colors.faint}
            maxLength={200}
            autoFocus
            editable={!saving}
            returnKeyType="done"
            onSubmitEditing={submit}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            accessibilityLabel={t('session.renameAria', { title: session?.title ?? '' })}
            style={[styles.input, focused ? styles.inputFocused : null]}
          />
          {!canSubmitSessionTitle(value) ? (
            <Text style={styles.warnText} testID="session-rename-empty">
              {t('session.renameEmpty')}
            </Text>
          ) : (
            <Text style={styles.hint}>{t('session.renameHint')}</Text>
          )}
          {error ? (
            <Text style={styles.errorText} testID="session-rename-error">
              {error}
            </Text>
          ) : null}

          <View style={styles.actions}>
            <Pressable
              onPress={onCancel}
              disabled={saving}
              accessibilityRole="button"
              accessibilityLabel={t('action.cancel')}
              style={({ pressed }) => [styles.cancelButton, pressed ? styles.pressed : null]}
            >
              <Text style={styles.cancelText}>{t('action.cancel')}</Text>
            </Pressable>
            <Pressable
              testID="session-rename-save"
              onPress={submit}
              disabled={!canSave}
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSave }}
              style={({ pressed }) => [
                styles.saveButton,
                !canSave ? styles.disabled : null,
                pressed ? styles.pressed : null,
              ]}
            >
              {saving ? (
                <ActivityIndicator color={colors.onPrimary} size="small" />
              ) : (
                <Text style={styles.saveText}>{t('session.renameSave')}</Text>
              )}
            </Pressable>
          </View>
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
    label: {
      marginTop: spacing.xs,
      fontSize: 11,
      fontWeight: '700',
      textTransform: 'uppercase',
      letterSpacing: 0.6,
      color: colors.faint,
    },
    input: {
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
    hint: {
      fontSize: 11,
      color: colors.faint,
    },
    warnText: {
      fontSize: 11,
      color: colors.warn,
    },
    errorText: {
      fontSize: 12,
      color: colors.error,
    },
    actions: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: spacing.sm,
      paddingTop: spacing.sm,
    },
    cancelButton: {
      minHeight: 44,
      paddingHorizontal: spacing.lg,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    cancelText: {
      fontSize: 13,
      color: colors.text,
    },
    saveButton: {
      minHeight: 44,
      minWidth: 88,
      paddingHorizontal: spacing.lg,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.md,
      backgroundColor: colors.primary,
    },
    saveText: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.onPrimary,
    },
    disabled: {
      opacity: 0.45,
    },
  });
