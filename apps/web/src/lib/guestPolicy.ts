/**
 * T805 — 「访客权限」 settings block, pure and dependency-free (except i18n).
 *
 * The block edits the **real** §43 policy shape, not the card's shorthand:
 *
 *   `GET /api/policy/guest` → `{default, codes, effective, capabilities, approval}`
 *     · `default` is the full 36-bit map (`allow|ask|deny`) — 35 functional
 *       bits plus `guest.policy` (the host-only policy API itself);
 *     · `approval` is `{mode: "deny"|"ask-host", timeout_s}` (T804).
 *   `PUT /api/policy/guest` accepts `{default, codes}` or a flat map plus
 *     `approval`; this UI sends `{default: <full map>, approval}`. `codes`
 *     (per-code overrides) has its own endpoints and is not edited here, so it
 *     is deliberately not sent back (sending `codes: {}` would be a no-op today
 *     but the contract says "only what this screen owns").
 *
 * Three things the card assumed that the daemon does not actually expose are
 * kept out of the payload and rendered as honest gap copy in the component:
 *   1. there is no per-guest "visible sessions / project whitelist / event
 *      stream / file root" field in the policy document — data visibility is
 *      the capability bits below plus T803 `SessionScope`;
 *   2. there is no relay channel list or per-channel close endpoint (§19 layer
 *      3: only `rotate-key` drops every open channel);
 *   3. there is no policy-change audit (who / before / after) route — the audit
 *      ring only carries `guest.denied` / `guest.ask` / `permission.resolved`.
 *
 * Pure so `scripts/guest-policy.test.mjs` can drive every transition without
 * React or a browser.
 */

import { t } from './i18n';

/** `/api/info.capabilities` bit that says the §43 policy routes exist. */
export const GUEST_POLICY_CAPABILITY = 'guest.policy';

export const POLICY_STATES = ['allow', 'ask', 'deny'] as const;
export type PolicyState = (typeof POLICY_STATES)[number];

export const APPROVAL_MODES = ['ask-host', 'deny'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export interface ApprovalPolicy {
  mode: ApprovalMode;
  timeout_s: number;
}

export interface GuestPolicyState {
  /** Full capability map from `GET /api/policy/guest.default`. */
  default: Record<string, PolicyState>;
  /** `approval` (T804), or `null` on a response without it. */
  approval: ApprovalPolicy | null;
  /** Capability names the server advertises in matrix order. */
  capabilities: string[];
}

/* ------------------------------------------------------------------ groups */

export type PolicyGroupKey = 'data' | 'function' | 'host' | 'approval' | 'other';

export interface PolicyGroupDef {
  key: PolicyGroupKey;
  labelKey: string;
}

/** The four groups the card asks for; `other` only appears for future bits. */
export const POLICY_GROUPS: readonly PolicyGroupDef[] = [
  { key: 'data', labelKey: 'settings.guestPolicy.group.data' },
  { key: 'function', labelKey: 'settings.guestPolicy.group.function' },
  { key: 'host', labelKey: 'settings.guestPolicy.group.host' },
  { key: 'approval', labelKey: 'settings.guestPolicy.group.approval' },
];

/**
 * Every guest-toggleable capability bit, in contract §43.3 order, filed under
 * exactly one group. `guest.policy` is deliberately absent: it is the policy
 * API itself (host-only, §43.5 rule 4) and must never be presented as a switch
 * a host can hand to a visitor.
 */
export const GROUP_BITS: Record<Exclude<PolicyGroupKey, 'other'>, readonly string[]> = {
  data: [
    'sessions.list',
    'sessions.read',
    'agents.list',
    'projects.list',
    'projects.select',
    'files.read',
    'git.read',
    'questions.answer',
    'insights.read',
    'info.read',
  ],
  function: [
    'sessions.create',
    'sessions.prompt',
    'sessions.manage',
    'sessions.abort',
    'agents.use',
    'agents.select',
    'agents.tools',
    'agents.manage',
    'projects.add',
    'projects.remove',
    'files.write',
    'git.write',
    'media.generate',
    'settings.read',
    'settings.write',
    'providers.manage',
    'mcp.manage',
    'imports.run',
    'pairing.manage',
    'restart',
    'workspaces.manage',
  ],
  host: ['pty.open', 'shell.jobs', 'files.upload'],
  approval: ['permissions.approve'],
};

const KNOWN_BITS = new Set<string>([...Object.values(GROUP_BITS).flat(), GUEST_POLICY_CAPABILITY]);

export function capabilityLabelKey(capability: string): string {
  return `settings.guestPolicy.bit.${capability}.label`;
}

export function capabilityDescKey(capability: string): string {
  return `settings.guestPolicy.bit.${capability}.desc`;
}

export function policyGroupOf(capability: string): PolicyGroupKey | null {
  for (const group of POLICY_GROUPS) {
    if (GROUP_BITS[group.key as Exclude<PolicyGroupKey, 'other'>].includes(capability)) {
      return group.key;
    }
  }
  return null;
}

/** i18n key of the group a capability (or an audit row) belongs to. */
export function policyGroupLabelKey(capability: string | null): string {
  return `settings.guestPolicy.group.${policyGroupOf(capability ?? '') ?? 'other'}`;
}

export interface PolicyGroupView {
  key: PolicyGroupKey;
  labelKey: string;
  bits: string[];
}

/** Capabilities grouped for rendering; unknown future bits go to `other`. */
export function groupedPolicyBits(capabilities: readonly string[]): PolicyGroupView[] {
  const views: PolicyGroupView[] = [];
  for (const group of POLICY_GROUPS) {
    const bits = capabilities.filter(
      (capability) =>
        capability !== GUEST_POLICY_CAPABILITY &&
        GROUP_BITS[group.key as Exclude<PolicyGroupKey, 'other'>].includes(capability),
    );
    if (bits.length > 0) views.push({ key: group.key, labelKey: group.labelKey, bits });
  }
  const unknown = capabilities.filter(
    (capability) => capability !== GUEST_POLICY_CAPABILITY && !KNOWN_BITS.has(capability),
  );
  if (unknown.length > 0) {
    views.push({
      key: 'other',
      labelKey: 'settings.guestPolicy.group.other',
      bits: unknown,
    });
  }
  return views;
}

/* ------------------------------------------------------------------- gate */

/**
 * §43.5 rule 4 / §43.8: the block is shown only when the daemon advertises
 * `guest.policy`. A caller whose role is known and is **not** `host` gets
 * nothing either: even an `admin` visitor is refused by the policy route
 * (`_require_host` in `guest_policy_api.py`), so rendering controls would only
 * produce 403s. A pre-T824 daemon has the capability but no `actor_role`; it
 * is not treated as a demotion because the route itself is host-only.
 */
export function canManageGuestPolicy(capabilities: unknown, actorRole: unknown): boolean {
  if (!Array.isArray(capabilities) || !capabilities.includes(GUEST_POLICY_CAPABILITY)) {
    return false;
  }
  if (actorRole === undefined || actorRole === null) return true;
  return actorRole === 'host';
}

/* ------------------------------------------------------------------ parse */

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const record = recordOf(value);
  return record && Array.isArray(record.items) ? (record.items as unknown[]) : [];
}

