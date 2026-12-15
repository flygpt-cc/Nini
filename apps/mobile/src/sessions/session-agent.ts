/**
 * T1091 — rebinding a session's agent (`PATCH /api/sessions/{id} {agent}`).
 *
 * The service tells two different refusals apart (T1049) and the client must
 * act on them differently — the whole point of the ticket:
 *
 *   - `501 agent_switch_unsupported` → this daemon has **no** rebind hook.
 *     Nothing to retry; say "this environment cannot switch agents".
 *   - `422 agent_not_available` → the daemon can rebind, but the named agent is
 *     listed by `/api/agents` and has no store behind it. The useful next step
 *     is **another agent**: the outcome carries the catalogue's selectable
 *     options so the sheet can offer one-click picks.
 *   - anything else (unknown_agent, network, …) → one readable failure line.
 *
 * Pure and dependency-light (`i18n`, `agents`, `model`), so the node test
 * compiles this module directly. Same rules as the web console's
 * `apps/web/src/lib/sessionAgent.ts`.
 */

import {
  agentLabel,
  isPrimaryAgent,
  newSessionAgents,
  type AgentCatalogue,
} from '../agents/agents';
import { t } from '../i18n';
import {
  sessionFromUpdateResponse,
  sessionModelPath,
  type ModelSessionLike,
  type ModelSwitchClient,
} from './model';

export const AGENT_SWITCH_UNSUPPORTED = 'agent_switch_unsupported';
export const AGENT_NOT_AVAILABLE = 'agent_not_available';

export interface SwitchAgentOption {
  id: string;
  label: string;
  core: boolean;
}

export type SwitchAgentKind = 'switched' | 'unsupported' | 'not_available' | 'failed';

export interface SwitchAgentOutcome {
  ok: boolean;
  kind: SwitchAgentKind;
  code?: string;
  /** Localized one-line sentence (title · body for the two refusals). */
  message?: string;
  /** Present only for `not_available`: other selectable agents (`/api/agents`). */
  options?: SwitchAgentOption[];
  /** The authoritative row after a successful switch. */
  row?: ModelSessionLike;
}

function recordOf(error: unknown): Record<string, unknown> | null {
  return typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
}

function bodyOf(error: unknown): Record<string, unknown> | null {
  const body = recordOf(error)?.body;
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null;
}

/** The daemon's machine code, whether it sits on the error or inside `body`. */
export function agentSwitchCode(error: unknown): string {
  const record = recordOf(error);
  const body = bodyOf(error);
  const direct = typeof record?.code === 'string' ? record.code : '';
  const nested = typeof body?.code === 'string' ? body.code : '';
  return direct || nested;
}

function agentSwitchStatus(error: unknown): number | undefined {
  const status = recordOf(error)?.status;
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
}

/**
 * The one-click options after a `422 agent_not_available`.
 *
 * They come from the client's own `/api/agents` catalogue (`state.agents`), not
 * from the error body — the service's 422 carries `code` + `message` only. We
 * drop the id that just failed; the built-in engine (if the catalogue has one)
 * is still a valid target.
 */
export function switchAgentOptions(
  catalogue: AgentCatalogue | null | undefined,
  failedId: string,
): SwitchAgentOption[] {
  return newSessionAgents(catalogue ?? null)
    .filter((agent) => agent.id !== failedId && agent.id !== 'echo')
    .map((agent) => ({
      id: agent.id,
      label: isPrimaryAgent(agent)
        ? t('mobile.context.agent.primary')
        : agentLabel(agent) || agent.id,
      core: isPrimaryAgent(agent),
    }));
}

/** The display label for one agent id (the raw id when the catalogue lacks it). */
export function switchAgentLabel(
  catalogue: AgentCatalogue | null | undefined,
  agentId: string,
): string {
  const clean = typeof agentId === 'string' ? agentId.trim() : '';
  if (!clean) return '';
  return switchAgentOptions(catalogue, '').find((option) => option.id === clean)?.label ?? clean;
}

/** Classify a `PATCH … {agent}` failure into the two refusals or a generic one. */
export function switchAgentFailure(
  error: unknown,
  input: {
    catalogue: AgentCatalogue | null | undefined;
    /** The id that was requested (excluded from the 422 option list). */
    targetId: string;
  },
): SwitchAgentOutcome {
  const code = agentSwitchCode(error);
  const status = agentSwitchStatus(error);
  if (code === AGENT_SWITCH_UNSUPPORTED || status === 501) {
    return {
      ok: false,
      kind: 'unsupported',
      code: code || AGENT_SWITCH_UNSUPPORTED,
      message: `${t('mobile.context.agent.unsupported.title')} · ${t('mobile.context.agent.unsupported.body')}`,
    };
  }
  if (code === AGENT_NOT_AVAILABLE) {
    return {
      ok: false,
      kind: 'not_available',
      code,
      message: `${t('mobile.context.agent.notAvailable.title')} · ${t('mobile.context.agent.notAvailable.body')}`,
      options: switchAgentOptions(input.catalogue, input.targetId),
    };
  }
  const record = recordOf(error);
  const raw =
    (typeof record?.message === 'string' && record.message) ||
    (typeof bodyOf(error)?.message === 'string' ? String(bodyOf(error)?.message) : '');
  return {
    ok: false,
    kind: 'failed',
    ...(code ? { code } : {}),
    message: raw
      ? t('mobile.context.agent.failed', { message: raw })
      : t('mobile.context.agent.failed', { message: code || t('mobile.error.unknown') }),
  };
}

/**
 * `PATCH /api/sessions/{id}` with `{"agent": <id>}`.
 *
 * Resolves the acknowledged row, or `null` for an empty id (never sent).
 * Transport errors are thrown so the store applies {@link switchAgentFailure}.
 */
export async function switchSessionAgentOnServer(
  client: ModelSwitchClient,
  sessionId: string,
  agentId: string,
): Promise<ModelSessionLike | null> {
  const clean = typeof agentId === 'string' ? agentId.trim() : '';
  if (!clean) return null;
  const raw = await client.transport.request<unknown>('PATCH', sessionModelPath(sessionId), {
    agent: clean,
  });
  return sessionFromUpdateResponse(raw);
}
