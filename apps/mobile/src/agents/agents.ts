/**
 * ADR-0006 multi-agent catalogue (mobile) — pure parsing + display helpers.
 *
 * Mirrors `apps/web/src/lib/agents.ts` so both consoles decide "single agent vs
 * several" from the same wire rules. `GET /api/agents` answers on **every** daemon
 * since T812 (a single-agent daemon lists the built-in `nini` row); `agents.multi`
 * only says a *router* is behind it — see {@link needsAgentCatalogue}, the one
 * rule that decides whether reading the catalogue can add a row.
 */

export interface AgentInfo {
  id: string;
  name: string;
  transport: string | null;
  /**
   * The daemon's own engine (T812: `GET /api/agents` always carries it). An old
   * bridge without the field is `false`; {@link coreAgentId} still recognises
   * the built-in row by `transport === "core"`.
   */
  builtin: boolean;
  default: boolean;
  running: boolean;
  capabilities: string[];
  /** Per-agent bit map (`{"tools": true, ...}`) — the feature gate in `sessions/agentCaps.ts`. */
  caps: Record<string, boolean>;
  error: string | null;
}

export interface AgentCatalogue {
  items: AgentInfo[];
  default: string;
}

export const AGENTS_MULTI = 'agents.multi';

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** `items[].capabilities` → bit map (object on the wire, list on old bridges). */
export function capabilityMap(value: unknown): Record<string, boolean> {
  if (Array.isArray(value)) {
    const map: Record<string, boolean> = {};
    for (const item of value) if (typeof item === 'string' && item) map[item] = true;
    return map;
  }
  if (value !== null && typeof value === 'object') {
    const map: Record<string, boolean> = {};
    for (const [key, bit] of Object.entries(value as Record<string, unknown>)) {
      if (key && typeof bit === 'boolean') map[key] = bit;
    }
    return map;
  }
  return {};
}

/** Literal `agents.multi` only: a missing/odd capability list means one agent. */
export function isMultiAgent(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(AGENTS_MULTI);
}

/** `/api/info.runtime` of a daemon that proxies at least one external agent. */
export const ADAPTER_RUNTIME = 'adapter';

/**
 * T840 — does reading `GET /api/agents` stand a chance of adding a row?
 *
 * `agents.multi` is derived from `/api/info.agents`, which **only a router**
 * publishes; a single-profile daemon that proxies one adapter never carries the
 * bit, not even when that adapter's handshake declares `agents.multi` and
 * answers `agents.list`. Gated on the bit alone, the App kept painting the
 * synthesised 「Nini 主引擎」 row and the external agent stayed unreachable.
 *
 * `/api/info.runtime === "adapter"` is the daemon's own word that an external
 * agent is configured, so:
 *
 *   - a router or a single-profile adapter → read the catalogue (once, cached);
 *   - a built-in-only daemon (`nini_core` / `stub`) → **never ask**; it can only
 *     answer the row the sheet already synthesises. That is the "not one request
 *     more" half of the rule.
 *
 * Same decision as the console's `lib/agents.ts#needsAgentCatalogue`; both read
 * `fixtures/agents/single-agent-directory.json`.
 */
export function needsAgentCatalogue(
  info: { capabilities?: unknown; runtime?: unknown } | null | undefined,
): boolean {
  if (!info) return false;
  if (isMultiAgent(info.capabilities)) return true;
  return info.runtime === ADAPTER_RUNTIME;
}

export function parseAgent(raw: unknown): AgentInfo | null {
  const r = rec(raw);
  const id = str(r.id).trim();
  if (!id) return null;
  const transport = str(r.transport).trim();
  const error = str(r.error).trim();
  const caps = capabilityMap(r.capabilities);
  const capabilities = Array.isArray(r.capabilities)
    ? r.capabilities.filter((item): item is string => typeof item === 'string')
    : Object.entries(caps)
        .filter(([, on]) => on)
        .map(([bit]) => bit);
  return {
    id,
    name: str(r.name).trim() || id,
    transport: transport || null,
    builtin: r.builtin === true,
    default: r.default === true,
    // Only an explicit `false` marks an agent unusable; an old bridge that
    // omits the field must not paint a warning.
    running: typeof r.running === 'boolean' ? r.running : true,
    capabilities,
    caps,
    error: error || null,
  };
}

