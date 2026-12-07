import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  Animated,
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  Vibration,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AttachmentChips } from '../components/AttachmentChips';
import { BackgroundRow } from '../components/BackgroundRow';
import { CheckpointBar } from '../components/CheckpointBar';
import { CheckpointMarker } from '../components/CheckpointMarker';
import { ComposerMenu, type ComposerRow } from '../components/ComposerMenu';
import { ErrorBanner } from '../components/ErrorBanner';
import { ErrorRow } from '../components/ErrorRow';
import { MessageBubble } from '../components/MessageBubble';
import { PermissionBar } from '../components/PermissionBar';
import { QueueBar } from '../components/QueueBar';
import { ReasoningPane } from '../components/ReasoningPane';
import { ReasoningSheet } from '../components/ReasoningSheet';
import { RunningMark } from '../components/RunningMark';
import { SubagentRow } from '../components/SubagentRow';
import { SteerChipRow } from '../components/SteerChip';
import { ToolRunRow, type RunPartEntry } from '../components/ToolRunRow';
import {
  composerAction,
  deliveryForAction,
  sendActionLabelKey,
  stopAction,
  type ComposerAction,
  type DeliveryMode,
} from '../composer/delivery';
import { composerLayout, chromeMaxHeight, menuWidth } from '../composer/menu-layout';
import {
  composerHintKey,
  composerLabelKey,
  composerVisual,
  REDUCED_MOTION_RAIL_OPACITY,
} from '../composer/state';
import {
  COMPOSER_LABEL_HEIGHT,
  COMPOSER_PAD_LEFT,
  COMPOSER_PAD_RIGHT,
  COMPOSER_PRIORITY_WIDTH,
  COMPOSER_PROMPT_WIDTH,
  COMPOSER_RAIL_INSET_Y,
  COMPOSER_RAIL_WIDTH,
  COMPOSER_ROW_GAP,
  COMPOSER_SEND_SIZE,
  composerRowLayout,
} from '../composer/row-layout';
import {
  COMPOSER_ATTACH_HEIGHT,
  COMPOSER_ATTACH_HIT_SLOP,
  COMPOSER_CARD_BORDER,
  COMPOSER_CARD_PAD_V,
  COMPOSER_CARD_RADIUS,
  COMPOSER_INPUT_LINE_HEIGHT,
  COMPOSER_INPUT_MAX_HEIGHT,
  COMPOSER_INPUT_PAD_V,
  COMPOSER_LABEL_SIZE,
  COMPOSER_SEND_HIT_SLOP,
  composerFrame,
} from '../composer/card-layout';
import {
  applyCompletion,
  fileInsertion,
  filterCommands,
  findTrigger,
  type Trigger,
} from '../composer/trigger';
import { t } from '../i18n';
import {
  agentById,
  agentLabel,
  agentState,
  agentStateKey,
  agentTooltip,
  isMultiAgent,
  sessionAgentId,
} from '../agents/agents';
import { useKeyboardInset } from '../keyboard/useKeyboardInset';
import { useLang } from '../lang/useLang';
import { setToastSink } from '../lib/toast';
import { queueLayout } from '../queue/layout';
import { registerChatCommandHandler } from '../shortcuts/chat-commands';
import { useStore } from '../store/StoreProvider';
import type { MessageView } from '../store/reducer';
import {
  chipForMessage,
  chipsForParent,
  hasPendingChip,
  isSteerRow,
  type SteerChip,
} from '../store/steers';
import {
  checkpointExhaustedFor,
  checkpointsFor,
  getSession,
  jobsFor,
  messagesFor,
  permissionsFor,
  sessionStatusLabel,
} from '../store/selectors';
import { checkpointContinuePrompt } from '../store/checkpoints';
import { subagentSummaryOf } from '../sessions/subagents';
import { sessionProjectLabel } from '../sessions/projects';
import { group, reverseBlocks, type TranscriptBlock } from '../transcript/blocks';
import { toTranscriptMessage } from '../transcript/entries';
import {
  FOLLOW_THRESHOLD,
  createFollowScheduler,
  shouldFollow,
} from '../transcript/view-stability';
import { currentReasoning, paneHeight, reasoningStepMap } from '../transcript/reasoning-pane';
import { shortModelLabel } from '../layout/details';
import { chatToolTabs, type ChatTool } from '../layout/chat-tools';
import { radius, spacing, mono, useTheme, useThemedStyles, type Palette } from '../theme';
import { useImageAttachments } from '../uploads/useImageAttachments';
import { imageConnectionFrom } from '../uploads/render';

export interface ChatScreenProps {
  sessionId: string;
  onBack(): void;
  /**
   * Contract §33: a sub-session opened from the fold. Read-only: no composer,
   * no start/stop, no approvals — only the transcript and a breadcrumb back.
   */
  readOnly?: { parentTitle: string; label: string } | null;
  /** `/sessions`, `/files`, `/model`, `/new` need the shell's navigation. */
  onOpenSession?(sessionId: string): void;
  /**
   * Files / terminal are **this session's** tools. One callback for both keeps
   * the header buttons and `/files` · `/terminal` on the same route.
   */
  onOpenTool?(tool: ChatTool): void;
  onOpenModel?(): void;
}

/** Ink for a filled send/stop square: white clears both indigo and error. */
const SEND_INK = '#FFFFFF';

/** How far the copy toast lifts when the §28 queue toast already owns the slot. */
const COPY_TOAST_LIFT = 44;

interface FileHit {
  path: string;
  kind: 'file' | 'dir';
}

