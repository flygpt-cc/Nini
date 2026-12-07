/**
 * Full reasoning view — the "big block" the one-line marker opens (design §6.3).
 *
 * The transcript only ever paints `▸ 推理 · 第 3 步` (a constant-height row, see
 * `PartRow.tsx`), so the complete text needs somewhere else to live. This sheet
 * is that place: one scrollable body, opened by tapping the marker, dismissed by
 * the scrim, the ✕ or (Android) the back gesture.
 *
 * It is a single Modal owned by `ChatScreen` — not one Modal per virtualised row
 * — so a recycled row can never leave an orphaned overlay behind.
 */

import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { reasoningLineCount, reasoningMarkerLabel } from '../transcript/reasoning';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface ReasoningSheetProps {
  visible: boolean;
  /** Full reasoning text of the step the user tapped. */
  text: string;
  /** 1-based step within the turn; 0 when unknown. */
  step: number;
  onClose(): void;
}

export function ReasoningSheet({ visible, text, step, onClose }: ReasoningSheetProps) {
  const styles = useThemedStyles(makeStyles);
  const title = reasoningMarkerLabel({
    word: t('model.reasoning'),
    step,
    template: t('mobile.reasoning.step'),
  });
  const lines = reasoningLineCount(text);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        accessibilityLabel={t('action.close')}
        testID="reasoning-sheet-scrim"
      />
      <View style={styles.sheet} accessibilityViewIsModal testID="reasoning-sheet">
        <View style={styles.head}>
          <View style={styles.headTexts}>
            <Text style={styles.title} numberOfLines={1}>
              {title}
            </Text>
            {lines > 0 ? (
              <Text style={styles.subtitle}>{`${lines} ${t('mobile.reasoning.unit')}`}</Text>
            ) : null}
          </View>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel={t('action.close')}
            testID="reasoning-sheet-close"
          >
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>
        <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
          <Text style={styles.text} selectable>
            {text}
          </Text>
        </ScrollView>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.42)',
    },
    sheet: {
      maxHeight: '76%',
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.elevated,
      paddingBottom: spacing.lg,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    headTexts: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    title: {
      fontSize: 10,
      letterSpacing: 0.5,
      textTransform: 'uppercase',
      color: colors.muted,
    },
    subtitle: {
      fontSize: 10,
      color: colors.faint,
    },
    close: {
      fontSize: 20,
      lineHeight: 22,
      color: colors.muted,
    },
    body: {
      paddingHorizontal: spacing.lg,
    },
    bodyContent: {
      paddingBottom: spacing.md,
    },
    text: {
      fontSize: 13,
      lineHeight: 19,
      color: colors.text,
      fontStyle: 'italic',
    },
  });
