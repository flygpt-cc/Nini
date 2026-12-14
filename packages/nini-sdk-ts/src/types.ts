/**
 * Nini wire protocol — TypeScript mirror of `packages/nini-protocol` (contract v1).
 *
 * SOURCE OF TRUTH: `packages/nini-protocol/nini_protocol/models.py`
 * (`docs/nini/protocol/20261202-nini-contract-v1.md`). Generated schemas live in
 * `packages/nini-protocol/schema/*.json`. Do not hand-edit shapes that exist there —
 * if the contract changes, change Python first, then this file.
 *
 * Every interface sets an index signature (`[key: string]: unknown`) on purpose:
 * contract §7 says new fields must stay backward compatible, so consumers can read
 * unknown fields instead of having them dropped by the type system.
 */

export const PROTOCOL_VERSION = 1;

/** ISO-8601 UTC timestamp with ms precision, e.g. `2026-12-02T04:33:00.123Z`. */
export type Timestamp = string;

/** base64 payload (PTY bytes, inline attachment data). */
export type Base64 = string;

/* -------------------------------------------------------------------------- */
/* Enumerations (contract §2 / §3)                                            */
/* -------------------------------------------------------------------------- */

export const EVENT_TYPES = [
  'server.hello',
  'server.heartbeat',
  'session.created',
  'session.updated',
  'session.deleted',
  'session.subagents',
  'message.created',
  'message.updated',
  'message.completed',
  'part.updated',
  'part.delta',
  'tool.call',
  'tool.result',
  'permission.requested',
  'permission.resolved',
  'pty.data',
  'pty.exit',
  'file.changed',
  'error',
  'turn.started',
  'turn.finished',
  'resync.required',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

const EVENT_TYPE_SET: ReadonlySet<string> = new Set<string>(EVENT_TYPES);

/** True when `type` is one of the 22 types this protocol version knows. */
export function isKnownEventType(type: string): type is EventType {
  return EVENT_TYPE_SET.has(type);
}

export type SessionStatus = 'idle' | 'running' | 'error';
export type MessageRole = 'user' | 'assistant' | 'system';
export type PartType = 'text' | 'tool' | 'reasoning' | 'file';
export type FileChangeKind = 'created' | 'modified' | 'deleted';
export type FileNodeType = 'file' | 'dir';
export type PermissionDecision = 'allow' | 'deny';
/** Contract §23: how long an approval lasts. */
export type PermissionScope = 'once' | 'turn' | 'session';
export type ClientKind = 'cli' | 'web' | 'mobile';
/** `permission.resolved.by` (contract §21 + §23): clients plus server-side deciders. */
export type DecidedBy = ClientKind | 'system' | 'policy';
/**
 * Optional `permission.resolved.reason` (contract §21).
 *
 * `no_approval_channel` = headless subagent session with nobody to answer;
 * `restart` = boot sweep closing a row left pending by a killed daemon (T928).
 */
export type PermissionReason =
  | 'timeout'
  | 'client_lost'
  | 'policy'
  | 'no_approval_channel'
  | 'restart';

/** How a turn ended (contract §29). `steps` is the number of model rounds. */
export type TurnReason =
  | 'completed'
  | 'aborted'
  | 'error'
  | 'max_iterations'
  | 'empty'
  | 'checkpoint_exhausted';

export interface TurnStartedData {
  message_id: string;
  started_at: string;
}

export interface TurnFinishedData {
  message_id: string;
  reason: TurnReason;
  duration_ms: number;
  steps: number;
  /** Present only when reason is `max_iterations`. */
  iterations?: number;
  /** One-line provider/agent summary, present only when reason is `error`. */
  error?: string;
  /** Contract §34: automatic continuations performed; omitted when zero/never. */
  checkpoints?: number | null;
}

/* -------------------------------------------------------------------------- */
/* Core objects (contract §2)                                                 */
/* -------------------------------------------------------------------------- */

export interface Session {
  id: string;
  title: string;
  cwd: string | null;
  model: string | null;
  status: SessionStatus;
  created_at: Timestamp;
  updated_at: Timestamp;
  /** ISO timestamp when the user pinned it; null/absent means not pinned. */
  pinned_at?: string | null;
  /** Contract §33: parent session id; `null`/absent on a root session. */
  parent_id?: string | null;
  /** Contract §33: `root` | `subagent`; absent means `root`. */
  kind?: SessionKind;
  /** Contract §33: short agent name (`explore` / `plan` / …). */
  label?: string | null;
  /** Contract §33.1: aggregate of the direct children (parents only). */
  subagent_summary?: SubagentSummary | null;
  /** ADR-0006: the configured agent that owns this session, or absent. */
  agent?: string | null;
  /** T812: `nini` / `echo` / configured agent id, or absent on an older daemon. */
  engine?: string | null;
  /** T812: project the session is filed under, or absent for echo/legacy. */
  project_id?: string | null;
  /** T812: path relative to the project root, or absent. */
  path?: string | null;
  /** T803: pairing-code digest that created the session; absent = host. */
  owner_code_id?: string | null;
  /** T816: guests who spoke here (omitted when empty). */
  participants?: Participant[];
  /** `/compact` state (omitted until the session was compacted). */
  compaction?: SessionCompaction | null;
  [key: string]: unknown;
}

export type SessionKind = 'root' | 'subagent';
export type MessageAuthorKind = 'host' | 'guest' | 'unknown';

/**
 * Who sent one message (T816, contract §44) — mirrors `MessageAuthor`.
 * `id` / `label` are omitted (not `null`) when unknown; `kind` is always set.
 */
export interface MessageAuthor {
  kind: MessageAuthorKind;
  id?: string | null;
  label?: string | null;
  [key: string]: unknown;
}

/** One guest who spoke in a session (T816). */
export interface Participant {
  id: string;
  label?: string | null;
  at?: Timestamp | null;
  [key: string]: unknown;
}

/** `/compact` state on a session (contract §42); absent until compacted. */
export interface SessionCompaction {
  count?: number;
  at?: Timestamp | null;
  floor?: string | null;
  summary_chars?: number;
  [key: string]: unknown;
}

/** One row of `subagent_summary.children` (contract §33.1). */
export interface SubagentChild {
  id: string;
  label: string | null;
  status: SessionStatus;
  started_at: Timestamp | null;
  finished_at: Timestamp | null;
  tool_calls: number;
  tokens: number;
  /** Aggregate cost of the child, or `null` when unknown (always serialised). */
  cost?: number | null;
}

/**
 * Contract §33.1: the aggregate a parent carries so a collapsed row can be
 * drawn without ever loading a child transcript. Read-only for clients.
 */
export interface SubagentSummary {
  total: number;
  running: number;
  descendants: number;
  /** A capped sample; `/api/sessions/{id}/children` has the complete list. */
  children: SubagentChild[];
}

/**
 * Message envelope. Content lives in {@link Part}s (contract v1.1 §11.1):
 * WS events stream parts via `part.updated`, REST responses (`listMessages`,
 * `SessionSnapshot`) always carry `parts` in part order.
 */
export interface Message {
  id: string;
  session: string;
  role: MessageRole;
  created_at: Timestamp;
  /** Present on REST history, omitted on WS events (never `null` on the wire). */
  parts?: Part[] | null;
  /** T816: who sent the message; always present from T816 daemons. */
  author?: MessageAuthor;
  /** Legacy/compact text body when a producer fills it; often omitted. */
  content?: string;
  /** Free-form row metadata (`turn`, `usage`, error details); omitted when empty. */
  data?: Record<string, unknown>;
  /** Turn id that produced this message; omitted on rows that predate it. */
  turn?: string | null;
  /** T1229: client idempotency key that produced the message; omitted when unknown. */
  client_request_id?: string | null;
  [key: string]: unknown;
}

export interface Part {
  id: string;
  message_id: string;
  type: PartType;
  text?: string | null;
  /** Contract leaves this untyped: a tool name (`'bash'`) or a whole tool object. */
  tool?: string | Record<string, unknown> | null;
  state?: Record<string, unknown> | null;
  [key: string]: unknown;
}

/**
 * Prompt attachment. NOTE: the contract mentions `attachments?[]` but never defines
 * the shape; this mirrors the minimal Python model (reported as a contract gap).
 */
export interface Attachment {
  name: string;
  id?: string | null;
  mime?: string | null;
  size?: number | null;
  path?: string | null;
  data?: Base64 | null;
  [key: string]: unknown;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens?: number;
  cached_tokens?: number;
  [key: string]: unknown;
}

export interface PermissionRequest {
  id: string;
  session: string;
  /** Present but nullable: a request can exist outside a message turn. */
  message_id: string | null;
  tool: string;
  title: string;
  payload: Record<string, unknown>;
  created_at: Timestamp;
  expires_at?: Timestamp | null;
  /**
   * Contract §23: the scopes the requester supports so a UI renders only the
   * choices the service understands (defaults to all three; never anything else).
   */
  scope_options?: PermissionScope[];
  /**
   * T1109 / contract §25: who opened the turn that caused this ask. Optional
   * and omitted (not `null`) when the adapter cannot say — a pre-T1109 wire
   * shape stays byte-identical.
   */
  author?: MessageAuthor | null;
  [key: string]: unknown;
}

/**
 * `GET /api/sessions/{id}/snapshot` (contract v1.1 §11.2): the cold-start payload.
 * Render `messages` (each with `parts`), then subscribe with `?since=last_seq`.
 * `resync.required` is handled the same way: re-snapshot, reconnect from `last_seq`.
 */
export interface SessionSnapshot {
  session: Session;
  messages: Message[];
  last_seq: number;
  [key: string]: unknown;
}

/* -------------------------------------------------------------------------- */
/* REST payloads (contract §3)                                                */
/* -------------------------------------------------------------------------- */

export interface HealthResponse {
  ok: boolean;
  name: string;
  version: string;
  [key: string]: unknown;
}

/**
 * `/api/info.effective.source` (contract §48.2, T834): the highest tier that
 * contributed a bit — the machine owner (`host`), a per-code override (`code`),
 * a user template (`user`), or the shipped guest default (`default`).
 */
export type EffectivePolicySource = 'host' | 'code' | 'user' | 'default';

/**
 * `GET /api/info.effective` (contract §48.1, T834): **this caller's** own
 * allow-only capability snapshot. Absent on a daemon that predates T834.
 */
export interface EffectivePolicy {
  capabilities: string[];
  source: EffectivePolicySource;
  [key: string]: unknown;
}

export interface ServerInfo {
  server_id: string;
  version: string;
  protocol: number;
  workspace: string;
  capabilities: string[];
  /**
   * Machine identity (`docs/IDENTITY.md`, `GET /api/info.user_id`). Older
   * services omit it; the multi-host registry refuses such a host (no fallback).
   */
  user_id?: string;
  /**
   * T834 / contract §48: this caller's effective capability bits and the tier
   * they came from. Absent (not `null`) on older daemons; `capabilities` above
   * keeps its pre-existing meaning (daemon feature bits, caller-independent).
   */
  effective?: EffectivePolicy;
  [key: string]: unknown;
}

/**
 * Generic list envelope (contract v1.1 §11.4): every list endpoint answers
 * `{"items": [...]}`. Bare arrays from a v1 service are still accepted by the SDK.
 */
export interface Items<T> {
  items: T[];
  [key: string]: unknown;
}

/**
 * One page of `GET /api/sessions` (contract §27 — keyset pagination).
 *
 * `nextBefore` is an **opaque** cursor: pass it back as `before` to load the
 * next page. It is `null` on the last page. Never rebuild it from
 * `item.updated_at` — the wire timestamp is truncated to milliseconds, the
 * cursor encodes the stored timestamp plus the id (so ties cannot be skipped).
 *
 * This is the item array *plus* the paging fields, for backward compatibility:
 * code written before cursors existed (`page.length`, `page.filter`,
 * `JSON.stringify`, deep equality) keeps seeing exactly the old array.
 */
export interface SessionsPage extends Array<Session> {
  items: Session[];
  /**
   * Pinned sessions, newest pin first; not part of the paged `items` list.
   *
   * **Optional** (contract §32 is additive): a service whose pin lookup failed
   * omits the key entirely. Absence means *unknown*, never "nothing is pinned"
   * — a client must keep its local pin block rather than clear it. Only an
   * explicit `[]` says the block is empty.
   */
  pinned?: Session[];
  hasMore: boolean;
  nextBefore: string | null;
}

export interface ListSessionsOptions {
  /** Page size; the service defaults to 30 and clamps at 200. */
  limit?: number;
  /** Cursor from an earlier page's `nextBefore`. Omit for the first page. */
  before?: string | null;
}

/* -------------------------------------------------------------------------- */
/* Transcript search (`GET /api/search`)                                      */
/* -------------------------------------------------------------------------- */

/**
 * One hit from `GET /api/search`: the message a keyword landed in, plus one
 * character-safe line of context around the match (`snippet`, never cut
 * mid-codepoint) and its relevance `score`.
 */
export interface SearchHit {
  sessionId: string;
  messageId: string;
  snippet: string;
  score: number;
  [key: string]: unknown;
}

export interface SearchOptions {
  /**
   * Page size. Omitted → the service's default (20). The service clamps
   * `1..50` (0/negative → 1), the same rule the CLI applies before asking.
   */
  limit?: number;
  /**
   * Opaque cursor from an earlier page's `cursor`. Omit for the first page.
   * A service that predates cursors ignores it and answers the first page.
   */
  cursor?: string;
}

/**
 * Body of `GET /api/search?q=&limit=[&cursor=]` (daemon-side transcript index).
 *
 * `items` / `hasMore` / `degraded` are always on the wire. The rest is
 * **additive and optional** (a newer service ships them, an older one does not):
 * read them when present, never require them. `degraded` means the answer came
 * from a bounded scan (no FTS5 index) rather than the full-text index, so
 * `hasMore: false` is not proof that nothing else matches.
 */
export interface SearchResult {
  items: SearchHit[];
  hasMore: boolean;
  degraded: boolean;
  /**
   * Opaque next-page cursor. A paging service always includes the key and sends
   * `null` when this is the last page; a service that predates cursors omits it
   * entirely, so absence means "this daemon cannot page", never "last page".
   */
  cursor?: string | null;
  /** True when the service restarted its index and this answer may be partial. */
  restarted?: boolean;
  /** Why the service restarted (`cursor_unreadable`, `cursor_unsupported`…). */
  restartReason?: string;
  /** Why the answer is `degraded` (e.g. `like_scan`); absent when not degraded. */
  degradedReason?: string;
  [key: string]: unknown;
}

export interface CreateSessionInput {
  title?: string;
  cwd?: string;
  model?: string;
}

/**
 * Body of `PATCH /api/sessions/{id}` (contract §35). Only `title` is writable:
 * `updated_at` / `pinned_at` / `status` are never client-settable through a
 * rename, and the service rejects a blank or >200-character title with
 * `422 invalid_title`.
 */
export interface UpdateSessionInput {
  title: string;
}

export interface PromptInput {
  text: string;
  attachments?: Attachment[];
  /**
   * Idempotency key. Same session + same id within 24 h ⇒ the service answers
   * with the original `message_id` and creates nothing (docs/API.md).
   * `NiniClient.prompt()` fills one in when omitted; set your own to make a
   * retry across app restarts safe.
   */
  clientRequestId?: string;
  /** Wire alias of {@link clientRequestId} (what the HTTP body actually uses). */
  client_request_id?: string;
  /**
   * Contract §28: when the previous turn is running, queue this prompt instead of
   * failing with `409 session_busy`. Ignored while the session is idle.
   */
  queue?: boolean;
  /**
   * Contract §28: jump the queue (insert at the head). Only meaningful together
   * with `queue: true` and a busy session.
   */
  priority?: boolean;
}

export interface PromptResult {
  message_id: string;
}

export interface ResolvePermissionInput {
  decision: PermissionDecision;
  /** Contract §23: defaults to `once` on the service. */
  scope?: PermissionScope;
  /** Contract §23: `"*"` with `scope:"turn"` allows every tool for the turn. */
  tool?: string | null;
}

export interface FileNode {
  name: string;
  path: string;
  type: FileNodeType;
  size?: number | null;
  children?: FileNode[] | null;
  [key: string]: unknown;
}

export interface FileTree {
  path: string;
  depth: number;
  children: FileNode[];
  [key: string]: unknown;
}

export interface FileContent {
  path: string;
  content: string;
  hash: string;
  [key: string]: unknown;
}

export interface WriteFileInput {
  path: string;
  content: string;
  expected_hash?: string | null;
}

export interface WriteFileResult {
  hash: string;
}

/** NOTE: shape not pinned by the contract; `diff` is unified-diff text (may be ''). */
export interface FileDiff {
  path: string;
  diff: string;
  [key: string]: unknown;
}

export interface PtyCreateInput {
  cwd?: string | null;
  cols: number;
  rows: number;
}

export interface PtyCreateResult {
  pty_id: string;
}

/** Control frame a client may send on `WS /api/pty/{id}`. */
export interface PtyResizeFrame {
  resize: { cols: number; rows: number };
}

/* -------------------------------------------------------------------------- */
/* Event envelope + per-type payloads (contract §1 / §2)                      */
/* -------------------------------------------------------------------------- */

export interface EventEnvelope {
  v: number;
  seq: number;
  ts: Timestamp;
  type: string;
  session: string | null;
  data: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ServerHelloData {
  server_id: string;
  name: string;
  version: string;
  protocol: number;
  workspace: string;
  [key: string]: unknown;
}

export interface ServerHeartbeatData {
  uptime_s: number;
  [key: string]: unknown;
}

export interface SessionCreatedData {
  session: Session;
}

export interface SessionUpdatedData {
  session: Session;
}

export interface SessionDeletedData {
  session_id: string;
}

/**
 * `session.subagents` (contract §33) — the parent's aggregate, published on the
 * **parent** stream whenever a child is created, changes status or is deleted.
 * Identical to REST's `subagent_summary`, plus the parent `session_id`.
 * `total: 0` means "no subagents" and the badge disappears.
 */
export interface SessionSubagentsData extends SubagentSummary {
  session_id: string;
}

export interface MessageCreatedData {
  message: Message;
}

export interface MessageUpdatedData {
  message: Message;
}

export interface MessageCompletedData {
  message_id: string;
  usage: Usage;
  /** Contract §24: `"max_iterations"` when the tool-round budget ran out. */
  error?: string | null;
  /** Contract §24: the budget that was hit, paired with `error`. */
  iterations?: number | null;
}

export interface PartUpdatedData {
  message_id: string;
  part: Part;
}

export interface PartDeltaData {
  message_id: string;
  part_id: string;
  delta: string;
}

export interface ToolCallData {
  message_id: string;
  part_id: string;
  tool: string;
  input: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ToolResultData {
  message_id: string;
  part_id: string;
  status: string;
  output: unknown;
  duration_ms?: number | null;
  [key: string]: unknown;
}

export interface PermissionRequestedData {
  request: PermissionRequest;
}

export interface PermissionResolvedData {
  request_id: string;
  decision: PermissionDecision;
  /** Contract §21 + §23: a client or a server-side decider (`system` / `policy`). */
  by: DecidedBy;
  /** Contract §21: why a server-side decision was made; absent for user decisions. */
  reason?: PermissionReason | null;
  /** Contract §23: scope actually granted; absent means `once`. */
  scope?: PermissionScope | null;
  /** Contract §23: tool the granted scope applies to (`"*"` = every tool). */
  tool?: string | null;
}

export interface PtyDataData {
  pty_id: string;
  data: Base64;
}

export interface PtyExitData {
  pty_id: string;
  code: number;
}

export interface FileChangedData {
  path: string;
  kind: FileChangeKind;
}

export interface ErrorData {
  code: string;
  message: string;
  [key: string]: unknown;
}

export interface ResyncRequiredData {
  since: number;
  latest: number;
}

/** Map of event type → payload interface, for generic helpers. */
export interface EventDataMap {
  'server.hello': ServerHelloData;
  'server.heartbeat': ServerHeartbeatData;
  'session.created': SessionCreatedData;
  'session.updated': SessionUpdatedData;
  'session.deleted': SessionDeletedData;
  'session.subagents': SessionSubagentsData;
  'message.created': MessageCreatedData;
  'message.updated': MessageUpdatedData;
  'message.completed': MessageCompletedData;
  'part.updated': PartUpdatedData;
  'part.delta': PartDeltaData;
  'tool.call': ToolCallData;
  'tool.result': ToolResultData;
  'permission.requested': PermissionRequestedData;
  'permission.resolved': PermissionResolvedData;
  'pty.data': PtyDataData;
  'pty.exit': PtyExitData;
  'file.changed': FileChangedData;
  error: ErrorData;
  'turn.started': TurnStartedData;
  'turn.finished': TurnFinishedData;
  'resync.required': ResyncRequiredData;
}

/** One typed event per known type, discriminated by `type`. */
export type KnownEvent = {
  [K in EventType]: Omit<EventEnvelope, 'type' | 'data'> & {
    type: K;
    data: EventDataMap[K];
  };
}[EventType];

/**
 * Event whose `type` this version does not know (contract §7: never crash, keep the
 * raw `data`). Narrow with `isKnownEvent(event)` before touching typed payloads.
 */
export type UnknownEvent = Omit<EventEnvelope, 'type'> & {
  type: string & {};
  data: Record<string, unknown>;
};

export type NiniEvent = KnownEvent | UnknownEvent;

export function isKnownEvent(event: EventEnvelope | NiniEvent): event is KnownEvent {
  return isKnownEventType(event.type);
}

/** Narrow to a specific event type, e.g. `isEvent(e, 'part.delta')`. */
export function isEvent<K extends EventType>(
  event: EventEnvelope | NiniEvent,
  type: K,
): event is Extract<KnownEvent, { type: K }> {
  return event.type === type;
}

/* -------------------------------------------------------------------------- */
/* Transport-level helpers                                                    */
/* -------------------------------------------------------------------------- */

/** `{"type":"ping"}` sent by a client; service answers `{"type":"pong","seq":n}`. */
export interface PingFrame {
  type: 'ping';
}

export interface PongFrame {
  type: 'pong';
  seq: number;
}

/** WS prompt shortcut (CLI parity with `POST /api/sessions/{id}/prompt`). */
export interface PromptFrame {
  type: 'prompt';
  session: string;
  text: string;
}

export type ClientFrame = PingFrame | PromptFrame;

export interface ApiErrorBody {
  code?: string;
  message?: string;
}
