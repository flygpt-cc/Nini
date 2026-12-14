/**
 * T626 / requirements §14.14 — local-first echo, source of truth, visible
 * rollback.
 *
 * A prompt is painted in the transcript the same frame the user hits send
 * (`local:<uuid>`, status `sending`), before any network call. The ack renames
 * that row to the server id (`sent`), the first server frame marks it `synced`,
 * and a failed request keeps the row as `failed` so the user can answer
 * 「这条到底发出去了没有」. All of it is pure bookkeeping over the message maps
 * (no zustand, no DOM) so the state machine is testable in node.
 *
 * Five states, one direction (the retry edge is the only loop):
 *
 * ```
 * sending ──ack──> sent ──server frame──> synced
 *    ├── network/timeout ──> failed ──retry──> sending
 *    └── 4xx / session gone ──> rejected (row removed, draft restored)
 * ```
 */

import type { Message, NiniEvent, Part } from '../lib/types';
import { parseMessage, parsePart, rec, str } from '../lib/parse';
import type { AttachmentState, PromptAttachment } from '../lib/upload';
import { optimisticPartId } from './events';

export type OutboundStatus = 'sending' | 'sent' | 'synced' | 'failed' | 'rejected';

/** A local row still `sending` after this long says 「仍在发送」 out loud. */
export const OUTBOUND_STALE_AFTER_MS = 5_000;

/** Server ids never look like this; the ack renames the row away. */
export const LOCAL_MESSAGE_PREFIX = 'local:';

export function newLocalMessageId(uuid: string): string {
  return `${LOCAL_MESSAGE_PREFIX}${uuid}`;
}

/** One prompt this tab sent, keyed by the id currently shown in the transcript. */
export interface OutboundMessage {
  /** Visible message id: `local:<uuid>` until the ack, then the server id. */
  id: string;
  /** Stable local key; survives the ack rename (retry bookkeeping). */
  localId: string;
  session: string;
  text: string;
  attachments?: PromptAttachment[];
  status: OutboundStatus;
  /**
   * The idempotency key of the logical message (§14.14 「幂等」): every retry
   * replays this exact value, so the service answers with the original
   * `message_id` instead of writing a second row.
   */
  clientRequestId: string;
  created_at: string;
  /** ms epoch of the last status write. */
  updatedAt: number;
  /** `sending` past {@link OUTBOUND_STALE_AFTER_MS}: rendered as 「仍在发送」. */
  stale?: boolean;
  /** Set by the ack; equal to `id` afterwards. */
  serverId?: string;
  /** Readable failure line, kept on the row so a retry can explain itself. */
  error?: string;
}

/** A local optimistic row the server contradicted; the count is `mismatchCount`. */
export interface OutboundMismatch {
  messageId: string;
  session: string;
  kind: 'text' | 'session' | 'duplicate';
  /** What this tab showed. */
  expected?: string;
  /** What the server actually said. */
  actual?: string;
  at: number;
}

/** The store slices these helpers read and patch. */
export interface OutboundSlice {
  messages: Record<string, string[]>;
  messageById: Record<string, Message>;
  parts: Record<string, string[]>;
  partById: Record<string, Part>;
  outbound: Record<string, OutboundMessage>;
  mismatches: Record<string, OutboundMismatch>;
  mismatchCount: number;
}

/** A frame reduced to what reconciliation needs (no seq/data plumbing). */
export interface IncomingFrame {
  /** `message.created` / `message.updated` id. */
  messageId?: string;
  session?: string;
  /** A complete part snapshot (`part.updated`). */
  part?: Part;
}

/** `{id, name, mime, …}` from a staged attachment — the `file` part payload. */
export function attachmentState(attachment: PromptAttachment): AttachmentState {
  const state: AttachmentState = {};
  if (typeof attachment.id === 'string') state.id = attachment.id;
  if (typeof attachment.name === 'string') state.name = attachment.name;
  if (typeof attachment.mime === 'string') state.mime = attachment.mime;
  if (typeof attachment.size === 'number') state.size = attachment.size;
  if (typeof attachment.sha256 === 'string') state.sha256 = attachment.sha256;
  if (typeof attachment.width === 'number') state.width = attachment.width;
  if (typeof attachment.height === 'number') state.height = attachment.height;
  if (typeof attachment.data === 'string') state.data = attachment.data;
  return state;
}

/** Optimistic (`local`) file part id; the server's own part supersedes it. */
export function outboundFilePartId(messageId: string, index: number): string {
  return `${messageId}:a${index}`;
}

