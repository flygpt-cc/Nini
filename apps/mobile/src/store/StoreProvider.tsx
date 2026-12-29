/**
 * Store provider: owns the `@nini/sdk-ts` client, its event stream and the
 * reducer. Screens only talk to this context — direct, relay and mock go
 * through the same SDK client here.
 */

import {
  NiniClient,
  SEQ_SHARED_FRAMES,
  createStoreBusyHooks,
  isAbortError,
  requestStats,
  type ConnState,
  type CreateSessionInput,
  type StoreBusyNoticeState,
} from '@nini/sdk-ts';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { SearchResult } from '@nini/client-data/sqlite-core';
import { AppState } from 'react-native';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import type { PropsWithChildren } from 'react';

import {
  clearClientToken,
  clearConnection,
  loadConnection,
  projectScopeStorage,
  saveConnection,
} from '../api/config';
import {
  abortWithCleared,
  draftAccepted,
  fetchQueue,
  isQueueItemGone,
  promoteQueueItem,
  removeQueueItem,
  sendPromptWithQueue,
} from '../api/prompt-queue';
import type { ConnectionConfig } from '../api/config';
import type {
  ConnectionPhase,
  EventEnvelope,
  Message,
  PermissionDecision,
  Session,
  SessionSnapshot,
} from '../api/types';
import type { AgentCatalogue } from '../agents/agents';
import {
  agentClassMapOf,
  coreAgentId,
  defaultAgentId,
  isMultiAgent,
  needsAgentCatalogue,
  parseAgents,
  projectScopeApplies,
  restoredAgentFilter,
} from '../agents/agents';
import type { DeliveryMode } from '../composer/delivery';
import { steerCapable } from '../composer/delivery';
import type { ProviderCatalogue, ProviderInfo, SelectModelResult } from '../api/types';
import { DemoTransport } from '../demo/DemoTransport';
import {
  FAVORITES_PATH,
  applyFavoritesEvent,
  favoriteBody,
  favoriteDeletePath,
  favoriteErrorKey,
  favoriteFromPostResponse,
  favoriteProblemKey,
  hasFavoritesCapability,
  isFavorited as isFavoritedIn,
  isUnsupportedFavoritesError,
  parseFavoriteTurn,
  parseFavorites,
  readFavoritesCache,
  withFavorite,
  withoutFavorite,
  writeFavoritesCache,
  type FavoriteInput,
  type FavoriteTurn,
  type FavoritesCacheStorage,
} from '../favorites/api';
import { t } from '../i18n';
import { budgetFromServer, type TurnBudget } from '../sessions/turn-budget';
import {
  errorApprovalId,
  errorCapability,
  errorDetail,
  errorMessageOf,
  errorRefusalReason,
} from '../lib/error-banner';
import { sessionGoneCopy } from '../lib/localStateUi';
import { opensTurn, PENDING_TURN_TIMEOUT_MS } from './pendingTurn';
import { planAfterInvalidToken, planBootConnection } from '../pairings/credentials';
import { isSuperAdminRole } from '../pairings/admin';
import {
  getPairingState,
  hydratePairings,
  rememberPairing,
  revokePairing,
  touchPairing,
} from '../pairings/runtime';
import { QUEUE_MAX_ITEMS, queueNeedsReconcile, withQueueItem } from '../queue/state';
import { notifyPermissionPending } from '../notify/local';
import {
  canStartRestart,
  createRestartFlow,
  hasRestartCapability,
  IDLE_RESTART,
  restartInfoOf,
  restartSuppressesError,
  servicePortFrom,
  type RestartState,
} from '../service/restart';
import { deleteFailureMessage, deleteSessionOnServer } from '../sessions/delete';
import {
  applyMovedSession,
  moveSessionOnServer,
  parseWorkspaceRoots,
  type SessionMoveOutcome,
  type WorkspaceRoots,
} from '../sessions/context-bar';
import {
  applyModelSwitch,
  hasModelCapability,
  planModelSwitch,
  sessionFromUpdateResponse,
  switchModelFailureMessage,
} from '../sessions/model';
import type { ModelSwitchOutcome } from '../sessions/model';
import {
  switchAgentFailure,
  switchAgentOptions,
  switchSessionAgentOnServer,
  type SwitchAgentOutcome,
} from '../sessions/session-agent';
import { applyPinPage, hasPinCapability, pinSessionOnServer } from '../sessions/pin';
import { createSessionForProject } from '../sessions/create';
import {
  canCreateSession as canCreateSessionNow,
  createBlockedReason as createBlockedReasonNow,
  canSelectProject as canSelectProjectNow,
  canUseAgentFilter,
} from '../sessions/policy';
import { parseEffectivePolicy, type EffectivePolicy } from '../sessions/effective-policy';
import { createJobsController, hasJobsCapability, type JobsController } from '../sessions/jobs';
import {
  addProject as addProjectWith,
  addProjectFailureCopy,
  canAddProject as canAddProjectNow,
} from '../sessions/add-project';
import { mergeSessionPage } from '../sessions/paging';
import {
  createProjectScope,
  fetchSessionsPage,
  hasProjectsCapability,
  machineScopeIdentity,
  readAgentPick,
  rekeyMachineScope,
  writeAgentPick,
  type ProjectInfo,
  type ProjectScope,
  type SessionPage,
  type SessionPageQuery,
  type SessionsHttp,
} from '../sessions/projects';
import {
  hasRenameCapability,
  normalizeSessionTitle,
  renameFailureMessage,
  renameSessionOnServer,
} from '../sessions/rename';
import type { PromptAttachment } from '../uploads/attachment';
import { bootMobileLocal, type MobileLocalRuntime, type MobileLocalStatus } from '../local/boot';
import {
  localSeedAllowed,
  localSeedIgnoresProjectFilter as localSeedIgnoresProjectFilterNow,
  nextPersistedAnchor,
  planLocalBoot,
  projectFilterAllowsLocalSeed,
  sameConnectionTarget,
  shouldResetSessionListForServer,
  type ConnectionTarget,
} from '../local/bootAnchor';
import {
  readLocalBootAnchor,
  readLocalBootAnchorTarget,
  writeLocalBootAnchor,
  writeLocalBootAnchorTarget,
} from '../local/bootAnchorRuntime';
import type {
  MobileRetentionPreview,
  MobileRetentionReport,
  RetentionValue,
} from '../local/retention';
import { backfillLocalSession, readLocalSession, readLocalSessionRows } from '../local/read';
import type { MobileLocalSeam } from '../local/seam';
import {
  deletedSessionState,
  enqueueSessionDelete,
  reassertDeletedSession,
  rollbackSessionDelete,
  sessionDeleteBase,
  sessionDeleteRequestId,
  settleSessionDelete,
} from '../local/delete';
import { replayPendingWrites } from '../local/replay';
import type { LocalReplayOutcome, LocalReplayRequest, LocalReplaySendResult } from '../local/replay';
import type { ProjectionRebuildRequest, ProjectionRebuildResult } from '../sync/projection';
import { sessionsFromLocalRows } from '../local/view';
import {
  applyPendingOverlay,
  authoritativeRowFrom,
  classifyWriteFailure,
  enqueueSessionIntent,
  rollbackSessionIntent,
  settleSessionIntent,
} from '../local/intent';
import { createLifecycleBridge } from './lifecycle';
import { chatReducer, initialChatState } from './reducer';
import type { ChatAction, ChatState } from './reducer';
import {
  classifyQuestionError,
  hasQuestionCapability,
  parseQuestionList,
  parseQuestionSubmit,
} from './questions';
import { animatesLayout } from './smooth';
import { animateNextLayout } from '../layout/smooth-native';
import { pendingTurnFor } from './selectors';
import { chipAccepted, chipBroken } from './steers';

/** Messages fetched per request: the newest page on open, one older page per pull. */
const PAGE_SIZE = 50;

/**
 * T698 / ADR v2 §7.2：首帧「等太久」阈值（两端一致）。
 *
 * 到点**只改文案**（`skeleton` → `stalled` + 重试），绝不清已读到的正文，也
 * 不因为耗时把本地命中降级成骨架。计时器由 store 持有（不是组件），按会话
 * 建立 / 清理，切走即 `clearTimeout`。
 */
const FIRST_FRAME_STALL_MS = 4000;
/** Session list: 30 rows on first paint, 30 more when the list reaches the end. */
const SESSION_PAGE = 30;

/**
 * T754 — 平滑更新：这一次 dispatch 是**结构性变化**吗？是就让下一次布局过渡。
 *
 * 用户要求「原地也要平滑更新，用户无感知」。判据在 `store/smooth.ts`（只有真的
 * 多了一行才动画：列表合并一页 / 本地 seed / 对话多一条消息；流式 delta 的 id
 * 不变，永远不动画），这里只负责在**状态更新之前**说一声——`LayoutAnimation`
 * 只对「下一次」布局生效，放在 effect 里就晚了。
 *
 * 调用点必须是真正的 dispatch 之前，紧贴它，避免「改了一半才想起来」。
 */
function animateLayoutFor(state: ChatState, action: ChatAction): void {
  if (animatesLayout(state, action)) animateNextLayout();
}

interface MessagePage {
  items?: Message[];
  has_more?: unknown;
  oldest_seq?: unknown;
}

function errorMessage(error: unknown): string {
  // T703: `String(error)` on a plain object (the WebSocket error event, a
  // `{code,path,status}` throw) produced `[object Object]` in the banner.
  return errorMessageOf(error);
}

function errorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && code ? code : null;
  }
  return null;
}

function errorRetryable(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'retryable' in error) {
    return (error as { retryable?: unknown }).retryable === true;
  }
  return false;
}

/**
 * §38 — the favorites cache, wired to the same AsyncStorage the connection
 * record and the project pick already use.
 *
 * Why AsyncStorage and not the encrypted SQLite cache (T649): favorites are
 * **client-authored text** the daemon owns authoritatively (`favorites.db`),
 * not a projection of the conversation. Buffering them into the local
 * conversation store would make them a second writer of a table the projection
 * rebuilds from frames — and §38.1 explicitly keeps the two files apart for
 * that reason. A snapshot is small (≤200 rows) and read once at boot, exactly
 * the shape the connection record has.
 */
const favoritesStorage: FavoritesCacheStorage = {
  async getItem(key) {
    try {
      return await AsyncStorage.getItem(key);
    } catch {
      return null;
    }
  },
  async setItem(key, value) {
    await AsyncStorage.setItem(key, value);
  },
};

/** Cache scope = the daemon this phone is dialling (two machines, two lists). */
function favoritesScopeOf(config: ConnectionConfig | null): string {
  if (!config) return '';
  if (config.mode === 'direct') return config.baseUrl;
  if (config.mode === 'relay') return config.relayUrl;
  return '';
}

/**
 * Abort answered 404 / 409: there is already no turn to cancel.
 *
 * 2026-12-08：停止按钮在「已提交、回合还没宣布开始」的窗口里也能点。这时后端
 * 可能还没有可中止的回合 —— 对用户来说这就是「已停止」，不是一次失败。
 */
function alreadyStoppedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { status?: unknown }).status;
  return status === 404 || status === 409;
}

/**
 * T666 — every session id one frame mentions.
 *
 * Needed because a deletion this device performed must survive a *replayed*
 * frame: `session.updated` / `message.created` for an id the user removed would
 * otherwise re-create the row (and its text) in the reducer and in the local
 * cache. The frame names its session on the envelope, inside `data`, or only on
 * `data.message` (the REST-shaped `message.*` frames).
 */
function eventSessionIds(event: EventEnvelope): string[] {
  const ids: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value && !ids.includes(value)) ids.push(value);
  };
  push(event.session);
  const data = (event.data ?? {}) as Record<string, unknown>;
  push(data.session_id);
  push(data.session);
  const message = data.message as Record<string, unknown> | undefined;
  if (message && typeof message === 'object') {
    push(message.session);
    push(message.session_id);
  }
  return ids;
}

/**
 * T963 — upper bound on how long `connect()` waits to observe this dial's
 * route/token fact. The relay SDK's ready budget is 20s; an offline relay must
 * not hold the connect screen's busy state that long. `null` after the bound
 * means "no fact observed yet" (the store's own `syncPairing` still writes the
 * row if a late route mints a token).
 */
const CONNECT_FACT_TIMEOUT_MS = 5_000;

/** SDK wire phase -> mobile UI phase. */
function mapPhase(status: ConnState): ConnectionPhase {
  switch (status) {
    case 'connected':
      return 'online';
    case 'connecting':
      return 'connecting';
    case 'reconnecting':
      return 'reconnecting';
    case 'disconnected':
      return 'offline';
    case 'error':
      return 'error';
    default:
      return 'idle';
  }
}

/**
 * T701 — the wire call of one queued intent, shared by the replay loop.
 *
 * Kept a module function (not a closure) because it needs nothing from the
 * component: the client is passed in, and an unsupported kind is a permanent
 * refusal (`classifyWriteFailure` reads the `status`), never a silent skip.
 * `delete` keeps T666's 404-is-success rule (`sessions/delete.ts`).
 */
async function sendSessionIntent(
  http: NiniClient,
  request: LocalReplayRequest,
): Promise<LocalReplaySendResult> {
  const sessionId = request.session_id;
  if (request.kind === 'delete') {
    const outcome = await deleteSessionOnServer(http, sessionId);
    if (!outcome.ok) throw outcome.error ?? new Error('the delete did not land');
    return { row: null };
  }
  if (request.kind === 'rename') {
    const title = request.payload.title;
    if (typeof title !== 'string' || !title) {
      throw Object.assign(new Error('a rename intent without a title'), {
        code: 'invalid_title',
        status: 422,
      });
    }
    const row = await renameSessionOnServer(http, sessionId, title);
    return { row: (row as Record<string, unknown> | null) ?? null };
  }
  if (request.kind === 'pin') {
    const row = await pinSessionOnServer(http, sessionId, request.payload.pinned !== false);
    return { row: (row as Record<string, unknown> | null) ?? null };
  }
  throw Object.assign(new Error(`unsupported intent "${request.kind}"`), {
    code: 'unsupported_kind',
    status: 400,
  });
}

/** T701: milliseconds until a stored backoff stamp is due (`0` = now). */
function delayUntil(stamp: string | null | undefined): number {
  if (!stamp) return 0;
  const at = Date.parse(stamp);
  return Number.isNaN(at) ? 0 : Math.max(0, at - Date.now());
}

export interface ConnectOptions {
  /**
   * Address-book row the next successful relay token belongs to. Used by
   * "pair again with a new code" so a renamed machine still updates in place.
   */
  pairingId?: string | null;
}

/**
 * T963 — what `connect()` observed on this dial.
 *
 * `issuedToken` is the relay's `client_token` when this connection's route
 * frame minted one, and `null` when it did not (a `?ct=` token dial mints
 * nothing by design; a §22-less relay mints nothing on a code route either;
 * direct / demo never mint). Callers decide "write a row / leave it to the
 * store / do nothing" from this fact instead of assuming a code route always
 * mints a token.
 */
export interface ConnectResult {
  ok: true;
  issuedToken: string | null;
}

/**
 * What the device's local data layer reports about itself (read-only).
 *
 * `status: 'off'` is the state before `server.hello` (the database name comes
 * from `server_id`), `'failed'` means the encrypted store refused to open and
 * the app is running on the network path — never on a plaintext database.
 */
export interface LocalDataState {
  status: MobileLocalStatus;
  /** T1298 — `server_id` of the open runtime (which host this database belongs to). */
  serverId: string | null;
  /** `PRAGMA cipher_version`; `null` until opened. */
  cipherVersion: string | null;
  /** `meta.schema_version`; must be 5 (same number as Web/desktop/Node). */
  schemaVersion: number | null;
  /** The capability the storage actually probed (`fts5` on a normal build). */
  searchCapability: 'fts5' | 'none';
  /** Why `'failed'` (a readable line; never contains the key). */
  reason: string | null;
}

const LOCAL_DATA_OFF: LocalDataState = {
  status: 'off',
  serverId: null,
  cipherVersion: null,
  schemaVersion: null,
  searchCapability: 'none',
  reason: null,
};

/**
 * T698：一个会话的首帧状态（ADR v2 §7.2 的 store 持有口径）。
 *
 * 只描述「网络补读」这一段：本地命中不建条目（`messageCount > 0` 恒赢），
 * 命中 / 快照落地 / 切走 / 删除 / 重试都会把条目清掉，绝不跨会话继承。
 */
export interface FirstFrameState {
  /** `Date.now()`：这次补读开始的时间（只做遥测与排查）。 */
  startedAt: number;
  /** 4 s 到点且仍未落地 ⇒ `stalled` 文案 + 重试。 */
  stalled: boolean;
  /** 这次补读失败的错因（非空 ⇒ `failed` 文案 + 重试）。 */
  error: string | null;
  /**
   * T730：给人看的那句（会话已被服务端移除时 = 「这个会话已经不在了」）。
   * 只有分类过才会写；其余错误保持 `null`，文案仍是原来的通用句。
   */
  message: string | null;
}

