import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import type { Session } from '../api/types';
import { ErrorBanner } from '../components/ErrorBanner';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { formatStamp, sessionStatusLabel, sortedSessions } from '../store/selectors';
import { colors, radius, spacing } from '../theme';

export interface SessionsScreenProps {
  onOpenSession(sessionId: string): void;
  onOpenFiles(): void;
}

function statusColor(status: Session['status']): string {
  if (status === 'running') return colors.warn;
  if (status === 'error') return colors.error;
  return colors.faint;
}

export function SessionsScreen({ onOpenSession, onOpenFiles }: SessionsScreenProps) {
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

  const renderItem = useCallback(
    ({ item }: { item: Session }) => (
      <Pressable
        onPress={() => onOpenSession(item.id)}
        style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
      >
        <View style={styles.rowHeader}>
          <Text style={styles.rowTitle} numberOfLines={1}>
            {item.title || item.id}
          </Text>
          <View style={styles.statusPill}>
            <View style={[styles.statusDot, { backgroundColor: statusColor(item.status) }]} />
            <Text style={[styles.statusText, { color: statusColor(item.status) }]}>
              {sessionStatusLabel(item.status)}
            </Text>
          </View>
        </View>
        <View style={styles.rowFooter}>
          <Text style={styles.rowMeta} numberOfLines={1}>
            {item.cwd || item.model || '—'}
          </Text>
          <Text style={styles.rowTime}>{formatStamp(item.updated_at || item.created_at)}</Text>
        </View>
      </Pressable>
    ),
    [onOpenSession],
  );

  return (
    <View style={styles.flex}>
      <View style={styles.toolbar}>
        <Text style={styles.toolbarTitle}>{t('session.title')}</Text>
        <View style={styles.toolbarActions}>
          <Pressable
            onPress={onOpenFiles}
            style={({ pressed }) => [styles.toolButton, pressed ? styles.toolButtonPressed : null]}
          >
            <Text style={styles.toolButtonText}>{t('files.title')}</Text>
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

      {transport === 'relay' ? (
        <Text style={styles.relayHint}>{t('mobile.sessions.relayHint')}</Text>
      ) : null}

      {state.lastError ? (
        <ErrorBanner
          message={state.lastError.message}
          code={state.lastError.code}
          retryable={state.lastError.retryable}
          onDismiss={clearError}
        />
      ) : null}

      <FlatList
        data={sessions}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        // Only a user scroll to the end pulls the next page; nothing prefetches.
        onEndReached={sessionHasMore ? () => void loadMoreSessions() : undefined}
        onEndReachedThreshold={0.4}
        ListFooterComponent={
          sessionHasMore ? (
            <ActivityIndicator color={colors.muted} style={styles.footer} />
          ) : undefined
        }
        contentContainerStyle={sessions.length === 0 ? styles.emptyContainer : styles.listContainer}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.muted}
            enabled={writable}
          />
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>
              {writable ? t('empty.sessions.title') : t('mobile.sessions.waiting.title')}
            </Text>
            <Text style={styles.emptyText}>
              {writable ? t('empty.mobile.sessions.body') : t('mobile.sessions.waiting.body')}
            </Text>
          </View>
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

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  footer: {
    paddingVertical: spacing.md,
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
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    fontSize: 11,
    lineHeight: 16,
    color: colors.faint,
  },
  listContainer: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
  },
  emptyContainer: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  empty: {
    alignItems: 'center',
    gap: spacing.xs,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  emptyText: {
    fontSize: 12,
    color: colors.muted,
    textAlign: 'center',
  },
  row: {
    padding: spacing.md,
    marginBottom: spacing.sm,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    gap: spacing.xs,
  },
  rowPressed: {
    backgroundColor: colors.selected,
  },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  rowTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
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
  rowFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  rowMeta: {
    flex: 1,
    fontSize: 11,
    color: colors.faint,
  },
  rowTime: {
    fontSize: 10,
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