/** One document the local database materialises before the send. */
export interface OutboundLocalRow {
  store: 'messages' | 'parts';
  doc: Record<string, unknown>;
}

/**
 * Slice 2 (local write path): the optimistic message + parts, as the local
 * database's own documents (`session_id`, not `session`).
 *
 * The temporary id is `entry.id` (`local:<uuid>`); `ackWrite` removes exactly
 * these rows when the server names the message, so one send can never leave a
 * second row behind. `session_id` is carried because the local read path filters
 * per session.
 */
export function outboundLocalRows(entry: OutboundMessage): OutboundLocalRow[] {
  const rows: OutboundLocalRow[] = [
    {
      store: 'messages',
      doc: {
        id: entry.id,
        session_id: entry.session,
        role: 'user',
        created_at: entry.created_at,
        status: 'completed',
        parts: null,
      },
    },
  ];
  if (entry.text) {
    rows.push({
      store: 'parts',
      doc: {
        id: optimisticPartId(entry.id),
        message_id: entry.id,
        session_id: entry.session,
        type: 'text',
        text: entry.text,
      },
    });
  }
  (entry.attachments ?? []).forEach((attachment, index) => {
    rows.push({
      store: 'parts',
      doc: {
        id: outboundFilePartId(entry.id, index),
        message_id: entry.id,
        session_id: entry.session,
        type: 'file',
        state: attachmentState(attachment),
      },
    });
  });
  return rows;
}

export interface CreateOutboundInput {
  id: string;
  session: string;
  text: string;
  clientRequestId: string;
  /** ms epoch (injected so tests never depend on the wall clock). */
  now: number;
  attachments?: PromptAttachment[];
}

export function createOutboundMessage(input: CreateOutboundInput): OutboundMessage {
  return {
    id: input.id,
    localId: input.id,
    session: input.session,
    text: input.text,
    ...(input.attachments && input.attachments.length > 0
      ? { attachments: input.attachments }
      : {}),
    status: 'sending',
    clientRequestId: input.clientRequestId,
    created_at: new Date(input.now).toISOString(),
    updatedAt: input.now,
  };
}

/**
 * Paint the row: order, message, text part and one `file` part per attachment.
 * Nothing here waits for the network — that is the whole point of T626.
 */
export function insertOutboundRow(
  state: OutboundSlice,
  entry: OutboundMessage,
): Partial<OutboundSlice> {
  if (state.messageById[entry.id]) return {};
  const order = state.messages[entry.session] ?? [];
  const partIds: string[] = [];
  const partById: Record<string, Part> = { ...state.partById };
  if (entry.text) {
    const textPartId = optimisticPartId(entry.id);
    partById[textPartId] = { id: textPartId, message_id: entry.id, type: 'text', text: entry.text };
    partIds.push(textPartId);
  }
  (entry.attachments ?? []).forEach((attachment, index) => {
    const partId = outboundFilePartId(entry.id, index);
    partById[partId] = {
      id: partId,
      message_id: entry.id,
      type: 'file',
      state: attachmentState(attachment),
    };
    partIds.push(partId);
  });
  return {
    messages: order.includes(entry.id)
      ? state.messages
      : { ...state.messages, [entry.session]: [...order, entry.id] },
    messageById: {
      ...state.messageById,
      [entry.id]: {
        id: entry.id,
        session: entry.session,
        role: 'user',
        created_at: entry.created_at,
        status: 'completed',
        parts: null,
      },
    },
    parts: partIds.length > 0 ? { ...state.parts, [entry.id]: partIds } : state.parts,
    partById,
    outbound: { ...state.outbound, [entry.id]: entry },
  };
}

/** Status write; `null` when the row is gone (a late timer must not resurrect it). */
export function updateOutboundRow(
  state: OutboundSlice,
  id: string,
  patch: Partial<Omit<OutboundMessage, 'id' | 'localId'>>,
  now: number,
): Partial<OutboundSlice> | null {
  const entry = state.outbound[id];
  if (!entry) return null;
  return {
    outbound: { ...state.outbound, [id]: { ...entry, ...patch, updatedAt: now } },
  };
}

/** Delete the row everywhere it is referenced (order, message, parts, state). */
export function removeOutboundRow(
  state: OutboundSlice,
  id: string,
): Partial<OutboundSlice> {
  const message = state.messageById[id];
  const session = message?.session;
  const messages = session
    ? { ...state.messages, [session]: (state.messages[session] ?? []).filter((item) => item !== id) }
    : state.messages;
  const messageById = { ...state.messageById };
  delete messageById[id];
  const partIds = state.parts[id] ?? [];
  const partById = { ...state.partById };
  for (const partId of partIds) delete partById[partId];
  const parts = { ...state.parts };
  delete parts[id];
  const outbound = { ...state.outbound };
  delete outbound[id];
  return { messages, messageById, parts, partById, outbound };
}

