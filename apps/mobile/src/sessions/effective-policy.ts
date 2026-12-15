/**
 * T842 — one decision for "may **this** caller use `capability`?" (contract §48.4).
 *
 * Shared by the web console and the phone: a single pure implementation so the
 * two clients can never drift about `sessions.create` / `projects.select`.
 * Dependency-free on purpose — the node test harnesses compile it standalone.
 *
 * Priority (contract §48.4, T834):
 *
 *   1. `/api/info.effective` exists ⇒ its allow-only `capabilities` list is the
 *      only truth. `source` (`host` / `code` / `user` / `default`) is diagnostic
 *      copy only and never widens or narrows the bits.
 *   2. No `effective` (a daemon that predates T834) ⇒ the pre-existing chain:
 *      a) the advertised bit grants;
 *      b) the web policy-snapshot sentinel `info.read` without the bit denies;
 *      c) a relayed peer on a §43 daemon (`guest.policy`) gets the shipped
 *         default guest matrix (§43.3 — `sessions.create` / `projects.select`
 *         default deny);
 *      d) otherwise the old behaviour applies: allowed, with a real 403 as the
 *         runtime answer.
 *   3. Notes on the historical branch: `transport === 'direct'` used to be
 *      treated as "the host, therefore allowed" *without* reading any policy.
 *      That assumption now only lives in step 2d — whenever a daemon sends
 *      `effective`, step 1 wins for direct and relayed peers alike.
 *
 * The wire shape is T834's `/api/info.effective`:
 *   `{ capabilities: string[], source: 'host' | 'code' | 'user' | 'default' }`
 * (`source` has four values, not three: `user` is the user-template tier.)
 */

/** `/api/info.capabilities` bit marking a daemon that enforces §43 policy. */
export const GUEST_POLICY_CAPABILITY = 'guest.policy';

/** The §43 policy-snapshot sentinel the pre-T834 console used. */
export const POLICY_SNAPSHOT_CAPABILITY = 'info.read';

/** The new-session entry's gate: `sessions.create`, never `sessions.list`. */
export const CREATE_CAPABILITY = 'sessions.create';

/** The project picker / every project mark is gated on `projects.select`. */
export const PROJECT_SELECT_CAPABILITY = 'projects.select';

/** T1300 — the caller may drive/bind the built-in engine (echo fallback otherwise). */
export const AGENTS_USE_CAPABILITY = 'agents.use';

/** T1300 — the caller may pick any agent other than the built-in engine. */
export const AGENTS_SELECT_CAPABILITY = 'agents.select';

/** The daemon can answer `/api/projects` at all. */
export const PROJECTS_LIST_CAPABILITY = 'projects.list';

/** The four `effective.source` tiers (contract §48.2). */
export const EFFECTIVE_POLICY_SOURCES = ['host', 'code', 'user', 'default'] as const;

export type EffectivePolicySource = (typeof EFFECTIVE_POLICY_SOURCES)[number];

export interface EffectivePolicy {
  /** Allow-only capability bit names, in matrix order. */
  capabilities: string[];
  /** Highest tier that actually contributed a bit (`host` for the owner). */
  source: EffectivePolicySource;
}

/** How REST calls travel (`NiniClient['kind']`); `null` before a connection. */
export type PolicyTransport = 'direct' | 'relay' | 'mock' | null | undefined;

export interface PolicyInput {
  /** `/api/info.capabilities` — daemon feature bits (never per-caller). */
  capabilities?: unknown;
  /** `/api/info.effective` — this caller's own allow-only snapshot, if present. */
  effective?: unknown;
  /** `direct` / `relay`; only used by the pre-T834 compatibility chain. */
  transport?: PolicyTransport;
  /**
   * Pre-T834 fallback for `projects.select` when a legacy daemon left **no**
   * policy evidence at all (no effective snapshot, no bit, no `info.read`
   * sentinel, not a relayed §43 guest): the web console treated the bit as
   * strict (`false`, T818) while the phone assumed access once `projects.list`
   * existed (`true`). Defaults to `true`; the web wrapper passes `false` so
   * old daemons keep byte-identical behaviour on both clients. Never consulted
   * once `effective` is present.
   */
  legacySelectFallback?: boolean;
}

/**
 * The shipped default guest matrix (contract §43.3, T803). Everything not
 * listed is `deny`, so a new bit is denied by default instead of leaking a
 * right a future client release did not know about.
 */