export interface StoreValue {
  state: ChatState;
  /**
   * T698：`sessionId → 首帧在等 / 已失败 / 等太久`。
   *
   * ADR §9.2 原写「进 reducer」，但 T698 的允许改动面不含 `store/reducer.ts`；
   * 这里用 provider 自己的 state 承载，归属仍是 **store**（组件只读、不计时），
   * 行为与 ADR 一致：建立 / 清理都在本文件，判据函数只拿它当入参。
   */
  firstFrame: Record<string, FirstFrameState>;
  phase: ConnectionPhase;
  phaseDetail: string;
  config: ConnectionConfig | null;
  /**
   * The connection the user last dialled, kept in memory after a manual
   * disconnect so the connect screen can prefill it (storage is still cleared,
   * so a restart does not silently reattach).
   */
  lastConfig: ConnectionConfig | null;
  ready: boolean;
  /** Incremented after a resync so open screens re-pull their snapshot. */
  epoch: number;
  /**
   * True whenever the API surface is usable (direct HTTP or relay RPC).
   * v1.2 §15: relay mode is no longer read-only.
   */
  canUseRest: boolean;
  /** How REST calls travel: `direct` HTTP or `relay` WS RPC. */
  transport: NiniClient['kind'] | null;
  /** Model a new session would use, straight from `/api/info` / `server.hello`. */
  model: string | null;
  /** `file` (providers.json), `env` (NINI_*), or `echo` (演示). */
  modelSource: string;
  providerId: string | null;
  /** Capability names advertised by `GET /api/info` (`null` until it answers). */
  capabilities: string[] | null;
  /**
   * Contract §34 turn budgets + auto-continue switch from `/api/info`
   * (`null` until it answers, and on an old service / stub / pure external
   * adapter — the chat then hides the remaining-budget bar).
   */
  turnBudget: TurnBudget | null;
  /**
   * T842 / contract §48: **this caller's** effective policy snapshot from
   * `/api/info.effective`, or `null` on a daemon that predates T834.
   */
  effective: EffectivePolicy | null;
  /**
   * T801 / contract §49.5: **this caller's** role from `/api/info.actor_role`
   * (`host` / `admin` / `member`), or `null` when an older daemon omits it.
   * The settings page gates the pairing tab on it — a `member` gets no tab.
   */
  actorRole: string | null;
  /**
   * T909 — re-read `/api/info.actor_role` now (called after a `403
   * admin_required` on the pairing console). No polling: the server is the
   * authority and the demotion takes effect on the next call. Returns the
   * fresh role, or `null` when the read failed / the daemon omits it.
   */
  refreshActorRole(): Promise<string | null>;
  /** `sessions.pin` is advertised: the action sheet offers 置顶 / 取消置顶. */
  canPin: boolean;
  /** `sessions.rename` is advertised: the action sheet offers 重命名. */
  canRename: boolean;
  /** `sessions.model` is advertised: a pick rewrites the open session's row. */
  canSwitchModel: boolean;
  /** `prompt.steer` is advertised: the composer offers steer / queue / break. */
  canSteer: boolean;
  /** `service.restart` is advertised: the details sheet offers 重启服务. */
  canRestart: boolean;
  /** Restart flow state (idle / posting / polling / done / timeout / …). */
  restart: RestartState;
  /**
   * Ask the daemon to restart itself and poll until it answers. Re-entrant:
   * while a restart is in flight this returns immediately and sends no second
   * POST (the service would answer 409 anyway).
   */
  startRestart(): void;
  /* ------------------------------------------------------------ favorites (§38) */
  /**
   * The favorited turns, newest first — the daemon's list, mirrored here.
   * A snapshot of the last known list is cached per daemon address so the panel
   * still paints on a dead network.
   */
  favorites: FavoriteTurn[];
  /** `/api/info` advertised `favorites` (a 404 also clears it). */
  favoritesAvailable: boolean;
  /** A `GET /api/favorites` is in flight. */
  favoritesLoading: boolean;
  /**
   * Pull `GET /api/favorites` (coalesced). Called on connect / panel open / an
   * `added` event for an id this device does not hold. `false` when gated,
   * deduped or failed — an old daemon (no capability, 404) is not an error.
   */
  loadFavorites(): Promise<boolean>;
  /**
   * §38.2 `POST /api/favorites`: optimistic, idempotent by message id.
   * `{ok:false, error}` carries a readable line (offline / too large /
   * unsupported) after the optimistic row has been rolled back.
   */
  addFavorite(input: FavoriteInput): Promise<{ ok: boolean; error?: string }>;
  /** §38.2 `DELETE /api/favorites/{id}`; `removed:false` still succeeds. */
  removeFavorite(id: string): Promise<{ ok: boolean; error?: string }>;
  /** §38.2 `DELETE /api/favorites` (clear all; the caller confirms first). */
  clearFavorites(): Promise<{ ok: boolean; error?: string }>;
  /** Star state for one message id. */
  isFavorited(id: string): boolean;
  /**
   * `projects.list` is advertised: the session list can be scoped by project.
   * The rows of `GET /api/projects` (`last_used DESC`); always `[]` on an older
   * daemon, which is what keeps today's flat list exactly as it was.
   */
  projects: ProjectInfo[];
  /**
   * Show the filter bar / sheet. T818: both `projects.list` **and** the §43
   * `projects.select` right are required — a relayed guest without the select
   * right sees no project UI at all (the service files its sessions in the
   * shared echo bucket, so a picker would leak an internal name).
   */
  projectFilterVisible: boolean;
  /** The scoped project (`null` = 全部项目). */
  selectedProjectId: string | null;
  /**
   * T1409 — the list is offline and the local seed is standing in under a
   * picked project: local rows have no `project_id`, so the visible rows are
   * **every** project's cache. The list shows a one-line notice from this
   * (`localSeedIgnoresProjectFilter`, pure).
   */
  localSeedIgnoresProjectFilter: boolean;
  /**
   * Pick 全部项目 (`null`) or one project. Clears the loaded rows, resets the
   * cursor and pulls the new scope's first page; the pick is persisted.
   */
  selectProject(projectId: string | null): Promise<boolean>;
  /**
   * `workspaces` advertised: 「＋ 新建项目…」 is offered in the filter sheet.
   * The bit alone — the daemon authorises registration by channel pairing, so a
   * relay peer offers the same entry as the machine next to it.
   */
  canAddProject: boolean;
  /**
   * `POST /api/workspaces {path}` on the daemon's machine, then re-read
   * `GET /api/projects` and select the new project (`selectProject`).
   *
   * Never throws: `{ok: false, error}` carries a readable refusal (the daemon's
   * own 4xx message, `local_only` from an old daemon, or one generic line) and
   * the form stays open. Success announces 「已添加项目 {name}」 as a notice.
   */
  addProject(input: { path: string }): Promise<{ ok: boolean; error?: string }>;
  /** One-shot line after `404 project_not_found` (the pick was dropped). */
  projectNotice: string | null;
  dismissProjectNotice(): void;
  /** Provider catalogue for the picker; `null` until first loaded. */
  providers: ProviderInfo[] | null;
  providersError?: string;
  loadProviders(): Promise<boolean>;
  setDefaultModel(ref: string): Promise<boolean>;
  /**
   * Re-read **only** the model trio of `/api/info` (`model` / `model_source` /
   * `provider_id`).
   *
   * Provider management needs it after deleting the default row: the service
   * answers which fallback it took, but the chat's model chip and the 默认 badge
   * come from `/api/info`. Deliberately narrower than `loadModelInfo`, whose
   * capability / project side effects would pull list pages again.
   */
  refreshModelInfo(): Promise<void>;
  /**
   * Contract §35.5: one pick in the model sheet.
   *
   * With an open session **and** `sessions.model` advertised, this
   * `PATCH /api/sessions/{id}` `{model}` and replaces that row with the
   * authoritative one the service answers (a turn routes from this row, so
   * changing only the default would not reach an existing conversation).
   * Otherwise it keeps the old behaviour — `PUT /api/providers/default` for
   * **new** sessions — and the sheet says so.
   *
   * `ok: false` carries a readable line; nothing local has changed, so the
   * sheet's current pick (read back from the session row) stays as it was.
   */
  selectModel(ref: string, sessionId?: string | null): Promise<ModelSwitchOutcome>;
  /**
   * T1091 — rebind the open session's agent (`PATCH /api/sessions/{id} {agent}`).
   *
   * The acknowledgement is the authoritative row and replaces the cached one.
   * A refusal dispatches nothing: 501 (`agent_switch_unsupported`) and 422
   * (`agent_not_available`, carrying the one-click options) are classified by
   * `switchAgentFailure` so the sheet can render them differently.
   */
  switchSessionAgent(sessionId: string, agentId: string): Promise<SwitchAgentOutcome>;
  /** ADR-0006 catalogue; only filled when `/api/info` advertises `agents.multi`. */
  agents: AgentCatalogue | null;
  /** Why `/api/agents` failed; `undefined` after a good read. */
  agentsError?: string;
  /** Agent the next `createSession()` binds to (defaults to the catalogue default). */
  selectedAgent: string | null;
  /**
   * The **session-list** agent filter (`GET /api/sessions?agent=`), `null` =
   * 所有 agent. Defaults to the built-in engine (「Nini 主引擎」) once the
   * catalogue answered; `null` on a daemon without `/api/agents` (no request
   * carries an id it cannot resolve).
   */
  sessionAgentFilter: string | null;
  /** The agent filter renders only when a catalogue exists and the caller may use agents (T1300). */
  agentFilterVisible: boolean;
  /** Pick 所有 agent (`null`) or one agent: resets the list, one first page. */
  selectSessionAgentFilter(agentId: string | null): Promise<boolean>;
  loadAgents(): Promise<boolean>;
  selectAgent(id: string): void;
  connect(config: ConnectionConfig, options?: ConnectOptions): Promise<ConnectResult>;
  disconnect(): Promise<void>;
  /** `fresh` bypasses the SDK's 3 s GET cache (foreground resume). */
  refreshSessions(options?: { fresh?: boolean }): Promise<boolean>;
  /** Older page of the session list (30 at a time, cursor = opaque `next_before`). */
  loadMoreSessions(): Promise<number>;
  /** True while older sessions remain to be pulled. */
  sessionHasMore: boolean;
  /** A page request is in flight (footer row spinner). */
  sessionLoadingMore: boolean;
  /**
   * Has the **first** session page of the current scope landed (or failed)?
   *
   * 用户原话（2026-12-11）：「首次进入要有加载状态，不要直接显示空列表状态」。
   * `false` ⇒ 列表画加载行，绝不画「还没有会话」。与 `sessionLoadingMore`
   * 无关（那个只描述「更旧的一页在拉」）。
   */
  sessionsHydrated: boolean;
  /**
   * Last `loadMoreSessions` failure. The list shows it as an inline retry row
   * instead of re-requesting on every scroll frame (no automatic retry).
   */
  sessionLoadMoreError: string | null;
  /** Bumped when the app comes back to the foreground with a pending permission. */
  permissionFlash: number;
  /**
   * `POST /api/sessions` (contract §3.1). With a picked project **and** the
   * `projects.select` right the body carries `project` and no `cwd`, so the
   * new row is filed under the filter the user is in; without a pick the body
   * is exactly what the phone has always sent. `null` means nothing was
   * created (a readable line is already on screen).
   *
   * T818: `agent` is the picker's row; `projectId` overrides the list's current
   * scope for this one create (the new-session sheet owns its own pick).
   */
  createSession(agent?: string, projectId?: string | null): Promise<string | null>;
  /**
   * T818: may this caller open a new session at all? The §43 `sessions.create`
   * right — **not** `sessions.list` (a guest may read the shared bucket while
   * being unable to start a conversation). `true` for the host and old daemons.
   */
  canCreateSession: boolean;
  /** i18n key explaining a blocked new-session entry, else `null`. */
  createBlockedReason: string | null;
  /**
   * `DELETE /api/sessions/{id}`, through the outbox (T666): the row is removed
   * optimistically, the intent is journalled with `delete:<session id>` as its
   * idempotency key, and an ack drains the local body. Offline the intent stays
   * pending and the next reconnect replays it; a failure restores the row. A 404
   * counts as success (the row is gone either way). `ok: false` carries the
   * message the caller shows without crashing.
   */
  deleteSession(sessionId: string): Promise<{ ok: boolean; error?: string }>;
  /**
   * Contract §32: `POST` / `DELETE /api/sessions/{id}/pin`.
   *
   * Optimistic: the row enters/leaves the 置顶 group immediately; a failed
   * request restores the previous `pinned_at` and returns the message the
   * caller shows as a toast. `updated_at` is never modified.
   */
  setPinned(sessionId: string, pinned: boolean): Promise<{ ok: boolean; error?: string }>;
  /**
   * Contract §35: `PATCH /api/sessions/{id}` with `{title}`.
   *
   * Optimistic: the row shows the new title immediately; a failed request
   * restores the previous title and returns the message the caller shows as a
   * toast. `updated_at` / `pinned_at` are never modified, so the list order and
   * the 置顶 group stay put.
   */
  renameSession(sessionId: string, title: string): Promise<{ ok: boolean; error?: string }>;
  /**
   * Move an open conversation to another project (R2.2):
   * `PATCH /api/sessions/{id}` `{"cwd": "<project root>"}`. The service's
   * session dump replaces the cached row, so `project_id` / `path` (and the
   * context strip) update together. A refusal changes nothing locally and
   * returns a readable sentence for the composer notice.
   */
  moveSessionToProject(sessionId: string, project: ProjectInfo): Promise<SessionMoveOutcome>;
  /** `PATCH … {cwd}` by a literal path (the move's recovery retries with it). */
  moveSessionToCwd(sessionId: string, cwd: string): Promise<SessionMoveOutcome>;
  /** Cached `GET /api/workspaces` (workspace ∪ registered roots); `null` off-capability. */
  ensureWorkspaceRoots(): Promise<WorkspaceRoots | null>;
  /** `POST /api/workspaces {path, name}` for a move — no select, no toast. */
  registerProjectRoot(path: string, name: string): Promise<{ ok: boolean; error?: string }>;
  /** v1.1: cold start = one snapshot call, then WS resumes from `last_seq`. */
  openSession(sessionId: string, options?: { fresh?: boolean }): Promise<boolean>;
  /**
   * T698 / ADR v2 §5：本地正文优先（开机 / 打开会话前都可调）。
   *
   * 只读本地库：命中就 `dispatch` `session` / `messages` / `history`（与
   * `openSession` 同形），**不看 `http` / `canRequest`**——离线、锁屏回来、
   * 后台都照常命中，这正是「断网再打开也能首帧看到内容」的那一层。
   *
   * 幂等 + single-flight：同一 `sessionId` 的并发调用共用一个 Promise，且
   * 本进程内每个会话最多读一次（命中 / 未命中都记住；删除会话时清掉）。
   * 返回 `true` = 本地有完整正文。
   */
  primeSession(sessionId: string): Promise<boolean>;
  /** Pull the page before what is loaded (the inverted list's top). */
  loadOlder(sessionId: string): Promise<number>;
  /**
   * Send a prompt. §28: the queue is offered automatically, so a busy session
   * accepts it with `202` instead of a 409. `priority` = insert at the head.
   * `attachments` (docs/UPLOADS.md) is the frozen prompt shape; the composer
   * only passes objects it already prepared (id- or base64-based).
   * `true` means "the draft can be cleared" (sent *or* queued).
   */
  sendPrompt(
    sessionId: string,
    text: string,
    options?: { priority?: boolean; attachments?: PromptAttachment[]; delivery?: DeliveryMode },
  ): Promise<boolean>;
  /**
   * ADR-0007 撤回 (local, TUI parity): hide the chip, delete its queue row when
   * it already left the turn (`queued`), and hand the text back for the composer.
   * `''` when the chip is unknown.
   */
  withdrawSteer(sessionId: string, messageId: string): Promise<string>;
  /**
   * ADR-0007 改投: a `queued` steer is removed from the FIFO and re-sent with
   * `delivery:"steer"`. Returns the text when it failed (so the screen can keep
   * it in the composer), `''` on success.
   */
  switchQueuedSteer(sessionId: string, messageId: string): Promise<string>;
  abort(sessionId: string): Promise<boolean>;
  /** Re-read `GET /sessions/{id}/queue` (open / reconnect / fallback). */
  refreshQueue(sessionId: string): Promise<boolean>;
  /**
   * Design §7: pull `GET /api/shell/jobs?session=<id>` into `state.jobs`.
   *
   * Gated by `shell.background` (no capability ⇒ no request), deduped while a
   * request is in flight, silent on failure. Called by the store itself on open
   * / `turn.finished` / foreground resume; exposed for a screen that wants to
   * refresh the row it is showing.
   */
  loadJobs(sessionId: string): Promise<boolean>;
  /** Replace one session's `/loop` state (chip + transcript divider source). */
  setLoop(sessionId: string, loop: import('../sessions/loop').LoopState | null): void;
  /** `↑` on a queue row (contract §28 promote). */
  promoteQueued(sessionId: string, queueId: string): Promise<boolean>;
  /** `×` on a queue row (contract §28 remove). */
  removeQueued(sessionId: string, queueId: string): Promise<boolean>;
  /**
   * `POST /api/permissions/{id}`. `scope` / `tool` (contract §23) apply to an
   * allow only: `turn` = rest of this turn, `session` = whole session,
   * `tool="*"` = every tool.
   */
  resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    options?: { scope?: 'once' | 'turn' | 'session'; tool?: string },
  ): Promise<boolean>;
  /* --------------------------------------------------- decision cards (§40) */
  /**
   * `/api/info` advertised `questions` (contract §40.7). Capability absent ⇒
   * **no** card UI at all, `question` tool parts render as ordinary tools, and
   * neither `GET` nor `POST /api/questions` is called (contract §40.9).
   */
  canQuestions: boolean;
  /**
   * `POST /api/questions/{id}` `{answers, by:"mobile"}` (contract §40.4).
   *
   * The **response** is the truth: the service is idempotent and first-answer-
   * wins, so a second submit (another device answered first) resolves the card
   * with *their* answers. On failure the card keeps the draft and shows a
   * readable retry — nothing is submitted twice by itself.
   */
  submitQuestion(requestId: string, answers: string[][]): Promise<boolean>;
  /**
   * `GET /api/questions?session=` (contract §40.4), gated by the capability
   * bit and coalesced per session. Called on open / reconnect; silent on
   * failure because the `question.requested` frame is the primary path.
   */
  refreshQuestions(sessionId: string): Promise<boolean>;
  clearError(): void;
  /** Dismiss the system-decision notice (contract §21). */
  clearNotice(): void;
  /**
   * The phone's local data layer (T649): encrypted SQLite + the package's read /
   * write seams. Read-only diagnostics; the value never carries the key.
   */
  localData: LocalDataState;
  /**
   * Local FTS5 search over everything the cache holds. `unsupported` when the
   * layer is off — the caller must branch on `localData.searchCapability` first.
   */
  searchLocal(
    text: string,
    options?: { limit?: number; sessionId?: string },
  ): Promise<SearchResult>;
  /** The shortest query the local index promises to serve (3 with FTS5). */
  localMinChars(scope: 'session' | 'all'): number;
  /**
   * T665 — one **whole-session** retention sweep on the open store, with the
   * given retention (the stored setting when omitted). `null` when the local
   * layer is off: maintenance of a cache that does not exist is a no-op, not an
   * error. The settings screen calls this so a new number applies immediately.
   */
  evictLocalBodies(retention?: RetentionValue | null): Promise<MobileRetentionReport | null>;
  /**
   * T777 — read-only estimate of the next sweep (same policy/planner), shown
   * in the settings confirm before the user commits. `null` when the local
   * layer is off.
   */
  previewEvictLocalBodies(retention?: RetentionValue | null): Promise<MobileRetentionPreview | null>;
  api: NiniClient | null;
  /** T1147 — shared `503 store_busy` retry notice state (retrying / failed + 重试). */
  storeBusy: StoreBusyNoticeState | null;
}

const StoreContext = createContext<StoreValue | null>(null);