/** Same glyph vocabulary as the web console. */
function fileGlyph(hit: FileHit): string {
  if (hit.kind === 'dir') return '▤';
  const name = hit.path.split('/').pop() ?? hit.path;
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() : '';
  if (
    ['ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'rb', 'c', 'cpp', 'sh'].includes(ext ?? '')
  )
    return '‹›';
  if (['md', 'mdx', 'txt'].includes(ext ?? '')) return '¶';
  if (ext === 'json' || ext === 'yaml' || ext === 'yml' || ext === 'toml') return '{}';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'].includes(ext ?? '')) return '▧';
  return '·';
}

export function ChatScreen({
  sessionId,
  onBack,
  readOnly = null,
  onOpenSession,
  onOpenTool,
  onOpenModel,
}: ChatScreenProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  // Subscribe + pass as `extraData`: the transcript is virtualised, so a
  // language switch must invalidate the recycled rows and the composer menu.
  const lang = useLang();
  const {
    state,
    phase,
    epoch,
    canUseRest,
    transport,
    openSession,
    loadOlder,
    permissionFlash,
    sendPrompt,
    abort,
    promoteQueued,
    removeQueued,
    withdrawSteer,
    switchQueuedSteer,
    resolvePermission,
    clearError,
    clearNotice,
    createSession,
    api,
    config,
    canSteer,
    capabilities,
    agents: agentCatalogue,
    projects,
    selectedProjectId,
  } = useStore();
  const session = getSession(state, sessionId);
  // Design: `项目名 · 相对路径` under the title; `null` on a daemon without
  // projects (or a row whose project is unknown) keeps exactly today's header.
  const projectLine = sessionProjectLabel({ session, projects, selectedProjectId });
  const messages = useMemo(() => messagesFor(state, sessionId), [state, sessionId]);
  /**
   * Design §6.3 (second pass): reasoning never enters the transcript's layout.
   * The list paints one constant-height marker per part (`PartRow`); the live
   * text of the current step streams in a fixed pane above the composer, and a
   * tap on a marker opens the full text in one screen-level sheet.
   */
  const turnMessages = useMemo(
    () => messages.filter((message) => !isSteerRow(message)),
    [messages],
  );
  const reasoningSteps = useMemo(() => reasoningStepMap(turnMessages), [turnMessages]);
  const liveReasoning = useMemo(() => currentReasoning(turnMessages), [turnMessages]);
  const [reasoningSheet, setReasoningSheet] = useState<{ text: string; step: number } | null>(null);
  const openReasoning = useCallback((text: string, step: number) => {
    setReasoningSheet({ text, step });
  }, []);
  // ADR-0007: delivery chips of this session. Without `prompt.steer` there are
  // none to paint (the service never writes `steer_of`), so the list and the
  // composer stay exactly as they are today.
  const steers = useMemo(
    () => (canSteer ? (state.steers[sessionId] ?? []) : []),
    [canSteer, state.steers, sessionId],
  );
  // `pending` chips tick their own seconds — from `acceptedAt`, never a timeout.
  const [steerNow, setSteerNow] = useState(() => Date.now());
  const steerTicking = hasPendingChip(steers);
  useEffect(() => {
    if (!steerTicking) return;
    setSteerNow(Date.now());
    const timer = setInterval(() => setSteerNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [steerTicking]);
  /** Seconds resolution of the pending tick; a virtualised row repaint hook. */
  const steerTick = steerTicking ? Math.floor(steerNow / 1000) : 0;
  /** Virtualised rows take `extraData`: a chip transition must repaint them. */
  const steerSignature = useMemo(
    () =>
      steers
        .map((chip) => `${chip.messageId}:${chip.state}:${chip.step ?? ''}:${chip.position ?? ''}`)
        .join(';'),
    [steers],
  );
  /**
   * 统一对话流（design `20261207-nini-transcript-alignment.md`）：消息先折成**块**，
   * 列表再拿块 —— 一串「只有工具/推理、没有正文」的 assistant 消息只占**一行**
   * `run`，而不是每条一个气泡、每个 part 一张卡。
   *
   * ADR-0007: a steer row (`data.steer_of`) is *not* a turn — its chip under the
   * opening message is the only representation, so the row never reaches `group()`.
   */
  const history = state.history[sessionId];
  // Design §7: the session's background shell jobs. Pulled by the store (open /
  // switch, `turn.finished`, foreground resume) and empty on a daemon without
  // `shell.background` — the capability gate lives in the puller, once.
  const jobs = useMemo(() => jobsFor(state, sessionId), [state, sessionId]);
  const blocks = useMemo(
    () =>
      group(
        messages
          .filter((message) => !isSteerRow(message))
          .map((message) => toTranscriptMessage(message)),
        {
          // §8-5 markers are not emitted on Web yet either; the model accepts
          // them, the merged reference (and this port) leave them out.
          events: [],
          // §33: the parent aggregate the session row already carries.
          subagents: subagentSummaryOf(session),
          // §7 / §25: the tail `background` row (second tail block, after
          // `subagent`). Empty ⇒ no row at all.
          jobs,
          // No phone switch for system events; Web's default is off (§2.4).
          showSystem: false,
          // §2.4: the pure function cannot see the page boundary — the caller
          // owns it (`has_more` from the history pager).
          hasOlder: history?.hasMore === true,
        },
      ),
    [history, jobs, messages, session],
  );
  /**
   * The list is inverted: index 0 renders at the bottom, so `data[0]` is the
   * newest block and the FlatList opens *on* the latest turn (offset 0) with no
   * `scrollToEnd` guesswork. `onEndReached` then means "scrolled to the top".
   * `reverseBlocks` returns a copy — the memoised block keys stay untouched.
   */
  const newestFirst = useMemo(() => reverseBlocks(blocks), [blocks]);
  /** `id → message` for the rows that own a bubble (message/system blocks). */
  const messageById = useMemo(() => {
    const map = new Map<string, MessageView>();
    for (const message of messages) map.set(message.id, message);
    return map;
  }, [messages]);
  /**
   * `partId → part + its message stamp`: an expanded run row renders the same
   * `ToolCard`s prose does, each keeping its own wall clock (§3.3).
   */
  const runParts = useMemo(() => {
    const map = new Map<string, RunPartEntry>();
    for (const message of messages) {
      const streaming = message.status === 'streaming';
      for (const part of message.parts)
        map.set(part.id, { part, time: message.created_at, streaming });
    }
    return map;
  }, [messages]);
  const permissions = useMemo(() => permissionsFor(state, sessionId), [state, sessionId]);
  // §28: the waiting prompts for this session, painted above the composer.
  const queued = useMemo(() => state.queues[sessionId] ?? [], [state.queues, sessionId]);
  // §34: `message id → ×N`, so the marker is a map lookup inside the virtualised
  // row instead of a scan of the checkpoint list on every paint.
  const checkpointCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const record of checkpointsFor(state, sessionId)) {
      const current = counts.get(record.message_id) ?? 0;
      if (record.attempt > current) counts.set(record.message_id, record.attempt);
    }
    return counts;
  }, [state, sessionId]);
  const checkpointStopped = checkpointExhaustedFor(state, sessionId);
  /**
   * A `turn.checkpoint` touches no message, so the transcript's `data` is
   * unchanged; without this signature in `extraData` the virtualised rows would
   * keep their cached render and the marker would only appear on the next text
   * delta (or never, for a turn that already finished).
   */
  const checkpointSignature = useMemo(() => {
    let signature = '';
    for (const [messageId, count] of checkpointCounts) signature += `${messageId}:${count};`;
    return `${signature}|${checkpointStopped?.checkpoints ?? 0}`;
  }, [checkpointCounts, checkpointStopped]);
  const listRef = useRef<FlatList<TranscriptBlock>>(null);
  const atBottomRef = useRef(true);
  const buttonShownRef = useRef(false);
  const jumpOpacity = useRef(new Animated.Value(0)).current;
  const [text, setText] = useState('');
  const [jumpVisible, setJumpVisibleState] = useState(false);
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const { width: windowWidth } = useWindowDimensions();
  // One-row geometry for the current window: the 390pt phone drops the hint
  // to a bare `⏎`; 430pt and iPad keep `⏎ 发送` (`docs/brand/COMPOSER.md`).
  const rowLayout =
    composerRowLayout(
      windowWidth,
    ); /** OS "reduce motion": skip the 120ms rail grow and freeze the pulse at 70%. */
  const [reduceMotion, setReduceMotion] = useState(false);
  const railScale = useRef(new Animated.Value(0)).current;
  const railOpacity = useRef(new Animated.Value(1)).current;
  const insets = useSafeAreaInsets();
  // -- measured bands for the keyboard-avoiding stack ---------------------
  // The sheet height is derived from what is actually left over, so these are
  // measured (`onLayout`) rather than assumed: the pane can shrink (rotation,
  // iPad Split View), the header grows when a banner appears, and the composer
  // grows with a multiline draft.
  const [pane, setPane] = useState({ width: 0, height: 0 });
  const [topHeight, setTopHeight] = useState(0);
  const [bottomHeight, setBottomHeight] = useState(0);
  const [composerHeight, setComposerHeight] = useState(0);
  const [relayExpanded, setRelayExpanded] = useState(false);
  // -- composer completion (`/` commands, `@` files) -----------------------
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [hits, setHits] = useState<FileHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [composerNotice, setComposerNotice] = useState<string | null>(null);
  const caretRef = useRef(0);
  // docs/UPLOADS.md: direct uploads (4 × 10 MiB) or relay base64 (2 × 1.5 MiB).
  const uploadMode = transport === 'relay' ? 'relay' : 'direct';
  const imageConnection = imageConnectionFrom(config);
  const uploads = useImageAttachments({
    transport: uploadMode,
    connection: imageConnection && imageConnection.mode === 'direct' ? imageConnection : null,
    // Demo mode never uploads; the tap explains why instead of faking a chip.
    unavailable: config?.mode === 'demo',
    onNotice: (message) => setComposerNotice(message),
  });
  /**
   * Mirrors `text` synchronously. `onSelectionChange` fires right after
   * `onChangeText`, before React commits, so reading the `text` closure there
   * would re-evaluate the trigger against the *previous* draft and close the
   * menu the moment the caret moves.
   */
  const textRef = useRef('');
  /**
   * Set when the user taps outside the sheet. Blurring the input fires
   * `onSelectionChange` again, which would otherwise re-open the sheet the user
   * just dismissed; typing or focusing the input clears the flag.
   */
  const menuDismissed = useRef(false);
  const searchSeq = useRef(0);

  const syncTrigger = useCallback((value: string, caret: number) => {
    setTrigger(menuDismissed.current ? null : findTrigger(value, caret));
  }, []);

  const changeText = useCallback(
    (value: string) => {
      menuDismissed.current = false;
      textRef.current = value;
      caretRef.current = value.length;
      setText(value);
      setComposerNotice(null);
      syncTrigger(value, value.length);
    },
    [syncTrigger],
  );

  // v1.1 §11: cold start loads the snapshot (messages already carry parts),
  // and `epoch` bumps after a resync.required so we rebuild the same way.
  // v1.2 §15: in relay mode the snapshot is an RPC, so wait for the channel.
  useEffect(() => {
    if (phase !== 'online') return;
    void openSession(sessionId);
  }, [sessionId, epoch, phase, openSession]);

  // Switching sessions (iPad pane, palette, or the open session being deleted
  // and the shell moving to the next one) must not carry the previous draft,
  // completion menu or composer notice into a different conversation.
  useEffect(() => {
    textRef.current = '';
    caretRef.current = 0;
    setText('');
    setTrigger(null);
    setHits([]);
    setSearching(false);
    setSearchFailed(false);
    setComposerNotice(null);
    uploads.clear();
    // `uploads` is intentionally out of the deps: `clear` is stable and the
    // hook owns the state (adding it would re-run on every pick).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  /** Inverted list ⇒ offset 0 is the newest message. */
  const scrollToLatest = useCallback((animated: boolean) => {
    listRef.current?.scrollToOffset({ offset: 0, animated });
  }, []);

  // Background = no animation frames. Stop the jump-button timing when the app
  // leaves `online` (AppState pause); local state is kept for the return.
  useEffect(() => {
    if (phase !== 'online') jumpOpacity.stopAnimation();
  }, [phase, jumpOpacity]);

  const setJumpVisible = useCallback(
    (visible: boolean) => {
      if (buttonShownRef.current === visible) return;
      buttonShownRef.current = visible;
      setJumpVisibleState(visible);
      Animated.timing(jumpOpacity, {
        toValue: visible ? 1 : 0,
        duration: 160,
        useNativeDriver: true,
      }).start();
    },
    [jumpOpacity],
  );

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offset = event.nativeEvent.contentOffset.y;
      // Inverted: 0 = at the newest message. Anything further up freezes the
      // viewport — content growth must not pull the reader back down.
      atBottomRef.current = shouldFollow(offset, FOLLOW_THRESHOLD);
      setJumpVisible(offset > 320);
    },
    [setJumpVisible],
  );

  /**
   * Coalesced tail follow: `onContentSizeChange` fires on every streamed delta,
   * and one native scroll per delta is the jitter this change removes. Only the
   * first growth inside the window scrolls; the native
   * `maintainVisibleContentPosition` keeps the offset pinned the rest of the
   * time. A user who scrolled up is never moved (`atBottomRef` stays false).
   */
  const followScheduler = useMemo(
    () => createFollowScheduler(() => scrollToLatest(false)),
    [scrollToLatest],
  );

  const onContentSizeChange = useCallback(() => {
    // A new message while the user is at the tail keeps the view on the tail.
    if (!atBottomRef.current) return;
    followScheduler.notify();
  }, [followScheduler]);

  const onEndReached = useCallback(() => {
    // Inverted list: the "end" is the visual top — fetch the previous page.
    void loadOlder(sessionId);
  }, [loadOlder, sessionId]);

  const running = session?.status === 'running';
  // One of two values (0 / 104): the pane's height never tracks a token — see
  // `transcript/reasoning-pane.ts`. Used here only to reserve space in the
  // keyboard budgets below.
  const reasoningPaneHeight = paneHeight(running, (liveReasoning?.text ?? '').trim().length > 0);
  const ready = canUseRest && phase === 'online';
  const hasDraft = text.trim().length > 0;
  const canSend = ready && hasDraft && !uploads.busy;
  const canPick = ready && !uploads.busy && uploads.count < uploads.maxImages;

  /**
   * Send the draft. `priority` puts it at the head of the FIFO (§28); `delivery`
   * is ADR-0007 §36 (`steer` / `queue` / `break`) and is only ever set when the
   * daemon advertises `prompt.steer` — without it the body has no `delivery`
   * key and this is the pre-§36 call, byte for byte.
   */
  const send = useCallback(
    async (options: { priority?: boolean; delivery?: DeliveryMode } = {}) => {
      const value = text.trim();
      if (sending) return false;
      // An upload in flight must finish before the prompt goes out: sending a
      // half-prepared attachment set would silently lose the user's pick.
      if (uploads.busy) {
        setComposerNotice(t('mobile.upload.waiting'));
        return false;
      }
      const attachments = uploads.ready;
      if (!value && attachments.length === 0) {
        // Nothing to send: empty text with no image is a no-op, not a request.
        setComposerNotice('');
        return false;
      }
      setSending(true);
      const ok = await sendPrompt(sessionId, value, {
        priority: options.priority === true,
        delivery: options.delivery,
        attachments,
      });
      setSending(false);
      // `ok` covers "ran now", "accepted with 202", "steered" and "broke": the
      // draft is only cleared when the service took it (429/409 keep it).
      if (ok) {
        textRef.current = '';
        setText('');
        setTrigger(null);
        setHits([]);
        // Failed chips stay so the user can retry them; sent ones are gone.
        uploads.clearReady();
      }
      return ok;
    },
    [sending, sendPrompt, sessionId, text, uploads],
  );

  /**
   * Stop. ADR-0007 §8: with `prompt.steer` and a draft, the takeover message
   * *breaks* the turn (`delivery:"break"`); with nothing typed it stays today's
   * abort (a break must carry the message that takes over — TUI's Esc does the
   * same). Without the capability it is always the abort.
   */
  const stop = useCallback(async () => {
    if (session?.status !== 'running') return;
    if (stopAction({ capable: canSteer, hasDraft: text.trim().length > 0 }) === 'break') {
      await send({ delivery: 'break' });
      return;
    }
    setAborting(true);
    await abort(sessionId);
    setAborting(false);
  }, [abort, canSteer, send, session?.status, sessionId, text]);

  /** One press of the send slot → the ADR-0007 action for the current state. */
  const runAction = useCallback(
    (action: ComposerAction) => {
      if (action === 'abort') {
        void stop();
        return;
      }
      void send({
        priority: action === 'priority',
        delivery: deliveryForAction(action),
      });
    },
    [send, stop],
  );

  /**
   * Long-press feedback: the queue path has no chip of its own, so the phone
   * buzzes and (after the 202) the queue strip paints the row immediately. iOS
   * has no public haptic engine without a native dep, so `Vibration` is the
   * only tool here; a failure is ignored.
   */
  const longPressBuzz = useCallback(() => {
    try {
      Vibration.vibrate(Platform.OS === 'android' ? 12 : 1);
    } catch {
      // Haptics are best-effort.
    }
  }, []);

  /** Withdraw a chip: the text goes back into the composer (§8, local-only). */
  const withdrawChip = useCallback(
    async (chip: SteerChip) => {
      const text = await withdrawSteer(sessionId, chip.messageId);
      if (!text) return;
      textRef.current = text;
      caretRef.current = text.length;
      setText(text);
      setTrigger(findTrigger(text, text.length));
    },
    [sessionId, withdrawSteer],
  );

  /** 改投: a queued steer is pulled out of the FIFO and steers the turn now. */
  const switchChipToSteer = useCallback(
    async (chip: SteerChip) => {
      const failed = await switchQueuedSteer(sessionId, chip.messageId);
      if (!failed) return;
      textRef.current = failed;
      caretRef.current = failed.length;
      setText(failed);
      setComposerNotice(t('mobile.steer.switchFailed'));
    },
    [sessionId, switchQueuedSteer],
  );

  /** Long-press a chip: only the actions its state allows (§8). */
  const openChipMenu = useCallback(
    (chip: SteerChip) => {
      const buttons: Array<{
        text: string;
        style?: 'cancel' | 'destructive' | 'default';
        onPress?: () => void;
      }> = [];
      if (chip.state === 'pending' || chip.state === 'inflight') {
        buttons.push({
          text: t('mobile.steer.menu.withdraw'),
          onPress: () => void withdrawChip(chip),
        });
      } else if (chip.state === 'queued') {
        buttons.push({
          text: t('mobile.steer.menu.withdraw'),
          onPress: () => void withdrawChip(chip),
        });
        buttons.push({
          text: t('mobile.steer.menu.switch'),
          onPress: () => void switchChipToSteer(chip),
        });
      }
      if (buttons.length === 0) return;
      buttons.push({ text: t('action.cancel'), style: 'cancel' });
      Alert.alert(t('mobile.steer.menu.title'), chip.text || undefined, buttons);
    },
    [switchChipToSteer, withdrawChip],
  );

  /**
   * Contract §34: the turn paused at the continuation cap and the service is
   * waiting for a human. This sends `继续` as an ordinary prompt — never
   * automatically, and never in the background.
   */
  const continueStoppedTurn = useCallback(async () => {
    if (sending || !checkpointStopped) return;
    setSending(true);
    await sendPrompt(sessionId, checkpointContinuePrompt());
    setSending(false);
  }, [checkpointStopped, sending, sendPrompt, sessionId]);

  /** `409 session_busy` → 中止（abort）then resend the refused draft. */
  const abortAndResend = useCallback(async () => {
    clearError();
    await abort(sessionId);
    if (text.trim()) await send();
  }, [abort, clearError, send, sessionId, text]);

  // One weight ladder for every client (`docs/brand/COMPOSER.md` §States).
  const composerInput = {
    offline: !ready,
    running,
    hasText: hasDraft,
    focused: inputFocused,
    sendable: canSend,
    // ADR-0007 §8: with the capability a running turn's slot steers (↵) and
    // only an empty draft keeps the ■. Absent = today's ladder, byte for byte.
    steer: canSteer,
  };
  const visual = composerVisual(composerInput);
  const composerLabel = composerLabelKey(composerInput);
  const composerHint = composerHintKey(composerInput, rowLayout.compactHint);

  // Reduce-motion is an OS setting, read once and followed live.
  useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((value) => {
        if (alive) setReduceMotion(value);
      })
      .catch(() => undefined);
    const subscription = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      (value: boolean) => setReduceMotion(value),
    );
    return () => {
      alive = false;
      subscription.remove();
    };
  }, []);

  // Rail `scaleY` 0 → 1 in 120ms on focus; reduced motion snaps instead.
  const railOn = visual.railVisible;
  useEffect(() => {
    const target = railOn ? 1 : 0;
    if (reduceMotion) {
      railScale.setValue(target);
      return;
    }
    Animated.timing(railScale, {
      toValue: target,
      duration: 120,
      useNativeDriver: true,
    }).start();
  }, [railOn, reduceMotion, railScale]);

  // Running: slow 1.2s pulse on the rail only. Reduced motion freezes at 70%.
  const railPulse = visual.railPulse;
  useEffect(() => {
    railOpacity.stopAnimation();
    if (!railPulse) {
      railOpacity.setValue(1);
      return;
    }
    if (reduceMotion) {
      railOpacity.setValue(REDUCED_MOTION_RAIL_OPACITY);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(railOpacity, {
          toValue: 0.45,
          duration: 600,
          useNativeDriver: true,
        }),
        Animated.timing(railOpacity, {
          toValue: 1,
          duration: 600,
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [railPulse, reduceMotion, railOpacity]);

  // The shell's command palette / hardware shortcuts reach this composer
  // through the bus instead of lifting draft text into App state.
  useEffect(
    () =>
      registerChatCommandHandler((command) => {
        // A read-only child view must not be able to send or stop anything.
        if (readOnly) return;
        // The keyboard shortcut runs the same ADR-0007 action as the slot.
        if (command === 'send') {
          runAction(composerAction({ capable: canSteer, running, hasDraft, longPress: false }));
        } else void stop();
      }),
    [canSteer, hasDraft, readOnly, runAction, running, stop],
  );

  // ---------------------------------------------------- completion behaviour
  // 150 ms debounce, same as the web console; a newer keystroke invalidates the
  // older answer through `searchSeq` so a slow response cannot overwrite it.
  useEffect(() => {
    if (trigger?.kind !== 'at' || !api) return;
    const query = trigger.query.trim();
    if (!query) {
      setHits([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    setSearchFailed(false);
    const seq = (searchSeq.current += 1);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const body = await api.transport.request<{ items: FileHit[] }>(
            'GET',
            `/api/files/search?q=${encodeURIComponent(query)}&limit=20`,
            undefined,
            { cache: false },
          );
          if (seq !== searchSeq.current) return;
          setHits(Array.isArray(body?.items) ? body.items.slice(0, 20) : []);
        } catch {
          if (seq === searchSeq.current) {
            setHits([]);
            setSearchFailed(true);
          }
        } finally {
          if (seq === searchSeq.current) setSearching(false);
        }
      })();
    }, 150);
    return () => clearTimeout(timer);
  }, [trigger, api]);

  const menuRows = useMemo<ComposerRow[]>(() => {
    if (!trigger) return [];
    if (trigger.kind === 'slash') {
      const commands = filterCommands(trigger.query);
      if (commands.length === 0) {
        // One grey line inside the same panel — no separate "unknown command"
        // banner, no empty 210pt block.
        return [{ key: 'hint:none', kind: 'hint', label: t('mobile.composer.menu.noCommands') }];
      }
      return commands.map((command) => ({
        key: `cmd:${command.id}`,
        kind: 'command' as const,
        label: command.insert,
        detail: t(command.descriptionKey),
        commandId: command.id,
      }));
    }
    if (trigger.query.trim().length === 0) {
      return [{ key: 'hint:type', kind: 'hint', label: t('mobile.composer.menu.filesHint') }];
    }
    if (searching) {
      return [{ key: 'hint:loading', kind: 'hint', label: t('mobile.composer.menu.searching') }];
    }
    if (searchFailed) {
      return [{ key: 'hint:error', kind: 'hint', label: t('mobile.composer.menu.searchFailed') }];
    }
    if (hits.length === 0) {
      return [{ key: 'hint:none', kind: 'hint', label: t('mobile.composer.menu.noFiles') }];
    }
    return hits.map((hit) => ({
      key: `file:${hit.path}`,
      kind: 'file' as const,
      label: hit.path,
      icon: fileGlyph(hit),
      detail: hit.kind === 'dir' ? t('mobile.composer.menu.dirTag') : undefined,
      path: hit.path,
      pathKind: hit.kind,
    }));
    // Copy inside (`t()`), so the rows rebuild when the language flips.
  }, [trigger, hits, searching, searchFailed, lang]);

  const menuOpen = trigger !== null && menuRows.length > 0;

  /** A tap outside the sheet (the transcript) closes it but keeps the keyboard. */
  const dismissMenu = useCallback(() => {
    menuDismissed.current = true;
    setTrigger(null);
  }, []);

  const insertFile = useCallback(
    (path: string, kind: 'file' | 'dir') => {
      const caret = caretRef.current;
      const live = findTrigger(text, caret) ?? trigger;
      if (!live) return;
      const insertion = fileInsertion(path, kind, live.start === 0);
      const next = applyCompletion(text, caret, live, insertion);
      textRef.current = next.text;
      setText(next.text);
      caretRef.current = next.caret;
      // A file closes the sheet; a directory keeps it open on `@dir/`.
      setTrigger(kind === 'dir' ? findTrigger(next.text, next.caret) : null);
      setHits([]);
    },
    [text, trigger],
  );

  const runCommand = useCallback(
    async (id: string) => {
      setTrigger(null);
      textRef.current = '';
      setText('');
      setComposerNotice(null);
      switch (id) {
        case 'new': {
          const created = await createSession();
          if (created) onOpenSession?.(created);
          break;
        }
        case 'sessions':
          onBack();
          break;
        case 'model':
          onOpenModel?.();
          break;
        case 'files':
          onOpenTool?.('files');
          break;
        case 'terminal':
          onOpenTool?.('terminal');
          break;
        case 'clear':
          break;
        case 'help':
          setComposerNotice(t('mobile.composer.help.body'));
          break;
        default:
          setComposerNotice(t('mobile.composer.notice'));
      }
    },
    [createSession, onBack, onOpenModel, onOpenSession, onOpenTool],
  );

  const pickRow = useCallback(
    (row: ComposerRow) => {
      if (row.kind === 'file' && row.path) {
        insertFile(row.path, row.pathKind ?? 'file');
        return;
      }
      if (row.kind === 'command' && row.commandId) {
        void runCommand(row.commandId);
      }
    },
    [insertFile, runCommand],
  );

  // Bottom padding = real keyboard overlap (0 when hidden / floating), so the
  // list shrinks from the bottom and the inverted FlatList stays at offset 0
  // with the newest message directly above the composer.
  const keyboard = useKeyboardInset();
  const keyboardVisible = keyboard.inset > 0;

  // Outer geometry of the card (`docs/brand/COMPOSER.md`): 16/12pt side margins,
  // `max(12|16, safeBottom + 8)` at the bottom, 720pt cap centred on a tablet.
  // Recomputed from the *pane* width, so rotation, Split View and the sidebar
  // collapsing all land on fresh numbers (nothing is cached across layouts).
  // Keyboard-up uses the plain 12/16pt floor: the pane is already lifted by
  // `keyboard.inset`, so the two must not stack into a dead gap.
  const frame = composerFrame({
    paneWidth: pane.width > 0 ? pane.width : windowWidth,
    windowWidth,
    safeAreaBottom: insets.bottom,
    keyboardVisible,
  });

  // Keyboard avoidance for the *whole* bottom stack: the sheet takes whatever
  // the composer does not need (never a hard-coded 264), so the input and Send
  // stay above the keyboard even at 380pt (Chinese 9-key) on a 667pt phone.
  const stack = useMemo(
    () =>
      composerLayout({
        paneHeight: pane.height,
        keyboardInset: keyboard.inset,
        topHeight,
        bottomHeight,
        // The reasoning pane is fixed chrome above this band: the `/` sheet's
        // budget must not pretend that space is free.
        safeArea: reasoningPaneHeight,
        rows: menuOpen ? menuRows.length : 0,
      }),
    [
      pane.height,
      keyboard.inset,
      topHeight,
      bottomHeight,
      reasoningPaneHeight,
      menuOpen,
      menuRows.length,
    ],
  );
  const sheetVisible = menuOpen && stack.showSheet;
  const sheetWidth = menuWidth(pane.width);

  // §28: the queue strip is chrome too. Its height comes out of the same budget
  // as the composer, so an appearing strip can never push the input under the
  // keyboard — it hides (or loses rows) first.
  const queue = useMemo(
    () =>
      queueLayout({
        paneHeight: pane.height,
        keyboardInset: keyboard.inset,
        topHeight,
        composerHeight,
        // The reasoning pane sits above the strip and is not part of the
        // measured composer band, so it has to be reserved here too.
        reserved: reasoningPaneHeight,
        items: queued.length,
      }),
    [pane.height, keyboard.inset, topHeight, composerHeight, reasoningPaneHeight, queued.length],
  );

  // A tall approval card must not push the composer under the keyboard: the
  // chrome above the composer scrolls instead. `null` until measured.
  const chromeMax = chromeMaxHeight({
    paneHeight: pane.height,
    keyboardInset: keyboard.inset,
    topHeight,
    composerHeight,
    reserved: queue.queueHeight + reasoningPaneHeight,
  });

  // `cleared` / `failed` notices render as a toast (contract §28): one line
  // above the composer that disappears on its own, so the input is never
  // blocked and the user does not have to dismiss anything.
  const queueNotice = state.lastNotice?.reason?.startsWith('queue_') ? state.lastNotice : null;
  useEffect(() => {
    if (!queueNotice) return;
    const timer = setTimeout(clearNotice, 2600);
    return () => clearTimeout(timer);
  }, [queueNotice, clearNotice]);

  // Copy feedback (`已复制 · N 字` / `复制失败`). The copy buttons live deep in the
  // transcript, so they reach this screen through `lib/toast`'s sink instead of a
  // prop chain through bubble → part → markdown. Same one-line, self-hiding slot
  // as the queue toast (§28); it lifts a row when both are on screen at once.
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  useEffect(() => {
    setToastSink(setCopyNotice);
    return () => setToastSink(null);
  }, []);
  useEffect(() => {
    if (!copyNotice) return;
    const timer = setTimeout(() => setCopyNotice(null), 2600);
    return () => clearTimeout(timer);
  }, [copyNotice]);

  const onPaneLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setPane((previous) =>
      previous.width === width && previous.height === height ? previous : { width, height },
    );
  }, []);
  const onTopLayout = useCallback((event: LayoutChangeEvent) => {
    setTopHeight(event.nativeEvent.layout.height);
  }, []);
  const onBottomLayout = useCallback((event: LayoutChangeEvent) => {
    setBottomHeight(event.nativeEvent.layout.height);
  }, []);
  const onComposerLayout = useCallback((event: LayoutChangeEvent) => {
    setComposerHeight(event.nativeEvent.layout.height);
  }, []);

  // Files / terminal belong to the open session; without one there is nothing
  // for them to act on, so the header renders no tools at all. A read-only
  // sub-session also exposes no tools (terminal is writable).
  const toolTabs = readOnly ? [] : chatToolTabs(session !== null);
  // ADR-0006: badge only when the daemon is multi-agent and the row names an
  // agent; a single-agent daemon renders exactly the old subtitle line.
  const boundAgent = isMultiAgent(capabilities)
    ? agentById(agentCatalogue, sessionAgentId(session))
    : null;
  const boundState = boundAgent ? agentState(boundAgent) : 'running';

  return (
    <View style={[styles.flex, { paddingBottom: keyboard.inset }]} onLayout={onPaneLayout}>
      {/* Everything above the transcript, measured as one band. */}
      <View onLayout={onTopLayout}>
        <View style={styles.header}>
          <Pressable
            onPress={onBack}
            hitSlop={12}
            style={({ pressed }) => (pressed ? styles.pressed : null)}
          >
            <Text style={styles.back}>{t('mobile.chat.back')}</Text>
          </Pressable>
          <View style={styles.headerTexts}>
            {readOnly ? (
              <View style={styles.crumbRow} testID="subagent-breadcrumb">
                <Text style={styles.crumbText} numberOfLines={1}>
                  {readOnly.parentTitle}
                  {' › '}
                  <Text style={styles.crumbLabel}>{readOnly.label}</Text>
                </Text>
                <Text style={styles.readOnlyBadge} testID="subagent-readonly-badge">
                  {t('subagents.readOnly')}
                </Text>
              </View>
            ) : null}
            <Text style={styles.title} numberOfLines={1}>
              {session?.title || sessionId}
            </Text>
            {projectLine ? (
              <Text
                style={styles.projectLine}
                numberOfLines={1}
                testID="session-project-label"
                accessibilityLabel={projectLine}
              >
                {projectLine}
              </Text>
            ) : null}
            <View style={styles.subtitleRow}>
              <Text style={styles.subtitle} numberOfLines={1}>
                {session
                  ? `${sessionStatusLabel(session.status)}${
                      session.model ? ` · ${shortModelLabel(session.model)}` : ''
                    }`
                  : t('mobile.chat.syncing')}
              </Text>
              {boundAgent ? (
                <View
                  testID="agent-badge"
                  accessibilityLabel={t('agents.badgeAria', { name: agentLabel(boundAgent) })}
                  style={[
                    styles.agentBadge,
                    boundState !== 'running' ? styles.agentBadgeWarn : null,
                  ]}
                >
                  <Text
                    style={[
                      styles.agentBadgeText,
                      boundState !== 'running' ? styles.agentBadgeTextWarn : null,
                    ]}
                    numberOfLines={1}
                  >
                    {agentLabel(boundAgent)}
                  </Text>
                  {boundState !== 'running' ? (
                    <Text
                      style={styles.agentBadgeWarnMark}
                      accessibilityLabel={agentTooltip(boundAgent, t(agentStateKey(boundAgent)))}
                    >
                      !
                    </Text>
                  ) : null}
                </View>
              ) : null}
              {toolTabs.length > 0 ? (
                <View style={styles.tools} testID="chat-tools">
                  {toolTabs.map((tab) => (
                    <Pressable
                      key={tab.tool}
                      onPress={() => onOpenTool?.(tab.tool)}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel={t(tab.labelKey)}
                      testID={tab.testID}
                      style={({ pressed }) => [styles.toolButton, pressed ? styles.pressed : null]}
                    >
                      <Text style={styles.toolGlyph}>{tab.glyph}</Text>
                      <Text style={styles.toolText}>{t(tab.labelKey)}</Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          </View>
          {running && !readOnly ? (
            <Pressable
              onPress={() => void stop()}
              disabled={aborting || sending}
              style={({ pressed }) => [styles.stop, pressed ? styles.pressed : null]}
            >
              {aborting || sending ? (
                <ActivityIndicator size="small" color={colors.error} />
              ) : (
                <View style={styles.stopLabel}>
                  {/* A turn is running: the Stop slot breathes (design §4 → brand). */}
                  <RunningMark />
                  <Text style={styles.stopText}>{t('action.stop')}</Text>
                </View>
              )}
            </Pressable>
          ) : null}
        </View>

        {state.lastError ? (
          <ErrorBanner
            message={state.lastError.message}
            code={state.lastError.code}
            retryable={state.lastError.retryable}
            actionLabel={
              state.lastError.code === 'session_busy' ? t('action.abortTurn') : undefined
            }
            onAction={
              state.lastError.code === 'session_busy' ? () => void abortAndResend() : undefined
            }
            onDismiss={clearError}
          />
        ) : null}
        {state.protocolTooNew ? (
          <Text style={styles.protocolNotice}>{t('mobile.chat.protocolTooNew')}</Text>
        ) : null}
        {state.lastNotice && !state.lastNotice.reason?.startsWith('queue_') ? (
          <Pressable onPress={clearNotice} style={styles.systemNotice}>
            <Text style={styles.systemNoticeText}>{state.lastNotice.text}</Text>
            <Text style={styles.systemNoticeClose}>✕</Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.listWrap}>
        <FlatList
          ref={listRef}
          data={newestFirst}
          extraData={`${lang}|${checkpointSignature}|${steerSignature}|${steerTick}`}
          inverted
          // Design §6.2: the native side keeps the first visible cell pinned
          // while content grows above/below it (inverted ⇒ minIndex 0 is the
          // newest row). Without it iOS/Android re-derive the offset on every
          // streamed delta and the reader is dragged along.
          maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 0 }}
          keyExtractor={(item) => item.key}
          renderItem={({ item }) => {
            // §2.2 `message` / `system`: one bubble each. ADR-0007: chips for the
            // steers this turn read (`data.steer_of` points here) plus a break
            // takeover's own chip.
            if (item.kind === 'message' || item.kind === 'system') {
              const message = messageById.get(item.id);
              if (!message) return null;
              const own = chipForMessage(steers, item.id);
              const chips = [
                ...chipsForParent(steers, item.id),
                ...(own && own.origin === 'break' ? [own] : []),
              ];
              return (
                <View>
                  <MessageBubble
                    message={message}
                    notice={item.kind === 'message' ? item.notice : undefined}
                    chips={chips}
                    steerNow={steerNow}
                    onSteerLongPress={openChipMenu}
                    reasoningSteps={reasoningSteps}
                    onOpenReasoning={openReasoning}
                  />
                  <CheckpointMarker count={checkpointCounts.get(item.id) ?? 0} />
                </View>
              );
            }
            // §3.2 the fold: one line, expanding into the same ToolCards.
            if (item.kind === 'run') {
              const entries = item.partIds
                .map((partId) => runParts.get(partId))
                .filter((entry): entry is RunPartEntry => entry !== undefined);
              // ADR-0007: a break chip anchors on the message the break happened
              // at; that message can be tool-only and therefore folded in here —
              // the chip must not disappear with the bubble it used to sit on.
              const runChips = item.ids
                .map((id) => chipForMessage(steers, id))
                .filter((chip): chip is SteerChip => chip !== null && chip.origin === 'break');
              // §34: a checkpoint fired inside a folded turn stays visible — it
              // anchors to one of the messages, the row is the whole run.
              let checkpointCount = 0;
              for (const id of item.ids) {
                checkpointCount = Math.max(checkpointCount, checkpointCounts.get(id) ?? 0);
              }
              return (
                <View>
                  <ToolRunRow
                    parts={entries}
                    durationMs={item.durationMs}
                    reasoningSteps={reasoningSteps}
                    onOpenReasoning={openReasoning}
                  />
                  {runChips.length > 0 ? (
                    <View style={styles.runChips} testID={`run-chips-${item.key}`}>
                      {runChips.map((chip) => (
                        <SteerChipRow
                          key={chip.messageId}
                          chip={chip}
                          now={steerNow}
                          onLongPress={openChipMenu}
                        />
                      ))}
                    </View>
                  ) : null}
                  <CheckpointMarker count={checkpointCount} />
                </View>
              );
            }
            if (item.kind === 'error') return <ErrorRow block={item} />;
            // §5.1 tail blocks, fixed order `[subagent → background]`.
            if (item.kind === 'subagent') {
              return <SubagentRow block={item} onOpenChild={onOpenSession} />;
            }
            if (item.kind === 'background') return <BackgroundRow block={item} />;
            return null;
          }}
          // Tap-to-close the sheet must not also drop the keyboard.
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={
            newestFirst.length === 0 ? styles.emptyContainer : styles.listContainer
          }
          onContentSizeChange={onContentSizeChange}
          onScroll={onScroll}
          scrollEventThrottle={16}
          onEndReached={onEndReached}
          onEndReachedThreshold={0.3}
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={7}
          ListFooterComponent={
            history?.loading ? (
              <View style={styles.pagingHint}>
                <ActivityIndicator size="small" color={colors.muted} />
                <Text style={styles.emptyText}>{t('empty.history.loading')}</Text>
              </View>
            ) : undefined
          }
          ListEmptyComponent={
            <View style={styles.empty}>
              <Text style={styles.emptyText}>
                {ready ? t('empty.messages') : t('mobile.chat.waitReady')}
              </Text>
            </View>
          }
        />
        <Animated.View
          pointerEvents={jumpVisible ? 'auto' : 'none'}
          style={[styles.jumpWrap, { opacity: jumpOpacity }]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('mobile.chat.jump')}
            onPress={() => scrollToLatest(true)}
            style={({ pressed }) => [styles.jumpButton, pressed ? styles.pressed : null]}
          >
            <Text style={styles.jumpIcon}>↓</Text>
          </Pressable>
        </Animated.View>

        {/* Tap anywhere in the transcript closes the sheet (and keeps the
            keyboard); a scrim is used instead of a touch handler on the list so
            the ScrollView keeps owning its own gestures. */}
        {sheetVisible ? (
          <Pressable
            testID="composer-menu-scrim"
            accessibilityRole="button"
            accessibilityLabel={t('mobile.composer.menu.dismiss')}
            onPress={dismissMenu}
            style={StyleSheet.absoluteFill}
          />
        ) : null}
      </View>

      {sheetVisible ? (
        <ComposerMenu
          title={
            trigger?.kind === 'slash'
              ? t('mobile.composer.menu.commands')
              : t('mobile.composer.menu.files')
          }
          rows={menuRows}
          onPick={pickRow}
          maxHeight={stack.menuMaxHeight}
          width={sheetWidth}
        />
      ) : null}

      {/* Design §6.3 (second pass): the live reasoning text streams in this
          fixed-height pane — *outside* the transcript. The list's rows never
          change size with a token, so nothing re-flows while a turn runs. */}
      {readOnly ? null : (
        <ReasoningPane
          text={liveReasoning?.text ?? ''}
          step={liveReasoning?.step ?? 0}
          running={running}
          reduceMotion={reduceMotion}
        />
      )}

      {/* Everything below the transcript, measured as one band: the sheet is
          sized from what this band and the header leave over. A read-only child
          view has no composer at all: no send, no stop, no approvals. */}
      {readOnly ? null : (
        <View onLayout={onBottomLayout}>
          <ScrollView
            // Approval cards / relay notice can be tall; they scroll instead of
            // pushing the composer off screen (SE + keyboard is the tight case).
            style={chromeMax === null ? undefined : { maxHeight: chromeMax }}
            keyboardShouldPersistTaps="always"
            bounces={false}
          >
            <PermissionBar
              requests={permissions}
              onResolve={resolvePermission}
              flash={permissionFlash}
            />

            {transport === 'relay' ? (
              <Pressable
                onPress={() => setRelayExpanded((value) => !value)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t('mobile.chat.relayHint')}
                style={styles.relayRow}
              >
                {/* One line by default so the relay notice never eats the input
                  area; tap to read the full sentence. */}
                <Text style={styles.relayHint} numberOfLines={relayExpanded ? undefined : 1}>
                  {relayExpanded ? t('mobile.chat.relayHint') : t('mobile.chat.relayHintShort')}
                </Text>
              </Pressable>
            ) : null}

            {composerNotice ? (
              <Pressable onPress={() => setComposerNotice(null)} style={styles.composerNotice}>
                <Text style={styles.composerNoticeText}>{composerNotice}</Text>
                <Text style={styles.composerNoticeClose}>✕</Text>
              </Pressable>
            ) : null}
          </ScrollView>

          {/* §34: the turn stopped at the continuation cap — offer `继续`, never
            send it. Hidden again the moment the user sends anything. */}
          <CheckpointBar
            exhausted={checkpointStopped}
            onContinue={() => void continueStoppedTurn()}
            disabled={!ready || running || sending}
          />

          {/* §28: one compact line per waiting prompt, above the composer. */}
          <QueueBar
            items={queued}
            maxHeight={queue.queueHeight}
            rowsHeight={queue.rowsMaxHeight}
            width={frame.cardWidth}
            onPromote={(queueId) => void promoteQueued(sessionId, queueId)}
            onRemove={(queueId) => void removeQueued(sessionId, queueId)}
          />

          <View
            onLayout={onComposerLayout}
            accessibilityLabel={t('mobile.composer.aria')}
            style={[
              styles.composer,
              {
                // Outer margins never stack with the keyboard: the pane itself is
                // lifted by `keyboard.inset`, and the card keeps its 12/16pt floor
                // so the input sits just above the keyboard instead of under it.
                width: frame.cardWidth,
                marginBottom: frame.bottom,
                // The one hairline is `colors.line`; focus lights the bottom edge.
                borderBottomColor: visual.bottomBrand ? colors.indigo : colors.line,
              },
            ]}
          >
            {/* 3px left rail: hidden at idle, grows in 120ms on focus, pulses
              while a turn runs, faint when offline. */}
            <Animated.View
              pointerEvents="none"
              testID="composer-rail"
              style={[
                styles.rail,
                {
                  backgroundColor: visual.railFaint ? colors.line : colors.indigo,
                  opacity: railOpacity,
                  transform: [{ scaleY: railScale }],
                },
              ]}
            />
            {/* docs/UPLOADS.md: picked images sit as chips above the input, with
              the transport's limit (`4 × 10 MiB` / `2 × 1.5 MiB`) visible. */}
            <AttachmentChips api={uploads} />

            {/* Label row frames the editable line from above: `+ 图片` + `输入` /
              `输入中` on the left, `↑` priority send + the key hint on the right. */}
            <View style={styles.labelRow} testID="composer-label-row">
              <Pressable
                onPress={() => void uploads.pick()}
                disabled={!canPick}
                accessibilityRole="button"
                accessibilityLabel={t('mobile.upload.add')}
                accessibilityHint={t('mobile.upload.addHint', { limit: uploads.limitLabel })}
                testID="composer-attach"
                hitSlop={COMPOSER_ATTACH_HIT_SLOP}
                style={({ pressed }) => [
                  styles.attach,
                  !canPick ? styles.attachDisabled : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text style={[styles.attachGlyph, !canPick ? styles.attachGlyphDisabled : null]}>
                  ＋
                </Text>
                <Text style={[styles.attachLabel, !canPick ? styles.attachGlyphDisabled : null]}>
                  {t('mobile.upload.addShort')}
                </Text>
              </Pressable>
              <Text
                style={[styles.label, visual.railActive ? styles.labelActive : null]}
                numberOfLines={1}
                testID="composer-label"
              >
                {t(composerLabel)}
              </Text>
              <View style={styles.labelRight}>
                {visual.state === 'offline' ? null : (
                  <Pressable
                    onPress={() =>
                      void send({
                        priority: true,
                        delivery: canSteer && running ? 'queue' : undefined,
                      })
                    }
                    disabled={!canSend || sending}
                    accessibilityRole="button"
                    accessibilityLabel={t('mobile.queue.prioritySend')}
                    accessibilityHint={t('mobile.queue.prioritySendHint')}
                    testID="composer-priority-send"
                    hitSlop={12}
                    style={({ pressed }) => [
                      styles.priority,
                      !canSend ? styles.priorityDisabled : null,
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    <Text style={styles.priorityIcon}>↑</Text>
                  </Pressable>
                )}
                {composerHint ? (
                  <Text style={styles.hint} numberOfLines={1} testID="composer-hint">
                    {t(composerHint)}
                  </Text>
                ) : null}
              </View>
            </View>
            <View style={styles.inputRow}>
              <Text
                style={styles.prompt}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                ›
              </Text>
              <TextInput
                value={text}
                onChangeText={changeText}
                placeholder={ready ? t('mobile.chat.input') : t('mobile.chat.inputOffline')}
                placeholderTextColor={colors.muted}
                editable={ready}
                multiline
                testID="composer-input"
                accessibilityLabel={t('mobile.composer.input.label')}
                onFocus={() => {
                  // Coming back to the input re-opens the sheet for a live trigger.
                  menuDismissed.current = false;
                  setInputFocused(true);
                }}
                onBlur={() => setInputFocused(false)}
                onSelectionChange={(event) => {
                  const caret = event.nativeEvent.selection.end;
                  caretRef.current = caret;
                  syncTrigger(textRef.current, caret);
                }}
                style={styles.input}
              />
              {/* One 44×44 slot. Without `prompt.steer` this is today's ladder
                (empty = dim outline, draft = brand `↵`, running = `■` stop).
                ADR-0007 §8: while a turn runs, a tap *steers* when there is a
                draft (`↵`), a hold forces `delivery:"queue"`, and the `■`
                (empty draft) / the header Stop break the turn. */}
              <Pressable
                onPress={() =>
                  runAction(
                    composerAction({ capable: canSteer, running, hasDraft, longPress: false }),
                  )
                }
                // Long-press: ↑ on idle, `delivery:"queue"` while a turn runs.
                onLongPress={() => {
                  const action = composerAction({
                    capable: canSteer,
                    running,
                    hasDraft,
                    longPress: true,
                  });
                  if (action === 'abort') return;
                  if (running) longPressBuzz();
                  runAction(action);
                }}
                disabled={running ? aborting || sending : !canSend || sending}
                accessibilityRole="button"
                accessibilityLabel={t(sendActionLabelKey({ capable: canSteer, running, hasDraft }))}
                accessibilityHint={
                  running && canSteer && hasDraft ? t('mobile.steer.hint') : undefined
                }
                testID="composer-send"
                hitSlop={COMPOSER_SEND_HIT_SLOP}
                style={({ pressed }) => [
                  styles.send,
                  visual.tone === 'filled' ? styles.sendFilled : null,
                  visual.tone === 'stop' ? styles.sendStop : null,
                  visual.tone === 'dim' && !canSend ? styles.sendDisabled : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                {sending ? (
                  <ActivityIndicator size="small" color={SEND_INK} />
                ) : (
                  <Text
                    style={[
                      styles.sendGlyph,
                      visual.tone === 'dim' ? styles.sendGlyphDim : styles.sendGlyphInk,
                    ]}
                  >
                    {visual.tone === 'stop' ? '■' : '↵'}
                  </Text>
                )}
              </Pressable>
            </View>
          </View>
        </View>
      )}

      {/* §28 toast: "cleared N queued prompts" / "queue action failed". Sits
          just above the bottom band, inside the keyboard-safe pane. */}
      {queueNotice ? (
        <Pressable
          onPress={clearNotice}
          accessibilityRole="alert"
          testID="queue-toast"
          style={[styles.toast, { bottom: bottomHeight + spacing.sm }]}
        >
          <Text style={styles.toastText} numberOfLines={2}>
            {queueNotice.text}
          </Text>
        </Pressable>
      ) : null}

      {/* Copy feedback: same slot as the queue toast, lifted one row when the
          queue toast is showing so neither hides the other. */}
      {copyNotice ? (
        <Pressable
          onPress={() => setCopyNotice(null)}
          accessibilityRole="alert"
          testID="copy-toast"
          style={[
            styles.toast,
            { bottom: bottomHeight + spacing.sm + (queueNotice ? COPY_TOAST_LIFT : 0) },
          ]}
        >
          <Text style={styles.toastText} numberOfLines={2}>
            {copyNotice}
          </Text>
        </Pressable>
      ) : null}

      {/* One screen-level modal, not one per virtualised row. */}
      <ReasoningSheet
        visible={reasoningSheet !== null}
        text={reasoningSheet?.text ?? ''}
        step={reasoningSheet?.step ?? 0}
        onClose={() => setReasoningSheet(null)}
      />
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    flex: {
      flex: 1,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
    },
    headerTexts: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    crumbRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    crumbText: {
      flexShrink: 1,
      fontSize: 11,
      color: colors.muted,
    },
    crumbLabel: {
      fontWeight: '700',
      color: colors.text,
    },
    readOnlyBadge: {
      flexShrink: 0,
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      fontSize: 10,
      fontWeight: '700',
      color: colors.muted,
    },
    subtitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    back: {
      fontSize: 14,
      color: colors.indigoText,
    },
    title: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
    },
    /* Design: `项目名 · 相对路径` under the title (project daemons only). */
    projectLine: {
      fontFamily: mono,
      fontSize: 10,
      color: colors.muted,
    },
    subtitle: {
      flexShrink: 1,
      fontSize: 11,
      color: colors.faint,
    },
    /* ADR-0006 session badge (multi-agent only). */
    agentBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      maxWidth: 120,
      paddingHorizontal: 6,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    agentBadgeWarn: {
      borderColor: colors.warn,
    },
    agentBadgeText: {
      flexShrink: 1,
      fontFamily: mono,
      fontSize: 10,
      color: colors.muted,
    },
    agentBadgeTextWarn: {
      color: colors.warn,
    },
    agentBadgeWarnMark: {
      fontSize: 10,
      fontWeight: '700',
      color: colors.warn,
    },
    tools: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginLeft: 'auto',
    },
    toolButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 7,
      paddingVertical: 3,
      borderRadius: radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: 'transparent',
    },
    toolGlyph: {
      fontSize: 10,
      fontWeight: '600',
      color: colors.muted,
    },
    toolText: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
    },
    stop: {
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.error,
    },
    stopText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.error,
    },
    stopLabel: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    pressed: {
      opacity: 0.65,
    },
    listWrap: {
      flex: 1,
    },
    listContainer: {
      paddingTop: spacing.md,
      paddingBottom: spacing.md,
    },
    // ADR-0007 break chip under a folded run: same right-aligned rail as the
    // chip stack inside a bubble, pulled up to hug the run row above it.
    runChips: {
      gap: 2,
      paddingHorizontal: spacing.lg,
      marginTop: -spacing.sm,
      marginBottom: spacing.sm,
    },
    pagingHint: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.sm,
    },
    jumpWrap: {
      position: 'absolute',
      right: spacing.md,
      bottom: spacing.md,
    },
    jumpButton: {
      width: 44,
      height: 44,
      borderRadius: 22,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    jumpIcon: {
      fontSize: 18,
      lineHeight: 20,
      color: colors.text,
    },
    emptyContainer: {
      flexGrow: 1,
      justifyContent: 'center',
    },
    empty: {
      alignItems: 'center',
    },
    emptyText: {
      fontSize: 12,
      color: colors.faint,
    },
    protocolNotice: {
      marginHorizontal: spacing.md,
      marginBottom: spacing.xs,
      fontSize: 11,
      color: colors.warn,
    },
    systemNotice: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginHorizontal: spacing.md,
      marginBottom: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.warn,
    },
    systemNoticeText: {
      flex: 1,
      fontSize: 12,
      lineHeight: 17,
      color: colors.text,
    },
    systemNoticeClose: {
      fontSize: 13,
      color: colors.muted,
    },
    relayRow: {
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.xs,
    },
    relayHint: {
      fontSize: 10,
      lineHeight: 15,
      color: colors.faint,
    },
    composerNotice: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginHorizontal: spacing.md,
      marginBottom: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    composerNoticeText: {
      flex: 1,
      fontSize: 12,
      lineHeight: 17,
      color: colors.text,
    },
    composerNoticeClose: {
      fontSize: 13,
      color: colors.muted,
    },
    composer: {
      // One surface card: 10pt radius, 1px hairline (`colors.line`), 8/12pt
      // padding. It is centred by `alignSelf` and its own width, so the outer
      // gutter never shrinks below 16 (tablet) / 12 (phone) and the card never
      // touches a screen edge — including the keyboard-up frame.
      alignSelf: 'center',
      paddingLeft: COMPOSER_PAD_LEFT,
      paddingRight: COMPOSER_PAD_RIGHT,
      paddingTop: COMPOSER_CARD_PAD_V,
      paddingBottom: COMPOSER_CARD_PAD_V,
      borderRadius: COMPOSER_CARD_RADIUS,
      borderWidth: COMPOSER_CARD_BORDER,
      borderColor: colors.line,
      backgroundColor: colors.surface,
    },
    rail: {
      position: 'absolute',
      left: COMPOSER_CARD_BORDER,
      top: COMPOSER_RAIL_INSET_Y,
      bottom: COMPOSER_RAIL_INSET_Y,
      width: COMPOSER_RAIL_WIDTH,
      borderRadius: 2,
    },
    labelRow: {
      height: COMPOSER_LABEL_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-start',
      gap: spacing.sm,
      marginBottom: 2,
    },
    attach: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 3,
      height: COMPOSER_ATTACH_HEIGHT,
      paddingRight: spacing.xs,
      marginRight: spacing.xs,
    },
    attachDisabled: {
      opacity: 0.6,
    },
    attachGlyph: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.indigoText,
    },
    attachGlyphDisabled: {
      color: colors.faint,
    },
    attachLabel: {
      fontSize: COMPOSER_LABEL_SIZE,
      fontWeight: '600',
      color: colors.muted,
    },
    label: {
      flexShrink: 0,
      fontFamily: mono,
      fontSize: COMPOSER_LABEL_SIZE,
      letterSpacing: 1.4,
      textTransform: 'uppercase',
      color: colors.muted,
    },
    labelActive: {
      color: colors.indigoText,
    },
    labelRight: {
      marginLeft: 'auto',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    hint: {
      fontFamily: mono,
      fontSize: COMPOSER_LABEL_SIZE,
      letterSpacing: 0.2,
      color: colors.muted,
    },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: COMPOSER_ROW_GAP,
    },
    prompt: {
      width: COMPOSER_PROMPT_WIDTH,
      paddingBottom: 12,
      fontFamily: mono,
      fontSize: 14,
      color: colors.faint,
    },
    input: {
      flex: 1,
      // 1–8 lines: 8 × 20 + 22 padding, then the TextInput scrolls.
      maxHeight: COMPOSER_INPUT_MAX_HEIGHT,
      minHeight: COMPOSER_SEND_SIZE,
      paddingHorizontal: 0,
      paddingTop: COMPOSER_INPUT_PAD_V,
      paddingBottom: COMPOSER_INPUT_PAD_V,
      fontSize: 15,
      lineHeight: COMPOSER_INPUT_LINE_HEIGHT,
      color: colors.text,
    },
    send: {
      width: COMPOSER_SEND_SIZE,
      height: COMPOSER_SEND_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: COMPOSER_CARD_RADIUS,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: 'transparent',
    },
    sendFilled: {
      backgroundColor: colors.indigo,
      borderColor: colors.indigo,
    },
    sendStop: {
      backgroundColor: colors.error,
      borderColor: colors.error,
    },
    sendDisabled: {
      opacity: 0.5,
    },
    sendGlyph: {
      fontFamily: mono,
      fontSize: 17,
      lineHeight: 20,
    },
    sendGlyphDim: {
      color: colors.muted,
    },
    sendGlyphInk: {
      // White reads on both the dark indigo (#5B5BF5) and the light one
      // (#4B4BE0); the error fill is dark enough for the same ink.
      color: SEND_INK,
    },
    priority: {
      width: COMPOSER_PRIORITY_WIDTH,
      height: 18,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 6,
    },
    priorityDisabled: {
      opacity: 0.35,
    },
    priorityIcon: {
      fontSize: 13,
      lineHeight: 15,
      color: colors.indigoText,
    },
    toast: {
      position: 'absolute',
      left: spacing.lg,
      right: spacing.lg,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.elevated,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
    },
    toastText: {
      fontSize: 12,
      lineHeight: 17,
      color: colors.text,
      textAlign: 'center',
    },
  });
