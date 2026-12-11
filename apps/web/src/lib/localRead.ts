/**
 * Local read path — turning local database rows into the console's view model.
 *
 * The local layer (`@nini/client-data` → `nini-client-<accountKey>`) stores the
 * protocol's own document shapes; the console renders `Session` / `Message` /
 * `Part` (see `./types.ts`). Both directions live here, pure, so the store only
 * has to call three functions and a node test can exercise them without a
 * browser or a database:
 *
 *   - `localSessionRowsToList` — rows → the sidebar's `sessions` + order +
 *     `pinnedIds` (contract §32: pinned block first, then `updated_at DESC`).
 *   - `localBundleToHistory` — one bundle → `Message[]` / `Part[]`, parsed with
 *     the **same** tolerant parsers the network path uses (`./parse.ts`), so a
 *     locally stored row and a freshly fetched one render identically.
 *   - `historyToLocalWrite` — the other direction: what the store just fetched
 *     from the service, as documents the local layer may back-fill.
 *
 * Nothing here decides *whether* to read locally — that is the switch in
 * `./localTap.ts` — and nothing here sends a request. The back-fill is a local
 * write only; the service remains the single writer of user intent.
 */

import { parseMessage, parsePart, parseSession } from './parse';
import { comparePinned, pinIdsOf, pinnedAtOf } from './sessionPin';
import type { Message, Part, Session } from './types';

export interface LocalSessionList {
  sessions: Session[];
  /** Contract §32 pin block (`pinned_at DESC`), ids only. */
  pinnedIds: string[];
  /** Sidebar order: pin block first, then `updated_at DESC, id`. */
  order: string[];
}

/** `updated_at` newest first; id breaks ties (a total order). */
function compareUpdated(a: Session, b: Session): number {
  if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Local `sessions` rows → the sidebar lists.
 *
 * Unparseable rows are dropped rather than rendered as 「未命名会话」 with a
 * fabricated id: a row without an `id` cannot be opened and would only add a
 * dead row to the list on every refresh.
 */
export function localSessionRowsToList(
  rows: ReadonlyArray<Record<string, unknown>>,
): LocalSessionList {
  const parsed: Session[] = [];
  for (const row of rows) {
    if (row && typeof row === 'object' && (row as { deleted?: unknown }).deleted === 1) continue;
    const session = parseSession(row);
    if (session) parsed.push(session);
  }
  const pinned = [...parsed.filter((row) => pinnedAtOf(row) !== null)].sort(comparePinned);
  const timeline = parsed.filter((row) => pinnedAtOf(row) === null).sort(compareUpdated);
  return {
    sessions: [...pinned, ...timeline],
    pinnedIds: pinIdsOf(pinned),
    order: [...pinned, ...timeline].map((row) => row.id),
  };
}

export interface LocalHistory {
  messages: Message[];
  parts: Part[];
}

/**
 * One local bundle → `Message[]` / `Part[]` in transcript order.
 *
 * Order comes from the bundle (the storage adapter already sorted `messages` by
 * `(created_at, id)` and `parts` by the part identity), and parts are attached
 * to the message they name. A part whose message was filtered out (tombstone) is
 * dropped with it — rendering it would show content for a message that is gone.
 */
export function localBundleToHistory(
  bundle: {
    messages?: ReadonlyArray<Record<string, unknown>>;
    parts?: ReadonlyArray<Record<string, unknown>>;
  },
  sessionId: string,
): LocalHistory {
  const messages: Message[] = [];
  const seen = new Set<string>();
  for (const row of bundle.messages ?? []) {
    if (row && typeof row === 'object' && (row as { deleted?: unknown }).deleted === 1) continue;
    const message = parseMessage(row, sessionId);
    if (!message || seen.has(message.id)) continue;
    seen.add(message.id);
    messages.push(message);
  }
  const parts: Part[] = [];
  for (const row of bundle.parts ?? []) {
    if (row && typeof row === 'object' && (row as { deleted?: unknown }).deleted === 1) continue;
    const part = parsePart(row);
    if (!part || !seen.has(part.message_id)) continue;
    parts.push(part);
  }
  return { messages, parts };
}

/** A network bundle, as the documents the local layer back-fills. */
export interface LocalWriteDocs {
  session?: Record<string, unknown> | null;
  messages: Array<Record<string, unknown>>;
  parts: Array<Record<string, unknown>>;
}

/**
 * The store's view model → local documents (`session_id`, not `session`).
 *
 * `readSessions`/`readSession` in the package filter by `session_id`, so a
 * back-filled row must carry it; the console's `Message` uses `session`. Both
 * are kept on the document so a session scan and a per-session scan agree.
 */
export function historyToLocalWrite(input: {
  session?: Session | null;
  messages: ReadonlyArray<Message>;
  parts: ReadonlyArray<Part>;
}): LocalWriteDocs {
  const sessionId = input.session?.id ?? input.messages[0]?.session ?? '';
  return {
    ...(input.session ? { session: { ...input.session } } : {}),
    messages: input.messages.map((message) => ({
      ...message,
      id: message.id,
      session_id: message.session || sessionId,
    })),
    parts: input.parts.map((part) => ({
      ...part,
      message_id: part.message_id,
      ...(sessionId ? { session_id: sessionId } : {}),
      // A part's `parts` row is keyed by id; keep it explicit for the storage.
      id: part.id,
    })),
  };
}
