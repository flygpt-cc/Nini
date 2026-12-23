/**
 * Background shell jobs on the phone (`GET /api/shell/jobs`) — the data behind
 * the transcript's tail `background` row (design §7, contract §25).
 *
 * There is **no** shell-job event on the wire (unlike subagents, which push
 * `session.subagents`): the row can only be *pulled*. Three moments pull it —
 * opening / switching a session, the end of a turn (`turn.finished`), and the
 * app coming back to the foreground (which already re-opens the session).
 *
 * This module owns everything about the pull that is worth pinning down:
 *
 *   1. the capability gate — no `shell.background` in `/api/info.capabilities`
 *      ⇒ zero requests (a pre-§25 daemon owns its own terminal);
 *   2. the path — always `?session=<id>`; there is no "every session" read;
 *   3. per-session in-flight dedupe — the three triggers can overlap (foreground
 *      resume right as a turn finishes) and must collapse into one request;
 *   4. session switch clears the rows of the session being left (design §7) so
 *      one conversation's jobs never paint under another;
 *   5. failure is silent: no error banner, no exception — just "no jobs".
 *
 * Dependency-free on purpose (`import type` only, erased by node's type
 * stripping), so `scripts/jobs.test.mjs` imports this file directly.
 */

import type { ShellJobLike } from '../transcript/blocks';

/** `/api/info.capabilities` bit that makes `/api/shell/jobs` meaningful. */
export const JOBS_CAPABILITY = 'shell.background';
/** T1376: per-agent background jobs (opencode's `sessions.jobs`). */
export const SESSION_JOBS_CAPABILITY = 'sessions.jobs';

/** True when the daemon advertises background shell jobs (or agent jobs). */
export function hasJobsCapability(capabilities: readonly string[] | null | undefined): boolean {
  return (
    Array.isArray(capabilities) &&
    (capabilities.includes(JOBS_CAPABILITY) || capabilities.includes(SESSION_JOBS_CAPABILITY))
  );
}

/** The one read the phone makes: one session's jobs, newest state. */
export function jobsPath(sessionId: string): string {
  return `/api/shell/jobs?session=${encodeURIComponent(sessionId)}`;
}

/**
 * `{"items": [...]}` → the rows worth drawing.
 *
 * Total on purpose: a service that answers `{}`, a bare array or a list with a
 * malformed row must leave the tail row off instead of mounting a half row.
 * Unknown extra fields are dropped — the block only renders these five.
 */
export function parseJobs(raw: unknown): ShellJobLike[] {
  const items = (raw as { items?: unknown } | null | undefined)?.items;
  if (!Array.isArray(items)) return [];
  const jobs: ShellJobLike[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    // T1376: daemon rows use `job_id`, agent rows carry both; accept either.
    const id =
      typeof row.id === 'string' && row.id !== ''
        ? row.id
        : typeof row.job_id === 'string' && row.job_id !== ''
          ? row.job_id
          : '';
    if (!id) continue;
    jobs.push({
      id,
      ...(typeof row.command === 'string' ? { command: row.command } : {}),
      ...(typeof row.status === 'string' ? { status: row.status } : {}),
      ...(typeof row.started_at === 'string' ? { started_at: row.started_at } : {}),
      ...(typeof row.exit_code === 'number' ? { exit_code: row.exit_code } : {}),
    });
  }
  return jobs;
}

/** What the puller needs from the store; every member is easy to fake. */
export interface JobsControllerOptions {
  /** `shell.background` advertised (`/api/info.capabilities`). */
  capable: () => boolean;
  /**
   * Foreground guard (`pausedRef`): a paused app must not start a request. A
   * pre-§25 service is covered by `capable`, so this stays optional for tests.
   */
  canRequest?: () => boolean;
  /** `GET <path>` through whichever transport is live (direct or relay RPC). */
  fetch: (path: string) => Promise<unknown>;
  /** The new rows for a session (`[]` when it has none). */
  onJobs: (sessionId: string, jobs: ShellJobLike[]) => void;
  /** The session being left — its rows must not follow the user. */
  onClear: (sessionId: string) => void;
}

export interface JobsController {
  /**
   * Pull `sessionId`'s jobs. Returns `true` when a request actually ran and its
   * answer was applied; `false` for "gated", "deduped" or "failed".
   */
  load(sessionId: string): Promise<boolean>;
  /** `turn.finished` for the session on screen: refresh it once. */
  onTurnFinished(sessionId: string): void;
  /** Teardown / disconnect: forget the open session (rows are reset elsewhere). */
  reset(): void;
  /** Session that currently owns the rows (diagnostics / tests). */
  current(): string | null;
}

/**
 * One puller per connected store. `active` is the session the rows belong to;
 * a pull whose session is no longer active is dropped (it raced a switch).
 */
export function createJobsController(options: JobsControllerOptions): JobsController {
  let active: string | null = null;
  const inFlight = new Set<string>();

  const load = async (sessionId: string): Promise<boolean> => {
    if (!sessionId || !options.capable()) return false;
    if (options.canRequest && !options.canRequest()) return false;
    if (active !== sessionId) {
      // Switching sessions: the previous list must not linger (design §7).
      if (active !== null) options.onClear(active);
      active = sessionId;
    }
    // Same session, request already on the wire: the triggers overlap by design.
    if (inFlight.has(sessionId)) return false;
    inFlight.add(sessionId);
    try {
      const jobs = parseJobs(await options.fetch(jobsPath(sessionId)));
      // The answer may land after the user switched away: drop it.
      if (active !== sessionId) return false;
      options.onJobs(sessionId, jobs);
      return true;
    } catch {
      // No events exist for shell jobs and the row is decorative: a failed
      // pull is simply an absent row. Never a banner, never a throw.
      return false;
    } finally {
      inFlight.delete(sessionId);
    }
  };

  return {
    load,
    onTurnFinished(sessionId) {
      if (!sessionId) return;
      void load(sessionId);
    },
    reset() {
      active = null;
    },
    current: () => active,
  };
}
