/**
 * Effective guest capabilities on the phone (contract §43 + §48, T818 / T834 / T842).
 *
 * `/api/info.capabilities` is the daemon's **feature** list: it says what the
 * runtime can serve, not what *this caller* may do. Since T834 the daemon also
 * publishes `/api/info.effective` — `{capabilities: [...allow-only], source:
 * host|code|user|default}` — the caller's own answer. T842 wires that in:
 *
 *   1. `effective` present ⇒ its `capabilities` list is the only truth (for
 *      direct and relayed peers alike; `direct` is no longer assumed host);
 *   2. no `effective` (an older daemon) ⇒ the pre-T842 inference chain stays
 *      byte-for-byte: advertised bit wins, a relayed §43 guest falls back to
 *      the shipped default matrix (create/select = deny), otherwise allow;
 *   3. the tier word (`source`) is diagnostic copy only (`mobile.policy.source.*`).
 *
 * The decision itself lives in `./effective-policy` — the **same** module the
 * web console compiles (`apps/web/src/lib/sessionCreate.ts` / `projects.ts`),
 * so the two clients cannot drift.
 *
 * Dependency-light (`t()` + the pure shared module) so `scripts/new-session.test.mjs`
 * can compile it with the workspace `tsc` and import the result.
 */

import { t } from '../i18n';
import {
  AGENTS_SELECT_CAPABILITY,
  AGENTS_USE_CAPABILITY,
  CREATE_CAPABILITY,
  EFFECTIVE_POLICY_SOURCES,
  GUEST_DEFAULT_ALLOW,
  GUEST_POLICY_CAPABILITY,
  POLICY_SNAPSHOT_CAPABILITY,
  PROJECT_SELECT_CAPABILITY,
  PROJECTS_LIST_CAPABILITY,
  agentFilterAllowed,
  capabilityAllowed as capabilityAllowedIn,
  effectiveCapabilitiesOf,
  effectiveSourceOf,
  type EffectivePolicy,
  type EffectivePolicySource,
  type PolicyInput,
  type PolicyTransport,
} from './effective-policy';

export {
  AGENTS_SELECT_CAPABILITY,
  AGENTS_USE_CAPABILITY,
  CREATE_CAPABILITY,
  EFFECTIVE_POLICY_SOURCES,
  GUEST_DEFAULT_ALLOW,
  GUEST_POLICY_CAPABILITY,
  POLICY_SNAPSHOT_CAPABILITY,
  PROJECT_SELECT_CAPABILITY,
  PROJECTS_LIST_CAPABILITY,
};
export type { EffectivePolicy, EffectivePolicySource };

/** How REST calls travel (`NiniClient['kind']`); `null` before a connection. */
export type TransportKind = PolicyTransport;

/**
 * True when the legacy §43 policy applies: a **relayed** peer talking to a
 * daemon that advertises the policy API, with no `effective` snapshot to read.
 * Kept for compatibility; the decision below reads `effective` first.
 */
export function guestPolicyApplies(capabilities: unknown, transport: TransportKind): boolean {
  if (transport !== 'relay') return false;
  return Array.isArray(capabilities) && capabilities.includes(GUEST_POLICY_CAPABILITY);
}

/**
 * May this caller use `capability`? `effective` is checked first; without it
 * the pre-T842 chain runs (see `./effective-policy`).
 */
export function capabilityAllowed(
  capabilities: unknown,
  transport: TransportKind,
  capability: string,
  effective?: unknown,
): boolean {
  if (!capability) return true;
  return capabilityAllowedIn(
    { capabilities, transport, effective } satisfies PolicyInput,
    capability,
  );
}

/** The new-session entry: `sessions.create`, never `sessions.list`. */
export function canCreateSession(
  capabilities: unknown,
  transport: TransportKind,
  effective?: unknown,
): boolean {
  return capabilityAllowed(capabilities, transport, CREATE_CAPABILITY, effective);
}

/**
 * T1300 / T1302 — may this caller see the session-list agent filter? Shared
 * with the web console through `effective-policy.ts#agentFilterAllowed`
 * (effective without `agents.select` ⇒ hidden, including the default guest
 * that only has `agents.use`; legacy without `effective` ⇒ true).
 */
export function canUseAgentFilter(effective?: unknown): boolean {
  return agentFilterAllowed(effective);
}

/**
 * The project picker / any project mark is meaningful only with both bits:
 * `projects.list` (the daemon answers the list) and `projects.select` (this
 * caller may choose one). With `effective` present both are read from it.
 */
export function canSelectProject(
  capabilities: unknown,
  transport: TransportKind,
  effective?: unknown,
): boolean {
  const effectiveCapabilities = effectiveCapabilitiesOf(effective);
  if (effectiveCapabilities !== null) {
    return (
      effectiveCapabilities.includes(PROJECTS_LIST_CAPABILITY) &&
      effectiveCapabilities.includes(PROJECT_SELECT_CAPABILITY)
    );
  }
  if (!Array.isArray(capabilities) || !capabilities.includes(PROJECTS_LIST_CAPABILITY)) {
    return false;
  }
  return capabilityAllowed(capabilities, transport, PROJECT_SELECT_CAPABILITY, effective);
}

/**
 * Readable reason the new-session entry is unusable, or `null` when it is fine.
 *
 * Returns an **i18n key** (never a sentence) so the caller stays responsible
 * for the language; the copy is the same sentence the daemon uses in its own
 * `guest_forbidden` refusal, so the phone never surprises a guest with a 403.
 */
export function createBlockedReason(
  capabilities: unknown,
  transport: TransportKind,
  effective?: unknown,
): string | null {
  return canCreateSession(capabilities, transport, effective)
    ? null
    : 'mobile.newSession.createBlocked';
}

/**
 * Readable copy for `/api/info.effective.source` (`host` / `code` / `user` /
 * `default`), or `null` when the daemon sent no valid snapshot. Diagnostic
 * only: the decision never depends on it.
 */
export function effectiveSourceNote(effective: unknown): string | null {
  const source = effectiveSourceOf(effective);
  if (!source) return null;
  return t(`mobile.policy.source.${source}`);
}
