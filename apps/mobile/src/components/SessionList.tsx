import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';

import type { Session } from '../api/types';
import { t } from '../i18n';
import { spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { SessionRow } from './SessionRow';

export interface SessionListProps {
  sessions: Session[];
  selectedId?: string | null;
  onOpenSession(sessionId: string): void;
  /** Long press / `⋯` on a row: open the delete sheet (same for phone + iPad). */
  onDeleteSession?(session: Session): void;
  /** Writes require `canUseRest && phase === 'online'`; also gates pull-to-refresh. */
  writable: boolean;
  refreshing: boolean;
  onRefresh(): void;
  hasMore: boolean;
  onLoadMore(): void;
  /** Sidebar rows are tighter than the phone list. */
  compact?: boolean;
  /** Horizontal inset for the rows (phone list uses `spacing.lg`). */
  inset?: number;
  emptyTitle: string;
  emptyBody: string;
  /** Rendered above the rows, inside the scroll view (relay hint etc.). */
  header?: React.ReactNode;
}

/**
 * Session list body, shared by the phone screen and the iPad sidebar. Keeping
 * one list means refresh / paging / selection behave identically in both
 * layouts; only chrome and `compact` differ.
 */
export function SessionList({
  sessions,
  selectedId = null,
  onOpenSession,
  onDeleteSession,
  writable,
  refreshing,
  onRefresh,
  hasMore,
  onLoadMore,
  compact = false,
  inset = spacing.lg,
  emptyTitle,
  emptyBody,
  header,
}: SessionListProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <FlatList
      data={sessions}
      keyExtractor={(item) => item.id}
      renderItem={({ item }) => (
        <SessionRow
          session={item}
          onPress={onOpenSession}
          onRequestDelete={onDeleteSession}
          selected={selectedId === item.id}
          compact={compact}
        />
      )}
      // Only a user scroll to the end pulls the next page; nothing prefetches.
      onEndReached={hasMore ? () => onLoadMore() : undefined}
      onEndReachedThreshold={0.4}
      ListHeaderComponent={header ? <>{header}</> : undefined}
      ListFooterComponent={
        hasMore ? <ActivityIndicator color={colors.muted} style={styles.footer} /> : undefined
      }
      contentContainerStyle={
        sessions.length === 0
          ? styles.emptyContainer
          : { paddingHorizontal: inset, paddingBottom: spacing.lg }
      }
      keyboardShouldPersistTaps="handled"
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
          <Text style={styles.emptyTitle}>{emptyTitle}</Text>
          <Text style={styles.emptyText}>{emptyBody}</Text>
        </View>
      }
      testID="session-list"
    />
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  footer: {
    paddingVertical: spacing.md,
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
});

/** Re-exported so the phone screen's empty copy keeps one source. */
export const sessionEmptyCopy = (writable: boolean) => ({
  title: writable ? t('empty.sessions.title') : t('mobile.sessions.waiting.title'),
  body: writable ? t('empty.mobile.sessions.body') : t('mobile.sessions.waiting.body'),
  });
