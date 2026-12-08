import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { COMPOSER_QUEUE_GAP } from '../composer/card-layout';
import { QUEUE_ROW_HEIGHT, QUEUE_TEXT_MAX_CHARS, QUEUE_TITLE_HEIGHT } from '../queue/layout';
import { queueTextPreview, type QueueItem } from '../queue/state';
import { formatNumber } from '../store/selectors';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

/**
 * The waiting-prompt strip (contract §28), one line above the composer.
 *
 * `#1` is the head of the FIFO (the next prompt to run). Each row carries the
 * first 50 characters of the draft plus two 30pt affordances:
 *
 *   ↑  promote → POST …/queue/{id}/promote  (moves the row to #1)
 *   ×  remove  → DELETE …/queue/{id}
 *
 * The strip never grows past three rows (`queueBarHeight`); a fourth prompt
 * scrolls inside it. Empty ⇒ the component renders nothing at all, so an idle
 * session keeps the exact composer layout from N88 (no reserved gap).
 */
export interface QueueBarProps {
  items: QueueItem[];
  onPromote(queueId: string): void;
  onRemove(queueId: string): void;
  /** Height the strip may paint (from `queueLayout`); 0 = hidden. */
  maxHeight: number;
  /** Rows visible inside that height. */
  rowsHeight: number;
  /**
   * Width of the composer card: the strip is exactly as wide as the card and
   * centred in the same column, 8pt above it (`docs/brand/COMPOSER.md`).
   */
  width?: number;
}

export function QueueBar({ items, onPromote, onRemove, maxHeight, rowsHeight, width }: QueueBarProps) {
  const styles = useThemedStyles(makeStyles);
  if (items.length === 0 || maxHeight <= 0) return null;
  return (
    <View
      testID="composer-queue"
      style={[styles.bar, width && width > 0 ? { width } : null, { maxHeight }]}
    >
      <View style={styles.titleRow}>
        <Text style={styles.title} numberOfLines={1} testID="composer-queue-title">
          {t('mobile.queue.title', { count: formatNumber(items.length) })}
        </Text>
        <Text style={styles.hint} numberOfLines={1}>
          {t('mobile.queue.priorityHint')}
        </Text>
      </View>
      <ScrollView
        style={[styles.list, { maxHeight: Math.max(QUEUE_ROW_HEIGHT, rowsHeight) }]}
        keyboardShouldPersistTaps="always"
        keyboardDismissMode="none"
        bounces={false}
      >
        {items.map((item, index) => {
          const position = index + 1;
          const preview = queueTextPreview(item.text, QUEUE_TEXT_MAX_CHARS);
          return (
            <View key={item.queue_id} style={styles.row} testID={`composer-queue-row-${position}`}>
              <Text
                style={styles.position}
                accessibilityLabel={t('mobile.queue.item', { position })}
              >
                #{position}
              </Text>
              <Text style={styles.text} numberOfLines={1} ellipsizeMode="tail">
                {preview}
              </Text>
              {position <= 1 ? (
                // Already first: there is nothing to promote, so this is a
                // *label* (no Pressable, no press feedback) — a dimmed button
                // would still invite a tap that does nothing.
                <Text
                  style={styles.headLabel}
                  testID={`composer-queue-head-label-${position}`}
                  accessibilityLabel={t('mobile.queue.atHead')}
                  numberOfLines={1}
                >
                  {t('mobile.queue.atHead')}
                </Text>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('mobile.queue.promote', { position })}
                  testID={`composer-queue-promote-${position}`}
                  hitSlop={8}
                  onPress={() => onPromote(item.queue_id)}
                  style={({ pressed }) => [styles.action, pressed ? styles.pressed : null]}
                >
                  <Text style={styles.promoteIcon}>↑</Text>
                </Pressable>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('mobile.queue.remove', { position })}
                testID={`composer-queue-remove-${position}`}
                hitSlop={8}
                onPress={() => onRemove(item.queue_id)}
                style={({ pressed }) => [styles.action, pressed ? styles.pressed : null]}
              >
                <Text style={styles.removeIcon}>×</Text>
              </Pressable>
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    bar: {
      // Same width as the composer card, centred in the same column, 8pt above
      // it (`COMPOSER_QUEUE_GAP`); no horizontal margin of its own, the width
      // already includes the 16/14pt gutters.
      alignSelf: 'center',
      marginBottom: COMPOSER_QUEUE_GAP,
      paddingHorizontal: spacing.md,
      paddingBottom: 4,
      borderRadius: radius.sm,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      overflow: 'hidden',
    },
    titleRow: {
      height: QUEUE_TITLE_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    title: {
      flexShrink: 1,
      fontSize: 10,
      letterSpacing: 0.4,
      color: colors.muted,
    },
    hint: {
      marginLeft: 'auto',
      fontSize: 10,
      color: colors.faint,
    },
    list: {
      flexGrow: 0,
    },
    row: {
      height: QUEUE_ROW_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    position: {
      width: 22,
      fontSize: 11,
      fontVariant: ['tabular-nums'],
      color: colors.faint,
    },
    text: {
      flex: 1,
      fontSize: 12,
      color: colors.text,
    },
    action: {
      width: 30,
      height: QUEUE_ROW_HEIGHT,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.sm,
    },
    /**
     * Slot of the `↑` it replaces (30pt, same height), so the row's rhythm and
     * the 390pt width budget (`queue-layout.test.mjs`) are unchanged — but
     * nothing here reacts to a touch: it is a state label, not a control.
     */
    headLabel: {
      width: 30,
      fontSize: 9,
      textAlign: 'center',
      color: colors.faint,
    },
    pressed: {
      backgroundColor: colors.selected,
    },
    promoteIcon: {
      fontSize: 14,
      lineHeight: 16,
      color: colors.indigoText,
    },
    removeIcon: {
      fontSize: 16,
      lineHeight: 18,
      color: colors.muted,
    },
  });
