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

/**
 * T1228: an echo (`local:<uuid>`) that the service persisted without ever
 * returning its ack (lost HTTP response, or a snapshot rebuild) has no id link
 * to its server row — the wire carries no `client_request_id` on `Message` /
 * `message.created` / snapshots. The only safe client-side link is the prompt
 * itself: same session, exact same text, and both `created_at` stamps inside
 * this window. Wide enough for a slow request plus client/server clock skew,
 * narrow enough that yesterday's identical prompt is never claimed.
 */
export const OUTBOUND_FOLD_WINDOW_MS = 5 * 60_000;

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
  /** T1228: the local echo (`local:<uuid>`) this server row absorbed without an ack. */
  foldedFrom?: string;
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
  /** `Message.content` carried by the frame (the core runtime puts the prompt text here). */
  content?: string;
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

/** The text of a server user message from its text parts (or embedded snapshot parts). */
function messageText(state: OutboundSlice, messageId: string): string {
  const fromParts = (state.parts[messageId] ?? [])
    .map((partId) => state.partById[partId])
    .filter((part): part is Part => Boolean(part) && part.type === 'text')
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('');
  if (fromParts.length > 0) return fromParts;
  return (state.messageById[messageId]?.parts ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('');
}

function parseStampMs(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * T1228: move the local echo's visible row onto the server row that already
 * owns it (same message, now one id). Mirrors the ack collision branch of
 * {@link renameOutboundRow}: the local key leaves every map, the server row
 * stays, and when the server row has no parts yet (`message.created` landed
 * ahead of `part.updated`) the optimistic parts are carried under the server
 * id so the bubble never blanks.
 */
function foldEchoOntoServer(
  working: OutboundSlice,
  entry: OutboundMessage,
  serverId: string,
  now: number,
): OutboundSlice {
  const localPartIds = working.parts[entry.id] ?? [];
  const cleared = removeOutboundRow(working, entry.id);
  const next: OutboundSlice = { ...working, ...cleared };
  if ((next.parts[serverId] ?? []).length === 0 && localPartIds.length > 0) {
    const renamed: string[] = [];
    const partById = { ...next.partById };
    for (const partId of localPartIds) {
      const nextId = partId.startsWith(`${entry.id}:`)
        ? `${serverId}${partId.slice(entry.id.length)}`
        : partId;
      const part = working.partById[partId];
      if (part) partById[nextId] = { ...part, id: nextId, message_id: serverId };
      renamed.push(nextId);
    }
    next.parts = { ...next.parts, [serverId]: renamed };
    next.partById = partById;
  }
  const folded: OutboundMessage = {
    ...entry,
    id: serverId,
    serverId,
    status: 'synced',
    stale: false,
    updatedAt: now,
    foldedFrom: entry.id,
  };
  delete folded.error;
  next.outbound = { ...next.outbound, [serverId]: folded };
  return next;
}

/**
 * Fold every local echo (`local:<uuid>`, `sending` / `failed`) that matches one
 * of `candidates` — server rows that are new enough to claim it. A match is:
 * same session, same role (`user`), exact same prompt text, and both
 * `created_at` stamps inside {@link OUTBOUND_FOLD_WINDOW_MS}. One server row
 * claims at most one echo, and the closest timestamp wins.
 *
 * `text` comes from the live frame's `content` (when the runtime sent it) or
 * from the message's text part (snapshot / `part.updated`). Returns `null` when
 * nothing folded.
 */
function foldLocalEchoes(
  state: OutboundSlice,
  candidates: Array<{ id: string; content?: string }>,
  now: number,
): { patch: Partial<OutboundSlice>; count: number } | null {
  const locals = Object.values(state.outbound)
    .filter(
      (entry) =>
        entry.id.startsWith(LOCAL_MESSAGE_PREFIX) &&
        (entry.status === 'sending' || entry.status === 'failed') &&
        entry.text.length > 0,
    )
    .map((entry) => ({ entry, at: parseStampMs(entry.created_at) }))
    .filter((item): item is { entry: OutboundMessage; at: number } => item.at !== null)
    .sort((left, right) => left.at - right.at);
  if (locals.length === 0) return null;

  const servers: Array<{ id: string; session: string; text: string; at: number }> = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    if (candidate.id.startsWith(LOCAL_MESSAGE_PREFIX)) continue;
    if (state.outbound[candidate.id]) continue;
    const message = state.messageById[candidate.id];
    if (!message || message.role !== 'user') continue;
    const text = candidate.content && candidate.content.length > 0
      ? candidate.content
      : messageText(state, candidate.id);
    const at = parseStampMs(message.created_at);
    if (!text || at === null) continue;
    servers.push({ id: candidate.id, session: message.session, text, at });
  }
  if (servers.length === 0) return null;

  const claimed = new Set<string>();
  let working = state;
  let count = 0;
  for (const { entry, at } of locals) {
    let best: (typeof servers)[number] | null = null;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const server of servers) {
      if (claimed.has(server.id)) continue;
      if (server.session !== entry.session) continue;
      if (server.text !== entry.text) continue;
      const delta = Math.abs(server.at - at);
      if (delta > OUTBOUND_FOLD_WINDOW_MS) continue;
      if (delta < bestDelta) {
        bestDelta = delta;
        best = server;
      }
    }
    if (!best) continue;
    claimed.add(best.id);
    working = foldEchoOntoServer(working, entry, best.id, now);
    count += 1;
  }
  if (count === 0) return null;
  return {
    patch: {
      messages: working.messages,
      messageById: working.messageById,
      parts: working.parts,
      partById: working.partById,
      outbound: working.outbound,
    },
    count,
  };
}

