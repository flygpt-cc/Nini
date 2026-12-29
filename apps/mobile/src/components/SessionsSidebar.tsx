import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { ErrorBanner } from './ErrorBanner';
import { StoreBusyBanner } from './StoreBusyBanner';
import { SessionList, sessionEmptyCopy } from './SessionList';
import { RenameSessionSheet } from './RenameSessionSheet';
import { SessionActionSheet } from './SessionActionSheet';
import { ProjectFilterSheet } from './ProjectFilterSheet';
import { Toast } from './Toast';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { sortedSessions, pinnedSessions } from '../store/selectors';
import { useSessionActions } from '../sessions/useSessionActions';
import { projectById } from '../sessions/projects';
import { canUseAgentFilter } from '../sessions/policy';
import { projectScopeApplies } from '../agents/agents';
import type { SubagentChild, SubagentSummary } from '../sessions/subagents';
import { mono, radius, spacing, useThemedStyles, type Palette } from '../theme';
import type { Session } from '../api/types';

export interface SessionsSidebarProps {
  /** Width chosen by `resolveLayout` (300–320pt, or 56pt collapsed). */
  width: number;
  collapsed: boolean;
  onToggleCollapse(): void;
  activeSessionId: string | null;
  onOpenSession(sessionId: string): void;
  /** Contract §33: inline child row → read-only sub-session view. */
  onOpenSubagent?(parent: Session, child: SubagentChild): void;
  /** Contract §33: 查看全部 → bottom sheet with lazy `/children`. */
  onViewAllSubagents?(parent: Session, summary: SubagentSummary): void;
  onOpenPalette(): void;
  /** `⌘K` chip label, platform-formatted. */
  paletteLabel: string;
  /** T818: one sheet (App-level) owns agent · model · project for a new session. */
  onNewSession?(): void;
}

/**
 * Left rail of the iPad two-column layout. It is the *same* data as the phone
 * session screen (`sortedSessions` + the shared `SessionList`), rendered as a
 * fixed column so selecting a session only swaps the right-hand pane.
 *
 * Files / terminal are **not** here: they are tools of the open session and
 * live in `ChatScreen`'s header (`layout/chat-tools.ts`), exactly like the
 * phone. On the session list there is no session to run them against.
 *
 * Collapsed state keeps a 56pt icon rail: expand, new session, palette.
 */