export function StoreProvider({ children }: PropsWithChildren) {
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [config, setConfig] = useState<ConnectionConfig | null>(null);
  const [lastConfig, setLastConfig] = useState<ConnectionConfig | null>(null);
  const [phase, setPhase] = useState<ConnectionPhase>('idle');
  const [phaseDetail, setPhaseDetail] = useState('');
  const [ready, setReady] = useState(false);
  const [api, setApi] = useState<NiniClient | null>(null);
  const [storeBusy, setStoreBusy] = useState<StoreBusyNoticeState | null>(null);
  const storeBusyHooksRef = useRef<ReturnType<typeof createStoreBusyHooks> | null>(null);
  if (!storeBusyHooksRef.current) {
    storeBusyHooksRef.current = createStoreBusyHooks((next) => setStoreBusy(next));
  }
  const [transport, setTransport] = useState<NiniClient['kind'] | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [modelSource, setModelSource] = useState('echo');
  const [providerId, setProviderId] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<string[] | null>(null);
  const [turnBudget, setTurnBudget] = useState<TurnBudget | null>(null);
  const [effective, setEffective] = useState<EffectivePolicy | null>(null);
  // T801 — `/api/info.actor_role`; `null` until it answers (or on an old daemon,
  // which hides the pairing tab: §49.5 says an absent role is not host/admin).
  const [actorRole, setActorRole] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null);
  const [providersError, setProvidersError] = useState<string | undefined>(undefined);
  // ADR-0006: `null` until a multi-agent daemon answers `/api/agents`.
  const [agents, setAgents] = useState<AgentCatalogue | null>(null);
  /**
   * The same catalogue behind a ref: the local retention sweep (boot + a
   * settings change) needs the non-core agent ids at call time, not at the
   * moment this component first rendered.
   */
  const agentsRef = useRef<AgentCatalogue | null>(null);
  agentsRef.current = agents;
  const [agentsError, setAgentsError] = useState<string | undefined>(undefined);
  /**
   * T998 — which agent the next new session binds to (`selectAgent`, the
   * `NewSessionSheet` pick).
   *
   * **有意不持久化（deliberately NOT persisted）**: a cold start / new
   * connection always goes back to the catalogue default (`defaultAgentId`),
   * so a session can never be silently created against an external agent the
   * user picked in a previous run. This is the product decision (T998 option
   * B), not a missing `writeAgentPick` — the **list filter**
   * (`sessionAgentFilter`, persisted per machine as `nini.agent.v1.<server_id>`
   * by T756) is intentionally the only persisted agent memory, and it is a
   * different concept (what the list shows, not what a new session binds to).
   * `apps/web` has the same split (`agentSelection` in memory, only its list
   * `agentFilter` in localStorage).
   */
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
  /**
   * The **session-list** agent filter (`?agent=`), `null` = 所有 agent.
   *
   * Defaults to the built-in engine (「Nini 主引擎」) once `/api/agents`
   * answered; a daemon without a catalogue keeps `null`, so no request ever
   * carries an id it cannot resolve. Distinct from `selectedAgent`, which is
   * what the next new session binds to.
   */
  const [sessionAgentFilter, setSessionAgentFilter] = useState<string | null>(null);
  // Bumped after a resync snapshot so open screens re-pull history.
  const [epoch, setEpoch] = useState(0);
  const [sessionHasMore, setSessionHasMore] = useState(false);
  const [sessionLoadingMore, setSessionLoadingMore] = useState(false);
  const [sessionLoadMoreError, setSessionLoadMoreError] = useState<string | null>(null);
  // 首屏是否已落地（成功或失败）。独立于 `sessionLoadingMore`：后者只描述
  // 「更旧的一页在拉」，首屏在飞时它是 false —— 拿它冒充首屏就会闪空态。
  const [sessionsHydrated, setSessionsHydrated] = useState(false);
  // `projects.list`: the rows of `GET /api/projects` and the scoped pick.
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  /**
   * T1409 — the live phase / project pick behind refs, so an in-flight local
   * seed read re-checks the **current** gate before it paints (the connection
   * can come back, or a project can be picked, while the read is awaiting).
   */
  const phaseRef = useRef<ConnectionPhase>(phase);
  phaseRef.current = phase;
  const selectedProjectIdRef = useRef<string | null>(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;
  // `404 project_not_found`: the list screen shows this once, then dismisses.
  const [projectNotice, setProjectNotice] = useState<string | null>(null);
  // Foreground + pending permission: highlight the bar (no APNs in V1).
  const [permissionFlash, setPermissionFlash] = useState(0);
  /* ------------------------------------------------------------ local data (T649) */
  /**
   * The device's encrypted local store, added after `server.hello` (the database
   * name is derived from `server_id`). `null` = never opened; a `'failed'` one is
   * kept so the diagnostics sheet can say why and so a boot is not retried in a
   * loop on every render.
   */
  const localRef = useRef<MobileLocalRuntime | null>(null);
  /**
   * T700 — `server_id` of the runtime currently in `localRef`, or `null`.
   *
   * The runtime itself does not record it, and `boot` needs to know whether the
   * open database belongs to the target server (skip), a switch target (close +
   * reopen), or nothing (open). It is a ref because it is bookkeeping, not UI.
   */
  const localServerRef = useRef<string | null>(null);
  /**
   * T700 — the persisted boot anchor, read once at launch.
   *
   * `null` = no anchor (first install, or a corrupt/blank write): the store
   * waits for `server.hello` exactly as before. A non-null value lets an offline
   * cold start open the database before any handshake.
   */
  const [bootAnchor, setBootAnchor] = useState<string | null>(null);
  /** Synchronous mirror of `bootAnchor` so effects never read a stale state. */
  const bootAnchorRef = useRef<string | null>(null);
  /**
   * T1298 — the connection target `bootAnchor` was recorded for (`undefined` =
   * not read yet, `null` = legacy install with no target stored).
   *
   * `connect()` compares the next dial against this: a different target is an
   * address-book host switch and must wait for `server.hello` instead of
   * opening the previous host's database. Same target (or legacy) keeps the
   * offline cold-start / same-host reconnect path.
   */
  const anchorTargetRef = useRef<ConnectionTarget | null | undefined>(undefined);
  /** T1298 — the config of the current dial (what the anchor target is written as). */
  const dialTargetRef = useRef<ConnectionConfig | null>(null);
  /**
   * T1298 — may `planLocalBoot` use the persisted anchor right now?
   *
   * Starts `false` until the boot effect decides (cold start / no dial sets it
   * `true`, a dial sets it from the target comparison). `disconnect()` sets it
   * `false` so the old database is not reopened while sitting on the connect
   * screen; a same-host reconnect sets it back to `true`.
   */
  const [anchorUsable, setAnchorUsable] = useState(false);
  /** Synchronous mirror of `anchorUsable` for async guards after `await`. */
  const anchorUsableRef = useRef(false);
  const applyAnchorUsable = useCallback((value: boolean) => {
    anchorUsableRef.current = value;
    setAnchorUsable(value);
  }, []);
  /**
   * T1298 — which `server_id` the session rows in `state.sessions` belong to.
   *
   * Set when a local seed / authoritative server identity arrives; when a
   * different `server_id` is observed the old host's rows are dropped with
   * `sessions-reset` before the new host's first page/seed can merge in.
   */
  const listServerRef = useRef<string | null>(null);
  /** T1298 — the last authoritative server id (hello or `/api/info`). */
  const authoritativeServerRef = useRef<string | null>(null);
  /** T1298 — `/api/info.server_id`, so the boot/seed plan knows the host before `hello`. */
  const [infoServerId, setInfoServerId] = useState<string | null>(null);
  /**
   * T997 — the persisted anchor **as it was at launch**, frozen once before any
   * `server.hello` of this run can move `bootAnchorRef`.
   *
   * Only the one-shot legacy migration reads it (`deps.lastServerId`): the
   * pre-T756 global pick belonged to the machine that was connected last, so a
   * launch that immediately connects to a different machine B must still write
   * the old pick under A's key. `undefined` = the persisted read has not landed
   * yet; `null` = there is no anchor (first install).
   */
  const launchAnchorRef = useRef<string | null | undefined>(undefined);
  /** True while a boot loop is running; a second trigger only moves the target. */
  const localBootRef = useRef<Promise<void> | null>(null);
  /** The server the running boot loop should converge on (switch-mid-boot). */
  const localBootTargetRef = useRef<string | null>(null);
  const [localData, setLocalData] = useState<LocalDataState>(LOCAL_DATA_OFF);
  /** Diagnostics sink: always on, and never given anything secret. */
  const localWarn = useCallback((message: string, detail?: unknown) => {
    console.warn(message, detail === undefined ? '' : detail);
  }, []);
  // `service.restart`: the flow's state, mirrored in a ref so `reportError`
  // (a stable callback) can tell "the link died because we asked it to".
  const [restart, setRestart] = useState<RestartState>(IDLE_RESTART);
  const restartRef = useRef<RestartState>(IDLE_RESTART);
  const applyRestart = useCallback((next: RestartState) => {
    restartRef.current = next;
    setRestart(next);
  }, []);

  const apiRef = useRef<NiniClient | null>(null);
  const streamRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  /**
   * `server.hello` also arrives on the very first handshake of a connection;
   * only a later one is a **reconnect** — the moment a restarted daemon (empty
   * in-memory §28 FIFO) has to be reconciled with the rows painted here.
   */
  const helloSeenRef = useRef(false);
  /**
   * Steer rows whose `turn.steer_dropped{outcome:"queued"}` notice already fired.
   * A reconnect replays the frame; the toast must not repeat.
   */
  const steerDropToastedRef = useRef(new Set<string>());
  /**
   * §28 reconciler, filled once its `useCallback` is declared below. The event
   * stream is started earlier in render order, so it reads the ref at hello time
   * instead of depending on a `const` that is not initialized yet.
   */
  const reconcileQueueRef = useRef<(sessionId: string | null | undefined) => void>(() => {});
  /** Relay route → address-book resync, wired by `connect` and cleared on teardown. */
  const pairingSyncRef = useRef<(() => void) | null>(null);
  /**
   * T963 — hooks for the one dial `connect()` is waiting to observe: the route
   * frame (with or without a minted token) or a failure before it. Cleared by
   * `tearDown` and settled exactly once.
   */
  const connectFactRef = useRef<{ onRoute(): void; onFailure(): void } | null>(null);
  /** Conversation currently on screen (refreshed on foreground). */
  const openSessionRef = useRef<string | null>(null);
  /**
   * T666 — sessions this device has removed (or is removing).
   *
   * Frames are broadcast to every client, so a replay window or a snapshot read
   * can still name a deleted session. Those ids are filtered out of every page
   * and every frame, which is what stops a ghost row from coming back — the
   * "ghost" is invisible to the reducer, not merely styled out.
   *
   * Seeded from the local database after boot (`deletedSessionState`), so the
   * guard survives a restart.
   */
  const deletedRef = useRef<Set<string>>(new Set());
  /**
   * The subset of `deletedRef` whose delete intent is **not confirmed** yet. A
   * pending deletion may still be rolled back, so the frame guard re-writes the
   * tombstone but never drains the body (a purge cannot be undone).
   */
  const pendingDeleteRef = useRef<Set<string>>(new Set());
  /** The reconnect replay, installed once the local layer is open. */
  const replayRef = useRef<(() => Promise<void>) | null>(null);
  /** One replay at a time: `server.hello` and boot can both ask. */
  const replayRunRef = useRef<Promise<void> | null>(null);
  /** T701: the single delayed replay armed by a recorded backoff stamp. */
  const replayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** One `DELETE` per session at a time (a double tap is one intent, one send). */
  const deleteInFlightRef = useRef<Set<string>>(new Set());
  /** `pinVersion` when the session page was requested (see `applySessionsPage`). */
  const requestPinVersionRef = useRef(0);
  /**
   * `501 projects_unsupported` seen on this connection: the capability bit is
   * then a lie for creates, so every later body goes back to `{}` (contract
   * §3.1 degradation). Reset on teardown, like the project scope.
   */
  const projectCreateUnsupportedRef = useRef(false);
  /** Backgrounded: no new request may start until the app is active again. */
  const pausedRef = useRef(false);
  /**
   * 回合态（2026-12-08）：提交成功后置 `pendingTurn`，等 `turn.started` 接手时
   * 撤掉这个 10 s 兜底 —— agent 永不回包时停止按钮也不能卡死。
   */
  const pendingTurnTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  /**
   * T698（ADR v2 §7.2）：首帧状态 + 4 s 计时器，按会话。
   *
   * 归属是 **store**：组件只读 `firstFrame[id]`，不自己计时（避免两套真相）。
   * 只在「本地没命中、要走网络补读」时建立；落地 / 失败 / 切走 / 删除 / 重试
   * 全部清掉，禁止跨会话继承。
   */
  const [firstFrame, setFirstFrame] = useState<Record<string, FirstFrameState>>({});
  const firstFrameRef = useRef(firstFrame);
  firstFrameRef.current = firstFrame;
  const firstFrameTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  /** `primeSession` 的本进程去重（一个会话一次本地读）+ 并发 single-flight。 */
  const primedRef = useRef(new Set<string>());
  const primePendingRef = useRef(new Map<string, Promise<boolean>>());
  /** Latest reducer state for callbacks that must not be re-created each render. */
  const stateRef = useRef(state);
  stateRef.current = state;
  /** Requests started by the background guard (for diagnostics/tests). */
  const canRequest = () => !pausedRef.current;

  /**
   * Design §7: background shell jobs are pull-only (`GET /api/shell/jobs`) and
   * carry no event, so the tail row refreshes on exactly three triggers —
   * open / switch (inside `openSession`), `turn.finished` and the foreground
   * resume (`refreshTail` re-opens the session, which pulls again). The
   * controller owns the capability gate, the `?session=` path, the per-session
   * in-flight dedupe and the "switch clears the previous rows" rule; this
   * provider only hands it the transport and the two reducer actions.
   */
  const capabilitiesRef = useRef<string[] | null>(null);
  capabilitiesRef.current = capabilities;
  // T1301 — restart is super-admin only; the ref lets `startRestart` re-check
  // the connect-time role snapshot at call time.
  const actorRoleRef = useRef<string | null>(null);
  actorRoleRef.current = actorRole;
  /** T842: `/api/info.effective`, mirrored for the same per-request reads. */
  const effectiveRef = useRef<EffectivePolicy | null>(null);
  effectiveRef.current = effective;
  /**
   * T756 — the connected daemon's `server_id` (`/api/info`), the machine every
   * persisted filter is keyed by. Written by `loadModelInfo` *before* the agent
   * catalogue and the project scope are read (both restore from it), cleared on
   * teardown: a disconnect means "no machine", and nothing may be written then.
   */
  const serverIdRef = useRef<string | null>(null);
  /**
   * T818: how REST travels, mirrored in a ref for the same reason as
   * `capabilitiesRef` — the project scope and the create guard ask whether this
   * connection is a §43 guest exactly when the request is built.
   */
  const transportRef = useRef(transport);
  transportRef.current = transport;
  /**
   * The session-list agent filter, mirrored in a ref: the project scope reads it
   * on every page request (`agentId()`), and a state update alone would only be
   * visible after the next render — a page asked for in the same tick would
   * still carry the old scope.
   */
  const sessionAgentFilterRef = useRef<string | null>(null);
  sessionAgentFilterRef.current = sessionAgentFilter;
  const setSessionAgentFilterValue = useCallback((agentId: string | null) => {
    sessionAgentFilterRef.current = agentId;
    setSessionAgentFilter(agentId);
  }, []);
  // `GET /api/workspaces` cache — the writable roots a session may move into.
  // Invalidated on register and on a new connection.
  const workspaceRootsRef = useRef<WorkspaceRoots | null>(null);
  const jobsRef = useRef<JobsController | null>(null);
  if (jobsRef.current === null) {
    jobsRef.current = createJobsController({
      capable: () => hasJobsCapability(capabilitiesRef.current),
      // A paused app must not start a request (`pausedRef` is read at call time).
      canRequest,
      fetch: (path) => {
        const http = apiRef.current;
        // No client ⇒ reject; the controller swallows it as "no jobs".
        if (!http) return Promise.reject(new Error('not connected'));
        return http.transport.request<unknown>('GET', path);
      },
      onJobs: (sessionId, items) => dispatch({ type: 'jobs', sessionId, items }),
      onClear: (sessionId) => dispatch({ type: 'jobs', sessionId, items: [] }),
    });
  }
  const loadJobs = useCallback(
    (sessionId: string) => jobsRef.current?.load(sessionId) ?? Promise.resolve(false),
    [],
  );

  /**
   * §40: `POST /api/questions/{id}` — the **only** way an answer leaves the
   * phone. `by:"mobile"` is what makes another device's card read
   * 「已在其它设备回答」. The response wins: first-answer-wins is the service's
   * rule, so a second submit renders the stored answers, not ours.
   */
  const submitQuestion = useCallback(async (requestId: string, answers: string[][]) => {
    const http = apiRef.current;
    if (!http) return false;
    dispatch({ type: 'question-submitting', id: requestId });
    try {
      const raw = await http.transport.request<unknown>(
        'POST',
        `/api/questions/${encodeURIComponent(requestId)}`,
        { answers, by: 'mobile' },
      );
      const resolution = parseQuestionSubmit(raw, requestId);
      if (resolution) {
        dispatch({ type: 'question-resolution', id: requestId, resolution });
        return true;
      }
      // A 200 the client cannot read is still a failed submit (never pretend it
      // landed): the card offers 重试 and keeps the draft.
      dispatch({
        type: 'question-failed',
        id: requestId,
        error: { kind: 'other', code: '', message: t('mobile.errorBanner.noDetail') },
      });
      return false;
    } catch (error) {
      dispatch({ type: 'question-failed', id: requestId, error: classifyQuestionError(error) });
      return false;
    }
  }, []);

  /**
   * §40: `GET /api/questions?session=` — the REST backstop for cards that were
   * already pending before this app loaded. Capability bit absent (old daemon)
   * ⇒ **no request at all**. Coalesced per session; failures stay silent
   * because `question.requested` is the primary path.
   */
  const refreshQuestions = useCallback(async (sessionId: string) => {
    const http = apiRef.current;
    if (!http || !sessionId) return false;
    if (!hasQuestionCapability(capabilitiesRef.current)) return false;
    if (questionReadsInFlightRef.current.has(sessionId)) return false;
    questionReadsInFlightRef.current.add(sessionId);
    try {
      const raw = await http.transport.request<unknown>(
        'GET',
        `/api/questions?session=${encodeURIComponent(sessionId)}`,
      );
      dispatch({ type: 'questions-merged', requests: parseQuestionList(raw) });
      return true;
    } catch {
      return false;
    } finally {
      questionReadsInFlightRef.current.delete(sessionId);
    }
  }, []);

  /* -------------------------------------------------------- favorites (§38) */
  /**
   * 收藏的回合列表（会话标题 / 模型 / 时间 / 正文快照），服务端为准。
   *
   * Provider state（不进 reducer）：收藏与「当前会话的消息」无关，事件也不
   * 经过会话投影；放这里与 `projects` 同一归属，且 `handleEvent` 通过 ref 读
   * 最新值，避免把整条事件回调重建一次。
   */
  const [favorites, setFavorites] = useState<FavoriteTurn[]>([]);
  const favoritesRef = useRef<FavoriteTurn[]>([]);
  favoritesRef.current = favorites;
  /** `/api/info` advertised `favorites`; a 404 on the routes also clears it. */
  const [favoritesAvailable, setFavoritesAvailable] = useState(false);
  /** A `GET /api/favorites` is in flight (the panel's first-paint spinner). */
  const [favoritesLoading, setFavoritesLoading] = useState(false);
  const favoritesInFlightRef = useRef(false);
  /** §40: one `GET /api/questions?session=` per session at a time. */
  const questionReadsInFlightRef = useRef<Set<string>>(new Set());
  /** Per-daemon cache key scope (see `favoritesScopeOf`). */
  const favoritesScopeRef = useRef('');
  favoritesScopeRef.current = favoritesScopeOf(config);

  /**
   * Adopt `items` as the list, then best-effort persist the snapshot.
   *
   * The cache is a *copy*, never a source of truth: a failed write is a
   * diagnostics warning (the server already has the row), which is exactly why
   * it is not painted over the UI.
   */
  const applyFavorites = useCallback(
    (items: FavoriteTurn[]) => {
      favoritesRef.current = items;
      setFavorites(items);
      void writeFavoritesCache(favoritesStorage, favoritesScopeRef.current, items).then((ok) => {
        if (!ok) localWarn('[nini-favorites] the cache snapshot did not land');
      });
    },
    [localWarn],
  );

  /** Boot-time snapshot: paint it without echoing a write back to storage. */
  const hydrateFavorites = useCallback((items: FavoriteTurn[]) => {
    favoritesRef.current = items;
    setFavorites(items);
  }, []);

  /**
   * §38.2 `GET /api/favorites` — the one full read. Coalesced (info handshake,
   * panel open and an unknown `added` event can all ask) and silent on failure
   * except for one diagnostics line; a 404 means "old daemon", not an error.
   */
  const loadFavorites = useCallback(async (): Promise<boolean> => {
    if (!hasFavoritesCapability(capabilitiesRef.current)) return false;
    const client = apiRef.current;
    if (!client) return false;
    if (favoritesInFlightRef.current) return false;
    favoritesInFlightRef.current = true;
    setFavoritesLoading(true);
    try {
      const raw = await client.transport.request<unknown>('GET', FAVORITES_PATH);
      applyFavorites(parseFavorites(raw));
      setFavoritesAvailable(true);
      return true;
    } catch (error) {
      if (isUnsupportedFavoritesError(error)) setFavoritesAvailable(false);
      localWarn('[nini-favorites] the list did not load', error);
      return false;
    } finally {
      favoritesInFlightRef.current = false;
      setFavoritesLoading(false);
    }
  }, [applyFavorites, localWarn]);

  /** Offline-first read of the last snapshot for this daemon (boot / connect). */
  useEffect(() => {
    const scope = favoritesScopeRef.current;
    if (!scope) return;
    let alive = true;
    void readFavoritesCache(favoritesStorage, scope).then((items) => {
      if (!alive || items.length === 0) return;
      // A live GET that already answered wins over the snapshot.
      if (favoritesRef.current.length > 0) return;
      hydrateFavorites(items);
    });
    return () => {
      alive = false;
    };
  }, [config, hydrateFavorites]);

  /**
   * §38.2 `POST /api/favorites` — optimistic, idempotent by message id.
   *
   * The star flips before the round-trip; the service's authoritative row
   * (its `savedAt`) replaces the optimistic one when it lands, and a failure
   * removes exactly this id so a concurrent `favorites.changed` is not rolled
   * back with it. A repeated POST (`created:false`) is not an error.
   */
  const addFavorite = useCallback(
    async (input: FavoriteInput): Promise<{ ok: boolean; error?: string }> => {
      if (!hasFavoritesCapability(capabilitiesRef.current)) {
        return { ok: false, error: t('mobile.favorites.error.unsupported') };
      }
      const built = favoriteBody(input);
      if (!built.ok) return { ok: false, error: t(favoriteProblemKey(built.problem)) };
      const optimistic = parseFavoriteTurn({
        ...built.body,
        savedAt: new Date().toISOString(),
      });
      if (optimistic === null) return { ok: false, error: t('mobile.favorites.error.invalid') };
      const before = favoritesRef.current;
      const previous = before.find((item) => item.id === optimistic.id);
      applyFavorites(withFavorite(before, optimistic));
      const rollback = () => {
        const rest = favoritesRef.current.filter((item) => item.id !== optimistic.id);
        applyFavorites(previous ? withFavorite(rest, previous) : rest);
      };
      const client = apiRef.current;
      if (!client) {
        rollback();
        return { ok: false, error: t('mobile.favorites.error.offline') };
      }
      try {
        const raw = await client.transport.request<unknown>('POST', FAVORITES_PATH, built.body);
        const saved = favoriteFromPostResponse(raw);
        if (saved) applyFavorites(withFavorite(favoritesRef.current, saved));
        return { ok: true };
      } catch (error) {
        rollback();
        if (isUnsupportedFavoritesError(error)) setFavoritesAvailable(false);
        return { ok: false, error: t(favoriteErrorKey(error)) };
      }
    },
    [applyFavorites],
  );

  /**
   * §38.2 `DELETE /api/favorites/{id}` — optimistic, and `removed:false` (200)
   * counts as success: the other device was simply first.
   */
  const removeFavorite = useCallback(
    async (id: string): Promise<{ ok: boolean; error?: string }> => {
      if (!hasFavoritesCapability(capabilitiesRef.current)) {
        return { ok: false, error: t('mobile.favorites.error.unsupported') };
      }
      const before = favoritesRef.current;
      if (!isFavoritedIn(before, id)) return { ok: true };
      applyFavorites(withoutFavorite(before, id));
      const client = apiRef.current;
      if (!client) {
        applyFavorites(before);
        return { ok: false, error: t('mobile.favorites.error.offlineWrite') };
      }
      try {
        await client.transport.request<unknown>('DELETE', favoriteDeletePath(id));
        return { ok: true };
      } catch (error) {
        const lost = before.find((item) => item.id === id);
        applyFavorites(lost ? withFavorite(favoritesRef.current, lost) : before);
        if (isUnsupportedFavoritesError(error)) setFavoritesAvailable(false);
        return { ok: false, error: t(favoriteErrorKey(error)) };
      }
    },
    [applyFavorites],
  );

  /** §38.2 `DELETE /api/favorites` — 清空（the panel already confirmed). */
  const clearFavorites = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    if (!hasFavoritesCapability(capabilitiesRef.current)) {
      return { ok: false, error: t('mobile.favorites.error.unsupported') };
    }
    const before = favoritesRef.current;
    if (before.length === 0) return { ok: true };
    applyFavorites([]);
    const restore = () =>
      applyFavorites(before.reduce<FavoriteTurn[]>((acc, item) => withFavorite(acc, item), favoritesRef.current));
    const client = apiRef.current;
    if (!client) {
      restore();
      return { ok: false, error: t('mobile.favorites.error.offlineWrite') };
    }
    try {
      await client.transport.request<unknown>('DELETE', FAVORITES_PATH);
      return { ok: true };
    } catch (error) {
      restore();
      if (isUnsupportedFavoritesError(error)) setFavoritesAvailable(false);
      return { ok: false, error: t(favoriteErrorKey(error)) };
    }
  }, [applyFavorites]);

  /**
   * The star's state. Reads the ref (updated in render), so a memoised bubble
   * sees the current answer without subscribing to the whole list.
   */
  const isFavorited = useCallback((id: string) => isFavoritedIn(favoritesRef.current, id), []);

  const reportError = useCallback((code: string, error: unknown) => {
    const nextCode = errorCode(error) ?? code;
    // T730 parity: 「这个会话已经不在了」 is a sentence, not an HTTP status. A
    // session that the authority no longer holds gets the readable line and
    // **no technical detail** — the page and the toast must never print 404.
    // Only session-scoped operations may read a bare 404 that way; a 404 from
    // `GET /api/agents` is 「no such route」, not a deleted conversation.
    const sessionScoped =
      code === 'snapshot' || code === 'messages' || code === 'delete' || code === 'prompt';
    const gone = sessionGoneCopy(error, { strict404: !sessionScoped });
    if (gone) {
      dispatch({ type: 'error', code: nextCode, message: gone.line, retryable: false });
      return;
    }
    const message = errorMessage(error);
    // The raw line always names the code the banner folded with, then whatever
    // the failure itself carries (status / path / message).
    const rawDetail = errorDetail(error);
    const detail = rawDetail.includes(`code: ${nextCode}`)
      ? rawDetail
      : [`code: ${nextCode}`, rawDetail].filter(Boolean).join('\n');
    // A restart deliberately kills the socket, so the drop that follows is
    // expected. Painting 「连接已断开」 here would read as "the restart broke
    // it"; the transport's own backoff reconnects, and the restart row says
    // what is happening. Only link errors are dropped — a real 4xx still shows.
    if (restartSuppressesError(restartRef.current.phase, { code: nextCode, message })) return;
    // T1217: contract §43 refusal — keep the named `capability` so the banner
    // can say 「缺少权限：<capability>」 instead of a generic server error.
    // Only a 403 / §43 code carries it: never let a stray body field turn a
    // 500 into 「缺少权限」.
    const rawStatus =
      error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
    const status = typeof rawStatus === 'number' ? rawStatus : undefined;
    const denied =
      status === 403 ||
      nextCode === 'guest_forbidden' ||
      nextCode === 'agent_tools_denied';
    const capability = denied ? errorCapability(error) : '';
    const approvalId = denied ? errorApprovalId(error) : '';
    const reason = denied ? errorRefusalReason(error) : '';
    const detailWithRefusal =
      approvalId || reason
        ? [detail, reason ? `reason: ${reason}` : '', approvalId ? `approval_id: ${approvalId}` : '']
            .filter(Boolean)
            .join('\n')
        : detail;
    dispatch({
      type: 'error',
      code: nextCode,
      message,
      detail: detailWithRefusal,
      ...(capability ? { capability } : {}),
      ...(reason ? { reason } : {}),
      ...(approvalId ? { approvalId } : {}),
      retryable: errorRetryable(error),
    });
  }, []);

  const handleEvent = useCallback(
    (event: EventEnvelope) => {
      // `seqRef` is the `since=` cursor of the next resume, so it may only move
      // from durable events. `server.heartbeat`, `ack` and `error` carry the live
      // max seq: advancing from one while a replay is still in flight would make
      // the next resume skip the gap (`bus.py`, `SEQ_SHARED_FRAMES`). The reducer
      // applies the same exclusion.
      if (typeof event.seq === 'number' && event.seq > 0 && !SEQ_SHARED_FRAMES.has(event.type)) {
        seqRef.current = Math.max(seqRef.current, event.seq);
      }
      // 2026-12-08：回合开始 / 结束是 `pendingTurn` 的交接点 —— 撤掉该会话的
      // 10 s 兜底定时器（标记本身由 reducer 在同一个 dispatch 里清掉）。
      if (
        event.type === 'turn.started' ||
        event.type === 'turn.finished' ||
        event.type === 'error'
      ) {
        const data = (event.data ?? {}) as { session_id?: unknown };
        const sessionId =
          typeof event.session === 'string' && event.session
            ? event.session
            : typeof data.session_id === 'string'
              ? data.session_id
              : null;
        if (sessionId !== null) {
          const timer = pendingTurnTimersRef.current.get(sessionId);
          if (timer !== undefined) {
            clearTimeout(timer);
            pendingTurnTimersRef.current.delete(sessionId);
          }
        }
      }
      // T666: a deletion this device made must survive a frame that names it.
      // The cursor above has already advanced (skipping a frame is not skipping
      // a watermark); the projection is still fed so its cursor keeps up, and the
      // deletion is re-asserted *after* the row lands — a late `message.created`
      // must not outlive the tombstone. `session.deleted` itself is applied
      // normally: the reducer's drop is idempotent and is the same outcome.
      if (deletedRef.current.size > 0 && event.type !== 'session.deleted') {
        const touched = eventSessionIds(event);
        if (touched.some((id) => deletedRef.current.has(id))) {
          void localRef.current?.projection
            ?.feed(event)
            .then(() => {
              const layer = localRef.current?.layer ?? null;
              // No local layer: this set is the only record, so keep it.
              if (!layer) return;
              for (const id of touched) {
                if (!deletedRef.current.has(id)) continue;
                void reassertDeletedSession(
                  layer,
                  id,
                  { pending: pendingDeleteRef.current.has(id) },
                  localWarn,
                );
              }
            })
            .catch((error) => {
              localWarn('[nini-sync] projection did not apply a frame', error);
            });
          return;
        }
      }
      animateLayoutFor(stateRef.current, { type: 'event', event });
      dispatch({ type: 'event', event });
      // T664: the encrypted cache follows the same stream. `feed` is queued
      // inside the projection, so a rebuild in flight cannot reorder a live
      // frame; a failure is a warning (the network path already rendered), never
      // an exception into the socket loop.
      void localRef.current?.projection?.feed(event).catch((error) => {
        localWarn('[nini-sync] projection did not apply a frame', error);
      });
      // Design §7: shell jobs have no event, and a job can appear or exit inside
      // the turn — so the tail row is refreshed once the turn is over. Only the
      // conversation on screen pulls: a background session's turn end must not
      // fetch a list nobody will paint.
      if (event.type === 'turn.finished') {
        const data = (event.data ?? {}) as { session_id?: unknown };
        const sessionId =
          typeof event.session === 'string' && event.session
            ? event.session
            : typeof data.session_id === 'string'
              ? data.session_id
              : null;
        if (sessionId !== null && sessionId === openSessionRef.current) void loadJobs(sessionId);
      }
      // §38.3 `favorites.changed` — applied **incrementally** (no full re-pull):
      // `removed` drops one id, `cleared` empties, and an `added` for an id we
      // already hold (our own POST echoed back, or a replayed seq) changes
      // nothing. Only an `added` whose row we do not have needs the content —
      // the frame carries just the id — so that case takes one coalesced GET.
      if (event.type === 'favorites.changed') {
        const plan = applyFavoritesEvent(favoritesRef.current, event.data);
        if (plan.reload) {
          void loadFavorites();
        } else if (!plan.ignored) {
          applyFavorites(plan.items);
        }
        // The frame's `count` is the service's post-change total. When it does
        // not match what we hold, the list has drifted — most importantly the
        // §38.2 200-row cap: a 201st save evicts the oldest row and no
        // `removed` frame is sent for it. One GET re-syncs instead of leaving a
        // ghost row on screen.
        if (
          !plan.ignored &&
          !plan.reload &&
          plan.count !== null &&
          plan.count !== favoritesRef.current.length
        ) {
          void loadFavorites();
        }
      }
      // ADR-0007 §4.3: a steer only lands at a step boundary, and a pure-text
      // turn has none — the service turns it into a queued prompt. The chip
      // changes, but nothing else tells the user their 插话 did not land. One
      // toast per message id (a reconnect replays the same frame); `discarded`
      // is a withdrawal the user asked for, so it stays silent.
      if (event.type === 'turn.steer_dropped') {
        const data = (event.data ?? {}) as {
          message_id?: unknown;
          outcome?: unknown;
          position?: unknown;
        };
        const messageId = typeof data.message_id === 'string' ? data.message_id : '';
        const queued = data.outcome !== 'discarded';
        if (messageId && queued && !steerDropToastedRef.current.has(messageId)) {
          steerDropToastedRef.current.add(messageId);
          if (steerDropToastedRef.current.size > 200) steerDropToastedRef.current.clear();
          const position =
            typeof data.position === 'number' && data.position >= 1 ? data.position : null;
          dispatch({
            type: 'notice',
            text:
              position === null
                ? t('mobile.steer.droppedQueuedAny')
                : t('mobile.steer.droppedQueued', { position }),
            reason: 'steer_queued',
          });
        }
      }
    },
    [applyFavorites, loadFavorites, loadJobs, localWarn],
  );

  const handlePhase = useCallback((next: ConnectionPhase, detail: string) => {
    setPhase(next);
    setPhaseDetail(detail);
  }, []);

  /**
   * T666 — replay every pending deletion once.
   *
   * Coalesced (boot and `server.hello` can both ask), and a no-op until the
   * local layer is open and has installed `replayRef`. A failed replay leaves
   * the intent pending, so the next reconnect tries again.
   */
  const runLocalReplay = useCallback((): Promise<void> => {
    if (replayRunRef.current) return replayRunRef.current;
    const run = (replayRef.current?.() ?? Promise.resolve())
      .catch((error: unknown) => localWarn('[nini-local] delete replay failed', error))
      .finally(() => {
        replayRunRef.current = null;
      });
    replayRunRef.current = run;
    return run;
  }, [localWarn]);

  /**
   * T701 — one delayed replay, at most one outstanding.
   *
   * A transient failure (`retry`) records the package's backoff on the intent;
   * this timer fires when that backoff is up so a 5xx does not wait for the next
   * reconnect. It is *one* timer (re-arming replaces it) and the loop itself
   * refuses intents whose stamp is still in the future — neither path can spin.
   */
  const scheduleLocalReplay = useCallback(
    (delayMs: number) => {
      if (replayTimerRef.current !== null) clearTimeout(replayTimerRef.current);
      replayTimerRef.current = setTimeout(() => {
        replayTimerRef.current = null;
        void runLocalReplay();
      }, Math.max(250, Math.min(delayMs, 30_000)));
    },
    [runLocalReplay],
  );

  const startEvents = useCallback(
    (client: NiniClient) => {
      streamRef.current?.abort();
      const controller = new AbortController();
      streamRef.current = controller;
      // A reconnect is the right moment to retry a projection that stalled on
      // two consecutive gaps (the server's window may have moved again).
      localRef.current?.projection?.resume();
      const iterable = client.events(seqRef.current, {
        signal: controller.signal,
        onStatus: (status, detail) => {
          const next = mapPhase(status);
          handlePhase(next, detail ?? '');
          // T963: a failure/reconnect before the route settles "no token on
          // this dial" immediately, so `connect()` cannot hang on a dead relay.
          if (next !== 'online' && next !== 'connecting' && next !== 'idle') {
            connectFactRef.current?.onFailure();
          }
          // T701: the link is back — the moment to send what was written while
          // it was down. A cold offline start never sees a *second* hello, so
          // the phase transition is the reliable trigger; the loop itself is
          // coalesced and respects each intent's backoff. A new connection also
          // re-arms intents an earlier connection parked (attempts back to 0),
          // so a long offline window cannot spend the budget for ever.
          if (next === 'online') {
            void (async () => {
              const current = localRef.current;
              if (current?.status === 'open' && current.layer) {
                await current.layer
                  .rearmWrites(['rename', 'pin', 'delete'])
                  .catch(() => undefined);
              }
              await runLocalReplay();
            })();
          }
        },
        onHello: () => {
          if (!helloSeenRef.current) {
            helloSeenRef.current = true;
            return;
          }
          // Reconnect: a daemon may have restarted between the two handshakes,
          // and its §28 FIFO is memory-only. Re-read the open conversation's
          // queue so ghost rows cannot survive the reconnect.
          reconcileQueueRef.current(openSessionRef.current);
          // T701: and every intent written while offline (rename / pin / delete)
          // is sent now, in the order it was expressed.
          void runLocalReplay();
        },
        onError: (error) => reportError('socket', error),
        onMachine: () => {
          pairingSyncRef.current?.();
          // T963: the route frame landed — observe whether it minted a token.
          connectFactRef.current?.onRoute();
        },
        onFatal: (message) => {
          connectFactRef.current?.onFailure();
          handlePhase('error', message);
          reportError('relay', new Error(message));
        },
      });
      void (async () => {
        try {
          for await (const event of iterable) handleEvent(event);
        } catch (error) {
          // A background pause aborts the stream on purpose: not an error.
          if (isAbortError(error)) return;
          reportError('stream', error);
        }
      })();
    },
    [handleEvent, handlePhase, reportError, runLocalReplay],
  );

  /**
   * Background: kill the socket/timers and mark the store paused so a stray
   * effect cannot start a request. Local state stays exactly as it was.
   */
  const pauseForBackground = useCallback(() => {
    if (pausedRef.current) return;
    pausedRef.current = true;
    streamRef.current?.abort();
    streamRef.current = null;
    apiRef.current?.suspend();
    handlePhase('offline', t('mobile.phase.background'));
    if (__DEV__) console.log('[nini] background · stats', requestStats());
  }, [handlePhase]);

  /** Foreground: re-attach from `seqRef` (the last applied seq) — no gaps. */
  const resumeFromBackground = useCallback(() => {
    pausedRef.current = false;
    const client = apiRef.current;
    if (!client) return;
    handlePhase('reconnecting', t('mobile.phase.resume', { seq: seqRef.current }));
    startEvents(client);
    if (__DEV__) console.log('[nini] foreground · stats', requestStats());
  }, [handlePhase, startEvents]);

  /**
   * T1298 — adopt the authoritative host for the session list.
   *
   * Called as soon as a `server_id` is known (`/api/info` and `server.hello`)
   * and when the local boot targets a server. If the list was painted for a
   * different machine, the reducer cannot remove those rows by merging pages
   * (it folds by id), so dispatch the one reset here — before the new host's
   * first page or local seed lands — and mark the first paint as loading again.
   */
  const adoptListServer = useCallback((rawServerId: string | null | undefined) => {
    const next = typeof rawServerId === 'string' ? rawServerId.trim() : '';
    if (!next) return;
    if (
      shouldResetSessionListForServer({
        listServerId: listServerRef.current,
        nextServerId: next,
      })
    ) {
      dispatch({ type: 'sessions-reset' });
      setSessionsHydrated(false);
      setSessionLoadMoreError(null);
    }
    listServerRef.current = next;
  }, []);

  /**
   * T700 — close the local runtime and reset everything that is per-database.
   *
   * Extracted from `tearDown` so the boot effect can close on its own (machine
   * switch / unmount) without touching the network state. The ghost guard and
   * replay are seeded from the database, so they are reset with it.
   */
  const closeLocal = useCallback(() => {
    const local = localRef.current;
    localRef.current = null;
    localServerRef.current = null;
    deletedRef.current = new Set();
    pendingDeleteRef.current = new Set();
    replayRef.current = null;
    replayRunRef.current = null;
    // T701: a scheduled replay belongs to that database — it must not fire for
    // the next one.
    if (replayTimerRef.current !== null) clearTimeout(replayTimerRef.current);
    replayTimerRef.current = null;
    setLocalData(LOCAL_DATA_OFF);
    if (local) void local.close();
  }, []);

  /**
   * T700 — `keepLocal` keeps the open database across a reconnect.
   *
   * `connect` no longer closes it: a cold start opens the library from the
   * anchor *before* the network attempt, and closing it inside `connect`'s
   * `tearDown` would undo that offline read one tick later. A real machine
   * switch is detected at `server.hello` (the boot plan re-opens the new
   * database), and a manual disconnect still closes it (default).
   */
  const tearDown = useCallback((options?: { keepLocal?: boolean }) => {
    streamRef.current?.abort();
    streamRef.current = null;
    apiRef.current?.close();
    apiRef.current = null;
    pairingSyncRef.current = null;
    // T963: settle a pending connect fact as "not observed" so a superseded or
    // torn-down dial cannot leave its caller waiting for the timeout.
    connectFactRef.current?.onFailure();
    connectFactRef.current = null;
    setApi(null);
    setTransport(null);
    setModel(null);
    setModelSource('echo');
    setProviderId(null);
    setCapabilities(null);
    setEffective(null);
    effectiveRef.current = null;
    setActorRole(null);
    setProviders(null);
    setProvidersError(undefined);
    setAgents(null);
    setAgentsError(undefined);
    setSelectedAgent(null);
    // T756: no connection, no machine — a filter written from here would be
    // attributed to the wrong daemon (and `null` is what makes it write nothing).
    serverIdRef.current = null;
    // T1298: the next connection is a new list scope until a host proves itself.
    authoritativeServerRef.current = null;
    listServerRef.current = null;
    setInfoServerId(null);
    // A new connection starts from the built-in engine (the next `/api/agents`
    // decides), never from the previous daemon's filter.
    setSessionAgentFilterValue(null);
    seqRef.current = 0;
    openSessionRef.current = null;
    // A new connection starts a new stream: its first `server.hello` is not a
    // reconnect and must not trigger a queue reconcile of the old daemon's rows.
    helloSeenRef.current = false;
    setSessionHasMore(false);
    setSessionLoadingMore(false);
    setSessionLoadMoreError(null);
    // A new connection is a new first paint: 「首屏加载中」 until it lands.
    setSessionsHydrated(false);
    // The next connection may be a different daemon: no session owns jobs, and
    // the project pick is re-read from storage by the next `start()`.
    jobsRef.current?.reset();
    projectScopeRef.current?.reset();
    projectCreateUnsupportedRef.current = false;
    setProjects([]);
    setSelectedProjectId(null);
    setProjectNotice(null);
    pausedRef.current = false;
    // T700: the database outlives a reconnect (`keepLocal`); only a manual
    // disconnect or a machine switch closes it (see `closeLocal`).
    if (!options?.keepLocal) closeLocal();
  }, [setSessionAgentFilterValue, closeLocal]);

  /**
   * ADR-0006 + T840: fetch the agent catalogue.
   *
   * Called when `/api/info` says this daemon can have a catalogue: a router
   * (`agents.multi`), or any `runtime === "adapter"` daemon — the single-profile
   * one whose external agent exists only in this answer (`needsAgentCatalogue`).
   * A pre-T812 404 is still the benign "no catalogue" path.
   */
  const loadAgents = useCallback(async () => {
    const http = apiRef.current;
    if (!http) return false;
    try {
      const raw = await http.transport.request<unknown>('GET', '/api/agents');
      const catalogue = parseAgents(raw);
      // T840: a catalogue no longer implies a router (T812 lists the built-in
      // row on every daemon). Only `agents.multi` makes the built-in engine the
      // right default list filter: elsewhere `?agent=<core>` is a 404
      // (`unknown_agent`) and the list would open empty.
      const multi = isMultiAgent(capabilitiesRef.current);
      // T1300 / T1302: a caller without agents.select has no agent filter entry
      // and must not send `?agent=`; keep the stored preference for a later
      // permission grant but normalize this state to null.
      const permitted = canUseAgentFilter(effectiveRef.current);
      setAgents(catalogue);
      setAgentsError(undefined);
      // Keep the user's pick when it still exists; otherwise start on default.
      setSelectedAgent((current) =>
        current && catalogue.items.some((item) => item.id === current)
          ? current
          : defaultAgentId(catalogue),
      );
      // The list filter lands on the built-in engine unless the pick is still
      // in the catalogue (「Nini 主引擎」, or 所有 agent without a core row).
      const current = permitted ? sessionAgentFilterRef.current : null;
      const keepFilter = current && catalogue.items.some((item) => item.id === current);
      // T756: the filter is per machine, so a cold start restores **this**
      // machine's pick (`nini.agent.v1.<server_id>`) instead of always opening
      // on the catalogue default. It is validated against the catalogue that
      // just answered: an id this daemon does not have (another machine's agent,
      // or one removed since) must never go on the wire — the built-in engine is
      // the fallback. A null `current` is a fresh connection: only then may the
      // saved pick decide. A stale `current` (the catalogue changed under a live
      // filter) keeps today's rule — core, not the older saved value.
      const saved = permitted
        ? await readAgentPick(projectScopeStorage, serverIdRef.current)
        : { saved: false, agent: null };
      const restored = restoredAgentFilter(catalogue, saved);
      const validated = keepFilter
        ? current
        : current
          ? coreAgentId(catalogue)
          : restored
            ? restored.agent // a saved 所有 agent (`null`) is a real choice too
            : permitted
              ? coreAgentId(catalogue)
              : null;
      // T840: 所有 agent on a single-profile daemon — the pre-catalogue wire. Only
      // a router may default the list to its built-in engine.
      const next = multi ? validated : null;
      if (multi && restored?.fallenBack) {
        // Self-heal: the dead id is replaced on disk, so the next launch does
        // not retry a pick this machine can never honour.
        void writeAgentPick(projectScopeStorage, serverIdRef.current, next);
      }
      // T754: the catalogue **publishing** the default agent for a cold start is
      // not a user pick. `adoptAgentFilter` re-bases the list scope on it, so the
      // first page requested before this answer (key `*|`) is not treated as
      // 「another scope's rows」 — that `sessions-reset` was the 「内容 → 空」 flash.
      projectScopeRef.current?.adoptAgentFilter(next);
      return true;
    } catch (error) {
      // Not fatal: no chip/badge, i.e. exactly the single-agent layout.
      setAgents(null);
      setAgentsError(errorMessage(error));
      setSelectedAgent(null);
      // No catalogue ⇒ no `?agent=`; the list stays unfiltered.
      setSessionAgentFilterValue(null);
      return false;
    }
  }, [setSessionAgentFilterValue]);

  // T998 (B) — in-memory only on purpose; see the `selectedAgent` comment for
  // why new-session binding is not persisted.
  const selectAgent = useCallback((id: string) => {
    if (id) setSelectedAgent(id);
  }, []);

  /** Read the model from `/api/info`; older services just leave echo in place. */
  const loadModelInfo = useCallback(
    async (client: NiniClient) => {
      try {
        const info = (await client.info({ cache: false })) as Record<string, unknown>;
        const nextModel = typeof info.model === 'string' && info.model ? info.model : null;
        setModel(nextModel);
        setModelSource(typeof info.model_source === 'string' ? info.model_source : 'echo');
        setProviderId(typeof info.provider_id === 'string' ? info.provider_id : null);
        // Contract §32: `sessions.pin` only exists when the service advertises it;
        // an older service answers without the field, which hides the entry.
        const capabilities = Array.isArray(info.capabilities)
          ? info.capabilities.filter((item): item is string => typeof item === 'string')
          : [];
        setCapabilities(capabilities);
        // Contract §34 budget bar: `null` on a daemon that omits the block.
        setTurnBudget(budgetFromServer(info));
        // T842 / contract §48: the caller's own effective bits (T834). Absent
        // on an old daemon -> `null` -> the legacy inference chain below.
        const nextEffective = parseEffectivePolicy(info.effective);
        setEffective(nextEffective);
        effectiveRef.current = nextEffective;
        // T801 / §49.5: the pairing tab needs this caller's own role, not the
        // daemon's capability list (both halves are required).
        setActorRole(typeof info.actor_role === 'string' ? info.actor_role : null);
        // `service.restart`: keep the daemon's own report of a failed restart
        // (written by the helper) so opening the sheet can warn + print the
        // recovery command even before the user asks for anything.
        applyRestart({
          ...restartRef.current,
          lastError: restartInfoOf(info).lastError,
        });
        // The scope gates its requests on `capabilitiesRef`, which is synced
        // from state *after* this render — stamp it now so `start()` below
        // already sees the new daemon's bits (and drops a stale project=).
        capabilitiesRef.current = capabilities;
        // T756: `/api/info` carries the same `server_id` as `server.hello`, and
        // it has *answered* here — the frame may still be in flight. Stamped
        // before the catalogue/project reads below, which key by it.
        serverIdRef.current = typeof info.server_id === 'string' ? info.server_id.trim() : '';
        // T1298: info is authoritative too — adopt the host *before* the first
        // scoped page (and before the catalogue read) so old-host rows are
        // dropped and the local database switches even if hello is late.
        const infoHost = serverIdRef.current;
        setInfoServerId(infoHost || null);
        if (infoHost) {
          authoritativeServerRef.current = infoHost;
          adoptListServer(infoHost);
          anchorTargetRef.current = dialTargetRef.current;
          applyAnchorUsable(true);
        }
        // T996: the daemon can come back under a new `server_id` (the
        // `$NINI_HOME/server_id` file was regenerated). If `user_id` +
        // `workspace` prove it is the same daemon, move its per-machine picks
        // to the new id once, before either of them is read below.
        const machine = machineScopeIdentity(info);
        if (machine) await rekeyMachineScope(projectScopeStorage, machine);
        // §38: favorites live on the daemon. A capable one gets the full list
        // pulled now (the panel may already be open on a resumed app); a daemon
        // without the bit hides the entry and keeps whatever the cache holds
        // for it — which is exactly the offline read.
        if (hasFavoritesCapability(capabilities)) {
          setFavoritesAvailable(true);
          void loadFavorites();
        } else {
          setFavoritesAvailable(false);
        }
        // A new daemon has a fresh root set — drop the previous connection's cache.
        workspaceRootsRef.current = null;
        // ADR-0006: read the catalogue *before* the first scoped page on a
        // router: the list filter defaults to the built-in engine, and that page
        // should already carry `?agent=<core>` instead of being fetched
        // unfiltered and immediately replaced.
        //
        // T840: a **single-profile** daemon has an external agent too, and it can
        // never advertise `agents.multi` (that bit comes from `/api/info.agents`,
        // which only a router publishes). `/api/info.runtime === "adapter"` is the
        // daemon's own word that such an agent exists, so its catalogue is read as
        // well — once, cached, beside the first page (not awaited: on that path no
        // `?agent=` depends on the answer, see `loadAgents`). A built-in-only
        // daemon (`nini_core` / `stub`) still sends nothing.
        if (isMultiAgent(capabilities)) await loadAgents();
        else if (needsAgentCatalogue(info)) void loadAgents();
        // `projects.list`: restore the persisted pick and pull the projects,
        // then the first page (the list screens join that in-flight page).
        void projectScopeRef.current?.start();
        // §25: `/api/info` can land *after* the conversation opened (both are
        // fired at connect). The puller is gated on this bit, so the session
        // already on screen is asked once more now that it can be answered.
        const open = openSessionRef.current;
        if (open && hasJobsCapability(capabilities)) void loadJobs(open);
        // §40: same race for decision cards — the conversation may already be
        // open when `/api/info` lands, so the pending set is read once now.
        if (open && hasQuestionCapability(capabilities)) void refreshQuestions(open);
      } catch {
        // Keep echo (the connection bar still explains the state).
        capabilitiesRef.current = null;
        effectiveRef.current = null;
        serverIdRef.current = null;
        setCapabilities(null);
        setTurnBudget(null);
        setEffective(null);
        setActorRole(null);
      }
    },
    [adoptListServer, applyAnchorUsable, applyRestart, loadAgents, loadFavorites, loadJobs, refreshQuestions],
  );

  /**
   * 「重启服务」: one POST, then poll `/api/info` every second for ≤30 s.
   *
   * The reconnect after the drop is **not** reimplemented here — the SDK
   * transport already retries the event socket with backoff and replays from
   * `since`. This only asks for the restart, reports it, and (on success)
   * re-reads `/api/info` so the version and capability bits are the *new*
   * daemon's.
   */
  const startRestart = useCallback(() => {
    const client = apiRef.current;
    if (!client) return;
    if (!canStartRestart(capabilitiesRef.current, restartRef.current.phase)) return;
    if (!isSuperAdminRole(actorRoleRef.current)) return;
    // A stale connection banner from before the tap is noise now; the drop we
    // are about to cause must not leave one behind either (see `reportError`).
    dispatch({ type: 'clear-error' });
    const flow = createRestartFlow({
      post: () =>
        client.transport.request<unknown>('POST', '/api/service/restart', { wait: false }),
      info: () => client.info({ cache: false }),
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      port: servicePortFrom(config?.mode === 'direct' ? config.baseUrl : null),
      onState: (next) => {
        applyRestart(next);
        // `done`: the daemon is back, possibly a new build — refresh
        // `/api/info` so the capability row and the version are authoritative.
        if (next.phase === 'done') void loadModelInfo(client);
      },
    });
    void flow.start();
  }, [applyRestart, config, loadModelInfo]);

  const loadProviders = useCallback(async () => {
    const http = apiRef.current;
    if (!http) return false;
    try {
      const catalogue = await http.transport.request<ProviderCatalogue>('GET', '/api/providers');
      setProviders(Array.isArray(catalogue.providers) ? catalogue.providers : []);
      setProvidersError(undefined);
      return true;
    } catch (error) {
      setProviders([]);
      setProvidersError(errorMessage(error));
      return false;
    }
  }, []);

  /**
   * `PUT /api/providers/default`: aim **new** sessions at `provider/model`.
   * Contract §26 says this never rewrites an existing session row — that is
   * exactly why `selectModel` below has a second branch.
   */
  const putDefaultModel = useCallback(async (ref: string): Promise<ModelSwitchOutcome> => {
    const http = apiRef.current;
    if (!http) return { ok: false, error: t('mobile.error.notConnected.model') };
    try {
      const result = await http.transport.request<SelectModelResult>(
        'PUT',
        '/api/providers/default',
        { model: ref },
      );
      setModel(result.model ?? ref);
      setModelSource(result.model_source ?? 'file');
      setProviderId(result.provider_id ?? null);
      return { ok: true, scope: 'default' };
    } catch (error) {
      return { ok: false, scope: 'default', error: switchModelFailureMessage(error) };
    }
  }, []);

  const setDefaultModel = useCallback(
    async (ref: string) => (await putDefaultModel(ref)).ok,
    [putDefaultModel],
  );

  /**
   * Refresh only the model fields of `/api/info` (no capability / project side
   * effects — see the interface note). A failed read keeps the last known
   * values: the next reconnect re-reads everything anyway.
   */
  const refreshModelInfo = useCallback(async () => {
    const http = apiRef.current;
    if (!http) return;
    try {
      const info = (await http.info({ cache: false })) as Record<string, unknown>;
      setModel(typeof info.model === 'string' && info.model ? info.model : null);
      setModelSource(typeof info.model_source === 'string' ? info.model_source : 'echo');
      setProviderId(typeof info.provider_id === 'string' ? info.provider_id : null);
    } catch {
      /* stale-but-known is better than blank */
    }
  }, []);

  /**
   * T909 — refresh the caller's role from `/api/info` after a 403
   * `admin_required`. `actor_role` is a connect-time snapshot, so a demotion
   * left the pairing tab visible while every action inside it failed. The
   * server is authoritative: one re-read, no timer/polling.
   */
  const refreshActorRole = useCallback(async (): Promise<string | null> => {
    const http = apiRef.current;
    if (!http) return null;
    try {
      const info = (await http.info({ cache: false })) as Record<string, unknown>;
      const next = typeof info.actor_role === 'string' ? info.actor_role : null;
      setActorRole(next);
      return next;
    } catch {
      // Keep the last known role; the next call still answers 403.
      return null;
    }
  }, []);

  /**
   * Contract §35.5: one pick in the model sheet.
   *
   * `planModelSwitch` owns the decision (open session + capability ⇒ PATCH that
   * row; otherwise PUT the default), so this only executes it. The success path
   * replaces the **whole** session row with the service's `Session` dump — a
   * turn routes from `sessions.model`, and mirroring one field would leave the
   * rest of the row stale. A failure dispatches nothing: the row (and therefore
   * the sheet's ✓) keeps its old value.
   */
  const selectModel = useCallback(
    async (ref: string, sessionId?: string | null): Promise<ModelSwitchOutcome> => {
      const http = apiRef.current;
      if (!http) return { ok: false, error: t('mobile.error.notConnected.model') };
      const plan = planModelSwitch({ ref, sessionId, capabilities });
      if (plan === null) {
        return { ok: false, error: t('mobile.modelSheet.switchInvalid') };
      }
      if (plan.scope === 'default') return putDefaultModel(plan.body.model);
      try {
        const raw = await applyModelSwitch(http, plan);
        if (apiRef.current !== http) {
          return { ok: false, scope: 'session', error: t('mobile.modelSheet.switchFailed') };
        }
        const confirmed = sessionFromUpdateResponse(raw);
        if (confirmed === null) {
          return { ok: false, scope: 'session', error: t('mobile.modelSheet.switchFailed') };
        }
        dispatch({ type: 'session', session: confirmed as unknown as Session });
        dispatch({
          type: 'notice',
          text: t('mobile.modelSheet.switched', { model: plan.body.model }),
          reason: 'model_switched',
        });
        return { ok: true, scope: 'session' };
      } catch (error) {
        return { ok: false, scope: 'session', error: switchModelFailureMessage(error) };
      }
    },
    [capabilities, putDefaultModel],
  );

  /**
   * T1091 — one pick in the agent switch sheet.
   *
   * No optimistic write: the cached row keeps the old agent until the service
   * answers with the authoritative row. 501 and 422 never touch the row — 501
   * says the daemon has no hook (no retry), 422 returns the catalogue's other
   * agents so the sheet can offer one-click picks.
   */
  const switchSessionAgent = useCallback(
    async (sessionId: string, agentId: string): Promise<SwitchAgentOutcome> => {
      const http = apiRef.current;
      const catalogue = agentsRef.current;
      const clean = typeof agentId === 'string' ? agentId.trim() : '';
      if (!clean) {
        return {
          ok: false,
          kind: 'failed',
          code: 'invalid_agent',
          message: t('mobile.context.agent.failed', { message: t('mobile.error.unknown') }),
        };
      }
      if (!http) {
        return {
          ok: false,
          kind: 'failed',
          code: 'offline',
          message: t('mobile.context.agent.failed', {
            message: t('mobile.error.notConnected.agent'),
          }),
        };
      }
      const current = stateRef.current.sessions[sessionId];
      if (!current) {
        return {
          ok: false,
          kind: 'failed',
          code: 'not_found',
          message: t('mobile.context.agent.failed', {
            message: t('mobile.context.move.notFound'),
          }),
        };
      }
      try {
        const row = await switchSessionAgentOnServer(http, sessionId, clean);
        if (apiRef.current !== http) {
          return { ok: false, kind: 'failed', code: 'stale' };
        }
        if (!row || row.id !== sessionId) {
          return {
            ok: false,
            kind: 'failed',
            code: 'apply_failed',
            message: t('mobile.context.agent.failed', { message: t('mobile.error.unknown') }),
          };
        }
        dispatch({ type: 'session', session: { ...current, ...row } as Session });
        const label =
          switchAgentOptions(catalogue, '').find((option) => option.id === clean)?.label ?? clean;
        return {
          ok: true,
          kind: 'switched',
          message: t('mobile.context.agent.switched', { agent: label }),
          row,
        };
      } catch (error) {
        return switchAgentFailure(error, { catalogue, targetId: clean });
      }
    },
    [],
  );

  const connect = useCallback(
    async (nextConfig: ConnectionConfig, options?: ConnectOptions) => {
      // T1298: an address-book switch reuses the persisted anchor from host A.
      // If this dial's target differs from the target the anchor was recorded
      // for, do not open A's database before `server.hello` names the new host.
      const previousTarget = anchorTargetRef.current;
      const anchorTrusted =
        previousTarget === undefined ||
        previousTarget === null ||
        sameConnectionTarget(previousTarget, nextConfig);
      dialTargetRef.current = nextConfig;
      applyAnchorUsable(anchorTrusted);
      // T700: keep the local library open across the reconnect so the anchor
      // boot (below) is not immediately undone; a different `server_id` at
      // hello re-opens the right database.
      tearDown({ keepLocal: true });
      dispatch({ type: 'reset-all' });
      setStoreBusy(null);
      setConfig(nextConfig);
      setPhase('connecting');
      setPhaseDetail('');
      // The demo is a scripted transport, not a connection: nothing is stored,
      // so a restart never reopens the walkthrough (see `isConfig` in config.ts).
      if (nextConfig.mode !== 'demo') await saveConnection(nextConfig);

      let client: NiniClient;
      // T963: resolves with the token this dial's route minted, or null.
      let issuedTokenFact: Promise<string | null> = Promise.resolve(null);
      if (nextConfig.mode === 'demo') {
        // Same `Transport` seam as direct/relay — screens cannot tell them apart.
        client = NiniClient.fromTransport(new DemoTransport(), 'mobile');
      } else if (nextConfig.mode === 'direct') {
        client = NiniClient.direct({
          baseUrl: nextConfig.baseUrl,
          token: nextConfig.token,
          clientKind: 'mobile',
          storeBusy: storeBusyHooksRef.current ?? undefined,
        });
        // Fast failure beats a socket that silently retries an unreachable host.
        await client.health();
      } else {
        // v1.2 §15: no REST access in relay mode — every call is an RPC frame
        // on the relay WS. v1.3 §17: the bridge is sealed end to end; §22: the
        // relay's client token replaces the code on the next launch.
        const relayConfig = nextConfig;
        let relayClient: NiniClient | null = null;
        let issuedToken: string | null = null;
        // T961 — what the relay would refuse, if it refuses: the token this
        // dial currently presents, and the machine identity once `/api/info`
        // answered. `onInvalidToken` runs *after* the socket is gone, so it
        // cannot ask the transport what it sent; it has to be tracked here.
        let dialledToken = (relayConfig.clientToken ?? '').trim();
        let dialledMachineId = '';

        /**
         * T963 — the observed fact for this dial: the relay's `client_token`
         * from the route frame, or `null` when none was minted. Settled once.
         */
        let settleIssuedToken: ((token: string | null) => void) | null = null;
        issuedTokenFact = new Promise<string | null>((resolve) => {
          settleIssuedToken = resolve;
        });
        const settleTokenFact = (token: string | null): void => {
          const done = settleIssuedToken;
          settleIssuedToken = null;
          if (done) done(token);
        };

        /**
         * Address-book write, and only with a real machine identity.
         *
         * `machine_id` comes from the daemon (`/api/info` → `relay.machine_id`),
         * never from the relay host or URL: using the relay domain as the key
         * made every machine behind that relay overwrite the same row.
         */
        const syncPairing = async () => {
          const active = relayClient;
          if (!active) return;
          try {
            const info = (await active.info()) as Record<string, unknown>;
            const relayInfo = info.relay as { machine_id?: unknown } | null | undefined;
            const machineId =
              relayInfo && typeof relayInfo.machine_id === 'string'
                ? relayInfo.machine_id.trim()
                : '';
            // No identity → no record. Better to remember nothing than to key
            // the address book by the relay domain again.
            if (!machineId) return;
            dialledMachineId = machineId;
            if (issuedToken) {
              const token = issuedToken;
              issuedToken = null;
              rememberPairing({
                pairingId: options?.pairingId ?? null,
                machineId,
                machine: machineId,
                relayUrl: relayConfig.relayUrl,
                code: relayConfig.code,
                clientToken: token,
              });
            } else {
              touchPairing({
                pairingId: options?.pairingId ?? null,
                machineId,
                relayUrl: relayConfig.relayUrl,
              });
            }
          } catch {
            // Older daemon without `relay.machine_id`, or a failed info read:
            // leave the address book untouched (and never fall back to a host).
          }
        };

        client = NiniClient.relay({
          relayUrl: relayConfig.relayUrl,
          code: relayConfig.code,
          clientToken: relayConfig.clientToken,
          clientKind: 'mobile',
          storeBusy: storeBusyHooksRef.current ?? undefined,
          onClientToken: (token) => {
            issuedToken = token;
            dialledToken = token.trim();
            // T963: a token minted on this route settles the dial's fact now.
            settleTokenFact(token);
            void saveConnection({ ...relayConfig, clientToken: token });
          },
          onInvalidToken: () => {
            // T961 — the token is dead on the relay, and dropping the persisted
            // copy (`clearClientToken`) was all this did: the address-book row
            // kept the same dead token, so tapping it failed forever with
            // `invalid token` and the user had no way out but "pair again with
            // a new code" — which the row did not offer.
            //
            // Stamp the row instead. It keeps the user's name for the machine
            // (the only reminder of *which* machine now needs a code) and both
            // row surfaces turn a tap into the "enter a new code" form.
            revokePairing({
              pairingId: options?.pairingId ?? null,
              relayUrl: relayConfig.relayUrl,
              clientToken: dialledToken,
              machineId: dialledMachineId,
            });
            // T971 — clear the dead token from BOTH copies. Memory is synced
            // to the same shape (never `setConfig(null)`: App's `config ===
            // null` effect would bounce to the connect screen mid-cleanup).
            // Persistence drops the whole record (clearClientToken) because
            // the stored code may be a spent single-use code; see
            // `pairings/credentials.ts` for the contract note.
            setConfig((current) =>
              current ? (planAfterInvalidToken(current).memory as ConnectionConfig) : current,
            );
            setLastConfig((current) =>
              current ? (planAfterInvalidToken(current).memory as ConnectionConfig) : current,
            );
            void clearClientToken();
            handlePhase('error', t('error.invalidToken.body'));
          },
        });
        relayClient = client;
        pairingSyncRef.current = () => {
          void syncPairing();
        };
        connectFactRef.current = {
          onRoute: () => {
            // `onMachine` is invoked inside `onRoute` *before* the token is
            // extracted and `onClientToken` runs — both synchronously in the
            // same frame handler. A microtask reads the settled `issuedToken`
            // (a route with a token has already settled via onClientToken; this
            // settles "route without token" for relays that mint none).
            queueMicrotask(() => settleTokenFact(issuedToken));
          },
          onFailure: () => settleTokenFact(null),
        };
        // Also covers a token minted before the first `onMachine` callback was
        // wired; `info()` waits for the route + E2E handshake.
        void syncPairing();
      }
      apiRef.current = client;
      setApi(client);
      setTransport(client.kind);
      void loadModelInfo(client);
      startEvents(client);
      let factTimer: ReturnType<typeof setTimeout> | null = null;
      const timeoutFact = new Promise<string | null>((resolve) => {
        factTimer = setTimeout(() => resolve(null), CONNECT_FACT_TIMEOUT_MS);
      });
      const issued = await Promise.race([issuedTokenFact, timeoutFact]);
      if (factTimer) clearTimeout(factTimer);
      const result: ConnectResult = { ok: true, issuedToken: issued };
      return result;
    },
    [applyAnchorUsable, loadModelInfo, startEvents, tearDown, handlePhase],
  );

  const disconnect = useCallback(async () => {
    tearDown();
    // Remember what we were on so the connect screen can prefill the fields and
    // offer "reconnect"; the persisted record is still dropped below. The demo
    // is not a real connection and must not overwrite a real prefill.
    if (config && config.mode !== 'demo') setLastConfig(config);
    setConfig(null);
    setPhase('idle');
    setPhaseDetail('');
    dispatch({ type: 'reset-all' });
    // T1298: explicit disconnect — do not reopen the old host's local database
    // while sitting on the connect screen. The persisted anchor stays for the
    // next cold start; a reconnect to the same target re-enables it.
    dialTargetRef.current = null;
    applyAnchorUsable(false);
    applyRestart(IDLE_RESTART);
    await clearConnection();
  }, [applyAnchorUsable, applyRestart, tearDown, config]);

  /**
   * One session page for the scope controller.
   *
   * With no project this is the SDK call the phone has always made — same URL,
   * same 3 s cache — so an old daemon (and 全部项目) behaves exactly as before.
   * With a project the same path goes through the transport because
   * `listSessions` does not know `project=` yet.
   */
  const loadSessionsPage = useCallback(async (query: SessionPageQuery) => {
    const http = apiRef.current;
    if (!http || !canRequest()) {
      // A background pause is not a failure: the controller treats the
      // `aborted` code as "no page", never as a banner.
      throw Object.assign(new Error('paused'), { code: 'aborted' });
    }
    // Pin intent at request time, so a page that started before a local
    // pin/unpin cannot roll it back (R3) — the rule is unchanged by scoping.
    requestPinVersionRef.current = stateRef.current.pinVersion;
    const page = await fetchSessionsPage<Session>(http as unknown as SessionsHttp, query);
    // A page from a client that is already gone (reconnect mid-flight) must not
    // land on the new connection's list — same guard the pre-scope code had.
    if (apiRef.current !== http) {
      throw Object.assign(new Error('stale'), { code: 'aborted' });
    }
    return page;
  }, []);

  /**
   * Fold one page into `state.sessions`.
   *
   * Pinned rows are not part of the paged `items`; they are upserted so the
   * timeline can render the 置顶 section. A second page only contributes the
   * rows it actually adds (already-loaded rows must not be re-upserted from an
   * older page), and a page that started before a local pin/unpin keeps that
   * intent (`applyPinPage`, R3).
   */
  const applySessionsPage = useCallback(
    (page: SessionPage<Session>, info: { first: boolean; hasMore: boolean }) => {
      const requestPinVersion = requestPinVersionRef.current;
      // T666: the service has not applied a pending delete yet, so its page can
      // still carry the row. Filtering here (and not only in the local store) is
      // what keeps a ghost row out of the list while offline.
      const visible = (rows: Session[]): Session[] => {
        const gone = deletedRef.current;
        return gone.size === 0 ? rows : rows.filter((row) => !gone.has(row.id));
      };
      if (info.first) {
        // T754: a first page under an `?agent=` scope **narrows** the list, it
        // does not replace it. Rows that name another agent came from the wider
        // (unfiltered) page the list screen asked for before `/api/agents`
        // answered; they must go — but by filtering, not by clearing the whole
        // list (clearing is the 「内容 → 空 → 加载最新内容」 flash). Both
        // dispatches land in one render.
        const agentFilter = canUseAgentFilter(effectiveRef.current)
          ? sessionAgentFilterRef.current
          : null;
        if (agentFilter) {
          dispatch({ type: 'sessions-agent-scope', agentId: agentFilter });
        }
        const rows = visible(
          applyPinPage(
            stateRef.current.sessions,
            page,
            requestPinVersion,
            stateRef.current.pinVersion,
          ),
        );
        animateLayoutFor(stateRef.current, { type: 'sessions', sessions: rows });
        dispatch({ type: 'sessions', sessions: rows, requestPinVersion });
        setSessionLoadMoreError(null);
        return;
      }
      const merged = mergeSessionPage(page, Object.keys(stateRef.current.sessions));
      const foldIds = new Set([...merged.fresh, ...(page.pinned ?? [])].map((row) => row.id));
      const rows = visible(
        applyPinPage(
          stateRef.current.sessions,
          page,
          requestPinVersion,
          stateRef.current.pinVersion,
        ).filter((row) => foldIds.has(row.id)),
      );
      if (rows.length > 0) {
        animateLayoutFor(stateRef.current, { type: 'sessions', sessions: rows });
        dispatch({ type: 'sessions', sessions: rows, requestPinVersion });
      }
      setSessionLoadMoreError(null);
    },
    [],
  );

  /**
   * Projects → sessions. Created once (like the jobs puller): it owns the
   * picked project, the list cursor and the in-flight first page, while the
   * deps read refs so a reconnect only changes the capability and transport.
   */
  const projectScopeRef = useRef<ProjectScope | null>(null);
  if (projectScopeRef.current === null) {
    projectScopeRef.current = createProjectScope({
      // T818: both bits — a §43 guest without `projects.select` must not even
      // put `?project=` on the wire (and the picker is hidden for the same reason).
      isCapable: () =>
        hasProjectsCapability(capabilitiesRef.current) &&
        canSelectProjectNow(capabilitiesRef.current, transportRef.current, effectiveRef.current),
      agentId: () =>
        canUseAgentFilter(effectiveRef.current) ? sessionAgentFilterRef.current : null,
      // T756: which machine this pick belongs to. Read per call (a machine
      // switch reuses the same scope object) and `null` while unconnected —
      // a pick made then is kept in memory but written nowhere.
      serverId: () => serverIdRef.current,
      // T756: the machine this phone authenticated against last, i.e. the one
      // the pre-T756 global pick was made on (the one-shot migration's target).
      // T997: read the **launch snapshot** (frozen before a hello can move it).
      lastServerId: () => launchAnchorRef.current ?? null,
      // T749: an adopted ACP agent's sessions live outside every project view,
      // so this agent's pages must not carry `project=`. `agentsRef` is read per
      // call; no catalogue ⇒ `true` (the request does not change).
      isProjectScopedAgent: (agentId) => projectScopeApplies(agentsRef.current, agentId),
      limit: SESSION_PAGE,
      storage: projectScopeStorage,
      loadProjects: () => {
        const http = apiRef.current;
        if (!http) {
          return Promise.reject(Object.assign(new Error('not connected'), { code: 'aborted' }));
        }
        return http.transport.request<unknown>('GET', '/api/projects');
      },
      loadPage: (query) => loadSessionsPage(query),
      onProjects: (rows) => setProjects(rows),
      onSelection: (projectId) => setSelectedProjectId(projectId),
      onAgentSelection: (agentId) => setSessionAgentFilterValue(agentId),
      // Every switch starts from an empty list: rows of the previous project
      // must never sit under the new scope while the first page is in flight.
      onReset: () => {
        dispatch({ type: 'sessions-reset' });
        // New scope (or the very first read): the list is 「首屏加载中」 again.
        setSessionsHydrated(false);
      },
      onPage: (page, info) => {
        applySessionsPage(page as SessionPage<Session>, info);
        // First page of this scope landed: 0 rows now really means 「没有会话」.
        setSessionsHydrated(true);
      },
      onHasMore: (hasMore) => setSessionHasMore(hasMore),
      onLoadingMore: (loading) => setSessionLoadingMore(loading),
      onMoreError: (error) => setSessionLoadMoreError(errorMessage(error)),
      onProjectGone: (project) =>
        // T999 — option B: no storage schema change. When the name is unknown
        // (a restored pick that is not in this machine's catalogue) the event
        // carries `name === id`; render the id-fallback copy instead of
        // printing a raw id inside the friendly 「项目「…」」 sentence.
        setProjectNotice(
          project.name === project.id
            ? t('mobile.projects.goneUnknown', { id: project.id })
            : t('mobile.projects.gone', { name: project.name }),
        ),
      onError: (error) => {
        // A failed first page settles the flag too: the error banner says what
        // went wrong, and the list must not spin forever behind it.
        setSessionsHydrated(true);
        reportError('sessions', error);
      },
    });
  }

  /** Pick 全部项目 (`null`) or one project; the list is cleared and refetched. */
  const selectProject = useCallback(async (projectId: string | null) => {
    if (!apiRef.current || !canRequest()) return false;
    return projectScopeRef.current?.select(projectId) ?? false;
  }, []);

  /**
   * Pick 所有 agent (`null`) or one agent in the filter sheet.
   *
   * Same rule as a project switch: the loaded rows + cursor belong to the old
   * scope, so the list is cleared and exactly one new first page is pulled —
   * carrying both `?project=` and `?agent=`. Without a catalogue the entry is
   * not rendered; a stale id that left the catalogue falls back to 所有 agent.
   */
  const selectSessionAgentFilter = useCallback(
    async (agentId: string | null) => {
      if (!apiRef.current || !canRequest()) return false;
      if (!canUseAgentFilter(effectiveRef.current)) return false;
      const catalogue = agents;
      if (!catalogue) return false;
      const next = agentId && catalogue.items.some((item) => item.id === agentId) ? agentId : null;
      // T756: remember the pick **for this machine** (`nini.agent.v1.<id>`), so
      // the next cold start on it opens on the same agent. Unconnected = `null`
      // machine = no write. The scope applies it to the list.
      void writeAgentPick(projectScopeStorage, serverIdRef.current, next);
      return projectScopeRef.current?.selectAgent(next) ?? false;
    },
    [agents],
  );

  /**
   * `POST /api/workspaces` (#project-add): register a directory on the daemon's
   * machine, re-read the project rows and select the new project.
   *
   * The entry is hidden unless the daemon advertises `workspaces` (an old
   * daemon has no route at all). A refusal is still mapped to a readable
   * sentence if it happens — a `4xx` message from the server, `local_only` on
   * an old daemon, or the generic line.
   */
  const addProject = useCallback(
    async (input: { path: string }) => {
      const http = apiRef.current;
      if (!http || !canRequest()) {
        return { ok: false, error: t('mobile.projects.add.failed') };
      }
      const scope = projectScopeRef.current;
      const outcome = await addProjectWith(
        {
          register: (path) => http.transport.request<unknown>('POST', '/api/workspaces', { path }),
          reloadProjects: () => scope?.reloadProjects() ?? Promise.resolve(),
          selectProject: (projectId) => selectProject(projectId),
        },
        input,
      );
      if (outcome.ok) {
        // The POST's own row carries the name (the list re-read lands after
        // this toast); fall back to the path it named.
        const name = outcome.project?.name || outcome.project?.path || '';
        dispatch({
          type: 'notice',
          text: t('mobile.projects.add.done', { name }),
          reason: 'project_added',
        });
      }
      return outcome;
    },
    [selectProject],
  );

  const dismissProjectNotice = useCallback(() => setProjectNotice(null), []);

  const refreshSessions = useCallback(async (options?: { fresh?: boolean }) => {
    const http = apiRef.current;
    if (!http || !canRequest()) return false;
    return projectScopeRef.current?.refresh({ fresh: options?.fresh === true }) ?? false;
  }, []);

  /**
   * Next page of sessions (`before = next_before`, project scope included).
   * The list keeps its scroll position because rows are only appended; a
   * failure is parked in `sessionLoadMoreError` until the user taps 重试
   * (nothing re-requests on its own). A page with no new ids still advances
   * the cursor, so the list can always reach `has_more=false`.
   */
  const loadMoreSessions = useCallback(async () => {
    if (!apiRef.current || !canRequest()) return 0;
    return projectScopeRef.current?.more() ?? 0;
  }, []);

  /**
   * Contract §3.1: a create issued inside a project's filter is filed under
   * that project (`{project}` — never a client-guessed `cwd`), so the row the
   * service answers with belongs to the list on screen and is inserted as is.
   *
   * A `501 projects_unsupported` is remembered for the rest of the connection:
   * the create is retried once without `project` and the user is told once;
   * `422` / `404` create nothing and surface a readable sentence.
   */
  const createSession = useCallback(
    async (agent?: string, projectIdOverride?: string | null) => {
      const http = apiRef.current;
      if (!http) {
        reportError('sessions', new Error(t('mobile.error.notConnected.newSession')));
        return null;
      }
      // T818: the §43 gate is `sessions.create`, and it is checked **before**
      // any request — a guest without it gets a readable line now instead of a
      // 403 from a tap. (The old daemon / host path always passes.)
      if (!canCreateSessionNow(capabilities, transport, effective)) {
        reportError('create', new Error(t('mobile.newSession.createBlocked')));
        return null;
      }
      // ADR-0006: a single-agent daemon never receives `agent` (the request
      // body stays `{}`); a multi-aggregate one binds the pick, falling back
      // to the catalogue default.
      const multi = isMultiAgent(capabilities);
      const bound = multi
        ? (agent ?? selectedAgent ?? defaultAgentId(agents) ?? undefined)
        : undefined;
      // T818: no `projects.select` ⇒ no project field ever travels (a guest is
      // filed in the service's echo bucket), whatever pick the storage held.
      const projectId = canSelectProjectNow(capabilities, transport, effective)
        ? projectIdOverride !== undefined
          ? projectIdOverride
          : selectedProjectId
        : null;

      const outcome = await createSessionForProject({
        capabilities,
        selectedProjectId: projectId,
        agent: bound ?? null,
        projectsUnsupported: projectCreateUnsupportedRef.current,
        rememberUnsupported: () => {
          projectCreateUnsupportedRef.current = true;
        },
        create: (body) => http.createSession(body as unknown as CreateSessionInput),
        onCreated: (session, info) => {
          if (info.fellBack) {
            // The fallback row landed in the daemon's workspace, i.e. it is
            // *not* in the picked project: re-read that project's first page
            // instead of inserting a row this filter must not show.
            void projectScopeRef.current?.refresh();
            return;
          }
          dispatch({ type: 'session', session });
        },
        onNotice: (message) => {
          // The list shows a toast from `projectNotice`; the chat screen's bar
          // reads `lastNotice` — one line reaches whichever screen asked.
          setProjectNotice(message);
          dispatch({ type: 'notice', text: message, reason: 'create_project_fallback' });
        },
        onError: (error, message) => {
          // Readable sentence with the original code kept for the banner.
          reportError(
            'create',
            Object.assign(new Error(message), {
              code: errorCode(error) ?? 'create_failed',
              retryable: false,
            }),
          );
        },
      });
      return outcome.ok ? outcome.id : null;
    },
    [agents, capabilities, effective, reportError, selectedAgent, selectedProjectId, transport],
  );

  /**
   * Permanent delete (contract: `DELETE /api/sessions/{id}`), through the
   * **same three rules** a rename/pin already follow (`local/writes.ts`).
   *
   * The order is the card's whole point (T666):
   *
   *   1. **the row goes first** — `session-deleted` removes it from the list in
   *      the same tick as the tap, not after the answer;
   *   2. **the intent is durable before the send** — a tombstone row plus an
   *      outbox entry keyed `delete:<session id>`. Offline, that is the entire
   *      outcome: the intent is pending and the next `server.hello` replays it
   *      with the same `client_request_id`. A repeat tap finds the same intent
   *      (one row, one key), and a DELETE is idempotent server-side.
   *   3. **ack settles, failure rolls back** — an ack writes the settled
   *      tombstone and drains the body (`messages`, then `parts`); a failure (or
   *      a dead link with no local layer) restores the stored row, and the
   *      outbox marks the intent `failed` under its own retry rule.
   *   4. **T701: a link failure is not a refusal.** With a durable intent, a
   *      dropped/failed request leaves the deletion **standing** (no row comes
   *      back, no alert) and the reconnect replay sends it. Only a verdict the
   *      service actually made (a 4xx that is not 404) rolls back.
   *
   * A 404 counts as success (the row is gone either way), and the local
   * `session-deleted` action also runs for another client's deletion.
   */
  const deleteSession = useCallback(
    async (sessionId: string) => {
      const http = apiRef.current;
      const local = localRef.current;
      const layer = local?.status === 'open' ? local.layer : null;
      const current = stateRef.current.sessions[sessionId];
      const fallback = current ? (current as unknown as Record<string, unknown>) : null;
      // The rollback target is the *stored* row (its envelope included): the
      // reducer's view would lose `rev` / `server_seq`.
      const base = await sessionDeleteBase(layer, sessionId, fallback);

      // 1. optimistic removal, then 2. the durable intent (tail-first: a crash
      // between the two leaves a hidden row, never a send nobody can reconcile).
      dispatch({ type: 'session-deleted', sessionId });
      deletedRef.current.add(sessionId);
      // T698：这条会话的本地读缓存与首帧计时都随会话一起消失（不能用一个
      // 已删会话的标记让「下次打开」跳过本地读，也不能留一个悬着的计时器）。
      primedRef.current.delete(sessionId);
      const staleTimer = firstFrameTimersRef.current.get(sessionId);
      if (staleTimer !== undefined) {
        clearTimeout(staleTimer);
        firstFrameTimersRef.current.delete(sessionId);
      }
      setFirstFrame((frames) => {
        if (!(sessionId in frames)) return frames;
        const next = { ...frames };
        delete next[sessionId];
        return next;
      });
      // A foreground resume must not re-open a session that is gone.
      if (openSessionRef.current === sessionId) openSessionRef.current = null;
      const intent = await enqueueSessionDelete(layer, sessionId, base, localWarn);
      // While the intent is unconfirmed the row is hidden but **not** purged:
      // a rollback must be able to restore the conversation, not an empty shell.
      if (intent) pendingDeleteRef.current.add(sessionId);

      // 3. No link: the intent IS the result when it is durable. Without a local
      // layer nothing was recorded, so today's behaviour stands (the row comes
      // back with the error the caller shows).
      if (!http) {
        if (intent) return { ok: true };
        deletedRef.current.delete(sessionId);
        pendingDeleteRef.current.delete(sessionId);
        if (current) dispatch({ type: 'session', session: current });
        const message = t('mobile.error.notConnected.delete');
        reportError('delete', new Error(message));
        return { ok: false, error: message };
      }

      // One request per session at a time: the row left the list, but a
      // programmatic second call must not become a second `DELETE` (the intent
      // and its key are already the same one).
      if (deleteInFlightRef.current.has(sessionId)) return { ok: true };
      deleteInFlightRef.current.add(sessionId);

      const restoreLocal = async (reason: unknown): Promise<void> => {
        deletedRef.current.delete(sessionId);
        pendingDeleteRef.current.delete(sessionId);
        if (layer && intent) await rollbackSessionDelete(layer, sessionId, reason, localWarn);
        // The reducer dropped the transcript with the row; reopening the restored
        // session re-fills it (local hit or network), which is why only the row
        // itself is put back here.
        if (current) dispatch({ type: 'session', session: current });
      };

      /**
       * T701: the request failed but the deletion stands. The intent keeps its
       * place, one attempt is recorded with the package's backoff, and a replay
       * is scheduled when that backoff is up (never a spin).
       */
      const keepQueued = async (error: unknown): Promise<boolean> => {
        const verdict = classifyWriteFailure(error);
        if (verdict === 'pause') return true;
        if (verdict !== 'retry') return false;
        try {
          const deferred = await layer?.deferWrite(sessionDeleteRequestId(sessionId), error);
          scheduleLocalReplay(delayUntil(deferred?.next_retry_at));
        } catch {
          // A journal that cannot record the attempt only costs the backoff.
        }
        return true;
      };

      try {
        let outcome: Awaited<ReturnType<typeof deleteSessionOnServer>>;
        try {
          outcome = await deleteSessionOnServer(http, sessionId);
        } catch (error) {
          if (intent && (await keepQueued(error))) return { ok: true };
          await restoreLocal(error);
          reportError('delete', error);
          return { ok: false, error: deleteFailureMessage(error) };
        }
        if (!outcome.ok) {
          if (intent && (await keepQueued(outcome.error))) return { ok: true };
          await restoreLocal(outcome.error);
          reportError('delete', outcome.error);
          return { ok: false, error: deleteFailureMessage(outcome.error) };
        }
        // Settled: the tombstone becomes durable and the body leaves the phone.
        // The id stays in `deletedRef` (a replayed frame must not bring it back)
        // and leaves `pendingDeleteRef` (the guard may now drain a late body).
        if (layer) await settleSessionDelete(layer, sessionId, localWarn);
        pendingDeleteRef.current.delete(sessionId);
        return { ok: true };
      } finally {
        deleteInFlightRef.current.delete(sessionId);
      }
    },
    [localWarn, reportError, scheduleLocalReplay],
  );

  /**
   * T701 — what one replayed intent does to the phone.
   *
   * The replay loop only talks to the transport; the *consequences* live here,
   * because they are what the user sees and they must be identical whether the
   * request came from a tap or from the queue:
   *
   *   - landed → the service's row replaces the stored one (the overlay re-applies
   *     the intents still queued behind it), and the reducer gets that row;
   *   - 404 → for a delete: the tombstone is written (that *is* the goal); for a
   *     rename/pin: the pre-intent row comes back and the intent is dequeued —
   *     no banner, no retry, and no tombstone (a spurious 404 must not hide a
   *     live conversation for ever);
   *   - 409 → the service's row wins, one neutral notice;
   *   - refused → the stored row comes back and one notice says so — replaying it
   *     again could never succeed.
   */
  const settleReplayedIntent = useCallback(
    async (layer: MobileLocalSeam, sessionId: string, outcome: LocalReplayOutcome) => {
      if (outcome.kind === 'delete') {
        if (outcome.result === 'confirmed' || outcome.result === 'absent') {
          // T666's settle: the tombstone becomes durable, the body leaves the phone.
          await settleSessionDelete(layer, sessionId, localWarn);
          pendingDeleteRef.current.delete(sessionId);
          deletedRef.current.add(sessionId);
          dispatch({ type: 'session-deleted', sessionId });
          return;
        }
        pendingDeleteRef.current.delete(sessionId);
        deletedRef.current.delete(sessionId);
        await rollbackSessionDelete(layer, sessionId, outcome.error ?? 'replay failed', localWarn);
        const restored = (await layer.readSession(sessionId).catch(() => undefined))?.session;
        if (restored) dispatch({ type: 'session', session: restored as unknown as Session });
        dispatch({
          type: 'notice',
          text: t('mobile.local.rejected.delete'),
          reason: 'intent_rejected',
        });
        return;
      }

      if (outcome.result === 'confirmed' || outcome.result === 'conflict') {
        const row = await settleSessionIntent(
          layer,
          { sessionId, localId: outcome.local_id, serverRow: outcome.row ?? null },
          localWarn,
        );
        if (row) dispatch({ type: 'session', session: row as unknown as Session });
        if (outcome.result === 'conflict') {
          // Said once, dequeued: another writer's name is the truth now.
          dispatch({
            type: 'notice',
            text: t('session.renameConflict'),
            reason: 'rename_conflict',
          });
        }
        return;
      }

      // 404 / refused: the request has no target (or can never land). Undo the
      // optimistic row, keep the intents still queued behind it on top, and —
      // only for a refusal — say so once. A 404 on a rename/pin is a no-op, not
      // an error: the session itself is the list's/event's business (a genuine
      // deletion elsewhere stops being listed), and tombstoning it here would
      // turn one spurious 404 into a conversation hidden for ever.
      await rollbackSessionIntent(
        layer,
        outcome.local_id,
        outcome.error ?? 'replay failed',
        localWarn,
      );
      await applyPendingOverlay(layer, sessionId, localWarn);
      const restored = (await layer.readSession(sessionId).catch(() => undefined))?.session;
      if (restored) dispatch({ type: 'session', session: restored as unknown as Session });
      if (outcome.result === 'rejected') {
        dispatch({
          type: 'notice',
          text: t(
            outcome.kind === 'rename' ? 'mobile.local.rejected.rename' : 'mobile.local.rejected.pin',
          ),
          reason: 'intent_rejected',
        });
      }
    },
    [localWarn],
  );

  /**
   * Contract §32: pin / unpin, T701 offline-first.
   *
   * The optimistic step is the reducer action (`pinned_at = now` / `null`), so
   * `pinnedSessions()` immediately regroups the row: pin ⇒ head of 置顶,
   * unpin ⇒ back to the day its *unchanged* `updated_at` earns.
   *
   * T701 changes what a failure means: the intent is durable **before** the
   * request, so a tap on a dead link is the answer (no rollback, no
   * 「已恢复原状」) and the reconnect replay sends it. Only a verdict the service
   * actually made — a 4xx that is not 404 — restores the previous value.
   */
  const setPinned = useCallback(
    async (sessionId: string, pinned: boolean) => {
      const current = stateRef.current.sessions[sessionId];
      if (!current) return { ok: false, error: t('session.pinFailed') };
      const previous = current.pinned_at ?? null;
      const pinnedAt = pinned ? new Date().toISOString() : null;
      const local = localRef.current;
      const layer = local?.status === 'open' ? local.layer : null;
      // Durable first (tail-first rows + outbox), then the screen.
      const intent = await enqueueSessionIntent(
        layer,
        { kind: 'pin', sessionId, pinned, pinnedAt },
        localWarn,
      );
      dispatch({ type: 'session-pinned', sessionId, pinnedAt });

      const http = apiRef.current;
      if (!http) {
        if (intent) return { ok: true };
        dispatch({ type: 'session-pinned', sessionId, pinnedAt: previous });
        return { ok: false, error: t('mobile.error.notConnected.pin') };
      }

      const restore = async (reason: unknown): Promise<void> => {
        dispatch({ type: 'session-pinned', sessionId, pinnedAt: previous });
        if (intent) await rollbackSessionIntent(layer, intent.local_id, reason, localWarn);
      };
      const failure = pinned ? t('session.pinFailed') : t('session.unpinFailed');

      try {
        const confirmed = await pinSessionOnServer(http, sessionId, pinned);
        if (apiRef.current !== http) {
          // A stale client is not a refusal: keep the intent queued for the next
          // connection and leave the row where the user put it.
          if (intent) {
            scheduleLocalReplay(0);
            return { ok: true };
          }
          await restore(new Error('stale connection'));
          return { ok: false, error: failure };
        }
        // The service answers with the authoritative row: it (plus whatever is
        // still queued behind this intent) is what the phone stores.
        const serverRow =
          confirmed && confirmed.id === sessionId ? (confirmed as Record<string, unknown>) : null;
        if (intent) {
          const row = await settleSessionIntent(
            layer,
            { sessionId, localId: intent.local_id, serverRow },
            localWarn,
          );
          if (row) dispatch({ type: 'session', session: row as Session });
        } else if (serverRow) {
          dispatch({ type: 'session', session: { ...current, ...serverRow } as Session });
        }
        return { ok: true };
      } catch (error) {
        const verdict = classifyWriteFailure(error);
        if (verdict === 'gone') {
          // 404: nothing to pin. Undo the row locally, dequeue, no toast (T701 ④).
          await restore(error);
          return { ok: true };
        }
        if (verdict === 'conflict') {
          // A pin has no conflict of its own: adopt whatever row the service
          // sent and let the ordinary event/page settle the rest.
          const serverRow = authoritativeRowFrom(error);
          if (intent) {
            const row = await settleSessionIntent(
              layer,
              { sessionId, localId: intent.local_id, serverRow },
              localWarn,
            );
            if (row) dispatch({ type: 'session', session: row as Session });
          } else {
            await restore(error);
            return { ok: false, error: failure };
          }
          return { ok: true };
        }
        if (intent && (verdict === 'retry' || verdict === 'pause')) {
          if (verdict === 'retry' && layer) {
            const deferred = await layer
              .deferWrite(intent.local_id, error)
              .catch(() => undefined);
            scheduleLocalReplay(delayUntil(deferred?.next_retry_at));
          }
          return { ok: true };
        }
        // The service refused it (403/405/422/501) — replayed, it would fail
        // again, so the row goes back and the toast only explains why.
        await restore(error);
        return { ok: false, error: failure };
      }
    },
    [localWarn, scheduleLocalReplay],
  );

  /**
   * Contract §35: rename, T701 offline-first.
   *
   * The optimistic step is the reducer action (`session-renamed`), which only
   * rewrites `title` — `updated_at` stays, so the row neither jumps in the
   * timeline nor leaves the 置顶 group.
   *
   * T701: the intent is durable **before** the request (T650's rule, now with
   * the fail-forward half), so an offline rename is the answer instead of a
   * `ConnectException` + 「已恢复原状」; the replay sends it on reconnect. A 404
   * means the session is gone (settle, hide), a 409 means another writer won
   * (adopt its row, one neutral notice), and only a real refusal renames back.
   */
  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      const clean = normalizeSessionTitle(title);
      if (clean === null) return { ok: false, error: t('session.renameInvalid') };
      const current = stateRef.current.sessions[sessionId];
      if (!current) return { ok: false, error: t('session.renameMissing') };
      const previous = current.title ?? '';
      if (previous === clean) return { ok: true };

      const local = localRef.current;
      const layer = local?.status === 'open' ? local.layer : null;
      // Durable first (the stored row + the outbox entry), then the screen.
      const intent = await enqueueSessionIntent(
        layer,
        { kind: 'rename', sessionId, title: clean },
        localWarn,
      );
      dispatch({ type: 'session-renamed', sessionId, title: clean });

      const http = apiRef.current;
      if (!http) {
        if (intent) return { ok: true };
        dispatch({ type: 'session-renamed', sessionId, title: previous });
        return { ok: false, error: t('mobile.error.notConnected.rename') };
      }

      const restore = async (reason: unknown): Promise<void> => {
        dispatch({ type: 'session-renamed', sessionId, title: previous });
        if (intent) await rollbackSessionIntent(layer, intent.local_id, reason, localWarn);
      };

      try {
        const confirmed = await renameSessionOnServer(http, sessionId, clean);
        if (apiRef.current !== http) {
          // Same rule as pin: a stale client keeps the intent for the next
          // connection instead of undoing the user's rename.
          if (intent) {
            scheduleLocalReplay(0);
            return { ok: true };
          }
          await restore(new Error('stale connection'));
          return { ok: false, error: t('session.renameFailed') };
        }
        // The service's row is the truth; the stored row becomes exactly it
        // (plus whatever is still queued behind this intent).
        const serverRow =
          confirmed && confirmed.id === sessionId ? (confirmed as Record<string, unknown>) : null;
        if (intent) {
          const row = await settleSessionIntent(
            layer,
            { sessionId, localId: intent.local_id, serverRow },
            localWarn,
          );
          if (row) dispatch({ type: 'session', session: row as Session });
        } else if (serverRow) {
          dispatch({ type: 'session', session: { ...current, ...serverRow } as Session });
        }
        return { ok: true };
      } catch (error) {
        const verdict = classifyWriteFailure(error);
        if (verdict === 'gone') {
          // 404: the session is gone, so the rename has no target. Undo the row,
          // dequeue, no banner (T701 ④). See `settleReplayedIntent` for why this
          // does not tombstone the session.
          await restore(error);
          return { ok: true };
        }
        if (verdict === 'conflict') {
          // Another writer named it first. The service wins: adopt its row (or
          // drop the optimistic one and let the next page settle it), dequeue,
          // and say so **once** — this is not an error and must not retry.
          const serverRow = authoritativeRowFrom(error);
          if (intent) {
            const row = await settleSessionIntent(
              layer,
              { sessionId, localId: intent.local_id, serverRow },
              localWarn,
            );
            if (row) dispatch({ type: 'session', session: row as Session });
          } else if (serverRow) {
            dispatch({ type: 'session', session: { ...current, ...serverRow } as Session });
          } else {
            await restore(error);
          }
          dispatch({
            type: 'notice',
            text: t('session.renameConflict'),
            reason: 'rename_conflict',
          });
          return { ok: true };
        }
        if (intent && (verdict === 'retry' || verdict === 'pause')) {
          if (verdict === 'retry' && layer) {
            const deferred = await layer
              .deferWrite(intent.local_id, error)
              .catch(() => undefined);
            scheduleLocalReplay(delayUntil(deferred?.next_retry_at));
          }
          return { ok: true };
        }
        await restore(error);
        return { ok: false, error: renameFailureMessage(error) };
      }
    },
    [localWarn, scheduleLocalReplay],
  );

  /**
   * R2.2: one project pick moves this conversation's cwd. The request is the
   * pure plan (`PATCH /api/sessions/{id}` `{cwd}`); on success the service's
   * dump replaces the cached row so `project_id` / `path` — and therefore the
   * context strip — change together. A refusal dispatches nothing.
   */
  /**
   * `PATCH /api/sessions/{id}` `{"cwd": cwd}` — the row write both the plain
   * move and the register-then-retry recovery use. The service dump replaces the
   * cached row so `project_id` / `path` / the context strip change together.
   */
  const moveSessionToCwd = useCallback(
    async (sessionId: string, cwd: string): Promise<SessionMoveOutcome> => {
      const http = apiRef.current;
      if (!http) return { ok: false, code: 'offline', error: t('mobile.error.notConnected.move') };
      const current = stateRef.current.sessions[sessionId];
      if (!current)
        return { ok: false, code: 'not_found', error: t('mobile.context.move.notFound') };
      const outcome = await moveSessionOnServer(http, sessionId, { path: cwd });
      if (!outcome.ok) return outcome;
      if (apiRef.current !== http) {
        return { ok: false, code: 'stale', error: t('mobile.context.move.failed') };
      }
      const row = applyMovedSession(current, outcome.row);
      if (!row) return { ok: false, code: 'apply_failed', error: t('mobile.context.move.failed') };
      dispatch({ type: 'session', session: row as Session });
      return { ok: true, row };
    },
    [],
  );

  const moveSessionToProject = useCallback(
    async (sessionId: string, project: ProjectInfo): Promise<SessionMoveOutcome> => {
      const cwd = typeof project?.path === 'string' ? project.path.trim() : '';
      return moveSessionToCwd(sessionId, cwd);
    },
    [moveSessionToCwd],
  );

  /**
   * `GET /api/workspaces` → the writable roots (workspace ∪ registered project
   * roots), cached per connection. Gated on the `workspaces` bit only: the read
   * was never loopback-restricted on the service, so a relay peer reads it like
   * a direct one (older daemons without the bit answer nothing and the move
   * keeps the pre-fix behaviour).
   */
  const ensureWorkspaceRoots = useCallback(async (): Promise<WorkspaceRoots | null> => {
    const http = apiRef.current;
    if (!http || !canRequest()) return null;
    if (!canAddProjectNow(capabilitiesRef.current)) return null;
    if (workspaceRootsRef.current) return workspaceRootsRef.current;
    try {
      const raw = await http.transport.request<unknown>('GET', '/api/workspaces');
      if (apiRef.current !== http) return null;
      workspaceRootsRef.current = parseWorkspaceRoots(raw);
      return workspaceRootsRef.current;
    } catch {
      return null;
    }
  }, []);

  /**
   * `POST /api/workspaces {path, name}` — register a directory *for a move*
   * (the same request as `addProject`, but it neither selects nor toasts; the
   * move owns the copy). Never throws.
   */
  const registerProjectRoot = useCallback(
    async (path: string, name: string): Promise<{ ok: boolean; error?: string }> => {
      const http = apiRef.current;
      if (!http || !canRequest()) return { ok: false, error: t('mobile.projects.add.failed') };
      if (!canAddProjectNow(capabilitiesRef.current)) {
        // The only remaining cause is a daemon without the `workspaces` bit —
        // not the connection kind, so this no longer claims "remote can't".
        return { ok: false, error: t('mobile.projects.add.unsupported') };
      }
      try {
        await http.transport.request<unknown>(
          'POST',
          '/api/workspaces',
          name ? { path, name } : { path },
        );
        // The root just became writable; drop the cache and refresh the picker.
        workspaceRootsRef.current = null;
        void projectScopeRef.current?.reloadProjects();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: addProjectFailureCopy(error) };
      }
    },
    [],
  );

  /** Re-read the waiting prompts (open / reconnect / after a queue action). */
  const refreshQueue = useCallback(async (sessionId: string) => {
    const http = apiRef.current;
    if (!http || !canRequest()) return false;
    try {
      const items = await fetchQueue(http, sessionId);
      if (apiRef.current !== http) return false;
      dispatch({ type: 'queue', sessionId, items });
      return true;
    } catch {
      // Older service: no §28 endpoints. Keep whatever the events painted.
      return false;
    }
  }, []);

  /**
   * §28 reconciliation for the two triggers a replayed event stream cannot cover
   * (foreground resume, socket reconnect): the daemon keeps the FIFO in memory,
   * so after a restart this app can hold rows the service already forgot.
   *
   * Gated by `queueNeedsReconcile` — ghost rows here, or a `queue_len` the session
   * row reports — so an idle app adds no request to the resume.
   */
  const reconcileQueue = useCallback(
    (sessionId: string | null | undefined) => {
      if (!sessionId) return;
      const rows = stateRef.current.queues[sessionId] ?? [];
      const session = stateRef.current.sessions[sessionId];
      const queueLen = (session as { queue_len?: unknown } | undefined)?.queue_len;
      const reported = typeof queueLen === 'number' && queueLen > 0 ? queueLen : 0;
      if (!queueNeedsReconcile(rows.length, reported)) return;
      void refreshQueue(sessionId);
    },
    [refreshQueue],
  );
  reconcileQueueRef.current = reconcileQueue;

  /* --------------------------------------------------------- local data (T649) */

  /**
   * The projection's rebuild read (T664): the **unfiltered** session list plus
   * the snapshot of the session the gap was seen on.
   *
   * This is deliberately the same read the screen already performs
   * (`GET /api/sessions`, `GET /api/sessions/:id/snapshot`) — the projection only
   * decides *when* to ask, never how to talk to the service. Every page (and the
   * pinned block) is required: the projection tombstones local sessions the list
   * does not contain, so a partial page would delete live conversations.
   */
  const rebuildLocalProjection = useCallback(
    async (request: ProjectionRebuildRequest): Promise<ProjectionRebuildResult> => {
      const http = apiRef.current;
      if (!http) throw new Error('nini-sync: rebuild without a connection');
      const sessions = new Map<string, Record<string, unknown>>();
      let before: string | null = null;
      // 20 × 200 is a hard ceiling, not a paging policy.
      let exhaustive = false;
      let pinsKnown = false;
      for (let page = 0; page < 20; page += 1) {
        const result = await http.listSessions({ limit: 200, before }, undefined, {
          // A rebuild must not read a 3 s-old page: its `last_seq` anchor would
          // be behind the frame that revealed the gap, costing a second round.
          cache: false,
        });
        if (Array.isArray(result.pinned)) {
          pinsKnown = true;
          for (const row of result.pinned) {
            sessions.set(row.id, row as unknown as Record<string, unknown>);
          }
        }
        for (const row of result.items ?? []) {
          sessions.set(row.id, row as unknown as Record<string, unknown>);
        }
        if (!result.hasMore || !result.nextBefore) {
          exhaustive = true;
          break;
        }
        before = result.nextBefore;
      }
      // Prefer the session the gap was seen on, then the open one, then the
      // newest row: any of them gives a valid *global* watermark, and a rebuild
      // with no snapshot at all could not move the cursor past the gap.
      const target =
        request.session_id ?? openSessionRef.current ?? sessions.keys().next().value ?? null;
      let snapshot: ProjectionRebuildResult['snapshot'] = null;
      if (target) {
        const raw = await http.transport.request<SessionSnapshot>(
          'GET',
          `/api/sessions/${encodeURIComponent(target)}/snapshot?limit=${PAGE_SIZE}`,
          undefined,
          { cache: false },
        );
        snapshot = {
          session_id: target,
          last_seq: typeof raw.last_seq === 'number' ? raw.last_seq : 0,
          session: raw.session as unknown as Record<string, unknown>,
          messages: (raw.messages ?? []) as unknown as Array<Record<string, unknown>>,
        };
      }
      return {
        sessions: [...sessions.values()],
        snapshot,
        latest: request.latest,
        // Never tombstone from a truncated list or an unknown pinned block.
        complete: exhaustive && pinsKnown,
      };
    },
    [],
  );

  /**
   * T700 — open (or re-open) the encrypted store for one `server_id`.
   *
   * Why a loop instead of a one-shot: the target can move while a slow open is
   * in flight — most importantly the persisted anchor boots first, then a
   * `server.hello` for a *different* machine (an address-book switch) arrives.
   * When that happens the freshly opened runtime is closed and the loop opens
   * the new database, so the phone never keeps a runtime for the wrong server.
   *
   * A failed open is kept (`status: 'failed'`), never retried on every render,
   * and never downgraded to a plaintext store — the same contract as before.
   */
  const startLocalBoot = useCallback(
    (serverId: string) => {
      localBootTargetRef.current = serverId;
      // A loop is already converging; the target ref above steers it.
      if (localBootRef.current) return;
      const loop = (async () => {
        for (;;) {
          const desired = localBootTargetRef.current;
          if (!desired) return;
          if (localRef.current && localServerRef.current === desired) return;
          // T1298: the list follows the host we are opening — drop rows that
          // belonged to the previous machine before any seed/page can merge.
          adoptListServer(desired);
          // A switch: close the previous database and reset its per-db refs.
          if (localRef.current) closeLocal();
          const runtime = await bootMobileLocal({
            serverId: desired,
            warn: localWarn,
            agentClasses: () => agentClassMapOf(agentsRef.current),
          });
          if (localBootTargetRef.current !== desired) {
            // The target moved while opening: discard and open the new one.
            await runtime.close();
            continue;
          }
          localRef.current = runtime;
          localServerRef.current = desired;
          setLocalData({
            status: runtime.status,
            serverId: desired,
            cipherVersion: runtime.cipherVersion,
            schemaVersion: runtime.schemaVersion,
            searchCapability: runtime.searchCapability === 'fts5' ? 'fts5' : 'none',
            reason: runtime.reason,
          });
          // T666: the ghost guard and the reconnect replay live on this runtime.
          //   - seed `deletedRef` from the database (a deletion survives a restart);
          //   - drop rows already painted for those ids (the list may have landed
          //     before the database opened);
          //   - install the replay and run it once (the boot may follow an
          //     offline delete from a previous run).
          void (async () => {
            const deleted = await deletedSessionState(runtime.layer);
            if (localServerRef.current !== desired) return;
            for (const id of deleted.hidden) {
              deletedRef.current.add(id);
              dispatch({ type: 'session-deleted', sessionId: id });
            }
            pendingDeleteRef.current = new Set(deleted.pending);
            replayRef.current = async () => {
              const current = localRef.current;
              if (!current || current.status !== 'open' || !current.layer) return;
              const layer = current.layer;
              await replayPendingWrites({
                layer,
                warn: localWarn,
                send: async (request) => {
                  const http = apiRef.current;
                  if (!http) {
                    // A paused/first-connection window: no attempt is spent, the
                    // intent simply waits for the next `online`.
                    throw Object.assign(new Error('not connected'), { code: 'not_connected' });
                  }
                  return await sendSessionIntent(http, request);
                },
                settle: (sessionId: string, outcome: LocalReplayOutcome) =>
                  settleReplayedIntent(layer, sessionId, outcome),
              });
            };
            void runLocalReplay();
          })();
          // T664: start the event projection over the same open database. Starting
          // it is local-only (cursor read); a rebuild happens on the first gap.
          void runtime
            .startProjection({ rebuild: rebuildLocalProjection })
            .catch((error: unknown) => localWarn('[nini-sync] projection did not start', error));
          return;
        }
      })();
      localBootRef.current = loop
        .catch((error: unknown) => localWarn('[nini-local] boot failed', error))
        .finally(() => {
          localBootRef.current = null;
        });
    },
    [adoptListServer, closeLocal, localWarn, rebuildLocalProjection, runLocalReplay, settleReplayedIntent],
  );

  /**
   * T700 — read the persisted anchor once, before the first boot decision.
   *
   * A hello may win the race (online cold start): it sets `bootAnchorRef` first,
   * and this read then bows out rather than overwrite a fresher value.
   */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const stored = await readLocalBootAnchor();
      const storedTarget = await readLocalBootAnchorTarget();
      if (cancelled) return;
      // T997: capture the launch snapshot before the hello-won-race return below
      // — the migration target must not follow a `hello` that moved the live
      // anchor during this launch.
      launchAnchorRef.current = stored;
      if (bootAnchorRef.current) return;
      bootAnchorRef.current = stored;
      if (anchorTargetRef.current === undefined) anchorTargetRef.current = storedTarget;
      setBootAnchor(stored);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * T700 — persist the anchor whenever hello names a (new) machine.
   *
   * This is the one write: first install, and every address-book switch. A
   * same-machine reconnect writes nothing. Offline never reaches this effect,
   * which is exactly why the previous anchor survives an offline launch.
   *
   * T1298: the target fingerprint is written alongside (and adopted as the new
   * list owner) — plus the same handling for `/api/info.server_id` (it carries
   * the same id and may answer before the hello frame).
   */
  const helloServerId = infoServerId ?? state.hello?.server_id ?? null;
  useEffect(() => {
    if (!helloServerId) return;
    authoritativeServerRef.current = helloServerId;
    adoptListServer(helloServerId);
    anchorTargetRef.current = dialTargetRef.current;
    if (dialTargetRef.current) void writeLocalBootAnchorTarget(dialTargetRef.current);
    applyAnchorUsable(true);
    const next = nextPersistedAnchor(bootAnchorRef.current, helloServerId);
    if (!next || next === bootAnchorRef.current) return;
    bootAnchorRef.current = next;
    setBootAnchor(next);
    void writeLocalBootAnchor(next);
  }, [adoptListServer, applyAnchorUsable, helloServerId]);

  /**
   * T700 — the boot decision (pure `planLocalBoot`): hello wins when present,
   * the persisted anchor is the offline fallback, and a runtime that already
   * belongs to the target is left alone. With no anchor and no hello this is
   * `wait` — the untouched first-install path.
   *
   * T1298: the anchor fallback only applies when its target matches this dial
   * (offline cold start / same-host reconnect). During a host switch
   * `anchorTrusted` is false until hello/info names the new machine.
   */
  const localBootPlan = planLocalBoot({
    helloServerId,
    anchorServerId: bootAnchor,
    currentServerId: localServerRef.current,
    anchorTrusted: anchorUsable,
  });
  const localBootTarget = localBootPlan.action === 'boot' ? localBootPlan.serverId : null;
  useEffect(() => {
    if (!localBootTarget) return;
    startLocalBoot(localBootTarget);
  }, [localBootTarget, startLocalBoot]);

  /** T700 — release the database (and its per-db refs) when the provider goes. */
  useEffect(() => () => closeLocal(), [closeLocal]);

  /**
   * Seed the session list from the local database — **before** the first network
   * page lands, so a cold open paints rows instead of nothing.
   *
   * T754: the seed now paints **the scope's own rows**, not just the unfiltered
   * list. It is read with the current agent filter (`?agent=` has the same rule:
   * `api/session-agent.ts`), so a cold start on a multi-agent daemon can no
   * longer paint every agent's rows and then have the list cleared when
   * `/api/agents` published the default one.
   *
   * Two gates that are *not* about the agent filter:
   *   - `selectedProjectId !== null` skips while **online** (and while a dial
   *     is `connecting` / `reconnecting`): local rows carry no `project_id`
   *     (the schema has none), so a project-filtered list is the service's
   *     answer. T1409: only when the connection is *down* (`offline` /
   *     `error`) is this gate relaxed — that first page will never arrive, so
   *     the local library (unfiltered) is the only list the user can get; the
   *     screen says so (`localSeedIgnoresProjectFilter`);
   *   - the list must still be empty: these rows are only a first paint, and the
   *     network page merges over them by id (`updated_at` / `pinned_at` stay the
   *     service's);
   *   - T1298: the anchor must be usable for this dial and the runtime the read
   *     started on must still be the open one with the same host (a switch in
   *     flight must not paint the old host's rows).
   *
   * The catalogue gate: while **online and multi-agent**, wait for `/api/agents`
   * to settle (`agents !== null` or `agentsError` set) before reading — that is
   * the filter the first page will carry. A daemon without the bit has no
   * catalogue to wait for, and offline there is none coming: the local rows are
   * all the user has (T700), and waiting would show an empty list.
   */
  useEffect(() => {
    const local = localRef.current;
    const runtimeServer = localServerRef.current;
    if (!local || local.status !== 'open' || !local.layer) return;
    if (!anchorUsableRef.current) return;
    // T1409: a project filter blocks the seed only while the service may still
    // answer it — offline (`offline` / `error`) the unfiltered local rows win.
    if (!projectFilterAllowsLocalSeed({ phase, selectedProjectId })) return;
    if (Object.keys(state.sessions).length > 0) return;
    const catalogueSettled = agents !== null || agentsError !== undefined;
    if (isMultiAgent(capabilities) && !catalogueSettled) return;
    let cancelled = false;
    const agentId = sessionAgentFilter;
    void (async () => {
      const rows = await readLocalSessionRows(
        { layer: local.layer, warn: localWarn },
        { agentId },
      );
      if (cancelled) return;
      // T1298: the host can switch while this read is in flight. Only paint if
      // the same runtime is still open, the authoritative host did not move,
      // and the list is not already owned by another server.
      if (!anchorUsableRef.current) return;
      if (localRef.current !== local || localServerRef.current !== runtimeServer) return;
      if (
        !localSeedAllowed({
          seededServerId: runtimeServer,
          runtimeServerId: localServerRef.current,
          listServerId: listServerRef.current,
          knownServerId: authoritativeServerRef.current,
        })
      ) {
        return;
      }
      // T1409: the gate can close while the read is in flight (the link came
      // back — the service's scoped page is on its way; or a project was
      // picked). Re-check the live phase/pick before painting.
      if (
        !projectFilterAllowsLocalSeed({
          phase: phaseRef.current,
          selectedProjectId: selectedProjectIdRef.current,
        })
      ) {
        return;
      }
      const sessions = sessionsFromLocalRows(rows).filter(
        (session) => !deletedRef.current.has(session.id),
      );
      if (sessions.length > 0) {
        animateLayoutFor(stateRef.current, { type: 'sessions', sessions });
        dispatch({ type: 'sessions', sessions });
        listServerRef.current = runtimeServer;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    localData.status,
    localData.serverId,
    phase,
    selectedProjectId,
    sessionAgentFilter,
    state.sessions,
    localWarn,
    agents,
    agentsError,
    capabilities,
    helloServerId,
  ]);

  /**
   * T698 / ADR v2 §5：本地正文优先，**不看传输门**。
   *
   * 这是「手机端离线也能首帧看到内容」的关键一层：`openSession` 的
   * `!http || !canRequest()` 守卫在它之后，`ChatScreen` 的 `phase !== 'online'`
   * 只在它之后拦网络补读。命中即 `dispatch` 三件事（与 `openSession` 同形）：
   * `session`（本地行）/ `messages`（正文）/ `history`（声称「历史已知」）——
   * 同一个 tick 落地，中间不存在「切了但没正文」的帧。
   *
   * 幂等：本进程每个会话最多读一次（命中 / 未命中都记住），并发调用共用一
   * 个 Promise。删除会话时由 `session-deleted` 分支清掉标记。
   */
  const primeSession = useCallback(
    async (sessionId: string): Promise<boolean> => {
      const local = localRef.current;
      if (!local || local.status !== 'open' || !local.layer) return false;
      if (primedRef.current.has(sessionId)) return true;
      const pending = primePendingRef.current.get(sessionId);
      if (pending) return pending;
      const layer = local.layer;
      const read = (async () => {
        const hit = await readLocalSession({ layer, warn: localWarn }, sessionId);
        primedRef.current.add(sessionId);
        if (!hit) return false;
        if (hit.history.session) dispatch({ type: 'session', session: hit.history.session });
        animateLayoutFor(stateRef.current, {
          type: 'messages',
          sessionId,
          messages: hit.history.messages,
        });
        dispatch({ type: 'messages', sessionId, messages: hit.history.messages });
        // The cache may hold only a prefix: claim no more than "older may
        // exist", so `loadOlder` is offered and the snapshot decides `hasMore`.
        dispatch({ type: 'history', sessionId, hasMore: true, oldestSeq: null });
        return true;
      })();
      primePendingRef.current.set(sessionId, read);
      try {
        return await read;
      } finally {
        primePendingRef.current.delete(sessionId);
      }
    },
    [localWarn],
  );

  /* ------------------------------------------------------------ 首帧计时器 */

  const clearFirstFrameTimer = useCallback((sessionId: string) => {
    const timer = firstFrameTimersRef.current.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      firstFrameTimersRef.current.delete(sessionId);
    }
  }, []);

  /** 网络补读开始：建条目 + 4 s 到点（只改文案，不清正文）。 */
  const startFirstFrame = useCallback(
    (sessionId: string) => {
      clearFirstFrameTimer(sessionId);
      setFirstFrame((current) => ({
        ...current,
        [sessionId]: { startedAt: Date.now(), stalled: false, error: null, message: null },
      }));
      const timer = setTimeout(() => {
        firstFrameTimersRef.current.delete(sessionId);
        const current = stateRef.current;
        // 落地或已报错 ⇒ 到点也不再翻文案（一次只给一个明确状态）。
        if (current.history[sessionId] !== undefined) return;
        setFirstFrame((frames) => {
          const entry = frames[sessionId];
          if (!entry || entry.error) return frames;
          if (entry.stalled) return frames;
          return { ...frames, [sessionId]: { ...entry, stalled: true } };
        });
      }, FIRST_FRAME_STALL_MS);
      firstFrameTimersRef.current.set(sessionId, timer);
    },
    [clearFirstFrameTimer],
  );

  const settleFirstFrame = useCallback(
    (sessionId: string) => {
      clearFirstFrameTimer(sessionId);
      setFirstFrame((current) => {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
    },
    [clearFirstFrameTimer],
  );

  /** 卸载时停掉所有计时器（切走会话由 `settleFirstFrame` 清）。 */
  useEffect(
    () => () => {
      for (const timer of firstFrameTimersRef.current.values()) clearTimeout(timer);
      firstFrameTimersRef.current.clear();
    },
    [],
  );

  const openSession = useCallback(
    async (sessionId: string, options?: { fresh?: boolean }) => {
      openSessionRef.current = sessionId;
      /**
       * T698（ADR v2 §5 第 ③ 层）：**先**读本地，再判传输。
       *
       * 顺序本身就是修法：原先是 `if (!http || !canRequest()) return false`
       * 挡在本地读前面，离线时连缓存正文都读不到。现在守卫只挡网络补读。
       */
      const primed = await primeSession(sessionId);
      const http = apiRef.current;
      // Backgrounded / no transport: the primed content stays; fetch when the
      // user can see it (the foreground resume re-opens the session).
      if (!http || !canRequest()) return primed;

      if (options?.fresh) {
        // 重试：先清在途分页标记与上一轮的首帧态，再发**一个**请求。
        pagingRef.current.delete(sessionId);
        settleFirstFrame(sessionId);
      }
      // 没落地过（`history` 未知）才建首帧计时；本地命中已经在 `history` 里。
      if (stateRef.current.history[sessionId] === undefined) startFirstFrame(sessionId);
      const local = localRef.current;

      try {
        // One page, not the whole session: a 665-message conversation must not
        // be shipped over the wire (or mounted) before the first frame.
        const raw = await http.transport.request<SessionSnapshot>(
          'GET',
          `/api/sessions/${encodeURIComponent(sessionId)}/snapshot?limit=${PAGE_SIZE}`,
          undefined,
          { cache: options?.fresh ? false : undefined },
        );
        const snapshot = raw;
        // Advance the resume cursor before applying, so a reconnect uses
        // `since=last_seq` and already-snapshotted events are not replayed.
        seqRef.current = Math.max(seqRef.current, snapshot.last_seq);
        animateLayoutFor(stateRef.current, { type: 'snapshot', snapshot });
        dispatch({ type: 'snapshot', snapshot });
        settleFirstFrame(sessionId);
        // Back-fill what the network just gave us (T647's other half). Fire and
        // forget: a failed local write only means the next open reads the network.

        if (local && local.layer) {
          void backfillLocalSession(
            { layer: local.layer, warn: localWarn },
            { session: snapshot.session, messages: snapshot.messages ?? [] },
          );
        }
        // §28: a cold open / reconnect has no queue events to replay, so the
        // strip re-reads the FIFO. Older services answer 404 — ignored.
        void refreshQueue(sessionId);
        // Design §7 trigger 1: opening / switching a session pulls its jobs
        // (the controller gates on `shell.background`, so an older daemon never
        // sees the request). The foreground resume arrives here too.
        void loadJobs(sessionId);
        // §40: a reload/冷启动之前的待答卡不会再发 `question.requested`，
        // 只能靠这一读补齐（能力位缺席时函数内部直接返回）。
        void refreshQuestions(sessionId);
        return true;
      } catch (error) {
        // A primed local hit already painted the conversation: an offline
        // snapshot is 「正在显示本地缓存」, not a red banner over readable
        // content. The next reconnect refreshes it.
        if (primed) {
          settleFirstFrame(sessionId);
          return true;
        }
        // 没正文可看、请求也失败：给一个明确错因（`failed` + 重试），不再假装在等。
        clearFirstFrameTimer(sessionId);
        const message = error instanceof Error ? error.message : String(error);
        // A session-scoped read: a bare 404 here IS conclusive (T730). It gets
        // the readable sentence on the placeholder and **no banner**, so no
        // status code reaches the page or a toast.
        const gone = sessionGoneCopy(error, { strict404: false });
        setFirstFrame((current) => ({
          ...current,
          [sessionId]: {
            startedAt: current[sessionId]?.startedAt ?? Date.now(),
            stalled: false,
            error: message,
            message: gone?.line ?? null,
          },
        }));
        if (!gone) reportError('snapshot', error);
        return false;
      }
    },
    [
      primeSession,
      settleFirstFrame,
      startFirstFrame,
      clearFirstFrameTimer,
      loadJobs,
      refreshQueue,
      refreshQuestions,
      reportError,
      localWarn,
    ],
  );

  /* App lifecycle: background = silent, foreground = resume from `seqRef`. */
  useEffect(() => {
    const bridge = createLifecycleBridge(
      {
        cursor: () => seqRef.current,
        pause: pauseForBackground,
        resume: resumeFromBackground,
        refreshTail: async () => {
          // Two visible things: the session list and the open conversation's
          // tail. Both are `fresh`: a 3 s-old cache hit is not a refresh.
          await refreshSessions({ fresh: true });
          const open = openSessionRef.current;
          if (!open || !canRequest()) return;
          // §28: the FIFO is daemon memory, so this app can still hold the rows a
          // restarted service forgot. Re-read before the snapshot — the merge in
          // the transport collapses it with the read `openSession` issues.
          reconcileQueue(open);
          await openSession(open, { fresh: true });
        },
        onForeground: () => {
          const pending = stateRef.current.permissions.length;
          if (pending === 0) return;
          // V1 has no APNs: highlight on foreground (+ local notification only
          // when expo-notifications was wired — see src/notify/local.ts).
          setPermissionFlash((value) => value + 1);
          notifyPermissionPending(pending);
        },
        log: __DEV__
          ? (message, detail) => console.log('[nini]', message, detail ?? '')
          : undefined,
      },
      AppState,
    );
    return () => bridge.dispose();
  }, [openSession, pauseForBackground, reconcileQueue, refreshSessions, resumeFromBackground]);

  /** Paging guard: one in-flight request per session, keyed by id. */
  const pagingRef = useRef<Set<string>>(new Set());

  const loadOlder = useCallback(
    async (sessionId: string) => {
      const http = apiRef.current;
      const entry = stateRef.current.history[sessionId];
      if (!http || !canRequest() || !entry?.hasMore || pagingRef.current.has(sessionId)) return 0;
      const firstId = stateRef.current.messages[sessionId]?.[0]?.id;
      const cursor = entry.oldestSeq ?? firstId;
      if (cursor === null || cursor === undefined) return 0;
      pagingRef.current.add(sessionId);
      dispatch({ type: 'history-loading', sessionId, loading: true });
      try {
        const page = await http.transport.request<MessagePage>(
          'GET',
          `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${PAGE_SIZE}&before=${encodeURIComponent(
            String(cursor),
          )}`,
        );
        const items = Array.isArray(page?.items) ? page.items : [];
        if (items.length > 0) {
          animateLayoutFor(stateRef.current, { type: 'messages', sessionId, messages: items });
          dispatch({ type: 'messages', sessionId, messages: items });
        }
        dispatch({
          type: 'history',
          sessionId,
          hasMore: page?.has_more === true,
          oldestSeq: typeof page?.oldest_seq === 'number' ? page.oldest_seq : null,
        });
        return items.length;
      } catch (error) {
        // Paging a session that no longer exists is 「older history is gone」, not
        // a red banner with a status code: say it in words instead.
        const gone = sessionGoneCopy(error, { strict404: false });
        if (gone) dispatch({ type: 'notice', text: gone.line, reason: 'session_gone' });
        else reportError('messages', error);
        dispatch({ type: 'history-loading', sessionId, loading: false });
        return 0;
      } finally {
        pagingRef.current.delete(sessionId);
      }
    },
    [reportError],
  );

  /* --------------------------------------------------------------- 回合态 */

  /**
   * 提交成功且**预期开启回合**：置 `pendingTurn` 并挂 10 s 兜底（2026-12-08）。
   *
   * `sendPrompt` 一返回，屏幕的 `sending` 就置 false，而服务的 `turn.started`
   * 还要晚到（agent 会话更久）——这段空窗靠这里兜着，停止按钮才不会消失。
   */
  const armPendingTurn = useCallback((sessionId: string) => {
    const timers = pendingTurnTimersRef.current;
    const existing = timers.get(sessionId);
    if (existing !== undefined) clearTimeout(existing);
    dispatch({ type: 'turn-pending', sessionId, pending: true });
    const timer = setTimeout(() => {
      timers.delete(sessionId);
      dispatch({ type: 'turn-pending', sessionId, pending: false });
    }, PENDING_TURN_TIMEOUT_MS);
    timers.set(sessionId, timer);
  }, []);

  /** 回合开始 / 结束 / 失败 / 取消：撤掉兜底并清标记（幂等）。 */
  const releasePendingTurn = useCallback((sessionId: string) => {
    const timers = pendingTurnTimersRef.current;
    const timer = timers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(sessionId);
    }
    dispatch({ type: 'turn-pending', sessionId, pending: false });
  }, []);

  const sendPrompt = useCallback(
    async (
      sessionId: string,
      text: string,
      options?: { priority?: boolean; attachments?: PromptAttachment[]; delivery?: DeliveryMode },
    ) => {
      const http = apiRef.current;
      if (!http) {
        reportError('prompt', new Error(t('mobile.error.notConnected.prompt')));
        return false;
      }
      // §28: always offer the queue. Idle → a normal turn; busy → 202 unless the
      // service predates the field, in which case the 409 fallback below runs.
      // §36: an explicit `delivery` replaces the `queue` flag (and is only ever
      // set when the daemon advertises `prompt.steer`), so a service without the
      // capability receives the exact pre-§36 body.
      const outcome = await sendPromptWithQueue(http, sessionId, text, {
        queue: true,
        priority: options?.priority === true,
        attachments: options?.attachments,
        delivery: options?.delivery,
      });
      switch (outcome.kind) {
        case 'sent':
          dispatch({ type: 'session-status', sessionId, status: 'running' });
          break;
        case 'steer':
          // §4.3: accepted is not "already read" — the chip starts pending and
          // the service moves it (`turn.steered` / `turn.steer_dropped`).
          dispatch({
            type: 'steer-upsert',
            sessionId,
            chip: chipAccepted(outcome.messageId, outcome.turnId ?? '', text, Date.now()),
          });
          break;
        case 'break': {
          // §6.5.5: 200 = the old turn retired (`kept_partial`); 202 = the
          // message waits at the head of the queue once it exits. Both draw the
          // authoritative break chip; `turn.broken` may already have done it.
          if (outcome.messageId) {
            dispatch({
              type: 'steer-upsert',
              sessionId,
              chip: chipBroken(outcome.messageId, text, outcome.queuedNext, Date.now()),
            });
          }
          if (!outcome.queuedNext) {
            // The old turn is gone and this message runs now.
            dispatch({ type: 'session-status', sessionId, status: 'running' });
          }
          break;
        }
        case 'queued': {
          // Paint the row immediately (the `prompt.queued` event may already
          // have done it — upsert by queue_id keeps both idempotent), then let
          // `GET /queue` reconcile positions with the service.
          dispatch({
            type: 'queue',
            sessionId,
            items: withQueueItem(stateRef.current.queues[sessionId] ?? [], {
              queue_id: outcome.queueId || `local_${Date.now().toString(36)}`,
              position: outcome.position,
              text,
              created_at: new Date().toISOString(),
            }),
          });
          dispatch({ type: 'session-status', sessionId, status: 'running' });
          void refreshQueue(sessionId);
          break;
        }
        case 'full':
          // Draft stays: the user can delete a queued prompt and send again.
          dispatch({
            type: 'error',
            code: 'queue_full',
            message: t('mobile.queue.full', { count: QUEUE_MAX_ITEMS }),
            retryable: false,
          });
          break;
        case 'busy':
          dispatch({
            type: 'error',
            code: 'session_busy',
            message: t('error.sessionBusy.message', { seconds: outcome.seconds }),
            retryable: false,
          });
          break;
        default:
          reportError('prompt', outcome.error);
          break;
      }
      // 2026-12-08 回合态：只有**预期开启新回合**的投递才置 `pendingTurn` ——
      // `202` 排队、§36 忙时插话（steer）、break 接管都不置（排队不该出现停止
      // 按钮）。置上之后由 `turn.started` 接手，10 s 兜底兜底。
      if (opensTurn(outcome.kind)) armPendingTurn(sessionId);
      // `true` = the composer may clear the draft (sent *or* queued).
      return draftAccepted(outcome);
    },
    [armPendingTurn, refreshQueue, reportError],
  );

  const abort = useCallback(
    async (sessionId: string) => {
      const http = apiRef.current;
      if (!http) {
        reportError('abort', new Error(t('mobile.error.notConnected.abort')));
        return false;
      }
      // 2026-12-08：还没真正开回合（请求态 → 回合态的空窗）时点了停止。这一轮
      // 不会有 `turn.finished` 到达，本地必须自己收尾，否则按钮卡在「■」。
      const wasPending = pendingTurnFor(stateRef.current, sessionId);
      try {
        // §28: abort clears the queue too and reports what it dropped; the body
        // is the only place that count lives (`client.abort()` discards it).
        const cleared = await abortWithCleared(http, sessionId);
        dispatch({ type: 'session-status', sessionId, status: 'idle' });
        dispatch({ type: 'queue', sessionId, items: [] });
        if (cleared.length > 0) {
          dispatch({
            type: 'notice',
            text: t('mobile.queue.cleared', { count: cleared.length }),
            reason: 'queue_cleared',
          });
        }
        releasePendingTurn(sessionId);
        return true;
      } catch (error) {
        // 404 / 409：服务端此刻没有可中止的回合 —— 用户要的结果已经达成，
        // 不弹「中断失败」（一次「提前停止」不该被报成错误）。
        if (alreadyStoppedError(error)) {
          dispatch({ type: 'session-status', sessionId, status: 'idle' });
          releasePendingTurn(sessionId);
          if (wasPending) {
            dispatch({
              type: 'notice',
              text: t('mobile.turn.cancelled'),
              reason: 'turn_cancelled',
            });
          }
          return true;
        }
        reportError('abort', error);
        return false;
      }
    },
    [releasePendingTurn, reportError],
  );

  /** `↑` on a queue row: move it to the head, then reconcile. */
  const promoteQueued = useCallback(
    async (sessionId: string, queueId: string) => {
      const http = apiRef.current;
      if (!http) return false;
      // Optimistic: the row jumps to #1 immediately; the event + GET confirm.
      const current = stateRef.current.queues[sessionId] ?? [];
      const target = current.find((item) => item.queue_id === queueId);
      if (target) {
        dispatch({
          type: 'queue',
          sessionId,
          items: [target, ...current.filter((item) => item.queue_id !== queueId)],
        });
      }
      try {
        await promoteQueueItem(http, sessionId, queueId);
        void refreshQueue(sessionId);
        return true;
      } catch (error) {
        // 幽灵行：FIFO 是 daemon 内存（重启即空），所以这一行可能在点击落地
        // 之前就没了。上面的乐观上移画出了一行没人拥有的行 —— 把它移除并重新
        // 对账，不弹 `mobile.queue.failed`（用户要的结果已经成立）。
        if (isQueueItemGone(error)) {
          dispatch({
            type: 'queue',
            sessionId,
            items: (stateRef.current.queues[sessionId] ?? []).filter(
              (item) => item.queue_id !== queueId,
            ),
          });
          void refreshQueue(sessionId);
          dispatch({
            type: 'notice',
            text: t('mobile.queue.promoteGone'),
            reason: 'queue_promote_gone',
          });
          return true;
        }
        dispatch({
          type: 'notice',
          text: t('mobile.queue.failed'),
          reason: 'queue_failed',
        });
        void refreshQueue(sessionId);
        return false;
      }
    },
    [refreshQueue],
  );

  /** `×` on a queue row. */
  const removeQueued = useCallback(
    async (sessionId: string, queueId: string) => {
      const http = apiRef.current;
      if (!http) return false;
      dispatch({
        type: 'queue',
        sessionId,
        items: (stateRef.current.queues[sessionId] ?? []).filter(
          (item) => item.queue_id !== queueId,
        ),
      });
      try {
        await removeQueueItem(http, sessionId, queueId);
        void refreshQueue(sessionId);
        return true;
      } catch (error) {
        // Already gone: the daemon holds the FIFO in memory, so a restart (or
        // another client) can drop the row first. The optimistic removal above
        // is the whole outcome — no `queue.failed` notice.
        if (isQueueItemGone(error)) return true;
        dispatch({
          type: 'notice',
          text: t('mobile.queue.failed'),
          reason: 'queue_failed',
        });
        void refreshQueue(sessionId);
        return false;
      }
    },
    [refreshQueue],
  );

  /**
   * ADR-0007 撤回. Local-only for a still-waiting steer (stage 3 has no retract
   * verb — TUI does the same); a `queued` chip also drops its real FIFO row so
   * the next turn does not run a message the user just withdrew.
   */
  const withdrawSteer = useCallback(
    async (sessionId: string, messageId: string) => {
      const chip = (stateRef.current.steers[sessionId] ?? []).find(
        (item) => item.messageId === messageId,
      );
      if (!chip) return '';
      const http = apiRef.current;
      if (chip.state === 'queued' && chip.queueId && http) {
        try {
          await removeQueueItem(http, sessionId, chip.queueId);
        } catch {
          // A row the service already dropped is gone either way.
        }
        void refreshQueue(sessionId);
      }
      dispatch({ type: 'steer-retract', sessionId, messageId });
      return chip.text;
    },
    [refreshQueue],
  );

  /**
   * ADR-0007 改投: take a `queued` steer back out of the FIFO and steer the
   * running turn now. Returns the text when it failed so the composer keeps it.
   */
  const switchQueuedSteer = useCallback(
    async (sessionId: string, messageId: string) => {
      const chip = (stateRef.current.steers[sessionId] ?? []).find(
        (item) => item.messageId === messageId,
      );
      const http = apiRef.current;
      if (!chip || chip.state !== 'queued' || !http) return chip?.text ?? '';
      try {
        if (chip.queueId) await removeQueueItem(http, sessionId, chip.queueId);
      } catch {
        // Already gone: the resend below is still the right move.
      }
      dispatch({ type: 'steer-retract', sessionId, messageId });
      void refreshQueue(sessionId);
      const ok = await sendPrompt(sessionId, chip.text, { delivery: 'steer' });
      return ok ? '' : chip.text;
    },
    [refreshQueue, sendPrompt],
  );

  const resolvePermission = useCallback(
    async (
      requestId: string,
      decision: PermissionDecision,
      options?: { scope?: 'once' | 'turn' | 'session'; tool?: string },
    ) => {
      const http = apiRef.current;
      if (!http) {
        reportError('permission', new Error(t('mobile.error.notConnected.permission')));
        return false;
      }
      try {
        // §23: the SDK helper speaks `{decision}` only, so build the body here.
        // A deny grants nothing; `once` keeps the pre-§23 wire shape; an
        // out-of-contract scope is dropped instead of making the service 422.
        const scope = options?.scope ?? 'once';
        const body: Record<string, unknown> = { decision, by: 'mobile' };
        if (decision === 'allow' && (scope === 'turn' || scope === 'session')) {
          body.scope = scope;
          if (options?.tool) body.tool = options.tool;
        }
        await http.transport.request<void>(
          'POST',
          `/api/permissions/${encodeURIComponent(requestId)}`,
          body,
        );
        dispatch({ type: 'permission-resolved', id: requestId });
        return true;
      } catch (error) {
        reportError('permission', error);
        return false;
      }
    },
    [reportError],
  );

  const clearError = useCallback(() => {
    dispatch({ type: 'clear-error' });
  }, []);

  const clearNotice = useCallback(() => {
    dispatch({ type: 'clear-notice' });
  }, []);

  /* boot: restore the last connection and reconnect */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // T997: freeze the persisted anchor before the connection dials. `/api/info`
      // can answer (and the legacy migration run) before this render's async
      // anchor read lands, so the boot path reads it itself here.
      const storedAnchor = await readLocalBootAnchor();
      const storedAnchorTarget = await readLocalBootAnchorTarget();
      if (cancelled) return;
      launchAnchorRef.current = storedAnchor;
      if (anchorTargetRef.current === undefined) anchorTargetRef.current = storedAnchorTarget;
      // The address book must be readable before a relay route touches it,
      // otherwise the first `touch` would persist an empty list over yesterday's.
      await hydratePairings();
      if (cancelled) return;
      const stored = await loadConnection();
      if (cancelled) return;
      // T971 + T972 — the address book is authoritative for the reconnect
      // credential: boot dials the row's token (not a stale persisted copy),
      // skips a revoked row (a code-only record may be a spent single-use
      // code), and keeps the persisted record when no row matches.
      const pairingState = getPairingState();
      const bootPlan = planBootConnection(stored, pairingState.pairings, pairingState.activeId);
      if (bootPlan.kind === 'dial') {
        try {
          await connect(bootPlan.config as ConnectionConfig);
        } catch (error) {
          setPhase('error');
          setPhaseDetail(errorMessage(error));
          reportError('connect', error);
        }
      } else if (!cancelled) {
        // T1298: no dial this launch (no stored connection / revoked row) —
        // the persisted anchor still opens the offline library as before.
        applyAnchorUsable(true);
      }
      if (!cancelled) setReady(true);
    })();
    return () => {
      cancelled = true;
      streamRef.current?.abort();
      apiRef.current?.close();
    };
  }, [applyAnchorUsable, connect, reportError]);

  /* resync.required: pull a fresh snapshot instead of replaying. */
  useEffect(() => {
    if (!state.resyncNeeded) return;
    const http = apiRef.current;
    if (!http) {
      dispatch({ type: 'resync-done' });
      return;
    }
    void (async () => {
      try {
        // The first page in the current project scope, pin fold included
        // (`applySessionsPage`); the scope keeps its cursor authoritative.
        await projectScopeRef.current?.refresh({ fresh: true });
        // §38: a truncated replay (`>5000` frames) is exactly the case where the
        // favorites list may have missed `favorites.changed` frames — re-pull it
        // together with the snapshot (gated by the capability, coalesced).
        void loadFavorites();
      } catch (error) {
        reportError('resync', error);
      } finally {
        dispatch({ type: 'resync-done' });
        setEpoch((value) => value + 1);
      }
    })();
  }, [state.resyncNeeded, loadFavorites, reportError]);

  const searchLocal = useCallback(
    async (text: string, options?: { limit?: number; sessionId?: string }) => {
      const local = localRef.current;
      if (!local) return { status: 'unsupported' as const, reason: 'no-local-store' };
      return local.search(text, options);
    },
    [],
  );

  const localMinChars = useCallback((scope: 'session' | 'all') => {
    return localRef.current?.minChars(scope) ?? 1;
  }, []);

  /**
   * T665 — run one retention sweep now. The screen hands its parsed value in, so
   * the sweep uses the number the user just picked (the store does not re-read
   * the preference); `null` retention means 「use whatever is stored」, which is
   * what boot does. A storage-level failure propagates to the caller, which
   * shows it as a notice — a save must not look like it silently did nothing.
   */
  const previewEvictLocalBodies = useCallback(async (retention?: RetentionValue | null) => {
    const local = localRef.current;
    if (!local) return null;
    return local.previewEvictBodies({ retention: retention ?? null });
  }, []);

  const evictLocalBodies = useCallback(async (retention?: RetentionValue | null) => {
    const local = localRef.current;
    if (!local) return null;
    return local.evictBodies({ retention: retention ?? null });
  }, []);

  const value = useMemo<StoreValue>(
    () => ({
      state,
      phase,
      phaseDetail,
      config,
      lastConfig,
      ready,
      epoch,
      canUseRest: api !== null,
      transport,
      model,
      modelSource,
      providerId,
      capabilities,
      turnBudget,
      effective,
      actorRole,
      refreshActorRole,
      canPin: hasPinCapability(capabilities),
      canRename: hasRenameCapability(capabilities),
      canSwitchModel: hasModelCapability(capabilities),
      canSteer: steerCapable(capabilities),
      canRestart: hasRestartCapability(capabilities) && isSuperAdminRole(actorRole),
      restart,
      startRestart,
      favorites,
      favoritesAvailable,
      favoritesLoading,
      loadFavorites,
      addFavorite,
      removeFavorite,
      clearFavorites,
      isFavorited,
      projects,
      projectFilterVisible:
        hasProjectsCapability(capabilities) &&
        canSelectProjectNow(capabilities, transport, effective),
      // The `workspaces` bit alone — a relay peer registers like a direct one
      // now that the daemon authorises by channel pairing.
      canAddProject: canAddProjectNow(capabilities),
      selectedProjectId,
      // T1409 — derived from the same pure gate the seed effect uses (an
      // offline list seeded under a picked project shows every project's rows).
      localSeedIgnoresProjectFilter: localSeedIgnoresProjectFilterNow({
        phase,
        selectedProjectId,
        localOpen: localData.status === 'open',
      }),
      selectProject,
      addProject,
      projectNotice,
      dismissProjectNotice,
      providers,
      providersError,
      loadProviders,
      setDefaultModel,
      refreshModelInfo,
      selectModel,
      switchSessionAgent,
      agents,
      agentsError,
      selectedAgent,
      sessionAgentFilter,
      agentFilterVisible: agents !== null && canUseAgentFilter(effective),
      selectSessionAgentFilter,
      loadAgents,
      selectAgent,
      connect,
      disconnect,
      refreshSessions,
      loadMoreSessions,
      sessionHasMore,
      sessionLoadingMore,
      sessionLoadMoreError,
      sessionsHydrated,
      permissionFlash,
      createSession,
      canCreateSession: canCreateSessionNow(capabilities, transport, effective),
      createBlockedReason: createBlockedReasonNow(capabilities, transport, effective),
      deleteSession,
      setPinned,
      renameSession,
      moveSessionToProject,
      moveSessionToCwd,
      ensureWorkspaceRoots,
      registerProjectRoot,
      openSession,
      primeSession,
      firstFrame,
      loadOlder,
      sendPrompt,
      abort,
      refreshQueue,
      loadJobs,
      setLoop: (sessionId, loop) => dispatch({ type: 'loop', sessionId, loop }),
      promoteQueued,
      removeQueued,
      withdrawSteer,
      switchQueuedSteer,
      resolvePermission,
      canQuestions: hasQuestionCapability(capabilities),
      submitQuestion,
      refreshQuestions,
      clearError,
      clearNotice,
      localData,
      searchLocal,
      localMinChars,
      storeBusy,
      previewEvictLocalBodies,
      evictLocalBodies,
      api,
    }),
    [
      state,
      phase,
      phaseDetail,
      config,
      lastConfig,
      ready,
      epoch,
      transport,
      model,
      modelSource,
      providerId,
      capabilities,
      turnBudget,
      effective,
      actorRole,
      refreshActorRole,
      restart,
      startRestart,
      favorites,
      favoritesAvailable,
      favoritesLoading,
      loadFavorites,
      addFavorite,
      removeFavorite,
      clearFavorites,
      isFavorited,
      projects,
      selectedProjectId,
      projectNotice,
      selectProject,
      addProject,
      dismissProjectNotice,
      providers,
      providersError,
      loadProviders,
      setDefaultModel,
      refreshModelInfo,
      selectModel,
      switchSessionAgent,
      agents,
      agentsError,
      selectedAgent,
      sessionAgentFilter,
      selectSessionAgentFilter,
      loadAgents,
      selectAgent,
      connect,
      disconnect,
      refreshSessions,
      loadMoreSessions,
      sessionHasMore,
      sessionLoadingMore,
      sessionLoadMoreError,
      sessionsHydrated,
      permissionFlash,
      createSession,
      deleteSession,
      setPinned,
      renameSession,
      moveSessionToProject,
      moveSessionToCwd,
      ensureWorkspaceRoots,
      registerProjectRoot,
      openSession,
      primeSession,
      firstFrame,
      loadOlder,
      sendPrompt,
      abort,
      refreshQueue,
      loadJobs,
      promoteQueued,
      removeQueued,
      withdrawSteer,
      switchQueuedSteer,
      resolvePermission,
      submitQuestion,
      refreshQuestions,
      clearError,
      clearNotice,
      localData,
      searchLocal,
      localMinChars,
      storeBusy,
      previewEvictLocalBodies,
      evictLocalBodies,
      api,
    ],
  );

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreValue {
  const value = useContext(StoreContext);
  if (!value) throw new Error(t('mobile.error.providerHook'));
  return value;
}
