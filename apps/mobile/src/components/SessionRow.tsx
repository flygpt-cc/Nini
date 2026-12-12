import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { Session } from '../api/types';
import { t } from '../i18n';
import { replicaBadgeCopy } from '../lib/localStateUi';
import { badgeAria, badgeText, childMetaLine } from '../sessions/subagent-copy';
import {
  hasOverflowChildren,
  inlineChildList,
  type SubagentChild,
  type SubagentSummary,
} from '../sessions/subagents';
import { formatRelative, sessionStatusLabel } from '../store/selectors';
import { sessionRowMeta } from '../sessions/engine';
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
  /** Contract §33: the parent's children, when it has any. Omitted = no fold UI. */
  summary?: SubagentSummary | null;
  /** Inline list open? The list owns this so only one parent is expanded. */
  expanded?: boolean;
  /** Tap the badge: expand / collapse the inline list. */
  onToggleSubagents?(session: Session): void;
  /** Tap an inline child: open the read-only sub-session. */
  onOpenSubagent?(child: SubagentChild): void;
  /** `查看全部 N 个…`: open the sheet and lazily load `/children`. */
  onViewAllSubagents?(session: Session, summary: SubagentSummary): void;
  /**
   * 置顶 shows every pinned row, sub-sessions included. This is the `↳ label`
   * marker such a row carries; `null` for a root row.
   */
  subagentMarker?: string | null;
  /**
   * T818: when the caller has no `projects.select`, the row shows **no** project
   * marker — the `cwd` path is replaced by the model (or `—`).
   */
  projectVisible?: boolean;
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
  summary = null,
  expanded = false,
  onToggleSubagents,
  onOpenSubagent,
  onViewAllSubagents,
  subagentMarker = null,
  projectVisible = true,
}: SessionRowProps) {
  const [hovered, setHovered] = useState(false);
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const color = statusColor(session.status, colors);
  const title = session.title || session.id;
  const actionable = typeof onRequestActions === 'function';
  const isPinned = pinned ?? Boolean(session.pinned_at);
  const inlineChildren = summary ? inlineChildList(summary) : [];
  const overflow = summary ? hasOverflowChildren(summary) : false;
  // T730 parity: `local_state === 'replicas'` is the ONLY thing that shows the
  // pill. A wire row / pre-T727 row has no field and stays unmarked.
  const replica = replicaBadgeCopy(session);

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
        {subagentMarker ? (
          <Text
            style={styles.subagentMarker}
            numberOfLines={1}
            testID={`session-subagent-marker-${session.id}`}
          >
            {subagentMarker}
          </Text>
        ) : null}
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
        {replica ? (
          <Text
            style={styles.replicaBadge}
            numberOfLines={1}
            // The tooltip is the requirement («可能不是最新»); on a phone the
            // screen reader is where a tooltip lives.
            accessibilityLabel={replica.title}
            accessibilityHint={replica.title}
            testID={`session-replica-badge-${session.id}`}
          >
            {replica.label}
          </Text>
        ) : null}
        <View style={styles.statusPill}>
          <View style={[styles.statusDot, { backgroundColor: color }]} />
          <Text style={[styles.statusText, { color }]}>{sessionStatusLabel(session.status)}</Text>
        </View>
      </View>
      <View style={styles.footer}>
        <Text style={styles.meta} numberOfLines={1}>
          {sessionRowMeta(session, projectVisible) || '—'}
        </Text>
        <Text style={styles.time}>
          {formatRelative(session.updated_at || session.created_at || '')}
        </Text>
      </View>
      {summary && typeof onToggleSubagents === 'function' ? (
        <View style={styles.subagents} testID={`session-subagents-${session.id}`}>
          <Pressable
            onPress={() => onToggleSubagents(session)}
            accessibilityRole="button"
            accessibilityLabel={badgeAria(summary)}
            accessibilityState={{ expanded }}
            hitSlop={8}
            testID={`session-subagents-toggle-${session.id}`}
            style={({ pressed }) => [styles.badge, pressed ? styles.pressed : null]}
          >
            <Text style={styles.badgeText} numberOfLines={1}>
              {badgeText(summary)}
            </Text>
          </Pressable>
          {expanded ? (
            <View
              style={styles.inline}
              accessibilityLabel={t('subagents.inlineAria', { title })}
              testID={`subagent-inline-list-${session.id}`}
            >
              {inlineChildren.map((child) => (
                <Pressable
                  key={child.id}
                  onPress={() => onOpenSubagent?.(child)}
                  accessibilityRole="button"
                  accessibilityLabel={`${child.label} ${childMetaLine(child)}`}
                  testID={`subagent-inline-${child.id}`}
                  style={({ pressed }) => [
                    styles.inlineRow,
                    pressed ? styles.inlinePressed : null,
                  ]}
                >
                  <Text style={styles.inlineLabel} numberOfLines={1}>
                    {child.label}
                  </Text>
                  <Text style={styles.inlineMeta} numberOfLines={1}>
                    {childMetaLine(child)}
                  </Text>
                </Pressable>
              ))}
              {overflow && typeof onViewAllSubagents === 'function' ? (
                <Pressable
                  onPress={() => onViewAllSubagents(session, summary)}
                  accessibilityRole="button"
                  testID={`subagent-viewall-${session.id}`}
                  style={({ pressed }) => [
                    styles.viewAll,
                    pressed ? styles.inlinePressed : null,
                  ]}
                >
                  <Text style={styles.viewAllText}>
                    {t('subagents.viewAll', { count: summary.total })}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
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
  subagentMarker: {
    flexShrink: 0,
    maxWidth: '45%',
    fontSize: 11,
    fontWeight: '700',
    color: colors.indigoText,
  },
  subagents: {
    gap: 2,
    paddingTop: 2,
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 5,
    paddingVertical: 2,
    paddingRight: 6,
  },
  badgeText: {
    flexShrink: 1,
    fontSize: 11,
    fontWeight: '700',
    color: colors.indigoText,
  },
  pressed: {
    opacity: 0.6,
  },
  inline: {
    marginTop: 2,
    marginLeft: 10,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: colors.lineStrong,
    paddingLeft: spacing.sm,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.sm,
    paddingHorizontal: 4,
  },
  inlinePressed: {
    backgroundColor: colors.selected,
  },
  inlineLabel: {
    flexShrink: 0,
    maxWidth: '40%',
    fontSize: 12,
    fontWeight: '600',
    color: colors.text,
  },
  inlineMeta: {
    flex: 1,
    fontSize: 11,
    color: colors.faint,
  },
  viewAll: {
    paddingVertical: 7,
    paddingHorizontal: 4,
  },
  viewAllText: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.indigoText,
  },
  titleSelected: {
    color: colors.text,
  },
  pinBadge: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.indigoText,
  },
  replicaBadge: {
    flexShrink: 1,
    fontSize: 10,
    fontWeight: '700',
    color: colors.faint,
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
