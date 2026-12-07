/**
 * Background shell jobs (`GET /api/shell/jobs?session=<id>`) — the tail
 * `background` block's input.
 *
 * The row is auxiliary (one folded line under the transcript), so every rule
 * here is tolerant: a payload the console does not understand degrades to "no
 * jobs" instead of throwing, and a malformed entry is dropped rather than
 * rendered as a blank row. The daemon advertises `shell.background` only when
 * it really serves the route (§25: a pre-adapter owns its own terminal), which
 * is the single gate that keeps an old service from earning a 404.
 */

import type { ShellJobLike } from './transcript';

export const SHELL_BACKGROUND_CAPABILITY = 'shell.background';

/** `true` only when the daemon literally advertises the jobs bit. */
export function hasShellBackground(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(SHELL_BACKGROUND_CAPABILITY);
}

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** One wire row → `ShellJobLike`; `null` when it has no usable id. */
export function parseShellJob(raw: unknown): ShellJobLike | null {
  const r = rec(raw);
  // The service spells the id `job_id`; the transcript's structural input uses
  // `id`. Accept both so a future simplification does not silently drop rows.
  const id = (str(r.job_id) || str(r.id)).trim();
  if (!id) return null;
  const job: ShellJobLike = { id };
  const command = str(r.command);
  if (command) job.command = command;
  const status = str(r.status);
  if (status) job.status = status;
  const startedAt = str(r.started_at);
  if (startedAt) job.started_at = startedAt;
  job.exit_code = num(r.exit_code);
  return job;
}

/**
 * `{ "items": [ … ] }` → the tail block's jobs. A missing/non-array `items`
 * (old service, proxy error page) yields `[]`; duplicate ids keep the first.
 */
export function parseShellJobs(payload: unknown): ShellJobLike[] {
  const items = rec(payload).items;
  if (!Array.isArray(items)) return [];
  const jobs: ShellJobLike[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const job = parseShellJob(item);
    if (!job || seen.has(job.id)) continue;
    seen.add(job.id);
    jobs.push(job);
  }
  return jobs;
}
