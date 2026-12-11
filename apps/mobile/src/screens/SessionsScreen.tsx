import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { ErrorBanner } from '../components/ErrorBanner';
import { SessionList, sessionEmptyCopy } from '../components/SessionList';
import { AgentSheet } from '../components/AgentSheet';
import { agentById, agentLabel, agentState, isMultiAgent } from '../agents/agents';
import { RenameSessionSheet } from '../components/RenameSessionSheet';
import { ProjectFilterSheet } from '../components/ProjectFilterSheet';
import { Toast } from '../components/Toast';
import type { SubagentChild, SubagentSummary } from '../sessions/subagents';
import { projectById } from '../sessions/projects';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { radius, spacing, mono, useTheme, useThemedStyles, type Palette } from '../theme';
import type { Session } from '../api/types';
import { sortedSessions, pinnedSessions } from '../store/selectors';
import { useSessionActions } from '../sessions/useSessionActions';

export interface SessionsScreenProps {
  onOpenSession(sessionId: string): void;
  /** Contract §33: inline child row → read-only sub-session view. */
  onOpenSubagent?(parent: Session, child: SubagentChild): void;
  /** Contract §33: 查看全部 → bottom sheet with lazy `/children`. */
  onViewAllSubagents?(parent: Session, summary: SubagentSummary): void;
  /** iPad `⌘K` chip; the phone toolbar only carries the new-session action. */
  onOpenPalette?(): void;
  paletteLabel?: string;
}

/**
 * Phone / narrow-window session screen: one column, original behaviour. The
 * row list itself lives in `SessionList` so the iPad sidebar cannot drift from
 * it. At `width >= 700` the shell renders `SessionsSidebar` instead.
 *
 * Deliberately no Files / Terminal here: they are tools *of the open session*
 * and live in `ChatScreen`'s header (`layout/chat-tools.ts`). On the session
 * list there is no session to run them against, and the header stays
 * `Sessions` + `+ New`.
 */
