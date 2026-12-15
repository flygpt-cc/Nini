import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { verifyReplayEntry, type ReplayEntry } from '../entertainment/replay';
import { t } from '../i18n';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

/**
 * 回放页 (T783) — read-only replay of a finished run.
 *
 * `verifyReplayEntry` recomputes the T770 hash chain and re-executes the
 * recorded inputs; tampering is shown as 「回放已损坏」.
 */
export function EntertainmentReplayScreen({
  entry,
  onBack,
}: {
  entry: ReplayEntry;
  onBack: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const check = verifyReplayEntry(entry);
  return (
    <View testID="entertainment-replay" style={styles.root}>
      <View style={styles.header}>
        <Pressable testID="entertainment-replay-back" onPress={onBack} accessibilityRole="button">
          <Text style={styles.headerAction}>{t('entertainment.replay.back')}</Text>
        </Pressable>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {entry.title}
        </Text>
        <Text style={styles.headerMeta}>{entry.turns}</Text>
      </View>
      {!check.ok ? (
        <Text testID="entertainment-replay-corrupt" style={styles.banner}>
          {t(check.messageKey)}
        </Text>
      ) : (
        <ScrollView testID="entertainment-replay-turns" style={styles.scroll}>
          <Text style={styles.subtitle}>
            {entry.outcomeTitle ?? t('entertainment.run.outcome')}
          </Text>
          {check.timeline.map((turn) => (
            <View
              key={turn.index}
              testID={`entertainment-replay-turn-${turn.index}`}
              style={styles.turn}
            >
              <Text style={styles.turnTitle}>
                {t('entertainment.replay.turn', { turn: turn.index, label: turn.label })}
              </Text>
              {turn.narration.map((line, index) => (
                <Text key={index} style={styles.line}>
                  {line}
                </Text>
              ))}
            </View>
          ))}
        </ScrollView>
      )}
    </View>
  );
}

const makeStyles = (palette: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: palette.bg },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: palette.line,
    },
    headerAction: { fontSize: 13, color: palette.indigoText },
    headerTitle: { flex: 1, fontSize: 15, fontWeight: '600', color: palette.text },
    headerMeta: { fontSize: 11, color: palette.faint },
    banner: {
      marginHorizontal: spacing.lg,
      marginTop: spacing.sm,
      fontSize: 12,
      lineHeight: 18,
      color: palette.warn,
    },
    scroll: { flex: 1, paddingHorizontal: spacing.lg },
    subtitle: { fontSize: 12, color: palette.muted, marginVertical: spacing.sm },
    turn: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: palette.line,
      borderRadius: radius.md,
      padding: spacing.md,
      marginBottom: spacing.sm,
      backgroundColor: palette.surface,
      gap: 4,
    },
    turnTitle: { fontSize: 11, color: palette.faint },
    line: { fontSize: 14, lineHeight: 21, color: palette.text },
  });
