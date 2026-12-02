/**
 * Protocol types for nini-mobile.
 *
 * Hand-mirrored from the frozen contract (v1 + v1.1 增补):
 *   docs/nini/protocol/20261202-nini-contract-v1.md §2/§11/§12
 *
 * TODO(N8): re-export these from the shared protocol package once it ships TS types.
 */

export const PROTOCOL_VERSION = 1;

export type SessionStatus = 'idle' | 'running' | 'error';

export interface Session {
  id: string;
  /** v1.1: defaults to "New session". */
  title: string;
  /** v1.1: nullable. */
  cwd: string | null;
  /** v1.1: nullable. */
  model: string | null;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
}

export type MessageRole = 'user' | 'assistant' | 'system';

export interface Message {
  id: string;
  session: string;
  role: MessageRole;
  created_at: string;
  /**
   * v1.1 §11: REST messages always carry parts (ordinal), WS messages never do.
   * `null` is allowed and means "no parts".
   */
  parts?: Part[] | null;
}

export type PartType = 'text' | 'tool' | 'reasoning' | 'file';

export interface ToolState {
  status?: string;
  input?: unknown;
  output?: unknown;
  duration_ms?: number;
  [key: string]: unknown;
}

export interface Part {
  id: string;
  message_id: string;
  type: PartType;
  text?: string;
  /** v1.1 §12: string | object | null. */
  tool?: string | Record<string, unknown> | null;
  /** v1.1 §12: object | null. */
  state?: ToolState | null;
}

export type PermissionDecision = 'allow' | 'deny';

export interface PermissionRequest {
  id: string;
  session: string;
  /** v1.1 §12: key required, value nullable. */
  message_id: string | null;
  tool: string;
  title: string;
  payload?: unknown;
  created_at: string;
  expires_at?: string;
}

export interface EventEnvelope<T = Record<string, unknown>> {
  v: number;
  seq: number;
  ts: string;
  type: string;
  session?: string | null;
  data: T;
}

export interface HelloInfo {
  server_id: string;
  name: string;
  version: string;
  protocol: number;
  workspace: string;
}

export interface ServerInfo {
  server_id: string;
  version: string;
  protocol: number;
  workspace: string;
  capabilities: string[];
}

/** v1.1 §12. */
export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

/** v1.1 §12. */
export interface Attachment {
  name: string;
  id?: string;
  mime?: string;
  size?: number;
  path?: string;
  data?: string;
}

/** v1.1 §11: cold-start snapshot — the only reliable source of history. */
export interface SessionSnapshot {
  session: Session;
  messages: Message[];
  last_seq: number;
}

export interface HealthInfo {
  ok: boolean;
  name: string;
  version: string;
}

/* ---------- event payloads ---------- */

export interface HelloPayload {
  server_id?: string;
  name?: string;
  version?: string;
  protocol?: number;
  workspace?: string;
}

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
  usage?: Usage;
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
  by?: 'cli' | 'web' | 'mobile';
}

export interface ResyncPayload {
  since?: number;
  latest?: number;
}

export interface ErrorPayload {
  code?: string;
  message?: string;
}

/* ---------- files ---------- */

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'other';
  size?: number;
}

export interface FileContent {
  path: string;
  content: string;
  hash: string;
}
