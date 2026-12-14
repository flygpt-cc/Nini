/**
 * The new-session sheet's view model (T818).
 *
 * One pure function turns the store's raw inputs into exactly what
 * `NewSessionSheet` paints, so the three-state rules can be pinned without a
 * renderer (`scripts/new-session.test.mjs`):
 *
 *   1. the agent list is **Nini 主引擎 first**, then the catalogue; `echo` is
 *      never a row, and an empty catalogue (old daemon / `/api/agents` 404) is
 *      synthesized into the built-in row so the selector never disappears;
 *   2. the model row is a picker for the built-in engine, a read-only sentence
 *      for any other agent, and absent for `engine === "echo"`;
 *   3. the project selector renders only with `projects.select`; without it the
 *      sheet neither shows a project nor sends one;
 *   4. the create button is enabled only with `sessions.create` — a guest gets
 *      the readable reason up front instead of a 403 after a tap.
 *
 * Dependency-light (agents + policy + engine + i18n) so the node test compiles
 * it with the workspace `tsc`, the same premise as `sessions/context-bar.ts`.
 */

import { isPrimaryAgent, newSessionAgents, type AgentCatalogue } from '../agents/agents';
import { t } from '../i18n';
import { modelControl, type ModelControlMode } from './engine';
import {
  canCreateSession,
  canSelectProject,
  createBlockedReason,
  effectiveSourceNote,
  type TransportKind,
} from './policy';
import type { ProjectInfo } from './projects';

export interface NewSessionAgentChoice {
  id: string;
  label: string;
  /** The built-in engine: the model picker stays usable for this row. */
  primary: boolean;
  /** True when the daemon had no catalogue and we synthesized the row. */
  synthesized: boolean;
}

export interface NewSessionProjectChoice {
  id: string | null;
  label: string;
  selected: boolean;
}

export interface NewSessionView {
  agents: NewSessionAgentChoice[];
  selectedAgent: string;
  primarySelected: boolean;
  model: {
    mode: ModelControlMode;
    /** Model ref when one is known, else the localised “no model”. */
    label: string;
    /** Localised one-line explanation when the picker cannot open. */
    note: string | null;
  };
  projects: {
    visible: boolean;
    rows: NewSessionProjectChoice[];
  };
  create: {
    enabled: boolean;
    /** Localised sentence shown under a disabled create button. */
    note: string | null;
  };
  /**
   * T842 — readable `/api/info.effective.source` line, present **only** when the
   * daemon sent `effective`. Omitted from the object on an old daemon so the
   * view shape stays byte-identical to T818.
   */
  policySource?: string;
}

export interface NewSessionViewInput {
  catalogue: AgentCatalogue | null;
  /** The currently remembered binding (`store.selectedAgent`). */
  selectedAgent: string | null;
  capabilities: unknown;
  transport: TransportKind;
  /** `/api/info.effective` (T834); `undefined` on an old daemon. */
  effective?: unknown;
  /** `canUseRest && phase === 'online'`. */
  connected: boolean;
  projects: readonly ProjectInfo[];
  selectedProjectId?: string | null;
  /** `/api/info.model` — what the next built-in-engine session would use. */
  model: string | null;
}

/** The agent rows, with the built-in engine labeled 「Nini 主引擎」. */
export function newSessionAgentChoices(catalogue: AgentCatalogue | null): NewSessionAgentChoice[] {
  const rows = newSessionAgents(catalogue);
  const synthesized = (catalogue?.items.length ?? 0) === 0;
  return rows.map((agent) => {
    const primary = isPrimaryAgent(agent);
    return {
      id: agent.id,
      label: primary ? t('mobile.newSession.primary') : agent.name || agent.id,
      primary,
      synthesized: primary && synthesized,
    };
  });
}

/** The one place the sheet's content is decided. */
export function newSessionView(input: NewSessionViewInput): NewSessionView {
  const agents = newSessionAgentChoices(input.catalogue);
  const wanted = (input.selectedAgent ?? '').trim();
  const selected = agents.find((agent) => agent.id === wanted) ??
    agents[0] ?? {
      id: 'nini',
      label: t('mobile.newSession.primary'),
      primary: true,
      synthesized: true,
    };
  // Creation at the built-in engine is `PUT /api/providers/default`, so the
  // daemon's `sessions.model` bit is irrelevant here (`canSwitch: true`).
  const control = modelControl({
    engine: selected.primary ? 'nini' : selected.id,
    primary: selected.primary,
    canSwitch: true,
  });
  const modelRef = (input.model ?? '').trim();
  const note = control.reasonKey ? t(control.reasonKey) : null;

  const projectVisible = canSelectProject(
    input.capabilities,
    input.transport,
    input.effective,
  );
  const picked = input.selectedProjectId ?? null;
  const rows: NewSessionProjectChoice[] = projectVisible
    ? [
        { id: null, label: t('mobile.projects.filter.all'), selected: picked === null },
        ...input.projects.map((project) => ({
          id: project.id,
          label: project.name || project.id,
          selected: project.id === picked,
        })),
      ]
    : [];

  const blockedKey = input.connected
    ? createBlockedReason(input.capabilities, input.transport, input.effective)
    : 'mobile.newSession.offline';
  const policySource = effectiveSourceNote(input.effective);

  return {
    agents,
    selectedAgent: selected.id,
    primarySelected: selected.primary,
    model: {
      mode: control.mode,
      label: modelRef || t('model.none'),
      note,
    },
    projects: { visible: projectVisible, rows },
    create: {
      enabled:
        input.connected && canCreateSession(input.capabilities, input.transport, input.effective),
      note: blockedKey ? t(blockedKey) : null,
    },
    ...(policySource ? { policySource } : {}),
  };
}
