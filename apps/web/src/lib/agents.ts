/**
 * Multi-agent catalogue (ADR-0006) — pure parsing + display helpers.
 *
 * `GET /api/agents` answers `{"items": [...], "default": "<id>"}`. Since T812
 * **every** daemon answers it: a single-agent daemon no longer 404s, it lists the
 * built-in `nini` row (and, when the adapter behind it exposes `agents.list`, the
 * external rows as well). `agents.multi` only tells a client that a *router* is
 * behind the daemon — see {@link needsAgentCatalogue}, which is the one rule that
 * decides whether reading the catalogue can add anything.
 *
 * Everything here is tolerant the same way `parse.ts` is: a missing field, a
 * duplicate id or an older service must never throw, and "no catalogue" has to
 * look exactly like the single-agent console (nothing rendered).
 */

/**
 * A login an agent announced (`adapter.auth_required`). Additive: a daemon that
 * never emits the event answers `auth: null` and a client renders nothing.
 */
export interface AgentAuth {
  required: true;
  /** The URL a human must open (never a token). */
  url: string;
  /** The agent's configured auth method id, when it named one. */
  method: string | null;
  /** e.g. `external` (WorkBuddy) or `null`. */
  provider: string | null;
}

/** One row of `GET /api/agents` / `/api/info.agents`. */
export interface AgentInfo {
  id: string;
  name: string;
  /** `stdio` / `ws` / `core` …; `null` on a service that does not say. */
  transport: string | null;
  /**
   * T812/T818 — the daemon's own in-process runtime. `transport: "core"` is the
   * older spelling; the T812 row also sets `builtin: true`, so either one marks
   * 「Nini 主引擎」 (the first choice in every picker).
   */
  builtin: boolean;
  /** The agent new sessions bind to when the client sends no `agent`. */
  default: boolean;
  /**
   * T818 — the model this agent reports (`/api/agents[].model`). The built-in
   * row carries one; an external agent manages its own and may omit it. A
   * read-only model line follows this value, never the daemon's default.
   */
  model: string | null;
  /** Live connection state; `true` when the service omitted the field. */
  running: boolean;
  /** The bits this agent declared, as a list (legacy readers). */
  capabilities: string[];
  /**
   * The same bits as the wire map (`{"tools": true, ...}`) — the per-agent
   * gate every feature reads (`lib/agentCaps.ts`). Empty when the row sent no
   * usable capability map; `agentCaps` then treats it as "unknown ⇒ all on".
   */
  caps: Record<string, boolean>;
  /** Why the agent cannot serve a turn (spawn/handshake failure), else `null`. */
  error: string | null;
  /** A pending browser login, or `null` (the common case). */
  auth: AgentAuth | null;
}

export interface AgentCatalogue {
  items: AgentInfo[];
  /** Resolved default id (`''` when the service sent no usable catalogue). */
  default: string;
}

/** The one capability bit that makes the selector meaningful. */
export const AGENTS_MULTI = 'agents.multi';

/**
 * T818 — the built-in engine's reserved id and the virtual echo fallback's id.
 *
 * `nini` is the alias `POST /api/sessions` accepts (and the built-in row's id on
 * every daemon, T812); `echo` is **server-only** and must never reach a picker,
 * a URL or a line of copy. Keeping both names here means the engine rules
 * (`lib/engine.ts`) and the agent filter share one spelling.
 */
export const NINI_ENGINE = 'nini';
export const ECHO_ENGINE = 'echo';

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * `items[].capabilities` as a bit→boolean map.
 *
 * The multi-agent wire sends an object (`{"tools": true, ...}`); an older bridge
 * sent a bare list (every name true). Anything else is an empty map, which
 * `agentCaps.ts` reads as "unknown — every entry stays visible".
 */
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
      else if (key && bit === 1) map[key] = true;
    }
    return map;
  }
  return {};
}

/**
 * `true` only when the daemon literally advertises the multi-agent bit.
 *
 * A missing/non-array `capabilities` (pre-capability daemon) and a daemon that
 * lists one agent without the bit both mean "single agent" — no selector, no
 * badge, byte-identical to the console before this feature.
 */
export function isMultiAgent(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(AGENTS_MULTI);
}

/** `/api/info.runtime` of a daemon that proxies at least one external agent. */
export const ADAPTER_RUNTIME = 'adapter';

/**
 * T840 — does reading `GET /api/agents` stand a chance of adding a row?
 *
 * `agents.multi` is derived from `/api/info.agents`, which **only a router**
 * (`len(specs) > 1`) publishes; a single-profile daemon that proxies one adapter
 * never contributes the bit, not even when that adapter's handshake declares
 * `agents.multi` and answers `agents.list`. Gating the catalogue on the bit alone
 * therefore left such a daemon with the synthesised 「Nini 主引擎」 and no way to
 * reach its external agent.
 *
 * `/api/info.runtime === "adapter"` is the daemon's own word that an external
 * agent is configured (`docs/API.md` §16.1 shows it next to `agents.multi`), so:
 *
 *   - a router or a single-profile adapter → read the catalogue (once, cached);
 *   - a built-in-only daemon (`nini_core` / `stub`) → **never ask**, it can only
 *     answer the row the client already synthesises. That is the "not one request
 *     more" half of the rule.
 */
export function needsAgentCatalogue(
  info: { capabilities?: unknown; runtime?: unknown } | null | undefined,
): boolean {
  if (!info) return false;
  if (isMultiAgent(info.capabilities)) return true;
  return info.runtime === ADAPTER_RUNTIME;
}

