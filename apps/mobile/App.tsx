import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';

import { describeConfig } from './src/api/config';
import {
  CommandPalette,
  type PaletteAction,
  type PaletteActionId,
} from './src/components/CommandPalette';
import { ConnectionBar } from './src/components/ConnectionBar';
import { DemoBanner } from './src/components/DemoBanner';
import { DetailsSheet } from './src/components/DetailsSheet';
import { ModelSheet } from './src/components/ModelSheet';
import { SessionsSidebar } from './src/components/SessionsSidebar';
import { SubagentSheet } from './src/components/SubagentSheet';
import { SwipeBack } from './src/components/SwipeBack';
import { ThemeMenu } from './src/components/ThemeMenu';
import { resolveLayout } from './src/layout/breakpoints';
import type { ChatTool } from './src/layout/chat-tools';
import { EntryOverlay } from './src/launch/EntryOverlay';
import { ChatScreen } from './src/screens/ChatScreen';
import { AgentHistoryScreen } from './src/screens/AgentHistoryScreen';
import { ConnectScreen } from './src/screens/ConnectScreen';
import { FilesScreen } from './src/screens/FilesScreen';
import { SessionsScreen } from './src/screens/SessionsScreen';
import { TerminalScreen } from './src/screens/TerminalScreen';
import {
  parentIdOf,
  subagentLabelOf,
  timelineSessionRows,
  type SubagentChild,
  type SubagentSummary,
} from './src/sessions/subagents';
import { PairingSheet } from './src/components/PairingSheet';
import { planPairingSwitch } from './src/layout/addressbook';
import { removePairing, renamePairing } from './src/pairings/runtime';
import { pairingById, type Pairing } from './src/pairings/store';
import { usePairings } from './src/pairings/usePairings';
import { servicePortFrom } from './src/service/restart';
import { dispatchChatCommand } from './src/shortcuts/chat-commands';
import { shortcutLabel, type ShortcutAction } from './src/shortcuts/keys';
import { useHardwareShortcuts } from './src/shortcuts/useHardwareShortcuts';
import { StoreProvider, useStore } from './src/store/StoreProvider';
import { sortedSessions } from './src/store/selectors';
import type { Session } from './src/api/types';
import { t } from './src/i18n';
import { hydrateLang, refreshLang } from './src/lang/runtime';
import { useLang } from './src/lang/useLang';
import {
  radius,
  spacing,
  ThemeProvider,
  useTheme,
  useThemedStyles,
  type Palette,
} from './src/theme';

type ScreenBack =
  | { name: 'sessions' }
  | { name: 'chat'; sessionId: string; readOnly?: ReadOnlyCrumb };

/** Contract §33: breadcrumb + 只读 badge for a sub-session opened from the fold. */
interface ReadOnlyCrumb {
  parentId: string;
  parentTitle: string;
  label: string;
}

type Screen =
  | { name: 'connect'; updatePairingId?: string }
  | { name: 'sessions' }
  | { name: 'chat'; sessionId: string; readOnly?: ReadOnlyCrumb }
  | { name: 'files'; backTo: ScreenBack }
  | { name: 'terminal'; backTo: ScreenBack }
  | { name: 'agentHistory' };

/**
 * Shell layout.
 *
 * Width decides the shape, never the device model (`resolveLayout`): at
 * `width >= 700` the session list becomes a 300–320pt sidebar and the
 * conversation sits in the right-hand pane; below that the phone flow is
 * unchanged. The chat pane is rendered at the same tree position in both
 * modes, so crossing the breakpoint (rotation, iPadOS window resize, Split
 * View) re-renders without remounting the FlatList — no scroll jump — and
 * `StoreProvider` above it keeps the socket, so nothing reconnects.
 */