export function SessionsSidebar({
  width,
  collapsed,
  onToggleCollapse,
  activeSessionId,
  onOpenSession,
  onOpenSubagent,
  onViewAllSubagents,
  onOpenPalette,
  paletteLabel,
  onNewSession,
}: SessionsSidebarProps) {
  const styles = useThemedStyles(makeStyles);
  const {
    state,
    phase,
    canUseRest,
    refreshSessions,
    loadMoreSessions,
    sessionHasMore,
    sessionLoadingMore,
    sessionLoadMoreError,
    sessionsHydrated,
    canCreateSession,
    clearError,
    storeBusy,
    effective,
    projects,
    projectFilterVisible,
    selectedProjectId,
    localSeedIgnoresProjectFilter,
    selectProject,
    agents,
    sessionAgentFilter,
    selectSessionAgentFilter,
    canAddProject,
    addProject,
    projectNotice,
    dismissProjectNotice,
  } = useStore();
  const sessions = useMemo(() => sortedSessions(state), [state]);
  const pinned = useMemo(() => pinnedSessions(state), [state]);
  const {
    requestActions,
    actionSheet,
    closeActions,
    runAction,
    toast,
    dismissToast,
    renameTarget,
    renameSaving,
    renameError,
    closeRename,
    submitRename,
  } = useSessionActions();
  const [refreshing, setRefreshing] = useState(false);
  const [projectSheet, setProjectSheet] = useState(false);
  const writable = canUseRest && phase === 'online';

  useEffect(() => {
    if (writable) void refreshSessions();
  }, [writable, refreshSessions]);

  const scopeLabel =
    projectById(projects, selectedProjectId)?.name ?? t('mobile.projects.filter.all');
  // T1300 / T1302: callers without `agents.select` get no agent filter section in the sheet.
  const showAgentFilter = canUseAgentFilter(effective);
  // T749: this agent's sessions are not archived per project (adopted OpenCode);
  // same predicate as the request layer, unknown directory ⇒ `true`.
  const projectsApply = projectScopeApplies(agents, sessionAgentFilter);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await refreshSessions();
    setRefreshing(false);
  }, [refreshSessions]);

  const onCreate = useCallback(() => {
    onNewSession?.();
  }, [onNewSession]);

  const empty = sessionEmptyCopy(writable);

  if (collapsed) {
    return (
      <View style={[styles.sidebar, styles.rail, { width }]} testID="sessions-sidebar-collapsed">
        <RailButton label={t('mobile.sidebar.expand')} glyph="⟩" onPress={onToggleCollapse} />
        {canCreateSession ? (
          <RailButton
            label={t('mobile.sessions.new')}
            glyph="+"
            onPress={onCreate}
            disabled={!writable}
            primary
          />
        ) : null}
        <RailButton label={t('mobile.sidebar.palette')} glyph="⌘" onPress={onOpenPalette} />
      </View>
    );
  }

  return (
    <View style={[styles.sidebar, { width }]} testID="sessions-sidebar">
      <View style={styles.brandRow}>
        <Text style={styles.brand}>Nini</Text>
        <View style={styles.brandActions}>
          <Pressable
            onPress={onOpenPalette}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.sidebar.palette')}
            style={({ pressed }) => [styles.chip, pressed ? styles.pressed : null]}
            testID="palette-button"
          >
            <Text style={styles.chipText}>{paletteLabel}</Text>
          </Pressable>
          <Pressable
            onPress={onToggleCollapse}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.sidebar.collapse')}
            hitSlop={8}
            style={({ pressed }) => [styles.collapseButton, pressed ? styles.pressed : null]}
            testID="sidebar-collapse"
          >
            <Text style={styles.collapseGlyph}>⟨</Text>
          </Pressable>
        </View>
      </View>

      {/* T1300: `sessions.create` deny hides the entry (offline-with-permission
          keeps the old disabled state). */}
      <View style={styles.actions}>
        {canCreateSession ? (
          <Pressable
            onPress={onCreate}
            disabled={!writable}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.sessions.new')}
            accessibilityState={{ disabled: !writable }}
            style={({ pressed }) => [
              styles.newButton,
              !writable ? styles.disabled : null,
              pressed ? styles.pressed : null,
            ]}
            testID="sidebar-new-session"
          >
            <Text style={styles.newButtonText}>{t('mobile.sessions.new')}</Text>
          </Pressable>
        ) : null}
      </View>

      <Text style={styles.sectionLabel}>{t('session.title')}</Text>

      {projectFilterVisible ? (
        <View style={styles.scopeWrap}>
          <Pressable
            onPress={() => setProjectSheet(true)}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.projects.chipAria', { name: scopeLabel })}
            testID="project-filter-chip"
            style={({ pressed }) => [
              styles.scopeChip,
              selectedProjectId ? styles.scopeChipActive : null,
              pressed ? styles.pressed : null,
            ]}
          >
            <Text style={styles.scopeChipText} numberOfLines={1}>
              {scopeLabel}
            </Text>
            <Text style={styles.scopeChipCaret} aria-hidden>
              ▾
            </Text>
          </Pressable>
        </View>
      ) : null}

      <StoreBusyBanner busy={storeBusy} />

      {state.lastError ? (
        <View style={styles.errorWrap}>
          <ErrorBanner
            message={state.lastError.message}
            code={state.lastError.code}
            detail={state.lastError.detail}
            capability={state.lastError.capability}
            reason={state.lastError.reason}
            approvalId={state.lastError.approvalId}
            retryable={state.lastError.retryable}
            onDismiss={clearError}
          />
        </View>
      ) : null}

      <View style={styles.listWrap}>
        <SessionList
          sessions={sessions}
          pinned={pinned}
          selectedId={activeSessionId}
          onOpenSession={onOpenSession}
          onOpenSubagent={onOpenSubagent}
          onViewAllSubagents={onViewAllSubagents}
          onSessionActions={requestActions}
          writable={writable}
          refreshing={refreshing}
          onRefresh={onRefresh}
          hasMore={sessionHasMore}
          onLoadMore={() => void loadMoreSessions()}
          loadingMore={sessionLoadingMore}
          hydrated={sessionsHydrated}
          loadMoreError={sessionLoadMoreError}
          compact
          inset={spacing.sm + 2}
          projectVisible={projectFilterVisible}
          notice={localSeedIgnoresProjectFilter ? t('mobile.sessions.offlineProjectNotice') : null}
          emptyTitle={empty.title}
          emptyBody={empty.body}
        />
      </View>
      {/* Contract §35: the rename sheet lives with the list so both layouts
          share the one controller. */}
      <RenameSessionSheet
        session={renameTarget}
        saving={renameSaving}
        error={renameError}
        onCancel={closeRename}
        onSubmit={(title) => void submitRename(title)}
      />

      {/* T702: same menu as the phone list — the iPad pointer needs a menu that
          shows every action too (an Android tablet can host this layout). */}
      <SessionActionSheet
        visible={actionSheet !== null}
        title={actionSheet ? actionSheet.session.title || actionSheet.session.id : undefined}
        actions={actionSheet?.actions ?? []}
        onPick={(row) => {
          if (row.kind === 'cancel') {
            closeActions();
            return;
          }
          runAction(row.kind);
        }}
        onClose={closeActions}
      />

      <Toast
        message={projectNotice ?? toast}
        onHide={projectNotice ? dismissProjectNotice : dismissToast}
      />
      {projectFilterVisible ? (
        <ProjectFilterSheet
          visible={projectSheet}
          onClose={() => setProjectSheet(false)}
          projects={projects}
          selected={selectedProjectId}
          onSelect={(projectId) => void selectProject(projectId)}
          agents={showAgentFilter ? (agents?.items ?? []) : []}
          selectedAgent={sessionAgentFilter}
          onSelectAgent={(agentId) => void selectSessionAgentFilter(agentId)}
          projectsApply={projectsApply}
          canAddProject={canAddProject}
          onAddProject={(path) => addProject({ path })}
        />
      ) : null}
    </View>
  );
}

