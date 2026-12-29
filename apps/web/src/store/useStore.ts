/**
 * Single zustand store for the console.
 *
 * Everything on screen is derived from `DataState` (see ./events.ts), which is
 * fed exclusively by protocol events + REST snapshots. All wire logic lives in
 * `@nini/sdk-ts`; the store only knows `NiniClient`.
 */

import { isNonCoreAgentRow, type AgentClassMap } from '@nini/client-data';
import { create } from 'zustand';

import {
  createStoreBusyHooks,
  NiniApiError,
  NiniClient,
  clearClientToken,
  connectionScope,
  createClient,
  createSessionForAgent,
  isAbortError,
  listAgents,
  requestStats,
  saveConnection,
  type ConnectionConfig,
  type ConnectionMode,
  type EventOptions,
  type RelayHooks,
  type StoreBusyNoticeState,
} from '../lib/api';
import { t } from '../lib/i18n';
import {
  buildAgentCreateBody,
  canManageAgents,
  fetchAgentPresets,
  performAgentCreate,
  performAgentRemove,
  type AgentAddOutcome,
  type AgentCreateInput,
  type AgentPresetCatalogue,
  type AgentRemoveOutcome,
} from '../lib/agentAdd';
import { toAgentClasses } from '../lib/agentClasses';
import { hasAgentHistoryCapability } from '../lib/agentHistory';
import {
  agentState,
  authUrlFromError,
  defaultAgentId,
  isMultiAgent,
  needsAgentCatalogue,
  type AgentCatalogue,
  type AgentInfo,
} from '../lib/agents';
import {
  imageUnsupportedCopy,
  permissionDeniedFromError,
  promptBusyCopy,
  serviceErrorText,
} from '../lib/errorCopy';
import { engineChoices, selectedEngineChoice } from '../lib/engine';
import { historyFailureText, sessionGoneCopy } from '../lib/localStateUi';
import { failureToast } from '../lib/feedback';
import { MockTransport } from '../lib/mock';
import {
  parseMessagePage,
  parseSession,
  parseSnapshot,
  rec,
  str,
  type SessionsPage,
} from '../lib/parse';
import { buildPermissionBody } from '../lib/permissionScope';
import {
  classifyQuestionError,
  hasQuestionCapability,
  mergePendingQuestions,
  parseQuestionList,
  parseQuestionSubmit,
  resolveQuestion,
} from '../lib/question';
import {
  canSelectProject,
  createProjectFailureCopy,
  createProjectValue,
  hasProjectsCapability,
  isProjectGone,
  isProjectsUnsupported,
  listSessionsFor,
  parseProjects,
  projectQueryValue,
  readSelectedProject,
  writeSelectedProject,
  type ProjectEntry,
} from '../lib/projects';
import { hasShellBackground, parseShellJobs } from '../lib/shellJobs';
import { canCreateSession } from '../lib/sessionCreate';
import {
  agentFilterChosenAll,
  canUseAgentFilter,
  clearAgentFilter,
  defaultAgentFilter,
  effectiveAgentFilter,
  isAgentGone,
  readAgentFilter,
  writeAgentFilter,
} from '../lib/sessionAgentFilter';
import {
  addedProjectToast,
  addProjectFailure,
  hasWorkspacesCapability,
  parseRegisteredRoot,
  workspaceRequestBody,
  type ProjectAddOutcome,
} from '../lib/projectAdd';
import { mergeModels } from '../lib/providerSetup';
import {
  FAVORITES_LIMIT,
  loadFavorites,
  saveFavorites,
  toggleFavorite as toggleFavoriteTurn,
  type FavoriteTurn,
} from '../lib/favorites';
import {
  applyFavoritesPlan,
  bySavedAtDesc,
  favoriteLimitHintDue,
  favoriteReadFailureCopy,
  favoriteRequestBody,
  favoriteWriteFailureCopy,
  favoritesBackend,
  mergeFavorites,
  parseFavoriteCreated,
  parseFavoriteRemoved,
  parseFavoritesEvent,
  parseFavoritesList,
  planFavoritesEvent,
  readFavoritesRemote,
  runFavoritesMigration,
  writeFavoritesRemote,
  type FavoritesPort,
} from '../lib/favoritesApi';
import {
  gitProbeOpenable,
  parseGitCommit,
  parseGitLog,
  parseGitProbe,
  parseGitStatus,
  parseGitWorktrees,
  type GitCommitDetail,
  type GitLogEntry,
  type GitProbe,
  type GitStatus,
  type GitWorktreeList,
} from '../lib/gitPanel';
import { isSessionGoneError } from '../lib/sessionDelete';
import {
  applyPinIntent,
  applyPinPage,
  insertByUpdatedAt,
  reconcilePinList,
  type PinLists,
  type PinPageResult,
} from '../lib/sessionPin';
import {
  historyToLocalWrite,
  localBundleToHistory,
  localSessionRowsToList,
} from '../lib/localRead';
import {
  isAllSessionsScope,
  pruneListToScope,
  scopeKeyOf,
  sessionInScope,
  type SessionListScope,
} from '../lib/sessionScope';
import {
  dedupeLocalHits,
  emptyLocalSearchState,
  groupLocalHits,
  parseRemoteSearch,
  type LocalSearchState,
} from '../lib/localSearch';
import {
  localBootControl,
  localRead,
  localWrite,
  publishLocalFrame,
  type LocalReadProvider,
  type LocalWriteProvider,
} from '../lib/localTap';
import { rememberServerId } from '../lib/localServerId';
import { saveRetention, syncPolicyInput, type RetentionSaveResult } from '../lib/retentionSetting';
import { parseCacheCap, saveCacheCap, type CacheSaveResult } from '../lib/cacheSetting';
import {
  clearSessionSnapshot,
  loadSessionSnapshot,
  saveSessionSnapshot,
  sessionSnapshotScope,
} from '../lib/sessionSnapshot';
import { resyncNotice } from '../lib/resyncNotice';
import { offlineFallbackEligible } from '../lib/offlineFallback';
import { publishShadowFrame } from '../lib/shadowTap';
import { useLoopStore } from './loop';
import {
  moveFailureMessage,
  moveSessionOnServer,
  parseWorkspaceRoots,
  type WorkspaceRoots,
} from '../lib/contextBar';
import {
  modelSwitchFailureMessage,
  normalizeModelRef,
  switchSessionModelOnServer,
} from '../lib/sessionModel';
import {
  switchAgentFailure,
  switchSessionAgentOnServer,
  type SwitchAgentOutcome,
} from '../lib/sessionAgent';
import {
  normalizeSessionTitle,
  renameFailureMessage,
  renameSessionOnServer,
  withSessionTitle,
} from '../lib/sessionRename';
import {
  applyQueueOrder,
  insertQueueItem,
  isQueueFull,
  isQueueItemGone,
  normalizeQueue,
  parsePromptResponse,
  parseQueueItems,
  queueNeedsReconcile,
  QUEUE_MAX,
} from '../lib/queue';
import { EMPTY_CONSOLE_LOG, mergeItems, type ConsoleLogRecord } from '../lib/consoleLog';
import {
  compactPath,
  compactRequestBody,
  parseCompaction,
  parseCompactResult,
  preserveCompaction,
  type CompactResult,
} from '../lib/compact';
import type { PromptAttachment } from '../lib/upload';
import {
  opensTurn,
  PENDING_TURN_TIMEOUT_MS,
  preserveRunningOnStaleSnapshot,
} from '../lib/pendingTurn';
import { buildPromptBody, type Delivery } from '../lib/steer';
import type {
  ConnState,
  Decision,
  Message,
  NiniEvent,
  Part,
  PermissionScope,
  ProviderActionResult,
  ProviderCatalogue,
  ProviderCreatePayload,
  ProviderDeleteResult,
  ProviderInfo,
  ProviderPreset,
  ProviderTestResult,
  ProviderUpdatePayload,
  QueueItem,
  SelectModelResult,
  Session,
  SessionSnapshot,
} from '../lib/types';
import {
  applyEvents,
  forgetSession,
  mergeHistory,
  optimisticPartId,
  toast,
  type DataState,
  type HistoryPage,
  type ImageNotice,
  type ToastKind,
} from './events';
import {
  OUTBOUND_STALE_AFTER_MS,
  createOutboundMessage,
  incomingFrames,
  insertOutboundRow,
  newLocalMessageId,
  outboundLocalRows,
  reconcileIncoming,
  removeOutboundRow,
  renameOutboundRow,
  restoreOutboundRows,
  updateOutboundRow,
  type OutboundMessage,
  type OutboundStatus,
} from './outbound';

export type Mode = 'live' | 'mock';

/**
 * How a `sendPrompt` attempt ended (contract §28 aware):
 * - `sent`   — a turn started now (`200`);
 * - `queued` — the prompt joined the busy session's FIFO (`202`);
 * - `busy`   — an older service refused it (`409 session_busy`, banner shown);
 * - `queue-full` — the FIFO is full (`429`); the composer keeps the draft;
 * - `failed` — anything else (toast shown).
 */
export type SendOutcome = 'sent' | 'queued' | 'busy' | 'queue-full' | 'failed';

/** Delete outcome; `result` is the contract §26 body (fallback model included). */
export interface ProviderDeleteOutcome {
  ok: boolean;
  result?: ProviderDeleteResult;
  code?: string;
}

/** Outcome of deleting a session (a 404 still counts as deleted). */
export interface DeleteSessionOutcome {
  ok: boolean;
  code?: string;
  message?: string;
}

/** Contract §35 rename result: the dialog keeps the readable line in place. */
export interface SessionRenameOutcome {
  ok: boolean;
  code?: string;
  message?: string;
}

/** Contract §35.5 model switch: the picker closes only on `ok`. */
export interface SessionModelOutcome {
  ok: boolean;
  code?: string;
  message?: string;
}

interface StreamHandle {
  close(): void;
}

/** Relay-only callbacks; `onStatus`/`onHello` are wired in `startEvents`. */
type StreamHooks = Pick<EventOptions, 'onFatal' | 'onMachine' | 'onHello' | 'onError'>;

/** T696 §7.2: one session's first-frame clock (`stalled` is set by the store). */
export interface FirstFrameClock {
  startedAt: number;
  stalled: boolean;
}

export interface WebStore extends DataState {
  /** The SDK client (direct, relay or mock transport under the hood). */
  transport: NiniClient | null;
  stream: StreamHandle | null;
  mode: Mode | null;
  /** How the live console reached the service — `direct` (HTTP/WS) or `relay`. */
  connectionMode: ConnectionMode | null;
  /**
   * Direct-mode upload coordinates for `POST /api/uploads` and the transcript's
   * `<img src>`. `null` in relay mode (images travel as base64 inside the
   * prompt) and in mock mode.
   */
  uploadBaseUrl: string | null;
  uploadToken: string | null;
  /** Machine id the relay routed us to (relay mode only). */
  relayMachine?: string;
  status: ConnState;
  statusDetail?: string;
  /**
   * T731 — 「正在切换到 <host>」的人话标签（`null` = 没有在切换）。
   *
   * 切到另一台是一次**真的**重建连接（`bootstrap`：关旧 stream/transport → 连新的），
   * 那段时间控制台整屏变成 boot 骨架。用户必须能分辨「这是我刚才点的那一下」和
   * 「掉线/重连」；骨架文案因此读这个字段（`App.tsx → Connecting`）。
   * 只由 `lib/federatedOpen.switchTo` 经 `setSwitchTarget` 摆放，成功/失败/取消都清空。
   */
  switchTarget: string | null;
  setSwitchTarget(label: string | null): void;
  error?: string;
  /** Stable error code (`unauthorized`, `invalid_code`, …) for copy lookup. */
  errorCode?: string;
  /**
   * True once the first bootstrap finished. `connecting` before that is a cold
   * start (spinner); a later one is a reconnect/rebuild and must not tear the
   * console down (that would remount the terminal, refetch the tree, …).
   */
  booted: boolean;
  /**
   * P1 desktop/Web offline read-only mode: a cold start whose bootstrap failed
   * (`/api/info` unreachable) while the local layer has at least one cached
   * session row. `status` stays `'error'` and `transport` stays `null`, but the
   * console renders the local list/body instead of the connect form, and every
   * write is refused by the existing `!transport` guards. Never set on a live
   * connection that merely dropped later (`reconnecting` keeps the console).
   */
  offline: boolean;
  /**
   * Retry the last live connection from offline mode. Re-runs
   * {@link connectLive} with the stored config: success leaves `offline`
   * `false` and merges the local list with the network page; another failure
   * stays offline. Only ever triggered by an explicit user action (no retry
   * loop).
   */
  retryOffline(): Promise<void>;
  /** Page visibility. `false` means: no WS, no timers, no new requests. */
  visible: boolean;
  /**
   * 决策卡的「重开入口」→ 内联卡片的一条指令：每点一次重开，`tick` +1，卡片
   * 收到新 tick 就展开自己并滚到视野里。只放 UI 意图，不放任何卡片内容。
   */
  questionExpand: { id: string; tick: number } | null;
  /**
   * T1147 — the shared `503 store_busy` retry notice (`retrying` while the SDK
   * waits `retry_after_ms`, `failed` with a 「重试」 closure once exhausted).
   * Filled by the SDK hooks wired in `lib/connection.ts`; the notice component
   * lives in `AppLayout`.
   */
  storeBusy: StoreBusyNoticeState | null;
  /** Session list paging: first page is 30 rows, older pages load on scroll. */
  sessionHasMore: boolean;
  /**
   * Opaque keyset cursor for the next page (`next_before` from the wire). Older
   * services have no cursor; the store then falls back to the oldest loaded
   * `updated_at`, which is what the pre-cursor API always used.
   */
  sessionCursor: string | null;
  loadingMoreSessions: boolean;
  /** Why the last "load more" failed; renders an inline retry row (no toast). */
  sessionLoadError: string | null;
  /**
   * Has the **first** session page of the current scope finished (landed or
   * failed)? `false` is the sidebar's 「首屏加载中」.
   *
   * 用户原话（2026-12-11）：「首次进入要有加载状态，不要直接显示空列表状态」。
   * 必须是独立标志：{@link loadingMoreSessions} 只描述「更旧的一页在拉」，
   * 首屏在飞时它是 `false`，拿它当首屏状态就会在列表还是空的时候直接画
   * 「还没有会话」。过滤 / 项目切换会把行清空，所以它同时回到 `false`，
   * 新首屏落地（或失败）再置回 `true`。
   */
  sessionsHydrated: boolean;
  /**
   * T696 §4.3 (P1-1): the row the user just tapped but whose body is not on
   * screen yet (only during B3「延后切换」). It **drives the sidebar highlight
   * only** — no render branch (ChatView / composer / git / queue) may read it.
   */
  pendingSessionId?: string;
  /**
   * T696 §7.2: the store-owned first-frame deadline per session
   * (`startedAt` + whether the 4s `T_STALL` fired). Components only read it;
   * they never start their own timer.
   */
  firstFrame: Record<string, FirstFrameClock>;
  /**
   * T696 §7.1 / P2-E: the last read failure per session (a readable error
   * string). `placeholder` maps a non-empty entry to `failed`, which outranks
   * `stalled` and never keeps painting skeleton rows.
   */
  historyError: Record<string, string>;
  /**
   * T656 — the connection scope the current list belongs to
   * (`direct:<url>` / `relay:<url>` / `mock`). It is the key of the sidebar's
   * in-memory / `sessionStorage` snapshot, so a list painted before the first
   * page landed can never be borrowed by another service.
   */
  scope: string | null;
  /**
   * T656 — re-read the local database for the current scope and merge it into
   * the list, then persist the merged list as the snapshot. Called once after
   * the local layer opened (the database only exists after `/api/info`), which
   * is the 「DB 打开后对账」 half of the memory-first paint. Local read only: no
   * network request.
   */
  reconcileLocalSessions(): Promise<void>;
  /**
   * T654 — what the local cache actually holds (`null` = no local layer).
   * `sessions` counts conversations with a **body** on disk, not list rows: it
   * is the number an offline user may open without a network. The sidebar's
   * empty/search-empty states print it, so 「搜不到」 is never mistaken for
   * 「不存在」.
   */
  localSync: { sessions: number; bytes: number } | null;
  /** Re-read the local cache counters (never throws; silent when off). */
  refreshLocalSync(): Promise<void>;
  /**
   * T651 — local search over the **synced subset** (`null` = no local layer or
   * an older layer without the search surface). `hits`/`groups` are the local
   * FTS5 page (or the budget-degraded substring scan), never the whole history:
   * 「联网搜索全部」 is a separate action the user triggers.
   */
  localSearch: LocalSearchState | null;
  /** Query the local index. Debounced by the caller; no network, ever. */
  searchLocal(query: string): Promise<void>;
  /** Clear hits; keeps the capability and the index indicator. */
  resetLocalSearch(): void;
  /** Re-read the non-blocking 「索引中 N%」 state (never throws). */
  refreshLocalIndex(): Promise<void>;
  /** Ask the on-demand indexer for one session. Fire-and-forget, no build wait. */
  requestLocalIndex(sessionId: string): void;
  /**
   * T651 — 「联网搜索全部」: ask the **service** for the whole history. Never
   * writes the local index (a full-history index is exactly what this slice
   * refuses to build). Offline ⇒ an explicit reason, never a silent no-op.
   */
  searchAllRemote(query: string): Promise<void>;
  /**
   * T654 — write the **currently loaded list rows** as summaries. The boot uses
   * it once, after the local layer opened: the first page was fetched before
   * the database existed, so without this a fresh cache would offer an empty
   * offline list until the next reconnect. No network request.
   */
  primeLocalSummaries(): Promise<void>;
  /**
   * T654 — run one eviction pass and reset the loaded state of every evicted
   * conversation, so opening it again goes through `hydrate` (a cache miss
   * refills from the service). Returns how many conversations were evicted.
   */
  pruneLocalBodies(): Promise<number>;
  /**
   * T655 — write the local retention setting and make it apply **in this run**:
   * the layer's policy is fixed at `open()`, so the new value is handed to one
   * eviction pass instead of restarting the database (no reload, no blank
   * transcript). `< 3` is rejected and nothing is written — the package's
   * 3-month clamp is a backstop, never the answer the user sees.
   */
  setLocalRetention(value: string | number): Promise<RetentionSaveResult>;
  /**
   * T677 — write the local cache size cap (MiB) and make it apply **in this
   * run**: the layer's policy is fixed at `open()`, so the new value is handed
   * to one eviction pass instead of restarting the database (no reload, no
   * blank transcript). `< 256 MiB` is rejected and nothing is written — the
   * package's permissive resolver is a backstop, never the answer the user
   * sees. There is no upper bound.
   */
  setLocalCacheCap(value: string | number): Promise<CacheSaveResult>;
  /**
   * `GET /api/projects` — **`null` means “this daemon has no project picker”**
   * (no `projects.list` capability, old service, or the read has not landed).
   * The sidebar renders no switcher for `null`, and no session-list request
   * carries `project`, so an older daemon stays byte-identical to today.
   */
  projects: ProjectEntry[] | null;
  /** Why `/api/projects` failed (silent: a missing picker is not an error). */
  projectsError?: string;
  /**
   * `GET /api/workspaces` — the **writable** roots (workspace ∪ registered
   * project roots). `null` until first read. Distinct from {@link projects}:
   * a backfilled project row is selectable but not a writable root, and a move
   * into one must register it first (see `runProjectMove`).
   */
  workspaceRoots: WorkspaceRoots | null;
  /** Read `GET /api/workspaces` (capability-gated; never throws). */
  loadWorkspaceRoots(): Promise<void>;
  /** The cached roots, or one read when the cache is empty (`null` on failure). */
  ensureWorkspaceRoots(): Promise<WorkspaceRoots | null>;
  /**
   * Register a directory as a writable root *for a session move* — the same
   * `POST /api/workspaces` as {@link addProject}, but it neither selects nor
   * toasts (the move owns the copy). Never throws.
   */
  registerProjectRoot(input: {
    path: string;
    name?: string;
  }): Promise<{ ok: boolean; error?: string }>;
  /**
   * The picked project id (`null` ⇒ 全部项目). Persisted in
   * `localStorage['nini.web.project']` and re-read on every connect, so a reload
   * lands on the same scope. Ignored for the wire unless `projects.list` is
   * advertised; a `404 project_not_found` clears it and says so once.
   */
  selectedProject: string | null;
  /** Read the project list (capability-gated; never throws). */
  loadProjects(): Promise<void>;
  /**
   * Register a directory as a project (`POST /api/workspaces`, the `workspaces`
   * capability; authorised by **channel pairing** on the daemon side
   * `workspaces_api.py`, so a relay channel registers like a local one), then
   * re-read `GET /api/projects` and **select the new project** so the switcher
   * highlights it and the list filters by it.
   *
   * Never throws: a refusal comes back as `{ok: false, error}` (403
   * `local_only` **from an old daemon only**, the daemon's own 4xx message, or
   * one generic line) and the caller's dialog stays open. Success toasts
   * 「已添加项目 {name}」 here, so the dialog itself carries no copy.
   *
   * `select: false` registers and lists the row **without** re-scoping the
   * session list. The composer's context bar needs that: a brand-new project
   * owns zero sessions, so selecting it would drop the open conversation (and
   * the composer that asked for the dialog) out from under the user. Omitted
   * ⇒ `true`, the sidebar's behaviour, unchanged.
   */
  addProject(input: {
    path: string;
    name?: string;
    /** Default `true`: select the new project and re-scope the list. */
    select?: boolean;
  }): Promise<ProjectAddOutcome>;
  /**
   * Scope the session list to one project (or 全部项目 with `null`).
   *
   * Clears the loaded rows and the keyset cursor, aborts the reads that belonged
   * to the old scope, then fetches the new first page — always with
   * `?project=<id>`. The open conversation is kept when it belongs to the new
   * project; otherwise the project's newest session is opened (and hydrated), so
   * the chat never shows a row the list has filtered out.
   */
  selectProject(id: string | null): Promise<void>;
  /**
   * ADR-0007 stage 3: a withdrawn steer's body, waiting to be loaded into the
   * composer. The store cannot reach the textarea directly, so a versioned
   * one-shot handoff bridges them (`nonce` makes a repeat withdrawal re-apply).
   */
  draftRefill: { sessionId: string; text: string; nonce: number } | null;

  connectLive(config: ConnectionConfig): Promise<void>;
  connectMock(): Promise<void>;
  disconnect(): void;

  /**
   * Install the `visibilitychange` bridge once (idempotent; returns a teardown
   * that is safe to call from a StrictMode effect cleanup).
   */
  watchVisibility(): () => void;
  /** Hidden: close the WS, abort in-flight reads, keep local state. */
  pauseForBackground(): void;
  /** Visible: reconnect from `lastSeq` and refresh the two visible panels. */
  resumeFromForeground(): Promise<void>;

  /** Provider catalogue for the model picker; `null` until first loaded. */
  providers: ProviderCatalogue['providers'] | null;
  /** `default` as stored in providers.json (may differ from the live model). */
  providersDefault: string | null;
  /** Why the catalogue could not be loaded (old service, 404, auth …). */
  providersError?: string;
  /** Built-in vendor presets for the add-provider wizard (contract §26). */
  providerPresets: ProviderPreset[] | null;
  providerPresetsError?: string;
  loadProviders(): Promise<void>;
  loadProviderPresets(): Promise<void>;
  /** `PUT /api/providers/default`; updates `server.model` on success. */
  setDefaultModel(ref: string): Promise<boolean>;
  /**
   * Contract §35.5: `PATCH /api/sessions/{id}` with `{model: "provider/model"}`.
   *
   * Switches the model of the **open** conversation's future turns (the default
   * only ever aimed new sessions). The acknowledgement is the `GET /api/sessions/{id}`
   * dump, so the row is replaced wholesale — `updated_at` / `pinned_at` / `status`
   * come from the service and do not move. A failure (422 / 501 / 404 / network)
   * leaves the cached row untouched and toasts one readable line.
   */
  setSessionModel(sessionId: string, ref: string): Promise<SessionModelOutcome>;
  /**
   * `PATCH /api/sessions/{id}` with `{"cwd": <project root>}` — move the open
   * session to another project (the service recomputes `project_id` / `path`).
   * The acknowledged dump **replaces** the cached row; a failure leaves it
   * untouched and answers one readable line. No toast: the caller owns the copy.
   */
  moveSessionToProject(sessionId: string, cwd: string): Promise<SessionModelOutcome>;
  /**
   * T1091 — `PATCH /api/sessions/{id}` with `{"agent": <id>}` (rebind future
   * turns). The 501 (`agent_switch_unsupported`) and 422 (`agent_not_available`)
   * refusals come back as distinct `kind`s; the 422 carries the selectable
   * agent options from the catalogue (`/api/agents`). The row is replaced
   * wholesale on success and left untouched on failure. No toast: caller owns
   * the copy.
   */
  switchSessionAgent(sessionId: string, agentId: string): Promise<SwitchAgentOutcome>;
  /** `POST /api/providers`; refreshes the catalogue before resolving. */
  createProvider(input: ProviderCreatePayload): Promise<ProviderActionResult>;
  /**
   * `PATCH /api/providers/{id}`. `refreshModels` asks `{base_url}/models` after
   * the first write and merges discovered ids (a failed probe keeps the save).
   */
  updateProvider(
    id: string,
    patch: ProviderUpdatePayload,
    options?: { refreshModels?: boolean },
  ): Promise<ProviderActionResult>;
  /** `DELETE /api/providers/{id}`; the response also carries the fallback model. */
  deleteProvider(id: string): Promise<ProviderDeleteOutcome>;
  /**
   * Probe unsaved form values. `POST …/test` only accepts a saved id (contract
   * §26), so the probe briefly creates a throw-away provider and always removes
   * it again; the real catalogue is never touched.
   */
  probeProvider(input: ProviderCreatePayload): Promise<ProviderTestResult>;

  /**
   * ADR-0006 + T840: the agent catalogue. `null` means "not read / nothing to
   * read". Filled when the daemon is a router (`agents.multi`), a
   * history-only daemon, or any `runtime === "adapter"` daemon — the last one is
   * the single-profile daemon whose external agent only exists in this answer.
   * A built-in-only daemon never asks and paints the synthesised row instead.
   */
  agents: AgentCatalogue | null;
  /** Why `/api/agents` failed (shown as tooltip text); cleared on success. */
  agentsError?: string;
  /** Agent the next `newSession()` binds to (falls back to the catalogue default). */
  agentSelection: string | null;
  /**
   * The **session-list** agent filter (`GET /api/sessions?agent=`), `null` ⇒
   * 所有 agent. Distinct from {@link agentSelection}, which decides what a new
   * session binds to — filtering the list must never re-bind new sessions.
   *
   * Defaults to the built-in engine (`transport === "core"`) on a **router**,
   * persisted in `localStorage['nini.web.agentFilter']`, and ignored on the wire
   * whenever the catalogue cannot vouch for it (no `/api/agents`, or a stale id)
   * — an older daemon then simply stays unfiltered instead of showing an empty
   * list. T840: a single-profile daemon also stays 所有 agent, because
   * `?agent=<core>` is a `404 unknown_agent` there and the sidebar must not empty.
   */
  agentFilter: string | null;
  /** Switch the list filter (persists it) and pull that filter's first page. */
  selectAgentFilter(id: string | null): Promise<void>;
  /**
   * 「添加 Agent」 catalogue (`GET /api/agents/presets`).
   *
   * `null` means "no entry at all": the daemon does not advertise
   * `agents.manage`, or the preset probe answered 404 (old daemon). The picker
   * therefore never renders a button that would 404 at click time.
   */
  agentPresets: AgentPresetCatalogue | null;
  /**
   * Favorite turns (收藏, contract §38) — one entry per message id, so a turn
   * survives its session being deleted.
   *
   * The **source** depends on the daemon: `/api/info.capabilities` carrying
   * `favorites` ⇒ the list lives on the daemon (`/api/favorites`, pushed live by
   * `favorites.changed`); without the bit (old daemon, 404 routes) it stays in
   * `localStorage`, byte-identical to the pre-§38 client. `favoritesRemote`
   * records that this browser has seen a daemon that owns the list: a write
   * made before `/api/info` lands is then refused with a readable error instead
   * of silently landing in a cache the next read would overwrite.
   */
  favorites: FavoriteTurn[];
  favoritesOpen: boolean;
  /** The daemon owns the list (capability seen, remembered across reloads). */
  favoritesRemote: boolean;
  toggleFavorite(turn: Omit<FavoriteTurn, 'savedAt'>): void;
  removeFavorite(id: string): void;
  setFavoritesOpen(open: boolean): void;
  /**
   * Pull the authoritative list (`GET /api/favorites`), after moving the old
   * `localStorage` rows up once. Capability-gated: without the bit this is a
   * no-op and the local list stays the truth. Never throws (toast on failure).
   */
  loadFavorites(): Promise<void>;
  /**
   * Jump from the favorites window to the turn itself: open its session, page
   * back until the message is loaded, then hand ChatView a `reveal` target.
   * `nonce` makes a second click on the same favorite scroll again.
   */
  reveal: { sessionId: string; messageId: string; nonce: number } | null;
  revealMessage(sessionId: string, messageId: string): Promise<void>;
  /** Why the preset probe failed (tooltip only; the entry stays hidden). */
  agentPresetsError?: string;
  /**
   * Read `/api/agents` once for this connection.
   *
   * `options.capabilities` is for the bootstrap call, which runs **before**
   * `server` is committed (the first page is fetched with those bits): the
   * `agents.multi` answer there decides whether the built-in engine may become
   * the default list filter (T840).
   */
  loadAgents(options?: { capabilities?: unknown; effective?: unknown }): Promise<void>;
  /** Read `/api/agents/presets` (capability-gated; 404 ⇒ `null`). */
  loadAgentPresets(): Promise<void>;
  /**
   * `POST /api/agents` for a preset or a custom command. A success with
   * `restarting:true` hands the socket to {@link reconnectAfterAgentAdd}; a
   * failure keeps the dialog open and returns the daemon's code/message.
   */
  createAgent(input: AgentCreateInput): Promise<AgentAddOutcome>;
  /** `DELETE /api/agents/{id}`, then refresh the catalogue. */
  removeAgent(id: string): Promise<AgentRemoveOutcome>;
  /**
   * Reconnect after the daemon restarted to pick up a new agent.
   *
   * Mock rebuilds the fake service (`connectMock`); live reuses the transport's
   * own backoff reconnect and refreshes the catalogue + session list. No new
   * polling loop is introduced.
   */
  reconnectAfterAgentAdd(): Promise<void>;
  selectAgent(id: string): void;
  /**
   * Git floating panel (desktop first). Lazy by construction:
   *
   * * `probeGit(sessionId, root)` is the only call a closed panel makes — one
   *   `rev-parse --show-toplevel` per directory, cached in memory. A directory
   *   that is not a repository **root** answers `isRoot:false` and the UI shows
   *   no window and no chip at all (用户要求：不是 git 项目根目录就不展示浮窗).
   * * `openGitPanel()` reads the full status once; `refreshGit()` re-reads on
   *   demand. There is no polling and no background timer.
   *
   * An older daemon (404 on `/api/git/*`) leaves `gitProbe` null: the feature
   * simply does not exist there — **and nothing is cached**, so connecting that
   * same window to a newer daemon later in the run recovers on its own.
   */
  gitProbe: GitProbe | null;
  gitStatus: GitStatus | null;
  gitPanelOpen: boolean;
  gitLoading: boolean;
  gitError: string | null;
  /**
   * T1365 — one probe for one target of the **current** connection: the open
   * conversation (`sessionId`), or, when no conversation is open (the
   * new-session screen `AgentLaunch`), the selected project's directory
   * (`root`, `?root=` on the wire). Either way the ball exists whether or not a
   * composer is on screen (insights view, first paint of a session), so it must
   * not depend on `GitChip`'s mount.
   *
   * Called before the transport exists it keeps the request in memory instead of
   * answering "no git"; `bootstrap` replays it once connected.
   */
  probeGit(sessionId: string | null, root?: string | null): Promise<void>;
  openGitPanel(): Promise<void>;
  closeGitPanel(): void;
  refreshGit(): Promise<void>;
  /**
   * `POST /api/git/fetch` — `git status` only reads local refs, so the remote
   * ahead/behind is as old as the last fetch. The panel fetches on open (once per
   * repo per minute) and on the manual button; a failure is reported, never fatal.
   */
  gitFetch(): Promise<string | null>;
  /**
   * A session switch replaces the git state: the panel belongs to one
   * conversation, so the old repo's rows must not survive the switch. Re-probes
   * the new session and, if the window is open, re-reads its status (or closes
   * the window when the new directory is not a repository root).
   */
  syncGitToSession(sessionId: string | null): Promise<void>;
  /** One file's unified diff for the panel's preview (lazy: read on row click). */
  gitDiff: { path: string; diff: string; staged: boolean; untracked: boolean } | null;
  gitBusy: boolean;
  loadGitDiff(path: string, staged?: boolean, untracked?: boolean): Promise<void>;
  clearGitDiff(): void;
  /**
   * T1366 — history tab: the recent commits of the current branch, read lazily
   * only when the history tab is opened, and one commit's detail on row click.
   * Both follow `gitTargetQuery` (`?session=` or the new-session `?root=`
   * fallback) and are cleared whenever the repository target changes.
   */
  gitLog: GitLogEntry[];
  gitLogLoading: boolean;
  gitLogLoaded: boolean;
  gitLogError: string | null;
  loadGitLog(force?: boolean): Promise<void>;
  gitCommit: GitCommitDetail | null;
  gitCommitLoading: boolean;
  gitCommitError: string | null;
  loadGitCommit(sha: string): Promise<void>;
  clearGitCommit(): void;
  /**
   * Worktree tab — every worktree of the repository the panel belongs to
   * (`GET /api/git/worktrees`: git's own `worktree list` with nini's ledger
   * laid over it). Lazy like the history tab: the list is read when the tab is
   * opened, and dropped whenever the repository target changes.
   */
  gitWorktrees: GitWorktreeList | null;
  gitWorktreesLoading: boolean;
  gitWorktreesError: string | null;
  loadGitWorktrees(force?: boolean): Promise<void>;
  /**
   * `POST /api/git/worktrees` — create a worktree for `branch` under
   * `<home>/worktrees/<repo>/<id>` (an existing branch is checked out there, a
   * new one is created at `base`, default `HEAD`). Resolves `null` or the
   * daemon's failure message.
   */
  gitCreateWorktree(branch: string, base?: string): Promise<string | null>;
  /**
   * `POST /api/git/worktrees/remove`. `{ ok:true }`, or the failure with its
   * machine code: `worktree_dirty` (409) means the panel asks once more and
   * repeats with `force:true`.
   */
  gitRemoveWorktree(
    path: string,
    force?: boolean,
  ): Promise<{ ok: boolean; code?: string; message?: string }>;
  /**
   * Writes. Each returns the daemon's own failure message (dirty tree, detached
   * HEAD, …) so the panel can say what happened instead of "操作失败".
   */
  gitStage(paths: string[]): Promise<string | null>;
  gitUnstage(paths: string[]): Promise<string | null>;
  gitDiscard(paths: string[], untracked: boolean): Promise<string | null>;
  gitCheckout(branch: string): Promise<string | null>;
  gitCreateBranch(name: string): Promise<string | null>;
  /**
   * Agent mode stage two: one agent's sessions are ordinary rows of
   * `GET /api/sessions`, so opening one needs no `…/sessions/adopt` call.
   *
   * Re-read that agent's first page (scoped by `agent`, **without** changing
   * the sidebar filter) and fold the rows into `state.sessions`; resolves
   * `false` when the read failed or the connection changed under it. The
   * history panel calls this only when the tapped row is not loaded yet — a
   * still-missing id afterwards means the agent deleted that session.
   */
  reloadSessions(options: { agent: string }): Promise<boolean>;

