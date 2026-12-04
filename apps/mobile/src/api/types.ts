/**
 * Mobile view model.
 *
 * Core protocol objects are re-exported from `@nini/sdk-ts` (single source of
 * truth); this file only keeps the event payload helpers the reducer narrows
 * with, plus UI-only enums.
 */

import type {
  FileNode,
  Message,
  Part,
  PermissionDecision,
  PermissionRequest,
  ServerHelloData,
  Session,
} from '@nini/sdk-ts';

export type {
  Attachment,
  EventEnvelope,
  FileContent,
  FileNode,
  Message,
  MessageRole,
  Part,
  PartType,
  PermissionDecision,
  PermissionRequest,
  ServerHelloData,
  ServerInfo,
  Session,
  SessionSnapshot,
  SessionStatus,
  Usage,
} from '@nini/sdk-ts';
export { PROTOCOL_VERSION } from '@nini/sdk-ts';

/** The phone keeps a flat file list for its one-level browser. */
export type FileEntry = FileNode;

/**
 * Contract §33 additive session fields. The SDK `Session` carries
 * `[key: string]: unknown`, so REST/WS rows already keep them and the reducer
 * stores the whole object; this alias makes the fields explicit for screens.
 * Parsing lives in `src/sessions/subagents.ts` (total, never throws).
 */
export interface SessionSubagentFields {
  /** `ses_…` of the parent; `null`/absent on a root row. */
  parent_id?: string | null;
  /** `root` | `subagent`; the service derives it from `parent_id`. */
  kind?: 'root' | 'subagent' | string;
  /** Agent name (`explore` / `plan` / …) of a sub-session. */
  label?: string | null;
  /** Present only on a parent with at least one child. */
  subagent_summary?: {
    total: number;
    running: number;
    descendants: number;
    children: Array<{
      id: string;
      label: string | null;
      status: string;
      started_at: string | null;
      finished_at: string | null;
      tool_calls: number;
      tokens: number;
    }>;
  } | null;
}

/** A session row with the §33 fields available to the fold UI. */
export type SessionWithSubagents = Session & SessionSubagentFields;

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
}
export interface PermissionResolvedPayload {
  request_id?: string;
  decision?: PermissionDecision;
  by?: 'cli' | 'web' | 'mobile' | 'system' | 'policy';
  /** Contract §21: why the system decided (`timeout|client_lost`). */
  reason?: 'timeout' | 'client_lost' | 'policy' | string;
  /** Contract §23: the granted scope echoed back on a policy approval. */
  scope?: 'once' | 'turn' | 'session' | string;
  /** Contract §23: the tool covered by the grant (`*` = every tool). */
  tool?: string;
}
export interface ResyncPayload {
  since?: number;
  latest?: number;
}
export interface ErrorPayload {
  code?: string;
  message?: string;
}
