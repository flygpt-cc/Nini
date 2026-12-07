/**
 * Tail `background` row (design §5.1–§5.2): `▣ 2 个后台任务 · 1 运行中`.
 *
 * Data source is `GET /api/shell/jobs?session=<id>`, gated by the
 * `shell.background` capability. The rows live in `state.jobs`, written by the
 * store's puller (`src/sessions/jobs.ts` — open / switch, `turn.finished`,
 * foreground resume), and `ChatScreen` hands them to `group()`. An older daemon
 * never gets the request, so this block simply never exists there.
 */

import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import type { BackgroundBlock } from '../transcript/blocks';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { RunningMark, runningTextColor } from './RunningMark';

export interface BackgroundRowProps {
  block: BackgroundBlock;
}

export function BackgroundRow({ block }: BackgroundRowProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [open, setOpen] = useState(false);
  const label =
    block.running > 0
      ? t('mobile.background.tail', { count: block.total, running: block.running })
      : t('mobile.background.tailIdle', { count: block.total });

  return (
    <View style={styles.wrap} testID={`background-row-${block.total}`}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={label}
        onPress={() => setOpen((value) => !value)}
        style={({ pressed }) => [styles.head, pressed ? styles.pressed : null]}
      >
        <Text style={[styles.glyph, { color: colors.indigo }]}>▣</Text>
        {block.running > 0 ? <RunningMark /> : null}
        <Text
          style={[styles.label, block.running > 0 ? { color: runningTextColor(colors) } : null]}
          numberOfLines={1}
        >
          {label}
        </Text>
        <Text style={styles.caret}>{open ? '⌄' : '›'}</Text>
      </Pressable>
      {open
        ? block.jobs.map((job) => (
            <View key={job.id} style={styles.job}>
              <Text style={styles.jobId} numberOfLines={1}>
                {job.id}
              </Text>
              <Text style={styles.jobCommand} numberOfLines={1}>
                {job.command ?? ''}
              </Text>
              <Text style={styles.jobStatus}>
                {job.status === 'running'
                  ? t('status.session.running')
                  : t('mobile.background.done')}
              </Text>
            </View>
          ))
        : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: {
      marginHorizontal: spacing.lg,
      marginBottom: spacing.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      overflow: 'hidden',
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    pressed: {
      backgroundColor: colors.selected,
    },
    glyph: {
      fontSize: 12,
      fontWeight: '700',
    },
    label: {
      flexShrink: 1,
      fontSize: 12,
      color: colors.muted,
      fontWeight: '600',
    },
    caret: {
      marginLeft: 'auto',
      fontSize: 12,
      color: colors.faint,
    },
    job: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    jobId: {
      fontSize: 11,
      color: colors.text,
      fontFamily: mono,
    },
    jobCommand: {
      flexShrink: 1,
      fontSize: 10,
      color: colors.muted,
      fontFamily: mono,
    },
    jobStatus: {
      marginLeft: 'auto',
      fontSize: 10,
      color: colors.faint,
    },
  });
