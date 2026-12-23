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
import { AttachMenu } from '../components/AttachMenu';
import { BackgroundRow } from '../components/BackgroundRow';
import { CheckpointBar } from '../components/CheckpointBar';
import { CheckpointMarker } from '../components/CheckpointMarker';
import { ComposerMenu, type ComposerRow } from '../components/ComposerMenu';import { ContextBar } from '../components/ContextBar';
import { AgentSwitchSheet } from '../components/AgentSwitchSheet';
import { LoopChip } from '../components/LoopChip';
import { ErrorBanner } from '../components/ErrorBanner';
import { StoreBusyBanner } from '../components/StoreBusyBanner';
import { ErrorRow } from '../components/ErrorRow';
import { FavoritesSheet } from '../components/FavoritesSheet';
import { MessageBubble } from '../components/MessageBubble';
import { PermissionBar } from '../components/PermissionBar';
import { QuestionDock } from '../components/QuestionDock';
import { QuestionHostContext, type QuestionHostValue } from '../components/QuestionHost';
import { ProjectFilterSheet } from '../components/ProjectFilterSheet';
import { QueueBar } from '../components/QueueBar';
import { RunningMark } from '../components/RunningMark';
import { RunningPanel } from '../components/RunningPanel';
import { RunningPill } from '../components/RunningPill';
import { SubagentModal } from '../components/SubagentModal';
import { SubagentRow } from '../components/SubagentRow';
import { SteerChipRow } from '../components/SteerChip';
import { ToolRunRow, type RunPartEntry } from '../components/ToolRunRow';
import { TurnStatus } from '../components/TurnStatus';
import {
  composerAction,
  deliveryForAction,
  sendActionLabelKey,
  stopAction,
  type ComposerAction,
  type DeliveryMode,
} from '../composer/delivery';
import { composerLayout, chromeMaxHeight, menuWidth } from '../composer/menu-layout';
import { atMenuRows } from '../composer/menu-rows';
import { normalizeSkills, skillInsertion, skillQuery, type SkillHit } from '../composer/skills';
import { composerHintKey, composerVisual } from '../composer/state';
import {
  COMPOSER_PRIORITY_WIDTH,
  COMPOSER_ROW_GAP,
  COMPOSER_SEND_SIZE,
} from '../composer/row-layout';
import {
  COMPOSER_ATTACH_HEIGHT,
  COMPOSER_ATTACH_HIT_SLOP,
  COMPOSER_BORDER_ALPHA,
  COMPOSER_BORDER_BREATH_MS,
  COMPOSER_BORDER_GLOW,
  COMPOSER_BORDER_GLOW_RADIUS,
  COMPOSER_BORDER_MS,
  COMPOSER_CARD_BORDER,
  COMPOSER_CARD_PAD_H,
  COMPOSER_CARD_PAD_TOP,
  COMPOSER_CARD_RADIUS,
  COMPOSER_CONTEXT_GAP,
  COMPOSER_FOCUS_MS,
  COMPOSER_FOCUS_RING,
  COMPOSER_INPUT_FONT_SIZE,
  COMPOSER_INPUT_LINE_HEIGHT,
  COMPOSER_INPUT_MAX_HEIGHT,
  COMPOSER_INPUT_PAD_V,
  COMPOSER_INNER_RADIUS,
  COMPOSER_SEND_HIT_SLOP,
  COMPOSER_SEND_RADIUS,
  composerFrame,
  composerShadow,
  overlayBottomInset,
  transcriptBottomInset,
  withAlpha,
} from '../composer/card-layout';
import {
  applyCompletion,
  fileInsertion,
  filterCommands,
  findTrigger,
  type Trigger,
} from '../composer/trigger';
import { isStopCommand, runStopCommand } from '../composer/slashStop';
import {
  compactCapable,
  isCompactCommand,
  runCompactCommand,
} from '../composer/slashCompact';
import { MESSAGES, translate, t } from '../i18n';
import { sessionHasGuestAuthor } from '../lib/messageAuthor';
import { agentById, agentLabel, sessionAgentId } from '../agents/agents';
import { useKeyboardInset } from '../keyboard/useKeyboardInset';
import { useLang } from '../lang/useLang';
import { setToastSink } from '../lib/toast';
import { messageCopyText } from '../lib/copy';
import {
  parseShareLink,
  shareCreateRequest,
  shareErrorMessage,
  type ShareLink,
} from '../share/link';
import { replicaNoticeCopy } from '../lib/localStateUi';
import type { FavoriteTurn } from '../favorites/api';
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
  pendingTurnFor,
  permissionsFor,
  sessionStatusLabel,
} from '../store/selectors';
import { checkpointContinuePrompt } from '../store/checkpoints';
import {
  hasQuestionCapability,
  headQuestion,
  partCallId,
  questionRowIndex,
} from '../store/questions';
import { turnIsRunning } from '../store/pendingTurn';
import { subagentSummaryOf } from '../sessions/subagents';
import type { SubagentChild } from '../sessions/subagents';
import { capsForAgent, hasCap, sessionAgent as agentOfSession } from '../sessions/agentCaps';
import { sessionEngine, sessionModelControl, sessionShowsProject } from '../sessions/engine';
import {
  switchAgentLabel,
  switchAgentOptions,
  type SwitchAgentOutcome,
} from '../sessions/session-agent';
import { echoNoticeKey, hasUserMessage } from '../sessions/echo-notice';
import {
  countsForSummary,
  createRunningPoller,
  hasSessionJobsCapability,
  hasShellJobsCapability,
  hasSubagentsCapability,
  mergeSubagentSummary,
} from '../sessions/running';
import { fetchRunningChildren } from '../sessions/running-fetch';
import { sessionProjectId } from '../sessions/projects';
import { runSessionMove } from '../sessions/context-bar';
import { group, reverseBlocks, type TranscriptBlock } from '../transcript/blocks';
import { injectLoopDividers, type LoopDividerBlock } from '../sessions/loop';
import { toTranscriptMessage } from '../transcript/entries';
import {
  FOLLOW_THRESHOLD,
  createFollowScheduler,
  shouldFollow,
} from '../transcript/view-stability';
import { reasoningStepMap } from '../transcript/reasoning';
import { turnPhase } from '../transcript/turn-status';
import { emptyTranscriptKind, type EmptyTranscript } from '../transcript/placeholder';
import { chatToolTabs, type ChatTool } from '../layout/chat-tools';
import { GitPanel } from './GitPanel';
import {
  GIT_TOOL_TAB,
  gitEntryVisible,
  parseGitProbe,
  probeRequest,
  type GitProbe,
} from '../git/panel';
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
  /**
   * 分享预览：`POST /api/share` 成功后把 200 envelope 交给壳去换页
   * （`SharePreviewScreen`），返回落到这条会话。
   */
  onOpenShare?(link: ShareLink, messageId: string): void;
  onOpenModel?(): void;
  /** T818: the shell's one new-session sheet (agent · model · project). */
  onOpenNewSession?(): void;
}

/** Ink for a filled send/stop square: white clears both indigo and error. */
const SEND_INK = '#FFFFFF';

/** How far the copy toast lifts when the §28 queue toast already owns the slot. */
const COPY_TOAST_LIFT = 44;

interface FileHit {
  path: string;
  kind: 'file' | 'dir';
}