  selectSession(id: string): Promise<void>;
  /**
   * T696 §7.2: the one retry action behind the `stalled` / `failed` line.
   *
   * Order is load-bearing: ① `abortAll()` → ② `historyHydrating.delete(id)` →
   * ③ clear `stalled` / `error` → ④ re-arm the deadline → ⑤ `ensureHistory`.
   * Without ② `ensureHistory` would no-op on `historyHydrating.has(id)`.
   */
  retryFirstFrame(sessionId: string): Promise<void>;
  /**
   * `cache:false` forces a fresh page (foreground resume).
   *
   * `silent:true` drops the failure toast — for the *background* calibration
   * reads (e.g. right after a filed create), where a failed refresh must not
   * interrupt the user or touch the row they can already see.
   */
  refreshSessions(options?: { cache?: boolean; silent?: boolean }): Promise<void>;
  /**
   * Make sure a conversation's first page is loaded (idempotent).
   *
   * A session opened while the page was hidden skips the read (`visible` gate) and
   * would otherwise stay empty forever: resume / re-render calls this instead of
   * waiting for another click. 用户反馈：「点击会话不是新的 / 看不到」。
   */
  ensureHistory(sessionId: string): Promise<void>;
  /** Next page of the session list (30 at a time, cursor = oldest `updated_at`). */
  loadMoreSessions(): Promise<void>;
  /** `agent` is the ADR-0006 binding; omitted on a single-agent daemon. */
  newSession(title?: string, agent?: string): Promise<void>;
  /**
   * `DELETE /api/sessions/{id}`. A `404` means the row is already gone and is
   * treated as success. Resolves with a readable failure otherwise so the
   * confirmation dialog can show it in place (no toast, no closing).
   */
  deleteSession(id: string): Promise<DeleteSessionOutcome>;
  /**
   * Contract §32: `POST` / `DELETE /api/sessions/{id}/pin`.
   *
   * Optimistic: the row moves into (or out of) the pin block immediately and is
   * rolled back with a toast if the service refuses. Resolves `true` once the
   * change is acknowledged.
   */
  setSessionPinned(id: string, pinned: boolean): Promise<boolean>;
  /**
   * Contract §35: `PATCH /api/sessions/{id}` with `{title}`.
   *
   * Optimistic: the row shows the new title immediately and is rolled back with
   * a toast if the service refuses (blank / oversized / unknown session). Only
   * the title changes — `updated_at` and `pinned_at` are never touched, so the
   * timeline and the pin block keep their order.
   */
  renameSession(id: string, title: string): Promise<SessionRenameOutcome>;
  /** Pull the page of messages just before what is loaded (scroll-up paging). */
  loadOlder(sessionId: string, options?: { force?: boolean }): Promise<number>;
  /**
   * §5.1: pull a session's background shell jobs (`GET /api/shell/jobs`).
   *
   * Pull-only — the stream carries no shell-job frame, so the only triggers are
   * opening/switching a conversation, `turn.finished` (job status moved) and
   * foreground resume. Gated by `shell.background`: without it no request is
   * sent at all. `force` re-reads a session already loaded (a finished turn may
   * have changed a status); a failure is silent because the row is auxiliary.
   */
  loadJobs(sessionId: string, options?: { force?: boolean }): Promise<void>;
  /** `/consolelog`: begin following `console.call.*` + `part.delta` frames. */
  startConsoleLive(): void;
  /** Stop following (window closed); the next open seeds from the API again. */
  stopConsoleLive(): void;
  /** Merge a fetched page (history or resync) by `call_id` — never duplicates. */
  seedConsoleLog(items: ConsoleLogRecord[], sessionId: string): void;
  /**
   * Send a prompt. `text` may be empty when `attachments` is non-empty — an
   * image-only message is a valid turn (the store must not trim-drop it).
   *
   * Contract §28: the request always declares `queue:true`, so a prompt sent
   * while a turn is running is queued (`202`) instead of refused (`409`); an
   * older service still answers `409` and falls back to the busy banner.
   * `options.priority` (Alt/Cmd+Enter) asks the service to jump the queue.
   * `options.continuation` (contract §34) marks the 「继续」 that follows a
   * `checkpoint_exhausted` pause. It is a **UI tag only** — it is never written
   * into the request body, so the wire stays exactly the frozen prompt shape.
   *
   * Returns what happened so the composer only clears the draft on a real
   * accept — a full queue (`429`) must keep the user's text.
   */
  sendPrompt(
    text: string,
    attachments?: PromptAttachment[],
    options?: { priority?: boolean; continuation?: boolean; delivery?: Delivery },
  ): Promise<SendOutcome>;

  /**
   * T626 / §14.14: retry one `failed` local row. The retry replays the row's
   * **original** `client_request_id`, so the service dedupes it instead of
   * writing a second message (and the transcript keeps one row).
   */
  retryOutbound(messageId: string): Promise<SendOutcome>;

  /** Contract §28: refresh a session's queue (`GET /queue`, failures silent). */
  loadQueue(sessionId?: string): Promise<void>;
  /** Contract §28: move a queued prompt to the head (`POST …/queue/{id}/promote`). */
  promoteQueueItem(sessionId: string, queueId: string): Promise<void>;
  /** Contract §28: drop one queued prompt (`DELETE …/queue/{id}`). */
  removeQueueItem(sessionId: string, queueId: string): Promise<void>;
  /** 409 banner action: abort the running turn, then resend the refused draft. */
  retryBlockedSend(): Promise<void>;
  /** Hide the 409 banner (the user chose to wait). */
  dismissBusy(): void;
  /** Hide the "model cannot read images" banner (after switching model / dropping it). */
  dismissImageNotice(): void;
  /**
   * `POST /api/sessions/{id}/abort` for the active session. Clears the FIFO.
   *
   * `silent` only suppresses this action's own toast — the request and the
   * queue-clearing semantics are identical (`/stop` shows its own copy).
   */
  abort(options?: { silent?: boolean }): Promise<void>;
  /**
   * `/compact` (API §24): `POST /api/sessions/{id}/compact` with `{keep}`.
   *
   * Only the request + tolerant parse live here; the *decision* (is a turn
   * running? does the daemon advertise `context.compact`?) and every word of
   * copy live in `lib/compact.ts`. The typed refusals (`turn_running`,
   * `compact_running`, `nothing_to_compact`, `compact_unsupported`) reject with
   * their `code`/`status` so the caller can name them instead of guessing.
   */
  compactSession(sessionId: string, keep: number): Promise<CompactResult>;
  /**
   * Re-read one session's snapshot (the composer's `/compact` follow-up).
   *
   * `droppedMessages` is attached to the refreshed `session.compaction` — the
   * session row does not carry it, but a live compaction knows how many
   * messages it folded, and the divider states that number only when it is
   * really known. A failed refresh is silent: the compaction already happened.
   */
  refreshSessionSnapshot(sessionId: string, options?: { droppedMessages?: number }): Promise<void>;
  /**
   * ADR-0007 stage 3: take a steer chip back into the composer.
   *
   * **Local semantics only**: ADR-0007 defines no client retract verb for this
   * stage, so the service still owns the row; we hide the chip, refill the
   * draft and mark the id so a later `message.updated` cannot resurrect it.
   * `mode` only picks the post-action hint (withdraw vs. re-deliver).
   */
  retractSteer(messageId: string, mode?: 'withdraw' | 'switch'): string;
  /**
   * `POST /api/permissions/{id}`. `scope` / `tool` (contract §23) are applied
   * only to an allow: `turn` covers the rest of this turn, `session` the whole
   * session, and `tool="*"` every tool.
   */
  resolvePermission(
    id: string,
    decision: Decision,
    options?: { scope?: PermissionScope; tool?: string },
  ): Promise<void>;
  /**
   * `POST /api/questions/{id}` —— 决策卡的提交（契约 §3）。
   *
   * `answers` 逐题：`answers[i]` = 第 i 题选中的 label 列表，空数组 = 没答。
   * 响应里的 `answers` 才是真相（幂等 / 先到先得），所以**用它落地**，而不是
   * 乐观地拿自己发出去的那一份渲染。失败保留选择：只写 `error`，不动草稿。
   */
  submitQuestion(id: string, answers: string[][]): Promise<void>;
  /** `GET /api/questions?session=` —— 刷新时补齐 reload 前就待答的卡。 */
  refreshQuestions(sessionId: string): Promise<void>;
  /** 重开入口：把某个待答卡展开并滚到视野里（`tick` 每点一次 +1）。 */
  expandQuestion(id: string): void;

  handleEvent(event: NiniEvent): void;
  /**
   * Rebuild the local state from a snapshot after `resync.required`.
   *
   * `options.since` is the seq the service **announced** as its newest
   * (`data.latest`): the resume cursor is anchored on it when the rebuild has no
   * snapshot to trust (T822 ③). Omitted ⇒ the cursor still never falls back to
   * `0` (see the anchor rule inside).
   */
  resync(options?: { since?: number | null }): Promise<void>;

  notify(text: string, kind?: ToastKind, href?: string): void;
  dismissToast(id: number): void;
}

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code ? code : undefined;
}

