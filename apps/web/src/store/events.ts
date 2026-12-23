/**
 * Pure-ish event reducer. One function, one event in, a partial state out.
 *
 * Idempotency rule from the contract: every event carries a monotonic `seq`; the
 * store drops anything `<= lastSeq`, so a replayed batch (reconnect, resync) can
 * never double-render deltas. The reducer is still written to be idempotent on
 * its own (upserts by id) because two transports can race.
 */

import {
  num,
  parseMessage,
  parsePart,
  parsePermission,
  parseSession,
  rec,
  str,
  toolNameFrom,
} from '../lib/parse';
import { permissionRecordText, retryApprovalText } from '../lib/permission';
import {
  EMPTY_CONSOLE_LOG,
  applyDelta,
  applyFinished,
  applyStarted,
  type ConsoleLogLiveState,
} from '../lib/consoleLog';
import { appendCheckpoint, type CheckpointEntry, type CheckpointPause } from '../lib/checkpoint';
import { parseCompaction, preserveCompaction } from '../lib/compact';
import {
  capabilityDeniedCopy,
  imageUnsupportedCopy,
  serviceErrorCopy,
} from '../lib/errorCopy';
import { t } from '../lib/i18n';
import { isPermissionScope } from '../lib/permissionScope';
import {
  insertQuestion,
  parseQuestionRequest,
  parseQuestionResolved,
  resolveQuestion,
} from '../lib/question';
import { applyQueueOrder, insertQueueItem, parseQueueItem } from '../lib/queue';
import { insertByUpdatedAt, pinListAfterUpdate } from '../lib/sessionPin';
import {
  isAllSessionsScope,
  sessionInScope,
  type SessionListScope,
} from '../lib/sessionScope';
import type { PromptAttachment } from '../lib/upload';
import type {
  BreakLine,
  Decision,
  Message,
  NiniEvent,
  Part,
  PermissionEntry,
  PermissionRequest,
  PermissionScope,
  PolicyNotice,
  QueueItem,
  QuestionEntry,
  Session,
  ServerInfo,
  SteerMeta,
  TextPart,
  ToolState,
  TurnNotice,
} from '../lib/types';
import type { SteerState, TurnPhase } from '../lib/steer';
import type { ShellJobLike } from '../lib/transcript';
import type { OutboundMessage, OutboundMismatch } from './outbound';
// One logical part reaches the console under **two ids**: the live SSE random
// hex id (`opencode_http.py#_delta`) and the REST/snapshot `<message>:<type>:<n>`
// (`opencode_http.py#message_of`). Folding them by `id` alone put the same
// sentence twice in one bubble. The identity rule (message + type / call id /
// file ref, first arrival keeps the id, losers parked in `alias_ids`) already
// exists and is tested in the client-data store; reuse it verbatim instead of
// growing a second, drifting implementation here.
import {
  HOST0,
  mergePartIdentity,
  partIdentityKey,
} from '../../../../packages/nini-client-data/src/domain/types';

export type ToastKind = 'info' | 'success' | 'error';

export interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
  /**
   * Optional action link (e.g. the login URL an agent requires). Rendered as a
   * real `<a target="_blank" rel="noopener">`; absent on ordinary toasts.
   */
  href?: string;
}

/**
 * A send that hit `409 session_busy`: the previous turn is genuinely running.
 * The chat shows it with an abort action instead of a raw HTTP status.
 */
export interface BusyNotice {
  sessionId: string;
  /** The draft that was not sent; the abort action resends it. */
  text: string;
  /** Attachments that were staged with the draft (resent verbatim). */
  attachments?: PromptAttachment[];
  /** How long the previous turn has been running (whole seconds). */
  seconds: number;
}

/**
 * The provider refused an image because the model cannot read one.
 *
 * The raw fields are kept (not the formatted copy) so the banner re-renders in
 * the current language; the copy itself comes from `imageUnsupportedCopy`.
 */
export interface ImageNotice {
  sessionId?: string;
  code?: string;
  message?: string;
  detail?: string;
  provider?: string;
  model?: string;
}

export interface HistoryPage {
  /** Older messages exist before `oldestSeq`. */
  hasMore: boolean;
  /** Paging cursor for the oldest loaded message (server window seq). */
  oldestSeq: number | null;
  /** A `loadOlder` request is in flight (keeps scroll handlers from re-firing). */
  loading: boolean;
}

export interface DataState {
  /**
   * 重放幂等水位：`(message_id, part_id)` → 已应用的最大 `part.delta` seq。
   *
   * `lastSeq` 的全局去重只在游标单调时不回退才成立；重连/重建把游标重置
   * （`bootstrap` 回到 0 再合并快照）时，本地正文还在、游标却落后，服务按
   * `since` 重放的同一条 delta 会被二次累加（正文翻倍，直到下次快照重建）。
   * 同一 `(message_id, part_id, seq)` 只累加一次，与全局游标是否回退无关。
   */
  appliedDeltaSeqs?: Record<string, number>;
  lastSeq: number;
  server?: ServerInfo;
  sessions: Record<string, Session>;
  sessionOrder: string[];
  /**
   * Contract §32: the ordered pin block (`pinned_at DESC`), ids only — the row
   * objects live in `sessions`. It is *not* a subset of `sessionOrder`: the
   * service keeps pinned sessions out of the paged `items`, so this is what
   * makes a pinned session visible before its page was ever loaded.
   */
  pinnedIds: string[];
  /**
   * Contract §32: monotonic local pin intent counter.
   *
   * `setSessionPinned` bumps it on the optimistic step and again on the
   * authoritative acknowledgement. A list request records the value when it is
   * sent and compares it when the response lands: a mismatch means the user
   * changed a pin while the page was in flight, so that page is *stale for
   * pinning* and must not replace the local block (`applyPinPage`, R2/R3).
   */
  pinVersion: number;
  activeSessionId?: string;
  messages: Record<string, string[]>;
  messageById: Record<string, Message>;
  parts: Record<string, string[]>;
  partById: Record<string, Part>;
  permissions: PermissionEntry[];
  /**
   * 决策卡（`question` 工具，契约 §2 / §7）：待答的按**到达顺序**排队，已答的
   * 保留一行只读记录（`resolution`）。与 `permissions` 是两条独立的队列 ——
   * 权限问「能不能做」，决策卡问「你要哪个」，共用一个 reducer 只会把两套
   * 语义搅在一起。
   */
  questions: QuestionEntry[];
  /**
   * Contract §23: decisions the service served from the scope table, folded per
   * `(session, turn, tool)`. They are shown as quiet summary rows — never as a
   * toast and never one row per event (an auto-allowed turn can resolve dozens).
   */
  policyNotices: PolicyNotice[];
  /**
   * Approvals seen in the *current* turn, per session. Reset when a new user
   * message opens a turn, so the modal can say 「本回合第 N 个审批」.
   */
  turnPermissionCount: Record<string, number>;
  /**
   * The user message that opened the current turn, per session. It is the
   * stable turn key: policy summaries are bucketed by it, so prepending older
   * history (or a snapshot rebuild) never re-labels an existing summary.
   */
  turnKey: Record<string, string>;
  historyLoaded: Record<string, boolean>;
  /** Paging state per session: the console only renders what it has loaded. */
  history: Record<string, HistoryPage>;
  /**
   * Contract §28: prompts queued while the session's turn is running, per
   * session, ordered by FIFO position. Fed by events + `GET /queue` and never
   * rendered as messages until `prompt.dequeued` creates the real turn.
   */
  queues: Record<string, QueueItem[]>;
  sending: Record<string, boolean>;
  /**
   * T626 / §14.14: local-first delivery bookkeeping, keyed by the **visible**
   * message id (`local:<uuid>` until the ack renames it, then the server id).
   * A row absent here is plain server truth; a row present here carries the
   * five-state machine (`sending → sent → synced`, or `failed`).
   */
  outbound: Record<string, OutboundMessage>;
  /**
   * T626: local optimistic rows the server contradicted (text drift, session
   * drift, ack collision), keyed `<messageId>:<kind>`; `mismatchCount` totals
   * every detection.
   */
  mismatches: Record<string, OutboundMismatch>;
  mismatchCount: number;
  /**
   * 回合态（turn-level）运行标记，按会话。
   *
   * 2026-12-08：`sending` 是**请求态** —— `POST …/prompt` 一返回就 false，而
   * 真正的回合要等服务的 `turn.started`（agent 会话更久）。这段空窗里如果只看
   * `sending`，停止按钮会「闪没」。提交且**预期开启回合**时置 true，
   * `turn.started` / `turn.finished` / `error` / 请求失败 / 10 s 兜底清零。
   */
  pendingTurn: Record<string, boolean>;
  /** Set when a send was refused with `409 session_busy` (readable banner). */
  busyNotice: BusyNotice | null;
  /**
   * Set when the provider refused the attached image because the model has no
   * vision support: the chat shows *which* model and what to do, never the raw
   * `400 invalid_parameter_error` body.
   */
  imageNotice: ImageNotice | null;
  fileVersion: number;
  toasts: Toast[];
  /**
   * Bumped on every `pty.*` frame so the bottom-left activity strip refetches
   * `GET /api/activity`. PTYs are owned by the daemon, not by this tab: another
   * client (desktop, CLI, a second browser) can open or close a shell at any
   * time, so the count is never derived from local state.
   */
  ptyVersion: number;
  /**
   * Contract §34: `turn.checkpoint` frames per session, in arrival order (last
   * 20 kept). A checkpoint is *not* a turn boundary — the transcript only draws
   * a quiet `↳` line after the message it names. Nothing here issues a request.
   */
  checkpoints: Record<string, CheckpointEntry[]>;
  /**
   * Contract §34: a turn that paused at the auto-continue ceiling
   * (`turn.finished{reason:"checkpoint_exhausted"}`). The transcript offers a
   * 继续 action; cleared as soon as the next turn starts.
   */
  checkpointExhausted: Record<string, CheckpointPause | undefined>;
  /**
   * ADR-0007: event-sourced fields of one steer row that `messages.data` does
   * not repeat (confirmed step, queue position, drop reason), keyed by message
   * id so a `message.updated` cannot overwrite them.
   */
  steerMeta: Record<string, SteerMeta>;
  /**
   * ADR-0007 stage 3: a locally withdrawn steer. ADR-0007 defines **no** client
   * retract verb, so withdrawal is local-only; this marker stops a later
   * `message.updated` from resurrecting the chip in this tab.
   */
  steerRetracted: Record<string, true>;
  /** `turn.broken` / the break response, one line under the break message. */
  breakLines: Record<string, BreakLine>;
  /** `turn.finished.steers_evicted` per session (>0 closes the turn). */
  evicted: Record<string, number>;
  /** Coarse turn phase, only used to pick the `tools` pending suffix (§4.3). */
  turnPhase: Record<string, TurnPhase>;
  /**
   * §5.1: the open session's background shell jobs (`GET /api/shell/jobs`),
   * keyed by session so switching conversations cannot show the previous one's
   * jobs on the new page. Filled by `loadJobs`, never by a reducer event —
   * there is no shell-job frame on the stream, so this is a pull-only slice.
   */
  jobs: Record<string, ShellJobLike[]>;
  /** Sessions whose jobs request already finished (dedupes repeat triggers). */
  jobsLoaded: Record<string, boolean>;
  /**
   * `/consolelog` live follow (2026-12-08). Only maintained while the window is
   * open (`consoleLive`); closing it stops the subscription by ignoring every
   * console frame. `calls` is keyed by `call_id` so a duplicate/replayed frame
   * updates instead of inserting.
   */
  consoleLog?: ConsoleLogLiveState;
  consoleLive?: boolean;
}

