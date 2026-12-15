/**
 * Mobile view model.
 *
 * Core protocol objects are re-exported from `@nini/sdk-ts` (single source of
 * truth); this file only keeps the event payload helpers the reducer narrows
 * with, plus UI-only enums.
 */

import type {
  FileNode,
  Message as WireMessage,
  Part,
  PermissionDecision,
  PermissionRequest as WirePermissionRequest,
  ServerHelloData,
  Session as WireSession,
  SessionSubagentsData,
} from '@nini/sdk-ts';
import type { MessageAuthor } from '../lib/messageAuthor';

export type {
  Attachment,
  EventEnvelope,
  FileContent,
  FileNode,
  MessageRole,
  Part,
  PartType,
  PermissionDecision,
  ServerHelloData,
  ServerInfo,
  SessionSnapshot,
  SessionSubagentsData,
  SessionStatus,
  Usage,
} from '@nini/sdk-ts';

/**
 * T1143/T1255: the SDK's wire request plus the service-derived `host_only`
 * marker. The service writes `host_only` on the event (and the host-only queue
 * view also echoes it on the request); the reducer folds it onto the stored
 * request so the approval bar can show "waiting for the host" to a guest.
 */
export type PermissionRequest = WirePermissionRequest & { host_only?: boolean };
export type { MessageAuthor, MessageAuthorKind } from '../lib/messageAuthor';
export { PROTOCOL_VERSION, SEQ_SHARED_FRAMES } from '@nini/sdk-ts';

/**
 * T817 / contract §44: the SDK type plus the additive `author` the service now
 * attaches to messages (omitted by an old daemon → `undefined`, never a badge).
 */
export type Message = WireMessage & { author?: MessageAuthor };
// `SEQ_SHARED_FRAMES` is re-exported so the reducer can name the pointer frames
// without a second import path: the list is the SDK's, not a local copy.

/** The phone keeps a flat file list for its one-level browser. */
export type FileEntry = FileNode;

/**
 * Contract §33 additive session fields. The names and nullability come from the
 * SDK (`WireSession`), which owns the wire shape; only `subagent_summary` is
 * loosened, because the phone stores the aggregate *opaque* and reads it back
 * through `sessions/subagents.ts#subagentSummaryOf` (total, never throws). A
 * service that ships an unknown child `status` or a bare `total` is therefore
 * handled by the parser instead of being asserted into the SDK's strict union
 * at the storage boundary.
 */
export type SessionSubagentFields = Omit<
  Pick<WireSession, 'parent_id' | 'kind' | 'label' | 'subagent_summary'>,
  'subagent_summary'
> & { subagent_summary?: unknown };

/** The SDK's session keys, minus the ones the phone re-declares above. */
type RestOfWireSession = Omit<NamedKeys<WireSession>, keyof SessionSubagentFields>;

/** Strips the SDK's `[key: string]: unknown` so `Omit` keeps the named keys. */
type NamedKeys<T> = { [K in keyof T as string extends K ? never : K]: T[K] };

/**
 * A session row as the store keeps it. Identical to the SDK type except for the
 * §33 fields (see {@link SessionSubagentFields}); the index signature is
 * restored so a service may ship fields this build does not know yet.
 */
export type Session = RestOfWireSession & SessionSubagentFields & { [key: string]: unknown };

/** A session row with the §33 fields available to the fold UI. */
export type SessionWithSubagents = Session;

/** UI connection phases (the SDK's ConnState mapped by StoreProvider). */
export type ConnectionPhase =
  'idle' | 'connecting' | 'online' | 'reconnecting' | 'offline' | 'error';

/** `server.hello` as the header displays it. */
export type HelloInfo = ServerHelloData;

/** Provider catalogue (`GET /api/providers`); credentials never included. */
export interface ProviderModelInfo {
  id: string;
  name: string;
  context?: number | null;
  output?: number | null;
  reasoning?: boolean;
}

export interface ProviderInfo {
  id: string;
  name: string;
  base_url?: string | null;
  models: ProviderModelInfo[];
  has_key: boolean;
  source?: string | null;
}

export interface ProviderCatalogue {
  default: string | null;
  providers: ProviderInfo[];
}

export interface SelectModelResult {
  ok: boolean;
  default: string | null;
  model: string | null;
  model_source: string;
  provider_id: string | null;
}

/* ---------- provider management (`/api/providers/*`, contract §26) ---------- */

