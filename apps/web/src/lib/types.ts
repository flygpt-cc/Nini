/**
 * Web view model.
 *
 * The protocol objects themselves come from `@nini/sdk-ts` (single source of
 * truth); this file only adds the shapes the console derives from them:
 * tolerant part/message views used by the reducer, the flattened snapshot the
 * store hydrates with, and UI-only enums.
 */

import type {
  EventEnvelope,
  MessageRole,
  Part as WirePart,
  PermissionDecision,
  PermissionRequest,
  Session,
  SessionStatus,
} from '@nini/sdk-ts';

export type { ConnState, EventEnvelope, FileContent, FileNode } from '@nini/sdk-ts';
export type { PtyHandle, PtyStatus, PermissionDecision } from '@nini/sdk-ts';
export type { MessageRole as Role } from '@nini/sdk-ts';
export type { Session, SessionStatus, PermissionRequest };
export type Decision = PermissionDecision;

/** Web reducer event shape: the wire envelope (unknown event types allowed). */
export type NiniEvent = EventEnvelope;

/** Web-only: the console normalises tool statuses to `done` for display. */
export type ToolStatus = 'pending' | 'running' | 'done' | 'error';
export type MessageStatus = 'streaming' | 'completed' | 'error';
/** Who decided a permission. `system` = the service itself (contract §21 timeout). */
export type DecidedBy = 'cli' | 'web' | 'mobile' | 'system' | string;
export type PermissionReason = 'timeout' | 'client_lost' | 'policy' | string;

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

/** Server info as the console displays it (older services omit fields). */
export interface ServerInfo {
  server_id: string;
  name?: string;
  version: string;
  protocol: number;
  workspace?: string;
  capabilities?: string[];
  /** Model a *new* session will use; `model_source=echo` ⇒ 演示模型. */
  model?: string | null;
  model_source?: string;
  provider_id?: string | null;
}

/** `GET /api/providers` — credentials are never part of this shape. */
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

/** `PUT /api/providers/default` success payload. */
export interface SelectModelResult {
  ok: boolean;
  default: string | null;
  model: string | null;
  model_source: string;
  provider_id: string | null;
}

export interface ToolState {
  status: ToolStatus;
  input?: unknown;
  output?: unknown;
  error?: string;
  duration_ms?: number;
  title?: string;
}

export interface TextPart {
  id: string;
  message_id: string;
  type: 'text';
  text: string;
}

export interface ReasoningPart {
  id: string;
  message_id: string;
  type: 'reasoning';
  text: string;
}

export interface ToolPart {
  id: string;
  message_id: string;
  type: 'tool';
  tool: string;
  state: ToolState;
}

export interface FilePart {
  id: string;
  message_id: string;
  type: 'file';
  text?: string;
  path?: string;
}

/** Normalised part view (the wire `Part` is intentionally loose). */
export type Part = TextPart | ReasoningPart | ToolPart | FilePart;

/** Message + console-only status/usage extracted from events or history. */
export interface Message {
  id: string;
  session: string;
  role: MessageRole;
  created_at: string;
  status?: MessageStatus;
  usage?: Usage;
  parts?: Part[] | null;
}

/** `GET /api/sessions/{id}/snapshot`, flattened for the store's history merge. */
export interface SessionSnapshot {
  session: Session;
  messages: Message[];
  parts: Part[];
  last_seq: number;
  /** True when older messages exist before `oldest_seq` (pagination). */
  has_more?: boolean;
  /** Paging cursor for the oldest message in this page (1-based window seq). */
  oldest_seq?: number | null;
}

export interface PermissionEntry {
  request: PermissionRequest;
  decision?: PermissionDecision;
  by?: DecidedBy;
  /** Contract §21: `timeout | client_lost | policy` — why the system decided. */
  reason?: PermissionReason;
  /** Contract §23: the granted scope echoed back on `permission.resolved`. */
  scope?: PermissionScope;
  /** Contract §23: the tool covered by the grant (`*` = every tool). */
  tool?: string;
  submitting?: boolean;
}

/** Contract §23 approval lifetime. */
export type PermissionScope = 'once' | 'turn' | 'session';

/**
 * A decision the service served from the scope table (contract §23) — shown as
 * one quiet line in the transcript instead of a toast.
 */
export interface PolicyNotice {
  id: number;
  session: string;
  tool?: string;
  scope: PermissionScope;
  ts: string;
}

/** Re-exported so parsers can name the wire shapes explicitly. */
export type { WirePart };
