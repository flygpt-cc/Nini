import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { ErrorBanner } from '../components/ErrorBanner';
import { SessionList, sessionEmptyCopy } from '../components/SessionList';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { sortedSessions } from '../store/selectors';
import { useDeleteSession } from '../sessions/useDeleteSession';

export interface SessionsScreenProps {
  onOpenSession(sessionId: string): void;
  onOpenFiles(): void;
  /** PTY terminal, opened in the same pane as the files browser. */
  onOpenTerminal(): void;
  /** iPad `⌘K` chip; the phone toolbar shows files, terminal and new session. */
  onOpenPalette?(): void;
  paletteLabel?: string;
}

/**
 * Phone / narrow-window session screen: one column, original behaviour. The
 * row list itself lives in `SessionList` so the iPad sidebar cannot drift from
 * it. At `width >= 700` the shell renders `SessionsSidebar` instead.
 */
export function SessionsScreen({
  onOpenSession,
  onOpenFiles,
  onOpenTerminal,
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
    createSession,
    disconnect,
    clearError,
  } = useStore();
  const sessions = useMemo(() => sortedSessions(state), [state]);
  // One delete flow for both layouts (see `sessions/useDeleteSession.ts`).
  const requestDelete = useDeleteSession();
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
            onPress={onOpenFiles}
            style={({ pressed }) => [styles.toolButton, pressed ? styles.toolButtonPressed : null]}
            testID="sessions-files"
          >
            <Text style={styles.toolButtonText}>
              {'▤ '}
              {t('files.title')}
            </Text>
          </Pressable>
          <Pressable
            onPress={onOpenTerminal}
            style={({ pressed }) => [styles.toolButton, pressed ? styles.toolButtonPressed : null]}
            testID="sessions-terminal"
          >
            <Text style={styles.toolButtonText}>
              {'>_ '}
              {t('terminal.title')}
            </Text>
          </Pressable>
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
        onOpenSession={onOpenSession}
        onDeleteSession={requestDelete}
        writable={writable}
        refreshing={refreshing}
        onRefresh={onRefresh}
        hasMore={sessionHasMore}
        onLoadMore={() => void loadMoreSessions()}
        emptyTitle={empty.title}
        emptyBody={empty.body}
        header={
          transport === 'relay' ? (
            <Text style={styles.relayHint}>{t('mobile.sessions.relayHint')}</Text>
          ) : null
        }
      />

      <Pressable
        onPress={() => void disconnect()}
        style={({ pressed }) => [styles.disconnect, pressed ? styles.toolButtonPressed : null]}
      >
        <Text style={styles.disconnectText}>{t('action.disconnect')}</Text>
      </Pressable>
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
  toolButton: {
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  toolButtonPressed: {
    opacity: 0.65,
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
  disconnect: {
    alignSelf: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    marginBottom: spacing.md,
  },
  disconnectText: {
    fontSize: 12,
    color: colors.faint,
  },
  });
