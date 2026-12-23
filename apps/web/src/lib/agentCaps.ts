/**
 * Per-agent capability gate (ADR-0006 + 「按会话所属 agent 决定入口」).
 *
 * `/api/info.capabilities` is the **union** of every agent behind the daemon:
 * it says "some agent can steer", not "this conversation can steer". The
 * per-agent truth rides on `GET /api/agents` (`items[].capabilities`, a map of
 * bit → boolean), and every session carries the `agent` it is bound to.
 *
 * This module is the single decision point for the console (composer, context
 * bar, session list, running panel, transcript). It is pure and dependency-free
 * (only a structural type), so `scripts/agent-caps.test.mjs` can load it with
 * `tsc` and pin every rule without a browser or a store.
 *
 * Compatibility is the first rule (never hide a feature because data is
 * missing):
 *
 *   - no catalogue (`/api/agents` 404 / failed / empty)  → every bit is `true`;
 *   - the session's `agent` is not in the catalogue      → every bit is `true`;
 *   - a catalogue row with no/empty capability map       → every bit is `true`.
 *
 * Only an explicit `false` — or a map that simply does not name the bit while
 * naming others — hides an entry.
 */

/** One capability bit the console can gate on. */
export type AgentCapBit =
  | 'sessions.subagents'
  | 'sessions.jobs'
  | 'prompt.steer'
  | 'prompt.queue'
  | 'sessions.model'
  | 'sessions.pin'
  | 'sessions.rename';

/** A capability map as the wire sends it (`{"tools": true, ...}`). */
export type AgentCaps = Readonly<Record<string, boolean>>;

/** Structural slice of one catalogue row (no runtime import of `agents.ts`). */
export interface AgentCapsRow {
  id: string;
  /** Parsed map from `/api/agents` (`AgentInfo.caps`). */
  caps?: AgentCaps | null;
  /** Legacy list form (older bridges); treated as "these bits are true". */
  capabilities?: readonly string[] | null;
}

/** Structural slice of the catalogue (`AgentCatalogue` is compatible). */
export interface AgentCapsCatalogue {
  items: readonly AgentCapsRow[];
}

/** The delivery choices the composer may offer (`auto` is always there). */
export type DeliveryOption = 'auto' | 'queue' | 'steer';

function rowCaps(row: AgentCapsRow): AgentCaps | null {
  if (row.caps && typeof row.caps === 'object' && Object.keys(row.caps).length > 0) {
    return row.caps;
  }
  const legacy = row.capabilities as unknown;
  // Raw `/api/agents` rows (the wire) carry an object here; the pre-parsed
  // `AgentInfo.caps` above is the normal path. Accept both, like `agents.ts`.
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

/**
 * The capability map of `agentId`, or `null` when the answer is "unknown —
 * keep today's behaviour". `null` never means "nothing supported".
 */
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

/**
 * One bit for one agent. Unknown agent / no catalogue / empty map ⇒ `true`
 * (the pre-feature console). A known map hides a bit it does not declare.
 */
export function hasAgentCap(
  catalogue: AgentCapsCatalogue | null | undefined,
  agentId: unknown,
  bit: AgentCapBit,
): boolean {
  const caps = capsForAgent(catalogue, agentId);
  if (!caps) return true;
  return caps[bit] === true;
}

/** `session.agent` read opaquely (`older rows` have none). */
export function sessionAgent(session: unknown): string | null {
  if (session === null || typeof session !== 'object') return null;
  const value = (session as Record<string, unknown>).agent;
  return typeof value === 'string' && value ? value : null;
}

/** {@link hasAgentCap} for a session row (reads `session.agent`). */
export function hasSessionAgentCap(
  catalogue: AgentCapsCatalogue | null | undefined,
  session: unknown,
  bit: AgentCapBit,
): boolean {
  return hasAgentCap(catalogue, sessionAgent(session), bit);
}

/**
 * The composer's delivery menu for one session: `auto` always, `queue` when
 * `prompt.queue` is on, `steer` when `prompt.steer` is on. An unknown agent
 * gets the full list (today's behaviour).
 */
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

/** `deliveryOptionsFor` for a session row. */
export function sessionDeliveryOptions(
  catalogue: AgentCapsCatalogue | null | undefined,
  session: unknown,
): DeliveryOption[] {
  return deliveryOptionsFor(catalogue, sessionAgent(session));
}

/** Why the session model chip cannot switch, or `null` when it can. */
export type ModelSwitchBlock = 'daemon' | 'agent';

/**
 * Which gate blocks a session model switch:
 *
 *   - `daemon`  — `/api/info.capabilities` has no `sessions.model`;
 *   - `agent`   — that agent does not support switching (`sessions.model` off);
 *   - `null`    — switching is allowed.
 *
 * The caller renders the read-only chip with the reason's tooltip and never
 * mounts the picker (so no `PATCH … {model}` can leave).
 */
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