function Shell() {
  const { colors, resolved } = useTheme();
  const styles = useThemedStyles(makeStyles);
  // Subscribe the whole tree to language changes: `t()` is a plain function, so
  // a `setLang()` from the `⋯` sheet only re-paints what re-renders. The two
  // virtualised lists also take this as `extraData`, otherwise recycled cells
  // would keep the copy they were created with.
  const lang = useLang();
  const {
    state,
    phase,
    phaseDetail,
    config,
    lastConfig,
    ready,
    transport,
    model,
    modelSource,
    providerId,
    providers,
    providersError,
    loadProviders,
    selectModel,
    canSwitchModel,
    createSession,
    connect,
    disconnect,
    api,
    selectedProjectId,
    /** The store's snapshot read; the local `openSession` below is the route. */
    openSession: hydrateSession,
    canRestart,
    restart,
    startRestart,
  } = useStore();
  const pairingState = usePairings();
  const [screen, setScreen] = useState<Screen>({ name: 'connect' });
  const [subagentSheet, setSubagentSheet] = useState<{
    parent: Session;
    summary: SubagentSummary;
  } | null>(null);
  const [modelSheet, setModelSheet] = useState(false);
  const [themeOpen, setThemeOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsFocus, setDetailsFocus] = useState<'addressbook' | null>(null);
  const [managePairing, setManagePairing] = useState<Pairing | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  // True between "disconnect" and the new route coming up, so the `config ===
  // null` effect below does not bounce us to the connect screen mid-switch.
  const switchingRef = useRef(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const layout = resolveLayout(width, sidebarCollapsed);

  // Any successful handshake lands on the session list.
  useEffect(() => {
    if (phase === 'online') {
      setScreen((current) => (current.name === 'connect' ? { name: 'sessions' } : current));
    }
  }, [phase]);

  // Dropping the connection (manual disconnect) returns to the connect screen.
  // A machine switch also clears `config` for a tick; `switchingRef` keeps us in
  // the chat while the new route is being opened.
  useEffect(() => {
    if (config === null && !switchingRef.current) setScreen({ name: 'connect' });
  }, [config]);

  // The session list has been populated once, so "this chat's session is not in
  // `state.sessions` any more" means it was deleted (by this device's confirm
  // dialog or by a `session.deleted` event from another client) — not "the list
  // has not loaded yet". Leave the conversation: the newest remaining session on
  // the iPad pane, otherwise the session list (empty state on the phone).
  // A project switch also clears the rows (the list only holds the picked
  // scope), but that is *not* a deletion: land on the session list instead of
  // silently jumping into another project's conversation.
  const seenSessions = useRef(false);
  const scopeKey = selectedProjectId ?? '';
  const scopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    const switchedScope = scopeKeyRef.current !== scopeKey;
    scopeKeyRef.current = scopeKey;
    if (Object.keys(state.sessions).length > 0) seenSessions.current = true;
    if (!seenSessions.current) return;
    setScreen((current) => {
      if (current.name !== 'chat') return current;
      // A read-only sub-session is not part of the root list; its row arrives
      // from the snapshot, so "not in state" must not bounce the user out.
      if (current.readOnly) return current;
      if (state.sessions[current.sessionId]) return current;
      if (switchedScope) return { name: 'sessions' };
      const next = sortedSessions(state)[0];
      return next ? { name: 'chat', sessionId: next.id } : { name: 'sessions' };
    });
  }, [state.sessions, scopeKey]);

  const headerLabel = useMemo(() => (config ? describeConfig(config) : undefined), [config]);
  const openModelSheet = useCallback(() => {
    setModelSheet(true);
    void loadProviders();
  }, [loadProviders]);

  // ------------------------------------------------------- address book
  // The current machine is only ticked when the live transport is the relay:
  // a direct connection has no address-book identity, so a stale `activeId`
  // must not paint a false "Current" chip.
  const currentPairingId = transport === 'relay' ? pairingState.activeId : '';
  const currentPairing = pairingById(pairingState.pairings, currentPairingId);
  const anyRunning = useMemo(
    () => Object.values(state.sessions).some((session) => session.status === 'running'),
    [state.sessions],
  );

  const openDetails = useCallback(
    (focus: 'addressbook' | null) => {
      setDetailsFocus(focus);
      setDetailsOpen(true);
    },
    [],
  );

  /** Route to the connect form, prefilled for "pair again with a new code". */
  const openUpdateCode = useCallback((pairing: Pairing) => {
    setManagePairing(null);
    setDetailsOpen(false);
    setScreen({ name: 'connect', updatePairingId: pairing.id });
  }, []);

  /**
   * A row tap: current → no-op, expired → prompt for a new code, otherwise
   * confirm (warning about an interrupted turn) and run the fixed
   * disconnect → connect sequence.
   */
  const requestPairingSwitch = useCallback(
    (pairing: Pairing) => {
      const plan = planPairingSwitch({
        pairing,
        currentId: currentPairingId,
        running: anyRunning,
      });
      if (plan.blocked === 'current') return;
      if (plan.blocked === 'expired' || plan.blocked === 'missing-code') {
        Alert.alert(t('mobile.pairings.expiredTitle'), t('mobile.addressbook.expiredHint'), [
          { text: t('action.cancel'), style: 'cancel' },
          { text: t('mobile.pairings.enterCode'), onPress: () => openUpdateCode(pairing) },
        ]);
        return;
      }
      const message = [t('mobile.addressbook.switchMessage', { name: pairing.machine })];
      if (plan.warnRunning) message.push(t('mobile.addressbook.switchRunning'));
      Alert.alert(t('mobile.addressbook.switchTitle'), message.join('\n\n'), [
        { text: t('action.cancel'), style: 'cancel' },
        {
          text: t('mobile.addressbook.switchConfirm'),
          onPress: () => {
            void (async () => {
              if (!plan.config) return;
              setDetailsOpen(false);
              setPairingBusy(true);
              switchingRef.current = true;
              try {
                await disconnect();
                await connect(plan.config, { pairingId: plan.pairingId });
                // Still on the chat: the phase effect only redirects a connect
                // screen, and the switch guard suppressed the connect bounce.
              } catch (cause) {
                Alert.alert(
                  t('mobile.addressbook.switchFailed'),
                  cause instanceof Error ? cause.message : String(cause),
                  [{ text: t('action.close') }],
                );
              } finally {
                switchingRef.current = false;
                setPairingBusy(false);
              }
            })();
          },
        },
      ]);
    },
    [anyRunning, connect, currentPairingId, disconnect, openUpdateCode],
  );

  const openSession = useCallback(
    (sessionId: string, crumb?: ReadOnlyCrumb) => {
      if (crumb) {
        setScreen({ name: 'chat', sessionId, readOnly: crumb });
        return;
      }
      // A pinned/child row tapped directly: keep it read-only with the same
      // breadcrumb the inline row would have produced.
      const target = state.sessions[sessionId];
      const parentId = parentIdOf(target);
      if (parentId) {
        const parent = state.sessions[parentId];
        setScreen({
          name: 'chat',
          sessionId,
          readOnly: {
            parentId,
            parentTitle: parent?.title || parentId,
            label: subagentLabelOf(target) ?? target?.title ?? sessionId,
          },
        });
        return;
      }
      setScreen({ name: 'chat', sessionId });
    },
    [state.sessions],
  );

  /** Inline child row / sheet row: open the read-only sub-session view. */
  const openSubagent = useCallback((parent: Session, child: SubagentChild) => {
    setSubagentSheet(null);
    setScreen({
      name: 'chat',
      sessionId: child.id,
      readOnly: { parentId: parent.id, parentTitle: parent.title || parent.id, label: child.label },
    });
  }, []);

  const viewAllSubagents = useCallback((parent: Session, summary: SubagentSummary) => {
    setSubagentSheet({ parent, summary });
  }, []);

  /**
   * One "back" for the header button, edge swipe and Android hardware key.
   * The session list is the root: nothing to pop there.
   */
  const goBack = useCallback(() => {
    setScreen((current) => {
      if (current.name === 'chat') return { name: 'sessions' };
      if (current.name === 'agentHistory') return { name: 'sessions' };
      if (current.name === 'files' || current.name === 'terminal') return current.backTo;
      return current;
    });
  }, []);

  const canGoBack =
    screen.name === 'chat' ||
    screen.name === 'files' ||
    screen.name === 'terminal' ||
    screen.name === 'agentHistory';

  // Android hardware back: pop the same screens the swipe pops; on the session
  // list return `false` so the OS closes the app normally.
  useEffect(() => {
    if (!canGoBack) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      goBack();
      return true;
    });
    return () => subscription.remove();
  }, [canGoBack, goBack]);

  /**
   * One entry point for the chat header tabs, `/files` · `/terminal`, the
   * palette and the iPad rail. Files / terminal are tools of the *current*
   * session, so going back returns to that chat instead of dropping the user
   * on the session list. Opening one tool from another keeps the original
   * return target.
   */
  const openTool = useCallback((tool: ChatTool) => {
    setScreen((current) => {
      const backTo: ScreenBack =
        current.name === 'chat'
          ? { name: 'chat', sessionId: current.sessionId, readOnly: current.readOnly }
          : current.name === 'files' || current.name === 'terminal'
            ? current.backTo
            : { name: 'sessions' };
      return tool === 'files' ? { name: 'files', backTo } : { name: 'terminal', backTo };
    });
  }, []);

  const newSession = useCallback(async () => {
    const id = await createSession();
    if (id) setScreen({ name: 'chat', sessionId: id });
  }, [createSession]);

  const runPaletteAction = useCallback(
    (id: PaletteActionId) => {
      switch (id) {
        case 'new':
          void newSession();
          break;
        case 'sessions':
          setScreen({ name: 'sessions' });
          break;
        case 'files':
          openTool('files');
          break;
        case 'terminal':
          openTool('terminal');
          break;
        case 'model':
          openModelSheet();
          break;
        case 'theme':
          setThemeOpen(true);
          break;
        case 'stop':
          dispatchChatCommand('stop');
          break;
      }
    },
    [newSession, openModelSheet, openTool],
  );

  const onShortcut = useCallback(
    (action: ShortcutAction) => {
      if (action === 'palette') {
        setPaletteOpen((open) => !open);
        return;
      }
      // Esc closes the palette first; it only reaches "stop" when no overlay is
      // in front of the conversation.
      if (paletteOpen) {
        setPaletteOpen(false);
        return;
      }
      if (action === 'newSession') {
        void newSession();
        return;
      }
      if (action === 'send' || action === 'stop') dispatchChatCommand(action);
    },
    [newSession, paletteOpen],
  );

  const shortcuts = useHardwareShortcuts(onShortcut);

  const paletteActions = useMemo<PaletteAction[]>(
    () => [
      {
        id: 'new',
        label: t('mobile.palette.action.new'),
        hint: shortcutLabel('newSession', shortcuts.platform),
      },
      { id: 'sessions', label: t('mobile.palette.action.sessions') },
      { id: 'files', label: t('mobile.palette.action.files') },
      { id: 'terminal', label: t('mobile.palette.action.terminal') },
      { id: 'model', label: t('mobile.palette.action.model') },
      {
        id: 'theme',
        label: t('mobile.palette.action.theme'),
        hint: t('mobile.palette.action.themeHint'),
        // Searchable in both languages from either UI language.
        keywords: [
          'theme',
          'appearance',
          '主题',
          '外观',
          '浅色',
          '深色',
          'light',
          'dark',
          'system',
          '跟随系统',
        ],
      },
      {
        id: 'stop',
        label: t('mobile.palette.action.stop'),
        hint: shortcutLabel('stop', shortcuts.platform),
      },
    ],
    // `t()` inside the memo: the labels must be rebuilt when the language flips.
    [shortcuts.platform, lang],
  );

  const paletteSessions = useMemo(() => timelineSessionRows(sortedSessions(state)), [state]);
  const paletteLabel = shortcutLabel('palette', shortcuts.platform);

  if (!ready) {
    return (
      <View style={[styles.root, styles.splash]}>
        <StatusBar style={resolved === 'dark' ? 'light' : 'dark'} />
        <Text style={styles.splashTitle}>Nini</Text>
        <ActivityIndicator color={colors.muted} />
      </View>
    );
  }

  const connected = screen.name !== 'connect';
  const showSidebar = layout.showSidebar && connected;
  const activeSessionId = screen.name === 'chat' ? screen.sessionId : null;
  // A turn routes from the **session row's** `model` (contract §35.5), so the
  // sheet's ✓ and its PATCH target come from that row, not the global default.
  const activeSession = activeSessionId ? state.sessions[activeSessionId] : undefined;
  const sessionModelRef =
    typeof activeSession?.model === 'string' && activeSession.model.includes('/')
      ? activeSession.model
      : null;
  const currentRef =
    sessionModelRef ??
    (providerId && model && modelSource === 'file' ? `${providerId}/${model}` : null);

  const renderPane = () => {
    if (screen.name === 'connect') {
      return (
        <ConnectScreen
          onConnected={() => setScreen({ name: 'sessions' })}
          reconnectConfig={lastConfig}
          updatePairing={
            screen.updatePairingId
              ? pairingById(pairingState.pairings, screen.updatePairingId)
              : null
          }
        />
      );
    }
    if (screen.name === 'files') {
      return <FilesScreen onBack={() => setScreen(screen.backTo)} />;
    }
    if (screen.name === 'terminal') {
      return <TerminalScreen onBack={() => setScreen(screen.backTo)} />;
    }
    if (screen.name === 'agentHistory') {
      return (
        <AgentHistoryScreen
          onBack={() => setScreen({ name: 'sessions' })}
          onOpenSession={async (sessionId) => {
            // Stage two: the agent's session opens like any other row — hydrate
            // it, then land on the chat route. A `false` (snapshot 404) keeps us
            // on the panel so it can say the session was deleted.
            const opened = await hydrateSession(sessionId);
            if (opened) setScreen({ name: 'chat', sessionId });
            return opened;
          }}
        />
      );
    }
    if (screen.name === 'chat') {
      return (
        <ChatScreen
          sessionId={screen.sessionId}
          readOnly={screen.readOnly ?? null}
          onBack={() => setScreen({ name: 'sessions' })}
          onOpenSession={openSession}
          onOpenTool={openTool}
          onOpenModel={openModelSheet}
        />
      );
    }
    // `sessions`: the phone shows the full list; the iPad shows the sidebar
    // already, so the right pane waits for a selection.
    if (showSidebar)
      return <EmptyPane onOpenPalette={() => setPaletteOpen(true)} paletteLabel={paletteLabel} />;
    return (
      <SessionsScreen
        onOpenSession={openSession}
        onOpenSubagent={openSubagent}
        onViewAllSubagents={viewAllSubagents}
        onOpenHistory={() => setScreen({ name: 'agentHistory' })}
      />
    );
  };

  return (
    <View style={styles.root}>
      <StatusBar style={resolved === 'dark' ? 'light' : 'dark'} />
      <View style={{ paddingTop: insets.top }}>
        {config?.mode === 'demo' ? <DemoBanner onExit={() => void disconnect()} /> : null}
        {connected ? (
          <ConnectionBar
            phase={phase}
            serverName={state.hello?.name ?? null}
            configLabel={headerLabel}
            transport={transport}
            machineName={currentPairing?.machine ?? null}
            onPressAddressBook={() => openDetails('addressbook')}
            onPressTheme={() => setThemeOpen(true)}
            onPressMenu={() => openDetails(null)}
            onPress={() => openDetails(null)}
          />
        ) : null}
      </View>

      <View style={styles.body}>
        {showSidebar ? (
          <SessionsSidebar
            width={layout.sidebarWidth}
            collapsed={layout.collapsed}
            onToggleCollapse={() => setSidebarCollapsed((value) => !value)}
            activeSessionId={activeSessionId}
            onOpenSession={openSession}
            onOpenSubagent={openSubagent}
            onViewAllSubagents={viewAllSubagents}
            onOpenPalette={() => setPaletteOpen(true)}
            paletteLabel={paletteLabel}
          />
        ) : null}
        <View style={styles.main}>
          {canGoBack ? (
            <SwipeBack onBack={goBack} enabled>
              {renderPane()}
            </SwipeBack>
          ) : (
            renderPane()
          )}
        </View>
      </View>

      <CommandPalette
        visible={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        actions={paletteActions}
        sessions={paletteSessions}
        onAction={runPaletteAction}
        onOpenSession={openSession}
        shortcutLabel={paletteLabel}
      />

      <ThemeMenu visible={themeOpen} onClose={() => setThemeOpen(false)} />

      <SubagentSheet
        visible={subagentSheet !== null}
        parent={subagentSheet?.parent ?? null}
        summary={subagentSheet?.summary ?? null}
        client={api}
        onClose={() => setSubagentSheet(null)}
        onOpenChild={openSubagent}
      />

      <DetailsSheet
        visible={detailsOpen}
        onClose={() => {
          setDetailsOpen(false);
          setDetailsFocus(null);
        }}
        phase={phase}
        detail={phaseDetail}
        transport={transport}
        serverName={state.hello?.name ?? null}
        address={headerLabel}
        workspace={state.hello?.workspace}
        pairings={pairingState.pairings}
        currentPairingId={currentPairingId}
        pairingBusy={pairingBusy}
        focus={detailsFocus}
        onSelectPairing={requestPairingSwitch}
        onManagePairing={(pairing) => {
          // Close the details sheet first: one native modal at a time.
          setDetailsOpen(false);
          setDetailsFocus(null);
          setManagePairing(pairing);
        }}
        onDisconnect={() => void disconnect()}
        canRestart={canRestart}
        restart={restart}
        restartPort={config?.mode === 'direct' ? servicePortFrom(config.baseUrl) : null}
        onRestart={startRestart}
        steersEvicted={
          // ADR-0007 §8: only the open chat has a turn whose steers can be
          // evicted; the session list / tools screens show nothing.
          screen.name === 'chat' ? (state.steerEvicted[screen.sessionId] ?? 0) : 0
        }
      />

      <PairingSheet
        visible={managePairing !== null}
        pairing={managePairing}
        onClose={() => setManagePairing(null)}
        onRename={(name) => {
          if (managePairing) renamePairing(managePairing.id, name);
        }}
        onUpdateCode={openUpdateCode}
        onDelete={() => {
          if (managePairing) removePairing(managePairing.id);
        }}
      />

      <ModelSheet
        visible={modelSheet}
        onClose={() => setModelSheet(false)}
        providers={providers}
        providersError={providersError}
        currentRef={currentRef}
        model={sessionModelRef ?? model}
        modelSource={modelSource}
        hasSession={activeSessionId !== null}
        canSwitchSession={canSwitchModel}
        onReload={() => void loadProviders()}
        onSelect={(ref) => selectModel(ref, activeSessionId)}
      />
    </View>
  );
}

