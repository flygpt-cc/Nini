/**
 * Where a freshly paired phone lands (T826) — one decision, pure and testable.
 *
 * B scans A's QR, connects, and the card says: 切到 echo 项目 → 打开最近有活动
 * 的 root 会话 → 空态兜底. This module is that sentence as code.
 *
 * **The scope is the service's, not this module's.** A guest's `GET /api/sessions`
 * is already filtered by `nini_service.scope.SessionScope` to
 * `project_id == "echo"` plus the guest's own sessions, and an echo row's
 * `project_id` is **masked to `null` on the wire** (`models.build_session`), so
 * a client cannot ask for `?project=echo` (that is `404 project_not_found` —
 * "echo" is a storage bucket, not a project row) and must not try to. So
 * "the echo area" = "whatever this guest's list already holds"; the only thing
 * left for the client to decide is **which row to open** and **what to say when
 * there is none**.
 *
 * Two rules that keep it honest:
 *
 *   - **Only root sessions.** A subagent row (`kind="subagent"` / `parent_id`)
 *     is folded into its parent (contract §33) and is never a place to land.
 *   - **Never create.** No session, no "default conversation": an empty area is
 *     the host's answer ("主机还没给你开会话区"), and silently creating a row
 *     would hand a guest their own private bucket while pretending it is the
 *     shared one.
 *
 * Dependency-free (no React, no store) so `scripts/pairing-landing.test.mjs`
 * compiles it alone with `tsc`.
 */

/**
 * The one role that is *not* a guest (`nini_service.guest_policy.actor_role`).
 *
 * Everything else — `member`, `admin`, or a word a future daemon invents — is a
 * paired guest: `admin` is a guest with more rights (it may manage pairings),
 * never a host, and an unrecognised value must not be promoted by a typo.
 */
const HOST_ROLE = 'host';

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Is this session a landing target? Root only.
 *
 * A row is a subagent when the daemon says so (`kind`) or when it names a
 * parent; either is enough, because one of the two is missing on an older
 * daemon and a half-read row would still be wrong to open.
 */
export function isRootSession(row: unknown): boolean {
  if (!row || typeof row !== 'object') return false;
  const record = row as Record<string, unknown>;
  if (text(record.parent_id)) return false;
  return text(record.kind || 'root') !== 'subagent';
}

function updatedAtOf(row: Record<string, unknown>): number {
  const value = Date.parse(text(row.updated_at));
  return Number.isFinite(value) ? value : 0;
}

/**
 * The most recently active root session, or `null`.
 *
 * `GET /api/sessions` already answers `updated_at DESC, id DESC`, but the store
 * merges event-driven updates into the same map, so the sort is re-applied
 * here (newest first, `id` breaking ties the same way the daemon does) rather
 * than trusting insertion order.
 */
export function pickLandingSession(rows: readonly unknown[] | null | undefined): string | null {
  if (!Array.isArray(rows)) return null;
  let best: { id: string; at: number } | null = null;
  for (const row of rows) {
    if (!isRootSession(row)) continue;
    const record = row as Record<string, unknown>;
    const id = text(record.id);
    if (!id) continue;
    const at = updatedAtOf(record);
    if (!best || at > best.at || (at === best.at && id > best.id)) best = { id, at };
  }
  return best?.id ?? null;
}

/** Who is asking. `null` = `/api/info` has not answered yet (old daemon too). */
export type PairingRole = 'host' | 'guest' | null;

export function pairingRole(actorRole: unknown, effectiveSource?: unknown): PairingRole {
  // T1304: `nini pair --host` keeps `actor_role = "admin"` (so the client hides
  // host-only management UI) but `effective.source = "host"` marks the actor as
  // the host. Exact match only, before the role fallback.
  if (effectiveSource === 'host') return 'host';
  const role = text(actorRole);
  if (!role) return null;
  if (role === HOST_ROLE) return 'host';
  return 'guest';
}

export type LandingPlan =
  /** Not a guest (or the role is still unknown): keep the normal session list. */
  | { kind: 'host' }
  /** Wait one more frame: the list has not landed, so "empty" is not known yet. */
  | { kind: 'wait' }
  | { kind: 'open'; sessionId: string }
  | { kind: 'empty' };

export interface LandingInput {
  rows: readonly unknown[] | null | undefined;
  /** `actor_role` from `/api/info`. */
  actorRole: unknown;
  /** `effective.source` from `/api/info` — `"host"` marks a host-level pairing. */
  effectiveSource?: unknown;
  /** `sessionsHydrated` — the first list page of this scope has landed. */
  hydrated: boolean;
}

/**
 * The one landing decision.
 *
 * `wait` exists because the alternative is a lie: an effect that ran before the
 * first page landed would paint 「主机还没给你开会话区」 for a guest who has one
 * (the exact "empty flash" the session list already fights, see
 * `sessionsHydrated` in `StoreProvider`).
 */
export function landingPlan(input: LandingInput): LandingPlan {
  const role = pairingRole(input.actorRole, input.effectiveSource);
  if (role === 'host') return { kind: 'host' };
  if (role === null) return { kind: 'wait' };
  if (!input.hydrated) return { kind: 'wait' };
  const sessionId = pickLandingSession(input.rows);
  return sessionId ? { kind: 'open', sessionId } : { kind: 'empty' };
}

/**
 * Copy for the empty visitor area — the host owns the bucket, so the sentence
 * blames nobody and offers nothing a guest cannot do (they cannot create one).
 */
export const VISITOR_AREA_EMPTY = {
  titleKey: 'mobile.visitor.empty.title',
  bodyKey: 'mobile.visitor.empty.body',
} as const;
