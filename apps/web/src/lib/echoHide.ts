/**
 * T1284 / EVAL-20261214-001 — hidden identity of the server-side echo bucket.
 *
 * The echo area is a data-layer-only project: `sessions.project_id = "echo"`,
 * `sessions.cwd = $NINI_HOME/echo` (contract §43.4 / §45.3). `build_session`
 * masks `project_id` and `path` to `null` on the wire, and it keeps masking
 * them after `PATCH {agent: "nini"}` rebinds the session to the built-in
 * engine (`bind_session_agent` leaves the project column untouched). The
 * protocol `Session` model declares both fields with `exclude_if=...is None`,
 * so a list read can carry `project_id: null` while the PATCH acknowledgement
 * / `session.updated` frame omits the key entirely; the remaining stable marker
 * on every path is `cwd: <NINI_HOME>/echo` plus the absence of a project id.
 *
 * Every visible surface (sidebar project marker, context-bar project chip,
 * file panel banner, terminal cwd) must treat that row as having **no
 * project** and must never print the internal `echo` path or label. A real
 * registered project — even one literally named `echo` — carries a project id
 * in the list/read payload and is never matched here.
 *
 * Dependency-free so the pure modules and node tests can import it directly.
 */

const ECHO_BUCKET = 'echo';

export interface EchoBucketSessionLike {
  engine?: unknown;
  agent?: unknown;
  model?: unknown;
  project_id?: unknown;
  path?: unknown;
  cwd?: unknown;
}

function basenameOfPath(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!trimmed) return '';
  const cut = trimmed.lastIndexOf('/');
  return cut < 0 ? trimmed : trimmed.slice(cut + 1);
}

/**
 * `true` for an echo-engine session or an echo-bucket row (data-layer
 * `project_id="echo"`, wire `project_id: null` — or the key omitted by
 * `exclude_if` on PATCH/event payloads — plus cwd basename `echo`).
 *
 * A real project id always wins: any non-empty `project_id` returns `false`,
 * so a user project named `echo` keeps its label. A session in a directory
 * whose basename is not `echo` is never matched either (legacy rows with no
 * project_id keep the cwd-basename fallback).
 */
export function isEchoBucketSession(
  session: EchoBucketSessionLike | null | undefined,
): boolean {
  if (!session || typeof session !== 'object') return false;
  if (session.engine === ECHO_BUCKET || session.agent === ECHO_BUCKET) return true;
  if (session.project_id !== null && session.project_id !== undefined) return false;
  return basenameOfPath(session.cwd) === ECHO_BUCKET;
}
