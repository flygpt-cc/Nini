/**
 * Effective guest capabilities on the phone (contract §43, T818).
 *
 * `/api/info.capabilities` is the daemon's **feature** list: it says what the
 * runtime can serve, not what *this caller* may do. A relayed phone is a guest;
 * the daemon keeps the per-code decision in `guest-policy.json` and — as of
 * T803 — does not publish it to the guest (the policy API is host-only). The
 * phone therefore mirrors the documented **default** guest matrix here, and
 * treats an explicitly advertised bit as an override so a later daemon that
 * publishes per-actor grants starts working without another client release.
 *
 * The consequences this module exists to make explicit:
 *
 *   - host (direct HTTP) and an **older** daemon (no `guest.policy` bit) keep
 *     today's behaviour — no gate at all;
 *   - a relayed guest on a T803+ daemon gets the shipped defaults: may list and
 *     read, **may not** create a session (`sessions.create`) and **may not**
 *     pick a project (`projects.select`);
 *   - a bit that *is* advertised wins, e.g. a future `/api/info` that names
 *     `sessions.create` for a granted code.
 *
 * Dependency-free on purpose (only a type import from the projects module is
 * avoided: callers pass the raw capability list) so `scripts/new-session.test.mjs`
 * can compile it with the workspace `tsc` and import the result.
 */

/** `/api/info.capabilities` bit that marks a daemon with the §43 policy gates. */
export const GUEST_POLICY_CAPABILITY = 'guest.policy';

/** `sessions.create` — the only gate on the new-session entry. */
export const CREATE_CAPABILITY = 'sessions.create';

/** `projects.select` — the gate on the project picker **and** every project mark. */
export const PROJECT_SELECT_CAPABILITY = 'projects.select';

/** `projects.list` — the daemon can answer `/api/projects` at all. */
export const PROJECTS_LIST_CAPABILITY = 'projects.list';

/** How REST calls travel (`NiniClient['kind']`); `null` before a connection. */
export type TransportKind = 'direct' | 'relay' | 'mock' | null | undefined;

/**
 * The shipped default guest matrix (contract §43.3, T803).
 *
 * Everything not listed is `deny` — that is the allow-list rule the daemon
 * itself applies, so a new bit is denied by default instead of leaking a right
 * a future client release did not know about.
 */
const GUEST_DEFAULT_ALLOW: ReadonlySet<string> = new Set([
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

/**
 * True when the §43 policy is in force for this connection: a **relayed** peer
 * talking to a daemon that advertises the policy API. A direct peer is the
 * host, and an older daemon has no policy at all — both keep the pre-T802 UI.
 */
export function guestPolicyApplies(capabilities: unknown, transport: TransportKind): boolean {
  if (transport !== 'relay') return false;
  return Array.isArray(capabilities) && capabilities.includes(GUEST_POLICY_CAPABILITY);
}

/**
 * May this caller use `capability`? `true` unless the §43 guest policy applies
 * **and** the daemon did not explicitly advertise the bit.
 */
export function capabilityAllowed(
  capabilities: unknown,
  transport: TransportKind,
  capability: string,
): boolean {
  if (!capability) return true;
  if (Array.isArray(capabilities) && capabilities.includes(capability)) return true;
  if (!guestPolicyApplies(capabilities, transport)) return true;
  return GUEST_DEFAULT_ALLOW.has(capability);
}

/** The new-session entry: `sessions.create`, never `sessions.list`. */
export function canCreateSession(capabilities: unknown, transport: TransportKind): boolean {
  return capabilityAllowed(capabilities, transport, CREATE_CAPABILITY);
}

/** The project picker / any project mark is meaningful only with both bits. */
export function canSelectProject(capabilities: unknown, transport: TransportKind): boolean {
  if (!Array.isArray(capabilities) || !capabilities.includes(PROJECTS_LIST_CAPABILITY)) {
    return false;
  }
  return capabilityAllowed(capabilities, transport, PROJECT_SELECT_CAPABILITY);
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
): string | null {
  return canCreateSession(capabilities, transport) ? null : 'mobile.newSession.createBlocked';
}
