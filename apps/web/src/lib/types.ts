/**
 * Protocol types for the Nini console.
 *
 * The contract freezes these shapes in docs/nini/protocol/20261202-nini-contract-v1.md
 * and the eventual source of truth is `@nini/sdk-ts` (which re-exports
 * packages/nini-protocol). Until that package ships, keep this file a 1:1 mirror
 * of the contract and do not invent fields.
 */

export const PROTOCOL_VERSION = 1;

export type SessionStatus = 'idle' | 'running' | 'error';

export interface Session {
  id: string;
  title: string;
  /** Contract v1.1 §12: cwd / model are `string | null`, never undefined. */
  cwd: string | null;
  model: string | null;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
}

/** Contract v1.1 §2: three roles only — tool output rides on tool parts. */
export type Role = 'user' | 'assistant' | 'system';

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

export type MessageStatus = 'streaming' | 'completed' | 'error';

export interface Message {
  id: string;
  session: string;
  role: Role;
  created_at: string;
  status?: MessageStatus;
  usage?: Usage;
  /** Present on REST messages only (contract v1.1 §11.1); WS messages omit it. */
  parts?: Part[] | null;
}

export type ToolStatus = 'pending' | 'running' | 'done' | 'error';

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

export type Part = TextPart | ReasoningPart | ToolPart | FilePart;

export type Decision = 'allow' | 'deny';
export type DecidedBy = 'cli' | 'web' | 'mobile' | string;

export interface PermissionRequest {
  id: string;
  session: string;
  /** Key is required, value may be null (contract v1.1 §12). */
  message_id: string | null;
  tool: string;
  title: string;
  payload: unknown;
  created_at: string;
  expires_at?: string;
}

export type ConnState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

export type EventType =
  | 'server.hello'
  | 'server.heartbeat'
  | 'session.created'
  | 'session.updated'
  | 'session.deleted'
  | 'message.created'
  | 'message.updated'
  | 'message.completed'
  | 'part.updated'
  | 'part.delta'
  | 'tool.call'
  | 'tool.result'
  | 'permission.requested'
  | 'permission.resolved'
  | 'pty.data'
  | 'pty.exit'
  | 'file.changed'
  | 'error'
  | 'resync.required';

export interface NiniEvent {
  v?: number;
  seq?: number;
  ts?: string;
  type: EventType | string;
  session?: string | null;
  data?: unknown;
}

export interface Health {
  ok: boolean;
  name: string;
  version: string;
}

export interface ServerInfo {
  server_id: string;
  name?: string;
  version: string;
  protocol: number;
  workspace?: string;
  capabilities?: string[];
}

export interface FileNode {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size?: number;
  children?: FileNode[];
}

/** `GET /api/sessions/{id}/snapshot` — cold-start payload (contract v1.1 §11.2). */
export interface SessionSnapshot {
  session: Session;
  messages: Message[];
  parts: Part[];
  last_seq: number;
}

export interface FileContent {
  path: string;
  content: string;
  hash: string;
}

export interface PermissionEntry {
  request: PermissionRequest;
  decision?: Decision;
  by?: DecidedBy;
  submitting?: boolean;
}
