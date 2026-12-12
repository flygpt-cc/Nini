/**
 * agent-class (domain layer, order 1) — which local session rows belong to an
 * **agent** (a profile whose `transport` is not the daemon's own runtime) rather
 * than to the core engine.
 *
 * Why this predicate exists at all (ADR `20261212-t694-agent-sessions-local-db-adr.md`
 * §v2.1-1, T729/C5): `#rebuildMutations` treats "a local session the server no
 * longer lists" as deleted. An agent that is **offline** does not list its
 * sessions, so a rebuild would tombstone every one of them — and the tombstone
 * cascade physically deletes `messages`/`parts` seven days later. Rows that
 * belong to a non-core agent therefore have no delete authority with the
 * rebuild; it may only downgrade them to `replicas`.
 *
 * Two facts this file is built on:
 *
 *   1. `Session.agent` (i.e. `doc.agent`) stores an agent **profile id** — on
 *      the stock install that is `nini`, which is the *core* profile. The
 *      transport name is a different field (`AgentInfo.transport`), so testing
 *      `doc.agent` against it would be true for every core session and protect
 *      the whole database from purge.
 *   2. The package has no catalogue and must not grow one: the only source of
 *      `id → transport` is the web layer's `/api/agents` (`AgentInfo.transport`).
 *      It hands a plain {@link AgentClassMap} down the composition chain, and
 *      this module stays a pure predicate over that map.
 *
 * Nothing here reads a transport string literal: the web layer decides
 * "non-core" once (`apps/web/src/lib/agentClasses.ts`, which imports
 * `CORE_TRANSPORT` from `sessionAgentFilter`), and the package only asks
 * "is this id in the non-core set?".
 */

/**
 * The one thing the predicate needs from the agent directory: the ids whose
 * `transport` is **not** the core transport.
 *
 * `readonly Set<string>` on purpose — a map is a fact of the current catalogue,
 * not something an application-layer caller mutates in place.
 */
export interface AgentClassMap {
  /** ids whose transport is *not* the core transport (built from `/api/agents`) */
  readonly nonCore: ReadonlySet<string>;
}

/**
 * Is this local `sessions` row an **agent** replica (i.e. owned by a non-core
 * agent profile)?
 *
 * `classes === null` means **the directory is unknown** (no `/api/agents`, or
 * every row omitted `transport`). It answers `false` — "not provably an agent
 * row" — and the caller must refuse the rebuild rather than read that as "no
 * agent rows here": with no directory, "everything is core" is exactly the
 * assumption that tombstones offline agent sessions (§v2.1-1 decision 4).
 *
 * A row whose `agent` is missing/blank is core (the daemon stamps `agent` on
 * every session it owns; an unstamped row is a pre-ADR-0006 core row).
 * A row whose agent id is absent from `nonCore` is core **or** unknown-agent;
 * both are treated the same way: `false` = the rebuild keeps its delete right.
 * The conservative direction for *unknown* is handled one level up, where a
 * missing catalogue refuses the rebuild outright.
 */
export function isNonCoreAgentRow(
  doc: Record<string, unknown>,
  classes: AgentClassMap | null,
): boolean {
  if (!classes) return false;
  const raw = doc['agent'];
  const agent = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  return agent !== null && classes.nonCore.has(agent);
}
