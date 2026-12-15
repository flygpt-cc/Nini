/**
 * T818 — the three engine states the new-session UI is closed around.
 *
 * Contract §43.3: every session is served by exactly one **engine**:
 *
 *   - `"nini"` — the daemon's built-in runtime. It owns a model, so the model
 *     picker stays (the **only** place a picker is allowed);
 *   - `<agent-id>` — a configured external agent. It manages its own model:
 *     the UI shows a read-only line and never mounts a picker;
 *   - `"echo"` — the server-only fallback for a guest that may not use nini.
 *     It has no agent, no model and no project; the UI shows **nothing** about
 *     it and never prints the word.
 *
 * An older daemon (before T812) has no `engine` field. Its rows are inferred:
 * `agent == null && model != null` means the built-in engine (contract §43.4.1
 * compatibility matrix), a non-empty `agent` means that agent, and anything else
 * has no engine to speak of. The new-session picker synthesises the built-in
 * 「Nini 主引擎」 row when `/api/agents` is absent, so the picker and model
 * control stay usable there too.
 *
 * Pure and dependency-light (copy table + agent catalogue types) so the node
 * tests can load it directly.
 */

import {
  ECHO_ENGINE,
  NINI_ENGINE,
  agentById,
  type AgentCatalogue,
  type AgentInfo,
} from './agents';
import { t } from './i18n';
import { hasSessionModelCapability } from './sessionModel';
import { CORE_TRANSPORT } from './sessionAgentFilter';

/** The slice every rule needs; the store's `Session` is structurally compatible. */
export interface EngineSessionLike {
  engine?: unknown;
  agent?: unknown;
  model?: unknown;
  [key: string]: unknown;
}

/** The slice of `/api/info` the new-session picker reads. */
export interface EngineInfoLike {
  model?: string | null;
}

/** `true` for the daemon's own runtime (`builtin` or the legacy `core` transport). */
export function isCoreAgent(agent: AgentInfo | null | undefined): boolean {
  return Boolean(agent && (agent.builtin || agent.transport === CORE_TRANSPORT));
}

export function isNiniEngine(engine: string | null | undefined): boolean {
  return engine === NINI_ENGINE;
}

/** Echo is an internal bucket: never a label, badge or picker row. */
export function isEchoEngine(engine: string | null | undefined): boolean {
  return engine === ECHO_ENGINE;
}

/**
 * The engine a session is served by, including the pre-T812 inference.
 *
 * Order matters:
 *   1. an explicit `engine` wins (the daemon is the authority);
 *   2. a non-empty `agent` names that engine (legacy single/multi agent rows);
 *   3. **old daemon compatibility** — `agent == null && model != null` is the
 *      built-in engine (contract §43.4.1);
 *   4. otherwise `null` (nothing to show, no picker, no model).
 */
export function sessionEngine(session: EngineSessionLike | null | undefined): string | null {
  if (!session) return null;
  if (typeof session.engine === 'string' && session.engine) return session.engine;
  if (typeof session.agent === 'string' && session.agent) return session.agent;
  if (
    (session.agent === null || session.agent === undefined) &&
    typeof session.model === 'string' &&
    session.model
  ) {
    return NINI_ENGINE;
  }
  return null;
}

/* ------------------------------------------------------------- picker rows */

/** One row of the new-session agent picker. */
export interface EngineChoice {
  id: string;
  /** Visible text: 「Nini 主引擎」 for the built-in, the agent's own name else. */
  label: string;
  /** The built-in engine (badge / no remove action / no `agent` field needed). */
  core: boolean;
  /** A synthesised row (no `/api/agents` answer yet) rather than a catalogue row. */
  synthesized: boolean;
  /** The catalogue row, when one exists. */
  agent: AgentInfo | null;
}

function niniChoice(agent: AgentInfo | null): EngineChoice {
  return {
    id: agent?.id || NINI_ENGINE,
    label: t('engine.nini'),
    core: true,
    synthesized: agent === null,
    agent,
  };
}