/**
 * A snapshot rebuild wipes every map; rows the server does not know yet
 * (`failed`, in-flight `sending`) are still this tab's promises to the user and
 * must not vanish. Called right after `mergeHistory` on a rebuild.
 *
 * T1228: a row the snapshot *does* know must not come back as a second bubble.
 * Before reinserting, fold echoes that match a snapshot row (same session,
 * text and time window) onto the server row; a `sending` echo therefore stays
 * `sending` only when the snapshot does not carry it (still in flight / not
 * persisted) and settles to `synced` when it does. `failed` echoes follow the
 * same rule. `OUTBOUND_FOLD_WINDOW_MS` documents the link.
 */
export function restoreOutboundRows(
  state: OutboundSlice,
  now = Date.now(),
): Partial<OutboundSlice> {
  const folded = foldLocalEchoes(
    state,
    Object.keys(state.messageById).map((id) => ({ id })),
    now,
  );
  let next: OutboundSlice = folded ? { ...state, ...folded.patch } : state;
  let changed = folded !== null;
  for (const entry of Object.values(next.outbound)) {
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
    outbound: next.outbound,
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
      if (message) {
        // The core runtime puts the user prompt text on `content`; the stub
        // only sends it on the following `part.updated`. Carry it when present
        // so a failed echo can fold on `message.created` itself (T1228).
        const content = str(rec(data.message).content);
        frames.push({
          messageId: message.id,
          session: message.session,
          ...(content ? { content } : {}),
        });
      }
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
  // T1228: the frame can name a server row this tab never got an ack for — a
  // `failed` echo (network failure but the service stored it) or a still
  // `sending` echo whose ack died. Fold it onto the server row (same session,
  // text, time window) so both never render side by side.
  const candidates: Array<{ id: string; content?: string }> = [];
  for (const frame of frames) {
    if (frame.messageId) {
      candidates.push({
        id: frame.messageId,
        ...(frame.content ? { content: frame.content } : {}),
      });
    }
    if (frame.part?.message_id) candidates.push({ id: frame.part.message_id });
  }
  const working: OutboundSlice = { ...state, outbound, parts, partById };
  const folded = foldLocalEchoes(working, candidates, now);
  if (folded) {
    const patch = folded.patch;
    return {
      outbound: patch.outbound ?? outbound,
      mismatches,
      mismatchCount,
      parts: patch.parts ?? parts,
      partById: patch.partById ?? partById,
      messages: patch.messages ?? state.messages,
      messageById: patch.messageById ?? state.messageById,
    };
  }
  if (!changed) return null;
  return { outbound, mismatches, mismatchCount, parts, partById };
}
