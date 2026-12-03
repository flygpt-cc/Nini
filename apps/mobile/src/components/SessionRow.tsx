import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { Session } from '../api/types';
import { formatStamp, sessionStatusLabel } from '../store/selectors';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface SessionRowProps {
  session: Session;
  onPress(sessionId: string): void;
  /** Highlight the open conversation (two-column layout). */
  selected?: boolean;
  /** Tighter padding for the sidebar rail. */
  compact?: boolean;
}

function statusColor(status: Session['status'], colors: Palette): string {
  if (status === 'running') return colors.warn;
  if (status === 'error') return colors.error;
  return colors.faint;
}

/**
 * One session row. Shared by the phone list and the iPad sidebar so the two
 * layouts cannot drift. iPadOS pointer hover (`onHoverIn`) only exists with a
 * trackpad/mouse, so the visual state is layered:
 *
 *   hover    → subtle raise, no rail
 *   selected → indigo rail + `selected` ground (keyboard/pointer focus)
 */
export function SessionRow({
  session,
  onPress,
  selected = false,
  compact = false,
}: SessionRowProps) {
  const [hovered, setHovered] = useState(false);
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const color = statusColor(session.status, colors);

  return (
    <Pressable
      onPress={() => onPress(session.id)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      testID={`session-row-${session.id}`}
      style={({ pressed }) => [
        styles.row,
        compact ? styles.rowCompact : null,
        hovered ? styles.rowHovered : null,
        selected ? styles.rowSelected : null,
        pressed ? styles.rowPressed : null,
      ]}
    >
      {selected ? <View style={styles.rail} /> : null}
      <View style={styles.header}>
        <Text style={[styles.title, selected ? styles.titleSelected : null]} numberOfLines={1}>
          {session.title || session.id}
        </Text>
        <View style={styles.statusPill}>
          <View style={[styles.statusDot, { backgroundColor: color }]} />
          <Text style={[styles.statusText, { color }]}>{sessionStatusLabel(session.status)}</Text>
        </View>
      </View>
      <View style={styles.footer}>
        <Text style={styles.meta} numberOfLines={1}>
          {session.cwd || session.model || '—'}
        </Text>
        <Text style={styles.time}>{formatStamp(session.updated_at || session.created_at)}</Text>
      </View>
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  row: {
    padding: spacing.md,
    marginBottom: spacing.sm,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    gap: spacing.xs,
    overflow: 'hidden',
  },
  rowCompact: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  rowHovered: {
    backgroundColor: colors.selected,
    borderColor: colors.lineStrong,
  },
  rowSelected: {
    backgroundColor: colors.selected,
    borderColor: colors.lineStrong,
  },
  rowPressed: {
    opacity: 0.72,
  },
  rail: {
    position: 'absolute',
    left: 0,
    top: 8,
    bottom: 8,
    width: 2,
    borderRadius: 1,
    backgroundColor: colors.indigo,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  title: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  titleSelected: {
    color: colors.text,
  },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: radius.pill,
  },
  statusText: {
    fontSize: 11,
    fontWeight: '600',
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  meta: {
    flex: 1,
    fontSize: 11,
    color: colors.faint,
  },
  time: {
    fontSize: 10,
    color: colors.faint,
  },
  });