/** `/api/agents` (`{items, default}`), a bare array, or `{}` → a safe shape. */
export function parseAgents(raw: unknown): AgentCatalogue {
  const r = rec(raw);
  const source = Array.isArray(raw) ? raw : Array.isArray(r.items) ? r.items : [];
  const items: AgentInfo[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const agent = parseAgent(entry);
    if (!agent || seen.has(agent.id)) continue;
    seen.add(agent.id);
    items.push(agent);
  }
  const declared = str(r.default).trim();
  const declaredOk = declared && seen.has(declared) ? declared : '';
  return { items, default: declaredOk || defaultAgentId({ items, default: '' }) || '' };
}

export function defaultAgentId(catalogue: AgentCatalogue | null): string | null {
  if (!catalogue || catalogue.items.length === 0) return null;
  if (catalogue.default && catalogue.items.some((item) => item.id === catalogue.default)) {
    return catalogue.default;
  }
  const flagged = catalogue.items.find((item) => item.default);
  return (flagged ?? catalogue.items[0]).id;
}

/**
 * The daemon's **built-in** engine (`transport === "core"`, or the T812
 * `builtin: true` row), or `null`.
 *
 * The session-list agent filter defaults to it (「Nini 主引擎」): the
 * machine-wide list mixes agents, and the phone should open on Nini's own
 * conversations. A daemon without a core row (or without `/api/agents`) has no
 * such default and the filter stays 所有 agent.
 */
export function coreAgentId(catalogue: AgentCatalogue | null): string | null {
  const core = catalogue?.items.find((item) => item.transport === 'core' || item.builtin === true);
  return core && core.id ? core.id : null;
}

/** The built-in engine's row (`transport === "core"` or `builtin: true`). */
export function primaryEngineAgent(catalogue: AgentCatalogue | null): AgentInfo | null {
  const id = coreAgentId(catalogue);
  return id ? agentById(catalogue, id) : null;
}

/**
 * T756 — the session-list filter a **persisted** pick resolves to.
 *
 * The filter is per machine now (`nini.agent.v1.<server_id>`), but a stored id
 * can still name an agent this daemon does not have: another machine's agent
 * (the key is per machine, yet a machine's catalogue *changes*), or one that was
 * removed / renamed since. Such an id must never reach the request — the
 * daemon's own built-in engine is the fallback (and 所有 agent when it has no
 * core row).
 *
 * `null` for nothing saved (`{saved:false}`): "no saved pick" is not "saved
 * 所有 agent" — the caller keeps whatever default it already adopted, and a
 * pick that was never made is never written back as if it had been.
 */
export function restoredAgentFilter(
  catalogue: AgentCatalogue | null,
  pick: { saved: boolean; agent: string | null } | null | undefined,
): { agent: string | null; fallenBack: boolean } | null {
  if (!pick?.saved) return null;
  const wanted = typeof pick.agent === 'string' ? pick.agent.trim() : '';
  // A saved `null` is the user's own 所有 agent — restore it as such.
  if (!wanted) return { agent: null, fallenBack: false };
  if (catalogue?.items.some((item) => item.id === wanted)) {
    return { agent: wanted, fallenBack: false };
  }
  return { agent: coreAgentId(catalogue), fallenBack: true };
}

/**
 * T818 — the agent picker's rows for an **echo-free** new session.
 *
 * The built-in engine is pinned first (「Nini 主引擎」), the rest follow the
 * catalogue's order. The reserved `echo` id is never a choice — the service
 * already filters it from `/api/agents`, this is the second lock. An empty
 * catalogue (old daemon / `/api/agents` 404) is **synthesized** into the one
 * built-in row so the selector never disappears.
 */
