/**
 * The session action menu, as a scrollable bottom sheet (T702).
 *
 * Why this exists at all: Android's `Alert` renders exactly three buttons
 * (`buttons.slice(0, 3)` in React Native's `Libraries/Alert/Alert.js`, the rest
 * discarded silently), and the phone menu needs 取消 · 置顶 · 重命名 · 删除 the
 * moment the daemon advertises `sessions.pin` **and** `sessions.rename` — so
 * 删除 was the button that got dropped. A `Modal` + row list has no such cap:
 * the row count follows the action list (`sessions/actions.ts`), and the body
 * scrolls instead of truncating, so the next action added can never push 删除
 * (or anything else) off the menu.
 *
 * Chrome rules (same as `ModelSheet` / `RenameSessionSheet`):
 *   - 取消 is a pinned footer row, never part of the scrolling area, so it is
 *     reachable no matter how many actions exist;
 *   - 删除 is the only `destructive` row and is painted in the error ink — the
 *     same affordance `Alert`'s `style: 'destructive'` gave, kept for the
 *     native confirm that still follows;
 *   - every row is a `Pressable` with `accessibilityRole="button"` and a
 *     `testID`, so `uiautomator dump` shows a tappable node per action.
 */

import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { t } from '../i18n';
import {
  sessionMenuRows,
  type SessionAction,
  type SessionMenuRow,
} from '../sessions/actions';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface SessionActionSheetProps {
  visible: boolean;
  /** Session title, shown above the rows; empty renders no header line. */
  title?: string;
  /** From `sessionActionsFor()`; the sheet renders every one of them. */
  actions: readonly SessionAction[];
  onPick(row: SessionMenuRow): void;
  onClose(): void;
}

/** Phone-height cap; the rows scroll inside it. */
const SHEET_MAX_HEIGHT = '72%';

export function SessionActionSheet({
  visible,
  title,
  actions,
  onPick,
  onClose,
}: SessionActionSheetProps) {
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const rows = sessionMenuRows(actions);
  // 取消 is chrome (always present, always last), so it is lifted out of the
  // scroll area and pinned to the bottom of the sheet.
  const cancel = rows[rows.length - 1];
  const actionRows = rows.slice(0, -1);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        accessibilityLabel={t('action.cancel')}
        testID="session-actions-backdrop"
      />
      <View
        style={[styles.sheet, { paddingBottom: spacing.sm + insets.bottom }]}
        accessibilityViewIsModal
        testID="session-actions-sheet"
      >
        <View style={styles.grab} />
        <View style={styles.head}>
          <Text style={styles.title} numberOfLines={1} testID="session-actions-title">
            {title || t('session.actionsTitle')}
          </Text>
        </View>
        <ScrollView
          style={styles.body}
          contentContainerStyle={styles.bodyContent}
          // A long list scrolls; it is never clipped into an invisible tail.
          showsVerticalScrollIndicator
        >
          {actionRows.map((row) => (
            <Pressable
              key={row.kind}
              onPress={() => onPick(row)}
              accessibilityRole="button"
              accessibilityLabel={row.label}
              testID={row.testID}
              style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
            >
              <Text style={[styles.rowLabel, row.destructive ? styles.rowDanger : null]}>
                {row.label}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
        <View style={styles.cancelWrap}>
          <Pressable
            onPress={() => onPick(cancel)}
            accessibilityRole="button"
            accessibilityLabel={cancel.label}
            testID={cancel.testID}
            style={({ pressed }) => [styles.row, styles.cancelRow, pressed ? styles.rowPressed : null]}
          >
            <Text style={[styles.rowLabel, styles.cancelLabel]}>{cancel.label}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: 'rgba(0,0,0,0.72)',
    },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      maxHeight: SHEET_MAX_HEIGHT,
      backgroundColor: colors.elevated,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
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
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
      paddingBottom: spacing.xs,
    },
    title: { fontSize: 12, color: colors.muted },
    body: { flexGrow: 0 },
    bodyContent: { paddingHorizontal: spacing.sm, paddingTop: spacing.xs },
    row: {
      minHeight: 48,
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
      borderRadius: radius.sm,
    },
    rowPressed: { backgroundColor: colors.selected },
    rowLabel: { fontSize: 15, color: colors.text },
    rowDanger: { color: colors.error },
    cancelWrap: {
      paddingHorizontal: spacing.sm,
      paddingTop: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    cancelRow: { marginBottom: spacing.xs },
    cancelLabel: { color: colors.muted },
  });
