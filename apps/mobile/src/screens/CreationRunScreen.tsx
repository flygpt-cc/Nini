import { useEffect, useSyncExternalStore } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { formatTokens } from '../creation/estimate';
import { usageTextKey, type CreationRunner } from '../creation/runner';
import { t } from '../i18n';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

/**
 * 生产进行中 (P3) — 一章一回合的进度面板.
 *
 * Everything visible comes from `CreationRunner.snapshot`: the chapter in
 * flight, how many are written, and the **real** usage the daemon reported. This
 * file starts no pipeline and composes no prompt — it asks the runner to start
 * (resume) or to pause, and renders the result.
 *
 * The two honest surfaces:
 *   - usage: real tokens, or 「未获取到用量」 — never calls × an average;
 *   - 停止: `abort` stops the turn; chapters already written stay on disk and
 *     the tokens already spent do not come back (§5.4). The copy says so.
 */
export function CreationRunScreen({
  runner,
  title,
  onExit,
}: {
  runner: CreationRunner;
  title: string;
  onExit(): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const snapshot = useSyncExternalStore(runner.subscribe, () => runner.snapshot);

  // Idle = the screen was opened before the run started (resumed work).
  useEffect(() => {
    if (snapshot.phase === 'idle' && !snapshot.running) void runner.start();
  }, [runner, snapshot.phase, snapshot.running]);

  const tokens = snapshot.usage
    ? formatTokens(snapshot.usage.input + snapshot.usage.output + snapshot.usage.reasoning)
    : null;

  const phaseLine = (): string => {
    if (snapshot.running) return t('creation.run.phase.running');
    if (snapshot.phase === 'done') return t('creation.run.phase.done');
    if (snapshot.phase === 'paused') {
      return t('creation.run.phase.paused', {
        tokens: tokens ?? t('creation.usage.missing'),
      });
    }
    if (snapshot.phase === 'failed') {
      return snapshot.error
        ? `${t('creation.run.phase.failed')} · ${snapshot.error.code}`
        : t('creation.run.phase.failed');
    }
    return t('creation.run.phase.running');
  };

  const done = snapshot.done;
  const units = snapshot.units;

  return (
    <View testID="creation-run" style={styles.root}>
      <View style={styles.header}>
        <Pressable testID="creation-run-back" onPress={onExit} accessibilityRole="button">
          <Text style={styles.headerAction}>{t('creation.run.back')}</Text>
        </Pressable>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {title}
        </Text>
        <Text style={styles.headerMeta}>
          {done}/{units}
        </Text>
      </View>

      <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
        <Text testID="creation-run-progress" style={styles.progress}>
          {t('creation.run.progress', {
            chapter: snapshot.chapter ?? done + 1,
            units,
            done,
          })}
        </Text>

        <Text style={styles.phase}>{phaseLine()}</Text>

        <Text testID="creation-run-usage" style={styles.usage}>
          {t(usageTextKey(snapshot.usage), {
            input: formatTokens(snapshot.usage?.input ?? 0),
            output: formatTokens(snapshot.usage?.output ?? 0),
          })}
        </Text>

        {snapshot.chapters.map((chapter) => (
          <Text key={chapter.index} style={styles.chapterRow}>
            {chapter.index} · {chapter.status}
          </Text>
        ))}

        <Text style={styles.note}>{t('creation.run.abortNote')}</Text>
      </ScrollView>

      <View style={styles.footer}>
        {snapshot.running ? (
          <Pressable
            testID="creation-run-pause"
            style={styles.secondary}
            onPress={() => void runner.pause()}
            accessibilityRole="button"
          >
            <Text style={styles.secondaryText}>{t('creation.run.pause')}</Text>
          </Pressable>
        ) : null}

        {!snapshot.running && snapshot.phase !== 'done' ? (
          <Pressable
            testID="creation-run-retry"
            style={styles.primary}
            onPress={() => void runner.start()}
            accessibilityRole="button"
          >
            <Text style={styles.primaryText}>{t('creation.run.retry')}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      gap: spacing.sm,
    },
    headerAction: { fontSize: 13, color: colors.indigoText },
    headerTitle: { fontSize: 15, fontWeight: '600', color: colors.text, flex: 1 },
    headerMeta: { fontSize: 11, color: colors.faint },
    body: { flex: 1 },
    bodyContent: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.sm },
    progress: { fontSize: 14, fontWeight: '600', color: colors.text },
    phase: { fontSize: 12, lineHeight: 19, color: colors.muted },
    usage: { fontSize: 12, color: colors.faint },
    chapterRow: { fontSize: 11, color: colors.faint },
    note: { marginTop: spacing.lg, fontSize: 11, lineHeight: 17, color: colors.faint },
    footer: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
    },
    primary: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.primary,
    },
    primaryText: { fontSize: 13, fontWeight: '600', color: colors.onPrimary },
    secondary: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    secondaryText: { fontSize: 13, color: colors.muted },
  });
