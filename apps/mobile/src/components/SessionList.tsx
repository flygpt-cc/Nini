import { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import type { Session } from '../api/types';
import { t } from '../i18n';
import { useLang } from '../lang/useLang';
import {
  filterSessionsByTitle,
  groupSessionsByDay,
  type SessionSection,
} from '../sessions/grouping';
import {
  pinnedSubagentMarker,
  subagentSummaryOf,
  timelineSessionRows,
  type SubagentChild,
  type SubagentSummary,
} from '../sessions/subagents';
import { sessionListPlaceholder } from '../sessions/listPlaceholder';
import { formatDayKey } from '../store/selectors';
import { spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import { SessionRow } from './SessionRow';

export interface SessionListProps {
  /** Every loaded session (pinned rows included; grouping skips them in days). */
  sessions: Session[];
  /** The `pinned[]` block, newest pin first (契约 §32). */
  pinned?: Session[];
  selectedId?: string | null;
  onOpenSession(sessionId: string): void;
  /**
   * Tap an inline sub-session row: open the read-only child view. The list
   * passes the parent so the shell can draw the breadcrumb even when the child
   * row itself is not in `state.sessions` (the service only lists roots).
   */
  onOpenSubagent?(parent: Session, child: SubagentChild): void;
  /** `查看全部 N 个…`: open the sheet and lazily load `/children`. */
  onViewAllSubagents?(parent: Session, summary: SubagentSummary): void;
  /** Long press / `⋯` on a row: open the action sheet (置顶 / 删除), phone + iPad. */
  onSessionActions?(session: Session): void;
  /** Writes require `canUseRest && phase === 'online'`; also gates pull-to-refresh. */
  writable: boolean;
  refreshing: boolean;
  onRefresh(): void;
  hasMore: boolean;
  onLoadMore(): void;
  /** Footer spinner while a page request is in flight. */
  loadingMore?: boolean;
  /**
   * Has the **first** page of the current scope finished (landed or failed)?
   *
   * 用户原话（2026-12-11）：「首次进入要有加载状态，不要直接显示空列表状态」。
   * `false` ⇒ `ListEmptyComponent` 画加载行，**不画** `emptyTitle`。
   * 与 {@link loadingMore} 无关：那个只描述「更旧的一页在拉」，首屏在飞时它是
   * `false`，拿它判断就会直接闪出空态。
   */
  hydrated: boolean;
  /** Inline retry row; while set, scrolling must not re-request on its own. */
  loadMoreError?: string | null;
  /** Sidebar rows are tighter than the phone list. */
  compact?: boolean;
  /** Horizontal inset for the rows (phone list uses `spacing.lg`). */
  inset?: number;
  /** T818: no `projects.select` ⇒ rows show no project marker (no `cwd`). */
  projectVisible?: boolean;
  /**
   * T1409 — one-line notice above the rows (offline list seeded under a
   * project filter: every project's local rows are shown). `null` ⇒ no row.
   */
  notice?: string | null;
  emptyTitle: string;
  emptyBody: string;
}

function sectionLabel(section: SessionSection<Session>): string {
  switch (section.kind) {
    case 'pinned':
      return t('sessions.group.pinned');
    case 'today':
      return t('sessions.group.today');
    case 'yesterday':
      return t('sessions.group.yesterday');
    case 'unknown':
      return t('sessions.group.unknown');
    default:
      return section.date ? formatDayKey(section.date) : '';
  }
}

/**
 * Session timeline, shared by the phone screen and the iPad sidebar.
 *
 * `SectionList` gives the sticky day headers from `groupSessionsByDay`; both
 * layouts therefore share grouping, paging, de-duplication and the local title
 * filter. Rows are only *appended* when a page arrives, so the reading position
 * never jumps.
 */
export function SessionList({
  sessions,
  pinned = [],
  selectedId = null,
  onOpenSession,
  onOpenSubagent,
  onViewAllSubagents,
  onSessionActions,
  writable,
  refreshing,
  onRefresh,
  hasMore,
  onLoadMore,
  loadingMore = false,
  hydrated,
  loadMoreError = null,
  compact = false,
  inset = spacing.lg,
  projectVisible = true,
  notice = null,
  emptyTitle,
  emptyBody,
}: SessionListProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const lang = useLang();
  const [query, setQuery] = useState('');
  /** Which parents have their inline list open (default:全部折叠). */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const searching = query.trim().length > 0;

  // The filter is local: only rows already loaded are searched. The hint below
  // tells the user older rows need another page instead of pretending "no match".
  const filtered = useMemo(
    () => ({
      // An older service still lists sub-sessions in `items`; they must never
      // become timeline rows. The 置顶 block keeps every pinned row (below).
      sessions: timelineSessionRows(filterSessionsByTitle(sessions, query)),
      pinned: filterSessionsByTitle(pinned, query),
    }),
    [sessions, pinned, query],
  );
  const sections = useMemo(
    () => groupSessionsByDay(filtered.sessions, filtered.pinned, new Date()),
    [filtered],
  );

  const showSearch = sessions.length + pinned.length > 0;
  const empty = searching
    ? { title: t('sessions.search.empty'), body: t('sessions.search.emptyBody') }
    : { title: emptyTitle, body: emptyBody };
  /**
   * 「没有行可画时画什么」（`sessions/listPlaceholder.ts`，有单测）：
   * 首屏请求还在飞 ⇒ 加载行；落地且确实 0 条 ⇒ 空态；搜索筛没 ⇒ 搜索空态。
   * 这里绝不用 `loadingMore` 判断首屏。
   */
  const placeholder = sessionListPlaceholder({
    rowCount: filtered.sessions.length + filtered.pinned.length,
    // 没连上（`writable === false`）时根本没有首屏请求在飞：那时画「等待连接」，
    // 不要转圈。
    firstPageInFlight: !hydrated && writable,
    searching,
  });

  // A failed page parks here: no automatic retry, only the explicit button.
  const footer = loadMoreError
    ? 'retry'
    : loadingMore
      ? 'loading'
      : hasMore
        ? 'more'
        : null;

  return (
    <View style={styles.flex}>
      {showSearch ? (
        <View style={[styles.searchWrap, { paddingHorizontal: inset }]}>
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t('sessions.search.placeholder')}
            placeholderTextColor={colors.faint}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            clearButtonMode="while-editing"
            accessibilityLabel={t('sessions.search.placeholder')}
            style={styles.searchInput}
            testID="session-search"
          />
          {searching && hasMore ? (
            <Text style={styles.searchHint}>{t('sessions.search.earlier')}</Text>
          ) : null}
        </View>
      ) : null}

      {/* T1409: 离线 + 项目筛选下的本地行提示 —— 放在列表上方，不挤占/遮挡行。
          `inset` 与搜索框同宽，一行最多两行字。 */}
      {notice ? (
        <View style={[styles.noticeRow, { marginHorizontal: inset }]} testID="session-list-notice">
          <Text style={styles.noticeText} numberOfLines={2}>
            {notice}
          </Text>
        </View>
      ) : null}

      <SectionList<Session, SessionSection<Session>>
        sections={sections}
        // `sections` is memoised on the data, so the language has to be the
        // prop that tells VirtualizedList to repaint its recycled cells.
        extraData={lang}
        keyExtractor={(item) => item.id}
        renderItem={({ item, section }) => {
          const summary = subagentSummaryOf(item);
          return (
            <SessionRow
              session={item}
              onPress={onOpenSession}
              onRequestActions={onSessionActions}
              selected={selectedId === item.id}
              compact={compact}
              pinned={section.kind === 'pinned'}
              summary={summary}
              expanded={expanded[item.id] === true}
              onToggleSubagents={(session) =>
                setExpanded((current) => ({ ...current, [session.id]: !current[session.id] }))
              }
              onOpenSubagent={(child) => onOpenSubagent?.(item, child)}
              onViewAllSubagents={(parent, value) => onViewAllSubagents?.(parent, value)}
              subagentMarker={pinnedSubagentMarker(item)}
              projectVisible={projectVisible}
            />
          );
        }}
        renderSectionHeader={({ section }) => (
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>{sectionLabel(section)}</Text>
            {section.kind === 'pinned' ? (
              <Text style={styles.sectionGlyph} accessibilityLabel={t('sessions.group.pinned')}>
                ★
              </Text>
            ) : null}
          </View>
        )}
        // Contract: a group header stays pinned while its rows are on screen.
        stickySectionHeadersEnabled
        // Only a user scroll near the end pulls the next page; nothing
        // prefetches, and a failure waits for the retry row.
        onEndReached={hasMore && !loadMoreError ? () => onLoadMore() : undefined}
        // ~120pt from the bottom on a phone list; a fraction, not a fixed px.
        onEndReachedThreshold={0.2}
        ListFooterComponent={
          footer === 'retry' ? (
            <View style={styles.footerRow}>
              <Text style={styles.footerText} numberOfLines={2}>
                {t('sessions.loadMoreFailed')}
                {loadMoreError ? `（${loadMoreError}）` : ''}
              </Text>
              <Pressable
                onPress={onLoadMore}
                accessibilityRole="button"
                style={({ pressed }) => [styles.retryButton, pressed ? styles.pressed : null]}
                testID="session-load-more-retry"
              >
                <Text style={styles.retryText}>{t('action.retry')}</Text>
              </Pressable>
            </View>
          ) : footer === 'loading' ? (
            <View style={styles.footerRow} testID="session-loading-more">
              <ActivityIndicator color={colors.muted} />
              <Text style={styles.footerText}>{t('sessions.loadingMore')}</Text>
            </View>
          ) : footer === 'more' ? (
            <Text style={styles.moreHint}>{t('sessions.moreHint')}</Text>
          ) : undefined
        }
        contentContainerStyle={
          sections.length === 0
            ? styles.emptyContainer
            : { paddingHorizontal: inset, paddingBottom: spacing.lg }
        }
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.muted}
            enabled={writable}
          />
        }
        ListEmptyComponent={
          placeholder === 'loading' ? (
            // 首屏加载态：用户原话「首次进入要有加载状态，不要直接显示空列表状态」。
            // 文案刻意不是 emptyTitle —— 那会被读成「你还没有会话」。
            <View style={styles.loadingRow} testID="session-list-loading">
              <ActivityIndicator color={colors.muted} />
              <Text style={styles.loadingText}>{t('sessions.loadingFirst')}</Text>
            </View>
          ) : (
            <View style={styles.empty}>
              <Text style={styles.emptyTitle}>
                {placeholder === 'search-empty' ? empty.title : emptyTitle}
              </Text>
              <Text style={styles.emptyText}>
                {placeholder === 'search-empty' ? empty.body : emptyBody}
              </Text>
            </View>
          )
        }
        testID="session-list"
      />
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  flex: {
    flex: 1,
  },
  searchWrap: {
    paddingTop: spacing.xs,
    paddingBottom: spacing.sm,
    gap: 4,
  },
  // T1409 — 离线提示条：同一行底色 + 细边，不参与滚动（列表永远看得见）。
  noticeRow: {
    marginBottom: spacing.xs,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    backgroundColor: colors.surface,
  },
  noticeText: {
    fontSize: 11,
    lineHeight: 15,
    color: colors.muted,
  },
  searchInput: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 8,
    fontSize: 13,
    color: colors.text,
  },
  searchHint: {
    fontSize: 11,
    lineHeight: 15,
    color: colors.faint,
  },
  // Opaque band: rows scroll underneath a sticky header.
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingTop: spacing.sm,
    paddingBottom: 4,
    backgroundColor: colors.bg,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.6,
    color: colors.muted,
  },
  sectionGlyph: {
    fontSize: 10,
    color: colors.indigoText,
  },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.sm,
  },
  footerText: {
    flexShrink: 1,
    fontSize: 12,
    color: colors.muted,
  },
  retryButton: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  retryText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.indigoText ?? colors.text,
  },
  moreHint: {
    paddingVertical: spacing.md,
    textAlign: 'center',
    fontSize: 11,
    color: colors.faint,
  },
  pressed: {
    opacity: 0.6,
  },
  emptyContainer: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  // 首屏加载行：不是空态，所以没有 emptyTitle 的规格（15/600 字重）。
  loadingRow: {
    alignItems: 'center',
    gap: spacing.sm,
    paddingTop: spacing.xl,
  },
  loadingText: {
    fontSize: 12,
    color: colors.muted,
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
