import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import * as ScreenOrientation from 'expo-screen-orientation';

import { describeConfig } from './src/api/config';
import {
  CommandPalette,
  type PaletteAction,
  type PaletteActionId,
} from './src/components/CommandPalette';
import { BottomTabs } from './src/components/BottomTabs';
import { ConnectionBar } from './src/components/ConnectionBar';
import { DemoBanner } from './src/components/DemoBanner';
import { DetailsSheet } from './src/components/DetailsSheet';
import { LocalFilePreviewProvider } from './src/components/LocalFilePreview';
import { ModelSheet } from './src/components/ModelSheet';
import { NewSessionSheet } from './src/components/NewSessionSheet';
import { ProviderSettingsSheet } from './src/components/ProviderSettingsSheet';
import { SessionsSidebar } from './src/components/SessionsSidebar';
import { SubagentSheet } from './src/components/SubagentSheet';
import { SwipeBack } from './src/components/SwipeBack';
import { ThemeMenu } from './src/components/ThemeMenu';
import {
  DEFAULT_TAB,
  paneDisplay,
  showsAppChrome,
  type ScreenName,
  type TabId,
} from './src/layout/bottom-tabs';
import { resolveLayout } from './src/layout/breakpoints';
import type { ChatTool } from './src/layout/chat-tools';
import { backKind } from './src/layout/detail-back';
import { EntryOverlay } from './src/launch/EntryOverlay';
import { ChatScreen } from './src/screens/ChatScreen';
import { landingPlan } from './src/pairings/landing';
import { ConnectScreen } from './src/screens/ConnectScreen';
import { CreationScreen } from './src/screens/CreationScreen';
import { EntertainmentScreen } from './src/screens/EntertainmentScreen';
import { FilesScreen } from './src/screens/FilesScreen';
import { MediaScreen } from './src/screens/MediaScreen';
import { SessionsScreen } from './src/screens/SessionsScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { SharePreviewScreen } from './src/screens/SharePreviewScreen';
import { TerminalScreen } from './src/screens/TerminalScreen';
import type { ShareLink } from './src/share/link';
import {
  parentIdOf,
  subagentLabelOf,
  timelineSessionRows,
  type SubagentChild,
  type SubagentSummary,
} from './src/sessions/subagents';
import { sessionModelControl } from './src/sessions/engine';
import { newSessionView } from './src/sessions/new-session';
import { PairingSheet } from './src/components/PairingSheet';
import { planPairingSwitch } from './src/layout/addressbook';
import {
  clearRevokedPairings,
  getPairingState,
  removePairing,
  renamePairing,
} from './src/pairings/runtime';
import { isPairingRevoked, pairingById, type Pairing } from './src/pairings/store';
import { usePairings } from './src/pairings/usePairings';
import { servicePortFrom } from './src/service/restart';
import { runLocalSelfCheck, selfCheckMode } from './src/local/selfCheck';
import { dispatchChatCommand } from './src/shortcuts/chat-commands';
import { shortcutLabel, type ShortcutAction } from './src/shortcuts/keys';
import { useHardwareShortcuts } from './src/shortcuts/useHardwareShortcuts';
import { StoreProvider, useStore } from './src/store/StoreProvider';
import { sortedSessions } from './src/store/selectors';
import type { Session } from './src/api/types';
import { MESSAGES, translate, t } from './src/i18n';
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

/**
 * Per-screen payload. Keyed by `ScreenName` (owned by `layout/bottom-tabs.ts`),
 * so the shell's screen union and the app-chrome rule (`showsAppChrome`) cannot
 * drift apart: a new screen name has to be added to the pure module first, and
 * then this map fails to compile until the payload is declared here.
 */
interface ScreenPayloads {
  connect: { updatePairingId?: string };
  sessions: undefined;
  chat: { sessionId: string; readOnly?: ReadOnlyCrumb };
  files: { backTo: ScreenBack };
  media: { backTo: ScreenBack };
  terminal: { backTo: ScreenBack };
  /** 分享预览：`POST /api/share` 的 200 envelope + 被分享的消息。 */
  share: { backTo: ScreenBack; link: ShareLink; messageId: string; sessionId: string };
  settings: undefined;
}

