import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { Session } from '../api/types';
import { t } from '../i18n';
import { formatRelative, sessionStatusLabel } from '../store/selectors';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface SessionRowProps {
  session: Session;
  onPress(sessionId: string): void;
  /**
   * Long press or the row's `⋯` opens the action sheet (置顶 / 取消置顶 / 删除).
   * Omitted = the row has no action affordance (`SessionList` always passes it,
   * so phone and iPad expose the same entry point).
   */
  onRequestActions?(session: Session): void;
  /** Highlight the open conversation (two-column layout). */
  selected?: boolean;
  /** Tighter padding for the sidebar rail. */
  compact?: boolean;
  /** Render the 置顶 marker (contract §32). Defaults to the row's own `pinned_at`. */
  pinned?: boolean;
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
  onRequestActions,
  selected = false,
  compact = false,
  pinned,
}: SessionRowProps) {
  const [hovered, setHovered] = useState(false);
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const color = statusColor(session.status, colors);
  const title = session.title || session.id;
  const actionable = typeof onRequestActions === 'function';
  const isPinned = pinned ?? Boolean(session.pinned_at);

  return (
    <Pressable
      onPress={() => onPress(session.id)}
      // Long press is the primary gesture (works with a finger or the iPadOS
      // pointer); the `⋯` below is the discoverable equivalent. Both open the
      // same action sheet (置顶 / 取消置顶 / 删除), so touch and mouse end up in
      // one place.
      onLongPress={actionable ? () => onRequestActions(session) : undefined}
      delayLongPress={350}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      testID={`session-row-${session.id}`}
      style={({ pressed }) => [
        styles.row,
        compact ? styles.rowCompact : null,
        // Reserve the 44pt action column so the title is truncated, never
        // covered (the button is positioned, not stacked).
        actionable ? styles.rowWithAction : null,
        hovered ? styles.rowHovered : null,
        selected ? styles.rowSelected : null,
        pressed ? styles.rowPressed : null,
      ]}
    >
      {selected ? <View style={styles.rail} /> : null}
      <View style={styles.header}>
        <Text style={[styles.title, selected ? styles.titleSelected : null]} numberOfLines={1}>
          {title}
        </Text>
        {isPinned ? (
          <Text
            style={styles.pinBadge}
            accessibilityLabel={t('sessions.pin.aria', { title })}
            testID={`session-pin-${session.id}`}
          >
            {'★ '}
            {t('sessions.pin.badge')}
          </Text>
        ) : null}
        <View style={styles.statusPill}>
          <View style={[styles.statusDot, { backgroundColor: color }]} />
          <Text style={[styles.statusText, { color }]}>{sessionStatusLabel(session.status)}</Text>
        </View>
      </View>
      <View style={styles.footer}>
        <Text style={styles.meta} numberOfLines={1}>
          {session.cwd || session.model || '—'}
        </Text>
        <Text style={styles.time}>
          {formatRelative(session.updated_at || session.created_at || '')}
        </Text>
      </View>
      {actionable ? (
        <Pressable
          onPress={() => onRequestActions(session)}
          onLongPress={() => onRequestActions(session)}
          delayLongPress={350}
          accessibilityRole="button"
          accessibilityLabel={t('session.actionsTitle')}
          testID={`session-actions-${session.id}`}
          style={({ pressed }) => [styles.actionButton, pressed ? styles.actionPressed : null]}
        >
          <Text style={styles.actionGlyph}>⋯</Text>
        </Pressable>
      ) : null}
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
  // 44pt action column on the right; the content never runs underneath it.
  rowWithAction: {
    paddingRight: 44,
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
  /** ≥44pt tap target, pinned to the row's trailing edge. */
  actionButton: {
    position: 'absolute',
    right: 0,
    top: 0,
    bottom: 0,
    width: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
  },
  actionPressed: {
    backgroundColor: colors.line,
  },
  actionGlyph: {
    fontSize: 20,
    fontWeight: '600',
    lineHeight: 22,
    color: colors.faint,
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
  pinBadge: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.indigoText,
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