/**
 * The picker rows: **built-in engine first**, then the catalogue order.
 *
 * `catalogue === null` (older daemon / before the first `/api/agents` answer)
 * still yields exactly one synthesised 「Nini 主引擎」 row — that is what keeps
 * the new-session picker and the model control usable on a pre-T812 daemon.
 * A row named `echo` is never offered (the parser already drops it).
 */
export function engineChoices(
  catalogue: AgentCatalogue | null | undefined,
  _info?: EngineInfoLike | null,
): EngineChoice[] {
  const items = catalogue?.items ?? [];
  const coreRow = items.find((item) => isCoreAgent(item)) ?? null;
  const rows: EngineChoice[] = [niniChoice(coreRow)];
  const seen = new Set([rows[0].id]);
  for (const agent of items) {
    if (isCoreAgent(agent) || agent.id === ECHO_ENGINE || seen.has(agent.id)) continue;
    seen.add(agent.id);
    rows.push({
      id: agent.id,
      label: agent.name || agent.id,
      core: false,
      synthesized: false,
      agent,
    });
  }
  return rows;
}

/** The effective picker row: the stored pick when it still exists, else the first. */
export function selectedEngineChoice(
  choices: readonly EngineChoice[],
  selection: unknown,
): EngineChoice | null {
  if (choices.length === 0) return null;
  const id = typeof selection === 'string' ? selection.trim() : '';
  return choices.find((choice) => choice.id === id) ?? choices[0];
}

/** The engine the **new-session** picker currently points at. */
export function newSessionEngine(
  catalogue: AgentCatalogue | null | undefined,
  info: EngineInfoLike | null | undefined,
  selection: unknown,
): string | null {
  return selectedEngineChoice(engineChoices(catalogue, info), selection)?.id ?? null;
}

/** The catalogue row a session-engine id names, when the catalogue still lists it. */
export function engineAgent(
  catalogue: AgentCatalogue | null | undefined,
  engine: string | null | undefined,
): AgentInfo | null {
  if (!engine || isNiniEngine(engine) || isEchoEngine(engine)) return null;
  return agentById(catalogue ?? null, engine);
}

/* --------------------------------------------------------- model control */

/**
 * What the model control is:
 *   - `picker`   — the only state that may render a selection control (nini);
 *   - `readonly` — a text line (external agent, or a daemon that cannot PATCH);
 *   - `hidden`   — no model control at all (nothing to name).
 */
export type ModelControlMode = 'picker' | 'readonly' | 'hidden';

/**
 * The model control for one engine state.
 *
 * `nini` keeps the picker: a new session writes `PUT /api/providers/default`,
 * an open conversation writes `PATCH … {model}` **when** the daemon advertises
 * `sessions.model` (an older daemon keeps the read-only line there). Any other
 * agent manages its own model, so there is never a picker.
 *
 * T1113: echo keeps the picker too. The picker is the **only** entry into
 * `ProviderDialog`; hiding it made the demo a dead end with no way to configure
 * the first real provider. The echo label carries no model name (T844 masks
 * `model` / `model_source`, the trigger shows `选择模型` + the demo tag), and a
 * pick on an echo conversation aims `PUT /api/providers/default` (there is no
 * session model to PATCH).
 */
export function modelControlMode(input: {
  engine: string | null | undefined;
  hasSession: boolean;
  capabilities: unknown;
}): ModelControlMode {
  const { engine, hasSession, capabilities } = input;
  if (!engine) return 'hidden';
  if (isEchoEngine(engine)) return 'picker';
  if (isNiniEngine(engine)) {
    if (!hasSession) return 'picker';
    return hasSessionModelCapability(capabilities) ? 'picker' : 'readonly';
  }
  return 'readonly';
}

/**
 * The read-only line for an external agent: the model it reports (when the
 * daemon sends one) followed by 「由该 agent 自己管理」. A daemon that omits the
 * model still says who owns it.
 */
export function agentManagedModelLabel(model: unknown): string {
  const name =
    typeof model === 'string' && model.trim() ? (model.split('/').pop() ?? model.trim()) : '';
  const note = t('engine.model.agentManaged');
  return name ? `${name} · ${note}` : note;
}
