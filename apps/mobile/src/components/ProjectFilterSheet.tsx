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
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import type { AgentInfo } from '../agents/agents';
import { t } from '../i18n';
import {
  groupProjectFilterOptions,
  type ProjectFilterOption,
  type ProjectInfo,
} from '../sessions/projects';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface ProjectFilterSheetProps {
  visible: boolean;
  onClose(): void;
  projects: ProjectInfo[];
  /** `null` = 全部项目. */
  selected: string | null;
  onSelect(projectId: string | null): void;
  /**
   * ADR-0006 agents, from the same sheet: 所有 agent + every catalogue row. The
   * default pick is the built-in engine (「Nini 主引擎」); `[]` on a daemon
   * without `/api/agents`, which then renders no agent section at all.
   */
  agents?: AgentInfo[];
  /** `null` = 所有 agent. */
  selectedAgent?: string | null;
  onSelectAgent?(agentId: string | null): void;
  /**
   * T749: does the project filter apply to `selectedAgent`?
   *
   * `false` for an agent whose sessions are not archived per project (an
   * adopted OpenCode agent): the sheet then shows 全部项目 — the value the
   * request actually carries — and one line saying why, instead of project rows
   * that would not change anything. The store computes it with
   * `agents.projectScopeApplies`; unknown directory ⇒ `true`.
   */
  projectsApply?: boolean;
  /** `workspaces` + a direct connection: the sheet grows 「＋ 新建项目…」. */
  canAddProject?: boolean;
  /**
   * Register one directory on the daemon's machine (`POST /api/workspaces`).
   * The store re-reads the project rows and selects the new project; the form
   * only closes on success, and renders `error` verbatim otherwise.
   */
  onAddProject?(path: string): Promise<{ ok: boolean; error?: string }>;
}