/**
 * Frames whose `seq` is the *current maximum pointer*, not a durable position
 * (contract §4, mirrored from the SDK's `SEQ_SHARED_FRAMES`). Advancing the
 * cursor from one of these would silently drop every replayed event between the
 * old cursor and the pointer — e.g. a reconnect whose `server.hello` carries the
 * live max seq would swallow the replay it just asked for.
 */
const SEQ_POINTER_FRAMES: ReadonlySet<string> = new Set([
  'server.hello',
  'server.heartbeat',
  'ack',
  'error',
  'resync.required',
]);

let toastSeq = 0;
let policyNoticeSeq = 0;

/** Decided permission records kept for the toast/history view (pending ones are never dropped). */
const MAX_DECIDED_PERMISSIONS = 8;
/** Quiet inline policy approvals kept in the transcript view (one per turn+tool). */
const MAX_POLICY_NOTICES = 40;
/** How many recent approvals the expandable summary keeps. */
const POLICY_RECENT_LIMIT = 3;

/**
 * `file.changed` dedupe window (per path). The watcher emits create+modify for
 * the same write and the service's own db/log churn repeats paths; a tree walk
 * per event would hammer the service. Same path inside the window is folded.
 */
const FILE_CHANGE_WINDOW_MS = 300;
const lastFileChangeAt = new Map<string, number>();

function acceptFileChange(path: string): boolean {
  const now = Date.now();
  const last = lastFileChangeAt.get(path);
  if (last !== undefined && now - last < FILE_CHANGE_WINDOW_MS) return false;
  lastFileChangeAt.set(path, now);
  if (lastFileChangeAt.size > 4096) {
    for (const [key, at] of lastFileChangeAt) {
      if (now - at > FILE_CHANGE_WINDOW_MS * 10) lastFileChangeAt.delete(key);
    }
  }
  return true;
}

export function toast(kind: ToastKind, text: string, href?: string): Toast {
  toastSeq += 1;
  return href ? { id: toastSeq, kind, text, href } : { id: toastSeq, kind, text };
}

function withToast(state: DataState, kind: ToastKind, text: string): Partial<DataState> {
  // 同一条文案不重复堆叠；重复触发只刷新最近一条，避免「事件流缺口」这类提示刷屏。
  const existing = state.toasts.find((item) => item.text === text);
  if (existing && state.toasts[state.toasts.length - 1]?.id === existing.id) {
    return {};
  }
  return { toasts: [...state.toasts, toast(kind, text)].slice(-4) };
}

function upsertMessage(state: DataState, message: Message): Partial<DataState> {
  const order = state.messages[message.session] ?? [];
  return {
    messageById: {
      ...state.messageById,
      [message.id]: { ...state.messageById[message.id], ...message },
    },
    messages: order.includes(message.id)
      ? state.messages
      : { ...state.messages, [message.session]: [...order, message.id] },
  };
}

/**
 * `${messageId}:p0` is the **optimistic placeholder** the local-first row
 * (`store/outbound.ts#insertOutboundRow`, and `insertOptimisticUser` as its
 * ack fallback) appends so the prompt is on screen before its
 * `message.created` / `part.updated` frames land.
 *
 * It is *not* dirty data: while the real part has not arrived it is the only
 * content of that message, so it must stay. But the service always sends a real
 * text part for a user message (`nini_core/runtime.py`, `message.created` →
 * part stream), and the placeholder has no other way out: `upsertPart` used to
 * only append, so `parts[msg]` ended up `['msg:p0', 'part_real']` — the same
 * sentence twice in one bubble, and the copy button joined both with `\n\n`.
 * The placeholder therefore **yields** to the message's first real text part.
 *
 * The ack rename (`renameOutboundRow`) rewrites the placeholder id along with
 * the message id, so this shape holds for `local:<uuid>` and the server id
 * alike. Change it here and both sides follow.
 */
export function optimisticPartId(messageId: string): string {
  return `${messageId}:p0`;
}

/**
 * Does this message still hold the optimistic placeholder *next to* real text?
 * If so the placeholder is a duplicate, and the returned order leaves it out
 * (its `partById` entry is dropped by the caller). Idempotent: while the
 * placeholder is the only content of the message, nothing is removed.
 */
function withoutSupersededPlaceholder(
  partById: Record<string, Part>,
  order: string[],
  messageId: string,
): string[] | null {
  const placeholder = optimisticPartId(messageId);
  if (!order.includes(placeholder)) return null;
  const superseded = order.some((id) => {
    if (id === placeholder) return false;
    const other = partById[id];
    return other?.type === 'text' && other.text.length > 0;
  });
  return superseded ? order.filter((id) => id !== placeholder) : null;
}

/**
 * The web store is single-host (one tab, one account): identity only has to be
 * unique *inside this store*, so a constant partition is correct. `alias_ids`
 * resolution never leaves the message it was merged into.
 */
type PartRow = Part & { alias_ids?: string[] };

const asRow = (part: Part): Record<string, unknown> => part as unknown as Record<string, unknown>;

/** The identity of a part, or `null` when it has none (a bare tool name). */
function partIdentity(part: Part): string | null {
  return partIdentityKey(HOST0, asRow(part));
}

function aliasList(part: Part | undefined): string[] {
  const ids = (part as PartRow | undefined)?.alias_ids;
  return Array.isArray(ids) ? ids : [];
}

/** Incoming wins every field it carries; earlier alias history survives. */
function replaceRow(existing: Part, incoming: Part): Part {
  const row = { ...incoming } as PartRow;
  const aliases = new Set<string>([...aliasList(existing), ...aliasList(incoming)]);
  aliases.delete(row.id);
  if (aliases.size > 0) row.alias_ids = [...aliases];
  else delete row.alias_ids;
  return row;
}

/** Keep `row` as-is (it already carries the longer text); only fold aliases in. */
function keepRow(row: Part, other: Part): Part {
  const aliases = new Set<string>([...aliasList(row), ...aliasList(other)]);
  aliases.delete(row.id);
  const copy = { ...row } as PartRow;
  if (aliases.size > 0) copy.alias_ids = [...aliases];
  else delete copy.alias_ids;
  return copy;
}

/**
 * `existing` and `incoming` are the same logical part under two ids: the first
 * arrival keeps its id, the loser joins `alias_ids`, the longer text wins.
 */
function foldRow(existing: Part, incoming: Part, identityKey: string): Part {
  const merged = mergePartIdentity(
    asRow(existing),
    asRow(incoming),
    identityKey,
  ) as unknown as PartRow;
  // `identity_key` is a storage column, not part of the render model.
  delete (merged as { identity_key?: unknown }).identity_key;
  return merged;
}

function rowText(part: Part): string {
  const value = (part as { text?: unknown }).text;
  return typeof value === 'string' ? value : '';
}

/**
 * Pick which existing row a second id belongs to. One candidate is
 * unambiguous. A message can (in principle) hold two text blocks, so with
 * several candidates only a text overlap identifies the twin — otherwise the
 * rows stay separate instead of silently dropping a block.
 */
function pickTwin(candidates: Part[], incoming: Part): Part | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) {
    const only = candidates[0]!;
    // Two blocks that have not streamed a character yet are not provably the
    // same one; never collapse them.
    if (!rowText(incoming) && !rowText(only)) return null;
    return only;
  }
  const text = rowText(incoming);
  if (!text) return null;
  const related = candidates.filter((row) => {
    const other = rowText(row);
    return other.length > 0 && (other === text || other.startsWith(text) || text.startsWith(other));
  });
  if (related.length === 0) return null;
  const exact = related.find((row) => rowText(row) === text);
  if (exact) return exact;
  return related.reduce((a, b) => (rowText(a).length >= rowText(b).length ? a : b));
}

