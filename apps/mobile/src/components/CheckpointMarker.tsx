import { StyleSheet, Text, View } from 'react-native';

import { checkpointMarkerText } from '../store/checkpoints';
import { spacing, useThemedStyles, type Palette } from '../theme';

/**
 * Contract §34: one muted line under the message a checkpoint fired in.
 *
 * `count` is the message's attempt counter (1 → `↳ 已自动继续 ×1`), derived
 * from the session's checkpoint list, so an older service that never sends
 * `turn.checkpoint` renders nothing at all.
 *
 * Indented to the bubble's text column (16 pt row gutter + 12 pt bubble
 * padding) and pulled 8 pt closer so it reads as part of that message rather
 * than as a new block in the ledger.
 */
export function CheckpointMarker({ count }: { count: number }) {
  const styles = useThemedStyles(makeStyles);
  if (!Number.isFinite(count) || count < 1) return null;
  return (
    <View style={styles.row} testID="checkpoint-marker">
      <Text style={styles.text} numberOfLines={1}>
        {checkpointMarkerText(count)}
      </Text>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    row: {
      paddingLeft: spacing.lg + spacing.md,
      paddingRight: spacing.lg,
      marginTop: -spacing.sm,
      marginBottom: spacing.md,
    },
    text: {
      color: colors.muted,
      fontSize: 11,
      lineHeight: 15,
    },
  });