export function ChatScreen({
  sessionId,
  onBack,
  readOnly = null,
  onOpenSession,
  onOpenTool: openToolRoute,
  onOpenShare,
  onOpenModel,
  onOpenNewSession,
}: ChatScreenProps) {
  const { colors, resolved } = useTheme();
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
    actorRole,
    openSession,
    primeSession,
    firstFrame,
    loadOlder,
    permissionFlash,
    sendPrompt,
    abort,
    promoteQueued,
    removeQueued,
    loadJobs,
    withdrawSteer,
    switchQueuedSteer,
    resolvePermission,
    refreshQuestions,
    clearError,
    clearNotice,
    api,
    storeBusy,
    config,
    canSteer: canSteerDaemon,
    capabilities,
    effective,
    agents: agentCatalogue,
    projects,
    selectedProjectId,
    moveSessionToCwd,
    switchSessionAgent,
    ensureWorkspaceRoots,
    registerProjectRoot,
    setLoop,
    favorites,
    favoritesAvailable,
    favoritesLoading,
    loadFavorites,
    addFavorite,
    removeFavorite,
    clearFavorites,
    isFavorited,
  } = useStore();
  const session = getSession(state, sessionId);
  /** 设计 §5：`/loop` 运行态（chip / sheet / 转录分隔线共用一个来源）。 */
  const loopState = session ? (state.loops[session.id] ?? null) : null;
  // ADR-0006: the daemon union is not this conversation's agent. Every feature
  // below reads the per-agent map (`sessions/agentCaps.ts`); unknown ⇒ true.
  const agentCaps = useMemo(
    () => capsForAgent(agentCatalogue, agentOfSession(session)),
    [agentCatalogue, session],
  );
  const canSteer = canSteerDaemon && hasCap(agentCaps, 'prompt.steer');
  const canQueue = hasCap(agentCaps, 'prompt.queue');
  const agentSupportsSubagents = hasCap(agentCaps, 'sessions.subagents');
  const agentSupportsModel = hasCap(agentCaps, 'sessions.model');
  // T1376: daemon shell jobs are for every session; an agent's own jobs
  // (opencode `sessions.jobs`) only for sessions bound to that agent.
  const agentSupportsJobs =
    hasShellJobsCapability(capabilities) ||
    (hasSessionJobsCapability(capabilities) && hasCap(agentCaps, 'sessions.jobs'));
  // T1091: the other selectable agents for this session (built-in first, the
  // current agent is not offered as a "switch").
  const agentChoices = useMemo(() => {
    if (!session) return [];
    // The current engine is never offered as a "switch" (mirrors web's
    // `agentChoices`: `session.agent`, or the resolved engine for a primary row).
    const current = sessionAgentId(session) ?? sessionEngine(session) ?? '';
    return switchAgentOptions(agentCatalogue, current);
  }, [agentCatalogue, session]);
  const messages = useMemo(() => messagesFor(state, sessionId), [state, sessionId]);
  /**
   * T817 / contract §44: does this session contain a guest-authored user row?
   * Used only for the neutral 「未知」 badge on explicit `unknown` rows; a legacy
   * daemon (no `author`) has no guests and therefore shows no badges at all.
   */
  const sessionHasGuest = useMemo(() => sessionHasGuestAuthor(messages), [messages]);
  /**
   * T826 — 回声引擎（访客区默认）没有模型回复。这句话不是错误提示：
   * 主机没开模型时，消息仍会被保存下来，而空白的回复区会被误读成「断了」。
   * `sessions/echo-notice.ts` 决定说哪一句（发之前 / 发之后）。
   */
  const echoNotice = useMemo(() => {
    const key = echoNoticeKey(session?.engine, hasUserMessage(messages));
    return key ? t(key) : null;
  }, [session?.engine, messages]);
  /**
   * Design §6.3 (third pass): reasoning lives inside its own message again
   * (`PartRow`'s two-state block). The step map stays as data for the chips,
   * but the marker itself no longer prints a step (2026-12-07).
   */
  const turnMessages = useMemo(
    () => messages.filter((message) => !isSteerRow(message)),
    [messages],
  );
  const reasoningSteps = useMemo(() => reasoningStepMap(turnMessages), [turnMessages]);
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
   * opening message is the only representation. The row still **reaches**
   * `group()`, which ends the tool run at that boundary (the tools before it
   * belong to the turn before the steer, the tools after it to the continuation).
   */
  const history = state.history[sessionId];
  // Design §7: the session's background shell jobs. Pulled by the store (open /
  // switch, `turn.finished`, foreground resume) and empty on a daemon without
  // `shell.background` — the capability gate lives in the puller, once.
  const jobs = useMemo(() => jobsFor(state, sessionId), [state, sessionId]);
  // T1381: opencode subagents have no push frame, so the open session polls
  // `/children` and merges the rows with the pushed `session.subagent_summary`
  // (`mergeSubagentSummary`: nini push wins, opencode pulled rows fill in).
  const [fetchedChildren, setFetchedChildren] = useState<SubagentChild[]>([]);
  const canPollSubagents =
    !readOnly && agentSupportsSubagents && hasSubagentsCapability(capabilities);
  const canPollJobs = !readOnly && agentSupportsJobs;
  useEffect(() => {
    // Switching conversations drops the previous session's pulled rows first.
    setFetchedChildren([]);
    if (!sessionId || (!canPollSubagents && !canPollJobs)) return undefined;
    let alive = true;
    const poller = createRunningPoller({
      load: () => {
        // Jobs: the store controller dedupes in-flight reads and gates on the
        // jobs capability; it feeds the tail block, the pill and the panel.
        if (canPollJobs) void loadJobs(sessionId);
        // Subagents: only when this agent declares `sessions.subagents`.
        if (canPollSubagents && api) {
          void fetchRunningChildren(api, sessionId).then(
            (rows) => {
              if (alive) setFetchedChildren(rows);
            },
            () => {
              // A failed pull is not an error banner: keep the last known rows
              // and try again on the next 2 s tick.
            },
          );
        }
      },
    });
    poller.start();
    return () => {
      alive = false;
      poller.stop();
    };
  }, [api, canPollJobs, canPollSubagents, loadJobs, sessionId]);
  const liveSummary = useMemo(
    () => mergeSubagentSummary(subagentSummaryOf(session), fetchedChildren),
    [fetchedChildren, session],
  );
  /**
   * 头部收纳图标的计数（2026-12-07）：子代理 `running` / `streaming` + 后台任务
   * `running`，都为 0 时组件不渲染。T1381：子代理数取合并后的 summary（nini
   * 推送优先 / opencode 用拉取的 `/children`），任务数取 store 拉回的 `state.jobs`
   * （会话挂载期间每 2 s 由上面的 poller 刷新）。
   */
  const runningCounts = useMemo(() => {
    const counts = countsForSummary(liveSummary, jobs);
    // ADR-0006 / T1376: an agent without `sessions.subagents` / jobs support
    // shows neither segment — the daemon union alone is not enough.
    const subagents = agentSupportsSubagents ? counts.subagents : 0;
    const liveJobs = agentSupportsJobs ? counts.jobs : 0;
    return { subagents, jobs: liveJobs, total: subagents + liveJobs };
  }, [agentSupportsJobs, agentSupportsSubagents, liveSummary, jobs]);
  /**
   * 390 pt 的头部装不下四段（状态字 + 收纳 + 两个工具标签 + Stop）：
   * 收纳图标可见时工具按钮只保留字形（文案仍是 accessibilityLabel），
   * 否则英文 UI 在「流式中 + 子代理 + 任务」这一态下会把工具标签挤成省略号。
   */
  const compactTools = runningCounts.total > 0;
  const blocks = useMemo(
    () =>
      group(messages.map((message) => toTranscriptMessage(message)), {
        // §8-5 markers are not emitted on Web yet either; the model accepts
        // them, the merged reference (and this port) leave them out.
        events: [],
        // §33: the parent aggregate the session row already carries. An agent
        // without `sessions.subagents` renders no tail row (ADR-0006).
        subagents: agentSupportsSubagents ? subagentSummaryOf(session) : null,
        // §7 / §25: the tail `background` row (second tail block, after
        // `subagent`). Empty ⇒ no row at all.
        jobs,
        // No phone switch for system events; Web's default is off (§2.4).
        showSystem: false,
        // §2.4: the pure function cannot see the page boundary — the caller
        // owns it (`has_more` from the history pager).
        hasOlder: history?.hasMore === true,
      }),
    [agentSupportsSubagents, history, jobs, messages, session],
  );
  /**
   * The list is inverted: index 0 renders at the bottom, so `data[0]` is the
   * newest block and the FlatList opens *on* the latest turn (offset 0) with no
   * `scrollToEnd` guesswork. `onEndReached` then means "scrolled to the top".
   * `reverseBlocks` returns a copy — the memoised block keys stay untouched.
   */
  /** `/loop` 分隔线：插在 owning block 前，结束行在尾部（不是用户消息）。 */
  const rows = useMemo(() => injectLoopDividers(blocks, loopState), [blocks, loopState]);
  const newestFirst = useMemo(() => reverseBlocks(rows), [rows]);
  /**
   * `ready` = 连接态（REST 可用 + 频道在线），**不是**历史加载态：
   * `waitReady` 的文案只说「还没连上」，与「这一页读没读到」分开（2026-12-11）。
   */
  const ready = canUseRest && phase === 'online';
  /**
   * T755: git 入口探测。一次 probe 决定头部是否出现 Git 标签：
   * 404（老 daemon）/ 网络失败 / 非仓库根 → `null` → 没有入口；重新连线或
   * 换会话时再问一次。面板打开期间不做轮询（懒加载）。
   */
  useEffect(() => {
    if (!ready || !api) {
      setGitProbe(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const request = probeRequest(sessionId);
        const raw = await api.transport.request<unknown>(request.method, request.path);
        if (!cancelled) setGitProbe(parseGitProbe(raw));
      } catch {
        if (!cancelled) setGitProbe(null);
      }
    })();
    return () => {
      cancelled = true;
      setGitPanelOpen(false);
    };
  }, [api, ready, sessionId]);
  /** T698：本会话的首帧态（store 持有，组件只读）。 */
  const firstFrameState = firstFrame[sessionId];
  /**
   * 2026-12-11 用户要求：「进入对话页把加载逻辑去掉」。列表为空时画什么由
   * `transcript/placeholder.ts` 决定（2026-12-12 T698 扩为六态）：
   * 有缓存消息 → 什么都不画（正常渲染）；未连接 → waitReady（连接态，保留）；
   * 已连接但这一页还没读到 → 骨架块；读失败 / 等太久 → 文案 + 重试；
   * 读完了确实为空 → empty.messages。
   */
  /**
   * T730 parity：本机副本提示。只有 `local_state === 'replicas'` 才出现；`truncated
   * === true` 才有第二句「更早的历史本机取不到」。冷启动从库里的行读，离线也在。
   */
  const replicaNotice = replicaNoticeCopy(session);
  const emptyKind = emptyTranscriptKind({
    ready,
    messageCount: newestFirst.length,
    historyKnown: history !== undefined,
    failed: firstFrameState?.error != null,
    stalled: firstFrameState?.stalled === true,
  });
  /**
   * T698 验收钩子（Release 也能取）：把「这次打开的首帧判据 + 之后每次变化」
   * 挂到 `globalThis.__niniFirstFrame`，同时打一条 logcat（tag `ReactNativeJS`）。
   * 只记录，不参与任何渲染判断。
   *
   *   adb logcat -s ReactNativeJS | grep firstFrame
   *
   * 每次挂载（回列表再进、切会话）都重新开一条，所以「同 run 再次打开」也有
   * 自己的记录，不会被上一次的 `kinds` 混在一起。
   */
  const probeOpened = useRef<{ sessionId: string } | null>(null);
  useEffect(() => {
    const host = globalThis as unknown as {
      __niniFirstFrame?: { sessionId: string; kinds: Array<EmptyTranscript> };
    };
    const opened = probeOpened.current;
    if (!opened || opened.sessionId !== sessionId) {
      probeOpened.current = { sessionId };
      host.__niniFirstFrame = { sessionId, kinds: [emptyKind] };
      console.log('[nini] firstFrame', JSON.stringify(host.__niniFirstFrame));
      return;
    }
    const current = host.__niniFirstFrame;
    if (!current) return;
    if (current.kinds[current.kinds.length - 1] === emptyKind) return;
    if (current.kinds.length >= 8) return;
    current.kinds.push(emptyKind);
    console.log('[nini] firstFrame', JSON.stringify(current));
  }, [sessionId, emptyKind]);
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
   * §40: 决策卡的问答 / 只读态变化必须让虚拟化行重画（与 checkpoint 同理）。
   * 只把能改变卡片外观的状态编进签名，打字草稿在组件内部、不参与。
   */
  const questionSignature = useMemo(() => {
    let signature = '';
    for (const entry of state.questions) {
      signature += `${entry.request.id}:${entry.resolution?.status ?? (entry.submitting ? 'submitting' : 'pending')}:${entry.error?.kind ?? ''};`;
    }
    return signature;
  }, [state.questions]);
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
  const listRef = useRef<FlatList<TranscriptBlock | LoopDividerBlock>>(null);
  /**
   * §40 决策卡：`partId → FlatList 行号` 与 `call_id → FlatList 行号`（吸底条 /
   * 输入框聚焦时滚过去）。message 行登记它自己的 parts，run 行登记 `partIds`，
   * 两者都是屏幕上的行。T1293：真实 daemon 的 `part_…` 与 `call_…` 分属两个
   * 命名空间，滚动查找要经 part 上的 call id 映射。
   */
  const questionPartRows = useMemo(() => {
    const rows = new Map<string, number>();
    const callRows = new Map<string, number>();
    const remember = (id: string, part: unknown, index: number) => {
      rows.set(id, index);
      const callId = partCallId(part);
      if (callId) callRows.set(callId, index);
    };
    newestFirst.forEach((block, index) => {
      if (block.kind === 'run') {
        for (const id of block.partIds) remember(id, runParts.get(id)?.part, index);
      } else if (block.kind === 'message') {
        const message = messageById.get(block.id);
        for (const part of message?.parts ?? []) remember(part.id, part, index);
      }
    });
    return { rows, callRows };
  }, [newestFirst, messageById, runParts]);
  /** 会话里所有 `question` 工具 part（老 daemon 不带 call id 时的兜底）。 */
  const questionPartIds = useMemo(() => {
    const ids: string[] = [];
    for (const [id, entry] of runParts) {
      if (entry.part.type === 'tool' && entry.part.tool === 'question') ids.push(id);
    }
    return ids;
  }, [runParts]);
  const canQuestions = hasQuestionCapability(capabilities);
  // §40: 打开 / 重连后补读一次待答（能力位缺席时函数内部直接返回，不发请求）。
  useEffect(() => {
    if (!canQuestions || !sessionId) return;
    void refreshQuestions(sessionId);
  }, [canQuestions, refreshQuestions, sessionId, epoch]);
  const [questionFocus, setQuestionFocus] = useState<{ id: string; tick: number } | null>(null);
  const questionRowsRef = useRef(questionPartRows);
  questionRowsRef.current = questionPartRows;
  const questionCallRowsRef = useRef(questionPartRows.callRows);
  questionCallRowsRef.current = questionPartRows.callRows;
  const questionPartIdsRef = useRef(questionPartIds);
  questionPartIdsRef.current = questionPartIds;
  const questionsRef = useRef(state.questions);
  questionsRef.current = state.questions;
  const questionScrollTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(
    () => () => {
      for (const timer of questionScrollTimers.current) clearTimeout(timer);
      questionScrollTimers.current = [];
    },
    [],
  );
  /**
   * 把某张卡滚进可见区并展开（吸底条点按 / 卡片输入框聚焦共用）。
   *
   * 键盘弹起后列表的 padding 还会随 `keyboard.inset` 再变一次，所以补滚一次
   * （60ms + 320ms），确保卡片不会被键盘盖住。
   */
  const focusQuestion = useCallback((id: string) => {
    setQuestionFocus((current) => ({ id, tick: (current?.tick ?? 0) + 1 }));
    const entry = questionsRef.current.find((item) => item.request.id === id);
    if (!entry) return;
    const index = questionRowIndex(
      entry,
      (partId) => questionRowsRef.current.rows.get(partId),
      questionPartIdsRef.current,
      (callId) => questionCallRowsRef.current.get(callId),
    );
    if (index === null) return;
    const scroll = () =>
      listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
    for (const timer of questionScrollTimers.current) clearTimeout(timer);
    questionScrollTimers.current = [setTimeout(scroll, 60), setTimeout(scroll, 320)];
  }, []);
  const questionHost = useMemo<QuestionHostValue>(
    () => ({ sessionId, focusQuestion, focusTick: questionFocus }),
    [sessionId, focusQuestion, questionFocus],
  );
  const atBottomRef = useRef(true);
  const buttonShownRef = useRef(false);
  const jumpOpacity = useRef(new Animated.Value(0)).current;
  const [text, setText] = useState('');
  const [jumpVisible, setJumpVisibleState] = useState(false);
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  /** `/compact` in flight: the composer says so and refuses a second submit. */
  const [compacting, setCompacting] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const { width: windowWidth } = useWindowDimensions();
  /**
   * OS "reduce motion": snap the 160ms border swap and freeze the running
   * breath — the card still changes colour, it just does not move.
   */
  const [reduceMotion, setReduceMotion] = useState(false);
  /**
   * The one border around the card (2026-12-08, replaces the left rail).
   * `borderTone` is the ladder index (edge / brand / faint) so a colour change
   * can cross-fade; `borderGlow` drives the running breath (iOS shadowOpacity,
   * Android border alpha). Neither touches a layout property, so no reflow.
   */
  const borderTone = useRef(new Animated.Value(0)).current;
  const borderGlow = useRef(new Animated.Value(COMPOSER_BORDER_GLOW.rest)).current;
  // The card's focus halo: an absolute 2pt indigo ring whose opacity fades in
  // over 150ms. Under `reduceMotion` it snaps (no frames, same signal).
  const focusRing = useRef(new Animated.Value(0)).current;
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
  /**
   * `GET /api/skills`: `null` = the one-shot fetch has not answered yet, `[]`
   * = none installed. Fetched once per composer mount, the first time `@` opens
   * the panel (web parity; an older daemon's 404 degrades to files only).
   */
  const [skills, setSkills] = useState<SkillHit[] | null>(null);
  const [skillsFailed, setSkillsFailed] = useState(false);
  /** Pages of skills appended so far; reset whenever the query changes. */
  const [skillPage, setSkillPage] = useState(0);
  const skillsRequested = useRef(false);
  const [composerNotice, setComposerNotice] = useState<string | null>(null);
  /** The project picker under the composer (moves this session's cwd). */
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);
  /** T1091 — session agent switch sheet + its in-flight / refusal state. */
  const [agentSwitchOpen, setAgentSwitchOpen] = useState(false);
  const [agentBusy, setAgentBusy] = useState<string | null>(null);
  const [agentOutcome, setAgentOutcome] = useState<SwitchAgentOutcome | null>(null);
  // 「进行中」收纳入口（2026-12-07）：头部图标打开面板，面板行再打开只读弹窗。
  const [runningPanelOpen, setRunningPanelOpen] = useState(false);
  // T755: git 面板入口由 `/api/git/probe` 决定；探测失败 = 没有入口（不给空面板）。
  const [gitProbe, setGitProbe] = useState<GitProbe | null>(null);
  const [gitPanelOpen, setGitPanelOpen] = useState(false);
  /**
   * The header's single tool callback: 文件 / 终端 keep the shell route, Git
   * opens this page's panel (it is a panel, not a new navigation layer).
   */
  const onOpenTool = useCallback(
    (tool: ChatTool | 'git') => {
      if (tool === 'git') {
        setGitPanelOpen(true);
        return;
      }
      openToolRoute?.(tool);
    },
    [openToolRoute],
  );
  const [runningChild, setRunningChild] = useState<SubagentChild | null>(null);
  // §38 收藏：头部入口打开面板；星标状态按消息 id 从 store 读。
  const [favoritesOpen, setFavoritesOpen] = useState(false);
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
  //
  // T698（ADR v2 §5 第 ② 层）：这道门只包住**网络补读**。先无条件
  // `primeSession`（读本地，离线也能命中），`phase !== 'online'` 只决定要不要
  // 发网络请求 —— 离线既不请求，也**不清空** ① 已经 prime 出来的正文。
  useEffect(() => {
    void primeSession(sessionId);
    if (phase !== 'online') return;
    void openSession(sessionId);
  }, [sessionId, epoch, phase, openSession, primeSession]);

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
    setSkillPage(0);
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

  /**
   * 回合态（2026-12-08）：`sendPrompt` 一返回 `sending` 就置 false，而
   * `turn.started` 还要晚到 —— 中间这段由 `pendingTurn` 接力，否则停止按钮会
   * 「闪没」。停止按钮是**回合级**的，不是请求级的。
   */
  const pendingTurn = pendingTurnFor(state, sessionId);
  const running = turnIsRunning({ pendingTurn, sending, status: session?.status });

  /**
   * `/stop` — the composer command's one implementation. A running turn goes
   * through the store's existing `abort(sessionId)` (POST …/abort + §28 queue
   * clear); an idle session only gets a neutral notice and issues no request.
   */
  const stopCommand = useCallback(async () => {
    await runStopCommand({
      running,
      abort: () => abort(sessionId),
      notice: (_notice, key) => setComposerNotice(t(key)),
    });
  }, [abort, running, sessionId]);

  /**
   * `/compact` — fold the older transcript into a summary. The one request is
   * `POST …/compact`; on success the session snapshot is re-read so the header
   * and the compaction count match the daemon. Nothing is ever deleted, so the
   * transcript on screen stays as it was.
   */
  const compactCommand = useCallback(
    async (value: string) => {
      setCompacting(true);
      // The one line in the composer area while the request is in flight.
      setComposerNotice(t('mobile.compact.inProgress'));
      try {
        const outcome = await runCompactCommand({
          text: value,
          sessionId,
          running,
          capable: compactCapable(capabilities),
          client: api,
          notice: (_kind, key, params) => setComposerNotice(t(key, params)),
        });
        if (outcome === 'done') await openSession(sessionId, { fresh: true });
      } finally {
        setCompacting(false);
      }
    },
    [api, capabilities, openSession, running, sessionId],
  );

  /**
   * Header turn-level state (2026-12-07): a streaming message is 模型输出中,
   * otherwise a running session is 回合进行中; idle keeps the session label.
   * The transcript no longer prints per-step progress at all.
   */
  const liveTurn = useMemo(() => turnPhase(messages, session?.status), [messages, session?.status]);
  const hasDraft = text.trim().length > 0;
  const canSend = ready && hasDraft && !uploads.busy;
  const canPick = ready && !uploads.busy && uploads.count < uploads.maxImages;
  /** The `＋` menu (photo library / camera) — closed by every pick and by a full prompt. */
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  useEffect(() => {
    if (!canPick) setAttachMenuOpen(false);
  }, [canPick]);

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
      // A compaction holds the transcript; a second submit would only race it.
      if (compacting) return false;
      // An upload in flight must finish before the prompt goes out: sending a
      // half-prepared attachment set would silently lose the user's pick.
      if (uploads.busy) {
        setComposerNotice(t('mobile.upload.waiting'));
        return false;
      }
      const attachments = uploads.ready;
      if (!value && attachments.length === 0) {
        // Nothing sendable. A failed chip is not a silent drop: say it out
        // loud until the user retries or removes it.
        setComposerNotice(
          uploads.failedCount > 0 ? t('mobile.upload.failedRemain') : '',
        );
        return false;
      }
      // Send what succeeded instead of blocking on a dead upload, but never
      // pretend the failed images went out.
      if (uploads.failedCount > 0) {
        setComposerNotice(t('mobile.upload.partialSend', { count: uploads.failedCount }));
      }
      // `/stop` is local: it ends the turn and never becomes a prompt, even
      // when the `/` menu was dismissed and the text reaches this path.
      if (isStopCommand(value)) {
        textRef.current = '';
        setText('');
        setTrigger(null);
        await stopCommand();
        return false;
      }
      // `/compact` is local too: it folds the transcript and never becomes a
      // prompt, even when the `/` menu was dismissed.
      if (isCompactCommand(value)) {
        textRef.current = '';
        setText('');
        setTrigger(null);
        setHits([]);
        await compactCommand(value);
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
    [sending, compacting, sendPrompt, sessionId, stopCommand, compactCommand, text, uploads],
  );

  /**
   * Stop. ADR-0007 §8: with `prompt.steer` and a draft, the takeover message
   * *breaks* the turn (`delivery:"break"`); with nothing typed it stays today's
   * abort (a break must carry the message that takes over — TUI's Esc does the
   * same). Without the capability it is always the abort.
   */
  const stop = useCallback(async () => {
    // 回合态（2026-12-08）：pending（已提交、回合还没宣布）时也要能停 —— 还没
    // turn 的时候就取消这次请求（后端 404/409 由 store 当「已停止」处理）。
    if (!running) return;
    if (stopAction({ capable: canSteer, hasDraft: text.trim().length > 0 }) === 'break') {
      await send({ delivery: 'break' });
      return;
    }
    setAborting(true);
    await abort(sessionId);
    setAborting(false);
  }, [abort, canSteer, running, send, sessionId, text]);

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
  /**
   * ADR-0006: the daemon steers (`canSteerDaemon`) but this agent does not, so a
   * tap queues instead. Say it before the tap — with a draft the existing hint
   * would otherwise promise a steer that can never land.
   */
  const steerUnavailable = canSteerDaemon && !canSteer && canQueue;
  // The only standing key hint left: mid-turn steer/queue, and only with a
  // draft. It is painted at the tail of the context row, never as its own line.
  // The "this agent cannot steer" line is shown for the whole running turn,
  // because its job is to explain the send *before* the user taps it.
  const steerHint =
    running && hasDraft
      ? composerHintKey({ ...composerInput, steerUnavailable })
      : running && steerUnavailable
        ? 'mobile.steer.unavailableHint'
        : null;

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

  // Focus halo: 2pt indigo ring fades in over 150ms; reduceMotion is an instant
  // swap. Opacity only, so it never triggers a layout pass on the card.
  useEffect(() => {
    const target = inputFocused ? 1 : 0;
    if (reduceMotion) {
      focusRing.setValue(target);
      return;
    }
    Animated.timing(focusRing, {
      toValue: target,
      duration: COMPOSER_FOCUS_MS,
      useNativeDriver: true,
    }).start();
  }, [inputFocused, reduceMotion, focusRing]);

  // One border, four states (`docs/brand/COMPOSER.md` §States): the ladder index
  // is 0 edge / 1 indigo / 2 faint. A colour is not a transform, so the 160ms
  // cross-fade runs on the JS driver; reduced motion snaps instead.
  const borderToneIndex = visual.border === 'brand' ? 1 : visual.border === 'faint' ? 2 : 0;
  const borderColor = borderTone.interpolate({
    inputRange: [0, 1, 2],
    outputRange: [colors.line, colors.indigo, colors.faint],
  });
  useEffect(() => {
    if (reduceMotion) {
      borderTone.setValue(borderToneIndex);
      return;
    }
    Animated.timing(borderTone, {
      toValue: borderToneIndex,
      duration: COMPOSER_BORDER_MS,
      useNativeDriver: false,
    }).start();
  }, [borderToneIndex, reduceMotion, borderTone]);

  // Android cannot animate `elevation` without a relayout, so it stands in for
  // the iOS glow by breathing the border's own alpha (drawn as a colour anim).
  const androidBorder = borderGlow.interpolate({
    inputRange: [COMPOSER_BORDER_GLOW.min, COMPOSER_BORDER_GLOW.max],
    outputRange: [
      withAlpha(colors.indigo, COMPOSER_BORDER_ALPHA.min),
      withAlpha(colors.indigo, COMPOSER_BORDER_ALPHA.max),
    ],
  });
  const dockBorderColor =
    Platform.OS === 'android' && visual.borderBreathe ? androidBorder : borderColor;

  // Running: a 2.4s breath on the border. iOS rides it on `shadowOpacity`
  // (0.10 ↔ 0.24); reduced motion parks both the border and the glow, static.
  useEffect(() => {
    borderGlow.stopAnimation();
    if (!visual.borderBreathe) {
      borderGlow.setValue(COMPOSER_BORDER_GLOW.rest);
      return;
    }
    if (reduceMotion) {
      borderGlow.setValue(COMPOSER_BORDER_GLOW.rest);
      return;
    }
    const half = COMPOSER_BORDER_BREATH_MS / 2;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(borderGlow, {
          toValue: COMPOSER_BORDER_GLOW.max,
          duration: half,
          useNativeDriver: false,
        }),
        Animated.timing(borderGlow, {
          toValue: COMPOSER_BORDER_GLOW.min,
          duration: half,
          useNativeDriver: false,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [visual.borderBreathe, reduceMotion, borderGlow]);

  // The shell's command palette / hardware shortcuts reach this composer
  // through the bus instead of lifting draft text into App state.
  useEffect(
    () =>
      registerChatCommandHandler((command) => {
        // A read-only child view must not be able to send or stop anything.
        if (readOnly) return;
        // The keyboard shortcut runs the same ADR-0007 action as the slot.
        if (command === 'send') {
          runAction(
            composerAction({
              capable: canSteer,
              queueCapable: canQueue,
              running,
              hasDraft,
              longPress: false,
            }),
          );
        } else void stop();
      }),
    [canQueue, canSteer, hasDraft, readOnly, runAction, running, stop],
  );

  // ---------------------------------------------------- completion behaviour
  // 150 ms debounce, same as the web console; a newer keystroke invalidates the
  // older answer through `searchSeq` so a slow response cannot overwrite it.
  // `@sk` / `@skill:` asked for skills alone — do not spend a file search.
  useEffect(() => {
    if (trigger?.kind !== 'at' || !api) return;
    const query = trigger.query.trim();
    if (skillQuery(trigger.query).skillsOnly || !query) {
      setHits([]);
      setSearching(false);
      setSearchFailed(false);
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

  // Skills: one lazy fetch the first time `@` opens the panel. A daemon that
  // predates `/api/skills` (404) or a network failure degrades to files only —
  // no retry, no toast; the panel shows one readable hint instead of a blank.
  useEffect(() => {
    if (trigger?.kind !== 'at' || skillsRequested.current || !api) return;
    skillsRequested.current = true;
    void (async () => {
      try {
        const body = await api.transport.request<{ items: unknown }>(
          'GET',
          '/api/skills',
          undefined,
          { cache: false },
        );
        setSkills(normalizeSkills(body?.items));
      } catch {
        setSkillsFailed(true);
        setSkills([]);
      }
    })();
  }, [trigger?.kind, api]);

  // A new trigger (typing, or clicking into another `@`) rewinds skills paging:
  // `@` → `@sk` → `@skill:xxx` always starts at the first page.
  useEffect(() => {
    setSkillPage(0);
  }, [trigger?.kind, trigger?.start, trigger?.query]);

  const atMenu = useMemo(() => {
    if (!trigger || trigger.kind !== 'at') return null;
    return atMenuRows({
      query: trigger.query,
      files: hits,
      searching,
      searchFailed,
      skills,
      skillsFailed,
      page: skillPage,
      // T1000: pass the subscribed language so `atMenuRows` rebuilds through
      // an explicit translator dependency instead of module-global `t()`.
      lang,
    });
  }, [trigger, hits, searching, searchFailed, skills, skillsFailed, skillPage, lang]);

  const menuRows = useMemo<ComposerRow[]>(() => {
    if (!trigger) return [];
    if (trigger.kind === 'slash') {
      const commands = filterCommands(trigger.query);
      if (commands.length === 0) {
        // One grey line inside the same panel — no separate "unknown command"
        // banner, no empty 210pt block.
        return [
          {
            key: 'hint:none',
            kind: 'hint',
            label: translate(MESSAGES, lang, 'mobile.composer.menu.noCommands'),
          },
        ];
      }
      return commands.map((command) => ({
        key: `cmd:${command.id}`,
        kind: 'command' as const,
        label: command.insert,
        detail: translate(MESSAGES, lang, command.descriptionKey),
        commandId: command.id,
      }));
    }
    // `@`: files + the Skills group, merged by the pure builder (web parity).
    return atMenu?.rows ?? [];
    // T1000: `translate(..., lang, ...)` reads the subscribed language
    // explicitly, so `lang` is a real dependency of this memo.
  }, [trigger, atMenu, lang]);

  /** Reaching the last row appends one more page of ranked skills. */
  const loadMoreSkills = useCallback(() => {
    if (!atMenu?.hasMore) return;
    setSkillPage((page) => page + 1);
  }, [atMenu]);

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

  const insertSkill = useCallback(
    (name: string) => {
      const caret = caretRef.current;
      const live = findTrigger(text, caret) ?? trigger;
      if (!live) return;
      const next = applyCompletion(text, caret, live, skillInsertion(name));
      textRef.current = next.text;
      setText(next.text);
      caretRef.current = next.caret;
      // A pick closes the sheet (the trailing space keeps it shut).
      setTrigger(null);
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
          onOpenNewSession?.();
          break;
        }
        case 'sessions':
          onBack();
          break;
        case 'model': {
          // T818: only the built-in engine has a model picker. Any other agent
          // owns its model, and an echo session has none — say so instead of
          // opening a sheet whose pick the daemon answers with 422.
          const control = sessionModelControl(session, {
            canSwitch: (capabilities ?? []).includes('sessions.model'),
            agentSupportsModel,
          });
          if (control.mode !== 'picker') {
            setComposerNotice(t(control.reasonKey ?? 'mobile.modelSheet.unavailable'));
            break;
          }
          onOpenModel?.();
          break;
        }
        case 'stop':
          await stopCommand();
          break;
        case 'compact':
          await compactCommand('/compact');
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
    [
      onBack,
      onOpenModel,
      onOpenNewSession,
      onOpenTool,
      stopCommand,
      compactCommand,
      session,
      capabilities,
      agentSupportsModel,
    ],
  );

  const pickRow = useCallback(
    (row: ComposerRow) => {
      if (row.kind === 'file' && row.path) {
        insertFile(row.path, row.pathKind ?? 'file');
        return;
      }
      if (row.kind === 'skill' && row.skill) {
        insertSkill(row.skill.name);
        return;
      }
      if (row.kind === 'command' && row.commandId) {
        void runCommand(row.commandId);
      }
    },
    [insertFile, insertSkill, runCommand],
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

  // The bottom band now floats over the transcript: the card and the chrome
  // above it leave the flow and sit at `keyboard.inset` from the pane's bottom.
  // `onBottomLayout` measures the whole band, `onComposerLayout` the card; the
  // list reserves the measured height (+ keyboard) so the newest bubble and the
  // `subagent` / `background` tail rows never hide behind the card.
  const bandHeight = bottomHeight > 0 ? bottomHeight : composerHeight;
  const listBottomInset = transcriptBottomInset({
    bandHeight,
    keyboardInset: keyboard.inset,
  });
  const overlayBottom = overlayBottomInset({ bandHeight, keyboardInset: keyboard.inset });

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
        rows: menuOpen ? menuRows.length : 0,
      }),
    [pane.height, keyboard.inset, topHeight, bottomHeight, menuOpen, menuRows.length],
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
        items: queued.length,
      }),
    [pane.height, keyboard.inset, topHeight, composerHeight, queued.length],
  );

  // A tall approval card must not push the composer under the keyboard: the
  // chrome above the composer scrolls instead. `null` until measured.
  const chromeMax = chromeMaxHeight({
    paneHeight: pane.height,
    keyboardInset: keyboard.inset,
    topHeight,
    composerHeight,
    reserved: queue.queueHeight,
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
  // T1337: per-row share busy flag (disables duplicate taps) + one synchronous
  // in-flight guard so two taps in the same frame cannot both hit /api/share.
  const [shareBusyId, setShareBusyId] = useState<string | null>(null);
  const shareInFlight = useRef(false);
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

  // Files / media / terminal belong to the open session; without one there is
  // nothing for them to act on, so the header renders no tools at all. A
  // read-only sub-session also exposes no tools (terminal is writable).
  const baseToolTabs = chatToolTabs(session !== null);
  const toolTabs =
    readOnly || !gitEntryVisible(gitProbe, ready)
      ? readOnly
        ? []
        : baseToolTabs
      : [...baseToolTabs, GIT_TOOL_TAB];
  // The context strip names the bound agent; the label is the catalogue's when
  // the daemon knows the id, otherwise the raw `sessions.agent` value. It is
  // always rendered — an unknown agent is still context, not an absent row.
  const boundAgent = agentById(agentCatalogue, sessionAgentId(session));
  const agentName = agentLabel(boundAgent) || sessionAgentId(session) || '';
  const currentProjectId = sessionProjectId(session);

  /**
   * A pick in the project sheet. `null` (全部项目) / the current project are
   * no-ops: the sheet is shared with the list filter, but here it rebinds the
   * session's cwd, so only a *different* project asks for confirmation.
   */
  const onPickProject = useCallback(
    (pickedId: string | null) => {
      setProjectSheetOpen(false);
      if (!session || !pickedId || pickedId === sessionProjectId(session)) return;
      const target = projects.find((project) => project.id === pickedId);
      if (!target) return;
      void (async () => {
        const outcome = await runSessionMove({
          sessionId: session.id,
          session,
          project: target,
          capabilities,
          loadRoots: ensureWorkspaceRoots,
          confirm: (message) =>
            new Promise<boolean>((resolve) => {
              Alert.alert(
                t('mobile.context.move.title'),
                message,
                [
                  { text: t('action.cancel'), style: 'cancel', onPress: () => resolve(false) },
                  { text: t('mobile.context.move.confirm'), onPress: () => resolve(true) },
                ],
                { cancelable: true, onDismiss: () => resolve(false) },
              );
            }),
          move: moveSessionToCwd,
          register: registerProjectRoot,
        });
        if (outcome.status === 'cancelled' || outcome.status === 'same') return;
        if (outcome.status !== 'moved') {
          setComposerNotice(outcome.message ?? t('mobile.context.move.failed'));
          return;
        }
        setComposerNotice(t('mobile.context.move.done', { project: target.name }));
      })();
    },
    [
      capabilities,
      ensureWorkspaceRoots,
      moveSessionToCwd,
      projects,
      registerProjectRoot,
      session,
    ],
  );
  const openAgentSwitch = useCallback(() => {
    if (!session) return;
    if (agentChoices.length === 0) {
      Alert.alert(t('mobile.context.agent.title'), t('mobile.context.agent.body'));
      return;
    }
    setAgentOutcome(null);
    setAgentBusy(null);
    setAgentSwitchOpen(true);
  }, [agentChoices.length, session]);

  const pickAgent = useCallback(
    async (agentId: string) => {
      if (!session) return;
      setAgentBusy(agentId);
      setAgentOutcome(null);
      try {
        const outcome = await switchSessionAgent(session.id, agentId);
        if (outcome.ok) {
          setAgentSwitchOpen(false);
          const label = switchAgentLabel(agentCatalogue, agentId);
          setComposerNotice(
            outcome.message ?? t('mobile.context.agent.switched', { agent: label }),
          );
          return;
        }
        // 501 / 422 stay on screen for the sheet to render differently.
        setAgentOutcome(outcome);
      } finally {
        setAgentBusy(null);
      }
    },
    [agentCatalogue, session, switchSessionAgent],
  );

  /** §38: the duplicate of the list screen's entry — open + refresh. */
  const openFavorites = useCallback(() => {
    setFavoritesOpen(true);
    void loadFavorites();
  }, [loadFavorites]);

  /**
   * A snapshot whose session is gone can still be copied, but not jumped to —
   * one readable line instead of a tap that does nothing.
   */
  const jumpToFavorite = useCallback(
    (item: FavoriteTurn) => {
      const target = item.sessionId;
      if (!target || !state.sessions[target]) {
        setComposerNotice(t('mobile.favorites.sessionGone'));
        return;
      }
      setFavoritesOpen(false);
      if (onOpenSession) onOpenSession(target);
      else void openSession(target);
    },
    [onOpenSession, openSession, state.sessions],
  );

  /**
   * §38.2: the star on one message.
   *
   * The turn is self-contained at save time — title / model / time are copied
   * with it, so deleting the session later does not empty the favorite. Copy
   * feedback goes through the composer notice slot (the same place 已复制 lands
   * when the queue toast already owns it).
   */
  const toggleFavorite = useCallback(
    (message: MessageView) => {
      void (async () => {
        if (isFavorited(message.id)) {
          const outcome = await removeFavorite(message.id);
          setComposerNotice(
            outcome.ok
              ? t('mobile.favorites.removed')
              : (outcome.error ?? t('mobile.favorites.error.failed')),
          );
          return;
        }
        const text = messageCopyText(message.parts);
        if (!text) {
          setComposerNotice(t('mobile.favorites.error.invalid'));
          return;
        }
        const outcome = await addFavorite({
          id: message.id,
          text,
          role: message.role,
          sessionId: session?.id ?? sessionId,
          sessionTitle: session?.title ?? null,
          model: typeof session?.model === 'string' ? session.model : null,
          at: message.created_at ?? null,
        });
        setComposerNotice(
          outcome.ok
            ? t('mobile.favorites.added')
            : (outcome.error ?? t('mobile.favorites.error.failed')),
        );
      })();
    },
    [addFavorite, isFavorited, removeFavorite, session, sessionId],
  );

  /**
   * T1337: share one message as a public link.
   *
   * `POST /api/share { session_id, message_id }` rides `api.transport.request`
   * (never TOS directly). On success the shell swaps to the 分享预览 page
   * (`SharePreviewScreen`) — it shows what the recipient will get and owns the
   * system share sheet (top-right), copy and revoke. Failures stay visible as
   * readable copy in the composer notice and an alert; duplicates are refused
   * while a create request is in flight.
   */
  const shareMessage = useCallback(
    (message: MessageView) => {
      if (shareInFlight.current) return;
      if (!api) {
        setComposerNotice(t('mobile.share.error.offline'));
        return;
      }
      shareInFlight.current = true;
      setShareBusyId(message.id);
      void (async () => {
        try {
          const request = shareCreateRequest(sessionId, message.id);
          const raw = await api.transport.request<unknown>(
            request.method,
            request.path,
            request.body,
          );
          const link = parseShareLink(raw);
          if (!link) {
            const text = t('mobile.share.error.invalidResponse');
            setComposerNotice(text);
            Alert.alert(t('mobile.share.failedTitle'), text);
            return;
          }
          // 200 → 分享预览页（壳负责换页；没有壳的宿主（不该有）就停在当前页）。
          onOpenShare?.(link, message.id);
        } catch (error) {
          const text = shareErrorMessage(error);
          setComposerNotice(text);
          Alert.alert(t('mobile.share.failedTitle'), text);
        } finally {
          shareInFlight.current = false;
          setShareBusyId(null);
        }
      })();
    },
    [api, sessionId, onOpenShare],
  );

  return (
    <QuestionHostContext.Provider value={questionHost}>
      <View style={styles.flex} onLayout={onPaneLayout}>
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
            <View style={styles.subtitleRow}>
              {liveTurn === 'idle' ? (
                <Text style={styles.subtitle} numberOfLines={1}>
                  {session ? sessionStatusLabel(session.status) : t('mobile.chat.syncing')}
                </Text>
              ) : (
                <TurnStatus phase={liveTurn} />
              )}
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
                      {compactTools ? null : (
                        <Text style={styles.toolText} numberOfLines={1}>
                          {t(tab.labelKey)}
                        </Text>
                      )}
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
          {/* §38 收藏入口：星标 + 数量。停在 Stop 之前，read-only 子会话不显示
              （那边没有可写的东西）。 */}
          {!readOnly && (favoritesAvailable || favorites.length > 0) ? (
            <Pressable
              onPress={openFavorites}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.favorites.aria', { count: favorites.length })}
              testID="chat-favorites-entry"
              style={({ pressed }) => [styles.favoritesEntry, pressed ? styles.pressed : null]}
            >
              <Text style={styles.favoritesGlyph}>★</Text>
              {favorites.length > 0 ? (
                <View style={styles.favoritesBadge}>
                  <Text style={styles.favoritesBadgeText}>
                    {favorites.length > 99 ? '99+' : favorites.length}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          ) : null}
        </View>

        {replicaNotice ? (
          <View style={styles.replicaNotice} testID="chat-replica-banner">
            <Text style={styles.replicaNoticeTitle} accessibilityRole="text">
              {replicaNotice.title}
            </Text>
            {replicaNotice.truncated ? (
              <Text style={styles.replicaNoticeDetail} testID="chat-replica-truncated">
                {replicaNotice.truncated}
              </Text>
            ) : null}
          </View>
        ) : null}

        <StoreBusyBanner busy={storeBusy} />

        {state.lastError ? (
          <ErrorBanner
            message={state.lastError.message}
            code={state.lastError.code}
            detail={state.lastError.detail}
            capability={state.lastError.capability}
            reason={state.lastError.reason}
            approvalId={state.lastError.approvalId}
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
          extraData={`${lang}|${checkpointSignature}|${steerSignature}|${steerTick}|${loopState?.round ?? 0}|${loopState?.status ?? ''}|${questionSignature}`}
          inverted
          // Design §6.2: the native side keeps the first visible cell pinned
          // while content grows above/below it (inverted ⇒ minIndex 0 is the
          // newest row). Without it iOS/Android re-derive the offset on every
          // streamed delta and the reader is dragged along.
          maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 0 }}
          keyExtractor={(item) => item.key}
          renderItem={({ item }) => {
            if (item.kind === 'loop-divider') {
              const divider = item as LoopDividerBlock;
              return (
                <View style={styles.loopDivider} testID="loop-divider">
                  <View style={styles.loopDividerLine} />
                  <Text style={styles.loopDividerText}>{divider.text}</Text>
                  <View style={styles.loopDividerLine} />
                </View>
              );
            }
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
                    favorited={isFavorited(message.id)}
                    onToggleFavorite={readOnly ? undefined : () => toggleFavorite(message)}
                    onShare={readOnly ? undefined : () => shareMessage(message)}
                    shareBusy={shareBusyId === message.id}
                    sessionHasGuest={sessionHasGuest}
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
              // §40: a run holding the head decision card opens itself — the
              // card is inline, so a folded run would hide the question.
              const head = canQuestions ? headQuestion(state.questions, sessionId) : undefined;
              const headCallId = head?.request.tool_call_id;
              const holdsHead = head
                ? headCallId
                  ? item.partIds.some((partId) => {
                      if (partId === headCallId) return true;
                      const part = runParts.get(partId)?.part;
                      return part ? partCallId(part) === headCallId : false;
                    })
                  : item.partIds.some(
                      (partId) => runParts.get(partId)?.part.tool === 'question',
                    )
                : false;
              return (
                <View>
                  <ToolRunRow
                    parts={entries}
                    durationMs={item.durationMs}
                    reasoningSteps={reasoningSteps}
                    forceOpen={holdsHead}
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
            newestFirst.length === 0
              ? [
                  // 正文区为空时只有占位内容（没有就什么都不画）：容器不居中
                  // 也不撑特定高度，header / 输入框的位置与有正文时一致。
                  styles.emptyContainer,
                  { paddingBottom: listBottomInset },
                ]
              : // `inverted`: the content container's *top* padding is the gap the
                // reader sees under the newest message, so the floating card's
                // height is reserved there (the `paddingBottom` end is history).
                [styles.listContainer, { paddingTop: listBottomInset }]
          }
          onContentSizeChange={onContentSizeChange}
          onScroll={onScroll}
          // `scrollToIndex` (吸底条 / 决策卡输入框聚焦) 目标行还没测量时先滚到
          // 估算位置，再在下一帧重试精确滚动 —— 绝不因为一次失败把用户卡住。
          onScrollToIndexFailed={({ index, averageItemLength }) => {
            listRef.current?.scrollToOffset({
              offset: index * Math.max(averageItemLength, 1),
              animated: true,
            });
            const timer = setTimeout(
              () => listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.5 }),
              250,
            );
            questionScrollTimers.current.push(timer);
          }}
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
            emptyKind === 'loading' ? (
              // 2026-12-12（T754）：第六态是**安静等待**——本地正文先行（T698），
              // 这里只剩「网络这一页还在路上」。用户明确要求本地数据加载不做骨架，
              // 所以不画假气泡、不说「还没有消息」、也不做整屏淡入：正文区留空，
              // header 与输入框照常渲染、可交互。
              undefined
            ) : emptyKind === 'empty' ? (
              <View style={styles.empty} testID="chat-empty">
                <Text style={styles.emptyText}>{t('empty.messages')}</Text>
              </View>
            ) : emptyKind === 'wait-ready' ? (
              // 连接态提示：未连接时才有，保留原语义（不是历史加载态）。
              <View style={styles.empty} testID="chat-wait-ready">
                <Text style={styles.emptyText}>{t('mobile.chat.waitReady')}</Text>
              </View>
            ) : emptyKind === 'failed' ? (
              // ADR §7.4：失败不再画骨架条，只留一行 muted 文案 + 重试。
              <View style={styles.empty} testID="chat-first-frame-failed">
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void openSession(sessionId, { fresh: true })}
                >
                  <Text style={styles.emptyText}>
                    {firstFrameState?.message ?? t('mobile.chat.firstFrame.failed')}
                  </Text>
                </Pressable>
              </View>
            ) : emptyKind === 'stalled' ? (
              // 4 s 到点仍未落地：同一行文案 + 重试（先清在途，再发 1 个请求）。
              <View style={styles.empty} testID="chat-first-frame-stalled">
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void openSession(sessionId, { fresh: true })}
                >
                  <Text style={styles.emptyText}>{t('mobile.chat.firstFrame.stalled')}</Text>
                </Pressable>
              </View>
            ) : undefined
          }
        />
        {/* T1376: bottom-left floating entry, above the composer band (never
            inside it). Hidden when both counts are zero. */}
        <View
          pointerEvents="box-none"
          style={[styles.runningPillWrap, { bottom: overlayBottom }]}
        >
          <RunningPill
            subagents={runningCounts.subagents}
            jobs={runningCounts.jobs}
            onPress={() => setRunningPanelOpen(true)}
          />
        </View>
        <Animated.View
          pointerEvents={jumpVisible ? 'auto' : 'none'}
          style={[styles.jumpWrap, { opacity: jumpOpacity, bottom: overlayBottom }]}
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
        // The band floats, so the sheet has to be lifted off the pane's bottom
        // edge by the same reserve the transcript uses — otherwise the card
        // would paint over the last visible row.
        <View style={{ marginBottom: overlayBottom }}>
          <ComposerMenu
            title={
              trigger?.kind === 'slash'
                ? t('mobile.composer.menu.commands')
                : atMenu?.skillsOnly
                  ? t('mobile.composer.menu.groupSkills')
                  : t('mobile.composer.menu.files')
            }
            rows={menuRows}
            onPick={pickRow}
            onLoadMore={loadMoreSkills}
            maxHeight={stack.menuMaxHeight}
            width={sheetWidth}
          />
        </View>
      ) : null}

      {/* Design §6.3 (third pass): reasoning lives inside its own message
          (`PartRow`); the transcript runs behind the floating band from here. */}

      {/* Everything below the transcript, measured as one band: the sheet is
          sized from what this band and the header leave over. A read-only child
          view has no composer at all: no send, no stop, no approvals. */}
      {readOnly ? null : (
        <View
          // Floats over the transcript: raised by the keyboard, the page
          // background shows around the rounded card, and `listBottomInset`
          // reserves the measured height so no row hides behind it.
          style={[styles.bottomBand, { bottom: keyboard.inset }]}
          onLayout={onBottomLayout}
        >
          <ScrollView
            // Approval cards / relay notice can be tall; they scroll instead of
            // pushing the composer off screen (SE + keyboard is the tight case).
            style={chromeMax === null ? undefined : { maxHeight: chromeMax }}
            keyboardShouldPersistTaps="always"
            bounces={false}
          >
            <QuestionDock />
            <PermissionBar
              requests={permissions}
              onResolve={resolvePermission}
              flash={permissionFlash}
              actorRole={actorRole}
              transport={transport}
              effectiveSource={effective?.source ?? null}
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

          {/* T826 — 回声会话：一句常驻说明（发之前是「不会有回复」，发之后是
              「消息已送出，主机需要开启模型回复」）。不是错误样式，也不可关闭：
              它是这条会话的规则，不是一个偶发通知。 */}
          {echoNotice && !readOnly ? (
            <View style={styles.echoNotice} testID="chat-echo-notice">
              <Text style={styles.echoNoticeText}>{echoNotice}</Text>
            </View>
          ) : null}

          {/* §28: one compact line per waiting prompt, above the composer. */}
          <QueueBar
            items={queued}
            maxHeight={queue.queueHeight}
            rowsHeight={queue.rowsMaxHeight}
            width={frame.cardWidth}
            onPromote={(queueId) => void promoteQueued(sessionId, queueId)}
            onRemove={(queueId) => void removeQueued(sessionId, queueId)}
          />

          <View style={[styles.dockWrap, { width: frame.cardWidth, marginBottom: frame.bottom }]}>
            {/* Far/ambient shadow layer: a wider, fainter halo behind the key
                light so the card reads as lifted off the page, not just tinted. */}
            <View
              pointerEvents="none"
              style={[styles.shadowLayer, composerShadow(resolved, 'far')]}
            />
            {/* Running glow: one border breathing at 2.4s. iOS gets an indigo
                shadow (`shadowOpacity` 0.10 ↔ 0.24); Android animates the
                border's alpha instead, because `elevation` cannot breathe
                without a relayout. Hidden entirely at rest. */}
            {visual.borderBreathe ? (
              <Animated.View
                pointerEvents="none"
                testID="composer-glow"
                style={[
                  styles.shadowLayer,
                  Platform.OS === 'ios'
                    ? {
                        shadowColor: colors.indigo,
                        shadowOffset: { width: 0, height: 0 },
                        shadowRadius: COMPOSER_BORDER_GLOW_RADIUS,
                        shadowOpacity: borderGlow,
                      }
                    : null,
                ]}
              />
            ) : null}
            <Animated.View
              onLayout={onComposerLayout}
              accessibilityLabel={t('mobile.composer.aria')}
              testID="composer-dock"
              style={[
                styles.dock,
                composerShadow(resolved),
                {
                  // One border, all four sides: edge / indigo / faint, 160ms.
                  borderColor: dockBorderColor,
                },
              ]}
            >
              {/* Dark surfaces swallow a shadow, so depth comes from a 1px inner
                  top highlight instead (rgba white 6%). */}
              {resolved === 'dark' ? (
                <View pointerEvents="none" testID="dock-highlight" style={styles.topHighlight} />
              ) : null}
              {/* 2pt indigo ring on focus, drawn outside the box so nothing
                  shifts; opacity fades over 150ms (instant under reduceMotion). */}
              <Animated.View
                pointerEvents="none"
                testID="composer-focus-ring"
                style={[styles.focusRing, { borderColor: colors.indigo, opacity: focusRing }]}
              />
              {/* Padding belongs to the input block, not the card: the context
                row below keeps its own 14pt insets so its divider lines up with
                the input's text column. */}
              <View style={styles.inputBlock} testID="composer-input-block">
                {attachMenuOpen ? (
                  // `＋` opens this two-row panel in flow (library / camera);
                  // both entries spend the same `maxImages` slots.
                  <AttachMenu
                    limitLabel={uploads.limitLabel}
                    onPickLibrary={() => {
                      setAttachMenuOpen(false);
                      void uploads.pick();
                    }}
                    onTakePhoto={() => {
                      setAttachMenuOpen(false);
                      void uploads.takePhoto();
                    }}
                  />
                ) : null}
                {/* docs/UPLOADS.md: picked images sit as chips above the input, with
              the transport's limit (`4 × 10 MiB` / `2 × 1.5 MiB`) visible. */}
                <AttachmentChips api={uploads} />

                {/* One row: `＋` attach, the editable line, `↑` priority send,
                  `↵` send. The old label/hint line is gone; the steer hint
                  (only while a turn runs with a draft) sits in the context row. */}
                <View style={styles.inputRow}>
                  <Pressable
                    onPress={() => setAttachMenuOpen((open) => !open)}
                    disabled={!canPick}
                    accessibilityRole="button"
                    accessibilityLabel={t('mobile.upload.add')}
                    accessibilityHint={t('mobile.upload.addHint', { limit: uploads.limitLabel })}
                    accessibilityState={{ expanded: attachMenuOpen }}
                    testID="composer-attach"
                    hitSlop={COMPOSER_ATTACH_HIT_SLOP}
                    style={({ pressed }) => [
                      styles.attach,
                      !canPick ? styles.attachDisabled : null,
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    <Text
                      style={[styles.attachGlyph, !canPick ? styles.attachGlyphDisabled : null]}
                    >
                      ＋
                    </Text>
                  </Pressable>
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
                  {/* `↑` priority send, inline: it used to share the label row
                      that is now gone (tap = priority; long-press on send is the
                      queue escape hatch). */}
                  {visual.state === 'offline' ? null : (
                    <Pressable
                      onPress={() =>
                        void send({
                          priority: true,
                          delivery: canQueue && running ? 'queue' : undefined,
                        })
                      }
                      disabled={!canSend || sending || compacting}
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
                  {/* One 44×44 slot. Without `prompt.steer` this is today's ladder
                (empty = dim outline, draft = brand `↵`, running = `■` stop).
                ADR-0007 §8: while a turn runs, a tap *steers* when there is a
                draft (`↵`), a hold forces `delivery:"queue"`, and the `■`
                (empty draft) / the header Stop break the turn. */}
                  <Pressable
                    onPress={() =>
                      runAction(
                        composerAction({
                          capable: canSteer,
                          queueCapable: canQueue,
                          running,
                          hasDraft,
                          longPress: false,
                        }),
                      )
                    }
                    // Long-press: ↑ on idle, `delivery:"queue"` while a turn runs.
                    onLongPress={() => {
                      const action = composerAction({
                        capable: canSteer,
                        queueCapable: canQueue,
                        running,
                        hasDraft,
                        longPress: true,
                      });
                      if (action === 'abort') return;
                      if (running) longPressBuzz();
                      runAction(action);
                    }}
                    disabled={running ? aborting || sending : !canSend || sending || compacting}
                    accessibilityRole="button"
                    accessibilityLabel={t(
                      sendActionLabelKey({ capable: canSteer, running, hasDraft }),
                    )}
                    accessibilityHint={
                      running && canSteer && hasDraft ? t('mobile.steer.hint') : undefined
                    }
                    testID="composer-send"
                    hitSlop={COMPOSER_SEND_HIT_SLOP}
                    style={({ pressed }) => [
                      styles.send,
                      visual.tone === 'dim' ? styles.sendIdle : null,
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

              {/* Project · path · agent · model — same card, one 1px rule above,
                horizontal scroll + one truncating line per chip so 390pt never
                squeezes. The transcript sits behind this band and never
                measures it. */}
              <ContextBar
                leading={
                  <LoopChip
                    capabilities={capabilities}
                    sessionId={session?.id ?? ''}
                    api={api}
                    loop={loopState}
                    onChange={(next) => session && setLoop(session.id, next)}
                  />
                }
                capabilities={capabilities}
                transport={transport}
                effective={effective}
                session={session}
                projects={projects}
                selectedProjectId={selectedProjectId}
                agentLabel={agentName}
                agentSupportsModel={agentSupportsModel}
                onOpenProjects={() => setProjectSheetOpen(true)}
                onOpenModel={onOpenModel}
                onAgentPress={openAgentSwitch}
                hint={steerHint ? t(steerHint) : null}
              />
            </Animated.View>
          </View>
        </View>
      )}

      {/* §28 toast: "cleared N queued prompts" / "queue action failed". Docks
          just above the floating band, keyboard lift included. */}
      {queueNotice ? (
        <Pressable
          onPress={clearNotice}
          accessibilityRole="alert"
          testID="queue-toast"
          style={[styles.toast, { bottom: overlayBottom }]}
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
          style={[styles.toast, { bottom: overlayBottom + (queueNotice ? COPY_TOAST_LIFT : 0) }]}
        >
          <Text style={styles.toastText} numberOfLines={2}>
            {copyNotice}
          </Text>
        </Pressable>
      ) : null}

      {/* T755: git 面板。入口只在 probe 回答「仓库根目录」时出现；面板本身
          每次打开读一次 status，关闭即停，没有定时器。 */}
      <GitPanel
        visible={gitPanelOpen}
        sessionId={sessionId}
        client={api}
        onClose={() => setGitPanelOpen(false)}
      />

      {/* 「进行中」收纳面板（2026-12-07）：两段未结束项 + 手动结束；可见时 2 s
          刷新一次，关闭即停。子代理行点开只读内容弹窗（面板先收起）。 */}
      <RunningPanel
        visible={runningPanelOpen}
        sessionId={sessionId}
        client={api}
        capabilities={capabilities}
        subagentsSupported={agentSupportsSubagents}
        jobsSupported={agentSupportsJobs}
        jobs={jobs}
        // T1381: the open session's 2 s `/children` pull feeds the panel too;
        // its own poll stays for immediate post-abort refresh.
        liveChildren={fetchedChildren}
        onRefreshJobs={() => void loadJobs(sessionId)}
        onClose={() => setRunningPanelOpen(false)}
        onOpenChild={(child) => {
          // One native modal at a time (iOS presents from the root VC): close
          // the sheet, show the child, and put the sheet back on close.
          setRunningPanelOpen(false);
          setRunningChild(child);
        }}
      />

      {/* 子代理内容：全屏只读 transcript，`getSnapshot` 按需拉（不写 store）。 */}
      <SubagentModal
        visible={runningChild !== null}
        child={runningChild}
        client={api}
        onClose={() => {
          setRunningChild(null);
          setRunningPanelOpen(true);
        }}
      />

      {/* §38 收藏面板：与列表页同一个组件；点行打开对应会话。 */}
      <FavoritesSheet
        visible={favoritesOpen}
        onClose={() => setFavoritesOpen(false)}
        items={favorites}
        loading={favoritesLoading}
        available={favoritesAvailable}
        onJump={jumpToFavorite}
        onRemove={removeFavorite}
        onClear={clearFavorites}
      />

      {/* Reuses the list's sheet (same rows / grouping). Picking another
          project confirms, then PATCHes this session's `cwd`; 全部项目 and the
          current project are no-ops here. T818: never mounted without
          `projects.select` / on an echo session. */}
      {session && sessionShowsProject(session, capabilities, transport, effective) ? (
        <ProjectFilterSheet
          visible={projectSheetOpen}
          onClose={() => setProjectSheetOpen(false)}
          projects={projects}
          selected={currentProjectId}
          onSelect={onPickProject}
        />
      ) : null}

      {/* T1091 — session agent switch: 501 says unsupported with no controls;
          422 lists the catalogue's other agents as one-click picks. */}
      {session ? (
        <AgentSwitchSheet
          visible={agentSwitchOpen}
          choices={agentChoices}
          outcome={agentOutcome}
          busy={agentBusy}
          onClose={() => {
            setAgentSwitchOpen(false);
            setAgentOutcome(null);
          }}
          onPick={(id) => void pickAgent(id)}
        />
      ) : null}
      </View>
    </QuestionHostContext.Provider>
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
      // 6 instead of 8: the row now also carries the running pill, and the
      // tools keep priority on a 390 pt phone with an English UI.
      gap: 6,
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
    subtitle: {
      flexShrink: 1,
      fontSize: 11,
      color: colors.faint,
    },
    tools: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginLeft: 'auto',
      // Yield to the status word + pill before anything is clipped.
      flexShrink: 1,
    },
    toolButton: {
      flexDirection: 'row',
      alignItems: 'center',
      flexShrink: 1,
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
      flexShrink: 1,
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
    // §38 收藏入口（头部右侧，Stop 之前）：星标 + 数量徽标。
    favoritesEntry: {
      flexShrink: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      minHeight: 30,
      paddingHorizontal: 6,
      borderRadius: radius.md,
    },
    favoritesGlyph: {
      fontSize: 15,
      color: colors.indigoText,
    },
    favoritesBadge: {
      minWidth: 16,
      paddingHorizontal: 4,
      paddingVertical: 1,
      borderRadius: 8,
      alignItems: 'center',
      backgroundColor: colors.indigo,
    },
    favoritesBadgeText: {
      fontSize: 10,
      fontWeight: '700',
      color: '#FFFFFF',
    },
    pressed: {
      opacity: 0.65,
    },
    listWrap: {
      flex: 1,
    },
    // `/loop`: the round separator — a hairline with the round label, never a
    // bubble (a synthetic prompt must not read as a user message).
    loopDivider: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      marginTop: spacing.md,
      marginBottom: spacing.xs,
    },
    loopDividerLine: {
      flex: 1,
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.line,
    },
    loopDividerText: {
      color: colors.faint,
      fontSize: 11,
      fontFamily: mono,
    },
    listContainer: {
      // `paddingTop` (the visual bottom of an inverted list) is the measured
      // card reserve, applied inline; this is the history end.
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
    runningPillWrap: {
      position: 'absolute',
      left: spacing.md,
      bottom: spacing.md,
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
    /* T730 parity: the local-copy banner (never an alert — nothing failed). */
    replicaNotice: {
      marginHorizontal: spacing.md,
      marginBottom: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.lineStrong,
      backgroundColor: colors.elevated,
    },
    replicaNoticeTitle: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.text,
    },
    replicaNoticeDetail: {
      marginTop: 2,
      fontSize: 11,
      color: colors.faint,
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
    echoNotice: {
      marginHorizontal: spacing.md,
      marginBottom: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: colors.selected,
    },
    echoNoticeText: {
      fontSize: 12,
      lineHeight: 17,
      color: colors.muted,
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
    dockWrap: {
      // Holds the card plus its two shadow layers; margins live here so the
      // measured card height stays free of the bottom gap.
      alignSelf: 'center',
    },
    shadowLayer: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      borderRadius: COMPOSER_CARD_RADIUS,
      backgroundColor: colors.surface,
    },
    dock: {
      // One floating card: 22pt radius, one 1px border on **all four sides**
      // (edge → indigo → faint, painted from the state ladder), 14/14/10
      // padding on the input block only (the context row keeps its own 14pt
      // insets). Centred by the wrapper's width, never touching a screen edge.
      borderRadius: COMPOSER_CARD_RADIUS,
      borderWidth: COMPOSER_CARD_BORDER,
      borderColor: colors.line,
      backgroundColor: colors.surface,
    },
    topHighlight: {
      position: 'absolute',
      top: COMPOSER_CARD_BORDER,
      left: COMPOSER_CARD_RADIUS,
      right: COMPOSER_CARD_RADIUS,
      height: 1,
      borderRadius: 1,
      backgroundColor: 'rgba(255,255,255,0.06)',
    },
    focusRing: {
      position: 'absolute',
      top: -COMPOSER_FOCUS_RING,
      left: -COMPOSER_FOCUS_RING,
      right: -COMPOSER_FOCUS_RING,
      bottom: -COMPOSER_FOCUS_RING,
      borderWidth: COMPOSER_FOCUS_RING,
      borderRadius: COMPOSER_CARD_RADIUS + COMPOSER_FOCUS_RING,
    },
    inputBlock: {
      paddingTop: COMPOSER_CARD_PAD_TOP,
      paddingHorizontal: COMPOSER_CARD_PAD_H,
      paddingBottom: COMPOSER_CONTEXT_GAP,
    },
    bottomBand: {
      position: 'absolute',
      left: 0,
      right: 0,
    },
    attach: {
      width: COMPOSER_ATTACH_HEIGHT,
      height: COMPOSER_ATTACH_HEIGHT,
      alignItems: 'center',
      justifyContent: 'center',
    },
    attachDisabled: {
      opacity: 0.6,
    },
    attachGlyph: {
      fontSize: 15,
      fontWeight: '700',
      color: colors.indigoText,
    },
    attachGlyphDisabled: {
      color: colors.faint,
    },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: COMPOSER_ROW_GAP,
    },
    input: {
      flex: 1,
      // 1–8 lines at 15.5 / 1.45, then the TextInput scrolls. The explicit
      // lineHeight keeps a zh/en mix from jumping line heights.
      maxHeight: COMPOSER_INPUT_MAX_HEIGHT,
      minHeight: COMPOSER_SEND_SIZE,
      paddingHorizontal: 0,
      paddingTop: COMPOSER_INPUT_PAD_V,
      paddingBottom: COMPOSER_INPUT_PAD_V,
      fontSize: COMPOSER_INPUT_FONT_SIZE,
      lineHeight: COMPOSER_INPUT_LINE_HEIGHT,
      color: colors.text,
    },
    send: {
      width: COMPOSER_SEND_SIZE,
      height: COMPOSER_SEND_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
      // A 32pt circle: filled indigo when sendable, a hairline ghost when not.
      borderRadius: COMPOSER_SEND_RADIUS,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.line,
      backgroundColor: 'transparent',
    },
    sendIdle: {
      borderColor: colors.line,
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
      // 17pt `↵` centred in the 32pt circle; the `■` reads at the same size.
      fontSize: 17,
      lineHeight: 20,
      textAlign: 'center',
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
      borderRadius: COMPOSER_INNER_RADIUS,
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
