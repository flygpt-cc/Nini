/**
 * Tail `subagent` row (design §5.1–§5.2): the parent session's aggregate, one
 * line at the end of the transcript, `⇉` per §4 (the `↳` glyph belongs to
 * `checkpoint`).
 *
 * Why the tail and not history: §33 has no child↔tool-call field, so putting a
 * child inside the transcript could only guess; and a status flip
 * (`running → idle`) would jitter the middle of the history.
 *
 * Read-only by construction: rows open the child transcript, nothing else — no
 * send, no stop, no approval (a child view is `readOnly` in `ChatScreen`).
 * `children` is the capped sample the summary already carries, so the row paints
 * instantly and expands without a request.
 */

import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import { childMetaLine } from '../sessions/subagent-copy';
import { parseSubagentChild, type SubagentChild } from '../sessions/subagents';
import type { SubagentBlock } from '../transcript/blocks';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { RunningMark, runningTextColor } from './RunningMark';

export interface SubagentRowProps {
  block: SubagentBlock;
  /** Open a child transcript (read-only). Absent ⇒ the rows are inert text. */
  onOpenChild?(sessionId: string): void;
}

export function SubagentRow({ block, onOpenChild }: SubagentRowProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [open, setOpen] = useState(false);
  const children = block.children
    .map((raw) => parseSubagentChild(raw))
    .filter((child): child is SubagentChild => child !== null);
  const canExpand = children.length > 0;
  const label =
    block.running > 0
      ? t('mobile.subagents.tail', { count: block.total, running: block.running })
      : t('mobile.subagents.tailIdle', { count: block.total });

  return (
    <View style={styles.wrap} testID={`subagent-row-${block.total}`}>
      <Pressable
        accessibilityRole={canExpand ? 'button' : 'text'}
        accessibilityState={canExpand ? { expanded: open } : undefined}
        accessibilityLabel={label}
        disabled={!canExpand}
        onPress={() => setOpen((value) => !value)}
        style={({ pressed }) => [styles.head, pressed && canExpand ? styles.pressed : null]}
      >
        <Text style={[styles.glyph, { color: colors.indigo }]}>⇉</Text>
        {block.running > 0 ? <RunningMark /> : null}
        <Text
          style={[styles.label, block.running > 0 ? { color: runningTextColor(colors) } : null]}
          numberOfLines={1}
        >
          {label}
        </Text>
        {canExpand ? <Text style={styles.caret}>{open ? '⌄' : '›'}</Text> : null}
      </Pressable>
      {open
        ? children.map((child) => (
            <Pressable
              key={child.id}
              accessibilityRole={onOpenChild ? 'button' : 'text'}
              disabled={!onOpenChild}
              onPress={() => onOpenChild?.(child.id)}
              style={({ pressed }) => [styles.child, pressed ? styles.pressed : null]}
            >
              <Text style={styles.childLabel} numberOfLines={1}>
                ▸ {child.label ?? child.id}
              </Text>
              <Text style={styles.childMeta} numberOfLines={1}>
                {childMetaLine(child)}
              </Text>
            </Pressable>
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
    child: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      gap: 1,
    },
    childLabel: {
      fontSize: 12,
      color: colors.text,
    },
    childMeta: {
      fontSize: 10,
      color: colors.faint,
    },
  });
