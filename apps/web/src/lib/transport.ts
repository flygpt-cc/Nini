/**
 * The transport seam: one interface, two implementations.
 *
 * `http.ts` talks to the service directly (REST + one WS for events, one WS per
 * PTY). `relay.ts` talks through a stateless relay: the event stream and every
 * REST call share one bridged WebSocket, so REST calls degrade into `rpc`
 * frames (contract v1.2 §15). Business code (store, views) only knows this
 * interface, never which mode is in use.
 *
 * Contract: docs/nini/protocol/20261202-nini-contract-v1.md (§3, §4, §6, §14, §15)
 */

import type {
  ConnState,
  Decision,
  FileContent,
  FileNode,
  Health,
  Message,
  NiniEvent,
  Part,
  Session,
  ServerInfo,
  SessionSnapshot,
} from './types';

/** Same shape whether it came from `fetch` or from a `rpc.result` (contract §15). */
export class HttpError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

export interface StreamHandlers {
  onEvent(event: NiniEvent): void;
  onStatus(status: ConnState, detail?: string): void;
}

export interface ConnectionHandle {
  close(): void;
}

export interface PtyHandlers {
  onOutput(data: string): void;
  onExit(code: number): void;
  onStatus(status: 'connected' | 'disconnected', detail?: string): void;
}

export interface PtyHandle {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

export interface Transport {
  readonly kind: 'live' | 'relay' | 'mock';
  health(): Promise<Health>;
  info(): Promise<ServerInfo>;
  listSessions(): Promise<Session[]>;
  createSession(input?: { title?: string; cwd?: string; model?: string }): Promise<Session>;
  deleteSession(id: string): Promise<void>;
  /** Cold start: session + messages(with parts) + last_seq (contract v1.1 §11.2). */
  snapshot(id: string): Promise<SessionSnapshot>;
  listMessages(id: string): Promise<{ messages: Message[]; parts: Part[] }>;
  prompt(id: string, text: string): Promise<{ message_id: string }>;
  abort(id: string): Promise<void>;
  resolvePermission(id: string, decision: Decision): Promise<void>;
  fileTree(path: string, depth: number): Promise<FileNode[]>;
  fileContent(path: string): Promise<FileContent>;
  saveFile(path: string, content: string, expectedHash?: string): Promise<{ hash: string }>;
  fileDiff(path: string): Promise<string>;
  createPty(opts: { cwd?: string; cols: number; rows: number }): Promise<{ pty_id: string }>;
  openPty(id: string, handlers: PtyHandlers): PtyHandle;
  openStream(since: number, handlers: StreamHandlers): ConnectionHandle;
  /** Drop sockets and timers for good (called when the console disconnects). */
  dispose?(): void;
}

/** Direct mode: the service is reachable over HTTP/WS. */
export interface DirectConfig {
  mode: 'direct';
  baseUrl: string;
  token: string;
}

/** Relay mode: the service dialled out to a relay; we enter a 6-digit code. */
export interface RelayConfig {
  mode: 'relay';
  relayUrl: string;
  code: string;
}

export type ConnectionConfig = DirectConfig | RelayConfig;
export type ConnectionMode = ConnectionConfig['mode'];

export const DEFAULT_BASE_URL = 'http://127.0.0.1:4096';
export const DEFAULT_RELAY_URL = '';

export const RELAY_CODE_LENGTH = 6;

/**
 * Relay frames carry up to 8 MiB of decoded payload (relay limit was widened
 * from 1 MiB), so RPC bodies are checked against that, not the old 1 MiB.
 */
export const MAX_RPC_FRAME_BYTES = 8 * 1024 * 1024;

/**
 * The console refuses to render files above this size — a 2 MiB text file is
 * already unusable in a browser pane and would waste a whole relay frame.
 * Users get a hint to read it with the CLI instead.
 */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const FILE_TOO_LARGE_HINT = '文件过大，请用 CLI 查看';

const STORAGE_KEY = 'nini.web.connection';

function readStored(): Record<string, unknown> | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * What the connect form should pre-fill. Unlike `loadConnection` this tolerates
 * an expired pairing code — the relay URL is still worth remembering.
 */
export function loadConnectionForm(): ConnectionConfig | null {
  const parsed = readStored();
  if (!parsed) return null;
  if (parsed.mode === 'relay') {
    if (typeof parsed.relayUrl !== 'string' || !parsed.relayUrl) return null;
    return {
      mode: 'relay',
      relayUrl: parsed.relayUrl,
      code: typeof parsed.code === 'string' ? parsed.code : '',
    };
  }
  if (typeof parsed.mode === 'string' && parsed.mode !== 'direct') return null;
  // Legacy (pre-relay) record: `{ baseUrl, token }` with no `mode`.
  if (typeof parsed.baseUrl !== 'string') return null;
  return {
    mode: 'direct',
    baseUrl: parsed.baseUrl,
    token: typeof parsed.token === 'string' ? parsed.token : '',
  };
}

/**
 * What the app may auto-connect with on load. A relay pairing code lives 300s,
 * so re-using a remembered one would just produce an error page; ask again.
 */
export function loadConnection(): ConnectionConfig | null {
  const config = loadConnectionForm();
  if (!config) return null;
  if (config.mode === 'relay' && !isRelayCode(config.code)) return null;
  return config;
}

export function saveConnection(config: ConnectionConfig): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    /* storage disabled — connection simply won't be remembered */
  }
}

export function clearConnection(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

export function isRelayCode(value: string): boolean {
  return value.length === RELAY_CODE_LENGTH && /^[0-9]+$/.test(value);
}

/** Pull the human message out of an error payload (HTTP body or rpc.result body). */
export function messageForError(status: number, body: unknown): string {
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    const detail = record.message ?? record.error ?? record.detail;
    if (typeof detail === 'string' && detail) return detail;
  }
  return `HTTP ${status}`;
}

/** UTF-8 → base64 for the relay `payload` field (browser built-ins only). */
export function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const CHUNK = 0x8000;
  for (let index = 0; index < bytes.length; index += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(index, index + CHUNK));
  }
  return btoa(binary);
}

/** base64 → UTF-8, the inverse of `encodeUtf8Base64`. */
export function decodeUtf8Base64(input: string): string {
  const binary = atob(input);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