function parseStates(value: unknown): Record<string, PolicyState> | null {
  const record = recordOf(value);
  if (!record) return null;
  const out: Record<string, PolicyState> = {};
  for (const [capability, raw] of Object.entries(record)) {
    if (typeof raw === 'string' && (POLICY_STATES as readonly string[]).includes(raw)) {
      out[capability] = raw as PolicyState;
    }
  }
  return out;
}

export function parseApprovalPolicy(raw: unknown): ApprovalPolicy | null {
  const record = recordOf(raw);
  if (!record) return null;
  const mode = record.mode === 'ask-host' || record.mode === 'deny' ? record.mode : null;
  const timeout = parseTimeoutSeconds(record.timeout_s);
  if (!mode || timeout === null) return null;
  return { mode, timeout_s: timeout };
}

/** A positive finite number of seconds, from a number or an input string. */
export function parseTimeoutSeconds(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Parse `GET /api/policy/guest` (and the PUT response, same shape). */
export function parseGuestPolicy(raw: unknown): GuestPolicyState | null {
  const record = recordOf(raw);
  if (!record) return null;
  const states = parseStates(record.default);
  if (!states) return null;
  const capabilities = Array.isArray(record.capabilities)
    ? record.capabilities.filter((item): item is string => typeof item === 'string')
    : Object.keys(states);
  return {
    default: states,
    approval: parseApprovalPolicy(record.approval),
    capabilities,
  };
}

/* --------------------------------------------------------------- mutation */

export function withPolicyBit(
  state: GuestPolicyState,
  capability: string,
  value: PolicyState,
): GuestPolicyState {
  if (state.default[capability] === value) return state;
  return { ...state, default: { ...state.default, [capability]: value } };
}

export function withApprovalMode(state: GuestPolicyState, mode: ApprovalMode): GuestPolicyState {
  if (!state.approval || state.approval.mode === mode) return state;
  return { ...state, approval: { ...state.approval, mode } };
}

export function withApprovalTimeout(state: GuestPolicyState, value: unknown): GuestPolicyState {
  if (!state.approval) return state;
  const timeout = parseTimeoutSeconds(value);
  if (timeout === null || timeout === state.approval.timeout_s) return state;
  return { ...state, approval: { ...state.approval, timeout_s: timeout } };
}

function stableStates(map: Record<string, PolicyState>): string {
  return Object.keys(map)
    .sort()
    .map((key) => `${key}=${map[key]}`)
    .join('&');
}

export function policyDirty(
  saved: GuestPolicyState | null,
  draft: GuestPolicyState | null,
): boolean {
  if (!saved || !draft) return false;
  if (stableStates(saved.default) !== stableStates(draft.default)) return true;
  return JSON.stringify(saved.approval) !== JSON.stringify(draft.approval);
}

/* ------------------------------------------------------------- PUT / save */

export interface PolicyPutBody {
  default: Record<string, PolicyState>;
  approval?: ApprovalPolicy;
}

/** The exact `PUT /api/policy/guest` body this screen owns. */
export function buildPolicyPutBody(state: GuestPolicyState): PolicyPutBody {
  const body: PolicyPutBody = { default: { ...state.default } };
  if (state.approval) {
    body.approval = { mode: state.approval.mode, timeout_s: state.approval.timeout_s };
  }
  return body;
}

export interface PersistPolicyIo {
  put: (body: PolicyPutBody) => Promise<unknown>;
  /** Called once optimistically, then again with the settled state. */
  apply: (state: GuestPolicyState) => void;
}

export interface PersistPolicyResult {
  ok: boolean;
  state: GuestPolicyState;
  error?: unknown;
}

/**
 * Optimistic save: apply the draft first, PUT it, adopt the server's answer on
 * success; on any failure roll back to the last saved state.
 */
export async function persistGuestPolicy(
  previous: GuestPolicyState,
  next: GuestPolicyState,
  io: PersistPolicyIo,
): Promise<PersistPolicyResult> {
  io.apply(next);
  try {
    const raw = await io.put(buildPolicyPutBody(next));
    const parsed = parseGuestPolicy(raw);
    const state = parsed ?? next;
    io.apply(state);
    return { ok: true, state };
  } catch (error) {
    io.apply(previous);
    return { ok: false, state: previous, error };
  }
}

/* --------------------------------------------------------------- error copy */

function errorFields(error: unknown): { status: number | null; code: string; message: string } {
  const record = recordOf(error);
  const body = recordOf(record?.body);
  const status = typeof record?.status === 'number' ? record.status : null;
  const code = textOf(record?.code) ?? textOf(body?.code) ?? '';
  const message =
    textOf(record?.message) ?? textOf(body?.message) ?? (typeof error === 'string' ? error : '');
  return { status, code, message };
}

/** Readable, localised copy for a policy / approval failure. */
export function policyErrorText(error: unknown): string {
  const { status, code, message } = errorFields(error);
  if (status === 403 || code === 'guest_forbidden' || code === 'host_only') {
    return t('settings.guestPolicy.error.forbidden');
  }
  if (status === 422 || code === 'invalid_policy') {
    return message
      ? t('settings.guestPolicy.error.invalid', { message })
      : t('settings.guestPolicy.error.invalidGeneric');
  }
  if (message) return t('settings.guestPolicy.error.failed', { message });
  return t('settings.guestPolicy.error.failedGeneric');
}

/* ------------------------------------------------------ host-only approvals */

export interface HostOnlyRequester {
  id: string | null;
  label: string | null;
  channel: string | null;
}

export interface HostOnlyApproval {
  id: string;
  session: string | null;
  capability: string;
  title: string;
  status: string;
  decision: 'allow' | 'deny' | null;
  by: string | null;
  reason: string | null;
  requestedBy: HostOnlyRequester;
  createdAt: string | null;
  expiresAt: string | null;
  resolvedAt: string | null;
}

function parseRequester(raw: unknown): HostOnlyRequester {
  const record = recordOf(raw);
  return {
    id: textOf(record?.id),
    label: textOf(record?.label),
    channel: textOf(record?.channel),
  };
}

function parseApprovalRow(raw: unknown): HostOnlyApproval | null {
  const record = recordOf(raw);
  if (!record || record.host_only !== true) return null;
  const id = textOf(record.id);
  if (!id) return null;
  const capability = textOf(record.capability) ?? textOf(record.tool) ?? 'unknown';
  return {
    id,
    session: textOf(record.session),
    capability,
    title: textOf(record.title) ?? capability,
    status: textOf(record.status) ?? 'pending',
    decision: record.decision === 'allow' || record.decision === 'deny' ? record.decision : null,
    by: textOf(record.by),
    reason: textOf(record.reason),
    requestedBy: parseRequester(record.requested_by),
    createdAt: textOf(record.created_at),
    expiresAt: textOf(record.expires_at),
    resolvedAt: textOf(record.resolved_at),
  };
}

/** `GET /api/permissions` → only the `host_only: true` rows (T804). */
export function parseHostOnlyApprovals(raw: unknown): HostOnlyApproval[] {
  return listOf(raw)
    .map(parseApprovalRow)
    .filter((row): row is HostOnlyApproval => row !== null);
}

export interface PendingApprovalView {
  item: HostOnlyApproval;
  remainingSeconds: number | null;
}

export interface ApprovalQueueView {
  pending: PendingApprovalView[];
  timedOut: HostOnlyApproval[];
}

export function approvalRemainingSeconds(item: HostOnlyApproval, nowMs: number): number | null {
  if (!item.expiresAt) return null;
  const expires = Date.parse(item.expiresAt);
  if (Number.isNaN(expires)) return null;
  return Math.max(0, Math.ceil((expires - nowMs) / 1000));
}

/**
 * Split the host-only queue into still-pending cards and timed-out rows.
 *
 * A pending row whose `expires_at` is already past is treated as timed out on
 * the client even before the next `GET /api/permissions` sweep answers, so the
 * countdown reaching 0 removes the card immediately; the row then shows in the
 * marked timeout list instead of vanishing without explanation.
 */
export function splitApprovalQueue(
  items: readonly HostOnlyApproval[],
  nowMs: number,
): ApprovalQueueView {
  const pending: PendingApprovalView[] = [];
  const timedOut: HostOnlyApproval[] = [];
  for (const item of items) {
    if (item.status === 'pending') {
      const expires = item.expiresAt ? Date.parse(item.expiresAt) : Number.NaN;
      if (!Number.isNaN(expires) && expires <= nowMs) {
        timedOut.push({ ...item, reason: item.reason ?? 'timeout' });
      } else {
        pending.push({ item, remainingSeconds: approvalRemainingSeconds(item, nowMs) });
      }
    } else if (item.status === 'resolved' && item.reason === 'timeout') {
      timedOut.push(item);
    }
  }
  timedOut.sort((a, b) =>
    (b.resolvedAt ?? b.expiresAt ?? '').localeCompare(a.resolvedAt ?? a.expiresAt ?? ''),
  );
  return { pending, timedOut };
}

export interface ApprovalDecisionBody {
  decision: 'allow' | 'deny';
  by: 'web';
}

export function approvalDecisionBody(decision: 'allow' | 'deny'): ApprovalDecisionBody {
  return { decision, by: 'web' };
}

export interface DecisionIo {
  post: (id: string, body: ApprovalDecisionBody) => Promise<unknown>;
  apply: (items: HostOnlyApproval[]) => void;
}

export interface DecisionResult {
  ok: boolean;
  items: HostOnlyApproval[];
  error?: unknown;
}

/** Optimistically remove the card, POST the decision, roll back on failure. */
export async function submitHostOnlyDecision(
  items: HostOnlyApproval[],
  id: string,
  decision: 'allow' | 'deny',
  io: DecisionIo,
): Promise<DecisionResult> {
  const next = items.filter((item) => item.id !== id);
  io.apply(next);
  try {
    await io.post(id, approvalDecisionBody(decision));
    return { ok: true, items: next };
  } catch (error) {
    io.apply(items);
    return { ok: false, items, error };
  }
}

/* ------------------------------------------------------------ denied audit */

export const DENIED_AUDIT_LIMIT = 50;

export interface DeniedAuditRow {
  type: 'guest.denied';
  capability: string | null;
  method: string | null;
  path: string | null;
  channel: string | null;
  at: string | null;
}

/**
 * `GET /api/policy/guest/denied?limit=N` → `{items, total}`.
 *
 * Only `guest.denied` belongs in this list (the card's 「它到底试了什么」);
 * `guest.ask` / `permission.resolved` are different audit kinds. The server
 * payload also carries `code_id` (a credential digest, §44.3) — it is not in
 * this view model at all, so it cannot reach the DOM. Newest first.
 */
export function parseDeniedAudit(raw: unknown, limit = DENIED_AUDIT_LIMIT): DeniedAuditRow[] {
  const rows: DeniedAuditRow[] = [];
  for (const entry of listOf(raw)) {
    const record = recordOf(entry);
    if (!record || record.type !== 'guest.denied') continue;
    rows.push({
      type: 'guest.denied',
      capability: textOf(record.capability),
      method: textOf(record.method),
      path: textOf(record.path),
      channel: textOf(record.channel),
      at: textOf(record.at),
    });
  }
  if (limit <= 0) return [];
  return rows.slice(-limit).reverse();
}

/** `YYYY-MM-DD HH:mm` in the viewer's timezone; unparseable values verbatim. */
export function formatAuditStamp(value: string | null): string | null {
  if (!value) return null;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}`
  );
}