type Screen = {
  [Name in ScreenName]: ScreenPayloads[Name] extends undefined
    ? { name: Name }
    : { name: Name } & ScreenPayloads[Name];
}[ScreenName];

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
  // T1377: app.json allows all orientations so a NGE game can rotate to
  // landscape; the normal shell re-locks portrait up as soon as it mounts
  // (VisualGameScreen locks landscape on mount and restores portrait on exit).
  useEffect(() => {
    void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(
      () => undefined,
    );
  }, []);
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
    canUseRest,
    model,
    modelSource,
    providerId,
    providers,
    providersError,
    loadProviders,
    selectModel,
    canSwitchModel,
    createSession,
    canCreateSession,
    capabilities,
    effective,
    agents,
    selectedAgent,
    selectAgent,
    projects,
    connect,
    disconnect,
    api,
    primeSession,
    selectedProjectId,
    localData,
    actorRole,
    sessionsHydrated,
    canRestart,
    restart,
    startRestart,
  } = useStore();
  const pairingState = usePairings();
  const [screen, setScreen] = useState<Screen>({ name: 'connect' });
  /**
   * T826 — 配对后的落地。
   *
   * `landingPending` 从连接成功那一下打开，由下面的 effect 决定去哪：访客
   * （member/admin）直接打开最近有活动的 root 会话；会话区为空则退回列表并挂
   * 一条「主机还没给你开会话区」的空态；host 什么都不做（今天的列表行为不变）。
   * 决策本身在 `pairings/landing.ts`（纯函数，有测试），这里只做跳转。
   */
  const [landingPending, setLandingPending] = useState(false);
  const [guestEmpty, setGuestEmpty] = useState(false);
  // 底部 tab 的**前景**选择（T659）。对话 tab 里的东西全在 `screen` 栈上：
  // 切到娱乐再切回来时 `screen` 没动过，又因为面板是隐藏而不是卸载，会话列表
  // 与会话页连滚动位置都还在（见 `layout/bottom-tabs.ts` 的 `paneDisplay`）。
  const [tab, setTab] = useState<TabId>(DEFAULT_TAB);
  // T1332: 娱乐 / 创作面板自己的详情态（面板内部流程不在首页）。由面板在
  // effect 里通过 `onDetailChange(active && detail)` 上报：非当前 tab 的面板
  // 永远报 false，所以隐藏面板的陈旧流程不会把当前 tab 的 chrome 藏掉。
  const [entertainmentDetail, setEntertainmentDetail] = useState(false);
  // T1352: the visual game flow asks for edge-to-edge black — the notch /
  // status-bar strip must be black, not the light theme background.
  const [entertainmentFullscreen, setEntertainmentFullscreen] = useState(false);
  const [creationDetail, setCreationDetail] = useState(false);
  // 设置是从哪个页面打开的：返回时回到原处（会话顶栏 ⚙ 不该把人踢回列表）。
  const [settingsReturn, setSettingsReturn] = useState<Screen>({ name: 'sessions' });
  const openSettings = useCallback(() => {
    // 设置属于对话那条栈：从娱乐/创作点 ⚙ 时要先把 tab 切回去，否则设置会在
    // 被隐藏的那个面板里打开，屏幕上什么都不会发生。
    setTab('chat');
    setSettingsReturn(screen);
    setScreen({ name: 'settings' });
  }, [screen]);
  const [subagentSheet, setSubagentSheet] = useState<{
    parent: Session;
    summary: SubagentSummary;
  } | null>(null);
  const [modelSheet, setModelSheet] = useState(false);
  // T818: the new-session sheet is one modal for every entry (toolbar, ＋, ⌘N,
  // palette). Agent · model · project decisions happen here, then one create.
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  // Provider management is its own modal, never stacked on the model sheet: the
  // footer entry closes one and opens the other (two native modals at once is
  // the bug model `DetailsSheet` already documents).
  const [providerSettings, setProviderSettings] = useState(false);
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

  // T700：离线冷启动的出口。本地库在**没有网络**时也能从锚点打开，此时永远
  // 等不到 `phase === 'online'`；库一打开（说明锚点读取与 boot 成功）就离开
  // Connect 屏，让本地库里的会话行成为首屏，而不是停在「重连」表单上。
  //
  // 只在本次进程内自动跳一次：用户之后主动打开「重新配对 / 更新配对码」时
  // 仍要能停在 Connect 屏，不能被这条自动跳转弹回。`ready` 之前（启动闪屏）
  // 不跳，避免和恢复连接的选择抢导航。
  const autoEnteredLocalRef = useRef(false);
  const localOpen = localData.status === 'open';
  useEffect(() => {
    if (!ready || !localOpen || autoEnteredLocalRef.current) return;
    autoEnteredLocalRef.current = true;
    setScreen((current) => (current.name === 'connect' ? { name: 'sessions' } : current));
  }, [ready, localOpen]);

  // Dropping the connection (manual disconnect) returns to the connect screen.
  // A machine switch also clears `config` for a tick; `switchingRef` keeps us in
  // the chat while the new route is being opened.
  useEffect(() => {
    if (config === null && !switchingRef.current) setScreen({ name: 'connect' });
    // T826: a disconnect ends the landing window; the next connect opens it.
    if (config === null) {
      setLandingPending(false);
      setGuestEmpty(false);
    }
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
  const sessions = state.sessions;
  useEffect(() => {
    const switchedScope = scopeKeyRef.current !== scopeKey;
    scopeKeyRef.current = scopeKey;
    if (Object.keys(sessions).length > 0) seenSessions.current = true;
    if (!seenSessions.current) return;
    setScreen((current) => {
      if (current.name !== 'chat') return current;
      // A read-only sub-session is not part of the root list; its row arrives
      // from the snapshot, so "not in state" must not bounce the user out.
      if (current.readOnly) return current;
      if (sessions[current.sessionId]) return current;
      if (switchedScope) return { name: 'sessions' };
      // T1000: depend on the `sessions` map itself (the only field read);
      // `sortedSessions` takes a `{ sessions }` slice so the effect does not
      // have to depend on the whole `state` object.
      const next = sortedSessions({ sessions })[0];
      return next ? { name: 'chat', sessionId: next.id } : { name: 'sessions' };
    });
  }, [sessions, scopeKey]);

  const headerLabel = useMemo(() => (config ? describeConfig(config) : undefined), [config]);
  const openModelSheet = useCallback(() => {
    // T818: only the built-in engine may open the picker. A non-primary agent
    // owns its model (`422 model_not_applicable` would follow a pick) and an
    // echo session has no model at all — neither may reach the sheet.
    const sessionId = screen.name === 'chat' ? screen.sessionId : null;
    const row = sessionId ? state.sessions[sessionId] : undefined;
    if (row && sessionModelControl(row, { canSwitch: canSwitchModel }).mode !== 'picker') return;
    setModelSheet(true);
    void loadProviders();
  }, [screen, state.sessions, canSwitchModel, loadProviders]);

  const openProviderSettings = useCallback(() => {
    setModelSheet(false);
    setProviderSettings(true);
  }, []);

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

  /**
   * T972 — one-tap cleanup of revoked address-book rows. Returns the real
   * number removed; the details sheet confirms first and shows that number.
   */
  const clearRevokedHistory = useCallback(() => clearRevokedPairings(), []);

  /** Route to the connect form, prefilled for "pair again with a new code". */
  const openUpdateCode = useCallback((pairing: Pairing) => {
    setManagePairing(null);
    setDetailsOpen(false);
    setScreen({ name: 'connect', updatePairingId: pairing.id });
  }, []);

  /**
   * The one way out of a row that cannot reconnect (expired / revoked / no
   * code): prefill the form with this machine's relay and focus the code field.
   * Two copies, one action — the *reason* differs, the next step does not.
   */
  const askForNewCode = useCallback(
    (pairing: Pairing, revoked: boolean) => {
      Alert.alert(
        revoked ? t('mobile.pairings.revokedTitle') : t('mobile.pairings.expiredTitle'),
        revoked
          ? t('mobile.pairings.revokedMessage', { name: pairing.machine })
          : t('mobile.addressbook.expiredHint'),
        [
          { text: t('action.cancel'), style: 'cancel' },
          { text: t('mobile.pairings.enterCode'), onPress: () => openUpdateCode(pairing) },
        ],
      );
    },
    [openUpdateCode],
  );

  /**
   * A row tap: revoked / expired → prompt for a new code, current → no-op,
   * otherwise confirm (warning about an interrupted turn) and run the fixed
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
      // T961 — a refused token is not a reconnect, it is a "fetch a new code".
      // Same way out as expired rows (a code form aimed at this record), but
      // the copy names the real reason: the credential was revoked / the
      // machine was paired again elsewhere.
      if (plan.blocked === 'revoked') {
        askForNewCode(pairing, true);
        return;
      }
      if (plan.blocked === 'expired' || plan.blocked === 'missing-code') {
        askForNewCode(pairing, false);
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
                // T961 — the relay may have just refused this row's token (the
                // store is stamped synchronously by `onInvalidToken`), and the
                // raw "relay 4405" message is a dead end. Offer the new-code
                // form now instead of asking for a second tap.
                const row = pairingById(getPairingState().pairings, pairing.id);
                if (row && isPairingRevoked(row)) {
                  askForNewCode(row, true);
                } else {
                  Alert.alert(
                    t('mobile.addressbook.switchFailed'),
                    cause instanceof Error ? cause.message : String(cause),
                    [{ text: t('action.close') }],
                  );
                }
              } finally {
                switchingRef.current = false;
                setPairingBusy(false);
              }
            })();
          },
        },
      ]);
    },
    [anyRunning, askForNewCode, connect, currentPairingId, disconnect],
  );

  /**
   * T698（ADR v2 §5 第 ① 层）：点会话**先读本地正文，再导航**。
   *
   * 这一步不能等 `ChatScreen` 的 effect：它挂载后还要过 `phase === 'online'`
   * 的门，离线时根本不会读本地（`Store#openSession` 也就不会被调用）。在
   * Shell 里 prime 一次，本地命中就直接进对话页、首帧就是内容。
   *
   * 两个 crumb 分支（只读子会话）走同一个 prime：`readOnly` 只影响发送能力，
   * 不影响读。`openSessionSeq` 保证连点两次时只有最后一次导航生效。
   */
  const openSessionSeq = useRef(0);
  const openSession = useCallback(
    async (sessionId: string, crumb?: ReadOnlyCrumb) => {
      const seq = ++openSessionSeq.current;
      await primeSession(sessionId);
      // A newer tap already took over: this (older) navigation must not land.
      if (seq !== openSessionSeq.current) return;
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
    [state.sessions, primeSession],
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
   *
   * The target comes from `backKind()` — the same table the three entry points
   * share. It must stay *identical* to the `onBack` each screen gets: settings
   * returns to wherever the ⚙ was pressed (`settingsReturn`, not the list),
   * files / terminal return to the session they belong to, chat to the list.
   * (Leaving `settings` out of this switch is exactly what made the edge swipe
   * in settings a no-op — T760.)
   */
  const goBack = useCallback((): boolean => {
    const current = screen;
    const target: Screen = (() => {
      switch (backKind(current.name)) {
        case 'sessions':
          return { name: 'sessions' };
        case 'backTo':
          // files / media / terminal / share 的载荷里都带 backTo。
          return 'backTo' in current ? current.backTo : current;
        case 'settingsReturn':
          return settingsReturn;
        default:
          return current;
      }
    })();
    // T782 a) — report a no-op instead of staying silent; SwipeBack springs
    // back and logs a diagnostic when this is false.
    if (target === current) return false;
    setScreen(target);
    return true;
  }, [screen, settingsReturn]);

  // Derived from the same table: a screen with no previous page never gets the
  // gesture (and never gets the hardware-key handler) in the first place.
  const canGoBack = backKind(screen.name) !== 'none';

  // 边缘滑动返回只给 iOS。Android 的左边缘属于系统的「返回手势」，App 再去
  // capture 就会和系统抢同一次滑动（系统先返回一次、我们再返回一次 = 连退两页），
  // 而且 Android 本来就有系统返回手势和返回键 —— 后者已经接在同一条 `goBack` 上。
  const swipeBackEnabled = Platform.OS === 'ios' && canGoBack;

  // Android hardware back: pop the same screens the swipe pops; on the session
  // list return `false` so the OS closes the app normally. T1332: only while
  // the 对话 pane is in front — a hidden chat stack must not swallow the back
  // key that belongs to the visible entertainment / creation detail page.
  useEffect(() => {
    if (!canGoBack || tab !== 'chat') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      goBack();
      return true;
    });
    return () => subscription.remove();
  }, [canGoBack, goBack, tab]);

  /**
   * One entry point for the chat header tabs, `/files` · `/terminal`, the
   * palette and the iPad rail. Files / media / terminal are tools of the
   * *current* session, so going back returns to that chat instead of dropping
   * the user on the session list. Opening one tool from another keeps the
   * original return target.
   */
  const openTool = useCallback((tool: ChatTool) => {
    // 文件 / 媒体 / 终端是对话栈里的工具：先把 tab 切回对话，否则会开在隐藏面板里。
    setTab('chat');
    setScreen((current) => {
      const backTo: ScreenBack =
        current.name === 'chat'
          ? { name: 'chat', sessionId: current.sessionId, readOnly: current.readOnly }
          : current.name === 'files' ||
              current.name === 'media' ||
              current.name === 'terminal'
            ? current.backTo
            : { name: 'sessions' };
      if (tool === 'files') return { name: 'files', backTo };
      if (tool === 'media') return { name: 'media', backTo };
      return { name: 'terminal', backTo };
    });
  }, []);

  /**
   * 分享预览：`POST /api/share` 成功后换上这一页（与 files / media / terminal
   * 同一栈），返回落到分享的那条会话。预览页读 store 里的原消息，所以会话 id
   * 随载荷带过去。
   */
  const openShare = useCallback((link: ShareLink, messageId: string) => {
    setTab('chat');
    setScreen((current) => {
      if (current.name !== 'chat') return current;
      return {
        name: 'share',
        backTo: {
          name: 'chat',
          sessionId: current.sessionId,
          readOnly: current.readOnly,
        },
        sessionId: current.sessionId,
        messageId,
        link,
      };
    });
  }, []);

  const newSession = useCallback(() => {
    setTab('chat');
    setNewSessionOpen(true);
  }, []);

  /**
   * T818: the sheet's 开始. The agent comes from the sheet's own pick (painted
   * from `selectedAgent`), the project from the sheet's local pick; the store
   * refuses a create without `sessions.create` before sending anything.
   */
  const createFromSheet = useCallback(
    async (agentId: string, projectId: string | null) => {
      setCreatingSession(true);
      const id = await createSession(agentId, projectId);
      setCreatingSession(false);
      if (!id) return;
      setNewSessionOpen(false);
      setTab('chat');
      setScreen({ name: 'chat', sessionId: id });
    },
    [createSession],
  );

  const runPaletteAction = useCallback(
    (id: PaletteActionId) => {
      switch (id) {
        case 'new':
          void newSession();
          break;
        case 'sessions':
          setTab('chat');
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
        // T1300: no `sessions.create` ⇒ the shortcut is a no-op (the entries are hidden).
        if (!canCreateSession) return;
        void newSession();
        return;
      }
      if (action === 'send' || action === 'stop') dispatchChatCommand(action);
    },
    [canCreateSession, newSession, paletteOpen],
  );

  const shortcuts = useHardwareShortcuts(onShortcut);

  const paletteActions = useMemo<PaletteAction[]>(() => {
    // T1000: pass the subscribed `lang` explicitly (`translate` instead of
    // module-global `t()`), so the dependency is both real and visible; the
    // memo must rebuild when the language flips.
    const tr = (key: string) => translate(MESSAGES, lang, key);
    return [
      // T1300: `sessions.create` deny hides the palette row entirely.
      ...(canCreateSession
        ? [
            {
              id: 'new' as const,
              label: tr('mobile.palette.action.new'),
              hint: shortcutLabel('newSession', shortcuts.platform),
            },
          ]
        : []),
      { id: 'sessions', label: tr('mobile.palette.action.sessions') },
      { id: 'files', label: tr('mobile.palette.action.files') },
      { id: 'terminal', label: tr('mobile.palette.action.terminal') },
      { id: 'model', label: tr('mobile.palette.action.model') },
      {
        id: 'theme',
        label: tr('mobile.palette.action.theme'),
        hint: tr('mobile.palette.action.themeHint'),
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
        label: tr('mobile.palette.action.stop'),
        hint: shortcutLabel('stop', shortcuts.platform),
      },
    ];
  }, [canCreateSession, shortcuts.platform, lang]);

  // T826 — resolve the landing once the guest's first page has landed.
  useEffect(() => {
    if (!landingPending) return;
    const plan = landingPlan({
      rows: Object.values(state.sessions),
      actorRole,
      effectiveSource: effective?.source ?? null,
      hydrated: sessionsHydrated,
    });
    // `wait`: the role or the first page is not known yet. Staying put is the
    // only honest answer — the alternative is an empty state that is a guess.
    if (plan.kind === 'wait') return;
    setLandingPending(false);
    if (plan.kind === 'open') setScreen({ name: 'chat', sessionId: plan.sessionId });
    else if (plan.kind === 'empty') {
      setGuestEmpty(true);
      setScreen({ name: 'sessions' });
    }
    // `host`: leave the session list exactly as it was.
  }, [landingPending, state.sessions, actorRole, effective, sessionsHydrated]);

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
  // T1377: a landscape NGE game goes fullscreen even on 700pt+ split layouts
  // (iPhone landscape hits layout.showSidebar); hide the sidebar so the game
  // fills the whole landscape width and restore it when the game closes.
  const showSidebar = layout.showSidebar && connected && !entertainmentFullscreen;
  // 顶栏 + 底栏是一件事（用户口径：详情页「都没有」），所以只算**一个**变量：
  // 三个列表页（会话列表 / 娱乐首页 / 创作首页）才有 app chrome，任何详情页
  // 整屏归它自己（iPad / 宽屏的详情页也一样；侧栏可以留，但两条栏收起）。
  // `paneDetail` 只取**当前** tab 自己的详情态，隐藏面板不参与。返回列表时
  // 自动恢复 —— 纯推导，没有手动开关标志。
  const paneDetail =
    tab === 'entertainment' ? entertainmentDetail : tab === 'creation' ? creationDetail : false;
  const chrome = connected && showsAppChrome(tab, screen.name, paneDetail);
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
  // T818: the model sheet is only meaningful for the built-in engine. For any
  // other agent / echo session it stays closed and, if somehow open, renders a
  // locked note instead of rows (belt and braces — the entry points already check).
  const modelLock = activeSession
    ? sessionModelControl(activeSession, { canSwitch: canSwitchModel })
    : null;
  const modelLockedReason =
    activeSession === undefined || modelLock === null || modelLock.mode === 'picker'
      ? null
      : t(modelLock.reasonKey ?? 'mobile.modelSheet.unavailable');
  // The new-session sheet's content: pinned rules live in `sessions/new-session.ts`.
  // Plain derivation (no `useMemo`): it sits after early returns, and the cost
  // is a handful of string joins.
  const newSessionSheetView = newSessionView({
    catalogue: agents,
    selectedAgent,
    capabilities,
    effective,
    transport,
    connected: canUseRest && phase === 'online',
    projects,
    selectedProjectId,
    model,
  });

  const renderPane = () => {
    if (screen.name === 'connect') {
      return (
        <ConnectScreen
          onConnected={() => {
            setGuestEmpty(false);
            setLandingPending(true);
            setScreen({ name: 'sessions' });
          }}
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
    if (screen.name === 'media') {
      const sessionId = screen.backTo.name === 'chat' ? screen.backTo.sessionId : '';
      return <MediaScreen sessionId={sessionId} onBack={() => setScreen(screen.backTo)} />;
    }
    if (screen.name === 'terminal') {
      return <TerminalScreen onBack={() => setScreen(screen.backTo)} />;
    }
    if (screen.name === 'share') {
      return (
        <SharePreviewScreen
          link={screen.link}
          sessionId={screen.sessionId}
          messageId={screen.messageId}
          onBack={() => setScreen(screen.backTo)}
        />
      );
    }
    if (screen.name === 'settings') {
      return (
        <SettingsScreen
          onBack={() => setScreen(settingsReturn)}
          address={headerLabel ?? ''}
          // 左栏「配对」：打开现有的地址簿 / 配对流程（不新写一套）。
          onOpenPairing={() => openDetails('addressbook')}
        />
      );
    }
    if (screen.name === 'chat') {
      return (
        <LocalFilePreviewProvider sessionId={screen.sessionId}>
          <ChatScreen
            sessionId={screen.sessionId}
            readOnly={screen.readOnly ?? null}
            onBack={() => setScreen({ name: 'sessions' })}
            onOpenSession={openSession}
            onOpenTool={openTool}
            onOpenShare={openShare}
            onOpenModel={openModelSheet}
            onOpenNewSession={canCreateSession ? newSession : undefined}
          />
        </LocalFilePreviewProvider>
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
        onNewSession={newSession}
        guestEmpty={guestEmpty}
      />
    );
  };

  return (
    <View style={[styles.root, entertainmentFullscreen ? styles.rootFullscreen : null]}>
      <StatusBar
        hidden={entertainmentFullscreen}
        style={resolved === 'dark' ? 'light' : 'dark'}
      />
      {/* 安全区：即使顶栏不渲染（详情页）这一层也保留，否则内容会顶到刘海；
          详情页自己不叠加 `insets.top`，所以不会出现双倍 padding。
          T1352：全屏视觉游戏时不加 `insets.top`（内容从 y=0 铺到刘海下）并
          把这层涂黑，否则浅色主题会在刘海/状态栏位置露出一条白带。 */}
      <View
        style={
          entertainmentFullscreen
            ? styles.topSafeAreaFullscreen
            : { paddingTop: insets.top }
        }
      >
        {!entertainmentFullscreen && config?.mode === 'demo' ? (
          <DemoBanner onExit={() => void disconnect()} />
        ) : null}
        {chrome ? (
          <ConnectionBar
            phase={phase}
            serverName={state.hello?.name ?? null}
            configLabel={headerLabel}
            transport={transport}
            machineName={currentPairing?.machine ?? null}
            onPressAddressBook={() => openDetails('addressbook')}
            onPressMenu={() => openDetails(null)}
            onPressSettings={openSettings}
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
            onNewSession={newSession}
          />
        ) : null}
        <View style={styles.main}>
          {/*
            §T659 三 tab 的前景层。三个面板**都**渲染、都常驻：非当前 tab 只
            丢掉布局（`display: none`），不卸载。所以从娱乐切回对话，`renderPane()`
            还是同一棵子树 —— 会话列表的行、选中项、滚动位置都不会被重置
            （用户在 0.5 定的口径：切换 tab 不能丢状态）。
          */}
          <View
            testID="tab-pane-chat"
            style={[styles.tabPane, { display: paneDisplay(tab === 'chat') }]}
          >
            {canGoBack ? (
              <SwipeBack onBack={goBack} enabled={swipeBackEnabled}>
                {renderPane()}
              </SwipeBack>
            ) : (
              renderPane()
            )}
          </View>
          <View
            testID="tab-pane-entertainment"
            style={[styles.tabPane, { display: paneDisplay(tab === 'entertainment') }]}
          >
            <EntertainmentScreen
              active={tab === 'entertainment' && connected}
              onDetailChange={setEntertainmentDetail}
              onFullscreenChange={setEntertainmentFullscreen}
            />
          </View>
          <View
            testID="tab-pane-creation"
            style={[styles.tabPane, { display: paneDisplay(tab === 'creation') }]}
          >
            <CreationScreen
              active={tab === 'creation' && connected}
              onDetailChange={setCreationDetail}
            />
          </View>
        </View>
      </View>

      {/* 底栏与顶栏同一个 `chrome` 门控：三个列表页才有，详情页整屏留给页面自己。 */}
      {chrome ? <BottomTabs active={tab} onChange={setTab} /> : null}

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
        onClearRevoked={clearRevokedHistory}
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
        lockedReason={modelLockedReason}
        onReload={() => void loadProviders()}
        onManageProviders={openProviderSettings}
        onSelect={(ref) => selectModel(ref, activeSessionId)}
      />

      <NewSessionSheet
        visible={newSessionOpen}
        onClose={() => setNewSessionOpen(false)}
        view={newSessionSheetView}
        creating={creatingSession}
        onSelectAgent={selectAgent}
        onOpenModel={() => {
          // One native modal at a time: close this sheet before the picker.
          setNewSessionOpen(false);
          openModelSheet();
        }}
        onCreate={(projectId) => {
          void createFromSheet(newSessionSheetView.selectedAgent, projectId);
        }}
      />

      <ProviderSettingsSheet
        visible={providerSettings}
        onClose={() => setProviderSettings(false)}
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
  /**
   * Encrypted-store self-check (T649) — compiled in only when
   * `EXPO_PUBLIC_NINI_LOCAL_SELFCHECK` was set at bundle time, so a normal build
   * never runs it. It needs no server: it opens a diagnostic database, proves
   * `cipher_version`, and tries a wrong key.
   */
  useEffect(() => {
    const mode = selfCheckMode();
    if (!mode) return;
    void runLocalSelfCheck(mode);
  }, []);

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
  // T1352: edge-to-edge visual game — root + notch strip stay black in both
  // themes, so a light theme never shows a white band above the game.
  rootFullscreen: {
    backgroundColor: '#000000',
  },
  topSafeAreaFullscreen: {
    paddingTop: 0,
    backgroundColor: '#000000',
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
  // 一个 tab 的前景层：跟 `main` 一样吃满剩余空间；隐藏时靠 `display: none`
  // 掉出布局（子树的 state 与滚动位置都保留）。
  tabPane: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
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
