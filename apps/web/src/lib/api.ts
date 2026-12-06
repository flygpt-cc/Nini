/**
 * Public entry point for the console's transport layer.
 *
 * Everything wire-shaped (direct HTTP/WS, relay bridge + RPC, resume, backoff)
 * lives in `@nini/sdk-ts`; the store only ever talks to `NiniClient`. This
 * barrel exists so views import one stable module.
 */

import type {
  CreateSessionInput,
  NiniClient as NiniClientType,
  RequestOptions,
} from '@nini/sdk-ts';

import { parseAgents, type AgentCatalogue } from './agents';
import { parseChildrenResponse, type SubagentChild } from './sessions';

/**
 * `GET /api/agents` (ADR-0006) — the agents behind a multi-agent daemon.
 *
 * Only meaningful when `/api/info.capabilities` carries `agents.multi`; the
 * single-agent daemon answers 404, which the caller treats as "no catalogue".
 * Parsing is tolerant (`agents.ts#parseAgents`), so an odd payload degrades to
 * an empty list instead of breaking the console.
 */
export async function listAgents(
  client: NiniClientType,
  options?: RequestOptions,
): Promise<AgentCatalogue> {
  const raw = await client.transport.request<unknown>('GET', '/api/agents', undefined, options);
  return parseAgents(raw);
}

/**
 * `POST /api/sessions` with the optional `agent` binding.
 *
 * The SDK's `CreateSessionInput` predates ADR-0006, so the extra field travels
 * through a widening cast: `NiniClient.createSession` already posts its input
 * verbatim, and widening here keeps the wire contract untouched for a
 * single-agent daemon (which never receives `agent` — see `newSession`).
 */
export function createSessionForAgent(
  client: NiniClientType,
  input: { title?: string; agent?: string },
): ReturnType<NiniClientType['createSession']> {
  return client.createSession(input as unknown as CreateSessionInput);
}

/**
 * `GET /api/sessions/{id}/children` (N140) — every subagent of one parent, in
 * service order. Only the 「查看全部」 drawer calls this: the inline fold uses
 * the `subagent_summary` that already travelled with the session list.
 *
 * Direct HTTP and relay both go through `transport.request`, so the console
 * needs no SDK method for a field it can treat as optional. A 404 (service
 * without the endpoint) rejects — the drawer renders its retry row.
 */
export async function fetchSessionChildren(
  client: NiniClientType,
  parentId: string,
  options?: RequestOptions,
): Promise<SubagentChild[]> {
  const raw = await client.transport.request<unknown>(
    'GET',
    `/api/sessions/${encodeURIComponent(parentId)}/children`,
    undefined,
    options,
  );
  return parseChildrenResponse(raw);
}

export {
  NiniClient,
  NiniApiError,
  isAbortError,
  messageForError,
  PROTOCOL_VERSION,
  requestStats,
  type ConnState,
  type EventOptions,
  type PtyHandle,
  type PtyStatus,
  type RequestOptions,
  type RequestStats,
  type SessionsPage,
  type Transport,
  type TransportKind,
} from '@nini/sdk-ts';

export {
  DEFAULT_BASE_URL,
  DEFAULT_RELAY_HOST,
  DEFAULT_RELAY_URL,
  MAX_FILE_BYTES,
  RELAY_CODE_LENGTH,
  clearClientToken,
  clearConnection,
  createClient,
  fileTooLargeHint,
  formatRelayCode,
  isRelayCode,
  loadConnection,
  loadConnectionForm,
  normalizeRelayCode,
  saveConnection,
} from './connection';
export type {
  ConnectionConfig,
  ConnectionMode,
  DirectConfig,
  RelayConfig,
  RelayHooks,
} from './connection';
