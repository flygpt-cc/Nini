/**
 * Agent classes for the local database (T729, ADR
 * `20261212-t694-agent-sessions-local-db-adr.md` §v2.1-1).
 *
 * The local database must be able to answer one question during a rebuild:
 * *does this `sessions` row belong to a non-core agent?* — because those rows
 * may not be tombstoned when an offline agent's session list does not contain
 * them. That answer needs the catalogue, and the catalogue lives **here**, not
 * in `@nini/client-data`: `id → transport` comes from `/api/agents`
 * (`AgentInfo.transport`), and the "core" side of the comparison is
 * `CORE_TRANSPORT` from `sessionAgentFilter`.
 *
 * Why not `doc.agent !== 'core'`: `doc.agent` is an agent **profile id**
 * (`nini` on the stock install); `'core'` names the daemon's own transport.
 * Comparing them is true for almost every core session, which would protect the
 * whole database from purge.
 *
 * `transport === null` (an older daemon that does not report it) counts as
 * **non-core** — protected. The asymmetry is deliberate: a wrongly protected
 * row keeps a body that a later rebuild/purge could have dropped, while a
 * wrongly unprotected row loses a transcript for good.
 */

import type { AgentClassMap } from '@nini/client-data';

import type { AgentCatalogue } from './agents';
import { CORE_TRANSPORT } from './sessionAgentFilter';

/**
 * The catalogue as the rebuild gate wants it, or `null` when the directory is
 * **unknown**:
 *
 *   - no catalogue at all (a single-agent daemon answers `/api/agents` with
 *     404, a fresh daemon may not have answered yet), or
 *   - every row omits `transport` (nothing can be classified).
 *
 * `null` is not "no agent rows" — the sync engine reads it as "refuse the
 * rebuild", so a rebuild can never run against an assumed-classless world.
 */
export function toAgentClasses(
  catalogue: AgentCatalogue | null | undefined,
): AgentClassMap | null {
  const items = catalogue?.items ?? [];
  if (items.length === 0) return null;
  if (items.every((item) => item.transport === null)) return null;
  const nonCore = new Set<string>();
  for (const item of items) {
    // `transport === null` is "unknown" and stays on the protected side.
    if (item.transport === CORE_TRANSPORT) continue;
    if (typeof item.id === 'string' && item.id) nonCore.add(item.id);
  }
  return { nonCore };
}