function RailButton({
  label,
  glyph,
  onPress,
  disabled = false,
  primary = false,
}: {
  label: string;
  glyph: string;
  onPress(): void;
  disabled?: boolean;
  primary?: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [
        styles.railButton,
        primary ? styles.railButtonPrimary : null,
        disabled ? styles.disabled : null,
        pressed ? styles.pressed : null,
      ]}
    >
      <Text style={[styles.railGlyph, primary ? styles.railGlyphPrimary : null]}>{glyph}</Text>
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  sidebar: {
    backgroundColor: colors.elevated,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderRightColor: colors.line,
    flexDirection: 'column',
    paddingTop: spacing.sm,
  },
  rail: {
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: 6,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
    gap: spacing.sm,
  },
  brand: {
    fontSize: 18,
    fontWeight: '800',
    letterSpacing: -0.4,
    color: colors.text,
  },
  brandActions: {
    marginLeft: 'auto',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  chip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    backgroundColor: colors.surface,
  },
  chipText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.muted,
  },
  collapseButton: {
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  collapseGlyph: {
    fontSize: 15,
    color: colors.muted,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
  },
  newButton: {
    flex: 1,
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.md,
    backgroundColor: colors.primary,
  },
  newButtonText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.onPrimary,
  },
  sectionLabel: {
    fontFamily: mono,
    fontSize: 10,
    letterSpacing: 1.4,
    color: colors.faint,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.xs,
  },
  // Project scope chip above the list (same rows as the phone toolbar).
  scopeWrap: {
    paddingHorizontal: spacing.sm + 2,
    paddingBottom: spacing.xs,
  },
  scopeChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  scopeChipActive: {
    borderColor: colors.indigoText,
  },
  scopeChipText: {
    flexShrink: 1,
    fontSize: 11,
    fontWeight: '600',
    color: colors.muted,
  },
  scopeChipCaret: {
    fontSize: 9,
    color: colors.faint,
  },
  errorWrap: {
    paddingHorizontal: spacing.sm,
  },
  listWrap: {
    flex: 1,
  },
  railButton: {
    width: 40,
    height: 40,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  railButtonPrimary: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
  },
  railGlyph: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.text,
  },
  railGlyphPrimary: {
    color: colors.onPrimary,
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.65,
  },
  });