/**
 * `items[].auth` → the login block, or `null`.
 *
 * Only an explicit `required: true` with a non-empty `url` counts: an older
 * daemon (no field), a `null`, or a malformed object must render **no** login
 * badge, never a dead link.
 */
export function parseAgentAuth(value: unknown): AgentAuth | null {
  const r = rec(value);
  if (r.required !== true) return null;
  const url = str(r.url).trim();
  if (!url) return null;
  const method = str(r.method).trim();
  const provider = str(r.provider).trim();
  return { required: true, url, method: method || null, provider: provider || null };
}

/**
 * The login URL a failed `POST /api/sessions` carried (`auth_required`), or `''`.
 *
 * The bridge's `AcpAuthRequired` travels as `{code:"auth_required", auth_url}`;
 * the body may also use `url`, so both spellings are accepted. Any other error
 * returns `''` and the caller keeps its generic copy.
 */
export function authUrlFromError(error: unknown): string {
  const record = rec(error);
  if (record.code !== 'auth_required') return '';
  const body = rec(record.body);
  const url = str(body.auth_url).trim() || str(body.url).trim() || str(record.auth_url).trim();
  return url;
}

/** One catalogue row; `null` when it has no usable id. */
export function parseAgent(raw: unknown): AgentInfo | null {
  const r = rec(raw);
  const id = str(r.id).trim();
  if (!id) return null;
  const name = str(r.name).trim() || id;
  const caps = capabilityMap(r.capabilities);
  const capabilities = Array.isArray(r.capabilities)
    ? r.capabilities.filter((item): item is string => typeof item === 'string')
    : Object.entries(caps)
        .filter(([, on]) => on)
        .map(([bit]) => bit);
  const transport = str(r.transport).trim();
  const error = str(r.error).trim();
  return {
    id,
    name,
    transport: transport || null,
    builtin: r.builtin === true,
    default: r.default === true,
    model: typeof r.model === 'string' && r.model.trim() ? r.model.trim() : null,
    // Unknown running state must not paint a warning: only an explicit `false`
    // (or an error string) marks the agent as unavailable.
    running: typeof r.running === 'boolean' ? r.running : true,
    capabilities,
    caps,
    error: error || null,
    auth: parseAgentAuth(r.auth),
  };
}

/**
 * Parse `/api/agents` (or `/api/info.agents`).
 *
 * Accepts the documented `{items, default}` envelope, a bare array (an older
 * agent bridge) and `{}`; duplicate ids keep the first row. The returned
 * `default` is always one of the items so a caller can select it blindly.
 */
export function parseAgents(raw: unknown): AgentCatalogue {
  const r = rec(raw);
  const source = Array.isArray(raw) ? raw : Array.isArray(r.items) ? r.items : [];
  const items: AgentInfo[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const agent = parseAgent(entry);
    if (!agent || seen.has(agent.id)) continue;
    // T818: the virtual echo fallback is server-only. A T812 daemon already
    // filters it out; dropping it here means an older/odd bridge can never put
    // the word on screen either.
    if (agent.id === ECHO_ENGINE) continue;
    seen.add(agent.id);
    items.push(agent);
  }
  const declared = str(r.default).trim();
  const declaredOk = declared && seen.has(declared) ? declared : '';
  return { items, default: declaredOk || defaultAgentId({ items, default: '' }) || '' };
}

/** The id a fresh selection binds to; `null` when there is no catalogue. */
export function defaultAgentId(catalogue: AgentCatalogue | null): string | null {
  if (!catalogue || catalogue.items.length === 0) return null;
  if (catalogue.default && catalogue.items.some((item) => item.id === catalogue.default)) {
    return catalogue.default;
  }
  const flagged = catalogue.items.find((item) => item.default);
  return (flagged ?? catalogue.items[0]).id;
}

/** Lookup that never throws; `null` when the id left the catalogue. */
export function agentById(catalogue: AgentCatalogue | null, id: unknown): AgentInfo | null {
  if (!catalogue || typeof id !== 'string' || !id) return null;
  return catalogue.items.find((item) => item.id === id) ?? null;
}

/** Display name: `name` when the daemon sent one, else the id. */
export function agentLabel(agent: AgentInfo | null | undefined): string {
  return agent?.name || agent?.id || '';
}

/** `error` beats `running:false`: the user needs the reason, not "stopped". */
export function agentState(agent: AgentInfo | null | undefined): 'error' | 'stopped' | 'running' {
  if (!agent) return 'stopped';
  if (agent.error) return 'error';
  return agent.running ? 'running' : 'stopped';
}

/** i18n key for {@link agentState}; the caller renders `t(key)`. */
export function agentStateKey(agent: AgentInfo | null | undefined): string {
  return `agents.state.${agentState(agent)}`;
}

/**
 * One-line tooltip: `name · transport · status`, dropping unknown parts.
 *
 * `state` is already localised by the caller, so this stays a pure formatter
 * (the node test can assert it without installing a language).
 */
export function agentTooltip(agent: AgentInfo | null | undefined, state: string): string {
  if (!agent) return '';
  return [agentLabel(agent), agent.transport, state, agent.error].filter(Boolean).join(' · ');
}

/** `session.agent` is stored opaquely (older rows have no such field). */
export function sessionAgentId(session: unknown): string | null {
  const value = rec(session).agent;
  return typeof value === 'string' && value ? value : null;
}
