/**
 * Project filter (design: 机器 → 项目 → 会话).
 *
 * A bottom sheet opened from the session list's scope chip: 全部项目, then the
 * projects that have sessions (highest count first), then `无会话 (N)` — a
 * disclosure that folds away the registered-but-empty projects.
 *
 * Empty projects are folded, never dropped: 17 of 19 registered roots can have
 * no conversations, and burying the two that do is the noise this fixes, while
 * a new session still has to bind to one of them. The picked project stays
 * visible even when empty, so the current scope is always ticked on screen.
 *
 * Picking a row hands the id to `store.selectProject`, which persists it,
 * clears the list and pulls that project's first page. The fold is component
 * state (collapsed by default) and touches nothing else.
 *
 * Rendered only when `/api/info` advertises `projects.list` (the chip is gated
 * in `SessionsScreen` / `SessionsSidebar`), so an older daemon never shows it.
 */

import { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { t } from '../i18n';
import {
  groupProjectFilterOptions,
  type ProjectFilterOption,
  type ProjectInfo,
} from '../sessions/projects';
import { mono, radius, spacing, useThemedStyles, type Palette } from '../theme';

export interface ProjectFilterSheetProps {
  visible: boolean;
  onClose(): void;
  projects: ProjectInfo[];
  /** `null` = 全部项目. */
  selected: string | null;
  onSelect(projectId: string | null): void;
}

export function ProjectFilterSheet({
  visible,
  onClose,
  projects,
  selected,
  onSelect,
}: ProjectFilterSheetProps) {
  const styles = useThemedStyles(makeStyles);
  /** 无会话 group unfolded? Memory only, collapsed by default. */
  const [showEmpty, setShowEmpty] = useState(false);
  const grouping = groupProjectFilterOptions(projects, selected);
  const { all, picked, shown, empty, foldable } = grouping;
  const emptyRows = foldable && !showEmpty ? [] : empty;

  const renderRow = (option: ProjectFilterOption) => {
    const current = option.id === selected;
    const name = option.name ?? t('mobile.projects.filter.all');
    return (
      <Pressable
        key={option.id ?? 'all'}
        onPress={() => {
          onSelect(option.id);
          onClose();
        }}
        accessibilityRole="button"
        accessibilityLabel={t('mobile.projects.rowAria', {
          name,
          count: option.count,
        })}
        accessibilityState={{ selected: current }}
        testID={option.id ? `project-row-${option.id}` : 'project-row-all'}
        style={({ pressed }) => [
          styles.row,
          current ? styles.rowCurrent : null,
          pressed ? styles.rowPressed : null,
        ]}
      >
        <Text style={[styles.check, current ? styles.checkOn : null]}>{current ? '✓' : ''}</Text>
        <View style={styles.rowMain}>
          <Text style={styles.rowName} numberOfLines={1}>
            {name}
          </Text>
          {option.id ? (
            <Text style={styles.rowPath} numberOfLines={1}>
              {projects.find((project) => project.id === option.id)?.path ?? ''}
            </Text>
          ) : null}
        </View>
        <Text style={styles.rowCount}>{t('mobile.projects.count', { count: option.count })}</Text>
      </Pressable>
    );
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        style={styles.backdrop}
        onPress={onClose}
        accessibilityLabel={t('mobile.projects.sheetClose')}
      />
      <View style={styles.sheet} accessibilityViewIsModal>
        <View style={styles.grab} />
        <View style={styles.head}>
          <Text style={styles.title}>{t('mobile.projects.sheetTitle')}</Text>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            accessibilityLabel={t('mobile.projects.sheetClose')}
          >
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>

        <ScrollView style={styles.body}>
          {renderRow(all)}
          {/* The picked project when it is empty: above the fold, still ticked. */}
          {picked ? renderRow(picked) : null}
          {/* The caption only earns its space when a disclosure follows it. */}
          {foldable && shown.length > 0 ? (
            <Text style={styles.groupLabel}>{t('mobile.projects.group.withSessions')}</Text>
          ) : null}
          {shown.map(renderRow)}
          {foldable ? (
            <Pressable
              onPress={() => setShowEmpty((open) => !open)}
              accessibilityRole="button"
              accessibilityState={{ expanded: showEmpty }}
              accessibilityLabel={t(
                showEmpty
                  ? 'mobile.projects.group.collapseAria'
                  : 'mobile.projects.group.expandAria',
                { count: empty.length },
              )}
              testID="project-group-empty-toggle"
              style={({ pressed }) => [styles.disclosure, pressed ? styles.rowPressed : null]}
            >
              <Text style={[styles.check, styles.disclosureCaret]}>{showEmpty ? '▾' : '▸'}</Text>
              <Text style={styles.disclosureTitle} numberOfLines={1}>
                {t('mobile.projects.group.empty', { count: empty.length })}
              </Text>
            </Pressable>
          ) : null}
          {emptyRows.map(renderRow)}
        </ScrollView>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: 'rgba(0,0,0,0.72)',
    },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      maxHeight: '70%',
      backgroundColor: colors.elevated,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      paddingBottom: spacing.xl,
    },
    grab: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      marginTop: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: colors.lineStrong,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
    },
    title: {
      flex: 1,
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    close: {
      fontSize: 22,
      lineHeight: 22,
      color: colors.muted,
    },
    body: {
      marginTop: spacing.sm,
      paddingHorizontal: spacing.sm,
    },
    groupLabel: {
      fontFamily: mono,
      fontSize: 10,
      letterSpacing: 1.4,
      color: colors.faint,
      paddingHorizontal: spacing.md,
      paddingTop: spacing.md,
      paddingBottom: spacing.xs,
    },
    disclosure: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginTop: spacing.md,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
    },
    disclosureCaret: { color: colors.muted, fontSize: 10 },
    disclosureTitle: {
      flex: 1,
      fontFamily: mono,
      fontSize: 11,
      letterSpacing: 0.4,
      color: colors.muted,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
    },
    rowCurrent: { backgroundColor: colors.selected },
    rowPressed: { backgroundColor: colors.selected },
    check: { width: 16, textAlign: 'center', fontSize: 12, color: colors.indigoText },
    checkOn: { color: colors.indigoText },
    rowMain: { flex: 1, minWidth: 0 },
    rowName: { fontSize: 13, color: colors.text },
    rowPath: { fontFamily: mono, fontSize: 10, color: colors.faint },
    rowCount: { fontFamily: mono, fontSize: 11, color: colors.muted },
  });
