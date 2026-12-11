/**
 * Local rows → the phone's view model (pure, no storage, no network).
 *
 * The local database stores the protocol's own documents; the reducer renders
 * `Session` / `Message` / `Part` from `@nini/sdk-ts`. These mappers are the
 * **only** place the two shapes meet, so the local-first path paints exactly
 * what the network path paints (T647's rule on the Web side).
 *
 * Tolerant in one direction only:
 *
 *   - a row without an `id` / `created_at` / `updated_at` / a known `status` is
 *     **dropped**, not repaired. A fabricated `idle` row would render a session
 *     that cannot be opened, and a fabricated `updated_at` would move it in the
 *     list;
 *   - a bundle with a session row but **zero** messages is `null`, never an
 *     empty transcript: 「本地没有，需同步」 is `undefined`, and an empty
 *     conversation over a session that simply has not synced is the bug this
 *     rule exists to prevent.
 */

import type { SessionBundle } from '@nini/client-data';

import type { Message, Part, Session, SessionStatus } from '../api/types';

const SESSION_STATUSES: readonly SessionStatus[] = ['idle', 'running', 'error'];
const PART_TYPES: readonly Part['type'][] = ['text', 'tool', 'reasoning', 'file'];
const MESSAGE_ROLES: readonly Message['role'][] = ['user', 'assistant', 'system'];

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function isDeleted(row: Record<string, unknown>): boolean {
  return row.deleted === 1 || row.deleted === true;
}

/** One `sessions` document → the reducer's `Session`, or `null` when unusable. */
export function sessionFromLocalRow(input: unknown, fallbackId?: string): Session | null {
  const row = record(input);
  if (!row || isDeleted(row)) return null;
  const id = text(row.id) ?? text(fallbackId);
  const createdAt = text(row.created_at);
  const updatedAt = text(row.updated_at);
  const status = SESSION_STATUSES.find((value) => value === row.status);
  if (!id || !createdAt || !updatedAt || !status) return null;
  return {
    ...row,
    id,
    title: text(row.title) ?? '',
    cwd: text(row.cwd),
    model: text(row.model),
    status,
    created_at: createdAt,
    updated_at: updatedAt,
    // Contract §33 additive fields: absent means "a root session with no
    // short label", which is the same value a service that does not send them
    // produces. They are listed explicitly because the mobile `Session` type
    // requires them (not because the cache invents a hierarchy).
    parent_id: text(row.parent_id),
    kind: row.kind === 'subagent' ? 'subagent' : 'root',
    label: text(row.label),
  };
}

/** Every usable session row (tombstones and malformed rows dropped). */
export function sessionsFromLocalRows(
  rows: ReadonlyArray<unknown>,
): Session[] {
  const out: Session[] = [];
  for (const row of rows) {
    const session = sessionFromLocalRow(row);
    if (session) out.push(session);
  }
  return out;
}

function partFromLocalRow(input: unknown, messageId: string): Part | null {
  const row = record(input);
  if (!row || isDeleted(row)) return null;
  const id = text(row.id);
  const type = PART_TYPES.find((value) => value === row.type);
  if (!id || !type) return null;
  const part: Part = { ...row, id, message_id: text(row.message_id) ?? messageId, type };
  if (row.text !== undefined) part.text = text(row.text);
  return part;
}

export interface LocalHistory {
  session: Session | null;
  messages: Message[];
}

/**
 * One local bundle → the reducer's transcript, or `null` = 「本地没有正文，需同步」.
 *
 * Parts are attached to the message they name, in the order the storage adapter
 * already sorted them (`message_id, part_seq, id`). A part whose message was
 * dropped (tombstone / malformed) goes with it: rendering orphan content for a
 * message that is gone would show text in a conversation that no longer has it.
 */
export function historyFromLocalBundle(
  bundle: SessionBundle,
  sessionId: string,
): LocalHistory | null {
  const seen = new Set<string>();
  const messages: Message[] = [];
  for (const row of bundle.messages ?? []) {
    const source = record(row);
    if (!source || isDeleted(source)) continue;
    const id = text(source.id);
    const role = MESSAGE_ROLES.find((value) => value === source.role);
    const createdAt = text(source.created_at);
    if (!id || !role || !createdAt || seen.has(id)) continue;
    seen.add(id);
    messages.push({
      ...source,
      id,
      session: text(source.session) ?? text(source.session_id) ?? sessionId,
      role,
      created_at: createdAt,
      parts: [],
    });
  }
  if (messages.length === 0) return null;
  const byId = new Map(messages.map((message) => [message.id, message]));
  for (const row of bundle.parts ?? []) {
    const source = record(row);
    if (!source) continue;
    const messageId = text(source.message_id);
    const target = messageId ? byId.get(messageId) : undefined;
    if (!target) continue;
    const part = partFromLocalRow(source, target.id);
    if (part) target.parts?.push(part);
  }
  return {
    session: bundle.session ? sessionFromLocalRow(bundle.session, sessionId) : null,
    messages,
  };
}

/**
 * The documents a network read is back-filled as.
 *
 * `session_id` is written next to the wire's `session` because the storage's
 * per-session scans filter on `session_id`; a back-filled row without it would
 * be written and then never read back.
 */
export function localWriteDocs(input: {
  session?: Session | null;
  messages: ReadonlyArray<Message>;
}): {
  session?: Record<string, unknown> | null;
  messages: Array<Record<string, unknown>>;
  parts: Array<Record<string, unknown>>;
} {
  const sessionId = input.session?.id ?? input.messages[0]?.session ?? '';
  const messages: Array<Record<string, unknown>> = [];
  const parts: Array<Record<string, unknown>> = [];
  for (const message of input.messages) {
    const { parts: messageParts, ...rest } = message;
    messages.push({ ...rest, id: message.id, session_id: message.session || sessionId });
    for (const part of messageParts ?? []) {
      parts.push({
        ...part,
        id: part.id,
        message_id: part.message_id || message.id,
        ...(sessionId ? { session_id: sessionId } : {}),
      });
    }
  }
  return { ...(input.session ? { session: { ...input.session } } : {}), messages, parts };
}