export function ProjectFilterSheet({
  visible,
  onClose,
  projects,
  selected,
  onSelect,
  agents = [],
  selectedAgent = null,
  onSelectAgent,
  projectsApply = true,
  canAddProject = false,
  onAddProject,
}: ProjectFilterSheetProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  /** 无会话 group unfolded? Memory only, collapsed by default. */
  const [showEmpty, setShowEmpty] = useState(false);
  /** 「新建项目」 form open (in place of the rows, same sheet). */
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const grouping = groupProjectFilterOptions(projects, selected);
  const { all, picked, shown, empty, foldable } = grouping;
  const emptyRows = foldable && !showEmpty ? [] : empty;

  const renderRow = (option: ProjectFilterOption, disabled = false) => {
    // While the project view does not apply, the effective scope is 全部项目
    // regardless of the persisted pick (which the store keeps off-screen).
    const current = option.id === (projectsApply ? selected : null);
    const name = option.name ?? t('mobile.projects.filter.all');
    return (
      <Pressable
        key={option.id ?? 'all'}
        onPress={() => {
          if (disabled) return;
          onSelect(option.id);
          onClose();
        }}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={
          disabled ? name : t('mobile.projects.rowAria', { name, count: option.count })
        }
        accessibilityState={{ selected: current, disabled }}
        testID={option.id ? `project-row-${option.id}` : 'project-row-all'}
        style={({ pressed }) => [
          styles.row,
          current ? styles.rowCurrent : null,
          !disabled && pressed ? styles.rowPressed : null,
          disabled ? styles.rowDisabled : null,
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
        {/* No count on the inert 全部项目 row: the project totals do not describe
            this agent's (unarchived) sessions. */}
        {disabled ? null : (
          <Text style={styles.rowCount}>{t('mobile.projects.count', { count: option.count })}</Text>
        )}
      </Pressable>
    );
  };

  /** One agent row (所有 agent has no id). Mirrors a project row's shape. */
  const renderAgentRow = (id: string | null, name: string, core = false) => {
    const current = id === selectedAgent;
    return (
      <Pressable
        key={id ?? 'all-agents'}
        onPress={() => {
          onSelectAgent?.(id);
          onClose();
        }}
        accessibilityRole="button"
        accessibilityLabel={t('mobile.agents.filter.rowAria', { name })}
        accessibilityState={{ selected: current }}
        testID={id ? `agent-row-${id}` : 'agent-row-all'}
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
        </View>
        {core ? <Text style={styles.agentBadge}>{t('mobile.agents.filter.core')}</Text> : null}
      </Pressable>
    );
  };

  /** Submit the typed directory; the form stays open on any refusal. */
  const submit = async () => {
    if (busy || !onAddProject) return;
    const value = path.trim();
    if (!value) {
      setError(t('mobile.projects.add.required'));
      return;
    }
    setBusy(true);
    setError('');
    const outcome = await onAddProject(value);
    setBusy(false);
    if (outcome.ok) {
      setAdding(false);
      setPath('');
      onClose();
      return;
    }
    if (outcome.error) setError(outcome.error);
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

        {adding ? (
          <View style={styles.addForm}>
            <Text style={styles.addLabel}>{t('mobile.projects.add.pathLabel')}</Text>
            <TextInput
              value={path}
              onChangeText={setPath}
              placeholder={t('mobile.projects.add.pathPlaceholder')}
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
              testID="project-add-path"
              accessibilityLabel={t('mobile.projects.add.pathLabel')}
              style={styles.addInput}
              onSubmitEditing={() => void submit()}
            />
            <Text style={styles.addHint}>{t('mobile.projects.add.hint')}</Text>
            {error ? (
              <Text style={styles.addError} testID="project-add-error" accessibilityRole="alert">
                {error}
              </Text>
            ) : null}
            <View style={styles.addActions}>
              <Pressable
                onPress={() => {
                  setAdding(false);
                  setError('');
                }}
                disabled={busy}
                accessibilityRole="button"
                testID="project-add-cancel"
                style={({ pressed }) => [styles.addButton, pressed ? styles.rowPressed : null]}
              >
                <Text style={styles.addButtonText}>{t('action.cancel')}</Text>
              </Pressable>
              <Pressable
                onPress={() => void submit()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityState={{ disabled: busy }}
                testID="project-add-submit"
                style={({ pressed }) => [
                  styles.addButton,
                  styles.addButtonPrimary,
                  pressed ? styles.rowPressed : null,
                ]}
              >
                <Text style={[styles.addButtonText, styles.addButtonPrimaryText]}>
                  {busy ? t('mobile.projects.add.submitting') : t('mobile.projects.add.submit')}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <ScrollView style={styles.body} keyboardShouldPersistTaps="handled">
            {/* ADR-0006: the agent filter shares this sheet (same defaults as
                the desktop row: 所有 agent + the built-in engine). Absent on a
                daemon without `/api/agents`. */}
            {agents.length > 0 && onSelectAgent ? (
              <>
                <Text style={styles.groupLabel}>{t('mobile.agents.filter.label')}</Text>
                {renderAgentRow(null, t('mobile.agents.filter.all'))}
                {agents.map((agent) =>
                  renderAgentRow(agent.id, agent.name || agent.id, agent.transport === 'core'),
                )}
                <View style={styles.sectionRule} />
                <Text style={styles.groupLabel}>{t('mobile.projects.filter.label')}</Text>
              </>
            ) : null}
            {/* 全部项目 is the value the wire carries; while the project view does
                not apply, tapping it must not *erase* the persisted pick. */}
            {renderRow(all, !projectsApply)}
            {/* T749 — this agent's sessions are not archived per project: show
                the value the request really carries (全部项目) plus one line
                saying why, instead of project rows that would silently do
                nothing. The pick itself stays in storage, so switching back to
                a core agent restores it (hence no 全部项目 tap that would erase
                it: the row above is already the effective value). */}
            {projectsApply ? null : (
              <Text style={styles.notScopedHint} testID="project-not-scoped-hint">
                {t('mobile.projects.notScopedHint')}
              </Text>
            )}
            {projectsApply ? (
              <>
                {/* The picked project when it is empty: above the fold, still ticked. */}
                {picked ? renderRow(picked) : null}
                {/* The caption only earns its space when a disclosure follows it. */}
                {foldable && shown.length > 0 ? (
                  <Text style={styles.groupLabel}>{t('mobile.projects.group.withSessions')}</Text>
                ) : null}
                {shown.map((option) => renderRow(option))}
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
                    <Text style={[styles.check, styles.disclosureCaret]}>
                      {showEmpty ? '▾' : '▸'}
                    </Text>
                    <Text style={styles.disclosureTitle} numberOfLines={1}>
                      {t('mobile.projects.group.empty', { count: empty.length })}
                    </Text>
                  </Pressable>
                ) : null}
                {emptyRows.map((option) => renderRow(option))}
                {/* 「＋ 新建项目…」 — last row, above a hairline so it never reads
                    as one more project. Gated by the `workspaces` bit alone (a
                    paired relay channel registers like a direct connection);
                    hidden only when the daemon has no bit. Not offered while the
                    project view does not apply: it would register a root and
                    select it for a list that ignores it. */}
                {canAddProject && onAddProject ? (
                  <Pressable
                    onPress={() => {
                      setAdding(true);
                      setError('');
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={t('mobile.projects.add.entry')}
                    testID="project-add-entry"
                    style={({ pressed }) => [styles.addEntry, pressed ? styles.rowPressed : null]}
                  >
                    <Text style={styles.addEntryText}>{t('mobile.projects.add.entry')}</Text>
                  </Pressable>
                ) : null}
              </>
            ) : null}
          </ScrollView>
        )}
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
    /* T749: the 全部项目 row while the project view does not apply — it shows the
       effective value, so it must not look tappable. */
    rowDisabled: { opacity: 0.55 },
    notScopedHint: {
      marginTop: spacing.xs,
      marginHorizontal: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      fontSize: 11,
      lineHeight: 16,
      color: colors.muted,
    },
    check: { width: 16, textAlign: 'center', fontSize: 12, color: colors.indigoText },
    checkOn: { color: colors.indigoText },
    rowMain: { flex: 1, minWidth: 0 },
    rowName: { fontSize: 13, color: colors.text },
    rowPath: { fontFamily: mono, fontSize: 10, color: colors.faint },
    rowCount: { fontFamily: mono, fontSize: 11, color: colors.muted },
    /* 「主引擎」 badge — the built-in (transport: core) engine. */
    agentBadge: {
      flex: 0,
      paddingHorizontal: spacing.xs,
      paddingVertical: 1,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderRadius: radius.pill,
      fontFamily: mono,
      fontSize: 9,
      color: colors.faint,
    },
    sectionRule: {
      height: StyleSheet.hairlineWidth,
      marginVertical: spacing.sm,
      marginHorizontal: spacing.sm,
      backgroundColor: colors.lineStrong,
    },
    /* 「＋ 新建项目…」 — a separator, not a project row. */
    addEntry: {
      marginTop: spacing.md,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderRadius: radius.sm,
    },
    addEntryText: { fontSize: 13, color: colors.indigoText },
    addForm: {
      marginTop: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.md,
      gap: spacing.xs,
    },
    addLabel: {
      fontFamily: mono,
      fontSize: 10,
      letterSpacing: 1.2,
      color: colors.faint,
    },
    addInput: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderRadius: radius.sm,
      backgroundColor: colors.bg,
      color: colors.text,
      fontFamily: mono,
      fontSize: 13,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
    },
    addHint: { fontSize: 11, color: colors.muted },
    addError: {
      marginTop: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
      backgroundColor: colors.selected,
      color: colors.error,
      fontSize: 12,
    },
    addActions: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: spacing.sm,
      marginTop: spacing.sm,
    },
    addButton: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.sm,
    },
    addButtonPrimary: { backgroundColor: colors.primary },
    addButtonText: { fontSize: 13, color: colors.text },
    addButtonPrimaryText: { color: colors.onPrimary, fontWeight: '600' },
  });
