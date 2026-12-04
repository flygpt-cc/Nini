import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { ErrorBanner } from '../components/ErrorBanner';
import { SessionList, sessionEmptyCopy } from '../components/SessionList';
import { RenameSessionSheet } from '../components/RenameSessionSheet';
import { Toast } from '../components/Toast';
import type { SubagentChild, SubagentSummary } from '../sessions/subagents';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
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
    createSession,
    clearError,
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
  // v1.2 §15: relay writes go through the WS, so "online" now gates them too.
  const writable = canUseRest && phase === 'online';

  useEffect(() => {
    if (writable) void refreshSessions();
  }, [writable, refreshSessions]);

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

  return (
    <View style={styles.flex}>
      <View style={styles.toolbar}>
        <Text style={styles.toolbarTitle}>{t('session.title')}</Text>
        <View style={styles.toolbarActions}>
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
              <Text style={styles.toolButtonText}>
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
              <Text style={styles.newButtonText}>{t('mobile.sessions.new')}</Text>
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

      <Toast message={toast} onHide={dismissToast} />
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  flex: {
    flex: 1,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.sm,
  },
  toolbarTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.text,
  },
  toolbarActions: {
    marginLeft: 'auto',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  toolButtonPressed: {
    opacity: 0.65,
  },
  toolButton: {
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  toolButtonText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.muted,
  },
  newButton: {
    minWidth: 72,
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.md,
    backgroundColor: colors.primary,
  },
  newButtonText: {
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
  });