/** Right pane before a session is chosen (iPad only). */
function EmptyPane({
  onOpenPalette,
  paletteLabel,
}: {
  onOpenPalette(): void;
  paletteLabel: string;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.emptyPane}>
      <Text style={styles.emptyPaneTitle}>{t('mobile.sidebar.placeholder.title')}</Text>
      <Text style={styles.emptyPaneBody}>{t('mobile.sidebar.placeholder.body')}</Text>
      <Pressable
        onPress={onOpenPalette}
        style={({ pressed }) => [styles.emptyPaneButton, pressed ? styles.pressed : null]}
      >
        <Text style={styles.emptyPaneButtonText}>
          {t('mobile.sidebar.palette')} · {paletteLabel}
        </Text>
      </Pressable>
    </View>
  );
}

/**
 * Language gate: read `nini.app.lang` once and apply it *before* the first
 * screen paints, so a persisted English choice never flashes Chinese on launch.
 *
 * It also re-reads the device language whenever the app returns to the
 * foreground — only while the choice is "follow system"; an explicit choice is
 * left alone (`refreshLang`).
 */
function LangGate({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    let alive = true;
    void hydrateLang().finally(() => {
      if (alive) setHydrated(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') refreshLang();
    });
    return () => subscription.remove();
  }, []);

  if (!hydrated) {
    // Same ground as the store's splash; no copy, so no language to be wrong.
    return (
      <View
        style={{
          flex: 1,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: colors.bg,
        }}
      >
        <ActivityIndicator color={colors.muted} />
      </View>
    );
  }
  return <>{children}</>;
}

export default function App() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <View style={appStyles.root}>
          <LangGate>
            <StoreProvider>
              <Shell />
            </StoreProvider>
          </LangGate>
          {/* Plays over the live tree: LangGate and the store hydrate behind it. */}
          <EntryOverlay />
        </View>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

const appStyles = StyleSheet.create({
  root: {
    flex: 1,
  },
});

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  body: {
    flex: 1,
    flexDirection: 'row',
  },
  main: {
    flex: 1,
    // Guarantees the pane never spills over the sidebar on narrow windows.
    minWidth: 0,
  },
  splash: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
  },
  splashTitle: {
    fontSize: 32,
    fontWeight: '800',
    color: colors.text,
  },
  emptyPane: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    padding: spacing.xl,
  },
  emptyPaneTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.text,
  },
  emptyPaneBody: {
    maxWidth: 360,
    fontSize: 12,
    lineHeight: 18,
    color: colors.faint,
    textAlign: 'center',
  },
  emptyPaneButton: {
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    backgroundColor: colors.surface,
  },
  emptyPaneButtonText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.muted,
  },
  pressed: {
    opacity: 0.65,
  },
  });