export const GUEST_DEFAULT_ALLOW: ReadonlySet<string> = new Set([
  'sessions.list',
  'sessions.read',
  'sessions.prompt',
  'agents.list',
  'agents.use',
  PROJECTS_LIST_CAPABILITY,
  'files.read',
  'git.read',
  'questions.answer',
  'info.read',
]);

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The effective capability names, or `null` when the daemon sent no (usable)
 * `effective`. A malformed object (no `capabilities` array) is treated as
 * absent so an old/mixed daemon falls back to the legacy chain rather than
 * silently denying everything.
 */
export function effectiveCapabilitiesOf(value: unknown): string[] | null {
  const record = recordOf(value);
  if (!record || !Array.isArray(record.capabilities)) return null;
  return record.capabilities.filter((item): item is string => typeof item === 'string');
}

/**
 * The whole `effective` snapshot, or `null` when it is absent or lacks a valid
 * `source` tier. Used for the diagnostic copy; the gate itself reads
 * {@link effectiveCapabilitiesOf} so a missing `source` cannot widen a deny.
 */
export function parseEffectivePolicy(value: unknown): EffectivePolicy | null {
  const capabilities = effectiveCapabilitiesOf(value);
  if (capabilities === null) return null;
  const record = recordOf(value);
  const source = record?.source;
  if (typeof source !== 'string') return null;
  if (!(EFFECTIVE_POLICY_SOURCES as readonly string[]).includes(source)) return null;
  return { capabilities, source: source as EffectivePolicySource };
}

/** The tier word of a valid snapshot, else `null`. */
export function effectiveSourceOf(value: unknown): EffectivePolicySource | null {
  return parseEffectivePolicy(value)?.source ?? null;
}

/**
 * T1300 / T1302 — may this caller see/use the session-list agent filter?
 *
 * Only `agents.select` opens the agent filter. When `/api/info.effective` is
 * present the filter is shown only to a caller who may pick an agent other than
 * the built-in engine: `agents.use` alone (the shipped default guest matrix)
 * lets a visitor drive the built-in engine but leaves no other agent to pick,
 * so the filter stays hidden and no `?agent=` is sent (otherwise the
 * built-in-engine default would filter a list the caller cannot change). With
 * `agents.select` the existing multi-agent / catalogue gates apply unchanged;
 * an old daemon without `effective` keeps its old behaviour (true here, then
 * the caller's daemon-capability + catalogue checks decide).
 */
export function agentFilterAllowed(effective?: unknown): boolean {
  const effectiveCapabilities = effectiveCapabilitiesOf(effective);
  if (effectiveCapabilities === null) return true;
  return effectiveCapabilities.includes(AGENTS_SELECT_CAPABILITY);
}

/**
 * May this caller use `capability`? See the module header for the priority.
 */
export function capabilityAllowed(input: PolicyInput, capability: string): boolean {
  if (!capability) return true;

  // 1. T834 (§48.4): `effective` is the caller's own allow-only bit list.
  //    This comes before the transport check, so `direct` is no longer assumed
  //    to be the host when the daemon answered with a snapshot.
  const effectiveCapabilities = effectiveCapabilitiesOf(input.effective);
  if (effectiveCapabilities !== null) {
    return effectiveCapabilities.includes(capability);
  }

  // 2. Pre-T834 compatibility chain — only when `effective` is absent.
  const capabilities = Array.isArray(input.capabilities) ? input.capabilities : null;
  if (capabilities === null) {
    // Not read yet / very old daemon: `sessions.create` keeps the old allow;
    // `projects.select` keeps each client's strictness (web strict, phone
    // already gated on `projects.list` in its wrapper and returned false).
    if (capability === PROJECT_SELECT_CAPABILITY) return input.legacySelectFallback !== false;
    return true;
  }
  if (capabilities.includes(capability)) return true;
  if (capabilities.includes(POLICY_SNAPSHOT_CAPABILITY)) return false;
  if (input.transport === 'relay' && capabilities.includes(GUEST_POLICY_CAPABILITY)) {
    return GUEST_DEFAULT_ALLOW.has(capability);
  }

  // 3. Old behaviour: allowed; the server's 403 is the runtime answer. This is
  //    the historical "transport === 'direct' ⇒ host" assumption, kept only for
  //    daemons that do not publish `effective`. The lone platform difference
  //    from T818 (`projects.select` strictness on the console) stays explicit.
  if (capability === PROJECT_SELECT_CAPABILITY) {
    return input.legacySelectFallback !== false;
  }
  return true;
}