function errorMessage(error: unknown): string {
  // T1226: a known server code (store_busy, import_busy, host_only_approval, …)
  // gets its localized sentence instead of `<English message>（HTTP 503）`.
  // Unknown codes keep the old message-verbatim fallback.
  const service = serviceErrorText(error);
  if (service) return service;
  // T1227 — a §43 capability refusal is a known code too: never glue a
  // `（HTTP 403）` tail onto 「缺少权限：…」. Unknown 4xx errors still get the
  // technical tail below (diagnosis stays available).
  const denied = permissionDeniedFromError(error);
  if (denied) return `${denied.title} · ${denied.body}`;
  if (error instanceof NiniApiError) {
    return error.status > 0 ? `${error.message}（HTTP ${error.status}）` : error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Contract §28.6: a session carries a read-only `queue_len`. Only a non-zero
 * count is worth a `GET /queue` on connect/switch, which keeps request hygiene
 * intact (an idle conversation still costs exactly one snapshot).
 */
function queueLenOf(session: Session | undefined): number {
  const value = (session as { queue_len?: unknown } | undefined)?.queue_len;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Keep the machine code (copy lookup) and the message (diagnosis) apart. */
function providerFailure(error: unknown): ProviderActionResult {
  return { ok: false, code: errorCodeOf(error), message: errorMessage(error) };
}

function indexSessions(sessions: Session[]): {
  sessions: Record<string, Session>;
  sessionOrder: string[];
} {
  const map: Record<string, Session> = {};
  const order: string[] = [];
  for (const session of sessions) {
    map[session.id] = session;
    order.push(session.id);
  }
  return { sessions: map, sessionOrder: order };
}

/**
 * Fold one `GET /api/sessions` page, then make the pin block agree with the
 * rows (T680).
 *
 * `applyPinPage` owns the *version* rules (R1 no `pinned` key ⇒ the block is
 * not cleared; R2 a stale page cannot replace it; R3 a stale page cannot null a
 * locally pinned row). Those stay exactly as they are — but they all talk about
 * "the local block", and the block and each row's `pinned_at` are two copies of
 * one fact. A block the client already held (R1), or a page whose rows carry a
 * pin the block never learned (an overflow pin, another device's pin), could
 * leave the two disagreeing: the row renders under 置顶 while the row menu —
 * which reads the row — offers 「置顶」, and clicking it posts the pin again.
 *
 * So every accepted page ends the same way: the row's `pinned_at` is the truth
 * (`reconcilePinList`). This is the single place a page writes the block.
 */
function foldPinPage(
  current: PinLists<Session>,
  page: SessionsPage,
  requestVersion: number,
  currentVersion: number,
): PinPageResult<Session> {
  const folded = applyPinPage<Session>(current, page, requestVersion, currentVersion);
  return { ...folded, pinnedIds: reconcilePinList(folded.pinnedIds, folded.sessions) };
}

/**
 * `window.__niniStats` — the verification hook (`e2e-request-hygiene.mjs` reads
 * it, and so can the devtools console). Read-only getters over the SDK counters,
 * so it can never drift from what the transports actually did.
 */
function exposeStats(): void {
  if (typeof window === 'undefined') return;
  const target = window as unknown as { __niniStats?: Record<string, unknown> };
  if (target.__niniStats) return;
  target.__niniStats = {
    get requests() {
      return requestStats().requests;
    },
    get deduped() {
      return requestStats().deduped;
    },
    get cached() {
      return requestStats().cached;
    },
    get aborted() {
      return requestStats().aborted;
    },
    get wsConnects() {
      return requestStats().wsConnects;
    },
  };
}

const emptyData: Omit<DataState, 'lastSeq' | 'scope'> = {
  appliedDeltaSeqs: {},
  sessions: {},
  sessionOrder: [],
  pinnedIds: [],
  // Monotonic pin intent counter (contract §32): every local pin/unpin bumps it,
  // so a session-list response that started earlier can tell it is stale and
  // must not replace the block (see `applyPinPage`).
  pinVersion: 0,
  activeSessionId: undefined,
  messages: {},
  messageById: {},
  parts: {},
  partById: {},
  permissions: [],
  questions: [],
  policyNotices: [],
  turnPermissionCount: {},
  turnKey: {},
  historyLoaded: {},
  history: {},
  queues: {},
  sending: {},
  pendingTurn: {},
  outbound: {},
  mismatches: {},
  mismatchCount: 0,
  busyNotice: null,
  imageNotice: null,
  fileVersion: 0,
  toasts: [],
  ptyVersion: 0,
  checkpoints: {},
  checkpointExhausted: {},
  steerMeta: {},
  steerRetracted: {},
  breakLines: {},
  evicted: {},
  turnPhase: {},
  jobs: {},
  jobsLoaded: {},
  consoleLog: undefined,
  consoleLive: false,
};

/**
 * History arrives one page at a time. Opening a session asks for the newest page
 * (`INITIAL_PAGE`) and scrolling up asks for the page before it (`OLDER_PAGE`), so
 * a 1000-message session never mounts 1000 rows.
 */
const INITIAL_PAGE = 100;
const OLDER_PAGE = 50;
/** Session list: 30 rows on first paint, 30 more per scroll-to-bottom. */
const SESSION_PAGE = 30;
/**
 * T651 — how many local hits one page shows. The local page is one FTS query;
 * 30 is the same size as a list page, so the sidebar's result block never
 * renders more rows than the list above it.
 */
const LOCAL_SEARCH_LIMIT = 30;
/** 「联网搜索全部」 page size — the service's own result window. */
const REMOTE_SEARCH_LIMIT = 25;
/**
 * `host + target → probe` for the git panel. One cheap `rev-parse` per
 * session/directory per connection: switching back to a conversation never
 * re-runs git discovery, and a session whose directory is not a repository root
 * is not asked again.
 *
 * The target is either a conversation (`session:<id>`) or, for a new-session
 * screen with no active session, a project root (`root:<path>`). The two are
 * kept apart in the cache so a session id can never answer for a directory (or
 * the other way around).
 *
 * **Only real answers are stored.** A 404 (older daemon), a `503 rpc_offline` /
 * `504 relay_timeout` (the relay route is not up yet) and a network blip are all
 * "we did not learn anything", so they must not be remembered as "this session
 * has no git": caching that used to hide the ball for the rest of the run, even
 * after the remote reconnected with a newer daemon.
 */
const gitProbeCache = new Map<string, GitProbe>();
/**
 * Identity of the connection the cache belongs to — `direct:<baseUrl>` /
 * `relay:<relayUrl>` plus a per-connection generation. Session ids are only
 * unique **per daemon**, so a window that switches machines (relay machine
 * switch, re-pair) must not read the previous daemon's answer.
 */
let gitProbeScope = 'none';
let gitProbeGeneration = 0;
/** One probe subject: a conversation id or a project root directory. */
interface GitProbeTarget {
  kind: 'session' | 'root';
  value: string;
}
/** The single key of one probe: host generation, target kind and target. */
function gitProbeKey(target: GitProbeTarget): string {
  return `${gitProbeScope}\u0001${target.kind}:${target.value}`;
}
/**
 * What `probeGit(sessionId, root)` was asked for: a conversation id wins;
 * without one a non-empty directory is the new-session fallback (`?root=`).
 */
function gitProbeTargetOf(
  sessionId: string | null | undefined,
  root?: string | null,
): GitProbeTarget | null {
  const session = (sessionId || '').trim();
  if (session) return { kind: 'session', value: session };
  const path = (root || '').trim();
  if (path) return { kind: 'root', value: path };
  return null;
}
/**
 * The probe we owe when `probeGit` was called before the transport existed.
 * `bootstrap` flushes it, so a connect that lands after the first render still
 * probes instead of silently forgetting.
 */
let gitProbeDeferred: GitProbeTarget | null = null;
/**
 * The `?session=…` / `?root=…` target for a git request. With an active
 * session the request stays `session=<id>` (its `cwd` was validated when the
 * session was created or moved); without one — the new-session screen — the
 * probed repository root is the fallback (the service restricts `root` to
 * workspace ∪ registered roots). `null` when neither is available.
 */
function gitTargetQuery(state: Pick<WebStore, 'activeSessionId' | 'gitProbe'>): string | null {
  const sessionId = (state.activeSessionId || '').trim();
  if (sessionId) return `session=${encodeURIComponent(sessionId)}`;
  const probe = state.gitProbe;
  const root = (probe?.root || '').trim();
  if (!gitProbeOpenable(probe) || !root) return null;
  return `root=${encodeURIComponent(root)}`;
}
/**
 * T1366 — history/commit state belongs to one repository target. Every place
 * that swaps the probe / closes a non-repository / switches conversation spreads
 * this so the previous repo's commits can never show under the new one.
 */
function gitHistoryCleared(): Pick<
  WebStore,
  | 'gitLog'
  | 'gitLogLoading'
  | 'gitLogLoaded'
  | 'gitLogError'
  | 'gitCommit'
  | 'gitCommitLoading'
  | 'gitCommitError'
  | 'gitWorktrees'
  | 'gitWorktreesLoading'
  | 'gitWorktreesError'
> {
  return {
    gitLog: [],
    gitLogLoading: false,
    gitLogLoaded: false,
    gitLogError: null,
    gitCommit: null,
    gitCommitLoading: false,
    gitCommitError: null,
    // The worktree list belongs to the same repository target.
    gitWorktrees: null,
    gitWorktreesLoading: false,
    gitWorktreesError: null,
  };
}
/**
 * One write against the panel's repository, then a refresh. The daemon answers
 * git's own stderr (`422 git_failed`) — that text is the message the panel shows.
 */
async function gitWrite(
  get: () => WebStore,
  set: (partial: Partial<WebStore>) => void,
  path: string,
  body: Record<string, unknown>,
): Promise<string | null> {
  const state = get();
  const transport = state.transport;
  const target = gitTargetQuery(state);
  if (!transport) return '未连接';
  if (!target) return '当前目录不是 git 仓库根目录';
  set({ gitBusy: true });
  try {
    await transport.transport.request<unknown>('POST', `${path}?${target}`, body);
    set({ gitBusy: false, gitDiff: null });
    await get().refreshGit();
    return null;
  } catch (error) {
    set({ gitBusy: false });
    return errorMessage(error);
  }
}

/** `root → last fetch (ms)`: auto-fetch at most once a minute per repository. */
const gitFetchAt = new Map<string, number>();
const GIT_FETCH_INTERVAL_MS = 60_000;
/** Sessions whose first page is being read right now (single-flight per id). */
const historyHydrating = new Set<string>();

/* ------------------------------------------- T696: first-frame state machine */

/** A local read result — `null` means 「本地没有正文，去网络读」. */
type LocalHistory = {
  provider: LocalReadProvider;
  messages: Message[];
  parts: Part[];
  /** P1: the local page is the newest N; `true` when older messages exist. */
  hasMore?: boolean;
};

/**
 * T696 §4.3 (P1-1): monotonic generation for `selectSession`. Every `await`
 * inside the selector re-checks it, so a slower earlier click can never land its
 * body on top of the session the user selected afterwards (**last wins**).
 */
let selectionEpoch = 0;

/**
 * T696 §4.4: in-flight local probes by session id. A double click on the same
 * row reads the database once; the promise is dropped as soon as it resolves.
 */
const localReadPending = new Map<string, Promise<LocalHistory | null>>();

/**
 * T696 §7.2: the first-frame deadline timers, **owned by the store** (never a
 * component). Keyed by session id; cleared on switch-away / landing / failure /
 * retry / delete so no timer is ever inherited across conversations.
 */
const firstFrameTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * T696 P2-A (safety valve): the local read gets at most this long. A hit is
 * normally 2–5ms; if a provider hangs, the selector behaves as if the database
 * had no body (**miss → switch + network**), and the late result is stale. This
 * is *not* 「慢就切骨架」 — it is 「当本地没有」.
 */
const T_LOCAL_GUARD_MS = 2_000;

/** T696 §7.2: how long a genuine miss may stay on the skeleton before `stalled`. */
const T_STALL_MS = 4_000;

/** T696 §7.2: telemetry-only threshold — never changes behaviour (§10.3 #2). */
const T_LOCAL_SLOW_MS = 120;

/* ------------------------------------------------------- local read path */

/**
 * Providers we already warned about. One `console.warn` per provider (i.e. per
 * boot), not per read: a broken local database must not turn every session
 * switch into a console line, and a *new* provider (after a reconnect) deserves
 * its own warning. The store never throws because of this.
 */
const warnedLocalProviders = new WeakSet<object>();

/**
 * T656 — scopes whose memory snapshot was already painted **in this page load**.
 *
 * The snapshot exists for exactly one window: the first connect after the page
 * loaded, when `/api/info` is in flight and the local database (whose name needs
 * `server_id`) is not open yet. Painting it again on a later reconnect would be
 * a second, stale source of truth — the database read (`fillSessionsFromLocal`)
 * and the network page own that moment. One paint per scope per page load is
 * also what keeps a reconnected console honest: after `disconnect()` the list is
 * cleared, and only a real read fills it.
 */
const snapshotPaintedScopes = new Set<string>();

function warnLocalOnce(provider: object, error: unknown): void {
  if (warnedLocalProviders.has(provider)) return;
  warnedLocalProviders.add(provider);
  console.warn('[nini-local] 本地读路径失败，本次连接已回退到网络读', error);
}

/** Same rule for the write seam: one warning per layer, never per action. */
const warnedLocalWriters = new WeakSet<object>();

function warnLocalWriteOnce(writer: object, error: unknown, where = 'write'): void {
  if (warnedLocalWriters.has(writer)) return;
  warnedLocalWriters.add(writer);
  console.warn(`[nini-local] 本地写路径失败（${where}），本次连接已回退到纯网络写`, error);
}

/**
 * T656 — remember the accepted list for this scope.
 *
 * Called after every set() that changed the rows (first page, older page, local
 * fill, rename / pin / delete / create), so the next cold frame paints what the
 * user last saw. Empty list ⇒ the snapshot is dropped (a deleted or filtered-out
 * row must not resurrect from it).
 */
function persistSessionSnapshot(state: {
  scope: string | null;
  selectedProject: string | null;
  agentFilter: string | null;
  sessions: Record<string, Session>;
  sessionOrder: string[];
  pinnedIds: string[];
}): void {
  const key = sessionSnapshotKeyOf(state);
  if (!key) return;
  const rows = state.sessionOrder
    .map((id) => state.sessions[id])
    .filter((row): row is Session => Boolean(row));
  if (rows.length === 0) {
    clearSessionSnapshot(key);
    return;
  }
  saveSessionSnapshot(key, {
    sessions: rows,
    pinnedIds: state.pinnedIds,
    order: state.sessionOrder,
  });
}

/**
 * T822 ④ — the snapshot key of the list currently in the store: connection ×
 * the `(project, agent)` pair the stored preferences name.
 *
 * 用**偏好**（`selectedProject` / `agentFilter`），不用「有效过滤」：`agent` 的
 * 有效值要等 `/api/agents` 落地才知道（默认主引擎），而冷启动必须在**第一个
 * 请求之前**读快照。偏好是同一个写入者写、同一个读取者读，所以 save 与 load
 * 天然算出同一个 key（T700 的同 scope 命中靠这条）。多 agent 的默认主引擎在
 * `loadAgents()` 里已经落盘（`writeAgentFilter`），下一次冷启动读到的是同一个值。
 */
function sessionSnapshotKeyOf(state: {
  scope: string | null;
  selectedProject: string | null;
  agentFilter: string | null;
}): string | null {
  if (!state.scope) return null;
  return sessionSnapshotScope(state.scope, state.selectedProject, state.agentFilter);
}

/**
 * One local conversation, or `null` = 「本地没有内容，去网络读」.
 *
 * A session **row** without messages is a miss on purpose: a row can exist from
 * a `session.created` frame whose messages never landed, and rendering it as a
 * loaded transcript would pin an empty conversation to the screen (`/snapshot`
 * would never be asked for). Only real message rows count as a hit.
 */
async function readLocalHistory(sessionId: string): Promise<LocalHistory | null> {
  const provider = localRead();
  if (!provider) return null;
  try {
    // P1: ask for exactly the first-screen page (the package defaults to the
    // same 100 messages; passing it keeps the two paths explicitly aligned).
    const bundle = await provider.readSession(sessionId, { limit: INITIAL_PAGE });
    if (!bundle) return null;
    const history = localBundleToHistory(bundle, sessionId);
    if (history.messages.length === 0) return null;
    // T651: reading a session locally is exactly the browser's on-demand index
    // trigger. Fire-and-forget — the build runs in background segments, so the
    // transcript below paints without waiting for it.
    const request = provider.requestIndex;
    if (request) {
      try {
        void Promise.resolve(request(sessionId)).catch(() => undefined);
      } catch {
        // An index request can never fail a read.
      }
    }
    return {
      provider,
      messages: history.messages,
      parts: history.parts,
      // P1: T1389's page carries `has_more` (older messages exist outside the
      // newest 100). Pass it through instead of hard-coding `false`; `oldest_seq`
      // is not part of the package's `LocalSessionBundle` yet, so `oldestSeq`
      // stays `null` (see `localHistoryState` / `loadOlder` cursor refresh).
      hasMore: bundle.has_more === true,
    };
  } catch (error) {
    warnLocalOnce(provider, error);
    return null;
  }
}

/**
 * The partial state a transcript read from local storage produces.
 *
 * P1 (T1389 paged local read): `hasMore` comes from the bundle's `has_more`
 * instead of being hard-coded `false`, so a local page of the newest 100
 * messages still tells the transcript that older history exists. The local
 * bundle does not expose the server's `oldest_seq`; `oldestSeq` is therefore
 * `null` and `loadOlder` learns the cursor with one snapshot refresh before
 * asking for the older page (never using a message id as `before=`).
 */
function localHistoryState(
  state: DataState,
  id: string,
  history: { messages: Message[]; parts: Part[]; hasMore?: boolean },
) {
  return {
    ...mergeHistory(state, id, history.messages, history.parts),
    historyLoaded: { ...state.historyLoaded, [id]: true },
    history: {
      ...state.history,
      [id]: { hasMore: history.hasMore === true, oldestSeq: null, loading: false },
    },
  };
}

/**
 * P1 cold start — wait (bounded) for an early local boot before declaring the
 * local read a miss.
 *
 * Only waits when a local boot is actually in flight (`LocalBootControl.pending`):
 * a first visit with no cached `server_id` has nothing pending, so the network
 * path is not delayed at all. A timeout (or a failed boot) is a miss.
 */
async function awaitLocalProviderForBoot(maxMs: number): Promise<LocalReadProvider | null> {
  const ready = localRead();
  if (ready) return ready;
  const pending = localBootControl()?.pending();
  if (!pending) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return localRead();
}

/**
 * T696 §4.4: one local probe per id. A second `selectSession` on the same row
 * while the first read is still in flight reuses the promise instead of hitting
 * the database twice. The entry is dropped as soon as the read resolves (hit or
 * miss), so the *next* open is a fresh read.
 */
function peekLocalHistory(id: string): Promise<LocalHistory | null> {
  const pendingRead = localReadPending.get(id);
  if (pendingRead) return pendingRead;
  const read = readLocalHistory(id).finally(() => {
    if (localReadPending.get(id) === read) localReadPending.delete(id);
  });
  localReadPending.set(id, read);
  return read;
}

/**
 * T696 P2-A: race the local probe against `T_LOCAL_GUARD_MS`. A timeout is a
 * **miss** (`hit: null`, `timedOut: true`): the caller switches and reads the
 * network, and whatever the local read returns afterwards is stale and dropped.
 * Nothing here changes behaviour by *speed* — only by *result*.
 */
function readLocalWithGuard(id: string): Promise<{
  hit: LocalHistory | null;
  timedOut: boolean;
  elapsed: number;
}> {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<{ hit: null; timedOut: true; elapsed: number }>((resolve) => {
    timer = setTimeout(
      () => resolve({ hit: null, timedOut: true, elapsed: Date.now() - startedAt }),
      T_LOCAL_GUARD_MS,
    );
    const handle = timer as unknown as { unref?: () => void };
    handle.unref?.();
  });
  const read = peekLocalHistory(id).then((hit) => ({
    hit,
    timedOut: false as const,
    elapsed: Date.now() - startedAt,
  }));
  return Promise.race([read, guard]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * Back-fill what the service just returned into the local database.
 *
 * **Local write only** — no outbox, no gateway, no request: the service stays
 * the single writer of user intent. Fire-and-forget by design (the console must
 * not wait for IndexedDB), and a failure is one warning, never a toast.
 */
function backfillLocal(state: DataState, id: string): void {
  const provider = localRead();
  if (!provider) return;
  const messages = (state.messages[id] ?? [])
    .map((mid) => state.messageById[mid])
    .filter((message): message is Message => Boolean(message));
  if (messages.length === 0) return;
  // Every part of every message written, in message order — `mergeHistory` keeps
  // one order per message, so this cannot duplicate a part.
  const parts = messages
    .flatMap((message) => (state.parts[message.id] ?? []).map((pid) => state.partById[pid]))
    .filter((part): part is Part => Boolean(part));
  void provider
    .writeSession(
      historyToLocalWrite({
        session: state.sessions[id] ?? null,
        messages,
        parts,
      }),
    )
    .catch((error: unknown) => warnLocalOnce(provider, error));
}

/**
 * T654 — **list pages sync summaries only**.
 *
 * The page the user just saw is written as `sessions` rows and nothing else: no
 * `/snapshot`, no `/messages`, no messages/parts rows. The body arrives when the
 * conversation is opened (`selectSession`), which is what keeps a 75-session
 * sidebar from pulling 75 transcripts.
 *
 * Awaited (not fire-and-forget) because the caller is a page load and 30 small
 * rows are cheap; a failure is one warn and the network behaviour is unchanged.
 */
async function syncSummaryPage(rows: ReadonlyArray<Session>): Promise<void> {
  const provider = localRead();
  if (!provider?.writeSummaries) return;
  const docs = rows
    .map((row) => row as unknown as Record<string, unknown>)
    .filter((row) => typeof row.id === 'string' && row.id)
    // T730: `truncated` describes the **stored body**, not the list row. A newer
    // summary write replaces the document wholesale, so carry the flag over from
    // the row we already hold — otherwise the copy hint would vanish the first
    // time the session updates, while the body it describes is still short.
    .map((row) => {
      const id = row.id as string;
      const kept = useStore.getState().sessions[id]?.truncated === true;
      return kept ? { ...row, truncated: true } : row;
    });
  if (docs.length === 0) return;
  try {
    await provider.writeSummaries(docs);
  } catch (error) {
    warnLocalOnce(provider, error);
  }
}

/**
 * T654 — one conversation was opened from the local cache: stamp the access so
 * retention counts *use*, not just server updates. Fire-and-forget: the stamp is
 * advisory and must never delay a render.
 */
function touchLocalSession(provider: LocalReadProvider, id: string): void {
  if (!provider.touchSession) return;
  void provider.touchSession(id).catch((error: unknown) => warnLocalOnce(provider, error));
}

/** In-flight probes by `gitProbeKey`: two rapid switches share one request. */
const gitProbePending = new Map<string, Promise<GitProbe | null>>();

/**
 * Paging state of one `GET /api/sessions` response.
 *
 * A keyset service answers `has_more` + an opaque `next_before`; trust it.
 * A v1 service answers neither, so a *full* page is the only signal that
 * another page may exist (and the first empty page ends the list — see
 * `loadMoreSessions`, which never loops on a service that ignores `before`).
 */
function sessionPageState(
  page: SessionsPage,
  limit: number = SESSION_PAGE,
): { hasMore: boolean; cursor: string | null } {
  const last = page.length > 0 ? page[page.length - 1] : undefined;
  // A service that answered with **more** rows than were asked for cannot page
  // (`?agent=` returns the cursor-less union in one shot): the "full page may
  // mean another page" heuristic would otherwise show a dead "load more" row
  // and re-read the same list forever.
  const oversized = page.length > limit;
  return {
    hasMore: !oversized && (page.hasMore === true || page.length >= limit),
    cursor: page.nextBefore ?? last?.updated_at ?? null,
  };
}

/**
 * Abortable request group. `abortAll()` is what "page hidden" and "disconnect"
 * use: no in-flight read keeps running for a page nobody is looking at.
 */
class Inflight {
  private readonly controllers = new Set<AbortController>();

  run<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.controllers.add(controller);
    return task(controller.signal).finally(() => {
      this.controllers.delete(controller);
    });
  }

  abortAll(): void {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }
}

interface SnapshotPage {
  snapshot: SessionSnapshot | null;
  history: HistoryPage;
}

/**
 * Snapshot with an explicit page size. `limit` is a REST parameter, not an SDK
 * concept, so this goes through the transport seam directly (the same way the
 * provider panel does) instead of widening the public client API.
 */
async function fetchSnapshotPage(
  transport: NiniClient,
  sessionId: string,
  limit: number,
  options: { signal?: AbortSignal; cache?: boolean } = {},
): Promise<SnapshotPage> {
  const raw = await transport.transport.request<unknown>(
    'GET',
    `/api/sessions/${encodeURIComponent(sessionId)}/snapshot?limit=${limit}`,
    undefined,
    // A foreground refresh must be fresh, not a 3 s-old cache hit.
    { signal: options.signal, cache: options.cache },
  );
  const snapshot = parseSnapshot(raw);
  return {
    snapshot,
    history: {
      hasMore: snapshot?.has_more === true,
      oldestSeq: snapshot?.oldest_seq ?? null,
      loading: false,
    },
  };
}

/**
 * Put an older page in front of the loaded messages.
 *
 * `mergeHistory` appends unknown ids (it was written for a snapshot that arrives
 * in order), so paging re-sorts the visible order by `created_at` while keeping
 * the ids that are already there. Ordering is only rearranged for *display*; the
 * wire never reorders messages.
 */
function withOlderPage(
  state: DataState,
  sessionId: string,
  page: { messages: Message[]; parts: Part[]; has_more: boolean; oldest_seq: number | null },
): Partial<DataState> {
  const merged = mergeHistory(state, sessionId, page.messages, page.parts);
  const order = merged.messages?.[sessionId] ?? state.messages[sessionId] ?? [];
  const messageById = merged.messageById ?? state.messageById;
  const sorted = [...order].sort((a, b) => {
    const left = messageById[a]?.created_at ?? '';
    const right = messageById[b]?.created_at ?? '';
    return left.localeCompare(right);
  });
  return {
    ...merged,
    messages: { ...(merged.messages ?? state.messages), [sessionId]: sorted },
    history: {
      ...state.history,
      [sessionId]: {
        hasMore: page.has_more,
        oldestSeq: page.oldest_seq,
        loading: false,
      },
    },
  };
}

/**
 * Every event is applied as one `set`, so a burst of protocol events is one
 * store write per `EVENT_FLUSH_MS` window instead of one per event.
 *
 * Why this is not cosmetic: `useSyncExternalStore` re-renders on a *sync* lane.
 * When a write lands between React's commit and its passive-effect flush, the
 * snapshot check forces that sync re-render from the passive phase, and React's
 * `nestedUpdateCount` ratchets up. A token-level `part.delta` stream plus the
 * fs watcher's `file.changed` firehose (dozens per second) keeps that ratchet
 * climbing until React throws #185 ("Maximum update depth exceeded") from
 * inside `set` — which kills the event pump and freezes the console. Coalescing
 * caps the write rate and lets the ratchet reset between frames.
 */
const EVENT_FLUSH_MS = 16;
/** Flush immediately above this backlog so memory cannot grow while rendering. */
const EVENT_FLUSH_MAX = 512;

/** Read `DataState` view of the store; patched copies are folded per flush. */
function dataStateOf(state: WebStore): DataState {
  return {
    lastSeq: state.lastSeq,
    appliedDeltaSeqs: state.appliedDeltaSeqs,
    server: state.server,
    sessions: state.sessions,
    sessionOrder: state.sessionOrder,
    pinnedIds: state.pinnedIds,
    pinVersion: state.pinVersion,
    activeSessionId: state.activeSessionId,
    messages: state.messages,
    messageById: state.messageById,
    parts: state.parts,
    partById: state.partById,
    permissions: state.permissions,
    questions: state.questions,
    policyNotices: state.policyNotices,
    turnPermissionCount: state.turnPermissionCount,
    turnKey: state.turnKey,
    historyLoaded: state.historyLoaded,
    history: state.history,
    queues: state.queues,
    sending: state.sending,
    pendingTurn: state.pendingTurn,
    outbound: state.outbound,
    mismatches: state.mismatches,
    mismatchCount: state.mismatchCount,
    busyNotice: state.busyNotice,
    imageNotice: state.imageNotice,
    fileVersion: state.fileVersion,
    toasts: state.toasts,
    ptyVersion: state.ptyVersion,
    checkpoints: state.checkpoints,
    checkpointExhausted: state.checkpointExhausted,
    steerMeta: state.steerMeta,
    steerRetracted: state.steerRetracted,
    breakLines: state.breakLines,
    evicted: state.evicted,
    turnPhase: state.turnPhase,
    jobs: state.jobs,
    jobsLoaded: state.jobsLoaded,
    consoleLog: state.consoleLog,
    consoleLive: state.consoleLive,
  };
}

/* --------------------------------------- T727: scope round trip completion */

/**
 * T727 (§v2.2 三) — **why** a scope round trip is or is not whole.
 *
 * The old boolean (`scopeRoundTripComplete`) short-circuited four conditions and
 * returned `false` for every one of them. That is fine for the caller (it only
 * demotes on `true`) but makes a **silent** failure invisible in production: a
 * failed pin lookup and a sleeping agent produce the same "nothing happened",
 * so 「仅本地副本」 never appears and there is no way to tell which condition
 * blocked it. The reasons below name the first failing condition, in the same
 * order the boolean used to check them — `complete` is the old `true`.
 */
export type ScopeRoundTripReason =
  /** ① the agent is not `running` (a sleeping agent answers an empty page). */
  | 'agent_not_running'
  /** ② wire `has_more` is not `false` (more pages exist). */
  | 'has_more'
  /** ③ no trusted pager and the page is exactly full, so it may have been cut. */
  | 'page_short'
  /** ④ `pinned` is absent — the pin lookup failed / did not answer for this agent. */
  | 'pinned_missing'
  /** All four conditions hold: the page proves the scope round trip is whole. */
  | 'complete';

export interface ScopeRoundTripArgs {
  agent: AgentInfo | null;
  page: SessionsPage;
  capabilities: unknown;
  catalogue: AgentCatalogue | null;
  scopeAgent: string;
}

/**
 * T727 (§v2.2 ③) — can this daemon's wire `has_more` be trusted for **this**
 * scope?
 *
 * Only the registry path (`agents.multi`) guarantees `runtime.page_sessions`:
 * there `has_more` is the pager's truth (a keyset cursor, or a widened union
 * that says whether *the union* is exhausted). The non-registry `else` branch
 * hard-codes `has_more=False` and truncates the list to `size`, so a `false`
 * there means "this is all I was asked for", never "this is all there is".
 *
 * `capabilities` not loaded yet (`undefined`) ⇒ `isMultiAgent` is false ⇒
 * untrusted ⇒ the round trip cannot prove completeness. Conservative: a
 * missing capability costs a demotion, a wrong one costs the user's rows.
 */
function hasTrustedPager(
  capabilities: unknown,
  agentId: string,
  catalogue: AgentCatalogue | null,
): boolean {
  if (!isMultiAgent(capabilities)) return false;
  return (catalogue?.items ?? []).some((item) => item.id === agentId);
}

/**
 * T727 (§v2.2 三) — the **first** condition that fails, in the exact order the
 * boolean used to check them, or `'complete'` when all four hold.
 *
 * Each condition is a concrete wrong answer the ADR measured:
 *
 *   ① `agentState === 'running'` — a sleeping agent answers an empty page with
 *      `has_more=false` (the service wakes it first, but a failed wake still
 *      returns 200), which would demote the entire scope the moment it naps;
 *   ② `page.hasMore === false` — the **raw wire** field, never
 *      `sessionPageState().hasMore` (that one folds `page.length > 30` into
 *      `false`, i.e. it reports "done" exactly when the union was *not*
 *      exhausted but this agent's rows all happened to be in the window);
 *   ③ a trusted pager, or — for a v1 adapter that truncates to `size` — a page
 *      that is not even full (`< SESSION_PAGE`): "exactly full" cannot be
 *      distinguished from "was cut", so it is never complete;
 *   ④ `page.pinned !== undefined` — a failed pin lookup omits the key, and a
 *      pinned session outside `items` would then look vanished.
 *
 * The ids themselves are accumulated by `reconcilePageScope` (`seen` is the
 * union over the whole round trip, §v2.1-2), not read from one page.
 */
export function explainScopeRoundTrip(args: ScopeRoundTripArgs): ScopeRoundTripReason {
  const { agent, page, capabilities, catalogue, scopeAgent } = args;
  if (agentState(agent) !== 'running') return 'agent_not_running';
  if (page.hasMore !== false) return 'has_more';
  if (!hasTrustedPager(capabilities, scopeAgent, catalogue) && page.length >= SESSION_PAGE) {
    return 'page_short';
  }
  if (page.pinned === undefined) return 'pinned_missing';
  return 'complete';
}

/**
 * The boolean the caller still wants: one predicate, not two.
 *
 * Defined **in terms of** {@link explainScopeRoundTrip} so the two can never
 * drift — a second copy of the four conditions is exactly how a reason and a
 * decision end up disagreeing about the same page.
 */
export function scopeRoundTripComplete(args: ScopeRoundTripArgs): boolean {
  return explainScopeRoundTrip(args) === 'complete';
}

/**
 * The one warning per agent for the silent failure: a `pinned` key that never
 * arrives. `has_more` / `page_short` are normal paging states and
 * `agent_not_running` is a legitimate agent state, so they stay quiet; only
 * {@link ScopeRoundTripReason} `pinned_missing` means a feature is switched off
 * with no way to see it.
 *
 * Deduplicated by agent id (not by page): the same agent's list is refreshed on
 * every foreground / scroll, and a per-page warning would flood the console.
 */
const warnedPinnedMissing = new Set<string>();
function warnPinnedMissingOnce(scopeAgent: string): void {
  if (warnedPinnedMissing.has(scopeAgent)) return;
  warnedPinnedMissing.add(scopeAgent);
  console.warn(
    `[nini-scope] agent「${scopeAgent}」的本轮 /api/sessions 没有 pinned 字段` +
      '（pin 查询失败或该 agent 不返回），因此无法判定往返完整，' +
      '「仅本地副本」降级本轮已跳过（会话本身不受影响）。',
  );
}

/**
 * Last live connection config (kept for the offline banner's 「重试连接」).
 * Module-level like the other single-flight guards: one page has one live
 * connection, and a retry must never need the caller to re-supply credentials.
 */
let lastConnectConfig: ConnectionConfig | null = null;

export const useStore = create<WebStore>()((set, get) => {
  /** Events waiting for the next coalesced flush (see `EVENT_FLUSH_MS`). */
  let pending: NiniEvent[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** `resync()` is single-flight: a burst of `resync.required` must collapse. */
  let resyncing = false;
  /** Timestamps of recent rebuilds; a service that keeps demanding one gets backed off. */
  let resyncStamps: number[] = [];
  /**
   * T822 ③ — the two clocks the rebuild-notice rule needs (`lib/resyncNotice.ts`):
   * when the last protocol frame landed, and when the tab last came back from
   * the background. A rebuild triggered while the page is hidden, right after a
   * resume, or after a silent period is background maintenance — the status line
   * says so, the toast stays quiet.
   */
  let lastEventAt: number | null = null;
  let lastResumeAt: number | null = null;
  /** Last time the rebuild toast was shown (10-minute window). */
  let lastResyncToastAt: number | null = null;
  /** Every read that a page-hidden / disconnect / session-switch must abort. */
  const requests = new Inflight();
  /** Hooks from the active connection, reused when the stream is re-attached. */
  let streamHooks: StreamHooks = {};
  let visibilityWatching = false;
  /** One `GET /api/shell/jobs` per session at a time (three triggers overlap). */
  const jobsInFlight = new Set<string>();
  /**
   * 决策卡的 `GET /api/questions?session=` 单飞：切会话 / 重连 / 首帧可能同时
   * 触发，一条会话只允许一个读在飞（与 `jobsInFlight` 同一个理由）。
   */
  const questionReadsInFlight = new Set<string>();
  /** Last `turn.finished` seq that refreshed jobs, so a replay cannot refetch. */
  const jobTurnSeen = new Map<string, number>();
  /**
   * Steer rows whose `turn.steer_dropped{outcome:"queued"}` was already
   * announced. A reconnect replays the frame; the toast must not repeat.
   */
  const steerDropToasted = new Set<string>();
  /**
   * §28 reconciliation triggers overlap: a foreground resume rebuilds the stream
   * (`server.hello` follows) *and* asks for the queue itself. One read per second
   * per session keeps the pair collapsed while a later reconnect still refetches.
   */
  const queueReconciledAt = new Map<string, number>();
  /** How long two reconciliation triggers on one session count as the same read. */
  const QUEUE_RECONCILE_COALESCE_MS = 1_000;
  /**
   * `POST /api/sessions` answered `501 projects_unsupported` on **this**
   * connection: the `project` field is dropped until the next connect (a
   * reconnect may reach a service that supports it). The scope itself is left
   * alone — `GET /api/sessions?project=` still worked, only create does not.
   */
  let createProjectUnsupported = false;

  /* ------------------------------------------- T696: first-frame deadlines */

  /** Drop one session's deadline timer (never touches store state). */
  const clearFirstFrameTimer = (id: string): void => {
    const timer = firstFrameTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      firstFrameTimers.delete(id);
    }
  };

  /**
   * T696 §7.2: clear `stalled` / `error` and the timer for one session. Called
   * on landing, failure (after recording the error), switch-away, delete and
   * before a retry. One set, and only when something is actually there.
   */
  const resetFirstFrame = (id: string): void => {
    clearFirstFrameTimer(id);
    set((state) => {
      const hasClock = state.firstFrame[id] !== undefined;
      const hasError = state.historyError[id] !== undefined;
      if (!hasClock && !hasError) return {};
      const firstFrame = { ...state.firstFrame };
      delete firstFrame[id];
      const historyError = { ...state.historyError };
      delete historyError[id];
      return { firstFrame, historyError };
    });
  };

  /**
   * T696 §7.1 / §7.4: a read failed — record the reason (`failed` outranks
   * `stalled`) and drop the clock so no later frame flips it to `stalled`.
   */
  const failFirstFrame = (id: string, message: string): void => {
    clearFirstFrameTimer(id);
    set((state) => {
      const firstFrame = { ...state.firstFrame };
      delete firstFrame[id];
      return { firstFrame, historyError: { ...state.historyError, [id]: message } };
    });
  };

  /**
   * T696 §7.2: arm the 4s deadline for a real network miss. The store owns the
   * timer: it fires only while `id` is still the open session, still unloaded
   * and not failed — then it flips `stalled` (and the component stops painting
   * skeleton rows). `unref` keeps a node test from being held open by it.
   */
  const scheduleFirstFrameDeadline = (id: string): void => {
    clearFirstFrameTimer(id);
    const startedAt = Date.now();
    set((state) => ({
      firstFrame: { ...state.firstFrame, [id]: { startedAt, stalled: false } },
    }));
    const timer = setTimeout(() => {
      firstFrameTimers.delete(id);
      const state = get();
      if (state.activeSessionId !== id) return;
      if (state.historyLoaded[id]) return;
      if (state.historyError[id]) return;
      if (!state.sessions[id]) return;
      set((current) => ({
        firstFrame: { ...current.firstFrame, [id]: { startedAt, stalled: true } },
      }));
    }, T_STALL_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    firstFrameTimers.set(id, timer);
  };

  /* ------------------------------------------------------------ favorites */

  /** `localStorage` or `null` (node, private mode where access throws). */
  const favoritesStorage = (): Storage | null => {
    if (typeof window === 'undefined') return null;
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  };

  /** The four §38 calls over the current transport (one place, one shape). */
  const favoritesPort = (client: NiniClient): FavoritesPort => {
    const wire = client.transport;
    return {
      list: async () => parseFavoritesList(await wire.request<unknown>('GET', '/api/favorites')),
      create: async (turn) =>
        parseFavoriteCreated(
          await wire.request<unknown>('POST', '/api/favorites', favoriteRequestBody(turn)),
        ),
      remove: async (id) =>
        parseFavoriteRemoved(
          await wire.request<unknown>('DELETE', `/api/favorites/${encodeURIComponent(id)}`),
        ),
      clear: async () => {
        const raw = await wire.request<unknown>('DELETE', '/api/favorites');
        const removed = Number(rec(raw).removed);
        return { removed: Number.isFinite(removed) && removed > 0 ? Math.trunc(removed) : 0 };
      },
    };
  };

  /**
   * Does the daemon own the list? The capability bit is the answer once
   * `/api/info` has landed; before that (cold boot, mid-reconnect) the
   * remembered bit keeps a click from writing into a cache that would be
   * overwritten — such a click is refused with a readable error instead.
   */
  const serverFavorites = (state: WebStore): boolean =>
    favoritesBackend(state.server?.capabilities) === 'server' || state.favoritesRemote;

  /** Writes are allowed only on a live socket; offline ⇒ readable refusal. */
  const favoritesWritable = (state: WebStore): boolean =>
    Boolean(state.transport) && state.status === 'connected';

  /**
   * One successful write: publish the new list + refresh the offline cache in
   * the same turn (the cache is the **server** list, never a second source).
   */
  const commitFavorites = (items: FavoriteTurn[]): void => {
    set({ favorites: items });
    const storage = favoritesStorage();
    if (storage) saveFavorites(storage, items);
  };

  /** Single-flight: a burst of `refetch` plans collapses into one GET. */
  let favoritesFetchInFlight: Promise<void> | null = null;
  let favoritesRefetchQueued = false;
  /** One 「旧收藏还没同步」 notice per session — the retry is automatic. */
  let favoritesMigrateToasted = false;

  /**
   * §38: `favorites.changed` is a **delta**. The plan is pure
   * (`favoritesApi.ts#planFavoritesEvent`); this only applies it.
   */
  const applyFavoritesFrame = (items: FavoriteTurn[], data: unknown): FavoriteTurn[] => {
    const plan = planFavoritesEvent(parseFavoritesEvent(data), items);
    // A full read is owed only when the frame cannot be applied locally (an
    // `added` id we do not hold, or a `count` that disagrees) — never per event.
    if (plan.refetch) void get().loadFavorites();
    return applyFavoritesPlan(items, plan);
  };

  /**
   * §38 add: optimistic row, then `POST /api/favorites`. The daemon is
   * idempotent by `id`, so a retried click (or a double-click) cannot create a
   * second row; the response carries the **server** `savedAt`, which replaces
   * the optimistic one so two tabs show the same timestamp.
   */
  const addFavoriteRemote = async (turn: Omit<FavoriteTurn, 'savedAt'>): Promise<void> => {
    const state = get();
    if (!favoritesWritable(state)) {
      get().notify(t('favorites.offline'), 'error');
      return;
    }
    const transport = state.transport as NiniClient;
    const before = get().favorites;
    // §38.6: the daemon evicts the oldest row silently at the cap — say it
    // *before* the write, not after the row disappears.
    const atCap = favoriteLimitHintDue(before);
    if (atCap) get().notify(t('favorites.limitHint', { max: FAVORITES_LIMIT }), 'info');
    const optimistic: FavoriteTurn = { ...turn, savedAt: new Date().toISOString() };
    commitFavorites(
      [optimistic, ...before.filter((item) => item.id !== turn.id)].slice(0, FAVORITES_LIMIT),
    );
    try {
      const result = await favoritesPort(transport).create(optimistic);
      if (get().transport !== transport) return;
      const saved = result.favorite ?? optimistic;
      const items = [saved, ...get().favorites.filter((item) => item.id !== saved.id)]
        .sort(bySavedAtDesc)
        .slice(0, FAVORITES_LIMIT);
      commitFavorites(items);
      // A cap write can evict a row we did not pick (same-ms ties sort by id):
      // read the truth once instead of guessing which row went.
      if (atCap || (result.total >= 0 && result.total !== items.length)) {
        void get().loadFavorites();
      }
      get().notify(t('favorites.added'), 'success');
    } catch (error) {
      if (isAbortError(error) || get().transport !== transport) return;
      commitFavorites(before);
      get().notify(favoriteWriteFailureCopy(error), 'error');
    }
  };

  /**
   * §38 delete: optimistic filter, then `DELETE /api/favorites/{id}`.
   * `removed:false` is a **success** (another device already deleted it — the
   * contract makes retried DELETEs idempotent so the client never pops an
   * error); a real failure rolls the row back with a readable message.
   */
  const removeFavoriteRemote = async (
    id: string,
    options: { quiet?: boolean } = {},
  ): Promise<void> => {
    const state = get();
    if (!favoritesWritable(state)) {
      get().notify(t('favorites.offline'), 'error');
      return;
    }
    const transport = state.transport as NiniClient;
    const before = get().favorites;
    commitFavorites(before.filter((item) => item.id !== id));
    try {
      const result = await favoritesPort(transport).remove(id);
      if (get().transport !== transport) return;
      if (result.total >= 0 && result.total !== get().favorites.length) {
        void get().loadFavorites();
      }
      if (!options.quiet) get().notify(t('favorites.removed'), 'success');
    } catch (error) {
      if (isAbortError(error) || get().transport !== transport) return;
      commitFavorites(before);
      get().notify(favoriteWriteFailureCopy(error), 'error');
    }
  };

  /* -------------------------------------------------------------- projects */

  /**
   * The `?project=` scope for the next read.
   *
   * Two gates in one place: the daemon must advertise `projects.list` **and**
   * this client may `projects.select` (T818 — a guest that can list projects
   * cannot file a session under one), so an older/denied client never sees the
   * parameter even with a stale stored pick; and the pick must be a non-empty
   * id. `bootstrap` passes the capabilities it just read because `server` is set
   * later in the same tick.
   */
  const scopedProject = (
    state: WebStore,
    capabilities: unknown = state.server?.capabilities,
    effective: unknown = state.server?.effective,
  ): string | null =>
    hasProjectsCapability(capabilities) &&
    canSelectProject(capabilities, effective, state.connectionMode)
      ? projectQueryValue(state.selectedProject)
      : null;

  /**
   * The `?agent=` scope for the next read.
   *
   * One gate: the catalogue must list the pick (`/api/agents` answered and the
   * id is still there). A daemon without the endpoint, or a stale stored id,
   * therefore never sees the parameter — the list stays unfiltered instead of
   * emptying itself against an id the service would `404 unknown_agent`.
   */
  const scopedAgent = (
    state: WebStore,
    effective: unknown = state.server?.effective,
  ): string | null =>
    canUseAgentFilter(effective) ? effectiveAgentFilter(state.agents, state.agentFilter) : null;

  /**
   * T758 — the list's whole scope: the `(project, agent)` pair the next
   * `GET /api/sessions` page is filtered by.
   *
   * One value (not two independent reads) so a capture-before-await can compare
   * the pair afterwards: project A + agent B is a different scope from project B
   * + agent B, and a page that belongs to either must not land in the other.
   */
  const listScope = (
    state: WebStore,
    capabilities?: unknown,
    effective?: unknown,
  ): SessionListScope => ({
    project: scopedProject(state, capabilities, effective),
    agent: scopedAgent(state, effective ?? state.server?.effective),
  });

  /** {@link listScope} as one comparable key (see `scopeKeyOf`). */
  const listScopeKey = (state: WebStore): string => scopeKeyOf(listScope(state));

  /**
   * The project is gone (`404 project_not_found`): drop the stored pick, empty
   * the scope and say it **once**. Clearing the selection is what makes the
   * notice once-only — every later read is already unscoped, so it cannot 404
   * the same way again.
   */
  const forgetProject = (projectId: string): void => {
    const name =
      get().projects?.find((project) => project.id === projectId)?.name ??
      projectQueryValue(projectId) ??
      projectId;
    writeSelectedProject(null);
    set({
      selectedProject: null,
      projects: get().projects?.filter((project) => project.id !== projectId) ?? null,
      sessions: {},
      sessionOrder: [],
      pinnedIds: [],
      activeSessionId: undefined,
      sessionHasMore: false,
      sessionCursor: null,
      loadingMoreSessions: false,
      sessionLoadError: null,
      sessionsHydrated: false,
    });
    get().notify(t('project.gone', { name }), 'info');
  };

  /**
   * One scoped `GET /api/sessions` — the **only** place the list is read.
   *
   * Every entry point (cold start, refresh, older page, reconnect rebuild) goes
   * through here, so a picked project / agent can never leave one of them
   * unscoped. A `404 project_not_found` is not an error screen: the pick is
   * forgotten and the very same call is answered with the unscoped page. A
   * `404 unknown_agent` (the agent was removed under us) is handled the same
   * way: the filter is dropped to 所有 agent and the read is retried once.
   *
   * `answered` (T758 ③) is written with the scope this read **actually answered
   * with**, which the two fallbacks change mid-call. The caller compares it with
   * the scope in force afterwards: a page must belong to the scope the user is
   * looking at — and after a fallback that is the *new* scope, not the one the
   * call started with. Without this, forgetting a deleted project would throw
   * away the very page that replaced it.
   */
  const listScoped = async (
    query: { limit: number; before?: string | null; signal?: AbortSignal; cache?: boolean },
    capabilities: unknown = get().server?.capabilities,
    answered?: SessionListScope,
    effective: unknown = get().server?.effective,
  ): Promise<SessionsPage> => {
    const transport = get().transport;
    if (!transport) throw new NiniApiError(0, 'offline', '未连接');
    const project = scopedProject(get(), capabilities, effective);
    const agent = scopedAgent(get(), effective);
    const note = (scope: SessionListScope): void => {
      if (answered) {
        answered.project = scope.project;
        answered.agent = scope.agent;
      }
    };
    note({ project, agent });
    try {
      return await listSessionsFor(transport, { ...query, project, agent });
    } catch (error) {
      if (project && isProjectGone(error)) {
        forgetProject(project);
        note({ project: null, agent });
        return await listSessionsFor(transport, { ...query, project: null, agent });
      }
      if (agent && isAgentGone(error)) {
        // T758 ⑤: not a user decision — the agent was removed under us — so the
        // key is cleared (「从没存过」) instead of recording 「用户选了所有
        // agent」. The next `/api/agents` answer may still default to core.
        clearAgentFilter();
        set({ agentFilter: null });
        note({ project, agent: null });
        return await listSessionsFor(transport, { ...query, project, agent: null });
      }
      throw error;
    }
  };

  /* ------------------------------------------- T727: `replicas` scope reconcile */

  /**
   * The ids the **current** scope round trip has seen, across pages: a first
   * page starts it over, each later page unions into it (§v2.1-2). `null` = no
   * round trip in progress (`?agent=` is null, or a filter/transport moved).
   */
  let scopeSeen: { key: string; ids: Set<string> } | null = null;

  /**
   * T727 (§v2.1-2) — **the only place a local row becomes `replicas`.**
   *
   * Everything that is local for this scope and not in `seen` is a row the
   * authority no longer lists. The layer keeps the last word on I1 (a bodyless
   * row stays `live`), because only it can count bytes.
   *
   * T769: "local for this scope" is the T758 `(project, agent)` pair, decided by
   * `sessionInScope` — the same one rule the read paths (local backfill and
   * first-page pruning) use. Comparing only the agent demoted a row that belongs
   * to the same agent in *another* project, whose round trip says nothing about
   * it (the write's `?project=A` page is not an authority over project B).
   *
   * Reading the rows from the database (not from `state.sessions`) is
   * deliberate: the list in memory is a view, the database is the copy — a row
   * that exists locally but was never painted is exactly one we must not lose.
   *
   * `classes` is the ADR's own predicate input (§v2.1-1): "is this local row an
   * agent row at all?" is asked through `isNonCoreAgentRow`, the same function
   * the rebuild gate uses, never by comparing a row's agent id to a transport
   * name here. `classes === null` (unknown directory) answers `false` per row,
   * so an unclassifiable catalogue demotes nothing.
   */
  async function reconcileScopeCompletion(args: {
    scope: SessionListScope & { agent: string };
    seen: ReadonlySet<string>;
    classes: AgentClassMap | null;
  }): Promise<void> {
    const provider = localRead();
    const mark = provider?.markReplicas;
    if (!provider || !mark) return;
    let rows: ReadonlyArray<Record<string, unknown>>;
    try {
      rows = await provider.readSessions();
    } catch (error) {
      warnLocalOnce(provider, error);
      return;
    }
    const lastSeenAt = new Date().toISOString();
    const updates: Array<{ id: string; local_state: 'replicas'; last_seen_at: string }> = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      // T758/T769: only rows in this `(project, agent)` scope. `doc.agent` is
      // the profile id (`nini` on the stock install) — never the transport
      // name; the pair rule comes from `sessionInScope`, never a private copy.
      if (!sessionInScope(row, args.scope)) continue;
      // §v2.1-1: and it must be an **agent** row by the one predicate, not by
      // this loop's own opinion of what an agent id looks like.
      if (!isNonCoreAgentRow(row, args.classes)) continue;
      const id = typeof row['id'] === 'string' ? row['id'] : '';
      if (!id || args.seen.has(id)) continue;
      if (row['deleted'] === 1) continue;
      updates.push({ id, local_state: 'replicas', last_seen_at: lastSeenAt });
    }
    if (updates.length === 0) return;
    try {
      await mark.call(provider, updates);
    } catch (error) {
      warnLocalOnce(provider, error);
      return;
    }
    // T730 — the list on screen and the mark in the database are two copies of
    // one fact; until they agree, the user sees a live row for something the
    // authority has stopped listing. Re-read the rows the layer wrote (only the
    // layer knows which ones survived I1 `replicas ⇒ has_body`) and repaint just
    // those, so the 「仅本地副本」 badge appears on this tick instead of after the
    // next cold start.
    const moved = new Map<string, string>();
    const asked = new Set(updates.map((entry) => entry.id));
    try {
      const after = await provider.readSessions();
      for (const row of after) {
        if (!row || typeof row !== 'object') continue;
        if (row['local_state'] !== 'replicas') continue;
        const id = typeof row['id'] === 'string' ? row['id'] : '';
        // Only the rows this round trip asked about: another agent's older copy
        // is not this answer's business, and the list may have moved on.
        if (!id || !asked.has(id)) continue;
        moved.set(id, typeof row['last_seen_at'] === 'string' ? row['last_seen_at'] : lastSeenAt);
      }
    } catch (error) {
      warnLocalOnce(provider, error);
      return;
    }
    if (moved.size === 0) return;
    set((state) => {
      const sessions = { ...state.sessions };
      let changed = false;
      for (const [id, seenAt] of moved) {
        const row = sessions[id];
        if (!row || row.local_state === 'replicas') continue;
        sessions[id] = { ...row, local_state: 'replicas', last_seen_at: seenAt };
        changed = true;
      }
      return changed ? { sessions } : {};
    });
  }

  /**
   * T727 — after a list page landed: accumulate the ids this round trip saw,
   * and if the round trip is now complete, demote everything local for the
   * agent it did not list.
   *
   * Called from `refreshSessions` (`firstPage: true`) and `loadMoreSessions`
   * (`firstPage: false`) and nowhere else. The guards, in order:
   *
   *   - `scope.agent === null` — an "all agents" list only contains what the
   *     router holds **online**, so its "complete" is a lie about offline
   *     agents; never reconcile it (§v2.1-2);
   *   - the transport is still the one the request ran on — a reconnect must not
   *     apply an old answer;
   *   - `scopeKeyOf(listScope(get())) === scopeKeyOf(scope)` (§v2.2 飞行中复核):
   *     `listScoped` silently retries with `agent: null` when the agent
   *     disappeared, and that response would otherwise demote the whole agent.
   *     T758 widened the comparison from the agent to the whole `(project,
   *     agent)` pair: a page fetched for project A says nothing about what
   *     project B holds, so a project switch mid-flight must not demote it;
   *   - the scope agent is a **non-core** catalogue row (§v2.1-1): a core
   *     profile's rows are the engine's live rows, never a copy.
   *
   * `scopeSeen` is the scope's evidence, **accumulated across pages** and
   * restarted by a first page (§v2.1-2: 「`seen` 只在同一 scope 内累积；换
   * scope、或 `refreshSessions` 重拉第一页时重置」). A later page that finds no
   * first page for its scope makes no claim at all — a partial union reported as
   * whole is exactly the "page 2 demotes page 1" bug. `scopeSeen.key` is the
   * T758 tuple key for the same reason: two projects are two round trips.
   */
  async function reconcilePageScope(args: {
    scope: SessionListScope;
    page: SessionsPage;
    transport: unknown;
    firstPage: boolean;
  }): Promise<void> {
    const { scope, page, firstPage } = args;
    const scopeAgent = scope.agent;
    const pageIds = [
      ...page.items.map((row) => row.id),
      ...(page.pinned ?? []).map((row) => row.id),
    ];
    if (!scopeAgent) {
      scopeSeen = null;
      return;
    }
    if (get().transport !== args.transport) return;
    if (listScopeKey(get()) !== scopeKeyOf(scope)) return;
    if (firstPage) {
      scopeSeen = { key: scopeKeyOf(scope), ids: new Set(pageIds) };
    } else if (scopeSeen?.key === scopeKeyOf(scope)) {
      for (const id of pageIds) scopeSeen.ids.add(id);
    } else {
      return;
    }
    const state = get();
    const catalogue = state.agents;
    const item = (catalogue?.items ?? []).find((row) => row.id === scopeAgent) ?? null;
    if (!item) return;
    // §v2.1-1 — the scope agent must be a **non-core** catalogue row: a core
    // profile's rows are the engine's live rows, never a copy. Asked through the
    // one predicate (`AgentClassMap`), never by comparing a transport literal in
    // place; `classes === null` (a directory nothing can be classified from)
    // answers `false`, which here means "do not demote" (conservative).
    const classes = toAgentClasses(catalogue);
    if (!isNonCoreAgentRow({ agent: scopeAgent }, classes)) return;
    const reason = explainScopeRoundTrip({
      agent: item,
      page,
      capabilities: state.server?.capabilities,
      catalogue,
      scopeAgent,
    });
    // The silent one only: without `pinned` this scope can never demote, and
    // nothing on screen says why. Warned once per agent (see helper).
    if (reason === 'pinned_missing') warnPinnedMissingOnce(scopeAgent);
    if (reason !== 'complete') return;
    await reconcileScopeCompletion({
      // T769: the whole `(project, agent)` scope, not just the agent — the same
      // value the page's `scopeKeyOf` compared before awaiting.
      scope: { project: scope.project, agent: scopeAgent },
      seen: scopeSeen.ids,
      classes,
    });
  }

  /**
   * A filter changed (project or agent): drop the old filter's rows + keyset
   * cursor, abort its in-flight reads and pull exactly one new first page.
   *
   * The **open conversation's row** is kept in the map so the chat does not
   * flash its empty state while the new page is in flight; the row only stays
   * open when the new page still lists it — changing the *filter* must never
   * silently switch the conversation the user is reading (same rule as the
   * phone). Both dropdowns share this, so they cannot drift apart.
   */
  const reloadListForFilterChange = async (): Promise<void> => {
    // A read that started under the old filter must not land in the new list.
    requests.abortAll();
    const previous = get().activeSessionId;
    const previousRow = previous ? get().sessions[previous] : undefined;
    set({
      sessions: previous && previousRow ? { [previous]: previousRow } : {},
      sessionOrder: [],
      pinnedIds: [],
      activeSessionId: previous,
      sessionHasMore: false,
      sessionCursor: null,
      loadingMoreSessions: false,
      sessionLoadError: null,
      // The rows of the old filter are gone: the new first page is in flight,
      // so the list is 「首屏加载中」 until it lands (never 「还没有会话」).
      sessionsHydrated: false,
    });
    await get().refreshSessions({ cache: false });
    const state = get();
    const listed = state.sessionOrder;
    const keep =
      state.activeSessionId && listed.includes(state.activeSessionId)
        ? state.activeSessionId
        : undefined;
    if (previous && previous !== keep) {
      set((current) => {
        const sessions = { ...current.sessions };
        delete sessions[previous];
        return { sessions, activeSessionId: keep };
      });
    }
    if (keep) await get().selectSession(keep);
  };

  /**
   * §28 reconciliation: the prompt FIFO lives in the daemon's **memory**
   * (`runtime._prompt_queues`), so a restart empties it while this tab still
   * holds the optimistic rows. Every reconnect / foreground / resync re-reads
   * the open conversation once — but only when either side still believes there
   * is a queue (`queueNeedsReconcile`: ghost rows here, or `queue_len` there),
   * which leaves an idle conversation's read count exactly where it was.
   *
   * Returns the in-flight `GET /queue` (resolved when nothing needed it) so a
   * caller awaiting a refresh set can include it. Overlapping triggers collapse
   * on `queueReconciledAt`.
   */
  const reconcileOpenQueue = (sessionId?: string | null): Promise<void> => {
    const state = get();
    const id = sessionId ?? state.activeSessionId;
    if (!id || !state.transport || !state.visible) return Promise.resolve();
    const localRows = state.queues[id]?.length ?? 0;
    if (!queueNeedsReconcile(localRows, queueLenOf(state.sessions[id]))) return Promise.resolve();
    const now = Date.now();
    if (now - (queueReconciledAt.get(id) ?? 0) < QUEUE_RECONCILE_COALESCE_MS) {
      return Promise.resolve();
    }
    queueReconciledAt.set(id, now);
    return get().loadQueue(id);
  };

  /** The 409 classifier for a caught send failure (`null` for other errors). */
  const busyOf = (error: unknown) =>
    error instanceof NiniApiError ? promptBusyCopy(error.body, error.code) : null;

  /**
   * The vision-capability classifier for a caught send failure: a prompt that
   * carried an image to a text-only model 400s, and that is actionable copy
   * (switch model / drop the image), not `发送失败：…（HTTP 400）`.
   */
  const imageOf = (error: unknown): ImageNotice | null => {
    if (!(error instanceof NiniApiError)) return null;
    const bodyText =
      error.body !== null && typeof error.body === 'object'
        ? (error.body as Record<string, unknown>)
        : {};
    const detail = typeof bodyText.detail === 'string' ? bodyText.detail : undefined;
    const provider = typeof bodyText.provider_id === 'string' ? bodyText.provider_id : undefined;
    const model = typeof bodyText.model === 'string' ? bodyText.model : undefined;
    const hit = imageUnsupportedCopy({
      code: error.code,
      message: error.message,
      detail,
      body: error.body,
      provider,
      model,
    });
    if (!hit) return null;
    return { code: error.code, message: error.message, detail, provider, model };
  };

  /** One uuid for local keys and idempotency keys (crypto when available). */
  const uuid = (): string => {
    const value = globalThis.crypto?.randomUUID?.();
    return value ?? `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  };

  /** One idempotency key per send (contract §28.1 dedupes retries by it). */
  const newClientRequestId = (): string => uuid();

  /**
   * The exact body sent to `POST …/prompt`. It **always** declares `queue:true`:
   * an idle session runs it immediately (`200`), a busy one queues it (`202`) —
   * so a send racing a just-started turn is never refused with a `409`.
   *
   * `delivery` is pure additive (§36): `buildPromptBody` appends it **last** and
   * only when set, so a runtime without `prompt.steer` sends a body byte-for-byte
   * identical to the pre-§36 shape.
   */
  const promptBody = (
    text: string,
    attachments: PromptAttachment[] | undefined,
    priority: boolean,
    delivery?: Delivery,
    clientRequestId?: string,
  ): Record<string, unknown> =>
    buildPromptBody({
      text,
      attachments,
      priority,
      delivery,
      clientRequestId: clientRequestId ?? newClientRequestId(),
    });

  const postPrompt = async (
    transport: NiniClient,
    sessionId: string,
    body: Record<string, unknown>,
  ) =>
    parsePromptResponse(
      await transport.transport.request<unknown>(
        'POST',
        `/api/sessions/${encodeURIComponent(sessionId)}/prompt`,
        body,
      ),
    );

  /**
   * Send one prompt, recovering from a *stale* `409 session_busy` once.
   *
   * When the body says no turn is live (`running_ms` 0/missing) the status row
   * is stuck: `force-idle` clears it and the same body is retried exactly once
   * (the same `client_request_id` makes the retry idempotent). A genuinely
   * running turn is *not* retried — the caller shows the readable banner with an
   * abort action instead (the server would 409 again).
   */
  const deliverPrompt = async (
    transport: NiniClient,
    sessionId: string,
    body: Record<string, unknown>,
  ) => {
    try {
      return await postPrompt(transport, sessionId, body);
    } catch (error) {
      const busy = busyOf(error);
      if (!busy || !busy.stale) throw error;
      try {
        await transport.transport.request(
          'POST',
          `/api/sessions/${encodeURIComponent(sessionId)}/force-idle`,
        );
      } catch {
        // force-idle answers 409 when a turn really is live; the retry decides.
      }
      return postPrompt(transport, sessionId, body);
    }
  };

  /**
   * Commit the user row a delivery response already named.
   *
   * T626: the row is already on screen under `local:<uuid>` (painted the frame
   * the user hit send), so the ack **renames** it (`renameOutboundRow`) — one
   * message, one id, no second row. The direct insert below is only the
   * defensive path (an ack replayed into a store that lost the local row, e.g.
   * a rebuild): it stays idempotent by message id and is authoritative — a row
   * that already exists is never overwritten (it may carry parts we lack).
   */
  const insertOptimisticUser = (
    sessionId: string,
    messageId: string,
    text: string,
    data?: Message['data'],
    localId?: string,
  ): void => {
    const state = get();
    // T1223: the local echo wins the lookup even when `messageById[messageId]`
    // is already here — a `message.created` frame commonly beats the HTTP ack.
    // `renameOutboundRow`'s collision branch then drops the local row and
    // settles the server row (`synced`, merged `data`): one message, one row.
    // An explicit `localId` is authoritative; without it we fall back to the
    // oldest-compatible text match only for callers that predate the seam —
    // guessing by text cross-renames two identical prompts in flight.
    const explicit = localId ? state.outbound[localId] : undefined;
    const pending =
      explicit && explicit.session === sessionId
        ? explicit
        : localId
          ? undefined
          : Object.values(state.outbound)
              .filter((entry) => entry.session === sessionId && entry.status === 'sending')
              .sort((left, right) => right.updatedAt - left.updatedAt)
              .find((entry) => entry.text === text);
    if (pending) {
      const { patch } = renameOutboundRow(state, pending.id, messageId, Date.now(), data);
      set(patch);
      return;
    }
    if (state.messageById[messageId]) return;
    const partId = optimisticPartId(messageId);
    const order = state.messages[sessionId] ?? [];
    const now = Date.now();
    const created_at = new Date(now).toISOString();
    set({
      messages: order.includes(messageId)
        ? state.messages
        : { ...state.messages, [sessionId]: [...order, messageId] },
      messageById: {
        ...state.messageById,
        [messageId]: {
          id: messageId,
          session: sessionId,
          role: 'user',
          created_at,
          status: 'completed',
          parts: null,
          ...(data ? { data } : {}),
        },
      },
      parts: { ...state.parts, [messageId]: [partId] },
      partById: {
        ...state.partById,
        [partId]: { id: partId, message_id: messageId, type: 'text', text },
      },
      outbound: {
        ...state.outbound,
        [messageId]: {
          ...createOutboundMessage({
            id: messageId,
            session: sessionId,
            text,
            clientRequestId: '',
            now,
          }),
          status: 'sent',
          serverId: messageId,
        },
      },
    });
  };

  /**
   * T626: the 5 s 「仍在发送」 timer, per visible message id. Cleared on every
   * terminal transition (ack / failure / removal) so a late timer can never
   * resurrect or mutate a settled row.
   */
  const outboundTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearOutboundTimer = (id: string): void => {
    const timer = outboundTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      outboundTimers.delete(id);
    }
  };
  const armOutboundTimer = (id: string): void => {
    clearOutboundTimer(id);
    const timer = setTimeout(() => {
      outboundTimers.delete(id);
      const state = get();
      const entry = state.outbound[id];
      if (!entry || entry.status !== 'sending') return;
      const patch = updateOutboundRow(state, id, { stale: true }, Date.now());
      if (patch) set(patch);
    }, OUTBOUND_STALE_AFTER_MS);
    outboundTimers.set(id, timer);
  };

  /** Set the delivery state of a local row (no-op when it is already gone). */
  const markOutbound = (
    id: string,
    status: OutboundStatus,
    extra: { stale?: boolean; error?: string } = {},
  ): void => {
    const state = get();
    const patch = updateOutboundRow(state, id, { status, ...extra }, Date.now());
    if (patch) set(patch);
  };

  /**
   * 回合态（turn-level）的兜底定时器，按会话。
   *
   * 2026-12-08：提交成功后置 `pendingTurn[session]=true`，等服务的
   * `turn.started` 接手。若 agent 永不回包（长排队 / ACP 半死），这个定时器是
   * 唯一的出口 —— 10 s 后自动清零，避免停止按钮永远卡在「■」。
   */
  const pendingTurnTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** 提交预期开启回合：记下 `pendingTurn` 并挂上 10 s 兜底。 */
  const armPendingTurn = (sessionId: string): void => {
    const existing = pendingTurnTimers.get(sessionId);
    if (existing !== undefined) clearTimeout(existing);
    set({ pendingTurn: { ...get().pendingTurn, [sessionId]: true } });
    const timer = setTimeout(() => {
      pendingTurnTimers.delete(sessionId);
      // 期间若 `turn.started` / `turn.finished` / 失败已经接手，这里已是 false。
      if (get().pendingTurn?.[sessionId] === true) {
        set({ pendingTurn: { ...get().pendingTurn, [sessionId]: false } });
      }
    }, PENDING_TURN_TIMEOUT_MS);
    pendingTurnTimers.set(sessionId, timer);
  };

  /** 回合开始 / 结束 / 失败：撤掉兜底并清标记（幂等，没有也安全）。 */
  const releasePendingTurn = (sessionId: string): void => {
    const timer = pendingTurnTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingTurnTimers.delete(sessionId);
    }
    if (get().pendingTurn?.[sessionId] === true) {
      set({ pendingTurn: { ...get().pendingTurn, [sessionId]: false } });
    }
  };

  /** 还没真正开回合时点了停止：404/409 说明已经没有可中止的回合，等同「已停止」。 */
  const turnAlreadyStopped = (error: unknown): boolean => {
    const status = (error as { status?: unknown } | null)?.status;
    return status === 404 || status === 409;
  };

  /** Remove a local row (queue hand-over / 409 / 429): order, message, parts. */
  const removeLocalOutbound = (id: string): void => {
    clearOutboundTimer(id);
    const state = get();
    if (!state.outbound[id]) return;
    set(removeOutboundRow(state, id));
  };

  /**
   * A 4xx / session-gone refusal: the service does **not** have this message, so
   * the local row is withdrawn (`rejected`) and the body goes back into the
   * composer. Keeping the row would leave a message nobody owns on screen.
   */
  const rejectLocalOutbound = (id: string, text: string, sessionId: string): void => {
    clearOutboundTimer(id);
    const state = get();
    const rejected = updateOutboundRow(state, id, { status: 'rejected' }, Date.now());
    if (rejected) set(rejected);
    set(removeOutboundRow(get(), id));
    if (text) set({ draftRefill: { sessionId, text, nonce: Date.now() } });
  };

  /* --------------------------------------------------- local write path */

  /**
   * Fire-and-forget local write. **Never** awaited by the UI, never throws into
   * an action, one warning per layer: with a broken local database the console
   * must behave exactly like the plain network build.
   */
  const localWriteOnce = (
    where: string,
    run: (writer: LocalWriteProvider) => Promise<unknown>,
  ): void => {
    const writer = localWrite();
    if (!writer) return;
    try {
      void run(writer).catch((error: unknown) => warnLocalWriteOnce(writer, error, where));
    } catch (error) {
      warnLocalWriteOnce(writer, error, where);
    }
  };

  /** The canonical user-message row written in place of the temporary one. */
  const localMessageRow = (entry: OutboundMessage, serverId: string) => ({
    store: 'messages' as const,
    doc: {
      id: serverId,
      session_id: entry.session,
      role: 'user',
      created_at: entry.created_at,
      status: 'completed',
      parts: null,
    },
  });

  /**
   * Local-first half of a send: rows **and** the outbox intent, before the
   * request leaves. Awaited by `sendTo` (the strict §7.2 order) but wrapped so a
   * local failure only warns — it can never stop the message.
   */
  const enqueuePromptLocal = async (entry: OutboundMessage): Promise<void> => {
    const writer = localWrite();
    if (!writer) return;
    try {
      await writer.enqueueWrite({
        kind: 'prompt',
        local_id: entry.id,
        session_id: entry.session,
        client_request_id: entry.clientRequestId,
        payload: {
          text: entry.text,
          ...(entry.attachments && entry.attachments.length > 0
            ? { attachments: entry.attachments }
            : {}),
        },
        rows: outboundLocalRows(entry),
      });
    } catch (error) {
      warnLocalWriteOnce(writer, error);
    }
  };

  /** Ack: the temporary message row is renamed to the server id (one row). */
  const ackPromptLocal = (entry: OutboundMessage, serverId: string): void => {
    localWriteOnce('ackWrite', (writer) =>
      writer.ackWrite(entry.id, {
        server_id: serverId,
        rows: [localMessageRow(entry, serverId)],
      }),
    );
  };

  /** The prompt moved into the FIFO (`202`): the local message row is withdrawn. */
  const settlePromptLocal = (entry: OutboundMessage): void => {
    localWriteOnce('settleWrite', (writer) => writer.settleWrite(entry.id));
  };

  /** Failure / refusal: drop the optimistic rows (the UI keeps its own copy). */
  const rejectPromptLocal = (entry: OutboundMessage, reason: unknown): void => {
    localWriteOnce('rejectWrite', (writer) => writer.rejectWrite(entry.id, reason));
  };

  /**
   * Rename / pin / delete, local-first: the session row (or tombstone) is
   * written **with** the intent, so a reload while offline still shows what the
   * user asked for. `base` is the row to restore if the service refuses.
   */
  const enqueueSessionLocal = async (input: {
    kind: 'rename' | 'pin' | 'delete';
    id: string;
    base: Session;
    doc: Session;
    payload: Record<string, unknown>;
  }): Promise<void> => {
    const writer = localWrite();
    if (!writer) return;
    try {
      await writer.enqueueWrite({
        kind: input.kind,
        local_id: input.id,
        session_id: input.id,
        payload: input.payload,
        rows: [{ store: 'sessions', doc: { ...input.doc } }],
        base: { ...input.base },
      });
    } catch (error) {
      warnLocalWriteOnce(writer, error);
    }
  };

  /** Ack: the server's session row replaces the optimistic one. */
  const ackSessionLocal = (id: string, session?: Session | null): void => {
    localWriteOnce('ackWrite', (writer) =>
      writer.ackWrite(id, {
        server_id: id,
        ...(session
          ? {
              rows: [
                { store: 'sessions', doc: { ...session } as unknown as Record<string, unknown> },
              ],
            }
          : {}),
      }),
    );
  };

  /** Refusal / failure: restore the row before the intent (or un-tombstone). */
  const rejectSessionLocal = (id: string, reason: unknown): void => {
    localWriteOnce('rejectWrite', (writer) => writer.rejectWrite(id, reason));
  };

  /**
   * Stream-driven ack (slice 2): a `session.*` frame is the service's own word
   * that the intent landed, so a pending rename/pin/delete stops being replayed.
   * Prompt messages carry no `client_request_id` on the wire (F2) — their ack is
   * the HTTP response, never a guessed frame.
   */
  const ackLocalFromEvent = (event: NiniEvent): void => {
    const writer = localWrite();
    if (!writer) return;
    const data = rec(event.data);
    if (event.type === 'session.deleted') {
      const id = str(data.session_id) ?? str(event.session) ?? '';
      if (id) localWriteOnce('ackWrite', () => writer.ackWrite(id, { server_id: id }));
      return;
    }
    if (event.type === 'session.created' || event.type === 'session.updated') {
      const session = parseSession(data.session, '');
      if (!session) return;
      localWriteOnce('ackWrite', () =>
        writer.ackWrite(session.id, {
          server_id: session.id,
          // A frame that merely reports a session must not re-write its row.
          only_if_pending: true,
          rows: [{ store: 'sessions', doc: { ...session } as unknown as Record<string, unknown> }],
        }),
      );
    }
  };

  /**
   * Local-first send: paint the row → one request → the queued / steer / break /
   * busy / rejected / failed exits (requirements §14.14).
   *
   * `attempt` is the retry seam: a failed row retries with its **own**
   * `clientRequestId` and its **own** local id, so the service dedupes the
   * replay (one `message_id`) and the transcript gains no second row.
   */
  const sendTo = async (
    sessionId: string,
    text: string,
    transport: NiniClient,
    attachments?: PromptAttachment[],
    priority = false,
    delivery?: Delivery,
    attempt: { clientRequestId?: string; localId?: string } = {},
  ): Promise<SendOutcome> => {
    const previous = get().sessions[sessionId];
    const previousStatus = previous?.status;
    set({
      sending: { ...get().sending, [sessionId]: true },
      busyNotice: null,
      imageNotice: null,
    });
    // ① 先回显（同一帧）：请求还没发出去，这条消息已经在会话里，状态 `sending`。
    const clientRequestId = attempt.clientRequestId ?? newClientRequestId();
    const localId = attempt.localId ?? newLocalMessageId(uuid());
    const existingRow = get().outbound[localId];
    if (existingRow) {
      markOutbound(localId, 'sending', { stale: false });
    } else {
      set(
        insertOutboundRow(
          get(),
          createOutboundMessage({
            id: localId,
            session: sessionId,
            text,
            clientRequestId,
            now: Date.now(),
            attachments,
          }),
        ),
      );
    }
    // ② 本地先写（片 2）：临时 message/part 行 + outbox intent 落库，**然后**
    // 才发请求。本地库坏了只 warn 一次并继续发（纯网络回退）。
    // >5 s without an ack must not sit silently on `sending` (§14.14) — arm it
    // before the first `await` so a mocked clock still sees the timer.
    armOutboundTimer(localId);
    const entry = get().outbound[localId];
    // No local writer → stay on the old synchronous path (the request is
    // already in flight by the time `sendPrompt` returns).
    if (entry && localWrite()) await enqueuePromptLocal(entry);
    const settle = (): void => {
      clearOutboundTimer(localId);
      set({ sending: { ...get().sending, [sessionId]: false } });
    };
    // A break must not claim a new turn locally: on the 202 exit the old turn is
    // still running and the daemon starts the queued message after it retires.
    // So only ordinary sends optimistically flip the status to `running`.
    if (previous && delivery !== 'break') {
      set({ sessions: { ...get().sessions, [sessionId]: { ...previous, status: 'running' } } });
    }
    // A queued / failed / break send that started nothing restores the status so
    // the composer does not show a phantom 「停止」 (break 202 keeps the old one).
    const restoreStatus = (): void => {
      const current = get().sessions[sessionId];
      if (current && previousStatus && previousStatus !== 'running') {
        set({
          sessions: { ...get().sessions, [sessionId]: { ...current, status: previousStatus } },
        });
      }
    };
    try {
      const result = await deliverPrompt(
        transport,
        sessionId,
        promptBody(text, attachments, priority, delivery, clientRequestId),
      );
      if (result.queued) {
        // 202: the prompt is in the FIFO — not a message yet, so the local row
        // hands over to the QueueBar (one row, one owner) and 「发送」 is released.
        settle();
        restoreStatus();
        removeLocalOutbound(localId);
        // The intent moved to the FIFO: no message row, no outbox row.
        settlePromptLocal(entry);
        if (delivery === 'auto') {
          // 服务端按 `prompt.delivery.policy` 选了排队：说出来，否则用户按 Enter
          // 以为插话了，消息却没有上屏（「发了没反应」）。
          get().notify(
            t('queue.autoQueued', { position: result.position ?? 1 }),
            'info',
          );
        }
        const item: QueueItem = {
          queue_id: result.queue_id ?? `${sessionId}:${Date.now().toString(36)}`,
          position: result.position ?? 1,
          text,
          created_at: new Date().toISOString(),
        };
        set((state) => ({
          queues: {
            ...state.queues,
            // Insert at the reported position: `priority` (position 1) lands at
            // the head instead of being appended behind the current head.
            [sessionId]: insertQueueItem(state.queues[sessionId] ?? [], item),
          },
        }));
        return 'queued';
      }
      if (result.aborted) {
        // break (§6.5): the message is persisted on both exits; 202 waits at the
        // queue head (position 1). Never fabricate a `turn.started`.
        settle();
        restoreStatus();
        if (result.message_id) {
          insertOptimisticUser(sessionId, result.message_id, text, undefined, localId);
          ackPromptLocal(entry, result.message_id);
          set((state) => ({
            breakLines: {
              ...(state.breakLines ?? {}),
              [result.message_id as string]: {
                queuedNext: result.queued_next === true,
                position: result.position ?? 1,
                keptPartial: result.kept_partial !== false,
              },
            },
          }));
        } else {
          // No id means the row cannot be reconciled with the mirror: drop the
          // local echo rather than leaving a duplicate when the frame lands.
          removeLocalOutbound(localId);
          settlePromptLocal(entry);
        }
        return 'sent';
      }
      if (result.delivered === 'steer' && result.message_id) {
        // §4.3: the service accepted it; the chip starts at `pending`. The
        // 90 s timeout is the service's, never inferred here.
        settle();
        insertOptimisticUser(
          sessionId,
          result.message_id,
          text,
          {
            ...(result.turn_id ? { steer_of: result.turn_id } : {}),
            steer_state: 'pending',
          },
          localId,
        );
        ackPromptLocal(entry, result.message_id);
        // 「点了没反应」: the chip alone is easy to miss, so say out loud that
        // the steer is accepted and takes effect at the next step. A later
        // `turn.steer_dropped{outcome:"queued"}` (no tool boundary in this turn)
        // is announced separately by `handleEvent`.
        get().notify(t('steer.accepted'), 'info');
        return 'sent';
      }
      settle();
      // `delivered:"turn"` (idle-race degradation) or a legacy 200: a normal
      // turn; its `message.created` frames render it — but do not *wait* for
      // them. The response already names the user message, and an agent that
      // does not report `delivered` (opencode's HTTP adapter) otherwise needed
      // the turn's mirror before the row appeared: 用户反馈「插队投递消息不上屏」.
      if (result.message_id)
        insertOptimisticUser(sessionId, result.message_id, text, undefined, localId);
      else removeLocalOutbound(localId);
      if (result.message_id) ackPromptLocal(entry, result.message_id);
      else settlePromptLocal(entry);
      //
      // 2026-12-08：请求态在这里结束，但回合态才刚开始 —— `sending` 马上变 false，
      // 而 `turn.started` 还要晚到几百毫秒（agent 会话更久）。这一段由
      // `pendingTurn` 兜着，停止按钮才不会被「闪没」。
      // 只有**预期开启回合**的提交才置它：202 排队 / break 已在上面提前 return，
      // 显式 `delivery:"queue"` / `delivered:"steer"`（忙时插话）也都不置
      // （见 `opensTurn`）—— 排队不该出现停止按钮。
      if (
        opensTurn({
          queued: delivery === 'queue',
          broke: delivery === 'break',
          steered: result.delivered === 'steer',
        })
      ) {
        armPendingTurn(sessionId);
      }
      return 'sent';
    } catch (error) {
      settle();
      restoreStatus();
      // 请求失败了，不会有回合来接 `pendingTurn`：立刻撤掉，按钮回到「发送」。
      releasePendingTurn(sessionId);
      // T1228: a `message.created` frame that already folded this echo into its
      // server row means the service *did* take it. The failed response is
      // stale — do not paint a failure toast over a message that is on screen.
      const folded = Object.values(get().outbound).find((item) => item.foldedFrom === localId);
      if (folded) {
        ackPromptLocal(entry, folded.id);
        return 'sent';
      }
      const busy = busyOf(error);
      if (busy) {
        // Readable banner + abort action; never `发送失败：<session>（HTTP 409）`.
        // The attachments ride along so the retry resends the same turn.
        removeLocalOutbound(localId);
        rejectPromptLocal(entry, error);
        set({ busyNotice: { sessionId, text, seconds: busy.seconds, attachments } });
        return 'busy';
      }
      const image = imageOf(error);
      if (image) {
        // A text-only model refused the attached image: say so (and which
        // model), never the raw provider 400 body. The text goes back to the
        // composer so the user can drop the image and resend.
        rejectLocalOutbound(localId, text, sessionId);
        rejectPromptLocal(entry, error);
        set({ imageNotice: { ...image, sessionId } });
        return 'failed';
      }
      // T1217: contract §43 guest refusal — name the capability the host has
      // to enable instead of `403 Forbidden（HTTP 403）` or the raw message.
      const denied = permissionDeniedFromError(error);
      if (denied) {
        rejectLocalOutbound(localId, text, sessionId);
        rejectPromptLocal(entry, error);
        get().notify(`${denied.title} · ${denied.body}`, 'error');
        return 'failed';
      }
      // Transport errors are `NiniApiError` on every real adapter; reading the
      // status structurally keeps a shape-only error (relay RPC) classified too.
      const raw =
        error instanceof NiniApiError
          ? error.status
          : (error as { status?: unknown } | null)?.status;
      const status = typeof raw === 'number' ? raw : undefined;
      if (isQueueFull(status, errorCodeOf(error))) {
        // §28.1: the FIFO holds 10. Keep the draft — this is not a send failure.
        removeLocalOutbound(localId);
        rejectPromptLocal(entry, error);
        get().notify(t('queue.full', { n: QUEUE_MAX }), 'error');
        return 'queue-full';
      }
      if (status !== undefined && status >= 400 && status < 500) {
        // 服务端明确拒绝（4xx / 会话不存在）：**这条服务端没有**，撤回本地行并把
        // 正文还给输入框 —— 绝不留一条服务端不存在的消息冒充已发送。
        // T730：`session_missing`（409）/ 404 要说人话（「这个会话已经不在了 /
        // 本机只剩副本」），其余 4xx 保持原来的失败文案。
        const gone = sessionGoneCopy(error);
        const failure = failureToast({ ok: false, message: errorMessage(error) }, '');
        rejectLocalOutbound(localId, text, sessionId);
        rejectPromptLocal(entry, error);
        get().notify(gone ? gone.line : (failure?.text ?? t('chat.send.rejected')), 'error');
        return 'failed';
      }
      // 网络中断 / 超时（无状态码或 5xx）：行留在会话里转 `failed`，可重试。
      markOutbound(localId, 'failed', { stale: false, error: errorMessage(error) });
      // 片 2 的「失败回滚」= 本地库里的临时行消失；会话里的 `failed` 行仍可按
      // 原 `client_request_id` 重试（重试会重新落一行，服务端按 key 去重）。
      rejectPromptLocal(entry, error);
      const failure = failureToast({ ok: false, message: errorMessage(error) }, '发送失败：');
      if (failure) get().notify(failure.text, failure.kind);
      return 'failed';
    }
  };

  /**
   * Reconnect catch-up (slice 2): resend pending intents in enqueue order.
   *
   * The store owns the wire, the layer owns the journal: prompts go back
   * through the *same* `sendTo` (same `client_request_id`, so the service
   * returns the original `message_id` instead of a second message), while
   * rename / pin / delete replay their idempotent verb directly. A transient
   * failure leaves the intent pending for the next reconnect; a 4xx refusal
   * rolls the optimistic row back.
   */
  let localReplaying = false;
  const localReplayRetryable = (error: unknown): boolean => {
    const raw =
      error instanceof NiniApiError ? error.status : (error as { status?: unknown } | null)?.status;
    const status = typeof raw === 'number' ? raw : undefined;
    return status === undefined || status >= 500;
  };

  const replayLocalPending = async (transport: NiniClient): Promise<void> => {
    const writer = localWrite();
    if (!writer || localReplaying) return;
    localReplaying = true;
    try {
      const pending = await writer.pendingWrites();
      if (pending.length === 0) return;
      await writer.replayPending(async (command) => {
        if (get().transport !== transport) return 'retry';
        const id = command.session_id ?? '';
        if (command.kind === 'prompt') {
          if (!id) return 'retry';
          const payload = command.payload;
          const text = typeof payload.text === 'string' ? payload.text : '';
          const attachments = Array.isArray(payload.attachments)
            ? (payload.attachments as PromptAttachment[])
            : undefined;
          if (!text && (!attachments || attachments.length === 0)) return 'retry';
          await sendTo(id, text, transport, attachments, false, undefined, {
            clientRequestId: command.client_request_id,
            localId: command.local_id,
          });
          return 'handled';
        }
        if (!id) return 'retry';
        try {
          if (command.kind === 'rename') {
            const title = typeof command.payload.title === 'string' ? command.payload.title : '';
            if (!title) return 'retry';
            const raw = await renameSessionOnServer(transport, id, title);
            const session = raw ? parseSession(raw, id) : null;
            return {
              server_id: id,
              ...(session
                ? {
                    rows: [
                      {
                        store: 'sessions',
                        doc: { ...session } as unknown as Record<string, unknown>,
                      },
                    ],
                  }
                : {}),
            };
          }
          if (command.kind === 'pin') {
            const pinned = command.payload.pinned !== false;
            const raw = await transport.transport.request<unknown>(
              pinned ? 'POST' : 'DELETE',
              `/api/sessions/${encodeURIComponent(id)}/pin`,
              pinned ? {} : undefined,
            );
            const session = parseSession(rec(raw).session, id);
            return {
              server_id: id,
              ...(session
                ? {
                    rows: [
                      {
                        store: 'sessions',
                        doc: { ...session } as unknown as Record<string, unknown>,
                      },
                    ],
                  }
                : {}),
            };
          }
          // delete: a 404 means it is already gone, which is success here.
          try {
            await transport.deleteSession(id);
          } catch (error) {
            if (!isSessionGoneError(error)) throw error;
          }
          return { server_id: id };
        } catch (error) {
          if (localReplayRetryable(error)) return 'retry';
          throw error;
        }
      });
    } catch (error) {
      warnLocalWriteOnce(writer, error);
    } finally {
      localReplaying = false;
    }
  };

  /**
   * Refresh only the open conversation's newest page (foreground resume). It
   * merges — it never drops history already loaded by scrolling up.
   */
  const refreshActiveTail = async (): Promise<void> => {
    const state = get();
    const transport = state.transport;
    const id = state.activeSessionId;
    if (!transport || !id || !state.historyLoaded[id]) return;
    try {
      const page = await requests.run((signal) =>
        fetchSnapshotPage(transport, id, INITIAL_PAGE, { signal, cache: false }),
      );
      const snapshot = page.snapshot;
      if (!snapshot || get().transport !== transport) return;
      set((current) => {
        const local = current.sessions[snapshot.session.id];
        // `status` always comes from this fresh snapshot: it is the server's
        // truth, while the local row may have missed the `turn.started` frame
        // (stream gap / daemon restart) and would otherwise sit on 空闲 forever.
        // The other columns keep the newer local copy (optimistic rename/pin).
        // T1381: unless the snapshot raced events we already applied
        // (`snapshot.last_seq < lastSeq`) and a later live event marked the
        // session running — `preserveRunningOnStaleSnapshot` keeps that.
        const picked =
          local && local.updated_at > snapshot.session.updated_at
            ? { ...local, status: snapshot.session.status }
            : snapshot.session;
        const row = preserveRunningOnStaleSnapshot(
          picked,
          local,
          snapshot.last_seq,
          current.lastSeq,
        );
        return {
          ...mergeHistory(current, id, snapshot.messages, snapshot.parts),
          sessions: { ...current.sessions, [snapshot.session.id]: row },
          history: { ...current.history, [id]: page.history },
        };
      });
    } catch (error) {
      if (!isAbortError(error)) get().notify(`刷新会话失败：${errorMessage(error)}`, 'error');
    }
  };

  const cancelFlush = (): void => {
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = null;
    pending = [];
  };

  /**
   * Fold every buffered event into one store write. Later events in the batch
   * see the patches of earlier ones (a `part.delta` that follows its
   * `part.updated` must append, not create), so the fold works on a draft.
   */
  const flushEvents = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];

    // Dedupe (seq monotonic + per-part accumulation) lives in `applyEvents`;
    // this layer only decides when to write.
    const before = dataStateOf(get());
    // T767: events decide list membership under the `(project, agent)` pair in
    // force **now** — the same `sessionInScope` rule the T758 pages prune with,
    // so 「事件塞进来的行」 and 「列表页里的行」 can never disagree.
    const { patch, resyncNeeded, resyncLatest } = applyEvents(before, batch, listScope(get()));
    // T626: the same fold is where the local echo meets server truth — `sent`
    // becomes `synced`, text drift is recorded as a mismatch, and a real file
    // part supersedes the optimistic attachment placeholder. One write, like the
    // patch itself.
    const after = patch ? { ...before, ...patch } : before;
    const reconcile = reconcileIncoming(after, incomingFrames(batch), Date.now());
    if (patch || reconcile) set({ ...patch, ...reconcile });
    // T696: an event-driven delete is not `deleteSession` — drop the store-owned
    // clock / error / pending highlight here too, so no timer fires on a gone id.
    for (const event of batch) {
      if (event.type !== 'session.deleted') continue;
      const data = rec(event.data);
      const goneId = str(data.session_id) ?? str(event.session) ?? '';
      if (!goneId) continue;
      resetFirstFrame(goneId);
      if (get().pendingSessionId === goneId) set({ pendingSessionId: undefined });
    }
    // §38: `favorites.changed` is a **delta** over a list the console also
    // writes itself (a favorite is client-authored, not a server state slice),
    // so it folds here rather than in `applyEvent` — one `set` for the batch.
    // The monotonic guard mirrors `applyEvents`: a replayed frame (`seq <=
    // lastSeq`) must not apply twice.
    let favorites = get().favorites;
    let favoritesChanged = false;
    let favoritesSeq = before.lastSeq;
    for (const event of batch) {
      if (event.type !== 'favorites.changed') continue;
      const seq = typeof event.seq === 'number' ? event.seq : 0;
      if (seq > 0 && seq <= favoritesSeq) continue;
      if (seq > 0) favoritesSeq = seq;
      const next = applyFavoritesFrame(favorites, event.data);
      if (next !== favorites) {
        favorites = next;
        favoritesChanged = true;
      }
    }
    if (favoritesChanged) {
      // One write for the whole batch, and the cache follows it.
      set({ favorites, favoritesRemote: true });
      const storage = favoritesStorage();
      if (storage) saveFavorites(storage, favorites);
    }
    // T822 ③：把服务端宣告的 latest 一路带到重建里，别让它落地就丢。
    if (resyncNeeded) void get().resync({ since: resyncLatest });
  };

  const scheduleFlush = (): void => {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushEvents();
    }, EVENT_FLUSH_MS);
  };

  /**
   * Pump the SDK's async event stream into the store. The AbortController is
   * the console's detach handle: relay closes the bridge, direct closes the WS.
   */
  const startEvents = (client: NiniClient, since: number, hooks: StreamHooks): StreamHandle => {
    const controller = new AbortController();
    const iterable = client.events(since, {
      signal: controller.signal,
      onStatus: (status, detail) => set({ status, statusDetail: detail }),
      ...hooks,
    });
    void (async () => {
      try {
        for await (const event of iterable) get().handleEvent(event);
      } catch (error) {
        // An abort is us detaching (hidden page, session switch), not a fault.
        if (isAbortError(error)) return;
        get().notify(`事件流中断：${errorMessage(error)}`, 'error');
      }
    })();
    return { close: () => controller.abort() };
  };

  /**
   * Local first paint (default-on read path): rows the database already has,
   * written **before** the network page is requested.
   *
   * Two rules make this a merge, not a reset:
   *
   *   - an empty local database is a **miss**, not 「没有会话」 — returning early
   *     keeps an already-loaded sidebar from flipping to empty on a reconnect;
   *   - a row already on screen wins when it is newer (`updated_at`), so a local
   *     copy can never roll back a rename/pin/`updated_at` the service already
   *     told us about. The network fold below then applies server truth over
   *     this, keeping local rows the page does not carry (`locals` → `older`).
   *
   * T758 adds the scope to both rules: the read is filtered to the current
   * `(project, agent)` **before** it is written (①), and an answer whose scope
   * moved while it was in flight is dropped (③) instead of being painted into
   * the new one. `sessionScope.ts` owns the rule; this function only applies it.
   */
  const fillSessionsFromLocal = async (): Promise<void> => {
    const provider = localRead();
    if (!provider) return;
    // T758 ③: the scope this read is for, captured **before** the await. The
    // database answers with the whole machine (there is no `where` on the read
    // seam), and the read is not abortable (`requests.abortAll()` cannot reach a
    // local call), so an answer that lands after the user moved the dropdown
    // would otherwise paint the old scope's rows into the new one.
    const scope = listScope(get());
    const scopeKey = scopeKeyOf(scope);
    try {
      const rows = await provider.readSessions();
      // T758 ③ — the scope is still the one this read was for, or nothing lands.
      if (listScopeKey(get()) !== scopeKey) return;
      // T758 ① — and the rows that do land are **this scope's** rows. Picking a
      // project / agent used to fill the list with everything the browser had
      // cached; the page then merged over it (`locals` → `older`), so the
      // foreign rows stayed until the next filter change. Filtering here is the
      // cheap half of "never mixed in": the rows never enter `sessions` at all.
      // T758 ④: `null` + `null` (no local layer reaching this point, no filter
      // picked) keeps the pre-T758 path byte for byte — same rows, same writes.
      const scoped = isAllSessionsScope(scope)
        ? rows
        : rows.filter((row) => sessionInScope(row, scope));
      const list = localSessionRowsToList(scoped);
      if (list.order.length === 0) return;
      // T680: the local rows are the *evidence* for the pin block — `parseSession`
      // folds a missing `pinned_at` to `null`, so a database row that never had
      // the key would otherwise read as "definitely not pinned" and strip a real
      // pin. Kept here as the 「unknown」 set: keep membership, never add/drop.
      const unknownPinnedIds = new Set<string>();
      for (const row of scoped) {
        if (!row || typeof row !== 'object') continue;
        const raw = row as { id?: unknown; pinned_at?: unknown };
        if (typeof raw.id !== 'string') continue;
        if (!('pinned_at' in raw) || raw.pinned_at === undefined) unknownPinnedIds.add(raw.id);
      }
      set((state) => {
        const sessions = { ...state.sessions };
        for (const row of list.sessions) {
          const existing = sessions[row.id];
          if (existing && existing.updated_at >= row.updated_at) continue;
          sessions[row.id] = row;
        }
        // T680: never let memory win outright. The block and each row's
        // `pinned_at` are two copies of one fact, and the row is the truth —
        // otherwise a row unpinned elsewhere (local row + wire say `null`, a
        // block we already held keeps the id) renders under 置顶 while its row
        // menu offers 「置顶」, and a click posts the same pin twice.
        const pinnedIds = reconcilePinList(state.pinnedIds, sessions, unknownPinnedIds);
        const pinnedSet = new Set(pinnedIds);
        const ids = new Set([...state.sessionOrder, ...list.order]);
        const rest = [...ids]
          .filter((id) => sessions[id] && !pinnedSet.has(id))
          .sort((a, b) => {
            const left = sessions[a]?.updated_at ?? '';
            const right = sessions[b]?.updated_at ?? '';
            if (left !== right) return left < right ? 1 : -1;
            return a < b ? -1 : a > b ? 1 : 0;
          });
        const order = [...pinnedIds.filter((id) => sessions[id]), ...rest];
        const active = state.activeSessionId;
        return {
          sessions,
          pinnedIds,
          sessionOrder: order,
          activeSessionId: active && sessions[active] ? active : order[0],
          // We have rows on screen: the skeleton/「还没有会话」 state is settled,
          // and a failed list request must not erase what the user can read.
          sessionsHydrated: true,
        };
      });
      // T656: the rows the database just produced are now the last known list —
      // persist them so the next cold frame paints without a skeleton.
      persistSessionSnapshot(get());
    } catch (error) {
      warnLocalOnce(provider, error);
    }
  };

  /**
   * P1 offline read-only entry: after a failed bootstrap, show what the local
   * layer already holds instead of the connect form.
   *
   * Bounded wait for an in-flight early local boot (`T_LOCAL_GUARD_MS`), then
   * read the session rows through the same `localSessionRowsToList` /
   * `sessionInScope` rules as the live local fill (no capabilities on a cold
   * start ⇒ the scope is `all`, i.e. every row). At least one row is required —
   * a first visit / empty cache keeps the old error → ConnectPage path. The
   * first row is opened and its body read through `readLocalWithGuard`; all
   * list/body fields land in **one** `set` so the console never paints
   * 「switched but empty」. Local reads only: no network request is made here.
   */
  const enterOfflineMode = async (config: ConnectionConfig): Promise<boolean> => {
    const provider = await awaitLocalProviderForBoot(T_LOCAL_GUARD_MS);
    if (!provider) return false;
    if (get().transport) return false;
    let rows: ReadonlyArray<Record<string, unknown>>;
    try {
      rows = await provider.readSessions();
    } catch (error) {
      warnLocalOnce(provider, error);
      return false;
    }
    if (get().transport) return false;
    const scope = listScope(get());
    const scoped = isAllSessionsScope(scope)
      ? rows
      : rows.filter((row) => sessionInScope(row, scope));
    const list = localSessionRowsToList(scoped);
    if (list.order.length === 0) return false;
    const sessions: Record<string, Session> = {};
    for (const row of list.sessions) sessions[row.id] = row;
    const active = list.order[0];
    const looked = await readLocalWithGuard(active);
    if (get().transport) return false;
    const hit = !looked.timedOut && looked.hit ? looked.hit : null;
    set((state) => ({
      offline: true,
      status: 'error',
      mode: 'live',
      connectionMode: config.mode,
      scope: connectionScope(config),
      booted: true,
      sessions,
      pinnedIds: list.pinnedIds,
      sessionOrder: list.order,
      activeSessionId: active,
      sessionsHydrated: true,
      sessionHasMore: false,
      sessionCursor: null,
      loadingMoreSessions: false,
      sessionLoadError: null,
      // Default: an offline session body stays unloaded (ChatView paints its
      // offline placeholder). A local hit lands in the same write as the list.
      ...(hit ? localHistoryState(state, active, hit) : {}),
    }));
    if (hit) touchLocalSession(hit.provider, active);
    void get().refreshLocalSync();
    return true;
  };

  /** Snapshot-first hydration (contract v1.1 §11.2); older services fall back to messages. */
  const hydrate = async (id: string, signal?: AbortSignal): Promise<Partial<WebStore>> => {
    const transport = get().transport;
    if (!transport) return {};
    try {
      const page = await fetchSnapshotPage(transport, id, INITIAL_PAGE, { signal });
      if (!page.snapshot)
        throw new NiniApiError(500, 'bad_payload', 'service 返回了无法解析的快照');
      // T730 / T725: the read's own honesty rides onto the row. `truncated: true`
      // means older messages exist that the service could not hand out, so the
      // back-filled body is not the whole session — the `replicas` row says so.
      // A later full read clears it (the body it stored now reaches the start).
      const row = {
        ...preserveCompaction(page.snapshot.session, get().sessions[page.snapshot.session.id]),
      };
      if (page.snapshot.truncated === true) row.truncated = true;
      else delete row.truncated;
      // T1381: do not drop a live local `running` because this snapshot raced
      // the events already applied (a fresh snapshot still wins).
      const merged = preserveRunningOnStaleSnapshot(
        row,
        get().sessions[page.snapshot.session.id],
        page.snapshot.last_seq,
        get().lastSeq,
      );
      return {
        ...mergeHistory(get(), id, page.snapshot.messages, page.snapshot.parts),
        sessions: {
          ...get().sessions,
          // A snapshot row has no `compaction` (the list/detail do); keep the
          // one the row already carries so `/compact`'s divider survives.
          [page.snapshot.session.id]: merged,
        },
        historyLoaded: { ...get().historyLoaded, [id]: true },
        history: { ...get().history, [id]: page.history },
      };
    } catch (error) {
      if (isAbortError(error)) throw error;
      const page = parseMessagePage({
        messages: await transport.listMessages(id, 200, { signal }),
      });
      return {
        ...mergeHistory(get(), id, page.messages, page.parts),
        historyLoaded: { ...get().historyLoaded, [id]: true },
        history: {
          ...get().history,
          [id]: { hasMore: page.has_more, oldestSeq: page.oldest_seq, loading: false },
        },
      };
    }
  };

  const bootstrap = async (
    transport: NiniClient,
    mode: Mode,
    connectionMode: ConnectionMode | null,
    hooks: StreamHooks,
    /** `direct:<baseUrl>` / `relay:<relayUrl>` / `mock`: who we are talking to. */
    scope: string,
  ): Promise<void> => {
    get().stream?.close();
    get().transport?.close();
    requests.abortAll();
    cancelFlush();
    // A new connection is a new service: the 501 answer from the previous one
    // must not suppress `project` here.
    createProjectUnsupported = false;
    // A new service means a new FIFO: a coalescing stamp from the last one must
    // not swallow the first reconnect/foreground reconcile of this one.
    queueReconciledAt.clear();
    // A new service also means new git answers: a probe remembered for the
    // previous daemon (or the null an old one left behind) must not survive.
    // The generation in the key is what keeps an in-flight probe of the old
    // connection from being read by the new one.
    gitProbeGeneration += 1;
    gitProbeScope = `${scope}#${gitProbeGeneration}`;
    gitProbeCache.clear();
    gitProbePending.clear();
    // T696: a new connection invalidates every pending open — drop the deadline
    // timers and the per-session clocks instead of letting them fire on stale ids.
    for (const id of [...firstFrameTimers.keys()]) clearFirstFrameTimer(id);
    streamHooks = hooks;
    // Retrying from offline read-only mode: keep the local list/body mounted
    // until the attempt settles, so an unreachable host never flashes an empty
    // console (nor the connect form) before the retry fails back to offline.
    const offlineRetry = get().offline;
    set({
      transport,
      mode,
      connectionMode,
      uploadBaseUrl: null,
      uploadToken: null,
      stream: null,
      status: 'connecting',
      storeBusy: null,
      booted: false,
      questionExpand: null,
      // A connect always reflects the real page state: a console restored into a
      // hidden tab must not open a socket it would immediately suspend.
      visible: typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
      statusDetail:
        connectionMode === 'relay'
          ? '连接 relay 并校验 /api/info'
          : '连接 service 并校验 /api/info',
      error: undefined,
      errorCode: undefined,
      server: undefined,
      relayMachine: undefined,
      lastSeq: 0,
      providers: null,
      providersDefault: null,
      providersError: undefined,
      providerPresets: null,
      providerPresetsError: undefined,
      agents: null,
      agentsError: undefined,
      agentSelection: null,
      agentFilter: readAgentFilter(),
      agentPresets: null,
      agentPresetsError: undefined,
      sessionHasMore: false,
      sessionCursor: null,
      loadingMoreSessions: false,
      sessionLoadError: null,
      sessionsHydrated: offlineRetry ? get().sessionsHydrated : false,
      // T696: a new connection starts with no pending highlight / deadline.
      pendingSessionId: undefined,
      firstFrame: {},
      historyError: {},
      // T656: the key of the sidebar snapshot (see lib/sessionSnapshot.ts).
      scope,
      projects: null,
      projectsError: undefined,
      workspaceRoots: null,
      // A reload lands on the same scope: the pick is a local preference that
      // survives reconnects (still gated by `projects.list` before it is sent).
      selectedProject: readSelectedProject(),
      draftRefill: null,
      // The git ball belongs to the previous service until the new one answers
      // a probe: showing it here would be a ball for another machine's repo.
      gitProbe: null,
      gitStatus: null,
      gitPanelOpen: false,
      gitDiff: null,
      ...gitHistoryCleared(),
      ...(offlineRetry ? {} : emptyData),
      offline: offlineRetry,
    });
    // T656 — **memory-first list.** Paint the rows the user last saw for this
    // scope before the first request goes out. This is the window that used to
    // skeleton: `/api/info` is in flight, the local database is not open yet
    // (its name needs `server_id`), and the network page has not landed. With a
    // snapshot the first frame is the real list — zero skeleton, zero extra
    // request; the first page then merges over it below (`applyPinPage`).
    // T822 ④ — the key is connection × the (project, agent) pair; an old bare
    // key is never read (no migration: an empty first frame is better than a
    // first frame of another filter's rows).
    const snapshotKey = sessionSnapshotKeyOf(get());
    const snapshot =
      !snapshotKey || snapshotPaintedScopes.has(snapshotKey)
        ? null
        : loadSessionSnapshot(snapshotKey);
    if (snapshot) {
      snapshotPaintedScopes.add(snapshotKey as string);
      const rows: Record<string, Session> = {};
      for (const row of snapshot.sessions) rows[row.id] = row;
      // T680: a snapshot written by a build that had drifted (a block entry
      // whose row said `null`) must not paint the same drift again — the row is
      // the truth here too, and the block is rebuilt as the head of the order so
      // `sessionOrder` and `pinnedIds` cannot disagree either.
      const pinnedIds = reconcilePinList(snapshot.pinnedIds, rows);
      const block = new Set(pinnedIds);
      const order = [...pinnedIds, ...snapshot.order.filter((id) => rows[id] && !block.has(id))];
      set({
        sessions: rows,
        sessionOrder: order,
        pinnedIds,
        sessionsHydrated: true,
        // Deliberately **not** choosing the open session here: the snapshot is
        // for the list's first frame, and which conversation opens is the first
        // page's answer (bootstrap sets it once the page lands). Picking order[0]
        // here would silently switch the conversation on every reconnect.
      });
    } else {
      // P1.5 — strict local-first list: wait (bounded) for an in-flight early
      // local boot before the first network request. A first visit with no
      // pending boot returns `null` immediately (no delay); a same-tab
      // reconnect gets the already-open provider at once. The local rows then
      // land before `/api/info` + the first page, and the response merges over
      // them. With neither, the skeleton below is still the honest state.
      const localProvider = await awaitLocalProviderForBoot(T_LOCAL_GUARD_MS);
      if (localProvider) await fillSessionsFromLocal();
    }
    try {
      // `/api/info` is the reachability *and* auth probe: a separate `/health`
      // would be a second request saying the same thing (and relay maps health
      // to info anyway). One info, one session page, one snapshot, one WS.
      const info = await requests.run(() => transport.info());
      if (get().transport !== transport) return;
      // P1 cold start: persist the confirmed `server_id` for this connection
      // scope (only `scope → server_id` — never a token), and reconcile a layer
      // that was opened early from the cached id. `syncIdentity` is a no-op in
      // milliseconds when the ids match (or nothing was started early), and
      // stops/reopens the layer when the host changed.
      const bootControl = localBootControl();
      if (scope && scope !== 'mock') rememberServerId(scope, info.server_id);
      let identitySwitched = false;
      if (bootControl && typeof info.server_id === 'string' && info.server_id.trim()) {
        try {
          // P2: a mismatch (cached server_id ≠ /api/info) closes the cached
          // layer and reopens it for the real server; the old local cache is
          // kept, and the report lets the user know once below.
          const synced = await bootControl.syncIdentity(info.server_id);
          identitySwitched = Boolean(synced && synced.switched === true);
        } catch {
          /* local-layer reconciliation must never fail the connection */
        }
        if (get().transport !== transport) return;
      }
      if (identitySwitched) get().notify(t('local.serverSwitch'), 'info');
      const listVersion = get().pinVersion;
      // ADR-0006: the catalogue decides the *default* session filter (the
      // built-in engine), so a multi-agent daemon reads it before the first
      // page — that page then already carries `?agent=<core>` instead of being
      // fetched unfiltered and immediately replaced.
      //
      // T840: a **single-profile** daemon owns an external agent too, and it can
      // never advertise `agents.multi` (that bit comes from `/api/info.agents`,
      // which only a router publishes). `/api/info.runtime === "adapter"` is the
      // daemon's own word that such an agent exists, so that daemon reads the
      // catalogue as well — once, cached, in the same batch as the first page.
      // A built-in-only daemon (`nini_core` / `stub`) still sends nothing, and
      // the history-only daemon keeps its own reason to ask (`agents.history`).
      // T1300 / T1302: a caller without agents.select never sends `?agent=`;
      // drop the in-memory preference (the stored one is kept for a later grant).
      if (!canUseAgentFilter(info.effective)) set({ agentFilter: null });
      if (isMultiAgent(info.capabilities)) {
        await get().loadAgents({ capabilities: info.capabilities, effective: info.effective });
        if (get().transport !== transport) return;
      } else if (needsAgentCatalogue(info) || hasAgentHistoryCapability(info.capabilities)) {
        // Not awaited: on this path no `?agent=` depends on the answer (see
        // `loadAgents`), so the first page must not wait for it.
        void get().loadAgents({ capabilities: info.capabilities, effective: info.effective });
      }
      // The capabilities just read decide the scope for this very first page
      // (`server` is only committed below), so an older daemon asks exactly the
      // URL it asked before: `/api/sessions?limit=30`.
      const sessions = await requests.run(() =>
        listScoped({ limit: SESSION_PAGE }, info.capabilities, undefined, info.effective),
      );
      if (get().transport !== transport) return;
      const { sessionOrder } = indexSessions(sessions);
      // Cold start has no local pin intent to protect (`pinVersion` is 0), but
      // the same fold keeps the rules in one place: an older service omitting
      // `pinned` leaves the (empty) block alone instead of inventing one.
      const { sessions: index, pinnedIds } = foldPinPage(
        { sessions: {}, pinnedIds: [] },
        sessions,
        listVersion,
        get().pinVersion,
      );
      const activeSessionId = sessionOrder[0];
      const paging = sessionPageState(sessions);
      // T758 ② — the scope this first page was read for (the capabilities are
      // the ones the page was requested with; `server` is committed inside the
      // set below).
      const firstScope = listScope(get(), info.capabilities, info.effective);
      set((current) => {
        // T656: the first page is a **merge** over the snapshot painted above,
        // not a reset. It keeps rows the page does not carry (a pinned-off-page
        // row, a locally known older one) as `older`, exactly like
        // `refreshSessions`, so a snapshot can never flash away a row the user
        // is reading when the network page comes back narrower.
        const merged = { ...current.sessions, ...index };
        const pageIds = new Set(sessionOrder);
        const older = current.sessionOrder
          .filter((id) => !pageIds.has(id) && merged[id])
          .sort((a, b) => {
            const left = merged[a]?.updated_at ?? '';
            const right = merged[b]?.updated_at ?? '';
            if (left !== right) return left < right ? 1 : -1;
            return a < b ? -1 : a > b ? 1 : 0;
          });
        const order = [...sessionOrder, ...older];
        const active = current.activeSessionId;
        // T758 ②: the cold start is the likeliest place to see a mixed list —
        // the snapshot painted above is keyed by the *transport*, not by the
        // filter, so what it holds is whatever the user last saw under some
        // other project / agent. The first page settles the scope: rows outside
        // it go now (same rule as `refreshSessions`).
        const kept = pruneListToScope(
          { sessions: merged, sessionOrder: order, pinnedIds },
          firstScope,
          { retainRow: active ?? null },
        );
        return {
          server: info,
          sessions: kept.sessions,
          sessionOrder: kept.sessionOrder,
          pinnedIds: kept.pinnedIds,
          activeSessionId: active && kept.sessions[active] ? active : activeSessionId,
          sessionHasMore: paging.hasMore,
          sessionCursor: paging.cursor,
          // The first page of this scope has landed — 0 rows here now really
          // means 「还没有会话」, so the sidebar may draw its empty state.
          sessionsHydrated: true,
        };
      });
      // T656: this page is now the last known list for the scope.
      persistSessionSnapshot(get());
      // Contract §28: restore the FIFO for the session that is now open. Only a
      // non-zero `queue_len` is worth the read (silent on an older service).
      if (activeSessionId && queueLenOf(index[activeSessionId]) > 0) {
        void get().loadQueue(activeSessionId);
      }
      // §5.1: same for the background row of the session a cold start opened.
      if (activeSessionId) void get().loadJobs(activeSessionId);
      // ADR-0006 + T840: the catalogue was read above when this daemon can have
      // one (a router, a single-profile adapter, or a history-only daemon).
      // 「添加 Agent」: the bit gates the *attempt*; a 404 from the probe keeps
      // the entry hidden (`agentPresets` stays `null`), so an old daemon that
      // advertises nothing never gets a dead button.
      if (canManageAgents(info.capabilities)) void get().loadAgentPresets();
      // Projects: only a daemon that advertises `projects.list` has the list;
      // without it the sidebar stays exactly as it was (`projects: null`).
      if (hasProjectsCapability(info.capabilities)) void get().loadProjects();
      // §38: a daemon with the `favorites` bit owns the list — read it once
      // (which also moves the old local rows up, see `loadFavorites`). Without
      // the bit nothing is sent: the `localStorage` list stays the truth, and a
      // remembered bit from an earlier session is forgotten (daemon downgrade).
      if (favoritesBackend(info.capabilities) === 'server') {
        void get().loadFavorites();
      } else if (get().favoritesRemote) {
        const storage = favoritesStorage();
        if (storage) writeFavoritesRemote(storage, false);
        set({ favoritesRemote: false });
      }

      // Cold start: local-first when the database is ready (P1), else the
      // network snapshot first, then attach the event stream at `last_seq`.
      let since = 0;
      if (activeSessionId) {
        // P1: with a cached `server_id` the local layer may still be opening
        // (dynamic import / wasm boot) while `/api/info` + the first list page
        // land. Wait for it only when it is actually in flight, bounded by the
        // same guard a local probe gets; a miss/timeout keeps the network path.
        const localProvider = await awaitLocalProviderForBoot(T_LOCAL_GUARD_MS);
        let localHit: LocalHistory | null = null;
        if (localProvider) {
          const looked = await readLocalWithGuard(activeSessionId);
          if (get().transport !== transport) return;
          if (!looked.timedOut && looked.hit) localHit = looked.hit;
          else if (looked.timedOut) {
            console.debug('firstFrame.localSlow', {
              id: activeSessionId,
              ms: looked.elapsed,
              timedOut: true,
            });
          }
        }
        if (localHit) {
          // Local hit: paint the newest page now and never wait for `/snapshot`.
          // The stream resumes at the local layer's durable cursor
          // (`persisted_seq`), so every event after that position is replayed
          // by the service (no gap, no duplicates) — if the backlog exceeds the
          // replay window the service answers `resync.required` and the normal
          // snapshot rebuild takes over.
          const cursor = localHit.provider.status?.persisted_seq;
          since =
            typeof cursor === 'number' && Number.isFinite(cursor) && cursor > 0
              ? Math.trunc(cursor)
              : 0;
          set((state) => ({
            ...localHistoryState(state, activeSessionId, localHit as LocalHistory),
            lastSeq: Math.max(state.lastSeq, since),
          }));
          touchLocalSession(localHit.provider, activeSessionId);
          void get().refreshLocalSync();
        } else {
          const page = await requests.run((signal) =>
            fetchSnapshotPage(transport, activeSessionId, INITIAL_PAGE, { signal }),
          );
          if (get().transport !== transport) return;
          if (page.snapshot) {
            const snapshot = page.snapshot;
            since = snapshot.last_seq;
            // P1: an early layer opened with `anchorSeq: 0` may sit behind the
            // snapshot's `last_seq`. Move its cursor forward before the stream
            // attaches so the first live frame is not a gap it cannot close.
            if (bootControl) {
              try {
                await bootControl.alignCursor(snapshot.last_seq);
              } catch {
                /* alignment is best-effort; the network read path still works */
              }
              if (get().transport !== transport) return;
            }
            set((state) => ({
              ...mergeHistory(state, activeSessionId, snapshot.messages, snapshot.parts),
              // A snapshot row has no `compaction` (the list/detail do): keep the
              // one the first session page already carried, or the `/compact`
              // divider would vanish the moment the console connects.
              sessions: {
                ...state.sessions,
                [snapshot.session.id]: preserveRunningOnStaleSnapshot(
                  preserveCompaction(snapshot.session, state.sessions[snapshot.session.id]),
                  state.sessions[snapshot.session.id],
                  snapshot.last_seq,
                  state.lastSeq,
                ),
              },
              lastSeq: snapshot.last_seq,
              historyLoaded: { ...state.historyLoaded, [activeSessionId]: true },
              history: { ...state.history, [activeSessionId]: page.history },
            }));
            // Seed the local database with the cold-start snapshot: this is the
            // request every connect already makes, so the local copy is complete
            // without adding traffic. Local write only (no outbox / gateway).
            backfillLocal(get(), activeSessionId);
          } else {
            set(await requests.run((signal) => hydrate(activeSessionId, signal)));
            get().notify('service 未提供 snapshot，已回退到消息列表接口', 'info');
          }
        }
      }
      if (get().transport !== transport) return;
      set({
        stream: startEvents(transport, since, hooks),
        status: 'connected',
        statusDetail: undefined,
        booted: true,
        offline: false,
      });
      // Reconnected: replay whatever the outbox could not deliver while we were
      // offline, in enqueue order (same `client_request_id`, so no duplicates).
      void replayLocalPending(transport);
      // A probe asked for while there was no transport is owed now. Only the
      // conversation this daemon actually opened (or, in the new-session state,
      // the selected project directory) is worth asking — a deferred id from
      // the previous machine would just be a 404. The layout also re-asks on
      // every `transport` change; the probe itself is single-flight + cached,
      // so both paths cost one request at most.
      const deferred = gitProbeDeferred;
      if (deferred?.kind === 'session' && deferred.value === get().activeSessionId) {
        void get().probeGit(deferred.value);
      } else if (deferred?.kind === 'root') {
        // A new-session target is a directory, not an id to compare against the
        // opened conversation: replay the owed root probe (single-flight +
        // cached; the layout re-asks for the current directory when it knows one).
        void get().probeGit(null, deferred.value);
      }
    } catch (error) {
      if (isAbortError(error)) return;
      const message = errorMessage(error);
      const keepOffline = get().offline;
      transport.close();
      set({
        transport: null,
        stream: null,
        // Offline retry: keep the layout's mode/connectionMode (the fallback
        // below re-affirms them) so the banner/console never renders blank.
        mode: keepOffline ? get().mode : null,
        connectionMode: keepOffline ? get().connectionMode : null,
        status: 'error',
        error: message,
        errorCode: errorCodeOf(error),
        statusDetail: message,
      });
    }
  };

  /**
   * `POST /api/workspaces {path, name?}` — the one write both 「新建项目」 and the
   * session-move recovery send. Capability-gated (no request without the bit),
   * blank-path guarded, and never throws: a refusal is one readable line.
   *
   * Keeping it in one place is what makes "register a root" identical whether the
   * user opened the picker's 「＋ 新建项目…」 or moved a session into an
   * unregistered project (`runProjectMove`).
   */
  const postWorkspace = async (input: {
    path: string;
    name?: string;
  }): Promise<{
    ok: boolean;
    root?: { id: string; path: string; name: string };
    error?: string;
    field?: 'path' | null;
  }> => {
    const transport = get().transport;
    // No transport or no `workspaces` bit: the entry is not even rendered, so
    // this is a stale caller — one generic line, never a request.
    if (!transport || !hasWorkspacesCapability(get().server?.capabilities)) {
      return { ok: false, error: t('project.add.failed'), field: null };
    }
    const body = workspaceRequestBody(input);
    // Blank path: no request at all; the caller marks the input.
    if (!body) return { ok: false, error: t('project.add.required'), field: 'path' };
    try {
      const raw = await transport.transport.request<unknown>('POST', '/api/workspaces', body);
      if (get().transport !== transport) return { ok: false };
      return { ok: true, root: parseRegisteredRoot(raw) ?? undefined };
    } catch (error) {
      if (isAbortError(error)) return { ok: false };
      const failure = addProjectFailure(error);
      return { ok: false, error: failure.message, field: failure.field };
    }
  };

  return {
    ...emptyData,
    lastSeq: 0,
    transport: null,
    stream: null,
    mode: null,
    connectionMode: null,
    uploadBaseUrl: null,
    uploadToken: null,
    storeBusy: null,
    status: 'idle',
    switchTarget: null,
    booted: false,
    offline: false,
    questionExpand: null,
    visible: typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
    sessionHasMore: false,
    sessionCursor: null,
    loadingMoreSessions: false,
    sessionLoadError: null,
    sessionsHydrated: false,
    // T696: store-owned first-frame state (see §4.3 / §7.2).
    pendingSessionId: undefined,
    firstFrame: {},
    historyError: {},
    scope: null,
    localSync: null,
    localSearch: null,
    projects: null,
    projectsError: undefined,
    workspaceRoots: null,
    selectedProject: readSelectedProject(),
    draftRefill: null,
    providers: null,
    providersDefault: null,
    providerPresets: null,
    agents: null,
    agentSelection: null,
    // A reload lands on the same filter: the pick is a local preference that
    // survives reconnects (still gated on the catalogue before it is sent).
    agentFilter: readAgentFilter(),
    agentPresets: null,
    agentPresetsError: undefined,
    gitProbe: null,
    gitStatus: null,
    gitPanelOpen: false,
    gitLoading: false,
    gitError: null,
    gitDiff: null,
    gitBusy: false,
    gitLog: [],
    gitLogLoading: false,
    gitLogLoaded: false,
    gitLogError: null,
    gitCommit: null,
    gitCommitLoading: false,
    gitCommitError: null,
    gitWorktrees: null,
    gitWorktreesLoading: false,
    gitWorktreesError: null,
    favorites: typeof window === 'undefined' ? [] : loadFavorites(window.localStorage),
    favoritesOpen: false,
    // Seeded from storage: a reload that lands mid-`connecting` must not write
    // a favorite into the cache when the previous session proved the daemon owns
    // the list. `/api/info` clears it again if the bit is gone (downgrade).
    favoritesRemote: typeof window !== 'undefined' && readFavoritesRemote(window.localStorage),
    reveal: null,

    connectLive: async (config) => {
      // Re-entrancy guard: React StrictMode double-invokes effects, and a second
      // connect would open a second stream and duplicate every event.
      if (get().status === 'connecting') return;
      lastConnectConfig = config;
      // `server.hello` arrives after **every** handshake, including the first.
      // Only a later one is a reconnect — and that is the moment a restarted
      // daemon (empty in-memory FIFO) has to be reconciled with this tab's rows.
      let hellos = 0;
      const hooks: StreamHooks = {
        onHello: () => {
          hellos += 1;
          if (hellos > 1) {
            void reconcileOpenQueue();
            // A reconnect can land after events were dropped (daemon restart,
            // background pause, ring buffer gap). Re-read the open session and
            // the first page of the list so a missed `turn.started` cannot leave
            // the header on 空闲 while the daemon is still running a turn.
            void refreshActiveTail();
            void get().refreshSessions({ cache: false, silent: true });
            // §38: replay covers the gap, but a `resync.required` truncation
            // can drop `favorites.changed` frames — one read restores the list.
            void get().loadFavorites();
          }
        },
        onMachine: (machine) => set({ relayMachine: machine }),
        onFatal: (message) => {
          const state = get();
          if (state.status === 'connecting' || state.status === 'idle') {
            // Bootstrap's catch will surface it on the connect page.
            set({ error: message, statusDetail: message });
            return;
          }
          set({ status: 'error', statusDetail: message, error: message });
          get().notify(`中继断开：${message}`, 'error');
        },
      };
      // §22: the relay hands back a `client_token` on the first route. Persist it
      // next to the code so a reload reconnects without consuming the code.
      let issuedToken: string | undefined;
      const relayHooks: RelayHooks = {
        onClientToken: (token) => {
          issuedToken = token;
        },
        onInvalidToken: () => {
          clearClientToken();
          set({ error: t('error.invalidToken.body'), errorCode: 'invalid_token' });
        },
        // T1147 — the retry notice is shared state; the SDK policy is written
        // once (`@nini/sdk-ts/store-busy`), this is the thin console adapter.
        storeBusy: createStoreBusyHooks((storeBusy) => set({ storeBusy })),
      };
      await bootstrap(
        createClient(config, relayHooks),
        'live',
        config.mode,
        hooks,
        connectionScope(config),
      );
      // P1 offline read-only: a bootstrap failure (unreachable service/host)
      // falls back to the local layer when it has cached rows; otherwise the
      // existing error → ConnectPage path stands. No network request here.
      // T1413: only reachability failures may fall back — an auth refusal
      // (401/403, invalid token, permission gate) must keep the connect error
      // on screen instead of painting a 「离线模式」 banner over it.
      if (get().status === 'error' && !get().transport) {
        const failure = get();
        const eligible = offlineFallbackEligible({
          code: failure.errorCode,
          message: failure.error,
          statusDetail: failure.statusDetail,
        });
        if (eligible) {
          const entered = await enterOfflineMode(config);
          if (!entered && get().offline) {
            set({ offline: false, mode: null, connectionMode: null });
          }
        } else if (failure.offline) {
          // A retry from offline hit an auth refusal: leave offline so the
          // ConnectPage condition (`error && !transport && !offline`) holds.
          set({ offline: false, mode: null, connectionMode: null });
        }
      }
      if (get().status === 'connected') {
        // Uploads are direct-only (§ contract): relay has no HTTP route to the
        // service, so its images are base64-encoded inside the prompt instead.
        set({
          uploadBaseUrl: config.mode === 'direct' ? config.baseUrl : null,
          uploadToken: config.mode === 'direct' ? config.token : null,
        });
        saveConnection(
          config.mode === 'relay'
            ? { ...config, clientToken: issuedToken ?? config.clientToken }
            : config,
        );
      }
    },

    retryOffline: async () => {
      const config = lastConnectConfig;
      if (!config) return;
      if (get().status === 'connecting') return;
      await get().connectLive(config);
    },

    connectMock: async () => {
      if (get().status === 'connecting') return;
      // `?agents=single` renders the pre-ADR-0006 console (no selector, no
      // badge) so both UI states can be inspected from the same demo build.
      const single =
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('agents') === 'single';
      // `?mock=1&agentHistory=off` keeps the two-agent demo but hides the
      // history entry (the capability bit is simply not advertised).
      const agentHistory =
        !(typeof window !== 'undefined') ||
        new URLSearchParams(window.location.search).get('agentHistory') !== 'off';
      // `?mock=1&projects=1` also advertises `projects.list` + `workspaces`, so
      // the project switcher and 「＋ 新建项目…」 can be demoed without a daemon.
      const projects =
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('projects') === '1';
      // T797 — `?mock=1&files.raw=off` / `&media.generate=off` 单独关掉一张能力位，
      // 用来截两条降级（「此服务不支持预览」/「未配置生成器」）。默认都在。
      const search =
        typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
      const filesRaw = search?.get('files.raw') !== 'off';
      const mediaGenerate = search?.get('media.generate') !== 'off';
      // T800 — `?mock=1&relay=on|empty|off` demos the pairing console's states.
      const relayParam = search?.get('relay');
      const relay =
        relayParam === 'on' || relayParam === 'empty' || relayParam === 'off'
          ? relayParam
          : undefined;
      // T817 — `?mock=1&authors=1` adds the sender-badge demo sessions.
      const authors = search?.get('authors') === '1';
      // T805 — `?mock=1&guestPolicy=on|empty` demos the 访客权限 section.
      const guestPolicyParam = search?.get('guestPolicy');
      const guestPolicy =
        guestPolicyParam === 'on' || guestPolicyParam === 'empty' ? guestPolicyParam : undefined;
      // T1301 — `?mock=1&role=member|admin` exercises the super-admin gate in
      // the real settings page (default host, mirroring the live daemon).
      const roleParam = search?.get('role');
      const role =
        roleParam === 'host' || roleParam === 'admin' || roleParam === 'member'
          ? roleParam
          : undefined;
      const client = NiniClient.fromTransport(
        new MockTransport({
          agents: !single,
          agentHistory,
          projects,
          filesRaw,
          mediaGenerate,
          relay,
          guestPolicy,
          authors,
          role,
        }),
        'web',
      );
      await bootstrap(client, 'mock', null, {}, 'mock');
    },

    disconnect: () => {
      get().stream?.close();
      get().transport?.close();
      requests.abortAll();
      cancelFlush();
      createProjectUnsupported = false;
      set({
        transport: null,
        stream: null,
        mode: null,
        connectionMode: null,
        uploadBaseUrl: null,
        uploadToken: null,
        relayMachine: undefined,
        storeBusy: null,
        status: 'disconnected',
        booted: false,
        offline: false,
        statusDetail: undefined,
        server: undefined,
        providers: null,
        providersDefault: null,
        providersError: undefined,
        providerPresets: null,
        providerPresetsError: undefined,
        agents: null,
        agentsError: undefined,
        agentSelection: null,
        agentFilter: readAgentFilter(),
        agentPresets: null,
        agentPresetsError: undefined,
        projects: null,
        projectsError: undefined,
        workspaceRoots: null,
        sessionHasMore: false,
        sessionCursor: null,
        loadingMoreSessions: false,
        sessionLoadError: null,
        sessionsHydrated: false,
        scope: null,
        ...emptyData,
      });
    },

    /* ----------------------------- visibility ----------------------------- */

    watchVisibility: () => {
      if (typeof document === 'undefined') return () => {};
      // `window.__niniStats` is the verification hook (CDP / devtools): read-only
      // getters over the SDK counters, so it never drifts from reality.
      exposeStats();
      if (visibilityWatching) return () => {};
      visibilityWatching = true;
      const onChange = (): void => {
        if (document.visibilityState === 'hidden') get().pauseForBackground();
        else void get().resumeFromForeground();
      };
      document.addEventListener('visibilitychange', onChange);
      // Sync once on mount: a console restored in a hidden tab must stay silent.
      if (document.visibilityState === 'hidden') get().pauseForBackground();
      return () => {
        document.removeEventListener('visibilitychange', onChange);
        visibilityWatching = false;
      };
    },

    pauseForBackground: () => {
      if (!get().visible) return;
      const state = get();
      set({ visible: false, statusDetail: '页面在后台，连接与定时器已暂停' });
      if (typeof document !== 'undefined') document.documentElement.classList.add('nini-bg');
      // No WS, no timers, no in-flight read: the page is not visible, so nobody
      // can consume the answer. Local state stays exactly as it was.
      requests.abortAll();
      const stream = state.stream;
      set({ stream: null });
      stream?.close();
      state.transport?.suspend();
      if (state.transport) {
        set({ status: 'reconnecting', statusDetail: '页面在后台，连接已暂停' });
      }
    },

    resumeFromForeground: async () => {
      if (get().visible) return;
      // T822 ③：这一次重建是「后台恢复」，状态行就够了，不弹 toast。
      lastResumeAt = Date.now();
      set({ visible: true });
      if (typeof document !== 'undefined') document.documentElement.classList.remove('nini-bg');
      const state = get();
      const transport = state.transport;
      if (!transport) return;
      // Re-attach the stream from the cursor we already applied: the service
      // replays only what was missed, and the reducer drops any overlap by seq.
      if (!state.stream) {
        // T1116: the stream re-attached here performs its own handshake (a
        // `server.hello`), and `connectLive.onHello` treats every hello after the
        // first as a reconnect to reconcile. This resume **is** that reconnect
        // and the two reads below already cover it, so swallow the first hello
        // of this stream only — a later real reconnect still refreshes both
        // visible panels.
        const hooks: StreamHooks = { ...streamHooks };
        const inner = streamHooks.onHello;
        if (inner) {
          let handshakeSeen = false;
          hooks.onHello = (hello) => {
            if (!handshakeSeen) {
              handshakeSeen = true;
              return;
            }
            inner(hello);
          };
        }
        set({
          status: 'reconnecting',
          statusDetail: `回到前台，从 seq ${state.lastSeq} 续传`,
          stream: startEvents(transport, state.lastSeq, hooks),
        });
      }
      // Two visible areas, two refreshes: the session list and the open
      // conversation's tail. A queue reconcile piggybacks on the same trigger —
      // the daemon's FIFO is memory-only, so a restart while hidden leaves ghost
      // rows; when nothing claims a queue the read is skipped and the resume
      // stays at exactly 2 reads.
      const activeId = get().activeSessionId;
      const queueRestore = activeId ? reconcileOpenQueue(activeId) : Promise.resolve();
      // §5.1: a job may have started/finished while the page was hidden; the
      // pull is part of the same foreground refresh set (capability-gated).
      const jobsRestore = activeId ? get().loadJobs(activeId, { force: true }) : Promise.resolve();
      // The project list is a header row, not a panel: it re-reads only on a
      // daemon that advertises it, and it stays outside the “exactly 2 reads”
      // promise the session list + tail keep.
      const projectsRestore = hasProjectsCapability(get().server?.capabilities)
        ? get().loadProjects()
        : Promise.resolve();
      await Promise.allSettled([
        get().refreshSessions({ cache: false }),
        refreshActiveTail(),
        queueRestore,
        jobsRestore,
        projectsRestore,
      ]);
      // Returning to the foreground is also the moment to read the first page a
      // background open could not fetch (the visible gate). Older pages are
      // deliberately not fetched here: they load when the user scrolls up.
      const openId = get().activeSessionId;
      if (openId && !get().historyLoaded[openId]) await get().ensureHistory(openId);
      // The page was hidden, not necessarily offline — but this is the same
      // "we are back" moment, so pending intents get their retry here too.
      void replayLocalPending(transport);
    },

    loadProviders: async () => {
      const transport = get().transport;
      if (!transport) return;
      try {
        const catalogue = await requests.run((signal) =>
          transport.transport.request<ProviderCatalogue>('GET', '/api/providers', undefined, {
            signal,
          }),
        );
        set({
          providers: Array.isArray(catalogue.providers) ? catalogue.providers : [],
          providersDefault: catalogue.default ?? null,
          providersError: undefined,
        });
      } catch (error) {
        if (isAbortError(error)) return;
        // An old service (404) is not fatal: the panel explains it instead.
        set({ providers: [], providersError: errorMessage(error) });
      }
    },

    loadAgents: async (options) => {
      const transport = get().transport;
      if (!transport) return;
      try {
        const catalogue = await requests.run((signal) => listAgents(transport, { signal }));
        if (get().transport !== transport) return;
        // T840: a single-profile daemon answers a catalogue too (T812 lists the
        // built-in row), so "a catalogue exists" no longer means "a router is
        // behind us". The `agents.multi` bit is the one thing that makes the
        // built-in engine the right **default list filter**: on every other
        // daemon `?agent=<core>` can 404 (`unknown_agent`) and empty the sidebar,
        // which is why the filter stays 所有 agent there — the pre-T840 wire.
        const capabilities = options?.capabilities ?? get().server?.capabilities;
        const effective =
          options && 'effective' in options ? options.effective : get().server?.effective;
        const multi = isMultiAgent(capabilities);
        const allowed = canUseAgentFilter(effective);
        // Keep the user's pick if it still exists; otherwise start on the
        // daemon's default (never an empty selection while a catalogue exists).
        const current = get().agentSelection;
        const keep = current && catalogue.items.some((item) => item.id === current);
        // The list filter lands on the built-in engine unless the stored pick
        // is still in the catalogue (see `lib/sessionAgentFilter.ts`) — and
        // T758 ⑤: not when the user **picked** 所有 agent themselves, or a
        // reconnect (every `loadAgents`) would put the core engine back.
        // T1300 / T1302: a caller without agents.select has no agent filter:
        // normalize to 所有 agent (`null`) without rewriting the stored preference.
        const filter =
          multi && allowed
            ? defaultAgentFilter(catalogue, get().agentFilter, {
                explicitAll: agentFilterChosenAll(),
              })
            : null;
        const filterChanged = filter !== get().agentFilter;
        set({
          agents: catalogue,
          agentsError: undefined,
          agentSelection: keep ? current : defaultAgentId(catalogue),
          agentFilter: filter,
        });
        // Only a `?agent=` this path can actually send is persisted: writing the
        // 「所有 agent」 sentinel for a single-agent daemon (or an echo-only
        // caller) would record a user decision nobody made.
        if (multi && allowed && filterChanged) writeAgentFilter(filter);
      } catch (error) {
        if (isAbortError(error)) return;
        // A 404/old bridge is not fatal: no selector, same UI as single-agent.
        // No catalogue ⇒ no `?agent=` on the wire, so the list stays unfiltered.
        set({ agents: null, agentsError: errorMessage(error) });
      }
    },

    selectAgent: (id) => {
      const catalogue = get().agents;
      if (!catalogue || !catalogue.items.some((item) => item.id === id)) return;
      set({ agentSelection: id });
    },

    selectAgentFilter: async (id) => {
      if (!get().transport) return;
      // T1300: echo-only callers have no agent filter entry; a stale caller
      // must not start sending `?agent=` either.
      if (!canUseAgentFilter(get().server?.effective)) return;
      // The control is not rendered without a catalogue; this also stops a
      // stale caller from filtering with an id the daemon cannot resolve.
      const catalogue = get().agents;
      if (!catalogue) return;
      const next = id && catalogue.items.some((item) => item.id === id) ? id : null;
      if (next === get().agentFilter) return;
      writeAgentFilter(next);
      set({ agentFilter: next });
      await reloadListForFilterChange();
    },

    loadFavorites: async () => {
      const transport = get().transport;
      // Old daemon (no `favorites` bit) or not connected yet: the local list is
      // the truth and **not one request** is sent — the pre-§38 behaviour.
      if (!transport || !serverFavorites(get())) return;
      if (favoritesFetchInFlight) {
        // A burst of `favorites.changed` frames owes one read, not one each.
        favoritesRefetchQueued = true;
        return favoritesFetchInFlight;
      }
      const run = (async () => {
        const storage = favoritesStorage();
        const port = favoritesPort(transport);
        // 1. Move the old `localStorage` rows up — once. The marker is the fast
        //    path; a failure leaves it unset so the next connect retries, and
        //    the union below keeps the rows on screen until then.
        const local = loadFavorites(storage);
        const migration = await runFavoritesMigration(storage, port, local);
        if (get().transport !== transport) return;
        if (!migration.ok && !favoritesMigrateToasted) {
          favoritesMigrateToasted = true;
          get().notify(t('favorites.migrateFailed'), 'error');
        }
        // 2. The authoritative list (`savedAt` DESC, capped at 200 by the daemon).
        try {
          const list = await port.list();
          if (get().transport !== transport) return;
          const items = migration.migrated ? list.items : mergeFavorites(list.items, local);
          set({ favorites: items, favoritesRemote: true });
          if (storage) {
            saveFavorites(storage, items);
            writeFavoritesRemote(storage, true);
          }
        } catch (error) {
          if (isAbortError(error)) return;
          // Offline / 404: keep the cached rows readable and say why they may
          // be stale — never a silent empty list.
          set({ favoritesRemote: true });
          if (storage) writeFavoritesRemote(storage, true);
          get().notify(favoriteReadFailureCopy(error), 'error');
        }
      })();
      favoritesFetchInFlight = run;
      try {
        await run;
      } finally {
        if (favoritesFetchInFlight === run) favoritesFetchInFlight = null;
        if (favoritesRefetchQueued) {
          favoritesRefetchQueued = false;
          void get().loadFavorites();
        }
      }
    },

    toggleFavorite: (turn) => {
      const state = get();
      if (serverFavorites(state)) {
        const existing = state.favorites.some((item) => item.id === turn.id);
        void (existing ? removeFavoriteRemote(turn.id) : addFavoriteRemote(turn));
        return;
      }
      const { items, added } = toggleFavoriteTurn(state.favorites, turn, new Date().toISOString());
      set({ favorites: items });
      const storage = favoritesStorage();
      if (storage) saveFavorites(storage, items);
      get().notify(t(added ? 'favorites.added' : 'favorites.removed'), 'success');
    },

    removeFavorite: (id) => {
      if (serverFavorites(get())) {
        // The favorites window is the quiet caller (same as the local path).
        void removeFavoriteRemote(id, { quiet: true });
        return;
      }
      const items = get().favorites.filter((item) => item.id !== id);
      set({ favorites: items });
      const storage = favoritesStorage();
      if (storage) saveFavorites(storage, items);
    },

    setFavoritesOpen: (open) => set({ favoritesOpen: open }),

    revealMessage: async (sessionId, messageId) => {
      const nonce = Date.now();
      set({
        favoritesOpen: false,
        reveal: { sessionId, messageId, nonce },
      });
      // A favorite can point at a session the list filter hid (or one that was
      // never opened in this tab): hydrate straight from the snapshot instead
      // of trusting the cached rows. A deleted session answers 404 — say so.
      if (!get().sessions[sessionId] || !get().historyLoaded[sessionId]) {
        try {
          set(await requests.run((signal) => hydrate(sessionId, signal)));
        } catch (error) {
          if (!isAbortError(error)) get().notify(t('favorites.sessionGone'), 'error');
          return;
        }
      }
      if (!get().sessions[sessionId]) {
        get().notify(t('favorites.sessionGone'), 'error');
        return;
      }
      if (get().activeSessionId !== sessionId) {
        await get().selectSession(sessionId);
      }
      // The turn may be older than the first snapshot page: page back until the
      // id is in the store, bounded so a stale favorite cannot spin forever.
      for (let page = 0; page < 24; page += 1) {
        if (get().messageById[messageId]) break;
        const history = get().history[sessionId];
        if (!history?.hasMore) break;
        const added = await get().loadOlder(sessionId, { force: true });
        if (added <= 0) break;
      }
      if (!get().messageById[messageId]) {
        get().notify(t('favorites.messageGone'), 'error');
        return;
      }
      // Re-arm after the row exists so ChatView scrolls to the real element.
      set({ reveal: { sessionId, messageId, nonce: nonce + 1 } });
    },

    probeGit: async (sessionId, root) => {
      const target = gitProbeTargetOf(sessionId, root);
      // No conversation and no directory: nothing belongs on screen, and
      // nothing to remember.
      if (!target) {
        gitProbeDeferred = null;
        set({ gitProbe: null, gitStatus: null, gitPanelOpen: false, ...gitHistoryCleared() });
        return;
      }
      const transport = get().transport;
      if (!transport) {
        // Not connected yet (cold start of a client window, or a probe asked
        // for between a disconnect and the next connect). Remember the debt —
        // `bootstrap` re-runs it once the transport exists — instead of
        // answering "no git" for a question we never asked the daemon.
        gitProbeDeferred = target;
        set({ gitProbe: null, gitStatus: null, gitPanelOpen: false, ...gitHistoryCleared() });
        return;
      }
      if (!get().visible) {
        // Hidden page: no new requests (the rule `pauseForBackground` states).
        // The intent is kept and replayed by the layout when the page is
        // visible again — the same shape as the deferred history read.
        gitProbeDeferred = target;
        set({ gitProbe: null, gitStatus: null, gitPanelOpen: false, ...gitHistoryCleared() });
        return;
      }
      gitProbeDeferred = null;
      // Keyed by host **and** target (session or directory): a window that
      // switches machines (relay machine switch, re-pair) must not read the
      // other daemon's answer, and a session id must not share a key with a
      // root path.
      const key = gitProbeKey(target);
      const cached = gitProbeCache.get(key);
      if (cached) {
        const previousRoot = get().gitProbe?.root ?? '';
        const rootChanged = Boolean(previousRoot) && cached.root !== previousRoot;
        set({
          gitProbe: cached,
          ...(gitProbeOpenable(cached)
            ? {}
            : { gitStatus: null, gitPanelOpen: false, ...gitHistoryCleared() }),
          ...(rootChanged ? gitHistoryCleared() : {}),
        });
        return;
      }
      // Two rapid switches (or a StrictMode double effect) must not double-read.
      let pending = gitProbePending.get(key);
      if (!pending) {
        // With a session, its `cwd` was validated when the session was created
        // or moved, so a project that is no longer a registered root still
        // answers. Without one (new-session screen), `root` is the fallback
        // and the service restricts it to workspace ∪ registered roots.
        const query =
          target.kind === 'session'
            ? `session=${encodeURIComponent(target.value)}`
            : `root=${encodeURIComponent(target.value)}`;
        pending = (async () => {
          try {
            const raw = await transport.transport.request<unknown>(
              'GET',
              `/api/git/probe?${query}`,
            );
            return parseGitProbe(raw, '');
          } catch {
            // Three very different things land here and **none of them is an
            // answer about the directory**: `404 not_found` (an older daemon
            // without `/api/git/*`), `503 rpc_offline` / `504 relay_timeout`
            // (the relay route is not up yet, the usual remote case) and a
            // network blip. Remembering them as "no git" is what made the ball
            // disappear for the rest of the run — the next probe (reconnect to a
            // newer remote, session switch, foreground resume) asks again.
            return null;
          } finally {
            gitProbePending.delete(key);
          }
        })();
        gitProbePending.set(key, pending);
      }
      const probe = await pending;
      if (get().transport !== transport) return;
      if (probe) gitProbeCache.set(key, probe);
      const previousRoot = get().gitProbe?.root ?? '';
      set({
        gitProbe: probe,
        ...(gitProbeOpenable(probe)
          ? previousRoot && probe?.root !== previousRoot
            ? gitHistoryCleared()
            : {}
          : { gitStatus: null, gitPanelOpen: false, ...gitHistoryCleared() }),
      });
    },

    loadGitDiff: async (path, staged = false, untracked = false) => {
      const transport = get().transport;
      const target = gitTargetQuery(get());
      if (!transport || !target || !path) return;
      set({ gitBusy: true, gitError: null });
      try {
        // Keep the wire shape identical for an active session (`session=…`);
        // the parameter order of a new-session `root=` target is unchanged too.
        const query = new URLSearchParams(target);
        query.set('path', path);
        if (staged) query.set('staged', 'true');
        if (untracked) query.set('untracked', 'true');
        const raw = await transport.transport.request<unknown>('GET', `/api/git/diff?${query}`);
        if (get().transport !== transport) return;
        const data = (raw ?? {}) as Record<string, unknown>;
        set({
          gitBusy: false,
          gitDiff: {
            path,
            diff: typeof data.diff === 'string' ? data.diff : '',
            staged,
            untracked,
          },
        });
      } catch (error) {
        if (isAbortError(error)) return;
        set({ gitBusy: false, gitError: errorMessage(error) });
      }
    },

    clearGitDiff: () => set({ gitDiff: null }),

    loadGitLog: async (force = false) => {
      const state = get();
      const transport = state.transport;
      const target = gitTargetQuery(state);
      if (!transport || !state.gitProbe?.isRoot || !target) return;
      // Lazy: the history tab asks on open; a second render only re-reads when
      // forced (refresh button / manual retry after an error).
      if (!force && state.gitLogLoaded && !state.gitLogError) return;
      set({ gitLogLoading: true, gitLogError: null });
      try {
        const query = new URLSearchParams(target);
        query.set('limit', '30');
        const raw = await transport.transport.request<unknown>('GET', `/api/git/log?${query}`);
        // A new connection or a switched conversation/repository must never
        // receive the previous target's answer.
        if (get().transport !== transport || gitTargetQuery(get()) !== target) return;
        const log = parseGitLog(raw);
        set({
          gitLog: log.entries,
          gitLogLoading: false,
          gitLogLoaded: true,
          gitLogError: null,
        });
      } catch (error) {
        if (isAbortError(error)) return;
        if (get().transport !== transport || gitTargetQuery(get()) !== target) return;
        set({ gitLogLoading: false, gitLogLoaded: false, gitLogError: errorMessage(error) });
      }
    },

    loadGitCommit: async (sha) => {
      const transport = get().transport;
      const target = gitTargetQuery(get());
      const value = (sha || '').trim();
      if (!transport || !target || !value) return;
      set({ gitCommitLoading: true, gitCommitError: null, gitCommit: null });
      try {
        const query = new URLSearchParams(target);
        query.set('sha', value);
        const raw = await transport.transport.request<unknown>('GET', `/api/git/commit?${query}`);
        if (get().transport !== transport || gitTargetQuery(get()) !== target) return;
        const detail = parseGitCommit(raw);
        if (!detail) {
          set({
            gitCommitLoading: false,
            gitCommit: null,
            gitCommitError: t('git.commit.notFound'),
          });
          return;
        }
        set({ gitCommit: detail, gitCommitLoading: false, gitCommitError: null });
      } catch (error) {
        if (isAbortError(error)) return;
        if (get().transport !== transport || gitTargetQuery(get()) !== target) return;
        set({
          gitCommitLoading: false,
          gitCommit: null,
          gitCommitError: errorMessage(error),
        });
      }
    },

    clearGitCommit: () => set({ gitCommit: null, gitCommitLoading: false, gitCommitError: null }),

    loadGitWorktrees: async (force = false) => {
      const state = get();
      const transport = state.transport;
      const target = gitTargetQuery(state);
      if (!transport || !gitProbeOpenable(state.gitProbe) || !target) return;
      // Lazy: the tab asks on open; only a refresh or a retry forces a re-read.
      if (!force && state.gitWorktrees && !state.gitWorktreesError) return;
      set({ gitWorktreesLoading: true, gitWorktreesError: null });
      try {
        const raw = await transport.transport.request<unknown>(
          'GET',
          `/api/git/worktrees?${target}`,
        );
        // A new connection or a switched conversation must not land the old
        // repository's worktrees on the new one.
        if (get().transport !== transport || gitTargetQuery(get()) !== target) return;
        set({
          gitWorktrees: parseGitWorktrees(raw),
          gitWorktreesLoading: false,
          gitWorktreesError: null,
        });
      } catch (error) {
        if (isAbortError(error)) return;
        if (get().transport !== transport || gitTargetQuery(get()) !== target) return;
        set({ gitWorktreesLoading: false, gitWorktreesError: errorMessage(error) });
      }
    },

    gitCreateWorktree: async (branch, base = '') => {
      const state = get();
      const transport = state.transport;
      const target = gitTargetQuery(state);
      if (!transport) return '未连接';
      if (!target) return '当前目录不是 git 仓库根目录';
      set({ gitBusy: true });
      try {
        const raw = await transport.transport.request<unknown>(
          'POST',
          `/api/git/worktrees?${target}`,
          { branch, base },
        );
        // The daemon answers the refreshed list: adopt it without a second read.
        set({ gitBusy: false, gitWorktrees: parseGitWorktrees(raw) });
        await get().refreshGit();
        return null;
      } catch (error) {
        set({ gitBusy: false });
        return errorMessage(error);
      }
    },

    gitRemoveWorktree: async (path, force = false) => {
      const state = get();
      const transport = state.transport;
      const target = gitTargetQuery(state);
      if (!transport) return { ok: false, message: '未连接' };
      if (!target) return { ok: false, message: '当前目录不是 git 仓库根目录' };
      set({ gitBusy: true });
      try {
        const raw = await transport.transport.request<unknown>(
          'POST',
          `/api/git/worktrees/remove?${target}`,
          { path, force },
        );
        set({ gitBusy: false, gitWorktrees: parseGitWorktrees(raw) });
        await get().refreshGit();
        return { ok: true };
      } catch (error) {
        set({ gitBusy: false });
        // `worktree_dirty` (409) is the one failure the panel asks about again.
        return { ok: false, code: errorCodeOf(error), message: errorMessage(error) };
      }
    },

    gitStage: async (paths) => gitWrite(get, set, '/api/git/stage', { paths }),
    gitUnstage: async (paths) => gitWrite(get, set, '/api/git/unstage', { paths }),
    gitDiscard: async (paths, untracked) =>
      gitWrite(get, set, '/api/git/discard', { paths, untracked }),
    gitCheckout: async (branch) => gitWrite(get, set, '/api/git/checkout', { branch }),
    gitCreateBranch: async (name) =>
      gitWrite(get, set, '/api/git/branch', { name, checkout: true }),

    openGitPanel: async () => {
      const probe = get().gitProbe;
      if (!gitProbeOpenable(probe)) return;
      set({ gitPanelOpen: true });
      await get().refreshGit();
      // Local refs first (instant), then one throttled fetch so 「远程领先/落后」
      // is not stale: `git status` never contacts the remote on its own.
      const last = (probe && gitFetchAt.get(probe.root)) || 0;
      if (Date.now() - last > GIT_FETCH_INTERVAL_MS) void get().gitFetch();
    },

    closeGitPanel: () => set({ gitPanelOpen: false }),

    syncGitToSession: async (sessionId) => {
      const wasOpen = get().gitPanelOpen;
      // Nothing of the previous conversation may be shown under the new one; an
      // open window shows its loading line until the new repo's status lands.
      set({
        gitStatus: null,
        gitError: null,
        ...gitHistoryCleared(),
        ...(wasOpen ? { gitLoading: true } : {}),
      });
      await get().probeGit(sessionId);
      if (!wasOpen) return;
      if (gitProbeOpenable(get().gitProbe)) await get().refreshGit();
      else set({ gitPanelOpen: false, gitLoading: false });
    },

    refreshGit: async () => {
      const transport = get().transport;
      const probe = get().gitProbe;
      const target = gitTargetQuery(get());
      if (!transport || !gitProbeOpenable(probe) || !target) return;
      set({ gitLoading: true, gitError: null });
      try {
        const raw = await transport.transport.request<unknown>('GET', `/api/git/status?${target}`);
        if (get().transport !== transport) return;
        const status = parseGitStatus(raw);
        const previousRoot = get().gitStatus?.root ?? '';
        const previousBranch = get().gitStatus?.branch ?? '';
        // A different repository, a branch switch (checkout/new branch) or a
        // disappeared repository invalidates the history/commit read.
        const targetChanged =
          previousRoot !== status.root ||
          (previousBranch !== '' && previousBranch !== status.branch);
        set({
          gitStatus: status,
          gitLoading: false,
          ...(targetChanged ? gitHistoryCleared() : {}),
          // A repository that disappeared (deleted, or `git init` reverted)
          // closes the window instead of leaving stale rows on screen.
          ...(status.root ? {} : { gitPanelOpen: false }),
        });
      } catch (error) {
        if (isAbortError(error)) return;
        set({ gitLoading: false, gitError: errorMessage(error) });
      }
    },

    gitFetch: async () => {
      const transport = get().transport;
      const probe = get().gitProbe;
      const target = gitTargetQuery(get());
      if (!transport || !probe?.isRoot || !target) return null;
      gitFetchAt.set(probe.root, Date.now());
      try {
        await transport.transport.request<unknown>('POST', `/api/git/fetch?${target}`, {});
        if (get().transport !== transport) return null;
        await get().refreshGit();
        return null;
      } catch (error) {
        if (isAbortError(error)) return null;
        return errorMessage(error);
      }
    },

    loadAgentPresets: async () => {
      const transport = get().transport;
      if (!transport) return;
      try {
        const catalogue = await requests.run((signal) => fetchAgentPresets(transport, { signal }));
        if (get().transport !== transport) return;
        // `null` is the documented 404 answer: hide the entry, never an error.
        set({
          agentPresets: catalogue,
          agentPresetsError: catalogue ? undefined : 'unsupported',
        });
      } catch (error) {
        if (isAbortError(error)) return;
        set({ agentPresets: null, agentPresetsError: errorMessage(error) });
      }
    },

    createAgent: async (input) => {
      const transport = get().transport;
      if (!transport) return { ok: false, code: 'offline', message: '未连接' };
      const outcome = await performAgentCreate(
        {
          request: (method, path, body) =>
            requests.run((signal) =>
              transport.transport.request<unknown>(method, path, body, { signal }),
            ),
          reconnect: () => get().reconnectAfterAgentAdd(),
        },
        buildAgentCreateBody(input),
      );
      if (outcome.ok) {
        if (outcome.agentId) set({ agentSelection: outcome.agentId });
        await get().loadAgents();
      }
      return outcome;
    },

    removeAgent: async (id) => {
      const transport = get().transport;
      if (!transport) return { ok: false, code: 'offline', message: '未连接' };
      const result = await performAgentRemove(
        {
          request: (method, path) =>
            requests.run((signal) =>
              transport.transport.request<unknown>(method, path, undefined, { signal }),
            ),
        },
        id,
        () => true,
      );
      const outcome = result.outcome ?? { ok: false, code: 'unknown', message: '' };
      if (outcome.ok) await get().loadAgents();
      return outcome;
    },

    reconnectAfterAgentAdd: async () => {
      // Mock has no socket behind it: a fresh fake service is the honest
      // equivalent of "the daemon restarted".
      if (get().mode === 'mock') {
        await get().connectMock();
        return;
      }
      // Live: the SDK transport already reconnects the event stream with
      // exponential backoff (`packages/nini-sdk-ts/src/http-transport.ts`), so
      // the console reuses that path and only re-reads what the new daemon owns.
      await Promise.allSettled([
        get().loadAgents(),
        get().refreshSessions({ cache: false, silent: true }),
      ]);
    },

    reloadSessions: async ({ agent }) => {
      const transport = get().transport;
      if (!transport || !agent) return false;
      try {
        // `agent` alone: the row may sit in another project (or under 所有项目),
        // and this read must not touch the picked filter.
        const page = await requests.run((signal) =>
          listSessionsFor(transport, { limit: SESSION_PAGE, before: null, agent, signal }),
        );
        if (get().transport !== transport) return false;
        const { sessions: rows } = indexSessions(page);
        set((current) => {
          const sessions = { ...current.sessions, ...rows };
          const fresh = Object.keys(rows).filter((id) => !current.sessionOrder.includes(id));
          const ordered = [...current.sessionOrder, ...fresh].filter((id) => sessions[id]);
          return {
            sessions,
            sessionOrder: ordered,
            // Never steal the open conversation: only fall back when none is open.
            activeSessionId: current.activeSessionId ?? ordered[0],
          };
        });
        return true;
      } catch (error) {
        if (isAbortError(error)) return false;
        return false;
      }
    },

    loadProviderPresets: async () => {
      const transport = get().transport;
      if (!transport) return;
      try {
        const payload = await transport.transport.request<{ presets: ProviderPreset[] }>(
          'GET',
          '/api/providers/presets',
        );
        set({
          providerPresets: Array.isArray(payload.presets) ? payload.presets : [],
          providerPresetsError: undefined,
        });
      } catch (error) {
        if (isAbortError(error)) return;
        // An older service without §26: the wizard still offers a custom entry.
        set({ providerPresets: [], providerPresetsError: errorMessage(error) });
      }
    },

    createProvider: async (input) => {
      const transport = get().transport;
      if (!transport) return { ok: false, code: 'offline', message: 'no transport' };
      try {
        const provider = await transport.transport.request<ProviderInfo>(
          'POST',
          '/api/providers',
          input,
        );
        await get().loadProviders();
        return { ok: true, provider };
      } catch (error) {
        return providerFailure(error);
      }
    },

    updateProvider: async (id, patch, options) => {
      const transport = get().transport;
      if (!transport) return { ok: false, code: 'offline', message: 'no transport' };
      try {
        let provider = await transport.transport.request<ProviderInfo>(
          'PATCH',
          `/api/providers/${encodeURIComponent(id)}`,
          patch,
        );
        // PATCH has no refresh_models (contract §26), so the post-save probe is
        // the only way to honour the checkbox on an existing row. Failures are
        // silent by design: a broken endpoint must not undo a valid save.
        if (options?.refreshModels) {
          try {
            const probe = await transport.transport.request<ProviderTestResult>(
              'POST',
              `/api/providers/${encodeURIComponent(id)}/test`,
            );
            if (probe.ok && Array.isArray(probe.models)) {
              const models = mergeModels(
                provider.models,
                probe.models.map((model) => model.id),
              );
              if (models.length !== provider.models.length) {
                provider = await transport.transport.request<ProviderInfo>(
                  'PATCH',
                  `/api/providers/${encodeURIComponent(id)}`,
                  { models },
                );
              }
            }
          } catch {
            /* auto-fetch is best effort */
          }
        }
        await get().loadProviders();
        return { ok: true, provider };
      } catch (error) {
        return providerFailure(error);
      }
    },

    deleteProvider: async (id) => {
      const transport = get().transport;
      if (!transport) return { ok: false, code: 'offline' };
      const wasDefault =
        get().providersDefault?.split('/')[0] === id || get().server?.provider_id === id;
      try {
        const result = await transport.transport.request<ProviderDeleteResult>(
          'DELETE',
          `/api/providers/${encodeURIComponent(id)}`,
        );
        if (wasDefault) {
          set((state) =>
            state.server
              ? {
                  server: {
                    ...state.server,
                    model: result.model,
                    model_source: result.model_source,
                    provider_id: null,
                  },
                }
              : {},
          );
        }
        await get().loadProviders();
        return { ok: true, result };
      } catch (error) {
        return { ok: false, code: errorCodeOf(error) };
      }
    },

    probeProvider: async (input) => {
      const transport = get().transport;
      const failed = (error: string): ProviderTestResult => ({
        ok: false,
        status: null,
        latency_ms: 0,
        models: [],
        error,
      });
      if (!transport) return failed('network');
      // Contract §26 only probes a saved id. A throw-away row keeps the real
      // catalogue untouched and is removed in `finally` even when the probe
      // throws; the name is namespaced so a leaked row is obvious.
      const id = `nini-probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await transport.transport.request<ProviderInfo>('POST', '/api/providers', {
          id,
          name: input.name.trim() || 'nini probe',
          base_url: input.base_url,
          models: [],
          refresh_models: false,
          ...(input.api_key ? { api_key: input.api_key } : {}),
        });
      } catch (error) {
        return failed(errorCodeOf(error) ?? 'network');
      }
      try {
        return await transport.transport.request<ProviderTestResult>(
          'POST',
          `/api/providers/${encodeURIComponent(id)}/test`,
        );
      } catch (error) {
        return failed(errorCodeOf(error) ?? 'network');
      } finally {
        try {
          await transport.transport.request('DELETE', `/api/providers/${encodeURIComponent(id)}`);
        } catch {
          /* the probe row is harmless if cleanup fails */
        }
      }
    },

    setDefaultModel: async (ref) => {
      const transport = get().transport;
      if (!transport) return false;
      try {
        const result = await transport.transport.request<SelectModelResult>(
          'PUT',
          '/api/providers/default',
          { model: ref },
        );
        set((state) => ({
          server: state.server
            ? {
                ...state.server,
                model: result.model,
                model_source: result.model_source,
                provider_id: result.provider_id,
              }
            : state.server,
          providersDefault: result.default ?? ref,
          providersError: undefined,
        }));
        return true;
      } catch (error) {
        get().notify(`切换模型失败：${errorMessage(error)}`, 'error');
        return false;
      }
    },

    setSessionModel: async (id, ref) => {
      const transport = get().transport;
      const clean = normalizeModelRef(ref);
      // A bare model id (or garbage) never reaches the wire: the service would
      // answer `422 invalid_model_ref`, and the row must not change.
      if (clean === null) {
        const message = modelSwitchFailureMessage({ code: 'invalid_model_ref' });
        get().notify(message, 'error');
        return { ok: false, code: 'invalid_model_ref', message };
      }
      const previous = get().sessions[id];
      if (!transport || !previous) return { ok: false, code: 'offline' };
      try {
        const confirmed = await switchSessionModelOnServer(transport, id, clean);
        if (get().transport !== transport) return { ok: false, code: 'stale' };
        const session = confirmed ? parseSession(confirmed, id) : null;
        // The acknowledgement is the authoritative row (same dump as
        // `GET /api/sessions/{id}`): replace it wholesale instead of patching
        // `model` by hand. `session.updated` also arrives; the reducer folds that
        // row in idempotently, so no counts or merges are needed here.
        if (session) set((state) => ({ sessions: { ...state.sessions, [id]: session } }));
        get().notify(t('model.switchDone', { model: session?.model ?? clean }), 'success');
        return { ok: true };
      } catch (error) {
        if (isAbortError(error)) return { ok: false, code: 'aborted' };
        // No optimistic write happened, so there is nothing to roll back: the
        // cached row (old model, old updated_at) simply stands.
        const message = modelSwitchFailureMessage(error);
        get().notify(message, 'error');
        return { ok: false, code: errorCodeOf(error), message };
      }
    },

    switchSessionAgent: async (id, agentId) => {
      const transport = get().transport;
      const previous = get().sessions[id];
      const clean = typeof agentId === 'string' ? agentId.trim() : '';
      if (!clean) {
        return {
          ok: false,
          kind: 'failed',
          code: 'invalid_agent',
          message: t('context.agent.failed', { message: t('error.unknown') }),
        };
      }
      if (!transport || !previous) return { ok: false, kind: 'failed', code: 'offline' };
      try {
        const confirmed = await switchSessionAgentOnServer(transport, id, clean);
        if (get().transport !== transport) return { ok: false, kind: 'failed', code: 'stale' };
        // The acknowledgement is the authoritative row (same dump as
        // `GET /api/sessions/{id}`): replace it wholesale, never patch by hand.
        const session = confirmed ? parseSession(confirmed, id) : null;
        if (session) set((state) => ({ sessions: { ...state.sessions, [id]: session } }));
        return {
          ok: true,
          kind: 'switched',
          message: t('context.agent.switched', { agent: session?.agent ?? clean }),
        };
      } catch (error) {
        if (isAbortError(error)) return { ok: false, kind: 'failed', code: 'aborted' };
        // No optimistic write happened: the cached row still names the old
        // agent. 501 and 422 are separated here — 422 also gets the options.
        return switchAgentFailure(error, { catalogue: get().agents, targetId: clean });
      }
    },

    moveSessionToProject: async (id, cwd) => {
      const transport = get().transport;
      const root = typeof cwd === 'string' ? cwd.trim() : '';
      const previous = get().sessions[id];
      // A rootless `cwd` never reaches the wire (nothing to move to).
      if (!root) {
        return {
          ok: false,
          code: 'invalid_cwd',
          message: moveFailureMessage({ code: 'root_not_allowed' }),
        };
      }
      if (!transport || !previous) return { ok: false, code: 'offline' };
      try {
        const confirmed = await moveSessionOnServer(transport, id, root);
        if (get().transport !== transport) return { ok: false, code: 'stale' };
        const session = confirmed ? parseSession(confirmed, id) : null;
        // Same rule as the model switch: the acknowledgement is the
        // authoritative dump (`project_id` / `path` / `cwd` recomputed by the
        // service), so the row is replaced wholesale, never hand-patched.
        if (session) set((state) => ({ sessions: { ...state.sessions, [id]: session } }));
        return { ok: true };
      } catch (error) {
        if (isAbortError(error)) return { ok: false, code: 'aborted' };
        // No optimistic write happened: the cached row (old project, old path)
        // stands, and the caller shows this line.
        return { ok: false, code: errorCodeOf(error), message: moveFailureMessage(error) };
      }
    },

    ensureHistory: async (id) => {
      const state = get();
      if (!state.transport || state.historyLoaded[id] || historyHydrating.has(id)) return;
      if (!state.visible) return;
      // Local read path (default on): the same rule as `selectSession` — a
      // conversation the database already holds is filled without `/snapshot`.
      // This is the path `bootstrap` uses after a reload, so without it the first
      // open of a reconnect would still cost one snapshot despite the local copy.
      if (localRead()) {
        const local = await readLocalHistory(id);
        if (local) {
          resetFirstFrame(id);
          set((current) => localHistoryState(current, id, local));
          touchLocalSession(local.provider, id);
          void get().refreshLocalSync();
          return;
        }
      }
      historyHydrating.add(id);
      // T696 §7.2: this is the path a hidden-open (B5) becomes visible on, so it
      // owns the same deadline as `selectSession`'s network branch. A failed read
      // here must end as `failed`, never as a skeleton that spins forever.
      scheduleFirstFrameDeadline(id);
      try {
        set(await requests.run((signal) => hydrate(id, signal)));
        resetFirstFrame(id);
        backfillLocal(get(), id);
        void get().refreshLocalSync();
      } catch (error) {
        if (isAbortError(error)) {
          resetFirstFrame(id);
          return;
        }
        // T730：`session_missing` / 404 不再甩 HTTP 文案（ADR §8.1「发 prompt 前
        // 先尝试加载，失败按 session_missing 给明确文案」）。`historyError`
        // 里存的是**给人看的那句**（分类在 `localStateUi.historyFailureText`），
        // 别的错误仍是中性的「加载失败」，详情只进 toast。
        failFirstFrame(id, historyFailureText(error));
        const gone = sessionGoneCopy(error);
        get().notify(gone ? gone.line : `加载会话失败：${errorMessage(error)}`, 'error');
      } finally {
        historyHydrating.delete(id);
      }
    },

    selectSession: async (id) => {
      // T696 §4.2: an ordered state machine. Invariant I1 — **any** early return
      // happens only after the 「switch or not」 decision is already made.
      const S = get();
      if (!S.sessions[id]) return; // B0
      const previous = S.activeSessionId;
      const epoch = ++selectionEpoch; // P1-1: last click wins
      // Only drives the sidebar highlight; never read for content (§4.3).
      if (S.pendingSessionId !== id) set({ pendingSessionId: id });
      const inMemory = S.historyLoaded[id] === true;
      const hydrating = historyHydrating.has(id);

      /** Switch side effects (jobs / queue / git) — run only after a real switch. */
      const runSwitchSideEffects = (): void => {
        if (previous && previous !== id) {
          // §5.1: the background row belongs to one conversation. Drop the
          // previous session's jobs on a real switch so they cannot leak onto the
          // new page (a switch back re-reads them: the turn may have moved a job).
          set((state) => {
            const jobs = { ...state.jobs };
            const jobsLoaded = { ...state.jobsLoaded };
            delete jobs[previous];
            delete jobsLoaded[previous];
            return { jobs, jobsLoaded };
          });
          // Switching away ends the old page's first-frame interest.
          resetFirstFrame(previous);
        }
        // Contract §28: the queue bar follows the open session. Only a real
        // switch with a non-zero `queue_len` needs a fetch.
        if (previous !== id && queueLenOf(get().sessions[id]) > 0) {
          void get().loadQueue(id);
        }
        // The git ball/window follow the open conversation.
        if (previous !== id) void get().syncGitToSession(id);
      };

      // B1 / B2 (I2 / I3): already loaded or already hydrating — switch only.
      // No probe, no abort, no history request. (`loadJobs` stays, as today.)
      if (inMemory || hydrating) {
        set({ activeSessionId: id, pendingSessionId: undefined });
        runSwitchSideEffects();
        if (get().transport) void get().loadJobs(id);
        return;
      }

      // B3: memory has nothing, so a probe is allowed — but the switch is
      // deferred until the local read answers. The previous session stays on
      // screen meanwhile (`pendingSessionId` drives the highlight only).
      if (localRead()) {
        const looked = await readLocalWithGuard(id);
        // P1-1: a later click owns the epoch → drop this result entirely.
        if (epoch !== selectionEpoch) return;
        const current = get();
        // The row can disappear (`session.deleted`) while we were reading.
        if (!current.sessions[id]) {
          if (current.pendingSessionId === id) set({ pendingSessionId: undefined });
          return;
        }
        // P2-G: something else started a hydrate for this id while we probed —
        // become B2 (switch only, never abort someone else's read).
        if (historyHydrating.has(id)) {
          set({ activeSessionId: id, pendingSessionId: undefined });
          runSwitchSideEffects();
          if (current.transport) void get().loadJobs(id);
          return;
        }
        if (!looked.timedOut && looked.hit) {
          // B3a — atomic set: activeSessionId + body + historyLoaded land in one
          // write, so there is no tick with 「switched but empty」 (P2-D).
          resetFirstFrame(id);
          set((state) => ({
            activeSessionId: id,
            pendingSessionId: undefined,
            ...localHistoryState(state, id, looked.hit as LocalHistory),
          }));
          runSwitchSideEffects();
          touchLocalSession(looked.hit.provider, id);
          void get().refreshLocalSync();
          if (looked.elapsed > T_LOCAL_SLOW_MS) {
            // Telemetry only (§10.3 #2): slow never changes the branch.
            console.debug('firstFrame.localSlow', { id, ms: looked.elapsed });
          }
          return;
        }
        if (looked.timedOut) {
          // P2-A: the guard fired → act as if the local layer had no body; the
          // late result is stale. Not 「slow → skeleton」, but 「local miss」.
          console.debug('firstFrame.localSlow', { id, ms: looked.elapsed, timedOut: true });
        }
      }

      // B3b / B4: really switch now, then cancel the old session's in-flight
      // read **before** the side effects (loadQueue goes through requests.run,
      // so aborting after starting it would kill our own read — P2-C).
      set({ activeSessionId: id, pendingSessionId: undefined });
      const committed = get();
      if (committed.transport && previous && previous !== id) requests.abortAll();
      runSwitchSideEffects();
      if (!committed.transport) return;
      // §5.1: opening a conversation pulls its jobs once; the capability gate
      // and the hidden-page gate live inside `loadJobs`.
      void get().loadJobs(id);
      if (get().historyLoaded[id] || historyHydrating.has(id)) return;
      // Hidden page (B5): remember the intent, fetch when the user can see it.
      if (!get().visible) return;
      historyHydrating.add(id);
      scheduleFirstFrameDeadline(id);
      try {
        set(await requests.run((signal) => hydrate(id, signal)));
        resetFirstFrame(id);
        // Back-fill **after** the merge lands: the next local read of this
        // session is a hit. Local write only — no outbox, no gateway.
        backfillLocal(get(), id);
        // The cache grew by one body: keep 「本地已同步 N」 live for the UI.
        void get().refreshLocalSync();
      } catch (error) {
        if (isAbortError(error)) {
          resetFirstFrame(id);
          return;
        }
        // T730：`session_missing` / 404 不再甩 HTTP 文案（ADR §8.1「发 prompt 前
        // 先尝试加载，失败按 session_missing 给明确文案」）。`historyError`
        // 里存的是**给人看的那句**（分类在 `localStateUi.historyFailureText`），
        // 别的错误仍是中性的「加载失败」，详情只进 toast。
        failFirstFrame(id, historyFailureText(error));
        const gone = sessionGoneCopy(error);
        get().notify(gone ? gone.line : `加载会话失败：${errorMessage(error)}`, 'error');
      } finally {
        historyHydrating.delete(id);
      }
    },

    retryFirstFrame: async (id) => {
      if (!get().sessions[id]) return;
      // §7.2 order: abort → forget the in-flight marker → clear state → re-arm →
      // read. Skipping the marker delete would make `ensureHistory` a no-op.
      requests.abortAll();
      historyHydrating.delete(id);
      resetFirstFrame(id);
      if (get().activeSessionId === id) {
        scheduleFirstFrameDeadline(id);
        await get().ensureHistory(id);
      } else {
        await get().selectSession(id);
      }
    },

    /* ---------------------------------------------------------- projects */

    loadProjects: async () => {
      const transport = get().transport;
      if (!transport) return;
      // No capability ⇒ no picker and no request at all: an older daemon must
      // not see one line of traffic this feature added.
      if (!hasProjectsCapability(get().server?.capabilities)) {
        set({ projects: null, projectsError: undefined });
        return;
      }
      try {
        const raw = await requests.run((signal) =>
          transport.transport.request<unknown>('GET', '/api/projects', undefined, { signal }),
        );
        if (get().transport !== transport) return;
        set({ projects: parseProjects(raw), projectsError: undefined });
      } catch (error) {
        if (isAbortError(error)) return;
        // Silent: a missing project list is a degraded sidebar header, not a
        // failure the user must dismiss. `null` keeps the switcher absent.
        set({ projects: null, projectsError: errorMessage(error) });
      }
    },

    addProject: async (input) => {
      const result = await postWorkspace(input);
      if (!result.ok) return { ok: false, error: result.error, field: result.field ?? null };
      const transport = get().transport;
      if (!transport) return { ok: false };
      const root = result.root;
      // The switcher shows the row the user is about to be dropped into:
      // re-read the list **before** selecting, never after.
      await get().loadProjects();
      if (get().transport !== transport) return { ok: false };
      const projects = get().projects ?? [];
      const match =
        (root?.id ? projects.find((project) => project.id === root.id) : undefined) ??
        (root?.path ? projects.find((project) => project.path === root.path) : undefined) ??
        (root?.name ? projects.find((project) => project.name === root.name) : undefined) ??
        undefined;
      // `select: false` (the composer) only grows the list: re-scoping here would
      // deselect the open session, because a new project starts with none.
      if (match && input.select !== false) await get().selectProject(match.id);
      const name = match?.name ?? root?.name ?? t('project.add.untitled');
      get().notify(addedProjectToast(name), 'info');
      return {
        ok: true,
        project: match ? { id: match.id, path: match.path, name: match.name } : (root ?? undefined),
      };
    },

    /* ------------------------------------------------------ writable roots */

    loadWorkspaceRoots: async () => {
      const transport = get().transport;
      if (!transport) return;
      // No `workspaces` bit ⇒ no read at all (an older daemon must not see one
      // line of traffic this feature added).
      if (!hasWorkspacesCapability(get().server?.capabilities)) {
        set({ workspaceRoots: null });
        return;
      }
      try {
        const raw = await transport.transport.request<unknown>('GET', '/api/workspaces');
        if (get().transport !== transport) return;
        set({ workspaceRoots: parseWorkspaceRoots(raw) });
      } catch (error) {
        if (isAbortError(error)) return;
        // Silent: the move falls back to "not sure ⇒ register first", which the
        // idempotent POST handles; a failed read is not a screen.
        set({ workspaceRoots: null });
      }
    },

    ensureWorkspaceRoots: async () => {
      const cached = get().workspaceRoots;
      if (cached) return cached;
      await get().loadWorkspaceRoots();
      return get().workspaceRoots;
    },

    registerProjectRoot: async (input) => {
      const result = await postWorkspace(input);
      if (!result.ok) return { ok: false, error: result.error };
      // Keep the caches honest for the *next* move: the root just became
      // writable, and `GET /api/projects` now lists the row. Neither is awaited
      // — the move's PATCH is the source of truth and must not wait on a read.
      void get().loadWorkspaceRoots();
      void get().loadProjects();
      return { ok: true };
    },

    selectProject: async (id) => {
      if (!get().transport) return;
      // The control is not rendered without the capability; this also stops a
      // stale caller from scoping a daemon that never advertised projects.
      if (!hasProjectsCapability(get().server?.capabilities)) return;
      const next = projectQueryValue(id);
      if (next === get().selectedProject) return;
      writeSelectedProject(next);
      set({ selectedProject: next });
      await reloadListForFilterChange();
    },

    refreshLocalSync: async () => {
      const provider = localRead();
      // No local layer (kill switch / degraded / older build): the UI shows no
      // count at all, never a fabricated 0.
      if (!provider?.syncStats) {
        if (get().localSync !== null) set({ localSync: null });
        return;
      }
      try {
        const stats = await provider.syncStats();
        set({ localSync: { sessions: stats.sessions, bytes: stats.bytes } });
      } catch (error) {
        warnLocalOnce(provider, error);
        set({ localSync: null });
      }
    },

    /* ------------------------------------------------- T651: local search */

    searchLocal: async (query) => {
      const provider = localRead();
      // No layer / an older layer without `search`: no local search box at all.
      // Rendering an empty result set would be the 「搜不到 = 不存在」 defect.
      if (!provider?.search) {
        if (get().localSearch !== null) set({ localSearch: null });
        return;
      }
      const capability =
        typeof provider.searchCapability === 'string' ? provider.searchCapability : 'none';
      const text = query.trim();
      const previous = get().localSearch ?? emptyLocalSearchState(capability);
      if (text === '') {
        set({
          localSearch: {
            ...previous,
            capability,
            status: 'idle',
            query: '',
            hits: [],
            groups: [],
            degradedScan: false,
            minChars: null,
            error: null,
            remote: { status: 'idle', items: [], error: null },
          },
        });
        return;
      }
      set({
        localSearch: {
          ...previous,
          capability,
          status: 'searching',
          query: text,
          minChars: null,
          error: null,
          remote: { status: 'idle', items: [], error: null },
        },
      });
      try {
        const page = await provider.search({ text, limit: LOCAL_SEARCH_LIMIT });
        // A newer keystroke won the race: its answer is the one on screen.
        if (get().localSearch?.query !== text) return;
        if (page.status === 'unsupported') {
          set((state) =>
            state.localSearch
              ? {
                  localSearch: {
                    ...state.localSearch,
                    status: 'unsupported',
                    hits: [],
                    groups: [],
                    error: page.reason,
                  },
                }
              : {},
          );
          return;
        }
        if (page.status === 'need_more_chars') {
          set((state) =>
            state.localSearch
              ? {
                  localSearch: {
                    ...state.localSearch,
                    status: 'ok',
                    hits: [],
                    groups: [],
                    minChars: page.minChars,
                    error: null,
                  },
                }
              : {},
          );
          return;
        }
        const hits = dedupeLocalHits(page.items);
        set((state) =>
          state.localSearch
            ? {
                localSearch: {
                  ...state.localSearch,
                  status: 'ok',
                  hits,
                  // 会话级 → 消息级：只把服务顺序分块，不在这里二次排序。
                  groups: groupLocalHits(hits),
                  degradedScan: page.degraded_scan === true,
                  minChars: null,
                  error: null,
                },
              }
            : {},
        );
      } catch (error) {
        warnLocalOnce(provider, error);
        if (get().localSearch?.query !== text) return;
        set((state) =>
          state.localSearch
            ? { localSearch: { ...state.localSearch, status: 'error', error: errorMessage(error) } }
            : {},
        );
      }
    },

    resetLocalSearch: () => {
      const current = get().localSearch;
      if (!current) return;
      set({
        localSearch: {
          ...current,
          status: 'idle',
          query: '',
          hits: [],
          groups: [],
          degradedScan: false,
          minChars: null,
          error: null,
          remote: { status: 'idle', items: [], error: null },
        },
      });
    },

    refreshLocalIndex: async () => {
      const provider = localRead();
      if (!provider?.searchProgress) return;
      try {
        const progress = await provider.searchProgress();
        const current = get().localSearch;
        if (!current) {
          if (progress) {
            set({
              localSearch: { ...emptyLocalSearchState(progress.capability), indexing: progress },
            });
          }
          return;
        }
        set({ localSearch: { ...current, indexing: progress } });
      } catch {
        // The indicator is advisory: a failed read must not disturb search.
      }
    },

    requestLocalIndex: (sessionId) => {
      const provider = localRead();
      const request = provider?.requestIndex;
      if (!request) return;
      // Fire-and-forget by contract: the indexer builds in background segments,
      // so the open session paints immediately. A failure is one warning.
      void Promise.resolve(request(sessionId)).catch((error: unknown) => {
        warnLocalOnce(provider, error);
      });
    },

    searchAllRemote: async (query) => {
      const text = query.trim();
      const current = get().localSearch;
      if (!current || text === '') return;
      if (get().status !== 'connected' || !get().transport) {
        set({
          localSearch: {
            ...current,
            remote: { status: 'error', items: [], error: t('session.search.allOffline') },
          },
        });
        return;
      }
      const client = get().transport;
      if (!client) return;
      set({
        localSearch: {
          ...current,
          remote: { status: 'searching', items: [], error: null },
        },
      });
      try {
        // The service's own search. **No local write**: 「联网搜索全部」 must not
        // grow the on-demand index — the card's whole point is "search the
        // subset locally, ask the service for everything else".
        const raw = await client.transport.request<unknown>(
          'GET',
          `/api/search?q=${encodeURIComponent(text)}&limit=${REMOTE_SEARCH_LIMIT}`,
        );
        const items = parseRemoteSearch(raw, REMOTE_SEARCH_LIMIT);
        set((state) =>
          state.localSearch
            ? {
                localSearch: {
                  ...state.localSearch,
                  remote: { status: 'ok', items, error: null },
                },
              }
            : {},
        );
      } catch (error) {
        // Never silent: the remote panel prints the reason (offline, 404, 500).
        set((state) =>
          state.localSearch
            ? {
                localSearch: {
                  ...state.localSearch,
                  remote: {
                    status: 'error',
                    items: [],
                    error: t('session.search.allFailed', { reason: errorMessage(error) }),
                  },
                },
              }
            : {},
        );
      }
    },

    /** T731 — 只摆骨架文案；连接本身由既有的 `connectLive` 重建。 */
    setSwitchTarget: (label) => set({ switchTarget: label }),

    primeLocalSummaries: async () => {
      const state = get();
      const rows = state.sessionOrder
        .map((id) => state.sessions[id])
        .filter((row): row is Session => Boolean(row));
      await syncSummaryPage(rows);
    },

    reconcileLocalSessions: async () => {
      // T656 — 「DB 打开后对账」: the local layer only exists after `/api/info`
      // (the database name is derived from `server_id`), so the first paint ran
      // on the snapshot. This is the reconcile half: read the database for this
      // scope, merge it by `updated_at` (never rolling a newer row back), and
      // persist the result. Local read only — it adds no network request, and
      // the network page keeps its own merge.
      if (localRead()) await fillSessionsFromLocal();
      persistSessionSnapshot(get());
    },

    pruneLocalBodies: async () => {
      const provider = localRead();
      if (!provider?.evictBodies) return 0;
      let evicted: string[] = [];
      try {
        // T655/T677: one assembly for both settings (retention + cache cap),
        // read once each. Fields the user has not set are left out, so the
        // layer's own (boot-injected) value stands. The same function feeds the
        // boot policy in `App.tsx` — one code path, no drift.
        const policy = syncPolicyInput();
        const report = await provider.evictBodies(
          policy.retentionMonths !== undefined || policy.maxBytes !== undefined
            ? { policy }
            : undefined,
        );
        evicted = Array.isArray(report?.evicted) ? report.evicted : [];
      } catch (error) {
        warnLocalOnce(provider, error);
        return 0;
      }
      // 淘汰后 `historyLoaded` 必须被重置：否则下次打开会认为正文还在，跳过
      // `hydrate`，屏幕上就是一场「已加载但没有消息」的空会话。消息仍在内存
      // 里保留（不把正在读的对话瞬间清空），重新打开时由 hydrate 补齐，按 id
      // 合并因此不会出现重复行。
      if (evicted.length > 0) {
        set((state) => {
          const historyLoaded = { ...state.historyLoaded };
          const history = { ...state.history };
          for (const id of evicted) {
            delete historyLoaded[id];
            delete history[id];
          }
          return { historyLoaded, history };
        });
      }
      await get().refreshLocalSync();
      return evicted.length;
    },

    setLocalRetention: async (value) => {
      const saved = saveRetention(value);
      if (!saved.ok) return { ok: false, reason: saved.reason, minimum: saved.minimum };
      // Take effect immediately: one purge with the new number. Nothing is
      // restarted, so the open transcript and the local connection stay as
      // they are; only bodies past the new cutoff go (they refill on reopen).
      await get().pruneLocalBodies();
      return { ok: true, retention: saved.retention };
    },

    setLocalCacheCap: async (value) => {
      // Reject before anything is written: the settings page renders the floor
      // and the previous cap stays in force.
      const parsed = parseCacheCap(value);
      if (!parsed.ok) return { ok: false, reason: parsed.reason, minimum: parsed.minimum };
      saveCacheCap(parsed.mib);
      // Same immediate-effect contract as retention: one purge with the new
      // cap, no reload and no database reopen.
      await get().pruneLocalBodies();
      return { ok: true, mib: parsed.mib };
    },

    refreshSessions: async (options) => {
      // Local read path (default on): paint what the database already has
      // before — and without waiting for — the network. An empty local database
      // writes nothing, so a first install still shows the network list exactly
      // as before. The synchronous `localRead()` guard matters: with no layer
      // booted (kill switch, tests, first tick) this action keeps its old tick
      // ordering and issues its request immediately.
      if (localRead()) await fillSessionsFromLocal();
      const transport = get().transport;
      if (!transport) return;
      // T727 / T758: the scope this request will carry — the `(project, agent)`
      // **pair**, captured before the await so the post-await checks compare
      // against the same scope. `answered` is where `listScoped` reports the
      // scope it actually answered with (a `404 project_not_found` /
      // `unknown_agent` fallback moves it), so the check below never throws away
      // the page that replaced the pick it just forgot.
      const answered: SessionListScope = listScope(get());
      const listVersion = get().pinVersion;
      try {
        const sessions = await requests.run((signal) =>
          listScoped(
            { limit: SESSION_PAGE, before: null, signal, cache: options?.cache },
            undefined,
            answered,
          ),
        );
        if (get().transport !== transport) return;
        // T758 ③: a page that belongs to another scope never lands (`requests
        // .abortAll()` is the first line of defence; this is the one that also
        // holds when the read was already past the abort point).
        if (listScopeKey(get()) !== scopeKeyOf(answered)) return;
        // The scope the page belongs to — the one the pruning below applies.
        const pageScope: SessionListScope = { ...answered };
        const { sessionOrder } = indexSessions(sessions);
        const paging = sessionPageState(sessions);
        // A refresh is a *merge*, not a reset: a session created by an event
        // while the read was in flight (or a newer title from the event stream)
        // must not be rolled back by a response that started earlier.
        set((current) => {
          // Contract §32: `applyPinPage` owns the pin rules. A response that
          // started before a local pin/unpin keeps the local block and that
          // row's `pinned_at` (R2/R3); an absent `pinned` never clears it (R1);
          // a version-equal response still applies an unpin made elsewhere.
          const { sessions: merged, pinnedIds } = foldPinPage(
            { sessions: current.sessions, pinnedIds: current.pinnedIds },
            sessions,
            listVersion,
            current.pinVersion,
          );
          const pageIds = new Set(sessionOrder);
          const head = sessionOrder[0];
          const headAt = head ? (merged[head]?.updated_at ?? '') : '';
          const locals = current.sessionOrder.filter((id) => !pageIds.has(id) && merged[id]);
          const newer = locals.filter((id) => headAt && (merged[id]?.updated_at ?? '') >= headAt);
          const older = locals.filter((id) => !newer.includes(id));
          const order = [...newer, ...sessionOrder, ...older];
          const active = current.activeSessionId;
          // T758 ②: the first page settles the scope, so the list is made to
          // match it **now** — the merge above is only allowed to keep rows of
          // this scope (`locals` used to keep any row the page omitted, which is
          // how a foreign row survived until the next filter change). The open
          // conversation's row is retained (its chat keeps its header) but it is
          // dropped from the lit order unless it belongs here.
          const kept = pruneListToScope(
            { sessions: merged, sessionOrder: order, pinnedIds },
            pageScope,
            { retainRow: active ?? null },
          );
          return {
            sessions: kept.sessions,
            sessionOrder: kept.sessionOrder,
            pinnedIds: kept.pinnedIds,
            activeSessionId: active && kept.sessions[active] ? active : kept.sessionOrder[0],
            sessionHasMore: paging.hasMore,
            sessionCursor: paging.cursor,
            // Covers the reconnect rebuild and the post-filter read: once this
            // first page answered, an empty list is a real 「还没有会话」.
            sessionsHydrated: true,
          };
        });
        // T656: keep the snapshot in step with the accepted page.
        persistSessionSnapshot(get());
        // T654: **summary sync only** — this page's rows are written locally,
        // and no transcript is pulled here. `selectSession` is the only trigger
        // for a body.
        await syncSummaryPage(sessions);
        // T727: a complete round trip is also the evidence that decides which
        // local rows of this agent are gone. Runs strictly after the summaries
        // landed, so a row this page listed is already `live` when we look.
        await reconcilePageScope({ scope: pageScope, page: sessions, transport, firstPage: true });
        void get().refreshLocalSync();
      } catch (error) {
        if (isAbortError(error)) return;
        // A failed first page settles the flag too: the inline toast says what
        // went wrong, and the list must not spin forever behind it.
        set({ sessionsHydrated: true });
        // Background calibration reads (`silent`) fail quietly: the row the user
        // is looking at was already inserted, so a toast would report a problem
        // they cannot see.
        if (!options?.silent) get().notify(`刷新会话失败：${errorMessage(error)}`, 'error');
      }
    },

    loadMoreSessions: async () => {
      const state = get();
      const transport = state.transport;
      if (!transport || !state.sessionHasMore || state.loadingMoreSessions || !state.visible)
        return;
      const cursor = state.sessionCursor;
      // T727 / T758: same capture-before-await as `refreshSessions` — the whole
      // `(project, agent)` pair, and `answered` for the same reason (a fallback
      // inside `listScoped` moves the scope the page belongs to).
      const scope: SessionListScope = listScope(state);
      const listVersion = state.pinVersion;
      set({ loadingMoreSessions: true, sessionLoadError: null });
      try {
        const page = await requests.run((signal) =>
          listScoped({ limit: SESSION_PAGE, before: cursor, signal }, undefined, scope),
        );
        if (get().transport !== transport) return;
        // T758 ③: an older page of the previous scope must not be appended to
        // this one's list (it would mix two scopes row by row).
        if (listScopeKey(get()) !== scopeKeyOf(scope)) {
          set({ loadingMoreSessions: false });
          return;
        }
        const { sessionOrder: incoming } = indexSessions(page);
        const known = new Set(get().sessionOrder);
        // De-duplicate by id: an event may have inserted a row between pages,
        // and a service that ignores `before` answers with a page we already
        // have. Either way the list must never show a row twice.
        const fresh = incoming.filter((id) => !known.has(id));
        const paging = sessionPageState(page);
        set((current) => {
          // Contract §32: same fold as `refreshSessions`. An older page that
          // started before a local pin/unpin cannot replace the block or clear
          // the row's `pinned_at`; an absent `pinned` leaves the block alone.
          const { sessions, pinnedIds } = foldPinPage(
            { sessions: current.sessions, pinnedIds: current.pinnedIds },
            page,
            listVersion,
            current.pinVersion,
          );
          return {
            sessions,
            sessionOrder: [...current.sessionOrder, ...fresh],
            pinnedIds,
            loadingMoreSessions: false,
            sessionLoadError: null,
            // Nothing new ⇒ the end, even when the page looked full (older
            // service looping on the first page). Otherwise follow the cursor.
            sessionHasMore: fresh.length > 0 && paging.hasMore,
            sessionCursor: fresh.length ? paging.cursor : null,
          };
        });
        // T656: the second page is part of what the user now knows.
        persistSessionSnapshot(get());
        // T654: one page per scroll = one adjacent page of summaries. This is
        // the whole prefetch budget (`SyncPolicy.prefetchPages: 1`); nothing
        // chains a second page here, which is why scrolling page 2 can never
        // pull page 3 on its own.
        await syncSummaryPage(page);
        // T727: the last page is the other half of "the scope came back whole".
        // `scopeRoundTripComplete` re-checks the raw wire `hasMore`, so a middle
        // page (or one the service answered by looping) can never demote.
        await reconcilePageScope({ scope, page, transport, firstPage: false });
      } catch (error) {
        if (isAbortError(error)) {
          set({ loadingMoreSessions: false });
          return;
        }
        // No toast: the list owns an inline retry row (keeps the reading
        // position and says what failed where the user is looking).
        set({
          loadingMoreSessions: false,
          sessionLoadError: errorMessage(error),
        });
      }
    },

    newSession: async (title, agent) => {
      const transport = get().transport;
      if (!transport) return;
      // T818: the entry is gated by `sessions.create`. The UI hides the buttons,
      // and this guard keeps a stale command path (`/new`, an auto-run callback)
      // from sending a POST that could only answer 403.
      if (
        !canCreateSession(get().server?.capabilities, get().server?.effective, get().connectionMode)
      ) {
        get().notify(t('session.create.denied'), 'error');
        return;
      }
      // ADR-0006 + T818: the picker's current row wins. The built-in engine is
      // named `nini` on a multi-agent daemon (the accepted alias); on a single
      // daemon no `agent` field is sent at all (the pre-T812 request stays
      // byte-identical). A synthesised row on an older daemon sends nothing.
      const multi = isMultiAgent(get().server?.capabilities);
      const choice = selectedEngineChoice(
        engineChoices(get().agents, get().server),
        agent ?? get().agentSelection,
      );
      const bound = choice
        ? choice.core
          ? multi
            ? choice.id || 'nini'
            : undefined
          : choice.id
        : multi
          ? (defaultAgentId(get().agents) ?? undefined)
          : undefined;
      // Contract §3.1: a picked project files the new session under it. The
      // body then carries `project` **and no `cwd`** — the daemon fills the
      // project root itself, so `project_id`/`path` are its answer, not ours.
      // 全部项目 (and any daemon without `projects.list`) keeps today's body.
      const project = createProjectValue({
        capabilities: get().server?.capabilities,
        effective: get().server?.effective,
        transport: get().connectionMode,
        selectedProject: get().selectedProject,
        unsupported: createProjectUnsupported,
      });
      const body = {
        title: title?.trim() || undefined,
        ...(bound ? { agent: bound } : {}),
        ...(project ? { project } : {}),
      };
      let session: Session;
      /** Whether the session the service answered is actually filed (see below). */
      let filed = Boolean(project);
      try {
        session = await createSessionForAgent(transport, body);
      } catch (error) {
        if (project && isProjectsUnsupported(error)) {
          // The picker rendered (`projects.list`) but create has no `project`
          // yet. Remember it for this connection, say what happened, and retry
          // the pre-project request once so the user still gets a session.
          createProjectUnsupported = true;
          get().notify(t('project.create.unsupported'), 'info');
          try {
            session = await createSessionForAgent(transport, {
              title: body.title,
              ...(bound ? { agent: bound } : {}),
            });
          } catch (retryError) {
            const authUrl = authUrlFromError(retryError);
            if (authUrl) {
              get().notify(t('agents.auth.createFailed'), 'error', authUrl);
              return;
            }
            get().notify(`新建会话失败：${errorMessage(retryError)}`, 'error');
            return;
          }
          filed = false;
        } else {
          // The agent refused because it still needs a browser login: the
          // bridge now fails `session/new` fast and carries the URL, so show
          // the link instead of a spinner-then-generic-error.
          const authUrl = authUrlFromError(error);
          if (authUrl) {
            get().notify(t('agents.auth.createFailed'), 'error', authUrl);
            return;
          }
          // T1217: a §43 capability refusal (e.g. `sessions.create`) names the
          // capability the host has to enable — say that, not the HTTP status.
          const denied = permissionDeniedFromError(error);
          if (denied) {
            get().notify(`${denied.title} · ${denied.body}`, 'error');
            return;
          }
          // `422 cwd_outside_project` / `404 project_not_found` were refused
          // before anything was written: say it in place of the HTTP status and
          // do not touch the list.
          const copy = project ? createProjectFailureCopy(error) : null;
          get().notify(copy ?? `新建会话失败：${errorMessage(error)}`, 'error');
          return;
        }
      }
      set((state) => ({
        sessions: { ...state.sessions, [session.id]: session },
        sessionOrder: [session.id, ...state.sessionOrder.filter((item) => item !== session.id)],
        activeSessionId: session.id,
        historyLoaded: { ...state.historyLoaded, [session.id]: true },
      }));
      // T656: a new session is part of the row list the next cold frame paints.
      persistSessionSnapshot(get());
      // Same flow on every surface: **insert the response row, then calibrate in
      // the background.** The row above is visible immediately (no flash, no
      // scroll jump); a filed create under an active filter then re-reads the
      // scoped first page *without blocking* and *silently* — the refresh is a
      // merge (it never drops or reorders the row we just inserted), and a
      // failure is not worth a toast because the user already has a working new
      // session. 全部项目 / the 501 fallback (`filed === false`) send nothing.
      if (filed) void get().refreshSessions({ cache: false, silent: true });
      // A brand-new conversation is a new git context too.
      void get().syncGitToSession(session.id);
    },

    deleteSession: async (id) => {
      const transport = get().transport;
      if (!transport) return { ok: false, code: 'offline', message: '未连接' };
      // Snapshot the list *before* the request: by the time it resolves the
      // `session.deleted` event may already have removed the row, and the row
      // that followed the deleted one is what the console should open next.
      const before = get();
      const wasActive = before.activeSessionId === id;
      const previousSession = before.sessions[id];
      // Local first: a **tombstone**, never a physical delete. If the service
      // refuses, `rejectWrite` puts the row back; the user is told inline by the
      // dialog's failure result.
      if (previousSession) {
        await enqueueSessionLocal({
          kind: 'delete',
          id,
          base: previousSession,
          doc: { ...previousSession, deleted: 1 } as unknown as Session,
          payload: {},
        });
      }
      try {
        await transport.deleteSession(id);
      } catch (error) {
        // A 404 is success: another client deleted it, or a retry after a lost
        // response. Anything else is a real failure the dialog reports inline.
        if (!isSessionGoneError(error)) {
          if (previousSession) rejectSessionLocal(id, error);
          return { ok: false, code: errorCodeOf(error), message: errorMessage(error) };
        }
      }
      const state = get();
      // The tombstone is the truth now; settle the intent.
      if (previousSession) ackSessionLocal(id);
      const patch = forgetSession(state, id);
      const remaining = patch.sessionOrder ?? state.sessionOrder;
      // `forgetSession` already picked the follower when the deleted id was the
      // open one (also covers the event landing before this response).
      const nextActive = wasActive
        ? (patch.activeSessionId ?? remaining[0])
        : state.activeSessionId;
      set({ ...patch, activeSessionId: nextActive });
      // T696: a deleted session's clock / error / pending highlight go with it.
      resetFirstFrame(id);
      if (get().pendingSessionId === id) set({ pendingSessionId: undefined });
      // T656: a deleted row must not come back from the snapshot on reload.
      persistSessionSnapshot(get());
      // Opening the following session hydrates its newest page; deleting the
      // last one leaves the console on the empty state.
      if (wasActive && nextActive && !get().historyLoaded[nextActive]) {
        void get().selectSession(nextActive);
      }
      return { ok: true };
    },

    setSessionPinned: async (id, pinned) => {
      const transport = get().transport;
      const before = get();
      const previousSession = before.sessions[id];
      if (!transport || !previousSession) return false;
      const previous = { sessions: before.sessions, pinnedIds: before.pinnedIds };
      // Optimistic: the row moves now (pin ⇒ front of the block, unpin ⇒ back
      // into the timeline at its `updated_at` slot).
      const optimistic = applyPinIntent(previous, id, pinned ? new Date().toISOString() : null);
      set({
        sessions: optimistic.sessions,
        pinnedIds: optimistic.pinnedIds,
        // A local intent now; any list response already in flight is stale for
        // pinning and must not overwrite this (R2/R3).
        pinVersion: before.pinVersion + 1,
        sessionOrder: pinned
          ? before.sessionOrder
          : insertByUpdatedAt(before.sessionOrder, optimistic.sessions, id),
      });
      // Local first: the row is already where the user asked for it.
      await enqueueSessionLocal({
        kind: 'pin',
        id,
        base: previousSession,
        doc: optimistic.sessions[id] ?? previousSession,
        payload: { pinned },
      });
      try {
        const raw = await transport.transport.request<unknown>(
          pinned ? 'POST' : 'DELETE',
          `/api/sessions/${encodeURIComponent(id)}/pin`,
          pinned ? {} : undefined,
        );
        if (get().transport !== transport) return false;
        // The service acknowledges with the authoritative row (`pinned_at` is
        // its own instant — a re-pin keeps the first one).
        const session = parseSession(rec(raw).session, id);
        if (session) {
          set((state) => {
            const lists = applyPinIntent(
              { sessions: { ...state.sessions, [id]: session }, pinnedIds: state.pinnedIds },
              id,
              session.pinned_at ?? null,
            );
            return {
              sessions: lists.sessions,
              pinnedIds: lists.pinnedIds,
              // The acknowledgement is another authoritative pin change: bump
              // again so a page that started between the two stays stale.
              pinVersion: state.pinVersion + 1,
              sessionOrder: lists.pinnedIds.includes(id)
                ? state.sessionOrder
                : insertByUpdatedAt(state.sessionOrder, lists.sessions, id),
            };
          });
        }
        ackSessionLocal(id, session);
        // T656: pin/unpin is part of the row list the next cold frame paints.
        persistSessionSnapshot(get());
        get().notify(
          t(pinned ? 'session.pinDone' : 'session.unpinDone', { title: previousSession.title }),
          'success',
        );
        return true;
      } catch (error) {
        if (isAbortError(error)) return false;
        // Roll back just this row (other rows may have changed meanwhile).
        set((state) => {
          const sessions = { ...state.sessions };
          sessions[id] = previousSession;
          return { sessions, pinnedIds: previous.pinnedIds };
        });
        rejectSessionLocal(id, error);
        get().notify(
          t(pinned ? 'session.pinFailed' : 'session.unpinFailed', {
            message: errorMessage(error),
          }),
          'error',
        );
        return false;
      }
    },

    renameSession: async (id, title) => {
      const transport = get().transport;
      const clean = normalizeSessionTitle(title);
      const before = get();
      const previousSession = before.sessions[id];
      // A blank / oversized title never reaches the wire: the dialog disables
      // 保存, and this guard also covers Enter and a stale caller.
      if (clean === null) return { ok: false, code: 'invalid_title' };
      if (!transport || !previousSession) return { ok: false, code: 'offline' };
      if ((previousSession.title ?? '') === clean) return { ok: true };
      // Optimistic: the new title shows now; `updated_at` is untouched, so the
      // row keeps its slot in the timeline and in the pin block.
      const optimisticSession = withSessionTitle(previousSession, clean);
      set((state) => ({
        sessions: { ...state.sessions, [id]: optimisticSession },
      }));
      // Local first: the title (and its intent) survives a reload.
      await enqueueSessionLocal({
        kind: 'rename',
        id,
        base: previousSession,
        doc: optimisticSession,
        payload: { title: clean },
      });
      try {
        const confirmed = await renameSessionOnServer(transport, id, clean);
        if (get().transport !== transport) {
          set((state) => ({ sessions: { ...state.sessions, [id]: previousSession } }));
          rejectSessionLocal(id, 'stale');
          return { ok: false, code: 'stale' };
        }
        const session = confirmed ? parseSession(confirmed, id) : null;
        if (session) {
          // The acknowledgement is the authoritative row (the service strips and
          // may normalise); merge it so the console shows exactly what it stored.
          set((state) => ({ sessions: { ...state.sessions, [id]: session } }));
        }
        ackSessionLocal(id, session);
        // T656: rename is part of the row list the next cold frame paints.
        persistSessionSnapshot(get());
        get().notify(t('session.renameDone', { title: session?.title ?? clean }), 'success');
        return { ok: true };
      } catch (error) {
        if (isAbortError(error)) return { ok: false, code: 'aborted' };
        // Roll back just this row (other rows may have changed meanwhile).
        set((state) => ({ sessions: { ...state.sessions, [id]: previousSession } }));
        rejectSessionLocal(id, error);
        const message = renameFailureMessage(error);
        get().notify(t('session.renameFailed', { message }), 'error');
        return { ok: false, code: errorCodeOf(error), message };
      }
    },

    loadQueue: async (sessionId) => {
      const transport = get().transport;
      const id = sessionId ?? get().activeSessionId;
      if (!transport || !id || !get().visible) return;
      try {
        const raw = await requests.run((signal) =>
          transport.transport.request<unknown>(
            'GET',
            `/api/sessions/${encodeURIComponent(id)}/queue`,
            undefined,
            { cache: false, signal },
          ),
        );
        if (get().transport !== transport) return;
        set((state) => ({
          queues: { ...state.queues, [id]: parseQueueItems(raw) },
        }));
      } catch {
        // An older service (404) or a transient failure: keep whatever events
        // already told us. Restoring the bar is best-effort by contract.
      }
    },

    startConsoleLive: () => set({ consoleLive: true, consoleLog: EMPTY_CONSOLE_LOG }),

    stopConsoleLive: () => set({ consoleLive: false, consoleLog: undefined }),

    seedConsoleLog: (items, sessionId) =>
      set((current) => ({
        consoleLog: mergeItems(current.consoleLog ?? EMPTY_CONSOLE_LOG, items, sessionId),
      })),

    loadJobs: async (sessionId, options) => {
      const transport = get().transport;
      if (!transport || !sessionId) return;
      const state = get();
      // Hidden page: a background row nobody can read is not worth a request.
      if (!state.visible) return;
      // Old daemon / adapter: no `shell.background`, so no request at all.
      if (!hasShellBackground(state.server?.capabilities)) return;
      if (!options?.force && state.jobsLoaded[sessionId]) return;
      // One request per session in flight: the three triggers can overlap.
      if (jobsInFlight.has(sessionId)) return;
      jobsInFlight.add(sessionId);
      try {
        const raw = await requests.run((signal) =>
          transport.transport.request<unknown>(
            'GET',
            `/api/shell/jobs?session=${encodeURIComponent(sessionId)}`,
            undefined,
            { cache: false, signal },
          ),
        );
        if (get().transport !== transport) return;
        set((current) => ({
          jobs: { ...current.jobs, [sessionId]: parseShellJobs(raw) },
          jobsLoaded: { ...current.jobsLoaded, [sessionId]: true },
        }));
      } catch (error) {
        // Auxiliary row: a failure leaves the transcript exactly as it was and
        // never toasts. Not marking `jobsLoaded` lets the next trigger retry.
        if (isAbortError(error)) return;
      } finally {
        jobsInFlight.delete(sessionId);
      }
    },

    promoteQueueItem: async (sessionId, queueId) => {
      const transport = get().transport;
      if (!transport) return;
      /** Drop the optimistic row (the service said it does not own it). */
      const dropLocalRow = (): void =>
        set((state) => ({
          queues: {
            ...state.queues,
            [sessionId]: normalizeQueue(
              (state.queues[sessionId] ?? []).filter((entry) => entry.queue_id !== queueId),
            ),
          },
        }));
      try {
        const raw = await transport.transport.request<unknown>(
          'POST',
          `/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queueId)}/promote`,
          {},
        );
        if (get().transport !== transport) return;
        // The service answers `{ok, position, items:[queue_id…]}` — only the new
        // order, so reorder what we hold. A body without `items` re-reads.
        const items = (raw as { items?: unknown } | null)?.items;
        const local = get().queues[sessionId] ?? [];
        const next = applyQueueOrder(local, items);
        if (!next) {
          // No order in the response (older service): the read is the only way
          // to learn where the row landed.
          await get().loadQueue(sessionId);
          return;
        }
        set((state) => ({ queues: { ...state.queues, [sessionId]: next } }));
        // A body that does not name exactly the rows we hold cannot be the whole
        // truth (another client dropped or added one meanwhile): reconcile
        // instead of keeping a row the service already forgot.
        const ids = Array.isArray(items)
          ? items.filter((id): id is string => typeof id === 'string')
          : null;
        const aligned =
          ids !== null &&
          ids.length === local.length &&
          ids.every((id) => local.some((entry) => entry.queue_id === id));
        if (!aligned) {
          await get().loadQueue(sessionId);
          return;
        }
        if (ids.length > 1) {
          get().notify(t('queue.promoted'), 'info');
        }
      } catch (error) {
        if (isAbortError(error)) return;
        // A 404 means the row is **already gone**: the FIFO is daemon memory, so
        // a restart emptied it and this tab was holding a ghost. Promoting a row
        // nobody owns already has the outcome the user wanted (it is not behind
        // anything), so drop it, reconcile and never paint `queue.promoteFailed`.
        if (isQueueItemGone(error)) {
          if (get().transport !== transport) return;
          dropLocalRow();
          await get().loadQueue(sessionId);
          get().notify(t('queue.promoteGone'), 'info');
          return;
        }
        get().notify(t('queue.promoteFailed', { message: errorMessage(error) }), 'error');
      }
    },

    removeQueueItem: async (sessionId, queueId) => {
      const transport = get().transport;
      if (!transport) return;
      /** Drop the optimistic row (the service said yes, or said it was gone). */
      const dropLocalRow = (): void =>
        set((state) => ({
          queues: {
            ...state.queues,
            [sessionId]: normalizeQueue(
              (state.queues[sessionId] ?? []).filter((entry) => entry.queue_id !== queueId),
            ),
          },
        }));
      try {
        await transport.transport.request<void>(
          'DELETE',
          `/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queueId)}`,
        );
        if (get().transport !== transport) return;
        dropLocalRow();
      } catch (error) {
        if (isAbortError(error)) return;
        // A 404 means the row is **already gone**: the daemon keeps the FIFO in
        // memory and a restart emptied it, so this tab was holding a ghost.
        // Dropping it locally and staying silent is the correct outcome —
        // `queue.removeFailed` would report a state the user already wanted.
        if (isQueueItemGone(error)) {
          if (get().transport !== transport) return;
          dropLocalRow();
          return;
        }
        get().notify(t('queue.removeFailed', { message: errorMessage(error) }), 'error');
      }
    },

    loadOlder: async (sessionId, options) => {
      const state = get();
      const transport = state.transport;
      const page = state.history[sessionId];
      const order = state.messages[sessionId] ?? [];
      if (!transport || !page?.hasMore || page.loading || order.length === 0) return 0;
      // The hidden-page gate protects background traffic; callers outside the
      // visible UI (tests, scripts) pass `force`. The chat itself only pages on
      // a real scroll near the top, so an idle open costs one snapshot.
      if (!state.visible && !options?.force) return 0;
      let cursor: string | number = page.oldestSeq ?? order[0];
      let knownOldest: number | null = page.oldestSeq;
      set({
        history: { ...get().history, [sessionId]: { ...page, loading: true } },
      });
      // T654 — one adjacent page per scroll: this request is `OLDER_PAGE`
      // messages and there is no loop/chained prefetch below (`SyncPolicy.
      // prefetchPages: 1`). Background sweeping history stays forbidden.
      try {
        if (knownOldest === null) {
          // P1 cold-start local hit: the local page carries `has_more` but the
          // package's `LocalSessionBundle` does not expose `oldest_seq`. Learn
          // the server's cursor with one snapshot read, then continue with the
          // same older-page request below — never use a message id as `before=`.
          const snap = await requests.run((signal) =>
            fetchSnapshotPage(transport, sessionId, INITIAL_PAGE, { signal }),
          );
          if (get().transport !== transport) return 0;
          if (!snap.snapshot || snap.history.oldestSeq === null) {
            set((current) => ({
              history: {
                ...current.history,
                [sessionId]: { ...page, hasMore: false, loading: false },
              },
            }));
            return 0;
          }
          const snapshot = snap.snapshot;
          knownOldest = snap.history.oldestSeq;
          cursor = knownOldest;
          set((current) => ({
            ...mergeHistory(current, sessionId, snapshot.messages, snapshot.parts),
            history: { ...current.history, [sessionId]: { ...snap.history, loading: true } },
          }));
        }
        const raw = await requests.run((signal) =>
          transport.transport.request<unknown>(
            'GET',
            `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${OLDER_PAGE}&before=${encodeURIComponent(
              String(cursor),
            )}`,
            undefined,
            { signal },
          ),
        );
        // A stale transport (user reconnected / switched machines) must not
        // splice another server's history into this one.
        if (get().transport !== transport) return 0;
        const older = parseMessagePage(raw);
        if (older.messages.length > 0) {
          set((current) => withOlderPage(current, sessionId, older));
        } else {
          set((current) => ({
            history: {
              ...current.history,
              [sessionId]: { hasMore: false, oldestSeq: knownOldest, loading: false },
            },
          }));
        }
        return older.messages.length;
      } catch (error) {
        set((current) => ({
          history: {
            ...current.history,
            [sessionId]: { ...page, loading: false },
          },
        }));
        if (isAbortError(error)) return 0;
        get().notify(`加载更早的消息失败：${errorMessage(error)}`, 'error');
        return 0;
      }
    },

    sendPrompt: async (text, attachments, options) => {
      const state = get();
      const id = state.activeSessionId;
      const transport = state.transport;
      const trimmed = text.trim();
      const images = attachments?.filter((item) => item && item.type === 'image') ?? [];
      // Only-image turns are valid: trim may empty the text but the attachment
      // still has to reach the service.
      if (!id || !transport || (!trimmed && images.length === 0)) return 'failed';
      // §34: `options.continuation` is deliberately *not* forwarded — it only
      // tells the UI this send answers a checkpoint pause. `options.delivery`
      // is the §36 dimension; it stays `undefined` when the runtime lacks the
      // capability, which keeps the request body byte-identical to today's.
      return sendTo(
        id,
        trimmed,
        transport,
        images.length > 0 ? images : undefined,
        options?.priority === true,
        options?.delivery,
      );
    },

    retractSteer: (messageId, mode = 'withdraw') => {
      const state = get();
      const message = state.messageById[messageId];
      if (!message) return '';
      const text = (state.parts[messageId] ?? [])
        .map((partId) => state.partById[partId])
        .filter((part): part is Part => Boolean(part) && part.type === 'text')
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('');
      // Local-only semantic (ADR-0007 stage 3 defines no client retract verb):
      // hide the chip, refill the draft, and remember the id so a late
      // `message.updated` cannot resurrect it. The server still owns the row.
      set({
        steerRetracted: { ...(state.steerRetracted ?? {}), [messageId]: true },
        draftRefill: { sessionId: message.session, text, nonce: Date.now() },
      });
      if (mode === 'switch') {
        const queued = message.data?.steer_state === 'queued';
        get().notify(t(queued ? 'steer.hint.switchSteered' : 'steer.hint.switchQueued'), 'info');
      }
      return text;
    },

    retryOutbound: async (messageId) => {
      const state = get();
      const entry = state.outbound[messageId];
      const transport = state.transport;
      // Only a `failed` row is retryable; a second click while the retry is in
      // flight (`sending`) is a no-op, not a duplicate request.
      if (!entry || entry.status !== 'failed' || !transport) return 'failed';
      if (state.sending[entry.session] === true) return 'failed';
      return sendTo(entry.session, entry.text, transport, entry.attachments, false, undefined, {
        clientRequestId: entry.clientRequestId,
        localId: entry.id,
      });
    },

    retryBlockedSend: async () => {
      const notice = get().busyNotice;
      const transport = get().transport;
      set({ busyNotice: null });
      if (!notice || !transport) return;
      try {
        // The action is "中止后重发": cancel whatever is running, then send the
        // draft that was refused. A failed abort (nothing running) is harmless.
        await transport.abort(notice.sessionId);
      } catch (error) {
        if (!isAbortError(error)) {
          get().notify(`中止失败：${errorMessage(error)}`, 'error');
          return;
        }
      }
      await sendTo(notice.sessionId, notice.text, transport, notice.attachments);
    },

    dismissBusy: () => set({ busyNotice: null }),

    dismissImageNotice: () => set({ imageNotice: null }),

    abort: async (options) => {
      const id = get().activeSessionId;
      const transport = get().transport;
      if (!id || !transport) return;
      // 还没真正开回合（请求态 → 回合态的空窗）时按了停止：不会有 `turn.finished`
      // 到达，本地必须自己收尾，否则按钮卡在「■」。
      const wasPending = get().pendingTurn?.[id] === true;
      try {
        await transport.abort(id);
      } catch (error) {
        // 404 / 409：服务端此刻没有可中止的回合 —— 用户要的结果已经达成，
        // 不弹「中断失败」（否则一次「提前停止」会被报成错误）。
        if (!turnAlreadyStopped(error)) {
          get().notify(`中断失败：${errorMessage(error)}`, 'error');
          return;
        }
      }
      // 在 `await` 期间 `turn.started` 可能已经接手：只有**仍然**处于 pending
      // 才说明这轮根本没跑起来，可以安全地把状态收回 idle。
      if (wasPending && get().pendingTurn?.[id] === true) {
        releasePendingTurn(id);
        const current = get().sessions[id];
        set({
          // 请求态 / 回合态一起收：这轮从来没跑起来，不会有 `turn.finished`。
          sending: { ...get().sending, [id]: false },
          ...(current && current.status === 'running'
            ? { sessions: { ...get().sessions, [id]: { ...current, status: 'idle' } } }
            : {}),
        });
        if (!options?.silent) get().notify('已取消本轮请求', 'info');
        return;
      }
      if (!options?.silent) get().notify('已请求中断当前回合', 'info');
      // §28.5: abort clears the FIFO. The service broadcasts
      // `queue.cleared{reason:"abort"}` (seq-ordered), which empties the strip.
    },

    compactSession: async (sessionId, keep) => {
      const transport = get().transport;
      if (!transport) throw new NiniApiError(0, 'offline', '还没有连接到 service');
      const raw = await transport.transport.request<unknown>(
        'POST',
        compactPath(sessionId),
        compactRequestBody(keep),
      );
      const result = parseCompactResult(raw);
      if (!result) throw new NiniApiError(500, 'bad_payload', 'service 返回了无法解析的压缩结果');
      return result;
    },

    refreshSessionSnapshot: async (sessionId, options) => {
      const transport = get().transport;
      if (!transport) return;
      try {
        const page = await requests.run((signal) =>
          fetchSnapshotPage(transport, sessionId, INITIAL_PAGE, { signal, cache: false }),
        );
        if (get().transport !== transport || !page.snapshot) return;
        const snapshot = page.snapshot;
        // A snapshot row omits `compaction`; keep the row's known one (list /
        // detail / `context.compacted`) instead of erasing the divider.
        const next = preserveCompaction(snapshot.session, get().sessions[sessionId]);
        // A live `/compact` knows how many messages it folded; the session row
        // does not (API §24.4). Keep that number attached to the refreshed
        // `compaction` so the transcript divider can state it until the page is
        // reloaded — never turn `count` (compaction runs) into a message count.
        const dropped = options?.droppedMessages ?? 0;
        const compaction = parseCompaction(next.compaction);
        const base =
          compaction && dropped > 0
            ? { ...next, compaction: { ...compaction, dropped_messages: dropped } }
            : next;
        const session = preserveRunningOnStaleSnapshot(
          base,
          get().sessions[sessionId],
          snapshot.last_seq,
          get().lastSeq,
        );
        set({
          ...mergeHistory(get(), sessionId, snapshot.messages, snapshot.parts),
          sessions: { ...get().sessions, [session.id]: session },
          history: { ...get().history, [sessionId]: page.history },
        });
      } catch {
        // Silent: the compaction already succeeded, and the next event / reopen
        // reads the same state. A failed refresh must not undo the toast.
        return;
      }
    },

    resolvePermission: async (id, decision, options) => {
      const transport = get().transport;
      if (!transport) return;
      set((state) => ({
        permissions: state.permissions.map((entry) =>
          entry.request.id === id ? { ...entry, submitting: true } : entry,
        ),
      }));
      try {
        // §23: go straight through the transport seam because the SDK helper
        // only speaks `{decision}`. `buildPermissionBody` is the single place
        // that decides whether a scope/tool may go on the wire (invalid scope ⇒
        // omitted, never sent), so the UI cannot make the service answer 422.
        const body = buildPermissionBody(decision, options?.scope ?? 'once', options?.tool);
        await transport.transport.request<void>(
          'POST',
          `/api/permissions/${encodeURIComponent(id)}`,
          body,
        );
      } catch (error) {
        set((state) => ({
          permissions: state.permissions.map((entry) =>
            entry.request.id === id ? { ...entry, submitting: false } : entry,
          ),
        }));
        get().notify(`提交审批失败：${errorMessage(error)}`, 'error');
      }
    },

    submitQuestion: async (id, answers) => {
      const transport = get().transport;
      if (!transport) return;
      set((state) => ({
        questions: state.questions.map((entry) =>
          entry.request.id === id ? { ...entry, submitting: true, error: undefined } : entry,
        ),
      }));
      try {
        // 契约 §3：`{answers, by}`。`by` 是「谁答的」，Web 端固定 `web`；CLI /
        // 手机端各报各的，已答的卡片据此显示「已在其它设备回答」。
        const raw = await transport.transport.request<unknown>(
          'POST',
          `/api/questions/${encodeURIComponent(id)}`,
          { answers, by: 'web' },
        );
        if (get().transport !== transport) return;
        // 服务端返回的 `answers` 才是真相（幂等、先到先得）：别人先答了，这里
        // 拿到的就是别人那一份；绝不能拿自己刚发出去的那份去渲染。
        const resolution = parseQuestionSubmit(raw, id);
        set((state) => ({
          questions: resolution
            ? resolveQuestion(state.questions, id, resolution)
            : state.questions.map((entry) =>
                entry.request.id === id ? { ...entry, submitting: false } : entry,
              ),
        }));
      } catch (error) {
        if (get().transport !== transport) return;
        const failure = classifyQuestionError(error);
        // 失败**保留选择**：只挂一条可读错误，草稿在卡片自己的状态机里没动过。
        set((state) => ({
          questions: state.questions.map((entry) =>
            entry.request.id === id ? { ...entry, submitting: false, error: failure } : entry,
          ),
        }));
      }
    },

    refreshQuestions: async (sessionId) => {
      const transport = get().transport;
      if (!transport || !sessionId) return;
      // 能力位缺席（老 daemon）时一个请求都不发：老服务没有这条路由，也不该
      // 在它的 console 里出现任何决策卡 UI（契约 §4）。
      if (!hasQuestionCapability(get().server?.capabilities)) return;
      if (questionReadsInFlight.has(sessionId)) return;
      questionReadsInFlight.add(sessionId);
      try {
        const raw = await transport.transport.request<unknown>(
          'GET',
          `/api/questions?session=${encodeURIComponent(sessionId)}`,
        );
        if (get().transport !== transport) return;
        set((state) => ({
          questions: mergePendingQuestions(state.questions, parseQuestionList(raw)),
        }));
      } catch {
        // Silent: the card layer is additive. The `question.requested` frame
        // (and the next session switch) still deliver what is pending.
      } finally {
        questionReadsInFlight.delete(sessionId);
      }
    },

    expandQuestion: (id) => {
      const current = get().questionExpand;
      set({ questionExpand: { id, tick: (current?.tick ?? 0) + 1 } });
    },

    handleEvent: (event) => {
      // T822 ③：重建提示要分「用户正看着的实时缺口」与「后台维护」，这里记下
      // 最后一帧到达的时间（纯函数 `lib/resyncNotice.ts` 读它）。
      lastEventAt = Date.now();
      // §11.1 P0 影子数据层（片 6）：把**同一批**帧喂给影子层。默认关闭 ——
      // 开关未开时这里是一次 `if` 判断，不开库、不订阅、不排队；任何异常都在
      // `shadowBoot` 内部降级，绝不影响下面的 reducer 与渲染。
      publishShadowFrame(event);
      // 本地读数据层（片 1）：把**同一批**帧喂给生产库（`nini-client-*`）的
      // 物化层。默认开启；只有显式 off 才是零成本（`localTap` 一次判断）。
      // 未接上 sink 时帧在 `localTap` 里排队（最多 500），开库失败则在
      // `localBoot` 内部降级并清空，绝不影响 reducer 与渲染。
      publishLocalFrame(event);
      // 片 2：`session.*` 帧是服务端对本地意图的话。收到的帧把对应的
      // rename/pin/delete 从 outbox 里结掉，重连时不会再重放一条已经生效的意图。
      ackLocalFromEvent(event);
      // `/loop`（设计 §5）：运行态 chip 与转录分隔线的唯一来源。只合并
      // `loop.*` 帧，其它事件原样穿过（这里绝不按事件写会话切片）。
      useLoopStore.getState().applyEvent(event);
      // 2026-12-08：回合开始 / 结束是 `pendingTurn` 的交接点 —— 撤掉该会话的
      // 10 s 兜底定时器（状态由 reducer 在同一个 flush 里清掉）。只动这两个
      // 低频帧，绝不按事件写 store（React #185 的教训见 `EVENT_FLUSH_MS`）。
      if (
        (event.type === 'turn.started' || event.type === 'turn.finished') &&
        typeof event.session === 'string' &&
        event.session
      ) {
        const timer = pendingTurnTimers.get(event.session);
        if (timer !== undefined) {
          clearTimeout(timer);
          pendingTurnTimers.delete(event.session);
        }
      }
      // §5.1: `turn.finished` is when a background job's status most likely
      // moved (a command started or exited inside the turn). There is no shell
      // job frame on the stream, so this is one forced pull — gated by the
      // capability and deduped against a replayed frame by its `seq`.
      if (event.type === 'turn.finished' && typeof event.session === 'string' && event.session) {
        const seen = jobTurnSeen.get(event.session) ?? 0;
        if (event.seq > seen) {
          jobTurnSeen.set(event.session, event.seq);
          void get().loadJobs(event.session, { force: true });
        }
      }
      // ADR-0007 §4.3: a steer can only land at a step boundary. A pure-text
      // turn has none, so the service turns it into a queued prompt — the chip
      // changes, but a user watching the transcript sees "nothing happened".
      // Say it once per message id (a reconnect replays the same frame).
      // `discarded` is a **withdrawal** the user asked for: no toast.
      if (event.type === 'turn.steer_dropped') {
        const data = (event.data ?? {}) as {
          message_id?: unknown;
          outcome?: unknown;
          position?: unknown;
        };
        const messageId = typeof data.message_id === 'string' ? data.message_id : '';
        const queued = data.outcome !== 'discarded';
        if (messageId && queued && !steerDropToasted.has(messageId)) {
          steerDropToasted.add(messageId);
          // Bound the memory to this session's lifetime of steers.
          if (steerDropToasted.size > 200) steerDropToasted.clear();
          const position =
            typeof data.position === 'number' && data.position >= 1 ? data.position : null;
          get().notify(
            position === null
              ? t('steer.dropped.queuedAny')
              : t('steer.dropped.queued', { position }),
            'info',
          );
        }
      }
      // Never write the store once per event: a hot stream would interleave
      // store writes with React's commit/passive phases and trip React #185.
      // Buffer and fold into a single `set` (see `EVENT_FLUSH_MS` above).
      pending.push(event);
      if (pending.length >= EVENT_FLUSH_MAX) flushEvents();
      else scheduleFlush();
    },

    resync: async (options) => {
      const transport = get().transport;
      if (!transport || resyncing) return;
      resyncing = true;
      // Events buffered before the rebuild belong to the old cursor; the
      // snapshot cannot contain them, so drop them instead of applying twice.
      cancelFlush();
      // 重建期间没有事件流，兜底定时器也不该继续跑：清掉，避免陈旧清零。
      for (const timer of pendingTurnTimers.values()) clearTimeout(timer);
      pendingTurnTimers.clear();
      /**
       * T822 ③ 降噪：重建是**自动**发生的（掉线重连、后台恢复），把它当事故
       * 播报就是用户看到的那一串重复 toast。状态行（`statusDetail`）永远写；
       * toast 只在「用户正看着的实时缺口」且 10 分钟内没弹过时出现。
       * 注意：这里只决定**提示**，下面的重建一行都不少。
       */
      const nowMs = Date.now();
      const note = resyncNotice({
        nowMs,
        visible: get().visible,
        lastEventAt,
        resumedAt: lastResumeAt,
        lastToastAt: lastResyncToastAt,
      });
      if (note.toast) {
        lastResyncToastAt = nowMs;
        get().notify('事件流缺口超出补发上限，正在用快照重建', 'info');
      }
      // 宣告的 latest 只在重建开始时读一次（`options.since`），后面不再猜。
      const announced = typeof options?.since === 'number' ? options.since : null;
      // `close()` reports `disconnected` synchronously. Mark the rebuild as a
      // reconnect (not a fresh `connecting`): the shell must not treat it as a
      // lost connection and bounce the user to /connect, and a cold-start screen
      // must not replace the mounted console.
      get().stream?.close();
      set({
        stream: null,
        status: 'reconnecting',
        statusDetail: '正在用快照重建事件流',
        messages: {},
        messageById: {},
        parts: {},
        partById: {},
        historyLoaded: {},
        permissions: [],
        questions: [],
        policyNotices: [],
        turnKey: {},
        queues: {},
        pendingTurn: {},
        busyNotice: null,
        imageNotice: null,
        steerMeta: {},
        steerRetracted: {},
        breakLines: {},
        evicted: {},
        turnPhase: {},
        jobs: {},
        jobsLoaded: {},
      });
      try {
        const listVersion = get().pinVersion;
        const sessions = await requests.run((signal) =>
          listScoped({ limit: SESSION_PAGE, before: null, signal }),
        );
        if (get().transport !== transport) return;
        const { sessionOrder } = indexSessions(sessions);
        const folded = foldPinPage(
          { sessions: get().sessions, pinnedIds: get().pinnedIds },
          sessions,
          listVersion,
          get().pinVersion,
        );
        const index = folded.sessions;
        const current = get().activeSessionId;
        const active = current && index[current] ? current : sessionOrder[0];
        const paging = sessionPageState(sessions);
        set({
          sessions: index,
          sessionOrder,
          pinnedIds: folded.pinnedIds,
          activeSessionId: active,
          sessionHasMore: paging.hasMore,
          sessionCursor: paging.cursor,
          // A rebuilt list is a landed first page as well (same rule).
          sessionsHydrated: true,
        });

        /**
         * T822 ③ — the resume cursor. The old code started at `0` and only the
         * snapshot moved it to `last_seq`; with no active session (or a session
         * the snapshot endpoint cannot answer for) every rebuild reconnected at
         * `0`, the service answered `resync.required` for the same oversized
         * backlog, and the two of them looped forever.
         *
         * Order: the snapshot (`last_seq` is the state the rows came from) →
         * the latest the service announced → the seq already applied here.
         * **Never `0`**: when none of the three is known the stream is left
         * down with a readable status instead of starting the loop again.
         */
        let since: number | null = announced !== null && announced >= 0 ? announced : null;
        let historyLoaded: Record<string, boolean> = {};
        if (active) {
          const page = await requests.run((signal) =>
            // Never a cache hit: re-anchoring the cursor on a snapshot taken
            // before the gap would ask for a replay that is already out of range.
            fetchSnapshotPage(transport, active, INITIAL_PAGE, { signal, cache: false }),
          );
          if (get().transport !== transport) return;
          if (page.snapshot) {
            const snapshot = page.snapshot;
            since = snapshot.last_seq;
            historyLoaded = { ...get().historyLoaded, [active]: true };
            set((state) => {
              const merged = mergeHistory(state, active, snapshot.messages, snapshot.parts);
              const restored = restoreOutboundRows({ ...state, ...merged });
              return {
                ...merged,
                ...restored,
                sessions: { ...state.sessions, [snapshot.session.id]: snapshot.session },
                historyLoaded,
                history: { ...state.history, [active]: page.history },
              };
            });
          }
        }
        // The user may have disconnected (or opened another connection) while
        // the rebuild was in flight; never resurrect a stale transport.
        if (get().transport !== transport) return;
        // A service that keeps demanding a rebuild (snapshot lagging the live
        // seq, replay misconfigured) must not turn into a reconnect storm:
        // allow a few rebuilds per window, then back off exponentially.
        const now = Date.now();
        resyncStamps = resyncStamps.filter((stamp) => now - stamp < 10_000);
        resyncStamps.push(now);
        if (resyncStamps.length > 5) {
          const backoff = Math.min(250 * 2 ** (resyncStamps.length - 6), 5000);
          await new Promise<void>((resolve) => setTimeout(resolve, backoff));
        }
        // T822 ③ — anchor or do not open a stream at all. `0` is exactly the
        // value that made the service re-send `resync.required`, so an unknown
        // cursor ends in a readable status instead of a silent loop.
        const anchor = since !== null ? since : get().lastSeq > 0 ? get().lastSeq : null;
        if (anchor === null) {
          const reason =
            '事件流游标无法确定（服务端未宣告 latest，且没有可用快照），已停止自动重连';
          set({ status: 'error', statusDetail: reason, error: reason });
          get().notify(reason, 'error');
          return;
        }
        // Re-anchor the cursor on the snapshot/latest: if the snapshot was
        // missing the old `lastSeq` would silently drop every replayed event.
        set({
          stream: startEvents(transport, anchor, streamHooks),
          status: 'connected',
          statusDetail: undefined,
          lastSeq: anchor,
          historyLoaded,
        });
        // Same catch-up after a rebuild: the intent journal is independent of
        // the event cursor (`applied_seq` is untouched by the outbox).
        void replayLocalPending(transport);
        // The rebuild dropped every local row (a snapshot cannot carry the FIFO),
        // and the daemon's memory may have been emptied by a restart: re-read
        // once so the bar can never show a ghost after `resync.required`.
        if (active) void get().loadQueue(active);
        // §38: same catch-up for favourites — the replay window may have
        // truncated the `favorites.changed` frames that were missed.
        void get().loadFavorites();
      } catch (error) {
        if (isAbortError(error)) return;
        const message = errorMessage(error);
        // The stream is gone and was not rebuilt: say so instead of pretending
        // to be connected while no events arrive.
        set({ status: 'error', statusDetail: message, error: message });
        get().notify(`重新同步失败：${message}`, 'error');
      } finally {
        resyncing = false;
      }
    },

    notify: (text, kind = 'info', href) =>
      set((state) => ({ toasts: [...state.toasts, toast(kind, text, href)].slice(-4) })),

    dismissToast: (id) =>
      set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) })),
  };
});

export function activeSession(state: WebStore) {
  return state.activeSessionId ? state.sessions[state.activeSessionId] : undefined;
}
