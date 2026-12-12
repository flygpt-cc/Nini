/**
 * ADR-0006 multi-agent catalogue (mobile) — pure parsing + display helpers.
 *
 * Mirrors `apps/web/src/lib/agents.ts` so both consoles decide "single agent vs
 * several" from the same wire rules. `GET /api/agents` only exists on a daemon
 * that advertises `agents.multi`; everything else must look like the old,
 * single-agent app (no chip, no badge, no empty row).
 */

export interface AgentInfo {
  id: string;
  name: string;
  transport: string | null;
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
 * The daemon's **built-in** engine (`transport === "core"`), or `null`.
 *
 * The session-list agent filter defaults to it (「Nini 主引擎」): the
 * machine-wide list mixes agents, and the phone should open on Nini's own
 * conversations. A daemon without a core row (or without `/api/agents`) has no
 * such default and the filter stays 所有 agent.
 */
export function coreAgentId(catalogue: AgentCatalogue | null): string | null {
  const core = catalogue?.items.find((item) => item.transport === 'core');
  return core && core.id ? core.id : null;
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

/** `session.agent` is opaque on older rows. */
export function sessionAgentId(session: unknown): string | null {
  const value = rec(session).agent;
  return typeof value === 'string' && value ? value : null;
}
