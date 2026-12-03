import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { ErrorBanner } from './ErrorBanner';
import { SessionList, sessionEmptyCopy } from './SessionList';
import { t } from '../i18n';
import { useStore } from '../store/StoreProvider';
import { sortedSessions } from '../store/selectors';
import { useDeleteSession } from '../sessions/useDeleteSession';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';

export interface SessionsSidebarProps {
  /** Width chosen by `resolveLayout` (300–320pt, or 56pt collapsed). */
  width: number;
  collapsed: boolean;
  onToggleCollapse(): void;
  activeSessionId: string | null;
  onOpenSession(sessionId: string): void;
  /** Files are a secondary screen; shown in the right-hand pane. */
  onOpenFiles(): void;
  filesActive?: boolean;
  /** PTY terminal, also a secondary screen in the right-hand pane. */
  onOpenTerminal(): void;
  terminalActive?: boolean;
  onOpenPalette(): void;
  /** `⌘K` chip label, platform-formatted. */
  paletteLabel: string;
}

/**
 * Left rail of the iPad two-column layout. It is the *same* data as the phone
 * session screen (`sortedSessions` + the shared `SessionList`), rendered as a
 * fixed column so selecting a session only swaps the right-hand pane.
 *
 * Collapsed state keeps a 56pt icon rail: expand, new session, files, palette.
 * The width is animated by layout, not by this component.
 */
export function SessionsSidebar({
  width,
  collapsed,
  onToggleCollapse,
  activeSessionId,
  onOpenSession,
  onOpenFiles,
  filesActive = false,
  onOpenTerminal,
  terminalActive = false,
  onOpenPalette,
  paletteLabel,
}: SessionsSidebarProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const {
    state,
    phase,
    canUseRest,
    refreshSessions,
    loadMoreSessions,
    sessionHasMore,
    createSession,
    disconnect,
    clearError,
  } = useStore();
  const sessions = useMemo(() => sortedSessions(state), [state]);
  const requestDelete = useDeleteSession();
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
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

  if (collapsed) {
    return (
      <View style={[styles.sidebar, styles.rail, { width }]} testID="sessions-sidebar-collapsed">
        <RailButton label={t('mobile.sidebar.expand')} glyph="⟩" onPress={onToggleCollapse} />
        <RailButton
          label={t('mobile.sessions.new')}
          glyph="+"
          onPress={() => void onCreate()}
          disabled={creating || !writable}
          primary
        />
        <RailButton label={t('files.title')} glyph="▤" onPress={onOpenFiles} active={filesActive} />
        <RailButton
          label={t('terminal.title')}
          glyph=">_"
          onPress={onOpenTerminal}
          active={terminalActive}
        />
        <RailButton label={t('mobile.sidebar.palette')} glyph="⌘" onPress={onOpenPalette} />
        <View style={styles.railSpacer} />
        <RailButton label={t('action.disconnect')} glyph="⏻" onPress={() => void disconnect()} />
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

      <View style={styles.actions}>
        <Pressable
          onPress={() => void onCreate()}
          disabled={creating || !writable}
          style={({ pressed }) => [
            styles.newButton,
            !writable ? styles.disabled : null,
            pressed ? styles.pressed : null,
          ]}
          testID="sidebar-new-session"
        >
          {creating ? (
            <ActivityIndicator color={colors.onPrimary} size="small" />
          ) : (
            <Text style={styles.newButtonText}>{t('mobile.sessions.new')}</Text>
          )}
        </Pressable>
        <Pressable
          onPress={onOpenFiles}
          style={({ pressed }) => [
            styles.filesButton,
            filesActive ? styles.filesButtonActive : null,
            pressed ? styles.pressed : null,
          ]}
          testID="sidebar-files"
        >
          <Text style={styles.filesGlyph}>▤</Text>
          <Text style={styles.filesText}>{t('files.title')}</Text>
        </Pressable>
        <Pressable
          onPress={onOpenTerminal}
          style={({ pressed }) => [
            styles.filesButton,
            terminalActive ? styles.filesButtonActive : null,
            pressed ? styles.pressed : null,
          ]}
          testID="sidebar-terminal"
        >
          <Text style={styles.filesGlyph}>{'>_'}</Text>
          <Text style={styles.filesText}>{t('terminal.title')}</Text>
        </Pressable>
      </View>

      <Text style={styles.sectionLabel}>{t('session.title')}</Text>

      {state.lastError ? (
        <View style={styles.errorWrap}>
          <ErrorBanner
            message={state.lastError.message}
            code={state.lastError.code}
            retryable={state.lastError.retryable}
            onDismiss={clearError}
          />
        </View>
      ) : null}

      <View style={styles.listWrap}>
        <SessionList
          sessions={sessions}
          selectedId={activeSessionId}
          onOpenSession={onOpenSession}
          onDeleteSession={requestDelete}
          writable={writable}
          refreshing={refreshing}
          onRefresh={onRefresh}
          hasMore={sessionHasMore}
          onLoadMore={() => void loadMoreSessions()}
          compact
          inset={spacing.sm + 2}
          emptyTitle={empty.title}
          emptyBody={empty.body}
        />
      </View>

      <Pressable
        onPress={() => void disconnect()}
        style={({ pressed }) => [styles.disconnect, pressed ? styles.pressed : null]}
      >
        <Text style={styles.disconnectText}>{t('action.disconnect')}</Text>
      </Pressable>
    </View>
  );
}

function RailButton({
  label,
  glyph,
  onPress,
  disabled = false,
  primary = false,
  active = false,
}: {
  label: string;
  glyph: string;
  onPress(): void;
  disabled?: boolean;
  primary?: boolean;
  active?: boolean;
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
        active ? styles.railButtonActive : null,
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
  filesButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 8,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  filesButtonActive: {
    backgroundColor: colors.selected,
    borderColor: colors.lineStrong,
  },
  filesGlyph: {
    fontSize: 12,
    color: colors.muted,
  },
  filesText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.muted,
  },
  sectionLabel: {
    fontFamily: mono,
    fontSize: 10,
    letterSpacing: 1.4,
    color: colors.faint,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.xs,
  },
  errorWrap: {
    paddingHorizontal: spacing.sm,
  },
  listWrap: {
    flex: 1,
  },
  disconnect: {
    alignSelf: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    marginBottom: spacing.sm,
  },
  disconnectText: {
    fontSize: 12,
    color: colors.faint,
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
  railButtonActive: {
    borderColor: colors.indigo,
  },
  railGlyph: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.text,
  },
  railGlyphPrimary: {
    color: colors.onPrimary,
  },
  railSpacer: {
    flex: 1,
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.65,
  },
  });