export interface RenameOutboundResult {
  patch: Partial<OutboundSlice>;
  /** The local row existed (an ack with no local row is a defensive fallback). */
  renamed: boolean;
  /** The server row already existed: the local duplicate was dropped. */
  collided: boolean;
}

/**
 * The ack rename: one message, one id. The local key disappears from **every**
 * map it was in (`messages` order, `messageById`, `parts`, `partById`,
 * `outbound`), so the row cannot render twice. `data` is merged onto the server
 * row (steer chips) when it already landed.
 *
 * Collision (the `message.created` frame beat the HTTP ack): the local row is
 * dropped, the server row is truth, and the state becomes `synced` — the server
 * row may already carry parts this tab lacks.
 */
export function renameOutboundRow(
  state: OutboundSlice,
  localId: string,
  serverId: string,
  now: number,
  data?: Message['data'],
): RenameOutboundResult {
  const entry = state.outbound[localId];
  const localMessage = state.messageById[localId];
  if (!entry && !localMessage) return { patch: {}, renamed: false, collided: false };
  const carried: OutboundMessage = entry ?? {
    id: localId,
    localId,
    session: localMessage?.session ?? '',
    text: '',
    status: 'sending',
    clientRequestId: '',
    created_at: localMessage?.created_at ?? new Date(now).toISOString(),
    updatedAt: now,
  };
  const existing = state.messageById[serverId];
  if (existing) {
    const cleared = removeOutboundRow(state, localId);
    let parts = cleared.parts ?? state.parts;
    let partById = cleared.partById ?? state.partById;
    // T1223: the ack can land between `message.created` and `part.updated`, so
    // the server row has no parts yet. Carry the optimistic parts under the
    // server id so the bubble never blanks; the real part later supersedes the
    // placeholder (`withoutSupersededPlaceholder`). If the server row already
    // has parts, they are truth and the local ones are dropped.
    if ((state.parts[serverId] ?? []).length === 0) {
      const carriedPartIds = state.parts[localId] ?? [];
      if (carriedPartIds.length > 0) {
        const renamed: string[] = [];
        const nextById = { ...partById };
        for (const partId of carriedPartIds) {
          const nextId = partId.startsWith(`${localId}:`)
            ? `${serverId}${partId.slice(localId.length)}`
            : partId;
          const part = state.partById[partId];
          if (part) nextById[nextId] = { ...part, id: nextId, message_id: serverId };
          renamed.push(nextId);
        }
        parts = { ...parts, [serverId]: renamed };
        partById = nextById;
      }
    }
    return {
      patch: {
        ...cleared,
        parts,
        partById,
        messageById: {
          ...(cleared.messageById ?? state.messageById),
          [serverId]: data ? { ...existing, data: { ...existing.data, ...data } } : existing,
        },
        outbound: {
          ...(cleared.outbound ?? state.outbound),
          [serverId]: {
            ...carried,
            id: serverId,
            serverId,
            status: 'synced',
            updatedAt: now,
            stale: false,
          },
        },
      },
      renamed: true,
      collided: true,
    };
  }

  const session = localMessage?.session ?? carried.session;
  const order = (state.messages[session] ?? []).map((id) => (id === localId ? serverId : id));
  const deduped = order.filter((id, index) => index === order.indexOf(id));
  const partIds = state.parts[localId] ?? [];
  const parts = { ...state.parts };
  delete parts[localId];
  const partById = { ...state.partById };
  const renamedPartIds = partIds.map((partId) => {
    const nextId = partId.startsWith(`${localId}:`)
      ? `${serverId}${partId.slice(localId.length)}`
      : partId;
    const part = partById[partId];
    if (part) {
      delete partById[partId];
      partById[nextId] = { ...part, id: nextId, message_id: serverId };
    }
    return nextId;
  });
  if (renamedPartIds.length > 0) parts[serverId] = renamedPartIds;
  const messageById = { ...state.messageById };
  delete messageById[localId];
  messageById[serverId] = {
    ...(localMessage ?? {
      id: serverId,
      session,
      role: 'user' as const,
      created_at: carried.created_at,
      status: 'completed' as const,
      parts: null,
    }),
    id: serverId,
    ...(data ? { data: { ...localMessage?.data, ...data } } : {}),
  };
  const outbound = { ...state.outbound };
  delete outbound[localId];
  outbound[serverId] = {
    ...carried,
    id: serverId,
    serverId,
    status: 'sent',
    updatedAt: now,
    stale: false,
  };
  return {
    patch: { messages: { ...state.messages, [session]: deduped }, messageById, parts, partById, outbound },
    renamed: true,
    collided: false,
  };
}

