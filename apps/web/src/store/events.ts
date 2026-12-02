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
} from '../lib/parse';
import { permissionRecordText } from '../lib/permission';
import type {
  Decision,
  Message,
  NiniEvent,
  Part,
  PermissionEntry,
  PermissionRequest,
  Session,
  ServerInfo,
  TextPart,
  ToolState,
} from '../lib/types';

export type ToastKind = 'info' | 'success' | 'error';

export interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
}

export interface DataState {
  lastSeq: number;
  server?: ServerInfo;
  sessions: Record<string, Session>;
  sessionOrder: string[];
  activeSessionId?: string;
  messages: Record<string, string[]>;
  messageById: Record<string, Message>;
  parts: Record<string, string[]>;
  partById: Record<string, Part>;
  permissions: PermissionEntry[];
  historyLoaded: Record<string, boolean>;
  sending: Record<string, boolean>;
  fileVersion: number;
  toasts: Toast[];
}

let toastSeq = 0;

export function toast(kind: ToastKind, text: string): Toast {
  toastSeq += 1;
  return { id: toastSeq, kind, text };
}

function withToast(state: DataState, kind: ToastKind, text: string): Partial<DataState> {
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

function upsertPart(state: DataState, part: Part): Partial<DataState> {
  const order = state.parts[part.message_id] ?? [];
  return {
    partById: { ...state.partById, [part.id]: part },
    parts: order.includes(part.id)
      ? state.parts
      : { ...state.parts, [part.message_id]: [...order, part.id] },
  };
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

function findMessage(state: DataState, messageId: string): Message | undefined {
  return state.messageById[messageId];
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
  const messageById = { ...state.messageById };
  for (const message of messages) {
    if (!messageById[message.id]) messageById[message.id] = message;
    if (!order.includes(message.id)) order.push(message.id);
  }

  const partById = { ...state.partById };
  const partOrders: Record<string, string[]> = {};
  for (const part of parts) {
    const known = partById[part.id];
    // Events append deltas; a history snapshot should not overwrite a longer
    // streaming text with the shorter persisted copy.
    if (
      !known ||
      (known.type === 'text' && part.type === 'text' && part.text.length > known.text.length)
    ) {
      partById[part.id] = part;
    }
    const list = partOrders[part.message_id] ?? state.parts[part.message_id] ?? [];
    if (!list.includes(part.id)) partOrders[part.message_id] = [...list, part.id];
  }

  return {
    messageById,
    messages: { ...state.messages, [sessionId]: order },
    partById,
    parts: { ...state.parts, ...partOrders },
  };
}

export function applyEvent(state: DataState, event: NiniEvent): Partial<DataState> | null {
  const data = rec(event.data);
  const sessionId = event.session ?? undefined;

  switch (event.type) {
    case 'server.hello': {
      const server: ServerInfo = {
        server_id: str(data.server_id, 'unknown'),
        name: typeof data.name === 'string' ? data.name : undefined,
        version: str(data.version, '0.0.0'),
        protocol: num(data.protocol, 1),
        workspace: typeof data.workspace === 'string' ? data.workspace : undefined,
        capabilities: Array.isArray(data.capabilities)
          ? data.capabilities.filter((item): item is string => typeof item === 'string')
          : undefined,
      };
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
      const session = parseSession(data.session, sessionId ?? '');
      if (!session) return null;
      const order = state.sessionOrder.includes(session.id)
        ? state.sessionOrder
        : [session.id, ...state.sessionOrder];
      return { sessions: { ...state.sessions, [session.id]: session }, sessionOrder: order };
    }

    case 'session.deleted': {
      const id = str(data.session_id, sessionId ?? '');
      if (!id) return null;
      const sessions = { ...state.sessions };
      delete sessions[id];
      return {
        sessions,
        sessionOrder: state.sessionOrder.filter((item) => item !== id),
        activeSessionId: state.activeSessionId === id ? undefined : state.activeSessionId,
      };
    }

    case 'message.created':
    case 'message.updated': {
      const message = parseMessage(data.message, sessionId ?? '');
      if (!message) return null;
      return upsertMessage(state, message);
    }

    case 'message.completed': {
      const messageId = str(data.message_id);
      const message = findMessage(state, messageId);
      if (!message) return null;
      const usage = rec(data.usage);
      const usageValue = {
        input_tokens: num(usage.input_tokens),
        output_tokens: num(usage.output_tokens),
      };
      const patch: Partial<DataState> = {
        ...upsertMessage(state, { ...message, status: 'completed', usage: usageValue }),
        sending: { ...state.sending, [message.session]: false },
      };
      Object.assign(
        patch,
        patchSession(state, message.session, {
          status: 'idle',
          updated_at: new Date().toISOString(),
        }),
      );
      return patch;
    }

    case 'part.updated': {
      const part = parsePart(data.part, str(data.message_id));
      if (!part) return null;
      return upsertPart(state, part);
    }

    case 'part.delta':
    case 'message.part.delta': {
      // §13: contract example had a typo `message.part.delta`; tolerate both.
      const messageId = str(data.message_id);
      const partId = str(data.part_id);
      const delta = str(data.delta);
      if (!partId || !delta) return null;
      const existing = state.partById[partId];
      if (!existing) {
        const part: TextPart = { id: partId, message_id: messageId, type: 'text', text: delta };
        return upsertPart(state, part);
      }
      if (existing.type !== 'text' && existing.type !== 'reasoning') return null;
      return {
        partById: { ...state.partById, [partId]: { ...existing, text: existing.text + delta } },
      };
    }

    case 'tool.call': {
      const messageId = str(data.message_id);
      const partId = str(data.part_id);
      if (!partId) return null;
      const tool = str(data.tool, 'tool');
      const existing = state.partById[partId];
      const prevState: ToolState =
        existing && existing.type === 'tool' ? existing.state : { status: 'running' };
      const nextState: ToolState = {
        ...prevState,
        status: 'running',
        input: data.input ?? prevState.input,
      };
      const part: Part = {
        id: partId,
        message_id: messageId,
        type: 'tool',
        tool,
        state: nextState,
      };
      return upsertPart(state, part);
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
      };
      const tool = existing && existing.type === 'tool' ? existing.tool : 'tool';
      return upsertPart(state, {
        id: partId,
        message_id: messageId || (existing?.message_id ?? ''),
        type: 'tool',
        tool,
        state: toolState,
      });
    }

    case 'permission.requested': {
      const request: PermissionRequest | null = parsePermission(data.request ?? data);
      if (!request) return null;
      if (state.permissions.some((entry) => entry.request.id === request.id)) return null;
      return { permissions: [...state.permissions, { request }] };
    }

    case 'permission.resolved': {
      const requestId = str(data.request_id);
      const entry = state.permissions.find((item) => item.request.id === requestId);
      if (!entry) return null;
      const decision = (str(data.decision, 'deny') === 'allow' ? 'allow' : 'deny') as Decision;
      const by = str(data.by, 'unknown');
      // Contract §21: `reason` says *why* the system decided (`timeout|client_lost|policy`).
      // A timeout is `by="system"` and must read 「系统超时拒绝」, not as a cli approval.
      const reason = str(data.reason) || undefined;
      const permissions = state.permissions.map((item) =>
        item.request.id === requestId
          ? { ...item, decision, by, reason, submitting: false }
          : item,
      );
      return {
        permissions,
        ...withToast(state, 'info', permissionRecordText(entry.request.title, by, decision, reason)),
      };
    }

    case 'file.changed':
      return { fileVersion: state.fileVersion + 1 };

    case 'error': {
      const code = str(data.code);
      const message = str(data.message, '未知错误');
      return withToast(
        state,
        code === 'aborted' ? 'info' : 'error',
        code === 'aborted' ? message : `${code || 'error'}: ${message}`,
      );
    }

    case 'pty.data':
    case 'pty.exit':
    case 'resync.required':
      return null;

    default:
      // Unknown event types must be ignored, never crash the client (contract §7).
      return null;
  }
}

export function pendingPermission(state: DataState): PermissionEntry | undefined {
  return state.permissions.find((entry) => !entry.decision);
}
