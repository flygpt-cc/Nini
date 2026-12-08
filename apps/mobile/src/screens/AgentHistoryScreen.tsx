/**
 * Phase 4 — "Agent 历史" panel (mobile).
 *
 * Lists the sessions an agent already has on disk and lets the user continue
 * one here (adopt — the agent's own thread, nothing is copied). The toolbar
 * entry exists only when `/api/info` advertises `agents.history`; a daemon
 * without the bit never mounts this screen.
 *
 * Four states, exactly one visible at a time:
 *
 *   loading     first page in flight (the list is never shown half-built);
 *   empty       a good answer with zero rows;
 *   unsupported this daemon answered 501 `agent_history_unsupported` (terminal,
 *               no retry button — the same request would 501 again);
 *   error       anything else (network / 5xx) with an explicit 重试.
 *
 * Paging is append-only: one page (50) at first, "加载更多" pulls the next one
 * with the opaque `next_before`. Rows keyed by id never repeat.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { defaultAgentId, agentLabel } from '../agents/agents';
import {
  hasAgentHistory,
  historyErrorCopy,
  historyAdoptPath,
  historyPath,
  mergeHistoryItems,
  parseHistoryPage,
  parseAdoptResult,
  planHistoryOpen,
  type HistoryErrorCopy,
  type HistorySession,
} from '../agents/history';
import { formatRelative } from '../format/time';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { radius, spacing, mono, useTheme, useThemedStyles, type Palette } from '../theme';

export interface AgentHistoryScreenProps {
  onBack(): void;
  /** Open the adopted (or already-present) session in the normal chat route. */
  onOpenSession(sessionId: string): void;
}

/** One agent chip's visual box — the label is centred in it. */
const AGENT_CHIP_HEIGHT = 32;
/**
 * The chip's touch margin on every side. iOS asks for a 44pt target; the chip
 * stays 32pt tall on screen (visual 32, touch 44) and the extra 12pt comes from
 * `hitSlop` rather than padding, so the row keeps its fixed 40pt budget:
 * 32 + 2 × 6 = 44. Never raise this without re-checking the row height.
 */
const AGENT_CHIP_HIT_SLOP = 6;
/**
 * The chip scroller's own height: the 32pt chip plus the 8pt gutter under it.
 * Fixed, not `flex: 1` — the row is chrome above the list, not a pane.
 */
const AGENT_CHIP_ROW_HEIGHT = AGENT_CHIP_HEIGHT + spacing.sm;

/** The line under an error state: the daemon's message, else the localised body. */
function copyDetail(copy: HistoryErrorCopy): string {
  return copy.detail || t(copy.bodyKey);
}