/** `GET /api/providers/presets` — a built-in vendor suggestion; never a key. */
export interface ProviderPreset {
  id: string;
  name: string;
  base_url: string;
  api_key_required: boolean;
  notes?: string;
  models: ProviderModelInfo[];
}

/** One entry of the provider form's model list. */
export interface ProviderModelInput {
  id: string;
  name?: string;
}

/** Body of `POST /api/providers`. */
export interface ProviderCreatePayload {
  name: string;
  base_url: string;
  api_key?: string;
  api_key_env?: string;
  models: ProviderModelInput[];
  refresh_models: boolean;
}

/**
 * Body of `PATCH /api/providers/{id}` (only the fields the form owns).
 *
 * A blank `api_key` is **omitted**, never sent as `""`: the service reads
 * `api_key` present-and-empty as "clear the stored key".
 */
export interface ProviderUpdatePayload {
  name?: string;
  base_url?: string;
  api_key?: string;
  models?: ProviderModelInput[];
  enabled?: boolean;
}

/** `POST /api/providers/{id}/test` — always HTTP 200; `ok` carries the verdict. */
export interface ProviderTestResult {
  ok: boolean;
  status?: number | null;
  latency_ms: number;
  models: { id: string }[];
  error?: string;
}

/** `DELETE /api/providers/{id}` — also reports the fallback the runtime took. */
export interface ProviderDeleteResult {
  ok: boolean;
  deleted: string;
  default: string | null;
  model: string | null;
  model_source: string;
}

/** Part state is intentionally loose (tool.call / tool.result patch it). */
export interface ToolState {
  status?: string;
  input?: unknown;
  output?: unknown;
  duration_ms?: number;
  [key: string]: unknown;
}

/* ---------- event payloads (the reducer narrows event.data) ---------- */

export type HelloPayload = Partial<ServerHelloData>;
export interface SessionPayload {
  session?: Session;
}
export interface SessionDeletedPayload {
  session_id?: string;
}
/**
 * `session.subagents` (contract §33): the parent's aggregate, pushed on the
 * **parent** stream on every child create / status change / delete. Same shape
 * REST ships as `subagent_summary`, plus the parent `session_id`. `total: 0`
 * means "no subagents" — the badge goes away.
 */
export type SessionSubagentsPayload = SessionSubagentsData;

export interface MessagePayload {
  message?: Message;
}
export interface MessageCompletedPayload {
  message_id?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    reasoning_tokens?: number;
    cached_tokens?: number;
  };
}
export interface PartUpdatedPayload {
  message_id?: string;
  part?: Part;
}
export interface PartDeltaPayload {
  message_id?: string;
  part_id?: string;
  delta?: string;
}
export interface ToolCallPayload {
  message_id?: string;
  part_id?: string;
  tool?: string;
  input?: unknown;
  /** T1293: model tool-call id (`call_…`), matching the snapshot tool part. */
  call_id?: string | null;
}
export interface ToolResultPayload {
  message_id?: string;
  part_id?: string;
  status?: string;
  output?: unknown;
  duration_ms?: number;
}
export interface PermissionRequestedPayload {
  request?: PermissionRequest;
  /** T1143: service-derived host-only marker (top level on runtime asks). */
  host_only?: boolean;
}
export interface PermissionResolvedPayload {
  request_id?: string;
  decision?: PermissionDecision;
  by?: 'cli' | 'web' | 'mobile' | 'external' | 'system' | 'policy';
  /** Contract §21: why the system decided (`timeout|client_lost`). */
  reason?: 'timeout' | 'client_lost' | 'policy' | string;
  /** Contract §23: the granted scope echoed back on a policy approval. */
  scope?: 'once' | 'turn' | 'session' | string;
  /** Contract §23: the tool covered by the grant (`*` = every tool). */
  tool?: string;
  /** T1143: service-derived host-only marker. */
  host_only?: boolean;
  /** T1029: a host approval releases the next attempt — "approved, re-run it". */
  retry?: boolean;
  /** T1029: server-rendered retry hint (zh) / English twin. */
  message?: string;
  message_en?: string;
}
export interface ResyncPayload {
  since?: number;
  latest?: number;
}
export interface ErrorPayload {
  code?: string;
  message?: string;
  /** T1217: contract §43 refusals name the capability that was denied. */
  capability?: string;
  /** T1226: `"ask"` means the host was sent an approval request. */
  reason?: string;
  /** T1226: the host approval request id carried by a `reason: "ask"` refusal. */
  approval_id?: string;
}
