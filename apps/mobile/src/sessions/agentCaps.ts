/**
 * Per-agent capability gate (phone) — the one place the app decides whether a
 * feature belongs to **this conversation's agent**.
 *
 * `/api/info.capabilities` is the daemon union; `GET /api/agents` carries the
 * per-agent map (`items[].capabilities`) and every session row names the agent
 * it is bound to. A daemon running nini + opencode must not offer 「插话」 or
 * the subagent panel on an opencode conversation just because *some* agent can.
 *
 * Compatibility first: no catalogue, an unknown `agent`, or a catalogue row
 * with no capability map all mean "keep everything visible" (`caps === null`).
 * Only a map that names other bits while omitting one hides that entry.
 *
 * Dependency-free on purpose (no React, no `react-native`, no relative runtime
 * import) so `scripts/agent-caps.test.mjs` can load this file with node's type
 * stripping and pin every rule.
 */

export type AgentCapBit =
  | 'sessions.subagents'
  | 'sessions.jobs'
  | 'prompt.steer'
  | 'prompt.queue'
  | 'sessions.model'
  | 'sessions.pin'
  | 'sessions.rename';

export type AgentCaps = Readonly<Record<string, boolean>>;

export interface AgentCapsRow {
  id: string;
  /** Parsed map (`AgentInfo.caps`). */
  caps?: AgentCaps | null;
  /** Legacy list form: every listed bit is on. */
  capabilities?: readonly string[] | null;
}

export interface AgentCapsCatalogue {
  items: readonly AgentCapsRow[];
}

export type DeliveryOption = 'auto' | 'queue' | 'steer';

function rowCaps(row: AgentCapsRow): AgentCaps | null {
  if (row.caps && typeof row.caps === 'object' && Object.keys(row.caps).length > 0) {
    return row.caps;
  }
  const legacy = row.capabilities as unknown;
  // Raw wire row: an object map (`{"tools": true, …}`). The parsed
  // `AgentInfo.caps` above is the normal path; accept both.
  if (legacy !== null && typeof legacy === 'object' && !Array.isArray(legacy)) {
    const map: Record<string, boolean> = {};
    for (const [key, on] of Object.entries(legacy as Record<string, unknown>)) {
      if (key && typeof on === 'boolean') map[key] = on;
    }
    if (Object.keys(map).length > 0) return map;
  }
  if (Array.isArray(legacy) && legacy.length > 0) {
    const map: Record<string, boolean> = {};
    for (const bit of legacy) if (typeof bit === 'string') map[bit] = true;
    if (Object.keys(map).length > 0) return map;
  }
  return null;
}

/** The agent's map, or `null` = "unknown, keep today's behaviour". */
export function capsForAgent(
  catalogue: AgentCapsCatalogue | null | undefined,
  agentId: unknown,
): AgentCaps | null {
  if (!catalogue || !Array.isArray(catalogue.items) || catalogue.items.length === 0) return null;
  if (typeof agentId !== 'string' || !agentId) return null;
  const row = catalogue.items.find((item) => item.id === agentId);
  if (!row) return null;
  return rowCaps(row);
}

/** One bit for one agent; unknown / missing data ⇒ `true`. */
export function hasAgentCap(
  catalogue: AgentCapsCatalogue | null | undefined,
  agentId: unknown,
  bit: AgentCapBit,
): boolean {
  const caps = capsForAgent(catalogue, agentId);
  if (!caps) return true;
  return caps[bit] === true;
}

/** `session.agent` (opaque on older rows). */
export function sessionAgent(session: unknown): string | null {
  if (session === null || typeof session !== 'object') return null;
  const value = (session as Record<string, unknown>).agent;
  return typeof value === 'string' && value ? value : null;
}

export function hasSessionAgentCap(
  catalogue: AgentCapsCatalogue | null | undefined,
  session: unknown,
  bit: AgentCapBit,
): boolean {
  return hasAgentCap(catalogue, sessionAgent(session), bit);
}

/**
 * One bit on an already-resolved map. `null` = unknown ⇒ `true` (the same
 * compatibility rule as {@link hasAgentCap}); used by screens that memoise
 * `capsForAgent` once per session.
 */
export function hasCap(caps: AgentCaps | null, bit: AgentCapBit): boolean {
  if (!caps) return true;
  return caps[bit] === true;
}

/** Delivery menu for one agent: `auto` always; queue/steer only when declared. */
export function deliveryOptionsFor(
  catalogue: AgentCapsCatalogue | null | undefined,
  agentId: unknown,
): DeliveryOption[] {
  const caps = capsForAgent(catalogue, agentId);
  const options: DeliveryOption[] = ['auto'];
  if (!caps || caps['prompt.queue'] === true) options.push('queue');
  if (!caps || caps['prompt.steer'] === true) options.push('steer');
  return options;
}

export function sessionDeliveryOptions(
  catalogue: AgentCapsCatalogue | null | undefined,
  session: unknown,
): DeliveryOption[] {
  return deliveryOptionsFor(catalogue, sessionAgent(session));
}

/** Which gate blocks switching the session model (`null` = allowed). */
export type ModelSwitchBlock = 'daemon' | 'agent';

export function modelSwitchBlock(
  capabilities: unknown,
  catalogue: AgentCapsCatalogue | null | undefined,
  session: unknown,
  hasSession: boolean,
): ModelSwitchBlock | null {
  if (!hasSession) return null;
  const global =
    Array.isArray(capabilities) && capabilities.some((item) => item === 'sessions.model');
  if (!global) return 'daemon';
  return hasSessionAgentCap(catalogue, session, 'sessions.model') ? null : 'agent';
}