/**
 * A snapshot rebuild wipes every map; rows the server does not know yet
 * (`failed`, in-flight `sending`) are still this tab's promises to the user and
 * must not vanish. Called right after `mergeHistory` on a rebuild.
 */
export function restoreOutboundRows(state: OutboundSlice): Partial<OutboundSlice> {
  let next: OutboundSlice = state;
  let changed = false;
  for (const entry of Object.values(state.outbound)) {
    if (entry.status === 'rejected' || entry.status === 'synced') continue;
    if (next.messageById[entry.id]) continue;
    // `insertOutboundRow` keeps the entry's real status (`failed` stays failed).
    next = { ...next, ...insertOutboundRow(next, entry) };
    changed = true;
  }
  if (!changed) return {};
  return {
    messages: next.messages,
    messageById: next.messageById,
    parts: next.parts,
    partById: next.partById,
  };
}

/** `chat.send.*` copy for the row's current state (pure; asserted in tests). */
export function outboundCopyKey(entry: Pick<OutboundMessage, 'status' | 'stale'>): string {
  if (entry.status === 'sending') return entry.stale ? 'chat.send.slow' : 'chat.send.sending';
  return `chat.send.${entry.status}`;
}

/** The reconciliation half of the flush: what the server just said about a row. */
export function incomingFrames(events: NiniEvent[]): IncomingFrame[] {
  const frames: IncomingFrame[] = [];
  for (const event of events) {
    const data = rec(event.data);
    if (event.type === 'message.created' || event.type === 'message.updated') {
      const message = parseMessage(data.message, str(event.session) ?? '');
      if (message) frames.push({ messageId: message.id, session: message.session });
      continue;
    }
    if (event.type === 'part.updated') {
      const part = parsePart(data.part, str(data.message_id));
      if (part) frames.push({ part });
    }
  }
  return frames;
}

/**
 * Fold the server's frames into the outbound slice:
 *
 * - a frame for a `sent` row proves delivery → `synced`;
 * - a complete text part whose body differs from what this tab painted is a
 *   **mismatch** (recorded + counted), and the server copy still wins — the
 *   store keeps applying the event, we only record the disagreement;
 * - a real `file` part supersedes the optimistic attachment placeholders of the
 *   same message (one image, not two).
 */
export function reconcileIncoming(
  state: OutboundSlice,
  frames: IncomingFrame[],
  now: number,
): Partial<OutboundSlice> | null {
  let outbound = state.outbound;
  let mismatches = state.mismatches;
  let mismatchCount = state.mismatchCount;
  let parts = state.parts;
  let partById = state.partById;
  let changed = false;

  const noteMismatch = (
    messageId: string,
    session: string,
    kind: OutboundMismatch['kind'],
    expected?: string,
    actual?: string,
  ): void => {
    mismatches = {
      ...mismatches,
      [`${messageId}:${kind}`]: { messageId, session, kind, expected, actual, at: now },
    };
    mismatchCount += 1;
    changed = true;
  };

  for (const frame of frames) {
    if (frame.messageId) {
      const entry = outbound[frame.messageId];
      if (entry) {
        if (frame.session && entry.session && frame.session !== entry.session) {
          noteMismatch(entry.id, entry.session, 'session', entry.session, frame.session);
        }
        if (entry.status === 'sent') {
          outbound = { ...outbound, [entry.id]: { ...entry, status: 'synced', updatedAt: now } };
          changed = true;
        }
      }
    }
    const part = frame.part;
    if (!part) continue;
    const entry = outbound[part.message_id];
    if (!entry) continue;
    if (part.type === 'text' && part.text.length > 0 && entry.text && part.text !== entry.text) {
      noteMismatch(entry.id, entry.session, 'text', entry.text, part.text);
    }
    if (part.type === 'file') {
      const localIds = (parts[part.message_id] ?? []).filter((id) => /:a\d+$/.test(id));
      if (localIds.length > 0) {
        const nextById = { ...partById };
        for (const id of localIds) delete nextById[id];
        parts = {
          ...parts,
          [part.message_id]: (parts[part.message_id] ?? []).filter((id) => !localIds.includes(id)),
        };
        partById = nextById;
        changed = true;
      }
    }
  }
  if (!changed) return null;
  return { outbound, mismatches, mismatchCount, parts, partById };
}