export function AgentHistoryScreen({ onBack, onOpenSession }: AgentHistoryScreenProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { api, capabilities, agents, selectedAgent, loadAgents, state } = useStore();
  const enabled = hasAgentHistory(capabilities);
  const catalogue = agents?.items ?? [];

  const [agentId, setAgentId] = useState<string>(
    () => selectedAgent ?? defaultAgentId(agents) ?? '',
  );
  const [items, setItems] = useState<HistorySession[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<HistoryErrorCopy | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [adopting, setAdopting] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  /** Only the latest agent's request may paint (switching agents drops stale pages). */
  const requestRef = useRef(0);
  /** `loadAgents` is asked at most once here, even if it fails. */
  const askedCatalogue = useRef(false);

  const knownIds = useMemo(() => new Set(Object.keys(state.sessions)), [state.sessions]);

  // Default to the agent the toolbar already points at (or the catalogue default).
  useEffect(() => {
    if (agentId) return;
    const next = selectedAgent ?? defaultAgentId(agents);
    if (next) setAgentId(next);
  }, [agentId, selectedAgent, agents]);

  // A daemon can advertise `agents.history` without `agents.multi`; in that case
  // the store never loaded `/api/agents`, so fetch it once here for the switcher.
  useEffect(() => {
    if (!enabled || agents || askedCatalogue.current) return;
    askedCatalogue.current = true;
    void loadAgents();
  }, [enabled, agents, loadAgents]);

  const loadFirst = useCallback(async () => {
    if (!enabled || !api || !agentId) {
      setItems([]);
      setCursor(null);
      setHasMore(false);
      setError(null);
      setMoreError(null);
      setLoading(false);
      return;
    }
    const seq = ++requestRef.current;
    setLoading(true);
    setError(null);
    setMoreError(null);
    setActionError(null);
    setItems([]);
    setCursor(null);
    setHasMore(false);
    setLoadingMore(false);
    try {
      const raw = await api.transport.request<unknown>('GET', historyPath(agentId));
      if (seq !== requestRef.current) return;
      const page = parseHistoryPage(raw);
      setItems(page.items);
      setCursor(page.nextBefore);
      setHasMore(page.hasMore);
    } catch (cause) {
      if (seq !== requestRef.current) return;
      setError(historyErrorCopy(cause));
    } finally {
      if (seq === requestRef.current) setLoading(false);
    }
  }, [agentId, api, enabled]);

  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  const loadMore = useCallback(async () => {
    if (!api || !agentId || !cursor || loadingMore) return;
    const seq = requestRef.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const raw = await api.transport.request<unknown>(
        'GET',
        historyPath(agentId, cursor),
      );
      // The user switched agents while this page was in flight: drop it.
      if (seq !== requestRef.current) return;
      const page = parseHistoryPage(raw);
      setItems((previous) => mergeHistoryItems(previous, page).items);
      setCursor(page.nextBefore);
      setHasMore(page.hasMore);
    } catch (cause) {
      if (seq !== requestRef.current) return;
      setMoreError(copyDetail(historyErrorCopy(cause)));
    } finally {
      setLoadingMore(false);
    }
  }, [agentId, api, cursor, loadingMore]);

  const openRow = useCallback(
    async (item: HistorySession) => {
      if (adopting) return;
      setActionError(null);
      // Already in the list (adopted by this or another client) → straight in.
      if (planHistoryOpen(item.id, knownIds) === 'open') {
        onOpenSession(item.id);
        return;
      }
      if (!api || !agentId) return;
      setAdopting(item.id);
      try {
        const body: Record<string, unknown> = { id: item.id };
        if (item.title && item.title !== item.id) body.title = item.title;
        const raw = await api.transport.request<unknown>(
          'POST',
          historyAdoptPath(agentId),
          body,
        );
        const result = parseAdoptResult(raw);
        if (!result) throw new Error(t('agents.history.adoptFailed'));
        // `already` still opens the returned session — no extra request needed.
        onOpenSession(result.sessionId);
      } catch (cause) {
        setActionError(copyDetail(historyErrorCopy(cause)));
      } finally {
        setAdopting(null);
      }
    },
    [agentId, api, adopting, knownIds, onOpenSession],
  );

  const retry = () => {
    if (error?.unsupported) return;
    void loadFirst();
  };

  const agentName =
    catalogue.find((agent) => agent.id === agentId)?.name || agentId;

  const body = () => {
    if (!enabled) {
      const copy = historyErrorCopy({ status: 501 });
      return <StateBlock title={t(copy.titleKey)} body={t(copy.bodyKey)} styles={styles} />;
    }
    if (loading) {
      return (
        <View style={styles.state} testID="agent-history-loading">
          <ActivityIndicator color={colors.muted} />
          <Text style={styles.stateBody}>{t('agents.history.loading')}</Text>
        </View>
      );
    }
    if (error) {
      return (
        <View style={styles.state} testID="agent-history-error">
          <Text style={styles.stateTitle}>{t(error.titleKey)}</Text>
          <Text style={styles.stateBody}>{error.detail || t(error.bodyKey)}</Text>
          {error.unsupported ? null : (
            <ActionButton label={t('action.retry')} onPress={retry} testID="agent-history-retry" />
          )}
        </View>
      );
    }
    if (items.length === 0) {
      return (
        <View style={styles.state} testID="agent-history-empty">
          <Text style={styles.stateTitle}>{t('agents.history.empty.title')}</Text>
          <Text style={styles.stateBody}>{t('agents.history.empty.body')}</Text>
        </View>
      );
    }
    return (
      <FlatList
        data={items}
        keyExtractor={(item) => item.id}
        extraData={adopting}
        style={styles.flex}
        contentContainerStyle={styles.listContent}
        renderItem={({ item }) => (
          <Pressable
            onPress={() => void openRow(item)}
            disabled={adopting !== null}
            accessibilityRole="button"
            accessibilityLabel={item.title}
            testID={`agent-history-row-${item.id}`}
            style={({ pressed }) => [
              styles.row,
              pressed ? styles.pressed : null,
              adopting === item.id ? styles.rowBusy : null,
            ]}
          >
            <View style={styles.rowMain}>
              <Text style={styles.rowTitle} numberOfLines={1}>
                {item.title}
              </Text>
              <Text style={styles.rowMeta} numberOfLines={1}>
                {[
                  item.cwd,
                  item.updatedAt ? formatRelative(item.updatedAt) : '',
                  t('agents.history.messages', { n: item.messages }),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            </View>
            {knownIds.has(item.id) ? (
              <Text style={styles.adopted}>{t('agents.history.adopted')}</Text>
            ) : null}
            {adopting === item.id ? (
              <ActivityIndicator color={colors.muted} size="small" />
            ) : (
              <Text style={styles.rowCaret} aria-hidden>
                ›
              </Text>
            )}
          </Pressable>
        )}
        ListFooterComponent={
          loadingMore ? (
            <View style={styles.footer} testID="agent-history-loading-more">
              <ActivityIndicator color={colors.muted} />
              <Text style={styles.footerText}>{t('agents.history.loadingMore')}</Text>
            </View>
          ) : moreError ? (
            <View style={styles.footer}>
              <Text style={styles.footerText} numberOfLines={2}>
                {t('agents.history.loadMoreFailed')}（{moreError}）
              </Text>
              <ActionButton
                label={t('action.retry')}
                onPress={() => void loadMore()}
                testID="agent-history-load-more-retry"
              />
            </View>
          ) : hasMore ? (
            <View style={styles.footer}>
              <ActionButton
                label={t('agents.history.loadMore')}
                onPress={() => void loadMore()}
                testID="agent-history-load-more"
              />
            </View>
          ) : undefined
        }
        testID="agent-history-list"
      />
    );
  };

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <Pressable
          onPress={onBack}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel={t('agents.history.back')}
          testID="agent-history-back"
          style={({ pressed }) => [styles.back, pressed ? styles.pressed : null]}
        >
          <Text style={styles.backGlyph}>‹</Text>
        </Pressable>
        <View style={styles.headerMain}>
          <Text style={styles.title}>{t('agents.history.title')}</Text>
          {agentName ? (
            <Text style={styles.subtitle} numberOfLines={1}>
              {t('agents.history.agentLabel')} · {agentName}
            </Text>
          ) : null}
        </View>
      </View>

      {catalogue.length > 1 ? (
        // A horizontal `ScrollView` carries React Native's `baseHorizontal`
        // style (`flexGrow: 1`), so in this `flex: 1` column it split the free
        // height with the `flex: 1` list (~400pt of chips on an 844pt phone)
        // and the chips — the content container defaults to `stretch` — were
        // painted as full-height bars. This row is chrome: pin it to one 32pt
        // chip + 8pt gutter and leave the rest of the pane to the list.
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.chipScroll}
          contentContainerStyle={styles.chipRow}
        >
          {catalogue.map((agent) => {
            const current = agent.id === agentId;
            return (
              <Pressable
                key={agent.id}
                onPress={() => {
                  if (current) return;
                  setAgentId(agent.id);
                }}
                // Visual 32 (styles.chip), touch 44: 32 + 2 × 6 = 44.
                hitSlop={AGENT_CHIP_HIT_SLOP}
                accessibilityRole="button"
                accessibilityState={{ selected: current }}
                testID={`agent-history-agent-${agent.id}`}
                style={({ pressed }) => [
                  styles.chip,
                  current ? styles.chipCurrent : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text
                  style={[styles.chipText, current ? styles.chipTextCurrent : null]}
                  numberOfLines={1}
                >
                  {agentLabel(agent)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {actionError ? (
        <Text style={styles.actionError} testID="agent-history-action-error">
          {t('agents.history.adoptFailed')}: {actionError}
        </Text>
      ) : null}

      {body()}
    </View>
  );
}

function StateBlock({
  title,
  body,
  styles,
}: {
  title: string;
  body: string;
  styles: ReturnType<typeof makeStyles>;
}) {
  return (
    <View style={styles.state} testID="agent-history-state">
      <Text style={styles.stateTitle}>{title}</Text>
      <Text style={styles.stateBody}>{body}</Text>
    </View>
  );
}

function ActionButton({
  label,
  onPress,
  testID,
}: {
  label: string;
  onPress(): void;
  testID: string;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      testID={testID}
      style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    flex: { flex: 1 },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    back: {
      width: 28,
      height: 28,
      alignItems: 'center',
      justifyContent: 'center',
    },
    backGlyph: { fontSize: 26, lineHeight: 26, color: colors.muted },
    headerMain: { flex: 1, minWidth: 0 },
    title: { fontSize: 20, fontWeight: '700', color: colors.text },
    subtitle: { fontSize: 11, color: colors.faint },
    chipScroll: {
      flexGrow: 0,
      flexShrink: 0,
      height: AGENT_CHIP_ROW_HEIGHT,
    },
    chipRow: {
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.sm,
    },
    chip: {
      maxWidth: 160,
      height: AGENT_CHIP_HEIGHT,
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
    },
    chipCurrent: {
      backgroundColor: colors.selected,
      borderColor: colors.lineStrong,
    },
    chipText: { fontFamily: mono, fontSize: 12, color: colors.muted },
    chipTextCurrent: { color: colors.text },
    actionError: {
      marginHorizontal: spacing.lg,
      marginBottom: spacing.sm,
      fontSize: 12,
      color: colors.error,
    },
    state: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      padding: spacing.xl,
    },
    stateTitle: {
      fontSize: 15,
      fontWeight: '600',
      color: colors.text,
      textAlign: 'center',
    },
    stateBody: {
      maxWidth: 360,
      fontSize: 12,
      lineHeight: 18,
      color: colors.muted,
      textAlign: 'center',
    },
    listContent: {
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.lg,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.sm + 2,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    rowBusy: { opacity: 0.7 },
    rowMain: { flex: 1, minWidth: 0 },
    rowTitle: { fontSize: 14, color: colors.text },
    rowMeta: { fontFamily: mono, fontSize: 10, color: colors.faint, marginTop: 2 },
    rowCaret: { fontSize: 18, color: colors.faint },
    adopted: {
      fontSize: 10,
      color: colors.indigoText,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      borderRadius: radius.pill,
      paddingHorizontal: 6,
      paddingVertical: 1,
    },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md,
    },
    footerText: { flexShrink: 1, fontSize: 12, color: colors.muted },
    button: {
      paddingHorizontal: spacing.md,
      paddingVertical: 7,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    buttonText: { fontSize: 12, fontWeight: '600', color: colors.text },
    pressed: { opacity: 0.65 },
  });