/** The row that already owns `incoming`'s identity (different id), if any. */
function identityTwin(
  partById: Record<string, Part>,
  order: readonly string[],
  incoming: Part,
): Part | null {
  const key = partIdentity(incoming);
  if (key === null) return null;
  const candidates: Part[] = [];
  for (const id of order) {
    if (id === incoming.id) continue;
    const row = partById[id];
    if (!row) continue;
    if (partIdentity(row) === key) candidates.push(row);
  }
  return pickTwin(candidates, incoming);
}

/** Resolve a part id to its row, following ids that were merged away. */
function resolvePartRow(
  state: DataState,
  messageId: string,
  partId: string,
): Part | undefined {
  const direct = state.partById[partId];
  if (direct) return direct;
  for (const id of state.parts[messageId] ?? []) {
    const row = state.partById[id];
    if (row && aliasList(row).includes(partId)) return row;
  }
  return undefined;
}

/**
 * Where a `part.delta` should land: the row this id names (directly or through
 * an alias), else the single text / reasoning row already in the message whose
 * identity a re-minted id belongs to. More than one candidate means the frame
 * cannot say *which* block it belongs to (the wire drops the adapter's
 * `ordinal`), so it must not be guessed into an existing block.
 */
function deltaTarget(state: DataState, messageId: string, partId: string): Part | undefined {
  const owner = resolvePartRow(state, messageId, partId);
  if (owner) return owner;
  const placeholder = optimisticPartId(messageId);
  const candidates: Part[] = [];
  for (const id of state.parts[messageId] ?? []) {
    if (id === placeholder) continue;
    const row = state.partById[id];
    if (row && (row.type === 'text' || row.type === 'reasoning')) candidates.push(row);
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

function upsertPart(state: DataState, part: Part): Partial<DataState> {
  const messageId = part.message_id;
  const order = state.parts[messageId] ?? [];
  const partById: Record<string, Part> = { ...state.partById };

  // 1) A delta / snapshot that still addresses an id merged away earlier lands
  //    on the keeper row. The delta path resolves aliases too, but `part.updated`
  //    (a full snapshot repeating the old id) must not resurrect a second row.
  const owner = resolvePartRow(state, messageId, part.id);
  if (owner && owner.id !== part.id) {
    const key = partIdentity(owner) ?? partIdentity(part);
    partById[owner.id] = key ? foldRow(owner, part, key) : replaceRow(owner, part);
    return { partById };
  }

  const known = order.includes(part.id);
  if (known && partById[part.id]) {
    // Same id: the incoming update is authoritative for what it carries (a
    // `part.updated` full snapshot), but alias history from earlier merges must
    // survive, or one streamed frame would erase the two-ids-one-row record.
    partById[part.id] = replaceRow(partById[part.id]!, part);
    return { partById };
  }

  // A tool / file / reasoning part says nothing about the prompt's text: never
  // touch the placeholder from here (that is how a message carrying an
  // attachment keeps its own sentence).
  if (part.type !== 'text') {
    const twin = identityTwin(partById, order, part);
    if (twin) {
      partById[twin.id] = foldRow(twin, part, partIdentity(part)!);
      return { partById };
    }
    return {
      partById: { ...partById, [part.id]: part },
      parts: known ? state.parts : { ...state.parts, [messageId]: [...order, part.id] },
    };
  }

  // The incoming snapshot is itself evidence that the placeholder is redundant,
  // so it joins `partById` / the order before the checks below.
  partById[part.id] = part;
  let nextOrder = known ? order : [...order, part.id];

  // 1) the optimistic placeholder yields to the message's real text
  //    (`optimisticPartId`); a snapshot part always carries an id of its own, so
  //    this can only ever remove the `:p0` row, never a real part.
  const superseded = withoutSupersededPlaceholder(partById, nextOrder, messageId);
  if (superseded) {
    nextOrder = superseded;
    delete partById[optimisticPartId(messageId)];
  }

  if (known) {
    return superseded
      ? { partById, parts: { ...state.parts, [messageId]: nextOrder } }
      : { partById };
  }

  // 2) Same identity under a second id (the live random id vs the snapshot's
  //    `<mid>:<type>:<n>`): fold into the first arrival instead of appending a
  //    second bubble. The loser id stays addressable through `alias_ids`.
  const twin = identityTwin(partById, nextOrder, part);
  if (twin) {
    partById[twin.id] = foldRow(twin, part, partIdentity(part)!);
    delete partById[part.id];
    return { partById, parts: { ...state.parts, [messageId]: nextOrder.filter((id) => id !== part.id) } };
  }

  return { partById, parts: { ...state.parts, [messageId]: nextOrder } };
}

/**
 * §4 `approved`: a human `allow` marks the tool part it authorised so an allow
 * leaves a trace just like a `denied` tool state does.
 *
 * The wire permission request only carries `message_id` + tool **name** (no
 * tool-call id), so we anchor to the latest pending/running tool part in that
 * message with the same name (`*` / empty matches any call — a granted scope). In-memory only: the service exposes only
 * `POST /api/permissions/{id}` with no history read route, so the mark is gone
 * after reload (accepted degradation, `lib/approval.ts`). Policy grants
 * (`by="policy"`) never reach here — nobody was asked.
 */
function withApproval(
  state: DataState,
  request: PermissionRequest,
  scope: PermissionScope,
): Partial<DataState> | null {
  const messageId = request.message_id;
  if (!messageId) return null;
  let targetId = '';
  for (const partId of state.parts[messageId] ?? []) {
    const part = state.partById[partId];
    if (part?.type !== 'tool') continue;
    // `*` (or an absent tool) is a whole-message / session scope: match any call.
    if (request.tool && request.tool !== '*' && part.tool !== request.tool) continue;
    if (part.state.status !== 'pending' && part.state.status !== 'running') continue;
    targetId = partId; // the last matching pending/running call is the one asking
  }
  if (!targetId) return null;
  const part = state.partById[targetId];
  if (!part || part.type !== 'tool') return null;
  return {
    partById: {
      ...state.partById,
      [targetId]: { ...part, state: { ...part.state, approved: scope } },
    },
  };
}

/**
 * Record the coarse turn phase. Only `tools` matters for the pending chip
 * (`§4.3`: the read suffix is promised in the tools phase only; since 2026-12-07 it
 * no longer names a step number),
 * but the full ladder keeps the debug surface honest.
 */
function withPhase(
  state: DataState,
  sessionId: string | undefined,
  phase: TurnPhase,
  patch: Partial<DataState>,
): Partial<DataState> {
  if (!sessionId) return patch;
  return { ...patch, turnPhase: { ...(state.turnPhase ?? {}), [sessionId]: phase } };
}

/**
 * Move one steer row to a service-reported state and fold the event-only fields
 * into `steerMeta` (§4.3). `consumed` / `queued` / `discarded` are terminal, so
 * a late duplicate simply rewrites the same values.
 */
function withSteerState(
  state: DataState,
  messageId: string,
  steerState: SteerState,
  extra: SteerMeta = {},
): Partial<DataState> {
  const message = state.messageById[messageId];
  const meta: SteerMeta = { ...state.steerMeta?.[messageId], ...extra };
  const patch: Partial<DataState> = {
    steerMeta: { ...(state.steerMeta ?? {}), [messageId]: meta },
  };
  if (message) {
    patch.messageById = {
      ...state.messageById,
      [messageId]: { ...message, data: { ...(message.data ?? {}), steer_state: steerState } },
    };
  }
  return patch;
}

function patchSession(
  state: DataState,
  sessionId: string,
  patch: Partial<Session>,
): Partial<DataState> {
  const session = state.sessions[sessionId];
  if (!session) return {};
  return { sessions: { ...state.sessions, [sessionId]: { ...session, ...patch } } };
}

/**
 * T1381: keep the session row in step with the **turn**, not just the first
 * `turn.started` frame. A live delta / streaming message / running tool part is
 * proof the turn is still going even when `session.status` dropped to idle
 * (missed frame, reconnect gap, opencode's quiet per-step completion).
 *
 * Idle remains the server's call: only `turn.finished` / `session.updated{idle}`
 * / `error` clear it, so a tool round ending (`tool.result`) never flips the
 * header, stop button and list dot off mid-turn.
 */
function withRunning(
  state: DataState,
  sessionId: string | undefined,
  patch: Partial<DataState>,
): Partial<DataState> {
  if (!sessionId) return patch;
  const session = state.sessions[sessionId];
  if (!session || session.status === 'running') return patch;
  return { ...patch, ...patchSession(state, sessionId, { status: 'running' }) };
}

/** Envelope `ts` in epoch ms; `Date.now()` for a frame with no usable stamp. */
function eventAt(event: NiniEvent): number {
  const parsed = typeof event.ts === 'string' ? Date.parse(event.ts) : Number.NaN;
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

/**
 * Drop a session's paused-at-the-ceiling record. Returns `null` when there is
 * nothing to drop, so callers can skip a pointless state write.
 */
function withoutExhausted(state: DataState, sessionId: string): Partial<DataState> | null {
  if (!state.checkpointExhausted?.[sessionId]) return null;
  const next = { ...state.checkpointExhausted };
  delete next[sessionId];
  return { checkpointExhausted: next };
}

/**
 * Write one session's queue back into `state.queues` (tolerates a legacy state).
 * The array order is authoritative here; positions are renumbered in order.
 */
function withQueue(state: DataState, sessionId: string, items: QueueItem[]): Partial<DataState> {
  return {
    queues: {
      ...(state.queues ?? {}),
      [sessionId]: items.map((item, index) => ({ ...item, position: index + 1 })),
    },
  };
}

function findMessage(state: DataState, messageId: string): Message | undefined {
  return state.messageById[messageId];
}

/** The user message that opened the turn this policy approval belongs to. */
function policyTurnKey(state: DataState, session: string): string {
  const known = state.turnKey[session];
  if (known) return known;
  // A store hydrated from history may not have seen the user message event.
  const order = state.messages[session] ?? [];
  for (let index = order.length - 1; index >= 0; index -= 1) {
    const message = state.messageById[order[index] ?? ''];
    if (message?.role === 'user') return message.id;
  }
  return '';
}

/**
 * Fold one policy approval into the `(session, turn, tool)` bucket.
 *
 * A granted scope can answer every tool call of a turn; appending a row per
 * event fills the screen (a real report had 12 identical lines). Same bucket ⇒
 * bump the counter and keep the last few timestamps for the expandable detail.
 */
export function foldPolicyNotice(notices: PolicyNotice[], incoming: PolicyNotice): PolicyNotice[] {
  const index = notices.findIndex(
    (item) =>
      item.session === incoming.session &&
      item.turn === incoming.turn &&
      (item.tool ?? '') === (incoming.tool ?? ''),
  );
  if (index < 0) {
    return [...notices, { ...incoming, id: (policyNoticeSeq += 1) }].slice(-MAX_POLICY_NOTICES);
  }
  const existing = notices[index]!;
  const folded: PolicyNotice = {
    ...existing,
    scope: incoming.scope,
    count: existing.count + 1,
    ts: incoming.ts,
    recent: [...existing.recent, { ts: incoming.ts, scope: incoming.scope }].slice(
      -POLICY_RECENT_LIMIT,
    ),
  };
  return notices.map((item) => (item.id === existing.id ? folded : item));
}

/**
 * Merge a REST history snapshot with whatever events already arrived.
 * Existing (event-derived) entries win; history only fills the gaps.
 */
export function mergeHistory(
  state: DataState,
  sessionId: string,
  messages: Message[],
  parts: Part[],
): Partial<DataState> {
  const existingOrder = state.messages[sessionId] ?? [];
  const order = [...existingOrder];
  const orderSeen = new Set(order);
  const messageById = { ...state.messageById };
  for (const message of messages) {
    if (!messageById[message.id]) messageById[message.id] = message;
    if (!orderSeen.has(message.id)) {
      orderSeen.add(message.id);
      order.push(message.id);
    }
  }

  const partById = { ...state.partById };
  const partOrders: Record<string, string[]> = {};
  // A snapshot that carries a message's own text supersedes the optimistic
  // placeholder (`optimisticPartId`, see `upsertPart`): keeping both is the
  // one-bubble-two-sentences bug, and history is authoritative here. The
  // placeholder survives when the snapshot brings no text for that message —
  // then it is still the only content there is.
  const snapshotText = new Map<string, Set<string>>();
  for (const part of parts) {
    if (part.type !== 'text' || part.text.length === 0) continue;
    const ids = snapshotText.get(part.message_id) ?? new Set<string>();
    ids.add(part.id);
    snapshotText.set(part.message_id, ids);
  }
  for (const [messageId, ids] of snapshotText) {
    const placeholder = optimisticPartId(messageId);
    const local = state.parts[messageId] ?? [];
    if (!local.includes(placeholder)) continue;
    if (![...ids].some((id) => id !== placeholder)) continue;
    partOrders[messageId] = local.filter((id) => id !== placeholder);
    delete partById[placeholder];
  }
  // A snapshot of a long session can carry thousands of parts; `includes` per
  // part made this quadratic on every rebuild.
  const partSeen = new Map<string, Set<string>>();
  const seenFor = (messageId: string): Set<string> => {
    let seen = partSeen.get(messageId);
    if (!seen) {
      seen = new Set(partOrders[messageId] ?? state.parts[messageId] ?? []);
      partSeen.set(messageId, seen);
    }
    return seen;
  };
  for (const part of parts) {
    const known = partById[part.id];
    const seen = seenFor(part.message_id);
    let target = part.id;
    if (known) {
      // Events append deltas; a history snapshot should not overwrite a longer
      // streaming text with the shorter persisted copy.
      partById[part.id] =
        known.type === 'text' && part.type === 'text' && part.text.length > known.text.length
          ? replaceRow(known, part)
          : keepRow(known, part);
    } else {
      // The same logical part under a second id (live random id vs the
      // snapshot's `<message>:<type>:<n>`): fold into the row already on screen
      // instead of appending a duplicate. The snapshot id becomes an alias so a
      // later frame still addresses the keeper.
      const twin = identityTwin(partById, [...seen], part);
      if (twin) {
        partById[twin.id] = foldRow(twin, part, partIdentity(part)!);
        target = twin.id;
      } else {
        partById[part.id] = part;
      }
    }
    if (!seen.has(target)) {
      seen.add(target);
      const list = partOrders[part.message_id] ?? state.parts[part.message_id] ?? [];
      partOrders[part.message_id] = [...list, target];
    }
  }

  return {
    messageById,
    messages: { ...state.messages, [sessionId]: order },
    partById,
    parts: { ...state.parts, ...partOrders },
  };
}

/**
 * Drop every local trace of one session.
 *
 * Used both by `session.deleted` and by an explicit `DELETE` (200 or 404): a
 * deleted session must not leave cached messages, parts, history paging state,
 * approvals, policy rows, notices, or a queued prompt behind — otherwise a
 * later id reuse (or a stale render) would resurrect ghost data.
 *
 * The active selection is cleared only when it pointed at this session; the
 * caller decides what to open next (the store picks the following row).
 */
export function forgetSession(state: DataState, id: string): Partial<DataState> {
  const sessions = { ...state.sessions };
  delete sessions[id];
  const queues = { ...state.queues };
  delete queues[id];

  const removedMessages = new Set(state.messages[id] ?? []);
  const messageById = { ...state.messageById };
  for (const [messageId, message] of Object.entries(state.messageById)) {
    if (message.session === id) {
      removedMessages.add(messageId);
      delete messageById[messageId];
    }
  }
  const messages = { ...state.messages };
  delete messages[id];

  const partById = { ...state.partById };
  for (const [partId, part] of Object.entries(state.partById)) {
    if (removedMessages.has(part.message_id)) delete partById[partId];
  }
  const parts = { ...state.parts };
  for (const messageId of removedMessages) {
    if (parts[messageId]) delete parts[messageId];
  }

  const history = { ...state.history };
  delete history[id];
  const historyLoaded = { ...state.historyLoaded };
  delete historyLoaded[id];
  const sending = { ...state.sending };
  delete sending[id];
  const pendingTurn = { ...(state.pendingTurn ?? {}) };
  delete pendingTurn[id];
  const turnPermissionCount = { ...state.turnPermissionCount };
  delete turnPermissionCount[id];
  const turnKey = { ...state.turnKey };
  delete turnKey[id];
  const checkpoints = { ...(state.checkpoints ?? {}) };
  delete checkpoints[id];
  const checkpointExhausted = { ...(state.checkpointExhausted ?? {}) };
  delete checkpointExhausted[id];
  // ADR-0007: drop this session's delivery bookkeeping too, or a reused id could
  // resurrect a chip/break line from the previous conversation.
  const steerMeta = { ...(state.steerMeta ?? {}) };
  const steerRetracted = { ...(state.steerRetracted ?? {}) };
  const breakLines = { ...(state.breakLines ?? {}) };
  for (const messageId of removedMessages) {
    delete steerMeta[messageId];
    delete steerRetracted[messageId];
    delete breakLines[messageId];
  }
  const evicted = { ...(state.evicted ?? {}) };
  delete evicted[id];
  const turnPhase = { ...(state.turnPhase ?? {}) };
  delete turnPhase[id];
  // T626: this session's local-first rows and reconciliation records go with it.
  const outbound = { ...(state.outbound ?? {}) };
  for (const [messageId, entry] of Object.entries(outbound)) {
    if (entry.session === id || removedMessages.has(messageId)) delete outbound[messageId];
  }
  const mismatches = { ...(state.mismatches ?? {}) };
  for (const [key, mismatch] of Object.entries(mismatches)) {
    if (mismatch.session === id || removedMessages.has(mismatch.messageId)) delete mismatches[key];
  }
  // T1117: the per-part delta watermarks belong to the messages that were just
  // removed; a reused id must not inherit a stale seq floor.
  const appliedDeltaSeqs = { ...(state.appliedDeltaSeqs ?? {}) };
  for (const key of Object.keys(appliedDeltaSeqs)) {
    const separator = key.indexOf('\u0000');
    const messageId = separator === -1 ? key : key.slice(0, separator);
    if (removedMessages.has(messageId)) delete appliedDeltaSeqs[key];
  }

  // Deleting the open session opens the row that followed it, then the one
  // before it, then whatever is left — never a dangling `undefined` while the
  // list still has sessions.
  const sessionOrder = state.sessionOrder.filter((item) => item !== id);
  let activeSessionId = state.activeSessionId;
  if (activeSessionId === id) {
    const position = state.sessionOrder.indexOf(id);
    const after = state.sessionOrder[position + 1];
    const beforeId = state.sessionOrder[position - 1];
    activeSessionId =
      (after && after !== id ? after : undefined) ??
      (beforeId && beforeId !== id ? beforeId : undefined) ??
      sessionOrder[0];
  }

  return {
    sessions,
    sessionOrder,
    pinnedIds: (state.pinnedIds ?? []).filter((item) => item !== id),
    activeSessionId,
    queues,
    messages,
    messageById,
    parts,
    partById,
    history,
    historyLoaded,
    sending,
    pendingTurn,
    turnPermissionCount,
    turnKey,
    checkpoints,
    checkpointExhausted,
    steerMeta,
    steerRetracted,
    breakLines,
    evicted,
    turnPhase,
    outbound,
    mismatches,
    appliedDeltaSeqs,
    permissions: state.permissions.filter((entry) => entry.request.session !== id),
    questions: (state.questions ?? []).filter((entry) => entry.request.session !== id),
    policyNotices: (state.policyNotices ?? []).filter((notice) => notice.session !== id),
    busyNotice: state.busyNotice?.sessionId === id ? null : state.busyNotice,
    imageNotice: state.imageNotice?.sessionId === id ? null : state.imageNotice,
  };
}

/** Append a text delta to the running `/consolelog` card (window open only). */
function withConsoleDelta(
  state: DataState,
  patch: Partial<DataState>,
  session: string | undefined,
  delta: string,
): Partial<DataState> {
  if (!state.consoleLive) return patch;
  return {
    ...patch,
    consoleLog: applyDelta(state.consoleLog ?? EMPTY_CONSOLE_LOG, session, delta),
  };
}

/**
 * T767 — does a freshly arrived `session.created` / `session.updated` row
 * belong in the **list** under the scope the user is looking at?
 *
 * This is deliberately the T758 rule (`sessionInScope`), not a second copy: an
 * event and a list page must never disagree about what 「这个视图里的行」 means.
 * `scope === undefined` is the unfiltered / single-agent path and admits every
 * row — exactly the pre-T767 behaviour.
 */
function sessionAdmittedBy(scope: SessionListScope | undefined, row: Session): boolean {
  if (!scope || isAllSessionsScope(scope)) return true;
  return sessionInScope(row, scope);
}

/**
 * T1371 — a `session.updated` frame that omits the scope fields must not erase
 * the facts we already know about the row.
 *
 * The core store has no `agent` column and an adapter's row never carries the
 * router's binding, so a frame whose `agent` was left off `data.session` (the
 * router now stamps it, older daemons do not) used to overwrite the known row
 * with `agent: undefined`. The next scope fold (`sessionInScope`) then read a
 * perfectly valid row as foreign: a pinned row was filtered out of `pinnedIds`,
 * a page pruned it from `sessionOrder` / `sessions`, and the sidebar's running
 * dot vanished. A missing field is "not stated", never "cleared" — only an
 * explicit new value replaces what the store holds.
 */
function preserveKnownSessionFields(next: Session, previous: Session | undefined): Session {
  if (!previous) return next;
  const merged = { ...next };
  if (merged.agent === undefined && previous.agent !== undefined) merged.agent = previous.agent;
  if (merged.project_id === undefined && previous.project_id !== undefined) {
    merged.project_id = previous.project_id;
  }
  if (merged.engine === undefined && previous.engine !== undefined) {
    merged.engine = previous.engine;
  }
  return merged;
}

export function applyEvent(
  state: DataState,
  event: NiniEvent,
  scope?: SessionListScope,
): Partial<DataState> | null {
  const data = rec(event.data);
  const sessionId = event.session ?? undefined;

  switch (event.type) {
    case 'server.hello': {
      // Merge into what `/api/info` already told us: a hello that predates the
      // model fields must not erase them (and a newer hello may update them).
      const server: ServerInfo = {
        ...(state.server ?? {}),
        server_id: str(data.server_id, 'unknown'),
        version: str(data.version, '0.0.0'),
        protocol: num(data.protocol, 1),
      };
      if (typeof data.name === 'string') server.name = data.name;
      if (typeof data.workspace === 'string') server.workspace = data.workspace;
      if (Array.isArray(data.capabilities)) {
        server.capabilities = data.capabilities.filter(
          (item): item is string => typeof item === 'string',
        );
      }
      if ('model' in data) server.model = typeof data.model === 'string' ? data.model : null;
      if ('model_source' in data) {
        server.model_source = typeof data.model_source === 'string' ? data.model_source : 'echo';
      }
      if ('provider_id' in data) {
        server.provider_id = typeof data.provider_id === 'string' ? data.provider_id : null;
      }
      const patch: Partial<DataState> = { server };
      if (server.protocol > 1) {
        Object.assign(
          patch,
          withToast(state, 'error', `service 协议 v${server.protocol} 高于客户端 v1，请升级控制台`),
        );
      }
      return patch;
    }

    case 'server.heartbeat':
      return null;

    case 'session.created':
    case 'session.updated': {
      const parsed = parseSession(data.session, sessionId ?? '');
      if (!parsed) return null;
      // T1371: the envelope's `agent` names the event's owner even when an
      // older router left it off `data.session` (`agent` is the router's
      // binding, not an agent-side field). Recover it so the agent-filtered
      // scope admits the row; a row carrying its own agent already wins.
      const eventAgent =
        typeof event.agent === 'string' && event.agent ? event.agent : undefined;
      const identified =
        parsed.agent || !eventAgent ? parsed : { ...parsed, agent: eventAgent };
      // `session.updated` may not carry `compaction`; keep the known one.
      // Likewise a frame that omits `agent` / `project_id` / `engine` keeps the
      // row's known values (`preserveKnownSessionFields`): losing `agent` made
      // a known row look foreign to the current scope.
      const session = preserveKnownSessionFields(
        preserveCompaction(identified, state.sessions[parsed.id]),
        state.sessions[parsed.id],
      );
      // T767 — an event must not decide "this row is mine to draw" by itself.
      // On a multi-agent daemon another agent's `session.created` used to land
      // straight in `sessions` + `sessionOrder`, so a foreign row showed up in
      // a filtered list until the next 首页 ran T758's prune. The row is
      // admitted to the **lit lists** only when it belongs to the scope in
      // force at fold time (`sessionInScope`, the page rule).
      const admitted = sessionAdmittedBy(scope, session);
      // The row itself is always upserted. Two exceptions must survive:
      //
      //   (a) the **open conversation** — an `activeSessionId` row that the
      //       current filter excludes still has to keep its header / status
      //       updates while the user reads it. Dropping it from `sessions`
      //       would blank the chat; it only must not join `sessionOrder`
      //       (nor the pin block — both are lists the sidebar draws).
      //   (b) an **optimistic create** — `newSession` inserts the server row
      //       before every field settles, and a daemon may still deliver an
      //       update without `project_id` / `agent`. Such a known local row is
      //       never removed here; only a list page (`pruneListToScope`) owns
      //       removal, so an event can never drop the session the user just
      //       created.
      const sessions = { ...state.sessions, [session.id]: session };
      // Contract §32: a pinned session stays in the pin block and out of the
      // timeline; unpinning must put it back where `updated_at` earns it.
      let order = state.sessionOrder;
      if (admitted && !session.pinned_at && !order.includes(session.id)) {
        order = insertByUpdatedAt(order, sessions, session.id);
      }
      let pinnedIds = pinListAfterUpdate(state.pinnedIds, sessions);
      if (scope && !isAllSessionsScope(scope)) {
        // The pin block is a second list on the same page: an out-of-scope row
        // that is pinned (e.g. the retained open conversation) must not be
        // drawn through it either. Rows already gone resolve to `!row` and
        // keep their membership, same as `pinListAfterUpdate`.
        pinnedIds = pinnedIds.filter((id) => {
          const row = sessions[id];
          return !row || sessionInScope(row, scope);
        });
      }
      return { sessions, sessionOrder: order, pinnedIds };
    }

    case 'session.deleted': {
      const id = str(data.session_id, sessionId ?? '');
      if (!id) return null;
      return forgetSession(state, id);
    }

    case 'session.subagents': {
      // Contract §33: the parent's aggregate arrives on the parent stream, so
      // the collapsed row (`↳ N 个子代理`) updates without a refetch and
      // without ever loading a child transcript. The payload is the same shape
      // REST ships as `subagent_summary`, minus the `session_id` wrapper.
      const parentId = str(data.session_id, sessionId ?? '');
      if (!parentId) return null;
      const parent = state.sessions[parentId];
      // A child whose parent page was never loaded stays out of the store; the
      // `/children` route still has it once the row shows up.
      if (!parent) return null;
      const { session_id: _ignored, ...summary } = data;
      // `total: 0` is "no subagents" — the badge must disappear, never read
      // 「↳ 0」 (contract §33.1).
      const total = num(summary.total);
      return patchSession(state, parentId, {
        subagent_summary: total > 0 ? summary : null,
      });
    }

    case 'context.compacted': {
      // `/compact` (API §24.5): the session row now carries `compaction`, and
      // the transcript divider anchors on its `floor`. The event also says how
      // many messages *this* call folded — keep it (the session row never has
      // it) so the divider can state the real number instead of `count`
      // (compaction runs). An unknown session is ignored, like every event.
      const id = str(data.session, sessionId ?? '');
      const compaction = parseCompaction({
        count: data.count,
        at: data.at,
        floor: data.floor,
        summary_chars: data.summary_chars,
        dropped_messages: data.dropped_messages,
      });
      if (!id || !compaction) return null;
      if (!state.sessions[id]) return null;
      return patchSession(state, id, { compaction });
    }

    case 'console.call.started': {
      if (!state.consoleLive) return null;
      return {
        consoleLog: applyStarted(state.consoleLog ?? EMPTY_CONSOLE_LOG, data),
      };
    }

    case 'console.call.finished': {
      if (!state.consoleLive) return null;
      return {
        consoleLog: applyFinished(state.consoleLog ?? EMPTY_CONSOLE_LOG, data),
      };
    }

    case 'turn.started': {
      if (!sessionId) return null;
      // §34: a new turn owns the transcript again — a stale 「继续」 banner from
      // the previous turn must never linger next to a running turn.
      return {
        ...patchSession(state, sessionId, { status: 'running' }),
        ...(withoutExhausted(state, sessionId) ?? {}),
        turnPhase: { ...(state.turnPhase ?? {}), [sessionId]: 'thinking' },
        // A new turn resets the previous turn's eviction line.
        evicted: { ...(state.evicted ?? {}), [sessionId]: 0 },
        // 2026-12-08：回合正式宣布开始了 —— `pendingTurn` 的交接点。此刻
        // `status` 已经切到 `running`，两来源重叠一帧，按钮不会闪。
        pendingTurn: { ...(state.pendingTurn ?? {}), [sessionId]: false },
      };
    }

    case 'turn.checkpoint': {
      // §34: the engine hit the step ceiling and continued the *same* turn.
      // Record where it happened (transcript trace only, never a request).
      if (!sessionId) return null;
      const messageId = str(data.message_id);
      if (!messageId) return null;
      const recorded = state.checkpoints?.[sessionId] ?? [];
      // A service that omits `attempt` still gets a monotonic counter.
      const previousAttempt = recorded.at(-1)?.attempt ?? 0;
      const entry: CheckpointEntry = {
        turnId: str(data.turn_id) || state.turnKey?.[sessionId] || undefined,
        attempt: num(data.attempt) || previousAttempt + 1,
        step: num(data.step),
        messageId,
        at: eventAt(event),
        auto: data.auto !== false,
        maxAutoContinues: num(data.max_auto_continues) || undefined,
        tokensUsed: typeof data.tokens_used === 'number' ? data.tokens_used : undefined,
        elapsedMs: typeof data.elapsed_ms === 'number' ? data.elapsed_ms : undefined,
      };
      return {
        checkpoints: {
          ...(state.checkpoints ?? {}),
          [sessionId]: appendCheckpoint(recorded, entry),
        },
      };
    }

    case 'turn.finished': {
      if (!sessionId) return null;
      const patch: Partial<DataState> = {
        ...patchSession(state, sessionId, { status: 'idle' }),
        sending: { ...state.sending, [sessionId]: false },
        // 2026-12-08：回合结束了，`pendingTurn` 已经没有下一来源可交接。
        pendingTurn: { ...(state.pendingTurn ?? {}), [sessionId]: false },
      };
      if (str(data.reason) === 'checkpoint_exhausted') {
        // The engine stopped at the ceiling: the turn is over, but the user can
        // ask for another run with the same context (the 继续 action below).
        const reported = typeof data.checkpoints === 'number' ? data.checkpoints : undefined;
        const reportedAttempt = typeof data.attempt === 'number' ? data.attempt : undefined;
        const recorded = state.checkpoints?.[sessionId]?.length ?? 0;
        // An explicitly reported `0` is authoritative: a token/time budget can
        // stop the turn before any auto-continue, and the local trace must not
        // inflate it into "已自动继续 N 次" (the reported defect). Only a frame
        // that omits the count falls back to what we recorded.
        const reportedCount = reported ?? reportedAttempt;
        const steps = num(data.steps) || num(data.iterations);
        const budgetHit =
          data.budget_hit === 'tokens' || data.budget_hit === 'seconds' ? data.budget_hit : null;
        patch.checkpointExhausted = {
          ...(state.checkpointExhausted ?? {}),
          [sessionId]: {
            exhausted: true,
            turnId: str(data.turn_id) || state.turnKey?.[sessionId] || undefined,
            checkpoints: reportedCount !== undefined ? Math.max(0, reportedCount) : recorded,
            steps: Math.max(0, steps),
            // `0.3.1` budgets: absent on an older service, which must degrade
            // to the 「达到上限」 sentence instead of claiming a budget.
            budgetHit,
            tokensUsed: Math.max(0, num(data.tokens_used)),
            budget:
              typeof data.budget === 'number' && Number.isFinite(data.budget) ? data.budget : null,
            at: eventAt(event),
          },
        };
      }
      patch.turnPhase = { ...(state.turnPhase ?? {}), [sessionId]: 'idle' };
      // §7.6: steers pushed out of the window are counted, never silently lost.
      patch.evicted = {
        ...(state.evicted ?? {}),
        [sessionId]: Math.max(0, num(data.steers_evicted)),
      };
      return patch;
    }

    /* ------------------------------------------------- mid-turn delivery */
    case 'turn.steered': {
      // §4.3: `consumed` is the terminal, service-confirmed state. The event
      // carries the *confirmed* step, which `messages.data.step` does not.
      const messageId = str(data.message_id);
      if (!messageId) return null;
      const confirmed = num(data.step, NaN);
      return withSteerState(state, messageId, 'consumed', {
        ...(Number.isFinite(confirmed) ? { step: confirmed } : {}),
      });
    }

    case 'turn.steer_dropped': {
      // §4.3: `outcome` is `queued` (delivered next turn) or `discarded`
      // (withdrawn / deleted). Never both, never a reversal afterwards.
      const messageId = str(data.message_id);
      if (!messageId) return null;
      const outcome = str(data.outcome, 'queued') === 'discarded' ? 'discarded' : 'queued';
      const position = num(data.position, NaN);
      const reason = str(data.reason);
      return withSteerState(state, messageId, outcome, {
        ...(Number.isFinite(position) ? { position } : {}),
        ...(reason ? { reason } : {}),
      });
    }

    case 'turn.broken': {
      // The single break receipt (both exits). Rendered under its message.
      const messageId = str(data.message_id);
      if (!messageId) return null;
      const position = num(data.position, NaN);
      return {
        breakLines: {
          ...(state.breakLines ?? {}),
          [messageId]: {
            queuedNext: data.queued_next === true,
            ...(Number.isFinite(position) ? { position } : {}),
            keptPartial: data.kept_partial !== false,
          },
        },
      };
    }

    case 'turn.break_failed': {
      // The turn refused to retire. The message is still persisted; the line
      // must tell the user to restart rather than promise a late send (§6.5.5).
      const messageId = str(data.message_id);
      if (!messageId) return null;
      return {
        breakLines: {
          ...(state.breakLines ?? {}),
          [messageId]: { queuedNext: false, keptPartial: true },
        },
      };
    }

    case 'message.created':
    case 'message.updated': {
      const message = parseMessage(data.message, sessionId ?? '');
      if (!message) return null;
      // ADR-0007 stage 3: withdrawal is local (no server verb), so a later
      // `message.updated` must never resurrect a chip this tab already dropped.
      if (state.steerRetracted?.[message.id]) return null;
      const patch = upsertMessage(state, message);
      // T1381: an assistant message in `streaming` state is a live turn; keep
      // the session row running even when `turn.started` was missed (the same
      // proof the header's own streaming fallback reads).
      const live =
        message.status === 'streaming' ? withRunning(state, message.session, patch) : patch;
      // A new user message opens a turn: the approval counter starts at 1 and
      // policy approvals are bucketed under this message id from now on. A
      // steer row is *not* a turn opener (§4.3), so it must not steal the key.
      if (message.role === 'user' && !message.data?.steer_of) {
        return {
          ...live,
          turnPermissionCount: { ...state.turnPermissionCount, [message.session]: 0 },
          turnKey: { ...state.turnKey, [message.session]: message.id },
        };
      }
      return live;
    }

    case 'message.completed': {
      const messageId = str(data.message_id);
      const message = findMessage(state, messageId);
      if (!message) return null;
      const usage = rec(data.usage);
      const usageValue = {
        input_tokens: num(usage.input_tokens),
        output_tokens: num(usage.output_tokens),
        reasoning_tokens: num(usage.reasoning_tokens),
        cached_tokens: num(usage.cached_tokens),
      };
      // A failed turn arrives here too, and its *only* trace is the error code:
      // the message has no parts, so dropping it leaves an empty bubble and the
      // turn looks like it lost its history (user report: 「历史消息丢失」).
      // Merge `data.error` exactly like the snapshot does, so a live failure and
      // a reloaded one render the same ⚠ row.
      const failure = typeof data.error === 'string' && data.error ? data.error : '';
      const detail = typeof data.detail === 'string' ? data.detail : '';
      const providerId = typeof data.provider_id === 'string' ? data.provider_id : '';
      const model = typeof data.model === 'string' ? data.model : '';
      // Contract §29: an engine-generated notice (empty response / tool-only
      // turn / budget exhausted) arrives on the step's completion frame. Keep it
      // on the message like the snapshot does (whitelisted closed set), or the
      // row reads blank until the page is reloaded.
      const noticeRaw = str(data.notice) as TurnNotice;
      const notice: TurnNotice | '' =
        noticeRaw === 'empty' || noticeRaw === 'tools_only' || noticeRaw === 'max_iterations'
          ? noticeRaw
          : '';
      const messageData =
        failure || notice
          ? {
              ...(message.data ?? {}),
              ...(failure ? { error: failure } : {}),
              ...(detail ? { detail } : {}),
              ...(providerId ? { provider_id: providerId } : {}),
              ...(model ? { model } : {}),
              ...(notice ? { notice } : {}),
            }
          : message.data;
      // T1381: `message.completed` fires once per **model step** (nini core
      // publishes it after every tool-calling round), so it is NOT the end of
      // the turn. It must only settle this message; the session row and the
      // request flag are owned by `turn.finished` / `session.updated{idle}` /
      // `error`. Flipping the session to idle here made multi-step tool turns
      // drop to 「空闲」 between steps (stop button + list dot disappeared).
      return upsertMessage(state, {
        ...message,
        status: 'completed',
        usage: usageValue,
        ...(messageData ? { data: messageData } : {}),
      });
    }

    case 'prompt.queued': {
      // §28: a prompt was accepted into the session FIFO. Insert at the reported
      // position (priority sends report 1) and upsert by id, so a replayed event
      // cannot duplicate the row.
      if (!sessionId) return null;
      const item = parseQueueItem(data);
      if (!item) return null;
      const current = state.queues?.[sessionId] ?? [];
      return withQueue(state, sessionId, insertQueueItem(current, item));
    }

    case 'prompt.dequeued': {
      // §28: the head left the queue and became a normal turn; the message events
      // that follow render it. Removing the row is enough here.
      if (!sessionId) return null;
      const queueId = str(data.queue_id);
      if (!queueId) return null;
      const current = state.queues?.[sessionId] ?? [];
      const next = current.filter((entry) => entry.queue_id !== queueId);
      if (next.length === current.length) return null;
      return withQueue(state, sessionId, next);
    }

    case 'queue.reordered': {
      // §28: a promote (or any server-side reorder) ships the new order. The
      // service sends bare queue ids, so reorder what we already hold.
      if (!sessionId) return null;
      const next = applyQueueOrder(state.queues?.[sessionId] ?? [], data.items);
      if (!next) return null;
      return withQueue(state, sessionId, next);
    }

    case 'queue.cleared': {
      // §28.5: abort / user clear / session delete empties the queue (either the
      // whole FIFO or the ids carried in `items`). An item-targeted clear (e.g. a
      // single delete that also broadcasts this) drops only those rows.
      if (!sessionId) return null;
      const current = state.queues?.[sessionId] ?? [];
      const raw = Array.isArray(data.items) ? data.items : [];
      const ids = new Set(
        raw.map((entry) => str(rec(entry).queue_id)).filter((id) => id.length > 0),
      );
      if (ids.size === 0) return withQueue(state, sessionId, []);
      return withQueue(
        state,
        sessionId,
        current.filter((entry) => !ids.has(entry.queue_id)),
      );
    }

    case 'part.updated': {
      const parsed = parsePart(data.part, str(data.message_id));
      if (!parsed) return null;
      // §4: the wire never carries `approved`; keep the in-memory mark when a
      // full part snapshot lands after a human approval.
      const existing = state.partById[parsed.id];
      const part =
        parsed.type === 'tool' &&
        existing?.type === 'tool' &&
        existing.state.approved &&
        !parsed.state.approved
          ? { ...parsed, state: { ...parsed.state, approved: existing.state.approved } }
          : parsed;
      const patch = upsertPart(state, part);
      // T1381: a running / pending tool part (pending = waiting for approval) is
      // live proof of an active turn; keep the session row running so the
      // header, stop button and list dot agree even if `turn.started` was lost.
      const activeTool =
        part.type === 'tool' &&
        (part.state?.status === 'running' || part.state?.status === 'pending');
      if (!activeTool) return patch;
      const owner =
        sessionId ?? (parsed.message_id ? state.messageById[parsed.message_id]?.session : '');
      return withRunning(state, owner, patch);
    }

    case 'part.delta':
    case 'message.part.delta': {
      // §13: contract example had a typo `message.part.delta`; tolerate both.
      const messageId = str(data.message_id);
      const partId = str(data.part_id);
      const delta = str(data.delta);
      if (!partId || !delta) return null;
      // T1117: 同一 (message_id, part_id, seq) 只累加一次。全局 `lastSeq` 守卫在
      // 游标回退（重连后重新 bootstrap / 快照重建再合并）时救不了：正文还在、
      // 游标却低于该帧 seq，重放会在已有正文上再追加一遍。按 part 记水位，与
      // 全局游标无关。
      const frameSeq = typeof event.seq === 'number' ? event.seq : 0;
      const seqKey = `${messageId}\u0000${partId}`;
      const applied = state.appliedDeltaSeqs ?? {};
      if (frameSeq > 0 && frameSeq <= (applied[seqKey] ?? 0)) return null;
      const deltaSeqPatch: Partial<DataState> =
        frameSeq > 0 ? { appliedDeltaSeqs: { ...applied, [seqKey]: frameSeq } } : {};
      const existing = deltaTarget(state, messageId, partId);
      if (!existing) {
        // A genuinely new part: no row has this id, no alias names it, and no
        // single existing text/reasoning row shares its identity, so opening a
        // new one cannot duplicate anything. (Going through `upsertPart` here
        // would let its "longer text wins" fold *replace* instead of append.)
        const part: TextPart = { id: partId, message_id: messageId, type: 'text', text: delta };
        return withConsoleDelta(
          state,
          withRunning(
            state,
            sessionId,
            withPhase(state, sessionId, 'generating', {
              ...deltaSeqPatch,
              partById: { ...state.partById, [part.id]: part },
              parts: {
                ...state.parts,
                [messageId]: [...(state.parts[messageId] ?? []), part.id],
              },
            }),
          ),
          sessionId,
          delta,
        );
      }
      if (existing.type !== 'text' && existing.type !== 'reasoning') return null;
      // Deltas accumulate per (message_id, part_id). A part id reused by another
      // message must never absorb this message's text (that would interleave two
      // transcripts); the duplicate-seq guard in the store already drops replays.
      if (messageId && existing.message_id && existing.message_id !== messageId) return null;
      // Append to the **keeper** id, not the id this frame happened to carry:
      // the frame may address an id that was folded into another row earlier.
      const patch: Partial<DataState> = {
        ...deltaSeqPatch,
        partById: {
          ...state.partById,
          [existing.id]: { ...existing, text: existing.text + delta },
        },
      };
      return withConsoleDelta(
        state,
        withRunning(
          state,
          sessionId ?? state.messageById[messageId]?.session,
          existing.type === 'text' ? withPhase(state, sessionId, 'generating', patch) : patch,
        ),
        sessionId,
        delta,
      );
    }

    case 'tool.call': {
      const messageId = str(data.message_id);
      const partId = str(data.part_id);
      if (!partId) return null;
      const existing = state.partById[partId];
      const prevState: ToolState =
        existing && existing.type === 'tool' ? existing.state : { status: 'running' };
      const tool =
        toolNameFrom(data.tool) ||
        (existing?.type === 'tool' ? existing.tool : '') ||
        t('tool.fallback');
      const nextState: ToolState = {
        ...prevState,
        status: 'running',
        input: data.input ?? prevState.input,
      };
      // T1293: the model call id joins the part to `question.requested`.
      const callId =
        (typeof data.call_id === 'string' && data.call_id.trim()) ||
        (existing?.type === 'tool' ? existing.call_id : undefined);
      const part: Part = {
        id: partId,
        message_id: messageId,
        type: 'tool',
        tool,
        ...(callId ? { call_id: callId } : {}),
        state: nextState,
      };
      return withRunning(
        state,
        sessionId ?? state.messageById[messageId]?.session,
        withPhase(state, sessionId, 'tools', upsertPart(state, part)),
      );
    }

    case 'tool.result': {
      const partId = str(data.part_id);
      const messageId = str(data.message_id);
      const existing = state.partById[partId];
      if (!partId) return null;
      const status = str(data.status, 'done');
      const toolState: ToolState = {
        status: status === 'error' || status === 'failed' ? 'error' : 'done',
        input: existing && existing.type === 'tool' ? existing.state.input : undefined,
        output: data.output,
        error: typeof data.error === 'string' ? data.error : undefined,
        duration_ms: typeof data.duration_ms === 'number' ? data.duration_ms : undefined,
        // §4: keep a human-approval mark across the tool's completion.
        ...(existing && existing.type === 'tool' && existing.state.approved
          ? { approved: existing.state.approved }
          : {}),
      };
      const tool =
        toolNameFrom(data.tool) ||
        (existing && existing.type === 'tool' ? existing.tool : '') ||
        t('tool.fallback');
      const callId =
        (typeof data.call_id === 'string' && data.call_id.trim()) ||
        (existing?.type === 'tool' ? existing.call_id : undefined);
      return upsertPart(state, {
        id: partId,
        message_id: messageId || (existing?.message_id ?? ''),
        type: 'tool',
        tool,
        ...(callId ? { call_id: callId } : {}),
        state: toolState,
      });
    }

    case 'permission.requested': {
      const request: PermissionRequest | null = parsePermission(data.request ?? data);
      if (!request) return null;
      if (state.permissions.some((entry) => entry.request.id === request.id)) return null;
      const previous = state.turnPermissionCount[request.session] ?? 0;
      // T1143: the service derives `host_only` onto the event (top level; the
      // host-only queue view also echoes it on the request). A guest cannot
      // settle it, so the modal shows a waiting state instead of dead buttons.
      const hostOnly = data.host_only === true || request.host_only === true;
      return {
        permissions: [
          ...state.permissions,
          { request, ...(hostOnly ? { hostOnly: true } : {}) },
        ],
        turnPermissionCount: {
          ...state.turnPermissionCount,
          [request.session]: previous + 1,
        },
      };
    }

    case 'permission.resolved': {
      const requestId = str(data.request_id);
      const decision = (str(data.decision, 'deny') === 'allow' ? 'allow' : 'deny') as Decision;
      const by = str(data.by, 'unknown');
      // Contract §21: `reason` says *why* the system decided
      // (`timeout|client_lost|policy|no_approval_channel|restart`).
      // A timeout is `by="system"` and must read 「系统超时拒绝」, not as a cli approval.
      const reason = str(data.reason) || undefined;
      // T1029: a host-only approval releases the next attempt; the service
      // sends `retry: true` (plus message/message_en) on the resolved event.
      const retry = data.retry === true && decision === 'allow';
      // Contract §23: a policy approval echoes the granted scope + tool.
      const rawScope = str(data.scope);
      const scope: PermissionScope = isPermissionScope(rawScope) ? rawScope : 'once';
      const tool = str(data.tool) || undefined;
      const entry = state.permissions.find((item) => item.request.id === requestId);

      // §23: a policy grant is announced with a *fresh* request id — the
      // service never asked anyone. So it may not be in `permissions` at all;
      // that is exactly the case the transcript summary explains. It must not be
      // dropped, and it must not toast — and it must not append one line per
      // event either: same `(session, turn, tool)` folds into one row with a
      // live count.
      if (by === 'policy') {
        const session = str(data.session) || entry?.request.session || sessionId || '';
        const ts = str((event as { ts?: unknown }).ts, new Date().toISOString());
        const noticeTool = tool ?? entry?.request.tool;
        const notice: PolicyNotice = {
          id: 0,
          session,
          turn: policyTurnKey(state, session),
          tool: noticeTool,
          scope,
          count: 1,
          ts,
          recent: [{ ts, scope }],
        };
        const permissions = entry
          ? state.permissions.map((item) =>
              item.request.id === requestId
                ? { ...item, decision, by, scope, tool: noticeTool }
                : item,
            )
          : state.permissions;
        return {
          permissions,
          policyNotices: foldPolicyNotice(state.policyNotices, notice),
        };
      }

      if (!entry) return null;
      const resolved = state.permissions.map((item) =>
        item.request.id === requestId
          ? { ...item, decision, by, reason, scope, tool, submitting: false }
          : item,
      );
      // A long-lived console sees thousands of requests; keep every pending one
      // (queue order = arrival order) but only the last few decided ones. Without
      // this the array grows for the whole session and every event copies it.
      const pendingEntries = resolved.filter((item) => !item.decision);
      const decidedEntries = resolved
        .filter((item) => item.decision)
        .slice(-MAX_DECIDED_PERMISSIONS);
      // §4: a human `allow` leaves a mark on the tool part it authorised. A
      // system decision (timeout/deny) is not an approval; policy was handled above.
      const approval =
        decision === 'allow' && by !== 'system' ? withApproval(state, entry.request, scope) : null;
      const record = permissionRecordText(entry.request.title, by, decision, reason);
      return {
        ...(approval ?? {}),
        permissions: [...pendingEntries, ...decidedEntries],
        ...withToast(
          state,
          'info',
          retry ? `${record} · ${retryApprovalText()}` : record,
        ),
      };
    }

    case 'question.requested': {
      // Contract §2: `{request: Request}` (older frames may inline the request).
      const request = parseQuestionRequest(data.request ?? data);
      if (!request) return null;
      const questions = insertQuestion(state.questions ?? [], request);
      // A replay after reconnect (same id) must not re-render the queue or move
      // the card — `insertQuestion` is the dedupe, this only avoids a new array.
      return questions === state.questions ? null : { questions };
    }

    case 'question.resolved': {
      // Contract §2: `{request_id, answers, by, tool_call_id, reason}`.
      const resolved = parseQuestionResolved(data);
      if (!resolved) return null;
      const questions = resolveQuestion(state.questions ?? [], resolved.requestId, {
        answers: resolved.answers,
        by: resolved.by,
        status:
          resolved.reason === 'timeout' || resolved.reason === 'restart' ? 'expired' : 'resolved',
        ...(resolved.reason ? { reason: resolved.reason } : {}),
      });
      // Unknown id (answered before this console ever saw the request) is a
      // no-op: there is no card to turn read-only.
      return questions === state.questions ? null : { questions };
    }

    case 'file.changed':
      // Same path inside the dedupe window is folded: a 40/s watcher firehose
      // must not turn into 40 whole-tree refetches (see FILE_CHANGE_WINDOW_MS).
      if (!acceptFileChange(str(data.path))) return null;
      return { fileVersion: state.fileVersion + 1 };

    case 'error': {
      const code = str(data.code);
      const message = str(data.message, '未知错误');
      const capability = str(data.capability);
      // A failed turn used to read `http_503: 503: {...}` with no clue which
      // provider/model produced it. The engine now sends both; show them.
      const provider = str(data.provider_id);
      const model = str(data.model);
      const where =
        model && provider
          ? `（${t('error.providerModel', { provider, model })}）`
          : model
            ? `（${model}）`
            : '';
      // A failed turn ends here — no `message.completed` will arrive, so the
      // composer must not stay in 「停止」: the user has to be able to switch
      // model (or drop the image) and send again.
      const ended: Partial<DataState> =
        code === 'aborted' || !sessionId
          ? {}
          : {
              sending: { ...state.sending, [sessionId]: false },
              ...patchSession(state, sessionId, { status: 'idle' }),
              // 这一轮失败了 —— 不会再有 `turn.started` 接手，`pendingTurn` 一起收。
              pendingTurn: { ...(state.pendingTurn ?? {}), [sessionId]: false },
            };
      if (code !== 'aborted') {
        // T1217: a §43 capability refusal frame (`{"type":"error","code":
        // "agent_tools_denied","capability":"agents.tools"}` or any future
        // `guest_forbidden` with a `capability`) names the missing permission;
        // it has no `message` on the wire, so the default 「未知错误」 would
        // swallow the refusal.
        const denied = capabilityDeniedCopy({
          code,
          capability,
          status: 403,
          body: data,
        });
        if (denied) {
          return {
            ...ended,
            ...withToast(state, 'error', `${denied.title} · ${denied.body}`),
          };
        }
        const detail = str(data.detail);
        const image = imageUnsupportedCopy({
          code,
          message,
          detail,
          body: data.body ?? data.error ?? data.detail,
          provider,
          model,
        });
        if (image) {
          return {
            ...ended,
            imageNotice: {
              sessionId: sessionId ?? state.activeSessionId,
              code,
              message,
              detail,
              provider,
              model,
            },
          };
        }
        // T1226: a known server code (store_busy / import_busy / import_failed /
        // media_token_invalid / restart_helper_failed / …) gets its localized
        // copy; the `unknown code → code: message` path below stays untouched.
        const service = serviceErrorCopy({ code, body: data });
        if (service) {
          return {
            ...ended,
            ...withToast(state, 'error', `${service.title} · ${service.body}`),
          };
        }
      }
      return {
        ...ended,
        ...withToast(
          state,
          code === 'aborted' ? 'info' : 'error',
          code === 'aborted' ? message : `${code || 'error'}${where}: ${message}`,
        ),
      };
    }

    case 'pty.data':
    case 'pty.exit':
      return { ptyVersion: state.ptyVersion + 1 };

    case 'resync.required':
      return null;

    default:
      // Unknown event types must be ignored, never crash the client (contract §7).
      return null;
  }
}

export interface BatchResult {
  /** One merged patch for the whole batch (null when nothing changed). */
  patch: Partial<DataState> | null;
  /** A snapshot rebuild was requested; the rest of the batch is superseded. */
  resyncNeeded: boolean;
  /**
   * T822 ③ — the newest seq the `resync.required` frame **announced**
   * (`data.latest`), or `null` when it did not say. The rebuild must anchor its
   * resume cursor on this (or the snapshot's `last_seq`); reconnecting from `0`
   * is what turned a single gap into an endless rebuild loop.
   */
  resyncLatest: number | null;
}

/**
 * Fold a batch of protocol events into a single patch.
 *
 * The rules here are the dedupe contract, applied whatever the transport does
 * (at-least-once replay, duplicated frames, overlapping `since`):
 *
 * 1. `seq` is monotonic and applied once — replays and duplicate frames inside
 *    the same batch are dropped (`seq <= lastSeq`).
 * 2. Text accumulates per `(message_id, part_id)`; a part id reused by another
 *    message is ignored instead of interleaving two transcripts.
 * 3. `resync.required` supersedes the remainder of the batch.
 *
 * `state` is never mutated: later events in the batch read a draft that carries
 * the patches of earlier ones (a `part.delta` after its `part.updated` appends).
 *
 * `scope` (T767) is the list's `(project, agent)` pair at fold time; it only
 * gates whether a `session.*` row joins the **lit** lists (`sessionOrder` /
 * `pinnedIds`). The store passes `listScope(get())`; tests that call this with
 * two arguments keep the unfiltered behaviour.
 */
export function applyEvents(
  state: DataState,
  events: NiniEvent[],
  scope?: SessionListScope,
): BatchResult {
  const draft: DataState = { ...state };
  const patch: Partial<DataState> = {};
  let resyncNeeded = false;
  let resyncLatest: number | null = null;

  for (const event of events) {
    if (event.type === 'resync.required') {
      resyncNeeded = true;
      // T822 ③ — keep the advertised tip: the rebuild re-anchors its cursor on
      // it (or on the snapshot) instead of falling back to `0`, which would ask
      // the service for the same oversized gap again on every reconnect.
      const advertised = rec(event.data).latest;
      if (typeof advertised === 'number' && Number.isFinite(advertised) && advertised >= 0) {
        resyncLatest = Math.trunc(advertised);
      }
      break;
    }
    const seq = typeof event.seq === 'number' ? event.seq : undefined;
    if (seq !== undefined && seq > 0 && seq <= draft.lastSeq) continue;
    const next = applyEvent(draft, event, scope);
    if (next) {
      Object.assign(draft, next);
      Object.assign(patch, next);
    }
    if (seq !== undefined && !SEQ_POINTER_FRAMES.has(event.type)) {
      draft.lastSeq = Math.max(draft.lastSeq, seq);
    }
  }

  if (draft.lastSeq !== state.lastSeq) patch.lastSeq = draft.lastSeq;
  return { patch: Object.keys(patch).length > 0 ? patch : null, resyncNeeded, resyncLatest };
}

export function pendingPermission(state: DataState): PermissionEntry | undefined {
  return state.permissions.find((entry) => !entry.decision);
}