export function newSessionAgents(catalogue: AgentCatalogue | null): AgentInfo[] {
  const rows: AgentInfo[] = [];
  const seen = new Set<string>();
  const push = (agent: AgentInfo | null) => {
    if (!agent || !agent.id || agent.id === 'echo' || seen.has(agent.id)) return;
    seen.add(agent.id);
    rows.push(agent);
  };
  const catalogueRows = catalogue?.items ?? [];
  const primary = primaryEngineAgent(catalogue);
  if (primary) push(primary);
  else
    push(
      parseAgent({
        id: 'nini',
        name: 'Nini',
        transport: 'core',
        builtin: true,
        default: true,
      }),
    );
  for (const agent of catalogueRows) push(agent);
  return rows;
}

/** True when *agent* is the built-in engine (its model picker stays usable). */
export function isPrimaryAgent(agent: AgentInfo | null | undefined): boolean {
  return !!agent && (agent.transport === 'core' || agent.builtin === true);
}

export function agentById(catalogue: AgentCatalogue | null, id: unknown): AgentInfo | null {
  if (!catalogue || typeof id !== 'string' || !id) return null;
  return catalogue.items.find((item) => item.id === id) ?? null;
}

export function agentLabel(agent: AgentInfo | null | undefined): string {
  return agent?.name || agent?.id || '';
}

export function agentState(agent: AgentInfo | null | undefined): 'error' | 'stopped' | 'running' {
  if (!agent) return 'stopped';
  if (agent.error) return 'error';
  return agent.running ? 'running' : 'stopped';
}

/** i18n key for {@link agentState}; the sheet/header renders `t(key)`. */
export function agentStateKey(agent: AgentInfo | null | undefined): string {
  return `agents.state.${agentState(agent)}`;
}

/** `name · transport · state [· error]` — pure; `state` is already localised. */
export function agentTooltip(agent: AgentInfo | null | undefined, state: string): string {
  if (!agent) return '';
  return [agentLabel(agent), agent.transport, state, agent.error].filter(Boolean).join(' · ');
}

/**
 * T737 — the agent directory the local retention sweep needs, in the package's
 * `AgentClassMap` shape (`{ nonCore: ReadonlySet<string> }`).
 *
 * Structural on purpose: this module keeps zero imports (it is compiled alone by
 * `scripts/agents.test.mjs`), and the package keeps the only predicate
 * (`isNonCoreAgentRow`). `null` — not an empty set — when there is no
 * catalogue: 「unknown」 must stay distinguishable from 「no non-core agents」,
 * because the summary plan deletes nothing without a directory.
 */
export function agentClassMapOf(
  catalogue: AgentCatalogue | null,
): { nonCore: ReadonlySet<string> } | null {
  if (!catalogue) return null;
  const nonCore = new Set<string>();
  for (const item of catalogue.items) {
    if (item.transport && item.transport !== 'core') nonCore.add(item.id);
  }
  return { nonCore };
}

/**
 * T749 — is the **project filter** meaningful for this agent?
 *
 * Adopted ACP sessions (OpenCode) are imported mirrors: `projects_backfill.py`
 * deliberately keeps them *outside every project view*, so
 * `?agent=opencode&project=<any>` is always 0 rows even though `?agent=opencode`
 * alone returns all of them. The session list must therefore drop `project=`
 * for such an agent — this is the single predicate for both the request layer
 * (`sessions/projects.ts` through its deps) and the picker's copy.
 *
 * Keeps today's behaviour whenever the answer is not *certainly* no:
 *   - no `/api/agents` (unknown directory) → `true`, keep `project=`;
 *   - 所有 agent (`agentId === null`) → `true`: the service's own mixed list
 *     still uses the project view for core sessions;
 *   - an id that left the catalogue → `true` (a stale pick is not a licence to
 *     change the request);
 *   - a row without `transport` (old bridge) → `true`, exactly like
 *     {@link agentClassMapOf}, which only classifies explicit non-`core` rows.
 */
export function projectScopeApplies(
  catalogue: AgentCatalogue | null,
  agentId: string | null,
): boolean {
  if (!agentId) return true;
  const classes = agentClassMapOf(catalogue);
  if (!classes) return true;
  return !classes.nonCore.has(agentId);
}

/** `session.agent` is opaque on older rows. */
export function sessionAgentId(session: unknown): string | null {
  const value = rec(session).agent;
  return typeof value === 'string' && value ? value : null;
}
