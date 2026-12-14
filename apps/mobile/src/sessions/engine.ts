/**
 * Which engine a session runs on — and what the UI may show for it (T818).
 *
 * The service (T812) gives every session an `engine` field. Three wire shapes
 * matter, and they are the same rules the web console applies:
 *
 *   `engine="nini"`, `agent=null`      built-in engine; the model picker stays
 *   `engine=<id>`,   `agent=<id>`      a configured agent; **it** owns the model
 *   `engine="echo"`, `agent/model=null` the virtual fallback: no agent, no
 *                                       model, no project — and never the word
 *                                       “echo” on screen
 *   no `engine` (old daemon)           `agent == null && model != null` ⇒ the
 *                                       built-in engine; otherwise follow `agent`
 *
 * This module owns those rules once, so the context strip, the row meta line
 * and the new-session sheet cannot disagree. Dependency-light (only the policy
 * module) so `scripts/new-session.test.mjs` can compile it with `tsc` and
 * import the result — the same premise as `sessions/context-bar.ts`.
 */

import { canSelectProject, type TransportKind } from './policy';

export const NINI_ENGINE = 'nini';
export const ECHO_ENGINE = 'echo';

/** A session row as this module reads it (the SDK row is assignable). */
export type SessionRowLike = { [key: string]: unknown } | null | undefined;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The session's engine, resolved through the compatibility matrix.
 *
 * `null` = the row says nothing (an old daemon / the demo stub): the UI keeps
 * its pre-T812 behaviour and treats it as the built-in engine.
 */
export function sessionEngine(session: SessionRowLike): string | null {
  if (!session) return null;
  const engine = text(session.engine);
  if (engine) return engine;
  const agent = text(session.agent);
  if (agent) return agent;
  // Old daemon: `agent` is null exactly for the built-in engine, and a real
  // model is what distinguishes it from the demo/echo placeholder.
  if (text(session.model)) return NINI_ENGINE;
  return null;
}

/** True only for an explicit echo row — never inferred from a missing agent. */
export function isEchoSession(session: SessionRowLike): boolean {
  return sessionEngine(session) === ECHO_ENGINE;
}

/** True for the built-in engine (explicit `nini`, or an old row with no engine). */
export function isPrimaryEngine(engine: string | null): boolean {
  return engine === null || engine === NINI_ENGINE;
}

/** The agent chip/picker is shown for every non-echo session. */
export function sessionShowsAgent(session: SessionRowLike): boolean {
  return !isEchoSession(session);
}

/**
 * Where the session's project marker (chip, row path, picker) belongs at all:
 * an echo session has none, and a caller without `projects.select` never sees
 * one — not even the internal bucket name (contract §43.4.1).
 */
export function sessionShowsProject(
  session: SessionRowLike,
  capabilities: unknown,
  transport: TransportKind,
  effective?: unknown,
): boolean {
  if (isEchoSession(session)) return false;
  return canSelectProject(capabilities, transport, effective);
}

/**
 * The model control's three states.
 *
 *   `picker`   → this engine's model is chosen here; `ModelSheet` may open
 *   `readonly` → a sentence is shown, the sheet must **not** open
 *   `hidden`   → there is no model at all (echo)
 */
export type ModelControlMode = 'picker' | 'readonly' | 'hidden';

export interface ModelControl {
  mode: ModelControlMode;
  /** i18n key for the one-line explanation when the sheet cannot open. */
  reasonKey: string | null;
}

export interface ModelControlInput {
  /** `engine` of the session, or the agent id picked for a new session. */
  engine: string | null;
  /** The pick is the built-in engine (`transport === "core"` / synthesized row). */
  primary: boolean;
  /**
   * The daemon advertises `sessions.model` (an existing session only — a pick
   * for a **new** session is `PUT /api/providers/default` and needs no bit).
   */
  canSwitch?: boolean;
  /** The per-agent capability map said the agent has no model switch. */
  agentSupportsModel?: boolean | null;
}

/** The one place the three states are decided. */
export function modelControl(input: ModelControlInput): ModelControl {
  const engine = text(input.engine);
  if (engine === ECHO_ENGINE) return { mode: 'hidden', reasonKey: null };
  if (!input.primary) {
    // The agent owns its model; a picker here would send a `model` the daemon
    // answers with 422 `model_not_applicable` (T812).
    return { mode: 'readonly', reasonKey: 'mobile.context.model.agentManaged' };
  }
  if (input.canSwitch === false) {
    return { mode: 'readonly', reasonKey: 'mobile.context.model.daemonReadonly' };
  }
  if (input.agentSupportsModel === false) {
    return { mode: 'readonly', reasonKey: 'mobile.context.model.agentManaged' };
  }
  return { mode: 'picker', reasonKey: null };
}

/** Model control for an existing session row (see the matrix above). */
export function sessionModelControl(
  session: SessionRowLike,
  input: { canSwitch?: boolean; agentSupportsModel?: boolean | null } = {},
): ModelControl {
  const engine = sessionEngine(session);
  return modelControl({
    engine,
    primary: isPrimaryEngine(engine),
    canSwitch: input.canSwitch,
    agentSupportsModel: input.agentSupportsModel,
  });
}

/**
 * The session row's meta line (`cwd || model || '—'` today).
 *
 * Without a project scope the path is itself a project marker — a guest must
 * not see the host's directory — so the model (or the dash) stands in for it.
 */
export function sessionRowMeta(session: SessionRowLike, projectVisible: boolean): string {
  if (projectVisible && !isEchoSession(session)) {
    const cwd = text(session?.cwd);
    if (cwd) return cwd;
  }
  return text(session?.model);
}
