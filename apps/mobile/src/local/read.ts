/**
 * Local-first session reads (the phone's T647 seam).
 *
 * Three rules, copied deliberately from the Web read path because they are the
 * ones that make "local first" safe rather than merely fast:
 *
 *   1. **Hit means a renderable transcript, not a row.** A session row without
 *      messages (written by a list back-fill, or an interrupted sync) is a
 *      **miss**: the caller must go to the network. `undefined` is never turned
 *      into `{ messages: [] }`.
 *   2. **The miss decides; this module does not fetch.** `readLocalSession`
 *      answers `null` and the caller owns the request — the same shape as the
 *      package's `LocalWebLayer.readSession`, so there is one place (the store)
 *      that knows what "network fallback" means.
 *   3. **Back-fill is best-effort and never masks the read.** A failed local
 *      write is a warning: the user already has their data from the service,
 *      and the next open simply reads the network again.
 *
 * The layer is a narrow `Pick` of the seam so a test can pass a four-line fake
 * and this module still cannot reach any other storage method.
 */

import type { SessionBundle } from '@nini/client-data';

import type { MobileLocalSeam } from './seam';
import { historyFromLocalBundle, localWriteDocs, type LocalHistory } from './view';
import { sessionBelongsToAgent } from '../api/session-agent';
import type { Message, Session } from '../api/types';

/** The calls this module needs from the seam (never the whole storage). */
export type LocalReadLayer = Pick<MobileLocalSeam, 'readSession' | 'writeSession' | 'readSessions'>;

export interface LocalFirstDeps {
  layer: LocalReadLayer | null;
  warn?: (message: string, detail?: unknown) => void;
}

export interface LocalSessionHit {
  bundle: SessionBundle;
  history: LocalHistory;
}

/**
 * One session from the local database, or `null` = 「本地没有，需同步网络」.
 *
 * Never throws: an unavailable layer or a storage error is a miss (the network
 * path is always a correct answer), not a reason to fail the screen.
 */
export async function readLocalSession(
  deps: LocalFirstDeps,
  sessionId: string,
): Promise<LocalSessionHit | null> {
  if (!deps.layer || !sessionId) return null;
  let bundle: SessionBundle | undefined;
  try {
    bundle = await deps.layer.readSession(sessionId);
  } catch (error) {
    deps.warn?.('[nini-local] local read failed; falling back to the network', error);
    return null;
  }
  if (!bundle) return null;
  const history = historyFromLocalBundle(bundle, sessionId);
  // A row with no transcript is a summary, not a session that can be shown.
  if (!history) return null;
  return { bundle, history };
}

/**
 * Write what the network just returned back into the local database.
 *
 * Returns the number of rows the layer wrote (0 when the layer is off). Never
 * throws — the caller has already rendered the network answer.
 */
export async function backfillLocalSession(
  deps: LocalFirstDeps,
  input: { session?: Session | null; messages: ReadonlyArray<Message> },
): Promise<number> {
  if (!deps.layer) return 0;
  if (input.messages.length === 0) return 0;
  try {
    return await deps.layer.writeSession(localWriteDocs(input));
  } catch (error) {
    deps.warn?.('[nini-local] back-fill failed; the next open will read the network', error);
    return 0;
  }
}

/**
 * The session list's local half: every usable row, tombstones dropped.
 *
 * The caller merges these with the network page (the network is authoritative
 * for `updated_at` / `pinned_at`); this function only decides which rows are
 * renderable at all.
 *
 * T754: `options.agentId` narrows that half to one agent, so the cold-start
 * seed can paint the list the `?agent=` scope is actually going to show. With
 * no `agentId` the answer is the same array (no copy, same order), i.e. every
 * other caller keeps today's result byte for byte.
 */
export async function readLocalSessionRows(
  deps: LocalFirstDeps,
  options?: { agentId?: string | null },
): Promise<Array<Record<string, unknown>>> {
  if (!deps.layer) return [];
  const layer = deps.layer;
  if (typeof layer.readSessions !== 'function') return [];
  let rows: Array<Record<string, unknown>>;
  try {
    rows = [...(await layer.readSessions())];
  } catch (error) {
    deps.warn?.('[nini-local] local list read failed; the network page is the answer', error);
    return [];
  }
  const agentId = options?.agentId;
  if (!agentId) return rows;
  return rows.filter((row) => sessionBelongsToAgent(row, agentId));
}