export function SessionsScreen({
  onOpenSession,
  onOpenSubagent,
  onViewAllSubagents,
  onOpenPalette,
  paletteLabel,
}: SessionsScreenProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const {
    state,
    phase,
    canUseRest,
    transport,
    refreshSessions,
    loadMoreSessions,
    sessionHasMore,
    sessionLoadingMore,
    sessionLoadMoreError,
    sessionsHydrated,
    createSession,
    clearError,
    capabilities,
    agents,
    selectAgent,
    projects,
    projectFilterVisible,
    selectedProjectId,
    selectProject,
    sessionAgentFilter,
    selectSessionAgentFilter,
    canAddProject,
    addProject,
    projectNotice,
    dismissProjectNotice,
  } = useStore();
  const sessions = useMemo(() => sortedSessions(state), [state]);
  const pinned = useMemo(() => pinnedSessions(state), [state]);
  // One action sheet for both layouts (see `sessions/useSessionActions.ts`).
  const {
    requestActions,
    toast,
    dismissToast,
    renameTarget,
    renameSaving,
    renameError,
    closeRename,
    submitRename,
  } = useSessionActions();
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [agentSheet, setAgentSheet] = useState(false);
  const [projectSheet, setProjectSheet] = useState(false);
  // v1.2 §15: relay writes go through the WS, so "online" now gates them too.
  const writable = canUseRest && phase === 'online';

  useEffect(() => {
    if (writable) void refreshSessions();
  }, [writable, refreshSessions]);

  // Design: the chip reads `全部项目` until a project is picked; an unknown id
  // (a project deleted elsewhere) already fell back in the store.
  const scopeLabel =
    projectById(projects, selectedProjectId)?.name ?? t('mobile.projects.filter.all');

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await refreshSessions();
    setRefreshing(false);
  }, [refreshSessions]);

  const onCreate = useCallback(async () => {
    setCreating(true);
    const id = await createSession();
    setCreating(false);
    if (id) onOpenSession(id);
  }, [createSession, onOpenSession]);

  const empty = sessionEmptyCopy(writable);
  // ADR-0006: the chip (and the sheet) exist only on a multi-agent daemon.
  const multi = isMultiAgent(capabilities) && (agents?.items.length ?? 0) > 0;
  // The chip mirrors the **session-list scope** (`?agent=`), not a separate
  // "new session" pick: picking an agent here filters the list, exactly like the
  // desktop console and the iPad sidebar.
  const picked = agentById(agents, sessionAgentFilter);
  const pickedWarn = multi && picked !== null && agentState(picked) !== 'running';

  return (
    <View style={styles.flex}>
      {/* T667: title and actions share **one** row. They used to live in two
          sibling rows, so `marginLeft: 'auto'` had no title to push against and
          `+ New` always dropped to a second line. The title never shrinks; the
          action cluster absorbs overflow by shrinking its chips (chips are
          `numberOfLines={1}`), never by wrapping. */}
      <View style={styles.toolbar}>
        <Text style={styles.toolbarTitle} numberOfLines={1}>
          {t('session.title')}
        </Text>
        <View style={styles.toolbarActions}>
          {projectFilterVisible ? (
            <Pressable
              onPress={() => setProjectSheet(true)}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.projects.chipAria', { name: scopeLabel })}
              testID="project-filter-chip"
              style={({ pressed }) => [
                styles.scopeChip,
                selectedProjectId ? styles.scopeChipActive : null,
                pressed ? styles.toolButtonPressed : null,
              ]}
            >
              <Text style={styles.scopeChipText} numberOfLines={1}>
                {scopeLabel}
              </Text>
              <Text style={styles.scopeChipCaret} aria-hidden>
                ▾
              </Text>
            </Pressable>
          ) : null}
          {multi ? (
            <Pressable
              onPress={() => setAgentSheet(true)}
              accessibilityRole="button"
              accessibilityLabel={t('agents.filterSessions')}
              testID="agent-chip"
              style={({ pressed }) => [
                styles.agentChip,
                pickedWarn ? styles.agentChipWarn : null,
                pressed ? styles.toolButtonPressed : null,
              ]}
            >
              <Text
                style={[styles.agentChipText, pickedWarn ? styles.agentChipTextWarn : null]}
                numberOfLines={1}
              >
                {picked ? agentLabel(picked) : t('mobile.agents.filter.all')}
              </Text>
              <Text style={styles.scopeChipCaret} aria-hidden>
                ▾
              </Text>
            </Pressable>
          ) : null}
          {onOpenPalette ? (
            <Pressable
              onPress={onOpenPalette}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.sidebar.palette')}
              style={({ pressed }) => [
                styles.toolButton,
                pressed ? styles.toolButtonPressed : null,
              ]}
            >
              <Text style={styles.toolButtonText} numberOfLines={1}>
                {paletteLabel ?? t('mobile.sidebar.palette')}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={onCreate}
            disabled={creating || !writable}
            style={({ pressed }) => [
              styles.newButton,
              !writable ? styles.disabled : null,
              pressed ? styles.toolButtonPressed : null,
            ]}
          >
            {creating ? (
              <ActivityIndicator color={colors.onPrimary} size="small" />
            ) : (
              <Text style={styles.newButtonText} numberOfLines={1}>
                {t('mobile.sessions.new')}
              </Text>
            )}
          </Pressable>
        </View>
      </View>

      {state.lastError ? (
        <ErrorBanner
          message={state.lastError.message}
          code={state.lastError.code}
          retryable={state.lastError.retryable}
          onDismiss={clearError}
        />
      ) : null}

      <SessionList
        sessions={sessions}
        pinned={pinned}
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
        emptyTitle={empty.title}
        emptyBody={empty.body}
        header={
          transport === 'relay' ? (
            <Text style={styles.relayHint}>{t('mobile.sessions.relayHint')}</Text>
          ) : null
        }
      />

      {/* Contract §35: the rename sheet lives with the list so both layouts
          share the one controller. */}
      <RenameSessionSheet
        session={renameTarget}
        saving={renameSaving}
        error={renameError}
        onCancel={closeRename}
        onSubmit={(title) => void submitRename(title)}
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
          agents={agents?.items ?? []}
          selectedAgent={sessionAgentFilter}
          onSelectAgent={(agentId) => void selectSessionAgentFilter(agentId)}
          canAddProject={canAddProject}
          onAddProject={(path) => addProject({ path })}
        />
      ) : null}
      {multi ? (
        <AgentSheet
          visible={agentSheet}
          onClose={() => setAgentSheet(false)}
          catalogue={agents}
          selected={sessionAgentFilter}
          onSelect={(id) => {
            // New sessions follow the filtered agent so the row a create returns
            // stays in view; "all agents" only clears the scope.
            if (id) selectAgent(id);
            void selectSessionAgentFilter(id);
          }}
        />
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    flex: {
      flex: 1,
    },
    // T667: one row — title left, action cluster right. Vertical padding lives
    // here once (`md` top + `md` bottom); the old split (toolbar `md`/`xs` +
    // toolbarRow `md`) stacked two rows and double-counted the gap.
    toolbar: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
      paddingBottom: spacing.md,
      gap: spacing.sm,
    },
    toolbarTitle: {
      // Never shrink, never wrap: the label keeps its full width and the action
      // cluster is what gives way when the window is narrow.
      flexShrink: 0,
      fontSize: 20,
      fontWeight: '700',
      color: colors.text,
    },
    toolbarActions: {
      marginLeft: 'auto',
      flexDirection: 'row',
      alignItems: 'center',
      // Overflow is absorbed here (chips truncate); the row itself never wraps.
      flexShrink: 1,
      minWidth: 0,
      gap: spacing.sm,
    },
    toolButtonPressed: {
      opacity: 0.65,
    },
    toolButton: {
      flexShrink: 1,
      paddingHorizontal: spacing.md,
      paddingVertical: 7,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    toolButtonText: {
      flexShrink: 1,
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
    },
    newButton: {
      // The primary action is the one thing in the row that must never shrink
      // away; the chips to its left give up width first.
      flexShrink: 0,
      minWidth: 72,
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      paddingVertical: 7,
      borderRadius: radius.md,
      backgroundColor: colors.primary,
    },
    newButtonText: {
      flexShrink: 0,
      fontSize: 12,
      fontWeight: '700',
      color: colors.onPrimary,
    },
    disabled: {
      opacity: 0.4,
    },
    relayHint: {
      marginBottom: spacing.sm,
      fontSize: 11,
      lineHeight: 16,
      color: colors.faint,
    },
    agentChip: {
      flexDirection: 'row',
      alignItems: 'center',
      flexShrink: 1,
      gap: 4,
      maxWidth: 120,
      paddingHorizontal: spacing.sm,
      paddingVertical: 6,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    agentChipWarn: {
      borderColor: colors.warn,
    },
    agentChipText: {
      flexShrink: 1,
      fontFamily: mono,
      fontSize: 11,
      color: colors.muted,
    },
    agentChipTextWarn: {
      color: colors.warn,
    },
    agentChipCaret: {
      fontSize: 9,
      color: colors.faint,
    },
    // Project scope chip: same box as the agent chip, filled when scoped so a
    // filtered list is never mistaken for "all sessions".
    scopeChip: {
      flexDirection: 'row',
      alignItems: 'center',
      flexShrink: 1,
      gap: 4,
      maxWidth: 140,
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
  });
